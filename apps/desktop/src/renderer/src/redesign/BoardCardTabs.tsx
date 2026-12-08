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

/** 七个固定页签 + 结项（仅结项卡出现）。顺序即显示顺序：读这张卡从「要做什么」开始，
    然后是「拆成了什么」，最后是留痕面；结项页签由 `BoardCardTabs` 依据 `closed` 前插在最前。 */
export type BoardCardTab = 'desc' | 'kids' | 'decisions' | 'commits' | 'verify' | 'activity' | 'comments' | 'closeout'

export function BoardCardTabs({
  tab,
  onTabChange,
  decisions: decisionCount,
  commits: commitCount,
  verifications: verifyCount,
  comments: commentCount,
  kids,
  isChild,
  closed,
  blockTimes,
  renderPane
}: {
  /** 决策条数。**为 0 时页签不显示数字**，但页签本身仍在。 */
  decisions: number
  commits: number
  /** 验收条数。>0 才显示数字（沿用 `n > 0` 规则）。 */
  verifications: number
  comments: number
  /**
   * 子卡条数。**页签恒定存在**：父卡、以及没有子卡的卡，都显示这个页签。
   *
   * ⚠️ 这条不是可有可无：页签数量随数据变化的话，用户每次开卡都要重新找
   * 「评论」在哪（原文见文件头第 3 条边界）。所以「这张卡没有子卡」时
   * 不是把页签去掉，而是点进去给空态。
   */
  kids: number
  /**
   * 当前卡**自己**是子卡（`parentId` 非空）时为真。
   *
   * 子卡没有自己的子项（只许一层），所以它的「子项」页签里写的不是空态，
   * 而是说清「这块是子项，不再往下拆」。用两句话区分两种「没有」：
   * 「还没拆」和「不许再拆」是不同的事，混成同一句会让人以为可以加。
   */
  isChild: boolean
  /**
   * 卡是否已结项（`card.closedAt` 存在）。**仅在为真时**最前面多出「结项」页签。
   *
   * 为什么这个页签可以随数据出现 / 消失，而其它页签不行（见文件头边界 3）：
   * 结项是**终态**，非结项卡永远不会有它，结项卡永远有它，不存在「同一张卡页签忽多忽少」
   * 的跳位问题；而不放白占一个几乎永远空的「结项」页签，对在办的卡才是噪音。
   */
  closed: boolean
  /**
   * 各页签「最后动过」（`board-shared` 的 `blockLastAt` / `blockLagging` 算好传进来，本组件不判时间）。
   *
   * **只有 `lagging` 的那块加亮**：每个页签都挂一个同等强度的「3 天前」，读者两天就学会无视它；
   * 时间只有相对整卡有落差时才是信息。`label` 为空串 = 这块一条都没有，页签上不显示时间。
   */
  blockTimes: Partial<Record<BoardCardTab, { label: string; lagging: boolean }>>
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

  const PANES: Array<[BoardCardTab, string, number]> = [
    /* 结项**仅结项卡出现、无计数、放最前**：终态卡最想先看「当初留下了什么」。 */
    ...(closed ? ([['closeout', t('cf.board.closeoutClosedTab'), -1]] as Array<[BoardCardTab, string, number]>) : []),
    /* 描述**没有计数字**：它要么有内容要么没有，一个数字不提供额外信息。 */
    ['desc', t('cf.board.fieldDescription'), -1],
    /* 子项**恒定存在**（哪怕是子卡自己）。子卡这一页换成「功能点」——子卡不可能有子卡，
       那一页原本是死区（见 `BoardCardDetail.renderKids`）；功能点数在页内标题显示，页签不带数字。 */
    ['kids', isChild ? t('cf.board.featurePointsTab') : t('cf.board.kidsTab'), isChild ? 0 : kids],
    ['decisions', t('cf.board.decisions'), decisionCount],
    ['commits', t('cf.board.commits'), commitCount],
    ['verify', t('cf.board.verifyTab'), verifyCount],
    /* 动态**不显示计数**：传 -1（时间线的条数对「要不要点进去看」没有信息量，
       而且里程碑本来就是按阶段整批写的，数字会误导成「有几件事」）。 */
    ['activity', t('cf.board.activityTab'), -1],
    ['comments', t('cf.board.comments'), commentCount]
  ]

  function pick(next: BoardCardTab): void {
    if (next === tab) return
    onTabChange(next)
  }

  return (
    <>
      <div className="bd__tabs" role="tablist">
        {PANES.map(([key, label, n]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`bd-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={`bd-tabpanel-${key}`}
            className={`bd__tab${tab === key ? ' is-on' : ''}`}
            onClick={() => pick(key)}
          >
            {label}
            {/* 计数为 0 时**整段不渲染**（`n > 0`），不留一个「0」。 */}
            {n > 0 && <span className="bd__tabn">{n}</span>}
            {/* 最后动过：空块不显示；落后整卡的那块用 `.is-lag` 提一档，其余灰字。 */}
            {blockTimes[key]?.label && (
              <span
                className={`bd__tabt${blockTimes[key]?.lagging ? ' is-lag' : ''}`}
                title={t('cf.board.blockLagTitle')}
              >
                {blockTimes[key]?.label}
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        className="bd__tabbody"
        role="tabpanel"
        id={`bd-tabpanel-${tab}`}
        aria-labelledby={`bd-tab-${tab}`}
      >
        {renderPane(tab)}
      </div>
    </>
  )
}