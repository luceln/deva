import { useState } from 'react'
import { BookPlus, Check, Telescope } from 'lucide-react'
import type { KnowledgeSourceKind, ReqKnowledgeBlock, ReqResearchBlock } from '../../../shared/chat-protocol'
import { t } from '../../strings'
import type { PlusReqAct, PlusRequest } from '../../plus-types'
import { CardShell, DoubtButton, DoubtFoot, DoubtNote, Row, useDecide, useDoubt, type DoubtState } from './ReqShell'

const SOURCE_KIND_KEY: Record<
  KnowledgeSourceKind,
  | 'knowledgeSourceCloseoutStable'
  | 'knowledgeSourceNotes'
  | 'knowledgeSourceMemory'
  | 'knowledgeSourceNetwork'
  | 'knowledgeSourceManual'
> = {
  'closeout-stable': 'knowledgeSourceCloseoutStable',
  'notes-implemented': 'knowledgeSourceNotes',
  memory: 'knowledgeSourceMemory',
  network: 'knowledgeSourceNetwork',
  manual: 'knowledgeSourceManual'
}

function sourceText(b: ReqKnowledgeBlock): string {
  const src = b.source
  const kind = t(SOURCE_KIND_KEY[src.kind] ?? 'knowledgeSourceManual')
  const detail =
    src.kind === 'closeout-stable'
      ? src.seq !== undefined
        ? `#${src.seq}`
        : (src.cardId ?? '')
      : src.kind === 'memory'
        ? (src.memoryId ?? '')
        : (src.pointer ?? '')
  return detail ? t('knowledgeSourceWith', { kind, detail }) : kind
}

/** 待确认卡片的两个按钮（取消 / 确认）：知识入库与联网调研共用。 */
function DecideButtons({
  busy,
  acceptLabel,
  onReject,
  onAccept,
  doubt
}: {
  doubt: DoubtState
  busy: boolean
  acceptLabel: string
  onReject: () => void
  onAccept: () => void
}): React.JSX.Element {
  if (doubt.opening) return <DoubtFoot d={doubt} />
  return (
    <>
      <DoubtButton d={{ ...doubt, busy: busy || doubt.busy }} />
      <button type="button" className="btn btn--line mx-btn" disabled={busy} onClick={onReject}>
        {t('cancel')}
      </button>
      <button type="button" className="btn btn--primary mx-btn" disabled={busy} onClick={onAccept}>
        <Check size={14} aria-hidden /> {acceptLabel}
      </button>
    </>
  )
}

/** H 知识入库提议卡（电脑端 `ReqKnowledgeCard.tsx`）：确认入库 / 取消，详情带标签、来源、判重与取代提示。 */
export function KnowledgeCard({
  item,
  block: b,
  act
}: {
  item: PlusRequest
  block: ReqKnowledgeBlock
  act: PlusReqAct
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  const status = b.status ?? 'pending'
  const terminal = status === 'accepted' || status === 'rejected' || status === 'stale'
  const shownErr = err ?? b.error ?? null
  const terminalText =
    status === 'accepted'
      ? t('knowledgeDone')
      : status === 'stale'
        ? (b.error ?? t('knowledgeStale'))
        : t('knowledgeCanceled')
  return (
    <CardShell
      icon={<BookPlus size={18} />}
      title={b.title}
      kindLine={b.itemId ? `${t('reqKindKnowledge')}（${t('knowledgeUpdateBadge')}）` : t('reqKindKnowledge')}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        terminal ? (
          <span className="mx-row__meta">{terminalText}</span>
        ) : (
          <DecideButtons
            doubt={doubt}
            busy={busy || doubt.busy}
            acceptLabel={t('knowledgeAccept')}
            onReject={() => run('reject')}
            onAccept={() => run('accept')}
          />
        )
      }
    >
      {b.body && <Row k={t('knowledgeRowBody')} v={b.body} />}
      {b.tags.length > 0 && (
        <Row
          k={t('knowledgeRowTags')}
          v={
            <span className="mx-card__tags">
              {b.tags.map((tag, i) => (
                <span className="mx-tag" key={`${tag}-${i}`}>
                  {tag}
                </span>
              ))}
            </span>
          }
        />
      )}
      <Row k={t('knowledgeRowSource')} v={sourceText(b)} />
      {b.dupOf && (
        <p className="mx-row__meta">{t('knowledgeDupHint', { title: b.dupOf.title, id: b.dupOf.id })}</p>
      )}
      {b.supersedes && <p className="mx-row__meta">{t('knowledgeSupersedesHint', { id: b.supersedes })}</p>}
      {!terminal && doubt.opening && <DoubtNote d={doubt} />}
      {!terminal && doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
      {!terminal && doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {shownErr && <Row k={t('reqErr')} v={shownErr} />}
    </CardShell>
  )
}

/** I 联网调研确认卡（电脑端 `ReqResearchCard.tsx`）：同意联网 / 取消，详情带本地结果、缺口、拟查问题与轮数上限。 */
export function ResearchCard({
  item,
  block: b,
  act
}: {
  item: PlusRequest
  block: ReqResearchBlock
  act: PlusReqAct
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const { busy, err, run } = useDecide(act, item)
  const doubt = useDoubt(act, item)
  const status = b.status ?? 'pending'
  const terminal = status === 'accepted' || status === 'rejected'
  const shownErr = err ?? b.error ?? null
  const found = b.found.trim() || t('researchFoundEmpty')
  return (
    <CardShell
      icon={<Telescope size={18} />}
      title={b.query}
      kindLine={t('reqKindResearch')}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      acts={
        terminal ? (
          <span className="mx-row__meta">{status === 'accepted' ? t('researchDone') : t('researchCanceled')}</span>
        ) : (
          <DecideButtons
            doubt={doubt}
            busy={busy || doubt.busy}
            acceptLabel={t('researchAccept')}
            onReject={() => run('reject')}
            onAccept={() => run('accept')}
          />
        )
      }
    >
      <Row k={t('researchRowFound')} v={found} />
      {b.gaps.length > 0 && (
        <Row
          k={t('researchRowGaps')}
          v={
            <span className="mx-req__lines">
              {b.gaps.map((g, i) => (
                <span key={`gap-${i}`}>{g}</span>
              ))}
            </span>
          }
        />
      )}
      {b.queries.length > 0 && (
        <Row
          k={t('researchRowQueries')}
          v={
            <span className="mx-req__lines">
              {b.queries.map((q, i) => (
                <span key={`query-${i}`}>{q}</span>
              ))}
            </span>
          }
        />
      )}
      <Row k={t('researchRowRounds')} v={t('researchRoundsValue', { n: b.maxRounds })} />
      {!terminal && doubt.opening && <DoubtNote d={doubt} />}
      {!terminal && doubt.err && <Row k={t('reqErr')} v={doubt.err} />}
      {!terminal && doubt.sent && <Row k={t('reqDoubtNote')} v={t('reqDoubtSent')} />}
      {shownErr && <Row k={t('reqErr')} v={shownErr} />}
    </CardShell>
  )
}
