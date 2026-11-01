/**
 * Finding a foreign command's files by name.
 *
 * `startCommand` runs a program that picks its own filenames (`ipatool` streams
 * into `<bundleId>_<adamId>_<version>.ipa.tmp` and assembles the `.ipa` at the
 * end). The package cannot know those names up front, so the consumer declares
 * a prefix and the suffixes, and everything here selects by that pair.
 *
 * Used from the detached runner and from the host (`killDownload`,
 * `reconcile`), so it imports nothing but `node:*`.
 */

import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Files in `dir` whose name starts with `namePrefix` and ends with one of `suffixes`. */
export interface FileMatch {
  dir: string;
  /**
   * Required, never a substring match. Two concurrent downloads in one
   * directory are told apart by this alone: the first version of the consumer
   * matched on a bundle-id substring, and two downloads deleted each other's
   * partial. Include a separator (`"com.example.app_"`) so one prefix cannot
   * be the start of another's.
   */
  namePrefix: string;
  suffixes: string[];
}

/**
 * Reject a match that could select more than the caller meant.
 *
 * An empty prefix matches every file in the directory, which turns
 * `cleanupOnFailure` into "delete every `.tmp` here". A separator in it is not
 * a file name prefix and would silently match nothing. Thrown from
 * `startCommand`, before anything is spawned.
 */
export function assertFileMatch(match: FileMatch, label: string): void {
  if (typeof match?.dir !== "string" || match.dir.length === 0) {
    throw new Error(`${label}.dir must be a non-empty path.`);
  }
  if (typeof match.namePrefix !== "string" || match.namePrefix.length === 0) {
    throw new Error(`${label}.namePrefix is required and must be non-empty.`);
  }
  if (/[/\\]/.test(match.namePrefix)) {
    throw new Error(`${label}.namePrefix must be a file name prefix, not a path.`);
  }
  if (
    !Array.isArray(match.suffixes) ||
    match.suffixes.length === 0 ||
    match.suffixes.some((suffix) => typeof suffix !== "string" || suffix.length === 0 || /[/\\]/.test(suffix))
  ) {
    throw new Error(`${label}.suffixes must be a non-empty list of non-empty file name suffixes.`);
  }
}

/** The matching files, each joined onto `dir`. Missing or unreadable `dir` → none. */
export function matchingFiles(match: FileMatch): string[] {
  let names: string[];
  try {
    names = readdirSync(match.dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(match.namePrefix) && match.suffixes.some((suffix) => name.endsWith(suffix)))
    .map((name) => join(match.dir, name));
}

/** Size and mtime of each matching file, skipping any that vanished mid-scan. */
export function sampleFiles(match: FileMatch): { path: string; size: number; mtimeMs: number }[] {
  const sampled: { path: string; size: number; mtimeMs: number }[] = [];
  for (const path of matchingFiles(match)) {
    try {
      const stat = statSync(path);
      if (stat.isFile()) sampled.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Renamed or deleted between readdir and stat: the command is mid-repack.
    }
  }
  return sampled;
}

/** Delete every matching file. Returns the paths that were removed. */
export function removeMatches(matches: readonly FileMatch[] | undefined): string[] {
  const removed: string[] = [];
  for (const match of matches ?? []) {
    for (const path of matchingFiles(match)) {
      try {
        unlinkSync(path);
        removed.push(path);
      } catch {
        // Already gone, or not ours to delete. Cleanup is best effort.
      }
    }
  }
  return removed;
}

/**
 * Whether ANY process in the group led by `pid` is still running.
 *
 * The runner and the command it spawned share one process group, so this is
 * the test for "nothing can still be writing these files". Deleting a partial
 * while the command lives lets it recreate the file a moment later.
 */
export function groupAlive(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // EPERM means the group exists but belongs to someone else: alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
