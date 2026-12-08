#!/usr/bin/env node
/**
 * 回合收尾「留痕缺口」差集提醒（#35 · S4）判据。
 *
 * ## 要回答什么
 *
 * 用户原话：「现在是全靠用户提醒，不然看板进度没人管，所有留痕除了提交外没人落实。」
 * 所以回合结束时要把「这一轮碰过、但留痕还缺」的卡报回给模型——**难点不在报，在别刷屏**：
 *
 *  ① 缺决策的卡被碰 → 回合结束后队列里出现一条提醒，且点出了卡号和缺什么
 *  ② 同轮再碰同一张卡、缺口没变 → **不再提醒**（指纹去重）
 *  ③ 把决策补上后缺口集变空 → 再碰一次**不提醒**（齐备的卡永远不进提醒）
 *  ④ 碰 5 张缺痕卡 → 只点名 3 张 + 一行「另有 2 张」
 *  ⑤ 同一张卡提醒到第 4 次 → 静默（`GAP_NOTICE_MAX_PER_CARD`）
 *  ⑥ 父卡（有子卡）即便缺口字段全空也不提醒；`wake:false`（不打断、不额外起一轮）
 *
 * ## 为什么在这里用 `executeTool` 真跑工具
 *
 * ①②④⑥ 的登记点在 `executeTool` 的公共路径上（所有 `board_*` 调用都过它），只有真跑一遍才
 * 验得到「登记有没有漏」；用打的桩替身会把要验的那一层替掉。工具是本机纯逻辑（不发请求）。
 *
 * 每个场景一个子进程：`board-store` 是模块级懒加载（`let loaded`），同进程改盘不重读。
 *
 * ## 反向（`--break=a|b|c`，esbuild onLoad 在内存里改 `tools.ts`，磁盘一字不动）
 *  a. 删掉指纹去重 → ② 红
 *  b. 改成「总是提醒」（不看指纹） → ②③ 红
 *  c. 删掉每轮上限 → ④ 红
 *
 * 用法：node .deva/qa/check-turn-gap-notice.cjs [--break=a|b|c]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
/* 参数：`--scenario=xxx` 单跑一个场景；`--break=a|b|c` 注入错误实现跑全部。
   ⚠️ `runAll` 会把 `--scenario=` 转发给子进程，所以「当前是单跑还是全跑」必须由 `--scenario=`
   这个前缀判断（下面 `main` 那段），不能靠 `argv[2]` 是不是空。
   BREAK 单独拎出来：它可能出现在第 2 位（`--break=a`）也可能在转发后的第 3 位。
   注入清单：a/b 不看指纹（→ T6 红）、c 去掉每轮上限（→ T8/T9 红）、d 去掉同卡上限（→ T11 红）、
   e 不剔父卡（→ T12 红）、f 齐备也带缺口段（→ T13 红）、g 回执不剔父卡（→ T12 红）。 */
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (n, a, e) => {
  const A = JSON.stringify(a), E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}

const DAY = 86400000
/* `now` 固定：刻意取「7 天前」，这样「活动时间推到 30 天前」的变体一定够得到 `stale`
   （若与实际运行时刻同一毫秒，日界会把 30 天差算成 29 天，稳定的边界陷阱）。 */
const NOW = Date.now() - 7 * 86400000
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA 缺口卡', kind: o.kind ?? 'req',
  column: o.column ?? 'building', projectId: 'p1', draft: o.draft ?? false,
  createdAt: Date.now() - 3 * DAY, updatedAt: Date.now() - DAY,
  enteredColumnAt: Date.now() - DAY,
  comments: [], decisions: [], claims: [], creator: { id: 'user', name: '本机用户' },
  ...(o.verifications ? { verifications: o.verifications } : {}),
  ...(o.commits ? { commits: o.commits } : {}),
  ...(o.milestones ? { milestones: o.milestones } : {}),
  ...(o.decisions ? { decisions: o.decisions } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {})
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
}

/** 齐备：五样都有（这样父卡以外的卡不该有缺口）。 */
const FULL = {
  decisions: [{ id: 'd0', conclusion: '定了', reason: '因为 X', scope: 'main', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: Date.now() - DAY }],
  verifications: [{ id: 'v0', title: '用例', category: 'positive', result: 'pass', createdAt: Date.now() - DAY, runs: [] }],
  commits: [{ sha: 'abcdef1234', message: 'feat: x', at: Date.now() - DAY }],
  milestones: [{ id: 'm0', at: Date.now() - DAY, stage: 'build', title: '推进到实现中' }]
}


async function buildTools() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'turn-gap')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const outFile = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { pendingNotices } from ${JSON.stringify(path.join(SRC_MAIN, 'background-tasks'))}\n` +
      /* board-store 的懒加载缓存要能从外面清掉（同进程换盘）。 */
      `export { cache as boardCache } from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}\n`
  )
  const breakPlugin = {
    name: 'break-gaps',
    setup(build) {
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'a' || BREAK === 'b') {
          /* a / b 都是「不看指纹」：a 只删去重那行（后面的判断自己也会退化成总提醒），b 显式清空指纹表。 */
          src = src.replace("if (print === (prints.get(id) ?? '')) continue", '')
        }
        if (BREAK === 'b') {
          src = src.replace('prints.set(id, print)', '')
        }
        if (BREAK === 'd') {
          /* d：去掉「同卡最多提醒 3 次」的计数闸门 → 每轮都提醒，第 4 次照提醒。 */
          src = src.replace('if ((counts.get(id) ?? 0) >= GAP_NOTICE_MAX_PER_CARD) continue', '')
        }
        if (BREAK === 'e') {
          /* e：不再剔父卡 → 父卡（它的账本该记在子卡上）也会被提醒。 */
          src = src.replace('if (allCards().some((c) => c.parentId === card.id)) return []', '')
        }
        if (BREAK === 'f') {
          /* f：缺口段不再判「有没有缺口」→ 齐备的卡也会带上空的「留痕缺口」段。 */
          src = src.replace("if (!gaps.length) return ''", '')
        }
        if (BREAK === 'g') {
          /* g：`gapTail` 不再剔父卡 → 父卡的回执里也带缺口段。 */
          src = src.replace("if (allCards().some((c) => c.parentId === card.id)) return []", '')
        }
        if (BREAK === 'c') {
          const at = src.indexOf('const shown = fresh.slice(0, GAP_NOTICE_MAX_PER_TURN)')
          const end = src.indexOf('\n', at)
          src = src.slice(0, at) + 'const shown = fresh' + src.slice(end)
          src = src.replace('const rest = fresh.length - shown.length', 'const rest = 0')
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB },
    plugins: BREAK ? [breakPlugin] : []
  })
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(outFile)
  try { fs.unlinkSync(outFile) } catch { /* ignore */ }
  return mod
}

const ctx = { sessionId: 'sess-QA', personaId: 'qa', workspaceRoot: null, memoryScopeRoot: null, signal: undefined }

async function runScenario(scen) {
  const T = await buildTools()
  const executeTool = T.executeTool
  const queueOf = () => (T.pendingNotices.get('sess-QA') ?? []).map((n) => n.body).join('\n')
  const dropQueue = () => T.pendingNotices.delete('sess-QA')
  /* 每次换盘都要清 store 缓存：它按 DEVA_HOME 懒加载一次，不清就读不到新写的 board.json。 */
  const reload = () => {
    /* 清 `cache` 不只是为了「重读」——`ensureLoaded` 的阶段二会跑 `alignChildDraft()`
       （子卡草稿跟随父卡，幂等、能写盘）。**同一进程里让它读第二次，它会撞在事务快照上**，
       盘上明明是对的、`cache` 却拿不到卡。所以每个用例只在「第一次碰这张盘之前」reload 一次，
       中途换盘一律直接改 `cache` 里的那张卡（写的还是同一份 board.json）。 */
    T.boardCache.loaded = false
    T.boardCache.clear()
  }

  if (scen === 'first-notice') {
    /* ① 缺决策的卡被碰过一次 → 回合结束入队一条提醒，点出卡号与缺什么。 */
    writeHome([mkCard({ id: 'c1', seq: 1 })]); reload()
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    const body = queueOf()
    eq('T1 缺决策的卡被碰后入队一条提醒', body.length > 0, true)
    if (!body.includes('还没有决策')) console.log('    正文：' + JSON.stringify(body))
    eq('T2 提醒点出卡号', body.includes('#1'), true)
    eq('T3 提醒点出缺什么（还没有决策）', body.includes('还没有任何决策'), true)
    const n = (T.pendingNotices.get('sess-QA') ?? [])[0]
    eq('T4 wake:false（不打断、不额外起一轮）', n && n.wake, false)
    return
  }

  if (scen === 'fingerprint') {
    /* ② 缺口没变 → 不再提醒。 */
    writeHome([mkCard({ id: 'c1', seq: 1 })]); reload()
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    eq('T5 第一次提醒（基线）', queueOf().includes('还没有任何决策'), true)
    dropQueue()
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    eq('T6 同一张卡缺口没变 → 不再提醒', queueOf(), '')
    return
  }

  if (scen === 'fixed') {
    /* ③ 补上决策后缺口集变空 → 不提醒。 */
    writeHome([mkCard({ id: 'c1', seq: 1 })]); reload()
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    dropQueue()
    /* 补上决策（直接在盘上补，等价于模型调 board_propose_decision）。 */
    const b = readBoard()
    b.cards[0].decisions = FULL.decisions
    fs.writeFileSync(boardPath(), JSON.stringify(b, null, 2))
    reload()
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    eq('T7 缺口补完后再碰一次 → 不提醒', queueOf(), '')
    return
  }

  if (scen === 'cap-per-turn') {
    /* ④ 碰 5 张缺痕卡 → 只点名 3 张 + 一行「另有 2 张」。 */
    writeHome([1, 2, 3, 4, 5].map((i) => mkCard({ id: `c${i}`, seq: i, title: `卡 ${i}` }))); reload()
    for (let i = 1; i <= 5; i++) await executeTool('board_get', { cardId: `c${i}` }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    const body = queueOf()
    const named = ['#1', '#2', '#3', '#4', '#5'].filter((s) => body.includes(s))
    eq('T8 每轮最多点名 3 张', named.length, 3)
    eq('T9 其余合并成一行「另有 2 张」', body.includes('另有 2 张卡也缺留痕'), true)
    return
  }

  if (scen === 'cap-per-card') {
    /*
     * ⑤ 同一张卡提醒到第 4 次 → 静默。
     *
     * 每次都得让**缺口集合真的变一次**（否则会被指纹挡住，验到的是去重不是上限）：
     * 缺决策 → 加 `stale`（活动时间推到 30 天前） → 加 `no-verification`（挂一条提交）。
     * **不用结项**制造 `no-commit`：`getCard` 取不到已结项的卡，`flushTurnGapNotices` 会当它不存在。
     *
     * 三种变体都**直接改 `cache` 里那张卡**并随写盘落下去（见下面 `reload` 的注释：同进程
     * 只读一次盘，之后再读会撞事务快照）。改的就是 `board.json` 里那份，别在脚本里另养一份状态。
     */
    writeHome([mkCard({ id: 'c1', seq: 1 })]); reload()
    /* 先碰一次把卡装进 `cache`（`ensureLoaded` 是一次性的，之后就只认这份内存态）。 */
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    dropQueue()
    const card = () => T.boardCache.get('c1')
    const variants = [
      () => {},
      () => { card().updatedAt = NOW - 30 * DAY },
      () => { card().commits = FULL.commits }
    ]
    let notices = 0
    for (const mutate of variants) {
      mutate()
      fs.writeFileSync(
        boardPath(),
        JSON.stringify({ ...readBoard(), cards: [...T.boardCache.values()] }, null, 2)
      )
      await executeTool('board_get', { cardId: 'c1' }, ctx)
      T.flushTurnGapNotices('sess-QA', NOW)
      if (queueOf()) notices++
      dropQueue()
    }
    eq('T10 前三次都提醒了（基线）', notices, 3)
    /* 第 4 次：缺口集合再变一次（退回待澄清 → 多一条 `column-mismatch`），但同卡计数已到上限。 */
    T.boardCache.get('c1').column = 'clarify'
    fs.writeFileSync(
      boardPath(),
      JSON.stringify({ ...readBoard(), cards: [...T.boardCache.values()] }, null, 2)
    )
    await executeTool('board_get', { cardId: 'c1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    eq('T11 第 4 次静默（同卡上限 3 次）', queueOf(), '')
    return
  }

  if (scen === 'parent-and-ready') {
    /* ⑥ 父卡不提醒；齐备的卡不提醒。 */
    writeHome([
      mkCard({ id: 'p1', seq: 1, title: '父卡' }),
      mkCard({ id: 'k1', seq: 2, title: '子卡', parentId: 'p1' }),
      mkCard({ id: 'r1', seq: 3, title: '齐备卡', ...FULL })
    ]); reload()
    const parentGet = await executeTool('board_get', { cardId: 'p1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    /* 两处都得剔：回执里的「留痕缺口」段，以及回合收尾的提醒。只管一处，父卡就会被催着
       去补一份本来该记在子卡上的账。 */
    eq('T12 父卡不提醒（回执与提醒都不提它的缺口）', [
      String(parentGet.content).includes('留痕缺口'),
      queueOf()
    ], [false, ''])
    dropQueue()
    await executeTool('board_get', { cardId: 'r1' }, ctx)
    T.flushTurnGapNotices('sess-QA', NOW)
    eq('T13 齐备的卡不提醒', queueOf(), '')
    /* 再碰一次齐备卡：确认它的回执里也不带「留痕缺口」段——齐备的卡连一句都不该多，
       否则每次 board_get 都白背一段标题，挤的是模型的上下文。 */
    const ready = await executeTool('board_get', { cardId: 'r1' }, ctx)
    eq('T14 齐备的卡回执不带缺口段', String(ready.content).includes('留痕缺口'), false)
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['first-notice', 'fingerprint', 'fixed', 'cap-per-turn', 'cap-per-card', 'parent-and-ready']

/* 每种注入对应着它必须打红的那几条。`--break` 跑完逐条核对，一处没打红就说明那条断言是假绿的。 */
const BREAKS = {
  /* a / b：不看指纹 → 同卡同缺口反复提醒。 */
  a: ['T6'],
  b: ['T6'],
  /* c：去掉每轮 3 张的上限。 */
  c: ['T8', 'T9'],
  /* d：去掉同卡 3 次的上限。 */
  d: ['T11'],
  /* e：回合收尾不再剔父卡。 */
  e: ['T12'],
  /* f：缺口段不再判空。 */
  f: ['T14'],
  /* g：回执里的缺口段不再剔父卡。 */
  g: ['T12']
}

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-gap-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app')
    }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const args = [__filename, `--scenario=${scen}`]
    if (BREAK) args.push(`--break=${BREAK}`)
    const child = spawnSync(process.execPath, args, { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const broke = [...out.matchAll(/  FAIL (T\d+) /g)].map((m) => m[1])
    rows.push({ scen, code: child.status, fails, broke })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)

  if (!BREAK) {
    process.exit(failed.length > 0 ? 1 : 0)
  }
  /* 反向验证：注入的每种错误实现都必须打红指定的那条断言。只跑注入、不核对「红的是哪条」，
     等于什么都没验——很多断言会在无关的注入下一起变红，红的其实不是它该守的那个点。 */
  const red = new Set(rows.flatMap((r) => r.broke ?? []))
  const want = BREAKS[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAKS).join(' / ')}）`)
    process.exit(1)
  }
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

const SCEN = (process.argv.find((a) => a.startsWith('--scenario=')) ?? '').slice('--scenario='.length)
if (SCEN) {
  runScenario(SCEN).catch((e) => {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll()
}
