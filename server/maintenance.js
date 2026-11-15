/**
 * StudySteady 数据维护作业（WP5）。
 *
 * 覆盖 BACKEND_REQUIREMENTS.md 的 Q-06、FR-CONFLICT-11、FR-DEMO-08 与 NFR-03 保留要求：
 * - 事件日志超过 90 天：先写 event_retention 水位再删除事件（游标过期判定依赖该表）；
 * - 操作结果超过 90 天：清空响应正文并标记 result_expired（幂等重放改返回 410）；
 * - 过期邮件令牌、导入预览、体验码；
 * - 7 天未活跃的演示实例：连带两个演示账号的空间、记录、事件、操作、冲突、授权与设备活跃记录；
 * - 已解决冲突超过 30 天：见下方“Q-06 取舍”说明；
 * - 已解决的计时轮次冲突超过 30 天（timer_conflicts 由 WP1 迁移 v6 添加，旧库缺表时跳过）；
 * - 撤销超过 90 天的 grants 及其退出幂等记录；
 * - 90 天内既无授权也无活跃记录的孤儿设备（设备 Cookie 有效期 90 天，避免误删仍在用的设备）。
 *
 * Q-06 取舍：BACKEND_REQUIREMENTS.md 只确认“未选中的已解决候选保留 30 天”，其余日志期限交给
 * 技术设计。这里的选择是“置 expired + 清空候选内容”，不删除 conflicts 行本身：
 * 1. 行还在，GET /sync/conflicts/:id 与 recoveries 才能按 FR-CONFLICT-13 返回 410
 *    CANDIDATE_EXPIRED，而不是让旧编号变成 404 让人误以为冲突从未存在；
 * 2. candidates 置 '[]'，同时清空该冲突的事件正文与幂等响应正文，候选内容不越过 30 天保留期；
 * 3. 与既有 server/app.js 的 cleanupRetention 行为一致，避免集成后回退现有测试（含
 *    “resolved 30 天后 410 + candidates 为空”的既有断言）。
 *
 * 约定：整个作业一个 db.transaction(...).immediate()；dryRun 只统计不写（用只读事务）；
 * 任意次数重复执行结果一致，第二次运行各类计数均为 0。
 */

const DAY = 86_400_000;

/** 各类数据的保留天数；与 BACKEND_REQUIREMENTS.md 已确认的期限保持一致。 */
export const RETENTION_DAYS = Object.freeze({
  events: 90,
  conflicts: 30,
  timerConflicts: 30,
  demoExperiences: 7,
  revokedGrants: 90,
  orphanDevices: 90,
});

/** 维护作业依赖的表；缺任意一张都说明迁移没跑完，直接报错而不是半途而废。 */
const REQUIRED_TABLES = [
  "users",
  "devices",
  "grants",
  "device_activity",
  "spaces",
  "records",
  "events",
  "operations",
  "logout_operations",
  "conflicts",
  "mail_tokens",
  "demo_experiences",
  "demo_codes",
  "import_previews",
  "event_retention",
];

const COUNT_KEYS = [
  "eventsPruned",
  "eventRetentionUpdated",
  "operationResultsExpired",
  "mailTokensDeleted",
  "importPreviewsDeleted",
  "demoCodesDeleted",
  "conflictsExpired",
  "timerConflictsExpired",
  "revokedGrantsDeleted",
  "logoutOperationsDeleted",
  "orphanDevicesDeleted",
  "demoExperiencesDeleted",
  "demoCodesOfExperiencesDeleted",
  "demoUsersDeleted",
  "demoSpacesDeleted",
  "demoRecordsDeleted",
  "demoEventsDeleted",
  "demoOperationsDeleted",
  "demoConflictsDeleted",
  "demoTimerConflictsDeleted",
  "demoImportPreviewsDeleted",
  "demoEventRetentionDeleted",
  "demoGrantsDeleted",
  "demoLogoutOperationsDeleted",
  "demoDeviceActivityDeleted",
];

function normalizeTime(value) {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("维护作业的时间参数无效，请传入 Date 或可解析的 ISO 时间字符串。");
  return { time, iso: new Date(time).toISOString() };
}

/**
 * 执行一次数据维护。
 * @param {import("better-sqlite3").Database} db 已迁移的数据库实例。
 * @param {{now?: Date|string, dryRun?: boolean, retentionDays?: number}} options
 *   now：以该时刻为基准计算保留期（便于测试与补跑）；retentionDays：事件与操作结果保留天数，默认 90。
 * @returns {{at: string, dryRun: boolean, retentionDays: number, counts: Record<string, number>}}
 */
export function runMaintenance(db, { now = new Date(), dryRun = false, retentionDays = RETENTION_DAYS.events } = {}) {
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw new Error("维护作业需要 better-sqlite3 数据库实例。");
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error("retentionDays 必须是 1–3650 的整数。");
  }
  const { time: baseTime, iso: at } = normalizeTime(now);
  const daysAgo = (days) => new Date(baseTime - days * DAY).toISOString();

  const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
  const missing = REQUIRED_TABLES.filter((name) => !present.has(name));
  if (missing.length) {
    throw new Error(`数据库结构不完整，缺少表：${missing.join("、")}。请先启动一次服务完成迁移，再运行维护作业。`);
  }
  const hasTimerConflicts = present.has("timer_conflicts");

  const counts = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0]));

  // 表名只来自本文件的常量，参数一律走占位符。
  const countRows = (table, where, params) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params).n;
  const removeRows = (table, where, params) => {
    if (dryRun) return countRows(table, where, params);
    return db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params).changes;
  };
  const updateRows = (table, set, where, params) => {
    if (dryRun) return countRows(table, where, params);
    return db.prepare(`UPDATE ${table} SET ${set} WHERE ${where}`).run(...params).changes;
  };
  // 与 app.js 的 event() 保持一致：写事件并推进空间版本，保证其他设备能收到删除通知。
  const emitEvent = (space, entity, recordId, action, revision, data) => {
    db.prepare("INSERT INTO events(space_id,epoch,entity,record_id,action,revision,body,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(space.id, space.epoch, entity, recordId, action, revision, data === null ? null : JSON.stringify(data), at);
    db.prepare("UPDATE spaces SET revision=revision+1 WHERE id=?").run(space.id);
  };

  /**
   * 已解决冲突到期：清空候选内容并置 expired。
   * eventEntity 是该冲突在事件流里的实体名：普通冲突为 "conflicts"，
   * 计时轮次冲突按 server/app.js 的现有实现为 "timer-conflicts"。
   * emitDeleteEvent 只对主 conflicts 表为真：客户端没有消费 timer-conflicts 事件，
   * 维护作业只擦除其正文，不额外写事件，避免与 WP1 的事件契约不一致。
   */
  function expireResolvedConflicts(table, eventEntity, cutoff, emitDeleteEvent) {
    const rows = db.prepare(`SELECT * FROM ${table} WHERE state='resolved' AND resolved_at IS NOT NULL AND resolved_at<=?`).all(cutoff);
    for (const row of rows) {
      if (dryRun) continue;
      db.prepare("UPDATE events SET body=NULL WHERE space_id=? AND epoch=? AND entity=? AND record_id=?").run(row.space_id, row.epoch, eventEntity, row.id);
      db.prepare("UPDATE operations SET body=NULL,etag=NULL,result_expired=1 WHERE space_id=? AND result_expired=0 AND body IS NOT NULL AND json_extract(body,'$.data.id')=? AND json_extract(body,'$.data.candidates') IS NOT NULL").run(row.space_id, row.id);
      db.prepare(`UPDATE ${table} SET state='expired',candidates='[]' WHERE id=?`).run(row.id);
      if (emitDeleteEvent) {
        const space = db.prepare("SELECT * FROM spaces WHERE id=?").get(row.space_id);
        if (space && space.epoch === row.epoch) emitEvent(space, "conflicts", row.id, "delete", row.revision + 1, null);
      }
    }
    return rows.length;
  }

  function run() {
    // 1. 已解决冲突：未选中候选保留 30 天（Q-06 取舍见文件头注释）。
    counts.conflictsExpired = expireResolvedConflicts("conflicts", "conflicts", daysAgo(RETENTION_DAYS.conflicts), true);
    counts.timerConflictsExpired = hasTimerConflicts
      ? expireResolvedConflicts("timer_conflicts", "timer-conflicts", daysAgo(RETENTION_DAYS.timerConflicts), false)
      : 0;

    // 2. 事件日志：先记水位再删事件，游标过期才能被 410 判定。
    const eventsCutoff = daysAgo(retentionDays);
    const ranges = db.prepare("SELECT space_id,epoch,MAX(seq) AS seq FROM events WHERE created_at<? GROUP BY space_id,epoch").all(eventsCutoff);
    if (!dryRun) {
      const record = db.prepare("INSERT INTO event_retention VALUES(?,?,?) ON CONFLICT(space_id,epoch) DO UPDATE SET pruned_through=MAX(pruned_through,excluded.pruned_through)");
      for (const row of ranges) record.run(row.space_id, row.epoch, row.seq);
    }
    counts.eventRetentionUpdated = ranges.length;
    counts.eventsPruned = removeRows("events", "created_at<?", [eventsCutoff]);

    // 3. 操作结果：正文消失后重放返回 410，不再回放旧响应。
    counts.operationResultsExpired = updateRows("operations", "body=NULL,etag=NULL,result_expired=1", "created_at<? AND result_expired=0", [eventsCutoff]);

    // 4. 一次性凭据与预览：读路径用 expires_at>now 判定有效，这里用 <= 与之一致。
    counts.mailTokensDeleted = removeRows("mail_tokens", "expires_at<=?", [at]);
    counts.importPreviewsDeleted = removeRows("import_previews", "expires_at<=?", [at]);
    counts.demoCodesDeleted = removeRows("demo_codes", "expires_at<=?", [at]);

    // 5. 7 天未活跃的演示实例：按外键顺序清理，先删引用方再删被引用方。
    const experiences = db.prepare("SELECT * FROM demo_experiences WHERE last_seen<?").all(daysAgo(RETENTION_DAYS.demoExperiences));
    for (const experience of experiences) {
      counts.demoCodesOfExperiencesDeleted += removeRows("demo_codes", "experience_id=?", [experience.id]);
      for (const userId of [experience.user_a, experience.user_b]) {
        if (hasTimerConflicts) counts.demoTimerConflictsDeleted += removeRows("timer_conflicts", "space_id=?", [userId]);
        counts.demoConflictsDeleted += removeRows("conflicts", "space_id=?", [userId]);
        counts.demoImportPreviewsDeleted += removeRows("import_previews", "space_id=?", [userId]);
        counts.demoOperationsDeleted += removeRows("operations", "space_id=?", [userId]);
        counts.demoEventsDeleted += removeRows("events", "space_id=?", [userId]);
        counts.demoEventRetentionDeleted += removeRows("event_retention", "space_id=?", [userId]);
        counts.demoRecordsDeleted += removeRows("records", "space_id=?", [userId]);
        counts.demoSpacesDeleted += removeRows("spaces", "id=?", [userId]);
        counts.demoLogoutOperationsDeleted += removeRows("logout_operations", "grant_id IN (SELECT id FROM grants WHERE user_id=?)", [userId]);
        counts.demoGrantsDeleted += removeRows("grants", "user_id=?", [userId]);
        counts.demoDeviceActivityDeleted += removeRows("device_activity", "user_id=?", [userId]);
        counts.demoUsersDeleted += removeRows("users", "id=?", [userId]);
      }
      counts.demoExperiencesDeleted += removeRows("demo_experiences", "id=?", [experience.id]);
    }

    // 6. 撤销超过 90 天的授权：退出幂等记录先删，再删授权本身。
    const grantsCutoff = daysAgo(RETENTION_DAYS.revokedGrants);
    counts.logoutOperationsDeleted = removeRows("logout_operations", "grant_id IN (SELECT id FROM grants WHERE revoked_at IS NOT NULL AND revoked_at<?)", [grantsCutoff]);
    counts.revokedGrantsDeleted = removeRows("grants", "revoked_at IS NOT NULL AND revoked_at<?", [grantsCutoff]);

    // 7. 孤儿设备：设备 Cookie 最长 90 天，超过后既无授权也无活跃记录即可回收。
    counts.orphanDevicesDeleted = removeRows("devices", "created_at<? AND NOT EXISTS (SELECT 1 FROM grants WHERE grants.device_id=devices.id) AND NOT EXISTS (SELECT 1 FROM device_activity WHERE device_activity.device_id=devices.id)", [daysAgo(RETENTION_DAYS.orphanDevices)]);

    return counts;
  }

  const task = db.transaction(run);
  // dryRun 用只读（deferred）事务，避免维护预演也要抢写锁。
  const countsResult = dryRun ? task() : task.immediate();
  return { at, dryRun, retentionDays, counts: countsResult };
}
