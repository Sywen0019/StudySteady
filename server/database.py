import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from secrets import token_hex

from .common import iso
from .migrations import MIGRATIONS


ROOT = Path(__file__).resolve().parent.parent


def database_path(env=None):
    env = os.environ if env is None else env
    return env.get("STUDYSTEADY_DB_PATH") or str(ROOT / "server/data/studysteady.sqlite")


def dictionary_row(cursor, row):
    return dict(zip((column[0] for column in cursor.description), row))


class Database(sqlite3.Connection):
    def run(self, sql, *parameters):
        return self.execute(sql, parameters)

    def one(self, sql, *parameters):
        return self.execute(sql, parameters).fetchone()

    def all(self, sql, *parameters):
        return self.execute(sql, parameters).fetchall()

    @contextmanager
    def transaction(self, *, immediate=True):
        # Logout can roll back timer settlement independently of revoking the grant.
        nested = self.in_transaction
        if nested:
            self.execute("SAVEPOINT nested_write")
        else:
            self.execute("BEGIN IMMEDIATE" if immediate else "BEGIN")
        try:
            yield
            self.execute("RELEASE nested_write" if nested else "COMMIT")
        except BaseException:
            if nested:
                self.execute("ROLLBACK TO nested_write")
                self.execute("RELEASE nested_write")
            elif self.in_transaction:
                self.execute("ROLLBACK")
            raise


def open_database(path, *, existing=False):
    if existing or path != ":memory:":
        file = Path(path).resolve()
        if existing:
            path = file.as_uri() + "?mode=rw"
        else:
            file.parent.mkdir(parents=True, exist_ok=True)
            path = file
    db = sqlite3.connect(path, timeout=5, autocommit=True, factory=Database, uri=existing)
    db.row_factory = dictionary_row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def migrate(db):
    db.execute("PRAGMA journal_mode = WAL")
    with db.transaction():
        db.execute("CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)")
        for version, sql in MIGRATIONS:
            if db.one("SELECT 1 FROM migrations WHERE version=?", version):
                continue
            # executescript would commit the open migration transaction.
            for statement in sql.split(";"):
                if statement.strip():
                    db.execute(statement)
            db.run("INSERT INTO migrations VALUES(?,?)", version, iso())
        db.run("INSERT OR IGNORE INTO server_secrets VALUES('cursor',?)", token_hex(32))
    return db.one("SELECT value FROM server_secrets WHERE name='cursor'")["value"]
