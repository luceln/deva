#!/usr/bin/env node
/*
 * 启动期不整份加载会话（#269 / #267 阶段一）—— 行为级判据。
 *
 * ## 要守住的结论
 *
 * 启动时主线程同步做的事：`listSessions` → `pendingMemberReqBlocks` → `scanSessionsByModel` →
 * `items:overview` → 主会话 `attach`（`loadDisplay`）。
 * 前四件只要索引里已有的字段（标题 / 模型 / 有没有待决卡 / 有没有未完成清单），**一个会话文件都不该读**；
 * 改前它们各自整份 `JSON.parse` 会话文件（本机 58 条 / 144MB，最大一条 21.6MB），启动期主线程同步占用 18.7 s。
 *
 * ## 断言（口径：attach 算进启动序列；墙钟耗时只作**观察值**，硬门禁是读盘 / getSession 次数与投影一致性）
 *
 * 硬门禁（与机器速度无关，任何一台机器上都该成立）：
 *  - A2：`scanSessionsByModel` 调 `getSession` 次数 = 0（索引里已有模型引用，不载入会话对象）。
 *  - A5：`scanSessionsByModel` 执行期间读会话文件（`data/chats/*.json`，`_index.json` 除外）次数 = 0。
 *    只钩 `getSession` 不够：`candidatesOf` 改走 `readFileSync` / `ensureSession` 照样能过 A2。
 *  - A6：`pendingMemberReqBlocks` 只读索引允许的成员会话（`parentId === 主会话 && pendingReq !== false`；
 *    开发机数据里成员待决卡为 true 时会真去读它，这是允许的）。
 *  - A4：`items:overview` 执行期间读会话文件次数 = 0。
 *  - M1：旧索引首次迁移后 `_index.json` 每条都带 `hasDialogue` / `todoState`（落盘）。
 *  - M2：迁移前确实缺字段时，首次迁移读盘次数 > 0（不是把 undefined 当「没有」直接落盘）。
 *  - W1：迁移后再调一次 `items:overview` 不读任何会话文件。
 *  - R1/R2/R3（回归，合成 21MB 会话）：`displayOf` 投影（消息 / 清单 / 需求卡 / 标题）的 sha256、
 *    四段计数与标题与改动前基线逐字段一致。
 *
 * 观察值（OBS 行）：墙钟耗时绑本机速度（CI 是共享 runners，抖动大），只打印不判 FAIL：
 *  - A1：除主会话 attach 外的同步活（`listSessions` + `pendingMemberReqBlocks` + `scanSessionsByModel` +
 *    `items:overview`）合计（改动前同机实测 18.7 s，索引化后 ~15 ms）。
 *  - A3：`items:overview` 在索引已带字段时的耗时（看板先预热，不计入；同机实测 ~8–15 ms）。
 *  - B1：主会话 attach（`openFirstSession` 打开列表第一条的 `loadDisplay`；同机改动前冷 6.2 s，改后 ~3.2 s）。
 *  - M3：旧索引首次迁移（读全部会话文件回填）的耗时（同机实测 ~2.4–3.1 s）。
 *
 * 场景顺序：`migrate`（旧索引首次迁移，真实启动升级后第一次跑的就是这一步）→ `warm`（迁移后再调一次）
 * → `startup`（启动序列本身，量 A* / B*）。`startup` 量的因此是「索引已带字段」的稳态，A3 不是首次迁移耗时——
 * 首次迁移耗时单列在 `migrate` 的 M3。
 *
 * ## 基线从哪来
 *
 * `display` 场景的基线在 `.deva/qa/startup-display-baseline.json`：改动前（HEAD）用同一份夹具跑同一段
 * 投影代码取 sha256 存下来。夹具是确定性的，所以哈希可复现。
 *
 * ## 跑法
 *
 *   node .deva/qa/check-startup-no-full-load.cjs
 *   node .deva/qa/check-startup-no-full-load.cjs --break=scan-full-load
 *   node .deva/qa/check-startup-no-full-load.cjs --break=pending-full-load
 *   node .deva/qa/check-startup-no-full-load.cjs --break=overview-full-load
 *   node .deva/qa/check-startup-no-full-load.cjs --break=display-drop
 *   node .deva/qa/check-startup-no-full-load.cjs --skip-real      （不量真实数据副本）
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME；绝不读写真实 `~/.deva-plus`（真实数据只复制到临时目录）。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO_ROOT = path.resolve(QA, '..', '..')
const SRC_ROOT = process.env.QA_SRC_ROOT ? path.resolve(process.env.QA_SRC_ROOT) : REPO_ROOT
const SRC_MAIN = path.join(SRC_ROOT, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(REPO_ROOT, '.deva', 'qa', 'stub-electron.cjs')
const BASELINE_FILE = path.join(QA, 'startup-display-baseline.json')
const MODE = process.argv[2] || ''
const ARGS = process.argv.slice(2)
const BREAK = (ARGS.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const SKIP_REAL = ARGS.includes('--skip-real')

/** attach 的同机基线（改动前冷 6.2 s）：只用来打印观察值做参照，不判 FAIL（墙钟绑本机）。 */
const ATTACH_BASELINE_MS = 6200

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
/** 观察值（耗时）：打印出来但不判 FAIL；硬门禁是读盘 / getSession 次数与投影一致性。 */
const obs = (id, label, extra) => {
  console.log(`  OBS  ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
/** 告警（开发机数据状态带进来的差异，不是实现问题）：打印出来但不判 FAIL。 */
const warn = (id, label, extra) => {
  console.log(`  WARN ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}

/* ── 父进程：bundle 构建（始终注入 getSession 计数）与反向注入 ─────────────── */

const ENTRY_EXPORTS = `
import * as overview from ${JSON.stringify(path.join(SRC_MAIN, 'items-overview.ts'))}
import * as store from ${JSON.stringify(path.join(SRC_MAIN, 'chat-store.ts'))}
import * as display from ${JSON.stringify(path.join(SRC_MAIN, 'chat-display.ts'))}
import * as todos from ${JSON.stringify(path.join(SRC_MAIN, 'todos.ts'))}
import * as modelSwap from ${JSON.stringify(path.join(SRC_MAIN, 'model-swap.ts'))}
import * as boardStore from ${JSON.stringify(path.join(SRC_MAIN, 'board-store.ts'))}
export { overview, store, display, todos, modelSwap, boardStore }
`

/** 计数注入：`getSession` 被调用一次就 +1（A2 断言用）。行为不变。 */
const GETSESSION_FROM = 'export function getSession(id: string): StoredSession | undefined {\n  return loadSessionFile(id)\n}'
const GETSESSION_TO =
  'export function getSession(id: string): StoredSession | undefined {\n' +
  '  ;(globalThis as any).__qaGetSession = ((globalThis as any).__qaGetSession ?? 0) + 1\n' +
  '  return loadSessionFile(id)\n}'

/**
 * 反向注入：把实现改错，断言必须变红。`from` 必须逐字符出现在源码里（找不到直接抛错）。
 */
const BREAKS = {
  /* scan 改回 getSession 读盘：`candidatesOf` 每调一次就整份载入主会话。 */
  'scan-full-load': {
    file: 'model-swap.ts',
    edits: [
      {
        from: 'function candidatesOf(mainId: string): Candidate[] {\n',
        to: 'function candidatesOf(mainId: string): Candidate[] {\n  if (typeof mainId === \'string\' && mainId) getSession(mainId)\n'
      }
    ],
    scenario: 'startup',
    expectFail: ['A2', 'A5']
  },
  /* pendingMemberReqBlocks 改回 getSession 主会话：读 21MB 整份（主会话不在「允许读」的成员集合里）。 */
  'pending-full-load': {
    file: 'chat-display.ts',
    edits: [
      {
        from: 'export function pendingMemberReqBlocks(mainSessionId: string): PendingMemberReq[] {\n  const all = listSessions()\n  const main = all.find((m) => m.id === mainSessionId)',
        to: 'export function pendingMemberReqBlocks(mainSessionId: string): PendingMemberReq[] {\n  const all = listSessions()\n  const main = getSession(mainSessionId)'
      }
    ],
    scenario: 'startup',
    expectFail: ['A6']
  },
  /* items:overview 改回读会话文件：每次调用对每条会话整份读一遍。 */
  'overview-full-load': {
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
    scenario: 'startup',
    expectFail: ['A4']
  },
  /* displayOf 少投影一条消息 → 回归基线必须红。 */
  'display-drop': {
    file: 'chat-display.ts',
    edits: [
      {
        from: 'export function displayOf(s: StoredSession): DisplayMessage[] {\n  const messages = s.messages ?? []',
        to: 'export function displayOf(s: StoredSession): DisplayMessage[] {\n  const messages = (s.messages ?? []).slice(1)'
      }
    ],
    scenario: 'display',
    expectFail: ['R1', 'R3']
  }
}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'startup-no-full-load')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const entry = path.join(outDir, `entry-${stamp}.ts`)
  const out = path.join(outDir, `bundle-${stamp}.cjs`)
  fs.writeFileSync(entry, ENTRY_EXPORTS)
  const b = breakName ? BREAKS[breakName] : null
  if (breakName && !b) throw new Error(`未知 --break=${breakName}；可选：${Object.keys(BREAKS).join(' / ')}`)
  const plugins = [
    {
      name: 'getsession-counter',
      setup(build) {
        build.onLoad({ filter: /services[\\/]chat-store\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          if (!src.includes(GETSESSION_FROM)) throw new Error('getSession 计数注入点没找到')
          src = src.replace(GETSESSION_FROM, GETSESSION_TO)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
    }
  ]
  if (b) {
    plugins.push({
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
    })
  }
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

const FIXED_NOW = 1700000000000
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

function writeBoard(home, cards = []) {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({ version: 1, lastSeq: 0, projects: [], cards }))
}

/** 合成 21MB 会话（确定性：同一份内容每次生成一样）。 */
function bigSession(id) {
  const now = FIXED_NOW
  const msgs = []
  for (let i = 0; i < 20; i++) {
    msgs.push({ role: 'user', content: `第 ${i} 轮提问：${'问'.repeat(40)}` })
    msgs.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `第 ${i} 轮回答：${'答'.repeat(40)}` },
        { type: 'tool_use', id: `toolu_${i}`, name: 'read_file', input: { path: `E:/deva/file-${i}.ts` } }
      ]
    })
    msgs.push({
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: `toolu_${i}`, content: `文件 ${i} 的内容` }]
    })
  }
  /* 撑到 21MB：一条 20MB 的 user 消息 + 20 条 50KB 的 assistant 消息。 */
  msgs.push({ role: 'user', content: 'x'.repeat(20 * 1024 * 1024) })
  for (let i = 0; i < 20; i++) {
    msgs.push({ role: 'assistant', content: [{ type: 'text', text: `填充 ${i}：${'y'.repeat(50 * 1024)}` }] })
  }
  /* 需求卡：一条 pending 的 tool_use + 对应边车。 */
  msgs.push({
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'toolu_req_1',
        name: 'board_propose_req',
        input: { title: '需求卡标题', description: '需求卡正文', kind: 'req' }
      }
    ]
  })
  msgs.push({ role: 'user', content: [{ type: 'tool_result', toolUseId: 'toolu_req_1', content: '已登记' }] })
  return {
    id,
    title: `回归基线会话 ${id}`,
    createdAt: now - 30 * DAY,
    updatedAt: now - HOUR,
    messages: msgs,
    todos: [
      {
        id: 't-1',
        listId: 'l-1',
        title: '回归基线清单',
        items: [
          { content: '已完成项', status: 'completed' },
          { content: '进行中项', status: 'in_progress' },
          { content: '待办项', status: 'pending' }
        ],
        at: now - 2 * HOUR
      }
    ],
    reqproposals: {
      toolu_req_1: {
        status: 'pending',
        seed: { kind: 'reqcard', title: '需求卡标题', description: '需求卡正文', sessionTitle: '回归基线会话 sess-big' }
      }
    }
  }
}

/** 合成大夹具（启动序列场景在无真实数据时用）：20 条会话 × 3MB。 */
function synthSessions(now) {
  const out = []
  for (let i = 0; i < 20; i++) {
    const id = `sess-syn-${i}`
    const pad = 'z'.repeat(3 * 1024 * 1024)
    out.push({
      id,
      title: `合成会话 ${i}`,
      createdAt: now - 30 * DAY,
      updatedAt: now - (i + 1) * HOUR,
      messages: [
        { role: 'user', content: pad },
        { role: 'assistant', content: [{ type: 'text', text: `回答 ${i}` }] }
      ],
      ...(i === 0
        ? { todos: [{ id: 't-syn', listId: 'l-syn', title: '合成清单', items: [{ content: 'a', status: 'pending' }], at: now - HOUR }] }
        : {})
    })
  }
  return out
}

function writeHome(home, { sessions = [] } = {}) {
  writeBoard(home, [])
  const chats = path.join(home, 'data', 'chats')
  fs.mkdirSync(chats, { recursive: true })
  for (const s of sessions) fs.writeFileSync(path.join(chats, `${s.id}.json`), JSON.stringify(s))
}

/** 旧形状索引条目（升级前写下的索引：没有 hasDialogue / todoState / pendingReq）。 */
function oldIndexEntry(s) {
  return { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt }
}

/** 给合成夹具写一份旧索引（`migrate` 场景在无真实数据时也要有东西可迁）。 */
function writeOldIndex(home, sessions) {
  fs.writeFileSync(path.join(home, 'data', 'chats', '_index.json'), JSON.stringify(sessions.map(oldIndexEntry)))
}

function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `deva-startup-${tag}-`))
}

/* 真实数据副本：拷贝带重试、跳过运行中实例改动的文件、索引与文件对账，见 lib/real-home.cjs。 */
const { copyRealHome } = require('./lib/real-home.cjs')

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
    timeout: 600000
  })
  return {
    root,
    status: child.status,
    signal: child.signal,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`
  }
}

function hashOf(v) {
  return crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')
}

function readBaseline() {
  if (!fs.existsSync(BASELINE_FILE)) return null
  try {
    return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'))
  } catch {
    return null
  }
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

  const now = Date.now()

  /* 1) 回归：合成 21MB 会话的 displayOf 投影哈希对比基线。 */
  {
    const root = tempRoot('display')
    const home = path.join(root, 'devahome')
    writeHome(home, { sessions: [bigSession('sess-big')] })
    cleanup.push(root)
    const r = run('display', home)
    const h = (r.output.match(/QA_PROJECTION_SHA=([0-9a-f]+)/) ?? [])[1] || ''
    const base = readBaseline()
    if (!base) {
      bad('R1', '基线文件存在（.deva/qa/startup-display-baseline.json）', BASELINE_FILE)
    } else {
      truthy('R1', h === base.sha256, 'displayOf 投影（消息 / 清单 / 需求卡 / 标题）与改动前基线逐字段一致', { current: h.slice(0, 16), baseline: String(base.sha256).slice(0, 16) })
    }
  }

  /* 2) 启动序列：真实数据副本优先；没有就合成大夹具（同样先写一份旧索引，迁移路径一致）。
   *    顺序 migrate → warm → startup：migrate 是「升级后第一次启动」的旧索引回填（首次耗时记 M3 观察值），
   *    warm 量迁移后再调一次（不该再读盘，W1），startup 量稳态启动序列（A 组 / B 组断言）。 */
  {
    const real = SKIP_REAL ? null : copyRealHome('deva-startup-real-')
    let home
    let label
    if (real) {
      cleanup.push(real.root)
      home = real.home
      label = `真实数据副本（${real.sessionCount} 条会话${real.skipped.length ? `，拷贝期间跳过 ${real.skipped.length} 个运行中实例还在改的文件` : ''}）`
    } else {
      const root = tempRoot('synth')
      home = path.join(root, 'devahome')
      const sessions = synthSessions(now)
      writeHome(home, { sessions })
      writeOldIndex(home, sessions)
      cleanup.push(root)
      label = '合成大夹具（20 条 × 3MB，带旧索引）'
    }
    console.log(`\n-- 启动序列：${label} --\n  DEVA_HOME=${home}`)
    run('migrate', home, 'migrate（旧索引首次回填；耗时只作观察值）')
    run('warm', home, 'warm（迁移后再调一次，不该再读盘）')
    run('startup', home, 'startup（启动序列）')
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
    console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(26)} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`)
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
  let root = tempRoot('break')
  let home = path.join(root, 'devahome')
  const now = Date.now()
  if (b.scenario === 'display') {
    writeHome(home, { sessions: [bigSession('sess-big')] })
  } else {
    /* startup：真实数据副本优先（主会话 21.6MB 才能让「整份读」的注入打红 A1）；没有就用合成夹具。 */
    const real = SKIP_REAL ? null : copyRealHome()
    if (real) {
      root = real.root
      home = real.home
      console.log(`-- break=${BREAK} 用真实数据副本（${real.sessionCount} 条会话）--`)
    } else {
      writeHome(home, { sessions: synthSessions(now) })
    }
    /* 索引先建好（正常 bundle 跑 warm），只测注入点本身。 */
    const { out: normal } = await buildBundle(null)
    runChild('warm', normal, home)
    try {
      fs.rmSync(normal, { force: true })
    } catch {
      /* ignore */
    }
  }
  const r = runChild(b.scenario, bundle, home)
  const extra = []
  if (b.scenario === 'display') {
    const h = (r.output.match(/QA_PROJECTION_SHA=([0-9a-f]+)/) ?? [])[1] || ''
    const base = readBaseline()
    if (base && h && h !== base.sha256) extra.push(`  FAIL R1 displayOf 投影与改动前基线逐字段一致 :: {"current":"${h.slice(0, 16)}","baseline":"${String(base.sha256).slice(0, 16)}"}`)
    else extra.push('  PASS R1 displayOf 投影与改动前基线逐字段一致')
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
  console.log(`-- break=${BREAK} → 场景 ${b.scenario}，期望 ${expect.join(' / ')} 红 --`)
  console.log([...r.output.trimEnd().split('\n'), ...extra].filter(Boolean).join('\n') || '(无输出)')
  if (!missing.length) {
    console.log(`\nBREAK OK：注入 ${BREAK} 后 ${expect.join(' / ')} 变红（反向验证成立）`)
    process.exit(0)
  }
  console.log(`\nBREAK 未生效：${missing.join(' / ')} 没有变红`)
  process.exit(1)
}

/* ── 子进程：读盘计数 / getSession 计数 ─────────────────────────────────── */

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
      if (spy.files.length < 12) spy.files.push(b)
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

/* ── 子进程：场景 ─────────────────────────────────────────────────────────── */

async function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  const home = process.env.DEVA_HOME
  const chats = path.join(home, 'data', 'chats')
  const spy = installReadSpy()
  const t = require(bundle)

  const safe = (id, label, fn) => {
    try {
      return fn()
    } catch (e) {
      bad(id, label, e && e.message ? e.message : String(e))
      return undefined
    }
  }

  /* 索引里仍缺 hasDialogue / todoState 的条目 id（读不出的坏会话会一直留在里面）——「允许被读」的集合。 */
  const idsMissingFields = () => {
    try {
      const arr = JSON.parse(fs.readFileSync(path.join(chats, '_index.json'), 'utf8'))
      if (!Array.isArray(arr)) return new Set()
      return new Set(arr.filter((m) => !m || m.hasDialogue === undefined || m.todoState === undefined).map((m) => m.id))
    } catch {
      return new Set()
    }
  }

  if (scen === 'display') {
    const id = 'sess-big'
    const s = safe('D0', '读取合成 21MB 会话', () => t.store.getSession(id))
    if (!s) return
    const display = safe('R1', 'displayOf 不抛错', () => t.display.displayOf(s))
    if (!display) return
    const reqBlocks = t.display.pendingReqBlocks(s)
    const todos = t.todos.activeTodoList(s.todos ?? [], s.todoCancelled ?? [])
    const proj = { title: s.title, messages: display, todos, reqBlocks }
    const sha = hashOf(JSON.stringify(proj))
    console.log(`QA_PROJECTION_SHA=${sha}`)
    const bytes = JSON.stringify(proj).length
    const counts = { messageCount: display.length, todoItems: todos ? todos.items.length : 0, reqBlocks: reqBlocks.length, title: s.title, bytes }
    console.log(`  (display) displayOf 投影：消息 ${counts.messageCount} 条，清单 ${counts.todoItems} 项，需求卡 ${counts.reqBlocks} 张，标题 ${JSON.stringify(counts.title)}，投影 ${bytes} 字节`)
    truthy('R2', counts.messageCount > 0 && !!todos && counts.reqBlocks > 0 && !!counts.title, '投影四段都在（消息 / 清单 / 需求卡 / 标题）', counts)
    const base = readBaseline()
    const want = base ? { messageCount: base.messageCount, todoItems: base.todoItems, reqBlocks: base.reqBlocks, title: base.title, bytes: base.projectionBytes } : null
    eq('R3', counts, want, 'displayOf 投影的四段计数与标题与基线一致（消息 / 清单项 / 需求卡 / 标题；字节数一并核）')
    return
  }

  if (scen === 'migrate') {
    /* 旧索引首次迁移（升级后第一次启动跑的这一步：读全部会话文件回填 hasDialogue / todoState）。
       耗时绑本机（读 144MB 要 2–3 s），只记观察值 M3；硬门禁是回填真的落盘、缺字段时确实读了盘。 */
    let idxBefore = null
    try {
      idxBefore = JSON.parse(fs.readFileSync(path.join(chats, '_index.json'), 'utf8'))
    } catch {
      idxBefore = null
    }
    const missingBefore = Array.isArray(idxBefore)
      ? idxBefore.filter((m) => !m || m.hasDialogue === undefined || m.todoState === undefined).length
      : -1
    spy.reset()
    const a = performance.now()
    const r = safe('M0', '旧索引首次 collectItemsOverview 不抛错', () => t.overview.collectItemsOverview(Date.now()))
    const ms = performance.now() - a
    if (r === undefined) return
    const reads = spy.reads
    let arr
    try {
      arr = JSON.parse(fs.readFileSync(path.join(chats, '_index.json'), 'utf8'))
    } catch (e) {
      bad('M1', '读取迁移后的 _index.json', e && e.message ? e.message : String(e))
      return
    }
    if (!Array.isArray(arr)) {
      bad('M1', '迁移后的 _index.json 是数组', typeof arr)
      return
    }
    const stillMissing = arr.filter((m) => !m || m.hasDialogue === undefined || m.todoState === undefined)
    console.log(
      `  (migrate) 迁移前 ${missingBefore < 0 ? '无 _index.json' : `${idxBefore.length} 条（缺字段 ${missingBefore} 条）`}，首次回填 ${ms.toFixed(1)} ms，读会话文件 ${reads} 次（${(spy.bytes / 1048576).toFixed(1)} MB），迁移后 ${arr.length} 条（仍缺字段 ${stillMissing.length} 条），items ${r.items.length}`
    )
    obs('M3', '旧索引首次迁移耗时（读全部会话文件回填，观察值，不判 FAIL）', { ms: +ms.toFixed(1), reads, missingBefore })
    eq('M1', stillMissing.map((m) => m && m.id), [], '迁移后 _index.json 每条都带 hasDialogue / todoState（落盘）')
    truthy('M2', missingBefore <= 0 || reads > 0, '旧索引缺字段时确实读了会话文件回填（不把 undefined 当「没有」）', { missingBefore, reads })
    return
  }

  if (scen === 'warm') {
    /* 迁移之后再调一次（稳态）：不该再读任何会话文件；仍缺字段的坏条目允许被重试读。 */
    const allow = idsMissingFields()
    spy.reset()
    const a = performance.now()
    const r = t.overview.collectItemsOverview(Date.now())
    const ms = performance.now() - a
    const stray = spy.files.map((f) => f.replace(/\.json$/, '')).filter((id) => !allow.has(id))
    console.log(`  (warm) 迁移后再次 collectItemsOverview ${ms.toFixed(1)} ms（观察值），读会话文件 ${spy.reads} 次，items ${r && r.items ? r.items.length : '?'}`)
    if (allow.size) warn('W1a', `本机索引有 ${allow.size} 条缺字段又读不出的会话（数据坏了、回填不上，不判 FAIL）`, [...allow].slice(0, 6))
    truthy('W1', stray.length === 0, '迁移后再调一次 collectItemsOverview 不读任何会话文件（仍缺字段的坏条目除外）', { reads: spy.reads, stray: stray.slice(0, 5) })
    return
  }

  if (scen === 'startup') {
    /* 选「列表第一条」：openFirstSession 的规则（未归档、非成员会话、updatedAt 最大）。直接读索引，不调 listSessions。 */
    const idxRaw = JSON.parse(fs.readFileSync(path.join(chats, '_index.json'), 'utf8'))
    const first = idxRaw
      .filter((m) => !m.archived && !m.parentId)
      .reduce((a, m) => (!a || m.updatedAt > a.updatedAt ? m : a), null)
    if (!first) {
      bad('A0', '索引里有可打开的第一条会话', '索引为空')
      return
    }
    console.log(`  (startup) 主会话 ${first.id}（${(fs.statSync(path.join(chats, `${first.id}.json`)).size / 1048576).toFixed(1)} MB）`)

    let a = performance.now()
    t.store.listSessions()
    const listMs = performance.now() - a

    /* pendingMemberReqBlocks：只允许读「索引说 pendingReq !== false 的成员会话」（有真待决卡的成员必须读它）。 */
    const allowedPend = new Set(
      idxRaw.filter((m) => m && m.parentId === first.id && m.pendingReq !== false).map((m) => m.id)
    )
    spy.reset()
    a = performance.now()
    t.display.pendingMemberReqBlocks(first.id)
    const pendMs = performance.now() - a
    const pendReads = spy.reads
    const pendStray = spy.files.map((f) => f.replace(/\.json$/, '')).filter((id) => !allowedPend.has(id))

    const gsBefore = globalThis.__qaGetSession ?? 0
    spy.reset()
    a = performance.now()
    await t.modelSwap.scanSessionsByModel(first.id)
    const scanMs = performance.now() - a
    const gsDuringScan = (globalThis.__qaGetSession ?? 0) - gsBefore
    const scanReads = spy.reads
    const scanFiles = spy.files.slice(0, 5)

    /* 看板先预热（冷载 board.json 不计入门禁；观察值另记）。 */
    a = performance.now()
    t.boardStore.allCards()
    const boardMs = performance.now() - a

    spy.reset()
    a = performance.now()
    t.overview.collectItemsOverview(Date.now())
    const overviewMs = performance.now() - a
    const overviewReads = spy.reads

    const attachStart = performance.now()
    const display = t.display.loadDisplay(first.id)
    const attachMs = performance.now() - attachStart

    const total = listMs + pendMs + scanMs + overviewMs
    console.log(
      `  (startup) listSessions ${listMs.toFixed(1)} ms，pendingMemberReqBlocks ${pendMs.toFixed(1)} ms（读会话 ${pendReads} 次），scanSessionsByModel ${scanMs.toFixed(1)} ms（读会话 ${scanReads} 次），items:overview ${overviewMs.toFixed(1)} ms（读会话 ${overviewReads} 次），看板冷载 ${boardMs.toFixed(1)} ms`
    )
    console.log(`  (startup) attach(loadDisplay) ${attachMs.toFixed(1)} ms，消息 ${display.length} 条，scan 期间 getSession ${gsDuringScan} 次`)

    obs('A1', '除 attach 外同步活合计（观察值，不判 FAIL；硬门禁是 A2 / A4 / A5 / A6 的读盘与 getSession 计数）', { total: +total.toFixed(1), listMs: +listMs.toFixed(1), pendMs: +pendMs.toFixed(1), scanMs: +scanMs.toFixed(1), overviewMs: +overviewMs.toFixed(1) })
    eq('A2', gsDuringScan, 0, 'scanSessionsByModel 调 getSession 次数 = 0')
    eq('A5', scanReads, 0, 'scanSessionsByModel 执行期间读会话文件次数 = 0')
    if (allowedPend.size) warn('A6a', `本机主会话有 ${allowedPend.size} 个成员会话 pendingReq !== false（真有待决卡的成员会被读，属允许）`, [...allowedPend].slice(0, 6))
    truthy('A6', pendStray.length === 0, 'pendingMemberReqBlocks 只读索引允许的成员会话（pendingReq !== false 的那些）', { reads: pendReads, allowed: allowedPend.size, stray: pendStray.slice(0, 5) })
    eq('A4', overviewReads, 0, 'items:overview 执行期间读会话文件次数 = 0')
    obs('A3', 'items:overview 在索引已带字段时的耗时（观察值，不判 FAIL；同机参照 ~8–15 ms）', { ms: +overviewMs.toFixed(1) })
    obs('B1', `主会话 attach（loadDisplay）耗时（观察值，不判 FAIL；同机改动前基线约 ${ATTACH_BASELINE_MS} ms）`, { attachMs: +attachMs.toFixed(1), baselineMs: ATTACH_BASELINE_MS })
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ── 入口 ───────────────────────────────────────────────────────────────────── */

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length))
    .then(() => {
      if (fail > 0) process.exit(1)
    })
    .catch((e) => {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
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
