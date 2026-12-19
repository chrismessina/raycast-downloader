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
import { basename, resolve } from "node:path";

import { removeMatches, sampleFiles, type FileMatch } from "./command-files";
import { notify, type NotifyOption } from "./notify";
import { initialProgressState, progressSnapshot, reduceProgress, type ProgressEvent } from "./progress-events";
import { isTerminal, processStartTimeMs, writeStatus, type CommandStatus } from "./status";
import { createYtdlpParser, removePartialDownloads } from "./ytdlp";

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

/**
 * Frames a byte stream into lines, for the `ytdlp` branch. Bytes first, then
 * lines: `\n` ends a line and a `\r` right before it is stripped; a bare `\r`
 * is content. Lines are decoded only after framing, so a multi-byte character
 * split across chunks survives, and every count is in SOURCE bytes.
 *
 * A line longer than `max` bytes is overflowed. In `"drop"` mode it is never
 * emitted (`line` is `undefined`), and nothing from it, not even its tail,
 * can start a new line: everything through its `\n` goes with it. That is the
 * difference from the bounded buffer the `stdoutPattern` branch keeps, whose
 * retained suffix of an overlong line could begin with a protocol prefix. In
 * `"truncate"` mode its first `max` bytes are emitted instead.
 */
class LineFramer {
  private parts: Buffer[] = [];
  private kept = 0;
  private source = 0;
  private overflowed = false;

  constructor(
    private readonly max: number,
    private readonly mode: "drop" | "truncate",
    private readonly onLine: (line: Buffer | undefined, sourceBytes: number) => void,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      this.take(chunk.subarray(start, newline === -1 ? chunk.length : newline));
      if (newline === -1) return;
      this.source += 1;
      this.emit(true);
      start = newline + 1;
    }
  }

  /** The unterminated last line, under the same overflow rule. */
  end(): void {
    if (this.source > 0) this.emit(false);
  }

  private take(piece: Buffer): void {
    this.source += piece.length;
    if (this.overflowed) return;
    // One byte of slack: a `\r` before the `\n` is not content.
    const room = this.max + 1 - this.kept;
    if (piece.length <= room) {
      this.parts.push(piece);
      this.kept += piece.length;
      return;
    }
    this.overflowed = true;
    if (this.mode === "truncate") {
      this.parts.push(piece.subarray(0, room));
      this.kept += room;
    } else {
      this.parts = [];
      this.kept = 0;
    }
  }

  private emit(terminated: boolean): void {
    let line: Buffer | undefined = Buffer.concat(this.parts, this.kept);
    if (!this.overflowed && terminated && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
    if (line.length > this.max) line = this.mode === "truncate" ? line.subarray(0, this.max) : undefined;
    if (this.overflowed && this.mode === "drop") line = undefined;
    const sourceBytes = this.source;
    this.parts = [];
    this.kept = 0;
    this.source = 0;
    this.overflowed = false;
    this.onLine(line, sourceBytes);
  }
}

/** The stdout guard's longest admissible line. */
const YTDLP_STDOUT_LINE_MAX = 64 * 1024;
/** How much of each stderr line the `ERROR:` tracker reads. */
const YTDLP_STDERR_LINE_MAX = 4 * 1024;
/** The only stdout lines that reach `stdoutPath` for `kind: "ytdlp"`. `RDL1 P` is parsed, never logged. */
const YTDLP_LOGGED = ["RDL1 B ", "RDL1 Q ", "RDL1 M ", "RDL1 E "];
/** ANSI CSI sequences: yt-dlp colors `ERROR:` when a config forces color. */
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

export function runCommand(payload: CommandRunnerPayload): void {
  const startedAt = Date.now();
  // The OS process creation time, which is what every identity check compares
  // against. See the same line in `runner.ts`.
  const startedAtMs = processStartTimeMs(process.pid) ?? startedAt;
  const watchFiles = payload.progress?.kind === "watchFiles" ? payload.progress : undefined;
  const pattern = payload.progress?.kind === "stdoutPattern" ? new RegExp(payload.progress.pattern) : undefined;
  const ytdlp = payload.progress?.kind === "ytdlp" ? payload.progress : undefined;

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
      // Windows: no console window for the command.
      windowsHide: true,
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

  // ── `kind: "ytdlp"` ──────────────────────────────────────────────────────
  //
  // The reducer owns the displayed figures. The runner keeps what the reducer
  // does not: the stall clock's `lastByteAt`, the items for cleanup, the
  // stdout guard's dropped count and the stderr tracker's last `ERROR:`.
  let progressState = initialProgressState();
  /**
   * When finalizing last ended, by any exit (`M`, a stderr `ERROR:`, `B`, `E`).
   * The stall clock restarts there: the paused span is not silence, so a long
   * post-processing pass that ends in an error is not stalled the moment it
   * ends. `lastByteAt` keeps its meaning.
   */
  let finalizingEndedAt = 0;
  const parseYtdlpLine = createYtdlpParser();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  /** Each stream's last reported count: a repeated identical `P` is not activity. */
  let streamCounts = new Map<string, number>();
  /** One entry per `B`: the destinations it announced, and whether it printed `M`. */
  const items: { destinations: Set<string>; finished: boolean }[] = [];
  /**
   * Every path any item announced, by `Destination` or `M`, resolved like the
   * destinations. Cleanup never deletes one: a failed item's partial name can
   * be another item's finished file.
   */
  const announced = new Set<string>();
  const cwd = payload.cwd ?? process.cwd();
  let stdoutDropped = 0;
  let lastErrorLine: string | undefined;
  /** A stderr line beginning `RDL1 `: yt-dlp routed its prints to stderr, which `-o -` does. */
  let protocolOnStderr = false;

  const applyEvent = (event: ProgressEvent): void => {
    const wasFinalizing = progressState.finalizing;
    progressState = reduceProgress(progressState, event);
    if (wasFinalizing && !progressState.finalizing) finalizingEndedAt = Date.now();
    switch (event.type) {
      case "bytes":
        if (streamCounts.get(event.stream) !== event.downloaded) lastByteAt = Date.now();
        streamCounts.set(event.stream, event.downloaded);
        return;
      case "error-line":
        return;
      case "item-start":
        streamCounts = new Map();
        items.push({ destinations: new Set(), finished: false });
        break;
      case "stream-finished":
        streamCounts.set(event.stream, event.downloaded);
        break;
      case "item-output":
        announced.add(resolve(cwd, event.path));
        if (items.length > 0) items[items.length - 1].finished = true;
        break;
      default:
        break;
    }
    // `B`, `Q`, `finished`, `M` and `E` are all activity.
    lastByteAt = Date.now();
  };

  const stdoutFramer = new LineFramer(YTDLP_STDOUT_LINE_MAX, "drop", (bytes, sourceBytes) => {
    if (bytes === undefined) {
      stdoutDropped += sourceBytes;
      return;
    }
    const line = decoder.decode(bytes);
    const parsed = parseYtdlpLine(line);
    for (const event of parsed.events) applyEvent(event);
    // A destination before the first `B` belongs to no item, and one after an
    // item's `M` is never cleaned up: both are left alone.
    if (parsed.destination !== undefined) {
      const path = resolve(cwd, parsed.destination);
      announced.add(path);
      if (items.length > 0) items[items.length - 1].destinations.add(path);
    }
    if (YTDLP_LOGGED.some((prefix) => line.startsWith(prefix))) stdoutLog.push(Buffer.from(`${line}\n`));
    else stdoutDropped += sourceBytes;
  });

  const stderrFramer = new LineFramer(YTDLP_STDERR_LINE_MAX, "truncate", (bytes) => {
    const line = decoder.decode(bytes ?? Buffer.alloc(0)).replace(ANSI_CSI, "");
    if (line.startsWith("RDL1 ")) protocolOnStderr = true;
    if (line.startsWith("ERROR:")) {
      lastErrorLine = line;
      applyEvent({ type: "error-line" });
    }
  });

  /** Frame the unterminated last lines and close the stdout log's account. Idempotent. */
  let drained = false;
  const drainYtdlp = (): void => {
    if (!ytdlp || drained) return;
    drained = true;
    stdoutFramer.end();
    stderrFramer.end();
    if (stdoutDropped > 0) stdoutLog.push(Buffer.from(`[${stdoutDropped} bytes of other stdout not kept]\n`));
  };

  let stdoutLine = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    if (ytdlp) {
      // Never the raw chunk: media, info JSON and signed URLs must not reach disk.
      stdoutFramer.push(chunk);
      return;
    }
    stdoutLog.push(chunk);
    if (!pattern) return;
    stdoutLine += chunk.toString("utf8");
    const lines = stdoutLine.split(/\r?\n|\r/);
    stdoutLine = lines.pop() ?? "";
    // Bounded: a command that never prints a newline must not grow this forever.
    if (stdoutLine.length > 65_536) stdoutLine = stdoutLine.slice(-4096);
    for (const line of lines) parseProgressLine(line);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrLog.push(chunk);
    if (ytdlp) stderrFramer.push(chunk);
  });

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

  /**
   * The progress figures for the active branch, written by every heartbeat and
   * by every terminal path. The stall clock is paused while finalizing (`Q` to
   * `M`): it reads `now` there. Otherwise it is the latest of the last
   * activity, the last wake from machine sleep and, for ytdlp, the moment
   * finalizing last ended (R-t4a).
   */
  const snapshot = (now: number): Partial<CommandStatus> & { stallClockAt: number } => {
    if (!ytdlp) return { bytesDownloaded: highWater, totalBytes, lastByteAt, stallClockAt: Math.max(lastByteAt, wokeAt) };
    const progress = progressSnapshot(progressState);
    const paths = progress.outputPaths;
    return {
      state: progress.finalizing ? "finalizing" : "downloading",
      bytesDownloaded: progress.bytesDownloaded,
      totalBytes: progress.totalBytes,
      speedBytesPerSec: progress.speedBytesPerSec,
      etaSeconds: progress.etaSeconds,
      itemIndex: progress.itemIndex,
      itemCount: progress.itemCount,
      itemsSkipped: progress.itemsSkipped,
      outputPaths: paths.length > 0 ? paths : undefined,
      outputPath: paths.length > 0 ? paths[paths.length - 1] : undefined,
      lastByteAt,
      stallClockAt: progress.finalizing ? now : Math.max(lastByteAt, wokeAt, finalizingEndedAt),
    };
  };

  const heartbeat = setInterval(() => {
    if (isTerminal(status.state)) return;
    sample();
    stdoutLog.flush();
    stderrLog.flush();
    const now = Date.now();
    if (now - lastTick > SLEEP_GAP_MS) wokeAt = now;
    lastTick = now;
    const current = snapshot(now);
    if (!aborted && payload.stallSeconds !== undefined && now - current.stallClockAt > payload.stallSeconds * 1000) {
      aborted = { code: "stalled", message: `No progress for ${payload.stallSeconds} seconds.` };
      stopChild();
    } else if (!aborted && payload.maxSeconds !== undefined && now - startedAt > payload.maxSeconds * 1000) {
      aborted = { code: "timeout", message: `Did not finish within ${payload.maxSeconds} seconds.` };
      stopChild();
    }
    persist(current);
  }, HEARTBEAT_MS);

  /**
   * Record the outcome. The order is the contract: logs first, so a status
   * that says `failed` names a stderr file that holds the reason; cleanup
   * next, so a watcher that sees the terminal state sees the files gone too.
   */
  const finish = (next: Partial<CommandStatus>, cleanup: boolean): void => {
    settled = true;
    clearInterval(heartbeat);
    drainYtdlp();
    stdoutLog.flush(true);
    stderrLog.flush(true);
    if (cleanup && ytdlp?.cleanupIntermediates) {
      // Partials first, then the caller's own spec. Only items that never
      // printed `M`: a finished item's files are the caller's, and no path any
      // item announced is ever a candidate.
      const failures = removePartialDownloads(
        items.filter((item) => !item.finished).flatMap((item) => [...item.destinations]),
        announced,
      );
      if (failures > 0) {
        stderrLog.push(Buffer.from(`[${failures} partial download file(s) could not be deleted]\n`));
        stderrLog.flush(true);
      }
    }
    if (cleanup) removeMatches(payload.cleanupOnFailure);
    // The progress figures too: a heartbeat writes them, and a run shorter
    // than one, or the last moments of any run, would otherwise end without.
    // The outcome goes last, over the snapshot's own state.
    const now = Date.now();
    persist({
      finishedAt: now,
      ...snapshot(now),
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
      // No pid: the command never ran, so a file matching `cleanupOnFailure`
      // is not this run's, and may be a finished output from an earlier one.
      child.pid !== undefined,
    );
    notify(payload.notifyOnFinish, "Download Failed", `${payload.filename} — ${error.message}`);
    process.exit(1);
  });

  child.on("close", (exitCode, signal) => {
    if (settled) return;
    sample();
    // A last record with no line terminator is still a record.
    if (pattern && stdoutLine) parseProgressLine(stdoutLine);
    drainYtdlp();
    const exit = {
      ...(exitCode !== null ? { exitCode } : {}),
      ...(signal !== null ? { exitSignal: signal } : {}),
    };

    if (canceled) {
      // Silent, like curl's: the user did this.
      finish({ state: "cancelled", ...exit }, true); // us-english-ok: API state
      process.exit(0);
    }

    // `-o -`: yt-dlp sends its prints to stderr and the media to stdout, which
    // the guard drops. Whatever the exit code, nothing usable was recorded.
    if (ytdlp && protocolOnStderr) {
      const message = "yt-dlp wrote the media to stdout (`-o -`); pass a file template.";
      finish({ state: "failed", error: { code: "validation", message }, ...exit }, true);
      notify(payload.notifyOnFinish, "Download Failed", `${payload.filename} — ${message}`);
      process.exit(1);
    }

    const succeeded = !aborted && signal === null && (payload.successExitCodes ?? [0]).includes(exitCode ?? -1);
    if (!succeeded) {
      const name = basename(payload.argv[0]);
      // stderr first. A tool that reports errors as structured output (ipatool
      // with `--format json`) leaves stderr empty, and its reason is on stdout.
      // yt-dlp: its last `ERROR:` line, which warnings and retry notices often
      // follow; its stdout log holds nothing but protocol, so no fallback there.
      const reason = ytdlp ? (lastErrorLine ?? stderrLog.lastLine()) : (stderrLog.lastLine() ?? stdoutLog.lastLine());
      const message =
        (aborted?.message ??
          (signal !== null ? `${name} was stopped by ${signal}.` : `${name} exited with code ${exitCode}.`)) +
        (reason ? ` ${reason}` : "");
      finish(
        { state: "failed", error: { code: aborted?.code ?? "unknown", message }, ...exit },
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
        ...(output ? { bytesDownloaded: output.size, outputPath: output.path } : {}),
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
