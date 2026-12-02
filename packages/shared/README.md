# @heming/shared

前后端共享的协议层。

## 内容

- `schemas.ts`：REST/WS 核心 DTO、Zod 校验、团队/任务/文件/会话结构。
- `agentProtocol.ts`：本地智能体事件协议（thread/turn/item、seq、审批、流信封）。
- `v2.ts`：2.0 协作协议（画板、连线、好友、租约、约定、交付、外部 token）。
- `moduleCatalog.ts`：模块目录。
- `skillHub.ts`：技能市场结构。

## 规则

1. 可序列化协议优先放这里，server/web/cli 不各自复制 DTO。
2. 结构的边界校验使用 Zod；改字段先评估兼容性。
3. 不引入 Node、DOM、React 或具体存储实现。
4. 改动后跑 `pnpm --filter @heming/shared test`，并检查消费方类型。

返回项目文档：[docs/INDEX](../../docs/INDEX.md)。
