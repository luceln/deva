import { useEffect, useState } from 'react'
import { Modal } from '../components/Modal'
import { DialogHead } from './DialogHead'
import { useI18n } from '../i18n/i18n'
import './claim-dialog.css'
import type { ChatSessionMeta } from '../../../preload'

/**
 * 指派看板卡的认领会话（方案第二步补的缺口）。
 *
 * ## 为什么需要人指派
 *
 * 认领原来只由 AI 侧写入触发；而空看板里**所有卡都是人建的**，于是
 * 「人建卡 → 人写东西（无 sessionId）→ claims 永远空 → 评论永不触发」形成死锁。
 * 空看板是正常初始状态，所以必须给人一个显式指派入口。
 *
 * ## 为什么自绘 `Modal` + 列表，而不是 `Select`
 *
 * `Select` 是下拉：它适合「在一个确定的小集合里选一个值」（模型、优先级）。
 * 这里要做的是**挑一个对话**——数量可能几十个、每项还带最近活动时间与角色名，
 * 而下拉不适合展示这些。`redesign/` 里自绘 `Modal` 已有先例
 * （`RemoveBranchDialog` / `ModelRosterDialog` / `RewindModal` / `GitWidget`）。
 *
 * ## 为什么列表里排除成员子会话
 *
 * `parentId` 有值的会话是某个主对话的成员子会话（干活的那只手），不是「一个能认领卡的对话」。
 * 让它出现会让人指派给一个只负责执行的角色，而它并不做「这张卡该不该推进」的判断。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - **一个会话都没有**（实测 `listSessions(null)` 返回 0）→ 显示提示并禁用确认，
 *    不显示空列表：空列表看起来像加载失败。
 *  - 已归档的会话不列（`archived`）：归档的对话不会再有回合。
 *  - 指派失败（`BoardWriteResult.ok === false`）→ 把 `message` 原样显示，
 *    不静默关闭弹层（否则用户以为成了）。
 *  - 指派成功后**立刻关闭**：指派即通知那个会话，用户不需要再做什么。
 */
export function ClaimSessionDialog({
  open,
  onClose,
  cardSeq,
  cardTitle,
  currentSessionId,
  onPick
}: {
  open: boolean
  onClose: () => void
  cardSeq: number
  cardTitle: string
  /** 当前最近在管的会话 id（列表里标出来，避免重复指派同一个）。 */
  currentSessionId?: string
  onPick: (sessionId: string, sessionName: string) => Promise<string | null>
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [list, setList] = useState<ChatSessionMeta[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    let alive = true
    setList(null)
    setErr('')
    void window.deva.chat
      .listSessions(null)
      .then((all) => {
        if (!alive) return
        // 只留「能接班」的对话：非成员子会话、未归档。按最近活动倒序（用户找的是「刚跟我说过话的那个」）。
        setList(all.filter((s) => !s.parentId && !s.archived).sort((a, b) => b.updatedAt - a.updatedAt))
      })
      .catch(() => {
        if (alive) setList([])
      })
    return () => {
      alive = false
    }
  }, [open])

  if (!open) return null

  const pick = async (s: ChatSessionMeta): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr('')
    const message = await onPick(s.id, s.title)
    setBusy(false)
    if (message) setErr(message)
    else onClose()
  }

  const empty = list !== null && list.length === 0

  return (
    <Modal open onClose={onClose} width={460} labelledBy="cf-board-claim-title" className="bd-dialog">
      <DialogHead
        titleId="cf-board-claim-title"
        title={t('cf.board.claimPickTitle')}
        busy={busy}
        onClose={onClose}
      />
      <p className="modal__text">
        #{cardSeq} {cardTitle}
      </p>

      {empty ? (
        /* 空态：说清「要先去开一个」而不是只说「没有」——否则用户不知道下一步。
           产品里没有会话时这是最常见的起点（新装的库）。 */
        <p className="modal__text modal__text--muted">{t('cf.board.claimNoSessions')}</p>
      ) : list === null ? (
        <p className="modal__text modal__text--muted">{t('cf.board.claimLoading')}</p>
      ) : (
        <div className="cf-claimlist" role="list">
          {list.map((s) => (
            <button
              key={s.id}
              type="button"
              role="listitem"
              className="cf-claimlist__row btn"
              disabled={busy}
              onClick={() => void pick(s)}
            >
              <span className="cf-claimlist__title">{s.title || t('cf.board.claimUntitled')}</span>
              {s.id === currentSessionId && (
                <span className="cf-claimlist__now">{t('cf.board.claimCurrent')}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {!!err && <p className="cf-setrow__note--warn">{err}</p>}

      <div className="modal__actions">
        <button type="button" className="btn" onClick={onClose}>
          {t('cf.board.claimCancel')}
        </button>
      </div>
    </Modal>
  )
}