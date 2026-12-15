import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { ChevronLeft, CircleSlash, Columns3, Filter, FilterX, Layers, PanelLeftOpen, Plus, RotateCcw, Search } from 'lucide-react'
import { BOARD_COLUMN_ORDER, type BoardKind } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import type { BoardCardFull } from './board-api'
import { BoardColumnView, type CardActions } from './BoardColumnView'
import { BoardFilterPanel } from './BoardFilterPanel'
import { COLUMN_EMPTY_ICON, COLUMN_LABEL_KEY, isLastColumn, type BoardFilters, type RendererColumn } from './board-shared'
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
  /** 宽窗检查栏打开时，点看板画布（空白或另一张卡）收起检查栏；窄窗完整详情不传/不触发。 */
  onCloseInspection?: () => void
}

/** 只负责布局与控件，业务写入与当前卡片始终由 BoardPane 持有。 */
export function BoardWorkspace({
  view, kind, onPickKind, filters, onFiltersChange,
  showDrafts, draftCount, onCreate, cancelled, onCancelledChange, cancelCount,
  cards, parentsOf, actions, onSetColumn, boardRef, sideCollapsed, onToggleSide,
  categoryContent, context, detail, fullDetail, selectedId, loadError, loading, onReload, workspaceRef,
  onCloseInspection
}: WorkspaceProps): React.JSX.Element {
  const { t } = useI18n()
  const inspectionOpen = Boolean(detail && !fullDetail)
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null)
  const categoryMode = view === 'categories'
  // 工具条消失时丢弃锚点，不能在切回后重开旧元素上的浮层。
  useEffect(() => setFilterAnchor(null), [categoryMode, fullDetail, kind])
  const activeCount = Number(filters.stale > 0) + Number(filters.missing !== null) + Number(filters.drafts)
  const active = activeCount > 0 || filters.query.trim() !== ''
  /* 窄窗只显示当前阶段这一条轨道（选哪条由阶段选择条切）；宽窗四轨并排时这个状态不参与渲染。 */
  const [stageTab, setStageTab] = useState<RendererColumn>('clarify')
  const totalCards = BOARD_COLUMN_ORDER.reduce((sum, column) => sum + cards[column].length, 0)
  return (
    <main ref={workspaceRef} className={`cf-conv bd-workspace${detail && !fullDetail ? ' has-inspection' : ''}${fullDetail ? ' is-detail' : ''}`}>
      {!fullDetail && <div
        key="results"
        className="bd-workspace__results"
        /* 宽窗检查栏：点看板画布（空白或另一张卡）收起检查栏。
           点检查栏内部 / 行内编辑 / 浮层菜单 / 弹窗都不会走到这里（它们在 results 外或 portal 到 body）；
           捕获阶段拦下这一下，避免「点另一张卡」又打开新卡，表现成没收起。 */
        onClickCapture={(e) => {
          if (!inspectionOpen || !onCloseInspection) return
          const target = e.target instanceof Element ? e.target : null
          if (!target) return
          if (target.closest('.modal__backdrop, .select-menu, .bd__cardmenu, .bd__filterpop, .bdp__menu')) return
          if (!target.closest('.bd-workspace__stages, .bd-workspace__cancel-list, .bd-catb, .bd__allmt')) return
          e.stopPropagation()
          e.preventDefault()
          onCloseInspection()
        }}
      >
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
                <CircleSlash className="bd-workspace__scopeicon" size={14} strokeWidth={1.8} aria-hidden />
                <span>{t(COLUMN_LABEL_KEY.cancel)}</span><span className="cf-badge">{cancelCount}</span>
              </div>
            </div>
          ) : (
            <div className="bd-workspace__scope">
              {/* 标题图标与左栏同一来源：工作项看板用 Columns3，归类用 Layers；已取消用 CircleSlash。 */}
              {categoryMode
                ? <Layers className="bd-workspace__scopeicon" size={14} strokeWidth={1.8} aria-hidden />
                : <Columns3 className="bd-workspace__scopeicon" size={14} strokeWidth={1.8} aria-hidden />}
              <span className="bd-workspace__title">{categoryMode ? t('cf.board.categoryGroup') : t('cf.board.workspaceItems')}</span>
              {!categoryMode && <span className="cf-badge bd-workspace__total">{totalCards}</span>}
            </div>
          )}
        </header>
        {!categoryMode && (
        <div className="bd-workspace__toolbar">
          <label className="bd-workspace__search">
            <Search size={14} aria-hidden />
            <input
              className="cf-input" type="search"
              name="board-item-search"
              value={filters.query}
              aria-label={t('cf.board.searchPlaceholder')}
              placeholder={t('cf.board.searchPlaceholder')}
              onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
            />
          </label>
          <div className="bd-workspace__actions">
                <div className="cf-seg bd-workspace__kind" role="radiogroup" aria-label={t('cf.board.kindLabel')}>
                  {(['req', 'bug'] as const).map((value) => (
                    <button key={value} type="button" role="radio" aria-checked={value === kind} className={`cf-seg__opt${value === kind ? ' is-on' : ''}`} onClick={() => onPickKind(value)}>
                      {t(value === 'req' ? 'cf.board.subReq' : 'cf.board.subBug')}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn--sm"
                  aria-label={t('cf.board.filtersLabel')}
                  title={t('cf.board.filtersLabel')}
                  aria-expanded={filterAnchor !== null}
                  aria-controls="bd__filters_body"
                  onClick={(event) => { const anchor = event.currentTarget; setFilterAnchor((prev) => prev ? null : anchor) }}
                >
                  <Filter size={14} aria-hidden />
                  <span>{t('cf.board.filtersLabel')}</span>
                  {activeCount > 0 && <span className="cf-badge">{activeCount}</span>}
                </button>
                {/* 「已取消」是旁路终点列，不是筛选项：单独用分隔线与筛选控件分开，
                    标明它是「去哪一屏」的旁路入口，而不是第五个阶段或第四个筛选项。 */}
                {!cancelled && (
                  <>
                    <span className="bd-workspace__divider" aria-hidden="true" />
                    <button
                      type="button"
                      className="btn btn--sm"
                      aria-label={t(COLUMN_LABEL_KEY.cancel)}
                      title={t(COLUMN_LABEL_KEY.cancel)}
                      onClick={() => onCancelledChange(true)}
                    >
                      <CircleSlash size={14} aria-hidden />
                      <span>{t(COLUMN_LABEL_KEY.cancel)}</span>
                      {cancelCount > 0 && <span className="cf-badge">{cancelCount}</span>}
                    </button>
                  </>
                )}
            <button className="btn btn--sm btn--primary" type="button" onClick={onCreate}>
              <Plus size={14} aria-hidden />{t('cf.board.newCard')}
            </button>
          </div>
        </div>
        )}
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
              <>
                {/* 阶段选择条：只在窄容器显示（见 board-stage.css 的容器查询）。
                    宽窗四轨并排时它 display:none，不占一行高度。 */}
                <div className="bd-stagebar" role="group" aria-label={t('cf.board.workspaceItems')}>
                  {BOARD_COLUMN_ORDER.map((column, index) => {
                    const ColumnIcon = COLUMN_EMPTY_ICON[column]
                    const on = column === stageTab
                    return (
                      <button
                        key={column}
                        type="button"
                        className={`bd-stagebar__btn${on ? ' is-on' : ''}`}
                        aria-pressed={on}
                        onClick={() => setStageTab(column)}
                      >
                        <span className="bd-stagebar__idx" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                        <ColumnIcon size={14} aria-hidden />
                        <span className="bd-stagebar__name">{t(COLUMN_LABEL_KEY[column])}</span>
                        <span className="bd-stagebar__n">{cards[column].length}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="bd__cols bd-workspace__stages" ref={boardRef}>
                  {BOARD_COLUMN_ORDER.map((column, index) => (
                    <BoardColumnView key={column} column={column} step={index + 1} active={column === stageTab} cards={cards[column]} parentsOf={parentsOf} {...actions} onDropCard={(id) => onSetColumn(id, column)} onCloseout={isLastColumn(column) ? actions.onCloseout : undefined} />
                  ))}
                </div>
              </>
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
