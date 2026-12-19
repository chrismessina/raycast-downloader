/**
 * `startCommand`: detach a transport the package does not own.
 *
 * `startDownload` IS curl — it needs a URL, and it verifies and renames the
 * bytes itself. A tool like `ipatool` has none of that to offer: it negotiates
 * its own auth, never exposes a URL, picks its own filenames and streams the
 * bytes itself. What it still needs is everything else: surviving the window
 * closing, a status file to watch, `(pid, startTime)` identity, group cancel,
 * leases, reconciliation and the finish notification. All of that is
 * transport-agnostic, so this reuses it, and the status it writes is a
 * `CommandStatus` in the same directory as every other download.
 *
 * What it deliberately does NOT do:
 *
 *  - Verify size. Success is the exit code. The command owns the bytes, and the
 *    sizes a caller can get (Apple's installed size, for `ipatool`) do not
 *    match the archive.
 *  - Resume. A foreign command's resume semantics are its own.
 *  - Keep secrets out of argv. It cannot: the command's interface is someone
 *    else's. See `argv`.
 */

import { randomUUID } from "node:crypto";

import type { CommandProgress, CommandRunnerPayload } from "./command-runner";
import { assertFileMatch, type FileMatch } from "./command-files";
import { existingRunner, launchRunner, type DownloadTicket, type StartDownloadOptions } from "./detach";
import { DownloadError } from "./errors";
import { ytdlpProgressArgs } from "./ytdlp";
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
  type CommandStatus,
  type DownloadState,
  type DownloadStatus,
} from "./status";

export { ytdlpProgressArgs };

export interface StartCommandOptions {
  /** Stable identifier. Defaults to a random UUID. */
  id?: string;
  /**
   * Executable and arguments. Spawned as-is, with no shell; a bare name is
   * looked up on the `PATH` of the command's environment (the runner's, with
   * `env` merged over it).
   *
   * **Everything here is visible to every process on the machine** through
   * `ps`. Never put a credential in argv: pass it through `env`, or through a
   * `0600` file the command reads. (`ipatool` is fine: its argv carries a
   * bundle id and a directory, and its session comes from the Keychain.)
   */
  argv: [string, ...string[]];
  cwd?: string;
  /**
   * Merged over the runner's environment. Travels to the runner over its stdin
   * pipe like the rest of the payload, so the package never puts a secret here
   * in argv or a file. What the command itself prints is captured verbatim to
   * the logs, though, so a command that echoes its token puts it on disk.
   */
  env?: Record<string, string>;
  /** Display name for the status and the notification. Defaults to the executable's name. */
  filename?: string;
  /**
   * Where progress comes from, since a foreign command has no curl meter.
   * Declarative because it is evaluated inside the detached runner, a separate
   * process — a callback cannot cross that boundary.
   *
   * `watchFiles` reads the sizes of the matching files every 500ms. The
   * displayed `bytesDownloaded` is the largest file seen; `lastByteAt`
   * advances whenever any matching file changes. A file left by an earlier
   * run counts too, so delete stale partials before starting.
   *
   * `stdoutPattern` is matched against each line of stdout, and must have a
   * named group `bytes` and may have one named `total`.
   */
  progress?: CommandProgress;
  /** Exit codes treated as success. Defaults to `[0]`. */
  successExitCodes?: number[];
  /**
   * How the runner learns the final path after a successful exit, for a
   * command that does not print it. A heuristic: the newest matching file
   * modified since this run began. Prefer reading the path from `stdoutPath`
   * when the command prints it.
   *
   * When nothing matches, the status still completes, with `outputPath` unset.
   */
  resolveOutput?: { kind: "newestMatch"; dir: string; namePrefix: string; suffix: string };
  /**
   * Files to delete when the run fails or is canceled. Never on success: the
   * finished file usually matches the same prefix. Never when the command could
   * not be started (a missing executable): it wrote nothing. Deleted only once the
   * command in `argv[0]` has exited, so it cannot recreate them; a descendant
   * it starts is not tracked. Best effort when the runner itself is killed:
   * `killDownload` and `reconcile` delete them only if the whole process group
   * is already gone, so delete stale partials before starting too.
   */
  cleanupOnFailure?: FileMatch[];
  /**
   * Fail as `stalled` when no matching file (or no `stdoutPattern` byte count)
   * has changed for this long. Off by default, and requires `progress`:
   * without one there is nothing to measure.
   */
  stallSeconds?: number;
  /**
   * Fail as `timeout` after this long, whatever the progress. Off by default.
   * Machine sleep counts against it, so prefer `stallSeconds`.
   */
  maxSeconds?: number;
  /** Opaque payload echoed into the status file. NEVER put a credential here. */
  meta?: Record<string, unknown>;
  statusDir?: string;
  notifyOnFinish?: StartDownloadOptions["notifyOnFinish"];
}

/**
 * Spawn a detached command. Resolves once the runner has written its first
 * status, or after 3 seconds without one, once a `starting` status has been
 * seeded for it (the same contract as `startDownload`). Returns the same ticket
 * `startDownload` returns: `watchStatus`, `killDownload`, `reconcile`, the
 * leases and the history layer all work on it.
 *
 * Throws before anything is spawned: a `validation` DownloadError for a
 * malformed option, a `conflict` DownloadError while an attempt under this id
 * is still running, and a plain Error for an unsafe id (as `startDownload`
 * does). A command that cannot be started (a missing executable, say) is
 * reported through the status instead.
 */
export async function startCommand(options: StartCommandOptions): Promise<DownloadTicket> {
  const { id = randomUUID(), statusDir = defaultStatusDir() } = options;

  assertSafeId(id);
  validateCommand(options);

  // One live attempt per id. Retry reuses the id, and the attempt it replaces
  // may still be shutting down: its cleanup deletes by the same prefix, and its
  // final status write lands on the same file, so a retry admitted early loses
  // its partial and its status to the attempt it replaced. `startDownload`
  // gets this from its path claim; a command has no path to claim.
  assertNoLiveAttempt(readStatus(id, statusDir), id);

  return launchCommand({ ...options, id, statusDir }, { runner: existingRunner() });
}

/**
 * True while an attempt under this status is alive, or its command is: the
 * two conditions under which `startCommand` refuses the id.
 *
 * @internal Shared with the command queue.
 */
export function hasLiveAttempt(live: DownloadStatus | null): boolean {
  if (live === null) return false;
  if (!isTerminal(live.state) && isAlive(live)) return true;
  return isCommandStatus(live) && commandAlive(live);
}

/** Throws `conflict` while an attempt under `id` is alive, or its command is. */
function assertNoLiveAttempt(live: DownloadStatus | null, id: string): void {
  if (!hasLiveAttempt(live)) return;
  if (live && !isTerminal(live.state) && isAlive(live)) {
    throw new DownloadError(
      "conflict",
      `Download ${id} is still running (process ${live.pid}). Wait for it to finish or cancel, then retry.`,
    );
  }
  // The runner can be killed alone (Activity Monitor) while the command it
  // spawned keeps writing. `reconcile` and `killDownload` stop such an orphan;
  // until one of them has, a retry would write beside it.
  if (live && isCommandStatus(live) && commandAlive(live)) {
    throw new DownloadError(
      "conflict",
      `Download ${id} is still running (process ${live.commandPid}) after its helper stopped. Cancel it, then retry.`,
    );
  }
}

/**
 * The launch half of `startCommand`: builds the payload and status seed and
 * spawns the runner. The caller has already validated `options` and checked
 * the id; nothing here re-runs `validateCommand` or `assertSafeId`.
 *
 * `replacing` is for the command queue, which launches an item whose current
 * status is its own `queued` placeholder. The conflict checks are skipped only
 * when the status on disk, read here, is a placeholder whose `pid` and
 * `startedAtMs` equal `replacing`; any other live status still throws
 * `conflict`.
 *
 * @internal
 */
export async function launchCommand(
  options: StartCommandOptions & { id: string },
  launch: { runner: string; replacing?: { pid: number; startedAtMs: number } },
): Promise<DownloadTicket> {
  const {
    id,
    argv,
    cwd,
    env,
    progress,
    successExitCodes,
    resolveOutput,
    cleanupOnFailure,
    stallSeconds,
    maxSeconds,
    meta,
    statusDir = defaultStatusDir(),
    notifyOnFinish,
  } = options;

  if (launch.replacing) {
    const current = readStatus(id, statusDir);
    const isOwnPlaceholder =
      current !== null &&
      isCommandStatus(current) &&
      current.queued === true &&
      current.pid === launch.replacing.pid &&
      current.startedAtMs === launch.replacing.startedAtMs;
    if (!isOwnPlaceholder) assertNoLiveAttempt(current, id);
  }

  const filename = commandFilename(options);
  const { runner } = launch;
  const [stdoutPath, stderrPath] = commandLogPaths(id, statusDir);

  const payload: CommandRunnerPayload = {
    kind: "command",
    id,
    statusDir,
    filename,
    argv,
    cwd,
    env,
    progress,
    successExitCodes,
    resolveOutput,
    cleanupOnFailure,
    stallSeconds,
    maxSeconds,
    meta,
    notifyOnFinish,
    stdoutPath,
    stderrPath,
  };

  const statusFor = (
    forPid: number,
    state: DownloadState,
    extra: Pick<CommandStatus, "finishedAt" | "error"> = {},
  ): CommandStatus => ({
    ...commandStatusSeed(
      { ...options, statusDir },
      { pid: forPid, startedAtMs: processStartTimeMs(forPid) ?? Date.now() },
      state,
    ),
    ...extra,
  });

  return launchRunner({ id, statusDir, runner, payload: JSON.stringify(payload), statusFor });
}

/** The display name: `filename`, or the executable's base name. */
function commandFilename(options: StartCommandOptions): string {
  return options.filename ?? options.argv[0].split(/[/\\]/).pop() ?? options.argv[0];
}

/**
 * The initial `CommandStatus` for a command: what `launchCommand` seeds on the
 * runner's behalf, and what the command queue writes as an item's placeholder
 * (adding `queued: true`, with the queue's identity in `owner`).
 *
 * @internal Shared with the command queue.
 */
export function commandStatusSeed(
  options: StartCommandOptions & { id: string; statusDir: string },
  owner: { pid: number; startedAtMs: number },
  state: DownloadState,
): CommandStatus {
  const { id, progress, cleanupOnFailure, meta, statusDir } = options;
  const [stdoutPath, stderrPath] = commandLogPaths(id, statusDir);
  const now = Date.now();
  return {
    schema: 2,
    transport: "command",
    id,
    pid: owner.pid,
    startedAtMs: owner.startedAtMs,
    state,
    filename: commandFilename(options),
    bytesDownloaded: 0,
    totalBytes: progress?.kind === "watchFiles" ? progress.expectedBytes : undefined,
    startedAt: now,
    heartbeatAt: now,
    stdoutPath,
    stderrPath,
    cleanupOnFailure,
    meta,
  };
}

const YTDLP_REJECTED = new Set([
  "--no-progress",
  "--progress-template",
  "--print",
  "-O",
  "--print-to-file",
  "-j",
  "--dump-json",
  "-J",
  "--dump-single-json",
  "--print-json",
  "-g",
  "--get-url",
  "-o-",
  "--output=-",
  "--concat-playlist",
]);
const YTDLP_LATE_EXEC = /^(?:after_video|playlist):/i;

/**
 * The convenience check for `progress: { kind: "ytdlp" }`. Exact spellings
 * only: an early, clear error for the common mistakes, not a guarantee. An
 * abbreviation (`--no-prog`) or a cluster (`-qjo x`) passes here and is caught
 * by the runner's stdout guard instead.
 */
function checkYtdlpArgv(argv: string[], fail: (message: string) => never): void {
  const preset = ytdlpProgressArgs();
  let start = -1;
  for (let i = 0; i + preset.length <= argv.length && start < 0; i++) {
    if (preset.every((token, offset) => argv[i + offset] === token)) start = i;
  }
  if (start < 0) fail("argv must include ytdlpProgressArgs() as one contiguous run.");
  const end = start + preset.length;

  const outside = [...argv.slice(0, start), ...argv.slice(end)];
  outside.forEach((token, i) => {
    const next = outside[i + 1];
    if (YTDLP_REJECTED.has(token)) fail(`argv contains ${token}, which breaks the yt-dlp progress preset.`);
    if ((token === "-o" || token === "--output") && next === "-") {
      fail(`argv contains ${token} -, which sends the download to stdout and breaks the yt-dlp progress preset.`);
    }
    const value = token === "--exec" ? next : token.startsWith("--exec=") ? token.slice("--exec=".length) : undefined;
    if (value !== undefined && YTDLP_LATE_EXEC.test(value)) {
      fail(`argv contains ${token === "--exec" ? `--exec ${value}` : token}: after_video and playlist work runs after the item is final.`);
    }
  });

  const flag = argv.slice(end).find((token) => token.startsWith("-"));
  if (flag !== undefined) fail(`argv has ${flag} after ytdlpProgressArgs(): only positionals (URLs) may follow it.`);
}

/** Everything a detached runner would otherwise report minutes later, or never. */
export function validateCommand(options: StartCommandOptions): void {
  const fail = (message: string): never => {
    throw new DownloadError("validation", message);
  };
  const positive = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;

  const { argv, env, progress, successExitCodes, resolveOutput, cleanupOnFailure, stallSeconds, maxSeconds } = options;

  if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => typeof arg !== "string")) {
    fail("argv must be a non-empty list of strings.");
  }
  if (argv[0].length === 0) fail("argv[0] must name an executable.");
  if (env !== undefined && Object.values(env).some((value) => typeof value !== "string")) {
    fail("env values must be strings.");
  }
  // `spawn` rejects a NUL anywhere in these, but only inside the runner, after
  // this has returned a ticket.
  const strings = [...argv, ...Object.keys(env ?? {}), ...Object.values(env ?? {}), options.cwd ?? ""];
  if (strings.some((value) => value.includes("\0"))) fail("argv, env and cwd may not contain a NUL byte.");

  const checkMatch = (match: FileMatch, label: string): void => {
    try {
      assertFileMatch(match, label);
    } catch (error) {
      fail((error as Error).message);
    }
  };

  if (progress !== undefined) {
    if (progress.kind === "watchFiles") {
      checkMatch(progress, "progress");
      if (progress.expectedBytes !== undefined && !(Number.isFinite(progress.expectedBytes) && progress.expectedBytes >= 0)) {
        fail("progress.expectedBytes must be a non-negative number.");
      }
    } else if (progress.kind === "stdoutPattern") {
      let compiled: RegExp | undefined;
      try {
        compiled = new RegExp(progress.pattern);
      } catch (error) {
        fail(`progress.pattern is not a valid regular expression: ${(error as Error).message}`);
      }
      if (!compiled?.source.includes("(?<bytes>")) fail("progress.pattern must have a named group `bytes`.");
    } else if (progress.kind === "ytdlp") {
      if (progress.cleanupIntermediates !== undefined && typeof progress.cleanupIntermediates !== "boolean") {
        fail("progress.cleanupIntermediates must be a boolean.");
      }
      if (resolveOutput !== undefined) {
        fail("resolveOutput cannot be combined with progress.kind \"ytdlp\": the preset owns the output path.");
      }
      checkYtdlpArgv(argv, fail);
    } else {
      fail(`Unknown progress kind ${JSON.stringify((progress as { kind?: unknown }).kind)}.`);
    }
  }

  if (
    successExitCodes !== undefined &&
    (!Array.isArray(successExitCodes) || successExitCodes.length === 0 || !successExitCodes.every(Number.isInteger))
  ) {
    fail("successExitCodes must be a non-empty list of integers.");
  }

  if (resolveOutput !== undefined) {
    if (resolveOutput.kind !== "newestMatch") fail(`Unknown resolveOutput kind ${JSON.stringify(resolveOutput.kind)}.`);
    checkMatch(
      { dir: resolveOutput.dir, namePrefix: resolveOutput.namePrefix, suffixes: [resolveOutput.suffix] },
      "resolveOutput",
    );
  }

  if (cleanupOnFailure !== undefined) {
    if (!Array.isArray(cleanupOnFailure)) fail("cleanupOnFailure must be a list.");
    cleanupOnFailure.forEach((match, index) => checkMatch(match, `cleanupOnFailure[${index}]`));
  }

  if (stallSeconds !== undefined) {
    if (!positive(stallSeconds)) fail("stallSeconds must be a positive number.");
    // Without a progress source nothing would ever advance `lastByteAt`, so the
    // watchdog would kill every run at exactly `stallSeconds`.
    if (progress === undefined) fail("stallSeconds requires progress: without it there is nothing to measure.");
  }
  if (maxSeconds !== undefined && !positive(maxSeconds)) fail("maxSeconds must be a positive number.");
}
