/** 临时验收页（验完即删）：二开 ChatPage（非 mock 壳、无 .mx-mock）带二开数据，验 .mx 样式命中停靠区 / 状态行。 */
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import type { Store } from './fork/App'
import { ChatPage } from './fork/chat'

const sid = 's1'
const now = Date.now()
const noop = (): void => {}
const asyncOk = (): Promise<{ ok: boolean }> => Promise.resolve({ ok: true })

const session = {
  id: sid,
  title: '审查',
  personaId: 'general',
  createdAt: now - 60000,
  updatedAt: now,
  preview: '',
  busy: true,
  waiting: true,
  kind: 'chat'
}

const members = [
  { id: 'm_review', name: '审查', duty: '审查代码', parentSid: 's1', parentName: '主对话' },
  { id: 'm_verify', name: '验收', duty: '跑真机', parentSid: 's1', parentName: '主对话' }
]
const runtime = new Map([
  ['s1', { busy: true, waiting: false, since: now - 5000, task: '接真实 App 与 mock 数据' }],
  ['m_review', { busy: true, waiting: true, since: now - 5000 }],
  ['m_verify', { busy: false, waiting: false }]
])

const reqBlock = {
  kind: 'reqadvance',
  id: 'r_harness',
  cardId: 'card_99',
  seq: 99,
  title: '真实路径测试推进卡',
  from: 'planned',
  to: 'building',
  basis: '方案已确认',
  gates: [{ column: 'building', ok: true, evidence: ['方案已确认', '方案决策已确认'], missing: [] }],
  targets: []
}

const store = {
  link: null,
  deskId: 'd1',
  computer: '测试电脑',
  desks: [],
  phase: { kind: 'ready' },
  ready: true,
  sessions: new Map([[sid, session]]),
  personas: new Map(),
  tasks: [],
  prompts: new Map(),
  hist: new Map(),
  seen: new Map(),
  syncedAt: now,
  vapid: null,
  deviceName: '手机',
  filter: { kind: 'all' },
  setFilter: noop,
  open: noop,
  back: noop,
  overlay: null,
  setOverlay: noop,
  toast: noop,
  act: noop,
  markSeen: noop,
  switchDesk: noop,
  disconnect: () => Promise.resolve(),
  removeComputer: () => Promise.resolve(),
  rename: () => Promise.resolve(),
  notify: 'off',
  enableNotify: () => Promise.resolve(),
  disableNotify: () => Promise.resolve(),
  textSize: 'md',
  setTextSize: noop,
  theme: 'system',
  setTheme: noop,
  nativeInstall: null,
  installed: true,
  outbox: new Map(),
  outboxOps: {},
  ops: {},
  plus: {
    board: { projects: [], cards: [] },
    act: {},
    requests: [{ sid, block: reqBlock }],
    reqAct: asyncOk,
    members,
    runtime,
    mainSid: 's1',
    mainTitle: '主对话',
    closeoutLaunch: noop
  }
} as unknown as Store

ReactDOM.createRoot(document.getElementById('root')!).render(
  <div className="app">
    <ChatPage store={store} sid={sid} />
  </div>
)
