// Phase 2F.2. Timing-only attribution on generated, disposable FLACs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { _electron as electron } from "playwright";
import { expect } from "playwright/test";
import {
  block,
  commentBlock,
  inspectFlac,
} from "../../tests/metadata-fixtures.ts";
import { buildStallNative } from "./main-stall-native.mjs";
import { localMetadataVolume } from "../lib/local-metadata-volume.mjs";

const repo = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
}
const samplesPerMode = Number(option("--samples", "5"));
assert(
  Number.isInteger(samplesPerMode) &&
    samplesPerMode >= 1 &&
    samplesPerMode <= 20,
);
assert.equal(process.platform, "darwin");
const scratch = await realpath(await mkdtemp("/private/tmp/rio-main-stalls-"));
const output = [];
const apps = [];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const emit = (row) => {
  output.push(row);
  console.log(JSON.stringify(row));
};
let volume;
function decode(filename) {
  execFileSync(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-xerror", "-i", filename, "-f", "null", "-"],
    { stdio: "pipe" },
  );
}
async function hashes(directory) {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const result = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filename = path.join(entry.parentPath, entry.name);
    result[path.relative(directory, filename)] = sha(await readFile(filename));
  }
  return result;
}
async function launch(root, target, fixtures, name) {
  const app = await electron.launch({
    args: [root],
    env: {
      ...process.env,
      RIO_DATA_DIR: path.join(scratch, "Profile-" + name),
      RIO_METADATA_TIMING: "1",
      RIO_STABLE_PLAYBACK_SOURCES: "0",
    },
    timeout: 30000,
  });
  apps.push(app);
  const samples = [];
  const lines = createInterface({ input: app.process().stdout });
  lines.on("line", (line) => {
    const found = /^RIO_METADATA_(MAIN|NATIVE) (\{.*\})$/.exec(line);
    if (found) samples.push({ layer: found[1], ...JSON.parse(found[2]) });
  });
  const page = await app.firstWindow();
  page.on("console", (event) => {
    const found = /^RIO_METADATA_RENDERER (\{.*\})$/.exec(event.text());
    if (found) samples.push({ layer: "RENDERER", ...JSON.parse(found[1]) });
  });
  await page.waitForSelector("h1");
  const config = await app.evaluate(
    async (
      { app, dialog, Menu, ipcMain },
      { target, fixtures, expectedRoot },
    ) => {
      const assert = process.getBuiltinModule("assert/strict");
      const path = process.getBuiltinModule("path");
      const fs = process.getBuiltinModule("fs");
      assert.equal(app.isPackaged, false);
      assert.equal(app.getAppPath(), expectedRoot);
      const entry = path.join(app.getAppPath(), "dist/domain/library.js");
      const require = process.getBuiltinModule("module").createRequire(entry);
      const { Library } = require(entry);
      const l = await Library.open(path.join(target, "Library"), {
        setupMediaRoot: true,
      });
      const directory = l.directory;
      let tracks;
      try {
        l.saveMediaSettings({ copyOnAdd: true, keepOrganized: false });
        const added = await l.add(fixtures);
        assert.deepEqual(added.errors, []);
        l.saveState({ ...l.state(), view: "Songs", currentId: null });
        tracks = l.tracks();
      } finally {
        l.close();
      }
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [directory],
      });
      Menu.getApplicationMenu()
        .items.find((i) => i.label === "File")
        .submenu.items.find((i) => i.label === "Choose Library…")
        .click();
      const original = ipcMain._invokeHandlers.get("metadata:edit");
      assert.equal(typeof original, "function");
      ipcMain.removeHandler("metadata:edit");
      ipcMain.handle("metadata:edit", async (...args) => {
        const lab = globalThis.rioStallLab;
        const started = performance.now();
        const cpu = process.threadCpuUsage();
        let previous = started,
          maxGapMs = 0;
        const gaps = [];
        const tick = () => {
          const now = performance.now();
          const gap = {
            startMs: previous - started,
            endMs: now - started,
            gapMs: now - previous,
          };
          maxGapMs = Math.max(maxGapMs, gap.gapMs);
          if (gap.gapMs >= 20) gaps.push(gap);
          previous = now;
        };
        let timer;
        if (lab) lab.begin();
        else timer = setInterval(tick, 5);
        try {
          return await original(...args);
        } finally {
          let trace;
          if (lab) trace = lab.end();
          else {
            tick();
            clearInterval(timer);
          }
          const after = process.threadCpuUsage();
          globalThis.stallMetrics = {
            maxGapMs: trace?.maxGapMs ?? maxGapMs,
            wallMs: performance.now() - started,
            mainThreadCpuMs:
              (after.user + after.system - cpu.user - cpu.system) / 1000,
            processHighWaterRssBytes: process.resourceUsage().maxRSS * 1024,
            trace,
            gaps: trace?.gaps ?? gaps,
          };
        }
      });
      const coordinator = path.join(
        app.getAppPath(),
        "dist/domain/metadata-edit.js",
      );
      return {
        tracks: tracks.map(({ id, title, path }) => ({ id, title, path })),
        coordinatorSha256: process
          .getBuiltinModule("crypto")
          .createHash("sha256")
          .update(fs.readFileSync(coordinator))
          .digest("hex"),
        runtime: {
          node: process.versions.node,
          electron: process.versions.electron,
          platform: process.platform,
          arch: process.arch,
        },
      };
    },
    { target, fixtures: fixtures.map((f) => f.filename), expectedRoot: root },
  );
  await page
    .locator(`.song-row[data-track-id="${config.tracks[0].id}"]`)
    .waitFor();
  return { app, page, samples, lines, ...config };
}
async function save(client, fixture, expectedStrategy, iteration) {
  const track = client.tracks.find((t) => t.title === fixture.label);
  assert(track);
  const cell = client.page.locator(
    `.song-row[data-track-id="${track.id}"] [data-cell-column="genre"]`,
  );
  await cell.dblclick();
  const input = client.page.locator(".inline-metadata-input");
  await input.waitFor();
  await expect(input).toBeEditable();
  const value = "Stall sample " + iteration;
  await input.fill(value);
  const from = client.samples.length;
  await input.press("Enter");
  await expect
    .poll(
      () =>
        client.samples.slice(from).filter((r) => r.layer === "RENDERER").length,
      { timeout: 90000 },
    )
    .toBe(1);
  await expect
    .poll(
      () =>
        client.samples
          .slice(from)
          .filter((r) => r.layer === "MAIN" && r.operation === "edit").length,
    )
    .toBe(1);
  const records = client.samples.slice(from);
  const main = records.find(
    (r) => r.layer === "MAIN" && r.operation === "edit",
  );
  const renderer = records.find((r) => r.layer === "RENDERER");
  assert.equal(main.ok, true);
  assert.equal(renderer.ok, true);
  assert.equal(main.details.publication[0].strategy, expectedStrategy);
  await expect(cell).toHaveText(value);
  const reads = Object.fromEntries(
    Object.entries(main.details)
      .filter(([k]) =>
        /^(receipt-|source-read|published-read|publication-read)/.test(k),
      )
      .map(([k, v]) => [k, v.length]),
  );
  const bytes = await readFile(track.path);
  const file = inspectFlac(bytes);
  assert.equal(sha(file.audio), fixture.audio);
  const metrics = await client.app.evaluate(() => {
    const metrics = globalThis.stallMetrics;
    if (metrics.trace) {
      metrics.trace.gc = globalThis.rioStallLab.gcSince(
        metrics.trace.started,
        metrics.trace.started + metrics.trace.wallMs,
      );
      delete metrics.trace.started;
    }
    return metrics;
  });
  return {
    totalMs: renderer.wallMs,
    ipcMs: renderer.ipcMs,
    mainMs: main.wallMs,
    duplicateHashStageMs: main.details["source-journal-hash"][0].wallMs,
    ...metrics,
    outputSha256: sha(bytes),
    readCounts: reads,
    sourceReadBytes: main.details["source-read"][0].bytes,
    stages: main.stages,
    details: main.details,
    native: records.filter((r) => r.layer === "NATIVE"),
  };
}
try {
  const originalDistribution = await hashes(path.join(repo, "dist"));
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  const fixtures = [];
  for (const [label, seconds] of [
    ["small", 3],
    ["large", 180],
  ]) {
    const filename = path.join(scratch, label + ".flac");
    execFileSync("ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=color=pink:amplitude=0.35:r=48000:seed=17",
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=color=pink:amplitude=0.35:r=48000:seed=23",
      "-filter_complex",
      "amerge=inputs=2",
      "-t",
      String(seconds),
      "-c:a",
      "flac",
      "-sample_fmt",
      "s32",
      "-bits_per_raw_sample",
      "24",
      filename,
    ]);
    const parsed = inspectFlac(await readFile(filename));
    await writeFile(
      filename,
      Buffer.concat([
        Buffer.from("fLaC"),
        ...parsed.blocks.map((b, i) =>
          block(
            b.type,
            b.type === 4
              ? commentBlock([
                  ["TITLE", label],
                  ["GENRE", "Generated"],
                ])
              : b.body,
            i === parsed.blocks.length - 1,
          ),
        ),
        parsed.audio,
      ]),
    );
    decode(filename);
    const info = await lstat(filename, { bigint: true });
    fixtures.push({
      label,
      filename,
      bytes: Number(info.size),
      audio: sha(parsed.audio),
      digest: sha(await readFile(filename)),
      mtimeNs: info.mtimeNs,
    });
    emit({
      event: "fixture",
      label,
      bytes: Number(info.size),
      seconds,
      sha256: fixtures.at(-1).digest,
      independentlyDecoded: true,
    });
  }
  volume = await localMetadataVolume(scratch, "512m");
  const roots = {};
  for (const mode of ["control", "traced"]) {
    const root = path.join(scratch, mode);
    await mkdir(root);
    await cp(path.join(repo, "dist"), path.join(root, "dist"), {
      recursive: true,
    });
    await cp(path.join(repo, "package.json"), path.join(root, "package.json"));
    await symlink(
      path.join(repo, "node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    roots[mode] = root;
  }
  const tracedRoot = roots.traced;
  await mkdir(path.join(tracedRoot, "dist/research"));
  await cp(
    new URL("./main-stall-trace.mjs", import.meta.url),
    path.join(tracedRoot, "dist/research/main-stall-trace.mjs"),
  );
  async function edit(relative, modify) {
    const filename = path.join(tracedRoot, relative);
    await writeFile(filename, modify(await readFile(filename, "utf8")));
  }
  const replace = (text, before, after) => {
    assert.equal(
      text.split(before).length - 1,
      1,
      "Research JavaScript anchor changed",
    );
    return text.replace(before, after);
  };
  const traceImport =
    'import { trace, nativeFacade, traceMethods } from "../research/main-stall-trace.mjs";\n';
  await edit("dist/domain/publication.js", (text) => {
    text = traceImport + text;
    text = replace(
      text,
      "nativeBinding = createRequire(import.meta.url)(fileURLToPath(filename));",
      "nativeBinding = nativeFacade(createRequire(import.meta.url)(fileURLToPath(filename)));",
    );
    for (const name of [
      "probePublicationSupport",
      "openPublicationLease",
      "inspectInterruptedPublication",
      "resumePublicationCleanup",
    ]) {
      text = replace(
        text,
        "export function " + name + "(",
        "function researchOriginal_" + name + "(",
      );
      text +=
        "\nexport function " +
        name +
        '(...args) { return trace.sync("publication.' +
        name +
        '", () => researchOriginal_' +
        name +
        "(...args)); }\n";
    }
    text +=
      '\ntraceMethods(PublicationLease.prototype, ["inspectPublication", "exchangeAndObserve", "syncPublication", "cleanupVerifiedArtifacts", "close"], "lease.");\n';
    return text;
  });
  await edit("dist/domain/metadata-publication.js", (text) => {
    text = traceImport + text;
    for (const name of [
      "selectMetadataPublication",
      "publishMetadataInPlace",
    ]) {
      text = replace(
        text,
        "export function " + name + "(",
        "function researchOriginal_" + name + "(",
      );
      text +=
        "\nexport function " +
        name +
        '(...args) { return trace.sync("metadata.' +
        name +
        '", () => researchOriginal_' +
        name +
        "(...args)); }\n";
    }
    return text;
  });
  await edit("dist/main/main.js", (text) =>
    replace(
      text,
      "else\n                        stages[stage] = performance.now() - trace;",
      "else { stages[stage] = performance.now() - trace; globalThis.rioStallLab?.mark(stage); }",
    ),
  );
  const nativeProof = await buildStallNative(repo, tracedRoot);
  await edit("dist/native/publication-build.json", (text) =>
    JSON.stringify({
      ...JSON.parse(text),
      sha256: nativeProof.binarySha256,
      fingerprint: nativeProof.researchSourceSha256,
    }),
  );
  const tracedDistribution = await hashes(path.join(tracedRoot, "dist"));
  const differences = Object.keys(tracedDistribution)
    .filter((key) => tracedDistribution[key] !== originalDistribution[key])
    .sort();
  assert.deepEqual(differences, [
    "domain/metadata-publication.js",
    "domain/publication.js",
    "main/main.js",
    "native/publication-build.json",
    "native/publication.node",
    "research/main-stall-trace.mjs",
  ]);
  emit({
    event: "provenance",
    head,
    samplesPerMode,
    productionCodeUnchanged: true,
    temporaryDifferences: differences,
    nativeProof,
    sourceCoordinatorSha256: originalDistribution["domain/metadata-edit.js"],
    policy:
      "Timing-only forwarding, no checks or I/O removed; file buffers remain owned by the original coordinator/publisher",
  });
  for (const strategy of ["staged", "in-place"]) {
    const clients = {};
    for (const variant of ["control", "traced"]) {
      const target = path.join(
        strategy === "staged" ? scratch : volume.directory,
        strategy + "-" + variant,
      );
      clients[variant] = await launch(
        roots[variant],
        target,
        fixtures,
        strategy + "-" + variant,
      );
      assert.equal(
        clients[variant].coordinatorSha256,
        originalDistribution["domain/metadata-edit.js"],
      );
    }
    emit({ event: "runtime", strategy, ...clients.control.runtime });
    for (const fixture of fixtures) {
      for (let iteration = 0; iteration <= samplesPerMode; iteration++) {
        const order =
          iteration % 2 ? ["traced", "control"] : ["control", "traced"];
        const result = {};
        for (const variant of order)
          result[variant] = await save(
            clients[variant],
            fixture,
            strategy,
            iteration,
          );
        assert.equal(
          result.control.outputSha256,
          result.traced.outputSha256,
          "Byte-for-byte publication must match",
        );
        assert.deepEqual(
          result.control.readCounts,
          result.traced.readCounts,
          "All independent read counts must match",
        );
        assert.deepEqual(
          result.control.native.map(({ stage, bytes, flushes }) => ({
            stage,
            bytes,
            flushes,
          })),
          result.traced.native.map(({ stage, bytes, flushes }) => ({
            stage,
            bytes,
            flushes,
          })),
        );
        emit({
          event: "pair",
          strategy,
          fixture: fixture.label,
          bytes: fixture.bytes,
          iteration,
          firstEdit: iteration === 0,
          order,
          ...result,
        });
      }
      for (const client of Object.values(clients))
        decode(client.tracks.find((t) => t.title === fixture.label).path);
    }
    for (const client of Object.values(clients)) {
      await client.app.close();
      apps.splice(apps.indexOf(client.app), 1);
      client.lines.close();
    }
  }
  for (const fixture of fixtures) {
    assert.equal(sha(await readFile(fixture.filename)), fixture.digest);
    assert.equal(
      (await lstat(fixture.filename, { bigint: true })).mtimeNs,
      fixture.mtimeNs,
    );
  }
  emit({
    event: "completed",
    warmSamplesPerCell: samplesPerMode,

    byteIdentical: true,
    independentReadsPreserved: true,
    externalInputsUnchanged: true,
  });
  if (option("--output"))
    await writeFile(
      option("--output"),
      output.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
} finally {
  for (const app of apps) await app.close();
  if (volume) await volume.close();
  await rm(scratch, { recursive: true, force: true });
}
