use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS conversations(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    account TEXT NOT NULL DEFAULT '',
    external_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'private',
    avatar TEXT NOT NULL DEFAULT '',
    last_ts INTEGER NOT NULL DEFAULT 0,
    cursor_ts INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(source, account, external_id)
);
CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    sender_id TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '',
    is_self INTEGER,
    type_code INTEGER,
    type_label TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    imported_at INTEGER NOT NULL,
    UNIQUE(conversation_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conversation_id, ts);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);

CREATE TABLE IF NOT EXISTS media(
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    thumb TEXT NOT NULL DEFAULT '',
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL DEFAULT 0,
    mtime REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_media_kind ON media(kind);

CREATE TABLE IF NOT EXISTS source_state(
    source TEXT PRIMARY KEY,
    last_run_ts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
);
"#;

pub fn now_sec() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct ConvInput {
    pub source: String,
    pub account: String,
    pub external_id: String,
    pub name: String,
    pub kind: String,
    pub last_ts: i64,
}

#[derive(Debug, Clone)]
pub struct MsgInput {
    pub external_id: String,
    pub ts: i64,
    pub sender_id: String,
    pub sender_name: String,
    pub is_self: Option<bool>,
    pub type_code: Option<i64>,
    pub type_label: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct MediaInput {
    pub external_id: String,
    pub kind: String,
    pub path: String,
    pub name: String,
    pub thumb: String,
    pub width: i64,
    pub height: i64,
    pub size: i64,
    pub mtime: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecentMsgRow {
    pub id: i64,
    #[serde(rename = "conversationId")]
    pub conversation_id: i64,
    pub source: String,
    #[serde(rename = "convName")]
    pub conv_name: String,
    pub ts: i64,
    #[serde(rename = "senderName")]
    pub sender_name: String,
    #[serde(rename = "isSelf")]
    pub is_self: Option<bool>,
    pub content: String,
}

pub struct ArchiveStore {
    pub path: PathBuf,
    pub conn: Connection,
}

impl ArchiveStore {
    pub fn open(path: &Path, ephemeral: bool) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        let conn = Connection::open(path).map_err(|e| format!("打开归档库失败：{e}"))?;
        let sync_mode = if ephemeral { "OFF" } else { "NORMAL" };
        conn.execute_batch(&format!(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous={sync_mode};
             PRAGMA temp_store=MEMORY;
             PRAGMA cache_size=-32000;
             PRAGMA busy_timeout=30000;
             {SCHEMA}"
        ))
        .map_err(|e| format!("初始化归档库表结构失败：{e}"))?;
        Ok(Self {
            path: path.to_path_buf(),
            conn,
        })
    }

    pub fn open_readonly(path: &Path) -> Result<Self, String> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("只读打开归档库失败：{e}"))?;
        let _ = conn.execute_batch("PRAGMA busy_timeout=30000;");
        Ok(Self {
            path: path.to_path_buf(),
            conn,
        })
    }

    pub fn upsert_conversation(&self, conv: &ConvInput) -> Result<i64, String> {
        let ts = now_sec();
        let id: i64 = self
            .conn
            .query_row(
                "INSERT INTO conversations(source, account, external_id, name, kind, avatar,
                                           last_ts, meta, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, '{}', ?7, ?7)
                 ON CONFLICT(source, account, external_id) DO UPDATE SET
                     name = CASE WHEN excluded.name != '' THEN excluded.name ELSE conversations.name END,
                     kind = excluded.kind,
                     last_ts = MAX(conversations.last_ts, excluded.last_ts),
                     updated_at = excluded.updated_at
                 RETURNING id",
                params![
                    conv.source,
                    conv.account,
                    conv.external_id,
                    conv.name,
                    conv.kind,
                    conv.last_ts,
                    ts
                ],
                |r| r.get(0),
            )
            .map_err(|e| format!("写入会话失败：{e}"))?;
        Ok(id)
    }

    pub fn add_messages_bulk(
        &mut self,
        conv_id: i64,
        messages: &[MsgInput],
    ) -> Result<(usize, i64), String> {
        if messages.is_empty() {
            return Ok((0, 0));
        }
        let ts_now = now_sec();
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启事务失败：{e}"))?;
        let before: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
                params![conv_id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let mut max_ts = 0i64;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO messages(conversation_id, external_id, ts, sender_id, sender_name,
                                          is_self, type_code, type_label, content, imported_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(conversation_id, external_id) DO UPDATE SET
                         ts = excluded.ts,
                         sender_name = excluded.sender_name,
                         type_code = excluded.type_code,
                         type_label = excluded.type_label,
                         content = excluded.content
                     WHERE messages.content IS NOT excluded.content
                        OR messages.type_code IS NOT excluded.type_code
                        OR messages.sender_name IS NOT excluded.sender_name",
                )
                .map_err(|e| format!("预编译消息写入失败：{e}"))?;
            for m in messages {
                if m.ts > max_ts {
                    max_ts = m.ts;
                }
                let is_self_i: Option<i64> = m.is_self.map(|b| if b { 1 } else { 0 });
                let _ = stmt.execute(params![
                    conv_id,
                    m.external_id,
                    m.ts,
                    m.sender_id,
                    m.sender_name,
                    is_self_i,
                    m.type_code,
                    m.type_label,
                    m.content,
                    ts_now,
                ]);
            }
        }
        let after: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
                params![conv_id],
                |r| r.get(0),
            )
            .unwrap_or(before);
        let added = (after - before).max(0) as usize;
        let _ = tx.execute(
            "UPDATE conversations
             SET message_count = message_count + ?1,
                 last_ts = MAX(last_ts, ?2),
                 cursor_ts = MAX(cursor_ts, ?2),
                 updated_at = ?3
             WHERE id = ?4",
            params![added as i64, max_ts, ts_now, conv_id],
        );
        tx.commit().map_err(|e| format!("提交消息事务失败：{e}"))?;
        Ok((added, max_ts))
    }

    pub fn attach_media_bulk(
        &mut self,
        conv_id: i64,
        items: &[MediaInput],
    ) -> Result<usize, String> {
        if items.is_empty() {
            return Ok(0);
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启附件事务失败：{e}"))?;
        let mut id_map: HashMap<String, i64> = HashMap::new();
        {
            let mut q = tx
                .prepare_cached(
                    "SELECT id FROM messages WHERE conversation_id = ?1 AND external_id = ?2",
                )
                .map_err(|e| format!("查询消息 ID 失败：{e}"))?;
            for it in items {
                if let Ok(mid) = q.query_row(params![conv_id, it.external_id], |r| r.get::<_, i64>(0))
                {
                    id_map.insert(it.external_id.clone(), mid);
                }
            }
        }
        let mut count = 0usize;
        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO media(message_id, kind, path, name, thumb, width, height, size, mtime)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(message_id) DO UPDATE SET
                         kind = excluded.kind, path = excluded.path, name = excluded.name,
                         thumb = excluded.thumb, width = excluded.width, height = excluded.height,
                         size = excluded.size, mtime = excluded.mtime",
                )
                .map_err(|e| format!("预编译附件写入失败：{e}"))?;
            for it in items {
                if let Some(&mid) = id_map.get(&it.external_id) {
                    if ins
                        .execute(params![
                            mid, it.kind, it.path, it.name, it.thumb, it.width, it.height, it.size,
                            it.mtime
                        ])
                        .is_ok()
                    {
                        count += 1;
                    }
                }
            }
        }
        tx.commit().map_err(|e| format!("提交附件事务失败：{e}"))?;
        Ok(count)
    }

    pub fn record_source(&self, source: &str, status: &str, detail: &str) {
        let _ = self.conn.execute(
            "INSERT INTO source_state(source, last_run_ts, status, detail) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(source) DO UPDATE SET
                 last_run_ts = excluded.last_run_ts, status = excluded.status, detail = excluded.detail",
            params![source, now_sec(), status, detail],
        );
    }

    pub fn recent_messages(
        &self,
        since_ts: i64,
        after_id: i64,
        limit: i64,
    ) -> Result<(Vec<RecentMsgRow>, bool, i64), String> {
        let fetch_limit = limit.clamp(1, 5000) + 1;
        let mut stmt = self
            .conn
            .prepare(
                "SELECT m.id, m.conversation_id, c.source, c.name, m.ts, m.sender_name, m.is_self, m.content
                 FROM messages m
                 JOIN conversations c ON m.conversation_id = c.id
                 WHERE m.ts >= ?1 AND m.id > ?2
                 ORDER BY m.id ASC
                 LIMIT ?3",
            )
            .map_err(|e| format!("查询近期消息失败：{e}"))?;
        let mut rows: Vec<RecentMsgRow> = stmt
            .query_map(params![since_ts, after_id, fetch_limit], |r| {
                let is_self_raw: Option<i64> = r.get(6)?;
                Ok(RecentMsgRow {
                    id: r.get(0)?,
                    conversation_id: r.get(1)?,
                    source: r.get(2)?,
                    conv_name: r.get(3)?,
                    ts: r.get(4)?,
                    sender_name: r.get(5)?,
                    is_self: is_self_raw.map(|v| v != 0),
                    content: r.get(7)?,
                })
            })
            .map_err(|e| format!("读取近期消息失败：{e}"))?
            .filter_map(Result::ok)
            .collect();
        let has_more = rows.len() as i64 > limit;
        if has_more {
            rows.truncate(limit as usize);
        }
        let next_after = rows.last().map(|r| r.id).unwrap_or(after_id);
        Ok((rows, has_more, next_after))
    }

    pub fn media_messages(&self, since_ts: i64) -> Vec<(i64, String, String, String, String)> {
        let Ok(mut stmt) = self.conn.prepare(
            "SELECT md.message_id, md.kind, md.path, md.name, m.content
             FROM media md
             JOIN messages m ON m.id = md.message_id
             WHERE md.kind IN ('file', 'image') AND md.path != '' AND m.ts >= ?1
             ORDER BY m.ts DESC",
        ) else {
            return Vec::new();
        };
        stmt.query_map(params![since_ts], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map(|iter| iter.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    pub fn apply_texts(&mut self, updates: &[(i64, String)]) -> Result<(), String> {
        if updates.is_empty() {
            return Ok(());
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启更新事务失败：{e}"))?;
        {
            let mut stmt = tx
                .prepare_cached("UPDATE messages SET content = ?1 WHERE id = ?2")
                .map_err(|e| format!("预编译回填失败：{e}"))?;
            for (mid, txt) in updates {
                let _ = stmt.execute(params![txt, mid]);
            }
        }
        tx.commit().map_err(|e| format!("提交回填失败：{e}"))
    }

    pub fn search(&self, query: &str, limit: i64) -> Vec<Value> {
        let q = query.trim();
        if q.is_empty() {
            return Vec::new();
        }
        let like = format!("%{}%", q.replace('%', "\\%").replace('_', "\\_"));
        let Ok(mut stmt) = self.conn.prepare(
            "SELECT m.id, m.conversation_id, m.ts, m.sender_name, m.content, c.name, c.source
             FROM messages m
             JOIN conversations c ON m.conversation_id = c.id
             WHERE m.content LIKE ?1 ESCAPE '\\'
             ORDER BY m.ts DESC
             LIMIT ?2",
        ) else {
            return Vec::new();
        };
        stmt.query_map(params![like, limit.clamp(1, 200)], |r| {
            let content: String = r.get(4)?;
            let snippet: String = content.chars().take(140).collect();
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "conversationId": r.get::<_, i64>(1)?,
                "ts": r.get::<_, i64>(2)?,
                "senderName": r.get::<_, String>(3)?,
                "content": content,
                "snippet": snippet,
                "convName": r.get::<_, String>(5)?,
                "source": r.get::<_, String>(6)?,
            }))
        })
        .map(|it| it.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }
}

pub fn purge_archive(db_path: &Path) -> bool {
    let mut removed = false;
    for suffix in ["", "-wal", "-shm"] {
        let p = if suffix.is_empty() {
            db_path.to_path_buf()
        } else {
            PathBuf::from(format!("{}{}", db_path.to_string_lossy(), suffix))
        };
        if p.is_file() && fs::remove_file(&p).is_ok() {
            removed = true;
        }
    }
    removed
}
