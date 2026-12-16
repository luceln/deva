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
  /** context 自己已经渲染了整块空态（归类下当前无匹配项）：主区不再补一列空态。 */
  contextEmpty?: boolean
  detail?: React.ReactNode
  fullDetail: boolean
  selectedId?: string
  loadError?: string | null
  loading?: boolean
  onReload: () => void
  workspaceRef: (element: HTMLElement | null) => void
  /**
   * 关闭检查栏。**只由 `Esc` 调用**：这一屏是非模态并排（Notion side peek / M3 standard
   * side sheet 口径），点看板区不是「关闭」，点另一张卡是「切换成那张卡」。
   */
  onCloseInspection?: () => void
}

/** 只负责布局与控件，业务写入与当前卡片始终由 BoardPane 持有。 */
export function BoardWorkspace({
  view, kind, onPickKind, filters, onFiltersChange,
  showDrafts, draftCount, onCreate, cancelled, onCancelledChange, cancelCount,
  cards, parentsOf, actions, onSetColumn, boardRef, sideCollapsed, onToggleSide,
  categoryContent, context, contextEmpty, detail, fullDetail, selectedId, loadError, loading, onReload, workspaceRef,
  onCloseInspection
}: WorkspaceProps): React.JSX.Element {
  const { t } = useI18n()
  const inspectionOpen = Boolean(detail && !fullDetail)
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null)
  const categoryMode = view === 'categories'
  const detailRef = useRef<HTMLDivElement | null>(null)
  /* 工具条消失时丢弃锚点，不能在切回后重开旧元素上的浮层。 */
  useEffect(() => setFilterAnchor(null), [categoryMode, fullDetail, kind])
  const activeCount = Number(filters.stale > 0) + Number(filters.missing !== null) + Number(filters.drafts)
  const active = activeCount > 0 || filters.query.trim() !== ''
  const clearAllFilters = (): void =>
    onFiltersChange({ ...filters, query: '', stale: 0, missing: null, drafts: false })
  /* 窄窗只显示当前阶段这一条轨道（选哪条由阶段选择条切）；宽窗四轨并排时这个状态不参与渲染。 */
  const [stageTab, setStageTab] = useState<RendererColumn>('clarify')
  const totalCards = BOARD_COLUMN_ORDER.reduce((sum, column) => sum + cards[column].length, 0)
  /* 打开详情时焦点进入详情区（返回按钮优先）；切换卡片也重新进入，同一张卡展开/收起不抢焦点。 */
  const detailFocusKey = detail ? (selectedId ?? 'detail') : null
  useEffect(() => {
    if (!detailFocusKey) return
    const raf = requestAnimationFrame(() => {
      const root = detailRef.current
      if (!root) return
      const target =
        root.querySelector<HTMLElement>('.bd__backbtn:not([disabled])') ??
        root.querySelector<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), [tabindex]') ??
        root
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [detailFocusKey])
  /* 宽窗检查栏：Esc 只关检查栏；焦点在输入框 / 内部弹层 / 菜单时不误关（由它们自己处理 Esc）。 */
  useEffect(() => {
    if (!inspectionOpen || !onCloseInspection) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(
        'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="menu"], [role="listbox"], ' +
        '.select-menu, .bd__cardmenu, .bd__filterpop, .bd__attrpop, .cf-ctx, .cf-modal, .modal__backdrop, .cf-modal__backdrop, .bdp__menu'
      )) return
      if (document.querySelector(
        '.select-menu, .bd__cardmenu, .bd__filterpop, .bd__attrpop, .cf-ctx, .cf-modal, .modal__backdrop, .cf-modal__backdrop, .bdp__menu, [role="menu"]'
      )) return
      event.preventDefault()
      onCloseInspection()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [inspectionOpen, onCloseInspection])
  const hasContext = Boolean(context)
  return (
    <main ref={workspaceRef} className={`cf-conv bd-workspace${detail && !fullDetail ? ' has-inspection' : ''}${fullDetail ? ' is-detail' : ''}`}>
      {/*
        顶栏（标题 + 工具行 + 生效条件条）是**独立横带**：占满工作区整宽、永远在文档流最上方，
        任何面板都不许跨越它。所以它与下方主体分成两个兄弟节点，详情只挂在主体里
        （`__body` 是 `position: relative`，检查栏的 `inset:0` 从主体顶端起算）。

        为什么不把顶栏留在 `__results` 里再用 z-index 抬上来：那样详情面板的视觉区里仍然
        压着被抬高的工具行，用户读成「这些按钮属于这张卡」（M3 app bar 与 side sheet 是两个
        不同层级，co-planar 并排，不是叠放）。结构上分开，层级问题就不存在。
      */}
      {!fullDetail && (
        <div key="top" className="bd-workspace__top">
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
                  <h1 className="bd-workspace__title">{t(COLUMN_LABEL_KEY.cancel)}</h1><span className="cf-badge">{cancelCount}</span>
                </div>
              </div>
            ) : (
              <div className="bd-workspace__scope">
                {/* 标题图标与左栏同一来源：工作项看板用 Columns3，归类用 Layers；已取消用 CircleSlash。 */}
                {categoryMode
                  ? <Layers className="bd-workspace__scopeicon" size={14} strokeWidth={1.8} aria-hidden />
                  : <Columns3 className="bd-workspace__scopeicon" size={14} strokeWidth={1.8} aria-hidden />}
                <h1 className="bd-workspace__title">{categoryMode ? t('cf.board.categoryGroup') : t('cf.board.workspaceItems')}</h1>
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
        </div>
      )}
      {/*
        主体：顶栏之下的一块区域。**非模态**——看板内容与检查栏并排，点看板区不是关闭，
        点另一张卡是切换成那张卡（Notion side peek / Windows list-details 的语义）。
        因此这里不挂点外关闭的捕获器，也不遮挡指针。
      */}
      <div key="body" className="bd-workspace__body">
        {!fullDetail && <div className="bd-workspace__results">
          {context}
          {loadError ? (
            <div className="bd-workspace__feedback" role="alert">
              <Columns3 className="bd__allmticon" size={28} strokeWidth={1.5} aria-hidden />
              <p className="cf-empty">{loadError}</p>
              <p className="bd-workspace__feedbackhint">{t('cf.board.loadFailedHint')}</p>
              <div className="bd__allmtacts">
                <button type="button" className="btn btn--sm" onClick={onReload}>{t('cf.board.retryLoad')}</button>
              </div>
            </div>
          ) : loading ? (
          <div className="bd-workspace__feedback" role="status">
            <p className="cf-empty">{t('cf.board.loadingItems')}</p>
          </div>
        ) : categoryMode ? categoryContent : (
          <>
            {cancelled ? (
              <div className="bd-workspace__cancel-list" ref={boardRef}>
                {cards.cancel.length === 0 ? (
                  <WorkspaceEmpty
                    icon={<CircleSlash className="bd__allmticon" size={28} strokeWidth={1.5} aria-hidden />}
                    title={t(active ? 'cf.board.emptyFilter' : 'cf.board.cancelEmpty')}
                    hint={t(active ? 'cf.board.emptyFilterHint' : 'cf.board.cancelEmptyHint')}
                    action={active ? (
                      <button type="button" className="btn btn--sm" onClick={clearAllFilters}>
                        {t(activeCount > 0 ? 'cf.board.clearFilters' : 'cf.board.clearSearch')}
                      </button>
                    ) : undefined}
                  />
                ) : cards.cancel.map((card) => (
                  <div key={card.id} className={`bd-workspace__cancel-row${selectedId === card.id ? ' is-selected' : ''}`} data-board-card={card.id}>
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
            ) : totalCards === 0 && !hasContext ? (
              <WorkspaceEmpty
                icon={<Columns3 className="bd__allmticon" size={28} strokeWidth={1.5} aria-hidden />}
                title={t(active ? 'cf.board.emptyFilter' : 'cf.board.emptyBoard')}
                hint={t(active ? 'cf.board.emptyFilterHint' : 'cf.board.emptyBoardHint')}
                action={active ? (
                  <button type="button" className="btn btn--sm" onClick={clearAllFilters}>
                    {t(activeCount > 0 ? 'cf.board.clearFilters' : 'cf.board.clearSearch')}
                  </button>
                ) : (
                  <button type="button" className="btn btn--sm btn--primary" onClick={onCreate}>
                    <Plus size={14} aria-hidden />{t('cf.board.newCard')}
                  </button>
                )}
              />
            ) : contextEmpty ? null : (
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
        {detail && (
          <div
            key="detail"
            ref={detailRef}
            /* 非模态并排：`aria-modal` 必须显式 false（曾经是 `false` 字符串，读屏按 truthy 处理，
               等于宣告了模态）。检查栏与看板是同一屏的两块，焦点可以来去。 */
            role={fullDetail ? 'region' : 'group'}
            aria-modal={fullDetail ? undefined : false}
            aria-label={t(fullDetail ? 'cf.board.detailRegion' : 'cf.board.inspectionRegion')}
            tabIndex={-1}
            className={`bd-workspace__detail${fullDetail ? ' is-full' : ' is-inspection'}`}
          >
            {detail}
          </div>
        )}
      </div>
      {filterAnchor && !categoryMode && !fullDetail && (
        <BoardFilterPanel anchor={filterAnchor} filters={filters} onFiltersChange={onFiltersChange} showDrafts={showDrafts} draftCount={draftCount} onClose={() => setFilterAnchor(null)} />
      )}
    </main>
  )
}

/** 整块空态：沿用 `.bd__allmt` 的居中版式，统一「没有数据」与「当前条件无匹配」两种提示。 */
function WorkspaceEmpty({ icon, title, hint, action }: {
  icon: React.ReactNode
  title: string
  hint?: string
  action?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="bd__allmt" role="status">
      {icon}
      <p className="cf-empty">{title}</p>
      {hint && <p className="bd-workspace__emptyhint">{hint}</p>}
      {action && <div className="bd__allmtacts">{action}</div>}
    </div>
  )
}

/** 让同一详情实例在检查栏与整页间切换，页签、编辑缓冲与滚动不因展开而重建。 */
export function BoardDetailSurface({ children, inspection, cardId }: {
  children: React.ReactNode
  inspection: boolean
  cardId: string
}): React.JSX.Element {
  const { t } = useI18n()
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const scroll = ref.current?.querySelector('.bd__dtabs')
    if (scroll) scroll.scrollTop = 0
  }, [cardId])
  return (
    <section
      ref={ref}
      className={`bd-workspace__detail${inspection ? ' is-inspection' : ''}`}
      role={inspection ? 'group' : 'region'}
      aria-modal={inspection ? false : undefined}
      aria-label={t(inspection ? 'cf.board.inspectionRegion' : 'cf.board.detailRegion')}
    >
      {children}
    </section>
  )
}
