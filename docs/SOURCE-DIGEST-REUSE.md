# Phase 2F.1 — verified source digest reuse

The experiment eliminates the redundant source-journal hash and demonstrates a
warm-save benefit on the generated large FLAC under both publication strategies.
The broader end-to-end latency criterion is only partially met. Small controls
and staged first edits did not consistently improve. This report records an
experimental result for review.

## Source change and safety argument

Baseline is a56a4dda82977e614c434a82415d9691842e269b, Fix duplicate playback
acquisition race. The checkout was clean before the experiment. The baseline
was built and its complete dist tree copied to temporary storage before editing.

In metadata-edit.ts, withObservedFile opens the expected file without following
symlinks, reads a bounded image, checks descriptor identity/version and computes
SHA-256 over the exact owned buffer. It checks that digest against the expected
managed receipt before calling its observation callback. bytesAt previously
returned only the buffer, so journal creation hashed that same buffer again.

The experimental source-read call uses withObservedFile directly and returns
only its bytes and digest together. The journal uses that digest. Its lifetime
is one operation. The callback exposes no new file or renderer authority.
The bytesAt helper and its other callers are unchanged. Both old and new code
close the source descriptor before continuing. The removed calculation was over
the already-read buffer and supplied no new filesystem observation.

All independent receipt reads, native comparisons, candidate/publication proof
hashes, structural/audio/metadata verification, filesystem identity checks and
durability calls remain. The observed file descriptor and final path/version
check through SQLite COMMIT remain as qualified by Phase 2G.1. Phase 2G.3 commit,
reconciliation and recovery logic is unchanged, including preserved committed
journals on parse/reconciliation failures. Playback leases and the corrected
selection/acquisition lifecycle are unchanged.

## Benchmark method

The separate scripts/research/source-digest-reuse.mjs harness launches copies
of the actual compiled source application, including main, preload, renderer,
coordinator, worker, WASM and native publisher. Both copies use the same installed
dependencies. Resource comparisons assert that only dist/domain/metadata-edit.js
differs. Each process also checks the executing application root and coordinator
hash. There is no writer or coordinator stub.

The harness generates seeded stereo 48 kHz/24-bit FLAC noise, canonicalizes only
its synthetic comments and validates decoding with the existing FFmpeg utility.
Small input is 749,478 bytes (3 seconds), large is 44,487,518 bytes (180 seconds).
No personal recordings or libraries are read.

Staged publication uses disposable libraries on ownership-enabled internal APFS.
In-place publication uses disposable libraries inside a 512 MiB noowners APFS
image backed by that internal volume. Capability selection asserts the expected
strategy. It does not change ownership or mount settings on an existing volume.
USB/external-device throughput is outside these measurements.

For each strategy and fixture, the run contains one first-edit pair and 20 warm
pairs. There are 84 pairs / 168 saves total. Each variant has an independent
library, profile and Electron process, with the same imports and metadata values.
Only one save runs at a time. Warm pair order alternates experimental-first and
baseline-first, with 10 of each order. The two app processes remain open, otherwise
idle. Small measurements precede large measurements within each process.
First edit means first edit of that fixture after import/advisory validation,
not a cold OS cache. No cache flushing is performed.

Every save goes through double-click/input/Enter, production preload, metadata
IPC and its original sender/frame/session checks, active Library and real
PlaybackUse adapter. Both variants run with stable playback disabled and no
attached decoder. The separate safety suite covers stable-source playback.
A test wrapper forwards the unchanged IPC arguments/event to the original
handler while sampling main-loop gaps and RSS every 5 ms.

End-to-end duration is the existing renderer save-handler-to-next-frame sample,
including IPC and the reply. It excludes opening the editor/advisory eligibility.
The retained source-journal-hash timing includes journal-object setup, UUID and
receipt cloning in both versions. In the variant it measures that residual setup.
Stage times are nested inside end-to-end duration and are never added to totals.

Each pair asserts equal full published-file SHA-256, unchanged encoded audio and
identical instrumented independent-read counts. The completed results also check
native stage/byte/flush sequences. Final files decode independently, and generated
source bytes/mtime remain unchanged. Profiles, libraries, image and copied app
resources are removed. The initial one-pair pilot is excluded from all results.
No regression suite ran concurrently with the measured matrix.

Host is Intel macOS 15.8.3, Electron 44.9.2 / Node 24.22.0. The harness driver is
Node 26.12.0. See [structured results](SOURCE-DIGEST-REUSE-RESULTS.json) for
coordinator hashes, all compact paired measurements and detailed statistics.

## Warm results

All times below are milliseconds. Positive paired gain means experimental is
faster. Median paired gain is the median of the 20 within-pair differences,
which can differ from subtracting the two marginal medians. P10–P90 describes
observed variability. Intervals are descriptive percentile bootstrap intervals
for the paired median, 20,000 resamples with seed 2718. Serial/cache/GC effects
limit generalization from this single run.

| Strategy | Fixture | Baseline median | Reuse median | Paired median gain | Paired median 95% interval | Faster pairs | Baseline P10–P90  | Reuse P10–P90     |
| -------- | ------- | --------------: | -----------: | -----------------: | -------------------------- | ------------ | ----------------- | ----------------- |
| staged   | small   |          932.75 |       927.40 |             -36.60 | -79.35 to 50.05            | 9/20         | 841.75–1,003.02   | 832.58–1,062.80   |
| staged   | large   |        7,374.35 |     7,210.25 |             122.75 | 82.30 to 257.10            | 17/20        | 7,166.25–8,581.92 | 7,043.02–8,195.24 |
| in-place | small   |          281.65 |       282.80 |              -3.30 | -6.90 to -1.05             | 5/20         | 277.09–289.61     | 279.57–300.99     |
| in-place | large   |        3,534.30 |     3,430.25 |              99.25 | 86.20 to 119.75            | 19/20        | 3,495.52–3,596.43 | 3,396.92–3,452.79 |

| Strategy | Fixture | Baseline journal-hash stage | Reuse journal-setup stage | Median reduction |
| -------- | ------- | --------------------------: | ------------------------: | ---------------: |
| staged   | small   |                       1.764 |                     0.029 |           98.34% |
| staged   | large   |                     100.530 |                     0.032 |           99.97% |
| in-place | small   |                       1.716 |                     0.035 |           97.98% |
| in-place | large   |                     100.314 |                     0.037 |           99.96% |

Large-file differences of marginal medians are 164.10 ms staged and 104.05 ms
in-place, approximately 2.23% and 2.94% respectively. The paired median gains are
122.75 and 99.25 ms. This is a bounded saving and does not achieve a one-second
large-file save.

The small staged paired median is 36.60 ms slower with an interval crossing zero.
The small in-place paired median is 3.30 ms slower, about 1.2% of its save time.
Its interval is entirely negative in this sample. It would be incorrect to claim
that every size/configuration became faster or to treat the small-file hash
saving as an established end-to-end benefit.

## First edits

Single observations, reported separately. They do not support percentiles or
claims about repeatability. Both staged first-edit samples were slower overall
despite reduced hashing time.

| Strategy | Fixture | Baseline total | Reuse total | Baseline hash stage | Reuse setup stage |
| -------- | ------- | -------------: | ----------: | ------------------: | ----------------: |
| staged   | small   |       1,000.70 |    1,123.10 |               3.902 |             0.051 |
| staged   | large   |       7,973.90 |    8,084.00 |             109.304 |             0.035 |
| in-place | small   |         316.20 |      312.20 |               1.749 |             0.059 |
| in-place | large   |       3,492.00 |    3,410.60 |             100.165 |             0.029 |

## Main responsiveness and memory

Each gap is the largest main-loop timer interval during a save. The rows report
warm medians/P90 of those intervals. RSS maxima include Node workers and native
allocations in the main process, and exclude renderer/GPU processes. High-water
RSS is cumulative per process, not an isolated per-save allocation profile.
The JSON also retains sampled per-save RSS.

| Strategy | Fixture | Gap median baseline / reuse, ms | Gap P90 baseline / reuse, ms | Maximum high-water RSS baseline / reuse, MiB |
| -------- | ------- | ------------------------------: | ---------------------------: | -------------------------------------------: |
| staged   | small   |                 175.98 / 177.21 |              186.12 / 191.95 |                              199.06 / 208.25 |
| staged   | large   |             1,237.61 / 1,216.67 |          1,468.98 / 1,386.96 |                              910.94 / 920.57 |
| in-place | small   |                     7.31 / 6.93 |                  8.75 / 8.43 |                              204.80 / 204.96 |
| in-place | large   |                 177.82 / 176.61 |              183.09 / 179.78 |                              822.95 / 823.34 |

For this experiment's assessment, warm gap medians allow 10% plus 10 ms variation,
gap P90 allows 20% plus 10 ms, and peak RSS allows 10%. Every case passes those
thresholds. The largest RSS increase is about 4.6% on the small staged case.
There is no meaningful deterioration under this assessment, but GC/allocation
variation is not fully attributed. Remaining synchronous staged stalls exceed
one second. Removing this hash does not resolve them.

## Regression qualification

- Full unit suite passed, 584 tests and one existing skip. This includes verified
  identity/replacement-inode and publication-change rejection, SQLite COMMIT
  failure, post-commit reconciliation failure, malformed committed journals,
  repeated restart recovery and playback ownership.
- Added a regression for two consecutive edits. At each journal boundary, the
  recorded original digest must equal an independent digest of that operation's
  source revision and its current receipt. Encoded audio remains unchanged.
- Native publication and Electron native publication each passed 32 checks.
- Source metadata-edit, metadata-playback, metadata-ui, inline-metadata,
  metadata-ui --noowners and player-stable --metadata passed. These exercise the
  real UI/IPC, active/paused stable sources, publication failure/recovery,
  transport, shutdown and renderer teardown paths with disposable media.
- Typecheck, build, JavaScript syntax, Prettier and whitespace checks passed.
- The initial full unit run overlapped the pilot. The new two-edit test reached
  its existing five-second deadline. The isolated full rerun passed without any
  deadline or assertion change. That contended pilot is excluded from performance
  results.

## Acceptance and limitations

The at-least-80% hash-stage reduction is met in every case. Integrity/recovery
regressions and the paired output/read/durability checks pass. Responsiveness and
memory pass the stated experiment thresholds. Positive repeatable warm latency
improvement is demonstrated on the large fixture under both strategies, but the
criterion is not met across the small controls and first-edit observations.
Overall performance acceptance is partial. The patch remains an experiment for
review, with no broader pipeline or production approval implied.

The benchmark covers two generated inputs, one Intel host, warm filesystem
caches, tiny catalogs and an image-backed noowners volume. It cannot establish
real-recording, real external-drive, cold-cache, large-catalog, arm64, Linux or
packaged-app performance. It adds no runtime dependency, format or metadata API.

## Reproduce

Capture the original a56a4dd build before applying the experimental source diff.
Retain that complete dist directory separately, then build the experimental tree.
The script rejects resource differences outside the coordinator.

    npm run build
    node scripts/research/source-digest-reuse.mjs --baseline-dist /path/to/a56a4dd/dist --pairs 20 --output /private/tmp/rio-digest-results.jsonl

The baseline path is compiled application code. The script accepts no audio-input
path and always generates its disposable fixtures. It needs the existing FFmpeg
utility and macOS hdiutil. Saved JSON contains generated fixture labels, sizes,
resource/content hashes, timings and counts without catalog IDs or personal paths.
