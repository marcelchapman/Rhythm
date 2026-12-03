// Research only: copied into a disposable app, never imported by production.
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";

export function createSnapshotHasher(maxBytes, sliceBytes = 512 * 1024) {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(sliceBytes) ||
    sliceBytes < 1 ||
    sliceBytes > 1024 * 1024
  )
    throw new Error("Invalid cooperative hash budget.");
  return async (input, site = "proof") => {
    if (
      !(input instanceof Uint8Array) ||
      input.byteLength > maxBytes ||
      input.buffer instanceof SharedArrayBuffer
    )
      throw new Error("Require a bounded, non-shared byte image.");
    // This synchronous copy occurs before the first await. No alias to this
    // private image escapes, including through timing/probe callbacks.
    const started = performance.now();
    const image = Buffer.from(input);
    const copyMs = performance.now() - started;
    const metrics = globalThis.rioCooperativeMetrics;
    if (metrics) {
      metrics.hashes++;
      metrics.snapshotBytes += image.length;
      metrics.snapshotCopyMs += copyMs;
      metrics.maxSnapshotCopyMs = Math.max(metrics.maxSnapshotCopyMs, copyMs);
    }
    const hash = createHash("sha256");
    for (let at = 0; at < image.length; at += sliceBytes) {
      const end = Math.min(at + sliceBytes, image.length);
      const before = performance.now();
      hash.update(image.subarray(at, end));
      const wallMs = performance.now() - before;
      if (metrics) {
        if (metrics.slices.length >= 8192)
          throw new Error("Research slice budget exceeded.");
        metrics.slices.push(wallMs);
      }
      // Yield after the last update as well: consecutive proof hashes must not
      // coalesce with the next synchronous native operation in the same turn.
      await setImmediate();
      await globalThis.rioCooperativeProbe?.({
        site,
        offset: end,
        bytes: image.length,
      });
    }
    return hash.digest("hex");
  };
}
