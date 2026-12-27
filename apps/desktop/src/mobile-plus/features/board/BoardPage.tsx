import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArrowLeftRight,
  Bug,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Clock,
  CornerDownRight,
  FilePlus2,
  Filter,
  FolderPlus,
  Layers,
  ListChecks,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  SquareKanban,
  Trash2
} from 'lucide-react'
import type { BoardAdvanceGate, BoardCard, BoardProject } from '../../../shared/board-protocol'
import { evaluateAdvance, evaluateGate } from '../../../shared/board-gates'
import { CARD_TAG_LIMIT, isCancelColumn, STALE_THRESHOLDS } from '../../../shared/board-shared-logic'
import { NativeDialog } from '../../../mobile/dialog'
import { t } from '../../strings'
import type { PlusBoardAct, PlusNav, PlusSource } from '../../plus-types'
import { Sheet } from '../../primitives/Sheet'
import { Seg } from '../../primitives/Seg'
import { MobileTopBar } from '../../primitives/MobileTopBar'
import { gateOptsOf } from './gate-opts'
import {
  activityLabel,
  categoryProgress,
  childrenOf,
  colLabel,
  daysInColumn,
  EMPTY_FILTERS,
  featureProgress,
  filtersActive,
  gapsOf,
  isCategoryCard,
  isLastColumn,
  kindLabel,
  liveCards,
  matchesFilters,
  nextColumn,
  showsGapBadge,
  STAGES,
  type BoardFilters,
  type MobileCol,
  type MobileColumn
} from './board-model'

type View = 'items' | 'categories'
/** 工具条分段：全部 / 需求 / Bug 是工作项类型筛选，归类切到归类网格（电脑端侧栏的归类组）。 */
type Scope = 'all' | 'req' | 'bug' | 'categories'
type KindFilter = Exclude<Scope, 'categories'>

/** 证据门确认框状态：`gates` 是当前列到目标列之间逐道门的判定（跨列前进时不止一道）。 */
type BoardGateDialog = {
  card: BoardCard
  to: MobileColumn
  gates: BoardAdvanceGate[]
  maxReachable: MobileColumn | null
  /** 换列成功后卡的 `dragged`：正常「推进」为 false，手工移到其他列为 true（同电脑端拖拽）。 */
  dragged: boolean
}

/** 归类卡面最多显示几枚标签（电脑端 `BoardCategoryBoard.tsx:211-217`）。 */
const CATEGORY_TAG_LIMIT = 3

/** 单个项目记住的看板浏览状态（筛选 / 阶段 / 已取消视图 / 搜索框展开）。 */
type BoardProjectMemory = { filters: BoardFilters; stage: MobileColumn | null; cancelView: boolean; searchOpen: boolean }

/**
 * 看板视图记忆：从卡详情返回看板时恢复所选项目、筛选 / 阶段选择 / 已取消视图 / 视图切换。
 *
 * 放模块级而不是组件 state：进卡详情时 BoardPage 会卸载，组件 state 会被清掉；App 与 MockApp 两条
 * 渲染路径也需要共用这份记忆。筛选等按项目分键（电脑端 `use-board-workspace.ts` 的
 * `queries: Record<projectId:kind, BoardFilters>` 同口径）：切项目后再切回来，各自的条件互不串；
 * `view`（需求 / 归类）是全局一份，与电脑端一样保持上次选择。
 */
const viewMemory: {
  projectId: string | null
  view: View
  kind: KindFilter
  byProject: Record<string, BoardProjectMemory>
} = {
  projectId: null,
  view: 'items',
  kind: 'all',
  byProject: {}
}

/**
 * 看板首页：顶栏 + 项目切换 + 筛选 + 需求 / 归类切换 + 窄屏阶段条 + 阶段分组列表。
 *
 * 窄屏不做四列并排：阶段条选一列，同一时刻只有一组在视野里，组头可折叠（内容隐藏不卸载）。
 * 卡面 / 卡菜单 / 归类统计都按电脑端 `BoardColumnView` / `BoardCategoryBoard` / `BoardSidebar` 的口径；
 * 手机窄屏不做拖卡换列，推进用卡底「推进到{col}」按钮（与电脑端卡底同一入口）。
 * 推进前先过证据门：判**目标列**的门（clarified→planned 判 planned 门，planned→building 判 building 门）。
 */
export function BoardPage({ source, nav }: { source?: PlusSource; nav: PlusNav }): React.JSX.Element {
  const all = source?.board.cards ?? []
  const projects = source?.board.projects ?? []
  // 恢复上次所在的项目（不再默认落第一个）；项目已不存在时退回第一个。
  const rememberedPid = viewMemory.projectId
  const initPid = rememberedPid && projects.some((p) => p.id === rememberedPid) ? rememberedPid : (projects[0]?.id ?? null)
  const initMem = initPid ? viewMemory.byProject[initPid] : undefined
  const [view, setView] = useState<View>(viewMemory.view)
  const [kind, setKind] = useState<KindFilter>(viewMemory.kind)
  const [filters, setFilters] = useState<BoardFilters>(() => initMem?.filters ?? EMPTY_FILTERS)
  const [searchOpen, setSearchOpen] = useState(() => initMem?.searchOpen ?? false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [projectOpen, setProjectOpen] = useState(false)
  const [projectId, setProjectId] = useState<string | null>(initPid)
  const [creating, setCreating] = useState<CreatingType | null>(null)
  const [chooserOpen, setChooserOpen] = useState(false)
  const [menuCard, setMenuCard] = useState<BoardCard | null>(null)
  const [moveCard, setMoveCard] = useState<BoardCard | null>(null)
  const [trashCard, setTrashCard] = useState<BoardCard | null>(null)
  // 证据门确认框：`dragged` 区分「正常推进」（false）与「移到其他列」（true，与电脑端拖拽同口径）。
  const [gateDialog, setGateDialog] = useState<BoardGateDialog | null>(null)
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const [stage, setStage] = useState<MobileColumn | null>(() => initMem?.stage ?? null)
  const [cancelView, setCancelView] = useState(() => initMem?.cancelView ?? false)
  // 连点两次「推进」只推一列、只出一个 toast（B10）：同一张卡 500ms 内的第二次点击直接忽略。
  // 时间戳只在推进成功（过门或强推确认）后记，弹窗被取消不记；早于 500ms 的条目顺手清掉避免 Map 无限增长。
  const lastAdvance = useRef<Map<string, number>>(new Map())
  const markAdvance = (id: string): void => {
    const now = Date.now()
    for (const [k, at] of lastAdvance.current) if (now - at >= 500) lastAdvance.current.delete(k)
    lastAdvance.current.set(id, now)
  }
  // B6：推进 / 确认 / 回收等让卡片移出列表的动作成功后，卡片列表容器锁 400ms，避免第二次点击
  // 落到位移后的相邻卡按钮（500ms 按 card.id 去重只挡同一张卡，挡不住跨卡误触，两者都留）。
  const [pointerLocked, setPointerLocked] = useState(false)
  const lockTimer = useRef<number | null>(null)
  const lockBoard = (): void => {
    setPointerLocked(true)
    if (lockTimer.current !== null) window.clearTimeout(lockTimer.current)
    lockTimer.current = window.setTimeout(() => {
      setPointerLocked(false)
      lockTimer.current = null
    }, 400)
  }
  const currentProject: BoardProject | undefined = projects.find((p) => p.id === projectId) ?? projects[0]
  const currentPid = currentProject?.id
  useEffect(() => {
    if (!currentPid) return
    viewMemory.projectId = currentPid
    viewMemory.view = view
    viewMemory.kind = kind
    viewMemory.byProject[currentPid] = { filters, stage, cancelView, searchOpen }
  }, [currentPid, view, kind, filters, stage, cancelView, searchOpen])
  useEffect(
    () => () => {
      if (lockTimer.current !== null) window.clearTimeout(lockTimer.current)
    },
    []
  )

  const visible = useMemo(() => (source ? liveCards(source.board) : []), [source])
  const inProject = useMemo(() => visible.filter((c) => !currentPid || c.projectId === currentPid), [visible, currentPid])
  const categories = useMemo(() => inProject.filter((c) => isCategoryCard(c, all)), [inProject, all])
  const now = Date.now()
  const liveItems = useMemo(() => inProject.filter((c) => !isCategoryCard(c, all)), [inProject, all])
  /* 类型筛选只作用在工作项（需求 / Bug）；归类是另一层视图，不跟 kind 筛（电脑端 `BoardPane.tsx:583-585`）。 */
  const kindItems = useMemo(
    () => (kind === 'all' ? liveItems : liveItems.filter((c) => c.kind === kind)),
    [liveItems, kind]
  )
  const draftCount = useMemo(() => kindItems.filter((c) => c.draft && c.column !== 'cancel').length, [kindItems])
  const items = useMemo(
    () => kindItems.filter((c) => c.column !== 'cancel').filter((c) => matchesFilters(c, filters, now)),
    [kindItems, filters, now]
  )
  const cancelItems = useMemo(
    () => kindItems.filter((c) => c.column === 'cancel' && matchesFilters(c, filters, now)),
    [kindItems, filters, now]
  )
  const shownCategories = useMemo(
    () => categories.filter((c) => matchesFilters(c, { ...filters, drafts: false }, now)),
    [categories, filters, now]
  )
  const categoryStats = useMemo(() => {
    let covered = 0
    let delivered = 0
    let dropped = 0
    let total = 0
    for (const cat of categories) {
      const p = categoryProgress(childrenOf(cat, all).filter((k) => !k.closedAt && !k.discardedAt))
      if (p.total > 0) covered += 1
      delivered += p.delivered
      dropped += p.dropped
      total += p.total
    }
    return { totalCategories: categories.length, covered, delivered, dropped, kids: total }
  }, [categories, all])
  const activeFilterCount =
    (filters.stale > 0 ? 1 : 0) + (filters.missing ? 1 : 0) + (filters.drafts ? 1 : 0)
  // 阶段条默认落在第一列有卡的阶段（都空时落待澄清）；用户在阶段条上点过就以用户选的为准
  const stageTab: MobileColumn = stage ?? STAGES.find((s) => items.some((c) => c.column === s)) ?? STAGES[0]

  if (!source) {
    return (
      <div className="page mx mx-board">
        <MobileTopBar title={t('board')} onBack={nav.back} />
        <div className="mx-empty">{t('boardEmpty')}</div>
      </div>
    )
  }

  const act = source.act
  /* 门控开关按电脑端下发的档位算（`gateOptsOf`：off 档不要求验收标准 / 先失败后通过）：
     不传 opts 会落回 shared 的「缺省 true」，`antiHandroll.level=off` 的桌面上同一张卡就会被手机端拦下。 */
  const gateOpts = gateOptsOf(source.guardLevel)
  /** 真实连接第 1-2 步只有只读快照：看板不提供新建 / 推进 / 菜单等写入口。 */
  const readOnly = source.readOnly === true
  const toggleGroup = (key: string): void =>
    setFolded((cur) => {
      const next = new Set(cur)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const clearFilters = (): void => setFilters(EMPTY_FILTERS)
  /** 「清掉筛选」只清三个工作项维度，搜索词保留（电脑端 `BoardPane.tsx:816-820`）。 */
  const clearWorkFilters = (): void => setFilters((f) => ({ ...f, stale: 0, missing: null, drafts: false }))
  /** 归类搜索没命中时的「清空搜索」：只清搜索词。 */
  const clearSearch = (): void => setFilters((f) => ({ ...f, query: '' }))

  /** 切项目：目标项目没有记录就用空条件；各项目的筛选 / 阶段 / 已取消视图互不串。 */
  const switchProject = (pid: string): void => {
    const mem = viewMemory.byProject[pid]
    setProjectId(pid)
    setFilters(mem?.filters ?? EMPTY_FILTERS)
    setStage(mem?.stage ?? null)
    setCancelView(mem?.cancelView ?? false)
    setSearchOpen(mem?.searchOpen ?? false)
    setFolded(new Set())
  }

  /** 推进：先判目标列的门；门没过弹逐门说明（可取消或带缺口强推）。 */
  const requestAdvance = (card: BoardCard): void => {
    if (readOnly) return
    const to = nextColumn(card.column as MobileCol)
    if (!to) return
    const last = lastAdvance.current.get(card.id) ?? 0
    if (Date.now() - last < 500) return
    const gate = evaluateGate(card, to, gateOpts)
    if (gate.ok) {
      markAdvance(card.id)
      void act.advance(card.id).then((r) => {
        if (!r.ok) return
        lockBoard()
        nav.toast(t('boardAdvanceTo', { col: colLabel(to) }))
      })
      return
    }
    // 最远可达：从当前列往后的四列链上逐列判，第一道没过的门之前的最后一列
    const fromIdx = STAGES.indexOf(card.column as MobileColumn)
    let maxReachable: MobileColumn | null = fromIdx >= 0 ? (card.column as MobileColumn) : null
    for (let i = fromIdx + 1; fromIdx >= 0 && i < STAGES.length; i++) {
      if (evaluateGate(card, STAGES[i], gateOpts).ok) maxReachable = STAGES[i]
      else break
    }
    setGateDialog({ card, to, gates: [gate], maxReachable, dragged: false })
  }

  /**
   * 「移到其他列」：语义照电脑端拖拽（`BoardPane.tsx:843-865` 的 `setColumn` + `board-ipc.ts:507-526`）。
   * - 往前（含跨列跳）先过逐列证据门：门齐直接改列，门缺弹缺口确认（可取消或带缺口强推）；
   * - 往回直接改列，不过门；
   * - 四列之间移动都带 `dragged=true`（电脑端 `autoConfirm` 默认 false，手机端无该设置）；
   * - 已取消不进这个入口（电脑端拖拽也不以 cancel 为目标），继续走现有「移到已取消」/「重新打开」。
   */
  const requestMove = (card: BoardCard, to: MobileColumn): void => {
    if (readOnly) return
    const fromIdx = STAGES.indexOf(card.column as MobileColumn)
    const toIdx = STAGES.indexOf(to)
    if (fromIdx < 0 || toIdx < 0 || toIdx === fromIdx) return
    const last = lastAdvance.current.get(card.id) ?? 0
    if (Date.now() - last < 500) return
    if (toIdx > fromIdx) {
      const check = evaluateAdvance(card, to, gateOpts)
      if (!check.ok) {
        setGateDialog({
          card,
          to,
          gates: check.gates,
          maxReachable: (check.maxReachable as MobileColumn | null) ?? null,
          dragged: true
        })
        return
      }
    }
    markAdvance(card.id)
    void act.setColumn(card.id, to, true).then((r) => {
      if (!r.ok) return
      lockBoard()
      nav.toast(t('boardMovedToColumn', { col: colLabel(to) }))
    })
  }

  const gateBody = (d: BoardGateDialog): string => {
    const lines = d.gates.map((gate) => {
      const facts = gate.ok ? gate.evidence : gate.missing
      return `${gate.ok ? '✓' : '✗'} ${colLabel(gate.column)}：${gate.ok ? t('boardAdvanceGateMet') : t('boardAdvanceGateMissing')}${facts.length ? `，${facts.join('；')}` : ''}`
    })
    const tail = d.maxReachable
      ? t('boardAdvanceMaxReachable', { col: colLabel(d.maxReachable) })
      : t('boardAdvanceMaxReachableNone')
    return [t('boardAdvanceBlockedIntro', { to: colLabel(d.to) }), ...lines, tail].join('\n')
  }

  const cardRow = (c: BoardCard): React.JSX.Element => {
    const parent = c.parentId ? all.find((x) => x.id === c.parentId) : undefined
    return (
      <CardRow
        key={c.id}
        card={c}
        parent={parent}
        gapBadge={gapsOf(c, all, now).some((g) => showsGapBadge(c, g))}
        act={act}
        onOpen={() => nav.openCard(c.id)}
        onOpenParent={parent ? () => nav.openCard(parent.id) : undefined}
        onComments={() => nav.openCard(c.id, 'comments')}
        onMenu={readOnly ? undefined : () => setMenuCard(c)}
        onNotice={(msg, ok) => {
          // 草稿转正 / 清手工改列 / 取消视图重新打开等动作会改动列表：成功后同样上锁（B6）。
          if (ok !== false) lockBoard()
          nav.toast(msg, ok)
        }}
        onAdvance={readOnly ? undefined : () => requestAdvance(c)}
        readOnly={readOnly}
      />
    )
  }

  const group = (key: MobileColumn, list: BoardCard[]): React.JSX.Element => {
    const open = !folded.has(key)
    return (
      <section className="mx-group" key={key}>
        <button type="button" className="mx-group__head" aria-expanded={open} onClick={() => toggleGroup(key)}>
          <span>{colLabel(key)}</span>
          <span className="mx-group__n">{list.length}</span>
          <ChevronDown size={18} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
        </button>
        <div className="mx-group__body" hidden={!open}>
          {list.length === 0 ? (
            <div className="mx-group__empty">{t('boardEmptyStage')}</div>
          ) : (
            list.map((c) => cardRow(c))
          )}
        </div>
      </section>
    )
  }

  const hasCats = categories.length > 0
  const categoryQuery = filters.query.trim()
  const catFilterActive = filtersActive({ ...filters, drafts: false })

  return (
    <div className="page mx mx-board">
      <MobileTopBar
        title={t('board')}
        onBack={nav.back}
        right={
          <>
            <button
              type="button"
              className="ib mx-iconbtn"
              aria-label={t('boardSearch')}
              aria-expanded={searchOpen}
              onClick={() => {
                setSearchOpen((v) => !v)
                if (searchOpen) setFilters((f) => ({ ...f, query: '' }))
              }}
            >
              <Search size={22} strokeWidth={1.8} />
            </button>
            <button type="button" className="ib mx-iconbtn" aria-label={t('boardArchive')} onClick={() => nav.openArchive()}>
              <Archive size={22} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="ib mx-iconbtn"
              aria-label={t('boardNew')}
              aria-haspopup="dialog"
              aria-expanded={chooserOpen}
              disabled={readOnly}
              onClick={() => setChooserOpen(true)}
            >
              <Plus size={22} strokeWidth={1.8} />
            </button>
          </>
        }
      />
      {searchOpen && (
        <div className="mx-search">
          <input
            type="search"
            value={filters.query}
            autoFocus
            placeholder={t('boardSearchPlaceholder')}
            aria-label={t('boardSearch')}
            onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
          />
        </div>
      )}
      <div className="mx-boardbar">
        <button
          type="button"
          className="mx-boardbar__btn"
          aria-haspopup="listbox"
          aria-expanded={projectOpen}
          aria-label={t('boardProjectPick')}
          onClick={() => setProjectOpen(true)}
        >
          <SquareKanban size={18} />
          <span className="mx-boardbar__name">{currentProject?.name ?? t('boardProject')}</span>
          <ChevronDown size={18} />
        </button>
        <Seg<Scope>
          label={t('boardViews')}
          value={view === 'categories' ? 'categories' : kind}
          onChange={(v) => {
            if (v === 'categories') {
              setView('categories')
              // 切到归类网格时收起已取消视图（归类没有「已取消」这一层）
              setCancelView(false)
              return
            }
            setView('items')
            setKind(v)
          }}
          items={[
            { key: 'all', label: t('boardViewAll') },
            { key: 'req', label: t('boardKindReq') },
            { key: 'bug', label: t('boardKindBug') },
            { key: 'categories', label: t('boardViewCategories') }
          ]}
        />
        <button
          type="button"
          className={`mx-boardbar__btn mx-boardbar__btn--filter${activeFilterCount > 0 ? ' is-on' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={filterOpen}
          onClick={() => setFilterOpen(true)}
        >
          <Filter size={18} />
          {t('boardFilter')}
          {activeFilterCount > 0 && <span className="mx-boardbar__n">{activeFilterCount}</span>}
        </button>
      </div>
      {view === 'items' && (
        <>
          {/* 窄屏阶段条（电脑端 `BoardWorkspace.tsx:292-311`）：选一列只看这一列的卡。
              「已取消」是旁路终点，选中后阶段条仍在（它本身就是其中一项），点回别的列即可退出。 */}
          <div className="mx-stages" role="group" aria-label={t('boardStage')}>
            {STAGES.map((s) => {
              const on = !cancelView && s === stageTab
              return (
                <button
                  key={s}
                  type="button"
                  className={`mx-stages__btn${on ? ' is-on' : ''}`}
                  aria-pressed={on}
                  onClick={() => {
                    setCancelView(false)
                    setStage(s)
                  }}
                >
                  <span>{colLabel(s)}</span>
                  <span className="mx-stages__n">{items.filter((c) => c.column === s).length}</span>
                </button>
              )
            })}
            {cancelItems.length > 0 && (
              <button
                type="button"
                className={`mx-stages__btn${cancelView ? ' is-on' : ''}`}
                aria-pressed={cancelView}
                onClick={() => setCancelView(true)}
              >
                <CircleSlash size={16} aria-hidden />
                <span>{t('boardColCancel')}</span>
                <span className="mx-stages__n">{cancelItems.length}</span>
              </button>
            )}
          </div>
          {/* 生效条件条（电脑端 `BoardWorkspace.tsx:207-216`）：只列三个工作项维度，清掉筛选保留搜索词 */}
          {!cancelView && activeFilterCount > 0 && (
            <div className="mx-conds" role="group" aria-label={t('boardFilter')}>
              {filters.stale > 0 && <span className="mx-chip">{t('boardStaleOver', { n: filters.stale })}</span>}
              {filters.missing === 'noComment' && <span className="mx-chip">{t('boardMissingNoComment')}</span>}
              {filters.drafts && <span className="mx-chip">{t('boardDraftsOnly', { n: draftCount })}</span>}
              <button type="button" className="mx-conds__clear" onClick={clearWorkFilters}>
                {t('boardClearFilters')}
              </button>
            </div>
          )}
        </>
      )}
      <div className="mx-scroll" style={pointerLocked ? { pointerEvents: 'none' } : undefined}>
        {view === 'items' ? (
          cancelView ? (
            <div className="mx-cancel" role="list" aria-label={t('boardColCancel')}>
              {cancelItems.length === 0 ? (
                <div className="mx-empty">
                  <div>{activeFilterCount > 0 || categoryQuery ? t('boardEmptyFilter') : t('boardCancelEmpty')}</div>
                  <div className="mx-row__meta">
                    {activeFilterCount > 0 || categoryQuery ? t('boardEmptyFilterHint') : t('boardCancelEmptyHint')}
                  </div>
                  {(activeFilterCount > 0 || categoryQuery) && (
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={clearFilters}>
                      {activeFilterCount > 0 ? t('boardClearFilters') : t('boardSearchClear')}
                    </button>
                  )}
                </div>
              ) : (
                cancelItems.map((c) => (
                  <div className="mx-row" role="listitem" key={c.id} data-board-card={c.id}>
                    <button type="button" className="mx-card__main" onClick={() => nav.openCard(c.id)}>
                      <span className="mx-card__title">
                        #{c.seq} {c.title}
                      </span>
                      <span className="mx-card__meta">
                        <span className="mx-chip">{kindLabel(c.kind)}</span>
                      </span>
                    </button>
                    {!readOnly && (
                      <div className="mx-row__acts">
                        <button
                          type="button"
                          className="btn mx-btn mx-btn--sm"
                          onClick={() => {
                            void act.reopenCancelled(c.id).then((r) => {
                              if (!r.ok) return
                              lockBoard()
                              nav.toast(t('boardReopened'))
                            })
                          }}
                        >
                          <RotateCcw size={16} aria-hidden /> {t('boardReopen')}
                        </button>
                        <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setTrashCard(c)}>
                          {t('sheetMenuTrash')}
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <>
              {group(stageTab, items.filter((c) => c.column === stageTab))}
              {items.length === 0 && cancelItems.length === 0 && (
                <div className="mx-empty">
                  <div>{filtersActive(filters) || categoryQuery ? t('boardEmptyFilter') : t('boardEmptyBoard')}</div>
                  <div className="mx-row__meta">
                    {filtersActive(filters) || categoryQuery ? t('boardEmptyFilterHint') : t('boardEmptyBoardHint')}
                  </div>
                  {filtersActive(filters) || categoryQuery ? (
                    <button type="button" className="btn mx-btn mx-btn--sm" onClick={clearFilters}>
                      {activeFilterCount > 0 ? t('boardClearFilters') : t('boardSearchClear')}
                    </button>
                  ) : (
                    !readOnly && (
                      <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setChooserOpen(true)}>
                        {t('boardNew')}
                      </button>
                    )
                  )}
                </div>
              )}
            </>
          )
        ) : (
          <>
            <div className="mx-catstats" role="list" aria-label={t('boardViewCategories')}>
              <div className="mx-catstats__item" role="listitem">
                <span>{t('boardCategoryStatTotal')}</span>
                <b>{categoryStats.totalCategories}</b>
              </div>
              <div className="mx-catstats__item" role="listitem">
                <span>{t('boardCategoryStatCovered')}</span>
                <b>{categoryStats.covered}</b>
              </div>
              <div className="mx-catstats__item" role="listitem">
                <span>{t('boardCategoryStatKids')}</span>
                <b>{categoryStats.kids}</b>
              </div>
              <div className="mx-catstats__item" role="listitem">
                <span>{t('boardCategoryStatDelivered')}</span>
                <b>{categoryStats.delivered}</b>
              </div>
              {categoryStats.dropped > 0 && (
                <div className="mx-catstats__item" role="listitem">
                  <span>{t('boardCategoryStatDropped')}</span>
                  <b>{categoryStats.dropped}</b>
                </div>
              )}
            </div>
            {!hasCats ? (
              <div className="mx-empty">
                <div>{t('boardNavCategoriesEmpty')}</div>
                <div className="mx-row__meta">{t('boardCategoryEmptyHint')}</div>
                {!readOnly && (
                  <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setChooserOpen(true)}>
                    {t('boardNew')}
                  </button>
                )}
              </div>
            ) : shownCategories.length === 0 ? (
              <div className="mx-empty">
                <div>{t('boardCategorySearchEmpty')}</div>
                <div className="mx-row__meta">{t('boardCategoryNoMatchHint')}</div>
                {categoryQuery !== '' && (
                  <button type="button" className="btn mx-btn mx-btn--sm" onClick={clearSearch}>
                    {t('boardCategorySearchClear')}
                  </button>
                )}
              </div>
            ) : (
              shownCategories
                .slice()
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map((cat) => {
                  const kids = childrenOf(cat, all).filter((c) => !c.closedAt && !c.discardedAt)
                  const p = categoryProgress(kids)
                  const desc = (cat.description ?? '').trim()
                  return (
                    <div className="mx-card" key={cat.id} data-board-card={cat.id}>
                      <button type="button" className="mx-card__main" onClick={() => nav.openCard(cat.id)}>
                        <span className="mx-card__title">
                          <Layers size={16} /> #{cat.seq} {cat.title}
                        </span>
                        {desc && <span className="mx-row__meta">{desc}</span>}
                        <span className="mx-card__meta">
                          {p.total === 0
                            ? t('boardNoKidsShort')
                            : t('boardCategoryProgressParts', { delivered: p.delivered, dropped: p.dropped, total: p.total })}
                          {cat.tags && cat.tags.length > 0 && (
                            <span className="mx-card__tags">
                              {cat.tags.slice(0, CATEGORY_TAG_LIMIT).map((tag) => (
                                <span className="mx-tag" key={tag}>
                                  {tag}
                                </span>
                              ))}
                              {cat.tags.length > CATEGORY_TAG_LIMIT && (
                                <span className="mx-tag">+{cat.tags.length - CATEGORY_TAG_LIMIT}</span>
                              )}
                            </span>
                          )}
                        </span>
                        <span className="mx-row__meta">{t('boardCategoryLastActivity', { at: activityLabel(cat.updatedAt) })}</span>
                      </button>
                      <ChevronRight size={18} aria-hidden />
                    </div>
                  )
                })
            )}
            {hasCats && shownCategories.length === 0 && categoryQuery === '' && catFilterActive && (
              <div className="mx-empty">
                <button type="button" className="btn mx-btn mx-btn--sm" onClick={clearWorkFilters}>
                  {t('boardClearFilters')}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {projectOpen && (
        <Sheet title={t('boardProjectPick')} onClose={() => setProjectOpen(false)}>
          <div className="mx-menu" role="listbox" aria-label={t('boardProjectPick')}>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={p.id === currentPid}
                className={`mx-menu__btn${p.id === currentPid ? ' is-on' : ''}`}
                onClick={() => {
                  switchProject(p.id)
                  setProjectOpen(false)
                }}
              >
                {p.name}
                {p.id === currentPid && <span className="mx-chip">{t('boardProjectPick')}</span>}
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {filterOpen && (
        <Sheet title={t('boardFilter')} onClose={() => setFilterOpen(false)}>
          <div className="mx-filter" role="group" aria-label={t('boardFilter')}>
            <div className="mx-filter__label">{t('boardFilterStale')}</div>
            <Seg<string>
              label={t('boardFilterStale')}
              value={String(filters.stale)}
              onChange={(v) => setFilters((f) => ({ ...f, stale: Number(v) }))}
              items={[
                { key: '0', label: t('boardStaleNone') },
                ...STALE_THRESHOLDS.map((d) => ({ key: String(d), label: t('boardStaleOver', { n: d }) }))
              ]}
            />
            <div className="mx-filter__label">{t('boardFilterMissing')}</div>
            <Seg<string>
              label={t('boardFilterMissing')}
              value={filters.missing ?? 'none'}
              onChange={(v) => setFilters((f) => ({ ...f, missing: v === 'noComment' ? 'noComment' : null }))}
              items={[
                { key: 'none', label: t('boardMissingNone') },
                { key: 'noComment', label: t('boardMissingNoComment') }
              ]}
            />
            {view === 'items' && (
              <>
                <div className="mx-filter__label">{t('boardFilterDrafts')}</div>
                <Seg<string>
                  label={t('boardFilterDrafts')}
                  value={filters.drafts ? 'only' : 'all'}
                  onChange={(v) => setFilters((f) => ({ ...f, drafts: v === 'only' }))}
                  items={[
                    { key: 'all', label: t('boardDraftsAll') },
                    { key: 'only', label: t('boardDraftsOnly', { n: draftCount }) }
                  ]}
                />
              </>
            )}
            <div className="mx-actions">
              <button
                type="button"
                className="btn mx-btn"
                onClick={() => {
                  clearFilters()
                  setFilterOpen(false)
                }}
              >
                {t('boardClearFilters')}
              </button>
              <button type="button" className="btn mx-btn" onClick={() => setFilterOpen(false)}>
                {t('close')}
              </button>
            </div>
          </div>
        </Sheet>
      )}

      {!readOnly && chooserOpen && (
        <Sheet title={t('boardNew')} onClose={() => setChooserOpen(false)}>
          <div className="mx-menu">
            {CREATING_ORDER.map((type) => (
              <button
                key={type}
                type="button"
                className="mx-menu__btn mx-menu__btn--new"
                onClick={() => {
                  setCreating(type)
                  setChooserOpen(false)
                }}
              >
                {type === 'req' ? <FilePlus2 size={20} /> : type === 'bug' ? <Bug size={20} /> : <FolderPlus size={20} />}
                {type === 'req' ? t('sheetNewReq') : type === 'bug' ? t('sheetNewBug') : t('sheetNewCategory')}
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {!readOnly && creating && (
        <NewCardSheet
          type={creating}
          onClose={() => setCreating(null)}
          onCreate={(input) => {
            void act
              .create({ title: input.title, owner: input.owner, kind: creating === 'bug' ? 'bug' : 'req', cardType: creating === 'category' ? 'category' : 'item', draft: false })
              .then((r) => {
                if (r.ok) setCreating(null)
              })
          }}
        />
      )}

      {!readOnly && menuCard && (
        <Sheet title={t('boardCardMenu')} onClose={() => setMenuCard(null)}>
          <div className="mx-menu" role="menu">
            {menuCard.parentId && (
              <button
                type="button"
                role="menuitem"
                className="mx-menu__btn"
                onClick={() => {
                  const id = menuCard.id
                  setMenuCard(null)
                  void act.detach(id).then((r) => {
                    if (r.ok) nav.toast(t('boardDetachDone'))
                  })
                }}
              >
                {t('boardDetachFromCategory')}
              </button>
            )}
            {source.requestsEnabled !== false &&
              isLastColumn(menuCard.column as MobileCol) &&
              !menuCard.draft &&
              !isCancelColumn(menuCard.column) && (
              <button
                type="button"
                role="menuitem"
                className="mx-menu__btn"
                onClick={() => {
                  source.closeoutLaunch(menuCard.id)
                  setMenuCard(null)
                }}
              >
                {t('boardCloseoutEntry')}
              </button>
            )}
            {!menuCard.draft && !isCancelColumn(menuCard.column) && (
              <button
                type="button"
                role="menuitem"
                className="mx-menu__btn"
                onClick={() => {
                  const card = menuCard
                  setMenuCard(null)
                  setMoveCard(card)
                }}
              >
                <ArrowLeftRight size={18} aria-hidden /> {t('boardMoveOther')}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="mx-menu__btn"
              onClick={() => {
                // 菜单 Sheet 留在原地，确认框叠在它上面（原生 dialog 顶层）：Esc 只关确认框，Sheet 仍在
                setTrashCard(menuCard)
              }}
            >
              <Trash2 size={18} /> {t('sheetMenuTrash')}
            </button>
            {!isCancelColumn(menuCard.column) && (
              <button
                type="button"
                role="menuitem"
                className="mx-menu__btn"
                onClick={() => {
                  const id = menuCard.id
                  setMenuCard(null)
                  void act.moveToCancel(id).then((r) => {
                    if (!r.ok) return
                    lockBoard()
                    nav.toast(t('boardMovedToCancel'))
                  })
                }}
              >
                <CircleSlash size={18} /> {t('boardMoveToCancel')}
              </button>
            )}
          </div>
        </Sheet>
      )}

      {!readOnly && moveCard && (
        <Sheet title={t('boardMoveOther')} onClose={() => setMoveCard(null)}>
          <div className="mx-menu" role="menu" aria-label={t('boardMoveOther')}>
            {STAGES.filter((c) => c !== moveCard.column).map((c) => {
              const label = t('boardMoveToColumn', { col: colLabel(c) })
              return (
                <button
                  key={c}
                  type="button"
                  role="menuitem"
                  className="mx-menu__btn"
                  aria-label={label}
                  onClick={() => {
                    const card = moveCard
                    setMoveCard(null)
                    requestMove(card, c)
                  }}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </Sheet>
      )}

      {!readOnly && trashCard && (
        <NativeDialog
          title={t('sheetMenuTrash')}
          message={t('boardTrashConfirm')}
          confirmLabel={t('sheetMenuTrash')}
          danger
          onCancel={() => setTrashCard(null)}
          onConfirm={() => {
            const id = trashCard.id
            setTrashCard(null)
            setMenuCard(null)
            void act.trash(id).then((r) => {
              if (!r.ok) return
              lockBoard()
              nav.toast(t('boardMovedToTrash'))
            })
          }}
        />
      )}

      {!readOnly && gateDialog && (
        <NativeDialog
          title={t('boardAdvanceBlockedTitle')}
          message={gateBody(gateDialog)}
          confirmLabel={t('boardAdvanceForceConfirm')}
          onCancel={() => {
            lastAdvance.current.delete(gateDialog.card.id)
            setGateDialog(null)
          }}
          onConfirm={() => {
            const d = gateDialog
            markAdvance(d.card.id)
            setGateDialog(null)
            void act.advanceForce(d.card.id, d.to, d.dragged).then((r) => {
              if (!r.ok) return
              lockBoard()
              nav.toast(t('boardAdvanceForceDone', { col: colLabel(d.to) }))
            })
          }}
        />
      )}
    </div>
  )
}

/**
 * 卡片行：序号 / 归属 / 优先级 / 标题 / 状态徽标（草稿、手工改列、缺留痕）/ 标签（限 1 枚 +N）/ 功能点进度
 * + 底行（评论数入口、停滞或最近活动、流转按钮）+ `⋯` 菜单。整行主区是按钮，其余都是兄弟节点（不嵌套可点元素）。
 */
export function CardRow({
  card,
  parent,
  gapBadge = false,
  act,
  onOpen,
  onOpenParent,
  onComments,
  onMenu,
  onNotice,
  onAdvance,
  showAction = true,
  readOnly = false
}: {
  card: BoardCard
  parent?: BoardCard
  gapBadge?: boolean
  act: PlusBoardAct
  onOpen(): void
  onOpenParent?(): void
  onComments?(): void
  onMenu?(): void
  onNotice?: (msg: string, ok?: boolean) => void
  onAdvance?(): void
  /** 归类看板视图里不需要卡底流转按钮（与电脑端 `BoardCategoryView` 的只读列一致）。 */
  showAction?: boolean
  /** 真实连接只读模式：不显示卡底流转按钮与 `⋯` 菜单。 */
  readOnly?: boolean
}): React.JSX.Element {
  const now = Date.now()
  const features = featureProgress(card.features)
  const featurePct = features ? Math.round((features.settled / features.total) * 100) : 0
  const staleDays = daysInColumn(card, now)
  const shownStale = staleDays >= STALE_THRESHOLDS[0] ? staleDays : 0
  const activityDays = Math.floor((now - card.updatedAt) / 86400000)
  const col = card.column as MobileCol
  const next = nextColumn(col)
  const isCancel = isCancelColumn(col)
  const tags = card.tags ?? []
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
    <div className="mx-card mx-card--item" data-board-card={card.id}>
      <div className="mx-card__head">
        {/* 归属链接是与「打开卡」并列的兄弟按钮（B9）：不能把可点元素嵌进主按钮里，
            否则键盘与读屏无法分别触发「打开本卡」和「跳到父卡」。 */}
        {parent && onOpenParent && (
          <button
            type="button"
            className="mx-card__hier"
            aria-label={t('boardKidBelongsTo', { card: `#${parent.seq} ${parent.title}` })}
            title={t('boardKidBelongsTo', { card: `#${parent.seq} ${parent.title}` })}
            onClick={(e) => {
              e.stopPropagation()
              onOpenParent()
            }}
          >
            <CornerDownRight size={14} aria-hidden /> #{parent.seq}
          </button>
        )}
        <button type="button" className="mx-card__main" onClick={onOpen}>
          <span className="mx-card__title">
            #{card.seq} {card.title}
          </span>
          <span className="mx-card__meta">
            <span className="mx-chip">{kindLabel(card.kind)}</span>
            {card.priority && <span className="mx-chip">{card.priority}</span>}
            {card.draft && <span className="mx-chip">{t('boardDraft')}</span>}
            {card.dragged && (
              <span className="mx-chip" title={t('boardDraggedTag')}>
                {t('boardDraggedTag')}
              </span>
            )}
            {gapBadge && (
              <span className="mx-chip" title={t('boardGapBadgeTitle')}>
                {t('boardGapBadge')}
              </span>
            )}
            {tags.length > 0 && (
              <span className="mx-card__tags">
                {tags.slice(0, CARD_TAG_LIMIT).map((tag) => (
                  <span className="mx-tag" key={tag} title={tag}>
                    {tag}
                  </span>
                ))}
                {tags.length > CARD_TAG_LIMIT && <span className="mx-tag">+{tags.length - CARD_TAG_LIMIT}</span>}
              </span>
            )}
          </span>
          {features && (
            <span className="mx-cardprog" title={`${t('boardFeatures')} ${features.settled}/${features.total}`}>
              <ListChecks size={14} aria-hidden />
              <span className="mx-cardprog__bar" aria-hidden>
                <span className="mx-cardprog__fill" style={{ width: `${featurePct}%` }} />
              </span>
              {features.settled}/{features.total}
            </span>
          )}
        </button>
        {onMenu && !readOnly && (
          <button type="button" className="mx-card__more" aria-label={t('boardCardMenu')} onClick={onMenu}>
            <MoreHorizontal size={22} />
          </button>
        )}
      </div>
      <div className="mx-card__foot">
        {onComments && (
          <button
            type="button"
            className="mx-card__meta mx-card__comments"
            title={t('boardCommentsOpen', { n: card.comments.length })}
            onClick={onComments}
          >
            <MessageSquare size={16} aria-hidden />
            {card.comments.length}
          </button>
        )}
        {/* 底行只有一个异常位：停滞优先，最近活动只在没人换过列时补位（电脑端同口径） */}
        {shownStale > 0 ? (
          <span
            className="mx-row__meta"
            title={
              activityDays >= 1
                ? `${t('boardStaleTitle', { n: shownStale })} · ${t('boardActivityTitle', { at: activityLabel(card.updatedAt) })}`
                : t('boardStaleTitle', { n: shownStale })
            }
          >
            <Clock size={14} aria-hidden /> {t('boardStaleDays', { n: shownStale })}
          </span>
        ) : activityDays >= 1 ? (
          <span className="mx-row__meta" title={t('boardActivityTitle', { at: activityLabel(card.updatedAt) })}>
            {t('boardActivityDays', { n: activityDays })}
          </span>
        ) : null}
        {showAction && !readOnly && action === 'draft' && (
          <button
            type="button"
            className="btn btn--primary mx-btn mx-btn--sm mx-card__act"
            onClick={() => {
              void act.confirmDraft(card.id).then((r) => {
                if (r.ok) onNotice?.(t('boardConfirmDraftDone'))
              })
            }}
          >
            {t('boardConfirmDraft')}
          </button>
        )}
        {showAction && !readOnly && action === 'cancel' && (
          <button
            type="button"
            className="btn btn--primary mx-btn mx-btn--sm mx-card__act"
            onClick={() => {
              void act.reopenCancelled(card.id).then((r) => {
                if (r.ok) onNotice?.(t('boardReopened'))
              })
            }}
          >
            {t('boardReopen')}
          </button>
        )}
        {showAction && !readOnly && action === 'dragged' && (
          <button
            type="button"
            className="btn btn--primary mx-btn mx-btn--sm mx-card__act"
            onClick={() => {
              void act.confirmColumn(card.id).then((r) => {
                if (r.ok) onNotice?.(t('boardColumnConfirmed'))
              })
            }}
          >
            {t('boardConfirmColumn')}
          </button>
        )}
        {showAction && !readOnly && action === 'advance' && next && (
          <button
            type="button"
            className="btn btn--primary mx-btn mx-btn--sm mx-card__act"
            onClick={() => (onAdvance ? onAdvance() : void act.advance(card.id))}
          >
            {t('boardAdvanceTo', { col: colLabel(next) })}
          </button>
        )}
      </div>
    </div>
  )
}

/** 新建选择的类型：需求 / Bug / 归类。`+` 的含义固定是「新建」，类型由用户在选择层里选。 */
type CreatingType = 'req' | 'bug' | 'category'

/** 固定顺序，不随当前视图变化：常用项在前，避免同一入口在不同视图下换位置。 */
const CREATING_ORDER: CreatingType[] = ['req', 'bug', 'category']

function NewCardSheet({
  type,
  onClose,
  onCreate
}: {
  type: CreatingType
  onClose(): void
  onCreate(input: { title: string; owner: string }): void
}): React.JSX.Element {
  const [title, setTitle] = useState('')
  const [owner, setOwner] = useState('')
  const ok = title.trim().length > 0
  const isCategory = type === 'category'
  return (
    <Sheet
      title={isCategory ? t('sheetNewCategory') : type === 'bug' ? t('sheetNewBugTitle') : t('sheetNewReqTitle')}
      onClose={onClose}
    >
      <label className="mx-field">
        <span>{t('sheetTitleField')}</span>
        <input value={title} autoFocus onChange={(e) => setTitle(e.target.value)} />
      </label>
      {!isCategory && (
        <label className="mx-field">
          <span>{t('boardOwner')}</span>
          <input value={owner} onChange={(e) => setOwner(e.target.value)} />
        </label>
      )}
      <div className="mx-actions">
        <button type="button" className="btn mx-btn" onClick={onClose}>
          {t('cancel')}
        </button>
        <button type="button" className="btn mx-btn" disabled={!ok} onClick={() => onCreate({ title: title.trim(), owner })}>
          {t('sheetCreate')}
        </button>
      </div>
    </Sheet>
  )
}
