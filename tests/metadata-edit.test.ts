import { reserveMetadataInput } from "../src/domain/metadata-budget";
import { MAX_FLAC_FILE_BYTES } from "../src/shared/flac-limits";
import { test, expect, vi } from "vitest";
import {
  mkdtemp,
  realpath,
  writeFile,
  readFile,
  rm,
  lstat,
  rename,
  mkdir,
  chmod,
} from "node:fs/promises";
import path from "node:path";
import { copyFileSync, lstatSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { Library } from "../src/domain/library";
import {
  editManagedFlac,
  MetadataUseGate,
  MetadataEditInterruption,
  recoverMetadataEdits,
} from "../src/domain/metadata-edit";
import { flacFixture, inspectFlac } from "./metadata-fixtures";
import * as managedCopy from "../src/domain/managed-copy";
import {
  validateManagedTrash,
  type MediaRoot,
} from "../src/domain/managed-copy";
import * as metadataPublication from "../src/domain/metadata-publication";
import { defaultState, type Track } from "../src/shared/types";

async function fixture(
  run: (f: {
    root: string;
    l: Library;
    t: Track;
    use: MetadataUseGate;
    before: Buffer;
    external: string;
    open: () => Promise<Library>;
    libraries: Library[];
  }) => Promise<void>,
  bytes = flacFixture(),
) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "rio-metadata-edit-")),
  );
  const libraries: Library[] = [];
  try {
    const external = path.join(root, "External.flac");
    await writeFile(external, bytes);
    const l = await Library.open(path.join(root, "Library"), {
      setupMediaRoot: true,
    });
    libraries.push(l);
    l.saveMediaSettings({ copyOnAdd: true, keepOrganized: false });
    const added = await l.add([external]);
    expect(added.errors).toEqual([]);
    const t = l.tracks()[0],
      use = new MetadataUseGate();
    use.setInUse(t.id, false);
    const before = await readFile(t.path),
      externalStat = await lstat(external);
    const open = async () => {
      const next = await Library.open(l.directory, { setupMediaRoot: true });
      libraries.push(next);
      return next;
    };
    await run({ root, l, t, use, before, external, open, libraries });
    expect(await readFile(external)).toEqual(bytes);
    expect((await lstat(external)).mtimeMs).toBe(externalStat.mtimeMs);
  } finally {
    for (const l of libraries) if (l.db.isOpen) l.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("managed FLAC title edit preserves identity/path/relationships/audio and updates current receipt without altering import provenance", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    l.favorite(t.id);
    const playlist = l.createPlaylist("Preserve", [t.id]);
    const state = {
      ...defaultState(),
      queue: [t.id],
      currentId: t.id,
      position: 3.5,
    };
    l.saveState(state);
    const provenance = l.db.prepare("SELECT * FROM managed_imports").all();
    const old = l.db
      .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
      .get(t.id);
    const result = await editManagedFlac(
      l,
      t.id,
      { title: { action: "set", value: "Edited title" } },
      { usage: use },
    );
    expect(result.status).toBe("committed");
    expect(l.tracks(t.id)[0]).toMatchObject({
      id: t.id,
      path: t.path,
      title: "Edited title",
      favorite: true,
      mediaRootId: t.mediaRootId,
      mediaRelativePath: t.mediaRelativePath,
    });
    expect(l.playlists()[0]).toEqual(playlist);
    expect(l.state()).toEqual(state);
    expect(l.db.prepare("SELECT * FROM managed_imports").all()).toEqual(
      provenance,
    );
    const current = l.db
      .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
      .get(t.id);
    expect(current.digest).not.toBe(old.digest);
    expect(current.inode).not.toBe(old.inode);
    expect(inspectFlac(await readFile(t.path)).audio).toEqual(
      inspectFlac(before).audio,
    );
    const root = l.db
      .prepare(
        "SELECT rootId AS id,path,device,inode FROM media_root_locations WHERE rootId=?",
      )
      .get(t.mediaRootId) as unknown as MediaRoot;
    await validateManagedTrash(l.db, root, t.id, t.path, t.mediaRelativePath);
    const phase = l.db.prepare("SELECT phase FROM metadata_edits").get().phase;
    expect(phase).toBe("done");
    l.close();
    const reopened = await open();
    expect(reopened.tracks(t.id)[0].title).toBe("Edited title");
    expect(reopened.state()).toEqual(state);
  });
});

test("each edit journals the digest of its own verified source revision", async () => {
  await fixture(async ({ l, t, use, before }) => {
    let source = before;
    for (const value of ["First revision", "Second revision"]) {
      const expectedDigest = createHash("sha256").update(source).digest("hex");
      await editManagedFlac(
        l,
        t.id,
        { title: { action: "set", value } },
        {
          usage: use,
          hooks: {
            at: async (phase, editId) => {
              if (phase !== "journal") return;
              const row = l.db
                .prepare("SELECT journal FROM metadata_edits WHERE id=?")
                .get(editId)!;
              const recorded = JSON.parse(String(row.journal));
              expect(recorded.originalSha256).toBe(expectedDigest);
              expect(recorded.receipt.digest).toBe(expectedDigest);
              expect(await readFile(t.path)).toEqual(source);
            },
          },
        },
      );
      const candidate = await readFile(t.path);
      expect(candidate).not.toEqual(source);
      expect(inspectFlac(candidate).audio).toEqual(inspectFlac(before).audio);
      source = candidate;
    }
  });
});

test.each(["journal", "staged", "published", "committed"] as const)(
  "interrupted %s edit recovers on Library.open",
  async (phase) => {
    await fixture(async ({ l, t, use, before, open }: any) => {
      await expect(
        editManagedFlac(
          l,
          t.id,
          { title: { action: "set", value: "Recovered title" } },
          {
            usage: use,
            hooks: {
              at: async (at) => {
                if (at === phase)
                  throw new MetadataEditInterruption(
                    "Simulated process interruption",
                  );
              },
            },
          },
        ),
      ).rejects.toThrow("Simulated");
      l.close();
      const reopened = await open();
      const edited = ["published", "committed"].includes(phase);
      expect(reopened.tracks(t.id)[0].title).toBe(
        edited ? "Recovered title" : t.title,
      );
      expect(
        reopened.db.prepare("SELECT phase FROM metadata_edits").get().phase,
      ).toBe(edited ? "done" : "aborted");
      if (!edited) expect(await readFile(t.path)).toEqual(before);
      const root = reopened.db
        .prepare(
          "SELECT rootId AS id,path,device,inode FROM media_root_locations WHERE rootId=?",
        )
        .get(t.mediaRootId) as unknown as MediaRoot;
      await validateManagedTrash(
        reopened.db,
        root,
        t.id,
        t.path,
        t.mediaRelativePath,
      );
    });
  },
);

const titlePatch = { title: { action: "set" as const, value: "New title" } };
const receipt = (l: Library, id: string) =>
  l.db.prepare("SELECT * FROM managed_file_receipts WHERE trackId=?").get(id)!;
const journal = (l: Library) =>
  l.db.prepare("SELECT * FROM metadata_edits ORDER BY createdAt DESC").get()!;
const workspace = (l: Library) => {
  const j = JSON.parse(String(journal(l).journal));
  return path.join(path.dirname(j.filename), j.record.workspace);
};

test("multiple supported fields use qualified set semantics and are visible after reopen", async () => {
  await fixture(async ({ l, t, use, open }: any) => {
    const patch: any = {};
    for (const [field, value] of Object.entries({
      title: "Title ü",
      artist: "Artist",
      album: "Album",
      albumArtist: "Owner",
      composer: "Composer",
      genre: "Jazz",
      year: 2025,
      trackNumber: 4,
      trackTotal: 15,
      discNumber: 3,
      discTotal: 5,
      bpm: 123,
      comments: "Notes\nLine 2",
    }))
      patch[field] = { action: "set", value };
    await editManagedFlac(l, t.id, patch, { usage: use });
    l.close();
    const reopened = await open();
    expect(reopened.tracks(t.id)[0]).toMatchObject({
      title: "Title ü",
      artist: "Artist",
      album: "Album",
      albumArtist: "Owner",
      composer: "Composer",
      genre: "Jazz",
      year: 2025,
      track: 4,
      trackTotal: 15,
      disc: 3,
      discTotal: 5,
      bpm: 123,
      comments: "Notes\nLine 2",
    });
  });
});

test("clear and preserve retain the existing writer semantics and display fallbacks", async () => {
  await fixture(async ({ l, t, use }: any) => {
    await editManagedFlac(
      l,
      t.id,
      {
        comments: { action: "clear" },
        composer: { action: "clear" },
        genre: { action: "preserve" },
        trackTotal: { action: "clear" },
      },
      { usage: use },
    );
    expect(l.tracks(t.id)[0]).toMatchObject({
      comments: "",
      composer: "",
      genre: t.genre,
      trackTotal: null,
      track: t.track,
    });
  });
});

test("preserve-only edit is a no-op with unchanged inode, bytes and receipts", async () => {
  await fixture(async ({ l, t, use, before }: any) => {
    const old = receipt(l, t.id);
    expect((await editManagedFlac(l, t.id, {}, { usage: use })).status).toBe(
      "no-change",
    );
    expect(receipt(l, t.id)).toEqual(old);
    expect(await readFile(t.path)).toEqual(before);
    expect(journal(l).phase).toBe("aborted");
  });
});

test("old import receipt cannot grant authority over edited bytes; reimport of original reuses edited track", async () => {
  await fixture(async ({ l, t, use, external }: any) => {
    const old = receipt(l, t.id);
    await editManagedFlac(l, t.id, titlePatch, { usage: use });
    const edited = receipt(l, t.id);
    expect((await l.add([external])).errors).toEqual([]);
    expect(l.tracks()).toHaveLength(1);
    expect(receipt(l, t.id)).toEqual(edited);
    l.db
      .prepare(
        "UPDATE managed_file_receipts SET digest=?,device=?,inode=? WHERE trackId=?",
      )
      .run(old.digest, old.device, old.inode, t.id);
    const root = l.db
      .prepare(
        "SELECT rootId AS id,path,device,inode FROM media_root_locations WHERE rootId=?",
      )
      .get(t.mediaRootId) as unknown as MediaRoot;
    await expect(
      validateManagedTrash(l.db, root, t.id, t.path, t.mediaRelativePath),
    ).rejects.toThrow(/receipt/);
  });
});

test.each([
  "referenced",
  "non-FLAC",
  "organized",
  "no receipt",
  "wrong inode",
  "wrong digest",
  "missing",
  "changed",
  "in-use",
  "unknown use",
  "no adapter",
  "pending import",
  "publication conflict",
  "artwork",
  "invalid patch",
  "unknown track",
  "invalid root",
] as const)(
  "rejects %s before publication without modifying any source",
  async (scenario) => {
    await fixture(async ({ l, t, use, before, root }: any) => {
      let patch: any = titlePatch,
        usage: any = use,
        id = t.id;
      switch (scenario) {
        case "referenced":
          l.db
            .prepare(
              "UPDATE track_locations SET kind='referenced',mediaRootId=NULL,relativePath=NULL WHERE trackId=?",
            )
            .run(t.id);
          break;
        case "non-FLAC":
          l.db.prepare("UPDATE tracks SET format='WAV' WHERE id=?").run(t.id);
          break;
        case "organized":
          l.saveMediaSettings({ keepOrganized: true });
          break;
        case "no receipt":
          l.db
            .prepare("DELETE FROM managed_file_receipts WHERE trackId=?")
            .run(t.id);
          break;
        case "wrong inode":
          l.db
            .prepare(
              "UPDATE managed_file_receipts SET inode='0' WHERE trackId=?",
            )
            .run(t.id);
          break;
        case "wrong digest":
          l.db
            .prepare(
              "UPDATE managed_file_receipts SET digest='bad' WHERE trackId=?",
            )
            .run(t.id);
          break;
        case "missing":
          await rename(t.path, path.join(root, "saved.flac"));
          break;
        case "changed":
          await writeFile(
            t.path,
            Buffer.concat([before, Buffer.from("external change")]),
          );
          break;
        case "in-use":
          use.setInUse(t.id, true);
          break;
        case "unknown use":
          usage = new MetadataUseGate();
          break;
        case "no adapter":
          usage = undefined;
          break;
        case "pending import":
          l.db
            .prepare(
              "UPDATE managed_imports SET status='ready' WHERE trackId=?",
            )
            .run(t.id);
          break;
        case "publication conflict":
          await mkdir(
            path.join(path.dirname(t.path), ".rio-publication-conflict"),
          );
          break;
        case "artwork":
          patch = { artwork: { action: "clear" } };
          break;
        case "invalid patch":
          patch = { title: { action: "set", value: 123 } };
          break;
        case "unknown track":
          id = "does-not-exist";
          use.setInUse(id, false);
          break;
        case "invalid root":
          l.db.prepare("UPDATE media_root_locations SET inode='0'").run();
          break;
      }
      const currentBytes =
        scenario === "missing" ? undefined : await readFile(t.path);
      await expect(editManagedFlac(l, id, patch, { usage })).rejects.toThrow();
      if (currentBytes) expect(await readFile(t.path)).toEqual(currentBytes);
      else
        expect(await readFile(path.join(root, "saved.flac"))).toEqual(before);
      expect(l.tracks(t.id)[0].title).toBe(t.title);
      if (["artwork", "in-use", "unknown use", "no adapter"].includes(scenario))
        expect(l.db.prepare("SELECT * FROM metadata_edits").all()).toEqual([]);
    });
  },
);

test("native staging refusal retains authoritative original", async () => {
  await fixture(async ({ l, t, use, before }: any) => {
    const parent = t.path,
      mode = (await lstat(parent)).mode & 0o777;
    try {
      await expect(
        editManagedFlac(l, t.id, titlePatch, {
          usage: use,
          hooks: {
            at: async (at) => {
              if (at === "journal") await chmod(parent, mode ^ 0o100);
            },
          },
        }),
      ).rejects.toThrow(/staging/);
    } finally {
      await chmod(parent, mode);
    }
    expect(await readFile(t.path)).toEqual(before);
    expect(journal(l).phase).toBe("aborted");
  });
});

test("tampered staged candidate fails verification, preserving original and owned recovery artifacts", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "candidate-staged")
              await writeFile(
                path.join(workspace(l), "slot"),
                "broken candidate",
              );
          },
        },
      }),
    ).rejects.toThrow();
    expect(await readFile(t.path)).toEqual(before);
    expect(journal(l).phase).toBe("recovery-required");
    const backup = path.join(workspace(l), "rollback");
    expect(await readFile(backup)).toEqual(before);
    expect(l.media(t.id)).toBeUndefined();
    l.close();
    const reopened = await open();
    expect(journal(reopened).phase).toBe("recovery-required");
    expect(await readFile(backup)).toEqual(before);
  });
});

test("late receipt change fails closed before exchange", async () => {
  await fixture(async ({ l, t, use, before }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "before-publish")
              l.db
                .prepare(
                  "UPDATE managed_file_receipts SET digest='changed' WHERE trackId=?",
                )
                .run(t.id);
          },
        },
      }),
    ).rejects.toThrow(/receipt/);
    expect(await readFile(t.path)).toEqual(before);
    expect(journal(l).phase).toBe("recovery-required");
  });
});

test("publication refusal preserves original plus independent rollback", async () => {
  await fixture(async ({ l, t, use, before }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "before-publish")
              await chmod(path.join(workspace(l), "slot"), 0o777);
          },
        },
      }),
    ).rejects.toThrow(/Publication/);
    expect(await readFile(t.path)).toEqual(before);
    expect(journal(l).phase).toBe("aborted");
    await expect(lstat(workspace(l))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("DB commit failure retains published candidate and rollback; restart completes atomic commit", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    const old = receipt(l, t.id);
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "published")
              l.db.exec(
                "CREATE TRIGGER fail_edit BEFORE UPDATE ON tracks BEGIN SELECT RAISE(ABORT,'injected commit failure'); END",
              );
          },
        },
      }),
    ).rejects.toThrow(/injected/);
    expect(l.tracks(t.id)[0].title).toBe(t.title);
    expect(receipt(l, t.id)).toEqual(old);
    expect(await readFile(path.join(workspace(l), "rollback"))).toEqual(before);
    expect(await readFile(t.path)).not.toEqual(before);
    expect(journal(l).phase).toBe("recovery-required");
    l.db.exec("DROP TRIGGER fail_edit");
    l.close();
    const reopened = await open();
    expect(reopened.tracks(t.id)[0].title).toBe("New title");
    expect(journal(reopened).phase).toBe("done");
  });
});

for (const strategy of ["staged", "in-place"] as const) {
  test
    .skipIf(strategy === "in-place" && process.platform !== "darwin")
    .each([
      "after verification",
      "during recovery",
      "after final check",
    ] as const)(
    "%s replacement during " + strategy + " never grants a receipt to the copy",
    async (boundary) => {
      const selection = vi
        .spyOn(metadataPublication, "selectMetadataPublication")
        .mockReturnValue(strategy);
      try {
        await fixture(async ({ l, t, use, before, open }) => {
          const oldReceipt = receipt(l, t.id);
          const retained = t.path + ".verified";
          let verifiedInode: string | undefined;
          const replaceWithCopy = () => {
            if (verifiedInode) return;
            renameSync(t.path, retained);
            verifiedInode = String(lstatSync(retained, { bigint: true }).ino);
            copyFileSync(retained, t.path);
          };
          const exec = l.db.exec.bind(l.db);
          if (boundary === "during recovery") {
            await expect(
              editManagedFlac(l, t.id, titlePatch, {
                usage: use,
                hooks: {
                  at: async (phase) => {
                    if (phase === "published")
                      throw new MetadataEditInterruption("after publication");
                  },
                },
              }),
            ).rejects.toThrow("after publication");
            expect(journal(l).phase).toBe("published");
          }
          // Inject inside the SQLite transaction boundary without a production
          // hook between the final pathname check and SQLite COMMIT.
          const fault = vi.spyOn(l.db, "exec").mockImplementation((sql) => {
            if (
              (boundary === "during recovery" && sql === "BEGIN IMMEDIATE") ||
              (boundary === "after final check" &&
                sql === "COMMIT" &&
                journal(l).phase === "committed")
            )
              replaceWithCopy();
            exec(sql);
          });
          try {
            if (boundary === "during recovery") await recoverMetadataEdits(l);
            else
              await expect(
                editManagedFlac(l, t.id, titlePatch, {
                  usage: use,
                  timing: (phase) => {
                    if (
                      boundary === "after verification" &&
                      phase === "verify-published"
                    )
                      replaceWithCopy();
                  },
                }),
              ).rejects.toThrow(
                boundary === "after verification"
                  ? /Verified metadata file identity changed before commit/
                  : /receipt/i,
              );
          } finally {
            fault.mockRestore();
          }
          expect(verifiedInode).toBeDefined();
          const copyInode = String((await lstat(t.path, { bigint: true })).ino);
          expect(copyInode).not.toBe(verifiedInode);
          const verifiedBytes = await readFile(retained);
          expect(await readFile(t.path)).toEqual(verifiedBytes);
          expect(inspectFlac(verifiedBytes).audio).toEqual(
            inspectFlac(before).audio,
          );
          const committed = boundary === "after final check";
          expect(receipt(l, t.id)).toEqual(
            committed
              ? {
                  ...oldReceipt,
                  inode: verifiedInode,
                  digest: createHash("sha256")
                    .update(verifiedBytes)
                    .digest("hex"),
                }
              : oldReceipt,
          );
          expect(l.tracks(t.id)[0].title).toBe(
            committed ? "New title" : t.title,
          );
          if (boundary === "during recovery")
            expect(journal(l).error).toContain(
              "Verified metadata file identity changed before commit",
            );
          if (strategy === "in-place") {
            if (boundary === "after verification") {
              expect(journal(l).phase).toBe("aborted");
              expect(journal(l).error).toContain("Locate File");
              expect(l.tracks(t.id)[0].missing).toBe(true);
            } else {
              const phase = committed ? "committed" : "recovery-required";
              expect(journal(l).phase).toBe(phase);
              expect(l.tracks(t.id)[0].missing).toBe(false);
              l.close();
              if (committed) {
                const unresolved = await open();
                expect(journal(unresolved).phase).toBe("committed");
                expect(receipt(unresolved, t.id)?.inode).toBe(verifiedInode);
                expect(unresolved.media(t.id)).toBeUndefined();
                expect(unresolved.tracks(t.id)[0].missing).toBe(false);
                expect(await readFile(t.path)).toEqual(verifiedBytes);
                unresolved.close();
              }
              await rename(retained, t.path);
              const reconciled = await open();
              expect(journal(reconciled).phase).toBe("done");
              expect(receipt(reconciled, t.id)?.inode).toBe(verifiedInode);
              expect(reconciled.tracks(t.id)[0]).toMatchObject({
                title: "New title",
                missing: false,
              });
            }
          } else {
            expect(journal(l).phase).toBe(
              committed ? "committed" : "recovery-required",
            );
            expect(await readFile(path.join(workspace(l), "rollback"))).toEqual(
              before,
            );
            if (boundary === "during recovery") {
              // Restore the actual published object, then exercise startup replay
              // and a subsequent edit through the normal coordinator.
              await rename(retained, t.path);
              l.close();
              const reopened = await open();
              expect(journal(reopened).phase).toBe("done");
              expect(receipt(reopened, t.id)?.inode).toBe(verifiedInode);
              expect(reopened.tracks(t.id)[0].title).toBe("New title");
              await expect(
                editManagedFlac(
                  reopened,
                  t.id,
                  { title: { action: "set", value: "Retry" } },
                  { usage: use },
                ),
              ).resolves.toMatchObject({ status: "committed" });
            }
          }
        });
      } finally {
        selection.mockRestore();
      }
    },
  );
}

for (const strategy of ["staged", "in-place"] as const) {
  test.skipIf(strategy === "in-place" && process.platform !== "darwin")(
    `SQLite COMMIT failure rolls back the verified receipt and leaves ${strategy} recovery retryable`,
    async () => {
      const selection = vi
        .spyOn(metadataPublication, "selectMetadataPublication")
        .mockReturnValue(strategy);
      try {
        await fixture(async ({ l, t, use, before, open }) => {
          const oldReceipt = receipt(l, t.id);
          // Let the receipt UPDATE run successfully. SQLite checks this constraint
          // only when COMMIT executes, including on immediate recovery.
          l.db.exec(`
            CREATE TABLE commit_parent (id INTEGER PRIMARY KEY);
            CREATE TABLE commit_child (
              parent INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED
            );
            CREATE TRIGGER fail_receipt_commit AFTER UPDATE ON managed_file_receipts
              BEGIN INSERT INTO commit_child VALUES (1); END;
          `);
          await expect(
            editManagedFlac(l, t.id, titlePatch, { usage: use }),
          ).rejects.toThrow(/FOREIGN KEY constraint failed/);
          expect(receipt(l, t.id)).toEqual(oldReceipt);
          expect(l.tracks(t.id)[0]).toMatchObject({
            title: t.title,
            missing: false,
          });
          expect(journal(l).phase).toBe("recovery-required");
          expect(l.media(t.id)).toBeUndefined();
          const candidate = await readFile(t.path);
          const published = await lstat(t.path, { bigint: true });
          expect(candidate).not.toEqual(before);
          if (strategy === "staged")
            expect(await readFile(path.join(workspace(l), "rollback"))).toEqual(
              before,
            );
          l.close();
          const pending = await open();
          expect(journal(pending).phase).toBe("recovery-required");
          expect(receipt(pending, t.id)).toEqual(oldReceipt);
          expect(pending.tracks(t.id)[0].missing).toBe(false);
          pending.db.exec(
            "DROP TRIGGER fail_receipt_commit; DROP TABLE commit_child; DROP TABLE commit_parent;",
          );
          pending.close();
          const reopened = await open();
          expect(journal(reopened).phase).toBe("done");
          expect(receipt(reopened, t.id)?.inode).toBe(String(published.ino));
          expect(reopened.tracks(t.id)[0]).toMatchObject({
            title: "New title",
            missing: false,
          });
          expect(await readFile(t.path)).toEqual(candidate);
        });
      } finally {
        selection.mockRestore();
      }
    },
  );
}

test("crash between cleanup and journal finalization resolves from committed receipt", async () => {
  await fixture(async ({ l, t, use, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "artifacts-cleaned")
              throw new MetadataEditInterruption("cleanup crash");
          },
        },
      }),
    ).rejects.toThrow(/cleanup crash/);
    expect(journal(l).phase).toBe("committed");
    l.close();
    const reopened = await open();
    expect(journal(reopened).phase).toBe("done");
    expect(reopened.tracks(t.id)[0].title).toBe("New title");
  });
});

test.each([
  ["malformed JSON", () => "{", /SyntaxError/],
  [
    "unsupported journal version",
    () => '{"version":2}',
    /Unsupported metadata journal/,
  ],
  [
    "missing publication record",
    (evidence: string) =>
      JSON.stringify({ ...JSON.parse(evidence), record: undefined }),
    /missing its publication record/,
  ],
] as const)(
  "committed edit stays pending across restarts with %s",
  async (_, corruptJournal, diagnostic) => {
    await fixture(async ({ l, t, use, open }) => {
      await expect(
        editManagedFlac(l, t.id, titlePatch, {
          usage: use,
          hooks: {
            at: async (phase) => {
              if (phase === "committed")
                throw new MetadataEditInterruption("after commit");
            },
          },
        }),
      ).rejects.toThrow("after commit");
      const committed = journal(l);
      expect(committed.phase).toBe("committed");
      const invalidJournal = corruptJournal(String(committed.journal));
      const committedReceipt = receipt(l, t.id);
      const published = await readFile(t.path);
      l.db
        .prepare("UPDATE metadata_edits SET journal=? WHERE id=?")
        .run(invalidJournal, committed.id!);
      l.close();
      for (let attempt = 0; attempt < 2; attempt++) {
        const reopened = await open();
        expect(journal(reopened)).toMatchObject({
          phase: "committed",
          journal: invalidJournal,
          error: expect.stringMatching(diagnostic),
        });
        expect(reopened.tracks(t.id)[0]).toMatchObject({
          title: "New title",
          missing: false,
        });
        expect(receipt(reopened, t.id)).toEqual(committedReceipt);
        expect(await readFile(t.path)).toEqual(published);
        expect(reopened.media(t.id)).toBeUndefined();
        await expect(
          editManagedFlac(reopened, t.id, titlePatch, { usage: use }),
        ).rejects.toThrow(/Resolve unfinished metadata edits/);
        reopened.close();
      }
    });
  },
);

test("staged/backup artifacts are excluded from explicit and ordinary import", async () => {
  await fixture(async ({ l, t, use, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "staged") throw new MetadataEditInterruption("pause");
          },
        },
      }),
    ).rejects.toThrow();
    await expect(l.add([t.path])).rejects.toThrow(/import/);
    l.close();
    const reopened = await open();
    const reserved = path.join(path.dirname(t.path), ".rio-metadata-backup");
    await mkdir(reserved);
    const file = path.join(reserved, "backup.flac");
    await writeFile(file, flacFixture());
    expect((await reopened.add([file])).added).toBe(0);
    await reopened.scan([path.dirname(t.path)]);
    expect(reopened.tracks()).toHaveLength(1);
  });
});

test("idle lease blocks playback acquisition and releases on failure", async () => {
  await fixture(async ({ l, t, use }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "journal") use.setInUse(t.id, true);
          },
        },
      }),
    ).rejects.toThrow(/locked/);
    use.setInUse(t.id, true);
    await expect(
      editManagedFlac(l, t.id, titlePatch, { usage: use }),
    ).rejects.toThrow(/in use/);
  });
});

test("schema-3 upgrade derives current authority only from existing completed import proofs", async () => {
  await fixture(async ({ l, t, open }: any) => {
    const old = receipt(l, t.id),
      provenance = l.db.prepare("SELECT * FROM managed_imports").all();
    l.db.exec(
      "DROP TABLE metadata_edits; DROP TABLE managed_file_receipts; ALTER TABLE tracks DROP COLUMN composer; ALTER TABLE tracks DROP COLUMN trackTotal; ALTER TABLE tracks DROP COLUMN discTotal; PRAGMA user_version=3;",
    );
    l.close();
    const next = await open();
    expect(next.db.prepare("PRAGMA user_version").get()!.user_version).toBe(4);
    expect(receipt(next, t.id)).toEqual(old);
    expect(next.db.prepare("SELECT * FROM managed_imports").all()).toEqual(
      provenance,
    );
  });
});

test("edited current receipt retains guarded deletion authority", async () => {
  await fixture(async ({ l, t, use, root }: any) => {
    await editManagedFlac(l, t.id, titlePatch, { usage: use });
    const removed = await l.deleteTracks(
      [l.tracks(t.id)[0]],
      async (filename: string) => {
        expect(filename).toBe(t.path);
        await rename(filename, path.join(root, "Disposable trash.flac"));
      },
    );
    expect(removed.failures).toEqual([]);
    expect(removed.removedIds).toEqual([t.id]);
    expect(l.db.prepare("SELECT * FROM managed_file_receipts").all()).toEqual(
      [],
    );
  });
});

test("relocating an edited library rebinds current receipt independently from original provenance", async () => {
  await fixture(async ({ l, t, use, root, libraries }: any) => {
    const { relocateLibrary } =
      await import("../src/domain/library-relocation");
    await editManagedFlac(l, t.id, titlePatch, { usage: use });
    const provenance = l.db.prepare("SELECT * FROM managed_imports").all();
    const destination = path.join(root, "Moved library"),
      pointer = path.join(root, "library.json");
    await mkdir(destination);
    await writeFile(pointer, JSON.stringify({ libraryPath: l.directory }));
    const result = await relocateLibrary(l, destination, pointer);
    libraries.push(result.library);
    expect(result.library.tracks(t.id)[0].title).toBe("New title");
    expect(
      result.library.db.prepare("SELECT * FROM managed_imports").all(),
    ).toEqual(provenance);
    const moved = result.library.tracks(t.id)[0],
      r = result.library.db
        .prepare(
          "SELECT rootId AS id,path,device,inode FROM media_root_locations WHERE rootId=?",
        )
        .get(t.mediaRootId) as unknown as MediaRoot;
    await validateManagedTrash(
      result.library.db,
      r,
      t.id,
      moved.path,
      moved.mediaRelativePath!,
    );
  });
});

test("malformed startup journal preserves original and blocks ambiguous target use", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "journal") throw new MetadataEditInterruption("crash");
          },
        },
      }),
    ).rejects.toThrow();
    l.db.exec("UPDATE metadata_edits SET journal='{broken'");
    l.close();
    const next = await open();
    expect(journal(next).phase).toBe("recovery-required");
    expect(await readFile(t.path)).toEqual(before);
    expect(next.media(t.id)).toBeUndefined();
  });
});

test("qualified writer preservation failure leaves authoritative file untouched", async () => {
  await fixture(
    async ({ l, t, use, before }: any) => {
      await expect(
        editManagedFlac(l, t.id, titlePatch, { usage: use }),
      ).rejects.toThrow(/preserv|field|comment/i);
      expect(await readFile(t.path)).toEqual(before);
      expect(l.tracks(t.id)[0].title).toBe(t.title);
      expect(journal(l).phase).toBe("aborted");
    },
    flacFixture({
      entries: [
        ["TITLE", "Original title"],
        ["lower_custom", "must retain exact spelling"],
      ],
    }),
  );
});

test("crash after abort cleanup but before terminal journal safely resolves original", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "staged") throw new MetadataEditInterruption("crash");
          },
        },
      }),
    ).rejects.toThrow();
    const { resumePublicationCleanup } =
      await import("../src/domain/publication");
    const record = JSON.parse(String(journal(l).journal)).record;
    const resumed = resumePublicationCleanup(record, "abort");
    if (!("lease" in resumed)) throw Error("Cannot resume abort fixture");
    try {
      expect(resumed.lease.syncPublication().status).toBe("synced");
      expect(resumed.lease.cleanupVerifiedArtifacts("abort").status).toBe(
        "cleaned",
      );
    } finally {
      resumed.lease.close();
    }
    l.close();
    const next = await open();
    expect(journal(next).phase).toBe("aborted");
    expect(await readFile(t.path)).toEqual(before);
    expect(next.media(t.id)?.path).toBe(t.path);
  });
});

test("recordless recovery never resolves over a changed current receipt", async () => {
  await fixture(async ({ l, t, use, before, open }: any) => {
    await expect(
      editManagedFlac(l, t.id, titlePatch, {
        usage: use,
        hooks: {
          at: async (at) => {
            if (at === "journal") throw new MetadataEditInterruption("crash");
          },
        },
      }),
    ).rejects.toThrow();
    l.db
      .prepare(
        "UPDATE managed_file_receipts SET inode='changed' WHERE trackId=?",
      )
      .run(t.id);
    l.close();
    const next = await open();
    expect(journal(next).phase).toBe("recovery-required");
    expect(await readFile(t.path)).toEqual(before);
  });
});

// Exercise the real native in-place writer on disposable local APFS files.
// Mounted noowners selection and the complete real UI path are covered by metadata-ui.
test
  .skipIf(process.platform !== "darwin")
  .each(["published", "committed", "live save"] as const)(
  "in-place recovery after %s preserves a single commit across reconciliation failures and restarts",
  async (boundary) => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    try {
      await fixture(async ({ l, t, use, before, open }) => {
        l.db.exec(`
          CREATE TABLE receipt_updates (trackId TEXT);
          CREATE TRIGGER count_receipt_updates AFTER UPDATE ON managed_file_receipts
            BEGIN INSERT INTO receipt_updates VALUES (NEW.trackId); END;
        `);
        const originalReceipt = receipt(l, t.id)!;
        const failReconciliation = () =>
          vi
            .spyOn(managedCopy, "validateCurrentManagedReceipt")
            .mockRejectedValue(new Error("injected reconciliation failure"));
        let reconcileFault: ReturnType<typeof failReconciliation> | undefined;
        let reopened: Library;
        let candidate: Buffer;
        let committedReceipt: typeof originalReceipt;
        try {
          await expect(
            editManagedFlac(l, t.id, titlePatch, {
              usage: use,
              hooks: {
                at: async (phase) => {
                  if (phase === boundary)
                    throw new MetadataEditInterruption(
                      "simulated interruption",
                    );
                  if (phase === "committed" && boundary === "live save")
                    reconcileFault = failReconciliation();
                },
              },
            }),
          ).rejects.toThrow(
            boundary === "live save"
              ? "injected reconciliation failure"
              : "simulated interruption",
          );
          expect(journal(l).phase).toBe(
            boundary === "published" ? "published" : "committed",
          );
          if (boundary === "live save") {
            expect(journal(l).error).toContain(
              "injected reconciliation failure",
            );
            expect(l.tracks(t.id)[0].missing).toBe(false);
          }
          candidate = await readFile(t.path);
          committedReceipt = {
            ...originalReceipt,
            digest: createHash("sha256").update(candidate).digest("hex"),
          };
          expect(committedReceipt.digest).not.toBe(originalReceipt.digest);
          reconcileFault ??= failReconciliation();
          l.close();
          for (let attempt = 0; attempt < 2; attempt++) {
            reopened = await open();
            expect(journal(reopened)).toMatchObject({
              phase: "committed",
              error: expect.stringContaining("injected reconciliation failure"),
            });
            expect(JSON.parse(String(journal(reopened).journal))).toMatchObject(
              {
                original: {
                  device: originalReceipt.device,
                  inode: originalReceipt.inode,
                },
                candidateSha256: committedReceipt.digest,
              },
            );
            expect(receipt(reopened, t.id)).toEqual(committedReceipt);
            expect(reopened.tracks(t.id)[0]).toMatchObject({
              id: t.id,
              path: t.path,
              title: "New title",
              missing: false,
            });
            expect(reopened.media(t.id)).toBeUndefined();
            expect(
              reopened.db.prepare("SELECT * FROM receipt_updates").all(),
            ).toEqual([{ trackId: t.id }]);
            reopened.close();
          }
        } finally {
          reconcileFault?.mockRestore();
        }
        reopened = await open();
        await recoverMetadataEdits(reopened);
        expect(journal(reopened)).toMatchObject({ phase: "done", error: null });
        expect(
          reopened.db.prepare("SELECT * FROM receipt_updates").all(),
        ).toEqual([{ trackId: t.id }]);
        expect(receipt(reopened, t.id)).toEqual(committedReceipt);
        expect(reopened.media(t.id)?.path).toBe(t.path);
        expect(await readFile(t.path)).toEqual(candidate);
        expect(inspectFlac(candidate).audio).toEqual(inspectFlac(before).audio);
      });
    } finally {
      selection.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "committed in-place recovery refuses matching file and receipt when they conflict with the journal",
  async () => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    try {
      await fixture(async ({ l, t, use, before, open }) => {
        const original = receipt(l, t.id)!;
        await expect(
          editManagedFlac(l, t.id, titlePatch, {
            usage: use,
            hooks: {
              at: async (phase) => {
                if (phase === "committed")
                  throw new MetadataEditInterruption("after commit");
              },
            },
          }),
        ).rejects.toThrow("after commit");
        const committed = receipt(l, t.id)!;
        const candidate = await readFile(t.path);
        const evidence = journal(l).journal;
        expect(candidate).not.toEqual(before);
        await writeFile(t.path, before);
        l.db
          .prepare("UPDATE managed_file_receipts SET digest=? WHERE trackId=?")
          .run(original.digest!, t.id);
        l.close();
        const conflicted = await open();
        expect(journal(conflicted)).toMatchObject({
          phase: "committed",
          journal: evidence,
          error: expect.stringContaining("receipt does not match"),
        });
        expect(conflicted.tracks(t.id)[0]).toMatchObject({
          title: "New title",
          missing: false,
        });
        expect(conflicted.media(t.id)).toBeUndefined();
        expect(receipt(conflicted, t.id)).toEqual(original);
        expect(await readFile(t.path)).toEqual(before);
        await writeFile(t.path, candidate);
        conflicted.db
          .prepare("UPDATE managed_file_receipts SET digest=? WHERE trackId=?")
          .run(committed.digest!, t.id);
        conflicted.close();
        const reopened = await open();
        expect(journal(reopened)).toMatchObject({ phase: "done", error: null });
        expect(receipt(reopened, t.id)).toEqual(committed);
        expect(reopened.media(t.id)?.path).toBe(t.path);
      });
    } finally {
      selection.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "in-place managed FLAC preserves identity, audio, references and reconciles a published interruption",
  async () => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    try {
      await fixture(async ({ l, t, use, before, open }: any) => {
        const inode = (await lstat(t.path)).ino;
        l.favorite(t.id);
        const playlist = l.createPlaylist("Preserve in-place", [t.id]);
        l.saveState({ ...defaultState(), queue: [t.id], currentId: t.id });
        const patch: any = {};
        for (const [key, value] of Object.entries({
          title: "Local title",
          artist: "Local artist",
          albumArtist: "Local album artist",
          album: "Local album",
          composer: "Composer",
          genre: "Jazz",
          year: 2026,
          trackNumber: 2,
          trackTotal: 12,
          discNumber: 1,
          discTotal: 2,
          bpm: 120,
          comments: "New comments",
        }))
          patch[key] = { action: "set", value };
        await editManagedFlac(l, t.id, patch, { usage: use });
        expect((await lstat(t.path)).ino).toBe(inode);
        expect(inspectFlac(await readFile(t.path)).audio).toEqual(
          inspectFlac(before).audio,
        );
        expect(l.tracks(t.id)[0]).toMatchObject({
          id: t.id,
          path: t.path,
          title: "Local title",
          artist: "Local artist",
          album: "Local album",
          year: 2026,
          track: 2,
          comments: "New comments",
          favorite: true,
        });
        expect(l.playlists()[0]).toEqual(playlist);
        expect(l.state()).toMatchObject({ queue: [t.id], currentId: t.id });
        await expect(
          editManagedFlac(
            l,
            t.id,
            { comments: { action: "clear" } },
            {
              usage: use,
              hooks: {
                at: async (phase) => {
                  if (phase === "published")
                    throw new MetadataEditInterruption("simulated stop");
                },
              },
            },
          ),
        ).rejects.toThrow("simulated stop");
        l.close();
        const reopened = await open();
        expect(reopened.tracks(t.id)[0]).toMatchObject({
          id: t.id,
          path: t.path,
          comments: "",
          missing: false,
        });

        expect(
          reopened.db
            .prepare(
              "SELECT phase FROM metadata_edits ORDER BY createdAt DESC LIMIT 1",
            )
            .get().phase,
        ).toBe("done");
      });
    } finally {
      selection.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "in-place stale path is rejected without touching replacement or redirecting writes",
  async () => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    try {
      await fixture(async ({ l, t, use, before }: any) => {
        const retained = t.path + ".retained";
        await expect(
          editManagedFlac(
            l,
            t.id,
            { title: { action: "set", value: "Refused" } },
            {
              usage: use,
              hooks: {
                at: async (phase) => {
                  if (phase === "before-publish") {
                    await rename(t.path, retained);
                    await writeFile(t.path, before);
                  }
                },
              },
            },
          ),
        ).rejects.toThrow(/identity|location|receipt/i);
        expect(await readFile(t.path)).toEqual(before);
        expect(await readFile(retained)).toEqual(before);
      });
    } finally {
      selection.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "partial in-place write fails visibly, preserves old receipt and permits Locate; startup does not adopt partial bytes",
  async () => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    const write = vi
      .spyOn(metadataPublication, "publishMetadataInPlace")
      .mockImplementation(() => {
        throw new Error("In-place metadata write failed: simulated I/O error");
      });
    try {
      await fixture(async ({ l, t, use, before, open }: any) => {
        const receipt = l.db
          .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
          .get(t.id);
        // The failure is raised after a physical partial write through the same inode.
        write.mockImplementation((target) => {
          writeFileSync(t.path, before.subarray(0, 32));
          throw new Error(
            "In-place metadata write failed: simulated I/O error",
          );
        });
        await expect(
          editManagedFlac(
            l,
            t.id,
            { title: { action: "set", value: "Not committed" } },
            { usage: use },
          ),
        ).rejects.toThrow(/In-place metadata write failed/);
        expect(l.tracks(t.id)[0].missing).toBe(true);
        expect(
          l.db
            .prepare("SELECT * FROM managed_file_receipts WHERE trackId=?")
            .get(t.id),
        ).toEqual(receipt);
        expect(
          l.db.prepare("SELECT phase,error FROM metadata_edits").get(),
        ).toMatchObject({
          phase: "aborted",
          error: expect.stringContaining("Locate File"),
        });
        expect(await readFile(t.path)).toEqual(before.subarray(0, 32));
        l.close();
        const reopened = await open();
        expect(reopened.tracks(t.id)[0].missing).toBe(true);
      });
    } finally {
      write.mockRestore();
      selection.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin").each(["before-publish", "partial"])(
  "startup handles in-place interruption at %s without guessing or pathname cleanup",
  async (boundary) => {
    const selection = vi
      .spyOn(metadataPublication, "selectMetadataPublication")
      .mockReturnValue("in-place");
    let write: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await fixture(async ({ l, t, use, before, open }: any) => {
        if (boundary === "partial")
          write = vi
            .spyOn(metadataPublication, "publishMetadataInPlace")
            .mockImplementation(() => {
              writeFileSync(t.path, before.subarray(0, 32));
              throw new MetadataEditInterruption(
                "simulated process interruption",
              );
            });
        await expect(
          editManagedFlac(
            l,
            t.id,
            { title: { action: "set", value: "Interrupted" } },
            {
              usage: use,
              hooks: {
                at: async (phase) => {
                  if (
                    boundary === "before-publish" &&
                    phase === "before-publish"
                  )
                    throw new MetadataEditInterruption(
                      "simulated process interruption",
                    );
                },
              },
            },
          ),
        ).rejects.toThrow("simulated process interruption");
        l.close();
        const reopened = await open();
        expect(
          reopened.db.prepare("SELECT phase FROM metadata_edits").get().phase,
        ).toBe("aborted");
        expect(reopened.tracks(t.id)[0].missing).toBe(boundary === "partial");
        expect(await readFile(t.path)).toEqual(
          boundary === "partial" ? before.subarray(0, 32) : before,
        );
      });
    } finally {
      write?.mockRestore();
      selection.mockRestore();
    }
  },
);

test("aggregate admission refuses before journaling or mutation and releases the playback/library lease", () =>
  fixture(async ({ l, t, use, before }) => {
    const releases = [
      reserveMetadataInput(MAX_FLAC_FILE_BYTES),
      reserveMetadataInput(MAX_FLAC_FILE_BYTES),
    ];
    try {
      await expect(
        editManagedFlac(
          l,
          t.id,
          { genre: { action: "set", value: "Budget retry" } },
          { usage: use },
        ),
      ).rejects.toThrow(/memory budget/);
      expect(await readFile(t.path)).toEqual(before);
      expect(l.scanning).toBe(false);
      expect(
        l.db.prepare("SELECT count(*) AS n FROM metadata_edits").get()!.n,
      ).toBe(0);
      use.acquireIdle(t.id).release();
    } finally {
      releases.forEach((release) => release());
    }
    await editManagedFlac(
      l,
      t.id,
      { genre: { action: "set", value: "Budget retry" } },
      { usage: use },
    );
    expect(l.tracks(t.id)[0].genre).toBe("Budget retry");
  }));
