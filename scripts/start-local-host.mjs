import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, unlinkSync, createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = join(root, ".wrangler", "local-host");
const lockPath = join(runtime, "launcher.pid");
const site = "https://studysteady.pages.dev";
const local = "http://127.0.0.1:3001";
const children = new Set();
let ownsLock = false;
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  }
  if (ownsLock) unlinkSync(lockPath);
  process.exit(code);
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

function launch(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, windowsHide: true, ...options });
  children.add(child);
  child.once("close", () => children.delete(child));
  return child;
}

const npmCli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
function npm(args, input, capture = false) {
  return new Promise((resolveRun, reject) => {
    const child = launch(process.execPath, [npmCli, ...args], {
      stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : "inherit", "inherit"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolveRun(output);
      else reject(new Error("命令执行失败，请查看上方提示后重新启动。"));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const wrangler = (...args) => ["exec", "--yes", "--package=wrangler@4", "--", "wrangler", ...args];

async function reachable(origin) {
  try {
    const response = await fetch(`${origin}/api/v1/auth/session`, { signal: AbortSignal.timeout(5000) });
    return response.ok && Array.isArray((await response.json()).data);
  } catch {
    return false;
  }
}

async function fastApiReady() {
  try {
    const response = await fetch(`${local}/openapi.json`, { signal: AbortSignal.timeout(5000) });
    return response.ok && !!(await response.json()).paths?.["/auth/session"]?.get;
  } catch {
    return false;
  }
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(2000);
  }
  throw new Error(message);
}

async function main() {
  mkdirSync(runtime, { recursive: true });
  if (existsSync(lockPath)) {
    const previous = Number(readFileSync(lockPath, "utf8"));
    let running = false;
    if (Number.isSafeInteger(previous) && previous > 0) {
      try { process.kill(previous, 0); running = true; } catch {}
    }
    if (running) throw new Error("演示启动器已经运行，请使用原来的窗口。关闭原窗口后可以重新启动。");
    unlinkSync(lockPath);
  }
  closeSync(openSync(lockPath, "wx"));
  ownsLock = true;
  writeFileSync(lockPath, String(process.pid));

  // Windows 安装器的默认目录可能尚未进入当前终端的 PATH。
  const installedTunnel = join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "cloudflared", "cloudflared.exe");
  const cloudflared = process.env.CLOUDFLARED_PATH || (existsSync(installedTunnel) ? installedTunnel : "cloudflared");
  const version = spawnSync(cloudflared, ["--version"], { windowsHide: true, stdio: "ignore" });
  if (version.error || version.status !== 0) throw new Error("找不到 cloudflared，请安装后重试，或设置 CLOUDFLARED_PATH 为程序完整路径。");

  console.log("正在确认 Cloudflare 登录状态……");
  const identity = await npm(wrangler("whoami"), undefined, true);
  if (/not authenticated|not logged in/i.test(identity)) {
    console.log("请在浏览器中登录 Cloudflare 并允许授权。");
    await npm(wrangler("login"));
  }

  console.log("正在准备网页……");
  await npm(["run", "build"]);

  if (await fastApiReady()) {
    console.log("使用已经运行的本机 FastAPI 后端。");
  } else {
    if (await reachable(local)) throw new Error("3001 端口仍运行旧版后端，请先停止旧服务。");
    console.log("正在启动本机 FastAPI 后端……");
    const backend = launch("uv", ["run", "--locked", "python", "-X", "utf8", "-m", "server", "serve"], {
      env: { ...process.env, NODE_ENV: "development", MAIL_MODE: "local", HOST: "127.0.0.1", PORT: "3001" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(join(runtime, "backend.log"), { flags: "a" });
    backend.stdout.pipe(log, { end: false });
    backend.stderr.pipe(log, { end: false });
    backend.once("error", (error) => { console.error(error.message); stop(1); });
    backend.once("close", (code) => {
      log.end();
      if (!stopping) { console.error(`本机后端已停止（${code}），详情见 .wrangler/local-host/backend.log。`); stop(1); }
    });
    await waitUntil(fastApiReady, "本机后端启动失败，详情见 .wrangler/local-host/backend.log。");
  }

  console.log("正在连接 Cloudflare 隧道……");
  const tunnel = launch(cloudflared, ["tunnel", "--url", local], { stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(join(runtime, "tunnel.log"), { flags: "a" });
  let output = "";
  const collect = (chunk) => { output = (output + chunk.toString()).slice(-20000); log.write(chunk); };
  tunnel.stdout.on("data", collect);
  tunnel.stderr.on("data", collect);
  tunnel.once("error", (error) => { console.error(error.message); stop(1); });
  tunnel.once("close", (code) => {
    log.end();
    if (!stopping) { console.error(`隧道已停止（${code}），详情见 .wrangler/local-host/tunnel.log。`); stop(1); }
  });
  let address;
  await waitUntil(async () => {
    address = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
    return address && await reachable(address);
  }, "隧道连接超时，请检查网络。详情见 .wrangler/local-host/tunnel.log。");

  console.log("正在更新网站的后端地址……");
  await npm(wrangler("pages", "secret", "put", "BACKEND_ORIGIN", "--project-name", "studysteady"), `${address}\n`);
  console.log("正在发布网页……");
  await npm(wrangler("pages", "deploy", "dist", "--project-name", "studysteady", "--branch", "main", "--commit-dirty=true"));
  await waitUntil(() => reachable(site), "发布完成，但网站暂未连通。请检查网络后重新启动。");
  console.log(`\n演示已就绪，请打开 ${site}\n保持本窗口打开，按 Ctrl+C 停止本启动器运行的服务。`);
}

main().catch((error) => { console.error(`\n启动失败：${error.message}`); stop(1); });
