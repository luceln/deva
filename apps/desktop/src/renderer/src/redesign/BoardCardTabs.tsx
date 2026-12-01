/**
 * 卡详情的页签外壳：描述 / 决策 / 提交 / 评论。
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
import { useState } from 'react'
import { useI18n } from '../i18n/i18n'

/** 五个页签的键。顺序即显示顺序：读这张卡从「要做什么」开始，然后是「拆成了什么」。 */
export type BoardCardTab = 'desc' | 'kids' | 'decisions' | 'commits' | 'comments'

export function BoardCardTabs({
  decisions: decisionCount,
  commits: commitCount,
  comments: commentCount,
  kids,
  isChild,
  renderPane
}: {
  /** 决策条数。**为 0 时页签不显示数字**，但页签本身仍在。 */
  decisions: number
  commits: number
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
   * 按页签渲染面板。**传函数而不是 ReactNode 映射**：四个面板若都先构造好，
   * 没显示的三块照样跑一遍 JSX 构造（评论 28 条那种会白跑），
   * 而这里只该构造当前这一块。
   */
  renderPane: (tab: BoardCardTab) => React.ReactNode
}): React.JSX.Element {
  const { t } = useI18n()
  /* 默认「描述」：它是「要做什么」，是读这张卡的第一站。 */
  const [tab, setTab] = useState<BoardCardTab>('desc')

  const PANES: Array<[BoardCardTab, string, number]> = [
    /* 描述**没有计数字**：它要么有内容要么没有，一个数字不提供额外信息。 */
    ['desc', t('cf.board.fieldDescription'), -1],
    /* 子项**恒定存在**（哪怕是子卡自己）。子卡时数字不显示 —— 它不可能有子项。 */
    ['kids', t('cf.board.kidsTab'), isChild ? 0 : kids],
    ['decisions', t('cf.board.decisions'), decisionCount],
    ['commits', t('cf.board.commits'), commitCount],
    ['comments', t('cf.board.comments'), commentCount]
  ]

  function pick(next: BoardCardTab): void {
    if (next === tab) return
    setTab(next)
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