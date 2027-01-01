#!/usr/bin/env node
/**
 * 判据：#4 建项目工具（board_create_project）+ #94 单卡跨项目迁移（board_move_card）服务层。
 *
 * 锁两件事：
 *   1. **建项目**：复用 `createProject`——成功建出（name / root / id）；同 root 重名被拒并点名撞了谁；
 *      空名 / 全空白被拒。错误文案来自 `createProject`，工具层不另造一份。
 *   2. **迁卡**（`moveCardToProject`）：
 *      · 工作项（item）跨项目后 projectId 变，其它字段（seq / 列 / 草稿 / 决策 / 提交 / 验收 / 里程碑 / 评论）不变；
 *        原来挂的归类留在旧项目 → parentId / childOrder / childState / shelvedAt 一并清空，并回带原归类信息；
 *      · 归类（category）迁走时其名下工作项一起迁，parentId 关系保持；
 *      · 迁进归档项目被拒、目标项目不存在被拒（都零改动）；同项目幂等（不写盘）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 board-project.ts 源码）：
 *   - `no-parent-clear`：工作项迁移时不清 parentId → item 场景红（parentId 未清、无原归类信息）；
 *   - `no-archive-check`：不拦归档项目 → 归档场景红（迁进归档项目没有被拒）；
 *   - `no-children-move`：归类迁移时不带其下工作项 → 归类场景红（工作项 projectId 没跟着变）。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME：board-store 的 `loaded` / 基线是进程级懒加载，同进程换盘不可靠。
 *
 * 用法：`node .deva/qa/check-board-project-tools.cjs`（退出码 0 = 全过）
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
const { CHAT_STORE_STUB } = require('./lib/updater-harness.cjs')
const MODE = process.argv[2] || ''
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'board-project-tools')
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

const boardFile = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardFile(), 'utf8'))
const writeBoard = (b) => fs.writeFileSync(boardFile(), JSON.stringify({ version: 1, ...b }, null, 2))
const cardOn = (id) => readBoard().cards.find((c) => c.id === id)

const mkCard = (o) => ({
  id: o.id,
  seq: o.seq ?? 1,
  title: o.title ?? '卡',
  kind: 'req',
  column: o.column ?? 'clarify',
  draft: o.draft ?? false,
  dragged: false,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000,
  revision: 0,
  comments: [],
  decisions: [],
  claims: [],
  ...(o.extra || {})
})

const PROJECT = (id, name, o) => ({ id, name, root: (o && o.root) ?? null, createdAt: 1, updatedAt: 1, ...((o && o.archivedAt) ? { archivedAt: o.archivedAt } : {}) })

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-project'))}\n` +
      `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}\n`
  )
  const chatStub = path.join(BUNDLE_DIR, 'chat-store-stub.ts')
  fs.writeFileSync(chatStub, CHAT_STORE_STUB)
  const plugins = [
    {
      name: 'stub-chat-store',
      setup(b) {
        b.onResolve({ filter: /^\.\/chat-store$/ }, (args) => {
          if (/board-(store|project)\.ts$/.test(args.importer)) return { path: chatStub }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]board-project\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（board-project.ts）：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-parent-clear') {
            must('    if (c.parentId) {', '    if (false) {')
          } else if (BREAK === 'no-archive-check') {
            must('  const targetArchived = target.archivedAt !== undefined', '  const targetArchived = false')
          } else if (BREAK === 'no-children-move') {
            must('      if (child.parentId !== c.id) continue', '      if (true) continue')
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
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: BUNDLE,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

function runScenario(scen) {
  const B = require(BUNDLE)
  const { createProject, moveCardToProject, ensureLoaded, listProjects } = B

  if (scen === 'create-project-ok') {
    writeBoard({ lastSeq: 0, cards: [], projects: [] })
    ensureLoaded()
    const r = createProject({ name: '独立看板', root: 'E:\\repo' })
    yes('CP1 建项目成功', r.ok === true, JSON.stringify(r && r.reason))
    if (r.ok) {
      eq('CP2 名称归一', r.card.name, '独立看板')
      eq('CP3 根目录记录', r.card.root, 'E:\\repo')
      yes('CP4 铸出新项目 id', typeof r.card.id === 'string' && r.card.id.length > 0, r.card.id)
    }
    const d = readBoard()
    eq('CP5 落盘：项目在 board.json 里', d.projects.map((p) => p.name).includes('独立看板'), true)
    return
  }

  if (scen === 'create-project-dup-and-empty') {
    writeBoard({ lastSeq: 0, cards: [], projects: [] })
    ensureLoaded()
    const a = createProject({ name: 'A', root: null })
    yes('CD0 先建一个 A（无 root）成功', a.ok === true, JSON.stringify(a && a.reason))
    const dup = createProject({ name: 'A' })
    eq('CD1 同目录同名重名被拒', dup.ok, false)
    yes('CD2 重名错误点名撞了谁（reason=invalid 且 message 带同名项目）', dup.ok === false && dup.reason === 'invalid' && /同名项目/.test(dup.message || ''), dup.message)
    const empty = createProject({ name: '   ' })
    eq('CD3 空名（全空白）被拒', empty.ok, false)
    yes('CD4 空名错误透传 createProject 的「不能为空」', empty.ok === false && /不能为空/.test(empty.message || ''), empty.message)
    return
  }

  if (scen === 'move-item-across') {
    writeBoard({
      lastSeq: 2,
      projects: [PROJECT('p1', 'P1'), PROJECT('p2', 'P2')],
      cards: [
        mkCard({
          id: 'cat1',
          seq: 1,
          title: '归类',
          column: 'clarify',
          extra: { projectId: 'p1', cardType: 'category' }
        }),
        mkCard({
          id: 'i1',
          seq: 2,
          title: '工作项甲',
          column: 'building',
          extra: {
            projectId: 'p1',
            cardType: 'item',
            parentId: 'cat1',
            childOrder: 3,
            childState: 'doing',
            shelvedAt: 1700000000005,
            commits: [{ sha: 'abc', message: 'feat: x', at: 1 }],
            decisions: [{ id: 'd1', conclusion: '用 A', reason: 'r', scope: 's', status: 'confirmed' }],
            verifications: [{ id: 'v1', title: '用例', category: 'positive', result: 'pass', createdAt: 1700000000001 }],
            milestones: [{ id: 'm1', at: 1, stage: 'build', title: '进入实现' }],
            comments: [{ id: 'cm1', authorId: 'user', authorName: '用户', body: '看看', createdAt: 1 }]
          }
        })
      ]
    })
    ensureLoaded()
    const before = cardOn('i1')
    const r = moveCardToProject('i1', 'p2')
    yes('MI1 迁移成功', r.ok === true, JSON.stringify(r && r.reason))
    const after = cardOn('i1')
    eq('MI2 projectId 改为 p2', after.projectId, 'p2')
    eq('MI3 归类留在旧项目 p1', cardOn('cat1').projectId, 'p1')
    eq('MI4 parentId 被清空', after.parentId, undefined)
    eq('MI5 childOrder 被清空', after.childOrder, undefined)
    eq('MI6 childState 被清空', after.childState, undefined)
    eq('MI7 shelvedAt 被清空', after.shelvedAt, undefined)
    eq('MI8 seq 不变', after.seq, before.seq)
    eq('MI9 column 不变', after.column, 'building')
    eq('MI10 draft 不变', after.draft, false)
    eq('MI11 提交不变', JSON.stringify(after.commits), JSON.stringify(before.commits))
    eq('MI12 决策不变', JSON.stringify(after.decisions), JSON.stringify(before.decisions))
    eq('MI13 验收不变', JSON.stringify(after.verifications), JSON.stringify(before.verifications))
    eq('MI14 里程碑不变', JSON.stringify(after.milestones), JSON.stringify(before.milestones))
    eq('MI15 评论不变', JSON.stringify(after.comments), JSON.stringify(before.comments))
    yes(
      'MI16 回执带「已从原归类移出」的原归类信息',
      !!r.outcome && r.outcome.parentClearedFrom && r.outcome.parentClearedFrom.id === 'cat1' && r.outcome.parentClearedFrom.seq === 1,
      r.outcome && JSON.stringify(r.outcome.parentClearedFrom)
    )
    eq('MI17 回执类型 item、随迁子卡 0', !!r.outcome && r.outcome.cardType === 'item' && r.outcome.childCount === 0, true)
    return
  }

  if (scen === 'move-category-with-children') {
    writeBoard({
      lastSeq: 3,
      projects: [PROJECT('p1', 'P1'), PROJECT('p2', 'P2')],
      cards: [
        mkCard({ id: 'cat1', seq: 1, title: '归类', column: 'clarify', extra: { projectId: 'p1', cardType: 'category' } }),
        mkCard({ id: 'a', seq: 2, title: '工作项甲', extra: { projectId: 'p1', cardType: 'item', parentId: 'cat1', childOrder: 1 } }),
        mkCard({ id: 'b', seq: 3, title: '工作项乙', extra: { projectId: 'p1', cardType: 'item', parentId: 'cat1', childOrder: 2 } })
      ]
    })
    ensureLoaded()
    const r = moveCardToProject('cat1', 'p2')
    yes('MC1 归类迁移成功', r.ok === true, JSON.stringify(r && r.reason))
    eq('MC2 归类 projectId 改为 p2', cardOn('cat1').projectId, 'p2')
    eq('MC3 工作项甲一起迁到 p2', cardOn('a').projectId, 'p2')
    eq('MC4 工作项乙一起迁到 p2', cardOn('b').projectId, 'p2')
    eq('MC5 工作项甲的 parentId 仍指向归类', cardOn('a').parentId, 'cat1')
    eq('MC6 工作项乙的 parentId 仍指向归类', cardOn('b').parentId, 'cat1')
    eq('MC7 归类 seq / 列不变', { seq: cardOn('cat1').seq, column: cardOn('cat1').column }, { seq: 1, column: 'clarify' })
    eq('MC8 回执类型 category、随迁 2 张', !!r.outcome && r.outcome.cardType === 'category' && r.outcome.childCount === 2, true)
    return
  }

  if (scen === 'move-to-archived-rejected') {
    writeBoard({
      lastSeq: 1,
      projects: [PROJECT('p1', 'P1'), PROJECT('pArch', '归档项目', { archivedAt: 1700000009999 })],
      cards: [mkCard({ id: 'a', seq: 1, extra: { projectId: 'p1', cardType: 'item' } })]
    })
    ensureLoaded()
    const r = moveCardToProject('a', 'pArch')
    eq('MA1 迁进归档项目被拒', r.ok, false)
    yes('MA2 拒绝原因提到「已归档」', r.ok === false && /已归档/.test(r.message || ''), r.message)
    eq('MA3 卡仍在原项目（零改动）', cardOn('a').projectId, 'p1')
    return
  }

  if (scen === 'move-to-missing-rejected') {
    writeBoard({
      lastSeq: 1,
      projects: [PROJECT('p1', 'P1')],
      cards: [mkCard({ id: 'a', seq: 1, extra: { projectId: 'p1', cardType: 'item' } })]
    })
    ensureLoaded()
    const r = moveCardToProject('a', 'nope')
    eq('MM1 目标项目不存在被拒', r.ok, false)
    yes('MM2 拒绝原因提到「不存在」', r.ok === false && /不存在/.test(r.message || ''), r.message)
    eq('MM3 卡仍在原项目（零改动）', cardOn('a').projectId, 'p1')
    return
  }

  if (scen === 'move-same-project-idempotent') {
    writeBoard({
      lastSeq: 1,
      projects: [PROJECT('p1', 'P1')],
      cards: [mkCard({ id: 'a', seq: 1, extra: { projectId: 'p1', cardType: 'item' } })]
    })
    ensureLoaded()
    const beforeUpdated = cardOn('a').updatedAt
    const r = moveCardToProject('a', 'p1')
    yes('MS1 同项目幂等成功', r.ok === true, JSON.stringify(r && r.reason))
    eq('MS2 回执 sameProject=true', !!r.outcome && r.outcome.sameProject === true, true)
    eq('MS3 projectId 仍是 p1', cardOn('a').projectId, 'p1')
    eq('MS4 未写盘（updatedAt 不变）', cardOn('a').updatedAt, beforeUpdated)
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = [
  'create-project-ok',
  'create-project-dup-and-empty',
  'move-item-across',
  'move-category-with-children',
  'move-to-archived-rejected',
  'move-to-missing-rejected',
  'move-same-project-idempotent'
]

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
    const root = path.join(os.tmpdir(), `deva-bpt-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app')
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
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(30)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
