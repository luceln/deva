/**
 * 看板纯函数门禁的**主进程 import 入口**（#77 · A9）。
 *
 * 判定本体（推进门、完成门、结项准入 `closeoutGate`、工作项结算 `liveChildren` 等）与 `dev-mock` 预览
 * **共用同一份**，已搬到 `shared/board-gates.ts`：两边 import 同一份才能保证拒绝文案逐字一致
 * （判据 `check-board-conversation-sync.cjs`），mock 那边也不再整段照抄（原先约 140 行的副本已删）。
 *
 * 这里只做转导出，保留主进程现有 import 路径（`./board-gates`）与全部 export 名不变。
 * 新代码请直接 import shared 那份。
 */
export * from '../../shared/board-gates'
