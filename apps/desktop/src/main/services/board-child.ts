import { type BoardCard, type BoardWriteResult } from '../../shared/board-protocol'
import { persist, writableCard, type BoardClaimSource, touchClaim } from './board-store'

/**
 * 看板 · 子卡状态（主进程）：**AI 专属的写入口**。
 *
 * ## 管什么，不管什么
 *
 * 只管三个字段里的两个（协议 `board-protocol.ts:671` 起的「子卡（parentId 链）」一节）：
 *
 * | 字段 | 这里管吗 | 为什么 |
 * | --- | --- | --- |
 * | `childState` | **管** | 子卡是 AI 拆的工作项，状态随它干活推进 |
 * | `shelvedAt` | **管** | 「这个先不做」与拆卡同源，都是 AI 的判断 |
 * | `childOrder` | **不管** | 顺序由拆解时定；且列内排序只当看的（不用它做排序依据） |
 * | `milestones` | **不管** | 归 `board-milestone.ts`：里程碑是 AI 回刷的进展事件（`.deva/art/article.md:129`），与本模块的「子卡状态」是两件事，各有自己的写入口 |
 *
 * ## 搁置与状态的联合判断只在这一处
 *
 * 协议明确要求（`shelvedAt` 的注释）：「判断能不能改不能只看 `state`，必须同时看这个标记是否为空。
 * 这类联合判断集中在一处（写入侧一个闸门），不要散到各处。」
 *
 * 所以 `setChildState` 里先判 `shelvedAt`，而**搁置本身不动 `childState`**——
 * 用户当场指出过：「子卡的上一个状态要记住，不然之前是已完成、变成搁置的话，
 * 后续还保留这张卡怎么还原状态」。界面显示「已搁置（原：已完成）」，那个「原」读的就是这里。
 *
 * ## 只有一层
 *
 * 协议：子卡自己不许再有子卡。**那条判据在建卡侧**（`board-card.ts` 的 `createCard`：
 * `parentId` 指向的卡自己必须没有 `parentId`，否则 `invalid`）——不在这里，
 * 因为这里根本不涉及「建」这件事。所以本模块只处理「已经是子卡的卡」，不做这层校验。
 * 将来若加「子卡转父卡」这类入口，判据同样加在**那个入口**上，别往这里堆。
 */

/** 四态。与 `board-normalize.ts` 的 `CHILD_STATES` 同一组值（那份是读盘白名单）。 */
export type BoardChildState = NonNullable<BoardCard['childState']>

const CHILD_STATES: readonly string[] = ['pending', 'doing', 'done', 'dropped']

/**
 * 改子卡状态。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 / 在回收站里 → `invalid`（走 `writableCard`，与其它写入口同口径）。
 *  - **不是子卡（`parentId` 为空）→ `invalid`**：父卡没有「子卡状态」这回事
 *    （协议：父卡不读 `childState`），写上去只会让数据里多一个谁也不看的字段。
 *  - **已搁置 → `invalid`**，提示先解冻。不静默放行：搁置是「这个先不做」，
 *    此时推进状态等于推翻那个决定，而且界面此时不显示状态编辑入口。
 *  - `state` 不在四态里 → `invalid`，不回落（写错一个状态会让「做完了」看起来像「没开始」）。
 *  - 改成同一个状态：**照常成功并刷 `updatedAt`**（幂等，不报错——AI 反复确认同一件事很常见）。
 */
export function setChildState(
  cardId: string,
  state: BoardChildState,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!c.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: '这张卡不是子卡（没有 parentId），它没有「子卡状态」；父卡的进度在列上',
      card: c
    }
  }
  if (!CHILD_STATES.includes(state)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `状态只能是 pending / doing / done / dropped 之一，收到：${String(state)}`,
      card: c
    }
  }
  if (typeof c.shelvedAt === 'number' && c.shelvedAt > 0) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张子卡已搁置（${new Date(c.shelvedAt).toLocaleString()}），先解冻再改状态`,
      card: c
    }
  }
  c.childState = state
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '改子卡状态')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 搁置 / 解冻一张子卡。
 *
 * `shelved = true` 加时间戳，`false` 清掉它。**`childState` 一个字都不动**（理由见文件头）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 / 回收站 → `invalid`。
 *  - 不是子卡 → `invalid`（同 `setChildState`）。
 *  - 重复搁置 / 重复解冻：**不刷新时间戳、不报错**（幂等）。重复搁置刷新时间会让
 *    「搁置了多久」变成「最后一次点它是什么时候」，那个数字就没意义了。
 *  - **已结算（done / dropped）也能搁置**：那正是「做完了但这个先不推进」的语义，
 *    状态被保留着，解冻后照旧。
 */
export function setChildShelved(
  cardId: string,
  shelved: boolean,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!c.parentId) {
    return { ok: false, reason: 'invalid', message: '这张卡不是子卡（没有 parentId），不能搁置', card: c }
  }
  const isShelved = typeof c.shelvedAt === 'number' && c.shelvedAt > 0
  if (isShelved === shelved) {
    /* 幂等：目标状态已经成立，不刷新时间戳（见上方注释），也不落盘。 */
    return { ok: true, card: c }
  }
  if (shelved) c.shelvedAt = Date.now()
  else delete c.shelvedAt
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, shelved ? '搁置子卡' : '解冻子卡')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}
