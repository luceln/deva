/**
 * 会话内需求卡的**提议登记**（M1：只登记，不落板）。
 *
 * ## 这文件管什么
 *
 * AI 调某几个看板工具时，顺手把一条待确认提议记进 `StoredSession.reqproposals`（按 `toolUseId`）：
 * 出哪张卡 + 重建该卡要用的快照 + 用户的终态。**它自己不写 `board.json`**，只有 `getCard` 读。
 *
 * ## 三条硬边界（越过就是 M2）
 *
 * 1. **不新增看板写入路径**。`board_create` 建草稿是**工具本身的既有行为**（方案 §10 的裁定：
 *    那不算 M1 引入的副作用），本文件只额外记一条边车。别在这里调 `createCard` / `setColumn` /
 *    `addDecision`——那三类写入全部留到 M2 的 `chat:resolve-req`。
 * 2. **不进 `pendingAsk` / `pendingPlan` / `pendingAskMain`**。这几张卡是「可选确认」，不阻塞本轮继续跑；
 *    真要阻塞，AI 该用 `ask_user` / `exit_plan` 表达；要问主智能体一句话，用 `ask_main`（它走 `pendingAskMain`，
 *    会挂住那一轮等答复）。所以同会话可以并存多张。
 * 3. **不做确认写入**。`confirmed` caller、`chat:resolve-req`、`confirmCreateAndClaim` 全在 M2。
 *
 * ## 为什么判据是「工具调用事实」而不是 AI 的措辞
 *
 * 出哪张卡完全由「哪个工具被调、参数是什么」决定（方案 §7-N8）：`board_create` → C、
 * `board_propose_decision` → D、`board_move` 目标列是质量门 → F、回退 → E。不解析任何自然语言，
 * 所以不会出现「AI 说要建但没说走哪条路」这种漂移。
 */
import { BOARD_COLUMN_LABEL, BOARD_COLUMN_ORDER, type BoardColumn } from '../../shared/board-protocol'
import type { KnowledgeSourceRef, ReqProposalEntry, ReqProposalSeed } from '../../shared/chat-protocol'
import type { StoredSession } from './chat-store'
import { getCard } from './board'
import { evaluateAdvance, evaluateAdvanceTargets } from './board-gates'
import { gateOpts } from './quality-guard'

/**
 * 质量门：**目标列是这三处才要人确认**（方案 §7-N5 的口径）。
 * `cancel` 不在 `BOARD_COLUMN_ORDER` 链上，永远不算「推进」。
 */
const QUALITY_GATES: readonly BoardColumn[] = ['clarified', 'planned', 'building'] as const

/**
 * 记一条待确认提议（`pending`）。同 id 重复（工具重试）按最后一次覆盖，不追加。
 *
 * ## 回填：一次「重新分析」只留一个条目
 *
 * 用户点结项卡的「重新分析」后，边车条目会被打回 `pending` + 空四组 + `refresh` 指针（见 `req-resolve.ts`
 * 的 `reanalyzeCloseout`）。随后 AI 重跑、再调一次 `board_propose_closeout`——**那次调用有它自己的
 * `toolUseId`**。若照旧按自己的 id 落一条新条目，边车里就会有两条 `reqcloseout`：处置时写到另一张卡上，
 * 而原来那张永远停在「分析中」。
 *
 * 所以：有 `refresh` 指针时，把新种子**回填到指针指向的那条**（`seed` 换新、`status` 回 `pending`、
 * 清 `error`、删掉指针）。边车始终只有一个条目，`chat-display` 重建出来也只有一块。
 *
 * **只回填仍处「分析中」的目标**（`pending` 且无 `error`）：若用户在等结果时已经点了「确认入库」/「取消」，
 * 那条已是终态，覆盖它会让卡片凭空复活成待确认。此时新种子照常按自己的 id 落一条，不影响已完成的结项。
 */
export function registerReqProposal(s: StoredSession, toolUseId: string, seed: ReqProposalSeed): void {
  const props = (s.reqproposals ??= {}) as Record<string, ReqProposalEntry>
  /*
   * 只回填**同一种卡**、且带 `refresh` 指针的目标。
   *
   * 必须连 `seed.kind` 一起比：重算期间同会话里若又提议了别的卡（C 草稿 / D 决策 / F 推进），
   * 那条带 `refresh` 的**结项**条目会错误地把它吸进来——种子被换、指针被吃，结项卡永久停在
   * 「分析中」，且卡种错乱。`refresh` 只由「重新分析结项」写，本就只该指向 `reqcloseout`。
   */
  const ownerId = Object.keys(props).find(
    (id) => props[id]?.refresh && props[id]?.seed.kind === seed.kind
  )
  if (ownerId) {
    const owner = props[ownerId]
    /* 「分析中」= 我们自己打回的那个形态；别把已处置的终态打回去。 */
    if (owner && owner.status === 'pending' && !owner.error) {
      props[ownerId] = { status: 'pending', seed }
      return
    }
  }
  props[toolUseId] = { status: 'pending', seed }
}

/** `board_create` 成功后 → C 卡（草稿转正）。卡号 / 标题 / 当前列取**当时**那一份。
 *
 * `claim`（缺省 true）：确认时是否同时认领给本会话。`board_create` 走默认 true；
 * `board_propose_confirm_draft`（#239，对已存在草稿发起转正）传 false，只转正不认领。 */
export function seedForDraft(cardId: string, sessionTitle: string, claim = true): ReqProposalSeed | null {
  const c = getCard(cardId)
  if (!c) return null
  return {
    kind: 'reqdraft',
    cardId: c.id,
    seq: c.seq,
    title: c.title,
    columnLabel: BOARD_COLUMN_LABEL[c.column] ?? c.column,
    sessionTitle,
    ...(claim === false ? { claim: false } : {})
  }
}

/** `board_propose_decision` → D 卡（决策候选）。结论与 stage 从工具入参取，这里只补卡号 / 标题。 */
/** `board_propose_decision` → D 卡（决策候选）。卡号 / 标题从卡取；结论与 stage 由调用方传入（M2：进种子）。 */
export function seedForDecision(
  cardId: string,
  decision: {
    conclusion: string
    stage: 'semantic' | 'scope' | 'detail'
    reason: string
    decisionId?: string
    /** 这条候选打算取代的那条决策 id（`board_propose_decision` 的 `supersedesDecisionId`）。 */
    replacesDecisionId?: string
  }
): ReqProposalSeed | null {
  const c = getCard(cardId)
  if (!c) return null
  /*
   * 取代对象的**快照**：按 id 在同一张卡的 `decisions` 里查那条旧决策，抄下当时的结论与理由，
   * 连同**当时的状态**（界面要按它决定措辞：目标待确认时不能说「将取代一条已确认决策」）。
   * 为什么抄而不是留 id：见 `ReqDecisionReplaces` —— 种子存的是提议时刻的样子，
   * 旧条事后被改 / 被删都不该让这张历史卡变样。
   *
   * 查不到、或目标已经不在「待确认 / 已确认」→ **整个 `replaces` 键不出现**（不给半个壳）：
   * 界面按这个键在不在决定出不出三选项，给个空壳会画出「将取代『』」。
   * 走到这一步的隐患已经被 `addDecision` 的 `invalid-target` 在提议阶段拦住，这里只是
   * 读旧数据（导入的板 / 手改的 board.json）时的兜底——两边各兜自己那一侧。
   */
  const target = decision.replacesDecisionId
    ? c.decisions?.find((d) => d.id === decision.replacesDecisionId)
    : undefined
  /*
   * 目标必须还有「可被取代」的余地：只有待确认 / 已确认的决策能被取代。
   * 构造点显式收窄 `status`（协议里 `status` 必填），拿不到就整个键不出现。
   */
  const replaces =
    target && (target.status === 'proposed' || target.status === 'confirmed')
      ? { id: target.id, status: target.status, conclusion: target.conclusion, reason: target.reason }
      : undefined
  return {
    kind: 'reqdecision',
    cardId: c.id,
    seq: c.seq,
    title: c.title,
    cardTitle: c.title,
    /* 结论 / 理由 / stage 进种子：流式与重开共用这一份，见 `ReqProposalSeed` 的 `reqdecision` 说明。 */
    conclusion: decision.conclusion,
    reason: decision.reason,
    stage: decision.stage,
    /* 落板后那条决策的 id，供确认 / 驳回按 id 精确定位（旧边车没有则不写）。 */
    ...(decision.decisionId ? { decisionId: decision.decisionId } : {}),
    /* 打算取代的那条（快照）；没这个意图、或目标已不可被取代时不带这个键。 */
    ...(replaces ? { replaces } : {})
  }
}

/**
 * `board_propose_closeout` → G 卡（结项提议）。卡号 / 标题 / 当前列从卡取；四组候选由调用方传入。
 *
 * `column` 定格成提议时刻的列（恒为 `building`，因为结项只允许在实现中）。这是**重开对话重建卡片**
 * 的唯一来源；确认写入时若卡已被拖离 building，就按 stale 拒（见 `req-resolve.ts` 的 `resolveCloseout`）。
 */
export function seedForCloseout(
  cardId: string,
  groups: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
): ReqProposalSeed | null {
  const c = getCard(cardId)
  if (!c) return null
  return {
    kind: 'reqcloseout',
    cardId: c.id,
    seq: c.seq,
    title: c.title,
    column: 'building',
    groups
  }
}

/**
 * `knowledge_write` → H 卡（知识入库确认，#106）。
 *
 * 与看板那几张不同：知识库不是板上的卡，种子直接带**全部入库内容**（标题 / 正文 / 标签 / 来源），
 * 流式铸卡与重开重建都读这一份（同 `reqdecision` 的结论进种子）。`knowledge_write` 只做预检
 * 并调这里，**不写盘**——真正写 `items.json` 在 `req-resolve.ts` 的 `resolveKnowledge`。
 *
 * 可选键缺省就不出现：`dupOf`（提议时判重命中）、`baseVersion` + `itemId`（更新已有条目时的
 * 目标与乐观锁版本）、`supersedes`（取代旧条目）。
 */
export function seedForKnowledge(input: {
  title: string
  body: string
  tags: string[]
  source: KnowledgeSourceRef
  dupOf?: { id: string; title: string }
  baseVersion?: number
  itemId?: string
  supersedes?: string
}): ReqProposalSeed {
  return {
    kind: 'reqknowledge',
    title: input.title,
    body: input.body,
    tags: input.tags,
    source: input.source,
    ...(input.dupOf ? { dupOf: input.dupOf } : {}),
    ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
    ...(input.itemId ? { itemId: input.itemId } : {}),
    ...(input.supersedes ? { supersedes: input.supersedes } : {})
  }
}

/**
 * `knowledge_brief` 档 2 → I 卡（联网调研确认，#106）。#144 起档 2 默认自动联网，本种子只留给
 * 保留的确认场景（设置关闭 / 付费 / 登录 / 内部数据外发 / 超预算深度调研）。
 * 不触网、不写盘；用户点「同意联网」后由回灌机制把结果写回那条 `tool_result`，AI 下一轮带
 * `networkApproved: true` 再调一次 `knowledge_brief`。
 */
export function seedForResearch(input: {
  query: string
  found: string
  gaps: string[]
  queries: string[]
  maxRounds: number
}): ReqProposalSeed {
  return {
    kind: 'reqresearch',
    query: input.query,
    found: input.found,
    gaps: input.gaps,
    queries: input.queries,
    maxRounds: input.maxRounds
  }
}

/**
 * `board_propose_create` → B 卡（建卡确认）。**M2 新增**。
 *
 * 与另外三种不同：板上**没有这张卡**，所以卡号 / 标题推不出来，种子只存「确认时才需要、
 * 但那时可能已经变了」的那几项：
 *
 *  - `projectId`：入参 `project` 可能是名字、也可能省略（按挂载目录推导），真正落卡用的是
 *    解析后的 id。**必须在这一刻定格**——用户确认时挂载目录可能已经变了，再解析一次就会
 *    落到另一个项目，于是「用户看到的卡」与「落下的卡」不是同一件事；
 *  - `sessionTitle`：写进 `claims.name` 的那行，同理要定格（会话可能在此期间改名）；
 *  - `dup`：提议时判重的结果。确认时**不重新判重**：判重是「提议时刻的事实」，再算一次会让
 *    同一张卡前后提示不一致，而且用户正是看过那句提示才点的按钮；
 *  - `description`：AI 提议时给的卡描述（#216）。`board_propose_create` 的 schema 早就承诺了能写描述，
 *    但以前 handler 没读、种子也没带，模型传了就静默丢。现在**传了就进种子**（空白 / 没传不带键），
 *    确认建卡时写进新卡的 `description`。
 */
export function seedForCreate(input: {
  projectId: string
  sessionTitle: string
  dup?: { seq: number; title: string; draft: boolean; closed: boolean }
  description?: string
}): ReqProposalSeed {
  return {
    kind: 'reqcard',
    projectId: input.projectId,
    sessionTitle: input.sessionTitle,
    ...(input.dup ? { dup: input.dup } : {}),
    ...(typeof input.description === 'string' && input.description.trim()
      ? { description: input.description }
      : {})
  }
}

/**
 * `board_move` 该出哪张卡（或不出）。
 *
 * - 向前推进且**经过区间内任一列的质量门开着** → `reqadvance`（F 卡，要人确认）；
 * - 向前推进但经过区间所有质量门都关着 → 不出卡（调用方直接经 `advanceCard` 落盘）；
 * - 往回 → `reqmove`（E 卡，纯通知，**不进边车**）；
 * - 同列、或列值不在链上 → 不出卡。
 *
 * #51 起改为扫**整个经过区间**（`from` 之后到 `to` 含）：只关目标列的开关不再等于「免确认」，
 * 前面任何一列开着都要人确认。证据是否齐全不在这里判（`board-gates.ts` 管），这里只看开关。
 *
 * 列序一律取 `BOARD_COLUMN_ORDER`（协议里唯一的列序来源）。在这里另写一份数组，
 * 迟早会出现「回执说退回、卡片说推进」那种自相矛盾。
 *
 * `from` 必须是**调用前**的位置：`runBoardMove` 要在真正换列之前调这个函数，否则拿到新列、判不出方向。
 *
 * `gates` 是质量门开关（`BoardSettings.qualityGates`）。**为什么由调用方传入而不是这里读配置**：
 * 这是纯函数、被工具层与判据共同调用；让它自己读盘会让「同一个输入两次调用结果可能不同」
 * （配置被改、或判据用临时 DEVA_HOME），也让单测无法稳定。读配置是调用方的事。
 */
export function classifyMove(
  from: BoardColumn,
  to: BoardColumn,
  reason: string,
  gates: { clarified: boolean; planned: boolean; building: boolean }
): ReqProposalSeed | { kind: 'reqmove' } | null {
  if (from === to) return null
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(from)
  const toIdx = BOARD_COLUMN_ORDER.indexOf(to)
  if (fromIdx < 0 || toIdx < 0) return null
  if (toIdx > fromIdx) {
    /*
     * 扫整个经过区间：从 `from` 的下一列到 `to`（含）任何一列质量门开着就要 F 卡。
     * 全关 → 返回 null，让「门全关」与「同列 / 非法列」走同一条「不出卡」出口，
     * 调用方据此直接 `advanceCard` 落盘。
     */
    const crossed = BOARD_COLUMN_ORDER.slice(fromIdx + 1, toIdx + 1)
    const needsConfirm = crossed.some((col) => gateEnabled(col, gates))
    if (!needsConfirm) return null
    return {
      kind: 'reqadvance',
      cardId: '',
      // 走到这里 `from` / `to` 都在四列链上，显式收窄（`indexOf` 不会让 TS 收窄类型）。
      from: from as 'clarify' | 'clarified' | 'planned' | 'building',
      to: to as 'clarified' | 'planned' | 'building',
      basis: reason
    }
  }
  if (toIdx < fromIdx) return { kind: 'reqmove' }
  return null
}

/** 某列的质量门是否开启。只在 `QUALITY_GATES` 三列上调用。 */
function gateEnabled(
  col: BoardColumn,
  gates: { clarified: boolean; planned: boolean; building: boolean }
): boolean {
  return QUALITY_GATES.includes(col) && gates[col as 'clarified' | 'planned' | 'building']
}

/** F 卡要展示的卡号与标题（`classifyMove` 只判方向、不查盘，这里补上），并附上 #51 的逐门证据与合法目标。 */
export function fillAdvanceSeed(seed: ReqProposalSeed, cardId: string): ReqProposalSeed {
  if (seed.kind !== 'reqadvance') return seed
  const c = getCard(cardId)
  /*
   * 卡读不到（竞态 / 已删）：卡号等信息照旧不改，但两个键仍以空数组占位。
   * `gates` / `targets` 是**产出方恒带的键**，不是「有才写」的可选键：读方（渲染层铸卡、
   * 重开重建）不再判 `'gates' in seed`，少一个键就会落回「只有文字」的缺省分支——
   * 正是用户报的「卡先出文字、过一会控件才长出来」那类中间态。
   */
  if (!c) return { ...seed, gates: [], targets: [] }
  const check = evaluateAdvance(c, seed.to, gateOpts())
  const { targets } = evaluateAdvanceTargets(c, gateOpts())
  return {
    ...seed,
    cardId: c.id,
    seq: c.seq,
    title: c.title,
    /* `check` 与 `targets` 都来自 `shared/board-gates.ts` 的同一套判定，不另算一份。 */
    gates: check.gates,
    targets
  }
}

/** 记录一条终态（M1 里只有「用户在本地点了按钮」时才用到；真正的写入在 M2）。 */
export function setReqProposalStatus(
  s: StoredSession,
  toolUseId: string,
  status: ReqProposalEntry['status']
): void {
  const e = s.reqproposals?.[toolUseId]
  if (!e) return
  ;(s.reqproposals as Record<string, ReqProposalEntry>)[toolUseId] = { ...e, status }
}

/** C 卡上「关联到本会话」那一行：取会话标题，空则回落 id。 */
export function sessionTitleOf(s: StoredSession): string {
  const t = (s.title ?? '').trim()
  return t || s.id
}