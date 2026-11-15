import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { listenForHttp } from "./listen.mjs";
import { readSpace } from "../src/stores/localDatabase.js";

// 这组用例在 Node 里跑真实的 src/stores/study.js：内存版 IndexedDB 负责本机队列，
// 回环 Express 服务端负责版本与数据代次，fetch 包装器可以离线、丢弃或暂停某次响应。
// 覆盖 FR-SYNC-12～15 与 AC-23/24/25，不改变生产代码的对外行为。

const clone = (value) => (value === undefined ? value : structuredClone(value));
class FakeRequest {
  constructor() { this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; this.onupgradeneeded = null; this.onblocked = null; }
}
class FakeTransaction {
  constructor(db, names, mode) { this.db = db; this.names = names; this.mode = mode; this.error = null; this.oncomplete = null; this.onabort = null; this.onerror = null; this.requests = []; this.aborted = false; this.done = false; }
  enqueue(fn) { if (this.aborted || this.done) return; this.requests.push(fn); this.pump(); }
  pump() {
    if (this.pumping || this.done || this.aborted) return;
    this.pumping = true;
    queueMicrotask(() => {
      this.pumping = false;
      while (this.requests.length && !this.aborted) {
        const fn = this.requests.shift();
        try { fn(); } catch (error) { this.abort(error); }
      }
      if (this.aborted || this.done) return;
      if (this.requests.length) { this.pump(); return; }
      queueMicrotask(() => {
        if (this.aborted || this.done) return;
        if (this.requests.length) { this.pump(); return; }
        this.done = true;
        this.oncomplete?.();
      });
    });
  }
  abort(error) {
    if (this.aborted || this.done) return;
    this.aborted = true;
    this.error = error || this.error;
    this.requests = [];
    queueMicrotask(() => this.onabort?.());
  }
  objectStore(name) {
    if (!this.names.includes(name)) throw new Error("对象仓库不在事务范围内：" + name);
    const store = this.db.stores.get(name);
    if (!store) throw new Error("对象仓库不存在：" + name);
    const schedule = (fill) => {
      const request = new FakeRequest();
      this.enqueue(() => { fill(request); request.onsuccess?.(); });
      return request;
    };
    return {
      get: (key) => schedule((request) => { request.result = store.data.has(key) ? clone(store.data.get(key)) : undefined; }),
      getAll: () => schedule((request) => { request.result = [...store.data.values()].map(clone); }),
      put: (value, key) => schedule((request) => { const target = store.keyPath ? value[store.keyPath] : key; store.data.set(target, clone(value)); request.result = target; }),
      delete: (key) => schedule(() => { store.data.delete(key); }),
    };
  }
}
class FakeDatabase {
  constructor(name) { this.name = name; this.version = 0; this.stores = new Map(); this.onversionchange = null; }
  get objectStoreNames() { const names = new Set(this.stores.keys()); return { contains: (name) => names.has(name) }; }
  createObjectStore(name, options = {}) { this.stores.set(name, { keyPath: options.keyPath || null, data: new Map() }); return {}; }
  transaction(names, mode = "readonly") { return new FakeTransaction(this, Array.isArray(names) ? names : [names], mode); }
  close() {}
}
const databases = new Map();
globalThis.indexedDB = {
  open(name, version) {
    const request = new FakeRequest();
    queueMicrotask(() => {
      let db = databases.get(name);
      if (!db) { db = new FakeDatabase(name); databases.set(name, db); }
      request.result = db;
      if (db.version < version) {
        db.version = version;
        try { request.onupgradeneeded?.(); } catch (error) { request.error = error; request.onerror?.(); return; }
      }
      request.onsuccess?.();
    });
    return request;
  },
};
const legacyStore = new Map();
globalThis.localStorage = {
  getItem: (key) => legacyStore.get(key) ?? null,
  setItem: (key, value) => legacyStore.set(key, String(value)),
  removeItem: (key) => legacyStore.delete(key),
};

const backend = createApp({ dbPath: ":memory:", mailer: { async sendMail() {} } });
const server = await listenForHttp(backend.app);
const origin = "http://127.0.0.1:" + server.address().port;

// 测试直接和服务器对话（模拟其他设备），绕开客户端 fetch 包装器。
async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
  const response = await realFetch(origin + "/api/v1" + path, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, cookie: response.headers.get("set-cookie")?.split(";")[0], etag: response.headers.get("etag") };
}

const network = {
  cookie: "",
  offline: false,
  requests: [],
  inFlight: 0,
  touchedAt: 0,
  intercept: null,
  holding: false,
  reset() { this.requests = []; this.offline = false; this.intercept = null; this.holding = false; this.touchedAt = 0; },
  patches(path) { return this.requests.filter((entry) => entry.method === "PATCH" && (!path || entry.path === path)); },
  writes() { return this.requests.filter((entry) => entry.method !== "GET"); },
};
const realFetch = globalThis.fetch;
network.forward = async (entry) => {
  if (network.offline) throw new TypeError("Failed to fetch");
  const response = await realFetch(origin + "/api/v1" + entry.path, {
    method: entry.method,
    headers: { ...entry.headers, ...(network.cookie ? { Cookie: network.cookie } : {}) },
    body: entry.body,
  });
  return { status: response.status, text: await response.text(), headers: { "content-type": response.headers.get("content-type") || "application/json" } };
};
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(url, origin);
  const entry = { method: (options.method || "GET").toUpperCase(), path: target.pathname.replace(/^\/api\/v1/, ""), headers: { ...(options.headers || {}) }, body: options.body };
  network.requests.push(entry);
  network.inFlight += 1;
  network.touchedAt = Date.now();
  try {
    const raw = await (network.intercept ? network.intercept(entry, () => network.forward(entry)) : network.forward(entry));
    entry.status = raw.status;
    return new Response(raw.status === 204 ? null : raw.text, { status: raw.status, headers: raw.headers });
  } catch (error) {
    entry.error = error.message;
    throw error;
  } finally {
    network.inFlight -= 1;
    network.touchedAt = Date.now();
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle({ timeout = 4000 } = {}) {
  const start = Date.now();
  let idle = 0;
  for (;;) {
    await sleep(10);
    if (network.inFlight === 0 && Date.now() - network.touchedAt > 25) idle += 1;
    else idle = 0;
    if (idle >= 3) return;
    if (Date.now() - start > timeout) throw new Error("等待本机同步结束时超时");
  }
}
const { useStudyStore } = await import("../src/stores/study.js");
const store = useStudyStore();
await store.initializeStorage();
await settle();

let accounts = 0;
async function signedInStore(name) {
  network.reset();
  const username = name + "_" + (++accounts);
  const registered = await request("/auth/register", { method: "POST", body: { username, password: "long-password-chain" } });
  assert.equal(registered.status, 201, JSON.stringify(registered.data));
  const account = { id: registered.data.data.account.id, username, kind: "personal" };
  network.cookie = registered.cookie;
  await store.cacheAccount(account);
  await store.switchAccount(account.id, account);
  await store.syncNow();
  await settle();
  assert.ok(store.getDataEpoch(), "首次同步必须写入数据代次");
  return { account, cookie: registered.cookie, epoch: store.getDataEpoch() };
}
const accountHeaders = (account, epoch) => ({ "X-Account-Id": account.id, ...(epoch ? { "X-Data-Epoch": epoch } : {}) });
const ifMatch = (kind, id, epoch, revision) => "\"" + [kind, id, epoch, revision].join("-") + "\"";

after(async () => {
  await store.switchAccount("guest").catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  backend.close();
});

test("AC-23：同一对象连续两次离线修改，第二项使用第一项返回的版本", async () => {
  const { account, epoch } = await signedInStore("chain_two");
  // 基线由服务器创建（模拟其他设备/历史数据），本机通过增量同步拿到它，版本缓存必须来自服务器数据。
  const created = await request("/projects", {
    method: "POST", cookie: network.cookie,
    headers: { ...accountHeaders(account, epoch), "Idempotency-Key": "chain-baseline" },
    body: { id: "chain-project", name: "版本链项目", color: "#336699", description: "", dueDate: "" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  await store.syncNow();
  await settle();
  const projectId = "chain-project";
  assert.equal(store.state.projects.find((project) => project.id === projectId)?.name, "版本链项目");
  assert.equal((await readSpace(account.id)).versions["projects:" + projectId], 1, "增量同步后版本缓存来自服务器数据");

  network.offline = true;
  await store.saveProject({ ...store.state.projects.find((project) => project.id === projectId), name: "离线改标题" });
  await store.saveProject({ ...store.state.projects.find((project) => project.id === projectId), dueDate: "2026-12-31" });
  await settle();
  assert.equal(store.ui.pendingCount, 2, "两次离线修改都要排队");

  network.offline = false;
  network.requests = [];
  await store.syncNow();
  await settle();

  const patches = network.patches("/projects/" + projectId);
  assert.equal(patches.length, 2, "同一对象必须串行提交两项操作");
  assert.equal(patches[0].headers["If-Match"], ifMatch("projects", projectId, epoch, 1), "第一项基于离线前版本");
  assert.equal(patches[1].headers["If-Match"], ifMatch("projects", projectId, epoch, 2), "第二项必须使用第一项返回的 revision");
  assert.deepEqual(patches.map((entry) => JSON.parse(entry.body).changes), [{ name: "离线改标题" }, { dueDate: "2026-12-31" }]);
  assert.equal(new Set(patches.map((entry) => entry.headers["Idempotency-Key"])).size, 2, "每一项操作有自己的操作编号");

  const stored = await request("/projects/" + projectId, { cookie: network.cookie, headers: accountHeaders(account) });
  assert.equal(stored.data.data.revision, 3);
  assert.equal(stored.data.data.name, "离线改标题");
  assert.equal(stored.data.data.dueDate, "2026-12-31");
  assert.equal(store.ui.pendingCount, 0);
  assert.equal(store.ui.syncStatus, "已同步");
  assert.deepEqual((await request("/sync/conflicts", { cookie: network.cookie, headers: accountHeaders(account) })).data.data, []);

  // 快照重新加载后版本缓存同样来自服务器数据，不能退化成“缺少服务器数据版本”。
  await store.reloadCurrentAccount();
  await settle();
  network.offline = true;
  await store.saveProject({ ...store.state.projects.find((project) => project.id === projectId), name: "快照后再改" });
  await settle();
  network.offline = false;
  network.requests = [];
  await store.syncNow();
  await settle();
  const afterSnapshot = network.patches("/projects/" + projectId);
  assert.equal(afterSnapshot.length, 1);
  assert.equal(afterSnapshot[0].headers["If-Match"], ifMatch("projects", projectId, epoch, 3));
  assert.equal((await request("/projects/" + projectId, { cookie: network.cookie, headers: accountHeaders(account) })).data.data.name, "快照后再改");
});

test("AC-23：第一项响应丢失时按原操作编号与原请求确认，确认前不提交后继", async () => {
  const { account, epoch } = await signedInStore("chain_lost");
  await store.saveProject({ name: "响应丢失项目", description: "", color: "#225577", dueDate: "", category: "个人学习" });
  await settle();
  const projectId = store.state.projects[0].id;
  assert.equal((await request("/projects/" + projectId, { cookie: network.cookie, headers: accountHeaders(account) })).data.data.revision, 1);

  network.offline = true;
  await store.saveProject({ ...store.state.projects[0], name: "丢失时改名" });
  await store.saveProject({ ...store.state.projects[0], dueDate: "2026-11-30" });
  await settle();
  network.offline = false;
  network.requests = [];

  let dropped = false;
  network.intercept = async (entry, forward) => {
    const raw = await forward();
    if (!dropped && entry.method === "PATCH" && entry.path === "/projects/" + projectId) {
      dropped = true;
      throw new TypeError("Failed to fetch");
    }
    return raw;
  };
  await store.syncNow();
  await settle();

  const first = network.patches("/projects/" + projectId);
  assert.equal(first.length, 1, "结果未知时不得提交后继操作");
  assert.ok(first[0].error, "第一次提交的响应被丢弃");
  assert.equal(store.ui.pendingCount, 2);
  const applied = await request("/projects/" + projectId, { cookie: network.cookie, headers: accountHeaders(account) });
  assert.equal(applied.data.data.revision, 2, "服务器已经执行过一次，只是响应丢失");
  assert.equal(applied.data.data.name, "丢失时改名");

  network.requests = [];
  await store.syncNow();
  await settle();
  const retries = network.patches("/projects/" + projectId);
  assert.equal(retries.length, 2, "先确认第一项，再提交第二项");
  assert.equal(retries[0].headers["Idempotency-Key"], first[0].headers["Idempotency-Key"], "重试沿用原操作编号");
  assert.equal(retries[0].body, first[0].body, "重试沿用原请求内容");
  assert.equal(retries[0].headers["If-Match"], first[0].headers["If-Match"]);
  assert.equal(retries[0].status, 200, "按原键确认到的是首次执行结果");
  assert.equal(retries[1].headers["If-Match"], ifMatch("projects", projectId, epoch, 2), "后继使用前驱确认结果中的版本");
  const stored = await request("/projects/" + projectId, { cookie: network.cookie, headers: accountHeaders(account) });
  assert.equal(stored.data.data.revision, 3, "第一项没有被重复执行");
  assert.equal(stored.data.data.name, "丢失时改名");
  assert.equal(stored.data.data.dueDate, "2026-11-30");
  assert.equal(store.ui.pendingCount, 0);
});

test("AC-24：前驱成功后他人插入修改，后继 412 并保留全部本机候选，不换版本强推", async () => {
  const { account, epoch } = await signedInStore("chain_conflict");
  await store.saveProject({ name: "并发插入项目", description: "", color: "#553311", dueDate: "", category: "个人学习" });
  await settle();
  const projectId = store.state.projects[0].id;
  const path = "/projects/" + projectId;

  network.offline = true;
  await store.saveProject({ ...store.state.projects[0], name: "本机第一次改" });
  await store.saveProject({ ...store.state.projects[0], dueDate: "2026-12-24" });
  await settle();
  network.offline = false;
  network.requests = [];

  let gate;
  const opened = new Promise((resolve) => { gate = resolve; });
  const released = { resolve: null };
  const hold = new Promise((resolve) => { released.resolve = resolve; });
  network.intercept = async (entry, forward) => {
    const raw = await forward();
    if (!network.holding && entry.method === "PATCH" && entry.path === path) {
      network.holding = true;
      gate();
      await hold;
    }
    return raw;
  };
  const syncing = store.syncNow();
  await opened;
  // 第一项已经生效，但本机还没看到结果；另一台设备此时插入一次修改。
  const other = await request(path, {
    method: "PATCH", cookie: network.cookie,
    headers: { ...accountHeaders(account, epoch), "Idempotency-Key": "other-device-edit", "If-Match": ifMatch("projects", projectId, epoch, 2) },
    body: { changes: { name: "另一台设备的标题" }, clientModifiedAt: new Date().toISOString() },
  });
  assert.equal(other.status, 200, JSON.stringify(other.data));
  released.resolve();
  await syncing;
  await settle();

  const patches = network.patches(path);
  assert.equal(patches.length, 2, "只尝试一次后继提交");
  assert.equal(patches[1].headers["If-Match"], ifMatch("projects", projectId, epoch, 2), "后继没有改用服务器的新版本");
  assert.equal(patches[1].status, 412);
  assert.equal(store.ui.pendingCount, 1, "失败的操作仍保留在队列里");
  assert.equal(store.ui.syncStatus, "有冲突待处理");
  assert.equal(store.state.projects[0].name, "本机第一次改", "本机候选内容不能被服务器版本覆盖");
  assert.equal(store.state.projects[0].dueDate, "2026-12-24");
  const stored = await request(path, { cookie: network.cookie, headers: accountHeaders(account) });
  assert.equal(stored.data.data.revision, 3);
  assert.equal(stored.data.data.name, "另一台设备的标题", "服务器保留他人插入的修改");

  const conflicts = await request("/sync/conflicts", { cookie: network.cookie, headers: accountHeaders(account) });
  assert.equal(conflicts.data.data.length, 1);
  const conflictId = conflicts.data.data[0].id;
  assert.equal(conflicts.data.data[0].state, "open");
  const detail = await request("/sync/conflicts/" + conflictId, { cookie: network.cookie, headers: accountHeaders(account) });
  const candidate = detail.data.data.candidates.find((item) => item.id !== "server");
  assert.ok(candidate, "本机候选必须提交到冲突表");
  assert.equal(candidate.data.name, "本机第一次改");
  assert.equal(candidate.data.dueDate, "2026-12-24");
  const queue = (await readSpace(account.id)).queue;
  assert.equal(queue.length, 1);
  assert.equal(queue[0].conflictId, conflictId);
  assert.equal(queue[0].request.headers["If-Match"], ifMatch("projects", projectId, epoch, 2), "队列项保留原请求，不重写 If-Match");

  // 再次同步只会提示处理冲突，不会用新版本强制覆盖。
  network.requests = [];
  await store.syncNow();
  await settle();
  assert.equal(network.patches(path).length, 0);
  assert.equal((await request(path, { cookie: network.cookie, headers: accountHeaders(account) })).data.data.revision, 3);
  assert.equal(store.state.projects[0].name, "本机第一次改");
});

test("AC-25：账号重置后旧代次队列不可写入，隔离保留并可导出、可放弃", async () => {
  const { account, epoch } = await signedInStore("chain_epoch");
  await store.saveProject({ name: "重置前项目", description: "", color: "#774422", dueDate: "", category: "个人学习" });
  await settle();
  const projectId = store.state.projects[0].id;
  const path = "/projects/" + projectId;

  network.offline = true;
  await store.saveProject({ ...store.state.projects[0], name: "重置前改名" });
  await settle();
  network.offline = false;

  const snapshot = await request("/sync/snapshot", { cookie: network.cookie, headers: accountHeaders(account) });
  const cleared = await request("/data/clear", {
    method: "POST", cookie: network.cookie,
    headers: { ...accountHeaders(account, epoch), "Idempotency-Key": "chain-epoch-clear" },
    body: { expectedDataRevision: snapshot.data.meta.dataRevision },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  const newEpoch = cleared.data.data.dataEpoch;
  assert.notEqual(newEpoch, epoch);

  network.requests = [];
  await store.syncNow();
  await settle();
  assert.equal(store.ui.stalePendingCount, 1);
  assert.equal(store.ui.syncStatus, "需要处理本机修改");
  const space = await readSpace(account.id);
  assert.equal(space.queue.length, 1);
  assert.equal(space.queue[0].staleEpoch, true);
  assert.equal(space.queue[0].request.headers["X-Data-Epoch"], epoch, "为隔离副本保留原请求");
  assert.equal(store.state.projects[0].name, "重置前改名", "本机候选内容仍保留");
  assert.deepEqual((await request("/projects", { cookie: network.cookie, headers: accountHeaders(account) })).data.data, [], "旧代次修改不能写回新空间");

  network.requests = [];
  await store.syncNow();
  await settle();
  assert.equal(network.patches(path).length, 0, "隔离后不再上传旧操作");
  assert.equal(network.writes().length, 0);
  const staleKey = space.queue[0].request.headers["Idempotency-Key"];
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE space_id=? AND operation_id=?").get(account.id, staleKey).n, 0, "旧代次操作未被服务器执行");

  const summary = await store.getStalePendingSummary();
  assert.equal(summary.count, 1);
  assert.equal(summary.items[0].kind, "projects");
  assert.equal(summary.items[0].label, "重置前改名");
  const backup = JSON.parse(await store.exportPendingBackup());
  assert.equal(backup.version, 1);
  assert.equal(backup.projects[0].name, "重置前改名");
  assert.equal((await readSpace(account.id)).queue.length, 1, "导出不能删除本机队列");

  const discarded = await store.discardStalePending();
  assert.equal(discarded.removed, 1);
  assert.equal((await readSpace(account.id)).queue.length, 0);
  assert.equal(store.getDataEpoch(), newEpoch, "放弃后本机切换到新代次");
  assert.deepEqual(store.state.projects, [], "旧代次内容不再显示为本机数据");
  assert.equal(store.ui.stalePendingCount, 0);
});

test("POST /data/clear 在同一事务内清理该空间旧代次的冲突行", async () => {
  async function openConflict(username, projectId) {
    const registered = await request("/auth/register", { method: "POST", body: { username, password: "long-password-chain" } });
    assert.equal(registered.status, 201, JSON.stringify(registered.data));
    const account = registered.data.data.account.id;
    const headers = { "X-Account-Id": account };
    const snapshot = await request("/sync/snapshot", { cookie: registered.cookie, headers });
    const epoch = snapshot.data.meta.dataEpoch;
    const write = { ...headers, "X-Data-Epoch": epoch };
    const project = await request("/projects", {
      method: "POST", cookie: registered.cookie,
      headers: { ...write, "Idempotency-Key": "clear-conflict-project-" + username },
      body: { id: projectId, name: "冲突项目", color: "#123456", description: "", dueDate: "" },
    });
    assert.equal(project.status, 201, JSON.stringify(project.data));
    const conflict = await request("/sync/conflicts", {
      method: "POST", cookie: registered.cookie,
      headers: { ...write, "Idempotency-Key": "clear-conflict-candidate-" + username },
      body: { entity: "projects", entityId: projectId, candidate: { ...project.data.data, name: "本机候选" }, clientModifiedAt: new Date().toISOString(), deviceId: "device-a" },
    });
    assert.equal(conflict.status, 201, JSON.stringify(conflict.data));
    return { account, cookie: registered.cookie, headers, epoch, write, conflictId: conflict.data.data.id };
  }
  const target = await openConflict("chain_clear_target", "clear-target-project");
  const other = await openConflict("chain_clear_other", "clear-other-project");

  // 计时轮次冲突与数据冲突一样，只在旧代次下可见。
  const round = (id, overrides = {}) => ({
    id, sessionId: id, taskId: null, status: "running", durationSeconds: 1500, remainingSeconds: 600,
    deadlineAt: new Date(Date.now() + 600000).toISOString(), timeZone: "Asia/Shanghai", createdAt: new Date(Date.now() - 1800000).toISOString(), ...overrides,
  });
  const started = await request("/focus-timers", { method: "POST", cookie: target.cookie, headers: { ...target.write, "Idempotency-Key": "clear-round-start" }, body: round("clear-round-a") });
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const roundConflict = await request("/focus-timers/round-conflicts", {
    method: "POST", cookie: target.cookie,
    headers: { ...target.write, "Idempotency-Key": "clear-round-candidate" },
    body: { data: { ...round("clear-round-b", { remainingSeconds: 900, deadlineAt: new Date(Date.now() + 900000).toISOString() }), clientModifiedAt: new Date().toISOString(), deviceId: "device-b" } },
  });
  assert.equal(roundConflict.status, 201, JSON.stringify(roundConflict.data));
  assert.equal(roundConflict.data.data.state, "open");
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE space_id=?").get(target.account).n, 1);
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM timer_conflicts WHERE space_id=?").get(target.account).n, 1);

  const snapshot = await request("/sync/snapshot", { cookie: target.cookie, headers: target.headers });
  const cleared = await request("/data/clear", {
    method: "POST", cookie: target.cookie,
    headers: { ...target.write, "Idempotency-Key": "clear-conflicts" },
    body: { expectedDataRevision: snapshot.data.meta.dataRevision },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE space_id=?").get(target.account).n, 0, "旧代次数据冲突已清理");
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM timer_conflicts WHERE space_id=?").get(target.account).n, 0, "旧代次计时冲突已清理");
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE space_id=?").get(other.account).n, 1, "其他学习空间不受影响");
  assert.equal(backend.db.prepare("SELECT COUNT(*) AS n FROM timer_conflicts WHERE space_id=?").get(other.account).n, 0);
  // 旧 id 在旧代次下依旧不可达；按现状保持 404，不额外返回 410。
  assert.equal((await request("/sync/conflicts/" + target.conflictId, { cookie: target.cookie, headers: target.headers })).status, 404);
  assert.equal((await request("/focus-timers/round-conflicts/" + roundConflict.data.data.id, { cookie: target.cookie, headers: target.headers })).status, 404);
});

