"""主窗口分页测试（离屏 Qt）。

跑法（在 packages/infohub 下）：
    python -m pytest -q tests/test_main_window.py
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import Qt
from PySide6.QtWidgets import QApplication

from infohub.config import Config
from infohub.models import Conversation, Message
from infohub.store import Store
from infohub.ui import main_window as main_window_mod
from infohub.ui.main_window import MainWindow

APP = QApplication.instance() or QApplication([])


class MainWindowTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.home = Path(self.tmp.name)
        (self.home / "data").mkdir(parents=True, exist_ok=True)
        db = self.home / "data" / "archive.db"
        store = Store(db)
        self.conv_id = store.upsert_conversation(
            Conversation(
                source="qq",
                account="",
                external_id="qq:private:paging",
                name="同秒批次",
                kind="private",
                last_ts=1_700_000_000,
            )
        )
        store.add_messages(
            self.conv_id,
            [
                Message(external_id="m1", ts=1_700_000_000, sender_name="甲", content="第一条"),
                Message(external_id="m2", ts=1_700_000_000, sender_name="乙", content="第二条"),
                Message(external_id="m3", ts=1_700_000_000, sender_name="丙", content="第三条"),
            ],
        )
        store.close()

        self.cfg = Config(
            raw={
                "data_dir": str(self.home / "data"),
                "auto_sync_on_start": False,
                "ui": {"page_size": 2},
                "llm": {"enabled": False},
                "push": {"enabled": False},
            },
            path=self.home / "config.json",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _window(self) -> MainWindow:
        with mock.patch.object(main_window_mod, "load_config", return_value=self.cfg):
            return MainWindow()

    def test_load_earlier_keeps_same_timestamp_messages(self) -> None:
        w = self._window()
        try:
            w.open_conversation(self.conv_id)
            self.assertEqual(w.loaded_count, 2)
            w.load_earlier()
            self.assertEqual(w.loaded_count, 3)
            self.assertEqual(
                {row["external_id"] for row in w.loaded_messages}, {"m1", "m2", "m3"}
            )
            self.assertFalse(w.earlier_btn.isVisible())
        finally:
            w.store.close()
            w.close()
    def test_topbar_uses_one_cta_a_sync_menu_and_a_segment_group(self) -> None:
        """UPG-INFO-BUTTON-001：顶栏不再是一排七个平铺按钮。

        视图切换（会话 / 日程 / 简报）收进互斥分段控件；同步只留一个主 CTA，
        单独同步微信/QQ 收进下拉菜单；所有可点控件都是手型光标。
        """
        w = self._window()
        try:
            self.assertEqual(w.segment_bar.objectName(), "segmentBar")
            self.assertTrue(w.view_group.exclusive())
            self.assertEqual([b.text() for b in w.view_group.buttons()], ["会话", "日程", "简报"])
            self.assertTrue(w.conv_btn.isChecked())

            w.agenda_btn.click()
            self.assertTrue(w.agenda_btn.isChecked())
            self.assertFalse(w.conv_btn.isChecked())

            w.conv_btn.click()
            self.assertTrue(w.conv_btn.isChecked())
            self.assertFalse(w.agenda_btn.isChecked())
            self.assertFalse(w.agenda_mode)

            self.assertEqual(w.sync_btn.objectName(), "primary")
            self.assertEqual(
                [action.text() for action in w.sync_menu.actions()],
                ["只同步微信", "只同步 QQ"],
            )
            for button in (
                w.sync_btn,
                w.sync_menu_btn,
                w.conv_btn,
                w.agenda_btn,
                w.brief_btn,
                w.agent_btn,
            ):
                self.assertEqual(button.cursor().shape(), Qt.PointingHandCursor)
            self.assertFalse(hasattr(w, "wx_btn"))
            self.assertFalse(hasattr(w, "qq_btn"))
        finally:
            w.store.close()
            w.close()

    def test_search_hit_in_same_second_but_outside_last_page_is_loaded(self) -> None:
        """搜索点开同秒的旧消息：不能因为 ts 相同就以为它已在最后一页里。"""
        probe = Store(self.home / "data" / "archive.db")
        try:
            all_rows = probe.get_messages(self.conv_id, limit=100)
            target = next(row for row in all_rows if row["external_id"] == "m1")
            target_id = int(target["id"])
            target_ts = int(target["ts"])
        finally:
            probe.close()

        w = self._window()
        try:
            w.open_conversation(self.conv_id, highlight_ts=target_ts, highlight_id=target_id)
            self.assertIn(
                "m1", {row["external_id"] for row in w.loaded_messages}
            )
        finally:
            w.store.close()
            w.close()


if __name__ == "__main__":
    unittest.main()
