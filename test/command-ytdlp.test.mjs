// The `kind: "ytdlp"` branch of the command runner, driven end to end through
// `startCommand` with a fixture that replays yt-dlp's output (see
// `fixtures/ytdlp-replay.mjs`). Every argv carries `ytdlpProgressArgs()` after
// the fixture path and before the positional spec, as a real caller's would.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { startCommand } from "../dist/command.js";
import { killDownload } from "../dist/detach.js";
import { isStalled, readStatus } from "../dist/status.js";
import { ytdlpProgressArgs } from "../dist/ytdlp.js";

const replay = fileURLToPath(new URL("./fixtures/ytdlp-replay.mjs", import.meta.url));
const transcript = (name) => fileURLToPath(new URL(`./fixtures/ytdlp/${name}`, import.meta.url));
const NODE = basename(process.execPath);

/** The package's state string, spelled as the API spells it. */
const CANCELED = "cancelled"; // us-english-ok: DownloadState value

function tempDir() {
  return mkdtempSync(join(tmpdir(), "command-ytdlp-test-"));
}

/** `startCommand` options that replay `steps` under the yt-dlp preset. */
function ytdlp(dir, id, steps, { exit = 0, progress = {}, ...extra } = {}) {
  return {
    id,
    statusDir: dir,
    argv: [process.execPath, replay, ...ytdlpProgressArgs(), JSON.stringify({ steps, exit })],
    progress: { kind: "ytdlp", ...progress },
    ...extra,
  };
}

// Protocol lines, shaped like the preset's output.
const B = (fields = { format_id: "1" }) => ({ out: `RDL1 B ${JSON.stringify(fields)}\n` });
const P = (stream, downloaded, total, extra = {}) => ({
  out: `RDL1 P ${JSON.stringify({ status: "downloading", downloaded_bytes: downloaded, total_bytes: total, ...extra })} ${JSON.stringify({ format_id: stream })}\n`,
});
const F = (stream, downloaded) => ({
  out: `RDL1 P ${JSON.stringify({ status: "finished", downloaded_bytes: downloaded, total_bytes: downloaded })} ${JSON.stringify({ format_id: stream })}\n`,
});
const Q = { out: "RDL1 Q {}\n" };
const M = (path) => ({ out: `RDL1 M ${JSON.stringify(path)}\n` });
const E = { out: "RDL1 E {}\n" };
const sleep = (ms) => ({ sleep: ms });
const SILENCE = sleep(30_000);
const destination = (path) => ({ out: `[download] Destination: ${path}\n` });

async function settled(id, dir, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && ["completed", "failed", CANCELED].includes(status.state)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`status ${id} did not settle; last: ${JSON.stringify(readStatus(id, dir))}`);
}

/** Every status read until the run settles, polled every 25ms. */
async function observe(id, dir, timeoutMs = 20_000) {
  const seen = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status) seen.push(status);
    if (status && ["completed", "failed", CANCELED].includes(status.state)) return seen;
    await new Promise((resolve) => setTimeout(resolve, 25));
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

const droppedLine = (n) => `[${n} bytes of other stdout not kept]\n`;

// ── Stall clock: Q to M is the only pause ───────────────────────────────────
//
// Each stalling scenario opens with LEAD_MS of silence (under STALL) and ends
// in silence. A run that stalls from the right place has a `lastByteAt` after
// the lead-in, and its stall comes a full STALL after that last event.

const STALL = 2;
const LEAD_MS = 1200;

async function assertStallsAfterLastEvent(dir, id, steps, extra = {}) {
  await startCommand(ytdlp(dir, id, [sleep(LEAD_MS), ...steps, SILENCE], { stallSeconds: STALL, ...extra }));
  const status = await settled(id, dir);
  assert.equal(status.state, "failed", JSON.stringify(status));
  assert.equal(status.error.code, "stalled");
  assert.ok(status.lastByteAt - status.startedAt >= LEAD_MS, `the last event did not advance lastByteAt: ${status.lastByteAt - status.startedAt}ms`);
  assert.ok(status.finishedAt - status.lastByteAt >= STALL * 1000, "stalled before the silence lasted stallSeconds");
  return status;
}

describe("stall clock", { concurrency: true }, () => {
  test("a silent gap longer than stallSeconds after Q does not stall, and reads as finalizing", async () => {
    const dir = tempDir();
    try {
      await startCommand(
        ytdlp(dir, "q-gap", [B(), P("1", 500, 1000), F("1", 1000), Q, sleep(STALL * 1000 + 1000), M("/tmp/x/a.mp4"), E], {
          stallSeconds: STALL,
        }),
      );
      const seen = await observe("q-gap", dir);
      const final = seen.at(-1);
      assert.equal(final.state, "completed", JSON.stringify(final.error));
      const finalizing = seen.filter((s) => s.state === "finalizing");
      assert.ok(finalizing.length > 0, "no status read during the gap was finalizing");
      // The stall clock is persisted, and it is fresh while finalizing.
      const late = finalizing.at(-1);
      assert.ok(typeof late.stallClockAt === "number" && late.heartbeatAt - late.stallClockAt < 100, JSON.stringify(late));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a silent gap after M and before E stalls", async () => {
    const dir = tempDir();
    try {
      const status = await assertStallsAfterLastEvent(dir, "m-gap", [B(), F("1", 1000), Q, M("/tmp/x/a.mp4")]);
      assert.deepEqual(status.outputPaths, ["/tmp/x/a.mp4"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a silent gap after the last finished and before Q stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "pre-q-gap", [B(), P("1", 500, 1000), F("1", 1000)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a silent gap after E stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "e-gap", [B(), F("1", 1000), Q, M("/tmp/x/a.mp4"), E]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B, an [Exec] line, then silence with no P stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "exec-before", [B(), { out: "[Exec] Executing command: sleep 60\n" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("E, an [Exec] line, silence and no next B stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "exec-after", [
        B({ format_id: "1", playlist_index: 1, n_entries: 2 }),
        F("1", 1000),
        Q,
        M("/tmp/x/a.mp4"),
        E,
        { out: "[Exec] Executing command: sleep 60\n" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the format loop: B, Q, M, then silence with no next B and no E stalls", async () => {
    const dir = tempDir();
    try {
      const status = await assertStallsAfterLastEvent(dir, "format-loop", [B(), F("1", 1000), Q, M("/tmp/x/a.f1.mp4")]);
      assert.equal(status.state, "failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Q, then a stderr ERROR: Postprocessing line, then silence stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "pp-error", [
        B(),
        F("1", 1000),
        Q,
        sleep(100),
        { err: "ERROR: Postprocessing: Conversion failed!\n" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("leaving finalizing by an ERROR: restarts the stall clock (R-t4a): a short silence after it does not stall", async () => {
    const dir = tempDir();
    try {
      await startCommand(
        ytdlp(
          dir,
          "pp-error-restart",
          [
            B(),
            F("1", 1000),
            Q,
            sleep(STALL * 1000 + 1000),
            { err: "ERROR: Postprocessing: Conversion failed!\n" },
            sleep(1000),
          ],
          { exit: 1, stallSeconds: STALL },
        ),
      );
      const status = await settled("pp-error-restart", dir);
      assert.equal(status.state, "failed");
      assert.notEqual(status.error.code, "stalled", status.error.message);
      assert.equal(status.exitCode, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stderr ERROR: before a stdout Q blocks finalizing until the next B, so silence stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "error-then-q", [
        B(),
        F("1", 1000),
        { err: "ERROR: Postprocessing: Conversion failed!\n" },
        sleep(200),
        Q,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the conservative miss: an ERROR: during before_dl leaves the merge unpaused, so it stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "before-dl-error", [
        B(),
        { err: "ERROR: unable to download video thumbnail (before_dl): HTTP Error 404\n" },
        sleep(100),
        F("1", 1000),
        Q,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("silence before a stream finishes stalls", async () => {
    const dir = tempDir();
    try {
      await assertStallsAfterLastEvent(dir, "mid-stream", [B(), P("1", 100, 1000)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Terminal snapshot and the stdout log ────────────────────────────────────

test("a whole playlist transcript plus an unterminated final E: the terminal status has it all", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      ytdlp(dir, "playlist", [{ outFile: transcript("playlist.txt"), dropLast: 2 }, { out: 'RDL1 E {"playlist_index": 2}' }]),
    );
    const status = await settled("playlist", dir);
    assert.equal(status.state, "completed", JSON.stringify(status.error));
    assert.equal(status.bytesDownloaded, 136888 + 196363);
    assert.equal(status.totalBytes, 136888 + 196363);
    assert.equal(status.itemIndex, 2);
    assert.equal(status.itemCount, 2);
    assert.equal(status.itemsSkipped, 0);
    assert.deepEqual(status.outputPaths, ["/tmp/x/Me at the zoo [jNQXAC9IVRw].mp4", "/tmp/x/me at - the zoo [A1qrLO8KQiI].mp4"]);
    assert.equal(status.outputPath, "/tmp/x/me at - the zoo [A1qrLO8KQiI].mp4");
    assert.equal(status.speedBytesPerSec, undefined);
    assert.equal(status.etaSeconds, undefined);
    assert.match(readFileSync(status.stdoutPath, "utf8"), /^RDL1 E \{"playlist_index": 2\}\n\[\d+ bytes of other stdout not kept\]\n$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stdoutPath holds B, Q, M and E but no P, even when a P record is split across two writes", async () => {
  const dir = tempDir();
  try {
    const split = P("1", 700, 1000).out;
    const p1 = P("1", 300, 1000).out;
    const f = F("1", 1000).out;
    await startCommand(
      ytdlp(dir, "no-p", [
        B(),
        { out: p1 },
        { out: split.slice(0, 20) },
        sleep(60),
        { out: split.slice(20) },
        { out: f },
        Q,
        M("/tmp/x/a.mp4"),
        E,
      ]),
    );
    const status = await settled("no-p", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.bytesDownloaded, 1000);
    const pBytes = Buffer.byteLength(p1 + split + f);
    assert.equal(
      readFileSync(status.stdoutPath, "utf8"),
      `RDL1 B {"format_id":"1"}\nRDL1 Q {}\nRDL1 M "/tmp/x/a.mp4"\nRDL1 E {}\n${droppedLine(pBytes)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the stdout guard keeps info JSON, foreign prints and media off disk, whole or split across writes", async () => {
  const dir = tempDir();
  try {
    const info = '{"id": "x", "url": "https://media.example.com/v.mp4?sig=FAKE-SIGNED-SECRET", "formats": []}\n';
    const config = "CONFIG-PRINT mov_bbb\n";
    const marker = "MEDIA-MARKERÞ­";
    const media = 2 * 1024 * 1024;
    const variants = {
      whole: [{ out: info }, { out: config }, { outFill: media, marker }, { out: "\n" }],
      split: [
        { out: info.slice(0, 30) },
        sleep(40),
        { out: info.slice(30) + config.slice(0, 5) },
        sleep(40),
        { out: config.slice(5) },
        { outFill: media / 2, marker },
        sleep(40),
        { outFill: media / 2, marker },
        sleep(40),
        { out: "\n" },
      ],
    };
    for (const [name, junk] of Object.entries(variants)) {
      const id = `guard-${name}`;
      await startCommand(ytdlp(dir, id, [B(), ...junk, F("1", 1000), Q, M("/tmp/x/a.mp4"), E]));
      const status = await settled(id, dir);
      assert.equal(status.state, "completed", `${name}: ${JSON.stringify(status.error)}`);
      const log = readFileSync(status.stdoutPath);
      assert.equal(log.indexOf("FAKE-SIGNED-SECRET"), -1, `${name}: the signed URL reached stdoutPath`);
      assert.equal(log.indexOf("CONFIG-PRINT"), -1, `${name}: a foreign print reached stdoutPath`);
      assert.equal(log.indexOf("MEDIA-MARKER"), -1, `${name}: media bytes reached stdoutPath`);
      const text = log.toString("utf8");
      assert.match(text, /^RDL1 B \{"format_id":"1"\}\nRDL1 Q \{\}\nRDL1 M "\/tmp\/x\/a\.mp4"\nRDL1 E \{\}\n\[\d+ bytes of other stdout not kept\]\n$/, name);
      assert.deepEqual(status.outputPaths, ["/tmp/x/a.mp4"], name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("overflow framing: a fake M at the end of a 100 KiB line is neither logged nor parsed", async () => {
  const dir = tempDir();
  try {
    const fakeM = 'RDL1 M "/tmp/x/fake"';
    const long = "x".repeat(100 * 1024 - fakeM.length) + fakeM;

    await startCommand(ytdlp(dir, "overflow", [B(), Q, { out: `${long}\n` }, E]));
    let status = await settled("overflow", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.outputPaths, undefined, "the fake M was parsed");
    assert.equal(status.itemsSkipped, 1, "the real E after the overlong line was not parsed");
    assert.equal(readFileSync(status.stdoutPath, "utf8"), `RDL1 B {"format_id":"1"}\nRDL1 Q {}\nRDL1 E {}\n${droppedLine(100 * 1024 + 1)}`);

    // The same line left unterminated at close.
    await startCommand(ytdlp(dir, "overflow-close", [B(), { out: long }]));
    status = await settled("overflow-close", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.outputPaths, undefined, "the unterminated fake M was parsed");
    assert.equal(readFileSync(status.stdoutPath, "utf8"), `RDL1 B {"format_id":"1"}\n${droppedLine(100 * 1024)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dropped count is in source bytes, for multi-byte UTF-8 split across writes", async () => {
  const dir = tempDir();
  try {
    const short = Buffer.from("[youtube] Ünïcödé 漢字 title\n");
    const long = Buffer.from(`${"漢".repeat(30_000)}\n`); // 90 KiB of 3-byte characters: overflows
    const cut = short.indexOf(Buffer.from("漢")) + 1; // inside the character
    const steps = [
      B(),
      Q,
      { outB64: short.subarray(0, cut).toString("base64") },
      sleep(40),
      { outB64: short.subarray(cut).toString("base64") },
      { outB64: long.subarray(0, 40_001).toString("base64") },
      sleep(40),
      { outB64: long.subarray(40_001).toString("base64") },
      E,
    ];
    await startCommand(ytdlp(dir, "utf8-count", steps));
    const status = await settled("utf8-count", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.itemsSkipped, 1);
    assert.equal(
      readFileSync(status.stdoutPath, "utf8"),
      `RDL1 B {"format_id":"1"}\nRDL1 Q {}\nRDL1 E {}\n${droppedLine(short.length + long.length)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a --simulate run that dumps 2 MiB of JSON, prints no M and exits 0 completes with no outputPath", async () => {
  const dir = tempDir();
  try {
    const bytes = 2 * 1024 * 1024;
    await startCommand(ytdlp(dir, "simulate", [{ outFill: bytes, marker: '{"id": "SIMULATED", "formats": []}' }, { out: "\n" }]));
    const status = await settled("simulate", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.outputPath, undefined);
    assert.equal(status.outputPaths, undefined);
    assert.equal(readFileSync(status.stdoutPath, "utf8"), droppedLine(bytes + 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unread output: a 256 KiB burst and a final E, then an immediate exit, still reach the status", async () => {
  const dir = tempDir();
  try {
    await startCommand(ytdlp(dir, "burst", [B(), Q, { outFill: 256 * 1024, marker: "[download] noise\n" }, { out: "\n" }, E]));
    const status = await settled("burst", dir);
    assert.equal(status.state, "completed");
    assert.equal(status.itemsSkipped, 1, "the final E was not parsed");
    assert.match(readFileSync(status.stdoutPath, "utf8"), /^RDL1 E \{\}$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Failure reasons ─────────────────────────────────────────────────────────

describe("failure reasons", { concurrency: true }, () => {
  test("the last ERROR: line wins over later warnings, even past a CappedLog truncation", async () => {
    const dir = tempDir();
    try {
      const error = "ERROR: [youtube] jNQXAC9IVRw: Requested format is not available";
      await startCommand(
        ytdlp(
          dir,
          "reason",
          [
            B(),
            { errFill: 1200 * 1024, line: "WARNING: before" },
            { err: `${error}\n` },
            { errFill: 1100 * 1024, line: "WARNING: after" },
            { err: "WARNING: retrying\n" },
          ],
          { exit: 1 },
        ),
      );
      const status = await settled("reason", dir, 30_000);
      assert.equal(status.state, "failed");
      assert.ok(!readFileSync(status.stderrPath, "utf8").includes(error), "the log still holds the ERROR line; the test proves nothing");
      assert.equal(status.error.message, `${NODE} exited with code 1. ${error}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no ERROR: line the reason is stderr's last line", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "no-error", [B(), { err: "WARNING: a\nsomething last\n" }], { exit: 1 }));
      const status = await settled("no-error", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. something last`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with empty stderr the message has no stdout reason", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "empty-stderr", [B(), { out: "[info] something human\n" }], { exit: 1 }));
      const status = await settled("empty-stderr", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1.`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stdoutPattern command still falls back to its stdout's last line", async () => {
    const dir = tempDir();
    try {
      await startCommand(
        ytdlp(dir, "pattern-stdout", [{ out: "progress 1/2\nfatal: from stdout\n" }], {
          exit: 1,
          progress: { kind: "stdoutPattern", pattern: "^progress (?<bytes>\\d+)/(?<total>\\d+)$" },
        }),
      );
      const status = await settled("pattern-stdout", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. fatal: from stdout`);
      assert.equal(readFileSync(status.stdoutPath, "utf8"), "progress 1/2\nfatal: from stdout\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: an ERROR: prefix split across two stderr writes", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "split-prefix", [{ err: "ERR" }, sleep(60), { err: "OR: boom\nWARNING: later\n" }], { exit: 1 }));
      const status = await settled("split-prefix", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. ERROR: boom`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: an unterminated final ERROR: line at exit", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "unterminated-error", [{ err: "WARNING: a\nERROR: last words" }], { exit: 1 }));
      const status = await settled("unterminated-error", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. ERROR: last words`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: an ERROR: line longer than 4 KiB is reported as its first 4 KiB", async () => {
    const dir = tempDir();
    try {
      const line = `ERROR: ${"x".repeat(10_000)}`;
      await startCommand(ytdlp(dir, "long-error", [{ err: `${line}\nWARNING: w\n` }], { exit: 1 }));
      const status = await settled("long-error", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. ${line.slice(0, 4096)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: a colored ERROR: has its escapes removed", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "ansi", [{ err: "\x1b[0;31mERROR:\x1b[0m colored boom\nWARNING: w\n" }], { exit: 1 }));
      const status = await settled("ansi", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. ERROR: colored boom`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: ERROR: then WARNING:, the ERROR wins", async () => {
    const dir = tempDir();
    try {
      await startCommand(ytdlp(dir, "error-warning", [{ err: "ERROR: first\nWARNING: second\n" }], { exit: 1 }));
      const status = await settled("error-warning", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. ERROR: first`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: a stdoutPattern command's reason is unchanged (last stderr line)", async () => {
    const dir = tempDir();
    try {
      await startCommand(
        ytdlp(dir, "pattern-stderr", [{ err: "ERROR: a\nWARNING: b\n" }], {
          exit: 1,
          progress: { kind: "stdoutPattern", pattern: "^progress (?<bytes>\\d+)/(?<total>\\d+)$" },
        }),
      );
      const status = await settled("pattern-stderr", dir);
      assert.equal(status.error.message, `${NODE} exited with code 1. WARNING: b`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tracker: every ERROR: line feeds the reducer, ending finalizing", async () => {
    const dir = tempDir();
    try {
      await startCommand(
        ytdlp(dir, "error-ends-finalizing", [
          B(),
          F("1", 1000),
          Q,
          sleep(1200),
          { err: "ERROR: Postprocessing: Conversion failed!\n" },
          sleep(1200),
          M("/tmp/x/a.mp4"),
          E,
        ]),
      );
      const states = (await observe("error-ends-finalizing", dir)).map((s) => s.state);
      const first = states.indexOf("finalizing");
      assert.ok(first !== -1, `never finalizing: ${states.join(",")}`);
      assert.ok(states.slice(first).includes("downloading"), `the ERROR: line did not end finalizing: ${states.join(",")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[F17] the protocol on stderr (-o -) fails as validation, and stdout keeps only the dropped-bytes line", async () => {
    const dir = tempDir();
    try {
      const media = 300 * 1024;
      await startCommand(
        ytdlp(dir, "o-dash", [
          { err: 'RDL1 B {"format_id": "18"}\n' },
          { outFill: media, marker: "MEDIA-MARKER" },
          { err: 'RDL1 M "/tmp/x/a.mp4"\n' },
        ]),
      );
      const status = await settled("o-dash", dir);
      assert.equal(status.state, "failed");
      assert.equal(status.error.code, "validation");
      assert.match(status.error.message, /-o -/);
      assert.equal(readFileSync(status.stdoutPath, "utf8"), droppedLine(media));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("speed and ETA appear in a downloading heartbeat and are unset while finalizing", async () => {
  const dir = tempDir();
  try {
    await startCommand(
      ytdlp(dir, "speed", [
        B({ format_id: "1", filesize_approx: 10_000 }),
        P("1", 2000, 10_000, { speed: 1000, eta: 3 }),
        sleep(1200),
        Q,
        sleep(1200),
        M("/tmp/x/a.mp4"),
        E,
      ]),
    );
    const seen = await observe("speed", dir);
    const downloading = seen.find((s) => s.state === "downloading" && s.bytesDownloaded === 2000);
    assert.ok(downloading, "no downloading heartbeat with the P's bytes");
    assert.equal(downloading.speedBytesPerSec, 1000);
    assert.equal(downloading.etaSeconds, 8);
    const finalizing = seen.find((s) => s.state === "finalizing");
    assert.ok(finalizing, "no finalizing status");
    assert.equal(finalizing.speedBytesPerSec, undefined);
    assert.equal(finalizing.etaSeconds, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Uses `kind: "ytdlp"` with the replay fixture: it persists `stallClockAt`, which is
// the field the exported `isStalled` reads, and the fixture's sleeps give the
// silence a wake test needs. The existing watchFiles wake test covers the
// runner's abort decision for that kind; this one adds the ytdlp kind and the
// exported check.
test("a machine sleep longer than stallSeconds neither aborts the run nor reads as stalled on wake", async () => {
  const dir = tempDir();
  let ticket;
  try {
    ticket = await startCommand(
      ytdlp(
        dir,
        "wake",
        [B({ format_id: "1", filesize_approx: 1000 }), P("1", 100, 1000), sleep(2500), P("1", 500, 1000), F("1", 1000), Q, M("/tmp/x/a.mp4"), E],
        { stallSeconds: 2 },
      ),
    );
    assert.ok(await until(() => (readStatus("wake", dir)?.bytesDownloaded ?? 0) >= 100));
    const { commandPid } = readStatus("wake", dir);
    // Sleep: freeze the runner and the command, longer than stallSeconds.
    process.kill(-ticket.pid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const wokeAt = Date.now();
    // Wake the runner alone. Its first tick lands before the command has written
    // again, which is the moment a wall-clock stall check fires.
    process.kill(ticket.pid, "SIGCONT");
    const beat = await until(() => (readStatus("wake", dir)?.heartbeatAt ?? 0) > wokeAt, 3000);
    // Wake the command at once: the runner's own abort re-arms at wokeAt + stallSeconds.
    process.kill(commandPid, "SIGCONT");
    assert.ok(beat, "no heartbeat after the wake");
    const afterWake = readStatus("wake", dir);
    assert.equal(afterWake.state, "downloading", JSON.stringify(afterWake));
    assert.equal(isStalled(afterWake, 2000), false, `stallClockAt ${afterWake.stallClockAt}, lastByteAt ${afterWake.lastByteAt}`);
    const status = await settled("wake", dir);
    assert.equal(status.state, "completed", `stopped as ${status.error?.code}: ${status.error?.message}`);
  } finally {
    try {
      if (ticket) {
        process.kill(-ticket.pid, "SIGCONT");
        // Reap, so nothing is still writing when the directory goes.
        process.kill(-ticket.pid, "SIGKILL");
      }
    } catch {
      // Already gone.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Intermediate cleanup ────────────────────────────────────────────────────

/** A root with `tmp/` (as `-P temp:` makes), `home/` and `outside/`, and the files of the cleanup test. */
function cleanupTree() {
  const root = tempDir();
  for (const sub of ["tmp", "home", "outside"]) mkdirSync(join(root, sub));
  const at = (path) => join(root, path);
  for (const path of [
    "tmp/Title.f1.mp4",
    "tmp/Title.f2.mp4.part",
    "tmp/Title.f2.mp4.part-Frag3",
    "tmp/Title.f2.mp4.part-Frag4.part",
    "home/Title.temp.mp4",
    "tmp/Title.f2.mp4.part.bak",
    "tmp/Other.f1.mp4.part",
    "outside/target",
  ]) {
    writeFileSync(at(path), "data");
  }
  symlinkSync(at("outside/target"), at("tmp/Title.f2.mp4.ytdl"));
  return { root, at };
}

const PARTIALS = ["tmp/Title.f2.mp4.part", "tmp/Title.f2.mp4.part-Frag3", "tmp/Title.f2.mp4.part-Frag4.part"];
const KEPT = ["tmp/Title.f1.mp4", "home/Title.temp.mp4", "tmp/Title.f2.mp4.part.bak", "tmp/Other.f1.mp4.part", "outside/target"];

const cleanupSteps = [
  B({ format_id: "1+2", requested_formats: ["1", "2"] }),
  destination("tmp/Title.f1.mp4"),
  P("1", 100, 1000),
  F("1", 1000),
  destination("tmp/Title.f2.mp4"),
  P("2", 100, 1000),
  { err: "ERROR: unable to download video data: HTTP Error 403: Forbidden\n" },
];

const exists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

describe("intermediate cleanup", { concurrency: true }, () => {
  test("with cleanupIntermediates, a failure deletes exactly the partial downloads", async () => {
    const { root, at } = cleanupTree();
    try {
      await startCommand(ytdlp(root, "clean", cleanupSteps, { exit: 1, cwd: root, progress: { cleanupIntermediates: true } }));
      const status = await settled("clean", root);
      assert.equal(status.state, "failed");
      for (const path of PARTIALS) assert.ok(!exists(at(path)), `${path} survived`);
      for (const path of KEPT) assert.ok(existsSync(at(path)), `${path} was deleted`);
      assert.ok(lstatSync(at("tmp/Title.f2.mp4.ytdl")).isSymbolicLink(), "the symlink was deleted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without the option, a failure deletes nothing", async () => {
    const { root, at } = cleanupTree();
    try {
      await startCommand(ytdlp(root, "no-clean", cleanupSteps, { exit: 1, cwd: root }));
      assert.equal((await settled("no-clean", root)).state, "failed");
      for (const path of [...PARTIALS, ...KEPT, "tmp/Title.f2.mp4.ytdl"]) assert.ok(exists(at(path)), `${path} was deleted`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exit 0 deletes nothing", async () => {
    const { root, at } = cleanupTree();
    try {
      await startCommand(ytdlp(root, "ok-clean", cleanupSteps, { exit: 0, cwd: root, progress: { cleanupIntermediates: true } }));
      assert.equal((await settled("ok-clean", root)).state, "completed");
      for (const path of [...PARTIALS, ...KEPT, "tmp/Title.f2.mp4.ytdl"]) assert.ok(exists(at(path)), `${path} was deleted`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a playlist whose item 1 printed M and item 2 failed keeps item 1's partials", async () => {
    const { root, at } = cleanupTree();
    try {
      writeFileSync(at("tmp/A.f1.mp4.part"), "a");
      writeFileSync(at("tmp/B.f1.mp4.part"), "b");
      await startCommand(
        ytdlp(
          root,
          "playlist-clean",
          [
            B({ format_id: "1", playlist_index: 1, n_entries: 2 }),
            destination("tmp/A.f1.mp4"),
            F("1", 1000),
            Q,
            M(at("home/A.mp4")),
            E,
            B({ format_id: "1", playlist_index: 2, n_entries: 2 }),
            destination("tmp/B.f1.mp4"),
            P("1", 100, 1000),
          ],
          { exit: 1, cwd: root, progress: { cleanupIntermediates: true } },
        ),
      );
      assert.equal((await settled("playlist-clean", root)).state, "failed");
      assert.ok(existsSync(at("tmp/A.f1.mp4.part")), "item 1's partial was deleted");
      assert.ok(!existsSync(at("tmp/B.f1.mp4.part")), "item 2's partial survived");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed item's candidate that is another item's finished file is kept", async () => {
    const root = tempDir();
    const at = (path) => join(root, path);
    try {
      mkdirSync(at("out"));
      writeFileSync(at("out/Lecture.part"), "item 2's finished file");
      await startCommand(
        ytdlp(
          root,
          "collide-clean",
          [
            B({ format_id: "1", playlist_index: 1, n_entries: 2 }),
            destination("out/Lecture"),
            P("1", 100, 1000),
            { err: "ERROR: unable to download video data: HTTP Error 403: Forbidden\n" },
            B({ format_id: "1", playlist_index: 2, n_entries: 2 }),
            destination("out/Lecture.part"),
            F("1", 1000),
            Q,
            M(at("out/Lecture.part")),
            E,
          ],
          { exit: 1, cwd: root, progress: { cleanupIntermediates: true } },
        ),
      );
      assert.equal((await settled("collide-clean", root)).state, "failed");
      assert.ok(existsSync(at("out/Lecture.part")), "item 2's finished file was deleted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Same collision through a different spelling of the same file: the lexical
  // keep check misses it, the filesystem identity check must not.
  const collide = async (root, id, failedDestination, finishedPath) => {
    await startCommand(
      ytdlp(
        root,
        id,
        [
          B({ format_id: "1", playlist_index: 1, n_entries: 2 }),
          destination(failedDestination),
          P("1", 100, 1000),
          { err: "ERROR: unable to download video data: HTTP Error 403: Forbidden\n" },
          B({ format_id: "1", playlist_index: 2, n_entries: 2 }),
          destination(finishedPath),
          F("1", 1000),
          Q,
          M(finishedPath),
          E,
        ],
        { exit: 1, cwd: root, progress: { cleanupIntermediates: true } },
      ),
    );
    assert.equal((await settled(id, root)).state, "failed");
  };

  test("a finished file named by a case alias of a failed item's candidate is kept", async (t) => {
    const root = tempDir();
    try {
      writeFileSync(join(root, "probe"), "");
      if (!existsSync(join(root, "PROBE"))) {
        t.skip("the temp volume is case-sensitive, so a case alias cannot name the same file");
        return;
      }
      writeFileSync(join(root, "lecture.part"), "item 2's finished file");
      await collide(root, "case-clean", join(root, "Lecture"), join(root, "lecture.part"));
      assert.ok(existsSync(join(root, "lecture.part")), "item 2's finished file was deleted through its case alias");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a finished file reached through a symlinked parent of a failed item's candidate is kept", async () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "link"));
      writeFileSync(join(root, "real/Lecture.part"), "item 2's finished file");
      await collide(root, "symlink-clean", join(root, "link/Lecture"), join(root, "real/Lecture.part"));
      assert.ok(existsSync(join(root, "real/Lecture.part")), "item 2's finished file was deleted through the symlinked parent");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a keep path that cannot be checked (not ENOENT) blocks the whole cleanup pass", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("running as root, where chmod 000 does not block access");
      return;
    }
    const root = tempDir();
    try {
      mkdirSync(join(root, "real"));
      mkdirSync(join(root, "gate"));
      symlinkSync(join(root, "real"), join(root, "gate/link"));
      writeFileSync(join(root, "real/Lecture.part"), "item 2's finished file");
      chmodSync(join(root, "gate"), 0o000);
      await collide(root, "eacces-clean", join(root, "real/Lecture"), join(root, "gate/link/Lecture.part"));
      assert.ok(existsSync(join(root, "real/Lecture.part")), "item 2's finished file was deleted while its keep path could not be checked");
      const stderr = readFileSync(readStatus("eacces-clean", root).stderrPath, "utf8");
      assert.match(stderr, /partial download file\(s\) could not be deleted/);
    } finally {
      try {
        chmodSync(join(root, "gate"), 0o755);
      } catch {
        // Already gone.
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cancel (killDownload) deletes the same set as a failure", async () => {
    const { root, at } = cleanupTree();
    try {
      const ticket = await startCommand(
        ytdlp(root, "cancel-clean", [...cleanupSteps, SILENCE], { cwd: root, progress: { cleanupIntermediates: true } }),
      );
      assert.ok(
        await until(() => (readStatus("cancel-clean", root)?.bytesDownloaded ?? 0) >= 1100, 5_000),
        "the runner never reported the second stream",
      );
      await killDownload(ticket, { statusDir: root });
      assert.equal((await settled("cancel-clean", root)).state, CANCELED);
      for (const path of PARTIALS) assert.ok(!exists(at(path)), `${path} survived`);
      for (const path of KEPT) assert.ok(existsSync(at(path)), `${path} was deleted`);
      assert.ok(lstatSync(at("tmp/Title.f2.mp4.ytdl")).isSymbolicLink(), "the symlink was deleted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
