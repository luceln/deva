/**
 * 变更汇总（`release:summary`）的数据形状与纯函数 —— **从 `shared/release-summary.ts` 转导出**（#113）。
 *
 * 正式协议与提交说明拆分（`ReleaseSummary` 等类型、`parseCommitSubject` / `groupSummaryLine`）已落在
 * `shared/release-summary.ts`，主进程与渲染层共用同一份。本文件只保留旧的 import 路径
 * （`redesign/ReleaseSummaryPane.tsx` / `use-release-summary.ts` / `dev-mock` 都从这里取），不再重复定义。
 */
export * from '../../../shared/release-summary'
