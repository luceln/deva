import { mkdirSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import type { ResearchBrief } from '../../shared/research-brief'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome } from './config'

/**
 * 会话简报的落盘（`data/knowledge/briefs/<sessionId>/<generatedAt>.json`）。
 *
 * 单独一个文件、不放在 `research-brief.ts` 里：后者引着 mcp / knowledge / board 一大片，
 * 而 `quality-guard.ts` 只需要「把用户确认过的 compare.add 写回简报」这一件事。
 * 放在那边会把 `tools.ts → quality-guard → research-brief → mcp → tools` 连成一个环，
 * 工具表初始化时 `tool-search.ts` 的模块级状态还没就绪就炸（#100 判据 check-dup-seed 抓到的）。
 */

/** 简报目录（按会话分目录；会话 id 做文件名安全化）。 */
export function briefDir(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || '_'
  return join(getDevaHome(), 'data', 'knowledge', 'briefs', safe)
}

/**
 * 落一份会话简报文件。**为什么另落**：`tool_result` 会被压缩改写、被 `clearStaleToolResults`
 * 清掉，而 #100 的写前拦截要读通过校验的简报（note §5.1）。
 *
 * 文件名用 `brief.generatedAt`：`knowledge_brief` 的工具上下文里没有 `turnId`（note §4.2：
 * 不调 `askUser` 所以不需要 turnId），时间戳在同一会话里天然唯一且有序。写失败返回 null，
 * 不影响简报本身返回给 AI。
 */
export function saveBrief(sessionId: string, brief: ResearchBrief): string | null {
  if (!sessionId) return null
  try {
    const dir = briefDir(sessionId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${brief.generatedAt}.json`)
    writeFileAtomic(file, JSON.stringify(brief, null, 2))
    return file
  } catch {
    return null
  }
}

/**
 * 读本会话里 **query 相同**的最近一份落盘简报（读不到 / 目录不存在 / 解析失败一律返回 null）。
 *
 * 用途（方案 §6.1）：`knowledge_brief` 的回填那次按 `sessionId + query` 复用上一次生成的简报，
 * 命中就直接合并回填、不重跑 `buildBrief`——省掉每次重试重扫整个项目。query 变了返回 null，
 * 走重新检索。
 *
 * 文件名是 `brief.generatedAt`（毫秒时间戳），按数字降序取最新；逐个解析、取第一个 `query` 匹配的。
 * 只读单会话目录（`briefDir` 已按 sessionId 隔离），不会跨会话串简报。
 */
export function loadLatestBrief(sessionId: string, query: string): ResearchBrief | null {
  if (!sessionId) return null
  const key = typeof query === 'string' ? query.trim() : ''
  if (!key) return null
  let files: string[]
  try {
    files = readdirSync(briefDir(sessionId))
  } catch {
    return null
  }
  const stamped = files
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, at: Number(f.slice(0, -'.json'.length)) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => b.at - a.at)
  for (const { f } of stamped) {
    try {
      const brief = JSON.parse(readFileSync(join(briefDir(sessionId), f), 'utf8')) as ResearchBrief
      if (brief && typeof brief === 'object' && typeof brief.query === 'string' && brief.query.trim() === key) {
        return brief
      }
    } catch {
      /* 坏文件跳过，继续找 */
    }
  }
  return null
}
