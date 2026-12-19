/**
 * `startCommandQueue`: start a list of commands as individual background
 * downloads, at most `concurrency` at a time.
 *
 * One detached queue process (the runner bundle, with a `kind: "queue"`
 * payload) holds the items and starts each through the same launch path as
 * `startCommand`, so every item gets its own status, runner and cancel. The
 * queue outlives the caller, like a runner does, and exits once nothing is
 * waiting or running.
 *
 * While an item waits, its status is a placeholder: `queued: true`, naming the
 * queue process in `pid`/`startedAtMs`. The runner's first status replaces it.
 */

import { spawn } from "node:child_process";

import { commandStatusSeed, hasLiveAttempt, validateCommand, type StartCommandOptions } from "./command";
import { existingRunner } from "./detach";
import { DownloadError } from "./errors";
import type { NotifyOption } from "./notify";
import type { QueueRunnerPayload } from "./queue-runner";
import {
  assertSafeId,
  clearStatus,
  processStartTimeMs,
  readStatus,
  statusDir as defaultStatusDir,
  withStatusLock,
  writeStatus,
  type CommandStatus,
  type DownloadState,
  type DownloadStatus,
} from "./status";

export interface StartCommandQueueOptions {
  /**
   * The commands, started in this order. Each needs an `id`. Each item's own
   * `notifyOnFinish` is ignored (see `notifyOnFinish` below), and so is its
   * `statusDir`: every item's status goes in the queue's.
   */
  items: (StartCommandOptions & { id: string })[];
  /** How many items may run at once. An integer, at least 1. */
  concurrency: number;
  /**
   * One summary notification when the queue exits, instead of one per item.
   * None when nothing completed or failed (every item was canceled, say).
   */
  notifyOnFinish?: NotifyOption;
  statusDir?: string;
}

/**
 * Validate every item, spawn one detached queue process, and write a `queued`
 * placeholder status for each item it accepts.
 *
 * Rejects with a `validation` DownloadError, before anything is spawned, for
 * an empty list, a bad `concurrency`, a duplicate or unsafe id, or an item
 * `startCommand` would reject. An item whose id already has a live attempt is
 * returned in `conflicts` and left alone; if every item conflicts, nothing
 * runs. `started` and `conflicts` are in input order.
 *
 * Also rejects, with the underlying error and no item started, when an item
 * cannot be serialized (a BigInt in `meta`) or a placeholder cannot be written.
 */
export async function startCommandQueue(
  options: StartCommandQueueOptions,
): Promise<{ started: string[]; conflicts: string[] }> {
  const { items, concurrency, notifyOnFinish } = options;
  const fail = (message: string): never => {
    throw new DownloadError("validation", message);
  };

  if (!Array.isArray(items) || items.length === 0) fail("items must be a non-empty list.");
  if (!Number.isInteger(concurrency) || concurrency < 1) fail("concurrency must be an integer of at least 1.");
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item?.id !== "string") fail("Every item needs an id.");
    try {
      assertSafeId(item.id);
    } catch (error) {
      fail((error as Error).message);
    }
    if (seen.has(item.id)) fail(`Two items share the id ${JSON.stringify(item.id)}.`);
    seen.add(item.id);
    validateCommand(item);
  }

  const runner = existingRunner();
  const statusDir = options.statusDir ?? defaultStatusDir();

  let started = items.filter((item) => !hasLiveAttempt(readStatus(item.id, statusDir)));
  const result = (): { started: string[]; conflicts: string[] } => {
    const ids = started.map((item) => item.id);
    return { started: ids, conflicts: items.map((item) => item.id).filter((id) => !ids.includes(id)) };
  };
  if (started.length === 0) return result();

  const payloadJson = (): string =>
    JSON.stringify({
      kind: "queue",
      statusDir,
      concurrency,
      notifyOnFinish,
      items: started.map(({ notifyOnFinish: _ignored, ...item }) => ({ ...item, statusDir })),
    } satisfies QueueRunnerPayload);
  // Before the spawn, so a value JSON cannot carry throws while nothing exists yet.
  let payload = payloadJson();

  // Same spawn options as `launchRunner`; see its comments for why.
  const child = spawn(process.execPath, [runner], {
    detached: process.platform !== "win32",
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  // Attached before `child.pid` is read: spawn reports ENOENT and friends
  // asynchronously, and an unhandled `error` event would crash the caller.
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
  });
  child.unref();

  const pid = child.pid;
  if (pid === undefined) {
    // No pid, so no valid placeholder could exist: nothing was written.
    throw new DownloadError("runner_failed", "The download queue could not be started.");
  }

  // Placeholders BEFORE the payload: the queue blocks reading stdin, so it
  // cannot claim an item whose placeholder does not exist yet.
  const queueStartedAtMs = processStartTimeMs(pid) ?? Date.now();
  const placeholder = (item: StartCommandOptions & { id: string }, state: DownloadState): CommandStatus => ({
    ...commandStatusSeed({ ...item, statusDir }, { pid, startedAtMs: queueStartedAtMs }, state),
    queued: true,
  });
  /** The items whose placeholder was written, each with the status it replaced. */
  const placed: { item: StartCommandOptions & { id: string }; previous: DownloadStatus | null }[] = [];
  try {
    for (const item of started) {
      withStatusLock(item.id, statusDir, () => {
        // Asked again, under the lock that covers the write: another process may
        // have started this id since the check above, and overwriting its status
        // would run the item twice.
        const previous = readStatus(item.id, statusDir);
        if (hasLiveAttempt(previous)) return;
        writeStatus(placeholder(item, "starting"), statusDir);
        placed.push({ item, previous });
      });
    }
    // May now be empty: the queue then reads an empty list and exits by itself.
    started = placed.map(({ item }) => item);
    payload = payloadJson();
  } catch (error) {
    for (const { item, previous } of placed) restoreStatus(item.id, previous, { pid, startedAtMs: queueStartedAtMs }, statusDir);
    // The queue is blocked on stdin, and would stay so for as long as this
    // process lives. Killed through its handle, which cannot name another process.
    child.stdin?.destroy();
    child.kill();
    throw error;
  }

  // Settles once the payload is in the kernel's pipe buffer, where it survives
  // the caller exiting (the reason `launchRunner` waits for the same thing).
  const delivered = new Promise<void>((resolve) => {
    if (!child.stdin) return resolve();
    child.stdin.once("finish", resolve);
    child.stdin.once("error", () => resolve());
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  child.stdin?.end(payload);
  await delivered;

  if (spawnFailed) {
    const error = { code: "runner_failed", message: "The download queue could not be started." };
    for (const item of started) {
      try {
        const { queued: _queued, ...failed } = placeholder(item, "failed");
        writeStatus({ ...failed, finishedAt: Date.now(), error }, statusDir);
      } catch {
        // The watcher times out on a non-terminal placeholder instead.
      }
    }
    throw new DownloadError("runner_failed", error.message);
  }

  return result();
}

/** Undo one placeholder of a queue that never got its payload: put back what it replaced, or remove it. */
function restoreStatus(
  id: string,
  previous: DownloadStatus | null,
  queue: { pid: number; startedAtMs: number },
  statusDir: string,
): void {
  try {
    withStatusLock(id, statusDir, () => {
      const current = readStatus(id, statusDir);
      if (current?.pid !== queue.pid || current.startedAtMs !== queue.startedAtMs) return;
      try {
        if (previous) return writeStatus(previous, statusDir);
      } catch {
        // Whatever broke the placeholder write broke this one too: remove it instead.
      }
      clearStatus(id, statusDir);
    });
  } catch {
    // Best effort: a placeholder left behind names a dead process, which `reconcile` settles.
  }
}
