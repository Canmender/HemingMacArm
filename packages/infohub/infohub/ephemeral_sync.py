"""和鸣 InfoHub 阅后即焚聊天日志分析与智能排程流水线。

严格遵循零留存聊天原文工作流：
1. 用户手动触发更新日志；
2. 按水位线（SyncCursor）增量读取 QQ/微信消息到临时沙盒目录；
3. 本地 PII 脱敏 + 会话聚类 + LLM（或本地规则回退）分析生成结构化日志；
4. 结合课表与流程图前置依赖完成编排；
5. 在 finally 中立即清除 QQ/微信原始消息与临时解密目录，仅持久化水位线。
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

_PHONE_RE = re.compile(r"(?<!\d)(1[3-9]\d{9})(?!\d)")
_IDCARD_RE = re.compile(r"(?<!\d)(\d{17}[\dXx])(?!\d)")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")

_MARKETING_WORDS = ("秒杀", "神券", "外卖", "福利群", "砍一刀", "特价")
_SCHEDULE_HINT_RE = re.compile(
    r"周[一二三四五六日天]|明天|后天|今天|下周|\d{1,2}[:：点]\d{0,2}|"
    r"截止|提交|开会|组会|答辩|面试|考试|报名|集合|大概|小时|分钟"
)


@dataclass
class ChatMessage:
    source: str
    msg_id: str
    conv_id: str
    conv_name: str
    sender: str
    ts_sec: int
    text: str


@dataclass
class ScheduleTask:
    task_id: str
    title: str
    duration_slots: int
    priority: int = 3
    deadline_slot: int | None = None
    locked_start_slot: int | None = None
    predecessor_ids: tuple[str, ...] = ()


@dataclass
class SyncCursor:
    last_sync_ts_sec: int = 0
    seen_hashes: set[str] = field(default_factory=set)


@dataclass
class ArrangedLogEntry:
    log_id: str
    origin_label: str
    title: str
    log_summary: str
    start_slot: int
    end_slot: int
    priority: int
    source: str = "wechat"


@dataclass
class EphemeralSyncResult:
    arranged_logs: list[ArrangedLogEntry]
    next_cursor: SyncCursor
    scanned_count: int
    purged_raw_messages: bool
    temp_workspace_deleted: bool
    temp_dir_path: str


def message_fingerprint(msg: ChatMessage) -> str:
    raw = f"{msg.source}|{msg.conv_id}|{msg.msg_id}|{msg.ts_sec}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def load_cursor(path: Path) -> SyncCursor:
    if not path.is_file():
        return SyncCursor()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return SyncCursor(
            last_sync_ts_sec=int(data.get("last_sync_ts_sec") or 0),
            seen_hashes=set(data.get("seen_hashes") or []),
        )
    except Exception:
        return SyncCursor()


def save_cursor(path: Path, cursor: SyncCursor) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # 仅保留最近 5000 条不可逆指纹，控制文件体积
    hashes = list(cursor.seen_hashes)[-5000:]
    payload = {"last_sync_ts_sec": int(cursor.last_sync_ts_sec), "seen_hashes": hashes}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def redact_pii(text: str) -> tuple[str, dict[str, str]]:
    mapping: dict[str, str] = {}
    counter = 0

    def _sub(pattern: re.Pattern[str], label: str, src: str) -> str:
        nonlocal counter

        def _repl(match: re.Match[str]) -> str:
            nonlocal counter
            counter += 1
            token = f"<{label}_{counter}>"
            mapping[token] = match.group(0)
            return token

        return pattern.sub(_repl, src)

    out = _sub(_IDCARD_RE, "ID", text)
    out = _sub(_PHONE_RE, "PHONE", out)
    out = _sub(_EMAIL_RE, "EMAIL", out)
    return out, mapping


def cluster_conversations(messages: list[ChatMessage], gap_seconds: int = 600) -> list[list[ChatMessage]]:
    by_conv: dict[str, list[ChatMessage]] = {}
    for m in sorted(messages, key=lambda x: x.ts_sec):
        if any(w in m.text for w in _MARKETING_WORDS):
            continue
        by_conv.setdefault(m.conv_id, []).append(m)

    chunks: list[list[ChatMessage]] = []
    for conv_msgs in by_conv.values():
        cur: list[ChatMessage] = []
        for msg in conv_msgs:
            if cur and msg.ts_sec - cur[-1].ts_sec > gap_seconds:
                if any(_SCHEDULE_HINT_RE.search(x.text) for x in cur):
                    chunks.append(cur)
                cur = []
            cur.append(msg)
        if cur and any(_SCHEDULE_HINT_RE.search(x.text) for x in cur):
            chunks.append(cur)
    return chunks


def build_extraction_prompt(chunk: list[ChatMessage], anchor_date: str) -> str:
    lines = []
    for m in chunk:
        safe_text, _ = redact_pii(m.text)
        lines.append(f"[{m.msg_id}] {m.sender}: {safe_text}")
    joined = "\n".join(lines)
    return (
        f"当前基准日期：{anchor_date}。请从以下脱敏后的群聊/私聊片段中提炼可执行的日志与日程，"
        "严格输出 JSON 数组，每项包含：title, log_summary(简洁日志摘要), "
        "schedule_kind(fixed_event|flexible_task|deadline), duration_min(整数), "
        "priority(1-5), splittable(布尔), confidence(0-1)。\n"
        f"对话内容：\n{joined}"
    )


def fallback_rule_analyze(chunk: list[ChatMessage]) -> list[dict[str, Any]]:
    """无外部 LLM 时基于脱敏文本的确定性本地回退抽取。"""
    results: list[dict[str, Any]] = []
    for m in chunk:
        if not _SCHEDULE_HINT_RE.search(m.text):
            continue
        safe_text, _ = redact_pii(m.text)
        title = safe_text.strip().splitlines()[0][:36]
        results.append(
            {
                "title": title,
                "log_summary": safe_text[:80],
                "schedule_kind": "flexible_task",
                "duration_min": 60,
                "priority": 4 if any(k in safe_text for k in ("截止", "组会", "考试", "答辩")) else 3,
                "splittable": False,
                "confidence": 0.75,
            }
        )
        break
    return results


def solve_schedule_slots(tasks: list[ScheduleTask], horizon_slots: int = 32) -> dict[str, tuple[int, int]]:
    try:
        from ortools.sat.python import cp_model  # type: ignore

        model = cp_model.CpModel()
        starts: dict[str, Any] = {}
        ends: dict[str, Any] = {}
        intervals = []
        for t in tasks:
            if t.locked_start_slot is not None:
                s = model.new_constant(t.locked_start_slot)
                e = model.new_constant(t.locked_start_slot + t.duration_slots)
            else:
                max_start = max(0, horizon_slots - t.duration_slots)
                s = model.new_int_var(0, max_start, f"s_{t.task_id}")
                e = model.new_int_var(t.duration_slots, horizon_slots, f"e_{t.task_id}")
            iv = model.new_interval_var(s, t.duration_slots, e, f"iv_{t.task_id}")
            starts[t.task_id] = s
            ends[t.task_id] = e
            intervals.append(iv)
        model.add_no_overlap(intervals)
        for t in tasks:
            for pid in t.predecessor_ids:
                if pid in ends:
                    model.add(ends[pid] <= starts[t.task_id])
        model.minimize(sum(t.priority * ends[t.task_id] for t in tasks))
        solver = cp_model.CpSolver()
        status = solver.solve(model)
        if status in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            return {
                t.task_id: (int(solver.value(starts[t.task_id])), int(solver.value(ends[t.task_id])))
                for t in tasks
            }
    except ImportError:
        pass

    occupied = [False] * horizon_slots
    result: dict[str, tuple[int, int]] = {}
    for t in tasks:
        if t.locked_start_slot is not None:
            s = t.locked_start_slot
            e = min(horizon_slots, s + t.duration_slots)
            for idx in range(s, e):
                occupied[idx] = True
            result[t.task_id] = (s, e)

    remaining = [t for t in tasks if t.locked_start_slot is None]
    while remaining:
        progressed = False
        for t in list(remaining):
            if any(pid not in result for pid in t.predecessor_ids):
                continue
            min_s = max((result[pid][1] for pid in t.predecessor_ids), default=0)
            placed = False
            for s in range(min_s, horizon_slots - t.duration_slots + 1):
                if not any(occupied[s : s + t.duration_slots]):
                    for idx in range(s, s + t.duration_slots):
                        occupied[idx] = True
                    result[t.task_id] = (s, s + t.duration_slots)
                    remaining.remove(t)
                    progressed = True
                    placed = True
                    break
            if not placed:
                remaining.remove(t)
        if not progressed:
            break
    return result


def run_ephemeral_log_sync(
    fetch_messages_fn: Callable[[Path, int], list[ChatMessage]],
    llm_analyze_fn: Callable[[str, list[ChatMessage]], list[dict[str, Any]]] | None,
    cursor: SyncCursor,
    anchor_date: str,
    existing_anchors: list[ScheduleTask] | None = None,
    horizon_slots: int = 32,
) -> EphemeralSyncResult:
    temp_dir = Path(tempfile.mkdtemp(prefix="heming-ephemeral-"))
    raw_messages: list[ChatMessage] = []
    try:
        fetched = fetch_messages_fn(temp_dir, cursor.last_sync_ts_sec)
        next_hashes = set(cursor.seen_hashes)
        max_ts = cursor.last_sync_ts_sec
        for msg in fetched:
            fp = message_fingerprint(msg)
            max_ts = max(max_ts, msg.ts_sec)
            if fp in next_hashes:
                continue
            next_hashes.add(fp)
            raw_messages.append(msg)

        scanned_count = len(raw_messages)
        chunks = cluster_conversations(raw_messages)
        extracted_tasks: list[ScheduleTask] = []
        draft_meta: dict[str, tuple[str, str, int, str]] = {}

        for idx, chunk in enumerate(chunks):
            prompt = build_extraction_prompt(chunk, anchor_date)
            items = llm_analyze_fn(prompt, chunk) if llm_analyze_fn else fallback_rule_analyze(chunk)
            src = chunk[0].source
            origin_label = f"{src.upper()} · {chunk[0].conv_name}"
            for sub_idx, item in enumerate(items):
                task_id = f"log_{max_ts}_{idx}_{sub_idx}"
                slots_needed = max(1, (int(item.get("duration_min", 60)) + 14) // 15)
                prio = max(1, min(5, int(item.get("priority", 3))))
                title = str(item.get("title", "未命名日志")).strip()
                summary = str(item.get("log_summary", title)).strip()
                extracted_tasks.append(
                    ScheduleTask(task_id=task_id, title=title, duration_slots=slots_needed, priority=prio)
                )
                draft_meta[task_id] = (origin_label, summary, prio, src)

        all_tasks = list(existing_anchors or []) + extracted_tasks
        solved = solve_schedule_slots(all_tasks, horizon_slots=horizon_slots)

        arranged_logs: list[ArrangedLogEntry] = []
        for task in extracted_tasks:
            if task.task_id not in solved:
                continue
            start_slot, end_slot = solved[task.task_id]
            origin_label, summary, prio, src = draft_meta[task.task_id]
            arranged_logs.append(
                ArrangedLogEntry(
                    log_id=task.task_id,
                    origin_label=origin_label,
                    title=task.title,
                    log_summary=summary,
                    start_slot=start_slot,
                    end_slot=end_slot,
                    priority=prio,
                    source=src,
                )
            )

        next_cursor = SyncCursor(last_sync_ts_sec=max_ts, seen_hashes=next_hashes)
        return EphemeralSyncResult(
            arranged_logs=arranged_logs,
            next_cursor=next_cursor,
            scanned_count=scanned_count,
            purged_raw_messages=True,
            temp_workspace_deleted=True,
            temp_dir_path=str(temp_dir),
        )
    finally:
        raw_messages.clear()
        if temp_dir.exists():
            shutil.rmtree(temp_dir, ignore_errors=True)
