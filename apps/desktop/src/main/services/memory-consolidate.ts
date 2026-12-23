import { mkdirSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { streamChat } from '../providers'
import { writeFileAtomic } from './atomic-write'
import type { CompactModelConfig } from './compaction'
import { memoryPath, type MemoryEntry, type MemoryScope } from './memory'

/**
 * 记忆相关的**共用工具**：一次性的模型调用、JSON 输出解析、归纳 / 整理前的备份。
 *
 * 上游这个文件原本只有一个入口：`memory_write` 撞上限时先调模型把旧条目归纳一遍再写
 *（`writeMemoryWithConsolidation`）。那条路径已删除——它同步等模型，最坏 90 秒 ×2，拒写文案又引导模型
 * 「删几条再写」，实测一次写记忆能卡 5~6 分钟。写满现在由 `memory.ts` 自己把最久没被用过 / 更新过的旧条目搬进
 * 遗忘区（`memory-archive.ts`，毫秒级、不调模型），所以归纳这条支路整体下线。
 *
 * 留下的三个函数是「用户显式点一键整理」（`memory:condense`，见 memory-condense.ts）与
 * 旧记忆整理（memory-tidy.ts）要用的，与写入路径无关：**这里没有任何写记忆的入口**。
 */

const TIMEOUT_MS = 90_000
const MAX_TOKENS = 8192
const KEEP_BACKUPS = 5

/** 单次调用对话模型，取完整文字输出（整理 / 合并记忆共用）。 */
export async function askMemoryModel(
  model: CompactModelConfig,
  system: string,
  user: string,
  signal?: AbortSignal
): Promise<string> {
  const ctrl = new AbortController()
  const onAbort = (): void => ctrl.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  let text = ''
  let error = ''
  let broken = false
  try {
    for await (const ev of streamChat(
      { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL },
      {
        model: model.model,
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: MAX_TOKENS,
        signal: ctrl.signal
      }
    )) {
      if (ev.type === 'text_delta') text += ev.text
      else if (ev.type === 'error') error = ev.error.message
      else if (ev.type === 'done' && ev.stopReason !== 'end_turn' && ev.stopReason !== 'stop') broken = true
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (error) throw new Error(error)
  if (ctrl.signal.aborted) throw new Error(signal?.aborted ? '已中止' : '请求超时')
  if (broken) throw new Error('输出不完整')
  return text
}

/** 从模型输出里取出 JSON 对象的 entries 数组；取不到返回 null。 */
export function parseJsonEntries(text: string): unknown[] | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  try {
    const raw = start >= 0 && end > start ? JSON.parse(text.slice(start, end + 1)) : null
    const list = (raw as { entries?: unknown } | null)?.entries
    return Array.isArray(list) ? list : null
  } catch {
    return null
  }
}

/** 整理前的全部条目存一份到记忆文件同目录的 memory-backups/，只留最近几份；返回备份路径。 */
export function backupMemories(scope: MemoryScope, entries: MemoryEntry[]): string {
  const dir = join(dirname(memoryPath(scope)), 'memory-backups')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `memory-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const body = {
    version: 2,
    ...(scope.kind === 'project' ? { root: scope.root } : scope.kind === 'role' ? { personaId: scope.personaId } : {}),
    entries
  }
  writeFileAtomic(file, JSON.stringify(body, null, 2))
  const all = readdirSync(dir)
    .filter((f) => /^memory-\d.+\.json$/.test(f))
    .sort()
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) rmSync(join(dir, f), { force: true })
  return file
}