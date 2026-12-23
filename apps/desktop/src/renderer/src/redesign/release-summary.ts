/**
 * 变更汇总（`release:summary`）的数据形状 —— **临时占位**。
 *
 * 正式协议由主进程落在 `shared/release-summary.ts`（#113）。那份落地后，本文件改成
 * 「从 shared 转导出」，`ReleaseSummaryPane.tsx` 与 `dev-mock` 都改 import 它，字段名以 shared 为准。
 * 现在先按《#113 界面侧任务说明》给定的形状定义，组件与 mock 共用，免得两处各写一份漂掉。
 *
 * 不放在 `shared/` 的原因：这一轮只做渲染层，`shared/` 归主进程改。
 */

/** 卡类型：需求 / Bug / 归类（归类是 `cardType='category'` 的卡，本面板按 kind 单独成组）。 */
export type ReleaseCardKind = 'req' | 'bug' | 'category'

/** 指向看板上的一张卡。`title` 为空串表示这张卡已被删除（界面显示「#N 已不存在」且不可点）。 */
export interface ReleaseCardRef {
  cardId: string
  seq: number
  title: string
  kind: ReleaseCardKind
  /** 卡当前所在列（`BoardColumn`）。已删卡可能为空串。 */
  column: string
  /** 结项时刻（毫秒）；未结项为 null。 */
  closedAt: number | null
}

/** 上次发版以来的提交（只带界面上要显示的两列）。 */
export interface ReleaseCommit {
  sha: string
  message: string
}

/** 「事项」视图里的功能线分组：一条按卡聚的线（`card`）或一个按范围聚的线（`scope`）。 */
export interface ReleaseGroup {
  key: string
  kind: 'card' | 'scope'
  title: string
  /** `kind='card'` 时指向那张卡；`scope` 或卡已删时为 null。 */
  cardRef: ReleaseCardRef | null
  commits: ReleaseCommit[]
}

/** 上次发版以来新建的卡。 */
export interface ReleaseNewCard {
  cardRef: ReleaseCardRef
  createdAt: number
}

/** 卡片视图里一张卡的附加信息。 */
export interface ReleaseCardStat {
  cardRef: ReleaseCardRef
  draft: boolean
  /** 关联提交数。 */
  commitCount: number
  /** 半成品理由（空串表示不是半成品）。 */
  halfDoneReason: string
}

export interface ReleaseSummary {
  /** 比较基线：上次发版的 tag / main / 无（`none` 表示没有可比基线）。 */
  base: { kind: 'tag' | 'main' | 'none'; name: string; sha: string; at: number }
  /** 当前 HEAD：分支名 + sha。 */
  head: { branch: string; sha: string }
  /** 领先基线的提交数。 */
  ahead: number
  /** 卡来源：有看板数据（`board`）还是无（`none`，只出功能线与未提交两段）。 */
  cardSource: 'board' | 'none'
  /** 一句话补充说明（如「未接入看板，只能按提交归并」），可为空串。 */
  note: string
  groups: ReleaseGroup[]
  newCards: ReleaseNewCard[]
  cards: ReleaseCardStat[]
  /** 半成品卡（`cards` 里 `halfDoneReason` 非空的那批，单独列出）。 */
  halfDone: ReleaseCardRef[]
  /** 未提交改动统计。 */
  uncommitted: { files: number; additions: number; deletions: number }
}
