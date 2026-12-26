---
title: "Using S3 as a Database in TypeScript"
date: 2026-12-26
draft: false
tags: ["s3", "database", "typescript", "nodejs", "cairn"]
summary: "Build a small task API that uses an S3 bucket as its only database, with safe concurrent updates, and see where a real database becomes the better choice."
---

A [Stack Overflow question](https://stackoverflow.com/questions/56108144/using-s3-as-a-database-vs-database-e-g-mongodb) asks about using S3 as a database compared with a real one such as MongoDB. It's a tempting idea: storage is cheap, there is no server to run, and JSON files are easy to work with.

This post answers it by building one. We'll make a small task API in TypeScript with a bucket as its only database, then measure where the idea stops working.

**Example Project:** https://github.com/VWH-Consultancy/S3DatabaseDemo

---

# The short answer

| Need | S3 | A database such as MongoDB |
|---|---|---|
| Fetch one record by its ID | Good | Good |
| Large files or large records | Good | Usually a poor fit |
| Find records by a field | Reads every record | Uses an index |
| Change one field | Rewrites the whole object | Updates in place |
| Safe concurrent updates | One object at a time | Yes, with transactions across records |
| Running cost when idle | Storage only | Usually a server |

S3 can be a reasonable database when you always know the ID of what you want. It becomes a poor one when you start asking questions about the data.

---

# The part that used to be missing

The old objection to this design was lost updates. Two clients read a record, both change it, and the second write silently erases the first.

S3 now has **conditional writes**, which close that gap:

- `If-None-Match: *` writes only if the object does not exist yet.
- `If-Match: <etag>` writes only if the object hasn't changed since you read it.

If the condition fails, S3 returns `412 Precondition Failed` and changes nothing. That is enough to build safe inserts and updates for single records.

Not every S3-compatible store supports these headers, and one that ignores them would lose data quietly. The tests below check for it, so run them against the store you plan to use.

---

# Prerequisites

- Node.js 26, which runs TypeScript directly
- An S3-compatible store. I used Cairn from [the previous post]({{< relref "CairnFileDropPost.md" >}}), running on `localhost:7373`.

```bash
mkdir s3-database-demo && cd s3-database-demo
npm init -y
npm pkg set type=module
npm install @aws-sdk/client-s3
npm install -D typescript @types/node

export S3_ACCESS_KEY=$CAIRN_ROOT_ACCESS_KEY
export S3_SECRET_KEY=$CAIRN_ROOT_SECRET_KEY
```

---

# Step 1 - Connecting

Create `store.ts`:

```typescript
import { CreateBucketCommand, HeadBucketCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";

export const s3 = new S3Client({
  endpoint: process.env.S3_URL ?? "http://localhost:7373",
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "cairn",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "",
  },
});

export async function ensureBucket(Bucket: string) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
  } catch (err) {
    if (!(err instanceof S3ServiceException) || err.$metadata.httpStatusCode !== 404) throw err;
    await s3.send(new CreateBucketCommand({ Bucket }));
  }
}
```

---

# Step 2 - The collection

Each record is one JSON object, stored at `<collection>/<id>.json`. Create `collection.ts`:

```typescript
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
  paginateListObjectsV2,
  type S3Client,
} from "@aws-sdk/client-s3";

export interface Stored<T> {
  id: string;
  etag: string;
  value: T;
}

/** Someone else wrote the record first. Read it again and retry. */
export class ConflictError extends Error {}

/** One JSON object per record, stored at <name>/<id>.json. */
export class Collection<T> {
  readonly #s3: S3Client;
  readonly #bucket: string;
  readonly #name: string;

  constructor(s3: S3Client, bucket: string, name: string) {
    this.#s3 = s3;
    this.#bucket = bucket;
    this.#name = name;
  }

  #key(id: string) {
    if (!/^[\w-]{1,100}$/.test(id)) throw new RangeError(`Invalid id: ${id}`);
    return `${this.#name}/${id}.json`;
  }

  async #put(id: string, value: T, condition: { IfMatch: string } | { IfNoneMatch: "*" }): Promise<Stored<T>> {
    try {
      const { ETag } = await this.#s3.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: this.#key(id),
          Body: JSON.stringify(value),
          ContentType: "application/json",
          ...condition,
        }),
      );
      return { id, etag: ETag!, value };
    } catch (err) {
      // 412: the condition failed. 409: another write was in flight. 404: If-Match on a deleted record.
      if (err instanceof S3ServiceException && [404, 409, 412].includes(err.$metadata.httpStatusCode ?? 0)) {
        throw new ConflictError(`${this.#name}/${id} was changed by someone else`, { cause: err });
      }
      throw err;
    }
  }

  insert(id: string, value: T) {
    return this.#put(id, value, { IfNoneMatch: "*" });
  }

  replace(id: string, value: T, etag: string) {
    return this.#put(id, value, { IfMatch: etag });
  }

  async get(id: string): Promise<Stored<T> | undefined> {
    try {
      const res = await this.#s3.send(new GetObjectCommand({ Bucket: this.#bucket, Key: this.#key(id) }));
      return { id, etag: res.ETag!, value: JSON.parse(await res.Body!.transformToString()) };
    } catch (err) {
      if (err instanceof NoSuchKey) return undefined;
      throw err;
    }
  }

  /** Read, change, write, and retry if another client got there first. */
  async update(id: string, change: (value: T) => T, attempts = 20): Promise<Stored<T> | undefined> {
    for (let i = 1; ; i++) {
      const current = await this.get(id);
      if (!current) return undefined;
      try {
        return await this.replace(id, change(current.value), current.etag);
      } catch (err) {
        if (!(err instanceof ConflictError) || i === attempts) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * i));
      }
    }
  }

  async delete(id: string) {
    await this.#s3.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: this.#key(id) }));
  }

  async *ids(prefix = ""): AsyncGenerator<string> {
    const base = `${this.#name}/`;
    const pages = paginateListObjectsV2({ client: this.#s3 }, { Bucket: this.#bucket, Prefix: base + prefix });
    for await (const page of pages) {
      for (const object of page.Contents ?? []) yield object.Key!.slice(base.length, -".json".length);
    }
  }

  /** A full scan: one GET per record. This is the part a real database does better. */
  async find(matches: (value: T) => boolean): Promise<Stored<T>[]> {
    const ids = await Array.fromAsync(this.ids());
    const found: Stored<T>[] = [];
    for (let i = 0; i < ids.length; i += 25) {
      const batch = await Promise.all(ids.slice(i, i + 25).map((id) => this.get(id)));
      for (const record of batch) if (record && matches(record.value)) found.push(record);
    }
    return found;
  }
}
```

A few details are worth pointing out:

- **`insert` and `replace` are separate.** Every write says what it expects to find, so nothing is overwritten by accident.
- **`update` retries.** If another client wins the race, it reads the new value and applies the change again. The random delay stops clients from colliding in step.
- **IDs are checked.** An ID becomes part of a storage key, so anything outside letters, digits, `-` and `_` is refused.
- **`find` reads everything.** It fetches 25 records at a time, but it still fetches them all.

---

# Step 3 - The API

Create `server.ts`:

```typescript
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { Collection } from "./collection.ts";
import { ensureBucket, s3 } from "./store.ts";

interface Task {
  title: string;
  done: boolean;
}

const BUCKET = "app-db";
await ensureBucket(BUCKET);
const tasks = new Collection<Task>(s3, BUCKET, "tasks");

const server = createServer(async (req, res) => {
  const send = (status: number, body?: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(body && JSON.stringify(body));
  };

  try {
    const url = new URL(req.url!, "http://localhost");
    const id = url.pathname.match(/^\/tasks\/([\w-]{1,100})$/)?.[1];

    if (url.pathname === "/tasks" && req.method === "GET") {
      const done = url.searchParams.get("done");
      return send(200, await tasks.find((task) => done === null || String(task.done) === done));
    }
    if (url.pathname === "/tasks" && req.method === "POST") {
      const body = (await json(req).catch(() => null)) as { title?: unknown } | null;
      if (typeof body?.title !== "string" || !body.title.trim()) return send(400, { error: "title is required" });
      return send(201, await tasks.insert(randomUUID(), { title: body.title, done: false }));
    }
    if (id && req.method === "GET") {
      const task = await tasks.get(id);
      return task ? send(200, task) : send(404, { error: "not found" });
    }
    if (id && req.method === "PATCH") {
      const task = await tasks.update(id, (current) => ({ ...current, done: !current.done }));
      return task ? send(200, task) : send(404, { error: "not found" });
    }
    if (id && req.method === "DELETE") {
      await tasks.delete(id);
      return send(204);
    }
    send(404, { error: "not found" });
  } catch (err) {
    console.error(err);
    send(500, { error: "internal error" });
  }
});

server.listen(3100, "127.0.0.1", () => console.log("http://localhost:3100/tasks"));
```

Run it and try it out:

```bash
node server.ts
```

```bash
curl -d '{"title":"Write the post"}' http://localhost:3100/tasks
curl -X PATCH http://localhost:3100/tasks/<id>
curl "http://localhost:3100/tasks?done=true"
curl -X DELETE http://localhost:3100/tasks/<id>
```

`PATCH` switches a task between done and not done.

![Terminal output of creating three tasks, completing one and listing the completed tasks](../../images/s3-database-api.png)

Each task is an ordinary object in the bucket:

![The tasks folder in the Cairn console, listing one JSON file per task](../../images/cairn-tasks.png)

---

# Step 4 - Checking that updates are safe

Create `collection.test.ts`:

```typescript
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Collection, ConflictError } from "./collection.ts";
import { ensureBucket, s3 } from "./store.ts";

await ensureBucket("app-db-test");
const counters = new Collection<{ n: number }>(s3, "app-db-test", `counters-${randomUUID()}`);

test("insert refuses to overwrite", async () => {
  await counters.insert("a", { n: 1 });
  await assert.rejects(counters.insert("a", { n: 2 }), ConflictError);
  assert.equal((await counters.get("a"))?.value.n, 1);
});

test("replace rejects a stale etag", async () => {
  const first = await counters.insert("b", { n: 1 });
  await counters.replace("b", { n: 2 }, first.etag);
  await assert.rejects(counters.replace("b", { n: 3 }, first.etag), ConflictError);
});

test("parallel updates lose nothing", async () => {
  await counters.insert("c", { n: 0 });
  await Promise.all(Array.from({ length: 10 }, () => counters.update("c", ({ n }) => ({ n: n + 1 }))));
  assert.equal((await counters.get("c"))?.value.n, 10);
});

test("find, prefix listing and delete", async () => {
  assert.deepEqual((await counters.find(({ n }) => n === 10)).map((r) => r.id), ["c"]);
  assert.deepEqual(await Array.fromAsync(counters.ids("b")), ["b"]);
  await counters.delete("b");
  assert.equal(await counters.get("b"), undefined);
  await assert.rejects(counters.get("../escape"), RangeError);
});
```

```bash
node --test
```

The third test is the important one. Ten updates hit the same record at once, and the counter must end on exactly 10. Without `If-Match`, some of those updates would disappear.

![Terminal output showing all four tests passing](../../images/s3-database-tests.png)

---

# Step 5 - Where it stops working

I timed fetching one record by ID and finding one record by a field, against Cairn on my own machine. The script is `bench.ts` in the example project:

| Records | Get by ID | Find by field |
|---|---:|---:|
| 100 | 0.9 ms | 34 ms |
| 1,000 | 1.0 ms | 230 ms |

Fetching by ID stays the same as the data grows. Finding grows with every record you add. This is one quick run with no network in between, so expect both to be much slower against a remote store. The shape is the point, not the exact numbers.

On a hosted service each of those reads is also a billed request. One search over 1,000 records is 1,000 `GET` requests plus the listing.

You can push the limit back in two ways:

- **Put the query in the key.** Storing tasks under `tasks/<user>/<id>.json` turns "all tasks for a user" into a cheap prefix listing. It only helps for questions you planned for.
- **Keep an index object.** A second object can list the IDs of all open tasks. S3 has no transactions across objects, so a crash between the two writes leaves the index wrong and you need a way to rebuild it.

If you find yourself building the second one, you're writing a database. That's the moment to use one.

---

# Which should you choose?

**S3 fits** settings per customer, saved documents, reports, model outputs, audit records and other data you fetch by a known ID.

**Use a database** for search, sorting, totals, relationships, frequent small updates, or any change that must cover several records at once.

**Use both** when you have large files and need to search them. Keep the files in S3, and the searchable details plus the object key in a database.
