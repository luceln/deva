/**
 * 证伪「board.ts 拆成 7+ 模块后行为不变」。
 *
 * 做法：同一份探针脚本，跑两次——一次对**重构前**的源码（`07e30cf`），一次对**重构后**的源码，
 * 逐条比对两次的 JSON 输出。任何一条结果不同就判红。
 *
 * ## 为什么要两次跑、不能只跑一次
 *
 * 「纯搬移」的判据不是「新代码跑得通」，而是「新代码对同一串调用给出逐字节相同的结果」。
 * 只跑一次只能证明新代码没崩，证明不了它没在搬的过程中把某个分支改掉。
 *
 * ## 覆盖的调用面（用户点名必须覆盖的都在里面）
 *
 *  - `createCard` → `setColumn` → `closeoutCard` → `reopen` 全链路
 *  - `addComment` 的 kind 三分支（人 note / AI report / AI+systemNote event）
 *  - `purgeCard` 三条边界（在看板拒 / 回收站删 / 已结项删）
 *  - `persist` 在 `loadFailed=true` 时返回 false
 *  - `listCards` / `listCardsPaged` 的过滤与截断
 *  - 外加：项目 CRUD 七个入口、决策五个、提交三个、换列 / 撤销换列、认领、设置读写
 *
 * ## 每个场景一个独立进程
 *
 * `getDevaHome()` 首次调用即缓存 `home`，`ensureLoaded()` 也是模块级一次性。
 * 同一进程里换 `DEVA_HOME` 不会重新读盘——所以每个场景必须独立进程，
 * 由主进程按 `scenario` 参数 fork。
 *
 * ## 用法
 *
 * ```
 * node .deva/qa/probe-board-split.cjs src                 # 跑一整套，输出对比用 JSON
 * node .deva/qa/probe-board-split.cjs compare a.json b.json  # 逐条比对
 * ```
 *
 * `src` 参数是要被测的源码根（默认当前仓库 `apps/desktop/src`）。重构前的基线要把
 * `07e30cf` 的树 checkout 到临时目录，再把那里的 `src` 传进来。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const DEFAULT_SRC = path.join(REPO, 'apps', 'desktop', 'src')
/* 产物落在 `.deva/qa/dist/`（已 gitignore 的那一个目录），跑完自清。 */
const DIST = path.join(QA, 'dist', 'board-split')

/** 依赖 electron 的模块统一走替身；替身里 `ipcMain` / `BrowserWindow` 是空壳，够用。 */
const ELECTRON_STUB = path.join(QA, 'stubs', 'electron.cjs')

/**
 * 构建并加载一个 bundle。
 *
 * **同步**：场景函数里会直接 `api.board.createCard(...)`，异步会在 await 之前就被当对象用。
 * 同一进程内只构建一次（`DEVA_HOME` 相同、源码相同），重复调用返回同一个模块实例——
 * 重复 require 会拿到同一份缓存模块，`cache` 也就只有一份。
 */
let loadedKey = null
let loadedApi = null
function build(srcRoot) {
  const key = `${srcRoot}::${process.env.DEVA_HOME || ''}`
  if (loadedKey === key && loadedApi) return loadedApi
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  /*
   * 入口把 board 与 board-archive 一起 import：两者各持一份 `cache` 就会让探针
   * 看到两个世界（历史上踩过）。用一条合成入口保证同一个 bundle、同一份模块实例。
   */
  fs.writeFileSync(
    entry,
    [
      `export * as board from ${JSON.stringify(path.join(srcRoot, 'main/services/board.ts'))}`,
      `export * as archive from ${JSON.stringify(path.join(srcRoot, 'main/services/board-archive.ts'))}`,
      `export * as queue from ${JSON.stringify(path.join(srcRoot, 'main/services/board-comments-queue.ts'))}`
    ].join('\n')
  )
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(DIST, 'board.cjs'),
    alias: { electron: ELECTRON_STUB },
    logLevel: 'error'
  })
  loadedKey = key
  loadedApi = require(path.join(DIST, 'board.cjs'))
  return loadedApi
}

/** 每个场景一个临时 DEVA_HOME；**绝不碰真实 ~/.deva-plus**。 */
function freshHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `deva-board-split-${tag}-`))
  return dir
}

function writeBoardJson(home, body) {
  fs.writeFileSync(path.join(home, 'board.json'), typeof body === 'string' ? body : JSON.stringify(body, null, 2))
}

/** 结果里只留「可比较」的部分：剔除时间戳与 uuid。 */
const scrub = (v) => {
  if (Array.isArray(v)) return v.map(scrub)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, val] of Object.entries(v)) {
      if (k === 'createdAt' || k === 'updatedAt' || k === 'enteredColumnAt' || k === 'closedAt' || k === 'discardedAt' || k === 'archivedAt' || k === 'lastActiveAt' || k === 'at' || k === 'queuedAt') {
        out[k] = typeof val === 'number' ? 'TS' : val
        continue
      }
      out[k] = scrub(val)
    }
    return out
  }
  /* uuid（`randomUUID()` 铸的卡 / 项目 id）在两次跑之间必然不同：统一压成 `UUID`。
     注意只压 uuid 形态，`s_a` / `abc123` 这类场景自造的固定值要保持原样，
     否则「换了 id 但引用没跟着换」这类差异会被这条洗掉。 */
  if (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return 'UUID'
  return v
}

/** 消息里的本地化时间戳（`2026/12/3 21:29:01`）与 ISO 时间戳在两次跑之间必然不同，统一压掉。 */
const stripDate = (m) =>
  typeof m !== 'string'
    ? m
    : m
        .replace(/\d{4}\/\d{1,2}\/\d{1,2}[^）」)]*/g, 'DATE')
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.\-]+Z?/g, 'DATE')

/** 只取 `BoardWriteResult` 的判定面（ok / reason / message），避免把整张卡都拖进来。 */
const res = (r) => ({ ok: r.ok, reason: r.reason ?? null, message: stripDate(r.message) ?? null })

const SCENARIOS = {
  /** createCard → setColumn → closeoutCard → reopen 全链路。 */
  lifecycle(board) {
    const out = {}
    const created = board.createCard({ title: '链路测试卡', creator: { id: 'user', name: '用户' }, kind: 'req' })
    out.create = res(created)
    out.createdCard = { draft: created.card?.draft, column: created.card?.column, seq: created.card?.seq, kind: created.card?.kind }
    const id = created.card.id

    const ai = { kind: 'ai', id: 'p1' }
    /* AI 往前只能推一格：卡还在 clarify 时 clarify → planned 跨 2 格，应被拒。 */
    out.aiSkipTwo = res(board.setColumn(id, 'planned', false, ai))
    /* AI 不能用 cancel。 */
    out.aiCancel = res(board.setColumn(id, 'cancel', false, ai))
    /* 人推一格（AI 一格限制不适用于人）。 */
    out.setColumnClarifyToClarified = res(board.setColumn(id, 'clarified', true))
    out.afterSetColumn = board.getCard(id)?.column
    /* 人可以用 cancel。 */
    out.humanCancel = res(board.setColumn(id, 'cancel', true, { kind: 'human', id: 'user' }))
    /* 撤销回 clarified：带 expectColumn 才对得上。 */
    out.restoreMismatch = res(board.restoreColumn(id, { column: 'clarified' }, 'planned'))
    out.restore = res(board.restoreColumn(id, { column: 'clarified' }, 'cancel'))
    out.afterRestore = board.getCard(id)?.column

    /* 结项只能在 building。 */
    out.closeoutFromClarified = res(board.closeoutCard(id, { stable1: 'a' }))
    board.setColumn(id, 'planned', true)
    board.setColumn(id, 'building', true)
    out.closeout = res(board.closeoutCard(id, { stable1: '稳定1', stable2: '稳定2', improve1: '改进1', improve2: '改进2' }))
    out.closedAtSet = typeof board.getCard(id)?.closedAt === 'number'
    out.closeoutAgain = res(board.closeoutCard(id, { stable1: 'x' }))
    /* 结项后在 listCards 里消失，在 allCards 里还在。 */
    out.listAfterClose = board.listCards().map((c) => c.seq)
    out.allAfterClose = board.allCards().map((c) => c.seq)
    out.closedList = board.archive.listClosed().map((c) => c.seq)

    out.reopen = res(board.archive.reopenCard(id))
    out.reopenAgain = res(board.archive.reopenCard(id))
    out.afterReopen = { column: board.getCard(id)?.column, closedAt: board.getCard(id)?.closedAt ?? null }
    /* reopen 刷新 enteredColumnAt（结项半年后重开不该继续算停滞）。 */
    out.enteredColumnAtRefreshed = typeof board.getCard(id)?.enteredColumnAt === 'number'
    out.listAfterReopen = board.listCards().map((c) => c.seq)
    return out
  },

  /** addComment 的 kind 三分支。 */
  commentKind(board) {
    const out = {}
    const c = board.createCard({ title: '评论分支', creator: { id: 'user', name: '用户' } })
    const id = c.card.id
    const human = { kind: 'human', id: 'user' }

    /* 测试前置：把一半评论用 createCard 之外的入口写，避免一次全落同一个 author。 */
    board.addComment(id, { authorId: 'user', authorName: '用户', body: '人写的一条' }, human)
    board.addComment(id, { authorId: 'p1', authorName: '角色', body: 'AI 的 report' }, { kind: 'ai', id: 'p1' })
    board.addComment(id, { authorId: 'p1', authorName: '角色', body: 'AI 的系统留痕', systemNote: 'rollback' }, { kind: 'ai', id: 'p1' })
    /* AI 传 kind=note 必须被拒（伪装人话）。 */
    out.aiNote = res(board.addComment(id, { authorId: 'p1', authorName: '角色', body: 'x', kind: 'note' }, { kind: 'ai', id: 'p1' }))
    /* 人传 kind=report 也归一成 note。 */
    board.addComment(id, { authorId: 'user', authorName: '用户', body: '人硬传 report', kind: 'report' }, human)
    /* 空 authorId 拒绝。 */
    out.emptyAuthor = res(board.addComment(id, { authorId: '  ', body: 'x' }, human))

    const card = board.getCard(id)
    out.kinds = card.comments.map((x) => ({ body: x.body, kind: x.kind ?? null, systemNote: x.systemNote ?? null }))

    /* 回复上挂 + 回复已解决的一级评论会重开它。 */
    const root = card.comments[0]
    board.setCommentResolved(id, root.id, true, human)
    out.resolvedBefore = board.getCard(id).comments.find((x) => x.id === root.id).resolved
    board.addComment(id, { authorId: 'p1', authorName: '角色', body: '回复你', parentId: root.id }, { kind: 'ai', id: 'p1' })
    out.resolvedAfterReply = board.getCard(id).comments.find((x) => x.id === root.id).resolved

    /* AI 关自己刚写的评论要拒（没人回复过它）。 */
    const aiComment = board.getCard(id).comments.find((x) => x.authorId === 'p1' && !x.parentId && x.body === 'AI 的 report')
    out.aiResolveOwn = res(board.setCommentResolved(id, aiComment.id, true, { kind: 'ai', id: 'p1' }))
    out.humanResolveAny = res(board.setCommentResolved(id, aiComment.id, true, human))
    /* 二级不承载 resolved。 */
    const reply = board.getCard(id).comments.find((x) => x.parentId)
    out.resolveReply = res(board.setCommentResolved(id, reply.id, true, human))
    /* 删评论连带二级。 */
    out.removeCommentAi = res(board.removeComment(id, root.id, { kind: 'ai', id: 'p1' }))
    out.removeComment = board.removeComment(id, root.id, human)
    out.commentsAfterRemove = board.getCard(id).comments.length
    return out
  },

  /** purgeCard 三条边界。 */
  purge(board) {
    const out = {}
    const human = { kind: 'human', id: 'user' }
    const a = board.createCard({ title: '在看板上的卡', creator: { id: 'user', name: '用户' } }).card
    const b = board.createCard({ title: '丢进回收站的卡', creator: { id: 'user', name: '用户' } }).card
    const c = board.createCard({ title: '已结项的卡', creator: { id: 'user', name: '用户' } }).card

    /* 1) 在看板上 → 拒。 */
    out.onBoard = res(board.archive.purgeCard(a.id, human))
    /* AI 一律拒。 */
    out.ai = res(board.archive.purgeCard(b.id, { kind: 'ai', id: 'p1' }))
    /* 2) 回收站里 → 允许。 */
    board.deleteCard(b.id, human)
    out.trashDelete = res(board.archive.purgeCard(b.id, human))
    out.bGone = board.getCard(b.id) === null
    /* 3) 已结项 → 允许。 */
    board.setColumn(c.id, 'planned', true)
    board.setColumn(c.id, 'building', true)
    board.closeoutCard(c.id, {})
    out.closedDelete = res(board.archive.purgeCard(c.id, human))
    out.cGone = board.getCard(c.id) === null
    /* 不存在的卡 → not-found。 */
    out.missing = res(board.archive.purgeCard('nope', human))
    /* soft delete 的边界：已结项不能进回收站。 */
    const d = board.createCard({ title: 'x', creator: { id: 'user', name: '用户' } }).card
    board.setColumn(d.id, 'planned', true)
    board.setColumn(d.id, 'building', true)
    board.closeoutCard(d.id, {})
    out.softDeleteClosed = res(board.deleteCard(d.id, human))
    /* 已在回收站再删一次 → invalid。 */
    const e = board.createCard({ title: 'y', creator: { id: 'user', name: '用户' } }).card
    board.deleteCard(e.id, human)
    out.softDeleteTwice = res(board.deleteCard(e.id, human))
    /* 回收站里的卡在 listCards 里消失、在 listTrash 里出现。 */
    out.listSeqs = board.listCards().map((x) => x.seq)
    out.trashSeqs = board.archive.listTrash().map((x) => x.seq)
    /* 恢复回来。 */
    out.restoreDiscarded = res(board.archive.restoreDiscarded(e.id))
    out.restoredSeqs = board.listCards().map((x) => x.seq)
    return out
  },

  /** persist 在 loadFailed=true 时返回 false。 */
  loadFailed() {
    const home = process.env.DEVA_HOME
    /* 非法 JSON → quarantineCorruptBoard → loadFailed=true。 */
    writeBoardJson(home, '{ this is not json')
    const board = build(process.env.PROBE_SRC)
    const api = board
    const out = {}
    /* 先读一次触发 ensureLoaded。 */
    out.list = api.board.listCards().length
    /* persist 必须返 false（守卫）。 */
    out.persistResult = api.board.persist()
    /* 新建卡仍成功改内存，但报 write-failed。 */
    const created = api.board.createCard({ title: '损坏后新建', creator: { id: 'user', name: '用户' } })
    out.createResult = res(created)
    out.createReportedCard = created.card ? 'has-card' : 'no-card'
    /* 原文件被改名成 .corrupt-* 且**内容没被覆盖**。 */
    const files = fs.readdirSync(home)
    out.hasCorrupt = files.some((f) => f.startsWith('board.json.corrupt-'))
    const corrupt = files.find((f) => f.startsWith('board.json.corrupt-'))
    out.corruptBody = corrupt ? fs.readFileSync(path.join(home, corrupt), 'utf8') : null
    /* board.json 本身**不存在**（改名走了，没写新的）。 */
    out.boardJsonExists = fs.existsSync(path.join(home, 'board.json'))
    return out
  },

  /** 结构异常（cards 不是数组）也要走同一条「不许静默当空看板」路径。 */
  badStruct() {
    const home = process.env.DEVA_HOME
    writeBoardJson(home, { version: 1, lastSeq: 5, cards: 'not-an-array' })
    const api = build(process.env.PROBE_SRC)
    const out = {}
    out.list = api.board.listCards().length
    out.persistResult = api.board.persist()
    const files = fs.readdirSync(home)
    out.hasCorrupt = files.some((f) => f.startsWith('board.json.corrupt-'))
    out.boardJsonExists = fs.existsSync(path.join(home, 'board.json'))
    return out
  },

  /** listCards / listCardsPaged 的过滤与截断。 */
  listing() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const p1 = board.createProject({ name: '项目一' }).card
    const p2 = board.createProject({ name: '项目二' }).card
    /* 建 8 张卡，分散到两个项目、两种 kind、三列。 */
    const made = []
    for (let i = 0; i < 8; i++) {
      const r = board.createCard({
        title: `卡 ${i}`,
        kind: i % 2 === 0 ? 'req' : 'bug',
        column: ['clarify', 'clarified', 'planned'][i % 3],
        projectId: i < 4 ? p1.id : p2.id,
        creator: { id: 'user', name: '用户' }
      })
      made.push(r.card)
    }
    out.total = board.listCards().length
    out.byProject1 = board.listCards({ project: p1.id }).map((c) => c.seq)
    out.byProject2 = board.listCards({ project: p2.id }).map((c) => c.seq)
    out.byKindReq = board.listCards({ kind: 'req' }).map((c) => c.seq)
    out.byKindBug = board.listCards({ kind: 'bug' }).map((c) => c.seq)
    out.byColumnClarified = board.listCards({ column: 'clarified' }).map((c) => c.seq)
    out.combo = board.listCards({ project: p1.id, kind: 'req' }).map((c) => c.seq)
    /* default 项目：没传 projectId 的卡 */
    const orphan = board.createCard({ title: '无项目', creator: { id: 'user', name: '用户' } }).card
    out.defaultProject = board.listCards({ project: board.DEFAULT_PROJECT_ID }).map((c) => c.seq)
    out.orphanSeq = orphan.seq
    /* 分页：limit 2 → 截断数 = 总数 - 2 */
    const paged = board.listCardsPaged({ limit: 2 })
    out.paged2 = { seqs: paged.cards.map((c) => c.seq), truncated: paged.truncated }
    /* limit 0 / 负数 / 非数字 → 默认上限，不截断（这里卡数远小于 500） */
    out.pagedZero = board.listCardsPaged({ limit: 0 }).truncated
    out.pagedNeg = board.listCardsPaged({ limit: -5 }).truncated
    out.pagedNaN = board.listCardsPaged({ limit: 'x' }).truncated
    /* listCards 传 limit 不截断 */
    out.listWithLimit = board.listCards({ limit: 2 }).length
    /* listCardsByKind */
    out.byKindAll = board.listCardsByKind('req').map((c) => c.seq)
    return out
  },

  /** 项目 CRUD 七个入口（含删项目给卡找出路）。 */
  projects() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const human = { kind: 'human', id: 'user' }
    out.empty = board.listProjects().length

    const a = board.createProject({ name: '同名' })
    out.createA = res(a)
    out.dupName = res(board.createProject({ name: '同名' }))
    /* 同名不同 root 允许 */
    out.dupNameDiffRoot = res(board.createProject({ name: '同名', root: '/tmp/x' }))
    out.emptyName = res(board.createProject({ name: '   ' }))
    /* 空 root 存 null */
    out.aRoot = a.card.root

    out.updateSameName = res(board.updateProject(a.card.id, { name: '同名' }))
    out.updateEmptyName = res(board.updateProject(a.card.id, { name: '' }))
    out.updateMissing = res(board.updateProject('nope', { name: 'x' }))

    out.archive = res(board.archiveProject(a.card.id))
    out.archiveAgain = res(board.archiveProject(a.card.id))
    out.listNoArchived = board.listProjects().map((p) => p.name)
    out.listWithArchived = board.listProjects(true).map((p) => p.name)
    out.unarchive = res(board.unarchiveProject(a.card.id))
    out.unarchiveAgain = res(board.unarchiveProject(a.card.id))

    /* 删项目：无卡直接删 */
    const empty = board.createProject({ name: '空项目' }).card
    out.deleteEmpty = res(board.deleteProject(empty.id, undefined, human))

    /* 有卡不传 del → invalid */
    const p = board.createProject({ name: '有卡项目' }).card
    const card = board.createCard({ title: 'c', projectId: p.id, creator: { id: 'user', name: '用户' } }).card
    out.deleteWithCardsNoMode = res(board.deleteProject(p.id, undefined, human))
    out.deleteBadMode = res(board.deleteProject(p.id, { mode: 'zzz' }, human))
    /* archive 档：项目不删、卡不动 */
    out.deleteArchiveMode = res(board.deleteProject(p.id, { mode: 'archive' }, human))
    out.afterArchiveMode = {
      projectExists: board.getProject(p.id) !== null,
      archived: board.getProject(p.id)?.archivedAt !== undefined,
      cardProject: board.getCard(card.id)?.projectId
    }
    /* 归档后再走 archive 档 → invalid */
    out.deleteArchiveAgain = res(board.deleteProject(p.id, { mode: 'archive' }, human))

    /* move 档 */
    const target = board.createProject({ name: '目标项目' }).card
    out.moveNoTarget = res(board.deleteProject(p.id, { mode: 'move' }, human))
    out.moveSelf = res(board.deleteProject(p.id, { mode: 'move', moveTo: p.id }, human))
    out.moveMissing = res(board.deleteProject(p.id, { mode: 'move', moveTo: 'nope' }, human))
    /* 迁进已归档项目 → invalid */
    const archivedTarget = board.createProject({ name: '归档目标' }).card
    board.archiveProject(archivedTarget.id)
    out.moveToArchived = res(board.deleteProject(p.id, { mode: 'move', moveTo: archivedTarget.id }, human))
    out.moveOk = board.deleteProject(p.id, { mode: 'move', moveTo: target.id }, human)
    out.movedShape = out.moveOk.moved
    delete out.moveOk.moved
    out.afterMove = { cardProject: board.getCard(card.id)?.projectId, srcGone: board.getProject(p.id) === null }
    /* AI 删项目 → forbidden */
    out.deleteAi = res(board.deleteProject(target.id, undefined, { kind: 'ai', id: 'p1' }))
    return out
  },

  /** 决策五个入口。 */
  decisions() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const human = { kind: 'human', id: 'user' }
    const ai = { kind: 'ai', id: 'p1' }
    const card = board.createCard({ title: '决策卡', creator: { id: 'user', name: '用户' } }).card

    out.emptyConclusion = res(board.addDecision(card.id, { conclusion: '', reason: 'r', scope: 's' }, human))
    out.emptyReason = res(board.addDecision(card.id, { conclusion: 'c', reason: '  ', scope: 's' }, human))
    out.emptyScope = res(board.addDecision(card.id, { conclusion: 'c', reason: 'r', scope: '' }, human))
    out.aiConfirmed = res(board.addDecision(card.id, { conclusion: 'c', reason: 'r', scope: 's', status: 'confirmed' }, ai))
    out.supersededNoRef = res(board.addDecision(card.id, { conclusion: 'c', reason: 'r', scope: 's', status: 'superseded' }, human))
    /* stage 非法回落 detail */
    const d = board.addDecision(card.id, { conclusion: '语义级', reason: 'r', scope: 'renderer/BoardPane.tsx', status: 'confirmed', stage: 'zzz' }, human)
    out.addOk = res(d)
    out.stageFallback = board.getCard(card.id).decisions[0].stage

    /* 语义级失效 → 建议退 clarify */
    const sem = board.addDecision(card.id, { conclusion: '语义', reason: 'r', scope: 'BoardPane.tsx', status: 'confirmed', stage: 'semantic' }, human)
    out.rollbackNone = board.rollbackSuggestion(card.id)
    board.setDecisionStatus(card.id, sem.card.decisions.find((x) => x.conclusion === '语义').id, { status: 'superseded', supersedes: 'x' }, human)
    out.rollbackSemantic = board.rollbackSuggestion(card.id).column
    /* 范围级失效（语义级不在了）→ planned */
    const card2 = board.createCard({ title: '范围卡', creator: { id: 'user', name: '用户' } }).card
    const scopeD = board.addDecision(card2.id, { conclusion: '范围', reason: 'r', scope: 'tools.ts', status: 'confirmed', stage: 'scope' }, human)
    board.setDecisionStatus(card2.id, scopeD.card.decisions[0].id, { status: 'superseded', supersedes: 'y' }, human)
    out.rollbackScope = board.rollbackSuggestion(card2.id).column

    /* AI 不能改人写的决策 */
    const humanD = board.getCard(card.id).decisions.find((x) => x.decidedBy === 'user')
    out.aiEditHuman = res(board.setDecisionStatus(card.id, humanD.id, { status: 'confirmed' }, ai))
    out.aiDeleteHuman = res(board.removeDecision(card.id, humanD.id, ai))
    /* AI 不能把决策写成 confirmed */
    const aiD = board.addDecision(card.id, { conclusion: 'AI 提的', reason: 'r', scope: 's' }, ai)
    out.aiDecisionStatus = board.getCard(card.id).decisions.find((x) => x.conclusion === 'AI 提的').status
    out.aiConfirmExisting = res(board.setDecisionStatus(card.id, aiD.card.decisions.find((x) => x.conclusion === 'AI 提的').id, { status: 'confirmed' }, ai))

    /* setDecisionStage */
    out.stageBad = res(board.setDecisionStage(card.id, humanD.id, 'zzz'))
    out.stageOk = res(board.setDecisionStage(card.id, humanD.id, 'semantic'))
    out.stageMissing = res(board.setDecisionStage(card.id, 'nope', 'detail'))

    /* listDecisionsByScope 双向包含 */
    out.scopeShort = board.listDecisionsByScope('BoardPane.tsx').length
    out.scopeLong = board.listDecisionsByScope('renderer/src/redesign/BoardPane.tsx').length
    out.scopeEmpty = board.listDecisionsByScope('').length
    out.scopeNoMatch = board.listDecisionsByScope('nothing-here').length

    /* 结项后不能改决策 */
    board.setColumn(card.id, 'planned', true)
    board.setColumn(card.id, 'building', true)
    board.closeoutCard(card.id, {})
    out.decisionOnClosed = res(board.addDecision(card.id, { conclusion: 'c', reason: 'r', scope: 's' }, human))
    return out
  },

  /** 提交三个入口（幂等 / not-found / 二级回复 / 空 body）。 */
  commits() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const card = board.createCard({ title: '提交卡', creator: { id: 'user', name: '用户' } }).card
    out.emptySha = res(board.addCommit(card.id, { sha: '  ' }))
    out.add1 = res(board.addCommit(card.id, { sha: 'abc123', message: 'first', additions: 1, deletions: 2 }))
    out.add2 = res(board.addCommit(card.id, { sha: 'abc123', message: 'second', additions: 9, deletions: 9 }))
    const cardNow = board.getCard(card.id)
    out.commitCount = cardNow.commits.length
    out.commitMessage = cardNow.commits[0].message
    out.commitAdditions = cardNow.commits[0].additions
    /* 提交评论：空 body 拒 */
    out.emptyComment = res(board.addCommitComment(card.id, 'abc123', '   ', '用户'))
    out.comment1 = res(board.addCommitComment(card.id, 'abc123', '一级评论', '用户'))
    const c1 = board.getCard(card.id).commits[0].comments[0]
    out.comment2 = res(board.addCommitComment(card.id, 'abc123', '二级回复', '角色', c1.id))
    /* 回复目标不在这次提交里 → invalid */
    out.commentBadParent = res(board.addCommitComment(card.id, 'abc123', 'x', '用户', 'nope'))
    /* 提交不存在 → not-found */
    out.commentMissingCommit = res(board.addCommitComment(card.id, 'zzz', 'x', '用户'))
    /* 挂提交不清评论 */
    board.addCommit(card.id, { sha: 'abc123', message: 'third' })
    out.commentsSurvive = board.getCard(card.id).commits[0].comments.length
    out.removeMissing = res(board.removeCommit(card.id, 'zzz'))
    out.remove = res(board.removeCommit(card.id, 'abc123'))
    out.commitsAfterRemove = (board.getCard(card.id).commits ?? []).length
    /* AI 也能挂提交（不越权） */
    out.aiAdd = res(board.addCommit(card.id, { sha: 'def456' }, { sessionId: 's_1', personaId: 'p1' }))
    /* 结项后不能挂提交 */
    board.setColumn(card.id, 'planned', true)
    board.setColumn(card.id, 'building', true)
    board.closeoutCard(card.id, {})
    out.addOnClosed = res(board.addCommit(card.id, { sha: 'aaa111' }))
    return out
  },

  /** saveDetail：只认三个协议字段；commits / enteredColumnAt 必须忽略。 */
  detail(board) {
    const out = {}
    const card = board.createCard({ title: '详情卡', tags: ['a'], creator: { id: 'user', name: '用户' } }).card
    const before = board.getCard(card.id).enteredColumnAt
    out.save = res(board.saveDetail(card.id, {
      description: '新描述',
      priority: 'p0',
      tags: ['x', 'y'],
      commits: [{ sha: 'hack' }],
      enteredColumnAt: 1
    }))
    const after = board.getCard(card.id)
    out.patch = { description: after.description, priority: after.priority, tags: after.tags, commits: after.commits ?? null }
    /* enteredColumnAt 不能被 saveDetail 刷新（停滞信号靠它）。 */
    out.enteredColumnAtUnchanged = after.enteredColumnAt === before
    /* priority: undefined 是「取消优先级」 */
    out.clearPriority = res(board.saveDetail(card.id, { priority: undefined }))
    out.priorityAfterClear = board.getCard(card.id).priority ?? null
    /* 只改 tags 不碰 priority */
    board.saveDetail(card.id, { priority: 'p1' })
    board.saveDetail(card.id, { tags: ['z'] })
    out.priorityKept = board.getCard(card.id).priority
    /* 空 patch 仍成功 */
    out.emptyPatch = res(board.saveDetail(card.id, {}))
    return out
  },

  /** 认领：指派是替换语义；撤回；AI 也能撤回。 */
  claims(board) {
    const out = {}
    const human = { kind: 'human', id: 'user' }
    const ai = { kind: 'ai', id: 'p1' }
    const card = board.createCard({ title: '认领卡', creator: { id: 'user', name: '用户' } }).card
    out.emptySession = res(board.claimCardByHuman(card.id, '  ', undefined, human))
    out.aiClaim = res(board.claimCardByHuman(card.id, 's_a', undefined, ai))
    out.claimA = res(board.claimCardByHuman(card.id, 's_a', '会话A', human))
    out.claimB = res(board.claimCardByHuman(card.id, 's_b', '会话B', human))
    out.claimsAfterReplace = board.getCard(card.id).claims.map((x) => x.sessionId)
    out.unclaimMissing = res(board.unclaimCard(card.id, 's_c', human))
    out.unclaim = res(board.unclaimCard(card.id, 's_b', human))
    out.claimsAfterUnclaim = board.getCard(card.id).claims.map((x) => x.sessionId)
    /* AI 撤回也放行 */
    out.aiUnclaim = res(board.unclaimCard(card.id, 's_a', ai))
    out.claimsEmpty = board.getCard(card.id).claims
    /* 认领后 AI 写评论会自动认领回来 */
    board.addComment(card.id, { authorId: 'p1', authorName: 'r', body: 'x' }, ai, { sessionId: 's_z', personaId: 'p1' })
    out.claimsAfterAiWrite = board.getCard(card.id).claims.map((x) => x.sessionId)
    return out
  },

  /** setColumnWithNote：一次落盘、一次广播；换列被拒时评论一个字都不写。 */
  setColumnWithNote(board) {
    const out = {}
    const card = board.createCard({ title: '退回卡', creator: { id: 'user', name: '用户' } }).card
    board.setColumn(card.id, 'clarified', true)
    /* 空 body → 退回普通换列 */
    out.emptyNote = res(board.setColumnWithNote(card.id, 'clarified', { authorId: 'user', authorName: '用户', body: '  ' }))
    out.commentsAfterEmptyNote = board.getCard(card.id).comments.length
    /* 有 body → 写一条 systemNote: rollback 的评论 */
    out.withNote = res(board.setColumnWithNote(card.id, 'clarify', { authorId: 'user', authorName: '用户', body: '依据' }))
    const cm = board.getCard(card.id).comments
    out.noteShape = cm.map((x) => ({ body: x.body, systemNote: x.systemNote ?? null, kind: x.kind ?? null }))
    /* 换列被拒（AI 跨格往前）→ 评论不写 */
    const before = board.getCard(card.id).comments.length
    out.rejected = res(board.setColumnWithNote(card.id, 'building', { authorId: 'p1', authorName: 'r', body: '依据2' }, { kind: 'ai', id: 'p1' }))
    out.commentsUnchangedOnReject = board.getCard(card.id).comments.length === before
    return out
  },

  /** 看板设置：缺文件补默认、坏 JSON 全默认、部分更新、类型错忽略。 */
  settings(board) {
    const out = {}
    out.defaults = board.readBoardSettings()
    out.badPatch = res(board.writeBoardSettings(null))
    out.write = res(board.writeBoardSettings({ showDrafts: true, columnWidth: '320', defaultKind: 'bug' }))
    out.readBack = board.readBoardSettings()
    /* 类型错忽略该键 */
    out.writeBadType = res(board.writeBoardSettings({ columnWidth: 12, showDrafts: false }))
    out.readBack2 = board.readBoardSettings()
    return out
  }
}

function runOne(name, srcRoot) {
  const fn = SCENARIOS[name]
  if (!fn) throw new Error(`no scenario ${name}`)
  const api = build(srcRoot)
  /*
   * 传一个**合成门面**给场景：`board.*` 是门面导出，`board.archive.*` / `board.persist`
   * 这类跨模块调用走同一份模块实例。把 archive 的名字挂到同一个对象下，
   * 场景里就能写 `board.listClosed()` 而不用区分它来自哪个文件。
   */
  const facade = Object.assign(Object.create(null), api.board, {
    archive: api.archive,
    queue: api.queue
  })
  const result = fn(facade)
  return scrub(result)
}

const CASES = [
  'lifecycle',
  'commentKind',
  'purge',
  'loadFailed',
  'badStruct',
  'listing',
  'projects',
  'decisions',
  'commits',
  'detail',
  'claims',
  'setColumnWithNote',
  'settings'
]

function runAll(srcRoot) {
  const out = {}
  for (const c of CASES) {
    const home = freshHome(c)
    const r = cp.spawnSync(process.execPath, [__filename, 'one', c], {
      encoding: 'utf8',
      env: { ...process.env, DEVA_HOME: home, PROBE_SRC: srcRoot },
      windowsHide: true,
      timeout: 300000
    })
    const raw = (r.stdout || '').trim()
    const last = raw.split('\n').pop()
    try {
      out[c] = JSON.parse(last)
    } catch {
      out[c] = { _error: true, _raw: `${raw.slice(-800)}${(r.stderr || '').slice(-800)}`, _code: r.status }
    }
      fs.rmSync(home, { recursive: true, force: true })
  }
  return out
}

function compare(aFile, bFile) {
  const a = JSON.parse(fs.readFileSync(aFile, 'utf8'))
  const b = JSON.parse(fs.readFileSync(bFile, 'utf8'))
  let pass = 0
  let fail = 0
  const diffs = []
  for (const c of CASES) {
    const left = JSON.stringify(a[c], null, 1)
    const right = JSON.stringify(b[c], null, 1)
    if (left === right) {
      pass++
      console.log(`  PASS ${c}`)
    } else {
      fail++
      console.log(`  FAIL ${c}`)
      /* 逐键指出差异，避免只给两坨 JSON。 */
      const la = flatten(a[c])
      const lb = flatten(b[c])
      const keys = new Set([...Object.keys(la), ...Object.keys(lb)])
      for (const k of keys) {
        if (JSON.stringify(la[k]) !== JSON.stringify(lb[k])) {
          diffs.push(`    ${c}.${k}: before=${JSON.stringify(la[k])} after=${JSON.stringify(lb[k])}`)
        }
      }
    }
  }
  for (const d of diffs) console.log(d)
  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`)
  process.exit(fail === 0 ? 0 : 1)
}

function flatten(obj, prefix = '', out = {}) {
  if (obj === null || typeof obj !== 'object') {
    out[prefix] = obj
    return out
  }
  if (Array.isArray(obj)) {
    out[prefix] = obj
    return out
  }
  for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
  return out
}

if (require.main === module) {
  const [cmd, arg1, arg2] = process.argv.slice(2)
  if (cmd === 'one') {
    const r = runOne(arg1, process.env.PROBE_SRC || DEFAULT_SRC)
    process.stdout.write(JSON.stringify(r))
  } else if (cmd === 'compare') {
    compare(arg1, arg2)
  } else {
    const src = arg1 && arg1 !== 'src' ? path.resolve(arg1) : DEFAULT_SRC
    const out = runAll(src)
    process.stdout.write(JSON.stringify(out))
  }
}