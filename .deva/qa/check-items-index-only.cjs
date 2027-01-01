#!/usr/bin/env node
/*
 * 最近事项总览只读会话索引（#270）—— 行为级判据。
 *
 * ## 要守住的结论
 *
 * `collectItemsOverview()` 判一条会话只看四件事：有没有对话、清单现状、是否在跑、是否待决。
 * 前两件（`hasDialogue` / `todoState`）在阶段一之后写进 `_index.json`（`ChatSessionMeta`），
 * 总览**一个会话文件都不读**：本机 18 个窗口内会话 116MB，改前冷启动实测 6.5 秒、热 2.6 秒。
 *
 * ## 覆盖（任务口径：正常 / 空 / 长 / 错 / 重复 / 并发）
 *
 *  - 正例（`big`）：合成大夹具（8 条会话 × 6MB，索引已回填）上，冷调用 `collectItemsOverview()`
 *    执行期间对会话文件（`data/chats/*.json`，`_index.json` 除外）的 `readFileSync` 次数为 0；
 *    耗时（≤ 50 ms）是**观察值**（OBS 行），不判 FAIL——墙钟绑本机速度，硬门禁是读盘次数与结果。
 *    另起一个「有真实数据就量真实数据」的场景（`real`）：`~/.deva-plus` 副本，同样两条；
 *    真实数据里读不出的会话（索引条目还在、文件没了）只告警不判红（见 `real` 场景注释）。
 *  - 空（`empty` / `no-index`）：无会话 → `items: []` / `badge: 0` 不抛错；有会话但 `_index.json`
 *    缺失 → 自动重建（读一次盘是允许的），结果仍正确。
 *  - 错（`corrupt-index`）：`_index.json` 被截断 → 不抛错、自动重建、索引文件恢复成合法 JSON 数组。
 *  - 旧索引（`old-index`）：索引条目缺 `hasDialogue` / `todoState`（升级前写下的索引）→ 读一次盘回填；
 *    `undefined` 不能当成「没有」：有对话的会话仍出现、有未完成清单的仍进「准备做」；回填结果与
 *    「无索引重建」逐字段一致；回填后索引落盘带上了这两个字段。
 *  - 重复（`repeat`）：同一事实输入连续两次调用逐字段一致，第二次不读盘。
 *  - 两次回填（`double-call`）：旧索引下把两次调用排进同一轮微任务（`collectItemsOverview` 是同步函数，
 *    两次调用实际按顺序同步跑，**不是真并发**）→ 结果一致，读盘次数不翻倍（≤ 会话条数）。
 *
 * ## 跑法
 *
 *   node .deva/qa/check-items-index-only.cjs
 *   node .deva/qa/check-items-index-only.cjs --break=overview-reads-sessions
 *   node .deva/qa/check-items-index-only.cjs --break=no-backfill
 *   node .deva/qa/check-items-index-only.cjs --break=no-persist
 *   node .deva/qa/check-items-index-only.cjs --break=corrupt-throw
 *   node .deva/qa/check-items-index-only.cjs --skip-real     （不量真实数据副本，只跑合成夹具）
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME；bundle 在父进程构建一次，子进程通过 QA_BUNDLE 复用。
 * 绝不读写真实 `~/.deva-plus`：真实数据只复制到临时目录后再用 `DEVA_HOME` 指过去。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO_ROOT = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const ARGS = process.argv.slice(2)
const BREAK = (ARGS.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const SKIP_REAL = ARGS.includes('--skip-real')

let pass = 0
let fail = 0
const failIds = []
const ok = (id, label, extra) => {
  pass++
  console.log(`  PASS ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const bad = (id, label, extra) => {
  fail++
  failIds.push(id)
  console.log(`  FAIL ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const actualOf = (v) => {
  if (v === undefined) return '(undefined)'
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 260 ? s.slice(0, 260) + '…' : s
}
const eq = (id, actual, expected, label = '') => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(id, label)
  else bad(id, `${label}实际=${actualOf(actual)} 期望=${actualOf(expected)}`)
}
const truthy = (id, cond, label, detail) => {
  if (cond) ok(id, label)
  else bad(id, label, detail)
}
/** 观察值（耗时这类绑本机速度的量）：打印出来但不判 FAIL；硬门禁是读盘次数与结果一致性。 */
const obs = (id, label, extra) => {
  console.log(`  OBS  ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
/** 告警（开发机数据状态带进来的差异，不是实现问题）：打印出来但不判 FAIL。 */
const warn = (id, label, extra) => {
  console.log(`  WARN ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}

/* ── 父进程：bundle 构建与反向注入 ─────────────────────────────────────────── */

const ENTRY_EXPORTS = `
import * as overview from ${JSON.stringify(path.join(SRC_MAIN, 'items-overview.ts'))}
import * as store from ${JSON.stringify(path.join(SRC_MAIN, 'chat-store.ts'))}
import * as todos from ${JSON.stringify(path.join(SRC_MAIN, 'todos.ts'))}
import * as boardStore from ${JSON.stringify(path.join(SRC_MAIN, 'board-store.ts'))}
export { overview, store, todos, boardStore }
`

/**
 * 反向注入：把实现改错，断言必须变红。
 * 每条 `edits` 的 `from` 必须逐字符出现在源码里（找不到直接抛错，免得「注入点失效 → 判据还绿」）。
 */
const BREAKS = {
  /* 把总览改回读会话文件（每次调用对每条会话整份读一遍）→ 正例的读盘断言必红（耗时只是观察值）。 */
  'overview-reads-sessions': {
    file: 'items-overview.ts',
    edits: [
      {
        from: "import { backfillOverviewFields, listSessions, persistIndex, type ChatSessionMeta } from './chat-store'",
        to: "import { backfillOverviewFields, listSessions, persistIndex, peekTodos, peekSessionLite, type ChatSessionMeta } from './chat-store'"
      },
      {
        from: 'export function collectItemsOverview(now: number = Date.now()): SentenceOverview {\n  let allSessions = listSessions()',
        to: 'export function collectItemsOverview(now: number = Date.now()): SentenceOverview {\n  let allSessions = listSessions()\n  for (const m of allSessions) { peekTodos(m.id); peekSessionLite(m.id) }'
      }
    ],
    scenario: 'big',
    expectFail: ['P2']
  },
  /* 旧索引不回填：`undefined` 被当成「没有对话」→ 有对话的会话在总览里消失。 */
  'no-backfill': {
    file: 'items-overview.ts',
    edits: [
      {
        from: '    if (m.hasDialogue === undefined || m.todoState === undefined) {',
        to: '    if (false) {'
      }
    ],
    scenario: 'old-index',
    expectFail: ['O1', 'O2', 'O4']
  },
  /* 回填后不落盘（也不重取列表）：内存里回填了但本轮结果仍是旧的 → 会话消失；索引文件也没带字段。 */
  'no-persist': {
    file: 'items-overview.ts',
    edits: [
      {
        /* 锚点只取条件那一行：块体内部注释改过也会变，这里不跟着漂。 */
        from: '  if (backfilled) {\n',
        to: '  if (false) {\n'
      }
    ],
    scenario: 'old-index',
    expectFail: ['O1', 'O3', 'O4']
  },
  /* 索引损坏时不再兜底重建（把 catch 吞掉改成抛出）→ 错场景必须红。 */
  'corrupt-throw': {
    file: 'chat-store.ts',
    edits: [
      {
        from: '    } catch {\n      /* 无索引 / 解析失败 → 落到扫描重建 */\n    }',
        to: '    } catch (e) {\n      throw e\n    }'
      }
    ],
    scenario: 'corrupt-index',
    expectFail: ['C1', 'C2']
  }
}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'items-index-only')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const entry = path.join(outDir, `entry-${stamp}.ts`)
  const out = path.join(outDir, `bundle-${stamp}.cjs`)
  fs.writeFileSync(entry, ENTRY_EXPORTS)
  const b = breakName ? BREAKS[breakName] : null
  if (breakName && !b) throw new Error(`未知 --break=${breakName}；可选：${Object.keys(BREAKS).join(' / ')}`)
  const plugins = b
    ? [
        {
          name: 'break-inject',
          setup(build) {
            build.onLoad({ filter: new RegExp(`services[\\\\/]${b.file.replace('.', '\\.')}$`) }, (args) => {
              let src = fs.readFileSync(args.path, 'utf8')
              for (const ed of b.edits) {
                if (!src.includes(ed.from)) {
                  throw new Error(`--break=${breakName} 注入点没找到（${b.file}）：${ed.from.slice(0, 80)}`)
                }
                src = src.replace(ed.from, ed.to)
              }
              return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
            })
          }
        }
      ]
    : []
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      logLevel: 'silent',
      metafile: true,
      alias: { electron: STUB },
      plugins
    })
    .then((res) => {
      fs.writeFileSync(out, res.outputFiles[0].text)
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
      return { out, inputs: Object.keys(res.metafile.inputs).map((p) => p.replace(/\\/g, '/')) }
    })
}

/* ── 父进程：夹具 / 子进程编排 ─────────────────────────────────────────────── */

const NOW = 1700000000000
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
/** 合成大夹具：每条会话 6MB（与真实最大会话同量级），8 条 = 48MB。 */
const BIG_MB = 6
const BIG_IDS = ['s-a', 's-b', 's-c', 's-d', 's-e', 's-f', 's-g', 's-h']

/** 一条会话文件（`StoredSession` 形状；`pad` 撑大文件，`dialogue: false` 只放 system 消息）。 */
function sessionFixture(id, { mb = 0, dialogue = true, todos = null, todoCancelled = null, archived = false, updatedAt = NOW - HOUR } = {}) {
  const pad = mb > 0 ? 'x'.repeat(mb * 1024 * 1024) : ''
  const messages = dialogue
    ? [{ role: 'user', content: pad || `会话 ${id} 的第一条消息` }]
    : [{ role: 'system', content: pad || '只有系统消息' }]
  return {
    id,
    title: `会话 ${id}`,
    createdAt: NOW - 30 * DAY,
    updatedAt,
    messages,
    ...(todos ? { todos } : {}),
    ...(todoCancelled ? { todoCancelled } : {}),
    ...(archived ? { archived: true } : {})
  }
}

/** 一份清单日志条目（`activeTodoList` 的输入形状）。 */
const todoEntry = (id, listId, title, items, at) => ({ id, listId, title, items, at })

/** 合成大夹具的会话表：有对话 / 有未完成清单 / 清单全完成 / 无对话 / 窗口外 / 归档 / 两条填充。 */
function bigSessions() {
  return [
    sessionFixture('s-a', { mb: BIG_MB }),
    sessionFixture('s-b', {
      mb: BIG_MB,
      todos: [todoEntry('t-b', 'l-b', '未完成的清单', [{ content: '还要做', status: 'pending' }], NOW - 2 * HOUR)]
    }),
    sessionFixture('s-c', {
      mb: BIG_MB,
      todos: [todoEntry('t-c', 'l-c', '已完成的清单', [{ content: '做完了', status: 'completed' }], NOW - 3 * HOUR)]
    }),
    sessionFixture('s-d', { mb: BIG_MB, dialogue: false }),
    sessionFixture('s-e', { mb: BIG_MB, updatedAt: NOW - 30 * DAY }),
    sessionFixture('s-f', { mb: BIG_MB, archived: true }),
    sessionFixture('s-g', { mb: BIG_MB }),
    sessionFixture('s-h', { mb: BIG_MB })
  ]
}

function writeBoard(home, cards = []) {
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify({ version: 1, lastSeq: 0, projects: [], cards })
  )
}

/** 把一组会话写进 home；`index` 指定 `_index.json` 的内容（`null` 表示不写）。 */
function writeHome(home, { sessions = [], index = null, tasks = null } = {}) {
  fs.mkdirSync(home, { recursive: true })
  writeBoard(home, [])
  if (tasks) fs.writeFileSync(path.join(home, 'tasks.json'), JSON.stringify({ version: 1, tasks }))
  const chats = path.join(home, 'data', 'chats')
  fs.mkdirSync(chats, { recursive: true })
  for (const s of sessions) fs.writeFileSync(path.join(chats, `${s.id}.json`), JSON.stringify(s))
  if (index !== null) fs.writeFileSync(path.join(chats, '_index.json'), typeof index === 'string' ? index : JSON.stringify(index))
}

/** 旧形状索引条目（升级前写下的索引：没有 hasDialogue / todoState）。 */
function oldIndexEntry(s) {
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.archived ? { archived: true } : {}),
    pendingReq: false,
    preview: ''
  }
}

function runChild(scenario, bundlePath, home) {
  const root = path.dirname(home)
  const up = path.join(root, 'up')
  const app = path.join(root, 'app')
  fs.mkdirSync(up, { recursive: true })
  fs.mkdirSync(app, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    QA_BUNDLE: bundlePath,
    QA_SCENARIO: scenario,
    USERPROFILE: up,
    HOME: up,
    APPDATA: app,
    TEST_HOME: up,
    TEST_APPDATA: app
  }
  const child = spawnSync(process.execPath, [__filename, `--scenario=${scenario}`], {
    env,
    encoding: 'utf8',
    timeout: 300000
  })
  return {
    root,
    status: child.status,
    signal: child.signal,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`
  }
}

function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `deva-itemidx-${tag}-`))
}

/* 真实数据副本：拷贝带重试、跳过运行中实例改动的文件、索引与文件对账，见 lib/real-home.cjs。 */
const { copyRealHome } = require('./lib/real-home.cjs')

function hashOf(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16)
}

/* ── 父进程：主流程 ─────────────────────────────────────────────────────────── */

async function runAll() {
  const { out: bundle } = await buildBundle(null)
  const rows = []
  const cleanup = []
  const run = (scen, home, tag) => {
    const r = runChild(scen, bundle, home)
    console.log(`\n-- ${tag || scen} --`)
    console.log(r.output.trimEnd() || '(无输出)')
    const fails = r.output.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen: tag || scen, code: r.status, fails, signal: r.signal })
    return r
  }

  /* 1) 合成大夹具：先让索引落盘（warm），再在新进程冷调用（big）。 */
  {
    const root = tempRoot('big')
    const home = path.join(root, 'devahome')
    writeHome(home, { sessions: bigSessions() })
    cleanup.push(root)
    run('big-warm', home, 'big-warm（索引落盘）')
    run('big', home, 'big（冷调用，索引已回填）')
  }

  /* 2) 空：无会话无索引。 */
  {
    const root = tempRoot('empty')
    const home = path.join(root, 'devahome')
    writeHome(home, { sessions: [] })
    cleanup.push(root)
    run('empty', home)
  }

  /* 3) 索引缺失：有会话、无 _index.json → 自动重建。 */
  {
    const root = tempRoot('noindex')
    const home = path.join(root, 'devahome')
    writeHome(home, { sessions: smallSessions() })
    cleanup.push(root)
    run('no-index', home)
  }

  /* 4) 旧索引：缺 hasDialogue / todoState → 回填。与 no-index 结果比哈希（各用独立 home）。 */
  {
    const sessions = smallSessions()
    const rootOld = tempRoot('oldindex')
    const homeOld = path.join(rootOld, 'devahome')
    writeHome(homeOld, { sessions, index: sessions.map(oldIndexEntry) })
    cleanup.push(rootOld)
    const rOld = run('old-index', homeOld)
    const hOld = (rOld.output.match(/QA_HASH=([0-9a-f]+)/) ?? [])[1] || ''

    const rootNo = tempRoot('noindex2')
    const homeNo = path.join(rootNo, 'devahome')
    writeHome(homeNo, { sessions })
    cleanup.push(rootNo)
    const rNo = run('no-index', homeNo, 'no-index（对照组，重建）')
    const hNo = (rNo.output.match(/QA_HASH=([0-9a-f]+)/) ?? [])[1] || ''

    console.log(`\n-- 旧索引回填 vs 无索引重建 --\n  old-index hash=${hOld} no-index hash=${hNo}`)
    truthy('O4', !!hOld && hOld === hNo, '旧索引回填后的结果与无索引重建逐字段一致', { oldIndex: hOld, noIndex: hNo })
  }

  /* 5) 索引截断 / 损坏 → 自动重建不抛错。 */
  {
    const root = tempRoot('corrupt')
    const home = path.join(root, 'devahome')
    const sessions = smallSessions()
    writeHome(home, { sessions, index: '[{"id":"s-1","title":"截断了' })
    cleanup.push(root)
    run('corrupt-index', home)
  }

  /* 6) 重复：连续两次调用结果一致，第二次不读盘。 */
  {
    const root = tempRoot('repeat')
    const home = path.join(root, 'devahome')
    writeHome(home, { sessions: smallSessions() })
    cleanup.push(root)
    run('big-warm', home, 'repeat-warm（索引落盘）')
    run('repeat', home)
  }

  /* 7) 两次回填（旧索引下连续调两次，不是真并发：collectItemsOverview 是同步函数）：读盘不翻倍。 */
  {
    const root = tempRoot('doublecall')
    const home = path.join(root, 'devahome')
    const sessions = smallSessions()
    writeHome(home, { sessions, index: sessions.map(oldIndexEntry) })
    cleanup.push(root)
    run('double-call', home)
  }

  /* 8) 真实数据副本（有就量，没有就明说跳过）。 */
  if (!SKIP_REAL) {
    const real = copyRealHome()
    if (!real) {
      console.log('\n-- real --\n  （本机没有 ~/.deva-plus 会话数据，跳过真实数据副本场景）')
    } else {
      cleanup.push(real.root)
      console.log(`\n-- real --\n  真实数据副本：${real.sessionCount} 条会话（DEVA_HOME=${real.home}）${real.skipped.length ? `，拷贝期间跳过 ${real.skipped.length} 个运行中实例还在改的文件` : ''}`)
      run('real-warm', real.home, 'real-warm（回填旧索引）')
      run('real', real.home, 'real（冷调用，索引已回填）')
    }
  }

  for (const dir of cleanup) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }

  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) {
    console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(34)} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`)
  }
  const parentFails = fail
  console.log(
    `\n  场景 ${rows.length} 个（失败 ${failed.length}），父进程断言失败 ${parentFails} 条，合计 FAIL=${parentFails + rows.reduce((n, r) => n + r.fails, 0)}`
  )
  process.exit(failed.length || parentFails ? 1 : 0)
}

async function runBreak() {
  const b = BREAKS[BREAK]
  if (!b) {
    console.error(`未知 --break=${BREAK}；可选：${Object.keys(BREAKS).join(' / ')}`)
    process.exit(2)
  }
  const { out: bundle } = await buildBundle(BREAK)
  const root = tempRoot('break')
  const home = path.join(root, 'devahome')
  const scen = b.scenario
  if (scen === 'big') {
    writeHome(home, { sessions: bigSessions() })
    // 索引先回填好（用正常 bundle 落盘），再让 break bundle 冷调用 → 只测注入点本身。
    const { out: normal } = await buildBundle(null)
    runChild('big-warm', normal, home)
    try {
      fs.rmSync(normal, { force: true })
    } catch {
      /* ignore */
    }
  } else if (scen === 'old-index') {
    const sessions = smallSessions()
    writeHome(home, { sessions, index: sessions.map(oldIndexEntry) })
  } else if (scen === 'corrupt-index') {
    writeHome(home, { sessions: smallSessions(), index: '[{"id":"s-1","title":"截断了' })
  }
  const r = runChild(scen, bundle, home)
  const extra = []
  /* 旧索引场景还要比一次「无索引重建」对照组（O4 是父进程里的比较断言）。 */
  if (scen === 'old-index') {
    const hOld = (r.output.match(/QA_HASH=([0-9a-f]+)/) ?? [])[1] || ''
    const { out: normal } = await buildBundle(null)
    const root2 = tempRoot('break-ctl')
    const home2 = path.join(root2, 'devahome')
    writeHome(home2, { sessions: smallSessions() })
    const r2 = runChild('no-index', normal, home2)
    const hNo = (r2.output.match(/QA_HASH=([0-9a-f]+)/) ?? [])[1] || ''
    try {
      fs.rmSync(root2, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(normal, { force: true })
    } catch {
      /* ignore */
    }
    if (hOld && hOld === hNo) extra.push(`  PASS O4 旧索引回填后的结果与无索引重建逐字段一致 :: {"oldIndex":"${hOld}","noIndex":"${hNo}"}`)
    else extra.push(`  FAIL O4 旧索引回填后的结果与无索引重建逐字段一致 :: {"oldIndex":"${hOld}","noIndex":"${hNo}"}`)
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const lines = [...r.output.split('\n'), ...extra]
  const expect = Array.isArray(b.expectFail) ? b.expectFail : [b.expectFail]
  const hit = expect.filter((id) => lines.some((l) => l.startsWith(`  FAIL ${id} `)))
  const missing = expect.filter((id) => !hit.includes(id))
  console.log(`-- break=${BREAK} → 场景 ${scen}，期望 ${expect.join(' / ')} 红 --`)
  console.log([...r.output.trimEnd().split('\n'), ...extra].filter(Boolean).join('\n') || '(无输出)')
  if (!missing.length) {
    console.log(`\nBREAK OK：注入 ${BREAK} 后 ${expect.join(' / ')} 变红（反向验证成立）`)
    process.exit(0)
  }
  console.log(`\nBREAK 未生效：${missing.join(' / ')} 没有变红`)
  process.exit(1)
}

/* ── 子进程：夹具 ─────────────────────────────────────────────────────────── */

/** 小夹具（旧索引 / 无索引 / 损坏 / 重复 / 并发场景共用）。 */
function smallSessions() {
  return [
    sessionFixture('s-1'),
    sessionFixture('s-2', {
      todos: [todoEntry('t-2', 'l-2', '未完成的清单', [{ content: '还要做', status: 'pending' }], NOW - 2 * HOUR)]
    }),
    sessionFixture('s-3', {
      todos: [todoEntry('t-3', 'l-3', '已完成的清单', [{ content: '做完了', status: 'completed' }], NOW - 3 * HOUR)]
    }),
    sessionFixture('s-4', { dialogue: false }),
    sessionFixture('s-5', { updatedAt: NOW - 30 * DAY }),
    sessionFixture('s-6', { archived: true })
  ]
}

/* ── 子进程：读盘计数 ─────────────────────────────────────────────────────── */

function installReadSpy() {
  const fsMod = require('node:fs')
  const orig = fsMod.readFileSync
  const spy = { reads: 0, bytes: 0, files: [] }
  fsMod.readFileSync = function (p, ...rest) {
    const s = typeof p === 'string' ? p : String(p)
    const b = path.basename(s)
    if (s.includes(`${path.sep}data${path.sep}chats${path.sep}`) && b.endsWith('.json') && b !== '_index.json') {
      spy.reads++
      try {
        spy.bytes += fsMod.statSync(s).size
      } catch {
        /* ignore */
      }
      spy.files.push(b)
    }
    return orig.call(fsMod, p, ...rest)
  }
  spy.reset = () => {
    spy.reads = 0
    spy.bytes = 0
    spy.files = []
  }
  return spy
}

const itemsOf = (r) => (r && Array.isArray(r.items) ? r.items : [])
const itemOfSession = (r, id) => itemsOf(r).find((x) => (x.sessions ?? []).some((s) => s.id === id))
const stateOfSession = (r, id) => {
  const it = itemOfSession(r, id)
  return it ? it.state : null
}
const reasonOfSession = (r, id) => {
  const it = itemOfSession(r, id)
  return it ? it.reason : null
}

/* ── 子进程：场景 ─────────────────────────────────────────────────────────── */

function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  const home = process.env.DEVA_HOME
  const chats = path.join(home, 'data', 'chats')
  const indexFile = path.join(chats, '_index.json')
  const spy = installReadSpy()
  const t = require(bundle)
  const { overview, store } = t

  const safe = (id, label, fn) => {
    try {
      return fn()
    } catch (e) {
      bad(id, label, e && e.message ? e.message : String(e))
      return undefined
    }
  }

  if (scen === 'big-warm' || scen === 'real-warm') {
    /* 预热：让索引落盘（旧索引缺字段 → 触发回填；无索引 → 扫描重建）。不计时。 */
    const warmNow = scen === 'real-warm' ? Date.now() : NOW
    let missingBefore = -1
    try {
      const b = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
      if (Array.isArray(b)) missingBefore = b.filter((m) => !m || m.hasDialogue === undefined || m.todoState === undefined).length
    } catch {
      /* 没有索引 / 坏了：missingBefore 留 -1（表示「无索引可迁」，走重建） */
    }
    spy.reset()
    const a = performance.now()
    const r = overview.collectItemsOverview(warmNow)
    const ms = performance.now() - a
    const raw = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : null
    const arr = Array.isArray(raw) ? raw : []
    const withFields = arr.filter((m) => m && m.hasDialogue !== undefined && m.todoState !== undefined)
    console.log(`  (warm) 首次 collectItemsOverview ${ms.toFixed(1)} ms（观察值，含读盘 ${spy.reads} 次 / ${(spy.bytes / 1048576).toFixed(1)} MB），迁移前缺字段 ${missingBefore < 0 ? '（无 _index.json）' : missingBefore + ' 条'}，索引 ${arr.length} 条，带新字段 ${withFields.length} 条，items ${itemsOf(r).length}`)
    return
  }

  if (scen === 'big' || scen === 'real') {
    const sessions = fs.readdirSync(chats).filter((n) => n.endsWith('.json') && n !== '_index.json')
    /* 索引落盘带字段（warm 阶段回填完的结果）：这是「只读索引」的前提。 */
    if (scen === 'big') {
      const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
      const withFields = idx.filter((m) => m && m.hasDialogue !== undefined && m.todoState !== undefined)
      truthy('W1', idx.length === 8 && withFields.length === 8, '索引落盘且 8 条都带上 hasDialogue / todoState', { total: idx.length, withFields: withFields.length })
    }
    /* 真实数据可能带着「读不出的会话」（索引条目还在、文件没了 / 坏了）：这类条目回填不上，
       每次总览都会再试读它一次——那是数据坏了，不是「总览整份读盘」的回退。所以 real 场景的读盘
       门禁是「读的名字都在仍缺字段的条目里」；合成夹具（big）才是绝对 0 次。 */
    let allowed = new Set()
    if (scen === 'real') {
      const idxNow = safe('P0', '读取 _index.json', () => JSON.parse(fs.readFileSync(indexFile, 'utf8')))
      if (Array.isArray(idxNow)) {
        allowed = new Set(idxNow.filter((m) => m && (m.hasDialogue === undefined || m.todoState === undefined)).map((m) => m.id))
      }
    }
    /* 预热看板（board.json 冷载 160–230 ms，不计入总览耗时；已定口径：判据先预热 allCards()）。 */
    const a0 = performance.now()
    t.boardStore.allCards()
    const preMs = performance.now() - a0
    spy.reset()
    const overviewNow = scen === 'real' ? Date.now() : NOW
    const a = performance.now()
    const r = overview.collectItemsOverview(overviewNow)
    const ms = performance.now() - a
    console.log(`  (${scen}) 会话 ${sessions.length} 条，预热看板 ${preMs.toFixed(1)} ms，冷调用 ${ms.toFixed(1)} ms，读会话文件 ${spy.reads} 次（${(spy.bytes / 1048576).toFixed(1)} MB）${spy.files.length ? ' e.g. ' + spy.files.slice(0, 3).join(',') : ''}`)
    obs('P1', '冷调用 collectItemsOverview() 耗时（观察值，不判 FAIL；硬门禁是 P2 读盘次数）', { ms: +ms.toFixed(1) })
    if (scen === 'big') {
      truthy('P2', spy.reads === 0, '执行期间不读任何会话文件（readFileSync 次数 = 0）', { reads: spy.reads, files: spy.files.slice(0, 5) })
      truthy('P3', itemsOf(r).length > 0, '总览有事项（不是空数组）', { items: itemsOf(r).length })
      eq('P4', { a: stateOfSession(r, 's-a'), b: stateOfSession(r, 's-b'), c: stateOfSession(r, 's-c') }, { a: 'done', b: 'prep', c: 'done' }, '三组归属正确（无清单 → done；未完成清单 → prep；清单全完成 → done）')
      eq('P5', { c: reasonOfSession(r, 's-c'), d: stateOfSession(r, 's-d'), e: stateOfSession(r, 's-e'), f: stateOfSession(r, 's-f') }, { c: 'todos', d: null, e: null, f: null }, '清单完成原因 / 无对话 / 窗口外 / 归档都不出现')
    } else {
      if (allowed.size) warn('P2a', `本机索引有 ${allowed.size} 条缺字段又读不出的会话（数据坏了、回填不上，不判 FAIL）`, [...allowed].slice(0, 6))
      const stray = spy.files.map((f) => f.replace(/\.json$/, '')).filter((id) => !allowed.has(id))
      truthy('P2', stray.length === 0, '执行期间不读索引齐全的会话文件（只允许读仍缺字段的条目）', { reads: spy.reads, allowed: allowed.size, stray: stray.slice(0, 5) })
      if (itemsOf(r).length > 0) ok('P3', '总览有事项（不是空数组）', { items: itemsOf(r).length })
      else warn('P3', '本机窗口内没有可见会话，总览为空（开发机数据决定，不判 FAIL）')
    }
    return
  }

  if (scen === 'empty') {
    const r = safe('E1', '无会话时 collectItemsOverview 不抛错', () => overview.collectItemsOverview(NOW))
    if (r === undefined) return
    ok('E1', '无会话时 collectItemsOverview 不抛错')
    eq('E2', { badge: r.badge, items: itemsOf(r).length }, { badge: 0, items: 0 }, '空 home：items: []、badge: 0')
    return
  }

  if (scen === 'no-index') {
    const before = fs.existsSync(indexFile)
    const r = safe('I1', '索引缺失时 collectItemsOverview 不抛错', () => overview.collectItemsOverview(NOW))
    if (r === undefined) return
    ok('I1', '索引缺失时 collectItemsOverview 不抛错')
    eq('I2', { s1: stateOfSession(r, 's-1'), s2: stateOfSession(r, 's-2'), s3: stateOfSession(r, 's-3'), s4: stateOfSession(r, 's-4') }, { s1: 'done', s2: 'prep', s3: 'done', s4: null }, '索引缺失 → 自动重建，结果正确（有对话出现、无对话不出现）')
    const after = fs.existsSync(indexFile) ? safe('I3', '_index.json 可解析', () => JSON.parse(fs.readFileSync(indexFile, 'utf8'))) : null
    truthy('I3', !before && Array.isArray(after) && after.length === 6, '_index.json 重建并写出（6 条合法 JSON 数组）', { before, after: Array.isArray(after) ? after.length : typeof after })
    console.log(`QA_HASH=${hashOf(r)}`)
    return
  }

  if (scen === 'old-index') {
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    eq('O0', raw.every((m) => m.hasDialogue === undefined && m.todoState === undefined), true, '夹具确实是旧索引（条目缺 hasDialogue / todoState）')
    const r = safe('O1', '旧索引下 collectItemsOverview 不抛错', () => overview.collectItemsOverview(NOW))
    if (r === undefined) return
    truthy('O1', stateOfSession(r, 's-1') !== null, '旧索引缺字段 → 回填后仍有对话的会话出现（undefined 不当「没有」）', { state: stateOfSession(r, 's-1') })
    eq('O2', { s2: stateOfSession(r, 's-2'), s3: stateOfSession(r, 's-3') }, { s2: 'prep', s3: 'done' }, '缺 todoState 的会话回填后清单归属正确（未完成 → prep；全完成 → done）')
    const after = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    truthy('O3', after.every((m) => m.hasDialogue !== undefined && m.todoState !== undefined), '回填后索引落盘带上 hasDialogue / todoState', { withFields: after.filter((m) => m.hasDialogue !== undefined && m.todoState !== undefined).length, total: after.length, missing: after.filter((m) => m.hasDialogue === undefined || m.todoState === undefined).map((m) => m.id) })
    console.log(`QA_HASH=${hashOf(r)}`)
    return
  }

  if (scen === 'corrupt-index') {
    const raw0 = fs.readFileSync(indexFile, 'utf8')
    console.log(`  (corrupt) 索引原文 ${JSON.stringify(raw0.slice(0, 40))}…（${raw0.length} 字节）`)
    const r = safe('C1', '索引损坏时 collectItemsOverview 不抛错', () => overview.collectItemsOverview(NOW))
    if (r === undefined) {
      /* 抛错也要把 C2 的失败说清楚 */
      bad('C2', '索引损坏 → 自动重建、结果正确', 'collectItemsOverview 抛错，无法继续')
      return
    }
    ok('C1', '索引损坏时 collectItemsOverview 不抛错')
    truthy('C2', stateOfSession(r, 's-1') !== null && stateOfSession(r, 's-2') === 'prep', '索引损坏 → 自动重建，结果正确', { s1: stateOfSession(r, 's-1'), s2: stateOfSession(r, 's-2') })
    const after = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    truthy('C3', Array.isArray(after) && after.length === 6, '损坏的 _index.json 被重建为合法 JSON 数组（6 条）', { after: Array.isArray(after) ? after.length : typeof after })
    return
  }

  if (scen === 'repeat') {
    const r1 = overview.collectItemsOverview(NOW)
    spy.reset()
    const r2 = overview.collectItemsOverview(NOW)
    eq('R1', JSON.stringify(r2) === JSON.stringify(r1), true, '同一事实输入连续两次调用逐字段一致')
    truthy('R2', spy.reads === 0, '第二次调用不读会话文件', { reads: spy.reads, files: spy.files.slice(0, 5) })
    return
  }

  if (scen === 'double-call') {
    /* 两次调用排进同一轮微任务（`collectItemsOverview` 是同步函数，两次实际按顺序同步跑完，不是真并发）：
       量的是「旧索引下第二次调用会不会再读一遍会话文件」——回填落盘后第二次应当不读盘。 */
    const sessions = fs.readdirSync(chats).filter((n) => n.endsWith('.json') && n !== '_index.json')
    const p = Promise.all([
      Promise.resolve().then(() => overview.collectItemsOverview(NOW)),
      Promise.resolve().then(() => overview.collectItemsOverview(NOW))
    ])
    p.then(([a, b]) => {
      eq('K1', JSON.stringify(a) === JSON.stringify(b), true, '同一轮微任务里两次调用结果一致（同步顺序执行）')
      truthy('K2', spy.reads <= sessions.length, '两次调用读盘次数不翻倍（≤ 会话条数，不是每调一次读一轮）', { reads: spy.reads, sessions: sessions.length })
      truthy('K3', stateOfSession(a, 's-1') !== null && stateOfSession(a, 's-2') === 'prep', '两次调用的结果仍正确（回填生效）', { s1: stateOfSession(a, 's-1'), s2: stateOfSession(a, 's-2') })
    })
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ── 入口 ───────────────────────────────────────────────────────────────────── */

if (MODE.startsWith('--scenario=')) {
  try {
    const out = runScenario(MODE.slice('--scenario='.length))
    if (out && typeof out.then === 'function') {
      out
        .then(() => {
          if (fail > 0) process.exit(1)
        })
        .catch((e) => {
          console.error('场景崩了：', e && e.stack ? e.stack : e)
          process.exit(1)
        })
    } else if (fail > 0) {
      process.exit(1)
    }
  } catch (e) {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  }
} else if (BREAK) {
  runBreak().catch((e) => {
    console.error('break 运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll().catch((e) => {
    console.error('运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}
