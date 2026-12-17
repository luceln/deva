/**
 * 把假桥挂到 `window.deva`。
 *
 * ⚠️ **这个模块必须是 `main.tsx` 的第一个 import，不要「整理 import 顺序」把它挪走。**
 *
 * 原因（实测，不是推测）：`redesign/shell-common.tsx:37` 有一行**模块级**语句
 *
 * ```ts
 * export const IS_MAC = window.deva.platform === 'darwin'
 * ```
 *
 * 它不是函数体内的读取，而是模块**求值**时就执行。ESM 按 import 声明顺序深度优先求值，
 * 所以只要本文件排在 `import { App }` 之前，`installMockBridge()` 就会先跑完，
 * `shell-common` 求值时 `window.deva` 已经在。
 *
 * 挪到后面（哪怕只挪到 `App` 之后）会得到
 * `TypeError: Cannot read properties of undefined (reading 'platform')`，
 * 而且报错位置在 `shell-common.tsx`，很容易被误判成「组件本身有 bug」。
 *
 * 其余两处看似危险的读取都在函数体内，安全：
 *   · `redesign/path-compare.ts:26`（函数里读 `window.deva.platform`）
 *   · `redesign/resizable.tsx:51`（`loadLayout()` 里读，且带 try/catch）
 */
import type { DevaApi } from '../../../preload'
import { createMockDeva, ITEMS_SCENARIO_KEY, ITEMS_SCENARIOS } from './bridge'

/** 仅当 `window.deva` 不存在（= 纯浏览器）时挂假桥；Electron 里立即返回。 */
export function installMockBridge(): boolean {
  /* 单一判断条件：真实桥在，就什么都不做。
     不用 import.meta.env.DEV / URL 参数——window.deva 的有无就是环境本身，零开关，
     也不至于让生产构建（Electron）误挂假数据。 */
  if (typeof window === 'undefined') return false
  if (window.deva) return false

  /* 假桥只实现预览用到的子集，形状按真实声明尽力对齐；缺的是靠 Proxy 兜底，
     故这里必须 cast——用 `satisfies DevaApi` 会强制实现全部 200+ 个方法，
     那与「假桥是子集 + 兜底」的设计冲突。 */
  window.deva = createMockDeva() as unknown as DevaApi
  /* 事项总览的 8 个情景（`bridge.ts` 的 `ITEMS_SCENARIOS`）只在这里留切换入口：
     控制台 `__devMock.itemsScenario('long')`（写 localStorage 后刷新），URL `?items=long` 同效。
     产品组件不读情景、不认识它——Electron 里没有这入口。 */
  ;(window as unknown as { __devMock?: unknown }).__devMock = {
    itemsScenario: (name: string): void => {
      if (!(ITEMS_SCENARIOS as readonly string[]).includes(name)) {
        console.warn('[dev-mock] 未知的事项总览情景：', name, '可选：', ITEMS_SCENARIOS.join(' / '))
        return
      }
      try {
        localStorage.setItem(ITEMS_SCENARIO_KEY, name)
      } catch (e) {
        console.warn('[dev-mock] 写事项总览情景失败', e)
      }
      window.location.reload()
    }
  }
  /* 只在控制台留一行：免得有人以为「数据怎么不对」时找不到原因。 */
  console.info(
    '[dev-mock] window.deva 不存在，已挂载假桥。这是浏览器预览，数据全部是假的；Electron 里不会走到这里。'
  )
  return true
}

/* 副作用形式：import 本模块即安装。`main.tsx` 只需 `import './dev-mock/install'`。 */
installMockBridge()