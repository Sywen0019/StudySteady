import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { startBackend } from "./backend-fixture.mjs";

// 由协调者构建后执行：node tests/learning-brief-sync.e2e.mjs
const backend = await startBackend();
const browser = await chromium.launch({ headless: true });
const aContext = await browser.newContext();
const bContext = await browser.newContext();
const guestContext = await browser.newContext();
const doc = { id: "brief-test-doc", version: "v1", title: "Python 公开材料", url: "https://blog.python.org/example", source_id: "python", source_name: "Python Blog", published_at: null, topics: ["python"], reading_minutes: 5, paragraphs: [{ id: "1", text: "Python is a language." }], summary: { status: "unconfigured" } };
async function setup(context) {
  await context.route("**/api/v1/briefs/catalog", (route) => route.fulfill({ json: { sources: [], documents: [doc] } }));
  return context.newPage();
}
async function signIn(page, register) {
  await page.goto(`${backend.origin}/projects`);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill("brief_sync_student");
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  try { await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 }); }
  catch (error) { console.error("账号状态：", await dialog.innerText()); throw error; }
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}
async function synced(page) {
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}
try {
  const a = await setup(aContext);
  const b = await setup(bContext);
  const guest = await setup(guestContext);
  await signIn(a, true);
  await a.goto(`${backend.origin}/briefs`);
  await a.getByRole("button", { name: "简报偏好" }).click();
  await a.getByLabel("主题", { exact: false }).first().fill("python");
  await a.getByRole("button", { name: "保存偏好" }).click();
  await a.getByRole("heading", { name: doc.title }).waitFor();
  await synced(a);
  await a.evaluate(() => navigator.serviceWorker.ready);
  await a.reload();
  await a.waitForFunction(() => !!navigator.serviceWorker.controller);
  await a.getByRole("heading", { name: doc.title }).waitFor();
  await aContext.setOffline(true);
  await a.getByRole("button", { name: "收藏", exact: true }).click();
  await a.getByRole("button", { name: "加入计划" }).click();
  const editor = a.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByRole("button", { name: "创建任务" }).click();
  await editor.waitFor({ state: "hidden" });
  await a.reload();
  await a.getByRole("button", { name: "资料库" }).click();
  await a.getByRole("heading", { name: doc.title }).waitFor();
  await aContext.setOffline(false);
  await synced(a);
  await signIn(b, false);
  await b.goto(`${backend.origin}/briefs`);
  await b.getByRole("button", { name: "资料库" }).click();
  await b.getByRole("heading", { name: doc.title }).waitFor({ timeout: 20000 });
  await b.getByRole("button", { name: "查看任务" }).click();
  await b.getByRole("dialog", { name: "编辑学习任务" }).waitFor();
  await guest.goto(`${backend.origin}/briefs`);
  await guest.getByRole("button", { name: "资料库" }).click();
  assert.equal(await guest.getByRole("heading", { name: doc.title }).count(), 0, "游客不应看到账号收藏");
  // 旧版及新增字段备份都走游客正常导入入口，默认不覆盖普通设置。
  await guest.goto(`${backend.origin}/settings`);
  const legacy = { version: 1, projects: [], sessions: [], tasks: [{ id: "old-task", title: "旧版备份任务", description: "", projectId: "", dueDate: "", priority: "medium", status: "todo", estimatedMinutes: 30, createdAt: "2026-01-01T00:00:00.000Z", completedAt: null }], settings: { name: "同学", dailyGoal: 120, focusMinutes: 25, theme: "light" } };
  async function importBackup(backup) {
    await guest.locator('input[type="file"]').setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup)) });
    const preview = guest.getByRole("dialog", { name: "预览导入数据" });
    await preview.waitFor();
    await preview.getByRole("button", { name: "确认追加导入" }).click();
    await preview.waitFor({ state: "hidden", timeout: 20000 });
  }
  await importBackup(legacy);
  const rich = { ...legacy, tasks: [{ ...legacy.tasks[0], id: "source-task", title: "来源备份任务", source: { document_id: doc.id, version: doc.version, url: doc.url } }], settings: { ...legacy.settings, brief: { preferences: { topics: ["python"], sources: [], excludeWords: [], projectTopics: {} }, days: {}, feedback: { [doc.id]: { favorite: true } }, documents: [doc] } } };
  await importBackup(rich);
  await guest.goto(`${backend.origin}/briefs`);
  await guest.getByRole("button", { name: "资料库" }).click();
  await guest.getByRole("heading", { name: doc.title }).waitFor();
  await guest.getByRole("button", { name: "查看任务" }).click();
  await guest.getByRole("dialog", { name: "编辑学习任务" }).waitFor();
  console.log("PASS 简报账号同步、离线重试、任务来源、游客隔离及备份导入");
} finally {
  await aContext.close();
  await bContext.close();
  await guestContext.close();
  await browser.close();
  await backend.close();
}
