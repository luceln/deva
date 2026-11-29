/**
 * 卡详情标题下方那一行属性。
 *
 * ## 为什么单独一个文件
 *
 * 它要装四件事（状态 / 优先级 / 标签 / 来源会话）以及标签的「就地编辑」浮层，
 * 塞进 `BoardCardDetail.tsx` 会把那个文件推过 800 行（仓库根 `AGENTS.md` 的硬线）。
 *
 * ## 形状约束（都是别家做错过的，见 BoardCardDetail 的文件头）
 *
 * - **一行**，不是纵向五行：`flex-wrap: nowrap`，标签多了自己横向收，不换行把描述顶下去。
 * - **就地可改**：点值直接开下拉，不开侧栏抽屉。
 * - **状态与优先级同一种视觉**：都是「文字 + 箭头」，不做一个彩色 pill 一个灰字。
 *
 * ## 下拉必须是产品现成的 `components/Select.tsx`
 *
 * 之前这里自己拼了一套 `role="listbox"`，选项用 `<button class="select-menu__opt">`——
 * `.select-menu__opt` 是给 `<div>` 写的，没重置 `button` 的默认边框/背景/内距，
 * 展开后是一串带框圆角块（用户原话「下拉选项怎么这么丑」）。
 *
 * 现在直接用 `Select`：portal 定位不被裁、完整键盘导航、`aria-activedescendant` 全套 ARIA，
 * 并且与产品其他下拉同一个外观。`Select` 缺的只有「触发态就是一行文字」这一档，
 * 靠它现成的 `inline` + `className` 覆盖宽高实现，**没有复制一份组件**。
 */
import { useEffect, useRef, useState } from 'react'
import { Clock, Plus, X } from 'lucide-react'
import type { BoardColumn } from '../../../shared/board-protocol'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import { Select } from '../components/Select'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'
import type { BoardCardFull, BoardPriority } from './board-api'

/** 优先级三档，顺序即控件顺序（P0 最紧）。 */
const PRIORITIES: readonly BoardPriority[] = ['P0', 'P1', 'P2']

export function BoardCardProps({
  card,
  priority,
  tags,
  tagInput,
  onTagInput,
  onAddTag,
  onRemoveTag,
  onPickPriority,
  onChangeColumn,
  onOpenSession
}: {
  card: BoardCardFull
  priority: BoardPriority | undefined
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  onAddTag: () => void
  onRemoveTag: (tag: string) => void
  onPickPriority: (p: BoardPriority) => void
  /** 就地改状态：选四列之一。 */
  onChangeColumn: (col: BoardColumn) => void
  onOpenSession: (sessionId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [tagOpen, setTagOpen] = useState(false)
  const tagRef = useRef<HTMLInputElement | null>(null)

  /* 标签浮层打开时把焦点给输入框：用户点「＋」就是要打字。 */
  useEffect(() => {
    if (tagOpen) tagRef.current?.focus()
  }, [tagOpen])

  /**
   * 优先级选项。「没定」作为**同一列表里的一个选项**（不是分隔线下面另起一档）：
   * `Select` 自己管高亮与键盘，替它排除一个特殊项会拆成两套判定。
   * 值用 `''` 代表「没定」——`Select` 的 `value` 要和 option 的 `value` 同类型，不能用 undefined。
   */
  const priorityItems = [
    ...PRIORITIES.map((p) => ({ value: p as string, label: p })),
    { value: '', label: t('cf.board.priUnset') }
  ]

  return (
    <div className="bd__attrrow">
      {/* ── 状态：当前列名，点开选四列之一 ── */}
      <div className="bd__attr">
        <span className="bd__attrlabel">{t('cf.board.fieldStatus')}</span>
        <Select
          inline
          className="bd__attrsel"
          aria-label={t('cf.board.fieldStatus')}
          items={BOARD_COLUMN_ORDER.map((col) => ({ value: col, label: t(COLUMN_LABEL_KEY[col]) }))}
          value={card.column}
          onChange={(col) => onChangeColumn(col)}
          display={<span className="bd__attrtext">{t(COLUMN_LABEL_KEY[card.column])}</span>}
        />
      </div>

      {/* ── 优先级：P0/P1/P2，与状态同一种视觉（文字 + 箭头），不做彩色 pill ── */}
      <div className="bd__attr">
        <span className="bd__attrlabel">{t('cf.board.fieldPriority')}</span>
        <Select
          inline
          className="bd__attrsel"
          aria-label={t('cf.board.fieldPriority')}
          items={priorityItems}
          value={priority ?? ''}
          /* 再点一次同一档 = 取消（三档之外还有「没定」这一态）。 */
          onChange={(v) => onPickPriority(v === (priority ?? '') ? ((priority ?? '') as BoardPriority) : (v as BoardPriority))}
          display={
            priority ? (
              /* 与「状态」保持**同一种视觉**：纯文字 + 箭头，不做彩色 pill
                 （用户明确要求「要 pill 都 pill，要文字都文字」）。 */
              <span className="bd__attrtext">{priority}</span>
            ) : (
              /* 三档之外还有「没定」这一态：写成可点的占位，暗示能点。 */
              <span className="bd__attrtext bd__attrempty">{t('cf.board.priUnset')}</span>
            )
          }
        />
      </div>

      {/* ── 标签：标签条直接铺在这一行里，点「＋」加 ── */}
      <div className="bd__attr bd__attr--tags">
        <span className="bd__attrlabel">{t('cf.board.fieldTags')}</span>
        <div className="bd__tagbox">
          {tags.map((tag) => (
            <span key={tag} className="cf-badge bd__tag">
              {tag}
              <button
                className="bd__tagx"
                type="button"
                onClick={() => onRemoveTag(tag)}
                title={t('cf.board.tagRemove')}
              >
                <X size={10} aria-hidden />
              </button>
            </span>
          ))}
          <button
            className="bd__addbtn"
            type="button"
            aria-haspopup="dialog"
            aria-expanded={tagOpen}
            title={t('cf.board.tagPlaceholder')}
            onClick={() => setTagOpen((v) => !v)}
          >
            <Plus size={11} aria-hidden />
            {t('cf.board.tagAdd')}
          </button>
        </div>
      </div>

      {/* ── 来源会话：没有来源时整块不渲染，不写「无」 ──
          **不带图标**：属性行是「只读信息带」，另外三项（状态 / 优先级 / 标签）都是
          「标签小字 + 值」的纯文字结构，这一项早先单独挂一枚 `message-square` 图标，
          在 12px 下缩成一个「口」，既认不出是消息气泡，又破坏了这一行的同构。
          换 `message-circle` 能好认一点，但仍会多出一个别处没有图形元素。
          所以按同构处理：补一枚与另外三项同一档的标签小字，值就是会话名本身。 */}
      {card.sessionId && (
        <div className="bd__attr bd__attr--session">
          <span className="bd__attrlabel">{t('cf.board.fieldSession')}</span>
          <button
            className="bd__sessionlink"
            type="button"
            onClick={() => onOpenSession(card.sessionId as string)}
            title={t('cf.board.sessionOpen')}
          >
            <span className="bd__sessionname">{card.sessionTitle || card.sessionId}</span>
          </button>
        </div>
      )}

      {/*
        标签输入浮层：**不在 `Select` 的覆盖范围**（它选的是一个已有选项，这里要新造一个值），
        所以仍然用产品的 `.select-menu` 外壳（`Rail.tsx` 的筛选浮层同款结构）。
        位置由 CSS 相对「＋」按钮定位（`.bd__tagpop`），不手写内联 style。
      */}
      {tagOpen && (
        <>
          <div className="select-menu__backdrop" role="presentation" onClick={() => setTagOpen(false)} />
          <div className="select-menu bd__attrpop" role="dialog" aria-label={t('cf.board.tagAdd')}>
            <div className="bd__attrpop--tag">
              <input
                ref={tagRef}
                className="cf-input"
                value={tagInput}
                placeholder={t('cf.board.tagPlaceholder')}
                onChange={(e) => onTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    onAddTag()
                    setTagOpen(false)
                  }
                  if (e.key === 'Escape') setTagOpen(false)
                }}
              />
              <button
                className="btn btn--sm btn--primary bd__attrpop--tagadd"
                type="button"
                onClick={() => {
                  onAddTag()
                  setTagOpen(false)
                }}
                disabled={!tagInput.trim()}
              >
                {t('cf.board.tagAdd')}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * 停留天数：**只读派生值，放标题右侧**（不是属性行里）。
 *
 * 理由：它是算出来的（`daysInColumn`），跟可编辑属性并列会被当成能改的。
 * Jira 把同类东西叫 `time in status` 并放在标题区，这里照这个位置。
 *
 * **它不是按钮**：原先它和「推进到…」并排在顶栏右侧、都长得像一行文字，
 * 用户分不清哪个能点（原话「右上角的按钮居然只有文字形式，不是button」）。
 * 现在它退成纯文本，可点的那个用真 `.btn` 外观。
 */
export function StaleBadge({ days }: { days: number }): React.JSX.Element | null {
  const { t } = useI18n()
  if (days <= 0) return null
  return (
    <span className="bd__stale" title={fill(t('cf.board.staleTitle'), { n: String(days) })}>
      <Clock size={12} aria-hidden />
      {fill(t('cf.board.staleDays'), { n: String(days) })}
    </span>
  )
}