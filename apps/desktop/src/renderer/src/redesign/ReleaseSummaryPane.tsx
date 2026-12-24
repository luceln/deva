import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'
import {
  groupSummaryLine,
  parseCommitSubject,
  type ReleaseCardRef,
  type ReleaseCardStat,
  type ReleaseSummary
} from './release-summary'

/** 卡片视图的分组顺序（与看板侧栏一致：需求 / Bug / 归类）。 */
const KIND_ORDER: ReleaseCardRef['kind'][] = ['req', 'bug', 'category']

/**
 * 左栏「变更汇总」面板：整列替换会话列表（`Rail.tsx` 的 `releaseView`），
 * 与「最近事项」（`ItemsOverviewPane`）同一套整栏替换结构，不新增列、不改列宽。
 *
 * ## 两个视图，共用一次取数
 *
 * 顶部「事项 / 卡片」切换。**两视图始终挂载**（用 `hidden` 隐藏其一），所以：
 * 切换不重新取数、不重新计算（`useMemo` 依赖 `data`）、不丢滚动位置（切前存、切后还原 `.cf-list` 的 scrollTop）。
 *
 * ## 事项视图：按段
 *
 * 功能线 / 半成品 / 新建卡 / 未提交。`cardSource='none'`（没接看板、只能按提交归并）时
 * 只出 **功能线 / 未提交** 两段——半成品、新建卡都依赖看板数据，没有就整段不画。
 *
 * ## 卡片视图：按卡类型分组
 *
 * 需求 / Bug / 归类，顺序与看板侧栏一致；空分组照样出（与侧栏「空归类也在」同口径），组内按 `seq` 降序。
 *
 * ## 视觉层次
 *
 * 段标题（12 / 600 / `--fg-muted`）→ 卡条目（13 / 600 / `--fg`，一条一张 1px 边框的卡）→
 * 次级信息（提交说明 12 / `--fg-muted`，sha 与日期 11 / `--fg-subtle`）。样式见 `redesign.css` 的 `.cf-rel__*`。
 *
 * ## 已删卡
 *
 * `cardRef.title` 为空串代表这张卡已被删：显示「#N 已不存在」、不可点、不崩。`cardRef=null`（`scope` 线）同样不可点。
 */
export function ReleaseSummaryPane({
  data,
  failed,
  onRetry,
  onOpenBoardCard
}: {
  data: ReleaseSummary | null
  failed: boolean
  onRetry: () => void
  /** 打开看板卡详情（复用外壳层 `boardScreen` 那条既有入口，不新造跳转）。 */
  onOpenBoardCard: (cardId: string) => void
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const [view, setView] = useState<'items' | 'cards'>('items')
  /** 未完成归类段里哪几条归类展开了未完成子卡（默认收起，key 见 `incKey`）。 */
  const [openIncomplete, setOpenIncomplete] = useState<Record<string, boolean>>({})
  const rootRef = useRef<HTMLDivElement>(null)
  /** 两个视图各自的滚动位置（滚动容器是外层 `.cf-list`，不是本面板）。 */
  const scrollPos = useRef<{ items: number; cards: number }>({ items: 0, cards: 0 })

  const scroller = (): HTMLElement | null =>
    (rootRef.current?.closest('.cf-list') as HTMLElement | null) ?? null

  const switchView = (next: 'items' | 'cards'): void => {
    if (next === view) return
    const sc = scroller()
    if (sc) scrollPos.current[view] = sc.scrollTop
    setView(next)
  }

  /* 切到新视图后把它的滚动位置还原（两视图都在 DOM 里，隐藏的那份不占高度）。 */
  useEffect(() => {
    const sc = scroller()
    if (sc) sc.scrollTop = scrollPos.current[view]
  }, [view])

  const fmtDate = (ms: number): string =>
    new Date(ms).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    })

  const colText = (column: string): string => {
    const key = (COLUMN_LABEL_KEY as Record<string, string | undefined>)[column]
    return key ? t(key) : column
  }

  /** 卡片视图按类型分组（顺序固定、空组保留）；组内 seq 降序。 */
  const grouped = useMemo(() => {
    const map: Record<ReleaseCardRef['kind'], ReleaseCardStat[]> = { req: [], bug: [], category: [] }
    for (const c of data?.cards ?? []) {
      if (map[c.cardRef.kind]) map[c.cardRef.kind].push(c)
    }
    for (const k of KIND_ORDER) map[k].sort((a, b) => b.cardRef.seq - a.cardRef.seq)
    return map
  }, [data])

  /* 半成品理由：从 `cards` 里按 cardId 取，`halfDone` 只给 CardRef 不带理由。 */
  const reasonOf = (cardId: string): string =>
    data?.cards.find((c) => c.cardRef.cardId === cardId)?.halfDoneReason ?? ''

  /**
   * 卡条目标题行：`#seq 标题`。有标题就可点（打开卡详情），已删卡（`title===''`）/ `cardId===''` 不可点。
   * 标题最多两行、超出省略，全文挂 `title`；序号是次级信息（11px `--fg-subtle`）。
   */
  const cardHead = (ref: ReleaseCardRef): React.JSX.Element => {
    const missing = ref.title === ''
    const clickable = !missing && ref.cardId !== ''
    const label = missing ? fill(t('cf.release.cardMissing'), { seq: String(ref.seq) }) : `#${ref.seq} ${ref.title}`
    const inner = (
      <span className="cf-rel__cardtitle" title={label}>
        {missing ? (
          <span className="cf-rel__missing">{label}</span>
        ) : (
          <>
            <span className="cf-items__seq">#{ref.seq}</span>
            {ref.title}
          </>
        )}
      </span>
    )
    return clickable ? (
      <button type="button" className="cf-items__refcard cf-rel__cardhd" onClick={() => onOpenBoardCard(ref.cardId)}>
        {inner}
      </button>
    ) : (
      <div className="cf-items__refcard cf-rel__cardhd is-static">{inner}</div>
    )
  }

  const reasonLine = (reason: string): React.JSX.Element => (
    <div className="cf-setrow__note cf-setrow__note--warn cf-rel__reason" title={reason}>
      {reason}
    </div>
  )

  /** 所属归类副文（#150）：只有归属归类带着 `parentSeq` 时才出现。 */
  const parentLine = (ref: ReleaseCardRef): React.JSX.Element | null =>
    ref.parentSeq != null ? (
      <span className="cf-rel__parent">{fill(t('cf.release.parentReq'), { seq: String(ref.parentSeq) })}</span>
    ) : null

  /** 未完成归类段每一行归类的展开 key（已删卡也稳得住，用 seq 兜底）。 */
  const incKey = (ref: ReleaseCardRef): string => (ref.cardId || `seq:${ref.seq}`)

  /** 未完成归类警示里的归类名：「归类 #120「…」」；已删卡回落成「#120 已不存在」。 */
  const incompleteReqLabel = (ref: ReleaseCardRef): string =>
    ref.title === ''
      ? fill(t('cf.release.cardMissing'), { seq: String(ref.seq) })
      : fill(t('cf.release.incompleteReq'), { seq: String(ref.seq), title: ref.title })

  /** 顶部警示里一句「归类 #120…还有 N 张工作项未完成：」；分类可点就包成按钮。 */
  const incompleteLead = (ref: ReleaseCardRef, n: number): React.JSX.Element => {
    const text = fill(t('cf.release.incompleteLead'), {
      req: incompleteReqLabel(ref),
      n: String(n)
    })
    const clickable = ref.title !== '' && ref.cardId !== ''
    return clickable ? (
      <button
        type="button"
        className="cf-rel__warnref"
        title={text}
        onClick={() => onOpenBoardCard(ref.cardId)}
      >
        {text}
      </button>
    ) : (
      <span className="cf-rel__warnref is-static">{text}</span>
    )
  }

  /** 顶部警示里一张未完成子卡的短引用（`#121`），可点开详情；已删卡不可点。 */
  const incompleteChip = (ref: ReleaseCardRef, key: string): React.JSX.Element => {
    const missing = ref.title === ''
    const label = missing ? fill(t('cf.release.cardMissing'), { seq: String(ref.seq) }) : `#${ref.seq}`
    const tip = missing ? label : `#${ref.seq} ${ref.title}`
    return !missing && ref.cardId !== '' ? (
      <button
        key={key}
        type="button"
        className="cf-rel__warnchip"
        title={tip}
        onClick={() => onOpenBoardCard(ref.cardId)}
      >
        #{ref.seq}
      </button>
    ) : (
      <span key={key} className="cf-rel__warnchip is-static" title={tip}>
        #{ref.seq}
      </span>
    )
  }

  const section = (
    key: string,
    title: string,
    count: number | null,
    empty: string,
    content: React.ReactNode
  ): React.JSX.Element => (
    <section key={key} className="cf-rel__sec">
      <div className="cf-items__hd cf-rel__sechd">
        <span className="cf-items__hdt cf-rel__sectitle">{title}</span>
        {count != null && count > 0 && <span className="cf-items__hdc cf-rel__seccount">{count}</span>}
      </div>
      {count == null || count > 0 ? content : <div className="cf-rel__empty">{empty}</div>}
    </section>
  )

  if (!data) {
    return (
      <div className="cf-rel" ref={rootRef}>
        <div className="cf-empty">
          {failed ? t('cf.release.loadFailed') : t('cf.release.title')}
          {failed && (
            <button className="cf-empty__action" onClick={onRetry}>
              {t('cf.release.retry')}
            </button>
          )}
        </div>
      </div>
    )
  }

  const baseText =
    data.base.kind === 'none'
      ? t('cf.release.baseNone')
      : fill(t('cf.release.baseTag'), { name: data.base.name })
  const headText = fill(t('cf.release.ahead'), {
    n: String(data.ahead),
    branch: data.head.branch
  })

  const showCardSections = data.cardSource === 'board'

  /* ───────────── 事项视图 ───────────── */
  const itemsView = (
    <>
      {section(
        'lines',
        t('cf.release.secLines'),
        data.groups.length,
        t('cf.release.emptyLines'),
        <ul className="cf-rel__cards">
          {data.groups.map((g) => {
            /* 功能线主行：组内最能概括的一条提交说明（已删卡也有）；没有提交时回退成卡标题。 */
            const summary = g.cardRef ? groupSummaryLine(g.commits) : ''
            return (
              <li key={g.key} className="cf-rel__card">
                {g.cardRef ? (
                  summary ? (
                    <>
                      <div className="cf-rel__linesum" title={summary}>
                        {summary}
                      </div>
                      <div className="cf-rel__linefoot">
                        {cardHead(g.cardRef)}
                        {parentLine(g.cardRef)}
                        <span className="cf-rel__linecount">
                          {fill(t('cf.release.commitsCount'), { n: String(g.commits.length) })}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="cf-rel__linefoot">
                      {cardHead(g.cardRef)}
                      {parentLine(g.cardRef)}
                    </div>
                  )
                ) : (
                  <div className="cf-rel__scopetitle" title={g.title}>
                    {g.title}
                  </div>
                )}
                {g.commits.length > 0 && (
                  <ul className="cf-rel__commits">
                    {g.commits.map((c) => (
                      <li key={c.sha} className="cf-rel__commit">
                        <code className="cf-rel__sha">{c.sha.slice(0, 7)}</code>
                        <span className="cf-rel__cmsg" title={c.message}>
                          {parseCommitSubject(c.message).summary}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* 未完成归类（#150）：按归类成段，排在功能线之后、半成品之前；没有就整段不渲染。 */}
      {showCardSections &&
        data.incomplete.length > 0 &&
        section(
          'incomplete',
          t('cf.release.secIncomplete'),
          data.incomplete.length,
          '',
          <ul className="cf-rel__cards">
            {data.incomplete.map((inc) => {
              const key = incKey(inc.category)
              const open = !!openIncomplete[key]
              return (
                <li key={key} className="cf-rel__card cf-rel__inccard">
                  <div className="cf-rel__inchead">
                    <button
                      type="button"
                      className="cf-rel__inctoggle"
                      aria-expanded={open}
                      aria-label={open ? t('cf.release.collapseIncomplete') : t('cf.release.expandIncomplete')}
                      title={open ? t('cf.release.collapseIncomplete') : t('cf.release.expandIncomplete')}
                      onClick={() => setOpenIncomplete((prev) => ({ ...prev, [key]: !open }))}
                    >
                      {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                    </button>
                    <div className="cf-rel__incmain">
                      {cardHead(inc.category)}
                      <div className="cf-rel__meta">
                        <span className="cf-rel__metaitem">
                          {fill(t('cf.release.incompleteOpen'), { n: String(inc.open.length) })}
                        </span>
                        {inc.shelved > 0 && (
                          <span className="cf-rel__metaitem">
                            {fill(t('cf.release.incompleteShelved'), { n: String(inc.shelved) })}
                          </span>
                        )}
                        <span className="cf-rel__metaitem">
                          {fill(t('cf.release.incompleteStats'), {
                            delivered: String(inc.delivered),
                            dropped: String(inc.dropped)
                          })}
                        </span>
                      </div>
                    </div>
                  </div>
                  {open && inc.open.length > 0 && (
                    <ul className="cf-rel__inckids">
                      {inc.open.map((ref) => (
                        <li key={`${ref.cardId}-${ref.seq}`} className="cf-rel__inckid">
                          {cardHead(ref)}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        )}

      {showCardSections &&
        section(
          'half',
          t('cf.release.secHalf'),
          data.halfDone.length,
          t('cf.release.emptyHalf'),
          <ul className="cf-rel__cards">
            {data.halfDone.map((ref) => {
              const reason = reasonOf(ref.cardId)
              return (
                <li key={`${ref.cardId}-${ref.seq}`} className="cf-rel__card">
                  {cardHead(ref)}
                  {(ref.column || ref.parentSeq != null) && (
                    <div className="cf-rel__meta">
                      {ref.column && <span className="cf-badge">{colText(ref.column)}</span>}
                      {parentLine(ref)}
                    </div>
                  )}
                  {reason && reasonLine(reason)}
                </li>
              )
            })}
          </ul>
        )}

      {showCardSections &&
        section(
          'new',
          t('cf.release.secNew'),
          data.newCards.length,
          t('cf.release.emptyNew'),
          <ul className="cf-rel__cards">
            {data.newCards.map(({ cardRef, createdAt }) => (
              <li key={`${cardRef.cardId}-${cardRef.seq}`} className="cf-rel__card">
                {cardHead(cardRef)}
                <div className="cf-rel__meta">
                  {cardRef.column && <span className="cf-badge">{colText(cardRef.column)}</span>}
                  <span className="cf-rel__metaitem">
                    {fill(t('cf.release.newAt'), { date: fmtDate(createdAt) })}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}

      {section(
        'uncommitted',
        t('cf.release.secUncommitted'),
        /* 段头不挂计数：这里统计的是文件数，挂在段头会被读成「3 条事项」，下面一行已经写明。 */
        data.uncommitted.files > 0 ? null : 0,
        t('cf.release.emptyUncommitted'),
        <div className="cf-rel__card cf-rel__stat">
          {fill(t('cf.release.uncommittedStat'), {
            files: String(data.uncommitted.files),
            add: String(data.uncommitted.additions),
            del: String(data.uncommitted.deletions)
          })}
        </div>
      )}
    </>
  )

  /* ───────────── 卡片视图 ───────────── */
  const cardsView = (
    <>
      {KIND_ORDER.map((kind) => {
        const list = grouped[kind]
        const title = t(
          kind === 'req' ? 'cf.release.kindReq' : kind === 'bug' ? 'cf.release.kindBug' : 'cf.release.kindCategory'
        )
        return (
          <section key={kind} className="cf-rel__sec">
            <div className="cf-items__hd cf-rel__sechd">
              <span className="cf-items__hdt cf-rel__sectitle">{title}</span>
              <span className="cf-items__hdc cf-rel__seccount">{list.length}</span>
            </div>
            {list.length === 0 ? (
              <div className="cf-rel__empty">{t('cf.release.emptyGroup')}</div>
            ) : (
              <ul className="cf-rel__cards">
                {list.map((c) => (
                  <li key={`${c.cardRef.cardId}-${c.cardRef.seq}`} className="cf-rel__card">
                    {cardHead(c.cardRef)}
                    {(c.cardRef.column || c.draft || c.cardRef.closedAt != null || c.commitCount > 0) && (
                      <div className="cf-rel__meta">
                        {c.cardRef.column && <span className="cf-badge">{colText(c.cardRef.column)}</span>}
                        {c.draft && <span className="cf-badge is-accent">{t('cf.release.draft')}</span>}
                        {c.cardRef.closedAt != null && (
                          <span className="cf-rel__metaitem">
                            {fill(t('cf.release.closedAt'), { date: fmtDate(c.cardRef.closedAt) })}
                          </span>
                        )}
                        {c.commitCount > 0 && (
                          <span className="cf-rel__metaitem">
                            {fill(t('cf.release.commitsCount'), { n: String(c.commitCount) })}
                          </span>
                        )}
                      </div>
                    )}
                    {c.halfDoneReason && reasonLine(c.halfDoneReason)}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </>
  )

  return (
    <div className="cf-rel" ref={rootRef}>
      <div className="cf-items__window cf-rel__summary">
        <div className="cf-rel__base">{baseText}</div>
        <div className="cf-rel__ahead">{headText}</div>
      </div>
      {data.note && <div className="cf-rel__note">{data.note}</div>}

      {/* 发版完整性警示（#150）：两视图共用，本次涉及的归类还有未完成工作项就逐条列出；
         不硬拦发版，只把未完成清单和入口摆到最上面。 */}
      {data.incomplete.length > 0 && (
        <div className="cf-rel__warn" role="alert">
          <div className="cf-rel__warnhd">
            <AlertTriangle size={14} aria-hidden />
            <span>{t('cf.release.warnTitle')}</span>
          </div>
          <ul className="cf-rel__warnlist">
            {data.incomplete.map((inc) => (
              <li key={`w-${incKey(inc.category)}`} className="cf-rel__warnitem">
                <div className="cf-rel__warnline">
                  {incompleteLead(inc.category, inc.open.length)}
                  {inc.shelved > 0 && (
                    <span className="cf-rel__warnshelved">
                      {fill(t('cf.release.incompleteShelved'), { n: String(inc.shelved) })}
                    </span>
                  )}
                </div>
                {inc.open.length > 0 && (
                  <div className="cf-rel__warnchips">
                    {inc.open.map((ref, i) => incompleteChip(ref, `${ref.cardId}-${ref.seq}-${i}`))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="cf-rel__segrow">
        <div className="cf-seg" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'items'}
            className={`cf-seg__opt${view === 'items' ? ' is-on' : ''}`}
            onClick={() => switchView('items')}
          >
            {t('cf.release.tabItems')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'cards'}
            className={`cf-seg__opt${view === 'cards' ? ' is-on' : ''}`}
            onClick={() => switchView('cards')}
          >
            {t('cf.release.tabCards')}
          </button>
        </div>
      </div>

      <div className="cf-rel__view" hidden={view !== 'items'}>
        {itemsView}
      </div>
      <div className="cf-rel__view" hidden={view !== 'cards'}>
        {cardsView}
      </div>
    </div>
  )
}
