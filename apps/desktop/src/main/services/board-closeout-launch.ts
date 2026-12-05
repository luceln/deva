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
import { getCard, isClosed, isDiscarded } from './board'
import { enqueueNotice } from './background-tasks'
import { genId } from './chat-state'
import { ensureSession, getSession, save as saveProject } from './chat-store'
import { DEFAULT_PERSONA_ID } from './personas'
import { resolveDefaultModel, resolveModelRefOrNull, type ResolvedModel } from './model-resolve'
import type { BoardCard, BoardCloseoutLaunchResult } from '../../shared/board-protocol'
import type { ChatModelConfig } from '../../shared/chat-protocol'

/** 交给模型的结项通知正文（只陈述事实 + 给下一步，不替用户表态）。 */
function noticeBody(card: BoardCard): string {
  return [
    `用户点开了 #${card.seq}「${card.title}」的结项。`,
    '',
    '请按下面几步做结项：',
    `1. 先 \`board_get\` 读这张卡（${card.id}）的完整留痕：描述、决策（含被否方案与理由）、提交、验收、评论。`,
    '2. 据此拟四组结项内容：',
    '   · `stable1`（这次定下来的事实）/ `stable2`（值得沉淀的做法）',
    '   · `improve1`（下次该照做的有效经验）/ `improve2`（下次该避免的弯路）',
    '   每组 1–5 条，一条一句。',
    `3. 调 \`board_propose_closeout\`（cardId=${card.id}，groups=四组）出结项卡，等用户在卡上确认入库。`,
    '',
    '**不要自己写板**：用户点「确认入库」才会真的结项。'
  ].join('\n')
}

/** 卡是否还能结项：只能对「实现中」且未结项、不在回收站的卡发起结项对话。 */
function cardRejectReason(card: BoardCard): BoardCloseoutLaunchResult | null {
  if (isClosed(card))
    return { ok: false, reason: 'closed', message: `#${card.seq} 已经结项过了` }
  if (isDiscarded(card))
    return { ok: false, reason: 'discarded', message: `#${card.seq} 在回收站里，不能结项` }
  if (card.column !== 'building')
    return { ok: false, reason: 'not-building', message: `只能在「实现中」结项，#${card.seq} 当前不在实现中` }
  return null
}

/**
 * 把卡的来源模型解析成会话可用的 `model: ChatModelConfig`（通知兜底用）+ `ref`（新建会话用）。
 *
 * 顺序：**卡来源会话的模型**（最准）→ **全局默认** `config.models.activeModelId`。两层都拿不到
 * 真返回 null（→ `no-model`）。**绝不返回构造出来的空壳**：空壳会让 `runTurn` 以笼统的上游错误
 * 失败，用户看到的是「稍后重试」这种误导文案，而真正该做的是去设置里选模型。
 */
function resolveModel(card: BoardCard): { config: ChatModelConfig; ref: string } | null {
  const sess = card.sessionId ? getSession(card.sessionId) : undefined
  const fromSession = resolveModelRefOrNull(sess?.model)
  if (fromSession) return toConfig(fromSession)

  const fromDefault = resolveDefaultModel()
  if (fromDefault) return toConfig(fromDefault)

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
 * 主入口（`board-ipc.ts` 的 `taskboard:launch-closeout`）。
 *
 * @returns `{ ok:true, sessionId, created }` 或 `{ ok:false, reason }`。界面据 `sessionId` 切过去。
 */
export function launchCloseoutConversation(cardId: string): BoardCloseoutLaunchResult {
  const card = getCard(cardId)
  if (!card) return { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` }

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
