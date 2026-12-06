/**
 * 会话历史的改写锁：回合进行中 / 手动压缩中 / 回滚撤销中。
 *
 * 单独成模块只为不引依赖：`chat-store` 要在载入、接管磁盘内容时判断「这份历史此刻能不能动」，
 * 而 `chat-state` 本身依赖 `chat-store`（读会话、发事件），两边直接互引会成环。
 * 这里只有三个集合与一个判定，谁都能安全引用。
 */

/**
 * 正在跑回合的会话 → 其 turnId（主轮与定时任务都登记）。activeTurns 按 turnId 做键、查不到会话，
 * 回滚 / 撤销 / blob GC 据此判断「会话忙」而拒绝执行，免得与进行中的回合互相改写；
 * 渲染层打开会话时也据此接上进行中的回合（chat:attach-session）。
 */
export const busySessions = new Map<string, string>()

/** 正在手动压缩（/compact）的会话：期间不为后台任务通知起轮，免得与压缩同时改写 messages。 */
export const compacting = new Set<string>()

/** 正在执行回滚 / 撤销的会话：防同一会话的两次回滚交错，期间也不起轮。 */
export const rewinding = new Set<string>()

/**
 * 正在写「这一笔提议的处置结果」的会话（**窄锁**，决策 E 的段 1）。
 *
 * 守的不是 `messages`，而是**侧车 `reqproposals` 与 `board.json` 的同一次落定**：
 * 一条提议从「读到 `pending`」到「写成终态」之间不能插进第二次处置 —— 否则两次都按 `pending`
 * 起手，各自写一遍板（例如两次 `closeoutCard`，第二次撞「已经结项过」，用户看到一次莫名失败）。
 *
 * **它与 `historyLocked()` 是两件事，别合并**：`busySessions` 里的会话恰恰是用户最常点确认卡的
 * 时候（卡就是在那一轮里弹出来的），拿宽锁拦会造成「这一轮没跑完之前卡片点不动」——
 * 那是已经修过一次的缺陷（`req-resolve.ts` 入口锁的注释里有全过程）。
 *
 * 目前 `resolveReq` 整段是同步的，这个集合实际上只在「同一会话的处置重入」时才为真；
 * 它存在的意义是把「不许并发处置」写成结构（而不是靠「现在恰好没有 await」这个易碎事实）。
 */
export const proposalWriting = new Set<string>()

/**
 * 会话的历史正被改写：回合进行中、手动压缩中、回滚 / 撤销中。三者互斥，删轮也须等它们结束——
 * 回合一直往起轮时拿到的那个 messages 数组里追加，删轮 / 回滚会把 s.messages 换成新数组，交错的话
 * 落盘的是新数组，这一轮的输出就丢了。渲染层发起前也会检查，但挡不住主进程自己起的轮（定时任务、
 * 手机端消息、后台子智能体结束后的唤醒、成员交差），故以主进程这里为准。
 */
export function historyLocked(sessionId: string): boolean {
  return busySessions.has(sessionId) || compacting.has(sessionId) || rewinding.has(sessionId)
}
