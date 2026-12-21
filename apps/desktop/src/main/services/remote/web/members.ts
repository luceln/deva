import type { PlusMemberEntry, PlusMemberLast, PlusMemberRuntime, PlusMemberWait } from '../../../../shared/remote-web-plus'
import type { WebMessage, WebServerFrame } from '../../../../shared/remote-web'
import { busySince, busySessions, pendingAsk, pendingDispatch, pendingMount, pendingPlan } from '../../chat-state'
import { loadDisplay } from '../../chat-display'
import { getSession, listSessions } from '../../chat-store'
import type { MemberRef } from '../../members'
import { toWebRange } from './views'

/**
 * 手机端 plus 扩展的成员只读下发：成员列表（含运行态）的快照 / 增量与成员会话的一页消息（adapter.ts 只负责接线）。
 *
 * 为什么成员不走原版 `sessions` 列表：原版 `adapter.visible()` 明确不发成员会话（`parentId` 非空的都不发），
 * 手机端的原版列表也不认识它们。成员与成员会话另走 plus 帧（`plus_members*` / `plus_member_history`），
 * 原版列表的语义与旧手机的界面都不受影响。
 *
 * 成员数据就是电脑端主对话名单（`ChatSessionMeta.members`，见 services/members.ts 的 MemberRef）：
 * 不另存一份，取数只读索引；运行态来自 chat-state 的忙碌表与待用户处理的四张卡（与电脑端 MemberBar /
 * memberStatus 同一份判断）。
 */

/** 成员变化去抖：与看板 / 对话列表推送同一档（一次派任务常连着好几步，别一步一推）。 */
const MEMBERS_DEBOUNCE_MS = 300

/** 成员会话一页的条数：与主对话 history 的页大小（adapter.HISTORY_PAGE）一致。 */
const HISTORY_PAGE = 40

/** 成员列表的只读状态。 */
export interface MembersState {
  members: PlusMemberEntry[]
}

/** 上一次发给手机的状态摘要，用来算增量。 */
export interface MembersBaseline {
  /** 成员 id → 整项指纹。 */
  sigs: Map<string, string>
}

/** 与上次发出的状态比出来的增量。 */
export interface MembersDiff {
  /** 信息或运行态变了的成员（整项带上）。 */
  changed: PlusMemberEntry[]
  /** 整项已不存在的成员 id（主对话被删）。 */
  gone: string[]
}

/**
 * 取当前成员状态（只读，不写盘）：遍历主对话（带 `members` 且不是成员会话），把名单里的成员摊平。
 * 顺序 = 主对话在列表里的顺序（updatedAt 倒序）× 名单里的顺序；快照与增量都按 id 认，顺序只影响显示先后。
 * 已移除的成员也在（带 `removed`）：成员会话保留，手机仍可看它的历史。
 */
export function readMembersState(): MembersState {
  const members: PlusMemberEntry[] = []
  for (const meta of listSessions()) {
    if (meta.parentId || !meta.members?.length) continue
    const parentName = meta.title || '新对话'
    for (const ref of meta.members) members.push(memberEntry(ref, meta.id, parentName))
  }
  return { members }
}

function memberEntry(ref: MemberRef, parentSid: string, parentName: string): PlusMemberEntry {
  const last = ref.last ? lastOf(ref.last) : undefined
  return {
    id: ref.sessionId,
    parentSid,
    parentName,
    name: ref.name,
    ...(ref.duty ? { duty: ref.duty } : {}),
    origin: ref.origin,
    personaId: ref.personaId,
    ...(ref.shape ? { shape: ref.shape } : {}),
    ...(ref.task ? { task: ref.task } : {}),
    ...(last ? { last } : {}),
    ...(ref.removed ? { removed: true as const } : {}),
    runtime: runtimeOf(ref)
  }
}

/** 名单上的最近交差只留展示用的三样（任务标题 / 结局 / 时刻），结论原文不进列表。 */
function lastOf(l: NonNullable<MemberRef['last']>): PlusMemberLast {
  return { status: l.status, at: l.at, ...(l.task ? { task: l.task } : {}) }
}

/**
 * 成员的运行态：在等用户处理 > 正在跑回合 > 空闲（与电脑端 MemberBar 同一优先级：停下等你的卡时不再显示工作中）。
 * 「等用户」只算用户要处理的四类（回答提问 / 批准计划 / 选择文件夹 / 确认提议派发）；等主智能体答复（ask_main）
 * 不算等用户（那个只有主智能体处理，用户在手机上无事可做）。
 */
export function runtimeOf(ref: MemberRef): PlusMemberRuntime {
  const id = ref.sessionId
  const wait = waitKindOf(id)
  if (wait) return { state: 'waiting-user', wait, ...(ref.task ? { task: ref.task } : {}) }
  if (busySessions.has(id)) {
    const since = busySince.get(id)
    return { state: 'working', ...(since ? { since } : {}), ...(ref.task ? { task: ref.task } : {}) }
  }
  return { state: 'idle' }
}

function waitKindOf(sid: string): PlusMemberWait | undefined {
  for (const p of pendingAsk.values()) if (p.sessionId === sid) return 'ask'
  for (const p of pendingPlan.values()) if (p.sessionId === sid) return 'plan'
  for (const p of pendingMount.values()) if (p.sessionId === sid) return 'mount'
  for (const p of pendingDispatch.values()) if (p.sessionId === sid) return 'dispatch'
  return undefined
}

/** 成员的变更指纹：整项（含运行态）的 JSON。 */
export function memberSig(m: PlusMemberEntry): string {
  return JSON.stringify(m)
}

export function baselineOf(st: MembersState): MembersBaseline {
  const sigs = new Map<string, string>()
  for (const m of st.members) sigs.set(m.id, memberSig(m))
  return { sigs }
}

/** 与基线比：哪些成员变了 / 新增、哪些整项没了。 */
export function diffMembers(base: MembersBaseline, st: MembersState): MembersDiff {
  const changed: PlusMemberEntry[] = []
  const ids = new Set<string>()
  for (const m of st.members) {
    ids.add(m.id)
    if (base.sigs.get(m.id) !== memberSig(m)) changed.push(m)
  }
  const gone: string[] = []
  for (const id of base.sigs.keys()) if (!ids.has(id)) gone.push(id)
  return { changed, gone }
}

export function snapshotFrame(st: MembersState, rev: number): WebServerFrame {
  return { t: 'plus_members', rev, members: st.members }
}

/** 成员会话一页的结果：帧 + 是否订阅（最新一页 = 手机正看着它）。 */
export interface MemberHistoryResult {
  frame: Extract<WebServerFrame, { t: 'plus_member_history' }>
  /** 这一页是「最新一页」（没带 before）：调用方把它记在连接上，进行中的新内容直接推给它。 */
  subscribe: boolean
}

/**
 * 成员会话的一页消息：与主对话 history 同形、同一分页与归约口径（`toWebRange`，消息都是 `WebMessage`）。
 * memberId 必须是成员会话（有 `parentId` 的会话）的 id；不存在或不是成员会话返回 null（调用方回 err/gone）。
 * 已移除的成员只要会话还在就能看（只读历史）。
 */
export function memberHistoryPage(memberId: unknown, before: unknown, limit: unknown): MemberHistoryResult | null {
  const id = typeof memberId === 'string' ? memberId : ''
  const s = id ? getSession(id) : undefined
  if (!s || !s.parentId) return null
  const all = loadDisplay(id)
  const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 200) : HISTORY_PAGE
  const older = typeof before === 'number' && before >= 0
  const end = older ? Math.min(before, all.length) : all.length
  const start = Math.max(0, end - n)
  const messages = toWebRange(all, start, end, busySessions.has(id), id)
  return {
    frame: { t: 'plus_member_history', memberId: id, messages, start, end, total: all.length },
    subscribe: !older
  }
}

/**
 * 会改变成员运行态的会话事件：一轮开始 / 结束、停下等用户处理（提问 / 计划 / 挂载 / 提议派发）/ 处理完。
 * 正文流（text_delta / tool_call 等）不触发成员帧——运行态只看忙闲与等谁，不跟着每个字重算。
 */
const STATE_EVENTS = new Set([
  'turn_start',
  'done',
  'error',
  'ask_user',
  'plan_review',
  'mount_request',
  'dispatch_request',
  'interaction_resolved'
])

export function memberStateChanged(type: string): boolean {
  return STATE_EVENTS.has(type)
}

/**
 * 成员会话进行中这一轮的推送帧（adapter.pushTurn 用）：与主对话 history 的 live 帧同形（从这一轮的用户消息起），
 * 只是走成员帧——原版 history 帧只认主对话。end = 投影总条数（total 同）。
 */
export function memberLiveFrame(memberId: string, messages: WebMessage[], start: number, end: number): WebServerFrame {
  return { t: 'plus_member_history', memberId, messages, start, end, total: end, live: true }
}

/** 连接上成员会话要用到的两样：看的是哪个会话、怎么发帧（adapter 的 Conn 满足它）。 */
export interface MemberSessionConn {
  viewing?: string
  send(frame: WebServerFrame): void
}

/**
 * 处理手机的 `plus_member_session`：回成员会话的一页，最新一页记在连接上（之后进行中的内容由 adapter 的 pushTurn 推）。
 * 不是成员会话 / 不存在 → 现有的 err/gone（与 history 同一个错误帧）。
 */
export function handleMemberSession(conn: MemberSessionConn, memberId: unknown, before: unknown, limit: unknown): void {
  const r = memberHistoryPage(memberId, before, limit)
  if (!r) return conn.send({ t: 'err', code: 'gone', message: '这个成员不存在或已被移除。' })
  if (r.subscribe) conn.viewing = r.frame.memberId
  conn.send(r.frame)
}

/**
 * 成员下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class MembersFeed {
  private rev = 0
  private base: MembersBaseline | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly broadcast: () => ((f: WebServerFrame) => void) | null) {}

  /** 给一条连接发整份成员快照（hello / refresh），并把基线挪到这一份。 */
  snapshotTo(send: (f: WebServerFrame) => void): void {
    const st = readMembersState()
    send(snapshotFrame(st, ++this.rev))
    this.base = baselineOf(st)
  }

  /** 成员名单或运行态变了（会话事件 / onSessionsChanged）：去抖后只推变化的成员。 */
  schedule(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, MEMBERS_DEBOUNCE_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private flush(): void {
    if (this.stopped) return
    const send = this.broadcast()
    // 没连接不发；没基线说明还没有任何连接收到过快照（hello 里已发过，正常走不到）——两种情况都等下次连接再说。
    if (!send || !this.base) return
    const st = readMembersState()
    const d = diffMembers(this.base, st)
    if (!d.changed.length && !d.gone.length) return
    send({ t: 'plus_members_delta', rev: ++this.rev, changed: d.changed, gone: d.gone })
    this.base = baselineOf(st)
  }
}
