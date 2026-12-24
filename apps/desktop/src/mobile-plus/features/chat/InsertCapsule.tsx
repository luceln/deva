import { useState } from 'react'
import { Clock, Paperclip } from 'lucide-react'
import type { PendingInsertInfo, TakenInserts } from '../../../shared/chat-protocol'
import type { PlusChatActApi } from '../../plus-types'
import { t } from '../../strings'

/**
 * #121 阶段 2 待送达的插入消息胶囊（`plus_chat_inserts`）：输入框上方一行，同电脑端 `InsertCapsule`
 * （`renderer/src/redesign/Composer.tsx` 的 `.cf-ins` 与 `Composer.css` 的 `.cf-dock`）：回合进行中插进去、
 * 当前步骤还没结束的消息。送达后胶囊消失（快照里的 `pending` 变成空数组、键被删掉）。
 *
 * 「撤回」发 `plus_chat_act` 的 `withdraw`（与电脑端 `chat:withdraw-inserts` 同一实现）：成功后把取回的正文
 * 放回输入框（`onReturned`），可以改完再插入。附件在手机上只能拿回文件名（协议里 `plus_chat_returned` /
 * `TakenInserts` 不带可用路径，手机外发靠的是当初上传的 uid，已经随发送用掉了），所以附件不放回，只用 toast 说明。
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
  /** 取回的正文放回输入框（该会话的草稿）。附件数 > 0 时光靠 toast 说明，不放回。 */
  onReturned(text: string, files: number): void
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
        const d = out.data as Partial<TakenInserts> | null
        const back = typeof d?.text === 'string' ? d.text : ''
        const n = Array.isArray(d?.attachments) ? d.attachments.length : 0
        if (!back.trim() && n === 0) {
          onNotice(t('chatActWithdrawNone'), false)
          return
        }
        onReturned(back, n)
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
