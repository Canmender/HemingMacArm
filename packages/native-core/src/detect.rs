use serde::Serialize;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
pub struct DetectedWeChat {
    pub db_dir: String,
    pub detected: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectedQq {
    pub nt_db: String,
    pub nt_account: String,
    pub export_dir: String,
    pub export_detected: bool,
    pub detected: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectedSources {
    pub wechat: DetectedWeChat,
    pub qq: DetectedQq,
}

fn dedupe(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let key = p.to_string_lossy().to_string();
        if seen.insert(key) {
            out.push(p);
        }
    }
    out
}

fn user_homes() -> Vec<PathBuf> {
    let mut homes = Vec::new();
    for key in ["USERPROFILE", "HOME"] {
        if let Ok(val) = env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                homes.push(PathBuf::from(trimmed));
            }
        }
    }
    dedupe(homes)
}

fn drive_candidates() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for letter in ['C', 'D', 'E', 'F', 'G'] {
        let p = PathBuf::from(format!("{letter}:\\"));
        if p.exists() {
            roots.push(p);
        }
    }
    roots
}

fn is_wechat_data_dir(path: &Path) -> bool {
    if path.join("db_storage").is_dir() {
        return true;
    }
    if let Ok(rd) = fs::read_dir(path) {
        for entry in rd.flatten() {
            let child = entry.path();
            if child.is_dir() && child.join("db_storage").is_dir() {
                return true;
            }
        }
    }
    false
}

pub fn detect_wechat_dir() -> String {
    let mut cands = Vec::new();
    for home in user_homes() {
        cands.push(home.join("Documents").join("xwechat_files"));
        cands.push(home.join("Documents").join("WeChat Files"));
    }
    for key in ["APPDATA", "LOCALAPPDATA"] {
        if let Ok(base) = env::var(key) {
            let b = PathBuf::from(base.trim());
            cands.push(b.join("Tencent").join("xwechat_files"));
            cands.push(b.join("Tencent").join("WeChat Files"));
        }
    }
    for root in drive_candidates() {
        cands.push(root.join("xwechat_files"));
        cands.push(root.join("WeChatData").join("xwechat_files"));
        cands.push(root.join("WeChat Files"));
    }
    for cand in dedupe(cands) {
        if !cand.is_dir() || !is_wechat_data_dir(&cand) {
            continue;
        }
        if cand.join("db_storage").is_dir() {
            if let Some(parent) = cand.parent() {
                return parent.to_string_lossy().to_string();
            }
        }
        return cand.to_string_lossy().to_string();
    }
    String::new()
}

pub fn detect_qq_nt_db() -> String {
    let mut bases = Vec::new();
    if let Ok(env_dir) = env::var("INFOHUB_QQ_NT_DIR") {
        let t = env_dir.trim();
        if !t.is_empty() {
            bases.push(PathBuf::from(t));
        }
    }
    for home in user_homes() {
        bases.push(home.join("Documents").join("Tencent Files"));
    }
    for root in drive_candidates() {
        bases.push(root.join("Tencent Files"));
        bases.push(root.join("Tencent").join("Tencent Files"));
        bases.push(root.join("Documents").join("Tencent Files"));
    }
    for key in ["APPDATA", "LOCALAPPDATA"] {
        if let Ok(base) = env::var(key) {
            let b = PathBuf::from(base.trim());
            bases.push(b.join("Tencent").join("QQ"));
            bases.push(b.join("Tencent").join("QQ").join("Tencent Files"));
        }
    }

    let mut best: Option<(u64, String)> = None;
    let mut check_db = |db: PathBuf| {
        if let Ok(meta) = fs::metadata(&db) {
            if meta.is_file() {
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                if best.as_ref().map_or(true, |(b_ts, _)| mtime >= *b_ts) {
                    best = Some((mtime, db.to_string_lossy().to_string()));
                }
            }
        }
    };

    for base in dedupe(bases) {
        if !base.is_dir() {
            continue;
        }
        check_db(base.join("nt_qq").join("nt_db").join("nt_msg.db"));
        if let Ok(rd) = fs::read_dir(&base) {
            for entry in rd.flatten() {
                let child = entry.path();
                if !child.is_dir() {
                    continue;
                }
                check_db(child.join("nt_qq").join("nt_db").join("nt_msg.db"));
                let tf = child.join("Tencent Files");
                if tf.is_dir() {
                    if let Ok(rd2) = fs::read_dir(&tf) {
                        for e2 in rd2.flatten() {
                            let c2 = e2.path();
                            if c2.is_dir() {
                                check_db(c2.join("nt_qq").join("nt_db").join("nt_msg.db"));
                            }
                        }
                    }
                }
            }
        }
    }

    best.map(|(_, path)| path).unwrap_or_default()
}

pub fn qq_account_from_db(db: &str) -> String {
    if db.is_empty() {
        return String::new();
    }
    for parent in Path::new(db).ancestors().skip(1) {
        if let Some(name) = parent.file_name().and_then(|n| n.to_str()) {
            if !name.is_empty() && name.chars().all(|c| c.is_ascii_digit()) {
                return name.to_string();
            }
        }
    }
    String::new()
}

pub fn detect_sources() -> DetectedSources {
    let wechat_dir = detect_wechat_dir();
    let nt_db = detect_qq_nt_db();
    let nt_account = qq_account_from_db(&nt_db);
    DetectedSources {
        wechat: DetectedWeChat {
            detected: !wechat_dir.is_empty(),
            db_dir: wechat_dir,
        },
        qq: DetectedQq {
            detected: !nt_db.is_empty(),
            nt_db,
            nt_account,
            export_dir: String::new(),
            export_detected: false,
        },
    }
}
