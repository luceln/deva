import { useLayoutEffect, useState } from 'react'
import { BOARD_COLUMN_MIN, BOARD_INSPECTION_WIDTH } from './use-board-workspace'

/** 检查栏至少要留下两列可读的看板；四列挤不下时列区本来就能横向滚动。 */
const INSPECTION_MIN = BOARD_COLUMN_MIN * 2 + 12 + BOARD_INSPECTION_WIDTH

/** 按保留项目导航后的实际可用宽度判定，整页隐藏侧栏不能反过来触发检查栏。 */
export function useBoardDetailLayout(sideCollapsed: boolean) {
  const [workspace, setWorkspace] = useState<HTMLElement | null>(null)
  const [canInspect, setCanInspect] = useState(false)

  useLayoutEffect(() => {
    if (!workspace) return
    const shell = workspace.closest<HTMLElement>('.cf-body')
    const measure = (): void => {
      let available = workspace.getBoundingClientRect().width
      if (shell) {
        const style = getComputedStyle(shell)
        const rail = Number.parseFloat(style.getPropertyValue('--cf-rail-w')) || 0
        const navigation = sideCollapsed ? 0 : Number.parseFloat(style.getPropertyValue('--cf-side-open')) || 0
        available = shell.getBoundingClientRect().width - rail - navigation
      }
      setCanInspect(available >= INSPECTION_MIN)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(workspace)
    if (shell) observer.observe(shell)
    return () => observer.disconnect()
  }, [workspace, sideCollapsed])

  return { workspaceRef: setWorkspace, canInspect }
}
