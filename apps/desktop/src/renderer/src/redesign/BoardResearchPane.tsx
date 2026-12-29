/**
 * #222 调研页签：把一张卡上的调研材料（上下文简报 + 调研文档）读给人看。
 *
 * ## 形态（自上而下）
 *
 * 1. **调研问题**：每份简报一行头（档位徽标 + 问题 + 相对时间），按时间倒序，默认只展开最新一份；
 *    点另一份切过去，再点已展开的那份收起。
 * 2. **结论要点**（展开后）：需求重述一行、否掉的方案 / 不做什么 / 没查到各一列表；
 *    术语、验收标准、外部验收、澄清过的歧义折叠进「展开详情」。
 * 3. **来源列表**（展开后）：条数标题 + 每行「标题截断 + 域名 + 发布时间 + 正文/摘要标注」；
 *    整行点击外链；超过 10 条时限高约 320px 内部滚动，底部给「共 N 条」。
 * 4. **文档链接**：图标 + 文件名 + 更新时间；点文件名开应用内只读预览，旁给「在文件夹中显示」。
 *    文件不在了的单条显示「文件已不在了」，不整页报错。
 *
 * ## 为什么只读
 *
 * 调研材料是 AI 产出的证据（#180 生成、#100 校验），人在这一页只看不写；写入通道是
 * `board_update` 的 `research` 指针参数（主进程侧另派），不在渲染层放编辑入口。
 *
 * 数据取数在 `board-research.ts`（`useResearch`），本文件只负责渲染与展开 / 预览这类本地状态。
 */
import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import type { BriefCitation, BriefTerm, ResearchBrief } from '../../../shared/research-brief'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { activityLabel } from './board-shared'
import { fill } from './shell-common'
import {
  briefKey,
  citationDepth,
  docDirName,
  domainOf,
  isHttpUrl,
  loadBriefBody,
  type ResearchDocItem,
  type ResearchState
} from './board-research'

type Translate = ReturnType<typeof useI18n>['t']

/* 档位徽标文案：0 不检索 / 1 本地 / 2 联网。档位来自简报的 `tier`（`shared/research-brief.ts`）。 */
const TIER_LABEL_KEY: Record<0 | 1 | 2, string> = {
  0: 'cf.board.researchTier0',
  1: 'cf.board.researchTier1',
  2: 'cf.board.researchTier2'
}

function TierBadge({ tier, t }: { tier: 0 | 1 | 2; t: Translate }): React.JSX.Element {
  return <span className={`cf-badge bd__rstier${tier === 2 ? ' is-accent' : ''}`}>{t(TIER_LABEL_KEY[tier])}</span>
}

/** 一组「标签 + 列表」的要点块（否掉的方案 / 不做什么 / 没查到 / 展开详情里的各类）。空数组不渲染。 */
function FindList({ label, items }: { label: string; items: React.ReactNode[] }): React.JSX.Element | null {
  if (items.length === 0) return null
  return (
    <div className="bd__rslist">
      <div className="bd__rslabel">{label}</div>
      <ul className="bd__rsitems">
        {items.map((it, i) => (
          <li key={i} className="bd__rsitem">
            {it}
          </li>
        ))}
      </ul>
    </div>
  )
}

function termText(term: BriefTerm): string {
  if (term.plain && term.term) return `${term.term}：${term.plain}`
  return term.term || term.plain || ''
}

/**
 * 结论要点：默认只看 4 项（需求重述 / 否掉的方案 / 不做什么 / 没查到），
 * 其余（术语 / 验收标准 / 外部验收 / 澄清过的歧义）折叠在「展开详情」里。
 */
function BriefFindings({
  brief,
  detailsOpen,
  onToggleDetails
}: {
  brief: ResearchBrief
  detailsOpen: boolean
  onToggleDetails: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const rejected = brief.rejected ?? []
  const outOfScope = brief.outOfScope ?? []
  const gaps = brief.gaps ?? []
  const terms = brief.terms ?? []
  const acceptance = brief.acceptance ?? []
  const externalAcceptance = brief.externalAcceptance ?? []
  const clarifications = brief.clarifications ?? []
  const hasTop = Boolean(brief.restatement) || rejected.length > 0 || outOfScope.length > 0 || gaps.length > 0
  const hasDetails =
    terms.length > 0 || acceptance.length > 0 || externalAcceptance.length > 0 || clarifications.length > 0

  return (
    <div className="bd__rsfind">
      {!hasTop && <div className="bd__rsnone">{t('cf.board.researchNoFindings')}</div>}
      {brief.restatement && (
        <div className="bd__rsrest">
          <span className="bd__rslabel">{t('cf.board.researchRestatement')}</span>
          <span className="bd__rsresttext" title={brief.restatement}>
            {brief.restatement}
          </span>
        </div>
      )}
      <FindList label={t('cf.board.researchRejected')} items={rejected} />
      <FindList label={t('cf.board.researchOutOfScope')} items={outOfScope} />
      <FindList label={t('cf.board.researchGaps')} items={gaps} />
      {hasDetails && (
        <>
          <button
            type="button"
            className="bd__rsmore"
            aria-expanded={detailsOpen}
            onClick={onToggleDetails}
          >
            {detailsOpen ? t('cf.board.researchDetailsHide') : t('cf.board.researchDetailsShow')}
          </button>
          {detailsOpen && (
            <div className="bd__rsdetails">
              <FindList label={t('cf.board.researchTerms')} items={terms.map(termText)} />
              <FindList label={t('cf.board.researchAcceptance')} items={acceptance} />
              <FindList label={t('cf.board.researchExternalAcceptance')} items={externalAcceptance} />
              <FindList
                label={t('cf.board.researchClarifications')}
                items={clarifications.map((c) => `${c.question} → ${c.chosen}`)}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

/** 一条来源：标题截断 + 域名 + 发布时间 + 正文/摘要标注；整行是外链（非法协议只当纯文本）。 */
function CitationRow({ c }: { c: BriefCitation }): React.JSX.Element {
  const { t } = useI18n()
  const depth = citationDepth(c)
  const title = c.title?.trim() || c.url
  const domain = domainOf(c.url)
  const body = (
    <>
      <span className="bd__rscitetitle">{title}</span>
      <span className="bd__rscitemeta">
        {domain && <span className="bd__rscitedomain">{domain}</span>}
        {c.publishedDate && <span className="bd__rscitedate">{c.publishedDate}</span>}
        {depth === 'snippet' && (
          <span className="cf-badge bd__rsdepth">{t('cf.board.researchDepthAbstract')}</span>
        )}
      </span>
    </>
  )
  if (!isHttpUrl(c.url)) {
    return (
      <div className="bd__rscite is-plain" title={c.url}>
        {body}
      </div>
    )
  }
  return (
    <a className="bd__rscite" href={c.url} target="_blank" rel="noreferrer" title={c.url}>
      {body}
    </a>
  )
}

/** 来源列表：条数标题 + 限高内部滚动的列表 + 底部「共 N 条」。 */
function CitationList({ citations }: { citations: BriefCitation[] }): React.JSX.Element | null {
  const { t } = useI18n()
  if (citations.length === 0) return null
  return (
    <div className="bd__rscites">
      <div className="bd__rscitehd">
        <span className="bd__rslabel">{t('cf.board.researchSources')}</span>
        <span className="bd__rsn">{citations.length}</span>
      </div>
      <ul className="bd__rscitelist">
        {citations.map((c, i) => (
          <li key={`${c.url}#${i}`} className="bd__rsciterow">
            <CitationRow c={c} />
          </li>
        ))}
      </ul>
      <div className="bd__rscitefoot">{fill(t('cf.board.researchSourceCount'), { n: String(citations.length) })}</div>
    </div>
  )
}

/** 文档链接列表：「在文件夹中显示」走已有的 `fs.revealFolder`（原型阶段先打开所在目录）。 */
function DocList({
  docs,
  onPreview
}: {
  docs: ResearchDocItem[]
  onPreview: (doc: ResearchDocItem) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()

  async function reveal(doc: ResearchDocItem): Promise<void> {
    const deva = (window as unknown as { deva?: { fs?: { revealFolder?: (dir: string) => Promise<unknown> } } }).deva
    try {
      await deva?.fs?.revealFolder?.(docDirName(doc.path))
    } catch {
      /* 打开目录失败不拦提示：原型阶段只有 toast 反馈，真实结果由 #180 的通道给 */
    }
    toast.show({ variant: 'success', message: t('cf.board.researchRevealDone') })
  }

  return (
    <div className="bd__rsdocs">
      <div className="bd__rslabel">{t('cf.board.researchDocs')}</div>
      <ul className="bd__rsdoclist">
        {docs.map((doc) => (
          <li key={doc.path} className="bd__rsdocrow">
            <FileText size={14} aria-hidden className="bd__rsdocicon" />
            {doc.exists ? (
              <>
                <button
                  type="button"
                  className="bd__rsdocname"
                  title={doc.path}
                  onClick={() => onPreview(doc)}
                >
                  {doc.name}
                </button>
                <span className="bd__rsdoctime">{activityLabel(doc.updatedAt, t)}</span>
                <button
                  type="button"
                  className="btn btn--sm btn--ghost bd__rsdocreveal"
                  onClick={() => void reveal(doc)}
                >
                  {t('cf.board.researchReveal')}
                </button>
              </>
            ) : (
              <>
                <span className="bd__rsdocname is-missing" title={doc.path}>
                  {doc.name}
                </span>
                <span className="bd__rsdocgone">{t('cf.board.researchFileGone')}</span>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 应用内只读预览：复用产品弹窗骨架（`.cf-modal__backdrop` + `.cf-modal.is-editor` + 头部关闭）。 */
function DocPreview({ doc, onClose }: { doc: ResearchDocItem; onClose: () => void }): React.JSX.Element {
  const { t } = useI18n()
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="cf-modal__backdrop" onClick={onClose}>
      <div
        className="cf-modal is-editor bd__rspreview"
        role="dialog"
        aria-modal="true"
        aria-label={t('cf.board.researchPreviewTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cf-modal__head">
          <span className="cf-modal__title" title={doc.path}>
            {doc.name}
          </span>
          <button
            type="button"
            className="cf-modal__close"
            aria-label={t('cf.board.researchClose')}
            title={t('cf.board.researchClose')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        <pre className="bd__rspreviewbody">{doc.content || t('cf.board.researchFileGone')}</pre>
      </div>
    </div>
  )
}

/** 展开一份简报后看到的正文区：结论要点 + 来源列表（正文按需读，读不到只影响这一份）。 */
function BriefBody({
  sessionId,
  ts,
  body,
  detailsOpen,
  onToggleDetails
}: {
  sessionId: string
  ts: string
  body: ResearchBrief | null | undefined
  detailsOpen: boolean
  onToggleDetails: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  if (body === undefined) return <div className="bd__rsloading">{t('cf.board.researchLoading')}</div>
  if (body === null)
    return (
      <div className="bd__tabempty" data-brief={`${sessionId}@${ts}`}>
        {t('cf.board.researchBriefGone')}
      </div>
    )
  return (
    <>
      <BriefFindings brief={body} detailsOpen={detailsOpen} onToggleDetails={onToggleDetails} />
      <CitationList citations={body.citations ?? []} />
    </>
  )
}

export function BoardResearchPane({ state }: { state: ResearchState }): React.JSX.Element {
  const { t } = useI18n()
  const { briefs, docs } = state
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState<Record<string, boolean>>({})
  const [bodies, setBodies] = useState<Record<string, ResearchBrief | null>>({})
  const [preview, setPreview] = useState<ResearchDocItem | null>(null)

  const firstKey = briefs.length > 0 ? briefKey(briefs[0]) : null
  /* 默认只展开最新一份；简报列表换了（换卡 / 数据刷新）而当前展开的那份不在了就落回最新一份。 */
  useEffect(() => {
    setOpenKey((cur) => (cur && briefs.some((b) => briefKey(b) === cur) ? cur : firstKey))
  }, [firstKey, briefs])

  /* 展开的那份正文按需读一次：读不到记 null（单条显示「文件已不在了」），不整页报错。 */
  useEffect(() => {
    if (!openKey || bodies[openKey] !== undefined) return
    const item = briefs.find((b) => briefKey(b) === openKey)
    if (!item || item.missing) return
    let alive = true
    void loadBriefBody(item.sessionId, item.ts).then((body) => {
      if (alive) setBodies((prev) => ({ ...prev, [openKey]: body }))
    })
    return () => {
      alive = false
    }
  }, [openKey, briefs, bodies])

  if (briefs.length === 0 && docs.length === 0) {
    return (
      <section className="bd__dsec bd__rsec">
        <h2 className="bd__dsechd">{t('cf.board.research')}</h2>
        <div className="bd__tabempty">{t('cf.board.researchEmpty')}</div>
      </section>
    )
  }

  return (
    <section className="bd__dsec bd__rsec">
      <h2 className="bd__dsechd">{t('cf.board.research')}</h2>
      {briefs.length > 0 && (
        <div className="bd__rsbriefs">
          {briefs.map((b) => {
            const key = briefKey(b)
            const open = openKey === key
            return (
              <article key={key} className={`bd__rsbrief${open ? ' is-open' : ''}`} data-brief-ts={b.ts}>
                <button
                  type="button"
                  className="bd__rshead"
                  aria-expanded={open}
                  onClick={() => setOpenKey(open ? null : key)}
                >
                  {b.tier !== null && <TierBadge tier={b.tier} t={t} />}
                  <span className={`bd__rsquery${b.missing ? ' is-missing' : ''}`} title={b.query || undefined}>
                    {b.missing ? t('cf.board.researchBriefGone') : b.query || t('cf.board.researchUntitled')}
                  </span>
                  {b.generatedAt !== null && <span className="bd__rstime">{activityLabel(b.generatedAt, t)}</span>}
                </button>
                {open && !b.missing && (
                  <div className="bd__rsbody">
                    <BriefBody
                      sessionId={b.sessionId}
                      ts={b.ts}
                      body={bodies[key]}
                      detailsOpen={Boolean(detailOpen[key])}
                      onToggleDetails={() => setDetailOpen((prev) => ({ ...prev, [key]: !prev[key] }))}
                    />
                  </div>
                )}
              </article>
            )
          })}
        </div>
      )}
      {docs.length > 0 && <DocList docs={docs} onPreview={setPreview} />}
      {preview && <DocPreview doc={preview} onClose={() => setPreview(null)} />}
    </section>
  )
}
