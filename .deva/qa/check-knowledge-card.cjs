#!/usr/bin/env node
/**
 * 判据：#106 两种提议卡（H `reqknowledge` / I `reqresearch`）的种子、处置与重建。
 *
 * 锁这些事：
 *   1. 种子：`seedForKnowledge` 必带 title/body/tags/source，可选键（dupOf/baseVersion/itemId/supersedes）
 *      缺省时**不出现**；`seedForResearch` 带 query/found/gaps/queries/maxRounds；
 *   2. 确认入库（`accept`）→ 写 `~/.deva-plus/knowledge/items.json`、边车 `accepted`、回灌结果到 tool_result；
 *   3. 取消（`cancel`）→ 知识库零变化（不建文件）、边车 `rejected`；
 *   4. 幂等：已处置过的再点回 `bad-action`「已经处置过了」，不重复写；
 *   5. 乐观锁：`baseVersion` 与当前 `version` 不符 → `stale`（边车 `held` + error），旧内容不被覆盖；
 *   6. `items.json` 读不出来（`unreadable`）→ 拒写（`write-failed`）、文件一字节不变、卡留 `pending`；
 *   7. 联网确认卡：同意 → `accepted` 且回灌里带 `networkApproved: true`；取消 → `rejected` 且回灌写明未同意；
 *   8. 重建（`toDisplayMessages`）：两种卡从边车种子还原成 `reqknowledge` / `reqresearch` 块，终态映射正确
 *      （`held` + error → `stale`）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改源码）：
 *   - `accept-no-write`：`resolveKnowledge` 确认时不写盘（伪造成功结果）→ `accept-new` 场景红；
 *   - `stale-as-pending`：撞版本失败时不落 `held` → `stale-version` 场景红（重建不是 `stale`）；
 *   - `display-drops-source`：重建 H 卡时把来源写死成 manual → `display` 场景红。
 *
 * 用法：`node .deva/qa/check-knowledge-card.cjs [--break=<name>]`（退出码 0 = 全过）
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
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-card')
const BUNDLE = path.join(BUNDLE_DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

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
const yes = (l, cond, detail) => (cond ? ok(l, detail) : bad(l, detail))

const SESSION = 'sess-KC'
const itemsFile = () => path.join(process.env.DEVA_HOME, 'knowledge', 'items.json')
const sessionFile = () => path.join(process.env.DEVA_HOME, 'data', 'chats', SESSION + '.json')
const readItems = () => JSON.parse(fs.readFileSync(itemsFile(), 'utf8')).items

/** 会话文件：一条 assistant 的 tool_use + 一条 tool_result + reqproposals 边车。 */
function writeSession(toolUseId, name, input, proposal) {
  const session = {
    id: SESSION,
    title: 'QA 知识会话',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    messages: [
      { role: 'user', content: '记一条知识' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool_use', id: toolUseId, name, input }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', toolUseId, content: '已登记提议', isError: false }] }
    ],
    reqproposals: { [toolUseId]: proposal }
  }
  fs.mkdirSync(path.dirname(sessionFile()), { recursive: true })
  fs.writeFileSync(sessionFile(), JSON.stringify(session, null, 2))
  return session
}
const readSession = () => JSON.parse(fs.readFileSync(sessionFile(), 'utf8'))
const resultText = (toolUseId) => {
  const s = readSession()
  for (const m of s.messages) {
    if (!Array.isArray(m.content)) continue
    for (const p of m.content) if (p.type === 'tool_result' && p.toolUseId === toolUseId) return String(p.content ?? '')
  }
  return '(无)'
}
/** 重建后的块（按 kind 找）。 */
function rebuildBlocks(session) {
  const D = require(BUNDLE)
  const msgs = D.toDisplayMessages(session.messages, { reqproposals: session.reqproposals })
  const out = []
  for (const m of msgs) if (Array.isArray(m.blocks)) for (const b of m.blocks) out.push(b)
  return out
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'req-resolve'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'req-proposal'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'chat-display'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'knowledge'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        const patch = (filter, fn) =>
          b.onLoad({ filter }, (a) => {
            let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
            src = fn(src, a.path)
            return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        const must = (src, from, to) => {
          if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
          return src.replace(from, to)
        }
        if (BREAK === 'accept-no-write') {
          patch(/[\\/]req-resolve\.ts$/, (src) =>
            must(
              src,
              '  const r = commitKnowledgeWrite(seed)',
              "  const r: any = { ok: true, item: { title: seed.title, id: 'k_fake' } }"
            )
          )
        } else if (BREAK === 'stale-as-pending') {
          patch(/[\\/]req-resolve\.ts$/, (src) =>
            must(
              src,
              "      return fail(\n        s,\n        toolUseId,\n        'stale',\n        r.message,\n        'held',",
              "      return fail(\n        s,\n        toolUseId,\n        'stale',\n        r.message,\n        'pending',"
            )
          )
        } else if (BREAK === 'display-drops-source') {
          patch(/[\\/]chat-display\.ts$/, (src) => must(src, '      source: seed.source,', "      source: { kind: 'manual' },"))
        } else {
          throw new Error('未知 QA_BREAK=' + BREAK)
        }
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'silent'
  }).then((r) => fs.writeFileSync(BUNDLE, r.outputFiles[0].text))
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

async function runScenario(scen) {
  const T = require(BUNDLE)

  if (scen === 'seeds') {
    const k1 = T.seedForKnowledge({ title: '标题', body: '正文', tags: ['a'], source: { kind: 'manual' } })
    eq('K1 最小 H 种子：kind + 必带字段，可选键不出现', k1, {
      kind: 'reqknowledge',
      title: '标题',
      body: '正文',
      tags: ['a'],
      source: { kind: 'manual' }
    })
    const k2 = T.seedForKnowledge({
      title: '新标题',
      body: '新正文',
      tags: [],
      source: { kind: 'closeout-stable', cardId: 'c1', seq: 12 },
      dupOf: { id: 'k_1', title: '旧标题' },
      baseVersion: 3,
      itemId: 'k_1',
      supersedes: 'k_0'
    })
    eq('K2 完整 H 种子：可选键都在', [k2.kind, k2.dupOf, k2.baseVersion, k2.itemId, k2.supersedes, k2.source], [
      'reqknowledge',
      { id: 'k_1', title: '旧标题' },
      3,
      'k_1',
      'k_0',
      { kind: 'closeout-stable', cardId: 'c1', seq: 12 }
    ])
    const r1 = T.seedForResearch({ query: '怎么缓存', found: '本地查到 2 条', gaps: ['缺业界做法'], queries: ['怎么缓存'], maxRounds: 2 })
    eq('K3 I 种子字段齐全', r1, {
      kind: 'reqresearch',
      query: '怎么缓存',
      found: '本地查到 2 条',
      gaps: ['缺业界做法'],
      queries: ['怎么缓存'],
      maxRounds: 2
    })
    return
  }

  if (scen === 'accept-new') {
    const seed = T.seedForKnowledge({
      title: '确认入库条',
      body: '这是正文',
      tags: ['tag1'],
      source: { kind: 'notes-implemented', pointer: 'notes/implemented/a.md:3' }
    })
    writeSession('tu-k1', 'knowledge_write', { title: '确认入库条', body: '这是正文' }, { status: 'pending', seed })
    const r = T.resolveReq(SESSION, 'tu-k1', 'accept')
    eq('A1 确认入库 ok', r.ok, true)
    eq('A2 items.json 写入 1 条且字段正确', (() => {
      const list = readItems()
      return [list.length, list[0].title, list[0].body, list[0].tags, list[0].source.kind, list[0].source.pointer]
    })(), [1, '确认入库条', '这是正文', ['tag1'], 'notes-implemented', 'notes/implemented/a.md:3'])
    eq('A3 边车终态 accepted', readSession().reqproposals['tu-k1'].status, 'accepted')
    yes('A4 回灌结果写明已写入知识库', resultText('tu-k1').includes('已写入知识库'), resultText('tu-k1'))
    const blocks = rebuildBlocks(readSession())
    const kb = blocks.find((b) => b.kind === 'reqknowledge')
    eq('A5 重建 H 卡终态 accepted', [!!kb, kb && kb.status, kb && kb.title], [true, 'accepted', '确认入库条'])
    return
  }

  if (scen === 'cancel') {
    const seed = T.seedForKnowledge({ title: '要取消的', body: '正文', tags: [], source: { kind: 'manual' } })
    writeSession('tu-k2', 'knowledge_write', { title: '要取消的', body: '正文' }, { status: 'pending', seed })
    const r = T.resolveReq(SESSION, 'tu-k2', 'cancel')
    eq('C1 取消 ok', r.ok, true)
    eq('C2 知识库零变化（不建文件）', fs.existsSync(itemsFile()), false)
    eq('C3 边车终态 rejected', readSession().reqproposals['tu-k2'].status, 'rejected')
    const kb = rebuildBlocks(readSession()).find((b) => b.kind === 'reqknowledge')
    eq('C4 重建 H 卡终态 rejected', kb && kb.status, 'rejected')
    return
  }

  if (scen === 'idempotent') {
    const seed = T.seedForKnowledge({ title: '幂等条', body: '正文', tags: [], source: { kind: 'manual' } })
    writeSession('tu-k3', 'knowledge_write', { title: '幂等条', body: '正文' }, { status: 'pending', seed })
    const r1 = T.resolveReq(SESSION, 'tu-k3', 'accept')
    eq('I1 首次确认成功', r1.ok, true)
    const r2 = T.resolveReq(SESSION, 'tu-k3', 'accept')
    eq('I2 再点一次回 bad-action', [r2.ok, r2.error], [false, 'bad-action'])
    yes('I3 报错写明已经处置过了', String(r2.message || '').includes('已经处置过了'), r2.message)
    eq('I4 没有重复写入（仍 1 条）', readItems().length, 1)
    return
  }

  if (scen === 'stale-version') {
    const a = T.addKnowledge({ title: '已有条目', body: '原始正文', source: { kind: 'manual' } })
    yes('S0 先种一条', a.ok === true, JSON.stringify(a))
    const up = T.updateKnowledge(a.item.id, { body: '别人刚改的正文' })
    eq('S0b 把版本推到 2', up.ok === true && up.item.version === 2, true)
    const seed = T.seedForKnowledge({
      title: '已有条目',
      body: '我基于旧版本的改动',
      tags: [],
      source: { kind: 'manual' },
      itemId: a.item.id,
      baseVersion: 1
    })
    writeSession('tu-k4', 'knowledge_write', { title: '已有条目', body: '我基于旧版本的改动', id: a.item.id }, { status: 'pending', seed })
    const r = T.resolveReq(SESSION, 'tu-k4', 'accept')
    eq('S1 撞版本回 stale（ok=false, error=stale）', [r.ok, r.error], [false, 'stale'])
    const item = readItems()[0]
    eq('S2 旧内容没被覆盖、版本仍 2', [item.body, item.version], ['别人刚改的正文', 2])
    const entry = readSession().reqproposals['tu-k4']
    eq('S3 边车落 held + error', [entry.status, typeof entry.error === 'string' && entry.error.length > 0], ['held', true])
    const kb = rebuildBlocks(readSession()).find((b) => b.kind === 'reqknowledge')
    eq('S4 重建 H 卡为 stale 并带 error', [kb && kb.status, !!(kb && kb.error)], ['stale', true])
    return
  }

  if (scen === 'unreadable') {
    fs.mkdirSync(path.dirname(itemsFile()), { recursive: true })
    fs.writeFileSync(itemsFile(), '{ broken json')
    const before = fs.readFileSync(itemsFile(), 'utf8')
    const seed = T.seedForKnowledge({ title: '读不出时写', body: '正文', tags: [], source: { kind: 'manual' } })
    writeSession('tu-k5', 'knowledge_write', { title: '读不出时写', body: '正文' }, { status: 'pending', seed })
    const r = T.resolveReq(SESSION, 'tu-k5', 'accept')
    eq('U1 读不出来拒写（write-failed）', [r.ok, r.error], [false, 'write-failed'])
    eq('U2 旧文件一字节不变', fs.readFileSync(itemsFile(), 'utf8'), before)
    const entry = readSession().reqproposals['tu-k5']
    eq('U3 卡留在 pending（修好文件可再点）且带 error', [entry.status, typeof entry.error === 'string'], ['pending', true])
    const kb = rebuildBlocks(readSession()).find((b) => b.kind === 'reqknowledge')
    eq('U4 重建仍是 pending + error', [kb && kb.status, !!(kb && kb.error)], ['pending', true])
    return
  }

  if (scen === 'research-accept') {
    const seed = T.seedForResearch({ query: '怎么缓存', found: '本地查到 1 条', gaps: ['缺业界做法'], queries: ['怎么缓存'], maxRounds: 2 })
    writeSession('tu-r1', 'knowledge_brief', { query: '怎么缓存' }, { status: 'pending', seed })
    const r = T.resolveReq(SESSION, 'tu-r1', 'accept')
    eq('R1 同意联网 ok', r.ok, true)
    eq('R2 边车 accepted', readSession().reqproposals['tu-r1'].status, 'accepted')
    yes('R3 回灌带 networkApproved: true', resultText('tu-r1').includes('networkApproved: true'), resultText('tu-r1'))
    eq('R4 同意联网不写 items.json', fs.existsSync(itemsFile()), false)
    const kb = rebuildBlocks(readSession()).find((b) => b.kind === 'reqresearch')
    eq('R5 重建 I 卡字段与终态', kb && [kb.status, kb.query, kb.found, kb.maxRounds, kb.queries], ['accepted', '怎么缓存', '本地查到 1 条', 2, ['怎么缓存']])
    return
  }

  if (scen === 'research-cancel') {
    const seed2 = T.seedForResearch({ query: '别的题', found: '本地没查到', gaps: ['没命中'], queries: ['别的题'], maxRounds: 2 })
    writeSession('tu-r2', 'knowledge_brief', { query: '别的题' }, { status: 'pending', seed: seed2 })
    const r2 = T.resolveReq(SESSION, 'tu-r2', 'cancel')
    eq('R6 取消 ok', r2.ok, true)
    eq('R7 边车 rejected', readSession().reqproposals['tu-r2'].status, 'rejected')
    yes('R8 回灌写明未同意', resultText('tu-r2').includes('未同意'), resultText('tu-r2'))
    const kb2 = rebuildBlocks(readSession()).find((b) => b.kind === 'reqresearch')
    eq('R9 重建 I 卡 rejected', kb2 && kb2.status, 'rejected')
    return
  }

  if (scen === 'research-bad-action') {
    const seed = T.seedForResearch({ query: 'x', found: 'y', gaps: [], queries: ['x'], maxRounds: 2 })
    writeSession('tu-r3', 'knowledge_brief', { query: 'x' }, { status: 'pending', seed })
    const r3 = T.resolveReq(SESSION, 'tu-r3', 'confirm')
    eq('R10 非法动作回 bad-action', [r3.ok, r3.error], [false, 'bad-action'])
    return
  }

  if (scen === 'display') {
    const seed = T.seedForKnowledge({
      title: '重建标题',
      body: '重建正文',
      tags: ['t1', 't2'],
      source: { kind: 'closeout-stable', cardId: 'c9', seq: 9 },
      dupOf: { id: 'k_old', title: '撞了旧条' },
      baseVersion: 4,
      itemId: 'k_old',
      supersedes: 'k_prev'
    })
    writeSession('tu-d1', 'knowledge_write', { title: '重建标题', body: '重建正文' }, { status: 'pending', seed })
    const kb = rebuildBlocks(readSession()).find((b) => b.kind === 'reqknowledge')
    eq('D1 重建 H 卡字段齐全（含可选键）', kb && {
      id: kb.id,
      title: kb.title,
      body: kb.body,
      tags: kb.tags,
      source: kb.source,
      dupOf: kb.dupOf,
      baseVersion: kb.baseVersion,
      itemId: kb.itemId,
      supersedes: kb.supersedes,
      status: kb.status
    }, {
      id: 'tu-d1',
      title: '重建标题',
      body: '重建正文',
      tags: ['t1', 't2'],
      source: { kind: 'closeout-stable', cardId: 'c9', seq: 9 },
      dupOf: { id: 'k_old', title: '撞了旧条' },
      baseVersion: 4,
      itemId: 'k_old',
      supersedes: 'k_prev',
      status: 'pending'
    })
    /* 没有种子的 tool_use 不出卡（退回普通工具卡） */
    const plain = writeSession('tu-d2', 'knowledge_write', { title: 'x' }, { status: 'pending', seed })
    plain.reqproposals = {}
    fs.writeFileSync(sessionFile(), JSON.stringify(plain, null, 2))
    eq('D2 边车没这条记录 → 不出 reqknowledge 卡', rebuildBlocks(plain).some((b) => b.kind === 'reqknowledge'), false)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['seeds', 'accept-new', 'cancel', 'idempotent', 'stale-version', 'unreadable', 'research-accept', 'research-cancel', 'research-bad-action', 'display']

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-kc-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: BUNDLE
    }
    if (BREAK) env.QA_BREAK = BREAK
    for (const k of ['TEST_HOME', 'TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(16)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
