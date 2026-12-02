# macOS ARM64 全流程更新与发版指南

> 对齐基准：`D:\Heming`（`d.420.4.219.15`）
> 本指南规范从基准仓同步代码、本地验证、打包签名公证、更新源推送到应急回滚的完整流程。

---

## 1. 承接基准仓更新标准流程（Sync SOP）

每当 `D:\Heming` 发布新版本（`d.F.B.R.Build`）时，MacArm 端按以下顺序同步：

1. **拉取基准变更单**：核对基准仓本次改动涉及的包：
   - 仅改 `@heming/web` / `@heming/agent-core` / `@heming/shared`：通常零适配成本，直接同步并验证快捷键与样式。
   - 改了 `@heming/desktop` 主进程/preload：重点审查是否新增了 Windows 专有 API（路径分隔符 `\`、PowerShell 命令、注册表、安装目录写文件、Win32 IPC），补齐 `platform/darwin/` 对应实现。
   - 改了 `packages/native-core`：在 macOS arm64 上重新执行 `cargo build --release --target aarch64-apple-darwin` 并验证。
2. **版本号对齐**：
   - 逻辑版本保持与基准仓完全一致（如 `d.420.4.219.15`）。
   - 打包配置映射：`CFBundleShortVersionString` 取前 3 段数值，`CFBundleVersion` 保持严格单调递增。
3. **更新锚定记录**：同步完成后更新 `D:\HemingMacArm\docs\00-INDEX.md` 的 `syncedBaselineVersion`。

---

## 2. 构建、签名与公证流水线

> **硬性要求**：正式打包、签名与公证必须在 **macOS（Apple Silicon）** 宿主机或 CI runner 上执行，禁止在 Windows 交叉打包后直接对外发布。

### 2.1 双轨签名策略

| 阶段 | 签名方式 | Entitlements / Hardened Runtime | 公证（Notarization） | 自动更新能力 |
| --- | --- | --- | --- | --- |
| **内测 / 本地联调** | `ad-hoc`（`codesign --force --deep --sign -`） | 关闭 | 无 | 仅提示下载 `.dmg` 手动覆盖 |
| **正式对外发布** | `Developer ID Application` 证书 | 开启 Hardened Runtime + `entitlements.mac.plist` | 开启（`notarytool` + `stapler`） | 支持 `electron-updater` 无感静默替换 |

### 2.2 标准构建阶段顺序
1. **构建前端与共享包**：构建 `@heming/shared`、`@heming/agent-core`、`@heming/web` → 生成 `web-dist`（严禁跳过导致旧页面打进新包）。
2. **构建原生引擎**：构建 `heming-native`（`aarch64-apple-darwin` release）并校验 `file` 命令确认为 `Mach-O 64-bit executable arm64`。
3. **执行打包**：`electron-builder --mac dmg zip pkg --arm64`（注意：`electron-updater` 在 macOS 自动更新强依赖 `.zip` + `latest-mac.yml`，首次下载推荐使用 `.dmg`）。
4. **签名与公证（macOS Sequoia / Tahoe 兼容规范）**：对内嵌二进制（`heming-native`、Helper.app）与主 `.app` 逐层签名；CI 统一使用 **App Store Connect API Key**（`APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER`，替代已淘汰的 Apple ID 密码模式）提交 Apple Notary Service，并执行 `xcrun stapler staple` 装订公证票据以支持离线校验。
5. **产物验真**：
   - `codesign --verify --deep --strict --verbose=2 "和鸣.app"`
   - `spctl --assess --type execute --verbose "和鸣.app"`（正式公证版必须通过）
   - **重要测试铁律**：绝不在 `electron .` 未打包开发态验证 `safeStorage` Keychain 行为，必须在已签名的 `.app` 产物上实测覆盖升级后的无弹窗解密连续性。

---

## 3. 发布门禁清单（Release Gate）

发布前必须全部勾选：
- [ ] `pnpm typecheck` 与桌面单测全部通过。
- [ ] Apple Silicon 实机冷启动冒烟：登录、画桌建卡连线、灵动岛弹出、智能体调工具与手机中继接单正常。
- [ ] 覆盖升级测试：在旧版基础上安装新版，确认 `~/Library/Application Support/Heming` 数据完好、Keychain 密钥可无感解密。
- [ ] 权限与隐私测试：截屏、文件读写、通知授权文案清晰，拒绝权限时优雅降级不崩溃。
- [ ] 更新源校验：确认 `/updates/mac-arm/latest-mac.yml`、`*.zip`、`*.dmg`、`*.blockmap` 均已上传且 SHA-512 校验一致。

---

## 4. 更新源部署与灰度放量

1. **服务端先行**：若本版包含新协议字段，必须先部署 `@heming/server`。
2. **上传更新源**：将产物上传至独立目录 `/updates/mac-arm/`（与 `/updates/win/` 物理隔离），确认 Nginx 未将 `latest-mac.yml` 劫持到 SPA `index.html`。
3. **验证更新发现**：用上一版本客户端触发“检查更新”，确认能正确识别新版本、下载并重启生效。
4. **灰度与通知**：先切内部测试源验证 24 小时，确认无崩溃与 Keychain 异常后，切换正式更新源并更新 `/api/client/policy`。

---

## 5. 回滚与常见排障

### 5.1 紧急回滚
- 立即将 `/updates/mac-arm/latest-mac.yml` 恢复指向旧稳定版本的 `.zip` 与校验和（严禁删除历史包文件）。
- 若需回退已升级用户的客户端，打包一个更高构建号（Build+1）的回退版本重新推送。

### 5.2 常见故障速查
| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| 打开提示“已损坏，无法打开” | 内测未公证包被 macOS 附带 `com.apple.quarantine` 属性 | 正式版走公证；内测版引导用户执行 `xattr -cr /Applications/和鸣.app` |
| 自动更新下载后重启失败 | 缺少 `.zip` 产物或签名无效导致 Squirrel.Mac 拒签 | 确认 `mac.target` 同时包含 `dmg` 与 `zip`，且已通过 Developer ID 签名 |
| 智能体执行命令报 `command not found` | GUI 未继承用户 `.zshrc` PATH | 检查启动期 login shell PATH 注入日志 |
| 灵动岛切全屏应用后消失 | 未设置 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` | 检查 `island-window.js` macOS 窗口层级配置 |
