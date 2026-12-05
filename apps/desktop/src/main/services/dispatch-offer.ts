import type { ToolSpec } from '../providers/types'
import type { DispatchOutcome } from './chat-state'
import { isSeedMessage } from './chat-seed'
import type { Message } from '../providers/types'

/**
 * offer_dispatch：模型**提议**把当前讨论的这件事派出去，另开一条会话带着结论去干。
 *
 * ## 这是「提议」，不是「建」
 *
 * 用户原话：「提一句，可以弹按钮，复用已有那个表单呗」+「我说派才真派」。
 * 所以模型能做的只有一件事：让界面弹一张确认卡。**用户不点按钮就不会建任何会话**——
 * 模型既拿不到建会话的能力，也拿不到新会话的 id 直到用户确认。
 *
 * 这条边界不是形式上的：让模型能自己起会话等于让它能无限复制上下文、绕过「谁来派」的决定权，
 * 而派发本身是「这活归谁干」的产品决定，属于用户。
 *
 * ## 两个入口的区别（别合并）
 *
 * - 输入框旁「＋ 新工作区」：用户主动点，**直接开**空白会话，不弹此卡（AC6「随时开」）；
 * - 本工具 + 这张卡：模型提议，用户确认后**带着讨论结论**开新会话（AC4）。
 *
 * ## 只在交互式主轮提供
 *
 * 子智能体与定时任务（密封无头执行）没有用户在场可确认，工具表里不给它们
 * （见 tool-catalog.ts 的 `subagent: false, unattended: false`）。工具循环另有兜底提示。
 */

export const OFFER_DISPATCH_TOOL = 'offer_dispatch'

export function buildOfferDispatchTool(): ToolSpec {
  return {
    name: OFFER_DISPATCH_TOOL,
    description:
      '提议把当前讨论的这件事派出去，另开一条新对话带着这段讨论的结论去独立完成。界面会弹一张确认卡，用户点「建好并进去」才真的新建；点「先不用」就什么都不发生。' +
      '什么时候用：讨论已经收敛出明确的结论、而这件事可以独立去做时（用户说「那你去办吧」「这个单独做掉」「另开一个做」之类）。' +
      '什么时候不用：还在讨论、还没想清楚、或用户明显要你在这里接着做时——不要用。' +
      '**你自己不能新建对话**：只能提议。调用后不要接着假装已经开始做了，等结果回来再说话。' +
      '用户点「先不用」后不要再重复提议同一件事。',
    inputSchema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description:
            '提议的理由，一句话，会作为加粗问句显示在卡片上，如「把导出改成流式写入，另开一个做？」。说清要去做的是什么事。'
        },
        hint: {
          type: 'string',
          description:
            '可选的一行补充说明，灰色小字显示在卡片上，如「会带上这次讨论的 6 条结论」。没有就省略或传空串。'
        }
      },
      required: ['summary']
    }
  }
}

/** 用户点「先不用」过之后，本会话不再为同一件事重复弹卡。 */
const declined = new Set<string>()

/** 记下「用户拒绝过提议派发」：同一条会话不再弹卡（用户随时可以自己点输入框旁的按钮）。 */
export function markDispatchDeclined(sessionId: string): void {
  declined.add(sessionId)
}

/**
 * 剥掉失败原因末尾的句末标点，让模板自己补那一个句号。
 *
 * ## 为什么必须有
 *
 * 失败原因来自几处，格式不统一：
 * - `checkWorkspaceFree` / `occupancy` 的文案自带「。」（「…只能归一个会话使用。」）
 * - 界面侧的「磁盘写不动」这类可能带「.」，也可能什么都不带
 *
 * 模板写成 `派发没有成功：${reason}。这件事…`，遇到自带句号的来源就拼出
 * 「一个工作区只能归一个会话使用。。这件事」——两个句号连排。剥掉末尾标点再拼，
 * 无论来源带不带、带中文「。」还是英文「.」，结果都只有一个句号。
 *
 * 只在**末尾**剥：原因文本中间可能含句号（一句话里两个短句），不动它。
 */
function trimTrailingStop(s: string): string {
  return s.trim().replace(/[.。]+$/, '')
}

/**
 * 失败原因的展示文本：剥掉末尾句号后仍为空时，给一句中性说明。
 *
 * 为什么不能直接拼空串：`派发没有成功：。这件事…` 读起来是「原因缺失」的样子，
 * 模型会以为工具出错了，而实际上原因只是没被带回来（界面侧 `reason` 只传了个标点、
 * 或某个新来源的文案全是标点）。给一句「界面没有说明原因」，模型就知道该接着干，
 * 不该反复追问。
 */
function failureReasonText(reason: string): string {
  return trimTrailingStop(reason) || '界面没有说明原因'
}

/**
 * 校验界面回传的新会话：它是不是**这次派发**建的、有没有带上讨论结论。
 *
 * 抽成纯函数（只吃 `getSession` 的结果与提议时刻）是为了能单独验：审查报的 LOW 正是
 * 「只要会话存在就放行」，这种缺陷在集成层面很难造出来，必须能直接喂样本测。
 *
 * 四态见 `DispatchOutcome`。判定顺序：
 * 1. 界面带回了 `reason`（它自己建会话失败）→ 就是 `failed`，直接采信它的原因，不去猜；
 * 2. 没有 id、也没有 `reason` → 用户主动点了「先不用」→ `declined`；
 * 3. 有 id → 逐项核（存在 / 晚于提议 / 带结论），任一项不过都是 `failed`。
 *
 * 第 3 项有一个合法例外：用户在卡上把条目全取消了，`chat:create-session` 就不再写 seed
 * 消息（`picked.items.length === 0` 时不写）。那是用户自己的选择，不是回执造假，
 * 所以空会话放行，但要告诉模型「那边是空白起点」。有别的消息却没有 seed = 回执对不上。
 */
export function verifyDispatchSession(p: {
  raw: string
  /** 界面带回的失败原因（建会话本身失败时）。空串/缺省 = 界面没说失败。 */
  reason?: string
  askedAt: number
  found: { createdAt: number; messages: Message[] } | undefined
}): DispatchOutcome {
  const id = p.raw.trim()
  const why = (p.reason ?? '').trim()
  // 界面已经说清「我尝试建了但没建成」：这是最权威的信息，别再拿 id 去猜。
  if (!id && why) return { ok: 'failed', reason: why }
  if (!id) return { ok: 'declined' }
  if (!p.found) return { ok: 'failed', reason: '界面回传的会话不存在（可能刚被删掉了）' }
  // 拿旧会话顶替：ad hoc 任选一条已存在会话，逐字节都通不过这一条。
  if (p.found.createdAt < p.askedAt)
    return { ok: 'failed', reason: '界面回传的会话在提议之前就存在了，不是这次派发建的' }
  const empty = p.found.messages.length === 0
  const first = p.found.messages[0]
  if (!empty && !(first && isSeedMessage(first)))
    return { ok: 'failed', reason: '界面回传的会话没有带这次讨论的结论' }
  return { ok: 'dispatched', newSessionId: id }
}

/**
 * 执行一次 offer_dispatch：弹卡等用户处置。
 *
 * 四态回灌（见 `DispatchOutcome`），**四种文案各不相同**——模型靠这些话判断下一步：
 * - `dispatched` → 告诉它新会话 id，活已经分出去；
 * - `declined`   → 用户点了「先不用」，是**用户的决定**，记进 declined（后续不再弹卡）；
 * - `failed`     → 界面建会话失败或回执不合格，是**技术问题**，说清原因、要求继续干，不记 declined；
 * - `aborted`    → 这一轮被中止，既不是拒绝也不是失败，直接停手，不记 declined。
 */
export async function runOfferDispatchTool(p: {
  args: unknown
  sessionId: string
  request: (summary: string, hint: string) => Promise<DispatchOutcome>
  aborted: () => boolean
}): Promise<{ content: string; isError: boolean; summary: string }> {
  if (declined.has(p.sessionId))
    return {
      content:
        '用户刚才已经说过「先不用」了，不要再提议派发。请直接在**当前这条对话**里继续：需要用户自己派的时候他会点输入框旁的按钮。',
      isError: false,
      summary: '已提议过'
    }

  const a = (p.args ?? {}) as { summary?: unknown; hint?: unknown }
  const summary = typeof a.summary === 'string' ? a.summary.trim().slice(0, 200) : ''
  const hint = typeof a.hint === 'string' ? a.hint.trim().slice(0, 200) : ''
  if (!summary)
    // 没有理由就没法显示成问句，卡会变成「要不要派？」这种空话。让模型补一句。
    return {
      content: 'summary 不能为空：请用一句话说明要把什么派出去（它会作为卡片上的问句显示）。',
      isError: true,
      summary: '缺少 summary'
    }

  const outcome = await p.request(summary, hint)
  // `aborted` 优先于 outcome：中止时 releasePending 已把它解成 aborted，但真实的中止信号
  // 也可能先于 resolve 到达（控制器已 abort 而 pending 还没被解）。两种都按中止处置。
  // 不记 declined：中止不是用户的表态，下一轮还能再提议。
  if (p.aborted() || outcome.ok === 'aborted')
    return { content: '已中止。', isError: true, summary: '已中止' }

  if (outcome.ok === 'failed')
    // 不是模型的错、也不是用户的拒绝：如实说明，并要求它接着干。**不记 declined**——
    // 这是技术故障，用户可能马上重试。
    //
    // `reason` 末尾的句号先剥掉再拼模板：各来源的格式不统一——`checkWorkspaceFree` 给的是
    // 「…一个工作区只能归一个会话使用。」（带「。」），界面侧「磁盘写不动」这类可能带「.」、
    // 也可能什么都不带。模板自己在句末补「。」，不剥就会拼出「使用。。这件事」这种双句号。
    return {
      content: `派发没有成功：${failureReasonText(outcome.reason)}。这件事仍留在当前对话里，请**接着在这里继续做**；不需要重复调用 offer_dispatch（用户想派的话会自己点输入框旁的按钮）。`,
      isError: false,
      summary: '派发未成功'
    }

  if (outcome.ok === 'declined') {
    markDispatchDeclined(p.sessionId)
    return {
      content:
        '用户选择了「先不用」，没有新建对话，这件事仍留在这里。请**接着在当前这条对话里继续**（不要重复提议派发，也不要假装已经派出去了）。',
      isError: false,
      summary: '先不用'
    }
  }
  return {
    content: `用户已确认派发，新对话是 ${outcome.newSessionId}（已带上这次讨论的结论）。这件事交给那边去做：不要在这里重复执行同一件事；用户会在新对话里给它安排后续。你可以用一句话说明已经派出去了。`,
    isError: false,
    summary: '已派发'
  }
}
