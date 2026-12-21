import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'
import { ItemsModelChip } from './ItemsModelChip'
import type { SentenceItem, SentenceOverview, SentenceState } from '../../../shared/items-overview'

/** 展开后每类先露这么多条，其余折成「还有 N 条」——一张事项挂十几张卡时不把左栏撑爆。 */
const REFS_PREVIEW = 4

/**
 * 左栏「最近事项」面板：整列替换会话列表（`Rail.tsx` 的 `overviewView`），不新增列、不改列宽。
 *
 * ## 阶段 A：一列「一句话事项」（#76，见 `notes/proposed/2026-12-17-items-sentence-overview-phase-a.md`）
 *
 * 旧版把卡与会话按三组摊成一串卡号与会话名，读不出「我现在在推哪几件事」。现在一条事项 = 一句人话 +
 * 一个状态位（等你处理 / 进行中 / 已完成），关联的卡与会话收进展开区。三条口径：
 *
 * - **三组退场为状态位**：不再按组切三段，列表按数据顺序排；「已完成」收进列表末尾的可折叠区。
 * - **归类卡不单独成行**：由数据侧（主进程 / mock）并进事项的关联卡，这里不再处理。
 * - **待决请求降级为原因**：`reasons` 是状态位后面的一串小字（等你回答 / 待澄清 / 在跑…），不单列。
 *   行上只显示最紧急的那一个（`reasons[0]`），展开后列出其余。
 *
 * ## 没有 AI 一句话时
 *
 * `summary` 是主进程下发的生成态：`pending` 出「正在整理…」占位（不是出错）；`unavailable` /
 * `modelUnavailable` 用关联卡 / 会话拼规则文案，并在面板顶部给一句原因（不弹窗、不留白）。
 *
 * ## 数据为空 vs 读不到
 *
 * `data === null` 是「没取到」（`failed` 时给一句话 + 重试），`data.items` 为空才是「真的没有在推进的事」——
 * 两者不能画成同一个样子（见 `use-items-overview.ts` 的注释）。
 */
export function ItemsOverviewPane({
  data,
  failed,
  onRetry,
  onOpenThread,
  onOpenBoardCard
}: {
  data: SentenceOverview | null
  /** 取数失败（`data` 为 null 时才有意义）：给一句话 + 重试，不拿空数据假装「没有事」。 */
  failed: boolean
  onRetry: () => void
  onOpenThread: (id: string) => void
  onOpenBoardCard: (cardId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  /** 当前展开的事项（同时只展开一条：左栏窄，两条一起展开就把别的挤走了）。 */
  const [openKey, setOpenKey] = useState<string | null>(null)
  /** 「已完成」默认折叠（用户扫的是在推进的事）。 */
  const [doneOpen, setDoneOpen] = useState(false)

  /* 模型贴片在三种状态下都留在面板顶部：它是「这些一句话由谁写」的设置，不是列表内容的一部分
     （没事项时也得能改，否则设置页那边一挪走就没有入口了）。 */
  if (!data) {
    return (
      <div className="cf-items">
        <ItemsModelChip />
        <div className="cf-empty">
          {failed ? t('cf.items.loadFailed') : t('cf.items.title')}
          {failed && (
            <button className="cf-empty__action" onClick={onRetry}>
              {t('cf.items.retry')}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (data.items.length === 0) {
    return (
      <div className="cf-items">
        <ItemsModelChip />
        <div className="cf-empty">{t('cf.items.empty')}</div>
      </div>
    )
  }

  const ageText = (days: number): string =>
    days <= 0 ? t('cf.items.today') : fill(t('cf.items.daysAgo'), { n: String(days) })

  const stateText = (s: SentenceState): string =>
    s === 'wait' ? t('cf.items.stateWait') : s === 'active' ? t('cf.items.stateActive') : t('cf.items.stateDone')

  /**
   * 状态位原因：只按 reason token 本身查，**不看合并后的 `state`**——合并后一条事项带着各成员自己的
   * 原因（`reasons` 里可能同时有 `building`（active）和 `closed` / `member` / `todos`（done）），
   * `state` 只是胜出的那个，拿它去查会把来自另一状态的原因漏成裸 token（`closed` 直接露英文）。
   *
   * 查表顺序：先问原因 token，再问看板列名（`building` / `planned` / `clarified` / `cancel` 这类），
   * 两处都查不到就**原样露出**这个字符串，绝不换成中性占位——露出来才看得出是漏了映射。
   *
   * `todos` 是唯一本身含义随状态走的 token（active = 清单还有未完成项，done = 清单做完了），
   * 合并后拿不到「每个 token 来自哪个状态」，这里统一用中性的「清单」——完成与否由行上的状态位
   * （进行中 / 已完成）交代，不在这里替 token 编一个可能说谎的完成态。
   */
  const REASON_KEY: Record<string, string> = {
    ask: 'cf.items.pendingAsk',
    plan: 'cf.items.pendingPlan',
    mount: 'cf.items.pendingMount',
    dispatch: 'cf.items.pendingDispatch',
    clarify: 'cf.items.reasonClarify',
    pending: 'cf.items.reasonPending',
    running: 'cf.items.running',
    todos: 'cf.items.chipTodos',
    closed: 'cf.items.viaClosed',
    member: 'cf.items.viaMember'
  }
  const reasonText = (r: string | undefined): string => {
    if (!r) return ''
    const key = REASON_KEY[r] ?? (COLUMN_LABEL_KEY as Record<string, string | undefined>)[r]
    return key ? t(key) : r
  }

  /** 一句话：有 AI 摘要用摘要；还没生成出占位；不可用出规则文案（拿第一条关联卡 / 会话的名字）。 */
  const sentenceText = (item: SentenceItem): string => {
    if (item.sentence) return item.sentence
    if (data.summary === 'pending') return t('cf.items.summarizing')
    const c = item.cards[0]
    if (c) return `#${c.seq} ${c.title}`
    const s = item.sessions[0]
    return s ? s.title || t('chat.untitled') : ''
  }

  const colText = (column: string): string => {
    const key = (COLUMN_LABEL_KEY as Record<string, string | undefined>)[column]
    return key ? t(key) : column
  }

  const itemRow = (item: SentenceItem): React.JSX.Element => {
    const open = openKey === item.key
    /*
     * 行上只显示最紧急的一个（主进程已按紧急度排好序，`reason === reasons[0]`），其余展开后列在
     * 关联卡 / 会话前面——合并后一条事项可能既等你回答、又挂着一张待澄清的卡，只露一条会让人以为另一条没了。
     * 界面不自己排优先级。
     */
    const topReason = reasonText(item.reasons[0] ?? item.reason)
    const restReasons = Array.from(new Set(item.reasons.slice(1)))
    /* 还没生成一句话时的占位（`summary === 'pending'`）：不是正文，按弱色画，别让人当成已生成的结果。 */
    const pending = !item.sentence && data.summary === 'pending'
    return (
      <li key={item.key} className="cf-items__item">
        <button
          type="button"
          className="cf-items__itemhd"
          aria-expanded={open}
          onClick={() => setOpenKey(open ? null : item.key)}
        >
          <span className="cf-items__itemmain">
            <span className="cf-items__itemline">
              <span className={`cf-items__state is-${item.state}`}>{stateText(item.state)}</span>
              <span
                className={`cf-items__sentence${pending ? ' is-placeholder' : ''}`}
                title={pending ? undefined : sentenceText(item)}
              >
                {sentenceText(item)}
              </span>
            </span>
            <span className="cf-items__meta">
              {topReason && <span className="cf-items__chip">{topReason}</span>}
              {item.cards.length > 0 && (
                <span className="cf-items__chip">
                  {fill(t('cf.items.cardCount'), { n: String(item.cards.length) })}
                </span>
              )}
              {item.sessions.length > 0 && (
                <span className="cf-items__chip">
                  {fill(t('cf.items.sessionCount'), { n: String(item.sessions.length) })}
                </span>
              )}
              <span className="cf-items__age">{ageText(item.daysAgo)}</span>
            </span>
          </span>
          <ChevronRight size={12} className={`cf-items__chev${open ? ' is-open' : ''}`} aria-hidden />
        </button>
        {open && (
          <div className="cf-items__refs">
            {restReasons.length > 0 && (
              <div className="cf-items__refgroup">
                <div className="cf-items__refhd">{t('cf.items.otherReasons')}</div>
                <div className="cf-items__reasons">
                  {restReasons.map((r) => (
                    <span key={r} className="cf-items__chip">
                      {reasonText(r)}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {item.cards.length > 0 && (
              <div className="cf-items__refgroup">
                <div className="cf-items__refhd">{t('cf.items.refsCards')}</div>
                {item.cards.slice(0, REFS_PREVIEW).map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    className="cf-items__refcard"
                    onClick={() => onOpenBoardCard(c.id)}
                  >
                    <span className="cf-items__reftitle">
                      <span className="cf-items__seq">#{c.seq}</span>
                      {c.title}
                    </span>
                    <span className="cf-items__chip">{colText(c.column)}</span>
                    <span className="cf-items__age">{ageText(c.activityDaysAgo)}</span>
                  </button>
                ))}
                {item.cards.length > REFS_PREVIEW && (
                  <div className="cf-items__rest">
                    {fill(t('cf.items.more'), { n: String(item.cards.length - REFS_PREVIEW) })}
                  </div>
                )}
              </div>
            )}
            {item.sessions.length > 0 && (
              <div className="cf-items__refgroup">
                <div className="cf-items__refhd">{t('cf.items.refsSessions')}</div>
                {item.sessions.slice(0, REFS_PREVIEW).map((s) => (
                  <button
                    type="button"
                    key={s.id}
                    className="cf-items__refsession"
                    onClick={() => onOpenThread(s.id)}
                  >
                    <span className="cf-items__reftitle">{s.title || t('chat.untitled')}</span>
                    <span className="cf-items__age">{ageText(s.activityDaysAgo)}</span>
                  </button>
                ))}
                {item.sessions.length > REFS_PREVIEW && (
                  <div className="cf-items__rest">
                    {fill(t('cf.items.more'), { n: String(item.sessions.length - REFS_PREVIEW) })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </li>
    )
  }

  const doneItems = data.items.filter((i) => i.state === 'done')
  const openItems = data.items.filter((i) => i.state !== 'done')

  return (
    <div className="cf-items">
      <div className="cf-items__window">
        {fill(t('cf.items.window'), { n: String(data.windowDays) })}
      </div>

      <ItemsModelChip />

      {/* 摘要不可用 / 模型不可用：一行说明为什么这句是规则文案（不是报错，不弹窗）。 */}
      {data.summary === 'unavailable' && (
        <div className="cf-items__summarynote">{t('cf.items.summarizeUnavailable')}</div>
      )}
      {data.summary === 'modelUnavailable' && (
        <div className="cf-items__summarynote">{t('cf.items.summarizeModelUnavailable')}</div>
      )}

      {openItems.length > 0 && <ul className="cf-items__list">{openItems.map(itemRow)}</ul>}

      {doneItems.length > 0 && (
        <section className="cf-items__group is-done">
          <button
            type="button"
            className="cf-items__hd is-btn"
            aria-expanded={doneOpen}
            onClick={() => setDoneOpen((v) => !v)}
          >
            {doneOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="cf-items__hdt">{t('cf.items.stateDone')}</span>
            <span className="cf-items__hdc">{doneItems.length}</span>
          </button>
          {doneOpen && <ul className="cf-items__list is-done">{doneItems.map(itemRow)}</ul>}
        </section>
      )}
    </div>
  )
}
