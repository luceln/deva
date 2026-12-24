import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, RotateCw, TriangleAlert } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { Switch } from '../features/settings/Switch'
import { RELEASES_URL, type UpdateState } from '../../../shared/update'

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
 * 预览版通道开关（#155）也挂在这一块，且是各 phase 共用的同一处：有新版、下载中、出错时都要能切，
 * 不能只挂在 idle 那个分支里。
 */
export function UpdateSection(): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [state, setState] = useState<UpdateState>({ phase: 'idle', acceptPreview: false })
  const [installing, setInstalling] = useState(false)
  /* 「接收预览版更新」的显示值：跟快照 / 推送里的 `acceptPreview` 一致。
     切换时只有主进程回 `true` 才翻过来；回 `false`（写设置失败）保持原值，不假装保存成功。 */
  const [acceptPreview, setAcceptPreview] = useState(false)
  const [savingPreview, setSavingPreview] = useState(false)
  /* 更新镜像地址（#158）：输入框草稿 + 保存中 + 保存失败的行内提示。值在主进程 config.json 的
     `update.mirrorUrl`，走 `update.getMirror` / `update.setMirror`（不进 UpdateState，故不随 onState 推送，
     只在挂载时取一次、保存成功后按回流值校准）。 */
  const [mirror, setMirror] = useState('')
  const [savingMirror, setSavingMirror] = useState(false)
  const [mirrorError, setMirrorError] = useState('')
  /** 用户已经动过输入框：挂载时取回的值不再覆盖草稿（与预览开关「推送优先」同一个理由）。 */
  const mirrorTouched = useRef(false)

  useEffect(() => {
    let live = true
    let pushed = false
    const apply = (s: UpdateState): void => {
      setState(s)
      setAcceptPreview(s.acceptPreview)
    }
    const off = window.deva.update.onState((s) => {
      pushed = true
      apply(s)
    })
    // 先订阅再取快照；取回之前已收到推送就以推送为准（快照可能更旧）
    void window.deva.update.getState().then((s) => {
      if (!pushed) apply(s)
    })
    // 镜像地址与预览开关同一个 effect 里取；用户已开始输入就不覆盖
    void window.deva.update
      .getMirror()
      .then((v) => {
        if (live && !mirrorTouched.current && typeof v === 'string') setMirror(v)
      })
      .catch(() => {
        /* 读不到就保持空串（界面显示「留空 = 直连 GitHub」），不打断关于页 */
      })
    return () => {
      live = false
      off()
    }
  }, [])

  const check = (): void => void window.deva.update.check()
  const download = (): void => void window.deva.update.download()
  const install = (): void => {
    setInstalling(true)
    void window.deva.update.install()
  }
  const toggleAcceptPreview = (next: boolean): void => {
    if (savingPreview) return
    setSavingPreview(true)
    void window.deva.update
      .setAcceptPreview(next)
      .then((ok) => {
        if (ok) setAcceptPreview(next)
      })
      .catch(() => {
        /* IPC 失败同样保持原值——设置没存进去就不能显示成已开 */
      })
      .finally(() => setSavingPreview(false))
  }
  /**
   * 保存更新镜像地址（#158）：交互与 `PhoneRelaySection` 的中转地址一致——保存中禁用、成功弹 toast、
   * 失败行内提示。`setMirror` 回 `false`（地址不是 http(s) URL 或写盘失败）时保留用户输入的原值并报错，
   * 不假装保存成功；清空后保存 = 恢复直连 GitHub（主进程会删掉 `update.mirrorUrl`）。
   */
  const saveMirror = (): void => {
    if (savingMirror) return
    setSavingMirror(true)
    setMirrorError('')
    void window.deva.update
      .setMirror(mirror)
      .then((ok) => {
        if (!ok) {
          setMirrorError(t('settings.update.mirrorSaveFail'))
          return
        }
        toast.show({
          variant: 'success',
          message: mirror.trim() ? t('settings.update.mirrorSaved') : t('settings.update.mirrorCleared')
        })
        /* 主进程会去掉首尾空白与末尾斜杠：按它存下的值回填输入框；读不到就保留输入原样。 */
        return window.deva.update
          .getMirror()
          .then((v) => {
            if (typeof v === 'string') setMirror(v)
          })
          .catch(() => {})
      })
      .catch(() => setMirrorError(t('settings.update.mirrorSaveFail')))
      .finally(() => setSavingMirror(false))
  }
  const link = (href: string, label: string): React.JSX.Element => (
    <a className="cf-update__link" href={href} target="_blank" rel="noreferrer">
      {label}
      <ExternalLink size={11} />
    </a>
  )

  /** 当前 phase 对应的状态行与操作；开关放在这个函数外面，好让每个 phase 下都在。 */
  const phaseContent = (): React.JSX.Element => {
    if (state.phase === 'available') {
      const { release, mode, file } = state
      /* 版本说明正文（#158）：只有候选来自用户自填的更新镜像、且镜像上有 `notes/<版本>.md` 时 `release.notes`
         才有值；来自 GitHub 或镜像没提供时缺省。它是 Markdown 原文，这里按纯文本保留换行显示（不引 Markdown
         渲染库）；空白 / 缺省时什么都不渲染，仍只给上面的 pageUrl 链接。
         限高 + 纵向滚动：说明可能几十行，不能把「下载」按钮顶出关于页；`overflow-wrap: anywhere` 让长 URL /
         长行在 320 宽也能折行，不撑出横向滚动（外层 `.cf-update` / `.cf-about` 都是居中列，故拉满并左对齐）。 */
      const notes = release.notes?.trim() ? release.notes : ''
      return (
        <>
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
        </>
      )
    }

    if (state.phase === 'downloading') {
      return (
        <>
          <div className="cf-update__status">
            {t('settings.update.downloading').replace('{percent}', String(state.percent))}
          </div>
          <div className="cf-update__bar">
            <div className="cf-update__fill" style={{ width: `${state.percent}%` }} />
          </div>
        </>
      )
    }

    if (state.phase === 'downloaded') {
      return (
        <>
          <div className="cf-update__status is-ok">
            <CheckCircle2 size={13} />
            {t('settings.update.downloaded').replace('{version}', `v${state.release.version}`)}
          </div>
          <button className="btn btn--primary btn--sm" onClick={install} disabled={installing}>
            {installing ? <Loader2 size={13} className="spin" /> : <RotateCw size={13} />}
            {t('settings.update.install')}
          </button>
          <p className="cf-update__hint">{t('settings.update.installHint')}</p>
        </>
      )
    }

    if (state.phase === 'error') {
      const failedDownload = state.stage === 'download'
      return (
        <>
          <div className="cf-update__status is-error">
            <AlertTriangle size={13} />
            {failedDownload ? t('settings.update.downloadFailed') : t('settings.update.checkFailed')}
          </div>
          <p className="cf-update__hint cf-update__hint--mono">{state.message}</p>
          <div className="cf-update__actions">
            <button className="btn btn--sm" onClick={failedDownload ? download : check}>
              <RefreshCw size={13} />
              {t('settings.update.retry')}
            </button>
            {link(state.release?.pageUrl ?? RELEASES_URL, t('settings.update.openReleases'))}
          </div>
        </>
      )
    }

    const checking = state.phase === 'checking'
    return (
      <>
        <button className="btn btn--sm" onClick={check} disabled={checking}>
          {checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
          {checking ? t('settings.update.checking') : t('settings.update.check')}
        </button>
        {state.phase === 'latest' && (
          <div className="cf-update__status is-ok">
            <CheckCircle2 size={13} />
            {t('settings.update.latest')}
          </div>
        )}
      </>
    )
  }

  return (
    <div className="cf-update">
      {phaseContent()}
      {/* 预览版通道（#155）+ 更新镜像地址（#158）：同一张 `.cf-set` 卡片的两行设置。
          `.cf-set` / `.cf-set__row` 的一行「标题 + 说明 + 控件居右」；外层 `.cf-update` / `.cf-about`
          都是居中列，这里拉满 380 并把文字改回左对齐。
          320 宽时关于页的 `.cf-pane` 只剩 110（内容区 70）：行要能折行、说明要能折到字宽
          （`flex-basis: 0` + `overflow-wrap: anywhere`，否则 “（Windows” 这种不折行的串把行撑到
          min-content 134，顶出横向滚动）。标题至少留 160（`min(100%, 160px)`，窄过它说明一行放不下
          开关），这时开关折到下一行、仍完整可点；宽屏下不折行，开关仍靠右。 */}
      <section className="cf-set" style={{ alignSelf: 'stretch', textAlign: 'left', width: '100%' }}>
        <div className="cf-set__row" style={{ flexWrap: 'wrap' }}>
          <span
            className="cf-set__label"
            style={{ flex: '1 1 0%', minWidth: 'min(100%, 160px)', overflowWrap: 'anywhere' }}
          >
            {t('settings.update.acceptPreview')}
            <span className="cf-set__hint">{t('settings.update.acceptPreviewHint')}</span>
          </span>
          <span style={{ marginLeft: 'auto', display: 'inline-flex', flex: 'none' }}>
            <Switch
              checked={acceptPreview}
              onChange={toggleAcceptPreview}
              disabled={savingPreview}
              title={t('settings.update.acceptPreview')}
            />
          </span>
        </div>
        {/* 更新镜像地址：标签与说明独占一行，输入框与保存按钮在下一行（同 PhoneRelaySection 的中转地址）。
            输入框 + 保存按钮那一行与中转地址共用 redesign.css 的 `.cf-urlbox` / `.cf-urlbox__field`
            （输入框 `flex: 1 1 140px` + `min-width: 0`，放不下时按钮折到下一行），这里不再内联重写。 */}
        <div className="cf-set__row">
          <span className="cf-set__label" style={{ flex: '1 1 0%', minWidth: 0, overflowWrap: 'anywhere' }}>
            {t('settings.update.mirrorUrl')}
            <span className="cf-set__hint">{t('settings.update.mirrorUrlHint')}</span>
          </span>
        </div>
        <div className="cf-urlbox">
          <div className="cf-urlbox__field">
            <input
              className="cf-input"
              value={mirror}
              placeholder={t('settings.update.mirrorUrlPlaceholder')}
              aria-label={t('settings.update.mirrorUrl')}
              disabled={savingMirror}
              onChange={(e) => {
                mirrorTouched.current = true
                setMirror(e.target.value)
                if (mirrorError) setMirrorError('')
              }}
            />
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={saveMirror}
              disabled={savingMirror}
            >
              {savingMirror && <Loader2 size={13} className="spin" />}
              {t('settings.update.mirrorSave')}
            </button>
          </div>
          {/* 保存失败的行内提示：同 PhoneRelaySection 的校验失败提示——输入框下面一行红字 + 警示图标
              （`.cf-schedprev.is-invalid`，TasksPane 也复用成通用提交失败提示）；橙色 `.cf-setrow__note--warn`
              是风险提示，校验失败不用它。 */}
          {mirrorError && (
            <div className="cf-schedprev is-invalid" role="alert">
              <TriangleAlert size={13} />
              <span>{mirrorError}</span>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
