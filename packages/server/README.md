# @heming/server

和鸣的账号、会话、团队与 2.0 协作服务端。

## 入口

- `src/index.ts`：启动 HTTP、SQLite、WebSocket，并处理优雅关闭。
- `src/app.ts`：v1 REST 路由与错误 JSON 兜底。
- `src/v2/routes.ts`：2.0 协作与外部交付路由。
- `src/sqliteStore.ts` / `src/db.ts`：持久化与 schema。
- `src/ws.ts`：`/api/ws` 首帧鉴权与广播。

## 开发

```powershell
pnpm --filter @heming/server dev
pnpm --filter @heming/server test
```

默认监听 `127.0.0.1:8787`，数据库默认 `./data/heming.db`。生产环境通过 `HEMING_DB_PATH` 指定可写目录。

## 边界

- 路由不实现纯业务规则：协作判定放 `v2/coordination.ts`，持久化放 store。
- 数据库迁移必须幂等，旧库用 `ALTER TABLE` 补列，不要求清库。
- HTTP 写操作需要广播时通过 `events.ts`，不要直接耦合 socket 集合。
- 所有 REST 错误保持 JSON；WS 鉴权错误必须显式返回。

数据/API 详情：[docs/DATA-AND-API](../../docs/DATA-AND-API.md)。部署：[docs/OPERATIONS](../../docs/OPERATIONS.md)。
