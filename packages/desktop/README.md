# @heming/desktop

Electron 桌面壳与本地能力边界。

## 入口

- `main.js`：应用生命周期、窗口、托盘、协议、IPC 注册与更新。
- `preload.js`：渲染层可见的受控 API（`window.__heming_*`）。
- `app-protocol.js` / `secure-origins.js`：`app://`、`widget://`、CSP 与来源校验。
- `island-*.js` / `island.html`：桌面灵动岛。
- `file-fs.js` / `vault-fs.js` / `wiki-fs.js` / `shell-run.js`：本地文件与命令。
- `secret-store.js`：safeStorage 加密。
- 模型请求由渲染层直接访问用户配置的 OpenAI 兼容 API；桌面主进程不再托管模型网关。
- `auto-update.js` / `update-helper.js`：更新。

## 开发

```powershell
$env:HEMING_DEV_URL = "http://localhost:5173"
pnpm --filter @heming/desktop dev
pnpm --filter @heming/desktop test
pnpm smoke:desktop
```

## 安全规则

- 新的 IPC 必须在主进程注册、preload 最小暴露、web 类型同步，并经过来源校验。
- 文件操作必须过路径守卫；危险命令/MCP/写入走 HITL 策略。
- 密钥只能经 safeStorage；不要写普通 localStorage 明文。
- 窗口、子进程、监听器、定时器和 WebSocket 都必须可清理。
- 打包前必须先构建 web 产物，不能直接复用旧 `web-dist`。

数据根默认 `<安装目录>/data`，可用 `HEMING_DATA_ROOT` 覆盖。部署与打包见 [docs/OPERATIONS](../../docs/OPERATIONS.md)。
