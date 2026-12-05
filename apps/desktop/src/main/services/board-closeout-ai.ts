import { getCard, isClosed, isDiscarded } from './board-store'
import { getSession } from './chat-store'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import { streamChat } from '../providers'
import type { StreamChatConfig } from '../providers'
import { buildCloseoutInput, closeoutParseContext } from './board-closeout-input'
import { parseCloseoutCandidates } from './board-closeout-parse'
import type {
  BoardCloseoutCandidateGroups,
  BoardCloseoutSuggestOptions,
  BoardCloseoutSuggestResult
} from '../../shared/board-protocol'

/**
 * 结项候选 · **AI 生成主模块**（看板域第一个调模型的模块）。
 *
 * `suggestCloseoutCandidates(cardId, opts)` 把「结项页要展示的四组候选」从「渲染层的纯函数机械抽取」
 * 换成「真模型蒸馏」。这是本功能唯一的模型入口，触发时机是**人打开结项页那一刻**，不是 AI 某一轮。
 *
 * ## 边界（方案 §4.4、§6，逐条写死，别越）
 *
 * - **本函数不写任何数据**。它是只读计算（同 `taskboard:commit-files`）：输出只能进渲染层的候选编辑态，
 *   绝不能接到写路径上——`closeoutCard` 的 `requireHuman` 就靠这条边界。
 * - **不新增 AI 工具**、**不改 `closeoutCard`**、**不动 `column`**。结项仍只有人能点。
 * - **主进程绝不产兜底候选**（方案 §2.7）：失败就如实返回 `{ok:false, reason}`，**降级是渲染层的事**
 *   ——渲染层本来就 import 着 `buildCloseoutCandidates`（唯一一份），主进程再算一遍等于把同一份实现搬来搬去。
 * - 输入由**主进程自己** `getCard` 并裁剪（`buildCloseoutInput`），**不信渲染层传的内容**——渲染层只给 `cardId`。
 *
 * ## 失败原因分两类（方案 §4.3）
 *
 * 卡的问题（`not-found`/`closed`/`not-building`/`discarded`）**不降级、不给候选**，顺序照 `closeoutCard`
 * （先 closed 再 not-building 再 discarded）；模型 / 流程的问题（`no-model`/`auth`/`timeout`/`parse-failed`/
 * `aborted`/…）由渲染层降级兜底。两类在 `BoardCloseoutSuggestResult` 的注释里也标了。
 *
 * ## 这是「看板域第一个调模型的模块」（方案 §8 债 4）
 *
 * `main/services/AGENTS.md` 没给「看板域能不能调模型」的规则，本次开先例。若后续还有（如 AI 生成本周摘要），
 * 应把它们收拢到一处，而不是各自 `new AbortController()`。
 */

/** 单次结项请求总时长上限：90 秒，与 `memory-consolidate.ts:44` 的 `TIMEOUT_MS` 同档（都是「人等着结果」）。 */
const TIMEOUT_MS = 90_000
/** 输出预算。结项输出约 1k token，4096 足够；推理模型的思维链同吃这份预算（同 `compaction.ts` 的取舍）。 */
const MAX_TOKENS = 4096
/** 进程内缓存上限：只留最近 8 张卡（思路同 `BOARD_CLAIMS_MAX = 5`：真不会同时开 20 张卡的结项页）。 */
const CACHE_MAX = 8

/**
 * 进程内缓存（不落盘，重启即失效——候选是「这次生成的建议」，不是卡的数据，见方案 §2.4 / §4.6）。
 *
 * 键 = `cardId` + 卡的「留痕指纹」。指纹 = `updatedAt|comments.length|decisions.length|commits.length|
 * verifications.length`（方案 P8）。留痕一变指纹就变 → 重算；**重启即失效**，`Map` 超 8 张删最旧。
 * 会在「改了标题 / 标签」这类与候选无关的写上也刷 `updatedAt` 而误命中 → 白重算，这是有意取舍
 * （宁可多算一次，也不要拿旧候选配新留痕）。
 */
interface CacheEntry {
  fingerprint: string
  groups: BoardCloseoutCandidateGroups
}
const cache = new Map<string, CacheEntry>()

function fingerprintOf(card: ReturnType<typeof getCard>): string {
  if (!card) return ''
  return [
    card.updatedAt,
    card.comments?.length ?? 0,
    card.decisions?.length ?? 0,
    card.commits?.length ?? 0,
    card.verifications?.length ?? 0
  ].join('|')
}

function cacheGet(cardId: string, fingerprint: string): BoardCloseoutCandidateGroups | null {
  const e = cache.get(cardId)
  if (!e || e.fingerprint !== fingerprint) return null
  return e.groups
}

function cacheSet(cardId: string, fingerprint: string, groups: BoardCloseoutCandidateGroups): void {
  /* 先删再加，保证 Map 的插入顺序 = 最近使用顺序（超限时删最旧的就是删头部）。 */
  cache.delete(cardId)
  cache.set(cardId, { fingerprint, groups })
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * 进行中的请求表：`reqId → AbortController`，供 `taskboard:closeout-cancel` 按 `reqId` 中止。
 *
 * 形状同 `git.ts` 的 `genControllers`：用表不用单个全局 controller，因为用户可能同时开着两张卡的结项页。
 * 中止后立即从表里删（`finally`），不留内存残留。
 */
const inflight = new Map<string, AbortController>()

/** 请求发起时刻：`reqId → epoch ms`，只给 cancel 日志算耗时用（排查「点了取消多久才真的断」）。 */
const inflightStartedAt = new Map<string, number>()

/**
 * 按 `reqId` 中止一个进行中的结项请求。
 * 供 `taskboard:closeout-cancel` 调用。
 *
 * ## 三条日志（用户 2026-12-04 要求补）
 *
 * 以前这里一行日志都没有，联调时只能靠「缓存有没有被写」这种间接现象猜 abort 生效没有，
 * 也分不清「cancel 请求根本没到主进程」和「到了但 reqId 找不到」。三行分别对应：
 * 收到请求 / 找到并中止（带耗时）/ 没找到（正常但必须能看见）。
 */
export function cancelCloseoutCandidates(reqId: string): void {
  console.warn(`[board] 结项候选收到取消请求：${reqId}`)
  const ctrl = inflight.get(reqId)
  if (!ctrl) {
    /* 已完成 / 已删 / reqId 不存在——都是正常情况，但必须留痕，否则与「没收到」分不开。 */
    console.warn(`[board] 结项候选取消失败：找不到进行中的请求 ${reqId}（可能已完成或已中止）`)
    return
  }
  const startedAt = inflightStartedAt.get(reqId)
  const elapsed = startedAt ? `，已进行 ${Date.now() - startedAt}ms` : ''
  ctrl.abort()
  console.warn(`[board] 结项候选已中止：${reqId}${elapsed}`)
}

/** 模型解析结果：能拿到 `providerId + model` 才算有模型。 */
interface ResolvedModel {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
  model: string
}

/**
 * 解析用哪个模型：**会话模型 → 全局默认 → null**（方案 P7）。
 *
 * `card.sessionId` 可能为空（脚本建的卡、导入卡）→ **直接用全局默认，不要去查会话**
 * （查不到还得处理「会话已删」）。只有 sessionId 存在时才按它取会话的 `model` 字段。
 * 两段式口径同 `board-claim.ts:156-157`，`model-resolve.ts` 是唯一实现。
 */
function resolveModel(card: ReturnType<typeof getCard>): ResolvedModel | null {
  const sess = card?.sessionId ? getSession(card.sessionId) : undefined
  const m = resolveModelRefOrNull(sess?.model) ?? resolveDefaultModel()
  if (!m || !m.providerId || !m.model) return null
  return m
}

/** 模型调用用的 system prompt（四组约束，方案 §3.3.2）。 */
function buildSystemPrompt(zh: boolean): string {
  const head = zh
    ? [
        '你是需求结项的蒸馏器。下面是一张需求卡的完整留痕（标题 / 正文 / 决策 / 提交 / 验收 / 评论），',
        '请把它蒸馏成四组「下一个类似需求该知道的东西」，只输出 JSON。',
        '',
        '四组（键名固定）：',
        '- stable1：这次定下来的**稳定事实**（业务规则、边界、验收规范、排障经验）。',
        '- stable2：值得沉淀的**做法**（怎么落地的、可复用的步骤）。',
        '- improve1：下次该**照做**的（有效经验）。',
        '- improve2：下次该**避免**的（走过弯路、被人工反复纠正的点）。',
        '',
        '硬约束：',
        '1. 四组都必须有内容，每组 1–5 条；一条一句，不换行。',
        '2. 每条必须给 src，ref 必须是输入里真实出现过的字符串：决策用 scope、提交用 sha 前 7 位、评论用作者名。',
        '3. 来源是二级回复时加 "reply": true；来自一级评论时省略 reply 或写 false。',
        '4. text 里不要带 [一级] / [回复 @…] 这类层级标记（那是输入给的记号，不是要入库的话）。',
        '5. 不写「这次做了什么」，只写「下次该知道什么」。反例：完成了看板拆分；正例：看板按职责拆成 14 个模块，新功能放独立模块。',
        '6. 同一句话不要同时出现在 stable1 与 improve1。',
        '7. 绝不要用 "kind": "manual"，那是用户手动加条目的标记。',
        '8. 只输出 JSON，不要 ```json 围栏、不要解释。',
        '',
        'JSON 形状：',
        '{"stable1":[{"text":"…","src":{"kind":"decision","ref":"模块名"}}],',
        ' "stable2":[{"text":"…","src":{"kind":"commit","ref":"a1b2c3d"}}],',
        ' "improve1":[{"text":"…","src":{"kind":"verify"}}],',
        ' "improve2":[{"text":"…","src":{"kind":"comment","ref":"作者名"}},',
        '             {"text":"…","src":{"kind":"comment","ref":"作者名","reply":true}}]}'
      ]
    : [
        'You distill a finished requirement card into knowledge for the next similar requirement.',
        'Below is the full trail of a requirement card (title / description / decisions / commits / verifications / comments).',
        'Distill it into four groups and output JSON only.',
        '',
        'Four groups (fixed keys):',
        '- stable1: stable facts settled this time (business rules, boundaries, acceptance specs, troubleshooting).',
        '- stable2: reusable practices (how it was built).',
        '- improve1: what to do next time (effective experience).',
        '- improve2: what to avoid next time (detours, things humans repeatedly corrected).',
        '',
        'Hard constraints:',
        '1. All four groups must have content, 1–5 items each; one sentence per item, no line breaks.',
        '2. Every item must have src; ref must be a string that really appears in the input: decisions use scope, commits use sha first 7 chars, comments use the author name.',
        '3. If the source is a second-level reply add "reply": true; for a top-level comment omit reply or write false.',
        '4. Do not put [一级] / [回复 @…] level markers into text (they are input markers, not content to store).',
        '5. Do not write "what was done this time", only "what to know next time".',
        '6. The same sentence must not appear in both stable1 and improve1.',
        '7. Never use "kind": "manual" — that is the marker for user-added items.',
        '8. Output JSON only, no ```json fences, no explanation.',
        '',
        'JSON shape:',
        '{"stable1":[{"text":"…","src":{"kind":"decision","ref":"module"}}],',
        ' "stable2":[{"text":"…","src":{"kind":"commit","ref":"a1b2c3d"}}],',
        ' "improve1":[{"text":"…","src":{"kind":"verify"}}],',
        ' "improve2":[{"text":"…","src":{"kind":"comment","ref":"author"}},',
        '             {"text":"…","src":{"kind":"comment","ref":"author","reply":true}}]}'
      ]
  return head.join('\n')
}

/** 一次模型调用的结果分类（供 `suggestCloseoutCandidates` 映射成 reason）。 */
type ModelCallResult =
  | { kind: 'ok'; text: string }
  | { kind: 'aborted' }
  | { kind: 'timeout' }
  | { kind: 'auth'; message: string }
  | { kind: 'error'; message: string }

/**
 * 发起一次不带工具的模型调用，收集完整正文。
 *
 * 照 `compaction.ts:517-596` / `memory-consolidate.ts:196-234` 的写法：一次性调用不带 `tools`
 * （`main/providers/AGENTS.md`：不带工具的一次性调用原样透传，DSML 补丁不生效——正是想要的）。
 * **不在这里另设响应头超时**（那在 `request.ts`），只用本模块的 `AbortController` 兜「总时长」。
 */
async function callModel(
  model: ResolvedModel,
  system: string,
  user: string,
  externalSignal: AbortSignal | undefined
): Promise<ModelCallResult> {
  const ctrl = new AbortController()
  const onAbort = (): void => ctrl.abort()
  if (externalSignal) externalSignal.addEventListener('abort', onAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, TIMEOUT_MS)

  let text = ''
  let fatal: { kind: string; message: string } | null = null
  try {
    const cfg: StreamChatConfig = { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL }
    for await (const ev of streamChat(cfg, {
      model: model.model,
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: MAX_TOKENS,
      signal: ctrl.signal
    })) {
      if (ev.type === 'text_delta') text += ev.text
      else if (ev.type === 'error') {
        /* 只认第一条硬错误；auth 单独归类（不能显示成「密钥填错了」那种误导，见 providers/AGENTS.md）。 */
        if (!fatal) fatal = { kind: ev.error.kind, message: ev.error.message }
      }
    }
  } catch (e) {
    if (externalSignal?.aborted) return { kind: 'aborted' }
    if (timedOut) return { kind: 'timeout' }
    return { kind: 'error', message: (e as Error)?.message ?? String(e) }
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
  }

  if (externalSignal?.aborted) return { kind: 'aborted' }
  if (timedOut) return { kind: 'timeout' }
  if (fatal) {
    if (fatal.kind === 'auth') return { kind: 'auth', message: fatal.message }
    return { kind: 'error', message: fatal.message }
  }
  return { kind: 'ok', text }
}

/**
 * 生成结项候选（AI 蒸馏版）。
 *
 * @param cardId 卡 id（渲染层只传这个，主进程自己取卡）
 * @param opts   `{ lang?, reqId?, force? }`
 *
 * 流程：取卡 → 校验卡状态（不存在/已结项/回收站/不在 building → 直接返失败，不给候选）→
 * 解析模型（会话 → 全局默认 → no-model）→ 查缓存（`force` 绕过）→ 构造输入 → 调模型 → 解析 →
 * 写缓存 → 返回。**主进程全程不产任何兜底候选。**
 */
export async function suggestCloseoutCandidates(
  cardId: string,
  opts: BoardCloseoutSuggestOptions = {}
): Promise<BoardCloseoutSuggestResult> {
  const lang = opts.lang ?? 'zh'
  const zh = lang !== 'en'

  /* 1. 取卡（自己取，不信渲染层传内容）。 */
  const card = getCard(cardId)
  if (!card) return { ok: false, reason: 'not-found' }

  /* 2. 校验卡能不能结——顺序照 `closeoutCard`（先 closed 再 not-building 再 discarded）。 */
  if (isClosed(card)) return { ok: false, reason: 'closed' }
  if (card.column !== 'building') return { ok: false, reason: 'not-building' }
  if (isDiscarded(card)) return { ok: false, reason: 'discarded' }

  /* 3. 缓存：命中直接给（`force` 绕过，供「重新分析」）。 */
  const fingerprint = fingerprintOf(card)
  if (!opts.force) {
    const hit = cacheGet(cardId, fingerprint)
    if (hit) return { ok: true, groups: hit }
  }

  /* 4. 解析模型：会话 → 全局默认 → no-model。 */
  const model = resolveModel(card)
  if (!model) return { ok: false, reason: 'no-model' }

  /* 5. 构造输入（主进程裁剪）。 */
  const system = buildSystemPrompt(zh)
  const userText = buildCloseoutInput(card, lang)

  /* 6. 请求表登记（供 cancel）。reqId 缺失时也生成一个临时 id，保证可以正常跑。 */
  const reqId = opts.reqId ?? `closeout-${cardId}-${Date.now()}`
  const ctrl = new AbortController()
  inflight.set(reqId, ctrl)
  inflightStartedAt.set(reqId, Date.now())

  try {
    const r = await callModel(model, system, userText, ctrl.signal)
    if (r.kind === 'aborted') {
      console.warn(`[board] 结项候选已中止（${reqId}）：模型调用被取消`)
      return { ok: false, reason: 'aborted' }
    }
    if (r.kind === 'timeout') {
      console.warn(`[board] 结项候选超时（${reqId}）：超过 ${TIMEOUT_MS / 1000}s 未完成`)
      return { ok: false, reason: 'timeout' }
    }
    if (r.kind === 'auth') {
      console.warn(`[board] 结项候选鉴权失败（${reqId}）：${r.message}`)
      return { ok: false, reason: 'auth', message: r.message }
    }
    if (r.kind === 'error') {
      console.warn(`[board] 结项候选调用失败（${reqId}）：${r.message}`)
      return { ok: false, reason: 'unknown', message: r.message }
    }

    /* 7. 解析（不合格的条目由解析层逐条丢弃）。 */
    const groups = parseCloseoutCandidates(r.text, closeoutParseContext(card))
    if (!groups) {
      console.warn(`[board] 结项候选解析失败（${reqId}）：输出不是合法四组 JSON，前 200 字：${r.text.slice(0, 200)}`)
      return { ok: false, reason: 'parse-failed' }
    }

    /* 8. 写缓存并返回。 */
    cacheSet(cardId, fingerprint, groups)
    return { ok: true, groups }
  } finally {
    inflight.delete(reqId)
    inflightStartedAt.delete(reqId)
  }
}
