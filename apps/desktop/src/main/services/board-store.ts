import { copyFileSync, readFileSync, renameSync } from 'fs'
import { join } from 'path'
import type { BrowserWindow } from 'electron'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'
import { cachedSession, sessionMetaOf } from './chat-store'
import { normalizeCard, normalizeProject } from './board-normalize'
import { noCardContent } from './board-nocard'
import { migrateFeaturesIntoFields, pendingFeatureMigrations } from './board-features'
import { installTxBackend, inTransaction, markTxDirty } from './board-tx'
import { BOARD_BACKUP_KEEP, DiskBaseline, backupBoardBeforeWrite } from './board-merge'
import { clearWriteFailure, getWriteFailure, setWriteFailure, writeFailedText } from './board-write-state'
import {
  BOARD_CLAIMS_MAX,
  BOARD_COLUMN_ORDER,
  type BoardActor,
  type BoardCaller,
  type BoardCard,
  type BoardColumn,
  type BoardFile,
  type BoardKind,
  type BoardProject,
  type BoardReloadResult,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { isClosedCard, isDiscardedCard } from '../../shared/board-gates'

/*
 * 写盘失败状态与 `write-failed` 文案的读取口（实现在 `board-write-state.ts`，`board-tx.ts` 直接用那边）：
 * 写入口与测试从本模块取即可，不必各自去找那个模块。
 */
export { getWriteFailure, writeFailedText }

/**
 * 看板 · 存储底层（主进程）：内存 Map + 懒加载 + 原子回写 + 广播 + 只读查询。
 *
 * ## 为什么单独一个文件（`board.ts` 拆分后的第一层）
 *
 * `board.ts` 曾经 3451 行，远超仓库「源文件超过约 800 行就新功能放新模块」的硬线。
 * 拆分按职责分层，**依赖方向单向**：
 *
 * ```
 * board-store  ←  board-project / board-comment / board-decision / board-card / board-commits
 *              ←  board-ipc
 * ```
 *
 * 本文件是**最底层**，不 import 任何兄弟业务模块（`board-project` / `board-comment` / …），
 * 也不 import `board-archive.ts` / `board-comments-queue.ts`——那两者反过来 import 这里。
 *
 * 两边都要的东西一律放这里（`cache` / `projectCache` / `persist` / `writableCard` / `isClosed` /
 * `isDiscarded` / `requireHuman` / `touchClaim` / `listCards` / `allCards`），**不要**把它们
 * 下沉到 `shared/board-protocol.ts`：这些是主进程内部设施，渲染层拿不到也不该拿到。
 *
 * ## 为什么只读查询也在这里
 *
 * `emitChanged()`（本文件）要调 `listCards()` 算广播内容，而 `persist()` 要调 `emitChanged()`。
 * 若把 `listCards()` 放进上层模块，就变成「store → 查询模块 → store」的循环依赖。
 * 查询全是 `cache` 上的纯读，与载入 / 落盘同属「这一份数据怎么进来、怎么出去」，留在这里最顺。
 *
 * ## 看板设置**不在**这里
 *
 * `readBoardSettings` / `writeBoardSettings` 在 `board-settings.ts`：那是另一个文件
 * （`board-settings.json`）、另一套语义（部分更新、写失败不改内存），与卡数据的全量
 * `persist()` 不是同一种东西。
 *
 * ## 与 `tasks.ts` 的两处刻意差别
 *
 * 1. **落盘调 `writeFileAtomic()`**，不手写 tmp+rename。`main/services/AGENTS.md` 登记了三处例外
 *    （memory / tasks / media-store），**本文件不是第四处**。
 * 2. `persist()` **返回是否真的落盘**，调用方据此决定要不要提示「未保存」。
 *
 * ## 这张板是什么（原 `board.ts` 文件头的说明，随数据层一起搬来）
 *
 * 它是 **AI 的需求中台**（AI 的禅道 / Jira），不是给人看的任务板。所以：
 *  - 数据形状优先服务「AI 干活前能查到已经定了什么」（`decisions` + `listDecisionsByScope`）；
 *  - 卡的产出物是**提交**（`commits`），不是产物文件；
 *  - 五条权限黑名单在**服务层硬拦**，不靠提示词（见下「身份」）。
 *
 * ## 身份：五条黑名单怎么判定，能被绕过吗
 *
 * 黑名单靠 `BoardCaller.kind` 区分人与 AI。这个值**由主进程构造**：
 *  - 渲染层 IPC（`taskboard:*`）→ 恒为 `BOARD_HUMAN_CALLER`（用户本人在界面上点的）；
 *  - AI 工具（`board_*`）→ 恒为 `{ kind: 'ai', id: 角色 id }`，id 取自 `ToolContext.personaId`。
 *
 * ### 能防住什么（这是真的）
 *
 * 模型**无法**通过工具参数伪造身份：`board_*` 工具的 inputSchema 里没有、也不接受任何身份字段；
 * 身份在 `tools.ts` 的 handler 里从 `ctx` 构造。所以模型写 `actorId: 'user'` 只会变成一个
 * 被忽略的多余参数，不会让它变成人类。
 *
 * ### 防不住什么（诚实说明）
 *
 * 1. **模型可以直接调 `run_command` 改 `board.json`**。文件工具与命令执行从 2026-10-09 起
 *    不设路径限制（见 `fs-guard.ts` 头注释），模型能 `cat > ~/.deva-plus/board.json` 把
 *    任何卡改成任何样子，包括把自己的决策写成 `confirmed`。**五条黑名单拦不住这条路。**
 * 2. **模型可以 `run_command` 跑 `git commit`** 然后自己挂提交——这不是越权（挂提交本来就允许），
 *    但意味着「提交是 AI 自己报的」，不能当审计证据。
 * 3. 黑名单挡的是**误操作与顺手越权**，不是「模型决心绕过」。真要防住第 1 条，得给
 *    `~/.deva-plus` 加写保护或把 board.json 挪到模型不能写的地方——本轮没做，属已知边界。
 *
 * 换句话说：**这五条是「防手滑」的，不是「防恶意」的**。项目内所有权限机制都是这个定位
 * （权限闸门同理），这里只是把同一口径写清，不假装它比实际更强。
 */

// ── 内存态 ──────────────────────────────────────────────────────────────────

/**
 * 卡表：`id` → 卡。插入顺序不可依赖，展示一律按 `seq` 排。
 *
 * 导出给 `board-archive.ts`（回收站 / 归档两块要在这里查与改）。**只在本模块内部 export，
 * 不进 `shared/` 协议**——这是主进程内部设施，渲染层拿不到也不该拿到。
 */
export const cache = new Map<string, BoardCard>()

/**
 * 每张卡上一次落盘时的**内容指纹**（去掉 `revision` 后序列化），#57。
 *
 * `persist()` 是全量写：它不知道这次是哪个写入口动了哪张卡。用「指纹变了就 revision+1」
 * 在**一个地方**统一维护修订号，避免十几个写入口各写一遍 `c.revision++`（早晚漏一处，
 * 而漏的表现是「那张卡 revision 从不增长 → 快照永远不 stale → 防错门形同虚设」）。
 * 载入时先用磁盘内容灌满一次，避免首次写入把整板卡都误判成「刚改过」。
 */
const cardContentHashes = new Map<string, string>()

/** 卡内容指纹：去掉 `revision` 与 `testCheck` 后序列化（键序稳定，同一进程内可比）。 */
function contentHashOf(c: BoardCard): string {
  const { revision: _rev, testCheck: _check, ...rest } = c
  /*
   * `testCheck` 不算「卡内容改动」（#58）：它是服务层跑测试后自动记的结果，不是人或 AI 对卡的编辑。
   * 若把它算进指纹，挂提交前自动跑测试会把 `revision` 顶一格，AI 手里刚读到的 target 快照
   * 立刻变 stale——测试失败后修完代码重试挂提交，会先被「目标卡已变化」拦住，白多一轮 board_get。
   *
   * `updatedAt` **留在指纹里**：它代表人或 AI 真改过卡（协议定义「任何写入都刷新它」），那种改动必须让
   * `revision` 前进，否则防错门收不到「别人改过」的信号。自动跑测试这条唯一「不实质改内容也要写时间」的
   * 路径，已在 `board-checks.ts` 的 `recordTestCheck` 里改成不写 `updatedAt`——问题从源头解决，
   * 不需要把 `updatedAt` 从指纹里剔出去（剔出去等于对「只改时间」的任何写入口都失效）。
   */
  return JSON.stringify(rest)
}

/** 载入后把现有卡的内容指纹灌一遍，作为后续 `persist()` 的「改动基线」。 */
function hydrateRevisionHashes(): void {
  cardContentHashes.clear()
  for (const c of cache.values()) cardContentHashes.set(c.id, contentHashOf(c))
}

/** 已发放的最大序号（删卡不复用，见 `nextSeq()`）。 */
let lastSeq = 0

/**
 * 卡不属于任何项目时，落到哪个项目。
 *
 * 旧数据（多项目之前建的卡）没有 `projectId`，它们必须有个去处，
 * 否则界面上「不属于任何项目」的卡在新加的侧栏里根本看不到。
 */
export const DEFAULT_PROJECT_ID = 'default'

/**
 * 项目缓存：`id` → 项目。
 *
 * 写入口见下面的 `createProject` / `updateProject` / `archiveProject` /
 * `unarchiveProject` / `deleteProject`。所有写都走 `persist()`——
 * 它会把 `projectCache` 的全量写进 `board.json`（早先漏写，见那里的注释）。
 *
 * ⚠️ 它是**唯一**的项目真相：`projectId` 只是个字符串，项目名 / 归档态全在这里。
 * 所以删项目必须从这张表里删，否则那张卡会指向一个查不到名字的孤儿项目。
 */
export const projectCache = new Map<string, BoardProject>()

/** 是否已从磁盘载入过（懒加载只做一次）。 */
let loaded = false

/**
 * 载入是否**真的失败**了（文件在但读不进来：JSON 语法错 / 权限 / 磁盘故障）。
 *
 * 与 `loaded` 分开是有理由的：`loaded` 表示「尝试过了」，`loadFailed` 表示「尝试的结果是坏的」。
 * 首次运行（`ENOENT`）是 `loaded = true` + `loadFailed = false`——那是正常空看板。
 *
 * 消费方只有 `persist()` 的写盘守卫（`loadFailed` 为 true 时拒绝全量覆盖，防止把坏文件
 * 覆盖成「只有新卡」）。文件损坏时原文件已由 `quarantineCorruptBoard` 改名保留成
 * `.corrupt-<时间戳>`，所以这个标记**不对外暴露**（没有 health / reload 通道）。
 */
let loadFailed = false

/**
 * 最近一次载入失败的原因文本（`quarantineCorruptBoard` 记下）。给 `persist` 守卫的失败文案与
 * `reloadBoardFromDisk` 的返回文案用；载入成功时清空。
 */
let lastLoadErrorMessage: string | null = null

/**
 * 广播用的窗口引用，`registerBoardIpc`（`board-ipc.ts`）时注入。
 *
 * 放在 store 而不是 ipc：`emitChanged()` 在这个文件里，广播的接收方是渲染层窗口。
 */
let getWin: (() => BrowserWindow | null) | null = null

/** `registerBoardIpc` 注入窗口引用（供 `emitChanged` 广播用）。 */
export function setBoardWindow(getWindow: () => BrowserWindow | null): void {
  getWin = getWindow
}

export function boardFile(): string {
  return join(getDevaHome(), 'board.json')
}

// ── 载入 ────────────────────────────────────────────────────────────────────

/**
 * 懒载入 `board.json`。
 *
 * 分两阶段，**只有「文件级」失败**（读不出 / 解析不了 / 结构异常）才当损坏处理。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **文件不存在**（从没跑过真后端）→ 空表，不报错。`listCards()` 返回 `[]`。正常空看板。
 *  - **文件是非法 JSON** → 备份成 `.corrupt-<时间戳>`（见 `quarantineCorruptBoard`）+ 空表 +
 *    `console.warn` + `loadFailed = true`（拦住 `persist` 全量覆盖）。
 *  - **`cards` 存在但不是数组** → 与解析失败同等待遇（曾经是静默当空看板，见下）。
 *  - **`lastSeq` 比现有卡的最大 seq 小**（旧文件没有这个字段）→ 取「文件里的值」与
 *    「现有卡最大 seq」的较大者。取 max 而不是二选一：旧文件某张卡被手改出更大的 seq 时，
 *    不能让它被一个更小的 lastSeq 压住，否则新卡会与它撞号。
 */
export function ensureLoaded(): void {
  if (loaded) return
  loaded = true

  /*
   * 阶段一：读 + 解析 + 结构校验。这三类失败属于「文件坏了」，交给 `quarantineCorruptBoard`
   * 做「备份 + 置 loadFailed」。分开写而不是一个大 try：**一张卡归一异常不该把整个文件判坏**
   * （否则 `normalizeCard` 万一抛错，就会连累整个文件被挪走）。
   */
  let parsed: BoardFile
  /* 原始文本留给 `diskBaseline.markSynced`：同步基线（#85）要按刚读到的这份内容定，不能等到写盘后再定。 */
  let rawText: string
  try {
    rawText = readFileSync(boardFile(), 'utf8')
    parsed = JSON.parse(rawText) as BoardFile
    /*
     * 结构校验：`cards` 存在但不是数组 = 结构异常，与「解析失败」同等对待。
     *
     * 这里曾经是 `if (parsed && Array.isArray(parsed.cards))` —— 不是数组就静默当空看板：
     * **连一条 warn 都没有，`loadFailed` 也不置**，于是 `persist()` 守卫不拦，用户建一张卡
     * 就把原文件整个覆盖掉。这是比「加载失败横幅」严重得多的静默数据丢失漏洞。
     * 现在显式抛出，走与解析失败同一条「备份 + loadFailed」路径。
     */
    if (!parsed || !Array.isArray(parsed.cards)) {
      throw new Error('board.json 结构异常（cards 不是数组）')
    }
  } catch (e) {
    quarantineCorruptBoard(e)
    return
  }

  /* 阶段二：构建内存态。走到这里说明文件本身是好的（读 + 解析 + 结构都过了）。 */
  loadFailed = false
  lastLoadErrorMessage = null
  try {
    for (const raw of parsed.cards) {
      const c = normalizeCard(raw)
      if (c) cache.set(c.id, c)
    }
    /* 项目：文件里有就用文件里的；**没有就按卡上出现的 projectId 反推**。
       为什么不造一个「默认项目」：用户会看到一块自己没建过的项目，分不清哪来的。
       反推出来的那条 name 直接用 id，界面上显示成 id 也符合「这就是文件里写的」这个事实。 */
    if (Array.isArray(parsed.projects)) {
      for (const raw of parsed.projects) {
        const p = normalizeProject(raw)
        if (p) projectCache.set(p.id, p)
      }
    }
    for (const c of cache.values()) {
      if (c.projectId && !projectCache.has(c.projectId)) {
        projectCache.set(c.projectId, { id: c.projectId, name: c.projectId, root: null, createdAt: c.createdAt ?? 0, updatedAt: c.updatedAt ?? c.createdAt ?? 0 })
      }
    }
    let maxFromCards = 0
    for (const c of cache.values()) if (typeof c.seq === 'number' && c.seq > maxFromCards) maxFromCards = c.seq
    const fromFile = typeof parsed.lastSeq === 'number' && parsed.lastSeq > 0 ? parsed.lastSeq : 0
    lastSeq = Math.max(fromFile, maxFromCards)
    // #57：灌入内容指纹基线（在载入期迁移之前，让迁移若真改内容也能被 persist 正确记成一次改动）。
    hydrateRevisionHashes()
    // #85：同步基线 = 刚读到的这份盘上内容（写盘前比对冲突 / 三方合并以它为 base）。
    diskBaseline.markSynced(cache.values(), projectCache.values(), rawText)
    // 载入期不再把「归类已正式、工作项还挂着草稿」的工作项自动转正（见下方旧 alignChildDraft 的废止说明）。
    // 功能点从描述正文迁成独立字段（#29，破坏性：会改写描述，先备份）。见 migrateFeatureFields。
    migrateFeatureFields()
  } catch (e) {
    /*
     * 文件本身可读（阶段一已过），这里只是内容构建中某处异常。**不按文件损坏处理**：
     * 不备份、不置 loadFailed（否则一张坏卡会让整个文件被移走，冤枉了能救的数据）。
     * 已经读进 cache 的卡保留（能读多少是多少），只留痕。
     */
    console.warn('[board] board.json 内容构建异常（文件本身可读，不按损坏处理）：', (e as Error)?.message ?? e)
  }
}

/**
 * 载入期一次性迁移：把描述正文里的 `- [ ]` 抽成 `features`（#29）。
 *
 * ## 为什么必须在 `ensureLoaded` 里、且必须备份
 *
 * 这件事**改写用户已有数据**（把正文里的任务列表搬进字段、并从正文删掉那些行）。所以：
 *  - **先数后动**：先用 `pendingFeatureMigrations` 判断有没有活；没有就一个字节都不动
 *    （绝大多数载入走这条，不产生任何磁盘写）；
 *  - **先备份再改**：真要做才 `copyFileSync` 出 `board.json.bak-<时间戳>`。**备份失败就整个跳过**
 *    ——在没备份的情况下改写描述，是这次改动唯一可能伤到用户数据的地方，宁可这次不迁；
 *  - **幂等**：迁完后描述里已无任务列表、`features` 有值 → 第二次载入 `pendingFeatureMigrations`
 *    返回 0，不改也不再多一份备份（判据钉这一条）。
 *
 * ## 为什么不在 `normalizeCard` 里做
 *
 * `normalizeCard` 是纯归一（未知 JSON → 协议形状，只 warn 不落盘），每一处调用它的测试都假定
 * 「读不写」。把改写内容的迁移塞进去，等于让读路径摸磁盘，且没有任何地方能表示「要不要备份」。
 *
 * ## 与已废止的 `alignChildDraft` 的关系
 *
 * 同属「载入期补齐存量」，但那条只翻布尔、不备份；本条会改文本，所以多了一道备份。
 * 两条都只在**真有变化**时 `persist()`。（那条已随「工作项恒草稿」废止，见下方说明。）
 */
function migrateFeatureFields(): void {
  if (!pendingFeatureMigrations(cache.values())) return
  /* 时间戳用 ISO，`:` / `.` 换成 `-`（Windows 文件名不接受冒号），与 `.corrupt-` 备份同一套命名。 */
  const backup = `${boardFile()}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    copyFileSync(boardFile(), backup)
  } catch (e) {
    console.warn(
      `[board] 功能点迁移已跳过：备份 board.json 失败（${(e as Error)?.message ?? e}）。` +
        ' 没有备份就不改写用户描述，下次启动会再试一次。'
    )
    return
  }
  const n = migrateFeaturesIntoFields(cache.values())
  console.log(`[board] 功能点迁移：${n} 张卡的任务列表搬进 features 字段，原文件备份在 ${backup}`)
  persist()
}

/*
 * ── 已废止：载入期对齐「工作项草稿跟随归类」（`alignChildDraft`；层级重构前的旧规则，
 * 当时称「子卡草稿跟随父卡」）──
 *
 * 旧实现读盘后把「归类已正式、工作项仍草稿」的工作项自动转正，补的是当年「工作项跟随归类」
 * 规则下产生的存量。
 *
 * 用户 2026-12-17 拍板改为「**工作项恒草稿、人确认才成立**」：归类（容器）的正式状态不构成
 * 对具体工作的确认。这条对齐必须一起删掉——它是**自动转正**，会在下次启动时把 AI 刚建、
 * 还没被人确认的草稿工作项悄悄变成正式卡，等于直接绕开确认门，且不留任何痕迹。
 *
 * 存量不受影响：老卡本来就是正式的不需要对齐；当年那批「父正式 + 子草稿」的卡若还存在，
 * 现在会保持草稿，由人在界面上确认（`confirmDraft` 已允许单独确认工作项）。
 */

/**
 * `board.json` 文件级载入失败的处理：**备份原文件 + 置 `loadFailed`**。
 *
 * 只在「读失败（非 ENOENT）/ 解析失败 / 结构异常」时调用（见 `ensureLoaded` 阶段一）。
 *
 * ## 为什么备份是**改名**而不是复制 / 而不是留着不动
 *
 * - **原文件是唯一的证据**：用户可能要从里面手工抢救卡（删掉坏掉那段、补个括号）。
 *   覆盖它就永久销毁了这些数据；原样留着又会在下次 `persist` 全量覆盖时被一起写掉。
 * - 改名把原文件挪到一个 **`persist` 不会碰的名字**上（`<board.json>.corrupt-<时间戳>`），
 *   之后看板是空的、用户新建卡会写**新** `board.json`，而坏文件安全留作证据。
 * - 用 `renameSync` 而不是 copy + delete：rename 是原子的，不会「复制到一半断电、两份都坏」；
 *   同目录 rename 也不跨设备。命名照 `memory.ts` 的 `memory-v1-<时间戳>.json`（`toISOString()`
 *   里的 `:` `.` 换成 `-`，Windows 文件名不允许冒号）。
 *
 * ## 改名失败怎么办
 *
 * 只 warn、**不动原文件**——不能因为「想做备份」反倒把原文件弄丢。这时仍置 `loadFailed`，
 * `persist` 守卫继续拦住覆盖（原文件原样留着，用户手工处理）。
 *
 * ## 备份成功为何**仍保持 `loadFailed = true`**
 *
 * 本次进程内不要再往新 `board.json` 写：此刻内存是空看板，任何一次写都会生成一个
 * 「只有新卡、没有历史」的新文件。拦到重启最稳——数据没丢（原文件在 `.corrupt-` 里），
 * 重启即恢复可用。**代价**：备份成功后的这次进程里看板写不进去（新建卡返回 `write-failed`，
 * 只在内存）。这是有意取舍，换取「绝不静默覆盖真文件」。
 */
function quarantineCorruptBoard(e: unknown): void {
  const err = e as NodeJS.ErrnoException
  /* `ENOENT` = 从没跑过真后端（首次运行），是正常空看板，不算失败、不做备份。 */
  if (err?.code === 'ENOENT') return
  lastLoadErrorMessage = (e as Error)?.message ?? String(e)
  const corruptBackup = `${boardFile()}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
  try {
    renameSync(boardFile(), corruptBackup)
    console.warn(`[board] board.json 载入失败（${(e as Error)?.message ?? e}），已保留原文件为 ${corruptBackup}，按空看板继续`)
  } catch (renameErr) {
    console.warn(
      `[board] board.json 载入失败（${(e as Error)?.message ?? e}），且备份改名也失败（${(renameErr as Error)?.message ?? renameErr}）——` +
        '原文件保持不动；本次进程会拒绝写盘（persist 守卫），请手工检查。'
    )
  }
  loadFailed = true
}

/** #85：盘上同步基线（写前指纹比对 / 卡级三方合并的 base，见 `board-merge.ts`）。 */
const diskBaseline = new DiskBaseline()

/**
 * #57：按内容指纹给「这次真的被改过」的卡递增 `revision`。
 *
 * 遍历全量 cache：任何写入口动了哪张卡，这里都能一致地记一次修订，无需每个入口各自 `revision++`
 * （见 `cardContentHashes` 注释）。只在非事务的直接落盘里跑；事务内 `persist()` 提前返回（只标脏），
 * 等事务退出统一落盘。事务路径写盘失败时由 `board-tx.ts` 回滚快照（含 `cardContentHashes`），
 * `revision` 与哈希一起还原，下次成功写入只 +1；非事务写入口失败时仍沿用「内存态保持已改」的口径。
 */
function bumpRevisions(): void {
  for (const c of cache.values()) {
    const h = contentHashOf(c)
    const prev = cardContentHashes.get(c.id)
    if (prev === undefined) cardContentHashes.set(c.id, h)
    else if (prev !== h) {
      c.revision = (c.revision ?? 0) + 1
      cardContentHashes.set(c.id, h)
    }
  }
}

/**
 * 原子回写 `board.json` + 广播 `taskboard:changed`（所有变更的唯一落盘点）。
 *
 * **返回是否真的落盘**（与 `tasks.ts` 不同：那边除批量替换外都忽略返回值）。
 *
 * 边界：
 *  - 磁盘满 / 无权限 / 目录被删：`writeFileAtomic` 抛 → catch 到 `ok=false`，
 *    **内存态保持已改**（用户眼前这张卡不能因为写盘失败又跳回旧值），返回值告诉调用方没落盘。
 *    界面据此提示「改动未保存到磁盘」，重启后回到上一次成功写入的样子。
 *  - 盘上被外部改过（#85）：先做卡级三方合并（`DiskBaseline.sync`），把别人的改动并进来再写；
 *    合不了（同卡双改 / 一边删一边改 / 盘上文件读不出来或被删）→ **拒写**、盘上那份原样保留、
 *    返回 false，调用方按既有 `write-failed` 路径处理。**绝不拿内存整份覆盖别人的写入。**
 *  - 写盘前留一份盘上原文的备份（最近 `BOARD_BACKUP_KEEP` 份，见 `backupBoardBeforeWrite`）。
 *  - 任何情况下都广播：广播描述的是内存态，与磁盘是否写成无关；不广播会让界面显示旧值。
 */
export function persist(): boolean {
  /*
   * **事务期间不写盘，只标记脏**（M2，见 `board-tx.ts`）。
   *
   * 为什么不在这里一并写盘再让事务去重：`persist()` 是**全量覆盖**，事务里第一步写完盘，
   * 第二步失败回滚时就只是把内存改回去了，磁盘上已经留着那份半成品。
   * 所以事务里必须「一次都不写」，退出时统一落。
   *
   * **必须立脏标记**：不标的话事务退出时会以为「没改过」而跳过落盘，是最静默的丢数据。
   * 放在载入失败守卫**之前**：那件事到底改没改内存，与磁盘能不能写无关。
   */
  if (inTransaction()) {
    markTxDirty()
    return true
  }
  /* 没载入过就先载入（同步基线要靠它定；顺带避免拿空 `cache` 整份覆盖盘上）。 */
  ensureLoaded()
  /*
   * **载入失败时拒绝写盘**（数据丢失级守卫，别删）。
   *
   * `persist()` 是**全量覆盖**：把 `cache` 整体回写 board.json。而 `ensureLoaded` 在
   * 非 ENOENT 失败时置 `loadFailed = true`、**故意不覆盖文件**（覆盖等于销毁证据），
   * `cache` 因此是空的。两者一连起来就是不可逆的数据丢失：
   *   board.json 坏了 → 看板显示空 → 用户点「新建卡」→ persist() 全量回写 →
   *   原文件被覆盖成只剩这张新卡 → 原卡永久消失。
   *
   * 所以这里先拦：`loadFailed === true` 时不写盘、返回 false、打一条能定位的 warn。
   * 文件坏了必须由人处理（去 `.corrupt-<时间戳>` 备份里手工抢救、修好后重启）——自动覆盖
   * 等于把现场抹掉，正是 `quarantineCorruptBoard` 那条「保留原文件」要保的东西。
   *
   * **不要把它做成可配置项**：默认安全，不给「我知道我在干嘛」的口子。
   *
   * 广播照发（见函数末尾）：广播描述内存态，与磁盘是否写成无关，这条既有约定不变。
   */
  if (loadFailed) {
    const message = loadFailedWriteMessage()
    console.warn(`[board] 写盘已中止：${message}（loadFailed=true，本次改动只在内存里）`)
    setWriteFailure('load-failed', message)
    emitChanged()
    return false
  }
  /* #85：写盘前与盘上对基线；外部改过就三方合并，合不了拒写并保留盘上那份。 */
  const sync = diskBaseline.sync(
    boardFile(),
    { cards: cache, projects: projectCache, hashes: cardContentHashes, lastSeq },
    contentHashOf
  )
  if (!sync.ok) {
    console.warn(`[board] 写盘已中止：${sync.message}`)
    setWriteFailure(sync.kind, syncFailureMessage(sync))
    emitChanged()
    return false
  }
  lastSeq = sync.lastSeq
  let ok = true
  try {
    bumpRevisions()
    /*
     * **`projects` 必须写**。`BoardFile.projects` 是可选的，`ensureLoaded` 会读它（`ensureLoaded()`），
     * 但这里曾经漏写——后果是**用户改的项目名每次落盘都从文件里消失**，重启后 `ensureLoaded`
     * 只能按卡上的 `projectId` 反推，名字退化成 id，看起来像「改名没生效」。
     *
     * 为什么用 `projectCache.size ? … : {}` 而不是无条件写空数组：同 `normalizeCard` 里
     * `...(tags && tags.length ? { tags } : {})` 的理由——**不凭空往用户文件里塞键**。空数组与
     * 「没有这个键」在语义上都是「没有项目」，但后者不会让用户在 diff 里看到一行新东西。
     */
    const payload: BoardFile = {
      version: 1,
      lastSeq,
      cards: [...cache.values()],
      ...(projectCache.size ? { projects: [...projectCache.values()] } : {})
    }
    const text = JSON.stringify(payload, null, 2)
    backupBoardBeforeWrite(boardFile(), sync.diskText, BOARD_BACKUP_KEEP)
    writeFileAtomic(boardFile(), text)
    /* 写成功后把同步基线挪到这份内容；写失败时基线停在盘上那份（合并过的话），下次写盘会再对一次。 */
    diskBaseline.markSynced(cache.values(), projectCache.values(), text)
    /* 写盘真的成功了：清掉此前的失败状态（读过失败横幅的界面据此收起）。 */
    clearWriteFailure()
  } catch (e) {
    ok = false
    const detail = (e as Error)?.message ?? String(e)
    console.warn('[board] 写入 board.json 失败：', detail)
    setWriteFailure('io', writeFailureIoMessage(detail))
  }
  emitChanged()
  return ok
}

/**
 * 载入失败（`loadFailed=true`）时写盘拒绝的说明。写盘守卫与「重新载入看板」失败共用这一句。
 */
function loadFailedWriteMessage(): string {
  const why = lastLoadErrorMessage ? `（${lastLoadErrorMessage}）` : ''
  return (
    `看板文件 board.json 载入失败${why}，为避免覆盖原文件已拒绝写盘；` +
    '原文件已按损坏处理保留（改名为 board.json.corrupt-<时间戳>；改名失败则原样留在原地）。' +
    '请检查该文件，修好后点击「重新载入看板」或重启应用'
  )
}

/** 写盘前的同步失败（冲突 / IO）的说明：原因 + 恢复办法。 */
function syncFailureMessage(sync: { kind: 'conflict' | 'io'; message: string }): string {
  const tail =
    sync.kind === 'conflict'
      ? '请点击界面上的「重新载入看板」（会丢弃内存里尚未保存的改动、以盘上内容为准），或重启应用'
      : '请检查磁盘空间与 board.json 的读写权限后重试，或重启应用'
  return `${sync.message}。${tail}`
}

/** 写盘本身抛错（权限 / 磁盘满 / 文件被占）的说明。 */
function writeFailureIoMessage(detail: string): string {
  return `写入 board.json 失败（${detail}），本次改动未写入磁盘。请检查磁盘空间与 board.json 的写入权限后重试，或重启应用`
}

/**
 * 重新载入看板（#152）：丢掉内存态，重新从 `board.json` 读一份，语义与重启进程等价。
 *
 * ## 为什么需要它
 *
 * 外部改过 `board.json` 且与内存里同一张卡的两边改动合不上时，`persist()` 拒写并不会推进同步基线
 * 和 `revision`（冲突分支直接返回 false）——之后每一次写盘都撞同一个冲突，不重启就永远写不进去。
 * 这条出口让用户（界面上的「重新载入看板」按钮）不用杀进程也能恢复：以盘上那份为准，重载后
 * 写盘恢复正常。
 *
 * ## 做法
 *
 * 清空 `cache` / `projectCache` / `cardContentHashes`、`lastSeq` 归零、`loaded` 与 `loadFailed` 复位，
 * 连同 `diskBaseline` 整份清掉（否则盘上文件已被删除时 `ensureLoaded` 不会重设基线，下次写盘仍被
 * 「已被外部删除」拦住），然后重跑 `ensureLoaded()` 按盘上内容重建内存、指纹与基线。
 *
 * ## 失败时
 *
 * 文件读不出 / 解析不了 / 结构异常 → 走既有的 `quarantineCorruptBoard` 语义（原文件改名成
 * `board.json.corrupt-<时间戳>` 保留、`loadFailed=true`），**如实返回 `{ ok:false, message }`**，
 * 不静默当空看板成功；并把写盘失败状态记成 `load-failed`（之后 `persist()` 仍被守卫拦住）。
 *
 * 成功 → 清掉写盘失败状态、`emitChanged()` 广播一次（界面用 `taskboard:changed` 重绘）。
 */
export function reloadBoardFromDisk(): BoardReloadResult {
  /*
   * 旧失败态在重载开始时就清掉（不在末尾清）：重载期间 `ensureLoaded` 里的功能点迁移可能自己调
   * `persist()`，那次写盘若失败会重新记上状态——末尾无条件清会把新失败抹掉。
   */
  clearWriteFailure()
  cache.clear()
  projectCache.clear()
  cardContentHashes.clear()
  lastSeq = 0
  loaded = false
  loadFailed = false
  lastLoadErrorMessage = null
  diskBaseline.reset()
  ensureLoaded()
  if (loadFailed) {
    const message = `重新载入看板失败：${loadFailedWriteMessage()}`
    setWriteFailure('load-failed', message)
    emitChanged()
    return { ok: false, message }
  }
  emitChanged()
  return { ok: true }
}

/** 主进程内订阅看板变更（目前无消费方，留给手机端 / 后台任务）。 */
const changeListeners = new Set<() => void>()

export function onBoardChanged(l: () => void): () => void {
  changeListeners.add(l)
  return () => changeListeners.delete(l)
}

/**
 * 广播当前看板。
 *
 * **必须过滤已结项的卡**：结项 = 从看板移出。不过滤的后果是「关掉了又闪回来」——
 * 结项成功后界面刚把卡从局部状态里删掉，广播又把它送回来，用户看到卡闪一下又出现。
 *
 * **两个参数，不能只发一个**：`preload/index.ts` 的 `onChanged` 与 `onProjectsChanged`
 * 都从这一条 `taskboard:changed` 上读，两者的 listener 签名都是 `(_e, cards, projects)`。
 * 只发 `visible` 时第二个参数恒为 `undefined`——项目列表在真机上永远收不到更新
 * （改项目名 / 建项目 / 删项目后侧栏不动），而且**不报错**，属于静默失效。
 *
 * 为什么不改成一个对象参数：`BoardPane.tsx` / `BoardClaimBar.tsx` 把第一参数直接当数组用，
 * 换形状会当场炸 `list.filter is not a function`（理由同 preload 处注释）。
 *
 * 第二个参数是 `projectCache` 的**全量**（含已归档）：`use-board-projects.ts` 要能自己区分
 * 归档与在用，过滤掉归档等于替它做了决定。
 */
function emitChanged(): void {
  const visible = listCards()
  for (const l of changeListeners) {
    try {
      l()
    } catch {
      /* 监听方出错不影响落盘与广播 */
    }
  }
  try {
    getWin?.()?.webContents.send('taskboard:changed', visible, [...projectCache.values()])
  } catch {
    /* 窗口已销毁 / 正在关闭：广播失败不影响落盘 */
  }
}

// ── 序号 ────────────────────────────────────────────────────────────────────

/**
 * 取下一个序号：`lastSeq + 1`，并把它记进 `lastSeq`（**删卡后不复用**）。
 *
 * 为什么不复用：`seq` 是卡的唯一短标识，会出现在界面、日志、提交信息（`board #7`）里。
 * 复用会让两张不同的卡共用同一个短标识，翻日志时无法区分是哪一张。
 * 代价只是序号有空档（2,3,5,8 这样），唯一性比连续性重要得多。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **空看板**：`lastSeq` 为 0 → 第一张是 1。文件里没有 `lastSeq` 的旧看板同理。
 *  - **删光所有卡**：`lastSeq` 仍保留（不因「内存 Map 空了」而回零），下一张继续往后发号。
 *  - **手改文件塞进重复 `seq`**：本函数无从修正既有重复。载入时按「现存卡 max」兜底，
 *    只会让**新**号跳过重复区间；已有的两张同号卡仍在。那是手改文件的后果，不做自动修复。
 *  - **并发新建**：主进程 IPC handler 单线程串行、`createCard` 内无 await，两次调用不会交错。
 *    ⚠️ 若将来这里出现 await，必须改成「先占号（`lastSeq += 1` 并立即 persist）再 await」。
 */
export function nextSeq(): number {
  lastSeq += 1
  return lastSeq
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 清理来自渲染层的 actor（只留 id + name，trim；缺 id 视为无效）。 */
export function sanitizeActor(a: BoardActor | undefined): BoardActor | undefined {
  if (!a || typeof a !== 'object') return undefined
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  if (!id) return undefined
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id
  return { id, name }
}

/** 这张卡是否已结项。判据只用 `closedAt`（`closeout` 可能被手改坏）；谓词本体在 `shared/board-gates.ts`。 */
export function isClosed(c: BoardCard): boolean {
  return isClosedCard(c)
}

/** 卡 / 决策已结项的写操作要拦住的统一返回值。 */
function closedRejection<T>(c: BoardCard): BoardWriteResult<T> {
  return {
    ok: false,
    reason: 'invalid',
    message: `这张卡已经结项（${new Date(c.closedAt as number).toLocaleString()}），不能再改`,
    card: c as unknown as T
  }
}

/**
 * 这张卡是否在回收站里（软删）。判据只看 `discardedAt` 是否有值。
 *
 * **与 `isClosed` 互斥且结项优先**（协议里 `discardedAt` 的注释写了理由）：
 * 两者同时存在（手改文件）时按已结项处理——所以 `writableCard` 先判 `isClosed`，
 * 再判这个，顺序不能换（换了会给出一句「在回收站里，先恢复」的误导消息，
 * 而用户真正需要的是「已结项不能再改」）。
 */
export function isDiscarded(c: BoardCard): boolean {
  return isDiscardedCard(c)
}

/**
 * 取一张**可写的**卡：不存在 / 已结项 / 在回收站里时直接给出该返回的拒绝结果。
 *
 * 为什么抽出来：几乎每个写入口的头三行都是「取卡 → 没有就 not-found → 结项就拒绝」。
 * 十几处各写一遍的后果不是行数，而是**漏一处**：某个新入口忘了查 `isClosed`，
 * 用户就能改一张已经结项的卡——那种漏洞靠 review 看不出来，靠一个统一入口才守得住。
 *
 * ## 为什么回收站拦截也放在这里
 *
 * 回收站的卡不该再被 `setColumn` / `closeout` / `addComment` 打开——它已经「不在看板上」，
 * 用户看不到它，任何来自看板的写都是对该状态的违背。
 * 两种做法：各入口单独判（散落十几处，新入口必漏）或集中一处（这里）。
 * 选后者。回收站里的卡只有「恢复」要动它，而 `restoreDiscarded` 走自己的校验、
 * 不经这里（它要处理的正是在回收站里的卡）。所以本函数**没有放行开关**：
 * 除了恢复，任何写入口都不该碰回收站里的卡。新加的写入口什么都不做就自动是安全的，
 * 这是刻意的默认方向。
 *
 * 返回 `{ card }` 表示可以写；返回 `{ reject }` 表示原样返回给调用方。
 */
export function writableCard(
  cardId: string
): { card: BoardCard; reject?: undefined } | { card?: undefined; reject: BoardWriteResult<BoardCard> } {
  ensureLoaded()
  const c = cache.get(cardId)
  /* 文案的唯一来源是 `board-nocard.ts`：这里几乎每个写入口都会经过，写成短句就等于十几处一起漏下一步。 */
  if (!c) return { reject: { ok: false, reason: 'not-found', message: noCardContent(cardId) } }
  /* 顺序不能换：结项优先（见 `isDiscarded` 的注释）。 */
  if (isClosed(c)) return { reject: closedRejection<BoardCard>(c) }
  if (isDiscarded(c)) {
    return {
      reject: {
        ok: false,
        reason: 'invalid',
        message: `这张卡在回收站里（${new Date(c.discardedAt as number).toLocaleString()} 移入），先恢复再操作`,
        card: c
      }
    }
  }
  return { card: c }
}

/** 列在顺序里的下标；非法列名返回 -1。 */
export function columnIndex(col: BoardColumn): number {
  return BOARD_COLUMN_ORDER.indexOf(col)
}

// ── 权限黑名单 ───────────────────────────────────────────────────────────────

/**
 * 这条调用是不是「人」。**五条黑名单的唯一判据**。
 *
 * 只认 `kind === 'human' | 'confirmed'` 且 `id === 'user'`：`kind` 与 `id` 都由主进程构造
 * （见 `BoardCaller` 的说明），所以模型无法通过工具参数伪造。反过来，任何新增的「人类入口」
 * 都必须显式传 `BOARD_HUMAN_CALLER` 或 `confirmedCaller()`，不能靠「不传就默认是人」
 * ——那会让漏传变成提权。
 *
 * ## 为什么 `confirmed` 也算「人」（M2 新增）
 *
 * 用户的点击**就是人的决定**：他看到了那张卡、亲手点了「创建并认领」。不把 `confirmed` 算成人的话，
 * C 卡（草稿转正）只能靠放宽 `requireHuman`（真破黑名单），或干脆做不出来。
 * 这不是「主进程冒充人」的理由链，详见 `BoardConfirmedCaller` 的注释。
 *
 * ## 语义因此从「requires human caller」变成了「requires human decision」
 *
 * 差别：前者问「这个调用是谁发起的」，后者问「这个动作背后有没有一个人的决定」。
 * `human` 有（用户直接点的 IPC），`confirmed` 有（用户点了会话里的卡，有 `toolUseId` 可溯），
 * `ai` 没有。**`requireHuman` 的措辞也跟着改了**，否则下一个人会以为 `confirmed` 是个漏洞。
 */
export function isHuman(caller: BoardCaller | undefined): boolean {
  if (!caller) return false
  /* `confirmed` 不需要 `id`/`name`：`kind` 就是全部依据（见 `BoardConfirmedCaller`）。 */
  if (caller.kind === 'confirmed') return true
  return caller.kind === 'human' && caller.id === 'user'
}

/**
 * 拒绝「背后没有人的决定」的调用。返回 `null` 表示放行。
 *
 * ## 措辞按「决定」而不是「调用者」写（M2 起）
 *
 * 放行条件是 `isHuman()`，而它现在也认 `confirmed`（用户点了会话里的确认卡，
 * 见 `BoardConfirmedCaller`）。所以说「需要用户本人操作」并不精确——那条写入不是用户直接点的 IPC，
 * 而是他点了卡上的按钮之后主进程代执行的。准确的话是：**这件事要有人的决定才能做**。
 *
 * `what` 进错误消息，让模型 / 用户看懂「哪件事要人来点」，而不是笼统的「无权限」。
 */
export function requireHuman<T>(caller: BoardCaller | undefined, what: string): BoardWriteResult<T> | null {
  if (isHuman(caller)) return null
  return {
    ok: false,
    reason: 'forbidden',
    message: `${what}需要人的决定（用户本人点确认），AI 不能代做（权限黑名单）`
  }
}

// ── 认领 ────────────────────────────────────────────────────────────────────

/**
 * 认领来源：哪次写入让哪个会话「接管」了这张卡。
 *
 * 为什么用独立小对象而不是加两个散参数：两者必须同时出现（有 sessionId 才有意义），
 * 而 personaId 只在**跳过认领的警告**里用得上（用来回答「谁在做这个写入」）。
 *
 * 为什么它是可选参数：各写入口（IPC 与工具）都要传，但老调用点（如内部
 * 系统留痕）不必被迫传。缺省 = 不认领 + 不 warn——**内部写手不是会话，没有「谁的会话」可言**。
 */
export interface BoardClaimSource {
  /** 会话 id（`ToolContext.sessionId`）。缺失 → 跳过认领并 warn。 */
  sessionId?: string
  /** 角色 id，仅进警告文案，便于排查。 */
  personaId?: string
}

/** 记录「这个会话正在管这张卡」（方案第二步）。**只写才调，只读不调。**
 *
 * ## 什么时候调
 *
 * 四个写入口：`addDecision` / `addComment` / `setColumn` / `addCommit`。
 * `board_get` / `board_list` / `board_search` / `board_decisions` **不调**——
 * 查一下历史决策就认领，会让满看板的卡都被「认领」，评论乱跑。
 *
 * ## `sessionId` 缺失时不认领，但要 warn（不能静默）
 *
 * 子智能体那类上下文可能没有 `sessionId`。跳过是合理的（它不代表任何会话），
 * **但静默跳过是这类机制最典型的坏味道**：功能看起来在工作，实际因为上下文缺字段一直没生效，
 * 而症状是「AI 不回应」，从界面完全看不出来。所以这里打一条带 cardId + 工具名 + personaId 的警告。
 *
 * ## 上限
 *
 * 保留最近 `BOARD_CLAIMS_MAX`（5）个，按 `lastActiveAt` 降序截断。读的时侯（`normalizeCard`）
 * 也做一次同样的排序截断——手改文件塞进 50 条时同样收敛。
 */
export function touchClaim(c: BoardCard, sessionId: string | undefined, personaId: string | undefined, what: string): void {
  if (!sessionId) {
    console.warn(
      `[board] 认领被跳过：caller 没有 sessionId（卡 ${c.id} · ${c.seq} 号 · ${what} · persona=${personaId ?? '（无）'}）。` +
        `这种上下文（如子智能体）不代表任何会话，无法认领；若这张卡本该被某个会话管，请在那个会话里重做一次该写操作`
    )
    return
  }
  const now = Date.now()
  const list = (c.claims ?? []).filter((x) => x.sessionId !== sessionId)
  /*
   * 名字在认领时写入快照（AI 也会写）：取自会话对象上的 `title`。
   * 会话改名后靠 `refreshClaimNames` 在**读卡时**刷新——所以这里存快照不是「过时」的来源，
   * 而是「会话已被删除、读不到当前标题时」的兜底。
   */
  const name = sessionTitleOf(sessionId)
  list.push({ sessionId, lastActiveAt: now, ...(name ? { name } : {}) })
  list.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  c.claims = list.slice(0, BOARD_CLAIMS_MAX)
}

/** 取会话当前标题；取不到（已删除 / 空标题）返回 `undefined`，**不伪造**。 */
export function sessionTitleOf(sessionId: string): string | undefined {
  try {
    /*
     * 先看内存里的会话（刚改名还没落盘时最准），再看会话索引。**不 `getSession`**：以前读卡时
     * 每张卡最多 5 条 claim 各调一次 `getSession`，会把认领过的会话整份载入 `sessionCache`（启动期
     * 读一次卡就可能把一批历史读进内存）；标题本来就在索引里（`metaOf` 写入），O(1) 取到。
     */
    const t = cachedSession(sessionId)?.title ?? sessionMetaOf(sessionId)?.title
    return typeof t === 'string' && t.trim() ? t.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 用会话的当前标题**刷新** `claims` 上的名字（读卡时调，方案 3 的「B 实时覆盖」）。
 *
 * ## 为什么不用纯快照（A）
 *
 * 会话名会变——用户会重命名会话。纯快照的后果是「用户改了名，看板上永远显示旧名字」，
 * 而且没有入口能纠正它（除非重新认领一次）。
 *
 * ## 为什么不做成「渲染层实时查会话表」（纯 B）
 *
 * 那要给渲染层再加一条 IPC（按 sessionId 批量取标题），并且界面每次重绘都要等它。
 * 主进程这里会话索引就在手边，刷新是顺手的事，不必跨进程。
 *
 * ## 混合：读时刷新 + 快照兜底
 *
 * 会话能读到 → 用当前标题（实时）；
 * 会话读不到（已删除）→ **保留快照里的名字**（那正是用户当初看到的那个，比一串 id 前缀好读）。
 *
 * ## 边界
 *
 *  - **原地改内存对象**：下次 `persist()` 会把刷新后的名字落盘。这不是问题——
 *    落盘的仍是「当时正确的名字」，而且会话再改名下次读又会刷新。
 *  - 名字变短/变长都不改变排序：排序只看 `lastActiveAt`。
 *  - 一次读卡最多 5 条 claim，每条查一次会话索引（不读会话文件、不载入 `sessionCache`，见 `sessionTitleOf`）。
 */
function refreshClaimNames(c: BoardCard): void {
  if (!c.claims?.length) return
  for (const claim of c.claims) {
    const t = sessionTitleOf(claim.sessionId)
    if (t) claim.name = t
    // 读不到就不动：保留快照（可能为空，此时界面回落显示 id 前缀）
  }
}


// ── 查询 ────────────────────────────────────────────────────────────────────

/**
 * 全部**未结项**的卡（按 `seq` 升序，稳定展示）。
 *
 * 已结项的卡不在里面（见 `BoardCard.closedAt`）。要取单张（含已结项）用 `getCard`。
 *
 * **没有过滤参数**：广播 `emitChanged` 与工具层（prompt 拼装）都调它拿全量，界面侧的
 * 筛选在渲染层做。不在这里加「按项目 / 列 / 类型筛」的入参——多一个入参就多一处
 * 「某条路径传了、某条没传」的口径分叉，而调用方全都只要全量。
 */
export function listCards(): BoardCard[] {
  ensureLoaded()
  return [...cache.values()]
    // 读时用会话当前标题刷新认领名字（会话改名后看板立刻跟上；读不到则保留快照兜底）。
    .map((c) => {
      refreshClaimNames(c)
      return c
    })
    /*
     * 两个过滤都不能少：
     *  - `!isClosed(c)`：结项 = 从看板移出（不过滤会「关掉了又闪回来」）。
     *  - `discardedAt` 为空：**回收站的卡也在看板上就白做了**——回收站会变成只读副本，
     *    用户点「移到回收站」看到卡还在原地，会以为没生效而反复点。
     */
    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')
    .sort((a, b) => a.seq - b.seq)
}

/** 某张板上的卡（`kind`），按 `seq` 升序。已结项的同样过滤掉。 */
export function listCardsByKind(kind: BoardKind): BoardCard[] {
  return listCards().filter((c) => c.kind === kind)
}

/**
 * 取一张卡（**含已结项的**）。
 *
 * 与 `listCards()` 不同：列表过滤已结项（结项 = 从看板移出），而单张读要能取到，
 * 否则结项回执拿不到刚写进去的 4 项、界面也无法展示「这张卡已完成」的历史。
 */
export function getCard(id: string): BoardCard | null {
  ensureLoaded()
  const c = cache.get(id) ?? null
  if (c) refreshClaimNames(c)
  return c
}

/**
 * 全部卡（**含已结项的**，按 `seq` 升序）。
 *
 * 只给「按序号查」「按模块查决策」这类需要看到历史的入口用。列表与广播**必须**用
 * `listCards()`（过滤已结项），否则结项后界面会闪回。
 */
export function allCards(): BoardCard[] {
  ensureLoaded()
  return [...cache.values()].sort((a, b) => a.seq - b.seq)
}

/**
 * 某会话**当前认领/关联**的看板卡 id（`#132` 调研门「任务批次」复用要的 `taskId`）。
 *
 * ## 取法
 * 扫描未结项、未回收的卡（`listCards()`），在每张卡的 `claims` 里找该会话那条，取
 * `claim.lastActiveAt` 最大的那张——即「最近认领 / 最近活跃」的卡。同一会话可能认领多张
 * （`touchClaim` 会累积），以最近活跃的为准。
 *
 * ## 为什么它是「显式开新任务」的真实入口
 * 用户认领 / 切换到另一张卡后，那张卡的 `lastActiveAt` 变成最大，下一轮写文件的 `taskId`
 * 就自动指向新卡；`quality-guard` 的 `stateOf` 见 `taskId` 变了就重置任务内放行状态（豁免 /
 * 首次写 / 简报通过…），于是「换任务」自然重新过调研门，不需要额外 IPC。
 *
 * 没有认领任何卡 → `undefined`，调用方回落 `sess:<sessionId>`（一个会话一个任务，跨轮不重置）。
 */
export function claimedCardIdForSession(sessionId: string): string | undefined {
  if (!sessionId) return undefined
  let bestId: string | undefined
  let bestAt = -Infinity
  for (const c of listCards()) {
    const claim = (c.claims ?? []).find((x) => x.sessionId === sessionId)
    if (!claim) continue
    if (claim.lastActiveAt > bestAt) {
      bestAt = claim.lastActiveAt
      bestId = c.id
    }
  }
  return bestId
}

// ── 事务后端（M2，见 `board-tx.ts`）─────────────────────────────────────────

/*
 * 依赖方向：**store → tx**，`board-tx.ts` 反过来不 import 本文件（那里只有类型 import）。
 * 用「注入」而不是让 tx 直接 import store，是为了让 tx 保持纯逻辑、可被单测与 QA 判据单独 bundle
 * ——它要回答的「失败能不能回滚干净」正是最该被独立验证的一件事。
 */
installTxBackend({
  persist,
  /*
   * 快照必须**深拷贝卡对象**：九处写入口改的都是 `cache` 里那个对象本身（`c.title = …`、
   * 树组 `c.claims = …`），不是换对象。浅拷贝一份 Map 出来，回滚时改的仍是同一批对象，等于没回滚。
   * `structuredClone` 在这里可用（`BoardCard` 全是可序列化的数据，协议里没有函数 / Map / Date），
   * 且比 `JSON.parse(JSON.stringify())` 少一次字符串往返、保留 `undefined` 的键语义。
   */
  snapshot: () => {
    ensureLoaded()
    const cards = new Map<string, BoardCard>()
    for (const [id, c] of cache) cards.set(id, structuredClone(c))
    const projects = new Map<string, BoardProject>()
    for (const [id, p] of projectCache) projects.set(id, structuredClone(p))
    return {
      cards,
      projects,
      lastSeq,
      cardContentHashes: new Map(cardContentHashes),
      diskBaseline: diskBaseline.snapshot()
    }
  },
  /*
   * 还原：**原地换内容**（`clear` + 重新 `set`），不换 Map 引用——`cache` 是 `export const`，
   * 别的模块可能已经持有它（`board-archive.ts` 直接读）。换引用会让它们读到一个回滚前的空表。
   */
  restore: (s) => {
    cache.clear()
    for (const [id, c] of s.cards) cache.set(id, c)
    projectCache.clear()
    for (const [id, p] of s.projects) projectCache.set(id, p)
    lastSeq = s.lastSeq
    cardContentHashes.clear()
    for (const [id, h] of s.cardContentHashes) cardContentHashes.set(id, h)
    /* #85：同步基线也还原——事务里合并过外部写入又因写盘失败回滚时，下次写盘才会重新合并。 */
    diskBaseline.restore(s.diskBaseline)
  }
})
