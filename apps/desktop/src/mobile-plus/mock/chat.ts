import type { PendingInsertInfo, RewindMode, RewindTurnStat, TodoItem, TodoState } from '../../shared/chat-protocol'
import type { WebDelivered, WebMessage } from '../../shared/remote-web'
import { applyStreamDelta, emptyDraft, type ChatStreamDelta, type StreamDraft } from '../features/chat/stream-draft'
import type { PlusChatActApi, PlusChatActError, PlusChatActOutcome, PlusChatBgTask, PlusChatLive } from '../plus-types'
import { t } from '../strings'
import { MOCK_BG, MOCK_BLOCKS_SID, MOCK_REWIND, MOCK_STREAM, MOCK_TODO } from './data'

/**
 * #121 mock 的实时会话状态（`?mock=1` 预览用）：流式草稿 / 待办清单 / 会话动作（`plus_chat_act` 七动作）。
 *
 * mock 不发协议帧（`plus` 是直接注入 `App` 的 `PlusSource`），但**流式草稿走的是与真实连接同一份模型**
 * （`features/chat/stream-draft.ts` 的 `applyStreamDelta`）：发一条消息后按 `MOCK_STREAM` 的思考 / 工具 / 正文
 * 分片逐帧推进，界面因此能走查逐字追加、工具块整帧替换、按显示档位显隐与待办胶囊。
 * 会话动作在内存里改 mock 的历史（删轮 / 回滚 / 压缩），成功后由 `host.sync(sid)` 把最新历史帧推给 App。
 */

export interface MockChatHost {
  history(sid: string): WebMessage[]
  setHistory(sid: string, list: WebMessage[]): void
  session(sid: string): { busy?: boolean } | undefined
  /** 一轮流式结束：把最终回复落进历史并清掉会话的 busy（再推历史 / 会话帧）。 */
  endTurn(sid: string, text: string): void
  /** 改写了历史 / 会话：推最新历史与会话帧。 */
  sync(sid: string): void
  /** 插入消息送达（这一轮收尾时）：按发送顺序补进对话记录，与主进程「下一步才看到」的时机一致。 */
  appendUser?(sid: string, text: string, files?: string[]): void
  /** 回合被停止 / 出错：未送达的插入合并后退回输入框（对应真实连接的 `plus_chat_returned`）。 */
  returned?(sid: string, text: string, attachments: string[]): void
  notify(): void
}

/** 轮区间：第 k 轮从第 k 条用户消息起，到下一条用户消息之前（与主进程 `turnRanges` 同口径，0 基）。 */
function turnRanges(messages: WebMessage[]): { from: number; to: number }[] {
  const starts: number[] = []
  messages.forEach((m, i) => {
    if (m.role === 'user') starts.push(i)
  })
  return starts.map((from, k) => ({ from, to: k + 1 < starts.length ? starts[k + 1] : messages.length }))
}

const isTurn = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isMode = (v: unknown): v is RewindMode => v === 'both' || v === 'conversation' || v === 'code'

/** 一轮对应的 mock 回滚预览（按轮号取模，保证每一轮都有样例可看）。 */
function previewOf(turn: number): { files: (typeof MOCK_REWIND)['files'][number]; commands: string[] } {
  return {
    files: MOCK_REWIND.files[turn % MOCK_REWIND.files.length],
    commands: MOCK_REWIND.commands[turn % MOCK_REWIND.commands.length]
  }
}

function statOf(turn: number): RewindTurnStat {
  const { files, commands } = previewOf(turn)
  const active = files.filter((f) => f.action !== 'none')
  return {
    turn,
    fileCount: new Set(active.map((f) => f.rel)).size,
    added: active.reduce((n, f) => n + (f.added ?? 0), 0),
    removed: active.reduce((n, f) => n + (f.removed ?? 0), 0),
    approx: active.some((f) => f.approx === true),
    hasExec: commands.length > 0
  }
}

const fail = (error: PlusChatActError, message: string): PlusChatActOutcome => ({ ok: false, error, message })
const ok = (k: Extract<PlusChatActOutcome, { ok: true }>['k'], data: unknown): PlusChatActOutcome => ({ ok: true, k, data })

/** 待办清单按进度改写：前 done 项已完成、下一项进行中、其余待办；全完成 → 清单收起（active: null）。 */
function progressTodo(done: number): TodoState {
  const base = MOCK_TODO.active
  if (!base) return { active: null }
  const items: TodoItem[] = base.items.map((it, i) => ({
    ...it,
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending'
  }))
  if (done >= items.length) return { active: null }
  return { active: { ...base, items, updatedAt: Date.now() } }
}

export function createMockChat(host: MockChatHost): {
  live(sid: string): PlusChatLive
  act: PlusChatActApi
  /**
   * 开始一轮 mock 流式回复；`insert` = 发送时会话正忙（同时记成待送达插入，供「撤回」取回），
   * `files` = 附件（uid + 文件名；#286 撤回时把 uid 原样还回去）。
   */
  stream(sid: string, text: string, insert: boolean, files?: { uid: string; name: string }[]): void
  /** 停止这一轮的模拟（用户点了停止 / 会话被删）：清掉草稿与待办。 */
  stop(sid: string): void
} {
  const drafts = new Map<string, StreamDraft>()
  const todos = new Map<string, TodoState>()
  /** 待送达的插入消息（文字 + 附件 uid / 文件名，撤回时带 uid 原样返回；对应真实连接的 `plus_chat_inserts` 快照）。 */
  const pending = new Map<string, { text: string; attachments: { uid: string; name: string }[] }[]>()
  /** 上次回滚前的历史快照（「撤销上次回滚」用）。 */
  const undo = new Map<string, WebMessage[]>()
  /** #121 阶段 3 每会话的后台任务（mock 的 `plus_chat_bg` 整份快照等价物）：只给演示会话预置，停止后改列表。 */
  const bg = new Map<string, PlusChatBgTask[]>([[MOCK_BLOCKS_SID, MOCK_BG.map((x) => ({ ...x }))]])
  const timers = new Map<string, number[]>()
  let seq = 0

  const clearTimers = (sid: string): void => {
    for (const id of timers.get(sid) ?? []) window.clearTimeout(id)
    timers.delete(sid)
  }

  const pendingOf = (sid: string): PendingInsertInfo[] =>
    (pending.get(sid) ?? []).map((x) => ({ text: x.text, attachments: x.attachments.map((a) => a.name) }))

  const setTodo = (sid: string, state: TodoState): void => {
    todos.set(sid, state)
    host.notify()
  }

  /** 停止 / 出错：待送达的插入合并后退回输入框（同主进程 `flushInserts` 的 giveBack）。 */
  const stop = (sid: string): void => {
    clearTimers(sid)
    const hadDraft = drafts.delete(sid)
    const hadTodo = todos.delete(sid)
    const queue = pending.get(sid)
    if (queue?.length) {
      pending.delete(sid)
      host.returned?.(
        sid,
        queue
          .map((x) => x.text)
          .filter(Boolean)
          .join('\n\n'),
        queue.flatMap((x) => x.attachments.map((a) => a.name))
      )
    }
    if (hadDraft || hadTodo || queue?.length) host.notify()
  }

  const stream = (sid: string, text: string, insert: boolean, files: { uid: string; name: string }[] = []): void => {
    clearTimers(sid)
    if (insert) {
      pending.set(sid, [...(pending.get(sid) ?? []), { text, attachments: files }])
      host.notify()
    }
    const mid = `mock_turn_${++seq}`
    let draft = emptyDraft(mid, 0)
    const push = (patch: Omit<ChatStreamDelta, 'mid' | 'rev' | 'k'>): void => {
      draft = applyStreamDelta(draft, { mid, rev: draft.rev + 1, k: 'delta', ...patch })
      drafts.set(sid, draft)
      host.notify()
    }
    // 待办清单在回合进行中显示，随步骤推进逐项完成，全部完成时收起。
    todos.set(sid, progressTodo(0))
    host.notify()
    const reply = MOCK_STREAM.text
    const chunk = Math.ceil(reply.length / 4)
    const tool = { id: 'tc_mock', name: MOCK_STREAM.tool.name, args: { command: MOCK_STREAM.tool.command }, command: MOCK_STREAM.tool.command }
    const steps: Array<[number, () => void]> = [
      [200, () => push({ think: MOCK_STREAM.think[0] })],
      [450, () => push({ think: MOCK_STREAM.think[1] })],
      [700, () => {
        push({ tool: { ...tool, status: 'running' } })
        setTodo(sid, progressTodo(1))
      }],
      [1100, () => {
        push({ tool: { ...tool, status: 'ok', summary: MOCK_STREAM.tool.summary } })
        setTodo(sid, progressTodo(2))
      }],
      [1350, () => push({ text: reply.slice(0, chunk) })],
      [1600, () => push({ text: reply.slice(chunk, chunk * 2) })],
      [1850, () => push({ text: reply.slice(chunk * 2, chunk * 3) })],
      [2100, () => push({ text: reply.slice(chunk * 3) })],
      [2450, () => {
        timers.delete(sid)
        drafts.delete(sid)
        todos.delete(sid)
        // 一轮正常收尾：待送达的插入在这一步才算送达（主进程里是下一步的 `takeInserts`），
        // 逐条按发送顺序补进对话记录（带附件的一条带上附件名），胶囊这才收起。
        const delivered = pending.get(sid) ?? []
        pending.delete(sid)
        for (const x of delivered) host.appendUser?.(sid, x.text, x.attachments.map((a) => a.name))
        host.notify()
        host.endTurn(sid, reply)
      }]
    ]
    timers.set(
      sid,
      steps.map(([ms, fn]) => window.setTimeout(fn, ms))
    )
  }

  const live = (sid: string): PlusChatLive => {
    const out: PlusChatLive = {}
    const d = drafts.get(sid)
    if (d) out.stream = d
    const td = todos.get(sid)
    if (td) out.todos = td
    const ins = pendingOf(sid)
    if (ins.length) out.inserts = ins
    const tasks = bg.get(sid)
    if (tasks?.length) out.bg = tasks
    return out
  }

  const busy = (sid: string): boolean => host.session(sid)?.busy === true

  const run = (sid: string, act: Parameters<PlusChatActApi['run']>[1]): PlusChatActOutcome => {
    switch (act.k) {
      case 'withdraw': {
        const list = pending.get(sid) ?? []
        pending.delete(sid)
        const text = list
          .map((x) => x.text)
          .filter(Boolean)
          .join('\n\n')
        host.notify()
        // #286：撤回时把附件的上传 uid 一并还回去（真实电脑端 `TakenInserts.attachments[].uid`），
        // 手机端据此把附件放回输入框待发列表、可再次发送。
        return ok('withdraw', {
          text,
          attachments: list.flatMap((x) => x.attachments).map((a) => ({ path: '', name: a.name, kind: 'file' as const, uid: a.uid }))
        })
      }
      case 'compact': {
        if (busy(sid)) return fail('error', t('chatErrBusy'))
        const list = host.history(sid)
        const ranges = turnRanges(list)
        if (ranges.length <= 1) return ok('compact', { turnId: `mock_turn_compact_${++seq}`, status: 'none' })
        const lastFrom = ranges[ranges.length - 1].from
        const summary: WebMessage = { id: '0', role: 'assistant', parts: [{ k: 'text', text: t('mockCompactSummary') }] }
        const next = [summary, ...list.slice(lastFrom)]
        host.setHistory(sid, next)
        host.sync(sid)
        return ok('compact', { turnId: `mock_turn_compact_${seq}`, status: 'compacted' })
      }
      case 'rewind-list': {
        const ranges = turnRanges(host.history(sid))
        return ok('rewind-list', { turns: ranges.map((_, turn) => statOf(turn)), canUndo: undo.has(sid) })
      }
      case 'rewind-preview': {
        if (!isTurn(act.turn)) return fail('invalid', t('chatErrInvalid'))
        const ranges = turnRanges(host.history(sid))
        if (act.turn >= ranges.length) return fail('not-found', t('chatErrNotFound'))
        const { files, commands } = previewOf(act.turn)
        return ok('rewind-preview', { files, commands })
      }
      case 'rewind-apply': {
        if (!isTurn(act.turn) || !isMode(act.mode)) return fail('invalid', t('chatErrInvalid'))
        if (busy(sid)) return fail('busy', t('chatErrBusy'))
        const before = host.history(sid)
        const ranges = turnRanges(before)
        if (act.turn >= ranges.length) return fail('bad-turn', t('chatErrBadTurn'))
        const { files } = previewOf(act.turn)
        const forced = new Set(Array.isArray(act.force) ? act.force : [])
        const restored: string[] = []
        const skipped: { rel: string; reason: string }[] = []
        for (const f of files) {
          if (f.action === 'none') continue
          if (f.status === 'ok' || (f.status === 'conflict' && forced.has(f.path))) restored.push(f.rel)
          else skipped.push({ rel: f.rel, reason: f.status })
        }
        const next = act.mode === 'code' ? before : before.slice(0, ranges[act.turn].from)
        undo.set(sid, before)
        if (next !== before) {
          host.setHistory(sid, next)
          host.sync(sid)
        }
        return ok('rewind-apply', { ok: true, messages: next, restored, skipped })
      }
      case 'rewind-undo': {
        if (busy(sid)) return fail('busy', t('chatErrBusy'))
        const prev = undo.get(sid)
        if (!prev) return fail('no-undo', t('chatErrNoUndo'))
        undo.delete(sid)
        host.setHistory(sid, prev)
        host.sync(sid)
        return ok('rewind-undo', { ok: true, messages: prev, restored: [], skipped: [] })
      }
      case 'delete-turns': {
        if (!Array.isArray(act.turns) || !act.turns.every(isTurn)) return fail('invalid', t('chatErrInvalid'))
        if (busy(sid)) return fail('busy', t('chatErrBusy'))
        const before = host.history(sid)
        const ranges = turnRanges(before)
        const del = new Set(act.turns.filter((k) => k < ranges.length))
        if (!del.size) return ok('delete-turns', before)
        const drop = new Set<number>()
        for (const k of del) for (let i = ranges[k].from; i < ranges[k].to; i++) drop.add(i)
        const next = before.filter((_, i) => !drop.has(i))
        host.setHistory(sid, next)
        host.sync(sid)
        return ok('delete-turns', next)
      }
      /* #121 阶段 3：停一条后台任务（对应 `plus_chat_bg` 快照里的一项）；找不到 id 回 not-found。 */
      case 'stop-subagent': {
        if (typeof act.id !== 'string' || !act.id) return fail('invalid', t('chatErrInvalid'))
        const list = bg.get(sid) ?? []
        if (!list.some((x) => x.id === act.id)) return fail('not-found', t('chatErrNotFound'))
        bg.set(sid, list.map((x) => (x.id === act.id ? { ...x, running: false } : x)))
        host.notify()
        return ok('stop-subagent', null)
      }
      /* #121 阶段 3：在电脑上显示交付物（`tool` + `index` 定位历史里的那张交付物卡）；没有 path 的旧交付物回 invalid。 */
      case 'reveal': {
        if (typeof act.tool !== 'string' || !act.tool || !isTurn(act.index)) return fail('invalid', t('chatErrInvalid'))
        let found: (WebDelivered & { path?: string }) | undefined
        for (const m of host.history(sid)) {
          if (m.role !== 'assistant') continue
          for (const p of m.parts) {
            if (p.k !== 'file') continue
            const f = p.file as WebDelivered & { path?: string }
            if (f.tool === act.tool && f.index === act.index) found = f
          }
        }
        if (!found) return fail('not-found', t('chatErrNotFound'))
        if (!found.path) return fail('invalid', t('fileRevealFailed'))
        return ok('reveal', null)
      }
      default:
        return fail('bad-action', t('chatErrBadAction'))
    }
  }

  return {
    live,
    act: { run: async (sid, act) => run(sid, act) },
    stream,
    stop
  }
}
