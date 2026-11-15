import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";

test("SQLite backup captures committed WAL data and refuses to overwrite a destination", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studysteady-backup-"));
  const source = join(directory, "source.sqlite");
  const target = join(directory, "backup.sqlite");
  const db = new Database(source);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE records (value TEXT NOT NULL); INSERT INTO records VALUES ('学习记录');");
    const run = () => spawnSync(process.execPath, [resolve("scripts/copy-sqlite.mjs"), "backup", target], {
      env: { ...process.env, STUDYSTEADY_DB_PATH: source }, encoding: "utf8",
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const copy = new Database(target, { readonly: true });
    try { assert.equal(copy.prepare("SELECT value FROM records").get().value, "学习记录"); }
    finally { copy.close(); }
    assert.notEqual(run().status, 0);
  } finally {
    db.close();
    for (const file of [source, `${source}-wal`, `${source}-shm`, target, `${target}-wal`, `${target}-shm`]) await rm(file, { force: true });
    await rmdir(directory);
  }
});
