"""和鸣桌面端的本机桥：换行分隔的 JSON，经 stdin/stdout 与 Electron 主进程通信。

为什么要 stdio 而不是 HTTP：聊天归档是个人数据，桥只应与拉起它的桌面进程通信。
不开端口、不监听回环地址、不引入 token，进程一退出通道就消失。

协议（每行一个 JSON 对象）：
    请求  {"id": 1, "method": "conversations", "params": {...}}
    成功  {"id": 1, "ok": true, "result": ...}
    失败  {"id": 1, "ok": false, "error": {"type": "...", "message": "..."}}
    事件  {"event": "progress", "phase": "sync", "stage": "...", ...}

stdout 只允许出现协议行；运行期的普通 print 全部改道 stderr，避免污染协议。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

from . import __version__
from . import agenda as agenda_mod
from .config import (
    CONFIG_PATH,
    HOME,
    detect_sources,
    ensure_detected_config,
    load_config,
    source_status,
)
from .store import Store

PROTOCOL_VERSION = 1

#: 单行请求上限：消息正文不经过这里，正常请求只有几 KB。
MAX_LINE_BYTES = 4 * 1024 * 1024

_ALLOWED_METHODS = {
    "ping",
    "status",
    "conversations",
    "messages",
    "messages.recent",
    "search",
    "agenda",
    "sync",
    "archive.purge",
    "schedule.sync_ephemeral_logs",
    "schedule.optimize",
    "timetable.import",
    "timetable.expand",
    "config.summary",
    "config.detect",
    "shutdown",
}

#: 这些方法可能跑几分钟（采集/语音转写），单独放宽超时。
_LONG_METHODS = {"sync"}

_OUT = sys.stdout


def _emit(payload: dict) -> None:
    _OUT.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    _OUT.flush()


def _error(request_id: Any, exc: BaseException) -> dict:
    message = str(exc) or exc.__class__.__name__
    if len(message) > 800:
        message = message[:800] + "…"
    return {
        "id": request_id,
        "ok": False,
        "error": {"type": exc.__class__.__name__, "message": message},
    }


def _row(row: Any) -> dict:
    return {key: row[key] for key in row.keys()}


def _int_param(params: dict, name: str, default: int, low: int, high: int) -> int:
    value = params.get(name, default)
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = default
    return max(low, min(high, number))


def _bool_param(params: dict, name: str, default: bool = False) -> bool:
    value = params.get(name, default)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return bool(value)


def _conversation(row: Any) -> dict:
    item = _row(row)
    meta: Any = {}
    try:
        meta = json.loads(item.get("meta") or "{}")
    except (TypeError, ValueError):
        meta = {}
    item["meta"] = meta if isinstance(meta, dict) else {}
    return item


def _message(row: Any) -> dict:
    item = _row(row)
    if item.get("is_self") is not None:
        item["is_self"] = bool(item["is_self"])
    return item


def _media(row: Any) -> dict:
    item = _row(row)
    # 路径是归档库里的本机绝对路径：只回给桌面端，页面不把它渲染成链接。
    return {
        "messageId": item["message_id"],
        "kind": item["kind"],
        "name": item["name"],
        "width": item["width"],
        "height": item["height"],
        "size": item["size"],
        "hasPath": bool(item["path"]),
    }


class _Progress:
    """把采集进度节流成事件：扫描时回调很密，全部转发会把管道塞满。"""

    def __init__(self, phase: str, min_interval: float = 0.1) -> None:
        self.phase = phase
        self.min_interval = min_interval
        self.last = 0.0
        self.last_stage = ""

    def __call__(self, stage: str, current: int, total: int) -> None:
        now = time.monotonic()
        finished = total > 0 and current >= total
        if not finished and now - self.last < self.min_interval:
            return
        self.last = now
        self.last_stage = stage
        _emit(
            {
                "event": "progress",
                "phase": self.phase,
                "stage": str(stage)[:200],
                "current": int(current),
                "total": int(total),
            }
        )


def _open_store(cfg: Any, create: bool = False) -> Store | None:
    path = cfg.archive_db
    if not create and not path.is_file():
        return None
    return Store(path, readonly=not create)


def _config_summary(cfg: Any) -> dict:
    """只回非敏感配置；密钥、口令、Webhook 一律不出桥。

    路径（微信目录 / QQNT 库 / 导出目录）是本机路径，回给本机 UI 用于展示
    「已识别 / 未找到」，不属于敏感信息。
    """
    raw = cfg.raw
    push = raw.get("push") or {}
    llm = raw.get("llm") or {}
    # 已配置路径优先；缺失时做一次本机检测（只读，不写配置）。
    detected = source_status(cfg)
    return {
        "dataDir": str(cfg.data_dir),
        "configPath": str(CONFIG_PATH),
        "autoDetect": bool(raw.get("auto_detect", True)),
        "autoSyncOnStart": bool(raw.get("auto_sync_on_start", True)),
        "wechat": {
            "enabled": bool((raw.get("wechat") or {}).get("enabled", True)),
            "dbDir": detected["wechat"]["db_dir"],
            "detected": detected["wechat"]["detected"],
        },
        "qq": {
            "enabled": bool((raw.get("qq") or {}).get("enabled", True)),
            "mode": (raw.get("qq") or {}).get("mode", "nt"),
            "ntAccount": detected["qq"]["nt_account"],
            "ntDb": detected["qq"]["nt_db"],
            "exportDir": detected["qq"]["export_dir"],
            "detected": detected["qq"]["detected"],
            "exportDetected": detected["qq"]["export_detected"],
        },
        "voice": {"enabled": bool((raw.get("voice") or {}).get("enabled", True))},
        "kb": {
            "vault": (raw.get("kb") or {}).get("vault", ""),
            "autoExport": bool((raw.get("kb") or {}).get("auto_export", True)),
        },
        "digest": {
            "enabled": bool((raw.get("digest") or {}).get("enabled", True)),
            "intervalMin": (raw.get("digest") or {}).get("interval_min", 60),
        },
        "agent": {"enabled": bool((raw.get("agent") or {}).get("enabled", True))},
        "push": {
            "enabled": bool(push.get("enabled", False)),
            "channel": push.get("channel", "smtp"),
            "hasCredentials": bool(
                push.get("wecom_bot_secret") or push.get("wecom_webhook") or push.get("smtp_pass")
            ),
        },
        "llm": {
            "enabled": bool(llm.get("enabled", False)),
            "baseUrl": llm.get("base_url", ""),
            "model": llm.get("model", ""),
            "hasKey": bool(llm.get("api_key")),
            "allowRemote": bool(llm.get("allow_remote", False)),
        },
    }


class Bridge:
    def __init__(self) -> None:
        self._store: Store | None = None
        self._stop = False

    @property
    def cfg(self) -> Any:
        return load_config(create=False)

    def _store_read(self) -> Store | None:
        if self._store is None:
            self._store = _open_store(self.cfg, create=False)
        return self._store

    def close(self) -> None:
        if self._store is not None:
            try:
                self._store.close()
            finally:
                self._store = None

    # ---------- 方法 ----------

    def ping(self, _params: dict) -> dict:
        cfg = self.cfg
        db = cfg.archive_db
        return {
            "app": "infohub",
            "version": __version__,
            "protocol": PROTOCOL_VERSION,
            "home": str(HOME),
            "python": sys.executable,
            "configPath": str(CONFIG_PATH),
            "configExists": CONFIG_PATH.is_file(),
            "dbPath": str(db),
            "hasDb": db.is_file(),
        }

    def status(self, _params: dict) -> dict:
        cfg = self.cfg
        db = cfg.archive_db
        result: dict = {
            "home": str(HOME),
            "configPath": str(CONFIG_PATH),
            "configExists": CONFIG_PATH.is_file(),
            "dbPath": str(db),
            "hasDb": db.is_file(),
            "config": _config_summary(cfg),
            "stats": {"conversations": 0, "messages": 0, "per_source": {}},
            "sources": {},
            "events": 0,
            "media": {},
            "dbBytes": 0,
        }
        try:
            result["dbBytes"] = db.stat().st_size
        except OSError:
            pass
        store = self._store_read()
        if store is None:
            return result
        result["stats"] = store.stats()
        result["sources"] = {
            key: {"status": row["status"], "lastRun": row["last_run_ts"], "detail": row["detail"]}
            for key, row in store.source_states().items()
        }
        result["events"] = store.event_count()
        result["media"] = store.media_stats()
        try:
            row = store.conn.execute("SELECT MAX(ts) AS last_ts FROM messages").fetchone()
            result["lastMessageTs"] = int(row["last_ts"] or 0) if row else 0
        except Exception:
            result["lastMessageTs"] = 0
        return result

    def conversations(self, params: dict) -> dict:
        store = self._store_read()
        if store is None:
            return {"items": [], "dbMissing": True}
        source = params.get("source")
        if source not in (None, "", "qq", "wechat"):
            raise ValueError("source 只能是 qq / wechat")
        keyword = str(params.get("keyword") or "")[:200]
        limit = _int_param(params, "limit", 500, 1, 5000)
        rows = store.list_conversations(source=source or None, keyword=keyword)
        return {
            "items": [_conversation(row) for row in rows[:limit]],
            "total": len(rows),
        }

    def messages(self, params: dict) -> dict:
        try:
            conv_id = int(params.get("conversationId") or 0)
        except (TypeError, ValueError):
            conv_id = 0
        if conv_id <= 0:
            raise ValueError("缺少 conversationId")
        limit = _int_param(params, "limit", 400, 1, 1000)
        before = params.get("beforeTs")
        before_ts = None
        if before not in (None, "", 0):
            before_ts = _int_param(params, "beforeTs", 0, 1, 2**31 - 1)
        raw_id = params.get("beforeId")
        before_id = _int_param(params, "beforeId", 0, 1, 2**63 - 1) if raw_id not in (None, "", 0) else None
        store = self._store_read()
        if store is None:
            return {"dbMissing": True, "conversation": None, "items": []}
        conv = store.get_conversation(conv_id)
        if conv is None:
            raise ValueError("会话不存在")
        rows = store.get_messages(conv_id, limit=limit, before_ts=before_ts, before_id=before_id)
        media = store.media_for([row["id"] for row in rows])
        items = []
        for row in rows:
            item = _message(row)
            found = media.get(int(row["id"]))
            item["media"] = _media(found) if found else None
            items.append(item)
        return {
            "conversation": _conversation(conv),
            "items": items,
            "hasMore": len(rows) >= limit,
            "beforeTs": rows[0]["ts"] if rows else before_ts,
            "beforeId": rows[0]["id"] if rows else before_id,
        }

    def messages_recent(self, params: dict) -> dict:
        """按时间窗口批量读取全部会话的非空文本消息，支持 afterId 游标翻页。"""
        raw_since_ts = params.get("sinceTs")
        if raw_since_ts not in (None, "", 0):
            since_ts = _int_param(params, "sinceTs", 0, 0, 2**31 - 1)
        else:
            since_days = _int_param(params, "sinceDays", 30, 0, 3650)
            since_ts = max(0, int(time.time()) - since_days * 86400) if since_days > 0 else 0
        after_id = _int_param(params, "afterId", 0, 0, 2**63 - 1)
        limit = _int_param(params, "limit", 2000, 1, 5000)
        max_chars = _int_param(params, "maxChars", 600, 100, 4000)
        store = self._store_read()
        if store is None:
            return {"dbMissing": True, "items": [], "hasMore": False, "nextAfterId": after_id}
        rows = store.recent_messages(since_ts=since_ts, after_id=after_id, limit=limit)
        items = []
        for row in rows:
            text = str(row["content"] or "")
            if len(text) > max_chars:
                text = text[:max_chars]
            items.append(
                {
                    "id": int(row["id"]),
                    "conversationId": int(row["conversation_id"]),
                    "source": str(row["source"] or "wechat"),
                    "convName": str(row["conv_name"] or ""),
                    "convKind": str(row["conv_kind"] or "private"),
                    "ts": int(row["ts"] or 0),
                    "senderName": str(row["sender_name"] or ""),
                    "isSelf": bool(row["is_self"]) if row["is_self"] is not None else False,
                    "content": text,
                }
            )
        return {
            "items": items,
            "hasMore": len(rows) >= limit,
            "nextAfterId": int(rows[-1]["id"]) if rows else after_id,
            "sinceTs": since_ts,
        }

    def search(self, params: dict) -> dict:
        query = str(params.get("query") or "").strip()
        if not query:
            return {"items": [], "query": ""}
        if len(query) > 200:
            query = query[:200]
        limit = _int_param(params, "limit", 100, 1, 500)
        store = self._store_read()
        if store is None:
            return {"items": [], "query": query, "dbMissing": True}
        items = []
        for row in store.search(query, limit=limit):
            items.append(
                {
                    "id": row["id"],
                    "conversationId": row["conversation_id"],
                    "ts": row["ts"],
                    "senderName": row["sender_name"],
                    "content": row["content"],
                    "snippet": row["snippet"],
                    "convName": row["conv_name"],
                    "source": row["source"],
                }
            )
        return {"items": items, "query": query}

    def agenda(self, params: dict) -> dict:
        days = _int_param(params, "days", 14, 0, 365)
        overdue = _int_param(params, "overdue", 30, 0, 365)
        rebuild = _bool_param(params, "rebuild")
        cfg = self.cfg
        if not cfg.archive_db.is_file():
            return {"items": [], "summary": {"overdue": 0, "today": 0, "week": 0, "total": 0}, "dbMissing": True}
        self.close()
        store = Store(cfg.archive_db, readonly=not rebuild)
        try:
            if rebuild:
                agenda_mod.rebuild(store)
                store.set_agenda_cursor(store.max_message_id(), "manual rebuild")
            now = int(time.time())
            rows = store.agenda(now - overdue * 86400, now + days * 86400)
            items = []
            for row in rows:
                items.append(
                    {
                        "id": row["id"],
                        "messageId": row["message_id"],
                        "conversationId": row["conversation_id"],
                        "title": row["title"],
                        "detail": row["detail"],
                        "dueTs": row["due_ts"],
                        "dueText": row["due_text"],
                        "allDay": bool(row["all_day"]),
                        "kind": row["kind"],
                        "status": row["status"],
                        "convName": row["conv_name"],
                        "source": row["source"],
                        "senderName": row["sender_name"],
                        "msgTs": row["msg_ts"],
                    }
                )
            overdue_n, today_n, week_n = agenda_mod.summary(rows, now)
            return {
                "items": items,
                "summary": {"overdue": overdue_n, "today": today_n, "week": week_n, "total": len(items)},
            }
        finally:
            store.close()

    def sync(self, params: dict) -> dict:
        raw_sources = params.get("sources")
        if raw_sources in (None, ""):
            sources = ["qq", "wechat"]
        elif isinstance(raw_sources, list) and all(s in ("qq", "wechat") for s in raw_sources):
            sources = list(dict.fromkeys(raw_sources))
        else:
            raise ValueError("sources 只能是 qq / wechat 的数组")
        full = _bool_param(params, "full")
        archive = _bool_param(params, "archive")
        skip_agenda = _bool_param(params, "skipAgenda")
        skip_voice = _bool_param(params, "skipVoice")
        ephemeral = _bool_param(params, "ephemeral")
        raw_since_ts = params.get("sinceTs")
        if raw_since_ts not in (None, "", 0):
            min_since_ts = _int_param(params, "sinceTs", 0, 0, 2**31 - 1)
        elif params.get("sinceDays") not in (None, "", 0):
            since_days = _int_param(params, "sinceDays", 30, 0, 3650)
            min_since_ts = max(0, int(time.time()) - since_days * 86400) if since_days > 0 else 0
        else:
            min_since_ts = 0
        cfg = load_config(create=True)
        progress = _Progress("sync")
        self.close()
        store = Store(cfg.archive_db, ephemeral=ephemeral)
        try:
            from .sync import sync_all  # 依赖采集包，延迟到真正采集时再导入

            reports = sync_all(
                cfg,
                store=store,
                sources=sources,
                full=full,
                progress=progress,
                min_since_ts=min_since_ts,
                skip_voice=skip_voice,
            )
            agenda_changed = None if skip_agenda else agenda_mod.update_agenda(store, cfg)
            kb_stats = None
            if archive and (cfg.kb or {}).get("auto_export"):
                from .kb import export_all

                kb_stats = export_all(cfg, store, progress=_Progress("kb"))
            return {
                "reports": [
                    {
                        "source": report.source,
                        "conversations": report.conversations,
                        "added": report.added,
                        "updated": report.updated,
                        "scannedFiles": report.scanned_files,
                        "skipped": report.skipped,
                        "errors": report.errors,
                        "elapsed": round(report.elapsed, 2),
                    }
                    for report in reports
                ],
                "agenda": agenda_changed,
                "kb": kb_stats,
            }
        except ImportError as exc:
            raise RuntimeError(
                "缺少 InfoHub 采集依赖（wechatauto-replica / zstandard / cryptography 等）。"
                "请把「Python 解释器」指向 InfoHub 的虚拟环境，或在打包时安装这些依赖。"
                f" 原始错误：{exc}"
            ) from exc
        finally:
            store.close()
            self._store = None

    def config_summary(self, _params: dict) -> dict:
        return _config_summary(self.cfg)

    def config_detect(self, _params: dict) -> dict:
        """自动识别 QQ / 微信信息目录；必要时把空配置项写回 config.json。

        只做识别与配置补全，**不采集**——采集仍由 `sync` 显式触发，
        前端据此决定是否在「首次连接」时调用一次 sync。
        """
        cfg = load_config(create=True)
        sources = detect_sources()
        applied = ensure_detected_config(cfg)
        return {
            "applied": bool(applied),
            "sources": sources,
            "summary": _config_summary(cfg),
        }

    def schedule_sync_ephemeral_logs(self, params: dict) -> dict:
        """阅后即焚聊天日志分析与编排：按水位线增量读取、脱敏分析、编排后立即销毁原始消息与临时库。"""
        from datetime import date as _date
        from .ephemeral_sync import (
            ChatMessage,
            ScheduleTask,
            load_cursor,
            run_ephemeral_log_sync,
            save_cursor,
        )

        cfg = load_config(create=True)
        cursor_path = cfg.data_dir / "ephemeral_cursor.json"
        cursor = load_cursor(cursor_path)
        anchor_date = str(params.get("anchorDate") or _date.today().isoformat())
        horizon_slots = _int_param(params, "horizonSlots", 32, 8, 96)

        anchors: list[ScheduleTask] = []
        for raw_a in params.get("anchors") or []:
            if not isinstance(raw_a, dict):
                continue
            anchors.append(
                ScheduleTask(
                    task_id=str(raw_a.get("taskId") or raw_a.get("id") or "anchor"),
                    title=str(raw_a.get("title") or "固定锚点"),
                    duration_slots=max(1, int(raw_a.get("durationSlots") or 4)),
                    locked_start_slot=int(raw_a.get("lockedStartSlot") or 0),
                )
            )

        def _fetch_from_local(sandbox: Path, since_ts: int) -> list[ChatMessage]:
            # 若前端传入内存测试消息则直接走测试路径，否则从本地只读归档库/临时采集增量读取后立即销毁副本
            raw_msgs = params.get("messages")
            if isinstance(raw_msgs, list):
                out: list[ChatMessage] = []
                for idx, item in enumerate(raw_msgs):
                    if not isinstance(item, dict):
                        continue
                    ts_val = int(item.get("ts") or 0)
                    if ts_val < since_ts:
                        continue
                    out.append(
                        ChatMessage(
                            source=str(item.get("source") or "wechat"),
                            msg_id=str(item.get("msgId") or idx),
                            conv_id=str(item.get("convId") or "default"),
                            conv_name=str(item.get("convName") or "会话"),
                            sender=str(item.get("sender") or "成员"),
                            ts_sec=ts_val,
                            text=str(item.get("text") or ""),
                        )
                    )
                return out

            if not cfg.archive_db.is_file():
                return []
            tmp_db = sandbox / "ephemeral_archive.db"
            shutil_src = cfg.archive_db
            tmp_db.write_bytes(shutil_src.read_bytes())
            st = Store(tmp_db, readonly=True)
            try:
                rows = st.conn.execute(
                    "SELECT m.id, m.external_id, m.conversation_id, m.ts, m.sender_name, m.content, "
                    "c.name AS conv_name, c.source AS source "
                    "FROM messages m JOIN conversations c ON m.conversation_id = c.id "
                    "WHERE m.ts > ? ORDER BY m.ts ASC LIMIT 500",
                    (since_ts,),
                ).fetchall()
                return [
                    ChatMessage(
                        source=str(r["source"] or "wechat"),
                        msg_id=str(r["external_id"] or r["id"]),
                        conv_id=str(r["conversation_id"]),
                        conv_name=str(r["conv_name"] or "会话"),
                        sender=str(r["sender_name"] or "成员"),
                        ts_sec=int(r["ts"] or 0),
                        text=str(r["content"] or ""),
                    )
                    for r in rows
                ]
            finally:
                st.close()

        res = run_ephemeral_log_sync(
            fetch_messages_fn=_fetch_from_local,
            llm_analyze_fn=None,
            cursor=cursor,
            anchor_date=anchor_date,
            existing_anchors=anchors,
            horizon_slots=horizon_slots,
        )
        save_cursor(cursor_path, res.next_cursor)
        return {
            "arrangedLogs": [
                {
                    "logId": e.log_id,
                    "originLabel": e.origin_label,
                    "title": e.title,
                    "logSummary": e.log_summary,
                    "startSlot": e.start_slot,
                    "endSlot": e.end_slot,
                    "priority": e.priority,
                    "source": e.source,
                }
                for e in res.arranged_logs
            ],
            "scannedCount": res.scanned_count,
            "purgedRawMessages": res.purged_raw_messages,
            "tempWorkspaceDeleted": res.temp_workspace_deleted,
            "lastSyncTsSec": res.next_cursor.last_sync_ts_sec,
        }

    def schedule_optimize(self, params: dict) -> dict:
        from .ephemeral_sync import ScheduleTask, solve_schedule_slots

        horizon_slots = _int_param(params, "horizonSlots", 32, 8, 96)
        tasks: list[ScheduleTask] = []
        for raw_t in params.get("tasks") or []:
            if not isinstance(raw_t, dict):
                continue
            locked_raw = raw_t.get("lockedStartSlot")
            tasks.append(
                ScheduleTask(
                    task_id=str(raw_t.get("taskId") or raw_t.get("id") or ""),
                    title=str(raw_t.get("title") or "任务"),
                    duration_slots=max(1, int(raw_t.get("durationSlots") or 4)),
                    priority=max(1, min(5, int(raw_t.get("priority") or 3))),
                    locked_start_slot=int(locked_raw) if locked_raw is not None else None,
                    predecessor_ids=tuple(str(p) for p in (raw_t.get("predecessorIds") or [])),
                )
            )
        solved = solve_schedule_slots(tasks, horizon_slots=horizon_slots)
        return {"slots": {k: [v[0], v[1]] for k, v in solved.items()}}

    def timetable_import(self, params: dict) -> dict:
        from .timetable import import_timetable_payload

        raw_text = str(params.get("rawText") or "")
        fmt = str(params.get("format") or "auto")
        courses = import_timetable_payload(raw_text, fmt=fmt)
        return {
            "courses": [
                {
                    "courseName": c.course_name,
                    "dayOfWeek": c.day_of_week,
                    "startSection": c.start_section,
                    "endSection": c.end_section,
                    "weeks": c.weeks,
                    "oddEven": c.odd_even,
                    "classroom": c.classroom,
                    "teacher": c.teacher,
                }
                for c in courses
            ]
        }

    def timetable_expand(self, params: dict) -> dict:
        from datetime import date as _date
        from .timetable import CourseItem, expand_courses_for_week

        start_str = str(params.get("semesterStartMonday") or _date.today().isoformat())
        semester_start = _date.fromisoformat(start_str)
        target_week = _int_param(params, "targetWeek", 1, 1, 30)
        courses: list[CourseItem] = []
        for raw_c in params.get("courses") or []:
            if not isinstance(raw_c, dict):
                continue
            courses.append(
                CourseItem(
                    course_name=str(raw_c.get("courseName") or ""),
                    day_of_week=int(raw_c.get("dayOfWeek") or 1),
                    start_section=int(raw_c.get("startSection") or 1),
                    end_section=int(raw_c.get("endSection") or 2),
                    weeks=[int(w) for w in (raw_c.get("weeks") or range(1, 17))],
                    odd_even=str(raw_c.get("oddEven") or "all"),
                    classroom=str(raw_c.get("classroom") or ""),
                    teacher=str(raw_c.get("teacher") or ""),
                )
            )
        slots = expand_courses_for_week(courses, semester_start, target_week)
        return {
            "slots": [
                {
                    "courseName": s.course_name,
                    "weekNum": s.week_num,
                    "startAtMs": int(s.start_dt.timestamp() * 1000),
                    "endAtMs": int(s.end_dt.timestamp() * 1000),
                    "classroom": s.classroom,
                    "teacher": s.teacher,
                }
                for s in slots
            ]
        }

    def archive_purge(self, _params: dict) -> dict:
        """阅后即焚：关闭归档库连接并删除临时采集的 QQ/微信归档数据库文件。"""
        self.close()
        cfg = self.cfg
        db = cfg.archive_db
        removed = False
        for suffix in ("", "-wal", "-shm"):
            target = Path(str(db) + suffix)
            if target.is_file():
                try:
                    target.unlink()
                    removed = True
                except OSError:
                    pass
        return {"purged": True, "removed": removed}

    def shutdown(self, _params: dict) -> dict:
        self._stop = True
        return {"stopped": True}


def _dispatch(bridge: Bridge, method: str, params: dict) -> Any:
    if method not in _ALLOWED_METHODS:
        raise ValueError(f"未知方法：{method}")
    handler: Callable[[dict], Any] = {
        "ping": bridge.ping,
        "status": bridge.status,
        "conversations": bridge.conversations,
        "messages": bridge.messages,
        "messages.recent": bridge.messages_recent,
        "search": bridge.search,
        "agenda": bridge.agenda,
        "sync": bridge.sync,
        "archive.purge": bridge.archive_purge,
        "schedule.sync_ephemeral_logs": bridge.schedule_sync_ephemeral_logs,
        "schedule.optimize": bridge.schedule_optimize,
        "timetable.import": bridge.timetable_import,
        "timetable.expand": bridge.timetable_expand,
        "config.summary": bridge.config_summary,
        "config.detect": bridge.config_detect,
        "shutdown": bridge.shutdown,
    }[method]
    return handler(params)


def main() -> int:
    global _OUT
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    try:
        _OUT.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    # 协议行只走 _OUT；第三方或调试 print 一律进 stderr，不污染 stdout。
    sys.stdout = sys.stderr

    bridge = Bridge()
    _emit({"event": "hello", "app": "infohub", "version": __version__, "protocol": PROTOCOL_VERSION})
    try:
        while not bridge._stop:
            line = sys.stdin.readline()
            if not line:
                break
            if len(line.encode("utf-8", "replace")) > MAX_LINE_BYTES:
                _emit({"id": None, "ok": False, "error": {"type": "ValueError", "message": "请求过大"}})
                continue
            text = line.strip()
            if not text:
                continue
            try:
                request = json.loads(text)
            except ValueError as exc:
                _emit({"id": None, "ok": False, "error": {"type": "JSONDecodeError", "message": str(exc)}})
                continue
            if not isinstance(request, dict):
                _emit({"id": None, "ok": False, "error": {"type": "ValueError", "message": "请求必须是对象"}})
                continue
            request_id = request.get("id")
            method = request.get("method")
            params = request.get("params") or {}
            if not isinstance(method, str) or not isinstance(params, dict):
                _emit({"id": request_id, "ok": False, "error": {"type": "ValueError", "message": "method/params 不合法"}})
                continue
            try:
                result = _dispatch(bridge, method, params)
                _emit({"id": request_id, "ok": True, "result": result})
            except Exception as exc:  # 单次请求失败不能拖垮整个桥
                _emit(_error(request_id, exc))
            finally:
                if method not in _LONG_METHODS:
                    bridge.close()
    finally:
        bridge.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
