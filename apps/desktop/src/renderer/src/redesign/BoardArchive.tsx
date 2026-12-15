import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, RotateCcw, Undo2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { useDialog } from '../components/DialogProvider'
import { fill } from './shell-common'
import { boardApi, boardMockApi, type BoardArchiveCard } from './board-api'
import { COLUMN_LABEL_KEY, formatDate } from './board-shared'

/** 归档列表的两个 tab。 */
type ArchiveTab = 'closed' | 'trash'

/** 每个 tab 独立的取数状态：两个通道分开，计数与失败态互不干扰。 */
type ArchiveListState = {
  cards: BoardArchiveCard[]
  loading: boolean
  failed: boolean
}

/**
 * 归档与回收站视图（整页替换看板，与卡详情同一层）。
 *
 * ## 为什么单独一个文件
 *
 * `BoardPane.tsx` 已 900+ 行、超了 800 行硬线（根 `AGENTS.md`：源文件超 800 行，新功能进新模块），
 * 所以这一屏独立成 `BoardArchive.tsx`。
 *
 * ## 与卡详情同一套骨架
 *
 * 顶栏复用 `.bd__detailtop.bd__detailtop--v2`，页签复用 `.bd__tabbar > .bd__tabs` 的固定页签，
 * 下面只有 `.bd__dtabs` 一个纵向滚动区、内容放在居中的 `.bd__dcol` 列宽内。
 * 这样归档页与需求详情 / 归类详情是同一套阅读层级，不再是一屏铺满的旧列表。
 *
 * ## 两个 tab、一份骨架
 *
 * 「已结项」与「回收站」形状一样（一行一张卡 + 一个还原类按钮 + 元信息），差别只在
 * 数据源（`listClosed` / `listTrash`）与按钮语义（重新打开 / 恢复）。所以骨架写一份，
 * 用 `tab` 切数据与文案，不复制两套列表。
 *
 * ## 数据走真通道
 *
 * 后端 M1 已补齐 `taskboard:trash` / `taskboard:closed` / `taskboard:restore-discarded` /
 * `taskboard:reopen`，preload 的 `board` 命名空间里也都有声明，所以取数一律走 `boardApi()`。
 * 只有「重置为种子数据」仍是 `boardMockApi()`——它本来就是预览态专用调试功能，
 * 真机上该走 `notImplemented` 并提示「仅预览可用」。
 *
 * ## 相对天数
 *
 * 回收站条目要显示「剩余 N 天」（30 天窗口）。用 `discardedAt` 算，不依赖外部时钟。
 */
export function BoardArchive({
  initialTab,
  onBack,
  onChanged,
  onOpenCard
}: {
  initialTab: ArchiveTab
  onBack: () => void
  /** 恢复 / 重新打开成功后通知上层刷新看板与角标。 */
  onChanged: () => void
  /**
   * 点整行 → 打开该卡的**只读详情**（可看描述 / 子项 / 决策 / 提交 / 评论）。
   * 传入当前 tab，详情返回时回到同一 tab。为什么只读：已结项 / 回收站的卡已离开看板流程，
   * 要做的是「重新打开 / 恢复」（右侧按钮），不是就地编辑。用户原话：「不能只凭一个标题判断要不要恢复」。
   */
  onOpenCard: (id: string, tab: ArchiveTab) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  const [tab, setTab] = useState<ArchiveTab>(initialTab)
  const [lists, setLists] = useState<Record<ArchiveTab, ArchiveListState>>({
    closed: { cards: [], loading: true, failed: false },
    trash: { cards: [], loading: true, failed: false }
  })
  const scrollRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async (which: ArchiveTab) => {
    setLists((prev) => ({
      ...prev,
      [which]: { ...prev[which], loading: true, failed: false }
    }))
    try {
      const list =
        which === 'closed' ? await boardApi().listClosed() : await boardApi().listTrash()
      setLists((prev) => ({
        ...prev,
        [which]: { cards: list, loading: false, failed: false }
      }))
    } catch {
      /* 读盘失败：显示「读不到」，而不是假装「空的」。 */
      setLists((prev) => ({
        ...prev,
        [which]: { cards: [], loading: false, failed: true }
      }))
    }
  }, [])

  /* 两个通道并行取数：切 tab 不再重新转圈，页签上的条数也能直接拿到。 */
  useEffect(() => {
    void load('closed')
    void load('trash')
  }, [load])

  function changeTab(next: ArchiveTab): void {
    if (next === tab) return
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    setTab(next)
  }

  const tabs: Array<{ key: ArchiveTab; label: string; count: number }> = [
    {
      key: 'closed',
      label: t('cf.board.tabClosed'),
      count: lists.closed.failed ? 0 : lists.closed.cards.length
    },
    {
      key: 'trash',
      label: t('cf.board.tabTrash'),
      count: lists.trash.failed ? 0 : lists.trash.cards.length
    }
  ]

  /* roving tabindex：Tab 只停在当前项，方向键 / Home / End 在页签间移动并立即激活。 */
  function moveTab(index: number, key: string): void {
    const count = tabs.length
    let next = index
    if (key === 'ArrowRight' || key === 'ArrowDown') next = (index + 1) % count
    else if (key === 'ArrowLeft' || key === 'ArrowUp') next = (index - 1 + count) % count
    else if (key === 'Home') next = 0
    else if (key === 'End') next = count - 1
    else return
    const nextKey = tabs[next].key
    changeTab(nextKey)
    document.getElementById(`bd-archive-tab-${nextKey}`)?.focus()
  }

  const reopen = async (id: string): Promise<void> => {
    const r = await boardApi().reopen(id)
    if (r.ok) {
      /* 已结项卡重新打开回到的是**结项时那一列**（`reopen` 不改 column），所以文案带列名，
         不能沿用写死「回到待澄清」的 `reopened`。列名从返回卡的原列取，走既有
         `COLUMN_LABEL_KEY` 映射（不硬编码字面量）；拿不到卡就退回不带列名的 `reopened`。 */
      const col = r.card ? COLUMN_LABEL_KEY[r.card.column] : undefined
      toast.show({
        variant: 'success',
        message:
          r.card && col
            ? fill(t('cf.board.reopenedToColumn'), { col: t(col) })
            : t('cf.board.reopened')
      })
      onChanged()
      void load('closed')
      return
    }
    toast.show({ variant: 'error', message: t('cf.board.reopenFailed') })
  }

  const restore = async (id: string): Promise<void> => {
    const r = await boardApi().restoreDiscarded(id)
    if (r.ok) {
      toast.show({ variant: 'success', message: t('cf.board.trashedRestored') })
      onChanged()
      void load('trash')
      return
    }
    toast.show({ variant: 'error', message: t('cf.board.trashRestoreFailed') })
  }

  const emptyHint = tab === 'closed' ? t('cf.board.closedEmptyHint') : t('cf.board.trashEmptyHint')
  const emptyTitle = tab === 'closed' ? t('cf.board.closedEmpty') : t('cf.board.trashEmpty')

  /* 重置为种子数据：预览态专用（真机走 notImplemented 会 reject，提示「仅预览可用」）。
     低频破坏性操作——danger 二次确认，清空后刷新才是种子。 */
  const resetToSeed = async (): Promise<void> => {
    const ok = await dialog.confirm({
      title: t('cf.board.resetConfirmTitle'),
      message: t('cf.board.resetConfirmMessage'),
      confirmText: t('cf.board.resetConfirmOk'),
      variant: 'danger'
    })
    if (!ok) return
    try {
      await boardMockApi().resetToSeed()
      toast.show({ variant: 'success', message: t('cf.board.resetDone') })
      onChanged()
      void load('closed')
      void load('trash')
    } catch {
      toast.show({ variant: 'error', message: t('cf.board.resetUnavailable') })
    }
  }

  const current = lists[tab]

  return (
    <main className="cf-conv bd bd__detailwrap bd-archive" aria-label={t('cf.board.archiveTitle')}>
      <div className="bd__detailtop bd__detailtop--v2 bd-archive__top">
        <button className="btn btn--sm btn--ghost bd__backbtn" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.back')}
        </button>
        <h1 className="bd-archive__heading">{t('cf.board.archiveTitle')}</h1>
      </div>

      <div className="bd__tabbar">
        <div
          className="bd__tabs"
          role="tablist"
          aria-orientation="horizontal"
          aria-label={t('cf.board.archiveTitle')}
        >
          {tabs.map(({ key, label, count }, index) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`bd-archive-tab-${key}`}
              aria-selected={tab === key}
              aria-controls={tab === key ? `bd-archive-tabpanel-${key}` : undefined}
              tabIndex={tab === key ? 0 : -1}
              className={`bd__tab${tab === key ? ' is-on' : ''}`}
              onClick={() => changeTab(key)}
              onKeyDown={(e) => {
                const handled = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']
                if (!handled.includes(e.key)) return
                e.preventDefault()
                moveTab(index, e.key)
              }}
            >
              {label}
              {count > 0 && <span className="bd__tabn">{count}</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="bd__dtabs" ref={scrollRef}>
        <div
          className="bd__tabbody"
          role="tabpanel"
          id={`bd-archive-tabpanel-${tab}`}
          aria-labelledby={`bd-archive-tab-${tab}`}
        >
          <div className="bd__dcol bd-archive__col">
            {current.loading ? (
              <div className="bd-archive__state" role="status">
                {t('cf.board.loadingItems')}
              </div>
            ) : current.failed ? (
              <div className="bd-archive__state" role="alert">
                <span className="bd-archive__statetitle">{t('cf.board.archiveLoadFailed')}</span>
                <span className="bd-archive__statehint">{t('cf.board.loadFailedHint')}</span>
                <button type="button" className="btn btn--sm" onClick={() => void load(tab)}>
                  {t('cf.board.retryLoad')}
                </button>
              </div>
            ) : current.cards.length === 0 ? (
              <div className="bd-archive__state" role="status">
                <span className="bd-archive__statetitle">{emptyTitle}</span>
                <span className="bd-archive__statehint">{emptyHint}</span>
              </div>
            ) : (
              <ul className="bd-archive__list">
                {current.cards.map((c) => (
                  <li key={c.id}>
                    <ArchiveRow
                      card={c}
                      tab={tab}
                      onOpen={() => onOpenCard(c.id, tab)}
                      onReopen={() => void reopen(c.id)}
                      onRestore={() => void restore(c.id)}
                    />
                  </li>
                ))}
              </ul>
            )}

            {/* 预览专用：列内底部靠右、ghost——低频且破坏性，不打扰主流程。
                真机点它会走 notImplemented 提示「仅预览可用」，不会误删真数据。 */}
            <div className="bd-archive__foot">
              <button className="btn btn--sm btn--ghost" type="button" onClick={() => void resetToSeed()}>
                {t('cf.board.resetToSeed')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}

/** 一行：卡号 + 标题 / 元信息 / 还原类按钮。已结项→「重新打开」；回收站→「恢复」+ 剩余天数。
 *  **整行可点开只读详情**（主区做成按钮，右侧还原按钮独立、不冒泡）。 */
function ArchiveRow({
  card,
  tab,
  onOpen,
  onReopen,
  onRestore
}: {
  card: BoardArchiveCard
  tab: ArchiveTab
  onOpen: () => void
  onReopen: () => void
  onRestore: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /* 原列名：恢复后卡会回到这一列，先让用户看到要去哪（已取消卡在 cancel 列，也该能显示）。 */
  const wasCol = COLUMN_LABEL_KEY[card.column] ? t(COLUMN_LABEL_KEY[card.column]) : card.column

  return (
    <div className="bd-archive__row">
      {/* 主区整行可点：进只读详情看内容再决定要不要重新打开 / 恢复。
          做成 `<button>` 而非 div+onClick：键盘可 Tab、Enter/Space 可触发，无障碍语义正确。 */}
      <button
        type="button"
        className="bd-archive__rowmain"
        data-board-card={card.id}
        onClick={onOpen}
        title={t('cf.board.openArchiveDetail')}
      >
        <span className="bd-archive__seq">#{card.seq}</span>
        <span className="bd-archive__rowbody">
          <span className="bd-archive__rowtitle" title={card.title}>{card.title}</span>
          <span className="bd-archive__meta">
            <span className="bd-archive__metaitem">
              {tab === 'closed'
                ? fill(t('cf.board.closedAtMeta'), { at: formatDate(card.closedAt) })
                : fill(t('cf.board.trashedAtMeta'), { at: formatDate(card.discardedAt) })}
            </span>
            <span className="bd-archive__metaitem">{fill(t('cf.board.wasColumn'), { col: wasCol })}</span>
            {tab === 'trash' && <TrashRemaining discardedAt={card.discardedAt} />}
          </span>
        </span>
        <ChevronRight size={15} className="bd-archive__chev" aria-hidden />
      </button>
      {tab === 'closed' ? (
        <button className="btn btn--sm btn--ghost" type="button" onClick={onReopen}>
          <RotateCcw size={12} />
          {t('cf.board.reopen')}
        </button>
      ) : (
        <button className="btn btn--sm btn--ghost" type="button" onClick={onRestore}>
          <Undo2 size={12} />
          {t('cf.board.restoreDiscarded')}
        </button>
      )}
    </div>
  )
}

/** 剩余天数：30 天窗口；已过期显示 0（软删的卡在 mock 里不会被真清，所以按 0 兜住）。 */
function TrashRemaining({ discardedAt }: { discardedAt?: number }): React.JSX.Element | null {
  const { t } = useI18n()
  if (typeof discardedAt !== 'number') return null
  const elapsedDays = Math.floor((Date.now() - discardedAt) / 86400000)
  const remain = Math.max(0, 30 - elapsedDays)
  return (
    <span className={`bd-archive__remain${remain <= 3 ? ' is-warn' : ''}`}>
      {fill(t('cf.board.remainingDays'), { n: String(remain) })}
    </span>
  )
}
