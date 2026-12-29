/**
 * 看板主屏：需求 / Bug 两张板、四列状态，并路由到三个子屏（卡详情、结项、设置）。
 *
 * 数据走 `window.deva.board`（preload/index.ts:1250，通道 `taskboard:*`），
 * 代码里一律经 `boardApi()` 取（`board-api.ts`），不直接写 `window.deva.board`。
 * 预览态（vite，无 Electron）下由 `dev-mock/bridge.ts` 的 mock 实现顶上，方法集与 preload 一一对应。
 * **Electron 里走真后端，预览里走 mock**：两者由 `dev-mock/install.ts` 的 `if (window.deva) return false` 分开。
 *
 * ## 这个文件只管主屏与路由
 *
 * 主屏之外的两屏各自一个文件，理由是这个文件已经接近 800 行阈值（AGENTS.md 的硬线）：
 * - `BoardCardDetail.tsx` 卡详情（描述 / 提交 / 评论）
 * - `BoardSettings.tsx`  看板设置（**是产品设置弹窗里的一个分区**，不是看板自己的一屏）
 *
 * 共用常量与纯函数在 `board-shared.ts`，段标题只留一份，避免各屏各认一套。
 * 看板设置的形状与跨屏同步在 `board-settings.ts`。
 *
 * ## 为什么自己持有卡列表
 *
 * `onChanged` 广播会带**全量卡**（board.ts:152 发的是 `listCards()`），所以订阅方以广播为准、
 * 自己不再拼增量。本地状态只用于「广播还没到」的那一小段时间：
 * 写完立即用返回的 `card` 更新界面，广播到达后整体覆盖。
 *
 * ## `write-failed` 的特殊处理
 *
 * `BoardWriteResult` 的 `write-failed` 表示**内存已改、磁盘没写成**（board-protocol.ts:203）。
 * 这时必须两件事都做：用带回来的 `card` 刷新界面（否则界面与内存不一致），
 * 并提示「改动没存到磁盘」。当纯失败回滚会让界面跳回旧值，下次广播又变回去，表现为「点一下闪一下」。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Layers } from 'lucide-react'
import { BOARD_COLUMN_ORDER, type BoardColumn, type BoardKind, type BoardDecision } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { useDialog } from '../components/DialogProvider'
import { fill } from './shell-common'
import { removeComment, unclaimCard } from './board-write-actions'
import { BoardCardDetail } from './BoardCardDetail'
import { reviewAdvanceGate } from './BoardAdvanceForce'
import { BoardAddChildDialog } from './BoardAddChildDialog'
import type { BoardCardTab } from './BoardCardTabs'
import { BoardSidebar } from './BoardSidebar'
import { BoardProjectManage } from './BoardProjectManage'
import { BoardArchive } from './BoardArchive'
import { useBoardProjects } from './use-board-projects'
import {
  COLUMN_LABEL_KEY,
  RENDERER_COLUMN_ORDER,
  cardLastAt,
  categoryProgress,
  categoryStatus,
  hasChildren,
  isCategory,
  isLastColumn,
  isCancelColumn,
  isStale,
  matchesQuery,
  missingKindOf,
  nextColumnOf,
  rollbackEvidenceBody,
  type BoardKidState,
  type BoardViewKind,
  type MissingKind,
  type RendererColumn
} from './board-shared'
import {
  boardApi,
  boardWindowApi,
  commitReplyChannel,
  type BoardCardFull as BoardCard,
  type BoardCardDetailFields,
  type BoardCommitFile
} from './board-api'
import { BoardCommitDetail } from './BoardCommitDetail'
import { NewCardDialog } from './BoardColumnView'
import { BoardCategoryBoard } from './BoardCategoryBoard'
import { BoardCategoryHeader } from './BoardCategoryHeader'
import { BoardWorkspace } from './BoardWorkspace'
import { BoardWriteBanner } from './BoardWriteBanner'
import { useBoardWriteFailure } from './use-board-write-failure'
import { useBoardDetailLayout } from './use-board-detail-layout'
import { useBoardSettings } from './board-settings'
import './board.css'
import './board-workspace.css'
import './board-stage.css'
import './board-refresh.css'

/** 主屏之外还有哪几屏。`null` 是主屏本身。
 *  看板设置不在其中：它是产品设置弹窗里的一个分区，不是看板自己的一屏。
 *  **导出**：外壳层要持久化它（切到别的 tab 再切回来时恢复原屏，见 `ChatFirstShell` 的说明）。 */
export type BoardScreen =
  | null
  /**
   * 卡详情。
   *
   * `fromParentId`：**从哪张归类的工作项列表点进来的**。
   * 工作项不是看板上的独立卡片（列表里按 `parentId` 分流，见 `childrenOf`），
   * 所以从工作项返回时回到看板列表，用户就「回不到需求项」了——它本来就不在列表里。
   * 记下来路后，返回先去归类，再从归类返回看板，路径和进来时对称。
   */
  | { kind: 'detail'; cardId: string; fromParentId?: string }
  /** 从归档（已结项 / 回收站）打开的卡详情：**只读**，返回回到归档视图并保持原 tab。 */
  | { kind: 'archiveDetail'; cardId: string; tab: 'closed' | 'trash' }
  /** 归档与回收站：整页替换看板（已结项 / 回收站两个 tab）。 */
  | { kind: 'archive'; tab?: 'closed' | 'trash' }
  /** 提交详情页：从卡详情点提交条目进来，返回回到那张卡的详情。 */
  | { kind: 'commit'; cardId: string; sha: string }

/**
 * 筛选条件。**四个维度互相独立**，可以叠加（用户第 3 条）：
 * - `query`  搜索词（标题 + 评论正文 + 标签）
 * - `stale`  停滞天数阈值，0 表示不筛
 * - `missing` 缺失口径，`null` 表示不筛
 * - `drafts` 只看草稿（保留原筛选项）
 *
 * 为什么不用原来那种「一个 filter 枚举」：那是**互斥**的（全部/我负责的/我创建的/草稿 只能选一个），
 * 而搜索 + 停滞 + 缺失天生可以叠加（「搜索里含密钥、且停滞超 7 天、且一条评论都没有」是合理诉求）。
 * 互斥枚举做不了这件事，硬塞进去就会出现「点了停滞就丢掉搜索词」。
 */
interface BoardFilters {
  query: string
  stale: number
  missing: MissingKind | null
  drafts: boolean
}

const EMPTY_FILTERS: BoardFilters = { query: '', stale: 0, missing: null, drafts: false }
const DETAIL_FOCUSABLE = 'button, a, input, select, textarea, [tabindex]'

/** 关闭详情时把焦点还给触发卡（或其内部第一个可点元素）；同一元素已重建时优先用 data-board-card 找回。 */
function focusDetailTrigger(element: HTMLElement | null): void {
  if (!element || !element.isConnected) return
  const target =
    element.matches(DETAIL_FOCUSABLE)
      ? element
      : element.querySelector<HTMLElement>(DETAIL_FOCUSABLE) ?? element
  if (!target.matches(DETAIL_FOCUSABLE) && !target.hasAttribute('tabindex')) {
    target.setAttribute('tabindex', '-1')
  }
  target.focus({ preventScroll: true })
}

interface BoardPaneProps {
  /** 当前用户 id。**现在只用于新建卡的 creator**：用户删掉了「我负责的/我创建的」两个筛选。 */
  userId?: string
  /** 卡详情 / 提交详情 / 关闭页是**整页替换看板**（跨第 2、3 列占满、没有自己的左列表列）。
   *  外壳据此把第二列宽（`--cf-side`）归零：变量与视觉一致，且不在这几屏画拖侧栏的手柄。
   *  看板列表页不上报——那一屏有自己的过滤栏（`.cf-rail.bd__left`）占第二列。 */
  onFullWidthChange?: (full: boolean) => void
  /**
   * 当前屏（受控）。**外壳层持有它**，因为切到别的 tab 时本组件会卸载——
   * 内部 state 会丢，用户从会话切回看板就回不到原来那张卡（破坏性跳转）。
   *
   * 不传时退回内部状态（保持本组件单独可用；`ChatFirstShell` 是传的那一方）。
   */
  screen?: BoardScreen
  onScreenChange?: (s: BoardScreen) => void
  /** 点「来自对话」/ 认领会话里的会话名 → 切到那个对话（由外壳层实现，见 `ChatFirstShell.openThread`）。 */
  onOpenSession?: (sessionId: string) => void
  /** 看板左栏（筛选栏）是否被用户主动收起。只对列表页生效（整页屏没有左栏）。 */
  sideCollapsed?: boolean
}

export function BoardPane({
  userId = 'user',
  onFullWidthChange,
  screen: screenProp,
  onScreenChange,
  onOpenSession,
  sideCollapsed = false
}: BoardPaneProps): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  /* 写盘失败状态（#152）：只在这里订阅一次，结果交给下面那条提示条；`clear` 用于重载成功后立刻收起。 */
  const { failure: writeFailure, clear: clearWriteFailure } = useBoardWriteFailure()
  const [cards, setCards] = useState<BoardCard[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const loadedRef = useRef(false)
  const loadFailedRef = useRef(false)
  const detailReturnRef = useRef<{ el: HTMLElement | null; cardId?: string }>({ el: null })
  /* 归档与回收站的总条目数（已结项 + 回收站），给左栏入口的角标用。
     这两份数据不在 `cards`（看板列）里，所以单独取、单独刷。 */
  const [archiveCount, setArchiveCount] = useState(0)
  /* 从归档打开的只读卡快照。归档卡不在 `cards`（看板列）里——`list()` 过滤了已结项 / 回收站，
     所以打开归档卡时用这份本地快照渲染 `BoardCardDetail`，不依赖看板列表。切走屏 / reload 时清掉。 */
  const [archiveCard, setArchiveCard] = useState<BoardCard | null>(null)
  /* 已结项 + 回收站的卡列表。除了角标，还作为归类判定的底集：主进程数「有没有工作项」
     看的是全量卡（含结项 / 回收站），渲染层只数 `list()` 会把只剩结项工作项的旧归类
     误当成工作项画进列里（#51 兼容修复）。 */
  const [archiveCards, setArchiveCards] = useState<BoardCard[]>([])
  /*
   * 当前看哪块板：「全部」（需求与 Bug 一起看，默认）/「需求」/「Bug」。
   * 初值 `all`，**随后跟随设置里的 `defaultKind`**。
   *
   * 为什么不是 `useState(settings.defaultKind)`：设置是异步到达的（首帧 `settings` 还是
   * `DEFAULT_BOARD_SETTINGS`），用初值取会永远是默认值——这正是改之前"设置里选了 Bug、
   * 新建卡仍落需求"的根因。所以用下面那个 effect 在设置到达时补一次。
   *
   * 为什么要 `kindPickedRef`：设置到达是异步的，用户可能**先手动点了页签**、设置才回来。
   * 那时若照样跟随，会把他刚选的页签抢走（"我明明点了 Bug，怎么又跳回需求"）。
   * 所以只要用户亲手点过，此后一律不再跟随设置——这是「手动覆盖默认」的正确语义。
   */
  const [kind, setKind] = useState<BoardViewKind>('all')
  /* 用户是否亲手切过页签。ref 而不是 state：它只影响"要不要跟随"这一刻的判断，
     不该引起重渲染；而且 effect 里读 state 会拿到闭包里的旧值。 */
  const kindPickedRef = useRef(false)
  /* 页签的"用户点击"入口：两侧（左栏换板）都走这里，保证标记不漏。 */
  const pickKind = useCallback((k: BoardViewKind) => {
    kindPickedRef.current = true
    setKind(k)
  }, [])
  const [filters, setFilters] = useState<BoardFilters>(EMPTY_FILTERS)
  /**
   * 归类网格（归类看板）的搜索词。
   *
   * **与需求看板的 `filters.query` 分开两个词**：这两处搜的不是一类东西 —— 那边搜工作项
   * （标题/评论/标签），这边搜**归类本身**。共用一个词会造成「在网格里搜了归类，切回四列
   * 发现卡被筛没了」。以前网格压根没接搜索（`categoryQuery` 恒传空串），输入框打字没反应。
   */
  const [categoryQuery, setCategoryQuery] = useState('')
  const [cancelledView, setCancelledView] = useState(false)
  const [detailExpanded, setDetailExpanded] = useState(false)
  const [screenInner, setScreenInner] = useState<BoardScreen>(null)
  /* 受控优先：外壳层传了 `screen` 就用它（切 tab 不丢），否则用内部状态。 */
  const screen = screenProp !== undefined ? screenProp : screenInner
  const setScreen = onScreenChange ?? setScreenInner
  /* 提交详情页要的文件改动。进页面时按 sha 拉一次——不缓存进 `cards`：
     diff 体积比卡数据大得多，塞进卡对象会让每次广播都拖着它走。 */
  const [commitFiles, setCommitFiles] = useState<BoardCommitFile[]>([])
  /** 详情页返回时要还原的滚动位置。
   *  看板的滚动实际发生在两处：`.bd__cols`（横向，列多时）与每列内部的
   *  `.bd__colbody__scroller`（纵向，列体自己是 `overflow: hidden`，见 `BoardColumnScroll`）。
   *  只记容器一个值会「返回后列内还是滚在下面」，所以要按列把纵向位置一起记下来。 */
  const scrollRef = useRef<{ left: number; cols: number[] }>({ left: 0, cols: [] })
  const boardRef = useRef<HTMLDivElement | null>(null)
  const { workspaceRef, canInspect } = useBoardDetailLayout(sideCollapsed)
  const [creating, setCreating] = useState(false)
  /**
   * 「新建卡」这次是为谁建的：`null` = 普通新建；非空 = 建**这张卡的工作项**。
   *
   * 工作项在 `create` 时直接带 `parentId` 一次建完（主进程 `createCard` 允许草稿归类，
   * 工作项 `draft` 跟随归类）；不再建完再调 `assignChild`——那条会拒绝草稿归类。
   */
  const [creatingParentId, setCreatingParentId] = useState<string | null>(null)

  /* 已展开归类的 id 集合。
     ⚠️ **Deva-36 之后没有使用方**：列里不再画工作项折叠条（归类不进列、工作项自己进列），
     `BoardCardChildren` 目前只在详情页被用到（那里不需要展开态）。
     保留这份状态是因为「归类卡面上预览名下需求」是可预期会回来的需求；
     下面用 `void` 显式消费一次，让 `noUnusedLocals` 不误报成死代码。 */
  const [openKids, setOpenKids] = useState<Set<string>>(() => new Set())
  void openKids
  void setOpenKids
  /* ── 详情页页签：**按卡各自记忆**（`Map<cardId, tab>`）─────────────────
   *
   * 为什么放在这一层：从卡详情进「提交详情」（`screen.kind === 'commit'`）时
   * `BoardCardDetail` 会被卸载、返回时是重新挂载。记忆放在它内部就丢了，
   * 用户「停在提交 → 看一条 → 返回」会退回「描述」。`BoardPane` 跨 screen 常驻，放这里才留得住。
   *
   * 为什么是 Map 而不是一个 `lastTab` 变量：**每张卡各自独立**。
   * 归类停在「工作项」→ 进工作项 → 工作项里切到「决策」→ 返回归类，归类必须仍是「工作项」。
   * 单变量会被工作项的切换覆盖，正是要防的串卡。Map 的键就是 cardId，父子天然隔离。
   *
   * ## 为什么不改成「tab 挂在 `screen` 上」（历史栈语义）
   * 那样语义更精确（返回恢复的是「进入前那一屏」，而非「这张卡最新状态」），
   * 也更贴 Baymard 的「每个感知为新页面的视图各记一条历史」。但 `BoardScreen` 是与
   * 外壳层共用的契约（`ChatFirstShell` 传 `screen={boardScreen}`），要改它就得同时给
   * `detail.fromParentTab` / `commit.fromTab` 加字段，并逐个改 `goDetail`、`backFromDetail`、
   * `onOpenCommit`、`commit` 返回四处接线。收益只是「同一张卡从不同路径
   * 进入各自恢复」，而用户要的是「工作项返回还是工作项」——Map 已满足，且改动面小得多。
   *
   * **只放内存，不写 localStorage**：NN/g 的边界是「同一会话内、内容未变」才该恢复位置；
   * 跨重启恢复会让用户「不知道为什么自己在半路」。关窗即丢是刻意的。
   *
   * 用 state 而不是 ref：页签变化要驱动重渲染（详情页是受控的）。
   * 没记录过的卡按类型给默认：需求给「概览」，归类给「工作项」（归类主视图）。 */
  const [detailTabs, setDetailTabs] = useState<Map<string, BoardCardTab>>(() => new Map())
  /* 没记录过的卡：已结项需求默认落「结项」，未结项需求默认「概览」，归类默认「工作项」。
     防两条：已重开的卡若还记着「结项」页签，这里兜回「概览」；
     归类记住不支持的旧页签时也兜回「工作项」。 */
  const detailTabOf = (cardId: string, closed: boolean, category = false): BoardCardTab => {
    const remembered = detailTabs.get(cardId)
    if (category) {
      const categoryTabs: BoardCardTab[] = ['kids', 'desc', 'research', 'decisions', 'activity', 'comments']
      if (remembered === undefined || !categoryTabs.includes(remembered)) return 'kids'
      return remembered
    }
    if (remembered === undefined) return closed ? 'closeout' : 'desc'
    if (!closed && remembered === 'closeout') return 'desc'
    if (remembered === 'features' || remembered === 'kids') return closed ? 'closeout' : 'desc'
    return remembered
  }
  const setDetailTab = useCallback((cardId: string, tab: BoardCardTab) => {
    setDetailTabs((prev) => {
      /* 值没变就不换 Map 引用：避免每次点工作项 / 提交返回时都多一次重渲染。 */
      if (prev.get(cardId) === tab) return prev
      const next = new Map(prev)
      next.set(cardId, tab)
      return next
    })
  }, [])

  const reload = useCallback(async () => {
    /* 首次加载，以及失败后的重试，都要明确给出加载态；已有列表的后台刷新不闪回骨架。 */
    if (!loadedRef.current || loadFailedRef.current) setLoading(true)
    try {
      const list = await boardApi().list()
      loadedRef.current = true
      loadFailedRef.current = false
      setLoadError(false)
      setCards(list)
    } catch {
      /* 主列表失败不能伪装成「恰好没有卡」：保留当前项目与筛选状态，进入错误态等待重试。 */
      loadFailedRef.current = true
      setLoadError(true)
    } finally {
      setLoading(false)
    }
    /* 顺带刷归档角标：已结项 + 回收站，走真通道（`taskboard:closed` / `taskboard:trash`）。
       读失败就保持原值（角标不是关键路径，失败静默——但**不再恒为 0**：通道已接，
       三种情况是真实数量、真实数量、读失败保持旧值）。 */
    try {
      const [closed, trash] = await Promise.all([
        boardApi().listClosed(),
        boardApi().listTrash()
      ])
      setArchiveCards([...closed, ...trash])
      setArchiveCount(closed.length + trash.length)
    } catch {
      /* 读失败保持原值，不把角标清零（清零会假装「没有归档卡」）。 */
    }
  }, [])

  useEffect(() => {
    void reload()
    /* 广播带全量卡，直接整体替换（不拼增量）。广播到达也意味着连接恢复，清掉错误态。 */
    return boardApi().onChanged((list) => {
      loadedRef.current = true
      loadFailedRef.current = false
      setLoadError(false)
      setLoading(false)
      setCards(list)
    })
  }, [reload])

  /* 进出详情（含提交、归档详情）时还焦到触发卡；宽窗检查栏与窄窗完整详情共用这套记法。 */
  const inDetailStage =
    screen?.kind === 'detail' || screen?.kind === 'commit' || screen?.kind === 'archiveDetail'
  const wasInDetailStage = useRef(false)
  useEffect(() => {
    const was = wasInDetailStage.current
    wasInDetailStage.current = inDetailStage
    if (!was || inDetailStage) return
    const ret = detailReturnRef.current
    detailReturnRef.current = { el: null }
    if (!ret.el && !ret.cardId) return
    /* 归档列表是异步取数的：返回时目标行可能过几帧才挂回 DOM。
       目标没找到且焦点仍在 body 时短轮询，最多 1 秒；用户已经焦点到别处就停手。 */
    let timer: number | undefined
    let tries = 0
    const attempt = (): void => {
      let target = ret.el && ret.el.isConnected ? ret.el : null
      if (!target && ret.cardId) {
        target = document.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(ret.cardId)}"]`)
      }
      if (target) {
        focusDetailTrigger(target)
        return
      }
      if (tries++ >= 20) return
      const active = document.activeElement
      if (active && active !== document.body) return
      timer = window.setTimeout(attempt, 50)
    }
    attempt()
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [inDetailStage])

  /* 归档只读详情是独立整页，不走 BoardWorkspace 的详情容器；进入时也把焦点送进返回按钮。 */
  const archiveDetailKey = screen?.kind === 'archiveDetail' && archiveCard ? screen.cardId : null
  useEffect(() => {
    if (!archiveDetailKey) return
    const raf = requestAnimationFrame(() => {
      const root = document.querySelector<HTMLElement>('.bd__detailwrap')
      if (!root) return
      const target =
        root.querySelector<HTMLElement>('.bd__backbtn:not([disabled])') ??
        root.querySelector<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), [tabindex]') ??
        root
      target.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [archiveDetailKey])

  const rememberDetailTrigger = useCallback((cardId?: string) => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const card = active?.closest<HTMLElement>('[data-board-card], .bd-archive__rowmain') ?? null
    if (active && active !== document.body && card) {
      detailReturnRef.current = {
        el: active.matches(DETAIL_FOCUSABLE) ? active : card,
        cardId: card.getAttribute('data-board-card') ?? cardId
      }
      return
    }
    if (cardId) {
      const cardByAttr = document.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(cardId)}"]`)
      if (cardByAttr) {
        detailReturnRef.current = { el: cardByAttr, cardId }
        return
      }
    }
    if (active && active !== document.body) {
      detailReturnRef.current = { el: active, cardId }
    }
  }, [])

  /* 离开归档详情屏就丢掉本地卡快照：它只为那一屏服务，留着会在切到别的屏时误用。
     切到非 archiveDetail 的任何屏（含归档列表本身）都清。 */
  useEffect(() => {
    if (screen?.kind !== 'archiveDetail') setArchiveCard(null)
    setDetailExpanded(false)
  }, [screen])

  /* 设置由 `board-settings.ts` 统一持有：看板主屏与设置弹窗里的看板分区读同一份值，
     在设置里改完关掉弹窗，这里立刻是新值（不需要刷新）。 */
  const { settings } = useBoardSettings()

  /**
   * 新建卡落哪块板跟随设置里的 `defaultKind`——**但只有用户没亲手切过页签时才跟随**。
   *
   * 依赖只放 `settings.defaultKind`：写 `settings` 会让整个对象每次刷新都触发一遍
   * （`useBoardSettings` 每次 `getSettings` 回来都是新对象）。
   *
   * 「用户把默认设成 bug、手动切回 req、再把默认改回 req」这个序列也走这里：
   * 第二次改默认时 `kindPickedRef` 已经是 true，直接不跟随，不会出现"刚点完又跳回去"。
   */
  useEffect(() => {
    if (kindPickedRef.current) return
    setKind(settings.defaultKind)
  }, [settings.defaultKind])

  /* 多项目：项目列表与当前选中的项目。主进程零项目时 hook 给一个虚拟占位
     （`isVirtualDefault = true`），只用于选择器展示；建卡时不能把这个占位 id 传下去。 */
  const {
    projects,
    currentId: currentProjectId,
    isVirtualDefault,
    reload: reloadProjects,
    pick: pickProject
  } = useBoardProjects()
  const [managingProjects, setManagingProjects] = useState(false)

  /** 边界：开关把草稿藏起来时，正勾着「只看草稿」的用户会被丢在一个恒空的屏上。
   *  这时把这一项取消，否则看起来像看板坏了。 */
  useEffect(() => {
    if (!settings.showDrafts) setFilters((f) => (f.drafts ? { ...f, drafts: false } : f))
  }, [settings.showDrafts])

  /** 把写操作的结果落实到界面：`write-failed` 也要用带回来的卡刷新 + 提示未存盘。
   *
   *  **拒绝理由优先用后端给的那句话**（`BoardWriteResult.message`）：主进程的拒绝文案是
   *  按场景写的（「只能在『实现中』结项（当前在『待澄清』）」「还有 2 张工作项未完成（#71 等）」），
   *  比 `failKey` 那条通用兜底有用得多——用户看了要知道下一步该做什么。
   *  `failKey` 只在后端没给话时兜底（`not-found` 之外的罕见路径）。
   *
   *  `write-failed` 也返回 `false`：内存已改但没存盘，调用方不该再弹成功提示
   *  （否则同一次操作会出现「警告 + 成功」两条 toast）。 */
  const applyWrite = useCallback(
    (
      r: { ok: boolean; card?: unknown; reason?: string; message?: string },
      failKey: string
    ): boolean => {
      if (r.ok) {
        void reload()
        return true
      }
      if (r.reason === 'write-failed' && r.card) {
        void reload()
        toast.show({
          variant: 'warning',
          message: r.message?.trim() ? r.message : t('cf.board.confirmFailed')
        })
        return false
      }
      /* `conflict` 不是「你操作错了」，是「状态已变」——语气用 warning，与「撤销过期」一致。 */
      toast.show({
        variant: r.reason === 'conflict' ? 'warning' : 'error',
        message: r.message?.trim() ? r.message : t(failKey)
      })
      return false
    },
    [reload, t, toast]
  )

  /** 写调用统一兜底：结果走 `applyWrite`，IPC reject 也弹同口径错误 toast，不再静默 reject。 */
  const applyWriteAsync = useCallback(
    async (
      write: () => Promise<{ ok: boolean; card?: unknown; reason?: string; message?: string }>,
      failKey: string
    ): Promise<boolean> => {
      try {
        return applyWrite(await write(), failKey)
      } catch {
        toast.show({ variant: 'error', message: t(failKey) })
        return false
      }
    },
    [applyWrite, t, toast]
  )

  /* 基础集合：本板 + 全局「草稿卡是否显示」。 */
  /**
   * **按项目**过滤后的全量卡（`list()` 返回全部项目的卡，不过滤的话切项目列表不变）。
   * 协议约定：卡没有 `projectId` 就当默认项目（见 `board.ts` 的 `cardsOfProject`）。
   *
   * 两处「底集」都从它出发，各只加一层过滤：
   * - `sameBoardCards`（+ `kind`）→ 列与筛选看的内容
   * - `projectCards` 本身 → 归类的判定与计数（**不受 `kind`、草稿开关、筛选影响**）
   */
  const projectCards = useMemo(
    () => cards.filter((c) => (c.projectId ?? 'default') === currentProjectId),
    [cards, currentProjectId]
  )

  /* 归类判定底集：本项目的活卡 + 已结项 / 回收站卡（#51 与主进程 `allCards()` 同口径）。
     只看 `list()` 的话，「工作项都结项 / 进回收站了」的旧归类会被判成没有工作项的有效类型 item，
     直接画进它原来那一列；主进程仍当它是归类，两边列布局对不上。
     归档快照 `archiveCard` 也要并进来（它是从归档单独取的，可能不在 archiveCards 里）。 */
  const catalogCards = useMemo(() => {
    const archived = archiveCards.filter((c) => (c.projectId ?? 'default') === currentProjectId)
    const base = [...projectCards, ...archived]
    if (archiveCard && !base.some((c) => c.id === archiveCard.id)) base.push(archiveCard)
    return base
  }, [projectCards, archiveCards, archiveCard, currentProjectId])

  /** 本板（+ 当前需求/Bug）的卡：列里能出现的东西。「全部」下不按 kind 过滤。 */
  const sameBoardCards = useMemo(
    () => (kind === 'all' ? projectCards : projectCards.filter((c) => c.kind === kind)),
    [projectCards, kind]
  )

  /* **工作项也是需求、也进列**（Deva-36）：以前 `!c.parentId` 把工作项挡在外面，
     工作项只能藏在归类的折叠条里；现在父子都是独立卡片、都在列里推进，
     所以这里不再按 `parentId` 过滤。「不进列」这件事改由下面的 `byColumn` 按**归类**判。 */
  const mine = useMemo(
    () => sameBoardCards.filter((c) => settings.showDrafts || !c.draft),
    [sameBoardCards, settings.showDrafts]
  )

  /* 「现在」只在挂载/换板时取一次，不放进 render：每次 render 取一次 Date.now()
     会让停滞筛选在滚动、点按钮时轻微抖动（跨过整天边界的那一瞬间卡会跳出来）。
     代价是页面开很久后停滞天数不自己变——可接受，切板或刷新即可。 */
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => setNow(Date.now()), [kind, cards.length])

  /** 各筛选项的候选数（供筛选栏显示「还有多少」）。都从 `mine` 现算。 */
  const counts = useMemo(
    () => ({
      all: mine.length,
      drafts: mine.filter((c) => c.draft).length,
      stale: mine.filter((c) => isStale(c, now, 7)).length,
      missing: mine.filter((c) => missingKindOf(c) !== null).length
    }),
    [mine, now]
  )

  /** 四个维度的筛（同一套谓词）：四列视图的 `visible` 与归类的 `categoryItems` 共用，避免两处口径漂。 */
  const passFilters = useCallback(
    (c: BoardCard): boolean => {
      if (filters.drafts && !c.draft) return false
      if (filters.missing && missingKindOf(c) !== filters.missing) return false
      if (filters.stale > 0 && !isStale(c, now, filters.stale)) return false
      return matchesQuery(c, filters.query)
    },
    [filters, now]
  )
  const visible = useMemo(() => mine.filter(passFilters), [mine, passFilters])

  /**
   * 归类 = 有效类型为 `'category'` 的卡（Deva-36 第十四批 + 十六批补）。
   * 归类**不进列**：它是「装需求的袋子」，自己不处在任何工作流阶段上。左栏单列一组，
   * 点开看它名下的工作项。
   *
   * **归类不跟需求/Bug 的 kind 筛**：一个归类同时装需求与 Bug（功能能力天然两者都有）。
   * 以前这里带 `&& c.kind === kind`，切到 Bug 板时所有归类被滤掉 —— 左栏归类组空、
   * 挂在归类下的 Bug 工作项在列里却看不到所属归类，层级断开。归类看板的可见性、左栏归类组、
   * 归类视图都用这一个数组与它的工作项判定，切板不再让归类消失或变空。
   *
   * 判定底集是 `projectCards`（只按项目过滤），不跟搜索/停滞/缺失/草稿走：那些是
   * 「这块工作里看什么」，归类是「去哪块工作」，所以搜索词不该让归类从左栏消失。
   * 身份是字段、不是派生值，工作项被全部移走也不会让归类掉回列里。
   */
  const categories = useMemo(
    () => projectCards.filter((c) => isCategory(c, hasChildren(c, catalogCards))),
    [projectCards, catalogCards]
  )

  const byColumn = useMemo(() => {
    const map = {} as Record<RendererColumn, BoardCard[]>
    for (const col of RENDERER_COLUMN_ORDER) map[col] = []
    /* 列里只放**工作项**（有效类型不是归类）：工作项与独立卡都算工作项，
       归类**永远**不进列（Deva-36 第十四批）。老数据缺 `cardType` 时由
       `effectiveCardType` 按有无工作项推断，显式标了归类的卡移空也还是归类。 */
    for (const c of visible) {
      if (isCategory(c, hasChildren(c, catalogCards))) continue
      map[c.column as RendererColumn]?.push(c)
    }
    return map
  }, [visible, catalogCards])

  /**
   * 归类 id → 它的工作项（按 childOrder，缺省回落 seq）。只算归类下的，不管筛选。
   *
   * 从 `projectCards` 建（**不受需求/Bug、草稿开关影响**）：左栏那个 `N/M` 是这张归类
   * 「整体做到哪了」，切需求/Bug 时数字不该跟着跳。展示侧的筛选（`visible`）不影响它。
   */
  const childrenOf = useMemo(() => {
    const map = new Map<string, BoardCard[]>()
    for (const c of projectCards) {
      if (!c.parentId) continue
      const list = map.get(c.parentId)
      if (list) list.push(c)
      else map.set(c.parentId, [c])
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.childOrder ?? a.seq) - (b.childOrder ?? b.seq))
    }
    return map
  }, [projectCards])

  /**
   * 工作项 id → 它所属的归类。卡面 / 详情页头部的「↳ 属于 #7 …」读它。
   *
   * 归类从 `categories`（跨需求/Bug，只按项目过滤）建 —— 归类不跟 kind 筛，所以 Bug 板下的
   * Bug 工作项仍能找到它的需求板归类。以前从 `mine`（按 kind 筛）建：切到 Bug 板时
   * 需求板的归类不在 `mine` 里，工作项的归属链接整条消失（和左栏归类同一条根因）。
   * 找不到归类时（归类已移出项目 / 不是归类）那份 map 里就没有这个键，卡面整行不渲染。
   */
  const parentsOf = useMemo(() => {
    const byId = new Map(categories.map((c) => [c.id, c]))
    const map = new Map<string, BoardCard>()
    for (const c of projectCards) {
      if (!c.parentId) continue
      const p = byId.get(c.parentId)
      if (p) map.set(c.id, p)
    }
    return map
  }, [projectCards, categories])

  /**
   * 「当前在看哪张归类的看板视图」——`null` = 四列看板（不是任何一张归类）。
   *
   * **注意它不等于「左栏高亮的那张归类」**：第十五批起点左栏是进归类**详情页**，
   * 那一步不改这个状态（详情页整屏替换看板，不需要它）；左栏高亮另算，
   * 看的是「详情页打开的是哪张归类」或「归类视图是谁」。见下方 `currentCategoryId`。
   *
   * **选中项被删 / 换项目后自动失效**：`openCategory` 由 `categories` 现查，
   * 卡片列表里没有它时它就是 `undefined`，渲染退回四列。不在 effect 里清状态 ——
   * 那会多一帧「归类视图 + 空标题」。状态本身留着无所谓：同一个 id 又回来时自动恢复。
   */
  const [categoryId, setCategoryId] = useState<string | null>(null)
  /**
   * 主区在看哪一种板：**需求看板**（四列）还是**归类看板**（归类卡片网格）。
   *
   * 第十六批：左栏归类组只能显示「名字 + N/M」，用户要看「都有哪些归类、各自是什么」，
   * 于是主区多这一层视图切换（左栏照旧当导航）。它与 `categoryId` 是两个维度：
   * 还没进具体归类（`categoryId === null`）时才谈得上「看哪种板」；
   * 进了归类视图就该显示那张归类名下的需求，不显示这一行 tab（用户第 6 条验收）。
   */
  const [boardView, setBoardView] = useState<'items' | 'categories'>('items')
  const openCategory = useMemo(
    () => (categoryId ? (categories.find((c) => c.id === categoryId) ?? null) : null),
    [categoryId, categories]
  )

  /**
   * 归类视图里显示的卡：**这张归类名下的全部工作项**（跨需求/Bug，已按筛选过滤）。
   *
   * 与四列视图口径一致（`passFilters` 同一套谓词），但**不按 kind 筛**：归类本身跨板，
   * 切到 Bug 点开一个同时装需求与 Bug 的归类，要能看到它名下所有工作项，而不是「归类可见、点进去只有本类型的几张或空」。
   *
   * 候选底集是 `projectCards` 里带 `parentId === 归类` 的（草稿开关同 `mine`）。
   */
  const categoryItems = useMemo(
    () =>
      openCategory
        ? projectCards.filter(
            (c) =>
              c.parentId === openCategory.id &&
              (settings.showDrafts || !c.draft) &&
              passFilters(c)
          )
        : [],
    [openCategory, projectCards, settings.showDrafts, passFilters]
  )

  /**
   * 这张归类名下**一张工作项都没有**（不分需求 / Bug）。
   *
   * 空视图有两种来路，必须分开说：① 工作项被搜索 / 筛选挡住了（给「清筛选」出路）；
   * ② 这张归类还没拆，一张都没有（要去添加工作项）。
   */
  const openCategoryHasAnyKids = useMemo(
    () => (openCategory ? (childrenOf.get(openCategory.id) ?? []).length > 0 : false),
    [openCategory, childrenOf]
  )

  /**
   * 归类视图喂给列区的卡：这张归类名下、已过筛选的工作项。
   *
   * 与四列视图的 `byColumn` 只在**数据源**上不同（`categoryItems` vs `visible`），
   * 列、卡、拖放、空态全部复用 `BoardWorkspace` 那一套 —— 不另造一份「归类里的列」。
   * 以前主区的归类视图直接拿 `byColumn`：进了归类还是显示全部列的全部卡，
   * 只有面包屑知道自己在归类里。
   */
  const workspaceCards = useMemo(() => {
    if (!openCategory) return byColumn
    const map = {} as Record<RendererColumn, BoardCard[]>
    for (const col of RENDERER_COLUMN_ORDER) map[col] = []
    for (const c of categoryItems) map[c.column as RendererColumn]?.push(c)
    return map
  }, [openCategory, byColumn, categoryItems])

  /**
   * 归类网格里显示的归类：叠加搜索词后的子集。
   * 搜索**只影响展示子集**；左栏与归类的 `N/M` 进度仍按未筛选的归类与工作项算。
   */
  const categoryMatches = useMemo(
    () =>
      categoryQuery.trim() === ''
        ? categories
        : categories.filter((c) => matchesQuery(c, categoryQuery)),
    [categories, categoryQuery]
  )

  /* 空列一律与有卡的列**等宽**，不按「空了几列」分档处理。
   *
   * 这条被绕了三次，记清楚：**空列没有「收窄」这一态**。
   * 空的列和有卡的列同宽，列体里显示淡色列图标 +「暂无卡片」。
   * - 空 1 / 2 / 3 列：都是一样的正常列宽
   * - 四列全空：整块 `.bd__allmt` 空态（在主屏的 `visible.length === 0` 分支里，与本处无关）
   *
   * 曾经的「单列空收成 44px 窄条 + 竖排列名」已彻底删除。原因不是审美：
   * 那个分支让「空列」看起来像另一种列，用户对着截图说的是
   * 「空的应该跟有卡的一样大，空的用空态图标展示」。
   * 列宽只由 `--bd-col-w` 决定，任何空态都不许改它。 */

  const openCard =
    screen?.kind === 'detail' || screen?.kind === 'commit'
      ? cards.find((c) => c.id === screen.cardId)
      : screen?.kind === 'archiveDetail'
        ? (archiveCard ?? undefined)
        : undefined

  const fullDetail = screen?.kind === 'detail' && openCard !== undefined &&
    (detailExpanded || !canInspect || isCategory(openCard, hasChildren(openCard, catalogCards)))
  /* 停在某张卡的详情页，而这张卡被外部 IPC / 另一窗口 / AI 会话结项（或删除）后，
     它会从 `cards` 里消失。等首屏加载完确认找不到时退回列表，避免整屏空白。
     不能在渲染阶段直接 setScreen，所以放到 effect 里。 */
  useEffect(() => {
    if (loading || screen?.kind !== 'detail' || openCard) return
    setScreen(null)
  }, [loading, openCard, screen, setScreen])
  /* 检查栏保留导航，只有完整详情、提交与归档占满主区；与外壳第二列及拖动手柄同步。 */
  const fullWidth =
    fullDetail || screen?.kind === 'archive' ||
    (openCard !== undefined && (screen?.kind === 'commit' || screen?.kind === 'archiveDetail'))
  useEffect(() => {
    onFullWidthChange?.(fullWidth)
  }, [fullWidth, onFullWidthChange])
  /* 离开看板 tab（组件卸载）要复位：否则切到别处后外壳还按「全宽」算第二列。 */
  useEffect(() => () => onFullWidthChange?.(false), [onFullWidthChange])

  /** 进详情前记下滚动位置；返回时还原。
   *
   * `fromParentId` 只在「从归类的工作项里点工作项」时传 —— 见 `BoardScreen` 上那段说明。
   * 从看板列表直接点卡不传，返回回到列表。
   *
   * `tab` 是**这次进入**的落点页签，缺省按卡类型决定：需求落「概览」、归类落「工作项」。
   * 显式指定（不靠 `detailTabOf` 的残留记忆）：否则一张卡先被「点评论数」深链到「评论」、
   * 返回后再点它标题，会因为 Map 里还记着 comments 而错误地又停在「评论」——普通打开必须落默认页签。 */
  const goDetail = (id: string, fromParentId?: string, tab?: BoardCardTab): void => {
    const el = boardRef.current
    scrollRef.current = {
      left: el?.scrollLeft ?? 0,
      cols: [...(el?.querySelectorAll('.bd__colbody__scroller') ?? [])].map((c) => c.scrollTop)
    }
    const target = cards.find((c) => c.id === id)
    const landingTab: BoardCardTab =
      tab ?? (target && isCategory(target, hasChildren(target, catalogCards)) ? 'kids' : 'desc')
    /* 归类里点工作项属于详情内部下钻，保留最初触发详情的那张卡用于最终返回还焦。 */
    if (!fromParentId) rememberDetailTrigger(id)
    setDetailTab(id, landingTab)
    setScreen({ kind: 'detail', cardId: id, fromParentId })
  }
  /* 点卡面「评论数」：打开详情并直达「评论」页签。其余打开路径走 `goDetail` 的默认 tab = desc。 */
  const goDetailComments = (id: string): void => {
    goDetail(id, undefined, 'comments')
  }
  /**
   * 退出归类筛选：回**全部四列**（第二十批）。
   *
   * 两处共用这一个动作：面包屑「‹ 全部看板」、左栏「全部」那一项。
   * 三件事必须一起做 —— 清 `categoryId`、视图回到需求看板（否则 tab 高亮与内容对不上）、
   * 还原滚动位置（`backToBoard` 里做）。少做一样就会留下「看着退出了、其实还在筛」的状态，
   * 那正是上一版打转的原因。
   */
  /**
   * 清掉三个**工作项**筛选（停滞 / 缺失 / 草稿），**搜索词不动**。
   *
   * 只给「切到归类卡片网格」用（第二十一批）。为什么必须清：
   * 那一屏把「更多 ∨」与 FilterPanel 藏了（`hideWorkFilters`），筛选却还在生效 ——
   * 左栏「筛选」小标题上挂着 `筛选 ②` 却没有任何地方可点，切回需求看板时卡还少着，
   * 用户读成「卡丢了」（原话：「切换看板，我发现筛选没有重置，数字还标着呢」）。
   * 搜索词留着：搜归类标题是有意义的，且它写在搜索框里、用户看得见。
   */
  const resetWorkFilters = (): void => {
    setFilters((f) =>
      f.stale === 0 && f.missing === null && !f.drafts ? f : { ...f, stale: 0, missing: null, drafts: false }
    )
  }

  const exitCategoryFilter = (): void => {
    setCategoryId(null)
    setBoardView('items')
    backToBoard()
  }

  const backToBoard = (): void => {
    setScreen(null)
    /* 子屏整页替换看板，看板重新挂载时滚动位置为 0；用记录值还原。
       requestAnimationFrame 等 React 把看板真正画到 DOM 上，否则 scrollLeft/scrollTop 设不进去。 */
    requestAnimationFrame(() => {
      const el = boardRef.current
      if (!el) return
      el.scrollLeft = scrollRef.current.left
      const bodies = [...el.querySelectorAll('.bd__colbody__scroller')]
      scrollRef.current.cols.forEach((v, i) => {
        if (bodies[i]) bodies[i].scrollTop = v
      })
    })
  }

  async function setColumn(cardId: string, column: RendererColumn): Promise<void> {
    /* 设置「拖到实现中时自动确认」开着且拖进末列 → 这次移动直接算认可（`dragged: false`）。
       关掉时 `dragged: true`，卡上出现「手工改列，未确认」并给出确认入口。
       **已取消列不参与这个判定**：它是旁路终点，没有「留在本列确认」这回事，拖进去不该带未确认徽标。
       **注意不要在这里调 `confirmDraft`**：那是「草稿原地转正，列不动」，
       拿它当「认可这次移动」既不会真的改列、语义也串了（上一轮遗留的写法）。 */
    const dragged = isCancelColumn(column) ? false : !(settings.autoConfirm && isLastColumn(column))
    const moved = cards.find((c) => c.id === cardId)
    const fromIdx = moved ? BOARD_COLUMN_ORDER.indexOf(moved.column as BoardColumn) : -1
    const toIdx = BOARD_COLUMN_ORDER.indexOf(column as BoardColumn)
    if (moved && fromIdx >= 0 && toIdx > fromIdx) {
      /* 向前改列先过证据门（#51）：门齐继续普通 setColumn；门缺弹缺口确认，确认后强推。 */
      const outcome = await reviewAdvanceGate({
        deps: { t, dialog, toast, applyWrite },
        cardId,
        to: column as BoardColumn,
        dragged
      })
      if (outcome !== 'proceed') return
    }
    const r = await boardApi().setColumn(cardId, column as BoardColumn, dragged)
    applyWrite(r, 'cf.board.setColumnFailed')
  }

  /* ── 三种「往下走」的动作，语义必须分开 ──
   *
   * | 卡的状态 | 动作 | 列 |
   * | --- | --- | --- |
   * | 草稿（draft） | 确认成立（`confirmDraft`） | **列不动（落待澄清）**：转正只表示「成为真卡」，不是过质量门（推进是 F 卡 / 拖动的事） |
   * | 已成立但被拖过（dragged） | 确认这次改列（`confirmColumn`） | **留在本列**：卡早就成立了，点确认只是认可这次移动 |
   * | 已成立、没被拖过 | 推进到下一列（`advance`） | 前进一列：这是正常流转 |
   *
   * 中间那条是本轮修的问题 1：以前拖过的卡只有一个徽标、没有任何按钮；
   * 如果让它也走 `confirmDraft`，一张拖到「方案确认」的卡点确认会**跳到实现中**——
   * 用户按的是「确认我这次改列」，结果卡又多走一格。所以拖过的卡确认只清 `dragged`。
   */

  /** 草稿转正：清 draft / dragged，**列不动**（`confirmDraft` 的既有语义：转正≠过质量门）。 */
  async function confirmCard(cardId: string): Promise<void> {
    const r = await boardApi().confirmDraft(cardId)
    if (applyWrite(r, 'cf.board.confirmFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.confirmed') })
    }
  }

  /** 拖过的卡：只认可这次改列，列不动。
   *  走 `update({ dragged: false })` 而不是新造一个后端动作——清一个标记不需要新通道。 */
  async function confirmColumn(cardId: string): Promise<void> {
    const r = await boardApi().update({ id: cardId, dragged: false })
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string; message?: string }, 'cf.board.confirmFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.columnConfirmed') })
    }
  }

  /** 正常流转：把卡推进到下一列。末列没有下一列，所以不渲染入口（由调用方判）。 */
  async function advanceCard(cardId: string): Promise<void> {
    const card = cards.find((c) => c.id === cardId)
    const nextCol = card ? nextColumnOf(card.column) : null
    if (!card || !nextCol) return
    /* 推进链只走协议四列（`nextColumnOf` 里 cancel 不在链上，见 board-shared 注释），
       所以这里 next 必是 BoardColumn —— 断言收窄，供 setColumn / COLUMN_LABEL_KEY 使用。 */
    const next = nextCol as BoardColumn
    /*
     * **推进前先记快照**：撤销要还原的是「推之前这张卡长什么样」，
     * 而不是「再换一次列」。区别在三个字段上（理由见主进程 `restoreColumn`）：
     *  - `column` 回原列自不必说；
     *  - `enteredColumnAt` 必须还原 —— 否则停滞天数归零，「在这列待了 12 天」被抹掉；
     *  - `dragged` 必须还原 —— 否则撤销后卡面多一个「手工改列，未确认」徽标。
     * `updatedAt` 不进快照：撤销本身也是一次人为活动，见服务函数里的说明。
     */
    const snapshot = {
      column: card.column,
      ...(card.enteredColumnAt !== undefined ? { enteredColumnAt: card.enteredColumnAt } : {}),
      ...(card.dragged !== undefined ? { dragged: card.dragged } : {})
    }
    /* 卡面推进也先过证据门：缺口弹出逐门说明，强推成功后直接返回（已在 helper 里写板 + 提示）。 */
    const gateOutcome = await reviewAdvanceGate({
      deps: { t, dialog, toast, applyWrite },
      cardId,
      to: next,
      dragged: false
    })
    if (gateOutcome !== 'proceed') return
    const r = await boardApi().setColumn(cardId, next, false)
    /* 手动推进不是「拖拽」，所以 `dragged` 传 false：卡是被正常推下去的，不该带「未确认」标记。 */
    if (!applyWrite(r, 'cf.board.setColumnFailed')) return
    toast.show({
      variant: 'success',
      message: fill(t('cf.board.advanced'), { col: t(COLUMN_LABEL_KEY[next]) }),
      /*
       * **撤销**。有撤销就不需要前置确认：推进是最常做的动作，
       * 每次多一道确认等于每天都多点几十下；而误点之后 8 秒内能干净退回，成本更低。
       *
       * `expectColumn: next` 是安全阀：这 8 秒里用户可能已经又推了一次、或把它拖走了。
       * 此时当前列已不是 `next`，撤销会覆盖掉后来的操作 —— 服务层直接拒绝
       * （`conflict`），这里提示「已经变了、没还原」，**不盲写**。
       */
      action: {
        label: t('cf.undo'),
        onClick: () => {
          void (async () => {
            const u = await boardApi().restoreColumn(cardId, snapshot, next)
            if (u.ok) {
              await reload()
              return
            }
            if (u.reason === 'conflict') {
              /* 不是错误，是「撤销已过期」：用户在这期间改过这张卡。用 warning 而不是 error，
                 并把现状说出来（toast 里不带卡片，说列名已经足够定位）。 */
              toast.show({ variant: 'warning', message: t('cf.board.undoStale') })
              await reload()
              return
            }
            toast.show({ variant: 'error', message: t('cf.board.undoFailed') })
          })()
        }
      }
    })
  }

  /**
   * 移到回收站（软删除）。入口在**卡面右上角 ⋯ 菜单**。
   * 二次确认由 `BoardPane` 自己用 `useDialog().confirm({variant:'danger'})` 弹（`trashCard` 只执行写入）。
   * 成功后带一个撤销 toast（复用 `ToastProvider.action`，与「推进」同一套）。
   */
  async function trashCard(cardId: string): Promise<void> {
    const r = await boardApi().remove(cardId)
    if (!applyWrite(r as { ok: boolean; card?: unknown; reason?: string; message?: string }, 'cf.board.confirmFailed')) return
    /* 退回看板：卡已从列里消失，停在详情页会看到一张「已不存在」的卡。 */
    setScreen(null)
    try {
      const [closed, trash] = await Promise.all([
        boardApi().listClosed(),
        boardApi().listTrash()
      ])
      setArchiveCount(closed.length + trash.length)
    } catch {
      /* 同 reload：角标非关键路径，读失败保持原值。 */
    }
    toast.show({
      variant: 'success',
      message: t('cf.board.movedToTrash'),
      action: {
        label: t('cf.undo'),
        onClick: () => {
          void (async () => {
            const u = await boardApi().restoreDiscarded(cardId)
            if (u.ok) {
              await reload()
              toast.show({ variant: 'success', message: t('cf.board.trashedRestored') })
              return
            }
            toast.show({ variant: 'error', message: t('cf.board.trashRestoreFailed') })
          })()
        }
      }
    })
  }

  /** 已取消列的卡「重新打开」：回收到待澄清（走同一条 setColumn，不另写改列逻辑）。 */
  async function reopenCancelled(cardId: string): Promise<void> {
    const r = await boardApi().setColumn(cardId, 'clarify' as BoardColumn, false)
    if (applyWrite(r, 'cf.board.reopenFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.reopened') })
    }
  }

  /** 卡面 ⋯ → 移到回收站：先二次确认（danger），再走软删除 `trashCard`。 */
  async function trashCardWithConfirm(cardId: string): Promise<void> {
    const ok = await dialog.confirm({
      title: t('cf.board.moveToTrash'),
      message: t('cf.board.trashConfirm'),
      confirmText: t('cf.board.moveToTrash'),
      variant: 'danger'
    })
    if (ok) await trashCard(cardId)
  }

  /** 卡面 ⋯ → 移到已取消：走同一条 `setColumn`（旁路终点列，`setColumn` 里 cancel 不带未确认徽标）。 */
  async function moveCardToCancel(cardId: string): Promise<void> {
    const r = await boardApi().setColumn(cardId, 'cancel' as BoardColumn, false)
    if (applyWrite(r, 'cf.board.setColumnFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.movedToCancel') })
    }
  }

  /**
   * 卡面「结项」按钮 → 打开该卡的结项对话。
   *
   * 结项不再走全屏编辑屏：点按钮 → 主进程 `taskboard:launch-closeout` 建/取这张卡的结项会话
   * → 拿着回传的 `sessionId` 切到那个对话，由会话内的结项卡（`ReqCloseoutCard`）完成四组内容的确认入库。
   *
   * 失败按 `reason` 给提示、不静默（用户点了没反应会以为坏了）：
   * - `no-model`：重试没用——用户得先去设置里选模型，给专门的可操作提示；
   * - 其余（not-found / closed / not-building / discarded / unknown）：通用兜底 `closeoutUnavailable`。
   */
  async function openCloseoutConversation(cardId: string): Promise<void> {
    try {
      const r = await boardApi().launchCloseout(cardId)
      if (r.ok && onOpenSession) {
        onOpenSession(r.sessionId)
        return
      }
      /* `no-model` 是「配置问题」，不是「稍后重试」：直接指向设置里选模型。 */
      if (!r.ok && r.reason === 'no-model') {
        toast.show({ variant: 'error', message: t('cf.board.closeoutNoModel') })
        return
      }
      toast.show({ variant: 'error', message: t('cf.board.closeoutUnavailable') })
    } catch {
      toast.show({ variant: 'error', message: t('cf.board.closeoutUnavailable') })
    }
  }

  /**
   * 加一条评论。`parentId` 有值 = 回复那条（二级评论，服务层会挂到它的一级父）。
   *
   * 回复已解决的一级评论时，服务层会把那条 `resolved` 改回 `false`（「AI 可能标错，
   * 人要能在同一处继续说」），所以这里**只是重新拉一遍卡**，重开效果由数据驱动。
   */
  async function addComment(
    cardId: string,
    body: string,
    parentId?: string,
    blocking?: boolean
  ): Promise<void> {
    const r = await boardApi().addComment(cardId, {
      authorId: userId,
      authorName: t('cf.localUser'),
      body,
      ...(parentId ? { parentId } : {}),
      /* 只在人取消勾选「需要处理」时显式写 `false`；勾着不传，由服务层按「人写默认待处理」补齐。
         回复（二级）不承载 blocking，也不传。 */
      ...(blocking === false ? { blocking: false } : {})
    })
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string; message?: string }, 'cf.board.confirmFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.commentAdded') })
    }
  }

  /** 标记 / 取消标记一条一级评论已解决（二级不承载解决状态，服务层会拒）。 */
  async function resolveComment(cardId: string, commentId: string, resolved: boolean): Promise<void> {
    const r = await boardApi().setCommentResolved(cardId, commentId, resolved)
    applyWrite(r as { ok: boolean; card?: unknown; reason?: string; message?: string }, 'cf.board.confirmFailed')
  }

  /**
   * 切换一条一级评论「待处理 / 记录」（挡不挡「待澄清 → 澄清确认」的门）。
   * 走 `applyWriteAsync`：成功 `reload()` 用返回的卡刷新；失败（含通道抛异常）保留原值并提示。
   */
  async function setCommentBlocking(cardId: string, commentId: string, blocking: boolean): Promise<void> {
    await applyWriteAsync(
      () => boardApi().setCommentBlocking(cardId, commentId, blocking),
      'cf.board.confirmFailed'
    )
  }

  /**
   * 删一条评论 / 撤回认领：两个都搬去了 `board-write-actions.ts`（纯 IPC + 提示，
   * 零本地 state）。这里只把运行环境（t / toast / reload）递过去，不重复实现。
   */
  const writeDeps = { t, toast, reload }

  /**
   * 改工作项状态（未开始 / 进行中 / 已完成 / 已废弃）。入口在**归类详情页的「工作项」页签**每一行。
   *
   * 走 `boardApi().childState`（`{ cardId, state }`）。调用成功后 `reload()` 会重拉全量卡，
   * 而归类进度（已交付 / 已取消 / 总数）是**现算的派生值**（`categoryProgress`），所以左栏、标题条、详情页头部
   * 三处会一起变——不需要在这里手工更新任何一个计数。
   *
   * 拒绝理由照用后端那句（「这张工作项已搁置，先解冻再改状态」），不换成通用文案。
   */
  async function setKidState(kidId: string, state: BoardKidState): Promise<void> {
    await applyWriteAsync(
      () => boardWindowApi().childState({ cardId: kidId, state }),
      'cf.board.kidStateFailed'
    )
  }

  /** 搁置 / 解冻一张工作项。`childState` 不动（「原状态」读它得来，不另存快照）。 */
  async function setKidShelved(kidId: string, shelved: boolean): Promise<void> {
    await applyWriteAsync(
      () => boardWindowApi().childState({ cardId: kidId, shelved }),
      'cf.board.kidStateFailed'
    )
  }

  /**
   * 把一张卡挂到某个归类下（拖进归类视图 = 改 `parentId`）。
   *
   * 成功提示带归类名与卡号，让用户确认「落到了哪儿」；失败用后端那句话
   * （「这张卡自己名下有工作项，不能再挂到别的归类下」这类都说得很具体）。
   *
   * `column` 有值时**先换列、再改归属**：
   * - 顺序不能反。`setColumn` 会拒掉不该发生的移动（草稿卡、归类卡、已结项…），
   *   先改归属再换列的话，列被拒时归属已经写进去了——卡「归了这个归类、却还在原来那一列」，
   *   用户看到的是一句「已归到 #N」+ 卡没动，比直接报错更糟（实测踩过）。
   * - 列换失败就**整件事停下**，用列那句话报错：这一拖是「归到这儿并放到这一列」一个动作，
   *   只做一半不如不做，让用户看清原因再重拖。
   */
  async function assignToCategory(
    cardId: string,
    parentId: string,
    column?: RendererColumn | null
  ): Promise<void> {
    const parent = cards.find((c) => c.id === parentId)
    const moved = cards.find((c) => c.id === cardId)
    if (column && moved && moved.column !== column) {
      const dragged = isCancelColumn(column) ? false : !(settings.autoConfirm && isLastColumn(column))
      const fromIdx = BOARD_COLUMN_ORDER.indexOf(moved.column as BoardColumn)
      const toIdx = BOARD_COLUMN_ORDER.indexOf(column as BoardColumn)
      let proceed = true
      if (fromIdx >= 0 && toIdx > fromIdx) {
        const outcome = await reviewAdvanceGate({
          deps: { t, dialog, toast, applyWrite },
          cardId,
          to: column as BoardColumn,
          dragged
        })
        if (outcome === 'stop') return
        /* 'forced' 已经由 helper 完成改列，后面只剩挂归类；'proceed' 还要走普通 setColumn。 */
        proceed = outcome === 'proceed'
      }
      if (proceed) {
        const ok = await applyWriteAsync(
          () => boardApi().setColumn(cardId, column as BoardColumn, dragged),
          'cf.board.setColumnFailed'
        )
        if (!ok) return
      }
    }
    const ok = await applyWriteAsync(
      () => boardWindowApi().assignChild({ cardId, parentId }),
      'cf.board.assignFailed'
    )
    if (!ok) return
    toast.show({
      variant: 'success',
      message: fill(t('cf.board.assignDone'), {
        seq: String(parent?.seq ?? ''),
        title: parent?.title ?? ''
      })
    })
  }

  /**
   * 把一张工作项**移出归类**（`parentId` 置空 = 变回独立需求）。
   *
   * 与 `assignToCategory` 走同一个接口（`assignChild`），只是 `parentId: null`。
   * **不改 `draft`**：工作项的草稿是从归类继承来的，摘出只表示「不再属于这个归类」，
   * 不是「这张卡成立」——转正是人的动作（`confirmDraft`）。
   * 两个入口都走这里：卡面 ⋯ 菜单、详情页「归属」行的 `×`。
   */
  async function detachFromCategory(cardId: string): Promise<void> {
    const ok = await applyWriteAsync(
      () => boardWindowApi().assignChild({ cardId, parentId: null }),
      'cf.board.detachFailed'
    )
    if (!ok) return
    toast.show({ variant: 'success', message: t('cf.board.detachDone') })
  }

  /**
   * 打开「新建卡」对话框。`forParentId` 非空 = 这次建的是**那张卡的工作项**
   * （详情页标题下「+ 添加工作项」的唯一入口）。
   *
   * 工作项建好后，老数据缺 `cardType` 的归类会被 `effectiveCardType` 按「有工作项」推断成归类：
   * 从列里消失、出现在左栏归类组；显式标了 `cardType` 的卡以字段为准。
   */
  /**
   * 「添加工作项」弹层：目标归类 id。`null` = 关着。
   *
   * 与「新建卡」对话框（`creating` / `creatingParentId`）分开存：两者是两条不同的路径
   * （挂已有的卡 vs 建一张新的），合成一个状态会出现「弹层开着、新建框也开着」。
   */
  const [addingKidFor, setAddingKidFor] = useState<string | null>(null)
  const [addingKidBusy, setAddingKidBusy] = useState(false)

  /**
   * 添加弹层的候选：**当前项目里能挂的卡**。
   *
   * 口径（与看板列表一致，不自创一套）：
   * - 排除归类本身（不能当工作项：协议只准一层）；
   * - 排除目标归类自己；
   * - 排除**已经挂在目标归类下**的卡（`parentId === 目标 id`）—— 再挂一次是空操作，
   *   列出来的唯一效果是让人以为自己漏挂了什么；
   * - 排除已结项的卡（`closedAt`）—— 归档里的东西已经离开流程，挂进来没有意义；
   * - 已属于**别的**归类的**保留**，行尾标「已在 #9」：挂过来就是改归属（`assignChild` 覆盖语义）。
   *
   * 草稿不排除：草稿正是最需要「先归拢、再细化」的那批。搜索/停滞筛选也不参与 ——
   * 那是「我现在在看什么」，不是「哪些卡可以挂」。
   */
  const addKidCandidates = useMemo(() => {
    if (!addingKidFor) return []
    return projectCards
      .filter(
        (c) =>
          !isCategory(c, hasChildren(c, catalogCards)) &&
          c.id !== addingKidFor &&
          c.parentId !== addingKidFor &&
          !c.closedAt
      )
      .sort((a, b) => cardLastAt(b) - cardLastAt(a))
      .map((card) => ({ card, parentSeq: parentsOf.get(card.id)?.seq }))
  }, [addingKidFor, projectCards, catalogCards, parentsOf])

  /**
   * 把选中的卡挂到目标归类下：**逐张** `assignChild`（协议里只有这一个改归属的动作）。
   *
   * 中途某张失败就停下，并把后端那句理由给用户看（`applyWrite` 负责提示）：
   * 已经挂上的那几张是真的挂上了，静默继续会让「添加 5 张」变成「不知道成功了几张」。
   */
  async function attachKids(parentId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return
    setAddingKidBusy(true)
    try {
      for (const id of ids) {
        const ok = await applyWriteAsync(
          () => boardWindowApi().assignChild({ cardId: id, parentId }),
          'cf.board.assignFailed'
        )
        if (!ok) return
      }
      setAddingKidFor(null)
      toast.show({ variant: 'success', message: fill(t('cf.board.catdAddDone'), { n: String(ids.length) }) })
    } finally {
      setAddingKidBusy(false)
    }
  }

  function openCreate(forParentId: string | null = null): void {
    setCreatingParentId(forParentId)
    setCreating(true)
  }

  function closeCreate(): void {
    setCreating(false)
    setCreatingParentId(null)
  }

  /**
   * 解散归类：**逐张把工作项摘出来**，归类卡本身保留（`cardType` 仍是 category，只是空了）。
   *
   * 为什么不在界面里一次批量下发：`assignChild` 是唯一实现（协议里没有「解散」这个动作），
   * 逐张走它才不会造出第二种「改归属」的写法。工作项数量是个位数到十几张，循环调用可以接受；
   * 中途某张失败就停下并把后端那句理由给用户看——**不能默认成功**。
   */
  async function dissolveCategoryWithConfirm(categoryId: string): Promise<void> {
    const cat = categories.find((c) => c.id === categoryId)
    const kids = childrenOf.get(categoryId) ?? []
    /* 空归类是正常状态（有效类型由 `effectiveCardType` 判，不看有没有工作项）；左栏对 0 工作项
       不渲染「解散」入口，这里再挡一次，避免从别处调用时弹一个「解散 0 项」的空确认。 */
    if (!cat || kids.length === 0) return
    const ok = await dialog.confirm({
      title: t('cf.board.dissolveCategory'),
      message: fill(t('cf.board.dissolveConfirm'), { n: String(kids.length) }),
      confirmText: t('cf.board.dissolveCategory')
    })
    if (!ok) return
    for (const kid of kids) {
      const ok = await applyWriteAsync(
        () => boardWindowApi().assignChild({ cardId: kid.id, parentId: null }),
        'cf.board.dissolveFailed'
      )
      if (!ok) return
    }
    toast.show({
      variant: 'success',
      message: fill(t('cf.board.dissolveDone'), { n: String(kids.length) })
    })
  }

  /**
   * 改决策状态（确认 / 驳回 / 重新考虑 / 恢复）。失败弹错，列表由 `reload()` 刷新。
   *  状态类型**从协议取**（`BoardDecision['status']`）：这里曾手抄四值，协议再加第五个时就漏判。 */
  async function setDecisionStatus(
    cardId: string,
    decisionId: string,
    status: BoardDecision['status'],
    supersedes?: string,
    replace?: boolean
  ): Promise<void> {
    /* 第 4 个参数是 `supersedes`（只有 `superseded` 要）；第 6 个是 `replace`（只有「确认带 replaces 的
       候选」要，`false` = 仅采纳新的）。`BoardDecisionStatusInput.replace` 已在 shared 定义、主进程按
       `input.replace !== false` 消费、preload 也已把它塞进 `taskboard:set-decision-status` 的载荷
       （第 5 个 `rejectReason` 这里不填，确认不需要驳回理由）。 */
    const r = await boardApi().setDecisionStatus(cardId, decisionId, status, supersedes, undefined, replace)
    if (r.ok) {
      await reload()
    } else {
      toast.show({ variant: 'error', message: t('cf.board.decisionStatusFailed') })
    }
  }

  /**
   * 驳回一条待确认决策（可带理由）。
   *
   * **一次写**：状态与理由同一个载荷交给 `taskboard:set-decision-status`
   * （preload 的 `setDecisionStatus` 已转发第 5 个参数 `rejectReason`）。
   * 不走「先落状态、再单独补理由」两步——那中间有一个「已驳回但理由空着」的窗口，
   * 用户在这一瞬刷新会看到「用户未说明理由」，而其实他刚写过。
   *
   * `rejected → rejected` 的「补充/修改理由」是另一件事（只改理由、不碰状态，无竞态），
   * 仍走 `setDecisionRejectReason`。
   */
  async function rejectDecision(
    cardId: string,
    decisionId: string,
    rejectReason: string
  ): Promise<void> {
    /* 第 4 个参数是 `supersedes`（只有 `superseded` 才要），驳回不填。 */
    const r = await boardApi().setDecisionStatus(cardId, decisionId, 'rejected', undefined, rejectReason)
    if (r.ok) {
      await reload()
    } else {
      toast.show({ variant: 'error', message: t('cf.board.decisionStatusFailed') })
    }
  }

  /**
   * 补 / 改 / 清驳回理由（`taskboard:set-decision-reject-reason`）。
   *
   * 空串 = 撤回理由（主进程按「去空白后为空 → 删字段」处理，不留空串脏值）。
   * 只用于**已被驳回**的决策：没被驳回的没有「驳回理由」，先驳回再补。
   */
  async function setDecisionRejectReason(
    cardId: string,
    decisionId: string,
    rejectReason: string
  ): Promise<void> {
    const r = await boardApi().setDecisionRejectReason(cardId, decisionId, rejectReason)
    if (r.ok) {
      await reload()
    } else {
      toast.show({ variant: 'error', message: t('cf.board.decisionStatusFailed') })
    }
  }

  /** 改决策层级。改完 `reload()`，退回建议会按新层级重算（它是 `useMemo` 出来的）。 */
  async function setDecisionStage(
    cardId: string,
    decisionId: string,
    stage: 'semantic' | 'scope' | 'detail'
  ): Promise<void> {
    const r = await boardApi().setDecisionStage(cardId, decisionId, stage)
    if (r.ok) {
      await reload()
    } else {
      toast.show({ variant: 'error', message: t('cf.board.decisionStatusFailed') })
    }
  }

  /**
   * 按退回建议退回：**换列 + 写依据**，一次落盘、一次广播。
   *
   * 方案 D11：「回退由 AI 自己执行，但必须先把依据写在评论里——不能悄悄退」。
   * 现在由 `setColumnWithNote` 把「写依据评论 + 换列」合成一步：要么都成、要么都不成，
   * 不会再出现「列没变但有依据」或「有依据但没退」的中间态——那是拆成两次调用时，
   * 两次 persist + 两次广播之间的窗口，别的窗口会读到半成品。
   *
   * 依据内容要让人三个月后看得懂：哪几条决策失效、按什么规则、原文怎么说的。
   */
  async function rollbackBySuggestion(
    cardId: string,
    suggestion: { target: BoardColumn; decisions: BoardDecision[] }
  ): Promise<void> {
    const card = cards.find((c) => c.id === cardId)
    if (!card) return
    const body = rollbackEvidenceBody(suggestion, card.column, t)

    /* 换列 + 写依据评论一次做完（后端合成，无中间窗口）。作者是点退回的人、不是 AI——
       这条评论代表「有人据此让卡退回」。body 为空时后端只换列、不写评论。
       失败时什么都没写（原子），无需 reload。 */
    const r = await boardApi().setColumnWithNote(cardId, suggestion.target, {
      authorId: userId,
      authorName: t('cf.localUser'),
      body
    })
    if (!r.ok) {
      toast.show({ variant: 'error', message: t('cf.board.rollbackFailed') })
      return
    }
    toast.show({ variant: 'success', message: t('cf.board.rollbackDone') })
    await reload()
  }

  /** 进提交详情：按 sha 拉这次提交的文件改动。拉不到就清空（页面会说「没有文件改动」）。 */
  useEffect(() => {
    if (screen?.kind !== 'commit') return
    let alive = true
    const sha = screen.sha
    void boardApi()
      .getCommitFiles(sha)
      .then((files) => {
        /* 卸载/换页后回来的结果不写：否则返回上一页后又被这份数据覆盖。 */
        if (alive) setCommitFiles(files)
      })
      .catch(() => {
        if (alive) setCommitFiles([])
      })
    return () => {
      alive = false
    }
  }, [screen])

  /** 给一次提交加评论。**不套任何格式校验**：这是 CR 式评审意见，写什么由人定。
   *
   * `parentId` 有值 = 二级回复（回复某条提交评论）。传的是被点的那个 id 原样：
   * 指一级还是二级由服务层归一（与卡评论同口径），界面不重复这层判断。
   *
   * 通道分两条：一级评论走 `boardApi().addCommitComment`，二级回复走 `commitReplyChannel()`
   * （只是把入参顺序 `(cardId, sha, parentId, body)` 转成协议的 `(cardId, sha, body, parentId)`）。
   * **两条真机都已接通**（`preload/index.ts` 的 `addCommitComment` 收 4 个参数，含 `parentId`）。
   */
  async function addCommitComment(
    cardId: string,
    sha: string,
    body: string,
    parentId?: string
  ): Promise<void> {
    const reply = parentId ? commitReplyChannel() : null
    if (parentId && !reply) {
      toast.show({ variant: 'error', message: t('cf.board.commitReplyUnavailable') })
      return
    }
    const r = reply
      ? await reply(cardId, sha, parentId as string, body)
      : await boardApi().addCommitComment(cardId, sha, body)
    if (applyWrite(r, 'cf.board.confirmFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.commentAdded') })
    }
  }

  /** 保存详情字段。**不弹成功提示**：这些是改了就存的输入（描述失焦、勾选步骤、加标签），
   *  每敲一次都弹一条会盖满屏幕。失败照常提示——静默失败最糟。 */
  async function saveDetail(cardId: string, patch: BoardCardDetailFields): Promise<void> {
    const r = await boardApi().saveDetail(cardId, patch as Record<string, unknown>)
    if (!r.ok) {
      toast.show({ variant: 'error', message: t('cf.board.detailSaveFailed') })
    }
    void reload()
  }

  /* 「新建卡」对话框：**两屏都可能用到** —— 看板列表点「新建」，或详情页标题下
     点「+ 添加工作项」。抽成一个具名渲染函数给两处共用；只挂在列表分支上的话，
     从详情页点了入口什么都不会出现（实测踩过）。 */
  function renderNewCardDialog(): React.JSX.Element | null {
    if (!creating) return null
    /* 「新建卡」对话框：**两屏都可能用到** —— 看板列表点「新建」，或详情页标题下
       点「+ 添加工作项」。所以抽成一个变量，在两个分支里各渲染一次；
       只挂在列表分支上的话，从详情页点了入口什么都不会出现（实测踩过）。 */
    /* 新建卡只能落在需求或 Bug 之一：「全部」视图下按设置里的默认板取，设成「全部」时回落需求。 */
    const createKind: BoardKind =
      kind === 'all' ? (settings.defaultKind === 'bug' ? 'bug' : 'req') : kind
    return (
      <NewCardDialog
        kind={createKind}
        /* 从归类页进来的「+ 添加工作项」：只可能建工作项，不给类型选择（给了就能造三层）。 */
        fixedType={creatingParentId ? 'item' : undefined}
        onClose={closeCreate}
        onCreate={async (input) => {
          let r: Awaited<ReturnType<ReturnType<typeof boardApi>['create']>>
          try {
            r = await boardApi().create({
              title: input.title,
              kind: input.kind,
              cardType: input.cardType,
              column: 'clarify',
              draft: input.draft,
              creator: { id: userId, name: t('cf.localUser') },
              owner: input.owner ? { id: input.owner, name: input.owner } : undefined,
              /* 当前项目是真实项目时显式归属，避免卡落到默认项目下「建完就消失」。
                 主进程零项目时界面只有虚拟占位 `default`，它不是真实项目 id，
                 传过去会被 `createCard` 按「项目不存在」拒绝，必须省略该字段；
                 省略后由读取侧按 DEFAULT_PROJECT_ID 解释，仍归在默认项目下。 */
              ...(isVirtualDefault ? {} : { projectId: currentProjectId }),
              /* 工作项一次建到位：主进程 `createCard` 允许草稿归类，且工作项 `draft` 跟随归类。
                 不再建完再调 `assignChild`（那条会拒绝草稿归类，草稿归类下新建必失败）。 */
              ...(creatingParentId ? { parentId: creatingParentId } : {})
            })
          } catch {
            toast.show({ variant: 'error', message: t('cf.board.createFailed') })
            return
          }
          const ok = applyWrite(
            r as { ok: boolean; card?: unknown; reason?: string; message?: string },
            'cf.board.createFailed'
          )
          closeCreate()
          /* 建完**直接进详情页**（用户第 2 条）：新建的卡只有标题，
             描述/步骤/截图都要在详情页里补，回看板再自己点进来是多余一步。
             这里读返回的卡 id，不靠 `reload()` 之后再从列表里按标题猜——
             标题可能重名，猜错就进了别人的卡。 */
          const created = (r as { card?: { id?: string } }).card
          /* `write-failed` 时主进程已把卡放进内存并带回来：卡确实建出来了，流程继续走；
             `applyWrite` 已经弹过「未存盘」警告，这里不能再把它当成没创建。 */
          const createdOk =
            ok || ((r as { reason?: string }).reason === 'write-failed' && !!created)
          if (createdOk && created?.id) {
            /* `write-failed` 时 `applyWrite` 只起了异步 `reload()`；先等刷新把带回来的卡放进
               `cards` 再切详情，否则详情 effect 会因暂时查不到这张卡而回落列表。 */
            if ((r as { reason?: string }).reason === 'write-failed') await reload()
            /* 新建的卡必然是草稿（`draft` 默认 true），而草稿可能被设置藏起来。
               先保证它可见，否则用户会「进了详情页，返回却找不到这张卡」。 */
            if (!settings.showDrafts) setFilters((f) => ({ ...f, drafts: false }))
            setScreen({ kind: 'detail', cardId: created.id })
          }
        }}
      />
    )
  }

  /** 卡详情页。抽成具名函数：提交详情页在「提交被解绑」时要退回这里（见上面那条分支）。 */
  function renderDetail(card: BoardCard): React.JSX.Element {
    /* 归档只读态：从「已结项 / 回收站」打开的卡。整屏只读，写操作全部不生效，
       返回落点是归档视图且保持原 tab（不是看板）。 */
    const isArchiveReadOnly = screen?.kind === 'archiveDetail'
    const backFromArchiveDetail = (): void => {
      if (screen?.kind === 'archiveDetail') setScreen({ kind: 'archive', tab: screen.tab })
    }
    /* 返回落点：这张卡是从归类的工作项点进来的，就先回归类（路径与进来时对称）；
       其余情况回看板列表。**不回归类的话工作项等于"回不去"** ——
       工作项不占看板的卡位，列表里根本找不到它。 */
    const backFromDetail = (): void => {
      const parent = screen?.kind === 'detail' ? screen.fromParentId : undefined
      if (parent) setScreen({ kind: 'detail', cardId: parent })
      else backToBoard()
    }
    const categoryCard = isCategory(card, hasChildren(card, catalogCards))
    /* 归档只读详情整屏替换看板，用 main 作为主区地标；普通卡详情仍由 BoardWorkspace 的 main 承载。 */
    const DetailRoot = isArchiveReadOnly ? 'main' : 'div'

    return (
      <>
      <DetailRoot
        className="cf-conv bd bd__detailwrap"
        aria-label={isArchiveReadOnly ? t('cf.board.detailRegion') : undefined}
      >
        <BoardCardDetail
          card={card}
          readOnly={isArchiveReadOnly}
          category={categoryCard}
          onCloseout={isArchiveReadOnly ? undefined : () => void openCloseoutConversation(card.id)}
          /* 草稿卡「确认成立」：详情页也能转正（原先是卡面才有）。归档只读态不给（那里一个字都不许改）。 */
          onConfirm={isArchiveReadOnly ? undefined : (id) => void confirmCard(id)}
          /* 页签按卡记忆：这张卡自己的记录，没看过就给默认「描述」。
             **父子互不影响**：工作项里切到「决策」写的是工作项那条，归类那条不动。 */
          tab={detailTabOf(card.id, Boolean(card.closedAt), categoryCard)}
          onTabChange={(tab) => setDetailTab(card.id, tab)}
          kids={isArchiveReadOnly ? [] : (childrenOf.get(card.id) ?? [])}
          /* 工作项详情头部的「↳ 属于 #7 …」。归档只读态不传：归档视图里归类可能不在，
             给一条点不动的链接不如不给。 */
          parentCard={isArchiveReadOnly ? undefined : parentsOf.get(card.id)}
          /* 归属行的 `×` = 移出归类。归档只读态不给（那里一个字都不许改）。 */
          onDetach={isArchiveReadOnly ? undefined : () => void detachFromCategory(card.id)}
          /* 「+ 添加工作项」只对**归类**出现（Deva-36 第十四批）：
             归类与需求是两种对象，有效类型由 `effectiveCardType` 定 —— 显式标成工作项的卡不会因为「加了工作项」变成归类，
             所以普通需求上不给这个入口（给了会造出一张没有身份的卡）。
             已经属于某张归类的工作项也不给（协议只准一层，那会造出三层）。 */
          onAddChild={
            isArchiveReadOnly || !categoryCard ? undefined : () => setAddingKidFor(card.id)
          }
          /* 「看板视图」：这张归类名下需求的四列过滤视图（第十五批，归类视图降级成它的一个视图）。
             归档只读态不给 —— 归档里的旧归类点进去，上下文是残缺的，不如不给这个出口。
             **0 张工作项也给**：进去是空视图（有空态），比「按钮有时在有时不在」好懂。 */
          onExpand={screen?.kind === 'detail' && !fullDetail ? () => setDetailExpanded(true) : undefined}
          onOpenBoardView={
            isArchiveReadOnly || !categoryCard
              ? undefined
              : () => {
                  setScreen(null)
                  setCategoryId(card.id)
                }
          }
          /* 归类里点工作项：把自己当来路。这样从工作项返回能回到这张归类。 */
          onOpenKid={(kidId) => goDetail(kidId, card.id)}
          /* 工作项行内动作：改状态 / 搁置。归档只读态**不传**——那里一个字都不许改。 */
          onSetKidState={isArchiveReadOnly ? undefined : (kidId, s) => void setKidState(kidId, s)}
          onSetKidShelved={isArchiveReadOnly ? undefined : (kidId, shelved) => void setKidShelved(kidId, shelved)}
          onOpenCommit={(c) => setScreen({ kind: 'commit', cardId: card.id, sha: c.sha })}
          onBack={isArchiveReadOnly ? backFromArchiveDetail : backFromDetail}
          /* 返回键文案**按真实落点写**（第十七批收成三档）：
              归档只读态 → 回归档视图；
              从归类的工作项列表点进来 → 回归类；
              在归类视图里点开的**任何**详情（归类自己，或它的工作项）→ 回那**张归类的视图**
                （`categoryId` 还在，`backFromDetail` 渲染的就是归类视图）。以前这一档按
                `fromParentId` 与 `openCategory.id !== card.id` 分，结果归类详情写成「返回看板」、
                点了却落回归类视图 —— 文案和落点对不上；
              其余（从列里、或从归类看板网格点开）→ 默认「返回看板」。 */
          backLabel={
            isArchiveReadOnly
              ? t('cf.board.backToArchive')
              : screen?.kind === 'detail' && screen.fromParentId
                ? t('cf.board.backToParent')
                : screen?.kind === 'detail' && cancelledView
                  ? t('cf.board.backToCancelled')
                  : screen?.kind === 'detail' && openCategory
                    ? fill(t('cf.board.categoryBackToDetail'), { seq: String(openCategory.seq) })
                    : undefined
          }
          onAddComment={(body, parentId, blocking) => addComment(card.id, body, parentId, blocking)}
          onResolveComment={(commentId, resolved) => resolveComment(card.id, commentId, resolved)}
          onSetBlockingComment={(commentId, blocking) =>
            setCommentBlocking(card.id, commentId, blocking)
          }
          onDeleteComment={(commentId) => removeComment(writeDeps, card.id, commentId)}
          onSaveDetail={(patch) => saveDetail(card.id, patch)}
          /*
           功能点：按 id 局部写（`taskboard:feature-write`）。**走 `applyWrite` 同一个口径**——
           写成功后 `reload()` 拿新快照，写失败按 `cf.board.detailSaveFailed` 提示，
           与描述 / 优先级那些写入口保持一致；不在本处自己另编一套错误文案。
          */
          onFeatureWrite={async (cardId, action) => {
            try {
              const r = await boardApi().features(cardId, action)
              return applyWrite(r, 'cf.board.detailSaveFailed')
            } catch {
              toast.show({ variant: 'error', message: t('cf.board.detailSaveFailed') })
              return false
            }
          }}
          /*
           点「来自对话」/ 认领会话里的会话名 → 真的切到那个对话。
           外壳层传 `onOpenSession` 时走真跳转（`ChatFirstShell.openThread`）；
           没传（如单独渲染本组件、预览态）时退回提示，**不静默什么都不做**——
           用户点了没反应会以为坏了。 */
          onOpenSession={(sid) =>
            onOpenSession
              ? onOpenSession(sid)
              : toast.show({
                  variant: 'success',
                  message: fill(t('cf.board.sessionJump'), { id: sid })
                })
          }
          /* 属性行里就地改状态：与拖拽走同一条 `setColumn`，不另写一份改列逻辑。 */
          onChangeColumn={(col) => void setColumn(card.id, col)}
          onSetDecisionStatus={(id, status, supersedes, replace) => setDecisionStatus(card.id, id, status, supersedes, replace)}
          onSetDecisionStage={(id, stage) => setDecisionStage(card.id, id, stage)}
          onSetDecisionRejectReason={(id, reason) => setDecisionRejectReason(card.id, id, reason)}
          onRejectDecision={(id, reason) => rejectDecision(card.id, id, reason)}
          onRollback={(suggestion) => rollbackBySuggestion(card.id, suggestion)}
          /*
           * 人工指派认领会话：调 `taskboard:claim`（主进程恒按人类身份处理），
           * 成功即关弹层；失败把 message 交给弹层显示（不静默）。
           */
          onClaim={async (sessionId, sessionName) => {
            const r = await boardApi().claim(card.id, sessionId, sessionName)
            if (r.ok) {
              void reload()
              return null
            }
            return r.message ?? t('cf.board.claimFailed')
          }}
          onUnclaim={(sessionId) => unclaimCard(writeDeps, card.id, sessionId)}
        />
      </DetailRoot>
      {/* 「添加工作项」弹层：挂已有的卡。目标归类按 id 现查（弹层开着时列表可能被广播更新）。
          「新建一张工作项」→ 关掉它、走**现有的**新建对话框（不在这里再造一套新建）。 */}
      {addingKidFor !== null && (
        <BoardAddChildDialog
          open
          categorySeq={projectCards.find((c) => c.id === addingKidFor)?.seq ?? 0}
          candidates={addKidCandidates}
          busy={addingKidBusy}
          onClose={() => setAddingKidFor(null)}
          onConfirm={(ids) => void attachKids(addingKidFor, ids)}
          onCreateNew={() => {
            const parent = addingKidFor
            setAddingKidFor(null)
            openCreate(parent)
          }}
        />
      )}
    </>
    )
  }

  /* ── 子屏：都是整页替换看板。
     看板设置不在其中——它是产品设置弹窗里的一个分区（`SettingsPane.tsx` 的 nav）。 */
  if (screen?.kind === 'archive') {
    return (
      <BoardArchive
        initialTab={screen.tab ?? 'closed'}
        onBack={() => setScreen(null)}
        onChanged={() => void reload()}
        onOpenCard={async (id, tab) => {
          /* 归档卡的完整内容不在看板列表里：单独按 id 取全量卡（含描述/工作项/决策/提交/评论），
             取到再进只读详情。取不到就什么都不做（用户可再点一次）。 */
          rememberDetailTrigger(id)
          const full = await boardApi().get(id)
          if (full) {
            setArchiveCard(full)
            setScreen({ kind: 'archiveDetail', cardId: id, tab })
          }
        }}
      />
    )
  }
  /* 归档只读详情：`archiveCard` 由上面的 `onOpenCard` 取好；若尚未就绪（极短一帧）先渲染空，
     不闪回看板。 */
  if (screen?.kind === 'archiveDetail') {
    return openCard ? renderDetail(openCard) : <main className="cf-conv bd" />
  }
  if (screen?.kind === 'commit' && openCard) {
    const commit = (openCard.commits ?? []).find((c) => c.sha === screen.sha)
    /* 提交被解绑后还停在详情页（比如另一个窗口删了）：**在 effect 里**退回卡详情，
       不在渲染里 setState（那会在 render 阶段改到上级，React 会报
       「Cannot update a component while rendering a different component」）。
       这一帧先渲染卡详情，下一帧 effect 把 screen 换回 detail。 */
    if (!commit) return renderDetail(openCard)
    return (
      <BoardCommitDetail
        commit={commit}
        files={commitFiles}
        comments={commit.comments ?? []}
        onBack={() => setScreen({ kind: 'detail', cardId: openCard.id })}
        onAddComment={(body) => addCommitComment(openCard.id, commit.sha, body)}
        /* 二级回复：通道取不到（真机目前就是这样）时**整个不传**，
           界面据 `undefined` 不给「回复」按钮，而不是给一个点了报错的死按钮。 */
        onAddReply={
          commitReplyChannel()
            ? (parentId, body) => addCommitComment(openCard.id, commit.sha, body, parentId)
            : undefined
        }
      />
    )
  }
  /* 详情停留期间卡被外部结项 / 丢弃（另一窗口、AI 会话或广播）时，列表里已经没有它。
     这里不再渲染空 `<main>`，直接落回看板；effect 负责把受控 screen 清成 null。 */

  return (
    <>
      {!fullWidth && <BoardSidebar
        projects={projects}
        currentProjectId={currentProjectId}
        onPickProject={pickProject}
        onProjectsChanged={() => void reloadProjects()}
        onManageProjects={() => setManagingProjects(true)}
        view={openCategory ? 'items' : boardView}
        onPickView={(next) => {
          setCategoryId(null)
          setBoardView(next)
          if (next === 'categories') resetWorkFilters()
        }}
        archiveCount={archiveCount}
        onOpenArchive={() => setScreen({ kind: 'archive', tab: 'closed' })}
        categories={categories.map((c) => ({
          id: c.id,
          seq: c.seq,
          title: c.title,
          closedAt: c.closedAt ?? null,
          ...categoryStatus(childrenOf.get(c.id) ?? [], { closed: c.closedAt != null })
        }))}
        currentCategoryId={openCategory?.id ?? null}
        onPickCategory={(id) => setCategoryId(id)}
        onDropCard={(cardId, categoryId) => void assignToCategory(cardId, categoryId)}
        onDissolveCategory={(id) => void dissolveCategoryWithConfirm(id)}
        onTrashCategory={(id) => void trashCardWithConfirm(id)}
        collapsed={sideCollapsed}
        itemCount={mine.filter((c) => !isCategory(c, hasChildren(c, catalogCards)) && c.column !== 'cancel').length}
      />}
      <BoardWorkspace
        workspaceRef={workspaceRef}
        view={openCategory ? 'items' : boardView}
        kind={kind}
        onPickKind={(next) => { pickKind(next); setFilters(EMPTY_FILTERS); setCategoryId(null) }}
        filters={filters}
        onFiltersChange={setFilters}
        categoryQuery={categoryQuery}
        onCategoryQuery={setCategoryQuery}
        showDrafts={settings.showDrafts}
        draftCount={counts.drafts}
        onCreate={() => openCreate()}
        cancelled={cancelledView}
        onCancelledChange={setCancelledView}
        cancelCount={workspaceCards.cancel.length}
        cards={workspaceCards}
        parentsOf={parentsOf}
        actions={{
          onOpen: goDetail,
          onOpenComments: goDetailComments,
          onDraftDragAttempt: () => toast.show({ variant: 'warning', message: t('cf.board.draftCannotDrag') }),
          onConfirm: (id) => void confirmCard(id),
          onConfirmColumn: (id) => void confirmColumn(id),
          onAdvance: (id) => void advanceCard(id),
          onReopen: (id) => void reopenCancelled(id),
          onCloseout: (id) => void openCloseoutConversation(id),
          onTrash: (id) => void trashCardWithConfirm(id),
          onMoveToCancel: (id) => void moveCardToCancel(id),
          onDetach: (id) => void detachFromCategory(id)
        }}
        onSetColumn={(id, column) => void setColumn(id, column)}
        boardRef={boardRef}
        sideCollapsed={sideCollapsed}
        categoryContent={boardView === 'categories' && !openCategory ? (
          <BoardCategoryBoard
            categories={categoryMatches}
            allCategories={categories}
            kidsOf={childrenOf}
            searching={categoryQuery.trim() !== ''}
            query={categoryQuery}
            onQuery={setCategoryQuery}
            onClearQuery={() => setCategoryQuery('')}
            onCreate={() => openCreate()}
            onOpen={goDetail}
          />
        ) : undefined}
        /* 归类视图的两件「上下文」：
           ① 面包屑：**只留返回**（标题与进度交给标题条，同一屏写两遍是噪音）；
           ② 标题条：`#N` + 标题 + 未筛选的 `N/M` + 「归类详情」显式入口。
           进度必须按 `childrenOf`（未筛选）算：搜索时标题条不能从 `1/2` 变成 `1/1`。 */
        context={
          openCategory ? (
            <>
              {/* 面包屑并进标题条：这一屏只留**一行**标题（返回 + `#N` + 标题 + `N/M` + 归类详情）。 */}
              <BoardCategoryHeader
                category={openCategory}
                progress={categoryProgress(childrenOf.get(openCategory.id) ?? [])}
                onOpenDetail={() => goDetail(openCategory.id)}
                onBack={exitCategoryFilter}
              />
              {/* 归类下 0 张要分两种说法：工作项被筛掉了 / 这张归类还没拆。
                  空态不只放一行淡字：整块补齐图标、说明与清筛选出路，和主看板空态同形。 */}
              {!loading && !loadError && categoryItems.length === 0 && (
                <div className="bd__allmt" role="status">
                  <Layers className="bd__allmticon" size={28} strokeWidth={1.5} aria-hidden />
                  <p className="cf-empty">
                    {openCategoryHasAnyKids
                      ? t('cf.board.categoryEmpty')
                      : t('cf.board.categoryNoKidsHint')}
                  </p>
                  {openCategoryHasAnyKids && (
                    <>
                      <p className="bd-workspace__emptyhint">{t('cf.board.emptyFilterHint')}</p>
                      <div className="bd__allmtacts">
                        <button
                          type="button"
                          className="btn btn--sm"
                          onClick={() => setFilters(EMPTY_FILTERS)}
                        >
                          {t(Number(filters.stale > 0) + Number(filters.missing !== null) + Number(filters.drafts) > 0
                            ? 'cf.board.clearFilters'
                            : 'cf.board.clearSearch')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          ) : undefined
        }
        contextEmpty={
          Boolean(openCategory) && !loading && !loadError && categoryItems.length === 0
        }
        fullDetail={fullDetail}
        detail={screen?.kind === 'detail' && openCard ? renderDetail(openCard) : undefined}
        selectedId={screen?.kind === 'detail' && openCard ? screen.cardId : undefined}
        loadError={loadError ? t('cf.board.loadFailed') : null}
        loading={loading}
        onReload={() => void reload()}
        writeBanner={
          writeFailure ? (
            <BoardWriteBanner failure={writeFailure} onReloaded={clearWriteFailure} />
          ) : null
        }
        onCloseInspection={() => setScreen(null)}
      />

      {managingProjects && (
        <BoardProjectManage
          projects={projects}
          currentId={currentProjectId}
          cards={cards.map((c) => ({ projectId: (c as { projectId?: string }).projectId }))}
          onClose={() => setManagingProjects(false)}
          onChanged={() => void reloadProjects()}
        />
      )}

      {renderNewCardDialog()}
    </>
  )
}

/* ============================ 一列 ============================ */
