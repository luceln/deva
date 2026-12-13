import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { ItemsOverview, OverviewCard, OverviewSession } from '../../../shared/items-overview'
import type { SessionLiveState } from '../store/chat'
import { useI18n } from '../i18n/i18n'
import { fill, useRelativeTime } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'

/**
 * 最近事项的**分组口径**（纯函数，便于单独核对「同一件事不进两组」）。
 *
 * 四组来自用户原话的诉求：连着聊了好几件事，切走以后「前面有没有继续做、做成什么样」看不见。
 * 所以顺序按「离你多近」排：卡住等你的 → 在动的 → 刚做完的 → 一直没动的（灰着但不藏）。
 *
 * ## 三条去重规则
 *
 * 1. **有父卡的子卡不单独成行**，只在父卡行上标「N 个子卡」。主进程特意没滤子卡
 *    （`items-overview.ts` 注释：「子卡也是卡，界面按它归到父卡下面，别当两件事」）。
 * 2. **一个会话只进一组**：既有待处理、又在跑的会话算「等你处理」——你不动它就走不下去。
 * 3. **`cancel` 列的卡不进任何一组**：它是旁路终点（`board-protocol.ts:46`），既不是「在推进」，
 *    也不是「停了等你」，更不该在「N 天没动」里占一行提醒你去处理一张已经决定不做的卡。
 */
type Row =
  | { key: string; kind: 'card'; card: OverviewCard }
  | { key: string; kind: 'session'; session: OverviewSession }

interface Grouped {
  wait: Row[]
  active: Row[]
  done: OverviewCard[]
  stale: Row[]
  /** 父卡 id → 子卡数（只在父卡行上标一行字，不单独成行）。 */
  childCount: Map<string, number>
  /** 入口徽标：还没结束的事——等你处理 + 进行中 + 停滞，不含最近完成。 */
  total: number
}

export function groupOverview(
  data: ItemsOverview,
  sessionStates: Record<string, SessionLiveState>
): Grouped {
  const childCount = new Map<string, number>()
  const byId = new Map(data.openCards.map((c) => [c.id, c]))
  const top: OverviewCard[] = []
  for (const c of data.openCards) {
    // 父卡不在未结列表里（已结项 / 已删）时子卡自己成行，否则它会凭空消失。
    if (c.parentId && byId.has(c.parentId)) {
      childCount.set(c.parentId, (childCount.get(c.parentId) ?? 0) + 1)
      continue
    }
    if (c.column === 'cancel') continue
    top.push(c)
  }

  // 卡在澄清列 = 有分叉等你定，走不下去（`board-protocol.ts` 的工作流链起点）。
  const waitCards = top.filter((c) => c.column === 'clarify').sort((a, b) => a.daysAgo - b.daysAgo)
  const staleCards = top.filter((c) => c.column !== 'clarify' && c.stale).sort((a, b) => b.daysAgo - a.daysAgo)
  const movingCards = top
    .filter((c) => c.column !== 'clarify' && !c.stale)
    .sort((a, b) => a.daysAgo - b.daysAgo)

  const attention = data.sessions.filter((s) => sessionStates[s.id]?.attention)
  const running = data.sessions.filter((s) => s.running && !sessionStates[s.id]?.attention)
  const withTodos = data.sessions.filter(
    (s) =>
      !s.running &&
      !sessionStates[s.id]?.attention &&
      s.todos.id !== '' &&
      s.todos.items.some((x) => x.status !== 'completed')
  )

  const wait: Row[] = [
    ...waitCards.map((card) => ({ key: `c:${card.id}`, kind: 'card' as const, card })),
    ...attention.map((session) => ({ key: `s:${session.id}`, kind: 'session' as const, session }))
  ]
  const active: Row[] = [
    ...running.map((session) => ({ key: `s:${session.id}`, kind: 'session' as const, session })),
    ...movingCards.map((card) => ({ key: `c:${card.id}`, kind: 'card' as const, card })),
    ...withTodos.map((session) => ({ key: `s:${session.id}`, kind: 'session' as const, session }))
  ]
  const stale: Row[] = staleCards.map((card) => ({ key: `c:${card.id}`, kind: 'card' as const, card }))

  return {
    wait,
    active,
    done: data.closedCards,
    stale,
    childCount,
    total: wait.length + active.length + stale.length
  }
}

/** 展开后先露这么多条，其余折成「还有 N 条」（Claude agent view 同口径：已完成组只占剩余高度）。 */
const DONE_PREVIEW = 3

/**
 * 左栏「最近事项」面板：整列替换会话列表（`Rail.tsx` 的 `overviewView`），不新增列、不改列宽。
 *
 * 一个入口行 + 四组。组内行分两种：看板卡（`#序号 标题`）与会话（标题 + 在跑 / 清单进度）。
 * 挨着卡号就能点进卡详情，挨着会话名就能切回那个会话——用户要的是「顺着线索回去接着干」。
 */
export function ItemsOverviewPane({
  data,
  failed,
  sessionStates,
  onRetry,
  onOpenThread,
  onOpenBoardCard
}: {
  data: ItemsOverview | null
  /** 取数失败（`data` 为 null 时才有意义）：给一句话 + 重试，不拿空数据假装「没有事」。 */
  failed: boolean
  sessionStates: Record<string, SessionLiveState>
  onRetry: () => void
  onOpenThread: (id: string) => void
  onOpenBoardCard: (cardId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const rel = useRelativeTime()
  /** 「最近完成」默认折叠（用户扫的是在推进的事）；展开后仍只先露 `DONE_PREVIEW` 条。 */
  const [doneOpen, setDoneOpen] = useState(false)
  const [doneAll, setDoneAll] = useState(false)

  if (!data) {
    return (
      <div className="cf-empty">
        {failed ? t('cf.items.loadFailed') : t('cf.items.title')}
        {failed && (
          <button className="cf-empty__action" onClick={onRetry}>
            {t('cf.items.retry')}
          </button>
        )}
      </div>
    )
  }

  const g = groupOverview(data, sessionStates)
  if (g.total === 0 && g.done.length === 0) return <div className="cf-empty">{t('cf.items.empty')}</div>

  const agoText = (c: OverviewCard): string =>
    c.closedAt > 0
      ? fill(t('cf.items.doneAgo'), { n: String(c.daysAgo) })
      : c.daysAgo === 0
        ? t('cf.items.today')
        : fill(t('cf.items.daysAgo'), { n: String(c.daysAgo) })

  const row = (r: Row): React.JSX.Element => {
    if (r.kind === 'session') {
      const s = r.session
      const done = s.todos.items.filter((x) => x.status === 'completed').length
      const total = s.todos.items.length
      return (
        <button key={r.key} className="cf-items__row" onClick={() => onOpenThread(s.id)}>
          <span className="cf-items__title">{s.title || t('chat.untitled')}</span>
          <span className="cf-items__meta">
            {s.running && <span className="cf-items__chip is-live">{t('cf.items.running')}</span>}
            {total > 0 && (
              <span className="cf-items__chip">
                {fill(t('cf.items.todoProgress'), { done: String(done), total: String(total) })}
                {s.todos.title ? ` ${s.todos.title}` : ''}
              </span>
            )}
            <span className="cf-items__age">{rel(s.updatedAt)}</span>
          </span>
        </button>
      )
    }
    const c = r.card
    const kids = g.childCount.get(c.id) ?? 0
    const claim = c.claims[0]
    return (
      <button key={r.key} className="cf-items__row" onClick={() => onOpenBoardCard(c.id)}>
        <span className="cf-items__title">
          <span className="cf-items__seq">#{c.seq}</span>
          {c.title}
        </span>
        <span className="cf-items__meta">
          <span className="cf-items__chip">{t(COLUMN_LABEL_KEY[c.column])}</span>
          {kids > 0 && (
            <span className="cf-items__chip">{fill(t('cf.items.childCount'), { n: String(kids) })}</span>
          )}
          {claim && (
            <span className="cf-items__chip">
              {fill(t('cf.items.claimed'), { name: claim.name || claim.sessionId.slice(0, 8) })}
            </span>
          )}
          <span className="cf-items__age">{agoText(c)}</span>
        </span>
      </button>
    )
  }

  const group = (
    key: 'wait' | 'active' | 'stale',
    title: string,
    rows: Row[],
    cls = ''
  ): React.JSX.Element | null => {
    if (!rows.length) return null
    return (
      <section className={`cf-items__group${cls}`} key={key}>
        <div className="cf-items__hd">
          <span className="cf-items__hdt">{title}</span>
          <span className="cf-items__hdc">{rows.length}</span>
        </div>
        <div className="cf-items__rows">{rows.map(row)}</div>
      </section>
    )
  }

  const shownDone = doneAll ? g.done : g.done.slice(0, DONE_PREVIEW)
  const restDone = g.done.length - shownDone.length

  return (
    <div className="cf-items">
      {group('wait', t('cf.items.groupWait'), g.wait, ' is-wait')}
      {/* 会话那一半取自 `sessionStates[].attention`——那是**明确信号**（末条助手消息里有未答 `ask`、
          未决 `plan` / `mount`、待确认的名片，或该会话挂着未处理的成员卡），不是拿 `running` 或
          「很久没动」凑的近似。它仍有两个缺口：只覆盖本次运行打开过的会话，卡也只取待澄清列，
          所以组下小字把这两条都写明，不让人误以为「全局所有卡都在这儿」。 */}
      {g.wait.some((r) => r.kind === 'session') && (
        <div className="cf-items__note" title={t('cf.items.scopeSessions')}>
          {t('cf.items.scopeSessions')}
        </div>
      )}
      {group('active', t('cf.items.groupActive'), g.active)}

      {g.done.length > 0 && (
        <section className="cf-items__group is-done">
          <button
            className="cf-items__hd is-btn"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((v) => !v)}
          >
            {doneOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="cf-items__hdt">{t('cf.items.groupDone')}</span>
            <span className="cf-items__hdc">{g.done.length}</span>
          </button>
          {doneOpen && (
            <>
              <div className="cf-items__rows is-done">
                {shownDone.map((c) => row({ key: `d:${c.id}`, kind: 'card', card: c }))}
              </div>
              {restDone > 0 && (
                <button className="cf-items__more" onClick={() => setDoneAll(true)}>
                  {fill(t('cf.items.more'), { n: String(restDone) })}
                </button>
              )}
            </>
          )}
        </section>
      )}

      {group(
        'stale',
        fill(t('cf.items.groupStale'), { n: String(data.staleDays) }),
        g.stale,
        ' is-stale'
      )}
    </div>
  )
}
