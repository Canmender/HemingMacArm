mod crypto;
mod detect;
mod ocr;
mod office;
mod qqnt;
mod store;
mod wechat;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

#[derive(Deserialize)]
struct Request {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct OkResponse {
    id: Value,
    ok: bool,
    result: Value,
}

#[derive(Serialize)]
struct ErrResponse {
    id: Value,
    ok: bool,
    error: ErrDetail,
}

#[derive(Serialize)]
struct ErrDetail {
    #[serde(rename = "type")]
    err_type: &'static str,
    message: String,
}

fn load_bytes(params: &Value) -> Result<Vec<u8>, String> {
    if let Some(b64) = params.get("dataBase64").and_then(|v| v.as_str()) {
        return base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Base64 解码失败：{e}"));
    }
    if let Some(path) = params.get("path").and_then(|v| v.as_str()) {
        return fs::read(path).map_err(|e| format!("读取文件失败：{e}"));
    }
    Err("缺少 dataBase64 或 path 参数".to_string())
}

fn handle_request(req: &Request) -> Result<(Value, bool), (&'static str, String)> {
    match req.method.as_str() {
        "ping" => Ok((json!({ "pong": true, "engine": "heming-native", "version": env!("CARGO_PKG_VERSION") }), false)),
        "shutdown" => Ok((json!({ "stopped": true }), true)),
        "office.extract" => {
            let ext = req
                .params
                .get("ext")
                .and_then(|v| v.as_str())
                .unwrap_or("docx");
            let bytes = load_bytes(&req.params).map_err(|m| ("ValueError", m))?;
            let text = office::extract_office_text(&bytes, ext).map_err(|m| ("ParseError", m))?;
            Ok((json!({ "ok": true, "text": text }), false))
        }
        "office.preview" => {
            let ext = req
                .params
                .get("ext")
                .and_then(|v| v.as_str())
                .unwrap_or("docx");
            let bytes = load_bytes(&req.params).map_err(|m| ("ValueError", m))?;
            let preview = office::preview_office_bytes(&bytes, ext);
            let val = serde_json::to_value(preview).map_err(|e| ("SerializeError", e.to_string()))?;
            Ok((val, false))
        }
        "ocr.batch" => {
            let paths: Vec<String> = req
                .params
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let max_chars = req
                .params
                .get("maxChars")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(800);
            let results = ocr::ocr_batch(&paths, max_chars);
            let count = results.len();
            Ok((json!({ "ok": true, "results": results, "count": count }), false))
        }
        "crypto.decrypt_sqlite" => {
            let src = req
                .params
                .get("src")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 src 参数".to_string()))?;
            let dst = req
                .params
                .get("dst")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 dst 参数".to_string()))?;
            let key_hex = req
                .params
                .get("keyHex")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 keyHex 参数".to_string()))?;
            let wal_path = req.params.get("walPath").and_then(|v| v.as_str());
            let header_offset = req
                .params
                .get("headerOffset")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as usize;
            let page_size = req
                .params
                .get("pageSize")
                .and_then(|v| v.as_u64())
                .unwrap_or(4096) as usize;
            let reserve = req
                .params
                .get("reserve")
                .and_then(|v| v.as_u64())
                .unwrap_or(80) as usize;
            let keep_plaintext_header = req
                .params
                .get("keepPlaintextHeader")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let pages = crypto::decrypt_sqlite_file(
                src,
                dst,
                wal_path,
                key_hex,
                header_offset,
                page_size,
                reserve,
                keep_plaintext_header,
            )
            .map_err(|m| ("CryptoError", m))?;
            Ok((json!({ "ok": true, "pages": pages }), false))
        }
        "config.detect" => {
            let sources = detect::detect_sources();
            Ok((json!({ "applied": false, "sources": sources }), false))
        }
        "qqnt.sync" => {
            let db_path = req
                .params
                .get("dbPath")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(detect::detect_qq_nt_db()));
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let since_ts = req
                .params
                .get("sinceTs")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let ephemeral = req
                .params
                .get("ephemeral")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let mut st = store::ArchiveStore::open(&PathBuf::from(archive_path), ephemeral)
                .map_err(|m| ("StoreError", m))?;
            let stats = qqnt::sync_qqnt_to_store(&mut st, &db_path, since_ts)
                .map_err(|m| ("QqntError", m))?;
            Ok((
                json!({
                    "source": "qq",
                    "conversations": stats.conversations,
                    "added": stats.added,
                    "elapsed": (stats.elapsed_sec * 100.0).round() / 100.0,
                }),
                false,
            ))
        }
        "messages.recent" => {
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let since_days = req
                .params
                .get("sinceDays")
                .and_then(|v| v.as_i64())
                .unwrap_or(30);
            let since_ts = (store::now_sec() - since_days.max(0) * 86400).max(0);
            let after_id = req
                .params
                .get("afterId")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let limit = req
                .params
                .get("limit")
                .and_then(|v| v.as_i64())
                .unwrap_or(2000);
            let st = store::ArchiveStore::open_readonly(&PathBuf::from(archive_path))
                .map_err(|m| ("StoreError", m))?;
            let (items, has_more, next_after) = st
                .recent_messages(since_ts, after_id, limit)
                .map_err(|m| ("StoreError", m))?;
            Ok((
                json!({ "items": items, "hasMore": has_more, "nextAfterId": next_after }),
                false,
            ))
        }
        "wechat.sync" => {
            let db_dir = req
                .params
                .get("dbDir")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(detect::detect_wechat_dir()));
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let since_ts = req
                .params
                .get("sinceTs")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let ephemeral = req
                .params
                .get("ephemeral")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let mut st = store::ArchiveStore::open(&PathBuf::from(archive_path), ephemeral)
                .map_err(|m| ("StoreError", m))?;
            let stats = wechat::sync_wechat_to_store(&mut st, &db_dir, since_ts)
                .map_err(|m| ("WeChatError", m))?;
            Ok((
                json!({
                    "source": "wechat",
                    "conversations": stats.conversations,
                    "added": stats.added,
                    "skipped": stats.skipped,
                    "elapsed": (stats.elapsed_sec * 100.0).round() / 100.0,
                }),
                false,
            ))
        }
        "infohub.sync" => {
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let since_days = req
                .params
                .get("sinceDays")
                .and_then(|v| v.as_i64())
                .unwrap_or(30);
            let since_ts = if since_days > 0 {
                (store::now_sec() - since_days * 86400).max(0)
            } else {
                0
            };
            let ephemeral = req
                .params
                .get("ephemeral")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let sources: Vec<String> = req
                .params
                .get("sources")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_else(|| vec!["qq".to_string(), "wechat".to_string()]);

            let detected = detect::detect_sources();
            let mut st = store::ArchiveStore::open(&PathBuf::from(archive_path), ephemeral)
                .map_err(|m| ("StoreError", m))?;
            let mut reports: Vec<Value> = Vec::new();

            if sources.iter().any(|s| s == "qq") && detected.qq.detected {
                match qqnt::sync_qqnt_to_store(&mut st, &PathBuf::from(&detected.qq.nt_db), since_ts)
                {
                    Ok(s) => reports.push(json!({
                        "source": "qq",
                        "conversations": s.conversations,
                        "added": s.added,
                        "errors": [],
                        "elapsed": (s.elapsed_sec * 100.0).round() / 100.0,
                    })),
                    Err(e) => reports.push(json!({
                        "source": "qq",
                        "conversations": 0,
                        "added": 0,
                        "errors": [e],
                        "elapsed": 0.0,
                    })),
                }
            }
            if sources.iter().any(|s| s == "wechat") && detected.wechat.detected {
                match wechat::sync_wechat_to_store(
                    &mut st,
                    &PathBuf::from(&detected.wechat.db_dir),
                    since_ts,
                ) {
                    Ok(s) => reports.push(json!({
                        "source": "wechat",
                        "conversations": s.conversations,
                        "added": s.added,
                        "skipped": s.skipped,
                        "errors": [],
                        "elapsed": (s.elapsed_sec * 100.0).round() / 100.0,
                    })),
                    Err(e) => reports.push(json!({
                        "source": "wechat",
                        "conversations": 0,
                        "added": 0,
                        "errors": [e],
                        "elapsed": 0.0,
                    })),
                }
            }

            // 媒体附件转文字（Office + 文本 + 多线程 WinRT OCR）
            let t_media = std::time::Instant::now();
            let media_rows = st.media_messages(since_ts);
            let mut updates: Vec<(i64, String)> = Vec::new();
            let mut img_targets: Vec<(i64, String)> = Vec::new();
            let mut scanned_media = 0usize;
            for (mid, kind, path_str, name, existing) in media_rows {
                let p = PathBuf::from(&path_str);
                if !p.is_file() {
                    continue;
                }
                if kind == "file" && !existing.contains('\n') {
                    scanned_media += 1;
                    let ext = p
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let text_opt = if matches!(
                        ext.as_str(),
                        "docx" | "xlsx" | "pptx" | "odt" | "odp" | "ods" | "epub"
                    ) {
                        fs::read(&p)
                            .ok()
                            .and_then(|b| office::extract_office_text(&b, &ext).ok())
                    } else if matches!(
                        ext.as_str(),
                        "txt" | "md" | "csv" | "json" | "log" | "yaml" | "yml" | "xml"
                    ) {
                        fs::read(&p)
                            .ok()
                            .map(|b| String::from_utf8_lossy(&b[..b.len().min(65536)]).to_string())
                    } else {
                        None
                    };
                    if let Some(txt) = text_opt {
                        let cleaned: String = txt.trim().chars().take(1200).collect();
                        if !cleaned.is_empty() {
                            let header = if existing.starts_with("[文件]") {
                                existing
                            } else {
                                format!("[文件] {name}")
                            };
                            updates.push((mid, format!("{header}\n{cleaned}")));
                        }
                    }
                } else if kind == "image" && (existing == "[图片]" || existing.is_empty()) {
                    if let Ok(meta) = fs::metadata(&p) {
                        if meta.len() >= 15 * 1024 && img_targets.len() < 80 {
                            img_targets.push((mid, path_str));
                        }
                    }
                }
            }
            if !img_targets.is_empty() {
                scanned_media += img_targets.len();
                let paths: Vec<String> = img_targets.iter().map(|(_, p)| p.clone()).collect();
                let ocr_map = ocr::ocr_batch(&paths, 800);
                for (mid, p) in img_targets {
                    if let Some(txt) = ocr_map.get(&p) {
                        updates.push((mid, format!("[图片] {txt}")));
                    }
                }
            }
            let media_added = updates.len();
            if !updates.is_empty() {
                let _ = st.apply_texts(&updates);
            }
            if scanned_media > 0 || media_added > 0 {
                reports.push(json!({
                    "source": "media_text",
                    "scannedFiles": scanned_media,
                    "added": media_added,
                    "errors": [],
                    "elapsed": (t_media.elapsed().as_secs_f64() * 100.0).round() / 100.0,
                }));
            }

            Ok((json!({ "reports": reports }), false))
        }
        "search" => {
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let query = req
                .params
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let limit = req
                .params
                .get("limit")
                .and_then(|v| v.as_i64())
                .unwrap_or(50);
            let st = store::ArchiveStore::open_readonly(&PathBuf::from(archive_path))
                .map_err(|m| ("StoreError", m))?;
            let items = st.search(query, limit);
            Ok((json!({ "items": items }), false))
        }
        "archive.purge" => {
            let archive_path = req
                .params
                .get("archivePath")
                .and_then(|v| v.as_str())
                .ok_or(("ValueError", "缺少 archivePath 参数".to_string()))?;
            let purged = store::purge_archive(&PathBuf::from(archive_path));
            Ok((json!({ "purged": purged }), false))
        }
        other => Err(("UnknownMethod", format!("未知原生方法：{other}"))),
    }
}

fn emit_line(out: &mut impl Write, val: &impl Serialize) {
    if let Ok(line) = serde_json::to_string(val) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    emit_line(
        &mut out,
        &json!({
            "event": "hello",
            "app": "heming-native",
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": 1
        }),
    );

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Request = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                emit_line(
                    &mut out,
                    &ErrResponse {
                        id: Value::Null,
                        ok: false,
                        error: ErrDetail {
                            err_type: "JSONDecodeError",
                            message: e.to_string(),
                        },
                    },
                );
                continue;
            }
        };

        match handle_request(&req) {
            Ok((result, should_stop)) => {
                emit_line(
                    &mut out,
                    &OkResponse {
                        id: req.id,
                        ok: true,
                        result,
                    },
                );
                if should_stop {
                    break;
                }
            }
            Err((err_type, message)) => {
                emit_line(
                    &mut out,
                    &ErrResponse {
                        id: req.id,
                        ok: false,
                        error: ErrDetail { err_type, message },
                    },
                );
            }
        }
    }
}
