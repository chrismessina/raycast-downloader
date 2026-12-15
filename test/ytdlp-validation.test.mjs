// `startCommand`'s convenience check for `kind: "ytdlp"` (exact spellings only),
// `cleanupIntermediates` typing, `resolveOutput` exclusion, and the export of
// `ytdlpProgressArgs` as a consumer resolves it (from `dist/`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { startCommand, ytdlpProgressArgs as fromCommand } from "../dist/command.js";
import { ytdlpProgressArgs as fromRoot } from "../dist/index.js";
import { readStatus } from "../dist/status.js";
import { ytdlpProgressArgs } from "../dist/ytdlp.js";

const replay = fileURLToPath(new URL("./fixtures/ytdlp-replay.mjs", import.meta.url));
const PRESET = ytdlpProgressArgs();
const NODE = process.execPath;
const SPEC = JSON.stringify({ steps: [], exit: 0 });

const tempDir = () => mkdtempSync(join(tmpdir(), "ytdlp-validation-"));

/** argv with `before` ahead of the preset and `after` behind it, then the spec. */
const argvOf = (before = [], after = []) => [NODE, replay, ...before, ...PRESET, ...after, SPEC];

async function rejection(dir, argv, extra = {}) {
  let caught;
  await startCommand({ id: "v", statusDir: dir, argv, progress: { kind: "ytdlp" }, ...extra }).catch((e) => (caught = e));
  return caught;
}

async function accepted(dir, id, argv) {
  await startCommand({ id, statusDir: dir, argv, progress: { kind: "ytdlp" } });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = readStatus(id, dir);
    if (status && ["completed", "failed", "cancelled"].includes(status.state)) return status; // us-english-ok: DownloadState value
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("accepted run never settled");
}

test("ytdlp convenience check rejects each listed spelling, naming the token", async () => {
  const dir = tempDir();
  try {
    const outside = [
      ["--no-progress"],
      ["--progress-template", "x"],
      ["--print", "x"],
      ["-O", "x"],
      ["--print-to-file", "x", "f"],
      ["-j"],
      ["--dump-json"],
      ["-J"],
      ["--dump-single-json"],
      ["--print-json"],
      ["-g"],
      ["--get-url"],
      ["-o", "-"],
      ["-o-"],
      ["--output", "-"],
      ["--output=-"],
      ["--concat-playlist", "always"],
      ["--exec", "after_video:x"],
      ["--exec", "AFTER_VIDEO:x"],
      ["--exec=playlist:x"],
      ["--exec=PLAYLIST:x"],
    ];
    for (const tokens of outside) {
      const error = await rejection(dir, argvOf(tokens));
      assert.equal(error?.code, "validation", `${tokens.join(" ")}: ${error?.message}`);
      assert.ok(error.message.includes(tokens[0]), `message should name ${tokens[0]}: ${error.message}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlp convenience check requires the preset as one run with only positionals after it", async () => {
  const dir = tempDir();
  try {
    const missing = await rejection(dir, [NODE, replay, ...PRESET.slice(0, 3), SPEC]);
    assert.equal(missing?.code, "validation", missing?.message);

    const split = await rejection(dir, [NODE, replay, PRESET[0], "x", ...PRESET.slice(1), SPEC]);
    assert.equal(split?.code, "validation", split?.message);

    const flagAfter = await rejection(dir, argvOf([], ["--no-mtime"]));
    assert.equal(flagAfter?.code, "validation", flagAfter?.message);
    assert.ok(flagAfter.message.includes("--no-mtime"), flagAfter.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlp convenience check accepts after_move exec, a leading -q, and the pinned boundary cases", async () => {
  const dir = tempDir();
  try {
    const cases = [
      argvOf(["--exec", "after_move:echo"]),
      argvOf(["--exec=after_move:echo"]),
      argvOf(["-q"]),
      argvOf(["--quiet"]),
      argvOf(["--no-prog"]), // abbreviation: not an exact spelling
      argvOf(["-qjo", "x"]), // cluster: not an exact spelling
      argvOf(["--use-postprocessor", "X:when=playlist"]), // the documented stall limit
    ];
    for (const [index, argv] of cases.entries()) {
      const status = await accepted(dir, `ok-${index}`, argv);
      assert.ok(status, `case ${index}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlp does not apply the check to other progress kinds", async () => {
  const dir = tempDir();
  try {
    const status = await (async () => {
      await startCommand({ id: "other", statusDir: dir, argv: [NODE, replay, "--no-progress", SPEC] });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const s = readStatus("other", dir);
        if (s && ["completed", "failed"].includes(s.state)) return s;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    assert.ok(status);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlp cleanupIntermediates must be a boolean", async () => {
  const dir = tempDir();
  try {
    for (const bad of ["yes", 1, null, {}]) {
      let caught;
      await startCommand({
        id: "c",
        statusDir: dir,
        argv: argvOf(),
        progress: { kind: "ytdlp", cleanupIntermediates: bad },
      }).catch((e) => (caught = e));
      assert.equal(caught?.code, "validation", `${JSON.stringify(bad)}: ${caught?.message}`);
      assert.ok(caught.message.includes("cleanupIntermediates"), caught.message);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlp rejects resolveOutput", async () => {
  const dir = tempDir();
  try {
    const error = await rejection(dir, argvOf(), {
      resolveOutput: { kind: "newestMatch", dir, namePrefix: "a_", suffix: ".mp4" },
    });
    assert.equal(error?.code, "validation", error?.message);
    assert.ok(error.message.includes("resolveOutput"), error.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ytdlpProgressArgs resolves from the root and from ./command as the same function", () => {
  assert.equal(typeof fromRoot, "function");
  assert.equal(fromRoot, fromCommand);
  assert.deepEqual(fromRoot(), PRESET);
  assert.notEqual(fromRoot(), fromRoot(), "returns a fresh array");
});
