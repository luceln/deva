/**
 * 浮层（下拉菜单 / 提示）的定位与收起。**看板里三个浮层共用这一份**：
 * 卡面 ⋯ 菜单、「更多标签」提示、工作项状态菜单。
 *
 * ## 为什么单独一个文件
 *
 * 它原本是 `BoardColumnView.tsx` 内部的私有 hook（卡面两个浮层用）。`BoardCardChildren.tsx`
 * 的工作项状态菜单要用同一套，而 `BoardCardChildren` 被 `BoardColumnView` 和 `BoardCardDetail`
 * 同时 import —— 从那边反向取会绕成环。抽到这里，两边都只依赖这个文件。
 *
 * 抽的原因不是「少写几行」，是**同一屏幕上不能有两种浮层**：位置算法或收起时机只要有一处不同，
 * 用户就会觉得其中一个坏了（点外面不关、窗口一缩还杵在原地）。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

/**
 * 浮动层的「向上/向下」定位：锚点下方放不下、上方放得下 → 翻到上方。
 * 横向右缘夹在视口内。返回 fixed 坐标（配合 portal，避免被 `.bd__col` / `.bd__cols` 的 overflow 裁掉）。
 */
export function placePopover(
  anchor: DOMRect,
  popW: number,
  popH: number,
  gap = 4
): { top: number; left: number } {
  const below = anchor.bottom + gap
  const above = anchor.top - gap - popH
  const fitsBelow = below + popH <= window.innerHeight - 8
  const top = fitsBelow || above < 8 ? below : above
  let left = anchor.left
  if (left + popW > window.innerWidth - 8) left = window.innerWidth - 8 - popW
  if (left < 8) left = 8
  return { top, left }
}

/**
 * 按锚点定位、并把「点外面 / Esc 就关」一并管掉的 hook。
 *
 * 用 `useLayoutEffect` 在绘制前按锚点与自身尺寸算 fixed 坐标（首帧不闪位）。
 *
 * `closeOnResize` 只给菜单传 true：窗口一改尺寸菜单就该收（否则它停在旧位置）；
 * 纯提示类浮层跟着重算位置即可，不关。
 *
 * 调用方负责渲染 portal 与 `style={{ position:'fixed', top: pos.top, left: pos.left }}`。
 */
export function useAnchoredPopover(
  anchor: HTMLElement,
  onClose: () => void,
  closeOnResize: boolean
): { ref: RefObject<HTMLDivElement>; pos: { top: number; left: number } } {
  const [pos, setPos] = useState({ top: 0, left: 0 })
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    /* 锚点已经不在文档里（切视图 / 换项目把那颗按钮换成了新节点，状态里还留着旧的引用）：
       直接收起。按脱离文档的元素量坐标只会得到 (0,0)，浮层会贴到左上角，看着像「错位」。
       调用方通常自己也会在视图切换时清锚点，这里是所有浮层共用的一道兜底。 */
    if (!anchor.isConnected) {
      onClose()
      return
    }
    const a = anchor.getBoundingClientRect()
    const h = ref.current?.offsetHeight ?? 0
    const w = ref.current?.offsetWidth ?? 160
    setPos(placePopover(a, w, h))
  }, [anchor, onClose])
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      /* 锚点脱离文档时「点没点在外面」无从判断（`contains` 恒 false），按点外面处理。 */
      if (!anchor.isConnected) {
        onClose()
        return
      }
      if (ref.current && !ref.current.contains(target) && !anchor.contains(target)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    if (closeOnResize) window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      if (closeOnResize) window.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose, closeOnResize])
  return { ref, pos }
}
