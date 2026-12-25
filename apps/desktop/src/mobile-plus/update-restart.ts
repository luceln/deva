import { useEffect, useState, useSyncExternalStore } from 'react'
import { prefGet, prefSet } from '../mobile/vault'

/**
 * #140 电脑端更新：点「重启并安装」后手机端的等待态。
 *
 * 状态落 localStorage（`prefGet/prefSet`），跨设置页导航 / 刷新保留；**故意不挂在 PlusSource 门控里**：
 * 电脑端退出瞬间连接和 plus 能力会先消失，设置页仍要显示「正在重启并安装…」，直到重连后收到
 * 第一份 `plus_update` 才撤掉。否则断线那一刻设置页会闪回「检查更新」，用户会以为没生效。
 *
 * 清除规则：观察到断开（`connected=false`）且重连后收到第一份 `plus_update`；或 10 分钟兜底清掉，
 * 避免 localStorage 残留把设置页永久锁在重启提示。收到 `ok:false` 时不落待重启态。
 *
 * 成功提示：重连回来且电脑端下发的版本号与「重启前记录的版本」不同时，经 `onUpdated` 回调弹一次
 * 「已更新到 vX」（`observeRestartConnection` 里触发，调用方负责走 App 的 toast）。只弹一次——
 * 触发后立刻清掉等待态，之后再进设置页不会重复弹。是否新版始终以电脑端下发的 version 为准，
 * 手机端不自己比较版本号。
 */

export interface RestartPending {
  /** 重启前记录的电脑端版本（只用于重连后判断「版本是否真的变了」，不自行判新旧）。 */
  before: string
  at: number
  sawDisconnected: boolean
}

export interface RestartPendingView {
  version: string
  /** 超过 RESTART_SLOW_MS（60s）仍未回来：提示用户去电脑上确认 Deva 已启动。 */
  slow: boolean
}

const PREF = 'updateRestartPending'
/** #192 安装重启实测常需 1 分钟左右：超过 60s 还没连上就提示去电脑上确认（原 120s 太久，用户只看到转圈）。 */
export const RESTART_SLOW_MS = 60_000
export const RESTART_TIMEOUT_MS = 600_000

let current: RestartPending | null = load()
let revision = 0
const listeners = new Set<() => void>()

function load(): RestartPending | null {
  const raw = prefGet(PREF)
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<RestartPending> & { version?: unknown } | null
    if (!v || typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
    // 兼容旧数据：早期把目标版本存在 `version` 里，这里一并当作 before（最坏只是不再弹成功提示）。
    const before = typeof v.before === 'string' ? v.before : typeof v.version === 'string' ? v.version : null
    if (before === null) return null
    if (Date.now() - v.at >= RESTART_TIMEOUT_MS) {
      prefSet(PREF, null)
      return null
    }
    return { before, at: v.at, sawDisconnected: v.sawDisconnected === true }
  } catch {
    return null
  }
}

function persist(next: RestartPending | null): void {
  current = next
  prefSet(PREF, next ? JSON.stringify(next) : null)
  revision++
  for (const l of [...listeners]) l()
}

/** 用户确认重启后立刻落盘（乐观）：电脑端退出前后都能一直显示等待态。`before` 为重启前的版本号。 */
export function markRestartPending(before: string): void {
  persist({ before, at: Date.now(), sawDisconnected: false })
}

export function clearRestartPending(): void {
  if (current === null) {
    prefSet(PREF, null)
    return
  }
  persist(null)
}

/**
 * 由 `plus-bridge` 每次拿到连接就绪 / update 快照变化时调用：
 * `connected` = link 处于 ready；`hasUpdate` = 已经收到过 `plus_update`（plus.update 存在）；
 * `version` = 电脑端下发的当前版本（尚未拿到快照时为空串 / null）；`onUpdated` = 版本确实变了时回调一次。
 */
export function observeRestartConnection(
  connected: boolean,
  hasUpdate: boolean,
  version: string | null,
  onUpdated: (newVersion: string) => void
): void {
  if (!current) return
  if (Date.now() - current.at >= RESTART_TIMEOUT_MS) {
    clearRestartPending()
    return
  }
  if (!connected) {
    if (!current.sawDisconnected) persist({ ...current, sawDisconnected: true })
    return
  }
  // 必须先观察到断开再回来，否则点完确认、连接还在的这段时间会误清等待态。
  if (!current.sawDisconnected) return
  // 版本号还没下发（刚重连、快照未到）：不动，等下一份 plus_update。
  if (!hasUpdate || !version) return
  const changed = version !== current.before
  // 先清等待态（触发后就不会重复弹），版本确实变了才回调一次成功提示。
  clearRestartPending()
  if (changed) onUpdated(version)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getRevision(): number {
  return revision
}

export function useRestartPending(): RestartPendingView | null {
  const rev = useSyncExternalStore(subscribe, getRevision)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!current) return
    const age = Date.now() - current.at
    if (age >= RESTART_TIMEOUT_MS) {
      clearRestartPending()
      return
    }
    setNow(Date.now())
    const timers: number[] = []
    if (age < RESTART_SLOW_MS) {
      timers.push(window.setTimeout(() => setNow(Date.now()), RESTART_SLOW_MS - age))
    }
    timers.push(
      window.setTimeout(
        () => clearRestartPending(),
        Math.max(0, RESTART_TIMEOUT_MS - age)
      )
    )
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
    // rev 变化（mark / clear / 观察断开）时重排 60s / 10min 两个定时器。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev])

  if (!current) return null
  const age = now - current.at
  if (age >= RESTART_TIMEOUT_MS) return null
  return { version: current.before, slow: age >= RESTART_SLOW_MS }
}
