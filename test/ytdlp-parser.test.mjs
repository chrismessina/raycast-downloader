// The yt-dlp line parser (src/ytdlp.ts) against the real captures in test/fixtures/ytdlp,
// then parser -> reducer end to end. Expected values are hard-coded from reading the fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createYtdlpParser, ytdlpProgressArgs } from "../dist/ytdlp.js";
import { initialProgressState, reduceProgress, progressSnapshot } from "../dist/progress-events.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "ytdlp");

function parseFixture(name) {
  const parse = createYtdlpParser();
  const events = [];
  const destinations = [];
  for (const line of readFileSync(join(FIX, `${name}.txt`), "utf8").split("\n")) {
    if (line === "") continue;
    const r = parse(line);
    events.push(...r.events);
    if (r.destination !== undefined) destinations.push(r.destination);
  }
  return { events, destinations };
}

function snapshotOf(events) {
  let s = initialProgressState();
  for (const e of events) s = reduceProgress(s, e);
  return progressSnapshot(s);
}

const nonBytes = (events) => events.filter((e) => e.type !== "bytes");
const bytesOf = (events, stream) => events.filter((e) => e.type === "bytes" && e.stream === stream);

test("ytdlpProgressArgs is exactly the protocol token list, fresh each call", () => {
  const expected = [
    "--no-quiet",
    "--newline",
    "--progress",
    "--progress-template",
    "download:RDL1 P %(progress.{status,downloaded_bytes,total_bytes,total_bytes_estimate,speed,eta})j %(info.{format_id,playlist_index})j",
    "--print",
    "before_dl:RDL1 B %(.{format_id,filesize_approx,playlist_index,n_entries,requested_formats.:.format_id})j",
    "--print",
    "post_process:RDL1 Q %(.{playlist_index})j",
    "--print",
    "after_move:RDL1 M %(filepath)j",
    "--print",
    "after_video:RDL1 E %(.{playlist_index})j",
    "--concat-playlist",
    "never",
  ];
  assert.deepEqual(ytdlpProgressArgs(), expected);
  const a = ytdlpProgressArgs();
  a.push("x");
  assert.deepEqual(ytdlpProgressArgs(), expected);
});

test("merged: two streams, finalizing Q, one output", () => {
  const { events, destinations } = parseFixture("merged");
  const s278 = [
    [1024, 720148.7753185781],
    [3072, 1700079.4152262833],
    [7168, 3591538.773384303],
    [15360, 7117943.81173351],
    [31744, 3169038.5627647927],
    [64512, 3259485.6246898114],
    [130048, 2142010.558030858],
    [185292, 2545814.5035869414],
  ];
  const s251 = [
    [1024, undefined],
    [3072, undefined],
    [7168, 6249172.951985034],
    [15360, 11771333.718253244],
    [31744, 21684688.30228013],
    [64512, 15497304.67628866],
    [130048, 11255898.60899711],
    [252182, 8669617.154585095],
  ];
  const bytes = (stream, total, rows) =>
    rows.map(([downloaded, speed]) => ({ type: "bytes", stream, downloaded, total, speed }));
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: 437474 },
    ...bytes("278", 185292, s278),
    { type: "stream-finished", stream: "278", downloaded: 185292, total: 185292 },
    ...bytes("251", 252182, s251),
    { type: "stream-finished", stream: "251", downloaded: 252182, total: 252182 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/Me at the zoo [jNQXAC9IVRw].webm" },
    { type: "item-end", skipped: false },
  ]);
  assert.deepEqual(destinations, [
    "/tmp/x/Me at the zoo [jNQXAC9IVRw].f278.webm",
    "/tmp/x/Me at the zoo [jNQXAC9IVRw].f251.webm",
  ]);
  assert.deepEqual(snapshotOf(events), {
    bytesDownloaded: 185292 + 252182,
    totalBytes: 437474,
    speedBytesPerSec: undefined,
    etaSeconds: undefined,
    itemIndex: undefined,
    itemCount: undefined,
    finalizing: false,
    outputPaths: ["/tmp/x/Me at the zoo [jNQXAC9IVRw].webm"],
    itemsSkipped: 0,
  });
});

test("single-format: no playlist fields, no approx total", () => {
  const { events, destinations } = parseFixture("single-format");
  const rows = [
    [1024, undefined],
    [3072, undefined],
    [7168, undefined],
    [15360, undefined],
    [31744, 17093848.526896905],
    [64512, 8629383.200918484],
    [130048, 6116471.889032171],
    [261120, 7370233.246837147],
    [523264, 9918017.272844767],
    [788493, 11550438.640956955],
  ];
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    ...rows.map(([downloaded, speed]) => ({ type: "bytes", stream: "mp4", downloaded, total: 788493, speed })),
    { type: "stream-finished", stream: "mp4", downloaded: 788493, total: 788493 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/mov_bbb [mov_bbb].mp4" },
    { type: "item-end", skipped: false },
  ]);
  assert.deepEqual(destinations, ["/tmp/x/mov_bbb [mov_bbb].mp4"]);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 788493);
  assert.equal(snap.totalBytes, 788493);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/mov_bbb [mov_bbb].mp4"]);
  assert.equal(snap.itemsSkipped, 0);
});

test("already-on-disk: Q with no P lines, so skipped is true", () => {
  const { events, destinations } = parseFixture("already-on-disk");
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: 437474 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/Me at the zoo [jNQXAC9IVRw].webm" },
    { type: "item-end", skipped: true },
  ]);
  assert.deepEqual(destinations, []);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 0);
  assert.equal(snap.totalBytes, 437474);
  assert.equal(snap.itemsSkipped, 1);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/Me at the zoo [jNQXAC9IVRw].webm"]);
  assert.equal(snap.finalizing, false);
});

test("single-file-already-on-disk: a finished P with no byte count is still a skip", () => {
  const { events, destinations } = parseFixture("single-file-already-on-disk");
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/Fake (AbCdEfGhIjK).mp4" },
    { type: "item-end", skipped: true },
  ]);
  assert.deepEqual(destinations, []);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 0);
  assert.equal(snap.itemsSkipped, 1);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/Fake (AbCdEfGhIjK).mp4"]);
});

test("a downloading P with no byte count still counts as a download, not a skip", () => {
  const parse = createYtdlpParser();
  const lines = [
    'RDL1 B {"format_id": "a"}',
    'RDL1 P {"status": "downloading"} {"format_id": "a"}',
    'RDL1 P {"status": "finished", "total_bytes": 10} {"format_id": "a"}',
    "RDL1 Q {}",
    "RDL1 E {}",
  ];
  const events = lines.flatMap((line) => parse(line).events);
  assert.deepEqual(events.at(-1), { type: "item-end", skipped: false });
});

test("leftover-streams-merged: streams already on disk but merged into a new file are not a skip", () => {
  const { events } = parseFixture("leftover-streams-merged");
  assert.deepEqual(events.at(-1), { type: "item-end", skipped: false });
  const snap = snapshotOf(events);
  assert.equal(snap.itemsSkipped, 0);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/v.webm"]);
});

test("a skipped item does not make the next one, which failed before its B, a skip", () => {
  const parse = createYtdlpParser();
  const lines = [
    'RDL1 B {"format_id": "mp4"}',
    'RDL1 P {"status": "finished", "total_bytes": 10} {"format_id": "mp4"}',
    "RDL1 Q {}",
    'RDL1 M "/tmp/x/a.mp4"',
    "RDL1 E {}",
    // The second item's folder could not be created: yt-dlp prints an error and only its E.
    "RDL1 E {}",
  ];
  const ends = lines.flatMap((line) => parse(line).events).filter((e) => e.type === "item-end");
  assert.deepEqual(ends.map((e) => e.skipped), [true, false]);
});

test("several formats of one video end with one E: a skip only when every format was on disk", () => {
  // Shapes captured from yt-dlp 2026.12.12 with `-f 278,251`.
  const onDisk = (f) => [
    `RDL1 B {"format_id": "${f}"}`,
    `RDL1 P {"status": "finished", "total_bytes": 10} {"format_id": "${f}"}`,
    "RDL1 Q {}",
  ];
  const fetched = (f) => [
    `RDL1 B {"format_id": "${f}"}`,
    `RDL1 P {"status": "finished", "downloaded_bytes": 10, "total_bytes": 10} {"format_id": "${f}"}`,
    "RDL1 Q {}",
  ];
  const failed = (f) => [`RDL1 B {"format_id": "${f}"}`];
  const parse = createYtdlpParser();
  const skipped = (...lines) => [...lines.flat(), "RDL1 E {}"].flatMap((l) => parse(l).events).at(-1).skipped;
  assert.equal(skipped(onDisk("278"), onDisk("251")), true, "both on disk");
  assert.equal(skipped(onDisk("278"), fetched("251")), false, "second downloaded");
  assert.equal(skipped(fetched("278"), onDisk("251")), false, "first downloaded");
  assert.equal(skipped(failed("278"), onDisk("251")), false, "first failed");
  assert.equal(skipped(onDisk("278"), failed("251")), false, "second failed");
  assert.equal(skipped(onDisk("278")), true, "nothing carries over to the next video");
});

test("clip: one finished P and no downloading line, not skipped", () => {
  const { events, destinations } = parseFixture("clip");
  const path = "/tmp/x/Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film [aqz-KE-bpKQ].mp4";
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    { type: "stream-finished", stream: "602+233", downloaded: 94267, total: 94267 },
    { type: "post-start" },
    { type: "item-output", path },
    { type: "item-end", skipped: false },
  ]);
  assert.deepEqual(destinations, [path]);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 94267);
  assert.equal(snap.totalBytes, 94267);
  assert.equal(snap.itemsSkipped, 0);
});

test("download-fail: B, Destination, E with no Q and no P: failed, not skipped, no output", () => {
  const { events, destinations } = parseFixture("download-fail");
  assert.deepEqual(events, [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    { type: "item-end", skipped: false },
  ]);
  assert.deepEqual(destinations, ["/tmp/x/mov_bbb [mov_bbb].mp4"]);
  const snap = snapshotOf(events);
  assert.deepEqual(snap.outputPaths, []);
  assert.equal(snap.bytesDownloaded, 0);
  assert.equal(snap.totalBytes, undefined);
});

test("error-item: only the item that ran appears", () => {
  const { events } = parseFixture("error-item");
  assert.deepEqual(nonBytes(events), [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    { type: "stream-finished", stream: "mp4", downloaded: 788493, total: 788493 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/mov_bbb [mov_bbb].mp4" },
    { type: "item-end", skipped: false },
  ]);
  assert.equal(bytesOf(events, "mp4").length, 10);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 788493);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/mov_bbb [mov_bbb].mp4"]);
});

for (const name of ["playlist", "playlist-exec-pre-process"]) {
  test(`${name}: two items of two streams, indices and counts, one output each`, () => {
    const { events, destinations } = parseFixture(name);
    const item = (i) => ({ type: "item-start", index: i, count: 2, approxTotal: undefined });
    assert.deepEqual(nonBytes(events), [
      item(1),
      { type: "stream-finished", stream: "269", downloaded: 232744, total: 232744 },
      { type: "stream-finished", stream: "233", downloaded: 117066, total: 117066 },
      { type: "post-start" },
      { type: "item-output", path: "/tmp/x/Me at the zoo [jNQXAC9IVRw].mp4" },
      { type: "item-end", skipped: false },
      item(2),
      { type: "stream-finished", stream: "602", downloaded: 136888, total: 136888 },
      { type: "stream-finished", stream: "233", downloaded: 196363, total: 196363 },
      { type: "post-start" },
      { type: "item-output", path: "/tmp/x/me at - the zoo [A1qrLO8KQiI].mp4" },
      { type: "item-end", skipped: false },
    ]);
    // Per-run counts of downloading lines: item 1 has 24 + 21, item 2 has 44 + 43.
    assert.equal(events.filter((e) => e.type === "bytes").length, 24 + 21 + 44 + 43);
    const b269 = bytesOf(events, "269");
    assert.equal(b269.length, 24);
    // The two fixtures were captured on separate runs, so speeds differ; assert them only where fixed.
    const noSpeed = ({ speed, ...rest }) => rest;
    assert.deepEqual(noSpeed(b269[0]), { type: "bytes", stream: "269", downloaded: 1024, total: 1024 });
    assert.deepEqual(noSpeed(b269[23]), { type: "bytes", stream: "269", downloaded: 232744, total: 326368 });
    if (name === "playlist") {
      assert.equal(b269[0].speed, 5849.432410488572);
      assert.equal(b269[23].speed, 383778.17226316576);
    }
    // Stream 233 appears in both items; the last one in the file is item 2's.
    const b233 = bytesOf(events, "233");
    assert.equal(b233.length, 21 + 43);
    assert.deepEqual(noSpeed(b233[b233.length - 1]), { type: "bytes", stream: "233", downloaded: 196363, total: 237723 });
    assert.equal(bytesOf(events, "602")[0].downloaded, 712);
    assert.equal(destinations.length, 4);
    assert.deepEqual(destinations[0], "/tmp/x/Me at the zoo [jNQXAC9IVRw].f269.mp4");
    assert.deepEqual(destinations[3], "/tmp/x/me at - the zoo [A1qrLO8KQiI].f233.mp4");
    assert.deepEqual(snapshotOf(events), {
      bytesDownloaded: 136888 + 196363,
      totalBytes: 136888 + 196363,
      speedBytesPerSec: undefined,
      etaSeconds: undefined,
      itemIndex: 2,
      itemCount: 2,
      finalizing: false,
      outputPaths: ["/tmp/x/Me at the zoo [jNQXAC9IVRw].mp4", "/tmp/x/me at - the zoo [A1qrLO8KQiI].mp4"],
      itemsSkipped: 0,
    });
  });
}

test("extract-audio: the [ExtractAudio] Destination is not a download destination", () => {
  const { events, destinations } = parseFixture("extract-audio");
  assert.deepEqual(nonBytes(events), [
    { type: "item-start", index: undefined, count: undefined, approxTotal: undefined },
    { type: "stream-finished", stream: "269", downloaded: 232744, total: 232744 },
    { type: "stream-finished", stream: "233", downloaded: 117066, total: 117066 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/Me at the zoo [jNQXAC9IVRw].mp3" },
    { type: "item-end", skipped: false },
  ]);
  assert.equal(bytesOf(events, "269").length, 24);
  assert.equal(bytesOf(events, "233").length, 21);
  assert.deepEqual(destinations, [
    "/tmp/x/Me at the zoo [jNQXAC9IVRw].f269.mp4",
    "/tmp/x/Me at the zoo [jNQXAC9IVRw].f233.mp4",
  ]);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 232744 + 117066);
  assert.equal(snap.totalBytes, 232744 + 117066);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/Me at the zoo [jNQXAC9IVRw].mp3"]);
});

test("recode-video: [VideoConvertor] line is ignored; one output", () => {
  const { events, destinations } = parseFixture("recode-video");
  assert.deepEqual(nonBytes(events), [
    { type: "item-start", index: undefined, count: undefined, approxTotal: 437474 },
    { type: "stream-finished", stream: "278", downloaded: 185292, total: 185292 },
    { type: "stream-finished", stream: "251", downloaded: 252182, total: 252182 },
    { type: "post-start" },
    { type: "item-output", path: "/tmp/x/Me at the zoo [jNQXAC9IVRw].mp4" },
    { type: "item-end", skipped: false },
  ]);
  assert.equal(bytesOf(events, "278").length, 8);
  assert.deepEqual(bytesOf(events, "251")[0], { type: "bytes", stream: "251", downloaded: 1024, total: 252182, speed: undefined });
  assert.equal(destinations.length, 2);
  const snap = snapshotOf(events);
  assert.equal(snap.bytesDownloaded, 185292 + 252182);
  assert.equal(snap.totalBytes, 437474);
  assert.deepEqual(snap.outputPaths, ["/tmp/x/Me at the zoo [jNQXAC9IVRw].mp4"]);
});

test("non-protocol lines produce nothing", () => {
  const parse = createYtdlpParser();
  for (const line of [
    "",
    '[Merger] Merging formats into "/tmp/x/a.webm"',
    "[Exec] Executing command: echo hi",
    "[youtube] jNQXAC9IVRw: Downloading webpage",
    "[download]  5.0% of 10.00MiB at 1.00MiB/s ETA 00:09",
    "Deleting original file /tmp/x/a.f251.webm (pass -k to keep)",
    "[info] x: Downloading 1 format(s): 18",
    "[ExtractAudio] Destination: /tmp/x/a.mp3",
    " [download] Destination: /tmp/x/indented.mp4",
    "xRDL1 M \"/tmp/x/a\"",
    "RDL1",
    "RDL1 Z {}",
  ]) {
    assert.deepEqual(parse(line), { events: [] }, JSON.stringify(line));
  }
});

test("[download] Destination: at column 0 is a destination record, not an event", () => {
  const parse = createYtdlpParser();
  assert.deepEqual(parse("[download] Destination: x"), { events: [], destination: "x" });
  assert.deepEqual(parse("[download] Destination: dir/a b [id].f137.mp4"), {
    events: [],
    destination: "dir/a b [id].f137.mp4",
  });
});

test("malformed or ill-typed protocol lines produce no events", () => {
  const parse = createYtdlpParser();
  for (const line of [
    "RDL1 B {not json",
    "RDL1 B",
    "RDL1 B []",
    "RDL1 B null",
    "RDL1 Q {",
    "RDL1 Q 3",
    "RDL1 E nope",
    "RDL1 M not-a-string",
    "RDL1 M 12",
    'RDL1 M ""',
    'RDL1 P {"status": "downloading", "downloaded_bytes": 5}',
    'RDL1 P {"status": "downloading", "downloaded_bytes": 5} {broken',
    'RDL1 P {broken} {"format_id": "1"}',
    'RDL1 P {"status": "downloading", "downloaded_bytes": "5"} {"format_id": "1"}',
    'RDL1 P {"status": "downloading", "downloaded_bytes": 5} {}',
    'RDL1 P {"status": "downloading"} {"format_id": "1"}',
    'RDL1 P {"status": "downloading", "downloaded_bytes": 1e999} {"format_id": "1"}',
    'RDL1 P {"status": "finished", "downloaded_bytes": null} {"format_id": "1"}',
  ]) {
    assert.deepEqual(parse(line), { events: [] }, line);
  }
});

test("P lines: other statuses are ignored; bad optional fields are dropped, not the event", () => {
  const parse = createYtdlpParser();
  assert.deepEqual(parse('RDL1 P {"status": "error", "downloaded_bytes": 5} {"format_id": "1"}'), { events: [] });
  assert.deepEqual(
    parse('RDL1 P {"status": "downloading", "downloaded_bytes": 5, "total_bytes": "big", "total_bytes_estimate": 50, "speed": "fast"} {"format_id": "1"}'),
    { events: [{ type: "bytes", stream: "1", downloaded: 5, total: 50, speed: undefined }] },
  );
  assert.deepEqual(
    parse('RDL1 P {"status": "downloading", "downloaded_bytes": 5, "total_bytes": 40, "total_bytes_estimate": 50, "speed": 9.5} {"format_id": "1"}'),
    { events: [{ type: "bytes", stream: "1", downloaded: 5, total: 40, speed: 9.5 }] },
  );
  assert.deepEqual(
    parse('RDL1 P {"status": "finished", "downloaded_bytes": 7, "speed": 3} {"format_id": "1"}'),
    { events: [{ type: "stream-finished", stream: "1", downloaded: 7, total: undefined }] },
  );
});

test("P line splitting survives spaces and braces inside JSON strings", () => {
  const parse = createYtdlpParser();
  const r = parse('RDL1 P {"status": "downloading", "downloaded_bytes": 5} {"format_id": "a } {b", "playlist_index": 3}');
  assert.deepEqual(r, { events: [{ type: "bytes", stream: "a } {b", downloaded: 5, total: undefined, speed: undefined }] });
});

test("B: bad optional fields are dropped; skipped resets at each B", () => {
  const parse = createYtdlpParser();
  assert.deepEqual(parse('RDL1 B {"playlist_index": "x", "n_entries": 3, "filesize_approx": 1e999}').events, [
    { type: "item-start", index: undefined, count: 3, approxTotal: undefined },
  ]);
  assert.deepEqual(parse("RDL1 B {}").events, [{ type: "item-start", index: undefined, count: undefined, approxTotal: undefined }]);
  parse('RDL1 P {"status": "downloading", "downloaded_bytes": 1} {"format_id": "1"}');
  assert.deepEqual(parse("RDL1 E {}").events, [{ type: "item-end", skipped: false }]);
  parse("RDL1 B {}");
  parse("RDL1 Q {}");
  assert.deepEqual(parse("RDL1 E {}").events, [{ type: "item-end", skipped: true }]);
});

test("skipped is true only when a Q arrived with no P since the B", () => {
  const P = 'RDL1 P {"status": "downloading", "downloaded_bytes": 1} {"format_id": "1"}';
  const endAfter = (...lines) => {
    const parse = createYtdlpParser();
    for (const l of lines) parse(l);
    return parse("RDL1 E {}").events;
  };
  assert.deepEqual(endAfter("RDL1 B {}"), [{ type: "item-end", skipped: false }]);
  assert.deepEqual(endAfter("RDL1 B {}", "RDL1 Q {}"), [{ type: "item-end", skipped: true }]);
  assert.deepEqual(endAfter("RDL1 B {}", P, "RDL1 Q {}"), [{ type: "item-end", skipped: false }]);
  // a Q from the previous item does not leak across B
  assert.deepEqual(endAfter("RDL1 B {}", "RDL1 Q {}", "RDL1 E {}", "RDL1 B {}"), [{ type: "item-end", skipped: false }]);
});
