/**
 * 项目成员协作：建成员、派任务、续聊、停止、查状态，成员向主角色汇报与 @提及，
 * 以及主对话里的成员进度胶囊。
 */
import type {
  ChatModelConfig,
  MemberModelSwitchResult
} from '../../shared/chat-protocol'
import type { BoardTargetSnapshot } from '../../shared/board-protocol'
import { TEAM_NAME_BAD_CHARS } from '../../shared/team-name'
import { randomUUID } from 'node:crypto'
import { assertBoardTarget } from './board-target'
import { addComment } from './board-comment'
import { publishSessionsChanged } from './chat-bus'
import { mkdirSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { type ContentPart, type StopReason } from '../providers/types'
import { memberAddedRecord, type MemberListingItem } from './listing'
import {
  MAX_MEMBERS,
  MEMBER_NAME_MAX,
  MEMBER_NOTICE_TAG,
  MEMBER_TASK_MARKER,
  NO_FOLDER,
  activeMembers,
  buildReportBlock,
  buildTaskMessage,
  findMember,
  lastDirectUserText,
  lastReplyText,
  parseReplySteps,
  parseReplyChecks,
  parseReplyLinks,
  parseReportBlock,
  readMainPage,
  readMainRound,
  recentMainContext,
  resolveMemberFolder,
  rootLabel,
  type MemberProgressGroup,
  type MemberRef,
  type MemberRunStatus,
  type MemberWake,
  type OpenTask
} from './members'

/**
 * 唤醒档位三态定义在 `members.ts`（`OpenTask` 也带它，而那边不能反向 import 本文件），这里转导出，
 * 让消费方既可以从 members 也可以从 chat-members 取。
 */
export type { MemberWake } from './members'
import type { MemberReport } from '../../shared/chat-protocol'
import { type MemberDiff, diffPaths, formatDiffForModel, readMemberDiff } from './member-diff'
import { headOf } from './handoff'
import { NEW_MEMBER_TOKENS } from '../../shared/mention'
import { withoutQuotes } from '../../shared/quote'
import { DEFAULT_PERSONA_ID, getPersona, listPersonas, resolvePersonaId } from './personas'
import { roleHome } from './role-home'
import { checkWorkspaceFree } from './worktree/occupancy'
import { worktreeMergeGate, buildMergeNotice } from './worktree/pending'
import { getRecord, type WorktreeRecord } from './worktree/store'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import { notifyReplyDone } from './reply-notify'
import { ensureSession, getSession, save as saveProject, saveOutcome, type StoredSession } from './chat-store'
import { isEn } from '../locale'
import { getMemberModelAutonomy } from './member-model-autonomy'
import { memberWakeReportOn } from './member-wake-report'
import { isUsableRef } from './model-availability'
import {
  browserHasHandoff
} from './browser'
import {
  NOTIFY_MARKER
} from './compaction'
import { seededShape } from '../../shared/avatar-shape'
import { repairDanglingToolUses } from './chat-history'
import {
  pendingAsk,
  pendingPlan,
  pendingMount,
  pendingDispatch,
  pendingAskMain,
  busySessions,
  busySince,
  shuttingDown,
  pendingUndo,
  genId,
  personaName,
  getWindow,
  emit,
  historyLocked,
  compacting
} from './chat-state'
import { pendingNotices, enqueueNotice } from './background-tasks'
import { ownedTasks, findOwnedTask, taskItem, taskStatusBlock, askTask, stopTask } from './chat-task-handoff'
import { askMain, requestMount } from './agent-loop'
import { emitTurnStart, insertMessage, runTurn, abortTurn } from './chat-turns'

/** 成员工具的执行结果（见 AgentLoopArgs.memberTool）。 */
export interface MemberToolResult {
  content: string
  summary: string
  isError: boolean
  /** 结果本身已告知了名单变化（create_member）：记为已告知，免得紧接着再附一遍名单。 */
  listing?: ReturnType<typeof memberAddedRecord>
}

// ── 项目成员（见 members.ts） ──────────────────────────────────────────────

/**
 * 一次派任务（member_send）：toolUseId 供按轮删除时撤回通知，model（当时主轮的模型）供主智能体空闲时自动起轮。
 * wake = 派任务时要求的唤醒档位（三态，见 members.ts 的 MemberWake）；**缺省（派单时没传）** 由 effectiveWake
 * 按会话定档：普通会话 `'now'`、群会话 `'group'`。group = 派出它的主轮 id：同一轮派出、
 * `'group'` 的几项等最后一个交差才唤醒一次，`'now'` 的例外——一交差就唤醒、不等同组（见 planConclusion）。
 * task = 任务标题（交差标题用）。
 * delivered = 任务消息已到成员手里：空闲时派来的起轮即到；插进来的要等某一步送达，还在插入队列里的不算本轮交差。
 */
export interface MemberDispatch {
  toolUseId: string
  model: ChatModelConfig
  wake?: MemberWake
  group: string
  task: string
  delivered: boolean
  /**
   * 这一项会不会动代码 / 产出交付物（#154）。群管理派单时经 `member_send` 的 `code_change` 传，随 `OpenTask`
   * 落盘（重启后仍在）。它是群聊「发言档」豁免的唯一凭据：`wake: never` 且 `codeChange !== true` 才是发言
   * （直连群），否则按交差档回流群管理（见 `effectiveWake`）。非群会话不读它。
   */
  codeChange?: boolean
}

/**
 * 成员会话 id → 还没交差的派发，按派出先后。成员正忙时插进来的追加在后面，各自交差一次：成员用 reply_task 先交回
 * 某一项，其余的由本轮最终回复一并交回（见 replyTask / reportMemberTurn）。
 */
export const memberDispatches = new Map<string, MemberDispatch[]>()

/** 全部成员还没交差的派发（查汇总组还有谁在做）。 */
function allDispatches(): MemberDispatch[] {
  return [...memberDispatches.values()].flat()
}

/** 派出 / 交差改动某成员的派发表（空了就删键）。 */
function setDispatches(sid: string, list: MemberDispatch[]): void {
  if (list.length) memberDispatches.set(sid, list)
  else memberDispatches.delete(sid)
}

/** 名单上还没交差的任务（兼容旧版只记一项的 openTask）。 */
function openTasksOf(ref: MemberRef): OpenTask[] {
  return ref.openTasks ?? (ref.openTask ? [ref.openTask] : [])
}

/** 改写名单上还没交差的任务（顺带去掉旧版字段）；调用方负责落盘。 */
export function setOpenTasks(ref: MemberRef, list: OpenTask[]): void {
  ref.openTask = undefined
  ref.openTasks = list.length ? list : undefined
}

/**
 * 一项名单任务的唤醒档位。`OpenTask` 跟着主对话落盘（`MemberRef.openTasks`），**旧会话里的记录只有布尔
 * `reportToMe`、没有 `wake`**，所以读一律经这里归一：`reportToMe: true` 等价于 `'group'`（三态之前就是「等汇
 * 总」），否则 `'never'`。新写入只写 `wake`（见 sendToMember）。
 */
function openTaskWake(o: OpenTask): MemberWake {
  if (o.wake === 'now' || o.wake === 'group' || o.wake === 'never') return o.wake
  return o.reportToMe === true ? 'group' : 'never'
}

/**
 * member_send 入参里的唤醒档位：优先认 `wake`（三态）；没传或传了非法值时回落到旧的 `report_to_me`
 * （`true` = `'group'`、`false` = `'never'`），老调用方与老提示词照旧能用。
 *
 * 两样都没传返回 `undefined`——那是「派单时没传」，不是 `'never'`：缺省档由 `effectiveWake` 按会话定
 * （#224：普通会话 `'now'`、群会话 `'group'`）。压成 `'never'` 的话缺省档就永远走不到 `'now'`。
 */
function parseWake(a: Record<string, unknown>): MemberWake | undefined {
  const w = a.wake
  if (w === 'now' || w === 'group' || w === 'never') return w
  if (a.report_to_me === true) return 'group'
  if (a.report_to_me === false) return 'never'
  return undefined
}

/**
 * member_send 入参里的「这一项会不会动代码 / 产出交付物」（#154 群聊两档的凭据）。
 *
 * **只认字面 `true`**：不传、传字符串一律当 `false`（= 不动代码）。这个缺省不是随意的——群聊里
 * `wake: never` 且不标 `codeChange` 就是**发言档**（团队直接开口，不回流群管理），所以「标记没传」
 * 偏向「不当作已涉代码」，涉代码的派单必须由群管理显式标出来（工具描述里写明了）。
 */
function parseCodeChange(a: Record<string, unknown>): boolean {
  return a.code_change === true
}

/**
 * 交差时**真正生效**的唤醒档位（#201「成员交差回流主智能体」+ #154 群聊两档）。
 *
 * 判定收敛到这一处，三处必须同源（只改一处会出现「提示说交给主智能体了却不唤醒」）：
 * `planConclusion`（分流）、`recordConclusion`（主对话里的进度提示）、`sendToMember`（派任务回执文案）。
 *
 * ## 缺省档（#224）：派单时没传 wake（`d.wake === undefined`）
 *
 * 普通会话 → `'now'`（这一项一交差就唤醒主智能体，逐项处理）；群会话 → `'group'`（仍是攒批，群管理汇总后回群）。
 * 显式传了的（`'now'` / `'group'` / `'never'`）不走这一支，下面几条只管显式档位。
 *
 * 开关只管「交差」这一档：派发时 `wake` 是 `'never'`（没要求唤醒）的，本对话开了「成员交差回流」就视作
 * `'group'`——同一轮派出的几项都交差后再唤醒主智能体一次；没开就还是 `'never'`（成员以自己的身份直接回复
 * 用户，现行为）。派发时已经要了唤醒的（`'now'` / `'group'`）与 `report_to_main` 都不受影响。
 *
 * ## 群聊（#154）：两档由 `wake` + `codeChange` 区分，**不看那个开关**
 *
 *  - **发言档**：`wake === 'never'` 且 `codeChange !== true` → 恒 `'never'`，团队以自己身份直连群（开会讨论、
 *    被 @ 问一句）。这与设置无关：`memberWakeReportOn` 在群会话上恒 true（交差档关不掉），但发言档根本
 *    走不到它，所以这一支必须先判、且不能落进下面的开关判定。
 *  - **交差档**：`wake === 'group'` / `'now'`，或 `wake === 'never'` 但 `codeChange === true`（派单时说漏了
 *    wake，只要会动代码就按交差档）→ 回流群管理、由它汇总后回群。
 *
 * **交付时读**（每次交差现读 `memberWakeReportOn`），不在派发时把结论写进派发的 `wake`：在飞的派发也跟着
 * 开关变化生效，且不把开关状态冻结进落盘记录。`main` 缺失（会话已删）时不启用开关，保持原行为。
 */
export function effectiveWake(
  main: StoredSession | undefined,
  d: Pick<MemberDispatch, 'wake' | 'codeChange'>
): MemberWake {
  // 缺省档（#224）：派单时没传 wake —— 普通会话逐项交差即唤醒，群会话仍攒批。这一行是判据的反向注入锚点，别改写法。
  if (d.wake === undefined)
    return main?.group === true ? 'group' : 'now'
  if (d.wake !== 'never') return d.wake
  // 群聊：发言档豁免（不涉代码改动），不经过设置开关——群会话上那个开关恒开。
  if (main?.group === true && d.codeChange !== true) return 'never'
  return main && memberWakeReportOn(main) ? 'group' : 'never'
}

/** 成员会话的插入消息送达了模型（见 chat-turns.ts takeInserts）：其中的派发从此算交到成员手里。 */
export function markDispatchesDelivered(sid: string, ids: string[]): void {
  for (const d of memberDispatches.get(sid) ?? []) if (ids.includes(d.toolUseId)) d.delivered = true
}

/** 已交到成员手里的派发 id（本轮收尾、还有插入没送达时，只有这几项随本轮的最终回复交差）。 */
export function deliveredDispatchIds(sid: string): Set<string> {
  return new Set((memberDispatches.get(sid) ?? []).filter((d) => d.delivered).map((d) => d.toolUseId))
}

/**
 * 成员会话 id → 本轮调用 report_to_main 时写的说明（要主智能体做什么）：本轮结束时结论改为唤醒主智能体处理，
 * 不以成员的身份直接回复用户（见 reportMemberTurn）。轮结束即取走。
 */
export const memberToMain = new Map<string, string>()

/** 同一轮派出、要唤醒主智能体的几项里，已有交差（未被停止）却还在等其余几项的组（见 reportMemberTurn）。 */
const memberGroupsWaiting = new Set<string>()

/**
 * 要主智能体汇总的派发组里已交差的成员（键 = 组，即派出它们的主轮 id），按交差先后：主对话据此显示
 * 「前端、后端已完成」的居中提示（见 emitMemberProgress）。组里没人还在做时整组删去，提示随之消失。
 * task = 这一项的任务标题（进度条显示它）；已交差的不在跑，since 恒 null。
 */
export const memberGroupDone = new Map<
  string,
  { mainId: string; items: { sid: string; status: MemberRunStatus; task: string; since: number | null }[] }
>()

/** 主对话里还有成员在做的汇总组：每组已交差的在前（按交差先后），还在做的在后。 */
function memberProgress(mainId: string): MemberProgressGroup[] {
  const main = getSession(mainId)
  if (!main) return []
  const nameOf = (sid: string): string | undefined => main.members?.find((m) => m.sessionId === sid)?.name
  const groups = new Map<string, MemberProgressGroup>()
  for (const [g, rec] of memberGroupDone) {
    if (rec.mainId !== mainId) continue
    const items = rec.items.flatMap((i) => {
      const name = nameOf(i.sid)
      return name ? [{ sid: i.sid, name, status: i.status, task: i.task, since: i.since }] : []
    })
    groups.set(g, { items })
  }
  for (const [sid, list] of memberDispatches) {
    if (getSession(sid)?.parentId !== mainId) continue
    const name = nameOf(sid)
    if (!name) continue
    for (const d of list) {
      if (effectiveWake(main, d) === 'never') continue
      const g = groups.get(d.group) ?? { items: [] }
      // 同组里它还有一项在做：显示为进行中（先交回的那项不单列「已完成」，同一组一人只占一格）。
      if (!g.items.some((i) => i.sid === sid && i.status === 'running'))
        g.items = [
          ...g.items.filter((i) => i.sid !== sid),
          { sid, name, status: 'running', task: d.task, since: busySince.get(sid) ?? null }
        ]
      groups.set(d.group, g)
    }
  }
  return [...groups.values()].filter((g) => g.items.some((i) => i.status === 'running'))
}

/** 推送主对话的成员进度（会话级，空 turnId）；先删去已没人在做的组。 */
function emitMemberProgress(mainId: string): void {
  const main = getSession(mainId)
  const running = new Set(allDispatches().filter((d) => effectiveWake(main, d) !== 'never').map((d) => d.group))
  for (const [g, rec] of memberGroupDone) if (rec.mainId === mainId && !running.has(g)) memberGroupDone.delete(g)
  emit('', mainId, { type: 'member_progress', groups: memberProgress(mainId) })
}

/** 汇总组里一位成员交差（status 为 null：成员已被移除，只从组里拿掉）。 */
function noteMemberDone(
  mainId: string,
  group: string,
  sid: string,
  status: MemberRunStatus | null,
  task: string
): void {
  const rec = memberGroupDone.get(group) ?? { mainId, items: [] }
  rec.items = rec.items.filter((i) => i.sid !== sid)
  if (status) rec.items.push({ sid, status, task, since: null })
  memberGroupDone.set(group, rec)
  emitMemberProgress(mainId)
}

/**
 * 排队中的一次成员交差（见 commitMemberReports）：name 是成员名，headline 是「前端已完成：任务」（只给模型看，
 * 界面上画成该成员的回复、不显示这一行），conclusion 是成员的最终回复。
 *
 * 与 shared/chat-protocol.ts 的 `MemberReport`（**已定稿**的结构化回传，编码进消息正文）是两回事，故另起名：
 * 那个是「交差产出的成品」，这个是「入队待写的原料」。
 *
 * W4 追加的两样：
 *  · needsVerdict — 这次交差是否由「要唤醒根会话」触发（= 派任务时 wake 不是 'never' / 成员调了 report_to_main）。
 *    true 只是**有资格**出合并判断卡；真正出卡还要在 deliverPlan 里过 `worktreeMergeGate`
 *    （主工作区 + worktree→dev 确有待合并改动），否则只当普通通知唤醒，不弹卡、不预取 diff。
 *  · diff — 交差时预取的 git 改动（readMemberDiff）；没文件夹 / 不是仓库 / 无差异时为 null。
 * 只有 needsVerdict 且过门控的才预取（AC8「读过改动再判断」）：纯汇报那一支不唤醒根会话（AC9），
 * 给它改动摘要没有意义，还白花一次 git 调用。
 */
type PendingMemberReport = {
  name: string
  headline: string
  conclusion: string
  needsVerdict: boolean
  diff: MemberDiff | null
}

/** 主对话正忙时的成员交差：等主对话这一轮结束再记（不插在主智能体一轮的中间），见 commitMemberReports。 */
export const pendingMemberReports = new Map<string, PendingMemberReport[]>()

/** 成员交差：以成员的身份在主对话里回一条（主对话正忙则排队，等空闲再记）。 */
function addMemberReport(mainId: string, report: PendingMemberReport): void {
  const queue = pendingMemberReports.get(mainId)
  if (queue) queue.push(report)
  else pendingMemberReports.set(mainId, [report])
  commitMemberReports(mainId)
}

/**
 * 执行交付计划。
 *
 * 为什么这里有两种调用方式：
 *  · 成员用 reply_task 先交回一项时（replyTask）走**同步**——那是模型在工具调用里等着回执，不能让它等 git。
 *    这一支按定义是「只剩一项之外的其余项」，且 reply_task 的场景极少同时要报告待，所以 needsVerdict 为 false，
 *    根本不预取，`void` 调用即可。
 *  · 本轮结束交差（reportMemberTurn，在 runTurn 的 finally 里）走**异步**——那时 `done` 事件已发（chat-turns.ts:865）、
 *    busySessions 已释放（:908），界面上的「进行中」早就结束了；这里最多多等 8 秒（member-diff.ts GIT_TIMEOUT），
 *    用户看不出差别，也不会推迟任何界面状态。
 */
function deliverPlan(main: StoredSession, plan: ConclusionPlan, memberId: string): void {
  if (plan.kind === 'report') {
    // 不唤醒支：纯汇报，不预取改动（AC9），直接入队（commitMemberReports 里编码回传块）。
    // #201：本对话开着「成员交差回流」时 never 已被 effectiveWake 归一成 group，到不了这一支。
    addMemberReport(main.id, { ...plan.report, diff: null })
    return
  }
  if (!plan.report) {
    enqueueNotice(main.id, plan.notice)
    return
  }
  // 要拍板支：只有在「主工作区 + worktree→dev 确有待合并改动」时才出合并判断卡（见 worktreeMergeGate）。
  const notice = plan.notice
  const report = plan.report
  void worktreeMergeGate(main.focusRoot, memberFolderOf(memberId))
    .catch(() => ({ show: false as const }))
    .then((gate) => {
      /*
       * 不是 worktree→dev 合并场景（单工作区直接改 / 只读 / 无改动 / 无合回目标）：**不出合并卡、不预取 diff**，
       * 退回普通通知——唤醒与否仍由 plan.notice.wake 决定（wake 三态里「唤醒我」的语义不变）。
       */
      if (!gate.show) {
        enqueueNotice(main.id, plan.notice)
        return
      }
      // 是合并场景：先取改动（对比基准 = 合回目标分支，含已提交+未提交），再连同结构化回传块交给根会话（AC8）。
      return readMemberDiff(memberFolderOf(memberId), gate.against)
        .catch(() => null)
        .then((diff) => {
          // 取不到就不带改动摘要——交差照常，不因 git 不可用而卡住。
          const built = reportBlockOf(report, diff ?? null)
          const block = buildReportBlock(built)
          // 交差 id 一并告诉模型：同时有几条待判断时，它得说清自己判的是哪一条（见 recordVerdict 的 target）。
          const ask =
            `（这条交差的编号是 ${built.id}。` +
            (diff
              ? '以上改动是成员交差时由系统预取的。请你据此判断「能不能合」：读改动本身，不要只看改了几个文件；'
              : '没能取到工作区改动（成员没有文件夹、不是 git 仓库，或工作区干净）。判断就基于结论本身，并如实说明这一点；') +
            `说完用 report_merge_verdict 提交结论，report 填 ${built.id}，用户会在卡片上看到它。）`
          enqueueNotice(main.id, {
            ...notice,
            body: (diff ? [notice.body, '', formatDiffForModel(diff), '', ask] : [notice.body, '', ask]).join('\n'),
            reportBlock: block
          })
        })
    })
}

/** 成员通知的标题行（两种支共用，且 jscpd 会报同文件内的重复写）。 */
function noticeHead(name: string, label: string, title: string): string {
  return `成员「${name}」${label}${title ? `：${title}` : ''}`
}

/** 成员通知正文的开头四行（标记 / 成员 / 任务 / 状态）：出错支与唤醒支共用。 */
function noticeBodyHead(name: string, title: string, status: string): string[] {
  return [MEMBER_NOTICE_TAG, `成员：${name}`, ...(title ? [`任务：${title}`] : []), `状态：${status}`]
}

/** 成员会话当前的文件夹（`focusRoot`）；会话已删则 null。 */
function memberFolderOf(memberId: string): string | null {
  return getSession(memberId)?.focusRoot ?? null
}

/**
 * 用户在回传卡上拍板（合并 / 先不合）。W4：**只记决定**，不跑 `git merge`（已拍板：真合并属另一个功能，
 * 风险高且牵涉分支方向规矩）。记下后卡片显示回执，并把决定告诉根会话（它据此说明下一步）。
 *
 * 调用方：`chat.ts` 的 `chat:resolve-report` IPC（桌面与手机端共用，同 resolveProposal）。
 * 本函数落在 chat-members.ts 是为了让「回传」这一整套跟着它走；接线在 chat.ts（不在本轮 scope，见结论）。
 */
export function resolveReport(
  sessionId: string,
  reportId: string,
  kind: 'merge' | 'hold'
): { ok: boolean; error?: string } {
  const s = getSession(sessionId)
  if (!s) return { ok: false, error: 'no-session' }
  /*
   * 压缩进行中不写边车。真实理由**不是**「怕被随后的落盘覆盖」——压缩是 `msgs.splice` 原地改同一个
   * StoredSession 对象、再 saveProject 同一对象（compaction.ts:689-695），既不删消息、也不回写旧快照，
   * 这里写进去的 decision 不会被它盖掉。
   *
   * 真实理由是**这一段会话此刻语义上不稳定**：压缩正在把早先的轮换成摘要，回传卡所在那条消息可能正要
   * 被摘要顶掉（就这一次点击之后正文里再也 parse 不出这个 id）。这属于「历史正在改写」的窗口，
   * 与删轮 / 回滚同类，一律不往里写——用户看到的会是「点了没反应」，而不是一条指向即将消失的卡的决定。
   *
   * 只查 `compacting` 而不用 historyLocked()：后者还含 busySessions——根会话正常跑一轮时它也为真，
   * 而模型恰恰**是在一轮里**调 report_merge_verdict 提交判断的，用 historyLocked 会把正常路径全拒掉。
   * 检查点放在本入口，不指望 save 替你拦（AGENTS.md）。
   */
  if (compacting.has(sessionId)) return { ok: false, error: 'compacting' }
  // 认这条交差是不是真的存在（正文里有块）；顺带取出成员名（点「合并」时要用）。避免界面传来任意 id 就往边车里塞。
  let block: MemberReport | null = null
  for (const m of s.messages) {
    if (typeof m.content !== 'string') continue
    const r = parseReportBlock(m.content)
    if (r?.id === reportId) {
      block = r
      break
    }
  }
  if (!block) return { ok: false, error: 'no-report' }
  const prev = s.reports?.[reportId] ?? {}
  if (prev.decision) return { ok: false, error: 'decided' }
  s.reports = { ...s.reports, [reportId]: { ...prev, decision: { kind, at: Date.now() } } }
  saveProject(sessionId)
  publishSessionsChanged()
  emit('', sessionId, { type: 'member_report' })
  /*
   * 点「合并」→ 记完决定后**唤醒主会话去执行合并**（不是主进程自己跑 git，见 wakeForMerge）。
   * 「先不合」只留痕、不唤醒。上面已拦「已拍板（decided）」与「压缩中」，所以不会重复唤醒。
   */
  if (kind === 'merge') wakeForMerge(sessionId, reportId, block.member)
  return { ok: true }
}

/**
 * 「用户已同意合并」→ 唤醒主会话执行合并。
 *
 * 主进程**不自己跑 `git merge`**：不在 main 里操作工作区、不新增合并服务（约束）。这里只把「合哪个分支、
 * 合回哪、在哪个目录、冲突怎么办」作为一条 **wake 通知**交给主会话，复用 `enqueueNotice → wakeForNotices →
 * runTurn`，由主智能体在它那一轮里用 git 工具执行——与看板指派通知（board-claim.ts）同一形态；会话忙时
 * 自动排队到下一次回合末，不丢。
 *
 * 取数：成员名来自回传块（`MemberReport.member`）；worktree 目录 / 分支 / 合回目标 / 主仓库从成员
 * `focusRoot` 反查 worktree 记录（与 `worktree/pending.ts` 的 `worktreeMergeGate` 同源）。任一取不到
 * （非 worktree、记录已删、未设合回目标）→ **不唤醒**，只留 decision（用户仍看到「已同意」回执，但没有
 * 可执行的对象）。
 */
function wakeForMerge(sessionId: string, reportId: string, memberName: string): void {
  const s = getSession(sessionId)
  if (!s) return
  const ref = findMember(s.members, memberName)
  let rec: WorktreeRecord | null = null
  try {
    const folder = ref ? (getSession(ref.sessionId)?.focusRoot ?? ref.root ?? null) : null
    rec = folder ? getRecord(folder) : null
  } catch {
    rec = null
  }
  if (!rec || !rec.targetBranch) return
  const targetBranch = rec.targetBranch
  /*
   * 模型：`PendingNotice.model` 必填，用本会话自己记的模型解析，取不到回落全局默认（同 board-claim.ts）。
   * `runTurn` 内部还会优先用会话模型，这里只是「万一解析不出」的保底值。
   */
  const model =
    resolveModelRefOrNull(s.model) ??
    resolveDefaultModel() ?? { adapter: 'openai' as const, providerId: '', baseURL: '', model: '' }
  if (!model.providerId || !model.model) {
    console.warn(
      `[member] 合并通知的模型解析不出（会话 ${sessionId} · 交差 ${reportId}）：` +
        '通知仍已入队，配置好模型后会在下次回合结束被调起'
    )
  }
  const { headline, body } = buildMergeNotice(memberName, { ...rec, targetBranch })
  enqueueNotice(sessionId, { toolUseId: `merge-verdict-${reportId}`, headline, body, wake: true, model })
}

/** 交差：算分支（同步）→ 执行（异步的只出现在要拍板那一支，见 deliverPlan）。 */
function deliverConclusion(
  main: StoredSession,
  ref: MemberRef,
  closing: MemberDispatch[],
  title: string,
  status: MemberRunStatus,
  text: string,
  error: string | undefined,
  toMain: string | undefined
): void {
  const plan = planConclusion(main, ref, closing, title, status, text, error, toMain)
  deliverPlan(main, plan, ref.sessionId)
}

/** 一条要落进主对话的通知消息（`NOTIFY_MARKER` 开头、含结构化回传块）。 */
export interface ReportNoticeItem {
  /** 通知正文；原样 push 成一条 `user` 消息。 */
  content: string
  /** 紧随其后的 `assistant` 文本（成员交差那条「以成员身份显示的结论」）；不传则只落通知那一条。 */
  followup?: string
  /** 正文里编码的回传块：要拍板的按 id 在 `reports` 边车占位（判断 / 拍板随后按 id 落进来）。 */
  blocks?: MemberReport[]
}

/**
 * **回传投递的唯一落点**：把带结构化回传块的通知消息写进主对话，并为要拍板的块在 `reports` 边车占位，
 * 再统一落盘 / 通知界面重载。两个调用方共用它，不许各写一份：
 *  · `commitMemberReports` —— 主对话空闲时把排队的成员交差记进来（其后那条 `assistant` 是成员身份显示的结论）；
 *  · `background-tasks` 的 `commitReportNotices` —— 忙碌回合里被 `takeNotices` 摘出来的带块通知，在本步工具结果
 *    落进历史之后落成正式消息（否则回传块被折成纯文本、界面画不出回传卡、`report_merge_verdict` / `resolveReport`
 *    按正文里的块也找不到它）。
 *
 * 调用方须自己保证落点是「历史里 `tool_use` → `tool_result` 已配对闭合」的安全位置（见 `agent-loop.ts` 每步末尾）。
 */
export function landReportNotices(mainId: string, items: ReportNoticeItem[]): void {
  if (!items.length) return
  const main = getSession(mainId)
  if (!main) return
  repairDanglingToolUses(main)
  for (const it of items) {
    main.messages.push({ role: 'user', content: it.content })
    if (it.followup !== undefined)
      main.messages.push({ role: 'assistant', content: [{ type: 'text', text: it.followup }] })
    // 要拍板的：在边车里先占位，判断（report_merge_verdict）与拍板（chat:resolve-report）按 id 落进来。
    for (const b of it.blocks ?? [])
      if (b.needsVerdict) main.reports = { ...main.reports, [b.id]: { ...main.reports?.[b.id] } }
  }
  // 新消息落进历史后，撤销上次回滚会把它一并抹掉——撤销快照就此失效（同 chat:send）。
  pendingUndo.delete(mainId)
  main.updatedAt = Date.now()
  saveProject(mainId)
  emit('', mainId, { type: 'member_report' })
  publishSessionsChanged()
}

/**
 * 主对话空闲时，把排队的成员交差记进主对话：每条是一轮——一条不显示的成员通知（轮的起点，交代给主智能体这是
 * 系统代发的）+ 一条回复「前端已完成：任务」加成员的结论原文。界面上这条回复画成该成员说的话（成员的头像和名字，
 * 不显示标题行，见渲染层 reportOf）。不调用模型：主智能体此后的上下文与用户看到的一致，用户问起时它知道结论；
 * 用户也不必去翻成员的对话。
 *
 * W4：轮起点那条消息的正文里另编码一块结构化回传（buildReportBlock）——按步骤、要不要拍板、改动清单。
 * 界面据此画回传卡（features/chat/MemberReportCard.tsx）。它**不影响**这一轮是否唤醒主智能体：
 * 唤醒与否仍只看 deliverConclusion 的 wake（AC9 的分流原样不动）。
 */
export function commitMemberReports(mainId: string): void {
  const queue = pendingMemberReports.get(mainId)
  if (!queue?.length) return
  if (historyLocked(mainId)) return
  pendingMemberReports.delete(mainId)
  const items: ReportNoticeItem[] = queue.map((r) => {
    const report = reportBlockOf(r, r.diff)
    return {
      content:
        `${NOTIFY_MARKER}${r.headline}\n${buildReportBlock(report)}\n${MEMBER_NOTICE_TAG}\n` +
        `（系统自动发送：成员「${r.name}」交回了结论，下一条就是它的原话，已以它自己的身份（头像和名字）直接显示给用户，不是你说的话。不是用户发来的消息。）\n</成员通知>`,
      followup: r.conclusion ? `${r.headline}\n\n${r.conclusion}` : r.headline,
      blocks: [report]
    }
  })
  landReportNotices(mainId, items)
  // 用户没在看 Deva 时同普通回复一样弹系统通知：标题是成员名（是它在说话），正文是它的回复。
  if (!shuttingDown) {
    const last = queue[queue.length - 1]
    notifyReplyDone(getWindow, {
      sessionId: mainId,
      title: last.name,
      text: last.conclusion || last.headline
    })
  }
}

/**
 * 由一次交差生成结构化回传（编码进轮起点消息）。id 用 genId 生成、只生成一次：同一成员先后交同名任务两次也不会撞，
 * 否则第二次的拍板会串到第一次那张卡上。
 *
 * 两支共用：纯汇报走 commitMemberReports（diff 恒 null），要拍板走 wakeForNotices（diff 已预取）。
 */
export function reportBlockOf(
  r: { name: string; headline: string; conclusion: string; needsVerdict: boolean },
  diff: MemberDiff | null
): MemberReport {
  // 「前端已完成：任务」→ 任务名。没有冒号时整条当标题。
  const at = r.headline.indexOf('：')
  const title = at >= 0 ? r.headline.slice(at + 1).trim() : r.headline.trim()
  return {
    id: genId('rp'),
    member: r.name,
    title,
    summary: headOf(r.conclusion),
    steps: parseReplySteps(r.conclusion),
    needsVerdict: r.needsVerdict,
    files: diff ? diffPaths(diff) : [],
    // 团队交差结构 = 摘要 + 判据结果 + 链接（用户 2026-12-29 拍板）：从同一份成员结论里取，不另加工具。
    checks: parseReplyChecks(r.conclusion),
    links: parseReplyLinks(r.conclusion),
    ...(diff?.truncated ? { diffNote: '改动太长，只读了前一部分' } : {})
  }
}

/**
 * 成员的文件夹：以成员会话的 focusRoot 为准（用户在成员对话里挂 / 卸，同普通对话）；会话丢了才看名单。
 * 不跟随主对话：没给文件夹的成员就是没有文件夹。
 */
function memberFolder(m: MemberRef): string | null {
  const sub = getSession(m.sessionId)
  return sub ? (sub.focusRoot ?? null) : m.root
}

/** 名单里的一项交给模型时的写法（见 listing.ts memberListingPart）。 */
function memberItem(m: MemberRef, mainRoot: string | null): MemberListingItem {
  return {
    name: m.name,
    folder: rootLabel(memberFolder(m), mainRoot),
    duty: m.duty,
    ...(m.origin === 'mention' ? { fromRole: getPersona(m.personaId)?.name ?? m.name } : {})
  }
}

/** 主对话当前的成员名单（随消息下发）：成员 + 在本对话中运行的定时任务。 */
export function memberListing(mainId: string): MemberListingItem[] {
  const main = getSession(mainId)
  if (!main) return []
  return [
    ...activeMembers(main.members).map((m) => memberItem(m, main.focusRoot ?? null)),
    ...ownedTasks(main).map(taskItem)
  ]
}

/** 成员的模型：被 @ 的角色设了偏好模型就用它，否则跟随主对话。 */
function memberModelRef(m: MemberRef, main: StoredSession): string {
  if (m.origin === 'mention') {
    const own = getPersona(m.personaId)?.model
    if (own) return own
  }
  return main.model ?? ''
}

/**
 * 往主对话名单里加一个成员（或恢复同名的已移除成员），建好成员会话。失败返回原因（成员已满 / 重名）。
 * root：成员的文件夹，null = 不指定（新成员没有文件夹；恢复的成员保留原来的文件夹）。
 * restored = 恢复的是之前移除的成员：会话与上下文都还在，调用方要如实告诉主智能体（别让它以为是新建的）。
 * 只改内存与磁盘，不通知渲染层——调用方汇总后 publishSessionsChanged。
 */
function addMember(
  main: StoredSession,
  p: { name: string; root: string | null; duty: string; origin: MemberRef['origin']; personaId: string }
): { ref: MemberRef; restored: boolean } | string {
  if (findMember(main.members, p.name)) return `已有名为「${p.name}」的成员。`
  if (activeMembers(main.members).length >= MAX_MEMBERS)
    return `成员已满 ${MAX_MEMBERS} 个，请先请用户在成员卡片里移除一个。`
  /*
   * 占用检查（W2 / AC2）：成员要一个文件夹，等于把这个目录挂给一个新会话。
   * 用 `main.id` 当发起方：成员与主对话同属一棵树，`findOccupant` 判「同树」会放行
   * **本对话自己的目录**（这是成员最常见的用法，也是 `@` 请来协助时 root = main.focusRoot 的情形），
   * 只拦住「另一棵树的会话正占着这个目录」。
   *
   * 没有这一处的话，「恢复同名已移除成员 + 这次给了新 root」会直接改写 `sub.focusRoot`
   * （见下面 `sub.focusRoot = p.root`），绕开 `chat:set-focus` / `chat:send` 上的检查。
   */
  if (p.root) {
    const free = checkWorkspaceFree(p.root, main.id)
    if (!free.ok) return free.message
  }
  // 同名的已移除成员：恢复它（保留它的工作记录），职责与文件夹按这次的更新（这次没给的保留原样）。
  const prior = main.members?.find(
    (m) => m.removed && m.name.toLowerCase() === p.name.toLowerCase() && getSession(m.sessionId)
  )
  if (prior) {
    prior.removed = undefined
    prior.duty = p.duty || prior.duty
    const sub = getSession(prior.sessionId)
    prior.root = p.root ?? memberFolder(prior)
    saveProject(main.id)
    if (sub) {
      /*
       * 恢复成员要把它重新挂回这条主对话名下：`chat:remove-member` 移除时会清掉 `sub.parentId`
       * （让它在会话列表回到顶层），这里不补回，恢复出来的成员就是个「没有主对话」的孤儿——
       * 顶层重复出现、`report_to_main` / `read_main` 找不到主对话、`chat:stop-member` 也按 parentId
       * 找不到它属于哪个群。新建成员（下面的分支）本就设了 parentId，恢复路径必须与它一致。
       */
      sub.parentId = main.id
      if (p.root) sub.focusRoot = p.root
      saveProject(sub.id)
    }
    return { ref: prior, restored: true }
  }
  const ref: MemberRef = {
    sessionId: genId('mem'),
    name: p.name,
    origin: p.origin,
    personaId: p.personaId,
    root: p.root,
    duty: p.duty,
    addedAt: Date.now()
  }
  // 主智能体建的成员：头像形状此刻挑定并存下（按会话 id，与头像部件同种子），以后形状库怎么改都不换
  if (ref.origin === 'created') ref.shape = seededShape(ref.sessionId)
  const sub = ensureSession(ref.sessionId, {
    personaId: ref.personaId,
    focusRoot: ref.root,
    model: memberModelRef(ref, main),
    effort: main.effort
  })
  sub.parentId = main.id
  sub.title = ref.name
  saveProject(sub.id)
  main.members = [...(main.members ?? []), ref]
  saveProject(main.id)
  return { ref, restored: false }
}

/**
 * 往主对话名单里加一个「团队」（#154 群聊）：`team: true` 的成员才是群分发派得到的对象。
 *
 * 两条路（与 `joinTeam` 对应）：
 *  - 给 `sessionId`：**把已有会话拉进群**——会话 `parentId` 改为群 id、历史保留、会话 id 不变；
 *    名字按调用方给的（缺省用会话标题），不改它原来的标题（用户自己起的名字不能被我顶掉）；
 *  - 不给 `sessionId`：走 `addMember` 新建一个成员会话当团队。
 *
 * 只记账与建档（内存 + 磁盘）；**建 worktree、失败回滚都在 `team-worktree.ts` 的 `joinTeam`**——
 * 这里不碰目录，免得两处各建一份。
 */
export function addTeamMember(
  main: StoredSession,
  p: { name: string; duty: string; sessionId?: string }
): { ref: MemberRef; created: boolean } | string {
  if (main.group !== true) return '只有团队群才能加入团队。'
  const name = p.name.trim()
  if (!p.sessionId) {
    const r = addMember(main, {
      name,
      root: null,
      duty: p.duty,
      origin: 'created',
      personaId: DEFAULT_PERSONA_ID
    })
    if (typeof r === 'string') return r
    r.ref.team = true
    saveProject(main.id)
    return { ref: r.ref, created: true }
  }
  // 拉已有会话：同一条会话已在群里（不管名字）→ 幂等由调用方（joinTeam）判，这里只处理「不在群里」的新增
  const sub = getSession(p.sessionId)
  if (!sub) return '要拉进来的会话不存在。'
  if (main.members?.some((m) => !m.removed && m.name.toLowerCase() === name.toLowerCase()))
    return `群里已有叫「${name}」的团队了，换个名字。`
  if (activeMembers(main.members).length >= MAX_MEMBERS)
    return `成员已满 ${MAX_MEMBERS} 个，请先请用户在成员卡片里移除一个。`
  const ref: MemberRef = {
    sessionId: sub.id,
    name,
    origin: 'created',
    personaId: sub.personaId ?? DEFAULT_PERSONA_ID,
    root: null,
    duty: p.duty,
    addedAt: Date.now(),
    team: true
  }
  ref.shape = seededShape(ref.sessionId)
  sub.parentId = main.id
  saveProject(sub.id)
  main.members = [...(main.members ?? []), ref]
  saveProject(main.id)
  /*
   * `created: false` —— 这条会话**本来就在**（拉已有会话进群），只是挂了 parentId。
   * 调用方 `joinTeam` 建工作副本失败时按这个标志回滚：`created: true` 会被当成「这一步新建的会话」
   * 而 `deleteStoredSession` 把用户原有的历史整个删掉（真机：预置会话被误删、json FILE_MISSING）。
   * 只有 `addMember` 新建出来的那条会话才是 `created: true`（见上面分支）。
   */
  return { ref, created: false }
}

/**
 * 用户在成员会话里说话，而主智能体派来的任务还没做完（被停止、出错，或 Deva 重启中断了，见 MemberRef.openTasks）：
 * 这一轮算接着做这几项——任务标题不变，结束时照常交回主对话（成员以自己的身份回复，或按派任务时的 wake 档位唤醒主智能体）。
 * 停止时排给主智能体、还没送到的「已停止」通知随之作废。返回是否接上了。
 */
export function resumeMemberTask(sub: StoredSession, model: ChatModelConfig): boolean {
  if (memberDispatches.get(sub.id)?.length) return false
  const main = sub.parentId ? getSession(sub.parentId) : undefined
  const ref = main?.members?.find((m) => m.sessionId === sub.id && !m.removed)
  const open = ref ? openTasksOf(ref) : []
  if (!main || !ref || !open.length) return false
  setDispatches(
    sub.id,
    open.map((o) => ({
      toolUseId: o.toolUseId,
      model,
      wake: openTaskWake(o),
      group: o.group,
      task: o.task ?? ref.task ?? '',
      delivered: true,
      // 接着做时保留「会不会动代码」：它是群聊两档的凭据，丢了会把交差误判成发言。
      ...(o.codeChange === true ? { codeChange: true } : {})
    }))
  )
  const ids = new Set(open.map((o) => o.toolUseId))
  const queue = pendingNotices.get(main.id)
  if (queue) {
    const left = queue.filter((n) => !ids.has(n.toolUseId))
    if (left.length) pendingNotices.set(main.id, left)
    else pendingNotices.delete(main.id)
  }
  // 要汇总的组里它又在做了：从「已完成」里拿掉（同再派一次）。
  for (const o of open) {
    const groupDone = memberGroupDone.get(o.group)
    if (groupDone) groupDone.items = groupDone.items.filter((i) => i.sid !== sub.id)
  }
  emitMemberProgress(main.id)
  return true
}

/** 用户直接在成员会话里说了一句：取这条消息开头（≤20 字）记作成员当前的任务标题。 */
export function noteMemberDirectTask(sub: StoredSession, text: string): void {
  // 来不及插入、改作下一轮发出的派发任务（见 chat-turns.ts flushInserts）：标题派任务时已记好。
  if (text.startsWith(MEMBER_TASK_MARKER)) return
  const main = sub.parentId ? getSession(sub.parentId) : undefined
  const ref = main?.members?.find((m) => m.sessionId === sub.id)
  const title = text.replace(/\s+/g, ' ').trim()
  if (!main || !ref || !title) return
  ref.task = title.length > 20 ? `${title.slice(0, 20)}…` : title
  saveProject(main.id)
  publishSessionsChanged()
}

/**
 * 成员会话里用户亲自改了模型 / 思考等级：记到主对话名单上，此后派任务不再覆盖。
 *
 * 返回「这条标记是否已经落实在磁盘上」（P2-10）。以前是 void + 忽略 `saveProject` 的结果：
 * 父会话写盘失败时标记只活在内存里，重启后派任务又会用主对话的模型把成员的模型覆盖回去，
 * 而批量替换那边已经把它计进「已替换」，用户看到的是「换成功了，下次派任务又变回去」。
 *
 * 不是成员会话 / 本来就有这个标记 → 视为已落实（没有需要写的东西）。
 */
export function markMemberSetting(sub: StoredSession, field: 'modelSet' | 'effortSet'): boolean {
  const main = sub.parentId ? getSession(sub.parentId) : undefined
  const ref = main?.members?.find((m) => m.sessionId === sub.id)
  if (!main || !ref) return true
  if (ref[field]) return true
  ref[field] = true
  return saveProject(main.id)
}

/**
 * 成员会话里挂载 / 卸载文件夹（null = 卸载，成员没有文件夹）：同步写回主对话名单（名单随消息下发，主智能体会收到更新）。
 */
export function setMemberFolder(sub: StoredSession, folder: string | null): void {
  const main = sub.parentId ? getSession(sub.parentId) : undefined
  const ref = main?.members?.find((m) => m.sessionId === sub.id)
  if (main && ref) {
    ref.root = folder
    saveProject(main.id)
  }
  sub.focusRoot = folder
  saveProject(sub.id)
  publishSessionsChanged()
}

/**
 * create_member：主智能体为项目的一块创建成员。成员一律使用默认角色 Deva 的设定（不随主对话的角色：主角色的性格、
 * 风格是给用户看的，分工干活的成员用通用设定）；名字、职责由主智能体给出，头像按成员会话 id 随机生成。
 */
function createMember(main: StoredSession, rawName: string, folder: string, duty: string): MemberToolResult {
  const name = rawName.replace(/^@+/, '').trim()
  const fail = (content: string, summary = '未能添加成员'): MemberToolResult => ({ content, summary, isError: true })
  if (!name) return fail('缺少成员名（name）。')
  if (name.length > MEMBER_NAME_MAX || TEAM_NAME_BAD_CHARS.test(name))
    return fail(`成员名最多 ${MEMBER_NAME_MAX} 个字、不含空格和 @，如「前端」。`)
  const mainRoot = main.focusRoot ?? null
  // 没给文件夹 = 不指定：成员没有工作目录（不跟随主对话），用户之后可以在成员的对话里为它选。
  // 相对路径以主对话的当前工作目录为基准：挂载的工作区，没挂载时是主角色的默认工作区（同主对话的文件工具，见 role-home.ts）。
  let root: string | null = null
  if (folder.trim()) {
    root = resolveMemberFolder(folder, mainRoot ?? roleHome(main.personaId))
    if (!root) return fail('folder 无法解析，请用绝对路径，或省略。')
    let isDir = false
    try {
      isDir = statSync(root).isDirectory()
    } catch {
      /* 不存在 */
    }
    // 相对路径（当前工作目录下的新分工，如 member-test/web）不存在就先建好，免得模型先失败一次再自己 mkdir 重试；
    // 绝对路径不存在多半是写错了已有项目的位置，照旧报错。
    if (!isDir && !isAbsolute(folder.trim())) {
      try {
        mkdirSync(root, { recursive: true })
        isDir = true
      } catch {
        /* 建不了：照旧报错 */
      }
    }
    if (!isDir) return fail(`文件夹不存在：${root}。请确认路径，或省略 folder。`)
  }
  const r = addMember(main, {
    name,
    root,
    duty,
    origin: 'created',
    personaId: DEFAULT_PERSONA_ID
  })
  if (typeof r === 'string') return fail(r)
  publishSessionsChanged()
  const item = memberItem(r.ref, mainRoot)
  const where = item.folder === NO_FOLDER ? '（未指定文件夹）' : `（负责 ${item.folder}）`
  return {
    content: r.restored
      ? `已恢复之前移除的成员「${r.ref.name}」：${r.ref.duty || '（未写职责）'}${where}。它用的还是原来的会话，之前做过的任务和上下文都还在，不用把旧结论再交给它一遍。用 member_send 给它派任务。`
      : `已添加成员「${r.ref.name}」：${r.ref.duty || '（未写职责）'}${where}。用 member_send 给它派任务。`,
    summary: r.restored ? `已恢复成员「${r.ref.name}」` : `已添加成员「${r.ref.name}」`,
    isError: false,
    listing: memberAddedRecord(item)
  }
}

/** member_send：把任务交给成员，成员在后台开一轮（正忙则插入它当前的工作）。 */
function sendToMember(
  main: StoredSession,
  member: MemberRef,
  task: string,
  note: string,
  toolUseId: string,
  model: ChatModelConfig,
  /** 派单时要求的唤醒档位；没传（undefined）走 effectiveWake 的缺省档（普通会话 now、群会话 group）。 */
  wake: MemberWake | undefined,
  group: string,
  /** 这一项会不会动代码 / 产出交付物（群聊两档的凭据，见 effectiveWake）。 */
  codeChange?: boolean
): MemberToolResult {
  const sub = getSession(member.sessionId)
  if (!sub)
    return {
      content: `成员「${member.name}」的会话已丢失，无法派任务。`,
      summary: '成员会话已丢失',
      isError: true
    }
  const title = task || note.replace(/\s+/g, ' ').slice(0, 20)
  if (!title)
    return { content: '缺少任务标题（task）。', summary: '缺少任务', isError: true }
  const owner = personaName(main)
  // 交差后实际怎么走（回流主智能体还是成员直接回复用户）：回执说实话必须与交付时同一判定（见 effectiveWake）。
  const eff = effectiveWake(main, { wake, codeChange })
  const first = !sub.messages.some((m) => m.role === 'user')
  const busy = busySessions.has(sub.id)
  // 不附用户原话：任务由主智能体理解后派发，说明（message）由它写完整；首次派发附上主对话最近几轮作背景。
  // 正忙时插进它当前的工作：附上插入说明（无关的可先用 reply_task 单独交回）。
  const content = buildTaskMessage({
    owner,
    task: title,
    note: note || title,
    context: first ? recentMainContext(main.messages, owner) : '',
    inserted: busy
  })
  // 每次派任务都按主对话同步：模型（被 @ 的角色设了偏好模型就用它）、思考等级。用户在成员会话里亲自改过的
  // 以成员为准，不覆盖。文件夹是成员自己的，不跟随主对话。
  if (!member.modelSet) sub.model = memberModelRef(member, main)
  if (!member.effortSet && main.effort) sub.effort = main.effort
  const prevTask = member.task
  const prevOpen = openTasksOf(member)
  const open: OpenTask = {
    toolUseId,
    // 缺省档（没传 wake）在落盘时定成具体的档位（经 effectiveWake 同一个入口），重启后 resumeMemberTask 读回来
    // 才是「普通会话 now / 群会话 group」；显式 never 仍原样落盘，交差时现读开关（不冻结开关状态）。
    wake: wake ?? effectiveWake(main, { wake, codeChange }),
    group,
    task: title,
    at: Date.now(),
    ...(codeChange === true ? { codeChange: true } : {})
  }
  member.task = title
  // 正忙：追加在手上的任务后面，各自交差；空闲：取代没做完的旧任务（主智能体重新派了）。
  setOpenTasks(member, busy ? [...prevOpen, open] : [open])
  saveProject(main.id)
  const prevDispatches = memberDispatches.get(sub.id) ?? []
  const dispatch: MemberDispatch = {
    toolUseId,
    model,
    wake,
    group,
    task: title,
    delivered: !busy,
    ...(codeChange === true ? { codeChange: true } : {})
  }
  setDispatches(sub.id, busy ? [...prevDispatches, dispatch] : [dispatch])
  // 同一组里再派给已交差的成员：它又在做了，从「已完成」里拿掉。
  const groupDone = memberGroupDone.get(group)
  if (groupDone) groupDone.items = groupDone.items.filter((i) => i.sid !== sub.id)
  publishSessionsChanged()

  if (busy) {
    const r = insertMessage({ sessionId: sub.id, text: content, model }, false, toolUseId)
    if (!r.ok) {
      // 没派出去：派发表与名单上的任务都还是原来那几项。
      setDispatches(sub.id, prevDispatches)
      member.task = prevTask
      setOpenTasks(member, prevOpen)
      saveProject(main.id)
      return {
        content: `成员「${member.name}」正忙，暂时无法接收新任务，请等它完成后再派。`,
        summary: `「${member.name}」正忙`,
        isError: true
      }
    }
    emitMemberProgress(main.id)
    return {
      content:
        eff === 'never'
          ? `成员「${member.name}」正在处理上一项任务，这条已插入它当前的工作，完成后它会以自己的身份直接回复用户（本对话没开「成员交差回流」，要它回流给你可传 wake，或在设置里打开）。`
          : eff === 'now'
            ? `成员「${member.name}」正在处理上一项任务，这条已插入它当前的工作，这一项完成后会立刻唤醒你处理结果（不等同一轮派出的其他成员）。`
            : `成员「${member.name}」正在处理上一项任务，这条已插入它当前的工作，完成后会唤醒你处理结果。`,
      summary: `已交给「${member.name}」`,
      isError: false
    }
  }
  repairDanglingToolUses(sub)
  sub.messages.push({ role: 'user', content })
  sub.updatedAt = Date.now()
  saveProject(sub.id)
  const turnId = genId('turn')
  emitTurnStart(turnId, sub.id, sub.messages)
  void runTurn(sub.id, turnId, model, null, 'member').catch((e) =>
    console.warn('[members] 成员回合异常：', (e as Error)?.message ?? e)
  )
  emitMemberProgress(main.id)
  return {
    content:
      `已交给成员「${member.name}」，它在后台工作。` +
      (eff === 'never'
        ? '完成后它会以自己的身份在对话里直接回复用户（不经过你，你不必转述；本对话没开「成员交差回流」，要它回流给你可传 wake，或在设置里打开）；出错时系统会唤醒你处理；'
        : eff === 'now'
          ? '这一项完成后系统会立刻唤醒你处理结果（不等同一轮派出的其他成员）；'
          : '完成后系统会唤醒你处理结果（是否回流由本对话的设置与你派任务时指定的 wake 决定）；') +
      '在此之前不要等待、轮询或猜测它的结果，可以接着派其他成员、做别的事，或先简短回复用户（不用复述派了什么，界面上看得到）。',
    summary: `已交给「${member.name}」`,
    isError: false
  }
}

/** member_stop：中止成员当前的任务（它照常收尾，结论标为已停止）。 */
function stopMember(main: StoredSession, member: MemberRef): MemberToolResult {
  const turnId = busySessions.get(member.sessionId)
  if (!turnId)
    return {
      content: `成员「${member.name}」当前没有进行中的任务。`,
      summary: '没有进行中的任务',
      isError: false
    }
  // 主智能体叫停 = 手上的任务不要了：用户之后在成员会话里再说话，不再算接着做它们（见 MemberRef.openTasks）。
  if (openTasksOf(member).length) {
    setOpenTasks(member, [])
    saveProject(main.id)
  }
  abortTurn(turnId)
  return { content: `已中止成员「${member.name}」当前的任务。`, summary: `已中止「${member.name}」`, isError: false }
}

/**
 * 成员在等什么才能接着做（等用户回答 / 等主智能体答复 / 等批准计划 / 等选文件夹 / 等确认派发 / 等在网页上操作）：
 * 没有则返回 ''。`member_status` 与 `scheduleOf`（state 的 waiting）共用这一处，别各写一份。
 */
function waitingReason(id: string): string {
  if ([...pendingAsk.values()].some((p) => p.sessionId === id)) return '在等用户回答问题'
  // ask_main 与「等用户」并列：都是等一句话才能接着做，只是答复方是主智能体（见 memberSideTool 的 ask_main）。
  if ([...pendingAskMain.values()].some((p) => p.sessionId === id)) return '在等主智能体答复它的提问'
  if ([...pendingPlan.values()].some((p) => p.sessionId === id)) return '在等用户批准计划'
  if ([...pendingMount.values()].some((p) => p.sessionId === id)) return '在等用户选择文件夹'
  if ([...pendingDispatch.values()].some((p) => p.sessionId === id)) return '在等用户确认派发'
  if (browserHasHandoff(id)) return '在等用户在网页上操作（如登录）'
  return ''
}

/**
 * member_status：成员的当前状态与最近一次结论（结论取成员会话里最近一次收尾的回复全文，名单上只存了前 200 字）。
 * 对话压缩后较早的交差只剩摘要，主智能体汇总各成员情况时据此补全。
 */
function memberStatus(main: StoredSession, rawName: string): MemberToolResult {
  const list = activeMembers(main.members)
  const tasks = ownedTasks(main)
  if (!list.length && !tasks.length) return { content: '本对话还没有成员。', summary: '没有成员', isError: false }
  const name = rawName.replace(/^@+/, '').trim().toLowerCase()
  const pick = name ? list.filter((m) => m.name.toLowerCase() === name) : list
  // 名单里的定时任务（见 askTask）：点名时成员优先，不点名时成员之后一并列出。
  const pickTasks = name ? (pick.length ? [] : tasks.filter((t) => t.title.trim().toLowerCase() === name)) : tasks
  if (!pick.length && !pickTasks.length)
    return {
      content: `没有名为「${rawName}」的成员或定时任务。${rosterNames(main)}`,
      summary: '没有这个成员',
      isError: true
    }
  const now = Date.now()
  const ago = (t: number): string => {
    const min = Math.round((now - t) / 60000)
    if (min < 1) return '刚刚'
    if (min < 60) return `${min} 分钟前`
    if (min < 1440) return `${Math.round(min / 60)} 小时前`
    return `${Math.round(min / 1440)} 天前`
  }
  const mainRoot = main.focusRoot ?? null
  const blocks = pick.map((m) => {
    const item = memberItem(m, mainRoot)
    const lines = [
      `【${m.name}】${item.fromRole ? '（协助者）' : ''}${item.folder === NO_FOLDER ? '未指定文件夹' : `负责 ${item.folder}`}：${m.duty || '（未写职责）'}`
    ]
    const open = openTasksOf(m)
    if (busySessions.has(m.sessionId)) {
      const since = busySince.get(m.sessionId)
      const waiting = waitingReason(m.sessionId)
      // 正在做的是派来的第一项（openTasks[0]）；没有派来的记录（用户直接在成员会话里说的话）才退回名单上的最近标题。
      const current = open[0]?.task ?? m.task ?? ''
      lines.push(
        `状态：工作中${current ? `，正在做「${current}」` : ''}` +
          (since ? `，已用 ${Math.max(1, Math.round((now - since) / 60000))} 分钟` : '') +
          (waiting ? `；${waiting}` : '')
      )
      // 忙时插进来的排队项全部列出（#224）：不止报「正在做」那一项，主智能体据此看得到还压着哪些活。
      const queued = open.slice(1).map((o) => o.task ?? '').filter(Boolean)
      if (queued.length) lines.push(`排队中（${queued.length} 项）：「${queued.join('」「')}」`)
    } else {
      lines.push('状态：空闲')
      // 派来的任务没做完（被停止、出错或 Deva 重启中断）：用户在成员会话里让它接着做时，完成后照常交回。
      if (open.length) {
        const titles = open.map((o) => o.task ?? m.task ?? '').filter(Boolean)
        lines.push(
          `上次派的任务${titles.length ? `「${titles.join('」「')}」` : ''}还没做完（被停止、出错或因 Deva 重启中断）。要现在接着做就用 member_send 再派一次。`
        )
      }
    }
    if (m.last) {
      const label = m.last.status === 'done' ? '已完成' : m.last.status === 'stopped' ? '已停止' : '未完成'
      const sub = getSession(m.sessionId)
      const full = (sub ? lastReplyText(sub.messages) : '') || m.last.text
      const text = full.length > 3000 ? `${full.slice(0, 3000)}…（后略）` : full
      lines.push(`最近一次交差（${ago(m.last.at)}，${label}）：`, text)
    } else lines.push('还没有交过结论。')
    return lines.join('\n')
  })
  blocks.push(...pickTasks.map((t) => taskStatusBlock(main, t, ago)))
  const counts = [
    pick.length ? `${pick.length} 个成员` : '',
    pickTasks.length ? `${pickTasks.length} 个定时任务` : ''
  ].filter(Boolean)
  return {
    content: blocks.join('\n\n'),
    summary: pick.length + pickTasks.length === 1 ? '已查看' : `已查看 ${counts.join('、')}`,
    isError: false
  }
}

/**
 * 调度表的一行（#224，见 `scheduleOf`）：主智能体一行、每个未移除的成员一行。只读投影，不落盘。
 *
 * - `task / wake / group / at` 是**当前项**（`openTasks[0]`）的；没有当前项时 `task=''`、`wake/group/at` 为 null。
 * - `since` = 已用时起点（`busySince`，不在跑则 null）；`last` = 最近一次交差。
 * - `queue` = 排在后面的项（`openTasks.slice(1)`，不含当前项）。
 */
export type ScheduleRow = {
  /** 成员会话 id；主智能体那一行 = mainId。 */
  sid: string
  /** 成员名 / 主智能体名（personaName）。 */
  name: string
  role: 'main' | 'member'
  state: 'running' | 'waiting' | 'queued' | 'idle'
  task: string
  wake: MemberWake | null
  group: string | null
  at: number | null
  since: number | null
  last: MemberRef['last'] | null
  queue: { task: string; wake: MemberWake; group: string; at: number | null }[]
}

/**
 * 主对话的只读调度表（#224）：第 0 行是主智能体，之后每个未移除的成员一行。
 *
 * 会话不存在、或没有成员且没有名下定时任务时返回 `[]`（不抛）。成员的 `state`：在跑 → `running`
 * （在等用户 / 等主智能体答复等 → `waiting`）；不在跑但有没做完的 `openTasks` → `queued`；否则 `idle`。
 * 纯读：不改状态、不落盘，同一状态连调两次结果一致。
 */
export function scheduleOf(mainId: string): ScheduleRow[] {
  const main = getSession(mainId)
  if (!main) return []
  const members = activeMembers(main.members)
  if (!members.length && !ownedTasks(main).length) return []
  const mainSince = busySince.get(mainId)
  const rows: ScheduleRow[] = [
    {
      sid: mainId,
      name: personaName(main),
      role: 'main',
      state: busySessions.has(mainId) ? 'running' : 'idle',
      task: '',
      wake: null,
      group: null,
      at: null,
      since: typeof mainSince === 'number' ? mainSince : null,
      last: null,
      queue: []
    }
  ]
  for (const m of members) {
    const open = openTasksOf(m)
    const cur = open[0]
    const busy = busySessions.has(m.sessionId)
    const since = busySince.get(m.sessionId)
    const state: ScheduleRow['state'] = busy
      ? waitingReason(m.sessionId)
        ? 'waiting'
        : 'running'
      : open.length
        ? 'queued'
        : 'idle'
    rows.push({
      sid: m.sessionId,
      name: m.name,
      role: 'member',
      state,
      task: cur?.task ?? '',
      wake: cur ? openTaskWake(cur) : null,
      group: cur ? cur.group : null,
      at: cur && typeof cur.at === 'number' ? cur.at : null,
      since: typeof since === 'number' ? since : null,
      last: m.last ?? null,
      queue: open.slice(1).map((o) => ({
        task: o.task ?? '',
        wake: openTaskWake(o),
        group: o.group,
        at: typeof o.at === 'number' ? o.at : null
      }))
    })
  }
  return rows
}

/** 点错名字时告诉主角色现有哪些成员与定时任务。 */
function rosterNames(main: StoredSession): string {
  const members = activeMembers(main.members).map((m) => m.name)
  const tasks = ownedTasks(main).map((t) => t.title)
  return [
    `现有成员：${members.join('、') || '（无）'}。`,
    tasks.length ? `在本对话中运行的定时任务：${tasks.join('、')}。` : ''
  ].join('')
}

/**
 * `set_member_model`：让主智能体按任务把一个成员换到更合适的模型（#44 的核心能力）。
 *
 * 判定全在这里（服务层），不靠提示词：
 *  - **授权**：本对话必须已开「允许 AI 自主切换成员模型」（`getMemberModelAutonomy(main.id)`），否则 `denied`。
 *    开关只管成员、开不开都不动主对话 / 全局默认 / 角色偏好；关闭只停新的自主切换，不回滚已换的。
 *  - **目标可用**：目标引用必须是已配置且当前可用的具体模型（`isUsableRef` 与界面同一套判定），否则 `target-unavailable`。
 *  - **只碰成员会话**：写 `sub.model` 并 `markMemberSetting(sub,'modelSet')`——否则下一次 `member_send` 会按主对话
 *    把模型覆盖回去（见 sendToMember 里的 `if (!member.modelSet)`），用户看到「换好了又变回去」。
 *  - **不中途替换已发请求**：只改会话的模型字符串，正在跑的那一轮在 `runTurn` 开始时已把模型解析进 `turnModel`，
 *    这里改不动它；新模型从该成员**下一轮**开始生效。
 *
 * 结果区分（见 shared MemberModelSwitchResult）：ok / unchanged / denied / failed(细分 reason) / unbound。
 * `unbound` = 模型已写盘但 modelSet 标记没存下去：不是完整成功，也不能当失败回滚（磁盘已是新模型）。
 */
/**
 * #57 阶段四：把「成员模型切换」作为一条结构化留痕写到调用方**显式指定**的目标卡上。
 *
 * 三条硬约束（都是为了防止「模型切换记录默认落到流程卡」这类误挂）：
 *  - **没有目标卡就不写板**（`reason: 'no-target'`），绝不落到默认卡；
 *  - **不按标题匹配**（那正是误挂来源）；
 *  - 目标卡快照过不了 `assertBoardTarget`（不存在 / 已结项 / revision 变了）→ 不写，把原因带回去。
 *
 * 写入的是一条审计评论（复用评论结构，不新增跨版本字段），带 `operationId` 便于对账。
 */
function traceModelSwitch(
  target: BoardTargetSnapshot | undefined,
  memberName: string,
  fromRef: string,
  toRef: string,
  operationId: string
): NonNullable<MemberModelSwitchResult['boardTrace']> {
  if (!target || !target.cardId || !target.cardId.trim()) {
    return { cardId: '', applied: false, reason: 'no-target' }
  }
  const chk = assertBoardTarget(target)
  if (!chk.ok) return { cardId: target.cardId, applied: false, reason: chk.reason === 'stale' ? 'stale' : 'invalid-target' }
  const r = addComment(target.cardId, {
    authorId: 'member-model-switch',
    authorName: '成员模型切换',
    body: `【成员模型切换】成员「${memberName}」的模型 ${fromRef || '（跟随默认）'} → ${toRef}（operationId ${operationId}）`
  })
  if (!r.ok) return { cardId: target.cardId, applied: false, reason: 'write-failed' }
  return { cardId: target.cardId, applied: true }
}

export async function switchMemberModel(
  main: StoredSession,
  memberName: string,
  toRefRaw: string,
  target?: BoardTargetSnapshot
): Promise<MemberModelSwitchResult> {
  const operationId = randomUUID()
  const member = findMember(main.members, memberName)
  // 只对「本对话里未移除的成员」生效：定时任务 / 陌生名字都落这里。
  if (!member) return { status: 'failed', member: memberName.trim(), reason: 'not-found' }
  const to = typeof toRefRaw === 'string' ? toRefRaw.trim() : ''
  if (!to) return { status: 'failed', member: member.name, reason: 'bad-ref', detail: 'empty target' }
  // 授权先于一切副作用判定：没开就明确拒绝，别先探目标可用性再去写。
  if (!getMemberModelAutonomy(main.id)) return { status: 'denied', member: member.name, toRef: to }
  const sub = getSession(member.sessionId)
  if (!sub) return { status: 'failed', member: member.name, reason: 'session-missing' }
  const fromRef = sub.model ?? ''
  // 已经是这个模型（归一后相等）：无需更改，不写盘、不算成功也不算失败。
  if (fromRef.trim() === to) return { status: 'unchanged', member: member.name, fromRef, toRef: to, operationId }
  if (!(await isUsableRef(to))) return { status: 'failed', member: member.name, reason: 'target-unavailable', toRef: to }
  sub.model = to
  const wrote = saveOutcome(sub.id)
  if (wrote === 'not-saved') {
    // 主文件没写：回滚内存，别让界面读到新值而磁盘还是旧值（同 applyModelSwap 的口径）。
    sub.model = fromRef
    return { status: 'failed', member: member.name, reason: 'write-failed', fromRef, toRef: to }
  }
  // 记「用户/系统给它定过模型」，此后派任务不再按主对话覆盖（modelSet 落主对话名单）。
  const bound = markMemberSetting(sub, 'modelSet')
  publishSessionsChanged()
  /* #57：只在调用方给了目标卡快照时写留痕（见 traceModelSwitch 的三条硬约束），否则明确 no-target。 */
  const boardTrace = traceModelSwitch(target, member.name, fromRef, to, operationId)
  if (!bound) return { status: 'unbound', member: member.name, fromRef, toRef: to, operationId, boardTrace }
  return { status: 'ok', member: member.name, fromRef, toRef: to, operationId, boardTrace }
}

/** 把 `switchMemberModel` 的结果翻成给模型的 tool 结果。成功 ≠ 无需更改 ≠ 失败 ≠ 已换但绑定没落盘，逐一讲清。 */
function boardTraceNote(r: MemberModelSwitchResult): string {
  if (!r.boardTrace) return ''
  if (r.boardTrace.applied) return `\n\n已在这张卡上留痕（operationId ${r.operationId ?? ''}）。`
  const why =
    r.boardTrace.reason === 'no-target'
      ? '没有指定目标卡，未写看板留痕'
      : r.boardTrace.reason === 'stale'
        ? '目标卡在你读取后已被改动，未写留痕（重读这张卡的最新 target 再试）'
        : r.boardTrace.reason === 'write-failed'
          ? '写看板失败，未留痕'
          : '目标卡不符，未留痕'
  return `\n\n（${why}。）`
}

function memberModelSwitchText(r: MemberModelSwitchResult): MemberToolResult {
  switch (r.status) {
    case 'ok':
      return {
        content: `已把成员「${r.member}」的模型从 ${r.fromRef || '（跟随默认）'} 换成 ${r.toRef}，从它下一轮开始生效。` + boardTraceNote(r),
        summary: '已切换成员模型',
        isError: false
      }
    case 'unchanged':
      return {
        content: `成员「${r.member}」本来就是 ${r.toRef}，无需更改。`,
        summary: '无需更改',
        isError: false
      }
    case 'denied':
      return {
        content:
          '本对话没有授权 AI 自主切换成员模型，不能自己换。需要的话请告诉用户：可在模型总览里打开「允许 AI 自主切换成员模型」；在此之前这一项由用户手动决定。',
        summary: '未授权自主切换',
        isError: true
      }
    case 'unbound':
      return {
        content: `已把成员「${r.member}」的模型从 ${r.fromRef || '（跟随默认）'} 换成 ${r.toRef}，但「给它定过模型」的记录没存下去：重启后派任务可能被主对话模型覆盖。` + boardTraceNote(r),
        summary: '已换但绑定未落盘',
        isError: false
      }
    case 'failed':
    default: {
      const why: Record<NonNullable<MemberModelSwitchResult['reason']>, string> = {
        'not-found': '本对话没有这个成员（可能已移除，或名字写错）。',
        'session-missing': `成员「${r.member}」的会话文件已丢失，无法改它的模型。`,
        'target-unavailable': `目标模型 ${r.toRef ?? ''} 当前不可用（没配置 / 已停用 / 缺密钥），换过去也用不了。`,
        'bad-ref': '要换成的模型引用是空的，请给出具体模型。',
        'write-failed': `成员「${r.member}」的模型没能写入磁盘，已保持原样；可稍后重试。`
      }
      return {
        content: why[r.reason ?? 'not-found'] ?? '切换成员模型失败。',
        summary: '切换成员模型失败',
        isError: true
      }
    }
  }
}

/** 主对话的成员工具（create_member / member_send / member_stop / member_status）。 */
export async function mainMemberTool(
  mainId: string,
  tc: { id: string; name: string; args: unknown },
  model: ChatModelConfig,
  turnId: string
): Promise<MemberToolResult> {
  const main = getSession(mainId)
  if (!main) return { content: '对话不存在。', summary: '对话不存在', isError: true }
  const a = (tc.args ?? {}) as Record<string, unknown>
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string).trim() : '')
  if (tc.name === 'member_status') return memberStatus(main, str('member'))
  // #44：按任务把一个成员换到更合适的模型（服务层校验授权 / 目标可用 / 落盘，见 switchMemberModel）。
  if (tc.name === 'set_member_model')
    return memberModelSwitchText(
      await switchMemberModel(
        main,
        str('member'),
        str('model'),
        a.target && typeof a.target === 'object' ? (a.target as BoardTargetSnapshot) : undefined
      )
    )
  // W4：根会话读过改动后提交「能不能合」的判断（落到回传卡的边车）。
  if (tc.name === 'report_merge_verdict') return recordVerdict(main, tc.args)
  // P2：答复成员的 ask_main 求援（发起端见 memberSideTool 的 ask_main 一支）。收到答复后成员自己接着干，
  // 这里只把它解开——不额外通知渲染层，主智能体也不必因此再跑一轮。
  if (tc.name === 'ask_main_reply') {
    const key = str('key')
    const answer = str('answer')
    if (!key || !answer)
      return {
        content: 'key 和 answer 都必须填：key 是通知里写的「求援编号」（原样填，不要自己编），answer 是具体结论。',
        summary: '缺少参数',
        isError: true
      }
    const p = pendingAskMain.get(key)
    if (!p)
      return {
        content:
          `求援编号 ${key} 不在等待中（编号写错、已经答复过，或成员那一轮已被中止）。` +
          '看通知里的编号原样重试；没有在等的求援就不要再调本工具。',
        summary: '没有待答复的求援',
        isError: true
      }
    pendingAskMain.delete(key)
    p.resolve(answer)
    const sub = getSession(p.sessionId)
    return {
      content: `已答复成员「${sub ? personaName(sub) : p.sessionId}」，它收到你的话会继续干活（不必向用户转述这条答复）。`,
      summary: '已答复成员',
      isError: false
    }
  }
  if (tc.name === 'create_member') {
    let folder = str('folder')
    // 不知道文件夹在哪：在对话里弹选择文件夹的卡片请用户点选（复用挂载卡），不让用户打字报路径。
    if (!folder && a.pick_folder === true) {
      const name = str('name').replace(/^@+/, '')
      const picked = await requestMount(turnId, mainId, '', name || '成员')
      if (picked) folder = picked
    }
    return createMember(main, str('name'), folder, str('duty'))
  }
  const member = findMember(main.members, str('member'))
  if (!member) {
    // 名单里的定时任务：member_send 转给它回答，member_stop 中止它这一次运行。
    const task = findOwnedTask(main, str('member'))
    if (task)
      return tc.name === 'member_stop'
        ? stopTask(task)
        : // 定时任务那条线（taskAsks）没有「缺省档」：没传 wake 仍是 'never'（答完以任务身份发进主对话），
          // 与 #224 之前的成员缺省一致，不跟着成员改成 now。
          askTask(main, task, str('task'), str('message'), tc.id, model, parseWake(a) ?? 'never')
    return {
      content: `没有名为「${str('member')}」的成员或定时任务。${rosterNames(main)}`,
      summary: '没有这个成员',
      isError: true
    }
  }
  if (tc.name === 'member_stop') return stopMember(main, member)
  return sendToMember(
    main,
    member,
    str('task'),
    str('message'),
    tc.id,
    model,
    parseWake(a),
    turnId,
    parseCodeChange(a)
  )
}

/**
 * report_merge_verdict：根会话读过改动后提交「能不能合」的判断（W4，AC8）。
 *
 * 找哪条交差：模型传了编号就按编号找，没传则取主对话里**最后一条**要拍板、还没判断的回传块
 * （见 chat-members.ts 的 targetReport）。一次交差只会紧跟一条通知，按「最新的那条」定位是稳定兜底。
 *
 * ## 重复提交：分两段，不能一刀切禁止
 * - **用户已拍板（`decision` 存在）→ 拒绝**。拍板不可撤销（同 resolveReport 的 `decided`），
 *   依据若能在拍板后被换掉，用户看到的第一份判断就不是他据以拍板的那一份了。这条是硬保护。
 * - **未拍板但已有判断 → 允许覆盖**，且**在回执里明说是覆盖**。这个场景是真实的：模型常先给 hold、
 *   读过更多改动后改口给 merge。覆盖不是静默的——卡片上的判断永远取自边车当前值
 *   （chat-display.ts 的 toDisplayMessages），用户看到的就是最后那一份，不存在「显示旧判断」。
 *
 * 只在 needsVerdict 的记录上受理（纯汇报的回传块 needsVerdict=false，本工具对它无意义）。
 */
export function recordVerdict(main: StoredSession, args: unknown): MemberToolResult {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string).trim() : '')
  const conclusion = str('conclusion')
  const why = str('why')
  if (conclusion !== 'merge' && conclusion !== 'hold')
    return { content: 'conclusion 只能是 merge（能合）或 hold（先别合）。', summary: '参数不对', isError: true }
  if (!why) return { content: 'why 必填：写清读到什么、据此说什么。', summary: '缺少依据', isError: true }
  const rawFiles = Array.isArray(a.files) ? a.files : []
  const files = rawFiles
    .map((f) => {
      const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>
      const path = typeof o.path === 'string' ? o.path.trim() : ''
      const note = typeof o.note === 'string' ? o.note.trim() : ''
      return path && note ? { path, note } : null
    })
    .filter((f): f is { path: string; note: string } => f !== null)
  if (!files.length)
    return {
      content: 'files 至少一项：读过的每个改动文件各一句「改了什么、为什么」。没读到改动就不要提交判断。',
      summary: '缺少读过的文件',
      isError: true
    }

  const target = targetReport(main, str('report'))
  if (!target)
    return {
      content:
        '现在没有等你判断的成员交差：没有待判断的回传块，或者这个编号在对话里已经找不到了' +
        '（编号写错，或那条已被压缩/删掉）。' +
        '只在收到「请你判断能不能合」的通知时用，report 填通知里给的那个编号。',
      summary: '没有待判断的交差',
      isError: true
    }
  const prev = main.reports?.[target.id] ?? {}
  /*
   * 用户已经拍过板 → 拒绝。拍板不可撤销（同 resolveReport 的 `decided`），
   * 依据若能在拍板后被改掉，用户看到的第一份判断就不是他据以拍板的那份了。
   * 这条保护在改 HIGH-1（把提前 return 换成 continue）时丢了：targetReport 只看消息正文、不看 reports，
   * 已判断的交差永远找得到——所以幂等必须在**这里**做，不能指望定位那一步顺手挡住。
   */
  if (prev.decision)
    return {
      content:
        '用户已经对这条交差拍过板了，判断不能再改（拍板是终态，改了依据就与用户看到的对不上）。' +
        '不要再提交：按用户拍的结果继续做即可。',
      summary: '已经拍过板，不能改判断',
      isError: true
    }
  // 未拍板但已有判断 = 覆盖。回执里明说，免得模型以为「已经提交过了」而不敢改口。
  const revised = !!prev.verdict
  main.reports = {
    ...main.reports,
    [target.id]: { ...prev, verdict: { conclusion, why, files, ...(str('risk') ? { risk: str('risk') } : {}) } }
  }
  saveProject(main.id)
  publishSessionsChanged()
  emit('', main.id, { type: 'member_report' })
  return {
    content:
      `已${revised ? '更新' : '提交'}判断（${conclusion === 'merge' ? '能合' : '先不合'}）` +
      '，用户会在这项交差的卡片上看到它并拍板合并还是先不合。' +
      (revised ? '卡片上的判断已换成这一份（前一份不再显示）。' : '') +
      '用户拍板之后系统会告诉你结果。现在简短说一句你的判断即可，不必复述依据。',
    summary: (revised ? '判断（已更新）：' : '判断：') + (conclusion === 'merge' ? '能合' : '先别合'),
    isError: false
  }
}

/**
 * 找出这次判断要落到哪条交差上。
 *
 * 模型传了编号就按编号找（通知正文里给了它，同时有几条待判断时靠这个不出错）；
 * 没传则取主对话里**最后一条**要拍板、还没判断的回传块——一次交差紧跟一条通知，这是唯一稳定的兜底。
 * 编号传了但找不到（写错、或那条已被压缩掉）就返回 null，不猜。
 */
function targetReport(main: StoredSession, id: string): { id: string } | null {
  for (let i = main.messages.length - 1; i >= 0; i--) {
    const m = main.messages[i]
    if (typeof m.content !== 'string') continue
    const r = parseReportBlock(m.content)
    if (!r || !r.needsVerdict) continue
    /*
     * 传了编号就按编号找：**不能在这里 return null**。同时有几条待判断时，不匹配的只是「这一条不是」，
     * 不是「整轮找不到」——提前 return 会让模型按通知里的旧编号提交时被无理由拒掉（审查 R1 HIGH-1 实测：
     * 三条并存时 rp_2 / rp_1 均被拒）。走完整个循环仍没命中时，末尾的 return null 照样覆盖
     * 「编号写错 / 那条已被压缩掉」。
     *
     * 注意这里**只看消息正文、不看 reports**：所以「已判断 / 已拍板」的幂等保护不在这一步，在 recordVerdict
     * 里按 `reports[id].decision` 判（审查 R2 HIGH：把旧的提前 return 换成 continue 时，那点顺带的幂等保护丢了）。
     */
    if (id) {
      if (r.id === id) return { id: r.id }
      continue
    }
    return { id: r.id }
  }
  return null
}

/**
 * 成员会话的成员工具（read_main：往前翻主对话的正文；report_to_main：本轮结论交给主智能体处理；reply_task：先交回
 * 其中一项派来的任务；ask_main：向主智能体问一句话、等答复后接着干）。
 */
export async function memberSideTool(
  memberId: string,
  tc: { id: string; name: string; args: unknown },
  /** 本回合 id：`ask_main` 的「一轮只许问一次」按它计数（chat-turns.ts 的 memberTool 闭包传进来）。 */
  turnId: string
): Promise<MemberToolResult> {
  const sub = getSession(memberId)
  const main = sub?.parentId ? getSession(sub.parentId) : undefined
  if (!sub || !main) return { content: '找不到主对话（可能已被删除）。', summary: '找不到主对话', isError: true }
  const a = (tc.args ?? {}) as { before?: unknown; round?: unknown; offset?: unknown; reason?: unknown }
  const owner = personaName(main)
  if (tc.name === 'reply_task') {
    const r = (tc.args ?? {}) as { task?: unknown; conclusion?: unknown }
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')
    return replyTask(sub, main, str(r.task), str(r.conclusion))
  }
  // 向主智能体求援并等答复（不落用户界面）。叫醒主会话走 enqueueNotice(wake: true)：会话忙 / 历史锁定时它会留在
  // 队列里，等下一次回合结束被调起，不会丢；也正因为走通知，求助**不受派任务时的 wake 档位影响**——`never` 派来
  // 的成员照样叫得醒主会话（这是用户拍板的语义：ask_main 是独立于 wake 的通道）。
  if (tc.name === 'ask_main') {
    const q = (tc.args ?? {}) as { question?: unknown; why?: unknown }
    const qs = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const question = qs(q.question)
    const why = qs(q.why)
    if (!question || !why)
      return {
        content: 'question（要问什么）和 why（为什么非问不可）都必须填：主 Agent 靠这两段判断该不该转问用户。',
        summary: '缺少参数',
        isError: true
      }
    // 事件要带 key，key 由 askMain 生成，所以在「已挂上、开始等」的那一刻发通知（回调里引用 key）。
    const r = await askMain(
      turnId,
      memberId,
      question,
      why,
      (key) => {
        const model =
          resolveModelRefOrNull(sub.model) ??
          resolveDefaultModel() ?? { adapter: 'openai' as const, providerId: '', baseURL: '', model: '' }
        enqueueNotice(main.id, {
          toolUseId: '',
          headline: `成员「${personaName(sub)}」有事要${owner}定`,
          body: [
            MEMBER_NOTICE_TAG,
            `成员「${personaName(sub)}」干到一半停了，在等你一句话才接着做（**这不是交差**，它没有结束这一轮）。`,
            `它要问的：${question}`,
            `为什么非问不可：${why}`,
            `求援编号：${key}（答复时原样填进 ask_main_reply 的 key）`,
            '',
            '**先自己判断该不该答**：问的是调度、范围、或只有你知道的事（用户整体意图、你之前定的方案），就你自己答——' +
              `用 ask_main_reply 回它，它收到后继续干活，不用打扰用户。`,
            '只有涉及「用户到底想要什么 / 要不要改用户已经定下的东西 / 取消列·草稿转正·删卡这类要用户拍板的操作」才转去问用户' +
              '（用 ask_user），拿到用户的答复后再用 ask_main_reply 转述给它。',
            '你的答复只是话，不是授权：要用户确认的操作仍要用户在界面上点。'
          ].join('\n'),
          wake: true,
          model
        })
      }
    )
    if (!r.ok) return { content: r.content, summary: '不能问', isError: true }
    if (r.answer === null)
      return {
        content: `没等到答复（这一轮被中止或取消了）。不要再问：把手上做到哪儿、还缺什么写进最终回复，按能做的收尾。`,
        summary: '未等到答复',
        isError: true
      }
    return {
      content: `「${owner}」的答复：\n${r.answer}\n\n按这个答复继续干活；它只是话，不是授权——要用户确认的操作仍要用户点。`,
      summary: '已收到答复',
      isError: false
    }
  }
  if (tc.name === 'report_to_main') {
    const reason = typeof a.reason === 'string' ? a.reason.trim().replace(/\s+/g, ' ') : ''
    memberToMain.set(memberId, reason || '处理成员的结论')
    return {
      content:
        `已记下：本轮结束后，你的最终回复会作为结论交给${owner}处理（唤醒它），不再以你的身份直接回复用户。` +
        `现在写最终回复：写清要${owner}做什么，并原样附上它需要的材料（${owner}看不到你的工具调用和结果）。`,
      summary: `交给${owner}`,
      isError: false
    }
  }
  return {
    content:
      typeof a.round === 'number'
        ? readMainRound(main.messages, owner, a.round, typeof a.offset === 'number' ? a.offset : 0)
        : readMainPage(main.messages, owner, typeof a.before === 'number' ? a.before : undefined),
    summary: '已读取主对话',
    isError: false
  }
}

/** 交差标题：这几项派发的任务标题（旧记录没有时用名单上的当前任务）。 */
function titleOf(closing: MemberDispatch[], ref: MemberRef): string {
  const titles = [...new Set(closing.map((d) => d.task).filter(Boolean))]
  return titles.length ? titles.join('、') : (ref.task ?? '')
}

/**
 * 几项派发一起交差（调用方已把它们从派发表里拿掉）：名单记下最近一次结论；正常完成的从名单的未完成任务里去掉，
 * 被停止、出错的留着，用户在成员会话里接着说话时接上（见 resumeMemberTask）；汇总组更新进度。返回交差标题。
 */
function recordConclusion(
  main: StoredSession,
  ref: MemberRef,
  sid: string,
  closing: MemberDispatch[],
  status: MemberRunStatus,
  conclusion: string
): string {
  const title = titleOf(closing, ref)
  ref.last = {
    text: conclusion.length > 200 ? `${conclusion.slice(0, 200)}…` : conclusion,
    at: Date.now(),
    status,
    ...(title ? { task: title } : {})
  }
  const left = memberDispatches.get(sid) ?? []
  if (closing.length && status === 'done') {
    const leftIds = new Set(left.map((d) => d.toolUseId))
    setOpenTasks(ref, openTasksOf(ref).filter((o) => leftIds.has(o.toolUseId)))
  }
  // 还有没交差的：名单上的当前任务写最近派来的那项（成员卡片显示它）。
  if (left.length) ref.task = left[left.length - 1].task || ref.task
  saveProject(main.id)
  publishSessionsChanged()
  // 要汇总的组：更新主对话的进度提示（最后一位交差时提示消失，随后唤醒主智能体汇总）。
  // 判定与交付同源（effectiveWake）：开着「成员交差回流」时，派任务时写成 never 的也算要汇总。
  for (const g of new Set(closing.filter((d) => effectiveWake(main, d) !== 'never').map((d) => d.group)))
    noteMemberDone(main.id, g, sid, ref.removed ? null : status, title)
  return title
}

/**
 * 把几项派发的结论交回主对话（本轮结束时一起交，或成员用 reply_task 先交回一项）。正常完成时成员以自己的身份在
 * 主对话里回一条结论原文（不调用模型，见 commitMemberReports）；出错时不显示，唤醒主智能体处理；被停止的不显示
 * 也不唤醒。派任务时 wake 不是 'never' 的改为以通知唤醒主智能体处理（'group' 同一轮派出的几项等最后一个交差
 * 再唤醒一次，'now' 一交差就唤醒、不等同组）；成员调用了 report_to_main（toMain）的同样唤醒主智能体。
 *
 * #201「成员交差回流主智能体」：本对话开了这个开关时，派任务时写成 `'never'` 的这几项按 `'group'` 处理
 * （归一在 `effectiveWake`，**交付时现读**开关）——结论以通知回流主智能体、由它判断后回复用户，不走
 * `commitMemberReports` 那条「成员以自己的身份直接回复用户」的路。
 *
 * W4：**分流算在 planConclusion（同步，纯粹根据派发状态），交付在 deliverPlan**。这么拆是为了让
 * 「谁唤醒、谁不唤醒」一眼可见且不被异步的改动预取污染——AC9 的三支就靠这一层分开：
 *  · 不唤醒支（纯汇报）：diff 恒为 null，一次 git 都不跑；
 *  · 唤醒支（要拍板）：才 readMemberDiff 取改动，塞进给根会话的通知里（AC8）。
 *
 * 返回值是交付计划，调用方决定同步还是异步执行（见 deliverConclusion）。
 */
type PendingReport = { name: string; headline: string; conclusion: string; needsVerdict: boolean }

type ConclusionPlan =
  | { kind: 'report'; report: PendingReport }
  /** notice 原样交给 enqueueNotice；report 有值 = 要拍板那一支（才预取改动、才编码回传块）。 */
  | { kind: 'notice'; notice: Parameters<typeof enqueueNotice>[1]; report?: PendingReport }

function planConclusion(
  main: StoredSession,
  ref: MemberRef,
  closing: MemberDispatch[],
  title: string,
  status: MemberRunStatus,
  text: string,
  error: string | undefined,
  toMain: string | undefined
): ConclusionPlan {
  const owner = personaName(main)
  const conclusion = text.trim() || (error ? `执行出错：${error}` : '（没有给出结论。）')
  const label = status === 'done' ? '已完成' : status === 'stopped' ? '已停止' : '未完成'
  // 通知挂在最近派来的那项上：所在轮次被删时据此撤回；自动起轮时用它的模型。
  const last = closing[closing.length - 1]
  // 唤醒主智能体：派任务时要了（wake 不是 'never'），且同一轮派出、要唤醒的其余几项都已交差。被停止的单独不唤醒，
  // 但同组已有交差在等它时照样唤醒（不然那几项的结论就没人处理了）。几项分属不同的组时，有一组齐了就唤醒。
  let wake = false
  // 有组还有在做的（含它自己手上同组的另一项）：交给那组最后一个交差的那次唤醒一并处理。
  let deferred = false
  /*
   * 实效档位（#201）：本对话开了「成员交差回流主智能体」时，派发时写成 'never' 的这几项按 'group' 处理
   * （见 effectiveWake）。下面三个筛选——groups / pending / closingNow——都经它，判定与开关同源，
   * 免得「开关开了却仍走不唤醒那一支」或反过来。
   */
  const eff = (d: MemberDispatch): MemberWake => effectiveWake(main, d)
  // 只有 'group' 参与汇总判定；'now' 一交差就唤醒，不进来（见下面 closingNow 那段）。
  const groups = new Set(closing.filter((d) => eff(d) === 'group').map((d) => d.group))
  if (groups.size) {
    const pending = allDispatches()
    for (const g of groups) {
      if (pending.some((d) => eff(d) === 'group' && d.group === g)) {
        deferred = true
        if (status !== 'stopped') memberGroupsWaiting.add(g)
      } else {
        if (status !== 'stopped' || memberGroupsWaiting.has(g)) wake = true
        memberGroupsWaiting.delete(g)
      }
    }
  } else if (toMain) wake = true
  /*
   * 'now'：这一项一交差就唤醒，不等同组其余项。
   *  - 不参与上面的汇总判定（那圈只认 'group'），也不往 memberGroupsWaiting 里加；
   *  - 「被停止的不单独唤醒」与 'group' 一样保留（停止不是交差），只是同组已在等唤醒时照样唤醒；
   *  - 真唤醒时把所属组从 memberGroupsWaiting 删掉：那次「欠唤醒」由本次唤醒兑付（队列里的通知会被一起取走）。
   */
  const closingNow = closing.filter((d) => eff(d) === 'now')
  if (closingNow.length) {
    const nowGroups = new Set(closingNow.map((d) => d.group))
    if (status !== 'stopped' || [...nowGroups].some((g) => memberGroupsWaiting.has(g))) {
      wake = true
      for (const g of nowGroups) memberGroupsWaiting.delete(g)
    }
  }
  // 只有「唤醒根会话」这一支才需要它读改动给判断（AC8）；不唤醒那一支（纯汇报）不需要，也不预取（AC9）。
  const needsVerdict = wake && !deferred
  const headline = isEn()
    ? `${ref.name} finished${title ? `: ${title}` : ''}`
    : `${ref.name}已完成${title ? `：${title}` : ''}`
  if (!wake && !deferred) {
    // 不要汇总、正常交回：成员以自己的身份（头像和名字）在主对话里回复（不调用模型，见 commitMemberReports）。
    // 开着「成员交差回流」时走不到这里（never 已被 effectiveWake 归一成 group，上面必给 wake 或 deferred）。
    if (status === 'done')
      return {
        kind: 'report',
        report: { name: ref.name, headline, conclusion: text.trim(), needsVerdict: false }
      }
    // 出错：主对话里不显示，唤醒主智能体处理（补救或告诉用户）。被停止的（主智能体或用户叫停的）既不显示
    // 也不唤醒，随主智能体下一次开口一并告诉它。
    return {
      kind: 'notice',
      notice: {
        toolUseId: last.toolUseId,
        headline: noticeHead(ref.name, label, title),
        body: [
          ...noticeBodyHead(ref.name, title, `${label}${status === 'failed' && error ? `（${error}）` : ''}`),
          ...(text.trim() ? ['已有的结论：', text.trim()] : []),
          status === 'failed'
            ? '用户看不到这次出错。请你处理：能补救就补救（如换个做法再用 member_send 派一次，或改派给别的成员），补救不了再简短告诉用户原因和你的建议。'
            : '这项任务已被停止，用户没有看到它的结论；用户问起或需要时再处理。',
          '</成员通知>'
        ].join('\n'),
        wake: status === 'failed',
        model: last.model
      }
    }
  }
  // 要唤醒主智能体处理的（含同组还在等其余几项的）：结论以通知交给它，唤醒后由它回复用户。
  return {
    kind: 'notice',
    notice: {
      toolUseId: last.toolUseId,
      headline: toMain
        ? `成员「${ref.name}」请${owner}处理：${toMain}`
        : noticeHead(ref.name, label, title),
      body: [
        ...noticeBodyHead(ref.name, title, `${label}${status === 'failed' && error ? `（${error}）` : ''}`),
        ...(toMain ? [`要你做的事：${toMain}`] : []),
        '结论：',
        conclusion,
        ...(toMain
          ? [
              '成员没有直接回复用户，用户还没看到这份结论。请按成员的说明接着处理（只有你能做的事你来做，要别的成员配合的用 member_send 派），再回复用户。'
            ]
          : []),
        '</成员通知>'
      ].join('\n'),
      wake,
      model: last.model
    },
    // 要拍板那一支才带：deliverPlan 据此预取改动并编码回传块（AC8）。
    ...(needsVerdict ? { report: { name: ref.name, headline, conclusion, needsVerdict: true } } : {})
  }
}

/**
 * reply_task：成员不等本轮结束，先交回其中一项派来的任务（正忙时插进来、与手上的无关的那项），交差方式同本轮结束时
 * （见 deliverConclusion）。只剩一项时不受理：那项由最终回复交差，免得本轮结束时最终回复无处可交。
 * 只认已送达成员的派发（还在插入队列里的，成员还没见过它的标题）。
 */
function replyTask(sub: StoredSession, main: StoredSession, rawTask: string, rawConclusion: string): MemberToolResult {
  const fail = (content: string): MemberToolResult => ({ content, summary: '未能交回', isError: true })
  const ref = main.members?.find((m) => m.sessionId === sub.id && !m.removed)
  if (!ref) return fail('你已不在主对话的成员名单里，无法交回结论。')
  const open = memberDispatches.get(sub.id) ?? []
  if (!open.length) return fail('当前没有派来的任务（这是用户直接跟你说的话），不用调用本工具，直接写最终回复即可。')
  if (open.length < 2) return fail('只剩这一项派来的任务，不用调用本工具，直接写最终回复即可。')
  const delivered = open.filter((d) => d.delivered)
  const want = rawTask.trim().replace(/^「/, '').replace(/」$/, '').trim()
  const norm = (s: string): string => s.replace(/\s+/g, '').toLowerCase()
  const hit = delivered.find((d) => d.task === want) ?? delivered.find((d) => norm(d.task) === norm(want))
  if (!hit)
    return fail(
      `没有标题为「${want}」的待交任务。还没交回的有：${delivered.map((d) => `「${d.task}」`).join('、')}。task 请原样填写其中一个标题。`
    )
  const conclusion = rawConclusion.trim()
  if (!conclusion) return fail('缺少结论（conclusion）。')
  setDispatches(sub.id, open.filter((d) => d !== hit))
  const title = recordConclusion(main, ref, sub.id, [hit], 'done', conclusion)
  deliverConclusion(main, ref, [hit], title, 'done', conclusion, undefined, undefined)
  const owner = personaName(main)
  // 回执说实话必须与交付同一判定（effectiveWake）：开着「成员交差回流」时 never 那一项也会进通知支。
  const eff = effectiveWake(main, hit)
  return {
    content:
      (eff !== 'never'
        ? `已把「${hit.task}」的结论交给${owner}处理。`
        : `已把「${hit.task}」的结论以你的身份回复用户。`) + '接着做其余的任务；最终回复里不要再重复这项的结论。',
    summary: eff !== 'never' ? `已交给${owner}` : '已回复用户',
    isError: false
  }
}

/**
 * 成员会话一轮结束：本轮的最终回复作为结论，交回还没交差的派发（见 deliverConclusion）。only = 只交这几项：本轮
 * 收尾时还有插入没送达（马上作为下一轮发出），那几项留给下一轮的最终回复。
 * 不是派来的任务（用户直接跟成员说的话）：以不唤醒的通知同步给主智能体；成员本轮调用了 report_to_main（见
 * memberToMain）时改为唤醒主智能体处理。
 */
export function reportMemberTurn(
  sub: StoredSession,
  endReason: StopReason,
  text: string,
  error: string | undefined,
  model: ChatModelConfig,
  only?: ReadonlySet<string>
): void {
  const all = memberDispatches.get(sub.id) ?? []
  const closing = only ? all.filter((d) => only.has(d.toolUseId)) : all
  setDispatches(sub.id, only ? all.filter((d) => !only.has(d.toolUseId)) : [])
  const askedMain = memberToMain.get(sub.id)
  memberToMain.delete(sub.id)
  const main = sub.parentId ? getSession(sub.parentId) : undefined
  const ref = main?.members?.find((m) => m.sessionId === sub.id)
  if (!main || !ref) return
  const status: MemberRunStatus =
    endReason === 'aborted'
      ? 'stopped'
      : endReason === 'error' || endReason === 'degenerate'
        ? 'failed'
        : 'done'
  // 成员要主智能体接着处理的事（report_to_main）；被停止的不算。
  const toMain = status === 'stopped' ? undefined : askedMain
  const owner = personaName(main)
  const conclusion = text.trim() || (error ? `执行出错：${error}` : '（没有给出结论。）')
  const title = recordConclusion(main, ref, sub.id, closing, status, conclusion)
  if (ref.removed) return
  if (closing.length) {
    deliverConclusion(main, ref, closing, title, status, text, error, toMain)
    return
  }
  // 不是派来的任务：用户直接在成员会话里说的话。同步给主智能体，但不为此唤醒它（用户正在跟成员说，
  // 主对话不必插话），随它下一次开口时一并看到。
  const said = lastDirectUserText(sub.messages)
  // 成员判断要主智能体处理（如建角色、呈交文件这类它没有工具的事）：唤醒主智能体。用户在成员会话里已看到成员的回复。
  if (toMain) {
    enqueueNotice(main.id, {
      toolUseId: '',
      headline: `成员「${ref.name}」请${owner}处理：${toMain}`,
      body: [
        MEMBER_NOTICE_TAG,
        `用户直接在成员「${ref.name}」的会话里说了话（不是你派的任务），成员把这件事交给你处理。`,
        `用户说：${said || '（无文字）'}`,
        `要你做的事：${toMain}`,
        '成员的结论：',
        conclusion,
        '用户在成员的会话里已看到上面的结论。请按成员的说明接着处理（只有你能做的事你来做，要别的成员配合的用 member_send 派），处理完在这里简短回复用户。',
        '</成员通知>'
      ].join('\n'),
      wake: true,
      model
    })
    return
  }
  enqueueNotice(main.id, {
    toolUseId: '',
    headline: `你和成员「${ref.name}」的对话`,
    body: [
      MEMBER_NOTICE_TAG,
      `用户直接在成员「${ref.name}」的会话里说了话（不是你派的任务），以下供你了解进展：`,
      `用户说：${said || '（无文字）'}`,
      `成员回复：${conclusion}`,
      '</成员通知>'
    ].join('\n'),
    wake: false,
    model,
    shown: true
  })
}

/**
 * 用户在主对话里 @ 了角色或成员（见 startTurn）：还不是成员的角色自动加入名单，并给主智能体写一段说明
 * （作为本条用户消息里正文之前的独立 text 块，气泡里看不到），请它把这条消息交给被点名的成员。
 */
export function handleMentions(main: StoredSession, text: string): ContentPart | null {
  // 引用行（右键「引用」带进来的别人的话）里的 @ 不算点名；引用照样算这条消息的内容（下面 rest 用全文）。
  const own = withoutQuotes(text)
  if (!own.includes('@')) return null
  const has = (name: string): boolean => own.includes(`@${name}`)
  const ownerId = resolvePersonaId(main.personaId)
  const named: MemberRef[] = activeMembers(main.members).filter((m) => has(m.name))
  const added: { ref: MemberRef; restored: boolean }[] = []
  const full: string[] = []
  // 名字长的先匹配：「@设计师」不该再算作「@设计」。
  const roles = listPersonas()
    .filter((p) => p.enabled && p.id !== ownerId && p.name.trim())
    .sort((a, b) => b.name.length - a.name.length)
  for (const p of roles) {
    if (!has(p.name) || named.some((m) => m.name.toLowerCase() === p.name.toLowerCase())) continue
    if (named.some((m) => m.name.includes(p.name)) || added.some((a) => a.ref.name.includes(p.name))) continue
    // @ 请来协助本对话：带上主对话当前的文件夹（成为它自己的，用户可在它的对话里卸载 / 换）。
    const r = addMember(main, {
      name: p.name,
      root: main.focusRoot ?? null,
      duty: p.description,
      origin: 'mention',
      personaId: p.id
    })
    if (typeof r === 'string') full.push(p.name)
    else added.push(r)
  }
  // 「@新建成员」（@ 联想里的「新建成员」，见 shared/mention.ts）：请主智能体按用户写的需求建一位成员。
  // 有成员或角色正好叫这个名字时，按点名处理。
  const newTokens = NEW_MEMBER_TOKENS.filter(
    (tk) => has(tk) && !named.some((m) => m.name === tk) && !roles.some((p) => p.name === tk)
  )
  if (!named.length && !added.length && !full.length && !newTokens.length) return null
  if (added.length) publishSessionsChanged()
  const mainRoot = main.focusRoot ?? null
  const mentioned = [...added.map((a) => a.ref), ...named]
  const targets = mentioned.map((m) => `「${m.name}」`).join('、')
  // 去掉 @ 之后还剩没有话：用户只是把人加进来（或点个名），没有要它做的事。
  let rest = text
  for (const m of mentioned) rest = rest.split(`@${m.name}`).join('')
  for (const n of full) rest = rest.split(`@${n}`).join('')
  for (const tk of newTokens) rest = rest.split(`@${tk}`).join('')
  const onlyMention = !rest.replace(/[\s\p{P}\p{S}]/gu, '')
  const lines = [
    mentioned.length || full.length
      ? '（系统附注：用户在这条消息里 @ 了成员。）'
      : '（系统附注：用户在这条消息里选了「新建成员」。）'
  ]
  if (newTokens.length)
    lines.push(
      onlyMention
        ? `- 用户选了「新建成员」（消息里的「@${newTokens[0]}」），但没写需求：简短问用户要新成员负责什么（能给选项就给选项），先不要建。`
        : `- 用户要新建一位成员（消息里的「@${newTokens[0]}」，其余是需求）：按需求用 create_member 建一位成员——名字、职责、负责的文件夹由你按需求定；需求里没说清文件夹、这块工作又需要文件夹时，传 pick_folder 请用户选。这是用户明确要求，不用再判断值不值得建成员。新成员只在本对话中协助工作，不是全局角色。需求里有要它马上做的事，建好后用 member_send 交给它；没有就简短告诉用户已建好、负责什么。`
    )
  for (const a of added)
    lines.push(
      a.restored
        ? `- 「${a.ref.name}」是之前移除的成员，已按用户的 @ 恢复：它用的还是原来的会话，之前的上下文都还在。`
        : `- 角色「${a.ref.name}」已按用户的 @ 作为协助者加入本对话（${a.ref.duty || '未写职责'}）：它是来帮忙的，你原来的工作照常自己做。`
    )
  if (targets)
    lines.push(
      onlyMention
        ? `- 用户只是 @ 了${targets}，没有交代要做的事：不要给它派任务，简短告诉用户已加入即可。`
        : `- 这条消息里如果有要交给${targets}做的事，用 member_send 交给它，不要自己代做（它完成后会以自己的身份直接回复用户，派完简短回一句即可）；如果只是把它加进来、没有具体要求（如「把你加进来」），就不要派任务，简短告诉用户已加入即可。`
    )
  if (full.length)
    lines.push(
      `- ${full.map((n) => `「${n}」`).join('、')}未能加入：成员已满 ${MAX_MEMBERS} 个。请告诉用户先在成员卡片里移除一个。`
    )
  const listed = added.map((a) => memberAddedRecord(memberItem(a.ref, mainRoot)).listed).flat()
  return {
    type: 'text',
    text: lines.join('\n'),
    ...(listed.length ? { listing: { kind: 'members' as const, listed } } : {})
  }
}
