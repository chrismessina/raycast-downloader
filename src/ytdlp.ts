// yt-dlp progress preset: the argv that makes yt-dlp print the line protocol, and the parser
// that turns those lines into reducer events. Runs inside the detached runner, so it may
// import only `node:*` and local modules. The line format is internal, not public API.

import { lstatSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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
 * One parser per run. One video prints a `B` per format or time range, a `Q` for each that got as
 * far as post-processing, and a single `E`, which clears the state. That `E` is an already-on-disk
 * (skipped) item only when every `B` was followed by its `Q` and none showed new work. A failed
 * download never reaches its `Q`, so it is not skipped.
 *
 * For a file already on disk yt-dlp may still print one `P`: `finished`, without
 * `downloaded_bytes`. It is not new work when it names the whole item (the `B`'s format id). When
 * it names one stream of a merged item (`278` of `278+251`), only that leftover stream was on disk
 * and the merge still makes a new file, so the item is not skipped.
 */
export function createYtdlpParser(): (line: string) => YtdlpLineResult {
  let sawWork = false;
  let sawPost = false;
  let awaitingPost = false;
  let itemFormat: string | undefined;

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
        if (awaitingPost) sawWork = true; // the video's previous format failed
        awaitingPost = true;
        itemFormat = str(obj.format_id);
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
        const stream = str(info.format_id);
        const downloaded = num(progress.downloaded_bytes);
        const alreadyOnDisk =
          progress.status === "finished" && downloaded === undefined && stream !== undefined && stream === itemFormat;
        if (!alreadyOnDisk) sawWork = true;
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
        if (!isObject(parseJson(body))) return none();
        sawPost = true;
        awaitingPost = false;
        return { events: [{ type: "post-start" }] };
      case "M": {
        const path = str(parseJson(body));
        return path === undefined ? none() : { events: [{ type: "item-output", path }] };
      }
      case "E": {
        if (!isObject(parseJson(body))) return none();
        const skipped = sawPost && !awaitingPost && !sawWork;
        // Cleared here and not at `B`: an item that fails before its `B` prints only an `E`.
        sawWork = false;
        sawPost = false;
        awaitingPost = false;
        return { events: [{ type: "item-end", skipped }] };
      }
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
 * does not exist is not a failure. A candidate that resolves to a path in `keep` is never
 * touched either: in a playlist one item's partial name can be another item's finished file
 * (item 1 `/out/Lecture` fails, item 2 finishes as `/out/Lecture.part`). Nor is a candidate
 * that is the same file (device and inode) as an existing `keep` path: a case alias on a
 * case-insensitive volume, or a path through a symlinked parent, names that file under a
 * different string. A `keep` path that cannot be checked for any reason other than ENOENT
 * (EACCES, EIO) fails closed: nothing is deleted, and each such path counts as a failure.
 * Returns the number of keep paths or candidates that could not be checked, plus candidates that could not be deleted.
 */
export function removePartialDownloads(destinations: Iterable<string>, keep: Iterable<string> = []): number {
  let failures = 0;
  const keepPaths = [...keep].map((path) => resolve(path));
  const kept = new Set(keepPaths);
  const identity = (stats: { dev: number; ino: number }): string => `${stats.dev}:${stats.ino}`;
  const keptFiles = new Set<string>();
  let unchecked = 0;
  for (const path of keepPaths) {
    try {
      keptFiles.add(identity(statSync(path)));
    } catch (error) {
      // Gone: nothing on disk to protect, and the lexical check still applies.
      // Anything else: the file may exist under another spelling, so fail closed.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unchecked += 1;
    }
  }
  if (unchecked > 0) return unchecked;
  const remove = (path: string): void => {
    if (kept.has(resolve(path))) return;
    try {
      const stats = lstatSync(path);
      if (!stats.isFile() || keptFiles.has(identity(stats))) return;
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
