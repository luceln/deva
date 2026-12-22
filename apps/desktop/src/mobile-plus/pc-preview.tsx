import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Seg } from './primitives/Seg'
import { t } from './strings'
import { PC_VIEWPORT_WIDTH, pcPreviewScale, pcViewportHeight } from './pc-preview-geom'
import './pc-preview.css'

/**
 * PC 原型在手机上的缩放预览（#138 阶段 2）：PC 产物按 1280 宽的桌面视口排版，整体缩到容器宽；
 * 宽高比与容器一致（iframe 的虚拟视口高 = 容器高 / scale），所以不会出现横向滚动。
 * poster 可用时多一个「交互 / 截图」切换：截图态显示主进程生成的 poster.png，避免窄屏上交互太挤。
 */
type Mode = 'interact' | 'shot'

export function PcPreviewFrame({ src, posterUrl }: { src: string; posterUrl?: string | null }): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [mode, setMode] = useState<Mode>('interact')
  /** 截图取不到（404 / 断网）：退回交互态并藏掉切换，别留一张破图。 */
  const [shotBroken, setShotBroken] = useState(false)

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
  const hasShot = !!posterUrl && !shotBroken
  const shot = hasShot && mode === 'shot'

  return (
    <div className="pcp" ref={boxRef}>
      {scale > 0 && (
        <>
          {/* 两个态都留在 DOM 里，切回交互时 iframe 不用重新加载、里面的操作状态还在。 */}
          <iframe
            className="pcp__frame"
            title={t('pcPreviewFrame')}
            src={src}
            // 必须带 allow-same-origin：原型产物是 Vite 构建（module script / stylesheet 带 crossorigin，HTML 里还有
            // CSP default-src 'self'），sandbox 只给 allow-scripts 时文档变成空来源，脚本与样式会被 CORS/CSP 拦掉、整页空白。
            sandbox="allow-scripts allow-same-origin"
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
              src={posterUrl}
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
