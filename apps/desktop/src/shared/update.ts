/**
 * 检查更新的状态——主进程（services/updater.ts）持有，经 update:state 推给渲染层（设置 → 关于）。
 * 状态放主进程，是为了下载途中离开关于页再回来，进度还接得上。
 */

/** 所有版本的下载页：检查失败时给用户兜底。与 updater.ts 的 RELEASES 同源（上游是 sqfcyily/deva）。 */
export const RELEASES_URL = 'https://github.com/luceln/deva/releases'

/**
 * 更新镜像地址的规范化（#158）：只认 http(s) 开头的合法 URL，返回去掉首尾空白与末尾斜杠的字符串；
 * 空串 = 未配置（返回 ''）；其它（非字符串、其它协议、不是 URL）一律按未配置处理（返回 null）。
 * 不做别的清洗——用户填什么就存什么，只去掉拼接 `<base>/latest.yml` 时会多出来的末尾斜杠。
 * 主进程（updater.ts 的 readMirrorUrl / setMirrorUrl）与渲染层预览态（dev-mock/bridge.ts）共用这一份；
 * 只用到 URL，主进程 / preload / 渲染层 / 手机端四个运行环境都有。
 */
export function normalizeMirrorUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().replace(/\/+$/, '')
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return s
  } catch {
    return null
  }
}

/**
 * 更新源前缀归一化（#277）：去首尾空白、没写协议的补 `https://`（用户可能只填 `120.46.60.188` 或
 * `wget.la`）、去掉末尾斜杠，再交给 normalizeMirrorUrl 做 http(s) 校验。空串 = 未配置（返回 ''）；
 * 非法（非字符串、其它协议、不是 URL）返回 null。纯函数，主进程（update-sources.ts）与渲染层 mock
 * （dev-mock/bridge.ts）共用这一份。
 */
export function normalizeSourcePrefix(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`
  return normalizeMirrorUrl(withScheme)
}

export interface UpdateRelease {
  /** 不带 v 前缀，如 0.1.7 */
  version: string
  /** 该版本的 Release 页面（更新说明） */
  pageUrl: string
  /**
   * 版本说明正文（Markdown，可选）。#158：只有候选来自用户自填的更新镜像、且镜像上有 `notes/<版本>.md` 时才有；
   * 来自 GitHub（或镜像没提供）时缺省，界面仍按 `pageUrl` 给链接。
   */
  notes?: string
}

/**
 * 有新版时怎么装：
 *  - auto：Windows 上用 exe 安装的——应用内下载，点「重启并安装」覆盖安装；
 *  - portable：Windows 便携版（zip 解压运行的）——在浏览器里下载新版 zip，用户解压替换原文件夹；
 *  - manual：mac（包没正式签名，做不了自动安装）及其他情形——在浏览器里下载对应的安装包，用户自己装。
 */
export type UpdateMode = 'auto' | 'manual' | 'portable'

export type UpdateState =
  | { phase: 'idle'; acceptPreview: boolean }
  | { phase: 'checking'; acceptPreview: boolean }
  | { phase: 'latest'; acceptPreview: boolean }
  /** file：manual 时浏览器里要下载的文件名（没有对应文件、只能打开 Release 页面时为 null），界面据此给安装说明。 */
  | { phase: 'available'; release: UpdateRelease; mode: UpdateMode; file: string | null; acceptPreview: boolean }
  | { phase: 'downloading'; release: UpdateRelease; percent: number; acceptPreview: boolean }
  | { phase: 'downloaded'; release: UpdateRelease; acceptPreview: boolean }
  /** stage=download 时带上 release：界面可以「重试下载」，不用重新检查。 */
  | { phase: 'error'; stage: 'check' | 'download'; message: string; release?: UpdateRelease; acceptPreview: boolean }

/**
 * 各分支去掉 `acceptPreview` 的形状：构造下一状态时只描述 phase 相关字段。
 * `acceptPreview`（#155「接收预览版更新」）由主进程 `updater.ts` 的 `setState()` 一处统一填，调用方不传——
 * 每个 phase 都带它，界面与手机端在任何状态下都能显示 / 切换开关。
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type UpdateStateInput = DistributiveOmit<UpdateState, 'acceptPreview'>

/**
 * 单个更新源候选的测速与选中状态（#277）：`update:get-sources` 返回给设置页做「首选源与测速」只读展示。
 * `speedBps` / `ttfbMs` / `measuredAt` 只给 TTL（6 小时）内的测速值：占位条目（只记了下载成功）、
 * 过期条目一律 null（界面按 `measuredAt !== null` 判「已测速」）。
 */
export interface UpdateSourceResult {
  /** 源前缀（如 https://120.46.60.188 或 https://wget.la） */
  prefix: string
  kind: 'feed' | 'proxy' | 'github'
  /** 最近一次测速（TTL 内），未测 / 已过期为 null */
  speedBps: number | null
  ttfbMs: number | null
  /** 当前排序的首选（新鲜测速里排第一的源，或上次下载成功的源）；冷缓存 / 只剩过期测速时可能没有 chosen 行 */
  chosen: boolean
  /** 测速时间戳（ms），没有 TTL 内的测速时为 null */
  measuredAt: number | null
}

/** `update:get-sources` 的返回：按当前配置给出的候选源列表。 */
export interface UpdateSourcesReport {
  sources: UpdateSourceResult[]
}
