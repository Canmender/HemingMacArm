use std::collections::HashMap;

#[cfg(windows)]
mod imp {
    use rayon::prelude::*;
    use std::collections::HashMap;
    use std::path::Path;
    use std::sync::Once;
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::{FileAccessMode, StorageFile};
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    static WINRT_INIT: Once = Once::new();

    fn ensure_winrt_mta() {
        WINRT_INIT.call_once(|| unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        });
    }

    fn create_engine() -> Option<OcrEngine> {
        if let Ok(lang) = Language::CreateLanguage(&HSTRING::from("zh-Hans-CN")) {
            if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                return Some(engine);
            }
        }
        OcrEngine::TryCreateFromUserProfileLanguages().ok()
    }

    fn recognize_one(engine: &OcrEngine, path: &str, max_chars: usize) -> Option<String> {
        let p = Path::new(path);
        if !p.is_file() {
            return None;
        }
        let hpath = HSTRING::from(path);
        let file = StorageFile::GetFileFromPathAsync(&hpath).ok()?.get().ok()?;
        let stream = file.OpenAsync(FileAccessMode::Read).ok()?.get().ok()?;
        let decoder = BitmapDecoder::CreateAsync(&stream).ok()?.get().ok()?;
        let bitmap = decoder.GetSoftwareBitmapAsync().ok()?.get().ok()?;
        let result = engine.RecognizeAsync(&bitmap).ok()?.get().ok()?;
        let raw = result.Text().ok()?.to_string();
        let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if cleaned.is_empty() {
            return None;
        }
        let out: String = cleaned.chars().take(max_chars).collect();
        Some(out)
    }

    pub fn ocr_batch(paths: &[String], max_chars: usize) -> HashMap<String, String> {
        if paths.is_empty() {
            return HashMap::new();
        }
        ensure_winrt_mta();
        let cap = max_chars.max(64);
        // 限制并发线程数（最多 4 线程），每线程复用同一个 OcrEngine 实例
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(4);
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build();
        let pairs: Vec<(String, String)> = match pool {
            Ok(tp) => tp.install(|| {
                paths
                    .par_iter()
                    .map_init(create_engine, |engine, p| {
                        let eng = engine.as_ref()?;
                        recognize_one(eng, p, cap).map(|txt| (p.clone(), txt))
                    })
                    .flatten()
                    .collect()
            }),
            Err(_) => {
                let Some(eng) = create_engine() else {
                    return HashMap::new();
                };
                paths
                    .iter()
                    .filter_map(|p| recognize_one(&eng, p, cap).map(|txt| (p.clone(), txt)))
                    .collect()
            }
        };
        pairs.into_iter().collect()
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use base64::Engine;
    use std::fs;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::OnceLock;

    const VISION_CLI_BYTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/heming-vision-ocr"));
    static CLI_PATH: OnceLock<Option<PathBuf>> = OnceLock::new();

    /// 把内嵌的 Swift CLI 释放到临时目录（按内容哈希命名，多版本互不覆盖）。
    fn cli_path() -> Option<&'static PathBuf> {
        CLI_PATH.get_or_init(|| {
            if VISION_CLI_BYTES.is_empty() {
                return None;
            }
            let dir = std::env::temp_dir().join("heming-vision-ocr");
            let path = dir.join(format!("{:x}", md5::compute(VISION_CLI_BYTES)));
            if !path.is_file() {
                if fs::create_dir_all(&dir).is_err() || fs::write(&path, VISION_CLI_BYTES).is_err() {
                    return None;
                }
                // temp 目录可能有 noexec 策略；chmod 失败仍尝试执行，由调用方降级为空结果。
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o700));
            }
            Some(path)
        })
        .as_ref()
    }

    pub fn ocr_batch(paths: &[String], max_chars: usize) -> HashMap<String, String> {
        if paths.is_empty() {
            return HashMap::new();
        }
        let Some(cli) = cli_path() else {
            return HashMap::new();
        };
        let mut child = match Command::new(cli)
            .arg(max_chars.max(64).to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return HashMap::new(),
        };
        {
            let Some(mut stdin) = child.stdin.take() else {
                return HashMap::new();
            };
            for path in paths {
                if writeln!(stdin, "{path}").is_err() {
                    return HashMap::new();
                }
            }
        }
        let output = match child.wait_with_output() {
            Ok(output) => output,
            Err(_) => return HashMap::new(),
        };
        if !output.status.success() {
            return HashMap::new();
        }
        let mut results = HashMap::new();
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let mut fields = line.splitn(2, '\t');
            let (Some(path_b64), Some(text_b64)) = (fields.next(), fields.next()) else {
                continue;
            };
            let decoded_path = base64::engine::general_purpose::STANDARD.decode(path_b64);
            let decoded_text = base64::engine::general_purpose::STANDARD.decode(text_b64);
            let (Ok(path_bytes), Ok(text_bytes)) = (decoded_path, decoded_text) else {
                continue;
            };
            if let (Ok(path), Ok(text)) = (String::from_utf8(path_bytes), String::from_utf8(text_bytes)) {
                results.insert(path, text);
            }
        }
        results
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use std::collections::HashMap;

    pub fn ocr_batch(_paths: &[String], _max_chars: usize) -> HashMap<String, String> {
        HashMap::new()
    }
}
pub fn ocr_batch(paths: &[String], max_chars: usize) -> HashMap<String, String> {
    imp::ocr_batch(paths, max_chars)
}

