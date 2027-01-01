/**
 * 设置 › 更新：二开的更新偏好（「接收预览版更新」开关 + 「更新源前缀」输入框 + 公共 GitHub 代理开关 +
 * 首选源与测速的只读行，#277）。
 *
 * ## 为什么单独一个 tab，不挂在关于页
 *
 * 原版关于页只有 hero（图标 / 名字 / 版本 / tagline）与「检查更新」那一块，全部居中。二开的这几项
 * 是 `.cf-set` 行式设置，塞进关于页会跟原版居中的 hero 打架（用户原话：「二开的设置放在关于 tab 里
 * 跟原版的都不协调」）。所以另开一个「更新」tab，关于页恢复原版。
 *
 * ## 结构
 *
 * 照原版 `GeneralPane`：`h2.cf-pane__title` + 一张 `.cf-set` 卡片，行是 `div.cf-set__label` + 行尾控件，
 * **行里不写解释文字**——各行的 hint 挂在行 `title` 上（原生悬浮提示）：
 * - 接收预览版更新（#155）：默认关闭，开启后检查更新会发现预览版（Windows 安装版走应用内增量更新）；
 * - 更新源前缀（#158 / #277）：只填前缀（`https://120.46.60.188`、`https://wget.la` 都行），系统自己找更新文件；
 *   留空则用预置源。值在主进程 config.json 的 `update.mirrorUrl`，走 `update.getMirror` / `update.setMirror`；
 * - 公共 GitHub 代理（#277）：默认关闭（第三方服务可篡改更新包，用户选了「预置但默认关闭、可一键启用」）；
 *   值在 `update.usePresetProxies`，走 `update.getPresetProxies` / `update.setPresetProxies`，回 true 才翻开关；
 * - 首选源（#277，只读）：`update.getSources()` 里带 `chosen` 且已测速（`measuredAt` 非空）的那条，显示 host 与
 *   速度；没有 `chosen` 行（缓存全过期）或那条 `measuredAt` 为 null（只有下载成功占位条目）写「未测速」。
 *   挂载时、保存前缀后、切完代理开关后、切完预览通道后各重新取一次（通道决定候选源与 feed 频道）。
 * 控件贴右靠自带 `margin-left: auto`：`Toggle` 的 `.cf-switch` 有；输入框与只读值在样式里补上。
 *
 * 预览版通道走 `update.setAcceptPreview`，只有主进程回 `true` 才翻开关（写成功才刷新测速报告；写失败不假装保存成功）。
 *
 * 卡片里的每一行是下面的具名子组件（`SwitchRow` / `MirrorPrefixRow` / `PreferredSourceRow`），
 * 状态与 IPC 动作仍留在这个组件里（函数大小判据 ≤150 行）。
 */
import { useEffect, useRef, useState } from 'react'
import { Loader2, TriangleAlert } from 'lucide-react'
import type { UpdateSourceResult } from '../../../shared/update'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { Toggle } from './shell-common'

/** 前缀只显示 host（`https://120.46.60.188/update` → `120.46.60.188`）；不是合法 URL 就原样显示。 */
function hostOf(prefix: string): string {
  try {
    return new URL(prefix).host || prefix
  } catch {
    return prefix
  }
}

/** 吞吐按 KB/s、MB/s 显示（速度 = 字节/秒）；非正数返回空串，调用方不画速度段。 */
function formatSpeed(bps: number | null): string {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) return ''
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`
}

/**
 * 挂载时的一次性载入（原组件里 `useEffect(..., [])` 那一段）：先订阅预览通道推送、再取一次快照；
 * 更新源前缀（用户已动过输入框就不再覆盖草稿）、公共代理开关、测速报告各取一次。
 * `live` 只在卸载后拦掉迟到的 `set*`。
 */
function useUpdatePrefsMount(opts: {
  setAcceptPreview: (v: boolean) => void
  setMirror: (v: string) => void
  setPresetProxies: (v: boolean) => void
  mirrorTouched: { current: boolean }
  loadSources: () => void
}): void {
  const { setAcceptPreview, setMirror, setPresetProxies, mirrorTouched, loadSources } = opts
  useEffect(() => {
    let live = true
    // 预览版开关跟主进程状态走：先订阅推送，再取一次快照（取回之前已收到推送就以推送为准）
    const off = window.deva.update.onState((s) => setAcceptPreview(s.acceptPreview))
    void window.deva.update.getState().then((s) => {
      if (live) setAcceptPreview(s.acceptPreview)
    })
    void window.deva.update
      .getMirror()
      .then((v) => {
        if (live && !mirrorTouched.current && typeof v === 'string') setMirror(v)
      })
      .catch(() => {
        /* 读不到就保持空串（界面提示「留空则使用预置源」），不打断设置页 */
      })
    void window.deva.update
      .getPresetProxies()
      .then((v) => {
        if (live && typeof v === 'boolean') setPresetProxies(v)
      })
      .catch(() => {
        /* 读不到就保持默认关 */
      })
    loadSources()
    return () => {
      live = false
      off()
    }
  }, [])
}

/** 开关行：标签 + 行尾 `Toggle`，说明挂在行 `title` 上（接收预览版更新 / 公共 GitHub 代理两行共用）。 */
function SwitchRow(props: {
  hint: string
  label: string
  on: boolean
  disabled: boolean
  onToggle: () => void
}): React.JSX.Element {
  return (
    <div className="cf-set__row" title={props.hint}>
      <div className="cf-set__label">{props.label}</div>
      <Toggle on={props.on} disabled={props.disabled} onChange={props.onToggle} />
    </div>
  )
}

/** 更新源前缀：一行——标签 + 输入框（`margin-left: auto` 贴右，宽到能看清大半条 URL，窄屏可收缩）+ 保存按钮。 */
function MirrorPrefixRow(props: {
  value: string
  saving: boolean
  onInput: (value: string) => void
  onSave: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-set__row" title={t('settings.update.mirrorUrlHint')}>
      <div className="cf-set__label">{t('settings.update.mirrorUrl')}</div>
      <input
        className="cf-input"
        style={{ flex: '0 1 240px', minWidth: 96, marginLeft: 'auto' }}
        value={props.value}
        placeholder={t('settings.update.mirrorUrlPlaceholder')}
        aria-label={t('settings.update.mirrorUrl')}
        disabled={props.saving}
        onChange={(e) => props.onInput(e.target.value)}
      />
      <button
        type="button"
        className="btn btn--primary btn--sm"
        onClick={props.onSave}
        disabled={props.saving}
      >
        {props.saving && <Loader2 size={13} className="spin" />}
        {t('settings.update.mirrorSave')}
      </button>
    </div>
  )
}

/**
 * #277 首选源（只读）：有 chosen 且已测速才显示 host 与速度（host 空串也算没测出来），否则写「未测速」。
 * 速度单独一段（不拿符号做分隔），超长 host 只省略 host 段（完整前缀放在 host 的 title 上），速度段不被压掉。
 */
function PreferredSourceRow(props: {
  measured: UpdateSourceResult | null
  host: string
  speed: string
}): React.JSX.Element {
  const { t } = useI18n()
  const { measured, host, speed } = props
  return (
    <div className="cf-set__row cf-srcrow" title={t('settings.update.sourceHint')}>
      <div className="cf-set__label">{t('settings.update.sourceLabel')}</div>
      <span className="cf-srcval">
        {measured && host ? (
          <>
            <span className="cf-srcval__host" title={measured.prefix}>
              {host}
            </span>
            {speed && <span className="cf-srcval__speed">{speed}</span>}
          </>
        ) : (
          <span className="cf-srcval__host">{t('settings.update.sourceUnmeasured')}</span>
        )}
      </span>
    </div>
  )
}

/**
 * 「更新源前缀」一行的状态与动作（整组抽出，原来是 `UpdatePrefsPane` 里的 state + `onMirrorInput` + `saveMirror`）：
 * 输入框草稿、保存中、保存失败的行内提示、输入改动、保存；保存成功后按主进程回流的存值校准草稿并调 `onSaved`。
 * 挂载时的首次取回仍由 `useUpdatePrefsMount` 调这里的 `setMirror` / 读 `touched`（保持原来的载入顺序）。
 */
function useMirrorPrefix(onSaved: () => void): {
  value: string
  saving: boolean
  error: string
  setMirror: (v: string) => void
  touched: { current: boolean }
  onInput: (value: string) => void
  save: () => void
} {
  const { t } = useI18n()
  const toast = useToast()
  /* 值不进 UpdateState，只在挂载时取一次、保存成功后按回流值校准。 */
  const [mirror, setMirror] = useState('')
  const [savingMirror, setSavingMirror] = useState(false)
  const [mirrorError, setMirrorError] = useState('')
  /** 用户已经动过输入框：挂载时取回的值不再覆盖草稿（与预览开关「推送优先」同一个理由）。 */
  const mirrorTouched = useRef(false)

  /** 前缀输入框改动：记下「用户已动过」，并清掉上一次的保存失败提示。 */
  const onInput = (value: string): void => {
    mirrorTouched.current = true
    setMirror(value)
    if (mirrorError) setMirrorError('')
  }

  /**
   * 保存更新源前缀：交互与 `PhoneRelaySection` 的中转地址一致——保存中禁用、成功弹 toast、
   * 失败行内提示。`setMirror` 回 `false`（不是 http(s) URL 或写盘失败）时保留用户输入的原值并报错，
   * 不假装保存成功；清空后保存 = 恢复预置源（主进程会删掉 `update.mirrorUrl`）。
   */
  const save = (): void => {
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
        /* 主进程会去掉首尾空白与末尾斜杠、可能补上 https://：按它存下的值回填输入框；读不到就保留输入原样。 */
        return window.deva.update
          .getMirror()
          .then((v) => {
            if (typeof v === 'string') setMirror(v)
          })
          .catch(() => {})
          .then(() => {
            // #277 前缀改了，候选源与首选源跟着变，重新取一次测速结果
            onSaved()
          })
      })
      .catch(() => setMirrorError(t('settings.update.mirrorSaveFail')))
      .finally(() => setSavingMirror(false))
  }

  return {
    value: mirror,
    saving: savingMirror,
    error: mirrorError,
    setMirror,
    touched: mirrorTouched,
    onInput,
    save
  }
}

export function UpdatePrefsPane(): React.JSX.Element {
  const { t } = useI18n()
  /* 「接收预览版更新」的显示值：跟主进程推送 / 快照里的 `acceptPreview` 一致。
     切换时只有主进程回 `true` 才翻过来；回 `false`（写设置失败）保持原值。 */
  const [acceptPreview, setAcceptPreview] = useState(false)
  const [savingPreview, setSavingPreview] = useState(false)
  /* 公共 GitHub 代理开关（#277）：默认关；挂载时取 getPresetProxies()，切换时只有主进程回 true 才翻。 */
  const [presetProxies, setPresetProxies] = useState(false)
  const [savingProxies, setSavingProxies] = useState(false)
  /* 首选源与测速（#277）：null = 还没取到；取到但没有 chosen 行、或首选那条没测过速（measuredAt 为 null）→ 界面写「未测速」。 */
  const [sources, setSources] = useState<UpdateSourceResult[] | null>(null)

  /** #277 取一次候选源测速结果（挂载时、保存前缀后、切完公共代理开关后、切完预览通道后）。读不到就保持原值，不打断设置页。 */
  const loadSources = (): void => {
    void window.deva.update
      .getSources()
      .then((r) => setSources(r.sources))
      .catch(() => {
        /* 读不到测速结果就保持现状（显示「未测速」） */
      })
  }

  /* 更新源前缀那一组（草稿 / 保存中 / 失败提示 / 保存成功回流）都在 useMirrorPrefix 里。 */
  const mirror = useMirrorPrefix(loadSources)

  useUpdatePrefsMount({
    setAcceptPreview,
    setMirror: mirror.setMirror,
    setPresetProxies,
    mirrorTouched: mirror.touched,
    loadSources
  })

  const toggleAcceptPreview = (next: boolean): void => {
    if (savingPreview) return
    setSavingPreview(true)
    void window.deva.update
      .setAcceptPreview(next)
      .then((ok) => {
        if (!ok) return
        setAcceptPreview(next)
        // #277 通道（正式 / 预览）决定候选源与 feed 频道，切换后测速报告跟着变，重新取一次
        loadSources()
      })
      .catch(() => {
        /* IPC 失败同样保持原值——设置没存进去就不能显示成已开 */
      })
      .finally(() => setSavingPreview(false))
  }

  /** #277 切公共 GitHub 代理开关：照 acceptPreview 的写法——主进程回 `true` 才翻，回 `false` 保持原值。 */
  const togglePresetProxies = (next: boolean): void => {
    if (savingProxies) return
    setSavingProxies(true)
    void window.deva.update
      .setPresetProxies(next)
      .then((ok) => {
        if (!ok) return
        setPresetProxies(next)
        // 开关改了候选集，测速结果与首选源可能变，重新取一次
        loadSources()
      })
      .catch(() => {
        /* 写失败保持原值 */
      })
      .finally(() => setSavingProxies(false))
  }

  /*
   * 首选源（#277）：`getSources()` 里带 `chosen` 且**已测速**（`measuredAt` 非 null）的那条才显示 host 与速度。
   * 主进程的口径：`measuredAt` 只在该行有 TTL 内测速值时才是时间戳（测速过期、或只有下载成功占位条目时为 null）；
   * `chosen` 只在有有效测速行或有效上次成功源时才标——所以可能**一条 `chosen` 都没有**（缓存全过期）。
   * 「没有 chosen 行」与「chosen 行 measuredAt 为 null」两种都写「未测速」，不当成首选显示。
   */
  const chosen = sources?.find((s) => s.chosen) ?? null
  const measured = chosen && chosen.measuredAt !== null ? chosen : null
  const chosenHost = measured ? hostOf(measured.prefix) : ''
  const chosenSpeed = measured ? formatSpeed(measured.speedBps) : ''

  return (
    <>
      <h2 className="cf-pane__title">{t('cf.updatePane.title')}</h2>
      <section className="cf-set">
        <SwitchRow
          hint={t('settings.update.acceptPreviewHint')}
          label={t('settings.update.acceptPreview')}
          on={acceptPreview}
          disabled={savingPreview}
          onToggle={() => toggleAcceptPreview(!acceptPreview)}
        />
        <MirrorPrefixRow
          value={mirror.value}
          saving={mirror.saving}
          onInput={mirror.onInput}
          onSave={mirror.save}
        />
        {/* 保存失败的行内提示：同 PhoneRelaySection 的校验失败提示——红字 + 警示图标
            （`.cf-schedprev.is-invalid`，TasksPane 也复用成通用提交失败提示）；橙色 `.cf-setrow__note--warn`
            是风险提示，校验失败不用它。 */}
        {mirror.error && (
          <div className="cf-set__row" role="alert">
            <div className="cf-schedprev is-invalid">
              <TriangleAlert size={13} />
              <span>{mirror.error}</span>
            </div>
          </div>
        )}
        {/* #277 公共 GitHub 代理开关：默认关闭（第三方代理可能被用来篡改更新包），说明在行 title 上。 */}
        <SwitchRow
          hint={t('settings.update.presetProxiesHint')}
          label={t('settings.update.presetProxies')}
          on={presetProxies}
          disabled={savingProxies}
          onToggle={() => togglePresetProxies(!presetProxies)}
        />
        <PreferredSourceRow measured={measured} host={chosenHost} speed={chosenSpeed} />
      </section>
    </>
  )
}
