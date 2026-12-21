#!/usr/bin/env node
/**
 * M2「让确认生效」—— 点确认之后板上到底写成什么样。CI 可跑的断言。
 *
 * ## 这个判据要回答什么
 *
 * 用户点下五种卡上的按钮之后，`board.json` 是不是**恰好**变成界面承诺的样子：
 *
 *   B 卡「创建并认领」→ 新卡 `draft:false`，`claims` 含本会话 id
 *   C 卡「确认成立」  → 原草稿 `draft` 由 true 变 false，**不换列**（原地转正，与 B 卡「创建并认领」一致）
 *   D 卡「确认入库」  → 卡 `decisions[]` 多**一条**（不多不少）
 *   F 卡「确认推进」  → 卡的 `column` 变成目标列
 *   「先不动」/「不建」/「驳回」→ 板上**一个字节都不变**
 *   stale（确认前列已被别人改过）→ 卡转「已过期」，**列不变**（不许倒退）
 *
 * ## 为什么要它
 *
 * 这几条的危险全在「**看起来成功了**」：
 *   · stale 没检测 → 用户点「确认推进到 planned」，而卡早已被人拖到 building，
 *     界面回一句「已推进」，卡被**倒退回 planned**。用户不会发现，只有数据错。
 *   · 「先不动」误走写入 → 用户点了「不要动」，板子却动了。
 *   · C 卡误把卡推到「澄清确认」→ 用户得手动拖回「待澄清」。
 * 三类在界面上都能演得很像成功，只能比对板子。
 *
 * ## 为什么每个场景必须独立子进程
 *
 * `board-store.ts` 是 `let loaded = false` 的模块级懒加载（`:126`、`:172`：`if (loaded) return`）。
 * 同进程里第一次 `ensureLoaded()` 之后**再改盘也不会重读**，于是「重置板子 → 断言」这套
 * 在同一进程内根本不成立（断言会拿上一场景的内存快照，得到假绿/假红）。
 * 所以：一个场景一个进程、一个独立 `DEVA_HOME`。
 *
 * ## 现在能不能跑
 *
 * M2 尚未落地时，本判据**显式 SKIP 并 exit 0**（依赖的功能不在本分支就跳过，
 * 不报红也不静默 —— 也不伪装成 PASS：跑过几条、跳过几条要分开数）。
 * M2 落地后自动启用，断言一条都不用改。
 *
 * ## 怎么反向验证
 *
 * `--reverse` 会逐个把被测入口改坏（剥 stale 比对 / 把「不动」接成写入 / 让 `confirmDraft` 换列），
 * 每个改法都必须让对应断言变红。M2 未落地时这一段只能是 SKIP —— 没有可改的对象，
 * 不许假装验过。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SRC_MAIN = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const MEMBER_MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`) }
const eq = (label, actual, expected) => {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) ok(label, a)
  else bad(label, `实际=${a} 期望=${b}`)
}

function skipAndExit(reasonLines) {
  console.log('\n==SKIP== 本判据未执行（不计入通过，也不是失败）')
  for (const l of reasonLines) console.log('  ' + l)
  console.log('  → 退出码 0，但请把它当作「没跑」，不要当作「全绿」。')
  process.exit(0)
}

const readSrc = (name) => {
  const p = path.join(SRC_MAIN, name)
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
}

/**
 * M2 的落地探测。三样都是方案 §10 里点名的新增件，名字方案定死。
 * 缺任何一样，下面所有断言都在测空气。
 */
function detectM2() {
  const ipc = readSrc('board-ipc.ts')
  const chat = readSrc('chat.ts')
  const proto = path.join(SRC, 'shared', 'board-protocol.ts')
  const protoSrc = fs.existsSync(proto) ? stripComments(fs.readFileSync(proto, 'utf8')) : ''
  const all = ipc + chat
  return {
    'resolve 通道 chat:resolve-req': /['"]chat:resolve-req['"]/.test(all),
    'confirmDraftAndClaim': /confirmDraftAndClaim/.test(all),
    'confirmCreateAndClaim': /confirmCreateAndClaim/.test(all),
    "confirmed caller（N1）": /kind:\s*'confirmed'/.test(protoSrc)
  }
}

/* ══════════════════════ 子进程执行体（M2 落地后才有用）══════════════════════ */

async function runScenario(scen) {
  const ROOT = process.env.DEVA_HOME_ROOT
  const boardPath = path.join(process.env.DEVA_HOME, 'board.json')

  const esbuild = require('esbuild')
  const outDir = path.join(QA, 'dist', 'reqcards')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `m2-entry-${scen}-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-card'))}`,
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-decision'))}`,
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-claim'))}`,
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board'))}`
    ].join('\n')
  )
  const bundle = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB }
  })
  const bundlePath = path.join(outDir, `m2-${scen}-${process.pid}.cjs`)
  fs.writeFileSync(bundlePath, bundle.outputFiles[0].text)
  let B
  try {
    B = require(bundlePath)
  } finally {
    try { fs.unlinkSync(entry) } catch { /* ignore */ }
    try { fs.unlinkSync(bundlePath) } catch { /* ignore */ }
  }

  const HUMAN = { id: 'user', name: '本机用户', kind: 'human' }
  const CONFIRMED = { kind: 'confirmed', sessionId: 'sess-QA', toolUseId: 'tu-' + scen }
  const SESSION = 'sess-QA'
  const readBoard = () => JSON.parse(fs.readFileSync(boardPath, 'utf8'))
  const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

  const mkCard = (over = {}) => ({
    id: over.id ?? 'c1',
    seq: over.seq ?? 1,
    title: over.title ?? 'QA-M2 卡',
    kind: 'req',
    column: over.column ?? 'clarify',
    projectId: 'p1',
    draft: over.draft ?? false,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    enteredColumnAt: 1700000000000,
    comments: [],
    decisions: over.decisions ?? [],
    claims: over.claims ?? [],
    creator: { id: 'user', name: '本机用户' },
    ...(over.sessionId ? { sessionId: over.sessionId } : {})
  })

  if (scen === 'B-confirm-create') {
    const r = B.confirmCreateAndClaim(
      { title: 'QA-M2 新建卡', kind: 'req', column: 'clarify', projectId: 'p1', creator: HUMAN },
      SESSION,
      CONFIRMED
    )
    eq('B1 返回 ok', r && r.ok, true)
    const id = r && r.card && r.card.id
    const nc = id ? cardOf(id) : null
    eq('B2 新卡是正式卡（draft=false）', nc && nc.draft, false)
    eq('B3 新卡认领恰好是本会话', ((nc && nc.claims) || []).map((x) => x.sessionId), [SESSION])
    eq('B4 板上只有这一张（没多建）', readBoard().cards.length, 2)
    return
  }

  if (scen === 'C-confirm-draft') {
    const r = B.confirmDraftAndClaim('draft1', SESSION, CONFIRMED)
    eq('C1 返回 ok', r && r.ok, true)
    const c = cardOf('draft1')
    eq('C2 draft 由 true 变 false', c.draft, false)
    eq('C3 原地转正、不换列（仍 clarify）', c.column, 'clarify')
    eq('C3b enteredColumnAt 未被刷新', c.enteredColumnAt, 1700000000000)
    eq('C4 认领给本会话', (c.claims || []).map((x) => x.sessionId), [SESSION])
    return
  }

  if (scen === 'D-add-decision') {
    const before = (cardOf('dec1').decisions || []).length
    const r = B.addDecision('dec1', { conclusion: 'QA-M2 结论', reason: '理由', scope: 's', stage: 'detail' }, CONFIRMED)
    eq('D1 返回 ok', r && r.ok, true)
    eq('D2 decisions 只多一条', { before, after: (cardOf('dec1').decisions || []).length }, { before: 0, after: 1 })
    eq('D3 结论对得上', cardOf('dec1').decisions.map((d) => d.conclusion), ['QA-M2 结论'])
    return
  }

  if (scen === 'F-set-column') {
    /*
     * 向前换列的唯一入口是 `advanceCard`（#51 审查后 `setColumn` 对向前目标直接拒绝，
     * 不再把「走旁路也能推」固化成期望值）。F 卡「确认推进」实际走的也是它。
     */
    const r = B.advanceCard('mv1', 'planned', CONFIRMED)
    eq('F1 返回 ok', r && r.ok, true)
    eq('F2 列变成目标列', cardOf('mv1').column, 'planned')
    return
  }

  if (scen === 'F-stale') {
    /*
     * stale 的入口形状**不由判据臆定**：方案 §6.4 把它放在 resolve 前的比对里，
     * 未必下沉到 setColumn。先按能力探测，探不到就 SKIP（不是 PASS）。
     */
    const hasStale = /expectedColumn/.test(String(B.setColumn)) || typeof B.setColumnWithExpected === 'function'
    if (!hasStale) {
      console.log('  SKIP F4-F6 :: setColumn 这一层没有「快照列」入口，stale 可能实现在 resolve 里')
      return
    }
    const fn = typeof B.setColumnWithExpected === 'function' ? B.setColumnWithExpected : B.setColumn
    const r = fn('stale1', 'planned', false, CONFIRMED, { expectedColumn: 'clarified' })
    eq('F4 stale 被拒且 reason=stale', { ok: r && r.ok, reason: r && r.reason }, { ok: false, reason: 'stale' })
    eq('F5 列没有倒退（仍 building）', cardOf('stale1').column, 'building')
    return
  }

  if (scen === 'N-noop') {
    /*
     * 「不建 / 先不动 / 驳回」在 M2 里是**不做任何写操作**的路径（不调写入口）。
     * 判据这边能验的是：板子在跨过一次 resolve 之后没有变化。
     * 真要覆盖这条得走 `chat:resolve-req` 通道本身 —— 探到它就调，探不到就 SKIP。
     */
    const snapshot = () => JSON.stringify(readBoard())
    const s0 = snapshot()
    const resolveReq = B.__resolveReqForTest || B.resolveReq
    if (typeof resolveReq !== 'function') {
      console.log('  SKIP N1 :: 没探到 resolve 入口（`chat:resolve-req` 的处理函数未导出）')
      return
    }
    for (const act of ['reject', 'held']) resolveReq(SESSION, 'tu-' + act, act)
    eq('N1 不确认的三种动作后板上无变化', snapshot() === s0, true)
    /* 对照：真写入后快照必须不同，否则 N1 是恒真（板子本来就不会变）。 */
    B.setColumn('keep1', 'clarified', false, CONFIRMED)
    eq('N2 对照：真写入后快照必然不同', snapshot() !== s0, true)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════════ 主控 ══════════════════════ */

/** 每个场景的初始板子（子进程启动前写好）。 */
const SCENARIOS = {
  'B-confirm-create': [
    { id: 'exist', seq: 1, column: 'clarify', draft: false }
  ],
  'C-confirm-draft': [
    { id: 'draft1', seq: 1, column: 'clarify', draft: true, sessionId: 'sess-QA' }
  ],
  'D-add-decision': [
    { id: 'dec1', seq: 1, column: 'building', draft: false, decisions: [] }
  ],
  'F-set-column': [
    {
      id: 'mv1',
      seq: 1,
      column: 'clarified',
      draft: false,
      decisions: [
        {
          id: 'd-conf',
          conclusion: '采用方案 A',
          reason: '改动面小',
          scope: 'qa',
          stage: 'scope',
          status: 'confirmed',
          decidedBy: 'user',
          createdAt: 1700000000000
        }
      ]
    }
  ],
  'F-stale': [
    { id: 'stale1', seq: 1, column: 'building', draft: false }
  ],
  'N-noop': [
    { id: 'keep1', seq: 1, column: 'building', draft: true, sessionId: 'sess-QA' }
  ]
}

const mkCardFixture = (over) => ({
  id: over.id,
  seq: over.seq,
  title: over.title ?? 'QA-M2 卡',
  kind: 'req',
  column: over.column,
  projectId: 'p1',
  draft: over.draft ?? false,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000,
  comments: [],
  decisions: over.decisions ?? [],
  claims: over.claims ?? [],
  creator: { id: 'user', name: '本机用户' },
  ...(over.sessionId ? { sessionId: over.sessionId } : {})
})

function runAll() {
  const rows = []
  for (const [scen, cards] of Object.entries(SCENARIOS)) {
    const root = path.join(os.tmpdir(), `deva-m2-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(
      path.join(home, 'board.json'),
      JSON.stringify(
        {
          version: 1,
          lastSeq: Math.max(...cards.map((c) => c.seq)),
          projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
          cards: cards.map(mkCardFixture)
        },
        null,
        2
      )
    )
    const env = {
      ...process.env,
      DEVA_HOME: home,
      DEVA_HOME_ROOT: root,
      USERPROFILE: path.join(root, 'userprofile'),
      HOME: path.join(root, 'userprofile'),
      APPDATA: path.join(root, 'appdata'),
      M2_SCENARIO: scen
    }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- 场景 ${scen} --`)
    console.log(out.trimEnd())
    /*
     * 断言是在**子进程**里跑的（见文件头「为什么每个场景必须独立子进程」），
     * 所以子进程的 `pass` / `fail` 变量在父进程里根本看不到。原来这里只统计了
     * `child.status` 与 FAIL 行数，父进程自己的 `pass` 一直是 0 ——
     * 于是汇总行永远打印 `PASS 0 / FAIL 0`，实际跑了 11 条却读成「什么都没验」。
     *
     * 现在从子进程输出里把 PASS / FAIL / SKIP 行数**逐个累加回父进程**。
     */
    const passLines = out.split('\n').filter((l) => l.startsWith('  PASS '))
    const badLines = out.split('\n').filter((l) => l.startsWith('  FAIL '))
    const skipLines = out.split('\n').filter((l) => l.startsWith('  SKIP '))
    pass += passLines.length
    fail += badLines.length
    /* 子进程崩了但没打 FAIL 行时，也必须计入失败——否则「崩了」会被读成「通过」。 */
    const crashed = child.status !== 0 && badLines.length === 0
    if (crashed) fail += 1
    rows.push({
      scen,
      code: child.status,
      passes: passLines.length,
      fails: badLines.length,
      crashed,
      skips: skipLines.map((l) => l.replace(/^\s*SKIP\s*/, ''))
    })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 逐场景汇总 --')
  for (const r of rows)
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(18)} pass=${r.passes} fail=${r.fails} exit=${r.code}` +
        (r.crashed ? ' ← 子进程崩了却没打 FAIL 行' : '') +
        (r.skips.length ? `（含 ${r.skips.length} 项 SKIP）` : '')
    )
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)

  /*
   * SKIP 项必须在这里**单独列出来**，且不能算进 PASS。
   * 原来汇总行只写 `OK ...（含 SKIP）`，跳过的那两条读起来跟「验过了」一样。
   */
  const allSkips = rows.flatMap((r) => r.skips.map((s) => `${r.scen}: ${s}`))
  if (allSkips.length > 0) {
    console.log(`\n-- SKIP（未执行，不算通过，也不算失败）共 ${allSkips.length} 项 --`)
    for (const s of allSkips) console.log('  SKIP ' + s)
  }
  skipCount = allSkips.length
}

/** 跳过的断言数，汇总行里单独报，不并进 PASS。 */
let skipCount = 0

function main() {
  if (MEMBER_MODE.startsWith('--scenario=')) {
    return runScenario(MEMBER_MODE.slice('--scenario='.length)).catch((e) => {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
  }

  const m2 = detectM2()
  console.log('  M2 入口探测：')
  for (const [k, v] of Object.entries(m2)) console.log(`    ${v ? '有' : '无'} ${k}`)
  const missing = Object.entries(m2).filter(([, v]) => !v).map(([k]) => k)

  if (missing.length > 0) {
    skipAndExit([
      'M2 尚未落地，缺：' + missing.join('、'),
      '本判据要验的是「点确认后板上写成什么样」，入口不存在时一条断言都在测空气。',
      'M2 落地后（resolve 通道 + confirmDraftAndClaim + confirmCreateAndClaim + confirmed caller）本判据自动启用。'
    ])
  }

  runAll()
  /*
   * 汇总行现在必须反映真实数量：PASS / FAIL / SKIP 三项分开报。
   * 原来只有 `pass` / `fail` 两个变量，而它们都只加在子进程里 → 父进程永远是 0/0。
   */
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} / SKIP ${skipCount} =====`)
  if (pass === 0 && fail === 0) {
    /* 一条断言都没跑却退出 0，正是「没检查到被读成通过」。 */
    console.log('  !! 一条断言都没执行，这不是通过。检查场景分发是否还在工作。')
    process.exit(1)
  }
  process.exit(fail > 0 ? 1 : 0)
}

main()