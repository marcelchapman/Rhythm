// Phase 2F.3. Baseline versus isolated cooperative publication proofs.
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
import { applyCooperativeExperiment } from "./cooperative-publication.mjs";
import { localMetadataVolume } from "../lib/local-metadata-volume.mjs";

const repo = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
}
const baseline = path.join(repo, "dist");
const smallPairs = Number(option("--small-pairs", "5"));
assert(Number.isInteger(smallPairs) && smallPairs > 0 && smallPairs <= 20);
const pairs = Number(option("--pairs", "20"));
assert(Number.isInteger(pairs) && pairs > 0 && pairs <= 100);
assert.equal(process.platform, "darwin");
const scratch = await realpath(await mkdtemp("/private/tmp/rio-cooperative-"));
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
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (event) => {
    if (event.type() === "error") errors.push(event.text());
  });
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
        const started = performance.now();
        globalThis.rioCooperativeMetrics = {
          hashes: 0,
          snapshotBytes: 0,
          snapshotCopyMs: 0,
          maxSnapshotCopyMs: 0,
          slices: [],
        };
        const gaps = [];
        let previous = started,
          maxGapMs = 0,
          sampledRssBytes = process.memoryUsage().rss;
        const timer = setInterval(() => {
          const now = performance.now();
          gaps.push(now - previous);
          maxGapMs = Math.max(maxGapMs, now - previous);
          previous = now;
          sampledRssBytes = Math.max(
            sampledRssBytes,
            process.memoryUsage().rss,
          );
        }, 5);
        try {
          return await original(...args); // Preserve the real event, sender/frame checks and handler.
        } finally {
          clearInterval(timer);
          gaps.push(performance.now() - previous);
          globalThis.cooperativeSaveMetrics = {
            maxGapMs: Math.max(maxGapMs, performance.now() - previous),
            gaps,
            hashing: globalThis.rioCooperativeMetrics,
            sampledRssBytes: Math.max(
              sampledRssBytes,
              process.memoryUsage().rss,
            ),
            processHighWaterRssBytes: process.resourceUsage().maxRSS * 1024,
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
  return { app, page, samples, lines, errors, ...config };
}
async function save(client, fixture, expectedStrategy, iteration) {
  const track = client.tracks.find((t) => t.title === fixture.label);
  assert(track);
  const cell = client.page.locator(
    `.song-row[data-track-id="${track.id}"] [data-cell-column="genre"]`,
  );
  await client.page.bringToFront();
  await cell.dblclick();
  const input = cell.locator(".inline-metadata-input");
  await input.waitFor();
  await expect(input).toBeEditable();
  const value = "Cooperative pair " + iteration;
  await input.fill(value);
  await expect(input).toHaveValue(value);
  await input.focus();
  await expect(input).toBeFocused();
  const from = client.samples.length;
  await input.press("Enter");
  try {
    await expect
      .poll(
        () =>
          client.samples.slice(from).filter((r) => r.layer === "RENDERER")
            .length,
        { timeout: 90000 },
      )
      .toBe(1);
  } catch (error) {
    console.error(
      "RESEARCH_SAVE_STATE",
      JSON.stringify({
        fixture: fixture.label,
        iteration,
        errors: client.errors,
        records: client.samples.slice(from),
        renderer: await client.page.evaluate(() => ({
          visibility: document.visibilityState,
          timing: window.rio.metadataTimingEnabled,
          body: document.body.innerText,
          active: document.activeElement?.outerHTML,
          inputs: [...document.querySelectorAll("input")].map((i) => ({
            value: i.value,
            disabled: i.disabled,
            html: i.outerHTML,
          })),
        })),
      }),
    );
    throw error;
  }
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
  const metrics = await client.app.evaluate(
    () => globalThis.cooperativeSaveMetrics,
  );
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
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  assert.equal(head, "2e5a01c243df90eb881eb100391b318b7a6ed255");
  const distributions = { baseline: await hashes(baseline) };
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
  for (const variant of ["baseline", "experimental"]) {
    const root = path.join(scratch, variant);
    await mkdir(root);
    await cp(
      variant === "baseline" ? baseline : path.join(repo, "dist"),
      path.join(root, "dist"),
      { recursive: true },
    );
    await cp(path.join(repo, "package.json"), path.join(root, "package.json"));
    await symlink(
      path.join(repo, "node_modules"),
      path.join(root, "node_modules"),
      "dir",
    );
    roots[variant] = root;
  }
  const provenance = await applyCooperativeExperiment(roots.experimental);
  distributions.experimental = await hashes(
    path.join(roots.experimental, "dist"),
  );
  const differences = Object.keys(distributions.experimental)
    .filter((k) => distributions.experimental[k] !== distributions.baseline[k])
    .sort();
  assert.deepEqual(differences, [
    "domain/metadata-edit.js",
    "domain/publication-cooperative.js",
    "research/cooperative-hash.mjs",
  ]);
  assert.deepEqual(
    await hashes(path.join(roots.baseline, "dist")),
    distributions.baseline,
  );
  emit({
    event: "provenance",
    head,
    ...provenance,
    warmLargePairs: pairs,
    warmSmallPairs: smallPairs,
    differences,
    nativeSha256: distributions.baseline["native/publication.node"],
    originalPublicationSha256: distributions.baseline["domain/publication.js"],
    workerSha256: distributions.baseline["domain/metadata-edit-worker.js"],
    sliceBytes: 512 * 1024,
    memoryScope:
      "Main process including workers/native; sampled per-save and cumulative high-water RSS; renderer/GPU excluded",
  });
  for (const strategy of ["staged", "in-place"]) {
    const clients = {};
    for (const variant of ["baseline", "experimental"]) {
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
        distributions[variant]["domain/metadata-edit.js"],
      );
    }
    emit({ event: "runtime", strategy, ...clients.baseline.runtime });
    for (const fixture of fixtures) {
      for (
        let iteration = 0;
        iteration <= (fixture.label === "large" ? pairs : smallPairs);
        iteration++
      ) {
        const order =
          iteration % 2
            ? ["experimental", "baseline"]
            : ["baseline", "experimental"];
        const result = {};
        for (const variant of order)
          result[variant] = await save(
            clients[variant],
            fixture,
            strategy,
            iteration,
          );
        assert.equal(
          result.baseline.outputSha256,
          result.experimental.outputSha256,
          "Byte-for-byte publication must match",
        );
        assert.deepEqual(
          result.baseline.readCounts,
          result.experimental.readCounts,
          "All independent read counts must match",
        );
        assert.deepEqual(
          result.baseline.native.map(({ stage, bytes, flushes }) => ({
            stage,
            bytes,
            flushes,
          })),
          result.experimental.native.map(({ stage, bytes, flushes }) => ({
            stage,
            bytes,
            flushes,
          })),
          "Native durability sequence must match",
        );
        assert.equal(
          result.experimental.hashing.hashes,
          strategy === "staged" ? 15 : 0,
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
    largeWarmPairsPerStrategy: pairs,
    smallWarmPairsPerStrategy: smallPairs,
    meetsSampleCount: pairs >= 20,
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
