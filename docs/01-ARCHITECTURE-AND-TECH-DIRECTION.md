# macOS ARM64 架构设计与技术方向

> 对齐基准：`D:\Heming`（`d.420.4.219.15`）

---

## 1. 技术选型决策

### 1.1 首选路线（确定）
**Electron 45 (arm64) + Node.js 24 + React 19 + TypeScript + Rust `heming-native` (`aarch64-apple-darwin`)**

- **核心依据**：
  1. 基准仓 `D:\Heming` 已具备完整的 `@heming/web`、`@heming/agent-core`、`@heming/shared` 与 Electron 45 架构，且 `packages/desktop/package.json` 已预置 `dist:mac:arm64` 与 `after-mac-pack.js` 雏形。
  2. 2.0 画桌（`BlueprintDesk`）、智能体运行时（`agentRuntime`）、HITL、MCP、Vault/Wiki 逻辑体量庞大，复用同一套前端与内核可保证与 Windows **零功能代差**。
  3. Electron 在 Apple Silicon 原生 arm64 下性能优异，内存与渲染帧率足以支撑 60fps/120fps ProMotion 画桌。

### 1.2 备选方案对比
- **原生 SwiftUI macOS App / Tauri**：否决。重写 2.0 画桌、完整智能体运行时与 20+ IPC 桥接模块成本极高，且会导致 Windows 与 Mac 长期功能分裂。

---

## 2. 独立源码仓组织策略（已锁定）

`D:\HemingMacArm` 为**独立源码仓库**，完整存放 macOS ARM64 端源码与构建资产，按基准仓 `D:\Heming` 的发布 Tag 单向同步通用代码，同时通过严格的目录隔离把合并冲突降到最低：

```text
D:\HemingMacArm\
 ├── docs\                        # 本端规划与发版文档（记录 syncedBaselineVersion）
 ├── packages\
 │    ├── shared\                 # 与 D:\Heming 保持 100% 同步（禁止私改）
 │    ├── agent-core\             # 与 D:\Heming 保持 100% 同步（禁止私改）
 │    ├── web\                    # 与 D:\Heming 同步（仅平台适配层做 Cmd/触控板判断）
 │    ├── desktop\                # 通用主进程同步 + platform\darwin\ 隔离全部 macOS 专有逻辑
 │    └── native-core\            # Rust aarch64-apple-darwin（条件编译剥离 Win32，接入 Vision OCR）
 ├── build\mac\                   # icon.icns、entitlements.mac.plist、DMG 背景与公证配置
 └── scripts\                     # macOS 专属构建、签名、公证与基准同步脚本
```

**防漂移红线**：
1. 绝不在 `D:\HemingMacArm` 直接修改 `packages/shared` 协议定义；任何协议演进必须先在 `D:\Heming` 冻结再同步过来。
2. 所有 macOS 专有主进程实现（红绿灯、菜单、MenuBar、刘海灵动岛、zsh PATH、`Application Support` 数据根、Keychain）必须收敛至 `packages/desktop/platform/darwin/`，避免侵入基准通用主进程文件。

---

## 3. 分层系统架构

```text
┌─────────────────────────── macOS ARM64 宿主进程 ───────────────────────────┐
│ Electron 45 Main (arm64)                                                  │
│  ├── 共享业务主进程模块（app-protocol / secure-origins / mcp / vault / ws） │
│  └── macOS 专属适配层（platform/darwin/）                                   │
│       ├── 窗口与红绿灯（hiddenInset + trafficLightPosition + 窗口状态）     │
│       ├── 原生应用菜单（Menu.buildFromTemplate：Edit 快捷键必须存在）        │
│       ├── MenuBar 托盘 & Dock 生命周期（关闭隐藏后台、点击 Dock 唤醒）       │
│       ├── 灵动岛窗口（刘海安全区避让、NSWindow floating/status、全 Space）   │
│       ├── 数据根路径（~/Library/Application Support/Heming，禁用安装目录写） │
│       ├── Login Shell 环境注入（/bin/zsh -ilc 提取 PATH 给 shell/MCP）      │
│       ├── 防休眠策略（powerSaveBlocker：智能体运行/中继期抑制 App Nap）      │
│       └── 安全存储（safeStorage → macOS Keychain + 签名稳定性策略）         │
├───────────────────────────────────────────────────────────────────────────┤
│ Preload 白名单门面（与 Windows 完全一致的 window.__heming_* 契约）           │
├───────────────────────────────────────────────────────────────────────────┤
│ React 19 渲染进程（复用 @heming/web + @heming/agent-core + 快捷键 Cmd 适配）│
├───────────────────────────────────────────────────────────────────────────┤
│ 原生二进制加速层（extraResources/bin/heming-native，aarch64-apple-darwin）  │
│  ├── Office 高速流式解析（纯 Rust，全平台同源）                             │
│  ├── SQLite 本地加速（rusqlite bundled，全平台同源）                        │
│  └── OCR 能力（剥离 WinRT，切换 macOS Vision Framework CLI/FFI 桥接）       │
└───────────────────────────────────────┬───────────────────────────────────┘
                                        │ HTTPS REST + WSS (/api/ws)
                                        ▼
                       云端 @heming/server（与全平台共用）
```

---

## 4. 关键技术专题设计

### 4.1 数据根迁移（核心破坏性差异）
- Windows 基准默认支持 `<安装目录>/data`（便携/绿色版思路）。
- macOS 应用安装在 `/Applications/和鸣.app` 下，**App Bundle 内部严格只读（且修改内部文件会直接破坏代码签名导致应用无法启动）**。
- 规划：macOS 下 `data-root.js` 必须强制落入 `app.getPath('userData')`（即 `~/Library/Application Support/Heming`），缓存落入 `~/Library/Caches/Heming`，日志落入 `~/Library/Logs/Heming`；保留 `HEMING_DATA_ROOT` 环境变量覆盖能力供开发调试。

### 4.2 Login Shell PATH 注入
- macOS 从 Finder / Dock 启动的 GUI 应用不会加载用户的 `~/.zshrc` / `~/.zprofile`，导致 `PATH` 仅有 `/usr/bin:/bin:/usr/sbin:/sbin`，进而使 Homebrew（`/opt/homebrew/bin`）、`node`、`python3`、`git`、`uv`、`npx`（stdio MCP 依赖）全部找不到。
- 规划：主进程启动时异步执行一次 `/bin/zsh -ilc 'env'`（带超时与安全过滤），合并用户 PATH 供 `shell-run.js`、`mcp-stdio.js` 与 `worktree` 使用。

### 4.3 `safeStorage` 与 Keychain 签名痛点
- Electron `safeStorage` 在 macOS 底层调用系统 Keychain。
- **已知大坑**：使用 `ad-hoc` 签名时，每次重新打包的二进制哈希不同，macOS Keychain 会将其视为“不同应用”，导致用户每次升级都弹出系统密码授权框，甚至无法解密旧版本写入的 API Key。
- 规划：
  - 正式版必须使用固定的 **Apple Developer ID Application** 证书签名，保证跨版本 Keychain 访问无缝延续。
  - 内测无证书阶段，需在文档与 UI 中明确提示用户“点击始终允许”或提供导出/重新导入加密配置的兜底机制。

### 4.4 灵动岛与刘海屏（Notch）适配
- MacBook Pro / Air（M2+）顶部居中存在物理刘海，且 macOS 支持多桌面（Spaces）与全屏应用。
- 规划：
  - 探测主屏 `display.workArea.y` 与物理屏幕高度差，自动计算安全贴边坐标（贴紧 MenuBar 下缘或与刘海视觉融为一体）。
  - 岛窗配置 `type: 'panel'`（或无焦点抢占配置）、`setAlwaysOnTop(true, 'floating')`、`setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`，确保切换全屏应用时灵动岛不被隐藏也不抢走当前窗口焦点。

### 4.5 桌面中继宿主能力（联动 Android / iOS）
- 与 Windows 基准一致，MacArm 在线时向 `@heming/server` 上报 `platform: 'mac-arm'` 与 `capabilities: ['llm', 'fs', 'shell', 'mcp']`。
- 当用户用手机发起任务时，MacArm 通过 `powerSaveBlocker.start('prevent-app-suspension')` 防止 macOS App Nap 暂停渲染进程，确保在后台/合盖外接电源时依然稳定接单并流式回传。
