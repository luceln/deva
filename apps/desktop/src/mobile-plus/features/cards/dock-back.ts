/**
 * 停靠区全屏时接管一次浏览器返回。
 *
 * `App` 的 popstate 处理会把页面栈弹掉一层，而全屏停靠区希望「返回键先降一档、不离开会话」。
 * 两边都要用同一个 popstate 事件，没法靠监听顺序协调，所以这里做一个极小的注册点：
 * 停靠区挂载时登记判断函数，`App` 与停靠区自己的 popstate 监听都先问它这次事件归谁。
 * 同一个事件只处理一次（返回 true 后记住事件对象），两个监听器不会重复降档。
 */
type DockBackGuard = () => boolean

let guard: DockBackGuard | null = null
let handledEvent: Event | null = null

export function setDockBackGuard(next: DockBackGuard | null): void {
  guard = next
  if (!next) handledEvent = null
}

/** 返回 true 表示这次 popstate 已被停靠区处理，页面栈不要动。 */
export function consumeDockBack(event: Event): boolean {
  if (!guard) return false
  if (handledEvent === event) return true
  const handled = guard()
  if (handled) handledEvent = event
  return handled
}
