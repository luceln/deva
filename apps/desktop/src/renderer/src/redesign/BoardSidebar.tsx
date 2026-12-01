import { Plus, Search } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import {
  EMPTY_FILTERS,
  STALE_THRESHOLDS,
  type BoardFilters,
  type MissingKind
} from './board-shared'
import type { BoardKind } from '../../../shared/board-protocol'
import type { BoardProjectLite } from './BoardProjectPicker'
import { BoardProjectPicker } from './BoardProjectPicker'

/**
 * 看板侧栏（第 2 列）：项目选择器 + 需求/Bug + 新建卡 + 四个筛选项。
 *
 * ## 为什么从 `BoardPane` 搬出来
 *
 * `BoardPane.tsx` 一度 831 行，`AGENTS.md` 的硬线是 800。加多项目时它又长了 40 行，
 * 而这块侧栏本来就是**纯展示 + 回调**（自己不持有任何状态），搬出去零风险：
 * 所有状态仍由 `BoardPane` 持有，这里只接收值与 setter。
 *
 * ## 结构顺序是用户定的
 *
 * 项目选择器在**最上面、独占一行**：300px 宽里「看板」标题 + 需求/Bug 已占满一行，
 * 再塞项目名会把三样都挤到截断。**不做两级下拉**（项目 ▸ 需求/Bug）——
 * 两个维度正交，嵌套会让人以为 Bug 属于某个项目。
 */
export function BoardSidebar({
  projects,
  currentProjectId,
  onPickProject,
  onProjectsChanged,
  onManageProjects,
  kind,
  onPickKind,
  filters,
  onFiltersChange,
  showDrafts,
  draftCount,
  onNewCard
}: {
  projects: BoardProjectLite[]
  currentProjectId: string
  /** 切换项目。**清详情页**由上层做（它才知道详情页状态叫什么）。 */
  onPickProject: (id: string) => void
  onProjectsChanged: () => void
  onManageProjects: () => void
  kind: BoardKind
  onPickKind: (k: BoardKind) => void
  filters: BoardFilters
  onFiltersChange: (f: BoardFilters) => void
  /** 设置里「显示草稿卡」开着时才出现草稿筛选项。 */
  showDrafts: boolean
  draftCount: number
  onNewCard: () => void
}): React.JSX.Element {
  const { t } = useI18n()

  return (
    <aside className="cf-rail bd__left">
      {/* 行1：搜索 + 新建。**仿其它页面的左栏顶行**（Rail / TasksPane / BotsPane 的
          `.cf-rail__top` 都是「搜索框 flex:1 + 32×32 方形图标按钮」同排）——
          用户要求「仿其他页面设计左侧栏布局，搜索在顶部」。原来是项目选择器在最上，
          与产品的左栏习惯不一致。 */}
      <div className="cf-rail__top bd__tools">
        <div className="bd__search">
          <Search size={13} aria-hidden />
          <input
            className="cf-input"
            type="search"
            value={filters.query}
            placeholder={t('cf.board.searchPlaceholder')}
            onChange={(e) => onFiltersChange({ ...filters, query: e.target.value })}
          />
        </div>
        <button
          className="btn bd__new"
          type="button"
          onClick={onNewCard}
          title={t('cf.board.newCard')}
          aria-label={t('cf.board.newCard')}
        >
          <Plus size={16} aria-hidden />
        </button>
      </div>

      {/* 行2：小标题 + 项目选择（左）+ 需求/Bug 切换（右）。
          用户要求「项目选择还有需求、bug 能不能排成一行，那个看板文字去掉」，
          以及「能不能加个小标题，感觉这块间距不一样了」——原来 .bd__row 是唯一
          没有小标题的一组，和下面「停滞 / 缺失 / 草稿」的排法不一致，间距看着就不同。
          补上「项目」小标题后，四组都是「小标题 + 控件」同一套节奏。 */}
      <div className="bd__filtergroup bd__row">
        <div className="bd__filterlabel">{t('cf.board.projectLabel')}</div>
        <div className="bd__rowctl">
          <BoardProjectPicker
            projects={projects}
            currentId={currentProjectId}
            onPick={onPickProject}
            onChanged={onProjectsChanged}
            onManage={onManageProjects}
          />
          {/* 需求 / Bug 两个入口，共用四列。用产品现成的 .cf-seg 分段控件。
              `aria-label` 用「类型」而不是原标题——标题已去掉，读屏需要一个名字。 */}
          <div className="cf-seg bd__seg" role="radiogroup" aria-label={t('cf.board.kindLabel')}>
            {(['req', 'bug'] as BoardKind[]).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                className={`cf-seg__opt${kind === k ? ' is-on' : ''}`}
                onClick={() => onPickKind(k)}
              >
                {k === 'req' ? t('cf.board.subReq') : t('cf.board.subBug')}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 行3：筛选。搜索已经上移到行1，这里只剩三个可叠加的维度。
          **不吃 `flex: 1`**：左栏没有列表，撑满只会让控件贴顶、下方拖出 470px 空白，
          看起来像「下面的内容没画出来」。让它按内容高度收住。 */}
      <div className="bd__filters">
        {/* 停滞：不筛 / 超 7 天 / 超 14 天 / 超 30 天。按「进入当前列的天数」算。 */}
        <div className="bd__filtergroup">
          <div className="bd__filterlabel">{t('cf.board.filterStale')}</div>
          <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterStale')}>
            <button
              type="button"
              role="radio"
              aria-checked={filters.stale === 0}
              className={`cf-seg__opt${filters.stale === 0 ? ' is-on' : ''}`}
              onClick={() => onFiltersChange({ ...filters, stale: 0 })}
            >
              {t('cf.board.staleNone')}
            </button>
            {STALE_THRESHOLDS.map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={filters.stale === d}
                className={`cf-seg__opt${filters.stale === d ? ' is-on' : ''}`}
                onClick={() => onFiltersChange({ ...filters, stale: d })}
              >
                {fill(t('cf.board.staleOver'), { n: String(d) })}
              </button>
            ))}
          </div>
        </div>

        {/* 缺失：未写合规报告。不勾就是不筛。 */}
        <div className="bd__filtergroup">
          <div className="bd__filterlabel">{t('cf.board.filterMissing')}</div>
          <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterMissing')}>
            {(
              [
                [null, 'cf.board.missingNone'],
                ['noReport', 'cf.board.missingNoReport']
              ] as Array<[MissingKind | null, string]>
            ).map(([k, labelKey]) => (
              <button
                key={String(k)}
                type="button"
                role="radio"
                aria-checked={filters.missing === k}
                className={`cf-seg__opt${filters.missing === k ? ' is-on' : ''}`}
                onClick={() => onFiltersChange({ ...filters, missing: k })}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </div>

        {/* 草稿：关掉「显示草稿卡」时整项不出现——草稿已经不在看板上，
            留一个恒为 0 的筛选项只会让人以为「草稿还在，只是没显示」。
            **与上面两组同构**：小标题 + 分段/开关。原来它是一个横跨整行的条状按钮，
            和上下两组的「小标题 + 控件」不是一套画法，看着像另一件东西被塞进来。
            用户原话「草稿这栏感觉很怪，与其他容不了一起」。

            **两个选项的语义不能写成「不显示 / 显示」**：`filters.drafts` 为真时
            `BoardPane.tsx:203` 会把非草稿卡滤掉——即**只看草稿**，不是「显示草稿」。
            写成「不显示」会让人读成「把所有卡都不显示」，正好反了。
            所以是「全部 / 仅草稿 N」，与「不限 / 未写报告」同一句式（前一个是不过滤）。 */}
        {showDrafts && (
          <div className="bd__filtergroup">
            <div className="bd__filterlabel">{t('cf.board.filterDrafts')}</div>
            <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterDrafts')}>
              <button
                type="button"
                role="radio"
                aria-checked={!filters.drafts}
                className={`cf-seg__opt${!filters.drafts ? ' is-on' : ''}`}
                onClick={() => onFiltersChange({ ...filters, drafts: false })}
              >
                {t('cf.board.draftsAll')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={filters.drafts}
                className={`cf-seg__opt${filters.drafts ? ' is-on' : ''}`}
                onClick={() => onFiltersChange({ ...filters, drafts: true })}
              >
                {fill(t('cf.board.draftsOnly'), { n: String(draftCount) })}
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  )
}

/** 换「需求 / Bug」时清空筛选：筛选结果是针对一块板的，
 *  「换了板还带着上一个搜索词」最容易让人以为卡丢了。 */
export function pickKindResetFilters(
  k: BoardKind,
  setKind: (k: BoardKind) => void,
  setFilters: (f: BoardFilters) => void
): void {
  setKind(k)
  setFilters(EMPTY_FILTERS)
}
