/**
 * 「结项」按钮 → 把用户送到**这张卡的结项对话**（`taskboard:launch-closeout`）。
 *
 * ## 为什么是这么个形状（背景）
 *
 * 结项已从「全屏编辑页 + AI 自拼请求出候选」改成「会话内 AI 调工具出结项卡、人确认后写板」
 * （用户 2026-12 拍板，见记忆 r_3156e0e5 与方案）。所以这里**不产候选、不写板**，只负责：
 * 让一个会话里的 AI 走到「读卡 → `board_propose_closeout` 出结项卡」这一步。
 *
 * 触发 AI 干活的方式只有一条正路：`enqueueNotice(sessionId, { wake:true })` →
 * `wakeForNotices` → `runTurn` 起真实回合。**绝不自己拼请求**（那正是这一轮要删掉的东西）。
 *
 * ## 两个分支
 *
 * - **有会话且还在**（`card.sessionId` 指向的会话 `getSession` 能取到）→ 就往那个会话投通知，
 *   复用它的历史与模型，用户也能在原地看到 AI 怎么读卡、怎么拟候选（审计面）。
 * - **无会话 / 会话已删**（脚本卡、导入卡、来源会话被删）→ **新建一个会话**再投通知。
 *   标题取「结项 #N 标题」，模型取卡的来源会话模型、没有就全局默认。
 *
 * 新建会话放这里、用 `chat-store` 的 `ensureSession`（建档 + 落盘的唯一收口，与 `chat:create-session`
 * 用的是同一个函数），与成员建档（`chat-members.ts` 的 `ensureSession(genId('mem'), …)`）同形。
 */
import { allCards, getCard, isClosed, isDiscarded } from './board'
import { noCardContent } from './board-nocard'
import { enqueueNotice } from './background-tasks'
import { genId } from './chat-state'
import { ensureSession, getSession, save as saveProject } from './chat-store'
import { getConfig } from './config'
import { DEFAULT_PERSONA_ID } from './personas'
import {
  resolveDefaultModel,
  resolveModelRefOrNull,
  type ResolvedModel
} from './model-resolve'
import { effectiveCardType, type BoardCard, type BoardCloseoutLaunchResult } from '../../shared/board-protocol'
import type { ChatModelConfig } from '../../shared/chat-protocol'

/** 读 `config.models.providers` 用的宽松形状（与 `model-resolve.ts` 同口径，逐字段容错）。 */
interface StoredModelDef {
  id?: unknown
  enabled?: unknown
}
interface StoredProvider {
  id?: unknown
  enabled?: unknown
  adapter?: unknown
  apiHost?: unknown
  /**
   * 服务商的**用途**：`llm`（对话）/ `image` / `stt` / `decision` …；旧配置没有该字段，按对话模型算。
   *
   * 注意别和 `kind` 混：`kind` 是「来源」（`custom` / `official`），**不是用途**。历史上这里误用
   * `kind` 判对话用途，真实 provider 的 `kind` 全是 `custom`/`official`，导致扫描恒为空——见 `isUsableLlmProvider`。
   */
  purpose?: unknown
  models?: unknown
}

/**
 * 一个 provider 是否「可用于对话」。**这是 `firstAvailableModel` 与 `describeScan` 共用的唯一判据**，
 * 两处别再各写一套（否则日志说「有」、扫描说「没有」）。
 *
 * 口径与渲染层 `renderer/src/store/models.tsx` 的 `pickFirstUsableModel` / `hasUsableModel` 逐字一致：
 * `p.enabled && (p.purpose ?? 'llm') === 'llm'`。**判用途是 `purpose`，不是 `kind`。**
 */
function isUsableLlmProvider(p: StoredProvider | null | undefined): p is StoredProvider {
  return !!p && p.enabled !== false && (p.purpose ?? 'llm') === 'llm'
}

/** provider 下第一个已启用模型的 id（无则 null）。判定与 `model-resolve.ts` 的 `enabled === false` 同口径。 */
function firstEnabledModelId(p: StoredProvider): string | null {
  const list = Array.isArray(p.models) ? (p.models as StoredModelDef[]) : []
  for (const m of list) {
    if (m && typeof m.id === 'string' && m.id && m.enabled !== false) return m.id
  }
  return null
}

/** 交给模型的结项通知正文（只陈述事实 + 给下一步，不替用户表态）。 */
function noticeBody(card: BoardCard): string {
  return [
    `用户点开了 #${card.seq}「${card.title}」的结项。`,
    '',
    '请按下面几步做结项：',
    `1. 先 \`board_get\` 读这张卡（${card.id}）的完整留痕：描述、决策（含被否方案与理由）、提交、验收、评论。`,
    '2. 若结项条件有缺项（决策 / 验收 / 提交任一为空、缺 `pass` 验收、或缺 build / cr / verify 阶段里程碑时，`board_propose_closeout` 会被拒并点名缺哪项），',
    `   先补齐再提议：决策用 \`board_propose_decision\`（要用户在卡上确认）、验收用 \`board_verify\` 记证据（至少一条 result=pass）、提交用 \`board_link_commit\` 挂上、里程碑用 \`board_milestone\` 补 build / cr / verify（cr 那条：有 CR 编号或链接就带 \`link: { kind: 'cr', ref: '...' }\`，没有独立 CR 就在 detail 写明原因）。`,
    '3. 据此拟四组结项内容：',
    '   · `stable1`（这次定下来的事实）/ `stable2`（值得沉淀的做法）',
    '   · `improve1`（下次该照做的有效经验）/ `improve2`（下次该避免的弯路）',
    '   每组 1–5 条，一条一句。',
    `4. 调 \`board_propose_closeout\`（cardId=${card.id}，groups=四组）出结项卡，等用户在卡上确认入库。`,
    '',
    '**不要自己写板**：用户点「确认入库」才会真的结项。'
  ].join('\n')
}

/** 卡是否还能结项：未结项、不在回收站；归类卡（不占列）随时可结，其余只能对「实现中」发起。 */
function cardRejectReason(card: BoardCard): BoardCloseoutLaunchResult | null {
  if (isClosed(card))
    return { ok: false, reason: 'closed', message: `#${card.seq} 已经结项过了` }
  if (isDiscarded(card))
    return { ok: false, reason: 'discarded', message: `#${card.seq} 在回收站里，不能结项` }
  const isCategory =
    effectiveCardType(card, allCards().some((c) => c.parentId === card.id)) === 'category'
  if (!isCategory && card.column !== 'building')
    return { ok: false, reason: 'not-building', message: `只能在「实现中」结项，#${card.seq} 当前不在实现中` }
  return null
}

/**
 * 把卡的来源模型解析成会话可用的 `model: ChatModelConfig`（通知兜底用）+ `modelRef`（新建会话用）。
 *
 * ## 三层，逐层放宽（C 步兜底）
 *
 * 1. **卡来源会话的模型**（最准：那次对话用的就是它）；
 * 2. **全局默认** `config.models.activeModelId`；
 * 3. **扫一遍配置找第一个可用** —— 用户删掉 provider 后 `activeModelId` 会被清成 null
 *    （见 `model-resolve.ts` 的根因），而 `resolveDefaultModel()` **只认那个字段、从不回退**，
 *    于是即使还配着别的可用模型，也会被报成「没有可用模型」。这一层就是为了不让那种情况把人挡在门外。
 *
 * 三层都拿不到真返回 null（→ `no-model`）。**绝不返回构造出来的空壳**：空壳会让 `runTurn` 以
 * 笼统的上游错误失败，用户看到的是「稍后重试」这种误导文案，而真正该做的是去设置里选模型。
 */
function resolveModel(card: BoardCard): { config: ChatModelConfig; ref: string } | null {
  const sess = card.sessionId ? getSession(card.sessionId) : undefined
  const fromSession = resolveModelRefOrNull(sess?.model)
  if (fromSession) return toConfig(fromSession)

  const fromDefault = resolveDefaultModel()
  if (fromDefault) return toConfig(fromDefault)

  const scanned = firstAvailableModel()
  if (scanned) return toConfig(scanned)

  /* 三条都空：把各自为何空写进日志，真机上才定位得了（此前只报「打不开」，无从查起）。 */
  console.warn(
    '[board-closeout] 无可用模型：' +
      `会话模型=${card.sessionId ? (sess ? JSON.stringify(sess.model ?? null) : '会话已不在') : '卡无来源会话'}，` +
      `全局默认=${describeNoDefault()}，扫描=${describeScan()}`
  )
  return null
}

/** `ResolvedModel` → 会话可用的 `Ref` 与 `ChatModelConfig`（两者同源，避免两处各拼一遍）。 */
function toConfig(m: ResolvedModel): { config: ChatModelConfig; ref: string } {
  return {
    config: { adapter: m.adapter, providerId: m.providerId, baseURL: m.baseURL, model: m.model },
    ref: `${m.providerId}:${m.model}`
  }
}

/**
 * 扫配置：**第一个已启用的 llm provider 下第一个已启用的模型**。
 *
 * 顺序按 `config.models.providers` 里的数组顺序（用户自己排的优先），不做任何「哪个更好」的猜测。
 * 判定口径与 `model-resolve.ts` 的 `resolveRefStrict` / 渲染层 `pickFirstUsableModel` 一致
 * （`enabled === false` 才算停用、用途看 `purpose`），否则会出现「界面说能选、这里扫不到」的两套结论。
 */
function firstAvailableModel(): ResolvedModel | null {
  try {
    const models = (getConfig().models ?? {}) as { providers?: unknown }
    const providers = Array.isArray(models.providers) ? (models.providers as StoredProvider[]) : []
    for (const p of providers) {
      if (!isUsableLlmProvider(p)) continue
      const pid = typeof p.id === 'string' ? p.id : ''
      if (!pid) continue
      const mid = firstEnabledModelId(p)
      if (!mid) continue
      return {
        adapter:
          p.adapter === 'openai' ? 'openai' : p.adapter === 'responses' ? 'responses' : 'anthropic',
        providerId: pid,
        baseURL: typeof p.apiHost === 'string' ? p.apiHost : '',
        model: mid
      }
    }
    return null
  } catch (e) {
    console.warn('[board-closeout] 扫描可用模型时读配置失败：', (e as Error)?.message ?? e)
    return null
  }
}

/** 全局默认为何取不到（供诊断日志）。 */
function describeNoDefault(): string {
  try {
    const models = (getConfig().models ?? {}) as { activeModelId?: unknown }
    const active = typeof models.activeModelId === 'string' ? models.activeModelId : null
    return active ? `${active}（解析不到：provider/model 已被删或停用）` : '未选（activeModelId 为空）'
  } catch {
    return '读配置失败'
  }
}

/** 扫描为何取不到（供诊断日志）。判定与 `firstAvailableModel` 共用 `isUsableLlmProvider`，不会有「日志说有、扫描说没有」。 */
function describeScan(): string {
  try {
    const models = (getConfig().models ?? {}) as { providers?: unknown }
    const providers = Array.isArray(models.providers) ? (models.providers as StoredProvider[]) : []
    if (!providers.length) return '一个服务商都没配'
    const enabled = providers.filter((p) => p && p.enabled !== false)
    if (!enabled.length) return `${providers.length} 个服务商全部已停用`
    const llm = enabled.filter(isUsableLlmProvider)
    if (!llm.length) return `${enabled.length} 个已启用服务商都不是对话用途（purpose≠llm）`
    const withModel = llm.filter((p) => firstEnabledModelId(p) !== null)
    return withModel.length
      ? `有 ${withModel.length} 个对话服务商可用（异常：既然可用却没选中）`
      : `${llm.length} 个对话服务商下都没有已启用的模型`
  } catch {
    return '读配置失败'
  }
}

/**
 * 主入口（`board-ipc.ts` 的 `taskboard:launch-closeout`）。
 *
 * @returns `{ ok:true, sessionId, created }` 或 `{ ok:false, reason }`。界面据 `sessionId` 切过去。
 */
export function launchCloseoutConversation(cardId: string): BoardCloseoutLaunchResult {
  const card = getCard(cardId)
  if (!card) return { ok: false, reason: 'not-found', message: noCardContent(cardId) }

  const reject = cardRejectReason(card)
  if (reject) return reject

  const resolved = resolveModel(card)

  /* ── 有会话且还在 → 复用 ── */
  const sid = card.sessionId && getSession(card.sessionId) ? card.sessionId : null
  if (sid) {
    /*
     * 一个可用的模型都没有 → **不发通知**、直接报 `no-model`。
     *
     * 旧写法在这里给一个 `providerId:''` 的空壳配置硬发通知，结果是：会话里起了一轮、到 `runTurn`
     * 才发现没模型，用户看到的是笼统的上游报错（前端映射成「暂时打不开，请稍后重试」），
     * 而真正该做的是去设置里选模型。宁可在这里明确拒绝，也不发一条注定失败的通知。
     */
    if (!resolved) return { ok: false, reason: 'no-model', message: '没有可用模型，无法发起结项对话' }
    /*
     * **会话存的模型若已失效，起轮前必须写回可用模型。**
     *
     * `runTurn` 的轮前体检（`chat-turns.ts:550`）**只读 `session.model`**，解析不出就直接抛「模型不可用」。
     * `enqueueNotice` 的 `model` 只是兜底：起轮走的是 `resolveModelRef(session.model, config)`，体检那关先按
     * `session.model` 判死。于是「卡有来源会话、但会话模型已失效（provider 被删，正是本轮场景）」时，
     * `resolveModel` 三层兜底/扫描明明找到了可用模型，真起轮却立刻抛「模型不可用」——兜底形同虚设。
     *
     * 所以：`session.model` 非空且**解析不出**时，把 `resolved.ref` 写回会话并落盘，保证这一轮用得上。
     * 空串是「跟随全局默认」的哨兵（走 `resolveModelRef` 回落），不算失效，不动它。
     */
    const sess = getSession(sid)
    if (sess && sess.model && !resolveModelRefOrNull(sess.model)) {
      sess.model = resolved.ref
      saveProject(sid)
    }
    /*
     * 通知的 `model` 只是兜底：`runTurn` 以会话里存的模型为准，解析不出才会用它。
     */
    enqueueNotice(sid, {
      toolUseId: `board-closeout-launch-${card.id}-${Date.now()}`,
      headline: `结项：#${card.seq} ${card.title}`,
      body: noticeBody(card),
      wake: true,
      model: resolved.config
    })
    return { ok: true, sessionId: sid, created: false }
  }

  /* ── 无会话 → 新建一个 ── */
  if (!resolved) {
    /* 没有可解析的模型 → 建了会话也跑不起来，明说，不做半成品。 */
    return { ok: false, reason: 'no-model', message: '没有可用模型，无法发起结项对话' }
  }
  const newId = genId('sess')
  /*
   * `ensureSession` 是「建档 + 落盘」的唯一收口（`chat:create-session` / 成员建档都走它）。
   * 不设 focusRoot：结项只需要 `board_get` 读卡（读的是 board.json），不需要挂工作区。
   */
  const s = ensureSession(newId, { personaId: DEFAULT_PERSONA_ID, model: resolved.ref })
  s.title = `结项 #${card.seq} ${card.title}`
  saveProject(newId)
  enqueueNotice(newId, {
    toolUseId: `board-closeout-launch-${card.id}-${Date.now()}`,
    headline: `结项：#${card.seq} ${card.title}`,
    body: noticeBody(card),
    wake: true,
    model: resolved.config
  })
  return { ok: true, sessionId: newId, created: true }
}
