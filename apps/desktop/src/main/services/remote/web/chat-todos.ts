import type { TodoState } from '../../../../shared/chat-protocol'
import type { WebServerFrame } from '../../../../shared/remote-web'

/**
 * 手机端 plus 扩展：某会话的待办清单状态（#121，`plus_chat_todos`）。
 *
 * 待办清单（todo_write 的派生物）在 PC 端走 `todos` / `todo_done` 会话事件进胶囊。手机端没有那条事件通道，
 * 改由这里把状态变化折成 `plus_chat_todos` 帧（`{ sid, state }` 整份替换，不按显示档位过滤）。
 *
 * **状态变化才发**：按 `JSON.stringify(state)` 记上次发出的指纹，指纹没变不发（同一会话只推差异）。
 * 广播给所有已认证连接（与 `plus_members` / `plus_requests` 同口径）——帧自带 sid，手机按 sid 取用。
 */

type TodosFrame = Extract<WebServerFrame, { t: 'plus_chat_todos' }>

export class ChatTodosHub {
  /** 会话 id → 上次发出状态的指纹。 */
  private readonly last = new Map<string, string>()

  constructor(private readonly broadcast: (frame: TodosFrame) => void) {}

  /**
   * 记下一个会话的清单状态：与上次发出的不同才广播 `plus_chat_todos`。
   * 返回是否真的发了帧（判据 / 调试用）。
   */
  note(sid: string, state: TodoState): boolean {
    const sig = JSON.stringify(state)
    if (this.last.get(sid) === sig) return false
    this.last.set(sid, sig)
    this.broadcast({ t: 'plus_chat_todos', sid, state })
    return true
  }

  /** 会话被删：忘掉它的指纹（下次同 id 重建时按新状态发）。 */
  forget(sid: string): void {
    this.last.delete(sid)
  }

  clear(): void {
    this.last.clear()
  }
}
