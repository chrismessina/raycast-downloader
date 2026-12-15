/**
 * Real yt-dlp through `startCommand` with the `ytdlp` progress preset. Checks
 * template expansion and path capture only; the replay tests cover streams,
 * playlists and merges. Network; skipped under SKIP_INTEGRATION=1 or when
 * yt-dlp is not installed. Not YouTube: a plain mp4 needs no challenge solver.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";

import { startCommand } from "../dist/command.js";
import { readStatus } from "../dist/status.js";
import { ytdlpProgressArgs } from "../dist/ytdlp.js";

const URL_UNDER_TEST = "https://www.w3schools.com/html/mov_bbb.mp4";

function findYtdlp() {
  try {
    return execFileSync("which", ["yt-dlp"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

const YTDLP = findYtdlp();
const SKIP =
  process.env.SKIP_INTEGRATION === "1" ? "SKIP_INTEGRATION=1" : YTDLP ? false : "yt-dlp is not on PATH";

async function settled(id, dir, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && ["completed", "failed", "cancelled"].includes(status.state)) return status; // us-english-ok: DownloadState value
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`status ${id} did not settle; last: ${JSON.stringify(readStatus(id, dir))}`);
}

test("real yt-dlp: completes with the output path captured", { skip: SKIP }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ytdlp-int-")));
  try {
    const id = "ytdlp-int";
    await startCommand({
      id,
      statusDir: dir,
      cwd: dir,
      argv: [YTDLP, "-P", dir, "-o", "%(id)s.%(ext)s", ...ytdlpProgressArgs(), URL_UNDER_TEST],
      progress: { kind: "ytdlp" },
    });
    const final = await settled(id, dir);

    assert.equal(final.state, "completed", `error: ${JSON.stringify(final.error)}`);
    assert.ok(final.outputPath, "outputPath must be set");
    assert.ok(isAbsolute(final.outputPath), `outputPath not absolute: ${final.outputPath}`);
    assert.ok(existsSync(final.outputPath), `no file at ${final.outputPath}`);
    assert.ok(statSync(final.outputPath).size > 0, "output file is empty");
    assert.equal(final.outputPaths.length, 1, JSON.stringify(final.outputPaths));

    const lines = readFileSync(final.stdoutPath, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.length > 0, "stdout capture is empty");
    assert.ok(
      !lines.some((l) => l.startsWith("RDL1 P")),
      "RDL1 P progress lines must not be captured",
    );
    const stray = lines.filter((l) => !/^RDL1 [BQME]( |$)/.test(l) && !/^\[\d+ bytes of other stdout not kept\]$/.test(l));
    assert.deepEqual(stray, [], "stdout holds lines other than RDL1 B/Q/M/E and the dropped-bytes line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
