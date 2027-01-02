import { randomUUID } from 'crypto'
import {
  BOARD_ALL_COLUMNS,
  BOARD_COLUMN_LABEL,
  BOARD_HUMAN_CALLER,
  BOARD_KINDS,
  BOARD_PRIORITIES,
  cleanTags,
  effectiveCardType,
  MAX_MILESTONES,
  type BoardAcceptanceCriterion,
  type BoardCaller,
  type BoardCard,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardKind,
  type BoardMilestone,
  type BoardPriority,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { closeoutGate } from './board-child'
import { gateOpts } from './quality-guard'
import { noCardContent, noCardHint } from './board-nocard'
import { draftNotConfirmed, draftNotConfirmedMessage } from '../../shared/board-gates'
import { acceptanceSeqOf } from '../../shared/board-gates'

/* 旧名保留（`board.ts` barrel 与 `tools.ts` 按这两个名字取用）；实现已收到 `shared/board-gates.ts`。 */
export { draftNotConfirmed as draftMoveBlocked, draftNotConfirmedMessage as draftMoveMessage }
import { cardDigestForGate, closeoutTestGap, normalizeTestTimeoutMs, validateTestCommand } from './board-checks'
import { applyAcceptanceUpdate } from './board-acceptance'
import { transaction } from './board-tx'
import {
  cache,
  columnIndex,
  ensureLoaded,
  isClosed,
  isDiscarded,
  isHuman,
  nextSeq,
  persist,
  projectCache,
  requireHuman,
  sanitizeActor,
  touchClaim,
  writableCard,
  writeFailedText,
  type BoardClaimSource
} from './board-store'

/**
 * 看板 · 卡（主进程）：建 / 改 / 软删 / 草稿确认 / 换列 / 撤销换列 / 详情字段 / 结项。
 *
 * ## 为什么单独一个文件
 *
 * 从原 3451 行 `board.ts` 里按职责切出来的「卡」这一块。依赖方向单向：
 * **本文件 → `board-store`**（底层设施），反向不成立。
 *
 * ## 认领**不在**这里
 *
 * `claimCardByHuman` / `unclaimCard` 在 `board-claim.ts`：指派要补发评论、叫醒会话，
 * 那三条依赖（评论队列 / 会话表 / 模型解析）与「改卡」无关。自动认领 `touchClaim` 反过来
 * 留在 `board-store.ts`——它被四个写入口共用，放这里会变成环。
 */

// ── 卡 CRUD ─────────────────────────────────────────────────────────────────

/**
 * 新建一张卡。
 *
 * `seq` / `id` / 时间戳由主进程铸，**不接受调用方指定**。
 *
 * 边界：
 *  - 标题为空：用 `'（未命名）'` 兜住而不是拒绝——草稿卡常常先落下来再补标题。
 *  - `creator.id` 缺失 / 空串：拒绝（`invalid`）。每张卡都要能回答「谁提的」。
 *  - `kind` / `column` 非法值：回落到 `req` / `clarify`，不拒绝——这类字段错了不影响
 *    这张卡的存在意义，回落比让用户重填一遍好。
 *  - 并发新建两张：见 `nextSeq()` 的说明（当前不会发生）。
 */
export function createCard(input: BoardCardCreate): BoardWriteResult<BoardCard> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const creator = sanitizeActor(input.creator)
  if (!creator) return { ok: false, reason: 'invalid', message: 'creator.id 不能为空' }

  const now = Date.now()
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const kind: BoardKind = BOARD_KINDS.includes(input.kind) ? input.kind : 'req'
  const column: BoardColumn = BOARD_ALL_COLUMNS.includes(input.column ?? 'clarify')
    ? (input.column ?? 'clarify')
    : 'clarify'
  const priority = BOARD_PRIORITIES.includes(input.priority as BoardPriority)
    ? (input.priority as BoardPriority)
    : undefined
  const tags = cleanTags(input.tags)
  /*
   * 归属项目：**传了才写，缺省绝不补 `'default'`**。
   *
   * 补了会让 `persist()` 把 `projectId: 'default'` 落到每一张旧卡上，那是凭空改写用户数据
   * （理由与 `normalizeCard` 里同一条）。缺省由读取方按 `DEFAULT_PROJECT_ID` 解释，
   * 见 `cardsOfProject` 的过滤口径。
   *
   * **传了但项目不存在 → `invalid`**：`ensureLoaded` 的占位项目反推只对**文件里已有的卡**
   * 生效。新建时传一个从未出现过的 id，反推不出来 → 落盘就是一张指向不存在项目的孤儿卡
   * （那张卡在按项目筛选的界面上永远不会出现，看起来像建丢了）。
   *
   * 与 `kind` / `column` 的回落策略**故意不同**：那两个错了不影响卡的存在意义，回落比拒绝好；
   * 项目归属错了卡会「消失」，必须当场拒绝并说清哪个项目不存在。
   */
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  if (projectId && !projectCache.has(projectId)) {
    return { ok: false, reason: 'invalid', message: `项目不存在：${projectId}` }
  }

  /*
   * ── 建工作项（`parentId`）──
   *
   * 四条判断都在这里，理由是「写入侧拦，不只在界面上藏入口」（协议 `parentId` 的注释原文）。
   * 顺序：不存在 → 归类自己不能再当工作项（只准一层）→ 归类已结项/在回收站里 → 上一层必须是归类。
   *
   * **为什么归类必须存在**：工作项只在归类的展开态里渲染（`BoardPane` 的 `childrenOf`），
   * 归类不存在时这张卡在界面上**永远不会出现**——比落错项目难发现得多（那张至少能被
   * 项目筛选找出来）。同 `projectId` 那条「不造孤儿」的理由，此处更硬。
   *
   * **为什么只准一层是 `invalid` 不是 `forbidden`**：这不是权限，是数据形状。
   * 协议 `parentId` 处写着「工作项自己不许再有工作项」，理由是三层嵌套在留痕面上读不出结构
   * （`addComment` 的三层规则也同一口径）。AI 改对 parentId 就能成功，所以报错让它能重试。
   *
   * **归类已结项 / 在回收站里也拒**：往一张已结项或已丢弃的卡下面挂新工作项，
   * 等于往历史里加内容；而且归类不在看板上，工作项也跟着看不见。
   *
   * **上一层必须是归类**（`effectiveCardType`）：显式 `item` 即使名下有工作项也拒，否则会造出
   * 「工作项上再挂工作项」（读侧按显式字段判它是 item，却还有卡挂在它下面）；老卡（无 `cardType`、
   * 有工作项）推断为 category，照常通过。**草稿归类这里不拒**：新建的工作项反正恒草稿
   * （见下方草稿口径），归类是不是草稿不影响这张新卡；界面新建工作项走这一步。
   */
  const parentId = typeof input.parentId === 'string' ? input.parentId.trim() : ''
  let parent: BoardCard | undefined
  if (parentId) {
    parent = cache.get(parentId)
    if (!parent) {
      return { ok: false, reason: 'invalid', message: `归类不存在：${parentId}\n${noCardHint()}` }
    }
    if (parent.parentId) {
      return {
        ok: false,
        reason: 'invalid',
        message: `归类 ${parentId} 自己就是工作项，工作项不许再有工作项（只准一层）`
      }
    }
    if (isClosed(parent)) {
      return { ok: false, reason: 'invalid', message: `归类 ${parentId} 已结项，不能再往它下面加工作项` }
    }
    if (isDiscarded(parent)) {
      return {
        ok: false,
        reason: 'invalid',
        message: `归类 ${parentId} 在回收站里，先恢复再加工作项`
      }
    }
    const parentHasChildren = [...cache.values()].some((x) => x.parentId === parentId)
    if (effectiveCardType(parent, parentHasChildren) !== 'category') {
      return {
        ok: false,
        reason: 'invalid',
        message: `${parentId} 不是归类：工作项只能挂在归类下（只准一层，工作项上不能再挂工作项）`
      }
    }
  }

  /*
   * 工作项**继承**归类的项目与列，忽略入参里的同名键。
   *
   * 为什么不给建工作项时另选项目 / 列的口子：跨项目的工作项在归类里没有呈现位置（归类只列同一次
   * 取数里的工作项，两项目会分两次取）；列则继承归类——新拆出的工作项跟着归类从同一阶段起步，
   * 之后它作为独立工作项跟其它需求一样在列里推进（`column` 就是它的阶段；不进列的是归类）。
   * 不变量一旦允许一件「做不到正确呈现」的事，后面每处渲染都要处理它。
   */
  const finalProjectId = parent ? (parent.projectId ?? '') : projectId
  const finalColumn: BoardColumn = parent ? parent.column : column

  /*
   * 工作项的 `childOrder`：**追加在末尾** = 现有兄弟里 `childOrder ?? seq` 的最大值 + 1。
   *
   * 为什么显式写而不是省略：省略时界面按 `childOrder ?? seq` 排（`BoardPane.tsx:372`），
   * 而工作项的 `seq` 是**全局**序号——省略会让工作项的显示顺序由「全仓建卡先后」决定，
   * 与「拆解时的顺序」无关，插一张新工作项可能排到中间。显式给「末尾 +1」才是「新拆出来的一项加在后面」。
   *
   * 为什么用 `?? seq` 而不是只看 `childOrder`：老数据 / mock 里可能只有 `seq`（历史形状），
   * 与界面那条排序表达式保持同一口径，否则「界面显示的顺序」与「新卡落点」会不一致。
   */
  const childOrder = parent
    ? [...cache.values()]
        .filter((c) => c.parentId === parentId)
        .reduce((max, c) => Math.max(max, c.childOrder ?? c.seq), 0) + 1
    : undefined

  /*
   * ── 草稿口径（用户 2026-12-17 拍板）──
   *
   * **工作项（item）一律草稿**：不管它是顶层，还是挂在已经正式的归类下。理由：归类现在是
   * **归类（容器）**，归类自己的「正式」只表示这个容器存在，**不构成对「具体这件事要做」的
   * 确认**；工作项跟着归类直接落正式，等于 AI 往归类里塞一张卡不需要任何人确认。
   *
   * 归类（category）按原规则：`input.draft !== false`（缺省草稿，人可显式建正式归类）。
   *
   * 入参 `draft: false` 对 item **不生效**：人确认才成立，AI 与手工入口都不能用入参跳过它
   * （不变量放服务层，理由同下面「为什么不在工具层做」——渲染层或将来任何新入口都会漏）。
   * 只对**新建**生效：已在板上的工作项不因这条改动变状态（没有数据迁移）。
   */
  const cardType: 'category' | 'item' = input.cardType === 'category' ? 'category' : 'item'
  const draft = cardType === 'item' ? true : input.draft !== false

  /*
   * 测试门字段（#58）：建卡时可一并带上；命令走与 `board_set_test_command` 同一份解析校验，
   * 非法直接拒绝（不落一张带坏命令的卡）。空串 / 缺省 = 未配，不写键。
   */
  let createTestCommand: string | undefined
  if (input.testCommand !== undefined && input.testCommand !== null) {
    if (typeof input.testCommand !== 'string') {
      return { ok: false, reason: 'invalid', message: 'testCommand 必须是字符串' }
    }
    if (input.testCommand.trim()) {
      const parsed = validateTestCommand(input.testCommand)
      if (!parsed.ok) return { ok: false, reason: 'invalid', message: `testCommand 无效：${parsed.message}` }
      createTestCommand = parsed.value.command
    }
  }
  let createTestTimeoutMs: number | undefined
  if (input.testTimeoutMs !== undefined && input.testTimeoutMs !== null) {
    if (typeof input.testTimeoutMs !== 'number' || !Number.isFinite(input.testTimeoutMs) || input.testTimeoutMs <= 0) {
      return { ok: false, reason: 'invalid', message: `testTimeoutMs 必须是正数（毫秒），收到：${String(input.testTimeoutMs)}` }
    }
    createTestTimeoutMs = normalizeTestTimeoutMs(input.testTimeoutMs)
  }

  const card: BoardCard = {
    id: randomUUID(),
    seq: nextSeq(),
    // #57 乐观并发基准：新建从 0 起，之后每写一次由 persist() 递增。
    revision: 0,
    title: title || '（未命名）',
    kind,
    /* #57：新建卡显式落 cardType。工具层要求模型必选；内部调用缺省按「工作项」。
       归类卡与工作项的关系由创建方传 'category' 明确表达，不再靠「有没有工作项」倒推。 */
    cardType,
    column: finalColumn,
    // 缺省 = 草稿（协议约定）：手工新建的卡先落在第 1 列当草稿，点确认才成真卡。
    draft,
    dragged: false,
    createdAt: now,
    updatedAt: now,
    // 新建卡就落在当前列，此刻即「进列时刻」。停滞天数从此刻开始算。
    enteredColumnAt: now,
    comments: [],
    decisions: [],
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(priority ? { priority } : {}),
    ...(tags.length ? { tags } : {}),
    ...(createTestCommand ? { testCommand: createTestCommand } : {}),
    ...(createTestTimeoutMs !== undefined ? { testTimeoutMs: createTestTimeoutMs } : {}),
    ...(typeof input.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(typeof input.sessionTitle === 'string' && input.sessionTitle ? { sessionTitle: input.sessionTitle } : {}),
    ...(sanitizeActor(input.owner) ? { owner: sanitizeActor(input.owner) } : {}),
    ...(finalProjectId ? { projectId: finalProjectId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(childOrder !== undefined ? { childOrder } : {}),
    /* 工作项的初始状态：显式 `pending`（协议四态里「未开始」）。归类不带这个字段——
       协议写明「只有工作项有这个字段，归类不读它」，写了就是往用户文件里塞无用键。 */
    ...(parentId ? { childState: 'pending' as const } : {}),
    creator
  }
  cache.set(card.id, card)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card }
  }
  return { ok: true, card }
}

/**
 * 更新卡（部分字段）。找不到返回 `not-found`。
 *
 * **只改传了的字段**：`undefined` 的键不动。`priority: null` 表示「取消优先级」，
 * 与「不改」（不传）区分开——这两种语义压成一种的话，用户清不掉优先级。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **已结项的卡** → `invalid`，什么都不改。结项是终态。
 *  - `tags` 传空数组 → 清空标签（整体替换，不是合并）。
 *  - `acceptance` 传 `null` 或空数组 → 清空验收标准（删键；`acceptanceSeq` 高水位保留，旧号不回收）；
 *    传数组 = 新的完整清单，按 `id` 合并（#235）：不带 `id` 的行是新增（编号从高水位 `acceptanceSeq` + 1
 *    起分配，不复用空号），带 `id` 的行只改传了的字段，没列出的旧编号即删掉。
 *    校验在 `board-acceptance.ts` 的 `applyAcceptanceUpdate`。
 *  - `title` 传空串 → 回落 `'（未命名）'`（与 `createCard` 同口径，不让卡变成无标题）。
 *  - `column` 传入非法值 → `invalid` 拒绝。**与 `createCard` 的回落不同**：新建时字段
 *    还没意义，改列是明确动作，静默改成别的列会让卡「跳」到用户没选的地方。
 *  - `column` 传**向前目标** → `invalid`（本函数不跑推进门；向前只能经 `advanceCard`）。
 */
export function updateCard(input: BoardCardUpdate, caller?: BoardCaller): BoardWriteResult<BoardCard> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const g = writableCard(input.id)
  if (!g.card) return g.reject
  const c = g.card

  /*
   * 测试门字段（#58）：先校验再改其它字段，避免「标题改了、命令非法被拒」留下半截写入。
   * `testCommand: null` 或空串 = 清空（连同超时一起清掉）；不传 = 不改。
   */
  let testCommandChange: { clear: true } | { clear: false; value: string } | undefined
  if (input.testCommand !== undefined) {
    if (input.testCommand === null) {
      testCommandChange = { clear: true }
    } else if (typeof input.testCommand === 'string') {
      const trimmed = input.testCommand.trim()
      if (!trimmed) {
        testCommandChange = { clear: true }
      } else {
        const parsed = validateTestCommand(trimmed)
        if (!parsed.ok) return { ok: false, reason: 'invalid', message: `testCommand 无效：${parsed.message}`, card: c }
        testCommandChange = { clear: false, value: parsed.value.command }
      }
    } else {
      return { ok: false, reason: 'invalid', message: 'testCommand 必须是字符串或 null', card: c }
    }
  }
  let testTimeoutChange: { clear: true } | { clear: false; value: number } | undefined
  if (input.testTimeoutMs !== undefined) {
    if (input.testTimeoutMs === null) {
      testTimeoutChange = { clear: true }
    } else if (
      typeof input.testTimeoutMs === 'number' &&
      Number.isFinite(input.testTimeoutMs) &&
      input.testTimeoutMs > 0
    ) {
      testTimeoutChange = { clear: false, value: normalizeTestTimeoutMs(input.testTimeoutMs) }
    } else {
      return {
        ok: false,
        reason: 'invalid',
        message: `testTimeoutMs 必须是正数（毫秒）或 null，收到：${String(input.testTimeoutMs)}`,
        card: c
      }
    }
  }

  /*
   * 验收标准（#100 / #235）：先校验并算出新清单，再改其它字段——避免「标题改了、验收项非法被拒」
   * 留下半截写入（同 testCommand 的做法）。`null` 或空数组 = 清空（删键，不写回 `[]`；高水位保留）；
   * 非空数组 = 新的完整清单，按 id 合并（不带 id 是新增、编号从高水位 + 1 起分配不复用空号；
   * 带 id 只改传了的字段；没列出的旧编号即删掉）。校验与合并的唯一实现在
   * `board-acceptance.ts` 的 `applyAcceptanceUpdate`。不传 = 不改。
   */
  let acceptanceChange: { clear: true } | { clear: false; value: BoardAcceptanceCriterion[]; seq: number } | undefined
  if (input.acceptance === null) acceptanceChange = { clear: true }
  else if (Array.isArray(input.acceptance)) {
    if (input.acceptance.length === 0) acceptanceChange = { clear: true }
    else {
      const merged = applyAcceptanceUpdate(c.acceptance, input.acceptance, acceptanceSeqOf(c))
      if (!merged.ok) return { ok: false, reason: 'invalid', message: merged.message, card: c }
      acceptanceChange = { clear: false, value: merged.next, seq: merged.seq }
    }
  }

  if (typeof input.title === 'string') c.title = input.title.trim() || '（未命名）'
  if (BOARD_KINDS.includes(input.kind as BoardKind)) c.kind = input.kind as BoardKind
  if (input.column !== undefined) {
    /* 用全部列：`updateCard` 也是「移到已取消」的一条可能路径（AI 不经过它，但脚本/界面可能）。 */
    if (!BOARD_ALL_COLUMNS.includes(input.column)) {
      return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(input.column)}` }
    }
    /*
     * **向前改列不许走这里（#51 审查）**：`updateCard` 不跑推进门，放行前向目标就等于留下
     * 一条无守卫的向前写列旁路。向前一律走 `advanceCard`（逐列硬证据 + 里程碑）；
     * 回退 / 取消 / 同列照旧。
     */
    if (isForwardColumn(c.column, input.column)) {
      return {
        ok: false,
        reason: 'invalid',
        message:
          `#${c.seq} 从「${BOARD_COLUMN_LABEL[c.column] ?? c.column}」到「${BOARD_COLUMN_LABEL[input.column] ?? input.column}」` +
          `是向前推进，updateCard 不改向前列；向前请经 advanceCard（逐列硬证据与里程碑强制校验）。本次未写入。`
      }
    }
    // 走 updateCard 改列也要维护「进列时刻」，否则停滞天数不会归零（见协议里 enteredColumnAt 的说明）。
    if (c.column !== input.column) {
      c.column = input.column
      c.enteredColumnAt = Date.now()
    }
  }
  /*
   * `draft` **不在这里改**：草稿只能靠 `confirmDraft` 由草稿→正式（单向），
   * 新建草稿走 `createCard`（缺省 `draft: true`）。
   *
   * 以前这里收 `input.draft`，等于允许把一张**正式卡打回草稿**——那会让「正式」这个状态形同虚设
   * （用户拍板要修：正式卡不该被 updateCard 打回草稿）。所以删掉这条分支：即便入参带了 `draft`
   * 也一律忽略（类型 `BoardCardUpdate.draft` 暂留，避免牵动正在并行改的渲染层）。
   *
   * **这同时让「工作项与归类掰开」不可能发生**（#1 决策里点名的第三条路径）：既然 `updateCard`
   * 完全不改 `draft`，能改 `draft` 的就只剩 `createCard`（新建一律草稿）与 `confirmDraft`
   * （人确认，归类转正时工作项一并转正）两处。原 #1 在这里加过「工作项单独改 draft 就返回 invalid」
   * 的拦截，合并时被本条**取代**——不是丢掉那个决策，而是换成更强的形式：连正式卡都改不了。
   * 反过来，若将来有人要恢复「updateCard 能改 draft」，必须同时把 #1 的工作项拦截加回来。
   * （注：#1 的「工作项草稿跟随归类」本身已被 2026-12-17 的「工作项恒草稿」取代，上面那条
   * 拦截也一并失去意义——现在草稿状态只由 `createCard` 与 `confirmDraft` 决定。）
   */
  if (typeof input.dragged === 'boolean') c.dragged = input.dragged
  if (input.owner === null) delete c.owner
  else if (sanitizeActor(input.owner)) c.owner = sanitizeActor(input.owner)
  if (typeof input.description === 'string' && input.description !== (c.description ?? '')) {
    /*
     * 描述**真的变了**才写时效与历史（#84，用户拍板「概览必须随留痕保持最新」）。
     *
     * 三件事一起做，缺一件这套就失效：
     *  - `descriptionUpdatedAt`：只在这里写。**不能拿 `updatedAt` 近似**——挂提交、改标签都会动
     *    `updatedAt`，那会把「描述落后于留痕」判成满屏假缺口；
     *  - `descriptionHistory`：把**被覆盖的旧正文**推进历史（最多 5 版，空正文不收），
     *    AI 直接改描述就得可回滚、可追溯，不搞「必须人点采纳」的闸门；
     *  - `descriptionUpdatedBy`：最近一次由谁改，`board_get` 要打给人看。
     *
     * 相同内容重复写 = 没变：不动时间戳、不堆历史（连续提交同一份描述不该刷出一串版本）。
     */
    const human = isHuman(caller)
    const at = new Date().toISOString()
    const byName = caller?.name?.trim() || (human ? '用户' : 'AI')
    const prev = typeof c.description === 'string' ? c.description : ''
    if (prev.trim()) {
      const firstLine = input.description.split('\n').find((l) => l.trim())?.trim() ?? ''
      const next = [
        ...(c.descriptionHistory ?? []),
        { at, by: human ? ('user' as const) : ('ai' as const), byName, summary: firstLine.slice(0, 80), text: prev }
      ]
      c.descriptionHistory = next.slice(-5)
    }
    c.description = input.description
    c.descriptionUpdatedAt = at
    c.descriptionUpdatedBy = byName
  }
  if (input.priority === null) delete c.priority
  else if (BOARD_PRIORITIES.includes(input.priority as BoardPriority)) c.priority = input.priority as BoardPriority
  if (Array.isArray(input.tags)) c.tags = cleanTags(input.tags)
  if (testCommandChange) {
    if (testCommandChange.clear) {
      delete c.testCommand
      delete c.testTimeoutMs
    } else {
      c.testCommand = testCommandChange.value
    }
  }
  if (testTimeoutChange) {
    if (testTimeoutChange.clear) delete c.testTimeoutMs
    else if (c.testCommand) c.testTimeoutMs = testTimeoutChange.value
    else delete c.testTimeoutMs
  }
  /* 验收标准的新清单（校验已在上面做完；这里只落值）。清空时删键但**不动 `acceptanceSeq`**——旧号不回收。 */
  if (acceptanceChange) {
    if (acceptanceChange.clear) delete c.acceptance
    else {
      c.acceptance = acceptanceChange.value
      if (acceptanceChange.seq > 0) c.acceptanceSeq = acceptanceChange.seq
    }
  }

  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 设卡的 `cardType`（`category` 归类 / `item` 工作项）——#40：给已有看板做迁移用。
 *
 * 什么时候需要：老看板里「卡没有 cardType 字段」（读侧靠有工作项推断成归类），要显式改成归类；
 * 或者标反了的卡要改回来。
 *
 * ## 两条不变量守卫
 *
 *  - **category → item：名下还有工作项就拒**（`invalid`）。降级后那些工作项会变成挂在 item 卡下面的
 *    孤儿（`assignChild` / `createCard` 都要求上一层是有效的归类），读侧也解释不了。错误信息要点名
 *    还有哪几张工作项、下一步该调什么工具——**不替它自动移出**：改类型与改归属是两件事。
 *  - **item → category：这张卡自己是工作项就拒**（`invalid`）。工作项恒为 `item`、只准一层；
 *    `category` 卡带 `parentId` 会同时破坏这两条。先 `board_assign_child` 移出再改。
 *
 * ## 幂等与老数据
 *
 *  - 已是**显式**同一个 `cardType`：幂等返回 ok、不写盘。
 *  - 老卡（无 `cardType` 字段、读侧推断成归类）设 `category`：**会显式写盘**，把推断钉成事实
 *    ——这正是迁移要做的事，别当成 noop 跳过（否则老卡永远没有字段）。
 *  - 其它字段一概不动（不写 `column` / `draft` / `parentId`）；结项 / 回收站由 `writableCard` 拒。
 */
export function setCardType(
  cardId: string,
  cardType: 'category' | 'item',
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  if (cardType !== 'category' && cardType !== 'item') {
    return { ok: false, reason: 'invalid', message: `cardType 只能是 category 或 item，收到：${String(cardType)}` }
  }
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (c.cardType === cardType) return { ok: true, card: c }

  if (cardType === 'item') {
    const kids = [...cache.values()]
      .filter((x) => x.parentId === c.id)
      .sort((a, b) => (a.childOrder ?? a.seq) - (b.childOrder ?? b.seq))
    if (kids.length > 0) {
      const list = kids.map((k) => `#${k.seq}「${k.title}」`).join('、')
      return {
        ok: false,
        reason: 'invalid',
        message:
          `#${c.seq} 名下还有 ${kids.length} 张工作项（${list}），不能改成工作项：工作项只能挂在归类下。` +
          `先逐张移出（board_assign_child 传 parentId: null）或换到另一张归类（parentId 传目标归类 id），再改类型`
      }
    }
  } else if (c.parentId) {
    const p = cache.get(c.parentId)
    return {
      ok: false,
      reason: 'invalid',
      message:
        `#${c.seq} 现在是归类 ${p ? `#${p.seq}「${p.title}」` : c.parentId} 的工作项，工作项只能是工作项，不能改成归类。` +
        `先把它移出归类（board_assign_child 传 parentId: null），再改类型`
    }
  }

  c.cardType = cardType
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, cardType === 'category' ? '改成归类' : '改成工作项')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 删卡。
 *
 * **AI 没有这个入口**（五条黑名单之一）：`board_*` 工具里没有删卡工具，
 * 所以这条函数只被渲染层 IPC 调用，那里恒为人类身份。参数 `caller` 仍然校验一遍，
 * 不靠「反正只有人类能调」的约定——约定会随重构失效，检查不会。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - 已结项的卡 → 允许删（结项后卡还在文件里，用户要能清掉）。
 *  - **删卡不删提交**：提交属于 git 仓库，与卡无关。
 */
/**
 * 移入回收站（**软删**）。卡仍在 `board.json` 里，只是带上 `discardedAt`。
 *
 * ## 为什么函数名还叫 `deleteCard`
 *
 * 渲染层 `boardApi().remove` 一路调到这里，而前端语义就是「移到回收站」——
 * `BoardPane` 的原话：「移到回收站（**软删除**）。入口在卡面右上角 ⋯ 菜单。… 成功后带一个撤销 toast」。
 * 改成 `trashCard` 会让 IPC 通道与 preload 都跟着改，而前端不动。**名字保守、行为改对。**
 *
 * 早先这里是硬删（`cache.delete(id)`），与前端语义冲突：用户点「移到回收站」，
 * 卡被真删了，连撤销都无从谈起。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`。
 *  - **已结项的卡 → `invalid`**（互斥）。结项 =「做完了、留作历史」，回收站 =「这条我不做了」，
 *    语义互斥，一张卡不能同时是两者。早先允许删结项卡（「用户要能清掉」），
 *    现在要清掉它只有一条路：先 `reopen` 再丢进回收站。**没有永久删除出口**——
 *    回收站按 30 天保留期自然过期（见 `board-archive.ts`），数据始终留在 `board.json`。
 *  - **已在回收站 → `invalid`**（幂等失败，与 `archiveProject` 同口径）。静默成功会让用户
 *    以为「又丢了一次」刷新了时间戳，而 `discardedAt` 描述的是「什么时候丢的」，不该被改写。
 *  - **不 `cache.delete`**，也**不动 `seq` / `column`**：恢复时要回原列、号不变。
 *  - **删卡不删提交**：提交属于 git 仓库，与卡无关。
 */
export function deleteCard(id: string, caller?: BoardCaller): BoardWriteResult<null> {
  ensureLoaded()
  const denied = requireHuman<null>(caller, '删卡')
  if (denied) return denied
  const c = cache.get(id)
  if (!c) return { ok: false, reason: 'not-found', message: noCardContent(id) }
  /*
   * 这里**不用** `writableCard`：它现在会把回收站里的卡也拦掉（默认 `allowDiscarded=false`），
   * 而「已经在回收站」要给出比「先恢复再操作」更准确的一句话。
   * 结项判断仍走 `isClosed`，顺序上先判结项（同 `isDiscarded` 的注释）。
   */
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: '已结项的卡不能移到回收站（结项即留作历史；要先退回看板请用「重新打开」）'
    }
  }
  if (isDiscarded(c)) {
    return { ok: false, reason: 'invalid', message: '这张卡已经在回收站里' }
  }
  const now = Date.now()
  c.discardedAt = now
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已移入回收站，但写入 board.json 失败') }
  }
  return { ok: true, card: null }
}

/**
 * 确认草稿卡：只把 `draft` / `dragged` 清掉，**不换列、不刷新 `enteredColumnAt`**。
 *
 * **五条黑名单之一：只有人能确认草稿卡**（`draft → 真卡` 是人的动作）。
 *
 * ## 为什么不前进一列
 *
 * 原实现会「清标记 + 前进一列」，理由是防草稿卡长期滞留在 `clarify`。但用户实测：点「确认成立」后
 * 卡被推到「澄清确认」，与界面承诺的「草稿→正式卡」不符，还得手动拖回「待澄清」。改为**原地转正**：
 * 转正只表示「这张卡成为真卡」，**不是过了一道质量门**（过门是 F 卡确认 / 手动拖动的事）。
 * 与 B 卡「创建并认领」（新卡落在 `clarify`、不前进）保持一致。
 *
 * ## 确认归类时，其下工作项一并转正
 *
 * 历史决策「工作项状态跟随归类 draft」（层级重构前的旧规则，原话是「子卡状态跟随父卡 draft」）
 * 留下的级联：人确认一张草稿归类时，其下工作项一并转正。
 * 这条**仍然有用**——它让「一次确认一批」成为可能，且确认动作仍然只有人能做。
 * 但**不再是工作项唯一的转正路径**（见下），也不再由建卡路径自动满足（工作项恒草稿）。
 *
 * 三条刻意的限制：
 *  - **只做一层**：协议写明「工作项不许再有工作项」，往下一层不存在，不必也不该递归
 *    （递归会把「只准一层」这条不变量的违背静默吞掉）；
 *  - **`enteredColumnAt` 一律不动**：本函数的既有语义就是「原地转正、不刷新进列时刻」，
 *    工作项照此——顺手刷新会让工作项的停滞天数归零，看起来像「刚进列」；
 *  - **一次 `persist()`**：归类与所有工作项都改完再写一遍盘。逐张写会写 N+1 次全量 `board.json`，
 *    中途失败还会留下「归类正式、部分工作项仍草稿」的半截状态。
 *
 * ## 工作项可以单独确认（用户 2026-12-17 拍板「工作项恒草稿、人确认才成立」）
 *
 * 建卡侧改成「工作项一律草稿」之后，如果这里仍拒工作项，AI 建的工作项就**没有任何确认入口**：
 * 上一层通常是已正式的归类（没有确认按钮、级联也不会触发），C 卡又不出——等于把工作项永久锁在草稿。
 * 所以放开：工作项与顶层卡一样，由人逐张确认（`confirmDraft` / IPC `taskboard:confirm-draft` /
 * C 卡三条路现在都通）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - 已结项 → `invalid`。
 *  - 非草稿卡也能调（幂等）：只清标记，`column` 与 `enteredColumnAt` 都不动；
 *    归类本来就是正式时，级联也只是把「已经是 `false` 的工作项」再置一遍 `false`，结果不变。
 */
export function confirmDraft(id: string, caller?: BoardCaller): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const denied = requireHuman<BoardCard>(caller, '确认草稿卡')
  if (denied) return denied
  const g = writableCard(id)
  if (!g.card) return g.reject
  const c = g.card

  const now = Date.now()
  c.draft = false
  c.dragged = false
  c.updatedAt = now
  /*
   * 级联：只扫一层（`parentId === id` 的工作项）。`cache` 里没有别的层级可扫——协议只准一层。
   * 不动 `enteredColumnAt`（见函数文档）。
   */
  for (const child of cache.values()) {
    if (child.parentId !== id) continue
    child.draft = false
    child.dragged = false
    child.updatedAt = now
  }
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * **换列的核心：校验 + 改内存，不写盘、不发广播。**
 *
 * 抽出来是为了让 `setColumn`（只换列）与 `setColumnWithNote`（换列 + 写一条退回依据评论）
 * 共用**同一份**校验。两份校验迟早漂，漂的方向是「有一条路径放行了不该放行的」
 * ——仓库明写的禁则，所以这里不是「为了少写几行」而拆。
 *
 * 调用方有两种，各自负责剩下的两件事（追加评论、`persist()`）：
 *  - `setColumn`：不改评论，直接 `persist()`；
 *  - `setColumnWithNote`：追加一条 `systemNote: 'rollback'` 的评论，再 `persist()`。
 *
 * 返回 `{ card }` 表示内存已改好、可以继续；`{ reject }` 表示原样返回给调用方。
 * **失败时签名为 `BoardWriteResult<BoardCard>`**（与各写入口一致）。
 *
 * 边界全在 `setColumn` 的文档里（非法列名 / 卡不存在 / 已结项 / AI 禁 cancel /
 * **向前目标一律拒**）；这里只多一条：**内存改动前的所有校验都已完成**，返回 `{card}` 后
 * 调用方不必再检查什么。
 */
function applySetColumn(
  cardId: string,
  column: BoardColumn,
  dragged: boolean,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): { card: BoardCard; reject?: undefined } | { card?: undefined; reject: BoardWriteResult<BoardCard> } {
  const g = writableCard(cardId)
  if (!g.card) return g
  const c = g.card
  /*
   * 校验用**全部列**（四列链 + cancel）：前端点「移到已取消」传的就是 `'cancel'`
   * （`BoardPane` 的 `moveCardToCancel`），用 `BOARD_COLUMN_ORDER` 会把它拒成
   * 「不是合法的列名」——那正是真机上最明显的一处失效。
   */
  if (!BOARD_ALL_COLUMNS.includes(column)) {
    return { reject: { ok: false, reason: 'invalid', message: `不是合法的列名：${String(column)}` } }
  }
  /*
   * **草稿卡不许推进列**（2026-12-17 补的确认门）。
   *
   * 「工作项恒草稿、人确认才成立」这条口径必须落在这里：界面上草稿卡只露「确认成立」按钮，
   * 用户视角看不出破绽，但人拖卡走 IPC、AI 走 `board_move`，都直接进本函数——
   * 守卫只做在界面等于没做（真机实测草稿卡能从「待澄清」推到「澄清确认」，`ok:true`）。
   *
   * **归类不受这条限制**：它是容器、不占列（见 `board-protocol.ts` 的 `cardType` 注释），
   * 自带的 `column` 是层级重构前留下的位置字段，推它不构成「把未确认的工作当成在办」。
   *
   * 文案要给出下一步：只说「草稿不能换列」会让 AI 以为该放弃换列，实际要做的是请人先确认。
   */
  if (draftNotConfirmed(c, [...cache.values()].some((x) => x.parentId === c.id))) {
    return { reject: { ok: false, reason: 'forbidden', message: draftNotConfirmedMessage(c) } }
  }
  const from = columnIndex(c.column)
  const to = columnIndex(column)
  if (!isHuman(caller)) {
    /*
     * AI 不能用「已取消」。`columnIndex('cancel') === -1`（它只查四列链），
     * 所以 `from < 0 || to < 0` 就已经把它排除了；但**必须显式拒绝并说明**——
     * 否则 `from === -1`（卡当前就在「已取消」）会落进下面的换列分支，被当成一次普通换列。
     *
     * 语义理由：「不做」是人的判断，不是模型推断的结果。AI 要标注不做，
     * 应该提一条决策或评论说明理由，由人来点那个按钮。
     */
    if (from < 0 || to < 0) {
      return {
        reject: {
          ok: false,
          reason: 'forbidden',
          message:
            '「已取消」是人的判断，AI 不能用它。要标注不做，请提一条决策或评论说明理由，由用户本人移到已取消。'
        }
      }
    }
  }
  /*
   * **向前一律拒（#51 审查）**：这里若放行前向目标，就绕过了 `advanceCard` 的逐列硬证据与
   * 里程碑——「`advanceCard` 是唯一向前写入口」必须由代码守住，不能靠调用方自觉。
   * AI 与人类同口径：IPC / 远程 / `board_move` 的向前分派本来就先判方向转 `advanceCard`，
   * 本函数只承载回退 / 取消 / 同列。放在草稿守卫与 AI 禁 cancel 之后，让那两条先给出各自的
   * 下一步文案。
   */
  if (isForwardColumn(c.column, column)) {
    return {
      reject: {
        ok: false,
        reason: 'invalid',
        message:
          `#${c.seq} 从「${BOARD_COLUMN_LABEL[c.column] ?? c.column}」到「${BOARD_COLUMN_LABEL[column] ?? column}」` +
          `是向前推进，这里只做回退 / 取消 / 同列；向前请经 advanceCard（逐列硬证据与里程碑强制校验，证据齐可一次跨多列）。本次未写入。`
      }
    }
  }
  const now = Date.now()
  if (c.column !== column) {
    c.column = column
    c.enteredColumnAt = now
  }
  c.dragged = dragged === true
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '换列')
  return { card: c }
}

/**
 * 换列自动回刷的里程碑 `stage`：只有「往前推进到某一步」才有，回退 / 同列 / 取消都没有。
 *
 * 映射按**目标列**（推进到这个列 = 走完了这一环）：`clarified` 走完澄清 → `clarify`，
 * `planned` 方案定了 → `plan`，`building` 动手 → `build`。协议里剩下三个 stage
 * （`cr` / `verify` / `close`）不对应任何列，仍由模型在真正发生时自己回刷。
 */
export function columnMilestoneStage(column: BoardColumn): BoardMilestone['stage'] | undefined {
  if (column === 'clarified') return 'clarify'
  if (column === 'planned') return 'plan'
  if (column === 'building') return 'build'
  return undefined
}

/**
 * 换列（回退 / 取消 / 同列）。
 *
 * ## 向前推进只走 `advanceCard`（#51）
 *
 * 往前（任意格数）一律不由本函数承载：`applySetColumn` 用 `isForwardColumn` 拒绝并指向
 * `advanceCard`——逐列硬证据与经过列里程碑在那里强制，证据齐可一次跨多列。
 * 人类拖动 / AI `board_move` / 远程的向前分派都先转 `advanceCard`；本函数照常放行回退
 * （跨格不限，方案 D13）、取消与同列。`setColumnWithNote` 与 `restoreColumn` 的向前目标同样被拒。
 *
 * 边界：
 *  - 非法列名 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 列没变（原地拖）→ 允许，**不刷新 `enteredColumnAt`**（拖回原列不该重置停滞计时）。
 *  - **向前目标 → `invalid`**（指向 `advanceCard`，零写入）。
 *
 * 校验与内存改动在 `applySetColumn`（与 `setColumnWithNote` 共用），本函数只负责落盘。
 */
export function setColumn(
  cardId: string,
  column: BoardColumn,
  dragged: boolean,
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  /*
   * 包事务（#51）：`persist()` 返回 false 时内存改动整体还原并返回 `write-failed`。
   * 原先 `if (!persist()) return write-failed` 只报错不回滚，界面看到「列没变」但内存/广播是
   * 新列，下次广播又跳回去。
   *
   * 向前推进已被 `applySetColumn` 拒绝，自动回刷里程碑只在 `advanceCard` 里（与换列同一次
   * `persist()`），所以这里不再按方向补里程碑。
   */
  return transaction(() => {
    const g = applySetColumn(cardId, column, dragged, caller, claimFrom)
    if (!g.card) return g.reject
    /* 事务内只标记脏；退出时统一落一次盘，失败由 `transaction()` 回滚。 */
    persist()
    return { ok: true as const, card: g.card }
  })
}

/**
 * **换列 + 记一条退回依据**，只落盘一次、只广播一次。
 *
 * ## 为什么必须合成一次 `persist()`
 *
 * 若拆成「先 `setColumn` 再 `addComment`」：
 *  - 顺序正：中间落盘 + 广播一次 → 别的窗口先看到「列变了、没有依据」，再看到「依据补上了」。
 *  - 顺序反：换列被拒（向前走退回入口被拒）时评论已经写进去 → 留下一条「有依据但没退」的孤儿评论。
 * 两者都是用户能看见的半途状态。合成之后要么全成、要么全不成。
 *
 * ## 为什么不能复用 `addComment`
 *
 * `addComment` 自己会 `persist()` 一次，而且会 `enqueueBoardComment(c, comment)` 起唤醒队列。
 * 退回依据是**系统留痕**，不该唤醒会话去处理它（那会让 AI 对着自己的依据再回一轮）。
 * 所以这里直接构造一条 `systemNote: 'rollback'` 的评论塞进 `c.comments`——
 * 与 `addComment` 里那段构造评论的代码是同一形状，但**故意不带入队**。
 * 协议里 `BoardCommentInput.systemNote` 的注释写明「人写评论不传」，正是这个用途。
 *
 * ## 边界
 *
 * - 全部换列校验走 `applySetColumn`（**不在这里复制**）：非法列名 / 卡不存在 / 已结项 /
 *   AI 禁 cancel / **向前目标**，任何一条被拒时**评论一个字都不写**。
 * - 向前目标在 `body` 回落 `setColumn` 之前先由本函数拒（给出「退回入口」文案）；
 *   `applySetColumn` 里还有同一道真守卫兜底（`advanceCard` 是唯一向前写入口）。
 * - `note.body` trim 后为空 → 直接走 `setColumn`（没依据可写，不该凭空塞一条空评论）。
 * - `note` 的 `authorId` / `authorName` 由调用方给（`runBoardMove` 用 `aiCaller(ctx)`）。
 */
/**
 * 目标列是否**严格在当前列之后**（四列链内；`cancel` 与非法列名不在链上，不算向前）。
 *
 * #51：`applySetColumn`（`setColumn`）、`setColumnWithNote`、`updateCard` 与 `restoreColumn`
 * 都不承载「向前推进」——向前一律转 `advanceCard`。各处写入之前判方向共用这一个判据，别各写一份。
 */
function isForwardColumn(from: BoardColumn, to: BoardColumn): boolean {
  const fromIdx = columnIndex(from)
  const toIdx = columnIndex(to)
  return fromIdx >= 0 && toIdx > fromIdx
}

export function setColumnWithNote(
  cardId: string,
  column: BoardColumn,
  note: { authorId: string; authorName: string; body: string },
  caller?: BoardCaller,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  ensureLoaded()
  /*
   * #51：向前写列不得从这条退回入口绕过推进门（`advanceCard` 是唯一向前写入口：逐列硬证据 +
   * 经过列里程碑；`applySetColumn` 里另有同一道守卫）。这里**在 `body` 为空回落 `setColumn`
   * 之前先判**：一是给出「退回入口」的专属文案，二是空 note 的请求不必多走一层事务。
   * 先过 `writableCard`（不存在 / 已结项 / 回收站的拒绝权在它那里），再判方向。
   */
  const g0 = writableCard(cardId)
  if (!g0.card) return g0.reject
  const cur = g0.card
  if (isForwardColumn(cur.column, column)) {
    return {
      ok: false,
      reason: 'invalid',
      message:
        `#${cur.seq} 从「${BOARD_COLUMN_LABEL[cur.column] ?? cur.column}」到「${BOARD_COLUMN_LABEL[column] ?? column}」` +
        `是向前推进，不走退回入口（这里只写退回依据）；向前请经 advanceCard（逐门证据与里程碑会被强制校验）。本次未写入。`
    }
  }
  const body = typeof note?.body === 'string' ? note.body.trim() : ''
  const authorId = typeof note?.authorId === 'string' ? note.authorId.trim() : ''
  /* 没有依据可写 → 退回普通换列（不要让调用方各判一次「reason 空不空」）。 */
  if (!body || !authorId) return setColumn(cardId, column, false, caller, claimFrom)

  /* 包事务（#51）：落盘失败时列、评论与里程碑一起还原（原先只返回 write-failed 不回滚）。 */
  return transaction(() => {
    const g = applySetColumn(cardId, column, false, caller, claimFrom)
    if (!g.card) return g.reject
    const c = g.card

    /*
     * 追加系统留痕评论。写在 `applySetColumn` 之后：换列已被接受，评论不可能白写。
     *
     * `systemNote: 'rollback'` 是协议里已有的值域（`BoardComment.systemNote`），
     * 语义就是「系统写入的退回依据」，因此**不需要新增协议字段**。
     */
    c.comments.push({
      id: randomUUID(),
      authorId,
      authorName: typeof note.authorName === 'string' && note.authorName.trim() ? note.authorName.trim() : authorId,
      createdAt: Date.now(),
      body,
      systemNote: 'rollback',
      /* 系统留痕恒记录型（不挡澄清门），与 `addComment` 对 `systemNote` 的口径一致。 */
      blocking: false,
      /* 退回依据是系统代笔的事件（与 `systemNote` 分工见协议 `BoardComment.kind`）：细类看
         `systemNote`（'rollback'），上位类别是 `event`。这里与 `addComment` 的推导口径一致。 */
      kind: 'event'
    })
    c.updatedAt = Date.now()

    persist()
    return { ok: true as const, card: c }
  })
}

/**
 * 撤销一次「推进到下一列」：把 `column` / `enteredColumnAt` / `dragged` 一并还原。
 *
 * ## 为什么不能复用 `setColumn` 或 `updateCard`
 *
 * 两者都会在「列变了」时把 `enteredColumnAt` 刷成 `Date.now()`
 * （`setColumn` 见上方 `if (c.column !== column)`；`updateCard` 里同一段），
 * 并且 `setColumn` 必然重写 `dragged`。撤销回原列，恰恰最不该动这两点：
 *  - `enteredColumnAt` 被刷新 → 停滞天数归零，「这张卡在列里待了 12 天」这个事实被抹掉；
 *  - `dragged` 被置 true → 卡面冒出「手工改列，未确认」徽标，还得多点一次「确认留在此列」。
 * 所以撤销是「还原一个快照」，不是「再做一次换列」。`BoardCardUpdate` 也没有
 * `enteredColumnAt` 这个字段，走 `update` 拼不出来。
 *
 * ## 为什么做成一个服务函数而不是渲染层连调两次 IPC
 *
 * 渲染层若先 `setColumn` 再 `update`，中间有一次落盘 + 一次 `emitChanged()` 广播：
 * 别的窗口会先看到「列变了、时间戳归零、待确认」，再看到「标记清了」。
 * 合成一个函数后只有一次内存改动、一次 `persist()`、一次广播。
 *
 * ## 竞态校验（**这条是安全阀，不能省**）
 *
 * 撤销入口挂在 8 秒的 toast 上，这期间用户可能已经对同一张卡做了别的操作
 * （又推一次、拖走、进详情改列）。撤销是**回写旧快照**，盲写会把用户后来的操作覆盖掉。
 * 所以调用方必须传 `expectColumn`（撤销时卡应该还在的那一列），
 * 当前列已经不是它就拒绝（`conflict`）——**放弃撤销比覆盖用户的新操作好**。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`；已结项 → `invalid`（结项的卡不许被撤销动作改列）。
 *  - `expectColumn` 与当前列不符 → `conflict`，带 `card` 让界面显示现状。
 *  - `column` 非法 → `invalid`。
 *  - `enteredColumnAt` 传 `undefined` = **删掉该字段**（回到老数据的「缺省」口径，
 *    `daysInColumn` 会回退到别的判据）。传数字才写。这是有意的：撤销要还原「当时有没有」，
 *    而不是统一填一个时间。
 *  - **不动 `updatedAt` 的旧值**：见下面那段注释——它答「有人在管吗」，撤销本身也是一次活动。
 */
export function restoreColumn(
  cardId: string,
  snapshot: { column: BoardColumn; enteredColumnAt?: number; dragged?: boolean },
  expectColumn?: BoardColumn
): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!snapshot || !BOARD_ALL_COLUMNS.includes(snapshot.column)) {
    return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(snapshot && snapshot.column)}` }
  }
  if (expectColumn !== undefined && c.column !== expectColumn) {
    return {
      ok: false,
      reason: 'conflict',
      message: `这张卡现在在「${c.column}」，不在撤销时的那一列，未还原（避免覆盖你后来的操作）`,
      card: c
    }
  }
  /*
   * #51：撤销只还原到当前列或更靠前的列（回退 / 取消）。快照若指向更靠后的列，那是一次
   * 向前写列——不得从这里绕过推进门（`advanceCard`），整体拒绝、零写入。
   */
  if (isForwardColumn(c.column, snapshot.column)) {
    return {
      ok: false,
      reason: 'invalid',
      message:
        `撤销只能还原到当前列或更靠前的列：快照里的「${BOARD_COLUMN_LABEL[snapshot.column] ?? snapshot.column}」` +
        `在当前列「${BOARD_COLUMN_LABEL[c.column] ?? c.column}」之后，属于向前推进；向前请经 advanceCard。本次未还原。`,
      card: c
    }
  }
  /*
   * 包事务（#51 审查）：`persist()` 失败时把列 / 进列时刻 / dragged / updatedAt 整体还原——
   * 原先只返回 `write-failed` 却把改动留在内存里，文案写「内存已还原」与事实相反。
   * 校验（列名 / conflict / 向前拒）已在事务外先判完，事务内只做还原 + 落盘。
   */
  return transaction(() => {
    c.column = snapshot.column
    if (typeof snapshot.enteredColumnAt === 'number' && Number.isFinite(snapshot.enteredColumnAt)) {
      c.enteredColumnAt = snapshot.enteredColumnAt
    } else {
      delete c.enteredColumnAt
    }
    /* `dragged` 是必选布尔（`normalizeCard` 缺省为 false），直接赋值即可；
       快照没给（`undefined`）就落到 false，与读盘口径一致。 */
    c.dragged = snapshot.dragged === true
    /*
     * **`updatedAt` 不还原成旧值**。
     *
     * 它答的是「这张卡有人在管吗」（协议 `BoardCard.updatedAt` 的注释），
     * 而「用户点了推进又撤销」本身就是一次真实的人为动作 —— 把它退回旧值等于声称
     * 「从没人碰过这张卡」，那是伪造。停滞看的是 `enteredColumnAt`（这一列里待了多久），
     * 与 `updatedAt` 各答一件事，撤销只需要修前者。
     */
    c.updatedAt = Date.now()
    persist()
    return { ok: true as const, card: c }
  })
}

/**
 * 保存卡详情那组字段（描述 / 优先级 / 标签）。
 *
 * ## 为什么不并进 `updateCard`
 *
 * 界面把「协议字段」与「详情字段」分成两个入口调用（`update` 改标题/列/owner，
 * `saveDetail` 改描述/优先级/标签）。语义上它们都是「改这张卡」，所以这里**直接转发**给
 * `updateCard`——不另写一套合并逻辑，那必然与 `updateCard` 漂移。
 *
 * 为什么还要这个函数：`saveDetail` 的入参是 `Partial<BoardCardDetailFields>`（含 `commits`
 * 等界面自造字段）。这里只挑出**协议认可**的三个，其余忽略——
 * 特别是 `enteredColumnAt` 必须忽略：停滞只由换列驱动，任何别的写入把它刷新一遍，
 * 「23 天没换列」这个信号就没了（见协议里 `enteredColumnAt` 的说明）。
 *
 * 边界：
 *  - `patch` 里有 `commits` → **忽略**。挂提交走 `addCommit`（那里有幂等去重），
 *    走这条路会把整个数组覆盖掉，两条机制各报一次时后写的把先写的冲掉。
 *  - `patch` 为空 / 全是被忽略的键 → 仍返回成功（`updatedAt` 会刷新一次）。
 *    不报错的理由：界面「点一下同优先级取消」会传 `priority: undefined`，那是正常操作。
 *  - 卡不存在 / 已结项 → 转发 `updateCard` 的结果。
 */
export function saveDetail(cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const input: BoardCardUpdate = { id: cardId }
  const p = (patch ?? {}) as Record<string, unknown>
  if (typeof p.description === 'string') input.description = p.description
  /*
   * 优先级要区分「键在、值为 undefined」与「键根本不在」：
   *  - 键在且为 `null` / `undefined` → 取消优先级（界面再点同一档 = 取消，传的就是 undefined）；
   *  - 键不在（只改 tags / description）→ **不碰**优先级。
   * 用 `'priority' in p` 判断，不能用 `p.priority === undefined`——后者对两种情形都为真，
   * 会把「只改标签」变成「顺手清掉优先级」。
   */
  if ('priority' in p) {
    if (p.priority === null || p.priority === undefined) input.priority = null
    else if (BOARD_PRIORITIES.includes(p.priority as BoardPriority)) input.priority = p.priority as BoardPriority
  }
  if (Array.isArray(p.tags)) input.tags = cleanTags(p.tags)
  /* 详情页改描述 = 人在改：历史记录里 `by` 要写成 `user`（AI 走 `board_update` 工具是 `ai`）。 */
  return updateCard(input, BOARD_HUMAN_CALLER)
}

// ── 结项 ────────────────────────────────────────────────────────────────────

/**
 * 结项：写入 4 项 + `closedAt`，此后这张卡不再出现在 `listCards()` 与广播里。
 *
 * ## 为什么这里**不**查 `historyLocked()`
 *
 * `main/services/AGENTS.md` 要求「改写会话历史的入口在自己的入口上查锁」。逐条对照
 * `chat-locks.ts:28` 那三个集合（`busySessions` / `compacting` / `rewinding`）：
 *
 *  - 它们守的是 `StoredSession.messages` —— 回合进行中追加、压缩原地 splice、回滚换新数组，
 *    三者交错会丢内容。
 *  - **本函数只改 `~/.deva-plus/board.json` 里的一张卡**，不读也不写任何会话、不碰 `messages`、
 *    不起轮、不删轮。`BoardCard` 上的 `sessionId` 只是一个**来源标记**（这张卡从哪个对话提出来的），
 *    结项不写回那个会话。
 *  - 因此它与会话历史是**两个不相交的存储**，查锁不会带来任何保护，只会造成
 *    「会话正忙时不让结项」这种用户看不出理由的拒绝。
 *
 * 若将来结项要顺手归档进会话、或触发一轮总结，**那时必须回来补锁检查**。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - **卡不存在** → `not-found`。
 *  - **卡已经结项过** → `invalid`（不是 `forbidden`：这是状态冲突，不是权限问题）。
 *    **不覆盖原 `closeout`**：结项是终态，4 项是这张卡的结论。重复提交（双击、脚本重跑）
 *    若覆盖，第一次填的内容会无声消失。
 *  - **4 项里有空字符串** → 照存，**不拒**。界面提交前已拦，但 IPC 可能被脚本直调；
 *    主进程这侧的立场是「存下来、别丢用户填的东西」。
 *  - **并发：结项的同时界面又拖了这张卡** → IPC 串行。结项后 `setColumn` / `updateCard`
 *    会被 `isClosed` 拦下（`invalid`），不会出现「卡不显示但列变了」。
 *  - **写入 board.json 失败** → `write-failed` 且带 `card`（内存已标结项）。
 *    界面此时已把卡从列表拿掉，重开应用后它还会回来——提示「未保存」是对的。
 */
export function closeoutCard(cardId: string, values: BoardCloseoutValues): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const c = cache.get(cardId)
  if (!c) return { ok: false, reason: 'not-found', message: noCardContent(cardId) }
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张卡已经结项过（${new Date(c.closedAt as number).toLocaleString()}），不覆盖原结论`,
      card: c
    }
  }
  /*
   * **回收站里的卡不能结项**。同 `deleteCard`：这里没有用 `writableCard`——它对回收站
   * 只说「先恢复再操作」，而结项该说的是「它已经不在看板上」。
   *
   * 为什么要补这一道：其余写入口都经 `writableCard` 自动被拦，唯独这里自己取卡，
   * 于是回收站卡能被结项，`closedAt` 与 `discardedAt` 同时存在——违反
   * `board-archive.ts` 文件头不变量 1（两者互斥）。
   *
   * 顺序同 `isDiscarded` 的注释：先判结项（一张两个标记都有的卡按已结项处理，该说的
   * 是「已经结项过」而不是「在回收站里」）。
   *
   * **只能在「实现中」结项**（§5.4），**归类卡除外**（#51：归类卡不占列，旧卡卡可能停在
   * `clarify` 之类的列里，结项不依赖列）。
   *
   * 前端 `isLastColumn()` 只在 building 画结项入口，所以正常点不到别处；这里是后端把关：
   * 脚本 / 旧版本 / 并发（卡在用户打开结项页期间被人拖回前几列）都能绕过前端。
   * 允许从任意列结项会让「结项」脱离「这道门已经过了」这个前提，
   * 变成一张还没开工的卡也能被标记成做完。
   *
   * 为什么放在「已结项」判断**之后**：一张已结项的卡（哪怕它在 clarify）重复结项时，
   * 该说的是「已经结项过、不覆盖原结论」（说得清是哪次），而不是「只能在实现中结项」
   * （会让用户以为结项没成功、去把列拖到 building 再结一次）。
   */
  const cards = [...cache.values()]
  const isCategory =
    effectiveCardType(c, cards.some((x) => x.parentId === c.id)) === 'category'
  if (!isCategory && c.column !== 'building') {
    return {
      ok: false,
      reason: 'invalid',
      message: `只能在「${BOARD_COLUMN_LABEL.building}」结项（当前在「${BOARD_COLUMN_LABEL[c.column] ?? c.column}」）`,
      card: c
    }
  }
  if (isDiscarded(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张卡在回收站里（${new Date(c.discardedAt as number).toLocaleString()} 移入），不能结项`,
      card: c
    }
  }
  /*
   * **结项准入**（决策 C/5 + 留痕完整性）：工作项没结算完、留痕缺项 → 拒。
   *
   * 与 `tools.ts` 的 `runBoardProposeCloseout` **共用 `closeoutGate`**：人拖结项与会话里提议结项
   * 是两条路，任何一条少查一次就等于留了一个绕过口。判据见 `.deva/qa/check-board-conversation-sync.cjs`。
   *
   * 位置在「列 / 回收站」之后：那些是「这张卡现在根本不该结」的理由，说得更准；
   * 修完准入条件才能谈缺什么。
   */
  const gate = closeoutGate(c, cards, closeoutTestGap, { ...gateOpts(), digest: cardDigestForGate(c) })
  if (!gate.ok) return { ok: false, reason: 'invalid', message: gate.message, card: c }
  const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  // `closedAt` 由主进程铸，不信调用方传的值（脚本可能传未来时间，让归档排序错乱）。
  const now = Date.now()
  c.closeout = {
    stable1: s(values?.stable1),
    stable2: s(values?.stable2),
    improve1: s(values?.improve1),
    improve2: s(values?.improve2),
    closedAt: now
  }
  c.closedAt = now
  c.updatedAt = now
  /*
   * **结项自己也回刷一条 `close` 里程碑**（`.deva/art/article.md:129` 那六个节点里的
   * 「验收通过」之后就是结项；协议的 `stage` 六值里有 `close`）。
   *
   * 为什么不交给 AI 去写：结项是**用户点的**，AI 可能根本没参与（脚本 / 旧版本直接调 IPC）。
   * 让 AI 写的话，一张卡结了项却没有 `close` 事件，时间线就断了——而「结项发生在这个时刻」
   * 是落盘这一刻的事实，谁触发都该记。
   *
   * 与 AI 写的 `close` 不重复：AI 写的那条是「我判断可以结了」（可能带 detail / link），
   * 这条是「用户确认结了」。两条时间相邻、主体不同，都在时间线上才有意义。
   * 若 AI 已经写过后再结项，这里**照写不误**——不去猜「上一条是不是就是这件事」，
   * 因为猜错会丢掉「用户确认」这个事实。
   *
   * title 只说事实、不做总结：结项的结论在 `closeout` 四项里，里程碑不是它的副本
   * （同 `BoardCloseout` 那段「事件不是知识」）。
   */
  const milestones = c.milestones ?? []
  c.milestones = [
    ...milestones,
    {
      id: randomUUID(),
      at: now,
      stage: 'close' as const,
      title: `结项：${BOARD_COLUMN_LABEL.building}列 → 已结项`,
      detail: `由用户确认收口；结项结论见「已结项」四项`
    }
  ].slice(-MAX_MILESTONES)
  /*
   * ⚠️ **这里绝不能改 `c.column`**。
   *
   * `reopenCard`（`board-archive.ts`）靠「`column` 现值就是结项时那一列」让卡回到原列，
   * 协议里因此**故意没有** `closedFromColumn` 字段。一旦在结项时顺手挪列（哪怕是「结项后
   * 自动归到某列」这种看起来无害的规则），重开就会把卡送到一个它从没待过的列，
   * 而用户看不出原因。真要那么做，必须先在协议里加 `closedFromColumn`。
   */
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已结项，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}
