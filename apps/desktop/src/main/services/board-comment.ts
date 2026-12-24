import { randomUUID } from 'crypto'
import { dropPendingComment, enqueueBoardComment } from './board-comments-queue'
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
  writeFailedText,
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
  /*
   * 待处理（blocking）只能由人升级：AI 写的评论恒为记录型（`blocking: false`），不挡澄清门。
   * 与上面 kind=note 同一道口子：入参想替 AI 自封「待处理」直接拒，不静默忽略——
   * 静默忽略会让调用方以为升上去了。`board_comment` 工具层会原样转发这个参数
   * （`runBoardComment`），所以模型能拿到下面这句原话。
   */
  if (!human && input?.blocking !== undefined) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'AI 写的评论是记录型（blocking=false）；待处理只能由人升级，AI 不能传 blocking'
    }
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
    /*
     * `blocking` 同样**只落在一级评论**上（二级回复不承载待处理）：
     *  - 人写的一级评论缺省 `true`（挡澄清门），显式传 `false` 即记录型；
     *  - AI 写的一级评论恒 `false`（记录型），入参传 blocking 已在上面被拒；
     *  - 系统留痕（带 `systemNote`）恒 `false`，不受人传值影响。
     * 一级评论总是写（新数据统一带上），读侧就不必再按作者推。
     */
    ...(isReply
      ? {}
      : { blocking: input.systemNote ? false : human ? input.blocking !== false : false }),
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
   * 认领 + 入队（方案第二步 + #79）。
   *
   * 顺序：**先认领，后入队**。入队要看 `claims` 决定唤醒谁——先认领才能让
   * 「某个会话第一次在这张卡上写评论」这次就认领成功，而不是要写两条才生效。
   *
   * ## 入队哪一条
   *
   *  - 人写**一级评论** → 入队它自己（`enqueueBoardComment` 内部只收 blocking 的一级）。
   *  - 人写**二级回复** → 入队它**被回复的那条一级评论**：回复不承载 blocking，但「有人在这条
   *    待处理评论下补充了说明」就是需要 AI 再看一眼的信号。队列与摘要仍按一级评论计数，
   *    重开（`resolved` 改回 false）后这条一级能被再投递一次（`enqueueBoardComment` 会重设 `queuedAt`）。
   *  - **AI 写的任何评论都不入队**（这里先按 caller 挡一道，避免 AI 回复人写的待处理评论时
   *    把那条一级重新唤醒，形成「AI 回复 → 唤醒 → 再回复」的循环）。`enqueueBoardComment`
   *    内部还会按 `authorId` 再挡一次。
   */
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写评论')

  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  /*
   * 入队放在 persist **之后**：队列是内存态、会立刻起定时器，而落盘失败时那张评论
   * 本该「不存在」。先入队再落盘的话，写盘失败也会唤醒会话去处理一条没存下来的评论。
   */
  if (human) enqueueBoardComment(c, isReply && parent ? parent : comment)
  return { ok: true, card: c }
}

/**
 * AI 能不能关掉这条评论？**唯一的判定处**（`addComment` 的自动 resolve 与
 * `setCommentResolved` 都调它，不许各写一份）。
 *
 * ## 规则（#79 起）
 *
 * 人一律能；AI **也能关自己的评论**（与关别人的一样），不再要求「自己写的评论下有人回复」。
 *
 * ## 为什么把那条限制撤掉
 *
 * 原来「AI 不能关自己写的」守的是「AI 写完自己盖章，没经过人」。#79 之后评论不再是待办：
 * **只有 blocking（待处理）评论才挡澄清门**，而 AI 写的评论恒为记录型（`blocking: false`）、
 * 永远不挡门。作者关掉自己写的一条记录，不越任何权——它既不改变门禁结果，也没动别人的话。
 * 留着那条限制反而把 AI 卡死：一条 AI 自己写、又没人回复的记录评论永远挂着「未解决」。
 *
 * 关**别人**的评论：AI 回复并关闭的闭环照旧（见 `runBoardComment`）。
 *
 * ## 边界
 *
 *  - 返回值是布尔，不返回原因——错误消息由调用方按场景写（工具层与界面层措辞不同）。
 *  - 参数保留 `card` / `caller` 两个入参的签名（判定已不读它们）：调用点不必改，
 *    将来要加「按卡状态限制」之类的规则时也还在原处。
 */
function aiMayResolveComment(_card: BoardCard, _target: BoardComment, _caller?: BoardCaller): boolean {
  /*
   * 今天所有情况都放行（人 / AI、自己写的 / 别人写的）。留着这个函数是为了守住
   * 「唯一判定处」：将来若要按评论类型或卡状态收窄，改这里一处，不要在
   * `addComment` 的自动 resolve 与 `setCommentResolved` 各写一份。
   */
  return true
}

/**
 * 评论写入口共用：取可写卡 + 在这张卡上找到目标评论。
 *
 * `setCommentResolved` / `setCommentBlocking` / `removeComment` 三处都先做同一件事：
 * 卡可写（不存在 / 已结项 / 回收站由 `writableCard` 挡下）→ 评论存在（否则 `not-found` 回执）。
 * 抽出来只为一份实现；调用方拿到 `card` / `comment` 后各做自己的校验（权限、二级评论、系统留痕）。
 *
 * `replyMessage` 传了就在目标是二级评论（`parentId` 存在）时拒绝：一级 / 二级承载的状态语义不同
 * （解决状态、待处理标记不落到回复上）。文案各入口不同，故由调用方给——判定这一句只写一份。
 */
function writableComment(
  cardId: string,
  commentId: string,
  replyMessage?: string
): { card: BoardCard; comment: BoardComment } | { fail: BoardWriteResult<BoardCard> } {
  const g = writableCard(cardId)
  if (!g.card) return { fail: g.reject }
  const c = g.card
  const target = c.comments.find((x) => x.id === commentId)
  if (!target) {
    return { fail: { ok: false, reason: 'not-found', message: `这张卡上没有这条评论：${commentId}` } }
  }
  if (replyMessage && target.parentId) {
    return { fail: { ok: false, reason: 'invalid', message: replyMessage } }
  }
  return { card: c, comment: target }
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
 *  - **能不能关由 `aiMayResolveComment` 判**（#79 起人 / AI 都能关，包括自己写的记录评论）。
 *    判定只写在那一个函数里——`addComment` 的自动 resolve 与这里共用它。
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
  const found = writableComment(
    cardId,
    commentId,
    '这是一条回复（二级评论），不承载解决状态；要标记请针对它的一级评论'
  )
  if ('fail' in found) return found.fail
  const { card: c, comment: target } = found
  if (!aiMayResolveComment(c, target, caller)) {
    return { ok: false, reason: 'forbidden', message: '这条评论不能由你标为已解决（权限规则不允许）' }
  }
  target.resolved = resolved === true
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  /*
   * 标成已解决 = 这条不再需要 AI 处理 → **从唤醒队列里丢掉**（在写盘成功之后丢：
   * 写盘失败时评论还没真解决，队列保持原样）。不丢的话 30 秒窗口一到照样起一轮，
   * 人刚点完「已解决」，AI 又被叫起来处理一条已经处理完的评论。
   * 重新打开（`resolved=false`）不用补回队列：这条本来就不是新评论。
   */
  if (resolved === true) dropPendingComment(cardId, commentId)
  return { ok: true, card: c }
}

/**
 * 切换某条**一级评论**「待处理 / 记录」（`blocking`）——**只有人能切换**。
 *
 * ## 为什么单独一个入口
 *
 * 待处理会挡「待澄清 → 澄清确认」的推进门，是**对人的承诺**（这条我要处理）。
 * AI 写的评论一律记录型（`addComment` 里拒了 AI 传 blocking），要不要升级成待处理
 * 由人在界面上点——镜像 `setCommentResolved`：AI 没有对应工具，只有 IPC。
 *
 * ## 规则
 *
 *  - **只有人能调用**（`requireHuman`）：AI 代点等于自封「这条挡门」。
 *  - **只对一级有效**：二级返回 `invalid`（回复不承载 blocking，协议里写明）。
 *  - **系统留痕返回 `invalid`**：`systemNote` 评论恒为记录型、永远不挡门，
 *    允许切成待处理只会让界面显示一句不会兑现的承诺。
 *  - 评论不存在 → `not-found`；卡已结项 → `invalid`（走 `writableCard`）。
 *  - 幂等：已是目标值再设一次 → 成功，`updatedAt` 刷新。
 *
 * 返回值形状与 `setCommentResolved` 一致（`BoardWriteResult<BoardCard>`）。
 */
export function setCommentBlocking(
  cardId: string,
  commentId: string,
  blocking: boolean,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const denied = requireHuman<BoardCard>(caller, '切换评论的待处理标记')
  if (denied) return denied
  const found = writableComment(
    cardId,
    commentId,
    '这是一条回复（二级评论），不承载待处理标记；要切换请针对它的一级评论'
  )
  if ('fail' in found) return found.fail
  const { card: c, comment: target } = found
  /*
   * 系统留痕永远不挡门（`systemNote` 恒记录型，见协议 `BoardComment.blocking`），
   * 允许把它切成待处理，界面会承诺一件永远不会发生的事（挡住了门？没有）。
   */
  if (target.systemNote) {
    return {
      ok: false,
      reason: 'invalid',
      message: '这是系统留痕评论，永远不挡澄清门，不能标为待处理'
    }
  }
  target.blocking = blocking === true
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  /*
   * 切成「记录型」（`blocking === false`）= 这条不再需要 AI 处理 → **从唤醒队列里丢掉**
   * （写盘成功之后丢，同 `setCommentResolved`）。不丢的话 30 秒窗口一到那组照样起轮，
   * 一条人已经明确标成「不需要处理」的评论还是被送去处理。
   * 切回待处理不往队列补：入队只发生在 `addComment`（新评论那一刻），这里只管丢。
   */
  if (blocking === false) dropPendingComment(cardId, commentId)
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
 *
 * **队列里被删的那几条也要丢掉**（原来的注释说「不动队列、只当多问一句」，那是错的：
 * 队列里留着它，30 秒窗口一到照样起轮，AI 会被送去处理一条已经不存在的评论）。
 * 连带的二级回复也一并丢（它本来不入队，丢一次是无操作）。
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
  const found = writableComment(cardId, commentId)
  if ('fail' in found) return found.fail
  const { card: c } = found
  // 目标若是二级，它的「下级」不存在（层级只有两级），只需删它自己。
  const ids = new Set([commentId, ...c.comments.filter((x) => x.parentId === commentId).map((x) => x.id)])
  c.comments = c.comments.filter((x) => !ids.has(x.id))
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  /* 删掉的评论不留在唤醒队列里（各自只在真动了队列时才广播，合批窗口内合成一条）。 */
  for (const id of ids) dropPendingComment(cardId, id)
  return { ok: true, card: c, removed: ids.size }
}
