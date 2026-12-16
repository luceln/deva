import { BOARD_COLUMN_ORDER, effectiveCardType, type BoardCard, type BoardWriteResult } from '../../shared/board-protocol'
import {
  cache,
  DEFAULT_PROJECT_ID,
  isClosed,
  isDiscarded,
  persist,
  writableCard,
  type BoardClaimSource,
  touchClaim
} from './board-store'
/* 结项条件判定与缺口提示共用 `board-gates.ts`（#51）；`missingCoreRecords` 只在那边用。 */
import { closeoutGateExempt, closeoutItemGaps } from './board-gates'
/* #58 测试门：与 `board_get` 缺口、只读 IPC 共用 `board-checks.ts` 的判定。 */
import { closeoutTestGap } from './board-checks'

/**
 * 看板 · 子卡与归属（主进程）：子卡状态 / 搁置 / 改归属的写入口。
 *
 * **不是 AI 专属**：`board_child_state` 工具（AI）与 `taskboard:child-state` / `taskboard:assign-child`
 * （人工 IPC，`board-ipc.ts`）都调本模块；区别只在认领来源（`claimFrom`），校验只有这一份。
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
 * ## 只有一层，且父卡必须是归类
 *
 * 协议：子卡自己不许再有子卡。**判据在两个写入入口**：`board-card.ts` 的 `createCard`（建子卡）
 * 与本模块的 `assignChild`（挂入归类）——`parentId` 指向的卡自己必须没有 `parentId`，且
 * `effectiveCardType` 必须是 `'category'`。改状态 / 搁置只处理「已经是子卡的卡」，不碰归属。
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

/**
 * 改归属：把一张卡挂到某个归类下，或从归类里摘出来（改 `parentId`）。
 *
 * 这是「挂入 / 移出归类」的**唯一**写入口：界面的拖进拖出、多选挂卡、解散归类、
 * 建子卡后的第二步都走它（`board-ipc.ts` 的 `taskboard:assign-child`）。
 *
 * ## 移出（`parentId` 为空）
 *
 * 清掉子卡专属字段 `parentId` / `childOrder` / `childState` / `shelvedAt`，**`draft` 不动**：
 * 它是从归类继承来的，摘出只表示「不再属于这个归类」，不是「这张卡成立」——转正是人的动作
 * （`confirmDraft`），不能顺手替用户做。本来就不在任何归类下 → 幂等返回，不落盘。
 *
 * ## 挂入（`parentId` 非空）
 *
 * 与 `createCard` 的建子卡同一套约束，外加「这张卡自己是归类时不许再挂」：
 *  - 父卡必须存在、不能是自己、**父卡本身不能是子卡**（只准一层，同 `createCard`）；
 *  - 父卡已结项 / 在回收站 → `invalid`（与 `createCard` 对齐：往历史里加内容、挂上去也看不见）；
 *  - **父卡必须是归类**（`effectiveCardType`）：显式 `item` 即使有子卡也拒（否则造出「工作项带子卡」），
 *    老父卡（无 `cardType`、有子卡）推断为 category 照常通过；
 *  - **父卡是草稿 → `forbidden`**：子卡 `draft` 跟随父卡，把一张正式卡挂进草稿归类会悄悄把它变草稿
 *    （草稿开关关着时从列里消失）。草稿转正是人的动作，不能借挂卡绕过；
 *  - 自己名下已有子卡，或显式 `cardType === 'category'` → `invalid`：挂过去会造出三层，
 *    而且「归类」与「子卡」两种身份同时成立，界面上没法解释；
 *  - **跨项目 → `invalid`**：子卡只出现在父卡所属项目的归类视图里（`childrenOf` 按项目过滤），
 *    挂到别的项目等于让它从界面上消失；
 *  - `childOrder` 追加在现有兄弟末尾（`childOrder ?? seq` 最大值 + 1，与 `createCard` 同口径）；
 *  - `childState` 缺省 `pending`；从别的归类搬来时保留原状态（搬家不该把「做完了」变回「没开始」）；
 *  - `draft` 跟随父卡（同 `createCard`）；
 *  - **已在同一父卡下 → 幂等返回、不重排**（重复点击 / 重试不该把卡片挪到末尾）；
 *  - `column` 不动：子卡在归类详情里按 `column` 显示所在阶段（阶段轨道 / 行内阶段徽标），
 *    挂入时保持原值，不跟着父卡改（只有 `createCard` 建子卡才继承父卡的列）。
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

  if (!pid) {
    if (!c.parentId) return { ok: true, card: c }
    delete c.parentId
    delete c.childOrder
    delete c.childState
    delete c.shelvedAt
    c.updatedAt = Date.now()
    touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '移出归类')
    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
    }
    return { ok: true, card: c }
  }

  if (c.parentId === pid) return { ok: true, card: c }

  const parent = cache.get(pid)
  if (!parent) return { ok: false, reason: 'invalid', message: `父卡不存在：${pid}`, card: c }
  if (parent.id === c.id) {
    return { ok: false, reason: 'invalid', message: '不能把一张卡挂到它自己下面', card: c }
  }
  if (parent.parentId === c.id) {
    return { ok: false, reason: 'invalid', message: `父卡 ${pid} 是这张卡自己的子卡，不能挂到它下面（会造出环）`, card: c }
  }
  if (parent.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: `父卡 ${pid} 自己就是子卡，子卡不许再有子卡（只准一层）`,
      card: c
    }
  }
  if (isClosed(parent)) {
    return { ok: false, reason: 'invalid', message: `父卡 ${pid} 已结项，不能再往它下面挂卡`, card: c }
  }
  if (isDiscarded(parent)) {
    return { ok: false, reason: 'invalid', message: `父卡 ${pid} 在回收站里，先恢复再挂卡`, card: c }
  }
  const parentHasChildren = [...cache.values()].some((x) => x.parentId === parent.id)
  if (effectiveCardType(parent, parentHasChildren) !== 'category') {
    return { ok: false, reason: 'invalid', message: `父卡 ${pid} 不是归类（工作项不能挂子卡）`, card: c }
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
      message: '这张卡自己是归类（名下已有子卡），不能再挂到别的归类下',
      card: c
    }
  }
  const projectOf = (x: BoardCard): string =>
    typeof x.projectId === 'string' && x.projectId.trim() ? x.projectId.trim() : DEFAULT_PROJECT_ID
  if (projectOf(parent) !== projectOf(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `不能跨项目挂：这张卡属于 ${projectOf(c)}，父卡属于 ${projectOf(parent)}`,
      card: c
    }
  }

  c.parentId = pid
  c.childOrder =
    [...cache.values()]
      .filter((x) => x.parentId === pid && x.id !== c.id)
      .reduce((max, x) => Math.max(max, x.childOrder ?? x.seq), 0) + 1
  c.childState = c.childState ?? 'pending'
  /* 有意把挂入的卡转正（`draft = false`）：能走到这里的父卡必是正式归类（草稿上面已拒），
     子卡 `draft` 跟随父卡；移出时不还原 `draft`，不替用户转正。不是漏改。 */
  c.draft = parentDraft
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '挂到归类')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

// ── 父卡聚合（决策 C）────────────────────────────────────────────────────────

/**
 * 子卡是否**已结算**：`done` / `dropped`。
 *
 * **搁置不算结算**：`shelvedAt` 只表达「这个先不做」，`childState` 一个字都不动（见文件头），
 * 所以一张搁置中的子卡，它原来的状态仍是「没做完」——放它过去等于让父卡带着未做的工作结项。
 */
export function isChildSettled(c: BoardCard): boolean {
  return c.childState === 'done' || c.childState === 'dropped'
}

/** 某父卡名下**仍活着**的子卡（已结项 / 回收站的不算：它们已经不在这张板上了）。 */
export function liveChildren(parentId: string, cards: readonly BoardCard[]): BoardCard[] {
  return cards.filter((c) => c.parentId === parentId && !isClosed(c) && !isDiscarded(c))
}

/**
 * 未结算的子卡（结项硬拦的判据，决策 C/5）。
 *
 * `closeoutCard`（人拖结项）与 `runBoardProposeCloseout`（会话提议结项）**都**用它，
 * 两条路各查一次：一处少查就等于留了一个绕过口。
 */
export function unsettledChildren(parentId: string, cards: readonly BoardCard[]): BoardCard[] {
  return liveChildren(parentId, cards).filter((c) => !isChildSettled(c))
}

/** 父卡该做什么：只有两件（决策 C），其余一律 `null`（不打扰）。 */
export type ParentAggregate =
  | { kind: 'advance'; target: 'building'; basis: string }
  | { kind: 'closeout'; basis: string }
  | null

/**
 * 父卡聚合：**纯函数**，只读入参，不碰盘。
 *
 * 规则（方案 `notes/proposed/2026-12-06-board-conversation-sync.md` 的「父子聚合规则」）：
 *
 * | 子卡状态 | 父卡当前 | 结果 |
 * | --- | --- | --- |
 * | 有 `doing`，或部分已结算 | 早于 building | `advance` → building |
 * | 全部 `done` / `dropped` | building | `closeout` |
 * | 全部 `done` / `dropped` | 早于 building | `advance` → building（先推进，下轮再结项） |
 * | 其余（全 pending、父卡已到 building 但还有没做完的 …） | — | `null` |
 *
 * 边界：
 *  - **草稿父卡不聚合**：草稿还没成真卡，推它等于替用户确认；子卡是草稿同理（跟随父卡）。
 *  - **父卡已结项 / 在回收站** → `null`。
 *  - **一张活子卡都没有** → `null`（父卡是分类容器，没装东西就没什么可跟的）。
 *  - 父卡在 `cancel`（列序 -1）→ `null`，不猜方向。
 *
 * 为什么目标列固定 `building` 而不是逐格推：决策 B——父卡是**汇总**，用户点一次就该到位；
 * 逐格会弹三次卡。`resolveAdvance` 以 confirmed 身份写盘，那位身份不受「AI 一格」限制。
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
   * 归类卡（#51）：不占列、不接受列推进——子卡进度只汇集到「全部结算 → 提议结项」这一件事上，
   * 且结项不再要求 `parent.column === 'building'`（旧归类卡根本不在列里）。
   */
  const isCategory = effectiveCardType(parent, cards.some((c) => c.parentId === parent.id)) === 'category'
  if (isCategory) {
    return unsettled.length === 0 ? { kind: 'closeout', basis: '子卡已全部完成' } : null
  }
  if (unsettled.length === 0) {
    if (parent.column === 'building') return { kind: 'closeout', basis: '子卡已全部完成' }
    if (beforeBuilding) return { kind: 'advance', target: 'building', basis: '子卡已全部完成' }
    return null
  }
  if (!beforeBuilding) return null
  const anyDoing = children.some((c) => c.childState === 'doing')
  const anySettled = children.length !== unsettled.length
  if (anyDoing) return { kind: 'advance', target: 'building', basis: '子卡已经开始做了' }
  if (anySettled) return { kind: 'advance', target: 'building', basis: '子卡部分完成' }
  return null
}

/**
 * 子卡状态的指纹：任一子卡的状态 / 搁置 / 结项 / 回收桶变了，指纹就变。
 *
 * 用途只有一个——**去重**（决策 C）：「同目标档只弹一次；用户点『先不动』后不再自动弹，
 * 除非子卡状态再变」。按指纹判，天然覆盖了「held 之后」：用户没理那张卡时指纹不变，
 * 所以不会重复弹；他真推了子卡，指纹一变就允许再弹一次。
 *
 * 故意**不读边车的 `held`**：那个状态在会话侧，工具层读不到，而且「用户点了先不动」与
 * 「用户直接无视」对父卡来说是一回事——都不该催第二遍。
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
 * 比往协议里塞一个跨版本要迁移的字段划算。键是父卡 id，值是「目标档 + 那次提示时的指纹」。
 */
const prompted = new Map<string, string>()

/** 该不该为这张父卡弹卡：同目标档 + 同指纹只放行一次。 */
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

// ── 结项准入（决策 C/5 + 留痕完整性）──────────────────────────────────────────

/**
 * 结项准入校验：**人拖结项**（`board-card.ts` 的 `closeoutCard`）与**会话里提议结项**
 * （`tools.ts` 的 `runBoardProposeCloseout`）共用这一处判断。
 *
 * 两道门：
 *
 * 1. **子卡必须结算完**（决策 C/5）：还有 `pending` / `doing` 的子卡就不许结。
 *    父卡是分类容器，子卡没做完就结项 = 把没干的工作一起埋了。
 * 2. **结项条件要齐**（#51 起与 `board_get` 缺口提示共用 `board-gates.ts` 的 `closeoutItemGaps`）：
 *    决策 ≥ 1、验收 ≥ 1、提交 ≥ 1、至少一条 `result === 'pass'` 的验收、且 `build` / `cr` / `verify`
 *    三个阶段里程碑各至少一条。缺哪样说哪样，不做「留痕不完整」这种笼统话。
 *
 * ## 四条豁免（**别过度**）
 *
 * - **父卡豁免结项条件**：有子卡的卡是容器，它的账在子卡上。#1 这类父卡自己没有提交，
 *   若照拦就永远结不了项。
 * - **`dropped` 卡豁免结项条件**：`dropped`（决定不做）的结项理由就是「不做」，本来就不产生提交，
 *   强制提交等于让「不做」这件事永远结不了项。
 * - **回收站卡豁免结项条件**：已丢弃的卡不参与结项条件检查（写入口会先拒掉它，这里只保持口径一致）。
 * - **单张卡不要求子项**：没有子卡不是缺陷，是形态。
 *
 * 返回的是「能不能结」+ 一句人话原因，不写盘、不判列（列与结项态由调用方先判——
 * 一张已经结项的卡该说的是「已经结项过」，不是「缺结项条件」；归类卡的列豁免也在调用方）。
 */
export function closeoutGate(
  card: BoardCard,
  cards: readonly BoardCard[]
):
  | { ok: true }
  | { ok: false; message: string } {
  /*
   * 先判「是不是容器」：**按有效 cardType**（#57），不再只看子卡数。
   *
   * `cardType` 缺失（老数据）时才回退到「有没有子卡」推导——这是「旧数据兼容读取」那一条：
   * 老的父卡没有 cardType，若硬按 item 判，它们的留痕豁免会消失、结项当场被拦（回归）。
   * 显式标了 cardType 的卡以 cardType 为准，不会再因「子卡被移走」而身份漂移。
   * 判法在 `shared/board-protocol.ts` 的 `effectiveCardType`，与 `board_get` / `board-target` 共用一份；
   * 豁免（归类 / dropped / 回收站）整段收进 `board-gates.ts` 的 `closeoutGateExempt`，
   * `board_get` 的缺口提示（`gapTail`）也调它——两处不再各判各的。
   */
  if (!closeoutGateExempt(card, cards)) {
    /*
     * 判定**不在这里写**：与 `board_get` 的缺口提示共用 `board-gates.ts` 的 `closeoutItemGaps`。
     * 两套口径必然漂移，而漂了就是「结项说齐了、列表说缺一样」。
     */
    const baseGaps = closeoutItemGaps(card)
    /* #58 测试门：卡上配了 testCommand 时，测试没通过 / 没跑过 / 已过期也算一项结项缺口。 */
    const testGap = closeoutTestGap(card)
    const gaps = testGap ? [...baseGaps, testGap] : baseGaps
    if (gaps.length > 0) {
      const labels = gaps.map((g) => g.label)
      const fixes = [...new Set(gaps.map((g) => g.fix))]
      return {
        ok: false,
        message:
          `还缺 ${gaps.length} 项结项条件，不能结项：${labels.join('、')}。` +
          `缺口：${gaps.map((g) => g.detail).join('；')}。` +
          `结项前补齐——${fixes.join('、')}。` +
          `人在看板上被这句拦住时，点「结项」打开结项会话，由会话里的 AI 补齐留痕后再确认入库。`
      }
    }
  }
  const unfinished = unsettledChildren(card.id, cards)
  if (unfinished.length > 0) {
    const seqs = unfinished
      .slice(0, 5)
      .map((c) => `#${c.seq}`)
      .join('、')
    return {
      ok: false,
      message:
        `还有 ${unfinished.length} 张子卡未完成（${seqs}${unfinished.length > 5 ? ' 等' : ''}），` +
        `先把它们做到 done 或标 dropped 再结项。`
    }
  }
  return { ok: true }
}
