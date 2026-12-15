import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, RotateCcw, Undo2 } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { useDialog } from '../components/DialogProvider'
import { fill } from './shell-common'
import { boardApi, boardMockApi, type BoardArchiveCard } from './board-api'
import { COLUMN_LABEL_KEY, formatDate } from './board-shared'

/**
 * 归档与回收站视图（整页替换看板，与卡详情同一层）。
 *
 * ## 为什么单独一个文件
 *
 * `BoardPane.tsx` 已 900+ 行、超了 800 行硬线（根 `AGENTS.md`：源文件超 800 行，新功能进新模块），
 * 所以这一屏独立成 `BoardArchive.tsx`。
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
  initialTab: 'closed' | 'trash'
  onBack: () => void
  /** 恢复 / 重新打开成功后通知上层刷新看板与角标。 */
  onChanged: () => void
  /**
   * 点整行 → 打开该卡的**只读详情**（可看描述 / 子项 / 决策 / 提交 / 评论）。
   * 传入当前 tab，详情返回时回到同一 tab。为什么只读：已结项 / 回收站的卡已离开看板流程，
   * 要做的是「重新打开 / 恢复」（右侧按钮），不是就地编辑。用户原话：「不能只凭一个标题判断要不要恢复」。
   */
  onOpenCard: (id: string, tab: 'closed' | 'trash') => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  const [tab, setTab] = useState<'closed' | 'trash'>(initialTab)
  const [cards, setCards] = useState<BoardArchiveCard[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  const load = useCallback(
    async (which: 'closed' | 'trash') => {
      setLoading(true)
      setFailed(false)
      try {
        const list =
          which === 'closed' ? await boardApi().listClosed() : await boardApi().listTrash()
        setCards(list)
      } catch {
        /* 读盘失败：显示「读不到」，而不是假装「空的」。 */
        setCards([])
        setFailed(true)
      } finally {
        setLoading(false)
      }
    },
    []
  )

  /* 切 tab 重新取数（两个通道分开）。 */
  useEffect(() => {
    void load(tab)
  }, [tab, load])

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
      void load(tab)
      return
    }
    toast.show({ variant: 'error', message: t('cf.board.reopenFailed') })
  }

  const restore = async (id: string): Promise<void> => {
    const r = await boardApi().restoreDiscarded(id)
    if (r.ok) {
      toast.show({ variant: 'success', message: t('cf.board.trashedRestored') })
      onChanged()
      void load(tab)
      return
    }
    toast.show({ variant: 'error', message: t('cf.board.trashRestoreFailed') })
  }

  const emptyHint = tab === 'closed' ? t('cf.board.closedEmptyHint') : t('cf.board.trashEmptyHint')
  const emptyTitle = tab === 'closed' ? t('cf.board.closedEmpty') : t('cf.board.trashEmpty')

  /* 重置为种子数据：预览态专用（真机走 notImplemented 会 reject，提示「仅预览可用」）。
     低频破坏性操作——dangер 二次确认，清空后刷新才是种子。 */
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
      void load(tab)
    } catch {
      toast.show({ variant: 'error', message: t('cf.board.resetUnavailable') })
    }
  }

  return (
    <main className="cf-conv bd__archive">
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.back')}
        </button>
        <h1 className="bd__archivetitle">{t('cf.board.archiveTitle')}</h1>
      </div>

      <div className="bd__archiveseg">
        <div className="cf-seg" role="tablist" aria-label={t('cf.board.archiveTitle')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'closed'}
            className={`cf-seg__opt${tab === 'closed' ? ' is-on' : ''}`}
            onClick={() => setTab('closed')}
          >
            {t('cf.board.tabClosed')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'trash'}
            className={`cf-seg__opt${tab === 'trash' ? ' is-on' : ''}`}
            onClick={() => setTab('trash')}
          >
            {t('cf.board.tabTrash')}
          </button>
        </div>
      </div>

      <div className="bd__archivelist">
        {loading ? (
          <div className="cf-empty" role="status">{t('cf.board.loadingItems')}</div>
        ) : failed ? (
          <div className="bd-workspace__feedback" role="alert">
            <span className="cf-empty">{t('cf.board.archiveLoadFailed')}</span>
            <span className="bd-workspace__feedbackhint">{t('cf.board.loadFailedHint')}</span>
            <button type="button" className="btn btn--sm" onClick={() => void load(tab)}>
              {t('cf.board.retryLoad')}
            </button>
          </div>
        ) : cards.length === 0 ? (
          <div className="cf-empty">
            {emptyTitle}
            <br />
            {emptyHint}
          </div>
        ) : (
          cards.map((c) => (
            <ArchiveRow
              key={c.id}
              card={c}
              tab={tab}
              onOpen={() => onOpenCard(c.id, tab)}
              onReopen={() => void reopen(c.id)}
              onRestore={() => void restore(c.id)}
            />
          ))
        )}
      </div>

      {/* 预览专用：底部一行、居右、ghost——低频且破坏性，不打扰主流程（用户要求「不打扰主流程的位置」）。
          真机点它会走 notImplemented 提示「仅预览可用」，不会误删真数据。 */}
      <div className="bd__archivefoot">
        <button className="btn btn--sm btn--ghost" type="button" onClick={() => void resetToSeed()}>
          {t('cf.board.resetToSeed')}
        </button>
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
  tab: 'closed' | 'trash'
  onOpen: () => void
  onReopen: () => void
  onRestore: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /* 原列名：恢复后卡会回到这一列，先让用户看到要去哪（已取消卡在 cancel 列，也该能显示）。 */
  const wasCol = COLUMN_LABEL_KEY[card.column] ? t(COLUMN_LABEL_KEY[card.column]) : card.column

  return (
    <div className="bd__archiverow">
      {/* 主区整行可点：进只读详情看内容再决定要不要重新打开 / 恢复。
          做成 `<button>` 而非 div+onClick：键盘可 Tab、Enter/Space 可触发，无障碍语义正确。 */}
      <button type="button" className="bd__archiverowmain" data-board-card={card.id} onClick={onOpen} title={t('cf.board.openArchiveDetail')}>
        <span className="bd__archiverowtitle" title={card.title}>
          #{card.seq} {card.title}
        </span>
        <span className="bd__archiverowmeta">
          {tab === 'closed'
            ? fill(t('cf.board.closedAtMeta'), { at: formatDate(card.closedAt) })
            : fill(t('cf.board.trashedAtMeta'), { at: formatDate(card.discardedAt) })}
          {' · '}
          {fill(t('cf.board.wasColumn'), { col: wasCol })}
        </span>
        {tab === 'trash' && <TrashRemaining discardedAt={card.discardedAt} />}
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
  const cls = `bd__archiverowmeta${remain <= 3 ? ' bd__archiverowmeta--warn' : ''}`
  return <span className={cls}>{fill(t('cf.board.remainingDays'), { n: String(remain) })}</span>
}
