import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { ChevronLeft, CircleSlash, Filter, FilterX, PanelLeftOpen, Plus, RotateCcw, Search } from 'lucide-react'
import { BOARD_COLUMN_ORDER, type BoardKind } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import type { BoardCardFull } from './board-api'
import { BoardColumnView, type CardActions } from './BoardColumnView'
import { BoardFilterPanel } from './BoardFilterPanel'
import { COLUMN_LABEL_KEY, isLastColumn, type BoardFilters, type RendererColumn } from './board-shared'
import { fill } from './shell-common'
import './board-workspace.css'

export interface WorkspaceProps {
  view: 'items' | 'categories'
  kind: BoardKind
  onPickKind: (kind: BoardKind) => void
  filters: BoardFilters
  onFiltersChange: (filters: BoardFilters) => void
  categoryQuery: string
  onCategoryQuery: (query: string) => void
  showDrafts: boolean
  draftCount: number
  onCreate: () => void
  cancelled: boolean
  onCancelledChange: (cancelled: boolean) => void
  cancelCount: number
  cards: Record<RendererColumn, BoardCardFull[]>
  parentsOf: Map<string, BoardCardFull>
  actions: CardActions
  onSetColumn: (id: string, column: RendererColumn) => void
  boardRef: RefObject<HTMLDivElement>
  sideCollapsed: boolean
  onToggleSide?: () => void
  categoryContent?: React.ReactNode
  context?: React.ReactNode
  detail?: React.ReactNode
  fullDetail: boolean
  selectedId?: string
  loadError?: string | null
  loading?: boolean
  onReload: () => void
  workspaceRef: (element: HTMLElement | null) => void
}

/** 只负责布局与控件，业务写入与当前卡片始终由 BoardPane 持有。 */
export function BoardWorkspace({
  view, kind, onPickKind, filters, onFiltersChange, categoryQuery, onCategoryQuery,
  showDrafts, draftCount, onCreate, cancelled, onCancelledChange, cancelCount,
  cards, parentsOf, actions, onSetColumn, boardRef, sideCollapsed, onToggleSide,
  categoryContent, context, detail, fullDetail, selectedId, loadError, loading, onReload, workspaceRef
}: WorkspaceProps): React.JSX.Element {
  const { t } = useI18n()
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null)
  const categoryMode = view === 'categories'
  // 工具条消失时丢弃锚点，不能在切回后重开旧元素上的浮层。
  useEffect(() => setFilterAnchor(null), [categoryMode, fullDetail, kind])
  const activeCount = Number(filters.stale > 0) + Number(filters.missing !== null) + Number(filters.drafts)
  const active = activeCount > 0 || filters.query.trim() !== ''
  return (
    <main ref={workspaceRef} className={`cf-conv bd-workspace${detail && !fullDetail ? ' has-inspection' : ''}${fullDetail ? ' is-detail' : ''}`}>
      {!fullDetail && <div key="results" className="bd-workspace__results">
        <header className="bd-workspace__head">
          {sideCollapsed && onToggleSide && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={onToggleSide} aria-label={t('cf.board.expandSide')} title={t('cf.board.expandSide')}>
              <PanelLeftOpen size={15} aria-hidden />
            </button>
          )}
          {cancelled && !categoryMode ? (
            <div className="bd-workspace__cancel-heading">
              <button className="btn btn--sm btn--ghost" type="button" onClick={() => onCancelledChange(false)}>
                <ChevronLeft size={14} aria-hidden />{t('cf.board.backToItems')}
              </button>
              <div className="bd-workspace__cancel-title">
                <span>{t(COLUMN_LABEL_KEY.cancel)}</span><span className="cf-badge">{cancelCount}</span>
              </div>
            </div>
          ) : <span className="bd-workspace__title">{categoryMode ? t('cf.board.categoryGroup') : t('cf.board.workspaceItems')}</span>}
        </header>
        <div className="bd-workspace__toolbar">
          <label className="bd-workspace__search">
            <Search size={14} aria-hidden />
            <input
              className="cf-input" type="search"
              name={categoryMode ? 'board-category-search' : 'board-item-search'}
              value={categoryMode ? categoryQuery : filters.query}
              aria-label={categoryMode ? t('cf.board.searchCategories') : t('cf.board.searchPlaceholder')}
              placeholder={categoryMode ? t('cf.board.searchCategories') : t('cf.board.searchPlaceholder')}
              onChange={(event) => categoryMode ? onCategoryQuery(event.target.value) : onFiltersChange({ ...filters, query: event.target.value })}
            />
          </label>
          <div className="bd-workspace__actions">
            {!categoryMode && (
              <>
                <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.kindLabel')}>
                  {(['req', 'bug'] as const).map((value) => (
                    <button key={value} type="button" role="radio" aria-checked={value === kind} className={`cf-seg__opt${value === kind ? ' is-on' : ''}`} onClick={() => onPickKind(value)}>
                      {t(value === 'req' ? 'cf.board.subReq' : 'cf.board.subBug')}
                    </button>
                  ))}
                </div>
                <button
                  type="button" className="btn btn--sm" aria-expanded={filterAnchor !== null}
                  aria-controls="bd__filters_body"
                  onClick={(event) => { const anchor = event.currentTarget; setFilterAnchor((prev) => prev ? null : anchor) }}
                >
                  <Filter size={14} aria-hidden />{t('cf.board.filtersLabel')}
                  {activeCount > 0 && <span className="cf-badge">{activeCount}</span>}
                </button>
                {/* 「已取消」是旁路终点列，不是筛选项：它是**去哪一屏**，所以放在动作组、
                    与「新建卡」同一排，不单独占一行横条。 */}
                {!cancelled && (
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => onCancelledChange(true)}>
                    <CircleSlash size={14} aria-hidden />{t(COLUMN_LABEL_KEY.cancel)}
                    {/* 计数为 0 时不挂角标：一颗写着「0」的徽标既占位又像坏事发生了。 */}
                    {cancelCount > 0 && <span className="cf-badge">{cancelCount}</span>}
                  </button>
                )}
              </>
            )}
            <button className="btn btn--sm btn--primary" type="button" onClick={onCreate}>
              <Plus size={14} aria-hidden />{t('cf.board.newCard')}
            </button>
          </div>
        </div>
        {!categoryMode && activeCount > 0 && (
          <div className="bd-workspace__conditions">
            {filters.stale > 0 && <span>{fill(t('cf.board.staleOver'), { n: String(filters.stale) })}</span>}
            {filters.missing && <span>{t('cf.board.missingNoComment')}</span>}
            {filters.drafts && <span>{t('cf.board.draftsOnly').replace(' {n}', '')}</span>}
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => onFiltersChange({ ...filters, stale: 0, missing: null, drafts: false })}>
              <FilterX size={13} aria-hidden />{t('cf.board.clearFilters')}
            </button>
          </div>
        )}
        {context}
        {loadError ? (
          <div className="bd-workspace__feedback" role="alert">
            <span>{loadError}</span><button type="button" className="btn btn--sm" onClick={onReload}>{t('cf.board.retryLoad')}</button>
          </div>
        ) : loading ? <div className="cf-empty" role="status">{t('cf.board.loadingItems')}</div> : null}
        {categoryMode ? categoryContent : (
          <>
            {cancelled ? (
              <div className="bd-workspace__cancel-list" ref={boardRef}>
                {cards.cancel.length === 0 ? <div className="cf-empty">{t(active ? 'cf.board.emptyFilter' : 'cf.board.emptyCol')}</div> : cards.cancel.map((card) => (
                  <div key={card.id} className={`bd-workspace__cancel-row${selectedId === card.id ? ' is-selected' : ''}`}>
                    <button type="button" className="btn btn--ghost bd-workspace__cancel-open" onClick={() => actions.onOpen(card.id)}>
                      <span className="bd__seq">#{card.seq}</span><span>{card.title}</span>
                    </button>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={() => actions.onReopen(card.id)}>
                      <RotateCcw size={13} aria-hidden />{t('cf.board.reopen')}
                    </button>
                    <button type="button" className="btn btn--sm btn--ghost" onClick={() => actions.onTrash(card.id)}>{t('cf.board.moveToTrash')}</button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="bd__cols bd-workspace__stages" ref={boardRef}>
                {BOARD_COLUMN_ORDER.map((column) => (
                  <BoardColumnView key={column} column={column} cards={cards[column]} parentsOf={parentsOf} {...actions} onDropCard={(id) => onSetColumn(id, column)} onCloseout={isLastColumn(column) ? actions.onCloseout : undefined} />
                ))}
              </div>
            )}
          </>
        )}
      </div>}
      {detail && <div key="detail" className={`bd-workspace__detail${fullDetail ? ' is-full' : ' is-inspection'}`}>{detail}</div>}
      {filterAnchor && !categoryMode && !fullDetail && (
        <BoardFilterPanel anchor={filterAnchor} filters={filters} onFiltersChange={onFiltersChange} showDrafts={showDrafts} draftCount={draftCount} onClose={() => setFilterAnchor(null)} />
      )}
    </main>
  )
}

/** 让同一详情实例在检查栏与整页间切换，页签、编辑缓冲与滚动不因展开而重建。 */
export function BoardDetailSurface({ children, inspection, cardId }: {
  children: React.ReactNode
  inspection: boolean
  cardId: string
}): React.JSX.Element {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const scroll = ref.current?.querySelector('.bd__dtabs')
    if (scroll) scroll.scrollTop = 0
  }, [cardId])
  return <section ref={ref} className={`bd-workspace__detail${inspection ? ' is-inspection' : ''}`} aria-label={undefined}>{children}</section>
}
