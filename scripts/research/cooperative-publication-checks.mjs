// Run with node --test after npm run build. All resources are disposable.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  mkdtemp,
  cp,
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSnapshotHasher } from "./cooperative-hash.mjs";
import { applyCooperativeExperiment } from "./cooperative-publication.mjs";
import { withPublicationFixture } from "../lib/publication-qualification.mjs";
import { flacFixture } from "../../tests/metadata-fixtures.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const digest = (b) => createHash("sha256").update(b).digest("hex");
let root, original, experimental, domain;
before(async () => {
  root = await mkdtemp("/private/tmp/rio-cooperative-tests-");
  await cp(path.join(repo, "dist"), path.join(root, "dist"), {
    recursive: true,
  });
  await cp(path.join(repo, "package.json"), path.join(root, "package.json"));
  await symlink(
    path.join(repo, "node_modules"),
    path.join(root, "node_modules"),
  );
  await applyCooperativeExperiment(root);
  original = await import(
    pathToFileURL(path.join(root, "dist/domain/publication.js"))
  );
  experimental = await import(
    pathToFileURL(path.join(root, "dist/domain/publication-cooperative.js"))
  );
  domain = createRequire(path.join(root, "package.json"));
});
afterEach(() => {
  delete globalThis.rioCooperativeProbe;
  delete globalThis.rioCooperativeMetrics;
});
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("snapshot hashing matches independent SHA-256 at empty, slice and offset boundaries", async () => {
  const hash = createSnapshotHasher(4 * 1024 * 1024);
  for (const n of [
    0,
    1,
    55,
    64,
    512 * 1024 - 1,
    512 * 1024,
    512 * 1024 + 1,
    3 * 1024 * 1024 + 17,
  ]) {
    const data = Buffer.alloc(n + 11);
    for (let i = 0; i < data.length; i++) data[i] = (i * 17 + 23) % 251;
    const image = data.subarray(7, 7 + n);
    assert.equal(await hash(image), digest(image));
  }
});
test("snapshot stays immutable when the original alias changes during yielding", async () => {
  const image = Buffer.alloc(2 * 1024 * 1024, 17),
    expected = digest(image);
  let ran = false;
  globalThis.rioCooperativeProbe = () => {
    if (!ran) {
      ran = true;
      image.fill(23);
    }
  };
  assert.equal(await createSnapshotHasher(image.length)(image), expected);
  assert(ran);
  assert.notEqual(digest(image), expected);
});
test("hashing yields to normal events and propagates cancellation without a digest", async () => {
  let ran = false;
  setImmediate(() => {
    ran = true;
  });
  await createSnapshotHasher(1024 * 1024)(Buffer.alloc(1024 * 1024));
  assert(ran);
  globalThis.rioCooperativeProbe = () => {
    throw new Error("Disposable cancellation");
  };
  await assert.rejects(
    createSnapshotHasher(16)(Buffer.alloc(16)),
    /Disposable cancellation/,
  );
});
test("shared buffers, oversized inputs and invalid budgets fail closed", async () => {
  const hash = createSnapshotHasher(16);
  await assert.rejects(hash(Buffer.alloc(17)), /bounded/);
  await assert.rejects(
    hash(new Uint8Array(new SharedArrayBuffer(16))),
    /non-shared/,
  );
  await assert.rejects(hash("not bytes"), /byte image/);
  assert.throws(() => createSnapshotHasher(16, 0), /budget/);
});

async function fixture(run) {
  await withPublicationFixture(original, async (f) => {
    const open = async (guard = () => {}) => {
      const result = await experimental.openCooperativePublicationLease(
        await f.options(),
        guard,
      );
      assert.equal(result.status, "ready", result.reason);
      f.leases.push(result.lease);
      return result.lease;
    };
    await run({ ...f, open });
  });
}
const once = (site, fn) => {
  let done = false;
  globalThis.rioCooperativeProbe = async (step) => {
    if (!done && step.site === site) {
      done = true;
      await fn(step);
    }
  };
  return () => assert(done, "Required cooperative boundary was not reached");
};
test("cooperative native publication preserves exact proofs, sync and cleanup", async () =>
  fixture(async (f) => {
    const lease = await f.open();
    assert.equal(lease.record.originalSha256, digest(f.original));
    assert.equal(lease.record.candidateSha256, digest(f.candidate));
    assert.equal(
      (await lease.exchangeAndObserve()).status,
      "exchanged-expected",
    );
    assert.equal(lease.syncPublication().status, "synced");
    assert.equal(
      (await lease.cleanupVerifiedArtifacts("committed")).status,
      "cleaned",
    );
    assert.deepEqual(await readFile(f.target), f.candidate);
  }));
test("candidate input mutation cannot change the snapshotted proposal", async () =>
  fixture(async (f) => {
    const expected = Buffer.from(f.candidate);
    const reached = once("opened-original", () => f.candidate.fill(0));
    const lease = await f.open();
    reached();
    assert.equal(lease.record.candidateSha256, digest(expected));
    assert.equal(
      (await lease.exchangeAndObserve()).status,
      "exchanged-expected",
    );
    assert.deepEqual(await readFile(f.target), expected);
    assert.equal(
      (await lease.cleanupVerifiedArtifacts("committed")).status,
      "cleaned",
    );
  }));
test("byte-identical replacement during opening is rejected by native preparation", async () =>
  fixture(async (f) => {
    const reached = once("opened-original", async () => {
      await rename(f.target, path.join(f.directory, "saved-original"));
      await writeFile(f.target, f.original);
    });
    const result = await experimental.openCooperativePublicationLease(
      await f.options(),
      () => {},
    );
    reached();
    assert.notEqual(result.status, "ready");
    assert.deepEqual(await readFile(f.target), f.original);
  }));
for (const change of ["target identity", "candidate bytes"]) {
  test(`${change} during pre-exchange hashing refuses publication`, async () =>
    fixture(async (f) => {
      const lease = await f.open();
      const reached = once("before-exchange.target", async () => {
        if (change === "target identity") {
          await rename(f.target, path.join(f.directory, "saved-original"));
          await writeFile(f.target, f.original);
        } else
          await writeFile(
            path.join(f.parent, lease.record.workspace, "slot"),
            flacFixture({ entries: [["TITLE", "Different candidate"]] }),
          );
      });
      assert.equal((await lease.exchangeAndObserve()).status, "no-change");
      reached();
      assert.deepEqual(await readFile(f.target), f.original);
      assert.equal(
        (await lease.cleanupVerifiedArtifacts("committed")).status,
        "cleanup-refused",
      );
    }));
}
test("authority revoked during hashing cannot enter native exchange", async () =>
  fixture(async (f) => {
    let allowed = true;
    const lease = await f.open(() => {
      if (!allowed) throw new Error("Disposable authority revoked");
    });
    const reached = once("before-exchange.target", () => {
      allowed = false;
    });
    const result = await lease.exchangeAndObserve();
    reached();
    assert.notEqual(result.status, "exchanged-expected");
    assert.deepEqual(await readFile(f.target), f.original);
    assert.equal(
      (await lease.cleanupVerifiedArtifacts("abort")).status,
      "cleaned",
    );
  }));
test("cleanup refuses a replacement made while proof hashing yields", async () =>
  fixture(async (f) => {
    const lease = await f.open();
    assert.equal(
      (await lease.exchangeAndObserve()).status,
      "exchanged-expected",
    );
    const slot = path.join(f.parent, lease.record.workspace, "slot");
    const reached = once("before-cleanup.target", async () => {
      await rename(slot, path.join(f.directory, "saved-slot"));
      await writeFile(slot, f.original);
    });
    assert.equal(
      (await lease.cleanupVerifiedArtifacts("committed")).status,
      "cleanup-refused",
    );
    reached();
    assert.deepEqual(await readFile(f.target), f.candidate);
    assert.deepEqual(await readFile(slot), f.original);
  }));
test("post-exchange hash failure retains evidence for the unmodified recovery adapter", async () =>
  fixture(async (f) => {
    const lease = await f.open(),
      record = lease.record;
    const reached = once("after-exchange.target", () => {
      throw new Error("Disposable post-exchange failure");
    });
    await assert.rejects(lease.exchangeAndObserve(), /post-exchange failure/);
    reached();
    delete globalThis.rioCooperativeProbe;
    assert.deepEqual(await readFile(f.target), f.candidate);
    lease.close();
    const observed = original.inspectInterruptedPublication(record);
    assert.equal(observed.target.sha256, record.candidateSha256);
    const resumed = original.resumePublicationCleanup(record, "committed");
    assert.equal(resumed.status, "ready");
    f.leases.push(resumed.lease);
    assert.equal(resumed.lease.syncPublication().status, "synced");
    assert.equal(
      resumed.lease.cleanupVerifiedArtifacts("committed").status,
      "cleaned",
    );
  }));

async function libraryFixture(run) {
  const { Library } = domain(path.join(root, "dist/domain/library.js"));
  const coordinator = domain(path.join(root, "dist/domain/metadata-edit.js"));
  const dir = await mkdtemp(path.join(root, "Library-case-"));
  const external = path.join(dir, "Generated.flac"),
    bytes = flacFixture();
  await writeFile(external, bytes);
  let library = await Library.open(path.join(dir, "Library"), {
    setupMediaRoot: true,
  });
  library.saveMediaSettings({ copyOnAdd: true, keepOrganized: false });
  assert.deepEqual((await library.add([external])).errors, []);
  const track = library.tracks()[0],
    gate = new coordinator.MetadataUseGate();
  gate.setInUse(track.id, false);
  const reopen = async () => {
    library.close();
    library = await Library.open(library.directory, { setupMediaRoot: true });
    return library;
  };
  try {
    await run({ library, track, gate, reopen, ...coordinator });
    assert.deepEqual(await readFile(external), bytes);
  } finally {
    delete globalThis.rioCooperativeProbe;
    if (library.db.isOpen) library.close();
  }
}
test("coordinator keeps conflicting edits and original-file playback excluded during yields", async () =>
  libraryFixture(async (f) => {
    const reached = once("before-exchange.target", async () => {
      assert.throws(() => f.gate.setInUse(f.track.id, true), /locked/);
      await assert.rejects(
        f.editManagedFlac(
          f.library,
          f.track.id,
          { genre: { action: "set", value: "Conflict" } },
          { usage: f.gate },
        ),
        /unfinished|locked/,
      );
      assert.equal(f.library.scanning, true);
    });
    assert.equal(
      (
        await f.editManagedFlac(
          f.library,
          f.track.id,
          { genre: { action: "set", value: "Cooperative" } },
          { usage: f.gate },
        )
      ).status,
      "committed",
    );
    reached();
    assert.equal(f.library.tracks()[0].id, f.track.id);
    assert.equal(f.library.tracks()[0].path, f.track.path);
    f.gate.setInUse(f.track.id, false);
  }));
test("restart recovery after a failed post-exchange hash commits forward once", async () =>
  libraryFixture(async (f) => {
    let failRecovery = false;
    const exec = f.library.db.exec.bind(f.library.db);
    f.library.db.exec = (sql) => {
      if (failRecovery && sql === "BEGIN IMMEDIATE")
        throw new Error("Disposable recovery commit failure");
      return exec(sql);
    };
    const reached = once("after-exchange.target", () => {
      failRecovery = true;
      throw new Error("Disposable hash failure");
    });
    await assert.rejects(
      f.editManagedFlac(
        f.library,
        f.track.id,
        { genre: { action: "set", value: "Recovered" } },
        { usage: f.gate },
      ),
      /hash failure/,
    );
    reached();
    delete globalThis.rioCooperativeProbe;
    assert.equal(
      f.library.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "recovery-required",
    );
    const next = await f.reopen();
    assert.equal(next.tracks()[0].genre, "Recovered");
    assert.equal(next.tracks()[0].id, f.track.id);
    assert.equal(
      next.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "done",
    );
    await f.recoverMetadataEdits(next);
    assert.equal(next.tracks()[0].genre, "Recovered");
  }));
for (const site of [
  "opened-original",
  "prepared.target",
  "before-exchange.target",
])
  test(`real playback shutdown drains the edit and prevents exchange after ${site}`, async () =>
    libraryFixture(async (f) => {
      const { PlaybackUse } = domain(
        path.join(root, "dist/main/playback-use.js"),
      );
      const use = new PlaybackUse();
      use.bindLibrary(f.library);
      use.allowOwner(1);
      const before = await readFile(f.track.path);
      const receipt = {
        ...f.library.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      };
      let shutdown,
        drained = false;
      const reached = once(site, async () => {
        assert.throws(() => use.blockNewUse(), /Finish/);
        shutdown = use.shutdown().then(() => {
          drained = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(
          drained,
          false,
          "Shutdown must wait for the coordinator's lease",
        );
      });
      try {
        await assert.rejects(
          f.editManagedFlac(
            f.library,
            f.track.id,
            { genre: { action: "set", value: "Must not publish" } },
            { usage: use.usageFor(f.library) },
          ),
        );
        reached();
        await shutdown;
        assert(drained);
        assert.deepEqual(await readFile(f.track.path), before);
        assert.deepEqual(
          {
            ...f.library.db
              .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
              .get(f.track.id),
          },
          receipt,
        );
        assert.equal(
          f.library.db.prepare("SELECT phase FROM metadata_edits").get().phase,
          "aborted",
        );
      } finally {
        await use.shutdown();
      }
    }));
test("pre-ready hash failure retains original receipt and fails closed on owned artifacts", async () =>
  libraryFixture(async (f) => {
    const before = await readFile(f.track.path);
    const receipt = {
      ...f.library.db
        .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
        .get(f.track.id),
    };
    const reached = once("prepared.target", () => {
      throw new Error("Disposable preparation hash failure");
    });
    await assert.rejects(
      f.editManagedFlac(
        f.library,
        f.track.id,
        { genre: { action: "set", value: "Not published" } },
        { usage: f.gate },
      ),
      /preparation hash failure/,
    );
    reached();
    delete globalThis.rioCooperativeProbe;
    assert.deepEqual(await readFile(f.track.path), before);
    assert.deepEqual(
      {
        ...f.library.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      },
      receipt,
    );
    assert.equal(
      f.library.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "recovery-required",
    );
    await assert.rejects(
      f.editManagedFlac(
        f.library,
        f.track.id,
        { genre: { action: "set", value: "Blocked" } },
        { usage: f.gate },
      ),
      /unfinished/,
    );
    const next = await f.reopen();
    assert.deepEqual(await readFile(f.track.path), before);
    assert.deepEqual(
      {
        ...next.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      },
      receipt,
    );
    assert.equal(
      next.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "recovery-required",
    );
  }));
test("post-commit cleanup hash failure preserves committed journal until restart", async () =>
  libraryFixture(async (f) => {
    let failRecovery = false;
    const exec = f.library.db.exec.bind(f.library.db);
    f.library.db.exec = (sql) => {
      if (failRecovery && sql === "BEGIN IMMEDIATE")
        throw new Error("Disposable post-commit recovery failure");
      return exec(sql);
    };
    let evidence;
    const reached = once("before-cleanup.target", () => {
      assert.equal(
        f.library.db.prepare("SELECT phase FROM metadata_edits").get().phase,
        "committed",
      );
      evidence = {
        ...f.library.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      };
      failRecovery = true;
      throw new Error("Disposable cleanup hash failure");
    });
    await assert.rejects(
      f.editManagedFlac(
        f.library,
        f.track.id,
        { genre: { action: "set", value: "Already committed" } },
        { usage: f.gate },
      ),
      /cleanup hash failure/,
    );
    reached();
    delete globalThis.rioCooperativeProbe;
    assert.equal(
      f.library.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "committed",
    );
    assert.equal(f.library.tracks()[0].missing, false);
    const next = await f.reopen();
    assert.equal(next.tracks()[0].genre, "Already committed");
    assert.deepEqual(
      {
        ...next.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      },
      evidence,
    );
    assert.equal(
      next.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      "done",
    );
    await f.recoverMetadataEdits(next);
    assert.deepEqual(
      {
        ...next.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(f.track.id),
      },
      evidence,
    );
  }));
test("forced process termination during post-exchange hashing recovers the durable staged record", async () => {
  const dir = await mkdtemp(path.join(root, "Crash-case-"));
  const child = `
    import {createRequire} from "node:module";
    import {writeFile} from "node:fs/promises";
    import {flacFixture} from ${JSON.stringify(pathToFileURL(path.join(repo, "tests/metadata-fixtures.ts")).href)};
    const req=createRequire(${JSON.stringify(path.join(root, "package.json"))});
    const {Library}=req(${JSON.stringify(path.join(root, "dist/domain/library.js"))});
    const {MetadataUseGate,editManagedFlac}=req(${JSON.stringify(path.join(root, "dist/domain/metadata-edit.js"))});
    const input=${JSON.stringify(path.join(dir, "Generated.flac"))};
    await writeFile(input,flacFixture());
    const l=await Library.open(${JSON.stringify(path.join(dir, "Library"))},{setupMediaRoot:true});
    l.saveMediaSettings({copyOnAdd:true,keepOrganized:false});await l.add([input]);
    const t=l.tracks()[0],gate=new MetadataUseGate();gate.setInUse(t.id,false);
    globalThis.rioCooperativeProbe=({site})=>{if(site==="after-exchange.target")process.kill(process.pid,"SIGKILL");};
    await editManagedFlac(l,t.id,{genre:{action:"set",value:"Crash recovery"}},{usage:gate});
    throw new Error("Required termination boundary was not reached");
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", child],
    { cwd: root, encoding: "utf8", timeout: 30000 },
  );
  assert.equal(result.signal, "SIGKILL", result.stderr);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(dir, "Library/rio.sqlite"));
  const row = db.prepare("SELECT phase,journal FROM metadata_edits").get();
  assert.equal(row.phase, "staged");
  const journal = JSON.parse(row.journal);
  db.close();
  const { Library } = domain(path.join(root, "dist/domain/library.js"));
  for (let i = 0; i < 2; i++) {
    const l = await Library.open(path.join(dir, "Library"), {
      setupMediaRoot: true,
    });
    try {
      assert.equal(l.tracks()[0].id, journal.trackId);
      assert.equal(l.tracks()[0].genre, "Crash recovery");
      const receipt = l.db
        .prepare("SELECT digest FROM managed_file_receipts WHERE trackId=?")
        .get(journal.trackId);
      assert.equal(receipt.digest, digest(await readFile(l.tracks()[0].path)));
      assert.equal(
        l.db.prepare("SELECT phase FROM metadata_edits").get().phase,
        "done",
      );
      assert.equal(
        l.db.prepare("SELECT count(*) AS n FROM metadata_edits").get().n,
        1,
      );
    } finally {
      l.close();
    }
  }
});
