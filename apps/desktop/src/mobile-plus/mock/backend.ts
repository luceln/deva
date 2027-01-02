import { b64uEncode } from '../../shared/remote-crypto'
import type { WebMessage, WebModel, WebPersona, WebSession } from '../../shared/remote-web'
import type { MessageLevel } from '../../shared/remote-web-plus'
import type { Auth, Link, LinkEvents } from '../../mobile/link'
import { prefGet } from '../../mobile/vault'
import { t } from '../strings'
import { evaluateGate } from '../../shared/board-gates'
import type { MockBridge } from '../plus-bridge'
import type {
  PlusBoardAct,
  PlusBoardData,
  PlusChatReturned,
  PlusDisplayAct,
  PlusGuardLevel,
  PlusModelSettingsData,
  PlusModelSource,
  PlusReqAct,
  PlusRequest,
  PlusRuntime,
  PlusSource
} from '../plus-types'
import { colLabel, nextColumn, type MobileColumn } from '../features/board/board-model'
import { gateOptsOf } from '../features/board/gate-opts'
import { createMockBoardAct } from './board-act'
import { createMockChat } from './chat'
import { createMockModelAct, MODEL_SETTINGS } from './models'
import { createMockUpdate } from './update'
import { BOARD, INLINE_REQUEST, MAIN_SID, MEMBERS, MESSAGES, MOCK_THINKING, PERSONAS, REQUESTS, SESSIONS, initialRuntime } from './data'
import { PREVIEWS } from './previews'
import { MockLink, type MockLinkHost, type MockUploaded } from './link'

const noopToast = (): void => undefined

/** mock 的「服务端」档位：初始取本机缓存（模拟电脑端 config.json 里存着的值），之后由 set 改。 */
const DISPLAY_LEVELS: readonly MessageLevel[] = ['brief', 'noTools', 'noThink', 'all']
function initialMockDisplay(): MessageLevel {
  const v = prefGet('displayLevel')
  return typeof v === 'string' && (DISPLAY_LEVELS as readonly string[]).includes(v) ? (v as MessageLevel) : 'brief'
}

/**
 * mock 的「电脑端配置」质量护栏档位（`antiHandroll.level`）：缺省 `off`，与真机缺省档同口径
 * （主进程 `readGuardLevel()` 缺省 / 非法一律 `off`）。默认 `off` 时推进门不要求验收标准；
 * **要让 mock 演「门真的会拦」，把本地缓存 `deva.pref.mockGuardLevel` 设成 `standard`**（同桌面
 * `dev-mock/bridge.ts` 的 `MOCK_GATE_OPTS` 注释口径）。键名带 `mock` 前缀：真机没有手机上这个设置项，
 * 它只是 mock 假装的那份电脑端配置，别当成手机端偏好。
 */
const MOCK_GUARD_LEVELS: readonly PlusGuardLevel[] = ['off', 'standard', 'strict']
function initialMockGuard(): PlusGuardLevel {
  const v = prefGet('mockGuardLevel')
  return typeof v === 'string' && (MOCK_GUARD_LEVELS as readonly string[]).includes(v) ? (v as PlusGuardLevel) : 'off'
}

/**
 * mock 预览里「验收」没有可用的模型：往它那里发消息会被拒（同电脑端「还没有可用的模型」），
 * 用来走查失败气泡与重发 / 删除。其余成员正常发送。
 */
const MOCK_NO_MODEL_MEMBER = 'm_verify'

/**
 * mock 后端：真实 `App` 的数据源。
 *
 * - 会话 / 历史 / 交互卡走 `MockLink`，帧格式与电脑端下发一致；
 * - 看板 / 停靠区请求 / 成员 / 模型设置走 `PlusSource`，经 `useSyncExternalStore` 注入 `App`；
 * - 只存在于 `?mock=1` 的 DEV 预览，刷新后恢复初始数据。
 */
export class MockBackend implements MockBridge, MockLinkHost {
  readonly deskId = 'mock-desk'
  readonly computer = t('mockComputerName')
  readonly desks = [
    {
      deskId: this.deskId,
      computer: this.computer,
      device: 'mock-device',
      key: b64uEncode(new Uint8Array(32)),
      name: 'mock-phone',
      addedAt: Date.now() - 86_400_000,
      lastUsed: Date.now()
    }
  ]

  private sessionsState: WebSession[]
  private histories = new Map<string, WebMessage[]>()
  private boardState: PlusBoardData = BOARD
  private requestsState: PlusRequest[] = [...REQUESTS, INLINE_REQUEST]
  private runtimeState: Map<string, PlusRuntime> = initialRuntime()
  private modelData: PlusModelSettingsData = MODEL_SETTINGS
  private modelSettings: PlusModelSource
  private mockUpdate: ReturnType<typeof createMockUpdate>
  private chat: ReturnType<typeof createMockChat>
  /** #121 阶段 2 退回输入框的订阅者（mock 的 `plus_chat_returned` 等价物：停止回合时未送达的插入退回）。 */
  private readonly returnedSubs = new Set<(ev: PlusChatReturned) => void>()
  private mockLink: MockLink | null = null
  private displayLevel: MessageLevel = initialMockDisplay()
  /** 质量护栏档位（mock 假装的电脑端 `antiHandroll.level`）：推进门的 `GateOpts` 按它算，缺省 `off`。 */
  private readonly guardLevel: PlusGuardLevel = initialMockGuard()
  private readonly displayAct: PlusDisplayAct = {
    set: async (level) => {
      this.displayLevel = level
      this.notify()
      return { ok: true, level }
    }
  }
  private listeners = new Set<() => void>()
  private snapshot: { plus: PlusSource }
  private toast: (text: string, ok?: boolean) => void = noopToast
  private seq = 0

  private act: PlusBoardAct
  reqAct: PlusReqAct

  constructor() {
    this.sessionsState = SESSIONS.map((s) => ({ ...s }))
    for (const [sid, list] of Object.entries(MESSAGES)) this.histories.set(sid, list.map((m) => ({ ...m })))
    this.act = createMockBoardAct({
      getBoard: () => this.boardState,
      setBoard: (fn) => this.setBoard(fn)
    })
    this.modelSettings = createMockModelAct({
      get: () => this.modelData,
      set: (next) => {
        this.modelData = next
        this.notify()
      }
    })
    this.reqAct = async (item, choice, payload) => this.handleReq(item, choice, payload)
    this.mockUpdate = createMockUpdate({
      notify: () => this.notify(),
      reconnect: () => this.mockLink?.simulateReconnect(900)
    })
    // #121 mock 的流式草稿 / 待办清单 / 会话动作：历史改写走同一份 mock 历史，改完推帧给 App。
    this.chat = createMockChat({
      history: (sid) => this.histories.get(sid) ?? [],
      setHistory: (sid, list) => {
        this.histories.set(sid, list)
      },
      session: (sid) => this.sessionsState.find((s) => s.id === sid),
      endTurn: (sid, text) => {
        this.appendAssistant(sid, text)
        this.setBusy(sid, false)
        this.mockLink?.syncSession(sid)
      },
      // 插入消息送达（这一轮收尾时）：补进 mock 的历史，随 endTurn 的历史帧一起推给 App。
      appendUser: (sid, text, files) => {
        this.appendUser(sid, text, files)
      },
      sync: (sid) => {
        this.mockLink?.syncSession(sid)
        this.notify()
      },
      returned: (sid, text, attachments) => {
        for (const cb of [...this.returnedSubs]) cb({ sid, text, attachments })
      },
      notify: () => this.notify()
    })
    this.snapshot = { plus: this.buildPlus() }
  }

  // ── #121 mock 流式回复（MockLink 发送后调用；`files` 是附件 uid + 文件名，插入这一轮时挂进待送达胶囊） ── #286：撤回时带 uid 还回去 ──
  streamReply = (sid: string, text: string, insert: boolean, files?: MockUploaded[]): boolean => {
    this.chat.stream(sid, text, insert, files)
    return true
  }

  stopStream = (sid: string): void => {
    this.chat.stop(sid)
  }

  // ── MockBridge ──
  createLink = (_deskId: string, _auth: Auth, ev: LinkEvents, deviceName: string): Link => {
    const link = new MockLink(this, ev, deviceName)
    this.mockLink = link
    return link as unknown as Link
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getPlus = (): PlusSource => this.snapshot.plus

  setToast = (toast: (text: string, ok?: boolean) => void): void => {
    this.toast = toast
  }

  // ── MockLinkHost ──
  sessions(): WebSession[] {
    return this.sessionsState.map((s) => ({ ...s }))
  }

  session(sid: string): WebSession | undefined {
    return this.sessionsState.find((s) => s.id === sid)
  }

  history(sid: string): WebMessage[] {
    let list = this.histories.get(sid)
    if (!list) {
      list = [{ id: '1', role: 'assistant', parts: [{ k: 'text', text: t('mockEmptyHistory') }] }]
      this.histories.set(sid, list)
    }
    return list.map((m) => ({ ...m }))
  }

  appendUser(sid: string, text: string, files?: string[]): { at: string; message: WebMessage } {
    const list = [...(this.histories.get(sid) ?? [])]
    const id = String(Math.max(0, ...list.map((m) => Number(m.id) || 0)) + 1)
    const message: WebMessage = {
      id,
      role: 'user',
      text,
      ...(files?.length ? { attachments: files.map((ref) => ({ name: ref, kind: 'file' as const, ref })) } : {})
    }
    list.push(message)
    this.histories.set(sid, list)
    this.patchSession(sid, {
      preview: text.trim() || t('mockAttachmentPreview'),
      previewRole: 'user',
      updatedAt: Date.now()
    })
    return { at: id, message }
  }

  appendAssistant(sid: string, text: string): { at: string; message: WebMessage } {
    const list = [...(this.histories.get(sid) ?? [])]
    const id = String(Math.max(0, ...list.map((m) => Number(m.id) || 0)) + 1)
    const message: WebMessage = { id, role: 'assistant', parts: [{ k: 'text', text }] }
    list.push(message)
    this.histories.set(sid, list)
    this.patchSession(sid, {
      preview: text,
      previewRole: 'assistant',
      updatedAt: Date.now(),
      busy: false,
      status: undefined,
      since: undefined
    })
    return { at: id, message }
  }

  setBusy(sid: string, busy: boolean, status?: string): void {
    this.patchSession(sid, { busy, ...(busy ? { status, since: Date.now() } : { status: undefined, since: undefined }) })
    const cur = this.runtimeState.get(sid)
    const next = new Map(this.runtimeState)
    next.set(sid, { ...(cur ?? {}), busy, ...(busy ? { task: status } : { waiting: cur?.waiting ?? false }) })
    this.runtimeState = next
    this.notify()
  }

  archive(sid: string, archived: boolean): void {
    this.patchSession(sid, { archived: archived || undefined })
  }

  remove(sid: string): void {
    this.sessionsState = this.sessionsState.filter((s) => s.id !== sid)
  }

  setModel(sid: string, ref: string): void {
    const [providerId, ...rest] = ref.split(':')
    const modelId = rest.join(':')
    const provider = this.modelData.providers.find((p) => p.id === providerId)
    const model = provider?.models.find((m) => m.id === modelId)
    this.patchSession(sid, { model: ref, modelName: model?.name ?? modelId })
  }

  addSession(session: WebSession): void {
    this.sessionsState = [...this.sessionsState, session]
  }

  models(): WebModel[] {
    return this.modelData.providers.flatMap((p) =>
      p.models
        .filter((m) => m.enabled)
        .map((m) => ({ ref: `${p.id}:${m.id}`, name: m.name, provider: p.name }))
    )
  }

  personas(): WebPersona[] {
    return PERSONAS
  }

  /** 模拟电脑端 `send` 的校验（`main/services/remote/web/adapter.ts` 的 sendText）：等用户处理、没有可用模型（进行中带附件电脑端收，走插入）。 */
  rejectSend(sid: string, _text: string, _files?: string[]): string | undefined {
    const rt = this.runtimeState.get(sid)
    if (rt?.waiting) return t('mockSendWaiting')
    if (sid === MOCK_NO_MODEL_MEMBER) return t('mockSendNoModel')
    return undefined
  }

  // ── 内部状态 ──
  private patchSession(sid: string, patch: Partial<WebSession>): void {
    this.sessionsState = this.sessionsState.map((s) => (s.id === sid ? { ...s, ...patch } : s))
  }

  private setBoard(fn: (cur: PlusBoardData) => PlusBoardData): void {
    const next = fn(this.boardState)
    if (next === this.boardState) return
    this.boardState = next
    this.notify()
  }

  private removeRequest(id: string): void {
    this.requestsState = this.requestsState.filter((x) => x.block.id !== id)
    this.notify()
  }

  private fail(message: string): { ok: false; message: string } {
    this.toast(message, false)
    return { ok: false, message }
  }

  private async handleReq(item: PlusRequest, choice: string, payload?: { replace?: boolean; rejectReason?: string; note?: string; groups?: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] } }): Promise<{ ok: boolean; message?: string }> {
    const b = item.block
    // 「有疑问」(#240)：不结案，卡留在停等列表里，AI 下一轮带问题回来。mock 只回 ok、不动卡。
    if (choice === 'discuss') return { ok: true }
    if (b.kind === 'reqknowledge' || b.kind === 'reqresearch') {
      if (choice !== 'accept' && choice !== 'reject') return { ok: true }
      this.requestsState = this.requestsState.map((request) =>
        request.block.id === b.id
          ? { ...request, block: { ...b, status: choice === 'accept' ? 'accepted' : 'rejected' } }
          : request
      )
      this.notify()
      return { ok: true }
    }
    if (b.kind === 'reqcloseout') {
      if (choice === 'reject') {
        this.removeRequest(b.id)
        this.toast(t('boardCloseoutCanceled'))
        return { ok: true }
      }
      if (choice !== 'accept') return { ok: true }
      const c = this.boardState.cards.find((x) => x.id === b.cardId)
      if (!c) return this.fail(t('boardCorrectionUnknownCard'))
      this.act.closeout(c.id, payload?.groups ?? b.groups)
      this.removeRequest(b.id)
      this.toast(t('boardCloseoutDone'))
      return { ok: true }
    }
    if (b.kind === 'reqadvance') {
      if (choice !== 'accept') {
        this.removeRequest(b.id)
        return { ok: true }
      }
      const c = this.boardState.cards.find((x) => x.id === b.cardId)
      if (!c) return this.fail(t('boardCorrectionUnknownCard'))
      const known = (v: string): v is MobileColumn => v === 'clarified' || v === 'planned' || v === 'building'
      const to: MobileColumn | null = known(b.to) ? b.to : nextColumn(c.column)
      if (!to) return this.fail(t('reqErrUnknown'))
      const gate = evaluateGate(c, to, gateOptsOf(this.guardLevel))
      if (!gate.ok) return this.fail(gate.missing.join('；'))
      this.act.setColumn(c.id, to)
      this.removeRequest(b.id)
      this.toast(t('boardAdvanceTo', { col: colLabel(to) }))
      return { ok: true }
    }
    if (b.kind === 'reqdecision') {
      const c = this.boardState.cards.find((x) => (x.decisions ?? []).some((d) => d.id === b.id))
      if (!c) return this.fail(t('boardCorrectionUnknownCard'))
      if (choice === 'accept') this.act.decisionSetStatus(c.id, b.id, 'confirmed', undefined, payload?.replace)
      else if (choice === 'reject') {
        this.act.decisionSetStatus(c.id, b.id, 'rejected')
        if (payload?.rejectReason) this.act.decisionSetRejectReason(c.id, b.id, payload.rejectReason)
      } else return { ok: true }
      this.removeRequest(b.id)
      return { ok: true }
    }
    if (b.kind === 'reqdraft') {
      if (choice === 'accept') {
        const c = this.boardState.cards.find((x) => x.seq === b.seq)
        if (!c) return this.fail(t('boardCorrectionUnknownCard'))
        this.act.confirmDraft(c.id)
        if (b.claim !== false) this.act.claim(c.id, item.sid, b.sessionTitle)
      }
      this.removeRequest(b.id)
      return { ok: true }
    }
    if (b.kind === 'reqcard') {
      if (choice === 'accept') {
        const out = await this.act.create({ title: b.title, kind: b.cardKind, cardType: 'item', draft: false, owner: '' })
        if (out.cardId) await this.act.claim(out.cardId, item.sid, b.sessionTitle)
      }
      this.removeRequest(b.id)
      return { ok: true }
    }
    if (b.kind === 'reqcorrection') {
      if (choice === 'reject') {
        this.removeRequest(b.id)
        this.toast(t('boardCorrectionDismissed'))
        return { ok: true }
      }
      if (choice !== 'accept') return { ok: true }
      const src = b.source ? this.boardState.cards.find((x) => x.id === b.source!.id) : undefined
      const dst = b.target ? this.boardState.cards.find((x) => x.id === b.target!.id) : undefined
      if (!src || !dst) return this.fail(t('boardCorrectionConfirmFailed'))
      const moving = b.records.map((r) => r.refId).filter((x): x is string => !!x)
      const moved = src.comments.filter((c) => moving.includes(c.id))
      if (moved.length !== b.total) return this.fail(t('boardCorrectionConfirmFailed'))
      for (const m of moved) {
        this.act.commentDelete(src.id, m.id)
        this.act.commentAdd(dst.id, m.body, { blocking: false })
      }
      const done = t('boardCorrectionDone', { n: b.total, from: String(b.source!.seq), to: String(b.target!.seq) })
      this.act.commentAdd(dst.id, done, { blocking: false })
      this.removeRequest(b.id)
      this.toast(done)
      return { ok: true }
    }
    return { ok: true }
  }

  private closeoutLaunch = (id: string): boolean => {
    const c = this.boardState.cards.find((x) => x.id === id)
    if (!c) return false
    const rid = `rg_${id}_${++this.seq}`
    this.requestsState = [
      ...this.requestsState,
      {
        sid: MAIN_SID,
        block: {
          kind: 'reqcloseout',
          id: rid,
          cardId: c.id,
          seq: c.seq,
          title: c.title,
          groups: { stable1: [], stable2: [], improve1: [], improve2: [] }
        }
      }
    ]
    this.notify()
    const stable1 = c.comments
      .filter((x) => !x.parentId)
      .slice(-2)
      .map((x) => x.body)
    const improve2 = (c.decisions ?? []).filter((d) => d.status === 'rejected').map((d) => `避免：${d.conclusion}`)
    // 模拟分析耗时。1.2s 时走查脚本从看板点完结项再切回会话页，常常赶不上「正在分析」那一眼（E2E 负载下更明显），放到 2.5s。
    window.setTimeout(() => {
      this.requestsState = this.requestsState.map((x) =>
        x.block.id === rid && x.block.kind === 'reqcloseout'
          ? {
              ...x,
              block: {
                ...x.block,
                groups: {
                  stable1: stable1.length ? stable1 : ['（mock 候选）这次定下来的事实'],
                  stable2: ['（mock 候选）值得沉淀的做法'],
                  improve1: ['（mock 候选）下次该照做的有效经验'],
                  improve2: improve2.length ? improve2 : ['（mock 候选）下次该避免的弯路']
                }
              }
            }
          : x
      )
      this.notify()
    }, 2500)
    return true
  }

  private buildPlus(): PlusSource {
    return {
      board: this.boardState,
      act: this.act,
      requests: this.requestsState,
      reqAct: this.reqAct,
      members: MEMBERS,
      membersLoaded: true,
      runtime: this.runtimeState,
      mainSid: MAIN_SID,
      mainTitle: t('mockMainTitle'),
      closeoutLaunch: this.closeoutLaunch,
      modelSettings: this.modelSettings,
      display: { level: this.displayLevel, act: this.displayAct },
      guardLevel: this.guardLevel,
      update: { ...this.mockUpdate.data(), act: this.mockUpdate.act },
      previews: { items: PREVIEWS },
      chatLive: (sid) => this.chat.live(sid),
      chatAct: this.chat.act,
      chatRewind: true,
      // #203 占位块按需拉取：mock 直接查内存表（键 `${sid}|${src}|${id}`），查不到回 not-found（同电脑端删轮后的表现）。
      chatThinking: (sid, src, id) => {
        const text = MOCK_THINKING[`${sid}|${src}|${id}`]
        return Promise.resolve(text === undefined ? { ok: false as const, error: 'not-found' as const } : { ok: true as const, text })
      },
      chatReturned: (cb) => {
        this.returnedSubs.add(cb)
        return () => {
          this.returnedSubs.delete(cb)
        }
      }
    }
  }

  private notify(): void {
    this.snapshot = { plus: this.buildPlus() }
    for (const l of [...this.listeners]) l()
  }
}

/** 开发预览入口调用：只在 `?mock=1` 且 DEV 下创建。 */
export function createMockBackend(): MockBridge {
  return new MockBackend()
}
