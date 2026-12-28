/**
 * 「添加工作项」弹层：往一张归类里挂**已有的卡**，或转去新建一张。
 *
 * ## 为什么要有这个弹层
 *
 * 上一轮归类详情的「＋ 添加工作项」只会打开**新建卡**对话框 —— 想把自己已经写过的 #14
 * 挂到归类下面，是做不到的（只能新建）。而「归类」这个对象的常见用法恰恰是先有一堆散卡、
 * 后来才归拢：「这五张其实是同一件事」比「先建归类再一张张建」常见得多。
 *
 * ## 候选范围（口径与上层一致，这里不自己筛）
 *
 * 候选**由 `BoardPane` 传进来**：当前项目、非归类、不含已结项/回收站。
 * 本组件只负责搜索、多选、呈现「已在 #9」这类已有归属，不碰卡数据 ——
 * 卡列表只有一份，在这里再算一次就会与看板上的列表对不上。
 *
 * **已属于别的归类的卡可以选**：挂过来就是「改归属」（`assignChild` 本来就是覆盖语义），
 * 所以行尾写「已在 #9」而不是禁用 —— 禁用会让用户以为这张卡不能动，
 * 而他要做的正是把它挪过来。
 *
 * ## 为什么多选
 *
 * 用户原话：「一次只能加一张太累了，我有五张要挂进去」。多选后一次循环 `assignChild`，
 * 按钮文案跟着变成「添加 N 张」——按下之前就知道这一下会动几张。
 */
import { useEffect, useMemo, useState } from 'react'
import { Plus, Search } from 'lucide-react'
import { Modal } from '../components/Modal'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { DialogHead } from './DialogHead'
import type { BoardCardFull } from './board-api'

export interface AddKidCandidate {
  card: BoardCardFull
  /** 这张卡已经属于哪张归类（`seq`）。空 = 还没归属。 */
  parentSeq?: number
}

export function BoardAddChildDialog({
  open,
  categorySeq,
  candidates,
  busy = false,
  onClose,
  onConfirm,
  onCreateNew
}: {
  open: boolean
  /** 目标归类的序号，标题里写出来，避免「打开的弹层不知道往哪加」。 */
  categorySeq: number
  candidates: AddKidCandidate[]
  /** 正在写盘：按钮禁用，防止连点下发两批。 */
  busy?: boolean
  onClose: () => void
  /** 挂上这 N 张（上层循环 `assignChild`）。 */
  onConfirm: (ids: string[]) => void
  /** 转去现有的新建卡对话框（挂到这张归类下）。**不在这里再造一套新建**。 */
  onCreateNew: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<string[]>([])

  /* 每次打开重置：上一次的勾选留着，用户点「添加」会挂上他没在看的东西。 */
  useEffect(() => {
    if (!open) return
    setQuery('')
    setPicked([])
  }, [open])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return candidates
    /* 搜索口径：标题 + `#N`。用户找卡时两种写法都会用（「fork」「#71」）。 */
    const seqQuery = q.replace(/^#/, '')
    return candidates.filter(
      (c) =>
        c.card.title.toLowerCase().includes(q) ||
        (seqQuery !== '' && String(c.card.seq) === seqQuery)
    )
  }, [candidates, query])

  if (!open) return null

  const toggle = (id: string): void =>
    setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))

  const confirmLabel =
    picked.length > 1
      ? fill(t('cf.board.catdAddN'), { n: String(picked.length) })
      : t('cf.board.catdAddOne')

  return (
    <Modal open onClose={onClose} width={520} labelledBy="cf-board-addkid-title" className="bd-dialog">
      <DialogHead
        titleId="cf-board-addkid-title"
        title={t('cf.board.catdAddTitle')}
        busy={busy}
        onClose={onClose}
      />
      {/* 往哪张归类加，写在弹层里：同时开着几个归类时，标题只说「添加工作项」分不清目标。 */}
      <p className="modal__text">#{categorySeq}</p>

      <label className="cf-input bd__catd__search">
        <Search size={13} aria-hidden />
        <input
          /* 聚焦立刻可打字：这个弹层唯一的主动作就是搜索 + 勾选。 */
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('cf.board.catdSearch')}
          aria-label={t('cf.board.catdSearch')}
        />
      </label>

      {shown.length === 0 ? (
        /* 候选为空 / 搜不到：不能只说「暂无」——用户要的是「那我现在能做什么」，
           所以把「新建」提到这里，而不是让他再去下面找。 */
        <div className="bd__catd__nores">
          <p className="modal__text modal__text--muted">
            {candidates.length === 0 ? t('cf.board.catdNoCandidates') : t('cf.board.catdNoMatch')}
          </p>
          <button type="button" className="btn btn--sm" onClick={onCreateNew} disabled={busy}>
            <Plus size={13} aria-hidden />
            {t('cf.board.catdCreateNew')}
          </button>
        </div>
      ) : (
        <>
          <h4 className="bd__catd__hd">{t('cf.board.catdExisting')}</h4>
          <ul className="bd__catd__cands">
            {shown.map(({ card, parentSeq }) => {
              const on = picked.includes(card.id)
              return (
                <li key={card.id}>
                  <label className={`bd__catd__cand${on ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={on} onChange={() => toggle(card.id)} disabled={busy} />
                    <span className="bd__catd__candseq">#{card.seq}</span>
                    <span className="bd__catd__candtitle" title={card.title}>
                      {card.title}
                    </span>
                    {/* 已在别的归类下：写出来但不禁用 —— 挂过来就是改归属。 */}
                    {parentSeq !== undefined && (
                      <span className="bd__catd__candnote">
                        {fill(t('cf.board.catdInOther'), { seq: String(parentSeq) })}
                      </span>
                    )}
                  </label>
                </li>
              )
            })}
          </ul>

          <div className="bd__catd__or" role="separator">
            <span>{t('cf.board.catdOr')}</span>
          </div>
          <button type="button" className="btn btn--sm btn--ghost" onClick={onCreateNew} disabled={busy}>
            <Plus size={13} aria-hidden />
            {t('cf.board.catdCreateNew')}
          </button>
        </>
      )}

      <div className="modal__actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>
          {t('cf.board.catdCancel')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          /* 一张都没勾时禁用而不是隐藏：按钮在不在会让人以为「添加」还没准备好。 */
          disabled={busy || picked.length === 0}
          onClick={() => onConfirm(picked)}
        >
          {confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
