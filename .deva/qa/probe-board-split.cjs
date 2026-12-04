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
 *  - 软删 / 回收站 / 恢复的边界（`closedAt` 与 `discardedAt` 互斥、重复删、恢复回原列）
 *  - 回收站里的卡**不被其它写入口打开**（`writableCard` 的默认拦截；`closeoutCard`
 *    是已知例外，见该场景里的注释）
 *  - 回收站 30 天保留期：过期的从 `listTrash` 消失，但**数据仍在 `board.json`**
 *  - `persist` 在 `loadFailed=true` 时返回 false
 *  - `listCards` 的全量语义（已结项 / 回收站不出现，按 seq 升序）+ `listCardsByKind`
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
 * `07e30cf` 的树 checkout 到临时目录，再把那里的 `src` 传进来：
 *
 * ```
 * git archive 07e30cf apps/desktop/src | tar -x -C /tmp/base
 * node .deva/qa/probe-board-split.cjs /tmp/base/apps/desktop/src > before.json
 * node .deva/qa/probe-board-split.cjs src > after.json
 * node .deva/qa/probe-board-split.cjs compare before.json after.json
 * ```
 *
 * 基线树在仓库外，裸包名（ignore / fflate / mcp sdk）从那里往上找不到 node_modules，
 * 所以构建时显式给了 `nodePaths`——两边的构建条件必须一致，否则「基线跑不起来」会被
 * 误读成「代码有问题」。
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
      `export * as queue from ${JSON.stringify(path.join(srcRoot, 'main/services/board-comments-queue.ts'))}`,
      /*
       * 渲染层的纯函数（结项候选抽取）。**它不是主进程代码**，但它决定「哪些字段能进结项结论」，
       * 而那条规则与里程碑回刷是联动的（回刷一开，AI 写的事件就会混进结项素材）。
       * 纯函数无 IO、无 React，可以在这个 Node 进程里直接跑。
       */
      `export * as shared from ${JSON.stringify(path.join(srcRoot, 'renderer/src/redesign/board-shared.ts'))}`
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
    /* 基线树在仓库外（`/tmp-probe/base/...`），裸包名（ignore / fflate / mcp sdk）从那里
       往上找不到 node_modules；显式指到本仓的，两边构建条件才一致。 */
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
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
    const human = { kind: 'human', id: 'user' }
    /* AI 往前只能推一格：卡还在 clarify 时 clarify → planned 跨 2 格，应被拒。 */
    out.aiSkipTwo = res(board.setColumn(id, 'planned', false, ai))
    /* AI 不能用 cancel。 */
    out.aiCancel = res(board.setColumn(id, 'cancel', false, ai))
    /* 人推一格（AI 一格限制不适用于人）。 */
    out.setColumnClarifyToClarified = res(board.setColumn(id, 'clarified', true, human))
    out.afterSetColumn = board.getCard(id)?.column
    /* 人可以用 cancel。 */
    out.humanCancel = res(board.setColumn(id, 'cancel', true, human))
    /* 撤销回 clarified：带 expectColumn 才对得上。 */
    out.restoreMismatch = res(board.restoreColumn(id, { column: 'clarified' }, 'planned'))
    out.restore = res(board.restoreColumn(id, { column: 'clarified' }, 'cancel'))
    out.afterRestore = board.getCard(id)?.column

    /* 结项只能在 building。 */
    out.closeoutFromClarified = res(board.closeoutCard(id, { stable1: 'a' }))
    out.toPlanned = res(board.setColumn(id, 'planned', true, human))
    out.toBuilding = res(board.setColumn(id, 'building', true, human))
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

  /** 软删 / 回收站 / 恢复的边界（`purgeCard` 已删，这里只测仍在的路径）。 */
  softDelete(board) {
    const out = {}
    const human = { kind: 'human', id: 'user' }
    /* 已结项不能进回收站（结项优先）。 */
    const d = board.createCard({ title: 'x', creator: { id: 'user', name: '用户' } }).card
    board.setColumn(d.id, 'planned', true, human)
    board.setColumn(d.id, 'building', true, human)
    /* `{}` 会被拒（四项皆有校验）；用完整值才能造出真结项的卡。 */
    out.closeoutForClosed = res(board.closeoutCard(d.id, { stable1: 's1', improve1: 'i1' }))
    out.dIsClosed = typeof board.getCard(d.id)?.closedAt === 'number'
    out.softDeleteClosed = res(board.deleteCard(d.id, human))
    /* 已在回收站再删一次 → invalid。 */
    const e = board.createCard({ title: 'y', creator: { id: 'user', name: '用户' } }).card
    board.deleteCard(e.id, human)
    out.softDeleteTwice = res(board.deleteCard(e.id, human))
    /* AI 删卡 → forbidden。 */
    const f = board.createCard({ title: 'z', creator: { id: 'user', name: '用户' } }).card
    out.aiDelete = res(board.deleteCard(f.id, { kind: 'ai', id: 'p1' }))
    /* 删不存在的卡 → not-found。 */
    out.deleteMissing = res(board.deleteCard('nope', human))
    /* 回收站里的卡在 listCards 里消失、在 listTrash 里出现。 */
    out.listSeqs = board.listCards().map((x) => x.seq)
    out.trashSeqs = board.archive.listTrash().map((x) => x.seq)
    /* 恢复回来：seq / column 不变。 */
    out.restoreDiscarded = res(board.archive.restoreDiscarded(e.id))
    out.restoredShape = {
      seqs: board.listCards().map((x) => x.seq),
      column: board.getCard(e.id)?.column,
      discardedAt: board.getCard(e.id)?.discardedAt ?? null
    }
    /* 不在回收站的卡恢复 → invalid；已结项的卡恢复 → invalid。 */
    out.restoreNotInTrash = res(board.archive.restoreDiscarded(f.id))
    out.restoreClosed = res(board.archive.restoreDiscarded(d.id))
    /*
     * 回收站里的卡**不得被任何其它写入口打开**（`writableCard` 的默认拦截）。
     * 每条都是「在回收站里 → invalid」，不能有一条放行：
     * 放行就等于用户可以丢进回收站后继续改它，「不在看板上」这个状态形同虚设。
     */
    const tr = board.createCard({ title: '回收站里改不动', creator: { id: 'user', name: '用户' } }).card
    /* 先推到 building 再丢进回收站：这样 `closeoutCard` 的「只能在实现中结项」前置条件成立，
       才能测出它是否被回收站那道守卫拦住（列没到 building 时它本来就会因别的理由拒绝）。 */
    board.setColumn(tr.id, 'planned', true, human)
    board.setColumn(tr.id, 'building', true, human)
    board.deleteCard(tr.id, human)
    out.trashWrite = {
      setColumn: res(board.setColumn(tr.id, 'clarified', true, human)),
      setColumnWithNote: res(board.setColumnWithNote(tr.id, 'clarified', { authorId: 'user', authorName: '用户', body: 'x' })),
      confirmDraft: res(board.confirmDraft(tr.id, human)),
      addComment: res(board.addComment(tr.id, { authorId: 'user', authorName: '用户', body: 'x' }, human)),
      setCommentResolved: res(board.setCommentResolved(tr.id, 'nope', true, human)),
      removeComment: res(board.removeComment(tr.id, 'nope', human)),
      addDecision: res(board.addDecision(tr.id, { conclusion: 'c', reason: 'r', scope: 's' }, human)),
      setDecisionStatus: res(board.setDecisionStatus(tr.id, 'nope', { status: 'confirmed' }, human)),
      removeDecision: res(board.removeDecision(tr.id, 'nope', human)),
      saveDetail: res(board.saveDetail(tr.id, { description: 'x' })),
      updateCard: res(board.updateCard({ id: tr.id, title: 'x' })),
      claim: res(board.claimCardByHuman(tr.id, 's_q', undefined, human)),
      unclaim: res(board.unclaimCard(tr.id, 's_q', human)),
      addCommit: res(board.addCommit(tr.id, { sha: 'abc' })),
      addCommitComment: res(board.addCommitComment(tr.id, 'abc', 'x', '用户')),
      /* `closeoutCard` 曾在这里被记为已知例外（它只用 `isClosed` 判守卫、**不走 `writableCard`**，
         回收站里的卡能被它结项，`closedAt` 与 `discardedAt` 同时存在）。守卫已补，
         现在它与其余入口受同一条判据约束，不再有例外。 */
      closeout: res(board.closeoutCard(tr.id, { stable1: 's' })),
      restoreColumn: res(board.restoreColumn(tr.id, { column: 'clarify' }, 'cancel'))
    }
    /* 每一条都必须被**回收站那一道**拦住（`invalid` + 提示含「回收站」），
       不能靠别的理由（not-found / forbidden）凑出「全 false」。 */
    out.trashWriteBoth = Object.fromEntries(
      Object.entries(out.trashWrite).map(([k, r]) => [k, { ok: r.ok, reason: r.reason, isTrashReject: /回收站/.test(r.message ?? '') }])
    )
    out.trashWriteAllBlockedByTrash = Object.entries(out.trashWrite).every(
      ([, r]) => r.ok === false && r.reason === 'invalid' && /回收站/.test(r.message ?? '')
    )
    out.trashWriteOpen = Object.entries(out.trashWrite)
      .filter(([, r]) => r.ok === true)
      .map(([k]) => k)
    /* 已结项的卡同样拦（结项优先于回收站）。 */
    out.closedWriteSetColumn = res(board.setColumn(d.id, 'clarified', true, human))
    out.closedWriteAddComment = res(board.addComment(d.id, { authorId: 'user', authorName: '用户', body: 'x' }, human))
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

  /**
   * 回收站 30 天保留期（`BOARD_TRASH_TTL_MS`）。
   *
   * 判两件事：**过期的不再从 `listTrash` 出来**，且**数据仍在 `board.json` 里**
   * （只在读取时过滤，不做物理删除——不可恢复的删除不交给「到期自动扫一遍」）。
   *
   * 做法：直接从磁盘预置一张 `discardedAt` 在 40 天前的卡，绕过时钟不可控的问题。
   */
  trashTtl(board) {
    const DAY = 24 * 60 * 60 * 1000
    const now = Date.now()
    const mk = (seq, discardedDaysAgo) => ({
      id: `card-${seq}`,
      seq,
      title: `卡 ${seq}`,
      kind: 'req',
      column: 'clarify',
      createdAt: now,
      updatedAt: now,
      enteredColumnAt: now,
      dragged: false,
      projectId: 'default',
      comments: [],
      decisions: [],
      commits: [],
      claims: [],
      discardedAt: now - discardedDaysAgo * DAY
    })
    writeBoardJson(process.env.DEVA_HOME, {
      version: 1,
      lastSeq: 3,
      /* 29 天：仍在保留期内；40 天：已过期。 */
      cards: [mk(1, 29), mk(2, 40), { ...mk(3, 0), column: 'clarify' }]
    })
    const out = {}
    out.listCardsSeqs = board.listCards().map((c) => c.seq)
    out.trashSeqs = board.archive.listTrash().map((c) => c.seq)
    /* 过期的卡仍在内存与磁盘里（getCard 取得到，board.json 里还在）。 */
    out.expiredStillStored = board.getCard('card-2') !== null
    const onDisk = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    out.onDiskSeqs = onDisk.cards.map((c) => c.seq)
    /* 它也进不了「已结项」列表（结项与软删互斥）。 */
    out.closedSeqs = board.archive.listClosed().map((c) => c.seq)
    return out
  },

  /** listCards 的全量语义（无过滤参数）+ listCardsByKind。 */
  listing() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const humanDemo = { kind: 'human', id: 'user' }
    const p1 = board.createProject({ name: '项目一' }).card
    const p2 = board.createProject({ name: '项目二' }).card
    /* 建 8 张卡，分散到两个项目、两种 kind、三列。 */
    for (let i = 0; i < 8; i++) {
      board.createCard({
        title: `卡 ${i}`,
        kind: i % 2 === 0 ? 'req' : 'bug',
        column: ['clarify', 'clarified', 'planned'][i % 3],
        projectId: i < 4 ? p1.id : p2.id,
        creator: { id: 'user', name: '用户' }
      })
    }
    /* listCards 无参 = 全量、按 seq 升序（不能因为项目 / kind / 列而少几张）。 */
    out.total = board.listCards().length
    out.seqOrder = board.listCards().map((c) => c.seq)
    out.bothProjectPresent = [p1.id, p2.id].every((id) => board.listCards().some((c) => c.projectId === id))
    out.bothKindsPresent = ['req', 'bug'].every((k) => board.listCards().some((c) => c.kind === k))
    /* 项目归属没被 listCards 改写。 */
    out.projectStays = board.listCards().map((c) => (c.projectId === p1.id ? 1 : c.projectId === p2.id ? 2 : 0))
    /* listCardsByKind 仍按 kind 过滤、seq 升序。 */
    out.byKindReq = board.listCardsByKind('req').map((c) => c.seq)
    out.byKindBug = board.listCardsByKind('bug').map((c) => c.seq)
    /* 已结项 / 回收站的卡不出现在全量列表里。 */
    const closed = board.createCard({ title: '结项', creator: { id: 'user', name: '用户' } }).card
    board.setColumn(closed.id, 'planned', true, humanDemo)
    board.setColumn(closed.id, 'building', true, humanDemo)
    board.closeoutCard(closed.id, {})
    const trashed = board.createCard({ title: '回收站', creator: { id: 'user', name: '用户' } }).card
    board.deleteCard(trashed.id, { kind: 'human', id: 'user' })
    out.totalAfterCloseAndTrash = board.listCards().length
    out.closedHidden = !board.listCards().some((c) => c.id === closed.id)
    out.trashedHidden = !board.listCards().some((c) => c.id === trashed.id)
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

    /* 语义级失效：后端只负责把状态写对（退回哪一列由渲染层 board-shared.ts 算）。 */
    const sem = board.addDecision(card.id, { conclusion: '语义', reason: 'r', scope: 'BoardPane.tsx', status: 'confirmed', stage: 'semantic' }, human)
    out.setSemanticSuperseded = res(
      board.setDecisionStatus(card.id, sem.card.decisions.find((x) => x.conclusion === '语义').id, { status: 'superseded', supersedes: 'x' }, human)
    )
    /* 范围级失效。 */
    const card2 = board.createCard({ title: '范围卡', creator: { id: 'user', name: '用户' } }).card
    const scopeD = board.addDecision(card2.id, { conclusion: '范围', reason: 'r', scope: 'tools.ts', status: 'confirmed', stage: 'scope' }, human)
    out.setScopeSuperseded = res(
      board.setDecisionStatus(card2.id, scopeD.card.decisions[0].id, { status: 'superseded', supersedes: 'y' }, human)
    )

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
    board.setColumn(card.id, 'planned', true, human)
    board.setColumn(card.id, 'building', true, human)
    board.closeoutCard(card.id, {})
    out.decisionOnClosed = res(board.addDecision(card.id, { conclusion: 'c', reason: 'r', scope: 's' }, human))
    return out
  },

  /** 提交三个入口（幂等 / not-found / 二级回复 / 空 body）。 */
  commits() {
    const board = build(process.env.PROBE_SRC).board
    const out = {}
    const human = { kind: 'human', id: 'user' }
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
    board.setColumn(card.id, 'planned', true, human)
    board.setColumn(card.id, 'building', true, human)
    board.closeoutCard(card.id, {})
    out.addOnClosed = res(board.addCommit(card.id, { sha: 'aaa111' }))
    return out
  },

  /**
   * 验收留痕（`board_verify` / `runVerification`）：**本轮新增的写入口**，基线树里没有。
   *
   * 为什么单独一个场景、且**容忍函数缺失**：这个探针的主用途是「拆前后行为不变」，
   * 而验收写入是拆分之后才补的能力——基线树上 `runVerification` 不存在。
   * 硬调会让基线侧整个场景崩成 `_error`，对比器虽然判红，但报的是「场景抛异常」
   * 而不是「新能力在这棵树里没有」，看不出到底是哪一边缺。所以先探一下有没有，
   * 没有就如实记 `absent: true`——**这不是豁免**：`verificationNotEmpty` 那条断言
   * 只在新树里跑，新树缺任何一项都当场红。
   *
   * 覆盖四件事，缺一项这条写入口就算没验到位：
   *  ① 追加一条 → `verifications.length` 从 0 变 1；
   *  ② **同名重跑** → 条数不变、最新结果被覆盖、上一次进 `history`（协议定的「用例维度」）；
   *  ③ 落盘：进程重载后仍在（走的是 `persist()`，不是只改内存）；
   *  ④ 广播发了一次（`onBoardChanged` 的监听方被叫到）。
   */
  verifications(board) {
    const out = {}
    const has = typeof board.runVerification === 'function'
    out.absent = !has
    if (!has) return out
    const card = board.createCard({ title: '验收卡', creator: { id: 'user', name: '用户' } }).card
    out.before = (board.getCard(card.id).verifications ?? []).length

    /* ④ 广播：`persist()` 末尾调 `emitChanged()`。**只量这一次写**前后的差，
       不是累计总数——累计数会把 createCard / setColumn 的次数混进来，涨了就说不清是谁发的。 */
    let ticks = 0
    const off = board.onBoardChanged(() => ticks++)
    const before = ticks

    out.first = res(board.runVerification(card.id, {
      title: '重复提交同一 sha 只留一条', category: 'positive', result: 'fail', command: 'node x.cjs', evidence: '两条重复'
    }))
    out.broadcastForFirstWrite = ticks - before
    /*
     * 落盘检查必须**紧接这一次写**，不能放到场景末尾：后面还会做 closeoutCard / deleteCard
     * 等**也会 persist()** 的写，它们会把内存里的验收条目顺带写进磁盘——
     * 于是「本次写没落盘」这个缺陷被别的写救回来，末尾读磁盘照样有值。
     * （这条是反向验证抓出来的：把 `persist()` 短路掉，末尾读盘仍然通过。）
     */
    const diskAfterFirst = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    out.onDiskAfterFirst = (diskAfterFirst.cards.find((c) => c.id === card.id)?.verifications ?? []).map((v) => ({
      title: v.title, result: v.result, history: (v.history ?? []).length
    }))
    out.afterFirst = (board.getCard(card.id).verifications ?? []).length
    out.firstShape = (board.getCard(card.id).verifications ?? []).map((v) => ({
      title: v.title, category: v.category, result: v.result, history: (v.history ?? []).length
    }))

    /* ② 同名重跑：条数不变，最新的接替顶层，旧的进 history。 */
    out.rerun = res(board.runVerification(card.id, {
      title: '重复提交同一 sha 只留一条', category: 'positive', result: 'pass', command: 'node x.cjs', evidence: '已修好'
    }))
    out.afterRerun = (board.getCard(card.id).verifications ?? []).map((v) => ({
      title: v.title, result: v.result, history: (v.history ?? []).map((h) => h.result)
    }))

    /* 另一个用例：新条目，history 为空。 */
    out.second = res(board.runVerification(card.id, { title: '空标题被拒', category: 'negative', result: 'pass' }))
    out.titles = (board.getCard(card.id).verifications ?? []).map((v) => v.title)

    /* 参数校验：空标题 / 坏枚举都要被拒（不回落）。 */
    out.emptyTitle = res(board.runVerification(card.id, { title: '  ', category: 'positive', result: 'pass' }))
    out.badResult = res(board.runVerification(card.id, { title: 'x', category: 'positive', result: 'ok' }))
    out.badCategory = res(board.runVerification(card.id, { title: 'x', category: 'nope', result: 'pass' }))

    /* 已结项 / 回收站里的卡不能写（走的是 `writableCard` 同一道闸）。 */
    const closed = board.createCard({ title: '已结项', creator: { id: 'user', name: '用户' } }).card
    const human = { kind: 'human', id: 'user' }
    board.setColumn(closed.id, 'planned', true, human)
    board.setColumn(closed.id, 'building', true, human)
    board.closeoutCard(closed.id, { stable1: 's' })
    out.onClosed = res(board.runVerification(closed.id, { title: 'x', category: 'positive', result: 'pass' }))
    const trashed = board.createCard({ title: '回收站', creator: { id: 'user', name: '用户' } }).card
    board.deleteCard(trashed.id, human)
    out.onTrashed = res(board.runVerification(trashed.id, { title: 'x', category: 'positive', result: 'pass' }))

    /* ③ 终态落盘：所有写完之后磁盘上的内容（`onDiskAfterFirst` 才是「那一次写落了没」的判据）。 */
    const onDisk = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    const diskCard = onDisk.cards.find((c) => c.id === card.id)
    out.onDisk = (diskCard?.verifications ?? []).map((v) => ({ title: v.title, result: v.result, history: (v.history ?? []).length }))
    off()
    return out
  },

  /**
   * 子卡状态（`board_child_state` / `setChildState` + `setChildShelved`）：本轮新增的写入口。
   *
   * 基线树没有这两个函数（记 `absent: true`），理由同 `verifications` 场景。
   *
   * **数据必须在 `build()` 之前落到盘上**：`ensureLoaded` 是模块级一次性，场景里若先
   * `createCard` 再写盘，后面的读只会读内存（历史上踩过 `cache` 两个世界那次同一个坑）。
   * 所以这里一开始就写 `board.json`（含父卡与一张带 `parentId` 的子卡，id 写死），
   * 再让 store 读它——这也是「子卡怎么来的」在真机上的唯一形状：`createCard` 目前
   * **不收 `parentId`**，建子卡的能力还没补，只有手改文件 / 将来补的建卡入口能造出来。
   *
   * 重点覆盖**搁置与状态的联合判断**（协议要求「集中在一处闸门」）：
   *  - 搁置**不改** `childState`（解冻回到原状态，界面显示「已搁置（原：已完成）」）；
   *  - 已搁置时改状态 → 拒绝；
   *  - 父卡（无 `parentId`）→ 两个入口都拒。
   */
  childState(board) {
    const out = {}
    const has = typeof board.setChildState === 'function' && typeof board.setChildShelved === 'function'
    out.absent = !has
    if (!has) return out

    const now = Date.now()
    const actor = { id: 'user', name: '用户' }
    const mk = (id, seq, extra) => ({
      id, seq, title: id, kind: 'req', column: 'clarify',
      createdAt: now, updatedAt: now, enteredColumnAt: now,
      dragged: false, draft: false, projectId: 'default',
      comments: [], decisions: [], commits: [], claims: [],
      creator: actor,
      ...extra
    })
    writeBoardJson(process.env.DEVA_HOME, {
      version: 1,
      lastSeq: 4,
      cards: [
        mk('card-parent', 1, {}),
        mk('card-child', 2, { parentId: 'card-parent', childState: 'pending' }),
        mk('card-closed-parent', 3, {}),
        mk('card-closed', 4, { parentId: 'card-closed-parent', childState: 'pending', closedAt: now, closeout: { stable1: 's' } })
      ]
    })

    const get = (id) => board.getCard(id)
    out.start = { childState: get('card-child').childState, shelved: typeof get('card-child').shelvedAt === 'number' }
    /* 子卡能被读到（`normalizeCard` 的白名单没丢 `parentId` / `childState`）。 */
    out.childReadable = Boolean(get('card-child').parentId)

    out.toDoing = res(board.setChildState('card-child', 'doing'))
    out.afterDoing = get('card-child').childState
    /* 落盘：磁盘上确实是新状态（走的是 `persist()`，不是只改内存）。 */
    const diskAfterDoing = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    out.onDiskState = diskAfterDoing.cards.find((c) => c.id === 'card-child')?.childState

    /* 搁置：**不动 childState**。 */
    out.shelve = res(board.setChildShelved('card-child', true))
    out.afterShelve = { childState: get('card-child').childState, shelved: typeof get('card-child').shelvedAt === 'number' }
    /* 已搁置改状态 → 拒（联合判断在这一处闸门）。 */
    out.stateWhileShelved = res(board.setChildState('card-child', 'done'))
    out.stateUnchanged = get('card-child').childState
    /* 重复搁置：幂等成功，且不刷新时间戳（否则「搁置了多久」失去意义）。 */
    const shelvedAt1 = get('card-child').shelvedAt
    out.shelveAgain = res(board.setChildShelved('card-child', true))
    out.shelvedAtStable = get('card-child').shelvedAt === shelvedAt1
    /* 解冻：状态仍停在 doing（没被重置成 pending）。 */
    out.unshelve = res(board.setChildShelved('card-child', false))
    out.afterUnshelve = { childState: get('card-child').childState, shelved: typeof get('card-child').shelvedAt === 'number' }
    /* 解冻后能改状态。 */
    out.toDone = res(board.setChildState('card-child', 'done'))

    /* 父卡（无 parentId）→ 两个入口都拒，不能凭空给它一个子卡状态。 */
    out.parentSetState = res(board.setChildState('card-parent', 'doing'))
    out.parentShelve = res(board.setChildShelved('card-parent', true))
    out.parentUntouched = { childState: get('card-parent').childState ?? null, shelved: typeof get('card-parent').shelvedAt === 'number' }
    /* 坏枚举 / 不存在。 */
    out.badState = res(board.setChildState('card-child', 'nope'))
    out.missing = res(board.setChildState('nope', 'doing'))
    /* 已结项的子卡同样拦（结项优先）。 */
    out.onClosed = res(board.setChildState('card-closed', 'doing'))
    return out
  },

  /**
   * 建子卡（`createCard` 收 `parentId`）：本轮新增的能力，基线树里没有。
   *
   * 为什么和 `childState` 分开一个场景：那个测的是「已有子卡能不能改状态」，
   * 这个测的是「子卡能不能被建出来」。分开之后，任一环断了都指得出是哪一环。
   *
   * 覆盖：
   *  ① 建成功 + 继承（项目/列）+ `childState` 初始 `pending` + `childOrder` 落在末尾；
   *  ② 父卡不存在 → `invalid`（不造孤儿子卡）；
   *  ③ 给子卡再建子卡 → `invalid`（**只准一层**，这条是本轮重点）；
   *  ④ 父卡已结项 / 在回收站里 → 拒绝；
   *  ⑤ 落盘重载后仍在（走 `persist()`）；
   *  ⑥ **建出来的子卡能被 `board_child_state` 改**（新能力真正可用的判据）。
   */
  createChild(board) {
    const out = {}
    const has = typeof board.createCard === 'function'
    out.absent = !has
    if (!has) return out
    const human = { kind: 'human', id: 'user' }
    const actor = { id: 'user', name: '用户' }

    /*
     * 父卡必须落在一个**真实存在**的项目里：`createCard` 对不存在的 `projectId` 是 `invalid`
     * （`board-card.ts` 那条「不造孤儿卡」的守卫），空库上写死 `'default'` 会被拒。
     * 先建一个项目，再让子卡继承它——这样「继承」这件事才是可观测的（不继承就会掉回别的值）。
     */
    const proj = board.createProject({ name: '子卡项目' }).card
    const parent = board.createCard({ title: '父卡', kind: 'req', projectId: proj.id, creator: actor }).card
    out.parentShape = { column: parent.column, projectId: parent.projectId === proj.id, parentId: parent.parentId ?? null }

    /* ① 建第一个子卡。 */
    out.child1 = res(board.createCard({ title: '子项甲', kind: 'req', parentId: parent.id, creator: actor, draft: false }))
    const child1 = [...board.cache.values()].find((c) => c.parentId === parent.id && c.title === '子项甲')
    out.child1Shape = child1
      ? {
          /* 继承：项目与列跟父卡一致（入参里没给，也不该被入参带偏）。 */
          projectId: child1.projectId,
          column: child1.column,
          parentId: child1.parentId === parent.id,
          childState: child1.childState,
          childOrder: child1.childOrder
        }
      : null

    /* ② 第二个子卡：`childOrder` 追加在末尾（第一个之后）。 */
    out.child2 = res(board.createCard({ title: '子项乙', kind: 'req', parentId: parent.id, creator: actor, draft: false }))
    const child2 = [...board.cache.values()].find((c) => c.parentId === parent.id && c.title === '子项乙')
    out.child2Order = child2?.childOrder
    out.orderSequential = typeof child2?.childOrder === 'number' && typeof child1?.childOrder === 'number'
      ? child2.childOrder > child1.childOrder
      : null

    /* ③ 给子卡再建子卡 → 只准一层。 */
    out.grandchild = res(board.createCard({ title: '孙项', kind: 'req', parentId: child1?.id ?? 'nope', creator: actor }))

    /* ② 父卡不存在。 */
    out.missingParent = res(board.createCard({ title: '孤儿', kind: 'req', parentId: 'no-such-card', creator: actor }))

    /* ④ 父卡在回收站里 / 已结项。 */
    const trashedParent = board.createCard({ title: '要丢的父卡', kind: 'req', creator: actor, draft: false }).card
    board.deleteCard(trashedParent.id, human)
    out.trashedParent = res(board.createCard({ title: '挂回收站父卡下', kind: 'req', parentId: trashedParent.id, creator: actor }))
    const closedParent = board.createCard({ title: '要结项的父卡', kind: 'req', creator: actor, draft: false }).card
    board.setColumn(closedParent.id, 'planned', true, human)
    board.setColumn(closedParent.id, 'building', true, human)
    board.closeoutCard(closedParent.id, { stable1: 's' })
    out.closedParent = res(board.createCard({ title: '挂已结项父卡下', kind: 'req', parentId: closedParent.id, creator: actor }))

    /* ⑤ 落盘：磁盘上确实有三张子卡关系（父 + 两个子）。 */
    const onDisk = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    out.onDiskChildren = onDisk.cards
      .filter((c) => c.parentId === parent.id)
      .map((c) => ({ title: c.title, childState: c.childState, childOrder: c.childOrder }))

    /* ⑥ 建出来的子卡要能被 `board_child_state` 改（新能力真正可用）。 */
    const canState = typeof board.setChildState === 'function'
    out.canChangeState = canState
    if (canState && child1) {
      out.changeState = res(board.setChildState(child1.id, 'doing'))
      out.stateAfter = board.getCard(child1.id)?.childState
    }
    return out
  },

  /**
   * 里程碑回刷（`board_milestone` / `addMilestone`）：本轮新增的能力，基线树里没有。
   *
   * 覆盖：
   *  ① 首写成功、追加一条、落盘、广播一次；
   *  ② **同 stage 重复写 → 两条都留**（这是「事件」不是「状态」，去重会让时间线撒谎）；
   *  ③ 六值枚举与空 title 被拒；`link.kind: 'cr'` 被拒（本版没有 CR 实体）；
   *  ④ 结项自己落一条 `close`（且卡已结项后不能再回刷）；
   *  ⑤ **结项候选不再吃里程碑**（这条是两件事联动的判据，见 `closeoutCandidates`）。
   */
  milestones(board) {
    const out = {}
    const has = typeof board.addMilestone === 'function'
    out.absent = !has
    if (!has) return out
    const human = { kind: 'human', id: 'user' }
    const actor = { id: 'user', name: '用户' }

    const proj = board.createProject({ name: '里程碑项目' }).card
    const card = board.createCard({ title: '里程碑卡', kind: 'req', projectId: proj.id, creator: actor, draft: false }).card

    let ticks = 0
    const off = board.onBoardChanged(() => ticks++)
    const before = ticks

    /* ① 首写。 */
    out.first = res(board.addMilestone(card.id, { stage: 'clarify', title: '澄清完成：三处边界口径已对齐' }))
    out.broadcastForFirstWrite = ticks - before
    out.afterFirst = (board.getCard(card.id).milestones ?? []).map((m) => ({ stage: m.stage, title: m.title }))
    /* 落盘必须**紧接这次写**，不能放场景末尾（后面的写会把内存顺带写进磁盘）。 */
    const disk1 = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
    out.onDiskAfterFirst = (disk1.cards.find((c) => c.id === card.id)?.milestones ?? []).map((m) => m.stage)

    /* ② 同 stage 重复写：**两条都留**，不是合并成一条。 */
    out.sameStageAgain = res(board.addMilestone(card.id, {
      stage: 'verify', title: '验收通过', link: { kind: 'commit', ref: 'deadbeef' }
    }))
    out.sameStageSecond = res(board.addMilestone(card.id, {
      stage: 'verify', title: '验收被退回后又通过', link: { kind: 'commit', ref: 'deadbeef' }
    }))
    out.verifyCount = (board.getCard(card.id).milestones ?? []).filter((m) => m.stage === 'verify').length
    out.verifyTitles = (board.getCard(card.id).milestones ?? []).filter((m) => m.stage === 'verify').map((m) => m.title)

    /* ③ 枚举 / 空 title / cr。 */
    out.badStage = res(board.addMilestone(card.id, { stage: 'done', title: 'x' }))
    out.emptyTitle = res(board.addMilestone(card.id, { stage: 'build', title: '   ' }))
    out.crLink = res(board.addMilestone(card.id, {
      stage: 'cr', title: 'CR 反馈已处理', link: { kind: 'cr', ref: 'CR-123' }
    }))
    /* cr 被拒后卡上不该多出那一条。 */
    out.afterCrReject = (board.getCard(card.id).milestones ?? []).length

    /* ④ 结项自己落 close；结项后不能再回刷。 */
    const closed = board.createCard({ title: '要结项', kind: 'req', projectId: proj.id, creator: actor, draft: false }).card
    board.setColumn(closed.id, 'planned', true, human)
    board.setColumn(closed.id, 'building', true, human)
    board.closeoutCard(closed.id, { stable1: 's', stable2: 's', improve1: 'i', improve2: 'i' })
    out.closeMilestone = (board.getCard(closed.id).milestones ?? []).map((m) => ({ stage: m.stage }))
    out.afterClose = res(board.addMilestone(closed.id, { stage: 'verify', title: '结项后还想写' }))

    /* 回收站里的卡也不能回刷。 */
    const trashed = board.createCard({ title: '要丢的', kind: 'req', projectId: proj.id, creator: actor, draft: false }).card
    board.deleteCard(trashed.id, human)
    out.onTrashed = res(board.addMilestone(trashed.id, { stage: 'build', title: 'x' }))

    /* ⑤ 联动：结项候选不再从里程碑抽（这条断言在 `closeoutCandidates` 里做，这里只提供数据）。 */
    out.cardWithMilestones = {
      id: 'probe-closeout-mix',
      milestones: [
        { id: 'm1', at: 1, stage: 'clarify', title: '澄清完成' },
        { id: 'm2', at: 2, stage: 'close', title: '结项' },
        { id: 'm3', at: 3, stage: 'build', title: '代码完成' }
      ]
    }
    off()
    return out
  },

  /**
   * 结项候选抽取（`buildCloseoutCandidates`，渲染层纯函数）：**里程碑零贡献**。
   *
   * 这是两件事的**联动判据**：里程碑回刷一开，AI 写的「澄清完成 / 结项」事件就会出现在
   * 卡的 `milestones` 里；若候选抽取还吃它，AI 就会给自己喂素材（「结项」→「稳定知识」）。
   *
   * 断的是「候选里没有一条来自里程碑」，不是「某个 stage 被排除」——后者会把判据绑在
   * 当下的排除列表上，将来加一个新 stage 又漏。
   */
  closeoutCandidates(board) {
    const out = {}
    const shared = build(process.env.PROBE_SRC).shared
    const has = typeof shared.buildCloseoutCandidates === 'function'
    out.absent = !has
    if (!has) return out

    const now = 1700000000000
    const card = {
      id: 'probe-closeout',
      seq: 1,
      title: '候选抽取',
      kind: 'req',
      column: 'building',
      draft: false,
      createdAt: now,
      updatedAt: now,
      enteredColumnAt: now,
      creator: { id: 'user', name: '用户' },
      /* 三个里程碑：两个曾经会被抽成「稳定知识」，一个只在时间线上。 */
      milestones: [
        { id: 'm1', at: now, stage: 'clarify', title: '澄清完成' },
        { id: 'm2', at: now + 1, stage: 'close', title: '结项' },
        { id: 'm3', at: now + 2, stage: 'build', title: '代码完成' }
      ],
      decisions: [
        { id: 'd1', conclusion: '用软删不物理删', reason: '回收站有 30 天保留期', scope: 'board-archive.ts', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: now }
      ],
      commits: [
        { sha: 'abcdef1234567890', message: 'feat: 加软删', at: now }
      ],
      verifications: [
        { id: 'v1', title: '删后 30 天内还能恢复', category: 'positive', result: 'pass', createdAt: now },
        { id: 'v2', title: '删两次报错', category: 'negative', result: 'fail', createdAt: now }
      ]
    }
    const got = shared.buildCloseoutCandidates(card)
    out.texts = {
      stable1: got.stable1.map((c) => c.text),
      stable2: got.stable2.map((c) => c.text),
      improve1: got.improve1.map((c) => c.text),
      improve2: got.improve2.map((c) => c.text)
    }
    /* 关键：任何里程碑的 title 都不该出现在候选里。 */
    const all = [...got.stable1, ...got.stable2, ...got.improve1, ...got.improve2].map((c) => c.text)
    out.milestoneLeaked = card.milestones.filter((m) => all.includes(m.title)).map((m) => m.title)
    /* 空卡：四组都空，不崩。 */
    out.emptyCard = shared.buildCloseoutCandidates({ ...card, milestones: [], decisions: [], commits: [], verifications: [] })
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
    const human = { kind: 'human', id: 'user' }
    const card = board.createCard({ title: '退回卡', creator: { id: 'user', name: '用户' } }).card
    board.setColumn(card.id, 'clarified', true, human)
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

/**
 * **拆分后才补的能力**（基线树上不存在）。这些场景只在「新树自身」这一侧有意义：
 * 拿它们跟基线比必然全 `undefined` vs 有值——那是新增，不是行为变了。
 *
 * 但**不能因此跳过它们**：它们是「新能力有没有做对」的唯一判据，必须各自单独跑并断言。
 * 所以对比器把它们拎出来单列一行「新增能力（不与基线比）」，同时由 `NEW_ABILITY_ASSERTIONS`
 * 在**新树这一次输出**上做硬断言——缺一项就红，不给「反正基线也没有」这种豁免。
 */
const NEW_ABILITY_CASES = ['verifications', 'childState', 'createChild', 'milestones', 'closeoutCandidates']

const CASES = [
  'lifecycle',
  'commentKind',
  'softDelete',
  'trashTtl',
  'loadFailed',
  'badStruct',
  'listing',
  'projects',
  'decisions',
  'commits',
  'detail',
  'claims',
  'setColumnWithNote',
  'verifications',
  'childState',
  'createChild',
  'milestones',
  'closeoutCandidates',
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
    if (NEW_ABILITY_CASES.includes(c)) {
      /*
       * 新增能力：不与基线比，改为**在新树输出上硬断言**。
       * `absent: true` 说明新树里根本没这个入口 → 红；少任何一个断言键 → 红。
       */
      const got = b[c]
      const miss = got && !got.absent ? checkNewAbility(c, got) : ['场景 absent（新树里没有这个写入口）']
      if (miss.length) {
        fail++
        console.log(`  FAIL ${c}（新增能力）`)
        for (const m of miss) diffs.push(`    ${c}: ${m}`)
      } else {
        pass++
        console.log(`  PASS ${c}（新增能力，不与基线比）`)
      }
      continue
    }
    /*
     * **两边都崩也算 PASS 的坑**：场景抛异常时结果对象里是 `{_error, _raw}`，两侧 `_raw`
     * 只要一致（同一个缺陷复现在两棵树），字符串比较就通过——那证明不了任何行为。
     * 所以先把「任一侧出错」单独判红，再比内容。
     */
    if (a[c]?._error || b[c]?._error) {
      fail++
      console.log(`  FAIL ${c}（场景抛异常，结果不可比）`)
      for (const [side, obj] of [['before', a[c]], ['after', b[c]]]) {
        if (obj?._error) {
          const one = String(obj._raw).split(String.fromCharCode(10)).join(' ').slice(0, 300)
          diffs.push(`    ${c}.${side}: ${one}`)
        }
      }
      continue
    }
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
  console.log(`
=== ${pass} PASS / ${fail} FAIL ===`)
  process.exit(fail === 0 ? 0 : 1)
}

/**
 * 新增能力的硬断言：**只在新树这一侧成立**，与基线无关。
 *
 * 每一条都是「这东西坏了会静默错」的地方，不是凑数：
 *  - 条数 / 结果 / 历史 → 验收模型（用例维度）走对没有；
 *  - 落盘 → 是不是只在内存里改了；
 *  - 广播次数 → `persist()` 之后 `emitChanged()` 发没发（界面靠它刷新）；
 *  - 拒绝原因 → 闸门还在不在（已结项 / 回收站 / 非子卡 / 搁置中）。
 */
function checkNewAbility(c, got) {
  const miss = []
  /*
   * **断言器自己不能崩**。输入是「被测代码的行为」——它可能是 `_error`、可能缺字段，
   * 那正是要被判红的情形，不是断言器的 bug。之前这里直接 `got.child1.ok`，遇到
   * `{_error}` 就抛出去，整个 compare 中断、退出码非 0，但**失败原因显示成断言器崩了**，
   * 看起来像判据本身坏了。所以先把 `got` 兜成对象。
   */
  got = got && typeof got === 'object' ? got : {}
  const eq = (expr, want, what) => {
    if (JSON.stringify(expr) !== JSON.stringify(want)) miss.push(`${what}：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(expr)}`)
  }
  if (c === 'verifications') {
    eq(got.before, 0, '起始条数')
    eq(got.afterFirst, 1, '追加一条后的条数')
    eq(got.firstShape, [{ title: '重复提交同一 sha 只留一条', category: 'positive', result: 'fail', history: 0 }], '首条形状')
    /* 重跑：条数不变、结果被覆盖、上一次进历史（协议定的「用例维度」）。 */
    eq(got.afterRerun, [{ title: '重复提交同一 sha 只留一条', result: 'pass', history: ['fail'] }], '同名重跑')
    eq(got.titles, ['重复提交同一 sha 只留一条', '空标题被拒'], '两条用例的标题')
    eq(got.emptyTitle.reason, 'invalid', '空标题被拒')
    eq(got.badResult.reason, 'invalid', '坏 result 被拒')
    eq(got.badCategory.reason, 'invalid', '坏 category 被拒')
    eq(got.onClosed.ok, false, '已结项的卡不能写验收')
    eq(got.onTrashed.ok, false, '回收站里的卡不能写验收')
    /* 落盘：**紧接第一次写之后**磁盘上就有它（这条才测得出 persist() 有没有被绕过）。 */
    eq(got.onDiskAfterFirst, [{ title: '重复提交同一 sha 只留一条', result: 'fail', history: 0 }], '第一次写后已落盘')
    /* 终态：磁盘上两条都在，重跑那条带 1 条历史。 */
    eq(got.onDisk, [{ title: '重复提交同一 sha 只留一条', result: 'pass', history: 1 }, { title: '空标题被拒', result: 'pass', history: 0 }], '终态落盘内容')
    /* 广播**恰好一次**：0 说明 emitChanged 没发（界面不刷新），>1 说明一次写发了多次。 */
    eq(got.broadcastForFirstWrite, 1, '一次写入的广播次数')
  } else if (c === 'createChild') {
    /* 父卡默认落在 clarify；子卡必须继承它，而不是自己被入参带偏。 */
    eq(got.parentShape, { column: 'clarify', projectId: true, parentId: null }, '父卡形状')
    eq(got.child1?.ok, true, '建第一个子卡')
    eq(got.child1Shape?.parentId, true, '子卡的 parentId 指向父卡')
    /*
     * 子卡继承的是**父卡的项目**。`projectId` 是 uuid、被 scrub 压成 `UUID`，所以判据只能是
     * 「它是 uuid 形态」而不是具体值；再加一条「不是 default」——空库上没有任何卡带 `projectId`，
     * 若子卡没继承，磁盘上就会是这个键缺省（与 `projectId` 不补默认值的口径一致）。
     */
    eq(got.child1Shape?.projectId, 'UUID', '继承父卡项目（是 uuid，不是 default）')
    eq(got.child1Shape?.column, 'clarify', '继承父卡列')
    eq(got.child1Shape?.childState, 'pending', '子卡初始状态 pending')
    eq(typeof got.child1Shape?.childOrder, 'number', '子卡有 childOrder')
    eq(got.child2?.ok, true, '建第二个子卡')
    eq(got.orderSequential, true, 'childOrder 追加在末尾（后者大于前者）')
    /* 只准一层：这条是反向验证要打的那个点。 */
    eq(got.grandchild?.ok, false, '子卡不许再有子卡')
    eq(got.grandchild?.reason, 'invalid', '只准一层 → invalid')
    eq(got.missingParent?.reason, 'invalid', '父卡不存在 → invalid')
    eq(got.trashedParent?.reason, 'invalid', '父卡在回收站里 → 拒绝')
    eq(got.closedParent?.reason, 'invalid', '父卡已结项 → 拒绝')
    eq(got.onDiskChildren, [{ title: '子项甲', childState: 'pending', childOrder: 1 }, { title: '子项乙', childState: 'pending', childOrder: 2 }], '落盘的两张子卡')
    eq(got.canChangeState, true, 'board_child_state 可用')
    eq(got.changeState?.ok, true, '新建的子卡能被 board_child_state 改')
    eq(got.stateAfter, 'doing', '改完状态是 doing')
  } else if (c === 'closeoutCandidates') {
    /* 四组各自吃自己的来源，顺序 = 事实 → 做法 → 照做 → 避免。 */
    eq(got.texts, {
      stable1: ['用软删不物理删'],
      stable2: ['feat: 加软删'],
      improve1: ['删后 30 天内还能恢复'],
      improve2: ['删两次报错']
    }, '四组候选')
    /*
     * **核心断言**：没有任何里程碑 title 泄进候选。
     * 期望空数组——曾经 clarify 与 close 两条都会泄进来（`澄清完成` / `结项`）。
     */
    eq(got.milestoneLeaked, [], '里程碑不参与候选抽取')
    eq(Object.values(got.emptyCard ?? {}).map((v) => (Array.isArray(v) ? v.length : -1)), [0, 0, 0, 0], '空卡四组全空')
  } else if (c === 'milestones') {
    eq(got.first?.ok, true, '首写成功')
    eq(got.broadcastForFirstWrite, 1, '一次写入的广播次数')
    eq(got.afterFirst, [{ stage: 'clarify', title: '澄清完成：三处边界口径已对齐' }], '首条形状')
    eq(got.onDiskAfterFirst, ['clarify'], '首写已落盘')
    /* 事件不是状态：同 stage 两条都留。 */
    eq(got.sameStageAgain?.ok, true, '同 stage 第一条')
    eq(got.sameStageSecond?.ok, true, '同 stage 第二条')
    eq(got.verifyCount, 2, '同 stage 重复写保留两条（不去重）')
    eq(got.verifyTitles, ['验收通过', '验收被退回后又通过'], '两条的标题都在')
    eq(got.badStage?.reason, 'invalid', '坏 stage 被拒')
    eq(got.emptyTitle?.reason, 'invalid', '空 title 被拒')
    eq(got.crLink?.reason, 'invalid', 'cr link 被拒（本版无 CR 实体）')
    /* cr 被拒后卡上没有多出那一条（拒了就要真的没写）。 */
    eq(got.afterCrReject, 3, 'cr 被拒后条数没变（clarify + 两条 verify）')
    /* 结项自己落一条 close。 */
    eq(got.closeMilestone, [{ stage: 'close' }], '结项落了一条 close 里程碑')
    eq(got.afterClose?.reason, 'invalid', '已结项的卡不能再回刷')
    eq(got.onTrashed?.reason, 'invalid', '回收站里的卡不能回刷')
  } else if (c === 'childState') {
    eq(got.start, { childState: 'pending', shelved: false }, '起始状态')
    eq(got.childReadable, true, '子卡能被读到（parentId 没被白名单丢掉）')
    eq(got.afterDoing, 'doing', '改状态')
    eq(got.onDiskState, 'doing', '状态落盘')
    /* 搁置**不动** childState（协议硬要求）。 */
    eq(got.afterShelve, { childState: 'doing', shelved: true }, '搁置后状态不变')
    eq(got.stateWhileShelved.reason, 'invalid', '已搁置时改状态被拒')
    eq(got.stateUnchanged, 'doing', '被拒后状态没被改')
    eq(got.shelvedAtStable, true, '重复搁置不刷新时间戳')
    eq(got.afterUnshelve, { childState: 'doing', shelved: false }, '解冻后回到原状态')
    eq(got.toDone.ok, true, '解冻后能改状态')
    eq(got.parentSetState.reason, 'invalid', '父卡不能设子卡状态')
    eq(got.parentShelve.reason, 'invalid', '父卡不能搁置')
    eq(got.parentUntouched, { childState: null, shelved: false }, '父卡被拒后没多出字段')
    eq(got.badState.reason, 'invalid', '坏枚举被拒')
    eq(got.missing.reason, 'not-found', '不存在的卡')
    eq(got.onClosed.reason, 'invalid', '已结项的子卡不能改')
  }
  return miss
}

/** 把嵌套结果摊平成 `a.b.c -> 值`，便于逐键比差异。数组不摊（顺序本身就是要比的内容）。 */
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
    /*
     * 单跑一整套：**第一个位置参数就是源码根**。
     *
     * 这里曾经把 `argv[0]` 当子命令、只从 `argv[1]` 取路径，于是
     * `node probe.cjs /path/to/base/src` 会把路径当子命令、`arg1` 为空 → 悄悄回落
     * `DEFAULT_SRC`，**基线与现状跑的是同一棵树**，对比当然全绿。这个坑很隐蔽：
     * 输出正常、没有报错、结论正好是「无差异」——而「无差异」正是被证伪对象的结论。
     * 现在只认 `one` / `compare` 两个子命令，其余位置一律当路径；`src` 是老写法，照旧认。
     */
    const given = cmd && cmd !== 'src' ? cmd : arg1 && arg1 !== 'src' ? arg1 : ''
    const src = given ? path.resolve(given) : DEFAULT_SRC
    const out = runAll(src)
    process.stdout.write(JSON.stringify(out))
  }
}
