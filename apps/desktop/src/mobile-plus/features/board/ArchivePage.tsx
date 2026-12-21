import { useState } from 'react'
import { ChevronLeft, RotateCcw, Undo2 } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { t } from '../../strings'
import type { PlusNav, PlusSource } from '../../plus-types'
import { Seg } from '../../primitives/Seg'
import { colLabel, formatDate, type MobileCol } from './board-model'

type ArchiveTab = 'closed' | 'trash'

/**
 * 归档页：已结项 / 回收站两个列表（对齐电脑端 `BoardArchive.tsx`）。
 * - 已结项行：结项于 + 原列 + 「重新打开」（回到结项时那一列，列不动）。
 * - 回收站行：移入回收站于 + 原列 + 剩余天数（30 天窗口，剩 3 天及以内标警示）+ 「恢复」。
 */
export function ArchivePage({ source, tab, nav }: { source?: PlusSource; tab?: string; nav: PlusNav }): React.JSX.Element {
  const [view, setView] = useState<ArchiveTab>(tab === 'trash' ? 'trash' : 'closed')
  const readOnly = source?.readOnly === true
  const cards = source?.board.cards ?? []
  const list = cards.filter((c) => (view === 'closed' ? !!c.closedAt : !!c.discardedAt && !c.closedAt))

  return (
    <div className="page mx mx-archive">
      <div className="mx-top">
        <button type="button" className="ib mx-iconbtn" aria-label={t('boardBack')} onClick={nav.back}>
          <ChevronLeft size={26} strokeWidth={1.8} />
        </button>
        <h1 className="mx-top__title">{t('archiveTitle')}</h1>
      </div>
      <Seg<ArchiveTab>
        label={t('archiveTitle')}
        value={view}
        onChange={setView}
        items={[
          { key: 'closed', label: t('archiveClosed') },
          { key: 'trash', label: t('archiveTrash') }
        ]}
      />
      <div className="mx-scroll">
        {list.length === 0 ? (
          <div className="mx-empty">
            <div>{view === 'closed' ? t('boardClosedEmpty') : t('boardTrashEmpty')}</div>
            <div className="mx-row__meta">{view === 'closed' ? t('boardClosedEmptyHint') : t('boardTrashEmptyHint')}</div>
          </div>
        ) : (
          <div className="mx-group__body" style={{ paddingTop: 8 }}>
            {list.map((c) => (
              <ArchiveRow
                key={c.id}
                card={c}
                tab={view}
                readOnly={readOnly}
                onOpen={() => nav.openCard(c.id)}
                onReopen={() => {
                  const col = c.column as MobileCol
                  void source?.act.reopenClosed(c.id).then((r) => {
                    if (r.ok) nav.toast(t('boardReopenedToColumn', { col: colLabel(col) }))
                  })
                }}
                onRestore={() => {
                  void source?.act.restore(c.id).then((r) => {
                    if (r.ok) nav.toast(t('boardTrashedRestored'))
                  })
                }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function ArchiveRow({
  card,
  tab,
  readOnly,
  onOpen,
  onReopen,
  onRestore
}: {
  card: BoardCard
  tab: ArchiveTab
  readOnly: boolean
  onOpen(): void
  onReopen(): void
  onRestore(): void
}): React.JSX.Element {
  return (
    <div className="mx-card" data-board-card={card.id}>
      <button type="button" className="mx-card__main" onClick={onOpen}>
        <span className="mx-card__title">
          #{card.seq} {card.title}
        </span>
        <span className="mx-card__meta">
          <span>
            {tab === 'closed'
              ? t('boardClosedAtMeta', { at: formatDate(card.closedAt) })
              : t('boardTrashedAtMeta', { at: formatDate(card.discardedAt) })}
          </span>
          <span>{t('boardWasColumn', { col: colLabel(card.column as MobileCol) })}</span>
          {tab === 'trash' && <TrashRemaining discardedAt={card.discardedAt} />}
        </span>
      </button>
      {tab === 'closed' ? (
        <button type="button" className="btn mx-btn mx-btn--sm" disabled={readOnly} onClick={onReopen}>
          <RotateCcw size={12} aria-hidden /> {t('boardReopen')}
        </button>
      ) : (
        <button type="button" className="btn mx-btn mx-btn--sm" disabled={readOnly} onClick={onRestore}>
          <Undo2 size={12} aria-hidden /> {t('archiveRestore')}
        </button>
      )}
    </div>
  )
}

/** 剩余天数：30 天窗口；已过期显示 0（电脑端 `TrashRemaining` 同口径）。 */
function TrashRemaining({ discardedAt }: { discardedAt?: number }): React.JSX.Element | null {
  if (typeof discardedAt !== 'number') return null
  const elapsedDays = Math.floor((Date.now() - discardedAt) / 86400000)
  const remain = Math.max(0, 30 - elapsedDays)
  return (
    <span className={`mx-chip${remain <= 3 ? ' mx-warn' : ''}`}>{t('boardRemainingDays', { n: remain })}</span>
  )
}
