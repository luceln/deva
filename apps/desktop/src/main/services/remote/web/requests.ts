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
import { cachedSession, getSession, listSessions, markPendingReq, peekPendingReq, persistIndex } from '../../chat-store'
import { resolveReqWithTestGate } from '../../req-resolve'
import { DeltaFeed } from './delta-feed'

/**
 * 手机端 plus 扩展的待确认请求下发（停靠区各类需求卡）与两条处置通道（adapter.ts 只负责接线）。
 *
 * 数据来源不另起一套：每条请求就是会话里 `reqproposals` 边车经 `chat-display.ts` 的 `reqCardBlock`
 * 重建出来的 `req*` 块（与电脑端停靠区 / 重开对话同一份投影，`pendingReqBlocks` 只留 `status === 'pending'`）。
 * 处置也不另写业务：`plus_resolve_req` 按卡的种类把手机端的选择翻成 `chat:resolve-req` 的 decision，
 * 交给 PC 与手机共用的入口 `resolveReqWithTestGate`（锁 / 幂等 / stale / 结项测试门都在它里面）；
 * 发起结项直接调 PC `taskboard:launch-closeout` 用的 `launchCloseoutConversation`。
 *
 * 为什么先用 `peekPendingReq` 而不是直接 `getSession`：遍历全部会话去 `getSession` 会把所有历史读进
 * `sessionCache` 常驻（同 `chat-store.peekTodos` 的理由）。这里只读边车（不进缓存）判有没有 pending，
 * 有 pending 的才真正载入那条会话重建块——这样**未经手机打开**过的会话也能出现在待确认请求里，
 * 又不会因为每次推送就把全部历史塞进内存。缓存里已有的会话直接读缓存。
 *
 * 为什么还要先用索引里的 `pendingReq` 跳过（#193）：上一条挡住的只是「载入内存」，没挡住「读盘」——
 * 每个会话都要 `readFileSync + JSON.parse` 才知道有没有 pending，本机 53 个会话 105MB 实测 **2.8 秒**，
 * 而且这一步在 hello 的同步快照链里跑（`adapter.pushPlusSnapshot` → `requestsFeed.snapshotTo`），
 * 整个主进程 event loop 被占死，手机收到 `ok` 后立刻发来的 `history` 帧要排队到扫描结束才被处理——
 * 这就是 #193「远程进会话空白几秒」。索引里已有 `pendingReq` 时为 `false`、**且这条会话不在 sessionCache 里**
 * 才直接跳过，一个文件都不开；`undefined`（旧索引 / 还没回填）仍按老路读盘，读到后回填（`markPendingReq`）
 * 并统一落盘一次。
 *
 * 为什么「在内存里」不能跳过：`registerReqProposal` 只改内存里的边车，新登记的卡要等这一轮保存才刷进索引，
 * 这之间索引还写着 `pendingReq: false`。按索引跳过它会丢那一帧的 `plus_requests_delta`（详见循环内注释）。
 * 内存里已有的会话本来就读缓存、不读盘，不跳过不多花代价。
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
 * 取当前待确认请求：按会话列表顺序（updatedAt 倒序）遍历会话，
 * 把每个会话里仍 pending 的需求卡摊平成 `{ sid, block }`；会话内顺序 = 消息先后。
 * 覆盖未载入内存的会话（见顶部注释的 Why）。
 *
 * 唯一的写盘是「旧索引缺 `pendingReq` 字段时的回填」：第一次跑会把读到的结论写回 `_index.json` 一次，
 * 之后这本索引就够用了，函数纯读。读不出来的会话不回填（见循环内注释）。
 */
export function readRequestsState(): RequestsState {
  const requests: PlusRequest[] = []
  let backfilled = false
  for (const meta of listSessions()) {
    const cached = cachedSession(meta.id)
    // 索引已确定没有待确认卡、且这条会话也不在内存里 → 一个文件都不必开（#193，见顶部注释）。
    // 只有 `false` 能跳过——`undefined`（旧索引 / 还没回填）与读不出来都得走读盘。
    //
    // **在内存里的会话不能按索引跳过**：`registerReqProposal` 只改内存里的边车，新登记的那张卡要等
    // 这一轮保存时才由 `saveOutcome` 刷进索引，这之间索引还写着 `pendingReq: false`。照索引跳过它，
    // 那一帧 `plus_requests_delta` 就不带新卡，之后保存刷新了索引也没人再 schedule——手机要等下一次
    // 触发（再登记一张卡 / 看板变更 / 打开会话 / 重连）才看得见。而在内存里的会话本来就读缓存、
    // 不读盘，放它过闸的代价可忽略。
    if (meta.pendingReq === false && !cached) continue
    if (!cached) {
      // 不在内存里：索引说「有」就直接载入重建（省一次整份读盘的探测）；索引没回填 / 说没有时才读盘。
      let pending: boolean
      if (meta.pendingReq === true) {
        pending = true
      } else {
        const probed = peekPendingReq(meta.id)
        // 读不出来（文件不在 / 解析失败）：跳过，但**不回填**，下次仍会重试（把「读不出」当成「没有」会永久漏卡）。
        if (probed === undefined) continue
        // 旧索引条目：把刚读到的结论记进索引，下次就不必再开这个文件。落盘在循环外一次性做。
        if (markPendingReq(meta.id, probed)) backfilled = true
        pending = probed
      }
      if (!pending) continue
    }
    // 在内存里的会话走到这里直接看它的边车（`pendingReqBlocks` 会按块上的 status 过滤，
    // 所以「索引说 false 但其实真没卡」不会凭空出卡）。
    const s = cached ?? getSession(meta.id)
    if (!s?.reqproposals) continue
    for (const block of pendingReqBlocks(s)) requests.push({ sid: meta.id, block })
  }
  if (backfilled) persistIndex()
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
 * 待确认请求下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖（见 `DeltaFeed`）。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 */
export class RequestsFeed extends DeltaFeed<RequestsState, RequestsBaseline> {
  protected readonly debounceMs = REQUESTS_DEBOUNCE_MS

  protected readState(): RequestsState {
    return readRequestsState()
  }

  protected snapshotFramesFor(st: RequestsState, rev: number): WebServerFrame[] {
    return [snapshotFrame(st, rev)]
  }

  protected baselineFor(st: RequestsState): RequestsBaseline {
    return baselineOf(st)
  }

  /** 请求有变化（流事件 / 会话 / 看板）：只推变了的那几条。 */
  protected deltaFrame(base: RequestsBaseline, st: RequestsState, nextRev: () => number): WebServerFrame | null {
    const d = diffRequests(base, st)
    if (!d.changed.length && !d.removed.length) return null
    return { t: 'plus_requests_delta', rev: nextRev(), changed: d.changed, removed: d.removed }
  }
}

/**
 * 卡的种类 → （手机端选择 → `chat:resolve-req` 的 decision）。
 * 表里没有的组合（例如对 B 卡送 hold）= 这张卡不接受这个选择，回 `bad-action`，不猜。
 */
const DECISION_OF: Record<ReqProposalSeed['kind'], Partial<Record<PlusReqChoice, ReqDecision>>> = {
  reqcard: { accept: 'create', reject: 'dismiss', discuss: 'discuss' },
  reqdraft: { accept: 'confirm', reject: 'cancel', discuss: 'discuss' },
  reqdecision: { accept: 'accept', reject: 'reject', discuss: 'discuss' },
  reqadvance: { accept: 'advance', reject: 'hold', hold: 'hold', discuss: 'discuss' },
  reqcloseout: { accept: 'closeout', reject: 'cancel', discuss: 'discuss' },
  reqknowledge: { accept: 'accept', reject: 'cancel', discuss: 'discuss' },
  reqresearch: { accept: 'accept', reject: 'cancel', discuss: 'discuss' }
}

/** 手机端送来的载荷只留 `ChatResolveReqPayload` 里的已知键，类型不对的丢掉（外部输入边界）。 */
function cleanPayload(raw: unknown): ChatResolveReqPayload | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const p = raw as Record<string, unknown>
  const out: ChatResolveReqPayload = {}
  for (const k of ['rejectReason', 'title', 'description', 'conclusion', 'reason', 'note'] as const) {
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
    if (choice !== 'accept' && choice !== 'reject' && choice !== 'hold' && choice !== 'discuss') return reply({ ok: false, error: 'bad-action' })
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
