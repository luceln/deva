/**
 * 最近事项「一句话」的生成与缓存（阶段 B，见
 * `notes/proposed/2026-12-17-items-sentence-overview-phase-a.md` 第 7 节）。
 *
 * ## 复用原版，不另造模型调用
 *
 * 模型调用走上游原版 `compaction.ts` 的 `summarize`（只多一行 `export`，函数体一行不动）：
 * 超时（300s）、重试（3 次退避）、致命 / 可重试分类、非正常收尾与空正文判定全由它承担。
 * 本文件**不自己写 `streamChat` 循环**、不另造一次性模型调用模块；`summarize` 的 `transcript`
 * 参数就是「一条事项的物料」（`items-overview.ts` 的 `material`），`system` 仍用压缩那一套。
 *
 * ## 流程
 *
 * 1. 选模型：`resolveModelRefOrNull(config.items.modelRef) ?? resolveDefaultModel()`（`model-resolve.ts`）。
 *    `items.modelRef` 放 `config.json` 顶层 `items` 段，**不放 `models` 段**（`store/models.tsx` 会整段回写，
 *    会把放进去的字段覆盖掉）；写入走既有 `config:set` 的顶层浅合并，不需要新 IPC。
 *    空串 / 缺省 / 非法引用 / 服务商或模型被停用都回落到全局默认激活模型；
 *    两者都解析不了 → `summary: 'modelUnavailable'`（不调模型，界面出规则文案 + 提示）。
 * 2. 每条事项按「模型 + locale + 合并后成员的 `(id, updatedAt)` 排序集合 + 物料」算指纹（R5）：
 *    命中内存缓存直接用；没命中的在后台生成，本次先回 `pending`。成员变了（增删对象、对象被写入刷了
 *    `updatedAt`）或状态 / 原因 / 引用变了 → 指纹变 → 重新生成。
 * 3. 生成失败记下失败时刻，60s 冷却内不再重试（冷却期内再取 → `summary: 'unavailable'`）。
 * 4. 缓存只在内存（`Map`，上限 200 条），重启即失效；不落盘、不写会话历史。
 *
 * ## 为什么不在 `items:overview` 里 await
 *
 * 一句话是锦上添花：模型可能慢到几十秒，而 `items:overview` 还要给入口徽标用，不能被它拖住。
 * 所以首次调用先回 `pending`（界面出「正在整理」占位），生成完的下一轮取数就是 `ok`。
 */
import type { BrowserWindow } from 'electron'
import type { SentenceOverview, SentenceSummaryState } from '../../shared/items-overview'
import { summarize } from './compaction'
import { getConfig } from './config'
import type { ItemsOverviewDraft } from './items-overview'
import { resolveDefaultModel, resolveModelRefOrNull, type ResolvedModel } from './model-resolve'

/** 一句话的长度上限：中文 48 字、英文 96 字符（左栏一行到两行能放下；中文≈英文/2 像素对齐）。超限截断到上限并加省略号。 */
const MAX_CHARS_ZH = 48
const MAX_CHARS_EN = 96

/** 失败后多久才允许再试（避免每次重取都打模型）。 */
const FAIL_RETRY_MS = 60_000

/** 内存缓存上限（条）。超了按插入顺序丢最旧的。 */
const CACHE_MAX = 200

/** 同时最多几个生成请求（避免一次重取就把速率打满）。 */
const GEN_CONCURRENCY = 2

/** 指纹 → AI 一句话。只放内存：重启即失效。 */
const sentenceCache = new Map<string, string>()
/** 指纹 → 上次失败时刻（epoch ms）。 */
const failedAt = new Map<string, number>()
/** 正在生成中的指纹（避免同一指纹并发重复调模型）。 */
const inflight = new Set<string>()

/**
 * 主窗口取法（`registerItemsOverviewIpc(getWin)` 注入，同 `board-ipc` 的 `setBoardWindow`）。
 * 生成完成要通知渲染层时用它；窗口不存在 / 已销毁时静默跳过。
 */
let winGetter: () => BrowserWindow | null = () => null

/** 推「生成完成，界面该重取了」（无载荷）：`items:overview-changed`。 */
function emitOverviewChanged(): void {
  try {
    const win = winGetter()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send('items:overview-changed')
  } catch {
    /* 窗口正在关闭 / 已销毁：通知失败不影响缓存 */
  }
}

/**
 * 生成用的模型：`items.modelRef` 优先；空 / 非法 / 被停用回落全局默认激活模型；都没有返回 null。
 * `getConfig()` 读坏时内部已吞成 `{}`，这里不抛错。
 */
function summarizeModel(): ResolvedModel | null {
  const items = getConfig().items as { modelRef?: unknown } | undefined
  const ref = typeof items?.modelRef === 'string' ? items.modelRef : ''
  return resolveModelRefOrNull(ref) ?? resolveDefaultModel()
}

/**
 * 缓存指纹：换模型、换语言、合并后成员变了（`signature` = 成员的 `(id, updatedAt)` 排序集合，R5）、
 * 或事项物料变了（状态 / 原因 / 引用）都要重新生成。
 */
function fingerprintOf(model: ResolvedModel, locale: string, entry: ItemsOverviewDraft['entries'][number]): string {
  return `${locale}\u0000${model.providerId}:${model.model}\u0000${entry.signature}\u0000${entry.material}`
}

/**
 * 给聚合结果补上 AI 一句话与生成态。
 *
 * 同步返回（不 await 模型）：没缓存的指纹当场起后台生成，本次 `summary: 'pending'`；
 * 全部命中缓存 → `ok`；剩余没命中的都还在失败冷却期 → `unavailable`。
 */
export function attachSentences(draft: ItemsOverviewDraft): SentenceOverview {
  const base = { at: draft.at, windowDays: draft.windowDays, badge: draft.badge }
  if (draft.entries.length === 0) return { ...base, summary: 'ok', items: [] }

  const model = summarizeModel()
  if (!model) {
    /* 没有可用模型：不出 AI 一句话。缓存里的旧句子也不下发——提示说「已用默认文案」，
       界面却显示着 AI 句子，自相矛盾。 */
    return { ...base, summary: 'modelUnavailable', items: draft.entries.map((e) => ({ ...e.item, sentence: '' })) }
  }

  const locale = String(getConfig().locale ?? 'zh-CN')
  const now = Date.now()
  const rows = draft.entries.map((entry) => ({ entry, fp: fingerprintOf(model, locale, entry) }))

  const fresh = new Map<string, string>()
  for (const { entry, fp } of rows) {
    if (sentenceCache.has(fp) || inflight.has(fp)) continue
    const at = failedAt.get(fp)
    if (at !== undefined && now - at < FAIL_RETRY_MS) continue
    fresh.set(fp, entry.material)
  }
  if (fresh.size > 0) startGeneration(model, locale, fresh)

  const items = rows.map(({ entry, fp }) => ({ ...entry.item, sentence: sentenceCache.get(fp) ?? '' }))
  let summary: SentenceSummaryState = 'ok'
  if (rows.some(({ fp }) => !sentenceCache.has(fp))) {
    /* 还有没命中的：有在生成中的 → pending；全在失败冷却期 → unavailable。 */
    summary = rows.some(({ fp }) => !sentenceCache.has(fp) && inflight.has(fp)) ? 'pending' : 'unavailable'
  }
  return { ...base, summary, items }
}

/** 后台生成一批指纹的一句话（并发上限 `GEN_CONCURRENCY`）。 */
function startGeneration(model: ResolvedModel, locale: string, fresh: Map<string, string>): void {
  const queue = [...fresh.entries()]
  for (const [fp] of queue) inflight.add(fp)
  const worker = async (): Promise<void> => {
    for (;;) {
      const next = queue.shift()
      if (!next) return
      const [fp, material] = next
      try {
        const raw = await requestSentence(model, locale, material)
        const sentence = cleanSentence(raw)
        if (sentence) remember(fp, sentence)
        else {
          /* 判空（模型有返回，但收窄后为空）也要留痕：不静默变 unavailable，
             否则日志里只有「抛错」那一支，分不清是没调模型还是被收窄规则判空（阶段 B 测试踩过）。 */
          console.warn(
            '[items-summarize] 一句话判空：',
            `${model.providerId}:${model.model}`,
            `rawLength=${raw.length}`,
            `cleaned=${JSON.stringify(sentence)}`,
            `raw=${JSON.stringify(raw.slice(0, 80))}`
          )
          markFailed(fp)
        }
      } catch (e) {
        markFailed(fp)
        console.warn('[items-summarize] 一句话生成失败：', (e as Error)?.message ?? e)
      } finally {
        inflight.delete(fp)
        /* 每个指纹一次（成功、判空、抛错都算）：并发上限 2，所以最多 2 个 worker 各发一次，
           不会把窗口刷爆；每个完成都通知也保证「最后完成的那个」一定发得出去。 */
        emitOverviewChanged()
      }
    }
  }
  void Promise.all(Array.from({ length: Math.min(GEN_CONCURRENCY, queue.length) }, () => worker())).catch((e) => {
    for (const [fp] of queue) inflight.delete(fp)
    console.warn('[items-summarize] 生成队列异常：', (e as Error)?.message ?? e)
    /* 剩下的指纹没有 worker 再跑了（会退回 cooling / 下次重取再起），同样通知一次让界面更新。 */
    emitOverviewChanged()
  })
}

/**
 * 调原版 `summarize` 要一句话。
 *
 * `transcript` = 一句要求 + 物料：`summarize` 的 system 是「对话压缩器」（要点式罗列），
 * 这里明确要它「只输出一句话、不要列点」，`cleanSentence` 再做收窄。
 * `signal` 只为满足签名：后台生成没有调用方的取消入口，进程退出自然结束。
 */
async function requestSentence(model: ResolvedModel, locale: string, material: string): Promise<string> {
  const zh = locale !== 'en'
  const ask = zh
    ? '下面是一条「最近事项」的素材。请用一句中文（不超过 40 字）概括这件事在做什么、或者卡在哪里；只输出这一句话，不要列点、不要加标题或前缀。'
    : 'Below is the material for one "recent item". Summarize what this item is doing or waiting for in one English sentence (at most 12 words). Output only that sentence; no bullets, no heading, no prefix.'
  return summarize(model, `${ask}\n\n${material}`, locale, new AbortController().signal, false, '')
}

/**
 * 截断上限按**句子实际语种**判，不按 `locale`：`locale` 只决定给模型的指令语言（`requestSentence`），
 * 界面切中文 / 英文与模型实际吐出什么语言不必一致（中文界面下模型可能给英文句，反之亦然）。
 *
 * CJK 字符占非空白字符 ≥ 30% 就按中文上限（48 字）：单语种输出通常远超 30%，阈值只用于把
 * 「英文里夹一个中文词 / 中文里夹一个英文缩写」这类混合句归到主导语种。
 */
const CJK_RATIO = 0.3
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/

function isCjkSentence(text: string): boolean {
  const chars = Array.from(text).filter((ch) => !/\s/.test(ch))
  if (chars.length === 0) return false
  const cjk = chars.filter((ch) => CJK_CHAR.test(ch)).length
  return cjk / chars.length >= CJK_RATIO
}

/**
 * 把模型返回的正文收成「一句人话」：取首个非空行，剥掉标题 / 引用 / 列表 / 加粗 / 行内代码 / 链接包装
 * 与常见的「摘要：」前缀。收窄后为空（真空 / 只有符号 / 已经没有正文）返回 `''`——按失败处理、界面回落
 * 规则文案。超长截断到上限（含省略号）：中文句子 48 字、英文句子 96 字符（按句子语种判，见上）；
 * 模型多给十几个字不该让整条退回规则文案。
 */
export function cleanSentence(raw: string): string {
  const first = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  if (!first) return ''
  const line = first
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/^[-*+•]\s+/, '')
    .replace(/^\d+\s*[.)、]\s*/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim()
    .replace(/^(?:摘要|总结|一句话|概述|summary)\s*[：:]\s*/i, '')
    .trim()
  if (!line) return ''
  const max = isCjkSentence(line) ? MAX_CHARS_ZH : MAX_CHARS_EN
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

function remember(fp: string, sentence: string): void {
  sentenceCache.delete(fp)
  sentenceCache.set(fp, sentence)
  failedAt.delete(fp)
  trim(sentenceCache)
}

function markFailed(fp: string): void {
  failedAt.delete(fp)
  failedAt.set(fp, Date.now())
  trim(failedAt)
}

/**
 * 注入主窗口取法（`registerItemsOverviewIpc` 里调用一次）。
 *
 * 生成完成后要通知渲染层「可以重取了」（`items:overview-changed`），取窗口沿用
 * `board-ipc` / `tasks` 的 `getWin 注入` 模式：本模块不 import electron 的窗口管理。
 */
export function setItemsWindow(getWindow: () => BrowserWindow | null): void {
  winGetter = getWindow
}

function trim(map: Map<string, unknown>): void {
  while (map.size > CACHE_MAX) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}
