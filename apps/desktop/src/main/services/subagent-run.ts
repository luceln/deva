/**
 * 子智能体派发（run_subagent 新派 / send_to_subagent 续聊）：前台等结论或后台运行。由 agent-loop.ts 的工具循环调用，
 * 子智能体自己再跑一遍 runAgentLoop；所需的父轮入参与状态经 LoopRun 传入。
 */
import type { ContentPart, Message } from '../providers/types'
import type { ChatModelConfig } from '../../shared/chat-protocol'
import { runAgentLoop, type LoopRun } from './agent-loop'
import {
  GENERAL_SUBAGENT,
  FORK_AGENT,
  getSubagentByName,
  isForkAgent,
  subagentSummaries,
  type SubagentDef
} from './subagents'
import {
  enqueueFollowup,
  isSubagentBusy,
  loadSubagent,
  newSubagentId,
  pruneSubagents,
  removeSessionSubagents,
  saveSubagent,
  setSubagentBusy,
  takeFollowups,
  type SubagentRecord
} from './subagent-store'
import { getSession } from './chat-store'
import { markBrowserTurnEnded } from './browser'
import { modelMessages } from './compaction'
import { DANGLING_RESULT, turnToolIds } from './chat-history'
import { degenerateMessage } from './loop-support'
import {
  type BackgroundSubagent,
  backgroundSubagents,
  shuttingDown,
  emit,
  remoteTurns
} from './chat-state'
import { buildSubagentTools, CHANGE_REPORT_RULE, buildSubagentSystem } from './chat-prompts'
import { bgGroupsWaiting, setBackgroundState, enqueueNotice } from './background-tasks'
import { publishBackgroundChanged } from './chat-bus'
import { countReviewRounds, recordGuardEvent, REVIEW_MAX_ROUNDS } from './quality-guard'
import { resolveModelRefOrNull } from './model-resolve'
import type { ToolContext } from './tools'

/**
 * fork 的起始历史：主对话历史的浅拷贝（消息对象按不可变对待、与主对话共享）+ 一条合成的回灌消息。
 * 派发时主历史的末条是本步含全部 tool_use 的 assistant 消息，协议要求每个 tool_use 紧跟结果：本次 fork
 * 调用自身与同一步的其它调用各补一条说明性结果（tool_result 排在最前），再接分身的任务指令。
 */
export function buildForkHistory(history: Message[], forkCallId: string, prompt: string): Message[] {
  const out = [...history]
  const last = out[out.length - 1]
  const uses =
    last && last.role === 'assistant' && typeof last.content !== 'string'
      ? last.content.filter((p): p is Extract<ContentPart, { type: 'tool_use' }> => p.type === 'tool_use')
      : []
  const results: ContentPart[] = uses.map((u) => ({
    type: 'tool_result',
    toolUseId: u.id,
    content:
      u.id === forkCallId
        ? '（已派生分身，任务见下。）'
        : '（这是同一步里的其他调用，由主智能体处理，结果你看不到。）'
  }))
  out.push({
    role: 'user',
    content: [
      ...results,
      {
        type: 'text',
        text:
          '你是主智能体派生出的分身（fork），上面是你们共享的全部对话。现在只专注完成下面这项子任务：' +
          '直接动手，不要再派发子智能体，也不要向用户提问；完成后给出简洁的结论，作为交回主智能体的答复。' +
          CHANGE_REPORT_RULE +
          '\n\n任务：' +
          prompt
      }
    ]
  })
  return out
}

/** 子智能体历史末尾若是没等到结果的 tool_use（运行中途出错），补占位结果，续聊时协议才完整。 */
function closeDanglingTail(messages: Message[]): void {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant' || typeof last.content === 'string') return
  const uses = last.content.filter((p) => p.type === 'tool_use')
  if (uses.length === 0) return
  messages.push({
    role: 'user',
    content: uses.map((u) => ({
      type: 'tool_result' as const,
      toolUseId: (u as Extract<ContentPart, { type: 'tool_use' }>).id,
      content: DANGLING_RESULT,
      isError: true
    }))
  })
}

/**
 * 这次 run_subagent / send_to_subagent 是否在后台运行：默认后台，模型设 foreground 才在前台等结论
 * （run_in_background: false 是改默认之前的写法，同样当前台）。后台只在用户在场时可用：定时任务里一律前台跑完
 * （后台结束要靠通知唤起新一轮，无人值守时不该这样续命）；成员会话同样一律前台（后台结束唤起的成员新一轮
 * 没有派发记录，交差会被当成用户直接跟成员说的话）。Task 卡的「后台」徽标与实际派发共用这一个判断。
 */
export function runsInBackground(run: LoopRun, callArgs: unknown): boolean {
  const { sessionId, interactive } = run.args
  const { isSub } = run
  const a = (callArgs ?? {}) as { foreground?: unknown; run_in_background?: unknown }
  return (
    !isSub &&
    interactive &&
    !getSession(sessionId)?.parentId &&
    a.foreground !== true &&
    a.run_in_background !== false
  )
}

/**
 * 新派出一个子智能体（run_subagent）：建好它的记录（隔离历史 / 系统提示词 / 工具表），但不运行。
 * 未指定 / 未命中 → 一律回落内置通用子智能体，**绝不因此失败**（对标 Claude Code：未知 subagent_type
 * 同样落到 general-purpose）；名字落空时在结论前缀一行说明，免得模型以为点名的那位生效了。
 * fork 原样继承主对话：同一份历史（浅拷贝）+ 定格的 system / tools，提示缓存可整段命中。
 */
function prepareNewSubagent(
  run: LoopRun,
  tc: { id: string; args: unknown }
): { label: string; note: string; rec?: SubagentRecord; error?: string } {
  const { sessionId, turnId, history, system, tools, personaId, model, ctx } = run.args
  const a = (tc.args ?? {}) as { agent?: unknown; prompt?: unknown; description?: unknown; model?: unknown }
  const wantedAgent = typeof a.agent === 'string' ? a.agent.trim() : ''
  const prompt = typeof a.prompt === 'string' ? a.prompt.trim() : ''
  const fork = isForkAgent(wantedAgent)
  const picked = wantedAgent && !fork ? getSubagentByName(wantedAgent) : null
  const def = picked ?? GENERAL_SUBAGENT
  const label = fork ? FORK_AGENT.name : def.name
  /*
   * #100 生成—评审循环的轮次上限：数本轮（最后一条真正的用户消息之后）已派出的 Review 轮数，到上限直接拒。
   * **必须拦在这里**（不能放 `loopTools`）：同一步的 `run_subagent` 在进工具循环前就并行启动了；
   * 前台与后台（launchBackgroundSubagent）都先走 `prepareNewSubagent`，两条路都拦住。
   */
  const isReview = !fork && def.name === 'Review'
  if (isReview) {
    const rounds = countReviewRounds(history)
    if (rounds >= REVIEW_MAX_ROUNDS) {
      recordGuardEvent({ at: Date.now(), sessionId, turnId, kind: 'review-limit', detail: `已 ${rounds} 轮` })
      return {
        label,
        note: '',
        error: `评审已到 ${REVIEW_MAX_ROUNDS} 轮上限仍未收敛：把未解决的问题列给用户决定，不要继续派评审。`
      }
    }
  }
  /* #100 可选 `model`（"providerId:modelId"）：解析不到回落父轮并在结论前缀说明；未给不提示。 */
  const modelArg = typeof a.model === 'string' ? a.model.trim() : ''
  const resolvedModel = modelArg ? resolveModelRefOrNull(modelArg) : null
  const sameAsParent =
    !!resolvedModel && resolvedModel.providerId === model.providerId && resolvedModel.model === model.model
  const modelNote = modelArg
    ? resolvedModel
      ? sameAsParent
        ? '（同模型评审：指定的模型与父轮相同）\n'
        : ''
      : '（指定的评审模型不可用，已回落父轮模型：同模型评审）\n'
    : ''
  const note =
    (wantedAgent && !fork && !picked
      ? `（没有名为「${wantedAgent}」的子智能体，已改用通用子智能体 ${GENERAL_SUBAGENT.name} 完成。可选：${subagentSummaries()
          .map((x) => x.name)
          .join('、')}。）\n`
      : '') + modelNote
  if (!prompt) return { label, note, error: `派生子智能体「${label}」失败：缺少任务描述（prompt）。` }
  if (isReview) {
    recordGuardEvent({
      at: Date.now(),
      sessionId,
      turnId,
      kind: 'review-round',
      detail: `第 ${countReviewRounds(history) + 1} 轮；${
        modelArg ? (sameAsParent ? '同父轮模型' : resolvedModel ? '换模型' : '指定模型不可用已回落父轮') : '跟随父轮'
      }`
    })
  }
  const now = Date.now()
  return {
    label,
    note,
    rec: {
      id: newSubagentId(sessionId, tc.id),
      sessionId,
      agent: label,
      ...(modelArg ? { model: modelArg } : {}),
      description: typeof a.description === 'string' ? a.description.trim() : '',
      originToolId: tc.id,
      toolIds: [tc.id],
      workspaceRoot: ctx.workspaceRoot,
      system: fork ? system : buildSubagentSystem(def, { root: ctx.workspaceRoot, home: ctx.homeDir ?? null }),
      tools: fork ? tools : buildSubagentTools(def, personaId),
      // 普通子智能体只带本次任务描述，不继承父对话（避免上下文串味与预算膨胀）。
      // fork 继承的是父对话里模型看到的那部分（压缩过就从摘要起），不是完整记录。
      messages: fork
        ? buildForkHistory(modelMessages(history), tc.id, prompt)
        : [{ role: 'user', content: prompt }],
      createdAt: now,
      updatedAt: now
    }
  }
}

/**
 * 续聊一个已派出的子智能体（send_to_subagent）：读出它落盘的记录，把这条消息接到它自己的历史后面。
 * 工作目录若已变化（其系统提示词里写的仍是旧目录），在消息前讲明新的相对路径基准。
 */
function prepareContinueSubagent(
  run: LoopRun,
  tc: { id: string; args: unknown }
): { label: string; note: string; rec?: SubagentRecord; error?: string } {
  const { sessionId, ctx } = run.args
  const a = (tc.args ?? {}) as { to?: unknown; message?: unknown }
  const to = typeof a.to === 'string' ? a.to.trim() : ''
  const message = typeof a.message === 'string' ? a.message.trim() : ''
  const rec = to ? loadSubagent(sessionId, to) : undefined
  const label = rec?.agent || to || '子智能体'
  if (!to || !message)
    return { label, note: '', error: '续聊子智能体失败：需要 to（子智能体 ID）与 message。' }
  /*
   * 运行中收到的追加消息：**排队，不拒绝**（对标 Claude Code 的 SendMessage / Codex 的 followup_task：
   * 新消息先入队，在子智能体下一个工具边界交给它，共用同一份上下文）。
   *
   * ⚠️ 忙状态必须**先于**「记录不存在」判：两者不是同一件事，且顺序颠倒时最常发生的那种情况会被误报。
   * 子智能体在跑的时候记录本应可读（派出时会先落一次盘），但写盘失败或索引没落时它就是「在跑但读不到」；
   * 旧顺序先判 `!rec`，于是「正在后台运行」被报成「已不可用（已被清理）」——用户以为子智能体丢了。
   *
   * 三种结局的处置完全不同：排队（在跑）/ 直接续聊（空闲）/ 重新派发（真没有）。文案必须分开。
   */
  if (isSubagentBusy(sessionId, to)) {
    const q = enqueueFollowup(sessionId, to, { text: message })
    if ('error' in q) return { label, note: '', error: q.error }
    const where = [...backgroundSubagents.values()].some((b) => b.sessionId === sessionId && b.subagentId === to)
      ? '正在后台运行'
      : '正在处理上一条消息'
    // 走 note 而非 error：消息真的排上了，Task 卡不该标成失败（见 runSubagentCall 的 queued）。
    return {
      label,
      note: `已排队：子智能体 ${to} ${where}，这条消息会在它处理完当前这一步后交给它（不会打断它正在进行的工作）。等它这一轮结束会照常通知你。`
    }
  }
  if (!rec)
    return {
      label,
      note: '',
      error: `子智能体 ${to} 不存在（已被清理、所在轮次被删除，或 ID 有误），请用 run_subagent 重新派发。`
    }
  closeDanglingTail(rec.messages)
  const moved = rec.workspaceRoot !== ctx.workspaceRoot
  rec.messages.push({
    role: 'user',
    content: moved
      ? `（提示：当前工作目录已变为 ${ctx.workspaceRoot ?? `${ctx.homeDir ?? ''}（未挂载工作区，主对话角色的默认工作区）`}，相对路径以此为准。）\n${message}`
      : message
  })
  rec.workspaceRoot = ctx.workspaceRoot
  rec.toolIds.push(tc.id)
  return { label, note: '', rec }
}

/**
 * 把取到的追加消息拼成交给模型的一段文本；没有则 null（零开销、零行为变化）。
 * 措辞按「主智能体在子智能体运行中追加了要求」写：它要明白这是中途补的指令，且手上的活接着做、不必重头开始。
 */
function followupText(list: { text: string }[]): string | null {
  if (list.length === 0) return null
  const body = list.map((f) => f.text).join('\n\n---\n\n')
  return (
    '<运行中追加的消息>\n' +
    '主智能体在你工作的过程中又发来了下面这些内容。把手上正在进行的工作做完，然后按下面这些一并调整' +
    '（不要推翻已有的进度重新开始，也不要重复已经做完的部分）：\n\n' +
    body +
    '\n</运行中追加的消息>'
  )
}

/**
 * 在子智能体记录自己的历史上跑一次 runAgentLoop（新派出与续聊共用），把结果映射成交回父轮的结论。
 * 派生本身不设闸——子智能体的每一次嵌套工具调用仍在其 runAgentLoop 内照常过同一道闸门（无后门）。
 * 递归深度上限 1：子轮 allowSubagents=false，杜绝子派生子。结束后（含中止 / 出错）落盘并解除忙状态。
 * bg：后台运行——用它自己的取消控制器（不随本轮中止），事件以空 turnId 发出并盖 bg 戳。
 */
async function runSubagentLoop(
  run: LoopRun,
  rec: SubagentRecord,
  tc: { id: string },
  bg?: AbortController
): Promise<{ conclusion: string; isErr: boolean; aborted: boolean }> {
  const { turnId, sessionId, personaId, model, effort, ctx, controller, maxSteps, depth, interactive } = run.args
  const args = run.args
  const label = rec.agent
  // 结局在这里先占住，finally 还要往里补「有几条消息没赶上处理」——不能直接从 try 里 return。
  // 默认值等于「什么都没跑成」：只用于类型上闭合，正常路径上 try / catch 一定会覆盖它。
  let outcome: { conclusion: string; isErr: boolean; aborted: boolean } = {
    conclusion: `子智能体「${label}」未产生结论。`,
    isErr: true,
    aborted: false
  }
  try {
    const sub = await runAgentLoop({
      turnId: bg ? '' : turnId,
      sessionId,
      history: rec.messages,
      system: rec.system,
      tools: rec.tools,
      personaId,
      // 子智能体默认跟随父轮（继承本轮模型与思考等级）；#100 起派发时指定了 `model` 就按它跑，
      // 解析不到回落父轮（结论前缀已在 prepareNewSubagent 里说明）。
      model: rec.model ? (resolveModelRefOrNull(rec.model) ?? model) : model,
      effort,
      ctx: bg
        ? {
            workspaceRoot: ctx.workspaceRoot,
            // memoryScopeRoot 必须原样继承：子智能体与父会话在同一工作区，记忆根也该同一个；漏掉它，
            // 子智能体读不到项目记忆且不报错（见 ToolContext.memoryScopeRoot 注释）。
            memoryScopeRoot: ctx.memoryScopeRoot,
            homeDir: ctx.homeDir,
            memoryAccess: ctx.memoryAccess,
            signal: bg.signal
          }
        : ctx,
      controller: bg ?? controller,
      // 定时任务里派出的子智能体同受步数上限（主对话里为 undefined = 不限）。
      maxSteps,
      depth: depth + 1,
      // 跟随父轮：用户在场时照常过交互权限闸门；定时任务里同样无人值守（走 sealedDecision）。
      interactive,
      allowAskUser: false,
      allowSubagents: false,
      agentName: label,
      // 嵌套事件据此归入**本次调用**开出的那张 Task 卡（并行时唯一可靠依据）。
      parentToolId: tc.id,
      background: !!bg,
      // 子轮写入归到本次调用的 id（见 agent-loop.ts runGatedTool 的 owner），随父轮一起回滚。
      recorder: args.recorder,
      /*
       * 运行中收到的追加消息：在**工具边界**取出交给模型（见 agent-loop.ts 回灌处），不在流式输出中途插——
       * 那会打断正在进行的工具调用。每步都会带上，所以「一次攒了几条」也能先后被看到。
       */
      takeFollowups: () => followupText(takeFollowups(sessionId, rec.id))
    })
    const aborted = sub.stopReason === 'aborted'
    const degenerate = sub.stopReason === 'degenerate'
    const isErr = sub.stopReason === 'error' || aborted || degenerate
    const partial = sub.text.trim()
    // 中止时的 text 只是半截过程输出，不能当成结论交给模型——明确标注「未完成」，
    // 免得下一轮模型把它当作子任务的正式结果继续推进。输出陷入复读而停下的同理。
    const conclusion = aborted
      ? `子智能体「${label}」被用户中止，未完成。` + (partial ? `\n中止前的最近输出：\n${partial}` : '')
      : degenerate
        ? `子智能体「${label}」执行失败：${sub.errorMessage ?? degenerateMessage()}` +
          (partial ? `\n停止前的最近输出：\n${partial}` : '')
        : partial ||
        (isErr && sub.errorMessage
          ? `子智能体「${label}」执行失败：${sub.errorMessage}`
          : '（子智能体未产生文本结论。）')
    outcome = { conclusion, isErr, aborted }
  } catch (e) {
    outcome = {
      conclusion: `子智能体「${label}」执行出错：${(e as Error)?.message ?? String(e)}`,
      isErr: true,
      aborted: false
    }
  } finally {
    /*
     * 先取走残余的排队消息，再解除忙状态。本段是同步的，本来就无法被别的调用插进来；顺序上也把
     * 「先清忙 → 别人把它当空闲另起一轮 → 这条消息在新一轮里被取走」这条路径彻底排除，消息只归一处。
     */
    const missed = takeFollowups(sessionId, rec.id)
    closeDanglingTail(rec.messages)
    saveSubagent(rec)
    setSubagentBusy(sessionId, rec.id, false)
    /*
     * 收尾时队列里还剩消息：说明它们排进来时子智能体已经在收尾了，这一轮没机会看到。
     * 不能静默丢——明确告诉父轮「这几条没被处理」，它才知道要不要重发。
     */
    if (missed.length)
      outcome.conclusion +=
        `\n\n[注意] 你在它收尾时又发来 ${missed.length} 条消息，这一轮已经来不及处理，它们没有被执行：\n` +
        missed.map((f) => `· ${f.text}`).join('\n') +
        '\n请用 send_to_subagent 重新发给它（它现在空闲，会立刻开始处理）。'
  }
  return outcome
}

/**
 * 跑一次 Gatekeeper 评审（#130 第 5 条）：**与 `run_subagent` 走同一套子轮编排**（`runAgentLoop` → `runTurn`
 * 的同一套模型请求，绝不自己拼 `streamChat`）。
 *
 * 与普通子智能体的区别：
 * - 记录**不落盘**（不调 `saveSubagent`）、**不占**子智能体 busy 槽、**不发**任何对话事件（`turnId: ''` 且
 *   事件由 `runAgentLoop` 按子轮丢弃，`bg: true`）——它是一次内部评审，不是对话里的 Task 卡；
 * - 工具表固定为空（`tools: []`），单轮；
 * - 只跑一轮：`maxSteps: 1`，模型若仍调工具则由 `runAgentLoop` 按截断收尾；
 * - 无追加消息 / 无通知 / 不接 `recorder`（不写检查点）。
 * 超时由调用方（`quality-guard.runGatekeeper`）的 `withTimeout` 兜住；这里不自己计时（同一套控制器）。
 */
export async function runGatekeeperReview(input: {
  sessionId: string
  turnId: string
  /** 评审用的模型（`resolveModelRefOrNull` 解析后的结果；没配 / 不可用时传父轮模型）。 */
  model: ChatModelConfig
  personaId: string
  ctx: ToolContext
  controller: AbortController
  /** reasoning-blind 评审包（用户消息 + 工具调用名与参数 + 溯源摘要）。 */
  brief: string
  /** 工作目录（子智能体系统提示词里的路径基准）。 */
  dir: { root: string | null; home: string | null }
  /** 评审者定义（`subagents.ts` 的 GATEKEEPER_SUBAGENT）。 */
  def: SubagentDef
}): Promise<{ text: string; isErr: boolean; error?: string }> {
  const history: Message[] = [{ role: 'user', content: input.brief }]
  const sub = await runAgentLoop({
    turnId: '',
    sessionId: input.sessionId,
    history,
    system: buildSubagentSystem(input.def, input.dir),
    tools: [],
    personaId: input.personaId,
    model: input.model,
    ctx: { ...input.ctx, signal: input.controller.signal },
    controller: input.controller,
    maxSteps: 1,
    depth: 1,
    interactive: false,
    allowAskUser: false,
    allowSubagents: false,
    agentName: input.def.name,
    background: true
  })
  const aborted = sub.stopReason === 'aborted'
  const isErr = sub.stopReason === 'error' || aborted || sub.stopReason === 'degenerate'
  return {
    text: sub.text.trim(),
    isErr,
    ...(isErr ? { error: sub.errorMessage ?? (aborted ? '评审被中止' : '评审模型调用失败') } : {})
  }
}

/**
 * 执行一次 run_subagent / send_to_subagent，只把结论文本交回父轮；任何解析/执行失败都捕获成结论，
 * 父轮继续，绝不整轮失败。结论末尾附子智能体 ID，供模型之后用 send_to_subagent 找回它。
 * **可并发调用**：完成即定格自己那张 Task 卡（按调用 id 归属，与完成先后无关）。
 */
export async function runSubagentCall(
  run: LoopRun,
  tc: { id: string; name: string; args: unknown }
): Promise<{ conclusion: string; isErr: boolean }> {
  const { turnId, sessionId } = run.args
  const args = run.args
  const { evMeta } = run
  const prep =
    tc.name === 'send_to_subagent' ? prepareContinueSubagent(run, tc) : prepareNewSubagent(run, tc)
  // 默认后台（定时任务与成员会话一律前台，见 runsInBackground）。
  if (prep.rec && runsInBackground(run, tc.args)) return launchBackgroundSubagent(run, tc, prep.rec, prep.note)
  let conclusion: string
  let isErr = true
  let aborted = false
  // 这次调用只是把消息排进了运行中子智能体的队列（没有真的开跑）——界面上不该显示成「已完成」。
  let queued = false
  if (prep.rec) {
    // 同步占住（首个 await 之前）：同一步里对同一子智能体的第二条消息会在准备阶段排进队列。
    setSubagentBusy(sessionId, prep.rec.id, true)
    // 前台同样先落一次盘：理由同 launchBackgroundSubagent（续聊要能读到记录，不能等 finally）。
    saveSubagent(prep.rec)
    const r = await runSubagentLoop(run, prep.rec, tc)
    conclusion =
      prep.note +
      r.conclusion +
      `\n\n[子智能体 ID：${prep.rec.id}——用 send_to_subagent 发消息可让它在保留上下文的基础上继续]`
    isErr = r.isErr
    aborted = r.aborted
  } else {
    conclusion = prep.note + (prep.error ?? '')
    /*
     * 排队成功不是失败：那种调用没有 rec（不在这里跑），note 带着「已排队」的说明回来、error 为空。
     * 若照旧把 isErr 留 true，Task 卡会打一个「未完成」——明明消息已经排上了。
     */
    isErr = !!prep.error
    queued = !prep.error
  }

  // 摘要只写结局：界面上它紧挨着子智能体的名称显示，再带上名称就重复了。
  const subSummary = queued ? '已排队' : aborted ? '已中止' : isErr ? '未完成' : '已完成'
  if (!queued) args.onToolSummary?.(tc.id, subSummary)
  // 父轮（depth 0）事件不盖戳：run_subagent 这张卡本身即 Task 卡的「壳」，
  // 其内部嵌套事件已在递归调用里各自盖了 depth+parent 戳并折叠进来。
  emit(turnId, sessionId, {
    type: 'tool_result',
    id: tc.id,
    name: tc.name,
    summary: subSummary,
    isError: isErr,
    ...(evMeta ?? {})
  })
  return { conclusion, isErr }
}

/**
 * 后台派出（默认；见 runsInBackground）：子智能体在自己的取消控制器下开跑，本次调用立即带着「已在后台启动」交回
 * 父轮；Task 卡保持运行中，嵌套事件照常收进卡里。它结束时定格 Task 卡、写边车，并把结论排进通知队列——
 * 主智能体正忙就在下一步带上，空闲就自动起一轮（见 wakeForNotices）。
 */
function launchBackgroundSubagent(
  run: LoopRun,
  tc: { id: string; name: string; args: unknown },
  rec: SubagentRecord,
  note: string
): { conclusion: string; isErr: boolean } {
  const { turnId, sessionId, model } = run.args
  const label = rec.agent
  const own = (tc.args as { description?: unknown } | null)?.description
  const title = (typeof own === 'string' && own.trim()) || rec.description || label
  const bg = new AbortController()
  // 派发它的这一轮是手机端发起的：它结束后起的那一轮同样按手机端算（回复推到手机，桌面不弹提醒）。
  const fromRemoteTurn = remoteTurns.has(turnId)
  const entry: BackgroundSubagent = {
    sessionId,
    subagentId: rec.id,
    controller: bg,
    silent: false,
    stoppedByUser: false,
    group: turnId
  }
  setSubagentBusy(sessionId, rec.id, true)
  /*
   * 先落一次盘，再开跑：`send_to_subagent` 续聊要 `loadSubagent` 读记录与索引，而 finally 里的那次 save
   * 要等它跑完。不在这里存，整个运行期间索引里都没有这条 → 续聊会读到 undefined（见 prepareContinueSubagent
   * 的顺序说明）。写的是同一个 rec 对象，运行中累积的 messages / toolIds 都在它身上，finally 再存一次
   * 不会把中间状态冲掉。
   */
  saveSubagent(rec)
  backgroundSubagents.set(tc.id, entry)
  setBackgroundState(sessionId, tc.id, 'running', '后台运行中')
  // 手机端 plus_chat_bg 快照据此重算（见 remote/web/chat-bg.ts）：任务开始。
  publishBackgroundChanged(sessionId)
  void runSubagentLoop(run, rec, tc, bg)
    .then((r) => {
      backgroundSubagents.delete(tc.id)
      // 手机端 plus_chat_bg 快照据此重算：任务结束（成功 / 失败 / 被停止都在这条路）。
      publishBackgroundChanged(sessionId)
      // 它开的后台网页同回合结束一样计时（用户停止的不会自动起轮，见下）
      markBrowserTurnEnded(sessionId)
      // 同组（同一轮派出）还有在跑的：交给最后结束的那一个唤醒主智能体，一并汇总（见下）。
      const othersPending = [...backgroundSubagents.values()].some((b) => b.group === entry.group)
      if (entry.silent) {
        if (!othersPending) bgGroupsWaiting.delete(entry.group)
        // 所在轮次 / 会话已被删：它刚落盘的记录同样作废（删除那一刻它还在跑，剪枝跳过了它）。
        // 退出途中被中止的不算，记录留着，重启后仍可续聊。
        if (!shuttingDown) {
          const s = getSession(sessionId)
          if (s) pruneSubagents(sessionId, new Set(turnToolIds(s.messages).flat()))
          else removeSessionSubagents(sessionId)
        }
        return
      }
      const stopped = entry.stoppedByUser
      // 摘要只写结局（界面上紧挨着子智能体名称显示）；通知标题另写全称。
      const summary = stopped ? '已停止' : r.isErr ? '未完成' : '已完成'
      setBackgroundState(sessionId, tc.id, r.isErr ? 'error' : 'ok', summary)
      emit('', sessionId, { type: 'tool_result', id: tc.id, name: tc.name, summary, isError: r.isErr, bg: true })
      const status = stopped ? '已被用户停止' : r.isErr ? '未完成' : '已完成'
      // 同一轮派出的后台子智能体是一组，等最后一个结束才唤醒主智能体一次、一并汇总（对话里不会一个结论起一轮）。
      // 先结束的通知照常排队：主智能体正忙就随下一步带上，空闲就等着。用户亲手停的单独不唤醒，但同组已有
      // 结论在等它时照样唤醒（不然那几项的结论就没人处理了）。同成员的汇总组，见 reportMemberTurn。
      let wake = false
      if (othersPending) {
        if (!stopped) bgGroupsWaiting.add(entry.group)
      } else {
        wake = !stopped || bgGroupsWaiting.has(entry.group)
        bgGroupsWaiting.delete(entry.group)
      }
      enqueueNotice(sessionId, {
        toolUseId: tc.id,
        headline: `后台子智能体「${title}」${status}`,
        body: [
          '<后台子智能体通知>',
          `子智能体：${label}（ID：${rec.id}）`,
          `任务：${title}`,
          `状态：${status}`,
          '结论：',
          r.conclusion,
          `（用 send_to_subagent 给 ${rec.id} 发消息可让它在保留上下文的基础上继续。）`,
          '</后台子智能体通知>'
        ].join('\n'),
        wake,
        model,
        remote: fromRemoteTurn,
        subagent: stopped ? 'stopped' : r.isErr ? 'failed' : 'done'
      })
    })
    .catch((e) => console.warn('[subagents] 后台子智能体收尾失败：', e))
  return {
    conclusion:
      note +
      `子智能体「${label}」已在后台启动（ID：${rec.id}）。它结束后系统会自动通知你（这一轮派出的几个会等全部结束再一起通知），` +
      '届时再据结论继续；在此之前不要轮询、等待或查看它的进度：接着做不依赖它结论的事；没有的话简短告诉用户交给了子智能体在查什么，结束这一轮等通知。',
    isErr: false
  }
}
