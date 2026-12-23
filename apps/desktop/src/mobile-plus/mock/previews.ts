import type { PlusPreviewItem } from '../plus-types'
import { isEn } from '../strings'
import { MAIN_SID } from './data'

/**
 * mock 的原型清单（#148）：覆盖 `ready`（手机 / PC 两种 kind）、`building`、`failed`（带错误文案）与超长标题。
 * 只作为 `?mock=1` 的开发数据；真实数据由电脑端 `plus_preview` 清单帧下发，形状一致。
 * 打开定位（sid + tool + index）指向 `MockLink.file` 能给的 gz 原型，走既有 `PreviewFrame` 拉取链路。
 */
const mins = (n: number): number => Date.now() - n * 60_000

export const PREVIEWS: PlusPreviewItem[] = [
  {
    id: 'pv_mobile',
    title: isEn ? 'Mobile prototype preview' : '手机端原型预览',
    status: 'ready',
    updatedAt: mins(6),
    sid: MAIN_SID,
    tool: 'present_files',
    index: 0,
    kind: 'mobile'
  },
  {
    id: 'pv_pc',
    title: isEn ? 'Desktop prototype preview' : 'PC 端原型预览',
    status: 'ready',
    updatedAt: mins(12),
    sid: MAIN_SID,
    tool: 'present_files',
    index: 1,
    kind: 'pc'
  },
  {
    id: 'pv_building',
    title: isEn ? 'Prototype under construction' : '正在构建的原型',
    status: 'building',
    updatedAt: mins(1)
  },
  {
    id: 'pv_failed',
    title: isEn ? 'Prototype that failed to build' : '构建失败的原型',
    status: 'failed',
    updatedAt: mins(20),
    error: isEn
      ? 'Build failed: cannot find entry file E:/deva/apps/desktop/out/mobile-preview/missing-preview-entry-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
      : '构建失败：找不到入口文件 E:/deva/apps/desktop/out/mobile-preview/missing-preview-entry-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
  },
  {
    id: 'pv_extreme',
    title: isEn
      ? 'A very long mobile prototype title used to check wrapping on narrow screens without horizontal overflow'
      : '这是一个标题特别长的手机端原型预览样例用来验证原型入口在窄屏下能不能正常换行而不撑出横向滚动条并确保整行文字完整显示不被裁切',
    status: 'ready',
    updatedAt: mins(30),
    sid: MAIN_SID,
    tool: 'present_files',
    index: 2,
    kind: 'mobile'
  }
]

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

/**
 * 给 `MockLink.file(sid, tool, index)` 用的 mock 原型的完整 HTML（未压缩）。
 * 只按打开定位找到对应 `ready` 项才返回，其他定位返回 undefined（MockLink 会回「没有文件内容」）。
 * 页面里带 `data-mock-preview` 标记，判据可据此确认打开的确实是这份原型。
 */
export function previewHtmlFor(sid: string, tool: string, index: number): string | undefined {
  const item = PREVIEWS.find(
    (p) => p.status === 'ready' && p.sid === sid && p.tool === tool && p.index === index
  )
  if (!item) return undefined
  const title = escapeHtml(item.title)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;font-family:system-ui,-apple-system,"PingFang SC",sans-serif;padding:24px;color:#1f1f24}h1{font-size:20px;line-height:1.4;margin:0 0 8px}p{color:#5c5c66;font-size:14px}</style></head><body data-mock-preview="${escapeHtml(item.id)}"><h1>${title}</h1><p>这是一份 mock 原型内容（${escapeHtml(item.kind ?? 'mobile')}）。</p></body></html>`
}
