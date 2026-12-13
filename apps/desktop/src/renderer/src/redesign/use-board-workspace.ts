import { useEffect, useState } from 'react'
import type { MutableRefObject } from 'react'
import { EMPTY_FILTERS, type BoardFilters } from './board-shared'
import type { BoardKind } from '../../../shared/board-protocol'

export const BOARD_NAV_WIDTH = 224
export const BOARD_COLUMN_MIN = 220
export const BOARD_INSPECTION_WIDTH = 500
// 四列保留标题与操作的可读宽度，另计三道列距和两侧内距。
export const BOARD_STAGE_MIN = BOARD_COLUMN_MIN * 4 + 12 * 3 + 12 * 2

interface WorkspaceState {
  view: 'items' | 'categories'
  categoryId: string | null
  cancelled: boolean
  queries: Record<string, BoardFilters>
  categoryQueries: Record<string, string>
}

export interface BoardWorkspaceMemory {
  state: WorkspaceState
}

export function useBoardWorkspace(
  projectId: string,
  kind: BoardKind,
  memory?: MutableRefObject<BoardWorkspaceMemory | null>
) {
  const [state, setState] = useState<WorkspaceState>(() => memory?.current?.state ?? {
    view: 'items', categoryId: null, cancelled: false, queries: {}, categoryQueries: {}
  })
  useEffect(() => {
    if (memory) memory.current = { state }
  }, [state, memory])
  const key = `${projectId}:${kind}`
  const filters = state.queries[key] ?? EMPTY_FILTERS
  const setFilters = (value: BoardFilters | ((prev: BoardFilters) => BoardFilters)): void => {
    setState((prev) => {
      const current = prev.queries[key] ?? EMPTY_FILTERS
      const next = typeof value === 'function' ? value(current) : value
      return { ...prev, queries: { ...prev.queries, [key]: next } }
    })
  }
  return {
    filters,
    setFilters,
    boardView: state.view,
    setBoardView: (view: WorkspaceState['view']) => setState((prev) => ({ ...prev, view })),
    categoryId: state.categoryId,
    setCategoryId: (categoryId: string | null) => setState((prev) => ({ ...prev, categoryId })),
    cancelled: state.cancelled,
    setCancelled: (cancelled: boolean) => setState((prev) => ({ ...prev, cancelled })),
    categoryQuery: state.categoryQueries[projectId] ?? '',
    setCategoryQuery: (query: string) => setState((prev) => ({
      ...prev, categoryQueries: { ...prev.categoryQueries, [projectId]: query }
    }))
  }
}
