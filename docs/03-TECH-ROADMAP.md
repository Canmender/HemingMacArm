# macOS ARM64 研发路线图与风险控制

> 对齐基准：`D:\Heming`（`d.420.4.219.15`）

---

## 1. 分阶段实施路线图

### Stage 0：环境与跨平台解耦准备（前提）
- **目标**：搭建 Apple Silicon 构建与实机验证环境（本地 Mac 或 GitHub Actions `macos-14` / `macos-15` arm64 runner），完成基准仓主进程的 `platform/` 抽象。
- **交付物**：
  - macOS 权限清单（`Info.plist` 用途文案、`entitlements.mac.plist`）。
  - 基准仓主进程按 OS 隔离的模块清单（数据根、Shell、托盘、标题栏、灵动岛、更新）。

### Stage 1：MVP 跑通（核心桌面功能闭环）
- **目标**：在 Apple Silicon 真机上完成登录、2.0 画桌全交互、智能体完整工具调用与手机中继接单。
- **关键任务**：
  1. 适配 `data-root.js` 至 `~/Library/Application Support/Heming`。
  2. 适配 `title-bar.js`、`main.js`（红绿灯、标准 Menu、MenuBar Tray、Dock `activate`）。
  3. 适配 `shell-run.js`（`/bin/zsh` + login PATH 注入 + POSIX 进程组清理）与 `mcp-stdio.js`。
  4. 适配前端 `Cmd` 快捷键与触控板双指缩放/平移。
  5. 打通 `pnpm dist:mac:arm64` 生成 `.dmg`（ad-hoc 签名）并通过实机冒烟测试。
- **验收标准**：
  - 可在纯净 Apple Silicon Mac 上安装、启动、登录、创建个人/团队卡片并连线。
  - `Cmd+C/V/G/K` 全部生效；关闭窗口后后台常驻，点 Dock 或 MenuBar 图标秒开。
  - 智能体可调用本地文件编辑、zsh 命令与 stdio MCP；手机发消息时 Mac 可自动接单并流式回传。

### Stage 2：V1 精工与正式公证发布
- **目标**：达到可面向外部用户公开下载的正式商业级质量。
- **关键任务**：
  1. 灵动岛刘海屏适配 + 全屏 Space 置顶 + 拖拽存卡精修。
  2. 编译集成 `heming-native` (`aarch64-apple-darwin`)，接入 Apple Vision OCR 替代 WinRT OCR。
  3. 补齐 `screen-capture.js` 屏幕录制权限检测与系统设置跳转引导。
  4. 接入 Apple Developer ID 证书签名 + Hardened Runtime + Apple Notarization 公证。
  5. 接入 `latest-mac.yml` 自动更新并完成跨版本覆盖升级实测（验证 Keychain 数据不丢失）。
- **验收标准**：
  - 从官网下载 `.dmg` 双击拖入 `/Applications` 直接打开，**零 Gatekeeper 拦截弹窗**。
  - 覆盖升级后已保存的模型 API Key 与 E2E 身份自动解密，**零 Keychain 重复授权弹窗**。
  - 全屏运行浏览器/IDE 时，顶部灵动岛仍可悬浮响应并支持拖字存卡。

### Stage 3：V2 全平台深度协同
- **目标**：与 Win / Android / iOS 实现个人画板加密云同步、扫码 E2E 设备配对与 Wiki/Vault 跨端速记同步。

---

## 2. 风险清单与缓解策略

| 风险 | 触发原因 | 严重度 | 缓解策略 |
| --- | --- | --- | --- |
| **无 Apple 开发者证书导致用户打不开应用** | Apple Silicon 强制代码签名，未公证包会被 Gatekeeper 报“已损坏” | 高 | 内测期用 `after-mac-pack.js` 执行 `xattr -cr` + ad-hoc 签名并提供首次右键打开/终端清除 quarantine 指南；公开发布前必须申请 Apple Developer Program 完成公证 |
| **ad-hoc 升级导致 Keychain 密钥丢失/反复弹窗** | 每次重新构建二进制签名哈希变化 | 高 | 正式发布前锁定 Developer ID 证书；内测版文档明确提示并提供配置导出备份 |
| **GUI 启动找不到 node/git/python/uv** | macOS GUI 进程不加载 `.zshrc` PATH | 高 | 启动阶段注入 `/bin/zsh -ilc` 解析出的用户 PATH，并在“系统能力检测”页展示环境诊断结果 |
| **App Nap 导致后台中继断联** | macOS 自动挂起不可见窗口的渲染进程 | 中 | 在智能体运行中或开启“移动端中继宿主”时启用 `powerSaveBlocker`，并配置 WS 心跳保活 |
| **跨平台打包机依赖** | Windows 无法对 macOS `.app` 执行 `codesign` 与公证 | 中 | 构建与公证必须在 Apple Silicon macOS 环境（本地 Mac 或 CI `macos-arm64` runner）执行 |
| **Rust `heming-native` 依赖 Win32 编译失败** | `Cargo.toml` 或源码中残留未条件编译的 Windows API | 中 | 严格以 `#[cfg(target_os = "windows")]` / `#[cfg(target_os = "macos")]` 隔离平台模块，CI 并行跑双端 `cargo check` |
