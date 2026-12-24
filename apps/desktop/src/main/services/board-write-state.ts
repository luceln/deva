import type { BoardWriteFailure, BoardWriteFailureKind } from '../../shared/board-protocol'

/**
 * 看板「最近一次写盘失败」的状态（#152）。
 *
 * ## 为什么单独一个模块
 *
 * 失败状态要同时被三处用：`board-store.ts`（`persist()` 里记失败 / 清失败）、`board-tx.ts`
 * （事务回滚后也要带上同一份原因文案）、各写入口（`writeFailedText()` 把原因接在 `write-failed`
 * 的 message 后面）。`board-tx.ts` **不能** import `board-store.ts`（依赖方向是 store → tx，
 * 反过来会成环），所以状态与文案放这里，两边都只依赖本模块。
 *
 * ## 状态的三条规则
 *
 * 1. **写成功 / 重新载入成功就清空**（`clearWriteFailure`）；
 * 2. 失败时记 `kind`（`conflict` / `io` / `load-failed`）+ 完整 `message` + `at`；
 * 3. 同一种失败重复发生时只刷新 `at`，不重复推事件；种类或文案变了、或从有到无才通知订阅方
 *    （`board-ipc.ts` 订阅后转发成 `taskboard:write-failure-changed` 给渲染层）。
 *
 * ## 内存态不改既有口径
 *
 * 失败时**不回滚内存**（除事务自己回滚外）：内存里仍是用户眼前刚改过的样子（既有 `write-failed` 口径）。
 * 重载后内存以磁盘为准。
 */
let current: BoardWriteFailure | null = null

const listeners = new Set<(state: BoardWriteFailure | null) => void>()

/** 最近一次写盘失败状态；没有（或已写好 / 已重载）时为 `null`。 */
export function getWriteFailure(): BoardWriteFailure | null {
  return current
}

/** 记一次写盘失败。文案未变时只刷新 `at`，不重复推事件。 */
export function setWriteFailure(kind: BoardWriteFailureKind, message: string): void {
  const changed = !current || current.kind !== kind || current.message !== message
  current = { kind, message, at: Date.now() }
  if (changed) notify()
}

/** 清掉失败状态（成功落盘或重新载入成功后调）。 */
export function clearWriteFailure(): void {
  if (!current) return
  current = null
  notify()
}

/** 订阅失败状态变化（主进程内部用；渲染层的推送在 `board-ipc.ts` 注册）。返回取消订阅函数。 */
export function onWriteFailureChanged(listener: (state: BoardWriteFailure | null) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notify(): void {
  for (const l of [...listeners]) {
    try {
      l(current)
    } catch {
      /* 监听方出错不影响写盘与状态本身 */
    }
  }
}

/**
 * 写入口在 `write-failed` 回执里统一调它：最近一次失败有原因说明时，把原因与恢复办法接在原文后面。
 *
 * 为什么不在每个写入口各自读失败状态：四十来处 `reason: 'write-failed'` 的 message 各写一份拼接，
 * 早晚漏一处；收在一处，所有写入口的 message 都能与「单纯的 IO 失败」区分开。
 */
export function writeFailedText(fallback: string): string {
  return current ? `${fallback}：${current.message}` : fallback
}
