import assert from "node:assert/strict";
import { chromium, expect as baseExpect } from "@playwright/test";

// Browser integration with explicitly synthetic public catalog and answers. Start
// npm run dev first (or set BASE_URL); real search/model calls are not exercised.
const baseURL = process.env.BASE_URL || "http://127.0.0.1:5173";
const expect = baseExpect.configure({ timeout: 10000 });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const quote = "Python is a programming language.";
const url = "https://blog.python.org/example";
const citation = { document_id: "doc1", version: "v1", paragraph_id: "1", quote, url };
const doc = {
  id: "doc1", version: "v1", title: "Python 官方资料验收样例", url,
  source_id: "python", source_name: "Python Blog", published_at: null,
  fetched_at: "2026-01-01T00:00:00Z", topics: ["python"], reading_minutes: 5,
  paragraphs: [{ id: "1", text: quote }],
  summary: { status: "ready", text: "Python 是一种编程语言。", claims: [{ text: "Python 是一种编程语言。", citations: [citation] }], model: "fixture-model", generated_at: "2026-01-01T00:00:00Z", cached: false },
};
const failedDoc = { ...doc, id: "doc2", version: "v2", title: "Python 摘要失败样例", url: "https://blog.python.org/failure", summary: { status: "failed", error: "模型调用失败", text: "", claims: [], model: null, generated_at: null } };
let catalogOffline = false;
const asks = [];
const accountHeaders = [];
await context.route("**/api/v1/briefs/catalog", async (route) => {
  if (catalogOffline) return route.abort("internetdisconnected");
  return route.fulfill({ json: { sources: [{ id: "python", name: "Python Blog", url }], documents: [doc, failedDoc] } });
});
await context.route("**/api/v1/briefs/ask", async (route) => {
  const request = route.request().postDataJSON();
  asks.push(request);
  accountHeaders.push(route.request().headers()["x-account-id"]);
  const web = request.allow_web;
  return route.fulfill({ json: web
    ? { status: "answered", claims: [{ text: "补充资料支持这个结论。", citations: [citation] }], gap: "", steps: ["local_search", "web_search", "answer"], search_results: [{ title: "官方搜索结果", url }] }
    : { status: "answered", claims: [{ text: "本地资料支持这个结论。", citations: [citation] }], gap: "", steps: ["local_search", "answer"], search_results: [] } });
});
async function guestData() {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("studysteady-local");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const item = db.transaction("spaces", "readonly").objectStore("spaces").get("guest");
      item.onsuccess = () => { const value = item.result?.data; db.close(); resolve(value); };
      item.onerror = () => { db.close(); reject(item.error); };
    };
  }));
}
try {
  await page.goto(baseURL, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: /学习简报/ }).first().click();
  await expect(page).toHaveURL(/\/briefs/);
  await page.getByRole("button", { name: "简报偏好", exact: true }).click();
  await page.getByLabel(/主题.*逗号分隔/).first().fill("python");
  await page.getByRole("button", { name: "保存偏好" }).click();
  await page.getByRole("button", { name: "刷新简报" }).click();
  const card = page.locator("article").filter({ hasText: doc.title }).first();
  await expect(card).toBeVisible();
  await expect(card.getByText("Python 是一种编程语言。", { exact: true }).first()).toBeVisible();
  const evidence = card.locator("details").first();
  await evidence.locator("summary").click();
  await expect(evidence.getByText(quote)).toBeVisible();
  await expect(card.locator(`a[href="${url}"]`).first()).toBeVisible();
  const failedCard = page.locator("article").filter({ hasText: failedDoc.title }).first();
  await expect(failedCard).toBeVisible();
  await expect(failedCard.getByText(/模型调用失败/)).toBeVisible();
  await expect(failedCard.locator(`a[href="${failedDoc.url}"]`).first()).toBeVisible();
  console.log("PASS R1–R3 从导航设置主题、查看模拟摘要和原文证据");

  const before = (await guestData()).tasks.length;
  await card.getByRole("button", { name: "加入计划" }).click();
  let dialog = page.getByRole("dialog", { name: "添加学习任务" });
  await expect(dialog.getByLabel("任务名称")).toHaveValue(doc.title);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal((await guestData()).tasks.length, before);
  await card.getByRole("button", { name: "加入计划" }).click();
  dialog = page.getByRole("dialog", { name: "添加学习任务" });
  // Both submits occur in the same event turn, exercising the save guard.
  await dialog.locator("form").evaluate((form) => { form.requestSubmit(); form.requestSubmit(); });
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await guestData()).tasks.length).toBe(before + 1);
  let tasks = (await guestData()).tasks.filter((task) => task.source?.document_id === doc.id);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].source, { document_id: doc.id, version: doc.version, url });
  await card.getByRole("button", { name: "查看任务" }).click();
  await expect(page.getByRole("dialog", { name: "编辑学习任务" })).toBeVisible();
  await page.getByRole("dialog", { name: "编辑学习任务" }).getByRole("button", { name: "取消", exact: true }).click();
  assert.equal((await guestData()).tasks.length, before + 1);
  console.log("PASS R5 取消无副作用、确认仅创建一条可追溯任务");

  await card.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(card.getByRole("button", { name: "取消收藏" })).toBeVisible();
  await page.reload();
  await expect(page.locator("article").filter({ hasText: doc.title }).first().getByRole("button", { name: "取消收藏" })).toBeVisible();
  await page.getByRole("button", { name: "资料库", exact: true }).click();
  await expect(page.locator("article").filter({ hasText: doc.title }).first()).toBeVisible();
  await page.getByRole("button", { name: "学习收件箱", exact: true }).click();
  console.log("PASS R4 收藏跨刷新保留");

  await card.getByRole("button", { name: "登录后提问" }).click();
  const accountDialog = page.getByRole("dialog", { name: "账号与学习空间" });
  await expect(accountDialog).toBeVisible();
  assert.equal(asks.length, 0, "游客不应发起实时问答");
  await accountDialog.getByRole("button", { name: "返回" }).click();
  await accountDialog.getByRole("button", { name: "注册", exact: true }).click();
  await accountDialog.getByLabel("用户名").fill(`brief_${Date.now()}`);
  await accountDialog.getByLabel("密码", { exact: true }).fill("brief-acceptance-test");
  await accountDialog.getByRole("button", { name: "注册并登录" }).click();
  await expect(accountDialog.getByText(/已同步/)).toBeVisible();
  await accountDialog.getByRole("button", { name: "关闭弹窗" }).click();
  await page.getByRole("button", { name: "简报偏好", exact: true }).click();
  await page.getByLabel(/主题.*逗号分隔/).first().fill("python");
  await page.getByRole("button", { name: "保存偏好" }).click();
  const reloaded = page.locator("article").filter({ hasText: doc.title }).first();
  await reloaded.getByRole("button", { name: "围绕这条资料提问" }).click();
  await page.getByLabel("问题", { exact: true }).fill("Python 是什么？");
  await page.getByRole("button", { name: "提交问题" }).click();
  await expect(page.getByText("本地资料支持这个结论。", { exact: true })).toBeVisible();
  await reloaded.getByText("查看采用的证据 1").click();
  await expect(reloaded.locator(".brief-answer").getByText(quote)).toBeVisible();
  assert.equal(asks.length, 1);
  assert.equal(asks[0].allow_web, false);
  await page.getByLabel("证据不足时联网补充").check();
  await page.getByLabel("公开检索词").fill("🐍".repeat(129));
  await page.getByRole("button", { name: "提交问题" }).click();
  await expect(page.getByRole("alert")).toContainText("公开检索词最多 128 个字符");
  assert.equal(asks.length, 1);
  await page.getByLabel("公开检索词").fill("Python language official documentation");
  await page.getByRole("button", { name: "提交问题" }).click();
  await expect(page.getByText("补充资料支持这个结论。", { exact: true })).toBeVisible();
  await expect(reloaded.getByText("官方搜索结果")).toBeVisible();
  assert.equal(asks.length, 2);
  assert.equal(asks[1].allow_web, true);
  assert.equal(asks[1].search_query, "Python language official documentation");
  assert.ok(accountHeaders[0] && accountHeaders[0] === accountHeaders[1]);
  console.log("PASS R7–R8 界面呈现模拟本地命中及用户确认的联网检索词");

  catalogOffline = true;
  await page.reload();
  await expect(page.locator("article").filter({ hasText: doc.title }).first()).toBeVisible();
  console.log("PASS R2 目录请求失败时保留已缓存简报（模拟离线）");
  await page.setViewportSize({ width: 390, height: 844 });
  const width = await page.evaluate(() => ({ body: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(width.body <= width.viewport + 1, `移动端横向溢出 ${width.body} > ${width.viewport}`);
  await page.keyboard.press("Tab");
  assert.ok(await page.evaluate(() => document.activeElement && document.activeElement !== document.body));
  assert.deepEqual(errors, []);
  console.log("PASS 移动宽度及键盘焦点基本检查");
} finally {
  await context.close();
  await browser.close();
}
