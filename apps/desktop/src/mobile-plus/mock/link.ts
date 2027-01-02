import type { LinkEvents, LinkPhase } from '../../mobile/link'
import { gzipSync, strToU8 } from 'fflate'
import { t } from '../strings'
import { WEB_PROTOCOL_VERSION, type WebClientFrame, type WebMessage, type WebModel, type WebPersona, type WebServerFrame, type WebSession } from '../../shared/remote-web'
import { PROMPT_SAMPLES } from './data'
import { previewHtmlFor } from './previews'

/**
 * mock 传输层：实现与真实 `Link` 同一组公开方法，不建 WebSocket、不做加密握手。
 * `App` 在 mock 模式下用它替代 `new Link(...)`，其余状态推进仍走真实 `onFrame` 处理。
 */
/** #286：mock 上传过的附件（uid + 原文件名），插入消息撤回时原样还带 uid 的对象，供手机端放回输入框。 */
export interface MockUploaded {
  uid: string
  name: string
}

export interface MockLinkHost {
  readonly deskId: string
  readonly computer: string
  sessions(): WebSession[]
  history(sid: string): WebMessage[]
  appendUser(sid: string, text: string, files?: string[]): { at: string; message: WebMessage }
  appendAssistant(sid: string, text: string): { at: string; message: WebMessage }
  setBusy(sid: string, busy: boolean, status?: string): void
  archive(sid: string, archived: boolean): void
  remove(sid: string): void
  setModel(sid: string, ref: string): void
  addSession(session: WebSession): void
  session(sid: string): WebSession | undefined
  /** 发送前的校验（同电脑端 `send`）：返回拒绝原因，undefined = 收下。 */
  rejectSend(sid: string, text: string, files?: string[]): string | undefined
  /** #121 流式回复：由 mock 后端按 `MOCK_STREAM` 逐帧推进草稿（返回 true 表示这一轮由它收尾，不走固定的 700ms 回执）。 */
  streamReply?(sid: string, text: string, insert: boolean, files?: MockUploaded[]): boolean
  /** 停止这一轮的模拟流式（用户点了停止）。 */
  stopStream?(sid: string): void
  models(): WebModel[]
  personas(): WebPersona[]
}

export class MockLink {
  private closed = true
  private connected = false
  private timers = new Set<number>()
  private replies = new Map<string, number>()
  /** 上传过的附件：uid → 原文件名（发送时电脑端按文件名记进待送达 / 对话记录，mock 照此还原）。 */
  private uploaded = new Map<string, string>()
  private seq = 0

  constructor(
    private host: MockLinkHost,
    private ev: LinkEvents,
    private deviceName: string
  ) {}

  get deskId(): string {
    return this.host.deskId
  }

  /** 与真实 `Link.ready` 对齐（#138 阶段 3 的 PreviewFrame 只在 ready 后拉原型）。 */
  get ready(): boolean {
    return !this.closed && this.connected
  }

  start(): void {
    this.closed = false
    this.connected = false
    this.ev.onPhase({ kind: 'connecting', step: 0 })
    this.later(() => {
      if (this.closed) return
      this.connected = true
      const ok: WebServerFrame = {
        t: 'ok',
        v: WEB_PROTOCOL_VERSION,
        desk: { id: this.host.deskId, computer: this.host.computer },
        device: { id: 'mock-device', name: this.deviceName },
        sessions: this.host.sessions(),
        prompts: PROMPT_SAMPLES,
        vapid: null
      }
      this.ev.onFrame(ok)
      this.ev.onFrame({ t: 'personas', list: this.host.personas() })
      this.ev.onPhase({ kind: 'ready' })
    }, 30)
  }

  /**
   * #140 mock 的「重启并安装」：断开一下再 ready，让设置页的 RestartingRow 走真实的
   * 「观察断开 → 重连带回 plus_update → 清待重启」路径（mock 的 plus 是注入的，不会自己 reset）。
   */
  simulateReconnect(delay = 900): void {
    if (this.closed) return
    this.connected = false
    this.ev.onPhase({ kind: 'connecting', step: 0 })
    this.later(() => {
      if (this.closed) return
      this.connected = true
      this.ev.onPhase({ kind: 'ready' })
    }, delay)
  }

  stop(): void {
    this.closed = true
    this.connected = false
    for (const id of this.timers) window.clearTimeout(id)
    this.timers.clear()
    for (const id of this.replies.values()) window.clearTimeout(id)
    this.replies.clear()
  }

  private later(fn: () => void, ms: number): number {
    const id = window.setTimeout(() => {
      this.timers.delete(id)
      fn()
    }, ms)
    this.timers.add(id)
    return id
  }

  private emitHistory(sid: string): void {
    const messages = this.host.history(sid)
    this.ev.onFrame({ t: 'history', sid, messages, start: 0, end: messages.length, total: messages.length })
  }

  private emitSession(sid: string): void {
    const s = this.host.session(sid)
    if (s) this.ev.onFrame({ t: 'session', s })
  }

  private emitSessions(): void {
    this.ev.onFrame({ t: 'sessions', list: this.host.sessions() })
  }

  /** #121 流式收尾 / 会话动作改写历史后：把最新历史与会话帧推给 App。 */
  syncSession(sid: string): void {
    if (this.closed) return
    this.emitHistory(sid)
    this.emitSession(sid)
  }

  send(f: WebClientFrame): boolean {
    if (this.closed) return false
    switch (f.t) {
      case 'history':
        this.emitHistory(f.sid)
        return true
      case 'read':
      case 'visible':
      case 'bye':
        return true
      case 'refresh':
        this.emitSessions()
        return true
      case 'stop': {
        const timer = this.replies.get(f.sid)
        if (timer) {
          window.clearTimeout(timer)
          this.timers.delete(timer)
          this.replies.delete(f.sid)
        }
        this.host.stopStream?.(f.sid)
        this.host.setBusy(f.sid, false)
        this.emitSession(f.sid)
        return true
      }
      case 'send':
        this.sendText(f.sid, f.text, f.files)
        return true
      default:
        return true
    }
  }

  refresh(): void {
    this.send({ t: 'refresh' })
  }

  history(sid: string, opts: { before?: number } = {}): void {
    this.send({ t: 'history', sid, before: opts.before })
  }

  async models(): Promise<WebModel[] | null> {
    return this.host.models()
  }

  stopTurn(sid: string): void {
    this.send({ t: 'stop', sid })
  }

  async sendText(sid: string, text: string, files?: string[]): Promise<{ ok: boolean; message?: string; at?: string }> {
    if (this.closed) return { ok: false, message: t('notConnected') }
    const refused = this.host.rejectSend(sid, text, files)
    if (refused) return { ok: false, message: refused }
    const names = files?.map((uid) => this.uploaded.get(uid) ?? uid)
    // #286：插入消息撤回时要把附件的上传 uid 还回来（`TakenInserts.attachments[].uid`），mock 一并带下去。
    const uploaded: MockUploaded[] = (files ?? []).map((uid) => ({ uid, name: this.uploaded.get(uid) ?? uid }))
    /*
     * #121：发送时会话正忙 → 这条是「待送达的插入消息」（带附件也一样），mock 记下来供「撤回」取回。
     * 与主进程一致（`chat-turns.ts` 的 `insertMessage`）：插入**不立刻**进对话记录，那时界面上只有输入框上方的
     * 待送达胶囊，要等这一轮收尾才由流式模拟按发送顺序补进历史（见 `mock/chat.ts` 的收尾步）；因此回执也不带
     * 对话记录的 id。手机端不该把它当普通消息先显示在对话流里。
     */
    const insert = this.host.session(sid)?.busy === true
    let at: string | undefined
    if (!insert) {
      at = this.host.appendUser(sid, text, names).at
      this.emitHistory(sid)
    }
    // #287 进行中状态按电脑端 `adapter.ts` 的真实口径给短句（turn_start → `正在处理…`），不把用户正文塞进 status；
    // 插入消息（这一轮还在跑）不抢当前轮的状态，沿用会话已有的那条。
    const status = insert ? this.host.session(sid)?.status : t('statusWorking')
    this.host.setBusy(sid, true, status)
    this.emitSession(sid)
    const existing = this.replies.get(sid)
    if (existing) {
      window.clearTimeout(existing)
      this.timers.delete(existing)
    }
    // #121：有流式模拟时由它逐帧推进草稿并收尾（带附件的也一样）；没有（测试 harness）才走原来的 700ms 固定回执。
    if (this.host.streamReply?.(sid, text, insert, uploaded)) return { ok: true, at }
    const timer = this.later(() => {
      this.replies.delete(sid)
      if (this.closed) return
      const reply = text.trim() ? '收到，已记在当前对话里。' : '收到附件了。'
      this.host.appendAssistant(sid, reply)
      this.host.setBusy(sid, false)
      this.emitHistory(sid)
      this.emitSession(sid)
    }, 700)
    this.replies.set(sid, timer)
    return { ok: true, at }
  }

  createSession(personaId?: string): { sid: string; done: Promise<string | null> } | null {
    if (this.closed) return null
    const rand = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0')
    const sid = `sess_${Date.now().toString(36).slice(-8)}_${rand}`
    const now = Date.now()
    this.host.addSession({
      id: sid,
      title: t('newChat'),
      personaId: personaId ?? 'general',
      createdAt: now,
      updatedAt: now,
      preview: '',
      busy: false,
      waiting: false,
      kind: 'chat'
    })
    this.emitSessions()
    return { sid, done: Promise.resolve(null) }
  }

  async result(frame: (rid: string) => WebClientFrame): Promise<{ ok: boolean; message: string }> {
    if (this.closed) return { ok: false, message: t('notConnected') }
    const rid = `rid_${++this.seq}`
    const f = frame(rid)
    switch (f.t) {
      case 'archive':
        this.host.archive(f.sid, f.archived)
        this.emitSessions()
        return { ok: true, message: '' }
      case 'delete':
        this.host.remove(f.sid)
        this.emitSessions()
        return { ok: true, message: '' }
      case 'set_model':
        this.host.setModel(f.sid, f.ref)
        this.emitSession(f.sid)
        return { ok: true, message: '' }
      /* 判据用：把 action 帧（如 plan 的 {k:'plan',key,d}）记到页面上，供 Playwright 读取，
         证明「批准并执行」走的是现有 plan 动作而不是只改了本地状态。mock 专属，生产构建不含。 */
      case 'action':
        ;(globalThis as unknown as { __mockActions?: unknown[] }).__mockActions = [
          ...(((globalThis as unknown as { __mockActions?: unknown[] }).__mockActions) ?? []),
          f
        ]
        return { ok: true, message: '' }
      case 'rename':
      case 'push':
      case 'task':
      default:
        return { ok: true, message: '' }
    }
  }

  async installTicket(): Promise<string | null> {
    return null
  }

  setPush(): Promise<{ ok: boolean; message: string }> {
    return Promise.resolve({ ok: true, message: '' })
  }

  async image(): Promise<string | null> {
    return null
  }

  async file(
    sid: string,
    tool: string,
    index: number,
    onProgress?: (p: number) => void
  ): Promise<{ ok: boolean; message?: string; name?: string; mime?: string; blob?: Blob }> {
    // 原型预览（#148）：按打开定位给一份 gzip 过的 mock HTML，走真实 `PreviewFrame` 的 gz 解压 + srcdoc 链路。
    const html = previewHtmlFor(sid, tool, index)
    if (html === undefined) return { ok: false, message: 'mock 预览没有文件内容' }
    onProgress?.(1)
    return { ok: true, name: `${sid}-${index}.html.gz`, mime: 'application/gzip', blob: new Blob([gzipSync(strToU8(html))], { type: 'application/gzip' }) }
  }

  async upload(_blob: Blob, _name: string, onProgress: (p: number) => void): Promise<{ uid?: string; message?: string }> {
    onProgress(1)
    const uid = `mock-up-${++this.seq}`
    this.uploaded.set(uid, _name)
    return { uid }
  }
}

export type MockLinkEvents = LinkEvents
export type MockLinkPhase = LinkPhase
