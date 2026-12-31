import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { Link } from '../../../mobile/link'
import type { WebDelivered } from '../../../shared/remote-web'
import type { PlusPreviewItem, PlusSource } from '../../plus-types'
import { PreviewFrame } from '../../preview-frame'
import { MobileTopBar } from '../../primitives/MobileTopBar'
import { fmtListTime, t, type StrKey } from '../../strings'

/**
 * 原型入口（#138 阶段 4 手机端消费 / #148）：只消费电脑端 `plus_preview` 清单帧，不自拼路径、不绕 sandbox。
 *
 * - `ready`：点行 → 用原生 `<dialog>` 全屏浮层打开既有 `PreviewFrame`（srcdoc + sandbox="allow-scripts" 拉 gz）；
 * - `building`：行内显示进行中提示，不可点；
 * - `failed`：行内显示电脑端给的错误文案（缺省用兜底文案），并给「重试」按钮（#170，走 `plus_chat_act` 的 `preview-retry`）；
 * - 没有条目：整页空态。
 * 清单每次帧到达整份替换（见 `plus-real.ts` 的 `onPreview`），断线重连由首帧恢复，不堆重复条目。
 */
const STATUS_KEY: Record<PlusPreviewItem['status'], StrKey> = {
  building: 'previewStBuilding',
  ready: 'previewStReady',
  failed: 'previewStFailed'
}

/** 一次「重试」的本地在途状态：`at` = 点击那一帧清单项的 `updatedAt`，清单把它改成 building / ready 后自动失效。 */
interface RetryBusy {
  at: number
}
/** 一次重试失败的行内提示：同样按 `at` 关联，电脑端清单带来新 `updatedAt` 后不再采用（改显示清单自己的 error）。 */
interface RetryErr {
  at: number
  text: string
}

export function PreviewsPage({
  source,
  link,
  nav
}: {
  source?: PlusSource
  link: Link | null
  nav: { back: () => void }
}): React.JSX.Element {
  const items = [...(source?.previews?.items ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
  const [open, setOpen] = useState<PlusPreviewItem | null>(null)
  const [busy, setBusy] = useState<Record<string, RetryBusy>>({})
  const [errs, setErrs] = useState<Record<string, RetryErr>>({})
  /** 在途请求（防同一行连点；按钮在 `busy` 生效前不会被第二次点到，这里再兜一层）。 */
  const inFlight = useRef(new Set<string>())
  const chatAct = source?.chatAct
  const mainSid = source?.mainSid ?? ''

  /* 清单帧到达后，把已经不再「失败在同一版」的本地重试状态清掉（以电脑端清单为准）。 */
  const sig = items.map((x) => `${x.id}:${x.status}:${x.updatedAt}`).join('|')
  useEffect(() => {
    // 只保留「仍停在同一次失败版本」的条目：清单把它改成别的状态 / 更新的失败版本，本地重试态就作废。
    const prune = <T extends { at: number }>(prev: Record<string, T>): Record<string, T> => {
      let next: Record<string, T> | null = null
      for (const id of Object.keys(prev)) {
        const it = items.find((x) => x.id === id)
        if (it && it.status === 'failed' && it.updatedAt === prev[id].at) continue
        next = next ?? { ...prev }
        delete next[id]
      }
      return next ?? prev
    }
    setBusy(prune)
    setErrs(prune)
    // `sig` 已涵盖 items 的 id / status / updatedAt；items 本身每次 render 都是新数组，不作为依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig])

  const retry = (item: PlusPreviewItem): void => {
    if (!chatAct || item.status !== 'failed' || inFlight.current.has(item.id)) return
    inFlight.current.add(item.id)
    const at = item.updatedAt
    setBusy((s) => ({ ...s, [item.id]: { at } }))
    setErrs((s) => {
      if (!(item.id in s)) return s
      const next = { ...s }
      delete next[item.id]
      return next
    })
    const release = (text?: string): void => {
      inFlight.current.delete(item.id)
      setBusy((s) => {
        if (!(item.id in s)) return s
        const next = { ...s }
        delete next[item.id]
        return next
      })
      if (text !== undefined) setErrs((s) => ({ ...s, [item.id]: { at, text } }))
    }
    // `sid` 用清单项自己的会话（ready 时才带），失败项没有时回落到主对话：电脑端 `retryPreview(sid, id)` 要会话存在。
    const sid = item.sid || mainSid
    void chatAct.run(sid, { k: 'preview-retry', id: item.id }).then(
      (r) => {
        if (!r.ok) return release(r.message || t('previewFailedFallback'))
        // 成功回执的 `data` = `{ ok, error?, message? }`；`ok:false` 是电脑端重试失败，`message` 优先。
        const data = r.data && typeof r.data === 'object' ? (r.data as { ok?: unknown; message?: unknown }) : null
        if (data && data.ok === false) {
          const msg = typeof data.message === 'string' ? data.message.trim() : ''
          return release(msg || t('previewFailedFallback'))
        }
        // 成功：保持「重试中」，等 `plus_preview` 清单帧把该 id 变 building / ready（或带新错误变 failed）。
        inFlight.current.delete(item.id)
      },
      () => release(t('previewFailedFallback'))
    )
  }

  return (
    <div className="page mx mx-previews">
      <MobileTopBar title={t('previewEntry')} onBack={nav.back} />
      <div className="mx-scroll">
        {items.length === 0 ? (
          <div className="mx-empty">
            <div>{t('previewEmpty')}</div>
            <div className="mx-row__meta">{t('previewEmptyHint')}</div>
          </div>
        ) : (
          <div className="mx-pvlist">
            {items.map((item) => {
              const b = busy[item.id]
              const e = errs[item.id]
              return (
                <PreviewRow
                  key={item.id}
                  item={item}
                  onOpen={() => setOpen(item)}
                  retrying={item.status === 'failed' && !!b && b.at === item.updatedAt}
                  retryNote={item.status === 'failed' && e && e.at === item.updatedAt ? e.text : undefined}
                  canRetry={!!chatAct}
                  onRetry={() => retry(item)}
                />
              )
            })}
          </div>
        )}
      </div>
      {open && canOpen(open) && <PreviewOverlay item={open} link={link} onClose={() => setOpen(null)} />}
    </div>
  )
}

/** `ready` 且带齐打开定位（sid + tool + index）才可打开；缺定位时只提示、不崩溃。 */
function canOpen(item: PlusPreviewItem): boolean {
  return item.status === 'ready' && !!item.sid && item.tool !== undefined && item.index !== undefined
}

function PreviewRow({
  item,
  onOpen,
  retrying,
  retryNote,
  canRetry,
  onRetry
}: {
  item: PlusPreviewItem
  onOpen: () => void
  /** 点了「重试」、还在等电脑端清单帧把它变成 building / ready：行内按「构建中」显示，按钮不出现（防连点）。 */
  retrying: boolean
  /** 重试回执失败的行内提示（`data.message` 等）；没有就用清单项自带的 error。 */
  retryNote?: string
  /** 有会话动作通道且这一行是失败项时才给「重试」按钮；旧电脑端没有 `chatAct` 时退化成原来的静态行。 */
  canRetry: boolean
  onRetry: () => void
}): React.JSX.Element {
  // 重试在途时本地先当「构建中」（电脑端清单帧到达后自然切到它给的真实状态）。
  const shown: PlusPreviewItem['status'] = ifBuilding(item, retrying)
  const status = <span className={`mx-pvst mx-pvst--${shown}`}>{t(STATUS_KEY[shown])}</span>
  const meta = (
    <span className="mx-card__meta">
      {status}
      <span>{t('previewUpdated', { time: fmtListTime(item.updatedAt) })}</span>
    </span>
  )
  const title = <span className="mx-card__title">{item.title}</span>

  let body: React.ReactNode = null
  if (shown === 'building') {
    body = <span className="mx-pv__hint">{t('previewBuildingHint')}</span>
  } else if (item.status === 'failed') {
    body = <span className="mx-pv__err">{retryNote || item.error || t('previewFailedFallback')}</span>
  } else if (!canOpen(item)) {
    body = <span className="mx-pv__warn">{t('previewOpenMissing')}</span>
  }

  if (shown === 'ready' && canOpen(item)) {
    return (
      <div className="mx-card">
        <button type="button" className="mx-card__main" aria-label={`${t('previewOpen')} ${item.title}`} onClick={onOpen}>
          {title}
          {meta}
        </button>
      </div>
    )
  }
  return (
    <div className="mx-card">
      <div className="mx-card__main mx-pv__main--static">
        {title}
        {meta}
        {body}
      </div>
      {item.status === 'failed' && !retrying && canRetry && (
        <button
          type="button"
          className="btn mx-btn mx-btn--sm mx-pv__retry"
          aria-label={`${t('previewRetry')} ${item.title}`}
          onClick={onRetry}
        >
          {t('previewRetry')}
        </button>
      )}
    </div>
  )
}

/** 行上要显示的状态：重试在途（仅失败项）先按 building 显示，其余照清单项自己的状态。 */
function ifBuilding(item: PlusPreviewItem, retrying: boolean): PlusPreviewItem['status'] {
  return retrying && item.status === 'failed' ? 'building' : item.status
}

/** 全屏浮层：原生 dialog top layer，Esc / 关闭键收起；里面还是那个 `PreviewFrame`，不新造 iframe 容器。 */
function PreviewOverlay({
  item,
  link,
  onClose
}: {
  item: PlusPreviewItem
  link: Link | null
  onClose: () => void
}): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
    return () => {
      if (el?.open) el.close()
    }
  }, [])

  // 先 close() 再回调，浏览器才能把焦点还给触发按钮。
  const closeThen = (): void => {
    const el = ref.current
    if (el?.open) el.close()
    onClose()
  }

  const file: WebDelivered = {
    tool: item.tool!,
    index: item.index!,
    name: item.title,
    // updatedAt 就是缓存键里的版本段（preview-gz.ts 的 previewKey）：重新登记后版本变，预览才会拉新版。
    preview: { id: item.id, kind: item.kind ?? 'mobile', lanUrl: null, gzip: true, updatedAt: item.updatedAt }
  }

  return (
    <dialog
      ref={ref}
      className="mx-pvover"
      aria-label={item.title}
      onCancel={(e) => {
        e.preventDefault()
        closeThen()
      }}
    >
      <div className="mx-top mx-pvover__top">
        <button type="button" className="ib mx-iconbtn" aria-label={t('previewClose')} onClick={closeThen}>
          <X size={24} strokeWidth={1.8} />
        </button>
        <h1 className="mx-top__title">{item.title}</h1>
        <span className="mx-pvover__spacer" />
      </div>
      <div className="mx-pvover__body">
        <PreviewFrame link={link} sid={item.sid!} file={file} />
      </div>
    </dialog>
  )
}
