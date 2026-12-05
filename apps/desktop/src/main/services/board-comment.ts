import { randomUUID } from 'crypto'
import { enqueueBoardComment } from './board-comments-queue'
import {
  type BoardCaller,
  type BoardCard,
  type BoardComment,
  type BoardCommentInput,
  type BoardWriteResult
} from '../../shared/board-protocol'
import {
  isHuman,
  persist,
  requireHuman,
  touchClaim,
  writableCard,
  type BoardClaimSource
} from './board-store'

/**
 * 看板 · 卡评论（主进程）：加 / 标已解决 / 删。
 *
 * ## 为什么单独一个文件
 *
 * 从原 3451 行 `board.ts` 里按职责切出来的「评论」这一块。依赖方向单向：
 * **本文件 → `board-store`**，反向不成立。
 *
 */

// ── 评论 ────────────────────────────────────────────────────────────────────

/**
 * 加一条评论（支持 `parentId` 回复，规则见协议里 `BoardComment.parentId`）。
 *
 * ## 三层规则（本函数执行）
 *
 * 1. **`parentId` 必须指向同一张卡上存在的评论**，否则 `invalid`。
 *    为什么必须同卡：`parentId` 是这张卡内部的关系，跨卡引用会在界面上画出一条
 *    指向不存在的父节点（那张卡的评论列表里根本没有它）。
 * 2. **最多两级**：指向一条二级评论时，自动上挂到它的**一级父**，不报错。
 *    理由：用户点「回复」就是要说话，被拦会莫名其妙；而渲染三层嵌套没有意义。
 * 3. **回复已解决的一级评论 → 把那条 `resolved` 改回 `false`**。
 *    理由（用户原话）：「AI 标了可能标错，或者改得不对，这时要能在同一处继续说」。
 *    不重开的话 AI 以为已解决就不会再处理。
 *    **二级自身不参与 resolved**：它只是回复内容，写上的 `resolved` 一律不落。
 *
 * ## 边界
 *
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - `authorId` 为空 → `invalid`（每条评论都要能回答「谁写的」）。
 *  - `body` 为空 → **允许**（占位评论）。拦掉会让「先建一条再编辑」做不了。
 *  - `systemNote` 只有系统留痕传（如「按建议退回」）。它不受三段模板校验管（见协议注释）。
 *  - **`parentId` 指向自己是不可能的**（新评论 id 此刻才生成），不需要防自环。
 *  - **并发**：IPC 与工具都串行进入，不存在两条回复同时读到同一份 `comments` 的情况。
 *
 * ## ⚠️ 将来必做（第二步的约束，本轮**不实现**）
 *
 * **AI 自己写的评论不应触发「唤醒认领会话」。**
 *
 * 不堵这个，会出现死循环：AI 回复某条评论 → 那条评论的卡片/会话被唤醒 → AI 又读到
 * 新评论 → 再回复一次。判断依据是 `authorId`：`authorId` 属于 AI（非 `user`）的评论，
 * 投递到会话时不得触发唤醒。
 *
 * 现在没有唤醒机制，所以这条只是记录。**实现唤醒时若漏了它，症状是「AI 自问自答停不下来」**，
 * 而不是报错——所以写在这里，不在代码里留一个空的 if。
 */
export function addComment(
  cardId: string,
  input: BoardCommentInput,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const authorId = typeof input?.authorId === 'string' ? input.authorId.trim() : ''
  if (!authorId) return { ok: false, reason: 'invalid', message: 'authorId 不能为空' }

  /*
   * 评论类型（`kind`）**按 caller 推导，不由参数随便决定**（与 `authorId` 同源的安全考量：
   * 身份由主进程构造，类别也就跟着身份走，模型 / 渲染层无法自封）：
   *  - 人 → `note`
   *  - AI 且带 `systemNote` → `event`（系统代笔的留痕，如退回依据）
   *  - AI 其他 → `report`
   *
   * 入参 `kind` 只在**允许范围**内生效：人类恒 `note`（传别的忽略）；AI 传 `note`
   * 视为「把 AI 的东西伪装成人话」直接拒（`invalid`）；AI 传 `report`/`event` 才被采纳。
   * `systemNote` 优先于入参 `kind`：带了 `systemNote` 就一定是系统事件，不因入参写 `report` 而变。
   */
  const human = isHuman(caller)
  if (!human && input?.kind === 'note') {
    return { ok: false, reason: 'invalid', message: 'AI 不能把评论写成 kind=note（那是人话，AI 不能伪装）' }
  }
  const kind: NonNullable<BoardComment['kind']> = human
    ? 'note'
    : input.systemNote
      ? 'event'
      : input.kind === 'report' || input.kind === 'event'
        ? input.kind
        : 'report'

  /*
   * 解析 parentId（三层规则 1 + 2）。
   *
   * 先按「输入的 parentId」找到那条评论；若它自己还有 parentId，就把目标改成它的父。
   * 只上挂一层：二级的父一定是一级（规则 2 保证了这个不变量），所以不需要循环。
   */
  const rawParent = typeof input?.parentId === 'string' ? input.parentId.trim() : ''
  let parentId: string | undefined
  let parent: BoardComment | undefined
  if (rawParent) {
    const target = c.comments.find((x) => x.id === rawParent)
    if (!target) {
      return {
        ok: false,
        reason: 'invalid',
        message: `回复的目标评论不存在（id: ${rawParent}）；它必须在这张卡上`
      }
    }
    if (target.parentId) {
      // 目标是二级 → 挂到它的一级父上（规则 2，不报错）
      parentId = target.parentId
      parent = c.comments.find((x) => x.id === target.parentId)
      /*
       * 父找不到是数据损坏（目标有 parentId 但那条不存在，手改文件才会出现）。
       * 这时**不上挂、也不拒绝**：挂成一级会让回复脱离上下文，拒绝会让用户说不成话。
       * 选择挂到 target 自己（保持用户的意图），并留一个可查的痕迹。
       */
      if (!parent) {
        parentId = target.id
        parent = target
        /*
         * 损坏数据的痕迹。**必须带齐三个 id**，否则拿到这行警告也不知道是哪条：
         *  - 卡 id：`board.json` 里 cards 数组靠它找；
         *  - 评论 id：出错的那条（它身上挂着一个指向空处的 parentId）；
         *  - 缺失的父 id：能直接确认「是父被删了」还是「parentId 被写错了」。
         * 只打「某条评论的 parentId 不存在」等于把排查重新做一遍。
         */
        console.warn(
          `[board] 数据损坏：卡 ${c.id} 的评论 ${target.id} 的 parentId 指向不存在的评论 ${target.parentId}；` +
            `本次回复已挂到该评论自身（不拒绝、不降级为一级）`
        )
      }
    } else {
      parentId = target.id
      parent = target
    }
  }

  const now = Date.now()
  const isReply = !!parentId
  const comment: BoardComment = {
    id: randomUUID(),
    authorId,
    authorName:
      typeof input.authorName === 'string' && input.authorName.trim() ? input.authorName.trim() : authorId,
    createdAt: now,
    body: typeof input.body === 'string' ? input.body : '',
    ...(parentId ? { parentId } : {}),
    /*
     * `resolved` 只落在一级评论上。二级（回复）不承载解决状态——
     * 传了也不落，否则界面上会同时有「一级已解决」和「它的一条回复也已完成」两种状态，
     * 读的人不知道该看哪个。
     */
    ...(!isReply && input.resolved === true ? { resolved: true } : {}),
    ...(input.systemNote ? { systemNote: input.systemNote } : {}),
    /* 类别由上面的 caller 推导（见函数体开头），不由入参直传。总是写：新数据统一带上。 */
    kind
  }
  c.comments.push(comment)

  /*
   * 规则 3：回复已解决的一级评论 → 重开它。
   *
   * 注意 `parent` 一定是一级（把二级上挂之后拿到的是它的父），所以这里不用再判层。
   * 这一步在 push 之后做：即使重开失败（父不存在）也不影响评论本身落盘。
   *
   * ⚠️ **本函数不做任何 resolve（关闭评论）的动作，也不在这里判「AI 能不能关」。**
   * 「回复即关闭」由工具层 `runBoardComment` 调 `setCommentResolved` 完成，
   * 而那里的权限判定只有一处：`aiMayResolveComment`。
   * 谁将来想在这里顺手关掉评论，必须走同一个函数——**不要在本文件里另写一份条件**，
   * 两份条件迟早漂，漂的方向是「有一处放行了不该放行的」。
   */
  if (parent && parent.resolved === true) parent.resolved = false

  /*
   * 认领 + 入队（方案第二步）。
   *
   * 顺序：**先认领，后入队**。入队要看 `claims` 决定唤醒谁——先认领才能让
   * 「某个会话第一次在这张卡上写评论」这次就认领成功，而不是要写两条才生效。
   *
   * 入队只收人写的（`enqueueBoardComment` 内部判 `authorId === 'user'`），AI 写的不进队列。
   */
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写评论')

  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  /*
   * 入队放在 persist **之后**：队列是内存态、会立刻起定时器，而落盘失败时那张评论
   * 本该「不存在」。先入队再落盘的话，写盘失败也会唤醒会话去处理一条没存下来的评论。
   */
  enqueueBoardComment(c, comment)
  return { ok: true, card: c }
}

/**
 * AI 能不能关掉这条评论？**唯一的判定处**（`addComment` 的自动 resolve 与
 * `setCommentResolved` 都调它，不许各写一份）。
 *
 * ## 规则（W7 收窄后）
 *
 * 目标是**别人**写的 → 能。
 * 目标是**自己**写的 → 只有当「**这条评论下面有人的回复**」时才能。
 *
 * 为什么最初一律禁止、现在要收窄：两条规则撞了。
 *  - 「AI 不能 resolve 自己写的」防的是「AI 写完自己盖章，没经过人」；
 *  - 「回复即 resolve」要求 AI 回复后把被回复那条关掉。
 * 场景是：AI 写报告 → **人回复它**（那条报告被重开）→ AI 再回复并关闭。
 * 一律禁止的话，AI 的回复写进去了，而那条报告**永远显示未解决**——
 * 闭环断在最后一步，人得手动再点一次。
 *
 * 收窄后的判据正好守住原来的要点：**这次有人参与过**（有人回复了它）才允许 AI 关闭。
 *
 * ## 判据怎么算
 *
 * 「这条评论下面有没有 `authorId === 'user'` 的回复」——直接用评论列表扫一遍，
 * 不新增字段。为什么不加字段（如 `humanTouched`）：那是**派生状态**，两处写必然漂
 * （一处忘了置位就永久错），而扫列表的代价是几十条评论的一次遍历，可忽略。
 *
 * ## 边界
 *
 *  - 评论列表里被删掉的回复不算（`comments` 是唯一事实）。
 *  - 「人的回复」只认 `authorId === 'user'`：其他角色（成员）的回复算 AI 侧，
 *    因为本阶段只有「用户本人」代表人类裁决。
 *  - 返回值是布尔，不返回原因——错误消息由调用方按场景写（工具层与界面层措辞不同）。
 */
function aiMayResolveComment(card: BoardCard, target: BoardComment, caller?: BoardCaller): boolean {
  if (isHuman(caller)) return true
  // 别人写的：随便关（AI 只能关掉别人的东西，本来就是这条规则的方向）。
  if (target.authorId !== caller?.id) return true
  // 自己写的：受理过人的回复才能关。
  return card.comments.some((x) => x.parentId === target.id && x.authorId === 'user')
}

/**
 * 把某条**一级评论**标为已解决 / 未解决。
 *
 * ## 为什么单独一个函数而不是复用 addComment
 *
 * 「只改不回复」是真实路径（AI 改完代码、没什么可说）。让它必须写一条评论才能 resolve，
 * 会逼出一堆「已处理」的空评论。
 *
 * ## 规则
 *
 *  - **只对一级有效**：二级返回 `invalid`。二级不承载解决状态，给它标 resolved 会让
 *    界面出现一个读不懂的状态（协议里写明了）。
 *  - **能不能关由 `aiMayResolveComment` 判**（人一律能；AI 关自己的评论要求人的回复到过）。
 *    判定只写在那一个函数里——`addComment` 的自动 resolve 与这里共用它。
 *    判据见 `caller`：`isHuman` 时放行一切，AI 时检查 `authorId !== caller.id`。
 *  - 评论不存在 → `not-found`；卡已结项 → `invalid`（走 `writableCard`）。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - 已经是 `resolved: true` 再标一次 → 成功（幂等），`updatedAt` 刷新。
 *  - `note` 只是回执说明，**不写进评论正文**：改写别人写的内容会让留痕失真。
 *    要留说明请用 `systemNote` 另写一条（那是明确标注为系统留痕的）。
 */
export function setCommentResolved(
  cardId: string,
  commentId: string,
  resolved: boolean,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const target = c.comments.find((x) => x.id === commentId)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有这条评论：${commentId}` }
  if (target.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: '这是一条回复（二级评论），不承载解决状态；要标记请针对它的一级评论'
    }
  }
  if (!aiMayResolveComment(c, target, caller)) {
    return {
      ok: false,
      reason: 'forbidden',
      message:
        '不能把你自己刚写的评论标为已解决；收到人的回复后再关闭它（人回复过之后，AI 就能关）'
    }
  }
  target.resolved = resolved === true
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删一条评论。
 *
 * ## 权限：只有人能删（AI 不能）
 *
 * 这是五条黑名单里「不能改人写的内容」的直接延伸，而且是**最强的那种改**——
 * 删掉之后连「AI 说错了什么」都无从查起。留痕是这张看板存在的理由（`board.json` 是事实源），
 * AI 有权抹掉留痕的话，留痕就不可信了。同理也不给 AI 删自己的评论（那也算抹留痕）。
 *
 * ## 二级回复怎么处置：**一起删掉**
 *
 * 三个选择，我选了连带删：
 *
 *  1. **连带删掉**（选它）
 *  2. 把二级挂到一级父上（`parentId` 重指）—— 但「回复 A 的话」被挂到「问 A 的问题」下面，
 *     读起来是答非所问，等于把留下的那条也弄坏
 *  3. 把二级提成一级 —— 一条「同意」「已改」变成独立的意见，语义彻底走失
 *
 * 连带删的关键理由是**语义完整**：「回复」的存在意义就是「针对那条」。父不在，
 * 剩下的半截对话没有任何可读性，而重新挂接只是在制造一条看起来正常、实际答非所问的记录
 * ——比删掉更糟。删除是有损的，但它是**看得出来的**有损（评论数少了），
 * 挂接是**看不出来的**失真。
 *
 * 删之前把连带的条数回给调用方（`removed`），界面可以提示「连同 2 条回复一起删了」，
 * 用户至少知道自己删掉了多少。
 *
 * ## 状态字段
 *
 * 删掉的评论直接消失，`resolved` / `queuedAt` 随它一起没了——不影响其它评论。
 * 父评论被删导致的无主二级评论**不该存在**（上面已连带删），所以不需要清理悬空 `parentId`。
 * 队列那边也不动：`PendingBoardComments.comments` 里可能还有它，但 flush 时会按活卡取摘要，
 * 而 `buildCommentDigest` 用队列里的快照渲染——留一条已删评论到下一轮只会让 AI 去 `board_get`
 * 时找不到它，属于「多问一句」，不影响正确性；为它去回扫队列收益不成比例。
 *
 * 边界：卡不存在 → `not-found`；已结项 → `invalid`；评论不存在 → `not-found`。
 */
export function removeComment(
  cardId: string,
  commentId: string,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> & { removed?: number } {
  const denied = requireHuman<BoardCard>(caller, '删评论')
  if (denied) return denied
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const target = c.comments.find((x) => x.id === commentId)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有这条评论：${commentId}` }
  // 目标若是二级，它的「下级」不存在（层级只有两级），只需删它自己。
  const ids = new Set([commentId, ...c.comments.filter((x) => x.parentId === commentId).map((x) => x.id)])
  c.comments = c.comments.filter((x) => !ids.has(x.id))
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c, removed: ids.size }
}
