import type { BoardCard, BoardCloseoutValues, BoardWriteResult } from '../../shared/board-protocol'
import { closeoutCard } from './board-card'
import { ensureTestCheck } from './board-checks'
import { reflowCloseoutToMemory } from './board-closeout-memory'

/**
 * 结项 + 测试门 + 结项回流（`taskboard:closeout` 与手机端 `plus_act` 的 `closeout` 共用一份）。
 *
 * 从 `board-ipc.ts` 的 `taskboard:closeout` 回调里原样搬出来的，理由是手机端写操作也要走同一条
 * 结项路径（`board-ipc.ts` 已超 800 行硬线，不再往里追加）；两条通道各写一份的话，漏掉
 * `ensureTestCheck` 就等于给测试门留了绕过口。
 */
export async function closeoutWithTestGate(
  cardId: string,
  values: BoardCloseoutValues
): Promise<BoardWriteResult<BoardCard>> {
  /*
   * #58 测试门：结项前服务层自动跑一次卡上的测试命令（已有未过期的通过结果则复用）。
   * 测试门失败时 `closeoutCard` 里的 `closeoutGate` 会拒；这里先跑是为了让「测试刚跑完、
   * 结果已落卡」与「结项判定」之间没有空隙，且人类 / 旧脚本 / 强推 / 手机路径都绕不过。
   */
  await ensureTestCheck(cardId)
  const r = closeoutCard(cardId, values)
  /*
   * 结项成功后让 AI 把 `improve1`/`improve2` 写进项目记忆（P0 回流）。
   *
   * **放在通道层而不是 `closeoutCard` 里**：`closeoutCard` 是纯领域写操作，不该知道
   * 「会话 / 通知」这些概念；方案也明确「不改 `closeoutCard`」。这与人指派成功后
   * `board-claim.ts` 调 `notifyBoardClaim` 是同一个形状：写成功 → 通知相关会话。
   *
   * **只认 `r.ok`**：`write-failed` 时内存已标结项、卡已从列表消失，但磁盘没写成。
   * 那种情况下仍要发通知吗？发——`closeout` 内容在内存里是完整的，AI 该写的经验
   * 不会因为一次写盘失败而不同；而没发的话，用户重开应用会发现卡还在、但 AI 早已
   * 错过了唯一一次「结项那一刻」的提醒。所以判 `ok || write-failed`，与界面的
   * 「未保存」提示并存，互不影响。
   */
  if (r.ok || r.reason === 'write-failed') {
    const card = r.card
    if (card) {
      try {
        /* 不 await：结项结果立刻返回界面，回流在后台跑（失败只 warn，不影响结项）。 */
        reflowCloseoutToMemory(card)
      } catch (err) {
        /* 回流失败绝不能影响结项本身：结项已经是终态，回流只是附加值。 */
        console.warn(`[board] 结项回流失败（卡 ${card.id}）：${(err as Error)?.message ?? err}`)
      }
    }
  }
  return r
}
