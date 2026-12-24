import { enqueueBoardComment, notifyBoardClaim } from './board-comments-queue'
import { getSession } from './chat-store'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import {
  isBlockingComment,
  type BoardCaller,
  type BoardCard,
  type BoardCardCreate,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { persist, getCard, requireHuman, sessionTitleOf, writableCard, writeFailedText } from './board-store'
import { startNewTask } from './quality-guard'
import { confirmDraft, createCard } from './board-card'
import { noCardContent } from './board-nocard'
import { transaction } from './board-tx'

/**
 * 看板 · 认领（主进程）：人显式指派 / 撤回某会话对某张卡的管理。
 *
 * ## 为什么单独一个文件
 *
 * 认领是「谁在管这张卡」的完整读写面：指派（含补发未投递评论 + 通知会话）与撤回。
 * 它比卡 CRUD 多三条外部依赖（评论队列、会话表、模型解析），与卡 CRUD 放一起会让
 * `board-card.ts` 同时背着「改卡」和「叫醒会话」两件事。
 *
 * 依赖方向：**本文件 → `board-store` / `board-comments-queue`**，两者都不 import 本文件。
 * 自动认领（`touchClaim`）在 `board-store.ts`——它被四个写入口共用，不能放在这里
 * （否则 `board-card` / `board-comment` / `board-decision` / `board-commits` 都要 import 本文件）。
 */

// ── 认领 ────────────────────────────────────────────────────────────────────

/**
 * **人工指派认领**（真实链路验证补的缺口）。
 *
 * ## 为什么需要它
 *
 * 认领原来只由 AI 侧写入触发（`ToolContext.sessionId`），于是**空看板会死锁**：
 *
 * ```
 * 人建卡 → 人在界面写东西（无 sessionId）→ claims 永远空 → 评论永不触发
 *                                            ↑
 *                        而 AI 要先被唤起才认领，唤起又靠认领
 * ```
 *
 * 空看板实际使用时**所有卡都是人建的**，所以必须给人一个显式的指派入口。
 * 空看板是正常初始状态，不是错误——所以这不是「补漏」，是必备能力。
 *
 * ## 与 `touchClaim` 的分工
 *
 * - `touchClaim`：AI 写入时自动认领（`sessionId` 来自 `ToolContext`）；
 * - `claimCardByHuman`：人显式指派。**身份恒为人类**（走 IPC，那里传 `BOARD_HUMAN_CALLER`），
 *   所以不存在「AI 自己指派自己」的路径。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项后不该再指派管理人）。
 *  - `sessionId` 为空 → `invalid`。
 *  - **同一 sessionId 重复指派** → 只更新 `lastActiveAt`，不新增条目（幂等）。
 *  - 超过 `BOARD_CLAIMS_MAX` → 淘汰最旧的（与 `touchClaim` 同一套排序截断）。
 *  - 指派后**立即通知那个会话**（用户拍板「还是通知吧」）：走 `pendingNotices`，
 *    **不是**另起一套队列——两套队列在会话忙时行为一旦不一致，排查成本极高。
 *  - 通知里的说话方式：不写成「这条评论要你处理」，而是「这张卡指派给你，自己看全貌再判断」
 *    （指派是「你负责这张卡」，不是「你处理这一条」）。
 */
export function claimCardByHuman(
  cardId: string,
  sessionId: string,
  sessionName?: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const denied = requireHuman<BoardCard>(caller, '指派认领会话')
  if (denied) return denied
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }

  const now = Date.now()
  /*
   * 名字来源优先级：调用方传的 `sessionName`（界面弹层里选的那条会话的标题）
   * → 会话记录的当前标题 → 都没有就**不写**（界面回落显示 id 前缀，绝不伪造）。
   *
   * 为什么优先用调用方传的：界面列表里显示的就是那个标题，用户「看到什么就指派了什么」；
   * 若此处改用会话记录，万一两边不一致，用户会觉得指错了人。
   */
  const name =
    (typeof sessionName === 'string' && sessionName.trim() ? sessionName.trim() : '') ||
    sessionTitleOf(sid) ||
    ''
  /*
   * **指派 = 替换**（用户 2026-11-29 拍板）：新会话接管这张卡，**清掉其余所有认领**。
   *
   * 为什么是替换而不是追加：追加语义下「先指派 A、再指派 B」会让两个会话同时管同一张卡，
   * 实测后果是两个会话**各回一次**（同一批评论被两套上下文各处理一遍），用户看到「两个都回应了」。
   * 卡是「一件事由一个人负责」的单位，同时两个负责人只能产生冲突，不产生效率。
   *
   * ⚠️ **这与 `touchClaim` 不矛盾**：`touchClaim` 是「谁写过谁就在管」，AI 之后若在这张卡上
   * 写决策 / 评论 / 换列 / 挂提交，它会**再追加**一条回来——那确实是 AI 自己在管，应当记。
   * 也就是说：指派把认领**收窄到一个人**，而认领集合仍可随后续写入自然增长。
   * `BOARD_CLAIMS_MAX` 的截断在这里恒等于 1 条、没有意义，但**留给 `touchClaim` 用**
   * （那里仍可能累积多条），所以不删那个常量。
   */
  c.claims = [{ sessionId: sid, lastActiveAt: now, ...(name ? { name } : {}) }]
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }

  /*
   * **补发**（P1，用户拍板 A 方案）：这张卡上「人写的、待处理、还没投递过的」评论重新入队。
   *
   * 为什么需要：人可能在一张还没有认领会话的卡上写评论。那时 `enqueueBoardComment` 会在
   * 「没有 claims」处直接返回（唤醒谁都是猜的），评论留在卡上但**从未进入队列**。
   * 用户随后指派时，那些评论必须补上——否则用户会看到「我明明写过，AI 只说没看到」。
   *
   * 判据用 `queuedAt`（不是 `resolved`）：见协议里 `queuedAt` 的说明，
   * `resolved` 表达「认可已解决」，与「投递过没有」是两件事；实测 AI 的一级回复不会自动 resolve。
   *
   * 跳过：记录型 / 二级 / 系统留痕（`isBlockingComment` 一次判完，与 `enqueueBoardComment`
   * 同一口径——它们本来就不会入队，也不必每次认领都白跑一遍查找），以及已投递过的（`queuedAt` 有值）。
   */
  let requeued = 0
  for (const cm of c.comments) {
    if (cm.queuedAt || !isBlockingComment(cm)) continue
    enqueueBoardComment(c, cm)
    if (cm.queuedAt) requeued++
  }
  /*
   * 补发会给评论打上 `queuedAt`，那次改动在上面 `persist()` **之后**，所以要再落一次。
   * 只在**确实补发了**时才落：没补发时多落一次只是白写盘 + 多一次广播。
   */
  if (requeued) persist()

  /*
   * 指派即通知（用户拍板）。
   *
   * 用 `enqueueNotice` 而不是自己起轮：它就是「有事要告诉某个会话，等它空闲时跑一轮」，
   * 且自带「会话忙时不丢、留着下次」的正确形态。**与看板评论队列共用同一个 flush 入口**
   * （`wakeForNotices`），所以两件事在一轮里会自然合并，不会互相顶掉。
   *
   * `wake: true`：这是点名要给某个会话的事，会话空闲时应当主动起一轮。
   *
   * `model`：`PendingNotice.model` 是必填的 `ChatModelConfig`，用**被指派会话自己记的模型**
   * （`session.model`）解析，取不到才回落全局默认。`runTurn` 内部还会再用一次会话模型
   * （优先于这里），所以这里只是「万一解析不出」时的保底值。
   *
   * 两边都取不到（用户没配任何模型）时**仍入队并 warn**：不能因为环境缺配置就静默吞掉指派
   * ——那样用户会看到「指派成功了但 AI 没反应」，而原因无从查起。`runTurn` 自己会报模型错误，
   * 用户配置好之后下一次回合结束会再被调起。
   */
  const target = getSession(sid)
  const model =
    resolveModelRefOrNull(target?.model) ??
    resolveDefaultModel() ?? {
      adapter: 'openai' as const,
      providerId: '',
      baseURL: '',
      model: ''
    }
  if (!model.providerId || !model.model) {
    console.warn(
      `[board] 指派通知的模型解析不出（会话 ${sid} · 卡 #${c.seq}）：` +
        `该会话未记模型、也没有全局默认模型。通知仍已入队，配置好模型后会在下次回合结束被调起`
    )
  }
  /*
   * 正文**不能写成「开工许可」**：这条通知直接进 AI 的上下文，正文在模型眼里就是行为指令
   * （不是说明文字）。用户点「指派」表达的是**归属**——这张卡归你管，不代表此刻开始动手。
   *
   * 早先写的是「然后按你的判断推进：该问的问、该做的做、该记的记」，实际效果是用户只把卡
   * 指过来、AI 当场开始改代码。真正的推进信号是用户另外给的（把卡推到「实现中」、或直接说「做」）。
   * 所以这里要明说：只表示归属 → 先看清现状 → 前置没齐就在回复里说明 → 等明确指令再动手。
   */
  const noticeName = typeof sessionName === 'string' && sessionName.trim() ? sessionName.trim() : ''
  notifyBoardClaim(sid, {
    toolUseId: `board-claim-${c.id}`,
    headline: noticeName ? `看板指派：#${c.seq} ${c.title}` : `看板指派：#${c.seq}`,
    body:
      `【看板指派】#${c.seq} ${c.title}\n\n` +
      `这张卡已指派给你，这只表示归属，不代表现在开始执行。` +
      `先 board_get（卡 id \`${c.id}\`）看清现状；` +
      `前置条件没齐（依赖的改动还没提交、方案还没定）就在回复里说明卡在哪。` +
      `用户明确说「做」之后再推列、改代码、写留痕。`,
    wake: true,
    model
  })

  /*
   * #132「任务批次」：人显式认领 / 切换卡 = 这个会话开始了**新任务**。清掉本会话当前任务内的
   * 调研门放行状态（豁免 / 首次写 / 简报通过…），让新卡上的第一次写重新过门。
   * 已有卡场景其实换卡后 `taskId`（`claimedCardIdForSession`）变了、`stateOf` 也会自动重置；
   * 这里显式再清一次，覆盖「重复认领同一张卡仍想重新过门」这种情形，并让 `startNewTask`
   * 有一个真实入口而不是只被 QA 调。`commitApproved`（会话级）不受影响。
   */
  startNewTask(sid)

  return { ok: true, card: c }
}

/**
 * 撤回一条认领：把某个会话从这张卡的 `claims` 里移除。
 *
 * ## 为什么需要（不是「有指派就够了」）
 *
 * `claims` 是**快照**：会话被删掉之后，它在 `board.json` 里的那条认领仍然留着。
 * 界面照旧显示「3 个会话在管」，其中一个是已经不存在的幽灵——用户看到的是假的活跃度，
 * 而且没有任何入口能清掉它（指派是**替换**语义，指派 A 会把 B 一起清掉，
 * 但那是「换人」不是「这个不用管了」）。这条通道补的就是「只摘掉其中一个」。
 *
 * ## 权限：人和 AI 都能做（我的判断，理由在下面）
 *
 * 这里是**唯一**一处不套 `requireHuman` 的写操作。理由：
 *
 *  - 五条黑名单管的是「**不能改人的决定**」——删卡、删人写的内容、替人确认草稿、
 *    替人写 confirmed 决策。撤回认领不属于这一类：它不改任何内容、不删任何信息，
 *    只表达「这件事我不负责了」。
 *  - 反过来，**AI 自己退出是必要的诚实**：一张卡被判为「不该我做」时，AI 若只能沉默，
 *    那条认领就一直挂着，用户看到「AI 在管」而实际没人动。给它这条通道是让状态说真话。
 *  - 真实风险是「AI 拿它逃避责任」。但那不需要权限拦——它本来就可以什么都不做；
 *    而 `touchClaim` 会在它下次写这张卡时**自动再认领回来**，所以「退出」不是隐身衣。
 *
 * ## 边界
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项后不再改认领）。
 *  - `sessionId` 为空 → `invalid`。
 *  - 那个会话本来就不在 `claims` 里 → `not-found`（不静默成功：界面点「撤回」却没变化，
 *    用户会以为是按钮坏了）。
 *  - **删空是允许的**：`claims = []` 就是「没人管，等人指派」，是合法状态。
 *    `claims` 存不存在都行——空数组与 undefined 语义相同，这里直接写空数组，
 *    免得多一种「没有这个键」的形态让读方各写一遍兜底。
 */
export function unclaimCard(
  cardId: string,
  sessionId: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  /*
   * `caller` **不做拦截**（见上面权限说明），但保留在签名里并显式读一次：
   * 去掉它会让「以后要收窄权限」变成改所有调用点；而静默不读又会让读者以为
   * 「这里忘了鉴权」。这一行表明是有意放行，不是漏了。
   */
  void caller
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }
  const before = c.claims?.length ?? 0
  const next = (c.claims ?? []).filter((x) => x.sessionId !== sid)
  if (next.length === before) {
    return { ok: false, reason: 'not-found', message: `这个会话没有管这张卡：${sid}` }
  }
  c.claims = next
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  /*
   * 这里**不**通知那个会话（与 `claimCardByHuman` 不对称）。
   *
   * 理由：「不再归你管」是一种削减，不是新任务。叫醒它跑一轮只会让它困惑
   * （它看到一张没人指派的卡，不知道该做什么），还可能顺手写点东西把认领又加回来
   * ——那正好抵消了这次撤回。它下次真有事可做时自然会被别的通道叫醒。
   */
  return { ok: true, card: c }
}

// ── 会话需求卡的确认写入（M2）────────────────────────────────────────────────

/**
 * **B 卡「创建并认领」**：建一张正式卡 + 认领给本会话，**一次落盘**。
 *
 * ## 为什么必须是一个入口，不能由调用方连调两步
 *
 * `createCard` 与 `claimCardByHuman` 各自都 `persist()`。连调的后果：
 *
 *  1. 两次落盘、两次广播 → 界面上卡先出现、再变一次，中间那帧是「无主正式卡」；
 *  2. 第二步失败 → 卡已成正式卡，但 `claims` 是空的。界面显示「创建并认领成功」
 *     （第一步真成了），认领却悄悄没发生。**用户不会发现，只有数据错。**
 *  3. `draft: false` 与 `claims: [本会话]` 是同一次用户动作的两面，不该有中间态。
 *
 * 做法见 `board-tx.ts`：事务期间 `persist()` 只标记，退出时统一落一次；失败则整体回滚内存。
 *
 * ## 认领用「替换」语义（§7-N7 已拍板）
 *
 * 新卡刚建出来没有别的认领，所以这里谈不上替换；但**同一个入口也用于「卡已存在、
 * 已被别的会话认领」的情形吗？——不**。那个情形属于 `board_create` 建草稿后的 C 卡
 * （`confirmDraftAndClaim`），它才需要替换语义。这里保持单一职责。
 *
 * ## 边界
 *
 *  - `caller` 必须是 `confirmed`（人点过确认）或 `human`；AI 直接调会被 `createCard` 之外
 *    的 `claimCardByHuman` 用 `requireHuman` 拒掉——不过那种拒法是「建了卡但没认领」，
 *    所以**在入口先拦一次**，别让事务先跑半步。
 *  - 建卡失败（项目不存在等）→ 原样返回它的 `reason`，板上零变化。
 */
export function confirmCreateAndClaim(
  input: BoardCardCreate,
  sessionId: string,
  caller: BoardCaller,
  sessionName?: string
): BoardWriteResult<BoardCard> {
  const denied = requireHuman<BoardCard>(caller, '创建正式卡并认领')
  if (denied) return denied
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }

  return transaction(() => {
    /*
     * **两步**：`createCard` 建卡 → `confirmDraft` 转正。
     *
     * 为什么不再靠 `createCard({ draft: false })`：2026-12-17 用户拍板「工作项（item）恒草稿、
     * 人确认才成立」，`createCard` 对 item 完全忽略入参 `draft`（归类仍认）。而 B 卡的定义就是
     * 「建**正式**卡并认领」——用户已经点过确认（`caller` 过了 `requireHuman`），不补这一步
     * 建出来会是草稿：用户点了按钮看到的还是半透明卡，还推不动列，以为按钮没生效。
     *
     * 用 `confirmDraft` 而不是在这里直接改 `draft = false`：转正那件事只有一个实现
     * （清 `draft` / `dragged`、刷新 `updatedAt`），别处再写一遍迟早两套口径。
     */
    const created = createCard({ ...input, draft: false })
    if (!created.ok) return created
    const confirmed = confirmDraft(created.card.id, caller)
    if (!confirmed.ok) return confirmed
    const claimed = claimCardByHuman(created.card.id, sid, sessionName, caller)
    /*
     * 认领失败 → 整个事务回滚（新卡会被 `transaction` 撤销）。不能「卡留着、认领失败」：
     * 那是半成品，而 B 卡的按钮承诺的是「创建**并**认领」。
     */
    if (!claimed.ok) return claimed
    return claimed
  })
}

/**
 * **C 卡「确认成立」**：草稿转正 + 认领给本会话，**一次落盘**。
 *
 * ## 不换列（原 §7-N4「顺带前进一列」已撤销）
 *
 * `confirmDraft` 现在只清 `draft`/`dragged`，**不换列、不刷新 `enteredColumnAt`**（见
 * `board-card.ts` 的 `confirmDraft`）。草稿转正后停在原列（正常是 `clarify`「待澄清」），
 * 与 B 卡「创建并认领」（新卡落在 `clarify`、不前进）一致。
 *
 * 原决策（§7-N4）怕草稿卡滞留 `clarify` 才保留「前进一列」，但用户实测「一确认就被推到
 * 澄清确认、还得手动拖回」不可接受，故撤销。要推进进度走 F 卡确认或直接手动拖动——
 * 转正只表示「这张卡成为真卡」，不该顺带过一道质量门。
 *
 * ## 边界
 *
 *  - 卡已不是草稿（别人已转正）→ **不重复转正**。本级判据交给调用方（`chat:resolve-req`
 *    的 stale 检测），但这里也拦一次：同一张草稿只能转正一次，否则会重复认领 / 重复刷新 `updatedAt`。
 *  - 认领失败 → 整个事务回滚（草稿回到 `draft: true`）。理由同上：C 卡的按钮
 *    承诺「转为正式卡**并关联到本会话**」，两件事要么都成，要么都不成。
 */
export function confirmDraftAndClaim(
  cardId: string,
  sessionId: string,
  caller: BoardCaller,
  sessionName?: string
): BoardWriteResult<BoardCard> {
  const denied = requireHuman<BoardCard>(caller, '确认草稿卡并认领')
  if (denied) return denied
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { ok: false, reason: 'invalid', message: 'sessionId 不能为空' }

  /*
   * 先看当前是不是草稿（事务外只读判断，不写）。已不是草稿 → 直接拒，不进事务。
   * 用 `getCard` 而不是 `writableCard`：后者在结项 / 回收站时返回的可读拒绝信息更准，
   * 而这里只想知道「还是不是草稿」。
   */
  const pre = getCard(cardId)
  if (!pre) return { ok: false, reason: 'not-found', message: noCardContent(cardId) }
  if (pre.draft !== true) {
    return { ok: false, reason: 'invalid', message: `#${pre.seq} 已经不是草稿（已被确认过），不重复转正` }
  }

  return transaction(() => {
    const confirmed = confirmDraft(cardId, caller)
    if (!confirmed.ok) return confirmed
    const claimed = claimCardByHuman(cardId, sid, sessionName, caller)
    if (!claimed.ok) return claimed
    return claimed
  })
}
