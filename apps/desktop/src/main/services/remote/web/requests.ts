import type { BoardCloseoutLaunchResult } from '../../../../shared/board-protocol'
import type {
  ChatResolveReqPayload,
  ChatStreamEvent,
  ReqDecision,
  ReqProposalSeed,
  ResolveReqResult
} from '../../../../shared/chat-protocol'
import type { PlusReqChoice, PlusRequest } from '../../../../shared/remote-web-plus'
import type { WebClientFrame, WebServerFrame } from '../../../../shared/remote-web'
import { launchCloseoutConversation } from '../../board-closeout-launch'
import { pendingReqBlocks } from '../../chat-display'
import { cachedSession, getSession, listSessions } from '../../chat-store'
import { resolveReqWithTestGate } from '../../req-resolve'

/**
 * 手机端 plus 扩展的待确认请求下发（停靠区各类需求卡）与两条处置通道（adapter.ts 只负责接线）。
 *
 * 数据来源不另起一套：每条请求就是会话里 `reqproposals` 边车经 `chat-display.ts` 的 `reqCardBlock`
 * 重建出来的 `req*` 块（与电脑端停靠区 / 重开对话同一份投影，`pendingReqBlocks` 只留 `status === 'pending'`）。
 * 处置也不另写业务：`plus_resolve_req` 按卡的种类把手机端的选择翻成 `chat:resolve-req` 的 decision，
 * 交给 PC 与手机共用的入口 `resolveReqWithTestGate`（锁 / 幂等 / stale / 结项测试门都在它里面）；
 * 发起结项直接调 PC `taskboard:launch-closeout` 用的 `launchCloseoutConversation`。
 *
 * 为什么只投影**已载入内存**的会话（`cachedSession`）：遍历全部会话去 `getSession` 会把所有历史读进
 * `sessionCache` 常驻（同 `chat-store.peekTodos` 的理由）。手机看某个会话时 `history` / `plus_member_session`
 * 会把它载入（`loadDisplay`），adapter 随即 `schedule()`，增量就把它的待确认请求带上。
 */

/** 请求变化去抖：与看板 / 成员 / 对话列表推送同一档。 */
const REQUESTS_DEBOUNCE_MS = 300

/** 待确认请求的只读状态。 */
export interface RequestsState {
  requests: PlusRequest[]
}

/** 上一次发给手机的状态摘要，用来算增量。 */
export interface RequestsBaseline {
  /** block.id（tool_use id）→ 整项指纹。 */
  sigs: Map<string, string>
}

/** 与上次发出的状态比出来的增量。 */
export interface RequestsDiff {
  /** 新增 / 内容变了的请求（整项带上）。 */
  changed: PlusRequest[]
  /** 已不在待确认里的请求 id（block.id）。 */
  removed: string[]
}

/**
 * 取当前待确认请求（只读，不写盘）：按会话列表顺序（updatedAt 倒序）遍历已载入内存的会话，
 * 把每个会话里仍 pending 的需求卡摊平成 `{ sid, block }`；会话内顺序 = 消息先后。
 */
export function readRequestsState(): RequestsState {
  const requests: PlusRequest[] = []
  for (const meta of listSessions()) {
    const s = cachedSession(meta.id)
    if (!s?.reqproposals) continue
    for (const block of pendingReqBlocks(s)) requests.push({ sid: meta.id, block })
  }
  return { requests }
}

export function requestSig(r: PlusRequest): string {
  return JSON.stringify(r)
}

export function baselineOf(st: RequestsState): RequestsBaseline {
  const sigs = new Map<string, string>()
  for (const r of st.requests) sigs.set(r.block.id, requestSig(r))
  return { sigs }
}

/** 与基线比：哪些请求新增 / 变了、哪些已不在待确认里（已处置、被删轮、卡被转正…）。 */
export function diffRequests(base: RequestsBaseline, st: RequestsState): RequestsDiff {
  const changed: PlusRequest[] = []
  const ids = new Set<string>()
  for (const r of st.requests) {
    ids.add(r.block.id)
    if (base.sigs.get(r.block.id) !== requestSig(r)) changed.push(r)
  }
  const removed: string[] = []
  for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)
  return { changed, removed }
}

export function snapshotFrame(st: RequestsState, rev: number): WebServerFrame {
  return { t: 'plus_requests', rev, requests: st.requests }
}

/**
 * 会改变待确认请求的流事件：
 *  - `tool_result` 带 `reqproposal`：AI 刚铸出一张待确认的需求卡（B/C/D/F/G/H/I）；
 *  - `card_resolved` 且 `card === 'req'`：某张需求卡被处置 / 结项卡被打回重算。
 */
export function requestChanged(ev: ChatStreamEvent): boolean {
  if (ev.type === 'card_resolved') return ev.card === 'req'
  if (ev.type === 'tool_result') return ev.reqproposal !== undefined
  return false
}

/**
 * 待确认请求下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class RequestsFeed {
  private rev = 0
  private base: RequestsBaseline | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly broadcast: () => ((f: WebServerFrame) => void) | null) {}

  /** 给一条连接发整份请求快照（hello / refresh），并把基线挪到这一份。 */
  snapshotTo(send: (f: WebServerFrame) => void): void {
    const st = readRequestsState()
    send(snapshotFrame(st, ++this.rev))
    this.base = baselineOf(st)
  }

  /** 请求有变化（流事件 / 会话 / 看板）：去抖后只推变了的那几条。 */
  schedule(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, REQUESTS_DEBOUNCE_MS)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private flush(): void {
    if (this.stopped) return
    const send = this.broadcast()
    // 没连接不发；没基线说明还没有任何连接收到过快照——两种情况都等下次连接再说。
    if (!send || !this.base) return
    const st = readRequestsState()
    const d = diffRequests(this.base, st)
    if (!d.changed.length && !d.removed.length) return
    send({ t: 'plus_requests_delta', rev: ++this.rev, changed: d.changed, removed: d.removed })
    this.base = baselineOf(st)
  }
}

/**
 * 卡的种类 → （手机端选择 → `chat:resolve-req` 的 decision）。
 * 表里没有的组合（例如对 B 卡送 hold）= 这张卡不接受这个选择，回 `bad-action`，不猜。
 */
const DECISION_OF: Record<ReqProposalSeed['kind'], Partial<Record<PlusReqChoice, ReqDecision>>> = {
  reqcard: { accept: 'create', reject: 'dismiss' },
  reqdraft: { accept: 'confirm', reject: 'cancel' },
  reqdecision: { accept: 'accept', reject: 'reject' },
  reqadvance: { accept: 'advance', reject: 'hold', hold: 'hold' },
  reqcloseout: { accept: 'closeout', reject: 'cancel' },
  reqknowledge: { accept: 'accept', reject: 'cancel' },
  reqresearch: { accept: 'accept', reject: 'cancel' }
}

/** 手机端送来的载荷只留 `ChatResolveReqPayload` 里的已知键，类型不对的丢掉（外部输入边界）。 */
function cleanPayload(raw: unknown): ChatResolveReqPayload | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const p = raw as Record<string, unknown>
  const out: ChatResolveReqPayload = {}
  for (const k of ['rejectReason', 'title', 'description', 'conclusion', 'reason'] as const) {
    if (typeof p[k] === 'string') out[k] = p[k]
  }
  if (p.replace === true || p.replace === false) out.replace = p.replace
  if (p.target === 'clarify' || p.target === 'clarified' || p.target === 'planned' || p.target === 'building') {
    out.target = p.target
  }
  if (p.groups && typeof p.groups === 'object') {
    const g = p.groups as Record<string, unknown>
    const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
    out.groups = { stable1: arr(g.stable1), stable2: arr(g.stable2), improve1: arr(g.improve1), improve2: arr(g.improve2) }
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * `plus_resolve_req` 的通道处理：按卡的种类把 choice 翻成 decision，交给 `resolveReqWithTestGate`
 * （与 PC 的 `chat:resolve-req` 同一入口），回 `plus_resolve_req_result`（只回发起连接，rid 原样带回）。
 * 不认识的 choice / 这张卡不接受的 choice 回 `bad-action`；缺 rid 回现有错误帧 `err`（没法关联回执）。
 */
export async function handlePlusResolveReq(
  send: (f: WebServerFrame) => void,
  rid: unknown,
  f: { sid?: unknown; reqId?: unknown; choice?: unknown; payload?: unknown }
): Promise<void> {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_resolve_req 缺少 rid，无法回执' })
    return
  }
  const reply = (result: ResolveReqResult): void => send({ t: 'plus_resolve_req_result', rid, result })
  try {
    const sid = typeof f.sid === 'string' ? f.sid : ''
    const reqId = typeof f.reqId === 'string' ? f.reqId : ''
    const choice = f.choice
    if (choice !== 'accept' && choice !== 'reject' && choice !== 'hold') return reply({ ok: false, error: 'bad-action' })
    const s = sid ? getSession(sid) : undefined
    if (!s) return reply({ ok: false, error: 'no-session' })
    const entry = reqId ? s.reqproposals?.[reqId] : undefined
    if (!entry) return reply({ ok: false, error: 'no-proposal' })
    const decision = DECISION_OF[entry.seed.kind][choice]
    if (!decision) return reply({ ok: false, error: 'bad-action' })
    reply(await resolveReqWithTestGate(sid, reqId, decision, cleanPayload(f.payload)))
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    console.warn(`[remote-web] plus_resolve_req 执行异常（rid ${rid}）：${message}`)
    reply({ ok: false, error: 'write-failed', message })
  }
}

/**
 * `plus_closeout_launch` 的通道处理：调 `launchCloseoutConversation`（PC 的 `taskboard:launch-closeout` 同一个函数），
 * 回 `plus_closeout_launch_result`，result 原样带回 `{ ok, sessionId, created }` / 失败原因，手机端据此切到对应会话。
 */
export function handlePlusCloseoutLaunch(send: (f: WebServerFrame) => void, rid: unknown, cardId: unknown): void {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_closeout_launch 缺少 rid，无法回执' })
    return
  }
  const reply = (result: BoardCloseoutLaunchResult): void => send({ t: 'plus_closeout_launch_result', rid, result })
  if (typeof cardId !== 'string' || !cardId) return reply({ ok: false, reason: 'not-found' })
  try {
    reply(launchCloseoutConversation(cardId))
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    console.warn(`[remote-web] plus_closeout_launch 执行异常（rid ${rid}）：${message}`)
    reply({ ok: false, reason: 'unknown', message })
  }
}

/** `plus_resolve_req` / `plus_closeout_launch` 的分派（adapter 的 onFrame 调它，已认证检查之后）。 */
export function handlePlusReqFrame(
  send: (f: WebServerFrame) => void,
  f: Extract<WebClientFrame, { t: 'plus_resolve_req' | 'plus_closeout_launch' }>
): Promise<void> | void {
  if (f.t === 'plus_resolve_req') return handlePlusResolveReq(send, f.rid, f)
  return handlePlusCloseoutLaunch(send, f.rid, f.cardId)
}
