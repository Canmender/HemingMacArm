# 和鸣

和鸣是一个本地优先的桌面智能体与团队共创工作台：Electron 提供系统能力，React 以 2.0 画桌为主界面，本地智能体运行时执行工具调用，Node 服务端承载账号、会话、团队与 2.0 协作数据。

> **当前版本**：`d.422.4.219.15`
> 文档总入口：[docs/INDEX.md](docs/INDEX.md)
> 变更历史：[CHANGELOG.md](CHANGELOG.md)

## 项目定位

- **桌面智能体**：和鸣只有一个内置智能体，但可以开多段独立会话；底层支持流式回答、工具轨迹、HITL 审批、记忆、技能、MCP、子代理与长任务。当前 2.0 主壳只挂载画桌；旧的多页面界面组件仍保留在源码中，但未接入当前 App 路由。
- **2.0 画桌**：一张万能卡片、四边智能连线、零模式框选、磨砂分组、吸附对齐与跨看板传递。
- **团队协作**：好友、团队、任务、知识库、蓝图、雷达租约、工程约定与外部交付。
- **本地优先**：模型 Key、MCP 配置、E2E 身份、Vault/Wiki、个人画板与智能体记忆默认留在本机。
- **多形态交付**：浏览器、桌面安装版、无头 CLI、自绘安装器，以及独立的 InfoHub / agent-pipeline Python 能力。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面 | Electron 45、Node.js 24 |
| 前端 | React 19、TypeScript、Vite、Zustand |
| 服务端 | Express 5、WebSocket (`ws`)、SQLite (`node:sqlite`) |
| 协议 | Zod + `@heming/shared` |
| 测试 | Vitest、Testing Library、`node:test`、Electron 冒烟 |
| Python | InfoHub、agent-pipeline（独立运行） |

## 仓库结构

```text
packages/
  shared/       协议、DTO、Zod schema
  server/       REST + WebSocket + SQLite
  web/          React 界面、画桌、智能体运行时
  desktop/      Electron 主进程、preload、本地能力、灵动岛、更新
  agent-core/   无 React/DOM 的智能体核心
  cli/          无头运行、MCP、会话与团队提交
  setup/        自绘 Windows 安装器
  infohub/      Python 本地信息中枢
services/
  agent-pipeline/  Python 多智能体流水线
scripts/        构建、发版、评测、审计、版本工具
deploy/         nginx、systemd、裸机部署
docs/           现行文档、设计资料与归档
evals/          智能体评测用例与基线
```

详细文件职责见 [代码地图](docs/CODE-MAP.md)。当前主界面以 `V2Shell + BlueprintDesk + 灵动岛 + 四个浮窗` 为唯一入口；聊天、模型、知识库、团队等旧整页组件仍在源码中，但当前未挂到 App 路由。

## 快速启动

### 环境

- Node.js `>= 24`
- pnpm `>= 10`
- Windows 为桌面主平台；PowerShell 下请勿让 `bash` 落到 WSL

```powershell
pnpm install
pnpm -r build
```

### 服务端 + 浏览器

```powershell
# 终端 1：API，默认 http://127.0.0.1:8787
pnpm --filter @heming/server dev

# 终端 2：Vite，默认 http://127.0.0.1:5173
pnpm --filter @heming/web dev
```

Vite 会把 `/api` 和 WebSocket 代理到 8787。若端口冲突，用 `HEMING_DEV_API` 指向其它服务端。

### 桌面开发

```powershell
$env:HEMING_DEV_URL = "http://localhost:5173"
pnpm --filter @heming/desktop dev
```

桌面主进程默认加载内嵌生产产物；设置 `HEMING_DEV_URL` 后才加载 Vite。浏览器端没有 Electron 桥时，文件、命令、安全存储等能力按设计降级或 no-op。

### 桌面安装包

```powershell
pnpm dist:desktop   # Windows 安装包
pnpm dist:server    # 服务端部署包
```

该命令先构建内嵌 web 产物并跑桌面冒烟，再打包。产物默认在 `packages/desktop/release/`。国内网络可先设置 `ELECTRON_BUILDER_BINARIES_MIRROR`。

## 验证

```powershell
pnpm typecheck       # 构建 + 全 workspace 类型检查
pnpm test            # 构建 + 全 workspace 测试
pnpm docs:check      # 文档本地链接检查
pnpm design:audit    # 视觉/对比度/断点审计
pnpm smoke:desktop   # 真实 Electron + preload + IPC 冒烟
pnpm eval:agent      # 离线确定性智能体评测
```

完整测试较重；日常至少跑改动包的类型检查、相关测试和 `pnpm docs:check`。

## 文档入口

| 想看什么 | 去哪 |
| --- | --- |
| 文档总导航 | [docs/INDEX.md](docs/INDEX.md) |
| 系统架构与数据流 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 代码在哪、改哪里 | [docs/CODE-MAP.md](docs/CODE-MAP.md) |
| 安装、开发、测试、发版 | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| 数据、HTTP、WS、IPC | [docs/DATA-AND-API.md](docs/DATA-AND-API.md) |
| 打包、部署、备份、排障 | [docs/OPERATIONS.md](docs/OPERATIONS.md) |
| 2.0 设计规范 | [docs/v2-minimal-refactor/README.md](docs/v2-minimal-refactor/README.md) |
| 旧版能力说明 | [docs/archive/README-2026-11-28.md](docs/archive/README-2026-11-28.md) |

## 数据与隐私

- 服务端 SQLite 保存账号、会话、团队、任务、知识库与 2.0 协作数据。
- 个人画板、智能体设置、记忆、技能与部分 UI 状态保存在设备本地。
- 模型 Key、MCP 请求头与 E2E 身份由 Electron `safeStorage` 加密。
- Wiki/Vault 是用户真实文件；InfoHub 数据默认只留本机。
- 浏览器模式只提供浏览器可用的能力；模型配置、文件桥、命令执行等需要桌面版。

## 版本

用户可见版本为 5 段：`d.特性.破坏性.修订.构建`。

```powershell
pnpm version:show
node scripts/bump-version.mjs auto <fix|feature|breaking|build>
```

发布前请阅读 [开发指南](docs/DEVELOPMENT.md#8-版本与发布) 与 [运维手册](docs/OPERATIONS.md)。
