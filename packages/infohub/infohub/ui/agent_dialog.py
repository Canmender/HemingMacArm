from __future__ import annotations

import html
from datetime import datetime
from pathlib import Path

from PySide6.QtCore import Qt, QUrl, Signal
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import (
    QDialog,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QTextBrowser,
    QVBoxLayout,
)

from .. import agent, kb
from ..config import Config
from .motion import ResultPill, SpinnerBadge, set_busy
from .controls import pressable
from .theme import build_qss, html_palette, system_prefers_dark

_STATUS = {
    "ok": ("完成", "success"),
    "warn": ("提醒", "warn"),
    "skip": ("跳过", "muted"),
    "error": ("失败", "danger"),
}


class AgentDialog(QDialog):
    """查看最近一次流水线并手动触发。"""

    run_requested = Signal()

    def __init__(self, cfg: Config, parent=None):
        super().__init__(parent)
        self.cfg = cfg
        self.setWindowTitle("小时智能体")
        self.resize(620, 480)
        self.setModal(False)
        self._dark = system_prefers_dark()
        self.setStyleSheet(build_qss(self._dark))

        lay = QVBoxLayout(self)
        lay.setContentsMargins(16, 14, 16, 14)
        lay.setSpacing(8)

        title = QLabel("工作 QQ → 生活微信 → Obsidian → 日程 → 企微")
        title.setStyleSheet("font-size:14px;font-weight:600;")
        lay.addWidget(title)

        hint = QLabel(
            "每 5 分钟自动同步新消息；整点再执行 AI 按来源分析 → 写入 Obsidian → "
            "更新日程/通知 → 推送。手动运行不会改动定时器。"
        )
        hint.setWordWrap(True)
        hint.setStyleSheet(f"color:{html_palette(self._dark)['muted']};")
        lay.addWidget(hint)

        self.state = QLabel("")
        self.state.setWordWrap(True)
        self.state.setStyleSheet(f"color:{html_palette(self._dark)['ink']};")
        lay.addWidget(self.state)

        self.result_pill = ResultPill()
        lay.addWidget(self.result_pill)

        self.browser = QTextBrowser()
        self.browser.setOpenExternalLinks(False)
        _p = html_palette(self._dark)
        self.browser.setStyleSheet(
            f"background:{_p['body_bg']};border:1px solid {_p['line']};padding:8px;color:{_p['ink']};"
        )
        lay.addWidget(self.browser, 1)

        row = QHBoxLayout()
        self.run_btn = QPushButton("立即运行")
        pressable(self.run_btn)
        self.run_btn.setObjectName("primary")
        self.run_btn.clicked.connect(self.run_requested.emit)
        self.open_btn = QPushButton("打开归档目录")
        pressable(self.open_btn)
        self.open_btn.clicked.connect(self._open_archive)
        self.log_btn = QPushButton("运行日志")
        pressable(self.log_btn)
        self.log_btn.clicked.connect(self._open_logs)
        close = QPushButton("关闭")
        pressable(close)
        close.clicked.connect(self.close)
        self.spinner = SpinnerBadge(size=14)
        row.addWidget(self.spinner)
        row.addWidget(self.run_btn)
        row.addWidget(self.open_btn)
        row.addWidget(self.log_btn)
        row.addStretch(1)
        row.addWidget(close)
        lay.addLayout(row)

        self.refresh()

    def refresh(self, run=None) -> None:
        data = run.to_dict() if hasattr(run, "to_dict") else run
        if data is None:
            data = agent.latest_run(self.cfg)
        if not data:
            self.result_pill.clear()
            self.state.setText("还没有运行记录。整点会自动跑一次，也可以点「立即运行」。")
            self.browser.setHtml(
                f"<p style='color:{html_palette(self._dark)['muted']}'>暂无步骤</p>"
            )
            return
        started = int(data.get("started") or 0)
        when = datetime.fromtimestamp(started).strftime("%m-%d %H:%M:%S") if started else "—"
        ok = data.get("ok")
        self.state.setText(
            f"最近一次 {when} · {data.get('summary') or ''}"
            + (f" · {data.get('headline')}" if data.get("headline") else "")
        )
        self.result_pill.show_result(
            "全部完成" if ok else "有用例失败", "success" if ok else "danger"
        )
        colors = html_palette(self._dark)
        rows = []
        for index, step in enumerate(data.get("steps") or [], 1):
            status = str(step.get("status") or "")
            label, token = _STATUS.get(status, (status, "ink"))
            color = colors.get(token, colors["ink"])
            seconds = step.get("seconds") or 0
            rows.append(
                f"<p style='margin:4px 0'><b>{index}. {html.escape(str(step.get('label') or step.get('name') or ''))}</b>"
                f" <span style='color:{color}'>{label}</span>"
                f" <span style='color:{colors['muted']}'>· {float(seconds):.2f}s</span><br>"
                f"<span style='color:{colors['ink']}'>{html.escape(str(step.get('detail') or ''))}</span></p>"
            )
        self.browser.setHtml(
            "".join(rows) or f"<p style='color:{colors['muted']}'>暂无步骤</p>"
        )

    def set_running(self, running: bool) -> None:
        set_busy(self.run_btn, running)
        self.spinner.set_running(running)
        self.run_btn.setText("运行中…" if running else "立即运行")
        if running:
            self.result_pill.clear()
            self.state.setText("正在执行：同步 → AI 分析 → Obsidian → 日程 → 推送…")

    def _open_archive(self) -> None:
        vault = Path((self.cfg.kb or {}).get("vault") or kb.DEFAULT_VAULT)
        path = vault / agent.WORK_SUBDIR
        if not path.is_dir():
            path = vault
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(path)))

    def _open_logs(self) -> None:
        path = agent.runs_dir(self.cfg)
        path.mkdir(parents=True, exist_ok=True)
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(path)))
