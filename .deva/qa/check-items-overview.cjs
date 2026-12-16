#!/usr/bin/env node
/*
 * #59 最近事项重做（第一步：主进程侧）—— 行为级判据。
 *
 * 覆盖（卡上已确认的定案）：
 *  - 窗口 7 天：四者（updatedAt / enteredColumnAt / 最新 milestone.at / 最新 commit.at）全在窗口外的
 *    clarify 卡**不进**「等你处理」，也不进任何一组；窗口内的进；
 *  - 活动时间取四者**最大值**：只把 enteredColumnAt / milestone.at / commit.at 之一做新（其余都旧）
 *    也能进窗口；只把 updatedAt 做新（评论刷新）也算活动（按 Deva 口径 A）；
 *  - 子卡（父卡未结）不单独成行；`cancel` 列不进任何组；7 天内结项进「刚完成」，8 天前结项不进；
 *  - 待决请求（`pendingAsk` / `pendingPlan` / `pendingMount` / `pendingDispatch`）进「等你处理」，
 *    `pendingKind` 对应；不必依赖渲染层 `sessionStates[].attention`；
 *  - 定时任务会话（`tasks.json` 里 `sessionId` 那个）不进任何组；
 *  - 在跑会话（`busySessions`）标「进行中」、`chips` 含 `running`；有未完成清单的会话进「进行中」；
 *    清单全完成的会话进「刚完成」（via todos）；
 *  - **成员会话**只有「主对话 `members[].last` 是 done 且在窗口内」才进「刚完成」（via member）：
 *    有未完成清单 / 只聊过没交差 / 交差失败 的都不进；
 *  - **一个会话只进一组**：`wait` / `active` 已收的会话不再进 `done`（不能同一件事两行）；
 *  - 会话窗口按 `max(updatedAt, lastActivityAt)` 判（`updatedAt` 8 天前、`lastActivityAt` 1 天前的仍算有动作）；
 *    7 天外 / 无对话 / 已归档会话不进；
 *  - 入口徽标 `badge` = 「等你处理」条数 + 「进行中」总条数（`wait.length + activeTotal`）；
 *  - 「进行中」上限 `activeLimit`（12 条）：超出折 count，`activeTotal` 给总数；
 *  - `--break=<name>` 反向注入确认会红（no-max / no-window / no-pending / no-schedule / bad-badge / no-running /
 *    window-by-updated / no-group-dedupe / member-status-ignored）。
 *
 * 跑法：
 *   node .deva/qa/check-items-overview.cjs
 *   node .deva/qa/check-items-overview.cjs --break=no-max
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME（board-store / chat-store / tasks 都是模块级只读一次盘）；
 * bundle 在父进程构建一次，子进程通过 QA_BUNDLE 复用。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO_ROOT = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

let pass = 0
let fail = 0
const ok = (id, label, extra) => {
  pass++
  console.log(`  PASS ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const bad = (id, label, extra) => {
  fail++
  console.log(`  FAIL ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const actualOf = (v) => {
  if (v === undefined) return '(undefined)'
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 260 ? s.slice(0, 260) + '…' : s
}
const eq = (id, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) ok(id, '')
  else bad(id, `实际=${actualOf(actual)} 期望=${actualOf(expected)}`)
}
const truthy = (id, cond, detail) => {
  if (cond) ok(id, '')
  else bad(id, detail)
}

/* ── 父进程：构建 bundle / 跑场景 / 反向注入 ───────────────────────────────── */

const ENTRY_EXPORTS = `
import * as overview from ${JSON.stringify(path.join(SRC_MAIN, 'items-overview.ts'))}
import * as locks from ${JSON.stringify(path.join(SRC_MAIN, 'chat-locks.ts'))}
import * as state from ${JSON.stringify(path.join(SRC_MAIN, 'chat-state.ts'))}
export * as stub from ${JSON.stringify(STUB)}
export { overview, locks, state }
`

/**
 * 反向注入：把实现改错，断言必须变红。`from` 必须逐字符出现在源码里（找不到会直接报错，
 * 免得「注入点失效 → 判据还绿」）。
 */
const BREAKS = {
  'no-max': {
    file: 'items-overview.ts',
    from: '  if (typeof c.enteredColumnAt === \'number\' && c.enteredColumnAt > at) at = c.enteredColumnAt',
    to: '  if (false) at = c.enteredColumnAt',
    scenario: 'window',
    expectFail: 'W5'
  },
  'no-window': {
    file: 'items-overview.ts',
    from: '    .filter((c) => cardActivityAt(c) > 0 && now - cardActivityAt(c) <= WINDOW_DAYS * DAY_MS)',
    to: '    .filter((c) => cardActivityAt(c) > 0)',
    scenario: 'window',
    expectFail: 'W2'
  },
  'no-pending': {
    file: 'items-overview.ts',
    from: 'function pendingKindOf(sessionId: string): PendingKind {',
    to: 'function pendingKindOf(sessionId: string): PendingKind {\n  void sessionId\n  if (true) return \'\'',
    scenario: 'pending',
    expectFail: 'P3'
  },
  'no-schedule-filter': {
    file: 'items-overview.ts',
    from: '  if (findTaskBySession(m.id)) return false',
    to: '  if (false) return false',
    scenario: 'pending',
    expectFail: 'P7'
  },
  'bad-badge': {
    file: 'items-overview.ts',
    from: '  const badge = wait.length + activeTotal',
    to: '  const badge = wait.length',
    scenario: 'pending',
    expectFail: 'P12'
  },
  'no-running': {
    file: 'items-overview.ts',
    from: '        running: busySessions.has(m.id),',
    to: '        running: false,',
    scenario: 'pending',
    expectFail: 'P1'
  },
  /* #59 复核：窗口只看 `updatedAt`（漏掉 `lastActivityAt` 更近的会话）→ P17 必须红。 */
  'window-by-updated': {
    file: 'items-overview.ts',
    from: '  if (now - sessionActivityAt(m) > WINDOW_DAYS * DAY_MS) return false',
    to: '  if (now - m.updatedAt > WINDOW_DAYS * DAY_MS) return false',
    scenario: 'pending',
    expectFail: 'P17'
  },
  /* #59 复核：去掉「一个会话只进一组」的收口 → 有未完成清单的成员会同时进两组，P14 必须红。 */
  'no-group-dedupe': {
    file: 'items-overview.ts',
    from: '    if (taken.has(sessionKey(s.id))) continue',
    to: '    if (false) continue',
    scenario: 'pending',
    expectFail: 'P14'
  },
  /* #59 复核：成员分支只要「有 last 就算交差」（不判 status）→ 失败的成员进 done，P16 必须红。 */
  'member-status-ignored': {
    file: 'items-overview.ts',
    from: '      if (!last || last.status !== \'done\' || now - last.at > WINDOW_DAYS * DAY_MS) continue',
    to: '      if (!last) continue',
    scenario: 'pending',
    expectFail: 'P16'
  }}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'items-overview')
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
              if (!src.includes(b.from)) {
                throw new Error(`--break=${breakName} 注入点没找到（${b.file}）：${b.from}`)
              }
              src = src.replace(b.from, b.to)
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
      return out
    })
}

function runChild(scenario, bundlePath) {
  const root = path.join(
    os.tmpdir(),
    `deva-itemsoverview-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  )
  const home = path.join(root, 'devahome')
  const up = path.join(root, 'up')
  const app = path.join(root, 'app')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(up, { recursive: true })
  fs.mkdirSync(app, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    QA_ROOT: root,
    QA_BUNDLE: bundlePath,
    USERPROFILE: up,
    HOME: up,
    APPDATA: app,
    TEST_HOME: up,
    TEST_APPDATA: app
  }
  const child = spawnSync(process.execPath, [__filename, `--scenario=${scenario}`], {
    env,
    encoding: 'utf8',
    timeout: 120000
  })
  return {
    root,
    status: child.status,
    signal: child.signal,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`
  }
}

async function runAll() {
  const bundle = await buildBundle(null)
  const scenarios = ['window', 'pending', 'limit']
  const rows = []
  for (const scen of scenarios) {
    const r = runChild(scen, bundle)
    console.log(`\n-- ${scen} --`)
    console.log(r.output.trimEnd() || '(无输出)')
    const fails = r.output.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: r.status, fails, signal: r.signal })
    try {
      fs.rmSync(r.root, { recursive: true, force: true })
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
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(15)} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`
    )
  }
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length ? 1 : 0)
}

async function runBreak() {
  const b = BREAKS[BREAK]
  if (!b) {
    console.error(`未知 --break=${BREAK}；可选：${Object.keys(BREAKS).join(' / ')}`)
    process.exit(2)
  }
  const bundle = await buildBundle(BREAK)
  const r = runChild(b.scenario, bundle)
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const lines = r.output.split('\n')
  const hit = lines.some((l) => l.startsWith(`  FAIL ${b.expectFail} `))
  console.log(`-- break=${BREAK} → 场景 ${b.scenario}，期望 ${b.expectFail} 红 --`)
  console.log(r.output.trimEnd() || '(无输出)')
  if (hit) {
    console.log(`\nBREAK OK：注入 ${BREAK} 后 ${b.expectFail} 变红（反向验证成立）`)
    process.exit(0)
  }
  console.log(`\nBREAK 未生效：${b.expectFail} 没有变红`)
  process.exit(1)
}

/* ── 子进程：夹具 ─────────────────────────────────────────────────────────── */

const NOW = 1700000000000
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

/** 一张卡（协议字段尽量齐，`over` 覆盖差异项）。 */
const card = (id, seq, over = {}) => ({
  id,
  seq,
  title: `QA 卡 ${seq}`,
  kind: 'req',
  cardType: 'item',
  column: 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: NOW - 60 * DAY,
  updatedAt: NOW - 30 * DAY,
  enteredColumnAt: NOW - 30 * DAY,
  comments: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  decisions: [],
  milestones: [],
  commits: [],
  verifications: [],
  ...over
})

/** 一个会话文件（`StoredSession` 最小形状：至少一条 user 消息）。 */
const session = (id, over = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: NOW - 30 * DAY,
  updatedAt: NOW - HOUR,
  messages: [{ role: 'user', content: '你好' }],
  ...over
})

/**
 * 主对话 `members[]` 里的一条成员条目（最小形状）。
 *
 * `last` 就是「最近一次交差」：`chat-members.ts` 的 `recordConclusion()` 在每轮成员回合收尾写它。
 * 传 null / 缺省 = 这条成员还没有过交差记录（建了没跑过、或只被 @ 加进来）。
 */
const memberRef = (sessionId, last) => ({
  sessionId,
  name: `成员-${sessionId}`,
  origin: 'created',
  personaId: 'qa',
  root: null,
  duty: '',
  addedAt: NOW - 10 * DAY,
  ...(last ? { last: { text: '已交差', ...last } } : {})
})

function writeHome({ cards = [], sessions = [], tasks = [] } = {}) {
  const home = process.env.DEVA_HOME
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq ?? 0)),
        projects: [{ id: 'p1', name: 'QA 项目', root: null, createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
  const chatsDir = path.join(home, 'data', 'chats')
  fs.mkdirSync(chatsDir, { recursive: true })
  for (const s of sessions) fs.writeFileSync(path.join(chatsDir, `${s.id}.json`), JSON.stringify(s))
  fs.writeFileSync(
    path.join(home, 'tasks.json'),
    JSON.stringify({ version: 1, tasks })
  )
}

function makeTask(id, sessionId) {
  return {
    id,
    title: `定时任务 ${id}`,
    prompt: '定时跑一下',
    auth: { personaId: 'qa', modelRef: null },
    schedule: { kind: 'recurring', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
    status: 'active',
    sessionId,
    createdAt: NOW - 10 * DAY,
    consecutiveErrors: 0,
    runs: [],
    lastRunAt: null,
    nextRunAt: NOW + DAY
  }
}

const idsIn = (rows, pick) => rows.map((r) => pick(r))
const hasCard = (rows, id) => rows.some((r) => r.card && r.card.id === id)
const hasSession = (rows, id) => rows.some((r) => r.session && r.session.id === id)

/* ── 子进程：场景与断言 ───────────────────────────────────────────────────── */

async function runScenario(scen) {
  const T = require(process.env.QA_BUNDLE)
  const overview = T.overview
  const locks = T.locks
  const state = T.state

  if (scen === 'window') {
    const cards = [
      /* 1 停滞 >7 天的 clarify 卡：四者全旧 → 不进任何组 */
      card('c-stale-clarify', 1, { column: 'clarify' }),
      /* 2 澄清列、enteredColumnAt 近（2 天前）→ 进等你处理 */
      card('c-clarify-recent', 2, { column: 'clarify', enteredColumnAt: NOW - 2 * DAY }),
      /* 3 building、只有 milestone 近（1 天前）→ 进行中（活动取 max） */
      card('c-milestone-recent', 3, {
        column: 'building',
        milestones: [{ id: 'm1', at: NOW - 1 * DAY, stage: 'build', title: '实现' }]
      }),
      /* 4 building、只有 commit 近（3 天前）→ 进行中（活动取 max） */
      card('c-commit-recent', 4, {
        column: 'building',
        commits: [{ sha: 'a'.repeat(40), message: 'fix', at: NOW - 3 * DAY, source: 'manual' }]
      }),
      /* 5 clarify、updatedAt 被评论刷成 1 天前、其余旧 → 按 (A) 口径也进等你处理 */
      card('c-comment-recent', 5, { column: 'clarify', updatedAt: NOW - 1 * DAY }),
      /* 6 子卡（父卡 c-clarify-recent 未结）→ 不单独成行 */
      card('c-child', 6, {
        column: 'clarify',
        parentId: 'c-clarify-recent',
        updatedAt: NOW - 1 * DAY,
        enteredColumnAt: NOW - 1 * DAY
      }),
      /* 7 cancel 列 → 不进任何组 */
      card('c-cancel', 7, { column: 'cancel', updatedAt: NOW - 1 * DAY, enteredColumnAt: NOW - 1 * DAY }),
      /* 8 7 天内结项 → 进刚完成 */
      card('c-closed-recent', 8, {
        column: 'building',
        closedAt: NOW - 3 * DAY,
        updatedAt: NOW - 3 * DAY,
        enteredColumnAt: NOW - 3 * DAY
      }),
      /* 9 8 天前结项 → 不进刚完成（窗口外） */
      card('c-closed-old', 9, {
        column: 'building',
        closedAt: NOW - 8 * DAY,
        updatedAt: NOW - 8 * DAY,
        enteredColumnAt: NOW - 8 * DAY
      }),
      /* 10 building、四者全旧 → 不进 */
      card('c-old-active', 10, { column: 'building' })
    ]
    writeHome({ cards })
    const r = overview.itemsOverview(NOW)
    eq('W1 不入窗口的卡在 wait 里没出现：stale clarify 不在等你处理', hasCard(r.wait, 'c-stale-clarify'), false)
    eq('W2 停滞 >7 天的 clarify 卡不进任何组', {
      wait: hasCard(r.wait, 'c-stale-clarify'),
      active: hasCard(r.active, 'c-stale-clarify'),
      done: hasCard(r.done, 'c-stale-clarify')
    }, { wait: false, active: false, done: false })
    eq('W3 clarify 卡在窗口内进等你处理（reason=clarify）', (() => {
      const w = r.wait.find((x) => x.card.id === 'c-clarify-recent')
      return w ? { kind: w.kind, reason: w.reason } : null
    })(), { kind: 'card', reason: 'clarify' })
    /* 四者取 max：只有 milestone 新 → 活动时间就是 milestone.at，在窗口内 */
    eq('W4 只靠 milestone 新（其余旧）也能进窗口（活动取 max）', hasCard(r.active, 'c-milestone-recent'), true)
    eq('W5 只靠 enteredColumnAt 新也算活动：c-clarify-recent 的 activityDaysAgo=2', (() => {
      const w = r.wait.find((x) => x.card.id === 'c-clarify-recent')
      return w ? w.card.activityDaysAgo : null
    })(), 2)
    eq('W6 只靠 commit 新（其余旧）也能进窗口（活动取 max）', hasCard(r.active, 'c-commit-recent'), true)
    eq('W7 只被评论刷新 updatedAt 也算活动（口径 A）：c-comment-recent 进等你处理', hasCard(r.wait, 'c-comment-recent'), true)
    eq('W8 子卡（父卡未结）不单独成行', {
      wait: hasCard(r.wait, 'c-child'),
      active: hasCard(r.active, 'c-child'),
      done: hasCard(r.done, 'c-child')
    }, { wait: false, active: false, done: false })
    eq('W9 cancel 列卡不进任何组', {
      wait: hasCard(r.wait, 'c-cancel'),
      active: hasCard(r.active, 'c-cancel'),
      done: hasCard(r.done, 'c-cancel')
    }, { wait: false, active: false, done: false })
    eq('W10 7 天内结项的卡进刚完成（via closed）', (() => {
      const d = r.done.find((x) => x.card.id === 'c-closed-recent')
      return d ? { kind: d.kind, via: d.via } : null
    })(), { kind: 'card', via: 'closed' })
    eq('W11 8 天前结项的卡不进刚完成', hasCard(r.done, 'c-closed-old'), false)
    eq('W12 四者全旧的 building 卡不进任何组', {
      wait: hasCard(r.wait, 'c-old-active'),
      active: hasCard(r.active, 'c-old-active'),
      done: hasCard(r.done, 'c-old-active')
    }, { wait: false, active: false, done: false })
    eq('W13 窗口天数下发了 windowDays=7', r.windowDays, 7)
    eq('W14 卡 activityDaysAgo 按 max 算：c-milestone-recent=1', (() => {
      const a = r.active.find((x) => x.card.id === 'c-milestone-recent')
      return a ? a.card.activityDaysAgo : null
    })(), 1)
    eq('W15 badge = wait + activeTotal', r.badge, r.wait.length + r.activeTotal)
    return
  }

  if (scen === 'pending') {
    const sessions = [
      session('s-pending-ask'),
      session('s-pending-plan'),
      session('s-pending-mount'),
      session('s-pending-dispatch'),
      session('s-running'),
      session('s-todos', {
        todos: [
          {
            id: 'tu1',
            listId: 'td-1',
            title: '正在做的清单',
            items: [
              { content: '第一步', status: 'completed' },
              { content: '第二步', status: 'pending' }
            ],
            at: NOW - HOUR
          }
        ]
      }),
      session('s-done-todos', {
        todos: [
          {
            id: 'tu2',
            listId: 'td-2',
            title: '已经做完的清单',
            items: [{ content: '做完', status: 'completed' }],
            at: NOW - 2 * HOUR
          }
        ]
      }),
      /* 主对话：成员条目是「刚交差」的唯一可重算来源（`recordConclusion()` 写 `last`，落盘在主对话上）。 */
      session('s-main', {
        members: [
          memberRef('mem-delivered', { at: NOW - 2 * HOUR, status: 'done' }),
          memberRef('mem-with-todos', { at: NOW - 3 * HOUR, status: 'done' }),
          /* 成员建了但还没跑过 / 没有交差记录：ref 存在、`last` 缺省。 */
          memberRef('mem-chat-only'),
          memberRef('mem-failed', { at: NOW - 3 * HOUR, status: 'failed' })
        ]
      }),
      session('mem-delivered', { parentId: 's-main' }),
      session('mem-with-todos', {
        parentId: 's-main',
        todos: [
          {
            id: 'tu4',
            listId: 'td-4',
            title: '成员没做完的清单',
            items: [{ content: '还没做', status: 'pending' }],
            at: NOW - HOUR
          }
        ]
      }),
      session('mem-chat-only', { parentId: 's-main' }),
      session('mem-failed', { parentId: 's-main' }),
      /* #59 复核：`updatedAt` 在窗口外、`lastActivityAt` 在窗口内 → 仍算「有动作」，不能被窗口踢掉。 */
      session('s-activity-window', {
        updatedAt: NOW - 8 * DAY,
        lastActivityAt: NOW - DAY,
        todos: [
          {
            id: 'tu5',
            listId: 'td-5',
            title: '越过 updatedAt 的活动',
            items: [{ content: '还在做', status: 'pending' }],
            at: NOW - DAY
          }
        ]
      }),
      session('s-old', { updatedAt: NOW - 30 * DAY }),
      session('s-nomsg', { messages: [], updatedAt: NOW - HOUR }),
      session('s-archived', { archived: true }),
      session('task-qa1', {
        todos: [
          {
            id: 'tu3',
            listId: 'td-3',
            title: '定时任务的清单',
            items: [{ content: '定时做的事', status: 'pending' }],
            at: NOW - HOUR
          }
        ]
      })
    ]
    const tasks = [makeTask('t1', 'task-qa1')]
    writeHome({ sessions, tasks })
    locks.busySessions.set('s-running', 'turn-1')
    state.pendingAsk.set('ask-1', { resolve: () => {}, turnId: 'turn-a', sessionId: 's-pending-ask' })
    state.pendingPlan.set('plan-1', { resolve: () => {}, turnId: 'turn-b', sessionId: 's-pending-plan' })
    state.pendingMount.set('mount-1', { resolve: () => {}, turnId: 'turn-c', sessionId: 's-pending-mount' })
    state.pendingDispatch.set('disp-1', {
      resolve: () => {},
      turnId: 'turn-d',
      sessionId: 's-pending-dispatch',
      askedAt: NOW - HOUR
    })
    const r = overview.itemsOverview(NOW)
    eq('P1 在跑会话进进行中（chips 含 running）', (() => {
      const a = r.active.find((x) => x.session.id === 's-running')
      return a ? a.chips.includes('running') : false
    })(), true)
    eq('P2 待决请求（ask）进等你处理', (() => {
      const w = r.wait.find((x) => x.session.id === 's-pending-ask')
      return w ? { kind: w.kind, reason: w.reason, pendingKind: w.pendingKind } : null
    })(), { kind: 'session', reason: 'pending', pendingKind: 'ask' })
    eq('P3 plan 待决进等你处理且 pendingKind=plan', (() => {
      const w = r.wait.find((x) => x.session.id === 's-pending-plan')
      return w ? w.pendingKind : null
    })(), 'plan')
    eq('P4 mount 待决进等你处理且 pendingKind=mount', (() => {
      const w = r.wait.find((x) => x.session.id === 's-pending-mount')
      return w ? w.pendingKind : null
    })(), 'mount')
    eq('P5 dispatch 待决进等你处理且 pendingKind=dispatch', (() => {
      const w = r.wait.find((x) => x.session.id === 's-pending-dispatch')
      return w ? w.pendingKind : null
    })(), 'dispatch')
    eq('P6 有未完成清单的会话进进行中（chips 含 todos）', (() => {
      const a = r.active.find((x) => x.session.id === 's-todos')
      return a ? a.chips.includes('todos') : false
    })(), true)
    eq('P7 定时任务会话不进任何组', {
      wait: hasSession(r.wait, 'task-qa1'),
      active: hasSession(r.active, 'task-qa1'),
      done: hasSession(r.done, 'task-qa1')
    }, { wait: false, active: false, done: false })
    eq('P8 清单全完成的会话进刚完成（via todos）', (() => {
      const d = r.done.find((x) => x.session.id === 's-done-todos')
      return d ? { via: d.via, kind: d.kind } : null
    })(), { via: 'todos', kind: 'session' })
    eq('P9 成员有 done 交差记录且窗口内 → 刚完成（via member）', (() => {
      const d = r.done.find((x) => x.session.id === 'mem-delivered')
      return d ? { via: d.via, daysAgo: d.daysAgo } : null
    })(), { via: 'member', daysAgo: 0 })
    /*
     * #59 复核：成员会话「有未完成清单」时不能再进刚完成——
     * 它已经在「进行中」（chips: todos），同一件事不能两行、一处说在做一处说做完了。
     */
    eq('P14 成员有未完成清单：只在进行中，不同时进刚完成', {
      active: hasSession(r.active, 'mem-with-todos'),
      done: hasSession(r.done, 'mem-with-todos')
    }, { active: true, done: false })
    eq('P15 纯聊天成员（没有交差记录）不进刚完成', hasSession(r.done, 'mem-chat-only'), false)
    eq('P16 成员 last.status=failed 不算交差、不进刚完成', hasSession(r.done, 'mem-failed'), false)
    eq('P17 updatedAt 在窗口外但 lastActivityAt 在窗口内 → 仍算有动作、进进行中', (() => {
      const a = r.active.find((x) => x.session.id === 's-activity-window')
      return a ? { chips: a.chips, daysAgo: a.daysAgo } : null
    })(), { chips: ['todos'], daysAgo: 1 })
    eq('P18 同一会话不重复出现在两组（wait / active / done 键唯一）', (() => {
      const keys = [
        ...r.wait.filter((x) => x.kind === 'session').map((x) => x.key),
        ...r.active.filter((x) => x.kind === 'session').map((x) => x.key),
        ...r.done.filter((x) => x.kind === 'session').map((x) => x.key)
      ]
      return keys.length - new Set(keys).size
    })(), 0)
    eq('P10 7 天外 / 无对话 / 已归档会话都不进任何组', {
      old: hasSession(r.wait, 's-old') || hasSession(r.active, 's-old') || hasSession(r.done, 's-old'),
      nomsg: hasSession(r.wait, 's-nomsg') || hasSession(r.active, 's-nomsg') || hasSession(r.done, 's-nomsg'),
      archived: hasSession(r.wait, 's-archived') || hasSession(r.active, 's-archived') || hasSession(r.done, 's-archived')
    }, { old: false, nomsg: false, archived: false })
    eq('P11 wait 组：4 个待决会话都在等你处理', r.wait.filter((x) => x.kind === 'session').length, 4)
    eq('P12 badge 是「等你处理 + 进行中」：与两组实际条数一致', r.badge, r.wait.length + r.activeTotal)
    eq('P13 待决会话不在进行中（一个会话只进一组）', hasSession(r.active, 's-pending-ask'), false)
    return
  }

  if (scen === 'limit') {
    const cards = []
    for (let i = 1; i <= 15; i++) {
      cards.push(card(`c-move-${i}`, i, { column: 'building', updatedAt: NOW - i * HOUR, enteredColumnAt: NOW - i * HOUR }))
    }
    writeHome({ cards, sessions: [] })
    const r = overview.itemsOverview(NOW)
    eq('L1 进行中最多露 activeLimit 条（12）', r.active.length, 12)
    eq('L2 activeTotal 给总数（15）', r.activeTotal, 15)
    eq('L3 activeLimit 下发了下来', r.activeLimit, 12)
    eq('L4 badge 用总数（wait 0 + activeTotal 15）', r.badge, 15)
    eq('L5 进行中按最近动倒序：第一条是 1 小时前的 c-move-1', r.active[0].card.id, 'c-move-1')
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
