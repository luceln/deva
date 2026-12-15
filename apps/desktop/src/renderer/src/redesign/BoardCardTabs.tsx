/**
 * 卡详情的页签外壳：描述 / 子项 / 决策 / 提交 / 验收 / 动态 / 评论。
 *
 * ## 为什么是 Tabs，而不是四个纵向区块
 *
 * 依据 Ludi-Herry 的「高级协同详情」模板
 * （`b-end-design-system-skill/references/05-page-templates-and-archetypes.md` 第三节目录）：
 * 详情页是 `DetailHeader + TabsContainer`，辅助页签装「复杂维度的辅助页签」。
 * 补充判据在 `references/04-composite-components.md` 第 60 行：
 * **标签页亲密度最低**，用于「信息体量庞大、互不依赖的平级大型模块」。
 *
 * 这张卡的四个区块正合这条：`#91` 有 28 条评论、`#10` 有 6 条决策，
 * 纵向铺开时描述被顶到第一屏之外，读者要滚很久才回到「这张卡要做什么」。
 *
 * ## 三个必须守住的边界
 *
 * 1. **整页一个滚动区**：标题 / 属性表 / 指标卡 / 页签内容一起滚（滚动条在 `.bd__dtabs`），
 *    页签栏 `position: sticky; top: 0` 滚到顶就吸附，方便切 tab。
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

/** 八个固定页签 + 结项（仅结项卡出现）。顺序即显示顺序：读这张卡从「要做什么」开始，
    然后是「拆成了什么」，最后是留痕面；结项页签由 `BoardCardTabs` 依据 `closed` 前插在最前。 */
export type BoardCardTab =
  | 'desc'
  | 'features'
  | 'kids'
  | 'decisions'
  | 'commits'
  | 'verify'
  | 'activity'
  | 'comments'
  | 'closeout'

export function BoardCardTabs({
  tab,
  onTabChange,
  decisions: decisionCount,
  commits: commitCount,
  verifications: verifyCount,
  comments: commentCount,
  features,
  kids,
  closed,
  category,
  hideKids = false,
  evidenceOnly = false,
  renderPane
}: {
  /** 决策条数。**为 0 时页签不显示数字**，但页签本身仍在。 */
  decisions: number
  commits: number
  /** 验收条数。>0 才显示数字（沿用 `n > 0` 规则）。 */
  verifications: number
  comments: number
  /**
   * 功能点条数（`card.features` 的长度）。**为 0 时页签仍在、只是不带数字**：
   * 「这张卡一件件列出来了没有」本身是有效信息，页签忽隐忽现会让位置跳动。
   */
  features: number
  /**
   * 子卡条数。**`0` 时这个页签整个不出现**（Deva-36 改的口径，与文件头边界 3 相反——原因见下）。
   *
   * 旧规则是「页签恒定存在，没有子卡就点进去给空态」，前提是**每张卡都可能是父卡**。
   * 现在分层了：子卡自己不可能有子卡（协议只准一层），叶子需求也没有——
   * 对这两种卡，「子卡」页签是个永远空的假入口，用户会以为点进去能加。
   * 所以改成「只有真有子卡才出现」。
   *
   * 位置跳动这一条仍要顾：`kids` 只在「这张卡拆出了子卡」之后才从 0 变正数，
   * 那是一次真实的写入、用户正盯着看，页签多出来不构成「每次开卡都要重新找页签」。
   * 注意它**比「结项」约束更强**：结项是终态，子卡数是过程，可能来回变（子卡删光又变 0）。
   */
  kids: number
  /**
   * 卡是否已结项（`card.closedAt` 存在）。**仅在为真时**最前面多出「结项」页签。
   *
   * 为什么这个页签可以随数据出现 / 消失，而其它页签不行（见文件头边界 3）：
   * 结项是**终态**，非结项卡永远不会有它，结项卡永远有它，不存在「同一张卡页签忽多忽少」
   * 的跳位问题；而不放白占一个几乎永远空的「结项」页签，对在办的卡才是噪音。
   */
  closed: boolean
  /**
   * 这是一张**归类**（`cardType === 'category'`，Deva-36 第十四批）。
   *
   * 归类的页签是「描述 / 子卡 / 决策 / 动态 / 评论」：**没有功能点、提交、验收** ——
   * 那三样都由子卡各自承担，归类上再列一遍就是两套账（决策记录
   * `notes/implemented/2026-12-11-board-category-separation.md`）。
   * 另外归类的「子卡」页签**恒定出现**（哪怕 0 张）：它是往归类里加东西的唯一入口，
   * 藏起来就成了空壳。
   */
  category?: boolean
  /**
   * 归类**详情页**专用：页签里去掉「子卡」。
   *
   * 详情页的左栏就是子卡清单（按列分组、可点进每张卡），页签再挂一个「子卡」
   * 是同一份数据两条入口。卡面 / 其它复用 `BoardCardTabs` 的地方不传，行为不变。
   */
  hideKids?: boolean
  /**
   * 工作项详情重做后的「证据区」：正文与功能点已提到阅读轨道常驻，
   * 这里只留可切换的证据页签（结项 / 决策 / 提交 / 验收 / 动态 / 评论）。
   */
  evidenceOnly?: boolean
  /**
   * 按页签渲染面板。**传函数而不是 ReactNode 映射**：四个面板若都先构造好，
   * 没显示的三块照样跑一遍 JSX 构造（评论 28 条那种会白跑），
   * 而这里只该构造当前这一块。
   */
  renderPane: (tab: BoardCardTab) => React.ReactNode
  /**
   * 当前页签（**受控**）。
   *
   * 为什么不放在本组件里 `useState`：页签要**按卡各自记忆**，而本组件会随卡片切换被
   * 复用或被重挂载。状态留在组件内只有两种结果，两种都错：
   *  - 复用实例 → 跟着上一张卡串（`#7` 切到「决策」，打开没看过的卡也显示「决策」）
   *  - 强制重挂载（`key={card.id}`）→ 从子卡 / 提交详情返回时，父卡的「子项」「提交」被重置成「描述」
   *
   * 记忆的持有者在 `BoardPane`（跨 screen 常驻），用 `Map<cardId, tab>` **按卡隔离**；
   * 本组件只按传入值渲染，不持有任何页签状态。
   */
  tab: BoardCardTab
  /** 点了某个页签：由 `BoardPane` 把「这张卡 → 这个页签」记进按卡记忆。 */
  onTabChange: (tab: BoardCardTab) => void
}): React.JSX.Element {
  const { t } = useI18n()

  /* 归类能看的页签（顺序与人读的顺序一致）：描述 → 子卡 → 决策 → 动态 → 评论。
     `-1` = 不带数字：描述没计数；子卡的条数走下面分支单独给。 */
  const CATEGORY_PANES: ReadonlyArray<BoardCardTab> = ['desc', 'kids', 'decisions', 'activity', 'comments']

  const PANES: Array<[BoardCardTab, string, number]> = [
    /* 结项**仅结项卡出现、无计数、放最前**：终态卡最想先看「当初留下了什么」。 */
    ...(closed ? ([['closeout', t('cf.board.closeoutClosedTab'), -1]] as Array<[BoardCardTab, string, number]>) : []),
    /* 描述**没有计数字**：它要么有内容要么没有，一个数字不提供额外信息。 */
    ['desc', t('cf.board.fieldDescription'), -1],
    /* 功能点**独立成一个页签**（#29）：真值是 `card.features` 字段，与「子卡」是两件事，
       不再共用一个页签。页签恒定存在（计数为 0 只是不带数字，见文件头边界 3）。
       放在「子卡」之前：先看「这张卡自己要做哪几件事」，再看「拆成了哪几张卡」。 */
    ['features', t('cf.board.featurePointsTab'), features],
    /* 子卡**只在 `kids > 0` 时出现**（Deva-36）：子卡自己没有子卡、叶子需求也没有，
       常驻一个永远空的页签是假入口。旧注释「页签恒定存在防止位置跳动」的前提
       （所有卡都可能是父卡）已经随分层失效，理由见 `kids` 参数上的说明。 */
    ...(kids > 0 || category
      ? ([['kids', t('cf.board.kidsTab'), kids]] as Array<[BoardCardTab, string, number]>)
      : []),
    ['decisions', t('cf.board.decisions'), decisionCount],
    ['commits', t('cf.board.commits'), commitCount],
    ['verify', t('cf.board.verifyTab'), verifyCount],
    /* 动态**不显示计数**：传 -1（时间线的条数对「要不要点进去看」没有信息量，
       而且里程碑本来就是按阶段整批写的，数字会误导成「有几件事」）。 */
    ['activity', t('cf.board.activityTab'), -1],
    ['comments', t('cf.board.comments'), commentCount]
  ]

  const EVIDENCE_PANES: ReadonlyArray<BoardCardTab> = [
    'closeout',
    'decisions',
    'commits',
    'verify',
    'activity',
    'comments'
  ]
  /* 归类：按白名单削，而不是「在每一项上加 if」——白名单漏掉一项是「少显示」，
     黑名单写反是「把工作项才有的页签漏给归类」。子卡页签在归类上恒定出现。
     例外是归类**详情页**：那一屏子卡已提成左栏主位（`hideKids`），页签里再来一个是同一份数据两处入口。 */
  const panes = evidenceOnly
    ? PANES.filter(([key]) => EVIDENCE_PANES.includes(key))
    : category
      ? PANES.filter(([key]) => CATEGORY_PANES.includes(key) && !(hideKids && key === 'kids'))
      : PANES
  /* 正文 / 功能点不再作为页签出现：老记忆的 `desc` / `features` 落到第一个证据页签，
     不渲染一个页签栏没有任何高亮的空面板。 */
  const activeTab: BoardCardTab = panes.some(([key]) => key === tab) ? tab : (panes[0]?.[0] ?? tab)

  function pick(next: BoardCardTab): void {
    if (next === activeTab) return
    onTabChange(next)
  }

  /* roving tabindex：Tab 只停在当前项，左右（及上下）方向键在页签间移动并立即激活，
     Home / End 直达首尾。激活与焦点同步，读屏报出的 aria-selected 不会落后一格。 */
  function moveTab(index: number, key: string): void {
    const count = panes.length
    if (count === 0) return
    let next = index
    if (key === 'ArrowRight' || key === 'ArrowDown') next = (index + 1) % count
    else if (key === 'ArrowLeft' || key === 'ArrowUp') next = (index - 1 + count) % count
    else if (key === 'Home') next = 0
    else if (key === 'End') next = count - 1
    else return
    const [nextKey] = panes[next]
    pick(nextKey)
    document.getElementById(`bd-tab-${nextKey}`)?.focus()
  }

  return (
    <>
      <div className="bd__tabs" role="tablist" aria-orientation="horizontal" aria-label={t('cf.board.detailEvidence')}>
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
      <div
        className="bd__tabbody"
        role="tabpanel"
        id={`bd-tabpanel-${activeTab}`}
        aria-labelledby={`bd-tab-${activeTab}`}
      >
        {renderPane(activeTab)}
      </div>
    </>
  )
}