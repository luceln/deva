import { useEffect, useState } from 'react'
import { NativeDialog } from '../../../mobile/dialog'
import { RELEASES_URL } from '../../../shared/update'
import type { PlusUpdateSource } from '../../plus-types'
import { t } from '../../strings'
import { markRestartPending } from '../../update-restart'

type Act = 'check' | 'download' | 'install'

/**
 * 设置页「电脑端更新」（#140）：所有状态以电脑端 `plus_update` 为权威，操作只在点按钮时发。
 * 快照没到（version 为空）或电脑端没连上（ready=false）时按钮禁用；下载 / 安装是否可用取决于安装方式。
 */
export function UpdateSection({
  update,
  ready,
  busy
}: {
  update: PlusUpdateSource
  ready: boolean
  busy: number
}): React.JSX.Element {
  const [pending, setPending] = useState<Act | null>(null)
  const [actError, setActError] = useState<string | null>(null)
  /* #285：点了「取消下载」到电脑端推回新状态之间先禁用按钮，免得连点两下发出两次 cancel。 */
  const [cancelling, setCancelling] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const version = update.version
  const hasSnapshot = version.length > 0
  const blocked = !ready || !hasSnapshot || pending !== null
  const state = update.state
  // #155：显示值以电脑端快照里的 acceptPreview 为准，切完等电脑端推新快照才翻过去。
  const acceptPreview = update.acceptPreview
  const toggleBlocked = blocked || toggling

  // 电脑端推送了新状态（检查完成、开始下载、出错、取消后回 idle 等）就清掉上一次操作失败提示，避免旧错误一直挂着。
  useEffect(() => setActError(null), [state.phase])
  // #285：电脑端推回新状态（离开 downloading）即解锁「取消下载」，不必等回执。
  useEffect(() => {
    if (state.phase !== 'downloading') setCancelling(false)
  }, [state.phase])
  // 开关被电脑端改过来（自己切成功或电脑上切了）也清掉上一次切换失败提示。
  useEffect(() => setToggleError(null), [acceptPreview])

  const run = async (op: Exclude<Act, 'install'>): Promise<void> => {
    if (blocked) return
    setActError(null)
    setPending(op)
    const r = await update.act[op]()
    setPending(null)
    if (!r.ok) setActError(r.message || t('updFailed'))
  }

  /**
   * #285 取消下载：回执 ok 只代表电脑端受理，状态回 `idle` 由随后的 `plus_update` 推回。
   * 当前已不在下载中时电脑端回 `busy`，按无操作处理、不报错。
   * 回执落定就解锁（`finally`）：电脑端那次 `plus_update` 推送丢了也不会把按钮永久禁用；
   * 连点防重仍靠 `cancelling` 守卫与按钮 `disabled`，取消成功后的界面切换仍靠上面的 phase effect。
   */
  const cancelDownload = async (): Promise<void> => {
    if (cancelling || blocked) return
    setActError(null)
    setCancelling(true)
    try {
      const r = await update.act.cancel()
      if (!r.ok && r.error !== 'busy') setActError(r.message || t('updFailed'))
    } finally {
      setCancelling(false)
    }
  }

  const toggleAcceptPreview = async (): Promise<void> => {
    if (toggleBlocked) return
    setToggleError(null)
    setToggling(true)
    const r = await update.act.setAcceptPreview(!acceptPreview)
    setToggling(false)
    if (!r.ok) setToggleError(r.message || t('updFailed'))
  }

  const confirmInstall = async (): Promise<void> => {
    setConfirming(false)
    if (blocked) return
    setActError(null)
    setPending('install')
    const r = await update.act.install()
    setPending(null)
    if (!r.ok) {
      setActError(r.message || t('updFailed'))
      return
    }
    // 电脑端已受理：先乐观进入重启等待态；记录的是「重启前的版本」，重连后版本变了才弹成功提示。
    // 失败（ok:false）不回退到这一态。
    markRestartPending(version)
  }

  let status = t('updIdle')
  const notes: React.ReactNode[] = []
  let action: React.ReactNode = null
  const notesLink = (href: string, key: string): React.ReactNode => (
    <span key={key}>
      <a className="linkbtn" href={href} target="_blank" rel="noreferrer">
        {t('updNotes')}
      </a>
    </span>
  )

  switch (state.phase) {
    case 'idle':
      action = (
        <button type="button" className="btn" disabled={blocked} onClick={() => void run('check')}>
          {t('updCheck')}
        </button>
      )
      break
    case 'checking':
      status = t('updChecking')
      action = (
        <button type="button" className="btn" disabled>
          {t('updChecking')}
        </button>
      )
      break
    case 'latest':
      status = t('updLatest')
      action = (
        <button type="button" className="btn" disabled={blocked} onClick={() => void run('check')}>
          {t('updCheck')}
        </button>
      )
      break
    case 'available': {
      status = t('updAvailable', { version: `v${state.release.version}` })
      notes.push(notesLink(state.release.pageUrl, 'notes'))
      if (update.installMode === 'auto') {
        action = (
          <button type="button" className="btn" disabled={blocked} onClick={() => void run('download')}>
            {t('updDownload')}
          </button>
        )
      } else {
        notes.push(
          <span key="manual" className="upd-note">
            {t('updManual')}
          </span>
        )
      }
      break
    }
    case 'downloading': {
      const percent = Math.max(0, Math.min(100, Math.round(state.percent)))
      status = t('updDownloading', { percent })
      notes.push(
        <span key="bar" className="bar upd-bar">
          <i style={{ width: `${percent}%` }} />
        </span>
      )
      // #285：下载中途可取消（以前只有进度条、没有出口）。取消后电脑端把状态推回 idle，这里自然回到「检查更新」。
      action = (
        <button type="button" className="btn" disabled={blocked || cancelling} onClick={() => void cancelDownload()}>
          {t('updCancelDownload')}
        </button>
      )
      break
    }
    case 'downloaded':
      status = t('updDownloaded', { version: `v${state.release.version}` })
      notes.push(
        <span key="hint" className="upd-note">
          {t('updInstallHint')}
        </span>
      )
      action = (
        <button type="button" className="btn btn--primary" disabled={blocked} onClick={() => setConfirming(true)}>
          {t('updInstall')}
        </button>
      )
      break
    case 'error': {
      status = t('updFailed')
      notes.push(
        <span key="message" className="upd-note">
          {state.message}
        </span>
      )
      notes.push(notesLink(state.release?.pageUrl ?? RELEASES_URL, 'notes'))
      // #253：下载失败且候选还在时「重试」重发下载；候选没了或检查失败时「重试」本身就是重新检查。
      const retryDownload = state.stage === 'download' && !!state.release
      action = (
        <span className="upd-acts">
          <button type="button" className="btn" disabled={blocked} onClick={() => void run(retryDownload ? 'download' : 'check')}>
            {t('updRetry')}
          </button>
          {/* #285：「重新检查」是独立入口（重新选候选 / 换源），只在「重试」不是它的时候另给一个，
              否则并排两个同义按钮只会让人犹豫。 */}
          {retryDownload && (
            <button type="button" className="btn" disabled={blocked} onClick={() => void run('check')}>
              {t('updRecheck')}
            </button>
          )}
        </span>
      )
      break
    }
  }

  return (
    <>
      <div className="cell">
        <span className="cell__k">
          <b>{t('updVersion')}</b>
        </span>
        <span className="cell__v">{hasSnapshot ? `v${version}` : '—'}</span>
      </div>
      <div className="cell">
        <span className="cell__k">
          <b>{t('updStatus')}</b>
          <span>{status}</span>
          {!ready && (
            <span className="upd-note">
              {t('updOffline')}
            </span>
          )}
          {actError && <span className="upd-note">{actError}</span>}
          {notes}
        </span>
        {action}
      </div>
      {/* #155：预览版通道开关，和 PC 一样挂在状态下边；`.sw` 沿用原版设置页通知开关的写法。 */}
      <div className="cell">
        <span className="cell__k">
          <b>{t('updAcceptPreview')}</b>
          <span>{t('updAcceptPreviewHint')}</span>
          {toggleError && <span className="upd-note">{toggleError}</span>}
        </span>
        <button
          type="button"
          className={`sw${acceptPreview ? ' is-on' : ''}`}
          disabled={toggleBlocked}
          aria-pressed={acceptPreview}
          aria-label={t('updAcceptPreview')}
          onClick={() => void toggleAcceptPreview()}
        />
      </div>
      {confirming && (
        <NativeDialog
          title={t('updInstall')}
          message={busy > 0 ? t('updInstallBusy', { n: busy }) : t('updInstallHint')}
          confirmLabel={t('updInstall')}
          danger={busy > 0}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void confirmInstall()}
        />
      )}
    </>
  )
}

/** 「正在重启并安装…」等待行：跨导航 / 刷新保留，不依赖 plus 能力是否还在。 */
export function RestartingRow({ slow }: { slow: boolean }): React.JSX.Element {
  return (
    <div className="cell">
      <span className="cell__k">
        <b>{t('updRestarting')}</b>
        <span className="upd-note">{slow ? t('updRestartSlow') : t('updRestartingHint')}</span>
      </span>
      {!slow && (
        <span className="cell__v">
          <span className="spin" />
        </span>
      )}
    </div>
  )
}
