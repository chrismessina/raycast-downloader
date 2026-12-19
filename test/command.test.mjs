import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { startCommand } from "../dist/command.js";
import { killDownload, reconcile } from "../dist/detach.js";
import { createDownloadHistory, reconcileHistory } from "../dist/history.js";
import { clearStatus, listStatuses, pruneStatuses, readStatus, writeStatus } from "../dist/status.js";

const fakeTransport = fileURLToPath(new URL("./fixtures/fake-transport.mjs", import.meta.url));
const startAndExit = fileURLToPath(new URL("./fixtures/start-command-and-exit.mjs", import.meta.url));

/** The package's state string, spelled as the API spells it. */
const CANCELED = "cancelled"; // us-english-ok: DownloadState value

function tempDir() {
  return mkdtempSync(join(tmpdir(), "command-test-"));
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

async function settled(id, dir, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && ["completed", "failed", CANCELED].includes(status.state)) return status;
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

/** The runner itself, not just its group: a group empties before its leader finishes exiting. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("the command completes after the starting process exits at once", async () => {
  const dir = tempDir();
  try {
    const options = fake(dir, "app_", {}, { id: "orphaned" });
    const child = spawn(process.execPath, [startAndExit, JSON.stringify(options)], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 0);
    assert.equal(JSON.parse(out).id, "orphaned");

    const status = await settled("orphaned", dir);
    assert.equal(status.state, "completed", JSON.stringify(status));
    assert.equal(status.transport, "command");
    assert.equal(status.exitCode, 0);
    assert.ok(existsSync(join(dir, "app_x.ipa")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The regression that matters. During the repack the largest file sits still
// for most of the phase while the final file grows from zero, so a watchdog
// reading the displayed figure kills a transfer that is succeeding.
test("a repack longer than stallSeconds does not trip the stall watchdog", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { bytes: 40_000, repackExtra: 4_000, repackChunks: 16, repackMs: 3_200 }, { id: "repack", stallSeconds: 1 }),
    );
    const status = await settled("repack", dir);
    assert.equal(status.state, "completed", JSON.stringify(status.error));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that stops writing fails as stalled, and its partial is removed", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", { hangMs: 20_000 }, { id: "hung", stallSeconds: 1 }));
    const status = await settled("hung", dir);
    assert.equal(status.state, "failed");
    assert.equal(status.error.code, "stalled");
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")), "cleanupOnFailure did not run");
    assert.ok(await until(() => !groupAlive(status.pid), 3_000), "the command outlived its runner");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maxSeconds fails a run that is still making progress", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", { chunks: 100, chunkDelayMs: 100 }, { id: "slow", maxSeconds: 1 }));
    const status = await settled("slow", dir);
    assert.equal(status.state, "failed");
    assert.equal(status.error.code, "timeout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-zero exit fails, runs cleanup, and keeps stderr on disk", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", { exitCode: 3, deleteTmp: false, stderr: "boom: HTTP 500\n" }, { id: "bad" }));
    const status = await settled("bad", dir);
    assert.equal(status.state, "failed");
    assert.equal(status.exitCode, 3);
    assert.match(status.error.message, /exited with code 3\. boom: HTTP 500/);
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")), "cleanupOnFailure did not run");
    assert.equal(readFileSync(status.stderrPath, "utf8"), "boom: HTTP 500\n");
    assert.match(readFileSync(status.stdoutPath, "utf8"), /"output":/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("success runs no cleanup, so the finished file survives a prefix-wide spec", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { deleteTmp: false }, {
        id: "good",
        cleanupOnFailure: [{ dir, namePrefix: "app_", suffixes: [".ipa.tmp", ".ipa"] }],
        resolveOutput: { kind: "newestMatch", dir, namePrefix: "app_", suffix: ".ipa" },
      }),
    );
    const status = await settled("good", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.outputPath, join(dir, "app_x.ipa"));
    assert.equal(status.bytesDownloaded, 4096 + 1024);
    assert.ok(existsSync(join(dir, "app_x.ipa")));
    assert.ok(existsSync(join(dir, "app_x.ipa.tmp")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveOutput that finds nothing completes with no outputPath", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", {}, { id: "unresolved", resolveOutput: { kind: "newestMatch", dir, namePrefix: "app_", suffix: ".nope" } }),
    );
    const status = await settled("unresolved", dir);
    assert.equal(status.state, "completed");
    assert.equal("outputPath" in status, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveOutput ignores a matching file an earlier run left behind", async () => {
  const dir = tempDir();
  try {
    const stale = join(dir, "app_old.zip");
    writeFileSync(stale, "old");
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(stale, hourAgo, hourAgo);

    await startCommand(
      fake(dir, "app_", {}, { id: "stale", resolveOutput: { kind: "newestMatch", dir, namePrefix: "app_", suffix: ".zip" } }),
    );
    const status = await settled("stale", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.outputPath, undefined, "a file from before this run was reported as its output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two commands in one directory never delete each other's partial", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "b_", { hangMs: 30_000 }, { id: "b" }));
    await startCommand(fake(dir, "c_", { hangMs: 30_000 }, { id: "c" }));
    await startCommand(fake(dir, "a_", { exitCode: 1, deleteTmp: false }, { id: "a" }));
    assert.ok(await until(() => existsSync(join(dir, "b_x.ipa.tmp")) && existsSync(join(dir, "c_x.ipa.tmp"))));

    assert.equal((await settled("a", dir)).state, "failed");
    assert.ok(!existsSync(join(dir, "a_x.ipa.tmp")), "a's own partial survived its failure");
    assert.ok(existsSync(join(dir, "b_x.ipa.tmp")), "a's failure deleted b's partial");
    assert.ok(existsSync(join(dir, "c_x.ipa.tmp")), "a's failure deleted c's partial");

    assert.equal(await killDownload({ id: "b" }, { statusDir: dir }), true);
    assert.equal((await settled("b", dir)).state, CANCELED);
    assert.ok(!existsSync(join(dir, "b_x.ipa.tmp")), "b's partial survived its cancel");
    assert.ok(existsSync(join(dir, "c_x.ipa.tmp")), "b's cancel deleted c's partial");

    await killDownload({ id: "c" }, { statusDir: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that ignores SIGTERM is still stopped, then cleaned up", async () => {
  const dir = tempDir();
  try {
    const ticket = await startCommand(fake(dir, "app_", { hangMs: 30_000, ignoreSigterm: true }, { id: "stubborn" }));
    assert.ok(await until(() => existsSync(join(dir, "app_x.ipa.tmp"))));
    await killDownload(ticket, { statusDir: dir });
    const status = await settled("stubborn", dir);
    assert.equal(status.state, CANCELED);
    assert.equal(groupAlive(ticket.pid), false, "something in the group is still running");
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("killDownload cleans up for a runner killed before it could", async () => {
  const dir = tempDir();
  try {
    const ticket = await startCommand(fake(dir, "app_", { hangMs: 30_000 }, { id: "killed" }));
    assert.ok(await until(() => existsSync(join(dir, "app_x.ipa.tmp"))));
    process.kill(-ticket.pid, "SIGKILL");
    assert.ok(await until(() => !groupAlive(ticket.pid) && !pidAlive(ticket.pid), 3_000));

    assert.equal(await killDownload(ticket, { statusDir: dir }), false);
    assert.equal(readStatus("killed", dir).state, CANCELED);
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")), "the dead runner's partial was left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile fails an abandoned command, and never completes it", async () => {
  const dir = tempDir();
  try {
    const ticket = await startCommand(fake(dir, "app_", { hangMs: 30_000 }, { id: "abandoned" }));
    assert.ok(await until(() => (readStatus("abandoned", dir)?.bytesDownloaded ?? 0) > 0));
    process.kill(-ticket.pid, "SIGKILL");
    assert.ok(await until(() => !groupAlive(ticket.pid) && !pidAlive(ticket.pid), 3_000));

    const reconciled = reconcile(readStatus("abandoned", dir), dir);
    assert.equal(reconciled.state, "failed");
    assert.equal(reconciled.error.code, "interrupted");
    assert.doesNotMatch(reconciled.error.message, /Nothing was written/);
    assert.equal(readStatus("abandoned", dir).state, "failed");
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Pinned guard (Rule 1): a `finalizing` command status proves nothing, so a dead
// runner still reconciles to `failed`. Green before and after the isStalled change.
test("reconcile fails a seeded schema-2 finalizing command status whose runner is gone", () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    writeStatus(
      {
        schema: 2,
        transport: "command",
        id: "finalizing-dead",
        pid: 2_000_000_000, // not a live pid
        startedAtMs: 1, // cannot match any real process start
        state: "finalizing",
        filename: "a.mp4",
        bytesDownloaded: 100,
        startedAt: now,
        heartbeatAt: now,
        lastByteAt: now,
        stallClockAt: now,
        stdoutPath: join(dir, "finalizing-dead.stdout"),
        stderrPath: join(dir, "finalizing-dead.stderr"),
      },
      dir,
    );
    const reconciled = reconcile(readStatus("finalizing-dead", dir), dir);
    assert.equal(reconciled.state, "failed");
    assert.equal(readStatus("finalizing-dead", dir).state, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A ytdlp runner killed after item 1 finished: `bytesDownloaded` is per item and
// reads 0, but the finished output path proves the helper started.
test("reconcile reports a dead ytdlp runner with an output path as interrupted, not failed to start", () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    writeStatus(
      {
        schema: 2,
        transport: "command",
        id: "ytdlp-dead",
        pid: 2_000_000_000, // not a live pid
        startedAtMs: 1, // cannot match any real process start
        state: "downloading",
        filename: "a.mp4",
        bytesDownloaded: 0,
        outputPaths: ["/x/a.mp4"],
        startedAt: now,
        heartbeatAt: now,
        lastByteAt: now,
        stallClockAt: now,
        stdoutPath: join(dir, "ytdlp-dead.stdout"),
        stderrPath: join(dir, "ytdlp-dead.stderr"),
      },
      dir,
    );
    const reconciled = reconcile(readStatus("ytdlp-dead", dir), dir);
    assert.equal(reconciled.state, "failed");
    assert.equal(reconciled.error.code, "interrupted");
    assert.doesNotMatch(reconciled.error.message, /failed to start/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("50 MB of stderr is capped, keeping the head and the tail", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", { exitCode: 1, stderrBytes: 50 * 1024 * 1024, stderr: "FINAL-ERROR-LINE\n" }, { id: "loud" }));
    const status = await settled("loud", dir, 60_000);
    const size = statSync(status.stderrPath).size;
    assert.ok(size <= 1024 * 1024 + 100, `stderr log is ${size} bytes`);
    const text = readFileSync(status.stderrPath, "utf8");
    assert.ok(text.startsWith("zzzz"), "the head was not kept");
    assert.match(text, /bytes omitted/);
    assert.ok(text.endsWith("FINAL-ERROR-LINE\n"), "the tail was not kept");
    assert.match(status.error.message, /FINAL-ERROR-LINE$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdoutPattern drives progress from the command's own output", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { progressLines: true }, {
        id: "pattern",
        progress: { kind: "stdoutPattern", pattern: "^progress (?<bytes>\\d+)/(?<total>\\d+)$" },
      }),
    );
    const status = await settled("pattern", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.bytesDownloaded, 4096);
    assert.equal(status.totalBytes, 4096);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing executable fails the status rather than the caller", async () => {
  const dir = tempDir();
  try {
    await startCommand({ id: "missing", argv: [join(dir, "no-such-tool")], statusDir: dir });
    const status = await settled("missing", dir);
    assert.equal(status.state, "failed");
    assert.equal(status.error.code, "validation");
    assert.match(status.error.message, /Could not start/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed options are rejected before anything is spawned", async () => {
  const dir = tempDir();
  try {
    const cases = [
      { argv: [] },
      { argv: ["x"], progress: { kind: "watchFiles", dir, namePrefix: "", suffixes: [".tmp"] } },
      { argv: ["x"], progress: { kind: "watchFiles", dir, namePrefix: "../a_", suffixes: [".tmp"] } },
      { argv: ["x"], progress: { kind: "watchFiles", dir, namePrefix: "a_", suffixes: [] } },
      { argv: ["x"], progress: { kind: "stdoutPattern", pattern: "(\\d+)" } },
      { argv: ["x"], progress: { kind: "stdoutPattern", pattern: "(?<bytes>" } },
      { argv: ["x"], stallSeconds: 5 },
      { argv: ["x"], maxSeconds: 0 },
      { argv: ["x"], successExitCodes: [] },
      { argv: ["x"], cleanupOnFailure: [{ dir, namePrefix: "", suffixes: [".tmp"] }] },
    ];
    for (const [index, options] of cases.entries()) {
      await assert.rejects(startCommand({ id: `bad-${index}`, statusDir: dir, ...options }), (error) => {
        assert.equal(error.code, "validation", `case ${index}: ${error.message}`);
        return true;
      });
    }
    assert.deepEqual(listStatuses(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("command and curl statuses share a directory, and each reads as its own shape", () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    const base = { pid: 999_999, startedAtMs: 1, state: "failed", filename: "f", bytesDownloaded: 0, startedAt: now, heartbeatAt: now, finishedAt: now };
    writeStatus({ ...base, schema: 1, id: "curl", outputPath: join(dir, "f"), partPath: join(dir, "f.part") }, dir);
    writeStatus({ ...base, schema: 2, transport: "command", id: "cmd", stdoutPath: join(dir, "o"), stderrPath: join(dir, "e") }, dir);

    assert.deepEqual(listStatuses(dir).map((s) => s.id).sort(), ["cmd", "curl"]);
    assert.equal(readStatus("cmd", dir).transport, "command");
    assert.equal(readStatus("curl", dir).transport, undefined);

    // Each shape's forbidden fields make the file unreadable, rather than
    // letting a command status reach the curl cleanup paths or the reverse.
    writeFileSync(join(dir, "x1.json"), JSON.stringify({ ...base, schema: 2, transport: "command", id: "x1", stdoutPath: "o", stderrPath: "e", partPath: "p" }));
    writeFileSync(join(dir, "x2.json"), JSON.stringify({ ...base, schema: 1, transport: "command", id: "x2", outputPath: "o", partPath: "p" }));
    writeFileSync(join(dir, "x3.json"), JSON.stringify({ ...base, schema: 2, id: "x3", stdoutPath: "o", stderrPath: "e" }));
    assert.equal(readStatus("x1", dir), null);
    assert.equal(readStatus("x2", dir), null);
    assert.equal(readStatus("x3", dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearStatus and pruneStatuses take a command's logs with it", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", {}, { id: "logs-clear" }));
    const cleared = await settled("logs-clear", dir);
    assert.ok(existsSync(cleared.stdoutPath) && existsSync(cleared.stderrPath));
    clearStatus("logs-clear", dir);
    assert.ok(!existsSync(cleared.stdoutPath) && !existsSync(cleared.stderrPath));

    await startCommand(fake(dir, "app_", {}, { id: "logs-prune" }));
    const pruned = await settled("logs-prune", dir);
    assert.equal(pruneStatuses({ dir, olderThanMs: 0, now: Date.now() + 1000 }), 1);
    assert.ok(!existsSync(pruned.stdoutPath) && !existsSync(pruned.stderrPath));
    assert.ok(existsSync(join(dir, "app_x.ipa")), "prune reached a command's output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcileHistory records a command with no resolved output as having none", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", {}, { id: "hist" }));
    await settled("hist", dir);
    const data = new Map();
    const history = createDownloadHistory({
      storage: {
        getItem: async (key) => data.get(key),
        setItem: async (key, value) => void data.set(key, value),
        removeItem: async (key) => void data.delete(key),
      },
    });
    assert.equal(await reconcileHistory(history, { statusDir: dir }), 1);
    const [record] = await history.list();
    assert.equal(record.id, "hist");
    assert.equal(record.status, "completed");
    assert.equal("outputPath" in record, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Codex review round 1 ────────────────────────────────────────────────────

test("a second start under a live id is refused, so Cancel-then-Retry cannot race", async () => {
  const dir = tempDir();
  try {
    const first = await startCommand(fake(dir, "app_", { hangMs: 30_000 }, { id: "busy" }));
    await assert.rejects(startCommand(fake(dir, "app_", {}, { id: "busy" })), (error) => {
      assert.equal(error.code, "conflict");
      return true;
    });
    assert.equal(readStatus("busy", dir).pid, first.pid, "the live attempt's status was replaced");
    await killDownload(first, { statusDir: dir });
    // Once it has settled, the id is free again.
    await startCommand(fake(dir, "app_", {}, { id: "busy" }));
    assert.equal((await settled("busy", dir)).state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile on a stale snapshot whose status was cleared deletes nothing", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { repackMs: 600 }, { id: "snap", cleanupOnFailure: [{ dir, namePrefix: "app_", suffixes: [".ipa"] }] }),
    );
    assert.ok(await until(() => readStatus("snap", dir)?.state === "downloading"));
    const snapshot = readStatus("snap", dir);
    assert.equal((await settled("snap", dir)).state, "completed");
    assert.ok(await until(() => !pidAlive(snapshot.pid), 3_000));
    clearStatus("snap", dir);

    reconcile(snapshot, dir);
    assert.ok(existsSync(join(dir, "app_x.ipa")), "a stale snapshot's cleanup deleted the finished file");
    assert.equal(readStatus("snap", dir), null, "a cleared status was recreated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a statusDir that does not exist yet still gets both log files", async () => {
  const dir = tempDir();
  try {
    const statusDir = join(dir, "not", "yet");
    await startCommand({ id: "silent", argv: ["/usr/bin/true"], statusDir });
    const status = await settled("silent", statusDir);
    assert.equal(status.state, "completed");
    assert.ok(existsSync(status.stdoutPath), "stdout log missing");
    assert.ok(existsSync(status.stderrPath), "stderr log missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logs deleted under a live run are back by the time it settles", async () => {
  const dir = tempDir();
  try {
    const ticket = await startCommand(fake(dir, "app_", { hangMs: 30_000, earlyStderr: "starting\n" }, { id: "relog" }));
    assert.ok(await until(() => existsSync(join(dir, "app_x.ipa.tmp"))));
    await new Promise((resolve) => setTimeout(resolve, 700)); // past a heartbeat flush
    const { stdoutPath, stderrPath } = readStatus("relog", dir);
    rmSync(stdoutPath);
    rmSync(stderrPath);
    await killDownload(ticket, { statusDir: dir });
    await settled("relog", dir);
    assert.ok(existsSync(stdoutPath) && existsSync(stderrPath), "a terminal status names logs that are gone");
    assert.equal(readFileSync(stderrPath, "utf8"), "starting\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stdoutPattern counter that repeats one value counts as stalled", async () => {
  const dir = tempDir();
  try {
    const repeats = Array.from({ length: 25 }, () => ({ text: "progress 10/100\n", delayMs: 200 }));
    await startCommand({
      id: "stuck",
      statusDir: dir,
      argv: [process.execPath, fakeTransport, JSON.stringify({ dir, prefix: "app_", linesOnly: true, lines: [{ text: "progress 100/100\n" }, ...repeats] })],
      progress: { kind: "stdoutPattern", pattern: "^progress (?<bytes>\\d+)/(?<total>\\d+)$" },
      stallSeconds: 1,
    });
    const status = await settled("stuck", dir);
    assert.equal(status.state, "failed", "a repeating counter kept the watchdog fed");
    assert.equal(status.error.code, "stalled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a final progress record with no newline still counts", async () => {
  const dir = tempDir();
  try {
    await startCommand({
      id: "unterminated",
      statusDir: dir,
      argv: [process.execPath, fakeTransport, JSON.stringify({ dir, prefix: "app_", linesOnly: true, lines: [{ text: "progress 10/50\n" }, { text: "progress 50/50" }] })],
      progress: { kind: "stdoutPattern", pattern: "^progress (?<bytes>\\d+)/(?<total>\\d+)$" },
    });
    const status = await settled("unterminated", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.bytesDownloaded, 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a watchdog failure keeps the command's last stderr line", async () => {
  const dir = tempDir();
  try {
    await startCommand(fake(dir, "app_", { hangMs: 20_000, earlyStderr: "waiting on Apple\n" }, { id: "why", stallSeconds: 1 }));
    const status = await settled("why", dir);
    assert.equal(status.error.code, "stalled");
    assert.match(status.error.message, /No progress for 1 seconds\. waiting on Apple$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a NUL byte in argv, env or cwd is rejected before anything is spawned", async () => {
  const dir = tempDir();
  try {
    for (const [index, options] of [{ argv: ["x\0y"] }, { argv: ["x"], env: { A: "1\0" } }, { argv: ["x"], cwd: "/tmp\0" }].entries()) {
      await assert.rejects(startCommand({ id: `nul-${index}`, statusDir: dir, ...options }), (error) => {
        assert.equal(error.code, "validation", `case ${index}: ${error.message}`);
        return true;
      });
    }
    assert.deepEqual(listStatuses(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Start a hanging command, wait for its partial, then SIGKILL the runner alone, as Activity Monitor would. */
async function orphan(dir, id) {
  const ticket = await startCommand(fake(dir, "app_", { hangMs: 30_000 }, { id }));
  assert.ok(await until(() => existsSync(join(dir, "app_x.ipa.tmp"))));
  assert.ok(await until(() => readStatus(id, dir)?.commandPid !== undefined));
  process.kill(ticket.pid, "SIGKILL");
  assert.ok(await until(() => !pidAlive(ticket.pid), 3_000));
  assert.ok(groupAlive(ticket.pid), "the command should have outlived its runner");
  return ticket;
}

function reap(ticket) {
  try {
    if (ticket) process.kill(-ticket.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

test("a retry is refused while the previous command outlives its killed runner", async () => {
  const dir = tempDir();
  let first;
  try {
    first = await orphan(dir, "orphan");
    await assert.rejects(startCommand(fake(dir, "app_", {}, { id: "orphan" })), (error) => {
      assert.equal(error.code, "conflict");
      return true;
    });
    assert.ok(existsSync(join(dir, "app_x.ipa.tmp")), "the live command's partial was deleted");

    // reconcile stops the orphan, cleans up, and frees the id.
    assert.equal(reconcile(readStatus("orphan", dir), dir).state, "failed");
    assert.ok(!groupAlive(first.pid), "reconcile left the orphaned command running");
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")), "the orphan's partial was left behind");
    await startCommand(fake(dir, "app_", {}, { id: "orphan" }));
    assert.equal((await settled("orphan", dir)).state, "completed");
  } finally {
    reap(first);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Cancel stops a command whose runner was killed alone, then cleans up", async () => {
  const dir = tempDir();
  let first;
  try {
    first = await orphan(dir, "orphan-cancel");
    assert.equal(await killDownload(first, { statusDir: dir }), false);
    assert.ok(!groupAlive(first.pid), "Cancel left the orphaned command running");
    assert.equal(readStatus("orphan-cancel", dir).state, CANCELED);
    assert.ok(!existsSync(join(dir, "app_x.ipa.tmp")), "the orphan's partial was left behind");
  } finally {
    reap(first);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writes inside a preallocated file count as activity for the stall watchdog", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { bytes: 4096, inPlaceWrites: 10, inPlaceDelayMs: 300 }, { id: "prealloc", stallSeconds: 1 }),
    );
    const status = await settled("prealloc", dir);
    assert.equal(status.state, "completed", `stopped as ${status.error?.code}: ${status.error?.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("machine sleep longer than stallSeconds does not fail a healthy run on wake", async () => {
  const dir = tempDir();
  let ticket;
  try {
    ticket = await startCommand(
      fake(dir, "app_", { bytes: 6000, chunks: 6, chunkDelayMs: 800 }, { id: "sleepy", stallSeconds: 2 }),
    );
    assert.ok(await until(() => (readStatus("sleepy", dir)?.bytesDownloaded ?? 0) > 0));
    const { commandPid } = readStatus("sleepy", dir);
    // Sleep: freeze everything, longer than stallSeconds.
    process.kill(-ticket.pid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    // Wake. The runner's first tick lands before the command has written again,
    // which is the moment a wall-clock stall check fires.
    process.kill(ticket.pid, "SIGCONT");
    await new Promise((resolve) => setTimeout(resolve, 700));
    process.kill(commandPid, "SIGCONT");
    const status = await settled("sleepy", dir);
    assert.equal(status.state, "completed", `stopped as ${status.error?.code}: ${status.error?.message}`);
  } finally {
    try {
      if (ticket) process.kill(-ticket.pid, "SIGCONT");
    } catch {
      // Already gone.
    }
    reap(ticket);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failure with nothing on stderr names the command's last stdout line", async () => {
  // ipatool --format json writes its errors to stdout and leaves stderr empty.
  const dir = tempDir();
  try {
    const line = '{"level":"error","error":"unexpected response from Apple (HTTP 403)","success":false}';
    await startCommand(
      fake(dir, "app_", { lines: [{ text: `${line}\n` }], linesOnly: true, exitCode: 1 }, { id: "stdout-reason" }),
    );
    const status = await settled("stdout-reason", dir);
    assert.equal(status.state, "failed");
    assert.match(status.error.message, /HTTP 403/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a finished file left by an earlier run does not count as this run's progress", async () => {
  // Re-downloading an app already in the folder: the old .ipa matches the prefix.
  const dir = tempDir();
  try {
    const stale = join(dir, "app_old.ipa");
    writeFileSync(stale, Buffer.alloc(1_000_000));
    const anHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(stale, anHourAgo, anHourAgo);
    await startCommand(fake(dir, "app_", { bytes: 4096 }, { id: "stale-progress" }));
    const status = await settled("stale-progress", dir);
    assert.equal(status.state, "completed");
    assert.ok(status.bytesDownloaded < 1_000_000, `progress read the stale file: ${status.bytesDownloaded}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that keeps old mtimes still counts as activity for the stall watchdog", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      fake(dir, "app_", { bytes: 8000, chunks: 8, chunkDelayMs: 300, oldMtime: true }, { id: "old-mtime", stallSeconds: 1 }),
    );
    const status = await settled("old-mtime", dir);
    assert.equal(status.state, "completed", `stopped as ${status.error?.code}: ${status.error?.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs `fn` with `ps` off the PATH, so no process's start time can be read. */
async function withoutPs(fn) {
  const { PATH } = process.env;
  process.env.PATH = "/nonexistent";
  try {
    return await fn();
  } finally {
    process.env.PATH = PATH;
  }
}

// With `ps` out, a cancel is recorded but nothing is signaled, so the status
// says the work ended while it still runs. The next cancel has to stop it:
// until it does, `startCommand` refuses the id.
for (const [during, psOutAtLaunch, runnerDies] of [
  ["the cancel", false, false],
  ["the launch and the cancel", true, false],
  ["the cancel, and the runner then dies", false, true],
]) {
  test(`a second cancel stops a command the first could not: ps out during ${during}`, async () => {
    const dir = tempDir();
    let commandPid;
    try {
      const options = fake(dir, "app_", { hangMs: 20_000 }, { id: "unsignaled" });
      const start = () => startCommand(options);
      const ticket = await (psOutAtLaunch ? withoutPs(start) : start());
      assert.ok(await until(() => readStatus("unsignaled", dir)?.commandPid !== undefined), "the command never started");
      commandPid = readStatus("unsignaled", dir).commandPid;

      assert.equal(await withoutPs(() => killDownload({ id: "unsignaled" }, { statusDir: dir })), false);
      assert.equal(readStatus("unsignaled", dir).state, CANCELED);
      assert.ok(pidAlive(commandPid), "the first cancel was expected to signal nothing");

      if (runnerDies) {
        process.kill(ticket.pid, "SIGKILL");
        assert.ok(await until(() => !pidAlive(ticket.pid)), "the runner did not die");
        assert.ok(pidAlive(commandPid), "the command outlives its runner");
      }

      // With its runner dead, the command is stopped as an orphan: no group signal, so `false`.
      assert.equal(await killDownload({ id: "unsignaled" }, { statusDir: dir }), !runnerDies);
      assert.ok(await until(() => !pidAlive(commandPid), 3000), "the second cancel left the command running");
    } finally {
      if (commandPid !== undefined && pidAlive(commandPid)) process.kill(commandPid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a second cancel stops a command the first one hit before the command was on record", { skip: process.platform === "win32" }, async () => {
  // The runner's first status carries no `commandPid`; its second does. A cancel
  // recorded between the two, with `ps` out, settles the status without stopping
  // anything. A slow `ps` for the runner only holds that window open.
  const dir = tempDir();
  let ticket;
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ps"), '#!/bin/sh\nsleep 0.5\nexec /bin/ps "$@"\n', { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      ticket = await startCommand(fake(dir, "app_", { hangMs: 20_000 }, { id: "early" }));
    } finally {
      process.env.PATH = PATH;
    }
    assert.equal(readStatus("early", dir).commandPid, undefined, "missed the window between the two writes");

    assert.equal(await withoutPs(() => killDownload({ id: "early" }, { statusDir: dir })), false);
    assert.equal(readStatus("early", dir).state, CANCELED);
    assert.equal(readStatus("early", dir).commandPid, undefined, "missed the window between the two writes");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(readStatus("early", dir).state, CANCELED, "a later write undid the cancel");
    assert.ok(pidAlive(ticket.pid), "the first cancel was expected to signal nothing");

    assert.equal(await killDownload({ id: "early" }, { statusDir: dir }), true, "the second cancel was refused");
    assert.ok(await until(() => !groupAlive(ticket.pid), 3000), "the second cancel left the command running");
  } finally {
    reap(ticket);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that never started deletes nothing", async () => {
  // Nothing ran, so a file matching the cleanup spec belongs to an earlier download.
  const dir = tempDir();
  try {
    const earlier = join(dir, "app_earlier.ipa");
    writeFileSync(earlier, "a finished download from before");
    await startCommand({
      id: "never-ran",
      argv: [join(dir, "no-such-tool")],
      statusDir: dir,
      cleanupOnFailure: [{ dir, namePrefix: "app_", suffixes: [".ipa"] }],
    });
    const status = await settled("never-ran", dir);
    assert.equal(status.state, "failed");
    assert.match(status.error.message, /ENOENT/);
    assert.ok(existsSync(earlier), "a command that never ran deleted an earlier download");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [caller, settle] of [
  ["reconcile", (dir) => reconcile(readStatus("no-boot", dir), dir)],
  ["killDownload", (dir) => killDownload({ id: "no-boot" }, { statusDir: dir })],
]) {
  test(`${caller} deletes nothing for a runner that never booted`, async () => {
    // Nothing ran: the status is the launcher's fallback seed, with no
    // `commandPid`, and a matching file belongs to an earlier download.
    const dir = tempDir();
    try {
      const earlier = join(dir, "app_earlier.ipa");
      writeFileSync(earlier, "a finished download from before");
      const broken = join(dir, "broken-runner.cjs");
      writeFileSync(broken, "process.exit(1);\n");
      const cleanupOnFailure = [{ dir, namePrefix: "app_", suffixes: [".ipa"] }];
      // In a fresh process: this one has already cached the real runner's path.
      const started = spawnSync(process.execPath, [startAndExit, JSON.stringify(fake(dir, "app_", {}, { id: "no-boot", cleanupOnFailure }))], {
        env: { ...process.env, RAYCAST_DOWNLOADER_RUNNER: broken },
      });
      assert.equal(started.status, 0, String(started.stderr));
      const ticket = JSON.parse(String(started.stdout));
      const seed = readStatus("no-boot", dir);
      assert.equal(seed.state, "starting");
      assert.equal(seed.commandPid, undefined);
      assert.ok(await until(() => !pidAlive(ticket.pid)), "the broken runner is still running");

      await settle(dir);
      assert.equal(readStatus("no-boot", dir).state, caller === "reconcile" ? "failed" : CANCELED);
      assert.ok(existsSync(earlier), `${caller} deleted an earlier download`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
