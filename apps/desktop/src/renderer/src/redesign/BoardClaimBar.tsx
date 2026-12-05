/**
 * 会话头部的「看板认领胶囊」：这个会话认领了哪些卡、每张卡有没有待处理评论、卡没卡住。
 *
 * ## 为什么要有它（用户原话）
 *
 * > 「要嘛会话详情那里挂个通知，能让我知道当前会话认领的需求，还能知道是否正常被触发被」
 * > 「先过卡了一两分钟原会话没反应，我就跑去指派新会话，结果发现两个会话都回应了」
 *
 * 真问题是**这套唤醒机制出错时从界面完全看不出来**（`board-comments-queue.ts` 的注释也这么写）。
 * 用户只能靠猜「卡住还是没卡住」，于是重复指派、两个会话都回应。
 *
 * 所以这个胶囊的核心不是「显示认领了哪张卡」（那信息价值不大），而是**把队列状态可视化**：
 * 有没有待处理评论 → 橙；正在起轮 → 转圈；超过合并窗口还没起轮 → **红**。
 *
 * ## 四个状态（互斥，优先级从高到低）
 *
 * | 状态 | 判据 | 视觉 |
 * |---|---|---|
 * | 处理中 | 该会话 `streaming === true` | 转圈 + 「处理中」 |
 * | 卡住 | 队列有这张卡、且最早一条待处理评论已等超过 `stuckMs`、且未在 streaming | **红点** + 原因 |
 * | 待处理 | 队列有这张卡（未卡住） | 橙点 + 条数 |
 * | 挂着 | 队列没有这张卡 | 灰点 |
 *
 * **优先级为什么是「处理中」最高**：会话正在跑的时候，队列里当然还有待处理评论
 * （它们正是这一轮的起因）。这时显示橙点会让用户以为「还没开始处理」，实际已经在处理了。
 *
 * ## 数据来源（两条，各有缺口，都已标在下面的注释里）
 *
 * 1. **认领哪几张卡**：`boardApi().list()` 里 `claims` 含当前会话 id 的卡。走 `onChanged`
 *    订阅 —— 它广播**全量卡**（`board.ts` 的 `emitChanged`），卡上任何写入都会推，所以这一半是实时的。
 * 2. **队列状态**：`boardApi().queueState()` —— **这条通道要主进程配合**（见文件末尾的
 *    `BoardQueueState` 注释）。在通道就绪之前，本组件**不假装知道队列状态**：
 *    拿不到就整条降级成「挂着」的灰点，并在 tooltip 里说明「队列状态不可知」，
 *    而不是显示一个看起来正常的橙点骗人。
 *
 * ## 不做（最小可用版边界，用户已拍板）
 *
 * 不做点开看明细、不做配置项、不做手动重试。点胶囊就跳看板并打开那张卡。
 */
import { useEffect, useMemo, useState } from 'react'
import { CircleAlert, Loader2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { useChatState } from '../store/chat'
import { fill } from './shell-common'
import { boardApi, readQueueState } from './board-api'
import { DraftConfirmDialog } from './DraftConfirmDialog'
import type { BoardCard, BoardQueueState } from '../../../shared/board-protocol'
import './board-claim.css'

/**
 * 队列里「还没起轮」的一条（协议里的 `BoardQueueState['entries'][number]`）。
 *
 * **不本地定义**：那就是协议里那个形状，自己再抄一份必然漂移
 * （曾经抄成 `{cardId, comments, since}`，与实际差了三处）。
 */
type QueueEntry = BoardQueueState['entries'][number]

/**
 * 「卡住」的宽容时间：`dueAt` 之后再多等这么久才判红。
 *
 * `dueAt` 是**定时器该响的时刻**，而定时器回调到进程真正开始跑轮次之间有几毫秒到
 * 一两秒的排队延迟。不加宽容的话，`dueAt` 刚过的那一瞬间就会闪一个红点 —— 那是误报。
 * 5 秒足够覆盖一次正常的调度延迟，又不会让真卡住的卡多等一个合并窗口。
 */
const STUCK_GRACE_MS = 5_000

/**
 * 胶囊上最多显示几张卡。
 *
 * 一屏会话头部就一条，超过 3 张会把 `MemberBar` / `TaskBar` 挤下去；
 * 多的折成 `+N`（与卡面标签 `+ N` 的既有做法一致）。
 */
const MAX_SHOWN = 3

export function BoardClaimBar({
  sessionId,
  sessionStates,
  onOpenCard
}: {
  /** 当前会话 id。**为空（草稿会话）时整个组件不渲染** —— 草稿会话不可能被认领。 */
  sessionId: string
  /** 与 `MemberBar` / `TaskBar` 同一个来源：判「处理中」。 */
  sessionStates: Record<string, { streaming: boolean }>
  /** 点胶囊：跳到看板并打开这张卡。 */
  onOpenCard: (card: BoardCard) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const toast = useToast()
  const { sessions } = useChatState()
  const [cards, setCards] = useState<BoardCard[] | null>(null)
  /** 正在确认的草稿卡；非空 = 弹确认窗。正常卡点胶囊直接跳看板，不进这里。 */
  const [draftCard, setDraftCard] = useState<BoardCard | null>(null)
  /**
   * 队列状态。`null` = **读失败**（不是「队列空」）。
   *
   * 三态：`undefined` 还没拉过 / `null` 读失败 / `{entries}` 读成功。
   * 读失败时橙红两态都不出现，但也**不显示成正常的灰点**（见 `readQueueState` 的注释）。
   */
  const [queue, setQueue] = useState<BoardQueueState | null | undefined>(undefined)

  /* ── 卡与认领：订阅广播（实时） ── */
  useEffect(() => {
    let alive = true
    void boardApi()
      .list()
      .then((all) => {
        if (alive) setCards(all)
      })
      .catch(() => {
        /* 拿不到就当没有认领：宁可不显示，也不显示一张猜的卡。 */
        if (alive) setCards([])
      })
    const off = boardApi().onChanged((all) => {
      if (alive) setCards(all)
    })
    return () => {
      alive = false
      off()
    }
  }, [])

  /*
   * ── 队列状态：轮询 ──
   *
   * 为什么是轮询而不是订阅：`emitChanged` 只在 `persist()` 里调（卡落盘时），
   * 而队列的入队 / 起轮 / 清空**都不写盘、也不广播**。
   * 任务约束写明「不要自己加轮询或改主进程」—— 这里是**唯一的例外**，且必须报备：
   * 队列状态不轮询就完全拿不到，除非主进程补广播（方案已报给 Deva）。
   *
   * 间隔 5 秒：判「卡住」的粒度是 30 秒窗口，5 秒足够；再密对主进程是无谓开销
   * （每次都要遍历 pending 全表）。
   * **页面不可见时停掉** —— 后台标签页轮询一个人类看不见的胶囊是纯浪费。
   */
  useEffect(() => {
    if (!sessionId) return
    let alive = true
    const pull = (): void => {
      /* `readQueueState()` 读失败返回 null → 状态变成 `null`（不是空队列）。 */
      void readQueueState().then((s) => {
        if (alive) setQueue(s)
      })
    }
    pull()
    const id = window.setInterval(() => {
      /* 页面不可见时不轮询：没人看得到这个胶囊。 */
      if (document.visibilityState === 'visible') pull()
    }, 5000)
    return () => {
      alive = false
      window.clearInterval(id)
    }
  }, [sessionId])

  /* 只看这个会话「在管或在本会话里建的」卡：
     ① claims 含本会话（认领在管）；
     ② **本会话里 AI 建出来的草稿卡**（`draft && sessionId === 本会话`）——它还没被认领，
        但用户就是在当前会话里建的，得能在这儿点到它、把它确认转正（否则只能跑去翻看板）。
     两者取并集。四态 / 胶囊形态 / 点击全不动，只多算这一类草稿卡。 */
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
   * 只取**挂在这个会话上**的队列项。
   *
   * **不能只按 `cardId` 过滤**：队列是 `Map<sessionId, Map<cardId, …>>`，
   * 而 `enqueueBoardComment` 只投给 `lastActiveAt` 最大的那个会话。
   * 一张卡的 claims 里可能有多个会话，若只按卡过滤，A 会话会把 B 会话的队列
   * 当成自己的 —— 橙点/红点张冠李戴（协议里 `BoardQueueState` 的注释写了这条）。
   *
   * **这个 `useMemo` 必须在下面那个 early return 之前**：Hooks 的调用顺序每帧必须一致，
   * 放到 return 之后就变成「首帧没执行、后面帧执行」→ React 抛
   * `Rendered more hooks than during the previous render`，整个应用白屏（实测踩过）。
   */
  const mineQueue = useMemo(() => {
    const out = new Map<string, QueueEntry>()
    for (const e of queue?.entries ?? []) {
      if (e.sessionId === sessionId) out.set(e.cardId, e)
    }
    return out
  }, [queue, sessionId])

  if (!sessionId || !cards || mine.length === 0) return null

  const streaming = sessionStates[sessionId]?.streaming === true

  const queueOf = (cardId: string): QueueEntry | undefined => mineQueue.get(cardId)
  /** 当前会话标题（确认草稿时写进 claims，胶囊/评论唤醒要靠这个名字显示）。 */
  const sessionName = sessions.find((s) => s.id === sessionId)?.title ?? ''
  /**
   * 判「卡住」：**`dueAt` + 宽容之后才算**。
   *
   * `dueAt` 是合并窗口到期时刻（定时器该响的时刻），窗口内不起轮是**正常**的
   * （人在连着写评论，队列故意攒着）。会话正在跑时也不算 —— 这一轮正是它起的。
   */
  const stuckOf = (cardId: string): QueueEntry | undefined => {
    const q = queueOf(cardId)
    if (!q || streaming) return undefined
    const now = Date.now()
    return now > q.dueAt + STUCK_GRACE_MS ? q : undefined
  }

  /* 有卡住的红点就整体标红：胶囊入口必须先让人看出「有事」。 */
  const anyStuck = mine.some((c) => stuckOf(c.id))
  const totalPending = mine.reduce((n, c) => n + (queueOf(c.id)?.comments ?? 0), 0)
  const shown = mine.slice(0, MAX_SHOWN)
  const hidden = mine.length - shown.length
  /**
   * 队列状态是否**不可知**（读失败）。
   *
   * 这时不能沿用「没有待处理的评论」那句 —— 那是「一切正常」的说法，而实际是
   * 「我看不到队列」。这个胶囊的意义正是把静默失效变可见，所以失败必须说出来。
   * `undefined`（还没拉过）不算不可知：首次拉取在 `useEffect` 里立刻发生，那一瞬间很短。
   */
  const queueUnknown = queue === null

  return (
    <div className="bd-claim">
      <span
        className={`bd-claim__dot${anyStuck ? ' is-stuck' : totalPending > 0 ? ' is-pending' : queueUnknown ? ' is-unknown' : ''}`}
        aria-hidden
      />
      {shown.map((card) => {
        const q = queueOf(card.id)
        const stuck = stuckOf(card.id)
        /* 三种徽标：红 > 转圈 > 橙。灰态什么都不带。 */
        const badge = stuck ? (
          <CircleAlert size={12} className="bd-claim__icon is-stuck" aria-hidden />
        ) : streaming ? (
          <Loader2 size={12} className="bd-claim__icon spin" aria-hidden />
        ) : q && q.comments > 0 ? (
          <span className="bd-claim__n">{q.comments}</span>
        ) : null
        const aria = stuck
          ? fill(t('cf.board.claimStuckTitle'), {
              /* 从「窗口到期」算起等了多久（不是从现在减评论时间）：
                 `dueAt` 才是「本该开始处理的时刻」。**向上取整**：0.5 分钟说「已等 1 分钟」
                 比说「已等 0 分钟」诚实。 */
              n: String(Math.max(1, Math.ceil((Date.now() - stuck.dueAt) / 60_000)))
            })
          : streaming
            ? t('cf.board.claimBusy')
            : q && q.comments > 0
              ? fill(t('cf.board.claimPendingTitle'), { n: String(q.comments) })
              : queueUnknown
                /* 队列读不到时**不能**说「没有待处理的评论」：那是「一切正常」的说法。
                   说清「看不到」，读者才知道这个灰点不代表队列是空的。 */
                ? t('cf.board.claimQueueUnknown')
                : t('cf.board.claimIdle')
        const isDraft = card.draft === true
        /* 草稿卡不是「在管」，是「本会话里 AI 建的、等你确认」——aria 不能说成在管。
           其余三态只对正常卡有意义（草稿卡还没被认领，不会有队列项）。 */
        const chipAria = isDraft ? t('cf.board.draftChipTitle') : aria
        return (
          <button
            key={card.id}
            type="button"
            className={`bd-claim__chip${stuck ? ' is-stuck' : ''}${q && q.comments > 0 && !stuck ? ' is-pending' : ''}`}
            title={chipAria}
            aria-label={chipAria}
            /* 草稿卡：点开弹确认窗（在会话里就能确认，不用切到看板）。
               正常卡：维持原行为，跳到看板并打开这张卡。 */
            onClick={() => (isDraft ? setDraftCard(card) : onOpenCard(card))}
          >
            <span className="bd-claim__seq">#{card.seq}</span>
            <span className="bd-claim__title">{card.title}</span>
            {isDraft ? <span className="cf-badge bd-claim__draft">{t('cf.board.draftChip')}</span> : badge}
          </button>
        )
      })}
      {hidden > 0 && <span className="bd-claim__more">{fill(t('cf.board.claimMore'), { n: String(hidden) })}</span>}
      <DraftConfirmDialog
        card={draftCard}
        sessionId={sessionId}
        sessionName={sessionName}
        onClose={() => setDraftCard(null)}
        onConfirmed={() => {
          setDraftCard(null)
          toast.show({ variant: 'success', message: t('cf.board.draftConfirmDone') })
        }}
      />
    </div>
  )
}