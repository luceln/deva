/**
 * 会话需求卡的**确认写入**（M2）：`chat:resolve-req` 的全部逻辑。
 *
 * ## 这个文件管什么
 *
 * 用户在会话里点了 B / C / D / F 四张卡上的按钮之后，把「他刚才那一下点击」变成真实的看板写入：
 *
 * | 卡 | 按钮 | 做什么 |
 * | --- | --- | --- |
 * | B `reqcard` | 创建并认领 / 不建 | `confirmCreateAndClaim` / 板上零变化 |
 * | C `reqdraft` | 确认成立 / 取消 | `confirmDraftAndClaim` / 板上零变化 |
 * | D `reqdecision` | 确认入库 / 驳回 | `setDecisionStatus(…, 'confirmed')` / `setDecisionStatus(…, 'rejected', rejectReason)`（驳回留痕） |
 * | F `reqadvance` | 确认推进 / 先不动 | `advanceCard`（逐门证据当场重评）/ 板上零变化 |
 *
 * E（`reqmove`）不在这里：它没有按钮，是「AI 已经做完了」的事后通知，不落边车也不写板。
 *
 * ## 处置完要把结果**回灌给 AI**（写进 `messages`）
 *
 * 用户事后点卡上的按钮时 AI 已不在循环里（回合早结束）。若不把结果写回对话历史，AI 下一轮
 * **完全看不到**自己那条申请被确认 / 驳回 / 先不动，可能还当它 pending 继续等。
 * 所以 `finish` / `fail` 会把结果 + 该干什么写进那条 `tool_use` 对应的 `tool_result`，AI 下一轮就读到。
 *
 * **不能新追加一条**：那条 `tool_use` 在原回合里**已经**有一条 `tool_result`（`runGatedTool` 当轮落进
 * `messages` 了）。再追加一条同 `toolUseId` 的 result，会让 OpenAI（`tool_call_id` 重复）/
 * Anthropic（`tool_use_id` 重复）直接 400。正确做法是**就地改写那条已有 result 的 `content`**
 * （语义也对：AI 先看到「已提交申请」，之后再看到「用户确认了」，是状态的推进而非二选一）。
 *
 * 文案一律**只陈述用户做了什么**，不写「用户希望 / 认为 / 按用户意见」这类推断——用户点「先不动」
 * 只是不认可，并没有给出意见，替它表态会让 AI 凭空猜该改什么。
 *
 * **回灌是延后的**（决策 E 的段 2）：本体只负责「写板 + 落边车终态」并立即返回；把结果写回
 * `messages` 交给 `chat-result-inject.ts`——空闲立即写、回合进行中入队，本轮结束 / 下轮开始前注入。
 * 所以 `finish` / `fail` 里调的是 `injectResult`，它可能只是入队。
 *
 * 边界（有意不处理）：若用户在 AI **还在循环里**时点了「先不动」，AI 那一刻可能不知道；
 * 但它再推时 `stale` 会挡住并回灌「已被改动」，故不额外补特殊逻辑。
 *
 * ## 三条贯穿全文件的规矩
 *
 * 1. **不确认的那一半默认板上零变化**。不是「差不多没变」，是**一次写入口都不调**
 *    （B 卡「不建」、C 卡「取消」、F 卡「先不动」、G 卡「取消」都如此）。
 *    **唯一例外是 D 卡「驳回」**：用户拍板「被否掉的候选和理由必须留痕」（`.deva/art/article.md:175`
 *    的「走了弯路」是一等材料），故驳回会把那条候选写成 `status:'rejected'` + `rejectReason`，一次写盘。
 *    其余不确认分支靠「早返回」保证零写板：判断为不确认时直接写边车终态 + 返回，不进入任何写入分支。
 *    反向验证的办法见 `.deva/qa/check-req-cards-m2-confirm.cjs` 的 `N-noop` 场景。
 *
 * 2. **写入前先比 stale**。卡可能已经被人拖到别的列 / 被别人转正。此时**不许按提议时的意图
 *    强行写**——那会把用户的动作变成倒退（「AI 说要推进到 planned，人已经拖到 building，
 *    用户一点，卡被降回 planned」）。这就是 stale：拒绝写入、卡片转「已过期」、**列不变**。
 *
 * 3. **失败不能只报错，边车要留下痕迹**。写入失败时卡上必须显示「未保存」而不是「已成功」，
 *    否则会出现「卡说已创建、板上没有」这种最坏的形态。所以 `error` 与终态**一次写进边车**。
 *
 * ## 为什么不在 `chat.ts` 里写这些
 *
 * `chat.ts` 已 1266 行（仓库硬线：源文件超过约 800 行新功能放新模块）。这里是一整块独立的
 * 业务判断（四种卡、四种 stale、两种失败），放进去会让那个文件同时背着「会话编排」与
 * 「看板确认写入」两件事。`chat.ts` 只留 IPC 注册那几行。
 */
import {
  BOARD_COLUMN_LABEL,
  BOARD_COLUMN_ORDER,
  effectiveCardType,
  type BoardCaller,
  type BoardCard,
  type BoardDecision
} from '../../shared/board-protocol'
import { confirmedCaller } from '../../shared/board-protocol'
import type {
  ChatResolveReqPayload,
  ReqDecision,
  ReqProposalEntry,
  ResolveReqResult
} from '../../shared/chat-protocol'
import {
  allCards,
  closeoutCard,
  confirmCreateAndClaim,
  confirmDraft,
  confirmDraftAndClaim,
  findDuplicateCard,
  getCard,
  isClosed,
  isDiscarded,
  setColumnWithNote,
  setDecisionRejectReason,
  setDecisionStatus
} from './board'
import { advanceCard } from './board-advance'
import { reflowCloseoutToMemory } from './board-closeout-memory'
import { enqueueNotice } from './background-tasks'
import { injectResult } from './chat-result-inject'
import { compacting, proposalWriting, rewinding } from './chat-locks'
import {
  queueBoardNotice,
  textAdvance,
  textAdvanceBack,
  textAdvanceHold,
  textConfirmDraft,
  textDecision,
  textDiscuss
} from './board-notice'
import { emit } from './chat-state'
import { type StoredSession, getSession, save as saveProject } from './chat-store'
import { resolveDefaultModel, resolveModelRefOrNull, type ResolvedModel } from './model-resolve'
import { sessionTitleOf } from './req-proposal'
import { commitKnowledgeWrite } from './knowledge'
import { ensureTestCheck } from './board-checks'

/**
 * `chat:resolve-req` 的回执类型与 `ReqDecision` 都定义在 `shared/chat-protocol.ts`
 * ——preload 与渲染层要用同一份，放主进程里会让它们 import 不到。
 */
export type { ReqDecision, ResolveReqResult }

/** 哪些动作算「确认」（会真的写板）。其余一律「板上零变化」。 */
const AFFIRMATIVE: ReadonlySet<ReqDecision> = new Set(['create', 'confirm', 'accept', 'advance', 'closeout'])

/**
 * 处置一条待确认请求的**唯一入口**（PC 的 `chat:resolve-req` 与手机端 `plus_resolve_req` 都调它）：
 * 结项确认前先预跑测试门（#58，`ensureTestCheck`，与 `taskboard:closeout` 同一道门），再交给 `resolveReq`
 * （锁 / 幂等 / 分派 / 回灌都在里面）。拆成两处调用会有一条漏掉测试门预跑，所以收成一个函数。
 */
export async function resolveReqWithTestGate(
  sessionId: string,
  toolUseId: string,
  decision: ReqDecision,
  payload?: ChatResolveReqPayload
): Promise<ResolveReqResult> {
  if (decision === 'closeout') {
    const entry = getSession(sessionId)?.reqproposals?.[toolUseId]
    if (entry && entry.status === 'pending' && entry.seed.kind === 'reqcloseout') await ensureTestCheck(entry.seed.cardId)
  }
  return resolveReq(sessionId, toolUseId, decision, payload)
}

/**
 * 主入口：处置一条需求卡提议。
 *
 * 顺序**不能换**（每一步都是前一步的前提）：
 *  1. 会话 / 提议存在性；
 *  2. 压缩 / 回滚中 —— 改写会话边车与回灌 tool_result 是「改写会话数据」，那两种状态正在换 `messages`，不能做；
 *     回合进行中**不拦**（卡片就是在那一轮里弹的，用户点它时回合通常还在跑，见下方判断处的说明）；
 *  3. 终态幂等（已处置过的不重复处置）；
 *  4. 按卡的种类分派（stale 比对也在各自分支里，因为「什么算过期」逐卡不同）。
 */
export function resolveReq(
  sessionId: string,
  toolUseId: string,
  decision: ReqDecision,
  payload?: ChatResolveReqPayload
): ResolveReqResult {
  const s = getSession(sessionId)
  if (!s) return { ok: false, error: 'no-session' }
  const entry = s.reqproposals?.[toolUseId]
  if (!entry) return { ok: false, error: 'no-proposal' }

  /*
   * 锁检查在**这个入口**，不下沉进看板写入（`main/services/AGENTS.md`：检查点必须在调用方）。
   *
   * 锁 L1 拆成两段（决策 E）：
   *
   * **段 1（这里，立即成功）**：写 `board.json` + 只更新这笔提议的 `status` 并落盘。守它的是下面那个
   * **窄锁** `proposalWriting`（同一会话不许并发处置），**不是** `historyLocked()`——用宽锁正是
   * 「确认卡点不动、还说在压缩」那个误报的根源：
   *
   *  · 卡片本来就是**这一轮里**弹出来的：AI 调 `board_propose_decision` → 工具返回 → 回合继续往下跑，
   *    用户这时点「确认入库」，`busySessions` 恒为真。用宽锁等于「这一轮没跑完之前这张卡一律点不动」，
   *    而报错还说是「压缩或回滚」——用户根本没在压缩。
   *  · 宽锁真正防的是「回合往 `messages` 里追加时别把数组换掉」（见 `chat-locks.ts` 的说明），
   *    而段 1 一个字都不改 `messages`。
   *
   * **段 2（回灌，可延后）**：`finish` / `fail` 把结果写回那条 `tool_result`，那才是「改写会话历史」，
   * 交给 `chat-result-inject.ts`——空闲立即写、回合进行中入队，本轮结束 / 下轮开始前统一注入。
   * 「AI 当前轮暂时看不到刚被确认」是这条拆分的既定代价（决策 E），比交错改写便宜。
   *
   * **`compacting` / `rewinding` 仍然照拦**（用户明确拍板：压缩期改写历史有真实的一致性风险，
   * 那几秒拒一下可接受）。这两个集合与段 2 的延后队列各管一段，互不替代。
   */
  if (compacting.has(sessionId) || rewinding.has(sessionId)) return { ok: false, error: 'locked' }

  /*
   * 幂等：已处置过的卡再点一次，不重复写。界面正常不会允许，但双提交 / 旧界面会。
   *
   * `reanalyze` **例外**：它本来就不是终态，而「分析中」本身就是 `pending`，重算期间再点一次
   * （用户等急了连点）必须**原样接受**——否则第二次点会回一句「已经处置过了」，看着像坏了。
   * 连点两次的代价只是 AI 收到两条通知，最坏是重算两遍，不破坏数据。
   */
  if (entry.status !== 'pending' && decision !== 'reanalyze') {
    return { ok: false, error: 'bad-action', status: entry.status, message: '这条提议已经处置过了' }
  }

  /*
   * 窄锁（段 1）：`resolveReq` 整段是同步的，所以它今天只在「同一会话的处置重入」时为真；
   * 放在幂等判断**之后**：已处置过的卡该回的是「已经处置过了」，不是「正在处置中」。
   */
  if (proposalWriting.has(sessionId))
    return { ok: false, error: 'busy', message: '这条提议正在处置中，稍后重试' }
  proposalWriting.add(sessionId)
  try {
    const caller = confirmedCaller(sessionId, toolUseId)
    const yes = AFFIRMATIVE.has(decision)

    /*
     * 通用「讨论」中间态（#240）：用户对这张卡**有疑问、想先问清楚**。
     *
     * 不是终态：**不写边车**（status 仍 `pending`）、**不改 `messages` / `tool_result`**、**不结案**。
     * 只投一条 `wake:true` 通知让 AI 接话，卡片留在停靠区可继续确认 / 驳回。
     *
     * 放在各卡分派**之前**，所以对任意卡 kind 都成立（reqcard / reqdraft / reqdecision / reqadvance /
     * reqcloseout / reqknowledge / reqresearch 全覆盖），不必每种卡各写一份。
     */
    if (decision === 'discuss') {
      /* B 卡标题不在种子里（种子只定格项目 / 会话名 / 判重 / 描述），从那次工具入参补上，便于定位。 */
      const input = toolInputOf(s, toolUseId)
      const bTitle = entry.seed.kind === 'reqcard' && typeof input.title === 'string' ? input.title : undefined
      queueBoardNotice(sessionId, { text: textDiscuss(entry.seed, payload?.note, bTitle), wake: true })
      return { ok: true, status: 'pending' }
    }

    switch (entry.seed.kind) {
      case 'reqcard':
        return resolveCreate(s, toolUseId, entry, decision, yes, caller, payload)
      case 'reqdraft':
        return resolveDraft(s, toolUseId, entry, yes, caller)
      case 'reqdecision':
        return resolveDecision(s, toolUseId, entry, yes, caller, payload)
      case 'reqadvance':
        return resolveAdvance(s, toolUseId, entry, decision, yes, caller, payload)
      case 'reqcloseout':
        return resolveCloseout(s, toolUseId, entry, decision, yes, payload)
      case 'reqknowledge':
        return resolveKnowledge(s, toolUseId, entry, decision, yes)
      case 'reqresearch':
        return resolveResearch(s, toolUseId, entry, decision, yes)
      default:
        /*
         * 走到这里说明边车里有未知 kind（不同版本混跑 / 手改坏了）。
         * 不静默成功：那会让界面收成终态而板上什么也没发生。
         */
        return { ok: false, error: 'bad-action', message: '无法识别的提议类型' }
    }
  } finally {
    proposalWriting.delete(sessionId)
  }
}

// ── 各卡 ─────────────────────────────────────────────────────────────────────

/**
 * B 卡：建卡确认。
 *
 * 「不建」→ **板上零变化**（`board_propose_create` 本来就没写盘，所以这里什么都不用撤销）。
 * 「创建并认领」→ `confirmCreateAndClaim`：正式卡 + 认领本会话，一次落盘。
 *
 * stale：**确认时重新判一次重**。理由是 B 卡从提议到确认之间可能隔了很久，期间别人可能
 * 已经建了同主题的卡；此时再建一张就是重复。命中则**不建**、回 `stale` 并带上命中卡的号，
 * 让界面提示「已有 #N」。这与文件头说的「确认时不重新判重」不冲突——那条说的是
 * **提议时**的提示（`seed.dup`）不随确认刷新；这里多的是「这段时间里又长出来一张」的新情况。
 */
function resolveCreate(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  decision: ReqDecision,
  yes: boolean,
  caller: BoardCaller,
  payload?: ChatResolveReqPayload
): ResolveReqResult {
  if (decision !== 'create' && decision !== 'dismiss') {
    return { ok: false, error: 'bad-action', message: '建卡确认卡只接受「创建并认领」或「不建」' }
  }
  const seed = entry.seed
  if (seed.kind !== 'reqcard') return { ok: false, error: 'bad-action' }
  const input = toolInputOf(s, toolUseId)

  /*
   * 用户改过的标题 / 描述：payload 带了就覆盖 AI 原值（`toolInputOf`），不带就沿用（向后兼容旧前端）。
   * B 卡的标题输入框是真的能改的——以前这里只读 `input.title`，用户改的字一个字都不外发。
   */
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const title = typeof payload?.title === 'string' ? payload.title.trim() : rawTitle
  const description =
    typeof payload?.description === 'string'
      ? payload.description
      : typeof seed.description === 'string'
        ? seed.description
        : typeof input.description === 'string'
          ? input.description
          : undefined

  if (!yes) {
    /* 「不建」：**一次写入口都不调**。板上本来就没有这张卡（工具没写盘），所以什么都不用做。
     * 回灌（只陈述事实）：告诉 AI 提议被拒，别原地干等或重复提交。B 卡是「还没建的卡」，没有 #N。 */
    return finish(s, toolUseId, 'rejected', {
      result: title
        ? `用户拒绝了这个建卡提议「${title}」，没有创建。`
        : '用户拒绝了这个建卡提议，没有创建。'
    })
  }

  /*
   * 标题空值处理：**不静默沿用旧值**。payload 明确给了 title 却清空 → 这是用户要空标题的意图，
   * 但卡必须有标题，故直接报「标题不能为空」让用户填，而不是偷偷用回 AI 原标题。
   * （若 payload 没给 title、且工具入参本就没有标题，则维持原来的「提议里没有标题」提示。）
   */
  if (!title) {
    const cleared = typeof payload?.title === 'string' && rawTitle !== ''
    return fail(
      s,
      toolUseId,
      'invalid',
      cleared ? '标题不能为空，请填写标题后再确认' : '这条提议里没有标题，建不了卡'
    )
  }

  const dup = findDuplicateCard({ title, kind: kindOf(input.kind), projectId: seed.projectId })
  if (dup) {
    const msg = dup.closed
      ? `已有 #${dup.seq}「${dup.title}」已结项，看起来是同一件事`
      : `已有 #${dup.seq}「${dup.title}」看起来是同一件事`
    /* stale **不写板**：新卡一张都不建，只把卡转成过期 + 说明。 */
    return fail(s, toolUseId, 'stale', msg, 'held')
  }

  const r = confirmCreateAndClaim(
    {
      title,
      kind: kindOf(input.kind),
      projectId: seed.projectId,
      /*
       * `creator` 是 `BoardCardCreate` 的必填项：每张卡都要能回答「谁提的」。
       * 这里填的是**确认人**（本机用户），不是 AI —— 卡是由人点确认才建出来的，
       * 记成 AI 会让人以为 AI 能自己建正式卡（那正是黑名单要拦的）。
       */
      creator: { id: 'user', name: '本机用户' },
      ...(typeof description === 'string' && description.trim() ? { description } : {})
    },
    s.id,
    caller,
    seed.sessionTitle || sessionTitleOf(s)
  )
  if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
  return finish(s, toolUseId, 'accepted')
}

/**
 * C 卡：草稿转正。
 *
 * stale：**卡已不是草稿**（别人已转正 / 用户自己在界面上点过确认）→ 不重复转正。
 * 不拦的后果是「确认成立」会把卡在 `clarified → planned` 上多推一格，用户看到卡跳了两列，
 * 无法解释是哪里来的。
 *
 * 认领与否看 `seed.claim`（缺省 true）：
 *  · `board_create` 建草稿后的 C 卡 → true：转正**并认领**给本会话（`confirmDraftAndClaim`）；
 *  · `board_propose_confirm_draft`（#239，对**已存在**草稿发起转正）→ false：**只转正不认领**
 *    （plain `confirmDraft`，不写 `claims`）。转正只代表「这张需求成立」，不代表本会话接下它。
 */
function resolveDraft(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  yes: boolean,
  caller: BoardCaller
): ResolveReqResult {
  const seed = entry.seed
  if (seed.kind !== 'reqdraft') return { ok: false, error: 'bad-action' }
  if (!yes) {
    /* 「取消」：板上零变化（草稿还是草稿，留在板上等用户处置）。
     * 回灌（只陈述事实）：告诉 AI 这次转正被取消，卡仍是草稿。
     * 通知（#24）`wake:false`：AI 不需要动，但要知道申请已被否。 */
    queueBoardNotice(s.id, {
      text: `用户取消了这个草稿转正的提议，#${seed.seq}「${seed.title}」仍是草稿`,
      wake: false
    })
    return finish(s, toolUseId, 'rejected', {
      result: `用户取消了这个草稿转正的提议，#${seed.seq}「${seed.title}」仍是草稿，没有改动。`
    })
  }

  const card = getCard(seed.cardId)
  if (!card) return fail(s, toolUseId, 'not-found', `#${seed.seq} 这张卡不在了（可能被删或被清理）`)
  if (card.draft !== true) {
    return fail(s, toolUseId, 'stale', `#${card.seq}「${card.title}」已经是正式卡了，不用再确认`, 'held')
  }

  const claim = seed.claim !== false
  const r = claim
    ? confirmDraftAndClaim(card.id, s.id, caller, seed.sessionTitle || sessionTitleOf(s))
    : confirmDraft(card.id, caller)
  if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
  /* 通知（#24）：`wake:true` —— 草稿成了正式卡，AI 该按正式卡口径继续做。 */
  queueBoardNotice(s.id, { text: textConfirmDraft(card), wake: true })
  return finish(s, toolUseId, 'accepted', { cardId: card.id })
}

/**
 * D 卡：决策入库。
 *
 * ## 这里**不是**再 `addDecision` 一条
 *
 * `board_propose_decision` 在提议时就已经把决策写进 `card.decisions[]`（`status: 'proposed'`），
 * 那是工具的既有行为（与 `board_create` 建草稿同理，见方案 §10 的裁定）。确认做的是
 * **把那条已存在的候选升为 `confirmed`**，不是追加第二条——追加会让同一件事在卡上出现两遍：
 * 一条「待确认」、一条「已确认」，读起来像被定了两次。
 *
 * （`.deva/qa/check-req-cards-m2-confirm.cjs` 的 D 场景是按「`decisions` 多一条」写的，
 * 那是直接调 `addDecision` 的**能力**断言，与本入口的语义不冲突：本入口调的是
 * `setDecisionStatus`。差异已上报。）
 *
 * stale：那条候选已经不在了（被人删了）→ 不写，回 `not-found`。
 * 它已经是 `confirmed` → 幂等成功（不重复改）。
 */
function resolveDecision(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  yes: boolean,
  caller: BoardCaller,
  payload?: ChatResolveReqPayload
): ResolveReqResult {
  const seed = entry.seed
  if (seed.kind !== 'reqdecision') return { ok: false, error: 'bad-action' }

  const input = toolInputOf(s, toolUseId)
  const conclusion = typeof input.conclusion === 'string' ? input.conclusion.trim() : ''
  const card = getCard(seed.cardId)

  /*
   * 定位那条候选：**优先按种子里的 `decisionId`**（`board_propose_decision` 落盘时铸的 id），
   * 缺它（旧边车）才回落按 `conclusion` 文本匹配。
   *
   * 回落规则（旧边车）：**只在「待确认（proposed）」候选里找**，且**命中恰好 1 条才用**。
   *  - 0 条 → `{}`（调用方按「候选不在了」报 stale）。
   *  - ≥2 条 → `{ ambiguous: N }`（调用方**明确报错**，不再「取末条」）。
   *
   * 为什么不再「取末条」：同卡两条结论文字完全相同时，取末条会**静默认错条目**（改错决策、
   * 把回灌说成另一条被驳回了）。宁可报错让用户回卡片详情处理，也不猜——猜错的代价是对着
   * 一条无关的决策写了「已驳回」。
   */
  const locateTarget = (
    c: BoardCard
  ): {
    decision?: BoardDecision
    present?: BoardDecision
    ambiguous?: { count: number; source: 'proposed' | 'other'; statuses: BoardDecision['status'][] }
  } => {
    if (seed.decisionId) {
      const byId = (c.decisions ?? []).find((d) => d.id === seed.decisionId)
      if (byId) return { decision: byId }
    }
    const matches = (c.decisions ?? []).filter((d) => (d.conclusion ?? '').trim() === conclusion)
    const proposed = matches.filter((d) => d.status === 'proposed')
    if (proposed.length === 1) return { decision: proposed[0] }
    /*
     * 两种「歧义」要分开：`proposed` 多条（用户确实能找到那些待确认候选）与
     * 非 proposed 多条（候选都在、但都不是待确认状态）。二者文案不同——共用一句
     * 「N 条待确认候选」会让用户在卡里一条都找不到，事实不符。
     */
    if (proposed.length >= 2) {
      return { ambiguous: { count: proposed.length, source: 'proposed', statuses: proposed.map((d) => d.status) } }
    }
    /*
     * 待确认里没有 → 区分「真的不在」与「在、但已不是待确认」（已被驳回 / 已确认 / 已失效）。
     * 后者不能报「不在卡上」（事实不符），且用户这次带来的新驳回理由不能让它在静默里丢掉；
     * 由调用方按状态分流（rejected 只补理由、confirmed/superseded 明确说无法驳回/确认）。
     * 多条非 proposed 同结论同样按 ambiguous 报错——不猜条目，但要带上它们各自的真实状态。
     */
    if (matches.length === 0) return {}
    if (matches.length === 1) return { present: matches[0] }
    return { ambiguous: { count: matches.length, source: 'other', statuses: matches.map((d) => d.status) } }
  }

  if (!yes) {
    /*
     * 「驳回」：**板上留痕**（有意打破「不确认那半边零变化」——见文件头规矩 1 的例外）。
     *
     * 用户拍板：被否掉的候选和理由必须留痕（`.deva/art/article.md:175`「走了弯路」材料）。
     * 做法：把那条候选写成 `status:'rejected'` + 用户填的 `rejectReason`（可空=未说明），一次写盘。
     * `conclusion`（原候选原文）/ `reason`（AI 原理由原样）/ `scope` / `stage` / `createdAt` 都不动，
     * `decidedBy` 由 `setDecisionStatus` 记为 `'user'`。
     *
     * 边界：卡已删 / 候选已不在 / 候选已 confirmed 时**不写板**（无从写或不该覆盖），仍把边车标
     * rejected 并回灌事实——避免「界面收终态、板上留下半截」。
     *
     * 回灌（只陈述事实 / 通知 `wake:true`）：用户做了「驳回」这个决定，AI 该知道别再按这条候选往下做。
     */
    const rejectReason = typeof payload?.rejectReason === 'string' ? payload.rejectReason : ''
    const located = card ? locateTarget(card) : {}
    /* 回落命中多条：**明确报错、不猜**（见 `locateTarget` 的说明）。卡已删时无此说，走下面的「卡不在」。 */
    if (located.ambiguous) return fail(s, toolUseId, 'invalid', ambiguousMessage(located.ambiguous, '驳回'))
    const target = located.decision
    let result: string
    if (!card) {
      result = `用户驳回了这个决策候选。#${seed.seq}「${seed.cardTitle}」（该卡已不在看板上，未在板上留痕）。`
    } else if (located.present) {
      /* 在卡上、但已不是待确认：按状态给准确事实；已驳回且带了新理由 → 只补理由（不丢用户刚打的字）。 */
      const p = located.present
      if (p.status === 'rejected') {
        if (rejectReason.trim()) {
          const r = setDecisionRejectReason(card.id, p.id, rejectReason, caller)
          if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
          result = `用户再次驳回了这个决策候选，它此前已「已驳回」，已更新驳回理由。#${seed.seq}「${seed.cardTitle}」。`
        } else {
          result = `用户再次驳回了这个决策候选，它此前已「已驳回」（未填新理由，未改板）。#${seed.seq}「${seed.cardTitle}」。`
        }
      } else if (p.status === 'confirmed') {
        result = `用户要驳回这个决策候选，但它已「已确认」，无法驳回（未改板）。#${seed.seq}「${seed.cardTitle}」。`
      } else if (p.status === 'superseded') {
        result = `用户要驳回这个决策候选，但它已「已失效」，无法驳回（未改板）。#${seed.seq}「${seed.cardTitle}」。`
      } else {
        result = `用户要驳回这个决策候选，但它当前不是「待确认」，未改板。#${seed.seq}「${seed.cardTitle}」。`
      }
    } else if (!target) {
      result = `用户驳回了这个决策候选。#${seed.seq}「${seed.cardTitle}」（那条候选已不在卡上，未改板）。`
    } else if (target.status === 'confirmed') {
      result = `用户驳回了这个决策候选，但它已「已确认」，未改板。#${seed.seq}「${seed.cardTitle}」。`
    } else if (target.status === 'superseded') {
      result = `用户驳回了这个决策候选，但它已「已失效」，未改板。#${seed.seq}「${seed.cardTitle}」。`
    } else if (target.status === 'rejected') {
      /* 已是驳回（重复驳回 / 板上已驳回但边车还待定）：带了新理由才补写，避免把已有理由清掉。 */
      if (rejectReason.trim()) {
        const r = setDecisionStatus(card.id, target.id, { status: 'rejected', rejectReason }, caller)
        if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
      }
      result = `用户再次驳回了这个决策候选，板上已是「已驳回」。#${seed.seq}「${seed.cardTitle}」。`
    } else {
      /* proposed：真正首次驳回，写板留痕。 */
      const r = setDecisionStatus(card.id, target.id, { status: 'rejected', rejectReason }, caller)
      if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
      result = `用户驳回了这个决策候选，已在板上标记「已驳回」。#${seed.seq}「${seed.cardTitle}」。`
    }
    queueBoardNotice(s.id, {
      text: textDecision({ seq: seed.seq, title: seed.cardTitle }, false, seed.conclusion),
      wake: true
    })
    return finish(s, toolUseId, 'rejected', { result })
  }

  if (!card) return fail(s, toolUseId, 'not-found', `#${seed.seq} 这张卡不在了`)

  const located = locateTarget(card)
  /* 回落命中多条：**明确报错、不猜**（同驳回分支，见 `locateTarget` 说明）。 */
  if (located.ambiguous) return fail(s, toolUseId, 'invalid', ambiguousMessage(located.ambiguous, '确认'))
  const target = located.decision
  if (!target) {
    if (located.present) {
      const p = located.present
      /* 同一决策已经确认过：幂等成功（回落路径也让用户拿到这个结果，别用 stale 误导）。 */
      if (p.status === 'confirmed') return finish(s, toolUseId, 'accepted', { cardId: card.id })
      return fail(
        s,
        toolUseId,
        'invalid',
        `这条决策候选已是「${decisionStatusLabel(p.status)}」，无法确认（未改板）。`
      )
    }
    return fail(s, toolUseId, 'stale', `#${card.seq} 上没有找到这条决策候选（可能已被删除）`, 'held')
  }
  if (target.status === 'confirmed') {
    /* 已经是 confirmed：幂等成功，不重复写。 */
    return finish(s, toolUseId, 'accepted', { cardId: card.id })
  }

  /*
   * 用户改了结论再确认（D 卡的结论输入框）：payload 带了 `conclusion`（非空）就覆盖那条决策的
   * `conclusion`，**随确认一次写盘**（无中间态）。
   *
   * - 空串 = 用户清空了结论 → 结论必填，直接报「结论不能为空」，**不静默沿用旧值**。
   * - 注意：这里**不改用于定位的文本**。`locateTarget` 按的是工具入参里的**原结论**（与板上记录一致），
   *   若拿改后的文字去匹配反而会找不到——尤其是旧边车无 `decisionId`、只能按文本回落的场景。
   *   新提议有 `decisionId` 直接按 id 命中；旧边车回落仍然命中，因为板上的结论此刻还是 AI 原名。
   *   真命不中（候选被删 / 已被别的流程改成非 proposed）时，`locateTarget` 返回空、上面已 `stale` 报错，
   *   绝不静默改错条目。
   */
  let editedConclusion: string | undefined
  if (typeof payload?.conclusion === 'string') {
    const c = payload.conclusion.trim()
    if (!c) return fail(s, toolUseId, 'invalid', '结论不能为空，请填写结论后再确认')
    editedConclusion = c
  }
  const finalConclusion = editedConclusion ?? target.conclusion

  const r = setDecisionStatus(
    card.id,
    target.id,
    {
      status: 'confirmed',
      ...(editedConclusion ? { conclusion: editedConclusion } : {}),
      /*
       * 第三选项「仅采纳新的」：`payload.replace === false` 时**不**把旧结论标失效。
       * 只把 `false` 透传，`undefined` 不进对象——`undefined` 在这里有语义（「没表态 = 照旧取代」），
       * 显式塞个 undefined 进去会让「用户没选择」和「用户选了 false」在日志里长得一样。
       */
      ...(payload?.replace === false ? { replace: false } : {})
    },
    caller
  )
  if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)
  /* 通知（#24）：`wake:true` —— 决策入库是真变化，AI 该按已定结论继续做。 */
  queueBoardNotice(s.id, { text: textDecision(card, true, finalConclusion || target.conclusion), wake: true })
  return finish(s, toolUseId, 'accepted', { cardId: card.id })
}

/**
 * F 卡：列推进。
 *
 * ## stale 的核心防线（这一条最要紧）
 *
 * 提议时记了 `seed.from`（当时的列）。确认时卡可能已经被拖到别的列：
 *
 *  - 人已经把它拖到**更前面**（`building`），而 AI 提议推到 `planned` → 若照点照写，
 *    卡被**降回** planned。用户看到「我明明拖过去了，点个确认又回来了」；
 *  - 人已经把它拖**回去**了 → 写下去是替用户否决了他自己的动作。
 *
 * 两种都拒（不区分方向）：判据是「还是不是提议时那一列」，不是「新列是否更靠前」。
 * 只判「不许倒退」是不够的——用户往回拖也是他自己的决定，AI 的旧提议不该覆盖它。
 *
 * **stale 时绝不写板**：`advanceCard` 一次都不调，所以列不可能变。
 *
 * ## 确认时重新评估（#51）
 *
 * `seed.gates` 只是提议时刻的快照，**不能当通过依据**。确认时由 `advanceCard` 对当前卡重新
 * 评估逐列证据，不齐就拒绝、板上零变化、卡回 `held` 并回灌 AI。目标列可被 `payload.target`
 * 改选成**任意与起始列不同的工作流列**（含更早的列 = 回退）：向前走上面的推进门，回退按既有
 * `setColumn` 落盘（门是给推进用的，回退不过门）；不传沿用 `seed.to`。
 */
function resolveAdvance(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  decision: ReqDecision,
  yes: boolean,
  caller: BoardCaller,
  payload?: ChatResolveReqPayload
): ResolveReqResult {
  if (decision !== 'advance' && decision !== 'hold') {
    return { ok: false, error: 'bad-action', message: '推进确认卡只接受「确认推进」或「先不动」' }
  }
  const seed = entry.seed
  if (seed.kind !== 'reqadvance') return { ok: false, error: 'bad-action' }
  if (!yes) {
    /* 「先不动」：板上零变化。
     * 回灌（只陈述事实 + 列没动）：用户点「先不动」**没有给任何意见**，故只写他做了什么，
     * **不要**写「按用户意见修改」——AI 没意见可依，会凭空猜该改什么。
     *
     * 通知（#24）：`wake:false` —— 用户只是点了「先不动」，不需要 AI 立刻动；
     * 但这件事得让它知道，否则下一轮还以为申请在等。 */
    queueBoardNotice(s.id, {
      text: textAdvanceHold({ seq: seed.seq ?? 0, title: seed.title ?? '' }, seed.from),
      wake: false
    })
    return finish(s, toolUseId, 'held', {
      result: `用户暂不认可这次推进，${cardRef(seed)} 仍停在「${colLabel(seed.from)}」，没有移动。`
    })
  }

  const card = getCard(seed.cardId)
  if (!card) return fail(s, toolUseId, 'not-found', `#${seed.seq ?? '?'} 这张卡不在了`)

  /*
   * **stale 比对**：`seed.from` 是提议那一刻的列，`card.column` 是现在。
   * 不等就是「这段时间里有人动过它」→ 拒绝，并把当前列告诉他（「请重新看」要给出看什么）。
   */
  if (card.column !== seed.from) {
    const now = colLabel(card.column)
    const was = colLabel(seed.from)
    return fail(
      s,
      toolUseId,
      'stale',
      `#${card.seq}「${card.title}」已被改动（现在在「${now}」，提议时在「${was}」），没有推进，请重新看`,
      'held',
      /* stale 也回灌（只陈述事实）：AI 以为申请还在，实际卡已被别处推掉，需要知道，否则会一直等。 */
      `这次推进没有执行：#${card.seq}「${card.title}」在此期间已被改动（现在在「${now}」，提议时在「${was}」）。`
    )
  }

  /*
   * 目标列：payload.target 可改选（#51），不传沿用提议快照的 `seed.to`。
   * **任意与起始列不同的工作流列都接受**（四列链内，含更早的列 = 回退）：用户要能把卡退回更早的列。
   * 同列不是「移动」、`cancel` 不在链上，都不接受。
   */
  let target: 'clarify' | 'clarified' | 'planned' | 'building' = seed.to
  if (payload?.target !== undefined) {
    const fromIdx = BOARD_COLUMN_ORDER.indexOf(seed.from)
    const toIdx = BOARD_COLUMN_ORDER.indexOf(payload.target)
    if (toIdx < 0 || fromIdx < 0 || toIdx === fromIdx) {
      return fail(
        s,
        toolUseId,
        'invalid',
        `目标列「${String(payload.target)}」不可用：它不是合法的列，或与提议起始列「${colLabel(seed.from)}」相同，没有移动`,
        'held',
        `这次操作没有执行：#${card.seq}「${card.title}」仍在「${colLabel(card.column)}」，因为所选目标列不可用。`
      )
    }
    target = payload.target
  }
  /* 方向（相对卡的当前列；上面的 stale 检查已保证 `card.column === seed.from`）：
   * `> 当前列` 是向前（推得少一点也算向前，过推进门、无回退留痕）；`< 当前列` 才是回退。 */
  const forward = BOARD_COLUMN_ORDER.indexOf(target) > BOARD_COLUMN_ORDER.indexOf(seed.from)
  /* 回退可选原因（`payload.reason`）：不填也能退，留痕里写「未填原因」。向前推进忽略它。 */
  const backReason = typeof payload?.reason === 'string' ? payload.reason.trim() : ''
  /*
   * 写入按方向分流，两条都是既有实现（不新造移动逻辑）：
   *  · 向前 → `advanceCard`（#51）：以 `confirmed` 身份调用（用户在确认卡上拍板，等同本人决定），
   *    且**逐列硬证据当场重新评估**（不信任 `seed.gates` 快照）。证据不齐 → 整体拒绝目标列、
   *    板上零变化、卡回 `held` 并回灌 AI。
   *  · 回退 → `setColumnWithNote`（既有退回 + 留痕写入）：门是给「往前走」用的，回退不过门、
   *    也不回刷里程碑（只有 `advanceCard` 向前推进才追加经过列里程碑）。留痕写一条系统评论
   *    （`systemNote: 'rollback'`）：AI 下一轮 `board_get` 读卡能看到「人把它退回到哪、原因是什么」，
   *    不会看到门满足就再推回来拉锯。`dragged` 由它传 false：这是用户确认，不是拖动。
   */
  const backNote = {
    authorId: caller.id,
    authorName: caller.name,
    /*
     * 留痕正文就是给 AI 下一轮到卡上的指令：说了原因就原样记下来并让它据此重新确认；
     * 没说明原因则提示它**先问用户**（决策 / 方案 / 需求哪一样要改），别直接重推同一格。
     * 这两句只写在这一条评论里（`board_get` 读卡就能看到），不在 BOARD_GUIDE 再抄一份。
     */
    body: backReason
      ? `**确认回退**：用户把这张卡从「${colLabel(seed.from)}」退回「${colLabel(target)}」，原因：${backReason}` +
        `\n请据此重新确认（决策 / 方案 / 需求），不要照旧再推一次。`
      : `**确认回退**：用户把这张卡从「${colLabel(seed.from)}」退回「${colLabel(target)}」，未说明原因。` +
        `\n请先问用户：是决策有问题、方案有问题，还是需求要补充？别直接重推。`
  }
  const r = forward
    ? advanceCard(card.id, target, caller, { reason: seed.basis })
    : setColumnWithNote(card.id, target, backNote, caller)
  if (!r.ok) {
    /*
     * write-failed 保持 pending（环境问题，用户修好后还能再点）；
     * 其余（证据失效 / 归类卡 / 目标列不合法）转 held 并回灌 AI，说明卡仍在哪一列。
     */
    if (r.reason === 'write-failed') return fail(s, toolUseId, r.reason, r.message)
    const blocked = forward
      ? `这次推进没有执行：#${card.seq}「${card.title}」仍在「${colLabel(card.column)}」——推进门没有通过。` +
        (r.message ? `\n${r.message}` : '')
      : `这次回退没有执行：#${card.seq}「${card.title}」仍在「${colLabel(card.column)}」。` +
        (r.message ? `\n${r.message}` : '')
    return fail(s, toolUseId, r.reason ?? 'invalid', r.message, 'held', blocked)
  }
  if (target !== seed.to && s.reqproposals?.[toolUseId]) {
    /* 换目标列且真的推成功后才把边车种子同步成实际目标，历史卡终态不至于显示旧目标。 */
    s.reqproposals = {
      ...s.reqproposals,
      [toolUseId]: { ...entry, seed: { ...seed, to: target } }
    }
  }
  /*
   * 通知（#24）：`wake:true` —— 推进是真变化，AI 该知道并把后续（里程碑 / 提交 / 工作项）跟上。
   * 只在写盘成功后发：被 stale / 证据门 / 写失败拦下时板上没变，发出去反而误导。
   */
  queueBoardNotice(s.id, {
    text: forward ? textAdvance(card, seed.from, target) : textAdvanceBack(card, seed.from, target),
    wake: true
  })
  return finish(s, toolUseId, 'done', {
    cardId: card.id,
    /* 回灌（只陈述事实）：告诉 AI 列真的变了（从 seed.from 到实际确认的 target，按方向措辞）。 */
    result: forward
      ? `用户确认了推进，#${card.seq}「${card.title}」已从「${colLabel(seed.from)}」移到「${colLabel(target)}」。`
      : `用户确认了回退，#${card.seq}「${card.title}」已从「${colLabel(seed.from)}」退回到「${colLabel(target)}」。`
  })
}

/**
 * G 卡：结项提议。
 *
 * ## 确认（`closeout`）
 *
 * 用**用户编辑后的终稿**（`payload.groups`）拼成 `\n` 分隔的四组字符串，调 `closeoutCard` 落盘；
 * payload 取不到才回落到种子里的提议快照（`seed.groups`）。
 *
 * stale 比对沿用 F 卡口径：`seed.column`（提议时刻的列）vs `card.column`。结项只允许在 `building`，
 * 卡在此期间被人拖离 building → 拒绝、卡转「已过期」、**板上零变化**（`closeoutCard` 一次都不调）。
 *
 * 成功后 `reflowCloseoutToMemory(结果卡)`（**不 await**，同 `board-ipc.ts:298` 口径）：把
 * improve1/2 回流成项目记忆——B 优先（会话里的 AI 自己写）、A 回退（主进程写）。
 *
 * ## 不确认（`cancel`）
 *
 * 板上零变化（`board_propose_closeout` 本来就没写盘）。回灌一句**只陈述事实**：结项被取消、卡仍是原样。
 */
function resolveCloseout(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  decision: ReqDecision,
  yes: boolean,
  payload: ChatResolveReqPayload | undefined
): ResolveReqResult {
  if (decision === 'reanalyze') return reanalyzeCloseout(s, toolUseId, entry)
  if (decision !== 'closeout' && decision !== 'cancel') {
    return { ok: false, error: 'bad-action', message: '结项卡只接受「确认入库」「取消」或「重新分析」' }
  }
  const seed = entry.seed
  if (seed.kind !== 'reqcloseout') return { ok: false, error: 'bad-action' }

  if (!yes) {
    /* 「取消」：板上零变化（工具没写盘）。
     * 回灌（只陈述事实）：告诉 AI 这次结项被取消，卡没有改动。终态落 `held`（卡片显示「已取消」，
     * 同 F 卡「先不动」的 `held`；`accepted` 留给确认入库的「已结项」）。 */
    return finish(s, toolUseId, 'held', {
      result: `用户取消了这个结项提议，#${seed.seq}「${seed.title}」没有结项。`
    })
  }

  const card = getCard(seed.cardId)
  if (!card) return fail(s, toolUseId, 'not-found', `#${seed.seq} 这张卡不在了（可能被删或被清理）`)

  /* stale：卡已不在提议时的列（结项只允许在 building）→ 不写，转过期。 */
  if (card.column !== seed.column) {
    const now = colLabel(card.column)
    return fail(
      s,
      toolUseId,
      'stale',
      `#${card.seq}「${card.title}」已被改动（现在在「${now}」，提议时在「${colLabel(seed.column)}」），没有结项，请重新看`,
      'held',
      `这次结项没有执行：#${card.seq}「${card.title}」在此期间已被改动（现在在「${now}」）。`
    )
  }

  /* 终稿：优先用户编辑后的 payload，取不到回落种子快照。数组 → `\n` 分隔（`closeoutCard` 收字符串）。 */
  const g = payload?.groups ?? seed.groups
  const join = (arr: string[] | undefined): string =>
    (arr ?? [])
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim())
      .filter(Boolean)
      .join('\n')
  const values = {
    stable1: join(g.stable1),
    stable2: join(g.stable2),
    improve1: join(g.improve1),
    improve2: join(g.improve2)
  }

  /*
   * 恢复旧结项屏 parity：**四组全空不许入库**。
   *
   * 旧全屏编辑页靠 `missingCloseoutFields` 拦这一步（该文件已删、现在零引用）。少了它，降级手填态下
   * 用户把四组留空点「确认入库」，就会落一张四组全空的「已结项」卡、卡随即移出在看板——用户看不出
   * 是空着结的，事后也补不回来。这里回一条人话，**不写板**（`closeoutCard` 一次都不调）。
   */
  if (!values.stable1 && !values.stable2 && !values.improve1 && !values.improve2)
    return fail(s, toolUseId, 'empty-closeout', '至少填写一组结项内容再入库')

  const r = closeoutCard(card.id, values)
  if (!r.ok) return fail(s, toolUseId, r.reason ?? 'write-failed', r.message)

  /*
   * 记忆回流：`closeoutCard` 落盘成功后。**不 await**——它内部 B 只是入队（同步、极快），
   * A 是后台异步；结项已经成功，不该被记忆写入阻塞或拖垮。同 `board-ipc.ts:298`。
   */
  void reflowCloseoutToMemory(r.card)

  return finish(s, toolUseId, 'done', {
    cardId: card.id,
    /* 回灌（只陈述事实）：告诉 AI 结项已落盘。 */
    result: `用户确认了结项，#${card.seq}「${card.title}」已结项。`
  })
}

/**
 * `reanalyze`：**同一张卡原地重算**四组候选（用户 2026-12 拍板，取代最初「旧卡转已被取代 + 新开一张」的方案）。
 *
 * ## 三件事，顺序有讲究
 *
 * 1. **把这张提议打回「分析中」**：边车留在原 `toolUseId` 上重置——`status: 'pending'`、四组清空、
 *    清 `error`、写 `refresh: <本卡 toolUseId>`。**不新增条目**，故 `chat-display` 重建出来仍只有一块
 *    （不会出现「旧块 + 新块」两份内容）。
 * 2. **不写板**：全程不碰 `board.json`（`board_propose_closeout` 本来就不写盘）。这里连 `closeoutCard`
 *    都不调——这是与「确认入库」最本质的区别。
 * 3. **投一条 wake 通知**让本会话 AI 重跑（`enqueueNotice → wakeForNotices → runTurn`）。
 *    零自拼请求：通知只是把「用户点了重新分析」这件事告诉 AI，由它在正常回合里读卡、出新的四组。
 *
 * ## 为什么「打回分析中」要写进边车而不是留给前端
 *
 * 前端靠**重载会话**把这一块换成新的（与后台回合结束时同一条路径）：重载拿到的是
 * `chat-display` 按边车重建的块。边车不改，重载回来还是旧内容——「分析中」这态根本显示不出来。
 *
 * ## 为什么先存盘再投通知
 *
 * `enqueueNotice` 在会话空闲时会**立刻**起一轮（同步走到 `saveProject`）。若这条边车的重置还没落盘，
 * 新一轮落盘时会把内存里被旧数据覆盖过的 `reqproposals` 写回去，`refresh` 指针就丢了，
 * 回填也就不会发生。故本函数自己先 `saveProject` 一次，再投通知。
 *
 * ## 回执
 *
 * 返回 `status: 'pending'`（不是终态）——前端据此知「这一下成功了、卡进入分析中」，
 * 而**不要**把它当成 done/held 收掉（`ReqCloseoutCard` 的终态收窄只认 done/held，天然不受影响）。
 */
function reanalyzeCloseout(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry
): ResolveReqResult {
  const seed = entry.seed
  if (seed.kind !== 'reqcloseout') return { ok: false, error: 'bad-action' }

  /*
   * 卡不在了 / 已结项 / 进了回收站 / 已不在实现中 → 重算没有意义（AI 那边 `board_propose_closeout`
   * 也会以同样理由拒绝）。这里先拦一次，免得白跑一轮模型、白花一次上下文。
   */
  const card = getCard(seed.cardId)
  if (!card) return fail(s, toolUseId, 'not-found', `#${seed.seq} 这张卡不在了（可能被删或被清理）`)
  if (isClosed(card))
    return fail(s, toolUseId, 'closed', `#${card.seq}「${card.title}」已经结项过了，不需要重新分析`)
  if (isDiscarded(card))
    return fail(s, toolUseId, 'discarded', `#${card.seq}「${card.title}」在回收站里，不能重新分析`)
  const isCategory =
    effectiveCardType(card, allCards().some((c) => c.parentId === card.id)) === 'category'
  if (!isCategory && card.column !== 'building')
    return fail(
      s,
      toolUseId,
      'not-building',
      `只能在「实现中」重新分析，#${card.seq} 当前不在实现中`
    )

  /*
   * 起轮前先确认**有可用模型**：没有就不进入「分析中」——否则投不了通知，卡会永远停在分析中转圈。
   * 与 `board-closeout-launch.ts` 的 no-model 口径一致：`resolveModelRefOrNull(s.model) ?? resolveDefaultModel()`
   * 双 null 时直接回一条人话，**不改边车状态**（四组原样留着，用户配好模型后可以再点）。解析一次，透传给通知。
   */
  const fromSession = resolveModelRefOrNull(s.model)
  const model = fromSession ?? resolveDefaultModel()
  if (!model)
    return { ok: false, error: 'no-model', message: '没有可用模型，无法重新分析——请先在设置里选一个模型' }
  /*
   * **会话存的模型若已失效，写回可用模型**（与 `board-closeout-launch.ts` 的 Bug1 同源）：
   * `runTurn` 轮前体检只读 `session.model`，不可用就直接抛——那会让这一轮立刻失败、卡永远停在「分析中」。
   * 这里把兜底解析到的 `model` 写回会话，`saveProject` 在下面统一落盘。
   */
  if (!fromSession && s.model) s.model = `${model.providerId}:${model.model}`

  /* ① 打回「分析中」：同一 toolUseId 上重置，不新增条目。 */
  if (s.reqproposals?.[toolUseId]) {
    s.reqproposals = {
      ...s.reqproposals,
      [toolUseId]: {
        status: 'pending',
        seed: { ...seed, groups: { stable1: [], stable2: [], improve1: [], improve2: [] } },
        refresh: toolUseId
      }
    }
  }
  /* ② 不写板、不回灌：AI 不在循环里（回合早结束），没有 tool_result 可写；它会被通知叫起来。 */
  saveProject(s.id)
  emit('', s.id, { type: 'card_resolved', card: 'req', toolUseId, status: 'pending' })

  /* ③ 投通知 → 会话重跑一轮（零自拼）。模型上面已确认非空，不会有空壳。 */
  notifyReanalyze(s, card, model)

  return { ok: true, status: 'pending' }
}

/**
 * 给会话投「重新分析」通知。`wake: true` → 空闲时立刻起一轮；忙则由 `wakeForNotices` 在收尾时补起。
 *
 * `model` 由调用方 `reanalyzeCloseout` 先确认非空再传入（无模型时压根不会走到这里），
 * 所以这里**不再构造空壳**——空壳会让起轮在 upstream 才失败、给用户笼统的上游报错。
 *
 * 正文**只陈述事实 + 给下一步**，不替用户表态（记忆 m_6bce97f4）：用户点的是「重新分析」，
 * 没说原来那四组哪里不对。
 */
function notifyReanalyze(s: StoredSession, card: BoardCard, model: ResolvedModel): void {
  enqueueNotice(s.id, {
    toolUseId: `board-reanalyze-${card.id}-${Date.now()}`,
    headline: `重新分析结项：#${card.seq} ${card.title}`,
    body: [
      `用户点了 #${card.seq}「${card.title}」结项卡上的「重新分析」，这张卡现在是「分析中」。`,
      '',
      '请重新拟一遍四组结项内容，替换掉原来那张结项卡里的内容（**不要新建第二张卡**）：',
      `1. 先 \`board_get\` 读这张卡（${card.id}）的完整留痕：描述、决策（含被否方案与理由）、提交、验收、评论。`,
      '2. 据此拟四组：`stable1`（定下来的事实）/ `stable2`（值得沉淀的做法）/',
      '   `improve1`（下次该照做的经验）/ `improve2`（下次该避免的弯路），每组 1–5 条、一条一句。',
      `3. 调 \`board_propose_closeout\`（cardId=${card.id}，groups=四组）——结果会回填到原来那张卡上。`,
      '',
      '**不要自己写板**：用户点「确认入库」才会真的结项。'
    ].join('\n'),
    wake: true,
    model: {
      adapter: model.adapter,
      providerId: model.providerId,
      baseURL: model.baseURL,
      model: model.model
    }
  })
}

// ── 知识模块两种卡（#106） ────────────────────────────────────────────────────

/**
 * H 卡：知识入库确认（#106）。
 *
 *  - 「确认入库」（`accept`）→ `commitKnowledgeWrite` 写 `~/.deva-plus/knowledge/items.json`：
 *    新增时**重新判一次重**（同 B 卡，提议到确认之间可能隔了很久）、更新时按 `baseVersion` 做
 *    乐观锁；撞了回 `stale`（落 `held` + 回灌），不覆盖。`unreadable` 拒绝写入（`write-failed`，
 *    卡留在 `pending`，修好文件后可以再点）。
 *  - 「取消」（`cancel`）→ 知识库零变化。
 */
function resolveKnowledge(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  decision: ReqDecision,
  yes: boolean
): ResolveReqResult {
  if (decision !== 'accept' && decision !== 'cancel') {
    return { ok: false, error: 'bad-action', message: '知识入库卡只接受「确认入库」或「取消」' }
  }
  const seed = entry.seed
  if (seed.kind !== 'reqknowledge') return { ok: false, error: 'bad-action' }
  if (!yes) {
    return finish(s, toolUseId, 'rejected', {
      result: `用户取消了这个知识入库提议「${seed.title}」，没有写入知识库。`
    })
  }
  const r = commitKnowledgeWrite(seed)
  if (!r.ok) {
    if (r.reason === 'stale') {
      return fail(
        s,
        toolUseId,
        'stale',
        r.message,
        'held',
        `用户点了「确认入库」，但这条知识已经过期：${r.message}`
      )
    }
    if (r.reason === 'not-found') return fail(s, toolUseId, 'not-found', r.message)
    return fail(s, toolUseId, 'write-failed', r.message)
  }
  return finish(s, toolUseId, 'accepted', {
    result: `用户确认了知识入库，已写入知识库：${r.item.title}（${r.item.id}）。`
  })
}

/**
 * I 卡：联网调研确认（#106；#144 起档 2 默认自动联网，本卡只留给设置关闭 / 付费 / 登录 /
 * 内部数据外发 / 超预算深度调研等保留场景）。
 *
 *  - 「同意联网」（`accept`）→ 回灌让 AI 下一轮带 `networkApproved: true` 再调 `knowledge_brief`
 *    （本卡自己不触网、不写盘）；
 *  - 「取消」（`cancel`）→ 不联网；同一 query 最近一次边车是 rejected 时，自动模式不再联网，
 *    由 handler 把「未做网络调研（用户未同意）」写进 `gaps`。
 */
function resolveResearch(
  s: StoredSession,
  toolUseId: string,
  entry: ReqProposalEntry,
  decision: ReqDecision,
  yes: boolean
): ResolveReqResult {
  if (decision !== 'accept' && decision !== 'cancel') {
    return { ok: false, error: 'bad-action', message: '联网调研确认卡只接受「同意联网」或「取消」' }
  }
  const seed = entry.seed
  if (seed.kind !== 'reqresearch') return { ok: false, error: 'bad-action' }
  if (!yes) {
    return finish(s, toolUseId, 'rejected', {
      result: `用户未同意联网调研（「${seed.query}」）：未做网络调研（用户未同意）。`
    })
  }
  return finish(s, toolUseId, 'accepted', {
    result:
      `用户同意联网调研（「${seed.query}」）。请调用 knowledge_brief（query: ${JSON.stringify(seed.query)}，` +
      `networkApproved: true）继续。`
  })
}

// ── 收尾 ─────────────────────────────────────────────────────────────────────

/**
 * 落定边车终态 + **回灌结果给 AI** + 存盘 + 返回。**所有成功路径都走这里**，只有一处实现。
 *
 * `opts.cardId` 只在「真的落了一张卡」时给（B/C/D 的 accepted），让重开对话时卡片上的
 * 「查看卡片」还能跳过去。
 * `opts.result` 是回灌进 `messages` 的 tool_result 正文（只陈述用户做了什么）。不给 = 不回灌
 * （B/C/D 的「采纳」类终点：卡已建好 / 已转正 / 决策已入库，AI 无需据此再做什么，无需打扰）。
 */
function finish(
  s: StoredSession,
  toolUseId: string,
  status: Exclude<ReqProposalEntry['status'], 'pending'>,
  opts?: { cardId?: string; result?: string }
): ResolveReqResult {
  const cur = s.reqproposals?.[toolUseId]
  if (cur) {
    /*
     * `cardId` 记在 `seed` 里（`reqcard` 的种子没有它，其余三种自带）。这里只在
     * 「B 卡新建成功」时才需要补——其余三种的 `seed.cardId` 本来就是目标卡。
     */
    s.reqproposals = {
      ...s.reqproposals,
      [toolUseId]: { ...cur, status }
    }
    void opts?.cardId
  }
  if (opts?.result) injectResult(s, toolUseId, opts.result)
  saveProject(s.id)
  /*
   * 广播（`card_resolved`, card: 'req'）：让别的窗口 / 手机端把同一张卡也收成终态。
   * 与 `resolveAutotask`（`chat.ts:391`）同一个做法——本端靠回执立即变，别的端靠这条事件。
   *
   * 用空 turnId：需求卡在回合结束后仍可点，它不属于任何一轮（协议注释里已写明）。
   */
  emit('', s.id, { type: 'card_resolved', card: 'req', toolUseId, status })
  return { ok: true, status }
}

/**
 * 失败收尾：**边车写 `error`**，界面据此显示「未保存」而不是「已成功」。
 *
 * `status` 可选：stale 要落成 `held`（卡转「已过期」且不再可点），而 `write-failed` 之类
 * 要**留在 `pending`**（用户修好环境后可以再点一次——写盘失败不该让卡变成终态）。
 *
 * `result` 可选：stale 也回灌（AI 以为申请还在，实际已被别处动过，需要知道）；其余失败
 * （写盘失败 / 参数无效）不回灌——那是环境问题，AI 此刻也做不了什么。
 */
function fail(
  s: StoredSession,
  toolUseId: string,
  error: string,
  message?: string,
  status?: Exclude<ReqProposalEntry['status'], 'pending'>,
  result?: string
): ResolveReqResult {
  const cur = s.reqproposals?.[toolUseId]
  if (cur) {
    s.reqproposals = {
      ...s.reqproposals,
      [toolUseId]: { ...cur, status: status ?? cur.status, error: message || error }
    }
  }
  if (result) injectResult(s, toolUseId, result)
  saveProject(s.id)
  /*
   * 失败也广播：stale / write-failed 之后卡要转成对应形态（过期 / 未保存）。
   * 不广播的话别的窗口会把卡一直显示成「待确认」——那就成了「一处说失败、一处还能点」。
   */
  if (status) emit('', s.id, { type: 'card_resolved', card: 'req', toolUseId, status })
  return { ok: false, error, ...(status ? { status } : {}), ...(message ? { message } : {}) }
}

// ── 小工具 ───────────────────────────────────────────────────────────────────

/** 决策状态的中文名（回灌 / 报错文案用；本文件一律硬编码中文，0 处 i18n）。 */
function decisionStatusLabel(status: BoardDecision['status']): string {
  return status === 'confirmed'
    ? '已确认'
    : status === 'rejected'
      ? '已驳回'
      : status === 'superseded'
        ? '已失效'
        : '待确认'
}

/** 把若干状态折成「已确认 1 条、已驳回 1 条」这种可读组合（按固定顺序，只列出现过的）。 */
function decisionStatusesText(statuses: BoardDecision['status'][]): string {
  const order: BoardDecision['status'][] = ['proposed', 'confirmed', 'rejected', 'superseded']
  const counts = new Map<BoardDecision['status'], number>()
  for (const s of statuses) counts.set(s, (counts.get(s) ?? 0) + 1)
  return order
    .filter((s) => counts.has(s))
    .map((s) => `${decisionStatusLabel(s)} ${counts.get(s)} 条`)
    .join('、')
}

/**
 * 「同结论多条、无法确定是哪条」的报错文案。按来源分两种说法：
 *  - `proposed`：真的是待确认候选 → 让用户去「处理」（删 / 逐个确认）。
 *  - `other`：都不是待确认状态 → **不能说「待确认候选」**（用户在卡里一条都找不到），
 *    改成说「结论相同、但都不是待确认」，并把它们各自的真实状态点出来，让用户知道该去哪看。
 */
function ambiguousMessage(
  a: { count: number; source: 'proposed' | 'other'; statuses: BoardDecision['status'][] },
  verb: '驳回' | '确认'
): string {
  if (a.source === 'proposed') {
    return `这张卡上有 ${a.count} 条结论相同的待确认候选，无法确定${verb}的是哪一条，请先在卡片详情里处理这些候选后再试`
  }
  return `这张卡上有 ${a.count} 条结论相同、但都不是「待确认」状态的候选（现状：${decisionStatusesText(a.statuses)}），无法确定${verb}的是哪一条，请先在卡片详情里查看这些候选`
}

/** `#N「标题」`（F 卡种子里 seq/title 可能缺，缺了给占位，别把 undefined 拼进文案）。 */
function cardRef(seed: { seq?: number; title?: string }): string {
  return `#${seed.seq ?? '?'}「${seed.title ?? ''}」`
}

/** 列的中文名（协议里的 label 表；未知列原样回显）。 */
function colLabel(col: string): string {
  return (BOARD_COLUMN_LABEL as Record<string, string>)[col] ?? col
}

/** 那次工具调用的入参（提议正文都从这里重解析，边车只存终态与定格项）。 */
function toolInputOf(s: StoredSession, toolUseId: string): Record<string, unknown> {
  for (const m of s.messages) {
    if (m.role !== 'assistant') continue
    /* `content` 是 `string | ContentPart[]`：纯文本回合没有 parts，跳过。 */
    if (!Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p.type === 'tool_use' && p.id === toolUseId) return (p.input ?? {}) as Record<string, unknown>
    }
  }
  return {}
}

/** `board_propose_create` 的 `kind` 入参 → `BoardKind`（非法值回落 `req`，与 `board_create` 同口径）。 */
function kindOf(v: unknown): 'req' | 'bug' {
  return v === 'bug' ? 'bug' : 'req'
}