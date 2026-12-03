// Summarize a completed paired run. Raw traces remain outside the repository.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
const rows = (await readFile(process.argv[2], "utf8"))
  .trim()
  .split("\n")
  .map(JSON.parse);
const completed = rows.find((r) => r.event === "completed");
assert(
  completed?.meetsSampleCount,
  "Require a completed run with 20 large warm pairs",
);
const quantile = (values, p) => {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y),
    at = (a.length - 1) * p,
    i = Math.floor(at);
  return a[i] + (a[Math.min(i + 1, a.length - 1)] - a[i]) * (at - i);
};
const stats = (a) => ({
  n: a.length,
  median: quantile(a, 0.5),
  p10: quantile(a, 0.1),
  p90: quantile(a, 0.9),
  p95: quantile(a, 0.95),
  p99: quantile(a, 0.99),
  min: a.length ? Math.min(...a) : null,
  max: a.length ? Math.max(...a) : null,
});
const pairs = rows.filter((r) => r.event === "pair");
const summary = [];
for (const strategy of ["staged", "in-place"])
  for (const fixture of ["small", "large"]) {
    const group = pairs.filter(
      (r) => r.strategy === strategy && r.fixture === fixture,
    );
    const warm = group.filter((r) => !r.firstEdit);
    assert.equal(warm.length, fixture === "large" ? 20 : 5);
    const row = {
      strategy,
      fixture,
      warmPairs: warm.length,
      first: {},
      warm: {},
    };
    for (const mode of ["baseline", "experimental"]) {
      const get = (rr, key) => rr.map((r) => r[mode][key]);
      const first = group.find((r) => r.firstEdit)[mode];
      row.first[mode] = {
        totalMs: first.totalMs,
        maxGapMs: first.maxGapMs,
        sampledRssBytes: first.sampledRssBytes,
        processHighWaterRssBytes: first.processHighWaterRssBytes,
      };
      row.warm[mode] = {
        totalMs: stats(get(warm, "totalMs")),
        maxGapMs: stats(get(warm, "maxGapMs")),
        sampledRssBytes: stats(get(warm, "sampledRssBytes")),
        processHighWaterRssBytes: stats(get(warm, "processHighWaterRssBytes")),
        timerIntervalsMs: stats(warm.flatMap((r) => r[mode].gaps)),
        hashSlicesMs: stats(warm.flatMap((r) => r[mode].hashing.slices)),
        snapshotCopyMs: stats(warm.map((r) => r[mode].hashing.snapshotCopyMs)),
        maxSnapshotCopyMs: stats(
          warm.map((r) => r[mode].hashing.maxSnapshotCopyMs),
        ),
        nativeFullfsyncMs: stats(
          warm.map((r) =>
            r[mode].native.reduce((a, d) => a + d.fullfsyncMs, 0),
          ),
        ),
      };
      const gaps = warm.flatMap((r) => r[mode].gaps);
      row.warm[mode].gapCounts = Object.fromEntries(
        [10, 50, 100, 500, 1000].map((ms) => [
          "above" + ms,
          gaps.filter((g) => g > ms).length,
        ]),
      );
    }
    row.paired = {
      latencyDeltaMs: stats(
        warm.map((r) => r.experimental.totalMs - r.baseline.totalMs),
      ),
      gapDeltaMs: stats(
        warm.map((r) => r.experimental.maxGapMs - r.baseline.maxGapMs),
      ),
      lowerGapPairs: warm.filter(
        (r) => r.experimental.maxGapMs < r.baseline.maxGapMs,
      ).length,
      slowerSavePairs: warm.filter(
        (r) => r.experimental.totalMs > r.baseline.totalMs,
      ).length,
    };
    row.gapReductionFraction =
      1 -
      row.warm.experimental.maxGapMs.median / row.warm.baseline.maxGapMs.median;
    row.latencyIncreaseFraction =
      row.warm.experimental.totalMs.median / row.warm.baseline.totalMs.median -
      1;
    row.highWaterIncreaseFraction =
      row.warm.experimental.processHighWaterRssBytes.max /
        row.warm.baseline.processHighWaterRssBytes.max -
      1;
    summary.push(row);
  }
const large = summary.find(
  (s) => s.strategy === "staged" && s.fixture === "large",
);
const compact = (r) => ({
  strategy: r.strategy,
  fixture: r.fixture,
  bytes: r.bytes,
  iteration: r.iteration,
  firstEdit: r.firstEdit,
  order: r.order,
  outputSha256: r.baseline.outputSha256,
  readCounts: r.baseline.readCounts,
  nativeSequence: r.baseline.native.map(({ stage, bytes, flushes }) => ({
    stage,
    bytes,
    flushes,
  })),
  ...Object.fromEntries(
    ["baseline", "experimental"].map((mode) => [
      mode,
      {
        totalMs: r[mode].totalMs,
        ipcMs: r[mode].ipcMs,
        mainMs: r[mode].mainMs,
        maxGapMs: r[mode].maxGapMs,
        sampledRssBytes: r[mode].sampledRssBytes,
        processHighWaterRssBytes: r[mode].processHighWaterRssBytes,
        gaps: stats(r[mode].gaps),
        hashSlices: stats(r[mode].hashing.slices),
        hashes: r[mode].hashing.hashes,
        snapshotBytes: r[mode].hashing.snapshotBytes,
        snapshotCopyMs: r[mode].hashing.snapshotCopyMs,
        maxSnapshotCopyMs: r[mode].hashing.maxSnapshotCopyMs,
      },
    ]),
  ),
});
const result = {
  phase: "2F.3",
  date: "2026-12-02",
  host: {
    cpu: os.cpus()[0].model,
    logicalCpus: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    architecture: os.arch(),
    kernel: os.release(),
    driverNode: process.version,
  },
  provenance: rows.find((r) => r.event === "provenance"),
  fixtures: rows.filter((r) => r.event === "fixture"),
  runtimes: rows.filter((r) => r.event === "runtime"),
  method: {
    largeWarmPairsPerStrategy: 20,
    smallWarmPairsPerStrategy: 5,
    totalSaves: pairs.length * 2,
    timerMs: 5,
    sliceBytes: 512 * 1024,
    storage:
      "Internal owned APFS and a disposable noowners APFS image backed by internal storage",
    percentiles:
      "Linear interpolation; warm-only. Timer intervals include ordinary scheduling. Hash slices exclude private snapshot copying and yield waiting.",
    memory:
      "Per-save timer-sampled RSS can miss blocked-turn allocations. Cumulative process high-water includes workers/native, excludes renderer/GPU; GC and retained allocations vary.",
  },
  acceptance: {
    stagedMedianGapReductionAtLeast50Percent: large.gapReductionFraction >= 0.5,
    hashSliceP99Under10ms: large.warm.experimental.hashSlicesMs.p99 < 10,
    priorF2SuggestedLatencyLimit5Percent: large.latencyIncreaseFraction <= 0.05,
    priorF2SuggestedHighWaterLimit10Percent:
      large.highWaterIncreaseFraction <= 0.1,
  },
  summary,
  pairs: pairs.map(compact),
  completed,
};
const rounded = (x) =>
  typeof x === "number"
    ? Math.round(x * 1e6) / 1e6
    : Array.isArray(x)
      ? x.map(rounded)
      : x && typeof x === "object"
        ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, rounded(v)]))
        : x;
await writeFile(
  process.argv[3],
  JSON.stringify(rounded(result), null, 2) + "\n",
);
console.log(
  JSON.stringify(
    {
      acceptance: result.acceptance,
      summary: summary.map((s) => ({
        strategy: s.strategy,
        fixture: s.fixture,
        baselineSaveMs: s.warm.baseline.totalMs.median,
        experimentalSaveMs: s.warm.experimental.totalMs.median,
        baselineGapMs: s.warm.baseline.maxGapMs.median,
        experimentalGapMs: s.warm.experimental.maxGapMs.median,
        sliceP99: s.warm.experimental.hashSlicesMs.p99,
        latencyIncrease: s.latencyIncreaseFraction,
        memoryIncrease: s.highWaterIncreaseFraction,
      })),
    },
    null,
    2,
  ),
);
