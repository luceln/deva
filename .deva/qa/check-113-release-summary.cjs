#!/usr/bin/env node
/**
 * 判据：#113 变更汇总（release:summary）主进程数据层。
 *
 * 锁这些事：
 *   1. 基线按**版本序**取最新 `v*` tag（不是日期序），区间 `基线..HEAD`，`ahead` = 提交数、各组提交数之和 = ahead；
 *   2. 无 tag → 退回 main 并在 note 标注「没有发版 tag，基线回退到 main」；无 tag 且无 main → 「没有发版基线」空态；
 *   3. 卡号聚合：`Deva-N` 归到对应卡并带完整 cardRef；无卡号按 `type(scope)` 归并、cardRef=null；
 *   4. 已删卡：提交里提到 `Deva-N` 但看板没有 → cardRef 非空、title=''、cardId=''（界面显示「#N 已不存在」）；
 *   5. 新建卡：`createdAt >= baseTime` 出现、`baseTime` 之前不出现；回收站排除；createdAt 降序；
 *   6. 半成品 6 项机械判据命中的卡带 cardRef；已结项的卡不算半成品；
 *   7. 无 root / 找不到项目时 cardSource='none'、newCards/cards/halfDone 为空、groups 无 cardRef；
 *   8. 未提交段：脏工作区只报文件数与增删行数；
 *   9. 同 HEAD 下 AI 工具回执与 `computeReleaseSummary` 函数结果逐字段相等（面板与工具同一份计算）。
 *
 * 反向注入（`--break=`，esbuild 只改内存源码）：
 *   - `date-order`：`--sort=-v:refname` 改成 `--sort=-creatordate` → version-order 场景红；
 *   - `no-main-fallback`：`if (mainSha)` 恒假 → no-tag 场景红；
 *   - `newcard-anytime`：`c.createdAt >= baseTime` 恒真 → newcard 边界场景红。
 *
 * 用法：`node .deva/qa/check-113-release-summary.cjs [--break=<name>]`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC_SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', '113-release-summary')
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

const STUB_MCP_TS = `
export interface ConnectedMcpTool { fqName: string; origName: string }
export function findConnectedTools(): ConnectedMcpTool[] { return [] }
export async function dispatchMcpTool(): Promise<{ content: string; isError?: boolean }> {
  return { content: '', isError: false }
}
`

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const stubFile = path.join(BUNDLE_DIR, 'stub-mcp-113.ts')
  fs.writeFileSync(stubFile, STUB_MCP_TS)
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  const J = (p) => JSON.stringify(path.join(SRC_MAIN, p))
  fs.writeFileSync(
    entry,
    `export * from ${J('release-summary')}\n` +
      `export { executeTool } from ${J('tools')}\n`
  )
  const plugins = [
    {
      name: 'stub-mcp',
      setup(b) {
        b.onResolve({ filter: /^\.\/mcp$/ }, (args) => {
          if (/research-brief\.ts$/.test(args.importer) || /tools\.ts$/.test(args.importer)) return { path: stubFile }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    const replace = (src, from, to) => {
      if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
      return src.replace(from, to)
    }
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]release-summary\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'date-order') {
            src = replace(src, "'--sort=-v:refname'", "'--sort=-creatordate'")
          } else if (BREAK === 'no-main-fallback') {
            src = replace(src, '  if (mainSha) {', '  if (false) {')
          } else if (BREAK === 'newcard-anytime') {
            src = replace(src, 'c.createdAt >= baseTime', 'c.createdAt >= 0')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const r = await esbuild.build({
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
  })
  fs.writeFileSync(BUNDLE, r.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

/* ── git 夹具 ─────────────────────────────────────────────────────────────── */
const DAY = 24 * 3600
function git(cwd, args, dateSec) {
  const env = { ...process.env }
  if (dateSec) {
    const s = `@${dateSec} +0000`
    env.GIT_AUTHOR_DATE = s
    env.GIT_COMMITTER_DATE = s
  }
  return spawnSync('git', args, { cwd, encoding: 'utf8', env })
}
function writeFile(root, rel, body) {
  const p = path.join(root, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, body)
}
function commit(root, msg, file, dateSec) {
  writeFile(root, file, `// ${msg} ${dateSec}\n`)
  git(root, ['add', '-A'])
  const r = git(root, ['commit', '-q', '-m', msg], dateSec)
  if (r.status !== 0) throw new Error('git commit 失败：' + (r.stderr || r.stdout))
}
function initRepo(root) {
  fs.mkdirSync(root, { recursive: true })
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'qa@example.test'])
  git(root, ['config', 'user.name', 'QA'])
  git(root, ['config', 'commit.gpgsign', 'false'])
}
const commitTimeSec = (root, ref) => Number(git(root, ['show', '-s', '--format=%ct', ref]).stdout.trim())

function actor() {
  return { id: 'user', name: '用户' }
}
function card(over) {
  return {
    id: 'card_x',
    seq: 1,
    title: '卡',
    kind: 'req',
    cardType: 'item',
    projectId: 'p1',
    column: 'building',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 1,
    comments: [],
    creator: actor(),
    ...over
  }
}
function plantBoard(root, cards, extraProjects) {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  const projects =
    extraProjects !== undefined
      ? extraProjects
      : [{ id: 'p1', name: 'QA 项目', root, createdAt: 1, updatedAt: 1 }]
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify({ version: 1, lastSeq: 0, projects, cards }, null, 2)
  )
}

/* ── 场景 ─────────────────────────────────────────────────────────────────── */
const wsRoot = () => path.join(process.env.DEVA_HOME, 'ws')

/** 标准仓库：tag v1.0.0（版本序最新）→ 4 个提交；卡 10 半成品、卡 21 已结项、卡 30/31 新建卡、Deva-999 已删。 */
function plantStandardRepo(root) {
  initRepo(root)
  commit(root, 'chore: 初始提交', 'a.txt', 1000 * DAY)
  git(root, ['tag', 'v1.0.0'])
  commit(root, 'feat(board): 列滚动条不再挤压卡片 Deva-10 / overlay the column scrollbar', 'b.txt', 1001 * DAY)
  commit(root, 'fix(board): 空列宽度缓存没随容器更新 Deva-21 / stale cached width', 'c.txt', 1002 * DAY)
  commit(root, 'chore: 统一导入失败文案口径 / unify import failure copy', 'd.txt', 1003 * DAY)
  commit(root, 'fix: 已删需求的历史提交 Deva-999 / legacy commit of deleted card', 'e.txt', 1004 * DAY)
}

async function scenarioTag() {
  const B = require(BUNDLE)
  const root = wsRoot()
  plantStandardRepo(root)
  const baseSec = commitTimeSec(root, 'v1.0.0')
  const baseMs = baseSec * 1000
  plantBoard(root, [
    card({
      id: 'card_10',
      seq: 10,
      title: '列滚动条不再挤压卡片',
      column: 'building',
      createdAt: baseMs - 10 * DAY * 1000,
      verifications: [{ id: 'v1', title: '宽度', category: 'positive', result: 'pending', createdAt: 1 }],
      testCommand: 'node -v'
    }),
    card({
      id: 'card_21',
      seq: 21,
      title: '空列宽度缓存没随容器更新',
      kind: 'bug',
      column: 'clarified',
      createdAt: baseMs - 10 * DAY * 1000,
      closedAt: baseMs - 1 * DAY * 1000
    }),
    card({ id: 'card_30', seq: 30, title: '新建需求', column: 'clarify', createdAt: baseMs + 1000 }),
    card({ id: 'card_31', seq: 31, title: '基线之前的卡', column: 'clarify', createdAt: baseMs - 1000 })
  ])
  fs.appendFileSync(path.join(root, 'a.txt'), 'dirty line\n')

  const s = await B.computeReleaseSummary(root)
  eq('T1 base.kind=tag', s.base.kind, 'tag')
  eq('T2 base.name=v1.0.0', s.base.name, 'v1.0.0')
  eq('T3 ahead=4', s.ahead, 4)
  const sumCommits = s.groups.reduce((n, g) => n + g.commits.length, 0)
  eq('T4 各组提交数之和=ahead', sumCommits, s.ahead)

  const g10 = s.groups.find((g) => g.cardRef && g.cardRef.seq === 10)
  yes('T5 卡号归到 #10 且带完整 cardRef', !!g10 && g10.cardRef.cardId === 'card_10' && g10.cardRef.kind === 'req', JSON.stringify(g10 && g10.cardRef))
  const gScope = s.groups.find((g) => g.kind === 'scope')
  yes('T6 无卡号按 type(scope) 归并、cardRef=null', !!gScope && gScope.cardRef === null && /chore/.test(gScope.title), JSON.stringify(gScope && gScope.title))
  const gDel = s.groups.find((g) => g.cardRef && g.cardRef.seq === 999)
  yes('T7 已删卡：cardRef 非空、title=""、cardId=""', !!gDel && gDel.cardRef.title === '' && gDel.cardRef.cardId === '', JSON.stringify(gDel && gDel.cardRef))

  const newSeqs = s.newCards.map((n) => n.cardRef.seq)
  yes('T8 新建卡含 createdAt=baseTime+1 的卡', newSeqs.includes(30), JSON.stringify(newSeqs))
  yes('T9 新建卡排除 createdAt<baseTime 的卡', !newSeqs.includes(31), JSON.stringify(newSeqs))

  const halfSeqs = s.halfDone.map((r) => r.seq)
  yes('T10 半成品含 card_10（building + 待验 + 测试门未过）', halfSeqs.includes(10), JSON.stringify(halfSeqs))
  yes('T11 已结项 card_21 不算半成品', !halfSeqs.includes(21), JSON.stringify(halfSeqs))
  const stat10 = s.cards.find((c) => c.cardRef.seq === 10)
  yes('T12 card_10 带半成品理由', !!stat10 && stat10.halfDoneReason.length > 0, stat10 && stat10.halfDoneReason)

  yes('T13 未提交段报文件数>0、增行>0', s.uncommitted.files >= 1 && s.uncommitted.additions >= 1, JSON.stringify(s.uncommitted))

  const cardIds = s.cards.map((c) => c.cardRef.cardId)
  const uniq = new Set(cardIds)
  eq('T14 卡片集合按 cardId 去重', cardIds.length, uniq.size)
}

async function scenarioVersionOrder() {
  const B = require(BUNDLE)
  const root = wsRoot()
  initRepo(root)
  commit(root, 'chore: A', 'a.txt', 1001 * DAY)
  git(root, ['tag', 'v1.10.0'])
  commit(root, 'chore: B', 'b.txt', 1003 * DAY)
  git(root, ['tag', 'v1.9.0'])
  commit(root, 'chore: C', 'c.txt', 1005 * DAY)
  plantBoard(root, [], [{ id: 'p1', name: 'QA', root, createdAt: 1, updatedAt: 1 }])
  const s = await B.computeReleaseSummary(root)
  eq('V1 版本序取最新（v1.10.0 > v1.9.0），不是日期序', s.base.name, 'v1.10.0')
  eq('V2 区间=v1.10.0..HEAD 的提交数=2', s.ahead, 2)
}

async function scenarioNoTag() {
  const B = require(BUNDLE)
  const root = wsRoot()
  initRepo(root)
  commit(root, 'chore: 基线提交', 'a.txt', 1001 * DAY)
  git(root, ['branch', '-M', 'main'])
  git(root, ['checkout', '-q', '-b', 'dev'])
  commit(root, 'feat: 新功能 / new feature', 'b.txt', 1002 * DAY)
  plantBoard(root, [], [{ id: 'p1', name: 'QA', root, createdAt: 1, updatedAt: 1 }])
  const s = await B.computeReleaseSummary(root)
  eq('N1 无 tag 回退 main', s.base.kind, 'main')
  yes('N2 note 标注回退 main', /回退到 main/.test(s.note), s.note)
  eq('N3 区间 main..HEAD 提交数=1', s.ahead, 1)
}

async function scenarioNoBaseline() {
  const B = require(BUNDLE)
  const root = wsRoot()
  initRepo(root)
  git(root, ['checkout', '-q', '-b', 'dev'])
  commit(root, 'feat: 只有 dev', 'a.txt', 1001 * DAY)
  plantBoard(root, [], [{ id: 'p1', name: 'QA', root, createdAt: 1, updatedAt: 1 }])
  const s = await B.computeReleaseSummary(root)
  eq('B1 无 tag 且无 main → base.kind=none', s.base.kind, 'none')
  yes('B2 note 写「没有发版基线」', /没有发版基线/.test(s.note), s.note)
  eq('B3 不给空表以外的假数据：ahead=0/groups 空', [s.ahead, s.groups.length], [0, 0])
}

async function scenarioNone() {
  const B = require(BUNDLE)
  const root = wsRoot()
  initRepo(root)
  commit(root, 'chore: 初始提交', 'a.txt', 1000 * DAY)
  git(root, ['tag', 'v1.0.0'])
  commit(root, 'feat: x Deva-10 / y', 'b.txt', 1001 * DAY)
  /* 绑定的项目根是别的目录 → 传进来的 repo 匹配不到项目 → cardSource='none'（有基线，仍出功能线/未提交） */
  plantBoard(root, [], [{ id: 'p1', name: '别的项目', root: path.join(root, '..', 'other'), createdAt: 1, updatedAt: 1 }])
  const s = await B.computeReleaseSummary(root)
  eq('X1 找不到项目 → cardSource=none', s.cardSource, 'none')
  yes('X2 note 写「没接入看板」', /没接入看板/.test(s.note), s.note)
  eq('X3 newCards/cards/halfDone 空', [s.newCards.length, s.cards.length, s.halfDone.length], [0, 0, 0])
  yes('X4 groups 无 cardRef', s.groups.every((g) => g.cardRef === null), JSON.stringify(s.groups.map((g) => g.cardRef)))
  yes('X5 只出功能线（groups 非空，按 type 归并）', s.groups.length >= 1, String(s.groups.length))
}

async function scenarioNoRoot() {
  const B = require(BUNDLE)
  plantBoard(null, [], [])
  const s = await B.computeReleaseSummary(undefined)
  eq('R1 无 root 且无绑定项目 → cardSource=none', s.cardSource, 'none')
  eq('R2 空壳：ahead=0/groups 空', [s.ahead, s.groups.length], [0, 0])
}

async function scenarioToolEquality() {
  const B = require(BUNDLE)
  const root = wsRoot()
  plantStandardRepo(root)
  const baseMs = commitTimeSec(root, 'v1.0.0') * 1000
  plantBoard(root, [card({ id: 'card_10', seq: 10, title: '列滚动条', column: 'building', createdAt: baseMs - 10 * DAY * 1000 })])
  const ctx = { sessionId: 'sess-113', workspaceRoot: root, personaId: 'qa', memoryScopeRoot: root }
  const direct = await B.computeReleaseSummary(root)
  const r = await B.executeTool('release_summary', { root }, ctx)
  const viaTool = JSON.parse(r.content)
  eq('E1 工具回执与函数结果逐字段相等', viaTool, direct)
  const r2 = await B.executeTool('release_summary', { root }, ctx)
  eq('E2 同 HEAD 再取一次仍相等（幂等）', JSON.parse(r2.content), direct)
}

/* ── 运行 ─────────────────────────────────────────────────────────────────── */
async function runScenario(scen) {
  const map = {
    tag: scenarioTag,
    'version-order': scenarioVersionOrder,
    'no-tag': scenarioNoTag,
    'no-baseline': scenarioNoBaseline,
    none: scenarioNone,
    'no-root': scenarioNoRoot,
    'tool-eq': scenarioToolEquality
  }
  const fn = map[scen]
  if (!fn) throw new Error('未知场景 ' + scen)
  await fn()
}

const SCENARIOS = ['tag', 'version-order', 'no-tag', 'no-baseline', 'none', 'no-root', 'tool-eq']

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
    const root = path.join(os.tmpdir(), `deva-n113-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    rows.push({ scen, code: child.status, fails, passes })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const totalFail = rows.reduce((n, r) => n + (r.code === 0 ? 0 : Math.max(1, r.fails)), 0)
  const totalPass = rows.reduce((n, r) => n + r.passes, 0)
  console.log(`\n${totalFail === 0 ? 'PASS' : 'FAIL'} —— ${totalPass} PASS, ${totalFail} FAIL（--break=${BREAK || '无'}）`)
  process.exit(totalFail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
