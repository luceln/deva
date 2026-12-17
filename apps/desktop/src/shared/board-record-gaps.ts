import { BOARD_COLUMN_LABEL, type BoardCard, type BoardColumn } from './board-protocol'

/**
 * 看板 · 留痕缺口检测（**纯函数**）：回答「这张卡该有的留痕，哪些是空的」。
 *
 * 放在 `shared/`（#77 · A9）：门禁 `board-gates.ts`（也在 shared）要调 `missingCoreRecords`，
 * 而 `dev-mock` 预览要对同一份判定给出同一句拒绝文案。本文件只依赖协议类型，不碰
 * electron / fs / node:*——主进程 `main/services/board-record-gaps.ts` 仅转导出，旧 import 不变。
 *
 * ## 为什么要它
 *
 * 用户 2026-12 原话：「还有看板留痕，也是总要我提醒，有时记得有时记不得，你看看。」
 * 四种留痕（决策 / 里程碑 / 评论 / 验收）里只有「提交挂卡」有机器兜着（git hook），
 * 其余全靠模型自觉，而**漏了没有任何一方会吭声**——只能等用户事后发现。
 *
 * 这个模块只做**判定**：给出一份缺口清单（`kind` + 一句事实）。写不写、写到哪、怎么措辞、
 * 要不要打断用户，全部由投放点决定（会话回执、看板列表、结项准入、`board_get`）。
 * **不代写内容**：缺哪样就报哪样，不生成决策/评论/验收的正文。
 *
 * ## 为什么是纯函数
 *
 * 判定要同时驱动四五处投放点与判据，任何一处「顺手读一下盘」都会让同一个问题在不同
 * 上下文里给出不同答案。所以：不 import store、不读文件、不碰 `BoardCard` 以外的状态，
 * `now` 由调用方传入（判据里固定时间）。
 *
 * ## 与 `closeoutGate` 共用同一处判定
 *
 * 「缺决策 / 缺验收 / 缺提交」这三条在 `board-child.ts` 的结项准入里已经有一份判定。
 * 两套口径必然漂移，而漂了就是满屏假缺口（结项说齐了、列表说缺一样）。所以真正的字段
 * 判定抽成本文件的 `missingCoreRecords`，结项准入与这里都调它——**别在这里再写一遍
 * `(card.decisions ?? []).length === 0`**。
 *
 * ## 已知边界
 *
 * - **归类（有工作项的容器）识别不了**：那需要 `cards[]` 才能看出「谁有工作项」，而本函数
 *   只拿单张卡。归类自己的账在工作项上（`closeoutGate` 对此有豁免），所以投放点要在调用前
 *   用 `childrenOf` 之类的判断把归类剔掉，否则归类会报一串假缺口。这条留给 S2 投放点处理。
 * - 草稿卡（`draft`）照常参与判定：草稿被推到「方案确认」却不带决策，本身就是缺口。
 */

/* ── 阈值 ─────────────────────────────────────────────────────────────────── */

/**
 * 「很久没有新留痕」的天数。**经验值，不是硬规则**——7 天是按「一周没有任何进展记录
 * 就显得这件事没人管」定的，与看板列表里「停滞」的观感对齐。
 *
 * 要改就改这一个数：判据（`.deva/qa/check-record-gaps.cjs`）里把 `now` 推后 10 天来验它，
 * 改到 7 以上 10 以下之外的任何值，那条场景会跟着变。
 */
export const STALE_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 判定「卡与留痕不匹配」的列：还停在**待澄清**却已经有提交 / 验收。
 *
 * 为什么这算缺口而不是「允许先干后补」：列是这件事的**状态**，提交是**已经动手**的证据。
 * 两者矛盾时，看板上那张卡就在撒谎——用户按列判断「这条还没谈清楚」，
 * 而实际上代码已经改完并验过了。判定只看「已有留痕 vs 列」，不看时间先后（时间先后不可靠）。
 */
const MISMATCH_COLUMN: BoardColumn = 'clarify'

/* ── 类型 ─────────────────────────────────────────────────────────────────── */

export type RecordGapKind =
  /** 已到 planned / building 却没有决策 */
  | 'no-decision'
  /** 已认领或已推进却一条里程碑都没有 */
  | 'no-milestone'
  /** 已有提交却无验收 */
  | 'no-verification'
  /** 已结项却无提交 */
  | 'no-commit'
  /** 列与留痕不匹配（如已有验收 / 提交却还停在 clarify） */
  | 'column-mismatch'
  /** 描述比最近留痕还旧（概览没跟上这件事已经推进到哪） (#84) */
  | 'description-stale'
  /** 有已确认的决策、功能点却还是空的（定了要做的事没落成条目） (#84) */
  | 'features-empty'
  /** 超过 N 天没有新留痕 */
  | 'stale'

export interface RecordGap {
  kind: RecordGapKind
  /** **只写事实**（「还没有决策」），不写建议——措辞交给投放点，一处一个说法才不会打架。 */
  detail: string
}

/* ── 共用判定（结项准入也调这里） ─────────────────────────────────────────── */

/**
 * 「必须有的留痕」里哪些是空的：决策 / 验收 / 提交。
 *
 * 返回的是**种类**（`decision` / `verification` / `commit`），中文措辞由调用方拼——
 * 结项准入要说「不能结项」，缺口检测要说「还没有」，同一份事实两种语气。
 */
export function missingCoreRecords(card: BoardCard): Array<'decision' | 'verification' | 'commit'> {
  const out: Array<'decision' | 'verification' | 'commit'> = []
  if ((card.decisions ?? []).length === 0) out.push('decision')
  if ((card.verifications ?? []).length === 0) out.push('verification')
  if ((card.commits ?? []).length === 0) out.push('commit')
  return out
}

/* ── 区块级状态（页签空没空 / 多久没动） ─────────────────────────────────── */

/**
 * 卡上的**区块**（= 详情页的页签），区块状态要逐块回答「空没空、多久没动」。
 *
 * 与 `recordGaps` 的「整卡」维度是两回事：`stale` 只说「这张卡整体 7 天没动」，
 * 而用户的原话是「不然 ai 怎么知道每个 tab 到底空没空，多久没动」——一张卡天天有人写评论，
 * 决策区照样可能两个月一条没进。
 *
 * **`activity`（动态页签）不进这里**：它只是其余五类的合并时间线，没有自己的数据；
 * 把它也算成一块，会让「里程碑」那一块被重复计数（提交 / 决策 / 评论全混进去），
 * 用户一眼看到的「里程碑 14 条」根本不是里程碑的条数。动态页签的「多久没动」由
 * 渲染层用 `timelineLastAt` 另算，不参与 `board_get` 的区块报告。
 */
export type BlockName = 'decisions' | 'commits' | 'verify' | 'milestones' | 'comments'

/** 区块顺序 = 详情页页签顺序：决策 → 提交 → 验收 → 里程碑 → 评论。 */
export const BLOCK_ORDER: readonly BlockName[] = [
  'decisions',
  'commits',
  'verify',
  'milestones',
  'comments'
] as const

export interface BlockState {
  block: BlockName
  /** 该区块的条数。 */
  count: number
  /** 该区块最后一条记录的时间；一条都没有则 `null`。 */
  lastAt: number | null
  /** 距 `now` 多少天（向下取整）；空则 `null`。 */
  daysAgo: number | null
  /** 比整卡最后活动落后多少天；未落后整卡或空则 `null`。 */
  behindDays: number | null
}

function pushAt(list: number[], at: number | undefined): void {
  if (typeof at === 'number' && Number.isFinite(at)) list.push(at)
}

/**
 * 本区块各条记录的时刻（毫秒）。
 *
 * 取哪些字段：
 * - 决策用 `createdAt`（提议时刻）而不是 `decidedAt`：本区块的口径是「有没有进新东西」，
 *   裁决时刻只出现在被裁决的那条上，拿它会让「刚提了新候选」的区块显示成没动过。
 * - 提交用 `at`（`BoardCommitRef.at`）。
 * - 验收 / 评论用 `createdAt`，里程碑用 `at`。
 */
function blockTimesOf(card: BoardCard, block: BlockName): number[] {
  const list: number[] = []
  if (block === 'decisions') for (const d of card.decisions ?? []) pushAt(list, d.createdAt)
  if (block === 'commits') for (const c of card.commits ?? []) pushAt(list, c.at)
  if (block === 'verify') for (const v of card.verifications ?? []) pushAt(list, v.createdAt)
  if (block === 'milestones') for (const m of card.milestones ?? []) pushAt(list, m.at)
  if (block === 'comments') for (const c of card.comments ?? []) pushAt(list, c.createdAt)
  return list
}

/** 该区块最后一条记录的时刻（毫秒）；一条都没有时 `null`。 */
export function blockLastAt(card: BoardCard, block: BlockName): number | null {
  const list = blockTimesOf(card, block)
  return list.length ? Math.max(...list) : null
}

/**
 * 整卡「最近动过」的时刻（区块落后判定与它比）。
 *
 * **严格取 `updatedAt`，缺了才退回 `createdAt`**——与 `recordGaps` 里 `stale` 那条同一口径，
 * 理由也同一个：`updatedAt` 是「任何写入都会刷新」的那个时间戳，任何写入都不该比它更晚。
 *
 * ⚠️ **不能写成 `Math.max(updatedAt, createdAt)`**：老数据里 `createdAt` 常常比 `updatedAt` 还晚
 * （迁移、手改、或干脆是判据里造卡的字段顺序使然），取 max 会让整卡时间凭空往后跳几十天，
 * 于是每一块都「落后整卡 N 天」——判据第一版就是这么假红的。
 */
export function cardLastAt(card: BoardCard): number {
  return card.updatedAt ?? card.createdAt ?? 0
}

/**
 * 每个区块的状态：条数 + 最后活动 + 距今天数 + 落后整卡多少天。
 *
 * `count` 与 `lastAt` 是两件事：一条记录也可能**全都没有时刻**（老提交缺 `at`）——
 * 那时 `count > 0` 而 `lastAt === null`，投放点要能分开说「一条都没有」和「有但不知道时间」。
 *
 * `behindDays`：整卡比本块晚 ≥ 1 天才算落后（同一天内的先后顺序不值得报）；
 * 落后整天数向下取整、最小 1。
 *
 * 回收站卡与「决定不做」的工作项返回空数组，与 `recordGaps` 保持一致（它们不进看板视图，
 * 报状态只是噪音）。
 */
export function blockStates(card: BoardCard, now: number): BlockState[] {
  if (card.discardedAt) return []
  if (card.childState === 'dropped') return []

  const whole = cardLastAt(card)
  return BLOCK_ORDER.map((block) => {
    const times = blockTimesOf(card, block)
    const lastAt = times.length ? Math.max(...times) : null
    if (lastAt === null) {
      return { block, count: times.length, lastAt: null, daysAgo: null, behindDays: null }
    }
    const daysAgo = Math.max(0, Math.floor((now - lastAt) / DAY_MS))
    const lag = whole - lastAt
    /* 没落后整卡（本块就是最新的那块，或比整卡还新）时给 `null`，别把 0 天说成「落后」。 */
    const behindDays = lag >= DAY_MS ? Math.max(1, Math.floor(lag / DAY_MS)) : null
    return { block, count: times.length, lastAt, daysAgo, behindDays }
  })
}

/* ── 判定 ─────────────────────────────────────────────────────────────────── */

/** 已「动过」这张卡：被会话认领，或者已经推进过一格（不在 `clarify` 了）。 */
function hasMoved(card: BoardCard): boolean {
  return (card.claims ?? []).length > 0 || card.column !== 'clarify'
}

function label(column: BoardColumn): string {
  return BOARD_COLUMN_LABEL[column] ?? column
}

/**
 * 这张卡的留痕缺口。顺序固定（决策 → 里程碑 → 验收 → 提交 → 列不匹配 → 停滞），
 * 投放点可以直接前几条当「最要紧的」用。
 *
 * 回收站（`discardedAt`）与决定不做（`childState === 'dropped'`）的卡返回空数组：
 * 它们不进看板视图，报缺口只会变成噪音。
 */
export function recordGaps(card: BoardCard, now: number): RecordGap[] {
  if (card.discardedAt) return []
  if (card.childState === 'dropped') return []

  const gaps: RecordGap[] = []
  const decisions = (card.decisions ?? []).length
  const milestones = (card.milestones ?? []).length
  const verifications = (card.verifications ?? []).length
  const commits = (card.commits ?? []).length

  if ((card.column === 'planned' || card.column === 'building') && decisions === 0) {
    gaps.push({ kind: 'no-decision', detail: `已推进到「${label(card.column)}」，卡上还没有任何决策` })
  }

  if (milestones === 0 && hasMoved(card)) {
    gaps.push({
      kind: 'no-milestone',
      detail:
        card.column === 'clarify'
          ? '已被会话认领，但一条里程碑都没有'
          : `已推进到「${label(card.column)}」，但一条里程碑都没有`
    })
  }

  if (commits > 0 && verifications === 0) {
    gaps.push({ kind: 'no-verification', detail: `已挂 ${commits} 个提交，还没有任何验收` })
  }

  if (card.closedAt && commits === 0) {
    gaps.push({ kind: 'no-commit', detail: '已结项，但没有任何提交' })
  }

  if (card.column === MISMATCH_COLUMN && (commits > 0 || verifications > 0)) {
    const parts: string[] = []
    if (commits > 0) parts.push(`${commits} 个提交`)
    if (verifications > 0) parts.push(`${verifications} 条验收`)
    gaps.push({ kind: 'column-mismatch', detail: `卡还停在「${label(card.column)}」，但已有${parts.join('、')}` })
  }

  /*
   * **描述落后于留痕**（#84，用户拍板「概览必须随留痕保持最新」）。
   *
   * 判据：描述写过（有 `descriptionUpdatedAt`）且比「最近一条留痕」还早 `DESC_LAG_MS` 以上。
   *  - 拿 `descriptionUpdatedAt` 而不是 `updatedAt`：后者任何写入都刷，永远「刚更新过」；
   *  - 老卡没有 `descriptionUpdatedAt` → **不报**（不知道它旧不旧，报出来是满屏噪音）；
   *  - 留 1 天缓冲：同一次操作里「先改描述、再挂提交」的时间差不该被算成落后。
   * 「最近留痕」只数会改变结论的块（决策 / 里程碑 / 验收 / 评论 / 提交），不含描述自己。
   */
  if (card.descriptionUpdatedAt) {
    const descAt = Date.parse(card.descriptionUpdatedAt)
    const lastRecord = Math.max(
      0,
      ...(card.decisions ?? []).map((d) => d.createdAt ?? 0),
      ...(card.milestones ?? []).map((m) => m.at ?? 0),
      ...(card.verifications ?? []).map((v) => v.createdAt ?? 0),
      ...(card.comments ?? []).map((cm) => cm.createdAt ?? 0),
      ...(card.commits ?? []).map((k) => k.at ?? 0)
    )
    if (!Number.isNaN(descAt) && lastRecord - descAt > DAY_MS) {
      const lag = Math.floor((lastRecord - descAt) / DAY_MS)
      gaps.push({
        kind: 'description-stale',
        detail: `描述是 ${lag} 天前的版本，之后卡上又进了留痕（决策 / 里程碑 / 验收 / 评论 / 提交）`
      })
    }
  }

  /*
   * **决策没落成功能点**（#84）：已经确认了「要做什么」，功能点却一条都没有。
   * 用户原话「决策最后不是要落实到功能点上面吗？」——决策是结论，功能点是可勾的条目，
   * 只留在决策里等于「定了但没人做」，所以这是缺口而不是风格问题。
   * 只数 `confirmed`：待确认 / 已驳回的决策不构成「要做」。
   */
  const confirmed = (card.decisions ?? []).filter((d) => d.status === 'confirmed').length
  if (confirmed > 0 && (card.features ?? []).length === 0) {
    gaps.push({ kind: 'features-empty', detail: `已有 ${confirmed} 条已确认的决策，功能点还是空的` })
  }

  /*
   * 「很久没有新留痕」按 `updatedAt` 算：协议里它被定义为「最近活动，任何写入都刷新它
   * （评论、挂提交、改描述、换列、改决策）」，正好是本条要的口径。
   * 不用 `enteredColumnAt`——那个只回答「多久没换列」，一张在天天上评论的卡也会被判停滞。
   *
   * ⚠️ **不能取 `Math.max(updatedAt, createdAt)`**：`updatedAt` 是必填字段、老数据缺了也由
   * `normalizeCard` 补齐，取 max 等于「两者取较晚」，更新时间被创建时间托底——一张 30 天没动、
   * 3 天前建的卡算出来永远是「3 天没动」，`stale` 永远不报。只有 `updatedAt` 缺失才回退 `createdAt`。
   */
  const lastAt = card.updatedAt ?? card.createdAt ?? 0
  const days = Math.floor((now - lastAt) / DAY_MS)
  if (days > STALE_DAYS) {
    gaps.push({ kind: 'stale', detail: `距最后一次留痕已 ${days} 天（阈值 ${STALE_DAYS} 天）` })
  }

  return gaps
}
