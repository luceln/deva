import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, Columns3, Layers, MoreHorizontal, PanelLeftClose, Ungroup } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { useAnchoredPopover } from './use-anchored-popover'
import { BoardProjectPicker, type BoardProjectLite } from './BoardProjectPicker'
import { BoardColumnScroll } from './BoardColumnScroll'

/** 导航读取全量归类，工作项搜索不改变这里的集合或进度。 */
export interface BoardCategoryItem {
  id: string
  seq: number
  title: string
  done: number
  total: number
}

function CategoryMenu({ anchor, onDissolve, onClose }: {
  anchor: HTMLElement
  onDissolve: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  return createPortal(
    <div ref={ref} className="select-menu bd__cardmenu" role="menu" style={{ position: 'fixed', top: pos.top, left: pos.left }}>
      <button type="button" role="menuitem" className="bd__cardmenu__item" onClick={() => { onDissolve(); onClose() }}>
        <Ungroup size={13} aria-hidden />{t('cf.board.dissolveCategory')}
      </button>
    </div>, document.body
  )
}

/** 侧栏只导航，查询与对象操作由结果上方的工具条承载。 */
export function BoardSidebar({
  projects, currentProjectId, onPickProject, onProjectsChanged, onManageProjects,
  view = 'items', onPickView = () => undefined, archiveCount, onOpenArchive, categories, currentCategoryId,
  onPickCategory, onDropCard, onDissolveCategory, collapsed = false, onToggle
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
  collapsed?: boolean
  onToggle?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null)
  useEffect(() => { setMenu(null) }, [currentProjectId, collapsed])
  return (
    <aside className={`cf-rail bd__left bd-workspace-nav${collapsed ? ' is-collapsed' : ''}`} aria-hidden={collapsed || undefined}>
      <div className="bd-workspace-nav__head">
        <span>{t('cf.board.projectLabel')}</span>
        {onToggle && (
          <button className="btn btn--sm btn--ghost" type="button" onClick={onToggle} aria-label={t('cf.board.collapseSide')} title={t('cf.board.collapseSide')}>
            <PanelLeftClose size={15} aria-hidden />
          </button>
        )}
      </div>
      <div className="bd-workspace-nav__project">
        <BoardProjectPicker projects={projects} currentId={currentProjectId} onPick={onPickProject} onChanged={onProjectsChanged} onManage={onManageProjects} />
      </div>
      <nav className="bd-workspace-nav__routes" aria-label={t('cf.board.title')}>
        <button className={`btn btn--sm btn--ghost${view === 'items' && !currentCategoryId ? ' is-on' : ''}`} type="button" aria-current={view === 'items' && !currentCategoryId ? 'page' : undefined} onClick={() => onPickView('items')}>
          {/* 看板对象全站同一枚 `Columns3`（Rail / BoardPane / SettingsPane / 本处）：
              同一个东西必须同一枚图标，判断"导航 vs 视图切换"靠文案与位置，不靠换图标。 */}
          <Columns3 size={15} aria-hidden />{t('cf.board.workspaceItems')}
        </button>
        <button className={`btn btn--sm btn--ghost${view === 'categories' && !currentCategoryId ? ' is-on' : ''}`} type="button" aria-current={view === 'categories' && !currentCategoryId ? 'page' : undefined} onClick={() => onPickView('categories')}>
          <Layers size={15} aria-hidden />{t('cf.board.categoryGroup')}
        </button>
      </nav>
      <div className="bd__cats">
        <div className="bd__filterlabel">{t('cf.board.categoryGroup')}</div>
        <BoardColumnScroll scrollerId="bd__cats_scroll" label={t('cf.board.categoryGroup')} base="bd__catscroll">
          <div className="bd__catlist">
            {categories.map((category) => (
              <div key={category.id} className="bd__catrow">
                <button
                  type="button"
                  className={`bd__catitem${currentCategoryId === category.id ? ' is-on' : ''}`}
                  aria-current={currentCategoryId === category.id ? 'page' : undefined}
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
                  <span className="bd__catitemseq">#{category.seq}</span>
                  <span className="bd__catitemtitle">{category.title}</span>
                  <span className="bd__catitemn">
                    {category.total > 0 ? fill(t('cf.board.categoryProgress'), { done: String(category.done), total: String(category.total) }) : t('cf.board.categoryNoKids')}
                  </span>
                </button>
                {/* 0 张子卡的归类没有「解散」可做：后端是逐张 `assignChild` 摘出来，
                    空转一次什么都不会发生。不渲染这颗 ⋯，右端直接留「未拆解」。 */}
                {category.total > 0 && (
                  <button type="button" className="bd__catmore" onClick={(event) => setMenu({ id: category.id, anchor: event.currentTarget })} aria-label={t('cf.board.dissolveCategory')} title={t('cf.board.dissolveCategory')}>
                    <MoreHorizontal size={13} aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
        </BoardColumnScroll>
      </div>
      {menu && <CategoryMenu anchor={menu.anchor} onDissolve={() => onDissolveCategory(menu.id)} onClose={() => setMenu(null)} />}
      <div className="bd__sidefoot">
        <button className="btn btn--sm bd__archivebtn" type="button" onClick={onOpenArchive}>
          <Archive size={13} aria-hidden />{t('cf.board.archiveEntry')}
          {archiveCount > 0 && <span className="cf-badge">{archiveCount}</span>}
        </button>
      </div>
    </aside>
  )
}
