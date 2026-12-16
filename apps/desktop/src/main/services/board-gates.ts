/**
 * 看板的**纯函数门禁**（#51）：推进门（逐列硬证据）与完成门（结项条件）。
 *
 * 不 import store、不读盘、不写盘——判定只吃一张 `BoardCard`，因此能被服务层、工具层、
 * 结项确认卡与 `board_get` 的缺口提示共用一份口径（`closeoutGate` 与 `board_get` 禁止两套说法）。
 *
 * 证据门槛是**服务层强制**的：`advanceCard`（唯一向前写入口）与 `closeoutGate` 都会调这里；
 * 界面 / 工具层的预检只是把同一份结果展示出来，不是放行依据。
 */
import type {
  BoardAdvanceGate,
  BoardAdvanceTarget,
  BoardCard,
  BoardCardCheck,
  BoardColumn,
  BoardTestGateReason
} from '../../shared/board-protocol'
import { BOARD_COLUMN_ORDER, effectiveCardType } from '../../shared/board-protocol'
import { missingCoreRecords } from './board-record-gaps'

/** 需要硬证据才能进入的三列；`clarify` 是起点，`cancel` 是旁路终点，都不设门。 */
export const ADVANCE_GATE_COLUMNS: readonly BoardColumn[] = ['clarified', 'planned', 'building'] as const

export interface AdvanceCheck {
  ok: boolean
  gates: BoardAdvanceGate[]
  maxReachable: BoardColumn | null
}

function snippet(text: string, max = 36): string {
  const s = String(text ?? '').trim().replace(/\s+/g, ' ')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 单道门的证据判定。 */
export function evaluateGate(card: BoardCard, column: BoardColumn): BoardAdvanceGate {
  if (column === 'clarified') {
    const top = (card.comments ?? []).filter((c) => !c.parentId && !c.systemNote)
    const open = top.filter((c) => c.resolved !== true)
    if (open.length === 0) {
      return {
        column,
        ok: true,
        evidence: [top.length > 0 ? `一级评论 ${top.length} 条全部已解决` : '没有未解决的一级评论'],
        missing: []
      }
    }
    const sample = open.slice(0, 3).map((c) => c.id).join('、')
    return {
      column,
      ok: false,
      evidence: [`一级评论 ${top.length} 条，其中 ${open.length} 条未解决`],
      missing: [`还有 ${open.length} 条未解决的一级评论（${sample}${open.length > 3 ? ' 等' : ''}）`]
    }
  }

  if (column === 'planned' || column === 'building') {
    const decisions = card.decisions ?? []
    const confirmed = decisions.filter((d) => d.status === 'confirmed')
    const proposed = decisions.filter((d) => d.status === 'proposed')
    if (confirmed.length > 0) {
      const last = confirmed[confirmed.length - 1]
      const prefix = column === 'building' ? '方案确认证据仍成立：' : ''
      return {
        column,
        ok: true,
        evidence: [`${prefix}已有 ${confirmed.length} 条 confirmed 决策（${snippet(last.conclusion)}）`],
        missing: []
      }
    }
    const missing =
      proposed.length > 0
        ? [`方案确认只有 ${proposed.length} 条 proposed，还没有 confirmed 决策`]
        : decisions.length > 0
          ? [`现有 ${decisions.length} 条决策都不是 confirmed（没有有效方案确认）`]
          : ['还没有方案决策，至少需要 1 条 confirmed 决策']
    return { column, ok: false, evidence: [], missing }
  }

  return { column, ok: true, evidence: ['该列不设推进门'], missing: [] }
}

/** 从 `card.column` 推进到 `target` 需要依次通过的门（不含起点，含目标）。 */
export function gatesBetween(card: BoardCard, target: BoardColumn): BoardAdvanceGate[] {
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(card.column)
  const toIdx = BOARD_COLUMN_ORDER.indexOf(target)
  if (fromIdx < 0 || toIdx <= fromIdx) return []
  const out: BoardAdvanceGate[] = []
  for (let i = fromIdx + 1; i <= toIdx; i++) {
    const col = BOARD_COLUMN_ORDER[i]
    if (ADVANCE_GATE_COLUMNS.includes(col)) out.push(evaluateGate(card, col))
  }
  return out
}

/** 当前列到目标列的逐门判定 + 最远可达列（不自动降级，只指出能走到哪）。 */
export function evaluateAdvance(card: BoardCard, target: BoardColumn): AdvanceCheck {
  const gates = gatesBetween(card, target)
  const { maxReachable } = evaluateAdvanceTargets(card)
  return { ok: gates.length > 0 && gates.every((g) => g.ok), gates, maxReachable }
}

/**
 * 所有 `> 当前列` 的合法目标列及逐门结果，外加 `maxReachable`。
 * 归类卡（由调用方识别）不参与列推进，这里只按列计算纯证据。
 */
export function evaluateAdvanceTargets(card: BoardCard): {
  targets: BoardAdvanceTarget[]
  maxReachable: BoardColumn | null
} {
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(card.column)
  if (fromIdx < 0) return { targets: [], maxReachable: null }
  const targets: BoardAdvanceTarget[] = []
  let maxReachable: BoardColumn | null = card.column
  for (let i = fromIdx + 1; i < BOARD_COLUMN_ORDER.length; i++) {
    const to = BOARD_COLUMN_ORDER[i]
    const gates: BoardAdvanceGate[] = []
    for (let j = fromIdx + 1; j <= i; j++) {
      const col = BOARD_COLUMN_ORDER[j]
      if (ADVANCE_GATE_COLUMNS.includes(col)) gates.push(evaluateGate(card, col))
    }
    const ok = gates.every((g) => g.ok)
    targets.push({ to, ok, gates })
    if (ok) maxReachable = to
  }
  return { targets, maxReachable }
}

/** 逐门清单（✓/✗ + 证据 / 缺口），给工具回执、错误消息与强推记录共用。 */
export function formatGateLines(gates: readonly BoardAdvanceGate[]): string[] {
  const lines: string[] = []
  for (const g of gates) {
    const mark = g.ok ? '✓' : '✗'
    const label = `${g.column}`
    const facts = g.ok ? g.evidence : g.missing
    lines.push(`${mark} ${label}${facts.length ? `：${facts.join('；')}` : ''}`)
    if (g.ok && g.evidence.length === 0) lines[lines.length - 1] = `${mark} ${label}`
    if (!g.ok && g.evidence.length > 0) {
      lines.push(`  现状：${g.evidence.join('；')}`)
    }
  }
  return lines
}

/** 推进被拦时的完整回执正文（含每道门、缺口事实与 `maxReachable`）。 */
export function formatAdvanceBlockReport(
  target: BoardColumn,
  check: AdvanceCheck
): string {
  const lines = formatGateLines(check.gates)
  const tail = `maxReachable: ${check.maxReachable ?? '无'}`
  return [
    `推进到「${target}」被证据门拦下（证据不齐，整列拒绝，未做任何写入）：`,
    ...lines,
    tail
  ].join('\n')
}

// ── 完成门（结项条件）────────────────────────────────────────────────────────

export interface CloseoutItemGap {
  key:
    | 'decision'
    | 'verification'
    | 'commit'
    | 'milestone-build'
    | 'milestone-cr'
    | 'milestone-verify'
    | 'verification-pass'
    /* #58 测试门：卡上配置了测试命令但最近一次检查未通过 / 未跑过 / 已过期。 */
    | 'test'
  label: string
  detail: string
  fix: string
}

/**
 * 结项条件对这些卡**不适用**（免检）：归类卡（按 `effectiveCardType`：显式 `category`
 * 即使没有子卡也免，显式 `item` 即使有子卡也不免）、`dropped` 卡、回收站卡。
 *
 * 抽出来给两处共用，避免口径漂移：`board-child.ts` 的 `closeoutGate`（结项确认卡）与
 * `tools.ts` 的 `gapTail`（`board_get` 缺口提示）。`closeoutGate` 的调用方
 * （`closeoutCard` / `runBoardProposeCloseout`）已先拒掉结项卡；`board_get` 是否跳过
 * 已结项卡由 `gapTail` 自己另判。
 */
export function closeoutGateExempt(card: BoardCard, cards: readonly BoardCard[]): boolean {
  const hasChildren = cards.some((c) => c.parentId === card.id)
  const isParent = effectiveCardType(card, hasChildren) === 'category'
  const isDropped = card.childState === 'dropped'
  const isDiscardedCard = typeof card.discardedAt === 'number' && card.discardedAt > 0
  return isParent || isDropped || isDiscardedCard
}

/**
 * 单张卡的结项条件缺口；返回空数组 = 满足全部条件。
 *
 * 判定口径（#51）：提交 ≥1、`cr` 阶段里程碑、`verify` 阶段里程碑、`build` 阶段里程碑、
 * 至少一条 `result === 'pass'` 的验收；原有决策 / 验收 / 提交存在性检查保留。
 * 父卡（归类）与回收站 / 已丢弃卡的豁免由调用方按 `closeoutGateExempt` 先判。
 */
export function closeoutItemGaps(card: BoardCard): CloseoutItemGap[] {
  const gaps: CloseoutItemGap[] = []
  const core = missingCoreRecords(card)
  if (core.includes('decision')) {
    gaps.push({
      key: 'decision',
      label: '决策',
      detail: '还没有任何决策',
      fix: '决策用 board_propose_decision 记取舍'
    })
  }
  if (core.includes('verification')) {
    gaps.push({
      key: 'verification',
      label: '验收',
      detail: '还没有任何验收',
      fix: '验收用 board_verify 记证据'
    })
  }
  if (core.includes('commit')) {
    gaps.push({
      key: 'commit',
      label: '提交',
      detail: '还没有关联任何提交',
      fix: '提交用 board_link_commit 挂上'
    })
  }

  const stages = new Set((card.milestones ?? []).map((m) => m.stage))
  const stageGaps: Array<[CloseoutItemGap['key'], string, string, string]> = [
    ['milestone-build', 'build 阶段里程碑', '缺少 build 阶段的里程碑', '用 board_milestone 补一条 build 阶段里程碑'],
    ['milestone-cr', 'cr 阶段里程碑', '缺少 cr 阶段的里程碑', '用 board_milestone 补一条 cr 阶段里程碑'],
    ['milestone-verify', 'verify 阶段里程碑', '缺少 verify 阶段的里程碑', '用 board_milestone 补一条 verify 阶段里程碑']
  ]
  for (const [key, label, detail, fix] of stageGaps) {
    const stage = key.split('-')[1]
    if (!stages.has(stage as never)) gaps.push({ key, label, detail, fix })
  }

  const verifications = card.verifications ?? []
  if (!verifications.some((v) => v.result === 'pass')) {
    gaps.push({
      key: 'verification-pass',
      label: 'pass 验收',
      detail:
        verifications.length > 0
          ? `现有 ${verifications.length} 条验收里没有一条 result=pass`
          : '还没有通过验收（result=pass）',
      fix: '用 board_verify 跑一条通过（result=pass）'
    })
  }
  return gaps
}

// ── 测试门（#58） ─────────────────────────────────────────────────────────────

/**
 * 测试门判定结果（纯判定；root / HEAD 由服务层 `board-checks.ts` 注入）。
 *
 * `ok:false` 时 `message` 已经包含原因与 stdout/stderr 尾部，直接回灌给 AI / 写进结项门消息。
 */
export interface TestGateVerdict {
  ok: boolean
  reason: BoardTestGateReason
  command?: string
  message?: string
  check?: BoardCardCheck
  /** 判定时看到的 HEAD sha；拿不到（无项目根 / 非 git 仓库）时为 null。 */
  headSha?: string | null
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : '（无提交）'
}

/**
 * 测试失败的一句话摘要 + 输出尾部（stdout / stderr 各取存的尾部）。
 * 判据只认退出码 0：超时被终止、启动失败都不算通过。
 */
export function testCheckFailureText(check: BoardCardCheck): string {
  const head = check.timedOut
    ? `测试命令 \`${check.command}\` 超时（${check.timeoutMs}ms）被终止`
    : check.error
      ? `测试命令 \`${check.command}\` 无法执行：${check.error}`
      : `测试命令 \`${check.command}\` 未通过（退出码 ${check.exitCode === null ? '无' : check.exitCode}）`
  const blocks: string[] = [head]
  const out = check.stdoutTail.trim()
  const err = check.stderrTail.trim()
  if (out) blocks.push(`stdout 尾部：\n${out}`)
  if (err) blocks.push(`stderr 尾部：\n${err}`)
  if (!out && !err) blocks.push('（没有任何输出）')
  return blocks.join('\n')
}

/**
 * 测试门唯一判定（纯函数）。
 *
 * 规则（#58 已澄清边界）：
 *  - 未配命令 → 放行（旧卡缺省即未配，不迁移）；
 *  - 项目根不可用 → 拒绝并说清原因（不瞎跑）；
 *  - 配了命令 → 必须有最近一次检查，且命令一致、HEAD 一致；
 *  - 只认退出码 0 且未超时、未启动失败；否则拒绝并回灌输出尾部。
 *
 * 调用方（`board_link_commit` / `closeoutGate` / `board_get` 缺口提示 / 只读 IPC）共用这一份，
 * 不另写第二套口径。
 */
export function evaluateTestGate(
  card: BoardCard,
  ctx: { headSha: string | null; rootError?: string | null }
): TestGateVerdict {
  const command = typeof card.testCommand === 'string' ? card.testCommand.trim() : ''
  if (!command) return { ok: true, reason: 'not-configured' }
  if (ctx.rootError) {
    return {
      ok: false,
      reason: 'no-root',
      command,
      headSha: ctx.headSha ?? null,
      message: `配置了测试命令 \`${command}\`，但${ctx.rootError}`
    }
  }
  const check = card.testCheck
  if (!check) {
    return {
      ok: false,
      reason: 'missing',
      command,
      headSha: ctx.headSha ?? null,
      message:
        `配置了测试命令 \`${command}\`，但这张卡还没有跑过测试。` +
        `挂提交或结项时服务层会自动执行一次；先把命令对应的测试跑通，再重试。`
    }
  }
  if (check.command.trim() !== command) {
    return {
      ok: false,
      reason: 'stale-command',
      command,
      check,
      headSha: ctx.headSha ?? null,
      message:
        `测试命令已改（当前 \`${command}\`，最近一次检查跑的是 \`${check.command}\`），` +
        `那次结果已过期；下次挂提交或结项会自动按当前命令重跑。`
    }
  }
  const prevHead = check.headSha ?? null
  const curHead = ctx.headSha ?? null
  if (prevHead !== curHead) {
    return {
      ok: false,
      reason: 'stale-head',
      command,
      check,
      headSha: ctx.headSha ?? null,
      message:
        `HEAD 已变化（最近一次检查在 ${shortSha(prevHead)}，当前 ${shortSha(curHead)}），` +
        `那次测试结果已过期；下次挂提交或结项会自动在当前 HEAD 重跑。`
    }
  }
  if (!check.ok || check.exitCode !== 0 || check.timedOut || check.error) {
    const reason: BoardTestGateReason = check.timedOut ? 'timeout' : check.error ? 'spawn-error' : 'failed'
    return {
      ok: false,
      reason,
      command,
      check,
      headSha: ctx.headSha ?? null,
      message: testCheckFailureText(check)
    }
  }
  return { ok: true, reason: 'passed', command, check, headSha: ctx.headSha ?? null }
}
