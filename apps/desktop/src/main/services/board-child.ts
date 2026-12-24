import { BOARD_COLUMN_ORDER, effectiveCardType, type BoardCard, type BoardWriteResult } from '../../shared/board-protocol'
import {
  cache,
  DEFAULT_PROJECT_ID,
  isClosed,
  isDiscarded,
  persist,
  writableCard,
  writeFailedText,
  type BoardClaimSource,
  touchClaim
} from './board-store'
/* 工作项结算的纯函数在 `shared/board-gates.ts`（#77 · A9 搬过去，这边转出）；
   `aggregateParentAction` 仍要调 `liveChildren` / `isChildSettled`，所以同时 import。 */
import { draftNotConfirmed, draftNotConfirmedMessage, closedParentMessage, isChildSettled, liveChildren } from './board-gates'
import { noCardHint } from './board-nocard'

/**
 * 看板 · 工作项与归属（主进程）：工作项状态 / 搁置 / 改归属的写入口。
 *
 * **不是 AI 专属**：`board_child_state` 工具（AI）与 `taskboard:child-state` / `taskboard:assign-child`
 * （人工 IPC，`board-ipc.ts`）都调本模块；区别只在认领来源（`claimFrom`），校验只有这一份。
 *
 * ## 管什么，不管什么
 *
 * 只管三个字段里的两个（协议 `board-protocol.ts:671` 起的「工作项（parentId 链）」一节）：
 *
 * | 字段 | 这里管吗 | 为什么 |
 * | --- | --- | --- |
 * | `childState` | **管** | 工作项是 AI 拆的工作项，状态随它干活推进 |
 * | `shelvedAt` | **管** | 「这个先不做」与拆卡同源，都是 AI 的判断 |
 * | `childOrder` | **不管** | 顺序由拆解时定；且列内排序只当看的（不用它做排序依据） |
 * | `milestones` | **不管** | 归 `board-milestone.ts`：里程碑是 AI 回刷的进展事件（`.deva/art/article.md:129`），与本模块的「工作项状态」是两件事，各有自己的写入口 |
 *
 * ## 搁置与状态的联合判断只在这一处
 *
 * 协议明确要求（`shelvedAt` 的注释）：「判断能不能改不能只看 `state`，必须同时看这个标记是否为空。
 * 这类联合判断集中在一处（写入侧一个闸门），不要散到各处。」
 *
 * 所以 `setChildState` 里先判 `shelvedAt`，而**搁置本身不动 `childState`**——
 * 用户当场指出过：「工作项的上一个状态要记住，不然之前是已完成、变成搁置的话，
 * 后续还保留这张卡怎么还原状态」。界面显示「已搁置（原：已完成）」，那个「原」读的就是这里。
 *
 * ## 只有一层，且上一层必须是归类
 *
 * 协议：工作项自己不许再有工作项。**判据在两个写入入口**：`board-card.ts` 的 `createCard`（建工作项）
 * 与本模块的 `assignChild`（挂入归类）——`parentId` 指向的卡自己必须没有 `parentId`，且
 * `effectiveCardType` 必须是 `'category'`。改状态 / 搁置只处理「已经是工作项的卡」，不碰归属。
 */

/** 四态。与 `board-normalize.ts` 的 `CHILD_STATES` 同一组值（那份是读盘白名单）。 */
export type BoardChildState = NonNullable<BoardCard['childState']>

const CHILD_STATES: readonly string[] = ['pending', 'doing', 'done', 'dropped']

/**
 * 父子互锁（#150）：工作项的归属归类已结项时，不许再改这张工作项的状态 / 搁置 / 归属。
 *
 * 为什么拦：归类结项 = 把它下面的事一并埋进历史（结项门要求工作项先结算完）；结项后还能
 * 偷偷往工作项里写状态，已结项的归类就会和它名下的事实对不上。要改先重开归类。
 *
 * 返回拒绝结果；归类没结项 / 找不到归类 / 归类在回收站（整张归类的历史已丢，不归这条管）时返回 null。
 * 谓词与文案取自 `shared/board-gates.ts` 的 `closedParentMessage`，与 `dev-mock` 预览同一份。
 */
function closedParentReject(c: BoardCard): BoardWriteResult<BoardCard> | null {
  const message = closedParentMessage(c, c.parentId ? cache.get(c.parentId) : undefined)
  if (!message) return null
  return { ok: false, reason: 'invalid', message, card: c }
}

/**
 * 改工作项状态。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 / 在回收站里 → `invalid`（走 `writableCard`，与其它写入口同口径）。
 *  - **不是工作项（`parentId` 为空）→ `invalid`**：归类没有「工作项状态」这回事
 *    （协议：归类不读 `childState`），写上去只会让数据里多一个谁也不看的字段。
 *  - **已搁置 → `invalid`**，提示先解冻。不静默放行：搁置是「这个先不做」，
 *    此时推进状态等于推翻那个决定，而且界面此时不显示状态编辑入口。
 *  - `state` 不在四态里 → `invalid`，不回落（写错一个状态会让「做完了」看起来像「没开始」）。
 *  - 改成同一个状态：**照常成功并刷 `updatedAt`**（幂等，不报错——AI 反复确认同一件事很常见）；
 *    IPC 层对同值调用不发通知（`board-ipc.ts` 的 `childStateNoop`），不唤醒 AI。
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
      message: '这张卡不是工作项（没有 parentId），它没有「工作项状态」；归类的进度在列上',
      card: c
    }
  }
  /*
   * **草稿卡不许改工作状态**（2026-12-17，与换列同一条口径）。
   *
   * 草稿还没被人确认成立，就没有「做到哪一步」可言；允许改它等于换一条路把未确认的工作
   * 算成在办，进度统计与结项门（`closeoutItemGaps`）都会跟着被污染。
   * 判断与文案都取自 `shared/board-gates.ts`，与换列那条共用一份，避免两处漂移。
   */
  if (draftNotConfirmed(c, [...cache.values()].some((x) => x.parentId === c.id))) {
    return { ok: false, reason: 'forbidden', message: draftNotConfirmedMessage(c), card: c }
  }
  const lockedParent = closedParentReject(c)
  if (lockedParent) return lockedParent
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
      message: `这张工作项已搁置（${new Date(c.shelvedAt).toLocaleString()}），先解冻再改状态`,
      card: c
    }
  }
  c.childState = state
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '改工作项状态')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 搁置 / 解冻一张工作项。
 *
 * `shelved = true` 加时间戳，`false` 清掉它。**`childState` 一个字都不动**（理由见文件头）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 / 回收站 → `invalid`。
 *  - 不是工作项 → `invalid`（同 `setChildState`）。
 *  - 重复搁置 / 重复解冻：**不刷新时间戳、不报错**（幂等）。重复搁置刷新时间会让
 *    「搁置了多久」变成「最后一次点它是什么时候」，那个数字就没意义了。IPC 层对这类空操作
 *    也不发通知（`board-ipc.ts` 的 `childStateNoop`）。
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
    return { ok: false, reason: 'invalid', message: '这张卡不是工作项（没有 parentId），不能搁置', card: c }
  }
  const lockedParent = closedParentReject(c)
  if (lockedParent) return lockedParent
  const isShelved = typeof c.shelvedAt === 'number' && c.shelvedAt > 0
  if (isShelved === shelved) {
    /* 幂等：目标状态已经成立，不刷新时间戳（见上方注释），也不落盘。 */
    return { ok: true, card: c }
  }
  if (shelved) c.shelvedAt = Date.now()
  else delete c.shelvedAt
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, shelved ? '搁置工作项' : '解冻工作项')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 改归属：把一张卡挂到某个归类下，或从归类里摘出来（改 `parentId`）。
 *
 * 这是「挂入 / 移出归类」的**唯一**写入口：界面的拖进拖出、多选挂卡、解散归类、
 * 建工作项后的第二步都走它（`board-ipc.ts` 的 `taskboard:assign-child`）。
 *
 * ## 移出（`parentId` 为空）
 *
 * 清掉工作项专属字段 `parentId` / `childOrder` / `childState` / `shelvedAt`，**`draft` 不动**：
 * 它是从归类继承来的，摘出只表示「不再属于这个归类」，不是「这张卡成立」——转正是人的动作
 * （`confirmDraft`），不能顺手替用户做。本来就不在任何归类下 → 幂等返回，不落盘。
 *
 * ## 挂入（`parentId` 非空）
 *
 * 与 `createCard` 的建工作项同一套约束，外加「这张卡自己是归类时不许再挂」：
 *  - 归类必须存在、不能是自己、**归类本身不能是工作项**（只准一层，同 `createCard`）；
 *  - 归类已结项 / 在回收站 → `invalid`（与 `createCard` 对齐：往历史里加内容、挂上去也看不见）；
 *  - **上一层必须是归类**（`effectiveCardType`）：显式 `item` 即使有工作项也拒（否则造出「工作项上再挂工作项」），
 *    老卡（无 `cardType`、有工作项）推断为 category 照常通过；
 *  - **归类是草稿 → `forbidden`**：草稿归类还没被确认，挂进去的卡会跟着它一起藏在草稿开关后面
 *    （开关关着时整个归类不显示）。先让用户确认那张归类再挂；
 *  - 自己名下已有工作项，或显式 `cardType === 'category'` → `invalid`：挂过去会造出三层，
 *    而且「归类」与「工作项」两种身份同时成立，界面上没法解释；
 *  - **跨项目 → `invalid`**：工作项只出现在归类所属项目的归类视图里（`childrenOf` 按项目过滤），
 *    挂到别的项目等于让它从界面上消失；
 *  - `childOrder` 追加在现有兄弟末尾（`childOrder ?? seq` 最大值 + 1，与 `createCard` 同口径）；
 *  - `childState` 缺省 `pending`；从别的归类搬来时保留原状态（搬家不该把「做完了」变回「没开始」）；
 *  - **`draft` 一律不动**：挂入只表示「归这个归类管」，不代表「这张卡成立」（见下）；
 *  - **已在同一归类下 → 幂等返回、不重排**（重复点击 / 重试不该把卡片挪到末尾）；
 *  - `column` 不动：工作项在归类详情里按 `column` 显示所在阶段（阶段轨道 / 行内阶段徽标），
 *    挂入时保持原值，不跟着归类改（只有 `createCard` 建工作项才继承归类的列）。
 */
export function assignChild(
  cardId: string,
  parentId: string | null | undefined,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const pid = typeof parentId === 'string' ? parentId.trim() : ''
  /* 互锁（#150）：从已结项归类里摘出 / 搬到别的归类也算改写这张工作项，同样要重开归类。 */
  const lockedParent = closedParentReject(c)
  if (lockedParent) return lockedParent

  if (!pid) {
    if (!c.parentId) return { ok: true, card: c }
    delete c.parentId
    delete c.childOrder
    delete c.childState
    delete c.shelvedAt
    c.updatedAt = Date.now()
    touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '移出归类')
    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
    }
    return { ok: true, card: c }
  }

  if (c.parentId === pid) return { ok: true, card: c }

  const parent = cache.get(pid)
  if (!parent) return { ok: false, reason: 'invalid', message: `归类不存在：${pid}\n${noCardHint()}`, card: c }
  if (parent.id === c.id) {
    return { ok: false, reason: 'invalid', message: '不能把一张卡挂到它自己下面', card: c }
  }
  if (parent.parentId === c.id) {
    return { ok: false, reason: 'invalid', message: `归类 ${pid} 是这张卡自己的工作项，不能挂到它下面（会造出环）`, card: c }
  }
  if (parent.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: `归类 ${pid} 自己就是工作项，工作项不许再有工作项（只准一层）`,
      card: c
    }
  }
  if (isClosed(parent)) {
    return { ok: false, reason: 'invalid', message: `归类 ${pid} 已结项，不能再往它下面挂卡`, card: c }
  }
  if (isDiscarded(parent)) {
    return { ok: false, reason: 'invalid', message: `归类 ${pid} 在回收站里，先恢复再挂卡`, card: c }
  }
  const parentHasChildren = [...cache.values()].some((x) => x.parentId === parent.id)
  if (effectiveCardType(parent, parentHasChildren) !== 'category') {
    return { ok: false, reason: 'invalid', message: `${pid} 不是归类：工作项只能挂在归类下（只准一层，工作项上不能再挂工作项）`, card: c }
  }
  const parentDraft = parent.draft === true
  if (parentDraft) {
    return { ok: false, reason: 'forbidden', message: '这张归类还是草稿，先确认它再往里挂', card: c }
  }
  const hasChildren = [...cache.values()].some((x) => x.parentId === c.id)
  if (hasChildren || effectiveCardType(c, hasChildren) === 'category') {
    return {
      ok: false,
      reason: 'invalid',
      message: '这张卡自己是归类（名下已有工作项），不能再挂到别的归类下',
      card: c
    }
  }
  const projectOf = (x: BoardCard): string =>
    typeof x.projectId === 'string' && x.projectId.trim() ? x.projectId.trim() : DEFAULT_PROJECT_ID
  if (projectOf(parent) !== projectOf(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `不能跨项目挂：这张卡属于 ${projectOf(c)}，归类属于 ${projectOf(parent)}`,
      card: c
    }
  }

  c.parentId = pid
  c.childOrder =
    [...cache.values()]
      .filter((x) => x.parentId === pid && x.id !== c.id)
      .reduce((max, x) => Math.max(max, x.childOrder ?? x.seq), 0) + 1
  c.childState = c.childState ?? 'pending'
  /* **不改 `draft`**（用户 2026-12-17 拍板「工作项恒草稿、人确认才成立」）：
     挂入只表示「这张卡归这个归类管」，不是「这张卡成立」。以前这里把挂入的卡转正
     （`draft = parent.draft`），等于给 AI 留了一条绕过确认门的路——建一张草稿卡再挂进正式归类，
     卡就被自动转正了。现在草稿卡挂进去仍是草稿，正式卡挂进去仍正式（不动存量状态）。 */
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '挂到归类')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

// ── 归类聚合（决策 C）────────────────────────────────────────────────────────


/** 归类该做什么：只有两件（决策 C），其余一律 `null`（不打扰）。 */
export type ParentAggregate =
  | { kind: 'advance'; target: 'building'; basis: string }
  | { kind: 'closeout'; basis: string }
  | null

/**
 * 归类聚合：**纯函数**，只读入参，不碰盘。
 *
 * 规则（方案 `notes/proposed/2026-12-06-board-conversation-sync.md` 的「父子聚合规则」）：
 *
 * | 工作项状态 | 归类当前 | 结果 |
 * | --- | --- | --- |
 * | 有 `doing`，或部分已结算 | 早于 building | `advance` → building |
 * | 全部 `done` / `dropped` | building | `closeout` |
 * | 全部 `done` / `dropped` | 早于 building | `advance` → building（先推进，下轮再结项） |
 * | 其余（全 pending、归类已到 building 但还有没做完的 …） | — | `null` |
 *
 * 边界：
 *  - **草稿归类不聚合**：草稿还没成真卡，推它等于替用户确认；工作项是草稿同理（草稿也不聚合）。
 *  - **归类已结项 / 在回收站** → `null`。
 *  - **一张活工作项都没有** → `null`（归类是分类容器，没装东西就没什么可跟的）。
 *  - 归类在 `cancel`（列序 -1）→ `null`，不猜方向。
 *
 * 为什么目标列固定 `building` 而不是逐格推：决策 B——归类是**汇总**，用户点一次就该到位；
 * 逐格会弹三次卡。`resolveAdvance` 以 `confirmed` 身份写盘（用户在确认卡上拍板，等同本人决定）。
 */
export function aggregateParentAction(
  parent: BoardCard,
  cards: readonly BoardCard[]
): ParentAggregate {
  if (parent.draft) return null
  if (isClosed(parent) || isDiscarded(parent)) return null
  const children = liveChildren(parent.id, cards)
  if (children.length === 0) return null
  const beforeBuilding =
    BOARD_COLUMN_ORDER.indexOf(parent.column) >= 0 &&
    BOARD_COLUMN_ORDER.indexOf('building') > BOARD_COLUMN_ORDER.indexOf(parent.column)
  const unsettled = children.filter((c) => !isChildSettled(c))
  /*
   * 归类卡（#51）：不占列、不接受列推进——工作项进度只汇集到「全部结算 → 提议结项」这一件事上，
   * 且结项不再要求 `parent.column === 'building'`（旧卡卡根本不在列里）。
   */
  const isCategory = effectiveCardType(parent, cards.some((c) => c.parentId === parent.id)) === 'category'
  if (isCategory) {
    return unsettled.length === 0 ? { kind: 'closeout', basis: '工作项已全部完成' } : null
  }
  if (unsettled.length === 0) {
    if (parent.column === 'building') return { kind: 'closeout', basis: '工作项已全部完成' }
    if (beforeBuilding) return { kind: 'advance', target: 'building', basis: '工作项已全部完成' }
    return null
  }
  if (!beforeBuilding) return null
  const anyDoing = children.some((c) => c.childState === 'doing')
  const anySettled = children.length !== unsettled.length
  if (anyDoing) return { kind: 'advance', target: 'building', basis: '工作项已经开始做了' }
  if (anySettled) return { kind: 'advance', target: 'building', basis: '工作项部分完成' }
  return null
}

/**
 * 工作项状态的指纹：任一工作项的状态 / 搁置 / 结项 / 回收桶变了，指纹就变。
 *
 * 用途只有一个——**去重**（决策 C）：「同目标档只弹一次；用户点『先不动』后不再自动弹，
 * 除非工作项状态再变」。按指纹判，天然覆盖了「held 之后」：用户没理那张卡时指纹不变，
 * 所以不会重复弹；他真推了工作项，指纹一变就允许再弹一次。
 *
 * 故意**不读边车的 `held`**：那个状态在会话侧，工具层读不到，而且「用户点了先不动」与
 * 「用户直接无视」对归类来说是一回事——都不该催第二遍。
 */
export function childrenSignature(parentId: string, cards: readonly BoardCard[]): string {
  return cards
    .filter((c) => c.parentId === parentId)
    .map(
      (c) =>
        `${c.id}:${c.childState ?? '-'}:${c.shelvedAt ?? 0}:${c.closedAt ?? 0}:${c.discardedAt ?? 0}`
    )
    .sort()
    .join('|')
}

/**
 * 本进程内「已提示过的目标档」。
 *
 * 只活在内存里（不落盘、不加 `board.json` 字段）：这是一次性去重，重启后最多再弹一次，
 * 比往协议里塞一个跨版本要迁移的字段划算。键是归类 id，值是「目标档 + 那次提示时的指纹」。
 */
const prompted = new Map<string, string>()

/** 该不该为这张归类弹卡：同目标档 + 同指纹只放行一次。 */
export function shouldPromptParent(parentId: string, target: string, signature: string): boolean {
  const key = `${target}|${signature}`
  if (prompted.get(parentId) === key) return false
  prompted.set(parentId, key)
  return true
}

/** 清空去重记忆（判据用：每个用例都要从「没提示过」开始）。 */
export function resetPromptMemo(): void {
  prompted.clear()
}

// 结项准入 `closeoutGate` 与工作项结算的纯函数（`isChildSettled` / `liveChildren` / `unsettledChildren`）
// 已搬进 `shared/board-gates.ts`（#77 · A9），让 dev-mock 预览与主进程共用同一份判定。
// 这里原样转出，旧 import 路径（`./board-child`、`board.ts` 的转导出）与 export 名都不变。
export { closeoutGate, isChildSettled, liveChildren, unsettledChildren } from './board-gates'
