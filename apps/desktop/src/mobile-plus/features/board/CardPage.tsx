import { useRef, useState } from 'react'
import { Check, ChevronDown, Plus, Ungroup, X } from 'lucide-react'
import type { BoardCard, BoardMilestone, BoardVerification } from '../../../shared/board-protocol'
import { closeoutItems } from '../../../shared/board-protocol'
import { cardTimeline, nextTabIndex, shortSha, TIMELINE_PAGE } from '../../../shared/board-shared-logic'
import { t, type StrKey } from '../../strings'
import type { PlusChildState, PlusNav, PlusSource } from '../../plus-types'
import { Sheet } from '../../primitives/Sheet'
import { NativeDialog } from '../../../mobile/dialog'
import { Seg } from '../../primitives/Seg'
import { MobileTopBar } from '../../primitives/MobileTopBar'
import { CardComments } from './CardComments'
import { CardDecisions } from './CardDecisions'
import { CardOverview, TestCommandSection } from './CardOverview'
import { CardRow } from './BoardPage'
import {
  activityLabel,
  categoryProgress,
  childrenOf,
  colLabel,
  featureProgress,
  formatDate,
  isCategoryCard,
  KID_STATE_KEY,
  matchesQuery,
  projectName,
  relativeTime,
  STAGES,
  TIMELINE_KIND_KEY,
  VERIFY_CATEGORY_KEY,
  VERIFY_CATEGORY_ORDER,
  VERIFY_LABEL_KEY,
  type MobileCol
} from './board-model'

type Tab = 'kids' | 'desc' | 'decisions' | 'commits' | 'verify' | 'activity' | 'comments' | 'closeout'

/** 动态时间线里决策 / 验收状态（数据层原值 → 词条键）。 */
const TIMELINE_STATE_KEY: Record<string, StrKey> = {
  proposed: 'decisionProposed',
  confirmed: 'decisionConfirmed',
  rejected: 'decisionRejected',
  superseded: 'decisionSuperseded',
  pass: 'boardVerifyPass',
  pending: 'boardVerifyPending',
  fail: 'boardVerifyFail'
}

/** 里程碑阶段（PC i18n 键 → 手机词条键）。 */
const STAGE_KEY: Record<BoardMilestone['stage'], StrKey> = {
  clarify: 'boardStageClarify',
  plan: 'boardStagePlan',
  build: 'boardStageBuild',
  cr: 'boardStageCr',
  verify: 'boardStageVerify',
  close: 'boardStageClose'
}

/**
 * 卡详情，按电脑端 `BoardCardDetail.tsx` / `BoardCategoryDetail.tsx` / `BoardCardTabs.tsx` 的层级：
 *
 * - 工作项：页签「结项（仅结项卡）/ 概览 / 决策 / 提交 / 验收 / 动态 / 评论」；顶栏返回 + 草稿卡「确认成立」，
 *   标题行是类型徽标、项目、来源会话、最近活动（电脑端 `:1301-1360`；「展开完整详情」只在电脑端侧栏里有，
 *   手机详情本来就是全屏）。
 * - 归类：页签「工作项 / 概览 / 决策 / 动态 / 评论」，身份块有「归类」kicker、标题、#seq、项目、最近活动、
 *   标签，动作有「看板视图 / 结项 / 添加工作项 / 解散归类（有工作项时）」；工作项页签可切列表 / 阶段轨道。
 * - 已结项 / 回收站的卡是只读的（电脑端归档详情同口径）。
 * - 页签键盘：roving tabindex，←/→ 移动焦点并切换、Home/End 跳首尾，Tab 只停在当前页签（`BoardCardTabs.tsx:133-162`）。
 */
export function CardPage({
  source,
  id,
  initialTab,
  nav
}: {
  source?: PlusSource
  id: string
  initialTab?: string
  nav: PlusNav
}): React.JSX.Element {
  const card = source?.board.cards.find((c) => c.id === id)
  const all = source?.board.cards ?? []
  const category = !!card && isCategoryCard(card, all)
  const kids = card ? childrenOf(card, all) : []
  const [boardView, setBoardView] = useState(false)
  const [addingKid, setAddingKid] = useState(false)
  const [dissolveOpen, setDissolveOpen] = useState(false)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
  const tabs: { key: Tab; label: string; n?: number }[] = !card
    ? []
    : category
      ? [
          { key: 'kids', label: t('boardTabKids'), n: kids.length },
          { key: 'desc', label: t('boardTabOverview') },
          { key: 'decisions', label: t('boardTabDecisions'), n: card.decisions?.length ?? 0 },
          { key: 'activity', label: t('boardTabActivity') },
          { key: 'comments', label: t('boardTabComments'), n: card.comments.length }
        ]
      : [
          ...(card.closedAt ? [{ key: 'closeout' as const, label: t('boardTabCloseout') }] : []),
          { key: 'desc', label: t('boardTabOverview') },
          { key: 'decisions', label: t('boardTabDecisions'), n: card.decisions?.length ?? 0 },
          { key: 'commits', label: t('boardTabCommits'), n: card.commits?.length ?? 0 },
          { key: 'verify', label: t('boardTabVerify'), n: card.verifications?.length ?? 0 },
          { key: 'activity', label: t('boardTabActivity') },
          { key: 'comments', label: t('boardTabComments'), n: card.comments.length }
        ]
  const [picked, setPicked] = useState<Tab | null>(() => (initialTab as Tab | undefined) ?? null)
  const fallback: Tab = category ? 'kids' : 'desc'
  const active = picked && tabs.some((x) => x.key === picked) ? picked : (tabs[0]?.key ?? fallback)

  if (!source || !card) {
    return (
      <div className="page mx mx-cardpage">
        <MobileTopBar title={t('board')} onBack={nav.back} />
        <div className="mx-empty">{t('boardNoCard')}</div>
      </div>
    )
  }

  const act = source.act
  const readOnly = source.readOnly === true || !!card.closedAt || !!card.discardedAt
  const progress = categoryProgress(kids.filter((k) => !k.closedAt && !k.discardedAt))

  /**
   * 解散归类：照电脑端 `BoardPane.dissolveCategoryWithConfirm` 的做法——**逐张把工作项摘出来**
   * （`assignChild({ parentId: null })`，这里走 `act.detach`），归类卡本身保留为普通需求。
   * 协议里没有「解散」动作，循环调用已有 assign-child 是唯一写法；中途某张失败就停下，
   * 失败原因由传送层按后端原文 toast（`RealPlusClient.onActResult`），这里不再弹成功提示。
   */
  const dissolveCategory = async (): Promise<void> => {
    const list = childrenOf(card, all)
    if (list.length === 0) return
    for (const kid of list) {
      const r = await act.detach(kid.id)
      if (!r.ok) return
    }
    nav.toast(t('boardDissolveDone', { n: list.length }))
  }

  // 页签键盘导航走共享的 nextTabIndex（PC `BoardArchive` / `BoardCardTabs` 同一份），不再手写取模。
  const moveTab = (from: number, key: string): void => {
    const to = nextTabIndex(from, key, tabs.length)
    if (to === null) return
    setPicked(tabs[to].key)
    tabRefs.current[to]?.focus()
  }

  if (category && boardView) {
    return (
      <div className="page mx mx-cardpage mx-catboard">
        <MobileTopBar title={`#${card.seq} ${card.title}`} onBack={() => setBoardView(false)} />
        <div className="mx-catview__bar">
          <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setBoardView(false)}>
            {t('boardCategoryBackToDetail', { seq: card.seq })}
          </button>
          <span className="mx-row__meta">
            {progress.total === 0
              ? t('boardNoKidsShort')
              : t('boardCategoryProgressParts', { delivered: progress.delivered, dropped: progress.dropped, total: progress.total })}
          </span>
        </div>
        <div className="mx-scroll">
          {STAGES.map((col) => {
            const list = kids.filter((k) => !k.closedAt && !k.discardedAt && k.column === col)
            return (
              <section className="mx-group" key={col}>
                <div className="mx-group__head">
                  <span>{colLabel(col)}</span>
                  <span className="mx-group__n">{list.length}</span>
                </div>
                <div className="mx-group__body">
                  {list.length === 0 ? (
                    <div className="mx-group__empty">{t('boardEmptyStage')}</div>
                  ) : (
                    list.map((k) => (
                      <CardRow
                        key={k.id}
                        card={k}
                        parent={card}
                        act={act}
                        onOpen={() => nav.openCard(k.id)}
                        onOpenParent={() => setBoardView(false)}
                        onComments={() => nav.openCard(k.id, 'comments')}
                        onNotice={(msg, ok) => nav.toast(msg, ok)}
                        showAction={false}
                      />
                    ))
                  )}
                </div>
              </section>
            )
          })}
          {kids.length === 0 && <div className="mx-empty">{t('boardCatdKidsEmptyReadOnly')}</div>}
        </div>
      </div>
    )
  }

  const sourceTitle = card.sessionTitle || card.sessionId

  return (
    <div className="page mx mx-cardpage">
      <MobileTopBar title={`#${card.seq}`} onBack={nav.back} right={
        card.draft && !readOnly ? (
          <button
            type="button"
            className="btn mx-btn mx-btn--sm"
            title={t('boardConfirmDraft')}
            onClick={() => {
              void act.confirmDraft(card.id).then((r) => {
                if (r.ok) nav.toast(t('boardConfirmDraftDone'))
              })
            }}
          >
            <Check size={16} aria-hidden /> {t('boardConfirmDraft')}
          </button>
        ) : undefined
      } />
      <div className="mx-scroll">
        <div className="mx-cardhead">
          {category ? (
            <>
              <span className="mx-kicker">{t('boardCatdIdentity')}</span>
              <h2 className="mx-cardhead__title">{card.title}</h2>
              <div className="mx-row__meta">
                <span>#{card.seq}</span>
                <span>{projectName(source.board.projects, card.projectId) || '—'}</span>
                <span>
                  {t('boardFieldActivity')} {activityLabel(card.updatedAt)}
                </span>
              </div>
              <CategoryTags card={card} act={act} readOnly={readOnly} />
              <div className="mx-actions">
                <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setBoardView(true)}>
                  {t('boardCategoryBoardView')}
                </button>
                {!readOnly && source.requestsEnabled !== false && (
                  <button
                    type="button"
                    className="btn mx-btn mx-btn--sm"
                    onClick={() => {
                      if (source.closeoutLaunch(card.id)) nav.toast(t('boardCloseoutEntry'))
                    }}
                  >
                    {t('boardCloseoutEntry')}
                  </button>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    className="btn mx-btn mx-btn--sm"
                    onClick={() => {
                      setPicked('kids')
                      setAddingKid(true)
                    }}
                  >
                    <Plus size={16} aria-hidden /> {t('boardAddKid')}
                  </button>
                )}
                {!readOnly && kids.length > 0 && (
                  <button
                    type="button"
                    className="btn mx-btn mx-btn--sm"
                    onClick={() => setDissolveOpen(true)}
                  >
                    <Ungroup size={16} aria-hidden /> {t('boardDissolveCategory')}
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <h2 className="mx-cardhead__title">{card.title}</h2>
              <div className="mx-row__meta">
                <span className="mx-chip">{card.kind === 'bug' ? t('boardSubBug') : t('boardSubReq')}</span>
                <span className="mx-chip">{colLabel(card.column as MobileCol)}</span>
                <span>{projectName(source.board.projects, card.projectId) || '—'}</span>
                {sourceTitle && (
                  <span title={t('boardSessionOpen')}>
                    {t('boardFieldSession')} {sourceTitle}
                  </span>
                )}
                <span title={t('boardActivityTitleFull')}>
                  {t('boardFieldActivity')} {activityLabel(card.updatedAt)}
                </span>
              </div>
            </>
          )}
        </div>

        {/* 页签面板只渲染当前页签，未激活页签的 aria-controls 会是悬空引用：只给激活项写。 */}
        <div className="mx-tabs" role="tablist" aria-label={t('boardDetailTabs')}>
          {tabs.map((x, i) => (
            <button
              key={x.key}
              ref={(el) => {
                tabRefs.current[i] = el
              }}
              type="button"
              role="tab"
              id={`mx-tab-${x.key}`}
              aria-controls={active === x.key ? `mx-tabpanel-${active}` : undefined}
              aria-selected={active === x.key}
              tabIndex={active === x.key ? 0 : -1}
              className={`mx-tab${active === x.key ? ' is-on' : ''}`}
              onClick={() => setPicked(x.key)}
              onKeyDown={(e) => {
                if (nextTabIndex(i, e.key, tabs.length) === null) return
                e.preventDefault()
                moveTab(i, e.key)
              }}
            >
              {x.label}
              {!!x.n && x.n > 0 && <span className="mx-tab__n">{x.n}</span>}
            </button>
          ))}
        </div>
        <div className="mx-panel" role="tabpanel" id={`mx-tabpanel-${active}`} aria-labelledby={`mx-tab-${active}`}>
          {active === 'kids' && (
            <CategoryKids
              card={card}
              all={all}
              source={source}
              readOnly={readOnly}
              nav={nav}
              adding={addingKid}
              setAdding={setAddingKid}
            />
          )}
          {active === 'desc' &&
            (category ? (
              <CategoryOverview card={card} kids={kids} source={source} />
            ) : (
              <CardOverview card={card} all={all} source={source} act={act} readOnly={readOnly} onNotice={(msg, ok) => nav.toast(msg, ok)} />
            ))}
          {active === 'decisions' && <CardDecisions card={card} act={act} readOnly={readOnly} />}
          {active === 'commits' && <Commits card={card} />}
          {active === 'verify' && <Verifications card={card} />}
          {active === 'activity' && <Activity card={card} />}
          {active === 'comments' && <CardComments card={card} act={act} readOnly={readOnly} />}
          {active === 'closeout' && <Closeout card={card} />}
        </div>
      </div>

      {!readOnly && category && dissolveOpen && kids.length > 0 && (
        <NativeDialog
          title={t('boardDissolveCategory')}
          message={t('boardDissolveConfirm', { n: kids.length })}
          confirmLabel={t('boardDissolveCategory')}
          onCancel={() => setDissolveOpen(false)}
          onConfirm={() => {
            setDissolveOpen(false)
            void dissolveCategory()
          }}
        />
      )}
    </div>
  )
}

/** 归类头部标签（电脑端 `BoardCategoryDetail.tsx:410-420` 的 `BoardCardTags`）：可删、可一次加多个。 */
function CategoryTags({
  card,
  act,
  readOnly
}: {
  card: BoardCard
  act: PlusSource['act']
  readOnly: boolean
}): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const tags = card.tags ?? []
  const add = (): void => {
    const parts = draft
      .split(/[,，;；、]/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!parts.length) return
    act.setTags(card.id, [...new Set([...tags, ...parts])])
    setDraft('')
  }
  return (
    <div className="mx-prop mx-prop--tags">
      <span className="mx-kv__k">{t('boardFieldTags')}</span>
      <span className="mx-prop__v">
        {tags.map((tag) => (
          <span className="mx-tag" key={tag} title={tag}>
            {tag}
            {!readOnly && (
              <button
                type="button"
                className="mx-tag__x"
                title={t('boardTagRemove')}
                aria-label={t('boardTagRemove')}
                onClick={() => act.setTags(card.id, tags.filter((x) => x !== tag))}
              >
                <X size={12} aria-hidden />
              </button>
            )}
          </span>
        ))}
        {!readOnly && (
          <>
            <input
              className="mx-input"
              value={draft}
              placeholder={t('boardTagPlaceholder')}
              aria-label={t('boardTagAdd')}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  add()
                }
              }}
            />
            <button type="button" className="btn mx-btn mx-btn--sm" disabled={!draft.trim()} onClick={add}>
              {t('boardTagAdd')}
            </button>
          </>
        )}
      </span>
    </div>
  )
}

/** 归类概览：归类描述 + 派生进度（电脑端 `renderDerived` 的完成度与阶段分布）+ 测试命令只读区。 */
function CategoryOverview({
  card,
  kids,
  source
}: {
  card: BoardCard
  kids: BoardCard[]
  source: PlusSource
}): React.JSX.Element {
  const live = kids.filter((k) => !k.closedAt && !k.discardedAt)
  const p = categoryProgress(live)
  const byCol = (col: MobileCol): number => live.filter((k) => k.column === col).length
  return (
    <>
      <div className="mx-sec">
        <h3 className="mx-sec__title">{t('boardDescription')}</h3>
        <p className="mx-desc">{card.description || t('boardDescEmpty')}</p>
      </div>
      <div className="mx-sec">
        <h3 className="mx-sec__title">{t('boardCategoryProgress')}</h3>
        {live.length === 0 ? (
          <div className="mx-row__meta">{t('boardNoKids')}</div>
        ) : (
          <ul className="mx-kv" style={{ flexDirection: 'column', gap: 6 }}>
            <li>
              <span className="mx-kv__k">{t('boardCategoryDelivered')}</span> {p.delivered}/{p.total}
            </li>
            <li>
              <span className="mx-kv__k">{t('boardCategoryDropped')}</span> {p.dropped}
            </li>
            {STAGES.map((col) => (
              <li key={col}>
                <span className="mx-kv__k">{colLabel(col)}</span> {byCol(col)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <TestCommandSection card={card} ctx={source.board.testGate?.[card.id]} />
    </>
  )
}

/** 提交页签（电脑端 `BoardCardCommits.tsx:186-258`）：短 sha、首行、包名、+/-、相对时间。 */
function Commits({ card }: { card: BoardCard }): React.JSX.Element {
  const list = card.commits ?? []
  if (!list.length) return <div className="mx-empty">{t('boardNoCommits')}</div>
  return (
    <>
      {list.map((c) => (
        <div className="mx-commit" key={c.sha}>
          <code className="mx-commit__sha">{shortSha(c.sha)}</code>
          {c.package && <span className="mx-row__meta">{c.package}</span>}
          {typeof c.additions === 'number' && (
            <span className="mx-row__meta">
              +{c.additions} -{c.deletions ?? 0}
            </span>
          )}
          {typeof c.at === 'number' && c.at > 0 && <span className="mx-row__meta">{relativeTime(c.at)}</span>}
          <span className="mx-commit__msg">{c.message}</span>
        </div>
      ))}
    </>
  )
}

/** 验收页签（电脑端 `BoardCardDetail.tsx:888-987`）：汇总条 + 三类分组 + 历史折叠。 */
function Verifications({ card }: { card: BoardCard }): React.JSX.Element {
  const [openIds, setOpenIds] = useState<Set<string>>(new Set())
  const list = card.verifications ?? []
  if (!list.length) return <div className="mx-empty">{t('boardVerifyEmpty')}</div>
  const tally: Record<BoardVerification['result'], number> = { pass: 0, pending: 0, fail: 0 }
  for (const v of list) tally[v.result] += 1
  const groups = VERIFY_CATEGORY_ORDER.map((cat) => ({
    cat,
    items: list.filter((v) => v.category === cat).sort((a, b) => b.createdAt - a.createdAt)
  })).filter((g) => g.items.length > 0)
  const toggle = (id: string): void =>
    setOpenIds((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return (
    <>
      <div className="mx-verifysum" role="status" aria-label={t('boardTabVerify')}>
        <span>
          <span className="mx-chip">{t('boardVerifyPass')}</span> {tally.pass}
        </span>
        <span>
          <span className="mx-chip">{t('boardVerifyPending')}</span> {tally.pending}
        </span>
        <span>
          <span className="mx-chip">{t('boardVerifyFail')}</span> {tally.fail}
        </span>
      </div>
      {groups.map(({ cat, items }) => (
        <div className="mx-verifygroup" key={cat}>
          <h3 className="mx-verifygroup__hd">{t(VERIFY_CATEGORY_KEY[cat])}</h3>
          {items.map((v) => {
            const open = openIds.has(v.id)
            const history = v.history ?? []
            return (
              <div className="mx-verifyrow" key={v.id}>
                <div className="mx-verifyrow__hd">
                  <span className="mx-chip">{t(VERIFY_LABEL_KEY[v.result])}</span>
                  <span>{v.title}</span>
                  <span className="mx-row__meta">{activityLabel(v.createdAt)}</span>
                </div>
                {v.command && <code className="mx-verifyrow__cmd">{v.command}</code>}
                {v.evidence && <p className="mx-row__body">{v.evidence}</p>}
                {history.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="mx-link"
                      aria-expanded={open}
                      onClick={() => toggle(v.id)}
                    >
                      {open ? t('boardVerifyHistoryHide') : t('boardVerifyHistoryShow', { n: history.length })}
                    </button>
                    {open &&
                      history.map((run, i) => (
                        <div className="mx-row__meta" key={i}>
                          <span className="mx-chip">{t(VERIFY_LABEL_KEY[run.result])}</span> {activityLabel(run.at)}
                          {run.evidence ? ` ${run.evidence}` : ''}
                        </div>
                      ))}
                  </>
                )}
              </div>
            )
          })}
        </div>
      ))}
    </>
  )
}

/** 动态页签（电脑端 `BoardCardDetail.tsx:997-1066`）：五类留痕合并成时间线，分页「展开其余 N 条」。 */
function Activity({ card }: { card: BoardCard }): React.JSX.Element {
  const [limit, setLimit] = useState(TIMELINE_PAGE)
  const entries = cardTimeline(card)
  if (!entries.length) return <div className="mx-empty">{t('boardActivityEmpty')}</div>
  const shown = entries.slice(0, limit)
  const rest = entries.length - shown.length
  return (
    <>
      <ol className="mx-tl">
        {shown.map((e) => (
          <li key={e.key} className={`mx-tl__item mx-tl__item--${e.kind}`}>
            <div className="mx-tl__hd">
              <span className="mx-chip">
                {e.kind === 'comment' && e.systemNote === 'advance-force'
                  ? t('boardAdvanceForceNoteTitle')
                  : t(TIMELINE_KIND_KEY[e.kind])}
              </span>
              {e.meta && e.kind === 'milestone' && STAGE_KEY[e.meta as BoardMilestone['stage']] && (
                <span>{t(STAGE_KEY[e.meta as BoardMilestone['stage']])}</span>
              )}
              <span>{activityLabel(e.at)}</span>
            </div>
            <div className="mx-tl__text">
              {e.kind === 'commit' && e.sha ? (
                <>
                  <code className="mx-commit__sha">{shortSha(e.sha)}</code> {e.text}
                </>
              ) : (
                e.text
              )}
            </div>
            {e.state && TIMELINE_STATE_KEY[e.state] && (
              <span className="mx-chip">{t(TIMELINE_STATE_KEY[e.state])}</span>
            )}
            {e.meta && (e.kind === 'commit' || e.kind === 'comment') && (
              <div className="mx-row__meta">{e.meta}</div>
            )}
            {e.link && (
              <div className="mx-row__meta">
                {e.link.kind === 'commit'
                  ? `${t('boardMilestoneCommit')} ${shortSha(e.link.ref)}`
                  : `${t('boardMilestoneCr')} ${e.link.ref}`}
              </div>
            )}
          </li>
        ))}
      </ol>
      {rest > 0 && (
        <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setLimit((n) => n + TIMELINE_PAGE)}>
          {t('boardRelMore', { n: rest })}
        </button>
      )}
    </>
  )
}

/** 结项只读面板（电脑端 `BoardCloseoutPanel`）：稳定知识 / 流程改进两组，空段不渲染。 */
function Closeout({ card }: { card: BoardCard }): React.JSX.Element {
  if (!card.closeout) return <div className="mx-empty">{t('boardNoCloseout')}</div>
  const c = card.closeout
  const groups: { group: string; fields: { title: string; items: string[] }[] }[] = [
    {
      group: t('boardCloseoutGroupKnowledge'),
      fields: [
        { title: t('boardCloseStable1'), items: closeoutItems(c.stable1) },
        { title: t('boardCloseStable2'), items: closeoutItems(c.stable2) }
      ]
    },
    {
      group: t('boardCloseoutGroupProcess'),
      fields: [
        { title: t('boardCloseImprove1'), items: closeoutItems(c.improve1) },
        { title: t('boardCloseImprove2'), items: closeoutItems(c.improve2) }
      ]
    }
  ]
    .map((g) => ({ group: g.group, fields: g.fields.filter((f) => f.items.length > 0) }))
    .filter((g) => g.fields.length > 0)
  return (
    <section className="mx-sec">
      <div className="mx-row__meta">{t('boardCloseoutClosedAt', { at: formatDate(c.closedAt) })}</div>
      {groups.length === 0 ? (
        <div className="mx-empty">{t('boardCloseoutClosedEmpty')}</div>
      ) : (
        groups.map((g) => (
          <div key={g.group} className="mx-closedgroup">
            <h3 className="mx-sec__title">{g.group}</h3>
            {g.fields.map((f) => (
              <div key={f.title} className="mx-closedsec">
                <h4 className="mx-row__meta">{f.title}</h4>
                <ul className="mx-closedlist">
                  {f.items.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ))
      )}
    </section>
  )
}

/** 归类的工作项页签（电脑端 `BoardCategoryDetail.tsx:192-312`）：列表 / 阶段轨道切换 + 状态动作。 */
function CategoryKids({
  card,
  all,
  source,
  readOnly,
  nav,
  adding,
  setAdding
}: {
  card: BoardCard
  all: BoardCard[]
  source: PlusSource
  readOnly: boolean
  nav: PlusNav
  adding: boolean
  setAdding(v: boolean): void
}): React.JSX.Element {
  const act = source.act
  const kids = childrenOf(card, all).filter((k) => !k.closedAt && !k.discardedAt)
  const [view, setView] = useState<'list' | 'rail'>('list')
  const [stateFor, setStateFor] = useState<BoardCard | null>(null)

  const kidProgress = (k: BoardCard): { pct: number; text: string; title: string } | null => {
    const fp = featureProgress(k.features)
    if (!fp || fp.total === 0) return null
    const pct = Math.round((fp.settled / fp.total) * 100)
    return {
      pct,
      text: t('boardCatdProgressOf', { pct }),
      title: t('boardFeatureProgress', { done: fp.settled, total: fp.total })
    }
  }

  const stateActions = (k: BoardCard): React.JSX.Element | null => {
    if (readOnly) return null
    const shelved = !!k.shelvedAt
    return (
      <>
        {!shelved && (
          <button
            type="button"
            className="ib mx-iconbtn mx-iconbtn--sm"
            aria-label={t('boardKidStateMenu')}
            aria-haspopup="menu"
            onClick={() => setStateFor(k)}
          >
            <ChevronDown size={19} aria-hidden />
          </button>
        )}
        <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => act.setShelved(k.id, !shelved)}>
          {shelved ? t('boardKidUnshelve') : t('boardKidShelve')}
        </button>
      </>
    )
  }

  const kidStateLabel = (k: BoardCard): { text: string; title?: string } => {
    const state = (k.childState ?? 'pending') as PlusChildState
    if (k.shelvedAt) return { text: t('boardKidShelved'), title: t('boardKidShelvedFrom', { state: t(KID_STATE_KEY[state]) }) }
    return { text: t(KID_STATE_KEY[state]) }
  }

  return (
    <>
      <div className="mx-row__head">
        <span>{t('catdKidsCount', { n: kids.length })}</span>
        {kids.length > 0 && (
          <Seg<'list' | 'rail'>
            label={t('boardTabKids')}
            value={view}
            onChange={setView}
            items={[
              { key: 'list', label: t('boardCatdKidsList') },
              { key: 'rail', label: t('boardCatdKidsRail') }
            ]}
          />
        )}
      </div>
      {kids.length === 0 ? (
        <div className="mx-empty">
          <div>{t('boardCatdKidsNoneTitle')}</div>
          <div className="mx-row__meta">
            {readOnly ? t('boardCatdKidsEmptyReadOnly') : t('boardCatdKidsNoneHint')}
          </div>
          {!readOnly && (
            <button type="button" className="btn mx-btn mx-btn--sm" onClick={() => setAdding(true)}>
              <Plus size={16} aria-hidden /> {t('boardAddKid')}
            </button>
          )}
        </div>
      ) : view === 'list' ? (
        kids.map((k) => {
          const fp = kidProgress(k)
          const st = kidStateLabel(k)
          const state = (k.childState ?? 'pending') as PlusChildState
          const shelved = !!k.shelvedAt
          return (
            <div className={`mx-kid is-${state}${shelved ? ' is-shelved' : ''}`} key={k.id}>
              <button type="button" className="mx-kid__title" onClick={() => nav.openCard(k.id)} title={k.title}>
                <span className="mx-row__meta">#{k.seq}</span> {k.title}
              </button>
              {fp && (
                <span className="mx-kidprog" title={fp.title}>
                  <span className="mx-kidprog__bar" aria-hidden>
                    <span className="mx-kidprog__fill" style={{ width: `${fp.pct}%` }} />
                  </span>
                  <span>{fp.text}</span>
                </span>
              )}
              <span className="mx-chip">{colLabel(k.column as MobileCol)}</span>
              <span className="mx-kid__state" title={st.title}>
                {st.text}
              </span>
              {stateActions(k)}
            </div>
          )
        })
      ) : (
        STAGES.map((col) => {
          const list = kids.filter((k) => k.column === col)
          return (
            <section className="mx-group" key={col}>
              <div className="mx-group__head">
                <span>{colLabel(col)}</span>
                <span className="mx-group__n">{list.length}</span>
              </div>
              {list.length === 0 ? (
                <div className="mx-group__empty">{t('boardCatdStageEmpty')}</div>
              ) : (
                <div className="mx-kidrail">
                  {list.map((k) => {
                    const fp = kidProgress(k)
                    const st = kidStateLabel(k)
                    return (
                      <div className="mx-kidrail__item" key={k.id}>
                        <button type="button" className="mx-kid__title" onClick={() => nav.openCard(k.id)} title={k.title}>
                          <span className="mx-row__meta">#{k.seq}</span> {k.title}
                        </button>
                        {fp && (
                          <span className="mx-kidprog">
                            <span className="mx-kidprog__bar" aria-hidden>
                              <span className="mx-kidprog__fill" style={{ width: `${fp.pct}%` }} />
                            </span>
                            <span>{fp.text}</span>
                          </span>
                        )}
                        <span className="mx-kid__state" title={st.title}>
                          {st.text}
                        </span>
                        {stateActions(k)}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          )
        })
      )}

      {stateFor && (
        <Sheet title={t('boardKidStateMenu')} onClose={() => setStateFor(null)}>
          <div className="mx-menu" role="menu" aria-label={t('boardKidStateMenu')}>
            {(['pending', 'doing', 'done', 'dropped'] as const).map((s) => (
              <button
                key={s}
                type="button"
                role="menuitemradio"
                aria-checked={((stateFor.childState ?? 'pending') as PlusChildState) === s}
                className="mx-menu__btn"
                onClick={() => {
                  act.setChildState(stateFor.id, s)
                  setStateFor(null)
                }}
              >
                {t(KID_STATE_KEY[s])}
              </button>
            ))}
          </div>
        </Sheet>
      )}

      {adding && (
        <AddKidSheet
          card={card}
          all={all}
          onClose={() => setAdding(false)}
          onAdd={(ids) => {
            setAdding(false)
            void Promise.all(ids.map((id) => act.assignParent(id, card.id))).then((rs) => {
              if (rs.every((r) => r.ok)) nav.toast(t('boardCatdAddDone', { n: ids.length }))
            })
          }}
        />
      )}
    </>
  )
}

/** 添加工作项（电脑端 `BoardAddChildDialog`）：从本板已有卡里挑，已在别的归类的给出提示。 */
function AddKidSheet({
  card,
  all,
  onClose,
  onAdd
}: {
  card: BoardCard
  all: BoardCard[]
  onClose(): void
  onAdd(ids: string[]): void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const candidates = all
    .filter((c) => c.id !== card.id && c.projectId === card.projectId && !isCategoryCard(c, all) && !c.closedAt && !c.discardedAt && c.parentId !== card.id)
    .filter((c) => matchesQuery(c, query))
  const toggle = (id: string): void =>
    setPicked((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return (
    <Sheet title={t('boardAddKid')} onClose={onClose}>
      <div className="mx-addkid">
        <input
          className="mx-input"
          value={query}
          autoFocus
          placeholder={t('boardCatdSearch')}
          aria-label={t('boardCatdSearch')}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="mx-row__meta">{t('boardCatdExisting')}</div>
        {candidates.length === 0 ? (
          <div className="mx-row__meta">{query.trim() ? t('boardCatdNoMatch') : t('boardCatdNoCandidates')}</div>
        ) : (
          candidates.map((c) => {
            const other = c.parentId ? all.find((x) => x.id === c.parentId) : undefined
            return (
              <button
                key={c.id}
                type="button"
                className={`mx-menu__btn${picked.has(c.id) ? ' is-on' : ''}`}
                aria-pressed={picked.has(c.id)}
                onClick={() => toggle(c.id)}
              >
                #{c.seq} {c.title}
                {other && <span className="mx-row__meta">{t('boardCatdInOther', { seq: other.seq })}</span>}
              </button>
            )
          })
        )}
        <div className="mx-actions">
          <button type="button" className="btn mx-btn" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="button" className="btn mx-btn" disabled={picked.size === 0} onClick={() => onAdd([...picked])}>
            {picked.size > 1 ? t('boardCatdAddN', { n: picked.size }) : t('boardCatdAddOne')}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
