/**
 * 工作项：归类卡面上的折叠条 + 展开列表。
 *
 * ## 为什么单独一个文件
 *
 * `BoardColumnView.tsx` 已经 409 行（卡面 + 列 + 新建对话框三块）。工作项的折叠条、
 * 展开列表、四态形状、完成计数是一整块独立逻辑，按 AGENTS.md「超过约 800 行时新功能
 * 放进新模块」的口径先拆出来，避免那个文件继续长。
 *
 * ## 四条硬约束（来源都是代码里既有登记，不是我的偏好）
 *
 * - **B5 / B6**：展开/收起**不许改列宽**，也不许让列变宽。列宽只由 `--bd-col-w` 决定，
 *   三处独立登记过这条（`BoardPane.tsx` 的空列注释、`BoardColumnView.tsx:72`、
 *   `board.css:217`）。所以这里不碰任何 width。
 * - **B7**：工作项标题在 160px 最窄列里不许把卡撑破 —— 单行截断 + `title` 兜全文。
 * - **C2**：一张卡不许出现两个都会改列的动作。这里的按钮只改**工作项自己的状态**，
 *   不碰 `column`，与卡面的「推进/确认」不是一回事，不能合并。
 * - **G2**：运行时状态类名用 `is-` 前缀，不用 `--`。
 *
 * ## 为什么折叠状态放在父组件、不放这里
 *
 * 展开态是**每张归类各自的**，且要在「切屏回来还在」时保住。放在 `BoardCardView` 的
 * 上层（`BoardColumnView`）会随列重渲染丢失，所以用 `Set<cardId>` 存在 `BoardPane`。
 */
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useAnchoredPopover } from './use-anchored-popover'
import { fill } from './shell-common'
import type { BoardCardFull as BoardCard } from './board-api'

/** 工作项的四个状态。搁置不是第五个状态，是 `shelvedAt` 标记（见 plan.md）。 */
export type ChildState = 'pending' | 'doing' | 'done' | 'dropped'

/**
 * 一个工作项算不算「做完了」。
 *
 * `dropped` 也算完成（Q4 拍板：「决定不做」是这块的终态，不是未完成）。
 * **搁置中的不算** —— 它可能被解冻后继续做，算进来会让「4/4 做完，可以结项」
 * 在还有搁置项时提前出现（T5：搁置拦住结项）。
 */
export function isChildSettled(c: BoardCard): boolean {
  if (c.shelvedAt) return false
  const s = (c.childState ?? 'pending') as ChildState
  return s === 'done' || s === 'dropped'
}

export interface ChildStats {
  /** 已结算（done + dropped，且未搁置）。 */
  settled: number
  total: number
  dropped: number
  shelved: number
}

/** 折叠条上的三个数：完成 / 总数 / 废弃 / 搁置。分开报，不并进完成数。 */
export function childStats(children: BoardCard[]): ChildStats {
  let settled = 0
  let dropped = 0
  let shelved = 0
  for (const c of children) {
    const s = (c.childState ?? 'pending') as ChildState
    if (c.shelvedAt) shelved++
    if (isChildSettled(c)) settled++
    if (s === 'dropped') dropped++
  }
  return { settled, total: children.length, dropped, shelved }
}

/** 工作项状态的形状语言：**不用颜色**，靠边框形状 + 文字（界面铁律 3）。 */
function stateClass(s: ChildState): string {
  return `bd__kid is-${s}`
}

/** 状态 → i18n 键。卡面与详情页两处共用这一张表，不许各自写一份（术语会分叉）。 */
export const KID_STATE_KEY = {
  pending: 'cf.board.kidPending',
  doing: 'cf.board.kidDoing',
  done: 'cf.board.kidDone',
  dropped: 'cf.board.kidDropped'
} as const

/** 状态词。术语与状态词表、注解卡必须是同一个词（改要全局改）。 */
function stateLabel(s: ChildState, t: ReturnType<typeof useI18n>['t']): string {
  return t(KID_STATE_KEY[s])
}

/** 一块工作项行。`onOpen` 打开工作项自己的详情页。**卡面与详情页共用这一份**，
 *  否则两处各写一套，形状与术语迟早分叉。
 *
 *  `showSeq`：详情页「工作项」里每行标题前显示 `#seq`，一眼看出是哪张卡（卡面窄列不显示，
 *  免得 160px 里把标题挤没——复用同一行、只多一个可选开关）。
 *
 *  `onSetState` / `onSetShelved` **有值才渲染行内动作**：卡面（窄列）不传，详情页传。
 *  这不是「同一行两种画法」，是「同一行按容器宽度给不给入口」——160px 里再加两个下拉
 *  会把标题压没（B7 那条硬约束）。 */
export function ChildRow({
  card,
  onOpen,
  showSeq = false,
  onSetState,
  onSetShelved
}: {
  card: BoardCard
  onOpen: (id: string) => void
  showSeq?: boolean
  /** 改这张工作项的状态。不传 = 不渲染状态菜单（卡面窄列）。 */
  onSetState?: (id: string, state: ChildState) => void
  /** 搁置 / 解冻这张工作项。不传 = 不渲染按钮。 */
  onSetShelved?: (id: string, shelved: boolean) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const s = (card.childState ?? 'pending') as ChildState
  /* 搁置：「原状态」是**读 state 得来的**，不是另存快照 —— 解冻后什么都不用恢复
     （3a 的 §「恢复原状态是个伪动作」）。
     ⚠️ 但**行内只写「已搁置」**，「原：X」放在 `title` 里。
     实测 200px 的行里「已搁置（原：已完成）」占 110px，把标题压到 72px
     （正常行标题有 149px），工作项名几乎看不出是哪一块。状态词是这一行里最该短的，
     原状态是**次要信息**，悬停能看到就够；用户真要追究"原来是什么"，开详情页更合适。 */
  const stateText = stateLabel(s, t)
  const label = card.shelvedAt ? t('cf.board.kidShelved') : stateText
  const hint = card.shelvedAt ? fill(t('cf.board.kidShelvedFrom'), { state: stateText }) : undefined
  const shelved = !!card.shelvedAt
  return (
    <div className={`${stateClass(s)}${shelved ? ' is-shelved' : ''}`}>
      <button
        type="button"
        className="bd__kidtitle"
        onClick={(e) => {
          /* 工作项标题在卡面里内嵌于可点的归类 `<article>`，必须 stopPropagation，
             否则点工作项会同时触发「打开归类详情」。在详情页里无副作用。 */
          e.stopPropagation()
          onOpen(card.id)
        }}
        title={card.title}
      >
        {showSeq && (
          <span className="bd__kidseq">
            #{card.seq}
            {' '}
          </span>
        )}
        {card.title}
      </button>
      {/* 行内动作：只在详情页出现（卡面不传回调）。放 `order: -1` 之后、状态词之前，
          视觉上是「（入口）状态 标题」，与状态列左对齐的版式一致。 */}
      <KidStateActions card={card} onSetState={onSetState} onSetShelved={onSetShelved} />
      <span className="bd__kidstate" title={hint}>
        {label}
      </span>
    </div>
  )
}

/**
 * 工作项行内动作（改状态 / 搁置）。`ChildRow` 与归类详情工作项列表共用一份：
 * 状态菜单的浮层、已搁置时禁改状态的口径只写一处。
 */
export function KidStateActions({
  card,
  onSetState,
  onSetShelved
}: {
  card: BoardCard
  onSetState?: (id: string, state: ChildState) => void
  onSetShelved?: (id: string, shelved: boolean) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const s = (card.childState ?? 'pending') as ChildState
  const shelved = !!card.shelvedAt
  const [menuOpen, setMenuOpen] = useState(false)
  /* 浮层锚点是**按钮本身**（`useAnchoredPopover` 收 HTMLElement）：它自己量位置、
     自己管点外关闭与 Esc，不必在这里再算坐标。 */
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  /* 搁置中的卡**不许改状态**（`board-child.ts:78` 同口径），所以菜单入口直接不出现——
     让用户点开再被拒，不如一开始就不给。 */
  const canSetState = !!onSetState && !shelved
  if (!canSetState && !onSetShelved) return null
  return (
    <span className="bd__kidacts">
      {canSetState && (
        <button
          ref={btnRef}
          type="button"
          className="btn btn--sm btn--ghost bd__kidact"
          onClick={(e) => {
            e.stopPropagation()
            if (!btnRef.current) return
            setMenuAnchor(btnRef.current)
            setMenuOpen(true)
          }}
          title={t('cf.board.kidStateMenu')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        >
          <ChevronDown size={12} aria-hidden />
        </button>
      )}
      {onSetShelved && (
        <button
          type="button"
          className="btn btn--sm btn--ghost bd__kidact"
          onClick={(e) => {
            e.stopPropagation()
            onSetShelved(card.id, !shelved)
          }}
        >
          {shelved ? t('cf.board.kidUnshelve') : t('cf.board.kidShelve')}
        </button>
      )}
      {menuOpen && menuAnchor && (
        <KidStateMenu
          anchor={menuAnchor}
          current={s}
          onPick={(state) => {
            setMenuOpen(false)
            onSetState?.(card.id, state)
          }}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </span>
  )
}

/**
 * 工作项状态菜单（四态单选）。
 *
 * **复用卡面的一整套浮层做法**（`.select-menu` + `createPortal` + `useAnchoredPopover`）：
 * 工作项行在滚动容器里，`absolute` 会被容器的 `overflow` 裁掉；而且同一个屏幕上已经有两个
 * 长得一样的浮层了（卡菜单、「更多标签」），再造第三种外观只会让人以为是别的控件。
 *
 * **四态全列、当前那项打勾**：用户看的是「这张卡在四档里的哪一档」，
 * 只列「能去的那几档」会让这份菜单读起来像残缺的选择器。
 */
function KidStateMenu({
  anchor,
  current,
  onPick,
  onClose
}: {
  anchor: HTMLElement
  current: ChildState
  onPick: (s: ChildState) => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  const states: ChildState[] = ['pending', 'doing', 'done', 'dropped']
  return createPortal(
    <div
      ref={ref}
      className="select-menu bd__cardmenu"
      role="menu"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
    >
      {states.map((s) => (
        <button
          key={s}
          type="button"
          role="menuitemradio"
          aria-checked={s === current}
          className="bd__cardmenu__item"
          onClick={() => {
            onClose()
            onPick(s)
          }}
        >
          <span className="bd__kidmenustate">{stateLabel(s, t)}</span>
          {s === current && <Check size={13} aria-hidden />}
        </button>
      ))}
    </div>,
    document.body
  )
}

/**
 * 折叠条 + 展开列表。
 *
 * ⚠️ **当前没有使用方**（Deva-36）：卡面不再挂工作项折叠条——归类不进列、工作项自己进列，
 * 同一批卡不能既在列里又挂在别的卡上。工作项明细统一在详情页的「工作项」页签里，
 * 那里用的是本文件的 `ChildRow` / `childStats`。
 * 保留这个组件是因为「归类卡面上看一眼名下有什么」仍是可预期要回来的需求，
 * 但**它的展开态已从 `BoardPane` 撤掉**（`openKids` 现在没有任何消费方）。
 * 真要用之前先想清楚：它一回来就会和列里的工作项重复显示。
 *
 * `open` 由上层持有（每张卡各自一份），这里只负责显示与派发。
 */
export function BoardCardChildren({
  children,
  open,
  onToggle,
  onOpenChild
}: {
  children: BoardCard[]
  open: boolean
  onToggle: () => void
  onOpenChild: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const stats = childStats(children)
  const Arrow = open ? ChevronDown : ChevronRight

  return (
    <div className="bd__kids">
      {/* 折叠条：三个数分开写。收起时也显示，否则「这张卡拆过」这件事看不到。 */}
      <button
        type="button"
        className="bd__kidstoggle"
        onClick={(e) => {
          e.stopPropagation()
          onToggle()
        }}
        aria-expanded={open}
      >
        <Arrow size={12} aria-hidden />
        <span className="bd__kidscount">
          {fill(t('cf.board.kidsProgress'), {
            done: String(stats.settled),
            total: String(stats.total)
          })}
        </span>
        {stats.dropped > 0 && (
          <span className="bd__kidsextra">
            {fill(t('cf.board.kidsDropped'), { n: String(stats.dropped) })}
          </span>
        )}
        {stats.shelved > 0 && (
          <span className="bd__kidsextra">
            {fill(t('cf.board.kidsShelved'), { n: String(stats.shelved) })}
          </span>
        )}
      </button>

      {open && (
        /* 展开后自己滚，不把整列撑爆（B6 只允许变高，但列体高度有限）。
           6 行是估的，等真实卡高量出来再改。 */
        <div className="bd__kidlist">
          {children.map((c) => (
            <ChildRow key={c.id} card={c} onOpen={onOpenChild} />
          ))}
        </div>
      )}
    </div>
  )
}