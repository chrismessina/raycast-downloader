/**
 * Canceling queued items, against real queue, runner and command processes.
 *
 * A queued item's placeholder names the queue process in `pid`. Signaling it
 * the way an ordinary cancel does would take down the queue and every item
 * still waiting in it. These tests cancel at each point of an item's life:
 * waiting, claimed but not yet launched, and running. The last tests kill the
 * queue itself and reconcile what it leaves behind.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { killDownload, reconcile } from "../dist/detach.js";
import { startCommandQueue } from "../dist/index.js";
import { commandAlive, readStatus, writeStatus } from "../dist/status.js";

const fakeTransport = fileURLToPath(new URL("./fixtures/fake-transport.mjs", import.meta.url));
const pauseClaimedQueue = fileURLToPath(new URL("./fixtures/pause-claimed-queue.cjs", import.meta.url));

/** The package's state string, spelled as the API spells it. */
const CANCELED = "cancelled"; // us-english-ok: DownloadState value
const TERMINAL = ["completed", "failed", CANCELED];

function tempDir() {
  return mkdtempSync(join(tmpdir(), "queue-races-"));
}

/** A queue item running the fake transport in `dir` under `<id>_`. */
function item(dir, id, behavior = {}) {
  const prefix = `${id}_`;
  return {
    id,
    argv: [process.execPath, fakeTransport, JSON.stringify({ dir, prefix, ...behavior })],
    statusDir: dir,
    progress: { kind: "watchFiles", dir, namePrefix: prefix, suffixes: [".ipa.tmp", ".ipa"] },
    cleanupOnFailure: [{ dir, namePrefix: prefix, suffixes: [".ipa.tmp"] }],
  };
}

/** The fake transport's finished output for `id`: present only if the command ran to completion. */
function outputOf(dir, id) {
  return join(dir, `${id}_x.ipa`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function settled(id, dir, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && TERMINAL.includes(status.state)) return status;
    await sleep(50);
  }
  throw new Error(`status ${id} did not settle; last: ${JSON.stringify(readStatus(id, dir))}`);
}

async function until(predicate, timeoutMs = 10_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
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

function queuePidOf(ids, dir) {
  const placeholder = ids.map((id) => readStatus(id, dir)).find((status) => status?.queued === true);
  assert.ok(placeholder, "expected a queued placeholder right after the call resolved");
  return placeholder.pid;
}

test("canceling a waiting item leaves the queue and the others running", async () => {
  const dir = tempDir();
  try {
    const ids = ["w1", "w2", "w3", "w4"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 600 })), concurrency: 1, statusDir: dir });
    const queuePid = queuePidOf(ids, dir);

    const before = readStatus("w3", dir);
    assert.equal(before.queued, true, `w3 should still be waiting: ${JSON.stringify(before)}`);
    assert.notEqual(before.claimed, true);

    assert.equal(await killDownload({ id: "w3" }, { statusDir: dir }), true);

    const canceled = readStatus("w3", dir);
    assert.equal(canceled.state, CANCELED);
    assert.equal(canceled.pid, queuePid, "the canceled placeholder keeps the queue's pid");
    assert.equal(typeof canceled.finishedAt, "number");
    assert.ok(pidAlive(queuePid), "canceling a waiting item must not signal the queue");

    for (const id of ["w1", "w2"]) assert.equal((await settled(id, dir)).state, "completed", id);
    // w4 hangs 600 ms, so the batch has not ended yet.
    assert.ok(pidAlive(queuePid), "the queue should still be running w4");
    assert.equal((await settled("w4", dir)).state, "completed", "w4");

    assert.equal(readStatus("w3", dir).state, CANCELED, "w3 stays canceled");
    assert.equal(existsSync(outputOf(dir, "w3")), false, "w3's command never ran");
    assert.ok(await until(() => !pidAlive(queuePid), 3000), "the queue exits once the batch ends");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel racing the claim", async () => {
  for (let i = 0; i < 30; i++) {
    const dir = tempDir();
    try {
      const delayMs = Math.floor(Math.random() * 41);
      const first = item(dir, "r1", { chunks: 1, chunkDelayMs: delayMs, repackChunks: 1, repackMs: 0 });
      const second = item(dir, "r2", { hangMs: 3000 });
      await startCommandQueue({ items: [first, second], concurrency: 1, statusDir: dir });
      await sleep(delayMs);

      const killed = await killDownload({ id: "r2" }, { statusDir: dir });
      const r2 = await settled("r2", dir);
      const context = `iteration ${i}, delay ${delayMs} ms, killed ${killed}: ${JSON.stringify(r2)}`;
      assert.equal(r2.state, CANCELED, context);
      assert.equal(killed, true, context);
      assert.equal(commandAlive(r2), false, context);

      const r1 = await settled("r1", dir);
      assert.equal(r1.state, "completed", `iteration ${i}, delay ${delayMs} ms: the queue was signaled: ${JSON.stringify(r1)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a cancel while a claimed item's runner boots is never overwritten", async () => {
  // The window: the queue has marked c2 `claimed` and released the lock, but
  // c2's runner has not written its own status yet. A cancel recorded here and
  // then overwritten by the runner, or by the launcher's seed, would show
  // canceled while the command ran on. c3 proves the queue itself was never
  // signaled: a dead queue never starts it.
  let hits = 0;
  const iterations = 5;
  for (let i = 0; i < iterations; i++) {
    const dir = tempDir();
    let watching = true;
    try {
      const ids = ["c1", "c2", "c3"];
      await startCommandQueue({
        items: [
          item(dir, "c1", { chunks: 1, chunkDelayMs: 0, repackChunks: 1, repackMs: 0 }),
          item(dir, "c2", { hangMs: 800 }),
          item(dir, "c3", { chunks: 1, chunkDelayMs: 0, repackChunks: 1, repackMs: 0 }),
        ],
        concurrency: 1,
        statusDir: dir,
      });
      const queuePid = queuePidOf(ids, dir);

      // Poll tightly for the claim, then cancel at once.
      let seen = null;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const status = readStatus("c2", dir);
        if (status && (status.claimed === true || status.queued !== true)) {
          seen = status;
          break;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.ok(seen, `iteration ${i}: c2 was never claimed`);
      const inWindow = seen.queued === true && seen.claimed === true;
      if (inWindow) hits++;

      // Watch c2 from the cancel on: once it reads canceled, it must never read
      // anything else.
      let firstCanceledAt = null;
      let regression = null;
      const watcher = (async () => {
        while (watching) {
          const status = readStatus("c2", dir);
          if (status?.state === CANCELED) firstCanceledAt ??= Date.now();
          else if (firstCanceledAt !== null && regression === null) regression = status;
          await sleep(5);
        }
      })();

      const killed = await killDownload({ id: "c2" }, { statusDir: dir });
      const c2 = await settled("c2", dir);
      const context = `iteration ${i}, in window ${inWindow}, killed ${killed}: ${JSON.stringify(c2)}`;
      assert.equal(c2.state, CANCELED, context);
      assert.equal(killed, true, context);

      // c3 runs, so the queue was not signaled; then the queue exits, after
      // which nothing can write c2 again. Wait past c2's own finish time too.
      assert.equal((await settled("c3", dir)).state, "completed", `iteration ${i}: the queue was signaled`);
      assert.ok(await until(() => !pidAlive(queuePid), 5000), `iteration ${i}: queue ${queuePid} still running`);
      await sleep(1500);
      watching = false;
      await watcher;

      const final = readStatus("c2", dir);
      assert.equal(final.state, CANCELED, `iteration ${i}: c2 did not stay canceled: ${JSON.stringify(final)}`);
      assert.equal(regression, null, `iteration ${i}: c2 read canceled, then ${JSON.stringify(regression)}`);
      assert.equal(commandAlive(final), false, `iteration ${i}: c2's command outlived the cancel`);
      assert.equal(existsSync(outputOf(dir, "c2")), false, `iteration ${i}: c2's command ran to completion`);
    } finally {
      watching = false;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // The window lasts as long as a runner takes to boot; polling with
  // setImmediate lands in it nearly every time. Require most iterations to.
  assert.ok(hits >= iterations / 2, `the cancel landed on a claimed placeholder only ${hits}/${iterations} times`);
});

/**
 * Starts p1 (quick), p2 and p3 (quick) one at a time, and resolves while the
 * queue is held still after releasing p2's lock for the `release`th time since
 * claiming it: 1 is right after the claim, 2 right after the re-check.
 */
async function queuePausedOnP2(dir, release) {
  const quick = { chunks: 1, chunkDelayMs: 0, repackChunks: 1, repackMs: 0 };
  const marker = join(dir, "paused");
  process.env.NODE_OPTIONS = `--require=${pauseClaimedQueue}`;
  process.env.PAUSE_QUEUE = JSON.stringify({ statusPath: join(dir, "p2.json"), marker, release, holdMs: 1000 });
  try {
    await startCommandQueue({
      items: [item(dir, "p1", quick), item(dir, "p2", { hangMs: 800 }), item(dir, "p3", quick)],
      concurrency: 1,
      statusDir: dir,
    });
  } finally {
    delete process.env.NODE_OPTIONS;
    delete process.env.PAUSE_QUEUE;
  }
  assert.ok(await until(() => existsSync(marker), 15_000, 5), "the queue never paused on p2");
  const status = readStatus("p2", dir);
  assert.equal(status.queued, true);
  assert.equal(status.claimed, true);
  return status;
}

/** p2 ended canceled and stays so after the queue, the only process that could launch it, is gone. */
async function assertP2StaysCanceled(dir, queuePid) {
  assert.equal((await settled("p3", dir)).state, "completed", "the queue was signaled");
  assert.ok(await until(() => !pidAlive(queuePid), 5000), "the queue exits");
  await sleep(1500);
  const p2 = readStatus("p2", dir);
  assert.equal(p2.state, CANCELED, JSON.stringify(p2));
  assert.equal(commandAlive(p2), false, "p2's command outlived the cancel");
  assert.equal(existsSync(outputOf(dir, "p2")), false, "p2's command ran to completion");
  return p2;
}

for (const [release, where] of [[1, "between the claim and the re-check"], [2, "between the re-check and the launch"]]) {
  test(`killDownload ${where} stops the item and spares the queue`, async () => {
    const dir = tempDir();
    try {
      const { pid: queuePid } = await queuePausedOnP2(dir, release);
      const kill = killDownload({ id: "p2", pid: queuePid }, { statusDir: dir });
      await sleep(300);
      // The queue is still held: nothing may claim p2 is canceled yet.
      assert.equal(readStatus("p2", dir).state, "starting");
      assert.equal(await kill, true);
      await assertP2StaysCanceled(dir, queuePid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a claimed item found canceled before its launch never runs", async () => {
  const dir = tempDir();
  try {
    const claimed = await queuePausedOnP2(dir, 1);
    // What a writer other than killDownload could leave on a claimed placeholder.
    writeStatus({ ...claimed, state: CANCELED, finishedAt: Date.now() }, dir);
    const p2 = await assertP2StaysCanceled(dir, claimed.pid);
    assert.equal(p2.pid, claimed.pid, "no runner ever replaced the placeholder");
    assert.equal(p2.commandPid, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canceling an already canceled item again does not signal the queue", async () => {
  const dir = tempDir();
  try {
    const ids = ["d1", "d2", "d3"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 600 })), concurrency: 1, statusDir: dir });
    const queuePid = queuePidOf(ids, dir);
    assert.equal(await killDownload({ id: "d2" }, { statusDir: dir }), true);
    assert.equal(await killDownload({ id: "d2" }, { statusDir: dir }), false);
    assert.ok(pidAlive(queuePid), "the second cancel signaled the queue");
    assert.equal((await settled("d3", dir)).state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancel all", async () => {
  const dir = tempDir();
  try {
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 10_000 })), concurrency: 3, statusDir: dir });
    const queuePid = queuePidOf(ids, dir);
    // Three running, three waiting.
    assert.ok(
      await until(() => ids.filter((id) => readStatus(id, dir)?.queued !== true).length === 3),
      "three items never started",
    );

    const startedAt = Date.now();
    await Promise.all(ids.map((id) => killDownload({ id }, { statusDir: dir })));
    const statuses = await Promise.all(ids.map((id) => settled(id, dir, 6000)));
    assert.ok(Date.now() - startedAt <= 6000, `cancel all took ${Date.now() - startedAt} ms`);

    for (const status of statuses) {
      assert.equal(status.state, CANCELED, JSON.stringify(status));
      assert.equal(commandAlive(status), false, `${status.id}'s command is still alive`);
    }
    assert.ok(await until(() => !pidAlive(queuePid), 3000), "the queue exits once everything is canceled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const INTERRUPTED = { code: "interrupted", message: "The download queue stopped before this download started." };
const noSigkill = process.platform === "win32" ? "SIGKILL cannot be delivered to a process on Windows" : false;

test("killing the queue interrupts only the waiting items", { skip: noSigkill }, async () => {
  const dir = tempDir();
  try {
    const ids = ["k1", "k2", "k3", "k4", "k5"];
    await startCommandQueue({ items: ids.map((id) => item(dir, id, { hangMs: 1500 })), concurrency: 2, statusDir: dir });
    const queuePid = queuePidOf(ids, dir);
    const running = () => ids.filter((id) => readStatus(id, dir)?.queued !== true);
    assert.ok(await until(() => running().length === 2), "two items never started");

    process.kill(queuePid, "SIGKILL");
    assert.ok(await until(() => !pidAlive(queuePid), 3000), "the queue survived SIGKILL");

    const started = running();
    const waiting = ids.filter((id) => !started.includes(id));
    assert.equal(waiting.length, 3, `the dead queue started more items: ${started}`);

    const reconciled = Object.fromEntries(ids.map((id) => [id, reconcile(readStatus(id, dir), dir)]));
    for (const id of waiting) {
      for (const status of [reconciled[id], readStatus(id, dir)]) {
        assert.equal(status.state, "failed", `${id}: ${JSON.stringify(status)}`);
        assert.deepEqual(status.error, INTERRUPTED, id);
        assert.equal(typeof status.finishedAt, "number", id);
        assert.equal(status.queued, undefined, `${id} still reads as queued`);
      }
    }
    for (const id of started) {
      assert.notEqual(reconciled[id].state, "failed", `${id} was failed while its runner ran`);
      assert.equal((await settled(id, dir)).state, "completed", id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile leaves a claimed item alone until its queue dies", { skip: noSigkill }, async () => {
  const dir = tempDir();
  try {
    const claimed = await queuePausedOnP2(dir, 1);

    // The queue's re-check and launch are still ahead of it: settling now would
    // race the runner's first status write.
    assert.deepEqual(reconcile(claimed, dir), claimed);
    assert.deepEqual(readStatus("p2", dir), claimed);

    process.kill(claimed.pid, "SIGKILL");
    assert.ok(await until(() => !pidAlive(claimed.pid), 3000), "the queue survived SIGKILL");

    for (const id of ["p2", "p3"]) {
      const reconciled = reconcile(readStatus(id, dir), dir);
      for (const status of [reconciled, readStatus(id, dir)]) {
        assert.equal(status.state, "failed", `${id}: ${JSON.stringify(status)}`);
        assert.deepEqual(status.error, INTERRUPTED, id);
        assert.equal(status.queued, undefined, id);
        assert.equal(status.claimed, undefined, id);
      }
    }
    assert.equal(existsSync(outputOf(dir, "p2")), false, "p2's command ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("killing the queue leaves a waiting item's matching files alone", { skip: noSigkill }, async () => {
  // A never-started item ran nothing, so nothing under its prefix is its own
  // partial: an earlier download's finished output there must survive.
  const dir = tempDir();
  try {
    const ids = ["f1", "f2"];
    const items = ids.map((id) => {
      const it = item(dir, id, { hangMs: 3000 });
      return { ...it, cleanupOnFailure: [{ dir, namePrefix: `${id}_`, suffixes: [".ipa.tmp", ".ipa"] }] };
    });
    const earlier = join(dir, "f2_earlier.ipa");
    writeFileSync(earlier, "a finished download from before");
    await startCommandQueue({ items, concurrency: 1, statusDir: dir });
    const queuePid = queuePidOf(ids, dir);
    assert.ok(await until(() => readStatus("f1", dir)?.queued !== true), "f1 never started");

    process.kill(queuePid, "SIGKILL");
    assert.ok(await until(() => !pidAlive(queuePid), 3000), "the queue survived SIGKILL");

    const f2 = reconcile(readStatus("f2", dir), dir);
    assert.deepEqual(f2.error, INTERRUPTED, JSON.stringify(f2));
    assert.ok(existsSync(earlier), "reconcile deleted a file the never-started item did not write");
    await settled("f1", dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
