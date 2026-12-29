/**
 * 后台子智能体：登记、取消，结束后的通知排队，以及会话空闲时为通知起一轮让模型汇总。
 */
import type {
  ChatModelConfig,
  MemberReport
} from '../../shared/chat-protocol'
import { getSession, save as saveProject } from './chat-store'
import { isEn } from '../locale'
import {
  NOTIFY_MARKER
} from './compaction'
import { repairDanglingToolUses } from './chat-history'
import { backgroundSubagents, shuttingDown, pendingUndo, genId, historyLocked } from './chat-state'
import { commitHandoffs } from './chat-task-handoff'
import { commitMemberReports, landReportNotices } from './chat-members'
import { parseReportBlock } from './members'
import { flushBoardComments } from './board-comments-queue'
import { emitTurnStart, runTurn } from './chat-turns'

/** 已有结论（未被用户停止）、还在等同组其余几个的后台子智能体组：最后一个哪怕是被停止的也照样唤醒。 */
export const bgGroupsWaiting = new Set<string>()

/**
 * 待交给主智能体的后台任务通知（键 = sessionId，按到达先后）。投递时机，先到先得：
 *  · 该会话正有一轮在跑 → 下一步请求前随工具结果一并带上；
 *  · 会话空闲且 wake → 立即自动起一轮（消息以 NOTIFY_MARKER 开头）；
 *  · 都不满足（用户停止的 / 起不了轮）→ 随用户下一条消息带上。
 */
export interface PendingNotice {
  /** 对应的 Task 卡 id：所在轮次被删时据此撤回。 */
  toolUseId: string
  /** 展示用一句话标题（自动起轮时作通知行的文案）。 */
  headline: string
  /** 交给模型的通知正文。 */
  body: string
  /** 会话空闲时是否为它自动起一轮。 */
  wake: boolean
  /** 派发时的模型：自动起轮时本对话模型解析不了就用它。 */
  model: ChatModelConfig
  /** 内容已直接显示给用户（成员交差、用户直接跟成员说的话）：主智能体不必转述。 */
  shown?: boolean
  /** 派发它的那一轮是手机端发起的：为它自动起的一轮同样按手机端算（全是这种通知时）。 */
  remote?: boolean
  /** 后台子智能体的结局：一次唤醒带着好几个时，通知行合写成一句「3 个后台子智能体已完成」（见 notifyHeadline）。 */
  subagent?: 'done' | 'failed' | 'stopped'
  /**
   * 成员交差要拍板时带上结构化回传块（W4，见 chat-members.ts deliverPlan）：自动起轮时原样接在轮起点消息正文的
   * 通知行之后，界面据此画回传卡（members.ts parseReportBlock 解析）。**不参与**「唤不唤醒」的判断——那是 wake
   * 的事（AC9 分流原样不动）。
   */
  reportBlock?: string
}

export const pendingNotices = new Map<string, PendingNotice[]>()

/**
 * 忙碌回合里被 `takeNotices` 摘出来的「带回传块的通知」（成员交差要拍板、群管理 `group_merge request` 出的合并确认）。
 *
 * 这类通知**不能**随 `takeNotices` 折成纯文本交出去：`noticeText` 只拼各条 body，`reportBlock` 会被丢掉——界面画不出
 * 回传卡，`report_merge_verdict` / `resolveReport` 按正文里的块也找不到这条交差。所以先按会话摘到这里，等本步工具
 * 结果已落进历史（`tool_use` → `tool_result` 配对闭合）之后，由 `commitReportNotices` 用与「专为通知起一轮」同一份
 * `noticeTurnContent` 落成正式消息。**不参与唤醒判断**，也不单独起轮（模型就在同一轮里，下一步即可读到）。
 */
const heldReportNotices = new Map<string, PendingNotice[]>()

/**
 * 用户停止一个后台子智能体（电脑端 Task 卡停止键与手机 `plus_chat_act` 的 `stop-subagent` 共用这一处）：
 * 它照常收尾，结论随下一轮交给模型，但不为此自动起一轮。找不到 / 不属于这个会话 → false。
 *
 * 已经叫停过（`stoppedByUser` 已为 true）→ 也回 false：连点两次停止不该重复计数
 * （`chat:stop-member` 的 `tasks.stopped` 是「本次成功叫停的数量」，已叫停的再算一次就虚高了）。
 */
export function stopBackgroundSubagent(sessionId: string, toolUseId: string): boolean {
  const b = backgroundSubagents.get(toolUseId)
  if (!b || b.sessionId !== sessionId) return false
  if (b.stoppedByUser) return false
  b.stoppedByUser = true
  b.controller.abort()
  return true
}

/**
 * 中止某会话的后台子智能体（keep 中的调用 id 除外），一律按 silent 处理。用于删会话 / 清空 / 按轮删除 /
 * 回滚：派发它的调用已不在上下文里，它的结论也就无处可交。连同已排队、尚未投递的通知一并撤回。
 */
export function cancelBackground(sessionId: string, keep?: Set<string>): void {
  for (const [id, b] of backgroundSubagents)
    if (b.sessionId === sessionId && !keep?.has(id)) {
      b.silent = true
      b.controller.abort()
    }
  const queue = pendingNotices.get(sessionId)
  if (queue) {
    const left = keep ? queue.filter((n) => keep.has(n.toolUseId)) : []
    if (left.length) pendingNotices.set(sessionId, left)
    else pendingNotices.delete(sessionId)
  }
  // 已摘出的带块通知同样撤回：派发它的调用已不在上下文里，落出来也对不上任何交差。
  heldReportNotices.delete(sessionId)
}

/**
 * 取走某会话待投递的通知，拼成交给模型的一段文本（没有普通通知则 null）。
 *
 * **带回传块的通知不在这里折成文本**：`noticeText` 只拼 body，`reportBlock` 会被丢掉（界面画不出回传卡、
 * `report_merge_verdict` / `resolveReport` 也找不到它）。这类通知摘到 `heldReportNotices`，由 `commitReportNotices`
 * 在本步工具结果落进历史之后落成正式消息（见 `agent-loop.ts` 每步末尾）。
 */
export function takeNotices(sessionId: string): string | null {
  const queue = pendingNotices.get(sessionId)
  if (!queue?.length) return null
  pendingNotices.delete(sessionId)
  const held = queue.filter((n) => n.reportBlock)
  if (held.length) {
    const cur = heldReportNotices.get(sessionId)
    if (cur) cur.push(...held)
    else heldReportNotices.set(sessionId, held.slice())
  }
  const plain = queue.filter((n) => !n.reportBlock)
  return plain.length ? noticeText(plain) : null
}

/**
 * 把 `takeNotices` 摘出来的「带回传块的通知」落成正式消息（`NOTIFY_MARKER` 开头，正文与「专为通知起一轮」共用同一份
 * `noticeTurnContent`，回传块原样带上），要拍板的块由 `landReportNotices` 在 `reports` 边车占位。
 *
 * 调用点必须是历史里 `tool_use` → `tool_result` 已配对闭合之后（agent-loop 每步工具结果 push 完、回合收尾、用户新消息
 * 落盘之前）——提前落会把一条 user 消息插在 `tool_use` 与 `tool_result` 之间、打断配对。
 *
 * 幂等：先摘出队列再落，反复调用不会写出第二份；不唤醒、不单独起轮（模型就在这一轮里，下一步即可读到）。
 */
export function commitReportNotices(sessionId: string): void {
  const held = heldReportNotices.get(sessionId)
  if (!held?.length) return
  heldReportNotices.delete(sessionId)
  const blocks: MemberReport[] = []
  for (const n of held) {
    const r = n.reportBlock ? parseReportBlock(n.reportBlock) : null
    if (r) blocks.push(r)
  }
  landReportNotices(sessionId, [{ content: `${NOTIFY_MARKER}${noticeTurnContent(held)}`, blocks }])
}

/**
 * 通知正文：各条 body 依次拼接 + 通用尾注。
 *
 * **不拼任何收尾 / 停止指令**（用户 2026-12-25 拍板去掉「请用一句话确认收到后结束本轮」：#198）。
 * 原因：同一条正文有两条投递路径——专为它起一轮（`noticeTurnContent`）与会话忙时随工具结果注入
 * **正在进行的**那一轮（`takeNotices`）。后者那一轮有实际的活要干，读到「结束本轮」就会把主任务当场停下；
 * 而前者也不该由我们替模型判断「这条通知值不值得继续干活」。回一句还是接着处理，交给模型自己看通知内容决定。
 *
 * 两条路径因此**正文一致**，差异只在 `noticeTurnContent` 多出的通知行与回传块（见该函数）。
 */
function noticeText(queue: PendingNotice[]): string {
  const tail = queue.every((n) => n.shown)
    ? '\n\n（以上是系统自动发送的通知，不是用户发来的消息。这些内容用户已经直接看到，不必转述；需要据此安排下一步时再用。）'
    : '\n\n（以上是系统自动发送的后台任务通知，不是用户发来的消息。请据此继续推进原来的任务；结论里对用户要紧的部分，记得转述给用户（标明已直接显示给用户的除外）。）'
  return queue.map((n) => n.body).join('\n\n') + tail
}

/**
 * 「专为通知起的那一轮」的消息正文（不含 `NOTIFY_MARKER`）：通知行 + 回传块 + 正文。
 *
 * 两个起轮路径（看板评论那一路、纯通知那一路）**共用它**，所以「起轮那条消息长什么样」只有一个拼装点，
 * 不会出现「改了一条路径、忘了另一条」。它与 `takeNotices`（随工具结果注入进行中的轮 / 随用户下一条消息）
 * 的差别只有前面的通知行与回传块——**正文与尾注完全一致**，都不带收尾指令（见 `noticeText`）。
 */
export function noticeTurnContent(queue: PendingNotice[]): string {
  return (
    `${notifyHeadline(queue)}\n` +
    // 成员交差要拍板的：把回传块原样接在通知行之后（不参与唤醒判断，只给界面用）。
    queue
      .filter((n) => n.reportBlock)
      .map((n) => n.reportBlock)
      .join('\n') +
    (queue.some((n) => n.reportBlock) ? '\n' : '') +
    noticeText(queue)
  )
}

/**
 * 自动起轮时通知行的文案：各条标题用「；」连起来。全是后台子智能体（同组一起交回）时合写成一句，
 * 免得一行里排三个「后台子智能体「…」已完成」；各自的结局在它们的 Task 卡上。
 */
function notifyHeadline(queue: PendingNotice[]): string {
  if (queue.length > 1 && queue.every((n) => n.subagent)) {
    const n = queue.length
    const allDone = queue.every((x) => x.subagent === 'done')
    if (isEn()) return `${n} background subagents ${allDone ? 'finished' : 'ended'}`
    return `${n} 个后台子智能体${allDone ? '已完成' : '已结束'}`
  }
  return queue.map((n) => n.headline).join('；')
}

/** 后台子智能体 Task 卡的状态落边车（background + summaries），重开对话时据此还原。 */
export function setBackgroundState(
  sessionId: string,
  toolUseId: string,
  state: 'running' | 'ok' | 'error',
  summary: string
): void {
  const s = getSession(sessionId)
  if (!s) return
  s.background = { ...s.background, [toolUseId]: state }
  s.summaries = { ...s.summaries, [toolUseId]: summary }
  saveProject(sessionId)
}

export function enqueueNotice(sessionId: string, n: PendingNotice): void {
  const queue = pendingNotices.get(sessionId)
  if (queue) queue.push(n)
  else pendingNotices.set(sessionId, [n])
  wakeForNotices(sessionId)
}

/**
 * 会话空闲且队列里有要唤醒的通知 → 自动起一轮（对标 Claude Code 的 task-notification）：全部排队的通知
 * 合成一条 NOTIFY_MARKER 开头的 user 消息（展示为一行系统通知），主智能体据此接着干。会话忙时什么都不做：
 * 回合会在下一步带上通知、结束时再调本函数；手动压缩 / 回滚结束时同样会再调一次。
 */
export function wakeForNotices(sessionId: string): void {
  if (shuttingDown) return
  commitMemberReports(sessionId)
  // 绑定任务交来的结果：需要处理的在此起一轮（起了就不再看下面的通知队列，它们随那一轮带上）。
  commitHandoffs(sessionId)
  /*
   * **看板评论 + 通知合并成一轮**（用户 2026-11-29 拍板）。
   *
   * 改之前是「`flushBoardComments` 自己起一轮」+「`pendingNotices` 再起一轮」= 同一会话
   * 一次指派起 **2 轮**（实测 `__runs = ["sess-A","sess-A"]`），模型要读两遍同一张卡。
   *
   * 现在：把「取出通知并拼正文」做成回调交给 `flushBoardComments`，**由它起唯一那一轮**。
   * 渲染层那边仍是一条 `NOTIFY_MARKER` 用户消息（通知行在前、评论摘要接在后面）。
   *
   * 通知队列的删除在回调里做——那里已经是「确定要起轮」的位置；放在回调外会在
   * 「队列空 / 忙 / 无模型」这些早退分支里把通知吞掉却没起轮（另一种丢触发）。
   */
  const flushed = flushBoardComments(sessionId, () => {
    const q = pendingNotices.get(sessionId)
    if (!q?.some((n) => n.wake)) return null
    pendingNotices.delete(sessionId)
    return noticeTurnContent(q)
  })
  /*
   * 评论那一路已经起了轮（它把通知也带上了）→ 这里不能再起第二轮。
   * 没起轮的情况（队列空 / 忙 / 无模型）继续走下面的通知路径，行为与改之前一致。
   */
  if (flushed) return

  const queue = pendingNotices.get(sessionId)
  if (!queue?.some((n) => n.wake)) return
  if (historyLocked(sessionId)) return
  pendingNotices.delete(sessionId)
  const session = getSession(sessionId)
  if (!session) return
  repairDanglingToolUses(session)
  session.messages.push({
    role: 'user',
    content: `${NOTIFY_MARKER}${noticeTurnContent(queue)}`
  })
  // 新消息落进历史后，撤销上次回滚会把它一并抹掉——撤销快照就此失效（同 chat:send）。
  pendingUndo.delete(sessionId)
  session.updatedAt = Date.now()
  saveProject(sessionId)
  const turnId = genId('turn')
  emitTurnStart(turnId, sessionId, session.messages)
  // 模型以本对话存的为准（runTurn 内解析）；解析不了才用派发时那一轮的模型。
  // 唤醒它的全是手机端发起的那几轮派出的任务：这一轮也按手机端算（同手机端插入的消息，见 flushInserts）。
  const remote = queue.filter((n) => n.wake).every((n) => n.remote)
  void runTurn(sessionId, turnId, queue[queue.length - 1].model, null, remote ? 'remote' : 'desktop')
}
