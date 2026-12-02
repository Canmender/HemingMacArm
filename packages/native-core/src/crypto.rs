use aes::cipher::{block_padding::NoPadding, BlockDecryptMut, KeyIvInit};
use aes::Aes256;
use cbc::Decryptor;
use rayon::prelude::*;
use std::fs;
use std::path::Path;

type Aes256CbcDec = Decryptor<Aes256>;

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const WAL_MAGIC_BE: u32 = 0x377F_0682;
const WAL_MAGIC_LE: u32 = 0x377F_0683;
const WAL_HEADER: usize = 32;
const FRAME_HEADER: usize = 24;

#[inline]
fn decrypt_page_into(
    src_page: &[u8],
    dst_page: &mut [u8],
    pageno: u32,
    key: &[u8; 32],
    reserve: usize,
    keep_plaintext_header: bool,
) -> Result<(), String> {
    let page_size = src_page.len();
    if reserve < 16 || reserve >= page_size {
        return Err(format!("非法 reserve 大小：{reserve}"));
    }
    let end = page_size - reserve;
    let iv = &src_page[end..end + 16];

    if pageno == 1 {
        if end < 16 || (end - 16) % 16 != 0 {
            return Err("页 1 加密段长度不是 16 的倍数".to_string());
        }
        if keep_plaintext_header {
            dst_page[..16].copy_from_slice(&src_page[..16]);
        } else {
            dst_page[..16].copy_from_slice(SQLITE_MAGIC);
        }
        dst_page[16..end].copy_from_slice(&src_page[16..end]);
        let dec = Aes256CbcDec::new_from_slices(key, iv)
            .map_err(|e| format!("初始化 AES-CBC 失败：{e}"))?;
        dec.decrypt_padded_mut::<NoPadding>(&mut dst_page[16..end])
            .map_err(|e| format!("解密页 1 失败：{e}"))?;
    } else {
        if end % 16 != 0 {
            return Err("加密段长度不是 16 的倍数".to_string());
        }
        dst_page[..end].copy_from_slice(&src_page[..end]);
        let dec = Aes256CbcDec::new_from_slices(key, iv)
            .map_err(|e| format!("初始化 AES-CBC 失败：{e}"))?;
        dec.decrypt_padded_mut::<NoPadding>(&mut dst_page[..end])
            .map_err(|e| format!("解密页 {pageno} 失败：{e}"))?;
    }
    dst_page[end..].fill(0);
    Ok(())
}

fn read_be_u32(slice: &[u8]) -> u32 {
    u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]])
}

fn read_be_u16(slice: &[u8]) -> u16 {
    u16::from_be_bytes([slice[0], slice[1]])
}

pub fn apply_wal_inplace(
    db: &mut Vec<u8>,
    wal: &[u8],
    key: &[u8; 32],
    reserve: usize,
    page_size: usize,
    keep_plaintext_header: bool,
) {
    if wal.len() < WAL_HEADER + FRAME_HEADER + page_size {
        return;
    }
    let magic = read_be_u32(&wal[0..4]);
    if magic != WAL_MAGIC_BE && magic != WAL_MAGIC_LE {
        return;
    }
    if read_be_u32(&wal[8..12]) as usize != page_size {
        return;
    }
    let salt = &wal[16..24];
    let mut frames: Vec<(u32, u32, &[u8])> = Vec::new();
    let mut off = WAL_HEADER;
    while off + FRAME_HEADER + page_size <= wal.len() {
        let pageno = read_be_u32(&wal[off..off + 4]);
        let commit = read_be_u32(&wal[off + 4..off + 8]);
        if &wal[off + 8..off + 16] != salt || pageno == 0 {
            break;
        }
        frames.push((pageno, commit, &wal[off + FRAME_HEADER..off + FRAME_HEADER + page_size]));
        off += FRAME_HEADER + page_size;
    }
    let Some(last) = frames.iter().rposition(|(_, commit, _)| *commit != 0) else {
        return;
    };

    let active = &frames[..=last];
    // 并行解密所有 WAL 帧，再按顺序覆盖到目标明文库
    let decrypted: Vec<Result<(u32, Vec<u8>), String>> = active
        .par_iter()
        .map(|(pageno, _commit, data)| {
            let mut page = vec![0u8; page_size];
            decrypt_page_into(data, &mut page, *pageno, key, reserve, keep_plaintext_header)?;
            Ok((*pageno, page))
        })
        .collect();

    // 校验页 1 的 page_size 字段，避免损坏的 WAL 污染主库
    for item in &decrypted {
        let Ok((pageno, page)) = item else {
            return;
        };
        if *pageno == 1 && read_be_u16(&page[16..18]) as usize != page_size {
            return;
        }
    }

    for item in decrypted {
        if let Ok((pageno, page)) = item {
            let start = (pageno as usize - 1) * page_size;
            if start + page_size > db.len() {
                db.resize(start + page_size, 0);
            }
            db[start..start + page_size].copy_from_slice(&page);
        }
    }

    let limit = (active[last].1 as usize) * page_size;
    if limit < db.len() {
        db.truncate(limit);
    }
}

pub fn decrypt_sqlite_file(
    src: &str,
    dst: &str,
    wal_path: Option<&str>,
    key_hex: &str,
    header_offset: usize,
    page_size: usize,
    reserve: usize,
    keep_plaintext_header: bool,
) -> Result<usize, String> {
    let key_vec = hex::decode(key_hex.trim()).map_err(|e| format!("密钥 hex 非法：{e}"))?;
    if key_vec.len() != 32 {
        return Err(format!("AES-256 密钥长度必须为 32 字节，实际 {}", key_vec.len()));
    }
    let key: [u8; 32] = key_vec
        .try_into()
        .map_err(|_| "密钥转换失败".to_string())?;

    let raw = fs::read(src).map_err(|e| format!("读取加密库失败：{e}"))?;
    if raw.len() < header_offset + page_size {
        return Err("加密库文件过小".to_string());
    }
    let body = &raw[header_offset..];
    let pages = body.len() / page_size;
    let mut plain = vec![0u8; pages * page_size];

    // 所有 SQLCipher 页使用 rayon 多核并行 AES-256-CBC 解密
    plain
        .par_chunks_exact_mut(page_size)
        .enumerate()
        .try_for_each(|(idx, dst_page)| {
            let src_page = &body[idx * page_size..(idx + 1) * page_size];
            decrypt_page_into(
                src_page,
                dst_page,
                (idx + 1) as u32,
                &key,
                reserve,
                keep_plaintext_header,
            )
        })?;

    if let Some(wp) = wal_path {
        if !wp.is_empty() && Path::new(wp).is_file() {
            if let Ok(wal_bytes) = fs::read(wp) {
                apply_wal_inplace(
                    &mut plain,
                    &wal_bytes,
                    &key,
                    reserve,
                    page_size,
                    keep_plaintext_header,
                );
            }
        }
    }

    fs::write(dst, &plain).map_err(|e| format!("写出明文库失败：{e}"))?;
    Ok(pages)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::BlockEncryptMut;
    use cbc::Encryptor;

    type Aes256CbcEnc = Encryptor<Aes256>;

    #[test]
    fn roundtrip_two_pages_with_header_offset() {
        let key = [0x42u8; 32];
        let iv1 = [0x11u8; 16];
        let iv2 = [0x22u8; 16];
        let page_size = 4096usize;
        let reserve = 48usize;
        let end = page_size - reserve;

        let mut p1_plain = vec![0xAAu8; end - 16];
        p1_plain[0] = 0x10; // page_size high byte (4096 = 0x1000)
        p1_plain[1] = 0x00;
        let mut p1_enc = p1_plain.clone();
        Aes256CbcEnc::new_from_slices(&key, &iv1)
            .unwrap()
            .encrypt_padded_mut::<NoPadding>(&mut p1_enc, p1_plain.len())
            .unwrap();

        let p2_plain = vec![0x55u8; end];
        let mut p2_enc = p2_plain.clone();
        Aes256CbcEnc::new_from_slices(&key, &iv2)
            .unwrap()
            .encrypt_padded_mut::<NoPadding>(&mut p2_enc, p2_plain.len())
            .unwrap();

        let mut blob = vec![0u8; 1024 + page_size * 2];
        // page 1
        blob[1024 + 16..1024 + end].copy_from_slice(&p1_enc);
        blob[1024 + end..1024 + end + 16].copy_from_slice(&iv1);
        // page 2
        blob[1024 + page_size..1024 + page_size + end].copy_from_slice(&p2_enc);
        blob[1024 + page_size + end..1024 + page_size + end + 16].copy_from_slice(&iv2);

        let dir = std::env::temp_dir().join("heming_native_crypto_test");
        let _ = fs::create_dir_all(&dir);
        let src = dir.join("enc.db");
        let dst = dir.join("plain.db");
        fs::write(&src, &blob).unwrap();

        let pages = decrypt_sqlite_file(
            src.to_str().unwrap(),
            dst.to_str().unwrap(),
            None,
            &hex::encode(key),
            1024,
            page_size,
            reserve,
            false,
        )
        .unwrap();
        assert_eq!(pages, 2);

        let out = fs::read(&dst).unwrap();
        assert_eq!(&out[0..16], SQLITE_MAGIC);
        assert_eq!(&out[16..end], &p1_plain[..]);
        assert_eq!(&out[page_size..page_size + end], &p2_plain[..]);

        let _ = fs::remove_dir_all(&dir);
    }
}
