// yt-dlp progress preset: the argv that makes yt-dlp print the line protocol, and the parser
// that turns those lines into reducer events. Runs inside the detached runner, so it may
// import only `node:*` and local modules. The line format is internal, not public API.

import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { ProgressEvent } from "./progress-events.js";

/** What one stdout line yields. `destination` is the raw text of a `[download] Destination: ` line. */
export interface YtdlpLineResult {
  events: ProgressEvent[];
  destination?: string;
}

const SENTINEL = "RDL1 ";
const DESTINATION_PREFIX = "[download] Destination: ";

/** The yt-dlp arguments that make it print the protocol. One array element per argv token. */
export function ytdlpProgressArgs(): string[] {
  return [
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
}

type JsonObject = Record<string, unknown>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A finite number, or undefined: wrong types and NaN/Infinity (`1e999` parses to Infinity) both drop out. */
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * `{…} {…}`: the `P` line carries two JSON objects separated by one space. Try each `} {`
 * boundary until both halves parse as objects, so a space or brace inside a string value
 * (a format id is not guaranteed to be tame) cannot misplace the split.
 */
function parseTwoObjects(text: string): [JsonObject, JsonObject] | undefined {
  const boundary = "} {";
  for (let at = text.indexOf(boundary); at !== -1; at = text.indexOf(boundary, at + 1)) {
    const first = parseJson(text.slice(0, at + 1));
    if (!isObject(first)) continue;
    const second = parseJson(text.slice(at + 2));
    if (isObject(second)) return [first, second];
  }
  return undefined;
}

const none = (): YtdlpLineResult => ({ events: [] });

/**
 * One parser per run. Stateful in exactly one bit: whether a `P` line has been seen since the
 * last `B`, which is what makes an `E` an already-on-disk (skipped) item.
 */
export function createYtdlpParser(): (line: string) => YtdlpLineResult {
  let sawProgress = false;

  return (line: string): YtdlpLineResult => {
    if (line.startsWith(DESTINATION_PREFIX)) {
      const destination = line.slice(DESTINATION_PREFIX.length).replace(/\r$/, "");
      return destination === "" ? none() : { events: [], destination };
    }
    // `RDL1 <tag> <json>`: the tag is one character, followed by a space.
    if (!line.startsWith(SENTINEL) || line[SENTINEL.length + 1] !== " ") return none();

    const tag = line[SENTINEL.length];
    const body = line.slice(SENTINEL.length + 2).trimEnd();

    switch (tag) {
      case "B": {
        const obj = parseJson(body);
        if (!isObject(obj)) return none();
        sawProgress = false;
        return {
          events: [
            {
              type: "item-start",
              index: num(obj.playlist_index),
              count: num(obj.n_entries),
              approxTotal: num(obj.filesize_approx),
            },
          ],
        };
      }
      case "P": {
        const pair = parseTwoObjects(body);
        if (!pair) return none();
        const [progress, info] = pair;
        sawProgress = true;
        const stream = str(info.format_id);
        const downloaded = num(progress.downloaded_bytes);
        if (stream === undefined || downloaded === undefined) return none();
        const total = num(progress.total_bytes) ?? num(progress.total_bytes_estimate);
        if (progress.status === "downloading") {
          return { events: [{ type: "bytes", stream, downloaded, total, speed: num(progress.speed) }] };
        }
        if (progress.status === "finished") {
          return { events: [{ type: "stream-finished", stream, downloaded, total }] };
        }
        return none();
      }
      case "Q":
        return isObject(parseJson(body)) ? { events: [{ type: "post-start" }] } : none();
      case "M": {
        const path = str(parseJson(body));
        return path === undefined ? none() : { events: [{ type: "item-output", path }] };
      }
      case "E":
        return isObject(parseJson(body)) ? { events: [{ type: "item-end", skipped: !sawProgress }] } : none();
      default:
        return none();
    }
  };
}

/**
 * Delete yt-dlp's partial downloads for each absolute destination `D`: `D.part`, `D.ytdl`, and
 * the entries of `dirname(D)` named `basename(D)` + `.part-Frag<digits>`, optionally + `.part`.
 * Each is deleted only if `lstat` says it is a regular file (never a symlink or a directory).
 * `D` itself is never touched: it is a complete stream the caller may keep. A candidate that
 * does not exist is not a failure. Returns how many candidates could not be checked or deleted.
 */
export function removePartialDownloads(destinations: Iterable<string>): number {
  let failures = 0;
  const remove = (path: string): void => {
    try {
      if (!lstatSync(path).isFile()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures += 1;
      return;
    }
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures += 1;
    }
  };
  for (const destination of destinations) {
    remove(`${destination}.part`);
    remove(`${destination}.ytdl`);
    const base = basename(destination);
    const fragment = /^\.part-Frag\d+(\.part)?$/;
    let names: string[] = [];
    try {
      names = readdirSync(dirname(destination));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures += 1;
    }
    for (const name of names) {
      if (name.startsWith(base) && fragment.test(name.slice(base.length))) remove(join(dirname(destination), name));
    }
  }
  return failures;
}
