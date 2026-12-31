import type { PendingCard, SessionLiveState } from '../store/chat'

/**
 * 「最近事项」入口徽标**什么时候重取**的签名（`useItemsOverview` 的第二参）。
 *
 * 为什么不是「有没有会话在流式输出」这一个布尔（#76 独立验收 D1 / D2 两处失败）：
 *
 * - **D1 并发第二个回合开始**：第一个会话还在跑时布尔一直是 `true`，第二个回合开始不翻布尔 → 不重取，
 *   入口徽标停在旧数（协议已把第二个在跑会话算进「正在做」）。
 * - **D2 待决请求出现**：回合开始翻转时重取，那一刻会话算「在跑」，协议把它计进正在做；随后
 *   `ask_user` / `exit_plan` / `mount_workspace` / `offer_dispatch` 挂起（主进程 `pendingAsk` /
 *   `pendingPlan` / `pendingMount` / `pendingDispatch`），协议把该会话**整条排除**、徽标 -1，
 *   渲染层却没触发重取 → 入口徽标多算 1，打开面板再关才回正。
 *
 * 所以签名取三段「主进程总览口径会跟着变」的事实：
 *
 * 1. **在跑会话 id 集合**（`sessionStates[*].streaming`）：任一回合开始 / 结束都换签名，含并发第二个开始。
 * 2. **交互卡待决条目**（`pendingCards` 的 `sessionId:kind#key`）：ask / plan / mount 出现 / 消失 / 换卡都换。
 * 3. **派发卡待决条目**（`pendingDispatchCards` 的 `sessionId:key`）：模型提议派发（`dispatch_request`）
 *    单独一份，理由见 `store/chat.tsx` 里那个 state 的注释（不塞进 `pendingCards`，免得成员对话多画一张卡）。
 *
 * 故意**不**纳入 `unread` / `attention` / `startedAt`：它们在流式输出期间每帧都可能变，而总览口径
 * 不跟着变——纳入只会让每次事件都多读一遍盘（`items:overview` 要逐个读会话清单文件）。
 */
export function overviewTriggerOf(
  sessionStates: Record<string, Pick<SessionLiveState, 'streaming'>>,
  pendingCards: Record<string, readonly Pick<PendingCard, 'kind' | 'key'>[]>,
  pendingDispatchCards: Record<string, readonly string[]>
): string {
  const streaming = Object.keys(sessionStates)
    .filter((id) => sessionStates[id]?.streaming)
    .sort()
  const pending = Object.keys(pendingCards)
    .filter((id) => (pendingCards[id]?.length ?? 0) > 0)
    .map((id) => `${id}:${(pendingCards[id] ?? []).map((c) => `${c.kind}#${c.key}`).sort().join(',')}`)
    .sort()
  const dispatch = Object.keys(pendingDispatchCards)
    .filter((id) => (pendingDispatchCards[id]?.length ?? 0) > 0)
    .map((id) => `${id}:${[...(pendingDispatchCards[id] ?? [])].sort().join(',')}`)
    .sort()
  return `streaming:${streaming.join(',')}|pending:${pending.join(';')}|dispatch:${dispatch.join(';')}`
}
