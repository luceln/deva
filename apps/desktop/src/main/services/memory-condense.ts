/**
 * 「一键整理记忆」的纯压缩实现（二开语义，合并上游时保留）。
 *
 * ## 为什么单独一个文件
 *
 * 上游 `memory-consolidate.ts` 只有「撞上限时自动归纳」入口（`writeMemoryWithConsolidation`），
 * 没有用户主动「把已经超限的记忆先压下去」的纯压缩入口。撞上限的自动归纳是「写新条目时顺便整理」，
 * 帮不了「已经超限、只想先压下去」这个场景（导入报告里那个按钮就是它）。这部分是二开独有，随合并取
 * 上游版 `memory-consolidate.ts` 一起消失了，因此在这里按 fork 原实现重建，挂在上游版之上，不改上游主体。
 *
 * ## 与自动归纳的区别
 *
 * - **不引入任何新内容**：prompt 里没有「即将写入的新记忆」，规则里也没有「和新记忆重复的删掉」。
 *   拿带 incoming 的那份做纯压缩，模型会以为要给某条新内容腾位置而多删。
 * - **返回 `freed` / `changed` / `freedSpace`**：`changed` 区分「压了」和「模型原样返回」，
 *   `freedSpace` 让界面在该说话的时候说话。
 *
 * ## 安全语义
 *
 * 写回前必须过 `guardSnapshot`（`memory-guard.ts`）：等待模型那几十秒里用户可能改 / 删 / 新增记忆，
 * 与首次快照不一致就整轮拒绝，绝不拿归纳结果覆盖用户刚做的修改。读不出来（`unreadable`）时也拒绝写盘。
 */
import { mkdirSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { writeFileAtomic } from './atomic-write'
import type { CompactModelConfig } from './compaction'
import {
  MEMORY_BODY_MAX,
  MEMORY_TITLE_MAX,
  isMemoryType,
  memoryLimits,
  memoryPath,
  memoryTypeLabel,
  memoryUsage,
  newMemoryId,
  normalizeBody,
  normalizeTitle,
  replaceMemories,
  scopeLabel,
  type MemoryEntry,
  type MemoryScope
} from './memory'
import { askMemoryModel, parseJsonEntries } from './memory-consolidate'
import { contentOf, driftDetail, guardSnapshot, type SkippedEntry } from './memory-guard'
import { readMemories } from './memory-read'

/** 归纳结果里被主动跳过的条目：等待模型返回期间，用户（或别的会话）动了这条记忆。 */
export type { SkippedEntry } from './memory-guard'

/** 归纳后的目标用量：上限的七成，留出余量，免得之后每写一条都要再归纳一次。 */
const TARGET_RATIO = 0.7
/** 验收线：整理后条数与字数都须低于上限的九成，否则视为没整理到位。 */
const ACCEPT_RATIO = 0.9
const ATTEMPTS = 2
const KEEP_BACKUPS = 5

export interface CondenseStats {
  before: { count: number; used: number }
  after: { count: number; used: number }
  /** 字数减少了多少（负数表示反而变多，通常说明模型没按要求压）。 */
  freed: number
  /**
   * 真的被改动 / 删除的旧条目数。
   *
   * 用来区分「压了」和「模型原样返回」：`freed > 0` 但 `changed === 0` 说明只是文字被微调，
   * 条数没减；`changed === 0 && freed <= 0` 就是**什么都没做**，界面应该如实说「没腾出空间」。
   */
  changed: number
  /** 是否真的腾出了空间（`freed > 0`）。 */
  freedSpace: boolean
  backup: string
  /** 整轮未提交时被改动 / 删除的条目。 */
  skipped: SkippedEntry[]
}

/** 纯压缩可能失败的原因（界面按这个分流文案）。 */
export type CondenseFailCode =
  /** 该作用域一条记忆都没有，没有可压的。 */
  | 'empty'
  /** 模型不可用：provider / model 不存在、被停用，或密钥读不出来。`detail` 说明是哪一种。 */
  | 'model-unavailable'
  /** 模型跑失败（网络 / 超时 / 返回不可解析 / 写盘失败）。 */
  | 'failed'
  /** 调用方主动中止。 */
  | 'aborted'
  /** 等待模型期间记忆被改 / 删 / 新增：整轮拒绝，未写盘。 */
  | 'concurrent-change'
  /** 归纳后的集合仍超限（条数 / 预算 / 单条长度）：不提交。 */
  | 'over-limit'
  /**
   * 记忆文件**读不出来**（损坏 / 被占用 / 无权限）。
   *
   * 与 `empty` 必须分开：`empty` 是「确实没有条目」，读失败时用户要做的事完全不同
   * （去检查 / 修复那个文件，而不是「没什么可整理」）。
   */
  | 'readFailed'

export type CondenseResult =
  | ({ ok: true } & CondenseStats)
  | {
      ok: false
      code: CondenseFailCode
      reason: string
      /** 只有 `concurrent-change` 带：被改动 / 删除 / 新增的条目 id。 */
      changed?: string[]
    }

/** 同一份记忆文件同时只跑一次整理（键=记忆文件路径）。 */
const inflight = new Map<string, Promise<CondenseResult>>()

/**
 * 纯压缩入口：读当前记忆 → 交给模型精简 → 过并发守卫与超限校验 → 备份后写回。
 *
 * 与自动归纳共用 `askMemoryModel` / `parseJsonEntries` / 备份 / 并发守卫，但**不引入新内容**。
 */
export async function condenseMemories(
  scope: MemoryScope,
  model: CompactModelConfig,
  signal?: AbortSignal
): Promise<CondenseResult> {
  const read = readMemories(scope)
  if (read.kind === 'unreadable')
    return { ok: false, code: 'readFailed', reason: `${scopeLabel(scope)}文件读不出来（${read.error}），请先检查该文件` }
  const before = read.entries
  if (before.length === 0) return { ok: false, code: 'empty', reason: '没有可整理的条目' }
  return condense(scope, before, model, signal)
}

/** 与 `consolidate` 同一套「同文件同时只跑一次」的保护。 */
function condense(
  scope: MemoryScope,
  before: MemoryEntry[],
  model: CompactModelConfig,
  signal?: AbortSignal
): Promise<CondenseResult> {
  const key = memoryPath(scope)
  const running = inflight.get(key)
  /*
   * 已有整理在跑 → 等它，然后**按它的结果重新读一遍**再判断。
   * 不能直接把它的结果当成本次结果：口径不同（撞上限的归纳可能已把新条目算进 after）。
   */
  if (running) {
    return running.then(() => {
      const again = readMemories(scope)
      if (again.kind === 'unreadable')
        return {
          ok: false as const,
          code: 'readFailed' as const,
          reason: `${scopeLabel(scope)}文件读不出来（${again.error}），请先检查该文件`
        }
      if (again.entries.length === 0) return { ok: false as const, code: 'empty' as const, reason: '没有可整理的条目' }
      return runCondense(scope, again.entries, model, signal)
    })
  }
  const p = runCondense(scope, before, model, signal).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

async function runCondense(
  scope: MemoryScope,
  before: MemoryEntry[],
  model: CompactModelConfig,
  signal?: AbortSignal
): Promise<CondenseResult> {
  const { system, user } = buildCondensePrompt(scope, before)
  let reason = ''
  const code: CondenseFailCode = 'failed'
  for (let i = 0; i < ATTEMPTS; i++) {
    if (signal?.aborted) return { ok: false, code: 'aborted', reason: '已中止' }
    let text: string
    try {
      text = await askMemoryModel(model, system, user, signal)
    } catch (e) {
      reason = (e as Error)?.message ?? String(e)
      continue
    }
    const parsed = parseEntries(text, scope, before)
    if (!parsed.ok) {
      /*
       * 「归纳后仍接近上限」不是模型跑歪了，而是它给出的集合本身就放不下——重试大概率得到同样结果，
       * 每轮还要多花一次调用。按 `over-limit` 直接返回，与并发冲突分开。
       */
      if (/仍接近上限/.test(parsed.reason)) return { ok: false, code: 'over-limit', reason: parsed.reason }
      reason = parsed.reason
      continue
    }
    /*
     * 写回前的守卫：重新读一次并比对首次快照（见 memory-guard.ts）。
     * 读不出来、或等待期间被改 / 删 / 新增，都整轮拒绝——不覆盖用户的修改，也不复活已删条目。
     */
    const verdict = guardSnapshot(scope, before)
    if (!verdict.ok && verdict.kind === 'unreadable') {
      return { ok: false, code: 'failed', reason: `记忆文件读不出来（${verdict.error}），为避免覆盖原有内容，本次没有写回` }
    }
    if (!verdict.ok) {
      const { text: driftText, ids } = driftDetail(verdict.drift)
      return {
        ok: false,
        code: 'concurrent-change',
        reason: `整理期间记忆被改动或新增（${driftText}），这一轮结果没有提交，请再整理一次`,
        changed: ids
      }
    }
    const backup = backupMemories(scope, verdict.entries)
    replaceMemories(scope, parsed.entries)
    const usedBefore = memoryUsage(before)
    const usedAfter = memoryUsage(parsed.entries)
    return {
      ok: true,
      before: { count: before.length, used: usedBefore },
      after: { count: parsed.entries.length, used: usedAfter },
      freed: usedBefore - usedAfter,
      changed: countChanged(before, parsed.entries, []),
      freedSpace: usedAfter < usedBefore,
      backup,
      skipped: []
    }
  }
  return { ok: false, code, reason: reason || '整理没有产出可用结果' }
}

/** 有多少条旧条目被改动或删除（`skipped` 里的算用户改的，不计入本次整理功劳）。 */
function countChanged(before: MemoryEntry[], after: MemoryEntry[], skipped: SkippedEntry[] = []): number {
  const now = new Map(after.map((e) => [e.id, contentOf(e)]))
  const mine = new Set(skipped.map((s) => s.id))
  let n = 0
  for (const e of before) {
    if (mine.has(e.id)) continue
    if (!now.has(e.id) || now.get(e.id) !== contentOf(e)) n++
  }
  return n
}

/** 纯压缩的提示词：不引入任何新内容。 */
function buildCondensePrompt(scope: MemoryScope, entries: MemoryEntry[]): { system: string; user: string } {
  const lim = memoryLimits(scope)
  const targetChars = Math.floor(lim.budget * TARGET_RATIO)
  const targetCount = Math.floor(lim.maxEntries * TARGET_RATIO)
  const system = [
    `你负责整理用户的长期${scopeLabel(scope)}。它已经写满（条数或总字数超限），需要在不丢失有用信息的前提下精简，腾出后续写入的空间。`,
    '',
    '规则：',
    `1. 同一主题的多条合并成一条。标题一句话，不超过 ${MEMORY_TITLE_MAX} 字；正文不超过 ${MEMORY_BODY_MAX} 字。`,
    '2. 前后矛盾的以更新日期较新的为准，删掉被取代的旧条目。',
    '3. 删除一次性的任务细节、已经结束的进行中事项和明显过时的内容。',
    '4. 用户纠正过的做法（「做法 + 原因」）和明确表达过的偏好优先保留，其中的原因不要删。',
    '5. **不要为了压缩而删掉仍然有用的信息**。这次没有任何新内容要写进来，你的唯一目标是让同样的信息占更少空间。',
    '6. 只能合并、精简、删除，不得编造原文没有的信息。「昨天」「上周」这类相对时间，按该条的更新日期换成具体日期。',
    '7. 保持原条目的语言。',
    `8. 结果索引总长不超过 ${targetChars} 字、不超过 ${targetCount} 条（每条按「- [id] 类型 · 标题」一行计，正文不计）。`,
    '',
    '只输出 JSON，不要任何其他文字：',
    '{"entries":[{"id":"原条目 id 或 null","type":"user|feedback|project|reference","title":"…","body":"…"}]}',
    '保留或由旧条目改写、合并而来的条目，id 填它所来自的旧条目 id（合并时填其中更新日期最早的那条）；无法对应到旧条目的填 null。'
  ].join('\n')
  const day = (t: number): string => (t > 0 ? new Date(t).toISOString().slice(0, 10) : '日期不详')
  const user = [
    `当前${scopeLabel(scope)}（${entries.length} 条，索引 ${memoryUsage(entries)} 字，上限 ${lim.budget} 字 / ${lim.maxEntries} 条）：`,
    ...entries.map(
      (e) =>
        `- [${e.id}]（更新于 ${day(e.updatedAt)}）${memoryTypeLabel(e.type)} · ${e.title}${e.body ? `\n  正文：${e.body.replace(/\n/g, '\n  ')}` : ''}`
    )
  ].join('\n')
  return { system, user }
}

/**
 * 解析并校验模型给出的条目（纯压缩口径：没有 incoming，故不做「为新条目预留」的检查）。
 * 不合格（解析不了、有条目超长、整理后仍接近上限）一律不用。
 */
function parseEntries(
  text: string,
  scope: MemoryScope,
  before: MemoryEntry[]
): { ok: true; entries: MemoryEntry[] } | { ok: false; reason: string } {
  const lim = memoryLimits(scope)
  const list = parseJsonEntries(text)
  if (!list) return { ok: false, reason: '整理结果不是有效的 JSON' }

  const byId = new Map(before.map((e) => [e.id, e]))
  const used = new Set<string>()
  const out: MemoryEntry[] = []
  const now = Date.now()
  for (const item of list) {
    const o = (item ?? {}) as Record<string, unknown>
    const title = normalizeTitle(typeof o.title === 'string' ? o.title : '')
    const body = normalizeBody(typeof o.body === 'string' ? o.body : '')
    if (!title) continue
    if (title.length > MEMORY_TITLE_MAX || body.length > MEMORY_BODY_MAX)
      return { ok: false, reason: '整理后有条目超长' }
    if (out.some((e) => e.title.toLowerCase() === title.toLowerCase())) continue
    const old = typeof o.id === 'string' && !used.has(o.id) ? byId.get(o.id) : undefined
    const type = isMemoryType(o.type) ? o.type : (old?.type ?? 'user')
    if (old) {
      used.add(old.id)
      const same = old.title === title && old.body === body && old.type === type
      out.push(same ? old : { ...old, type, title, body, updatedAt: now })
    } else {
      out.push({ id: newMemoryId(scope, [...before, ...out]), type, title, body, createdAt: now, updatedAt: now })
    }
  }
  // 整理后仍须低于上限的九成：只删一两条就交差，下次写入马上又要整理，白花调用。
  if (out.length > lim.maxEntries * ACCEPT_RATIO || memoryUsage(out) > lim.budget * ACCEPT_RATIO)
    return { ok: false, reason: '整理后仍接近上限' }
  return { ok: true, entries: out }
}

/**
 * 整理前的全部条目存一份到记忆文件同目录的 memory-backups/，只留最近几份；返回备份路径。
 *
 * 与上游 `memory-consolidate.ts` 的 `backupMemories` 同源（那边未导出），格式需保持一致。
 */
function backupMemories(scope: MemoryScope, entries: MemoryEntry[]): string {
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
