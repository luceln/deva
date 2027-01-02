import {
  RELEASES_URL,
  type UpdateMode,
  type UpdateRelease,
  type UpdateState,
  type UpdateStateInput
} from '../../shared/update'
import type { PlusUpdateAct, PlusUpdateActOutcome } from '../plus-types'

/** mock 电脑当前版本 / 检查到的下一版（`?mock=1` 走完整更新状态机用）。 */
const CURRENT_VERSION = '0.1.18-plus.5'
// #142 边界样例：下一版用超长的预发布版本号（无空格长串 ≥40），验证设置页「当前版本」行在窄屏下的折行。
const NEXT_VERSION = '0.1.18-plus.6-canary.20261223.build.abcdef0123456789'
const NEXT_RELEASE: UpdateRelease = {
  version: NEXT_VERSION,
  pageUrl: `${RELEASES_URL}/tag/v${NEXT_VERSION}`
}
const SETUP_FILE = `DevaPlus-${NEXT_VERSION}-setup.exe`

export interface MockUpdateData {
  version: string
  installMode: UpdateMode
  /** #155：电脑端是否接收预览版更新，默认关闭。 */
  acceptPreview: boolean
  state: UpdateState
}

/**
 * mock 的电脑端更新源（#140）：检查 → 有新版本 → 应用内下载（伪造进度）→ 已下载 → 重启并安装
 * （模拟断开重连、版本升到新版、状态回到已是最新）。只有 `?mock=1` 开发预览用，刷新恢复初始数据。
 * #155 的「接收预览版更新」不随 phase 变，由 `snapshotState` 统一并进 `UpdateState`（同电脑端 `updater.ts`）。
 */
export function createMockUpdate({
  notify,
  reconnect
}: {
  notify(): void
  reconnect(): void
}): { data(): MockUpdateData; act: PlusUpdateAct } {
  const installMode: UpdateMode = 'auto'
  let version = CURRENT_VERSION
  let acceptPreview = false
  let state: UpdateStateInput = { phase: 'idle' }
  let progressTimer: number | null = null
  let checkTimer: number | null = null

  const snapshotState = (): UpdateState => ({ ...state, acceptPreview }) as UpdateState
  const setState = (next: UpdateStateInput): void => {
    state = next
    notify()
  }
  const clearProgress = (): void => {
    if (progressTimer !== null) window.clearInterval(progressTimer)
    progressTimer = null
  }
  const clearCheck = (): void => {
    if (checkTimer !== null) window.clearTimeout(checkTimer)
    checkTimer = null
  }

  const act: PlusUpdateAct = {
    check: async (): Promise<PlusUpdateActOutcome> => {
      if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'downloaded') {
        return { ok: false, message: '电脑端正在更新，请稍后再试' }
      }
      clearCheck()
      // #155：本轮走哪条通道在发起检查时定下；检查途中切开关会把这轮作废（见 setAcceptPreview）。
      const preview = acceptPreview
      setState({ phase: 'checking' })
      checkTimer = window.setTimeout(() => {
        checkTimer = null
        // 关着只认正式版：mock 里没有比当前更高的正式版，直接「已是最新」（不报出预览版号）；开着才把 NEXT_VERSION 当候选。
        if (!preview || version === NEXT_VERSION) setState({ phase: 'latest' })
        else setState({ phase: 'available', release: NEXT_RELEASE, mode: installMode, file: SETUP_FILE })
      }, 900)
      return { ok: true }
    },
    download: async (): Promise<PlusUpdateActOutcome> => {
      if (state.phase !== 'available') return { ok: false, message: '现在没有可下载的新版本' }
      if (state.mode !== 'auto') return { ok: false, message: '这台电脑的安装方式不支持远程安装' }
      const release = state.release
      let percent = 0
      clearProgress()
      setState({ phase: 'downloading', release, percent })
      progressTimer = window.setInterval(() => {
        percent = Math.min(100, percent + 7)
        if (percent >= 100) {
          clearProgress()
          setState({ phase: 'downloaded', release })
          return
        }
        if (state.phase === 'downloading') setState({ phase: 'downloading', release, percent })
      }, 120)
      return { ok: true }
    },
    // #285：取消下载：正在下载 → 停掉进度、回到 idle（不派发 error 态）；其余状态回 busy（界面当无操作）。
    cancel: async (): Promise<PlusUpdateActOutcome> => {
      if (state.phase !== 'downloading') return { ok: false, error: 'busy', message: '当前没有在下载更新' }
      clearProgress()
      setState({ phase: 'idle' })
      return { ok: true }
    },
    install: async (): Promise<PlusUpdateActOutcome> => {
      if (state.phase !== 'downloaded') return { ok: false, message: '新版本还没下载完，请稍后再试' }
      const release = state.release
      window.setTimeout(() => {
        clearProgress()
        version = release.version
        setState({ phase: 'latest' })
        reconnect()
      }, 350)
      return { ok: true }
    },
    setAcceptPreview: async (next: boolean): Promise<PlusUpdateActOutcome> => {
      // 与电脑端 updater.ts 的 syncAcceptPreview 同口径：值没变就不动、不推。
      if (acceptPreview === next) return { ok: true }
      acceptPreview = next
      // 在途检查是按旧通道查的，作废（电脑端靠 checkSeq 丢弃结果）：清掉 timer，结果不会再推出来。
      clearCheck()
      // 下载中 / 已下好：正在下的还是那一版，phase 与进度不动，只让新开关值随快照广播出去。
      if (state.phase === 'downloading' || state.phase === 'downloaded') {
        notify()
        return { ok: true }
      }
      // 其余 phase（含 checking / available / latest / error / idle）：旧候选作废，回 idle。
      setState({ phase: 'idle' })
      return { ok: true }
    }
  }

  return {
    data: () => ({ version, installMode, acceptPreview, state: snapshotState() }),
    act
  }
}
