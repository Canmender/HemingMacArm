"""聊天附件（文件 + 图片）本地转文字模块（零额外安装包体积）：

- 视频与表情包已在采集源头跳过，不进入此流程；
- 聊天文件（.txt/.md/.csv/.json/.docx/.xlsx/.pptx/.odt/.epub 等）：
  优先调用 Rust `heming-native.exe` 高速提取，无原生二进制时用标准库 zipfile+xml 回退；
- 聊天图片（.jpg/.png/.webp/.bmp 等）：
  在 Windows 上直接调用系统原生 WinRT `Windows.Media.Ocr.OcrEngine` 离线批量 OCR（0 MB 依赖）；
- 识别结果回填进 `messages.content`（`[图片] <文字>` / `[文件] <文件名>\n<文字>`），
  使后续全文检索与大语言模型日程识别都能直接操作图片和文件里的信息。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Callable

from .config import Config
from .models import SyncReport
from .store import Store

Progress = Callable[[str, int, int], None]

_TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log",
    ".yaml", ".yml", ".xml", ".ini", ".conf", ".py", ".js", ".ts",
}
_OFFICE_EXTS = {".docx", ".xlsx", ".pptx", ".odt", ".odp", ".ods", ".epub"}
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"}

MAX_FILE_TEXT_CHARS = 1200
MAX_IMAGE_TEXT_CHARS = 800
MAX_OCR_IMAGES_PER_SYNC = 80
MIN_OCR_IMAGE_BYTES = 15 * 1024
MAX_FILE_BYTES = 20 * 1024 * 1024


def _find_native_binary() -> Path | None:
    exe = "heming-native.exe" if os.name == "nt" else "heming-native"
    env_bin = os.environ.get("HEMING_NATIVE_BIN", "").strip()
    candidates: list[Path] = []
    if env_bin:
        candidates.append(Path(env_bin))
    here = Path(__file__).resolve()
    # 打包态：resources/infohub/infohub/media_text.py -> resources/bin/heming-native.exe
    candidates.append(here.parents[2] / "bin" / exe)
    # 开发态：packages/infohub/infohub/media_text.py -> packages/native-core/target/release/heming-native.exe
    candidates.append(here.parents[2] / "native-core" / "target" / "release" / exe)
    candidates.append(here.parents[3] / "packages" / "native-core" / "target" / "release" / exe)
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def _extract_office_batch_via_native(items: list[tuple[int, Path, str]]) -> dict[int, str]:
    """单次拉起 Rust heming-native.exe 批量提取多个 Office 文件，避免反复启停子进程。"""
    if not items:
        return {}
    bin_path = _find_native_binary()
    if bin_path is None:
        return {}
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    req_lines = [
        json.dumps(
            {"id": idx, "method": "office.extract", "params": {"ext": ext.lstrip("."), "path": str(path)}},
            ensure_ascii=False,
        )
        for idx, path, ext in items
    ]
    req_lines.append(json.dumps({"id": -1, "method": "shutdown", "params": {}}))
    try:
        proc = subprocess.run(
            [str(bin_path)],
            input="\n".join(req_lines) + "\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=max(20, min(90, len(items) * 5)),
            creationflags=flags,
        )
    except Exception:
        return {}
    out: dict[int, str] = {}
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        req_id = msg.get("id")
        if isinstance(req_id, int) and req_id >= 0 and msg.get("ok"):
            text = str((msg.get("result") or {}).get("text") or "").strip()
            if text:
                out[req_id] = text
    return out


def _extract_office_via_native(path: Path, ext: str) -> str | None:
    res = _extract_office_batch_via_native([(1, path, ext)])
    return res.get(1)


def _extract_office_pure_python(path: Path, ext: str) -> str:
    """标准库 zipfile + XML 兜底提取 Office/ODF/EPUB 文本。"""
    low = ext.lower()
    lines: list[str] = []
    try:
        with zipfile.ZipFile(path, "r") as zf:
            names = zf.namelist()
            targets: list[str] = []
            if low == ".docx" and "word/document.xml" in names:
                targets = ["word/document.xml"]
            elif low == ".pptx":
                targets = sorted(
                    n for n in names if n.startswith("ppt/slides/slide") and n.endswith(".xml")
                )
            elif low == ".xlsx":
                targets = [n for n in ("xl/sharedStrings.xml",) if n in names] + sorted(
                    n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
                )
            elif low in (".odt", ".odp", ".ods") and "content.xml" in names:
                targets = ["content.xml"]
            elif low == ".epub":
                targets = sorted(
                    n for n in names if n.endswith((".xhtml", ".html", ".htm"))
                )[:20]

            for name in targets:
                try:
                    raw = zf.read(name)
                    root = ET.fromstring(raw)
                except Exception:
                    continue
                chunk = " ".join(t.strip() for t in root.itertext() if t and t.strip())
                if chunk:
                    lines.append(chunk)
                    if sum(len(x) for x in lines) >= MAX_FILE_TEXT_CHARS:
                        break
    except Exception:
        return ""
    return "\n".join(lines).strip()


def extract_file_text(path: Path) -> str:
    """提取聊天附件文件文本，限制单文件最大字符数。"""
    if not path.is_file():
        return ""
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            return ""
    except OSError:
        return ""

    ext = path.suffix.lower()
    text = ""
    if ext in _TEXT_EXTS:
        try:
            raw = path.read_bytes()[:131072]
            for enc in ("utf-8", "utf-8-sig", "gb18030"):
                try:
                    text = raw.decode(enc)
                    break
                except UnicodeDecodeError:
                    continue
        except OSError:
            return ""
    elif ext in _OFFICE_EXTS:
        text = _extract_office_via_native(path, ext) or _extract_office_pure_python(path, ext)
    else:
        return ""

    cleaned = re.sub(r"[ \t]+", " ", text)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    if len(cleaned) > MAX_FILE_TEXT_CHARS:
        cleaned = cleaned[:MAX_FILE_TEXT_CHARS].rstrip() + "…"
    return cleaned


_WINRT_OCR_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$engine = $null
try {
  $lang = New-Object Windows.Globalization.Language('zh-Hans-CN')
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
} catch {}
if ($null -eq $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if ($null -eq $engine) {
  Write-Output '{}'
  exit 0
}

$paths = [Console]::In.ReadToEnd() | ConvertFrom-Json
$out = @{}
foreach ($p in $paths) {
  try {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $res = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    if ($res -and $res.Text) {
      $out[$p] = $res.Text.Trim()
    }
    $stream.Dispose()
  } catch {}
}
$out | ConvertTo-Json -Compress
"""


def _ocr_images_via_native(valid_paths: list[str]) -> dict[str, str] | None:
    """优先调用 Rust heming-native.exe 原生多线程 WinRT OCR（零 PowerShell 启动开销）。"""
    bin_path = _find_native_binary()
    if bin_path is None:
        return None
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    req = json.dumps(
        {"id": 1, "method": "ocr.batch", "params": {"paths": valid_paths, "maxChars": MAX_IMAGE_TEXT_CHARS}},
        ensure_ascii=False,
    )
    shutdown = json.dumps({"id": 2, "method": "shutdown", "params": {}})
    try:
        proc = subprocess.run(
            [str(bin_path)],
            input=f"{req}\n{shutdown}\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            creationflags=flags,
        )
    except Exception:
        return None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("id") == 1 and msg.get("ok"):
            res = (msg.get("result") or {}).get("results")
            if isinstance(res, dict):
                return {str(k): str(v)[:MAX_IMAGE_TEXT_CHARS] for k, v in res.items() if str(v or "").strip()}
    return None


def ocr_images_winrt(paths: list[Path]) -> dict[str, str]:
    """调用 Windows 10/11 原生离线 WinRT OcrEngine 批量识别图片文字（优先 Rust 多线程原生引擎）。"""
    if os.name != "nt" or not paths:
        return {}
    valid = []
    for p in paths:
        if not p.is_file() or p.suffix.lower() not in _IMAGE_EXTS:
            continue
        try:
            if p.stat().st_size < MIN_OCR_IMAGE_BYTES:
                continue
        except OSError:
            continue
        valid.append(str(p.resolve()))
    if not valid:
        return {}
    native_res = _ocr_images_via_native(valid)
    if native_res is not None:
        return native_res
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", _WINRT_OCR_PS],
            input=json.dumps(valid, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            creationflags=flags,
        )
    except Exception:
        return {}
    raw = proc.stdout.strip()
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return {}
        out: dict[str, str] = {}
        for k, v in parsed.items():
            text = re.sub(r"\s+", " ", str(v or "")).strip()
            if text:
                out[str(k)] = text[:MAX_IMAGE_TEXT_CHARS]
        return out
    except ValueError:
        return {}


def enrich_media_text(
    store: Store,
    cfg: Config,
    since_ts: int = 0,
    progress: Progress | None = None,
) -> SyncReport:
    """将归档库中近 N 天的聊天文件与图片批量转为文字并回填至消息正文。"""
    started = time.time()
    progress = progress or (lambda *a, **k: None)
    report = SyncReport(source="media_text")

    rows = store.media_messages(since_ts=since_ts)
    if not rows:
        report.elapsed = time.time() - started
        return report

    file_rows = []
    image_rows = []
    for row in rows:
        kind = str(row["kind"] or "").lower()
        raw_path = str(row["path"] or "").strip()
        if not raw_path:
            continue
        p = Path(raw_path)
        if not p.is_file():
            continue
        content = str(row["content"] or "").strip()
        if kind == "file" and "\n" not in content:
            file_rows.append((int(row["message_id"]), p, content, str(row["name"] or p.name)))
        elif kind == "image" and content in ("[图片]", ""):
            image_rows.append((int(row["message_id"]), p))

    updates: list[tuple[int, str]] = []

    # 1. 聊天文件转文字（Office 文档单次批量调用 heming-native.exe，纯文本直读）
    office_batch_items: list[tuple[int, Path, str]] = []
    for idx, (_msg_id, p, _existing, _name) in enumerate(file_rows):
        ext = p.suffix.lower()
        if ext in _OFFICE_EXTS:
            try:
                if p.stat().st_size <= MAX_FILE_BYTES:
                    office_batch_items.append((idx, p, ext))
            except OSError:
                pass
    native_office_map = _extract_office_batch_via_native(office_batch_items)

    for idx, (msg_id, p, existing, name) in enumerate(file_rows):
        report.scanned_files += 1
        ext = p.suffix.lower()
        if idx in native_office_map:
            cleaned = re.sub(r"[ \t]+", " ", native_office_map[idx])
            cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
            extracted = (cleaned[:MAX_FILE_TEXT_CHARS].rstrip() + "…") if len(cleaned) > MAX_FILE_TEXT_CHARS else cleaned
        elif ext in _OFFICE_EXTS:
            raw = _extract_office_pure_python(p, ext)
            cleaned = re.sub(r"[ \t]+", " ", raw)
            cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
            extracted = (cleaned[:MAX_FILE_TEXT_CHARS].rstrip() + "…") if len(cleaned) > MAX_FILE_TEXT_CHARS else cleaned
        else:
            extracted = extract_file_text(p)
        if extracted:
            header = existing if existing.startswith("[文件]") else f"[文件] {name}"
            updates.append((msg_id, f"{header}\n{extracted}"))
            report.added += 1
        done = idx + 1
        if done % 10 == 0 or done == len(file_rows):
            progress(f"解析聊天文件 {done}/{len(file_rows)}", done, max(1, len(file_rows)))

    # 2. 聊天图片批量 WinRT OCR（小图/贴纸在 ocr_images_winrt 内部过滤）
    filtered_images = image_rows[:MAX_OCR_IMAGES_PER_SYNC]
    if filtered_images:
        progress(f"离线 OCR 识别聊天图片（{len(filtered_images)} 张）…", 0, len(filtered_images))
        report.scanned_files += len(filtered_images)
        ocr_map = ocr_images_winrt([p for _, p in filtered_images])
        for msg_id, p in filtered_images:
            text = ocr_map.get(str(p.resolve()))
            if text:
                updates.append((msg_id, f"[图片] {text}"))
                report.added += 1
        progress(f"图片 OCR 完成（识别 {len(ocr_map)} 张）", len(filtered_images), len(filtered_images))

    if updates:
        store.apply_voice_texts(updates)

    report.elapsed = time.time() - started
    return report
