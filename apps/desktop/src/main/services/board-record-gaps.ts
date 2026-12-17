/**
 * 留痕缺口检测的**主进程 import 入口**（#77 · A9）。
 *
 * 判定本体（`recordGaps` / `missingCoreRecords` / `blockStates` 等纯函数）已搬到
 * `shared/board-record-gaps.ts` —— `shared/board-gates.ts` 要调 `missingCoreRecords`，
 * `dev-mock` 预览也要用同一份判定，所以放同一目录 `shared/` 下。
 *
 * 这里只做转导出，保留主进程现有 import 路径与全部 export 名（调用方一行不改）。
 */
export * from '../../shared/board-record-gaps'
