/**
 * 评测文件桥（薄壳）——**真源已下沉**到 `@heming/agent-core` 的 `bridge/nodeFsBridge.ts`（SPEC §3.4.1）。
 *
 * 为什么保留这个文件：`run.ts`、CLI 与既有用例都按老路径 import，直接删会让一圈导入同时炸；
 * 保成一行重导出，既保住调用点，又保证「评测跑的文件桥」与「生产 CLI 跑的文件桥」是同一份实现
 * ——这正是 d.204 那类「评测证明不了生产」问题的根因，不能再留两个副本各自漂移。
 */

export { createNodeFsBridge, pathExists } from "@heming/agent-core";
