---
title: "A Very Simple Software Factory, and the Multiplayer 3D App It Built"
date: 2026-12-26
draft: false
tags: ["software factory", "agents", "spacetimedb", "threejs", "typescript", "claude code"]
summary: "Write a small software factory in one TypeScript file: a spec goes in, an agent writes the code, a fixed set of checks tests it, and a person approves the release. Then use it to build a multiplayer SpacetimeDB app."
---

CircleCI's article [What is a software factory?](https://circleci.com/blog/software-factory/) defines one as "a system for turning engineering intent into production software through repeatable, increasingly automated workflows." It also points out that writing more code doesn't help if checking it becomes the bottleneck.

Some companies now sell this as a service. [Recursive AI](https://recursiveai.org/about/) runs managed factories for its clients, each one directed by a senior engineer. In its own library work, agents design, write and test while a person decides what gets built.

This post builds the smallest version I could make that still deserves the name. It's one TypeScript file. We'll then use it to create a 3D room where every browser that connects gets a cube to move around, and everyone sees everyone else move.

**Example Project:** https://github.com/VWH-Consultancy/SoftwareFactoryDemo

![Three cubes on a grid floor, one of them outlined in white, with a panel showing three players connected](../../images/shared-cubes.png)

---

# The parts

CircleCI describes six functions in a factory. Here is what each one becomes:

| Function | In this factory |
|---|---|
| Work intake | `spec.md` |
| Development | Claude Code, able to edit files in one folder |
| Orchestration | A loop in `factory.ts` |
| Validation | Six checks, ending with a real two-player test |
| Feedback | The failed check's output becomes the next prompt |
| Delivery | A person types `y` |

Two rules make it more than a script that calls an agent:

1. **The agent can't touch the checks.** The acceptance test sits outside its folder, and the config files it can see are restored before every check.
2. **The agent can't run anything.** It only reads and edits files. The factory runs the commands.

---

# Prerequisites

- Node.js 26
- [SpacetimeDB CLI](https://spacetimedb.com/install) 2.7
- [Claude Code](https://code.claude.com/docs), signed in. Each run uses your plan or API credit.

---

# Step 1 - Setting up

```bash
mkdir software-factory && cd software-factory
mkdir -p template/spacetimedb template/docs checks
```

Create `package.json`:

```json
{
  "name": "software-factory-demo",
  "private": true,
  "type": "module",
  "scripts": {
    "db": "spacetime start --data-dir .spacetime/data --listen-addr 127.0.0.1:3000",
    "factory": "node factory.ts",
    "app": "vite product/client --config product/vite.config.js"
  },
  "dependencies": {
    "spacetimedb": "2.7",
    "three": "^0.188.0"
  },
  "devDependencies": {
    "@types/node": "^26.6.12",
    "@types/three": "^0.188.0",
    "tsx": "^4.23.16",
    "typescript": "^7.1.2",
    "vite": "^8.4.6"
  }
}
```

You can remove the dependency lists and run these instead to get current versions:

```bash
npm install three spacetimedb@2.7
npm install -D typescript vite tsx @types/node @types/three
```

The `template` folder holds everything the agent is given and must not change. SpacetimeDB's project template includes reference notes written for coding agents, so borrow those and its module config:

```bash
spacetime init sample --template basic-ts --local --non-interactive --project-path /tmp/sample
cp /tmp/sample/.cursor/rules/typescript-server.mdc template/docs/spacetimedb-server.md
cp /tmp/sample/.cursor/rules/typescript-client.mdc template/docs/spacetimedb-client.md
cp /tmp/sample/spacetimedb/tsconfig.json template/spacetimedb/tsconfig.json
```

Then add four small files. `template/package.json`:

```json
{ "name": "cubes", "private": true, "type": "module" }
```

`template/spacetimedb/package.json`:

```json
{ "name": "cubes-module", "private": true, "type": "module" }
```

`template/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "esnext",
    "lib": ["esnext", "dom", "dom.iterable"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": []
  },
  "include": ["client"]
}
```

`template/vite.config.js`:

```javascript
export default { server: { host: "127.0.0.1", port: 5173 }, build: { outDir: "../dist", emptyOutDir: true } };
```

---

# Step 2 - The spec

This is where your time goes. The factory can only build and check what you write down. Create `spec.md`:

```markdown
# Shared cubes

A 3D room in the browser. Everyone who opens the page gets one cube, moves it with the keyboard, and sees everyone else's cube move live.

## Files to write

- `spacetimedb/src/index.ts`: the SpacetimeDB module
- `client/index.html` and `client/main.ts`: the browser client

Everything else is provided. `client/module_bindings` is generated from your module, so import from it but never write it. Read `docs/` before you start.

## Module

- One public table, `cube`: `identity` (primary key), `x`, `y`, `z` (f64) and `color` (a `#rrggbb` string).
- Connecting creates the caller's cube at a random whole-number x and z from -8 to 8, with y at 0.5, in a random colour. Connecting again with the same identity keeps the existing cube.
- Disconnecting deletes the caller's cube.
- One reducer, `moveCube({ dx, dy, dz })`, moves the caller's own cube. It takes no identity, so nobody can move another player's cube.
- Reject any delta that is not finite, or is outside -1 to 1, with a `SenderError`.
- Clamp the result to the room: x and z from -9.5 to 9.5, y from 0.5 to 9.5.

## Client

- Use three.js and Vite, with no framework and no other packages.
- Connect to `ws://127.0.0.1:3000`. Take the database name from the `db` query parameter and default to `cubes`.
- Do not store the token, so every tab is a separate player.
- Show a 20 by 20 floor grid, lights, a perspective camera looking down at the room, and one 1x1x1 cube per row.
- Arrow keys or WASD move along x and z. Q and E move down and up. Holding a key keeps moving, at no more than 20 reducer calls per second.
- Ease cubes towards their latest position rather than jumping. Outline the player's own cube.
- Show the controls and the live player count on the page, and say so if the connection fails.
```

---

# Step 3 - The acceptance test

The test is the spec in a form that can fail. It connects two real clients to a freshly published database, moves one and checks what the other one sees. Create `checks/acceptance.test.ts`:

```typescript
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Identity } from "spacetimedb";
import { DbConnection, tables } from "../product/client/module_bindings/index.ts";

const players: DbConnection[] = [];
after(() => players.forEach((p) => p.disconnect()));

function join() {
  return new Promise<{ conn: DbConnection; me: Identity }>((resolve, reject) => {
    const conn = DbConnection.builder()
      .withUri("ws://127.0.0.1:3000")
      .withDatabaseName(process.env.DB_NAME!)
      .onConnect((conn, me) => {
        conn.subscriptionBuilder().onApplied(() => resolve({ conn, me })).subscribe([tables.cube]);
      })
      .onConnectError((_ctx, err) => reject(err))
      .build();
    players.push(conn);
  });
}

const cubeOf = (viewer: DbConnection, owner: Identity) =>
  [...viewer.db.cube.iter()].find((c) => c.identity.isEqual(owner));

async function until(what: string, condition: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await sleep(30);
  }
  assert.fail(`Timed out waiting until ${what}`);
}

test("two clients share one room", async () => {
  const a = await join();
  const b = await join();
  await until("both players see two cubes", () => [a, b].every((p) => [...p.conn.db.cube.iter()].length === 2));

  const start = cubeOf(b.conn, a.me)!;
  const bStart = cubeOf(a.conn, b.me)!;
  assert.match(start.color, /^#[0-9a-f]{6}$/i);
  assert.equal(start.y, 0.5);
  assert.ok(Number.isInteger(start.x) && Math.abs(start.x) <= 8, `x starts at ${start.x}`);

  await a.conn.reducers.moveCube({ dx: 0.5, dy: 1, dz: -0.5 });
  await until("B sees A move", () => cubeOf(b.conn, a.me)!.x === start.x + 0.5);
  const moved = cubeOf(b.conn, a.me)!;
  assert.deepEqual([moved.y, moved.z], [1.5, start.z - 0.5]);
  assert.deepEqual(cubeOf(a.conn, b.me), bStart, "A's move must not affect B's cube");

  for (const dx of [NaN, Infinity, 1.01, -50]) {
    await assert.rejects(a.conn.reducers.moveCube({ dx, dy: 0, dz: 0 }), `dx=${dx} must be rejected`);
  }

  for (let i = 0; i < 25; i++) await a.conn.reducers.moveCube({ dx: 1, dy: -1, dz: 1 });
  await until("A stops at the walls", () => {
    const c = cubeOf(b.conn, a.me)!;
    return c.x === 9.5 && c.y === 0.5 && c.z === 9.5;
  });

  a.conn.disconnect();
  await until("A's cube disappears", () => !cubeOf(b.conn, a.me));
});
```

---

# Step 4 - The factory

Create `factory.ts`:

```typescript
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";

const SERVER = "http://127.0.0.1:3000";
const MAX_ATTEMPTS = 4;
// A login just for this project, so the factory never uses your own SpacetimeDB account.
const CONFIG = ["--config-path", ".spacetime/cli.toml"];

type Result = { ok: boolean; output: string };

function run(command: string, args: string[], options: { cwd?: string; input?: string; env?: object; minutes?: number } = {}): Result {
  const { cwd, input, env, minutes = 2 } = options;
  const p = spawnSync(command, args, {
    cwd,
    input,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: minutes * 60_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  return { ok: p.status === 0, output: `${p.stdout ?? ""}${p.stderr ?? ""}${p.error?.message ?? ""}`.trim() };
}

// Development: the agent can edit files in product/ and nothing else. It cannot run commands.
function develop(prompt: string) {
  const tools = "Read,Write,Edit,Glob,Grep";
  return run(
    "claude",
    ["--print", "--restricted", "--strict-mcp-config", "--no-session-persistence", "--tools", tools, "--allowedTools", tools],
    { cwd: "product", input: prompt, minutes: 15 },
  );
}

// Validation: the factory owns these. Each runs only if the one before it passed.
function validate(db: string): { gate: string; output: string } | undefined {
  const module = ["--module-path", "product/spacetimedb"];
  const gates: [string, () => Result][] = [
    ["module types", () => run("npx", ["tsc", "-p", "product/spacetimedb"])],
    ["publish", () => run("spacetime", [...CONFIG, "publish", db, ...module, "--server", SERVER, "--anonymous", "--yes", "--no-config"])],
    ["bindings", () => run("spacetime", [...CONFIG, "generate", "--lang", "typescript", "--out-dir", "product/client/module_bindings", ...module, "--yes", "--no-config"])],
    ["client types", () => run("npx", ["tsc", "-p", "product"])],
    ["client build", () => run("npx", ["vite", "build", "product/client", "--config", "product/vite.config.js"])],
    ["acceptance", () => run("npx", ["tsx", "--test", "checks/acceptance.test.ts"], { env: { DB_NAME: db } })],
  ];
  for (const [gate, check] of gates) {
    const { ok, output } = check();
    console.log(`  ${ok ? "pass" : "FAIL"}  ${gate}`);
    if (!ok) return { gate, output: output.slice(-6000) };
  }
}

const spec = readFileSync("spec.md", "utf8");
if (!existsSync("product")) cpSync("template", "product", { recursive: true });

let prompt = `Build the product described in this spec. If files already exist, change them to match it.\n\n${spec}`;

for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
  console.log(`attempt ${attempt}: developing`);
  const work = develop(prompt);
  if (!work.ok) throw new Error(`The agent failed:\n${work.output}`);

  // Put back every provided file, so the agent cannot loosen its own checks.
  cpSync("template", "product", { recursive: true });
  rmSync("product/client/module_bindings", { recursive: true, force: true });

  const db = `cubes-candidate-${Date.now()}`;
  const failure = validate(db);
  if (!failure) {
    console.log(`\nAll checks passed. Try it: npm run app, then open http://127.0.0.1:5173/?db=${db}`);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await terminal.question("Release to the cubes database? [y/N] ");
    terminal.close();
    if (answer.trim().toLowerCase() !== "y") process.exit(0);

    if (!existsSync(".spacetime/cli.toml")) run("spacetime", [...CONFIG, "login", "--server-issued-login", SERVER]);
    // No --delete-data: if an update would destroy data, the publish fails instead.
    const release = run("spacetime", [...CONFIG, "publish", "cubes", "--module-path", "product/spacetimedb", "--server", SERVER, "--no-config", "--yes=migrate"]);
    console.log(release.output);
    process.exit(release.ok ? 0 : 1);
  }

  prompt = `The "${failure.gate}" check failed. Fix the product so that it passes and still matches the spec.\n\nOutput:\n${failure.output}\n\nSpec:\n${spec}`;
}

console.error(`Stopped after ${MAX_ATTEMPTS} attempts. A person needs to look at the last failure.`);
process.exit(1);
```

What to notice:

- **Cheap checks run first.** A type error is found in a second or two, before anything is published.
- **Every attempt gets a new database.** A failed attempt can't affect the next one, or the released app.
- **There's a limit.** After four attempts it stops and asks for a person, rather than spending money in circles.
- **Release is separate.** Passing every check earns a question, not a deployment.
- **Releases can't wipe data.** An update that would destroy existing data fails instead.

---

# Step 5 - Running it

Start SpacetimeDB in one terminal:

```bash
npm run db
```

Run the factory in another:

```bash
npm run factory
```

![Terminal output of the factory: one attempt, six passing checks, then the release question](../../images/factory-run.png)

My run took 71 seconds and passed on the first attempt. Yours may take more, because the agent writes something different each time.

A first-time pass proves nothing about the feedback loop, so I tested that separately. I swapped the agent for a script that moved the walls from 9.5 to 99.5 and loosened the TypeScript settings:

```text
attempt 1: developing
  ...
  pass  client build
  FAIL  acceptance
attempt 2: developing
  ...
  pass  acceptance
```

The test reported `Timed out waiting until A stops at the walls`, that message went into the next prompt, and the TypeScript settings were put back. Break your own factory on purpose like this before you trust it.

---

# What it built

This is the server module, exactly as the agent wrote it:

```typescript
import { schema, SenderError, table, t } from 'spacetimedb/server';

const SPAWN_RANGE = 8;
const WALL = 9.5;
const FLOOR = 0.5;
const CEILING = 9.5;
const MAX_DELTA = 1;

const cube = table(
  { name: 'cube', public: true },
  {
    identity: t.identity().primaryKey(),
    x: t.f64(),
    y: t.f64(),
    z: t.f64(),
    color: t.string(),
  }
);

const spacetimedb = schema({ cube });
export default spacetimedb;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

export const onConnect = spacetimedb.clientConnected((ctx) => {
  if (ctx.db.cube.identity.find(ctx.sender)) return;

  // Channels start at 64 so no cube is too dark to see.
  const channel = () =>
    ctx.random.integerInRange(64, 255).toString(16).padStart(2, '0');

  ctx.db.cube.insert({
    identity: ctx.sender,
    x: ctx.random.integerInRange(-SPAWN_RANGE, SPAWN_RANGE),
    y: FLOOR,
    z: ctx.random.integerInRange(-SPAWN_RANGE, SPAWN_RANGE),
    color: `#${channel()}${channel()}${channel()}`,
  });
});

export const onDisconnect = spacetimedb.clientDisconnected((ctx) => {
  ctx.db.cube.identity.delete(ctx.sender);
});

export const moveCube = spacetimedb.reducer(
  { dx: t.f64(), dy: t.f64(), dz: t.f64() },
  (ctx, { dx, dy, dz }) => {
    for (const delta of [dx, dy, dz]) {
      if (!Number.isFinite(delta) || Math.abs(delta) > MAX_DELTA) {
        throw new SenderError('Each delta must be a finite number from -1 to 1');
      }
    }

    const current = ctx.db.cube.identity.find(ctx.sender);
    if (!current) throw new SenderError('You have no cube');

    ctx.db.cube.identity.update({
      ...current,
      x: clamp(current.x + dx, -WALL, WALL),
      y: clamp(current.y + dy, FLOOR, CEILING),
      z: clamp(current.z + dz, -WALL, WALL),
    });
  }
);
```

SpacetimeDB runs this code inside the database. A client calls `moveCube`, the row changes, and every subscribed client receives the new row. There is no separate game server and no WebSocket code to write.

The browser client is about 230 lines of TypeScript using three.js. To see it, type `y` to release, then:

```bash
npm run app
```

Open `http://127.0.0.1:5173` in two windows side by side and hold an arrow key.

---

# What the checks miss

The acceptance test covers the shared state. It doesn't look at the screen, so a client that connected properly and drew nothing would still pass. I checked that part myself, by running three browsers and comparing screenshots before and after a move.

That gap is why the release question is there, and it's also the next improvement to make. Every time you catch something by hand, turn it into a check.

Other things to add as the work gets more serious:

- **Commit each attempt to git**, so you can see what changed and go back.
- **Run it in a container.** The agent can't run commands, but its code is still built on your machine.
- **Run the checks in CI**, so the result doesn't depend on one laptop.
- **Take work from an issue tracker** in place of a single `spec.md`.

To build something else, change the spec and the acceptance test. The loop stays the same.
