# Phase 2F.3 — cooperative publication-proof hashing

Cooperative hashing reduced the median largest main-loop gap of a generated
44.49 MB staged save from **1,229.5 ms to 416.2 ms (66.1%)**. Hash-update slice
P99 was **2.03 ms**. The conservative private-snapshot implementation increased
median save latency by **6.0%** and cumulative peak process RSS by **15.9%**.

Retain the experiment as evidence that scheduling the existing proofs improves
responsiveness. Reject promotion of this particular snapshot-copy variant to
production: it exceeds the earlier suggested 5% latency and 10% memory budgets
and still leaves native stalls of roughly 0.4 seconds. No production integration
is approved or implemented by this report.

## Implementation boundary and diff

The baseline is Rhythm at `2e5a01c243df90eb881eb100391b318b7a6ed255`.
The five Phase 2F.2 research files are preserved byte-for-byte, verified against
their original SHA-256 values.

No existing production source, test, manifest or configuration is edited. The
normal build and application retain their existing synchronous publication API.
The experiment builder derives a separate live adapter from a copied baseline
`dist/domain/publication.js` and adjusts only the copied coordinator's live
staged call sites. It is never added to the repository dist tree or packaged.

- [cooperative-hash.mjs](../scripts/research/cooperative-hash.mjs) creates a new
  SHA-256 for each proof, snapshots the input before its first await, updates in
  ordered 512 KiB slices, and yields with setImmediate after each update. No
  private image/view is returned or passed to diagnostic callbacks. Shared input
  buffers are rejected. Existing maximum file size is supplied by the caller.
- [cooperative-publication.mjs](../scripts/research/cooperative-publication.mjs)
  uses checked, unique source anchors against the baseline compiled modules.
  It derives the existing live lease/comparison implementation, adds the await
  points, and keeps the same native capability and operations. The original
  publication module remains byte-for-byte intact for capability selection and
  all recovery work.
- The copied coordinator awaits live opening/exchange/cleanup. Immediately
  before native open, prepare and exchange, the adapter calls back synchronously
  to the current coordinator's existing idle-lease assertion and track/root
  validation. Exchange also requires the durable phase to remain staged. No
  event-loop yield occurs between those guards and native entry.
- Cleanup awaits only a cooperative lease's Promise. The original synchronous
  recovery lease follows its original branch without an added await there.
  Transaction bodies, journal fields/phases, reconciliation, receipt commit and
  playback implementation are unchanged.

The [implementation diff](COOPERATIVE-PUBLICATION-IMPLEMENTATION.diff) shows the
three actual changes inside the disposable app: a new derived publication module,
the hash helper and the coordinator adjustment. It is a research patch against
compiled copies, not a proposal to check generated dist files into Git.

The experiment is deliberately internal to the single-owner coordinator. It is
not a replacement general-purpose asynchronous publication API. A production
TypeScript API/lifecycle design and broader platform qualification would require
separate review.

## Hash sites and required boundaries

Locations below refer to baseline source. Every normal staged save retains all
15 adapter proof hashes, including both existing candidate calculations.

| Site in src/domain/publication.ts             | Proofs | Experimental treatment and ordering                                                                                                                                                                                             |
| --------------------------------------------- | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 323: opened original                          |      1 | Private byte snapshot; retained native source descriptor remains open. Native prepare revalidates the expected object after the yield.                                                                                          |
| 330: prepared target/slot/rollback inspection |      3 | Each complete returned image is snapshotted and hashed before returning a ready lease or recording its publication evidence.                                                                                                    |
| 333 and 345: candidate comparison and record  |      2 | Both complete hashes remain, over copies of the already operation-owned candidate. No digest caching or removed comparison.                                                                                                     |
| 185: independent pre-exchange inspection      |      3 | Complete proofs finish before the guarded native exchange, which retains its original current/private identity/version checks.                                                                                                  |
| 213: post-exchange inspection                 |      3 | The lease records exchange disposition before yielding. The staged durable journal already contains the complete publication record. Proofs finish before the caller advances to published or attempts verified receipt commit. |
| 236: pre-cleanup inspection                   |      3 | Complete proofs finish before cleanup. The native cleanup still revalidates exact observed identities/versions and owned layout immediately before its existing destructive operations.                                         |

Buffers are copied while execution is synchronous, before another ordinary
main-thread task can change an input. The copy remains local throughout hashing;
no shared buffer, transfer, digest cache or mutable reference is handed to another
task. This costs an additional 667,312,770 logical copied bytes per large staged
save. Hashes are sequential, with no added background save queue. Existing
library-operation ownership, input reservation and playback leases span the
whole operation. The 128 MiB per-image limit remains; process RSS is not a hard
128 MiB budget.

New yield boundaries permit ordinary main-loop work, but cannot admit an original
file reader through the existing locked playback gate. A revoked ownership scope
fails the native-entry guard. Shutdown still invalidates authority and waits for
the coordinator's registered edit to drain. Native operations cannot be cancelled
mid-call. Once exchange may have occurred, failures use the existing inspection,
journal and recovery evidence rather than claiming that nothing changed.

## Sites deliberately left synchronous

- Publication recovery inspection/resume at publication.ts 388 and 424 use the
  unchanged original module. Recovery was outside the permitted implementation
  scope; converting that API would introduce additional recovery interleavings.
- metadata-edit.ts 243 (verified source/published reads) and 779 (worker candidate
  proof) are unchanged. These coordinator hashes sit outside the selected staged
  adapter experiment; changing them requires its own observation-lifetime review.
  They remain measurable roughly 100 ms main-thread calls for this fixture.
- The commit transaction at metadata-edit.ts 449–529 has no new await. The same
  verified digest/identity and retained descriptor reach COMMIT, with the same
  final pathname/fstat/lstat checks.
- managed-copy.ts fileDigest still hashes 1 MiB receipt chunks between existing
  awaited reads. Worker proof hashing remains on the existing metadata worker.
- Native reads, allocation, copies, byte comparisons, fsync/F_FULLFSYNC, exchange,
  cleanup and in-place publication are untouched. The experiment does not apply
  cooperative hashing to in-place publication. Its original coordinator hashes
  and synchronous native writer remain.

## Measurement method

The [benchmark](../scripts/research/cooperative-metadata.mjs) compares independent
baseline and experimental Electron app/library/profile copies. Both use the same
current baseline build, dependencies, unchanged native binary, main, preload,
renderer, worker and WASM. Resource comparisons permit exactly three differences:
the experimental coordinator, the derived adapter and hash helper. The
[structured results](COOPERATIVE-PUBLICATION-RESULTS.json) retain provenance hashes.

Every save uses the real Songs cell, Enter, preload, original metadata IPC handler
and sender/session validation. The harness explicitly foregrounds the page and
checks the exact cell's editable, filled, focused input before submission. It
does not force interactions, retry missing saves or increase existing deadlines.

Host: Intel Macmini8,1, six-core i5-8500B, 36 GiB RAM, macOS 15.8.3;
Electron 44.9.2 / Node 24.22.0, driver Node 26.12.0. Fixtures are generated seeded
48 kHz stereo 24-bit FLAC noise, matching Phase 2F.2: 749,478 bytes / 3 seconds
and 44,487,518 bytes / 180 seconds. Existing FFmpeg independently decodes inputs
and final outputs. No personal music or library is accessed.

Staged media is on disposable internal ownership-enabled APFS. In-place media is
on a disposable noowners APFS sparse image backed by the same internal storage.
The expected strategy is asserted per save. These tests do not measure USB
throughput or change any existing volume's ownership/mount configuration.

There are 20 warm large-file pairs and five warm small-file pairs per strategy,
plus one first-edit pair per case: 54 pairs / 108 saves. Pair order alternates,
with ten baseline-first and ten experimental-first large warm pairs. Only one
save runs at a time; the other app remains idle. No regression tests ran during
the final matrix. Small fixtures precede large ones. First edit means after
import/advisory validation, with no cache flushing.

A 5 ms main-thread timer records all intervals and per-save maxima. End-to-end
latency is the existing renderer submission-to-response/next-frame sample.
Hash-slice durations measure update calls, excluding snapshot copying and yield
waiting. Snapshot-copy time is reported separately. Stage durations are nested
and are never added to end-to-end totals.

An initial pilot and a diagnostic transition run are excluded. The first longer
attempt stopped when no renderer completion sample appeared at the first large
edit. The transition rerun did not reproduce it; its cause is unresolved. The
final foreground/editor-readiness run completed all 108 saves without retries.

## Results

Warm medians; all times in milliseconds. N is paired warm observations.

| Strategy | Fixture  |   N | Baseline save | Cooperative save | Baseline maximum gap | Cooperative maximum gap |
| -------- | -------- | --: | ------------: | ---------------: | -------------------: | ----------------------: |
| staged   | 0.75 MB  |   5 |         877.6 |            875.9 |                176.1 |                   159.5 |
| staged   | 44.49 MB |  20 |       7,525.7 |          7,976.0 |              1,229.5 |                   416.2 |
| in-place | 0.75 MB  |   5 |         282.7 |            283.0 |                  7.9 |                     6.9 |
| in-place | 44.49 MB |  20 |       3,591.1 |          3,592.0 |                183.5 |                   183.9 |

All 20 large staged pairs had smaller maximum gaps. Their median paired reduction
was 807.9 ms. Baseline maximum gaps ranged 1,205.0–1,701.0 ms; experimental gaps
ranged 399.6–536.4 ms. Across pooled warm timer intervals, P99 changed from
99.7 to 75.8 ms; the structured results also provide P50/P90/P95 and counts over
fixed thresholds. Timer intervals include ordinary scheduling time and are not
independent statistical trials.

There were 25,500 large warm cooperative updates. P99 was 2.03 ms and the maximum
was 14.93 ms; two updates exceeded 10 ms. Thus the P99 criterion passes, while
an every-update-below-10-ms claim would be false. The native preparation call,
other synchronous native work and unchanged coordinator hashing remain.

Large staged latency increased by 450.3 ms between marginal medians, 6.0%.
The median within-pair increase was 608.1 ms, with 17/20 saves slower. These are
different statistics. Baseline save P10–P90 was 7,179.9–8,115.8 ms; experimental
was 7,800.3–8,759.0 ms. No save-latency speedup is claimed.

Private snapshot copying consumed 397.7 ms in warm median, nested in the save.
The largest copy per save had a median of 30.1 ms and observed maximum 44.3 ms.
This remains synchronous work; the hash-update P99 does not include it.

Large staged cumulative high-water RSS was 909.5 MiB baseline versus 1,053.9 MiB
experimental, +15.9%. Median per-save sampled peaks were 795.2 versus 859.7 MiB.
Timer sampling can miss allocations during blocked turns; high-water RSS is
cumulative and affected by GC/retention. Neither measure proves a hard per-save
allocation bound. Workers/native allocations are included, renderer/GPU excluded.
The increased copied-byte volume is directly known, even though RSS varies.

| First edit     | Baseline save / gap | Experimental save / gap |
| -------------- | ------------------: | ----------------------: |
| staged small   |       993.8 / 184.6 |           939.2 / 160.1 |
| staged large   |   7,303.7 / 1,219.8 |         7,751.6 / 413.5 |
| in-place small |         316.6 / 7.8 |             339.0 / 8.2 |
| in-place large |     3,497.0 / 195.1 |         3,615.1 / 190.4 |

First edits are single observations. In-place changes are controls with no
cooperative hashes executed, and do not demonstrate an in-place improvement.
One Intel host, internal storage, a two-track catalog and these fixture sizes
do not qualify arm64, Linux, maximum-size files or large-library behavior.

## Safety verification

Every measured pair passed full published-file SHA-256 equality, unchanged
encoded audio, matching independent-read counts and identical native stage,
byte and flush sequences. Final files decoded independently. Generated sources'
bytes/mtime remained unchanged. Disposable apps, libraries, profiles and APFS
image were closed and removed.

The [targeted checks](../scripts/research/cooperative-publication-checks.mjs)
cover independent digest equivalence, offset/slice boundaries, input mutation,
event-loop interleaving, shared/oversized rejection, cancellation, exact native
publication, byte-identical replacement, changed candidate evidence, authority
revocation and cleanup substitution. Coordinator tests prove conflicting edits
and original-file playback remain blocked while hashing yields.

Twenty checks passed, including real PlaybackUse shutdown drainage at opening,
prepared-image and pre-exchange yield boundaries, restart
recovery after post-exchange failure, durable committed-state preservation after
cleanup-hash failure, and a child process killed during post-exchange hashing.
The last case leaves a staged journal, then verifies forward recovery and repeated
restart without a duplicate journal or changed track ID/receipt evidence.

The unchanged baseline full unit suite passed: 584 tests, one existing skip.
Seven existing unit suites against the experimental compiled modules passed
217 tests, with one existing skip. This includes verified identity/replacement,
SQLite failure, in-place committed recovery, playback ownership, Track Info
validation and inline patch/refresh coverage.

Native qualification passed 32 instrumented cases and three production-API
cases. Existing source coordinator, playback-ownership, Track Info, noowners
Track Info, inline editing and stable-player metadata harnesses all passed on the
experimental app. Stable-player metadata integration passed on both owned and
noowners APFS. These are actual player/decoder lifecycle regressions, with no new
PCM or acoustic-continuity claim.

The first multi-file experimental unit run hit the existing five-second deadline
in the two-edit source-digest journal test. That exact test passed unchanged in
isolation; its complete 63-test metadata suite also passed. The final seven-file
run serialized independent test files and passed with the original deadlines
and assertions. The timing cause was not independently attributed. The first
native runner invocation also exposed a missing disposable labs directory;
the research runner now creates it before executing the unchanged native probe.
Neither issue required a production or existing-test change.

Project build/typecheck, new-script syntax, Prettier, report links, patch parsing
and whitespace checks passed. Typecheck covers the unchanged TypeScript project;
the experimental asynchronous API is a runtime-qualified JavaScript prototype.
Original production files and the five Phase 2F.2 files remain unchanged.

## Added research files

- [Hash primitive](../scripts/research/cooperative-hash.mjs)
- [Isolated adapter/coordinator derivation](../scripts/research/cooperative-publication.mjs)
- [Paired UI benchmark](../scripts/research/cooperative-metadata.mjs)
- [Targeted interleaving/crash checks](../scripts/research/cooperative-publication-checks.mjs)
- [Existing-suite runner](../scripts/research/cooperative-qualification.mjs)
- [Results summarizer](../scripts/research/cooperative-results.mjs)
- This report, the [structured results](COOPERATIVE-PUBLICATION-RESULTS.json),
  and the [runtime implementation diff](COOPERATIVE-PUBLICATION-IMPLEMENTATION.diff).

## Reproduction

```sh
npm run build
node --test scripts/research/cooperative-publication-checks.mjs
node scripts/research/cooperative-metadata.mjs --pairs 20 --small-pairs 5 --output /private/tmp/rio-cooperative.jsonl
node scripts/research/cooperative-results.mjs /private/tmp/rio-cooperative.jsonl /private/tmp/rio-cooperative-results.json
```

The existing regression suites can run against a separately created experimental
app with `node scripts/research/cooperative-qualification.mjs`. This also maps
their domain/main/shared unit imports to that copy's compiled implementations.
Normal build/test configuration is not changed. Research code is not installed
or packaged. The benchmark uses the existing development FFmpeg utility, with no
new dependency added to Rio.
