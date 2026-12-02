# @heming/agent-core

无 React/DOM/Zustand 的智能体核心，供 web 与 CLI 共用。

## 内容

- 会话日志、持久收件箱、多 agent 协作、沙箱策略、长循环、安全编辑事务。
- `fileEdit/`：文件编辑、路径/根、差异、限制、回滚。
- `hitl/`：风险分类、审批策略、执行闸门、工作区规则。
- `context/`：token 预算与缓存安全上下文。
- `security/`：敏感信息识别与脱敏。
- `bridge/`：Node 文件、工具、shell 桥。

## 规则

- core 内不得出现 `window`、React、Zustand 或桌面 UI。
- 宿主差异通过 `host.ts` 或显式参数注入。
- 浏览器构建会剔除 Node bridge；不要把 Node bridge 引到 web 公共路径。
- 改动后至少跑 `pnpm --filter @heming/agent-core test` 与消费方类型检查。
