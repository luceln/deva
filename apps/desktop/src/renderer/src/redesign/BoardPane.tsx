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
/* 整块空态的图标用 `LayoutGrid`（它就是这个看板自己的图标，Rail 里也是它）。
   列内空态的图标在 `board-shared.ts` 的 `COLUMN_EMPTY_ICON` 里，导出名都核实过存在。 */
import { Plus, LayoutGrid } from 'lucide-react'
import type { BoardColumn, BoardKind, BoardDecision } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { useDialog } from '../components/DialogProvider'
import { fill, DragBar } from './shell-common'
import { removeComment, unclaimCard } from './board-write-actions'
import { BoardCardDetail } from './BoardCardDetail'
import type { BoardCardTab } from './BoardCardTabs'
import { BoardSidebar } from './BoardSidebar'
import { BoardProjectManage } from './BoardProjectManage'
import { BoardArchive } from './BoardArchive'
import { useBoardProjects } from './use-board-projects'
import {
  COLUMN_LABEL_KEY,
  RENDERER_COLUMN_ORDER,
  isLastColumn,
  isCancelColumn,
  isStale,
  matchesQuery,
  missingKindOf,
  nextColumnOf,
  rollbackEvidenceBody,
  type MissingKind,
  type RendererColumn
} from './board-shared'
import {
  boardApi,
  commitReplyChannel,
  type BoardCardFull as BoardCard,
  type BoardCardDetailFields,
  type BoardCommitFile
} from './board-api'
import { BoardCommitDetail } from './BoardCommitDetail'
import { BoardColumnView, NewCardDialog } from './BoardColumnView'
import { useBoardSettings, columnWidthCss } from './board-settings'
import './board.css'

/** 主屏之外还有哪几屏。`null` 是主屏本身。
 *  看板设置不在其中：它是产品设置弹窗里的一个分区，不是看板自己的一屏。
 *  **导出**：外壳层要持久化它（切到别的 tab 再切回来时恢复原屏，见 `ChatFirstShell` 的说明）。 */
export type BoardScreen =
  | null
  /**
   * 卡详情。
   *
   * `fromParentId`：**从哪张父卡的子项列表点进来的**。
   * 子卡不是看板上的独立卡片（列表里按 `parentId` 分流，见 `childrenOf`），
   * 所以从子卡返回时回到看板列表，用户就「回不到需求项」了——它本来就不在列表里。
   * 记下来路后，返回先去父卡，再从父卡返回看板，路径和进来时对称。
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
  const [cards, setCards] = useState<BoardCard[]>([])
  /* 归档与回收站的总条目数（已结项 + 回收站），给左栏入口的角标用。
     这两份数据不在 `cards`（看板列）里，所以单独取、单独刷。 */
  const [archiveCount, setArchiveCount] = useState(0)
  /* 从归档打开的只读卡快照。归档卡不在 `cards`（看板列）里——`list()` 过滤了已结项 / 回收站，
     所以打开归档卡时用这份本地快照渲染 `BoardCardDetail`，不依赖看板列表。切走屏 / reload 时清掉。 */
  const [archiveCard, setArchiveCard] = useState<BoardCard | null>(null)
  /*
   * 新建卡落哪块板（「需求」/「Bug」）：初值 `req`，**随后跟随设置里的 `defaultKind`**。
   *
   * 为什么不是 `useState(settings.defaultKind)`：设置是异步到达的（首帧 `settings` 还是
   * `DEFAULT_BOARD_SETTINGS`），用初值取会永远是 `req`——这正是改之前"设置里选了 Bug、
   * 新建卡仍落需求"的根因。所以用下面那个 effect 在设置到达时补一次。
   *
   * 为什么要 `kindPickedRef`：设置到达是异步的，用户可能**先手动点了页签**、设置才回来。
   * 那时若照样跟随，会把他刚选的页签抢走（"我明明点了 Bug，怎么又跳回需求"）。
   * 所以只要用户亲手点过，此后一律不再跟随设置——这是「手动覆盖默认」的正确语义。
   */
  const [kind, setKind] = useState<BoardKind>('req')
  /* 用户是否亲手切过页签。ref 而不是 state：它只影响"要不要跟随"这一刻的判断，
     不该引起重渲染；而且 effect 里读 state 会拿到闭包里的旧值。 */
  const kindPickedRef = useRef(false)
  /* 页签的"用户点击"入口：两侧（左栏换板）都走这里，保证标记不漏。 */
  const pickKind = useCallback((k: BoardKind) => {
    kindPickedRef.current = true
    setKind(k)
  }, [])
  const [filters, setFilters] = useState<BoardFilters>(EMPTY_FILTERS)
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
  const [creating, setCreating] = useState(false)

  /* 已展开子卡的父卡 id 集合。
     **为什么放在这一层**：展开态是每张父卡各自的，且「切到详情再回来」要保住
     （07 出屏的验收项之一）。放在 `BoardColumnView` 会随列重渲染丢失。
     用 Set 而不是 Map：这里只关心开/关，不关心顺序。 */
  const [openKids, setOpenKids] = useState<Set<string>>(() => new Set())
  /* ── 详情页页签：**按卡各自记忆**（`Map<cardId, tab>`）─────────────────
   *
   * 为什么放在这一层：从卡详情进「提交详情」（`screen.kind === 'commit'`）时
   * `BoardCardDetail` 会被卸载、返回时是重新挂载。记忆放在它内部就丢了，
   * 用户「停在提交 → 看一条 → 返回」会退回「描述」。`BoardPane` 跨 screen 常驻，放这里才留得住。
   *
   * 为什么是 Map 而不是一个 `lastTab` 变量：**每张卡各自独立**。
   * 父卡停在「子项」→ 进子卡 → 子卡里切到「决策」→ 返回父卡，父卡必须仍是「子项」。
   * 单变量会被子卡的切换覆盖，正是要防的串卡。Map 的键就是 cardId，父子天然隔离。
   *
   * ## 为什么不改成「tab 挂在 `screen` 上」（历史栈语义）
   * 那样语义更精确（返回恢复的是「进入前那一屏」，而非「这张卡最新状态」），
   * 也更贴 Baymard 的「每个感知为新页面的视图各记一条历史」。但 `BoardScreen` 是与
   * 外壳层共用的契约（`ChatFirstShell` 传 `screen={boardScreen}`），要改它就得同时给
   * `detail.fromParentTab` / `commit.fromTab` 加字段，并逐个改 `goDetail`、`backFromDetail`、
   * `onOpenCommit`、`commit` 返回四处接线。收益只是「同一张卡从不同路径
   * 进入各自恢复」，而用户要的是「子项返回还是子项」——Map 已满足，且改动面小得多。
   *
   * **只放内存，不写 localStorage**：NN/g 的边界是「同一会话内、内容未变」才该恢复位置；
   * 跨重启恢复会让用户「不知道为什么自己在半路」。关窗即丢是刻意的。
   *
   * 用 state 而不是 ref：页签变化要驱动重渲染（详情页是受控的）。
   * 没记录过的卡走下面的 `detailTabOf` 默认给「描述」。 */
  const [detailTabs, setDetailTabs] = useState<Map<string, BoardCardTab>>(() => new Map())
  /* 没记录过的卡：已结项卡默认落「结项」，其余默认「描述」。
     防一条：已重开的卡若还记着「结项」页签——这里再兜一次，避免落到不存在的页签。 */
  const detailTabOf = (cardId: string, closed: boolean): BoardCardTab => {
    const remembered = detailTabs.get(cardId)
    if (remembered === undefined) return closed ? 'closeout' : 'desc'
    if (!closed && remembered === 'closeout') return 'desc'
    return remembered
  }
  const setDetailTab = useCallback((cardId: string, tab: BoardCardTab) => {
    setDetailTabs((prev) => {
      /* 值没变就不换 Map 引用：避免每次点子项 / 提交返回时都多一次重渲染。 */
      if (prev.get(cardId) === tab) return prev
      const next = new Map(prev)
      next.set(cardId, tab)
      return next
    })
  }, [])
  const toggleKids = useCallback((parentId: string) => {
    setOpenKids((prev) => {
      const next = new Set(prev)
      if (next.has(parentId)) next.delete(parentId)
      else next.add(parentId)
      return next
    })
  }, [])

  const reload = useCallback(async () => {
    const list = await boardApi().list()
    setCards(list)
    /* 顺带刷归档角标：已结项 + 回收站，走真通道（`taskboard:closed` / `taskboard:trash`）。
       读失败就保持原值（角标不是关键路径，失败静默——但**不再恒为 0**：通道已接，
       三种情况是真实数量、真实数量、读失败保持旧值）。 */
    try {
      const [closed, trash] = await Promise.all([
        boardApi().listClosed(),
        boardApi().listTrash()
      ])
      setArchiveCount(closed.length + trash.length)
    } catch {
      /* 读失败保持原值，不把角标清零（清零会假装「没有归档卡」）。 */
    }
  }, [])

  useEffect(() => {
    void reload()
    /* 广播带全量卡，直接整体替换（不拼增量）。 */
    return boardApi().onChanged((list) => setCards(list))
  }, [reload])

  /* 离开归档详情屏就丢掉本地卡快照：它只为那一屏服务，留着会在切到别的屏时误用。
     切到非 archiveDetail 的任何屏（含归档列表本身）都清。 */
  useEffect(() => {
    if (screen?.kind !== 'archiveDetail') setArchiveCard(null)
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

  /* 多项目：项目列表与当前选中的项目。
     ⚠️ 主进程的项目读写**还没实现**（协议类型本轮才补上）。所以这里拿到的
     大概率只有默认项目；接实现是下一步。界面结构先按多项目排好，不然后面还要重排左栏。 */
  const { projects, currentId: currentProjectId, reload: reloadProjects, pick: pickProject } = useBoardProjects()
  const [managingProjects, setManagingProjects] = useState(false)

  /** 边界：开关把草稿藏起来时，正勾着「只看草稿」的用户会被丢在一个恒空的屏上。
   *  这时把这一项取消，否则看起来像看板坏了。 */
  useEffect(() => {
    if (!settings.showDrafts) setFilters((f) => (f.drafts ? { ...f, drafts: false } : f))
  }, [settings.showDrafts])

  /** 把写操作的结果落实到界面：`write-failed` 也要用带回来的卡刷新 + 提示未存盘。 */
  const applyWrite = useCallback(
    (r: { ok: boolean; card?: unknown; reason?: string }, failKey: string): boolean => {
      if (r.ok) {
        void reload()
        return true
      }
      if (r.reason === 'write-failed' && r.card) {
        void reload()
        toast.show({ variant: 'warning', message: t('cf.board.confirmFailed') })
        return true
      }
      toast.show({ variant: 'error', message: t(failKey) })
      return false
    },
    [reload, t, toast]
  )

  /* 基础集合：本板 + 全局「草稿卡是否显示」。
     ⚠️ 子卡（`parentId` 非空）**不算这张板上的卡** —— 它只通过父卡的展开态出现。
     不过滤的话列头计数、整板空态、筛选候选数都会把子卡算进去（「这张板 1 张卡」
     实际是 1 张父卡 + 4 块子卡，读起来就是错的）。 */
  const mine = useMemo(
    () =>
      cards.filter(
        (c) =>
          c.kind === kind &&
          !c.parentId &&
          (settings.showDrafts || !c.draft) &&
          /* **按当前项目过滤**：`list()` 返回全部项目的卡，不过滤的话切项目列表不变。
             协议约定：卡没有 `projectId` 就当默认项目（见 `board.ts` 的 `cardsOfProject`）。 */
          (c.projectId ?? 'default') === currentProjectId
      ),
    [cards, kind, settings.showDrafts, currentProjectId]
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

  /* 四个维度叠加筛。顺序无所谓（都是纯谓词），但按「先粗后细」写便于读。 */
  const visible = useMemo(
    () =>
      mine.filter((c) => {
        if (filters.drafts && !c.draft) return false
        if (filters.missing && missingKindOf(c) !== filters.missing) return false
        if (filters.stale > 0 && !isStale(c, now, filters.stale)) return false
        return matchesQuery(c, filters.query)
      }),
    [mine, filters, now]
  )

  /** 有任何筛选条件生效时为真——决定空态说「这个筛选下没有」还是「这张板还没有卡」。 */
  const filtering =
    filters.drafts || filters.missing !== null || filters.stale > 0 || filters.query.trim() !== ''

  const byColumn = useMemo(() => {
    const map = {} as Record<RendererColumn, BoardCard[]>
    for (const col of RENDERER_COLUMN_ORDER) map[col] = []
    /* ⚠️ 子卡**不进列分组**（B1）。`visible` 里同时有父子，直接按 card.column push
       会让子卡散到各列、父卡下面根本没有它们。这里按 parentId 分流：
       只把父卡（parentId 为空）放进列，子卡另外建索引挂给父卡。
       注意 `visible` 本身**不能**过滤掉子卡 —— 子卡的搜索/筛选要作用于父卡的展开态。 */
    for (const c of visible) if (!c.parentId) map[c.column as RendererColumn]?.push(c)
    return map
  }, [visible])

  /** 父卡 id → 它的子卡（按 childOrder，缺省回落 seq）。只算父卡下的，不管筛选。 */
  const childrenOf = useMemo(() => {
    const map = new Map<string, BoardCard[]>()
    for (const c of cards) {
      if (!c.parentId) continue
      const list = map.get(c.parentId)
      if (list) list.push(c)
      else map.set(c.parentId, [c])
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.childOrder ?? a.seq) - (b.childOrder ?? b.seq))
    }
    return map
  }, [cards])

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

  /* 这三屏整页替换看板、自己不占第二列（见 `renderDetail` 的 `.bd` 跨列）。上报给外壳：
     `--cf-side` 归零、拖侧栏手柄卸下。依赖 `openCard` 是因为卡被删后屏会退回看板列表，
     那一刻已经不是全宽了。归档视图同样整页替换（无 openCard），单列进 `fullWidth`。 */
  const fullWidth =
    screen?.kind === 'archive' ||
    (openCard !== undefined &&
      (screen?.kind === 'detail' ||
        screen?.kind === 'commit' ||
        screen?.kind === 'archiveDetail'))
  useEffect(() => {
    onFullWidthChange?.(fullWidth)
  }, [fullWidth, onFullWidthChange])
  /* 离开看板 tab（组件卸载）要复位：否则切到别处后外壳还按「全宽」算第二列。 */
  useEffect(() => () => onFullWidthChange?.(false), [onFullWidthChange])

  /** 进详情前记下滚动位置；返回时还原。
   *
   * `fromParentId` 只在「从父卡的子项里点子卡」时传 —— 见 `BoardScreen` 上那段说明。
   * 从看板列表直接点卡不传，返回回到列表。
   *
   * `tab` 是**这次进入**的落点页签，默认「描述」。显式指定（不靠 `detailTabOf` 的残留记忆）：
   * 否则一张卡先被「点评论数」深链到「评论」、返回后再点它标题，会因为 Map 里还记着 comments
   * 而错误地又停在「评论」——普通打开必须落默认页签。 */
  const goDetail = (id: string, fromParentId?: string, tab: BoardCardTab = 'desc'): void => {
    const el = boardRef.current
    scrollRef.current = {
      left: el?.scrollLeft ?? 0,
      cols: [...(el?.querySelectorAll('.bd__colbody__scroller') ?? [])].map((c) => c.scrollTop)
    }
    setDetailTab(id, tab)
    setScreen({ kind: 'detail', cardId: id, fromParentId })
  }
  /* 点卡面「评论数」：打开详情并直达「评论」页签。其余打开路径走 `goDetail` 的默认 tab = desc。 */
  const goDetailComments = (id: string): void => {
    goDetail(id, undefined, 'comments')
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
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')) {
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
    if (!applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')) return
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
  async function addComment(cardId: string, body: string, parentId?: string): Promise<void> {
    const r = await boardApi().addComment(cardId, {
      authorId: userId,
      authorName: t('cf.localUser'),
      body,
      ...(parentId ? { parentId } : {})
    })
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.commentAdded') })
    }
  }

  /** 标记 / 取消标记一条一级评论已解决（二级不承载解决状态，服务层会拒）。 */
  async function resolveComment(cardId: string, commentId: string, resolved: boolean): Promise<void> {
    const r = await boardApi().setCommentResolved(cardId, commentId, resolved)
    applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')
  }

  /**
   * 删一条评论 / 撤回认领：两个都搬去了 `board-write-actions.ts`（纯 IPC + 提示，
   * 零本地 state）。这里只把运行环境（t / toast / reload）递过去，不重复实现。
   */
  const writeDeps = { t, toast, reload }

  /** 改决策状态（确认 / 驳回 / 重新考虑 / 恢复）。失败弹错，列表由 `reload()` 刷新。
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

  /** 卡详情页。抽成具名函数：提交详情页在「提交被解绑」时要退回这里（见上面那条分支）。 */
  function renderDetail(card: BoardCard): React.JSX.Element {
    /* 归档只读态：从「已结项 / 回收站」打开的卡。整屏只读，写操作全部不生效，
       返回落点是归档视图且保持原 tab（不是看板）。 */
    const isArchiveReadOnly = screen?.kind === 'archiveDetail'
    const backFromArchiveDetail = (): void => {
      if (screen?.kind === 'archiveDetail') setScreen({ kind: 'archive', tab: screen.tab })
    }
    /* 返回落点：这张卡是从父卡的子项点进来的，就先回父卡（路径与进来时对称）；
       其余情况回看板列表。**不回父卡的话子卡等于"回不去"** ——
       子卡不占看板的卡位，列表里根本找不到它。 */
    const backFromDetail = (): void => {
      const parent = screen?.kind === 'detail' ? screen.fromParentId : undefined
      if (parent) setScreen({ kind: 'detail', cardId: parent })
      else backToBoard()
    }
    return (
      <main className="cf-conv bd">
        <BoardCardDetail
          card={card}
          readOnly={isArchiveReadOnly}
          /* 页签按卡记忆：这张卡自己的记录，没看过就给默认「描述」。
             **父子互不影响**：子卡里切到「决策」写的是子卡那条，父卡那条不动。 */
          tab={detailTabOf(card.id, Boolean(card.closedAt))}
          onTabChange={(tab) => setDetailTab(card.id, tab)}
          kids={isArchiveReadOnly ? [] : (childrenOf.get(card.id) ?? [])}
          /* 父卡里点子卡：把自己当来路。这样从子卡返回能回到这张父卡。 */
          onOpenKid={(kidId) => goDetail(kidId, card.id)}
          onOpenCommit={(c) => setScreen({ kind: 'commit', cardId: card.id, sha: c.sha })}
          onBack={isArchiveReadOnly ? backFromArchiveDetail : backFromDetail}
          /* 从子卡返回时去向是父卡，按钮文案跟着换，不写「返回看板」。
             归档只读态返回归档视图，按钮写「返回归档」。 */
          backLabel={
            isArchiveReadOnly
              ? t('cf.board.backToArchive')
              : screen?.kind === 'detail' && screen.fromParentId
                ? t('cf.board.backToParent')
                : undefined
          }
          onAddComment={(body, parentId) => addComment(card.id, body, parentId)}
          onResolveComment={(commentId, resolved) => resolveComment(card.id, commentId, resolved)}
          onDeleteComment={(commentId) => removeComment(writeDeps, card.id, commentId)}
          onSaveDetail={(patch) => saveDetail(card.id, patch)}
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
      </main>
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
          /* 归档卡的完整内容不在看板列表里：单独按 id 取全量卡（含描述/子项/决策/提交/评论），
             取到再进只读详情。取不到就什么都不做（用户可再点一次）。 */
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
  if (screen?.kind === 'detail' && openCard) return renderDetail(openCard)

  return (
    <>
      {/* 筛选栏占第 2 列（列表列），四列看板占第 3 列（右侧内容）。
          与 TasksPane 一样是「列表 + 内容」两块，不能把两者塞进同一个 aside：
      {/* 左栏：搜索在顶、项目 + 需求/Bug 同排、三组筛选。整块在 `BoardSidebar` 里，
          这里只传数据与回调 —— 与 TasksPane 一样是「列表 + 内容」两块，不能塞进同一个 aside：
          `.cf-side` 只有 300px，四列会被挤没。 */}
      <BoardSidebar
        projects={projects}
        currentProjectId={currentProjectId}
        onPickProject={pickProject}
        onProjectsChanged={reloadProjects}
        onManageProjects={() => setManagingProjects(true)}
        kind={kind}
        onPickKind={(k) => {
          /* 用 `pickKind`（不是裸 `setKind`）：它给 `kindPickedRef` 打标，
             此后设置里的默认值不再抢走用户选的页签。 */
          pickKind(k)
          /* 换板时清掉筛选：筛选结果是针对一块板的，「换了板还带着上一个搜索词」
             最容易让人以为卡丢了。 */
          setFilters(EMPTY_FILTERS)
        }}
        filters={filters}
        onFiltersChange={setFilters}
        showDrafts={settings.showDrafts}
        draftCount={counts.drafts}
        onNewCard={() => setCreating(true)}
        archiveCount={archiveCount}
        onOpenArchive={() => setScreen({ kind: 'archive', tab: 'closed' })}
        collapsed={sideCollapsed}
      />

      <main
        className="cf-conv bd__main"
        /* 列宽由设置驱动，用 CSS 变量传下去，不写行内样式在列元素上。
           `columnWidthCss` 会兜住空串/非法值——直接拼 `${v}px` 会得到 `px`，整条 width 失效。 */
        style={{ ['--bd-col-w' as string]: columnWidthCss(settings.columnWidth) }}
      >
        {/* 顶部窗口拖拽条。**与 `.has-overlay-buttons` 的 40px 让位共用同一块**：
            CSS 里把它绝对定位到 `.cf-conv` 的 padding 区（`top: 0; height: 40px`），
            所以它既不额外占高、又让「让位的那 40px」变成可拖拽的区域。
            看板页修前这块是纯空白且拖不动窗口（其它整页屏都有 `<DragBar/>`，这屏漏了）。 */}
        <DragBar />
        {/* 四列全空是**独立空态**：四列本身都不画（换成一句整块提示 + 一个出路）。
            不是「每列各自收窄」拼出来的结果——空列一律等宽（见 BoardColumnView 的注释），
            四列都空时画出来就是四条等宽空列 + 一句话，仍然占满整屏却没有任何信息。 */}
        {visible.length === 0 ? (
          <div className="bd__allmt">
            {/* 整块空态也配一个淡色图标，与空列的处理保持一致（原来只有一句话，显得空）。
                用 `LayoutGrid`——它就是这个看板自己的图标（Rail 里也是它）。 */}
            <LayoutGrid className="bd__allmticon" size={28} strokeWidth={1.5} aria-hidden />
            <div className="cf-empty">
              {filtering ? t('cf.board.emptyFilter') : t('cf.board.emptyBoard')}
            </div>
            {filtering ? (
              <>
                {/* 筛出 0 张时给一条出路：清掉所有筛选。不写「换哪个筛选能看到几张」——
                    现在有四个可叠加的条件，说清「哪个组合能看到几张」既做不到也读不懂。 */}
                <div className="cf-setrow__note">{t('cf.board.emptyFilterHint')}</div>
                <div className="bd__allmtacts">
                  <button
                    className="btn btn--sm btn--primary"
                    type="button"
                    onClick={() => setFilters(EMPTY_FILTERS)}
                  >
                    {t('cf.board.clearFilters')}
                  </button>
                </div>
              </>
            ) : (
              <button className="btn btn--sm btn--primary" type="button" onClick={() => setCreating(true)}>
                <Plus size={14} />
                {t('cf.board.newCard')}
              </button>
            )}
          </div>
        ) : (
          <div className="bd__cols" ref={boardRef}>
            {RENDERER_COLUMN_ORDER.map((col) => (
              <BoardColumnView
                key={col}
                column={col}
                cards={byColumn[col]}
                childrenOf={childrenOf}
                openKids={openKids}
                onToggleKids={toggleKids}
                onOpen={goDetail}
                onOpenComments={goDetailComments}
                onDraftDragAttempt={() =>
                  toast.show({ variant: 'warning', message: t('cf.board.draftCannotDrag') })
                }
                onDropCard={(id) => void setColumn(id, col)}
                onConfirm={(id) => void confirmCard(id)}
                onConfirmColumn={(id) => void confirmColumn(id)}
                onAdvance={(id) => void advanceCard(id)}
                onReopen={(id) => void reopenCancelled(id)}
                onTrash={(id) => void trashCardWithConfirm(id)}
                onMoveToCancel={(id) => void moveCardToCancel(id)}
                /* 结项**只给末列（实现中）**：`isLastColumn` 判过再传，其余列传 undefined
                   （含已取消列——它是旁路终点，不算末列），卡里按下 `onCloseout` 有无决定渲不渲染。
                   点了直接跳结项对话（`openCloseoutConversation`），不再开全屏结项屏。 */
                onCloseout={
                  isLastColumn(col) ? (id) => void openCloseoutConversation(id) : undefined
                }
              />
            ))}
          </div>
        )}
      </main>

      {managingProjects && (
        <BoardProjectManage
          projects={projects}
          currentId={currentProjectId}
          cards={cards.map((c) => ({ projectId: (c as { projectId?: string }).projectId }))}
          onClose={() => setManagingProjects(false)}
          onChanged={() => void reloadProjects()}
        />
      )}

      {creating && (
        <NewCardDialog
          kind={kind}
          onClose={() => setCreating(false)}
          onCreate={async (input) => {
            const r = await boardApi().create({
              title: input.title,
              kind: input.kind,
              column: 'clarify',
              draft: input.draft,
              creator: { id: userId, name: t('cf.localUser') },
              owner: input.owner ? { id: input.owner, name: input.owner } : undefined,
              /* 明确归属**当前项目**：不传的话主进程 `createCard` 按缺省落到 default，
                 而看板按 `(c.projectId ?? 'default') === currentProjectId` 过滤，
                 于是当前项目非「默认项目」时新建的卡只会在默认项目下冒出来，像「建完就消失」。
                 传 `'default'` 也对——语义就是「归当前项目」，与缺省过滤口径一致。 */
              projectId: currentProjectId
            })
            const ok = applyWrite(
              r as { ok: boolean; card?: unknown; reason?: string },
              'cf.board.confirmFailed'
            )
            setCreating(false)
            /* 建完**直接进详情页**（用户第 2 条）：新建的卡只有标题，
               描述/步骤/截图都要在详情页里补，回看板再自己点进来是多余一步。
               这里读返回的卡 id，不靠 `reload()` 之后再从列表里按标题猜——
               标题可能重名，猜错就进了别人的卡。 */
            const created = (r as { card?: { id?: string } }).card
            if (ok && created?.id) {
              /* 新建的卡必然是草稿（`draft` 默认 true），而草稿可能被设置藏起来。
                 先保证它可见，否则用户会「进了详情页，返回却找不到这张卡」。 */
              if (!settings.showDrafts) setFilters((f) => ({ ...f, drafts: false }))
              setScreen({ kind: 'detail', cardId: created.id })
            }
          }}
        />
      )}
    </>
  )
}

/* ============================ 一列 ============================ */
