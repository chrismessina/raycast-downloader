import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { startDownload } from "../dist/detach.js";
import { readPartialState } from "../dist/partial.js";
import { writeStatus } from "../dist/status.js";

const fakeRunner = fileURLToPath(new URL("./fixtures/fake-runner.mjs", import.meta.url));

function deadUnsafeStatus(id, partPath) {
  const now = Date.now();
  return {
    schema: 1,
    id,
    pid: 999_999,
    startedAtMs: 1,
    state: "failed",
    filename: "old.bin",
    outputPath: partPath.replace(/\.part$/, ""),
    partPath,
    bytesDownloaded: 0,
    startedAt: now,
    heartbeatAt: now,
    finishedAt: now,
    partialUnsafe: true,
  };
}

// `startDownload` carries a previous attempt's `partialUnsafe` onto the file, so
// the runner refuses to resume onto bytes that attempt spoiled. The flag
// describes THAT attempt's partial. A retry under the same id that writes to a
// different path has nothing to do with it, and marking the new path unsafe
// throws away a resumable partial there.
test("a reused id does not mark a different path's partial unsafe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unsafe-carry-"));
  try {
    writeStatus(deadUnsafeStatus("carry", join(dir, "old.bin.part")), dir);

    const outputPath = join(dir, "new.bin");
    await startDownload({ id: "carry", url: "https://example.invalid/x", outputPath, statusDir: dir, runnerPath: fakeRunner });

    assert.equal(readPartialState(`${outputPath}.part`)?.unsafe, undefined, "the new path was marked unsafe by an unrelated attempt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reused id still marks the SAME path's partial unsafe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unsafe-carry-"));
  try {
    const outputPath = join(dir, "same.bin");
    writeStatus(deadUnsafeStatus("carry-same", `${outputPath}.part`), dir);

    await startDownload({ id: "carry-same", url: "https://example.invalid/x", outputPath, statusDir: dir, runnerPath: fakeRunner });

    assert.equal(readPartialState(`${outputPath}.part`)?.unsafe, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
