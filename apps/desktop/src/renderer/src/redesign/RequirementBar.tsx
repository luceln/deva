/**
 * 会话头部「需求徽标」：本会话关联的需求有几张、当前在做哪张、每张有没有待处理评论 / 卡住
 * （**原型**，只服务 dev-mock 预览）。
 *
 * ## 一个入口，取代顶部那排 chip
 *
 * 以前会话头部有两条信息源：`BoardClaimBar`（一排并排的卡胶囊，各自带橙/红状态点）和本徽标。
 * 用户嫌「两边放」重复，要求**收敛成一个入口**——本徽标。所以：
 *   · 会话头部**不再渲染 `BoardClaimBar`**（文件保留，别再删）；
 *   · 认领条原本表达的「这张卡有没有待处理评论 / 卡没卡住」**并进本下拉的每一行**，
 *     取数判据与 `BoardClaimBar` 同源（见下），否则两处会对不上。
 *
 * ## 形态（视觉精修后）
 *
 * 抄定时任务入口（`redesign/TaskBar.tsx`）：一个「图标 + 数字」胶囊，点开一个下拉。
 * **下拉就用 `.cf-members__dd`（默认 320px，与定时任务下拉一模一样宽）**——用户明确要求
 * 「保持卡片宽度，跟定时任务一样」。不自定义 width/max-width。
 * 每行是**单行菜单**：`#seq · 标题(单行省略) · 状态指示 · 列名`，同一基线对齐；
 * 「切换」按钮**绝对定位浮在行右端**，默认不占宽度、hover/focus 才浮出（行内文字宽度不跳）。
 * 标题被省略时，hover / 键盘 focus 用**轻量浮层气泡**看全（不用原生 `title`）。
 * 当前行用 `#seq` 前一个 6px 主色小圆点 + 极淡主色底标识，不再用左侧粗竖条 / 整行重蓝底。
 *
 * ## 数据来源：与 `BoardClaimBar` 同一份
 *
 * · `boardApi().list()` —— 卡：`claims` 含本会话 + 本会话里建的草稿卡（判据同 `BoardClaimBar` 的 `mine`）。
 * · `boardApi().queueState()`（经 `readQueueState`）—— 每张卡的待处理评论数 / 是否卡住。轮询 5 秒
 *   （队列入队/起轮/清空都不写盘不广播，不轮询拿不到；与 `BoardClaimBar` 同一处理，是既定例外）。
 * **不另造一份 mock 数据**：显示的与认领条对不上，正是「显示的」与「实际用的」不是同一个值那一类坑。
 *
 * ## 「当前」判据（原型近似）
 *
 * 默认取「实现中」>「方案确认」> 第一张；用户点「切换」后用**本地 state 覆盖**（不冒泡、不落盘）。
 * 真机应取「会话最近 activity / 正在处理的那张」，需后端配合，已在此备查。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, CircleAlert, FolderKanban } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { boardApi, readQueueState } from './board-api'
import type { BoardCard, BoardQueueState } from '../../../shared/board-protocol'
import './req-bar.css'

/** 列 id → 本地化词条后缀（与 `cf.board.col_*` 同键）。覆盖 `BoardColumn` 全部取值。 */
const COL_KEY: Record<string, string> = {
  clarify: 'cf.board.col_clarify',
  clarified: 'cf.board.col_clarified',
  planned: 'cf.board.col_planned',
  building: 'cf.board.col_building',
  cancel: 'cf.board.col_cancel',
  /* `done` 不是 `BoardColumn`，是历史/结项态；留作兜底。 */
  done: 'cf.board.col_done'
}

/** 队列里「还没起轮」的一条（协议形状，不本地重抄）。 */
type QueueEntry = BoardQueueState['entries'][number]

/**
 * 「卡住」的宽容时间：`dueAt` 之后再多等这么久才判红。
 *
 * 与 `BoardClaimBar` **同一个常数**。`dueAt` 是定时器该响的时刻，回调到真正起轮之间有几毫秒
 * 到一两秒的排队延迟，不加宽容会在 `dueAt` 刚过的一瞬闪红点（误报）。两处必须一致，
 * 否则同一个会话在两处会一个红一个不红。见 `BoardClaimBar.tsx` 的同名注释。
 */
const STUCK_GRACE_MS = 5_000

export function RequirementBar({
  sessionId,
  onOpenCard
}: {
  /** 当前会话 id。为空（草稿会话）时整个组件不渲染 —— 草稿会话不可能有关联需求。 */
  sessionId: string
  /** 点某行（非「切换」区域）：跳到看板并打开这张卡。 */
  onOpenCard: (cardId: string) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [cards, setCards] = useState<BoardCard[] | null>(null)
  /**
   * 队列状态。`null` = 读失败（不是「队列空」）；`undefined` = 还没拉过。
   * 读失败时不显示成「一切正常」，见下方 `queueUnknown`。
   */
  const [queue, setQueue] = useState<BoardQueueState | null | undefined>(undefined)
  /** 用户手动切换的当前卡：非空即覆盖默认算法（`building>planned>first`）。不冒泡、不落盘。 */
  const [manualCurrent, setManualCurrent] = useState<string | null>(null)
  const [at, setAt] = useState<number | null>(null)
  /** 下拉的最终 left（相对 `.cf-members` 容器）。展开后按视口左右钳位，窄屏也不溢出。 */
  const [ddLeft, setDdLeft] = useState<number>(0)
  const ref = useRef<HTMLDivElement>(null)
  const ddRef = useRef<HTMLDivElement>(null)
  const open = at !== null

  /* ── 卡与认领：订阅广播（实时） ── */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    void boardApi()
      .list()
      .then((all) => {
        if (alive) setCards(all)
      })
      .catch(() => {
        /* 拿不到就当没有（宁可不显示，也不显示猜的）。 */
        if (alive) setCards([])
      })
    const off = boardApi().onChanged((all) => {
      if (alive) setCards(all)
    })
    return () => {
      alive = false
      off()
    }
  }, [sessionId])

  /* ── 队列状态：轮询 5 秒（理由见文件头；与 BoardClaimBar 一致） ── */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    const pull = (): void => {
      void readQueueState().then((s) => {
        if (alive) setQueue(s)
      })
    }
    pull()
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') pull()
    }, 5000)
    return () => {
      alive = false
      window.clearInterval(id)
    }
  }, [sessionId])

  /* 收起规则与 TaskBar / MemberBar 一致：点外部、Esc、窗口失焦都收起。 */
  useEffect(() => {
    if (!open) return
    const close = (): void => setAt(null)
    const onDown = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)
    document.body.classList.add('cf-pop-open')
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', close)
      document.body.classList.remove('cf-pop-open')
    }
  }, [open])

  /*
   * 展开后把下拉钳进视口：`.cf-members` 容器往往靠右，460px 宽的面板会伸出右边缘（窄屏必现）。
   * 用 `useLayoutEffect` 在绘制前量出容器与面板的实际位置，算一个相对容器的 `left`：
   *   · 默认左对齐到入口（`at` = 入口相对容器的 offsetLeft）；
   *   · 右边缘超出视口 → 左移；左边缘超出 → 贴 8px；
   *   · 兜底 `Math.min`，保证不把面板推到容器左侧很远（视觉上仍贴着入口）。
   * 依赖 `open` 与窗口宽度无关：宽度变化时由 `resize` 监听重算。
   */
  useLayoutEffect(() => {
    if (!open) return
    const compute = (): void => {
      const dd = ddRef.current
      const host = ref.current
      if (!dd || !host) return
      const vw = window.innerWidth
      const margin = 8
      const hostLeft = host.getBoundingClientRect().left
      const w = dd.offsetWidth
      /* 默认与入口左对齐（at 是相对容器的偏移），再换算成绝对坐标判边界。 */
      let absLeft = hostLeft + (at ?? 0)
      if (absLeft + w > vw - margin) absLeft = vw - margin - w
      if (absLeft < margin) absLeft = margin
      setDdLeft(absLeft - hostLeft)
    }
    compute()
    window.addEventListener('resize', compute)
    return () => window.removeEventListener('resize', compute)
  }, [open, at])

  /* 只看这个会话「在管或在本会话里建的」卡 —— 判据与 `BoardClaimBar.tsx` 的 `mine` 完全相同。 */
  const mine = useMemo(
    () =>
      (cards ?? []).filter(
        (c) =>
          (c.claims ?? []).some((x) => x.sessionId === sessionId) ||
          (c.draft && c.sessionId === sessionId)
      ),
    [cards, sessionId]
  )

  /**
   * 只取**挂在这个会话上**的队列项（按 `sessionId`，不是只按 `cardId`）。
   *
   * 队列是 `Map<sessionId, Map<cardId,…>>`，一张卡的 claims 可能含多个会话；只按卡过滤会把
   * 别的会话的队列当成这个会话的（橙/红张冠李戴）。理由详见 `BoardClaimBar.tsx` 的同名 useMemo。
   *
   * **必须在下面任何 early return 之前**：否则 Hooks 调用顺序每帧不一致，React 抛
   * `Rendered more hooks than during the previous render`，整个应用白屏。
   */
  const mineQueue = useMemo(() => {
    const out = new Map<string, QueueEntry>()
    for (const e of queue?.entries ?? []) {
      if (e.sessionId === sessionId) out.set(e.cardId, e)
    }
    return out
  }, [queue, sessionId])

  /* 「当前」：手动切换优先，否则默认 building>planned>first（原型近似，见文件头）。 */
  const currentId = useMemo(() => {
    if (manualCurrent && mine.some((c) => c.id === manualCurrent)) return manualCurrent
    const by = (col: string): BoardCard | undefined => mine.find((c) => c.column === col)
    return (by('building') ?? by('planned') ?? mine[0])?.id
  }, [mine, manualCurrent])

  /* 没有关联需求时整个组件不渲染（与 TaskBar 的 `tasks.length === 0 → null` 同口径）。 */
  if (!sessionId || !cards || mine.length === 0) return null

  const countText = fill(t(mine.length === 1 ? 'cf.board.badgeOne' : 'cf.board.badge'), { n: String(mine.length) })

  /* 队列读不到时：不把「看不到」说成「没评论」。与 BoardClaimBar 的 `queueUnknown` 同口径。 */
  const queueUnknown = queue === null
  /**
   * 判「卡住」：`dueAt + 宽容` 之后才算。**没有判 streaming 降级** —— 本组件拿不到
   * `sessionStates`（用户要求只改这几个文件、不扩大参数面）。会话正在跑时可能短暂多显示一下红点，
   * 这是原型的已知近似，接了后端 `streaming` 后应补上（与 BoardClaimBar 对齐）。
   */
  const stuckOf = (cardId: string): QueueEntry | undefined => {
    const q = mineQueue.get(cardId)
    if (!q) return undefined
    return Date.now() > q.dueAt + STUCK_GRACE_MS ? q : undefined
  }

  /* 入口是否带一个「有事」总点：任一张卡住 = 红，任一张有待处理 = 橙。 */
  const anyStuck = mine.some((c) => stuckOf(c.id))
  const anyPending = mine.some((c) => (mineQueue.get(c.id)?.comments ?? 0) > 0)

  return (
    <div className="cf-members" ref={ref}>
      <button
        type="button"
        className={`cf-members__entry${open ? ' is-open' : ''}`}
        aria-label={countText}
        aria-expanded={open}
        onClick={(e) => setAt(open ? null : e.currentTarget.offsetLeft)}
      >
        {/* 用看板图标：与「定时任务」的闹钟、「成员」的头像区分开。 */}
        <FolderKanban size={15} />
        {mine.length}
        {/* 入口的状态总点：让人不点开也能看出「有卡住 / 有待处理」。 */}
        {(anyStuck || anyPending) && (
          <span className={`reqbar__entrydot${anyStuck ? ' is-stuck' : ' is-pending'}`} aria-hidden />
        )}
      </button>
      {open && (
        /* 与 TaskBar 完全同构：`.cf-members__dd`（默认 320px）+ `.cf-members__head`。
           left 沿用 TaskBar 的做法（`at`），再经下面的钳位保证窄窗不越视口；宽度不写死、完全由该类决定。 */
        <div className="cf-members__dd" ref={ddRef} style={{ left: ddLeft }}>
          <div className="cf-members__head">{countText}</div>
          {mine.map((c) => {
            const cur = c.id === currentId
            const q = mineQueue.get(c.id)
            const stuck = stuckOf(c.id)
            const pendingN = q?.comments ?? 0
            const colLabel = t(COL_KEY[c.column] ?? 'cf.board.col_clarify')
            return (
              /* 一行 = TaskBarRow 的结构：__row > __open(整行可点, title 原生悬浮看全名) > __main > __line/__name + __sub，
                 右侧 __acts + __ib（平时 visibility:hidden、行 hover/focus 浮出，绝对定位不占宽）。 */
              <div key={c.id} className={`cf-members__row reqbar__row${cur ? ' is-current' : ''}`}>
                <button
                  type="button"
                  className="cf-members__open"
                  title={c.title}
                  onClick={() => {
                    setAt(null)
                    onOpenCard(c.id)
                  }}
                >
                  {/* 前置图标槽：与 TaskBarRow 的 `.cf-trow__icon` 同位同尺寸（30px 方底），两行文字缩进才一致。
                      **图标随状态变**（同任务行的 is-{status} 做法）：
                        · 卡住 → `is-error` + 警示图标（危险色）
                        · 有待处理评论 → `is-active` + 看板图标（主色）
                        · 普通 → 裸看板图标（中性灰）
                      三行不该长得一模一样——否则看不出哪张有事。 */}
                  <span className={`cf-trow__icon${stuck ? ' is-error' : pendingN > 0 ? ' is-active' : ''}`}>
                    {stuck ? <CircleAlert size={16} /> : <FolderKanban size={16} />}
                  </span>
                  <span className="cf-members__main">
                    <span className="cf-members__line">
                      {/* 当前行：seq 前一枚 6px 主色实心小圆点（常驻，不占按钮位）。 */}
                      {cur && <span className="reqbar__curdot" aria-hidden />}
                      <span className="cf-members__name">
                        #{c.seq} {c.title}
                      </span>
                      {/* 「当前」标识放在 __line 里、名字之后（同 TaskBarRow 的「已暂停」位置）：
                          它是**状态**，必须常驻可见，绝不能放进 hover 才出的 __acts 层。 */}
                      {cur && (
                        <span className="reqbar__curtag" aria-label={fill(t('cf.board.currentAria'), { seq: String(c.seq) })}>
                          {t('cf.board.currentTag')}
                        </span>
                      )}
                    </span>
                    <span className="cf-members__sub">
                      <span className="cf-members__text reqbar__col">{colLabel}</span>
                      {/* 状态指示：卡住 → 警示三角；有待处理 → 琥珀点 + 数字；读不到 → 灰虚线圈。 */}
                      {stuck ? (
                        <span
                          className="reqbar__st is-stuck"
                          title={fill(t('cf.board.claimStuckTitle'), {
                            n: String(Math.max(1, Math.ceil((Date.now() - stuck.dueAt) / 60_000)))
                          })}
                        >
                          <AlertTriangle size={12} aria-hidden />
                        </span>
                      ) : pendingN > 0 ? (
                        <span
                          className="reqbar__st is-pending"
                          title={fill(t('cf.board.claimPendingTitle'), { n: String(pendingN) })}
                        >
                          <span className="reqbar__stdot" aria-hidden />
                          {pendingN}
                        </span>
                      ) : queueUnknown ? (
                        <span className="reqbar__st is-unknown" title={t('cf.board.claimQueueUnknown')} aria-hidden />
                      ) : null}
                    </span>
                  </span>
                </button>
                <span className="cf-members__acts">
                  {/* __acts 只放**动作**（hover 才出、绝对定位不占宽）。当前行的状态标识在上面 __line 里。 */}
                  {!cur && (
                    <button
                      type="button"
                      className="cf-members__ib"
                      title={fill(t('cf.board.switchCurrentAria'), { seq: String(c.seq) })}
                      aria-label={fill(t('cf.board.switchCurrentAria'), { seq: String(c.seq) })}
                      onClick={() => setManualCurrent(c.id)}
                    >
                      <ArrowLeftRight size={13} />
                    </button>
                  )}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}