// Strict, reviewable transformation of a copied baseline build. No src/ edits.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, cp } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const replace = (text, before, after) => {
  assert.equal(
    text.split(before).length - 1,
    1,
    "Cooperative experiment anchor changed: " + before,
  );
  return text.replace(before, after);
};
export function publicationVariant(original) {
  // Keep recovery on the original module. Derive only the live adapter and lease.
  const stop = "        resumePublicationCleanup(record, disposition) {";
  assert.equal(original.split(stop).length, 2);
  let text = original.slice(0, original.indexOf(stop)) + "    };\n}\n";
  text =
    'import { createSnapshotHasher } from "../research/cooperative-hash.mjs";\n' +
    'import { publicationNativeBinding } from "./publication.js";\n' +
    text;
  text = text
    .replace('import { createRequire } from "node:module";\n', "")
    .replace('import { fileURLToPath } from "node:url";\n', "")
    .replace(
      'import { createHash, randomUUID } from "node:crypto";',
      'import { randomUUID } from "node:crypto";',
    );
  text = replace(
    text,
    'const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");',
    "const sha = createSnapshotHasher(MAX_FLAC_FILE_BYTES);",
  );
  text = replace(
    text,
    "function inspection(raw) {",
    'async function inspection(raw, stage = "inspection") {',
  );
  text = replace(
    text,
    "const entry = ({ identity, data, error }) => ({",
    "const entry = async ({ identity, data, error }, role) => ({",
  );
  text = replace(
    text,
    "sha256: sha(data)",
    'sha256: await sha(data, stage + "." + role)',
  );
  for (const role of ["target", "slot", "rollback"])
    text = replace(
      text,
      `${role}: entry(raw.${role})`,
      `${role}: await entry(raw.${role}, "${role}")`,
    );
  text = replace(
    text,
    "    inspectPublication() {",
    '    async inspectPublication(stage = "lease-inspection") {',
  );
  text = replace(
    text,
    "return inspection(this.#binding.inspect(this.#handle));",
    "return await inspection(this.#binding.inspect(this.#handle), stage);",
  );
  text = replace(
    text,
    "    exchangeAndObserve() {",
    "    async exchangeAndObserve() {",
  );
  text = replace(
    text,
    "const before = this.inspectPublication(),",
    'const before = await this.inspectPublication("before-exchange"),',
  );
  text = replace(
    text,
    "raw.inspection ? inspection(raw.inspection) : undefined",
    'raw.inspection ? await inspection(raw.inspection, "after-exchange") : undefined',
  );
  text = replace(
    text,
    "    cleanupVerifiedArtifacts(disposition) {",
    "    async cleanupVerifiedArtifacts(disposition) {",
  );
  text = replace(
    text,
    "const observed = this.inspectPublication(),",
    'const observed = await this.inspectPublication("before-cleanup"),',
  );
  text = replace(
    text,
    "return this.#binding.cleanup(",
    "this.#check();\n        return this.#binding.cleanup(",
  );
  text = replace(
    text,
    "        openPublicationLease(options) {",
    "        async openPublicationLease(options) {\n            options = { ...options, expected: snapshot(options.expected), rootIdentity: snapshot(options.rootIdentity) };",
  );
  text = replace(
    text,
    "sha(opened.original)",
    'await sha(opened.original, "opened-original")',
  );
  text = replace(
    text,
    "observed = inspection(prepared)",
    'observed = await inspection(prepared, "prepared")',
  );
  text = replace(
    text,
    "observed.slot.sha256 !== sha(candidate)",
    'observed.slot.sha256 !== await sha(candidate, "candidate-check")',
  );
  text = replace(
    text,
    "candidateSha256: sha(candidate)",
    'candidateSha256: await sha(candidate, "candidate-record")',
  );
  text += `
// No native capability is transferred. Guards run synchronously immediately
// before open/prepare/exchange, after any cooperative scheduling above.
export async function openCooperativePublicationLease(options, assertAuthority) {
  const native = publicationNativeBinding(), binding = {};
  for (const name of Object.getOwnPropertyNames(native)) {
    const fn = native[name];
    binding[name] = typeof fn !== "function" ? fn : (...args) => {
      if (["open", "prepare", "exchange"].includes(name)) assertAuthority(name);
      return Reflect.apply(fn, native, args);
    };
  }
  return await createPublicationAdapter(binding).openPublicationLease(options);
}
`;
  return text;
}
export function coordinatorVariant(original) {
  let text =
    'import { openCooperativePublicationLease } from "./publication-cooperative.js";\n' +
    original;
  text = replace(
    text,
    "const opened = openPublicationLease({",
    "const opened = await openCooperativePublicationLease({",
  );
  const end = "candidate: prepared.candidate,\n        });";
  text = replace(
    text,
    end,
    `candidate: prepared.candidate,
        }, (operation) => {
            use.assertIdle();
            checkTrack(l, journal);
            if (operation === "exchange" && l.db.prepare("SELECT phase FROM metadata_edits WHERE id=?").get(id)?.phase !== "staged")
                throw new Error("Metadata edit journal changed before publication.");
        });`,
  );
  text = replace(
    text,
    "const published = leased.exchangeAndObserve();",
    "const published = await leased.exchangeAndObserve();",
  );
  // Recovery uses the original synchronous lease. Do not add an await on that
  // branch or change any recovery, transaction, journal or native operation.
  text = replace(
    text,
    "const result = lease.cleanupVerifiedArtifacts(disposition);",
    "const pendingCleanup = lease.cleanupVerifiedArtifacts(disposition);\n    const result = pendingCleanup instanceof Promise ? await pendingCleanup : pendingCleanup;",
  );
  return text;
}
export async function applyCooperativeExperiment(root) {
  const pub = path.join(root, "dist/domain/publication.js");
  const coordinator = path.join(root, "dist/domain/metadata-edit.js");
  const original = await readFile(coordinator, "utf8");
  await writeFile(
    path.join(root, "dist/domain/publication-cooperative.js"),
    publicationVariant(await readFile(pub, "utf8")),
  );
  await writeFile(coordinator, coordinatorVariant(original));
  await mkdir(path.join(root, "dist/research"), { recursive: true });
  await cp(
    new URL("./cooperative-hash.mjs", import.meta.url),
    path.join(root, "dist/research/cooperative-hash.mjs"),
  );
  return {
    baselineCoordinatorSha256: createHash("sha256")
      .update(original)
      .digest("hex"),
    experimentalCoordinatorSha256: createHash("sha256")
      .update(await readFile(coordinator))
      .digest("hex"),
  };
}
