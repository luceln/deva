/**
 * 看板 · 需求归属误挂纠正（#57 阶段三）。
 *
 * ## 流程（AI 提议 → 用户确认 → 服务层复核后原子迁移）
 *
 * 1. `board_propose_correction` 工具调 `proposeBoardCorrection()`：**只登记提议，不碰 board.json**。
 *    提议里带源卡 / 目标卡的满快照（含 `revision`）和要迁的记录清单。
 * 2. 界面把提议呈给用户，用户确认后走 IPC `board:correction-confirm` → `confirmBoardCorrection()`。
 * 3. 确认时**重新校验两张卡的 `revision`**（以及存在 / 未结项 / 未回收）：任一变化 → `stale`，
 *    拒绝迁移，要求重新提议。通过后在一个 `persist()` 里把记录从源卡搬到目标卡（原子：失败回滚内存）。
 * 4. 往目标卡追加一条**审计评论**，写清从哪张卡、迁了哪些记录、提议 id。同一 `proposalId` 再次确认 → `unchanged`（幂等）。
 *
 * ## 为什么不支持就明确拒绝
 *
 * 「安全迁移」要求记录是**自包含**的：一级评论连同它的整条回复线程、无取代链的决策、整条验收用例
 * （连同 history）、单条里程碑、一条提交连同它的评论。跨卡引用的结构（决策互相 `replaces`/`supersedes`、
 * 二级回复单飞）迁过去会留下悬空引用，所以**明确拒绝并说清原因**，不做「尽力而为」的半迁移。
 *
 * ## 提议只活在内存里
 *
 * 提议是「当场确认」的短命对象（用户看到卡片就点）。存内存即可，重启丢掉最多让 AI 重新提一次，
 * 比往 board.json 加一个需要跨版本兼容的 `proposals` 段划算得多（与 `prompted` 去重同一思路）。
 */
import type { BoardCard, BoardTargetSnapshot } from '../../shared/board-protocol'
import { randomUUID } from 'node:crypto'
import { cache, getCard, isClosed, isDiscarded, persist, writeFailedText } from './board-store'
import { assertBoardTarget, snapshotOf } from './board-target'
import { noCardContent, noCardHint } from './board-nocard'

/** 可迁移的记录种类（与 `BoardCard` 上的数组字段一一对应）。 */
export type CorrectionKind = 'comment' | 'decision' | 'verification' | 'milestone' | 'commit'

export interface CorrectionRecordRef {
  kind: CorrectionKind
  /** 记录 id（评论 / 决策 / 验收 / 里程碑用 id；提交用 sha）。 */
  recordId: string
}

export interface BoardCorrectionProposal {
  proposalId: string
  sessionId: string
  createdAt: number
  reason?: string
  /** 提议时刻的源卡满快照（确认时用它比对 revision）。 */
  source: BoardTargetSnapshot
  /** 提议时刻的目标卡满快照。 */
  target: BoardTargetSnapshot
  records: CorrectionRecordRef[]
  /** 已确认执行时刻（幂等 + 界面区分「待确认 / 已执行」）。 */
  appliedAt?: number
}

const proposals = new Map<string, BoardCorrectionProposal>()

/** 记一条提议（不经 board.json）。 */
export function proposeBoardCorrection(p: BoardCorrectionProposal): void {
  proposals.set(p.proposalId, p)
}

/** 取一条提议（界面 / 确认流程用）。 */
export function getBoardCorrection(proposalId: string): BoardCorrectionProposal | undefined {
  return proposals.get(proposalId)
}

/** 列出某会话的待确认提议（界面展示）。 */
export function listBoardCorrections(sessionId: string): BoardCorrectionProposal[] {
  return [...proposals.values()].filter((p) => p.sessionId === sessionId && !p.appliedAt)
}

/* ── 结构安全检查 ─────────────────────────────────────────────────────── */

interface MovePlan {
  /** 源卡上要删掉的记录对象（按引用删，避免 id 碰撞）。 */
  removeFromSource: Array<{ kind: CorrectionKind; obj: unknown }>
  /** 要追加到目标卡的记录对象。 */
  appendToTarget: Array<{ kind: CorrectionKind; obj: unknown }>
  /** 人话摘要（审计评论用）。 */
  summary: string[]
}

/**
 * 校验这批记录能不能**安全迁移**，能则返回搬运计划，否则返回拒绝原因。
 * 纯函数：只读两张卡，不改。
 */
function planMove(source: BoardCard, _target: BoardCard, records: CorrectionRecordRef[]): MovePlan | string {
  const plan: MovePlan = { removeFromSource: [], appendToTarget: [], summary: [] }
  for (const r of records) {
    if (r.kind === 'comment') {
      const top = (source.comments ?? []).find((c) => c.id === r.recordId)
      if (!top) return `源卡上找不到评论 ${r.recordId}`
      if (top.parentId) return `评论 ${r.recordId} 是二级回复，不能单迁——请指定它的一级父评论`
      const thread = (source.comments ?? []).filter((c) => c.id === top.id || c.parentId === top.id)
      for (const c of thread) plan.removeFromSource.push({ kind: 'comment', obj: c })
      for (const c of thread) plan.appendToTarget.push({ kind: 'comment', obj: c })
      plan.summary.push(`评论「${top.body.slice(0, 24)}${top.body.length > 24 ? '…' : ''}」及其 ${thread.length - 1} 条回复`)
    } else if (r.kind === 'decision') {
      const d = (source.decisions ?? []).find((x) => x.id === r.recordId)
      if (!d) return `源卡上找不到决策 ${r.recordId}`
      const others = source.decisions ?? []
      if (d.supersedes) return `决策「${d.conclusion}」已被别的决策取代（supersedes），不能迁`
      if (d.replaces) return `决策「${d.conclusion}」正在提议取代别的决策（replaces），先把这条链处理完再迁`
      if (others.some((o) => o.replaces === d.id)) return `决策「${d.conclusion}」被另一条决策的 replaces 指向，不能迁`
      plan.removeFromSource.push({ kind: 'decision', obj: d })
      plan.appendToTarget.push({ kind: 'decision', obj: d })
      plan.summary.push(`决策「${d.conclusion}」`)
    } else if (r.kind === 'verification') {
      const v = (source.verifications ?? []).find((x) => x.id === r.recordId)
      if (!v) return `源卡上找不到验收用例 ${r.recordId}`
      plan.removeFromSource.push({ kind: 'verification', obj: v })
      plan.appendToTarget.push({ kind: 'verification', obj: v })
      plan.summary.push(`验收用例「${v.title}」（含 ${(v.history ?? []).length} 条历史）`)
    } else if (r.kind === 'milestone') {
      const m = (source.milestones ?? []).find((x) => x.id === r.recordId)
      if (!m) return `源卡上找不到里程碑 ${r.recordId}`
      plan.removeFromSource.push({ kind: 'milestone', obj: m })
      plan.appendToTarget.push({ kind: 'milestone', obj: m })
      plan.summary.push(`里程碑「${m.title}」`)
    } else if (r.kind === 'commit') {
      const c = (source.commits ?? []).find((x) => x.sha === r.recordId)
      if (!c) return `源卡上找不到提交 ${r.recordId}`
      plan.removeFromSource.push({ kind: 'commit', obj: c })
      plan.appendToTarget.push({ kind: 'commit', obj: c })
      plan.summary.push(`提交 \`${c.sha.slice(0, 8)}\`（连同其 ${(c.comments ?? []).length} 条评论）`)
    }
  }
  if (!plan.appendToTarget.length) return '没有可迁移的记录'
  return plan
}

function pushRecord(card: BoardCard, kind: CorrectionKind, obj: unknown): void {
  if (kind === 'comment') (card.comments ??= []).push(obj as NonNullable<BoardCard['comments']>[number])
  else if (kind === 'decision') (card.decisions ??= []).push(obj as NonNullable<BoardCard['decisions']>[number])
  else if (kind === 'verification') (card.verifications ??= []).push(obj as NonNullable<BoardCard['verifications']>[number])
  else if (kind === 'milestone') (card.milestones ??= []).push(obj as NonNullable<BoardCard['milestones']>[number])
  else if (kind === 'commit') (card.commits ??= []).push(obj as NonNullable<BoardCard['commits']>[number])
}

function dropRecord(card: BoardCard, kind: CorrectionKind, obj: unknown): void {
  const arr =
    kind === 'comment'
      ? card.comments
      : kind === 'decision'
        ? card.decisions
        : kind === 'verification'
          ? card.verifications
          : kind === 'milestone'
            ? card.milestones
            : card.commits
  if (!arr) return
  const i = arr.indexOf(obj as never)
  if (i >= 0) arr.splice(i, 1)
}

/* ── 确认执行 ─────────────────────────────────────────────────────────── */

export interface ConfirmCorrectionResult {
  ok: boolean
  reason?: 'not-found' | 'stale' | 'invalid' | 'write-failed'
  message: string
}

/**
 * 用户确认后执行迁移。**先复核 source/target 的 revision**，再原子搬运并追加审计评论。
 *
 * 幂等：同一 `proposalId` 已执行过 → 返回 ok（`message` 说明已执行过），不重复搬。
 */
export function confirmBoardCorrection(proposalId: string): ConfirmCorrectionResult {
  const p = proposals.get(proposalId)
  if (!p) return { ok: false, reason: 'not-found', message: `没有这条纠正提议：${proposalId}` }
  if (p.appliedAt) return { ok: true, message: `这条纠正已经执行过（${new Date(p.appliedAt).toLocaleString()}），不重复迁移` }

  const source = getCard(p.source.cardId)
  const target = getCard(p.target.cardId)
  if (!source || !target) {
    const missing = !source ? p.source.cardId : p.target.cardId
    return { ok: false, reason: 'not-found', message: `源卡或目标卡已不存在，纠正作废：${noCardContent(missing)}` }
  }
  if (isClosed(source) || isClosed(target)) return { ok: false, reason: 'invalid', message: '源卡或目标卡已结项，不能迁移记录' }
  if (isDiscarded(source) || isDiscarded(target)) return { ok: false, reason: 'invalid', message: '源卡或目标卡在回收站里，先恢复再迁移' }

  /* 复核：确认时两张卡都必须还是提议那一刻的样子（revision 一致），否则拒绝，让 AI 重新提议。 */
  const sv = assertBoardTarget(p.source)
  if (!sv.ok) return { ok: false, reason: sv.reason === 'stale' ? 'stale' : 'invalid', message: `源卡已变化：${sv.message}` }
  const tv = assertBoardTarget(p.target)
  if (!tv.ok) return { ok: false, reason: tv.reason === 'stale' ? 'stale' : 'invalid', message: `目标卡已变化：${tv.message}` }

  const plan = planMove(source, target, p.records)
  if (typeof plan === 'string') return { ok: false, reason: 'invalid', message: plan }

  /* 原子搬运：先记下两张卡的记录数组副本，persist() 失败时整体还原（不留下半迁移）。 */
  const sourceBackup = {
    comments: [...(source.comments ?? [])],
    decisions: [...(source.decisions ?? [])],
    verifications: [...(source.verifications ?? [])],
    milestones: [...(source.milestones ?? [])],
    commits: [...(source.commits ?? [])]
  }
  const targetBackup = {
    comments: [...(target.comments ?? [])],
    decisions: [...(target.decisions ?? [])],
    verifications: [...(target.verifications ?? [])],
    milestones: [...(target.milestones ?? [])],
    commits: [...(target.commits ?? [])]
  }

  for (const m of plan.removeFromSource) dropRecord(source, m.kind, m.obj)
  for (const m of plan.appendToTarget) pushRecord(target, m.kind, m.obj)

  /* 审计事件：一条明确标注来源与提议 id 的评论（复用评论结构，不新增需要跨版本兼容的字段）。 */
  const audit = {
    id: `corr_${proposalId}`,
    authorId: 'deva-correction',
    authorName: '看板归属纠正',
    createdAt: Date.now(),
    body:
      `【看板归属纠正】从 #${source.seq}「${source.title}」迁移了 ${plan.summary.length} 项记录到本卡：\n` +
      plan.summary.map((s) => `- ${s}`).join('\n') +
      (p.reason ? `\n\n纠正原因：${p.reason}` : '') +
      `\n\n（提议 ${proposalId}，经用户确认后由服务层复核 revision 并迁移）`
  }
  ;(target.comments ??= []).push(audit as NonNullable<BoardCard['comments']>[number])
  target.updatedAt = Date.now()
  source.updatedAt = Date.now()

  if (!persist()) {
    source.comments = sourceBackup.comments
    source.decisions = sourceBackup.decisions
    source.verifications = sourceBackup.verifications
    source.milestones = sourceBackup.milestones
    source.commits = sourceBackup.commits
    target.comments = targetBackup.comments
    target.decisions = targetBackup.decisions
    target.verifications = targetBackup.verifications
    target.milestones = targetBackup.milestones
    target.commits = targetBackup.commits
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已还原，但写入 board.json 失败，纠正未生效') }
  }

  p.appliedAt = Date.now()
  return { ok: true, message: `已把 ${plan.summary.length} 项记录从 #${source.seq} 迁移到 #${target.seq}「${target.title}」` }
}

/** 用一张卡的 id 生成满快照（供工具在提议时调用，与读卡口径一致）。 */
export function fullSnapshotOf(cardId: string): BoardTargetSnapshot | null {
  const c = cache.get(cardId)
  return c ? snapshotOf(c) : null
}

export interface CreateCorrectionInput {
  sessionId: string
  sourceId: string
  targetId: string
  source?: BoardTargetSnapshot
  target?: BoardTargetSnapshot
  records: CorrectionRecordRef[]
  reason?: string
}

/**
 * 提议的**唯一入口**（工具 `board_propose_correction` 调它）：校验两张卡与记录结构后登记提议。
 *
 * 校验顺序：源/目标不同 → 两张卡存在且未结项/未回收 → 传入的快照与当前一致（挡住「拿旧快照提纠正」）
 * → 这批记录能安全迁移（`planMove`）。任一不过 → 返回拒绝原因，**不登记提议、不写盘**。
 */
export function createCorrectionProposal(
  input: CreateCorrectionInput
): { ok: true; proposal: BoardCorrectionProposal } | { ok: false; message: string } {
  const { sourceId, targetId, records } = input
  if (!sourceId || !targetId) return { ok: false, message: '请给 sourceCardId 与 targetCardId' }
  if (sourceId === targetId) return { ok: false, message: '源卡与目标卡是同一张，没有可纠正的归属' }
  if (!records.length) return { ok: false, message: '请给 records（要迁移哪几条记录）' }

  const source = getCard(sourceId)
  const target = getCard(targetId)
  if (!source) return { ok: false, message: `没有源卡：${sourceId}\n${noCardHint()}` }
  if (!target) return { ok: false, message: `没有目标卡：${targetId}\n${noCardHint()}` }
  if (isClosed(source) || isClosed(target)) return { ok: false, message: '源卡或目标卡已结项，不能迁移记录' }
  if (isDiscarded(source) || isDiscarded(target)) return { ok: false, message: '源卡或目标卡在回收站里，先恢复再迁移' }

  const sv = assertBoardTarget({ cardId: sourceId, ...(input.source ?? {}) })
  if (!sv.ok) return { ok: false, message: `源卡快照不符：${sv.message}` }
  const tv = assertBoardTarget({ cardId: targetId, ...(input.target ?? {}) })
  if (!tv.ok) return { ok: false, message: `目标卡快照不符：${tv.message}` }

  const plan = planMove(source, target, records)
  if (typeof plan === 'string') return { ok: false, message: plan }

  const proposal: BoardCorrectionProposal = {
    proposalId: randomUUID(),
    sessionId: input.sessionId,
    createdAt: Date.now(),
    reason: input.reason,
    source: snapshotOf(source),
    target: snapshotOf(target),
    records
  }
  proposeBoardCorrection(proposal)
  return { ok: true, proposal }
}
