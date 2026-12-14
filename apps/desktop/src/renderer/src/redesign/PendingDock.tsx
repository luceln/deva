import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, Gavel } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import type { ChatBlock } from '../store/chat'
import type { DecisionGroup } from '../features/chat/DecisionBatchCard'
import { DecisionBatchCard } from '../features/chat/DecisionBatchCard'
import { ReqAdvanceCard, ReqCloseoutCard, ReqDraftCard } from '../features/chat/RequirementCards'
import { useBoardCorrections } from './board-correction'
import { BoardCorrectionCard } from './BoardCorrectionCard'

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
 * 进来的是 `ReqProposalSeed` 那一族里「卡在某个状态、你不点就走不下去」的四种：
 * 草稿转正（`reqdraft`）、决策候选（`reqdecision`，按看板卡聚合）、列推进确认（`reqadvance`）、
 * 结项确认（`reqcloseout`）。
 *
 * **第五种是 #57 误挂纠正卡**：AI 提议把某张卡上的记录迁到另一张卡（`board_propose_correction`）。
 * 它不在消息流里、也不写 board.json，只能走 IPC `correctionList(sessionId)` 拿，所以由
 * `useBoardCorrections` 单独读、单独轮询；这里把它并入同一块停靠区与同一个高度预算。
 *
 * **不进的有**：`reqmove`（纯通知，没有待确认的东西）、`reqcard`（提议**新建**一条需求——
 * 答完即永久结束、不产生后续阻塞，而且自带近 300px 的编辑表单，放进来会挤掉真正阻塞的卡），
 * 以及原版自带的成员卡 / 模型引导卡 / 计划审批卡等（语义与看板无关，各有自己的位置）。
 *
 * ## 高度预算：只有一个，不按卡种分
 *
 * `max-height: min(300px, 45vh, calc(100vh - 320px))`。
 * 不给每个卡种各设阈值——阈值总量 = 卡种数 × 每类阈值，五六种卡时必然失效（用户已明确否决）。
 * 超预算时**整块**内部滚动，不是每张卡各滚一条：VS Code 自己踩过「两个独立滚动条」的坑。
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
  advances,
  drafts,
  closeouts,
  narrow
}: {
  /** 当前会话 id：已读集合按它分开记。空串 = 尚无会话（没有卡可谈，行为与单一集合一致）。 */
  sessionId: string
  groups: DecisionGroup[]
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
      ...groups.map((g) => `g:${g.cardId ?? `${g.seq}\u0000${g.cardTitle}`}`),
      ...advances.map((b) => `a:${b.id}`),
      ...closeouts.map((b) => `c:${b.id}`),
      ...corrections.map((c) => `x:${c.proposal.proposalId}`)
    ],
    [drafts, groups, advances, closeouts, corrections]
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

  const decisions = groups.reduce((n, g) => n + g.decisions.length, 0)
  const total = decisions + advances.length + drafts.length + closeouts.length + corrections.length
  if (total === 0) return null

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
    <section className={`cf-pending${collapsed ? ' is-collapsed' : ''}`} aria-label={t('cf.board.pendingDockTitle')}>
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
           接着是「要不要动这张卡」，G 是这张卡的收尾动作，压在最下面。 */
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
