#!/usr/bin/env node
/**
 * 判据：#106 知识模块的四个工具接线（`tools.ts` 的 `knowledge_search` / `knowledge_get` /
 * `knowledge_write` / `knowledge_brief`）、`board_create` 的需求入口提示、存量知识（`knowledge-stock.ts`）
 * 与 `mcp.findConnectedTools` 的导出。
 *
 * 锁这些事：
 *   1. `knowledge_search`：本地 + 存量命中带 `path:line` / 指针；空 query 报错；
 *   2. `knowledge_get`：按 id 读条目；按指针读 `#N` 结项稳定知识（`card.closeout.stable1/2` 现读）、
 *      `notes/implemented/<file>:<line>` 所在小节、项目内 `path:line` 片段；找不到报错；
 *   3. `knowledge_write`：**只返回 `reqproposal` 种子、不写盘**（`items.json` 不存在）；非法入参 / 更新不存在
 *      的 id / 取代不存在的条目 / 来源不合法都在工具层直接报错（透传 `knowledge.ts` 的校验）；
 *   4. `knowledge_brief`：档 1 返回简报 JSON、落一份会话简报文件；档 2 出 `reqresearch` 种子；
 *      `trivial: true` → 档 0；空 query 报错；
 *   5. 总开关：`config.json` 的 `knowledge.enabled=false` 时 `knowledge_search` 回「已关闭」、`knowledge_brief`
 *      返回带关闭原因的空壳简报，不跑检索；
 *   6. `board_create` 建成工作项（req / bug）后回执**加一句 `knowledge_brief` 提示**，且**不自动触发**
 *      （不出现 `reqresearch` 种子）；建归类卡不加这句；
 *   7. `mcp.findConnectedTools` 已导出，未连接时返回空数组（不写死 `magpie__anysearch__search`）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 tools.ts）：
 *   - `no-brief-hint`：`board_create` 回执不再带 `knowledge_brief` 提示 → `board-create-hint` 场景红；
 *   - `write-no-proposal`：`knowledge_write` 不返回 `reqproposal` 种子 → `write-proposal` 场景红。
 *
 * 用法：`node .deva/qa/check-knowledge-tools.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-tools')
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
const boardFile = () => path.join(process.env.DEVA_HOME, 'board.json')
const ws = () => path.join(process.env.DEVA_HOME, 'ws')

function writeBoard(cards) {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  fs.writeFileSync(
    boardFile(),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq ?? 0)),
        projects: [{ id: 'p1', name: 'QA 项目', root: ws(), createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
}

function plantWorkspace() {
  const root = ws()
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'notes', 'implemented'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'widget.ts'), 'export const widget = "缓存逻辑"\n')
  fs.writeFileSync(
    path.join(root, 'notes', 'implemented', '2026-12-20-x.md'),
    '# 笔记\n\n## 第一节\nwidget 的取舍说明\n\n## 第二节\n别的内容\n'
  )
  return root
}

const ctx = { sessionId: 'sess-KT', personaId: 'qa', workspaceRoot: null, memoryScopeRoot: null, signal: undefined }

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'mcp'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]services[\\/]tools\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（tools.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-brief-hint') {
            must(
              '  const briefHint =\n    cardType === \'item\'\n      ? `\\n提示：可调用 \\`knowledge_brief\\` 出这张卡的上下文简报（本地检索 + 存量知识；档 2 会先出联网确认卡，不自动触发）。`\n      : \'\'',
              "  const briefHint = ''"
            )
          } else if (BREAK === 'write-no-proposal') {
            must(
              "    summary: itemId ? '已提议更新知识' : '已提议知识入库',\n    reqproposal: seed\n  }\n}",
              "    summary: itemId ? '已提议更新知识' : '已提议知识入库'\n  }\n}"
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
  const T = require(BUNDLE)
  const run = (name, args) => T.executeTool(name, args, { ...ctx, workspaceRoot: ws() })

  if (scen === 'search') {
    const root = plantWorkspace()
    void root
    writeBoard([
      {
        id: 'c1',
        seq: 7,
        title: '结项卡',
        kind: 'req',
        column: 'building',
        draft: false,
        projectId: 'p1',
        createdAt: 1,
        updatedAt: 1,
        closeout: { stable1: 'widget 稳定知识甲', stable2: '', improve1: '', improve2: '', closedAt: 1 },
        comments: [],
        decisions: [],
        claims: []
      }
    ])
    const r = await run('knowledge_search', { query: 'widget' })
    yes('S1 检索成功', r.isError !== true, r.summary)
    yes('S2 本地命中带 path:line', /src\/widget\.ts:\d+/.test(r.content), r.content.slice(0, 200))
    yes('S3 结项稳定知识命中带 #7 指针', r.content.includes('#7'), r.content.slice(0, 300))
    const empty = await run('knowledge_search', { query: '  ' })
    eq('S4 空 query 报错', empty.isError, true)
    return
  }

  if (scen === 'get') {
    plantWorkspace()
    writeBoard([
      {
        id: 'c1',
        seq: 7,
        title: '结项卡',
        kind: 'req',
        column: 'building',
        draft: false,
        projectId: 'p1',
        createdAt: 1,
        updatedAt: 1,
        closeout: { stable1: 'widget 稳定知识甲', stable2: '', improve1: '', improve2: '', closedAt: 1 },
        comments: [],
        decisions: [],
        claims: []
      }
    ])
    const byCard = await run('knowledge_get', { pointer: '#7' })
    yes('G1 指针 #7 读到结项稳定知识', byCard.isError !== true && byCard.content.includes('widget 稳定知识甲'), byCard.content.slice(0, 160))
    const byNote = await run('knowledge_get', { pointer: 'notes/implemented/2026-12-20-x.md:4' })
    yes('G2 指针 notes/implemented/<file>:<line> 读到所在小节', byNote.isError !== true && byNote.content.includes('widget 的取舍说明'), byNote.content.slice(0, 160))
    const byLocal = await run('knowledge_get', { pointer: 'src/widget.ts:1' })
    yes('G3 指针 path:line 读到本地文件片段', byLocal.isError !== true && byLocal.content.includes('export const widget'), byLocal.content.slice(0, 160))
    const miss = await run('knowledge_get', { pointer: 'src/nope.ts:1' })
    eq('G4 找不到的指针报错', miss.isError, true)
    const noArg = await run('knowledge_get', {})
    eq('G5 id 与 pointer 都不给报错', noArg.isError, true)
    return
  }

  if (scen === 'write-proposal') {
    plantWorkspace()
    writeBoard([])
    const r = await run('knowledge_write', {
      title: '新知识',
      body: '正文',
      tags: ['a'],
      source: { kind: 'notes-implemented', pointer: 'notes/implemented/2026-12-20-x.md:4' }
    })
    eq('W1 不报错', r.isError, undefined)
    const seed = r.reqproposal
    eq('W2 返回 reqknowledge 种子', seed && seed.kind, 'reqknowledge')
    eq('W3 种子字段齐全', seed && [seed.title, seed.body, seed.tags, seed.source.kind], ['新知识', '正文', ['a'], 'notes-implemented'])
    eq('W4 不写盘（items.json 不存在）', fs.existsSync(itemsFile()), false)
    yes('W5 回执写明板上/库中没有任何变化', r.content.includes('知识库没有任何变化'), r.content.slice(0, 160))
    /* 校验透传 knowledge.ts 的 message */
    const badTitle = await run('knowledge_write', { title: 'x'.repeat(61), body: '正文' })
    eq('W6 超长标题报错', badTitle.isError, true)
    yes('W7 报错透传 knowledge.ts 的「标题超过 60 字」', badTitle.content.includes('标题超过 60 字'), badTitle.content)
    const badSource = await run('knowledge_write', { title: 't', body: 'b', source: { kind: 'network', pointer: 'not-url' } })
    yes('W8 来源不合法报错', badSource.isError === true && badSource.content.includes('来源 network 需要 pointer'), badSource.content)
    const missing = await run('knowledge_write', { title: 't', body: 'b', id: 'k_nope' })
    eq('W9 更新不存在的条目报错', missing.isError, true)
    const missingSup = await run('knowledge_write', { title: 't', body: 'b', supersedes: 'k_nope' })
    eq('W10 取代不存在的条目报错', missingSup.isError, true)
    return
  }

  if (scen === 'brief-tool') {
    plantWorkspace()
    writeBoard([])
    const r = await run('knowledge_brief', { query: 'widget' })
    eq('B1 档 1 简报不报错', r.isError, undefined)
    yes('B2 返回简报 JSON（tier=1）', /"tier": 1/.test(r.content), r.content.slice(0, 120))
    const dir = path.join(process.env.DEVA_HOME, 'data', 'knowledge', 'briefs', 'sess-KT')
    yes('B3 简报落了一份会话文件', fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith('.json')), dir)
    eq('B4 档 1 不出确认种子', r.reqproposal, undefined)
    const r2 = await run('knowledge_brief', { query: 'widget', flags: { newDepOrAlgo: true } })
    eq('B5 档 2 默认自动联网、不出 reqresearch 种子', r2.reqproposal, undefined)
    yes(
      'B6 档 2 未连 anysearch 时 gaps 写明未做网络调研',
      String(r2.content).includes('未连接 anysearch MCP，未做网络调研'),
      String(r2.content).slice(0, 200)
    )
    const r3 = await run('knowledge_brief', { query: '随便', trivial: true })
    yes('B7 trivial → 档 0', /"tier": 0/.test(r3.content) && r3.reqproposal === undefined, r3.content.slice(0, 80))
    const r4 = await run('knowledge_brief', {})
    eq('B8 空 query 报错', r4.isError, true)
    return
  }

  if (scen === 'disabled') {
    plantWorkspace()
    writeBoard([])
    fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
    fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ knowledge: { enabled: false } }))
    const s = await run('knowledge_search', { query: 'widget' })
    yes('O1 关闭时 knowledge_search 回「已关闭」且不检索', s.content.includes('知识模块已关闭') && !s.content.includes('src/widget.ts'), s.content)
    const b = await run('knowledge_brief', { query: 'widget' })
    yes('O2 关闭时 knowledge_brief 回空壳简报并写明原因', b.isError !== true && /"tier": 1/.test(b.content) && b.content.includes('知识模块已关闭'), b.content.slice(0, 200))
    const w = await run('knowledge_write', { title: 't', body: 'b' })
    eq('O3 关闭时 knowledge_write 拒绝且不出种子', [w.isError, w.reqproposal], [true, undefined])
    return
  }

  if (scen === 'board-create-hint') {
    plantWorkspace()
    writeBoard([])
    const r = await run('board_create', { title: '新需求', project: 'p1', cardType: 'item', kind: 'req' })
    yes('H1 建成工作项', r.isError !== true, r.content.slice(0, 120))
    yes('H2 回执带 knowledge_brief 提示', r.content.includes('knowledge_brief'), r.content)
    yes('H3 只加一句提示、不自动触发（不出现 reqresearch 种子）', r.reqproposal === undefined || r.reqproposal.kind !== 'reqresearch', JSON.stringify(r.reqproposal && r.reqproposal.kind))
    eq('H4 草稿转正种子仍照旧出', r.reqproposal && r.reqproposal.kind, 'reqdraft')
    const c = await run('board_create', { title: '新归类', project: 'p1', cardType: 'category' })
    yes('H5 归类卡回执不带这句提示', c.isError !== true && !c.content.includes('knowledge_brief'), c.content.slice(0, 120))
    return
  }

  if (scen === 'mcp-query') {
    eq('M1 findConnectedTools 已导出', typeof T.findConnectedTools, 'function')
    eq('M2 未连接任何 MCP 时返回空数组', T.findConnectedTools('anysearch'), [])
    eq('M3 传工具名片段也返回空数组（不写死工具全名）', T.findConnectedTools('anysearch', 'search'), [])
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['search', 'get', 'write-proposal', 'brief-tool', 'disabled', 'board-create-hint', 'mcp-query']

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
    const root = path.join(os.tmpdir(), `deva-ktl-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
