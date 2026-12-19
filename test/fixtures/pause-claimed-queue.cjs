/**
 * Preload (`NODE_OPTIONS=--require`) that holds a real queue process still
 * right after it releases the status lock of an item it has claimed, so a test
 * can act in a window that is otherwise microseconds wide.
 *
 * env PAUSE_QUEUE: JSON `{ statusPath, marker, release, holdMs }`. Pauses on
 * the `release`th time (from 1) the lock is released over this process's own
 * claimed placeholder, writes `marker`, and blocks for `holdMs`. Runners and
 * commands inherit the preload too, and never match.
 */
const fs = require("node:fs");

const { statusPath, marker, release, holdMs } = JSON.parse(process.env.PAUSE_QUEUE);
const { unlinkSync } = fs;
let releases = 0;

fs.unlinkSync = (path) => {
  unlinkSync(path);
  if (path !== `${statusPath}.lock` || releases >= release) return;
  const status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  if (status.claimed !== true || status.pid !== process.pid) return;
  if (++releases < release) return;
  fs.writeFileSync(marker, "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
};
