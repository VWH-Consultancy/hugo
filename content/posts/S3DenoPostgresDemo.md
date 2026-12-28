---
title: "S3 CRUD in Deno with File Details in PostgreSQL"
date: 2026-11-14
draft: false
tags: ["deno", "s3", "postgresql", "typescript", "docker"]
summary: "Store files in S3-compatible storage from Deno and keep their details in PostgreSQL, so you can search and sort them. Includes a test, and Docker for running it all locally."
---

Every business that moves data around eventually needs somewhere to put it, and ETL almost always lands in the same place: object storage, because the S3 API won. What S3 can't do is answer questions such as "which files are over 10 MB?" without listing the whole bucket.

This post builds a small Deno app that keeps files in S3-compatible storage and their details in PostgreSQL. Everything runs locally and does not require an AWS account.

**Example Project:** https://github.com/VWH-Consultancy/S3DenoPostgresDemo

---

# Prerequisites

- [Deno](https://docs.deno.com/runtime/getting_started/installation/) 2
- Docker

---

# Step 1 - Run the storage and the database

Save this as `compose.yaml`. The storage is [RustFS](https://rustfs.com), an open source object store that speaks the S3 API:

```yaml
services:
  s3:
    image: rustfs/rustfs:latest
    ports: ["127.0.0.1:9000:9000"]
    environment:
      RUSTFS_ACCESS_KEY: demo-access-key
      RUSTFS_SECRET_KEY: demo-secret-key

  db:
    image: postgres:17
    ports: ["127.0.0.1:5432:5432"]
    environment:
      POSTGRES_USER: demo
      POSTGRES_PASSWORD: demo-password
      POSTGRES_DB: files
    healthcheck:
      test: pg_isready -U demo -d files
      interval: 2s
      retries: 15

  # Only starts when asked: docker compose run --build --rm app
  app:
    build: .
    profiles: [app]
    depends_on:
      s3: { condition: service_started }
      db: { condition: service_healthy }
    environment:
      S3_ENDPOINT_URL: http://s3:9000
      AWS_ACCESS_KEY_ID: demo-access-key
      AWS_SECRET_ACCESS_KEY: demo-secret-key
      DATABASE_URL: postgres://demo:demo-password@db:5432/files
```

And this as `.env`:

```bash
# Local demo values only, matching compose.yaml
S3_ENDPOINT_URL=http://localhost:9000
AWS_ACCESS_KEY_ID=demo-access-key
AWS_SECRET_ACCESS_KEY=demo-secret-key
DATABASE_URL=postgres://demo:demo-password@localhost:5432/files
```

Then start them:

```bash
docker compose up -d --wait
```

If port 9000 or 5432 is already taken, change the first number in `compose.yaml` and the address in `.env`.

---

# Step 2 - Set up Deno

Save this as `deno.json`:

```json
{
  "tasks": {
    "start": "deno run --env-file --allow-net --allow-env --allow-sys app.ts",
    "test": "deno test --env-file --allow-net --allow-env --allow-sys"
  },
  "imports": {
    "@aws-sdk/client-s3": "npm:@aws-sdk/client-s3@^3",
    "@std/assert": "jsr:@std/assert@^1",
    "postgres": "npm:postgres@^3"
  }
}
```

Deno can use npm packages directly, so this is the same AWS library a Node app would use.

A Deno program can't reach the network or read your environment variables until you allow it. This one gets those two, plus `--allow-sys`, because the AWS library looks up the operating system version. It can't write files or run other programs.

---

# Step 3 - Store files and their details

Save this as `files.ts`:

```typescript
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import postgres from "postgres";

const BUCKET = "files";

const required = (name: string) => {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

// The access key and secret are read from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
const s3 = new S3Client({
  endpoint: required("S3_ENDPOINT_URL"),
  region: "us-east-1",
  forcePathStyle: true,
});
export const sql = postgres(required("DATABASE_URL"), { onnotice: () => {} });

export interface FileInfo {
  name: string;
  size: number;
  type: string;
  updated: Date;
}

/** Creates the bucket and the table, if they aren't there yet. */
export async function setup() {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch (error) {
    if ((error as Error).name !== "NotFound") throw error;
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
  await sql`
    CREATE TABLE IF NOT EXISTS files (
      name    text PRIMARY KEY,
      size    integer NOT NULL,
      type    text NOT NULL,
      updated timestamptz NOT NULL DEFAULT now()
    )`;
}

/** Stores a new file, or replaces one with the same name. */
export async function save(name: string, body: string, type = "text/plain") {
  const bytes = new TextEncoder().encode(body);
  // The file goes first, so the table never lists something that isn't there.
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: name, Body: bytes, ContentType: type }));
  await sql`
    INSERT INTO files (name, size, type) VALUES (${name}, ${bytes.length}, ${type})
    ON CONFLICT (name) DO UPDATE SET size = excluded.size, type = excluded.type, updated = now()`;
}

export async function read(name: string) {
  const { Body } = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: name }));
  return await Body!.transformToString();
}

/** Lists files from Postgres, which can filter and sort in ways S3 can't. */
export async function list(minSize = 0) {
  return await sql<FileInfo[]>`
    SELECT name, size, type, updated FROM files WHERE size >= ${minSize} ORDER BY size DESC, name`;
}

export async function remove(name: string) {
  await sql`DELETE FROM files WHERE name = ${name}`;
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: name }));
}
```

**S3 has no update.** Saving to a name that already exists replaces the whole object. `ON CONFLICT` does the same for the row in Postgres, so `save` covers both create and update.

**The values in the SQL are safe.** `${name}` looks like text being pasted into the query, but the `postgres` library sends it separately as a parameter.

**The order matters.** Nothing can change S3 and Postgres in a single transaction, so one can succeed and the other fail. The app saves the file before the row, and deletes the row before the file. If it stops halfway through adding or deleting, the worst case is a file that isn't listed, never a listing for a file that's missing. If it stops halfway through replacing a file, the listing keeps the old size until the next save.

---

# Step 4 - Use it

Save this as `app.ts`:

```typescript
import { list, read, remove, save, setup, sql } from "./files.ts";

const show = async (title: string) => {
  console.log(`\n${title}`);
  console.table((await list()).map(({ name, size, type }) => ({ name, size, type })));
};

await setup();

await save("hello.txt", "Hello from Deno");
await save("notes.md", "# Notes\n\nFiles live in S3. Their details live in Postgres.", "text/markdown");
await show("Created two files");

console.log("\nRead hello.txt:", await read("hello.txt"));

await save("hello.txt", "Hello again from Deno, with a longer message this time than before");
await show("Updated hello.txt");

await remove("hello.txt");
await remove("notes.md");
await show("Deleted both");

await sql.end();
```

Then run it:

```bash
deno task start
```

```text
Created two files
┌───────┬─────────────┬──────┬─────────────────┐
│ (idx) │ name        │ size │ type            │
├───────┼─────────────┼──────┼─────────────────┤
│     0 │ "notes.md"  │   58 │ "text/markdown" │
│     1 │ "hello.txt" │   15 │ "text/plain"    │
└───────┴─────────────┴──────┴─────────────────┘

Read hello.txt: Hello from Deno

Updated hello.txt
┌───────┬─────────────┬──────┬─────────────────┐
│ (idx) │ name        │ size │ type            │
├───────┼─────────────┼──────┼─────────────────┤
│     0 │ "hello.txt" │   66 │ "text/plain"    │
│     1 │ "notes.md"  │   58 │ "text/markdown" │
└───────┴─────────────┴──────┴─────────────────┘

Deleted both
┌───────┐
│ (idx) │
├───────┤
└───────┘
```

---

# Step 5 - Test it

Save this as `files_test.ts`:

```typescript
import { assertEquals, assertRejects } from "@std/assert";
import { list, read, remove, save, setup, sql } from "./files.ts";

Deno.test("files and their details stay in step", async () => {
  const name = `test-${crypto.randomUUID()}.txt`;
  const details = async () => (await list()).find((file) => file.name === name);
  try {
    await setup();
    await setup(); // safe to run twice

    await save(name, "£5"); // three bytes, two characters
    assertEquals(await read(name), "£5");
    assertEquals((await details())?.size, 3);

    await save(name, "changed", "text/markdown");
    assertEquals(await read(name), "changed");
    assertEquals((await details())?.type, "text/markdown");

    await remove(name);
    assertEquals(await details(), undefined);
    await assertRejects(() => read(name));
  } finally {
    await sql.end();
  }
});
```

```bash
deno task test
```

The test uses the real storage and database rather than stand-ins, because keeping the two in step is the part worth checking. The `£5` is there on purpose: it is two characters but three bytes, and the size should be in bytes.

---

# Step 6 - Run it in Docker

Save this as `Dockerfile`:

```dockerfile
FROM denoland/deno:latest

WORKDIR /app
COPY deno.json deno.lock ./
RUN deno install
COPY *.ts ./

USER deno
CMD ["deno", "run", "--allow-net", "--allow-env", "--allow-sys", "app.ts"]
```

```bash
docker compose run --build --rm app
```

Inside Docker the app uses the names `s3` and `db`, because `localhost` there means the app's own container.

To stop everything and delete the data:

```bash
docker compose down -v
```

---

# Before you use this for real

- **Clean up unlisted files.** Run a job now and then that compares the bucket with the table and removes files that have no row.
- **Watch for two saves at once.** If two people save the same name at the same moment, the file can come from one and the details from the other. Giving every upload its own key avoids that.
- **Stream large files.** `save` and `read` hold the whole file in memory.
- **Use separate accounts.** Give the app its own S3 key and database user with only the access it needs.
