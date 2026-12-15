/**
 * 归类详情：**归类身份 → 派生进度 → 子卡阅读区 → 证据区** 的单列阅读页。
 *
 * 归类不是「少了几个字段的需求」：它自己不进四阶段流转，价值在于组织子卡与汇总进度。
 * 所以这一屏不套需求详情骨架，也不做左右两栏（窄窗会堆叠）：
 * 自上而下是一条阅读轨道，子卡才是主位 —— 列表 / 阶段轨道可切换；
 * 描述 / 决策 / 动态 / 评论收在下方证据区，复用 `BoardCardTabs` 的归类页签白名单。
 *
 * 长标题、空归类、无子卡各自有明确版式：标题在身份区折行，空状态给出下一步入口。
 */
import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Columns3, Layers, List, Plus } from 'lucide-react'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { BoardCardTabs, type BoardCardTab } from './BoardCardTabs'
import { BoardCardTags } from './BoardCardProps'
import {
  COLUMN_LABEL_KEY,
  RENDERER_COLUMN_ORDER,
  activityLabel,
  categoryProgress,
  type RendererColumn
} from './board-shared'
import { fill } from './shell-common'
import type { BoardCardFull } from './board-api'

type KidView = 'list' | 'rail'

/** 子卡功能点进度：与 BoardCardFeatures 同算法（done + dropped 算已了结）。没有功能点返回 null。 */
function kidFeatureProgress(kid: BoardCardFull): { settled: number; total: number; pct: number } | null {
  const features = kid.features ?? []
  if (features.length === 0) return null
  const settled = features.filter((f) => f.status === 'done' || f.status === 'dropped').length
  return { settled, total: features.length, pct: Math.round((settled / features.length) * 100) }
}

export function BoardCategoryDetail({
  card,
  onBack,
  backLabel,
  projectName,
  kids,
  onOpenKid,
  tab,
  onTabChange,
  decisions,
  comments,
  renderPane,
  onAddChild,
  onOpenBoardView,
  tags,
  tagInput,
  onTagInput,
  onAddTags,
  onRemoveTag,
  readOnly = false
}: {
  card: BoardCardFull
  onBack: () => void
  backLabel?: string
  projectName?: string
  kids: BoardCardFull[]
  onOpenKid: (id: string) => void
  tab: BoardCardTab
  onTabChange: (tab: BoardCardTab) => void
  decisions: number
  comments: number
  renderPane: (tab: BoardCardTab) => React.ReactNode
  onAddChild?: () => void
  onOpenBoardView?: () => void
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  onAddTags: (raw: string) => void
  onRemoveTag: (tag: string) => void
  readOnly?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const [kidView, setKidView] = useState<KidView>('list')
  const progress = categoryProgress(kids)
  const pct = progress.total > 0 ? Math.round((progress.settled / progress.total) * 100) : 0
  const safeTab: BoardCardTab = tab === 'kids' ? 'desc' : tab

  const railCols = useMemo(() => {
    const byCol = new Map<string, BoardCardFull[]>()
    for (const kid of kids) {
      const list = byCol.get(kid.column)
      if (list) list.push(kid)
      else byCol.set(kid.column, [kid])
    }
    const cols = [...BOARD_COLUMN_ORDER] as RendererColumn[]
    if ((byCol.get('cancel')?.length ?? 0) > 0) cols.push('cancel')
    return cols.map((col) => ({ col, cards: byCol.get(col) ?? [] }))
  }, [kids])

  const sortedKids = useMemo(() => {
    const order = new Map<string, number>(RENDERER_COLUMN_ORDER.map((col, i) => [col, i]))
    return [...kids].sort((a, b) => {
      const ai = order.get(a.column) ?? 999
      const bi = order.get(b.column) ?? 999
      return ai === bi ? (a.childOrder ?? 0) - (b.childOrder ?? 0) : ai - bi
    })
  }, [kids])

  return (
    <>
      <div className="bd__detailtop bd__detailtop--v2 bd-catd__top">
        <button className="btn btn--sm btn--ghost bd__backbtn" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {backLabel ?? t('cf.board.back')}
        </button>
        <div className="bd__topid">
          <span className="bd__topseq">#{card.seq}</span>
          {projectName && <span className="bd__dheadproj" title={projectName}>{projectName}</span>}
          <span className="cf-badge bd-catd__kindbadge">
            <Layers size={11} aria-hidden />
            {t('cf.board.categoryTag')}
          </span>
        </div>
        <div className="bd__topstage">
          <span className="bd-catd__topstatus">
            {progress.total > 0
              ? fill(t('cf.board.categoryProgress'), { done: String(progress.settled), total: String(progress.total) })
              : t('cf.board.categoryNoKids')}
          </span>
        </div>
        <div className="bd__topacts">
          {onOpenBoardView && (
            <button type="button" className="btn btn--sm bd__catd__topbtn" onClick={onOpenBoardView}>
              <Columns3 size={13} aria-hidden />
              <span className="bd__topactlabel">{t('cf.board.categoryBoardView')}</span>
            </button>
          )}
          {onAddChild && (
            <button type="button" className="btn btn--sm btn--primary" onClick={onAddChild}>
              <Plus size={13} aria-hidden />
              {t('cf.board.addKid')}
            </button>
          )}
        </div>
      </div>

      <div className="bd__dtabs bd-catd__scroll">
        {/* ── 归类身份：图标 + 名称 + 项目 / 序号 / 活动 + 标签 ── */}
        <section className="bd-catd__hero" aria-labelledby="bd-catd-title">
          <div className="bd-catd__heroidrow">
            <span className="bd-catd__icon" aria-hidden="true"><Layers size={22} /></span>
            <div className="bd-catd__heroid">
              <span className="bd-catd__kicker">{t('cf.board.catdIdentity')}</span>
              <h1 className="bd-catd__title" id="bd-catd-title" title={card.title}>{card.title}</h1>
            </div>
          </div>
          <div className="bd-catd__metaline">
            <span className="bd__dheadseq">#{card.seq}</span>
            {projectName && <span className="bd__dheadproj" title={projectName}>{projectName}</span>}
            <span className="bd__dactivity" title={t('cf.board.activityTitleFull')}>
              {t('cf.board.fieldActivity')} {activityLabel(card.updatedAt, t)}
            </span>
          </div>
          <div className="bd-catd__tagsrow">
            <BoardCardTags
              tags={tags}
              tagInput={tagInput}
              onTagInput={onTagInput}
              onAddTags={onAddTags}
              onRemoveTag={onRemoveTag}
              readOnly={readOnly}
              compact
            />
          </div>
        </section>

        {/* ── 完成进度：由子卡状态与阶段汇总，不单独维护 ── */}
        <section className="bd-catd__derived" aria-labelledby="bd-catd-derived-title">
          <div className="bd-catd__derivedhd">
            <div className="bd-catd__derivedtitle">
              <h2 className="bd-catd__kicker" id="bd-catd-derived-title">{t('cf.board.catdDerivedProgress')}</h2>
              <p className="bd-catd__derivedhint">{t('cf.board.catdDerivedHint')}</p>
            </div>
            <div className="bd-catd__derivednum">
              <b>{progress.total > 0 ? `${progress.settled}/${progress.total}` : '—'}</b>
              <span>{progress.total > 0 ? fill(t('cf.board.catdProgressOf'), { pct: String(pct) }) : t('cf.board.categoryNoKids')}</span>
            </div>
          </div>
          <div
            className="bd-catd__bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-label={t('cf.board.catdDerivedProgress')}
          >
            <span className="bd-catd__barfill" style={{ width: `${pct}%` }} />
          </div>
          <div className="bd-catd__breakdown">
            <div className="bd-catd__breakcell">
              <span className="bd-catd__breaklabel">{t('cf.board.catdProgressSettled')}</span>
              <b className="bd-catd__breakval">{progress.settled}</b>
            </div>
            {railCols.map(({ col, cards }) => (
              <div key={col} className="bd-catd__breakcell">
                <span className="bd-catd__breaklabel">{t(COLUMN_LABEL_KEY[col])}</span>
                <b className="bd-catd__breakval">{cards.length}</b>
              </div>
            ))}
          </div>
        </section>

        {/* ── 子卡区：列表 / 阶段轨道切换 ── */}
        <section className="bd-catd__kids" aria-labelledby="bd-catd-kids-title">
          <div className="bd-catd__kidhd">
            <div className="bd-catd__kidth">
              <h2 className="bd-catd__sectiontitle" id="bd-catd-kids-title">{t('cf.board.catdKidsPane')}</h2>
              <span className="bd__meta bd-catd__kidn">{fill(t('cf.board.catdKidsCount'), { n: String(progress.total) })}</span>
            </div>
            {kids.length > 0 && (
              <div className="cf-seg bd-catd__viewtoggle" role="group" aria-label={t('cf.board.catdKidsPane')}>
                <button
                  type="button"
                  className={`cf-seg__opt${kidView === 'list' ? ' is-on' : ''}`}
                  aria-pressed={kidView === 'list'}
                  onClick={() => setKidView('list')}
                >
                  <List size={13} aria-hidden />{t('cf.board.catdKidsList')}
                </button>
                <button
                  type="button"
                  className={`cf-seg__opt${kidView === 'rail' ? ' is-on' : ''}`}
                  aria-pressed={kidView === 'rail'}
                  onClick={() => setKidView('rail')}
                >
                  <Columns3 size={13} aria-hidden />{t('cf.board.catdKidsRail')}
                </button>
              </div>
            )}
          </div>

          {kids.length === 0 ? (
            <div className="bd-catd__kidsempty">
              <span className="bd-catd__emptyicon" aria-hidden="true"><Layers size={22} /></span>
              <h3 className="bd-catd__emptytitle">{t('cf.board.catdKidsNoneTitle')}</h3>
              <p className="bd-catd__emptytext">
                {readOnly ? t('cf.board.catdKidsEmptyReadOnly') : t('cf.board.catdKidsNoneHint')}
              </p>
              {onAddChild && (
                <button type="button" className="btn btn--sm btn--primary" onClick={onAddChild}>
                  <Plus size={13} aria-hidden />{t('cf.board.addKid')}
                </button>
              )}
            </div>
          ) : kidView === 'list' ? (
            <ul className="bd-catd__rows">
              {sortedKids.map((kid) => {
                const fp = kidFeatureProgress(kid)
                return (
                  <li key={kid.id}>
                    <button
                      type="button"
                      className="bd-catd__kidrow"
                      title={kid.title}
                      aria-label={`${t('cf.board.catdOpenKid')} #${kid.seq} ${kid.title}`}
                      onClick={() => onOpenKid(kid.id)}
                    >
                      <span className="bd-catd__kidseq">#{kid.seq}</span>
                      <span className="bd-catd__kidtitle">{kid.title}</span>
                      {fp && (
                        <span
                          className="bd-catd__kidprog"
                          title={`${t('cf.board.featurePointsTab')} ${fill(t('cf.board.featureProgress'), {
                            done: String(fp.settled),
                            total: String(fp.total)
                          })}`}
                        >
                          <span className="bd-catd__kidprogbar" aria-hidden="true">
                            <span style={{ width: `${fp.pct}%` }} />
                          </span>
                          <span className="bd-catd__kidprogpct">
                            {fill(t('cf.board.catdProgressOf'), { pct: String(fp.pct) })}
                          </span>
                        </span>
                      )}
                      <span className="cf-badge bd-catd__kidstage">{t(COLUMN_LABEL_KEY[kid.column])}</span>
                      <ChevronRight size={15} className="bd-catd__kidchev" aria-hidden />
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="bd-catd__railtrack">
              {railCols.map(({ col, cards }) => (
                <div key={col} className="bd-catd__railcol">
                  <div className="bd-catd__railhd">
                    <span className="bd-catd__railname">{t(COLUMN_LABEL_KEY[col])}</span>
                    <span className="bd-catd__railn">{cards.length}</span>
                  </div>
                  <div className="bd-catd__railbody">
                    {cards.length === 0 ? (
                      <span className="bd-catd__railempty">{t('cf.board.catdStageEmpty')}</span>
                    ) : (
                      cards.map((kid) => {
                        const fp = kidFeatureProgress(kid)
                        return (
                          <button
                            key={kid.id}
                            type="button"
                            className="bd-catd__railcard"
                            title={kid.title}
                            aria-label={`${t('cf.board.catdOpenKid')} #${kid.seq} ${kid.title}`}
                            onClick={() => onOpenKid(kid.id)}
                          >
                            <span className="bd-catd__railseq">#{kid.seq}</span>
                            <span className="bd-catd__railtitle">{kid.title}</span>
                            {fp && (
                              <span className="bd-catd__railprog">
                                <span className="bd-catd__kidprogbar" aria-hidden="true">
                                  <span style={{ width: `${fp.pct}%` }} />
                                </span>
                                {fill(t('cf.board.catdProgressOf'), { pct: String(fp.pct) })}
                              </span>
                            )}
                          </button>
                        )
                      })
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* ── 证据区：描述 / 决策 / 动态 / 评论 ── */}
        <section className="bd-catd__evidence" aria-labelledby="bd-catd-evidence-title">
          <div className="bd-catd__evhd">
            <h2 className="bd-catd__sectiontitle" id="bd-catd-evidence-title">{t('cf.board.detailEvidence')}</h2>
            <span className="bd-catd__evhint">{t('cf.board.catdEvidenceHint')}</span>
          </div>
          <BoardCardTabs
            tab={safeTab}
            onTabChange={onTabChange}
            decisions={decisions}
            commits={0}
            verifications={0}
            comments={comments}
            features={0}
            kids={0}
            category
            hideKids
            closed={false}
            renderPane={(next) => renderPane(next === 'kids' ? 'desc' : next)}
          />
        </section>
      </div>
    </>
  )
}
