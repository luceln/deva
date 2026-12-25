import type { PlusPreviewItem } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import {
  listAllPreviewsSync,
  previewJobViews,
  previewLocatorSync
} from '../../previews'
import { DeltaFeed } from './delta-feed'

/**
 * 手机端原型预览清单（#147 / #138 阶段 4 主进程侧）：把电脑端托管的原型登记 + 正在构建 / 失败的任务
 * 汇总成 `plus_preview` 清单帧下发（adapter.ts 只负责接线）。
 *
 * ## 帧
 *  - 快照与增量同型：`{ t:'plus_preview', k:'list', rev, items }`，`items` 每次全量（空清单发 `[]`），
 *    手机端整份替换；`rev` 由 DeltaFeed 递增，客户端只认更大的。
 *  - hello / refresh 后紧跟在 `plus_caps` 之后发首份快照；预览登记 / 构建状态变化经 onPreviewsChanged → schedule。
 *
 * ## 不做
 * 不在服务端做分页或过滤（清单很小）；构建本身在 previews.ts（ensurePreview / autoHostDeliveredPreview）。
 */

/** 清单去抖：与看板 / 成员同一档。 */
const PREVIEW_DEBOUNCE_MS = 300

const KIND_TITLE = { mobile: '手机原型', pc: 'PC 原型' } as const

export type PreviewBaseline = string

/**
 * 当前清单（只读投影）：已登记（ready）由元数据拼，构建中 / 失败由 job 表拼。
 * 同一 (sid,id) 以 job 为准，但有两种例外（#163）：
 *  - `building` 是正在跑的这一次，永远优先；
 *  - `failed` 只是上一次自动托管的残留，磁盘上已有更晚（或同时）登记的 ready 时以 ready 为准——
 *    否则一次失败会把之后重新登记好的预览永久压成「构建失败」，刷新只重推同一份快照，救不回来。
 */
export function previewItems(): PlusPreviewItem[] {
  const ready = new Map<string, PlusPreviewItem>()
  for (const p of listAllPreviewsSync()) {
    const kind = p.kind
    const loc = previewLocatorSync(p.sessionId, p.source)
    const base = {
      id: p.id,
      title: p.title || KIND_TITLE[kind],
      updatedAt: p.updatedAt,
      kind
    }
    // 契约：ready 必须带齐打开定位（sid + tool + index）；拿不到定位（老会话没有交付记录）不能伪装成可打开。
    ready.set(
      `${p.sessionId}/${p.id}`,
      loc
        ? { ...base, status: 'ready', sid: p.sessionId, tool: loc.tool, index: loc.index }
        : { ...base, status: 'failed', error: '找不到这份原型的交付位置，请在电脑上打开。' }
    )
  }
  for (const j of previewJobViews()) {
    const key = `${j.sessionId}/${j.id}`
    const prev = ready.get(key)
    // #163：failed job 不压住更晚登记的 ready（见函数头注释）；building 仍以 job 为准。
    if (j.status === 'failed' && prev && prev.status === 'ready' && prev.updatedAt >= j.updatedAt) continue
    ready.set(key, {
      id: j.id,
      title: prev?.title ?? KIND_TITLE[j.kind],
      status: j.status,
      updatedAt: j.updatedAt,
      kind: j.kind,
      ...(j.error ? { error: j.error } : {})
    })
  }
  return [...ready.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

export class PreviewFeed extends DeltaFeed<PlusPreviewItem[], PreviewBaseline> {
  protected readonly debounceMs = PREVIEW_DEBOUNCE_MS

  protected readState(): PlusPreviewItem[] {
    return previewItems()
  }

  protected snapshotFramesFor(st: PlusPreviewItem[], rev: number): WebServerFrame[] {
    return [{ t: 'plus_preview', k: 'list', rev, items: st }]
  }

  protected baselineFor(st: PlusPreviewItem[]): PreviewBaseline {
    return JSON.stringify(st)
  }

  protected deltaFrame(base: PreviewBaseline, st: PlusPreviewItem[], nextRev: () => number): WebServerFrame | null {
    if (base === JSON.stringify(st)) return null
    return { t: 'plus_preview', k: 'list', rev: nextRev(), items: st }
  }
}
