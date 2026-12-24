import type { ChatStreamEvent } from '../../../../shared/chat-protocol'
import type { PlusChatBgTask } from '../../../../shared/remote-web-plus'
import { toolCommandOf } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { backgroundSubagents } from '../../chat-state'
import { getSession } from '../../chat-store'
import { getSubagentMeta, subagentIdFor } from '../../subagent-store'

/**
 * 手机端 plus 扩展：某会话的后台子智能体（#121 阶段 3，`plus_chat_bg`）。
 *
 * 数据源与电脑端的 Task 卡 / 后台胶囊同一份，不另记状态：
 * - 名单与终态：会话边车 `StoredSession.background`（键 = 开出它的 run_subagent / send_to_subagent 调用 id，值 running / ok / error）；
 * - 是否还在跑：运行表 `backgroundSubagents`（实时）；边车写 running 但已不在运行表 = 进程退出过 / 已被中止，按 `running:false` 下发；
 * - `agent` / `title`：子智能体记录（`getSubagentMeta`，`title` 取派发时的 description，没有则回落 agent）；记录被清理了就从
 *   该调用的入参里取（续聊卡的 `to` → 原记录）；
 * - `step`：**只在运行中有**，来自后台事件（`bg: true` 的 tool_call / tool_result，`parent` = 任务 id）——子智能体的内部
 *   步骤不落盘，重连后只能从「还没有步骤」重新攒（与电脑端一致：重载后只剩结论）。
 *
 * 帧是**整份快照**（`list` 为空数组 = 没有后台任务），状态变化才广播，按 `JSON.stringify(list)` 指纹去重。
 * 与 `plus_chat_todos` / `plus_chat_inserts` 同口径：广播给所有已认证连接（帧自带 sid，手机按 sid 取用）。
 */

type BgFrame = Extract<WebServerFrame, { t: 'plus_chat_bg' }>

/** 某会话的一个后台任务的静态信息（`agent` / `title`）：从子智能体记录或调用入参取，取不到给空串。 */
function taskInfo(sid: string, toolUseId: string): { agent: string; title: string } {
  const s = getSession(sid)
  if (!s) return { agent: '', title: '' }
  let name = ''
  let input: { agent?: unknown; description?: unknown; to?: unknown } = {}
  for (const m of s.messages) {
    if (typeof m.content === 'string') continue
    for (const p of m.content) {
      if (p.type !== 'tool_use' || p.id !== toolUseId) continue
      name = p.name
      input = (p.input ?? {}) as typeof input
    }
  }
  // 续聊（send_to_subagent）：记录挂在 `to` 那个子智能体上，标题优先本次的 description、没有就沿用原标题。
  const recordId = name === 'send_to_subagent' && typeof input?.to === 'string' ? input.to.trim() : subagentIdFor(toolUseId)
  const meta = recordId ? getSubagentMeta(sid, recordId) : undefined
  const own = typeof input?.description === 'string' ? input.description.trim() : ''
  const rawAgent = typeof input?.agent === 'string' ? input.agent.trim() : ''
  const agent = meta?.agent || rawAgent
  const title = own || (name === 'send_to_subagent' ? meta?.description ?? '' : '') || agent
  return { agent, title }
}

/** 后台子智能体当前这一步的一行说明：有命令给命令，否则「工具名 + 文件路径」（没有路径就只有工具名）。 */
function stepLabel(name: string, args: unknown): string {
  const cmd = toolCommandOf(args)
  if (cmd) return cmd
  const p = args && typeof args === 'object' ? (args as { path?: unknown }).path : undefined
  return typeof p === 'string' && p.trim() ? `${name} ${p.trim()}` : name
}

export class ChatBgHub {
  /** 会话 id → 上次发出的快照指纹。 */
  private readonly last = new Map<string, string>()
  /** 会话 id → 任务 id → 当前步骤（只在运行中有；任务结束即删）。 */
  private readonly steps = new Map<string, Map<string, string>>()
  /** `sid\0任务 id` → 静态信息（agent / title）：任务生命周期内不变，算一次就够。 */
  private readonly info = new Map<string, { agent: string; title: string }>()

  constructor(private readonly broadcast: (frame: BgFrame) => void) {}

  /** 某会话当前的后台任务快照（含已结束的，按派发先后）。 */
  snapshot(sid: string): PlusChatBgTask[] {
    const states = getSession(sid)?.background ?? {}
    const ids = Object.keys(states)
    // 刚派出、边车还没来得及写入的（极端竞态）也补进来，免得手机漏掉一个在跑的任务。
    for (const [id, b] of backgroundSubagents) if (b.sessionId === sid && !ids.includes(id)) ids.push(id)
    const steps = this.steps.get(sid)
    const out: PlusChatBgTask[] = []
    for (const id of ids) {
      const live = backgroundSubagents.get(id)
      const running = !!live && live.sessionId === sid
      const info = this.infoOf(sid, id)
      const step = running ? steps?.get(id) : undefined
      out.push({ id, agent: info.agent, title: info.title, running, ...(step ? { step } : {}) })
    }
    return out
  }

  /**
   * 直发（sendBgTo）用：返回当前快照，并把指纹记为「已经给这条连接发过」——之后 refresh 遇到相同内容不再广播。
   */
  take(sid: string): PlusChatBgTask[] {
    const list = this.snapshot(sid)
    this.last.set(sid, JSON.stringify(list))
    return list
  }

  /**
   * 重算某会话的快照：与上次发出的不同才广播 `plus_chat_bg`。返回是否真的发了帧。
   * 会话已经删了（`forget` 之后还有后台子智能体收尾 / 边车晚到）直接返回 false：不向连接广播一个已删会话的空快照。
   */
  refresh(sid: string): boolean {
    if (!getSession(sid)) return false
    const list = this.snapshot(sid)
    // 结束了的任务不再留步骤（任务结束即删；列表里只对 running 的带 step）。
    const mine = this.steps.get(sid)
    if (mine) {
      const running = new Set(list.filter((t) => t.running).map((t) => t.id))
      for (const id of [...mine.keys()]) if (!running.has(id)) mine.delete(id)
      if (!mine.size) this.steps.delete(sid)
    }
    const sig = JSON.stringify(list)
    if (this.last.get(sid) === sig) return false
    this.last.set(sid, sig)
    this.broadcast({ t: 'plus_chat_bg', sid, list })
    return true
  }

  /**
   * 后台事件 → 当前步骤：`tool_call` 记下这一步在做什么、`tool_result` 清掉（等下一步）。只有带 `bg` 与 `parent`
   * 的（子智能体的内部工具调用，`parent` = 任务 id）才算；结束时的壳结果（无 parent）与主消息流事件都不动。
   * 步骤变了才 refresh（返回是否发了帧）。
   */
  onEvent(sid: string, ev: ChatStreamEvent): boolean {
    if (ev.type !== 'tool_call' && ev.type !== 'tool_result') return false
    if (!ev.bg || !ev.parent) return false
    const next = ev.type === 'tool_call' ? stepLabel(ev.name, ev.args) : undefined
    const mine = this.steps.get(sid) ?? new Map<string, string>()
    const prev = mine.get(ev.parent)
    if (prev === next) return false
    if (next === undefined) mine.delete(ev.parent)
    else mine.set(ev.parent, next)
    if (mine.size) this.steps.set(sid, mine)
    else this.steps.delete(sid)
    return this.refresh(sid)
  }

  /** 会话被删：忘掉它的指纹、步骤与静态信息。 */
  forget(sid: string): void {
    this.last.delete(sid)
    this.steps.delete(sid)
    for (const k of [...this.info.keys()]) if (k.startsWith(`${sid}\u0000`)) this.info.delete(k)
  }

  clear(): void {
    this.last.clear()
    this.steps.clear()
    this.info.clear()
  }

  private infoOf(sid: string, id: string): { agent: string; title: string } {
    const key = `${sid}\u0000${id}`
    const hit = this.info.get(key)
    if (hit) return hit
    const v = taskInfo(sid, id)
    this.info.set(key, v)
    return v
  }
}
