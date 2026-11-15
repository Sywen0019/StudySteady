import Database from "better-sqlite3";
import { open, unlink } from "node:fs/promises";
import { resolve } from "node:path";

const [mode, ...args] = process.argv.slice(2);
const source = mode === "backup" ? (process.env.STUDYSTEADY_DB_PATH || "server/data/studysteady.sqlite") : args[0];
const target = mode === "backup" ? args[0] : args[1];
if (!["backup", "restore"].includes(mode) || !source || !target || resolve(source) === resolve(target)) {
  throw new Error("用法：npm run db:backup -- <备份文件>；或 npm run db:restore -- <备份文件> <新数据库文件>。");
}
// Refuse existing destinations so a backup or restore cannot overwrite user data.
const db = new Database(source, { readonly: true, fileMustExist: true });
let created = false;
try {
  const file = await open(target, "wx", 0o600);
  created = true;
  await file.close();
  await db.backup(target);
  console.log(`数据库副本已写入：${resolve(target)}`);
} catch (error) {
  if (created) await unlink(target).catch(() => {});
  throw error;
} finally {
  db.close();
}
