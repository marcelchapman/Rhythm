// Existing regression suites against an isolated experimental app. No packaging.
import assert from "node:assert/strict";
import { mkdtemp, cp, symlink, readdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { applyCooperativeExperiment } from "./cooperative-publication.mjs";
const repo = fileURLToPath(new URL("../../", import.meta.url));
const root = await mkdtemp("/private/tmp/rio-cooperative-qualification-");
const run = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, {
      cwd: root,
      env: {
        ...process.env,
        RIO_EXECUTABLE: "",
        RIO_STABLE_PLAYBACK_SOURCES: "0",
      },
      stdio: "inherit",
    });
    p.on("error", reject);
    p.on("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `Qualification failed (${code ?? signal}): ${args.join(" ")}`,
            ),
          ),
    );
  });
try {
  for (const name of ["dist", "src", "tests", "scripts"])
    await cp(path.join(repo, name), path.join(root, name), { recursive: true });
  await cp(path.join(repo, "package.json"), path.join(root, "package.json"));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(root, "labs"));
  await mkdir(path.join(root, "node_modules"));
  for (const name of await readdir(path.join(repo, "node_modules"))) {
    if (name === "taglib-wasm")
      await cp(
        path.join(repo, "node_modules", name),
        path.join(root, "node_modules", name),
        { recursive: true },
      );
    else
      await symlink(
        path.join(repo, "node_modules", name),
        path.join(root, "node_modules", name),
      );
  }
  const proof = await applyCooperativeExperiment(root);
  console.log("RIO_COOPERATIVE_QUALIFICATION", JSON.stringify(proof));
  // Resolve all tested source domain/main/shared imports to this app's compiled
  // implementations, so mocks and the coordinator refer to the same modules.
  await writeFile(
    path.join(root, "research-vitest.config.mjs"),
    `
    export default {resolve:{alias:[{find:/^\\.\\.\\/src\\/(domain|main|shared)\\/(.*)$/,replacement:${JSON.stringify(root + "/dist/")}+"$1/$2"}]}};
  `,
  );
  const selected = process.argv.slice(2);
  const jobs = {
    digest: [
      path.join(repo, "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      ".",
      "--config",
      "research-vitest.config.mjs",
      "tests/metadata-edit.test.ts",
      "-t",
      "each edit journals the digest of its own verified source revision",
    ],
    metadataUnit: [
      path.join(repo, "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      ".",
      "--config",
      "research-vitest.config.mjs",
      "tests/metadata-edit.test.ts",
    ],
    unit: [
      path.join(repo, "node_modules/vitest/vitest.mjs"),
      "run",
      "--root",
      ".",
      "--config",
      "research-vitest.config.mjs",
      "--no-file-parallelism",
      "tests/metadata-edit.test.ts",
      "tests/publication.test.ts",
      "tests/metadata-publication.test.ts",
      "tests/playback-use.test.ts",
      "tests/stable-source.test.ts",
      "tests/metadata-editor.test.ts",
      "tests/inline-metadata.test.ts",
    ],
    native: [path.join(repo, "scripts/publication.mjs")],
    coordinator: [path.join(repo, "scripts/metadata-edit.mjs")],
    playback: [path.join(repo, "scripts/metadata-playback.mjs")],
    ui: [path.join(repo, "scripts/metadata-ui.mjs")],
    noowners: [path.join(repo, "scripts/metadata-ui.mjs"), "--noowners"],
    inline: [path.join(repo, "scripts/inline-metadata.mjs")],
    stable: [path.join(repo, "scripts/player-stable.mjs"), "--metadata"],
    stableNoowners: [
      path.join(repo, "scripts/player-stable.mjs"),
      "--metadata",
      "--volume",
      "noowners",
    ],
  };
  for (const key of selected.length
    ? selected
    : [
        "unit",
        "native",
        "coordinator",
        "playback",
        "ui",
        "noowners",
        "inline",
        "stable",
        "stableNoowners",
      ]) {
    assert(jobs[key], "Unknown qualification job");
    console.log("RIO_COOPERATIVE_JOB", key);
    await run(jobs[key]);
    console.log("RIO_COOPERATIVE_PASSED", key);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
