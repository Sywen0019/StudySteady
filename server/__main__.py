import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import uvicorn
from dotenv import load_dotenv

from .common import now_ms
from .config import port_number, production_config
from .database import ROOT, database_path, open_database, migrate
from . import brief_model, brief_sources
from .maintenance import run_maintenance


def serve(args):
    production_config()
    port = port_number(args.port if args.port is not None else os.environ.get("PORT") or "3001", "PORT", allow_zero=args.port is not None)
    host = args.host or os.environ.get("HOST") or "127.0.0.1"
    uvicorn.run(
        "server.app:create_app", factory=True, host=host, port=port, reload=args.reload,
        reload_dirs=["server"] if args.reload else None, workers=1, proxy_headers=False, server_header=False,
    )


def copy_database(source, target):
    source, target = Path(source).resolve(), Path(target).absolute()
    if source == target.resolve():
        raise ValueError("源数据库和目标文件必须不同。")
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as origin:
        created = False
        try:
            descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            created = True
            os.close(descriptor)
            with closing(sqlite3.connect(target)) as destination:
                origin.backup(destination)
        except Exception:
            if created:
                target.unlink(missing_ok=True)
            raise
    print(f"数据库副本已写入：{target}")


def maintain(args):
    path = Path(args.db or database_path()).resolve()
    raw = os.environ.get("RETENTION_DAYS", "").strip()
    days = 90
    if raw:
        try:
            days = int(raw)
        except ValueError:
            days = 0
        if not 1 <= days <= 3650:
            raise ValueError(f"RETENTION_DAYS 必须是 1–3650 的整数，当前为 {raw}。")
    if not path.is_file():
        raise ValueError(f"数据库文件不存在：{path}")
    started = now_ms()
    with closing(open_database(path, existing=True)) as db:
        result = run_maintenance(db, dry_run=args.dry_run, retention_days=days, now=args.at)
    print(json.dumps({"ok": True, "db": str(path), "elapsedMs": now_ms() - started, **result}, ensure_ascii=False, indent=2))


def refresh_briefs(args):
    with closing(open_database(args.db or database_path())) as db:
        migrate(db)
        result = brief_sources.refresh_sources(db)
        model = brief_model.ModelClient()
        for document in result["documents"]:
            document["summary"] = brief_model.summarize(document, db=db, client=model)
            brief_sources.save_summary(db, document, document["summary"])
        print(json.dumps({"documents": len(result["documents"]), "errors": result["errors"], "summaries": [d["summary"]["status"] for d in result["documents"]]}, ensure_ascii=False))


class CommandParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(1, f"无法识别的参数：{message}\n")


def main():
    parser = CommandParser(prog="python -m server")
    sub = parser.add_subparsers(dest="command", required=True)
    serving = sub.add_parser("serve")
    serving.add_argument("--host")
    serving.add_argument("--port")
    serving.add_argument("--reload", action="store_true")
    backup = sub.add_parser("backup")
    backup.add_argument("target")
    restore = sub.add_parser("restore")
    restore.add_argument("source")
    restore.add_argument("target")
    maintenance = sub.add_parser("maintain")
    maintenance.add_argument("--db")
    maintenance.add_argument("--dry-run", "-n", action="store_true")
    maintenance.add_argument("--at", help=argparse.SUPPRESS)
    refresh = sub.add_parser("brief-refresh")
    refresh.add_argument("--db")
    args = parser.parse_args()
    try:
        if args.command in ("serve", "brief-refresh") and os.environ.get("NODE_ENV") != "test":
            load_dotenv(ROOT / ".env", encoding="utf-8-sig")
        if args.command == "serve":
            serve(args)
        elif args.command == "maintain":
            maintain(args)
        elif args.command == "brief-refresh":
            refresh_briefs(args)
        else:
            copy_database(args.source if args.command == "restore" else database_path(), args.target)
    except (ValueError, OSError, sqlite3.Error) as error:
        label = "数据维护失败" if args.command == "maintain" else "执行失败"
        print(f"{label}：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
