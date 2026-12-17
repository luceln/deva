import { useMemo } from 'react'
import { ChevronRight, Layers, Plus, Search, X } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { activityLabel, cardLastAt, categoryProgress } from './board-shared'
import { fill } from './shell-common'

/**
 * 归类集合：工作区里属于「归类」这一层的对象集合，**不是需求卡网格**。
 *
 * 形态差异是骨架级的：独立上下文头（身份 + 搜索 + 统计）+ 归类卡片。
 * 卡片只展示归类自己的派生信息（工作项进度、覆盖数、最近活动），不套用
 * 列 / 阶段 / 优先级 / KPI 那套工作项卡面。
 *
 * 进度按「已交付 / 已取消 / 剩」分开报，进度条只按已交付算（#42）：
 * 十项做完六项、放弃四项不该显示成 10/10，那是处理完了、不是交付完了。
 */
export function BoardCategoryBoard({
  categories,
  kidsOf,
  searching = false,
  onOpen,
  allCategories,
  query = '',
  onQuery,
  onClearQuery,
  onCreate
}: {
  /** 要展示的归类（调用方已按搜索词筛过）。 */
  categories: BoardCard[]
  /** 归类 id → 它的工作项。与列视图共用 `BoardPane.childrenOf`，不另算一份。 */
  kidsOf: Map<string, BoardCard[]>
  /** 是否处在「有搜索词」的状态。 */
  searching?: boolean
  /** 点整张卡 → 进这张归类的详情页。 */
  onOpen: (id: string) => void
  /** 全部归类（未搜索过滤）：用于上下文头的整体统计，不随搜索跳动。 */
  allCategories?: BoardCard[]
  /** 搜索词（受控；不传时上下文头不渲染搜索框）。 */
  query?: string
  onQuery?: (query: string) => void
  onClearQuery?: () => void
  /** 新建归类入口：放在归类上下文头右上，替代通用工具条里的新建按钮。 */
  onCreate?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const all = allCategories ?? categories

  /* 按最近活动倒序：最近动过的排前面（「哪些归类还在动」的视角）。 */
  const items = useMemo(() => {
    const rows = categories.map((card) => {
      const kids = kidsOf.get(card.id) ?? []
      return { card, kids, progress: categoryProgress(kids), at: cardLastAt(card) }
    })
    return rows.sort((a, b) => b.at - a.at)
  }, [categories, kidsOf])

  const stats = useMemo(() => {
    let covered = 0
    let delivered = 0
    let dropped = 0
    let total = 0
    for (const card of all) {
      const p = categoryProgress(kidsOf.get(card.id) ?? [])
      if (p.total > 0) covered += 1
      delivered += p.delivered
      dropped += p.dropped
      total += p.total
    }
    return { totalCategories: all.length, covered, delivered, dropped, kids: total }
  }, [all, kidsOf])

  const empty = items.length === 0
  const clear = (): void => {
    if (onClearQuery) onClearQuery()
    else onQuery?.('')
  }

  return (
    <div className="bd-catb">
      <header className="bd-catb__ctx">
        <div className="bd-catb__ctxhead">
          <div className="bd-catb__ctxmain">
          <span className="bd-catb__ctxicon" aria-hidden="true">
            <Layers size={20} />
          </span>
          <div className="bd-catb__ctxtext">
            <span className="bd-catb__eyebrow">{t('cf.board.categoryCollectionEyebrow')}</span>
            <h2 className="bd-catb__title">
              {t('cf.board.categoryGroup')}
              <span className="bd-catb__count">{stats.totalCategories}</span>
            </h2>
            <p className="bd-catb__sub">{t('cf.board.categoryCollectionSubtitle')}</p>
          </div>
          </div>
          {onCreate && (
            <button type="button" className="btn btn--sm btn--primary bd-catb__new" onClick={onCreate}>
              <Plus size={14} aria-hidden />{t('cf.board.newCard')}
            </button>
          )}
        </div>

        {onQuery && (
          <label className="bd-catb__search">
            <Search size={14} aria-hidden />
            <input
              type="search"
              className="cf-input"
              name="board-category-collection-search"
              value={query}
              aria-label={t('cf.board.searchCategories')}
              placeholder={t('cf.board.searchCategories')}
              onChange={(e) => onQuery(e.target.value)}
            />
            {query.trim() !== '' && (
              <button
                type="button"
                className="bd-catb__searchclear"
                aria-label={t('cf.board.categorySearchClear')}
                title={t('cf.board.categorySearchClear')}
                onClick={clear}
              >
                <X size={13} aria-hidden />
              </button>
            )}
          </label>
        )}

        <div className="bd-catb__stats" role="list" aria-label={t('cf.board.categoryCollectionEyebrow')}>
          <div className="bd-catb__stat" role="listitem">
            <span className="bd-catb__statlabel">{t('cf.board.categoryStatTotal')}</span>
            <b className="bd-catb__statval">{stats.totalCategories}</b>
          </div>
          <div className="bd-catb__stat" role="listitem">
            <span className="bd-catb__statlabel">{t('cf.board.categoryStatCovered')}</span>
            <b className="bd-catb__statval">{stats.covered}</b>
          </div>
          <div className="bd-catb__stat" role="listitem">
            <span className="bd-catb__statlabel">{t('cf.board.categoryStatKids')}</span>
            <b className="bd-catb__statval">{stats.kids}</b>
          </div>
          <div className="bd-catb__stat" role="listitem">
            <span className="bd-catb__statlabel">{t('cf.board.categoryStatDelivered')}</span>
            <b className="bd-catb__statval">{stats.delivered}</b>
          </div>
          {stats.dropped > 0 && (
            <div className="bd-catb__stat" role="listitem">
              <span className="bd-catb__statlabel">{t('cf.board.categoryStatDropped')}</span>
              <b className="bd-catb__statval">{stats.dropped}</b>
            </div>
          )}
        </div>
      </header>

      {empty ? (
        <div className="bd-catb__empty">
          <span className="bd-catb__emptyicon" aria-hidden="true"><Layers size={24} /></span>
          <h3 className="bd-catb__emptytitle">
            {searching ? t('cf.board.categorySearchEmpty') : t('cf.board.navCategoriesEmpty')}
          </h3>
          <p className="bd-catb__emptytext">
            {searching ? t('cf.board.categoryNoMatchHint') : t('cf.board.categoryEmptyHint')}
          </p>
          {searching && (
            <button type="button" className="btn btn--sm" onClick={clear}>
              {t('cf.board.categorySearchClear')}
            </button>
          )}
        </div>
      ) : (
        <div className="bd-catb__grid">
          {items.map(({ card, progress, at }) => {
            const isEmpty = progress.total === 0
            const pct = progress.total > 0 ? Math.round((progress.delivered / progress.total) * 100) : 0
            const summary = summaryOf(card.description)
            return (
              <button
                key={card.id}
                type="button"
                className={`bd-catb__card${isEmpty ? ' is-empty' : ''}`}
                data-board-card={card.id}
                title={card.title}
                onClick={() => onOpen(card.id)}
              >
                <span className="bd-catb__cardtop">
                  <span className="bd-catb__tile" aria-hidden="true"><Layers size={16} /></span>
                  <span className="bd-catb__name">
                    <span className="bd-catb__seq">#{card.seq}</span>
                    <span className="bd-catb__cardtitle">{card.title}</span>
                  </span>
                  <ChevronRight size={16} className="bd-catb__chevron" aria-hidden />
                </span>
                <span className="bd-catb__summary">
                  {summary || <span className="bd-catb__summaryph">{t('cf.board.descriptionPlaceholder')}</span>}
                </span>
                <span className="bd-catb__progrow">
                  <span className="bd-catb__bar" aria-hidden="true">
                    <span className="bd-catb__fill" style={{ width: `${pct}%` }} />
                  </span>
                  <span className="bd-catb__progtext">
                    {isEmpty
                      ? t('cf.board.categoryNoKids')
                      : fill(t('cf.board.categoryProgressParts'), {
                          delivered: String(progress.delivered),
                          dropped: String(progress.dropped),
                          total: String(progress.total)
                        })}
                  </span>
                </span>
                <span className="bd-catb__meta">
                  <span className="bd-catb__tags">
                    {(card.tags ?? []).slice(0, CATEGORY_TAG_LIMIT).map((tag) => (
                      <span key={tag} className="cf-badge bd__tag" title={tag}>{tag}</span>
                    ))}
                    {(card.tags?.length ?? 0) > CATEGORY_TAG_LIMIT && (
                      <span className="bd-catb__tagmore">+{(card.tags?.length ?? 0) - CATEGORY_TAG_LIMIT}</span>
                    )}
                  </span>
                  <span className="bd-catb__act">
                    {fill(t('cf.board.categoryLastActivity'), { at: activityLabel(at, t) })}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

const CATEGORY_TAG_LIMIT = 3

/**
 * 取描述的**摘要**：一行，交给 UI 截两行。
 *
 * 按 Markdown 结构筛：围栏代码块整段跳过，丢掉图片 / 表格 / 标题 / 任务列表行，
 * 剥掉行内标记。中英拼接规则不同：汉字/全角标点结尾直接接上，否则补一个空格。
 */
function summaryOf(desc?: string): string {
  if (!desc) return ''
  const parts: string[] = []
  let inFence = false
  for (const raw of desc.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || line === '') continue
    if (
      line.startsWith('![') ||
      line.startsWith('|') ||
      line.startsWith('#') ||
      /^[-*]\s+\[[ x]\]/.test(line)
    ) {
      continue
    }
    parts.push(line.replace(/[*`]/g, ''))
  }
  return parts.reduce(
    (acc, l) =>
      acc === ''
        ? l
        : acc + (/[\u4e00-\u9fff。，、；：！？）」』】…—]/.test(acc.charAt(acc.length - 1)) ? '' : ' ') + l,
    ''
  )
}
