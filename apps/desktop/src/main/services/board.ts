import { BrowserWindow, ipcMain } from 'electron'
import { readFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { getDevaHome } from './config'
import { writeFileAtomic } from './atomic-write'
import { readCommitFiles, resolveCommitRef } from './board-commits'
import {
  BOARD_COLUMN_ORDER,
  BOARD_HUMAN_CALLER,
  BOARD_KINDS,
  BOARD_PRIORITIES,
  DEFAULT_BOARD_SETTINGS,
  type BoardActor,
  type BoardArtifact,
  type BoardCaller,
  type BoardCard,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardCloseout,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardComment,
  type BoardCommentInput,
  type BoardCommitFile,
  type BoardCommitRef,
  type BoardDecision,
  type BoardDecisionHit,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardFile,
  type BoardKind,
  type BoardPriority,
  type BoardSettings,
  type BoardWriteResult
} from '../../shared/board-protocol'

/**
 * 看板 store（主进程）· 对标 `tasks.ts`：模块级内存 Map + 懒加载 + 原子回写 + 广播。
 *
 * 持久化：`~/.deva-plus/board.json` = `{ version:1, lastSeq, cards:BoardCard[] }`，走 `getDevaHome()`
 * （尊重 `DEVA_HOME`，与 config.json / tasks.json 同目录）。看板设置另存 `board-settings.json`。
 *
 * ## 与 `tasks.ts` 的两处刻意差别
 *
 * 1. **落盘调 `writeFileAtomic()`**，不手写 tmp+rename。`main/services/AGENTS.md` 登记了三处例外
 *    （memory / tasks / media-store），**本文件不是第四处**。
 * 2. `persist()` **返回是否真的落盘**，调用方据此决定要不要提示「未保存」。
 *
 * ## 这张板是什么
 *
 * 它是 **AI 的需求中台**（AI 的禅道 / Jira），不是给人看的任务板。所以：
 *  - 数据形状优先服务「AI 干活前能查到已经定了什么」（`decisions` + `listDecisionsByScope`）；
 *  - 卡的产出物是**提交**（`commits`），不是产物文件；
 *  - 五条权限黑名单在**服务层硬拦**，不靠提示词（见下面「身份」一节）。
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

/** 卡表：`id` → 卡。插入顺序不可依赖，展示一律按 `seq` 排。 */
const cache = new Map<string, BoardCard>()

/** 已发放的最大序号（删卡不复用，见 `nextSeq()`）。 */
let lastSeq = 0

/** 是否已从磁盘载入过（懒加载只做一次）。 */
let loaded = false

/** 广播用的窗口引用，`registerBoardIpc` 时注入。 */
let getWin: (() => BrowserWindow | null) | null = null

function boardFile(): string {
  return join(getDevaHome(), 'board.json')
}

function settingsFile(): string {
  return join(getDevaHome(), 'board-settings.json')
}

// ── 载入与归一 ───────────────────────────────────────────────────────────────

/**
 * 把磁盘上的一条卡归一成当前协议形状。
 *
 * 为什么要它（而不是 `parsed.cards as BoardCard[]`）：`board.json` 是**用户数据**，
 * 可能来自旧版本、可能被手改过。直接断言类型等于相信「磁盘上的东西一定合法」，
 * 而违法的表现是**静默**的：`comments` 不是数组 → 界面上加评论时 `.push` 抛在别处；
 * `column` 是个不存在的值 → 那张卡在任何列里都不显示（看起来像凭空消失）。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **旧结构有 `artifacts`、无 `decisions`**：`artifacts` 保留（协议里还有这个可选字段，
 *    界面已不读），`decisions` 补空数组。载入不报错。
 *  - **`comments` 不是数组**：置空数组。丢掉的评论找不回来，但比让整个看板载入失败好。
 *  - **`column` / `kind` 非法**：回落到 `clarify` / `req`。卡还在，位置可能不对——这是
 *    手改文件的后果，不做「猜原意」的修复。
 *  - **`seq` 不是正数**：保留原值（`Number.isFinite` 才认）。`seq` 为 0 或负数时排序会乱，
 *    但改写它等于伪造「它是第几号」，比排序乱更糟。
 *  - **`id` 缺失**：整条丢弃。没有 id 的卡无法被任何入口操作，留着只会出现在列表里点不开。
 *  - **`creator` 缺失**：补一个 `{id:'unknown',name:'未知'}`。卡不能因为作者丢了就消失
 *    （协议说 creator 必填，但磁盘上的旧数据可能没有）。
 */
function normalizeCard(raw: unknown): BoardCard | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  if (!id) return null
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  const actor = (v: unknown): BoardActor | undefined => {
    if (!v || typeof v !== 'object') return undefined
    const a = v as Record<string, unknown>
    const aid = typeof a.id === 'string' ? a.id.trim() : ''
    if (!aid) return undefined
    return { id: aid, name: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : aid }
  }

  const kind: BoardKind = BOARD_KINDS.includes(r.kind as BoardKind) ? (r.kind as BoardKind) : 'req'
  const column: BoardColumn = BOARD_COLUMN_ORDER.includes(r.column as BoardColumn)
    ? (r.column as BoardColumn)
    : 'clarify'
  const priority = BOARD_PRIORITIES.includes(r.priority as BoardPriority)
    ? (r.priority as BoardPriority)
    : undefined
  const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : undefined
  const commits = Array.isArray(r.commits)
    ? r.commits.filter((c): c is BoardCommitRef => !!c && typeof c === 'object' && typeof (c as BoardCommitRef).sha === 'string')
    : undefined
  const decisions = Array.isArray(r.decisions)
    ? r.decisions.filter((d): d is BoardDecision => !!d && typeof d === 'object' && typeof (d as BoardDecision).id === 'string')
    : []
  const artifacts = Array.isArray(r.artifacts)
    ? r.artifacts.filter((a): a is BoardArtifact => !!a && typeof a === 'object' && typeof (a as BoardArtifact).path === 'string')
    : undefined

  const now = Date.now()
  const createdAt = num(r.createdAt) ?? now
  return {
    id,
    seq: num(r.seq) ?? 0,
    title: typeof r.title === 'string' && r.title.trim() ? r.title : '（未命名）',
    kind,
    column,
    draft: r.draft === true,
    dragged: r.dragged === true,
    createdAt,
    updatedAt: num(r.updatedAt) ?? createdAt,
    /*
     * 「进列时刻」：**新名优先，旧名兜底一次，然后只写新名**。
     *
     * 这是**迁移**不是兼容层：`columnEnteredAt` 是渲染层早期的名字，协议现在只有
     * `enteredColumnAt`。旧数据首次被读进来时把旧名搬到新名（下面 `normalizeCard` 的返回里
     * 只有新名），下次 `persist()` 落盘后旧键就消失了，从此不再依赖这条兜底。
     *
     * 为什么用 `??` 不用 `||`：`enteredColumnAt` 可能是 `0`（epoch 0，测试数据 / 手改文件
     * 会出现）。`0 || x` 会退到旧名，`0 ?? x` 得到 `0` —— 而 `0` 是「进列时刻在纪元起点」，
     * 是有效值，不该被当成缺失。
     *
     * 边界：两个名字都有值时**以新名为准**（旧名不覆盖新数据）。
     */
    ...(num(r.enteredColumnAt) ?? num(r.columnEnteredAt)) !== undefined
      ? { enteredColumnAt: num(r.enteredColumnAt) ?? num(r.columnEnteredAt) }
      : {},
    ...(artifacts && artifacts.length ? { artifacts } : {}),
    comments: Array.isArray(r.comments)
      ? (r.comments.filter((c): c is BoardComment => !!c && typeof c === 'object' && typeof (c as BoardComment).id === 'string'))
      : [],
    decisions,
    ...(str(r.description) !== undefined ? { description: str(r.description) } : {}),
    ...(priority ? { priority } : {}),
    ...(tags && tags.length ? { tags } : {}),
    ...(commits && commits.length ? { commits } : {}),
    ...(str(r.sessionId) ? { sessionId: str(r.sessionId) } : {}),
    ...(str(r.sessionTitle) ? { sessionTitle: str(r.sessionTitle) } : {}),
    ...(r.closeout && typeof r.closeout === 'object' ? { closeout: r.closeout as BoardCloseout } : {}),
    ...(num(r.closedAt) !== undefined ? { closedAt: num(r.closedAt) } : {}),
    ...(actor(r.owner) ? { owner: actor(r.owner) } : {}),
    creator: actor(r.creator) ?? { id: 'unknown', name: '未知' }
  }
}

/**
 * 懒载入 `board.json`。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - **文件不存在**（从没跑过真后端）→ 空表，不报错。`listCards()` 返回 `[]`。
 *  - **文件是非法 JSON** → 空表 + `console.warn`。**不覆盖文件**：那可能是用户手改到一半，
 *    或者磁盘故障的现场，覆盖等于销毁证据。用户在界面上看到空看板，重启后仍是空——
 *    这时应该去备份里找 `board.json`，而不是让它被自动写掉。
 *  - **`cards` 不是数组** → 空表。
 *  - **`lastSeq` 比现有卡的最大 seq 小**（旧文件没有这个字段）→ 取「文件里的值」与
 *    「现有卡最大 seq」的较大者。取 max 而不是二选一：旧文件某张卡被手改出更大的 seq 时，
 *    不能让它被一个更小的 lastSeq 压住，否则新卡会与它撞号。
 */
function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  try {
    const text = readFileSync(boardFile(), 'utf8')
    const parsed = JSON.parse(text) as BoardFile
    if (parsed && Array.isArray(parsed.cards)) {
      for (const raw of parsed.cards) {
        const c = normalizeCard(raw)
        if (c) cache.set(c.id, c)
      }
    }
    let maxFromCards = 0
    for (const c of cache.values()) if (typeof c.seq === 'number' && c.seq > maxFromCards) maxFromCards = c.seq
    const fromFile = typeof parsed?.lastSeq === 'number' && parsed.lastSeq > 0 ? parsed.lastSeq : 0
    lastSeq = Math.max(fromFile, maxFromCards)
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err?.code !== 'ENOENT') {
      // 解析失败 / 读失败：留痕但不覆盖文件。用户要能从日志看出「为什么看板是空的」。
      console.warn('[board] board.json 载入失败，按空看板处理（文件未改动）：', err?.message ?? e)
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
 *  - 任何情况下都广播：广播描述的是内存态，与磁盘是否写成无关；不广播会让界面显示旧值。
 */
function persist(): boolean {
  let ok = true
  try {
    const payload: BoardFile = { version: 1, lastSeq, cards: [...cache.values()] }
    writeFileAtomic(boardFile(), JSON.stringify(payload, null, 2))
  } catch (e) {
    ok = false
    console.warn('[board] 写入 board.json 失败：', (e as Error)?.message ?? e)
  }
  emitChanged()
  return ok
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
    getWin?.()?.webContents.send('taskboard:changed', visible)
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
function nextSeq(): number {
  lastSeq += 1
  return lastSeq
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** 清理来自渲染层的 actor（只留 id + name，trim；缺 id 视为无效）。 */
function sanitizeActor(a: BoardActor | undefined): BoardActor | undefined {
  if (!a || typeof a !== 'object') return undefined
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  if (!id) return undefined
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : id
  return { id, name }
}

/** 这张卡是否已结项。判据只用 `closedAt`（`closeout` 可能被手改坏）。 */
function isClosed(c: BoardCard): boolean {
  return typeof c.closedAt === 'number' && c.closedAt > 0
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
 * 取一张**可写的**卡：不存在或已结项时直接给出该返回的拒绝结果。
 *
 * 为什么抽出来：几乎每个写入口的头三行都是「取卡 → 没有就 not-found → 结项就拒绝」。
 * 十几处各写一遍的后果不是行数，而是**漏一处**：某个新入口忘了查 `isClosed`，
 * 用户就能改一张已经结项的卡——那种漏洞靠 review 看不出来，靠一个统一入口才守得住。
 *
 * 返回 `{ card }` 表示可以写；返回 `{ reject }` 表示原样返回给调用方。
 */
function writableCard(
  cardId: string
): { card: BoardCard; reject?: undefined } | { card?: undefined; reject: BoardWriteResult<BoardCard> } {
  ensureLoaded()
  const c = cache.get(cardId)
  if (!c) return { reject: { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` } }
  if (isClosed(c)) return { reject: closedRejection<BoardCard>(c) }
  return { card: c }
}

/** 列在顺序里的下标；非法列名返回 -1。 */
function columnIndex(col: BoardColumn): number {
  return BOARD_COLUMN_ORDER.indexOf(col)
}

// ── 权限黑名单 ───────────────────────────────────────────────────────────────

/**
 * 这条调用是不是「人」。**五条黑名单的唯一判据**。
 *
 * 只认 `kind === 'human'` 且 `id === 'user'`：`kind` 由主进程构造（见文件头），
 * 所以模型无法通过工具参数伪造。反过来，任何新增的「人类入口」都必须显式传
 * `BOARD_HUMAN_CALLER`，不能靠「不传就默认是人」——那会让漏传变成提权。
 */
function isHuman(caller: BoardCaller | undefined): boolean {
  return !!caller && caller.kind === 'human' && caller.id === 'user'
}

/**
 * 拒绝非人类调用。返回 `null` 表示放行。
 *
 * `what` 进错误消息，让模型 / 用户看懂「哪件事要人来点」，而不是笼统的「无权限」。
 */
function requireHuman<T>(caller: BoardCaller | undefined, what: string): BoardWriteResult<T> | null {
  if (isHuman(caller)) return null
  return {
    ok: false,
    reason: 'forbidden',
    message: `${what}需要用户本人操作，AI 不能代做（权限黑名单）`
  }
}

// ── 查询 ────────────────────────────────────────────────────────────────────

/**
 * 全部**未结项**的卡（按 `seq` 升序，稳定展示）。
 *
 * 已结项的卡不在里面（见 `BoardCard.closedAt`）。要取单张（含已结项）用 `getCard`。
 */
export function listCards(): BoardCard[] {
  ensureLoaded()
  return [...cache.values()]
    .filter((c) => !isClosed(c))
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
  return cache.get(id) ?? null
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
  const column: BoardColumn = BOARD_COLUMN_ORDER.includes(input.column ?? 'clarify')
    ? (input.column ?? 'clarify')
    : 'clarify'
  const priority = BOARD_PRIORITIES.includes(input.priority as BoardPriority)
    ? (input.priority as BoardPriority)
    : undefined
  const tags = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim()) : []

  const card: BoardCard = {
    id: randomUUID(),
    seq: nextSeq(),
    title: title || '（未命名）',
    kind,
    column,
    // 缺省 = 草稿（协议约定）：手工新建的卡先落在第 1 列当草稿，点确认才成真卡。
    draft: input.draft !== false,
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
    ...(typeof input.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(typeof input.sessionTitle === 'string' && input.sessionTitle ? { sessionTitle: input.sessionTitle } : {}),
    ...(sanitizeActor(input.owner) ? { owner: sanitizeActor(input.owner) } : {}),
    creator
  }
  cache.set(card.id, card)
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card }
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
 *  - `title` 传空串 → 回落 `'（未命名）'`（与 `createCard` 同口径，不让卡变成无标题）。
 *  - `column` 传入非法值 → `invalid` 拒绝。**与 `createCard` 的回落不同**：新建时字段
 *    还没意义，改列是明确动作，静默改成别的列会让卡「跳」到用户没选的地方。
 */
export function updateCard(input: BoardCardUpdate): BoardWriteResult<BoardCard> {
  ensureLoaded()
  if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid', message: '入参不是对象' }
  const g = writableCard(input.id)
  if (!g.card) return g.reject
  const c = g.card

  if (typeof input.title === 'string') c.title = input.title.trim() || '（未命名）'
  if (BOARD_KINDS.includes(input.kind as BoardKind)) c.kind = input.kind as BoardKind
  if (input.column !== undefined) {
    if (!BOARD_COLUMN_ORDER.includes(input.column)) {
      return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(input.column)}` }
    }
    // 走 updateCard 改列也要维护「进列时刻」，否则停滞天数不会归零（见协议里 enteredColumnAt 的说明）。
    if (c.column !== input.column) {
      c.column = input.column
      c.enteredColumnAt = Date.now()
    }
  }
  if (typeof input.draft === 'boolean') c.draft = input.draft
  if (typeof input.dragged === 'boolean') c.dragged = input.dragged
  if (input.owner === null) delete c.owner
  else if (sanitizeActor(input.owner)) c.owner = sanitizeActor(input.owner)
  if (typeof input.description === 'string') c.description = input.description
  if (input.priority === null) delete c.priority
  else if (BOARD_PRIORITIES.includes(input.priority as BoardPriority)) c.priority = input.priority as BoardPriority
  if (Array.isArray(input.tags)) c.tags = input.tags.filter((t): t is string => typeof t === 'string' && !!t.trim())

  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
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
export function deleteCard(id: string, caller?: BoardCaller): BoardWriteResult<null> {
  ensureLoaded()
  const denied = requireHuman<null>(caller, '删卡')
  if (denied) return denied
  if (!cache.has(id)) return { ok: false, reason: 'not-found', message: `没有这张卡：${id}` }
  cache.delete(id)
  // 删卡不动 lastSeq（见 nextSeq 的说明：序号不复用）。
  if (!persist()) return { ok: false, reason: 'write-failed', message: '内存已删除，但写入 board.json 失败' }
  return { ok: true, card: null }
}

/**
 * 确认草稿卡：`draft` / `dragged` 清掉，并前进一列（末列不动）。
 *
 * **五条黑名单之一：只有人能确认草稿卡**（`draft → 真卡` 是人的动作）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`。
 *  - 已结项 → `invalid`。
 *  - 已经在末列（`building`）→ 原地不动，只清标记。此时**不刷新 `enteredColumnAt`**：
 *    列没变就不该把停滞天数清零，否则点一次确认那张卡永远显示「刚进列」。
 *  - 非草稿卡也能调（幂等）：清标记 + 前进一列。界面上的「确认产物」走的就是这条。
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
  const idx = columnIndex(c.column)
  if (idx >= 0 && idx < BOARD_COLUMN_ORDER.length - 1) {
    c.column = BOARD_COLUMN_ORDER[idx + 1]
    c.enteredColumnAt = now
  }
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 换列（拖动 / AI 往前推一格 / AI 回退）。
 *
 * ## 五条黑名单之一：往前只能推一格
 *
 * `forward = target - current`：
 *  - `forward > 1` → 拒绝（`forbidden`）。往前跳格等于绕过确认门。
 *  - `forward <= 0`（往回 / 原地）→ **不限**，可以跨格（方案 D13）。
 *    理由：往回跨格只是把事交回给人，方向是安全的。
 *
 * 人类调用不受这条限制（人在界面上拖到哪都是他的决定）。
 *
 * 边界：
 *  - 非法列名 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 列没变（原地拖）→ 允许，**不刷新 `enteredColumnAt`**（拖回原列不该重置停滞计时）。
 */
export function setColumn(
  cardId: string,
  column: BoardColumn,
  dragged: boolean,
  caller?: BoardCaller
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!BOARD_COLUMN_ORDER.includes(column)) {
    return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(column)}` }
  }
  const from = columnIndex(c.column)
  const to = columnIndex(column)
  if (!isHuman(caller) && from >= 0 && to - from > 1) {
    return {
      ok: false,
      reason: 'forbidden',
      message: `AI 往前只能推一格（${c.column} → ${column} 跨了 ${to - from} 格）；往回不限，跨格往前要用户本人拖`
    }
  }
  const now = Date.now()
  if (c.column !== column) {
    c.column = column
    c.enteredColumnAt = now
  }
  c.dragged = dragged === true
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 加一条评论。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - `authorId` 为空 → `invalid`（每一条评论都要能回答「谁写的」）。
 *  - `body` 为空 → **允许**（占位评论）。界面应避免写空，但数据层不拦：
 *    拦掉会让「先建一条再编辑」这种交互做不了。
 *  - `systemNote` 只有系统留痕传（如「按建议退回」）。它不受三段模板校验管（见协议注释）。
 */
export function addComment(cardId: string, input: BoardCommentInput): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const authorId = typeof input?.authorId === 'string' ? input.authorId.trim() : ''
  if (!authorId) return { ok: false, reason: 'invalid', message: 'authorId 不能为空' }

  const now = Date.now()
  const comment: BoardComment = {
    id: randomUUID(),
    authorId,
    authorName:
      typeof input.authorName === 'string' && input.authorName.trim() ? input.authorName.trim() : authorId,
    createdAt: now,
    body: typeof input.body === 'string' ? input.body : '',
    ...(input.resolved === true ? { resolved: true } : {}),
    ...(input.systemNote ? { systemNote: input.systemNote } : {})
  }
  c.comments.push(comment)
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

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
 *  - 卡已结项 → `invalid`。结项后不能再改结论。
 */
export function addDecision(
  cardId: string,
  input: BoardDecisionInput,
  caller?: BoardCaller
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
    // 谁定的：人类调用恒为 'user'；AI 调用记它自己的 id（角色 id），不冒名顶替。
    decidedBy: isHuman(caller) ? 'user' : (caller?.id ?? 'user'),
    createdAt: now
  }
  // 顺序约定「按 createdAt 升序」，新条目追加在末尾即可满足（createdAt 单调）。
  c.decisions = [...(c.decisions ?? []), decision]
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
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
  if (status !== 'proposed' && status !== 'confirmed' && status !== 'superseded') {
    return { ok: false, reason: 'invalid', message: `不是合法的决策状态：${String(status)}` }
  }
  const human = isHuman(caller)
  if (!human && status === 'confirmed') {
    return {
      ok: false,
      reason: 'forbidden',
      message: '把决策标成「已确认」需要用户本人点（AI 只能提候选）'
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

  d.status = status
  if (status === 'superseded') d.supersedes = supersedes
  else delete d.supersedes
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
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
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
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
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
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
  if (Array.isArray(p.tags)) input.tags = p.tags.filter((t): t is string => typeof t === 'string' && !!t.trim())
  return updateCard(input)
}

// ── 提交 ────────────────────────────────────────────────────────────────────

/**
 * 关联一个提交。**同一 sha 重复调用必须幂等**（不产生重复条目）。
 *
 * 为什么幂等是硬要求、不是防御性编程：两条机制同时存在——AI 写完 commit 主动写一遍、
 * 扫 `git log` 反查卡号再补一遍。同一次提交被两边各报一次是**常态**，
 * 不去重的话每张卡都会有一倍重复的提交。
 *
 * 幂等的语义是**覆盖而非跳过**：同 sha 再来一次时，用新内容替换旧条目（保留已有评论）。
 * 为什么覆盖：AI 第二次报同一次提交时可能带来更准的 `package` / 增删数；
 * 跳过会让第一次的粗糙数据永远留着。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `sha` 为空 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 同 sha 连挂两次：`commits.length` 只 +1，且第二次的内容生效。
 *  - 已有评论不会被覆盖掉（评论挂在提交上，是用户/AI 的输入，不该被元数据刷新清掉）。
 */
export function addCommit(cardId: string, commit: BoardCommitRef): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sha = typeof commit?.sha === 'string' ? commit.sha.trim() : ''
  if (!sha) return { ok: false, reason: 'invalid', message: '提交的 sha 不能为空' }

  const list = c.commits ?? []
  const prev = list.find((x) => x.sha === sha)
  const merged: BoardCommitRef = {
    ...commit,
    sha,
    message: typeof commit.message === 'string' ? commit.message : (prev?.message ?? ''),
    // 评论是人的输入，不被元数据刷新清掉。
    ...(prev?.comments?.length ? { comments: prev.comments } : {})
  }
  c.commits = [...list.filter((x) => x.sha !== sha), merged]
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 解除提交关联（手动补错了要能撤）。
 *
 * 边界：卡不存在 → `not-found`；sha 不在卡上 → `not-found`（不静默成功：
 * 「点了解除但没反应」比报错更让人困惑）；已结项 → `invalid`。
 */
export function removeCommit(cardId: string, sha: string): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.commits ?? []
  if (!list.some((x) => x.sha === sha)) {
    return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }
  }
  c.commits = list.filter((x) => x.sha !== sha)
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

/**
 * 给某次提交加一条评论（CR 式短评，不套卡评论那套三段校验）。
 *
 * 边界：卡 / 提交不存在 → `not-found`；`body` 为空 → `invalid`（提交评论没有
 * 「占位」的用法，空评论只会让人以为界面坏了）；已结项 → `invalid`。
 */
export function addCommitComment(cardId: string, sha: string, body: string, author: string): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'invalid', message: '提交评论不能为空' }
  const list = c.commits ?? []
  const target = list.find((x) => x.sha === sha)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }
  const now = Date.now()
  target.comments = [...(target.comments ?? []), { id: randomUUID(), author: author || '本机用户', body: text, createdAt: now }]
  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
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
  if (!c) return { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` }
  if (isClosed(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `这张卡已经结项过（${new Date(c.closedAt as number).toLocaleString()}），不覆盖原结论`,
      card: c
    }
  }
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
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已结项，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}

// ── 看板设置 ─────────────────────────────────────────────────────────────────

/**
 * 读看板设置。**缺文件 / 缺字段 / 损坏 → 一律补默认值，绝不抛、绝不返回半份**。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 首次运行没有文件 → `DEFAULT_BOARD_SETTINGS` 的**副本**（不是同一个对象：
 *    调用方改了它会污染「默认值」这份唯一事实来源）。
 *  - 旧版本文件缺新字段 → 逐键补：先铺一层默认，再盖磁盘值。**不整体丢弃**磁盘内容
 *    ——用户改过的其他设置要保住。
 *  - 字段类型不对（`columnWidth: 240` 是数字、`showDrafts: "yes"` 是字符串）→ 该字段回落默认。
 *    逐个校验，不整份作废：一个字段写坏不该把 4 项设置全清掉。
 *  - 文件是非法 JSON → 全默认。
 *  - `defaultKind` 不是 `req`/`bug` → 回落 `'req'`。
 *  - `columnWidth` 空串 → 回落 `'240'`（空列宽会让整列塌掉，看起来像卡都不见了）。
 */
export function readBoardSettings(): BoardSettings {
  const d: BoardSettings = { ...DEFAULT_BOARD_SETTINGS }
  let raw: unknown = null
  try {
    raw = JSON.parse(readFileSync(settingsFile(), 'utf8'))
  } catch {
    return d
  }
  if (!raw || typeof raw !== 'object') return d
  const r = raw as Record<string, unknown>
  const bool = (k: keyof BoardSettings): boolean =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : (d[k] as boolean)
  const str = (k: keyof BoardSettings): string =>
    typeof r[k] === 'string' && (r[k] as string).trim() ? (r[k] as string).trim() : (d[k] as string)
  return {
    showDrafts: bool('showDrafts'),
    autoConfirm: bool('autoConfirm'),
    columnWidth: str('columnWidth'),
    defaultKind: r.defaultKind === 'bug' ? 'bug' : 'req'
  }
}

/**
 * 改看板设置（**部分更新**：只覆盖传进来的键）。
 *
 * 边界：
 *  - `patch` 里只有非法值（如 `columnWidth: 12` 是数字）→ 忽略该键，其余照改，返回成功。
 *    不整体拒绝：用户改了 3 项、其中 1 项类型错时，另 2 项不该白改。
 *  - `patch` 是 `null` / 非对象 → `invalid`。
 *  - 写盘失败 → `write-failed`，**内存里的设置不改**（设置没有「先让用户看到新值」的必要，
 *    回滚更诚实——否则下次读盘才发现的差异会让人困惑）。
 *  - 并发两次：IPC 串行；每次都是「读磁盘 → 合并 → 写」，后一次读到的是前一次的结果。
 */
export function writeBoardSettings(patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> {
  if (!patch || typeof patch !== 'object') {
    return { ok: false, reason: 'invalid', message: '设置补丁不是对象' }
  }
  const next = readBoardSettings()
  if (typeof patch.showDrafts === 'boolean') next.showDrafts = patch.showDrafts
  if (typeof patch.autoConfirm === 'boolean') next.autoConfirm = patch.autoConfirm
  if (typeof patch.columnWidth === 'string' && patch.columnWidth.trim()) next.columnWidth = patch.columnWidth.trim()
  if (patch.defaultKind === 'req' || patch.defaultKind === 'bug') next.defaultKind = patch.defaultKind

  try {
    writeFileAtomic(settingsFile(), JSON.stringify(next, null, 2))
  } catch (e) {
    return {
      ok: false,
      reason: 'write-failed',
      message: `写入看板设置失败：${(e as Error).message}`,
      card: readBoardSettings()
    }
  }
  return { ok: true, card: next }
}

// ── IPC ─────────────────────────────────────────────────────────────────────

/**
 * 看板读写 IPC（全局；持久化于 `~/.deva-plus/board.json`）。
 *
 * 前缀一律 `taskboard:`：`tasks:` 已被定时任务占满，两者**不能**合并到一个命名空间
 * （`tasks-types.ts` 头注释明确警告过复用「任务 / Task」词面的危害）。
 *
 * 命名照 `<域>:<动词>-<名词>`；首参 `_e`，其余参数平铺，不包成一个大对象
 * （与 `tasks:` 一致，preload 里逐条对应）。
 *
 * ## 这里所有写操作的身份恒为「人」
 *
 * 渲染层 IPC 只由用户在界面上点击触发，所以每条写都传 `BOARD_HUMAN_CALLER`。
 * **不要**在这里接收渲染层传来的 caller——那等于让渲染层自封身份。
 * AI 走的是 `board_*` 工具，那边由 `tools.ts` 从 `ToolContext` 构造 `{kind:'ai'}`。
 */
export function registerBoardIpc(getWindow: () => BrowserWindow | null): void {
  getWin = getWindow

  ipcMain.handle('taskboard:list', (): BoardCard[] => listCards())
  ipcMain.handle('taskboard:get', (_e, id: string): BoardCard | null => getCard(id))
  ipcMain.handle('taskboard:create', (_e, input: BoardCardCreate): BoardWriteResult<BoardCard> =>
    createCard(input)
  )
  ipcMain.handle('taskboard:update', (_e, input: BoardCardUpdate): BoardWriteResult<BoardCard> =>
    updateCard(input)
  )
  ipcMain.handle('taskboard:remove', (_e, id: string): BoardWriteResult<null> =>
    deleteCard(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle('taskboard:confirm-draft', (_e, id: string): BoardWriteResult<BoardCard> =>
    confirmDraft(id, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-comment',
    (_e, cardId: string, input: BoardCommentInput): BoardWriteResult<BoardCard> => addComment(cardId, input)
  )
  ipcMain.handle(
    'taskboard:set-column',
    (_e, cardId: string, column: BoardColumn, dragged: boolean): BoardWriteResult<BoardCard> =>
      setColumn(cardId, column, dragged, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-decision',
    (_e, cardId: string, input: BoardDecisionInput): BoardWriteResult<BoardCard> =>
      addDecision(cardId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-status',
    (_e, cardId: string, decisionId: string, input: BoardDecisionStatusInput): BoardWriteResult<BoardCard> =>
      setDecisionStatus(cardId, decisionId, input, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:set-decision-stage',
    (_e, cardId: string, decisionId: string, stage: BoardDecision['stage']): BoardWriteResult<BoardCard> =>
      setDecisionStage(cardId, decisionId, stage)
  )
  ipcMain.handle(
    'taskboard:remove-decision',
    (_e, cardId: string, decisionId: string): BoardWriteResult<BoardCard> =>
      removeDecision(cardId, decisionId, BOARD_HUMAN_CALLER)
  )
  ipcMain.handle(
    'taskboard:add-commit',
    (_e, cardId: string, commit: BoardCommitRef): BoardWriteResult<BoardCard> => addCommit(cardId, commit)
  )
  ipcMain.handle('taskboard:remove-commit', (_e, cardId: string, sha: string): BoardWriteResult<BoardCard> =>
    removeCommit(cardId, sha)
  )
  ipcMain.handle(
    'taskboard:add-commit-comment',
    (_e, cardId: string, sha: string, body: string): BoardWriteResult<BoardCard> =>
      addCommitComment(cardId, sha, body, BOARD_HUMAN_CALLER.name)
  )
  ipcMain.handle(
    'taskboard:closeout',
    (_e, cardId: string, values: BoardCloseoutValues): BoardWriteResult<BoardCard> => closeoutCard(cardId, values)
  )
  ipcMain.handle('taskboard:get-settings', (): BoardSettings => readBoardSettings())
  ipcMain.handle('taskboard:set-settings', (_e, patch: Partial<BoardSettings>): BoardWriteResult<BoardSettings> =>
    writeBoardSettings(patch)
  )
  /*
   * 下面三条依赖 git（不碰 board.json）：
   *  - `save-detail` 转给 `saveDetail`（就是 updateCard 的子集）；
   *  - `resolve-commit` / `commit-files` 交给 board-commits.ts（只读查询，结果不落盘）。
   *
   * `resolve-commit` 与 `commit-files` 是**只读**的，但走 IPC 仍要 `assertInside` 那类校验——
   * 由 board-commits.ts 内部限制在 `fs-guard` 的受信根内，不接受渲染层传路径。
   */
  ipcMain.handle(
    'taskboard:save-detail',
    (_e, cardId: string, patch: BoardCardDetailPatch): BoardWriteResult<BoardCard> => saveDetail(cardId, patch)
  )
  ipcMain.handle(
    'taskboard:resolve-commit',
    (_e, shaPrefix: string): Promise<BoardCommitRef | null> => resolveCommitRef(shaPrefix)
  )
  ipcMain.handle(
    'taskboard:commit-files',
    (_e, sha: string): Promise<BoardCommitFile[]> => readCommitFiles(sha)
  )
}
