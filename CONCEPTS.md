# CONCEPTS

Words that mean something specific in this project. Each entry stands on its own — no code, no
history, no prior context required.

## Runner

The separate operating-system process that actually performs a transfer. It is deliberately
detached from whatever started it, so it keeps running after its parent exits.

This exists because the host application unloads a command's process as soon as the user dismisses
the window. Work owned by that process dies with it, mid-write. Handing the transfer to a process
the host does not own is the only way for it to survive dismissal.

A runner cannot use anything from the host environment, because it runs outside it. It reports
progress by writing a [status file](#status-file) rather than by returning values or calling back,
since there is nothing left in memory to report to.

## Status file

The on-disk record of one transfer's state — how far it has got, whether it is still going, and
how it ended.

It is the project's only channel between processes. Every command is a separate process with no
shared memory, so a status file is how a window opened a minute from now learns about a transfer
started by a window that has since closed.

Writes are atomic: the content is written elsewhere and moved into place, so a reader never sees a
half-written record. That same property rules out watching the file for changes — the move
replaces the file a watcher was attached to — so readers poll instead.

## Layer A and Layer B

The two halves of the public interface, kept deliberately independent.

**Layer A** is the transport: it supervises the [runner](#runner) and tracks progress, either
fetching from a URL itself or running a [foreign command](#foreign-command). **Layer B** is
everything useful to any caller that puts a file on disk regardless of how it got the bytes —
choosing a safe filename, classifying errors, formatting progress, recording history.

The split is load-bearing rather than tidy. A caller that only wants Layer B must be able to take it
without the process machinery, so Layer B must never need Layer A to load. (History reaches the
status directory lazily, for reconciliation and its default lock location.)

## Foreign command

A program the package runs in the [runner](#runner) but does not understand: it owns its own
network, its own filenames and its own output format. The package cannot see its bytes, so the only
success signal is its exit code; it cannot know its filenames, so the caller declares a name prefix
and suffixes, and progress and cleanup select files by that pair; and it cannot parse its output, so
it captures stdout and stderr to files the caller reads afterward.

A foreign command's [status file](#status-file) has its own shape. It carries no partial file,
because the package never writes one, and an output path only when one was found after the command
succeeded. The yt-dlp preset is the exception: it writes each item's final path as yt-dlp reports
it, while the command is still running, and keeps those paths when the command then fails, so a
path there does not prove the run succeeded. Code that reads a status checks which kind it is
before reading its paths.

An item waiting in a command queue has a placeholder status instead: `queued` is set, and its
process identity is the queue's, not a runner's. The queue sets `claimed` on it once it begins
launching the item. The runner's first status replaces the placeholder and carries neither field.

## Adapter

The part of the package that understands one particular [foreign command](#foreign-command) well
enough to report its progress from what it prints, instead of from file sizes.

An adapter has two halves that must agree: the arguments the caller adds to the command so that it
prints a small set of records in a format the package owns, and the parser that reads those
records back in the [runner](#runner). The format belongs to the adapter, not to the caller: the
caller is given the arguments, never the line shapes, so the two halves can change together.

Owning the format is also what makes the captured standard output safe to keep. Only the adapter's
own records are written to disk; every other line the command prints there is counted and dropped,
because a command run with arbitrary options can print media, metadata or signed links. Its error
output is kept whole, as for any foreign command. Success is
still the command's exit code: an adapter improves what is shown, not what is proven.

## Progress event

One fact an [adapter](#adapter)'s parser read from a command's output: an item started, a stream
reached a byte count, a stream finished, post-processing began, a final file was put in place, an
item ended, or an error line appeared.

While the command runs, events are the only way its displayed progress changes. A single reducer applies them, in order, to
the state the status reports, so no other code decides what the user sees. The counts an event
carries are absolute, not increments: a stream that reports the same count twice changes no count,
and a stream that restarts overwrites its own count, so a repeated or retried line cannot
double-count bytes.

## Stall clock

The time from which "no progress for too long" is measured, for a transfer whose caller set a
stall limit.

It is not the same as the time bytes last moved, and the difference is the point. In the runner
that runs a foreign command, the clock restarts on progress that runner recognizes: a watched
file's size or mtime changing; a count parsed from stdout changing; and for the yt-dlp preset, a
stream's reported count changing, an item starting, a stream finishing, post-processing starting,
a final path or an item ending. yt-dlp's human-readable lines and its stderr do not count. That
runner also restarts the clock when the machine wakes from sleep, since time asleep is not a stall,
and when a quiet phase that was expected to be quiet ends. During such a phase (merging and
post-processing, where nothing downloads) the clock is paused entirely. A wall-clock limit, where
one is set, is not paused by any of this, so work that hangs inside a paused phase is caught only
by that limit.

A curl download (`startDownload`) has none of that. Its stall limit is curl's own throughput
watchdog (`--speed-limit`/`--speed-time`), which aborts a transfer that stays below a byte rate.
Its status writes no `stallClockAt`, so `isStalled` reads `lastByteAt`, which advances only when
the byte count grows and never restarts on wake: asked of a curl status, it counts time asleep as
a stall. Only its
`finalizing` (verify and rename) is exempt.

The runner that runs a foreign command records when its clock last restarted on the
[status file](#status-file), so that a reader asking "is this stalled?" reaches the same answer as
the runner, rather than recomputing it from a different timestamp.

## Partial file

The incomplete copy a transfer writes to, under a name distinct from the one the user asked for,
until the result has been verified and can be published under the real name.

It carries three jobs at once, which is why it is worth naming. It holds the bytes a later attempt
resumes from; it doubles as the [reservation](#reservation) on the final name; and its presence
after a failure is the signal that resuming is worthwhile at all. Whether those bytes may actually
be appended to is a separate question, answered by their [provenance](#provenance) rather than by
their number. Those jobs conflict: the bytes
are only resumable if every byte in the file genuinely belongs to the wanted file, so anything a
failed attempt wrote — an error page, a redirect body — must be rolled back before the file is left
behind, and a rollback that cannot be verified means the file must be discarded instead — or,
when even deletion is denied, marked unsafe so no later attempt resumes onto it.
Publishing is a rename of this file, which is what makes the final name appear only once the
content behind it is whole.

## Provenance

What is recorded alongside a [partial file](#partial-file) about where its bytes came from: which
resource they were fetched from, and the server's own description of that resource at the time.

It exists because a byte count is not evidence. Resuming asks a server to continue from an offset,
and that request asserts the bytes already held are a correct prefix of what is being fetched — an
assertion the server takes on trust and no later check can catch, because the result has exactly
the length it should. Only the process that wrote the prefix knows what the prefix is, so it has to
write that down for whoever comes next.

Provenance is recorded as soon as the response arrives rather than when the transfer ends: the
transfers that most need to be resumable are the ones that never end, so recording at the end would
produce partials that can never be resumed precisely in the cases resuming exists for.

Only the response that actually wrote the bytes may record it. A response that wrote nothing into
the partial — an error, a whole body the transfer refused, a redirect hop — leaves the existing
provenance in place, because the bytes it describes have not changed.

## Path claim

A statement that one attempt is writing to a particular destination right now, held for as long as
that attempt runs.

Distinct from a [reservation](#reservation), which says a name is spoken for, and from a
[lease](#lease), which says which window is presenting a transfer. This says which process owns the
bytes. It is required because two transfers with different identifiers can target one destination,
and the second one's resume appends to the first one's bytes — a conflict neither of the other two
can see, because both are scoped to something other than the destination.

Taking a claim must be atomic in the filesystem's own terms and must publish its contents in the
same step, since a claim observed half-written is read as no claim at all. Releasing one names its
holder: a release that means "remove whatever is here" will remove a later attempt's claim when an
earlier attempt's cleanup arrives late. A claim whose owner is provably gone is stolen, or a
crashed attempt would hold a destination forever.

## Reservation

An atomic claim on a filename, made before anything is written to it.

Picking an unused name and returning it is not enough when the caller writes later: two callers can
inspect the same directory in the same moment, see the same name free, and both take it. A
reservation instead creates the [partial file](#partial-file) as its marker, in a way the
filesystem guarantees only one caller can win, so the name is genuinely held rather than merely observed to be free.

Whoever takes a reservation is responsible for releasing it if the work does not proceed. An
abandoned reservation burns that filename for later callers.

## Lease

A claim by one window that it is the one presenting a given transfer to the user.

It prevents two open windows from both adopting the same in-flight transfer and fighting over it.
A lease is best-effort and deliberately not a distributed guarantee — it is scoped to the realistic
case of a person opening a second window moments later, not to arbitrating between hosts.

## Attempt identity

What distinguishes one run of a transfer from a later retry that reuses the same identifier.

An identifier alone cannot do this: the user can cancel and retry, and the new attempt takes the
same name. Identity therefore pairs the operating-system process with when that process started,
because process numbers are recycled — a number alone will eventually point at some unrelated
program, and acting on that mistake means reporting the wrong outcome or signalling the wrong
process entirely.

Nearly every correctness rule in the project reduces to asking whether two observations describe
the same attempt. Deleting a record, cancelling a transfer, and deciding whether a result may
overwrite an earlier one are all the same question.

## Flagged ambiguities

- **Reservation vs. path claim vs. lease.** Three claims on three different things, and conflating
  them silently removes a guarantee. A reservation holds a NAME so two callers do not choose it. A
  path claim holds a DESTINATION so two attempts do not write to it. A lease holds a PRESENTATION so
  two windows do not both narrate one transfer. An attempt can hold all three at once; losing any
  one of them breaks something the others still appear to cover.
- **Abandoned vs. finished.** An attempt observed as "no longer running" has two meanings that must
  not be conflated: it died, or it completed while nobody was watching. Treating the second as the
  first discards a successful result.
