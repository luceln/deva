import { useEffect, useState } from 'react'
import type { Link } from '../mobile/link'
import type { WebDelivered } from '../shared/remote-web'
import { PcPreviewFrame } from './pc-preview'
import { clearPreviewCache, peekPreviewHtml, previewKey, pullPreviewHtml, type PreviewPullError } from './preview-gz'
import { t, type StrKey } from './strings'
import './preview.css'

/**
 * #138 阶段 3：手机端原型预览外壳（交付文件页里替代原版取字节预览）。
 *
 * 1. 通过 `pullPreviewHtml` 从电脑拉 gz 单文件原型并流式解压（去重 / 缓存 / 超限保护都在 preview-gz.ts）；
 * 2. 拿到 HTML 后按原型类型交给不同的容器：`pc` → `PcPreviewFrame` 按 1280 视口缩放；
 *    `mobile` → 整屏 iframe（手机原型本身就是手机版布局，不需要缩放）；
 * 3. 两种容器都用 `srcdoc` + `sandbox="allow-scripts"`（空来源），原型里碰不到配对密钥与 localStorage。
 */
/**
 * 每态都带 `key`（`previewKey`）：`ready` 表示的是「哪一版」的 HTML。
 * 电脑端重新登记同一个原型 id 后 `updatedAt` 变 → `key` 变 → 旧 `ready` 的 key 对不上，必须重拉（#246 同源）。
 */
type Phase =
  | { kind: 'loading'; key: string }
  | { kind: 'error'; key: string; reason: PreviewPullError; detail?: string }
  | { kind: 'ready'; key: string; html: string }

const ERROR_KEY: Record<PreviewPullError, StrKey> = {
  failed: 'previewPullFailed',
  tooLarge: 'previewTooLarge',
  unpackTooLarge: 'previewUnpackTooLarge',
  unavailable: 'previewUnavailable'
}

/**
 * 拉取看门狗：按「无进展」计时，每来一个分块就重新计时，不按总时长判，慢速下载 19MB 大文件不会被误杀。
 * 取 20s：比 `Link.file` 每块 30s 的超时更早给出失败态 + 重试，同时给 192KB 一块的传输留足余量。
 */
const PULL_STALL_MS = 20_000

export function PreviewFrame({ link, sid, file }: { link: Link | null; sid: string; file: WebDelivered }): React.JSX.Element {
  const key = previewKey(sid, file)
  const tool = file.tool
  const index = file.index
  const [phase, setPhase] = useState<Phase>(() => {
    const hit = peekPreviewHtml(sid, file)
    return hit !== null ? { kind: 'ready', key: key ?? '', html: hit } : { kind: 'loading', key: key ?? '' }
  })
  const [progress, setProgress] = useState(0)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!key) {
      setPhase({ kind: 'error', key: '', reason: 'unavailable' })
      return
    }
    // 已经展示出来的预览不因 conn/link 变化重拉或打回失败（尤其大于 LRU 上限、没进缓存的 HTML）；
    // 但只对「同一个 key」成立：版本变了（key 变）必须重拉，不能继续显示旧版 HTML。
    if (phase.kind === 'ready' && phase.key === key) return
    const hit = peekPreviewHtml(sid, file)
    if (hit !== null) {
      setPhase({ kind: 'ready', key, html: hit })
      return
    }
    // 连接没就绪（断连 / 重连中）：不再停在加载态，直接落成可重试的失败态；link 恢复后 effect 会因 link 变化自动重拉。
    if (!link) {
      setPhase({ kind: 'error', key, reason: 'failed' })
      return
    }
    let alive = true
    let stall: number | null = null
    let stalled = false
    const armWatchdog = (): void => {
      if (stall !== null) window.clearTimeout(stall)
      stall = window.setTimeout(() => {
        if (!alive) return
        stalled = true
        setPhase({ kind: 'error', key, reason: 'failed' })
      }, PULL_STALL_MS)
    }
    setPhase({ kind: 'loading', key })
    setProgress(0)
    armWatchdog()
    void pullPreviewHtml(link, sid, file, (p) => {
      if (!alive || stalled) return
      armWatchdog()
      setProgress(p)
    }).then((r) => {
      if (!alive || stalled) return
      if (stall !== null) window.clearTimeout(stall)
      if (r.ok) setPhase({ kind: 'ready', key, html: r.html })
      else setPhase({ kind: 'error', key, reason: r.error, detail: r.message })
    })
    return () => {
      alive = false
      if (stall !== null) window.clearTimeout(stall)
    }
    // key / tool / index 覆盖目标原型与版本；file 对象每次渲染可能是新引用，不放进依赖免得重复拉取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tool, index, sid, link, attempt])

  const retry = (): void => {
    clearPreviewCache(sid, file)
    setAttempt((n) => n + 1)
  }

  const kind = file.preview?.kind ?? 'mobile'

  return (
    <div className="pv">
      {phase.kind === 'ready' ? (
        kind === 'pc' ? (
          <PcPreviewFrame html={phase.html} />
        ) : (
          <iframe
            className="pv__frame"
            title={t('previewFrameTitle')}
            srcDoc={phase.html}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        )
      ) : phase.kind === 'loading' ? (
        <div className="pv__state">
          <span className="spin spin--lg" />
          <span>{t('previewLoading')}</span>
          {progress > 0 && (
            <span className="bar">
              <i style={{ width: `${Math.round(progress * 100)}%` }} />
            </span>
          )}
        </div>
      ) : (
        <div className="pv__state pv__state--err">
          <span>{t(ERROR_KEY[phase.reason])}</span>
          {phase.detail && <span className="pv__detail">{phase.detail}</span>}
          {phase.reason === 'failed' && (
            <button type="button" className="btn" onClick={retry}>
              {t('previewRetry')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
