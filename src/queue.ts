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

import { validateCommand, type StartCommandOptions } from "./command";
import { existingRunner } from "./detach";
import { DownloadError } from "./errors";
import type { NotifyOption } from "./notify";
import type { QueueRunnerPayload } from "./queue-runner";
import {
  assertSafeId,
  commandAlive,
  commandLogPaths,
  isAlive,
  isCommandStatus,
  isTerminal,
  processStartTimeMs,
  readStatus,
  statusDir as defaultStatusDir,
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
  /** One summary notification when the queue exits, instead of one per item. */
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
 * returned in `conflicts` and left alone; if every item conflicts, nothing is
 * spawned. `started` and `conflicts` are in input order.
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

  const started: (StartCommandOptions & { id: string })[] = [];
  const conflicts: string[] = [];
  for (const item of items) {
    if (hasLiveAttempt(readStatus(item.id, statusDir))) conflicts.push(item.id);
    else started.push(item);
  }
  const result = { started: started.map((item) => item.id), conflicts };
  if (started.length === 0) return result;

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
  const placeholder = (item: StartCommandOptions & { id: string }, state: DownloadState): CommandStatus => {
    const now = Date.now();
    const [stdoutPath, stderrPath] = commandLogPaths(item.id, statusDir);
    return {
      schema: 2,
      transport: "command",
      id: item.id,
      pid,
      startedAtMs: queueStartedAtMs,
      state,
      queued: true,
      filename: item.filename ?? item.argv[0].split(/[/\\]/).pop() ?? item.argv[0],
      bytesDownloaded: 0,
      totalBytes: item.progress?.kind === "watchFiles" ? item.progress.expectedBytes : undefined,
      startedAt: now,
      heartbeatAt: now,
      stdoutPath,
      stderrPath,
      cleanupOnFailure: item.cleanupOnFailure,
      meta: item.meta,
    };
  };
  for (const item of started) writeStatus(placeholder(item, "starting"), statusDir);

  const payload: QueueRunnerPayload = {
    kind: "queue",
    statusDir,
    concurrency,
    notifyOnFinish,
    items: started.map(({ notifyOnFinish: _ignored, ...item }) => ({ ...item, statusDir })),
  };

  // Settles once the payload is in the kernel's pipe buffer, where it survives
  // the caller exiting (the reason `launchRunner` waits for the same thing).
  const delivered = new Promise<void>((resolve) => {
    if (!child.stdin) return resolve();
    child.stdin.once("finish", resolve);
    child.stdin.once("error", () => resolve());
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  child.stdin?.end(JSON.stringify(payload));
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

  return result;
}

/** The two checks `startCommand` makes before admitting an id (`assertNoLiveAttempt`). */
function hasLiveAttempt(live: DownloadStatus | null): boolean {
  if (live === null) return false;
  if (!isTerminal(live.state) && isAlive(live)) return true;
  return isCommandStatus(live) && commandAlive(live);
}
