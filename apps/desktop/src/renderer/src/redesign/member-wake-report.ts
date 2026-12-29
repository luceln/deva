/**
 * 「成员交差回流主智能体」开关（#201）—— 渲染层读写这一格。
 *
 * 口径（用户已拍板，决策 eec4588b）：
 *  1. **全局层 = 新建会话的默认值**（设置 › 通用那一项，出厂 true）。改它只改默认值，不动已有会话。
 *  2. **会话层 = 真正生效的那一层**：`StoredSession.memberWakeReport`，三态——`true` / `false` 是这对话
 *     自己设过，`null`（stored 里是 undefined）是**跟随全局默认**。界面必须分清「跟随全局」与「显式设成
 *     与全局相同」，所以读回的是三态而不是有效值（主进程 `getMemberWakeReportSetting` 为此单独开了口）。
 *  3. 群聊会话（`group === true`）在交差档恒回流、开关关不掉（#154 已落 `StoredSession.group`；强制判在主进程
 *     `memberWakeReportOn`，渲染层不另判）。
 * 开关只管「交差」这一档（成员任务完成时回不回流主智能体），不管讨论期的「发言档」。
 *
 * 真实来源是主进程（判定在 `main/services/member-wake-report.ts` 与 `chat-members.ts` 的 `effectiveWake`），
 * 经 preload 的四个 IPC 读写：`memberWakeReportGet/Set` 与 `memberWakeReportDefaultGet/Set`。
 * 渲染层**不自己判**回流；只有「跟随全局」要显示成「当前：开 / 关」时把全局默认拼上去。
 * mock（dev-mock/bridge.ts）提供同名方法，生产代码只依赖 preload。
 *
 * 读写的并发与缓存走 `setting-store.ts`（同 #44 的成员模型自主开关共用一个骨架）。
 */
import { useCallback, useEffect, useState } from 'react'
import { createSettingStore, useSettingStore } from './setting-store'

/** 会话级显式设置：`true` / `false` = 本对话设过；`null` = 跟随全局默认。 */
export type MemberWakeReportSetting = boolean | null

/** 会话级那一路的缓存（键 = 主对话 id）；全局默认那一路没有会话 id，用固定键 `GLOBAL_KEY`。 */
const sessionStore = createSettingStore<MemberWakeReportSetting>()
const defaultStore = createSettingStore<boolean>()
const GLOBAL_KEY = 'default'

/** 读本对话的三态（缺省 `null` = 跟随全局）。 */
export function loadMemberWakeReport(mainId: string): Promise<MemberWakeReportSetting> {
  return sessionStore.load(
    mainId,
    async () => {
      const v = await window.deva.chat.memberWakeReportGet(mainId)
      return v === true || v === false ? v : null
    },
    null
  )
}

/** 读全局默认（新建会话的默认是否回流，出厂 `true`：只有显式的 false 才算关）。 */
export function loadMemberWakeReportDefault(): Promise<boolean> {
  return defaultStore.load(
    GLOBAL_KEY,
    async () => (await window.deva.chat.memberWakeReportDefaultGet()) !== false,
    true
  )
}

/**
 * 写本对话的设置（`null` = 恢复跟随全局）。**只有主进程回 ok=true 才更新缓存并广播**；
 * 失败返回 false，显示值保持原样（调用方据此提示）。不做本地乐观更新：界面显示不能跑在磁盘前面
 * （主进程落盘失败时已把内存回滚，界面若先翻过来就会「显示已开、重启又变回关」，同 #44 的开关）。
 */
export async function setMemberWakeReport(
  mainId: string,
  enabled: MemberWakeReportSetting
): Promise<boolean> {
  let ok = false
  try {
    ok = (await window.deva.chat.memberWakeReportSet({ mainId, enabled }))?.ok === true
  } catch {
    ok = false
  }
  if (ok) sessionStore.commit(mainId, enabled)
  return ok
}

/** 写全局默认（只管新建会话的默认值）。成功才更新缓存，失败保留原值。 */
export async function setMemberWakeReportDefault(enabled: boolean): Promise<boolean> {
  let ok = false
  try {
    ok = (await window.deva.chat.memberWakeReportDefaultSet({ enabled }))?.ok === true
  } catch {
    ok = false
  }
  if (ok) defaultStore.commit(GLOBAL_KEY, enabled)
  return ok
}

export interface MemberWakeReportState {
  /** 会话级显式设置：`null` = 跟随全局；`undefined` = 还没读到（busy 期间）。 */
  stored: MemberWakeReportSetting | undefined
  /** 全局默认（新建会话默认是否回流，出厂 true）。 */
  globalDefault: boolean
  /** 本对话现在生效的值：设过就按它，没设过按全局默认。 */
  effective: boolean
  /** 读取或写入进行中：菜单项在此期间禁用，避免在真实值未知时先点成反的。 */
  busy: boolean
  /** 选三态之一；成功返回 true（显示随之更新），失败返回 false（显示保留原值）。 */
  set: (next: MemberWakeReportSetting) => Promise<boolean>
}

/**
 * 订阅式读取 + 异步切换（三态，比 #44 的 boolean 多一档「跟随全局」）。
 * `mainId` 传 `null` 表示「当前没有目标会话」（菜单没开）：不读数、不置忙。
 */
export function useMemberWakeReport(mainId: string | null): MemberWakeReportState {
  useSettingStore(sessionStore)
  useSettingStore(defaultStore)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!mainId) {
      setBusy(false)
      return
    }
    let alive = true
    setBusy(true)
    void Promise.all([loadMemberWakeReport(mainId), loadMemberWakeReportDefault()]).finally(() => {
      if (alive) setBusy(false)
    })
    return () => {
      alive = false
    }
  }, [mainId])

  const set = useCallback(
    async (next: MemberWakeReportSetting): Promise<boolean> => {
      if (!mainId) return false
      setBusy(true)
      const ok = await setMemberWakeReport(mainId, next)
      setBusy(false)
      return ok
    },
    [mainId]
  )

  const g = defaultStore.peek(GLOBAL_KEY) ?? true
  const stored = mainId ? sessionStore.peek(mainId) : undefined
  return { stored, globalDefault: g, effective: stored ?? g, busy, set }
}

export interface MemberWakeReportDefaultState {
  /** 全局默认（读主进程，缺省 true）。 */
  on: boolean
  /** 读取或写入进行中：开关在此期间禁用。 */
  busy: boolean
  /** 切到给定值；成功返回 true，失败返回 false（显示保留原值）。 */
  set: (on: boolean) => Promise<boolean>
}

/** 设置页「新建会话默认是否回流」那一行的读取与切换。 */
export function useMemberWakeReportDefault(): MemberWakeReportDefaultState {
  useSettingStore(defaultStore)
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    let alive = true
    setBusy(true)
    void loadMemberWakeReportDefault().finally(() => {
      if (alive) setBusy(false)
    })
    return () => {
      alive = false
    }
  }, [])

  const set = useCallback(async (on: boolean): Promise<boolean> => {
    setBusy(true)
    const ok = await setMemberWakeReportDefault(on)
    setBusy(false)
    return ok
  }, [])

  return { on: defaultStore.peek(GLOBAL_KEY) ?? true, busy, set }
}
