#!/usr/bin/env node
/**
 * #216 `board_propose_create` 的 `description` 参数不再是死声明 —— 判据。
 *
 * ## 为什么要有
 *
 * `tools.ts` 的 `board_propose_create` 在 schema 里声明了 `description`（「描述正文（Markdown，可选）」），
 * 但 `runBoardProposeCreate` 不读 `a.description`、`seedForCreate` 也不带它 → 模型传了描述静默丢。
 * 两条路选一（卡面约束）：让 handler 读 `a.description` 带进种子、确认建卡时写进卡；或把参数删掉。
 * 已定方向是前者（参数已向模型承诺能写描述）。
 *
 * ## 断言（逐行 `PASS/FAIL <id> <label> :: detail`）
 *
 *   S1  `board_propose_create` 的 schema 仍声明 `description`（不是把参数删掉那条路）
 *   P1  传了 `description` → 返回的 `reqproposal` 种子带这个值
 *   P2  不传 `description` → 种子里**没有** `description` 键（不是 undefined / 空串）
 *   P3  `description` 只有空白 → 同样不带键（空白不算描述）
 *   E1  提议种子 → 确认建卡（入参不再带描述）→ 新卡 `description` 等于提议时的描述
 *   E2  不传 `description` → 确认建卡后新卡没有 `description`（也不是 "undefined" 字符串）
 *   C1  确认时用户改了描述（payload.description）→ 以用户改的为准（盖过种子）
 *   C2  老边车：种子里没有 `description`（旧数据）→ 回落工具入参的描述
 *   D1  重开重建（chat-display）：块描述优先读种子，种子里没有才回落入参
 *
 * ## 反向注入
 *
 *   `--break=no-read`  `tools.ts` 的 handler 不再把 `a.description` 传进 `seedForCreate` → P1 / E1 红
 *   `--break=no-seed-use`  `req-resolve.ts` 确认时不读 `seed.description` → E1 红（C1 走 payload 分支，不受影响）
 *   `--break=no-display`   `chat-display.ts` 重建不读种子描述 → D1a 红
 *
 * ## 用法
 *
 *   node .deva/qa/check-board-propose-create-desc.cjs
 *   node .deva/qa/check-board-propose-create-desc.cjs --break=no-read
 * 退出码：0 通过；1 有失败 / 反向注入没变色。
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
const MODE = process.argv[2] || ''
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) ||
  process.env.QA_BREAK ||
  ''

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const eq = (l, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`)
}

const SESSION = 'sess-propose-desc'
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const sessionPath = () => path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))

function writeHome(session, cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    boardPath(),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
        projects: [{ id: 'p1', name: 'QA 项目', createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
  if (session) fs.writeFileSync(sessionPath(), JSON.stringify(session, null, 2))
}

const mkCard = (o) => ({
  id: o.id,
  seq: o.seq ?? 1,
  title: o.title,
  kind: o.kind ?? 'req',
  column: o.column ?? 'clarify',
  projectId: o.projectId ?? 'p1',
  draft: o.draft ?? false,
  createdAt: 1,
  updatedAt: 1,
  enteredColumnAt: 1,
  comments: [],
  decisions: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' }
})

/** 会话夹具：一条 assistant 的 tool_use（入参）+ 指定 reqproposals 边车。 */
function sessionFixture(toolUseId, toolInput, seed) {
  const full = {
    id: SESSION,
    title: 'QA 会话',
    createdAt: 1,
    updatedAt: 1,
    messages: [
      { role: 'user', content: '做一下' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '好的' }, { type: 'tool_use', id: toolUseId, name: 'board_propose_create', input: toolInput }]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId, content: '已提议', isError: false }] }
    ]
  }
  return seed ? { ...full, reqproposals: { [toolUseId]: { status: 'pending', seed } } } : full
}

const BREAK_EDITS = {
  'no-read': {
    /* 必须带 `services/` 前缀：`/tools\.ts$/` 会同时匹配 `memory-tools.ts`（esbuild 先加载它，
       锚点在那里面命中 0 次 → 插件直接抛错）。 */
    file: /services[\\/]tools\.ts$/,
    /* 锚点必须唯一：同一行 `...(typeof a.description ...)` 在 tools.ts 里出现两次（board_create 与
       runBoardProposeCreate），只写那一行会误改 board_create。带上前面的 `sessionTitle,` 才只在
       提议建卡这一处命中（buildBundle 里的插件会校验锚点恰好命中 1 次）。 */
    from:
      "    sessionTitle,\n    ...(typeof a.description === 'string' ? { description: a.description } : {}),",
    to: '    sessionTitle,'
  },
  'no-seed-use': {
    file: /services[\\/]req-resolve\.ts$/,
    from: "      : typeof seed.description === 'string'\n        ? seed.description\n        : typeof input.description === 'string'",
    to: '      : typeof input.description === \'string\''
  },
  'no-display': {
    file: /services[\\/]chat-display\.ts$/,
    from: "desc: typeof seed.description === 'string' ? seed.description : str(a.description),",
    to: 'desc: str(a.description),'
  }
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'propose-create-desc')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as T from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}`,
      `export * as R from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}`,
      `export * as D from ${JSON.stringify(path.join(SRC_MAIN, 'chat-display'))}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const spec = BREAK_EDITS[BREAK]
    if (!spec) throw new Error('未知 QA_BREAK=' + BREAK)
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: spec.file }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const hits = src.split(spec.from).length - 1
          if (hits !== 1)
            throw new Error(
              `QA_BREAK=${BREAK} 的锚点命中 ${hits} 次（要求恰好 1 次）：${spec.from.slice(0, 80)}`
            )
          src = src.replace(spec.from, spec.to)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  return mod
}

async function runScenario(scen) {
  const M = await buildBundle()

  if (scen === 'schema') {
    const spec = M.T.toolSpecs.find((t) => t.name === 'board_propose_create')
    const d = spec?.inputSchema?.properties?.description
    ok('S1 board_propose_create 的 schema 仍声明 description（走「让 handler 读它」那条路，不是删参数）', !!d, d ? JSON.stringify(d).slice(0, 120) : 'none')
    return
  }

  if (scen === 'propose') {
    writeHome(null, [])
    const ctx = { sessionId: undefined, personaId: 'qa', workspaceRoot: null }
    const r1 = await M.T.executeTool('board_propose_create', { title: '探针卡', description: 'AI 写的描述', kind: 'req', project: 'p1' }, ctx)
    eq('P1 传了 description → reqproposal.description 带这个值', r1.reqproposal && r1.reqproposal.description, 'AI 写的描述')
    const r2 = await M.T.executeTool('board_propose_create', { title: '无描述卡', kind: 'req', project: 'p1' }, ctx)
    eq('P2 不传 description → 种子里没有 description 键', r2.reqproposal && Object.prototype.hasOwnProperty.call(r2.reqproposal, 'description'), false)
    const r3 = await M.T.executeTool('board_propose_create', { title: '空白描述卡', description: '   ', kind: 'req', project: 'p1' }, ctx)
    eq('P3 description 只有空白 → 同样不带键', r3.reqproposal && Object.prototype.hasOwnProperty.call(r3.reqproposal, 'description'), false)
    return
  }

  if (scen === 'e2e') {
    writeHome(null, [])
    const ctx = { sessionId: undefined, personaId: 'qa', workspaceRoot: null }
    const r = await M.T.executeTool('board_propose_create', { title: '端到端卡', description: '端到端的描述', kind: 'req', project: 'p1' }, ctx)
    const seed = r.reqproposal
    if (!seed) return bad('E1 提议未产出种子', JSON.stringify(r).slice(0, 200))
    /*
     * 把会话写成「入参不再带描述」：验证确认建卡真的从**种子**拿描述，而不是又从 tool_use 入参读一遍
     * （那样「种子没带描述」的缺陷会被入参回落盖住，判据就测不出来了）。
     */
    writeHome(
      sessionFixture('tu-e2e', { title: '端到端卡', kind: 'req' }, seed),
      []
    )
    const res = M.R.resolveReq(SESSION, 'tu-e2e', 'create')
    eq('E0 确认建卡成功', { ok: res.ok, error: res.error }, { ok: true, error: undefined })
    const card = readBoard().cards.find((c) => c.title === '端到端卡')
    eq('E1 确认建卡后新卡 description = 提议时的描述', card && card.description, '端到端的描述')
    return
  }

  if (scen === 'e2e-empty') {
    writeHome(null, [])
    const ctx = { sessionId: undefined, personaId: 'qa', workspaceRoot: null }
    const r = await M.T.executeTool('board_propose_create', { title: '空描述卡', kind: 'req', project: 'p1' }, ctx)
    writeHome(sessionFixture('tu-empty', { title: '空描述卡', kind: 'req' }, r.reqproposal), [])
    const res = M.R.resolveReq(SESSION, 'tu-empty', 'create')
    eq('E2a 确认建卡成功', { ok: res.ok, error: res.error }, { ok: true, error: undefined })
    const card = readBoard().cards.find((c) => c.title === '空描述卡')
    eq('E2b 不传描述 → 新卡没有 description 字段（也不是 "undefined" 字符串）', card ? card.description : '(无卡)', undefined)
    return
  }

  if (scen === 'confirm-edit') {
    /* 用户在 B 卡上改了描述 → 以用户改的为准（盖过种子）。 */
    writeHome(
      sessionFixture('tu-edit', { title: '可编辑卡', kind: 'req' }, { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话', description: 'AI 原描述' }),
      []
    )
    const res = M.R.resolveReq(SESSION, 'tu-edit', 'create', { description: '用户改写的描述' })
    eq('C0 确认建卡成功', { ok: res.ok, error: res.error }, { ok: true, error: undefined })
    const card = readBoard().cards.find((c) => c.title === '可编辑卡')
    eq('C1 用户改过描述 → 新卡用用户改的（盖过种子）', card && card.description, '用户改写的描述')
    return
  }

  if (scen === 'confirm-legacy') {
    /* 老边车：种子里没有 description → 回落工具入参（向后兼容）。 */
    writeHome(
      sessionFixture('tu-old', { title: '老数据卡', kind: 'req', description: '入参里的描述' }, { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA 会话' }),
      []
    )
    const res = M.R.resolveReq(SESSION, 'tu-old', 'create')
    eq('C2a 确认建卡成功', { ok: res.ok, error: res.error }, { ok: true, error: undefined })
    const card = readBoard().cards.find((c) => c.title === '老数据卡')
    eq('C2 种子里没有 description → 回落工具入参的描述', card && card.description, '入参里的描述')
    return
  }

  if (scen === 'display') {
    const msgs = [
      { role: 'user', content: '帮我建个卡' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool_use', id: 'tu-d', name: 'board_propose_create', input: { title: '重建卡', description: '入参的描述', kind: 'req' } }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-d', content: '已提议', isError: false }] }
    ]
    const grab = (sources) => {
      let block = null
      for (const m of M.D.toDisplayMessages(msgs, sources)) if (Array.isArray(m.blocks)) for (const b of m.blocks) if (b.kind === 'reqcard') block = b
      return block
    }
    const withSeed = grab({ reqproposals: { 'tu-d': { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA', description: '种子里的描述' } } } })
    eq('D1a 重开重建：种子里有 description → 块描述用种子的（不是入参的）', withSeed && withSeed.desc, '种子里的描述')
    const noSeed = grab({ reqproposals: { 'tu-d': { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: 'QA' } } } })
    eq('D1b 老边车（种子无 description）→ 块描述回落入参', noSeed && noSeed.desc, '入参的描述')
    return
  }

  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['schema', 'propose', 'e2e', 'e2e-empty', 'confirm-edit', 'confirm-legacy', 'display']

const BREAK_WANT = {
  'no-read': ['P1', 'E1'],
  /* 只期望 E1：C1 走的是 payload.description 分支（`req-resolve.ts` 里 payload 优先），本来就不依赖
     `seed.description`，去掉种子回落也不会让 C1 变色——写进期望清单就是错把无关断言当影响面。 */
  'no-seed-use': ['E1'],
  'no-display': ['D1a']
}

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-pcd-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = { ...process.env, DEVA_HOME: home, USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app') }
    for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    if (BREAK) env.QA_BREAK = BREAK
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const reds = [...out.matchAll(/^\s+FAIL (\S+)/gm)].map((m) => m[1])
    rows.push({ scen, code: child.status, fails, reds })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)

  if (!BREAK) {
    console.log(`\n  ${rows.length} 个场景，${failed.length} 个失败`)
    process.exit(failed.length > 0 ? 1 : 0)
  }
  const want = BREAK_WANT[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
    process.exit(1)
  }
  const allReds = new Set(rows.flatMap((r) => r.reds))
  const missed = want.filter((id) => !allReds.has(id))
  for (const id of want) console.log(`  ${allReds.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll()
}
