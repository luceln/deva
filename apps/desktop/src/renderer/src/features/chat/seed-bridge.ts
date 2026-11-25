/**
 * 派发种子（context seed）的渲染层调用封装。
 *
 * 类型与 IPC 都由主进程侧提供，**这里不重复声明**（`shared/AGENTS.md`：协议类型只写一份）：
 * - 类型：`shared/chat-protocol.ts` 的 `ChatSeed` / `ChatSeedItem` / `ChatSeedPreviewResult`
 * - 通道：`chat:seed-preview`（preload 的 `window.deva.chat.seedPreview`）
 *
 * 本文件只做一件事：把「主进程这个只读 IPC 失败」收敛成一个可显示的失败态，
 * 而不是让卡片抛一个界面上看不出原因的异常——预览失败时用户仍要能走「先不用」，
 * 不能白屏卡死。
 */

import type { ChatSeedPreviewResult, DispatchResponse } from '../../../../shared/chat-protocol'

export type { DispatchResponse }

/**
 * 拉一次派发预览（只读，不改任何状态）。
 *
 * 返回 `null` 表示这次预览没能拿到：IPC 抛错（会话已删 / 主进程忙）都会落到这里。
 * 调用方据此显示失败文案，而不是画一张空清单——空清单会被读成「没有上下文可带」，
 * 那是另一个意思。
 */
export async function fetchSeedPreview(sourceSessionId: string): Promise<ChatSeedPreviewResult | null> {
  try {
    return await window.deva.chat.seedPreview({ sourceSessionId })
  } catch {
    return null
  }
}

/**
 * 把派发结果回给主进程（`chat:dispatch-response`）。
 *
 * 失败不抛：这条回执的意义是「别让模型挂着」，本机调用失败也没有第二种补救手段。
 * 静默失败比把卡片打崩更可取——用户看到卡已收起、原对话可继续。
 */
export async function respondDispatch(r: DispatchResponse): Promise<void> {
  try {
    await window.deva.chat.respondDispatch(r)
  } catch {
    // 见上：回执失败没有可用的补救路径，不打断界面。
  }
}
