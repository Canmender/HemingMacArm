"""InfoHub 的 macOS 采集守卫测试。

Windows 开发机上用 monkeypatch 模拟 macOS 分支，确保不调用 Win32 采集逻辑；
同时验证纯 Python 的 QQ 导出目录导入在 macOS 仍可用。
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from infohub import sync as sync_mod
from infohub.config import DEFAULTS, Config
from infohub.models import SyncReport
from infohub.store import Store

_INFOHUB_ROOT = Path(__file__).resolve().parents[1]

# 在全新解释器里屏蔽 Win32 模块，复现 macOS 上 `ctypes.wintypes` 不存在的场景。
_NO_WINDOWS_IMPORT = r"""
import builtins
import sys

_real_import = builtins.__import__
def guarded_import(name, *args, **kwargs):
    if name == "ctypes.wintypes" or name.startswith("ctypes.wintypes."):
        raise ModuleNotFoundError(name)
    return _real_import(name, *args, **kwargs)

builtins.__import__ = guarded_import
import infohub.sync as sync_mod
assert "infohub.sources.qqnt" not in sys.modules, "sync 不应在模块加载时导入 QQNT Win32 采集"
assert "infohub.sources.wechat" not in sys.modules, "sync 不应在模块加载时导入微信 Windows 采集"
print("ok")
"""


def _cfg(tmp_path: Path, export_dir: str = "") -> Config:
    raw = json.loads(json.dumps(DEFAULTS))
    raw["qq"]["mode"] = "nt"
    raw["qq"]["nt_db"] = str(tmp_path / "nt_msg.db")
    raw["qq"]["export_dir"] = export_dir
    raw["wechat"]["db_dir"] = str(tmp_path / "xwechat_files" / "wxid_demo")
    raw["voice"]["enabled"] = False
    return Config(raw=raw, path=tmp_path / "config.json")


def test_import_sync_does_not_load_win32_sources() -> None:
    result = subprocess.run(
        [sys.executable, "-c", _NO_WINDOWS_IMPORT],
        cwd=str(_INFOHUB_ROOT),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "ok" in result.stdout


def test_macos_sync_reports_unsupported_sources(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sync_mod, "IS_MACOS", True)

    def _forbidden(*args, **kwargs):
        raise AssertionError("macOS 不应调用 Windows 专用采集逻辑")

    monkeypatch.setattr(sync_mod, "_import_qqnt", _forbidden)
    monkeypatch.setattr(sync_mod, "_import_wechat", _forbidden)

    cfg = _cfg(tmp_path)
    (tmp_path / "nt_msg.db").write_bytes(b"x")
    store = Store(tmp_path / "archive.db")
    try:
        # 即使配置了 Windows 的 nt_db / wechat.db_dir，也不应读取它们。
        reports = sync_mod.sync_all(cfg, store=store, sources=("qq", "wechat"), skip_voice=True)
    finally:
        store.close()

    errors = [message for report in reports for message in report.errors]
    assert any("QQNT 密钥抓取仅支持 Windows" in message for message in errors)
    assert any("微信本地数据库采集仅支持 Windows" in message for message in errors)


def test_macos_allows_configured_qq_export_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sync_mod, "IS_MACOS", True)
    export_dir = tmp_path / "qq_exports"
    export_dir.mkdir()
    calls: list[str] = []
    expected = SyncReport(source="qq", added=1)

    def _fake_importer():
        def _import(store: Store, path: str, **kwargs) -> SyncReport:
            calls.append(path)
            return expected

        return _import

    monkeypatch.setattr(sync_mod, "_import_qq_export", _fake_importer)
    cfg = _cfg(tmp_path, export_dir=str(export_dir))
    store = Store(tmp_path / "archive.db")
    try:
        reports = sync_mod.sync_all(cfg, store=store, sources=("qq",), skip_voice=True)
    finally:
        store.close()

    assert calls == [str(export_dir)]
    assert reports and reports[0].added == 1

