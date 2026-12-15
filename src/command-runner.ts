/**
 * The detached runner's second transport: a foreign command (`ipatool`, say)
 * that owns its own network, naming and output.
 *
 * Reached from `runner.ts` when the payload says `kind: "command"`, so a
 * consumer still copies one runner file. Runs outside Raycast: MUST NOT import
 * `@raycast/api`, and everything it imports is inlined by the bundler.
 *
 * What this runner can and cannot know is the shape of the whole module. It
 * cannot see the bytes, so it cannot verify them: success is the exit code.
 * It cannot see the filenames up front, so progress and cleanup select files
 * by the prefix and suffixes the caller declared. And it cannot parse the
 * command's output, so it captures it to files the caller reads afterward.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { removeMatches, sampleFiles, type FileMatch } from "./command-files";
import { notify, type NotifyOption } from "./notify";
import { isTerminal, processStartTimeMs, writeStatus, type CommandStatus } from "./status";

export type CommandProgress =
  | {
      kind: "watchFiles";
      dir: string;
      namePrefix: string;
      suffixes: string[];
      /**
       * For display only: becomes `totalBytes`. NOT a completeness check, unlike
       * `startDownload`'s `expectedBytes` — success is the exit code, and the
       * finished file may legitimately be larger or smaller than this.
       */
      expectedBytes?: number;
    }
  | { kind: "stdoutPattern"; pattern: string }
  | {
      kind: "ytdlp";
      /**
       * On a failed or canceled run, delete the partial downloads (`.part`,
       * `.ytdl`, `.part-Frag<N>[.part]` beside each announced destination) of
       * every item that never printed its final path. Off by default.
       */
      cleanupIntermediates?: boolean;
    };

export interface CommandRunnerPayload {
  kind: "command";
  id: string;
  statusDir: string;
  filename: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  progress?: CommandProgress;
  successExitCodes?: number[];
  resolveOutput?: { kind: "newestMatch"; dir: string; namePrefix: string; suffix: string };
  cleanupOnFailure?: FileMatch[];
  stallSeconds?: number;
  maxSeconds?: number;
  meta?: Record<string, unknown>;
  notifyOnFinish?: NotifyOption;
  stdoutPath: string;
  stderrPath: string;
}

const HEARTBEAT_MS = 500;
/** Four missed beats. The runner does nothing slow between them, so a tick this late means the machine slept. */
const SLEEP_GAP_MS = 2000;

/**
 * How long a command gets to exit after SIGTERM before it is SIGKILLed.
 * Shorter than `killDownload`'s default 2s grace, so on a cancel this runner
 * normally gets to clean up and record the outcome itself.
 */
const KILL_GRACE_MS = 1500;

/** Per stream. */
const LOG_CAP_BYTES = 1024 * 1024;
const LOG_HEAD_BYTES = 64 * 1024;

/**
 * A log file capped at `LOG_CAP_BYTES`, keeping the head and the tail.
 *
 * Capped because `ipatool --verbose` dumps whole HTTP responses, and an
 * unbounded log is a disk-filling bug in a process nobody is watching. The
 * MIDDLE is what goes, never the tail: a consumer classifies a failure from
 * the last lines of stderr, and those are the ones a tail-truncation drops.
 *
 * Rewritten whole on each flush, through a temp file and a rename, so a reader
 * never sees a half-written log. Mode 0600: verbose output can carry tokens.
 */
class CappedLog {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private dropped = 0;
  private dirty = true;

  constructor(private readonly path: string) {}

  push(chunk: Buffer): void {
    this.dirty = true;
    if (this.headBytes < LOG_HEAD_BYTES) {
      const taken = chunk.subarray(0, LOG_HEAD_BYTES - this.headBytes);
      this.head.push(taken);
      this.headBytes += taken.length;
      chunk = chunk.subarray(taken.length);
      if (chunk.length === 0) return;
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    const tailCap = LOG_CAP_BYTES - LOG_HEAD_BYTES;
    while (this.tailBytes > tailCap) {
      const first = this.tail[0];
      const excess = this.tailBytes - tailCap;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.dropped += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.dropped += excess;
      }
    }
  }

  /**
   * `force` rewrites the file even when nothing new arrived: the final flush
   * uses it, so a log deleted under a live run (`clearStatus`, a prune) is
   * back before a terminal status names it.
   */
  flush(force = false): void {
    if (!this.dirty && !force) return;
    const parts = [...this.head];
    if (this.dropped > 0) parts.push(Buffer.from(`\n[… ${this.dropped} bytes omitted …]\n`));
    parts.push(...this.tail);
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, Buffer.concat(parts), { mode: 0o600 });
      renameSync(tmp, this.path);
      // Only now: a failed write stays dirty, so the next flush tries again.
      this.dirty = false;
    } catch {
      // A log that cannot be written must not fail the download it describes.
    }
  }

  /** The last non-empty line, for an error message. */
  lastLine(): string | undefined {
    const text = Buffer.concat(this.tail.length > 0 ? this.tail : this.head).toString("utf8");
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();
  }
}

export function runCommand(payload: CommandRunnerPayload): void {
  const startedAt = Date.now();
  // The OS process creation time, which is what every identity check compares
  // against. See the same line in `runner.ts`.
  const startedAtMs = processStartTimeMs(process.pid) ?? startedAt;
  const watchFiles = payload.progress?.kind === "watchFiles" ? payload.progress : undefined;
  const pattern = payload.progress?.kind === "stdoutPattern" ? new RegExp(payload.progress.pattern) : undefined;

  let status: CommandStatus = {
    schema: 2,
    transport: "command",
    id: payload.id,
    pid: process.pid,
    startedAtMs,
    state: "starting",
    filename: payload.filename,
    bytesDownloaded: 0,
    totalBytes: watchFiles?.expectedBytes,
    startedAt,
    heartbeatAt: startedAt,
    stdoutPath: payload.stdoutPath,
    stderrPath: payload.stderrPath,
    cleanupOnFailure: payload.cleanupOnFailure,
    meta: payload.meta,
  };

  const persist = (next: Partial<CommandStatus>): void => {
    status = { ...status, ...next, heartbeatAt: Date.now() };
    try {
      writeStatus(status, payload.statusDir);
    } catch {
      // A failed status write must not kill an otherwise healthy command.
    }
  };

  // Written before the status, so a status naming them never points at
  // nothing — and so a retry under the same id starts from empty logs. The
  // directory may not exist yet: a caller's own `statusDir` is created by the
  // first status write, which comes after this.
  try {
    mkdirSync(payload.statusDir, { recursive: true });
  } catch {
    // The status write below fails the same way, and reports nothing either.
  }
  const stdoutLog = new CappedLog(payload.stdoutPath);
  const stderrLog = new CappedLog(payload.stderrPath);
  stdoutLog.flush();
  stderrLog.flush();

  persist({});

  let child: ChildProcess;
  try {
    child = spawn(payload.argv[0], payload.argv.slice(1), {
      cwd: payload.cwd,
      env: { ...process.env, ...payload.env },
      // Same process group as this runner, which is what lets `killDownload`'s
      // group signal reach the command.
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // `spawn` throws synchronously for malformed options; a missing
    // executable arrives on the `error` event below instead.
    persist({
      state: "failed",
      finishedAt: Date.now(),
      error: { code: "validation", message: `Could not start ${payload.argv[0]}: ${messageOf(error)}` },
    });
    process.exit(1);
  }

  // The command's own identity, so the host can still find it, and stop it,
  // if this runner is killed alone.
  persist({
    state: "downloading",
    commandPid: child.pid,
    commandStartedAtMs: child.pid === undefined ? undefined : processStartTimeMs(child.pid),
  });

  // Two signals, deliberately separate. `bytesDownloaded` is the high-water
  // mark the user sees. `lastByteAt` is whether anything is still being
  // written, which is what the stall watchdog reads.
  //
  // They diverge exactly when it matters. `ipatool` streams into `.ipa.tmp`,
  // then assembles a LARGER `.ipa` beside it: the displayed figure sits still
  // while the new file grows from zero to past it. A watchdog keyed on the
  // displayed figure kills a download that is succeeding, so `lastByteAt`
  // advances on ANY change to the matching files — a size, a modification
  // time, a new file, a deleted one. The mtime matters for a tool that
  // preallocates its file: it writes for minutes without changing the length.
  let highWater = 0;
  let totalBytes = watchFiles?.expectedBytes;
  let fingerprint: string | undefined;
  let lastByteAt = startedAt;

  // Files this run has written: modified since this process started, with
  // `ps`'s whole-second resolution allowed for. A finished file from an earlier
  // download of the same app matches the prefix too. Counted, it would read as
  // 100% from the first poll, and `resolveOutput` would report it as this run's
  // output. A partial the command resumes from joins once it is appended to.
  const isFresh = (file: { mtimeMs: number }): boolean => file.mtimeMs >= startedAtMs - 1000;

  const sample = (): void => {
    if (!watchFiles) return;
    // Activity is judged on EVERY match, fresh or not. A stale file that sits
    // untouched never changes the fingerprint, while a command that keeps old
    // mtimes on what it writes (`rsync -a`) still shows its sizes moving. Only
    // the displayed figure is limited to fresh files.
    const files = sampleFiles(watchFiles);
    const next = files
      .map((file) => `${file.path}\0${file.size}\0${file.mtimeMs}`)
      .sort()
      .join("\n");
    if (fingerprint !== undefined && next !== fingerprint) lastByteAt = Date.now();
    fingerprint = next;
    for (const file of files.filter(isFresh)) highWater = Math.max(highWater, file.size);
  };
  sample();

  // The last count the command reported, separate from `highWater`: a tool
  // that resets its counter for a second phase and then repeats one value is
  // stuck, and comparing against the all-time high would call every repeat
  // progress.
  let lastReported: number | undefined;
  const parseProgressLine = (line: string): void => {
    const groups = pattern?.exec(line)?.groups;
    const bytes = Number(groups?.bytes);
    if (!Number.isFinite(bytes)) return;
    if (bytes !== lastReported) lastByteAt = Date.now();
    lastReported = bytes;
    highWater = Math.max(highWater, bytes);
    const total = Number(groups?.total);
    if (Number.isFinite(total) && total > 0) totalBytes = total;
  };

  let stdoutLine = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutLog.push(chunk);
    if (!pattern) return;
    stdoutLine += chunk.toString("utf8");
    const lines = stdoutLine.split(/\r?\n|\r/);
    stdoutLine = lines.pop() ?? "";
    // Bounded: a command that never prints a newline must not grow this forever.
    if (stdoutLine.length > 65_536) stdoutLine = stdoutLine.slice(-4096);
    for (const line of lines) parseProgressLine(line);
  });
  child.stderr?.on("data", (chunk: Buffer) => stderrLog.push(chunk));

  let canceled = false;
  let aborted: { code: "stalled" | "timeout"; message: string } | undefined;
  let settled = false;

  /** Signal the command, then make sure it goes. Never the group: that is us. */
  const stopChild = (): void => {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }, KILL_GRACE_MS);
  };

  // Machine sleep. A tick that lands far later than scheduled means the whole
  // machine stopped, and the command with it: the time it was asleep is not a
  // stall, and on wake the command needs a moment before it writes again. So
  // the stall clock restarts at wake. `lastByteAt` keeps its meaning, and
  // `maxSeconds` stays wall-clock.
  let lastTick = Date.now();
  let wokeAt = 0;

  const heartbeat = setInterval(() => {
    if (isTerminal(status.state)) return;
    sample();
    stdoutLog.flush();
    stderrLog.flush();
    const now = Date.now();
    if (now - lastTick > SLEEP_GAP_MS) wokeAt = now;
    lastTick = now;
    const quietSince = Math.max(lastByteAt, wokeAt);
    if (!aborted && payload.stallSeconds !== undefined && now - quietSince > payload.stallSeconds * 1000) {
      aborted = { code: "stalled", message: `No progress for ${payload.stallSeconds} seconds.` };
      stopChild();
    } else if (!aborted && payload.maxSeconds !== undefined && now - startedAt > payload.maxSeconds * 1000) {
      aborted = { code: "timeout", message: `Did not finish within ${payload.maxSeconds} seconds.` };
      stopChild();
    }
    persist({ bytesDownloaded: highWater, totalBytes, lastByteAt });
  }, HEARTBEAT_MS);

  /**
   * Record the outcome. The order is the contract: logs first, so a status
   * that says `failed` names a stderr file that holds the reason; cleanup
   * next, so a watcher that sees the terminal state sees the files gone too.
   */
  const finish = (next: Partial<CommandStatus>, cleanup: boolean): void => {
    settled = true;
    clearInterval(heartbeat);
    stdoutLog.flush(true);
    stderrLog.flush(true);
    if (cleanup) removeMatches(payload.cleanupOnFailure);
    // The progress figures too: a heartbeat writes them, and a run shorter
    // than one, or the last moments of any run, would otherwise end without.
    persist({
      finishedAt: Date.now(),
      totalBytes,
      lastByteAt,
      speedBytesPerSec: undefined,
      etaSeconds: undefined,
      ...next,
    });
  };

  // A group kill (`killDownload`) reaches the command too, at the same moment.
  // Cleanup waits for it to exit: deleting a partial the command is still
  // writing lets it recreate the file.
  const onCancel = (): void => {
    canceled = true;
    if (settled) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    stopChild();
  };
  process.on("SIGTERM", onCancel);
  process.on("SIGINT", onCancel);

  child.on("error", (error) => {
    if (settled) return;
    finish(
      {
        state: "failed",
        error: { code: "validation", message: `Could not start ${payload.argv[0]}: ${error.message}` },
      },
      true,
    );
    notify(payload.notifyOnFinish, "Download Failed", `${payload.filename} — ${error.message}`);
    process.exit(1);
  });

  child.on("close", (exitCode, signal) => {
    if (settled) return;
    sample();
    // A last record with no line terminator is still a record.
    if (pattern && stdoutLine) parseProgressLine(stdoutLine);
    const exit = {
      ...(exitCode !== null ? { exitCode } : {}),
      ...(signal !== null ? { exitSignal: signal } : {}),
    };

    if (canceled) {
      // Silent, like curl's: the user did this.
      finish({ state: "cancelled", bytesDownloaded: highWater, ...exit }, true); // us-english-ok: API state
      process.exit(0);
    }

    const succeeded = !aborted && signal === null && (payload.successExitCodes ?? [0]).includes(exitCode ?? -1);
    if (!succeeded) {
      const name = basename(payload.argv[0]);
      // stderr first. A tool that reports errors as structured output (ipatool
      // with `--format json`) leaves stderr empty, and its reason is on stdout.
      const reason = stderrLog.lastLine() ?? stdoutLog.lastLine();
      const message =
        (aborted?.message ??
          (signal !== null ? `${name} was stopped by ${signal}.` : `${name} exited with code ${exitCode}.`)) +
        (reason ? ` ${reason}` : "");
      finish(
        { state: "failed", bytesDownloaded: highWater, error: { code: aborted?.code ?? "unknown", message }, ...exit },
        true,
      );
      notify(payload.notifyOnFinish, "Download Failed", `${payload.filename} — ${message}`);
      process.exit(1);
    }

    // The exit code is the only success signal there is. No size check, no
    // rename: the command published its own file, and the only denominator a
    // caller has (Apple's `fileSizeBytes`, for `ipatool`) is the INSTALLED size,
    // which no healthy archive matches.
    //
    // `resolveOutput` is a heuristic: the newest fresh match. A command that
    // preserves an older mtime on its output resolves to nothing, which is the
    // safe miss. Unresolved is not a failure: the bytes are on disk, the caller
    // can still find them from stdout, and failing would invite a re-download.
    const spec = payload.resolveOutput;
    const output = spec
      ? sampleFiles({ dir: spec.dir, namePrefix: spec.namePrefix, suffixes: [spec.suffix] }).filter(isFresh).reduce<
          { path: string; size: number; mtimeMs: number } | undefined
        >((newest, file) => (!newest || file.mtimeMs > newest.mtimeMs ? file : newest), undefined)
      : undefined;
    finish(
      {
        state: "completed",
        bytesDownloaded: output?.size ?? highWater,
        ...(output ? { outputPath: output.path } : {}),
        ...exit,
      },
      false,
    );
    notify(payload.notifyOnFinish, "Download Complete", output ? basename(output.path) : payload.filename);
    process.exit(0);
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
