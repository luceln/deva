import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Seg } from './primitives/Seg'
import { t } from './strings'
import { PC_VIEWPORT_WIDTH, pcPreviewScale, pcViewportHeight } from './pc-preview-geom'
import './pc-preview.css'

/**
 * PC 原型在手机上的缩放预览（#138 阶段 2 / 阶段 3）：PC 产物按 1280 宽的桌面视口排版，整体缩到容器宽；
 * 宽高比与容器一致（iframe 的虚拟视口高 = 容器高 / scale），所以不会出现横向滚动。
 * poster 可用时多一个「交互 / 截图」切换：截图态显示主进程生成的 poster.png，避免窄屏上交互太挤。
 *
 * 阶段 3 增加 srcdoc 模式（传 `html`）：手机端把电脑下发的 gz 单文件原型解压成 HTML，直接塞进 iframe
 * `srcdoc`，sandbox 只给 `allow-scripts`（空来源，摸不到配对密钥 / localStorage）。srcdoc 模式没有 poster，
 * 也不显示「交互 / 截图」切换。
 */
type Mode = 'interact' | 'shot'

export function PcPreviewFrame({
  src,
  html,
  posterUrl
}: {
  src?: string
  /** srcdoc 模式：完整的单文件 HTML；给了它就不走 `src`，且 sandbox 收紧为 allow-scripts。 */
  html?: string
  posterUrl?: string | null
}): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [mode, setMode] = useState<Mode>('interact')
  /** 截图取不到（404 / 断网）：退回交互态并藏掉切换，别留一张破图。 */
  const [shotBroken, setShotBroken] = useState(false)

  const srcdoc = html !== undefined

  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = (): void => {
      const r = el.getBoundingClientRect()
      setBox((b) => (b.w === r.width && b.h === r.height ? b : { w: r.width, h: r.height }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 换地址后重试截图（新地址的 poster 可能已经有了）。
  useEffect(() => setShotBroken(false), [posterUrl])

  const scale = pcPreviewScale(box.w)
  const hasShot = !srcdoc && !!posterUrl && !shotBroken
  const shot = hasShot && mode === 'shot'
  // srcdoc 原型是自包含单文件（内联脚本 / 样式 + 窄 CSP），空来源下能正常跑；
  // 必须收紧成 allow-scripts（不给 allow-same-origin），否则原型能读到页面来源的配对密钥。
  // 走 lanUrl 的老 PC 原型仍是 Vite 构建（module script / stylesheet 带 crossorigin、CSP default-src 'self'），
  // 只给 allow-scripts 时会被 CORS/CSP 拦掉整页空白，所以保留 allow-same-origin。
  const frameProps = srcdoc
    ? { srcDoc: html, sandbox: 'allow-scripts' }
    : { src, sandbox: 'allow-scripts allow-same-origin' }

  return (
    <div className="pcp" ref={boxRef}>
      {scale > 0 && (
        <>
          {/* 两个态都留在 DOM 里，切回交互时 iframe 不用重新加载、里面的操作状态还在。 */}
          <iframe
            className="pcp__frame"
            title={t('pcPreviewFrame')}
            {...frameProps}
            referrerPolicy="no-referrer"
            style={{
              width: PC_VIEWPORT_WIDTH,
              height: pcViewportHeight(box.h, scale),
              transform: `scale(${scale})`,
              display: shot ? 'none' : 'block'
            }}
          />
          {hasShot && (
            <img
              className="pcp__shot"
              src={posterUrl ?? undefined}
              alt={t('pcPreviewShotAlt')}
              style={{ display: shot ? 'block' : 'none' }}
              onError={() => {
                setShotBroken(true)
                setMode('interact')
              }}
            />
          )}
        </>
      )}
      {hasShot && (
        <div className="pcp__switch">
          <Seg<Mode>
            label={t('pcPreviewMode')}
            value={mode}
            onChange={setMode}
            items={[
              { key: 'interact', label: t('pcPreviewInteract') },
              { key: 'shot', label: t('pcPreviewShot') }
            ]}
          />
        </div>
      )}
    </div>
  )
}
