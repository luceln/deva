/**
 * 上下文简报生成器 + 分档函数 + 网络调研循环（#106）。
 *
 * ## 生成器干什么
 *
 * 1. 路 1 本地：`searchProjectDocs`（`AGENTS.md` + `notes/`，范围与 `loadProjectDocChain` 一致）+ `searchLocal`（全项目扫描）；
 * 2. 路 2 存量：`searchStock`（结项 stable / `notes/implemented` / 记忆）+ `items.json`（`searchKnowledge`）；
 * 3. 合并成 `reuse`（每条带引用）、汇总三路 `gaps`、标 `pendingReview`（`reviewAt < now`）；
 * 4. `classifyBriefTier()` 分档；档 2 默认自动跑网络循环（受每回合预算 / 24h 缓存 / 全局速率约束，
 *    只认已连接的 anysearch MCP）；只有未进入自动模式的旧调用才返回 `researchSeed`；
 * 5. 模型回填的 `rejected` / `outOfScope` / `terms` 生成器先检查非空，缺了写进 `gaps`。
 *
 * ## 为什么轮次与引用白名单只在内存里
 *
 * 调研轮次是「这次调用怎么走的」，不是会话数据（note §4.3：**不持久化**）。引用白名单也只活在
 * 这一次循环里：只 `search` 没 `extract` 读正文的 URL 不进 `citations`（搜索摘要不是证据），
 * 每条引用带 `fetchedAt`。
 *
 * ## 模型档位信号已删
 *
 * `classifyBriefTier()` 只看四个机器可判信号（本地命中 / 动协议或主进程 / 新依赖或新算法 / 返工次数），
 * 没有「当前模型档位」（`resolveModelRef` 不返回档位，没有可实现来源）。
 */
import { REWORK_RESEARCH_AT } from '../../shared/limits'
import {
  type BriefCitation,
  type BriefCompare,
  type BriefReuseItem,
  type BriefTier,
  type ResearchBrief
} from '../../shared/research-brief'
import { isBaselinePath, resolveBaselineDirs, resolveCoreSegments, touchesCorePath } from './quality-guard'
import { listProjects } from './board-project'
import { dispatchMcpTool, findConnectedTools, type ConnectedMcpTool } from './mcp'
import { LOCAL_TOP_K, searchLocal, searchProjectDocs, type LocalHit } from './knowledge-local'
import { searchKnowledge } from './knowledge'
import { searchStock } from './knowledge-stock'
import {
  lookupNetworkCache,
  precheckNetworkGate,
  storeNetworkCache,
  takeNetworkTask
} from './network-research-gate'

/** 网络调研默认轮数 / 上限（note §4.3：默认 2、上限 3）。 */
export const DEFAULT_RESEARCH_ROUNDS = 2
export const MAX_RESEARCH_ROUNDS = 3
/** 每轮最多 extract 几个 URL / 够几条引用就停。 */
const MAX_EXTRACTS_PER_ROUND = 3
const ENOUGH_CITATIONS = 2
const EXCERPT_CHARS = 160

/** 动协议或主进程（#166）：核心目录段按工作区探测实际目录，不再写死 `shared/main/providers`。
 *  界面目录（同样探测）：`renderer` / `mobile` / `app` / `pages` / `web` 等，见 `quality-guard` 的 `resolveBaselineDirs`。 */

export interface BriefTierInput {
  /** 调用方显式标 trivial（纯问答 / 单行改动）→ 档 0。 */
  trivial?: boolean
  /** 路 1 / 路 2 的命中数。 */
  localHits: number
  /** 路 1 命中路径含核心目录（#166：核心段按工作区探测，缺省回落 shared/main/providers）。 */
  touchesProtocolOrMain: boolean
  /** 新依赖 / 新算法（模型 flags）或 `reuse` 为空。 */
  newDepOrAlgo: boolean
  /** 返工次数（#109 传入）。 */
  repeatCount?: number
}

/**
 * 分档纯函数（0 / 1 / 2）：
 *  - 档 0：`trivial` 为真（不跑检索，直接做）；
 *  - 档 2：本地无命中 / 动协议或主进程 / 新依赖或新算法 / 返工次数 ≥ `REWORK_RESEARCH_AT`（2）；
 *  - 档 1：其余（默认）。
 */
export function classifyBriefTier(input: BriefTierInput): BriefTier {
  if (input.trivial) return 0
  if (
    input.localHits === 0 ||
    input.touchesProtocolOrMain ||
    input.newDepOrAlgo ||
    (input.repeatCount ?? 0) >= REWORK_RESEARCH_AT
  ) {
    return 2
  }
  return 1
}

/** 命中路径里有没有动核心目录（#166：核心段按工作区探测，`root` 缺省用配置 + 历史默认）。 */
export function pathsTouchCore(paths: string[], root?: string | null): boolean {
  const segments = resolveCoreSegments(root ?? null)
  return paths.some((p) => touchesCorePath(p, segments))
}

/** 命中路径里有没有界面目录（#166：界面目录按工作区探测，`root` 缺省用配置 + 历史默认）。 */
export function pathsTouchUi(paths: string[], root?: string | null): boolean {
  const dirs = resolveBaselineDirs(root ?? null)
  return paths.some((p) => isBaselinePath(p, dirs))
}

/* 调研强度（#131 分级回填）的 `briefIntensityOf` 在 `brief-validate.ts`：写门（`quality-guard`）与回填侧
   （`tools`）都要调，放这里会被 `quality-guard → research-brief → mcp → tools` 拉成环。 */

/** 项目根：优先 `ToolContext.workspaceRoot`，回落 `listProjects()` 里第一个绑了目录的项目。 */
export function resolveBriefRoot(workspaceRoot: string | null): string | null {
  if (workspaceRoot) return workspaceRoot
  const hit = listProjects().find((p) => typeof p.root === 'string' && p.root)
  return hit?.root ?? null
}

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > EXCERPT_CHARS ? one.slice(0, EXCERPT_CHARS) + '…' : one
}

function emptyBrief(tier: BriefTier, query: string, now: number): ResearchBrief {
  return {
    tier,
    query,
    generatedAt: now,
    reuse: [],
    rejected: [],
    selfBuild: '',
    outOfScope: [],
    acceptance: [],
    restatement: '',
    externalAcceptance: [],
    clarifications: [],
    gaps: [],
    terms: [],
    citations: [],
    pendingReview: []
  }
}

/** 开关关闭时返回的空壳简报（字段齐全，`gaps` 写明关闭原因；不跑任何检索）。 */
export function blankBrief(query: string, gap: string): ResearchBrief {
  const b = emptyBrief(1, query.trim(), Date.now())
  b.gaps = [gap]
  return b
}

function deriveQueries(query: string): string[] {
  const q = query.trim()
  return q ? [q] : []
}

function foundSummary(reuse: BriefReuseItem[]): string {
  if (!reuse.length) return '本地未查到相关结果'
  const refs = reuse
    .slice(0, 2)
    .map((r) => r.ref ?? '')
    .filter(Boolean)
    .join('、')
  return `本地查到 ${reuse.length} 条相关${refs ? `（${refs}）` : ''}`
}

// ── 网络调研循环（路 3） ──────────────────────────────────────────────────────

export interface NetworkResearchInput {
  query: string
  queries: string[]
  maxRounds?: number
  signal?: AbortSignal
  sessionId?: string
  /** 本轮 id（#144 回合预算的键）。 */
  turnId?: string
  /** 同一 query 最近一次 `reqresearch` 被用户取消。 */
  networkDeclined?: boolean
}

export interface NetworkResearchResult {
  /** 引用白名单结果：只来自 `extract` 读过正文的 URL，带 `fetchedAt`。 */
  citations: BriefCitation[]
  gaps: string[]
  rounds: number
  /** 本次循环里 search / extract 见过的 URL（**不持久化**，只给判据 / 调试看）。 */
  searchedUrls: string[]
  extractedUrls: string[]
  /** 命中 24 小时缓存（未触网、未消耗预算）。 */
  cached?: boolean
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g

function extractUrls(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;:!?]+$/, '')
    if (u && !out.includes(u)) out.push(u)
  }
  return out
}

function firstLine(s: string): string {
  const line = (s ?? '').split('\n').find((l) => l.trim()) ?? ''
  return clip(line)
}

/** 在 anysearch 的已连接工具里挑一个：优先名字精确以 `__<frag>` 结尾的（避开 `batch_search`）。 */
function pickAnysearchTool(tools: ConnectedMcpTool[], frag: string): ConnectedMcpTool | undefined {
  const exact = tools.find((t) => {
    const o = t.origName.toLowerCase()
    const f = t.fqName.toLowerCase()
    return o === frag || o.endsWith('__' + frag) || f.endsWith('__' + frag)
  })
  return exact ?? tools.find((t) => t.origName.toLowerCase().includes(frag))
}

function buildCitation(url: string, content: string): BriefCitation {
  const c: BriefCitation = { url, fetchedAt: Date.now() }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>
    const title = parsed.title ?? parsed.name
    if (typeof title === 'string' && title.trim()) c.title = title.trim().slice(0, 200)
    const date = parsed.publishedDate ?? parsed.published_date ?? parsed.publishDate
    if (typeof date === 'string' && date.trim()) c.publishedDate = date.trim().slice(0, 40)
  } catch {
    /* 不是 JSON（纯文本正文）就不带标题 / 日期，不猜 */
  }
  return c
}

/**
 * 网络调研循环：轮数局部变量（**不持久化**）、默认 2 上限 3。
 *
 *  - 只用**当前已连接**的 anysearch MCP（`findConnectedTools`，不写死工具全名）；没连 → 回一句
 *    「未连接 anysearch MCP」并记 `gaps`，**不自己去连 magpie**；
 *  - 每轮 `search` 后挑新 URL 调 `extract` 读正文，**引用只来自 extract 成功读过的 URL**；
 *  - 停止条件：轮数到顶 / 引用够（`ENOUGH_CITATIONS`）/ 本轮没搜出新 URL。
 */
export async function runNetworkResearch(input: NetworkResearchInput): Promise<NetworkResearchResult> {
  const blocked = (gap: string): NetworkResearchResult => ({
    citations: [],
    gaps: [gap],
    rounds: 0,
    searchedUrls: [],
    extractedUrls: []
  })
  /* 开关 / 用户取消先判：关掉或同一 query 取消过，连缓存也不读。 */
  const pre = precheckNetworkGate({ declined: input.networkDeclined })
  if (!pre.ok) return blocked(pre.gap)
  /* 缓存命中不触网、不消耗回合预算，也不计入每小时速率。 */
  const cached = lookupNetworkCache(input.query)
  if (cached) {
    return { citations: cached, gaps: [], rounds: 0, searchedUrls: [], extractedUrls: [], cached: true }
  }
  const tools = findConnectedTools('anysearch')
  const searchTool = pickAnysearchTool(tools, 'search')
  const extractTool = pickAnysearchTool(tools, 'extract')
  if (!searchTool) return blocked('未连接 anysearch MCP，未做网络调研')
  /* 确认要真的触网才占额度：同回合的并发调用在第一个 await 之前就同步扣减。 */
  const allow = takeNetworkTask({
    query: input.query,
    turnId: input.turnId,
    sessionId: input.sessionId,
    declined: input.networkDeclined
  })
  if (!allow.ok) return blocked(allow.gap)

  const maxRounds = Math.min(
    MAX_RESEARCH_ROUNDS,
    Math.max(1, Math.floor(input.maxRounds ?? DEFAULT_RESEARCH_ROUNDS))
  )
  const searchedUrls: string[] = []
  const extractedUrls: string[] = []
  const citations: BriefCitation[] = []
  const gaps: string[] = []
  const baseQueries = (input.queries.length ? input.queries : [input.query]).map((q) => q.trim()).filter(Boolean)
  const queries = baseQueries.length ? baseQueries : [input.query]
  let rounds = 0

  try {
    for (let round = 0; round < maxRounds; round++) {
      rounds++
      /* 第一轮跑给定查询词；之后轮给每个查询词加「best practice」再搜一次（仍是同一查询词族） */
      const roundQueries = round === 0 ? queries : queries.map((q) => `${q} best practice`)
      const roundUrls: string[] = []
      for (const q of roundQueries) {
        const r = await dispatchMcpTool(searchTool.fqName, { query: q }, input.signal, input.sessionId)
        if (r.isError) {
          gaps.push(`anysearch search 失败：${firstLine(r.content)}`)
          continue
        }
        for (const u of extractUrls(r.content)) {
          if (!searchedUrls.includes(u)) searchedUrls.push(u)
          if (!roundUrls.includes(u)) roundUrls.push(u)
        }
      }
      if (!extractTool) {
        gaps.push('未连接 anysearch 的 extract 工具（只 search 不能作为引用）')
        break
      }
      const toExtract = roundUrls.filter((u) => !extractedUrls.includes(u)).slice(0, MAX_EXTRACTS_PER_ROUND)
      for (const url of toExtract) {
        const r = await dispatchMcpTool(extractTool.fqName, { url }, input.signal, input.sessionId)
        if (r.isError) {
          gaps.push(`extract 失败（${url}）：${firstLine(r.content)}`)
          continue
        }
        extractedUrls.push(url)
        citations.push(buildCitation(url, r.content))
      }
      if (citations.length >= ENOUGH_CITATIONS) break
      if (round > 0 && toExtract.length === 0) break
    }
  } catch (e) {
    gaps.push(`网络调研失败：${firstLine((e as Error)?.message ?? String(e))}，未做网络调研`)
  }
  if (!citations.length) gaps.push('网络调研没有取到可引用的正文（extract 无结果），未做网络调研')
  if (citations.length) storeNetworkCache(input.query, citations)
  return { citations, gaps, rounds, searchedUrls, extractedUrls }
}

// ── 简报生成 ─────────────────────────────────────────────────────────────────

export interface BuildBriefInput {
  query: string
  root: string | null
  personaId?: string
  trivial?: boolean
  /** 模型回填的 flags：新依赖 / 新算法 / 选型；改界面（`needsCompare`）。 */
  flags?: { newDepOrAlgo?: boolean; needsCompare?: boolean }
  /** 返工次数（#109 传入）。 */
  repeatCount?: number
  /** 显式允许档 2 联网（旧的确认卡回填路径 / 库调用）；生产默认走 `networkAuto`。 */
  networkApproved?: boolean
  /**
   * 档 2 自动联网（#144）：真 = 直接跑网络循环；假 = 明确不联网且不出确认卡；
   * 缺省 = 旧库调用，保留 `researchSeed` 分支。
   */
  networkAuto?: boolean
  /** 用户已明确拒绝联网（之前取消过 `reqresearch` 卡）。 */
  networkDeclined?: boolean
  signal?: AbortSignal
  sessionId?: string
  /** 本轮 id（回合预算）。 */
  turnId?: string
}

/** `reqresearch` 种子里由生成器填的四个字段（`query` 另带）。 */
export interface ResearchSeedFields {
  query: string
  found: string
  gaps: string[]
  queries: string[]
  maxRounds: number
}

export interface BuildBriefResult {
  brief: ResearchBrief
  tier: BriefTier
  /** 档 2 且未获联网同意时给出；其余为 null。 */
  researchSeed: ResearchSeedFields | null
  /** 命中的 `items.json` 条目 id（调用方结束时合并写一次 `usage.hits`）。 */
  hitIds: string[]
}

function pushUnique(target: string[], items: string[]): void {
  for (const it of items) if (it && !target.includes(it)) target.push(it)
}

/**
 * 生成一份上下文简报（不写盘——写盘由调用方做，便于判据直调）。
 *
 * 档 0：不跑任何检索，直接给一份空壳简报（字段齐全）。
 * 档 2：`networkDeclined` 为真写「未做网络调研（用户未同意）」；`networkAuto` / `networkApproved` 为真
 * 直接跑联网循环（开关、预算、缓存、速率由 gate 判定，缺口写进 `gaps`）；`networkAuto === false` 写
 * 「未做网络调研（已关闭联网）」；两者都缺省（旧库调用）才返回 `researchSeed`。
 */
export async function buildBrief(input: BuildBriefInput): Promise<BuildBriefResult> {
  const now = Date.now()
  const query = (input.query ?? '').trim()
  if (input.trivial) {
    return { brief: emptyBrief(0, query, now), tier: 0, researchSeed: null, hitIds: [] }
  }
  const gaps: string[] = []
  if (!query) gaps.push('查询词为空')
  const root = input.root

  /* 路 1：本地（AGENTS.md + notes/ 定点，范围与 loadProjectDocChain 一致；再全项目扫） */
  const docs: { hits: LocalHit[]; gaps: string[] } = query
    ? await searchProjectDocs(root, query, LOCAL_TOP_K)
    : { hits: [], gaps: [] }
  const local = query
    ? await searchLocal(root, query, { topK: LOCAL_TOP_K })
    : { hits: [], scanned: 0, truncated: false, gaps: [] }
  pushUnique(gaps, docs.gaps)
  pushUnique(gaps, local.gaps)

  /* 路 2：存量（结项 stable / notes/implemented / 记忆）+ items.json */
  const stock = query
    ? searchStock(query, { root, personaId: input.personaId, topK: LOCAL_TOP_K })
    : { hits: [], gaps: [] }
  pushUnique(gaps, stock.gaps)
  const itemSearch = searchKnowledge(query, LOCAL_TOP_K, now)
  if (itemSearch.unreadable) {
    gaps.push(`知识库文件读不出来（${itemSearch.unreadable}），未检索 items.json`)
  }

  /* 合并 reuse（按指针去重，保持 路1 → 路2 → items 的顺序） */
  const reuse: BriefReuseItem[] = []
  const seenRefs = new Set<string>()
  const pushReuse = (item: BriefReuseItem): void => {
    if (item.ref && seenRefs.has(item.ref)) return
    if (item.ref) seenRefs.add(item.ref)
    reuse.push(item)
  }
  for (const h of docs.hits) pushReuse({ text: h.excerpt, ref: `${h.path}:${h.line}`, kind: 'repo' })
  for (const h of local.hits) pushReuse({ text: h.excerpt, ref: `${h.path}:${h.line}`, kind: 'repo' })
  for (const h of stock.hits) pushReuse({ text: h.excerpt, ref: h.pointer, kind: 'repo' })
  for (const h of itemSearch.hits) {
    const ref = (h.item.source.pointer ?? '').trim() || `knowledge:${h.item.id}`
    pushReuse({ text: `${h.item.title}：${clip(h.item.body)}`, ref, kind: 'repo' })
  }
  const reuseEmpty = reuse.length === 0
  if (reuseEmpty) gaps.push('本地检索无命中（路 1 / 路 2 都没有）')

  const route1Paths = [...docs.hits, ...local.hits].map((h) => h.path)
  const uiBaselineDirs = resolveBaselineDirs(root)
  const touchesCore = pathsTouchCore(route1Paths, root)
  const touchesUi = pathsTouchUi(route1Paths, root)
  const tier = classifyBriefTier({
    trivial: false,
    localHits: reuse.length,
    touchesProtocolOrMain: touchesCore,
    newDepOrAlgo: input.flags?.newDepOrAlgo === true || reuseEmpty,
    repeatCount: input.repeatCount
  })

  /* 生成器检查模型回填字段：缺了写进 gaps（note §5：rejected / outOfScope / terms 非空） */
  gaps.push('rejected 为空（需补：考虑过什么、为什么不选）')
  gaps.push('outOfScope 为空（需补：不做什么）')
  gaps.push('terms 为空（需补：关键概念的业界叫法与出处）')
  gaps.push('restatement 为空（需补：用术语重写后的需求）')
  gaps.push('externalAcceptance 为空（需补：外部可验证的验收，如测试 / 命令 / 观察）')

  /* compare：改界面（命中 renderer/ / mobile/ 或模型标 needsCompare）时给出基线（带引用） */
  let compare: BriefCompare | undefined
  if (input.flags?.needsCompare === true || touchesUi) {
    const allHits = [...docs.hits, ...local.hits]
    const uiHits = allHits.filter((h) => isBaselinePath(h.path, uiBaselineDirs))
    const baseline = (uiHits.length ? uiHits : allHits).map((h) => ({
      text: h.excerpt,
      ref: `${h.path}:${h.line}`,
      kind: 'repo' as const
    }))
    compare = {
      baseline,
      current: [],
      add: [],
      ...(baseline.length === 0 ? { noBaseline: true } : {})
    }
    if (baseline.length === 0) {
      gaps.push(
        '本地无基线（compare.baseline 为空）：已标 noBaseline，校验按 light 放行；若其实有可复用基线，请回填 baseline 的 path:line 引用'
      )
    }
  }

  /* 路 3：档 2（#144 默认自动联网；保留的确认卡 / 旧库调用才出 researchSeed） */
  let citations: BriefCitation[] = []
  let researchSeed: ResearchSeedFields | null = null
  if (tier === 2) {
    if (input.networkDeclined) {
      gaps.push('未做网络调研（用户未同意）')
    } else if (input.networkApproved === true || input.networkAuto === true) {
      const net = await runNetworkResearch({
        query,
        queries: deriveQueries(query),
        maxRounds: DEFAULT_RESEARCH_ROUNDS,
        signal: input.signal,
        sessionId: input.sessionId,
        turnId: input.turnId,
        networkDeclined: input.networkDeclined
      })
      citations = net.citations
      pushUnique(gaps, net.gaps)
    } else if (input.networkAuto === false) {
      gaps.push('未做网络调研（已关闭联网）')
    } else {
      researchSeed = {
        query,
        found: foundSummary(reuse),
        gaps: [...gaps],
        queries: deriveQueries(query),
        maxRounds: DEFAULT_RESEARCH_ROUNDS
      }
      gaps.push('未做网络调研（待用户同意联网）')
    }
  }

  const brief: ResearchBrief = {
    tier,
    query,
    generatedAt: now,
    reuse,
    rejected: [],
    ...(compare ? { compare } : {}),
    selfBuild: '',
    outOfScope: [],
    acceptance: [],
    restatement: '',
    externalAcceptance: [],
    clarifications: [],
    gaps,
    terms: [],
    citations,
    pendingReview: itemSearch.pendingReview
  }
  return { brief, tier, researchSeed, hitIds: itemSearch.hits.map((h) => h.item.id) }
}

// ── 简报落盘已挪到 `brief-store.ts`（避免 quality-guard → research-brief → mcp → tools 成环） ──
export { briefDir, saveBrief, loadLatestBrief } from './brief-store'

