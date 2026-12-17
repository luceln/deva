/**
 * 看板「一列」以及列里的卡、新建卡的弹窗。
 *
 * ## 为什么单独一个文件
 *
 * `BoardPane.tsx` 只该管**主屏布局与子屏路由**；列与卡是纯展示组件，改动理由与路由无关。
 * 拆开前 `BoardPane.tsx` 已 954 行，越过了 AGENTS.md 的 800 行硬线。
 *
 * ## 这一层的职责边界
 *
 * 只画与转发回调，**不自己调 `boardApi()`**：一切写操作由 `BoardPane` 持有
 * （它维护卡列表与广播覆盖的那套状态机，见 `BoardPane.tsx` 顶部注释）。
 * 这里多调一次接口，就会出现两处各自维护卡片副本。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { BoardKind } from '../../../shared/board-protocol'
import { CheckCheck, CircleSlash, Clock, CornerDownRight, FolderOutput, ListChecks, MessageSquare, MoreHorizontal, RotateCcw, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { Modal } from '../components/Modal'
import { fill } from './shell-common'
import { useImeComposing } from './use-ime-composing'
import { BoardColumnScroll } from './BoardColumnScroll'
import { BoardCategoryHeader } from './BoardCategoryHeader'
import {
  COLUMN_LABEL_KEY,
  COLUMN_EMPTY_ICON,
  CARD_TAG_LIMIT,
  STALE_THRESHOLDS,
  RENDERER_COLUMN_ORDER,
  activityLabel,
  daysInColumn,
  nextColumnOf,
  isCancelColumn,
  isLastColumn,
  gapsOf,
  showsBadgeFor,
  type RendererColumn
} from './board-shared'
import type { BoardCardFull as BoardCard } from './board-api'

/**
 * 卡操作回调集合。列容器与卡两处都往下传同一组动作，签名三年来一直是同一套，
 * 各写一份会出现「列里加了 `onConfirmColumn`、卡里忘了加」这种半传状态。
 *
 * 边界说明：`onDropCard` 只在列容器上（拖放落在列体），卡上不需要。
 */
export type CardActions = {
  onOpen: (id: string) => void
  onConfirm: (id: string) => void
  onConfirmColumn: (id: string) => void
  onAdvance: (id: string) => void
  /** 已取消列的「重新打开」：回收到待澄清。 */
  onReopen: (id: string) => void
  /** 点卡面「评论数」：打开详情并直达「评论」页签（区别于整卡点击落默认页签）。 */
  onOpenComments: (id: string) => void
  /** 草稿卡被按住拖动时（禁拖）的反馈：上方弹一条 toast 说明「要先确认成立才能拖」。 */
  onDraftDragAttempt: (id: string) => void
  /** 卡面 ⋯ 菜单：移到回收站（软删除，带撤销 toast）。 */
  onTrash: (id: string) => void
  /** 卡面 ⋯ 菜单：移到「已取消」列（旁路终点列）。 */
  onMoveToCancel: (id: string) => void
  /**
   * 卡面 ⋯ 菜单：**移出归类**（`parentId` 置空，回到「独立需求」）。
   * 只对工作项有意义，独立需求上菜单项不渲染。摘出**不改 `draft`**（那是人的动作）。
   */
  onDetach: (id: string) => void
  /**
   * 卡面「结项」按钮（实现中列的卡才有）。**可选**：非末列传 `undefined`，按钮就不渲染。
   *
   * 点它 → 打开这张卡的结项对话（`BoardPane` 的 `openCloseoutConversation`：调
   * `taskboard:launch-closeout` 拿会话 id 再切过去），由会话内的结项卡完成四组内容的确认入库。
   * 为什么入口在卡面而不是详情页：用户拍板「详情页只读」，详情页不再承载任何写入动作；
   * 卡面是唯一同时具备「知道自己在哪一列」与「有动作按钮」的地方，与「推进 / 确认」同级。
   */
  onCloseout?: (id: string) => void
}

/**
 * 卡面两个浮动层（卡菜单 / 「更多标签」）**共用**的定位与收起。
 *
 * 实现搬到了 `use-anchored-popover.ts`（Deva-36）：工作项状态菜单也要用同一套，
 * 而 `BoardCardChildren` 与本文件是同层互相引用关系，只有把 hook 提到公共文件才不会成环。
 * 同一屏幕上两种浮层的位置算法或收起时机不一致，用户就会觉得其中一个坏了。
 */
import { useAnchoredPopover } from './use-anchored-popover'

/**
 * 卡面 ⋯ 菜单（只读快照上的两个低频动作：移到回收站 / 移到已取消）。
 * portal + fixed 定位，避免被列容器 overflow 裁掉；点外部 / Esc 关闭。
 * 已在「已取消」列时不再出现「移到已取消」（已经在那一列，重复加没有意义）。
 */
function CardMenu({
  anchor,
  isCancel,
  /** 这张卡属于某个归类（`parentId` 非空）→ 才出现「移出归类」。 */
  inCategory,
  onDetach,
  onTrash,
  onMoveToCancel,
  /** 结项入口：只有末列的卡有（调用方不给就不渲染这一项）。 */
  onCloseout,
  onClose
}: {
  anchor: HTMLElement
  isCancel: boolean
  inCategory: boolean
  onDetach: () => void
  onTrash: () => void
  onMoveToCancel: () => void
  onCloseout?: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  /* 打开就把焦点放进第一项：菜单是 portal 到 body 末尾的，只靠 Tab 要绕整页才能到，
     等于「键盘进不去」。Esc 已由浮层 hook 收起；这里补上「关掉后焦点回原按钮」。 */
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    return () => anchor.focus()
  }, [anchor, ref])
  /* 上下键在菜单项之间移动（菜单的标准键盘行为，Enter/Space 由按钮自己处理）。 */
  function onMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>): void {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    if (items.length === 0) return
    e.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = e.key === 'ArrowDown' ? (at + 1 + items.length) % items.length : (at - 1 + items.length) % items.length
    items[next].focus()
  }
  return createPortal(
    <div
      ref={ref}
      className="select-menu bd__cardmenu"
      role="menu"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      /* 卡面本身 draggable；菜单是自己的浮层，禁掉拖拽起点，菜单里拖动不会拖着卡。 */
      onPointerDown={(e) => e.stopPropagation()}
      /* portal 的 React 事件仍沿组件树冒泡回卡面 `<article onClick>`；不拦住的话点「结项」
         「移出归类」等菜单项会顺带打开这张卡的详情。整层拦住，菜单项自己的动作照常执行。 */
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onMenuKeyDown}
    >
      {/* 只在工作项上出现：独立需求没有「归属」可移，摆一个永远灰着的项是噪音。 */}
      {inCategory && (
        <button
          type="button"
          role="menuitem"
          className="bd__cardmenu__item"
          onClick={() => {
            onDetach()
            onClose()
          }}
        >
          {/* 移出归类用 `FolderOutput`（从文件夹里拿出），与卡面「↳ 属于 #N」的 `CornerDownRight`
              （归属指向）区分；详情页那颗「移出」也用同一个 `FolderOutput`，动作跨页同图标。 */}
          <FolderOutput size={13} aria-hidden />
          {t('cf.board.detachFromCategory')}
        </button>
      )}
      {/* 结项：末列卡才有的流程终点。放进菜单后它是**键盘可达的 menuitem**（Tab + Enter），
          不再依赖卡底那颗常驻按钮；它也不做破坏性动作的直接执行入口——点了进的是二次确认屏。 */}
      {onCloseout && (
        <button
          type="button"
          role="menuitem"
          className="bd__cardmenu__item"
          onClick={() => {
            onCloseout()
            onClose()
          }}
        >
          <CheckCheck size={13} aria-hidden />
          {t('cf.board.closeoutEntry')}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="bd__cardmenu__item"
        onClick={() => {
          onTrash()
          onClose()
        }}
      >
        <Trash2 size={13} aria-hidden />
        {t('cf.board.moveToTrash')}
      </button>
      {!isCancel && (
        <button
          type="button"
          role="menuitem"
          className="bd__cardmenu__item"
          onClick={() => {
            onMoveToCancel()
            onClose()
          }}
        >
          {/* 「移到已取消」用 `CircleSlash`（划掉），与「已取消」列空态图标同款
              （`COLUMN_EMPTY_ICON.cancel`）。`Ban` 留给功能点的「不做」，两者不是同一件事：
              一个是这张卡不做了，一个是这条功能点不采用。 */}
          <CircleSlash size={13} aria-hidden />
          {t('cf.board.moveToCancel')}
        </button>
      )}
    </div>,
    document.body
  )
}

/**
 * 卡面 `+N` 的只读浮层：列出被折叠掉的标签（`slice(CARD_TAG_LIMIT)`）。
 * 卡面是扫视快照，**浮层里不放输入/新增/删除**——编辑统一在详情页。
 * 悬停打开（只读预览不涉及编辑，鼠标移开即收可接受）；同时也支持点击/聚焦打开（键盘可达）。
 * portal + fixed，最右一列的卡也不会被列容器 overflow 裁掉、不溢出屏幕。
 */
function CardTagMore({
  hiddenTags,
  anchor,
  onClose,
  onPopEnter,
  onPopLeave
}: {
  hiddenTags: string[]
  anchor: HTMLElement
  onClose: () => void
  onPopEnter: () => void
  onPopLeave: () => void
}): React.JSX.Element {
  const { ref, pos } = useAnchoredPopover(anchor, onClose, false)
  return createPortal(
    <div
      ref={ref}
      className="select-menu bd__tagpop bd__tagpop--card"
      role="tooltip"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      onMouseEnter={onPopEnter}
      onMouseLeave={onPopLeave}
    >
      <div className="bd__tagpoplist">
        {hiddenTags.map((tag) => (
          <span key={tag} className="cf-badge bd__tag">
            <span className="bd__tagtext">{tag}</span>
          </span>
        ))}
      </div>
    </div>,
    document.body
  )
}

export function BoardColumnView({
  column,
  cards,
  onOpen,
  onOpenComments,
  onDraftDragAttempt,
  onDropCard,
  onConfirm,
  onConfirmColumn,
  onAdvance,
  onReopen,
  onCloseout,
  onTrash,
  onMoveToCancel,
  onDetach,
  parentsOf,
  step,
  active,
  showKind
}: CardActions & {
  column: RendererColumn
  cards: BoardCard[]
  /** 拖放落在列体上，只有列容器收这个回调。 */
  onDropCard: (id: string) => void
  /**
   * 工作项 id → 它所属的归类。工作项卡面的「↳ 属于 #7 …」读它。
   *
   * 由 `BoardPane` 一次算好传下来：卡面只拿得到自己那一张卡，
   * 要显示归属就必须有人先知道「这张卡的 parentId 指的那张卡长什么样」。
   */
  parentsOf: Map<string, BoardCard>
  /** 阶段序号（01–04）：列头与窄窗阶段选择条共用同一序号，缺省按列序推算。 */
  step?: number
  /** 窄窗当前选中的阶段轨道（宽窗不参与显示，只在容器宽度不足时生效）。 */
  active?: boolean
  /** 「全部」视图下在卡面标出这张卡属于需求还是 Bug（单板视图不重复显示）。 */
  showKind?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const [over, setOver] = useState(false)
  /* 空列**不改宽度**（等宽由 `--bd-col-w` 决定，任何空态都不许动它），
     只在列体里换成淡色列图标 +「暂无卡片」。
     曾经的「单列空收成 44px 窄条 + 竖排列名」已彻底删除。 */
  const empty = cards.length === 0
  /* 列图标：**列头与空态共用同一份映射**（`COLUMN_EMPTY_ICON`，选型按列在做的事，不按列名猜字面）。
     以前它只在空列里出现，四列列头全是纯文字，扫一眼分不出哪列在做哪一步。 */
  const ColumnIcon = COLUMN_EMPTY_ICON[column]
  /* 列名与滚动层（卡列表）各一个 id：列名当滚动层的可访问名，滚动层 id 给滑块 `aria-controls`。
     一列只渲染一次，用列名拼 id 足够唯一，不必 `useId`。 */
  const labelId = `bd__colname_${column}`
  const scrollerId = `bd__colbody_${column}`
  const stageNo = String(step ?? RENDERER_COLUMN_ORDER.indexOf(column) + 1).padStart(2, '0')

  return (
    <section
      className={`bd__col${empty ? ' is-empty' : ''}${over ? ' is-over' : ''}${active ? ' is-stage-active' : ''}`}
      onDragOver={(e) => {
        /* preventDefault 才允许 drop；不写这行浏览器会拒绝投放。
           **stopPropagation 必须有**：归类视图（`BoardCategoryView`）整屏是一个大落点，
           冒泡上去会再处理一次，「拖进某列」被后一遍的「只改归属」覆盖掉（实测换列后归属被抹）。 */
        e.preventDefault()
        e.stopPropagation()
        if (!over) setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        /* 同上：一次拖放只由最内层处理，外层归类容器不再接一遍。 */
        e.stopPropagation()
        setOver(false)
        const id = e.dataTransfer.getData('text/board-card')
        if (id) onDropCard(id)
      }}
    >
      <div className="bd__colhd">
        {/* 阶段序号牌：轨道上的「站点」——四阶段先给编号，再给图标与列名。 */}
        <span className="bd__colstep" aria-hidden="true">{stageNo}</span>
        <ColumnIcon className="bd__colicon" size={14} strokeWidth={1.8} aria-hidden />
        <span className="bd__colname" id={labelId}>
          {t(COLUMN_LABEL_KEY[column])}
        </span>
        {/* 空列不画 `0`：空列里「0」和「暂无卡片」是同一件事说两遍。 */}
        {!empty && <span className="cf-badge bd__coln">{cards.length}</span>}
      </div>
      <BoardColumnScroll scrollerId={scrollerId} labelId={labelId}>
        {empty ? (
          /* 所有空列走同一种空态：淡色列图标（按列含义区分）+ 一行「暂无卡片」，列内容区垂直居中。
             没有「窄条版」了——空 1 列和空 3 列画法完全一样。 */
          <div className="bd__empty bd__empty--tall">
            <ColumnIcon size={22} strokeWidth={1.6} aria-hidden />
            <span>{t('cf.board.emptyCol')}</span>
          </div>
        ) : (
          cards.map((c) => (
            <BoardCardView
              key={c.id}
              card={c}
              onOpen={onOpen}
              onConfirm={onConfirm}
              onConfirmColumn={onConfirmColumn}
              onAdvance={onAdvance}
              onReopen={onReopen}
              onCloseout={onCloseout}
              onTrash={onTrash}
              onMoveToCancel={onMoveToCancel}
              onDetach={onDetach}
              onOpenComments={onOpenComments}
              onDraftDragAttempt={onDraftDragAttempt}
              /* 归属行只在工作项上出现（`parentsOf` 只收 parentId 非空的卡）。 */
              parentCard={parentsOf.get(c.id)}
              showKind={showKind}
            />
          ))
        )}
      </BoardColumnScroll>
    </section>
  )
}

/* ============================ 一张卡 ============================ */

export function BoardCardView({
  card,
  onOpen,
  onOpenComments,
  onDraftDragAttempt,
  onConfirm,
  onConfirmColumn,
  onAdvance,
  onReopen,
  onCloseout,
  onTrash,
  onMoveToCancel,
  onDetach,
  parentCard,
  showKind
}: CardActions & {
  card: BoardCard
  /**
   * 这张卡所属的归类。**只有工作项有**，叶子需求与归类本身都是 `undefined`。
   *
   * 为什么由上层算好传进来、而不是这里查：卡面拿不到「本项目全部卡」，
   * 自己查就得把整张卡列表穿三层传下来。判定在 `BoardColumnView` 里做，
   * 本组件只管显示。归类找不到时上层传 `undefined`，归属行整行不渲染
   * （不写「属于 #undefined」）。
   */
  parentCard?: BoardCard
  /** 「全部」视图下在卡面标出需求 / Bug；单板视图不传，保持原样。 */
  showKind?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  /* 卡面 ⋯ 菜单与 +N 只读浮层的开关。两者都 portal 化，用 anchorRef 取触发点坐标。 */
  const [menuOpen, setMenuOpen] = useState(false)
  const [tagPeek, setTagPeek] = useState(false)
  /* 草稿卡被按住想拖时：短暂加 `is-shake` 类做一下轻抖，`animationend` 清掉（不常驻）。 */
  const [shake, setShake] = useState(false)
  const menuBtnRef = useRef<HTMLButtonElement | null>(null)
  const moreRef = useRef<HTMLButtonElement | null>(null)
  /* 从 ⋯ 按钮按下时不拖动整张卡：pointerdown 置位，article 的 dragstart 看到它就取消。 */
  const noDragRef = useRef(false)
  /* 最近一次拖拽结束的时刻：整卡 onClick 里据此跳过「拖完个别浏览器补的那一下 click」，防误开详情。 */
  const dragEndAtRef = useRef(0)
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearPeek = (): void => {
    if (peekTimer.current) {
      clearTimeout(peekTimer.current)
      peekTimer.current = null
    }
  }
  /** 悬停关闭的宽限（ms）：让指针从 `+N` 移到浮层上时不被判成「离开」而误关。 */
  const schedulePeekClose = (): void => {
    clearPeek()
    peekTimer.current = setTimeout(() => setTagPeek(false), 160)
  }
  useEffect(() => clearPeek, [])
  const next = nextColumnOf(card.column)
  /* 停滞天数：按 `enteredColumnAt` 算，不按 `updatedAt`（理由见 `daysInColumn`）。
     7 天是「够久，值得看一眼」的默认阈值——与筛选栏第一档同一个数，卡面记号与筛选口径必须一致，
     否则会出现「筛出来 3 张，卡面上只有 1 张有记号」。 */
  const staleDays = daysInColumn(card, Date.now())
  const shownStale = staleDays >= STALE_THRESHOLDS[0] ? staleDays : 0
  /* 最近活动：与停滞**分开算**（方案 D9）。`updatedAt` 任何写入都刷新，
     所以它答「有人在管吗」；停滞后答「需求在往前走吗」。两者取的是不同字段，别合并。 */
  const activityDays = Math.floor((Date.now() - card.updatedAt) / 86400000)
  /* 缺留痕徽标：判定与详情页共用主进程 `recordGaps`（经 `gapsOf`），这里只决定「要不要显示」。
     归类不显示（它的账在工作项上，报出来全是假缺口）；哪类缺口值得挂、哪两列才挂，都在 `showsBadgeFor` 里说。 */
  const gapBadge = gapsOf(card, [], Date.now()).some((g) => showsBadgeFor(card, g.kind))
  /* 卡面上的出路：**每张卡都得有一条**（用户问的是「这些卡怎么往下走」）。
     - 草稿：确认成立（原地转正，**列不动**）。**删除已移出卡面**（降到详情页，见 `BoardCardDetail`）。
     - 已取消：重新打开（回待澄清）——它没有下一列，是旁路终点，得给一条回去的路。
     - 拖过的卡：确认这次改列（留在本列）——它已经成立，再前进一格是错的。
     - 普通卡：推进到下一列；末列没有下一列，所以只剩「进详情结项」这条（不在这里画按钮）。
     互斥，用链式而不是并列渲染，避免同一张卡出现两个会改列的动作。已取消优先于普通推进判断，
     因为 `nextColumnOf('cancel')` 本就是 null，不加这一支它会落到「既无推进也无出口」的死胡同。 */
  const isCancel = isCancelColumn(card.column as RendererColumn)
  const action: 'draft' | 'cancel' | 'dragged' | 'advance' | null = card.draft
    ? 'draft'
    : isCancel
      ? 'cancel'
      : card.dragged
        ? 'dragged'
        : next
          ? 'advance'
          : null
  /* 功能点进度：`(done + dropped) / total`（算法同 `BoardCardFeatures.tsx` 的 `progressOf`）。
     卡面放一条细进度条 + 等宽读数；没有功能点的卡不显示这一项。 */
  const features = card.features ?? []
  const featureTotal = features.length
  const featureSettled = features.filter((f) => f.status === 'done' || f.status === 'dropped').length
  const featurePct = featureTotal ? Math.round((featureSettled / featureTotal) * 100) : 0
  return (
    <article
      className={`bd__card${card.draft ? ' is-draft' : ''}${shake ? ' is-shake' : ''}`}
      data-board-card={card.id}
      tabIndex={-1}
      /* 拖拽走 HTML5 原生 draggable，不引依赖。类型名带面板前缀，避免和别的拖拽源串。
         **草稿卡（draft）禁止拖拽**：它还没「确认成立」，不该被拖进别的工作流列，
         必须先点「确认成立」变成正式卡再按流程推进。`draggable={!card.draft}` 且
         `onDragStart` 里再判一次（双保险：个别路径仍可能触发 dragstart）。 */
      draggable={!card.draft}
      /* 草稿卡 pointerdown：按住想拖它时轻抖 + 弹 toast「要先确认成立才能拖」（别让人以为拖拽坏了）。
         **必须排除卡内的可点元素**：卡面按钮（「确认成立」/「推进」…）外层只对 `click` 做了
         stopPropagation，pointerdown 仍会冒泡到这里——不排除的话，点一次「确认成立」会同时
         弹「要先确认成立才能拖」（橙）和「已确认」（绿）两条互斥提示。
         **不 preventDefault**：否则连整卡点击进详情都一起挡掉。只加视觉与提示。 */
      onPointerDown={(e) => {
        if (!card.draft) return
        const onControl =
          e.target instanceof Element &&
          e.target.closest('button, a, input, select, textarea, [role="menu"], [role="menuitem"], [role="button"]')
        if (onControl) return
        setShake(true)
        onDraftDragAttempt(card.id)
      }}
      onAnimationEnd={(e) => {
        /* 只认卡片自己的抖动动画（避免子元素动画冒泡把状态提前清掉）。 */
        if (e.animationName === 'bd-card-shake') setShake(false)
      }}
      /* 整卡点击 = 打开详情（Trello/Jira 惯例：整卡可拖也可点；按下不动=click、移动超阈值=dragstart，原生区分）。
         子控件（⋯ 菜单 / 评论数 / 操作按钮）各自 stopPropagation，不会冒泡到这里。
         用**时间戳**判「刚拖完」，不用布尔标记：原生拖拽结束后多数浏览器根本不补 click，
         若用布尔标记，它会一直挂着、把拖完之后第一次真实点击吞掉（实测踩到）。 */
      onClick={() => {
        if (Date.now() - dragEndAtRef.current < 200) return
        onOpen(card.id)
      }}
      onDragStart={(e) => {
        if (card.draft || noDragRef.current) {
          e.preventDefault()
          return
        }
        e.dataTransfer.setData('text/board-card', card.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      /* 一次拖拽/按下结束后复位「禁止拖」标记，后续正常拖卡不受影响；并记下拖拽结束时刻供点击抑制。 */
      onDragEnd={() => {
        noDragRef.current = false
        dragEndAtRef.current = Date.now()
      }}
      onPointerUp={() => {
        noDragRef.current = false
      }}
    >
      <div className="bd__cardhd">
        <span className="bd__seq">#{card.seq}</span>
        {/* 归属（Deva-36）：**工作项才有**，压在序号右侧的弱链接 `↳#7`。
            原来它是标题上方**独占一带**的一行（11px + 图标 + 整句「属于 #7 某某」），
            每张工作项凭空多 16px 高，而且它重复了标题里已有的信息；
            压进卡头后「这是谁拆出来的」仍在，卡高只随标题行数变。
            整句仍在 title / 详情里；点它跳归类，`stopPropagation` 免得连带打开本卡。 */}
        {parentCard && (
          <button
            type="button"
            className="bd__hier"
            title={fill(t('cf.board.kidBelongsTo'), { card: `#${parentCard.seq} ${parentCard.title}` })}
            onClick={(e) => {
              e.stopPropagation()
              onOpen(parentCard.id)
            }}
          >
            <CornerDownRight size={11} aria-hidden />#{parentCard.seq}
          </button>
        )}
        {/* 优先级放头部、紧跟序号：这是 222px 宽里最值钱的位置，用户扫一眼就知道先做哪张。 */}
        {card.priority && (
          <span className={`cf-badge bd__pri bd__pri--${card.priority.toLowerCase()}`}>
            {card.priority}
          </span>
        )}
        {/* 状态徽标（草稿 / 手工改列 / 缺留痕）移到下方「状态 / 进度区」，卡头只留身份：
            序号、归属链接、优先级与 ⋯。 */}
        {/* 缺留痕：**只在实现中 / 已结项两列、且只挂硬事实缺口**（`showsBadgeFor` 判，见那里的注释）。
            全列显示会迅速刷屏、用户学会忽略，正是要防的「自动痕迹变噪音」。
            不加新颜色（design-system 单一强调色），普通 `.cf-badge` 即可。 */}
        {/* 右上角 ⋯：移到回收站 / 移到已取消。**stopPropagation 且 disabled 拖拽**：
            卡是 draggable，按住 ⋯ 不能触发拖拽（否则一按就开始拖卡、菜单点不出来）。
            卡面其他区域照常拖。 */}
        <button
          ref={menuBtnRef}
          type="button"
          className={`bd__cardmenubtn${menuOpen ? ' is-open' : ''}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={t('cf.board.cardMenu')}
          draggable={false}
          onPointerDown={(e) => {
            noDragRef.current = true
            e.stopPropagation()
          }}
          onDragStart={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            setMenuOpen((v) => !v)
          }}
        >
          <MoreHorizontal size={14} aria-hidden />
        </button>
      </div>
      <button
        type="button"
        className="bd__cardtitle"
        onClick={(e) => {
          /* 标题按钮自己打开详情并 stopPropagation：避免和整卡 onClick 叠加触发两次。
             保留 button 是为了键盘可达（Tab 到标题、回车打开）。 */
          e.stopPropagation()
          onOpen(card.id)
        }}
        title={card.title}
      >
        {card.title}
      </button>
      {/* 固定「状态 / 进度」区：高度恒定（22px），不随标签或徽标增减撑高卡片。
          左 = 状态徽标 + 标签（一行截断），右 = 功能点进度条 + 读数（有功能点才出现）。
          没有内容时这一格仍占位，四列卡片的标题与底行才落在同一条横轨上。 */}
      <div className="bd__cardmid">
        <div className="bd__cardmidflow">
          {showKind && (
            <span className="cf-badge bd__kindbadge">
              {t(card.kind === 'bug' ? 'cf.board.subBug' : 'cf.board.subReq')}
            </span>
          )}
          {card.draft && (
            <span className="cf-badge is-accent bd__draftbadge">{t('cf.board.draftTag')}</span>
          )}
          {card.dragged && (
            /* 长徽标窄列会截断；挂 title 全文，悬浮能看到完整文案。 */
            <span className="cf-badge is-accent bd__draggedbadge" title={t('cf.board.draggedTag')}>
              {t('cf.board.draggedTag')}
            </span>
          )}
          {gapBadge && (
            <span className="cf-badge bd__gapbadge" title={t('cf.board.gapBadgeTitle')}>
              {t('cf.board.gapBadge')}
            </span>
          )}
          {card.tags && card.tags.length > 0 && (
            <div className="bd__tags">
          {card.tags.slice(0, CARD_TAG_LIMIT).map((tag) => (
            <span key={tag} className="cf-badge bd__tag" title={tag}>
              {tag}
            </span>
          ))}
          {card.tags.length > CARD_TAG_LIMIT && (
            /* 卡面 +N：**只读浮层**（不再是浏览器原生 title）。悬停看一眼被折叠的标签；
               点击/聚焦也能开（键盘可达）。只读预览不涉及编辑，鼠标移开即收可接受（加 120ms 缓冲
               好让指针移到浮层上看清）。浮层里不放输入/新增/删除——编辑统一在详情页。 */
            <button
              ref={moreRef}
              type="button"
              className="bd__meta bd__tagmore"
              aria-haspopup="dialog"
              aria-expanded={tagPeek}
              title={t('cf.board.tagMore')}
              onMouseEnter={() => {
                clearPeek()
                setTagPeek(true)
              }}
              onMouseLeave={schedulePeekClose}
              onFocus={() => setTagPeek(true)}
              onBlur={() => setTagPeek(false)}
              onClick={(e) => {
                /* +N 浮层是卡内独立控件，别冒泡成「打开详情」。 */
                e.stopPropagation()
                setTagPeek((v) => !v)
              }}
            >
              +{card.tags.length - CARD_TAG_LIMIT}
            </button>
          )}
            </div>
          )}
        </div>
        {featureTotal > 0 && (
          <span
            className="bd__cardprog"
            title={`${t('cf.board.featurePointsTab')} ${fill(t('cf.board.featureProgress'), { done: String(featureSettled), total: String(featureTotal) })}`}
          >
            <ListChecks size={12} aria-hidden />
            <span className="bd__cardprogbar" aria-hidden="true">
              <span className="bd__cardprogfill" style={{ width: `${featurePct}%` }} />
            </span>
            {featureSettled}/{featureTotal}
          </span>
        )}
      </div>
      <div className="bd__cardft">
        <span className="bd__cardftmeta">
        {/* 产物计数已随产物一起删掉：卡的产出物现在就是提交（在详情页里看）。
            评论数**单独可点**：点它 → 打开详情并直达「评论」页签（区别于整卡点击落默认页签）。
            `stopPropagation` 防止冒泡到整卡 onClick 再开一次（重复/冲突）。0 条也可点，进评论页签空态。 */}
        <button
          type="button"
          className="bd__meta bd__commentslink"
          title={fill(t('cf.board.commentsOpen'), { n: String(card.comments.length) })}
          onClick={(e) => {
            e.stopPropagation()
            onOpenComments(card.id)
          }}
        >
          <MessageSquare size={12} />
          {card.comments.length}
        </button>
        {/* 底行**只有一个异常位**：停滞与最近活动都是「多久没动」，两个一起写时
            窄列里必然折成第二行、卡高从 137 跳到 183（实测）。
            取更重要的那个：**停滞 > 最近活动** —— 停滞由换列驱动，直接回答「需求卡住了吗」；
            最近活动只在「有人碰过但没换列」时才补位。没上卡的那个仍在悬停提示里。 */}
        {shownStale > 0 ? (
          <span
            className="bd__meta bd__stale"
            title={
              activityDays >= 1
                ? `${fill(t('cf.board.staleTitle'), { n: String(shownStale) })} · ${fill(t('cf.board.activityTitle'), { at: activityLabel(card.updatedAt, t) })}`
                : fill(t('cf.board.staleTitle'), { n: String(shownStale) })
            }
          >
            <Clock size={12} />
            {fill(t('cf.board.staleDays'), { n: String(shownStale) })}
          </span>
        ) : activityDays >= 1 ? (
          <span
            className="bd__meta bd__activity"
            title={fill(t('cf.board.activityTitle'), { at: activityLabel(card.updatedAt, t) })}
          >
            {fill(t('cf.board.activityDays'), { n: String(activityDays) })}
          </span>
        ) : null}
        {/* owner 不再显示：用户删掉了「我负责的」，卡面上留一个没人看得懂的人名没有意义。 */}
        </span>
        {action === 'draft' && (
          <span className="bd__cardact" onClick={(e) => e.stopPropagation()}>
            <button className="btn btn--sm btn--ghost bd__cardactbtn" type="button" onClick={() => onConfirm(card.id)}>
              <span className="bd__cardactlabel">{t('cf.board.confirmDraft')}</span>
            </button>
          </span>
        )}
        {action === 'cancel' && (
          /* 已取消是旁路终点：没有下一列，给一条回到待澄清的路。不是「推进」，措辞叫「重新打开」——
             它当初是被判不做的，重新走一遍流程是从头确认，不是接着往下推。 */
          <span className="bd__cardact" onClick={(e) => e.stopPropagation()}>
            <button className="btn btn--sm btn--ghost bd__cardactbtn" type="button" onClick={() => onReopen(card.id)}>
              <RotateCcw size={12} aria-hidden />
              <span className="bd__cardactlabel">{t('cf.board.reopen')}</span>
            </button>
          </span>
        )}
        {action === 'dragged' && (
          <span className="bd__cardact" onClick={(e) => e.stopPropagation()}>
            <button className="btn btn--sm btn--ghost bd__cardactbtn" type="button" onClick={() => onConfirmColumn(card.id)}>
              <span className="bd__cardactlabel">{t('cf.board.confirmColumn')}</span>
            </button>
          </span>
        )}
        {/* 普通卡的流转入口常驻底行右侧（不再悬停浮出）：位置固定、卡高不跳；
            窄卡里底行左侧元信息先让位，按钮文字写清「会去哪一列」，用户不用猜。 */}
        {action === 'advance' && next && (
          <span className="bd__cardact" onClick={(e) => e.stopPropagation()}>
            <button className="btn btn--sm btn--ghost bd__cardactbtn" type="button" onClick={() => onAdvance(card.id)}>
              <span className="bd__cardactlabel">{fill(t('cf.board.advance'), { col: t(COLUMN_LABEL_KEY[next]) })}</span>
            </button>
          </span>
        )}
      </div>
      {/*
       * **结项（实现中列）**。位置在卡底动作区的最下面一行 —— 它是这条流程的终点，
       * 放在「推进」之后读下来是顺的。
       *
       * **不用 `btn--primary`**：用户前面定过「一个操作区只有一个 primary」。
       * 这里用普通 `.btn`（默认样式），与同区的 ghost 按钮区分开但不抢强调 ——
       * 结项走的是二次确认屏（4 项必填表单），真正的提交按钮在那屏上。
       *
       * 只在 `onCloseout` 有值时渲染，而上层只对末列传它 —— 所以「只在实现中出现」
       * 是调用方的约束，不是在卡里判列名（判列名会让列序变更时这里悄悄错）。
       */}
      {/* 结项**不再常驻卡底**：末列 9 张卡各挂一颗描边按钮，整列看起来像一排表单提交。
          它进 ⋯ 菜单（键盘可达的 `menuitem`），列级判据仍在调用方 —— 只有末列传 `onCloseout`。 */}
      {menuOpen && menuBtnRef.current && (
        <CardMenu
          anchor={menuBtnRef.current}
          isCancel={isCancel}
          inCategory={!!card.parentId}
          onDetach={() => onDetach(card.id)}
          onTrash={() => onTrash(card.id)}
          onMoveToCancel={() => onMoveToCancel(card.id)}
          onCloseout={onCloseout ? () => onCloseout(card.id) : undefined}
          onClose={() => setMenuOpen(false)}
        />
      )}
      {tagPeek && moreRef.current && (
        <CardTagMore
          hiddenTags={(card.tags ?? []).slice(CARD_TAG_LIMIT)}
          anchor={moreRef.current}
          onClose={() => setTagPeek(false)}
          onPopEnter={clearPeek}
          onPopLeave={schedulePeekClose}
        />
      )}
    </article>
  )
}

/* ============================ 归类视图（标题条 + 四列） ============================ */

/**
 * 归类详情页里点「看板视图」之后显示的那一屏：通栏标题条 + 四列（只含这张归类名下的需求）。
 * （第十五批之前它是左栏点归类后的直接落点；现在左栏进的是归类详情，它是详情里的一个视图。）
 *
 * ## 为什么是四列，不是「一张大卡 + 一列」
 *
 * 第一版把名下的卡塞进一条 240px 宽的竖列，右边 2/3 全空——用户原话「归类后就没了列概念了？
 * 空白一片」。归类是**过滤条件**，不是另一种版面：它名下的需求仍该按四列排，
 * 用户不该为了看一张归类去学第二套布局。所以这里**直接复用 `.bd__cols` + `BoardColumnView`**，
 * 只把数据源换成 `kids`。
 *
 * ## 为什么头是一条标题条，不是一张卡
 *
 * 第二版把归类本身画成一张真卡（240px）放在左上角，右边一大片空白、四列还被挤到下方——
 * 用户原话「这里有点奇怪，优化视觉设计」，并拍板「改成整行标题条」。
 * 现在它只是一行：`#N` + 标题（过长单行省略、`title` 兜全文）+ `N/M` 进度，底边一条分隔线。
 * 它不是卡：无圆角、无阴影、无边框围合，不可拖、无动作按钮（进度由工作项决定）。
 */
export function BoardCategoryView({
  category,
  kids,
  progress,
  parentsOf,
  onOpen,
  onOpenComments,
  onDropCard,
  onOpenDetail,
  ...actions
}: CardActions & {
  category: BoardCard
  /** 这张归类名下、进得了列的需求（已按筛选与 `childOrder` 排好）。 */
  kids: BoardCard[]
  /** 归类标题条的进度：**未筛选**的整体进度（搜索时 `1/2` 不许变成 `1/1`）。 */
  progress: { delivered: number; dropped: number; total: number }
  parentsOf: Map<string, BoardCard>
  /** 拖到某一列上：把那张卡改成属于本归类并把列设成落点列。`null` = 落在空白处，只改归属。 */
  onDropCard: (id: string, column: RendererColumn | null) => void
  /**
   * 点标题条 → 回**这张归类自己的详情页**（第十五批）。
   *
   * 以前是回全部列。改了以后标题条与面包屑是同一个落点：这一屏是详情页里的「看板视图」，
   * 两个返回口都该回到它的父级，留一个回列表的就成了半个单向路。
   */
  onOpenDetail?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /* 按列分桶。**与四列视图同一个容器类 `.bd__cols`**：列宽、列距、横向滚动、
     空列等宽全部由那套 CSS 决定，这里不许另写一套（用户原话「归类后就没了列概念，
     空白一片」——上一版把 4 张卡塞进一条 240px 竖列，右边 2/3 全空）。 */
  const byColumn = useMemo(() => {
    const map = {} as Record<RendererColumn, BoardCard[]>
    for (const col of RENDERER_COLUMN_ORDER) map[col] = []
    for (const k of kids) map[k.column as RendererColumn]?.push(k)
    return map
  }, [kids])
  const empty = kids.length === 0
  /* 一整屏都是落点：拖到任意位置都算「放进这个归类」。
     落到**列体**上时还要顺带把列改过去（否则卡归了这个归类、却还留在别的列里，
     用户拖过去看不到它，会以为没成功）。落到列以外的地方按「只改归属」处理。
     **代价**：内层列自己也处理 drop，所以 `BoardColumnView` 里必须 `stopPropagation`，
     否则一次拖放会被处理两遍（先设列、再被这里按「只改归属」覆盖）。 */
  return (
    <div
      className="bd__catview"
      onDragOver={(e) => {
        /* preventDefault 才允许 drop；不写这行浏览器会拒绝投放。 */
        e.preventDefault()
      }}
      onDrop={(e) => {
        e.preventDefault()
        const id = e.dataTransfer.getData('text/board-card')
        /* 拖的是归类自己 → 什么都不做（不能把自己挂到自己名下）。 */
        if (id && id !== category.id) onDropCard(id, null)
      }}
    >
{/* 归类头（第二十二批：抽成 `BoardCategoryHeader`，主区与这里共用一份）。 */}
          <BoardCategoryHeader category={category} progress={progress} onOpenDetail={onOpenDetail} />

      {/* 四列：**复用 `BoardColumnView`**，只换数据源（这张归类名下的需求）。
          列头、计数、空态、滚动条、拖放高亮全走同一份实现，不另造。 */}
      <div className="bd__cols bd__catcols">
        {RENDERER_COLUMN_ORDER.map((col) => (
          <BoardColumnView
            key={col}
            column={col}
            cards={byColumn[col]}
            parentsOf={parentsOf}
            onOpen={onOpen}
            onOpenComments={onOpenComments}
            onDraftDragAttempt={actions.onDraftDragAttempt}
            onDropCard={(id) => onDropCard(id, col)}
            onConfirm={actions.onConfirm}
            onConfirmColumn={actions.onConfirmColumn}
            onAdvance={actions.onAdvance}
            onReopen={actions.onReopen}
            onTrash={actions.onTrash}
            onMoveToCancel={actions.onMoveToCancel}
            onDetach={actions.onDetach}
            /* 结项只给末列，与四列视图同一判据。**必须在这里判**：`actions.onCloseout`
             由 `BoardPane` 统一传入（它不区分列），四列视图是逐列判过再传的；
             归类视图若原样传下去，待澄清列里的卡也会长出「结项」按钮（实测踩过）。 */
            onCloseout={isLastColumn(col) ? actions.onCloseout : undefined}
          />
        ))}
      </div>
      {empty && <div className="bd__catfilterempty">{t('cf.board.categoryEmpty')}</div>}
    </div>
  )
}

/* ============================ 新建卡 ============================ */

/**
 * 建卡要带的字段。标题必填，其余给好默认值即可提交。
 *
 * `cardType` 是**归类 / 工作项**的分野（Deva-36 第十四批，字段定义见
 * `shared/board-protocol.ts` 的 `cardType`）：创建时定死，之后不转。
 * 注意它和 `kind` 是两件事：`kind` 是「这块卡属于需求板还是 Bug 板」。
 */
interface NewCardInput {
  title: string
  kind: BoardKind
  cardType: 'category' | 'item'
  draft: boolean
  owner: string
}

export function NewCardDialog({
  kind,
  fixedType,
  onClose,
  onCreate
}: {
  kind: BoardKind
  /**
   * 非空 = 这次只能建这一种，**不显示类型选择**。
   *
   * 目前只有一个调用方用到：归类详情页的「+ 添加工作项」——归类下加的一定是工作项，
   * 给了「归类」选项就会造出三层（协议只准一层，写入侧会拒）。
   */
  fixedType?: 'category' | 'item'
  onClose: () => void
  onCreate: (input: NewCardInput) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [title, setTitle] = useState('')
  const [formKind, setFormKind] = useState<BoardKind>(kind)
  /* 默认建**工作项**：绝大多数新建都是工作项，归类是少数情况。 */
  const [formType, setFormType] = useState<'category' | 'item'>(fixedType ?? 'item')
  /* 新卡默认建成草稿：卡还没确认过，直接算「澄清完成」会把不准的东西推进流程。 */
  const [draft, setDraft] = useState(true)
  const [owner, setOwner] = useState('')
  const ok = title.trim().length > 0
  /* 建归类时只留标题：归类不进列（草稿对它没有意义）、没有负责人、也没有板归属。 */
  const isCategoryForm = formType === 'category'
  const { compositionHandlers, blocksSubmit } = useImeComposing()
  /* 按钮与标题回车共用同一个提交入口：字段口径只维护这一份。 */
  const submit = (): void => {
    if (!ok) return
    void onCreate({
      title: title.trim(),
      /* 建归类时板归属沿用当前板的 `kind`：归类不按板筛，这个值不影响显示，
         但协议里 `kind` 是必有字段，得给一个。 */
      kind: isCategoryForm ? kind : formKind,
      cardType: formType,
      /* 归类不进列、不需要「确认成真卡」，所以恒非草稿；负责人也一并留空。 */
      draft: isCategoryForm ? false : draft,
      owner: isCategoryForm ? '' : owner.trim()
    })
  }

  return (
    /* 复用产品 `Modal` 基座（居中 / 内部滚动 / 标题栏拖动 / Esc / 焦点圈）。
       里面沿用 `.cf-editor` / `.cf-field` 的竖排表单结构；`.bd-newcard` 只补看板自己的视觉。 */
    <Modal open onClose={onClose} width={560} labelledBy="bd-newcard-title" className="bd-newcard">
      <div className="cf-modal__head" data-modal-drag>
        <span className="cf-modal__title" id="bd-newcard-title">{t('cf.board.newCard')}</span>
        <button className="cf-modal__close" title={t('common.close')} type="button" onClick={onClose} aria-label={t('common.close')}>
          ✕
        </button>
      </div>
      <div className="cf-editor bd-newcard__body">
          {/* 类型：归类是**另一种对象**（有工作项、不进列、没有状态），不是卡上的一个开关，
              所以放在最上面先定。`fixedType` 有值时整段不渲染（归类下加工作项）。 */}
          {!fixedType && (
            <div className="cf-field">
              <label className="cf-field__label">{t('cf.board.addCardType')}</label>
              <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.addCardType')}>
                {(['item', 'category'] as const).map((tp) => (
                  <button
                    key={tp}
                    type="button"
                    role="radio"
                    aria-checked={formType === tp}
                    className={`cf-seg__opt${formType === tp ? ' is-on' : ''}`}
                    onClick={() => setFormType(tp)}
                  >
                    {tp === 'item' ? t('cf.board.addCardTypeItem') : t('cf.board.addCardTypeCategory')}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="cf-field">
            <label className="cf-field__label">{t('cf.board.addCardTitle')}</label>
            <input
              className="cf-input"
              value={title}
              placeholder={t('cf.board.addCardTitlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || blocksSubmit(e)) return
                e.preventDefault()
                submit()
              }}
              {...compositionHandlers}
            />
          </div>
          {/* 板归属（需求板 / Bug 板）：归类**不跟着它筛**（左栏归类组始终全显示），
              建归类时这一栏没有意义，直接不给。 */}
          {!isCategoryForm && (
            <div className="cf-field">
              <label className="cf-field__label">{t('cf.board.addCardKind')}</label>
              <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.addCardKind')}>
                {(['req', 'bug'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={formKind === k}
                    className={`cf-seg__opt${formKind === k ? ' is-on' : ''}`}
                    onClick={() => setFormKind(k)}
                  >
                    {k === 'req' ? t('cf.board.subReq') : t('cf.board.subBug')}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!isCategoryForm && (
            <div className="cf-field">
              <label className="cf-field__label">{t('cf.board.addCardOwner')}</label>
              <input
                className="cf-input"
                value={owner}
                placeholder={t('cf.board.ownerPlaceholder')}
                onChange={(e) => setOwner(e.target.value)}
              />
            </div>
          )}
          {/* 草稿是「这张卡还没确认、先放进第 1 列」的概念，归类不进列，所以不给。 */}
          {!isCategoryForm && (
            <div className="cf-field">
              <label className="cf-field__label">{t('cf.board.addCardDraft')}</label>
              <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.addCardDraft')}>
                <button
                  className={`cf-seg__opt${draft ? ' is-on' : ''}`}
                  type="button"
                  role="radio"
                  aria-checked={draft}
                  onClick={() => setDraft(true)}
                >
                  {t('cf.board.draftTag')}
                </button>
                <button
                  className={`cf-seg__opt${draft ? '' : ' is-on'}`}
                  type="button"
                  role="radio"
                  aria-checked={!draft}
                  onClick={() => setDraft(false)}
                >
                  {t('cf.board.confirmDraft')}
                </button>
              </div>
            </div>
          )}
          <div className="cf-editor__actions">
            <button className="btn btn--sm" type="button" onClick={onClose}>
              {t('cf.board.addCardCancel')}
            </button>
            <button
              className="btn btn--sm btn--primary"
              type="button"
              disabled={!ok}
              onClick={submit}
            >
              {t('cf.board.addCardSubmit')}
            </button>
          </div>
      </div>
    </Modal>
  )
}