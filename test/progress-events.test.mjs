import assert from "node:assert/strict";
import { test } from "node:test";

import { initialProgressState, reduceProgress, progressSnapshot } from "../dist/progress-events.js";

const run = (...events) => events.reduce(reduceProgress, initialProgressState());
const snap = (...events) => progressSnapshot(run(...events));

const dl = (stream, downloaded, total, speed) => ({ type: "bytes", stream, downloaded, total, speed });
const fin = (stream, downloaded, total) => ({ type: "stream-finished", stream, downloaded, total });

test("initial state is empty", () => {
  const s = progressSnapshot(initialProgressState());
  assert.deepEqual(s, {
    bytesDownloaded: 0,
    totalBytes: undefined,
    speedBytesPerSec: undefined,
    etaSeconds: undefined,
    itemIndex: undefined,
    itemCount: undefined,
    finalizing: false,
    outputPaths: [],
    itemsSkipped: 0,
  });
});

test("merged streams sum to 475961/475961", () => {
  const s = snap(
    { type: "item-start" },
    dl("137", 300000, 400000),
    fin("137", 400000, 400000),
    dl("140", 50000, 75961),
    fin("140", 75961, 75961),
  );
  assert.equal(s.bytesDownloaded, 475961);
  assert.equal(s.totalBytes, 475961);
});

test("a stream restarted from 0 overwrites rather than adds", () => {
  const s = snap(dl("137", 300000, 400000), dl("137", 0, 400000), dl("137", 1000, 400000));
  assert.equal(s.bytesDownloaded, 1000);
  assert.equal(s.totalBytes, 400000);
});

test("item-start resets counts and sets item fields", () => {
  const s = snap(
    dl("137", 300000, 400000),
    { type: "item-start", index: 2, count: 5 },
    dl("18", 10, 100),
  );
  assert.equal(s.bytesDownloaded, 10);
  assert.equal(s.totalBytes, 100);
  assert.equal(s.itemIndex, 2);
  assert.equal(s.itemCount, 5);
});

test("total = max(approxTotal, seen sum); unknown stays undefined", () => {
  assert.equal(snap({ type: "item-start", approxTotal: 900 }, dl("a", 10, 500)).totalBytes, 900);
  assert.equal(snap({ type: "item-start", approxTotal: 300 }, dl("a", 10, 500)).totalBytes, 500);
  assert.equal(snap({ type: "item-start", approxTotal: 300 }).totalBytes, 300);
  assert.equal(snap({ type: "item-start" }, dl("a", 10)).totalBytes, undefined);
  assert.equal(snap({ type: "item-start", approxTotal: 0 }, dl("a", 10, 0)).totalBytes, undefined);
  assert.equal(snap({ type: "item-start" }, dl("a", 10)).bytesDownloaded, 10);
});

test("approxTotal is cleared by the next item-start", () => {
  const s = snap({ type: "item-start", approxTotal: 900 }, { type: "item-start" });
  assert.equal(s.totalBytes, undefined);
});

test("finished count larger than last downloading count lands in the bytes [F11]", () => {
  const s = snap(dl("137", 90, 100), fin("137", 100, 100));
  assert.equal(s.bytesDownloaded, 100);
});

test("a finished-only stream lands in the bytes [F11]", () => {
  const s = snap(fin("140", 75961, 75961));
  assert.equal(s.bytesDownloaded, 75961);
  assert.equal(s.totalBytes, 75961);
});

test("stream-finished of every advertised stream does NOT finalize", () => {
  const s = snap({ type: "item-start" }, fin("137", 400000, 400000), fin("140", 75961, 75961));
  assert.equal(s.finalizing, false);
});

test("post-start finalizes, with no prior bytes too (already on disk)", () => {
  assert.equal(snap({ type: "item-start" }, { type: "post-start" }).finalizing, true);
  assert.equal(snap({ type: "item-start" }, dl("a", 5, 10), { type: "post-start" }).finalizing, true);
});

test("post-start unsets speed", () => {
  const state = run(dl("a", 5, 10, 100), { type: "post-start" });
  assert.equal(state.speed, undefined);
});

test("bytes after post-start is counted and leaves finalizing set", () => {
  const s = snap({ type: "item-start" }, dl("a", 5, 10), { type: "post-start" }, dl("b", 7, 20, 50));
  assert.equal(s.finalizing, true);
  assert.equal(s.bytesDownloaded, 12);
  assert.equal(s.speedBytesPerSec, undefined);
});

test("item-output clears finalizing and appends the path (R13)", () => {
  const s = snap({ type: "post-start" }, { type: "item-output", path: "/a.mp4" }, { type: "item-output", path: "/b.mp4" });
  assert.equal(s.finalizing, false);
  assert.deepEqual(s.outputPaths, ["/a.mp4", "/b.mp4"]);
});

test("error-line clears finalizing; a later post-start before the next item-start does not set it", () => {
  const s = snap({ type: "item-start" }, { type: "post-start" }, { type: "error-line" });
  assert.equal(s.finalizing, false);
  const after = snap({ type: "item-start" }, { type: "post-start" }, { type: "error-line" }, { type: "post-start" });
  assert.equal(after.finalizing, false);
  const reopened = run({ type: "item-start" }, { type: "error-line" }, { type: "post-start" });
  assert.equal(reopened.blocked, true);
  assert.equal(progressSnapshot(reopened).finalizing, false);
});

test("item-start unblocks after an error-line", () => {
  const s = snap({ type: "error-line" }, { type: "item-start" }, { type: "post-start" });
  assert.equal(s.finalizing, true);
});

test("item-end clears finalizing", () => {
  const s = snap({ type: "post-start" }, { type: "item-end", skipped: false });
  assert.equal(s.finalizing, false);
});

test("a new item-start with no item-end clears finalizing", () => {
  const s = snap({ type: "post-start" }, { type: "item-start", index: 2 });
  assert.equal(s.finalizing, false);
});

test("skip counting comes from item-end only", () => {
  assert.equal(snap({ type: "item-start" }, { type: "post-start" }, { type: "item-output", path: "/x" }).itemsSkipped, 0);
  assert.equal(snap({ type: "item-end", skipped: false }).itemsSkipped, 0);
  assert.equal(
    snap({ type: "item-end", skipped: true }, { type: "item-start" }, { type: "item-end", skipped: true }, { type: "item-end", skipped: false })
      .itemsSkipped,
    2,
  );
});

test("outputPaths and itemsSkipped survive item-start", () => {
  const s = snap({ type: "item-output", path: "/a" }, { type: "item-end", skipped: true }, { type: "item-start" });
  assert.deepEqual(s.outputPaths, ["/a"]);
  assert.equal(s.itemsSkipped, 1);
});

test("speed is the event's speed, or unset", () => {
  assert.equal(snap(dl("a", 1, 10, 500)).speedBytesPerSec, 500);
  assert.equal(snap(dl("a", 1, 10, 500), dl("a", 2, 10)).speedBytesPerSec, undefined);
});

test("ETA = remaining / speed, rounded up to whole seconds", () => {
  assert.equal(snap(dl("a", 400, 1000, 100)).etaSeconds, 6);
  assert.equal(snap(dl("a", 400, 1000, 70)).etaSeconds, 9); // 8.57 -> 9
});

test("ETA is unset with no total, no speed, speed 0, and while finalizing", () => {
  assert.equal(snap(dl("a", 400, undefined, 100)).etaSeconds, undefined);
  assert.equal(snap(dl("a", 400, 1000)).etaSeconds, undefined);
  assert.equal(snap(dl("a", 400, 1000, 0)).etaSeconds, undefined);
  assert.equal(snap(dl("a", 400, 1000, 100), { type: "post-start" }).etaSeconds, undefined);
  assert.equal(snap(dl("a", 400, 1000, 100), { type: "post-start" }, dl("a", 500, 1000, 100)).etaSeconds, undefined);
});

test("speed is unset while finalizing, even when bytes arrive after post-start", () => {
  assert.equal(snap(dl("a", 5, 10, 100), { type: "post-start" }).speedBytesPerSec, undefined);
  assert.equal(snap({ type: "post-start" }, dl("b", 7, 20, 50)).speedBytesPerSec, undefined);
});

test("ETA never goes negative when bytes pass the total", () => {
  assert.equal(snap(dl("a", 1200, 1000, 100)).etaSeconds, 0);
});

test("reducer is pure: the input state is not mutated", () => {
  const s0 = initialProgressState();
  const s1 = reduceProgress(s0, dl("a", 5, 10, 1));
  reduceProgress(s1, { type: "item-output", path: "/x" });
  assert.deepEqual(progressSnapshot(s0).bytesDownloaded, 0);
  assert.deepEqual(progressSnapshot(s1).outputPaths, []);
});
