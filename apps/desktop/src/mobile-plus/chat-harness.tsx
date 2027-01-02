/** 临时验收页（验完即删）：二开 ChatPage（非 mock 壳、无 .mx-mock）带二开数据，验 .mx 样式命中停靠区 / 状态行。 */
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import type { ChatExt } from '../mobile/app-bridge'
import type { Store } from '../mobile/App'
import { ChatPage } from '../mobile/chat'
import { PendingDock } from './features/cards/Dock'
import { RequestCard } from './features/cards/ReqCard'
import { ChatStatus, chatStatusTasks } from './features/members/Members'
import type { PlusSource } from './plus-types'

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
  kind: 'chat' as const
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

/** 原版 ChatPage 的插槽：直接拼成二开的样子（真 App 里由 plus-bridge 的 useBridgeState 给）。 */
const store = {
  link: null,
  sessions: new Map([[sid, session]]),
  personas: new Map(),
  hist: new Map(),
  prompts: new Map(),
  outbox: new Map(),
  phase: { kind: 'ready' },
  ready: true,
  deskId: 'd1',
  back: noop,
  open: noop,
  toast: noop,
  markSeen: noop,
  act: noop,
  outboxOps: {},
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

const plus = (store as unknown as { plus: PlusSource }).plus

const ext: ChatExt = {
  className: 'mx',
  session,
  history: store.hist.get(sid),
  seed: session.personaId,
  busy: session.busy,
  waiting: session.waiting,
  afterOutgoing: <RequestCard item={plus.requests[0]} act={plus.reqAct} onOpenCard={noop} />,
  footer: (composer) => (
    <>
      {/* #287：状态行与真实连接同一份取数逻辑（当前进行中的任务）。 */}
      <ChatStatus tasks={chatStatusTasks(sid, session, members, runtime)} />
      <PendingDock items={plus.requests.filter((r) => r.sid === sid)} act={plus.reqAct} onOpenCard={noop} onNotice={noop} />
      {composer}
    </>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <div className="app">
    <ChatPage store={store} sid={sid} ext={ext} />
  </div>
)
