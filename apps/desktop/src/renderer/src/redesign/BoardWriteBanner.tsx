import { useEffect, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { boardApi } from './board-api'
import type { BoardWriteFailure } from '../../../shared/board-protocol'

/**
 * 看板写盘失败提示条（#152）。
 *
 * ## 为什么是常驻条，不是 toast
 * `write-failed` 的 toast 一闪就没了，而「冲突」**不会自愈**：主进程不推进基线，之后每一次写盘
 * 都撞同一个冲突。用户需要一条一直在的提示（带恢复入口），而不是一条看漏就以为已经好了的 toast。
 *
 * ## 两种失败语气不同
 * - `conflict`：盘上 `board.json` 被外部改过、同卡合并合不上；盘上那份保留。标题用 warning 橙。
 * - `io` / `load-failed`：读写 board.json 本身失败 / 载入时读不出来。这两类是「本机文件出问题」，
 *   用 danger 红——与 `BoardWriteFailureKind` 的注释口径一致。
 *
 * 正文只显示主进程给的 `message`（它已写明原因、盘上那份是否保留、怎么恢复），不另加提示句——
 * 再加一行「点右侧按钮…」只是把同一件事说两遍。
 *
 * ## 「重新载入看板」按钮
 * 调 `reload()`（`taskboard:reload`）：丢内存、以盘上为准重载。主进程无论成败都会广播一次
 * `taskboard:changed`（`BoardPane` 的 `onChanged` 据此把整板刷成盘上的现状）；成功 → 调
 * `onReloaded()` 让上层收起提示条；失败 → 如实把 `message` 显示在条上（文件损坏时原文件已改名保留，
 * 不能假装成功），此时主进程也会推一条 `load-failed` 状态，由上层订阅更新。
 *
 * 渲染位置由调用方定：放在 `BoardWorkspace` 顶栏与主体之间的横带，跨列、跨详情都在。
 */
export function BoardWriteBanner({
  failure,
  onReloaded
}: {
  failure: BoardWriteFailure
  onReloaded: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  /* 「重新载入看板」失败时主进程返回的那句话。主进程同时会推一条新的 `load-failed` 状态
     （已含「重新载入看板失败：…」），推送到达后 `failure` 变了就清掉这份本地覆盖，免得同一句显示两遍。 */
  const [reloadError, setReloadError] = useState<string | null>(null)
  useEffect(() => setReloadError(null), [failure])
  const isConflict = failure.kind === 'conflict'
  const message = reloadError ?? failure.message

  const title = t(isConflict ? 'cf.board.writeConflictTitle' : 'cf.board.writeFailedTitle')

  const reload = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setReloadError(null)
    try {
      const r = await boardApi().reload()
      if (r.ok) {
        onReloaded()
        return
      }
      /* 失败如实显示：`message` 是主进程给的那句话（文件读不出来 / 解析失败的原因）。 */
      setReloadError(r.message?.trim() || t('cf.board.reloadFailed'))
    } catch {
      setReloadError(t('cf.board.reloadFailed'))
    }
    setBusy(false)
  }

  return (
    <div
      className={`bd-writefail${isConflict ? ' is-conflict' : ' is-error'}`}
      role="alert"
      aria-live="assertive"
    >
      <TriangleAlert size={14} className="bd-writefail__icon" aria-hidden />
      <div className="bd-writefail__text">
        <span className="bd-writefail__title">{title}</span>
        {/* 主进程那句是完整的一句（是什么原因、盘上那份是否保留、怎么恢复），原样显示。 */}
        <span className="bd-writefail__msg">{message}</span>
      </div>
      <button
        type="button"
        className="btn btn--sm bd-writefail__btn"
        disabled={busy}
        aria-busy={busy}
        onClick={() => void reload()}
      >
        {t('cf.board.reloadFromDisk')}
      </button>
    </div>
  )
}
