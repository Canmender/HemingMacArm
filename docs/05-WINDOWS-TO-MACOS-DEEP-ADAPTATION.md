# Windows → macOS ARM64 深度适配蓝图（路径、系统与生态重构）

> 对齐基准：`D:\Heming`（`d.420.4.219.15`）
> 背景：基准仓长期以 Windows 为主发布平台，源码中存在多处与 Windows 路径规范、命令行生态、Win32/WinRT API 及本机聊天软件采集深度耦合的模块。本文基于对 `D:\Heming` 的源码级静态盘点，逐模块定义 macOS ARM64 的深度适配方案（纯规划，不含代码实现）。

---

## 1. Windows 耦合点全景盘点与 macOS 适配总表

| 耦合域 | 基准仓真实模块 | Windows 基准依赖 | macOS 深度适配方案 | 风险等级 |
| --- | --- | --- | --- | --- |
| **1. 数据根与只读 App Bundle** | `desktop/data-root.js` | 打包版默认写 `<安装目录>/data`（`path.dirname(process.execPath)/data`） | 强制改用 `~/Library/Application Support/Heming`（缓存进 `Caches`，日志进 `Logs`），**严禁写入 `.app` 内部** | 致命（不改必崩/破签） |
| **2. 路径守卫与系统软链** | `desktop/path-guard.js`, `file-fs.js`, `vault-fs.js` | 盘符 `C:\`、反斜杠、大小写不敏感；`assertNoSymlinkAncestor` 严格拦截软链祖先 | 适配 POSIX `/` 根路径与 APFS 大小写策略；对 macOS 系统自带软链（`/tmp → /private/tmp`、`/var → /private/var`、`/etc → /private/etc`）做 `realpath` 规范化白名单，防止误杀合法工作区 | 致命（隐性误杀坑） |
| **3. 命令执行与进程树清理** | `desktop/shell-run.js`, `child-kill.js` | `cmd.exe /d /s /c`、GBK/936 编码兜底、`taskkill /T /F` 杀进程树 | 改用 `/bin/zsh -c`（或 `/bin/sh -c`）+ 启动期注入 login shell `PATH`；输出统一 UTF-8；子进程启用 `detached: true`，清理时用 `process.kill(-pid, 'SIGTERM/SIGKILL')` 杀 POSIX 进程组 | 高（核心能力） |
| **4. 运行时与 stdio MCP** | `desktop/mcp-stdio.js`, `local-runtime.js`, `bundled-runtime.js` | `.exe` / `.cmd` 后缀（`npx.cmd`、`python.exe`、`uv.exe`）与 Windows 环境变量 | 去除 `.exe/.cmd` 假设，优先探测 `/opt/homebrew/bin`、`~/.local/bin` 与用户 login PATH；对内嵌二进制校验 `chmod +x` 与清除 `com.apple.quarantine` | 高（MCP 必用） |
| **5. 原生引擎与 OCR (`heming-native`)** | `packages/native-core/src/{ocr,detect,qqnt,wechat}.rs`, `desktop/native-bridge.js` | `windows` crate（WinRT `Media.Ocr`、Win32 `ToolHelp`/`Memory` 进程内存探测） | Rust 条件编译 `#[cfg(target_os = "macos")]` 彻底剥离 `windows` crate；保留 `office.rs`（Office 流式解析）与 `store.rs`（SQLite）；OCR 切换 **Apple Vision Framework (`VNRecognizeTextRequest`)** | 高（编译与能力） |
| **6. InfoHub 本地生态采集** | `packages/infohub/infohub/sources/{wechat,qqnt,qq_qce}.py` | 读 Windows `Documents/WeChat Files`、`Tencent Files` 及进程内存解密 | **放弃侵入式内存读取**（macOS SIP + TCC 强拦截）；重构为 macOS 原生合法信息源：**EventKit（日历/提醒事项）+ 备忘录/Obsidian 目录监听 + 微信/QQ 手动导出目录导入** | 高（生态重构） |
| **7. 录屏与截屏权限** | `desktop/screen-capture.js` | Windows `desktopCapturer` 直接截全屏 | 启动截屏前先查 `systemPreferences.getMediaAccessStatus('screen')`；未授权时弹出清晰引导跳转「系统设置 → 隐私与安全性 → 录屏与系统录音」 | 中（功能必改） |
| **8. 窗口、菜单、托盘与灵动岛** | `desktop/main.js`, `title-bar.js`, `island-window.js`, `island-bridge.js` | 自定义右上角窗口按钮、无顶部系统菜单、右下角托盘、普通置顶透明窗 | `hiddenInset` 红绿灯留白 + 必建标准 Edit 菜单（防 `Cmd+C/V` 失效）+ MenuBar Template 图标 + Dock `activate` + 灵动岛刘海安全区避让与全 Space 悬浮（`panel` 不抢焦点） | 高（核心体验） |
| **9. 安全存储与签名升级** | `desktop/secret-store.js`, `auto-update.js` | DPAPI 无需固定证书即可跨版本解密；NSIS/setup 助手更新 | 保留 Electron 45 异步 `safeStorage` 通道，但正式版**必须固定 Developer ID 签名 + Notarization 公证**，否则每次升级都会因 Keychain ACL 失配狂弹授权框；自动更新走 `.zip` + `latest-mac.yml` | 高（上线红线） |
| **10. 智能体 OS 上下文提示词** | `packages/web/src/lib/agentRuntime` | 默认环境提示与命令示例偏向 Windows / PowerShell | 注入当前运行平台元数据（`os: darwin`, `arch: arm64`, `shell: zsh`），让智能体自动生成 POSIX/macOS 风格命令与路径 | 中（体验细节） |

---

## 2. 重点难点模块深度设计方案

### 2.1 `path-guard.js` 与 macOS 系统软链陷阱（必防）
- **根因**：基准仓 `shell-run.js` 与 `file-fs.js` 为防止目录逃逸，在校验工作区路径时使用了 `assertNoSymlinkAncestor`。但在 macOS 系统中，`/tmp`、`/var`、`/etc` 本身就是指向 `/private/tmp`、`/private/var`、`/private/etc` 的操作系统级软链。
- **适配策略**：
  1. 在 `platform/darwin/path.js` 中，将用户添加的可写根与目标路径均先经过 `fs.realpathSync` 规范化，再做父子 containment 校验。
  2. 区分「操作系统保留软链前缀（`/tmp`、`/var`、`/etc`）」与「用户工作区内部的恶意逃逸软链」，既守住安全红线又不误杀合法目录。

### 2.2 `heming-native` 与 OCR 的 macOS 架构分叉
- **跨平台保留层**（零改动或极小改动）：`office.rs`（docx/xlsx/pptx 高速流式解析）、`store.rs`（SQLite FTS5）、`crypto.rs`（纯 Rust 密码学），直接编译为 `aarch64-apple-darwin` 可执行文件放进 `extraResources/bin/heming-native`。
- **平台替换层**：
  - `ocr.rs`：在 macOS 下不编译 WinRT `Media.Ocr`，改为通过内置轻量 Swift CLI（或 Objective-C FFI）调用系统原生 **Apple Vision Framework (`VNRecognizeTextRequest`)**，零外部模型下载、原生利用 Apple Neural Engine（ANE）加速，中英文识别率优于 WinRT。
  - `detect.rs` / `qqnt.rs` / `wechat.rs`：在 macOS 下默认返回 `unsupported_on_platform` 优雅降级，不链接任何 Windows 进程内存读取代码。

### 2.3 InfoHub 在 macOS 的生态重构方向
Windows 端 InfoHub 强依赖读取本机 QQ/微信客户端加密库；macOS 下聊天软件处于 Apple 沙盒容器且受 SIP 保护，强行破解既不稳定也触犯系统安全边界。
- **macOS 替代生态路径**：
  1. **原生苹果日历与提醒事项（EventKit）**：直接双向同步日程与待办，无缝喂给和鸣每日简报与个人画桌。
  2. **合法文件夹与导出归档监控**：支持用户指定任意目录（如微信/QQ 手动导出记录、Obsidian Vault、下载目录的会议纪要/PDF），自动做 OCR/Office 解析、摘要抽取与知识库归档。
  3. **跨端协同查看**：若用户同时拥有 Windows 主机跑 InfoHub，MacArm 端可直接查看同步到服务端的日程与简报。

### 2.4 `shell-run.js` 与 `mcp-stdio.js` 的环境一致性
- **Login Shell PATH 缓存**：主进程启动后异步运行 `/bin/zsh -ilc 'printf "%s" "$PATH"'`（5 秒超时保护），合并 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`，统一注入给 `shell-run`、`mcp-stdio` 和 `worktree`。
- **进程树回收**：macOS 上 `child_process.spawn(..., { detached: true })` 会让子进程成为新进程组组长，超时或取消时先 `process.kill(-child.pid, 'SIGTERM')`，宽限 2 秒后 `SIGKILL`，彻底杜绝孤儿进程残留。

---

## 3. 深度适配验收矩阵

在 MacArm 进入 Stage 1/2 验收时，必须逐项实机通过：
1. `/Applications/和鸣.app` 安装后只读运行，所有数据写入 `~/Library/Application Support/Heming`，签名校验持续通过。
2. 工作区位于 `/tmp/...`、`~/Desktop/...`、`~/Documents/...` 时，文件读写与 `run_command` 均不被系统软链误拦截，但工作区内部指向 `/etc/passwd` 的软链仍被严格拦截。
3. 从 Finder 双击启动应用（非终端启动），智能体仍可正常执行 `git`、`node`、`python3` 与 `npx` stdio MCP。
4. 触发长命令后点击终止，活动监视器中确认子进程树被完全回收，无残留僵尸进程。
5. 未授录屏权限时触发截屏，弹出明确引导且不崩溃；授权重启后截屏正常。
6. `heming-native` 在 arm64 上完成 Office 解析与 Vision OCR，耗时与准确率达标。

---

## 4. 当前落地状态与蓝图偏差（2026-12-02）

| 蓝图项 | 当前状态 | 说明 |
| --- | --- | --- |
| 数据根 / 路径守卫 / 系统软链 | 代码已落地，待真机验证 | 适配层集中在 `packages/desktop/platform/darwin/`，同步时由 Owned 清单保护 |
| zsh + login PATH + POSIX 进程组 | 代码已落地，待真机验证 | `shell-run.js`、`mcp-stdio.js`、`shell-env.js`、`process-group.js` |
| 菜单 / 红绿灯 / 灵动岛 / 截屏权限 | 代码已落地，待真机验证 | `menu.js`、`island.js`、`screen-capture.js` 与 `main.js` 注入补丁 |
| App Nap 中继保活 | 已落地并测试 | `power:*` 通道进入 `TRUSTED_CHANNELS`，IPC 安全测试通过 |
| `heming-native` arm64 + Vision OCR | 代码已落地，待真机编译 | `build.rs` 在 macOS 主机编译 Swift CLI 并内嵌；Windows/Linux 仅类型检查或空结果降级 |
| InfoHub 生态重构 | 部分落地 | 已阻断 Win32 采集路径并给出中文降级提示；EventKit / 合法目录监听尚未实现 |
| 签名 / 公证 / 自更新 | 脚本已就绪，需 Apple 账号 | Windows 宿主无法执行 `codesign` 与公证，必须在 Apple Silicon macOS + Developer ID 环境完成 |

本次工作未触碰 `D:\Heming`；基准仓中途出现版本漂移，实际同步前应先确认版本方向并复核 Owned 清单。
