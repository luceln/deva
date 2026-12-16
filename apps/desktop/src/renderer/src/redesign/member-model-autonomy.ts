/**
 * 「允许 AI 按任务自主切换本对话成员的模型」—— 当前会话的授权开关（#44 的**界面**部分）。
 *
 * 真实来源是主进程的会话属性 `StoredSession.memberModelAutonomy`，经 preload 的两个 IPC 读写：
 * `window.deva.chat.memberModelAutonomyGet/Set`（请求形状见 `shared/chat-protocol.ts` 的
 * `ChatMemberModelAutonomySetRequest`）。渲染层**不再用 localStorage**：那是上一版预览的占位，
 * 它让后端读到的开关恒为 false、`set_member_model` 一律 denied。mock 层（dev-mock/bridge.ts）
 * 提供同名方法，但生产代码只依赖 preload 的 IPC。
 *
 * #44 已确认的语义，界面必须照着讲，不能含糊：
 * - 只授权「AI 按任务改**成员**模型」，不连带主对话、全局默认、角色偏好；
 * - 开启**不立刻**批量换模型，只表达「以后可以」；
 * - 关闭只阻止新的自主切换，**不回滚**已经换过的。
 *
 * 为什么不做成「手动选过模型就隐式锁定」：用户已经否掉过隐式行为，要的是一个看得见的开关。
 */
import { useCallback, useEffect, useState } from 'react'

/**
 * 进程内缓存：值以主进程为准，**只有 Set 成功后才更新**；同一 mainId 的读并发去重。
 * 放模块级而不是组件 state：开关值在弹窗反复开关之间保持，切回同一对话不必重读、也不闪。
 */
const cache = new Map<string, boolean>()
const inflight = new Map<string, Promise<boolean>>()
const listeners = new Set<() => void>()
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
const notify = (): void => listeners.forEach((f) => f())

/** 读主进程的授权态（缺省 false）。并发去重；读失败按 false 处理并缓存，避免每次打开都重试抖一下。 */
export function loadMemberModelAutonomy(mainId: string): Promise<boolean> {
  const hit = cache.get(mainId)
  if (hit !== undefined) return Promise.resolve(hit)
  const running = inflight.get(mainId)
  if (running) return running
  const task = (async (): Promise<boolean> => {
    let value = false
    try {
      value = (await window.deva.chat.memberModelAutonomyGet(mainId)) === true
    } catch {
      /* IPC 不可用 / 主进程异常：退回默认关闭。 */
    }
    cache.set(mainId, value)
    inflight.delete(mainId)
    notify()
    return value
  })()
  inflight.set(mainId, task)
  return task
}

/**
 * 写授权态。**只有主进程回 ok=true 才更新缓存并广播**；失败返回 false，显示值保持原样（调用方据此提示）。
 * 不做本地乐观更新：界面显示不能跑在磁盘前面（与主进程 `setSessionModel` 的失败口径一致——
 * 写盘失败时主进程已把内存回滚，界面若先翻过来就会「显示已开、重启又变回关」）。
 */
export async function setMemberModelAutonomy(mainId: string, enabled: boolean): Promise<boolean> {
  let ok = false
  try {
    ok = (await window.deva.chat.memberModelAutonomySet({ mainId, enabled }))?.ok === true
  } catch {
    ok = false
  }
  if (ok) {
    cache.set(mainId, enabled)
    notify()
  }
  return ok
}

export interface MemberModelAutonomyState {
  /** 当前授权态（读主进程，缺省 false）。 */
  on: boolean
  /** 读取或写入进行中：开关在此期间禁用，避免在真实值未知时先切成反的。 */
  busy: boolean
  /** 切到给定值；成功返回 true（显示随之更新），失败返回 false（显示保留原值）。 */
  set: (on: boolean) => Promise<boolean>
}

/**
 * 订阅式读取 + 异步切换（与 `features/settings/Switch` 的受控用法对齐）。
 * 挂载 / 切 mainId 时读一次主进程；busy（读或写）期间禁用开关。
 * 依赖满足组件生命周期：mainId 变化时重读、卸载后不再落地 setBusy（避免对已卸载组件 setState）。
 */
export function useMemberModelAutonomy(mainId: string): MemberModelAutonomyState {
  const [, bump] = useState(0)
  const [busy, setBusy] = useState(true)

  useEffect(() => subscribe(() => bump((n) => n + 1)), [])

  useEffect(() => {
    let alive = true
    setBusy(true)
    void loadMemberModelAutonomy(mainId).finally(() => {
      if (alive) setBusy(false)
    })
    return () => {
      alive = false
    }
  }, [mainId])

  const set = useCallback(
    async (on: boolean): Promise<boolean> => {
      setBusy(true)
      const ok = await setMemberModelAutonomy(mainId, on)
      setBusy(false)
      return ok
    },
    [mainId]
  )

  return { on: cache.get(mainId) ?? false, busy, set }
}