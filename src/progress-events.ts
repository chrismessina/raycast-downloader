// Reducer for the yt-dlp progress protocol. Internal: not exported from index.ts.
// Pure and deterministic: no clocks, no I/O, no imports. It is the only owner of
// displayed progress state; the parser (ytdlp.ts) emits events and the command
// runner feeds them here.

export type ProgressEvent =
  | { type: "item-start"; index?: number; count?: number; approxTotal?: number }
  | { type: "bytes"; stream: string; downloaded: number; total?: number; speed?: number }
  | { type: "stream-finished"; stream: string; downloaded: number; total?: number }
  | { type: "post-start" }
  | { type: "item-output"; path: string }
  | { type: "item-end"; skipped: boolean }
  | { type: "error-line" };

interface SeenStream {
  downloaded: number;
  total?: number;
}

export interface ProgressState {
  /** Each stream's latest absolute counts, keyed by stream id; cleared by `item-start`. */
  readonly seen: Readonly<Record<string, SeenStream>>;
  readonly approxTotal?: number;
  readonly speed?: number;
  readonly itemIndex?: number;
  readonly itemCount?: number;
  readonly finalizing: boolean;
  /** Set by `error-line`; stops `post-start` from finalizing until the next `item-start`. */
  readonly blocked: boolean;
  readonly outputPaths: readonly string[];
  readonly itemsSkipped: number;
}

export interface ProgressSnapshot {
  bytesDownloaded: number;
  totalBytes: number | undefined;
  speedBytesPerSec: number | undefined;
  /** Whole seconds, rounded up. */
  etaSeconds: number | undefined;
  itemIndex: number | undefined;
  itemCount: number | undefined;
  finalizing: boolean;
  outputPaths: string[];
  itemsSkipped: number;
}

export function initialProgressState(): ProgressState {
  return { seen: {}, finalizing: false, blocked: false, outputPaths: [], itemsSkipped: 0 };
}

const finite = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);

export function reduceProgress(state: ProgressState, event: ProgressEvent): ProgressState {
  switch (event.type) {
    case "item-start":
      return {
        ...state,
        seen: {},
        approxTotal: finite(event.approxTotal) ? event.approxTotal : undefined,
        speed: undefined,
        itemIndex: event.index,
        itemCount: event.count,
        finalizing: false,
        blocked: false,
      };
    case "bytes":
      return {
        ...state,
        seen: { ...state.seen, [event.stream]: { downloaded: event.downloaded, total: event.total } },
        speed: finite(event.speed) ? event.speed : undefined,
      };
    case "stream-finished":
      return { ...state, seen: { ...state.seen, [event.stream]: { downloaded: event.downloaded, total: event.total } } };
    case "post-start":
      return state.blocked ? state : { ...state, finalizing: true, speed: undefined };
    case "item-output":
      return { ...state, outputPaths: [...state.outputPaths, event.path], finalizing: false };
    case "error-line":
      return { ...state, finalizing: false, blocked: true };
    case "item-end":
      return { ...state, itemsSkipped: state.itemsSkipped + (event.skipped ? 1 : 0), finalizing: false };
  }
}

export function progressSnapshot(state: ProgressState): ProgressSnapshot {
  let bytesDownloaded = 0;
  let seenTotal = 0;
  for (const s of Object.values(state.seen)) {
    bytesDownloaded += s.downloaded;
    if (finite(s.total)) seenTotal += s.total;
  }
  const total = Math.max(state.approxTotal ?? 0, seenTotal);
  const totalBytes = total > 0 ? total : undefined;
  const speedBytesPerSec = state.finalizing ? undefined : state.speed;
  const etaSeconds =
    totalBytes !== undefined && speedBytesPerSec !== undefined && speedBytesPerSec > 0
      ? Math.max(0, Math.ceil((totalBytes - bytesDownloaded) / speedBytesPerSec))
      : undefined;
  return {
    bytesDownloaded,
    totalBytes,
    speedBytesPerSec,
    etaSeconds,
    itemIndex: state.itemIndex,
    itemCount: state.itemCount,
    finalizing: state.finalizing,
    outputPaths: [...state.outputPaths],
    itemsSkipped: state.itemsSkipped,
  };
}
