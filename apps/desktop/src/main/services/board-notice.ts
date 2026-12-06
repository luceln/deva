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
 * | `report_to_me:false` → 只进记录、不唤醒 | `wake:false` → 随用户下一次输入由 `takeNotices` 带入 |
 * | `report_to_me:true` → 空闲时唤醒一轮 | `wake:true` → 空闲即起一轮 |
 * | 同组多个 `true` **等全部完成才唤醒一次** | 一次操作产生的多条 / 连点几下 → **窗口内合并成一条** |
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
 * 需要 AI 动时也只写「确认收到后结束本轮，等待用户下一步指示」这种原版写法。
 *
 * ## 为什么放 IPC 层与 `req-resolve` 层，不放领域写函数
 *
 * 同 `board-ipc.ts` 结项那段：`setColumn` / `confirmDraft` 是纯领域写操作，不该知道「会话 / 通知」；
 * 而且它们也被 AI 工具面调用，AI 自己的动作不需要给自己发通知。人触发的入口只有两处：
 * 渲染层 IPC（`board-ipc.ts`，身份恒 `BOARD_HUMAN_CALLER`）与会话内需求卡的确认（`req-resolve.ts`）。
 */
import type { BoardCard, BoardColumn } from '../../shared/board-protocol'
import { BOARD_COLUMN_LABEL } from '../../shared/board-protocol'
import type { ChatModelConfig } from '../../shared/chat-protocol'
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
    const body =
      '【看板动作】用户刚刚在界面上做了这些事：\n' +
      batch.items.map((w) => `· ${w.text}`).join('\n') +
      (wake ? '\n\n请用一句话确认收到后结束本轮，等待用户下一步指示。' : '')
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

/** 草稿转正（IPC 的人工确认，与需求卡 C 的确认是两条路，文案分开）。 */
export function textConfirmDraft(card: BoardCard): string {
  return `用户确认了草稿卡 ${cardRef(card)}，它已经是一张正式卡`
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