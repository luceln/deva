/**
 * 开发走查用：把真实 `App` 挂在一个只发帧的假 Link 上，用来验真实连接的 plus 消费层
 * （`plus_caps` / 分块快照 / delta / rev 乱序 / 无 plus_caps 时入口隐藏）。
 * 与 `?mock=1` 不同：这里 `getPlus` 省略，`plus` 走 `App` 的 `onFrame` → `RealPlusClient`。
 */
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import { createMockBridge, type MockBridge } from './plus-bridge'
import { App } from '../mobile/App'
import type { Auth, Link, LinkEvents } from '../mobile/link'
import { WEB_PROTOCOL_VERSION, type WebClientFrame, type WebServerFrame, type WebSession } from '../shared/remote-web'

declare global {
  interface Window {
    __plusHarness?: { emit(frame: WebServerFrame): void; sent: WebClientFrame[] }
  }
}

const now = Date.now()
const SESSIONS: WebSession[] = [
  {
    id: 's1',
    title: '测试对话',
    personaId: 'general',
    createdAt: now - 60_000,
    updatedAt: now,
    preview: '你好',
    busy: false,
    waiting: false,
    kind: 'chat',
    members: [
      { id: 'm_backend', name: '后端' },
      { id: 'm_review', name: '审查' },
      { id: 'm_verify', name: '验收' },
      { id: 'm_removed', name: '已移除' }
    ]
  }
]

class HarnessLink {
  private stopped = false
  private timers = new Set<number>()

  constructor(private readonly ev: LinkEvents) {}

  private later(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      this.timers.delete(id)
      if (!this.stopped) fn()
    }, ms)
    this.timers.add(id)
  }

  start(): void {
    this.stopped = false
    this.ev.onPhase({ kind: 'connecting', step: 0 })
    this.later(() => {
      this.ev.onFrame({
        t: 'ok',
        v: WEB_PROTOCOL_VERSION,
        desk: { id: 'harness-desk', computer: '测试电脑' },
        device: { id: 'harness-device', name: '手机' },
        sessions: SESSIONS,
        prompts: [],
        vapid: null
      })
      this.ev.onFrame({ t: 'personas', list: [] })
      this.ev.onPhase({ kind: 'ready' })
    }, 10)
  }

  stop(): void {
    this.stopped = true
    for (const id of this.timers) window.clearTimeout(id)
    this.timers.clear()
  }

  send(f: WebClientFrame): boolean {
    if (this.stopped) return false
    sent.push(f)
    if (f.t === 'history') {
      this.ev.onFrame({
        t: 'history',
        sid: f.sid,
        messages: [{ id: '1', role: 'assistant', parts: [{ k: 'text', text: '你好' }] }],
        start: 0,
        end: 1,
        total: 1
      })
    }
    return true
  }

  history(sid: string): void {
    this.send({ t: 'history', sid })
  }

  refresh(): void {
    this.send({ t: 'refresh' })
  }

  async models(): Promise<never[]> {
    return []
  }

  async setPush(): Promise<{ ok: boolean; message: string }> {
    return { ok: true, message: '' }
  }

  async result(): Promise<{ ok: boolean; message: string }> {
    return { ok: true, message: '' }
  }

  private seq = 0
  private up = 0

  /** 走查用：附件上传直接给一个 id（不真传字节），`sendText` 的 `files` 里能看到它。 */
  async upload(_blob: Blob, _name: string, onProgress: (p: number) => void): Promise<{ uid?: string; message?: string }> {
    onProgress(1)
    return { uid: `h-up-${++this.up}` }
  }

  async sendText(sid: string, text: string, files?: string[]): Promise<{ ok: boolean; message?: string; at?: string }> {
    // 记下界面真正发出的 `send` 帧，测试据此断言 sid 是成员 id、走的是同一条发消息通道。
    sent.push({ t: 'send', sid, text, cid: `h${++this.seq}`, ...(files?.length ? { files } : {}) })
    return { ok: true }
  }

  stopTurn(): void {}

  createSession(): { sid: string; done: Promise<string | null> } | null {
    return null
  }
}

let events: LinkEvents | null = null
const sent: WebClientFrame[] = []
const listeners = new Set<() => void>()

const mock: MockBridge = {
  deskId: 'harness-desk',
  computer: '测试电脑',
  desks: [],
  createLink: (_deskId: string, _auth: Auth, ev: LinkEvents) => {
    events = ev
    return new HarnessLink(ev) as unknown as Link
  },
  subscribe: (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  // 故意不提供 getPlus：让 App 走真实帧消费路径。
  setToast: () => undefined
}

window.__plusHarness = {
  emit: (frame: WebServerFrame) => {
    events?.onFrame(frame)
  },
  sent
}

ReactDOM.createRoot(document.getElementById('root')!).render(<App bridge={createMockBridge(mock)} />)
