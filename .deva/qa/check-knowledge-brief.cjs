#!/usr/bin/env node
/**
 * 判据：#106 上下文简报生成器（`main/services/research-brief.ts` 的 `buildBrief` / `runNetworkResearch` / `saveBrief`）。
 *
 * 锁这些事：
 *   1. 档 1：本地命中 → `reuse` 带 `path:line` 引用、`researchSeed` 为 null、`gaps` 列出待模型回填的三项；
 *   2. 档 2 未获联网同意：**不触网**，返回 `researchSeed`（query / found / gaps / queries / maxRounds=2），
 *      `gaps` 写「待用户同意联网」；`networkDeclined` 时写「用户未同意」；
 *   3. 档 2 已获同意但没连 anysearch MCP：`runNetworkResearch` 回「未连接 anysearch MCP」并记 `gaps`、
 *      引用为空、轮次 0、不抛错；
 *   4. 未挂载工作区：两路本地检索都在 `gaps` 写明、`reuse` 为空、仍落档 2；
 *   5. `items.json` 命中的条目进 `reuse`（ref 用来源指针或 `knowledge:<id>`）且 `hitIds` 返回；
 *      `buildBrief` 自身不写 `usage.hits`（调用方结束后合并写一次）；
 *   6. `saveBrief` 按会话落盘、会话 id 做文件名安全化（`../` 不越出目录）；空会话 id 返回 null。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 research-brief.ts）：
 *   - `no-network-gate`：档 2 不看 `networkApproved` 直接跑网络 → `tier2-seed` 场景红（没有确认种子）；
 *   - `no-declined-text`：取消过联网也写「待用户同意联网」→ `tier2-declined` 场景红。
 *
 * 用法：`node .deva/qa/check-knowledge-brief.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-brief')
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

const itemsFile = () => path.join(process.env.DEVA_HOME, 'knowledge', 'items.json')
const ws = () => path.join(process.env.DEVA_HOME, 'ws')

function plantWorkspace() {
  const root = ws()
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'widget.ts'), 'export const widget = "缓存逻辑"\n')
  return root
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'research-brief'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'knowledge'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]research-brief\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（research-brief.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-network-gate') {
            must('    if (input.networkApproved) {', '    if (true) {')
          } else if (BREAK === 'no-declined-text') {
            must(
              "        input.networkDeclined ? '未做网络调研（用户未同意）' : '未做网络调研（待用户同意联网）'",
              "        '未做网络调研（待用户同意联网）'"
            )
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

async function runScenario(scen) {
  const B = require(BUNDLE)
  const K = B

  if (scen === 'local-tier1') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root })
    eq('L1 本地有命中、不动核心 → 档 1', r.tier, 1)
    yes('L2 reuse 非空', r.brief.reuse.length >= 1, String(r.brief.reuse.length))
    const ref = r.brief.reuse[0].ref
    yes('L3 reuse 带 path:line 引用', typeof ref === 'string' && /^src\/widget\.ts:\d+$/.test(ref), ref)
    eq('L4 档 1 不出联网确认种子', r.researchSeed, null)
    eq('L5 档 1 不触网（无引用）', r.brief.citations, [])
    yes('L6 gaps 列出待模型回填的三项', ['rejected 为空', 'outOfScope 为空', 'terms 为空'].every((t) => r.brief.gaps.some((g) => g.includes(t))), JSON.stringify(r.brief.gaps))
    eq('L7 简报字段齐全', typeof r.brief.generatedAt === 'number' && Array.isArray(r.brief.acceptance) && typeof r.brief.selfBuild === 'string', true)
    eq('L8 没动 items.json（absent 时不建文件）', fs.existsSync(itemsFile()), false)
    return
  }

  if (scen === 'tier2-seed') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true } })
    eq('S1 新依赖 / 新算法 → 档 2', r.tier, 2)
    yes('S2 未获同意 → 出联网确认种子', !!r.researchSeed, JSON.stringify(r.researchSeed))
    if (r.researchSeed) {
      const s = r.researchSeed
      eq('S3 种子 query 回带', s.query, 'widget')
      yes('S4 种子 found 一句话说清本地查到了什么', typeof s.found === 'string' && s.found.includes('本地查到'), s.found)
      yes('S5 种子 gaps 非空', Array.isArray(s.gaps) && s.gaps.length > 0, JSON.stringify(s.gaps))
      eq('S6 种子 queries 带查询词', s.queries, ['widget'])
      eq('S7 种子 maxRounds 默认 2', s.maxRounds, 2)
    }
    yes('S8 gaps 写「待用户同意联网」', r.brief.gaps.some((g) => g === '未做网络调研（待用户同意联网）'), JSON.stringify(r.brief.gaps))
    eq('S9 未同意时不触网（引用为空）', r.brief.citations, [])
    return
  }

  if (scen === 'tier2-declined') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true }, networkDeclined: true })
    eq('D1 仍是档 2', r.tier, 2)
    yes('D2 取消过联网：gaps 写「用户未同意」', r.brief.gaps.some((g) => g === '未做网络调研（用户未同意）'), JSON.stringify(r.brief.gaps))
    eq('D3 不写「待用户同意联网」', r.brief.gaps.some((g) => g === '未做网络调研（待用户同意联网）'), false)
    return
  }

  if (scen === 'tier2-approved-nomcp') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true }, networkApproved: true })
    eq('A1 档 2', r.tier, 2)
    eq('A2 已获同意 → 不再出确认种子', r.researchSeed, null)
    yes('A3 没连 anysearch → gaps 写明', r.brief.gaps.some((g) => g.includes('未连接 anysearch MCP')), JSON.stringify(r.brief.gaps))
    eq('A4 引用为空（没有 extract 过的页面）', r.brief.citations, [])
    const net = await B.runNetworkResearch({ query: 'widget', queries: ['widget'], maxRounds: 2 })
    eq('A5 网络循环：轮次 0、引用空、无白名单', [net.rounds, net.citations.length, net.searchedUrls.length, net.extractedUrls.length], [0, 0, 0, 0])
    yes('A6 网络循环 gaps 首条点名 anysearch MCP', net.gaps[0].includes('未连接 anysearch MCP'), net.gaps[0])
    return
  }

  if (scen === 'no-root') {
    const r = await B.buildBrief({ query: '任何东西', root: null })
    eq('R1 未挂载工作区：无命中 → 档 2', r.tier, 2)
    yes('R2 两路本地检索都写「未挂载工作区」', r.brief.gaps.filter((g) => g.includes('未挂载工作区')).length >= 1, JSON.stringify(r.brief.gaps))
    eq('R3 reuse 为空', r.brief.reuse, [])
    yes('R4 仍出联网确认种子', !!r.researchSeed, JSON.stringify(r.researchSeed))
    return
  }

  if (scen === 'items-merged') {
    const root = plantWorkspace()
    const add = K.addKnowledge({ title: 'widget 知识', body: 'widget 的既有结论', tags: ['widget'], source: { kind: 'manual' } })
    yes('I1 先种一条 items.json', add.ok === true, JSON.stringify(add))
    const old = K.addKnowledge(
      { title: 'widget 老知识', body: 'widget 过期的既有结论', tags: ['widget'], source: { kind: 'manual' } },
      Date.now() - 40 * 86400000
    )
    yes('I1b 再种一条已过复审日的', old.ok === true && old.item.reviewAt < Date.now(), JSON.stringify(old.item && old.item.reviewAt))
    const r = await B.buildBrief({ query: 'widget', root })
    const itemRef = r.brief.reuse.find((x) => x.ref === `knowledge:${add.item.id}`)
    yes('I2 items.json 命中的条目进 reuse（ref=knowledge:<id>）', !!itemRef, JSON.stringify(r.brief.reuse.map((x) => x.ref)))
    eq('I3 hitIds 返回命中条目 id', r.hitIds.includes(add.item.id), true)
    yes('I3b 过复审日的条目在简报里标 pendingReview', r.brief.pendingReview.includes('widget 老知识'), JSON.stringify(r.brief.pendingReview))
    eq('I3c 未过复审日的不标', r.brief.pendingReview.includes('widget 知识'), false)
    eq('I4 buildBrief 自身不写 usage.hits', JSON.parse(fs.readFileSync(itemsFile(), 'utf8')).items.find((i) => i.id === add.item.id).usage.hits, 0)
    K.recordKnowledgeHits(r.hitIds)
    eq('I5 调用方合并写一次 usage.hits → 1', JSON.parse(fs.readFileSync(itemsFile(), 'utf8')).items.find((i) => i.id === add.item.id).usage.hits, 1)
    return
  }

  if (scen === 'save-brief') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root })
    const file = B.saveBrief('sess/../evil', r.brief)
    yes('F1 落盘成功', typeof file === 'string' && fs.existsSync(file), String(file))
    const briefsRoot = path.join(process.env.DEVA_HOME, 'data', 'knowledge', 'briefs')
    const rel = path.relative(briefsRoot, file)
    yes('F2 会话 id 已安全化：不越出 briefs 目录', !rel.startsWith('..') && !rel.includes(path.sep + '..'), rel)
    const back = JSON.parse(fs.readFileSync(file, 'utf8'))
    eq('F3 落盘内容与简报一致', [back.tier, back.query, back.generatedAt], [r.brief.tier, r.brief.query, r.brief.generatedAt])
    eq('F4 空会话 id 返回 null', B.saveBrief('', r.brief), null)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['local-tier1', 'tier2-seed', 'tier2-declined', 'tier2-approved-nomcp', 'no-root', 'items-merged', 'save-brief']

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
    const root = path.join(os.tmpdir(), `deva-kb-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(22)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
