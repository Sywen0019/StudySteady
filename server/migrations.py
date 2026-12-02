# 已发布的迁移保持原样，新的表结构变化只追加版本。
MIGRATIONS = (
    (1, """CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, salt TEXT NOT NULL, email TEXT, email_verified INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', kind TEXT NOT NULL DEFAULT 'personal', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id), user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, last_seen TEXT NOT NULL, revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS device_activity(device_id TEXT NOT NULL,user_id TEXT NOT NULL,last_seen TEXT NOT NULL,PRIMARY KEY(device_id,user_id));
    CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY REFERENCES users(id), epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS records(space_id TEXT NOT NULL REFERENCES spaces(id), entity TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(space_id, entity, id));
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, epoch TEXT NOT NULL, entity TEXT NOT NULL, record_id TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_space_seq ON events(space_id, seq);
    CREATE TABLE IF NOT EXISTS operations(space_id TEXT NOT NULL, operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, body TEXT, etag TEXT, created_at TEXT NOT NULL, PRIMARY KEY(space_id, operation_id));
    CREATE TABLE IF NOT EXISTS logout_operations(grant_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conflicts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL, entity TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open', candidates TEXT NOT NULL, resolved_at TEXT);
    CREATE TABLE IF NOT EXISTS mail_tokens(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, purpose TEXT NOT NULL, email TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS demo_experiences(id TEXT PRIMARY KEY, user_a TEXT NOT NULL, user_b TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_codes(code_hash TEXT PRIMARY KEY, experience_id TEXT NOT NULL REFERENCES demo_experiences(id), expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS import_previews(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,epoch TEXT NOT NULL,base_revision INTEGER NOT NULL,body TEXT NOT NULL,items TEXT NOT NULL,expires_at TEXT NOT NULL,committed_at TEXT);"""),
    (2, """CREATE TABLE IF NOT EXISTS device_activity(device_id TEXT NOT NULL,user_id TEXT NOT NULL,last_seen TEXT NOT NULL,PRIMARY KEY(device_id,user_id));
    CREATE TABLE IF NOT EXISTS logout_operations(grant_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_experiences(id TEXT PRIMARY KEY, user_a TEXT NOT NULL, user_b TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS demo_codes(code_hash TEXT PRIMARY KEY, experience_id TEXT NOT NULL REFERENCES demo_experiences(id), expires_at TEXT NOT NULL, used_at TEXT);
    CREATE TABLE IF NOT EXISTS import_previews(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,epoch TEXT NOT NULL,base_revision INTEGER NOT NULL,body TEXT NOT NULL,items TEXT NOT NULL,expires_at TEXT NOT NULL,committed_at TEXT);"""),
    (3, """CREATE TABLE IF NOT EXISTS server_secrets(name TEXT PRIMARY KEY,value TEXT NOT NULL)"""),
    (4, """ALTER TABLE conflicts ADD COLUMN selected_candidate TEXT"""),
    (5, """ALTER TABLE operations ADD COLUMN result_expired INTEGER NOT NULL DEFAULT 0; CREATE TABLE event_retention(space_id TEXT NOT NULL,epoch TEXT NOT NULL,pruned_through INTEGER NOT NULL,PRIMARY KEY(space_id,epoch))"""),
    (6, """CREATE TABLE IF NOT EXISTS timer_conflicts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'open', candidates TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT, selected_candidate TEXT)"""),
    (7, """ALTER TABLE logout_operations ADD COLUMN request TEXT"""),
    (8, """CREATE TABLE brief_documents(id TEXT PRIMARY KEY, version TEXT NOT NULL, url TEXT NOT NULL UNIQUE, source_id TEXT NOT NULL, source_entry_id TEXT, body TEXT NOT NULL);
    CREATE VIRTUAL TABLE brief_paragraphs USING fts5(document_id UNINDEXED, version UNINDEXED, paragraph_id UNINDEXED, text, title, tokenize='unicode61');
    CREATE UNIQUE INDEX brief_entry ON brief_documents(source_id, source_entry_id) WHERE source_entry_id IS NOT NULL;
    CREATE TABLE brief_model_cache(cache_key TEXT PRIMARY KEY, result_json TEXT NOT NULL)"""),
    (9, """CREATE TABLE assistant_history(space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE, generation TEXT NOT NULL);
    CREATE TABLE assistant_turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, turn_id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(space_id,turn_id));
    CREATE INDEX assistant_turns_space_seq ON assistant_turns(space_id,seq)"""),
)
