import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { startCommand } from "../dist/command.js";
import { killDownload } from "../dist/detach.js";
import { startCommandQueue } from "../dist/index.js";
import { readStatus, writeStatus } from "../dist/status.js";

const fakeTransport = fileURLToPath(new URL("./fixtures/fake-transport.mjs", import.meta.url));
const startCommandAndExit = fileURLToPath(new URL("./fixtures/start-command-and-exit.mjs", import.meta.url));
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

/**
 * Runs `fn` with `child_process.spawn` recorded in this process: `beforeSpawn`
 * runs right before each real spawn, and the children are returned. The queue's
 * spawn sits between its conflict check and its placeholder writes, so this is
 * where a test can act inside that window.
 */
async function withSpawns(fn, beforeSpawn = () => {}) {
  const { spawn: realSpawn } = childProcess;
  const children = [];
  childProcess.spawn = (...args) => {
    beforeSpawn();
    const child = realSpawn(...args);
    children.push(child);
    return child;
  };
  try {
    return { result: await fn(), children };
  } catch (error) {
    return { error, children };
  } finally {
    childProcess.spawn = realSpawn;
  }
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

test("an item that cannot be serialized rejects before anything is spawned", async () => {
  const dir = tempDir();
  let children = [];
  try {
    const bad = { ...item(dir, "bad"), meta: { n: 10n } };
    let error;
    ({ error, children } = await withSpawns(() =>
      startCommandQueue({ items: [item(dir, "ok1"), bad], concurrency: 1, statusDir: dir }),
    ));
    assert.ok(error instanceof TypeError, `expected a TypeError, got ${error}`);
    assert.equal(children.length, 0, "a queue process was spawned");
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing placeholder write ends the queue process and leaves no placeholder", async () => {
  const dir = tempDir();
  let children = [];
  try {
    // w2 is a retry: the status of its previous attempt must come back.
    const previous = { ...(await finishedStatus(dir, "w2")), meta: { attempt: 1 } };
    writeStatus(previous, dir);
    // A directory where w3's status belongs: the rename into place fails.
    mkdirSync(join(dir, "w3.json"));

    let error;
    ({ error, children } = await withSpawns(() =>
      startCommandQueue({ items: ["w1", "w2", "w3"].map((id) => item(dir, id)), concurrency: 1, statusDir: dir }),
    ));
    assert.ok(error, "the failed write was not reported");
    assert.equal(children.length, 1);
    assert.ok(await until(() => exited(children[0]), 3000), `queue ${children[0].pid} is still running`);
    assert.equal(readStatus("w1", dir), null);
    assert.deepEqual(readStatus("w2", dir), previous);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs `id` once on its own and returns its completed status. */
async function finishedStatus(dir, id) {
  await startCommand(item(dir, id));
  return settled(id, dir);
}

/** Another process starts `id` for real, synchronously: the way a second Raycast command would. */
function startElsewhere(dir, id, behavior) {
  const started = childProcess.spawnSync(process.execPath, [startCommandAndExit, JSON.stringify(item(dir, id, behavior))]);
  assert.equal(started.status, 0, String(started.stderr));
  return JSON.parse(String(started.stdout)).pid;
}

test("an id that goes live after the first conflict check is a conflict, and runs once", async () => {
  const dir = tempDir();
  let children = [];
  try {
    let elsewhere;
    let result;
    ({ result, children } = await withSpawns(
      () => startCommandQueue({ items: [item(dir, "x"), item(dir, "y")], concurrency: 2, statusDir: dir }),
      () => {
        elsewhere = startElsewhere(dir, "x", { hangMs: 1500 });
      },
    ));
    assert.equal(readStatus("x", dir).pid, elsewhere, "the running attempt's status was overwritten");
    assert.deepEqual(result, { started: ["y"], conflicts: ["x"] });

    assert.equal((await settled("y", dir)).state, "completed");
    const x = await settled("x", dir);
    assert.equal(x.state, "completed");
    assert.equal(x.pid, elsewhere, "the queue started x a second time");
    assert.ok(await until(() => exited(children[0]), 3000), "the queue exits");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the queue process ends cleanly when every id went live after the first check", async () => {
  const dir = tempDir();
  let children = [];
  try {
    let elsewhere;
    let result;
    ({ result, children } = await withSpawns(
      () => startCommandQueue({ items: [item(dir, "x")], concurrency: 1, statusDir: dir }),
      () => {
        elsewhere = startElsewhere(dir, "x", { hangMs: 1500 });
      },
    ));
    assert.deepEqual(result, { started: [], conflicts: ["x"] });
    assert.ok(await until(() => exited(children[0]), 1200), "the queue outlived its empty list");
    assert.equal(children[0].exitCode, 0);
    assert.equal((await settled("x", dir)).pid, elsewhere);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Puts an executable `name` first on the PATH that queues started by `fn`
 * inherit. It logs its parent's pid and arguments, then runs `then`.
 */
async function withShim(dir, name, then, fn) {
  const bin = join(dir, "bin");
  const log = join(dir, `${name}.log`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(bin, name), `#!/bin/sh\necho "$PPID $*" >> '${log}'\n${then}\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    await fn();
  } finally {
    process.env.PATH = PATH;
  }
  return () => readFileSync(log, "utf8").split("\n").filter(Boolean);
}

const noPs = process.platform === "win32" ? "there is no ps on Windows" : false;
const noOsascript = process.platform === "darwin" ? false : "notifications go through osascript only on macOS";

test("the queue does not look up healthy runners' identities on every tick", { skip: noPs }, async () => {
  const dir = tempDir();
  try {
    const ids = ["h1", "h2", "h3"];
    const calls = await withShim(dir, "ps", 'exec /bin/ps "$@"', () =>
      startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 4000 })), concurrency: 2, statusDir: dir }),
    );
    const queuePid = readStatus("h3", dir).pid;
    assert.equal(readStatus("h3", dir).queued, true);
    assert.ok(await until(() => ["h1", "h2"].every((id) => readStatus(id, dir)?.state === "downloading")));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const byQueue = () => calls().filter((line) => line.startsWith(`${queuePid} `)).length;
    const before = byQueue();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const during = byQueue() - before;
    assert.equal(readStatus("h3", dir).queued, true, "the window ran past the first items");
    assert.ok(during <= 1, `the queue ran ps ${during} times in 2 s with two healthy runners`);
    for (const id of ids) assert.equal((await settled(id, dir)).state, "completed", id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an item whose runner died frees its slot", { skip: noPs }, async () => {
  const dir = tempDir();
  try {
    await startCommandQueue({ items: [item(dir, "k1", { hangMs: 30_000 }), item(dir, "k2")], concurrency: 1, statusDir: dir });
    assert.ok(await until(() => readStatus("k1", dir)?.commandPid !== undefined), "k1 never started");
    process.kill(-readStatus("k1", dir).pid, "SIGKILL");
    assert.equal((await settled("k2", dir, 10_000)).state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the summary notification is skipped when nothing completed or failed", { skip: noOsascript }, async () => {
  const dir = tempDir();
  try {
    const notifyOnFinish = { title: "Batch", enabled: true };
    const run = async (ids, hangMs, act) => {
      let queuePid;
      const posted = await withShim(dir, "osascript", "exit 0", async () => {
        await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs })), concurrency: 1, statusDir: dir, notifyOnFinish });
        queuePid = readStatus(ids[1], dir).pid;
      });
      assert.ok(await until(() => readStatus(ids[0], dir)?.commandPid !== undefined), "the first item never started");
      await act(ids);
      for (const id of ids) await settled(id, dir);
      assert.ok(await until(() => !pidAlive(queuePid), 5000), "the queue exits");
      return posted();
    };

    const cancelAll = (ids) => Promise.all(ids.map((id) => killDownload({ id }, { statusDir: dir })));
    assert.deepEqual(await run(["n1", "n2"], 20_000, cancelAll), [], "a fully canceled batch posted a summary");

    const summary = await run(["n3", "n4"], 1500, () => killDownload({ id: "n4" }, { statusDir: dir }));
    assert.match(summary.join("\n"), /1 downloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
