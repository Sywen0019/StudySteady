import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initializeDatabase, maintainDatabase, runPython, temporaryDatabase } from "./backend-fixture.mjs";

const DAY = 86_400_000;
// 固定基准时间，避免真实时钟让边界断言产生毫秒级漂移。
const NOW = new Date("2030-01-01T00:00:00.000Z");
const iso = (time) => new Date(time).toISOString();
const ago = (days) => iso(NOW.getTime() - days * DAY);

function setup() {
  const temporary = temporaryDatabase();
  initializeDatabase(temporary.path);
  const db = new Database(temporary.path);
  return { db, close() { db.close(); temporary.dispose(); } };
}

const runMaintenance = (db, options) => maintainDatabase(db.name, options);

function seedAccount(db, { id, kind = "personal" }) {
  db.prepare("INSERT INTO users(id,username,password,salt,timezone,kind,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(id, id, "x", "y", "Asia/Shanghai", kind, ago(1));
  db.prepare("INSERT INTO spaces(id,epoch,revision) VALUES(?,?,0)").run(id, `epoch-${id}`);
  return db.prepare("SELECT * FROM spaces WHERE id=?").get(id);
}

function seedEvent(db, space, { recordId, createdAt, entity = "projects", body = null }) {
  const info = db.prepare("INSERT INTO events(space_id,epoch,entity,record_id,action,revision,body,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(space.id, space.epoch, entity, recordId, "upsert", 1, body, createdAt);
  return Number(info.lastInsertRowid);
}

function seedOperation(db, space, { operationId, createdAt, body }) {
  db.prepare("INSERT INTO operations(space_id,operation_id,fingerprint,status,body,etag,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(space.id, operationId, "fingerprint", 200, body === undefined ? null : JSON.stringify(body), "\"etag\"", createdAt);
}

function seedToken(db, { token, userId = "someone", expiresAt }) {
  db.prepare("INSERT INTO mail_tokens(token_hash,user_id,purpose,email,expires_at) VALUES(?,?,?,?,?)")
    .run(token, userId, "reset", "student@example.cn", expiresAt);
}

function seedPreview(db, space, { id, expiresAt }) {
  db.prepare("INSERT INTO import_previews(id,space_id,epoch,base_revision,body,items,expires_at,committed_at) VALUES(?,?,?,?,?,?,?,NULL)")
    .run(id, space.id, space.epoch, 0, "{}", "[]", expiresAt);
}

function seedConflict(db, space, { id, state, resolvedAt, candidates = [{ id: "server", data: {} }] }) {
  db.prepare("INSERT INTO conflicts(id,space_id,epoch,entity,record_id,revision,state,candidates,resolved_at,selected_candidate) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(id, space.id, space.epoch, "projects", "p1", 2, state, JSON.stringify(candidates), resolvedAt, state === "resolved" ? "server" : null);
}

function seedDevice(db, id, createdAt) {
  db.prepare("INSERT INTO devices(id,token_hash,created_at) VALUES(?,?,?)").run(id, `hash-${id}`, createdAt);
}

function seedGrant(db, { id, deviceId, userId, createdAt = ago(10), lastSeen = ago(10), revokedAt = null }) {
  db.prepare("INSERT INTO grants(id,device_id,user_id,created_at,last_seen,revoked_at) VALUES(?,?,?,?,?,?)")
    .run(id, deviceId, userId, createdAt, lastSeen, revokedAt);
}

function snapshot(db) {
  const tables = ["users", "devices", "grants", "device_activity", "spaces", "records", "events", "operations", "logout_operations", "conflicts", "mail_tokens", "demo_experiences", "demo_codes", "import_previews", "event_retention"];
  return {
    counts: Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n])),
    conflicts: db.prepare("SELECT id,state,candidates,resolved_at FROM conflicts ORDER BY id").all(),
    operations: db.prepare("SELECT operation_id,body,etag,result_expired FROM operations ORDER BY operation_id").all(),
    events: db.prepare("SELECT seq,space_id,epoch,entity,record_id,action,body,created_at FROM events ORDER BY seq").all(),
    spaces: db.prepare("SELECT id,epoch,revision FROM spaces ORDER BY id").all(),
  };
}

test("保留期边界：刚好未过期的数据不会被清理", () => {
  const { db, close } = setup();
  try {
    const space = seedAccount(db, { id: "user-retention" });
    // 事件与操作结果：90 天整点保留，早 1 毫秒清理。
    const oldSeq = seedEvent(db, space, { recordId: "event-old", createdAt: iso(NOW.getTime() - 90 * DAY - 1) });
    seedEvent(db, space, { recordId: "event-edge", createdAt: iso(NOW.getTime() - 90 * DAY) });
    seedEvent(db, space, { recordId: "event-recent", createdAt: ago(1) });
    seedOperation(db, space, { operationId: "op-old", createdAt: ago(91), body: { data: { id: "p1" } } });
    seedOperation(db, space, { operationId: "op-edge", createdAt: ago(90), body: { data: { id: "p2" } } });
    seedOperation(db, space, { operationId: "op-recent", createdAt: ago(10), body: { data: { id: "p3" } } });

    seedToken(db, { token: "token-expired", userId: space.id, expiresAt: iso(NOW.getTime() - 1000) });
    seedToken(db, { token: "token-valid", userId: space.id, expiresAt: iso(NOW.getTime() + DAY) });
    seedPreview(db, space, { id: "preview-expired", expiresAt: iso(NOW.getTime() - 1000) });
    seedPreview(db, space, { id: "preview-valid", expiresAt: iso(NOW.getTime() + 60_000) });

    // 演示实例仍活跃（6 天），只清理过期体验码。
    db.prepare("INSERT INTO demo_experiences VALUES(?,?,?,?)").run("experience-live", "demo-x", "demo-y", ago(6));
    db.prepare("INSERT INTO demo_codes(code_hash,experience_id,expires_at) VALUES(?,?,?)").run("code-expired", "experience-live", iso(NOW.getTime() - 1000));
    db.prepare("INSERT INTO demo_codes(code_hash,experience_id,expires_at) VALUES(?,?,?)").run("code-valid", "experience-live", iso(NOW.getTime() + 600_000));

    // 已解决冲突：31 天前到期，29 天 23:59:59 之前未到期，open 永不过期。
    seedConflict(db, space, { id: "conflict-old", state: "resolved", resolvedAt: ago(31) });
    seedConflict(db, space, { id: "conflict-edge", state: "resolved", resolvedAt: iso(NOW.getTime() - 30 * DAY + 1000) });
    seedConflict(db, space, { id: "conflict-open", state: "open", resolvedAt: null });

    // 撤销授权：91 天前的删除并回收孤儿设备，89 天前的保留。
    seedDevice(db, "device-old", ago(200));
    seedGrant(db, { id: "grant-old", deviceId: "device-old", userId: space.id, revokedAt: ago(91) });
    db.prepare("INSERT INTO logout_operations(grant_id,fingerprint,body) VALUES(?,?,?)").run("grant-old", "fingerprint", "{}");
    seedDevice(db, "device-recent", ago(200));
    seedGrant(db, { id: "grant-recent", deviceId: "device-recent", userId: space.id, revokedAt: ago(89) });
    db.prepare("INSERT INTO logout_operations(grant_id,fingerprint,body) VALUES(?,?,?)").run("grant-recent", "fingerprint", "{}");
    seedDevice(db, "device-active", ago(200));
    seedGrant(db, { id: "grant-active", deviceId: "device-active", userId: space.id, lastSeen: ago(1) });

    const result = runMaintenance(db, { now: NOW });
    assert.equal(result.dryRun, false);
    assert.equal(result.retentionDays, 90);
    assert.equal(result.at, NOW.toISOString());
    assert.equal(result.counts.eventsPruned, 1);
    assert.equal(result.counts.eventRetentionUpdated, 1);
    assert.equal(result.counts.operationResultsExpired, 1);
    assert.equal(result.counts.mailTokensDeleted, 1);
    assert.equal(result.counts.importPreviewsDeleted, 1);
    assert.equal(result.counts.demoCodesDeleted, 1);
    assert.equal(result.counts.demoExperiencesDeleted, 0);
    assert.equal(result.counts.conflictsExpired, 1);
    assert.equal(result.counts.revokedGrantsDeleted, 1);
    assert.equal(result.counts.logoutOperationsDeleted, 1);
    assert.equal(result.counts.orphanDevicesDeleted, 1);

    assert.deepEqual(db.prepare("SELECT record_id FROM events WHERE entity='projects' ORDER BY seq").all().map((row) => row.record_id), ["event-edge", "event-recent"]);
    assert.equal(db.prepare("SELECT pruned_through FROM event_retention WHERE space_id=? AND epoch=?").get(space.id, space.epoch).pruned_through, oldSeq);
    assert.deepEqual(db.prepare("SELECT body,etag,result_expired FROM operations WHERE operation_id='op-old'").get(), { body: null, etag: null, result_expired: 1 });
    assert.notEqual(db.prepare("SELECT body FROM operations WHERE operation_id='op-edge'").get().body, null);
    assert.notEqual(db.prepare("SELECT body FROM operations WHERE operation_id='op-recent'").get().body, null);
    assert.deepEqual(db.prepare("SELECT token_hash FROM mail_tokens").all().map((row) => row.token_hash), ["token-valid"]);
    assert.deepEqual(db.prepare("SELECT id FROM import_previews").all().map((row) => row.id), ["preview-valid"]);
    assert.deepEqual(db.prepare("SELECT code_hash FROM demo_codes").all().map((row) => row.code_hash), ["code-valid"]);

    const conflicts = Object.fromEntries(db.prepare("SELECT id,state,candidates FROM conflicts").all().map((row) => [row.id, row]));
    assert.equal(conflicts["conflict-old"].state, "expired");
    assert.equal(conflicts["conflict-old"].candidates, "[]");
    assert.equal(conflicts["conflict-edge"].state, "resolved");
    assert.notEqual(conflicts["conflict-edge"].candidates, "[]");
    assert.equal(conflicts["conflict-open"].state, "open");
    const deleteEvent = db.prepare("SELECT action,body FROM events WHERE entity='conflicts' AND record_id='conflict-old'").get();
    assert.deepEqual(deleteEvent, { action: "delete", body: null });
    assert.equal(db.prepare("SELECT revision FROM spaces WHERE id=?").get(space.id).revision, 1);
    assert.deepEqual(db.prepare("SELECT id FROM grants ORDER BY id").all().map((row) => row.id), ["grant-active", "grant-recent"]);
    assert.deepEqual(db.prepare("SELECT grant_id FROM logout_operations").all().map((row) => row.grant_id), ["grant-recent"]);
    assert.deepEqual(db.prepare("SELECT id FROM devices ORDER BY id").all().map((row) => row.id), ["device-active", "device-recent"]);

    // 重复执行不会再次删改：第二次所有计数归零。
    const again = runMaintenance(db, { now: NOW });
    assert.deepEqual(Object.entries(again.counts).filter(([, value]) => value !== 0), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE record_id='conflict-old'").get().n, 1);
  } finally { close(); }
});

test("dryRun 只统计不写库", () => {
  const { db, close } = setup();
  try {
    const space = seedAccount(db, { id: "user-dry-run" });
    seedEvent(db, space, { recordId: "event-old", createdAt: ago(91) });
    seedConflict(db, space, { id: "conflict-old", state: "resolved", resolvedAt: ago(31) });
    seedToken(db, { token: "token-expired", userId: space.id, expiresAt: iso(NOW.getTime() - 1000) });
    seedPreview(db, space, { id: "preview-expired", expiresAt: iso(NOW.getTime() - 1000) });
    seedDevice(db, "device-idle", ago(200));
    const before = snapshot(db);

    const preview = runMaintenance(db, { now: NOW, dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.counts.eventsPruned, 1);
    assert.equal(preview.counts.eventRetentionUpdated, 1);
    assert.equal(preview.counts.conflictsExpired, 1);
    assert.equal(preview.counts.mailTokensDeleted, 1);
    assert.equal(preview.counts.importPreviewsDeleted, 1);
    assert.equal(preview.counts.orphanDevicesDeleted, 1);
    assert.deepEqual(snapshot(db), before);

    const real = runMaintenance(db, { now: NOW });
    assert.equal(real.counts.eventsPruned, 1);
    assert.equal(real.counts.conflictsExpired, 1);
    assert.notDeepEqual(snapshot(db), before);
  } finally { close(); }
});

test("7 天未活跃的演示实例按外键顺序整体回收", () => {
  const { db, close } = setup();
  try {
    const demoA = seedAccount(db, { id: "demo-a", kind: "demo" });
    const demoB = seedAccount(db, { id: "demo-b", kind: "demo" });
    db.prepare("INSERT INTO demo_experiences VALUES(?,?,?,?)").run("experience-stale", demoA.id, demoB.id, ago(8));
    // 尚未过期的体验码也必须先删，否则 demo_codes 的外键会挡住实例删除。
    db.prepare("INSERT INTO demo_codes(code_hash,experience_id,expires_at) VALUES(?,?,?)").run("code-pending", "experience-stale", iso(NOW.getTime() + 600_000));
    db.prepare("INSERT INTO records VALUES(?,?,?,?,?,0)").run(demoA.id, "settings", "settings", 1, "{}");
    seedEvent(db, demoA, { recordId: "task-1", entity: "tasks", createdAt: iso(NOW.getTime() - 1000) });
    seedOperation(db, demoA, { operationId: "op-demo", createdAt: iso(NOW.getTime() - 1000) });
    seedConflict(db, demoA, { id: "conflict-demo", state: "open", resolvedAt: null });
    seedPreview(db, demoA, { id: "preview-demo", expiresAt: iso(NOW.getTime() + 60_000) });
    db.prepare("INSERT INTO event_retention VALUES(?,?,?)").run(demoA.id, demoA.epoch, 5);
    seedDevice(db, "device-demo", ago(120));
    seedGrant(db, { id: "grant-demo", deviceId: "device-demo", userId: demoA.id, lastSeen: ago(8) });
    db.prepare("INSERT INTO device_activity VALUES(?,?,?)").run("device-demo", demoA.id, ago(8));

    const freshA = seedAccount(db, { id: "demo-fresh-a", kind: "demo" });
    const freshB = seedAccount(db, { id: "demo-fresh-b", kind: "demo" });
    db.prepare("INSERT INTO demo_experiences VALUES(?,?,?,?)").run("experience-fresh", freshA.id, freshB.id, ago(6));
    const personal = seedAccount(db, { id: "user-personal" });
    seedDevice(db, "device-personal", ago(1));
    seedGrant(db, { id: "grant-personal", deviceId: "device-personal", userId: personal.id, lastSeen: ago(1) });
    seedOperation(db, personal, { operationId: "op-personal", createdAt: ago(1) });

    const result = runMaintenance(db, { now: NOW });
    assert.equal(result.counts.demoExperiencesDeleted, 1);
    assert.equal(result.counts.demoCodesDeleted, 0);
    assert.equal(result.counts.demoCodesOfExperiencesDeleted, 1);
    assert.equal(result.counts.demoUsersDeleted, 2);
    assert.equal(result.counts.demoSpacesDeleted, 2);
    assert.equal(result.counts.demoRecordsDeleted, 1);
    assert.equal(result.counts.demoEventsDeleted, 1);
    assert.equal(result.counts.demoOperationsDeleted, 1);
    assert.equal(result.counts.demoConflictsDeleted, 1);
    assert.equal(result.counts.demoImportPreviewsDeleted, 1);
    assert.equal(result.counts.demoEventRetentionDeleted, 1);
    assert.equal(result.counts.demoGrantsDeleted, 1);
    assert.equal(result.counts.demoDeviceActivityDeleted, 1);
    assert.equal(result.counts.orphanDevicesDeleted, 1);

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM demo_experiences WHERE id='experience-stale'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE id IN ('demo-a','demo-b')").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM spaces WHERE id IN ('demo-a','demo-b')").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM demo_codes").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM devices WHERE id='device-demo'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM device_activity").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE space_id IN ('demo-a','demo-b')").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM event_retention").get().n, 0);
    // 新鲜实例与个人账号不受影响。
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM demo_experiences").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE id IN ('demo-fresh-a','demo-fresh-b','user-personal')").get().n, 3);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM operations WHERE operation_id='op-personal'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM grants WHERE id='grant-personal'").get().n, 1);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { close(); }
});

test("计时轮次冲突表缺省时跳过，存在时按 30 天过期", () => {
  const { db, close } = setup();
  try {
    const space = seedAccount(db, { id: "user-timer" });
    // 模拟 WP1 迁移尚未合入的数据库。
    db.exec("DROP TABLE IF EXISTS timer_conflicts");
    const absent = runMaintenance(db, { now: NOW });
    assert.equal(absent.counts.timerConflictsExpired, 0);

    db.exec("CREATE TABLE IF NOT EXISTS timer_conflicts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open', candidates TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, selected_candidate TEXT)");
    const insert = (id, state, resolvedAt) => db.prepare("INSERT INTO timer_conflicts(id,space_id,epoch,revision,state,candidates,created_at,resolved_at,selected_candidate) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, space.id, space.epoch, 2, state, JSON.stringify([{ id: "server" }]), ago(40), resolvedAt, state === "resolved" ? "server" : null);
    insert("timer-old", "resolved", ago(31));
    insert("timer-edge", "resolved", ago(29));
    insert("timer-open", "open", null);
    // 计时冲突的事件实体现行实现是 "timer-conflicts"，正文里也有候选快照，需要一并擦除。
    seedEvent(db, space, { recordId: "timer-old", entity: "timer-conflicts", createdAt: iso(NOW.getTime() - 1000), body: JSON.stringify({ id: "timer-old", state: "resolved" }) });
    seedEvent(db, space, { recordId: "timer-edge", entity: "timer-conflicts", createdAt: iso(NOW.getTime() - 1000), body: JSON.stringify({ id: "timer-edge", state: "resolved" }) });

    const result = runMaintenance(db, { now: NOW });
    assert.equal(result.counts.timerConflictsExpired, 1);
    const rows = Object.fromEntries(db.prepare("SELECT id,state,candidates FROM timer_conflicts").all().map((row) => [row.id, row]));
    assert.equal(rows["timer-old"].state, "expired");
    assert.equal(rows["timer-old"].candidates, "[]");
    assert.equal(rows["timer-edge"].state, "resolved");
    assert.equal(rows["timer-open"].state, "open");
    const bodies = Object.fromEntries(db.prepare("SELECT record_id,body FROM events WHERE entity='timer-conflicts'").all().map((row) => [row.record_id, row.body]));
    assert.equal(bodies["timer-old"], null);
    assert.notEqual(bodies["timer-edge"], null);
    // 维护作业不额外写 timer-conflicts 事件（客户端没有消费它）。
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE entity='timer-conflicts'").get().n, 2);
  } finally { close(); }
});

test("未迁移的数据库直接报错，避免半途清理", () => {
  const temporary = temporaryDatabase();
  const db = new Database(temporary.path);
  try {
    assert.throws(() => runMaintenance(db), /数据库结构不完整/);
  } finally { db.close(); temporary.dispose(); }
});

test("维护脚本输出 JSON 摘要，失败时退出码为 1", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studysteady-maintain-"));
  const file = join(directory, "studysteady.sqlite");
  initializeDatabase(file);
  const db = new Database(file);
  try {
    db.prepare("INSERT INTO mail_tokens(token_hash,user_id,purpose,email,expires_at) VALUES(?,?,?,?,?)")
      .run("expired-token", "user-cli", "reset", "student@example.cn", iso(Date.now() - 60_000));
  } finally { db.close(); }
  const run = (args) => runPython(["-m", "server", "maintain", ...args], { env: { ...process.env, RETENTION_DAYS: "" } });
  try {
    const dry = run(["--dry-run", "--db", file]);
    assert.equal(dry.status, 0, dry.stderr);
    const preview = JSON.parse(dry.stdout);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.counts.mailTokensDeleted, 1);
    const untouched = new Database(file, { readonly: true });
    try { assert.equal(untouched.prepare("SELECT COUNT(*) AS n FROM mail_tokens").get().n, 1); } finally { untouched.close(); }

    const real = run(["--db", file]);
    assert.equal(real.status, 0, real.stderr);
    assert.equal(JSON.parse(real.stdout).counts.mailTokensDeleted, 1);
    const cleaned = new Database(file, { readonly: true });
    try { assert.equal(cleaned.prepare("SELECT COUNT(*) AS n FROM mail_tokens").get().n, 0); } finally { cleaned.close(); }

    const missing = run(["--db", join(directory, "missing.sqlite")]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /数据库文件不存在/);

    const unknown = run(["--nope"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /无法识别的参数/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
