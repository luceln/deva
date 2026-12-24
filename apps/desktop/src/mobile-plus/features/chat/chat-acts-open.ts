/**
 * 从输入框的 `/rewind` 指令唤出回滚面板（`ChatActs`）：`ChatActs` 的开关是组件内部状态，
 * 而指令在 `PlusComposer` 的 `submit` 里判定（普通函数），两边用一个模块级订阅接通。
 * 只有当前这个会话的 `ChatActs` 认（sid 对不上忽略）；面板没挂（没有 chatAct 能力）时没人订阅，什么也不发生。
 */
export type ActsOpenView = 'menu' | 'rewind'

const subs = new Set<(sid: string, view: ActsOpenView) => void>()

export function requestChatActs(sid: string, view: ActsOpenView = 'menu'): void {
  for (const cb of [...subs]) cb(sid, view)
}

export function subscribeChatActs(cb: (sid: string, view: ActsOpenView) => void): () => void {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}
