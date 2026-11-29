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
 * 1. **切页签不动整页滚动位置**：内容区自己滚（`overflow-y: auto` + `flex: 1; min-height: 0`），
 *    滚动条挂在 `.bd__tabbody` 上，不是 `window`。
 * 2. **计数为 0 不显示数字**：`提交 0` 是噪音，且会让页签宽度随数据跳。
 * 3. **空页签仍然保留、点进去给空态**：页签数量若随数据变化，位置会横向跳，
 *    用户每次开卡都要重新找「评论」在哪；而且「确认确实没有提交」本身就是一次有效查询。
 * 4. **每个页签记住自己的滚动位置**：从「评论」切到「决策」再切回来，评论停在原处。
 *
 * ## 样式复用
 *
 * 外壳照 `ProfileView.tsx` 的 `.cf-ptabs`（产品里已有的 tabs）：`role="tablist"` +
 * `role="tab"` + `aria-selected`，下边线 `--border`、选中下边线 `--accent`，
 * 计数用 `--fg-subtle` + `tabular-nums`。**没有自造颜色**。
 */
import { useCallback, useRef, useState } from 'react'
import { useI18n } from '../i18n/i18n'

/** 四个页签的键。顺序即显示顺序：读这张卡从「要做什么」开始。 */
export type BoardCardTab = 'desc' | 'decisions' | 'commits' | 'comments'

export function BoardCardTabs({
  decisions: decisionCount,
  commits: commitCount,
  comments: commentCount,
  renderPane
}: {
  /** 决策条数。**为 0 时页签不显示数字**，但页签本身仍在。 */
  decisions: number
  commits: number
  comments: number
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
  /* 每个页签保留自己的滚动位置：从「评论」切到「决策」再切回来，
     评论仍停在原处，而不是被重置到顶部。 */
  const scrollTops = useRef<Record<string, number>>({})
  const bodyRef = useRef<HTMLDivElement | null>(null)

  const PANES: Array<[BoardCardTab, string, number]> = [
    /* 描述**没有计数字**：它要么有内容要么没有，一个数字不提供额外信息。 */
    ['desc', t('cf.board.fieldDescription'), -1],
    ['decisions', t('cf.board.decisions'), decisionCount],
    ['commits', t('cf.board.commits'), commitCount],
    ['comments', t('cf.board.comments'), commentCount]
  ]

  function pick(next: BoardCardTab): void {
    if (next === tab) return
    /* 记下当前页签滚到哪，切换后再写回去；目标面板的 DOM 此刻还没渲染。 */
    if (bodyRef.current) scrollTops.current[tab] = bodyRef.current.scrollTop
    setTab(next)
  }

  /* 切完把目标页签的旧位置写回去。
   *
   * **必须 `useCallback` 固定身份**：内联的 callback ref 每次重渲染都是新函数，
   * React 会先以 `null` 再以新节点调用它——等于每次重渲染都执行一遍
   * `node.scrollTop = scrollTops.current[tab] ?? 0`，把用户滚到的位置重置回 0。
   * 实测症状：在评论页签滚到 180px，点一条「标为已解决」（触发 `reload()` → 重渲染），
   * 滚动位置无条件回到顶部。这与「切页签保留位置」的初衷正好相反。
   *
   * 依赖只有 `tab`：页签没换时 ref 身份不变，重渲染不再碰 scrollTop。 */
  const bindBody = useCallback(
    (node: HTMLDivElement | null) => {
      bodyRef.current = node
      if (node) node.scrollTop = scrollTops.current[tab] ?? 0
    },
    [tab]
  )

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
        ref={bindBody}
        role="tabpanel"
        id={`bd-tabpanel-${tab}`}
        aria-labelledby={`bd-tab-${tab}`}
      >
        {renderPane(tab)}
      </div>
    </>
  )
}