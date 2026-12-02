from .common import DAY, iso, now_ms, timestamp
from .records import event


REQUIRED_TABLES = {
    "users", "devices", "grants", "device_activity", "spaces", "records", "events", "operations",
    "logout_operations", "conflicts", "mail_tokens", "demo_experiences", "demo_codes", "import_previews", "event_retention",
}
DEMO_USER_ROWS = (
    ("demoConflictsDeleted", "conflicts", "space_id=?"),
    ("demoImportPreviewsDeleted", "import_previews", "space_id=?"),
    ("demoOperationsDeleted", "operations", "space_id=?"),
    ("demoEventsDeleted", "events", "space_id=?"),
    ("demoEventRetentionDeleted", "event_retention", "space_id=?"),
    ("demoRecordsDeleted", "records", "space_id=?"),
    ("demoSpacesDeleted", "spaces", "id=?"),
    ("demoLogoutOperationsDeleted", "logout_operations", "grant_id IN (SELECT id FROM grants WHERE user_id=?)"),
    ("demoGrantsDeleted", "grants", "user_id=?"),
    ("demoDeviceActivityDeleted", "device_activity", "user_id=?"),
    ("demoUsersDeleted", "users", "id=?"),
)


def run_maintenance(db, *, now=None, dry_run=False, retention_days=90):
    if type(retention_days) is not int or not 1 <= retention_days <= 3650:
        raise ValueError("retentionDays 必须是 1–3650 的整数。")
    stamp = now_ms() if now is None else timestamp(now)
    if stamp is None:
        raise ValueError("维护作业的时间参数无效，请传入可解析的 ISO 时间字符串。")
    at = iso(stamp)
    counts = {}

    def remove(table, where, *parameters):
        if dry_run:
            return db.one(f"SELECT COUNT(*) AS n FROM {table} WHERE {where}", *parameters)["n"]
        return db.run(f"DELETE FROM {table} WHERE {where}", *parameters).rowcount

    def expire_conflicts(table, entity, *, emit_delete):
        rows = db.all(f"SELECT * FROM {table} WHERE state='resolved' AND resolved_at<=?", iso(stamp - 30 * DAY))
        if not dry_run:
            for row in rows:
                db.run("UPDATE events SET body=NULL WHERE space_id=? AND epoch=? AND entity=? AND record_id=?", row["space_id"], row["epoch"], entity, row["id"])
                db.run(
                    "UPDATE operations SET body=NULL,etag=NULL,result_expired=1 WHERE space_id=? AND result_expired=0 "
                    "AND body IS NOT NULL AND json_extract(body,'$.data.id')=? AND json_extract(body,'$.data.candidates') IS NOT NULL",
                    row["space_id"], row["id"],
                )
                db.run(f"UPDATE {table} SET state='expired',candidates='[]' WHERE id=?", row["id"])
                if emit_delete:
                    space = db.one("SELECT * FROM spaces WHERE id=?", row["space_id"])
                    if space and space["epoch"] == row["epoch"]:
                        event(db, space, entity, row["id"], "delete", row["revision"] + 1, None, stamp=at)
        return len(rows)

    with db.transaction(immediate=not dry_run):
        tables = {row["name"] for row in db.all("SELECT name FROM sqlite_master WHERE type='table'")}
        if missing := REQUIRED_TABLES - tables:
            names = "、".join(sorted(missing))
            raise ValueError(f"数据库结构不完整，缺少表：{names}。请先启动一次服务完成迁移，再运行维护作业。")
        has_timer_conflicts = "timer_conflicts" in tables
        counts["conflictsExpired"] = expire_conflicts("conflicts", "conflicts", emit_delete=True)
        counts["timerConflictsExpired"] = expire_conflicts("timer_conflicts", "timer-conflicts", emit_delete=False) if has_timer_conflicts else 0

        cutoff = iso(stamp - retention_days * DAY)
        ranges = db.all("SELECT space_id,epoch,MAX(seq) AS seq FROM events WHERE created_at<? GROUP BY space_id,epoch", cutoff)
        if not dry_run:
            for row in ranges:
                db.run(
                    "INSERT INTO event_retention VALUES(?,?,?) ON CONFLICT(space_id,epoch) "
                    "DO UPDATE SET pruned_through=MAX(pruned_through,excluded.pruned_through)",
                    row["space_id"], row["epoch"], row["seq"],
                )
        counts["eventRetentionUpdated"] = len(ranges)
        counts["eventsPruned"] = remove("events", "created_at<?", cutoff)
        predicate = "created_at<? AND result_expired=0"
        if dry_run:
            expired = db.one(f"SELECT COUNT(*) AS n FROM operations WHERE {predicate}", cutoff)["n"]
        else:
            expired = db.run(f"UPDATE operations SET body=NULL,etag=NULL,result_expired=1 WHERE {predicate}", cutoff).rowcount
        counts["operationResultsExpired"] = expired
        for key, table in (("mailTokensDeleted", "mail_tokens"), ("importPreviewsDeleted", "import_previews"), ("demoCodesDeleted", "demo_codes")):
            counts[key] = remove(table, "expires_at<=?", at)

        for key, *_ in DEMO_USER_ROWS:
            counts[key] = 0
        counts.update(demoExperiencesDeleted=0, demoCodesOfExperiencesDeleted=0, demoTimerConflictsDeleted=0)
        experiences = db.all("SELECT * FROM demo_experiences WHERE last_seen<?", iso(stamp - 7 * DAY))
        for experience in experiences:
            counts["demoCodesOfExperiencesDeleted"] += remove("demo_codes", "experience_id=?", experience["id"])
            for user_id in (experience["user_a"], experience["user_b"]):
                if has_timer_conflicts:
                    counts["demoTimerConflictsDeleted"] += remove("timer_conflicts", "space_id=?", user_id)
                for key, table, predicate in DEMO_USER_ROWS:
                    counts[key] += remove(table, predicate, user_id)
            counts["demoExperiencesDeleted"] += remove("demo_experiences", "id=?", experience["id"])

        cutoff = iso(stamp - 90 * DAY)
        revoked = "revoked_at IS NOT NULL AND revoked_at<?"
        counts["logoutOperationsDeleted"] = remove("logout_operations", f"grant_id IN (SELECT id FROM grants WHERE {revoked})", cutoff)
        counts["revokedGrantsDeleted"] = remove("grants", revoked, cutoff)
        counts["orphanDevicesDeleted"] = remove(
            "devices", "created_at<? AND NOT EXISTS (SELECT 1 FROM grants WHERE grants.device_id=devices.id) "
            "AND NOT EXISTS (SELECT 1 FROM device_activity WHERE device_activity.device_id=devices.id)", cutoff,
        )
    return {"at": at, "dryRun": dry_run, "retentionDays": retention_days, "counts": counts}
