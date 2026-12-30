/**
 * 看板动作 → 会话通知（#24）：**用户在看板上自己做的事，会话侧要知道**。
 *
 * ## 问题
 *
 * 用户在界面上确认推进、确认入库（决策）、确认草稿、自己拖卡换列……会话侧收不到任何信号，
 * AI 下一轮仍按旧状态说话。而「结项」那条路本来就有通知（`board-closeout-memory.ts` 的
 * `deliverToSession` → `enqueueNotice(wake:true)`），说明机制存在、只是没覆盖全。
 *
 * ## 语义照成员通知那套（用户 2026-12 拍板）
 *
 * | 成员通知 | 这里 |
 * | --- | --- |
 * | 结论一律先入 `pendingMemberReports`，**永不丢** | 一律 `enqueueNotice` 入 `pendingNotices` |
 * | `report_to_me:false`（即 wake 为 never）→ 只进记录、不唤醒 | `wake:false` → 随用户下一次输入由 `takeNotices` 带入 |
 * | `report_to_me:true`（即 wake 为 group / now）→ 空闲时唤醒一轮 | `wake:true` → 空闲即起一轮 |
 * | 同组多个 `group` **等全部完成才唤醒一次**（`now` 不等组） | 一次操作产生的多条 / 连点几下 → **窗口内合并成一条** |
 *
 * ## 合并怎么做的
 *
 * 按会话攒一个批次，**首个动作起一个 1.2 秒的窗口**，窗口到期把这一批合成**一条**通知投出去
 * （`enqueueNotice` 一次）。于是：
 *
 *  - 一次拖卡同时改了列与 `enteredColumnAt`（两个 handler）→ 一条通知；
 *  - 用户连点三张卡的确认 → 一条「你做了这几件事」。
 *
 * **`wake` 取并集**（`items.some(w => w.wake)`）：这批里只要有一条需要 AI 动，合并后那条就唤醒。
 * 这是 `r_8946d1e0` 那个坑的反面——同组里多个 `true` 互相压制、或「最后一条是 false 就把整批吞掉」，
 * 都会让「用户点了确认，AI 永远不知道」重新出现。
 *
 * ## 文案
 *
 * 只陈述**用户实际做了什么**（`m_6bce97f4`）：不写「用户认可 / 希望 / 按用户意见」。
 *
 * 正文里**不写任何收尾 / 停止指令**：同一条正文有两条投递路径（专为它起一轮 / 会话忙时注入正在进行的轮），
 * 写进去会让后者那一轮把主任务停掉。这一条现在是全链路成立——`background-tasks.ts` 的两条路径都不再拼
 * 收尾指令（#198 去掉了原先只给「专为通知起的一轮」加的那句「请用一句话确认收到后结束本轮」）。
 * 模型自己看通知内容决定回一句还是接着处理，不由我们替它判断。
 *
 * ## 为什么放 IPC 层与 `req-resolve` 层，不放领域写函数
 *
 * 同 `board-ipc.ts` 结项那段：`setColumn` / `confirmDraft` 是纯领域写操作，不该知道「会话 / 通知」；
 * 而且它们也被 AI 工具面调用，AI 自己的动作不需要给自己发通知。人触发的入口只有两处：
 * 渲染层 IPC（`board-ipc.ts`，身份恒 `BOARD_HUMAN_CALLER`）与会话内需求卡的确认（`req-resolve.ts`）。
 */
import type { BoardCard, BoardColumn, BoardDecision } from '../../shared/board-protocol'
import { BOARD_COLUMN_LABEL } from '../../shared/board-protocol'
import type { ChatModelConfig, ReqProposalSeed } from '../../shared/chat-protocol'
import { enqueueNotice } from './background-tasks'
import { getSession } from './chat-store'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'

/** 合并窗口：连点几下攒在一条里，但也不能让 AI 等太久。 */
const WINDOW_MS = 1200

interface BatchItem {
  /** 一句「用户做了什么」（已拼好卡号标题）。 */
  text: string
  /** 这条动作是否需要 AI 接着处理。 */
  wake: boolean
}

interface Batch {
  items: BatchItem[]
  timer: ReturnType<typeof setTimeout>
}

const batches = new Map<string, Batch>()
let batchSeq = 0

const colLabel = (col: BoardColumn | string): string =>
  (BOARD_COLUMN_LABEL as Record<string, string>)[col] ?? String(col)

/** 拼文案只需要卡号与标题（种子里的卡可能已被删，别强求整张卡）。 */
type CardRef = Pick<BoardCard, 'seq' | 'title'>

/** `#3「标题」`。 */
export function cardRef(card: CardRef): string {
  return `#${card.seq}「${card.title}」`
}

/**
 * 记一条看板动作通知（**入批次，不立即投**）。
 *
 * 返回是否真的记下了：没有 `sessionId` 或那个会话已经不在了 → `false`（这条卡没人管，没必要通知）。
 */
export function queueBoardNotice(
  sessionId: string | null | undefined,
  action: BatchItem
): boolean {
  if (!sessionId || !getSession(sessionId)) return false
  const old = batches.get(sessionId)
  if (old) {
    old.items.push(action)
    return true
  }
  const timer = setTimeout(() => flushBoardNotices(sessionId), WINDOW_MS)
  /* 定时器不钉住进程：应用退出时丢掉这一批，代价只是少一条「用户点了什么」的通知。 */
  ;(timer as { unref?: () => void }).unref?.()
  batches.set(sessionId, { items: [action], timer })
  return true
}

/**
 * 把批次合成一条通知投出去（窗口到期时自动调；判据与「应用要退出」时手动调）。
 *
 * 合并规则见文件头：**一条通知、`wake` 取并集、正文一条一行、不丢信息**。
 */
export function flushBoardNotices(sessionId?: string): number {
  let sent = 0
  for (const [sid, batch] of [...batches]) {
    if (sessionId && sid !== sessionId) continue
    clearTimeout(batch.timer)
    batches.delete(sid)
    if (batch.items.length === 0) continue
    const wake = batch.items.some((w) => w.wake)
    const head =
      batch.items.length === 1 ? '看板动作' : `看板动作（${batch.items.length} 件）`
    /*
     * 正文**只放「用户做了什么」**，不放任何收尾 / 停止指令。
     *
     * 这条 body 有两条投递路径：专为通知起一轮（`noticeTurnContent`）、以及会话忙时随工具结果注入
     * **正在进行的**那一轮（`takeNotices` → `noticeText`）。后者是同一个字符串，写在这里就等于让
     * 「正在干活的那一轮」收到「结束本轮」——实测会把主任务当场停掉。而两条路径拼装出来的正文与尾注
     * 现在完全一致，也都**不带**收尾指令（#198），所以这里不放，两条路径就都不会有。
     */
    const body =
      '【看板动作】用户刚刚在界面上做了这些事：\n' +
      batch.items.map((w) => `· ${w.text}`).join('\n')
    enqueueNotice(sid, {
      toolUseId: `board-actions-${Date.now()}-${++batchSeq}`,
      headline: head,
      body,
      wake,
      model: modelOf(sid)
    })
    sent++
  }
  return sent
}

/**
 * 自动起轮用的模型：**该会话自己记的 → 全局默认 → 空**（同 `board-claim.ts` 的口径）。
 *
 * 取不到也照样入队（`board-claim.ts` 的注释说明了理由：不能因为环境缺配置就静默吞掉一条通知，
 * 用户看到的是「我点了，AI 没反应」，而原因无从查起）。
 */
function modelOf(sessionId: string): ChatModelConfig {
  const m = resolveModelRefOrNull(getSession(sessionId)?.model) ?? resolveDefaultModel()
  return m ?? { adapter: 'openai', providerId: '', baseURL: '', model: '' }
}

// ── 文案（只陈述用户做了什么；一处构造，别在调用点各拼一段）──────────────────

/** 换列（拖 / 下拉），含带退回依据的那条通道。 */
export function textMove(card: CardRef, from: BoardColumn, to: BoardColumn): string {
  return `用户在看板上把 ${cardRef(card)} 从「${colLabel(from)}」移到「${colLabel(to)}」`
}

/** 只知道落点、不知道起点时（撤销推进还原列）：只报「移到了哪」。 */
export function textMoveTo(card: CardRef, to: BoardColumn): string {
  return `用户在看板上把 ${cardRef(card)} 移到了「${colLabel(to)}」`
}

/**
 * 草稿转正（IPC 的人工确认，与需求卡 C 的确认是两条路，文案分开）。
 *
 * **「正式卡」不能单独出现**：这条正文直接进 AI 的上下文，在模型眼里就是行为指令。只说
 * 「它已经是一张正式卡」，模型很容易读成「可以开工了」；而用户点确认表达的是**这张需求成立**。
 * 推进由用户另外控制（推到「实现中」、或直接说「做」）。所以括注里明说确认 ≠ 开始执行。
 */
export function textConfirmDraft(card: BoardCard): string {
  return `用户确认了草稿卡 ${cardRef(card)}，它已经是一张正式卡（确认只表示这张需求成立，不代表现在开始执行）`
}

/** 需求卡种类的中文名（`discuss` 中间态文案用；键是 `ReqProposalSeed['kind']`）。 */
const REQ_KIND_LABEL: Record<string, string> = {
  reqcard: '建卡',
  reqdraft: '草稿转正',
  reqdecision: '决策',
  reqadvance: '推进',
  reqcloseout: '结项',
  reqknowledge: '知识入库',
  reqresearch: '调研'
}

/**
 * 种子里的卡号 / 标题：能拼 `#seq「title」` 就拼（C/D/F/G），拼不出退回 cardId，都没有就给「这张卡」。
 * 直接复用 `cardRef`，不另造一套 `#N「标题」` 的拼法。
 */
function seedCardRef(seed: ReqProposalSeed): string {
  const seq = 'seq' in seed ? seed.seq : undefined
  const title = 'title' in seed ? seed.title : undefined
  if (typeof seq === 'number' && typeof title === 'string' && title) return cardRef({ seq, title })
  const cardId = 'cardId' in seed ? seed.cardId : ''
  return cardId ? `卡 ${cardId}` : '这张卡'
}

/** 结项四组的紧凑摘要（总条数 + 首条样例），给 discuss 通知定位「在讨论哪一次结项」。 */
function closeoutBrief(groups: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }): string {
  const all = [...groups.stable1, ...groups.stable2, ...groups.improve1, ...groups.improve2].filter(Boolean)
  if (!all.length) return '四组为空'
  return `四组共 ${all.length} 条，如「${brief(all[0], 40)}」`
}

/**
 * 被讨论提案的**身份 + 关键内容**（全部从真实种子取，不另存事实副本）。
 *
 * 同一会话可能挂着多张同类卡、同一张卡上可能有多条决策候选（D 卡），只说「这张卡」AI 无从判断
 * 讨论的是哪一个。所以按卡种把能定位的字段都带上：
 *  · 有卡号 / 标题的（C/D/F/G）带 `#seq「title」`；D 再加结论（区分同卡多条候选）；
 *  · B 没落卡、卡号标题推不出：用工具入参的**标题** + 种子里的**描述**定位；
 *  · F 带起止列（推进目标），G 带四组摘要（结项内容），H 带条目标题，I 带调研主题。
 */
function discussSubject(seed: ReqProposalSeed, bTitle?: string): string {
  switch (seed.kind) {
    case 'reqcard': {
      const title = typeof bTitle === 'string' && bTitle.trim() ? bTitle.trim() : ''
      const head = title ? `建卡提案「${title}」` : '一条建卡提案'
      const desc = typeof seed.description === 'string' ? brief(seed.description, 60) : ''
      return desc ? `${head}（描述：${desc}）` : head
    }
    case 'reqdraft':
      return `草稿卡 ${seedCardRef(seed)}（当前列「${seed.columnLabel}」）`
    case 'reqdecision':
      return `卡 ${seedCardRef(seed)} 上的决策候选「${brief(seed.conclusion, 60) || '（未写结论）'}」（${STAGE_LABEL[seed.stage] ?? seed.stage}）`
    case 'reqadvance':
      return `卡 ${seedCardRef(seed)} 的列推进（「${colLabel(seed.from)}」→「${colLabel(seed.to)}」）`
    case 'reqcloseout':
      return `卡 ${seedCardRef(seed)} 的结项提议（${closeoutBrief(seed.groups)}）`
    case 'reqknowledge':
      return `知识入库条目「${seed.title}」`
    case 'reqresearch':
      return `联网调研「${seed.query}」`
    default:
      return ''
  }
}

/**
 * 用户对某张需求卡点「讨论」（#240，覆盖所有卡种）：卡片不结案，只是想先问清楚。
 *
 * 通知里必须带上**这张卡到底在讨论什么**（`discussSubject` 从真实种子取）——不能只写
 * 「用户对这张卡有疑问」，否则同类卡多张 / 同卡多条决策时 AI 无法定位在讨论哪一条。
 * 文案只陈述用户的动作与输入（`m_6bce97f4`）：不写「用户希望 / 想让你改」，`note` 原样带上，
 * 仍是「用户说的话」而不是我们的判断。
 *
 * B 卡的标题不在种子里（种子只定格项目 / 会话名 / 判重 / 描述），由调用方从工具入参取 `bTitle` 补上。
 */
export function textDiscuss(seed: ReqProposalSeed, note?: string, bTitle?: string): string {
  const subject = discussSubject(seed, bTitle)
  const base = subject
    ? `用户对${subject}有疑问，想先问清楚`
    : `用户对这张${REQ_KIND_LABEL[seed.kind] ?? seed.kind}卡有疑问，想先问清楚`
  const n = typeof note === 'string' ? note.trim() : ''
  return n ? `${base}。用户补充说明：${n}` : base
}

/** 决策：人自己改状态（界面留痕面），或从会话里的 D 卡确认 / 驳回。 */
export function textDecision(card: CardRef, accepted: boolean, conclusion: string): string {
  const what = accepted ? '确认' : '驳回'
  const brief = conclusion.trim().length > 40 ? `${conclusion.trim().slice(0, 40)}…` : conclusion.trim()
  return brief
    ? `用户${what}了 ${cardRef(card)} 上的决策「${brief}」`
    : `用户${what}了 ${cardRef(card)} 上的一条决策`
}

/** 确认推进（F 卡）。 */
export function textAdvance(card: CardRef, from: BoardColumn, to: BoardColumn): string {
  return `用户确认把 ${cardRef(card)} 从「${colLabel(from)}」推进到「${colLabel(to)}」`
}

/** 「确认推进」卡上用户改选了更早的列（回退）：同样是真变化，但方向朝回走。 */
export function textAdvanceBack(card: CardRef, from: BoardColumn, to: BoardColumn): string {
  return `用户确认把 ${cardRef(card)} 从「${colLabel(from)}」退回到「${colLabel(to)}」`
}

/** 「先不动」：卡片零变化，但用户确实点了一下，AI 需要知道申请还悬着。 */
export function textAdvanceHold(card: CardRef, column: BoardColumn): string {
  return `用户点了「先不动」，${cardRef(card)} 仍停在「${colLabel(column)}」`
}

/** 撤回某个会话对这张卡的认领。 */
export function textUnclaim(card: CardRef, sessionName: string): string {
  return `用户把 ${cardRef(card)} 从「${sessionName}」的责任里撤掉了`
}

/** 改卡的详情字段（优先级 / 标签 / 描述），只列真被传上来的那几个。 */
export function textCardFields(card: CardRef, fields: string[]): string {
  const list = fields.length ? fields.join(' / ') : '详情'
  return `用户改了 ${cardRef(card)} 的${list}`
}

/** 标记 / 取消标记一条评论已解决。 */
export function textCommentResolved(card: CardRef, resolved: boolean): string {
  return resolved
    ? `用户把 ${cardRef(card)} 上的一条评论标记为已解决`
    : `用户把 ${cardRef(card)} 上的一条评论取消标记了已解决`
}

/** 切换一条评论「待处理 / 记录」（blocking：待处理才挡澄清门）。 */
export function textCommentBlocking(card: CardRef, blocking: boolean): string {
  return blocking
    ? `用户把 ${cardRef(card)} 上的一条评论标为待处理（会挡澄清门）`
    : `用户把 ${cardRef(card)} 上的一条评论改为记录型（不挡澄清门）`
}

/* ── 下面这批：#24 复核时漏掉的「人工写入口」（#24 补漏）──────────────────────
 *
 * 判断标准与前一批相同：**用户在看板上自己写下的东西，会话下一轮读卡时会看到**，
 * 所以都要通知；差别只在文案说清「写了 / 删了 / 改了什么」。
 *
 * 评论与提交评论只带正文**摘要**（`brief`），全文留给 AI 下次 `board_get` 去读——
 * 把几百字塞进通知既撑上下文，也可能过期。
 */

/** 正文摘要：压掉换行与多余空白，超过 `max` 字就截断加省略号。 */
function brief(text: string | undefined, max = 32): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 界面上显示 8 位；通知里同样只给 8 位，够 AI 用它去 `board_get` / `board_link_commit` 对上。 */
function shortSha(sha: string | undefined): string {
  const s = String(sha ?? '').trim()
  return s.length > 8 ? s.slice(0, 8) : s || '（未知提交）'
}

/** 决策层级的中文名（与 `BoardDecisionBlock.tsx` 的三档短标签一致：语义 / 范围 / 细节）。 */
const STAGE_LABEL: Record<BoardDecision['stage'], string> = {
  semantic: '语义',
  scope: '范围',
  detail: '细节'
}

/** 人在卡上写了一条评论（只带摘要，全文让 AI 自己读卡）。 */
export function textCommentAdded(card: CardRef, body: string): string {
  const b = brief(body)
  return b
    ? `用户在看板上给 ${cardRef(card)} 写了一条评论：${b}`
    : `用户在看板上给 ${cardRef(card)} 写了一条评论`
}

/** 人删掉了一条评论（可能正是 AI 自己写的那条，AI 该知道）。 */
export function textCommentRemoved(card: CardRef): string {
  return `用户删掉了 ${cardRef(card)} 上的一条评论`
}

/** 人给某条提交回了一条评论。 */
export function textCommitComment(card: CardRef, sha: string, body: string): string {
  const b = brief(body)
  return b
    ? `用户在看板上给 ${cardRef(card)} 的提交 ${shortSha(sha)} 回了一条评论：${b}`
    : `用户在看板上给 ${cardRef(card)} 的提交 ${shortSha(sha)} 回了一条评论`
}

/** 人新增了一条决策。 */
export function textDecisionAdded(card: CardRef, conclusion: string): string {
  const b = brief(conclusion, 40)
  return b
    ? `用户给 ${cardRef(card)} 加了一条决策「${b}」`
    : `用户给 ${cardRef(card)} 加了一条决策`
}

/** 人删掉了一条决策（AI 的结论可能就此消失，必须通知）。 */
export function textDecisionRemoved(card: CardRef): string {
  return `用户删掉了 ${cardRef(card)} 上的一条决策`
}

/** 人改了一条决策的层级（语义 / 范围 / 细节）。 */
export function textDecisionStage(card: CardRef, stage: BoardDecision['stage']): string {
  return `用户把 ${cardRef(card)} 上一条决策的层级改成了「${STAGE_LABEL[stage] ?? stage}」`
}

/** 人补 / 改了一条被驳回决策的「驳回理由」。 */
export function textDecisionRejectReason(card: CardRef, conclusion: string): string {
  const b = brief(conclusion, 40)
  return b
    ? `用户给 ${cardRef(card)} 上「${b}」的驳回补了理由`
    : `用户给 ${cardRef(card)} 上一条被驳回的决策补了理由`
}

/** 人手动挂了一条提交关联。 */
export function textCommitAdded(card: CardRef, sha: string): string {
  return `用户手动把提交 ${shortSha(sha)} 挂到了 ${cardRef(card)}`
}

/** 人记了一条验收结果。 */
export function textVerificationAdded(card: CardRef, title: string): string {
  const b = brief(title, 40)
  return b ? `用户给 ${cardRef(card)} 记了一条验收「${b}」` : `用户给 ${cardRef(card)} 记了一条验收`
}

/** 人记了一条里程碑。 */
export function textMilestoneAdded(card: CardRef, title: string): string {
  const b = brief(title, 40)
  return b ? `用户给 ${cardRef(card)} 记了一条里程碑「${b}」` : `用户给 ${cardRef(card)} 记了一条里程碑`
}

/** 人删掉了一条提交关联（典型场景：修 amend 留下的死链）。 */
export function textCommitRemoved(card: CardRef, sha: string): string {
  return `用户删掉了 ${cardRef(card)} 上指向 ${shortSha(sha)} 的提交关联`
}

/** 人把卡移进回收站。 */
export function textDiscarded(card: CardRef): string {
  return `用户把 ${cardRef(card)} 移进了回收站`
}

/** 人从回收站恢复了一张卡。 */
export function textRestored(card: CardRef): string {
  return `用户把 ${cardRef(card)} 从回收站恢复到了看板`
}

/** 人重新打开了已结项的卡（它会回到看板、重新可写）。 */
export function textReopened(card: CardRef): string {
  return `用户重新打开了 ${cardRef(card)}`
}

/* ── 工作项状态 / 归属（#36 接后端补的两条人工写入口）────────────────────────── */

/** 工作项四态的中文名，与界面（`fork.ts` 的 kidPending / kidDoing / kidDone / kidDropped）同一组词。 */
const CHILD_STATE_LABEL: Record<string, string> = {
  pending: '未开始',
  doing: '进行中',
  done: '已完成',
  dropped: '已废弃'
}

/** 人在归类详情页改了工作项状态。 */
export function textChildState(card: CardRef, state: string): string {
  return `用户把工作项 ${cardRef(card)} 的状态改成了「${CHILD_STATE_LABEL[state] ?? state}」`
}

/** 人搁置 / 解冻了一张工作项（`childState` 一个字都不动，所以文案里明说状态保持不变）。 */
export function textChildShelved(card: CardRef, shelved: boolean): string {
  return shelved
    ? `用户把工作项 ${cardRef(card)} 搁置了（状态保持不变）`
    : `用户把工作项 ${cardRef(card)} 解冻了`
}

/** 人把一张卡挂到某个归类下，或从归类里摘出来（`parent` 为 `null` = 移出）。 */
export function textAssignChild(card: CardRef, parent: CardRef | null): string {
  return parent
    ? `用户把 ${cardRef(card)} 挂到了归类 ${cardRef(parent)} 下`
    : `用户把 ${cardRef(card)} 从归类里移出来了`
}