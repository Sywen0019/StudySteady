import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

const python = resolve(process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");

export function runPython(args, options = {}) {
  const result = spawnSync(python, ["-X", "utf8", ...args], { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

export function initializeDatabase(path) {
  const result = runPython([
    "-c", "import sys; from contextlib import closing; from server.database import open_database, migrate\nwith closing(open_database(sys.argv[1])) as db: migrate(db)",
    path,
  ]);
  if (result.status !== 0) throw new Error(result.stderr);
}

export function maintainDatabase(path, { now, dryRun } = {}) {
  const args = ["-m", "server", "maintain", "--db", path];
  if (now) args.push("--at", now.toISOString());
  if (dryRun) args.push("--dry-run");
  const result = runPython(args);
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

export function temporaryDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "studysteady-fastapi-"));
  const path = join(directory, "test.sqlite");
  return {
    path,
    dispose() {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
    disposeAfterProcess() {
      // Windows can retain SQLite handles briefly after process exit. Use asynchronous fs retries.
      return rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export async function startBackend({ dbPath, env = {} } = {}) {
  const temporary = dbPath ? null : temporaryDatabase();
  const path = dbPath ?? temporary.path;
  const child = spawn(python, ["-X", "utf8", "-m", "server", "serve", "--host", "127.0.0.1", "--port", "0"], {
    env: {
      ...process.env, NODE_ENV: "test", MAIL_MODE: "local", DEV_MAILBOX_PORT: "0",
      STUDYSTEADY_DB_PATH: path, TRUST_PROXY: "", ...env,
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((done) => child.once("close", done));
  let output = "";
  let db;
  async function close() {
    db?.close();
    db = undefined;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await temporary?.disposeAfterProcess();
  }
  try {
    const origin = await new Promise((ready, reject) => {
      const timeout = setTimeout(() => reject(new Error(`FastAPI 启动超时：${output}`)), 30_000);
      const collect = (chunk) => {
        output += chunk.toString();
        const match = output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          clearTimeout(timeout);
          ready(match[1]);
        }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.once("error", (error) => { clearTimeout(timeout); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timeout);
        reject(new Error(`FastAPI 已退出（${code}）：${output}`));
      });
    });
    try {
      const response = await fetch(`${origin}/api/v1/auth/session`);
      await response.arrayBuffer();
      if (!response.ok) throw new Error(`FastAPI 状态检查失败（${response.status}）：${output}`);
    } catch (error) {
      if (error.cause?.message !== "bad port") throw error;
      await close();
      return startBackend({ dbPath, env });
    }
    const mailbox = output.match(/(http:\/\/127\.0\.0\.1:\d+\/)\s*\r?\n/)?.[1];
    db = new Database(path, { fileMustExist: true, timeout: 5000 });
    return {
      origin, db, close,
      runMaintenance: () => maintainDatabase(path),
      async messages() {
        if (!mailbox) throw new Error(`未启动开发收件箱：${output}`);
        return (await fetch(`${mailbox}messages`)).json();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
