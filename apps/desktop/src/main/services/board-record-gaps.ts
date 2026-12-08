import { BOARD_COLUMN_LABEL, type BoardCard, type BoardColumn } from '../../shared/board-protocol'

/**
 * 看板 · 留痕缺口检测（主进程，**纯函数**）：回答「这张卡该有的留痕，哪些是空的」。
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
 * - **父卡（有子卡的容器）识别不了**：那需要 `cards[]` 才能看出「谁有子卡」，而本函数
 *   只拿单张卡。父卡自己的账在子卡上（`closeoutGate` 对此有豁免），所以投放点要在调用前
 *   用 `childrenOf` 之类的判断把父卡剔掉，否则父卡会报一串假缺口。这条留给 S2 投放点处理。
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
