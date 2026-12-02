use crate::crypto::decrypt_sqlite_file;
use crate::detect::qq_account_from_db;
use crate::store::{ArchiveStore, ConvInput, MediaInput, MsgInput};
use aes::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};
use aes::Aes256;
use cbc::Decryptor;
use pbkdf2::pbkdf2_hmac;
use rusqlite::{params, Connection, OpenFlags};
use sha2::Sha512;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

type Aes256CbcDec = Decryptor<Aes256>;

const NT_HEADER: usize = 1024;
const PAGE_SIZE: usize = 4096;
const PAYLOAD_FRACTIONS: [u8; 3] = [64, 32, 32];

const ELEMENT_TEXT: u64 = 1;
const ELEMENT_IMAGE: u64 = 2;
const ELEMENT_FILE: u64 = 3;
const ELEMENT_VOICE: u64 = 4;
const ELEMENT_VIDEO: u64 = 5;
const ELEMENT_FACE: u64 = 6;
const ELEMENT_REPLY: u64 = 7;
const ELEMENT_ARK: u64 = 8;
const ELEMENT_STRUCT: u64 = 9;
const ELEMENT_ARK_JSON: u64 = 10;
const ELEMENT_STICKER: u64 = 11;
const ELEMENT_FLASH: u64 = 14;
const ELEMENT_XML: u64 = 16;
const ELEMENT_TIP: u64 = 21;

#[derive(Debug, Clone)]
pub struct QqSyncStats {
    pub conversations: usize,
    pub added: usize,
    pub elapsed_sec: f64,
}

static QQ_KEY_CACHE: OnceLock<Mutex<HashMap<String, ([u8; 32], usize)>>> = OnceLock::new();

fn verify_qq_key(page1: &[u8], key: &[u8; 32]) -> Option<usize> {
    if page1.len() < PAGE_SIZE {
        return None;
    }
    for reserve in [48usize, 80usize] {
        let end = PAGE_SIZE - reserve;
        let iv = &page1[end..end + 16];
        let mut buf = page1[16..end].to_vec();
        let Ok(dec) = Aes256CbcDec::new_from_slices(key, iv) else {
            continue;
        };
        if dec.decrypt_padded_mut::<NoPadding>(&mut buf).is_err() {
            continue;
        }
        if buf.len() < 16 {
            continue;
        }
        let ps = u16::from_be_bytes([buf[0], buf[1]]) as usize;
        if ps != PAGE_SIZE {
            continue;
        }
        if buf[5..8] != PAYLOAD_FRACTIONS {
            continue;
        }
        let pages = u32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
        if (1..=100_000_000).contains(&pages) {
            return Some(reserve);
        }
    }
    None
}

#[cfg(windows)]
fn capture_qq_key_win(page1: &[u8], salt: &[u8; 16]) -> Result<([u8; 32], usize), String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Memory::{
        VirtualQueryEx, MEMORY_BASIC_INFORMATION, MEM_COMMIT, PAGE_GUARD,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    };

    let mut pids: Vec<u32> = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            .map_err(|e| format!("枚举进程失败：{e}"))?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case("QQ.exe") {
                    pids.push(entry.th32ProcessID);
                }
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }

    if pids.is_empty() {
        return Err("未检测到运行中的 QQ.exe 进程".to_string());
    }

    let xor_salt: Vec<u8> = salt.iter().map(|b| b ^ 0x3A).collect();
    let hex_salt = hex::encode(salt);
    let hex_bytes = hex_salt.as_bytes();
    let hex_utf16: Vec<u8> = hex_salt
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    let forms: [&[u8]; 4] = [salt, &xor_salt, hex_bytes, &hex_utf16];

    for pid in pids {
        let handle = unsafe {
            OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, pid)
        };
        let Ok(handle) = handle else { continue };
        let mut addr: usize = 0;
        let mut mbi = MEMORY_BASIC_INFORMATION::default();
        let mbi_size = std::mem::size_of::<MEMORY_BASIC_INFORMATION>();
        while addr < 0x7FFF_FFFF_FFFFusize {
            let queried = unsafe {
                VirtualQueryEx(handle, Some(addr as *const _), &mut mbi, mbi_size)
            };
            if queried == 0 || mbi.RegionSize == 0 {
                break;
            }
            let protect = mbi.Protect.0 & 0xFF;
            let readable = matches!(protect, 0x02 | 0x04 | 0x20 | 0x40 | 0x80)
                && (mbi.Protect.0 & PAGE_GUARD.0) == 0;
            if mbi.State == MEM_COMMIT && readable && mbi.RegionSize <= 64 * 1024 * 1024 {
                let mut buf = vec![0u8; mbi.RegionSize];
                let mut got: usize = 0;
                let ok = unsafe {
                    ReadProcessMemory(
                        handle,
                        addr as *const _,
                        buf.as_mut_ptr() as *mut _,
                        buf.len(),
                        Some(&mut got),
                    )
                    .is_ok()
                };
                if ok && got > 32 {
                    let data = &buf[..got];
                    let mut hit_pos: Option<usize> = None;
                    for form in forms {
                        if let Some(pos) = find_subslice(data, form) {
                            hit_pos = Some(pos);
                            break;
                        }
                    }
                    if let Some(at) = hit_pos {
                        let start = at.saturating_sub(640);
                        let end = (at + 640).min(data.len());
                        let ctx = &data[start..end];
                        // 1) 原始 32 字节密钥扫描
                        for off in 0..ctx.len().saturating_sub(32) {
                            let cand_slice = &ctx[off..off + 32];
                            if unique_byte_count(cand_slice) < 20 {
                                continue;
                            }
                            let mut cand = [0u8; 32];
                            cand.copy_from_slice(cand_slice);
                            if let Some(res) = verify_qq_key(page1, &cand) {
                                unsafe { let _ = CloseHandle(handle); }
                                return Ok((cand, res));
                            }
                        }
                        // 2) 64 字符 hex 密钥扫描
                        for off in 0..ctx.len().saturating_sub(64) {
                            let s = &ctx[off..off + 64];
                            if s.iter().all(|b| b.is_ascii_hexdigit()) {
                                if let Ok(dec) = hex::decode(s) {
                                    if dec.len() == 32 {
                                        let mut cand = [0u8; 32];
                                        cand.copy_from_slice(&dec);
                                        if let Some(res) = verify_qq_key(page1, &cand) {
                                            unsafe { let _ = CloseHandle(handle); }
                                            return Ok((cand, res));
                                        }
                                    }
                                }
                            }
                        }
                        // 3) ASCII 口令 PBKDF2-SHA512 (4000 次)
                        let mut i = 0;
                        while i < ctx.len() {
                            if (0x20..=0x7E).contains(&ctx[i]) {
                                let s = i;
                                while i < ctx.len() && (0x20..=0x7E).contains(&ctx[i]) {
                                    i += 1;
                                }
                                let pw = &ctx[s..i];
                                if (8..=64).contains(&pw.len()) {
                                    let mut cand = [0u8; 32];
                                    pbkdf2_hmac::<Sha512>(pw, salt, 4000, &mut cand);
                                    if let Some(res) = verify_qq_key(page1, &cand) {
                                        unsafe { let _ = CloseHandle(handle); }
                                        return Ok((cand, res));
                                    }
                                }
                            } else {
                                i += 1;
                            }
                        }
                    }
                }
            }
            addr = addr.saturating_add(mbi.RegionSize);
        }
        unsafe { let _ = CloseHandle(handle); }
    }
    Err("未能在 QQ 进程内存中找到数据库密钥（请确认 QQ 已登录）".to_string())
}

#[cfg(not(windows))]
fn capture_qq_key_win(_page1: &[u8], _salt: &[u8; 16]) -> Result<([u8; 32], usize), String> {
    Err("QQ 密钥抓取仅支持 Windows".to_string())
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let first = needle[0];
    let mut i = 0;
    let limit = haystack.len() - needle.len();
    while i <= limit {
        if haystack[i] == first && &haystack[i..i + needle.len()] == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn unique_byte_count(slice: &[u8]) -> usize {
    let mut seen = [false; 256];
    let mut count = 0;
    for &b in slice {
        if !seen[b as usize] {
            seen[b as usize] = true;
            count += 1;
        }
    }
    count
}

fn get_or_capture_qq_key(db_path: &Path) -> Result<([u8; 32], usize), String> {
    let mut fh = fs::File::open(db_path).map_err(|e| format!("打开 QQNT 库失败：{e}"))?;
    use std::io::{Read, Seek, SeekFrom};
    fh.seek(SeekFrom::Start(NT_HEADER as u64))
        .map_err(|e| format!("定位 QQNT 页 1 失败：{e}"))?;
    let mut page1 = [0u8; PAGE_SIZE];
    fh.read_exact(&mut page1)
        .map_err(|e| format!("读取 QQNT 页 1 失败：{e}"))?;
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&page1[..16]);

    let cache_key = format!("{}|{}", db_path.display(), hex::encode(salt));
    let cache = QQ_KEY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(&(k, r)) = guard.get(&cache_key) {
            if verify_qq_key(&page1, &k).is_some() {
                return Ok((k, r));
            }
        }
    }
    let (k, r) = capture_qq_key_win(&page1, &salt)?;
    if let Ok(mut guard) = cache.lock() {
        guard.insert(cache_key, (k, r));
    }
    Ok((k, r))
}

// ---------- 零拷贝 Protobuf 解析 ----------

enum PbVal<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut out = 0u64;
    let mut shift = 0u32;
    while *pos < buf.len() && shift < 64 {
        let b = buf[*pos];
        *pos += 1;
        out |= ((b & 0x7F) as u64) << shift;
        if (b & 0x80) == 0 {
            return Some(out);
        }
        shift += 7;
    }
    None
}

fn parse_pb_fields(buf: &[u8]) -> Vec<(u64, PbVal<'_>)> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let Some(tag) = read_varint(buf, &mut pos) else {
            break;
        };
        let field_id = tag >> 3;
        let wire = tag & 7;
        match wire {
            0 => {
                let Some(v) = read_varint(buf, &mut pos) else {
                    break;
                };
                out.push((field_id, PbVal::Varint(v)));
            }
            1 => {
                if pos + 8 > buf.len() {
                    break;
                }
                pos += 8;
            }
            2 => {
                let Some(len) = read_varint(buf, &mut pos) else {
                    break;
                };
                let len = len as usize;
                if pos + len > buf.len() {
                    break;
                }
                out.push((field_id, PbVal::Bytes(&buf[pos..pos + len])));
                pos += len;
            }
            5 => {
                if pos + 4 > buf.len() {
                    break;
                }
                pos += 4;
            }
            _ => break,
        }
    }
    out
}

fn pb_str<'a>(fields: &[(u64, PbVal<'a>)], id: u64) -> String {
    for (fid, val) in fields {
        if *fid == id {
            if let PbVal::Bytes(b) = val {
                return String::from_utf8_lossy(b).trim().to_string();
            }
        }
    }
    String::new()
}

fn pb_hex<'a>(fields: &[(u64, PbVal<'a>)], id: u64) -> String {
    for (fid, val) in fields {
        if *fid == id {
            if let PbVal::Bytes(b) = val {
                return hex::encode(b);
            }
        }
    }
    String::new()
}

fn pb_u64(fields: &[(u64, PbVal<'_>)], id: u64) -> u64 {
    for (fid, val) in fields {
        if *fid == id {
            if let PbVal::Varint(v) = val {
                return *v;
            }
        }
    }
    0
}

fn pb_bytes<'a>(fields: &[(u64, PbVal<'a>)], id: u64) -> Option<&'a [u8]> {
    for (fid, val) in fields {
        if *fid == id {
            if let PbVal::Bytes(b) = val {
                return Some(b);
            }
        }
    }
    None
}

fn extract_ark_text(raw: &str) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) {
        let mut parts = Vec::new();
        if let Some(p) = val.get("prompt").and_then(|v| v.as_str()) {
            let t = p.trim();
            if !t.is_empty() {
                parts.push(t.to_string());
            }
        }
        if let Some(desc) = val
            .get("meta")
            .and_then(|m| m.as_object())
            .and_then(|obj| obj.values().next())
            .and_then(|v| v.get("desc").or_else(|| v.get("title")))
            .and_then(|v| v.as_str())
        {
            let t = desc.trim();
            if !t.is_empty() && !parts.iter().any(|p| p.contains(t)) {
                parts.push(t.to_string());
            }
        }
        if !parts.is_empty() {
            return parts.join(" · ");
        }
    }
    String::new()
}

struct QqMediaRef {
    kind: String,
    name: String,
    md5: String,
    path: String,
    width: i64,
    height: i64,
    size: i64,
}

fn decode_qq_message(raw: &[u8]) -> Option<(String, i64, &'static str, Option<QqMediaRef>)> {
    if raw.is_empty() {
        return None;
    }
    let top = parse_pb_fields(raw);
    let mut parts: Vec<String> = Vec::new();
    let mut media: Option<(i64, &'static str)> = None;
    let mut mref: Option<QqMediaRef> = None;
    let mut has_text = false;

    for (fid, val) in top {
        if fid != 40800 {
            continue;
        }
        let PbVal::Bytes(blob) = val else { continue };
        let elem = parse_pb_fields(blob);
        let kind = pb_u64(&elem, 45002);
        match kind {
            ELEMENT_TEXT => {
                let txt = pb_str(&elem, 45101);
                if !txt.is_empty() {
                    parts.push(txt);
                    has_text = true;
                }
            }
            ELEMENT_IMAGE => {
                parts.push("[图片]".to_string());
                media.get_or_insert((3, "图片"));
                if mref.is_none() {
                    let name = pb_str(&elem, 45402);
                    let mut md5 = pb_hex(&elem, 45406);
                    if md5.is_empty() {
                        md5 = Path::new(&name)
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_string();
                    }
                    mref = Some(QqMediaRef {
                        kind: "image".to_string(),
                        name,
                        md5: md5.to_lowercase(),
                        path: String::new(),
                        width: pb_u64(&elem, 45411) as i64,
                        height: pb_u64(&elem, 45412) as i64,
                        size: pb_u64(&elem, 45405) as i64,
                    });
                }
            }
            ELEMENT_FILE => {
                let name = pb_str(&elem, 45402);
                parts.push(format!("[文件] {name}").trim().to_string());
                media.get_or_insert((6, "文件"));
                if mref.is_none() {
                    mref = Some(QqMediaRef {
                        kind: "file".to_string(),
                        name,
                        md5: pb_hex(&elem, 45406),
                        path: pb_str(&elem, 45403),
                        width: 0,
                        height: 0,
                        size: pb_u64(&elem, 45405) as i64,
                    });
                }
            }
            ELEMENT_VOICE => {
                let speech = pb_str(&elem, 45923);
                let sec = pb_u64(&elem, 45906);
                let body = if !speech.is_empty() {
                    format!("[语音] {speech}")
                } else if sec > 0 {
                    format!("[语音] {sec}s")
                } else {
                    "[语音]".to_string()
                };
                parts.push(body);
                media.get_or_insert((34, "语音"));
            }
            ELEMENT_VIDEO => {
                parts.push("[视频]".to_string());
                media.get_or_insert((43, "视频"));
            }
            ELEMENT_FACE | ELEMENT_STICKER => {
                media.get_or_insert((47, "表情"));
                parts.push("[表情]".to_string());
            }
            ELEMENT_REPLY => {
                if let Some(nested) = pb_bytes(&elem, 47423) {
                    let nf = parse_pb_fields(nested);
                    let q = pb_str(&nf, 45101);
                    if !q.is_empty() {
                        parts.push(format!("[回复] {q}"));
                    }
                }
            }
            ELEMENT_ARK | ELEMENT_ARK_JSON => {
                let raw_json = pb_str(&elem, if kind == ELEMENT_ARK { 48271 } else { 47901 });
                let txt = extract_ark_text(&raw_json);
                if !txt.is_empty() {
                    parts.push(if txt.starts_with('[') {
                        txt
                    } else {
                        format!("[卡片] {txt}")
                    });
                    media.get_or_insert((49, "链接"));
                }
            }
            ELEMENT_STRUCT => parts.push("[消息]".to_string()),
            ELEMENT_FLASH => {
                let title = pb_str(&elem, 48705);
                parts.push(format!("[闪传] {title}").trim().to_string());
                media.get_or_insert((6, "文件"));
            }
            ELEMENT_XML => {
                parts.push("[链接卡片]".to_string());
                media.get_or_insert((49, "链接"));
            }
            ELEMENT_TIP => {}
            _ => {}
        }
    }

    if parts.is_empty() {
        return None;
    }
    let (code, label) = if has_text {
        (1, "文本")
    } else {
        media.unwrap_or((1, "文本"))
    };
    Some((parts.join("\n"), code, label, mref))
}

fn scan_qq_images(nt_root: &Path) -> HashMap<String, PathBuf> {
    let mut best: HashMap<String, (u32, PathBuf)> = HashMap::new();
    let pic_root = nt_root.join("nt_data").join("Pic");
    if !pic_root.is_dir() {
        return HashMap::new();
    }
    let mut stack = vec![pic_root];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.contains("Temp") {
                    continue;
                }
                if name.starts_with("Ori") || name.starts_with("Thumb") {
                    let is_ori = name.starts_with("Ori");
                    if let Ok(files) = fs::read_dir(&p) {
                        for f in files.flatten() {
                            let fp = f.path();
                            if !fp.is_file() {
                                continue;
                            }
                            let stem = fp.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                            let (key, q) = match stem.split_once('_') {
                                Some((k, tail)) => (k, tail.parse::<u32>().unwrap_or(0)),
                                None => (stem, 0),
                            };
                            let score = if is_ori { 10_000 + q } else { q };
                            let lk = key.to_lowercase();
                            if !lk.is_empty()
                                && best.get(&lk).map_or(true, |(old, _)| score > *old)
                            {
                                best.insert(lk, (score, fp));
                            }
                        }
                    }
                } else {
                    stack.push(p);
                }
            }
        }
    }
    best.into_iter().map(|(k, (_, p))| (k, p)).collect()
}

fn resolve_local_qq_file(raw: &str) -> Option<PathBuf> {
    let trimmed = raw
        .strip_prefix("::NTOSFull::")
        .or_else(|| raw.strip_prefix("::NTOS::"))
        .unwrap_or(raw)
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = PathBuf::from(trimmed);
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

pub fn sync_qqnt_to_store(
    store: &mut ArchiveStore,
    db_path: &Path,
    since_ts: i64,
) -> Result<QqSyncStats, String> {
    let started = Instant::now();
    if !db_path.is_file() {
        return Err("没有找到 QQNT 消息库（QQ 是否已登录？）".to_string());
    }

    let (key, reserve) = get_or_capture_qq_key(db_path)?;
    let tmp_dir = std::env::temp_dir().join(format!(
        "heming-qqnt-{}-{}",
        std::process::id(),
        started.elapsed().as_nanos()
    ));
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败：{e}"))?;

    let snap = tmp_dir.join("nt_msg.db");
    fs::copy(db_path, &snap).map_err(|e| format!("拷贝 QQNT 库失败：{e}"))?;
    let wal_src = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_dst = tmp_dir.join("nt_msg.db-wal");
    let has_wal = wal_src.is_file() && fs::copy(&wal_src, &wal_dst).is_ok();

    let plain_dst = tmp_dir.join("nt_msg_plain.db");
    let wal_str = wal_dst.to_string_lossy().to_string();
    let dec_res = decrypt_sqlite_file(
        &snap.to_string_lossy(),
        &plain_dst.to_string_lossy(),
        if has_wal { Some(wal_str.as_str()) } else { None },
        &hex::encode(key),
        NT_HEADER,
        PAGE_SIZE,
        reserve,
        false,
    );
    if let Err(e) = dec_res {
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(e);
    }

    let account = qq_account_from_db(&db_path.to_string_lossy());
    let nt_root = db_path
        .parent()
        .and_then(|p| p.parent())
        .map(Path::to_path_buf);

    let res = (|| -> Result<QqSyncStats, String> {
        let con = Connection::open_with_flags(&plain_dst, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("打开明文 QQNT 库失败：{e}"))?;

        let mut uid_map: HashMap<String, String> = HashMap::new();
        if let Ok(mut st) = con.prepare(r#"SELECT "48902","1002" FROM nt_uid_mapping_table"#) {
            if let Ok(rows) = st.query_map([], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                ))
            }) {
                for (uid, uin) in rows.flatten() {
                    if !uid.is_empty() && !uin.is_empty() {
                        uid_map.insert(uid, uin);
                    }
                }
            }
        }
        let self_uid = uid_map
            .iter()
            .find(|(_, uin)| *uin == &account)
            .map(|(uid, _)| uid.clone())
            .unwrap_or_default();

        let mut groups: HashMap<String, String> = HashMap::new();
        let mut friends: HashMap<String, String> = HashMap::new();
        if let Ok(mut st) =
            con.prepare(r#"SELECT "40021","40094","40095" FROM recent_contact_v3_table"#)
        {
            if let Ok(rows) = st.query_map([], |r| {
                let cid: String = match r.get_ref(0)? {
                    rusqlite::types::ValueRef::Integer(i) => i.to_string(),
                    rusqlite::types::ValueRef::Text(t) => String::from_utf8_lossy(t).to_string(),
                    _ => String::new(),
                };
                let cname = r.get::<_, Option<String>>(1)?.unwrap_or_default();
                let remark = r.get::<_, Option<String>>(2)?.unwrap_or_default();
                Ok((cid, cname, remark))
            }) {
                for (cid, cname, remark) in rows.flatten() {
                    if cid.is_empty() {
                        continue;
                    }
                    if cid.starts_with("u_") {
                        let chosen = [remark.trim(), cname.trim()]
                            .into_iter()
                            .find(|s| !s.is_empty() && *s != "客服")
                            .unwrap_or("");
                        if !chosen.is_empty() {
                            friends.entry(cid).or_insert_with(|| chosen.to_string());
                        }
                    } else if !cname.trim().is_empty() {
                        groups.entry(cid).or_insert_with(|| cname.trim().to_string());
                    }
                }
            }
        }

        let mut img_index: Option<HashMap<String, PathBuf>> = None;
        let mut bundles: HashMap<String, (ConvInput, Vec<MsgInput>, Vec<MediaInput>)> =
            HashMap::new();

        for (table, is_group) in [("c2c_msg_table", false), ("group_msg_table", true)] {
            let sql = if is_group {
                format!(
                    r#"SELECT "40001","40020","40021","40033","40050","40800","40090" FROM "{table}" WHERE "40050" >= ?1 AND "40010" IN (1, 2) ORDER BY "40050""#
                )
            } else {
                format!(
                    r#"SELECT "40001","40020","40021","40033","40050","40800" FROM "{table}" WHERE "40050" >= ?1 AND "40010" IN (1, 2) ORDER BY "40050""#
                )
            };
            let Ok(mut st) = con.prepare(&sql) else {
                continue;
            };
            let Ok(mut rows) = st.query(params![since_ts]) else {
                continue;
            };
            while let Ok(Some(r)) = rows.next() {
                let blob: Vec<u8> = r.get::<_, Option<Vec<u8>>>(5).ok().flatten().unwrap_or_default();
                let Some((text, code, label, mref)) = decode_qq_message(&blob) else {
                    continue;
                };
                if code == 43 || code == 47 || label == "视频" || label == "表情" {
                    continue;
                }
                let ts = r.get::<_, i64>(4).unwrap_or(0);
                if ts <= 0 {
                    continue;
                }
                let ext_id = match r.get_ref(0) {
                    Ok(rusqlite::types::ValueRef::Integer(i)) => i.to_string(),
                    Ok(rusqlite::types::ValueRef::Text(t)) => String::from_utf8_lossy(t).to_string(),
                    _ => String::new(),
                };
                if ext_id.is_empty() {
                    continue;
                }
                let sender_uid = r.get::<_, Option<String>>(1).ok().flatten().unwrap_or_default();
                let peer_or_gid = match r.get_ref(2) {
                    Ok(rusqlite::types::ValueRef::Integer(i)) => i.to_string(),
                    Ok(rusqlite::types::ValueRef::Text(t)) => String::from_utf8_lossy(t).to_string(),
                    _ => String::new(),
                };
                if peer_or_gid.is_empty() {
                    continue;
                }
                let sender_uin = match r.get_ref(3) {
                    Ok(rusqlite::types::ValueRef::Integer(i)) => i.to_string(),
                    Ok(rusqlite::types::ValueRef::Text(t)) => String::from_utf8_lossy(t).to_string(),
                    _ => String::new(),
                };
                let is_self = (!self_uid.is_empty() && sender_uid == self_uid)
                    || (!account.is_empty() && sender_uin == account);

                let (conv_ext, conv_name, sender_name, kind_str) = if is_group {
                    let gname = groups
                        .get(&peer_or_gid)
                        .cloned()
                        .unwrap_or_else(|| format!("群 {peer_or_gid}"));
                    let card = r
                        .get::<_, Option<String>>(6)
                        .ok()
                        .flatten()
                        .unwrap_or_default();
                    let sname = if !card.trim().is_empty() {
                        card.trim().to_string()
                    } else if is_self {
                        "我".to_string()
                    } else if !sender_uin.is_empty() {
                        sender_uin.clone()
                    } else {
                        "成员".to_string()
                    };
                    (format!("qq:group:{peer_or_gid}"), gname, sname, "group")
                } else {
                    let pname = friends.get(&peer_or_gid).cloned().unwrap_or_else(|| {
                        if peer_or_gid == self_uid {
                            "我的设备".to_string()
                        } else {
                            peer_or_gid.clone()
                        }
                    });
                    let sname = if is_self { "我".to_string() } else { pname.clone() };
                    let mapped = uid_map
                        .get(&peer_or_gid)
                        .cloned()
                        .unwrap_or_else(|| peer_or_gid.clone());
                    (format!("qq:private:{mapped}"), pname, sname, "private")
                };

                let entry = bundles.entry(conv_ext.clone()).or_insert_with(|| {
                    (
                        ConvInput {
                            source: "qq".to_string(),
                            account: String::new(),
                            external_id: conv_ext,
                            name: conv_name,
                            kind: kind_str.to_string(),
                            last_ts: ts,
                        },
                        Vec::new(),
                        Vec::new(),
                    )
                });
                if ts > entry.0.last_ts {
                    entry.0.last_ts = ts;
                }

                if let Some(mr) = mref {
                    let resolved = if mr.kind == "file" {
                        resolve_local_qq_file(&mr.path)
                    } else if mr.kind == "image" && !mr.md5.is_empty() {
                        let idx = img_index.get_or_insert_with(|| {
                            nt_root
                                .as_deref()
                                .map(scan_qq_images)
                                .unwrap_or_default()
                        });
                        idx.get(&mr.md5).cloned()
                    } else {
                        None
                    };
                    if let Some(p) = resolved {
                        if let Ok(meta) = fs::metadata(&p) {
                            let mtime = meta
                                .modified()
                                .ok()
                                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                                .map(|d| d.as_secs_f64())
                                .unwrap_or(0.0);
                            entry.2.push(MediaInput {
                                external_id: ext_id.clone(),
                                kind: mr.kind,
                                path: p.to_string_lossy().to_string(),
                                name: if mr.name.is_empty() {
                                    p.file_name()
                                        .and_then(|s| s.to_str())
                                        .unwrap_or("")
                                        .to_string()
                                } else {
                                    mr.name
                                },
                                thumb: String::new(),
                                width: mr.width,
                                height: mr.height,
                                size: meta.len() as i64,
                                mtime,
                            });
                        }
                    }
                }

                entry.1.push(MsgInput {
                    external_id: ext_id,
                    ts,
                    sender_id: if !sender_uid.is_empty() {
                        sender_uid
                    } else {
                        sender_uin
                    },
                    sender_name,
                    is_self: Some(is_self),
                    type_code: Some(code),
                    type_label: label.to_string(),
                    content: text,
                });
            }
        }

        let mut total_added = 0usize;
        let conv_count = bundles.len();
        for (_k, (conv, msgs, medias)) in bundles {
            let cid = store.upsert_conversation(&conv)?;
            let (added, _) = store.add_messages_bulk(cid, &msgs)?;
            total_added += added;
            if !medias.is_empty() {
                let _ = store.attach_media_bulk(cid, &medias);
            }
        }
        let elapsed_sec = started.elapsed().as_secs_f64();
        store.record_source("qq", "ok", &format!("{conv_count} 会话 / +{total_added}"));
        Ok(QqSyncStats {
            conversations: conv_count,
            added: total_added,
            elapsed_sec,
        })
    })();

    let _ = fs::remove_dir_all(&tmp_dir);
    res
}
