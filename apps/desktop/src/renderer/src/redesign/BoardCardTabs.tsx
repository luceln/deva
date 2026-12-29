/**
 * 卡详情页签：固定页签导航（tablist）与当前面板（tabpanel）分开渲染。
 *
 * ## 为什么是 Tabs，而不是纵向区块
 *
 * 依据 Ludi-Herry 的「高级协同详情」模板
 * （`b-end-design-system-skill/references/05-page-templates-and-archetypes.md` 第三节目录）：
 * 详情页是 `DetailHeader + TabsContainer`，辅助页签装「复杂维度的辅助页签」。
 * 补充判据在 `references/04-composite-components.md` 第 60 行：
 * **标签页亲密度最低**，用于「信息体量庞大、互不依赖的平级大型模块」。
 *
 * ## 三个必须守住的边界
 *
 * 1. **页签固定、内容单独滚动**：tablist 放在滚动容器 `.bd__dtabs` 之外，由调用方固定在
 *    顶栏下方；`.bd__dtabs` 里只有当前 panel，切页签时由详情显式把它的 `scrollTop` 归零。
 *    页签位置不随内容高度、旧 `scrollTop` 或滚动容器夹取而跳动。
 * 2. **计数为 0 不显示数字**：`提交 0` 是噪音，且会让页签宽度随数据跳。
 * 3. **空页签仍然保留、点进去给空态**：页签数量若随数据变化，位置会横向跳，
 *    用户每次开卡都要重新找「评论」在哪；而且「确认确实没有提交」本身就是一次有效查询。
 *
 * ## 样式复用
 *
 * 外壳照 `ProfileView.tsx` 的 `.cf-ptabs`（产品里已有的 tabs）：`role="tablist"` +
 * `role="tab"` + `aria-selected`，下边线 `--border`、选中下边线 `--accent`，
 * 计数用 `--fg-subtle` + `tabular-nums`。**没有自造颜色**。
 */
import { useI18n } from '../i18n/i18n'
import { nextTabIndex } from './board-shared'

/** 固定页签 + 结项（仅结项卡出现）。顺序即显示顺序：
    需求：结项（若已结项）→ 概览 → 调研 → 决策 → 提交 → 验收 → 动态 → 评论；
    归类：工作项 → 概览 → 调研 → 决策 → 动态 → 评论。
    「调研」（#222）与「决策」相邻：调研结论是决策的输入，两者挨着读。 */
export type BoardCardTab =
  | 'desc'
  | 'research'
  | 'features'
  | 'kids'
  | 'decisions'
  | 'commits'
  | 'verify'
  | 'activity'
  | 'comments'
  | 'closeout'

export interface BoardCardTabsConfig {
  /** 当前页签（**受控**）。值由上层按卡记忆传入（`BoardPane` 的 `Map<cardId, tab>`）。 */
  tab: BoardCardTab
  /**
   * 调研份数（#222：简报份数 + 文档份数）。**为 0 时页签不显示数字**，但页签本身仍在：
   * 点进去要能确认「这张卡确实还没有调研」，空页签给一句怎么产生的说明。
   */
  research?: number
  /** 决策条数。**为 0 时页签不显示数字**，但页签本身仍在。 */
  decisions: number
  commits: number
  /** 验收条数。>0 才显示数字（沿用 `n > 0` 规则）。 */
  verifications: number
  comments: number
  /**
   * 工作项条数；仅归类使用。**为 0 时页签仍在、不带数字**：归类的「工作项」页签是固定入口，
   * 空归类点进去要能给出添加工作项的出路。
   */
  kids?: number
  /**
   * 卡是否已结项（`card.closedAt` 存在）。**仅在为真时**最前面多出「结项」页签。
   *
   * 为什么这个页签可以随数据出现 / 消失，而其它页签不行（见文件头边界 3）：
   * 结项是**终态**，非结项卡永远不会有它，结项卡永远有它，不存在「同一张卡页签忽多忽少」
   * 的跳位问题；而不放白占一个几乎永远空的「结项」页签，对在办的卡才是噪音。
   */
  closed?: boolean
  /**
   * 这是一张**归类**（`cardType === 'category'`）。
   *
   * 归类的固定页签是「工作项 / 概览 / 决策 / 动态 / 评论」：**没有功能点、提交、验收** ——
   * 那三样都由工作项各自承担，归类上再列一遍就是两套账（决策记录
   * `notes/implemented/2026-12-11-board-category-separation.md`）。
   * 归类的「工作项」页签恒定出现：它是往归类里加东西的唯一入口，藏起来就成了空壳。
   */
  category?: boolean
}

type Translate = ReturnType<typeof useI18n>['t']

function resolveTabs(
  config: BoardCardTabsConfig,
  t: Translate
): { panes: Array<[BoardCardTab, string, number]>; activeTab: BoardCardTab } {
  const { tab, research = 0, decisions, comments, commits, verifications, kids = 0, closed = false, category = false } = config

  const categoryPanes: Array<[BoardCardTab, string, number]> = [
    ['kids', t('cf.board.kidsTab'), kids],
    /* 概览承载归类描述与派生进度，没有计数字。 */
    ['desc', t('cf.board.detailOverviewTab'), -1],
    ['research', t('cf.board.research'), research],
    ['decisions', t('cf.board.decisions'), decisions],
    /* 动态**不显示计数**：时间线条数对「要不要点进去看」没有信息量。 */
    ['activity', t('cf.board.activityTab'), -1],
    ['comments', t('cf.board.comments'), comments]
  ]

  const panes: Array<[BoardCardTab, string, number]> = category
    ? categoryPanes
    : [
        /* 结项**仅结项卡出现、无计数、放最前**：终态卡最想先看「当初留下了什么」。 */
        ...(closed ? ([['closeout', t('cf.board.closeoutClosedTab'), -1]] as Array<[BoardCardTab, string, number]>) : []),
        /* 概览承载属性、描述与功能点；描述/功能点不再作为独立页签。 */
        ['desc', t('cf.board.detailOverviewTab'), -1],
        ['research', t('cf.board.research'), research],
        ['decisions', t('cf.board.decisions'), decisions],
        ['commits', t('cf.board.commits'), commits],
        ['verify', t('cf.board.verifyTab'), verifications],
        ['activity', t('cf.board.activityTab'), -1],
        ['comments', t('cf.board.comments'), comments]
      ]

  return {
    panes,
    activeTab: panes.some(([key]) => key === tab) ? tab : (panes[0]?.[0] ?? tab)
  }
}

/**
 * 固定页签栏：由详情放在顶栏与滚动面板之间，**不能放进 `.bd__dtabs`**。
 */
export function BoardCardTabList({
  onTabChange,
  ...config
}: BoardCardTabsConfig & {
  /** 点了某个页签：由 `BoardPane` 把「这张卡 → 这个页签」记进按卡记忆。 */
  onTabChange: (tab: BoardCardTab) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { panes, activeTab } = resolveTabs(config, t)

  function pick(next: BoardCardTab): void {
    if (next === activeTab) return
    onTabChange(next)
  }

  /* roving tabindex：Tab 只停在当前项，左右（及上下）方向键在页签间移动并立即激活，
     Home / End 直达首尾。激活与焦点同步，读屏报出的 aria-selected 不会落后一格。 */
  function moveTab(index: number, key: string): void {
    const next = nextTabIndex(index, key, panes.length)
    if (next === null) return
    const [nextKey] = panes[next]
    pick(nextKey)
    document.getElementById(`bd-tab-${nextKey}`)?.focus()
  }

  return (
    <div className="bd__tabbar">
      <div className="bd__tabs" role="tablist" aria-orientation="horizontal" aria-label={t('cf.board.detailTabsLabel')}>
        {panes.map(([key, label, n], index) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`bd-tab-${key}`}
            aria-selected={activeTab === key}
            aria-controls={activeTab === key ? `bd-tabpanel-${key}` : undefined}
            tabIndex={activeTab === key ? 0 : -1}
            className={`bd__tab${activeTab === key ? ' is-on' : ''}`}
            onClick={() => pick(key)}
            onKeyDown={(e) => {
              const handled = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']
              if (!handled.includes(e.key)) return
              e.preventDefault()
              moveTab(index, e.key)
            }}
          >
            {label}
            {/* 计数为 0 时**整段不渲染**（`n > 0`），不留一个「0」。 */}
            {n > 0 && <span className="bd__tabn">{n}</span>}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * 当前页签面板：放在 `.bd__dtabs` 里，是唯一随页签切换的内容块。
 * 只渲染当前 pane，避免未显示页签的 JSX 构造与副作用。
 */
export function BoardCardTabPanel({
  renderPane,
  ...config
}: BoardCardTabsConfig & {
  /**
   * 按页签渲染面板。**传函数而不是 ReactNode 映射**：多个面板若都先构造好，
   * 没显示的那些照样跑一遍 JSX 构造（评论 28 条那种会白跑），这里只构造当前这一块。
   */
  renderPane: (tab: BoardCardTab) => React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  const { activeTab } = resolveTabs(config, t)

  return (
    <div
      className="bd__tabbody"
      role="tabpanel"
      id={`bd-tabpanel-${activeTab}`}
      aria-labelledby={`bd-tab-${activeTab}`}
    >
      {renderPane(activeTab)}
    </div>
  )
}
