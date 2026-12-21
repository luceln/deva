/**
 * 会话头部「需求徽标」：本会话关联的需求有几张、哪几张在办、每张有没有待处理评论 / 卡住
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
 * **整行就是按钮**（点行本体 = 打开那张卡）；hover 只留行的高亮反馈，没有第二个动作按钮
 * （2026-12-18 用户拍板删掉 hover 的「打开」按钮：它与点行本体同一个动作，两个入口做一件事）。
 * 标题被省略时，hover / 键盘 focus 用**轻量浮层气泡**看全（不用原生 `title`）。
 * 「最近活动那张」用 `#seq` 前一个 6px 主色小圆点 + 极淡主色底标识（**只有圆点，没有文字标签**）。
 * 弹层里**唯一的文字状态词是「在办」**（用户拍板取消了「当前」这个名分）。
 *
 * ## 两层：归类 → 工作项（Deva-78，2026-12-18）
 *
 * 平铺一张张卡看不出「这批东西属于几个归类、各自做到哪」。改成两层：
 *   · **组头**：`#归类比号 归类名 · 已交付/总数 · 在办 k`（组内有在办卡时；没有在办卡时尾项
 *     回到「最紧急列」）。进度按该归类**全部子卡**（含已结项）算，与看板归类进度同口径。
 *     组间按归类卡号升序；「不属于任何归类」的单独一组，**恒排最上面**（它不是归类，混进按号排的序列里会像一张归类）。
 *   · **组内**：按列分节（实现中 → 方案确认 → 澄清确认 → 待澄清），节内按卡号；
 *     节标题是灰底小标题（甲方案，用户选的），行内因此**不再重复列名**，第二行只留信号
 *     （卡住 / 待处理评论）。默认展开逻辑见下方「在办」一节；展开不设内层折叠。
 *   · 高度上限 `min(480px, 70vh)` 由 `.cf-members__dd` 给（与定时任务下拉同一条），
 *     只在这一层滚；组头 `position: sticky` 吸在滚动区顶部，滚长组时不丢上下文。
 *
 * 归类卡本身**不进行**：它是容器、不占列，认领了归类不等于在做某一张工作项。
 *
 * ## 数据来源：与 `BoardClaimBar` 同一份
 *
 * · `boardApi().list()` —— 卡：`claims` 含本会话 + 本会话里建的草稿卡（判据同 `BoardClaimBar` 的 `mine`）。
 *   已结项卡**不进**这里：结项后不再由会话管理（`list()` 本就不返回结项卡；另拉的 `listClosed()`
 *   只给组头进度用，不进弹层与胶囊）。
 * · `boardApi().onQueueChanged`（`use-session-cards.ts` 里先 `readQueueState()` 拉一次初值再订阅，
 *   主进程 60ms 合批广播 `taskboard:queue-changed`，载荷与 `queueState()` 同形）—— 每张卡的
 *   待处理评论数 / 是否卡住；5 秒轮询已撤。
 * · `streaming` prop —— 本会话正在流式输出时**不做卡住判定**（与 `BoardClaimBar` 同一条：
 *   评论队列在处理中还没被消费，`dueAt` 超了也不算卡住）。外壳从 `sessionStates[sessionId].streaming`
 *   算好这一个布尔传下来（组件自己不去接整个 store / `sessionStates`）。回合结束变回 false，
 *   按真实队列状态自动恢复。
 * **不另造一份 mock 数据**：显示的与认领条对不上，正是「显示的」与「实际用的」不是同一个值那一类坑。
 *
 * ## 最近活动那张（只有圆点，没有文字标签）
 *
 * 用户拍板**取消「当前」这个名分**：弹层里只留「在办」一种文字状态词，「当前」标签与组头的
 * 「当前卡在本组」提示都已删掉，手动「切换」也去掉了。剩下那枚前置小圆点（`.reqbar__recentdot`）
 * 的含义只是「**本会话最近活动的那张**」，用途只有两处：
 *   ① 打开弹层时滚到它（`scrollIntoView({block:'nearest'})`）；
 *   ② `k = 0`（一张在办都没有）时默认展开它所在的组。
 * 它**不影响**组内分节序、同列按 seq 的排序，也不把哪张顶到前面。
 *
 * 判据只剩一条：取**本会话那条 claim 的 `lastActiveAt` 最大**的那张 —— 与主进程队列选人同一口径
 * （`main/services/board-comments-queue.ts:103,130`「claims 按 lastActiveAt 降序取最近的那个」）。
 * 主进程每次 AI 写这张卡都会 `touchClaim` 刷新它（`board-store.ts:703`），所以它反映
 * 「这个会话最近动的是哪张」。同值 / 都没有该条（纯来源草稿没有 claims）时退回列序兜底：
 * 实现中 > 方案确认 > 第一张。
 *
 * ## 在办（集合）（2026-12-18 会话多卡并行，方案 B；口径按 #98 改为看留痕）
 *
 * · **在办** = `items` 里正式、未结项、不在 `cancel` 列、未搁置、工作项状态不是 done / dropped，
 *   且**已开始办理**的工作项：列到了 `building`，**或**已有任一留痕（决策 / 里程碑 / 提交 /
 *   验收 / 评论 / 功能点非空，见 `isInProgress`）。是**集合**、可跨多个归类；
 *   全部由现有字段推导，不新增协议字段、不改主进程。
 * · 每张在办卡的行上带「在办」小标签（唯一的文字状态词）。
 * · 点行本体打开那张卡（`onOpenCard` + 收起弹层）；hover 只有行高亮，没有额外的动作按钮。
 * · 胶囊：在办 `k > 0` 时显示「在办 k / 共 n」（n 是 `items.length`，不重定义），`k = 0` 时保持 `{n}`；
 *   无障碍另给一句完整话「在办 k 张，共 n 张关联需求」。入口的红 / 橙总点不动。
 * · 弹层默认展开**所有含在办卡的组**；没有在办卡时回退到「最近活动那张所在的组」（`k = 0`）。
 *   仍每次重开重置（手动展开的组不记忆）。
 * · **不做**「在办区置顶」：同一张卡会重复出现，还破坏组头「已交付 / 总数」与吸顶结构。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { TriangleAlert, CircleAlert, FolderKanban, ChevronDown } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill, MembersPill, usePopClose } from './shell-common'
import { useSessionCards } from './use-session-cards'
import { boardApi } from './board-api'
import type { QueueEntry } from './use-session-cards'
import type { BoardCard } from '../../../shared/board-protocol'
import { COLUMN_LABEL_KEY, categoryProgress, parentOf } from './board-shared'
import './req-bar.css'

/**
 * 「卡住」的宽容时间：`dueAt` 之后再多等这么久才判红。
 *
 * 与 `BoardClaimBar` **同一个常数**。`dueAt` 是定时器该响的时刻，回调到真正起轮之间有几毫秒
 * 到一两秒的排队延迟，不加宽容会在 `dueAt` 刚过的一瞬闪红点（误报）。两处必须一致，
 * 否则同一个会话在两处会一个红一个不红。见 `BoardClaimBar.tsx` 的同名注释。
 */
const STUCK_GRACE_MS = 5_000

/**
 * 组内分节的展示序 —— 也组头「最紧急列」的判序。
 *
 * **不是工作流序**（工作流是 clarify→clarified→planned→building）：用户打开这个弹层是问
 * 「哪张在做、卡在哪」，实现中的先看见才有用。两处必须共用这一份，否则组头说「方案确认」
 * 而组内第一分节是「实现中」，看着像组头算错了。
 */
const SECTION_ORDER: readonly string[] = ['building', 'planned', 'clarified', 'clarify']

interface ReqGroup {
  key: string
  /** 归类卡；`null` = 不属于任何归类的单独一组（恒置顶）。 */
  cat: BoardCard | null
  items: BoardCard[]
}

function sectionRank(key: string): number {
  const i = SECTION_ORDER.indexOf(key)
  return i >= 0 ? i : SECTION_ORDER.length
}

/**
 * 在办：**已开始办理**的工作项（#98 决策候选口径）。全部满足才算：
 *
 *   ① 正式卡（`!draft`）、未结项（`!closedAt`）、不是 `cancel` 列、没搁置（`!shelvedAt`）；
 *   ② 工作项状态不是终态（`childState` 为 `done` / `dropped` 不算）；
 *   ③ 已开始办理 = 列已到「实现中」（`building`），**或**已有任一留痕
 *      （`decisions` / `milestones` / `commits` / `verifications` / `comments` / `features` 非空）——
 *      AI 一开始调研并写下决策 / 留痕，就该进在办，不必等列被推过去。
 *
 * 归类容器不算。胶囊「在办 k / 共 n」、组头「在办 k」、行内「在办」标签与默认展开全部走这一个判据。
 */
function isInProgress(card: BoardCard): boolean {
  if (card.cardType === 'category') return false
  if (card.draft || card.closedAt || card.shelvedAt || card.column === 'cancel') return false
  const state = card.childState ?? 'pending'
  if (state === 'done' || state === 'dropped') return false
  return card.column === 'building' || hasTrace(card)
}

/** 任一留痕非空：决策 / 里程碑 / 提交 / 验收 / 评论 / 功能点。 */
function hasTrace(card: BoardCard): boolean {
  return (
    (card.decisions?.length ?? 0) > 0 ||
    (card.milestones?.length ?? 0) > 0 ||
    (card.commits?.length ?? 0) > 0 ||
    (card.verifications?.length ?? 0) > 0 ||
    (card.comments?.length ?? 0) > 0 ||
    (card.features?.length ?? 0) > 0
  )
}

/**
 * 一张工作项属于哪一组。
 *
 * 只认「归类」这一层：父卡不是归类（功能点）时上溯一层再多看一眼 —— 抽屉回答的是
 * 「这个会话在做的需求分属哪些归类」，功能点是工作项自己内部的一层，不在抽屉里展开。
 * 上溯有上限，防手改过的文件造出环把自己挂死。
 */
function groupKeyOf(card: BoardCard, all: BoardCard[]): string {
  let p = parentOf(card, all)
  if (p && p.cardType !== 'category') p = parentOf(p, all)
  return p && p.cardType === 'category' ? `cat:${p.id}` : 'none'
}

export function RequirementBar({
  sessionId,
  streaming,
  onOpenCard
}: {
  /** 当前会话 id。为空（草稿会话）时整个组件不渲染 —— 草稿会话不可能有关联需求。 */
  sessionId: string
  /**
   * 本会话是不是正在流式输出（含后台回合，取 `sessionStates[sessionId].streaming`）。
   * true 时**不做卡住判定**：评论队列的处理中还没消费，`dueAt` 过了也不该报红（与 `BoardClaimBar` 一致）。
   * 只传这一个布尔，不要塞整个 `sessionStates`。
   */
  streaming: boolean
  /** 点某行（整行就是按钮）：跳到看板并打开这张卡。 */
  onOpenCard: (cardId: string) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  /** 卡 + 队列 + 两处过滤：与 `BoardClaimBar` 同一份实现（两处判据必须逐字一致）。 */
  const { cards, queue, mine, mineQueue } = useSessionCards(sessionId)
  const [at, setAt] = useState<number | null>(null)
  /** 下拉的最终 left（相对 `.cf-members` 容器）。展开后按视口左右钳位，窄屏也不溢出。 */
  const [ddLeft, setDdLeft] = useState<number>(0)
  const ref = useRef<HTMLDivElement>(null)
  const ddRef = useRef<HTMLDivElement>(null)
  const open = at !== null

  /* 收起规则：点外部、Esc、窗口失焦都收起（与 TaskBar / MemberBar 同一份）。 */
  usePopClose(open, ref, setAt)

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

  /**
   * 「最近活动的那张」（只有前置圆点，不显示文字标签，见文件头）。
   *
   * 口径出处：`board-comments-queue.ts:130` —— `[...claims].sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]`
   * 选「认领会话」，这里选卡，同一个问题「这个会话最近在动谁」。只认 `claims` 里本会话那一条
   * （别的会话的 `lastActiveAt` 不参与）；纯来源卡（无 claim 条目）不参与比较，落到兜底。
   * 并列（同毫秒 / 都无）时按列序 building > planned > 其余，再按序号（`mine` 本身上游已按 seq 排）。
   * 用途：打开弹层时滚到它 + `k = 0` 时默认展开它所在组；不改变分节序与排序。
   */
  const recentId = useMemo(() => {
    const stampOf = (c: BoardCard): number | undefined =>
      (c.claims ?? []).find((x) => x.sessionId === sessionId)?.lastActiveAt
    const stamped = mine.filter((c) => stampOf(c) !== undefined)
    if (stamped.length > 0) {
      const rank = (c: BoardCard): number => (c.column === 'building' ? 0 : c.column === 'planned' ? 1 : 2)
      return [...stamped].sort(
        (a, b) => (stampOf(b) as number) - (stampOf(a) as number) || rank(a) - rank(b) || a.seq - b.seq
      )[0].id
    }
    /* 兜底：一张都没有 `lastActiveAt`（如本会话里建、还没被写过也没认领的草稿）时按列序。 */
    const by = (col: string): BoardCard | undefined => mine.find((c) => c.column === col)
    return (by('building') ?? by('planned') ?? mine[0])?.id
  }, [mine, sessionId])

  /**
   * 已结项卡单独取一份，**只服务归类组头的「已交付/总数」进度**：
   * `list()` 不返回结项卡，而组头进度要按归类全部子卡算（含已结项），否则结项一条总数就少一条。
   * 它们不进 `items`、不进弹层、不进胶囊计数；跟着 `onChanged` 刷新（结项 / 重新打开都会广播）。
   */
  const [closedCards, setClosedCards] = useState<BoardCard[]>([])
  useEffect(() => {
    let alive = true
    const pull = (): void => {
      void boardApi()
        .listClosed()
        .then((list) => {
          if (alive) setClosedCards(list as BoardCard[])
        })
        .catch(() => {
          /* 读不到就按没有算：进度少计结项子卡，不影响在办计数与弹层内容。 */
        })
    }
    pull()
    const off = boardApi().onChanged(pull)
    return () => {
      alive = false
      off()
    }
  }, [])

  /**
   * 工作项 = 本会话的关联需求（`mine`：认领 ∪ 来源会话，含草稿），去掉归类卡与已结项卡。
   *
   * 归类卡在下面已经是组头，再当一行列出来会出现「组里只有一条，那条就是组自己」。
   * `!closedAt` 兜底：结项卡不进弹层、也不进胶囊总数（`list()` 本就不返回结项卡）。
   * `cardType` 缺省按工作项算（老数据没有这个字段，真归类一定写了）。
   */
  const items = useMemo(
    () => mine.filter((c) => c.cardType !== 'category' && !c.closedAt),
    [mine]
  )

  /** 在办（集合）：`items` 里符合 `isInProgress` 的那些（列在实现中或有任意留痕）。顺序沿用 `items`（只用于计数与查表）。 */
  const inProgress = useMemo(() => items.filter(isInProgress), [items])
  const inProgressIds = useMemo(() => new Set(inProgress.map((c) => c.id)), [inProgress])

  /** 分组：归类按卡号升序、「不属于任何归类」恒置顶；组内按列的展示序 + 卡号。 */
  const groups = useMemo<ReqGroup[]>(() => {
    const all = cards ?? []
    const byKey = new Map<string, ReqGroup>()
    for (const c of items) {
      const key = groupKeyOf(c, all)
      const g = byKey.get(key) ?? {
        key,
        cat: key === 'none' ? null : (all.find((x) => `cat:${x.id}` === key) ?? null),
        items: []
      }
      g.items.push(c)
      byKey.set(key, g)
    }
    for (const g of byKey.values()) {
      g.items.sort((a, b) => sectionRank(a.column) - sectionRank(b.column) || a.seq - b.seq)
    }
    return [...byKey.values()].sort((a, b) => {
      /* 无归类那组恒在前：它不是归类，混进按卡号排的序列里会被读成一张归类。 */
      if (!a.cat !== !b.cat) return a.cat ? 1 : -1
      return (a.cat?.seq ?? 0) - (b.cat?.seq ?? 0)
    })
  }, [items, cards])

  /**
   * 归类组头的进度：按**该归类全部子卡**算（`cards` 里的活卡 + 上面那份已结项），只服务组头，
   * 不影响弹层行与胶囊总数。「不属于任何归类」那组没有归类子卡可查，仍按 `g.items` 算。
   */
  const progressOf = (g: ReqGroup): { delivered: number; dropped: number; total: number } => {
    if (!g.cat) return categoryProgress(g.items)
    const catId = g.cat.id
    return categoryProgress([...(cards ?? []), ...closedCards].filter((c) => c.parentId === catId))
  }

  /** 最近活动那张所在的组：`k = 0`（一张在办都没有）时回退展开它。 */
  const recentGroupKey = useMemo(() => {
    const hit = items.find((c) => c.id === recentId)
    return hit ? groupKeyOf(hit, cards ?? []) : null
  }, [items, recentId, cards])

  /**
   * 默认展开的组：**所有含在办卡的组**；一张在办都没有时回退「最近活动那张所在的组」（`k = 0`）。
   * 不展开空组、也不因为「有在办」就收掉其它含在办组 —— 在办是集合，跨几个归类就摊开几个
   * （验收里是 #101 与 #102）。
   */
  const defaultOpenKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const g of groups) if (g.items.some(isInProgress)) keys.add(g.key)
    if (keys.size === 0 && recentGroupKey) keys.add(recentGroupKey)
    return keys
  }, [groups, recentGroupKey])

  /**
   * 展开的组。`null` = 用户还没手动动过，走 `defaultOpenKeys`。
   * 每次重新打开弹层都回到默认态 —— 用户要的是「点开就看到在办的那几组」，
   * 记住上次随手点开的三组反而会挡住它。
   */
  const [openKeys, setOpenKeys] = useState<Set<string> | null>(null)
  const openedGroups = useMemo(() => openKeys ?? defaultOpenKeys, [openKeys, defaultOpenKeys])
  useLayoutEffect(() => {
    if (!open) setOpenKeys(null)
  }, [open])

  /* 打开时把「最近活动那张」滚进视野（圆点的唯一作用之一）。
     `nearest`：已经在视野里就不动，否则弹层一开就整体跳一下。 */
  useLayoutEffect(() => {
    if (!open) return
    ddRef.current?.querySelector<HTMLElement>('.reqbar__row.is-recent')?.scrollIntoView({ block: 'nearest' })
  }, [open])

  /* 没有关联工作项时整个组件不渲染（与 TaskBar 的 `tasks.length === 0 → null` 同口径）。 */
  if (!sessionId || !cards || items.length === 0) return null

  const countText = fill(t(items.length === 1 ? 'cf.board.badgeOne' : 'cf.board.badge'), {
    n: String(items.length)
  })
  const k = inProgress.length
  /**
   * 入口的无障碍文案：有在办（`k > 0`）时是完整一句「在办 k 张，共 n 张关联需求」，
   * 否则沿用 `{n} 张关联需求`。可视文字另算（见 `MembersPill` 的 children）。
   */
  const pillLabel =
    k > 0 ? fill(t('cf.board.pillInProgressAria'), { k: String(k), n: String(items.length) }) : countText

  /* 队列读不到时：不把「看不到」说成「没评论」。与 BoardClaimBar 的 `queueUnknown` 同口径。 */
  const queueUnknown = queue === null
  /**
   * 判「卡住」：`dueAt + 宽容` 之后才算，且**本会话正在流式输出时不判**。
   *
   * 流式期间队列里的项正被处理轮消费（`dueAt` 是一次检查点的到期时刻，不是硬死线），
   * 这时候报红就是假标；回合结束 `streaming` 变回 false，按真实队列状态自动恢复。
   * 与 `BoardClaimBar.tsx` 的 `if (!q || streaming) return undefined` 同一判据。
   */
  const stuckOf = (cardId: string): QueueEntry | undefined => {
    if (streaming) return undefined
    const q = mineQueue.get(cardId)
    if (!q) return undefined
    return Date.now() > q.dueAt + STUCK_GRACE_MS ? q : undefined
  }

  /* 入口是否带一个「有事」总点：任一张卡住 = 红（流式期间 `stuckOf` 恒无 → 不亮红）、任一张有待处理 = 橙。 */
  const anyStuck = items.some((c) => stuckOf(c.id))
  const anyPending = items.some((c) => (mineQueue.get(c.id)?.comments ?? 0) > 0)

  /** 列标题：走列名词条，未知列回落到「待澄清」。 */
  const columnLabelOf = (column: string): string => t(COLUMN_LABEL_KEY[column] ?? 'cf.board.col_clarify')

  /** 把一组切成若干节（只留非空的），节序走 `SECTION_ORDER`。 */
  const sectionsOf = (list: BoardCard[]): { key: string; label: string; items: BoardCard[] }[] => {
    const map = new Map<string, BoardCard[]>()
    for (const c of list) {
      const k = c.column
      const arr = map.get(k)
      if (arr) arr.push(c)
      else map.set(k, [c])
    }
    return [...map.entries()]
      .sort(([a], [b]) => sectionRank(a) - sectionRank(b))
      .map(([key, its]) => ({ key, label: columnLabelOf(key), items: its }))
  }

  /**
   * 一行工作项。列名**不再进第二行**——它已经是上面的分节小标题，
   * 行里只剩「#序号 标题」与右侧信号（卡住 / 待处理评论 / 队列读不到）。
   */
  const rowOf = (c: BoardCard): React.JSX.Element => {
    const recent = c.id === recentId
    const inprog = inProgressIds.has(c.id)
    const q = mineQueue.get(c.id)
    const stuck = stuckOf(c.id)
    const pendingN = q?.comments ?? 0
    const hasSignal = Boolean(stuck) || pendingN > 0 || queueUnknown
    return (
      /* 一行 = TaskBarRow 的结构：__row > __open(整行可点, title 原生悬浮看全名) > __main > __line/__name + __sub，
         右侧 __acts + __ib（平时 visibility:hidden、行 hover/focus 浮出，绝对定位不占宽）。 */
      <div
        key={c.id}
        className={`cf-members__row reqbar__row${recent ? ' is-recent' : ''}${inprog ? ' is-inprogress' : ''}`}
      >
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
              **图标随状态变**：卡住 → 警示图标（危险色）/ 有待处理评论 → 看板图标（主色）/ 普通 → 中性灰。 */}
          <span className={`cf-trow__icon${stuck ? ' is-error' : pendingN > 0 ? ' is-active' : ''}`}>
            {stuck ? <CircleAlert size={16} /> : <FolderKanban size={16} />}
          </span>
          <span className="cf-members__main">
            <span className="cf-members__line">
              {/* 最近活动那张：seq 前一枚 6px 主色实心小圆点（常驻，不占按钮位）。
                  只有圆点、没有文字标签 —— 弹层里唯一的文字状态词是「在办」。 */}
              {recent && <span className="reqbar__recentdot" aria-hidden />}
              <span className="cf-members__name">
                #{c.seq} {c.title}
              </span>
              {/* 「在办」标签（集合）：在实现中列、没结项的卡都挂。常驻可见，放 __line 里
                  （绝不能放进 hover 才出的 __acts 层）。 */}
              {inprog && <span className="reqbar__acttag">{t('cf.board.inProgressTag')}</span>}
            </span>
            {hasSignal && (
              <span className="cf-members__sub">
                {/* 状态指示：卡住 → 警示三角；有待处理 → 琥珀点 + 数字；读不到 → 灰虚线圈。 */}
                {stuck ? (
                  <span
                    className="reqbar__st is-stuck"
                    title={fill(t('cf.board.claimStuckTitle'), {
                      n: String(Math.max(1, Math.ceil((Date.now() - stuck.dueAt) / 60_000)))
                    })}
                  >
                    <TriangleAlert size={12} aria-hidden />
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
            )}
          </span>
        </button>
      </div>
    )
  }

  return (
    <div className="cf-members" ref={ref}>
      <MembersPill open={open} countText={pillLabel} onToggle={(left) => setAt(open ? null : left)}>
        {/* 用看板图标：与「定时任务」的闹钟、「成员」的头像区分开。 */}
        <FolderKanban size={15} />
        {/* 在办 k>0 时显「在办 k / 共 n」；k=0 回落到只显总数 `{n}`（与旧行为一致）。 */}
        {k > 0 ? fill(t('cf.board.pillInProgress'), { k: String(k), n: String(items.length) }) : items.length}
        {/* 入口的状态总点：让人不点开也能看出「有卡住 / 有待处理」。 */}
        {(anyStuck || anyPending) && (
          <span className={`reqbar__entrydot${anyStuck ? ' is-stuck' : ' is-pending'}`} aria-hidden />
        )}
      </MembersPill>
      {open && (
        /* 与 TaskBar 同构：`.cf-members__dd`（320px、高上限 min(480px,70vh)、自身滚动）+ `.cf-members__head`。 */
        <div className="cf-members__dd" ref={ddRef} style={{ left: ddLeft }}>
          <div className="cf-members__head">{countText}</div>
          {groups.map((g) => {
            const isOpen = openedGroups.has(g.key)
            const prog = progressOf(g)
            /** 组内在办数：判据就是同一个 `isInProgress`（与胶囊 `/ 在办` 同口径）。 */
            const inProgN = g.items.filter(isInProgress).length
            /* 「最紧急列」= 按展示序最靠前的那一节。 */
            const urgent = [...g.items].sort((a, b) => sectionRank(a.column) - sectionRank(b.column))[0]
            return (
              <section key={g.key} className={`reqbar__grp${isOpen ? ' is-open' : ''}`}>
                <button
                  type="button"
                  className="reqbar__grphead"
                  aria-expanded={isOpen}
                  onClick={() => {
                    const next = new Set(openedGroups)
                    if (next.has(g.key)) next.delete(g.key)
                    else next.add(g.key)
                    setOpenKeys(next)
                  }}
                >
                  <ChevronDown size={12} className="reqbar__grpchev" aria-hidden />
                  <span className="reqbar__grpname">
                    {g.cat ? `#${g.cat.seq} ${g.cat.title}` : t('cf.board.reqbarUngrouped')}
                  </span>
                  <span className="reqbar__grpmeta">
                    {inProgN > 0
                      ? fill(t('cf.board.reqbarGroupMetaInProgress'), {
                          done: String(prog.delivered),
                          total: String(prog.total),
                          k: String(inProgN)
                        })
                      : fill(t('cf.board.reqbarGroupMeta'), {
                          done: String(prog.delivered),
                          total: String(prog.total),
                          col: urgent ? columnLabelOf(urgent.column) : ''
                        })}
                  </span>
                </button>
                {isOpen && (
                  <div className="reqbar__grpbody">
                    {sectionsOf(g.items).map((s) => (
                      <div key={s.key} className="reqbar__sectwrap">
                        <div className="reqbar__sect">
                          <span className="reqbar__sectname">{s.label}</span>
                          <span className="reqbar__sectn">{s.items.length}</span>
                        </div>
                        {s.items.map(rowOf)}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
