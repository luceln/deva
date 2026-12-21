import { mkdirSync } from 'fs'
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
