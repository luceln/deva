#!/usr/bin/env node
/**
 * 判据：两条「决策已确认、代码没实现」的缺口。
 *
 *  ## 一、工作项状态跟随归类 draft（决策 #1）
 *
 *  决策原文：「归类正式 → 其下所有工作项（含之后新增）正式；归类草稿 → 工作项草稿；
 *  工作项不再独立走草稿确认；顶层卡仍恒草稿。」
 *
 *  守四件事：
 *   - **建工作项时跟随**（服务层 `createCard` 自己算，不信调用方传的 `draft`）；
 *   - **确认归类时级联**（现有工作项一并转正，`enteredColumnAt` 不动）；
 *   - **工作项不能单独确认**（决策说「不再独立走草稿确认」）；
 *   - **顶层卡行为一个字没变**（回归）。
 *
 *  ## 二、看板搜索按编号（seq）匹配（决策 #1）
 *
 *  守三件事：
 *   - `#14` 与 `14` 都能命中 14 号卡，且命中里标明是「编号」；
 *   - `#abc` / `#` 不当编号，走原逻辑、不崩；
 *   - 纯数字不会**替代**文本匹配（标题里带 14 的卡照样命中）。
 *
 *  ## 三、决策时间文案（`decidedAt` 优先，回落时换说法）
 *
 *  守四件事：
 *   - 有 `decidedAt` → 说「确认于 / 驳回于 / 失效于」那个时刻；
 *   - 老数据没有 `decidedAt` → 回落 `createdAt`，但说「**提议于**」——不许拿提议时刻冒充裁决时刻；
 *   - `proposed` 也走「提议于」；
 *   - `board_get` 与 `board_decisions` 说同一件事（两处共用 `decisionWhenText`）。
 *
 *  ## 四、决策取代链
 *
 *  守三件事：
 *   - `board_get` 每条决策都带 `id`（AI 才有可引用的值，否则只能按结论猜「取代谁」）；
 *   - 提议时带 `supersedesDecisionId` → 落盘成**新条目上的 `replaces`**（方向与 `supersedes` 相反），
 *     旧条目**不会**立刻失效；指向本卡不存在的 id → `not-found`；
 *   - `setDecisionStatus` 标 `superseded` 只允许从 `proposed` / `confirmed` 来，已驳回 / 已失效 → `invalid`。
 *
 *  ## 五、确认流消费 `replaces`
 *
 *  守三件事（都是「两笔写」这个语义的两面）：
 *   - 人确认一条声明了取代谁的候选 → 一个事务里**先确认新的、再把旧的标失效并指向新的**；
 *   - 意图落地后新条不再留 `replaces`（链只存一个方向），`board_get` 从旧条那侧读得出来；
 *   - 落盘失败 → 整体回滚，内存里一笔都不留（新条仍 `proposed`、旧条状态不动）。
 *
 *  ## 反向（`--break`）
 *
 *  - `--break=create`：`createCard` 的 `draft` 改回 `input.draft !== false`（不跟随归类）
 *    → 「建工作项跟随」两条红；
 *  - `--break=confirm`：`confirmDraft` 去掉级联循环 → 「确认归类级联」红；
 *  - `--break=childguard`：`confirmDraft` 去掉「工作项不许单独确认」那道 → 对应用例红；
 *  - `--break=seq`：搜索去掉 seq 匹配 → 两条编号命中红；
 *  - `--break=ccard`：`draftProposal` 去掉工作项拦截 → 子草稿又会出 C 卡；
 *  - `--break=updguard`：给 `updateCard` **加回**收 `input.draft` 的分支
 *    （现在的实现是完全忽略 draft）→ F1/F2/F3 三条红。
 *  - `--break=when`：把 `decisionWhenText` 里的 `decidedAt ?? createdAt` 退回只看 `createdAt`
 *    （= 拿提议时刻冒充裁决时刻）→ T1 红。
 *  - `--break=supstatus`：去掉「已驳回 / 已失效不能再被取代」那道判断 → N6/N7 红。
 *  - `--break=supersede`：去掉「确认时连带把旧条标失效」那第二笔 → P3/P4 红。
 *
 * 所有破坏都走 `mustReplace()`：锚点不在源码里就抛错，不让它静默空转
 * （`--break=updguard` 曾因为锚点被删而空转一轮，见该函数注释）。
 *
 * 用法：
 *   node .deva/qa/check-decision-gaps.cjs
 *   node .deva/qa/check-decision-gaps.cjs --break=seq
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'decision-gaps')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-gaps-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

const NOW = 1700000000000
const card = (id, seq, over) => ({
  id,
  seq,
  title: '卡 ' + seq,
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})
const BOARD = path.join(process.env.DEVA_HOME, 'board.json')
const writeBoard = (cards) =>
  fs.writeFileSync(BOARD, JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'P' }], cards }, null, 2))
const diskCard = (id) => JSON.parse(fs.readFileSync(BOARD, 'utf8')).cards.find((c) => c.id === id)
/** #57 目标卡快照：按当前磁盘状态现算（提议/写决策都会改 revision）。 */
const tgCard = (id) => {
  const c = diskCard(id) || {}
  return {
    cardId: id,
    projectId: c.projectId ?? 'p1',
    cardType: c.cardType ?? 'item',
    parentId: c.parentId ?? null,
    revision: typeof c.revision === 'number' ? c.revision : 0
  }
}

/* 早于「现在」的进列时刻：用来验证级联**没有**顺手刷新它。 */
const OLD_ENTERED = NOW - 5 * 24 * 3600 * 1000

/*
 * 「决策时间文案」那组用的三个时刻（见夹具里的 card-dec / card-legacy / card-prop）。
 * 裁决时刻与提议时刻**故意不同**：判据要靠「用的是哪一个」来区分实现，
 * 两者相等的话，把 `decidedAt ?? createdAt` 写成 `createdAt` 也能全绿（假绿）。
 */
const DECIDED_TS = NOW - 24 * 3600 * 1000
const CREATED_TS = NOW - 3 * 24 * 3600 * 1000
const LEGACY_TS = NOW - 4 * 24 * 3600 * 1000
/** 一条决策夹具：只给判据要验的那几个字段，其余给够 `BoardDecision` 的必填项。 */
const DECISION = (over) => ({
  conclusion: '决策结论 ' + over.id,
  reason: '理由 ' + over.id,
  scope: 'main/services/tools.ts',
  stage: 'detail',
  decidedBy: 'user',
  ...over
})

/** 当前正在处理的产品文件（只在 `--break` 时由 esbuild 的 `onLoad` 写入，供报错指认）。 */
let CURRENT_FILE = ''

/**
 * 破坏模式的替换：**锚点必须真的还在源码里**。
 *
 * 为什么不能直接 `src.replace(...)`：锚点找不到时 `replace` 静默返回原文 —— 破坏没注入，
 * 而 `--break` 那轮的判定是「只要有红就算反向成立」，于是变成空转假绿。
 *
 * 本轮实测到的就是这个：`--break=updguard` 原来拆的是
 * `if (c.parentId && c.draft !== input.draft) {`，这段代码在否决留痕那批改动里被删掉了
 * （`updateCard` 改成完全忽略 `draft`），破坏从此什么都没干，可 `--break=updguard` 仍报
 * 「反向验证成立」——因为 F1/F4 本身已经因为语义变了而红着，红的是别的东西。
 *
 * 所以统一走这里：锚点缺失就抛错，`--break` 那轮明确失败并指出是哪条破坏过期了。
 */
const mustReplace = (src, from, to, label) => {
  /* 源码是 CRLF、锚点串写的是 LF：统一成 LF 再比，否则多行锚点永远匹配不到（会误报成「锚点过期」）。 */
  const lf = (s) => s.replace(/\r\n/g, '\n')
  const hay = lf(src)
  const needle = lf(from)
  if (!hay.includes(needle)) {
    throw new Error(
      `--break=${BREAK} 的锚点已不在源码里（${label}，文件 ${CURRENT_FILE || '?'}）：源码变了，请把这条破坏改成针对新实现。锚点：${JSON.stringify(from.slice(0, 80))}`
    )
  }
  return hay.replace(needle, lf(to))
}

function bundle() {
  const patches = {
    create: (src) =>
      mustReplace(
        src,
        "const draft = cardType === 'item' ? true : input.draft !== false",
        'const draft = input.draft !== false',
        'createCard 工作项恒草稿'
      ),
    confirm: (src) =>
      mustReplace(
        src,
        `  for (const child of cache.values()) {
    if (child.parentId !== id) continue
    child.draft = false
    child.dragged = false
    child.updatedAt = now
  }
`,
        '',
        'confirmDraft 级联循环'
      ),
    childguard: (src) =>
      mustReplace(
        src,
        `  const now = Date.now()
  c.draft = false
  c.dragged = false
  c.updatedAt = now`,
        `  if (c.parentId) {
    return { ok: false, reason: 'invalid', message: '工作项不能单独确认' }
  }
  const now = Date.now()
  c.draft = false
  c.dragged = false
  c.updatedAt = now`,
        'confirmDraft 允许确认工作项'
      ),
    seq: (src) => mustReplace(src, "if (seqQuery !== null && c.seq === seqQuery) where.push('编号')", '', '搜索按编号匹配'),
    /* 把工作项拦回 `draftProposal`（旧口径「子草稿不出 C 卡」）→ A5 又该变红。 */
    ccard: (src) =>
      mustReplace(
        src,
        '  if (!card || card.draft !== true) return {}',
        '  if (!card || card.draft !== true) return {}\n  if (card.parentId) return {}',
        'draftProposal 工作项也能出 C 卡'
      ),
    /*
     * 让 `updateCard` **重新收 `input.draft`** —— 现在的语义是它完全忽略 draft
     * （见 board-card.ts 里 `draft` 那段注释），所以破坏方式不是「拆掉拦截」，而是
     * 「把收 draft 的分支加回去」。加回去之后 F1/F2/F3 三条应当同时红。
     */
    updguard: (src) =>
      mustReplace(
        src,
        '  if (typeof input.dragged === \'boolean\') c.dragged = input.dragged',
        '  if (typeof input.draft === \'boolean\') c.draft = input.draft\n  if (typeof input.dragged === \'boolean\') c.dragged = input.dragged',
        'updateCard 忽略 draft'
      ),
    /* 决策时间文案：把「优先 decidedAt」退成只看 createdAt（拿提议时刻冒充裁决时刻）→ T1/T2 红。 */
    when: (src) =>
      mustReplace(src, 'new Date(d.decidedAt ?? d.createdAt)', 'new Date(d.createdAt)', '决策时间优先 decidedAt'),
    /* 去掉「已驳回 / 已失效不能再被取代」那道判断 → N6/N7 红。 */
    supstatus: (src) =>
      mustReplace(
        src,
        "if (status === 'superseded' && d.status !== 'proposed' && d.status !== 'confirmed') {",
        'if (false) {',
        'setDecisionStatus 可取代状态约束'
      ),
    /* 去掉「确认时连带把旧条标失效」那第二笔 → P3/P4 红（新条照旧确认成功）。 */
    supersede: (src) =>
      mustReplace(
        src,
        "if (status === 'confirmed' && changed && d.replaces) {",
        'if (false) {',
        'setDecisionStatus 确认时连带取代'
      )
  }
  const plugin = {
    name: 'break',
    setup(build) {
      build.onLoad({ filter: /(board-card|tools|board-decision)\.ts$/ }, (args) => {
        let contents = fs.readFileSync(args.path, 'utf8')
        CURRENT_FILE = args.path
        /*
         * 按**文件名精确**分派，不要用 `endsWith('tools.ts')` —— `memory-tools.ts` 也以
         * `tools.ts` 结尾，会被同一个 filter 命中。旧写法 `src.replace()` 在它身上是空转
         * （锚点不存在就原样返回），所以一直没暴露；换成会抛错的 `mustReplace` 之后立刻炸出来。
         */
        const base = path.basename(args.path)
        if (base === 'board-card.ts') {
          if (BREAK === 'create') contents = patches.create(contents)
          if (BREAK === 'confirm') contents = patches.confirm(contents)
          if (BREAK === 'childguard') contents = patches.childguard(contents)
          if (BREAK === 'updguard') contents = patches.updguard(contents)
        }
        if (base === 'tools.ts') {
          if (BREAK === 'seq') contents = patches.seq(contents)
          if (BREAK === 'ccard') contents = patches.ccard(contents)
          if (BREAK === 'when') contents = patches.when(contents)
        }
        /*
         * `board-decision.ts` 单独进 filter 之后必须在这里分派：`board-decision` 也以 `board-` 开头、
         * 且 `board_deadline` 之类将来还会有别的文件，所以按 basename 精确判，别用前缀。
         */
        if (base === 'board-decision.ts') {
          if (BREAK === 'supstatus') contents = patches.supstatus(contents)
          if (BREAK === 'supersede') contents = patches.supersede(contents)
        }
        return { contents, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * as card from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}\n` +
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n` +
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n` +
      `export * as decision from ${JSON.stringify(path.join(SVC, 'board-decision.ts'))}\n`
  )
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent',
      alias: { electron: STUB },
      plugins: BREAK ? [plugin] : [],
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    .then((b) => {
      const Module = require('module')
      const m = new Module()
      m._compile(b.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
      return m.exports
    })
    .finally(() => {
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
    })
}

let pass = 0
let fail = 0
const assert = (n, cond, d) => {
  if (cond) {
    pass++
    console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
  }
}

/* 人的身份三件套（`isHuman` 认 `kind: 'human'` + `id: 'user'`）；少一个 `kind` 就变成 AI 了。 */
const HUMAN = { id: 'user', name: '本机用户', kind: 'human' }
const CTX = { workspaceRoot: process.env.DEVA_HOME, memoryScopeRoot: process.env.DEVA_HOME }

async function main() {
  /* ── 夹具 ────────────────────────────────────────────────────────────────
   * **一次写全**：`board-store.ts` 是模块级 `let loaded = false` 懒加载，中途改 board.json
   * 不会重读（没有 reload 通道）。所以所有场景的卡都必须在第一次 ensureLoaded 之前落好。
   *
   * p-draft 草稿归类；p-done 正式归类；p-idem 已正式归类（幂等用）；top-draft 顶层草稿卡（回归）；
   * p-guard 专供「工作项不许单独确认」；p-up / top-up 供 `updateCard` 那条路径。
   * 工作项 ch-a1/ch-a2 挂 p-draft；ch-b1 挂 p-done；ch-c1 挂 p-idem；ch-guard 挂 p-guard；ch-up 挂 p-up。
   * 编号：#1/#2/#3/#4/#30/#40/#42 是归类，#10 起是工作项；另放 #14 / #15 供搜索。
   */
  writeBoard([
    card('p-draft', 1, { draft: true, enteredColumnAt: OLD_ENTERED }),
    card('p-done', 2, { draft: false, enteredColumnAt: OLD_ENTERED }),
    card('p-idem', 3, { draft: false }),
    card('top-draft', 4, { draft: true }),
    card('ch-a1', 10, { parentId: 'p-draft', childState: 'pending', draft: true, enteredColumnAt: OLD_ENTERED }),
    card('ch-a2', 11, { parentId: 'p-draft', childState: 'pending', draft: true, enteredColumnAt: OLD_ENTERED }),
    card('ch-b1', 12, { parentId: 'p-done', childState: 'pending', draft: false }),
    card('ch-c1', 13, { parentId: 'p-idem', childState: 'pending', draft: false }),
    /* 专供「工作项不许单独确认」用：归类仍是草稿，工作项也草稿。 */
    card('p-guard', 30, { draft: true }),
    card('ch-guard', 31, { parentId: 'p-guard', childState: 'pending', draft: true }),
    /* 供 updateCard 那条路径：工作项草稿、归类草稿、顶层草稿。 */
    card('p-up', 40, { draft: true }),
    card('ch-up', 41, { parentId: 'p-up', childState: 'pending', draft: true }),
    card('top-up', 42, { draft: true }),
    card('card-14', 14, { title: '滚动条压卡宽', description: '列滚动条不再挤压卡宽' }),
    card('card-15', 15, { title: '这里标题里有个 14 但编号是 15' }),
    /*
     * 三张供「决策时间文案」用：同一 scope，三种时间状态。
     * `card-dec` 有裁决时刻（且**故意让 createdAt 与 decidedAt 不同**，好区分用的是哪个）；
     * `card-legacy` 是协议加字段前的老数据（只有 createdAt）；`card-prop` 还没裁决。
     */
    card('card-dec', 16, { decisions: [DECISION({ id: 'd-new', status: 'confirmed', decidedAt: DECIDED_TS, createdAt: CREATED_TS })] }),
    card('card-legacy', 17, { decisions: [DECISION({ id: 'd-old', status: 'confirmed', createdAt: LEGACY_TS })] }),
    card('card-prop', 18, { decisions: [DECISION({ id: 'd-prop', status: 'proposed', createdAt: LEGACY_TS })] })
  ])

  const M = await bundle()
  const { card: C, tools: T } = M

  /* ── 一、工作项恒草稿、人确认才成立 ─────────────────────────────────── */
  console.log('一、工作项（item）恒草稿、人确认才成立（原「工作项跟随归类」已被 2026-12-17 新口径取代）')

  /* a) 建工作项：服务层自己按 cardType 算，故意传反的 `draft` 也不能生效。 */
  const made1 = C.createCard({ title: '新工作项（归类草稿）', parentId: 'p-draft', draft: false, creator: HUMAN })
  assert('A1 归类草稿时建工作项 → draft:true（忽略入参里的 false）', made1.ok === true && made1.card.draft === true, JSON.stringify(made1.ok && made1.card.draft))
  /*
   * A5：子草稿**也出** C 卡（草稿转正提议）。确认工作项已放开（`confirmDraft` 允许），
   * 而 AI 建完卡通常正在对话中，这张卡就是用户最方便的确认入口。用工具走一遍看回执。
   */
  const toolChild = await T.executeTool(
    'board_create',
    { title: 'AI 建的工作项（归类草稿）', parentId: 'p-draft' },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  assert('A5 子草稿回执里带 reqproposal（工作项也能在会话里确认）', 'reqproposal' in toolChild, Object.keys(toolChild).join(','))
  const toolTop = await T.executeTool(
    'board_create',
    { title: 'AI 建的顶层卡', project: 'p1' },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  assert('A6 顶层草稿卡出 C 卡（reqproposal 还在）', 'reqproposal' in toolTop, Object.keys(toolTop).join(','))
  const made2 = C.createCard({ title: '新工作项（归类正式）', parentId: 'p-done', draft: true, creator: HUMAN })
  assert('A2 归类正式时建工作项 → draft:true（归类正式不构成对这件事的确认）', made2.ok === true && made2.card.draft === true, JSON.stringify(made2.ok && made2.card.draft))
  const made3 = C.createCard({ title: '顶层卡', draft: false, creator: HUMAN })
  assert('A3 顶层工作项传 draft:false → 仍是草稿（入参不能跳过确认）', made3.ok === true && made3.card.draft === true, JSON.stringify(made3.ok && made3.card.draft))
  const made4 = C.createCard({ title: '顶层卡默认', creator: HUMAN })
  assert('A4 顶层卡不传 draft → 仍是草稿（行为未变）', made4.ok === true && made4.card.draft === true)

  /* b) 确认归类 → 现有工作项一并转正，enteredColumnAt 不动。 */
  const conf = C.confirmDraft('p-draft', HUMAN)
  assert('B1 确认归类成功', conf.ok === true, JSON.stringify(conf).slice(0, 80))
  assert('B2 归类自己转正', diskCard('p-draft').draft === false)
  assert('B3 两个原有工作项一并转正', diskCard('ch-a1').draft === false && diskCard('ch-a2').draft === false, JSON.stringify([diskCard('ch-a1').draft, diskCard('ch-a2').draft]))
  assert('B4 建卡时新建的那张工作项也转正（它在 cache 里）', diskCard(made1.card.id).draft === false, String(diskCard(made1.card.id).draft))
  assert('B5 工作项的 enteredColumnAt 没被动过', diskCard('ch-a1').enteredColumnAt === OLD_ENTERED && diskCard('ch-a2').enteredColumnAt === OLD_ENTERED, `${diskCard('ch-a1').enteredColumnAt}`)
  assert('B6 归类的 enteredColumnAt 也没动', diskCard('p-draft').enteredColumnAt === OLD_ENTERED)
  assert('B7 工作项的列没被改', diskCard('ch-a1').column === 'building', diskCard('ch-a1').column)
  assert('B8 别的归类下的工作项不受影响', diskCard('ch-b1').draft === false && diskCard('ch-c1').draft === false)

  /* c) 归类已正式时再确认 → 幂等不报错。 */
  const conf2 = C.confirmDraft('p-idem', HUMAN)
  assert('C1 已正式的归类再确认 → 幂等 ok', conf2.ok === true, JSON.stringify(conf2).slice(0, 80))
  assert('C2 幂等后工作项仍正式', diskCard('ch-c1').draft === false)

  /* d) 工作项可以单独确认（2026-12-17 起：工作项恒草稿，人逐张确认）。 */
  const solo = C.confirmDraft('ch-guard', HUMAN)
  assert('D1 工作项单独确认成功（不再拒工作项）', solo.ok === true, JSON.stringify(solo).slice(0, 120))
  assert('D2 确认后工作项转正式', diskCard('ch-guard').draft === false)
  /* 归类仍草稿：确认归类时工作项也跟着转正（批量确认这条路仍然通）。 */
  const guardParent = C.confirmDraft('p-guard', HUMAN)
  assert('D3 归类转正后该工作项仍是正式（级联不倒退）', guardParent.ok === true && diskCard('ch-guard').draft === false, String(diskCard('ch-guard').draft))

  /* e) 顶层卡确认行为未变（回归）。 */
  const topConf = C.confirmDraft('top-draft', HUMAN)
  assert('E1 顶层草稿卡确认 → ok 且 draft:false', topConf.ok === true && diskCard('top-draft').draft === false)

  /*
   * f) 第三条可能改 `draft` 的路径：`updateCard`。
   *
   *    **现在的语义是它完全不改 `draft`**（`board-card.ts` 里收 `input.draft` 的分支已删，
   *    入参带 draft 一律忽略）。#1 当年在这里加过「工作项单独改 draft → invalid」的拦截；
   *    后来「正式卡不许被打回草稿」那批改动把它换成了**更强的形式**：连顶层卡、连正式卡都
   *    改不了，工作项自然无从与归类掰开。所以这里断言新语义，而不是「旧拦截还在」——
   *    照旧写会变成一条永远红的过时判据（本轮合并后正是这样：F1/F4 红，但产品是对的）。
   */
  const upChild = C.updateCard({ id: 'ch-up', draft: false })
  assert(
    'F1 updateCard 带 draft 改工作项 → 不报错，但 draft 不动（工作项仍随归类草稿）',
    upChild.ok === true && diskCard('ch-up').draft === true,
    `ok=${JSON.stringify(upChild.ok)} draft=${diskCard('ch-up').draft}`
  )
  const upTop = C.updateCard({ id: 'top-up', draft: false })
  assert(
    'F2 updateCard 带 draft 改顶层卡 → 同样不动（顶层卡也不能改 draft）',
    upTop.ok === true && diskCard('top-up').draft === true,
    `ok=${JSON.stringify(upTop.ok)} draft=${diskCard('top-up').draft}`
  )
  const upFormal = C.updateCard({ id: 'p-done', draft: true })
  assert(
    'F3 正式卡打不回草稿（updateCard 忽略 draft:true）',
    upFormal.ok === true && diskCard('p-done').draft === false,
    `ok=${JSON.stringify(upFormal.ok)} draft=${diskCard('p-done').draft}`
  )
  assert(
    'F4 父子 draft 仍然一致（改不动 = 掰不开）',
    diskCard('ch-up').draft === diskCard('p-up').draft,
    `${diskCard('ch-up').draft}/${diskCard('p-up').draft}`
  )

  /* ── 二、看板搜索按编号匹配 ─────────────────────────────────────────── */
  console.log('\n二、看板搜索支持按 #编号(seq) 匹配')
  const search = async (query) => {
    const r = await T.executeTool('board_search', { query }, CTX)
    return String(r.content ?? '')
  }

  const s1 = await search('#14')
  assert('S1 搜 #14 → 命中 14 号卡并标「编号」', /#14[\s\S]*?命中：编号/.test(s1), s1.split('\n').slice(0, 3).join(' ⏎ '))
  assert('S2 搜 #14 不命中 15 号卡', !/#15 /.test(s1), s1.split('\n').find((l) => l.includes('#15')) ?? '(无)')

  const s2 = await search('14')
  assert('S3 搜 14（不带 #）→ 同样按编号命中 14 号卡', /#14[\s\S]*?命中：编号/.test(s2), s2.split('\n').slice(0, 3).join(' ⏎ '))
  assert(
    'S4 搜 14 时标题里的 14 也照样命中（编号不替代文本匹配）',
    /#15[\s\S]*?命中：标题/.test(s2),
    s2.split('\n').find((l) => l.includes('#15')) ?? '(无)'
  )

  const s3 = await search('#abc')
  assert('S5 搜 #abc → 不当编号、不崩、0 条', /没有卡命中/.test(s3), s3.split('\n')[0])
  const s4 = await search('#')
  assert('S6 搜 # → 不当编号、不崩（0 条）', /没有卡命中/.test(s4), s4.split('\n')[0])
  const s5 = await search('#014')
  assert('S7 搜 #014 → 前导 0 仍按 14 号命中', /#14[\s\S]*?命中：编号/.test(s5), s5.split('\n')[0])

  /* ── 三、决策时间文案 ────────────────────────────────────────────────── */
  /*
   * 「这条决策是什么时候**定的**」——AI 判断它现在还作不作数，靠的是裁决时刻，不是 AI 提议的时刻。
   * 两个工具（`board_get` 详读、`board_decisions` 清单）必须说同一件事，所以两处都验。
   */
  console.log('\n三、决策时间文案（优先 decidedAt，回落 createdAt 时换说法）')
  const gotText = async (cardId) => String((await T.executeTool('board_get', { cardId }, CTX)).content ?? '')
  const oneLine = (s) => (s.split('\n').find((l) => l.includes('谁定的')) ?? '(无)').trim()

  const tNew = await gotText('card-dec')
  assert(
    'T1 有 decidedAt → 说「确认于」且用的是裁决时刻（不是提议时刻）',
    tNew.includes(`确认于 ${new Date(DECIDED_TS).toLocaleString()}`) && !tNew.includes(new Date(CREATED_TS).toLocaleString()),
    oneLine(tNew)
  )
  assert('T2 有 decidedAt 时不出现「提议于」（不会两种说法都写）', !/提议于/.test(tNew), oneLine(tNew))

  const tOld = await gotText('card-legacy')
  assert(
    'T3 老数据（无 decidedAt）→ 回落 createdAt，但说「提议于」不冒充裁决时刻',
    tOld.includes(`提议于 ${new Date(LEGACY_TS).toLocaleString()}`),
    oneLine(tOld)
  )
  assert('T4 老数据里不许出现「确认于」', !/确认于/.test(tOld), oneLine(tOld))

  const tProp = await gotText('card-prop')
  assert('T5 proposed（还没裁决）→ 同样说「提议于」', /提议于/.test(tProp) && !/确认于/.test(tProp), oneLine(tProp))

  const listText = String(
    (await T.executeTool('board_decisions', { scope: 'main/services/tools.ts', project: 'p1' }, CTX)).content ?? ''
  )
  assert(
    'T6 board_decisions 与 board_get 同一套说法（两种动词按各条自己的事实出现）',
    /确认于 /.test(listText) && /提议于 /.test(listText),
    (listText.split('\n').find((l) => l.includes('范围：')) ?? '(无)').trim()
  )

  /* ── 四、决策取代链 ──────────────────────────────────────────────────── */
  /*
   * 取代链要能让 AI 顺着走：
   *  - `board_get` 每条决策都带 `id`，否则 AI 只能按结论文本猜「取代谁」；
   *  - AI 提议时只能在自己的**新候选**上记「我要取代谁」（`replaces`），旧条目被标 `superseded`
   *    是人的动作——所以那一步不能立刻生效，回执必须说清；
   *  - 「已驳回 / 已失效的再被取代」必须拒：那样链断在半路，顺着「被 X 取代」找到的 X 自己也失效。
   */
  console.log('\n四、决策取代链（id 可引用 · 提议只记意图 · 失效只标在待确认/已确认上）')
  const D = M.decision
  const decOf = (cardId, id) => (diskCard(cardId).decisions ?? []).find((x) => x.id === id)

  const tIds = await gotText('card-dec')
  assert('N1 board_get 每条决策都带 id（AI 才有可引用的值）', tIds.includes('- 决策 id：`d-new`'), oneLine(tIds))

  const proposed = await T.executeTool(
    'board_propose_decision',
    {
      cardId: 'card-dec',
      target: tgCard('card-dec'),
      conclusion: '新结论',
      reason: '旧结论漏了一种边界',
      scope: 'main/services/tools.ts',
      supersedesDecisionId: 'd-new'
    },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  const newDec = (diskCard('card-dec').decisions ?? []).find((x) => x.replaces === 'd-new')
  const newDecId = newDec ? newDec.id : 'none'
  assert(
    'N2 提议带 supersedesDecisionId → 落盘成 replaces（新条目指向被取代者，方向不与 supersedes 混）',
    proposed.isError !== true && !!newDec && newDec.status === 'proposed' && newDec.supersedes === undefined,
    JSON.stringify(newDec && { replaces: newDec.replaces, status: newDec.status, supersedes: newDec.supersedes })
  )
  /*
   * 会话里那张 D 卡要出「仅采纳新的」第三选项，得先说清「将取代『旧结论』」——这个快照必须由
   * `board_propose_decision` 当场写进提议种子（`reqproposal.replaces`），界面才拿得到。
   * 抄的是**旧条**的结论与理由（这里两者都与新候选不同，抄错了一比就露）。
   * `status` 是发起时刻旧条的状态（这里 d-new 已确认）。
   */
  const replacedSnapshot = proposed.reqproposal ? proposed.reqproposal.replaces : undefined
  assert(
    'N2b 回执种子里带「将取代」快照（旧条的结论 + 理由 + 状态，不是新条的）',
    !!replacedSnapshot &&
      replacedSnapshot.id === 'd-new' &&
      replacedSnapshot.status === 'confirmed' &&
      replacedSnapshot.conclusion === '决策结论 d-new' &&
      replacedSnapshot.reason === '理由 d-new',
    JSON.stringify(replacedSnapshot)
  )
  assert(
    'N3 回执说清「旧那条现在还没失效」，免得 AI 以为取代已生效',
    /现在还没失效/.test(String(proposed.content ?? '')),
    String(proposed.content ?? '').split('\n')[1] ?? ''
  )

  const badTarget = await T.executeTool(
    'board_propose_decision',
    { cardId: 'card-dec', target: tgCard('card-dec'), conclusion: 'x', reason: 'y', scope: 'z', supersedesDecisionId: 'not-there' },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  assert(
    'N4 指向本卡不存在的决策 → 拒（not-found），不写盘',
    badTarget.isError === true && /没有要取代的那条决策/.test(String(badTarget.content ?? '')),
    String(badTarget.content ?? '').slice(0, 90)
  )

  /* 先走通正路：已确认 → 已失效（人点，带取代者）。约束不能宽到把这条路也拦掉。 */
  const sup = D.setDecisionStatus('card-dec', 'd-new', { status: 'superseded', supersedes: newDecId }, HUMAN)
  assert(
    'N5 已确认的决策可以被标失效（约束不能过宽）',
    sup.ok === true && decOf('card-dec', 'd-new').supersedes === newDecId,
    JSON.stringify(sup.ok ? { status: decOf('card-dec', 'd-new').status } : sup).slice(0, 90)
  )
  const again = D.setDecisionStatus('card-dec', 'd-new', { status: 'superseded', supersedes: newDecId }, HUMAN)
  assert(
    'N6 已失效的再标失效 → invalid（链会断在半路）',
    again.ok === false && again.reason === 'invalid',
    JSON.stringify(again).slice(0, 120)
  )

  D.setDecisionStatus('card-prop', 'd-prop', { status: 'rejected', rejectReason: '先不做' }, HUMAN)
  const rej = D.setDecisionStatus('card-prop', 'd-prop', { status: 'superseded', supersedes: newDecId }, HUMAN)
  assert(
    'N7 已驳回的再标失效 → invalid',
    rej.ok === false && rej.reason === 'invalid',
    JSON.stringify(rej).slice(0, 120)
  )

  /* ── 五、确认流消费 `replaces`（两笔写 + 失败回滚） ─────────────────── */
  /*
   * 人确认一条「声明了要取代谁」的候选，实际是两笔写：本条 → 已确认、旧条 → 已失效（指向本条）。
   * 这两笔在**同一个 `transaction()`** 里：一次落盘，任一失败整体回滚。
   * 下面用新造的一对决策验正路，再用「把 board.json 换成目录」逼出落盘失败验回滚。
   */
  console.log('\n五、确认流消费 replaces（两笔写同事务 · 失败整体回滚）')
  const S = M.store

  /* 正路：card-14 上先有一条已确认的旧结论，再提一条声明取代它的候选。 */
  const oldA = D.addDecision('card-14', { conclusion: '旧结论 A', reason: '当初的理由', scope: 'main/services/tools.ts', status: 'confirmed' }, HUMAN)
  const oldAId = oldA.ok ? oldA.card.decisions[oldA.card.decisions.length - 1].id : 'none'
  const newB = D.addDecision(
    'card-14',
    { conclusion: '新结论 B', reason: 'A 漏了一种边界', scope: 'main/services/tools.ts', status: 'proposed', replaces: oldAId },
    { id: 'ai-1', name: 'AI', kind: 'agent' }
  )
  const newBId = newB.ok ? newB.card.decisions[newB.card.decisions.length - 1].id : 'none'
  assert(
    'P0 候选落盘：status=proposed 且带 replaces（方向：取代者 → 被取代者）',
    newB.ok === true && decOf('card-14', newBId).status === 'proposed' && decOf('card-14', newBId).replaces === oldAId,
    JSON.stringify(decOf('card-14', newBId) && { status: decOf('card-14', newBId).status, replaces: decOf('card-14', newBId).replaces })
  )

  const confB = D.setDecisionStatus('card-14', newBId, { status: 'confirmed' }, HUMAN)
  const bDisk = decOf('card-14', newBId)
  const aDisk = decOf('card-14', oldAId)
  assert('P1 确认成功', confB.ok === true, JSON.stringify(confB.ok ? { ok: true } : confB).slice(0, 90))
  assert(
    'P2 第一笔：新条 → confirmed，且写了裁决时刻（decidedAt 随状态变化）',
    bDisk.status === 'confirmed' && typeof bDisk.decidedAt === 'number',
    JSON.stringify({ status: bDisk.status, decidedAt: bDisk.decidedAt })
  )
  assert(
    'P3 第二笔：旧条 → superseded，且 supersedes 指向新条（链能顺着读）',
    aDisk.status === 'superseded' && aDisk.supersedes === newBId,
    JSON.stringify({ status: aDisk.status, supersedes: aDisk.supersedes })
  )
  assert(
    'P4 意图落地后新条不再留 replaces（链只存一个方向，避免 board_get 说「还没落地」）',
    !('replaces' in bDisk),
    JSON.stringify(Object.keys(bDisk))
  )
  assert(
    'P5 两笔都落到了磁盘（同一次事务，不是只在内存里）',
    diskCard('card-14').decisions.filter((d) => d.id === newBId)[0].status === 'confirmed' &&
      diskCard('card-14').decisions.filter((d) => d.id === oldAId)[0].status === 'superseded',
    JSON.stringify(diskCard('card-14').decisions.map((d) => `${d.id.slice(0, 4)}:${d.status}`))
  )
  const chain = await gotText('card-14')
  assert(
    'P6 board_get 把链读得出来：旧条打「已被决策 X 取代」，新条不再打「要取代」',
    chain.includes(`已被决策 \`${newBId}\` 取代`) && !chain.includes('要取代决策'),
    (chain.split('\n').find((l) => l.includes('已被决策')) ?? '(无)').trim()
  )

  /* 旧条已不可被取代时：**提议阶段就拒**（invalid-target）；确认流那层作为纵深保留——用旧数据验。 */
  D.setDecisionStatus('card-14', oldAId, { status: 'proposed' }, HUMAN) /* 先撤回裁决，再驳回，造出旧条已驳回 */
  D.setDecisionStatus('card-14', oldAId, { status: 'rejected', rejectReason: '还是别改了' }, HUMAN)
  const newC = D.addDecision(
    'card-14',
    { conclusion: '新结论 C', reason: '再试一次', scope: 'main/services/tools.ts', status: 'proposed', replaces: oldAId },
    { id: 'ai-1', name: 'AI', kind: 'agent' }
  )
  assert(
    'P7 旧条已驳回 → 提议阶段就拒（invalid-target，不静默通过）',
    newC.ok === false && newC.reason === 'invalid-target',
    JSON.stringify(newC).slice(0, 140)
  )
  /*
   * 旧数据（本轮之前落盘的 stale `replaces`）→ 确认时仍然只清意图、不报错。
   * 这是 `setDecisionStatus` 里的纵深：不能因为一条早没意义的意图把用户卡死。
   */
  const staleC = D.addDecision(
    'card-14',
    { conclusion: '旧数据 C', reason: '再试一次', scope: 'main/services/tools.ts', status: 'proposed' },
    { id: 'ai-1', name: 'AI', kind: 'agent' }
  )
  const staleCId = staleC.ok ? staleC.card.decisions[staleC.card.decisions.length - 1].id : 'none'
  staleC.card.decisions.find((d) => d.id === staleCId).replaces = oldAId /* 模拟旧数据残留的取代意图 */
  const confC = D.setDecisionStatus('card-14', staleCId, { status: 'confirmed' }, HUMAN)
  const confCNow = staleC.card.decisions.find((d) => d.id === staleCId)
  assert(
    'P7b 旧数据带失效目标 → 确认时只清意图、不报错（纵深保留）',
    confC.ok === true && confCNow.status === 'confirmed' && !('replaces' in confCNow),
    JSON.stringify({ ok: confC.ok, status: confCNow?.status, replaces: confCNow?.replaces })
  )
  assert('P8 旧条状态没被这条路径改（仍 rejected）', decOf('card-14', oldAId).status === 'rejected', decOf('card-14', oldAId).status)

  /*
   * 回滚：**把 board.json 换成同名目录**，`writeFileAtomic` 的 rename 必失败 → `persist()` 返回 false
   * → 事务回滚内存。这是本文件唯一能逼出「落盘失败」的招（其它失败路径要么改代码要么改权限）。
   * 必须放在整段判据的**最后**：此时 fixture 文件已不存在，之后的断言一律不许读盘。
   */
  const boardPath = path.join(process.env.DEVA_HOME, 'board.json')
  const oldR = D.addDecision('card-15', { conclusion: '回滚用旧条', reason: '理由', scope: 'x/y.ts', status: 'confirmed' }, HUMAN)
  const oldRId = oldR.ok ? oldR.card.decisions[oldR.card.decisions.length - 1].id : 'none'
  const newR = D.addDecision(
    'card-15',
    { conclusion: '回滚用新条', reason: '理由', scope: 'x/y.ts', status: 'proposed', replaces: oldRId },
    { id: 'ai-1', name: 'AI', kind: 'agent' }
  )
  const newRId = newR.ok ? newR.card.decisions[newR.card.decisions.length - 1].id : 'none'

  fs.rmSync(boardPath)
  fs.mkdirSync(boardPath)
  const failed = D.setDecisionStatus('card-15', newRId, { status: 'confirmed' }, HUMAN)
  const rNew = S.getCard('card-15').decisions.find((d) => d.id === newRId)
  const rOld = S.getCard('card-15').decisions.find((d) => d.id === oldRId)
  assert(
    'P9 落盘失败 → 整体 write-failed（不是「新的成功了、旧的没标」）',
    failed.ok === false && failed.reason === 'write-failed',
    JSON.stringify(failed).slice(0, 120)
  )
  assert(
    'P10 回滚后内存里一笔都没留：新条仍 proposed、旧条仍 confirmed、意图仍挂在 replaces 上',
    rNew.status === 'proposed' && rNew.replaces === oldRId && rOld.status === 'confirmed',
    JSON.stringify({ new: rNew.status, replaces: rNew.replaces, old: rOld.status })
  )
  assert('P11 磁盘上没写出半成品（board.json 那个位置上仍是我们放的目录）', fs.statSync(boardPath).isDirectory())
  fs.rmdirSync(boardPath)

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (BREAK) {
    const effective = fail > 0
    console.log(`反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：PASS ${pass} / FAIL ${fail}`)
    process.exit(effective ? 0 : 1)
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})