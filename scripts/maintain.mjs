#!/usr/bin/env node
/**
 * 命令行数据维护作业（WP5）。
 *
 * 用法：
 *   node scripts/maintain.mjs [--dry-run] [--db <数据库文件>]
 *
 * - 默认数据库：STUDYSTEADY_DB_PATH，否则 server/data/studysteady.sqlite；
 * - --dry-run 只统计不写，用来先看清会删掉什么；
 * - 成功后向 stdout 输出 JSON 摘要，失败向 stderr 输出中文原因并以退出码 1 结束。
 *
 * 可以和服务端同时运行（WAL + busy_timeout），但会短暂持有写锁，建议放在低峰期的定时任务里。
 */
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runMaintenance } from "../server/maintenance.js";

const USAGE = "用法：node scripts/maintain.mjs [--dry-run] [--db <数据库文件>]";

function parseArguments(argv) {
  let dryRun = false;
  let dbPath = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--dry-run" || argument === "-n") { dryRun = true; continue; }
    if (argument === "--help" || argument === "-h") { console.log(USAGE); process.exit(0); }
    if (argument === "--db") {
      dbPath = argv[index + 1];
      index += 1;
      if (!dbPath) throw new Error(`--db 需要数据库文件路径。\n${USAGE}`);
      continue;
    }
    if (argument.startsWith("--db=")) { dbPath = argument.slice("--db=".length); continue; }
    throw new Error(`无法识别的参数：${argument}\n${USAGE}`);
  }
  return { dryRun, dbPath };
}

function retentionDaysFromEnvironment() {
  const raw = String(process.env.RETENTION_DAYS ?? "").trim();
  if (!raw) return undefined;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error(`RETENTION_DAYS 必须是 1–3650 的整数，当前为 ${raw}。`);
  return days;
}

try {
  const { dryRun, dbPath } = parseArguments(process.argv.slice(2));
  const file = resolve(dbPath || process.env.STUDYSTEADY_DB_PATH || "server/data/studysteady.sqlite");
  if (!existsSync(file)) throw new Error(`数据库文件不存在：${file}`);
  const retentionDays = retentionDaysFromEnvironment();
  const startedAt = Date.now();
  const db = new Database(file, { fileMustExist: true });
  let summary;
  try {
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    summary = runMaintenance(db, { dryRun, ...(retentionDays ? { retentionDays } : {}) });
  } finally {
    db.close();
  }
  console.log(JSON.stringify({ ok: true, db: file, elapsedMs: Date.now() - startedAt, ...summary }, null, 2));
} catch (error) {
  console.error(`数据维护失败：${error?.message || error}`);
  process.exitCode = 1;
}
