/**
 * 后台子智能体：登记、取消，结束后的通知排队，以及会话空闲时为通知起一轮让模型汇总。
 */
import type {
  ChatModelConfig
} from '../../shared/chat-protocol'
import { getSession, save as saveProject } from './chat-store'
import { isEn } from '../locale'
import {
  NOTIFY_MARKER
} from './compaction'
import { repairDanglingToolUses } from './chat-history'
import { backgroundSubagents, shuttingDown, pendingUndo, genId, historyLocked } from './chat-state'
import { commitHandoffs } from './chat-task-handoff'
import { commitMemberReports } from './chat-members'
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
  /**
   * 用户只是在界面上点了做什么（看板动作通知）：**专为它起的那一轮**只要回一句「收到」就该收尾。
   *
   * 这个标记只在 `noticeTurnContent`（专为通知起轮）里生效；会话忙时随工具结果注入**正在进行的**那一轮
   * 走 `takeNotices` → `noticeText(queue)`，不带收尾提示——那一轮有实际的活要干。
   */
  ackTurnEnd?: boolean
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
 * 用户停止一个后台子智能体（电脑端 Task 卡停止键与手机 `plus_chat_act` 的 `stop-subagent` 共用这一处）：
 * 它照常收尾，结论随下一轮交给模型，但不为此自动起一轮。找不到 / 不属于这个会话 → false。
 */
export function stopBackgroundSubagent(sessionId: string, toolUseId: string): boolean {
  const b = backgroundSubagents.get(toolUseId)
  if (!b || b.sessionId !== sessionId) return false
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
  if (!queue) return
  const left = keep ? queue.filter((n) => keep.has(n.toolUseId)) : []
  if (left.length) pendingNotices.set(sessionId, left)
  else pendingNotices.delete(sessionId)
}

/** 取走某会话全部待投递的通知，拼成交给模型的一段文本（没有则 null）。 */
export function takeNotices(sessionId: string): string | null {
  const queue = pendingNotices.get(sessionId)
  if (!queue?.length) return null
  pendingNotices.delete(sessionId)
  return noticeText(queue)
}

/**
 * 通知正文：各条 body 依次拼接 +（可选）收尾提示 + 通用尾注。
 *
 * `ackEnd` **只在专为通知起的那一轮**传 true（见 `noticeTurnContent`）：那一轮的上下文只有这条通知，
 * 让模型回一句「收到」就收尾是对的。会话忙时通知随工具结果注入**正在进行的**那一轮，走
 * `takeNotices` → `noticeText(queue)`，默认**不带**——那一轮有实际的活要干，读到「结束本轮」就会把任务停下
 * （实测：用户在跑着的会话里点看板，主任务当场收尾）。
 *
 * 收尾提示排在通用尾注**之前**，与它原本长在看板 body 末尾时的顺序一致；尾注
 * 「请据此继续推进原来的任务」是上游原文，位置与措辞都不动。
 */
function noticeText(queue: PendingNotice[], ackEnd = false): string {
  const ack =
    ackEnd && queue.some((n) => n.ackTurnEnd)
      ? '\n\n请用一句话确认收到后结束本轮，等待用户下一步指示。'
      : ''
  const tail = queue.every((n) => n.shown)
    ? '\n\n（以上是系统自动发送的通知，不是用户发来的消息。这些内容用户已经直接看到，不必转述；需要据此安排下一步时再用。）'
    : '\n\n（以上是系统自动发送的后台任务通知，不是用户发来的消息。请据此继续推进原来的任务；结论里对用户要紧的部分，记得转述给用户（标明已直接显示给用户的除外）。）'
  return queue.map((n) => n.body).join('\n\n') + ack + tail
}

/**
 * 「专为通知起的那一轮」的消息正文（不含 `NOTIFY_MARKER`）：通知行 + 回传块 + 正文 + 收尾提示。
 *
 * 两个起轮路径（看板评论那一路、纯通知那一路）**共用它**，收尾提示因此只有一个拼装点，
 * 不会出现「改了一条路径、忘了另一条」。`takeNotices`（随工具结果注入进行中的轮 / 随用户下一条消息）
 * **不**用它，也就永远拿不到收尾提示。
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
    noticeText(queue, true)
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
