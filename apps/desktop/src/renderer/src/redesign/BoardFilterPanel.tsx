import { createPortal } from 'react-dom'
import { FilterX } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { useAnchoredPopover } from './use-anchored-popover'
import { EMPTY_FILTERS, STALE_THRESHOLDS, type BoardFilters, type MissingKind } from './board-shared'

/** 侧栏原有筛选浮层，只迁移承载位置，不改变筛选口径。 */
export function BoardFilterPanel({
  anchor, filters, onFiltersChange, showDrafts, draftCount, onClose
}: {
  anchor: HTMLElement
  filters: BoardFilters
  onFiltersChange: (filters: BoardFilters) => void
  showDrafts: boolean
  draftCount: number
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  const active = filters.query.trim() !== '' || filters.stale !== 0 || filters.missing !== null || filters.drafts
  return createPortal(
    <div
      ref={ref}
      id="bd__filters_body"
      className="select-menu bd__filterpop"
      role="dialog"
      aria-label={t('cf.board.filtersLabel')}
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
    >
      {active && (
        <button className="btn btn--sm bd__clearfilters" type="button" onClick={() => onFiltersChange(EMPTY_FILTERS)}>
          <FilterX size={13} aria-hidden />{t('cf.board.clearFilters')}
        </button>
      )}
      <div className="bd__filtergroup">
        <div className="bd__filterlabel">{t('cf.board.filterStale')}</div>
        <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterStale')}>
          {[0, ...STALE_THRESHOLDS].map((days) => (
            <button
              key={days} type="button" role="radio" aria-checked={filters.stale === days}
              className={`cf-seg__opt${filters.stale === days ? ' is-on' : ''}`}
              onClick={() => onFiltersChange({ ...filters, stale: days })}
            >
              {days === 0 ? t('cf.board.staleNone') : fill(t('cf.board.staleOver'), { n: String(days) })}
            </button>
          ))}
        </div>
      </div>
      <div className="bd__filtergroup">
        <div className="bd__filterlabel">{t('cf.board.filterMissing')}</div>
        <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterMissing')}>
          {([[null, 'cf.board.missingNone'], ['noComment', 'cf.board.missingNoComment']] as Array<[MissingKind | null, string]>).map(([value, label]) => (
            <button
              key={String(value)} type="button" role="radio" aria-checked={filters.missing === value}
              className={`cf-seg__opt${filters.missing === value ? ' is-on' : ''}`}
              onClick={() => onFiltersChange({ ...filters, missing: value })}
            >{t(label)}</button>
          ))}
        </div>
      </div>
      {showDrafts && (
        <div className="bd__filtergroup">
          <div className="bd__filterlabel">{t('cf.board.filterDrafts')}</div>
          <div className="cf-seg bd__segfull" role="radiogroup" aria-label={t('cf.board.filterDrafts')}>
            {[false, true].map((value) => (
              <button
                key={String(value)} type="button" role="radio" aria-checked={filters.drafts === value}
                className={`cf-seg__opt${filters.drafts === value ? ' is-on' : ''}`}
                onClick={() => onFiltersChange({ ...filters, drafts: value })}
              >{value ? fill(t('cf.board.draftsOnly'), { n: String(draftCount) }) : t('cf.board.draftsAll')}</button>
            ))}
          </div>
        </div>
      )}
    </div>, document.body
  )
}
