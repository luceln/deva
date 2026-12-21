import type { BoardCard, BoardKind, BoardProject, BoardTestGateReason, BoardVerificationCategory } from '../../../shared/board-protocol'
import type { RecordGap } from '../../../shared/board-record-gaps'
import {
  activityLabel as sharedActivityLabel,
  categoryProgress as sharedCategoryProgress,
  daysInColumn,
  formatDate,
  gapsOf as sharedGapsOf,
  isCategory as sharedIsCategory,
  isLastColumn as sharedIsLastColumn,
  isStale,
  matchesQuery,
  missingKindOf,
  nextColumnOf,
  relativeTime as sharedRelativeTime,
  showsBadgeFor,
  type BoardFilters
} from '../../../shared/board-shared-logic'
import { isChildSettled as sharedIsChildSettled } from '../../../shared/board-gates'
import { t, type StrKey } from '../../strings'
import type { PlusBoardData } from '../../plus-types'

/**
 * 手机端看板的数据口径（只读推导，不含写操作）。
 *
 * 与电脑端共用的判法一律从 `shared/board-shared-logic` 引（不复制）；这里只留手机端特有的部分：
 * 四列链（`clarify → clarified → planned → building`，与协议 `BOARD_COLUMN_ORDER` 一致）、走手机
 * `strings.ts` 的文案映射，以及只被手机端用到的筛选项。
 */

/** 手机端实际存在的看板列：待澄清 / 澄清确认 / 方案确认 / 实现中四档；已取消是旁路终点。 */
export type MobileColumn = 'clarify' | 'clarified' | 'planned' | 'building'
export type MobileCol = MobileColumn | 'cancel'

/** 列的顺序（与电脑端 `BOARD_COLUMN_ORDER` 四列一致，`cancel` 作旁路终点排最后）。 */
export const COLUMN_ORDER: readonly MobileCol[] = ['clarify', 'clarified', 'planned', 'building', 'cancel']
/** 推进链上的四列（不含已取消）。 */
export const STAGES: readonly MobileColumn[] = ['clarify', 'clarified', 'planned', 'building']

const COL_KEY: Record<MobileCol, StrKey> = {
  clarify: 'boardColClarify',
  clarified: 'boardColClarified',
  planned: 'boardColPlanned',
  building: 'boardColBuilding',
  cancel: 'boardColCancel'
}

/**
 * 列名文案。`planned`（方案确认）走正常分支；未知列（手改过文件 / 未来新列）返回空串兜底，
 * 不用 `t(undefined)` 抛异常——宁可少一行文案也不能让整块看板崩掉。
 */
export function colLabel(c: MobileCol): string {
  const key = COL_KEY[c]
  return key ? t(key) : ''
}

export function kindLabel(k: BoardKind): string {
  return t(k === 'bug' ? 'boardKindBug' : 'boardKindReq')
}

/** 下一列：走协议四列链（clarify → clarified → planned → building → null）。 */
export function nextColumn(col: MobileCol): MobileColumn | null {
  const next = nextColumnOf(col)
  return next && next !== 'cancel' ? (next as MobileColumn) : null
}

/** 末列（实现中）：只有它才有「结项」入口（`cancel` 有「重新打开」出口，不算末列）。 */
export function isLastColumn(col: MobileCol): boolean {
  return sharedIsLastColumn(col)
}

export function childrenOf(card: BoardCard, all: BoardCard[]): BoardCard[] {
  return all
    .filter((c) => c.parentId === card.id)
    .sort((a, b) => (a.childOrder ?? 0) - (b.childOrder ?? 0) || a.seq - b.seq)
}

/** 归类判定的手机端薄封装：shared 版签名是 `(card, withKids)`，调用方手里只有全量卡。 */
export function isCategoryCard(card: BoardCard, all: BoardCard[]): boolean {
  return sharedIsCategory(card, all.some((c) => c.parentId === card.id))
}

/** 看板上还在的卡：结项与回收站里的不显示。 */
export function liveCards(board: PlusBoardData): BoardCard[] {
  return board.cards.filter((c) => !c.closedAt && !c.discardedAt)
}

export function projectName(projects: BoardProject[], id: string | undefined): string {
  if (!id) return ''
  return projects.find((p) => p.id === id)?.name ?? ''
}

/* ══════════════════════ 功能点 / 工作项进度 ══════════════════════ */

/** 功能点进度：共享实现（`(done + dropped) / total`，一条都没有返回 `null`）。 */
export { featureProgress } from '../../../shared/board-shared-logic'

/** 工作项的四个状态词（电脑端 `KID_STATE_KEY` 同口径）。 */
export const KID_STATE_KEY = {
  pending: 'boardKidPending',
  doing: 'boardKidDoing',
  done: 'boardKidDone',
  dropped: 'boardKidDropped'
} as const

/** 工作项算不算「做完了」：直接用共享实现（电脑端 `isChildSettled`）。 */
export function isChildSettled(c: BoardCard): boolean {
  return sharedIsChildSettled(c)
}

/** 归类的进度：共享实现。 */
export function categoryProgress(kids: BoardCard[]): { delivered: number; dropped: number; total: number } {
  return sharedCategoryProgress(kids)
}

/* ══════════════════════ 停滞 / 最近活动 / 时间（共享实现，手机文案） ══════════════════════ */

export { daysInColumn, formatDate, isStale }

/** 最近活动：相对时间，30 天后给日期（电脑端 `activityLabel`）。 */
/** 共享时间函数用的是电脑端词条键（`cf.board.time*`），手机端词条是扁平键，这里做一层映射。 */
const TIME_KEY: Record<string, StrKey> = {
  'cf.board.timeJustNow': 'boardTimeJustNow',
  'cf.board.timeMinutes': 'boardTimeMinutes',
  'cf.board.timeHours': 'boardTimeHours',
  'cf.board.timeDays': 'boardTimeDays'
}
const timeT = (k: string): string => t(TIME_KEY[k] ?? (k as StrKey))

export function activityLabel(at: number): string {
  return sharedActivityLabel(at, timeT)
}

/** 评论时间戳：一直按天给（电脑端 `relativeTime`）。 */
export function relativeTime(at: number): string {
  return sharedRelativeTime(at, timeT)
}

/* ══════════════════════ 搜索 / 筛选 ══════════════════════ */

export type { BoardFilters, MissingKind } from '../../../shared/board-shared-logic'
export { EMPTY_FILTERS, matchesQuery, missingKindOf } from '../../../shared/board-shared-logic'

export function filtersActive(f: BoardFilters): boolean {
  return f.query.trim() !== '' || f.stale > 0 || f.missing !== null || f.drafts
}

/** 四个维度叠加判一张卡是否留下（草稿维度在归类视图不适用，由调用方决定传不传 `drafts`）。 */
export function matchesFilters(card: BoardCard, f: BoardFilters, now: number): boolean {
  if (!matchesQuery(card, f.query)) return false
  if (f.stale > 0 && !isStale(card, now, f.stale)) return false
  if (f.missing && missingKindOf(card) !== f.missing) return false
  if (f.drafts && !card.draft) return false
  return true
}

/* ══════════════════════ 留痕缺口 ══════════════════════ */

/**
 * 这张卡该有的留痕哪些是空的：共享实现（归类不报缺口，它的账在工作项上）。
 */
export function gapsOf(card: BoardCard, all: BoardCard[], now: number): RecordGap[] {
  return sharedGapsOf(card, all, now)
}

/**
 * 缺口 → 短名文案（电脑端 `gapKeyOf` 同口径）。
 * `description-stale` / `features-empty` 两类在电脑端也没有词条（`fork.ts` 里查不到 `gap_description_stale`），
 * 这里返回 `null`，由调用方跳过，不另造文案。
 */
export function gapLabel(g: RecordGap): string | null {
  switch (g.kind) {
    case 'no-decision':
      return t('boardGapNoDecision')
    case 'no-milestone':
      return t('boardGapNoMilestone')
    case 'no-verification':
      return t('boardGapNoVerification')
    case 'no-commit':
      return t('boardGapNoCommit')
    case 'column-mismatch':
      return t('boardGapColumnMismatch')
    case 'description-stale':
    case 'features-empty':
      return null
    case 'stale':
      return t('boardGapStale')
    default:
      // 未来新增的缺口种类：不擅自套「停滞」文案，宁可先不显示，等补词条。
      return null
  }
}

/** 决策层级 → 词条键（电脑端 `reqStage*` 同口径）。 */
export function reqStageKey(stage: 'semantic' | 'scope' | 'detail'): 'reqStageSemantic' | 'reqStageScope' | 'reqStageDetail' {
  return stage === 'semantic' ? 'reqStageSemantic' : stage === 'scope' ? 'reqStageScope' : 'reqStageDetail'
}

/** 卡面缺留痕徽标：只挂硬事实缺口，且只在「实现中」或已结项（共享 `showsBadgeFor`）。 */
export function showsGapBadge(card: BoardCard, g: RecordGap): boolean {
  return showsBadgeFor(card, g.kind)
}


/* ══════════════════════ 测试门（只读） ══════════════════════ */

/**
 * 测试门判定统一走 `shared/board-gates.ts` 的 `evaluateTestGate`（主进程 `taskboard:test-gate-state`
 * 同一份口径），手机端只把返回的 `reason` 映射成手机词条键。这里不再自算一套，避免两边漂移。
 *
 * 语义差异需注意：`not-configured` 在 shared 是放行（`ok:true`，旧卡缺省即未配），手机组件据
 * `card.testCommand` 为空时不渲染测试区；`stale-head` 在 shared 是无条件比 head，所以调用方要
 * 把「当前 HEAD」传进去——mock 没给 headSha 时以最近一次检查的 headSha 兜底（视作同一 HEAD，
 * 不误报过期），给了就照实比。
 */

/** 测试门原因 → 手机词条键（电脑端 `BoardTestCommand.tsx:28-38` 的 REASON_KEY 同口径）。 */
export const TEST_REASON_KEY: Record<BoardTestGateReason, StrKey> = {
  'not-configured': 'boardTestReasonMissing',
  passed: 'boardTestGateOk',
  missing: 'boardTestReasonMissing',
  'stale-command': 'boardTestReasonStaleCommand',
  'stale-head': 'boardTestReasonStaleHead',
  failed: 'boardTestReasonFailed',
  timeout: 'boardTestReasonTimeout',
  'spawn-error': 'boardTestReasonSpawnError',
  'no-root': 'boardTestReasonNoRoot'
}

/* ══════════════════════ 验收（只读） ══════════════════════ */

/** 验收结果 → 词条键。 */
export const VERIFY_LABEL_KEY: Record<'pass' | 'fail' | 'pending', StrKey> = {
  pass: 'boardVerifyPass',
  fail: 'boardVerifyFail',
  pending: 'boardVerifyPending'
}

/** 验收类别固定顺序与词条键（电脑端 `BoardCardDetail.tsx:99-104`）。 */
export const VERIFY_CATEGORY_ORDER: readonly BoardVerificationCategory[] = ['positive', 'negative', 'regression']
export const VERIFY_CATEGORY_KEY: Record<BoardVerificationCategory, StrKey> = {
  positive: 'boardVerifyCatPositive',
  negative: 'boardVerifyCatNegative',
  regression: 'boardVerifyCatRegression'
}

/** 动态时间线里五类留痕的标签键（电脑端 `cf.board.tl_*`）。 */
export const TIMELINE_KIND_KEY = {
  milestone: 'boardTlMilestone',
  commit: 'boardTlCommit',
  decision: 'boardTlDecision',
  comment: 'boardTlComment',
  verification: 'boardTlVerification'
} as const
