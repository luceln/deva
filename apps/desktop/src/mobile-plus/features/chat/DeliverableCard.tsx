import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { FileTile } from '../../../mobile/files'
import type { PlusChatActApi, PlusDelivered } from '../../plus-types'
import { fmtBytes, t } from '../../strings'

/**
 * #121 阶段 3 交付物卡（`WebDelivered` 的 `path?` / `size?` + `plus_chat_act` 的 `reveal`）。
 *
 * 版式沿用原版 `mobile/files.tsx` 的 `.file` 卡片（同一套 `.file__main` / `.file__k` / `.file__chev`，
 * 点开仍进原版文件页）：上面一行是原版那张卡的样子，下面多一块 `.file__meta`：
 * - `path` 有值才画路径行（长路径任意位置折行，可选中复制）；
 * - `size` 有值才画大小（`fmtBytes`，同原版）；
 * - 电脑端声明了 `chat` 能力且给了 `path` 才画「在电脑上显示」：点一下发 `reveal`（`tool` + `index` 定位交付物）。
 *
 * 只在「有阶段 3 字段（`path` / `size`）」且不是原型时接管渲染（`hasDeliverableMeta`）；其余交回原版
 * `FileCard`——旧电脑端下发的交付物一个字段都不多，卡片与以前一模一样。
 */
export function hasDeliverableMeta(file: PlusDelivered): boolean {
  if (file.preview) return false
  return typeof file.path === 'string' || typeof file.size === 'number'
}

export function DeliverableCard({
  sid,
  file,
  onOpen,
  act,
  onNotice,
  className
}: {
  sid: string
  file: PlusDelivered
  onOpen(): void
  act?: PlusChatActApi
  onNotice(text: string, ok?: boolean): void
  className?: string
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const path = typeof file.path === 'string' && file.path ? file.path : undefined
  const size = typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0 ? file.size : undefined
  const canReveal = !!act && !!path
  const reveal = (): void => {
    if (!act || busy) return
    setBusy(true)
    void act.run(sid, { k: 'reveal', tool: file.tool, index: file.index }).then(
      (out) => {
        setBusy(false)
        if (!out.ok) {
          onNotice(out.message || t('fileRevealFailed'), false)
          return
        }
        onNotice(t('fileRevealed'), true)
      },
      () => {
        setBusy(false)
        onNotice(t('fileRevealFailed'), false)
      }
    )
  }
  return (
    <div className={`file file--deliv${className ? ` ${className}` : ''}`}>
      <button type="button" className="file__main" onClick={onOpen}>
        <FileTile name={file.name} />
        <span className="file__k">
          <b>{file.name}</b>
          <span>{t('filePreview')}</span>
        </span>
        <ChevronRight size={17} className="file__chev" />
      </button>
      {(path || size !== undefined) && (
        <div className="file__meta">
          {path && <span className="file__path">{path}</span>}
          {(size !== undefined || canReveal) && (
            <div className="file__row">
              {size !== undefined && <span className="file__size">{fmtBytes(size)}</span>}
              {canReveal && (
                <button type="button" className="file__reveal" disabled={busy} onClick={reveal}>
                  {t('fileReveal')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
