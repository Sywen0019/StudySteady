import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createApp } from "../server/app.js";
import { buildSpecification } from "../scripts/generate-openapi.mjs";
import { listenForHttp } from "./listen.mjs";

// NFR-07：契约与实现核对。本文件从 createApp 的 Express 路由栈展平出 method+path，
// 与 server/openapi.json 双向比对；任何一侧多出或缺少接口都会失败并列出接口名。
// 若刚合并了新路由，先在 scripts/generate-openapi.mjs 的路由表补条目，再运行 npm run api:contract。

const SPEC_URL = new URL("../server/openapi.json", import.meta.url);

// ---------------------------------------------------------------- 路由栈展平

function joinPath(prefix, path) {
  const joined = `${prefix || ""}/${path || ""}`.replace(/\/{2,}/g, "/");
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

function expressionPathToContractPath(path) {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

// Express 5 不再把挂载路径保存在 layer.path 上，需要在层匹配器上探测挂载前缀；
// Express 4 的 layer.path 仍然优先使用。
function mountedPrefix(layer, apiPrefix) {
  if (typeof layer.path === "string" && layer.path !== "") return layer.path;
  for (const matcher of Array.isArray(layer.matchers) ? layer.matchers : []) {
    let matched;
    try {
      matched = matcher(apiPrefix);
    } catch {
      matched = null;
    }
    if (matched && typeof matched === "object" && typeof matched.path === "string") return matched.path;
  }
  return "";
}

/** 递归展平 app.router / app._router（含嵌套 Router），产出 { method, path }。 */
export function flattenRoutes(app, apiPrefix) {
  const root = app.router || app._router;
  assert.ok(root && Array.isArray(root.stack), "无法读取 Express 路由栈（app.router / app._router）");
  const routes = [];
  const walk = (router, prefix) => {
    for (const layer of router.stack) {
      if (layer.route) {
        for (const [method, enabled] of Object.entries(layer.route.methods || {})) {
          if (!enabled) continue;
          routes.push({ method: method.toUpperCase(), path: joinPath(prefix, expressionPathToContractPath(layer.route.path)) });
        }
        continue;
      }
      const handle = layer.handle;
      if (handle && Array.isArray(handle.stack)) walk(handle, joinPath(prefix, mountedPrefix(layer, apiPrefix)));
    }
  };
  walk(root, "");
  return routes;
}

// ---------------------------------------------------------------- 小型 schema 校验器
// 只支持契约中用到的 OpenAPI 子集：$ref、type、nullable、enum、properties、required、
// items、allOf、oneOf（按"任一分支匹配"处理）。不引入任何依赖。

export function validateAgainstSchema(value, schema, spec, at = "$") {
  if (!schema) return [`${at} 缺少 schema`];
  if (value === null) return schema.nullable || schema.type === "null" ? [] : [`${at} 不应为 null（schema 未标记 nullable）`];
  if (schema.$ref) {
    const name = schema.$ref.split("/").pop();
    const target = spec.components?.schemas?.[name];
    if (!target) return [`${at} 引用了未定义的 schema ${schema.$ref}`];
    return validateAgainstSchema(value, target, spec, at);
  }
  if (schema.allOf) return schema.allOf.flatMap((part) => validateAgainstSchema(value, part, spec, at));
  if (schema.oneOf) {
    const attempts = schema.oneOf.map((part) => validateAgainstSchema(value, part, spec, at));
    return attempts.some((errors) => errors.length === 0)
      ? []
      : [`${at} 不匹配 oneOf 的任一分支：${attempts.map((errors) => errors[0]).join("；")}`];
  }
  if (schema.type) {
    const actual = Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
    const matches = schema.type === actual || (schema.type === "number" && actual === "integer");
    if (!matches) return [`${at} 类型应为 ${schema.type}，实际为 ${actual}`];
  }
  const errors = [];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} 取值 ${JSON.stringify(value)} 不在枚举 ${JSON.stringify(schema.enum)} 中`);
  if (schema.type === "object" && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required || []) if (!(key in value)) errors.push(`${at} 缺少必填字段 ${key}`);
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (key in value) errors.push(...validateAgainstSchema(value[key], child, spec, `${at}.${key}`));
    }
  }
  if (schema.type === "array" && Array.isArray(value)) {
    value.forEach((item, index) => errors.push(...validateAgainstSchema(item, schema.items, spec, `${at}[${index}]`)));
  }
  return errors;
}

// ---------------------------------------------------------------- 契约工具

async function readContract() {
  return JSON.parse(await readFile(SPEC_URL, "utf8"));
}

function declaredOperations(spec) {
  const operations = new Map();
  for (const [path, item] of Object.entries(spec.paths || {})) {
    for (const [method, operation] of Object.entries(item)) operations.set(`${method.toUpperCase()} ${path}`, operation);
  }
  return operations;
}

function collectRefs(node, found = []) {
  if (!node || typeof node !== "object") return found;
  if (typeof node.$ref === "string") found.push(node.$ref);
  for (const value of Array.isArray(node) ? node : Object.values(node)) collectRefs(value, found);
  return found;
}

async function environment() {
  const instance = createApp({ dbPath: ":memory:" });
  const server = await listenForHttp(instance.app);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, { method = "GET", body, headers = {}, cookie } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      contentType: response.headers.get("content-type") || "",
      etag: response.headers.get("etag"),
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  return {
    request,
    instance,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      instance.close();
    },
  };
}

// ---------------------------------------------------------------- 用例

test("Express 路由栈与 OpenAPI 契约双向一致", async () => {
  const spec = await readContract();
  const apiPrefix = (spec.servers?.[0]?.url || "").replace(/\/$/, "");
  assert.ok(apiPrefix.startsWith("/"), "契约缺少 servers[0].url");

  const instance = createApp({ dbPath: ":memory:" });
  let routes;
  try {
    routes = flattenRoutes(instance.app, apiPrefix);
  } finally {
    instance.close();
  }

  const withPrefix = routes.filter((route) => route.path === apiPrefix || route.path.startsWith(`${apiPrefix}/`));
  assert.equal(
    withPrefix.length,
    routes.length,
    `无法从 Express 路由栈推导挂载前缀 ${apiPrefix}：${routes.length - withPrefix.length} 条路由不带该前缀`,
  );

  const implemented = new Map();
  for (const route of routes) {
    const path = route.path.slice(apiPrefix.length) || "/";
    const key = `${route.method} ${path}`;
    assert.ok(!implemented.has(key), `同一路由被注册了多次：${key}`);
    implemented.set(key, route);
  }

  const declared = declaredOperations(spec);
  const missing = [...declared.keys()].filter((key) => !implemented.has(key)).sort();
  const extra = [...implemented.keys()].filter((key) => !declared.has(key)).sort();
  assert.deepEqual(missing, [], `契约声明但实现缺失：${missing.join("、")}`);
  assert.deepEqual(
    extra,
    [],
    `实现存在但契约缺失：${extra.join("、")}。先在 scripts/generate-openapi.mjs 的路由表补条目，再运行 npm run api:contract`,
  );

  // 路径参数写法必须与实现一致（:id ↔ {id}）。
  for (const [key] of implemented) {
    const path = key.split(" ")[1];
    assert.doesNotMatch(path, /:/, `契约路径仍含 Express 参数写法：${key}`);
  }
});

test("server/openapi.json 与生成器输出一致", async () => {
  const spec = await readContract();
  const generated = buildSpecification();
  assert.deepEqual(spec, generated, "server/openapi.json 已过期：请运行 npm run api:contract 重新生成");
  assert.equal(spec.openapi, "3.0.3");
  assert.ok(spec.info?.title && spec.info?.version, "契约缺少 info.title / info.version");
  assert.equal(spec.servers?.[0]?.url, "/api/v1", "契约应只描述 /api/v1 前缀");
});

test("契约内部引用、参数与错误响应完整", async () => {
  const spec = await readContract();
  const schemas = spec.components?.schemas || {};
  for (const name of ["Project", "Task", "Session", "Settings", "Timer", "TimerConflict", "Conflict", "Problem", "Account", "CursorPage", "ImportPreview"]) {
    assert.ok(schemas[name], `components.schemas 缺少 ${name}`);
  }
  const security = spec.components?.securitySchemes?.deviceCookie;
  assert.ok(security, "缺少设备 Cookie 会话的 securityScheme");
  assert.equal(security.in, "cookie", "设备会话必须声明为 Cookie 认证");
  assert.equal(security.name, "studysteady_device", "设备会话 Cookie 名与实现不一致");

  const unresolved = [...new Set(collectRefs(spec))].filter((reference) => !schemas[reference.split("/").pop()]);
  assert.deepEqual(unresolved, [], `契约中包含无法解析的引用：${unresolved.join("、")}`);

  for (const [path, item] of Object.entries(spec.paths)) {
    const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    for (const [method, operation] of Object.entries(item)) {
      const label = `${method.toUpperCase()} ${path}`;
      const responses = Object.keys(operation.responses || {});
      assert.ok(responses.some((status) => status.startsWith("2")), `${label} 未声明成功响应`);
      for (const status of responses.filter((code) => !code.startsWith("2"))) {
        const content = operation.responses[status].content || {};
        assert.ok(content["application/problem+json"], `${label} 的 ${status} 响应必须使用 problem+json`);
        assert.equal(content["application/problem+json"].schema?.$ref, "#/components/schemas/Problem", `${label} 的 ${status} 响应必须引用 Problem`);
      }
      if ((operation.security || []).some((scheme) => scheme.deviceCookie)) {
        assert.ok(
          responses.includes("401") || responses.includes("403"),
          `${label} 需要设备会话，必须声明 401 或 403 拒绝响应`,
        );
      }
      const pathParameters = (operation.parameters || []).filter((parameter) => parameter.in === "path").map((parameter) => parameter.name);
      assert.deepEqual(pathParameters.sort(), [...placeholders].sort(), `${label} 的路径参数与模板不一致`);
      for (const status of responses.filter((code) => code.startsWith("2"))) {
        const successResponse = operation.responses[status];
        if (status === "204") assert.equal(successResponse.content, undefined, `${label} 声明 204 时不能带响应体`);
        else assert.ok(successResponse.content?.["application/json"], `${label} 的 ${status} 成功响应必须是 application/json`);
      }
      if (operation.requestBody) {
        assert.equal(operation.requestBody.required, true, `${label} 的请求体必须标记为必填`);
        assert.ok(operation.requestBody.content?.["application/json"], `${label} 的请求体必须是 application/json`);
      }
      const names = (operation.parameters || []).map((parameter) => parameter.name);
      if (names.includes("Idempotency-Key")) assert.ok(names.includes("X-Data-Epoch"), `${label} 使用幂等键时必须同时要求数据代次`);
      assert.ok(!names.includes("If-Match") || names.includes("Idempotency-Key"), `${label} 使用 If-Match 时必须是幂等写入`);
    }
  }
});

test("代表性成功与失败响应符合契约 schema", async () => {
  const spec = await readContract();
  const e = await environment();
  let checked = 0;
  function expectSchema(method, path, result, expectedStatus = 200) {
    const operation = spec.paths[path]?.[method.toLowerCase()];
    assert.ok(operation, `契约缺少 ${method.toUpperCase()} ${path}`);
    const declared = operation.responses[String(expectedStatus)];
    assert.ok(declared, `${method.toUpperCase()} ${path} 未声明 ${expectedStatus} 响应`);
    assert.equal(result.status, expectedStatus, `${method.toUpperCase()} ${path} 期望 ${expectedStatus}，实际 ${result.status}：${JSON.stringify(result.body)}`);
    if (!declared.content) {
      assert.equal(result.body, null, `${method.toUpperCase()} ${path} ${expectedStatus} 不应有响应体`);
      checked++;
      return;
    }
    const [mime, content] = Object.entries(declared.content)[0];
    if (mime === "application/problem+json") assert.match(result.contentType, /application\/problem\+json/);
    else assert.match(result.contentType, /application\/json/);
    const errors = validateAgainstSchema(result.body, content.schema, spec, `${method.toUpperCase()} ${path} ${expectedStatus}`);
    assert.deepEqual(errors, [], `${method.toUpperCase()} ${path} ${expectedStatus} 响应不符合 schema：${errors.join("；")}`);
    checked++;
  }
  try {
    const registered = await e.request("/auth/register", { method: "POST", body: { username: "contract_user", password: "contract-password" } });
    expectSchema("POST", "/auth/register", registered, 201);
    const cookie = registered.cookie;
    const account = registered.body.data.account.id;
    const accountHeader = { "X-Account-Id": account };

    expectSchema("GET", "/auth/me", await e.request("/auth/me", { cookie, headers: accountHeader }));
    expectSchema("GET", "/auth/session", await e.request("/auth/session", { cookie }));
    expectSchema("GET", "/auth/devices", await e.request("/auth/devices", { cookie, headers: accountHeader }));

    const snapshot = await e.request("/sync/snapshot", { cookie, headers: accountHeader });
    expectSchema("GET", "/sync/snapshot", snapshot);
    const epoch = snapshot.body.meta.dataEpoch;
    const write = { ...accountHeader, "X-Data-Epoch": epoch };

    const project = await e.request("/projects", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-project" }, body: { id: "contract-project", name: "契约项目", color: "#336699" } });
    expectSchema("POST", "/projects", project, 201);
    expectSchema("GET", "/projects", await e.request("/projects", { cookie, headers: accountHeader }));
    expectSchema("GET", "/projects/{id}", await e.request("/projects/contract-project", { cookie, headers: accountHeader }));
    const renamed = await e.request("/projects/contract-project", { method: "PATCH", cookie, headers: { ...write, "Idempotency-Key": "contract-rename", "If-Match": project.etag }, body: { changes: { name: "契约项目改名" } } });
    expectSchema("PATCH", "/projects/{id}", renamed);

    expectSchema("GET", "/settings", await e.request("/settings", { cookie, headers: accountHeader }));

    const timer = await e.request("/focus-timers", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-timer" }, body: { id: "contract-timer", sessionId: "contract-session", durationSeconds: 1500, remainingSeconds: 1500, deadlineAt: new Date(Date.now() + 600000).toISOString(), timeZone: "Asia/Shanghai" } });
    expectSchema("POST", "/focus-timers", timer, 201);
    expectSchema("GET", "/focus-timers/current", await e.request("/focus-timers/current", { cookie, headers: accountHeader }));
    const finished = await e.request("/focus-timers/contract-timer", { method: "PATCH", cookie, headers: { ...write, "Idempotency-Key": "contract-finish", "If-Match": timer.etag }, body: { action: "complete" } });
    expectSchema("PATCH", "/focus-timers/{id}", finished);
    expectSchema("GET", "/focus-sessions", await e.request("/focus-sessions", { cookie, headers: accountHeader }));

    const active = await e.request("/focus-timers", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-round-server" }, body: { id: "contract-round-server", sessionId: "contract-round-server-session", durationSeconds: 1500, remainingSeconds: 1500, deadlineAt: new Date(Date.now() + 600000).toISOString(), timeZone: "Asia/Shanghai" } });
    expectSchema("POST", "/focus-timers", active, 201);
    const roundConflict = await e.request("/focus-timers/round-conflicts", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-round-offline" }, body: { id: "contract-round-offline", sessionId: "contract-round-offline-session", durationSeconds: 1500, remainingSeconds: 1200, deadlineAt: new Date(Date.now() + 480000).toISOString(), timeZone: "Asia/Shanghai", clientModifiedAt: "2026-11-14T00:00:00Z", deviceId: "device-offline" } });
    expectSchema("POST", "/focus-timers/round-conflicts", roundConflict, 201);
    expectSchema("GET", "/focus-timers/round-conflicts", await e.request("/focus-timers/round-conflicts", { cookie, headers: accountHeader }));
    const roundDetail = await e.request(`/focus-timers/round-conflicts/${roundConflict.body.data.id}`, { cookie, headers: accountHeader });
    expectSchema("GET", "/focus-timers/round-conflicts/{id}", roundDetail);
    const baseRounds = Object.fromEntries(roundDetail.body.data.candidates.map((candidate) => [candidate.id, candidate.revision]));
    const resolvedRound = await e.request(`/focus-timers/round-conflicts/${roundConflict.body.data.id}/resolve`, { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-round-resolve" }, body: { selectedCandidateId: "server", baseConflictRevision: roundDetail.body.data.revision, baseRounds } });
    expectSchema("POST", "/focus-timers/round-conflicts/{id}/resolve", resolvedRound);

    const conflict = await e.request("/sync/conflicts", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-conflict" }, body: { entity: "projects", entityId: "contract-project", candidate: { ...renamed.body.data, name: "离线改名" }, clientModifiedAt: "2026-11-14T00:00:00Z" } });
    expectSchema("POST", "/sync/conflicts", conflict, 201);
    expectSchema("GET", "/sync/conflicts", await e.request("/sync/conflicts", { cookie, headers: accountHeader }));
    const detail = await e.request(`/sync/conflicts/${conflict.body.data.id}`, { cookie, headers: accountHeader });
    expectSchema("GET", "/sync/conflicts/{id}", detail);
    const offline = detail.body.data.candidates.find((candidate) => candidate.id !== "server");
    const resolved = await e.request(`/sync/conflicts/${conflict.body.data.id}/resolve`, { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-resolve" }, body: { selectedCandidateId: offline.id, baseResourceRevision: renamed.body.data.revision, baseConflictRevision: detail.body.data.revision } });
    expectSchema("POST", "/sync/conflicts/{id}/resolve", resolved);

    const backup = {
      version: 1,
      projects: [{ id: "contract-project", name: "契约项目改名", color: "#336699", description: "", icon: "book-open", category: "个人学习", dueDate: "", createdAt: "2026-01-01T00:00:00.000Z" }],
      tasks: [{ id: "contract-task", title: "导入任务", description: "", projectId: "contract-project", dueDate: "", priority: "medium", status: "todo", estimatedMinutes: 30, createdAt: "2026-01-01T00:00:00.000Z", completedAt: null }],
      sessions: [],
      settings: { name: "契约", dailyGoal: 120, focusMinutes: 25, theme: "light" },
    };
    const preview = await e.request("/data/import-previews", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-preview" }, body: { backup } });
    expectSchema("POST", "/data/import-previews", preview, 201);
    const commit = await e.request(`/data/import-previews/${preview.body.data.id}/commit`, { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-commit" }, body: { choices: { "projects:contract-project": "existing" } } });
    expectSchema("POST", "/data/import-previews/{id}/commit", commit);

    expectSchema("GET", "/sync/changes", await e.request(`/sync/changes?cursor=${encodeURIComponent(snapshot.body.meta.cursor)}`, { cookie, headers: accountHeader }));

    const temporary = await e.request("/projects", { method: "POST", cookie, headers: { ...write, "Idempotency-Key": "contract-temp" }, body: { id: "contract-temp", name: "临时项目", color: "#336699" } });
    expectSchema("POST", "/projects", temporary, 201);
    expectSchema("DELETE", "/projects/{id}", await e.request("/projects/contract-temp", { method: "DELETE", cookie, headers: { ...write, "Idempotency-Key": "contract-delete", "If-Match": temporary.etag } }), 204);

    expectSchema("GET", "/projects/{id}", await e.request("/projects/missing-id", { cookie, headers: accountHeader }), 404);
    expectSchema("PATCH", "/projects/{id}", await e.request("/projects/contract-project", { method: "PATCH", cookie, headers: { ...write, "Idempotency-Key": "contract-no-match" }, body: { changes: { name: "无 ETag" } } }), 428);
    expectSchema("DELETE", "/projects/{id}", await e.request("/projects/contract-project", { method: "DELETE", cookie, headers: { ...write, "Idempotency-Key": "contract-bad-match", "If-Match": '"wrong-etag"' } }), 412);
    expectSchema("POST", "/projects", await e.request("/projects", { method: "POST", cookie, headers: { ...accountHeader, "X-Data-Epoch": "epoch-stale", "Idempotency-Key": "contract-stale" }, body: { id: "contract-stale", name: "过期代次", color: "#336699" } }), 409);
    expectSchema("GET", "/sync/changes", await e.request("/sync/changes?cursor=not-a-cursor", { cookie, headers: accountHeader }), 400);
    expectSchema("GET", "/auth/me", await e.request("/auth/me", {}), 401);
    expectSchema("GET", "/auth/me", await e.request("/auth/me", { cookie, headers: { "X-Account-Id": "00000000-0000-4000-8000-000000000000" } }), 403);
  } finally {
    await e.close();
  }
  assert.ok(checked >= 20, `代表性响应校验过少：${checked}`);
});
