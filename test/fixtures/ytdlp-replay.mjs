/**
 * A stand-in for yt-dlp under the progress preset: replays a scripted mix of
 * stdout and stderr writes, with pauses, then exits.
 *
 * argv: [node, this file, ...ytdlpProgressArgs(), <spec JSON>]. The preset
 * tokens are ignored; the spec is always the LAST argument, so the preset sits
 * before the positionals the way a real caller's argv does.
 *
 * spec: { steps: Step[], exit?: number }. Each step is one of:
 *   { out: string }                      stdout write (UTF-8)
 *   { err: string }                      stderr write (UTF-8)
 *   { outB64: string } / { errB64 }      raw bytes, for a multi-byte character split across writes
 *   { outFill: n, marker: string }       n bytes of stdout: never adds a `\n`; the marker's own bytes are repeated
 *   { errFill: n, line: string }         about n bytes of stderr: `line` + "\n" repeated
 *   { outFile: path, dropLast?: k }      a transcript file's bytes, minus its last k lines
 *   { sleep: ms }                        pause; a long one is the silence a stall test needs
 * Every write waits for its callback, so separate steps reach
 * the pipe as separate writes.
 */
import { readFileSync } from "node:fs";

const spec = JSON.parse(process.argv[process.argv.length - 1]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function write(stream, data) {
  // The callback fires once the data is handed to the OS, so a slow reader
  // applies backpressure here.
  return new Promise((resolve) => stream.write(data, () => resolve()));
}

async function fill(stream, total, unit) {
  const block = Buffer.alloc(64 * 1024);
  for (let i = 0; i < block.length; i++) block[i] = unit[i % unit.length];
  for (let sent = 0; sent < total; sent += block.length) {
    await write(stream, block.subarray(0, Math.min(block.length, total - sent)));
  }
}

for (const step of spec.steps ?? []) {
  if (step.out !== undefined) await write(process.stdout, step.out);
  else if (step.err !== undefined) await write(process.stderr, step.err);
  else if (step.outB64 !== undefined) await write(process.stdout, Buffer.from(step.outB64, "base64"));
  else if (step.errB64 !== undefined) await write(process.stderr, Buffer.from(step.errB64, "base64"));
  else if (step.outFill !== undefined) await fill(process.stdout, step.outFill, Buffer.from(step.marker));
  else if (step.errFill !== undefined) await fill(process.stderr, step.errFill, Buffer.from(`${step.line}\n`));
  else if (step.outFile !== undefined) {
    let lines = readFileSync(step.outFile, "utf8").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (step.dropLast) lines = lines.slice(0, -step.dropLast);
    await write(process.stdout, lines.map((line) => `${line}\n`).join(""));
  } else if (step.sleep !== undefined) await sleep(step.sleep);
}

process.stderr.write("", () => process.stdout.write("", () => process.exit(spec.exit ?? 0)));
