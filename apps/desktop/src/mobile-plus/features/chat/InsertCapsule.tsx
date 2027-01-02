import { useState } from 'react'
import { Clock, Paperclip } from 'lucide-react'
import type { InsertAttachment, PendingInsertInfo, TakenInserts } from '../../../shared/chat-protocol'
import type { PlusChatActApi } from '../../plus-types'
import { t } from '../../strings'

/**
 * #121 阶段 2 待送达的插入消息胶囊（`plus_chat_inserts`）：输入框上方一行，同电脑端 `InsertCapsule`
 * （`renderer/src/redesign/Composer.tsx` 的 `.cf-ins` 与 `Composer.css` 的 `.cf-dock`）：回合进行中插进去、
 * 当前步骤还没结束的消息。送达后胶囊消失（快照里的 `pending` 变成空数组、键被删掉）。
 *
 * 「撤回」发 `plus_chat_act` 的 `withdraw`（与电脑端 `chat:withdraw-inserts` 同一实现）：成功后把取回的正文
 * 与附件（#286：带 `uid` 的可再次发送）交回输入框；旧电脑端不带 `uid` 时只放回正文，附件用中性提示说明。
 */
export function InsertCapsule({
  sid,
  pending,
  act,
  onReturned,
  onNotice
}: {
  sid: string
  pending: PendingInsertInfo[]
  act?: PlusChatActApi
  /** 取回的正文与附件放回输入框（该会话的草稿 / 待发列表）。 */
  onReturned(text: string, files: InsertAttachment[]): void
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  if (!pending.length) return null
  const words = pending
    .map((p) => p.text)
    .filter(Boolean)
    .join('  ')
  const files = pending.flatMap((p) => p.attachments)
  // 没有正文时写附件名（多个写「N 个附件」）；同电脑端 InsertCapsule 的胶囊文字。
  const text = words || (files.length === 1 ? files[0] : t('insertFiles', { n: files.length }))
  const title = [words, ...files, t('insertPendingHint')].filter(Boolean).join('\n')
  const withdraw = (): void => {
    if (busy || !act) return
    setBusy(true)
    void act.run(sid, { k: 'withdraw' }).then(
      (out) => {
        setBusy(false)
        if (!out.ok) {
          onNotice(out.message, false)
          return
        }
        // #286：`InsertAttachment.uid` 是电脑端还回来的上传编号（旧电脑端不带，见 shared/chat-protocol.ts）。
        const d = out.data as Partial<TakenInserts> | null
        const back = typeof d?.text === 'string' ? d.text : ''
        const list = Array.isArray(d?.attachments) ? d.attachments : []
        if (!back.trim() && list.length === 0) {
          onNotice(t('chatActWithdrawNone'), false)
          return
        }
        onReturned(back, list)
      },
      () => {
        setBusy(false)
        onNotice(t('chatActFailed'), false)
      }
    )
  }
  return (
    <div className="mx-ins" title={title}>
      <Clock size={13} aria-hidden className="mx-ins__ico" />
      <span className="mx-ins__label">{t('insertPending')}</span>
      <span className="mx-ins__text">{text}</span>
      {files.length > 0 && (
        <span className="mx-ins__files" aria-label={t('insertFiles', { n: files.length })}>
          <Paperclip size={12} aria-hidden />
          {files.length > 1 && words ? files.length : null}
        </span>
      )}
      {pending.length > 1 && <span className="mx-ins__n">{t('insertCount', { n: pending.length })}</span>}
      <button type="button" className="mx-ins__btn" disabled={busy || !act} onClick={withdraw}>
        {t('insertWithdraw')}
      </button>
    </div>
  )
}
