import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, RotateCw, X } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { RELEASES_URL, type UpdateState } from '../../../shared/update'
import { reportWarn } from '../log-bridge'

const PLATFORM = window.deva?.platform ?? (navigator.userAgent.includes('Mac') ? 'darwin' : '')
const IS_MAC = PLATFORM === 'darwin'
const IS_LINUX = PLATFORM === 'linux'

/** 手动更新时的说明文案：各平台（Linux 再分 deb / AppImage）的「下载之后怎么装」不一样。 */
function manualHintKey(file: string | null): string {
  if (IS_MAC) return 'settings.update.manualHintMac'
  if (IS_LINUX)
    return file?.endsWith('.deb') ? 'settings.update.manualHintDeb' : 'settings.update.manualHintLinux'
  return 'settings.update.manualHint'
}

/**
 * 关于页的「检查更新」：只在点按钮时检查。状态由主进程持有（services/updater.ts），这里只展示与触发——
 * 下载途中离开关于页再回来，进度照样接得上。
 *
 * 这一块保持原版形态（`.cf-update` 居中窄列 + 一个按钮 + 状态行）。二开加的两项设置
 * （「接收预览版更新」开关、「更新镜像地址」）已拆到 `UpdatePrefsPane.tsx`、挂在单独的「更新」tab：
 * 用户原话「二开的设置放在关于 tab 里跟原版的都不协调」，关于页只留原版内容。
 */
export function UpdateSection(): React.JSX.Element {
  const { t } = useI18n()
  /* `acceptPreview` 是二开在 shared 的 `UpdateState` 里加的必填字段（每个 phase 都带），
     这一块不读它，但初始状态得按类型给全。 */
  const [state, setState] = useState<UpdateState>({ phase: 'idle', acceptPreview: false })
  const [installing, setInstalling] = useState(false)
  /* #285：点了「取消下载」后到主进程推回新状态之间，按钮要先禁用，免得连点两下发出两次 cancel。
     `cancelling` 给界面（按钮禁用态），`cancellingRef` 给点击处理——同一个任务里连点两下时
     React 还没重渲染，闭包里的 state 还是旧值，只有 ref 当得住第二下。 */
  const [cancelling, setCancelling] = useState(false)
  const cancellingRef = useRef(false)

  useEffect(() => {
    let pushed = false
    const off = window.deva.update.onState((s) => {
      pushed = true
      setState(s)
      /* 取消完成 = 主进程把 phase 推离 downloading（推回 idle，见 #285 接口约定）；临走前把按钮解锁。
         即使那次推送没来，cancel() 的 promise 落定后 finally 也会解锁，不会卡在禁用态。 */
      if (s.phase !== 'downloading') {
        cancellingRef.current = false
        setCancelling(false)
      }
    })
    // 先订阅再取快照；取回之前已收到推送就以推送为准（快照可能更旧）
    void window.deva.update.getState().then((s) => {
      if (!pushed) setState(s)
    })
    return off
  }, [])

  const check = (): void => void window.deva.update.check()
  const download = (): void => void window.deva.update.download()
  const install = (): void => {
    setInstalling(true)
    void window.deva.update.install()
  }
  /* #285 取消下载：`window.deva.update.cancel()`（preload → IPC `update:cancel`）。 */
  const cancel = (): void => {
    if (cancellingRef.current) return
    cancellingRef.current = true
    setCancelling(true)
    void window.deva.update
      .cancel()
      .catch((e) => reportWarn('[update] 取消下载失败', e))
      .finally(() => {
        cancellingRef.current = false
        setCancelling(false)
      })
  }
  const link = (href: string, label: string): React.JSX.Element => (
    <a className="cf-update__link" href={href} target="_blank" rel="noreferrer">
      {label}
      <ExternalLink size={11} />
    </a>
  )

  if (state.phase === 'available') {
    const { release, mode, file } = state
    /* 版本说明正文（#158）：只有候选来自用户自填的更新镜像、且镜像上有 `notes/<版本>.md` 时 `release.notes`
       才有值；来自 GitHub 或镜像没提供时缺省。它是 Markdown 原文，这里按纯文本保留换行显示（不引 Markdown
       渲染库）；空白 / 缺省时什么都不渲染，仍只给上面的 pageUrl 链接。
       限高 + 纵向滚动：说明可能几十行，不能把「下载」按钮顶出关于页；`overflow-wrap: anywhere` 让长 URL /
       长行在 320 宽也能折行，不撑出横向滚动（外层 `.cf-update` / `.cf-about` 都是居中列，故拉满并左对齐）。 */
    const notes = release.notes?.trim() ? release.notes : ''
    return (
      <div className="cf-update">
        <div className="cf-update__status">
          {t('settings.update.available').replace('{version}', `v${release.version}`)}
          {link(release.pageUrl, t('settings.update.notes'))}
        </div>
        {notes && (
          <div
            className="cf-update__hint"
            style={{
              alignSelf: 'stretch',
              width: '100%',
              boxSizing: 'border-box',
              margin: 0,
              padding: '8px 10px',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              background: 'var(--bg-inset)',
              color: 'var(--fg-muted)',
              textAlign: 'left',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              maxHeight: 160,
              overflowY: 'auto',
              overscrollBehavior: 'contain'
            }}
          >
            {notes}
          </div>
        )}
        <button className="btn btn--primary btn--sm" onClick={download}>
          <Download size={13} />
          {mode === 'auto'
            ? t('settings.update.download')
            : mode === 'portable'
              ? t('settings.update.downloadPortable')
              : t('settings.update.downloadInstaller')}
        </button>
        {mode === 'manual' && (
          <p className="cf-update__hint">
            {t(manualHintKey(file)).replace('{file}', file ?? '')}
          </p>
        )}
        {mode === 'portable' && (
          <p className="cf-update__hint">{t('settings.update.portableHint')}</p>
        )}
      </div>
    )
  }

  if (state.phase === 'downloading') {
    return (
      <div className="cf-update">
        <div className="cf-update__status">
          {t('settings.update.downloading').replace('{percent}', String(state.percent))}
        </div>
        <div className="cf-update__bar">
          <div className="cf-update__fill" style={{ width: `${state.percent}%` }} />
        </div>
        {/* #285：下载中途可以取消（以前这里只有进度条，没有出口）。取消后主进程把状态推回 `idle`，
            这一块自然回到「检查更新」入口。 */}
        <div className="cf-update__actions">
          <button className="btn btn--sm" onClick={cancel} disabled={cancelling}>
            {cancelling ? <Loader2 size={13} className="spin" /> : <X size={13} />}
            {t('settings.update.cancelDownload')}
          </button>
        </div>
      </div>
    )
  }

  if (state.phase === 'downloaded') {
    return (
      <div className="cf-update">
        <div className="cf-update__status is-ok">
          <CheckCircle2 size={13} />
          {t('settings.update.downloaded').replace('{version}', `v${state.release.version}`)}
        </div>
        <button className="btn btn--primary btn--sm" onClick={install} disabled={installing}>
          {installing ? <Loader2 size={13} className="spin" /> : <RotateCw size={13} />}
          {t('settings.update.install')}
        </button>
        <p className="cf-update__hint">{t('settings.update.installHint')}</p>
      </div>
    )
  }

  if (state.phase === 'error') {
    const failedDownload = state.stage === 'download'
    // 下载失败但候选还在 → 重试重发下载；候选已被清（更新源已变化）→ 重试改为重新检查
    const retryDownload = failedDownload && !!state.release
    return (
      <div className="cf-update">
        <div className="cf-update__status is-error">
          <AlertTriangle size={13} />
          {failedDownload ? t('settings.update.downloadFailed') : t('settings.update.checkFailed')}
        </div>
        <p className="cf-update__hint cf-update__hint--mono">{state.message}</p>
        <div className="cf-update__actions">
          {/* 图标跟着动作走：重试重发下载 → Download（同「下载更新」），重试是重新检查 → RefreshCw。 */}
          <button className="btn btn--sm" onClick={retryDownload ? download : check}>
            {retryDownload ? <Download size={13} /> : <RefreshCw size={13} />}
            {t('settings.update.retry')}
          </button>
          {/* #285：「重新检查」是独立入口（重新选候选 / 换源），只在重试不是它的时候才摆：
              候选没了或检查失败时「重试」本身就是重新检查，再摆一个同义按钮只会让人犯迷糊。 */}
          {retryDownload && (
            <button className="btn btn--sm" onClick={check}>
              <RefreshCw size={13} />
              {t('settings.update.recheck')}
            </button>
          )}
          {link(state.release?.pageUrl ?? RELEASES_URL, t('settings.update.openReleases'))}
        </div>
      </div>
    )
  }

  const checking = state.phase === 'checking'
  return (
    <div className="cf-update">
      {/* 「检查更新」按钮的说明挂在按钮自己的 `title`（悬浮提示）上，不在按钮下面写一行字。 */}
      <button className="btn btn--sm" onClick={check} disabled={checking} title={t('settings.update.checkHint')}>
        {checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
        {checking ? t('settings.update.checking') : t('settings.update.check')}
      </button>
      {state.phase === 'latest' && (
        <div className="cf-update__status is-ok">
          <CheckCircle2 size={13} />
          {t('settings.update.latest')}
        </div>
      )}
    </div>
  )
}
