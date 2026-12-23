import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname } from 'path'
import { writeFileAtomic } from './atomic-write'

/**
 * 记忆「遗忘区」的文件层（issue #61 补丁的最小移植，只保留「写满搬走」这一条路径）。
 *
 * ## 为什么要单独一个文件
 *
 * `memory.json` 的条目会**随消息注入上下文**，索引有总字数预算（全局 4000 / 项目 3000）。归档内容要是留在
 * 同一个文件里，它照样吃预算，归档就等于没归档。拆出来以后归档区可以无限增长（冷数据不进上下文），
 * 主文件体积恒定。
 *
 * ## 依赖方向
 *
 * 本文件**只依赖 `atomic-write.ts`**，不 import `memory.ts`——反过来 `memory.ts` 要调本文件（写满搬走），
 * 互相 import 会成环。因此归档路径由调用方（`memory.ts` 的 `archivePath`）算好传进来，条目形状用本地
 * 的 `EntryLike` 描述（与 `MemoryEntry` 结构一致，只取归档需要的字段）。
 *
 * ## 没移植的部分（等上游原版）
 *
 * `memory_recall` / `memory_check` / `memory_tidy` / `memory_merge` 四个工具、界面遗忘区列表与「取回」、
 * `memory:archive` / `memory:restore` 两个 IPC 一律没有。这里的 `reason: 'manual'` 只是给未来的
 * 「合并 / 整理」留位，本期只有 `budget` / `entries` 两种来源。
 */

/** 主记忆条目里与归档有关的部分（与 `memory.ts` 的 `MemoryEntry` 同形，只写需要的字段）。 */
export interface EntryLike {
  id: string
  type: string
  title: string
  body: string
  createdAt: number
  updatedAt: number
  /** 最近一次被 `memory_read` 按 id 读到正文的时间（毫秒）；没有 = 从未按 id 读过。原样带进归档。 */
  lastUsedAt?: number
  /** 累计被 `memory_read` 按 id 读到正文的次数；没有 = 0。原样带进归档。 */
  usedCount?: number
}

/** 遗忘区条目：原条目的内容字段 + 归档元信息。 */
export interface ArchiveEntry extends EntryLike {
  /** 归档后的固定 id：`a_` + 8 位十六进制（与 m_ / r_ / p_ 区分，`memory_delete` 不会误定位到它）。 */
  id: string
  /** 归档前的 id（追溯用；原条目已从主记忆移除）。 */
  originalId: string
  /** 原作用域。 */
  fromScope: 'global' | 'role' | 'project'
  /** 归档时刻。 */
  archivedAt: number
  /** 为什么被搬走：超出索引预算 / 超出条数上限 / 由模型主动整理（本期只有前两种）。 */
  reason: 'budget' | 'entries' | 'manual'
}

/** 索引条目的固定 id（一条合法主记忆条目，`type: 'reference'`）：全局 m_ / 角色 r_ / 项目 p_。 */
export const ARCHIVE_INDEX_ID = { global: 'm_archive', role: 'r_archive', project: 'p_archive' } as const

/** 读遗忘区全部条目（文件不存在 / 损坏视为空，绝不抛错）。 */
export function readArchive(file: string): ArchiveEntry[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { entries?: unknown }
    if (!Array.isArray(parsed?.entries)) return []
    return parsed.entries.filter(
      (e): e is ArchiveEntry =>
        !!e &&
        typeof (e as ArchiveEntry).id === 'string' &&
        typeof (e as ArchiveEntry).title === 'string' &&
        typeof (e as ArchiveEntry).body === 'string'
    )
  } catch {
    return []
  }
}

function newArchiveId(taken: Set<string>): string {
  // 不用 randomBytes：这里是纯文件层，id 只需在归档文件内唯一，取「时间 + 计数」即可，且可独立测。
  let n = 0
  let id = ''
  do id = `a_${(Date.now() + n).toString(16).slice(-8)}`
  while (taken.has(id) && ++n < 1000)
  return id
}

/** 把一批主记忆条目搬进遗忘区。原文（类型 / 标题 / 正文）完整保留，不截断、不改写。 */
export function appendArchive(
  file: string,
  victims: EntryLike[],
  fromScope: ArchiveEntry['fromScope'],
  reason: ArchiveEntry['reason'],
  now = Date.now()
): ArchiveEntry[] {
  if (victims.length === 0) return []
  const existing = readArchive(file)
  const taken = new Set(existing.map((e) => e.id))
  const added: ArchiveEntry[] = []
  for (const v of victims) {
    const rec: ArchiveEntry = {
      id: newArchiveId(taken),
      originalId: v.id,
      fromScope,
      type: v.type,
      title: v.title,
      body: v.body,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
      ...(typeof v.lastUsedAt === 'number' ? { lastUsedAt: v.lastUsedAt } : {}),
      ...(typeof v.usedCount === 'number' ? { usedCount: v.usedCount } : {}),
      archivedAt: now,
      reason
    }
    taken.add(rec.id)
    added.push(rec)
  }
  mkdirSync(dirname(file), { recursive: true })
  // 配置类写盘一律走 writeFileAtomic（`atomic-write.ts` 不建目录，上面先 mkdir）。
  writeFileAtomic(file, JSON.stringify({ version: 1, entries: [...existing, ...added] }, null, 2))
  return added
}

/** 遗忘区统计（索引行与判据用）。 */
export function archiveStats(file: string): { count: number; chars: number } {
  const entries = readArchive(file)
  return { count: entries.length, chars: entries.reduce((n, e) => n + e.title.length + e.body.length, 0) }
}

/**
 * 主记忆里那**一行**索引的标题（≤ `MEMORY_TITLE_MAX` 60 字，超出由调用方按标题上限再校验）。
 *
 * 只说「有几条、大概是什么主题」——逐条列举会把腾出来的预算又吃回去。主题取最近归档两条的标题前缀。
 * **不提 `memory_recall`**：本期没移植那个工具（提了就是让模型去调一个不存在的工具）。
 */
export function archiveIndexTitle(file: string): string {
  const entries = readArchive(file)
  if (!entries.length) return ''
  const topics = entries
    .slice(-2)
    .map((e) => e.title.replace(/\s+/g, ' ').trim().slice(0, 12))
    .filter(Boolean)
  const text = `遗忘区 ${entries.length} 条已归档${topics.length ? `：${topics.join(' / ')}` : ''}`
  return text.length <= 56 ? text : `${text.slice(0, 55)}…`
}

/** 淘汰计划：要腾多少（字数 / 条数），以及「一行索引占多少字」的算法（由 `memory.ts` 传入，保证口径一致）。 */
export interface EvictionPlan {
  /** 索引条目自己的 id：永不入选（它就是为了腾空间才存在的）。 */
  indexId: string
  needChars: number
  needSlots: number
  lineLength: (e: EntryLike) => number
}

/**
 * 挑出「最该搬走」的条目，**排名小的先搬**。
 *
 * 淘汰信号取自 `memory_read`：按 id **读到正文**才记一次（`lastUsedAt` / `usedCount`，见 `memory.ts` 的
 * `touchMemoryUse`）。取索引不算——索引每轮自动附带、所有条目都在，区分不出谁真被用过。
 * 已知副作用：`listing.ts` 只给预算内按 `updatedAt` 新近的 `feedback` 附正文（卡面明确不改 listing），
 * 预算外 / 其他类型的条目永远拿不到使用信号；满库时这些条目只能按 `updatedAt` 先后被搬走。
 *
 * 排序键（依次比较，小的先搬）：
 *  ① `activeAt = max(updatedAt, lastUsedAt ?? 0)` 在最近 3 天内的 → 排到最后（刚用过 / 改过的先留）；
 *  ② `activeAt` 早的优先（最久没被用过、也没更新过的先走）；
 *  ③ `usedCount ?? 0` 少的优先——**只在 ① ② 的 `activeAt` 同值时打破平局**，不是主信号（多数条目没有使用记录）；
 *  ④ `updatedAt` 早的优先；
 *  ⑤ `createdAt` 早的优先。
 * 一条很久没改、但常被读取的条目，因 `activeAt` 更新而靠后；真被搬走时也完整留在归档文件里，可查回。
 */
export function pickEvictionVictims<Entry extends EntryLike>(entries: Entry[], plan: EvictionPlan): Entry[] {
  const now = Date.now()
  const FRESH_MS = 3 * 24 * 60 * 60 * 1000
  const activeAt = (e: EntryLike): number => Math.max(e.updatedAt, e.lastUsedAt ?? 0)
  const rank = (e: EntryLike): [number, number, number, number, number] => [
    now - activeAt(e) < FRESH_MS ? 1 : 0,
    activeAt(e),
    e.usedCount ?? 0,
    e.updatedAt,
    e.createdAt
  ]
  const candidates = entries.filter((e) => e.id !== plan.indexId).sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]
    return 0
  })
  const victims: Entry[] = []
  let freed = 0
  for (const e of candidates) {
    if (freed >= plan.needChars && victims.length >= plan.needSlots) break
    victims.push(e)
    freed += plan.lineLength(e)
  }
  return victims
}