/**
 * 结项内容只读面板：从 `card.closeout`（四段 `\n` 串）读出来，按 bullet 逐条展示。
 *
 * 结项之后卡会离开看板、进归档；从归档点开详情时，7 个页签（描述/子项/决策/提交/验收/动态/评论）
 * 没有一个能看到当初填的结项内容 —— 于是补这个只读页签（仅结项卡出现，见 `BoardCardTabs`）。
 *
 * ## 分组
 *
 * 沿用结项表单的四段标题（`closeoutStable1/2` = 稳定知识，`closeoutImprove1/2` = 流程改进），
 * 两两归组。段标题直接复用表单的键，保证「填的时候叫什么、看的时候还叫什么」。
 *
 * ## 空段
 *
 * 四段里有的可能没填（结项表单只要求至少一段有内容）。空段**不渲染标题**，避免一屏「无内容」。
 * 四段全空这种「坏数据」不会出现（`missingCloseoutFields` 拦截），但兜一个整块空态更稳。
 */
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { closeoutItems, formatDate } from './board-shared'
import type { BoardCloseout } from '../../../shared/board-protocol'

/** 分组：稳定知识（事实/做法）、流程改进（照做/避免）。每组内每段用结项表单的标题键。 */
const SECTIONS: Array<{ group: string; fields: Array<{ key: keyof BoardCloseout; titleKey: string }> }> = [
  {
    group: 'cf.board.closeoutClosedGroupKnowledge',
    fields: [
      { key: 'stable1', titleKey: 'cf.board.closeoutStable1' },
      { key: 'stable2', titleKey: 'cf.board.closeoutStable2' }
    ]
  },
  {
    group: 'cf.board.closeoutClosedGroupProcess',
    fields: [
      { key: 'improve1', titleKey: 'cf.board.closeoutImprove1' },
      { key: 'improve2', titleKey: 'cf.board.closeoutImprove2' }
    ]
  }
]

export function BoardCloseoutPanel({ closeout }: { closeout: BoardCloseout }): React.JSX.Element {
  const { t } = useI18n()

  /* 过滤掉空段（`\n` 串拆完为空）；若某组一段都没内容，整组不渲染。 */
  const groups = SECTIONS.map((s) => ({
    group: s.group,
    sections: s.fields
      .map((f) => ({ titleKey: f.titleKey, items: closeoutItems(closeout[f.key] as string | undefined) }))
      .filter((sec) => sec.items.length > 0)
  })).filter((g) => g.sections.length > 0)

  return (
    <section className="bd__dsec">
      <div className="bd__closedhead">
        <span className="bd__closedat">{fill(t('cf.board.closeoutClosedAt'), { at: formatDate(closeout.closedAt) })}</span>
      </div>
      {groups.length === 0 ? (
        <div className="bd__tabempty">{t('cf.board.closeoutClosedEmpty')}</div>
      ) : (
        groups.map((g) => (
          <div key={g.group} className="bd__closedgroup">
            {/* 标题层级从 h2 起：卡标题是 h1，组（稳定知识/流程改进）是这屏的两根主分界 → h2，
                段标题 → h3。此前写 h3/h4 会从 h1 跳到 h3（impeccable 报 heading-order）。
                字号/颜色全由类控制，换标签不影响观感。 */}
            <h2 className="bd__closedgrouphd">{t(g.group)}</h2>
            {g.sections.map((sec) => (
              <div key={sec.titleKey} className="bd__closedsec">
                <h3 className="bd__closedsechd">{t(sec.titleKey)}</h3>
                <ul className="bd__closedlist">
                  {sec.items.map((item, i) => (
                    <li key={i} className="bd__closeditem">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ))
      )}
    </section>
  )
}
