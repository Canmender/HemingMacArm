# @heming/web

和鸣的 React 渲染层：登录、会话、2.0 画桌、灵动岛、模型、团队与知识库。

## 入口

- `src/main.tsx`：主题、安全存储预热、React 挂载。
- `src/App.tsx`：登录恢复、重连状态、登录转场、V2Shell。
- `src/components/v2/V2Shell.tsx`：2.0 主壳。
- `src/components/blueprint/`：画桌与卡片。
- `src/components/chat/`：智能体对话。
- `src/store/`：Zustand 状态。
- `src/lib/`：智能体运行时与全部功能域，分类见代码地图。

## 开发

```powershell
pnpm --filter @heming/web dev
pnpm --filter @heming/web test
pnpm --filter @heming/web typecheck
```

浏览器模式通过 Vite 代理访问服务端；桌面模式额外获得 preload 暴露的本地能力。浏览器端不能直接使用 `node:*`。

## 规则

- 首屏只保留必要同步依赖，重组件懒加载。
- 协议类型来自 `@heming/shared`；本地核心逻辑尽量下沉到 `@heming/agent-core`。
- 本地能力必须通过 preload 门面，并补 `src/types/heming.d.ts`。
- 视觉改动跑 `pnpm design:audit`。

代码地图：[docs/CODE-MAP](../../docs/CODE-MAP.md)。架构：[docs/ARCHITECTURE](../../docs/ARCHITECTURE.md)。
