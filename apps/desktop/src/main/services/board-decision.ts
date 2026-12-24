import { randomUUID } from 'crypto'
import {
  type BoardCaller,
  type BoardCard,
  type BoardDecision,
  type BoardDecisionHit,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardWriteResult
} from '../../shared/board-protocol'
import {
  cache,
  ensureLoaded,
  isHuman,
  persist,
  requireHuman,
  touchClaim,
  writableCard,
  writeFailedText,
  type BoardClaimSource
} from './board-store'
import { transaction } from './board-tx'

/**
 * 看板 · 决策（主进程）：加 / 改状态 / 改层级 / 删 / 按模块反查。
 *
 * ## 为什么单独一个文件
 *
 * 从原 3451 行 `board.ts` 里按职责切出来的「决策」这一块。依赖方向单向：
 * **本文件 → `board-store`**，反向不成立。
 *
 * 决策是这张板对 AI 的第一价值（`R-ai-read`）：改代码前先查出「这个模块以前被定过什么」。
 * 所以 `listDecisionsByScope`（跨卡反查）也在这里，与写入口共用同一套 `scope` 口径。
 */

// ── 决策 ────────────────────────────────────────────────────────────────────

// ── 决策 ────────────────────────────────────────────────────────────────────

/**
 * 加一条决策。
 *
 * ## 三条硬校验（都在写入侧，不能只靠界面）
 *
 * 1. **`reason` 不能空**（`C-reason`）。只有结论没有理由的决策一周后没有价值，
 *    还会被后来的 AI 当成依据。界面拦了不够——AI 也走这条路。
 * 2. **`conclusion` / `scope` 不能空**。没结论的决策无法执行；没范围的决策查不出来
 *    （`scope` 是反查的索引键）。
 * 3. **AI 只能写 `proposed`**（五条黑名单之三，见 `C-ai-no-confirm`）。
 *    人写 `confirmed` 放行——「你自己想到的决定，直接写进来就是已确认」。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `status` 传 `superseded` 但没 `supersedes` → `invalid`。一条「被取代」却不说是被谁取代的
 *    决策，读者无法顺着找到新的那条，等于把结论弄丢。
 *  - `stage` 非法 → 回落 `detail`（不回退）。回落方向选「最不激进」的那个：
 *    误判成 `semantic` 会让卡被建议退回澄清，误判成 `detail` 只是少一次建议。
 *  - `replaces` 指向本卡上不存在的决策 → `not-found`。取代只能卡内成链：界面在卡内查取代者，
 *    跨卡会让「顺着链找到新的那条」这个用途失效。
 *  - `replaces` 指向的决策当前是「已驳回」/「已失效」→ **`invalid-target`**（不是 `not-found`）。
 *    这两种状态已经没有「可被取代」的余地，放进来会在确认时静默丢弃取代意图
 *    （见函数内注释与 `setDecisionStatus` 的 `replace` 分支）。
 *  - 卡已结项 → `invalid`。结项后不能再改结论。
 */
export function addDecision(
  cardId: string,
  input: BoardDecisionInput,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card

  const conclusion = typeof input?.conclusion === 'string' ? input.conclusion.trim() : ''
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
  const scope = typeof input?.scope === 'string' ? input.scope.trim() : ''
  if (!conclusion) return { ok: false, reason: 'invalid', message: '决策的结论不能为空' }
  if (!reason) return { ok: false, reason: 'invalid', message: '决策的理由不能为空（只有结论没法复用）' }
  if (!scope) return { ok: false, reason: 'invalid', message: '决策的生效范围（scope）不能为空' }

  const status: BoardDecision['status'] = input.status === 'confirmed' ? 'confirmed' : input.status === 'superseded' ? 'superseded' : 'proposed'
  if (status === 'confirmed') {
    const denied = requireHuman<BoardCard>(caller, '把决策写成「已确认」')
    if (denied) return denied
  }
  if (status === 'superseded' && !(typeof input.supersedes === 'string' && input.supersedes.trim())) {
    return { ok: false, reason: 'invalid', message: '标为「已失效」时必须给出被哪条决策取代（supersedes）' }
  }
  /*
   * 提议取代（`replaces`，与 `supersedes` 方向相反，见协议里那段注释）：只认**同卡**的另一条决策。
   * 跨卡的话链是断的——界面在卡内查取代者，查不到就只能显示一条没有名字的「已被取代」，
   * 而「顺着链找到新的那条」正是这个字段存在的理由。
   */
  const replaces = typeof input.replaces === 'string' ? input.replaces.trim() : ''
  const replaced = replaces ? (c.decisions ?? []).find((x) => x.id === replaces) : undefined
  if (replaces && !replaced) {
    return { ok: false, reason: 'not-found', message: `这张卡上没有要取代的那条决策：${replaces}` }
  }
  /*
   * **目标必须还有「可被取代」的余地**：只有待确认 / 已确认的决策能被取代。
   *
   * 为什么要在提议阶段就拦（而不是等确认时跳过）：目标是已驳回 / 已失效时，确认流会走到
   * 「旧条已不可被取代 → 只清掉意图、不报错」那条路（见 `setDecisionStatus`）——新条静默变
   * 已确认，取代意图被丢弃，而回执还说「已入库」。用户以为自己取代了别人，实际什么都没发生。
   *
   * 单独一个 `invalid-target`（不并进 `not-found`）：两者对模型的意义不同。`not-found` 是
   * 「你查错了 / id 抄错了」，它会回去再查一遍板；`invalid-target` 是「目标存在但状态不对」，
   * 正确动作是换一个目标（或让用户重新考虑那条），不该重复查板。
   */
  if (replaced && replaced.status !== 'proposed' && replaced.status !== 'confirmed') {
    return {
      ok: false,
      reason: 'invalid-target',
      message:
        `要取代的那条决策当前是「${replaced.status === 'rejected' ? '已驳回' : '已失效'}」，不能被取代：` +
        `只有待确认 / 已确认的决策可以。请改用另一条目标；若确实要推翻它，先让用户在会话里把它恢复成待确认。` +
        `（决策 id：${replaced.id}）`
    }
  }
  const stage: BoardDecision['stage'] =
    input.stage === 'semantic' || input.stage === 'scope' ? input.stage : 'detail'
  const now = Date.now()
  const decision: BoardDecision = {
    id: randomUUID(),
    conclusion,
    ...(typeof input.rejected === 'string' && input.rejected.trim() ? { rejected: input.rejected.trim() } : {}),
    reason,
    scope,
    stage,
    status,
    ...(status === 'superseded' ? { supersedes: input.supersedes!.trim() } : {}),
    /* 提议取代：本条（新那条）指向被取代者，方向与 `supersedes` 相反。 */
    ...(replaces ? { replaces } : {}),
    // 谁定的：人类调用恒为 'user'；AI 调用记它自己的 id（角色 id），不冒名顶替。
    decidedBy: isHuman(caller) ? 'user' : (caller?.id ?? 'user'),
    /*
     * 裁决时刻：只有**新建即为终态**（人直接写 `confirmed` / `superseded`）才有。
     * `proposed` 是候选，还没人拍板，不能拿 `createdAt` 顶替（见 `BoardDecision.decidedAt`）。
     */
    ...(status === 'proposed' ? {} : { decidedAt: now }),
    createdAt: now
  }
  // 顺序约定「按 createdAt 升序」，新条目追加在末尾即可满足（createdAt 单调）。
  c.decisions = [...(c.decisions ?? []), decision]
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写决策')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 改一条决策的状态（确认 / 否掉 / 标失效）。
 *
 * ## 五条黑名单之三：AI 不能把决策改成 `confirmed`
 *
 * 与 `addDecision` 同一个判据，但**这里更容易漏**：`addDecision` 时 AI 只写 `proposed`，
 * 而「把已有的一条升成已确认」是一个独立的越权路径。两条路都拦才算拦住了。
 *
 * ## 五条黑名单之五：AI 不能改人写的决策
 *
 * `decidedBy === 'user'` 的决策，AI 一律不能动（连改成 `superseded` 也不行）。
 * 判据用 `decidedBy` 而不是「谁在调」：人写的决策归人，AI 写的归 AI。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 决策不存在 → `not-found`。
 *  - `status` 非法 → `invalid`。
 *  - `superseded` 没给 `supersedes` → `invalid`（同 `addDecision`）。
 *  - 标 `superseded` 但这条当前是「已驳回」或「已失效」→ `invalid`。已驳回过一次、已在链上过一次，
 *    再被取代会让取代链断在半路（见函数内注释）。
 *  - 确认一条带 `replaces` 的候选 → **同一个事务里两笔写**：本条 `confirmed`、`replaces` 指向的那条
 *    `superseded` 且 `supersedes` 指向本条；任一失败整体回滚。旧条已不可被取代时只清意图、不报错
 *    （不能因为一条早就没意义的意图让用户确认不了）。**`replace: false` 是明确不要第二笔**——
 *    只确认本条、旧条原样留着（D 卡的「仅采纳新的」）。
 *  - 卡已结项 → `invalid`。
 */
export function setDecisionStatus(
  cardId: string,
  decisionId: string,
  input: BoardDecisionStatusInput,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.decisions ?? []
  const d = list.find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }

  const status = input?.status
  if (status !== 'proposed' && status !== 'confirmed' && status !== 'rejected' && status !== 'superseded') {
    return { ok: false, reason: 'invalid', message: `不是合法的决策状态：${String(status)}` }
  }
  const human = isHuman(caller)
  if (!human && (status === 'confirmed' || status === 'rejected')) {
    return {
      ok: false,
      reason: 'forbidden',
      message:
        status === 'confirmed'
          ? '把决策标成「已确认」需要用户本人点（AI 只能提候选）'
          : '把决策标成「已驳回」需要用户本人点（AI 只能提候选）'
    }
  }
  if (!human && d.decidedBy === 'user') {
    return {
      ok: false,
      reason: 'forbidden',
      message: '这条决策是用户写的，AI 不能改（包括标失效）'
    }
  }
  const supersedes = typeof input.supersedes === 'string' ? input.supersedes.trim() : ''
  if (status === 'superseded' && !supersedes) {
    return { ok: false, reason: 'invalid', message: '标为「已失效」时必须给出被哪条决策取代（supersedes）' }
  }
  /*
   * 能被取代的只有「待确认」和「已确认」。
   *
   * 已驳回 = 这条方案本身被否定过一次；已失效 = 它已经在链上、被别人取代过一次。
   * 再让它们被取代，取代链会读不通：读者顺着某个条目的「被 X 取代」往上找到 X，
   * 而 X 自己也是失效的、且没人说 X 又被谁取代——链在这里断掉，反查的人只能猜。
   * 所以这两种状态直接拒，要改先恢复（由人「重新考虑」）或另提一条新的。
   *
   * 顺序要紧：这条判断必须在下面改 `d.status` **之前**，否则判的是自己刚写的值。
   */
  if (status === 'superseded' && d.status !== 'proposed' && d.status !== 'confirmed') {
    return {
      ok: false,
      reason: 'invalid',
      message: `这条决策当前是「${d.status === 'rejected' ? '已驳回' : '已失效'}」，不能被取代：只有待确认 / 已确认的决策可以标为已失效`
    }
  }

  /*
   * 确认一条**带 `replaces`** 的候选，实际是两笔写：本条 → 已确认，它声明的旧条 → 已失效。
   * 所以这种情形收进 `transaction()`（`board-tx.ts`）：期间 `persist()` 只标脏，退出时一次落盘；
   * 任何一步失败（含最后的落盘失败）整体回滚内存，不留「新的确认了、旧的没标」这种半成品。
   *
   * 其余情形（单笔改状态）**不进事务**：事务会给整个看板拍深拷贝快照，为一次改状态付这份代价不值。
   *
   * `input.replace !== false` 这里出现一次、下面第二笔前又出现一次，**不是冗余**：
   * 真正决定「做不做第二笔」的是下面那处（它决定 `old` 找不找）；这里只是提前把
   * 「明确不要取代」的情形挡在事务外，省一次用不上的深拷贝快照。两处判据永远是同一个值。
   */
  const needsTx =
    status === 'confirmed' && d.status !== status && !!d.replaces && input.replace !== false

  const applyChange = (): BoardWriteResult<BoardCard> => {
    /*
     * 「状态真的变了」必须在改之前取旧值比较：拿改写后的 `d.status` 判会永远为真，
     * 于是「confirmed → confirmed 只改结论」也会被当成一次新裁决、把 `decidedAt` 刷成今天。
     */
    const changed = d.status !== status
    d.status = status
    if (status === 'superseded') d.supersedes = supersedes
    else delete d.supersedes
    /*
     * 裁决时刻：只有状态真的变了才写（见上 `changed`）。
     * 转回 `proposed`（界面的「重新考虑」）等于撤回裁决，删掉字段——留着会让界面显示一个
     * 已被推翻的「裁决于 某天」。`superseded` 记的是**标失效那一刻**，不是被取代者当初确认的时刻。
     */
    if (changed) {
      if (status === 'proposed') delete d.decidedAt
      else d.decidedAt = Date.now()
    }

    /*
     * 驳回理由：只在 `rejected` 时写；切到其它状态一律清掉，避免残留脏值。
     * 缺失 = 用户未说明 → 不写字段（**绝不补「未说明」这类中文哨兵串**）。
     */
    if (status === 'rejected') {
      const rejectReason = typeof input.rejectReason === 'string' ? input.rejectReason.trim() : ''
      if (rejectReason) d.rejectReason = rejectReason
      else delete d.rejectReason
      /* 驳回是人的动作（上面已拦 AI），这条记录的裁断人记成用户。 */
      d.decidedBy = 'user'
    } else {
      delete d.rejectReason
    }
    /*
     * 确认入库时若带了「用户改过的结论」（D 卡 / 看板里改了再确认），一并写回；一次落盘无中间态。
     * 空串或非 confirmed 状态一律不动原结论（结论是必填，清空不是合法输入）。
     */
    if (status === 'confirmed') {
      const conclusion = typeof input.conclusion === 'string' ? input.conclusion.trim() : ''
      if (conclusion) d.conclusion = conclusion
    }
    c.updatedAt = Date.now()

    /*
     * 第二笔：把人「取代谁」的意图落地——让旧条失效，并指向本条。
     *
     * **顺序是「先新的、再旧的」**（新的上面已经确认完了）：反过来先标旧的话，中途失败会留下
     * 「旧的已失效、新的还没确认」，那正是取代链断掉的样子，而回滚能否覆盖全靠事务壳，
     * 不如一开始就不可能。
     *
     * 只在旧条**仍可被取代**（待确认 / 已确认）时才做：它若已驳回、或已在别的链上，取代它会让
     * 链读不通（`setDecisionStatus` 自己也会拒），而这条候选本身仍然该能确认——不能因为一条早已
     * 没意义的意图把用户卡在「点了没反应」上。目标已被删、指向自己时同理，只清意图。
     */
    if (status === 'confirmed' && changed && d.replaces) {
      /*
       * `replace === false` = 人选择了「仅采纳新的」：旧结论原样留着（两件事并行成立，或旧的
       * 那条本来就不该被推翻）。这时既不标旧条，也**不报错**——第三选项是个正当选择。
       * 但意图照样清掉：留着的话 `board_get` 会对一条已确认的决策一直打「要取代 X」。
       */
      const old = input.replace === false ? undefined : list.find((x) => x.id === d.replaces)
      if (old && old.id !== d.id && (old.status === 'proposed' || old.status === 'confirmed')) {
        const superseded = setDecisionStatus(cardId, old.id, { status: 'superseded', supersedes: d.id }, caller)
        /* 旧条没标成 → 整笔失败，由事务回滚新条的确认；不静默留下「只有新的生效」。 */
        if (!superseded.ok) return superseded
      }
      /*
       * 意图已落地（或已不可能落地）：链只保留在一个方向——旧条上的 `supersedes` 指向本条。
       * 留着不改方向的话，`board_get` 会对一条**已确认**的决策继续打「人确认后才落地」，那是假话。
       */
      delete d.replaces
    }

    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
    }
    return { ok: true, card: c }
  }

  return needsTx ? transaction(applyChange) : applyChange()
}

/**
 * 给一条**已被驳回**（`status === 'rejected'`）的决策补 / 改 / 清驳回理由。
 *
 * ## 为什么单独一条入口，而不是复用 `setDecisionStatus`
 *
 * 复盘时往往是先「点驳回」（当时没写理由）、过一阵回头补「当时为什么否掉」。
 * 复用 `setDecisionStatus` 得把 `status` 一起传，容易误把它从 `rejected` 改成别的；
 * 而且「只改一句理由」不该携带状态变更的语义。故单开一条，只碰 `rejectReason`。
 *
 * ## 边界
 *  - 决策不存在 → `not-found`；卡已结项 / 回收站 → `invalid`（走 `writableCard`）。
 *  - `d.status !== 'rejected'` → `invalid`：没被驳回的决策没有「驳回理由」，先驳回再补。
 *  - `rejectReason` 去空白后为空 → `delete` 该字段（= 改回「未说明」，不留空串，同 `normalizeCard` 口径）。
 *  - 不设长度上限（与 `conclusion` / `reason` 同口径）。
 *  - **必须有人决定**（`requireHuman`）：改的是人对一条候选的否决理由。
 */
export function setDecisionRejectReason(
  cardId: string,
  decisionId: string,
  rejectReason: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const denied = requireHuman<BoardCard>(caller, '补决策的驳回理由')
  if (denied) return denied
  const c = g.card
  const d = (c.decisions ?? []).find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }
  if (d.status !== 'rejected') {
    return { ok: false, reason: 'invalid', message: '这条决策还没被驳回，没有「驳回理由」可补（先驳回）' }
  }
  const reason = typeof rejectReason === 'string' ? rejectReason.trim() : ''
  if (reason) d.rejectReason = reason
  else delete d.rejectReason
  /* 不碰 `decidedAt`：这里只补/改/清一句理由，状态仍是 `rejected`，不是一次新的裁决。 */
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 改一条决策的层级（语义 / 范围 / 细节）。
 *
 * 为什么需要它：退回建议按 `stage` 分流，人工新增的决策默认 `detail`（不回退），
 * 没有这个入口那条规则在界面上永远触发不了。人得能纠正 AI 的判断。
 *
 * 边界：决策不存在 → `not-found`；`stage` 非法 → `invalid`；卡已结项 → `invalid`。
 */
export function setDecisionStage(
  cardId: string,
  decisionId: string,
  stage: BoardDecision['stage']
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (stage !== 'semantic' && stage !== 'scope' && stage !== 'detail') {
    return { ok: false, reason: 'invalid', message: `不是合法的决策层级：${String(stage)}` }
  }
  const d = (c.decisions ?? []).find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }
  d.stage = stage
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删一条决策（记错了要能撤）。
 *
 * ## 五条黑名单之五：AI 不能删人写的决策
 *
 * 与 `setDecisionStatus` 同一个判据：`decidedBy === 'user'` 的一律不给 AI 动。
 * 删比改更彻底，所以这条必须拦——不拦的话「不能改」可以靠「删掉重写」绕过。
 */
export function removeDecision(cardId: string, decisionId: string, caller?: BoardCaller): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const d = (c.decisions ?? []).find((x) => x.id === decisionId)
  if (!d) return { ok: false, reason: 'not-found', message: `这张卡上没有这条决策：${decisionId}` }
  if (!isHuman(caller) && d.decidedBy === 'user') {
    return { ok: false, reason: 'forbidden', message: '这条决策是用户写的，AI 不能删' }
  }
  c.decisions = (c.decisions ?? []).filter((x) => x.id !== decisionId)
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * **按模块查决策（跨卡）**——AI 改代码前必查的那条路。
 *
 * ## 为什么它是最关键的一个查询
 *
 * 没有它，AI 改某个文件前不知道「这个文件以前被定过什么、有没有被推翻过」，
 * 于是会反复推翻旧决策。这正是这张板对 AI 的第一价值（见 `R-ai-read`）。
 *
 * ## 匹配规则
 *
 * `scope` 与查询串做**双向包含**匹配（忽略大小写、去首尾空白）：
 *  - 查 `BoardCardDetail.tsx` 能命中 `scope: 'renderer/src/redesign/BoardCardDetail.tsx'`
 *    （查询是完整路径的一部分）；
 *  - 查 `renderer/src/redesign/BoardCardDetail.tsx` 能命中 `scope: 'BoardCardDetail.tsx'`
 *    （用户填了短名）。
 *
 * 为什么不要求精确相等：协议明确「`scope` 不做文件存在性校验」，AI 写错一个字符这条决策
 * 就查不出来。双向包含把「写短了 / 写长了」两种偏差都兜住，代价是**可能多命中**几条
 * 只沾边的决策——对「改代码前先看看」这个用途，多看到一条远比漏掉一条安全。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `scope` 为空串 → 返回空数组（不返回全部，那等于没有过滤）。
 *  - **已结项的卡上的决策仍然返回**：那是历史结论，改代码前更需要知道。
 *  - 结果按 `createdAt` 升序（老的在前），调用方能看出结论的演变顺序。
 */
export function listDecisionsByScope(scope: string): BoardDecisionHit[] {
  ensureLoaded()
  const q = typeof scope === 'string' ? scope.trim().toLowerCase() : ''
  if (!q) return []
  const hits: BoardDecisionHit[] = []
  for (const c of cache.values()) {
    for (const d of c.decisions ?? []) {
      const s = typeof d.scope === 'string' ? d.scope.trim().toLowerCase() : ''
      if (!s) continue
      if (s.includes(q) || q.includes(s)) {
        hits.push({ cardId: c.id, cardSeq: c.seq, cardTitle: c.title, column: c.column, decision: d })
      }
    }
  }
  return hits.sort((a, b) => a.decision.createdAt - b.decision.createdAt)
}
