import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Gavel } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import type { ChatBlock } from '../store/chat'
import type { DecisionGroup } from '../features/chat/DecisionBatchCard'
import { DecisionBatchCard } from '../features/chat/DecisionBatchCard'
import {
  ReqAdvanceCard,
  ReqCloseoutCard,
  ReqDecisionCard,
  ReqDraftCard
} from '../features/chat/RequirementCards'
import { useBoardCorrections } from './board-correction'
import { BoardCorrectionCard } from './BoardCorrectionCard'
import {
  PENDING_DOCK_DEFAULT,
  ResizeHandle,
  clampPendingDock,
  loadLayout,
  saveLayout,
  useViewport
} from './resizable'

/**
 * 每个会话「已经见过的待确认卡 id」。模块级、不持久化：重启丢失可接受（丢失的后果只是收起的停靠区
 * 被顶开一次，不会漏卡）。
 *
 * 为什么放模块级而不是组件里的 ref：停靠区在空态 / 多选态会整个卸载，切会话也可能重挂，
 * 放 ref 里等于每次重挂都「第一次见」——那正好就是要修的那个 bug。
 */
const seenBySession = new Map<string, Set<string>>()

/** 上一次 effect 看到的会话 id。切换会话的那一帧里，卡数组可能还停在上一个会话（两个 prop 分两次更新），
    那一帧的卡不能记进新会话的已读集合，否则新会话的真实卡一到就全被当成「新卡」。 */
let lastSessionId: string | null = null

/** 手动收起态。放模块级而不是 state 单存：停靠区在多选态 / 空态会整个卸载，重挂后要接着上次的收起态，
    否则「收起 → 进多选 → 退出」就自己展开了。 */
let userCollapsedMemory = false

/**
 * 待确认停靠区：把「等用户点」的卡从消息流末尾搬到**输入框正上方**。
 *
 * ## 为什么要搬位置，而不是改卡片
 *
 * 这些卡原来渲染在 `.cf-msgs__inner` 末尾，与流式输出争同一个「活边」：贴底跟随时视口底边
 * 永远对齐内容底边，所以底部卡片多高，正在写的正文就被顶到视口上方多少——用户必须上滚才看得见
 * AI 在写什么（2026-12 实测报的就是这个）。VS Code 1.116 的工具确认轮播同理放在输入框上方，
 * 官方说明是「不必滚对话」。位置错了才是根源，压扁卡片治不了。
 *
 * ## 只收看板相关的待确认卡
 *
 * 进来的是 `ReqProposalSeed` 那一族里「卡在某个状态、你不点就走不下去」的几种：
 * 草稿转正（`reqdraft`）、决策候选（`reqdecision`）、列推进确认（`reqadvance`）、
 * 结项确认（`reqcloseout`）。
 *
 * 决策候选在这块里分**两种形态**，但位置只有这一个：同一张看板卡提了 2 条及以上 → 聚合成一张
 * `DecisionBatchCard`（勾选 / 一次确认 / 全部否决）；只提了 1 条 → 直接渲染一张 `ReqDecisionCard`
 * （`singles`）。用户原话「放一起好，不然一会儿出现在外面，一会儿出现在里面」——1 条不带批量控件，
 * 但**必须和聚合卡一样搬进停靠区**，否则同一类卡会按条数在「消息流」和「停靠区」之间跳。
 *
 * **第五种是 #57 误挂纠正卡**：AI 提议把某张卡上的记录迁到另一张卡（`board_propose_correction`）。
 * 它不在消息流里、也不写 board.json，只能走 IPC `correctionList(sessionId)` 拿，所以由
 * `useBoardCorrections` 单独读、单独轮询；这里把它并入同一块停靠区与同一个高度预算。
 *
 * **不进的有**：`reqmove`（纯通知，没有待确认的东西）、`reqcard`（提议**新建**一条需求——
 * 答完即永久结束、不产生后续阻塞，而且自带近 300px 的编辑表单，放进来会挤掉真正阻塞的卡），
 * 以及原版自带的成员卡 / 模型引导卡 / 计划审批卡等（语义与看板无关，各有自己的位置）。
 *
 * ## 高度预算：只有一个，不按卡种分，且用户可拖
 *
 * 不给每个卡种各设阈值——阈值总量 = 卡种数 × 每类阈值，五六种卡时必然失效（用户已明确否决）。
 * 超预算时**整块**内部滚动，不是每张卡各滚一条：VS Code 自己踩过「两个独立滚动条」的坑。
 *
 * 预算值用户可调：顶边一条拖拽手柄（复用 `ResizeHandle`，与输入框同一套），向上拖变高、
 * 双击恢复默认，松手写进 `layout.pendingDockHeight` 并记住。用户原话「应该是设置一个高度限制，
 * 还有最低限制，不能无限拉」——上下限在 `clampPendingDock` 里：120 ~ min(600, 60vh, 100vh - 376)，
 * 存 px、每次渲染按当前窗口高夹取（跨屏 / 改窗口自动收缩，见 `resizable.tsx` 的同款注释）。
 * 拖动即视为「我要看」：手动收起 / 矮屏自动收起的态都当场解掉，否则刚拉出来的高度会被压回去。
 *
 * ## 展开策略：默认展开，矮窗口自动收成一行
 *
 * 用户原话「我又不想每次都展开」，所以正常高度下默认展开、只给一颗手动收起按钮。
 * 但矮窗口下展开态会把正文挤到几乎看不见（实测 800×600 只剩 90px），那时**自动**收成一行
 * 「N 条待确认」——用户拍板的是这个方向，不是「让用户自己点」。
 *
 * 自动收起之后用户仍可手动点开，点开就**保持展开**（不因为还矮就弹回去），直到窗口高度回升到
 * 退出阈值之上才重新武装自动收起：边看边弹回原位比一直挤着更烦。
 *
 * ## 新卡到达：解掉「手动收起」，但按会话记住看过哪些卡
 *
 * 手动收起（`userCollapsed`）是**对当下这些卡**的处置，不是对以后所有卡的处置——用户点了收起，
 * 接着又来了新的待确认项，那些卡却一直藏在收起态里（实测就是这样：收起一次之后，后续来卡全看不见，
 * 直到再点一次或组件被卸载）。所以**本会话**里有新卡进来就解掉手动收起，让它回到展开。
 *
 * 「新卡」按 id 集合判，不按总数：一张处理掉、同时来一张新的，总数不变但确实是新卡。
 * `narrow` 那一路（矮屏自动收成一行）不跟着解——那是刻意的降级，不该被新卡顶开。
 *
 * **已读集合按会话分开记**（`seenBySession`，模块级、不持久化）：进入一个会话时把那批卡记为已读、
 * 不触发展开，之后只有这个会话自己又来了没见过的卡才展开。用户明确否掉过「切会话就展开」：
 * 那批卡在别的会话里是旧的，切过去不该被顶开。
 *
 * 三个刻意的选择：
 * - **`userCollapsed` 保持全局单值，不按会话拆，并且存在模块级。** 用户在 A 里收起，切到 B 仍然收着、
 *   切回 A 还是收着。若按会话各存一份，B 会按自己的默认（false）展开，正好违反用户要的「切过去不展开」。
 *   放模块级是因为停靠区在多选态 / 空态会整个卸载，重挂后要接着上次的收起态。
 * - **进入会话的那一帧只当基线，不记也不算。** 同一帧里 `sessionId` 已经换了、卡数组可能还停在上一个会话
 *   （两个 prop 分两次更新）；把那一帧记进新会话，新会话的真实卡一到就全判成「新卡」，切过去照样被顶开。
 * - **已读集合不持久化。** 重启丢失的后果只是收起态被顶开一次，不会漏卡。
 *
 * 卡片内部的 `BATCH_OPEN_MAX` 分档保持不变（决策 3f0b7634），这里不碰。
 *
 * ## 空态
 *
 * 没有待确认项时**整块不渲染**（不是渲染一个空槽）：`.cf-composer__inner` 是常规流，
 * 留一个空槽会把消息区压矮，等于凭空吃掉正文高度。
 */
export function PendingDock({
  sessionId,
  groups,
  singles,
  advances,
  drafts,
  closeouts,
  narrow
}: {
  /** 当前会话 id：已读集合按它分开记。空串 = 尚无会话（没有卡可谈，行为与单一集合一致）。 */
  sessionId: string
  /** 同一张卡 ≥2 条的决策候选，已聚合成批量卡。 */
  groups: DecisionGroup[]
  /** 同一张卡只有 1 条的决策候选：直接渲染一张 `ReqDecisionCard`（见 `singleDecisionBlocks`）。 */
  singles: Extract<ChatBlock, { kind: 'reqdecision' }>[]
  advances: Extract<ChatBlock, { kind: 'reqadvance' }>[]
  drafts: Extract<ChatBlock, { kind: 'reqdraft' }>[]
  closeouts: Extract<ChatBlock, { kind: 'reqcloseout' }>[]
  /** 会话列已经矮到该自动收成一行（见 `usePendingDockNarrow`）。 */
  narrow: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  /** #57 误挂纠正提议（走 IPC 读，不在消息流里；见文件头「只收看板相关的待确认卡」）。 */
  const { items: corrections, remove: removeCorrection, dismiss: dismissCorrection } = useBoardCorrections(sessionId)
  /** 用户手动收起（任何高度都生效）。全局单值、不分会话：见文件头「新卡到达」一节的理由。 */
  const [userCollapsed, setUserCollapsedState] = useState(() => userCollapsedMemory)
  const setUserCollapsed = (v: boolean): void => {
    userCollapsedMemory = v
    setUserCollapsedState(v)
  }
  /** 矮窗口下用户手动点开过：保持展开，直到窗口高度回升。 */
  const [manualOpen, setManualOpen] = useState(false)

  /**
   * 停靠区高度：存用户意图的 px 值（`layout.pendingDockHeight`），渲染时按当前窗口高夹取。
   * 与输入框 / 侧栏同一套机制、同一个落盘位置（见 `resizable.tsx`）。
   */
  const viewport = useViewport()
  const [dockH, setDockH] = useState(() => loadLayout().pendingDockHeight ?? PENDING_DOCK_DEFAULT)
  const bodyH = clampPendingDock(dockH, viewport.h)
  /** 拖动中的最新值：`bodyH` 要等一次重渲染才更新，松手那一下会少存一步（实测差 18px）。 */
  const dragH = useRef<number | null>(null)

  /* 高度回升（不再窄）→ 重新武装自动收起：下次变矮时又按「自动收成一行」处理，
     而不是一辈子记住上次手动展开过。 */
  useEffect(() => {
    if (!narrow) setManualOpen(false)
  }, [narrow])

  const autoCollapsed = narrow && !manualOpen
  const collapsed = userCollapsed || autoCollapsed

  /* 当前这批卡的 id 指纹（每类各自的前缀区分来源，避免不同类里撞 id）。顺序与渲染顺序一致，
     但判「有没有新卡」只看集合差，不看顺序。 */
  const cardKeys = useMemo(
    () => [
      ...drafts.map((b) => `d:${b.id}`),
      /* 单条决策与聚合卡是两种形态、两种 key：同一条候选若从「1 条」变成「2 条」，
         集合差里会同时出现「新增 g:」与「少了 d1:」，照样触发「有新卡 → 展开」。 */
      ...singles.map((b) => `d1:${b.id}`),
      ...groups.map((g) => `g:${g.cardId ?? `${g.seq}\u0000${g.cardTitle}`}`),
      ...advances.map((b) => `a:${b.id}`),
      ...closeouts.map((b) => `c:${b.id}`),
      ...corrections.map((c) => `x:${c.proposal.proposalId}`)
    ],
    [drafts, singles, groups, advances, closeouts, corrections]
  )
  /* 按会话记「这批卡我看过了」。进入会话的那一帧只当基线（不记也不算）：内存里卡数组可能还是上一个会话的，
     记下来会把新会话的真实卡全判成「新卡」，正好就是切会话被顶开的那个 bug。
     之后同会话里出现没见过的 id 才解掉手动收起，包括「一张处理掉、同时来一张新的」这种总数不变的情形。 */
  useEffect(() => {
    const resumed = lastSessionId === sessionId
    lastSessionId = sessionId
    if (!resumed) return
    const prev = seenBySession.get(sessionId)
    seenBySession.set(sessionId, new Set(cardKeys))
    if (!prev) return
    if (!cardKeys.some((k) => !prev.has(k))) return
    // 只解「手动收起」；`manualOpen` / `narrow` 那一路不动（矮屏降级是刻意的）。
    setUserCollapsed(false)
  }, [sessionId, cardKeys])

  const decisions = groups.reduce((n, g) => n + g.decisions.length, 0) + singles.length
  const total = decisions + advances.length + drafts.length + closeouts.length + corrections.length
  if (total === 0) return null

  /**
   * 拖动停靠区顶边。**拖动即视为「我要看」**：手动收起、矮屏自动收起都当场解掉，
   * 否则刚往上拉的高度会被收起的 `.is-collapsed` 立刻压回去（用户根本拉不动）。
   */
  const dragHeight = (v: number): number => {
    if (userCollapsed) setUserCollapsed(false)
    if (autoCollapsed) setManualOpen(true)
    const h = clampPendingDock(v, window.innerHeight)
    dragH.current = h
    setDockH(h)
    // 返回夹取后的实际值：ResizeHandle 用它同步键盘步进的基准（到上限后继续按不累积虚高值）。
    return h
  }

  const toggle = (): void => {
    if (autoCollapsed) {
      setManualOpen(true)
      return
    }
    // 矮窗口下已手动展开：再点就是收回去（仍算自动态，窗口一升高就按默认展开）。
    if (manualOpen) {
      setManualOpen(false)
      return
    }
    setUserCollapsed(!userCollapsed)
  }

  return (
    <section
      className={`cf-pending${collapsed ? ' is-collapsed' : ''}`}
      aria-label={t('cf.board.pendingDockTitle')}
      /* 高度由 JS 夹取后写进变量，CSS 只负责用它（`.cf-pending__body` 的 `max-height`）。
         收起态不用它（那一行由卡头自己撑），所以写在这里不影响收起。 */
      style={{ '--pending-h': `${bodyH}px` } as React.CSSProperties}
    >
      {/* 顶边拖拽手柄：向上拖变高，双击回默认（复用输入框那颗 `ResizeHandle`，见 `resizable.tsx`）。 */}
      <ResizeHandle
        axis="y"
        className="cf-resizer--pending"
        value={bodyH}
        restoreValue={dockH}
        title={t('cf.board.pendingDockResize')}
        onChange={dragHeight}
        onCommit={(moved) => {
          // 无位移点击不落盘（ResizeHandle 传 moved=false）
          if (moved) saveLayout({ pendingDockHeight: dragH.current ?? bodyH })
        }}
        onCancel={(base) => {
          dragH.current = null
          setDockH(base)
        }}
        onReset={() => {
          dragH.current = null
          setDockH(PENDING_DOCK_DEFAULT)
          saveLayout({ pendingDockHeight: undefined })
        }}
      />
      <div className="cf-pending__head">
        <Gavel size={14} aria-hidden />
        <span className="cf-pending__title">{t('cf.board.pendingDockTitle')}</span>
        <span className="cf-badge is-accent">{total}</span>
        {/* 与 `DecisionBatchCard` 卡头那颗是同一形态（`.btn btn--ghost btn--sm` + 旋转箭头），
            不另造一套折叠控件。收起态这一行就是全部内容，它同时是「展开」的唯一入口。 */}
        <button
          type="button"
          className="btn btn--ghost btn--sm cf-pending__toggle"
          aria-expanded={!collapsed}
          onClick={toggle}
        >
          <ChevronDown size={13} className={`cf-pending__chev${collapsed ? '' : ' is-open'}`} aria-hidden />
          {collapsed ? t('cf.board.pendingDockExpand') : t('cf.board.pendingDockCollapse')}
        </button>
      </div>
      {!collapsed && (
        /* 整块一个滚动容器：卡片内部不再各自设 max-height。
           顺序 X → C → D → F → G：X 是 #57 误挂纠正（迁记录是重动作，先给），
           接着是「要不要动这张卡」，G 是这张卡的收尾动作，压在最下面。
           D 的两种形态挨着放：单条（d1）在前、聚合卡在后——单条一张就一条结论，扫一眼就能点。 */
        <div className="cf-pending__body">
          {corrections.map((c) => (
            <BoardCorrectionCard
              key={c.proposal.proposalId}
              item={c}
              onConfirmed={removeCorrection}
              onDismissed={dismissCorrection}
            />
          ))}
          {drafts.map((b) => (
            <ReqDraftCard key={b.id} block={b} />
          ))}
          {singles.map((b) => (
            <ReqDecisionCard key={b.id} block={b} />
          ))}
          {groups.map((g) => (
            <DecisionBatchCard key={g.cardId ?? `${g.seq}\u0000${g.cardTitle}`} group={g} />
          ))}
          {advances.map((b) => (
            <ReqAdvanceCard key={b.id} block={b} />
          ))}
          {closeouts.map((b) => (
            <ReqCloseoutCard key={b.id} block={b} />
          ))}
        </div>
      )}
    </section>
  )
}
