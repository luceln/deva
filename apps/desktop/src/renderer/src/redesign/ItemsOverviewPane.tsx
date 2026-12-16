import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type {
  ItemsOverview,
  OverviewActive,
  OverviewCard,
  OverviewDone,
  OverviewSession,
  OverviewWait
} from '../../../shared/items-overview'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'

/** 展开后先露这么多条，其余折成「还有 N 条」（Claude agent view 同口径：已完成组只占剩余高度）。 */
const DONE_PREVIEW = 3

/** 行内一枚小标：文字 + 是否走「在动」的主题色。 */
interface Chip {
  text: string
  live?: boolean
}

/**
 * 左栏「最近事项」面板：整列替换会话列表（`Rail.tsx` 的 `overviewView`），不新增列、不改列宽。
 *
 * ## 口径全部在主进程（#59）
 *
 * 三组（等你处理 / 进行中 / 刚完成）、7 天窗口、`daysAgo` / `activityDaysAgo`、`badge` 都是
 * `items:overview` 下发的现成结果，这里**不再自己按时间戳分组或算天数**：主进程一份、界面一份
 * 迟早会出现「同一张卡两处说法不一样」。界面只做三件事：挑行内文案、折长出、点一下回到原处。
 *
 * ## 行怎么点
 *
 * `kind === 'card'` 点进卡详情（`onOpenBoardCard`）；`kind === 'session'` 切回那个会话
 * （`onOpenThread`）。另一侧的 `card` / `session` 是空形状，不读。
 */
export function ItemsOverviewPane({
  data,
  failed,
  onRetry,
  onOpenThread,
  onOpenBoardCard
}: {
  data: ItemsOverview | null
  /** 取数失败（`data` 为 null 时才有意义）：给一句话 + 重试，不拿空数据假装「没有事」。 */
  failed: boolean
  onRetry: () => void
  onOpenThread: (id: string) => void
  onOpenBoardCard: (cardId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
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

  if (data.wait.length === 0 && data.activeTotal === 0 && data.done.length === 0) {
    return <div className="cf-empty">{t('cf.items.empty')}</div>
  }

  const ageText = (days: number): string =>
    days <= 0 ? t('cf.items.today') : fill(t('cf.items.daysAgo'), { n: String(days) })

  /** 待决请求的种类细分：ask / plan / mount / dispatch；空串退回笼统的「等你处理」。 */
  const pendingText = (kind: OverviewSession['pendingKind']): string => {
    if (kind === 'ask') return t('cf.items.pendingAsk')
    if (kind === 'plan') return t('cf.items.pendingPlan')
    if (kind === 'mount') return t('cf.items.pendingMount')
    if (kind === 'dispatch') return t('cf.items.pendingDispatch')
    return t('cf.items.reasonPending')
  }

  const todoText = (s: OverviewSession): string => {
    const done = s.todos.items.filter((x) => x.status === 'completed').length
    return fill(t('cf.items.todoProgress'), { done: String(done), total: String(s.todos.items.length) })
  }

  /**
   * 进行中的小标：`running` / `todos` 是主进程协议值，其余是列名（`chips: [column]`）。
   * 列名查不到就**原样露出**这个字符串，绝不换成中性占位——露出来才看得出是漏了映射。
   */
  const activeChip = (chip: string, session: OverviewSession): Chip => {
    if (chip === 'running') return { text: t('cf.items.running'), live: true }
    if (chip === 'todos') return { text: `${t('cf.items.chipTodos')} ${todoText(session)}` }
    const key = (COLUMN_LABEL_KEY as Record<string, string | undefined>)[chip]
    return { text: key ? t(key) : chip }
  }

  const viaText = (via: OverviewDone['via']): string =>
    via === 'closed'
      ? t('cf.items.viaClosed')
      : via === 'todos'
        ? t('cf.items.viaTodos')
        : t('cf.items.viaMember')

  const meta = (chips: Chip[], age: number, note?: string): React.JSX.Element => (
    <span className="cf-items__meta">
      {chips.map((c, i) => (
        <span key={i} className={`cf-items__chip${c.live ? ' is-live' : ''}`}>
          {c.text}
        </span>
      ))}
      {note && <span className="cf-items__chip is-activity">{note}</span>}
      <span className="cf-items__age">{ageText(age)}</span>
    </span>
  )

  const cardRow = (key: string, card: OverviewCard, chips: Chip[], age: number): React.JSX.Element => {
    const claim = card.claims[0]
    const claimText = claim
      ? fill(t('cf.items.claimed'), { name: claim.name || claim.sessionId.slice(0, 8) })
      : ''
    return (
      <button key={key} className="cf-items__row" onClick={() => onOpenBoardCard(card.id)}>
        <span className="cf-items__title">
          <span className="cf-items__seq">#{card.seq}</span>
          {card.title}
        </span>
        {meta(chips, age, claimText)}
      </button>
    )
  }

  const sessionRow = (key: string, s: OverviewSession, chips: Chip[], age: number): React.JSX.Element => (
    <button key={key} className="cf-items__row" onClick={() => onOpenThread(s.id)}>
      <span className="cf-items__title">{s.title || t('chat.untitled')}</span>
      {meta(chips, age, s.activityText)}
    </button>
  )

  const waitRows = data.wait.map((row: OverviewWait) =>
    row.kind === 'card'
      ? cardRow(row.key, row.card, [{ text: t('cf.items.reasonClarify') }], row.daysAgo)
      : sessionRow(row.key, row.session, [{ text: pendingText(row.pendingKind) }], row.daysAgo)
  )

  const activeRows = data.active.map((row: OverviewActive) =>
    row.kind === 'card'
      ? cardRow(
          row.key,
          row.card,
          row.chips.map((c) => activeChip(c, row.session)),
          row.daysAgo
        )
      : sessionRow(
          row.key,
          row.session,
          row.chips.map((c) => activeChip(c, row.session)),
          row.daysAgo
        )
  )

  const doneRow = (row: OverviewDone): React.JSX.Element =>
    row.kind === 'card'
      ? cardRow(row.key, row.card, [{ text: viaText(row.via) }], row.daysAgo)
      : sessionRow(row.key, row.session, [{ text: viaText(row.via) }], row.daysAgo)

  /** 进行中超出 `activeLimit` 的条数：主进程只下发前 `activeLimit` 条，其余只能报个数。 */
  const restActive = Math.max(0, data.activeTotal - data.active.length)
  const shownDone = doneAll ? data.done : data.done.slice(0, DONE_PREVIEW)
  const restDone = data.done.length - shownDone.length

  return (
    <div className="cf-items">
      <div className="cf-items__window">
        {fill(t('cf.items.window'), { n: String(data.windowDays) })}
      </div>

      {data.wait.length > 0 && (
        <section className="cf-items__group is-wait">
          <div className="cf-items__hd">
            <span className="cf-items__hdt">{t('cf.items.groupWait')}</span>
            <span className="cf-items__hdc">{data.wait.length}</span>
          </div>
          <div className="cf-items__rows">{waitRows}</div>
        </section>
      )}

      {data.active.length > 0 && (
        <section className="cf-items__group">
          <div className="cf-items__hd">
            <span className="cf-items__hdt">{t('cf.items.groupActive')}</span>
            <span className="cf-items__hdc">{data.activeTotal}</span>
          </div>
          <div className="cf-items__rows">{activeRows}</div>
          {restActive > 0 && (
            <div className="cf-items__rest">{fill(t('cf.items.more'), { n: String(restActive) })}</div>
          )}
        </section>
      )}

      {data.done.length > 0 && (
        <section className="cf-items__group is-done">
          <button
            className="cf-items__hd is-btn"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((v) => !v)}
          >
            {doneOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="cf-items__hdt">{t('cf.items.groupDone')}</span>
            <span className="cf-items__hdc">{data.done.length}</span>
          </button>
          {doneOpen && (
            <>
              <div className="cf-items__rows is-done">{shownDone.map(doneRow)}</div>
              {restDone > 0 && (
                <button className="cf-items__more" onClick={() => setDoneAll(true)}>
                  {fill(t('cf.items.more'), { n: String(restDone) })}
                </button>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}
