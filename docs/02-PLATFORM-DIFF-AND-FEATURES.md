# macOS ARM64 平台差异与功能规划

> 对齐基准：`D:\Heming`（Windows `d.420.4.219.15`）

---

## 1. 与 Windows 基准的精确差异清单

| 模块/维度 | Windows 基准实现 | macOS ARM64 规划差异 | 影响等级 |
| --- | --- | --- | --- |
| **标题栏与窗口控制** | 自定义右上角最小化/最大化/关闭按钮（`title-bar.js`） | 隐藏 Windows 右上角按钮，启用 `titleBarStyle: 'hiddenInset'`，为左上角红绿灯预留 `~76px` 安全拖曳区 | 高（UI 必改） |
| **应用菜单栏** | 无顶部系统菜单栏 | 必须构建标准 macOS `Menu`（含 Edit 菜单中的 Copy/Paste/Cut/Undo/SelectAll，否则渲染层 `Cmd+C/V` 会失效） | 高（功能必改） |
| **快捷键体系** | `Ctrl+G`（分组）、`Ctrl+K`（命令面板）、`Ctrl+C/V` | 全部映射为 `Cmd`（`metaKey`），UI 提示文案动态显示 `⌘` / `⌥` / `⇧` | 高（交互必改） |
| **窗口关闭与托盘** | 关闭主窗隐藏到右下角系统托盘 | 关闭主窗隐藏到后台，保留 Dock 图标 + 顶部 MenuBar 单色模板图标（Template Image 适配明暗模式）；`Cmd+Q` 才真正退出 | 高（行为必改） |
| **触控板手势** | 鼠标滚轮缩放、左键框选、Space 平移 | 完整保留键鼠规则；额外适配 macOS 触控板双指捏合缩放（`wheel` + `ctrlKey` 事件）与双指惯性平移 | 中（体验增强） |
| **数据目录** | `<安装目录>/data` | 强制 `~/Library/Application Support/Heming`（禁止写入 `.app` 内部） | 高（架构必改） |
| **Shell 与命令执行** | PowerShell / cmd.exe | `/bin/zsh` + login shell PATH 注入；信号回收改用 POSIX 进程组 (`kill -TERM -pgid`) | 高（功能必改） |
| **灵动岛窗口** | 透明置顶 `BrowserWindow` | 增加刘海（Notch）安全区计算、全屏 Space 可见、不抢占焦点（`panel` 行为）与系统毛玻璃（`vibrancy`） | 高（核心特色） |
| **安全存储** | `safeStorage` → DPAPI | `safeStorage` → macOS Keychain（需固定开发者签名防止反复授权） | 高（安全必改） |
| **原生核心 `heming-native`** | Win64 exe（含 WinRT OCR、Win32 QQ/微信读取） | `aarch64-apple-darwin` 可执行文件：保留 Office 解析与 SQLite 加速；剥离 `windows` crate；OCR 改接 Apple Vision | 中（按期落地） |
| **InfoHub（QQ/微信采集）** | 直接读取 Windows 本地数据与内存/密钥 | macOS 受 SIP 与沙盒严格限制，**不做侵入式内存提取**；仅支持合法导出目录导入、ICS 日程同步与简报查看 | 中（合规裁剪） |
| **安装与更新** | 自绘安装器 + NSIS + ZIP + `latest.yml` | `.dmg`（拖拽安装）+ `.pkg` + `latest-mac.yml`（不再需要独立 `packages/setup` 自绘安装器） | 高（发版必改） |
| **系统权限申请** | 仅防火墙/杀软提示 | 需在 `Info.plist` 与 `entitlements.mac.plist` 声明并动态引导授权：屏幕录制（截屏）、辅助功能、文件系统访问、通知 | 高（系统必改） |

---

## 2. 功能内容与分期规划

### Phase 1：MVP（可用完整桌面主节点）
- **基础底座**：登录、Token 恢复、服务端连通性探测、多环境切换、`Application Support` 数据根、`safeStorage` Keychain 加密。
- **2.0 极简画桌**：万能卡片、四边智能连线、零模式框选、磨砂分组（`Cmd+G`）、个人多看板、团队实时画板、跨看板传递、`V2Modals` 四浮窗。
- **原生壳体验**：`hiddenInset` 红绿灯标题栏、标准 macOS 菜单栏、MenuBar 托盘、Dock 唤醒、快捷键 `Cmd` 全量映射、触控板缩放适配。
- **智能体运行时**：多会话流式对话、OpenAI 兼容 API 直连、HITL 审批、文件读写/编辑（路径守卫）、`/bin/zsh` 受控 Shell、stdio/HTTP MCP、桌面中继宿主自动接单（联动手机）。
- **分发**：Apple Silicon `.dmg` 打包与 ad-hoc 签名可用。

### Phase 2：V1（正式发布与体验精工）
- **灵动岛精工版**：刘海屏安全区无缝融合、跨全屏 Space 悬浮、拖拽文字/文件/截图直存个人看板、不抢占输入焦点。
- **原生能力补齐**：`heming-native` (`aarch64-apple-darwin`) 集成（Office 高速流式解析 + Apple Vision OCR）、屏幕截图权限引导（`screen-capture.js` macOS 适配）、系统通知与 TouchID 解锁（可选）。
- **后台稳定性**：`powerSaveBlocker` 防 App Nap 中断长任务与手机中继、崩溃日志上报。
- **正式分发与自更新**：Apple Developer ID 签名 + Hardened Runtime + Apple Notarization 公证、`latest-mac.yml` 应用内增量更新。

### Phase 3：V2（全平台深度协同）
- 个人画板加密云同步（与 Win / Android / iOS 实时互通）。
- 桌面生成二维码供 Android / iOS 扫码配对同步 E2E 密钥。
- Wiki / Vault 与 iCloud Drive / 移动端速记双向协同。

---

## 3. 明确不做什么（Non-Goals）

1. **不支持 Intel Mac (`x86_64`)**：聚焦 Apple Silicon (`arm64`)，避免双架构 Universal Binary 体积翻倍与老旧硬件兼容包袱。
2. **不移植 `packages/setup` 自绘安装器**：macOS 用户习惯标准 `.dmg` 拖拽到 `/Applications` 或 `.pkg` 安装，自绘安装器违背平台直觉。
3. **不绕过 macOS SIP / 沙盒强抓聊天内存**：InfoHub 在 macOS 严格走用户显式授权的目录/导出文件导入路径，绝不触碰系统安全红线。
4. **不引入与 Windows 分叉的独立 UI 路由**：继续坚持 2.0 极简主壳（`V2Shell + BlueprintDesk + 灵动岛 + 四浮窗`）。
