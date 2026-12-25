/**
 * 收尾步思考的锚点（#195）：没有工具调用的最终回答那一步，思考没有 tool_use id 可作键，
 * 就按「最终回答正文」算一个稳定锚点（sha1 前 16 位，照 `listing.ts` 的 `digestOf` 既有写法）。
 *
 * 写入方是 `agent-loop.ts` 的 `commitStep`（`StoredSession.thinkingTail[anchor] = 思考全文`），
 * 读方是 `views.ts` 的 `toWebMessages`（按同一函数重算锚点去查）——两边必须用同一份实现，
 * 各写一遍必然漂移（trim 与否、截取长度差一点就对不上）。
 *
 * **已知代价**：同一会话里出现两条逐字相同的最终回答时（例如两次都只回「好的」），
 * 后者会覆盖前者的思考，两条展开看到同一段。要彻底消除得给消息本身一个稳定 id，
 * 那要动 `messages` 形状（模型上下文的真源），不做。
 */
import { createHash } from 'node:crypto'

/** 最终回答正文 → 思考边车的键。输入先 trim（投影侧拼段后也会 trim，两侧一致）。 */
export function thinkingTailAnchor(text: string): string {
  return createHash('sha1').update(text.trim()).digest('hex').slice(0, 16)
}
