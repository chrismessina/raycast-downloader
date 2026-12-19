/**
 * The command queue's loop, inside the detached queue process.
 *
 * `startCommandQueue` spawns the runner bundle with a `kind: "queue"` payload
 * and has already written a `queued` placeholder status for every item, naming
 * this process. The payloads (argv, env) live only here, in memory: nothing
 * about how to run an item is on disk.
 *
 * Each item is claimed under its status lock, so a cancel and a claim never
 * both win, and is then started through `launchCommand`, the same launch path
 * as `startCommand`. The runner it spawns replaces the placeholder with its
 * own status. The queue exits once nothing is waiting or running.
 *
 * Runs outside Raycast: MUST NOT import `@raycast/api`.
 */

import { launchCommand, type StartCommandOptions } from "./command";
import { isDownloadError } from "./errors";
import { notify, type NotifyOption } from "./notify";
import {
  commandAlive,
  isAlive,
  isCommandStatus,
  isTerminal,
  readStatus,
  withStatusLock,
  writeStatus,
  type CommandStatus,
  type DownloadStatus,
} from "./status";

export interface QueueRunnerPayload {
  kind: "queue";
  statusDir: string;
  concurrency: number;
  notifyOnFinish?: NotifyOption;
  items: (StartCommandOptions & { id: string })[];
}

const TICK_MS = 250;
const HEARTBEAT_MS = 5000;
/** Six of a runner's 500 ms heartbeats. A status younger than this is proof enough that its runner lives. */
const FRESH_HEARTBEAT_MS = 3000;

/** True for a placeholder this queue process wrote and still owns. */
function isOwnPlaceholder(status: DownloadStatus | null): status is CommandStatus {
  return status !== null && isCommandStatus(status) && status.queued === true && status.pid === process.pid;
}

export function runQueue(payload: QueueRunnerPayload): void {
  const { statusDir, concurrency, notifyOnFinish } = payload;
  const waiting = [...payload.items];
  const started: string[] = [];
  let busy = false;

  /**
   * Started items still holding a slot. A vanished status counts as finished,
   * and so does one whose runner (and command) is gone without a terminal
   * write, so a dead runner can never hang the queue.
   *
   * `isAlive` runs `ps` (PowerShell on Windows) synchronously, and this is
   * asked several times a second for the length of the batch, so it is the
   * last resort: only for a runner that has gone quiet.
   */
  const running = (): number =>
    started.filter((id) => {
      const status = readStatus(id, statusDir);
      if (status === null || isTerminal(status.state)) return false;
      if (status.pid === process.pid) return true;
      const heartbeatAge = Date.now() - status.heartbeatAt;
      // A heartbeat from the future (the clock was set back) proves nothing.
      if (heartbeatAge >= 0 && heartbeatAge < FRESH_HEARTBEAT_MS) return true;
      return isAlive(status) || (isCommandStatus(status) && commandAlive(status));
    }).length;

  /** Marks `id` claimed and returns its placeholder's start time, or `undefined` when it is not ours to start. */
  const claim = (id: string): number | undefined =>
    withStatusLock(id, statusDir, () => {
      const status = readStatus(id, statusDir);
      if (!isOwnPlaceholder(status) || status.claimed === true || isTerminal(status.state)) return undefined;
      writeStatus({ ...status, claimed: true as const, heartbeatAt: Date.now() }, statusDir);
      return status.startedAtMs;
    });

  /**
   * Whether the claim still stands, asked under the lock right before the
   * launch: `launchCommand` starts over a settled placeholder, so an item
   * canceled since the claim has to be dropped here.
   */
  const stillClaimed = (id: string, startedAtMs: number): boolean =>
    withStatusLock(id, statusDir, () => {
      const status = readStatus(id, statusDir);
      return (
        isOwnPlaceholder(status) &&
        status.claimed === true &&
        status.startedAtMs === startedAtMs &&
        !isTerminal(status.state)
      );
    });

  const markFailed = (id: string, error: unknown): void => {
    withStatusLock(id, statusDir, () => {
      const status = readStatus(id, statusDir);
      // Only our own placeholder: a runner that got far enough to write has
      // its own status, and a cancel has already settled it.
      if (!isOwnPlaceholder(status) || isTerminal(status.state)) return;
      const { queued: _queued, claimed: _claimed, ...rest } = status;
      writeStatus(
        {
          ...rest,
          state: "failed",
          finishedAt: Date.now(),
          error: {
            code: isDownloadError(error) ? error.code : "runner_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        statusDir,
      );
    });
  };

  const heartbeat = (): void => {
    for (const { id } of payload.items) {
      try {
        withStatusLock(id, statusDir, () => {
          const status = readStatus(id, statusDir);
          if (isOwnPlaceholder(status) && !isTerminal(status.state)) {
            writeStatus({ ...status, heartbeatAt: Date.now() }, statusDir);
          }
        });
      } catch {
        // A missed beat is harmless; the next one retries.
      }
    }
  };

  const finish = (): void => {
    clearInterval(tickTimer);
    clearInterval(heartbeatTimer);
    if (notifyOnFinish) {
      let completed = 0;
      let failed = 0;
      for (const id of started) {
        const state = readStatus(id, statusDir)?.state;
        if (state === "completed") completed++;
        else if (state === "failed") failed++;
      }
      // Nothing to report when every item was canceled: the user did that.
      if (completed + failed > 0) {
        notify(notifyOnFinish, "Downloads Finished", `${completed} downloaded${failed > 0 ? `, ${failed} failed` : ""}`);
      }
    }
    process.exit(0);
  };

  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      while (waiting.length > 0 && running() < concurrency) {
        const item = waiting[0];
        // A throw here (an unreadable status directory) leaves the item at the
        // head of the line for the next tick.
        const startedAtMs = claim(item.id);
        waiting.shift();
        // Not ours any more: canceled while waiting, or replaced. Dropped.
        if (startedAtMs === undefined) continue;
        started.push(item.id);
        const { notifyOnFinish: _ignored, ...options } = item;
        try {
          if (!stillClaimed(item.id, startedAtMs)) continue;
          await launchCommand(
            { ...options, statusDir },
            { runner: process.argv[1], replacing: { pid: process.pid, startedAtMs } },
          );
        } catch (error) {
          markFailed(item.id, error);
        }
      }
      if (waiting.length === 0 && running() === 0) finish();
    } catch {
      // Retried on the next tick.
    } finally {
      busy = false;
    }
  };

  const tickTimer = setInterval(() => void tick(), TICK_MS);
  const heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  void tick();
}
