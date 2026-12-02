import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// 契约来源：FastAPI 实际注册的 /api/v1 路由。新增、删除或改名路由后必须同步维护本表，
// 并运行 npm run api:contract 重新生成 server/openapi.json；tests/contract.test.js 会对
// FastAPI 路由做双向核对，任何漂移都会失败（NFR-07）。

const object = (properties = {}, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const arrayOf = (items) => ({ type: "array", items });
const string = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const enumOf = (...values) => ({ type: "string", enum: values });
const nullable = (schema) => ({ ...schema, nullable: true });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
// OpenAPI 3.0 中 $ref 的兄弟字段会被忽略，可空引用必须用 allOf 包一层。
const nullableRef = (name) => ({ allOf: [ref(name)], nullable: true });
const json = (schema) => ({ "application/json": { schema } });
const dataOnly = (schema) => object({ data: schema }, ["data"]);
const resource = (schema, meta = ref("ResourceMeta")) => object({ data: schema, meta }, ["data", "meta"]);

const schemas = {
  BriefCitation: object({ document_id: string, version: string, paragraph_id: string, quote: string, url: string }, ["document_id", "version", "paragraph_id", "quote", "url"]),
  BriefClaim: object({ text: string, citations: arrayOf(ref("BriefCitation")) }, ["text", "citations"]),
  AssistantCitation: { allOf: [ref("BriefCitation"), object({ title: string }, ["title"])] },
  AssistantSection: object({ kind: enumOf("general", "site", "source", "personal"), text: string, citations: arrayOf(ref("AssistantCitation")) }, ["kind", "text", "citations"]),
  AssistantTurn: object({
    id: string, question: string, createdAt: string, scope: nullable(string), status: enumOf("answered", "clarify", "insufficient_evidence"), message: string,
    sections: arrayOf(ref("AssistantSection")), memory: nullable(object({ text: string, covers: arrayOf(string) }, ["text", "covers"])),
  }, ["id", "question", "createdAt", "scope", "status", "message", "sections", "memory"]),
  AssistantResult: object({
    status: enumOf("answered", "clarify", "insufficient_evidence", "needs_tasks", "unconfigured", "failed"), message: string,
    sections: arrayOf(ref("AssistantSection")), turn: nullableRef("AssistantTurn"), receipt: nullable(string),
  }, ["status", "message", "sections", "turn", "receipt"]),
  AssistantContext: object({
    prior_memory: string, older_context: arrayOf(object({ question: string, answer: string }, ["question", "answer"])),
    recent_context: arrayOf(object({ question: string, answer: string }, ["question", "answer"])),
  }, ["prior_memory", "older_context", "recent_context"]),
  BriefSummary: object({ status: enumOf("ready", "failed", "unconfigured"), text: string, claims: arrayOf(ref("BriefClaim")), model: nullable(string), generated_at: nullable(string), cached: boolean, error: string, usage: object() }, ["status", "text", "claims", "model", "generated_at"]),
  BriefDocument: object({ id: string, version: string, title: string, url: string, source_id: string, source_name: string, published_at: nullable(string), fetched_at: string, topics: arrayOf(string), reading_minutes: integer, paragraphs: arrayOf(object({ id: string, text: string }, ["id", "text"])), summary: ref("BriefSummary") }, ["id", "version", "title", "url", "source_id", "source_name", "published_at", "fetched_at", "topics", "reading_minutes", "paragraphs", "summary"]),
  Envelope: object({ data: object(), meta: object() }, ["data"]),
  Problem: object({
    type: string,
    title: string,
    status: integer,
    code: string,
    detail: string,
    applied: boolean,
    active: object(),
    hint: object(),
  }, ["type", "title", "status", "code", "detail"]),
  Account: object({ id: string, username: string, kind: enumOf("personal", "demo") }, ["id", "username", "kind"]),
  AccountGrant: object({ account: ref("Account"), grantId: string }, ["account", "grantId"]),
  Device: object({ id: string, deviceId: string, createdAt: string, lastSeen: string }, ["id", "deviceId", "createdAt", "lastSeen"]),
  LogoutResult: object({
    grantId: string,
    revoked: boolean,
    timerOutcome: enumOf("none", "continued", "ended", "pending"),
    timerId: string,
  }, ["grantId", "revoked", "timerOutcome"]),
  Project: object({
    id: string,
    revision: integer,
    name: string,
    description: string,
    color: string,
    icon: string,
    category: string,
    dueDate: nullable(string),
    createdAt: string,
    clientModifiedAt: nullable(string),
  }, ["id", "revision", "name", "color"]),
  Task: object({
    id: string,
    revision: integer,
    title: string,
    description: string,
    projectId: nullable(string),
    dueDate: nullable(string),
    priority: enumOf("high", "medium", "low"),
    status: enumOf("todo", "in-progress", "done"),
    estimatedMinutes: integer,
    createdAt: string,
    completedAt: nullable(string),
    clientModifiedAt: nullable(string),
    source: nullable(object({ document_id: string, version: string, url: string }, ["document_id", "version", "url"])),
  }, ["id", "revision", "title", "status", "priority", "estimatedMinutes"]),
  Session: object({
    id: string,
    revision: integer,
    date: string,
    minutes: { type: "number" },
    taskId: nullable(string),
  }, ["id", "date", "minutes"]),
  Settings: object({
    id: string,
    revision: integer,
    name: string,
    dailyGoal: integer,
    focusMinutes: integer,
    theme: enumOf("light", "dark", "system"),
    brief: object(),
  }, ["name", "dailyGoal", "focusMinutes", "theme"]),
  Timer: object({
    id: string,
    revision: integer,
    sessionId: string,
    taskId: nullable(string),
    status: enumOf("running", "paused", "completed", "ended", "cancelled"),
    durationSeconds: integer,
    remainingSeconds: integer,
    deadlineAt: nullable(string),
    timeZone: string,
    createdAt: string,
    endedAt: nullable(string),
  }, ["id", "revision", "sessionId", "status", "durationSeconds", "remainingSeconds"]),
  NewTimer: object({
    id: string,
    sessionId: string,
    taskId: nullable(string),
    status: enumOf("running", "paused"),
    durationSeconds: integer,
    remainingSeconds: integer,
    deadlineAt: string,
    timeZone: string,
    createdAt: string,
  }, ["durationSeconds"]),
  TimerConflictCandidate: object({
    id: string,
    deviceId: nullable(string),
    clientModifiedAt: nullable(string),
    receivedAt: nullable(string),
    round: object(),
    revision: integer,
  }, ["id", "round"]),
  TimerConflict: object({
    id: string,
    state: enumOf("open", "resolved", "expired"),
    revision: integer,
    candidates: arrayOf(ref("TimerConflictCandidate")),
    createdAt: string,
    resolvedAt: nullable(string),
    expiresAt: nullable(string),
    selectedCandidate: nullable(string),
  }, ["id", "state", "revision", "candidates"]),
  TimerRoundInput: object({
    id: string,
    sessionId: string,
    taskId: nullable(string),
    status: enumOf("running", "paused"),
    durationSeconds: integer,
    remainingSeconds: integer,
    deadlineAt: string,
    timeZone: string,
    createdAt: string,
    clientModifiedAt: string,
    deviceId: string,
  }, ["durationSeconds"]),
  RoundConflictRequest: { oneOf: [ref("TimerRoundInput"), object({ data: ref("TimerRoundInput") }, ["data"])] },
  RoundConflictCreated: object({ state: enumOf("created"), timer: ref("Timer"), revision: integer }, ["state", "timer", "revision"]),
  RoundConflictExisting: object({
    state: enumOf("existing"),
    timer: nullableRef("Timer"),
    revision: integer,
    conflictId: nullable(string),
    candidates: arrayOf(ref("TimerConflictCandidate")),
  }, ["state", "revision"]),
  TimerConflictResolveSummary: object({
    id: string,
    state: enumOf("resolved"),
    revision: integer,
    selectedCandidate: nullable(string),
    resolvedAt: nullable(string),
    expiresAt: nullable(string),
  }, ["id", "state", "revision"]),
  TimerConflictResolveResult: object({
    winner: ref("Timer"),
    loser: nullableRef("Timer"),
    losers: arrayOf(ref("Timer")),
    session: nullableRef("Session"),
    sessions: arrayOf(ref("Session")),
    conflict: ref("TimerConflictResolveSummary"),
  }, ["winner", "loser", "losers", "session", "sessions", "conflict"]),
  RoundConflictResolveRequest: object({
    selectedCandidateId: string,
    baseConflictRevision: integer,
    baseRounds: { type: "object", additionalProperties: integer },
  }, ["selectedCandidateId", "baseConflictRevision", "baseRounds"]),
  ConflictCandidate: object({
    id: string,
    data: object(),
    revision: integer,
    deleted: boolean,
    clientModifiedAt: nullable(string),
    deviceId: nullable(string),
  }, ["id"]),
  Conflict: object({
    id: string,
    entity: enumOf("projects", "tasks", "settings", "timers"),
    entityId: string,
    revision: integer,
    state: enumOf("open", "resolved", "expired"),
    candidates: arrayOf(ref("ConflictCandidate")),
    resolvedAt: nullable(string),
  }, ["id", "entity", "entityId", "revision", "state", "candidates"]),
  ConflictDetail: object({
    id: string,
    entity: enumOf("projects", "tasks", "settings", "timers"),
    entityId: string,
    revision: integer,
    state: enumOf("open", "resolved", "expired"),
    candidates: arrayOf(ref("ConflictCandidate")),
    resolvedAt: nullable(string),
    expiresAt: nullable(string),
    current: nullable(object({ data: object(), revision: integer, deleted: boolean }, ["revision", "deleted"])),
  }, ["id", "entity", "entityId", "revision", "state", "candidates"]),
  ResourceUnion: { oneOf: [ref("Project"), ref("Task"), ref("Session"), ref("Settings"), ref("Timer")] },
  Change: object({
    entity: string,
    id: string,
    action: enumOf("upsert", "delete", "reset"),
    revision: integer,
    data: nullable(object()),
    dataEpoch: string,
  }, ["entity", "id", "action", "revision", "dataEpoch"]),
  CursorPage: object({ data: arrayOf(object()), meta: ref("PageMeta") }, ["data", "meta"]),
  PageMeta: object({ dataEpoch: string, nextCursor: nullable(string), hasMore: boolean }, ["dataEpoch", "nextCursor", "hasMore"]),
  ResourceMeta: object({ dataEpoch: string }, ["dataEpoch"]),
  ProjectPage: { allOf: [ref("CursorPage"), object({ data: arrayOf(ref("Project")) }, ["data"])] },
  TaskPage: { allOf: [ref("CursorPage"), object({ data: arrayOf(ref("Task")) }, ["data"])] },
  SessionPage: { allOf: [ref("CursorPage"), object({ data: arrayOf(ref("Session")) }, ["data"])] },
  Snapshot: object({
    projects: arrayOf(ref("Project")),
    tasks: arrayOf(ref("Task")),
    sessions: arrayOf(ref("Session")),
    settings: ref("Settings"),
    timer: nullableRef("Timer"),
  }, ["projects", "tasks", "sessions", "settings", "timer"]),
  ImportItem: object({
    key: string,
    entity: enumOf("projects", "tasks", "sessions"),
    id: string,
    classification: enumOf("new", "identical", "conflict", "possible_duplicate"),
    existingId: nullable(string),
  }, ["key", "entity", "id", "classification", "existingId"]),
  ImportPreview: object({
    id: string,
    items: arrayOf(ref("ImportItem")),
    counts: object({ projects: integer, tasks: integer, sessions: integer }, ["projects", "tasks", "sessions"]),
    settings: ref("Settings"),
    expiresAt: string,
  }, ["id", "items", "counts", "expiresAt"]),
  ImportCommitResult: object({
    counts: object({ created: integer, updated: integer, skipped: integer }, ["created", "updated", "skipped"]),
    mapping: object({
      projects: object(),
      tasks: object(),
      sessions: object(),
    }, ["projects", "tasks", "sessions"]),
  }, ["counts", "mapping"]),
  Changes: object({ changes: object(), clientModifiedAt: string, deviceId: string }, ["changes"]),
  Backup: object({
    version: integer,
    projects: arrayOf(object()),
    tasks: arrayOf(object()),
    sessions: arrayOf(object()),
    settings: object(),
  }, ["version", "projects", "tasks", "sessions", "settings"]),
  Connection: object({
    state: enumOf("live", "pending", "none"),
    activeDevices: integer,
    lastSeenAt: nullable(string),
    windowSeconds: integer,
  }, ["state", "activeDevices", "lastSeenAt", "windowSeconds"]),
  HeartbeatResult: object({
    timerId: string,
    timer: ref("Timer"),
    connection: ref("Connection"),
  }, ["timerId", "timer", "connection"]),
  DepartureResult: object({
    timerOutcome: enumOf("none", "continued", "ended", "pending"),
    timerId: string,
    timer: ref("Timer"),
    session: ref("Session"),
    connection: ref("Connection"),
  }, ["timerOutcome"]),
  ReconciliationObserved: object({
    status: enumOf("running", "paused", "completed", "ended", "cancelled"),
    remainingSeconds: integer,
    occurredAt: string,
    endedAt: nullable(string),
  }, ["status", "remainingSeconds", "occurredAt"]),
  ReconciliationRequest: object({
    sessionId: string,
    observed: ref("ReconciliationObserved"),
    deviceId: string,
  }, ["sessionId", "observed"]),
  ReconciliationResult: object({
    outcome: enumOf("server_finished", "applied", "in_sync", "needs_decision"),
    timer: ref("Timer"),
    session: nullableRef("Session"),
    connection: ref("Connection"),
  }, ["outcome", "timer", "session", "connection"]),
  LogoutOperation: object({
    grantId: string,
    revoked: boolean,
    timerOutcome: enumOf("none", "continued", "ended", "pending"),
    timerId: string,
    activeTimerId: string,
    changed: boolean,
    pending: boolean,
    timer: ref("Timer"),
    session: ref("Session"),
  }, ["grantId", "revoked", "timerOutcome"]),
  DataEpoch: object({ dataEpoch: string }, ["dataEpoch"]),
  EmailBindResult: object({ sent: boolean }, ["sent"]),
  EmailConfirmResult: object({ verified: boolean }, ["verified"]),
  ResetRequestResult: object({ accepted: boolean }, ["accepted"]),
  PasswordResetResult: object({ reset: boolean }, ["reset"]),
};

const methods = ["get", "post", "patch", "put", "delete"];
const specs = [];
const route = (method, path, summary, options = {}) => specs.push({ method, path, summary, ...options });
route("get", "/briefs/catalog", "读取公共学习资料目录", { public: true, response: object({ sources: arrayOf(object({ id: string, name: string, url: string }, ["id", "name", "url"])), documents: arrayOf(ref("BriefDocument")), preparing: boolean }, ["sources", "documents", "preparing"]) });
route("post", "/briefs/ask", "正式账号依据公共资料提问", { body: object({ document_id: string, question: string, allow_web: boolean, search_query: { ...string, maxLength: 128 } }, ["document_id", "question"]), response: object({ status: enumOf("answered", "insufficient_evidence", "search_failed", "failed", "unconfigured"), claims: arrayOf(ref("BriefClaim")), gap: string, steps: arrayOf(string), search_results: arrayOf(object({ url: string, title: string }, ["url", "title"])) }, ["status", "claims", "gap", "steps", "search_results"]), errors: [400, 401, 403, 404, 410, 413, 422, 429] });
route("post", "/assistant/ask", "在首页提交问题", { body: object({ question: string, turnId: string, historyGeneration: string, taskToken: nullable(string) }, ["question", "turnId", "historyGeneration"]), response: dataOnly(ref("AssistantResult")), errors: [400, 401, 403, 409, 410, 413, 422, 429] });
route("post", "/assistant/task-preview", "预览将发送给模型的任务和对话上下文", { body: object({ question: string, historyGeneration: string, taskIds: arrayOf(string) }, ["question", "historyGeneration", "taskIds"]), response: dataOnly(object({ tasks: arrayOf(object({ title: string, status: string, dueDate: nullable(string), estimatedMinutes: { type: "number" } }, ["title", "status", "dueDate", "estimatedMinutes"])), context: ref("AssistantContext"), token: string }, ["tasks", "context", "token"])), errors: [400, 401, 403, 404, 409, 410, 413, 422] });
route("get", "/assistant/history", "读取当前账号的首页问答记录", { response: resource(object({ generation: string, lastSequence: integer, turns: arrayOf(ref("AssistantTurn")) }, ["generation", "lastSequence", "turns"])), errors: [400, 401, 403, 410] });
route("post", "/assistant/history", "保存已生成的一轮问答", { write: true, status: 204, body: object({ historyGeneration: string, turn: ref("AssistantTurn"), receipt: string }, ["historyGeneration", "turn", "receipt"]), errors: [400, 401, 403, 409, 410, 413, 422] });
route("delete", "/assistant/history", "清空当前账号的问答记录", { write: true, status: 204, body: object({ historyGeneration: string }, ["historyGeneration"]), errors: [400, 401, 403, 409, 410, 413, 422] });
const credentials = object({ username: string, password: string, timeZone: string }, ["username", "password"]);
const accountResult = dataOnly(object({ account: ref("Account"), grantId: string }, ["account", "grantId"]));
const accountList = dataOnly(arrayOf(ref("AccountGrant")));

route("post", "/auth/register", "注册并登录", { body: credentials, status: 201, response: accountResult, public: true, errors: [400, 409, 422, 429] });
route("post", "/auth/login", "登录个人账号", { body: credentials, response: accountResult, public: true, errors: [400, 401, 429] });
route("get", "/auth/session", "查询本设备授权", { response: accountList, public: true });
route("get", "/auth/me", "查询当前账号", { response: dataOnly(ref("Account")), errors: [400, 401, 403, 410] });
route("post", "/auth/logout", "撤销指定本机授权并协调计时", { body: object({ grantId: string, timerId: string, clientOccurredAt: string, baseRevision: integer, dataEpoch: string }, ["grantId"]), deviceOnly: true, response: dataOnly(ref("LogoutResult")), errors: [400, 401, 404, 409, 422] });
route("get", "/auth/devices", "查询当前账号的设备授权", { response: dataOnly(arrayOf(ref("Device"))), errors: [400, 401, 403, 410] });
route("delete", "/auth/devices/{id}", "撤销一个设备授权", { status: 204, errors: [400, 401, 403, 410] });
route("post", "/auth/activity", "上报设备活动", { status: 204, errors: [400, 401, 403, 410] });
route("get", "/auth/logout-operations/{grantId}", "查询未决的本机退出结果", { deviceOnly: true, response: dataOnly(ref("LogoutOperation")), errors: [400, 401, 404] });
route("post", "/auth/logout-operations/{grantId}/retry", "幂等重试未决的退出计时处理", { deviceOnly: true, response: dataOnly(ref("LogoutOperation")), errors: [400, 401, 404, 409, 422] });
route("post", "/auth/email/bind-requests", "请求绑定邮箱", { body: object({ email: string, password: string }, ["email", "password"]), status: 202, response: dataOnly(ref("EmailBindResult")), errors: [400, 401, 403, 410, 429, 503] });
route("post", "/auth/email/confirm", "验证邮箱", { body: object({ token: string }, ["token"]), response: dataOnly(ref("EmailConfirmResult")), errors: [400, 401, 403, 410, 429] });
route("post", "/auth/password/reset-requests", "请求密码重设邮件", { body: object({ username: string }, ["username"]), status: 202, response: dataOnly(ref("ResetRequestResult")), public: true, errors: [400, 429] });
route("post", "/auth/password/reset", "使用邮件凭据重设密码", { body: object({ token: string, password: string }, ["token", "password"]), response: dataOnly(ref("PasswordResetResult")), public: true, errors: [400, 422, 429] });
route("get", "/sync/snapshot", "获取一致快照", { response: resource(ref("Snapshot"), object({ dataEpoch: string, dataRevision: integer, cursor: string }, ["dataEpoch", "dataRevision", "cursor"])), errors: [400, 401, 403, 410] });
route("get", "/sync/changes", "分页获取变更", { query: ["cursor", "limit"], response: object({ data: arrayOf(ref("Change")), meta: ref("PageMeta") }, ["data", "meta"]), errors: [400, 401, 403, 409, 410] });
for (const entity of ["projects", "tasks"]) {
  const schema = entity === "projects" ? ref("Project") : ref("Task");
  const page = entity === "projects" ? ref("ProjectPage") : ref("TaskPage");
  const label = entity === "projects" ? "项目" : "任务";
  route("get", `/${entity}`, `分页列出${label}；分页期间新插入的数据需从首页重新读取`, { query: ["cursor", "limit"], response: page, errors: [400, 401, 403, 409, 410] });
  route("post", `/${entity}`, `创建${label}`, { write: true, body: schema, status: 201, response: resource(schema), errors: [400, 401, 403, 409, 410, 422] });
  route("get", `/${entity}/{id}`, `读取${label}及 ETag`, { response: resource(schema), errors: [400, 401, 403, 404, 410] });
  route("patch", `/${entity}/{id}`, `修改${label}`, { write: true, match: true, body: ref("Changes"), response: resource(schema), errors: [400, 401, 403, 404, 409, 410, 412, 422, 428] });
  route("delete", `/${entity}/{id}`, `删除${label}`, { write: true, match: true, status: 204, errors: [400, 401, 403, 404, 409, 410, 412, 422, 428] });
  route("get", `/${entity}/{id}/deletion`, `读取${label}的删除状态（离线删除冲突的证据）`, { optionalEpoch: true, response: resource(object({ id: string, deleted: boolean, revision: integer }, ["id", "deleted", "revision"])), errors: [400, 401, 403, 404, 410] });
}
route("get", "/settings", "读取设置及 ETag", { response: resource(ref("Settings")), errors: [400, 401, 403, 410] });
route("patch", "/settings", "修改设置", { write: true, match: true, body: ref("Changes"), response: resource(ref("Settings")), errors: [400, 401, 403, 409, 410, 412, 422, 428] });
route("get", "/focus-sessions", "分页读取专注记录；分页期间新插入的数据需从首页重新读取", { query: ["cursor", "limit"], response: ref("SessionPage"), errors: [400, 401, 403, 409, 410] });
route("get", "/focus-timers/current", "读取当前计时与连接状态", { response: resource(nullableRef("Timer"), object({ dataEpoch: string, dataRevision: integer, connection: ref("Connection") }, ["dataEpoch", "dataRevision", "connection"])), errors: [400, 401, 403, 410] });
route("get", "/focus-timers/{id}", "读取一轮计时、ETag 与连接状态", { response: resource(ref("Timer"), object({ dataEpoch: string, connection: ref("Connection") }, ["dataEpoch", "connection"])), errors: [400, 401, 403, 404, 410] });
route("post", "/focus-timers/round-conflicts", "把离线计时轮次提交为冲突候选", { write: true, body: ref("RoundConflictRequest"), status: 201, response: dataOnly({ oneOf: [ref("RoundConflictCreated"), ref("TimerConflict")] }), extraResponses: { 200: dataOnly(ref("RoundConflictExisting")) }, errors: [400, 401, 403, 409, 410, 422] });
route("get", "/focus-timers/round-conflicts", "列出计时轮次冲突", { response: object({ data: arrayOf(ref("TimerConflict")), meta: ref("ResourceMeta") }, ["data", "meta"]), errors: [400, 401, 403, 410] });
route("get", "/focus-timers/round-conflicts/{id}", "读取计时轮次冲突详情", { response: resource(ref("TimerConflict")), errors: [400, 401, 403, 404, 410] });
route("post", "/focus-timers/round-conflicts/{id}/resolve", "选择保留的计时轮次", { write: true, body: ref("RoundConflictResolveRequest"), response: resource(ref("TimerConflictResolveResult")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("post", "/focus-timers", "开始一轮计时", { write: true, body: ref("NewTimer"), status: 201, response: resource(ref("Timer")), errors: [400, 401, 403, 409, 410, 422] });
route("post", "/focus-timers/{id}/heartbeats", "刷新设备在线信号并返回连接状态", { optionalEpoch: true, response: dataOnly(ref("HeartbeatResult")), errors: [400, 401, 403, 404, 410] });
route("post", "/focus-timers/{id}/device-departures", "明确关闭设备并协调计时", { write: true, body: object({ reason: enumOf("app-close", "logout", "unknown"), clientOccurredAt: string, baseRevision: integer, dataEpoch: string }), response: resource(ref("DepartureResult")), errors: [400, 401, 403, 409, 410, 422] });
route("post", "/focus-timers/{id}/reconciliations", "重连后核对本机与服务器计时", { write: true, body: ref("ReconciliationRequest"), response: dataOnly(ref("ReconciliationResult")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("patch", "/focus-timers/{id}", "暂停、继续或结束计时", { write: true, match: true, body: object({ action: enumOf("pause", "resume", "complete", "finish", "cancel"), remainingSeconds: integer, deadlineAt: string, clientOccurredAt: string }, ["action"]), response: object({ data: ref("Timer"), session: nullableRef("Session"), meta: ref("ResourceMeta") }, ["data", "meta"]), errors: [400, 401, 403, 404, 409, 410, 412, 422, 428] });
route("get", "/sync/conflicts", "列出冲突及候选", { response: dataOnly(arrayOf(ref("Conflict"))), errors: [400, 401, 403, 410] });
route("get", "/sync/conflicts/{id}", "读取冲突及当前对象版本", { response: dataOnly(ref("ConflictDetail")), errors: [400, 401, 403, 404, 410] });
route("post", "/sync/conflicts", "提交冲突候选（任务和项目可提交删除候选）", { write: true, status: 201, body: object({ entity: enumOf("projects", "tasks", "settings", "timers"), entityId: string, candidate: object(), deleted: boolean, clientModifiedAt: string, deviceId: string }, ["entity", "entityId"]), response: resource(ref("Conflict")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("post", "/sync/conflicts/{id}/resolve", "选择冲突版本", { write: true, body: object({ selectedCandidateId: string, baseResourceRevision: integer, baseConflictRevision: integer }, ["selectedCandidateId", "baseResourceRevision", "baseConflictRevision"]), response: resource(ref("ResourceUnion")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("post", "/sync/conflicts/{id}/recoveries", "恢复已解决冲突中的候选", { write: true, body: object({ candidateId: string, baseResourceRevision: integer, baseConflictRevision: integer }, ["candidateId", "baseResourceRevision", "baseConflictRevision"]), response: resource(ref("ResourceUnion")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("post", "/demo/experiences", "创建隔离演示实例", { public: true, status: 201, response: dataOnly(object({ experienceId: string, accounts: arrayOf(ref("AccountGrant")) }, ["experienceId", "accounts"])), errors: [400] });
route("post", "/demo/experiences/{id}/join-codes", "生成一次性体验码", { status: 201, response: dataOnly(object({ code: string, expiresAt: string }, ["code", "expiresAt"])), errors: [400, 401, 403, 404, 410] });
route("post", "/demo/experiences/join", "使用体验码加入演示", { public: true, body: object({ code: string }, ["code"]), response: dataOnly(object({ experienceId: string, accounts: arrayOf(ref("AccountGrant")) }, ["experienceId", "accounts"])), errors: [400, 410, 429] });
route("post", "/demo/restore", "恢复当前演示身份的数据", { write: true, body: object({ expectedDataRevision: integer }, ["expectedDataRevision"]), response: resource(ref("DataEpoch")), errors: [400, 401, 403, 404, 409, 410, 422] });
route("post", "/data/import-previews", "创建追加导入预览", { write: true, status: 201, body: object({ backup: ref("Backup") }, ["backup"]), response: resource(ref("ImportPreview"), object({ dataEpoch: string, dataRevision: integer }, ["dataEpoch", "dataRevision"])), errors: [400, 401, 403, 410, 422] });
route("post", "/data/import-previews/{id}/commit", "确认导入预览", { write: true, body: object({ choices: object(), importSettings: boolean }), response: resource(ref("ImportCommitResult")), errors: [400, 401, 403, 409, 410, 422] });
route("post", "/data/clear", "清空当前账号学习数据", { write: true, body: object({ expectedDataRevision: integer }, ["expectedDataRevision"]), response: resource(ref("DataEpoch")), errors: [400, 401, 403, 409, 410, 422] });

const problemDescription = {
  400: "请求格式或参数无效",
  401: "设备会话无效，需要重新登录",
  403: "账号授权无效、已过期或已撤销",
  404: "资源不存在",
  409: "版本、数据代次、幂等键或状态冲突",
  410: "数据已过期，需要重新获取快照",
  412: "If-Match 与当前资源版本不一致",
  413: "请求过大",
  422: "字段校验失败或缺少必要的导入决定",
  428: "缺少 If-Match 版本条件",
  429: "请求过于频繁",
  500: "服务器内部错误",
  503: "依赖服务（邮件）暂不可用",
};
const problemResponse = (status) => ({
  description: problemDescription[status],
  content: { "application/problem+json": { schema: ref("Problem") } },
});

const parameter = (name, location, description, schema, required = true) => ({ name, in: location, required, description, schema });
const pathParameter = (name = "id") => parameter(name, "path", "目标标识", string);
const accountParameter = () => parameter("X-Account-Id", "header", "本设备已授权的账号或演示身份", string);
const epochParameter = () => parameter("X-Data-Epoch", "header", "快照返回的数据代次", string);
const idempotencyParameter = () => parameter("Idempotency-Key", "header", "同一操作重试时保持不变的标识", string);
const matchParameter = () => parameter("If-Match", "header", "读取资源时返回的强 ETag", string);
const cursorParameter = () => parameter("cursor", "query", "服务端签发的游标，与账号、资源和代次绑定", string, false);
const limitParameter = () => parameter("limit", "query", "每页条数，默认 100，上限 200", { type: "integer", minimum: 1, maximum: 200, default: 100 }, false);

function operationFor(item) {
  const parameters = [];
  for (const placeholder of [...item.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])) parameters.push(pathParameter(placeholder));
  if (!item.public && !item.deviceOnly) parameters.push(accountParameter());
  if (item.write) parameters.push(epochParameter(), idempotencyParameter());
  if (item.optionalEpoch) parameters.push(parameter("X-Data-Epoch", "header", "快照返回的数据代次（可选；不一致时返回 410）", string, false));
  if (item.match) parameters.push(matchParameter());
  if (item.query?.includes("cursor")) parameters.push(cursorParameter());
  if (item.query?.includes("limit")) parameters.push(limitParameter());
  const success = String(item.status || 200);
  const responses = {};
  responses[success] = success === "204"
    ? { description: "成功，无响应体" }
    : { description: "成功", content: json(item.response || ref("Envelope")) };
  for (const [status, schema] of Object.entries(item.extraResponses || {})) {
    responses[status] = { description: "成功（另一条分支）", content: json(schema) };
  }
  for (const status of [...(item.errors || []), 500].sort((a, b) => a - b)) responses[status] = problemResponse(status);
  return {
    summary: item.summary,
    ...(item.public && !item.deviceOnly ? {} : { security: [{ deviceCookie: [] }] }),
    ...(parameters.length ? { parameters } : {}),
    ...(item.body ? { requestBody: { required: true, content: json(item.body) } } : {}),
    responses,
  };
}

/** 由固定顺序的路由表生成 OpenAPI 3.0.3 文档；同一输入必然得到同一输出。 */
export function buildSpecification() {
  const paths = {};
  for (const item of specs) {
    if (!methods.includes(item.method)) throw new Error(`不支持的方法：${item.method}`);
    if (paths[item.path]?.[item.method]) throw new Error(`重复的接口操作：${item.method.toUpperCase()} ${item.path}`);
    (paths[item.path] ||= {})[item.method] = operationFor(item);
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "StudySteady API",
      version: "1.0.0",
      description: "StudySteady 全栈后端 v1 契约，与 FastAPI 的实际路由一一对应（NFR-07）。业务写入使用数据代次与幂等键；修改已有资源还需 ETag。错误统一为 application/problem+json。",
    },
    servers: [{ url: "/api/v1", description: "同源 API 前缀" }],
    paths,
    components: {
      securitySchemes: {
        deviceCookie: {
          type: "apiKey",
          in: "cookie",
          name: "studysteady_device",
          description: "设备会话 Cookie：HttpOnly，登录、注册或加入演示时签发，重新登录会轮换。它只标识设备，账号由 X-Account-Id 指定。",
        },
      },
      schemas,
    },
  };
}

export async function writeSpecification(target = new URL("../server/openapi.json", import.meta.url)) {
  const specification = buildSpecification();
  await writeFile(target, `${JSON.stringify(specification, null, 2)}\n`);
  return { specification, count: specs.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { count } = await writeSpecification();
  console.log(`已生成 ${count} 个接口操作的 OpenAPI 文件。`);
}
