/**
 * #222 调研页签的数据层：卡片上的调研指针、读取通道与取数 hook。
 *
 * ## 指针与数据从哪来
 *
 * - 卡上新增 `research` 指针数组（`{kind:'brief', sessionId, ts}` / `{kind:'doc', path}`），
 *   **只存指针、不存正文**——简报正文与文档内容都现读现渲染，不进 `board.json`。
 * - 除显式指针外，**按 `card.sessionId` 自动列出本会话的简报**（`briefs(sessionId)` 返回本会话
 *   全部简报的摘要），不必每张卡手写一条 brief 指针。
 * - 读取通道是 #180 的 `knowledge:briefs(sessionId)` / `knowledge:brief(sessionId, ts)`；
 *   文档元信息（文件名 / 更新时间 / 正文 / 是否存在）原型阶段由 mock 假桥的
 *   `knowledge.doc(path)` 提供。真实 `preload` 还没有 `knowledge` 命名空间（#180 落地后才接），
 *   所以这里**结构化探测**通道是否存在：没有就按「没有调研」渲染，不新造真 IPC、不改 preload 类型。
 *
 * 指针字段不在 `shared/board-protocol.ts` 里（协议字段由主进程侧另派，原型阶段不动协议），
 * 因此从卡上读 `research` 走 `researchPointersOf()` 的结构化读取，而不是扩 `BoardCard` 类型。
 */
import { useEffect, useMemo, useState } from 'react'
import type { BriefCitation, BriefTier, ResearchBrief } from '../../../shared/research-brief'
import type { BoardCardFull } from './board-api'

/** 卡上的调研指针。`brief` 指向某会话的一份简报（`ts` 是简报的时间标识），`doc` 指向一份调研文档。 */
export type ResearchPointer =
  | { kind: 'brief'; sessionId: string; ts: string }
  | { kind: 'doc'; path: string }

/** 一份简报的列表项（来自 `briefs(sessionId)`）。`missing` = 指针指向的简报文件已不在。 */
export interface ResearchBriefItem {
  sessionId: string
  ts: string
  query: string
  tier: BriefTier | null
  generatedAt: number | null
  missing: boolean
}

/** 一份文档链接。`exists` 为假时界面只显示文件名与「文件已不在了」。 */
export interface ResearchDocItem {
  path: string
  name: string
  updatedAt: number
  exists: boolean
  content: string
}

export interface ResearchState {
  loading: boolean
  briefs: ResearchBriefItem[]
  docs: ResearchDocItem[]
  /** 页签上的「调研份数」：简报份数 + 文档份数（这个页签里能点开的东西一共几份）。 */
  count: number
}

/** 读取通道的渲染层最小形状（真实形状由 #180 的 `knowledge:*` 定；原型阶段只有 mock 有）。 */
interface KnowledgeChannel {
  briefs: (sessionId: string) => Promise<unknown>
  brief: (sessionId: string, ts: string) => Promise<unknown>
  doc?: (path: string) => Promise<unknown>
}

function knowledgeChannel(): KnowledgeChannel | null {
  const deva = (window as unknown as { deva?: { knowledge?: Partial<KnowledgeChannel> } }).deva
  const k = deva?.knowledge
  if (!k || typeof k.briefs !== 'function' || typeof k.brief !== 'function') return null
  return k as KnowledgeChannel
}

/** 从卡上读调研指针：不是数组 / 字段不全的项直接跳过（旧卡没有这个字段 → 空数组）。 */
export function researchPointersOf(card: unknown): ResearchPointer[] {
  const raw = (card as { research?: unknown } | null | undefined)?.research
  if (!Array.isArray(raw)) return []
  const out: ResearchPointer[] = []
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue
    const r = p as Record<string, unknown>
    if (r.kind === 'brief' && typeof r.sessionId === 'string' && r.sessionId && typeof r.ts === 'string' && r.ts) {
      out.push({ kind: 'brief', sessionId: r.sessionId, ts: r.ts })
    } else if (r.kind === 'doc' && typeof r.path === 'string' && r.path) {
      out.push({ kind: 'doc', path: r.path })
    }
  }
  return out
}

/** 简报项的唯一键（页签内展开态、正文缓存都按它记）。 */
export function briefKey(b: { sessionId: string; ts: string }): string {
  return `${b.sessionId}|${b.ts}`
}

function normalizeTier(v: unknown): BriefTier | null {
  return v === 0 || v === 1 || v === 2 ? v : null
}

function normalizeSummaries(raw: unknown): ResearchBriefItem[] {
  if (!Array.isArray(raw)) return []
  const out: ResearchBriefItem[] = []
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const r = x as Record<string, unknown>
    if (typeof r.sessionId !== 'string' || typeof r.ts !== 'string') continue
    out.push({
      sessionId: r.sessionId,
      ts: r.ts,
      query: typeof r.query === 'string' ? r.query : '',
      tier: normalizeTier(r.tier),
      generatedAt: typeof r.generatedAt === 'number' ? r.generatedAt : null,
      missing: false
    })
  }
  return out
}

function normalizeDoc(raw: unknown): ResearchDocItem | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.path !== 'string' || !r.path) return null
  const exists = r.exists !== false
  return {
    path: r.path,
    name: typeof r.name === 'string' && r.name ? r.name : docBaseName(r.path),
    updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
    exists,
    content: typeof r.content === 'string' ? r.content : ''
  }
}

/** 路径 → 文件名（同时认 `/` 与 `\`，Windows 路径在预览里也要能取出末段）。 */
export function docBaseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** 路径 → 所在目录（「在文件夹中显示」用）。没有目录段时返回原串。 */
export function docDirName(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return i > 0 ? path.slice(0, i) : path
}

/**
 * 来源深度标注（#180 拍板：`BriefCitation` 加可选 `readDepth`，取值 `'full' | 'snippet'`）。
 *
 * **旧简报没有这个字段 → 返回 null，界面不标、不猜**：不能把「没写」当成「读到正文」。
 * 界面口径同 #180 第 8 条：只在 `snippet` 时标「仅摘要」，`full` 不标（每条都带「正文」没有信息量）。
 */
export type ReadDepth = 'full' | 'snippet'

export function citationDepth(c: BriefCitation): ReadDepth | null {
  const d = (c as BriefCitation & { readDepth?: unknown }).readDepth
  return d === 'full' || d === 'snippet' ? d : null
}

/** 只有 `http(s)://` 的地址才渲染成外链；本地路径、其它协议一律当纯文本（不猜、不拼）。 */
export function isHttpUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false
  try {
    const u = new URL(url)
    return Boolean(u.hostname)
  } catch {
    return false
  }
}

/** 来源域名；不是合法 http(s) 地址时返回空串。 */
export function domainOf(url: string): string {
  if (!isHttpUrl(url)) return ''
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/** 取一份简报正文（展开时按需读；读不到返回 null，界面单条显示「文件已不在了」）。 */
export async function loadBriefBody(sessionId: string, ts: string): Promise<ResearchBrief | null> {
  const ch = knowledgeChannel()
  if (!ch) return null
  try {
    const raw = await ch.brief(sessionId, ts)
    return raw && typeof raw === 'object' ? (raw as ResearchBrief) : null
  } catch {
    return null
  }
}

/**
 * 取这张卡的调研数据：显式 brief 指针 + `card.sessionId` 的本会话简报 + doc 指针。
 * 简报按生成时间倒序（最新的排最前，页签默认展开第一份）。
 */
export function useResearch(card: BoardCardFull): ResearchState {
  const pointers = useMemo(() => researchPointersOf(card), [card])
  const sessionId = (card as { sessionId?: unknown }).sessionId
  const sid = typeof sessionId === 'string' ? sessionId : ''
  const depKey = `${card.id}|${sid}|${JSON.stringify(pointers)}`
  const [state, setState] = useState<ResearchState>({ loading: true, briefs: [], docs: [], count: 0 })

  useEffect(() => {
    let alive = true
    const ch = knowledgeChannel()
    if (!ch) {
      setState({ loading: false, briefs: [], docs: [], count: 0 })
      return
    }
    async function run(): Promise<void> {
      const cache = new Map<string, ResearchBriefItem[]>()
      async function listOf(sidOf: string): Promise<ResearchBriefItem[]> {
        const hit = cache.get(sidOf)
        if (hit) return hit
        let arr: ResearchBriefItem[] = []
        try {
          arr = normalizeSummaries(await ch!.briefs(sidOf))
        } catch {
          arr = []
        }
        cache.set(sidOf, arr)
        return arr
      }

      const briefs: ResearchBriefItem[] = []
      const seen = new Set<string>()
      const push = (item: ResearchBriefItem): void => {
        const k = briefKey(item)
        if (seen.has(k)) return
        seen.add(k)
        briefs.push(item)
      }

      for (const p of pointers) {
        if (p.kind !== 'brief') continue
        const hit = (await listOf(p.sessionId)).find((s) => s.ts === p.ts)
        push(hit ?? { sessionId: p.sessionId, ts: p.ts, query: '', tier: null, generatedAt: null, missing: true })
      }
      if (sid) for (const s of await listOf(sid)) push(s)

      briefs.sort((a, b) => {
        const at = a.generatedAt ?? 0
        const bt = b.generatedAt ?? 0
        if (at !== bt) return bt - at
        return a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0
      })

      const docs: ResearchDocItem[] = []
      for (const p of pointers) {
        if (p.kind !== 'doc') continue
        let info: ResearchDocItem | null = null
        if (typeof ch!.doc === 'function') {
          try {
            info = normalizeDoc(await ch!.doc(p.path))
          } catch {
            info = null
          }
        }
        docs.push(info ?? { path: p.path, name: docBaseName(p.path), updatedAt: 0, exists: false, content: '' })
      }

      if (alive) setState({ loading: false, briefs, docs, count: briefs.length + docs.length })
    }
    void run()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depKey 已把指针与 card.sessionId 序列化进依赖
  }, [depKey])

  return state
}
