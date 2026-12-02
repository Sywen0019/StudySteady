import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { runPython } from "./backend-fixture.mjs";

test("SQLite backup and restore capture committed WAL data and refuse to overwrite a destination", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studysteady-backup-"));
  const source = join(directory, "source.sqlite");
  const target = join(directory, "backup.sqlite");
  const restored = join(directory, "restored.sqlite");
  const db = new Database(source);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE records (value TEXT NOT NULL); INSERT INTO records VALUES ('学习记录');");
    const run = () => runPython(["-m", "server", "backup", target], {
      env: { ...process.env, STUDYSTEADY_DB_PATH: source },
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const copy = new Database(target, { readonly: true });
    try { assert.equal(copy.prepare("SELECT value FROM records").get().value, "学习记录"); }
    finally { copy.close(); }
    assert.notEqual(run().status, 0);

    const restore = () => runPython(["-m", "server", "restore", target, restored]);
    const result = restore();
    assert.equal(result.status, 0, result.stderr);
    const recovery = new Database(restored, { readonly: true });
    try { assert.equal(recovery.prepare("SELECT value FROM records").get().value, "学习记录"); }
    finally { recovery.close(); }
    assert.notEqual(restore().status, 0);
  } finally {
    db.close();
    for (const path of [source, target, restored]) {
      for (const suffix of ["", "-wal", "-shm"]) await rm(path + suffix, { force: true });
    }
    await rmdir(directory);
  }
});
