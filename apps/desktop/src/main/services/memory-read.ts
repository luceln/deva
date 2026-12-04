/**
 * 记忆文件的**三态只读**旁路（二开语义，合并上游时保留）。
 *
 * ## 为什么单独一个文件
 *
 * 上游 `memory.ts` 的 `readMemoryFile` 在「读不出来 / 解析失败 / 结构异常」时一律 `return { entries: [] }`，
 * 而写入路径是「读全量 → 改 → 整份覆盖」。一次瞬时占用（Windows 上杀毒扫盘 EBUSY）、一次权限变更、
 * 一次半截 JSON，都会把用户**全部记忆**覆盖成一条甚至零条——不报错，但数据没了。
 *
 * 以上游为合并主线后，`memory.ts` 保持上游原样，不再导出三态读。二开里需要区分三态的调用方
 *（`memory-condense-ipc.ts`、`memory-guard.ts`）改从这里取，**不改上游 `memory.ts` 的主体**。
 *
 * ## 与上游同源，必须同步
 *
 * 解析口径（`parseEntry` 的 v1 / v2 兼容、`tidy` / `tidyTries` 字段）与上游 `memory.ts` 的 `parseEntry`
 * 保持一致。上游若改了条目格式或 v1 迁移逻辑，这里要跟着改，否则老文件会被误判成「ok 但 0 条」。
 * 这里刻意**不 import 上游未导出的 `parseEntry` / `MemoryFile`**，而是自己实现一份等价逻辑。
 */
import { readFileSync } from 'fs'
import {
  MEMORY_TITLE_MAX,
  isMemoryType,
  memoryPath,
  normalizeTitle,
  type MemoryScope
} from './memory'
import type { MemoryEntry } from './memory'

/** 记忆文件在盘上的结构（与上游 `MemoryFile` 同口径）。 */
export interface MemoryFileShape {
  entries: MemoryEntry[]
  /** 旧版转换来的条目还没由模型补上类型与标题（见 memory-tidy.ts）。 */
  tidy?: 'pending'
  /** 整理已失败的次数：到上限即放弃，保留规则转换的结果。 */
  tidyTries?: number
}

/**
 * 读取记忆文件的**三态**结果。
 *
 * 为什么单调的 `entries: []` 不够：它同时表示「确实没有」和「读不出来」两件事，而写入是「读全量 → 改 →
 * 整份覆盖」。把「读不出来」当成「没有」，一次瞬时故障就会抹掉用户全部记忆。
 */
export type MemoryRead =
  /** 文件不存在：这是第一次使用，`entries` 为空且可以安全写入。 */
  | { kind: 'absent'; entries: MemoryEntry[]; file: MemoryFileShape }
  /** 读到了且解析成功。 */
  | { kind: 'ok'; entries: MemoryEntry[]; file: MemoryFileShape }
  /** 存在但读不出来 / 解析不了：**不知道盘上有什么，绝不能据此覆盖写**。 */
  | { kind: 'unreadable'; error: string }

/** 角色 id 是否可直接当文件名（与上游 `memory.ts` 的 `isSafeId` 同源，那边未导出，这里复制一份）。 */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

/** 旧版一句话 → 标题：取第一句（最多 60 字），太长截断加省略号。与上游 `firstSentence` 同源。 */
function firstSentence(content: string): string {
  const text = normalizeTitle(content)
  const m = text.match(/^.+?[。！？；!?;](?=\s|$|[^\d])/)
  const s = (m && m[0].length <= MEMORY_TITLE_MAX ? m[0] : text).replace(/[。；;，,、：:]+$/, '')
  return s.length <= MEMORY_TITLE_MAX ? s : `${s.slice(0, MEMORY_TITLE_MAX - 1)}…`
}

/** 与上游 `parseEntry` 同源：v2 认 `title` / `body`，v1 认 `content`（转成标题取首句、正文保留原文）。 */
function parseEntry(raw: unknown): { entry: MemoryEntry; legacy: boolean } | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Record<string, unknown>
  if (typeof e.id !== 'string') return null
  const createdAt = Number(e.createdAt) || 0
  const updatedAt = Number(e.updatedAt) || createdAt
  if (typeof e.title === 'string') {
    return {
      entry: {
        id: e.id,
        type: isMemoryType(e.type) ? e.type : 'user',
        title: e.title,
        body: typeof e.body === 'string' ? e.body : '',
        createdAt,
        updatedAt
      },
      legacy: false
    }
  }
  // v1：每条一句话 content。
  if (typeof e.content !== 'string') return null
  return {
    entry: { id: e.id, type: 'user', title: firstSentence(e.content), body: e.content, createdAt, updatedAt },
    legacy: true
  }
}

/**
 * 读某作用域的记忆文件，三态返回。**只读，不写盘**——v1 迁移的备份与写回仍由上游 `memory.ts`
 * 在读到时自行处理（上游 `readMemoryFile` 内的 legacy 分支）；本函数只负责把当前盘上状态如实分类。
 */
export function readMemoryFileState(scope: MemoryScope): MemoryRead {
  if (scope.kind === 'role' && !isSafeId(scope.personaId))
    return { kind: 'unreadable', error: '角色 id 不合法（可能找不到这个角色）' }
  const p = memoryPath(scope)
  let raw: string
  try {
    raw = readFileSync(p, 'utf8')
  } catch (e) {
    // ENOENT = 真的还没有（第一次使用）。其它错误是「读不到」，绝不能当成空
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent', entries: [], file: { entries: [] } }
    return { kind: 'unreadable', error: (e as Error)?.message ?? String(e) }
  }
  let parsed: { entries?: unknown; tidy?: unknown; tidyTries?: unknown }
  try {
    parsed = JSON.parse(raw) as { entries?: unknown; tidy?: unknown; tidyTries?: unknown }
  } catch (e) {
    // 解析不了 = 内容坏（半截写入）。写入前必须拦住，否则会拿「只有一条」覆盖掉原本能救回的文件
    return { kind: 'unreadable', error: `记忆文件解析失败：${(e as Error)?.message ?? String(e)}` }
  }
  if (!Array.isArray(parsed?.entries)) return { kind: 'unreadable', error: '记忆文件结构异常（entries 不是数组）' }
  const entries: MemoryEntry[] = []
  for (const r of parsed.entries) {
    const hit = parseEntry(r)
    if (!hit) continue
    entries.push(hit.entry)
  }
  const file: MemoryFileShape = {
    entries,
    ...(parsed.tidy === 'pending' ? { tidy: 'pending' as const } : {}),
    ...(typeof parsed.tidyTries === 'number' ? { tidyTries: parsed.tidyTries } : {})
  }
  return { kind: 'ok', entries, file }
}

/** 读取某作用域的全部记忆，**三态**（供二开写盘 / 整理路径判断读失败）。 */
export function readMemories(scope: MemoryScope): MemoryRead {
  return readMemoryFileState(scope)
}
