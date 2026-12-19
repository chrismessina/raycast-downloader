import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { startCommand } from "../dist/command.js";
import { startCommandQueue } from "../dist/index.js";
import { readStatus } from "../dist/status.js";

const fakeTransport = fileURLToPath(new URL("./fixtures/fake-transport.mjs", import.meta.url));
const startQueueAndExit = fileURLToPath(new URL("./fixtures/start-queue-and-exit.mjs", import.meta.url));

/** The package's state string, spelled as the API spells it. */
const CANCELED = "cancelled"; // us-english-ok: DownloadState value
const TERMINAL = ["completed", "failed", CANCELED];

function tempDir() {
  return mkdtempSync(join(tmpdir(), "queue-test-"));
}

/** `startCommand` options that run the fake transport in `dir` under `prefix`. */
function fake(dir, prefix, behavior = {}, extra = {}) {
  return {
    argv: [process.execPath, fakeTransport, JSON.stringify({ dir, prefix, ...behavior })],
    statusDir: dir,
    progress: { kind: "watchFiles", dir, namePrefix: prefix, suffixes: [".ipa.tmp", ".ipa"] },
    cleanupOnFailure: [{ dir, namePrefix: prefix, suffixes: [".ipa.tmp"] }],
    ...extra,
  };
}

/** A queue item: `fake` under its own id and prefix. */
function item(dir, id, behavior = {}) {
  return fake(dir, `${id}_`, behavior, { id });
}

async function settled(id, dir, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && TERMINAL.includes(status.state)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`status ${id} did not settle; last: ${JSON.stringify(readStatus(id, dir))}`);
}

async function until(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("never runs more than the concurrency", async () => {
  const dir = tempDir();
  try {
    const ids = ["q1", "q2", "q3", "q4", "q5"];
    const result = await startCommandQueue({
      items: ids.map((id) => item(dir, id, { hangMs: 600 })),
      concurrency: 2,
      statusDir: dir,
    });
    assert.deepEqual(result, { started: ids, conflicts: [] });

    let peak = 0;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const statuses = ids.map((id) => readStatus(id, dir));
      const running = statuses.filter((s) => s && !TERMINAL.includes(s.state) && s.queued !== true).length;
      peak = Math.max(peak, running);
      if (statuses.every((s) => s && TERMINAL.includes(s.state))) break;
      assert.ok(Date.now() < deadline, `queue did not finish: ${JSON.stringify(statuses)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.ok(peak <= 2, `peak running was ${peak}`);
    assert.ok(peak >= 1, "never saw an item running");
    for (const id of ids) assert.equal(readStatus(id, dir).state, "completed", id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starts items in order", async () => {
  const dir = tempDir();
  try {
    const ids = ["o1", "o2", "o3", "o4"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 200 })), concurrency: 2, statusDir: dir });
    const statuses = [];
    for (const id of ids) statuses.push(await settled(id, dir));
    for (const status of statuses) assert.equal(status.state, "completed", JSON.stringify(status));
    const startedAt = statuses.map((s) => s.startedAt);
    for (let i = 1; i < startedAt.length; i++) {
      assert.ok(startedAt[i] >= startedAt[i - 1], `startedAt out of order: ${JSON.stringify(startedAt)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns conflicts and leaves them alone", async () => {
  const dir = tempDir();
  try {
    const a = await startCommand(item(dir, "a", { hangMs: 3000 }));
    const before = readStatus("a", dir);
    assert.equal(before.pid, a.pid);

    const result = await startCommandQueue({
      items: [item(dir, "a"), item(dir, "b")],
      concurrency: 2,
      statusDir: dir,
    });
    assert.deepEqual(result, { started: ["b"], conflicts: ["a"] });

    assert.equal(readStatus("a", dir).pid, a.pid);
    assert.notEqual(readStatus("a", dir).queued, true);
    assert.equal((await settled("b", dir)).state, "completed");
    const finalA = await settled("a", dir);
    assert.equal(finalA.state, "completed");
    assert.equal(finalA.pid, a.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects bad options before spawning", async () => {
  const dir = tempDir();
  try {
    const cases = [
      { items: [], concurrency: 1 },
      { items: [item(dir, "v1")], concurrency: 0 },
      { items: [item(dir, "v1")], concurrency: 1.5 },
      { items: [item(dir, "v1"), item(dir, "v1")], concurrency: 1 },
      { items: [{ ...item(dir, "v1"), id: "../x" }], concurrency: 1 },
      { items: [item(dir, "v1"), { ...item(dir, "v2"), argv: [] }], concurrency: 1 },
    ];
    for (const options of cases) {
      await assert.rejects(
        startCommandQueue({ ...options, statusDir: dir }),
        (error) => error.code === "validation",
        JSON.stringify(options).slice(0, 200),
      );
    }
    // Nothing spawned, so nothing written: give a stray queue time to show up.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one failed start does not stop the queue", async () => {
  const dir = tempDir();
  try {
    const first = { ...item(dir, "f1"), argv: [join(dir, "no-such-tool")] };
    await startCommandQueue({ items: [first, item(dir, "f2"), item(dir, "f3")], concurrency: 1, statusDir: dir });
    assert.equal((await settled("f1", dir)).state, "failed");
    assert.equal((await settled("f2", dir)).state, "completed");
    assert.equal((await settled("f3", dir)).state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("survives the caller exiting", async () => {
  const dir = tempDir();
  try {
    const ids = ["s1", "s2", "s3", "s4"];
    const options = { items: ids.map((id) => item(dir, id)), concurrency: 1, statusDir: dir };
    const child = spawn(process.execPath, [startQueueAndExit, JSON.stringify(options)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out), { started: ids, conflicts: [] });

    for (const id of ids) assert.equal((await settled(id, dir)).state, "completed", id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the queue exits", async () => {
  const dir = tempDir();
  try {
    const ids = ["e1", "e2", "e3"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id)), concurrency: 1, statusDir: dir });
    const placeholder = ids.map((id) => readStatus(id, dir)).find((s) => s?.queued === true);
    assert.ok(placeholder, "expected a queued placeholder right after the call resolved");
    const queuePid = placeholder.pid;
    assert.ok(pidAlive(queuePid), "queue should be running while items wait");

    for (const id of ids) assert.equal((await settled(id, dir)).state, "completed", id);
    assert.ok(await until(() => !pidAlive(queuePid), 2000), `queue ${queuePid} still running after the last item`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
