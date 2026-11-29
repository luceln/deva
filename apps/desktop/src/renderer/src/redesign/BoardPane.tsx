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
 * 主屏之外的三屏各自一个文件，理由是这个文件已经接近 800 行阈值（AGENTS.md 的硬线）：
 * - `BoardCardDetail.tsx` 卡详情（描述 / 提交 / 评论）
 * - `BoardCloseout.tsx`  结项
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
import { Plus, LayoutGrid, Search } from 'lucide-react'
import type { BoardColumn, BoardKind, BoardDecision } from '../../../shared/board-protocol'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { fill, DragBar } from './shell-common'
import { removeComment, unclaimCard } from './board-write-actions'
import { BoardCardDetail } from './BoardCardDetail'
import { BoardCloseout } from './BoardCloseout'
import {
  COLUMN_LABEL_KEY,
  STALE_THRESHOLDS,
  isLastColumn,
  isStale,
  matchesQuery,
  missingKindOf,
  nextColumnOf,
  rollbackEvidenceBody,
  type MissingKind
} from './board-shared'
import {
  boardApi,
  type BoardCardFull as BoardCard,
  type BoardCardDetailFields,
  type BoardCloseoutValues,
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
  | { kind: 'detail'; cardId: string }
  | { kind: 'closeout'; cardId: string }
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
 * 而搜索 + 停滞 + 缺失天生可以叠加（「搜索里含密钥、且停滞超 7 天、且没写报告」是合理诉求）。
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
}

export function BoardPane({
  userId = 'user',
  onFullWidthChange,
  screen: screenProp,
  onScreenChange,
  onOpenSession
}: BoardPaneProps): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [cards, setCards] = useState<BoardCard[]>([])
  const [kind, setKind] = useState<BoardKind>('req')
  const [filters, setFilters] = useState<BoardFilters>(EMPTY_FILTERS)
  const [screenInner, setScreenInner] = useState<BoardScreen>(null)
  /* 受控优先：外壳层传了 `screen` 就用它（切 tab 不丢），否则用内部状态。 */
  const screen = screenProp !== undefined ? screenProp : screenInner
  const setScreen = onScreenChange ?? setScreenInner
  /* 提交详情页要的文件改动。进页面时按 sha 拉一次——不缓存进 `cards`：
     diff 体积比卡数据大得多，塞进卡对象会让每次广播都拖着它走。 */
  const [commitFiles, setCommitFiles] = useState<BoardCommitFile[]>([])
  /** 详情页返回时要还原的滚动位置。
   *  看板的滚动实际发生在两处：`.bd__cols`（横向，列多时）与每列内部的 `.bd__colbody`（纵向）。
   *  只记容器一个值会「返回后列内还是滚在下面」，所以要按列把纵向位置一起记下来。 */
  const scrollRef = useRef<{ left: number; cols: number[] }>({ left: 0, cols: [] })
  const boardRef = useRef<HTMLDivElement | null>(null)
  const [creating, setCreating] = useState(false)

  const reload = useCallback(async () => {
    const list = await boardApi().list()
    setCards(list)
  }, [])

  useEffect(() => {
    void reload()
    /* 广播带全量卡，直接整体替换（不拼增量）。 */
    return boardApi().onChanged((list) => setCards(list))
  }, [reload])

  /* 设置由 `board-settings.ts` 统一持有：看板主屏与设置弹窗里的看板分区读同一份值，
     在设置里改完关掉弹窗，这里立刻是新值（不需要刷新）。 */
  const { settings } = useBoardSettings()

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

  /* 基础集合：本板 + 全局「草稿卡是否显示」。 */
  const mine = useMemo(
    () => cards.filter((c) => c.kind === kind && (settings.showDrafts || !c.draft)),
    [cards, kind, settings.showDrafts]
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
    const map = {} as Record<BoardColumn, BoardCard[]>
    for (const col of BOARD_COLUMN_ORDER) map[col] = []
    for (const c of visible) map[c.column]?.push(c)
    return map
  }, [visible])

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
    screen?.kind === 'detail' || screen?.kind === 'closeout' || screen?.kind === 'commit'
      ? cards.find((c) => c.id === screen.cardId)
    : undefined

  /* 这三屏整页替换看板、自己不占第二列（见 `renderDetail` 的 `.bd` 跨列）。上报给外壳：
     `--cf-side` 归零、拖侧栏手柄卸下。依赖 `openCard` 是因为卡被删后屏会退回看板列表，
     那一刻已经不是全宽了。 */
  const fullWidth =
    openCard !== undefined &&
    (screen?.kind === 'detail' || screen?.kind === 'closeout' || screen?.kind === 'commit')
  useEffect(() => {
    onFullWidthChange?.(fullWidth)
  }, [fullWidth, onFullWidthChange])
  /* 离开看板 tab（组件卸载）要复位：否则切到别处后外壳还按「全宽」算第二列。 */
  useEffect(() => () => onFullWidthChange?.(false), [onFullWidthChange])

  /** 进详情前记下滚动位置；返回时还原。 */
  const goDetail = (id: string): void => {
    const el = boardRef.current
    scrollRef.current = {
      left: el?.scrollLeft ?? 0,
      cols: [...(el?.querySelectorAll('.bd__colbody') ?? [])].map((c) => c.scrollTop)
    }
    setScreen({ kind: 'detail', cardId: id })
  }
  const backToBoard = (): void => {
    setScreen(null)
    /* 子屏整页替换看板，看板重新挂载时滚动位置为 0；用记录值还原。
       requestAnimationFrame 等 React 把看板真正画到 DOM 上，否则 scrollLeft/scrollTop 设不进去。 */
    requestAnimationFrame(() => {
      const el = boardRef.current
      if (!el) return
      el.scrollLeft = scrollRef.current.left
      const bodies = [...el.querySelectorAll('.bd__colbody')]
      scrollRef.current.cols.forEach((v, i) => {
        if (bodies[i]) bodies[i].scrollTop = v
      })
    })
  }

  async function setColumn(cardId: string, column: BoardColumn): Promise<void> {
    /* 设置「拖到实现中时自动确认」开着且拖进末列 → 这次移动直接算认可（`dragged: false`）。
       关掉时 `dragged: true`，卡上出现「手工改列，未确认」并给出确认入口。
       **注意不要在这里调 `confirmDraft`**：那是「草稿转正 + 前进一列」，
       拿它当「认可这次移动」会把卡又推一格（语义串了，是上一轮遗留的写法）。 */
    const dragged = settings.autoConfirm && isLastColumn(column) ? false : true
    const r = await boardApi().setColumn(cardId, column, dragged)
    applyWrite(r, 'cf.board.setColumnFailed')
  }

  /* ── 三种「往下走」的动作，语义必须分开 ──
   *
   * | 卡的状态 | 动作 | 列 |
   * | --- | --- | --- |
   * | 草稿（draft） | 确认成立（`confirmDraft`） | **前进一列**：草稿的意思是「还没想清，先记下」，成立才进流程 |
   * | 已成立但被拖过（dragged） | 确认这次改列（`confirmColumn`） | **留在本列**：卡早就成立了，点确认只是认可这次移动 |
   * | 已成立、没被拖过 | 推进到下一列（`advance`） | 前进一列：这是正常流转 |
   *
   * 中间那条是本轮修的问题 1：以前拖过的卡只有一个徽标、没有任何按钮；
   * 如果让它也走 `confirmDraft`，一张拖到「方案确认」的卡点确认会**跳到实现中**——
   * 用户按的是「确认我这次改列」，结果卡又多走一格。所以拖过的卡确认只清 `dragged`。
   */

  /** 草稿转正：清 draft / dragged，并前进一列（`confirmDraft` 的既有语义）。 */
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
    const next = card ? nextColumnOf(card.column) : null
    if (!card || !next) return
    const r = await boardApi().setColumn(cardId, next, false)
    /* 手动推进不是「拖拽」，所以 `dragged` 传 false：卡是被正常推下去的，不该带「未确认」标记。 */
    if (applyWrite(r, 'cf.board.setColumnFailed')) {
      toast.show({
        variant: 'success',
        message: fill(t('cf.board.advanced'), { col: t(COLUMN_LABEL_KEY[next]) })
      })
    }
  }

  async function discardDraft(cardId: string): Promise<void> {
    const r = await boardApi().remove(cardId)
    applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')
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

  /** 改决策状态（确认 / 否掉）。失败弹错，列表由 `reload()` 刷新。 */
  async function setDecisionStatus(
    cardId: string,
    decisionId: string,
    status: 'proposed' | 'confirmed' | 'superseded'
  ): Promise<void> {
    const r = await boardApi().setDecisionStatus(cardId, decisionId, status)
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
   * 按退回建议退回：**换列 + 写依据**，两件事一次做完。
   *
   * ## 为什么必须先写依据再换列
   *
   * 方案 D11：「回退由 AI 自己执行，但必须先把依据写在评论里——不能悄悄退」。
   * 顺序反了的话，换列成功、评论写失败，就会留下一张「位置变了但不知道谁让它变的」卡——
   * 那正是这条规则要消灭的状态。所以这里：先写评论，写成了才换列。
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

    const wrote = await boardApi().addComment(cardId, {
      authorId: userId,
      authorName: t('cf.localUser'),
      body,
      /* 标成系统留痕：这条不是人写的三段报告，不该被评论区的缺段校验挂警告。 */
      systemNote: 'rollback'
    })
    if (!wrote.ok) {
      toast.show({ variant: 'error', message: t('cf.board.rollbackFailed') })
      return
    }

    /* 依据写成了才动卡。回退是**往回跨格**（方案 D13：「往回可以跨格，往前只能一格」），
       所以直接 `setColumn` 到目标列，不走 `advanceCard` 那一格一格的路。 */
    const moved = await boardApi().setColumn(cardId, suggestion.target, false)
    if (!moved.ok) {
      /* 评论已经在库里了，这里只报「卡没退成」。别删那条评论：依据本身是真的，
         删掉反而丢掉「有人试过退回」的痕迹。 */
      toast.show({ variant: 'error', message: t('cf.board.rollbackFailed') })
      await reload()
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

  /** 给一次提交加评论。**不套三段校验**：这是 CR 式评审意见，不是结构化报告。 */
  async function addCommitComment(cardId: string, sha: string, body: string): Promise<void> {
    const r = await boardApi().addCommitComment(cardId, sha, body)
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.confirmFailed')) {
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

  async function closeout(cardId: string, values: BoardCloseoutValues): Promise<void> {
    const r = await boardApi().closeout(cardId, values)
    if (applyWrite(r as { ok: boolean; card?: unknown; reason?: string }, 'cf.board.closeoutFailed')) {
      toast.show({ variant: 'success', message: t('cf.board.closeoutDone') })
      backToBoard()
    }
  }

  /** 卡详情页。抽成具名函数：提交详情页在「提交被解绑」时要退回这里（见上面那条分支）。 */
  function renderDetail(card: BoardCard): React.JSX.Element {
    return (
      <main className="cf-conv bd">
        <BoardCardDetail
          card={card}
          onOpenCommit={(c) => setScreen({ kind: 'commit', cardId: card.id, sha: c.sha })}
          onBack={backToBoard}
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
          /* 只有最后一列（实现中）的卡能结项；其他列传 undefined，按钮不渲染。
             用 `isLastColumn` 而不是写死 `'building'`：列序将来变了这里不会悄悄错。

             **⚠️ 详情页已删掉决断区（用户拍板「详情页只读」），`BoardCardDetail`
             不再接收 `onCloseout`。这个判断暂时没有消费方 —— 结项入口目前从界面上消失了
             （卡面也没有结项入口）。已在交付报告里提出，等确认后决定结项入口放哪。 */
          /* 属性行里就地改状态：与拖拽走同一条 `setColumn`，不另写一份改列逻辑。 */
          onChangeColumn={(col) => void setColumn(card.id, col)}
          onSetDecisionStatus={(id, status) => setDecisionStatus(card.id, id, status)}
          onSetDecisionStage={(id, stage) => setDecisionStage(card.id, id, stage)}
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
  if (screen?.kind === 'closeout' && openCard) {
    return (
      <BoardCloseout
        card={openCard}
        onBack={() => setScreen({ kind: 'detail', cardId: openCard.id })}
        onSubmit={(values) => closeout(openCard.id, values)}
      />
    )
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
      />
    )
  }
  if (screen?.kind === 'detail' && openCard) return renderDetail(openCard)

  return (
    <>
      {/* 筛选栏占第 2 列（列表列），四列看板占第 3 列（右侧内容）。
          与 TasksPane 一样是「列表 + 内容」两块，不能把两者塞进同一个 aside：
          .cf-side 只有 300px，四列会被挤没。 */}
      <aside className="cf-rail bd__left">
        <div className="bd__top">
          <div className="bd__title">{t('cf.board.title')}</div>
          {/* 需求 / Bug 两个入口，共用四列。用产品现成的 .cf-seg 分段控件。 */}
          <div className="cf-seg bd__seg" role="radiogroup" aria-label={t('cf.board.title')}>
            {(['req', 'bug'] as BoardKind[]).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                className={`cf-seg__opt${kind === k ? ' is-on' : ''}`}
                onClick={() => {
                  setKind(k)
                  /* 换板时清掉筛选：筛选结果是针对一块板的，「换了板还带着上一个搜索词」
                     最容易让人以为卡丢了。 */
                  setFilters(EMPTY_FILTERS)
                }}
              >
                {k === 'req' ? t('cf.board.subReq') : t('cf.board.subBug')}
              </button>
            ))}
          </div>
        </div>
        <button className="btn btn--sm bd__new" type="button" onClick={() => setCreating(true)}>
          <Plus size={14} />
          {t('cf.board.newCard')}
        </button>

        {/* 筛选：搜索 + 停滞 + 缺失 + 草稿，四个维度**可叠加**（见 BoardFilters 的注释）。
            原「我负责的 / 我创建的」已按用户决定删除，owner 也不再显示在卡面上。 */}
        <div className="bd__filters">
          <div className="bd__search">
            <Search size={13} aria-hidden />
            <input
              className="cf-input"
              type="search"
              value={filters.query}
              placeholder={t('cf.board.searchPlaceholder')}
              onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
            />
          </div>

          {/* 停滞：不筛 / 超 7 天 / 超 14 天 / 超 30 天。按「进入当前列的天数」算。 */}
          <div className="bd__filtergroup">
            <div className="bd__filterlabel">{t('cf.board.filterStale')}</div>
            <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterStale')}>
              <button
                type="button"
                role="radio"
                aria-checked={filters.stale === 0}
                className={`cf-seg__opt${filters.stale === 0 ? ' is-on' : ''}`}
                onClick={() => setFilters((f) => ({ ...f, stale: 0 }))}
              >
                {t('cf.board.staleNone')}
              </button>
              {STALE_THRESHOLDS.map((d) => (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={filters.stale === d}
                  className={`cf-seg__opt${filters.stale === d ? ' is-on' : ''}`}
                  onClick={() => setFilters((f) => ({ ...f, stale: d }))}
                >
                  {fill(t('cf.board.staleOver'), { n: String(d) })}
                </button>
              ))}
            </div>
          </div>

          {/* 缺失：未写合规报告。不勾就是不筛。 */}
          <div className="bd__filtergroup">
            <div className="bd__filterlabel">{t('cf.board.filterMissing')}</div>
            <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterMissing')}>
              {(
                [
                  [null, 'cf.board.missingNone'],
                  ['noReport', 'cf.board.missingNoReport']
                ] as Array<[MissingKind | null, string]>
              ).map(([k, labelKey]) => (
                <button
                  key={String(k)}
                  type="button"
                  role="radio"
                  aria-checked={filters.missing === k}
                  className={`cf-seg__opt${filters.missing === k ? ' is-on' : ''}`}
                  onClick={() => setFilters((f) => ({ ...f, missing: k }))}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>

          {/* 草稿：保留原筛选项。关掉「显示草稿卡」时整项不出现——
              草稿已经不在看板上，留一个恒为 0 的筛选项只会让人以为「草稿还在，只是没显示」。 */}
          {settings.showDrafts && (
            <button
              type="button"
              className={`bd__filter${filters.drafts ? ' is-on' : ''}`}
              onClick={() => setFilters((f) => ({ ...f, drafts: !f.drafts }))}
            >
              <span>{t('cf.board.filterDrafts')}</span>
              <span className="cf-badge">{counts.drafts}</span>
            </button>
          )}
        </div>
      </aside>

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
            {BOARD_COLUMN_ORDER.map((col) => (
              <BoardColumnView
                key={col}
                column={col}
                cards={byColumn[col]}
                onOpen={goDetail}
                onDropCard={(id) => void setColumn(id, col)}
                onConfirm={(id) => void confirmCard(id)}
                onConfirmColumn={(id) => void confirmColumn(id)}
                onAdvance={(id) => void advanceCard(id)}
                onDiscard={(id) => void discardDraft(id)}
                /* 结项**只给末列**：`isLastColumn` 判过再传，其余列传 undefined，
                   卡里按下 `onCloseout` 有无决定渲不渲染（不在卡里判列名）。 */
                onCloseout={
                  isLastColumn(col) ? (id) => setScreen({ kind: 'closeout', cardId: id }) : undefined
                }
              />
            ))}
          </div>
        )}
      </main>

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
              owner: input.owner ? { id: input.owner, name: input.owner } : undefined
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
