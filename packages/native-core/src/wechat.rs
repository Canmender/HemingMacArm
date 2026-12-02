use crate::crypto::decrypt_sqlite_file;
use crate::store::{ArchiveStore, ConvInput, MsgInput};
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use rusqlite::{params, Connection, OpenFlags};
use sha2::Sha512;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

type HmacSha512 = Hmac<Sha512>;

const PAGE_SZ: usize = 4096;
const RESERVE_SZ: usize = 80;
const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
const LOOKBACK_SECONDS: i64 = 2 * 24 * 3600;
const CONFIG_CIPHER_NAME: &[u8] = b"com.Tencent.WCDB.Config.Cipher";
const CONFIG_XOR_MASK: [u8; 32] = [
    0xd2, 0xc7, 0x44, 0x24, 0x58, 0x02, 0x00, 0x00,
    0x00, 0x48, 0x89, 0x44, 0x24, 0x50, 0x48, 0x8b,
    0x45, 0x00, 0x48, 0x84, 0x4c, 0x24, 0x48, 0x48,
    0x89, 0x44, 0x25, 0x40, 0x48, 0x58, 0x4c, 0x24,
];

#[derive(Debug, Clone)]
pub struct WeChatSyncStats {
    pub conversations: usize,
    pub added: usize,
    pub skipped: usize,
    pub elapsed_sec: f64,
}

#[derive(Debug, Clone)]
struct VerifiedKey {
    key: [u8; 32],
    keep_plaintext_header: bool,
}

static WX_KEY_CACHE: OnceLock<Mutex<HashMap<String, VerifiedKey>>> = OnceLock::new();

fn verify_enc_key(enc_key: &[u8; 32], page1: &[u8], explicit_salt: Option<&[u8; 16]>) -> bool {
    if page1.len() < PAGE_SZ {
        return false;
    }
    let salt: &[u8] = match explicit_salt {
        Some(s) => s,
        None => &page1[..16],
    };
    let mut mac_salt = [0u8; 16];
    for i in 0..16 {
        mac_salt[i] = salt[i] ^ 0x3A;
    }
    let mut mac_key = [0u8; 32];
    pbkdf2_hmac::<Sha512>(enc_key, &mac_salt, 2, &mut mac_key);

    let Ok(mut hm) = HmacSha512::new_from_slice(&mac_key) else {
        return false;
    };
    hm.update(&page1[16..PAGE_SZ - RESERVE_SZ + 16]);
    hm.update(&1u32.to_le_bytes());
    let digest = hm.finalize().into_bytes();
    digest.as_slice() == &page1[PAGE_SZ - 64..PAGE_SZ]
}

fn find_all_subslice(haystack: &[u8], needle: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    if needle.is_empty() || needle.len() > haystack.len() {
        return out;
    }
    let first = needle[0];
    let limit = haystack.len() - needle.len();
    let mut i = 0;
    while i <= limit {
        if haystack[i] == first && &haystack[i..i + needle.len()] == needle {
            out.push(i);
            i += needle.len();
        } else {
            i += 1;
        }
    }
    out
}

fn probable_key(k: &[u8; 32]) -> bool {
    let mut seen = [false; 256];
    let mut uniq = 0;
    for &b in k {
        if !seen[b as usize] {
            seen[b as usize] = true;
            uniq += 1;
        }
    }
    uniq >= 16
}

fn extract_hex_candidates(decoded: &[u8], out: &mut Vec<([u8; 32], Option<[u8; 16]>)>, seen: &mut HashSet<[u8; 32]>) {
    let mut i = 0;
    while i + 66 < decoded.len() {
        if (decoded[i] == b'x' || decoded[i] == b'X') && decoded[i + 1] == b'\'' {
            let start = i + 2;
            let mut end = start;
            while end < decoded.len() && decoded[end].is_ascii_hexdigit() {
                end += 1;
            }
            if end < decoded.len() && decoded[end] == b'\'' {
                let run_len = end - start;
                if (64..=192).contains(&run_len) {
                    let run = &decoded[start..end];
                    let mut offsets = vec![0usize];
                    if run_len > 96 {
                        let mut s = 0;
                        while s + 64 <= run_len {
                            offsets.push(s);
                            s += 32;
                        }
                        offsets.push(run_len - 64);
                    }
                    offsets.sort_unstable();
                    offsets.dedup();
                    for s in offsets {
                        if s + 64 > run_len {
                            continue;
                        }
                        if let Ok(kb) = hex::decode(&run[s..s + 64]) {
                            if kb.len() == 32 {
                                let mut cand = [0u8; 32];
                                cand.copy_from_slice(&kb);
                                if probable_key(&cand) && seen.insert(cand) {
                                    out.push((cand, None));
                                    if s + 96 <= run_len {
                                        if let Ok(sb) = hex::decode(&run[s + 64..s + 96]) {
                                            if sb.len() == 16 {
                                                let mut salt = [0u8; 16];
                                                salt.copy_from_slice(&sb);
                                                out.push((cand, Some(salt)));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
}

#[cfg(windows)]
fn collect_weixin_key_candidates() -> Result<Vec<([u8; 32], Option<[u8; 16]>)>, String> {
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
                if name.eq_ignore_ascii_case("Weixin.exe") || name.eq_ignore_ascii_case("WeChat.exe") {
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
        return Err("未检测到运行中的 Weixin.exe，请先登录微信并保持后台运行".to_string());
    }

    let mut candidates: Vec<([u8; 32], Option<[u8; 16]>)> = Vec::new();
    let mut seen: HashSet<[u8; 32]> = HashSet::new();

    for pid in pids {
        let Ok(handle) =
            (unsafe { OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, pid) })
        else {
            continue;
        };

        let read_mem = |addr: u64, n: usize| -> Option<Vec<u8>> {
            let mut buf = vec![0u8; n];
            let mut got: usize = 0;
            let ok = unsafe {
                ReadProcessMemory(
                    handle,
                    addr as *const _,
                    buf.as_mut_ptr() as *mut _,
                    n,
                    Some(&mut got),
                )
                .is_ok()
            };
            if ok && got > 0 {
                buf.truncate(got);
                Some(buf)
            } else {
                None
            }
        };

        // 一次枚举所有可读内存区域，复用扫描
        let mut regions: Vec<(u64, usize)> = Vec::new();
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
                regions.push((addr as u64, mbi.RegionSize));
            }
            addr = addr.saturating_add(mbi.RegionSize);
        }

        // Pass 1: 找 "com.Tencent.WCDB.Config.Cipher" 地址
        let mut needles: HashSet<u64> = HashSet::new();
        for &(base, sz) in &regions {
            if let Some(data) = read_mem(base, sz) {
                for off in find_all_subslice(&data, CONFIG_CIPHER_NAME) {
                    needles.insert(base + off as u64);
                }
            }
        }
        if needles.is_empty() {
            unsafe { let _ = CloseHandle(handle); }
            continue;
        }

        let pairs: Vec<[u8; 16]> = needles
            .iter()
            .map(|&a| {
                let mut p = [0u8; 16];
                p[..8].copy_from_slice(&a.to_le_bytes());
                p[8..16].copy_from_slice(&(CONFIG_CIPHER_NAME.len() as u64).to_le_bytes());
                p
            })
            .collect();

        // Pass 2: 找指向 Config.Cipher 的节点并解出 XOR 密钥字面量
        for &(base, sz) in &regions {
            let Some(data) = read_mem(base, sz) else {
                continue;
            };
            for pair in &pairs {
                for off in find_all_subslice(&data, pair) {
                    let qaddr = base + off as u64;
                    if qaddr < 0x10 {
                        continue;
                    }
                    let Some(node) = read_mem(qaddr - 0x10, 0x50) else {
                        continue;
                    };
                    if node.len() < 0x40 {
                        continue;
                    }
                    let str_ptr = u64::from_le_bytes(node[0x10..0x18].try_into().unwrap());
                    let str_len = u64::from_le_bytes(node[0x18..0x20].try_into().unwrap());
                    if !needles.contains(&str_ptr) || str_len != CONFIG_CIPHER_NAME.len() as u64 {
                        continue;
                    }
                    let config_ptr = u64::from_le_bytes(node[0x28..0x30].try_into().unwrap());
                    if !(0x10000..0x8000_0000_0000).contains(&config_ptr) {
                        continue;
                    }
                    let Some(obj) = read_mem(config_ptr + 0x88, 0x28) else {
                        continue;
                    };
                    if obj.len() < 0x18 {
                        continue;
                    }
                    let data_ptr = u64::from_le_bytes(obj[0x8..0x10].try_into().unwrap());
                    let data_len = u64::from_le_bytes(obj[0x10..0x18].try_into().unwrap()) as usize;
                    if data_len == 0
                        || data_len > 1024
                        || !(0x10000..0x8000_0000_0000).contains(&data_ptr)
                    {
                        continue;
                    }
                    let Some(blob) = read_mem(data_ptr, data_len) else {
                        continue;
                    };
                    if blob.len() != data_len {
                        continue;
                    }
                    let decoded: Vec<u8> = blob
                        .iter()
                        .enumerate()
                        .map(|(idx, &b)| b ^ CONFIG_XOR_MASK[idx % CONFIG_XOR_MASK.len()])
                        .collect();
                    extract_hex_candidates(&decoded, &mut candidates, &mut seen);
                }
            }
        }
        unsafe { let _ = CloseHandle(handle); }
    }

    Ok(candidates)
}

#[cfg(not(windows))]
fn collect_weixin_key_candidates() -> Result<Vec<([u8; 32], Option<[u8; 16]>)>, String> {
    Err("微信密钥抓取仅支持 Windows".to_string())
}

fn find_wechat_db_files(db_dir: &Path) -> Vec<PathBuf> {
    // 收集账号目录下 contact.db / session.db / message_*.db
    let mut account_dirs: Vec<PathBuf> = Vec::new();
    if db_dir.join("db_storage").is_dir() {
        account_dirs.push(db_dir.to_path_buf());
    } else if let Ok(rd) = fs::read_dir(db_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join("db_storage").is_dir() {
                account_dirs.push(p);
            }
        }
    }

    let mut out = Vec::new();
    for acc in account_dirs {
        let storage = acc.join("db_storage");
        let mut stack = vec![storage];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.is_file() {
                    let fname = p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if fname == "contact.db"
                        || fname == "session.db"
                        || (fname.starts_with("message_") && fname.ends_with(".db") && !fname.contains("fts"))
                    {
                        out.push(p);
                    }
                }
            }
        }
    }
    out
}

fn read_page1(path: &Path) -> Option<[u8; PAGE_SZ]> {
    let mut fh = fs::File::open(path).ok()?;
    let mut buf = [0u8; PAGE_SZ];
    fh.read_exact(&mut buf).ok()?;
    Some(buf)
}

fn resolve_wechat_keys(db_files: &[PathBuf]) -> Result<HashMap<PathBuf, VerifiedKey>, String> {
    let cache = WX_KEY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut resolved: HashMap<PathBuf, VerifiedKey> = HashMap::new();
    let mut missing: Vec<(PathBuf, [u8; PAGE_SZ])> = Vec::new();

    if let Ok(guard) = cache.lock() {
        for p in db_files {
            let Some(p1) = read_page1(p) else { continue };
            let key_str = p.to_string_lossy().to_string();
            if let Some(vk) = guard.get(&key_str) {
                if verify_enc_key(&vk.key, &p1, None) {
                    resolved.insert(p.clone(), vk.clone());
                    continue;
                }
            }
            missing.push((p.clone(), p1));
        }
    }

    if !missing.is_empty() {
        let cands = collect_weixin_key_candidates()?;
        let mut newly_found: Vec<(String, VerifiedKey)> = Vec::new();
        for (p, p1) in missing {
            for &(cand, explicit_salt) in &cands {
                if verify_enc_key(&cand, &p1, explicit_salt.as_ref()) {
                    let vk = VerifiedKey {
                        key: cand,
                        keep_plaintext_header: explicit_salt.is_some(),
                    };
                    newly_found.push((p.to_string_lossy().to_string(), vk.clone()));
                    resolved.insert(p, vk);
                    break;
                }
            }
        }
        if let Ok(mut guard) = cache.lock() {
            for (k, v) in newly_found {
                guard.insert(k, v);
            }
        }
    }

    if resolved.is_empty() {
        return Err("未能从 Weixin.exe 内存匹配到微信数据库密钥（请确认微信已登录）".to_string());
    }
    Ok(resolved)
}

fn decode_wx_blob(raw: Option<&[u8]>) -> String {
    let Some(bytes) = raw else {
        return String::new();
    };
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.len() >= 4 && bytes[..4] == ZSTD_MAGIC {
        if let Ok(decomp) = zstd::bulk::decompress(bytes, 512 * 1024) {
            return String::from_utf8_lossy(&decomp).to_string();
        }
    }
    String::from_utf8_lossy(bytes).to_string()
}

fn extract_xml_tag(xml: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    if let Some(s) = xml.find(&open) {
        let rest = &xml[s + open.len()..];
        if let Some(e) = rest.find(&close) {
            return rest[..e]
                .replace("<![CDATA[", "")
                .replace("]]>", "")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .trim()
                .to_string();
        }
    }
    String::new()
}

fn parse_wx_content(local_type: i64, content: &str, sender_prefix: &str) -> (String, i64, &'static str) {
    let t = (local_type & 0xFFFF_FFFF) as i64;
    let mut text = content.replace('\0', "").replace("\r\n", "\n");
    if !sender_prefix.is_empty() {
        let pref = format!("{sender_prefix}:\n");
        if let Some(stripped) = text.strip_prefix(&pref) {
            text = stripped.to_string();
        }
    }
    let trimmed = text.trim();
    match t {
        1 => {
            if trimmed.starts_with("<?xml") || trimmed.starts_with("<msg") || trimmed.starts_with("<appmsg") {
                let title = extract_xml_tag(trimmed, "title");
                if !title.is_empty() {
                    return (title, 1, "文本");
                }
            }
            (trimmed.to_string(), 1, "文本")
        }
        49 => {
            let app_type = extract_xml_tag(trimmed, "type");
            let title = extract_xml_tag(trimmed, "title");
            let des = extract_xml_tag(trimmed, "des");
            let body = match app_type.as_str() {
                "57" => {
                    if !title.is_empty() {
                        format!("「引用」{title}")
                    } else {
                        "[引用消息]".to_string()
                    }
                }
                "6" => {
                    if !title.is_empty() {
                        format!("[文件] {title}")
                    } else {
                        "[文件]".to_string()
                    }
                }
                "51" | "63" => format!("[视频号] {title}"),
                "33" | "36" => format!("[小程序] {title}"),
                "19" => format!("[聊天记录] {title}"),
                _ => {
                    if !title.is_empty() && !des.is_empty() && title != des {
                        format!("{title} · {des}")
                    } else if !title.is_empty() {
                        title
                    } else if !des.is_empty() {
                        des
                    } else {
                        "[卡片消息]".to_string()
                    }
                }
            };
            (body, 49, "链接/文件")
        }
        3 => ("[图片]".to_string(), 3, "图片"),
        34 => ("[语音]".to_string(), 34, "语音"),
        43 | 62 => ("[视频]".to_string(), t, "视频"),
        47 => ("[表情]".to_string(), 47, "表情"),
        48 => ("[位置]".to_string(), 48, "位置"),
        42 => ("[名片]".to_string(), 42, "名片"),
        50 => ("[通话]".to_string(), 50, "通话"),
        10000 | 10002 => {
            let c = extract_xml_tag(trimmed, "content");
            if !c.is_empty() {
                (c, t, "系统消息")
            } else {
                (trimmed.to_string(), t, "系统消息")
            }
        }
        _ => (trimmed.to_string(), t, "消息"),
    }
}

pub fn sync_wechat_to_store(
    store: &mut ArchiveStore,
    db_dir: &Path,
    since_ts: i64,
) -> Result<WeChatSyncStats, String> {
    let started = Instant::now();
    if !db_dir.is_dir() {
        return Err(format!("微信数据目录不存在：{}", db_dir.display()));
    }

    let db_files = find_wechat_db_files(db_dir);
    if db_files.is_empty() {
        return Err(format!("目录里没有找到微信数据库：{}", db_dir.display()));
    }

    let keys = resolve_wechat_keys(&db_files)?;
    let tmp_dir = std::env::temp_dir().join(format!(
        "heming-wx-{}-{}",
        std::process::id(),
        started.elapsed().as_nanos()
    ));
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建微信临时目录失败：{e}"))?;

    let result = (|| -> Result<WeChatSyncStats, String> {
        // 并行解密所有需要的微信 DB（contact.db / session.db / message_*.db）
        let mut decrypted_dbs: Vec<(String, PathBuf)> = Vec::new();
        for (idx, src) in db_files.iter().enumerate() {
            let Some(vk) = keys.get(src) else { continue };
            let fname = src
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("db")
                .to_ascii_lowercase();
            let dst = tmp_dir.join(format!("{idx}_{fname}"));
            let wal = PathBuf::from(format!("{}-wal", src.display()));
            let wal_str = wal.to_string_lossy().to_string();
            if decrypt_sqlite_file(
                &src.to_string_lossy(),
                &dst.to_string_lossy(),
                if wal.is_file() { Some(wal_str.as_str()) } else { None },
                &hex::encode(vk.key),
                0,
                PAGE_SZ,
                RESERVE_SZ,
                vk.keep_plaintext_header,
            )
            .is_ok()
            {
                decrypted_dbs.push((fname, dst));
            }
        }

        let mut names: HashMap<String, String> = HashMap::new();
        let mut last_times: HashMap<String, i64> = HashMap::new();
        let mut md5_to_user: HashMap<String, String> = HashMap::new();

        let register_user = |u: &str,
                             disp: &str,
                             lts: i64,
                             names: &mut HashMap<String, String>,
                             last_times: &mut HashMap<String, i64>,
                             md5_to_user: &mut HashMap<String, String>| {
            if u.is_empty() || u.bytes().any(|b| b.is_ascii_whitespace() || b == 0) {
                return;
            }
            let h = format!("{:x}", md5::compute(u.as_bytes()));
            md5_to_user.entry(h).or_insert_with(|| u.to_string());
            if !disp.trim().is_empty() {
                names
                    .entry(u.to_string())
                    .or_insert_with(|| disp.trim().to_string());
            }
            if lts > 0 {
                let norm = if lts > 10_000_000_000 { lts / 1000 } else { lts };
                let e = last_times.entry(u.to_string()).or_insert(0);
                if norm > *e {
                    *e = norm;
                }
            }
        };

        for (fname, path) in &decrypted_dbs {
            if fname != "contact.db" && fname != "session.db" {
                continue;
            }
            let Ok(con) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
                continue;
            };
            if fname == "contact.db" {
                if let Ok(mut st) = con.prepare("SELECT username, nick_name, remark FROM contact") {
                    if let Ok(rows) = st.query_map([], |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                            r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                            r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                        ))
                    }) {
                        for (u, nick, remark) in rows.flatten() {
                            let disp = if !remark.trim().is_empty() { &remark } else { &nick };
                            register_user(&u, disp, 0, &mut names, &mut last_times, &mut md5_to_user);
                        }
                    }
                }
            } else if fname == "session.db" {
                if let Ok(mut st) =
                    con.prepare("SELECT username, last_timestamp FROM SessionTable WHERE is_hidden=0")
                {
                    if let Ok(rows) = st.query_map([], |r| {
                        Ok((
                            r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                            r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                        ))
                    }) {
                        for (u, lts) in rows.flatten() {
                            register_user(&u, "", lts, &mut names, &mut last_times, &mut md5_to_user);
                        }
                    }
                }
            }
        }

        let query_since = if since_ts > 0 {
            (since_ts - LOOKBACK_SECONDS).max(0)
        } else {
            0
        };

        let mut bundles: HashMap<String, (ConvInput, Vec<MsgInput>)> = HashMap::new();
        let mut skipped = 0usize;

        for (fname, path) in &decrypted_dbs {
            if !fname.starts_with("message_") {
                continue;
            }
            let Ok(con) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
                continue;
            };

            let mut sender_map: HashMap<i64, String> = HashMap::new();
            if let Ok(mut st) = con.prepare("SELECT rowid, user_name FROM Name2Id") {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (rid, uname) in rows.flatten() {
                        sender_map.insert(rid, uname);
                    }
                }
            }

            let tables: Vec<String> = con
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'")
                .ok()
                .and_then(|mut st| {
                    st.query_map([], |r| r.get::<_, String>(0))
                        .ok()
                        .map(|it| it.filter_map(Result::ok).collect())
                })
                .unwrap_or_default();

            for table in tables {
                let suffix = table[4..].to_ascii_lowercase();
                if suffix.len() != 32 {
                    continue;
                }
                let Some(username) = md5_to_user.get(&suffix) else {
                    continue;
                };
                if since_ts > 0 {
                    if let Some(&lts) = last_times.get(username) {
                        if lts > 0 && lts < since_ts {
                            skipped += 1;
                            continue;
                        }
                    }
                }

                let is_group = username.ends_with("@chatroom");
                let conv_name = names
                    .get(username)
                    .cloned()
                    .unwrap_or_else(|| username.clone());

                let sql = format!(
                    "SELECT local_id, local_type, real_sender_id, create_time, message_content, compress_content FROM \"{table}\" WHERE create_time > ?1 ORDER BY create_time ASC"
                );
                let Ok(mut st) = con.prepare(&sql) else {
                    continue;
                };
                let Ok(mut rows) = st.query(params![query_since]) else {
                    continue;
                };

                while let Ok(Some(r)) = rows.next() {
                    let raw_ts = r.get::<_, i64>(3).unwrap_or(0);
                    let ts = if raw_ts > 10_000_000_000 {
                        raw_ts / 1000
                    } else {
                        raw_ts
                    };
                    if ts <= 0 || (since_ts > 0 && ts < since_ts) {
                        continue;
                    }
                    let local_id = r.get::<_, i64>(0).unwrap_or(0);
                    let local_type = r.get::<_, i64>(1).unwrap_or(1);
                    let sender_rid = r.get::<_, i64>(2).unwrap_or(0);
                    let sender_id = sender_map
                        .get(&sender_rid)
                        .cloned()
                        .unwrap_or_default();
                    let sender_name = if !sender_id.is_empty() {
                        names
                            .get(&sender_id)
                            .cloned()
                            .unwrap_or_else(|| sender_id.clone())
                    } else if is_group {
                        "未知成员".to_string()
                    } else {
                        conv_name.clone()
                    };

                    let c1: Option<Vec<u8>> = match r.get_ref(4) {
                        Ok(rusqlite::types::ValueRef::Blob(b)) => Some(b.to_vec()),
                        Ok(rusqlite::types::ValueRef::Text(t)) => Some(t.to_vec()),
                        _ => None,
                    };
                    let mut raw_text = decode_wx_blob(c1.as_deref());
                    if raw_text.is_empty() {
                        let c2: Option<Vec<u8>> = match r.get_ref(5) {
                            Ok(rusqlite::types::ValueRef::Blob(b)) => Some(b.to_vec()),
                            Ok(rusqlite::types::ValueRef::Text(t)) => Some(t.to_vec()),
                            _ => None,
                        };
                        raw_text = decode_wx_blob(c2.as_deref());
                    }

                    let (content, type_code, type_label) = parse_wx_content(
                        local_type,
                        &raw_text,
                        if is_group { &sender_id } else { "" },
                    );
                    if content.is_empty()
                        || type_code == 43
                        || type_code == 47
                        || type_code == 62
                        || type_label == "视频"
                        || type_label == "表情"
                        || content.starts_with("[视频号]")
                    {
                        continue;
                    }

                    let entry = bundles.entry(username.clone()).or_insert_with(|| {
                        (
                            ConvInput {
                                source: "wechat".to_string(),
                                account: String::new(),
                                external_id: username.clone(),
                                name: conv_name.clone(),
                                kind: if is_group { "group" } else { "private" }.to_string(),
                                last_ts: ts,
                            },
                            Vec::new(),
                        )
                    });
                    if ts > entry.0.last_ts {
                        entry.0.last_ts = ts;
                    }
                    entry.1.push(MsgInput {
                        external_id: format!("{fname}:{local_id}"),
                        ts,
                        sender_id,
                        sender_name,
                        is_self: None,
                        type_code: Some(type_code),
                        type_label: type_label.to_string(),
                        content,
                    });
                }
            }
        }

        let mut total_added = 0usize;
        let conv_count = bundles.len();
        for (_u, (conv, msgs)) in bundles {
            let cid = store.upsert_conversation(&conv)?;
            let (added, _) = store.add_messages_bulk(cid, &msgs)?;
            total_added += added;
        }
        let elapsed_sec = started.elapsed().as_secs_f64();
        store.record_source("wechat", "ok", &format!("{conv_count} 会话 / +{total_added}"));
        Ok(WeChatSyncStats {
            conversations: conv_count,
            added: total_added,
            skipped,
            elapsed_sec,
        })
    })();

    let _ = fs::remove_dir_all(&tmp_dir);
    result
}
