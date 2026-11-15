import express from "express";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createApp } from "./app.js";
import { createMailer } from "./mail.js";
import { assertProductionConfig } from "./hardening.js";

const port = Number(process.env.PORT || 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT 无效。");
// 生产环境缺 SMTP / 使用开发邮箱或 HTTP 公共地址时，在打开数据库前就失败退出。
assertProductionConfig(process.env);
const dbPath = process.env.STUDYSTEADY_DB_PATH || resolve("server/data/studysteady.sqlite");
if (dbPath !== ":memory:") await mkdir(dirname(resolve(dbPath)), { recursive: true });
const mailer = await createMailer();
let application;
try {
  application = createApp({ dbPath, mailer });
} catch (error) {
  await mailer.close();
  throw error;
}
const { app, close } = application;
const dist = resolve("dist");
app.use(express.static(dist, { index: false }));
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path === "/api" || req.path.startsWith("/api/") || !req.accepts("html")) return next();
  res.sendFile(resolve(dist, "index.html"), (error) => { if (error) next(error); });
});
app.use((req, res) => {
  if (req.path === "/api" || req.path.startsWith("/api/")) {
    return res.status(404).type("application/problem+json").json({ type: "about:blank", title: "接口不存在", status: 404, code: "NOT_FOUND" });
  }
  res.status(404).send("页面不存在");
});
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(500).send("服务器暂时无法响应");
});
const server = app.listen(port, process.env.HOST || "127.0.0.1", () => {
  console.log(`StudySteady 服务已启动，端口 ${port}`);
  if (mailer.mailboxUrl) console.log(`本地开发收件箱：${mailer.mailboxUrl}`);
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close(async () => {
    await close();
    await mailer.close();
    process.exit(0);
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
