# Phase 2F.2 — main-process metadata stalls

The large staged save stalls the main thread primarily while hashing and
materializing repeated full-file publication proofs. Native durability calls
also block it. In-place publication avoids most of those proofs, but retains
synchronous full-buffer hashing, worker dispatch, buffer copying and native
writing. This investigation implements no optimization.

## Baseline and method

Repository identity was verified as Rhythm at
`2e5a01c243df90eb881eb100391b318b7a6ed255`, Optimize metadata saves by reusing
verified source digest. The working tree was clean initially. Existing production
source, tests and configuration were not edited. The application was rebuilt.

The host was a Macmini8,1, Intel Core i5-8500B at 3.00 GHz, six physical cores,
36 GiB RAM, macOS 15.8.3 (24H241). Electron was 44.9.2 with Node 24.22.0;
the research driver used Node 26.12.0, Apple clang 17.0.0 and existing FFmpeg 9.0.2.

The [research harness](../scripts/research/metadata-main-stalls.mjs) generates
seeded 48 kHz stereo 24-bit FLAC noise: 749,478 bytes / 3 seconds and
44,487,518 bytes / 180 seconds. FFmpeg independently decodes inputs and final
outputs. No personal recording or music library is accessed.

Staged saves use disposable libraries on internal ownership-enabled APFS.
In-place saves use a disposable 512 MiB noowners APFS sparse image backed by the
same internal volume. Capability selection is asserted for every save. Existing
volume settings are untouched. Application resources are read from the repository
on external APFS; measured media and databases are on internal storage. These
results do not measure USB-media throughput or external-volume durability.

Each strategy has an unmodified control app and a timing-instrumented app in
temporary directories. Their independent libraries contain the same two files.
Every edit goes through the actual Songs cell, Enter, preload, original metadata
IPC handler, active Library, coordinator, worker, WASM writer and native publisher.
The IPC wrapper forwards the original event and arguments. Stable sources are
disabled, with no attached decoder; playback ownership is still enforced.

For each strategy/size there is one first-edit pair and five warm pairs: 24 pairs,
48 saves. Warm order alternates, and saves never overlap. Both app processes
remain open. Small fixtures precede large ones. First edit means first edit of
that fixture after import/advisory validation, with no OS cache flushing. A pilot
is excluded. Regression tests ran after measurements.

The [JavaScript tracer](../scripts/research/main-stall-trace.mjs) wraps synchronous
hash updates, large Buffer operations, worker construction/dispatch, JSON, SQLite,
selected filesystem calls and publication methods in the copied app. The
[native tracer builder](../scripts/research/main-stall-native.mjs) adds timers to
a temporary copy of the existing C++ source, compiled with the existing production
settings. It measures vector allocation, pread, N-API buffer copying, writes,
fsync and F_FULLFSYNC. It retains original checks, I/O order and return values.
Native handles remain on their original thread. No research binary enters dist
or packaging.

The control dist is a direct unmodified copy. Resource hashes assert that the
traced dist differs only in two publication modules, a timing marker in main, the tracing
module, and the temporary native binary/manifest. Coordinator, worker, renderer,
preload and writer implementations are byte-identical. See the provenance hashes
and per-pair observations in [structured results](METADATA-MAIN-STALLS-RESULTS.json).

Main-loop gaps are raw intervals of a 5 ms main-thread timer, including the
normal timer interval and scheduling. End-to-end latency is renderer submission
through the response/next-frame timing. Operation CPU is thread CPU, not process
CPU; worker CPU is reported separately. A wall/CPU difference does not by itself
identify physical disk I/O. Native syscall timers directly establish durability
waiting. Read waits also include cache, scheduling and filesystem time.

Operation spans are nested. Envelope, hash, native and native sub-operation
durations must not be added together. Native readFile includes vector allocation
and pread. Independently computed medians need not sum to an envelope median.

## Save latency and responsiveness

Warm values are medians of five saves. Ranges show observed minima and maxima,
not confidence intervals. Times are milliseconds.

| Strategy | Size     |              Control save |       Control maximum gap | Traced save | Traced maximum gap |
| -------- | -------- | ------------------------: | ------------------------: | ----------: | -----------------: |
| staged   | 0.75 MB  |       886.9 (860.9–938.3) |       179.6 (175.9–182.0) |     1,001.9 |              212.6 |
| staged   | 44.49 MB | 7,432.8 (7,339.6–8,125.4) | 1,243.7 (1,239.3–1,311.8) |     7,502.1 |            1,255.2 |
| in-place | 0.75 MB  |       318.1 (298.1–390.7) |            6.7 (6.4–13.2) |       319.3 |                7.0 |
| in-place | 44.49 MB | 4,400.2 (3,845.4–4,625.1) |       238.5 (196.3–323.8) |     3,871.1 |              219.0 |

| Strategy | Size     | First control save / gap | First traced save / gap |
| -------- | -------- | -----------------------: | ----------------------: |
| staged   | 0.75 MB  |          1,148.8 / 185.1 |         1,252.2 / 227.2 |
| staged   | 44.49 MB |        7,517.4 / 1,300.5 |       7,477.9 / 1,262.0 |
| in-place | 0.75 MB  |             345.3 / 10.1 |            371.3 / 13.4 |
| in-place | 44.49 MB |          3,610.1 / 202.6 |         3,648.9 / 195.0 |

The unmodified large staged gap reproduces Phase 2F.1's approximately 1,217 ms
median. The current in-place gaps exceed the previous approximately 177 ms
median, with considerable variation. No speed improvement is claimed. Both
variants run the same algorithm. Small staged tracing was 115 ms slower in
marginal median; native F_FULLFSYNC totals were 490.6 ms traced versus 408.1 ms
control. This exposes storage/observer sensitivity, not a measured optimization.
The experiment cannot fully separate instrumentation effects from scheduling,
allocation and filesystem variability. Large staged gap medians differ by 0.9%.

## Ranked synchronous stall envelopes

Large-fixture traced warm medians below are inclusive wall time / main-thread
CPU. These are individual synchronous call envelopes, separate from timer gaps.

1. **Staged lease opening and preparation: 1,105.5 / 921.2 ms.**
   [publication.ts](../src/domain/publication.ts), openPublicationLease,
   lines 293–351, copies the candidate, opens/reads the original, hashes it,
   prepares durable artifacts, hashes all three inspection images, and hashes
   the candidate twice. Six full-image hash updates consume 614.5 ms. Native
   open + prepare consume 463.4 ms, including their reads/copies/durability;
   the explicit candidate Buffer copy consumes 26.8 ms. The native prepare
   call alone is 404.9 ms wall / 221.5 ms CPU.
2. **Staged exchange and observation: 985.3 / 979.8 ms.**
   PublicationLease.exchangeAndObserve, lines 182–226, performs a three-image
   inspection before exchange and another after it. Six hashes consume
   615.5 ms; native inspection + exchange consume 366.8 ms. This is mostly CPU
   and memory movement. The envelope includes verification around the atomic
   rename; it does not measure a 985 ms rename syscall.
3. **Staged verified cleanup: 550.2 / 497.0 ms**, plus separate sync calls.
   cleanupVerifiedArtifacts, lines 232–271, rereads/copies/hashes the three
   images before authorized cleanup. Hashing consumes 309.9 ms, with 239.7 ms
   in native inspection + cleanup. The coordinator's cleanup function separately
   synchronizes first; there are two syncPublication calls per successful edit,
   totaling 111.5 ms wall / 1.1 ms CPU in median.
4. **In-place publication: 217.5 / 198.3 ms.**
   [metadata-publication.ts](../src/domain/metadata-publication.ts), lines 53–62,
   copies the original and candidate (57.9 ms), then synchronously calls
   writeMetadataInPlace (156.5 ms wall / 139.1 ms CPU). The native call validates
   the retained target, reads it, checks each write, writes, flushes and rereads.
5. **Whole-image hashing followed by worker dispatch: approximately 180–280 ms
   in observed gaps.** withObservedFile hashes the full image synchronously;
   commitPublished then constructs a verification worker with two images.
   A typical full-image hash update is 102–106 ms. Worker constructors total
   228.2 / 226.9 ms for three staged workers and 146.7 / 145.6 ms for two
   in-place workers. Median largest constructor is about 88 ms; one in-place
   constructor took 156.2 ms. Constructor timers include synchronous workerData
   serialization/copying and setup; those components are not independently split.
6. **Staged capability selection: 131.6 / 2.5 ms**, predominantly native probe
   durability waiting. This is significant even for a tiny file. The noowners
   capability check is read-only and avoids this strong workspace probe.

All five largest warm staged gaps contain the candidate hash followed by
openPublicationLease and journal updates in the same event-loop turn. These
measured root spans cover 95.7–96.6% of the respective gaps. The remaining
42.6–63.0 ms is not confidently attributed. It occurs around worker result
delivery and other uninstrumented runtime work; deserialization is a hypothesis.
Observed GC within these gaps is only about 1.9–4.5 ms and overlaps call spans.

Four of five largest warm in-place gaps contain the publication wrapper; the
other contains a published-image hash followed by worker construction. Measured
root spans cover over 99% of each. Thus an in-place gap is not invariably an
fsync delay or invariably a hash/dispatch delay.

## Native operations and CPU attribution

These are aggregate synchronous costs per large traced save, nested within the
envelopes above. Values are warm medians, wall / main-thread CPU in milliseconds.

| Operation                                                 |            Staged |      In-place |
| --------------------------------------------------------- | ----------------: | ------------: |
| All main-thread SHA-256 updates, including receipt chunks | 2,562.3 / 2,546.4 | 936.1 / 921.6 |
| Native zero-initialized vector allocation                 |     297.2 / 296.2 |   52.4 / 50.1 |
| Native pread calls                                        |     112.9 / 111.9 |   22.3 / 22.0 |
| Native readFile, inclusive of the preceding two rows      |     410.4 / 408.1 |   75.4 / 72.1 |
| Native-to-JS N-API buffer copies                          |     350.4 / 347.6 |             0 |
| Native file writes, writeAll / pwrite                     |       33.8 / 30.7 |   16.7 / 15.5 |
| Native fsync                                              |         6.1 / 0.6 |    13.8 / 0.8 |
| Native F_FULLFSYNC                                        |       475.0 / 1.1 |             0 |

Staged native inspection reads and returns 13 complete images, 578,337,734 bytes
read and another 578,337,734 bytes copied to JavaScript. It writes the candidate
and rollback, 88,975,036 bytes. In-place native publication reads two images,
88,975,036 bytes, and performs 679 checked pwrite requests totaling 44,487,518
bytes. These are logical byte counts, not physical device traffic or allocated
disk usage.

There are 27 native fsync/F_FULLFSYNC barrier pairs in staged saves: capability
probe, preparation, two publication-sync calls and cleanup. In-place has one
fsync, per its existing policy. Low CPU relative to F_FULLFSYNC wall time directly
shows waiting. It is a secondary contributor to the large staged stalls and the
principal cost of small staged publication, with the same barriers retained.

Native locations are [publication.cc](../native/publication.cc): flush at
201–207; readFile/vector/pread at 250–258; N-API copy at 365–366;
inspection at 368–389; open at 420–429; prepare at 454–468;
exchange/inspection at 519–545; sync at 548–557; cleanup at 560–583;
in-place writing at 612–648. In-place's existing per-chunk path/identity checks
take 23.7 ms in median. Native comparisons, remaining validation and runtime
overhead are not individually profiled. Cached pread CPU near wall time does
not establish physical device throughput.

## End-to-end path and other costs

- Renderer TrackList/useInlineMetadata submits through
  [inline-save.ts](../src/renderer/inline-save.ts), which retains pending state
  and handles the authoritative reply. Preload forwards only ID/session/patch.
- [main.ts](../src/main/main.ts), lines 265–355, validates sender/frame, library
  session and target, enters playlistOperation and calls saveTrackMetadata with
  playbackUse.usageFor(active). It snapshots after completion. These checks are
  still in the measured original handler.
- [metadata-edit.ts](../src/domain/metadata-edit.ts), withObservedFile at
  201–258, performs async descriptor-based reads but hashes its owned full buffer
  synchronously. Receipt fileDigest in
  [managed-copy.ts](../src/domain/managed-copy.ts), 53–96, awaits each 1 MiB read
  and hashes each chunk synchronously. Large receipt hashes total about 614–619
  ms over six independent reads, but yield between chunks. They do not form a
  single 614 ms call. Source-read async waiting is about 25–31 ms; each pair of
  receipt-read waits totals about 25–29 ms.
- Worker creation is at metadata-edit.ts 277–338. FLAC parsing, writer/WASM,
  preservation proofs and metadata projection run in
  [metadata-edit-worker.ts](../src/domain/metadata-edit-worker.ts). Worker round
  trips total 3,364.8 ms staged / 2,481.7 ms in-place in median, inclusive of
  dispatch/startup/return. They contribute save latency; their parsing CPU is on
  workers and is not evidence of a synchronous parser on main.
- Playlist-operation entry takes 0.003–0.005 ms, playback-gate acquisition
  0.192–0.221 ms and SQLite-lock entry 0.041–0.049 ms in case medians. These
  uncontended saves do not demonstrate lock contention.
- All traced SQLite calls together total 9.8 ms staged / 6.8 ms in-place for
  the large fixtures. The verified commit bracket is 2.2 / 1.9 ms. This retains
  the observation's digest/identity, pinned descriptor, and final pathname/fstat
  check through COMMIT at metadata-edit.ts 449–529. Post-commit reconciliation
  retains its independent receipt reads; it is not just SQLite work.
- Snapshot generation takes 0.6–1.1 ms across case medians for this two-track
  catalog. Main reply, IPC serialization, renderer reply handling and next-frame
  work are not individually CPU-profiled. Large-library rendering/snapshot
  behavior is unqualified here. Whole-save serialization is deliberate; the
  measured multi-hundred-millisecond gaps occur inside synchronous calls.

Phase 2G.3's committed-state recovery and journal preservation remain unchanged,
including metadata-edit.ts 350–368 and 1061–1075. No phase, receipt, transaction,
reconciliation or playback-use operation was replaced for this investigation.

## Architectural options and recommended Phase 2F.3 experiment

| Option                                                                          | Expected benefit from these measurements                                                | Concurrency, authority and recovery risks                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cooperatively slice existing publication-proof hashing and yield between slices | Breaks long CPU sequences without removing any digest; leaves synchronous native stalls | Introduces await boundaries. Immutable operation-owned bytes, library serialization, playback lease, journal sequencing and final identity checks must remain valid across every yield.                                                               |
| Dedicated worker owns the staged lease and its entire native lifecycle          | Could remove both native and proof-hashing stalls from main                             | N-API capabilities cannot be structured-cloned. Requires one worker owner, bounded IPC, operation/session binding, failure drainage and journal acknowledgement before publication. Cancellation cannot discard uncertain publication. Larger change. |
| Async native operations over existing capabilities                              | Could remove native I/O and memory work from main                                       | Requires pinned buffer/descriptor lifetime, single-operation capability access, thread-safe addon state and explicit shutdown/uncertain-completion handling. Hashing still needs scheduling.                                                          |
| Transfer/pool large buffers or workers                                          | Could reduce constructor/copy costs                                                     | Detached/shared buffers can invalidate proof ownership; pooling adds lifecycle/state risks. These costs are measurable but smaller than staged proof hashing.                                                                                         |

The recommended next experiment is **cooperative SHA-256 scheduling over the
existing immutable publication-proof images**, first in an isolated application
copy. Retain the exact same complete hashes and checks, using bounded update
slices with main-loop yields. Do not remove independent reads, reuse a proof
across observations, skip barriers, move SQLite or change publication strategy.
The existing 1 MiB receipt hashing demonstrates roughly 2.4 ms CPU updates on
this host, although it currently yields through its file-read awaits.

Proposed acceptance criteria, requiring separate authorization to implement:

1. Exact digest/output equality and unchanged independent-read, publication and
   barrier counts. No digest cache or reduced verification.
2. On the same 44.49 MB matrix with at least 20 paired warm samples per strategy,
   hash slices P99 below 10 ms and staged median maximum gap at least 50% lower.
   Report native residual gaps and in-place results separately. This is a
   responsiveness target; unchanged native prepare currently blocks for about
   405 ms in a single call, so frame-level responsiveness is not promised.
3. No more than 5% end-to-end regression or 10% peak-memory regression under
   equivalent runs. Report first edits separately and do not infer improvement
   from noisy marginal medians.
4. Ownership/identity changes during the new yields, worker/renderer teardown,
   SQLite failure, post-commit reconciliation failure, malformed committed
   journals and repeated restart recovery must retain their current fail-closed
   and durable-committed behavior. Keep the same library-operation and playback
   leases until completion; do not admit an original-file reader during editing.

If equivalent authority cannot be demonstrated across the new yield boundaries,
the experiment fails. No production implementation of this recommendation is
part of Phase 2F.2.

## Verification and reproducibility

Each measured pair passed full published SHA-256 equality, unchanged encoded
audio, unchanged independent-read counts and identical native stage/byte/flush
sequences. Final files independently decoded, generated source bytes/mtime were
unchanged, and disposable apps, profiles, libraries and image were cleaned up.

The existing focused suites in metadata-edit.test.ts, publication.test.ts,
metadata-publication.test.ts, playback-use.test.ts and stable-source.test.ts
passed: 180 tests passed, one existing skip. Build, typecheck, research-script
syntax, Prettier, report relative links and whitespace checks passed. SHA-256
checks confirmed all 193 tracked files in the original source/native/test/script/
documentation/manifest inventory remained unchanged; Git also reported no
tracked changes. This is focused research validation, not a new packaged or
cross-platform qualification.

To reproduce using existing development tools on macOS:

```sh
npm run build
node scripts/research/metadata-main-stalls.mjs --samples 5 --output /private/tmp/rio-main-stalls.jsonl
```

This is a manual research harness with an existing FFmpeg prerequisite, not an
addition to normal desktop acceptance or a runtime dependency of Rio. Detailed
operation spans are emitted as JSONL; the checked-in result contains summaries,
per-pair timings, maximum-gap attribution and provenance without personal paths
or metadata contents. Five warm observations per case and one Intel host do not
qualify arm64, Linux, larger catalogs, storage contention or external-device I/O.
