/**
 * 变更汇总（`release:summary`）的协议类型与纯函数（#113）。
 *
 * 主进程（`main/services/release-summary.ts` 出数、IPC `release:summary` 与 AI 工具 `release_summary` 共用）
 * 与渲染层（`redesign/ReleaseSummaryPane.tsx`、`use-release-summary.ts`、`dev-mock`）共用同一份，
 * 免得两边各写一份类型漂掉。
 *
 * 本文件只放**能同时被四个运行环境 import** 的东西：类型定义 + 纯函数，不 import electron / fs / node:*，
 * 不碰 window / document。
 */
import type { CategoryStatus } from './board-shared-logic'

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
  /** 所属归类（工作项的 `parentId` 对应归类的 seq）；独立卡 / 归类 / 已删卡没有这个字段（#150）。 */
  parentSeq?: number
}

/**
 * 本次发版涉及的一类「还有未结算工作项」的归类（#150 发版完整性检查）。
 *
 * 只查本次发版**涉及**的归类：本次区间有提交的卡所属归类、本次新建的归类、有 doing 工作项的归类。
 * 全 `pending` 且本次没有活动的 `backlog` 归类不进清单。搁置中的工作项只计 `shelved`，不算阻塞。
 */
export interface ReleaseIncomplete {
  /** 归类本身。 */
  category: ReleaseCardRef
  /** 已交付（done）的工作项数。 */
  delivered: number
  /** 已取消（dropped）的工作项数。 */
  dropped: number
  /** 搁置中（shelvedAt 有值）的工作项数；不阻塞，只计数。 */
  shelved: number
  /** 未结算且未搁置的工作项（pending / doing），逐张列出。 */
  open: ReleaseCardRef[]
  /** 归类派生状态（`categoryStatus().stage`）。 */
  stage: CategoryStatus['stage']
}

/**
 * 上次发版以来的提交（只带界面上要显示的两列）。
 *
 * 约定 `groups[].commits` 按 git log 顺序（区间内新→旧）：`groupSummaryLine` 在 type 权重相同时
 * 取靠前的那条（即最新的一条）。
 */
export interface ReleaseCommit {
  sha: string
  message: string
}

/** 「事项」视图里的功能线分组：一条按卡聚的线（`card`）或一个按范围聚的线（`scope`）。 */
export interface ReleaseGroup {
  key: string
  kind: 'card' | 'scope'
  title: string
  /** `kind='card'` 时指向那张卡；`scope` 或卡已删时为 null。已删卡用 `title=''` 表示（见 `ReleaseCardRef`）。 */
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
  /** 本次发版涉及、且还有未结算工作项的归类（#150）；没有时为空数组。 */
  incomplete: ReleaseIncomplete[]
  /** 未提交改动统计。 */
  uncommitted: { files: number; additions: number; deletions: number }
}

/* ── 提交说明拆分（主进程按 type(scope) 归并、界面取概括句共用同一份口子） ─────────
 *
 * 仓库的提交标题形如 `type(scope): 中文说明 Deva-N / English description`。
 * 拆法与主进程 `main/services/board-commit-parse.ts` 同口径（同一套前缀正则、同一个 ` / ` 分隔、
 * 同一条 `Deva-N` 卡号正则），那边判卡号、这边取展示文字与归类名。
 */

/** 提交标题的 `type(scope)!:` 前缀；与 `board-commit-parse.ts` 的 `isExemptType` 同一条正则。 */
const COMMIT_PREFIX_RE = /^([a-zA-Z]+)(\([^)]*\))?!?:\s*(.*)$/

/** 标题尾部挂的卡号 `Deva-N`（可连续多个、大小写不敏感）：与 `board-commit-parse.ts` 的 `CARD_REF_RE` 同源。 */
const CARD_REF_TAIL_RE = /(?:\s*Deva-\d+\b)+\s*$/i

/** 一条提交标题拆出来的几样东西。 */
export interface CommitSubjectParts {
  /** 提交类型（小写，如 `feat` / `fix`）；没有 `type:` 前缀时为 null。 */
  type: string | null
  /** 括号里的范围（如 `board`）；没有 `type(scope):` 前缀或没写 scope 时为 null。 */
  scope: string | null
  /** 中文说明：去掉 `type(scope): ` 前缀、` / English` 英文半段与尾部 `Deva-N` 卡号。 */
  summary: string
}

/**
 * 拆一条提交标题：`feat(board): 列滚动条不再挤压卡片 Deva-21 / overlay the column scrollbar`
 * → `{ type: 'feat', scope: 'board', summary: '列滚动条不再挤压卡片' }`。
 *
 * 只认首行（提交正文不参与）；拆完为空时回退成去掉前缀后的原文——宁可显示得长一点，也不能清空一行。
 */
export function parseCommitSubject(subject: string): CommitSubjectParts {
  const first =
    String(subject ?? '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  const m = COMMIT_PREFIX_RE.exec(first)
  const type = m ? m[1].toLowerCase() : null
  const scope = m && m[2] ? m[2].slice(1, -1).trim() || null : null
  const body0 = m ? m[3] : first
  /* 中英双语取第一个 ` / ` 之前那段：与 `board-commit-parse.ts` 的 `chineseSide` 同一条规则。 */
  const sep = body0.indexOf(' / ')
  const cn = sep >= 0 ? body0.slice(0, sep) : body0
  const summary = cn.replace(CARD_REF_TAIL_RE, '').trim()
  return { type, scope, summary: summary || body0.trim() || first }
}

/**
 * 多条提交里挑「主提交」的 type 权重：按 Conventional Commits 的类型分档，靠前权重高。
 * 不在表里的类型（`revert` 等）排在最后；权重相同取区间内最新的一条（`commits` 按 git log 顺序新→旧）。
 */
const TYPE_ORDER = ['feat', 'fix', 'perf', 'refactor', 'style', 'docs', 'test', 'build', 'chore', 'ci']

/**
 * 一条功能线的主行概括句：**只取一条主提交的中文说明**，不拼接、不合成。
 * - 一条提交 → 直接用这一条；
 * - 多条提交 → 按 `TYPE_ORDER` 权重取最高的一条（feat > fix > perf > refactor > …）；
 *   同权重取区间内最新的一条（`commits` 约定按 git log 顺序新→旧，取靠前的那条）。
 * 没有提交（空组）返回空串，由调用方回退成卡标题。
 */
export function groupSummaryLine(commits: ReadonlyArray<{ message: string }>): string {
  let best: { rank: number; summary: string } | null = null
  for (const c of commits) {
    const { type, summary } = parseCommitSubject(c.message)
    const idx = type != null ? TYPE_ORDER.indexOf(type) : -1
    const rank = idx >= 0 ? idx : TYPE_ORDER.length
    /* 严格小于才换：同权重保留先出现的那条（新→旧里排在前面的就是最新的）。 */
    if (best === null || rank < best.rank) best = { rank, summary }
  }
  return best?.summary ?? ''
}
