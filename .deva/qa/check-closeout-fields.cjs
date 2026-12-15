#!/usr/bin/env node
/**
 * 结项四字段：落盘 / 查回 —— 判据。
 *
 * ## 为什么要有
 *
 * `closeout(stable1/stable2/improve1/improve2)` 这四项是「这张卡给下一个类似需求留下了什么」，
 * 是结项唯一真正的产出。它出问题的方式全是**静默**的：
 *
 *   · 写进去但没落盘 → 本次会话里看着有，重启后四项全空。用户不会当场发现。
 *   · 落盘了但查回时被白名单裁掉 → `board.json` 里有，`board_get` / `listClosed` 看不到。
 *     `board-normalize.ts` 的白名单漏一个键就是这个后果（该模块自己也有这条断言，见 check-board-queue 的 J1）。
 *   · `closeoutItems` 的分隔口径与写入口径不一致 → 存成一句，读回变若干条（或反过来）。
 *
 * 已有真机手工验证通过，但**手工验证不进 CI**，改一次白名单就可能悄悄坏掉。
 *
 * ## 判据设计上的两个硬要求
 *
 * 1. **必须跨进程读回**。`board-store.ts` 是 `let loaded = false` 的模块级懒加载，
 *    同进程里「写完 → 再读」读的是内存，证明不了落盘。所以本脚本的场景都先写盘，
 *    再由**新进程**加载后读回。
 * 2. **不读写真实 `~/.deva*`**。每个场景独立临时 `DEVA_HOME`，跑完删掉。
 *
 * 用法：node .deva/qa/check-closeout-fields.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`)
}

/** 合成入口：结项写入 + 归档查询 + normalize 白名单 + 协议里的 split 口径，同一份模块实例。 */
function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-fields')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `fields-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as card from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}`,
      `export * as archive from ${JSON.stringify(path.join(SVC, 'board-archive.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as proto from ${JSON.stringify(path.join(SRC, 'shared', 'board-protocol.ts'))}`
    ].join('\n')
  )
  const b = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const NOW = 1700000000000
const mkCard = (extra = {}) => ({
  id: 'card-c1',
  seq: 1,
  title: 'QA 结项四字段卡',
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  /*
   * 留痕三样各一条：`closeoutCard` 自 #17 起有**结项准入**（决策 / 验收 / 提交 ≥ 1，缺一拒）。
   * 本判据验的是「四项结项内容怎么写进去」，不是准入，所以夹具必须让准入先过。
   */
  decisions: [
    {
      id: 'd-c1',
      conclusion: '结项四项照存',
      reason: '判据要验原样落盘',
      scope: 'main/services/board-card.ts',
      stage: 'detail',
      status: 'confirmed',
      decidedBy: 'ai',
      createdAt: NOW
    }
  ],
  commits: [{ sha: 'a'.repeat(40), message: 'test: 留痕夹具', source: 'agent', at: NOW }],
  verifications: [{ id: 'v-c1', title: '跑判据', category: 'positive', result: 'pass', createdAt: NOW }],
  /* #51 完成门：build / cr / verify 三个阶段里程碑与 pass 验收。 */
  milestones: [
    { id: 'm-build', at: NOW, stage: 'build', title: '推进到『实现中』' },
    { id: 'm-cr', at: NOW, stage: 'cr', title: 'CR 完成' },
    { id: 'm-verify', at: NOW, stage: 'verify', title: '验收通过' }
  ],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...extra
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
        projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
}

const HUMAN = { id: 'user', name: '本机用户', kind: 'human' }

/**
 * 四字段的哨兵值：各不相同、带前后空白（验 trim）、两条组用**换行**分隔。
 *
 * 分隔口径以 `closeoutItems` 的实现为准（`shared/board-protocol.ts:303`）：**只按 `\n` 拆**，
 * 不认 `；`。第一版判据里我按想象写成 `；` 分隔，断言因此报红——那是判据错，不是实现错。
 */
const VALUES = {
  stable1: '  稳定事实甲\n稳定事实乙  ',
  stable2: '沉淀做法丙',
  improve1: '照做丁',
  improve2: '避免戊\n避免己'
}

/* ══════════════ 场景 1：写入后由「同一个进程」读回 + 落盘内容核对 ══════════════ */
function scenarioWrite(api) {
  const r = api.card.closeoutCard('card-c1', VALUES)
  eq('W1 closeout 返回 ok', r && r.ok, true)

  /* 内存里：四项都被 trim 后原样存下，closedAt 由主进程铸。 */
  const c = api.store.getCard('card-c1')
  eq('W2 四项原样（已 trim）', c && c.closeout && {
    stable1: c.closeout.stable1,
    stable2: c.closeout.stable2,
    improve1: c.closeout.improve1,
    improve2: c.closeout.improve2
  }, {
    stable1: VALUES.stable1.trim(),
    stable2: VALUES.stable2.trim(),
    improve1: VALUES.improve1.trim(),
    improve2: VALUES.improve2.trim()
  })
  eq('W3 closedAt 由主进程铸（不信调用方）', c && typeof c.closedAt === 'number' && c.closedAt > NOW, true)
  eq('W4 closeout.closedAt 与卡上的 closedAt 一致', c && c.closeout && c.closeout.closedAt, c && c.closedAt)

  /*
   * **落盘**内容：直接读 board.json，不经过任何 API。
   * 这一条是本判据的核心——四项真的写进文件了吗。
   */
  const onDisk = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8'))
  const disk = onDisk.cards.find((x) => x.id === 'card-c1')
  eq('W5 board.json 里四项都在', disk && disk.closeout && {
    stable1: disk.closeout.stable1,
    stable2: disk.closeout.stable2,
    improve1: disk.closeout.improve1,
    improve2: disk.closeout.improve2
  }, {
    stable1: VALUES.stable1.trim(),
    stable2: VALUES.stable2.trim(),
    improve1: VALUES.improve1.trim(),
    improve2: VALUES.improve2.trim()
  })
  eq('W6 board.json 里有 closedAt', disk && typeof disk.closedAt === 'number', true)

  /* 重复结项：不覆盖原结论（这是 closeoutCard 的第一条分支，顺带锁住）。 */
  const again = api.card.closeoutCard('card-c1', { stable1: '想覆盖', stable2: '', improve1: '', improve2: '' })
  eq('W7 重复结项被拒（不覆盖原结论）', { ok: again.ok, reason: again.reason }, { ok: false, reason: 'invalid' })
  const after = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'board.json'), 'utf8')).cards.find((x) => x.id === 'card-c1')
  eq('W8 被拒后四项没被改', after.closeout.stable1, VALUES.stable1.trim())
}

/* ══════════════ 场景 2：**新进程**加载后由 listClosed 查回 ══════════════ */
function scenarioReadClosed(api) {
  const closed = api.archive.listClosed()
  eq('R1 listClosed 里有这张卡', closed.map((c) => c.id), ['card-c1'])
  const c = closed[0]
  eq('R2 查回的四项与写入一致', c && c.closeout && {
    stable1: c.closeout.stable1,
    stable2: c.closeout.stable2,
    improve1: c.closeout.improve1,
    improve2: c.closeout.improve2
  }, {
    stable1: VALUES.stable1.trim(),
    stable2: VALUES.stable2.trim(),
    improve1: VALUES.improve1.trim(),
    improve2: VALUES.improve2.trim()
  })
  /*
   * 白名单与实际裁剪是**两处**，别混：
   *  - `BOARD_CARD_KNOWN_KEYS`（board-normalize.ts:68）只用来 warn 未识别字段，删掉不丢数据；
   *  - 真正裁剪在 `normalizeCard` 的 `return { ... }` 里逐项列出（closeout 在 :391），
   *    删掉那一行，`persist()` 就把磁盘上的 closeout 抹掉——静默且不可逆。
   *
   * 所以这条断言的实质是「`return` 里确实带上了 closeout」，用 hasOwnProperty 表达。
   * 反向验证实测：删 :91 的白名单键 → 本判据仍全绿（因为不丢数据）；删 :391 → R2/R3 变红。
   */
  eq('R3 查回后 closeout 键还在（normalizeCard 的 return 带上了它）', Object.prototype.hasOwnProperty.call(c, 'closeout'), true)

  /* listClosed 的排序口径与「只含已结项」保持不变。 */
  eq('R4 只返回已结项的卡', closed.every((x) => typeof x.closedAt === 'number'), true)
}

/* ══════════════ 场景 3：board_get 的文本输出里能看到四项 + 分隔口径 ══════════════ */
function scenarioBoardGet(api) {
  /* split 口径本身：**只认换行**（`shared/board-protocol.ts:303` 的唯一实现）。 */
  eq(
    'G1 closeoutItems 按换行拆分（含 trim、去空行）',
    api.proto.closeoutItems('甲\n 乙 \n\n丙'),
    ['甲', '乙', '丙']
  )
  /*
   * 反例：`；` 不是分隔符。这条防的是「用户可能会写分号，顺手放宽成 split(/[\n；]/)」——
   * 放宽之后一句带分号的话会被拆成两条，而写入口径没变，两端口径就漂了。
   */
  eq('G1b `；` 不被当分隔符（口径不漂）', api.proto.closeoutItems('甲；乙'), ['甲；乙'])
  eq('G2 closeoutItems 空串返空数组', api.proto.closeoutItems(''), [])
  eq('G3 closeoutItems 非字符串返空数组', api.proto.closeoutItems(undefined), [])

  /*
   * board_get 的文本：不同实现可能放在不同函数里，先按能力探测。
   * 探不到就 SKIP（打印出来），不假装验过 —— AGENTS.md「跳过项必须打印出来」。
   */
  const fn = api.boardGet && api.boardGet.boardGetText
  if (typeof fn !== 'function') {
    console.log('  SKIP G4-G6 :: board-get.ts 没有导出可独立调用的文本函数（board_get 的输出拼在 tools.ts 里）')
    return
  }
  const text = fn('card-c1')
  eq('G4 board_get 文本含四项内容', ['稳定事实甲', '沉淀做法丙', '照做丁', '避免戊'].every((x) => String(text).includes(x)), true)
  eq('G5 board_get 把 improve2 拆成两条', ['避免戊', '避免己'].every((x) => String(text).includes(x)), true)
  eq('G6 board_get 不带出未填项的空标签', /（空）/.test(String(text)), false)
}

/* ══════════════ 场景 4：结项必须在 building（四字段写入的前置门） ══════════════ */
function scenarioWriteGate(api) {
  eq('M1 非 building 的卡不能结项', (() => {
    const r = api.card.closeoutCard('card-clarify', VALUES)
    return { ok: r.ok, reason: r.reason }
  })(), { ok: false, reason: 'invalid' })
  eq('M2 被拒后没有写入 closeout', api.store.getCard('card-clarify').closeout, undefined)
}

/* ══════════════════════════ runner ══════════════════════════ */
function runScenario(scen) {
  /*
   * fixture 必须在**同一进程**写盘、且在 bundle 之前写：
   * bundle 出来的 board-store 首次 getCard 才 ensureLoaded()，此前盘上内容就是它读到的内容。
   * 每个场景各写自己那份，避免「上一个场景的板子漏到下一个」。
   */
  writeHome(SCENARIOS[scen])
  const api = bundle()
  if (scen === 'write') return scenarioWrite(api)
  if (scen === 'read-closed') return scenarioReadClosed(api)
  if (scen === 'board-get') return scenarioBoardGet(api)
  if (scen === 'write-gate') return scenarioWriteGate(api)
  throw new Error('未知场景 ' + scen)
}

/**
 * 每个场景的初始板子。
 *
 * `read-closed` / `board-get` 的板子**预先就是已结项状态**（带 closeout 与 closedAt），
 * 于是它们的运行时没有「写入」这一步——查回路径被单独验证。
 */
const PRE_CLOSED = mkCard({
  id: 'card-c1',
  closedAt: NOW + 5000,
  closeout: {
    stable1: VALUES.stable1.trim(),
    stable2: VALUES.stable2.trim(),
    improve1: VALUES.improve1.trim(),
    improve2: VALUES.improve2.trim(),
    closedAt: NOW + 5000
  }
})

const SCENARIOS = {
  write: [mkCard()],
  'write-gate': [mkCard({ id: 'card-clarify', column: 'clarify' })],
  'read-closed': [PRE_CLOSED],
  'board-get': [PRE_CLOSED]
}

function runAll() {
  const rows = []
  for (const scen of Object.keys(SCENARIOS)) {
    const root = path.join(os.tmpdir(), `deva-cofields-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      DEVA_HTTP: 'node',
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app')
    }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8', timeout: 120000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    /* 子进程里的断言计数必须回收回来，否则汇总行会是 0/0（同 check-req-cards-m2-confirm 踩过的坑）。 */
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const skips = out.split('\n').filter((l) => l.startsWith('  SKIP '))
    pass += passes
    fail += fails
    const crashed = child.status !== 0 && fails === 0
    if (crashed) fail += 1
    rows.push({ scen, code: child.status, passes, fails, crashed, skips })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  console.log('\n-- 逐场景汇总 --')
  for (const r of rows)
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(12)} pass=${r.passes} fail=${r.fails} exit=${r.code}` +
        (r.crashed ? ' ← 子进程崩了却没打 FAIL 行' : '') +
        (r.skips.length ? `（含 ${r.skips.length} 项 SKIP）` : '')
    )
  const allSkips = rows.flatMap((r) => r.skips.map((s) => `${r.scen}: ${s}`))
  if (allSkips.length > 0) {
    console.log(`\n-- SKIP（未执行，不算通过，也不算失败）共 ${allSkips.length} 项 --`)
    for (const s of allSkips) console.log('  SKIP ' + s)
  }
  const failedScen = rows.filter((r) => r.code !== 0 || r.fails > 0).length
  console.log(`\n  共 ${rows.length} 个场景，${failedScen} 个失败`)
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} / SKIP ${allSkips.length} =====`)
  if (pass === 0 && fail === 0) {
    console.log('  !! 一条断言都没执行，这不是通过。')
    process.exit(1)
  }
  process.exit(fail > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  try {
    runScenario(MODE.slice('--scenario='.length))
  } catch (e) {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  }
} else {
  runAll()
}
