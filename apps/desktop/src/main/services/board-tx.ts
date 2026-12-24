/**
 * 看板写入的**事务壳**（M2）：把「多步写」收成一次落盘，失败则整体回滚内存。
 *
 * ## 为什么需要它
 *
 * M2 的确认写入有两处天然是多步的：
 *
 * - B 卡「创建并认领」= `createCard` + `claimCardByHuman` 两步；
 * - C 卡「确认成立」= `confirmDraft` + `claimCardByHuman` 两步。
 *
 * 而**现有的每个写入口都自己 `persist()`**（`board-card.ts` 九处、`board-claim.ts` 两处…），
 * 直接连调两步的后果有三个，每一个都很难查：
 *
 *  1. **落盘两次、广播两次**：界面上会看到卡先出现一次、再变一次，中间那帧是「无主正式卡」；
 *  2. **第二步失败会留下半成品**：卡已经正式了、`claims` 还是空的。界面显示「创建并认领成功」
 *     （第一步成了），而认领悄悄没发生——用户不会发现，只有数据错；
 *  3. **两步之间没有一致性**：`claims` 与 `draft` 是同一个语义动作的两面，不该有中间态。
 *
 * ## 做法（与 `setColumnWithNote` 同构，但反过来）
 *
 * `setColumnWithNote` 的做法是「校验 → 改内存 → 一次性 persist」，即**把 persist 挪到最后**。
 * 这里做同一件事，只是步数不固定：`transaction(fn)` 期间**把 persist 拦下来**（改成只标记脏），
 * `fn` 里各写入口照常调用（它们的校验、内存改动全都照旧），退出时统一落**一次**盘。
 *
 * **全程同步**：`chat:resolve-req` 是 IPC（本身就同步返回），且各写入口全是同步函数。
 * 做成 async 会让每个调用点都变成 Promise，`confirmCreateAndClaim` 也就不再能直接
 * `if (!r.ok)` 判断了——那会把失败分支推给异步，错的概率比省下的代码大。
 *
 * ## 回滚为什么必须在这里做（不能指望 persist）
 *
 * `persist()` 失败**不回滚内存**——它只是返回 false，内存里已经是新值了（`board-store.ts:291` 起，
 * 那是既有约定：广播描述内存态，与磁盘是否写成无关）。这对单步写入可接受（调用方拿到
 * `write-failed` 自己决定），对多步就是灾难：一半成功一半失败还全写进了内存。
 * 所以事务壳自己抓三重快照（`cache` / `projectCache` / `lastSeq`），失败时整体还原。
 *
 * ## 边界（如果我错了，怎么看得出来）
 *
 *  - `fn` 抛异常 → 回滚 + 原样抛出去（不吞：调用方要知道发生了什么）；
 *  - `fn` 返回 `{ok:false}` → 回滚 + 原样返回（回滚是因为 `fn` 可能改到一半才失败）；
 *  - `persist()` 失败 → 回滚 + 返回 `write-failed`（**这是本文件存在的首要理由**）；
 *  - **嵌套调用** → 内层不再单独落盘，由最外层统一负责（否则内层一次、外层一次，又回到两次落盘）；
 *  - 事务期间**不广播**：只在最外层退出时落盘，`persist()` 自己会广播。
 *    中途想看板子的话会拿到改了一半的内存态 —— 事务里**不许**在写操作之间拿它做判断。
 */
import type { BoardCard, BoardProject, BoardWriteResult } from '../../shared/board-protocol'
import type { DiskBaselineSnapshot } from './board-merge'
import { writeFailedText } from './board-write-state'

/** 事务嵌套深度。0 = 不在事务里。 */
let depth = 0
/** 事务期间是否发生过真实的内存改动（决定退出时要不要落盘）。 */
let dirty = false
/** 后端三件（由 `board-store` 注入，避免两文件互相 import）。 */
let persistImpl: (() => boolean) | null = null
let snapshotImpl: (() => BoardSnapshot) | null = null
let restoreImpl: ((s: BoardSnapshot) => void) | null = null

/**
 * 事务快照。四个字段**缺一不可**：
 *
 *  - `cards`：写入口改的是 `cache` 里的**对象本身**（`c.title = …`），不是替换对象，
 *    所以必须深拷贝——浅拷贝一份 Map 出来，改的仍是同一批对象，回滚等于没回滚；
 *  - `projects`：同理（改项目名 / 归档态是就地改对象）；
 *  - `lastSeq`：`createCard` 会 `nextSeq()`。不回滚它，一次失败的事务会永久吃掉一个序号
 *    （`seq` 不复用的约定见 `nextSeq()`），卡号出现空洞；
 *  - `cardContentHashes`：`persist()` 按「内容哈希有没有变」决定 `revision++`。不回滚它，
 *    失败事务已经把新哈希记进内存却还原了卡内容，下一次成功落盘会误判「内容没变」，
 *    `revision` 少加一次（#51 推进门事务回归时发现）。
 */
export interface BoardSnapshot {
  cards: Map<string, BoardCard>
  projects: Map<string, BoardProject>
  lastSeq: number
  cardContentHashes: Map<string, string>
  /**
   * #85：与盘上同步的基线（每卡 / 每项目指纹 + 盘上文件指纹，见 `board-merge.ts` 的 `DiskBaseline`）。
   *
   * 事务退出时 `persist()` 可能先把外部写入合并进内存再写盘；若写盘失败要回滚，基线也必须
   * 一起退回旧值——否则下次写盘会以为「盘上没变」而直接拿回滚后的旧内存覆盖掉别人的写入。
   */
  diskBaseline: DiskBaselineSnapshot
}

/** 由 `board-store.ts` 在模块尾部调用一次（依赖方向：store → tx，本文件不 import store）。 */
export function installTxBackend(backend: {
  persist: () => boolean
  snapshot: () => BoardSnapshot
  restore: (s: BoardSnapshot) => void
}): void {
  persistImpl = backend.persist
  snapshotImpl = backend.snapshot
  restoreImpl = backend.restore
}

/** 事务里调 `persist()` 时改调它：只标记，不写盘。 */
export function markTxDirty(): void {
  dirty = true
}

/**
 * 当前是否在事务里。`board-store.ts` 的 `persist()` 据此决定「写盘还是只标记」。
 *
 * 导出而不是让 store 自己维护一个标志：两个文件各存一份状态迟早不同步
 * （一处提前清零 → 事务内的写直接落盘 → 又回到两次落盘）。
 */
export function inTransaction(): boolean {
  return depth > 0
}

/**
 * 在一个事务里跑 `fn`：期间所有 `persist()` 只标记、不写盘；退出时统一落一次盘。
 *
 * 返回值与 `fn` 相同（含 `BoardWriteResult` 的失败分支），只多一种情况：`fn` 全部成功
 * 但落盘失败 → 回滚后返回 `write-failed`。
 *
 * 嵌套：内层直接跑 `fn`，不落盘、不回滚（回滚交给最外层，它才有多步的全貌）。
 */
export function transaction<T>(fn: () => T): T {
  if (depth > 0) return fn()
  if (!persistImpl || !snapshotImpl || !restoreImpl) {
    // 后端没装（只可能发生在模块初始化顺序出错时）：**不静默降级**，直接抛。
    throw new Error('board-tx 未安装后端（installTxBackend 未被调用）')
  }
  const before = snapshotImpl()
  depth = 1
  dirty = false
  let result: T
  try {
    result = fn()
  } catch (e) {
    depth = 0
    dirty = false
    restoreImpl(before)
    throw e
  }
  depth = 0
  const touched = dirty
  dirty = false

  /*
   * `fn` 自己返回了失败 → 回滚。它可能改到一半才失败（`createCard` 成功、`claimCardByHuman` 被拒），
   * 那些内存改动不能留。`touched` 只用来跳过一次无意义的深拷贝还原。
   */
  if (isFailedResult(result)) {
    if (touched) restoreImpl(before)
    return result
  }

  /* 一步都没改（全是读操作 / 全被前面的校验拒掉）→ 不写盘，省一次广播。 */
  if (!touched) return result

  if (!persistImpl()) {
    restoreImpl(before)
    return writeFailed() as T
  }
  return result
}

/** `BoardWriteResult` 的失败分支（`ok: false`）。 */
function isFailedResult(v: unknown): v is BoardWriteResult<never> {
  return !!v && typeof v === 'object' && (v as { ok?: unknown }).ok === false
}

function writeFailed(): BoardWriteResult<never> {
  return {
    ok: false,
    reason: 'write-failed',
    message: writeFailedText('内存已更新，但写入 board.json 失败（本次改动已整体回滚）')
  }
}