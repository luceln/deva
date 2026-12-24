import type { PendingInsertInfo } from '../../../../shared/chat-protocol'
import type { WebServerFrame } from '../../../../shared/remote-web'

/**
 * 手机端 plus 扩展：某会话待送达的插入消息（#121 阶段 2，`plus_chat_inserts`）。
 *
 * 回合进行中插进队列的消息在 PC 端走 `inserts` / `inserts_returned` 会话事件（见 `chat-turns.ts` 的
 * `pendingInserts` / `emitInserts`）。手机端没有那条事件通道，改由这里把 `inserts` 事件折成
 * `plus_chat_inserts` 帧（`{ sid, pending }` 整份快照，空数组 = 没有待送达，不按显示档位过滤）。
 *
 * **状态变化才发**：按 `JSON.stringify(pending)` 记上次发出的指纹，指纹没变不发（同一会话只推差异）。
 * 广播给所有已认证连接（与 `plus_chat_todos` 同口径）——帧自带 sid，手机按 sid 取用；打开会话 / 重连拉
 * 历史时由适配器直接读快照补发（`snapshot(sid)`）。
 *
 * `inserts_returned`（回合被停止 / 出错时未送达的插入退回输入框）是**一次性事件**，不进这里、也不重放。
 */

type InsertsFrame = Extract<WebServerFrame, { t: 'plus_chat_inserts' }>

export class ChatInsertsHub {
  /** 会话 id → 上次发出快照的指纹。 */
  private readonly last = new Map<string, string>()
  /** 会话 id → 当前待送达的插入消息（打开会话补发用）。 */
  private readonly now = new Map<string, PendingInsertInfo[]>()

  constructor(private readonly broadcast: (frame: InsertsFrame) => void) {}

  /**
   * 记下一个会话待送达的插入消息：与上次发出的不同才广播 `plus_chat_inserts`。
   * 返回是否真的发了帧（判据 / 调试用）。
   */
  note(sid: string, pending: PendingInsertInfo[]): boolean {
    const sig = JSON.stringify(pending)
    if (this.last.get(sid) === sig) return false
    this.last.set(sid, sig)
    this.now.set(sid, pending)
    this.broadcast({ t: 'plus_chat_inserts', sid, pending })
    return true
  }

  /** 某会话当前待送达的插入消息（没收到过事件时为空数组）。打开会话 / 重连时补发用。 */
  snapshot(sid: string): PendingInsertInfo[] {
    return this.now.get(sid) ?? []
  }

  /** 会话被删 / 停用：忘掉它的指纹与快照（下次同 id 重建时按新状态发）。 */
  forget(sid: string): void {
    this.last.delete(sid)
    this.now.delete(sid)
  }

  clear(): void {
    this.last.clear()
    this.now.clear()
  }
}
