/**
 * A stand-in for `ipatool`: no network, the same file shape.
 *
 * Streams `bytes` into `<dir>/<prefix>x.ipa.tmp`, then "repacks" into a LARGER
 * `<dir>/<prefix>x.ipa` beside it, the way ipatool injects artwork into the
 * archive. During the repack the largest file on disk stops growing while
 * bytes are still being written — the phase a percentage-keyed watchdog kills.
 *
 * argv[2]: JSON options, all optional except dir and prefix.
 */
import { appendFileSync, closeSync, openSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const o = {
  bytes: 4096,
  chunks: 4,
  chunkDelayMs: 50,
  hangMs: 0,
  repackExtra: 1024,
  repackChunks: 4,
  repackMs: 200,
  deleteTmp: true,
  exitCode: 0,
  stderr: "",
  stderrBytes: 0,
  progressLines: false,
  ignoreSigterm: false,
  // Raw stdout writes, each after its delay, before anything else happens.
  // A write without "\n" is a record with no line terminator.
  lines: [],
  // Written to stderr at once, so it precedes any hang.
  earlyStderr: "",
  // Exit straight after `lines`, writing no files.
  linesOnly: false,
  // Preallocate the partial at full size, then rewrite it in place this many
  // times: disk writes that never change the file's length.
  inPlaceWrites: 0,
  inPlaceDelayMs: 300,
  // After every write, set the partial's mtime back an hour, like `rsync -a`.
  oldMtime: false,
  ...JSON.parse(process.argv[2]),
};

if (o.ignoreSigterm) process.on("SIGTERM", () => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (o.earlyStderr) process.stderr.write(o.earlyStderr);
for (const { text, delayMs = 0 } of o.lines) {
  await sleep(delayMs);
  process.stdout.write(text);
}
if (o.linesOnly) process.stdout.write("", () => process.exit(o.exitCode));
else if (o.inPlaceWrites > 0) await preallocated();
else await main();

async function preallocated() {
  const tmp = join(o.dir, `${o.prefix}x.ipa.tmp`);
  writeFileSync(tmp, Buffer.alloc(o.bytes));
  for (let i = 0; i < o.inPlaceWrites; i++) {
    await sleep(o.inPlaceDelayMs);
    const fd = openSync(tmp, "r+");
    writeSync(fd, Buffer.alloc(16, 0x61 + (i % 26)), 0, 16, (i * 16) % o.bytes);
    closeSync(fd);
  }
  process.exit(o.exitCode);
}

async function main() {
const tmp = join(o.dir, `${o.prefix}x.ipa.tmp`);
const out = join(o.dir, `${o.prefix}x.ipa`);

writeFileSync(tmp, "");
const chunk = Math.ceil(o.bytes / o.chunks);
for (let written = 0; written < o.bytes; written += chunk) {
  const size = Math.min(chunk, o.bytes - written);
  appendFileSync(tmp, Buffer.alloc(size, 0x61));
  if (o.oldMtime) utimesSync(tmp, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  if (o.progressLines) process.stdout.write(`progress ${written + size}/${o.bytes}\n`);
  await sleep(o.chunkDelayMs);
}

if (o.hangMs) await sleep(o.hangMs);

const finalBytes = o.bytes + o.repackExtra;
writeFileSync(out, "");
const repackChunk = Math.ceil(finalBytes / o.repackChunks);
for (let written = 0; written < finalBytes; written += repackChunk) {
  appendFileSync(out, Buffer.alloc(Math.min(repackChunk, finalBytes - written), 0x62));
  await sleep(o.repackMs / o.repackChunks);
}
if (o.deleteTmp) unlinkSync(tmp);

process.stdout.write(`${JSON.stringify({ output: out, success: o.exitCode === 0 })}\n`);

if (o.stderrBytes) {
  const line = Buffer.alloc(1023, 0x7a);
  const block = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([line, Buffer.from("\n")])));
  for (let sent = 0; sent < o.stderrBytes; sent += block.length) {
    if (!process.stderr.write(block)) await new Promise((resolve) => process.stderr.once("drain", resolve));
  }
}
if (o.stderr) process.stderr.write(o.stderr);

// Let the pipes drain before exiting.
process.stderr.write("", () => process.stdout.write("", () => process.exit(o.exitCode)));
}
