use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

/// 在 macOS 构建机上把 Swift Vision CLI 编译进 OUT_DIR，Rust 侧再 include_bytes! 内嵌。
/// Windows / Linux 只做类型检查：写占位文件让 cfg(macos) 分支也能解析，不调用 swiftc。
fn main() {
    println!("cargo:rerun-if-changed=macos/VisionOCR.swift");
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("缺少 OUT_DIR"));
    let output = out_dir.join("heming-vision-ocr");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target = env::var("TARGET").unwrap_or_default();

    if target_os == "macos" && cfg!(target_os = "macos") {
        let mut cmd = Command::new("swiftc");
        cmd.arg("-O").arg("-o").arg(&output).arg("macos/VisionOCR.swift");
        // Apple Silicon 目标显式固定最低系统版本，避免生成 Intel/旧系统不兼容的产物。
        if target.starts_with("aarch64-apple-") {
            cmd.arg("-target").arg("arm64-apple-macos14.0");
        }
        let status = cmd.status().expect("macOS 构建需要 swiftc（请安装 Xcode Command Line Tools）");
        assert!(status.success(), "Swift Vision OCR CLI 编译失败");
    } else {
        fs::write(&output, b"").expect("写入 Vision OCR 占位文件失败");
    }
}
