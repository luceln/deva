/**
 * 原型预览（#138 阶段 1）：主进程把构建产物登记到 `DEVA_HOME/previews/<sid>/<id>/`，由内网 server 以
 * `/preview/<sid>/<id>/` 托管，同 Wi-Fi 的手机浏览器直接打开。主进程实现见 `main/services/previews.ts`。
 */

/** 原型种类：手机原型（mobile-plus 专用 preview 入口，恒开 mock）；PC 原型在阶段 2 接入。 */
export type PreviewKind = 'mobile' | 'pc'

/** previewId 白名单：小写字母 / 数字开头，只含小写字母、数字、下划线、连字符，最长 32。 */
export const PREVIEW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** 一条已登记的预览（`previews:ensure` / `previews:list` 返回，渲染层据此打开或显示入口）。 */
export interface PreviewInfo {
  id: string
  sessionId: string
  kind: PreviewKind
  /** 显示名（可选）。 */
  title?: string
  /**
   * 该预览对应的交付物路径（present_files 交付的绝对路径）。
   * 阶段 1 的识别标记：预览元数据的 `source` 与交付物路径一致，那个交付物就是「原型」。
   */
  source?: string
  createdAt: number
  updatedAt: number
  /** 相对内网 server 根的路径：`/preview/<sid>/<id>/?v=<updatedAt>`（`?v=` 是这一版预览的版本戳，见下）。 */
  path: string
  /** PC 本机打开：`http://127.0.0.1:<port>/preview/<sid>/<id>/?v=<updatedAt>`。 */
  localUrl: string
  /**
   * 同 Wi-Fi 手机打开：`http://<内网 IP>:<port>/preview/<sid>/<id>/?v=<updatedAt>`；没拿到内网 IP 时为 null。
   * `?v=`（预览新鲜度）：交付卡把 url 存进 React state、产物更新后模板串不会自己变；
   * 带上这一版的时间戳，再次打开时 URL 与上次不同，内置浏览器才会重新载入而不是复用旧页面。
   * server 端按查询串前的路径取文件（`server.ts` 的 `readPath`），多带它不影响路由。
   */
  lanUrl: string | null
  /**
   * 是否已生成单文件 gzip 副本（preview.html.gz，手机端取交付文件时直接下发）。
   * 可选：旧登记 / 非单文件产物 / 超过 30MB 时缺省，消费方按 false 处理。
   */
  gzip?: boolean
  /**
   * 没生成 gzip 副本时的原因提示（#147）：`超 30MB` / `含外部资源` / `压缩失败`。
   * 主进程在手机端取该原型交付物时原样回给它当错误说明（不白屏、不误报成网络错误）。
   */
  gzipNote?: string
}

/** `previews:ensure` 的入参：kind 缺省 mobile，id 缺省 = kind（同一会话同一类原型只登记一份，重复登记复用）。 */
export interface PreviewEnsureOptions {
  kind?: PreviewKind
  id?: string
  title?: string
  /** 交付物路径：登记时带上，交付卡据此把该交付物识别为原型。 */
  source?: string
}

export type PreviewError = 'invalid' | 'not-built' | 'write-failed'

export type PreviewEnsureResult =
  | { ok: true; preview: PreviewInfo; reused: boolean }
  | { ok: false; error: PreviewError; message?: string }

/**
 * 交付物绝对路径 → 原型种类（只认构建输出 `out/{mobile,pc}-preview/index.html`）；不是原型返回 null。
 * 判定单源（#170）：主进程（`main/services/previews.ts` 重导出给 tools / deliverables）与渲染层（交付卡、
 * dev-mock）都 import 这里，不要再各写一份。Windows 反斜杠先归一，大小写不敏感。
 */
export function previewKindOfSource(source: string): PreviewKind | null {
  // 运行时可能拿到非字符串（IPC / 边车里的脏数据），与旧实现一致返回 null。
  if (typeof source !== 'string' || !source) return null
  const p = source.replace(/\\/g, '/').toLowerCase()
  if (p.endsWith('/out/mobile-preview/index.html')) return 'mobile'
  if (p.endsWith('/out/pc-preview/index.html')) return 'pc'
  return null
}
