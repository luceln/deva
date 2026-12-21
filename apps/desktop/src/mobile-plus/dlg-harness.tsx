/** 临时验收页（验完即删）：单独挂原版设置页，走非 .mx 路径验原版对话框与下拉关闭。 */
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import type { Store } from '../mobile/App'
import { Settings } from '../mobile/settings'

declare global {
  interface Window {
    __renamed?: string
  }
}

window.__renamed = undefined

const noop = (): void => {}
const done = (): Promise<void> => Promise.resolve()

const store = {
  desks: [],
  computer: '测试电脑',
  deskId: 'd1',
  ready: true,
  phase: { kind: 'ready' },
  notify: 'off',
  vapid: null,
  enableNotify: done,
  disableNotify: done,
  theme: 'system',
  setTheme: noop,
  textSize: 'md',
  setTextSize: noop,
  deviceName: '手机',
  rename: (name: string) => {
    window.__renamed = name
    return done()
  },
  disconnect: done,
  removeComputer: done,
  switchDesk: noop,
  setOverlay: noop,
  open: noop,
  back: noop,
  plus: undefined
} as unknown as Store

ReactDOM.createRoot(document.getElementById('root')!).render(<Settings store={store} />)
