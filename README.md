# @chrismessina/raycast-downloader

Downloads for Raycast extensions that survive the window closing.

## The problem

Raycast unloads a command when the user presses Escape or pops back to root search. From the [lifecycle docs](https://developers.raycast.com/information/lifecycle):

> Any async work you kick off should not be relied on to keep running.

An in-flight stream to disk is torn down mid-write, leaving a truncated file. `no-view` mode does not help — it runs until its promise resolves, and the promise *is* the thing doing the downloading.

So the transfer runs in a **detached child process** that outlives the command, reporting through a status file on disk rather than through memory.

```ts
import { startDownload, watchStatus } from "@chrismessina/raycast-downloader";

const ticket = await startDownload({
  url: signedUrl,
  outputPath: "/Users/me/Downloads/recording.mp4",
  expectedBytes: 383713905,
});

// The user can dismiss Raycast here. The download continues.

watchStatus(ticket.id, {
  onChange: (s) => console.log(s.bytesDownloaded, "/", s.totalBytes),
  onSettled: (s) => console.log(s.state),
});
```

## Quick start: toasts and console logs from one watcher

The status file is the only channel the detached runner has, and it carries everything both surfaces need. Drive the toast and the log line from the same `watchStatus` handlers rather than building a second reporting path:

```ts
import { showToast, Toast } from "@raycast/api";
import { logger } from "@chrismessina/raycast-logger"; // optional, your install
import { startDownload, watchStatus, formatProgressLine, isDownloadError } from "@chrismessina/raycast-downloader";

// Fire the indicator BEFORE the async work, so the UI is never silent.
const toast = await showToast({ style: Toast.Style.Animated, title: "Starting download…" });

try {
  const ticket = await startDownload({ url: signedUrl, outputPath, expectedBytes });

  watchStatus(ticket.id, {
    onChange: (s) => {
      toast.title = s.state === "downloading" ? "Downloading" : "Preparing…";
      toast.message = formatProgressLine(s);
      logger.debug("download", { id: s.id, state: s.state, bytes: s.bytesDownloaded });
    },
    onSettled: (s) => {
      if (s.state === "completed") {
        toast.style = Toast.Style.Success;
        toast.title = "Downloaded";
        toast.message = s.filename;
        logger.debug("download complete", { id: s.id, bytes: s.bytesDownloaded });
        return;
      }
      toast.style = Toast.Style.Failure;
      toast.title = s.state === "cancelled" ? "Cancelled" : "Download failed";
      toast.message = s.error?.message;
      logger.debug("download failed", { id: s.id, code: s.error?.code, httpStatus: s.error?.httpStatus });
    },
    // The runner died without recording an outcome — a real state, not an edge
    // case, and a toast left spinning is worse than one that says so.
    onAbandoned: (s) => {
      toast.style = Toast.Style.Failure;
      toast.title = "Download interrupted";
      logger.debug("download abandoned", { id: s.id, bytes: s.bytesDownloaded });
    },
  });
} catch (error) {
  // Everything that fails before there is anything to watch lands here: no
  // runner on disk, no curl, a spawn the OS refused outright. There is no
  // ticket and no status file in those cases, so this is the only place they
  // become visible. (A spawn that fails AFTER the OS assigned a pid is
  // reported the other way — as a terminal `runner_failed` status your watcher
  // receives — because by then you already have a ticket.)
  toast.style = Toast.Style.Failure;
  toast.title = "Could not start the download";
  if (isDownloadError(error)) {
    toast.message = error.message;
    logger.debug("launch failed", { code: error.code, retryable: error.retryable });
  }
  throw error;
}
```

Three things worth copying exactly:

**Log the typed `code`, never the URL or the raw cause.** A signed URL is a bearer credential — it travels only through pipes, never argv or a file, for that reason, and a log line is the easiest way to undo that. `error.code`, `error.httpStatus` and `retryable` say everything actionable without carrying the secret.

**Use `logger.debug` or `logger.log`, not `logger.error`.** This package takes no logger dependency — `@chrismessina/raycast-logger` is one you install yourself, and any logger works. If you use that one: as of v1.5.0 only `debug` and `log` are gated on the `verboseLogging` preference, while `error` and `warn` emit regardless, so an expected failure would print in every user's console. Check your own logger's gating before copying this.

**`onAbandoned` is not optional.** It fires when the runner died without recording an outcome, and a consumer that only handles `onSettled` leaves the toast animating forever.

The package itself logs nothing and takes no logger dependency. That is deliberate: the runner runs outside the Raycast host, where `@raycast/api` does not resolve and its stdio is discarded, so anything it printed would go nowhere. What it knows, it writes to the status file — which is what the code above reads.

## Scope of the guarantee

**Survives:** Raycast dismissal, the command being unloaded, the parent process exiting.

**Does not survive** (without user action): machine sleep, power loss, unattended network drops. For `startDownload`, a partial file is retained so an interrupted transfer resumes via HTTP Range instead of starting over. `startCommand` makes no resume claim at all: a foreign command's resume semantics are its own (see [Foreign commands](#foreign-commands-startcommand)).

**Resume is not automatic on a byte count.** A `.part` file is resumed only when the package can identify it as its own AND the server gave it something to check: the URL it came from and the `ETag`/`Last-Modified` that describe the bytes are recorded beside the file as it downloads, and the validator is sent back as `If-Range`. A partial with no record — one written by an older version, or a file that happens to occupy the path — is reset and the download restarts, and so is one whose server sent no validator at all. A re-signed URL still resumes: identity ignores the query string, which is what makes the documented "request a fresh link and continue" recovery work. `curl -C -` asserts that the bytes on disk are a correct prefix of what it is fetching, and nothing downstream can check that assertion: measured against a Range-capable server, an 8-byte wrong prefix completes with exit 0, HTTP 206, and a published file that is silently spliced.

**One exception, and it is deliberate:** a partial is discarded when it cannot be proven safe to resume from. An unfollowed 3xx leaves the redirect body in the `.part` file; that tail is rolled back, and if the rollback cannot be verified the partial is deleted rather than kept. `curl -C -` appends from the file's current size, so resuming onto unverified bytes would splice the real file after redirect HTML and publish it under the user's filename. Progress is recoverable; a corrupt file is not. If the partial cannot be deleted either, the status records the failure and consumers must not resume that path.

This is stated narrowly on purpose. Detached spawn solves parent-process-exit — the problem Raycast creates. It is not a download supervisor.

## Platforms

macOS and Windows. `curl` is used for the transfer and ships with both (Windows 10+ includes it at `System32\curl.exe`).

The supervision around the transfer differs, because the two platforms have genuinely different process models:

| | macOS / POSIX | Windows |
|---|---|---|
| Detach | `detached: true` + `unref()` | `unref()` only — `detached` there means "new console window" |
| Cancel | `process.kill(-pid)` on the process group | `taskkill /PID <pid> /T` walks the tree |
| Identity | `ps -o lstart` | PowerShell `Get-Process().StartTime`, falling back to `wmic` on older builds |
| Who records the outcome | the runner's SIGTERM handler | `killDownload`, since nothing catchable is delivered |

### When identity can't be established

Some environments can't resolve a process's start time at all. Two different questions then get two different answers, deliberately:

**"Is this download still running?"** → falls back to the runner's heartbeat. A process that hasn't written a status in 30 seconds (60 missed beats) is treated as dead. Biasing unconditionally toward "alive" would be worse than it sounds: a dead runner would never be reconciled, its partial never reaped, and a watcher would poll a stuck status forever.

**"Should I signal this pid?"** → refuses. Guessing wrong about liveness costs a mislabelled status; guessing wrong about identity kills an unrelated process tree. `killDownload` returns `false` and records a terminal status rather than signalling on an unproven pid.

`canVerifyProcessIdentity()` exposes which regime you're in.

## Two layers

**Layer A — transport** (`status`, `detach`, `curl`, `command`): detached work reported through status files. `startDownload` downloads from a URL; `startCommand` detaches a command that owns its own transport.

**Layer B — everything else** (`paths`, `errors`, `progress`, `history`): useful to any extension that puts a file on disk, however it got the bytes.

The split is deliberate. Layer B never needs Layer A to load, so a tool that only wants safe paths, error codes or history takes those without the process machinery. (`history` does reach into `status` lazily: `reconcileHistory` reads status files, and `createDownloadHistory` puts its lock in the status directory unless you pass `lockDir`.)

## Foreign commands: `startCommand`

Some tools never give you a URL. `ipatool` negotiates Apple's auth itself, picks its own filename and streams the bytes, so `startDownload` cannot carry it, and a plain `spawn` dies with the command when the user presses Escape. `startCommand` runs such a command in the same detached runner and reports it through the same status files, so `watchStatus`, `killDownload`, `reconcile`, leases and `reconcileHistory` all work on its ticket unchanged.

yt-dlp has a progress preset of its own, which changes what stdout capture keeps, how the failure reason is picked and where `outputPath` comes from: see [yt-dlp](#yt-dlp).

```ts
import { existsSync, readFileSync } from "node:fs";
import { startCommand, watchStatus } from "@chrismessina/raycast-downloader";

const prefix = `${bundleId}_${adamId}_`; // the separator keeps two different apps apart
const ticket = await startCommand({
  // One id per destination: a second download of the same app is refused while this one runs.
  id: `ipa-${adamId}`,
  argv: [ipatoolPath, "download", "-b", bundleId, "-o", dir, "--format", "json", "--non-interactive"],
  filename: `${appName}.ipa`,
  progress: { kind: "watchFiles", dir, namePrefix: prefix, suffixes: [".ipa.tmp", ".ipa"], expectedBytes },
  cleanupOnFailure: [{ dir, namePrefix: prefix, suffixes: [".ipa.tmp"] }],
  stallSeconds: 60,
});

watchStatus(ticket.id, {
  onSettled: (status) => {
    if (status.transport !== "command") return;
    // Read the path from the command's own JSON line; classify a failure from its stderr.
    // Best effort: a log that could not be written is missing, not empty.
    const stdout = existsSync(status.stdoutPath) ? readFileSync(status.stdoutPath, "utf8") : "";
    const stderr = existsSync(status.stderrPath) ? readFileSync(status.stderrPath, "utf8") : "";
  },
});
```

What it does, and deliberately does not:

- **Success is the exit code** (`successExitCodes`, default `[0]`). There is no size check and no rename: the command published its own file, and the sizes a caller can get rarely match it (Apple's `fileSizeBytes` is the *installed* size). `expectedBytes` is for display only.
- **Progress is declared, not called back**, because it is evaluated in the detached runner. `watchFiles` polls the files that match a required `namePrefix` and one of the `suffixes`. The displayed `bytesDownloaded` is the largest size among those modified since the run began, so a finished file from an earlier download of the same app does not read as progress. `lastByteAt` advances whenever any matching file, fresh or not, changes size or modification time, or a match appears or disappears, which is what keeps `stallSeconds` from killing `ipatool` while it assembles a final `.ipa` larger than the `.ipa.tmp` it downloaded. `stdoutPattern` reads a byte count from stdout lines instead (named groups `bytes` and, optionally, `total`).
- **stdout and stderr are captured** to `status.stdoutPath` and `status.stderrPath`, beside the status, mode `0600`. Each is capped at about 1 MiB. The head and the tail are kept and the middle is dropped, because the reason for a failure is usually at the end. When the runner records the failure (a non-zero exit, a stall, a timeout), `error.message` ends with the last non-empty stderr line, or the last stdout line when stderr is empty (ipatool with `--format json` reports its errors on stdout). A failure recorded by `reconcile` or `killDownload` after the runner itself died has its own message, so read `stderrPath` for the command's account. The logs are kept after the run ends and removed with the status by `clearStatus` and `pruneStatuses`, so read them before you clear it.
- **Cleanup is yours to declare and only runs on failure.** `cleanupOnFailure` files are deleted when the run fails, stalls, times out or is canceled, and only after the command has exited, so it cannot recreate them. "The command" is the process in `argv[0]`: a descendant it starts is not tracked, so point `argv` at the program that does the writing, not a wrapper around it. The files are never deleted on success, because the finished file usually shares the prefix. Nor are they when the command never started (a missing executable, or a runner that never booted): it wrote nothing, so a matching file is from an earlier download. A runner killed between starting the command and recording its pid leaves the partials behind. If the runner is killed before it can clean up, `killDownload` or `reconcile` does it. If the command outlived its runner, they stop it first (it is identified by its own pid and start time, recorded on the status), because nothing could record its outcome anyway; a descendant still holding the process group open makes them skip the cleanup rather than defer it. Delete stale partials before you start a download either way.
- **One live attempt per id.** Retry reuses the id, so `startCommand` refuses (`code: "conflict"`) while an attempt under that id is still running, including one still shutting down after a cancel, and a command whose runner was killed but which has not yet been stopped by `killDownload` or `reconcile`. Only the id is checked: two different ids whose `cleanupOnFailure` matches the same files are not kept apart, so derive the id from whatever the prefix is derived from. A retry admitted early would share the old attempt's prefix and status file, and the old attempt's cleanup and final write would land on the new one. `await killDownload(...)` before retrying.
- **`resolveOutput` is a fallback.** Prefer reading the path from stdout when the command prints it. `newestMatch` picks the newest matching file modified since the run began (to within about a second), so a file an earlier run left behind is not reported unless it was written in that last second. When nothing matches, the status still completes, with `outputPath` unset.
- **No resume.** `ipatool` resumes from its own `.ipa.tmp`, and a corrupt one fails with "negative offset", which is why a consumer deletes stale partials before starting.
- **`maxSeconds`** is a wall-clock ceiling, off by default. Machine sleep counts against it, so prefer `stallSeconds`, which also defaults off and requires `progress`. Its clock restarts when the machine wakes (the runner notices a heartbeat that arrives seconds late), so a closed lid is not a stall. A command that is still silent `stallSeconds` after waking is.

The status is a `CommandStatus` (`schema: 2`, `transport: "command"`): no `partPath`, and an `outputPath` only when `resolveOutput` found one. Narrow on `transport` before reading paths.

## Queues: `startCommandQueue`

`startCommandQueue` starts a list of commands as individual background downloads, at most `concurrency` at a time, from one detached queue process. Each item is an ordinary `startCommand` download: its own status, runner and cancel, so `watchStatus`, `killDownload` and `reconcile` work on its ticket unchanged.

```ts
import { startCommandQueue, watchStatus, ytdlpProgressArgs } from "@chrismessina/raycast-downloader";

const ytdlp = "/opt/homebrew/bin/yt-dlp"; // wherever yt-dlp lives on your machine
const { started, conflicts } = await startCommandQueue({
  concurrency: 2,
  items: [
    { id: "episode-1", argv: [ytdlp, ...ytdlpProgressArgs(), "https://example.com/watch/1"], progress: { kind: "ytdlp" } },
    { id: "episode-2", argv: [ytdlp, ...ytdlpProgressArgs(), "https://example.com/watch/2"], progress: { kind: "ytdlp" } },
    { id: "episode-3", argv: [ytdlp, ...ytdlpProgressArgs(), "https://example.com/watch/3"], progress: { kind: "ytdlp" } },
  ],
  notifyOnFinish: { title: "Episodes", enabled: true }, // optional: one summary when the queue exits, unless nothing completed or failed
});
for (const id of started) watchStatus(id, { onSettled: () => {} });
```

```ts
startCommandQueue(options: {
  items: (StartCommandOptions & { id: string })[]; // started in this order
  concurrency: number;                             // integer, at least 1
  notifyOnFinish?: NotifyOption;
  statusDir?: string;
}): Promise<{ started: string[]; conflicts: string[] }>
```

- **The caller may exit.** Payloads (argv, env) travel on the queue's stdin and live in its memory; nothing new about how to run an item is written to disk. The queue exits when nothing is waiting or running.
- **The limit is per batch.** Two queues started together can run twice the concurrency; the package does not coordinate across queues.
- **A waiting item** has the status of a placeholder: `state: "starting"` and `queued: true`, with the queue's process in `pid`. Show it as "Queued". The queue sets `claimed: true` on it as it begins launching, and the runner's first status replaces the placeholder with neither field.
- **Conflicts.** An id that already has a live attempt (say, a single download the user started by hand) is returned in `conflicts`, not queued, and the running one is untouched. If every item conflicts, nothing runs.
- **Validation.** It rejects with `code: "validation"`, before spawning anything, for an empty list, a `concurrency` that is not an integer of at least 1, a duplicate or unsafe id, or an item `startCommand` would reject. An item's own `notifyOnFinish` and `statusDir` are ignored: use the queue's.
- **Cancel one item.** `killDownload` on a waiting item cancels only that item (state `cancelled`) and never signals the queue; it returns `true`. If the queue has already begun launching the item, it waits for the runner's first status and stops the item as an ordinary download. Like any `killDownload`, it returns `false` when there is no status, when `ticket.pid` names a different attempt, when the process is already gone (the status is settled instead) or its identity cannot be proven (the status is settled to `cancelled` without a signal), when a claimed item's runner has not written its own status within 5 seconds (or its status disappears or is replaced by another attempt's), when the item was already settled while its queue is still running, and when no signal could be delivered.
- **If the queue process dies,** its waiting items reconcile to `failed` with code `interrupted`; items already running finish on their own.
- **If an item cannot start** (a missing executable, say), that item fails, the next one starts and the queue still exits.

## yt-dlp

yt-dlp's output says far more than a file size can: which stream it is on, which playlist item, when it starts merging, which file it finished. `progress: { kind: "ytdlp" }` reads that. You put `ytdlpProgressArgs()` into `argv`, those arguments make yt-dlp print a few records the package owns, and the runner turns them into status fields. Everything in [Foreign commands](#foreign-commands-startcommand) still holds unless this section says otherwise.

```ts
import { formatProgressLine, startCommand, watchStatus, ytdlpProgressArgs } from "@chrismessina/raycast-downloader";

const ticket = await startCommand({
  id: `ytdlp-${videoId}`,
  // Your options, then the preset, then the URLs. Nothing but URLs may follow the preset.
  argv: [ytdlpPath, "-P", downloadsDir, "-o", "%(title)s [%(id)s].%(ext)s", ...ytdlpProgressArgs(), url],
  filename: title,
  progress: { kind: "ytdlp", cleanupIntermediates: true },
  stallSeconds: 120, // leave unset for clips (--download-sections), see below
});

watchStatus(ticket.id, {
  // "2 of 5 · 41% · 12.3 MB / 30.0 MB · 2.1 MB/s · 9s", or "2 of 5 · Finalizing…"
  onChange: (s) => {
    toast.message = formatProgressLine(s);
  },
  onSettled: (s) => {
    if (s.transport !== "command") return;
    // Every file yt-dlp put in place, in order. Read it before clearStatus.
    const files = s.outputPaths ?? [];
  },
});
```

**What the status carries.** The item fields (`itemIndex`, `itemCount`, `itemsSkipped`, `outputPaths`) are optional and written only by this kind. The byte, speed and ETA fields every status has mean the following here:

- `bytesDownloaded` and `totalBytes` describe the current item, summed across its streams. A merged video downloads video and audio as two streams; the figures add them instead of starting over at the second. `totalBytes` is the larger of yt-dlp's approximate size for the item and the sum of its streams' reported totals, and is unset when neither is known (`formatProgressLine` then shows bytes without a percentage). Both start over at each playlist item. A stream yt-dlp restarts overwrites its own count, so the figure can go down.
- `speedBytesPerSec` is the current stream's speed as yt-dlp reports it; yt-dlp has no aggregate. `etaSeconds` is the item's remaining bytes divided by that speed, rounded up, and not yt-dlp's per-stream ETA, which would jump at each stream boundary. Both are unset while finalizing and on the terminal status the runner writes. A status that `killDownload` or `reconcile` settles keeps the last heartbeat's values.
- `itemIndex` (1-based) and `itemCount`, when yt-dlp reports a playlist position. `formatProgressLine` prefixes `"2 of 5 · "` only when `itemCount` is above 1.
- `itemsSkipped` counts items that reached post-processing without downloading anything, which is what an item already on disk looks like. That includes one whose later post-processing then fails (under `--ignore-errors`). An item merged into a new file from separate streams left on disk is not counted, although nothing was downloaded. A video requested in several formats or time ranges is one item, counted only when all of them were on disk; under `--ignore-errors`, a format that fails before its download starts (its folder cannot be created, say) is not seen, so the video can still be counted, though the run ends `failed`. An item whose download failed is not counted, and neither is an entry `--download-archive` skips, for which the preset gets no record.
- `outputPaths` and `outputPath`, `state: "finalizing"` and `stallClockAt`: below.

**Final paths: `outputPaths`.** Each time yt-dlp moves a finished file into place, the path it printed is appended to `outputPaths`, and `outputPath` is the last one. That is one path per playlist item, or per format or time range when one video is downloaded as several. An item already on disk records its path too (yt-dlp still runs its file move for it); an item whose download failed records none. `resolveOutput` is not used, and passing it with this kind is a `validation` error. The fields are written live and kept on a failed or canceled status, so a playlist that fails at item 4 still names items 1 to 3. A path proves nothing about success, which is still the exit code. **Read `outputPaths` before `clearStatus` or `pruneStatuses`**: a history record (`reconcileHistory`) keeps only `outputPath`, the last path.

**`finalizing` pauses the stall clock.** The status reads `finalizing` from yt-dlp's post-processing stage to its file move: the merge of a video's streams, fixups, `--extract-audio`, `--embed-*`, `--recode-video`, and the move into place. Nothing in that span downloads, and a merge can run silent for minutes, so the stall clock is paused there: `stallSeconds` does not abort it, and `isStalled` returns `false` for it. `stallClockAt` on the status is when the clock last restarted: the latest of the last activity, the last wake from machine sleep and the end of the last finalizing span, or the moment of the write itself while finalizing. **`maxSeconds` is not paused.** It stays wall-clock, so a merge, post-processor or file move that hangs is caught only by `maxSeconds`.

The pause covers one download's post-processing, from yt-dlp's `post_process` stage to its file move, and nothing else. A stderr `ERROR:` line, the next download, the video's end or the exit cuts it short. So these run under the ordinary stall clock, and `stallSeconds` can abort them as `stalled`:

- **Work after the file move or after the video:** `--exec after_move:…`, `--use-postprocessor …:when=after_move` (or `after_video`, `playlist`), and `--exec after_video:…` or `--exec playlist:…` from a yt-dlp config file or in a spelling the convenience check below does not reject. Pair it with a generous `stallSeconds`, or none.
- **Everything before post-processing:** extraction, pre-download processors, subtitle and thumbnail downloads, and the streams themselves, which report progress as they go.
- **Clips (`--download-sections`).** yt-dlp hands a clip to ffmpeg and reports a single "finished" record when it is done, with no progress before it (witnessed on yt-dlp 2026.12.12). The clip is silent from its start, so with `stallSeconds` set it is aborted as `stalled` once it outlasts it. Leave `stallSeconds` unset for clips.
- **The conservative miss.** After any `ERROR:` line in a download, that download's post-processing is not paused, even when yt-dlp carries on: an ignored `before_dl` processor failure under `--ignore-errors`, say, or an `ERROR:` line that reaches the runner late, since stdout and stderr are separate pipes read independently. A slow merge after it can be aborted as `stalled`. The next download pauses normally, unless the late `ERROR:` line arrives after that download's start.
- **Swallowed preset tokens.** An option that takes a value, written just before the preset, takes the preset's first token as that value (`-f` followed by the preset reads `--no-quiet` as a format), and yt-dlp runs without it. What the status shows degrades with the tokens lost: progress can stop or never start, so the status stays `downloading` with stale or zero bytes and no item fields, fails as `stalled` if `stallSeconds` is set, or completes with incomplete fields; without `--no-quiet`, `cleanupIntermediates` has no targets to delete. It never leaks.

**What an abort leaves behind.** This release keeps 0.3.0's process model: a `stalled` or `timeout` abort signals yt-dlp itself, not the processes it started.

- **ffmpeg post-processors can outlive the abort** (witnessed: still running, reparented to PID 1, after yt-dlp exited). The runner records the outcome once yt-dlp's pipes close, so `cleanupOnFailure` and `cleanupIntermediates` can run while that ffmpeg is still writing, and it can recreate a file they just deleted. That takes a `maxSeconds` abort during post-processing, or a `stalled` abort in one of the unpaused cases above.
- **External downloaders and `--exec` commands hold the status non-terminal.** `--downloader ffmpeg` or `aria2c` (or yt-dlp's own choice for some HLS and live formats) and `--exec` commands inherit yt-dlp's stdout. A survivor keeps the pipe open, so the status stays non-terminal, and cleanup waits, until it exits. The runner's SIGKILL follow-up checks yt-dlp, which is already gone, so it does not end the survivor.
- **Windows, `yt-dlp.exe`.** The one-file build is a launcher that runs the real yt-dlp as its child. An abort signals the launcher only; the child keeps the pipes, so the status stays non-terminal until it exits, as above. Not witnessed: this was read from the launcher's design, with no Windows machine to hand.
- **A runner killed alone** leaves the helpers to you. `killDownload` or `reconcile` stops the yt-dlp process by its pid and start time, not what it started.
- **A user cancel on POSIX is not affected.** `killDownload` signals the runner's process group, which holds yt-dlp and everything it starts. On Windows it walks the tree (`taskkill /T`).

**The stdout guard.** For this kind, stdout never reaches `stdoutPath` as it arrives. The runner splits it into lines and keeps only the preset's item records (not its progress lines): an item's start, its post-processing, its final path and its end. yt-dlp's progress records are parsed and not kept: one per line, they would fill the 1 MiB cap. Every other line is dropped: `-j` JSON, a `--print` from argv or a config file, media written to stdout, and yt-dlp's own human output, which the preset turns on with `--no-quiet` because cleanup needs its `Destination` lines. A line longer than 64 KiB is dropped whole, and no part of it can pass for a record. At the end, the log gets one line, `[N bytes of other stdout not kept]`. Under `--no-quiet` it appears on every real run, so it is no alarm; it says the log is filtered. **This is the leak defense:** no media bytes, info JSON or signed URLs reach `stdoutPath` on disk, whatever spelling, config file or yt-dlp version put them on stdout. The records' format is internal; read the status fields, not the log.

stderr is not filtered. It is captured whole, as for any command, so a URL yt-dlp echoes in an error or under `-v` reaches `stderrPath` and can reach `error.message`. Files yt-dlp writes itself (`--write-info-json`, `--print-to-file`) are your choice and outside the guard.

**Why the preset prints named fields.** Each record names the fields it prints and never prints a whole info dict. Printing `requested_formats` whole was witnessed to print every format's full info, signed media URLs included, and that line would have landed in `stdoutPath`. A template of your own that deliberately puts a URL behind a record's prefix is you spoofing yourself, and the guard does not stop it.

**The convenience check.** Before spawning anything, `startCommand` throws a `validation` error naming the token when:

- `argv` does not contain `ytdlpProgressArgs()` as one contiguous run, or a token after it starts with `-` (the URLs come last);
- outside that run, `argv` contains, spelled exactly, `--no-progress`, `--progress-template`, `--print`, `-O`, `--print-to-file`, `-j`, `--dump-json`, `-J`, `--dump-single-json`, `--print-json`, `-g`, `--get-url`, `-o -`, `-o-`, `--output -`, `--output=-`, `--concat-playlist` (the preset sets `--concat-playlist never`), or an `--exec` whose value starts `after_video:` or `playlist:` in any letter case, as `--exec V` or `--exec=V`;
- `resolveOutput` is set (the preset owns the output path), or `cleanupIntermediates` is not a boolean.

It gives an early, clear error for the common mistakes and is not a guarantee: it matches exact spellings only. An abbreviation (`--no-prog`), a short-option cluster (`-qjo x`), or the same option in a yt-dlp config file passes it, and the stdout guard is what holds then. An option written just before the preset can still swallow a preset token (above): that loses progress, never leaks. The preset does not add `--ignore-config`, so your config file (cookies, proxies) keeps working.

**`-o -` fails the run.** With `-o -` (in a spelling the check misses, or from a config file when argv has no `-o`), yt-dlp writes the media to stdout and its prints, the preset's records included, to stderr (witnessed on 2026.12.12). The guard drops the media. A stderr line that begins like one of the preset's records fails the run with `code: "validation"` and the message "yt-dlp wrote the media to stdout (`-o -`); pass a file template.", whatever yt-dlp's exit code. Because stderr is not filtered, yt-dlp's human output, and any URL an extractor prints, is in `stderrPath` for that run.

**The failure reason.** On a failed run, `error.message` ends with yt-dlp's last `ERROR:` line on stderr (its first 4 KiB, color codes removed), not stderr's last line: yt-dlp often follows an error with a warning or a retry notice. With no `ERROR:` line, it falls back to stderr's last line. It never falls back to stdout, which holds nothing but the preset's records. A multi-line error keeps only its `ERROR:` line; the rest is in `stderrPath`.

**Partial downloads: `cleanupIntermediates`.** `cleanupOnFailure` takes a name prefix, and a yt-dlp caller cannot know one: the filename starts with the video's title. `progress: { kind: "ytdlp", cleanupIntermediates: true }` deletes yt-dlp's partial downloads instead. It is off by default, because it deletes files you never named, and a resumable `.part` is worth keeping unless you ask otherwise.

- **When:** exactly when the runner runs `cleanupOnFailure`. After yt-dlp has exited, on a failed run (`stalled` and `timeout` included) or a canceled one, never on success, and before the terminal status is written. When both are set, partials go first.
- **Which items:** every item that started and never printed its final path. A finished item's files are never touched, even when the run fails later.
- **Which files:** for each download target `D` yt-dlp announced for such an item (its `[download] Destination:` lines, resolved against the `cwd` you pass): `D.part`, `D.ytdl`, and the files in `D`'s directory named `D.part-Frag<N>` or `D.part-Frag<N>.part`, for any number `N`. A killed HLS download was witnessed leaving exactly `D.part`, `D.ytdl` and `D.part-Frag95.part`. Each is deleted only if it is a regular file. Deletions that fail are counted into one line on `stderrPath`; no path is written anywhere.
- **What stays:** `D` itself, which is a complete stream (`Title.f137.mp4`) when the failure came after that stream finished, and which `--keep-video` asks yt-dlp to keep; any `.temp.` file a post-processor left; any post-processor output; every file of a finished item; and anything that is not a regular file, such as a symlink or a directory.
- **It also deletes a `.part` resumed from an earlier attempt.** That is what the option asks for: the retry starts over.
- **A dead runner leaves the partials.** The list of targets lives only in the runner's memory, so when `killDownload` or `reconcile` finishes a run whose runner died, they are not deleted, as in 0.3.0.
- A forged `Destination` line (your own `--print` made to look like one, or a title with an embedded newline printed by `--parse-metadata`) can name only a file of this `.part` family.

## Design notes

Each of these exists because the obvious implementation is wrong in a way that only shows up in production.

**Process identity is `(pid, startTime)`, never a bare pid.** macOS `kern.maxproc` is 16000, so pids get recycled. A liveness check of `kill(pid, 0)` alone answers "does *some* process have this pid" — and cancelling on that basis can `kill(-pid)` an unrelated process group.

**Credentials never touch argv or disk.** `ps` is world-readable: a URL passed as a curl argument is visible to any process on the machine. A file is no better if the process that should delete it is killed first. So the URL and your `headers` travel only through pipes: `startDownload` hands them to the runner on its stdin, and the runner hands curl its config the same way (`curl -K -`). Signed URLs and `Authorization` headers are bearer credentials, so this is a requirement rather than a preference.

**Timeouts are throughput-based, not wall-clock.** `--max-time` counts machine sleep against the budget, so a laptop closed for ten minutes guarantees a spurious failure on a healthy transfer. `--speed-limit`/`--speed-time` measure actual throughput and are sleep-tolerant.

**`.part` file plus atomic rename.** Cancelling a naive download leaves a truncated file that looks exactly like a successful one. Bytes land in `<outputPath>.part` and are renamed only after the size is verified.

**Status writes are atomic and polled, not watched.** `writeFileSync(tmp)` + `renameSync` means a reader never sees half-written JSON — but the rename replaces the inode, so an `fs.watch` bound to the original file silently stops firing. Hence polling.

**Liveness and throughput are separate signals.** `heartbeatAt` advances while the process lives; `lastByteAt` advances only when bytes move. Conflated, a hung-but-alive transfer reads as healthy forever.

**`finalizing` is a real state.** The runner writes `finalizing` → renames → writes `completed`. A crash between the rename and the completion write leaves a correct file on disk; reconciliation recognizes that rather than reporting a failure and prompting a needless re-download of hundreds of megabytes.

**curl's default meter, not `--progress-bar`.** The progress-bar mode emits only a percentage. The default meter carries real bytes, total, speed and ETA — verified against captured output, not assumed.

## Known limitations

Stated plainly so a consumer doesn't discover them the hard way.

**Leases are per-instance, not distributed.** `acquireLease` serializes adoption well enough for two windows of the same extension, but it is a read-then-write on a file, not a true compare-and-swap. Two processes racing within the same millisecond can both believe they won. The realistic case — a user opening a second window seconds later — is covered.

**Reusing an `id` while its download is still running starts a competing writer.** Despite "reuse it to resume", there is no active-status check. Reuse an id only after the previous transfer reached a terminal state.

**Schema evolution has no in-flight migration.** Readers reject a status whose `schema` they don't recognize. If a future version bumps it while a download from the old version is mid-flight, that transfer becomes invisible to watch/cancel/prune — it still completes, but nothing tracks it.

**Bundling.** `startDownload` resolves `runner.js` from `__dirname`. If a consumer inlines `detach.js` into a single bundle without copying `dist/runner.js` alongside, it throws "runner not found" — loudly, not silently. Keep the package external, or copy the runner into the bundle directory.

**`npm test` runs against the built `dist`** — the script builds first, so it is never stale, but invoking `node --test` directly is. The integration suite hits the real network; set `SKIP_INTEGRATION=1` to skip it.

## API

```
paths     expandHome · isContained · resolveDirectory · uniquePath · sanitizeFilename
errors    DownloadError · DownloadErrorCode · classifyHttpStatus · isDownloadError
progress  formatBytes · formatSpeed · formatEta · formatProgressLine · createThrottle
history   createDownloadHistory
status    writeStatus · readStatus · listStatuses · watchStatus · pruneStatuses · clearStatus
          isAlive · isStalled · isTerminal · isCommandStatus · commandLogPaths
          acquireLease · releaseLease
detach    startDownload · killDownload · reconcile · runnerPath
command   startCommand · ytdlpProgressArgs
queue     startCommandQueue
curl      buildCurlConfig · parseCurlMeter · parseWriteOut · classifyCurlFailure
```

Import from the root or from a subpath (`@chrismessina/raycast-downloader/paths`).

## Notes for consumers

**`Range` and `If-Range` are not yours to set.** Passing either in `headers` throws `DownloadError` with `code: "validation"`. The downloader generates both, caller headers are appended after the generated ones, and a duplicate is what a server or proxy may act on — which turns the resume guard off silently.

**One destination, one live download.** `startDownload` claims the destination before it spawns anything, and a second attempt against a path a live attempt already holds is refused with `code: "conflict"` rather than queued or silently renamed. Two downloads sharing an `outputPath` append to each other's bytes — exit 0, HTTP 206, published. If you need a free name instead of a refusal, `uniquePath` allocates one:

```ts
import { uniquePath } from "@chrismessina/raycast-downloader/paths";

const outputPath = uniquePath(downloadsDir, filename, { reserve: true });
```

A claim whose owner is provably dead is stolen, so a runner killed mid-transfer does not wedge the filename.

**Three sidecar files may exist next to a `.part` while a download is live** — `.state`, `.claim` and `.headers`. They hold the provenance that makes a resume safe, the live-attempt claim, and curl's dump of the *response* headers (never your request headers). Before 0.2.1 a fourth, `.curlrc`, held curl's config briefly at startup. Atomic writes of `.state` and `.claim` also create short-lived `<name>.<pid>….tmp` neighbors; a filter should match the prefix, not an exact list. The runner removes them when the download finishes, best effort — a denied unlink or a killed runner can leave one behind. If you enumerate the destination directory to show the user what is in flight, filter them out, stale ones included.

**Check `partialUnsafe` before you resume.** A failed download normally leaves its `.part` file in place precisely so a retry can resume from it. `partialUnsafe: true` on the status is the exception: the runner put something in that file that does not belong to the download and could not take it back out. **The package enforces this itself** — the same fact is recorded beside the file, and a later attempt resets the partial or fails rather than resuming onto it — so the flag is there for what you show the user, not for a rule you have to implement. The flag is absent on every ordinary status — including failures whose partial is perfectly resumable — and absence means "nothing was recorded", not "verified safe": a runner older than 0.1.3 cannot set it. Do not read `bytesDownloaded: 0` as the same signal; an empty response and a failed setup report zero too.

**Not every 2xx is a file, and one 4xx is.** curl exits 0 on each of these, so the runner decides by status:

- On a fresh (not resumed) request, **202, 204, 205** carry no file, and a **206** carries only a fragment. Each fails and its body is discarded. After a clean curl exit the code is `pending` (retryable) for a 202, `integrity` for the 206, and `http_client` for the rest; a transfer that also broke mid-body reports its transport failure instead.
- A resumed request answered **202** fails with `pending` and keeps the partial as it was before the request, so the retry resumes. A 202 says the file is not ready yet, not that the bytes on disk are wrong.
- A resumed request answered with any other **whole body** (a 2xx other than 202 and 206) fails as not resumable, and the partial is cleared so the retry starts over. curl keeps the old bytes in that case — exiting 0 and calling it "already downloaded" when the body is exactly the partial's length — and when `If-Range` produced the 200, those bytes are the old version of the file.
- A **416** to a resume whose `Content-Range: bytes */N` equals the bytes on disk means the partial is already the whole file. It then goes through the same checks as any finished transfer — a strict `expectedBytes` that disagrees still fails — before it is published. Any other 416 to a resume clears the partial.

A failed or cancelled attempt leaves a `.part` only when it holds bytes the file's own response wrote — unless removing the others was denied, in which case the status carries `partialUnsafe` (above). Its `.state` is removed with the `.part`; that removal is best effort.

**A 3xx is never a successful download — including with redirects on.** With redirects on (the default) curl follows the hops and reports the final 2xx, so the usual redirect is invisible to you; but `--location` only follows a response carrying a usable `Location`, so a **304** (you sent a conditional header) or a **300** ends the transfer as itself. Those now fail with `http_client` rather than publishing an empty or stale file. With `followRedirects: false`, curl writes the redirect *body* to the `.part` file and exits 0 — that stub is discarded and the download fails with "The server redirected (HTTP 302) but redirects are disabled." Expose the preference if your users need it; don't expect a 302 to still produce a file.

**Never put a signed URL in `meta`.** It is persisted to the status file. Store an identifier you can re-resolve from instead.

**`startCommand`'s `argv` is world-readable.** The package keeps its own secrets out of argv, but it cannot redesign someone else's command line: everything in `argv` is visible to every process on the machine through `ps`. Pass a credential through `env`, which reaches the runner over a pipe like the rest of its payload, or through a `0600` file the command reads. Whatever the command itself prints is another matter: stdout and stderr are captured verbatim to the `0600` logs, and on failure the last stderr line (or the last stdout line, when stderr is empty) goes into `error.message`, so a command that echoes its token puts it on disk. With the [yt-dlp](#yt-dlp) preset, stdout keeps only the preset's item records (not its progress lines), but stderr is still captured whole, and `error.message` takes yt-dlp's last `ERROR:` line.

**Narrow a status on `transport` before reading its paths.** `DownloadStatus` is `CurlStatus | CommandStatus`. A `CommandStatus` has no `partPath`, and an `outputPath` only when one was resolved (or, with the [yt-dlp](#yt-dlp) preset, once yt-dlp printed a final path, alongside `outputPaths`; that preset also writes `itemIndex` and `itemCount` from an item's start, and `itemsSkipped` from the first heartbeat); code written against 0.2.x that reads `status.outputPath` as a `string` no longer compiles, and the fix is a `status.transport === "command"` check. An extension that never calls `startCommand` never has a command status in its status directory.

**Validating `outputPath` is yours.** Layer A writes to the path you hand it, and does not check that the path lands where you meant. That is deliberate — the user picks the download location, and a library that overrode it would be wrong more often than right — but it means a path you derived from anything untrusted is your problem, not the library's. A `Content-Disposition` filename, an API-supplied name, or a title pulled from a page can all contain `../` or a path separator, and a symlink in the destination directory can redirect the final rename after your own check passed.

`paths` exports the two pieces for this, and the only reason they are not applied for you is that doing so would constrain legitimate destinations:

```ts
import { isContained, sanitizeFilename } from "@chrismessina/raycast-downloader/paths";

const filename = sanitizeFilename(remoteName);        // strips separators and traversal runs
const outputPath = join(downloadsDir, filename);
// Note the order: candidate first, root second.
if (!isContained(outputPath, downloadsDir)) throw new Error("refusing to write outside the download directory");
```

`isContained` is component-aware and resolves existing symlink ancestors, so it is doing more than a `startsWith` on the two strings.

**Retry policy is yours.** Consumers differ too much to share one: `DownloadError.retryable` gives you the signal, the loop stays in your code.

**`uniquePath` numbering starts where you say.** Existing extensions differ (`(1)` vs `(2)`); `startAt` preserves that, because unifying it silently renames files users already have.

## Development

```bash
npm run build      # tsc
npm test           # node --test, includes live network integration tests
SKIP_INTEGRATION=1 npm test   # unit tests only
```

Zero runtime dependencies. `@raycast/api` is a peer, and is loaded lazily so the runner and the tests work outside a Raycast host.

## License

MIT
