from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Iterable

from .config import Config, ensure_detected_config
from .media_text import enrich_media_text
from .models import SyncReport
from .store import Store
from .voice import sync_voice

Progress = Callable[[str, int, int], None]

#: 供测试与平台判断使用；macOS 不加载任何 Win32 采集模块。
IS_MACOS = sys.platform == "darwin"

WECHAT_MISSING = "没有找到微信数据目录，请确认微信已登录并产生过数据"
QQNT_MISSING = "没有找到 QQNT 消息库，请确认 QQ 已登录"
QQ_EXPORT_MISSING = "没有找到 QQ 导出目录，请确认导出目录存在（或改用 QQNT 模式）"
QQNT_MACOS_UNSUPPORTED = "QQNT 密钥抓取仅支持 Windows；macOS 请把 qq.mode 设为 qce 并指定合法导出目录"
WECHAT_MACOS_UNSUPPORTED = "微信本地数据库采集仅支持 Windows；macOS 请使用合法导出目录导入或 ICS 日程同步"


def _import_qq_export():
    """QQChatExporter 的 txt/html 解析是纯 Python，macOS 同样可用。"""
    from .sources.qq_qce import import_dir

    return import_dir


def _import_qqnt():
    """QQNT 内存密钥抓取仅 Windows 可用：延迟导入，避免 macOS 加载 Win32 DLL。"""
    from .sources.qqnt import find_db, sync_nt

    return find_db, sync_nt


def _import_wechat():
    """微信本地库解密仅 Windows 可用：延迟导入，避免 macOS 加载 Windows 依赖。"""
    from .sources.wechat import sync_wechat

    return sync_wechat


def import_dir(store: Store, export_dir: str, **kwargs) -> SyncReport:
    """导出目录导入的延迟代理（跨平台可用）。"""
    loader = _import_qq_export()
    return loader(store, export_dir, **kwargs)


def find_db(account: str | None = None) -> str:
    """QQNT 库查找的延迟代理：只在 Windows 采集路径上加载 Win32 模块。"""
    return _import_qqnt()[0](account)


def sync_nt(store: Store, cfg: Config, **kwargs) -> SyncReport:
    return _import_qqnt()[1](store, cfg, **kwargs)


def sync_wechat(store: Store, cfg: Config, **kwargs) -> SyncReport:
    loader = _import_wechat()
    return loader(store, cfg, **kwargs)


def open_store(cfg: Config) -> Store:
    return Store(cfg.archive_db)


def _missing_report(store: Store, source: str, message: str) -> SyncReport:
    """来源启用但目录没识别到：如实记一条错误，不静默跳过。"""
    report = SyncReport(source=source)
    report.errors.append(message)
    store.record_source(source, "error", message)
    return report


def sync_all(
    cfg: Config,
    store: Store | None = None,
    sources: Iterable[str] = ("qq", "wechat"),
    full: bool = False,
    progress: Progress | None = None,
    min_since_ts: int = 0,
    skip_voice: bool = False,
) -> list:
    own = store is None
    store = store or open_store(cfg)
    progress = progress or (lambda *a, **k: None)
    # 采集前先补齐目录：用户没手填时用自动识别的结果（变更有写回，失败不崩）。
    # 自动识别只做有限路径存在性检查，不含 Win32 API；macOS 下 Win32 来源即使
    # 被识别出来也会在下面被平台守卫拦掉，不会调用采集逻辑。
    ensure_detected_config(cfg)
    wanted = {s for s in sources}
    reports = []
    try:
        def _run_qq():
            qq_cfg = cfg.qq or {}
            mode = str(qq_cfg.get("mode") or "nt").lower()
            export_dir = str(qq_cfg.get("export_dir") or "").strip()
            # macOS 不读取 QQ 进程内存密钥：用户显式配置的导出目录是唯一合法入口。
            if mode == "qce" or (IS_MACOS and export_dir):
                if not export_dir:
                    return _missing_report(store, "qq", QQ_EXPORT_MISSING)
                progress("扫描 QQ 导出目录…", 0, 1)
                return import_dir(
                    store,
                    export_dir,
                    progress=progress,
                    force=full,
                    min_since_ts=min_since_ts,
                )
            if IS_MACOS:
                return _missing_report(store, "qq", QQNT_MACOS_UNSUPPORTED)
            nt_db = str(qq_cfg.get("nt_db") or "").strip()
            account = str(qq_cfg.get("nt_account") or "").strip()
            if nt_db:
                found = nt_db if Path(nt_db).is_file() else ""
            else:
                found = str(find_db(account or None) or "")
            if not found:
                return _missing_report(store, "qq", QQNT_MISSING)
            progress("读取 QQNT 本地消息库…", 0, 1)
            return sync_nt(
                store,
                cfg,
                progress=progress,
                full=full,
                min_since_ts=min_since_ts,
            )

        def _run_wechat():
            if IS_MACOS:
                return _missing_report(store, "wechat", WECHAT_MACOS_UNSUPPORTED)
            if not str((cfg.wechat or {}).get("db_dir") or "").strip():
                return _missing_report(store, "wechat", WECHAT_MISSING)
            return sync_wechat(
                store,
                cfg,
                progress=progress,
                full=full,
                min_since_ts=min_since_ts,
            )

        run_qq = "qq" in wanted and (cfg.qq or {}).get("enabled", True)
        run_wx = "wechat" in wanted and (cfg.wechat or {}).get("enabled", True)
        if run_qq and run_wx:
            # QQ 与微信各自独立临时目录并发采集，缩短双端总耗时
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_qq = pool.submit(_run_qq)
                f_wx = pool.submit(_run_wechat)
                reports.append(f_qq.result())
                reports.append(f_wx.result())
        else:
            if run_qq:
                reports.append(_run_qq())
            if run_wx:
                reports.append(_run_wechat())
        if not skip_voice and (cfg.voice or {}).get("enabled", True):
            voice_report = sync_voice(store, cfg, progress=progress)
            if voice_report.scanned_files or voice_report.errors:
                reports.append(voice_report)
        media_report = enrich_media_text(store, cfg, since_ts=min_since_ts, progress=progress)
        if media_report.scanned_files or media_report.added:
            reports.append(media_report)
    finally:
        if own:
            store.close()
    return reports


