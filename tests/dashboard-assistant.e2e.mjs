import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium, expect } from "@playwright/test";
import { startBackend } from "./backend-fixture.mjs";

// Only the remote model is a test double. The browser uses the normal Vue and FastAPI entry points.
const calls = [];
const provider = createServer(async (request, response) => {
  assert.equal(request.url, "/v1/chat/completions");
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const prompt = JSON.parse(body.messages[1].content);
  calls.push(prompt);
  let section = { kind: "general", text: "先理解概念，再通过例题练习。" };
  if (prompt.question.includes("备份")) {
    const doc = prompt.site_guides.find((item) => item.id === "site-backup");
    section = { kind: "site", text: "在偏好设置中导出备份。", citations: [{
      document_id: doc.id, version: doc.version, paragraph_id: "1", quote: doc.paragraphs[0].text,
    }] };
  }
  if (prompt.confirmed_tasks) section = { kind: "personal", text: `先做「${prompt.confirmed_tasks[0].title}」的第一步。` };
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ status: "answered", sections: [section] }) } }] }));
});
await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
let browser, backend;
try {
  backend = await startBackend({ env: {
    STUDYSTEADY_LLM_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    STUDYSTEADY_LLM_MODEL: "dashboard-e2e-fixture",
    STUDYSTEADY_LLM_API_KEY: "local-test-placeholder",
  } });
  browser = await chromium.launch();
  const first = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const second = await browser.newContext();
  const a = await first.newPage(), b = await second.newPage();
  const errors = [];
  for (const page of [a, b]) page.on("pageerror", (error) => errors.push(error.message));
  const panel = (page) => page.getByRole("region", { name: "学习助手", exact: true });
  const user = "dashboard_assistant_e2e";
  const password = "dashboard-test-password";

  async function signIn(page, register) {
    await page.goto(backend.origin);
    await panel(page).getByRole("button", { name: "登录提问" }).click();
    const dialog = page.getByRole("dialog", { name: "账号与学习空间" });
    if (register) {
      await dialog.getByRole("button", { name: "返回", exact: true }).click();
      await dialog.getByRole("button", { name: "注册", exact: true }).click();
    }
    await dialog.getByLabel("用户名").fill(user);
    await dialog.getByLabel("密码", { exact: true }).fill(password);
    await dialog.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
    await expect(dialog.getByText(/已同步/)).toBeVisible();
    await dialog.getByRole("button", { name: "关闭弹窗" }).click();
  }
  async function send(page, text) {
    await panel(page).getByLabel("问题", { exact: true }).fill(text);
    await panel(page).getByRole("button", { name: "发送", exact: true }).click();
  }

  await a.goto(backend.origin);
  await expect(panel(a).getByRole("button", { name: "登录提问" })).toBeVisible();
  await expect(panel(a).getByLabel("问题", { exact: true })).toHaveCount(0);
  assert.equal(calls.length, 0);
  await signIn(a, true);
  await send(a, "图论应当怎么学？");
  await expect(panel(a).getByText("先理解概念，再通过例题练习。")).toBeVisible();
  await expect(panel(a).getByLabel("问题", { exact: true })).toBeFocused();
  await send(a, "StudySteady 在哪里可以备份？");
  await panel(a).getByText("查看依据 · 备份与恢复").click();
  await expect(panel(a).getByRole("link", { name: "打开备份与恢复" })).toHaveAttribute("href", "/settings");
  assert.equal(calls.at(-1).recent_context[0].question, "图论应当怎么学？");

  await a.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const editor = a.getByRole("dialog", { name: "添加学习任务" });
  await editor.getByLabel("任务名称").fill("复习离散数学");
  await editor.getByLabel("任务描述").fill("仅我可见的笔记");
  const savedTask = a.waitForResponse((response) => response.url().endsWith("/api/v1/tasks") && response.request().method() === "POST" && response.status() === 201);
  await editor.getByRole("button", { name: "创建任务", exact: true }).click();
  await savedTask;
  await panel(a).getByRole("button", { name: "今日待办", exact: true }).click();
  await expect(panel(a).getByText(/今日待办有 1 项/)).toBeVisible();
  assert.equal(calls.length, 2);

  await send(a, "帮我安排我的任务");
  await expect(panel(a).getByLabel("搜索本空间任务")).toBeFocused();
  await panel(a).getByLabel("复习离散数学", { exact: true }).check();
  await panel(a).getByRole("button", { name: "预览发送内容" }).click();
  await expect(panel(a).getByRole("button", { name: "确认发送" })).toBeFocused();
  await panel(a).getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(calls.length, 2, "预览和取消都不调用模型");
  await panel(a).getByRole("button", { name: "选择任务", exact: true }).click();
  await panel(a).getByLabel("复习离散数学", { exact: true }).check();
  await panel(a).getByRole("button", { name: "预览发送内容" }).click();
  await panel(a).getByRole("button", { name: "确认发送" }).click();
  await expect(panel(a).getByText("先做「复习离散数学」的第一步。", { exact: true })).toBeVisible();
  assert.deepEqual(Object.keys(calls.at(-1).confirmed_tasks[0]).sort(), ["dueDate", "estimatedMinutes", "status", "title"]);
  assert.ok(!JSON.stringify(calls.at(-1)).includes("仅我可见的笔记"));

  // Deliberately lose the history POST, then reload before retrying it.
  let failAppend = true;
  await first.route("**/api/v1/assistant/history", (route) => {
    if (route.request().method() === "POST" && failAppend) return route.abort();
    return route.continue();
  });
  await send(a, "关于递归，有什么复习办法？");
  await expect(panel(a).getByRole("button", { name: "重试同步" })).toBeVisible();
  assert.ok(!JSON.stringify(calls.at(-1)).includes("复习离散数学"));
  await a.reload();
  await expect(panel(a).getByText("关于递归，有什么复习办法？", { exact: true })).toBeVisible();
  await expect(panel(a).getByText("暂时无法同步对话。", { exact: true })).toBeVisible();
  const retried = a.waitForResponse((response) => response.url().endsWith("/api/v1/assistant/history") && response.request().method() === "POST" && response.status() === 204);
  failAppend = false;
  await a.evaluate(() => window.dispatchEvent(new Event("online")));
  await retried;
  await expect(panel(a).getByRole("button", { name: "重试同步" })).toHaveCount(0);

  await signIn(b, false);
  await expect(panel(b).getByText("关于递归，有什么复习办法？", { exact: true })).toBeVisible();
  await first.setOffline(true);
  await panel(a).getByRole("button", { name: "逾期任务", exact: true }).click();
  await expect(panel(a).getByText("本机缓存，可能尚未同步")).toBeVisible();
  await panel(b).getByRole("button", { name: "清空对话", exact: true }).click();
  await b.getByRole("dialog", { name: "清空对话？" }).getByRole("button", { name: "确认清空" }).click();
  await expect(panel(b).getByRole("log")).toHaveCount(0);
  await first.setOffline(false);
  await expect(panel(a).getByText("关于递归，有什么复习办法？", { exact: true })).toHaveCount(0);
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "移动端不应横向溢出");
  assert.deepEqual(errors, []);
  console.log("PASS 学习助手首页、账号、网站依据、任务预览取消和确认、离线重试、跨设备同步与清空");
} finally {
  await browser?.close();
  await backend?.close();
  await new Promise((resolve) => provider.close(resolve));
}
