/**
 * 归类详情：**固定身份顶栏 + 固定页签导航 + 当前内容单独滚动**。
 *
 * 归类不是「少了几个字段的需求」：它自己不进四阶段流转，价值在于组织工作项与汇总进度。
 * 身份顶栏（返回 / 序号 / 进度 / 添加工作项）与归类标题、标签保持常驻；
 * 页签顺序为「工作项 / 概览 / 决策 / 动态 / 评论」：
 * - 工作项：列表 / 阶段轨道，是归类的主要组织视图；
 * - 概览：归类描述与派生进度；
 * - 决策 / 动态 / 评论：直接显示对应记录，不再排在工作项列表之后。
 *
 * 页签栏固定在顶栏下方，`.bd__dtabs` 只滚当前页签面板；空归类与长列表都不会把记录入口推到页面底部。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCheck, ChevronLeft, ChevronRight, Columns3, Layers, List, Plus } from 'lucide-react'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { BoardCardTabList, BoardCardTabPanel, type BoardCardTab } from './BoardCardTabs'
import { BoardCardTags } from './BoardCardProps'
import { BoardTestCommand } from './BoardTestCommand'
import {
  COLUMN_LABEL_KEY,
  RENDERER_COLUMN_ORDER,
  activityLabel,
  categoryProgress,
  type BoardKidState,
  type RendererColumn
} from './board-shared'
import { KID_STATE_KEY, KidStateActions } from './BoardCardChildren'
import { fill } from './shell-common'
import type { BoardCardFull } from './board-api'

type KidView = 'list' | 'rail'

/** 工作项功能点进度：与 BoardCardFeatures 同算法（done + dropped 算已了结）。没有功能点返回 null。 */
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
  onSetKidState,
  onSetKidShelved,
  tab,
  onTabChange,
  research = 0,
  decisions,
  comments,
  renderPane,
  onAddChild,
  onOpenBoardView,
  onCloseout,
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
  /** 工作项行内改状态 / 搁置。归档只读态不传，此时行内不渲染动作。 */
  onSetKidState?: (id: string, state: BoardKidState) => void
  onSetKidShelved?: (id: string, shelved: boolean) => void
  tab: BoardCardTab
  onTabChange: (tab: BoardCardTab) => void
  /** 调研份数（#222）：归类与需求共用同一套页签，计数为 0 时不显示数字。 */
  research?: number
  decisions: number
  comments: number
  renderPane: (tab: BoardCardTab) => React.ReactNode
  onAddChild?: () => void
  onOpenBoardView?: () => void
  /** 归类结项入口（#51）：归类不占列、不要求 building，随时可发起结项。 */
  onCloseout?: () => void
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
  /* 进度条只按已交付算（#42）：已取消不是交付，画进去会把条拉满。 */
  const pct = progress.total > 0 ? Math.round((progress.delivered / progress.total) * 100) : 0
  const scrollRef = useRef<HTMLDivElement | null>(null)

  /* 切页签 / 换卡时把当前面板滚回顶部。 */
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [card.id, tab])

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

  function changeTab(next: BoardCardTab): void {
    if (next !== tab && scrollRef.current) scrollRef.current.scrollTop = 0
    onTabChange(next)
  }

  /** 概览里的派生进度：完成度 + 阶段分布。 */
  function renderDerived(): React.ReactNode {
    return (
      <section className="bd-catd__derived" aria-labelledby="bd-catd-derived-title">
        <div className="bd-catd__derivedhd">
          <div className="bd-catd__derivedtitle">
            <h2 className="bd-catd__kicker" id="bd-catd-derived-title">{t('cf.board.catdDerivedProgress')}</h2>
            <p className="bd-catd__derivedhint">{t('cf.board.catdDerivedHint')}</p>
          </div>
          <div className="bd-catd__derivednum">
            <b>{progress.total > 0 ? `${progress.delivered}/${progress.total}` : '—'}</b>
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
            <span className="bd-catd__breaklabel">{t('cf.board.catdProgressDelivered')}</span>
            <b className="bd-catd__breakval">{progress.delivered}</b>
          </div>
          <div className="bd-catd__breakcell">
            <span className="bd-catd__breaklabel">{t('cf.board.catdProgressDropped')}</span>
            <b className="bd-catd__breakval">{progress.dropped}</b>
          </div>
          {railCols.map(({ col, cards }) => (
            <div key={col} className="bd-catd__breakcell">
              <span className="bd-catd__breaklabel">{t(COLUMN_LABEL_KEY[col])}</span>
              <b className="bd-catd__breakval">{cards.length}</b>
            </div>
          ))}
        </div>
      </section>
    )
  }

  /** 工作项状态词；搁置时显示「已搁置」，原状态放悬停。与 `ChildRow` 同一口径。 */
  function kidStateText(kid: BoardCardFull): { text: string; hint?: string } {
    const s = (kid.childState ?? 'pending') as BoardKidState
    const stateText = t(KID_STATE_KEY[s])
    if (kid.shelvedAt) {
      return { text: t('cf.board.kidShelved'), hint: fill(t('cf.board.kidShelvedFrom'), { state: stateText }) }
    }
    return { text: stateText }
  }

  /** 工作项页签：列表 / 阶段轨道切换。 */
  function renderKidsPane(): React.ReactNode {
    return (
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
              const st = kidStateText(kid)
              return (
                <li key={kid.id} className="bd-catd__row">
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
                    <span className="bd__kidstate bd-catd__kidstate" title={st.hint}>{st.text}</span>
                    <span className="cf-badge bd-catd__kidstage">{t(COLUMN_LABEL_KEY[kid.column])}</span>
                    <ChevronRight size={15} className="bd-catd__kidchev" aria-hidden />
                  </button>
                  <KidStateActions card={kid} onSetState={onSetKidState} onSetShelved={onSetKidShelved} />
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
                      const st = kidStateText(kid)
                      return (
                        <div key={kid.id} className="bd-catd__railitem">
                          <button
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
                            <span className="bd__kidstate bd-catd__railstate" title={st.hint}>{st.text}</span>
                          </button>
                          <KidStateActions card={kid} onSetState={onSetKidState} onSetShelved={onSetKidShelved} />
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    )
  }

  /** 归类概览：归类描述 + 派生进度（+ 测试命令只读区，配了才出现）。 */
  function renderOverview(): React.ReactNode {
    return (
      <>
        {renderPane('desc')}
        {renderDerived()}
        {categoryTestZone}
      </>
    )
  }

  function renderCategoryPane(next: BoardCardTab): React.ReactNode {
    if (next === 'kids') return renderKidsPane()
    if (next === 'desc') return renderOverview()
    return renderPane(next)
  }

  /* 归类概览也要有测试命令区（#58）：归类同样可以配测试命令，配了才出现，未配整块不渲染。 */
  const categoryTestZone = (
    <BoardTestCommand cardId={card.id} testCommand={card.testCommand} testCheck={card.testCheck} />
  )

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
              ? fill(t('cf.board.categoryProgressParts'), {
                  delivered: String(progress.delivered),
                  dropped: String(progress.dropped),
                  total: String(progress.total)
                })
              : t('cf.board.categoryNoKids')}
          </span>
        </div>
        <div className="bd__topacts">
          {onOpenBoardView && (
            <button
              type="button"
              className="btn btn--sm bd__catd__topbtn"
              onClick={onOpenBoardView}
              title={t('cf.board.categoryBoardView')}
              aria-label={t('cf.board.categoryBoardView')}
            >
              <Columns3 size={13} aria-hidden />
              <span className="bd__topactlabel">{t('cf.board.categoryBoardView')}</span>
            </button>
          )}
          {onCloseout && !card.closedAt && (
            <button type="button" className="btn btn--sm" onClick={onCloseout}>
              <CheckCheck size={13} aria-hidden />
              {t('cf.board.closeoutEntry')}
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

      {/* ── 固定归类身份：图标 + 名称 + 项目 / 序号 / 活动 + 标签 ── */}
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

      <BoardCardTabList
        tab={tab}
        onTabChange={changeTab}
        research={research}
        decisions={decisions}
        commits={0}
        verifications={0}
        comments={comments}
        kids={kids.length}
        category
        closed={false}
      />

      <div className="bd__dtabs bd-catd__scroll" ref={scrollRef}>
        <BoardCardTabPanel
          tab={tab}
          research={research}
          decisions={decisions}
          commits={0}
          verifications={0}
          comments={comments}
          kids={kids.length}
          category
          closed={false}
          renderPane={renderCategoryPane}
        />
      </div>
    </>
  )
}
