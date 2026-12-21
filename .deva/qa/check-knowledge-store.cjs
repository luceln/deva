#!/usr/bin/env node
/**
 * 判据：#106 知识库存储层（`main/services/knowledge.ts`）。
 *
 * 锁这些事：
 *   1. 三态读：文件不存在 `absent`、正常 `ok`、解析失败 / 结构异常 `unreadable`；
 *   2. `unreadable` 时**拒绝写入**（`addKnowledge` / 直接 `writeKnowledge` 都拒），且旧文件一个字节不变；
 *   3. 增删改查：`addKnowledge` 校验（空标题 / 超长 / 来源规范）、`version` 递增、`expectedVersion`
 *      乐观锁撞了回 `stale` 不覆盖、`removeKnowledge` 清取代链另一端；
 *   4. `commitKnowledgeWrite`（确认卡写入）：新增撞重回 `stale`、更新按 `baseVersion` 撞版本回 `stale`、
 *      `itemId` 不在了回 `not-found`；
 *   5. 取代链：`supersedes` 同一次写把旧条目标 `superseded` 并双向链接；已被取代的再取代回 `stale`；
 *   6. 检索 / 复审 / 命中计数：`searchKnowledge` 有效条目前置、`pendingReview` 标出；
 *      `markReviewed` 把复审日推后；`recordKnowledgeHits` 只加 `hits`、不涨 `version`；`absent` 时不建文件。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 knowledge.ts）：
 *   - `no-unreadable-guard`：`writeKnowledge` 跳过 unreadable 检查 → `unreadable` 场景红（旧文件被覆盖）；
 *   - `no-version-check`：`updateKnowledge` 跳过乐观锁 → `stale-version` 场景红；
 *   - `no-supersede-link`：`addKnowledge` 不写 `supersededBy` → `supersede` 场景红。
 *
 * 用法：`node .deva/qa/check-knowledge-store.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-store')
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

const filePath = () => path.join(process.env.DEVA_HOME, 'knowledge', 'items.json')
const readRaw = () => fs.readFileSync(filePath(), 'utf8')
const items = () => JSON.parse(readRaw()).items

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'knowledge'))}\n`)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]knowledge\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（knowledge.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-unreadable-guard') {
            must(
              "  if (state.kind === 'unreadable') {\n    return { ok: false, error: `知识库文件读不出来（${state.error}），为免覆盖已拒绝写入` }\n  }",
              '  void state'
            )
          } else if (BREAK === 'no-version-check') {
            must(
              '  if (opts?.expectedVersion !== undefined && cur.version !== opts.expectedVersion) {',
              '  if (false) {'
            )
          } else if (BREAK === 'no-supersede-link') {
            must('      supersededBy: id,', '      supersededBy: null,')
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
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

function runScenario(scen) {
  const K = require(BUNDLE)
  const base = { kind: 'manual' }

  if (scen === 'crud') {
    eq('C0 文件不存在时读为 absent', K.readKnowledge().kind, 'absent')
    const a = K.addKnowledge({ title: '甲', body: '正文甲', tags: ['t1', ' t1 ', ' t2 '], source: base })
    yes('C1 新增成功', a.ok === true, JSON.stringify(a))
    eq('C2 tags 去重去空白', a.item.tags, ['t1', 't2'])
    eq('C3 version 初始 1', a.item.version, 1)
    eq('C4 读回 ok 且 1 条', [K.readKnowledge().kind, K.listKnowledge().length], ['ok', 1])
    eq('C5 getKnowledge 取到', K.getKnowledge(a.item.id).title, '甲')
    const u = K.updateKnowledge(a.item.id, { body: '正文甲改' })
    yes('C6 更新成功', u.ok === true, JSON.stringify(u))
    eq('C7 version 递增到 2', u.item.version, 2)
    eq('C8 落盘正文已改', items()[0].body, '正文甲改')
    const rm = K.removeKnowledge(a.item.id)
    yes('C9 删除成功', rm.ok === true, JSON.stringify(rm))
    eq('C10 删后列表为空', items().length, 0)
    eq('C11 删不存在的回 not-found', K.removeKnowledge('k_nope').reason, 'not-found')
    /* 校验 */
    eq('V1 空标题被拒', K.addKnowledge({ title: '  ', body: 'x', source: base }).reason, 'invalid')
    eq('V2 标题 61 字被拒', K.addKnowledge({ title: 'a'.repeat(61), body: 'x', source: base }).reason, 'invalid')
    eq('V3 正文 1501 字被拒', K.addKnowledge({ title: 't', body: 'b'.repeat(1501), source: base }).reason, 'invalid')
    eq('V4 来源 closeout-stable 缺 cardId/seq 被拒', K.addKnowledge({ title: 't', body: 'b', source: { kind: 'closeout-stable' } }).reason, 'invalid')
    eq('V5 来源 network 非 URL 被拒', K.addKnowledge({ title: 't', body: 'b', source: { kind: 'network', pointer: 'not-a-url' } }).reason, 'invalid')
    eq('V6 来源 notes-implemented 缺 pointer 被拒', K.addKnowledge({ title: 't', body: 'b', source: { kind: 'notes-implemented' } }).reason, 'invalid')
    eq('V7 来源 memory 缺 memoryId 被拒', K.addKnowledge({ title: 't', body: 'b', source: { kind: 'memory' } }).reason, 'invalid')
    eq('V8 校验失败没写盘', items().length, 0)
    return
  }

  if (scen === 'unreadable') {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true })
    fs.writeFileSync(filePath(), '{ not json')
    const before = readRaw()
    eq('U0 读为 unreadable', K.readKnowledge().kind, 'unreadable')
    const a = K.addKnowledge({ title: 't', body: 'b', source: base })
    eq('U1 addKnowledge 回 unreadable', a.ok === false && a.reason === 'unreadable', true)
    const w = K.writeKnowledge([])
    eq('U2 直接 writeKnowledge 也拒写', w.ok, false)
    eq('U3 旧文件一个字节没变', readRaw(), before)
    eq('U4 listKnowledge 给空数组（只读展示用）', K.listKnowledge(), [])
    eq('U5 searchKnowledge 带 unreadable 原因', typeof K.searchKnowledge('t').unreadable === 'string', true)
    /* 结构异常（items 不是数组）也算 unreadable */
    fs.writeFileSync(filePath(), JSON.stringify({ version: 1, items: 'x' }))
    eq('U6 items 不是数组 → unreadable', K.readKnowledge().kind, 'unreadable')
    return
  }

  if (scen === 'stale-version') {
    const a = K.addKnowledge({ title: '甲', body: '原正文', source: base })
    const r = K.updateKnowledge(a.item.id, { body: '新正文' }, { expectedVersion: 99 })
    eq('S1 版本不匹配回 stale', r.ok === false && r.reason === 'stale', true)
    eq('S2 正文没被覆盖', items()[0].body, '原正文')
    eq('S3 version 没涨', items()[0].version, 1)
    const r2 = K.updateKnowledge(a.item.id, { body: '新正文' }, { expectedVersion: 1 })
    yes('S4 版本匹配才写入', r2.ok === true, JSON.stringify(r2))
    eq('S5 写入后 version=2', items()[0].version, 2)
    const r3 = K.updateKnowledge('k_missing', { body: 'x' })
    eq('S6 更新不存在的回 not-found', r3.reason, 'not-found')
    return
  }

  if (scen === 'commit') {
    const c1 = K.commitKnowledgeWrite({ title: '确认条', body: '正文', tags: ['a'], source: base })
    yes('K1 新增确认写入成功', c1.ok === true, JSON.stringify(c1))
    eq('K2 落盘 1 条', items().length, 1)
    const c2 = K.commitKnowledgeWrite({ title: '确认条', body: '另一份', tags: [], source: base })
    eq('K3 确认时撞重回 stale', c2.ok === false && c2.reason === 'stale', true)
    eq('K4 撞重没写入（仍 1 条且正文没变）', [items().length, items()[0].body], [1, '正文'])
    const c3 = K.commitKnowledgeWrite({ title: '确认条改', body: '改后', tags: [], source: base, itemId: c1.item.id, baseVersion: 5 })
    eq('K5 更新撞版本回 stale', c3.ok === false && c3.reason === 'stale', true)
    eq('K6 撞版本没写入', items()[0].body, '正文')
    const c4 = K.commitKnowledgeWrite({ title: '确认条改', body: '改后', tags: [], source: base, itemId: c1.item.id, baseVersion: 1 })
    yes('K7 更新版本匹配成功', c4.ok === true, JSON.stringify(c4))
    eq('K8 更新后 version=2 且正文已改', [items()[0].version, items()[0].body], [2, '改后'])
    const c5 = K.commitKnowledgeWrite({ title: 'x', body: 'y', tags: [], source: base, itemId: 'k_gone', baseVersion: 1 })
    eq('K9 目标条目不在回 not-found', c5.reason, 'not-found')
    return
  }

  if (scen === 'supersede') {
    const a = K.addKnowledge({ title: '旧知识', body: '旧正文', source: base })
    const b = K.addKnowledge({ title: '新知识', body: '新正文', source: base, supersedes: a.item.id })
    yes('P1 取代写入成功', b.ok === true, JSON.stringify(b))
    const list = items()
    const old = list.find((i) => i.id === a.item.id)
    const nw = list.find((i) => i.id === b.item.id)
    eq('P2 旧条目标 superseded', old.verified, 'superseded')
    eq('P3 旧条目 supersededBy 指向新条目', old.supersededBy, b.item.id)
    eq('P4 新条目 supersedes 指向旧条目', nw.supersedes, a.item.id)
    eq('P5 新条目自身 stable', nw.verified, 'stable')
    const again = K.addKnowledge({ title: '再来一条', body: 'x', source: base, supersedes: a.item.id })
    eq('P6 已被取代的再取代回 stale', again.ok === false && again.reason === 'stale', true)
    const missing = K.addKnowledge({ title: '再来一条', body: 'x', source: base, supersedes: 'k_nope' })
    eq('P7 取代不存在的回 not-found', missing.reason, 'not-found')
    /* 删新条目 → 旧条目恢复 stable 且清掉死引用 */
    K.removeKnowledge(b.item.id)
    const after = items()
    eq('P8 删掉取代者后旧条目恢复 stable', [after[0].verified, after[0].supersededBy], ['stable', null])
    return
  }

  if (scen === 'search-review-usage') {
    const now = Date.now()
    const old = K.addKnowledge({ title: '旧条目', body: '讲缓存的东西', tags: ['cache'], source: base }, now - 40 * 86400000)
    const nw = K.addKnowledge({ title: '缓存条目', body: '缓存正文', source: base }, now)
    const supOld = K.addKnowledge({ title: '缓存旧版', body: '缓存被取代', source: base }, now - 40 * 86400000)
    K.addKnowledge({ title: '缓存新版本', body: '缓存新正文', source: base, supersedes: supOld.item.id }, now)
    const s = K.searchKnowledge('缓存', 5, now)
    eq(
      'R1 有效条目前置、被取代的垫后',
      [s.hits[0].item.verified, s.hits[s.hits.length - 1].item.verified],
      ['stable', 'superseded']
    )
    eq('R2 已过复审日且未被取代的条目进 pendingReview', s.pendingReview.includes('旧条目'), true)
    eq('R3 未过复审日的条目不在 pendingReview', s.pendingReview.includes('缓存条目'), false)
    eq('R3b 已被取代的过期条目不进 pendingReview', s.pendingReview.includes('缓存旧版'), false)
    const rd = K.reviewDue(now)
    eq('R4 reviewDue 列出过期且未取代的条目', rd.map((i) => i.title), ['旧条目'])
    const mr = K.markReviewed(old.item.id, now)
    yes('R5 markReviewed 成功', mr.ok === true, JSON.stringify(mr))
    eq('R6 复审日推到 30 天后', items().find((i) => i.id === old.item.id).reviewAt, now + 30 * 86400000)
    const vBefore = items().find((i) => i.id === nw.item.id).version
    K.recordKnowledgeHits([nw.item.id, nw.item.id], now)
    const after = items().find((i) => i.id === nw.item.id)
    eq('R7 命中计数只 +1（重复 id 去重）', after.usage.hits, 1)
    eq('R8 命中计数不涨 version', after.version, vBefore)
    eq('R9 lastHitAt 记了时间', after.usage.lastHitAt, now)
    return
  }

  if (scen === 'hits-absent-no-create') {
    K.recordKnowledgeHits(['k_any'])
    eq('A1 absent 时 recordKnowledgeHits 不建文件', fs.existsSync(filePath()), false)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['crud', 'unreadable', 'stale-version', 'commit', 'supersede', 'search-review-usage', 'hits-absent-no-create']

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-ks-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(26)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
