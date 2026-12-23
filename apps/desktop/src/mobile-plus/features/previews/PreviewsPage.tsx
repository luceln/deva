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
 * - `failed`：行内显示电脑端给的错误文案（缺省用兜底文案），不白屏；
 * - 没有条目：整页空态。
 * 清单每次帧到达整份替换（见 `plus-real.ts` 的 `onPreview`），断线重连由首帧恢复，不堆重复条目。
 */
const STATUS_KEY: Record<PlusPreviewItem['status'], StrKey> = {
  building: 'previewStBuilding',
  ready: 'previewStReady',
  failed: 'previewStFailed'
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
            {items.map((item) => (
              <PreviewRow key={item.id} item={item} onOpen={() => setOpen(item)} />
            ))}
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

function PreviewRow({ item, onOpen }: { item: PlusPreviewItem; onOpen: () => void }): React.JSX.Element {
  const status = <span className={`mx-pvst mx-pvst--${item.status}`}>{t(STATUS_KEY[item.status])}</span>
  const meta = (
    <span className="mx-card__meta">
      {status}
      <span>{t('previewUpdated', { time: fmtListTime(item.updatedAt) })}</span>
    </span>
  )
  const title = <span className="mx-card__title">{item.title}</span>

  let body: React.ReactNode = null
  if (item.status === 'building') {
    body = <span className="mx-pv__hint">{t('previewBuildingHint')}</span>
  } else if (item.status === 'failed') {
    body = <span className="mx-pv__err">{item.error || t('previewFailedFallback')}</span>
  } else if (!canOpen(item)) {
    body = <span className="mx-pv__warn">{t('previewOpenMissing')}</span>
  }

  if (item.status === 'ready' && canOpen(item)) {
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
    </div>
  )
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
    preview: { id: item.id, kind: item.kind ?? 'mobile', lanUrl: null, gzip: true }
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
