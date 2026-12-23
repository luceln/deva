import { RELEASES_URL, type UpdateMode, type UpdateRelease, type UpdateState } from '../../shared/update'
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
  state: UpdateState
}

/**
 * mock 的电脑端更新源（#140）：检查 → 有新版本 → 应用内下载（伪造进度）→ 已下载 → 重启并安装
 * （模拟断开重连、版本升到新版、状态回到已是最新）。只有 `?mock=1` 开发预览用，刷新恢复初始数据。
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
  let state: UpdateState = { phase: 'idle' }
  let progressTimer: number | null = null
  let checkTimer: number | null = null

  const setState = (next: UpdateState): void => {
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
      setState({ phase: 'checking' })
      checkTimer = window.setTimeout(() => {
        checkTimer = null
        if (version === NEXT_VERSION) setState({ phase: 'latest' })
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
    }
  }

  return {
    data: () => ({ version, installMode, state }),
    act
  }
}
