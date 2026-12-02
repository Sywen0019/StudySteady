import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { startBackend } from "./backend-fixture.mjs";

// 协调者构建后运行：node tests/learning-brief-conflict.e2e.mjs
const backend = await startBackend();
const browser = await chromium.launch({ headless: true });
const aContext = await browser.newContext();
const bContext = await browser.newContext();
const doc = { id: "a".repeat(64), version: "b".repeat(64), title: "Python 冲突测试资料", url: "https://blog.python.org/example", source_id: "python", source_name: "Python Blog", topics: ["python"], reading_minutes: 5, paragraphs: [{ id: "1", text: "Python is a language." }], summary: { status: "unconfigured" } };
async function pageFor(context) {
  await context.route("**/api/v1/briefs/catalog", (route) => route.fulfill({ json: { sources: [], documents: [doc] } }));
  return context.newPage();
}
async function signIn(page, register) {
  await page.goto(`${backend.origin}/projects`);
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await dialog.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await dialog.getByLabel("用户名").fill("brief_conflict_student");
  await dialog.getByLabel("密码", { exact: true }).fill("secure-password-123");
  await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 20000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}
async function account(page) {
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  return page.getByRole("dialog", { name: "账号与学习空间" });
}
async function synced(page) {
  const dialog = await account(page);
  await dialog.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
}
async function createDraft(page, title) {
  await page.getByRole("button", { name: "加入计划" }).click();
  const editor = page.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByLabel("任务名称").fill(title);
  await editor.getByRole("button", { name: "创建任务" }).click();
  await editor.waitFor({ state: "hidden" });
}
async function chooseConflict(page, title) {
  const dialog = await account(page);
  await dialog.getByText("有冲突待处理", { exact: false }).waitFor({ timeout: 30000 });
  await dialog.getByRole("button", { name: "查看同步冲突" }).click();
  await dialog.getByRole("button", { name: /任务.*待处理/ }).first().click();
  await dialog.locator("label.conflict-choice").filter({ hasText: title }).locator('input[type="radio"]').check();
  await dialog.getByRole("button", { name: "保留所选版本" }).click();
  await dialog.getByRole("button", { name: "返回列表", exact: true }).waitFor({ state: "hidden" });
  await dialog.getByRole("button", { name: "关闭弹窗" }).click();
  await synced(page);
}
try {
  const a = await pageFor(aContext);
  const b = await pageFor(bContext);
  await signIn(a, true);
  await a.goto(`${backend.origin}/briefs`);
  await a.getByRole("button", { name: "简报偏好" }).click();
  await a.getByLabel("主题", { exact: false }).first().fill("python");
  await a.getByRole("button", { name: "保存偏好" }).click();
  await a.getByRole("heading", { name: doc.title }).waitFor();
  await synced(a);
  await signIn(b, false);
  await b.goto(`${backend.origin}/briefs`);
  await b.getByRole("heading", { name: doc.title }).waitFor();
  await aContext.setOffline(true);
  await bContext.setOffline(true);
  await createDraft(a, "设备 A 的编辑");
  await createDraft(b, "设备 B 的编辑");
  await aContext.setOffline(false);
  await synced(a);
  await bContext.setOffline(false);
  await chooseConflict(b, "设备 B 的编辑");
  // 已选择本机编辑，服务器仍只有一条由 SHA-256 派生的任务。
  const tasks = backend.db.prepare("SELECT body FROM records WHERE entity = ? AND deleted = 0").all("tasks").map((row) => JSON.parse(row.body)).filter((task) => task.source?.document_id === doc.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, `brief-${doc.id}`);
  assert.equal(tasks[0].title, "设备 B 的编辑");
  await b.getByRole("button", { name: "查看任务" }).click();
  const editor = b.getByRole("dialog", { name: "编辑学习任务" });
  await editor.getByRole("button", { name: "删除任务" }).click();
  const confirm = b.getByRole("dialog", { name: "删除这项任务？" });
  await confirm.getByRole("button", { name: "删除任务" }).click();
  await confirm.waitFor({ state: "hidden" });
  await synced(b);
  await createDraft(b, "删除后重新创建");
  await chooseConflict(b, "删除后重新创建");
  const recovered = backend.db.prepare("SELECT body FROM records WHERE entity = ? AND deleted = 0").all("tasks").map((row) => JSON.parse(row.body)).filter((task) => task.source?.document_id === doc.id);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].title, "删除后重新创建");
  console.log("PASS 双设备同源冲突和已删除任务重建");
} finally {
  await aContext.close(); await bContext.close(); await browser.close(); await backend.close();
}
