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
 *   9. 同 HEAD 下 AI 工具回执与 `computeReleaseSummary` 函数结果逐字段相等（面板与工具同一份计算）；
 *  10. 归类派生状态 categoryStatus（#150）：empty/backlog/in-progress/done/closed 五个阶段、计数与 childStates；
 *  11. 发版完整性 incomplete：只查本次涉及归类（提交 / 新建 / 有 doing 子卡），未涉及的 backlog 不报，
 *      搁置只计 shelved 不阻塞，已结项 / 回收站里的归类不进，无归类场景为空；
 *  12. ReleaseCardRef.parentSeq：工作项引用（功能线 / 卡片视图 / 半成品 / 新建卡 / incomplete.open）
 *      能标所属归类；独立卡与归类本身不带。
 *
 * ## 与 check-150 的分工（去掉重复断言）
 *
 * 本文件只验 **release-summary 数据层**：`categoryStatus` 纯函数的规则矩阵（C 组）与
 * `incomplete` 的聚合规则（I 组，含 backlog 不误报、搁置不阻塞、doing/新建触发、parentSeq）。
 * **父子互锁**（`setChildState` / `setChildShelved` / `assignChild` 对已结项归类的拒绝）已
 * 移到 `check-150-board-link.cjs`（它是「集成 / 互锁」判据，用真 git 区间 + 真 board.json 跑端到端），
 * 本文件不再重复验 `board-child.ts`。
 *
 * 反向注入（`--break=`，esbuild 只改内存源码）：
 *   - `date-order`：`--sort=-v:refname` 改成 `--sort=-creatordate` → version-order 场景红；
 *   - `no-main-fallback`：`if (mainSha)` 恒假 → no-tag 场景红；
 *   - `newcard-anytime`：`c.createdAt >= baseTime` 恒真 → newcard 边界场景红；
 *   - `no-incomplete`：incomplete 恒为空 → incomplete 场景红；
 *   - `all-categories`：所有归类都当涉及 → 未涉及 backlog 不误报的断言红；
 *   - `shelved-blocks`：`shared/board-gates.ts` 的 openChildren 不再排除搁置 → 只搁置不阻塞的断言红；
 *   - `no-parent-seq`：cardRefOf 不写 parentSeq → parentSeq 断言红；
 *   - `no-doing-trigger`：不按 doing 子卡纳入归类 → doing 触发断言红；
 *   - `discarded-incomplete`：回收站归类不再排除 → I18 红；
 *   - `no-closed-stage`：categoryStatus 不返回 closed → 阶段断言红。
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
  const JS = (p) => JSON.stringify(path.join(SRC_SHARED, p))
  fs.writeFileSync(
    entry,
    `export * from ${J('release-summary')}\n` +
      `export { executeTool } from ${J('tools')}\n` +
      `export { categoryStatus, categoryProgress } from ${JS('board-shared-logic')}\n`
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
          } else if (BREAK === 'no-incomplete') {
            src = replace(
              src,
              'incomplete: collectIncomplete(projectCards, groups, newCards, cardSource, all),',
              'incomplete: [],'
            )
          } else if (BREAK === 'all-categories') {
            src = replace(src, 'for (const catId of touched) {', 'for (const catId of all.filter(isCategoryOf).map((c) => c.id)) {')
          } else if (BREAK === 'no-parent-seq') {
            src = replace(src, "...(typeof parentSeq === 'number' ? { parentSeq } : {})", '...{}')
          } else if (BREAK === 'no-doing-trigger') {
            src = replace(
              src,
              "if (c.childState === 'doing' && c.parentId && allById.has(c.parentId)) touched.add(c.parentId)",
              'if (false) touched.add(c.parentId)'
            )
          } else if (BREAK === 'discarded-incomplete') {
            src = replace(src, 'if (cat.discardedAt) continue', 'if (false) continue')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]shared[\\/]board-shared-logic\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'no-closed-stage') {
            src = replace(src, "else if (opts?.closed) stage = 'closed'", "else if (false) stage = 'closed'")
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        /* shelved-blocks：`openChildren` 不再滤搁置（#150 起这段逻辑迁到了 board-gates.ts，锚点跟着搬过来）。 */
        b.onLoad({ filter: /[\\/]shared[\\/]board-gates\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'shelved-blocks') {
            src = replace(src, '  return liveChildren(parentId, cards).filter(isOpenChild)', '  return liveChildren(parentId, cards)')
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
  eq('T15 无归类场景 incomplete 为空', s.incomplete, [])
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
  eq('X6 无看板场景 incomplete 为空', s.incomplete, [])
}

async function scenarioNoRoot() {
  const B = require(BUNDLE)
  plantBoard(null, [], [])
  const s = await B.computeReleaseSummary(undefined)
  eq('R1 无 root 且无绑定项目 → cardSource=none', s.cardSource, 'none')
  eq('R2 空壳：ahead=0/groups 空', [s.ahead, s.groups.length], [0, 0])
  eq('R3 无 root incomplete 为空', s.incomplete, [])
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

/* ── #150 归类状态 / 发版完整性 / 结项互锁 ───────────────────────────────── */

async function scenarioCategoryStatus() {
  const B = require(BUNDLE)
  const kid = (state, shelved) => ({ childState: state, ...(shelved ? { shelvedAt: 123 } : {}) })

  const e0 = B.categoryStatus([])
  eq('C1 空归类 stage=empty', e0.stage, 'empty')
  eq('C2 空归类计数全 0', [e0.total, e0.delivered, e0.dropped, e0.shelved, e0.open], [0, 0, 0, 0, 0])
  eq('C3 childStates 四态齐全', e0.childStates, { pending: 0, doing: 0, done: 0, dropped: 0 })
  eq('C4 已结项空归类 stage=closed', B.categoryStatus([], { closed: true }).stage, 'closed')

  const b = B.categoryStatus([kid(), kid(), kid()])
  eq('C5 全 pending 无活动 stage=backlog', b.stage, 'backlog')
  eq('C6 backlog 计数', [b.total, b.open, b.delivered, b.dropped, b.shelved], [3, 3, 0, 0, 0])
  eq(
    'C7 有活动 opts.active → in-progress',
    B.categoryStatus([kid(), kid()], { active: true }).stage,
    'in-progress'
  )
  eq('C8 doing 子卡 → in-progress', B.categoryStatus([kid('doing')]).stage, 'in-progress')
  eq('C9 已有 done → in-progress', B.categoryStatus([kid('done'), kid()]).stage, 'in-progress')

  const d = B.categoryStatus([kid('done'), kid('dropped'), kid('pending', true)])
  eq('C10 只余 done/dropped/搁置 → done', d.stage, 'done')
  eq('C11 done/dropped/shelved/open/total 计数', [d.delivered, d.dropped, d.shelved, d.open, d.total], [1, 1, 1, 0, 3])
  eq('C12 搁置项 childStates 仍按原状态计', d.childStates, { pending: 1, doing: 0, done: 1, dropped: 1 })
  eq('C13 done 优先于 closed', B.categoryStatus([kid('done'), kid('dropped')], { closed: true }).stage, 'done')
  eq('C14 已结项且仍有未结算 → closed', B.categoryStatus([kid(), kid('doing')], { closed: true }).stage, 'closed')

  const m = B.categoryStatus([
    kid('pending'),
    kid('doing'),
    kid('done'),
    kid('dropped'),
    kid('pending', true),
    kid('done', true)
  ])
  eq(
    'C15 混合计数与 childStates（搁置按原状态计、不计 delivered/dropped/open）',
    {
      total: m.total,
      delivered: m.delivered,
      dropped: m.dropped,
      shelved: m.shelved,
      open: m.open,
      cs: m.childStates
    },
    {
      total: 6,
      delivered: 1,
      dropped: 1,
      shelved: 2,
      open: 2,
      cs: { pending: 2, doing: 1, done: 2, dropped: 1 }
    }
  )
  eq('C16 缺省 childState 按 pending', B.categoryStatus([{}]).childStates.pending, 1)
  const u = B.categoryStatus(undefined)
  eq('C17 undefined 安全 → empty', [u.stage, u.total, u.open], ['empty', 0, 0])
  eq(
    'C18 categoryProgress 兼容口径未变',
    B.categoryProgress([kid('done'), kid('dropped'), kid('pending', true), kid()]),
    { delivered: 1, dropped: 1, total: 4 }
  )
}

function plantIncompleteRepo(root) {
  initRepo(root)
  commit(root, 'chore: 初始提交', 'a.txt', 1000 * DAY)
  git(root, ['tag', 'v1.0.0'])
  commit(root, 'feat(board): 支付工作项 Deva-101 / payment child', 'b.txt', 1001 * DAY)
  commit(root, 'fix(board): 已结算归类工作项 Deva-203 / settled child', 'c.txt', 1002 * DAY)
  commit(root, 'feat(board): 仅搁置工作项 Deva-401 / shelved child', 'd.txt', 1003 * DAY)
  commit(root, 'feat: 独立卡 Deva-700 / standalone card', 'e.txt', 1004 * DAY)
  /* 回收站里的归类 + 它名下的未完成工作项：被提交提到也不该进 incomplete（#150 修正）。 */
  commit(root, 'feat(board): 回收站归类的工作项 Deva-801 / discarded category child', 'f.txt', 1005 * DAY)
}

async function scenarioIncomplete() {
  const B = require(BUNDLE)
  const root = wsRoot()
  plantIncompleteRepo(root)
  const baseMs = commitTimeSec(root, 'v1.0.0') * 1000
  const old = baseMs - 10 * DAY * 1000
  const catCard = (id, seq, title, extra) =>
    card({ id, seq, title, kind: 'req', cardType: 'category', column: 'clarify', createdAt: old, ...extra })
  const kidCard = (id, seq, parentId, extra) =>
    card({
      id,
      seq,
      title: '工作项 ' + seq,
      kind: 'req',
      cardType: 'item',
      parentId,
      childOrder: seq,
      childState: 'pending',
      column: 'clarify',
      createdAt: old,
      ...extra
    })
  plantBoard(root, [
    catCard('cat_100', 100, '支付归类'),
    kidCard('kid_101', 101, 'cat_100', { childOrder: 1 }),
    kidCard('kid_102', 102, 'cat_100', { childOrder: 2, childState: 'doing' }),
    kidCard('kid_103', 103, 'cat_100', { childOrder: 3, childState: 'done' }),
    kidCard('kid_104', 104, 'cat_100', { childOrder: 4, childState: 'dropped' }),
    kidCard('kid_105', 105, 'cat_100', { childOrder: 5, shelvedAt: old + 1 }),
    catCard('cat_200', 200, '已结算归类'),
    kidCard('kid_201', 201, 'cat_200', { childOrder: 1, childState: 'done' }),
    kidCard('kid_202', 202, 'cat_200', { childOrder: 2, childState: 'dropped' }),
    kidCard('kid_203', 203, 'cat_200', { childOrder: 3, childState: 'done' }),
    catCard('cat_300', 300, '未涉及积压归类'),
    kidCard('kid_301', 301, 'cat_300', { childOrder: 1 }),
    kidCard('kid_302', 302, 'cat_300', { childOrder: 2 }),
    catCard('cat_400', 400, '只搁置归类'),
    kidCard('kid_401', 401, 'cat_400', { childOrder: 1, shelvedAt: old + 1 }),
    catCard('cat_500', 500, '有 doing 归类'),
    kidCard('kid_501', 501, 'cat_500', { childOrder: 1, childState: 'doing' }),
    catCard('cat_600', 600, '本次新建归类', { createdAt: baseMs + 1000 }),
    kidCard('kid_601', 601, 'cat_600', { childOrder: 1, createdAt: baseMs + 2000 }),
    /* 回收站里的归类：本次有它的提交（Deva-801），下面还有未完成工作项——但它在回收站里，不该进清单。 */
    catCard('cat_800', 800, '回收站里的归类', { discardedAt: old + 1 }),
    kidCard('kid_801', 801, 'cat_800', { childOrder: 1 }),
    card({ id: 'card_700', seq: 700, title: '独立卡', kind: 'req', cardType: 'item', column: 'clarify', createdAt: old })
  ])

  const s = await B.computeReleaseSummary(root)
  const seqs = s.incomplete.map((x) => x.category.seq)
  const byCat = (seq) => s.incomplete.find((x) => x.category.seq === seq)
  const i100 = byCat(100)
  const i500 = byCat(500)
  const i600 = byCat(600)

  eq('I1 incomplete 按归类 seq 升序列出涉及且未结算的归类', seqs, [100, 500, 600])
  yes(
    'I2 #100 含未完成子卡 #101/#102',
    !!i100 && i100.open.map((o) => o.seq).join(',') === '101,102',
    i100 && JSON.stringify(i100.open.map((o) => o.seq))
  )
  yes('I3 未涉及的 backlog 归类 #300 不误报', !seqs.includes(300), JSON.stringify(seqs))
  yes('I4 全 done/dropped 的参与归类 #200 不报', !seqs.includes(200), JSON.stringify(seqs))
  yes('I5 只搁置子卡的参与归类 #400 不阻塞', !seqs.includes(400), JSON.stringify(seqs))
  yes(
    'I6 搁置 #105 只计 shelved 不进 open',
    !!i100 && i100.shelved === 1 && !i100.open.some((o) => o.seq === 105),
    i100 && JSON.stringify({ shelved: i100.shelved, open: i100.open.map((o) => o.seq) })
  )
  eq(
    'I7 #100 计数与阶段',
    i100 && [i100.delivered, i100.dropped, i100.shelved, i100.open.length, i100.stage],
    [1, 1, 1, 2, 'in-progress']
  )
  yes(
    'I8 #100 open 引用带 parentSeq=100',
    !!i100 && i100.open.length === 2 && i100.open.every((o) => o.parentSeq === 100),
    i100 && JSON.stringify(i100.open.map((o) => o.parentSeq))
  )
  yes(
    'I9 doing 子卡触发纳入 #500',
    !!i500 && i500.open.map((o) => o.seq).join(',') === '501',
    i500 && JSON.stringify(i500.open.map((o) => o.seq))
  )
  eq('I10 #500 stage=in-progress', i500 && i500.stage, 'in-progress')
  yes(
    'I11 本次新建归类触发纳入 #600',
    !!i600 && i600.open.map((o) => o.seq).join(',') === '601',
    i600 && JSON.stringify(i600.open.map((o) => o.seq))
  )
  yes('I12 incomplete.category 不带 parentSeq', !!i100 && !('parentSeq' in i100.category), i100 && JSON.stringify(i100.category))

  const g101 = s.groups.find((g) => g.cardRef && g.cardRef.seq === 101)
  yes('I13 功能线卡引用带 parentSeq=100', !!g101 && g101.cardRef.parentSeq === 100, g101 && JSON.stringify(g101.cardRef))
  const c101 = s.cards.find((c) => c.cardRef.seq === 101)
  yes('I14 卡片视图引用带 parentSeq=100', !!c101 && c101.cardRef.parentSeq === 100, c101 && JSON.stringify(c101.cardRef))
  const h101 = s.halfDone.find((r) => r.seq === 101)
  yes('I15 半成品引用带 parentSeq=100', !!h101 && h101.parentSeq === 100, h101 && JSON.stringify(h101))
  const n601 = s.newCards.find((n) => n.cardRef.seq === 601)
  yes('I16 新建卡引用带 parentSeq=600', !!n601 && n601.cardRef.parentSeq === 600, n601 && JSON.stringify(n601.cardRef))
  const g700 = s.groups.find((g) => g.cardRef && g.cardRef.seq === 700)
  yes('I17 独立卡引用不带 parentSeq', !!g700 && !('parentSeq' in g700.cardRef), g700 && JSON.stringify(g700.cardRef))
  yes('I18 回收站里的归类 #800 不进 incomplete（本次有提交、下面还有未完成工作项也不报）', !seqs.includes(800), JSON.stringify(seqs))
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
    'tool-eq': scenarioToolEquality,
    'category-status': scenarioCategoryStatus,
    incomplete: scenarioIncomplete
  }
  const fn = map[scen]
  if (!fn) throw new Error('未知场景 ' + scen)
  await fn()
}

const SCENARIOS = [
  'tag',
  'version-order',
  'no-tag',
  'no-baseline',
  'none',
  'no-root',
  'tool-eq',
  'category-status',
  'incomplete'
]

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
