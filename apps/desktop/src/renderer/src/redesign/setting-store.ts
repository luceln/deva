/**
 * 渲染层「主进程持有的设置」的读取骨架，供各设置项复用（现有两处：`member-model-autonomy.ts`
 * 的 #44 成员模型自主开关、`member-wake-report.ts` 的 #201 成员交差回流开关）。
 *
 * 这类设置的形状完全一样：值以主进程为准、**只有写成功才更新显示**、同一 key 的读并发去重、
 * 变化广播给订阅者（模块级缓存而不是组件 state，切来切去不必重读、也不闪）。
 * 每加一项就手抄一遍这套并发逻辑，抄到第 N 份迟早各有各的 bug（漏了去重、忘了广播、
 * 失败也更新缓存），所以收成工厂：调用方只给「怎么读」和「读失败按什么顶」。
 *
 * 不放进 `shell-common.tsx`：那里是组件与小件，这里是纯状态逻辑；也不放 `store/`：
 * 这些值不属于对话主状态，读写走各自 preload 方法，摆进 store 会扩大依赖面。
 */
import { useEffect, useState } from 'react'

export type Unsubscribe = () => void

export interface SettingStore<T> {
  /** 已读到的值；没读过给 `undefined`（`null` 是有效值，别拿它表示「没读到」）。 */
  peek(key: string): T | undefined
  /**
   * 读一项：命中缓存直接回；同一 key 并发只发一次 IPC。
   * 读失败用 `fallback` 顶下并入缓存——与「缺省态」显示一致，也免得每次打开都重试抖一下。
   */
  load(key: string, read: () => Promise<T>, fallback: T): Promise<T>
  /** 写成功后更新缓存并广播。写失败不要调它（显示必须停在与磁盘一致的值上）。 */
  commit(key: string, value: T): void
  subscribe(cb: () => void): Unsubscribe
}

export function createSettingStore<T>(): SettingStore<T> {
  const values = new Map<string, T>()
  const pending = new Map<string, Promise<T>>()
  const listeners = new Set<() => void>()
  const notify = (): void => listeners.forEach((f) => f())

  return {
    peek: (key) => values.get(key),
    load: (key, read, fallback) => {
      const hit = values.get(key)
      if (hit !== undefined) return Promise.resolve(hit)
      const running = pending.get(key)
      if (running) return running
      const task = (async (): Promise<T> => {
        let value = fallback
        try {
          value = await read()
        } catch {
          /* IPC 不可用 / 主进程异常：按 fallback 顶，界面上仍显示缺省态。 */
        }
        values.set(key, value)
        pending.delete(key)
        notify()
        return value
      })()
      pending.set(key, task)
      return task
    },
    commit: (key, value) => {
      values.set(key, value)
      notify()
    },
    subscribe: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
}

/** 订阅一个 store：值变化后重渲染该组件。 */
export function useSettingStore(store: { subscribe(cb: () => void): Unsubscribe }): void {
  const [, bump] = useState(0)
  useEffect(() => store.subscribe(() => bump((n) => n + 1)), [store])
}
