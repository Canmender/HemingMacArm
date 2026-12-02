from __future__ import annotations

import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from infohub.config import Config
from infohub.media_text import enrich_media_text, extract_file_text
from infohub.models import Conversation, Message
from infohub.store import Store


class MediaTextTests(unittest.TestCase):
    def test_extract_txt_and_docx_file_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            txt = root / "notice.txt"
            txt.write_text("周五下午3点提交项目总结报告", encoding="utf-8")
            self.assertIn("周五下午3点提交项目总结报告", extract_file_text(txt))

            docx = root / "plan.docx"
            with zipfile.ZipFile(docx, "w") as zf:
                zf.writestr(
                    "word/document.xml",
                    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                    "<w:body><w:p><w:r><w:t>12月10日答辩安排</w:t></w:r></w:p></w:body></w:document>",
                )
            self.assertIn("12月10日答辩安排", extract_file_text(docx))

    def test_enrich_media_text_writes_back_file_and_image_ocr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "archive.db"
            store = Store(db_path)
            try:
                conv_id = store.upsert_conversation(
                    Conversation(
                        source="wechat",
                        account="self",
                        external_id="group1",
                        name="科研群",
                        kind="group",
                        last_ts=2000,
                    )
                )
                doc = root / "schedule.txt"
                doc.write_text("明天上午10点302开组会", encoding="utf-8")
                img = root / "shot.png"
                img.write_bytes(b"\x89PNG\r\n\x1a\nfake")

                store.add_messages(
                    conv_id,
                    [
                        Message(
                            external_id="m1",
                            ts=1900,
                            sender_id="u1",
                            sender_name="导师",
                            is_self=False,
                            type_code=49,
                            type_label="链接/文件",
                            content="[文件] schedule.txt",
                        ),
                        Message(
                            external_id="m2",
                            ts=1950,
                            sender_id="u1",
                            sender_name="导师",
                            is_self=False,
                            type_code=3,
                            type_label="图片",
                            content="[图片]",
                        ),
                    ],
                )
                store.attach_media(
                    conv_id,
                    [
                        ("m1", "file", str(doc), "schedule.txt", "", 0, 0, doc.stat().st_size, 0.0),
                        ("m2", "image", str(img), "shot.png", "", 0, 0, img.stat().st_size, 0.0),
                    ],
                )

                cfg = Config(raw={})
                with mock.patch(
                    "infohub.media_text.ocr_images_winrt",
                    return_value={str(img.resolve()): "本周五截止提交实验报告"},
                ):
                    rep = enrich_media_text(store, cfg, since_ts=1000)

                self.assertEqual(rep.added, 2)
                rows = store.recent_messages(since_ts=1000)
                contents = {r["content"] for r in rows}
                self.assertTrue(any("明天上午10点302开组会" in c for c in contents))
                self.assertIn("[图片] 本周五截止提交实验报告", contents)
            finally:
                store.close()
