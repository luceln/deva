/**
 * 看板的**纯函数门禁**（#51）：推进门（逐列硬证据）、完成门（结项条件）与结项准入 `closeoutGate`。
 *
 * 不 import store、不读盘、不写盘——判定只吃一张 `BoardCard`，因此能被服务层、工具层、
 * 结项确认卡与 `board_get` 的缺口提示共用一份口径（`closeoutGate` 与 `board_get` 禁止两套说法）。
 *
 * 证据门槛是**服务层强制**的：`advanceCard`（唯一向前写入口）与 `closeoutGate` 都会调这里；
 * 界面 / 工具层的预检只是把同一份结果展示出来，不是放行依据。
 *
 * ## 为什么放在 `shared/`（#77 · A9）
 *
 * 这里只依赖协议类型与 `missingCoreRecords` / 工作项结算（同是纯函数），主进程与 `dev-mock` 预览要的是
 * 同一套判定与同一份拒绝文案（判据在 `.deva/qa/check-board-conversation-sync.cjs`）。
 * 唯一不纯的一项是 #58 测试门缺口：调用方通过 `closeoutGate(..., testGapOf)` 注入（主进程传
 * `board-checks.ts` 的 `closeoutTestGap`，它要读盘 / 起进程；预览不传）。
 * 放在 `main/services/` 时 renderer 侧的 `dev-mock` 只能整段照抄一份，两份会漂移；搬到
 * `shared/` 后两边 import 同一份，主进程 `main/services/board-gates.ts` 只做转导出（兼容旧
 * import 路径，调用方一行不改）。**不碰 electron / fs / node:***——这是 shared 的硬边界。
 */
import type {
  BoardAdvanceGate,
  BoardAdvanceTarget,
  BoardCard,
  BoardCardCheck,
  BoardColumn,
  BoardMilestone,
  BoardTestGateReason,
  BoardVerification
} from './board-protocol'
import { BOARD_COLUMN_ORDER, effectiveCardType, isBlockingComment } from './board-protocol'
import { missingCoreRecords } from './board-record-gaps'

/** 需要硬证据才能进入的三列；`clarify` 是起点，`cancel` 是旁路终点，都不设门。 */
export const ADVANCE_GATE_COLUMNS: readonly BoardColumn[] = ['clarified', 'planned', 'building'] as const

export interface AdvanceCheck {
  ok: boolean
  gates: BoardAdvanceGate[]
  maxReachable: BoardColumn | null
}

/**
 * 质量护栏那几道门的可选开关（#100）。缺省 `{ requireAcceptance: true }`——「进入实现中」那道门要求卡的
 * `acceptance`（验收标准）非空；`antiHandroll.level === 'off'` 档由调用方传 `false` 放行老卡。
 *
 * 两个开关都由主进程 `quality-guard.ts` 的 `gateOpts()` 按档位算（同一条 `level === 'off'` 口径），
 * shared 层不读配置，只认调用方传进来的开关。
 */
export interface GateOpts {
  /** 缺省 true：「进入实现中（building）」要求 `card.acceptance` 非空。 */
  requireAcceptance?: boolean
  /**
   * 缺省 true：结项要求至少一条验收留下过「先失败后通过」的运行记录（#209 `failFirstVerdict`）。
   * `off` 档传 `false`：那道门是为「本仓先红后绿」立的，档位关掉时不拦新用户。
   */
  requireFailFirst?: boolean
}

function requireAcceptance(opts?: GateOpts): boolean {
  return opts?.requireAcceptance !== false
}

function requireFailFirst(opts?: GateOpts): boolean {
  return opts?.requireFailFirst !== false
}

/**
 * 验收标准的三自检 + 指认验证方式（#209）——**验收口径的唯一一份措辞**。
 *
 * 说话的对象都是模型（工具描述、门禁拒绝文案、计划模板），所以放在 shared：`tools.ts` 的
 * `board_update` 描述正文 / 它的 `acceptance` 参数 / `knowledge_brief` 的 `acceptance` 回填 /
 * `exit_plan` 的计划模板，以及本文件的推进门拒绝文案，全都拼这一句。
 * 各写一套措辞必然会有一处停在上一个口径，而模型看的就是这些文案，所以别在别处再抄一遍。
 */
export const ACCEPTANCE_RULE =
  '**每条验收都要过三自检**：① 能写成一条断言；② 两个人读结论一致；③ 能自动或规则判定。' +
  '每条后面跟「验证：判据文件名 或 命令」（例：`验证：npm test -- order.test.ts`）——没有验证方式的验收不算验收。'

/** 卡上非空的验收标准条目（逐条 trim、去空）。 */
export function acceptanceItems(card: BoardCard): string[] {
  const raw = card.acceptance
  if (!Array.isArray(raw)) return []
  return raw.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((x) => x.length > 0)
}

function snippet(text: string, max = 36): string {
  const s = String(text ?? '').trim().replace(/\s+/g, ' ')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 单道门的证据判定。 */
export function evaluateGate(card: BoardCard, column: BoardColumn, opts?: GateOpts): BoardAdvanceGate {
  if (column === 'clarified') {
    /*
     * 只有「待处理」的一级评论会挡澄清门（见协议 `isBlockingComment`）：未解决的记录型评论
     * （AI 汇报、人显式标成记录、老数据里的非 user）只是留痕，不该拦推进——但它们**没消失**。
     * 所以通过时与拦下时都带同一句条数（`recordNote` 只在这里生成一次）：
     *  - 通过时读的人别以为一条评论都没有；
     *  - 拦下时用户看到「1 条待处理未解决」会以为只有这一条，需要知道另外那几条只是记录。
     */
    const top = (card.comments ?? []).filter((c) => !c.parentId && !c.systemNote)
    const blocking = top.filter((c) => isBlockingComment(c))
    const open = blocking.filter((c) => c.resolved !== true)
    const openRecords = top.filter((c) => !isBlockingComment(c) && c.resolved !== true).length
    const recordNote = openRecords > 0 ? `另有 ${openRecords} 条记录型评论未解决，不挡门` : ''
    if (open.length === 0) {
      const base =
        blocking.length > 0
          ? `待处理的一级评论 ${blocking.length} 条全部已解决`
          : '没有未解决的待处理评论'
      return {
        column,
        ok: true,
        evidence: recordNote ? [base, recordNote] : [base],
        missing: []
      }
    }
    const sample = open.slice(0, 3).map((c) => c.id).join('、')
    const missing = [`还有 ${open.length} 条待处理的一级评论未解决（${sample}${open.length > 3 ? ' 等' : ''}）`]
    if (recordNote) missing.push(recordNote)
    return {
      column,
      ok: false,
      evidence: recordNote ? [`待处理的一级评论 ${blocking.length} 条，其中 ${open.length} 条未解决`, recordNote] : [`待处理的一级评论 ${blocking.length} 条，其中 ${open.length} 条未解决`],
      missing
    }
  }

  if (column === 'planned' || column === 'building') {
    const decisions = card.decisions ?? []
    const confirmed = decisions.filter((d) => d.status === 'confirmed')
    const proposed = decisions.filter((d) => d.status === 'proposed')
    /*
     * #100：推进到「实现中（building）」还要验收标准（`acceptance`）非空——写代码前先说清
     * 「做完要满足什么」（正常 / 空 / 长 / 错 / 重复 / 并发）。老卡没有这个字段就停在这道门前，
     * 用 `board_update` 补上即可过；`off` 档由调用方传 `requireAcceptance: false` 不拦。
     */
    const needAcc = column === 'building' && requireAcceptance(opts)
    const acc = acceptanceItems(card)
    const accGap =
      '验收标准为空：推进到「实现中」前先用 board_update 写 acceptance（正常 / 空 / 长 / 错 / 重复 / 并发）。' +
      ACCEPTANCE_RULE
    if (confirmed.length > 0) {
      const last = confirmed[confirmed.length - 1]
      if (needAcc && acc.length === 0) {
        return {
          column,
          ok: false,
          evidence: [`已有 ${confirmed.length} 条 confirmed 决策（${snippet(last.conclusion)}）`],
          missing: [accGap]
        }
      }
      const prefix = column === 'building' ? '方案确认证据仍成立：' : ''
      return {
        column,
        ok: true,
        evidence: [
          `${prefix}已有 ${confirmed.length} 条 confirmed 决策（${snippet(last.conclusion)}）`,
          ...(needAcc ? [`验收标准 ${acc.length} 条`] : [])
        ],
        missing: []
      }
    }
    const missing =
      proposed.length > 0
        ? [`方案确认只有 ${proposed.length} 条 proposed，还没有 confirmed 决策`]
        : decisions.length > 0
          ? [`现有 ${decisions.length} 条决策都不是 confirmed（没有有效方案确认）`]
          : ['还没有方案决策，至少需要 1 条 confirmed 决策']
    if (needAcc && acc.length === 0) missing.push(accGap)
    return { column, ok: false, evidence: [], missing }
  }

  return { column, ok: true, evidence: ['该列不设推进门'], missing: [] }
}

/** 从 `card.column` 推进到 `target` 需要依次通过的门（不含起点，含目标）。 */
export function gatesBetween(card: BoardCard, target: BoardColumn, opts?: GateOpts): BoardAdvanceGate[] {
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(card.column)
  const toIdx = BOARD_COLUMN_ORDER.indexOf(target)
  if (fromIdx < 0 || toIdx <= fromIdx) return []
  const out: BoardAdvanceGate[] = []
  for (let i = fromIdx + 1; i <= toIdx; i++) {
    const col = BOARD_COLUMN_ORDER[i]
    if (ADVANCE_GATE_COLUMNS.includes(col)) out.push(evaluateGate(card, col, opts))
  }
  return out
}

/** 当前列到目标列的逐门判定 + 最远可达列（不自动降级，只指出能走到哪）。 */
export function evaluateAdvance(card: BoardCard, target: BoardColumn, opts?: GateOpts): AdvanceCheck {
  const gates = gatesBetween(card, target, opts)
  const { maxReachable } = evaluateAdvanceTargets(card, opts)
  return { ok: gates.length > 0 && gates.every((g) => g.ok), gates, maxReachable }
}

/**
 * 所有 `> 当前列` 的合法目标列及逐门结果，外加 `maxReachable`。
 * 归类卡（由调用方识别）不参与列推进，这里只按列计算纯证据。
 */
export function evaluateAdvanceTargets(
  card: BoardCard,
  opts?: GateOpts
): {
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
      if (ADVANCE_GATE_COLUMNS.includes(col)) gates.push(evaluateGate(card, col, opts))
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
    /* #209 测试前置：至少一条验收要留下过「先 fail 后 pass」的运行记录。 */
    | 'fail-first'
    /* #84 功能点：还有没做完（todo）的条目。已废弃（dropped）的不算。 */
    | 'feature-open'
  label: string
  detail: string
  fix: string
}

/**
 * 结项条件对这些卡**不适用**（免检）：归类卡（按 `effectiveCardType`：显式 `category`
 * 即使没有工作项也免，显式 `item` 即使有工作项也不免）、`dropped` 卡、回收站卡。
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
 * 归类（归类）与回收站 / 已丢弃卡的豁免由调用方按 `closeoutGateExempt` 先判。
 * #209 追加一条：至少一条验收留下过「先 fail 后 pass」的运行记录（`failFirstVerdict`）。
 */
/**
 * 结项门**开始要求 cr 里程碑**的时刻（epoch ms）。
 *
 * 引入提交：`90d1374`「看板完成门补齐结项硬条件并共用判定 Deva-51」，提交时刻
 * 2026-12-15T23:03:06+08:00 —— 同一笔把 build / cr / verify 三条阶段里程碑加进结项门。
 *
 * **为什么以卡的 `createdAt` 为界，而不以结项时刻 / 提交时刻 / 「今天」为界**：
 * 这道门要问的是「这张卡从建出来那天起，流程里有没有 CR 这一环」。12-15 之前建的老卡，
 * 当时没有任何规则要求写 cr 里程碑，拿它去卡后来才立的门等于追溯立法；12-15 之后建的卡，
 * 建的时候规则就在，必须走。用卡自己的创建时间是唯一不随「谁在什么时候结项」漂移的判据。
 *
 * **只放宽 cr 这一条，且要求卡上留下原因**（见 `closeoutItemGaps` 的 cr 分支）：
 * 写成无条件豁免就等于把这条门废掉。
 *
 * **同一笔门里的 build / verify 不跟着放宽**：它们记的是「实现过、验收过」的既有事实，
 * 门立起来之前老卡就在记这件事（2026-12-17 只读统计：56 张未结项老卡里 35 张有 build、
 * 16 张有 verify 里程碑），缺了补的是真的发生过的实现与验收；而 CR 是随这道门才出现的环节
 * （同批老卡里 0 张有 cr）——没有事实可补，要求补就是在逼人填一条假里程碑。
 *
 * **#214 之后：CR 实体有了（`board_milestone.link.kind === 'cr'`），老卡仍按创建时间豁免。**
 * 这条时间分界没有取消——它管的是「建卡时规则在不在」，与「现在能不能写 CR 引用」无关：
 * 老卡当时没有规则要求走 CR，现在放开 `kind: 'cr'` 也不该反过来要求它们补一条。
 * 新卡的判定从「有没有 cr 里程碑」细化为「有 CR 引用，或在这条 cr 里程碑里写明为什么没走 CR」。
 */
export const CR_GATE_SINCE = Date.parse('2026-12-15T23:03:06+08:00')

/**
 * 卡上是否已经写明「本卡在 CR 流程建立前完成、未走独立 CR」。
 *
 * 只认**明确的否定式**（「未走 CR」「没走独立 CR」「无独立 CR」「CR 流程建立前」），
 * 不认「CR 完成」——那说的是走过 CR，意思正好相反。
 * 也**不认宽泛的「无 / 没有」前缀**（#217）：「无 CR 反馈」「没有 CR 意见」说的是没收到反馈，
 * 不是「为什么没走 CR」，拿它们放行等于给一句无关的话开门。
 *
 * 扫里程碑的 title / detail（verify、close 阶段最自然）与卡上评论正文。
 * **结项说明（`closeout` 四字段）不在此列**：它在结项那一刻才写，而这门在结项之前评估，
 * 要求一个当时还不存在的字段等于自相矛盾。
 *
 * **#214 起只给老卡用这条**：新卡的原因必须写在**那条 cr 里程碑**里（见下方 `crStageGap`），
 * 扫全卡评论会让「随便一条评论写句未走 CR」就把门放行。
 */
const CR_ABSENT_NOTE =
  /(未走|没走)\s*(独立\s*)?CR|(无|没有|没)\s*独立\s*CR|CR\s*[^。\n]{0,10}(之前|以前|前完成|前做完|尚未建立|未建立)/

export function crAbsenceNoted(card: BoardCard): boolean {
  const texts: string[] = []
  for (const m of card.milestones ?? []) {
    texts.push(String(m.title ?? ''))
    texts.push(String(m.detail ?? ''))
  }
  for (const c of card.comments ?? []) texts.push(String(c.body ?? ''))
  return texts.some((t) => CR_ABSENT_NOTE.test(t))
}

/** 这条 cr 里程碑自己有没有写明「为什么没走 CR」（只读它的 title / detail，不看评论）。 */
function crMilestoneNoted(m: BoardMilestone): boolean {
  return CR_ABSENT_NOTE.test(String(m.title ?? '')) || CR_ABSENT_NOTE.test(String(m.detail ?? ''))
}

/** 「新卡没补齐 CR」时给模型的补法（缺 cr 里程碑 / 有里程碑但既无引用又无原因，共用同一句）。 */
const CR_FIX =
  '用 `board_milestone` 补一条 cr 阶段里程碑：有 CR 编号或链接就带上 `link: { kind: \'cr\', ref: \'...\' }`；' +
  '没有独立 CR 就在 detail 写明原因'

/**
 * cr 阶段的结项缺口（#214）：老卡守原口径，新卡要求「CR 引用或写明原因」二者其一。
 *
 * 为什么不像 build / verify 那样只看「有没有这个 stage」：cr 这条门要的是「有没有走过 CR 这一环」，
 * 光有一条 stage 为 `cr` 的里程碑可以是「CR 反馈处理完了」这句空话——所以要看有没有 CR 引用（能点开的那个号），
 * 或者明说为什么没走。
 *
 * 为什么**只看那条 cr 里程碑**的 title / detail（不扫全卡评论、也不扫别的里程碑）：
 * 扫全卡时卡上任何一句「未走 CR」都会放行这条门（`crAbsenceNoted` 就是扫全卡），
 * 那等于让无关的评论替这条门作保。
 *
 * 为什么老卡不跟着要 CR 引用：老卡建卡时没有 CR 实体也没有这条规则（见 `CR_GATE_SINCE`），
 * 现有口径（缺 cr 阶段才要说明原因）原样保留，免得把已经能结的老卡重新卡住。
 */
function crStageGap(card: BoardCard, legacyBeforeCr: boolean): CloseoutItemGap | null {
  const crMilestones = (card.milestones ?? []).filter((m) => m.stage === 'cr')
  if (legacyBeforeCr) {
    if (crMilestones.length > 0) return null
    if (crAbsenceNoted(card)) return null
    return {
      key: 'milestone-cr',
      label: 'cr 阶段里程碑',
      detail: '缺少 cr 阶段的里程碑；本卡建于 CR 通关流程建立之前（2026-12-15 之前）',
      fix:
        '在 verify / close 阶段的里程碑或一条评论里写明「本卡在 CR 流程建立前完成，未走独立 CR」；' +
        '若其实走过 CR，直接补一条 cr 阶段里程碑'
    }
  }
  if (crMilestones.length === 0) {
    return { key: 'milestone-cr', label: 'cr 阶段里程碑', detail: '缺少 cr 阶段的里程碑', fix: CR_FIX }
  }
  if (crMilestones.some((m) => m.link?.kind === 'cr' || crMilestoneNoted(m))) return null
  return {
    key: 'milestone-cr',
    label: 'cr 阶段里程碑',
    detail: 'cr 阶段里程碑既没有 CR 引用，也没写明为什么没走 CR',
    fix: CR_FIX
  }
}

// ── 测试前置证据链（#209）─────────────────────────────────────────────────────

/**
 * 「先失败后通过」这道门**开始要求**的时刻（epoch ms）。
 *
 * 引入：#209（用户 2026-12-26 拍板「测试必须前置」）。取本门上线当日零点——这道门按「天」分档，
 * 逐秒精度只会让判据更脆（同 `CR_GATE_SINCE` 的分界思路）。
 *
 * **为什么以 `enteredColumnAt` 为界，而不是 `createdAt`**：这道门问的是「这张卡进到当前这一列之后，
 * 有没有按测试前置跑过一轮」。门上线前就停在列里的卡，当时没有任何规则要求先红，拿它去卡后来的门
 * 等于追溯立法；上线后才进列的卡（含老卡被推进）规则就在，必须走。
 *
 * **只放宽「先失败后通过」这一条**：老卡缺 `acceptance` 推进「实现中」照样被拦——那是 DoR 的本意，
 * 决策 `5582391b`（2026-12-20 已确认）明确否掉了老卡 acceptance 豁免。两条规则对象不同，别混。
 */
export const FAIL_FIRST_SINCE = Date.parse('2026-12-27T00:00:00+08:00')

/**
 * 「先失败后通过」的判定结果。
 *
 * 六种态：`ok`（有一条先红后绿）/ `exempt`（老卡，本门不适用）/ `no-verification`（一条验收都没有，
 * 由既有 `verification` 缺口报，本门不重复报）/ `no-fail`（都一次就过）/ `latest-fail`（先红过但最新又红）/
 * `latest-pending`（先红过但还没跑完）。后三种要**三种不同文案**：改的人要一眼看出该补哪一步。
 */
export type FailFirstState =
  | 'ok'
  | 'exempt'
  | 'no-verification'
  | 'no-fail'
  | 'latest-fail'
  | 'latest-pending'

export interface FailFirstVerdict {
  ok: boolean
  state: FailFirstState
  /** `ok` 时命中的那条用例；`latest-fail` / `latest-pending` 时是最新还没过的那条。 */
  title?: string
  /** 卡上有多少条验收（写进缺口文案，让人知道扫了多少条）。 */
  total: number
}

/**
 * 这张卡是不是「门上线前就进列」的老卡（#209 豁免）。
 * `enteredColumnAt` 缺失（老数据）时退回 `createdAt`——两者都缺才会算新卡。
 */
export function failFirstExempt(card: BoardCard): boolean {
  const at =
    typeof card.enteredColumnAt === 'number' && card.enteredColumnAt > 0 ? card.enteredColumnAt : card.createdAt
  return typeof at === 'number' && at < FAIL_FIRST_SINCE
}

/**
 * 逐条验收判定「先失败后通过」（**纯函数，判据直调**）。
 *
 * 语义（弱档，用户 2026-12-26 拍板）：**至少一条** `verification` 满足
 * 「历史上出现过 `result='fail'`、当前 `result='pass'`」即可，不要求每条 `acceptance` 都配。
 * 当前那次结果**不算**进「失败过」——看 `everFailed`（写入端置的黏性事实）或 `history` 里的旧 fail。
 *
 * 为什么两路都看：`history` 只留最近 `MAX_HISTORY` 条，一条用例 fail 一次后连过 21 轮，那条 fail
 * 就被滚出去了；`everFailed` 是写入端置的黏性标记，不会跟着截断丢（老数据没有这个字段，
 * 只能退回查 `history`，所以两路取或）。
 */
export function failFirstVerdict(card: BoardCard): FailFirstVerdict {
  const list = card.verifications ?? []
  const total = list.length
  if (total === 0) return { ok: false, state: 'no-verification', total }
  if (failFirstExempt(card)) return { ok: true, state: 'exempt', total }
  /* 只看「以前红过」：当前 result 是「最新一次」，若它就是 fail 则由下面的 latest-fail 接住。 */
  const everFailed = (v: BoardVerification): boolean =>
    v.everFailed === true || (v.history ?? []).some((h) => h.result === 'fail')
  const hit = list.find((v) => everFailed(v) && v.result === 'pass')
  if (hit) return { ok: true, state: 'ok', title: hit.title, total }
  const regressed = list.find((v) => everFailed(v) && v.result === 'fail')
  if (regressed) return { ok: false, state: 'latest-fail', title: regressed.title, total }
  const pending = list.find((v) => everFailed(v) && v.result === 'pending')
  if (pending) return { ok: false, state: 'latest-pending', title: pending.title, total }
  return { ok: false, state: 'no-fail', total }
}

/** 把「先失败后通过」的判定拼成结项缺口（缺口 + 补法成对，三种态三句话）。 */
function failFirstGap(v: FailFirstVerdict): CloseoutItemGap {
  if (v.state === 'latest-fail') {
    return {
      key: 'fail-first',
      label: '先失败后通过',
      detail: `用例「${v.title}」先失败过，但最新一次又是 fail（回归）`,
      fix: `把「${v.title}」重新跑到 pass：同一个 title 再调 board_verify 记 pass，旧的 fail 自动进 history`
    }
  }
  if (v.state === 'latest-pending') {
    return {
      key: 'fail-first',
      label: '先失败后通过',
      detail: `用例「${v.title}」先失败过，但最新一次还是 pending（没跑完）`,
      fix: `跑完「${v.title}」，同一个 title 再调 board_verify 记 pass（最新的那次是 pass 才算通过）`
    }
  }
  return {
    key: 'fail-first',
    label: '先失败后通过',
    detail: `现有 ${v.total} 条验收里没有任何一条留下过失败记录（都是一次就 pass）——没有先失败的运行记录`,
    fix:
      '按测试前置走一遍：先用 board_verify 记一条 fail（先写测试跑出一次红，或先把实现改坏、跑出一次红并记下输出），' +
      '实现后同一个 title 再记一条 pass（旧的 fail 自动进 history）；至少一条用例满足即可'
  }
}

export function closeoutItemGaps(card: BoardCard, opts?: GateOpts): CloseoutItemGap[] {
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
    ['milestone-cr', 'cr 阶段里程碑', '缺少 cr 阶段的里程碑', CR_FIX],
    ['milestone-verify', 'verify 阶段里程碑', '缺少 verify 阶段的里程碑', '用 board_milestone 补一条 verify 阶段里程碑']
  ]
  /*
   * cr 单独判（`crStageGap`）：它要的不只是「有这条 stage」，还要 CR 引用或写明原因；
   * 老卡按创建时间分档（见 `CR_GATE_SINCE`）。其余两个 stage 仍是「有没有」的简单判断。
   */
  /* `createdAt > 0`：#217 补齐边界——0 / 缺失是「没填」而不是「1970 年建的」，按新卡处理。 */
  const legacyBeforeCr =
    typeof card.createdAt === 'number' && card.createdAt > 0 && card.createdAt < CR_GATE_SINCE
  for (const [key, label, detail, fix] of stageGaps) {
    const stage = key.split('-')[1]
    if (stage === 'cr') {
      const gap = crStageGap(card, legacyBeforeCr)
      if (gap) gaps.push(gap)
      continue
    }
    if (stages.has(stage as never)) continue
    gaps.push({ key, label, detail, fix })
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

  /*
   * **测试前置的证据链**（#209）：至少一条验收留下过「先 fail 后 pass」的运行记录。
   *
   * 判定在 `failFirstVerdict`（纯函数，判据直调）；这里只决定「什么态才报缺口」：
   *  - 一条验收都没有（`no-verification`）时**不重复报**——上面 `verification` 那条已经说了「还没有验收」；
   *  - `exempt`（门上线前就进列的老卡）不报；
   *  - 其余三种态各报一句不同的话（无先红记录 / 最新回归 fail / 最新还 pending）。
   */
  if (requireFailFirst(opts)) {
    const failFirst = failFirstVerdict(card)
    if (!failFirst.ok && failFirst.state !== 'no-verification') gaps.push(failFirstGap(failFirst))
  }

  /*
   * **功能点还有没做完的**（#84，用户原话「功能点必须全部完成才能结项」）。
   *
   * 只数 `todo`：`done` 算完成，`dropped`（决定不做）也算了结——与工作项口径一致，
   * 不要求把「决定不做」的那条也勾成完成，那是让人造假。
   * 空功能点不在此拦：那种情况由缺口检测（`features-empty`）提示，结项不额外加门，
   * 免得老卡因为从来没有功能点而永远结不了项（老卡豁免由 `closeoutGateExempt` 之外的口径管）。
   */
  const openFeatures = (card.features ?? []).filter((f) => f.status === 'todo')
  if (openFeatures.length > 0) {
    gaps.push({
      key: 'feature-open',
      label: '功能点未完成',
      detail: `还有 ${openFeatures.length} 条功能点没完成：${openFeatures.map((f) => f.text).slice(0, 3).join('、')}${
        openFeatures.length > 3 ? ' 等' : ''
      }`,
      fix: '做完用 board_feature 标 done；决定不做的标 dropped（要写理由）'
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

// ── 工作项结算（结项准入的输入，纯函数）────────────────────────────────────────
/**
 * 这张卡是不是「草稿且还没被确认」的形态——换列、改工作状态都该拦。
 *
 * **归类放行**：它是容器、不占列（见 `board-protocol.ts` 的 `cardType` 注释），
 * 自带的 `column` / 进度由下面挂的工作项派生，动它不构成「把未确认的工作当成在办」。
 *
 * 放在 `shared/` 是为了让 `board-card.ts`（换列）与 `board-child.ts`（工作状态）
 * 共用同一份判断，两处各写一遍必然会有一处漂移。
 */
export function draftNotConfirmed(c: BoardCard, hasChildren: boolean): boolean {
  if (c.draft !== true) return false
  return effectiveCardType(c, hasChildren) !== 'category'
}

/**
 * 草稿卡被拦时的文案。换列与改工作状态共用同一句，别两边各写一套措辞。
 *
 * 必须给出下一步：只说「还是草稿」会让 AI 以为该放弃，实际要做的是请人先确认。
 */
export function draftNotConfirmedMessage(c: BoardCard): string {
  return `「${c.title}」还是草稿：草稿要先由人确认成立，之后才能推进（换列 / 改工作状态）。请让用户点这张卡上的「确认成立」（会话里也可以由确认卡确认），确认之后再动。`
}


/**
 * 工作项是否**已结算**：`done` / `dropped`。
 *
 * **搁置不算结算**：`shelvedAt` 只表达「这个先不做」，`childState` 一个字都不动（见 `board-child.ts` 文件头），
 * 所以一张搁置中的工作项，它原来的状态仍是「没做完」——放它过去等于让归类带着未做的工作结项。
 *
 * 放 shared 是因为结项准入（`closeoutGate`，也在这里）要用它；`board-child.ts` 转出同一份。
 */
export function isChildSettled(c: BoardCard): boolean {
  return c.childState === 'done' || c.childState === 'dropped'
}

/** 一张卡是否已结项（判据只看 `closedAt`；`closeout` 可能被手改坏）。 */
export function isClosedCard(c: Pick<BoardCard, 'closedAt'>): boolean {
  return typeof c.closedAt === 'number' && c.closedAt > 0
}

/** 一张卡是否在回收站里（软删）。判据只看 `discardedAt` 是否有值。 */
export function isDiscardedCard(c: Pick<BoardCard, 'discardedAt'>): boolean {
  return typeof c.discardedAt === 'number' && c.discardedAt > 0
}

/** 某归类名下**仍活着**的工作项（已结项 / 回收站的不算：它们已经不在这张板上了）。 */
export function liveChildren(parentId: string, cards: readonly BoardCard[]): BoardCard[] {
  return cards.filter((c) => c.parentId === parentId && !isClosedCard(c) && !isDiscardedCard(c))
}

/**
 * 未结算的工作项（结项硬拦的判据，决策 C/5）。
 *
 * `closeoutCard`（人拖结项）与 `runBoardProposeCloseout`（会话提议结项）**都**用它，
 * 两条路各查一次：一处少查就等于留了一个绕过口。
 */
export function unsettledChildren(parentId: string, cards: readonly BoardCard[]): BoardCard[] {
  return liveChildren(parentId, cards).filter((c) => !isChildSettled(c))
}

/**
 * 一张工作项是否「open（未结算且未搁置）」——**唯一判定**，`categoryStatus` 的 `open` 计数与
 * 发版完整性检查（`main/services/release-summary.ts`）共用这一处，别再各写一份 `childState` 判断。
 *
 * 与 `isChildSettled` 的差别只在搁置：搁置（`shelvedAt` 有值）不算结算、但不阻塞，故 open 要排除它。
 * 入参只取用到的两个字段，方便 `categoryStatus` 传 `Pick<BoardCard, 'childState' | 'shelvedAt'>`。
 */
export function isOpenChild(c: Pick<BoardCard, 'childState' | 'shelvedAt'>): boolean {
  return c.childState !== 'done' && c.childState !== 'dropped' && !c.shelvedAt
}

/**
 * 某归类名下「未结算且未搁置」的工作项（发版完整性 #150 的阻塞口径）。
 * 一律走 `liveChildren`（已排除已结项 / 回收站的工作项）再套 `isOpenChild`——**不在这里另写一份
 * `childState` / `shelvedAt` 判断**：`categoryStatus` 的 `open` 计数与这里必须是同一个谓词，
 * 否则左栏的「未完成 N 张」与变更面板的「未完成 N 张」会各说各话。
 * 注意：结项门用的是 `unsettledChildren`（含搁置——搁置的工作项没做完就不许结项），口径不同别混用。
 */
export function openChildren(parentId: string, cards: readonly BoardCard[]): BoardCard[] {
  return liveChildren(parentId, cards).filter(isOpenChild)
}

/**
 * 工作项的所属归类**已结项**时的拒绝文案（#150 父子互锁）；没归类 / 归类没结项返回 null。
 *
 * 判定与文案都在这里、主进程 `board-child.ts` 与 `dev-mock/bridge.ts` 共用这一处：两边各写一套
 * 措辞或各判一次 `closedAt`，迟早有一边说法漂移（同 `draftNotConfirmedMessage` 的做法）。
 * 谓词用 `isClosedCard`（判据只看 `closedAt`），与 `board-store` 的 `isClosed` 同源。
 */
export function closedParentMessage(
  child: Pick<BoardCard, 'parentId' | 'seq'>,
  parent: Pick<BoardCard, 'seq' | 'title' | 'closedAt'> | undefined
): string | null {
  if (!child.parentId || !parent || !isClosedCard(parent)) return null
  return `所属归类 #${parent.seq}「${parent.title}」已结项，不能再改这张工作项（${child.seq}）；要改先重开归类`
}

// ── 结项准入（决策 C/5 + 留痕完整性）──────────────────────────────────────────

/**
 * 结项准入校验：**人拖结项**（`board-card.ts` 的 `closeoutCard`）与**会话里提议结项**
 * （`tools.ts` 的 `runBoardProposeCloseout`）共用这一处判断。
 *
 * 两道门：
 *
 * 1. **工作项必须结算完**（决策 C/5）：还有 `pending` / `doing` 的工作项就不许结。
 *    归类是分类容器，工作项没做完就结项 = 把没干的工作一起埋了。
 * 2. **结项条件要齐**（#51 起与 `board_get` 缺口提示共用 `board-gates.ts` 的 `closeoutItemGaps`）：
 *    决策 ≥ 1、验收 ≥ 1、提交 ≥ 1、至少一条 `result === 'pass'` 的验收、且 `build` / `cr` / `verify`
 *    三个阶段里程碑各至少一条。缺哪样说哪样，不做「留痕不完整」这种笼统话。
 *
 * ## 四条豁免（**别过度**）
 *
 * - **归类豁免结项条件**：有工作项的卡是容器，它的账在工作项上。#1 这类归类自己没有提交，
 *   若照拦就永远结不了项。
 * - **`dropped` 卡豁免结项条件**：`dropped`（决定不做）的结项理由就是「不做」，本来就不产生提交，
 *   强制提交等于让「不做」这件事永远结不了项。
 * - **回收站卡豁免结项条件**：已丢弃的卡不参与结项条件检查（写入口会先拒掉它，这里只保持口径一致）。
 * - **单张卡不要求工作项**：没有工作项不是缺陷，是形态。
 *
 * 返回的是「能不能结」+ 一句人话原因，不写盘、不判列（列与结项态由调用方先判——
 * 一张已经结项的卡该说的是「已经结项过」，不是「缺结项条件」；归类卡的列豁免也在调用方）。
 */
export function closeoutGate(
  card: BoardCard,
  cards: readonly BoardCard[],
  /**
   * #58 测试门缺口（可选注入）。测试门要读盘 / 起进程（在 `main/services/board-checks.ts`），不是纯函数，
   * 所以不放在 shared；主进程传 `closeoutTestGap`，dev-mock 预览没有 git 与项目根，不传即跳过这一步。
   * 这是唯一的「主进程多一项、预览少一项」的差异，其余判定与拒绝文案两边逐字同源。
   */
  testGapOf?: (card: BoardCard) => CloseoutItemGap | null,
  /** 档位开关（#100）：`requireFailFirst: false`（`level=off`）时不查「先失败后通过」那条缺口。 */
  opts?: GateOpts
):
  | { ok: true }
  | { ok: false; message: string } {
  /*
   * 先判「是不是容器」：**按有效 cardType**（#57），不再只看工作项数。
   *
   * `cardType` 缺失（老数据）时才回退到「有没有工作项」推导——这是「旧数据兼容读取」那一条：
   * 老的归类没有 cardType，若硬按 item 判，它们的留痕豁免会消失、结项当场被拦（回归）。
   * 显式标了 cardType 的卡以 cardType 为准，不会再因「工作项被移走」而身份漂移。
   * 判法在 `shared/board-protocol.ts` 的 `effectiveCardType`，与 `board_get` / `board-target` 共用一份；
   * 豁免（归类 / dropped / 回收站）整段收进 `board-gates.ts` 的 `closeoutGateExempt`，
   * `board_get` 的缺口提示（`gapTail`）也调它——两处不再各判各的。
   */
  if (!closeoutGateExempt(card, cards)) {
    /*
     * 判定**不在这里写**：与 `board_get` 的缺口提示共用 `board-gates.ts` 的 `closeoutItemGaps`。
     * 两套口径必然漂移，而漂了就是「结项说齐了、列表说缺一样」。
     */
    const baseGaps = closeoutItemGaps(card, opts)
    /* #58 测试门：卡上配了 testCommand 时，测试没通过 / 没跑过 / 已过期也算一项结项缺口。 */
    const testGap = testGapOf ? testGapOf(card) : null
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
          `按缺口补完留痕后，再调 board_propose_closeout 推一次结项卡（用户点「确认入库」才真正结项）；不要叫用户去板子上手动点结项。`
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
        `还有 ${unfinished.length} 张工作项未完成（${seqs}${unfinished.length > 5 ? ' 等' : ''}），` +
        `先把它们做到 done 或标 dropped 再结项。`
    }
  }
  return { ok: true }
}
