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
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { BoardKind } from '../../../shared/board-protocol'
import { MessageCircle, Clock, RotateCcw, MoreHorizontal, Trash2, Ban } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { BoardCardChildren } from './BoardCardChildren'
import { BoardColumnScroll } from './BoardColumnScroll'
import {
  COLUMN_LABEL_KEY,
  COLUMN_EMPTY_ICON,
  CARD_TAG_LIMIT,
  STALE_THRESHOLDS,
  activityLabel,
  daysInColumn,
  nextColumnOf,
  isCancelColumn,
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
type CardActions = {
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
 * 浮动层的「向上/向下」定位：锚点下方放不下、上方放得下 → 翻到上方。
 * 横向右缘夹在视口内。返回 fixed 坐标（配合 portal，避免被 `.bd__col` / `.bd__cols` 的 overflow 裁掉）。
 */
function placePopover(
  anchor: DOMRect,
  popW: number,
  popH: number,
  gap = 4
): { top: number; left: number } {
  const below = anchor.bottom + gap
  const above = anchor.top - gap - popH
  const fitsBelow = below + popH <= window.innerHeight - 8
  const top = fitsBelow || above < 8 ? below : above
  let left = anchor.left
  if (left + popW > window.innerWidth - 8) left = window.innerWidth - 8 - popW
  if (left < 8) left = 8
  return { top, left }
}

/**
 * 卡面两个浮动层（卡菜单 / 「更多标签」）**共用**的定位与收起：
 * 用 `useLayoutEffect` 在绘制前按锚点与自身尺寸算 fixed 坐标（首帧不闪位），
 * 点弹层与锚点之外 / Esc 都关闭。
 *
 * `closeOnResize` 只给菜单传 true：窗口一改尺寸菜单就该收（否则它停在旧位置）；
 * 「更多标签」是纯提示、跟着重算位置即可，不关。
 */
function useAnchoredPopover(
  anchor: HTMLElement,
  onClose: () => void,
  closeOnResize: boolean
): { ref: RefObject<HTMLDivElement>; pos: { top: number; left: number } } {
  const [pos, setPos] = useState({ top: 0, left: 0 })
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const a = anchor.getBoundingClientRect()
    const h = ref.current?.offsetHeight ?? 0
    const w = ref.current?.offsetWidth ?? 160
    setPos(placePopover(a, w, h))
  }, [anchor])
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (ref.current && !ref.current.contains(target) && !anchor.contains(target)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    if (closeOnResize) window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      if (closeOnResize) window.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose, closeOnResize])
  return { ref, pos }
}

/**
 * 卡面 ⋯ 菜单（只读快照上的两个低频动作：移到回收站 / 移到已取消）。
 * portal + fixed 定位，避免被列容器 overflow 裁掉；点外部 / Esc 关闭。
 * 已在「已取消」列时不再出现「移到已取消」（已经在那一列，重复加没有意义）。
 */
function CardMenu({
  anchor,
  isCancel,
  onTrash,
  onMoveToCancel,
  onClose
}: {
  anchor: HTMLElement
  isCancel: boolean
  onTrash: () => void
  onMoveToCancel: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  return createPortal(
    <div
      ref={ref}
      className="select-menu bd__cardmenu"
      role="menu"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      /* 卡面本身 draggable；菜单是自己的浮层，禁掉拖拽起点，菜单里拖动不会拖着卡。 */
      onPointerDown={(e) => e.stopPropagation()}
    >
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
          <Ban size={13} aria-hidden />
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
  childrenOf,
  openKids,
  onToggleKids
}: CardActions & {
  column: RendererColumn
  cards: BoardCard[]
  /** 拖放落在列体上，只有列容器收这个回调。 */
  onDropCard: (id: string) => void
  /** 父卡 id → 它的子卡。子卡不进列分组（B1），靠这张索引挂回父卡。 */
  childrenOf: Map<string, BoardCard[]>
  /** 已展开的父卡 id 集合。放在 BoardPane 里，切屏回来能保住。 */
  openKids: Set<string>
  onToggleKids: (parentId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [over, setOver] = useState(false)
  /* 空列**不改宽度**（等宽由 `--bd-col-w` 决定，任何空态都不许动它），
     只在列体里换成淡色列图标 +「暂无卡片」。
     曾经的「单列空收成 44px 窄条 + 竖排列名」已彻底删除。 */
  const empty = cards.length === 0
  const EmptyIcon = COLUMN_EMPTY_ICON[column]
  /* 列名与滚动层（卡列表）各一个 id：列名当滚动层的可访问名，滚动层 id 给滑块 `aria-controls`。
     一列只渲染一次，用列名拼 id 足够唯一，不必 `useId`。 */
  const labelId = `bd__colname_${column}`
  const scrollerId = `bd__colbody_${column}`

  return (
    <section
      className={`bd__col${empty ? ' is-empty' : ''}${over ? ' is-over' : ''}`}
      onDragOver={(e) => {
        /* preventDefault 才允许 drop；不写这行浏览器会拒绝投放。 */
        e.preventDefault()
        if (!over) setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        const id = e.dataTransfer.getData('text/board-card')
        if (id) onDropCard(id)
      }}
    >
      <div className="bd__colhd">
        <span className="bd__colname" id={labelId}>
          {t(COLUMN_LABEL_KEY[column])}
        </span>
        {/* 空列不画 `0`：空列里「0」和「暂无卡片」是同一件事说两遍。 */}
        {!empty && <span className="cf-badge">{cards.length}</span>}
      </div>
      <BoardColumnScroll scrollerId={scrollerId} labelId={labelId}>
        {empty ? (
          /* 所有空列走同一种空态：淡色列图标（按列含义区分）+ 一行「暂无卡片」，列内容区垂直居中。
             没有「窄条版」了——空 1 列和空 3 列画法完全一样。 */
          <div className="bd__empty bd__empty--tall">
            <EmptyIcon size={22} strokeWidth={1.6} aria-hidden />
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
              onOpenComments={onOpenComments}
              onDraftDragAttempt={onDraftDragAttempt}
              childrenOf={childrenOf}
              openKids={openKids}
              onToggleKids={onToggleKids}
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
  childrenOf,
  openKids,
  onToggleKids
}: CardActions & {
  card: BoardCard
  childrenOf: Map<string, BoardCard[]>
  openKids: Set<string>
  onToggleKids: (parentId: string) => void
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
     有子卡的父卡不显示（它的账在子卡上）；哪类缺口值得挂、哪两列才挂，都在 `showsBadgeFor` 里说。 */
  const gapBadge =
    !childrenOf.has(card.id) && gapsOf(card, [], Date.now()).some((g) => showsBadgeFor(card, g.kind))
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
  return (
    <article
      className={`bd__card${card.draft ? ' is-draft' : ''}${shake ? ' is-shake' : ''}`}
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
        {/* 优先级放头部、紧跟序号：这是 222px 宽里最值钱的位置，用户扫一眼就知道先做哪张。 */}
        {card.priority && (
          <span className={`cf-badge bd__pri bd__pri--${card.priority.toLowerCase()}`}>
            {card.priority}
          </span>
        )}
        {card.draft && (
          <span className="cf-badge is-accent bd__draftbadge">{t('cf.board.draftTag')}</span>
        )}
        {card.dragged && (
          /* 长徽标窄列会被 ellipsis 截成「手工改列…」；挂 title 全文，悬浮能看到完整文案。 */
          <span className="cf-badge is-accent bd__draggedbadge" title={t('cf.board.draggedTag')}>
            {t('cf.board.draggedTag')}
          </span>
        )}
        {/* 缺留痕：**只在实现中 / 已结项两列、且只挂硬事实缺口**（`showsBadgeFor` 判，见那里的注释）。
            全列显示会迅速刷屏、用户学会忽略，正是要防的「自动痕迹变噪音」。
            不加新颜色（design-system 单一强调色），普通 `.cf-badge` 即可。 */}
        {gapBadge && (
          <span className="cf-badge bd__gapbadge" title={t('cf.board.gapBadgeTitle')}>
            {t('cf.board.gapBadge')}
          </span>
        )}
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
      {/* 标签行：最多 2 个 + 「+N」。再多就折成全角数字标记，不换行、不撑高卡片。
          没有标签时整行不渲染（不画空气）。 */}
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
      <div className="bd__cardft">
        {/* 子卡折叠区放在卡面**信息行之后、动作行之前**：
            它属于「这张卡拆成了什么」，是阅读信息；而下面那排是「往下走」的动作（C2 的互斥链）。
            插在动作行后面会让「推进到下一列」和子卡列表连成一片，分不清哪些按钮改列、哪些不改。 */}
        {(() => {
          const kids = childrenOf.get(card.id)
          /* 没有子卡时整段**不渲染**，不留空行（B4 的「渲染前直接判断」口径）。 */
          if (!kids || kids.length === 0) return null
          return (
            <BoardCardChildren
              children={kids}
              open={openKids.has(card.id)}
              onToggle={() => onToggleKids(card.id)}
              onOpenChild={onOpen}
            />
          )
        })()}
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
          <MessageCircle size={12} />
          {card.comments.length}
        </button>
        {/* 停滞记号（用户第 4 条）：「卡面有记号 + 能筛」两件都要。
            颜色用 warning 而不是 danger：停滞不是错误，是「该看一眼了」。
            **它只由换列驱动**：AI 写一堆评论也不会让它归零（见 `daysInColumn`）。 */}
        {shownStale > 0 && (
          <span
            className="bd__meta bd__stale"
            title={fill(t('cf.board.staleTitle'), { n: String(shownStale) })}
          >
            <Clock size={12} />
            {fill(t('cf.board.staleDays'), { n: String(shownStale) })}
          </span>
        )}
        {/* **最近活动**：任何写入都刷新（评论 / 提交 / 改描述 / 换列）。
            与左边停滞记号是**两个数**：左边答「需求在往前走吗」，这里答「有人在管吗」。
            卡面只有 222px 宽，所以不加图标、只留一条淡色文字；完整说明在 hover 的 title 里。
            **不显示「刚刚」**：卡面上一堆「刚刚」是噪音，没有信息的时刻不值得占位置——
            这也是它和停滞记号的区别：停滞要主动提示，活动只在「有一阵没动了」时才有意义。 */}
        {activityDays >= 1 && (
          <span
            className="bd__meta bd__activity"
            title={fill(t('cf.board.activityTitle'), {
              at: activityLabel(card.updatedAt, t)
            })}
          >
            {fill(t('cf.board.activityDays'), { n: String(activityDays) })}
          </span>
        )}
        {/* owner 不再显示：用户删掉了「我负责的」，卡面上留一个没人看得懂的人名没有意义。 */}
      </div>
      {action === 'draft' && (
        <div className="bd__cardact" onClick={(e) => e.stopPropagation()}>
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => onConfirm(card.id)}>
            {t('cf.board.confirmDraft')}
          </button>
        </div>
      )}
      {action === 'cancel' && (
        /* 已取消是旁路终点：没有下一列，给一条回到待澄清的路。不是「推进」，措辞叫「重新打开」——
           它当初是被判不做的，重新走一遍流程是从头确认，不是接着往下推。 */
        <div className="bd__cardact" onClick={(e) => e.stopPropagation()}>
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => onReopen(card.id)}>
            <RotateCcw size={12} />
            {t('cf.board.reopen')}
          </button>
        </div>
      )}
      {action === 'dragged' && (
        <div className="bd__cardact" onClick={(e) => e.stopPropagation()}>
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => onConfirmColumn(card.id)}>
            {t('cf.board.confirmColumn')}
          </button>
        </div>
      )}
      {/* 普通卡的流转入口。按钮文字说清「会去哪一列」，用户不用猜。 */}
      {action === 'advance' && next && (
        <div className="bd__cardact" onClick={(e) => e.stopPropagation()}>
          <button className="btn btn--sm btn--ghost" type="button" onClick={() => onAdvance(card.id)}>
            {fill(t('cf.board.advance'), { col: t(COLUMN_LABEL_KEY[next]) })}
          </button>
        </div>
      )}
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
      {onCloseout && (
        <div className="bd__cardact" onClick={(e) => e.stopPropagation()}>
          <button className="btn btn--sm" type="button" onClick={() => onCloseout(card.id)}>
            {t('cf.board.closeoutEntry')}
          </button>
        </div>
      )}
      {menuOpen && menuBtnRef.current && (
        <CardMenu
          anchor={menuBtnRef.current}
          isCancel={isCancel}
          onTrash={() => onTrash(card.id)}
          onMoveToCancel={() => onMoveToCancel(card.id)}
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

/* ============================ 新建卡 ============================ */

/** 建卡要带的四个字段。标题必填，其余给好默认值即可提交。 */
interface NewCardInput {
  title: string
  kind: BoardKind
  draft: boolean
  owner: string
}

export function NewCardDialog({
  kind,
  onClose,
  onCreate
}: {
  kind: BoardKind
  onClose: () => void
  onCreate: (input: NewCardInput) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [title, setTitle] = useState('')
  const [formKind, setFormKind] = useState<BoardKind>(kind)
  /* 新卡默认建成草稿：卡还没确认过，直接算「澄清完成」会把不准的东西推进流程。 */
  const [draft, setDraft] = useState(true)
  const [owner, setOwner] = useState('')
  const ok = title.trim().length > 0

  return (
    /* 复用产品弹窗骨架（与任务表单 `TasksPane` 同一套）：`.cf-modal is-editor` 是自适应高度的
       表单变体，`.cf-editor` / `.cf-field` 是竖排表单（标签在上、控件在下）。
       不要用 `.cf-set__row`：那是设置页的**横排**行，在 720px 宽的弹窗里标签会被输入框挤到折行
       （实测「标题」「负责人」的 labelH 从 20 变成 39）。 */
    <div className="cf-modal__backdrop" onClick={onClose}>
      <div
        className="cf-modal is-editor bd__newcard"
        role="dialog"
        aria-modal="true"
        aria-label={t('cf.board.newCard')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cf-modal__head">
          <span className="cf-modal__title">{t('cf.board.newCard')}</span>
          <button className="cf-modal__close" title={t('common.close')} type="button" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="cf-editor">
          <div className="cf-field">
            <label className="cf-field__label">{t('cf.board.addCardTitle')}</label>
            <input
              className="cf-input"
              value={title}
              placeholder={t('cf.board.addCardTitlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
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
          <div className="cf-field">
            <label className="cf-field__label">{t('cf.board.addCardOwner')}</label>
            <input
              className="cf-input"
              value={owner}
              placeholder={t('cf.board.ownerPlaceholder')}
              onChange={(e) => setOwner(e.target.value)}
            />
          </div>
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
          <div className="cf-editor__actions">
            <button className="btn btn--sm" type="button" onClick={onClose}>
              {t('cf.board.addCardCancel')}
            </button>
            <button
              className="btn btn--sm btn--primary"
              type="button"
              disabled={!ok}
              onClick={() =>
                void onCreate({ title: title.trim(), kind: formKind, draft, owner: owner.trim() })
              }
            >
              {t('cf.board.addCardSubmit')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}