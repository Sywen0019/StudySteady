import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import express from "express";
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";

// 删除冲突的浏览器级验证：离线删除 → 另一台设备修改 / 删除 → 重连后用真实界面选择。
// 断言以服务端 API 与本机 IndexedDB 为准，界面只补充“用户能否完成选择”。
const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
backend.app.use(express.static(resolve("dist")));
backend.app.use((req, res) => res.sendFile(resolve("dist/index.html")));
const server = await listenForHttp(backend.app);
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ headless: true });
const PASSWORD = "secure-password-123";

async function signIn(page, username, register) {
  await page.goto(origin + "/projects");
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = page.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByRole("button", { name: register ? "注册" : "登录", exact: true }).click();
  await modal.getByLabel("用户名").fill(username);
  await modal.getByLabel("密码", { exact: true }).fill(PASSWORD);
  await modal.getByRole("button", { name: register ? "注册并登录" : "登录", exact: true }).click();
  await modal.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
  await modal.getByRole("button", { name: "关闭弹窗" }).click();
}

async function createTask(page, title, projectName) {
  await page.getByRole("button", { name: "新建任务", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "添加学习任务" });
  await dialog.getByLabel("任务名称").fill(title);
  if (projectName) await dialog.getByLabel("所属项目").selectOption({ label: projectName });
  await dialog.getByRole("button", { name: "创建任务", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText(title, { exact: true }).first().waitFor({ timeout: 20000 });
}

async function deleteTask(page, title) {
  await page.getByText(title, { exact: true }).first().click();
  const edit = page.getByRole("dialog", { name: "编辑学习任务" });
  await edit.getByRole("button", { name: "删除任务", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "删除这项任务？" });
  await confirm.getByRole("button", { name: "删除任务", exact: true }).click();
  await confirm.waitFor({ state: "hidden" });
  await page.getByText(title, { exact: true }).first().waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
}

async function renameTask(page, from, to) {
  await page.getByText(from, { exact: true }).first().click();
  const edit = page.getByRole("dialog", { name: "编辑学习任务" });
  await edit.getByLabel("任务名称").fill(to);
  await edit.getByRole("button", { name: "保存修改", exact: true }).click();
  await edit.waitFor({ state: "hidden" });
}

async function openConflicts(page) {
  await page.getByRole("button", { name: "账号与学习空间" }).click();
  const modal = page.getByRole("dialog", { name: "账号与学习空间" });
  await modal.getByText("有冲突待处理", { exact: false }).waitFor({ timeout: 30000 });
  await modal.getByRole("button", { name: "查看同步冲突" }).click();
  return modal;
}

async function localQueue(page, username) {
  return page.evaluate(async (name) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
    const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    const space = spaces.find((entry) => entry.account?.username === name);
    if (!space) return null;
    return { queue: (space.queue || []).map((item) => ({ kind: item.kind, action: item.action, id: item.id, conflictId: item.conflictId || null, needsReview: !!item.needsReview })), taskIds: (space.data?.tasks || []).map((item) => item.id) };
  }, username);
}

async function api(page, path) {
  return page.evaluate(async (target) => {
    const session = await (await fetch("/api/v1/auth/session")).json();
    const accountId = session.data?.[0]?.account?.id;
    const response = await fetch("/api/v1" + target, { headers: accountId ? { "X-Account-Id": accountId } : {} });
    return response.status === 204 ? null : await response.json();
  }, path);
}


// 构造“升级前的旧结构队列”：修复前客户端只会写 kind/id/action/before/operationId/clientModifiedAt，
// 以及首次发送后缓存的 request；conflictOperationId/conflictBody/conflictId/needsReview 都是新版才有的。
// 这里直接改写 IndexedDB，模拟旧版本留在设备上的队列，让新版自行补齐兼容字段。
async function stripToLegacyQueue(page, username) {
  return page.evaluate(async (name) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const store = db.transaction("spaces", "readwrite").objectStore("spaces");
    const all = await new Promise((done, fail) => { const request = store.getAll(); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    const space = all.find((entry) => entry.account?.username === name);
    if (!space) throw new Error("找不到学习空间");
    const legacy = (space.queue || []).map((item) => {
      const copy = { kind: item.kind, id: item.id, action: item.action, operationId: item.operationId, clientModifiedAt: item.clientModifiedAt };
      if (item.before !== undefined) copy.before = item.before;
      if (item.request) copy.request = item.request;
      return copy;
    });
    await new Promise((done, fail) => {
      const request = store.put({ ...space, queue: legacy });
      request.onsuccess = () => done();
      request.onerror = () => fail(request.error);
    });
    return legacy.map((item) => ({ kind: item.kind, action: item.action, id: item.id, operationId: item.operationId, keys: Object.keys(item).sort() }));
  }, username);
}

async function spaceRaw(page, username) {
  return page.evaluate(async (name) => {
    const open = indexedDB.open("studysteady-local");
    const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
    const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
    const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    const space = spaces.find((entry) => entry.account?.username === name);
    return space ? { queue: space.queue || [], tasks: space.data?.tasks || [], projects: space.data?.projects || [], forceResync: !!space.forceResync } : null;
  }, username);
}

function problem(status, detail) {
  return { status, contentType: "application/problem+json", body: JSON.stringify({ type: "about:blank", title: detail, status, code: "NOT_FOUND", detail }) };
}

const results = [];
try {
  // ---------- 场景一：离线删除 vs 在线修改，选择保留服务端版本 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "delete_conflict_keep";
    await signIn(a, name, true);
    await signIn(b, name, false);

    await createTask(a, "删改冲突任务");
    await b.reload();
    await b.getByText("删改冲突任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await deleteTask(a, "删改冲突任务");
    await renameTask(b, "删改冲突任务", "设备二改过的任务");

    await aCtx.setOffline(false);
    const modal = await openConflicts(a);
    await modal.getByRole("button", { name: /任务 · 设备二改过的任务/ }).first().click();
    await modal.getByText("本机在离线时删除了这个对象", { exact: false }).waitFor({ timeout: 20000 });
    await modal.getByText("删除：删改冲突任务", { exact: false }).waitFor({ timeout: 20000 });
    await modal.getByLabel("设备二改过的任务").check();
    await modal.getByRole("button", { name: "保留所选版本" }).click();
    await modal.getByRole("button", { name: "关闭弹窗" }).click();
    await a.getByText("设备二改过的任务", { exact: true }).first().waitFor({ timeout: 30000 });

    await b.reload();
    await b.getByText("设备二改过的任务", { exact: true }).first().waitFor({ timeout: 20000 });

    // 队列继续可用：冲突处理完还能继续同步新修改。
    await createTask(a, "冲突之后的新任务");
    await b.reload();
    await b.getByText("冲突之后的新任务", { exact: true }).first().waitFor({ timeout: 30000 });

    const queued = await localQueue(a, name);
    assert.equal(queued.queue.length, 0, "冲突解决后本机队列应清空");
    const conflicts = await api(a, "/sync/conflicts");
    assert.equal(conflicts.data.filter((item) => item.state === "open").length, 0);
    results.push("保留服务端版本：两端一致且队列继续同步");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景二：离线删除 vs 在线修改，选择确认删除 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "delete_conflict_remove";
    await signIn(a, name, true);
    await signIn(b, name, false);

    await createTask(a, "要删除的任务");
    await b.reload();
    await b.getByText("要删除的任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await deleteTask(a, "要删除的任务");
    await renameTask(b, "要删除的任务", "设备二补充的任务");

    await aCtx.setOffline(false);
    const modal = await openConflicts(a);
    await modal.getByRole("button", { name: /任务 · 设备二补充的任务/ }).first().click();
    await modal.getByLabel("删除：要删除的任务").check();
    await modal.getByRole("button", { name: "确认删除" }).click();
    await modal.getByRole("button", { name: "关闭弹窗" }).click();
    await a.getByText("设备二补充的任务", { exact: true }).first().waitFor({ state: "detached", timeout: 30000 }).catch(() => {});

    await b.reload();
    await expect.poll(async () => (await b.getByText("设备二补充的任务", { exact: true }).count()), { timeout: 30000 }).toBe(0);
    const tasks = await api(a, "/tasks");
    assert.equal(tasks.data.some((item) => item.title === "设备二补充的任务"), false, "确认删除后服务端不应再有该任务");
    const queued = await localQueue(a, name);
    assert.equal(queued.queue.length, 0);
    assert.equal(queued.taskIds.length, 0);
    results.push("确认删除：两端都移除且队列清空");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景三：双方都已删除 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "delete_conflict_both";
    await signIn(a, name, true);
    await signIn(b, name, false);

    await createTask(a, "双方都删除的任务");
    await b.reload();
    await b.getByText("双方都删除的任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await deleteTask(a, "双方都删除的任务");
    await deleteTask(b, "双方都删除的任务");

    await aCtx.setOffline(false);
    await expect.poll(async () => (await localQueue(a, name))?.queue.length ?? -1, { timeout: 40000 }).toBe(0);
    const queued = await localQueue(a, name);
    assert.equal(queued.taskIds.length, 0, "双方都删除后本机不应保留该任务");
    const conflicts = await api(a, "/sync/conflicts");
    assert.equal(conflicts.data.length, 0, "双方都删除不应产生冲突候选");
    await expect.poll(async () => (await b.getByText("双方都删除的任务", { exact: true }).count()), { timeout: 30000 }).toBe(0);
    results.push("双方都删除：直接结束本机删除，不产生候选");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景四：删除项目后选择保留服务端版本，任务关联要恢复 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "delete_conflict_project";
    await signIn(a, name, true);
    await signIn(b, name, false);

    await a.locator(".page-actions").getByRole("button", { name: "新建项目", exact: true }).click();
    const projectDialog = a.getByRole("dialog", { name: "开启一个新项目" });
    await projectDialog.getByLabel("项目名称").fill("要保留的项目");
    await projectDialog.getByRole("button", { name: "创建项目", exact: true }).click();
    await projectDialog.waitFor({ state: "hidden" });
    await createTask(a, "项目下的任务", "要保留的项目");

    await b.reload();
    await b.getByText("项目下的任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await a.getByRole("button", { name: "编辑项目：要保留的项目", exact: true }).click();
    await a.getByRole("dialog", { name: "编辑学习项目" }).getByRole("button", { name: "删除项目", exact: true }).click();
    const confirm = a.getByRole("dialog", { name: "删除这个学习项目？" });
    await confirm.getByRole("button", { name: "删除项目", exact: true }).click();
    await confirm.waitFor({ state: "hidden" });

    // 另一台设备修改项目名称，制造删除 vs 修改的冲突。
    await b.getByRole("button", { name: "编辑项目：要保留的项目", exact: true }).click();
    const projectEdit = b.getByRole("dialog", { name: "编辑学习项目" });
    await projectEdit.getByLabel("项目名称").fill("设备二改名的项目");
    await projectEdit.getByRole("button", { name: "保存修改", exact: true }).click();
    await projectEdit.waitFor({ state: "hidden" });

    await aCtx.setOffline(false);
    const modal = await openConflicts(a);
    await modal.getByRole("button", { name: /项目 · 设备二改名的项目/ }).first().click();
    await modal.getByLabel("设备二改名的项目").check();
    await modal.getByRole("button", { name: "保留所选版本" }).click();
    await modal.getByRole("button", { name: "关闭弹窗" }).click();
    await a.getByText("设备二改名的项目", { exact: true }).first().waitFor({ timeout: 30000 });
    await a.getByText("项目下的任务", { exact: true }).first().waitFor({ timeout: 30000 });

    await expect.poll(async () => {
      return a.evaluate(async (username) => {
        const open = indexedDB.open("studysteady-local");
        const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
        const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
        const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
        const space = spaces.find((entry) => entry.account?.username === username);
        const project = (space?.data?.projects || []).find((item) => item.name === "设备二改名的项目");
        const task = (space?.data?.tasks || []).find((item) => item.title === "项目下的任务");
        return !!project && task?.projectId === project.id;
      }, name);
    }, { timeout: 40000 }).toBe(true);

    const state = await a.evaluate(async (username) => {
      const open = indexedDB.open("studysteady-local");
      const db = await new Promise((done, fail) => { open.onsuccess = () => done(open.result); open.onerror = () => fail(open.error); });
      const request = db.transaction("spaces", "readonly").objectStore("spaces").getAll();
      const spaces = await new Promise((done, fail) => { request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
      const space = spaces.find((entry) => entry.account?.username === username);
      return { projects: space?.data?.projects || [], tasks: space?.data?.tasks || [] };
    }, name);
    const restoredProject = state.projects.find((item) => item.name === "设备二改名的项目");
    const restoredTask = state.tasks.find((item) => item.title === "项目下的任务");
    assert.ok(restoredProject, "保留服务端版本后项目应存在");
    assert.equal(restoredTask.projectId, restoredProject.id, "任务的 projectId 应随快照恢复");
    results.push("保留服务端版本：项目与任务关联都恢复");
    await aCtx.close();
    await bCtx.close();
  }


  // ---------- 场景五：旧结构删除队列（任务）升级后只生成一个候选，刷新可复用 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "legacy_queue_task";
    await signIn(a, name, true);
    await signIn(b, name, false);
    await createTask(a, "旧队列任务");
    await b.reload();
    await b.getByText("旧队列任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await deleteTask(a, "旧队列任务");
    const legacy = await stripToLegacyQueue(a, name);
    assert.equal(legacy.length, 1);
    for (const key of ["kind", "id", "action", "operationId", "clientModifiedAt"]) assert.ok(legacy[0].keys.includes(key), "旧结构应保留 " + key);
    for (const key of ["conflictId", "conflictOperationId", "conflictBody", "needsReview"]) assert.equal(legacy[0].keys.includes(key), false, "旧结构不应有 " + key);

    await renameTask(b, "旧队列任务", "旧队列任务-设备二改");
    await aCtx.setOffline(false);
    const modal = await openConflicts(a);
    const listed = await api(a, "/sync/conflicts");
    assert.equal(listed.data.length, 1, "旧结构队列升级后只应产生一个冲突");
    assert.equal(listed.data[0].candidates.length, 2);
    const queuedAfter = await localQueue(a, name);
    assert.ok(queuedAfter.queue[0].conflictId, "新版应为旧队列项补齐 conflictId");
    const afterUpgrade = (await spaceRaw(a, name)).queue[0];
    assert.equal(afterUpgrade.operationId, legacy[0].operationId, "操作编号必须保持稳定，重试沿用原编号");

    // 刷新后仍只有同一冲突，候选请求信息复用，不重复产生候选。
    await a.reload();
    await a.getByRole("button", { name: "账号与学习空间" }).click();
    const reopened = a.getByRole("dialog", { name: "账号与学习空间" });
    await reopened.getByRole("button", { name: "查看同步冲突" }).click();
    const listedAgain = await api(a, "/sync/conflicts");
    assert.equal(listedAgain.data.length, 1);
    assert.equal(listedAgain.data[0].candidates.length, 2);
    await reopened.getByRole("button", { name: /任务 · 旧队列任务-设备二改/ }).first().click();
    await reopened.getByLabel("旧队列任务-设备二改").check();
    await reopened.getByRole("button", { name: "保留所选版本" }).click();
    await reopened.getByRole("button", { name: "关闭弹窗" }).click();
    await a.getByText("旧队列任务-设备二改", { exact: true }).first().waitFor({ timeout: 30000 });
    await b.reload();
    await b.getByText("旧队列任务-设备二改", { exact: true }).first().waitFor({ timeout: 20000 });

    // 解决后队列继续同步新的修改。
    await createTask(a, "旧队列之后的新任务");
    await b.reload();
    await b.getByText("旧队列之后的新任务", { exact: true }).first().waitFor({ timeout: 30000 });
    assert.equal((await localQueue(a, name)).queue.length, 0);
    results.push("旧结构队列（任务）：单个候选、刷新复用、解决后继续同步");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景六：旧结构删除队列（项目）升级后按普通删除规则保留关联 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "legacy_queue_project";
    await signIn(a, name, true);
    await signIn(b, name, false);
    await a.locator(".page-actions").getByRole("button", { name: "新建项目", exact: true }).click();
    const projectDialog = a.getByRole("dialog", { name: "开启一个新项目" });
    await projectDialog.getByLabel("项目名称").fill("旧队列项目");
    await projectDialog.getByRole("button", { name: "创建项目", exact: true }).click();
    await projectDialog.waitFor({ state: "hidden" });
    await createTask(a, "旧队列项目下的任务", "旧队列项目");
    await b.reload();
    await b.getByText("旧队列项目下的任务", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await a.getByRole("button", { name: "编辑项目：旧队列项目", exact: true }).click();
    const edit = a.getByRole("dialog", { name: "编辑学习项目" });
    await edit.getByRole("button", { name: "删除项目", exact: true }).click();
    const confirm = a.getByRole("dialog", { name: "删除这个学习项目？" });
    await confirm.getByRole("button", { name: "删除项目", exact: true }).click();
    await confirm.waitFor({ state: "hidden" });
    assert.equal((await stripToLegacyQueue(a, name)).length, 1);

    await b.getByRole("button", { name: "编辑项目：旧队列项目", exact: true }).click();
    const bEdit = b.getByRole("dialog", { name: "编辑学习项目" });
    await bEdit.getByLabel("项目名称").fill("旧队列项目-设备二改名");
    await bEdit.getByRole("button", { name: "保存修改", exact: true }).click();
    await bEdit.waitFor({ state: "hidden" });

    await aCtx.setOffline(false);
    const modal = await openConflicts(a);
    await modal.getByRole("button", { name: /项目 · 旧队列项目-设备二改名/ }).first().click();
    await modal.getByLabel("旧队列项目-设备二改名").check();
    await modal.getByRole("button", { name: "保留所选版本" }).click();
    await modal.getByRole("button", { name: "关闭弹窗" }).click();
    await a.getByText("旧队列项目-设备二改名", { exact: true }).first().waitFor({ timeout: 30000 });

    await expect.poll(async () => {
      const state = await spaceRaw(a, name);
      const project = state.projects.find((item) => item.name === "旧队列项目-设备二改名");
      const task = state.tasks.find((item) => item.title === "旧队列项目下的任务");
      return !!project && task?.projectId === project.id;
    }, { timeout: 40000 }).toBe(true);
    const server = await api(a, "/projects");
    const serverProject = server.data.find((item) => item.name === "旧队列项目-设备二改名");
    const serverTasks = await api(a, "/tasks");
    const serverTask = serverTasks.data.find((item) => item.title === "旧队列项目下的任务");
    assert.equal(serverTask.projectId, serverProject.id, "服务端任务应仍在项目下");
    results.push("旧结构队列（项目）：保留服务端版本后关联恢复");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景七：旧结构删除队列 + 另一台设备也删除 ----------
  {
    const aCtx = await browser.newContext();
    const bCtx = await browser.newContext();
    const a = await aCtx.newPage();
    const b = await bCtx.newPage();
    const name = "legacy_queue_both";
    await signIn(a, name, true);
    await signIn(b, name, false);
    await createTask(a, "旧队列双方删除");
    await b.reload();
    await b.getByText("旧队列双方删除", { exact: true }).first().waitFor({ timeout: 20000 });

    await aCtx.setOffline(true);
    await deleteTask(a, "旧队列双方删除");
    assert.equal((await stripToLegacyQueue(a, name)).length, 1);
    await deleteTask(b, "旧队列双方删除");

    await aCtx.setOffline(false);
    await expect.poll(async () => (await localQueue(a, name))?.queue.length ?? -1, { timeout: 40000 }).toBe(0);
    const conflicts = await api(a, "/sync/conflicts");
    assert.equal(conflicts.data.length, 0, "双方都删除时旧队列不应产生候选");
    const serverTasks = await api(a, "/tasks");
    assert.equal(serverTasks.data.some((item) => item.title === "旧队列双方删除"), false);
    results.push("旧结构队列（双方都删除）：确认删除状态后清理队列");
    await aCtx.close();
    await bCtx.close();
  }

  // ---------- 场景八：普通 404 无法证实删除 → needsReview，不自动重放 ----------
  {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const accountName = "needs_review_account";
    const otherName = "needs_review_other";
    // 先准备另一个账号，用于确认本机其他学习空间不受影响。
    await signIn(page, otherName, true);
    await createTask(page, "其他账号的任务");
    // 在同一个设备上注册第二个账号并切换过去。
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    let modal = page.getByRole("dialog", { name: "账号与学习空间" });
    await modal.getByRole("button", { name: "注册", exact: true }).click();
    await modal.getByLabel("用户名").fill(accountName);
    await modal.getByLabel("密码", { exact: true }).fill(PASSWORD);
    await modal.getByRole("button", { name: "注册并登录", exact: true }).click();
    await modal.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
    await modal.getByRole("button", { name: "关闭弹窗" }).click();
    await createTask(page, "待核对删除的任务");
    const taskId = (await spaceRaw(page, accountName)).tasks.find((item) => item.title === "待核对删除的任务")?.id;
    assert.ok(taskId, "应能拿到任务编号");

    let deletes = 0;
    let lookups = 0;
    await ctx.route("**/api/v1/tasks/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "DELETE" && url.pathname.endsWith("/tasks/" + taskId)) { deletes += 1; return route.fulfill(problem(404, "数据不存在")); }
      if (request.method() === "GET" && url.pathname.endsWith("/tasks/" + taskId + "/deletion")) { lookups += 1; return route.fulfill(problem(404, "数据不存在")); }
      return route.continue();
    });

    await ctx.setOffline(true);
    await deleteTask(page, "待核对删除的任务");
    await ctx.setOffline(false);

    modal = page.getByRole("dialog", { name: "账号与学习空间" });
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    await modal.getByText("有删除待确认", { exact: false }).waitFor({ timeout: 30000 });
    await modal.getByText("无法确认删除目标的状态", { exact: false }).waitFor({ timeout: 20000 });
    const queued = await spaceRaw(page, accountName);
    assert.equal(queued.queue.length, 1);
    assert.equal(queued.queue[0].action, "delete");
    assert.equal(queued.queue[0].needsReview, true);
    assert.equal(deletes, 1, "首次失联后只应尝试一次删除");
    assert.equal(lookups, 1, "应只查询一次删除状态");
    await modal.getByRole("button", { name: "关闭弹窗" }).click();

    // 主动触发一轮同步：处于 needsReview 的操作不应再次发起请求。
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForTimeout(6000);
    assert.equal(deletes, 1, "needsReview 后不应自动重放删除请求");
    assert.equal(lookups, 1, "needsReview 后不应重复查询删除状态");

    // 刷新后状态与操作都保留。
    await page.reload();
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    const reopened = page.getByRole("dialog", { name: "账号与学习空间" });
    await reopened.getByText("有删除待确认", { exact: false }).waitFor({ timeout: 30000 });
    const afterReload = await spaceRaw(page, accountName);
    assert.equal(afterReload.queue.length, 1);
    assert.equal(afterReload.queue[0].needsReview, true);

    // 其他账号的学习空间不受影响：切过去新建任务仍能同步。
    // 切换账号会关闭弹窗（switchTo 内 emit("close")），所以每次都要重新打开。
    await reopened.getByRole("button", { name: otherName, exact: true }).click();
    await reopened.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    let otherModal = page.getByRole("dialog", { name: "账号与学习空间" });
    await otherModal.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
    await otherModal.getByRole("button", { name: "关闭弹窗" }).click();
    await createTask(page, "其他账号的新任务");
    await page.getByRole("button", { name: "账号与学习空间" }).click();
    otherModal = page.getByRole("dialog", { name: "账号与学习空间" });
    await otherModal.getByText("已同步", { exact: false }).waitFor({ timeout: 30000 });
    await otherModal.getByRole("button", { name: "关闭弹窗" }).click();
    const otherSpace = await spaceRaw(page, otherName);
    assert.equal(otherSpace.queue.length, 0);
    assert.equal(otherSpace.tasks.some((item) => item.title === "其他账号的新任务"), true);
    results.push("普通 404：needsReview 保留本机删除、不自动重放、刷新保留、其他账号不受影响");
    await ctx.close();
  }

  console.log("PASS delete-conflict.e2e.mjs：" + results.join("；"));
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
  backend.close();
}
