import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, Kanban, Layers, MoreHorizontal, PanelLeftClose, Trash2, Ungroup } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { useAnchoredPopover } from './use-anchored-popover'
import { BoardProjectPicker, type BoardProjectLite } from './BoardProjectPicker'
import { BoardColumnScroll } from './BoardColumnScroll'
import { categoryStatusText, type CategoryStatusInput } from './category-status-text'

/** 导航读取全量归类，工作项搜索不改变这里的集合或进度。 */
export interface BoardCategoryItem extends CategoryStatusInput {
  id: string
  seq: number
  title: string
}

function CategoryMenu({ anchor, hasKids, onDissolve, onTrash, onClose }: {
  anchor: HTMLElement
  /** 有工作项的归类给「解散归类」（把工作项摘出来）；空归类没有工作项可摘，只给「移到回收站」。 */
  hasKids: boolean
  onDissolve: () => void
  onTrash: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  return createPortal(
    <div ref={ref} className="select-menu bd__cardmenu" role="menu" style={{ position: 'fixed', top: pos.top, left: pos.left }}>
      {hasKids && (
        <button type="button" role="menuitem" className="bd__cardmenu__item" onClick={() => { onDissolve(); onClose() }}>
          <Ungroup size={13} aria-hidden />{t('cf.board.dissolveCategory')}
        </button>
      )}
      {/* 只有空归类能直接移到回收站：`deleteCard` 不级联工作项，非空归类删了会让工作项挂着
          指向已进回收站的归类（孤儿），所以非空归类仍只给「解散归类」。 */}
      {!hasKids && (
        <button type="button" role="menuitem" className="bd__cardmenu__item" onClick={() => { onTrash(); onClose() }}>
          <Trash2 size={13} aria-hidden />{t('cf.board.moveToTrash')}
        </button>
      )}
    </div>, document.body
  )
}

/**
 * 看板左栏：生产工作台导航层级。
 *
 * 四段分组（自上而下）：项目切换区 → 一级工作区导航（工作项看板 / 归类集合）→
 * 归类集合区（带计数的清单）→ 固定底部归档入口。
 * 归类仍是**导航清单**，不是工作流列：行内只有序号、标题、派生进度条与 N/M。
 */
export function BoardSidebar({
  projects, currentProjectId, onPickProject, onProjectsChanged, onManageProjects,
  view = 'items', onPickView = () => undefined, archiveCount, onOpenArchive, categories, currentCategoryId,
  onPickCategory, onDropCard, onDissolveCategory, onTrashCategory, collapsed = false, onToggle,
  itemCount
}: {
  projects: BoardProjectLite[]
  currentProjectId: string
  onPickProject: (id: string) => void
  onProjectsChanged: () => void
  onManageProjects: () => void
  /** 过渡兼容：主屏接入 Workspace 前仍可能传入旧的筛选参数。 */
  kind?: import('../../../shared/board-protocol').BoardKind
  onPickKind?: (kind: import('../../../shared/board-protocol').BoardKind) => void
  filters?: import('./board-shared').BoardFilters
  onFiltersChange?: (filters: import('./board-shared').BoardFilters) => void
  showDrafts?: boolean
  draftCount?: number
  onNewCard?: () => void
  hideWorkFilters?: boolean
  view?: 'items' | 'categories'
  onPickView?: (view: 'items' | 'categories') => void
  archiveCount: number
  onOpenArchive: () => void
  categories: BoardCategoryItem[]
  currentCategoryId: string | null
  onPickCategory: (id: string) => void
  onDropCard: (cardId: string, categoryId: string) => void
  onDissolveCategory: (id: string) => void
  /** 空归类移到回收站（软删，带二次确认与撤销）—— 非空归类不提供，仍只走 `onDissolveCategory`。 */
  onTrashCategory?: (id: string) => void
  collapsed?: boolean
  onToggle?: () => void
  /** 当前板的工作项数量（导航行计数）。 */
  itemCount?: number
}): React.JSX.Element {
  const { t } = useI18n()
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  useEffect(() => { setMenu(null) }, [currentProjectId, collapsed])

  return (
    <aside className={`cf-rail bd__left bd-workspace-nav${collapsed ? ' is-collapsed' : ''}`} aria-hidden={collapsed || undefined}>
      <div className="bd-navsec bd-navsec--project">
        <div className="bd-workspace-nav__head">
          <span className="bd-navsec__label">{t('cf.board.projectLabel')}</span>
          {onToggle && (
            <button className="bd-navcollapse" type="button" onClick={onToggle} aria-label={t('cf.board.collapseSide')} title={t('cf.board.collapseSide')}>
              <PanelLeftClose size={15} aria-hidden />
            </button>
          )}
        </div>
        <div className="bd-workspace-nav__project">
          <BoardProjectPicker projects={projects} currentId={currentProjectId} onPick={onPickProject} onChanged={onProjectsChanged} onManage={onManageProjects} />
        </div>
      </div>

      <nav className="bd-navsec bd-workspace-nav__routes" aria-label={t('cf.board.title')}>
        <div className="bd-navsec__head">
          <span className="bd-navsec__label">{t('cf.board.navWorkspace')}</span>
        </div>
        <button
          className={`btn btn--sm btn--ghost bd-navroute${view === 'items' && !currentCategoryId ? ' is-on' : ''}`}
          type="button"
          aria-current={view === 'items' && !currentCategoryId ? 'page' : undefined}
          onClick={() => onPickView('items')}
        >
          {/* 看板对象全站同一枚 `Kanban`：同一个东西同一枚图标。 */}
          <Kanban size={15} aria-hidden />
          <span className="bd-navroute__label">{t('cf.board.workspaceItems')}</span>
          {typeof itemCount === 'number' && <span className="bd-navroute__count">{itemCount}</span>}
        </button>
        <button
          className={`btn btn--sm btn--ghost bd-navroute${view === 'categories' && !currentCategoryId ? ' is-on' : ''}`}
          type="button"
          aria-current={view === 'categories' && !currentCategoryId ? 'page' : undefined}
          onClick={() => onPickView('categories')}
        >
          <Layers size={15} aria-hidden />
          <span className="bd-navroute__label">{t('cf.board.categoryGroup')}</span>
          {categories.length > 0 && <span className="bd-navroute__count">{categories.length}</span>}
        </button>
      </nav>

      <div className="bd__cats bd-navsec bd-navcats">
        <div className="bd-navcats__head">
          <span className="bd-navsec__label">{t('cf.board.categoryGroup')}</span>
          <span className="bd-navcats__count">{fill(t('cf.board.navCategoryCount'), { n: String(categories.length) })}</span>
        </div>
        {categories.length === 0 ? (
          <div className="bd-navcats__empty">{t('cf.board.navCategoriesEmpty')}</div>
        ) : (
          <BoardColumnScroll scrollerId="bd__cats_scroll" label={t('cf.board.categoryGroup')} base="bd__catscroll">
            <div className="bd__catlist bd-navcatlist">
              {categories.map((category) => {
                const isOn = currentCategoryId === category.id
                const pct = category.total > 0 ? Math.round((category.delivered / category.total) * 100) : 0
                return (
                  <div key={category.id} className={`bd__catrow bd-navcat${isOn ? ' is-on' : ''}${category.total === 0 ? ' is-weak' : ''}`}>
                    <button
                      type="button"
                      className={`bd__catitem bd-navcat__main${isOn ? ' is-on' : ''}`}
                      aria-current={isOn ? 'page' : undefined}
                      title={category.title}
                      onClick={() => onPickCategory(category.id)}
                      onDragOver={(event) => { event.preventDefault(); event.currentTarget.classList.add('is-drop') }}
                      onDragLeave={(event) => event.currentTarget.classList.remove('is-drop')}
                      onDrop={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        event.currentTarget.classList.remove('is-drop')
                        const id = event.dataTransfer.getData('text/board-card')
                        if (id && id !== category.id) onDropCard(id, category.id)
                      }}
                    >
                      <span className="bd-navcat__top">
                        <span className="bd__catitemseq bd-navcat__seq">#{category.seq}</span>
                        <span className="bd__catitemtitle bd-navcat__title">{category.title}</span>
                      </span>
                      <span className="bd-navcat__bottom">
                        {category.total > 0 && (
                          <span className="bd-navcat__bar" aria-hidden="true">
                            <span className="bd-navcat__fill" style={{ width: `${pct}%` }} />
                          </span>
                        )}
                        <span className="bd__catitemn bd-navcat__n">
                          {category.total > 0
                            ? fill(t('cf.board.categoryProgressParts'), {
                                delivered: String(category.delivered),
                                dropped: String(category.dropped),
                                total: String(category.total)
                              })
                            : t('cf.board.categoryNoKids')}
                        </span>
                      </span>
                      {categoryStatusText(category, t) && (
                        <span className="bd-navcat__status">{categoryStatusText(category, t)}</span>
                      )}
                    </button>
                    {/* 空归类也出 ⋯ 菜单（`total === 0` 时菜单里只有「移到回收站」）：
                        以前门槛 `total > 0` 让空归类既没有解散、也没有删除入口，彻底删不掉。 */}
                    <button
                      type="button"
                      className="bd__catmore bd-navcat__more"
                      onClick={(event) => setMenu({ id: category.id, anchor: event.currentTarget })}
                      aria-label={t('cf.board.cardMenu')}
                      title={t('cf.board.cardMenu')}
                    >
                      <MoreHorizontal size={14} aria-hidden />
                    </button>
                  </div>
                )
              })}
            </div>
          </BoardColumnScroll>
        )}
      </div>

      {menu && (
        <CategoryMenu
          anchor={menu.anchor}
          hasKids={(categories.find((c) => c.id === menu.id)?.total ?? 0) > 0}
          onDissolve={() => onDissolveCategory(menu.id)}
          onTrash={() => onTrashCategory?.(menu.id)}
          onClose={() => setMenu(null)}
        />
      )}

      <div className="bd__sidefoot">
        <button className="btn btn--sm bd__archivebtn" type="button" onClick={onOpenArchive}>
          <Archive size={14} aria-hidden /><span className="bd-archivebtn__label">{t('cf.board.archiveEntry')}</span>
          {archiveCount > 0 && <span className="cf-badge">{archiveCount}</span>}
        </button>
      </div>
    </aside>
  )
}
