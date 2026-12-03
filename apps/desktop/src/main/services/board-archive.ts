/**
 * 看板 · 回收站与归档（软删 / 已结项列表 / 恢复 / 重开）。
 *
 * ## 为什么单独一个文件
 *
 * `board.ts` 已经 3000 行出头，远超仓库「源文件超过约 800 行就新功能放新模块」的硬线。
 * 这一块（回收站 + 归档）是自成一体的读写面，只依赖 `board.ts` 的几个模块私有设施
 * （`cache` / `ensureLoaded` / `persist` / `writableCard` / `isClosed` / `isDiscarded`），
 * 所以把它整块搬出来，而**不是**继续往 `board.ts` 追加。
 *
 * 设施一律从 `board.ts` 导进来复用（它那边 `export` 出来的都是主进程内部符号，
 * 没有进 `shared/` 协议）。**不要在这里重写一份** `writableCard` / `persist`：
 * 两份守卫迟早漂，漂的方向是「有一处放行了不该放行的」。
 *
 * ## 这一块的三个不变量（改之前先读）
 *
 * 1. **`closedAt` 与 `discardedAt` 互斥，结项优先**（协议 `discardedAt` 的注释）。
 * 2. **恢复 / 重开都不改 `seq`**（卡号不复用：`#7` 回来还是 `#7`），也不改 `column`
 *    （回原列：`closeoutCard` 不改 `column`，所以现值就是结项时那一列；软删同理）。
 * 3. **写盘一律走 `persist()`**（它内部是 `writeFileAtomic`），不在这里手写 tmp+rename。
 */
import {
  type BoardCaller,
  type BoardCard,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { cache, ensureLoaded, isClosed, isDiscarded, persist, requireHuman } from './board'

/**
 * 回收站保留窗口：30 天。
 *
 * **只在读取时过滤，不在磁盘上删**（`listTrash` 的 TTL 判断）。理由：自动删是真删用户数据，
 * 一旦判断错（时钟跳变、用户手改文件）不可恢复。界面显示「已超过保留期」即由这个值推出来。
 */
export const BOARD_TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 回收站列表（`discardedAt` 有值且**未结项**），按丢弃时间降序（刚丢的在最上面）。
 *
 * 为什么过滤掉已结项的：两者语义互斥（见文件头不变量 1）。同时带两个标记的卡（手改文件
 * 才可能出现）按**已结项**处理——它属于历史，不属于「我不做了」。
 *
 * 为什么还要过滤 TTL 过期的：保留窗口是 30 天，过期的不再显示。**但它们仍在 `board.json` 里**
 * （不自动删，见 `BOARD_TRASH_TTL_MS` 的注释）。
 */
export function listTrash(): BoardCard[] {
  ensureLoaded()
  const now = Date.now()
  return [...cache.values()]
    .filter((c) => isDiscarded(c) && !isClosed(c))
    .filter((c) => now - (c.discardedAt as number) <= BOARD_TRASH_TTL_MS)
    .sort((a, b) => (b.discardedAt as number) - (a.discardedAt as number))
}

/**
 * 从回收站恢复：清 `discardedAt`，**回原列、`seq` 不变**。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - **不在回收站 → `invalid`**（幂等失败，与 `archiveProject` / `deleteCard` 同口径）。
 *    静默成功会让用户以为「恢复了一个本来就在看板上的卡」，他点错了卡也无从发现。
 *  - 已结项的卡 → `invalid`（结项优先；它压根不该在回收站里，手改文件才会出现）。
 *  - 不刷新 `enteredColumnAt`：卡回到原列，那张卡在列里的停滞天数接着算——
 *    在回收站待的几天不是「在列里等」，但也**不该**因为丢过一次就重置停滞计时
 *    （重置会让你以为它刚进列，掩盖它其实已经躺了很久）。
 */
export function restoreDiscarded(id: string): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const denied = restoreGuard(id)
  if (denied) return denied
  const c = cache.get(id) as BoardCard
  delete c.discardedAt
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已恢复，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 恢复前的三态校验，抽出来让 `restoreDiscarded` 的本体只剩「改 + 落盘」。
 *
 * 顺序有意义：`not-found` → 已结项 → 不在回收站。
 * 先判结项再看 `discardedAt`，才能给出一句准确的「已结项」而不是「不在回收站」。
 */
function restoreGuard(id: string): BoardWriteResult<BoardCard> | null {
  const c = cache.get(id)
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${id}` }
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张卡已经结项（${new Date(c.closedAt as number).toLocaleString()}），不在回收站里；要退回看板请用「重新打开」`,
      card: c
    }
  }
  if (!isDiscarded(c)) {
    return { ok: false, reason: 'invalid', message: '这张卡不在回收站里', card: c }
  }
  return null
}

/**
 * 已结项列表（有 `closedAt` 的卡），按结项时间降序（刚结的在上）。
 *
 * 含在回收站里的卡吗：**不含的必要都没有** —— 结项与软删互斥，一张卡不会同时是两者。
 * 所以这里不需要额外过滤 `discardedAt`（与分析同口径，`listTrash` 也不必过滤 `closedAt`
 * 之外的什么）。
 */
export function listClosed(): BoardCard[] {
  ensureLoaded()
  return [...cache.values()].filter((c) => isClosed(c)).sort((a, b) => (b.closedAt as number) - (a.closedAt as number))
}

/**
 * 重新打开一张已结项的卡：清 `closedAt` / `closeout`，让它回到看板。
 *
 * ## 为什么「回原列」不需要额外字段
 *
 * `closeoutCard` **不改 `column`**（它只写 `closeout` / `closedAt` / `updatedAt`），
 * 所以卡片上的 `column` 现值就是结项那一刻那一列。清掉 `closedAt` 它就自然回到那里。
 *
 * 这个前提是**隐式的**，所以 `closeoutCard` 里有一行注释把它锁死（别在结项时顺手挪列）。
 * 将来若真出现「结项后自动挪到某列」的规则，就必须新增 `closedFromColumn` 字段，
 * 不能靠 `column` 了。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`。
 *  - **没结项 → `invalid`**（幂等失败，同 `restoreDiscarded`）。
 *  - **在回收站里 → 不可能**：回收站的卡未结项，`isClosed` 为假 → 上面那条 `invalid`。
 *    所以这里不需要单独判 `isDiscarded`。
 *  - `closeout` 的 4 项内容**彻底丢弃**（不归档到别处）——与前端 mock 一致（两个 `delete`）。
 *  - **不刷新 `seq`**（卡号回来时不变，`seq` 不复用原则）；可能与后来建的新卡「看起来乱序」，
 *    这是预期。
 *  - **刷新 `enteredColumnAt`**：卡重新出现在看板上，停滞天数从今天重新算。不刷的话，
 *    一张结了半年又重开的卡会立刻满屏「停滞 180 天」——那是误导（它这半年并没在看板上等）。
 *  - **走 `writableCard` 吗**：不走。它默认拦「已结项」，而本函数要处理的正是已结项的卡。
 *    这里自己查 `cache` 并显式判 `isClosed`，判断散落的风险由「只有这一个入口」抵消。
 */
export function reopenCard(id: string): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const c = cache.get(id)
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${id}` }
  if (!isClosed(c)) {
    return { ok: false, reason: 'invalid', message: '这张卡没有结项过，不需要重新打开', card: c }
  }
  const now = Date.now()
  delete c.closedAt
  delete c.closeout
  /* `column` 故意不动：现值就是结项时那一列（前提见上方注释）。 */
  c.enteredColumnAt = now
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已重新打开，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/*
 * 这两个写函数**故意不走** `writableCard`：它默认拦「已结项」与「在回收站里」，
 * 而 `reopenCard` 要处理的正是已结项的卡、`restoreDiscarded` 要处理的正是回收站里的卡。
 * 判断散落成两处的风险由「各自入口只有一条路径」抵消；将来若无节制地加新入口
 * （比如「批量恢复」），那时要把这些判断收回统一处，别继续复制。
 */

/**
 * **永久删除**一张卡：真从内存 `cache` 与磁盘 `board.json` 移除（`remove` 只是软删）。
 *
 * ## 为什么需要它（§13-T11）
 *
 * `remove`（`deleteCard`）是软删（写 `discardedAt`），而**已结项的卡既不能进回收站、
 * 也没有删除出口**——结项后想彻底删掉，只能先 `reopen` 再丢。`purgeCard` 补上这个出口：
 * 回收站里的卡、已结项的卡，都能从这里永久删掉。
 *
 * ## 为什么必须「回收站 / 已结项」二选一，不能随便删
 *
 * **不能拿 purge 绕过软删语义**：一张还在看板上的正常卡，人的正常动作是「移到回收站」
 * （可反悔），不是「永久删除」（不可恢复）。若 purge 对任何卡都放行，就存在一条
 * 「一键抹掉在看的卡」的路径，误点即数据永久丢失。所以只放行两类：
 *  - **在回收站里**（`discardedAt` 有值）——用户已经表达过「不要了」，再点永久删是二次确认；
 *  - **已结项**（`closedAt` 有值）——历史里想清掉某条。
 * 其余（正常在看板上的卡）→ `invalid`，提示先「移到回收站」。
 *
 * ## 权限：只有人能做（同 `deleteCard`）
 *
 * 删卡是人的动作，AI 没有删卡工具（见五条黑名单）。`requireHuman` 拦 AI。
 *
 * ## 边界
 *  - 卡不存在 → `not-found`。
 *  - 既不在回收站、也没结项 → `invalid`（不能绕过软删）。
 *  - 回收站卡 / 已结项卡 → 允许，真删。
 *  - **`seq` 不复用**：删掉后不回填号（`nextSeq` 只增），与软删一致。
 *  - **写盘失败**：内存已删但磁盘没写成 → `write-failed`（卡已从内存消失，重启后会回到删除前，
 *    调用方据此提示「未保存」）。
 */
export function purgeCard(id: string, caller?: BoardCaller): BoardWriteResult<null> {
  ensureLoaded()
  const denied = requireHuman<null>(caller, '永久删除卡')
  if (denied) return denied
  const c = cache.get(id)
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${id}` }
  /*
   * 只有「回收站里」或「已结项」才允许永久删。正常在看板上的卡拒绝——
   * 那类卡的正确动作是软删（可反悔），给它一条永久删的路等于埋一个误删即毁的坑。
   * 顺序：先判有没有资格，再删。两类都满足（手改文件同时带两个标记）也放行。
   */
  const inTrash = isDiscarded(c)
  const closed = isClosed(c)
  if (!inTrash && !closed) {
    return {
      ok: false,
      reason: 'invalid',
      message: '这张卡还在看板上，不能直接永久删除；先「移到回收站」，或在回收站 / 已结项里再删'
    }
  }
  cache.delete(id)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已永久删除，但写入 board.json 失败（重启后会恢复）' }
  }
  return { ok: true, card: null }
}