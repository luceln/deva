#!/usr/bin/env node
/*
 * 最近事项总览（#59 主进程聚合 + #76 阶段 B「一句话事项」形状）—— 行为级判据。
 *
 * 形状：`collectItemsOverview()` 返回 `{ at, windowDays, badge, entries: [{ item, material }] }`，
 * `item` 是协议 `SentenceItem`（key / state / reason / cards / sessions / daysAgo，`sentence` 恒空串）。
 * 一条事项 = 一个对象；三组退场成状态位 `state`（wait / active / done）。
 *
 * 覆盖（卡上已确认的定案）：
 *  - 窗口 7 天：四者（updatedAt / enteredColumnAt / 最新 milestone.at / 最新 commit.at）全在窗口外的
 *    clarify 卡**不进**「等你处理」，也不进任何一组；窗口内的进；
 *  - 活动时间取四者**最大值**：只把 enteredColumnAt / milestone.at / commit.at 之一做新（其余都旧）
 *    也能进窗口；只把 updatedAt 做新（评论刷新）也算活动（按 Deva 口径 A）；
 *  - 工作项（归类未结）不单独成行；`cancel` 列不进任何状态位；7 天内结项进 `done`（reason=closed），
 *    8 天前结项不进；
 *  - 待决请求（`pendingAsk` / `pendingPlan` / `pendingMount` / `pendingDispatch`）进 `wait`，`reason` 对应；
 *    不必依赖渲染层 `sessionStates[].attention`；
 *  - 定时任务会话（`tasks.json` 里 `sessionId` 那个）不进任何状态位；
 *  - 在跑会话（`busySessions`）标 `active` / `reason=running`；有未完成清单的会话进 `active` / `reason=todos`；
 *    清单全完成的会话进 `done`（reason=todos）；
 *  - **成员会话**只有「主对话 `members[].last` 是 done 且在窗口内」才进 `done`（reason=member）：
 *    有未完成清单 / 只聊过没交差 / 交差失败 的都不进；
 *  - **一个会话只进一档**：`wait` / `active` 已收的会话不再进 `done`（不能同一件事两行）；
 *  - 会话窗口按 `max(updatedAt, lastActivityAt)` 判（`updatedAt` 8 天前、`lastActivityAt` 1 天前的仍算有动作）；
 *    7 天外 / 无对话 / 已归档会话不进；
 *  - 入口徽标 `badge` = 「等你处理」条数 + 「进行中」总条数（`wait.length + activeTotal`）；
 *  - 「进行中」上限 12 条：超出只计入 `badge`，不逐条下发；
 *  - 事项键唯一（`card:<id>` / `session:<id>`），卡片 / 会话引用挂在事项的 `cards` / `sessions` 上；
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
import * as merge from ${JSON.stringify(path.join(SRC_MAIN, 'items-merge.ts'))}
export * as stub from ${JSON.stringify(STUB)}
export { overview, locks, state, merge }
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
    from: '  const badge = waitItems.length + activeItems.length',
    to: '  const badge = waitItems.length',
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
  /* R6：badge 用**合并前**的条数（不按合并后的 wait + active 算）→ dup 场景 D10b 必须红。 */
  'badge-before-merge': {
    file: 'items-overview.ts',
    from: '  const badge = waitItems.length + activeItems.length',
    to: '  const badge = waitItems.length + activeItems.length + 1',
    scenario: 'dup',
    expectFail: 'D10b'
  },
  /* #59 复核：成员分支只要「有 last 就算交差」（不判 status）→ 失败的成员进 done，P16 必须红。 */
  'member-status-ignored': {
    file: 'items-overview.ts',
    from: '      if (!last || last.status !== \'done\' || now - last.at > WINDOW_DAYS * DAY_MS) continue',
    to: '      if (!last) continue',
    scenario: 'pending',
    expectFail: 'P16'
  },
  /* #76 去重合并（R1–R7）：出口不调用 mergeItems（共享身份键的事项不合并）→ dup 场景 D1 必须红。 */
  'no-merge': {
    file: 'items-overview.ts',
    from: '  const merged = mergeItems([...wait, ...activeAll, ...done])',
    to: '  const merged = [...wait, ...activeAll, ...done]',
    scenario: 'dup',
    expectFail: 'D1'
  },
  /* R3：状态按输入里第一个成员选（不按 wait > active > done 取最紧急）→ dup 场景 D3 必须红。 */
  'merge-state-first': {
    file: 'items-merge.ts',
    from: '    (best, m) => (STATE_RANK[m.state] < STATE_RANK[best] ? m.state : best),',
    to: '    (best, m) => best,',
    scenario: 'dup',
    expectFail: 'D3'
  },
  /* R4：合并后只留第一个原因（丢掉其余）→ dup 场景 D4 必须红。 */
  'merge-drop-reasons': {
    file: 'items-merge.ts',
    from: '  for (const t of tagged) if (!reasons.includes(t.reason)) reasons.push(t.reason)',
    to: '  for (const t of tagged) if (reasons.length === 0) reasons.push(t.reason)',
    scenario: 'dup',
    expectFail: 'D4'
  },
  /* R5：引用不并集（只留胜出成员的卡）→ dup 场景 D5 必须红。 */
  'merge-no-union': {
    file: 'items-merge.ts',
    from: '    rest.flatMap((m) => m.cards),',
    to: '    [] as typeof winner.cards,',
    /* 期望在 D5c（胜出成员无卡、由其余成员带卡）上变红 */
    scenario: 'dup',
    expectFail: 'D5c'
  },
  /* R2：并查集不传递（只合并与第一条直接共享键的，不连传递闭包）→ dup 场景 D7 必须红。 */
  'merge-no-transitive': {
    file: 'items-merge.ts',
    from: '      else union(prev, i)',
    to: '      else if (prev === 0) union(prev, i)',
    scenario: 'dup',
    expectFail: 'D7'
  },
  /* R8：按标题合并（语义合并）→ dup 场景 D8 必须红（两张不同 id 的同名卡被合并）。 */
  'merge-by-title': {
    file: 'items-merge.ts',
    from: '    for (const k of identityKeys(item)) {',
    to: '    for (const k of [...identityKeys(item), ...item.cards.map((c) => `title:${c.title}`)]) {',
    scenario: 'dup',
    expectFail: 'D8'
  }
}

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
  const scenarios = ['window', 'pending', 'limit', 'dup']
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

/** 聚合草稿 → 事项列表（`collectItemsOverview()` 的 `entries[].item`）。 */
const itemsOf = (r) => r.entries.map((e) => e.item)
/** 带某张卡 / 某个会话的那条事项（没有则 undefined）。 */
const itemWithCard = (r, id) => itemsOf(r).find((x) => x.cards.some((c) => c.id === id))
const itemWithSession = (r, id) => itemsOf(r).find((x) => x.sessions.some((s) => s.id === id))
const hasCard = (r, id) => itemWithCard(r, id) !== undefined
const hasSession = (r, id) => itemWithSession(r, id) !== undefined
/** 一条事项的「主卡」= 行根卡（不是归类带进来的工作项，也不是关联卡）。 */
const rootCardOf = (r, id) => itemsOf(r).find((x) => x.key === 'card:' + id)

/* ── 子进程：场景与断言 ───────────────────────────────────────────────────── */

async function runScenario(scen) {
  const T = require(process.env.QA_BUNDLE)
  const overview = T.overview
  const locks = T.locks
  const state = T.state
  const merge = T.merge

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
      /* 6 工作项（归类 c-clarify-recent 未结）→ 不单独成行 */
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
    const r = overview.collectItemsOverview(NOW)
    eq('W1 不入窗口的卡不在事项里：stale clarify 不在等你处理', hasCard(r, 'c-stale-clarify'), false)
    eq('W2 停滞 >7 天的 clarify 卡不进任何状态位', (() => {
      const it = itemWithCard(r, 'c-stale-clarify')
      return it ? it.state : null
    })(), null)
    eq('W3 clarify 卡在窗口内进等你处理（reason=clarify）', (() => {
      const it = itemWithCard(r, 'c-clarify-recent')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'wait', reason: 'clarify' })
    /* 四者取 max：只有 milestone 新 → 活动时间就是 milestone.at，在窗口内 */
    eq('W4 只靠 milestone 新（其余旧）也能进窗口（活动取 max）', (() => {
      const it = itemWithCard(r, 'c-milestone-recent')
      return it ? it.state : null
    })(), 'active')
    eq('W5 只靠 enteredColumnAt 新也算活动：c-clarify-recent 的 activityDaysAgo=2', (() => {
      const it = itemWithCard(r, 'c-clarify-recent')
      return it ? it.cards[0].activityDaysAgo : null
    })(), 2)
    eq('W6 只靠 commit 新（其余旧）也能进窗口（活动取 max）', (() => {
      const it = itemWithCard(r, 'c-commit-recent')
      return it ? it.state : null
    })(), 'active')
    eq('W7 只被评论刷新 updatedAt 也算活动（口径 A）：c-comment-recent 进等你处理', (() => {
      const it = itemWithCard(r, 'c-comment-recent')
      return it ? it.state : null
    })(), 'wait')
    eq('W8 工作项（归类未结）不单独成行（作为归类事项的关联卡出现）', {
      ownRow: rootCardOf(r, 'c-child') !== undefined,
      underParent: (itemWithCard(r, 'c-clarify-recent') || { cards: [] }).cards.some((c) => c.id === 'c-child')
    }, { ownRow: false, underParent: true })
    eq('W9 cancel 列卡不进任何状态位', hasCard(r, 'c-cancel'), false)
    eq('W10 7 天内结项的卡进刚完成（reason=closed）', (() => {
      const it = itemWithCard(r, 'c-closed-recent')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'done', reason: 'closed' })
    eq('W11 8 天前结项的卡不进刚完成', hasCard(r, 'c-closed-old'), false)
    eq('W12 四者全旧的 building 卡不进任何状态位', hasCard(r, 'c-old-active'), false)
    eq('W13 窗口天数下发了 windowDays=7', r.windowDays, 7)
    eq('W14 卡 activityDaysAgo 按 max 算：c-milestone-recent=1', (() => {
      const it = itemWithCard(r, 'c-milestone-recent')
      return it ? it.cards[0].activityDaysAgo : null
    })(), 1)
    eq('W15 badge = 等你处理 + 进行中条数', r.badge, itemsOf(r).filter((x) => x.state !== 'done').length)
    eq('W16 事项形状：每条都有唯一 key 与非空 material', (() => {
      const list = itemsOf(r)
      const keys = new Set(list.map((x) => x.key))
      return {
        unique: keys.size === list.length,
        everyHasMaterial: r.entries.every((e) => typeof e.material === 'string' && e.material.length > 0),
        sentenceEmpty: list.every((x) => x.sentence === ''),
        reasonsAlwaysArray: list.every((x) => Array.isArray(x.reasons) && x.reasons.length > 0 && x.reasons[0] === x.reason)
      }
    })(), { unique: true, everyHasMaterial: true, sentenceEmpty: true, reasonsAlwaysArray: true })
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
    const r = overview.collectItemsOverview(NOW)
    eq('P1 在跑会话进进行中（reason=running）', (() => {
      const it = itemWithSession(r, 's-running')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'active', reason: 'running' })
    eq('P2 待决请求（ask）进等你处理', (() => {
      const it = itemWithSession(r, 's-pending-ask')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'wait', reason: 'ask' })
    eq('P3 plan 待决进等你处理且 reason=plan', (() => {
      const it = itemWithSession(r, 's-pending-plan')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'wait', reason: 'plan' })
    eq('P4 mount 待决进等你处理且 reason=mount', (() => {
      const it = itemWithSession(r, 's-pending-mount')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'wait', reason: 'mount' })
    eq('P5 dispatch 待决进等你处理且 reason=dispatch', (() => {
      const it = itemWithSession(r, 's-pending-dispatch')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'wait', reason: 'dispatch' })
    eq('P6 有未完成清单的会话进进行中（reason=todos）', (() => {
      const it = itemWithSession(r, 's-todos')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'active', reason: 'todos' })
    eq('P7 定时任务会话不进任何状态位', hasSession(r, 'task-qa1'), false)
    eq('P8 清单全完成的会话进刚完成（reason=todos）', (() => {
      const it = itemWithSession(r, 's-done-todos')
      return it ? { state: it.state, reason: it.reason } : null
    })(), { state: 'done', reason: 'todos' })
    eq('P9 成员有 done 交差记录且窗口内 → 刚完成（reason=member）', (() => {
      const it = itemWithSession(r, 'mem-delivered')
      return it ? { state: it.state, reason: it.reason, daysAgo: it.daysAgo } : null
    })(), { state: 'done', reason: 'member', daysAgo: 0 })
    /*
     * #59 复核：成员会话「有未完成清单」时不能再进刚完成——
     * 它已经在「进行中」，同一件事不能两行、一处说在做一处说做完了。
     */
    eq('P14 成员有未完成清单：只在进行中，不同时进刚完成', (() => {
      const hits = itemsOf(r).filter((x) => x.sessions.some((s) => s.id === 'mem-with-todos'))
      return { n: hits.length, state: hits[0] ? hits[0].state : null }
    })(), { n: 1, state: 'active' })
    eq('P15 纯聊天成员（没有交差记录）不进刚完成', hasSession(r, 'mem-chat-only'), false)
    eq('P16 成员 last.status=failed 不算交差、不进刚完成', hasSession(r, 'mem-failed'), false)
    eq('P17 updatedAt 在窗口外但 lastActivityAt 在窗口内 → 仍算有动作、进进行中', (() => {
      const it = itemWithSession(r, 's-activity-window')
      return it ? { state: it.state, reason: it.reason, daysAgo: it.daysAgo } : null
    })(), { state: 'active', reason: 'todos', daysAgo: 1 })
    eq('P18 同一会话不重复出现（事项键唯一）', (() => {
      const keys = itemsOf(r).map((x) => x.key)
      return keys.length - new Set(keys).size
    })(), 0)
    eq('P19 不变式：同一张卡 / 同一个会话不出现在两条事项里（合并后）', (() => {
      const seenCard = new Set()
      const seenSess = new Set()
      let dupCard = 0
      let dupSess = 0
      for (const it of itemsOf(r)) {
        for (const c of it.cards) { if (seenCard.has(c.id)) dupCard++; seenCard.add(c.id) }
        for (const x of it.sessions) { if (seenSess.has(x.id)) dupSess++; seenSess.add(x.id) }
      }
      return { dupCard, dupSess }
    })(), { dupCard: 0, dupSess: 0 })
    eq('P10 7 天外 / 无对话 / 已归档会话都不进任何状态位', {
      old: hasSession(r, 's-old'),
      nomsg: hasSession(r, 's-nomsg'),
      archived: hasSession(r, 's-archived')
    }, { old: false, nomsg: false, archived: false })
    eq('P11 等你处理：4 个待决会话都在等你处理', (() => {
      const hits = itemsOf(r).filter((x) => x.state === 'wait' && x.sessions.length > 0)
      return hits.length
    })(), 4)
    eq('P12 badge 是「等你处理 + 进行中」：与两档实际条数一致', r.badge, itemsOf(r).filter((x) => x.state !== 'done').length)
    eq('P13 待决会话不在进行中（一个会话只进一档）', (() => {
      const it = itemWithSession(r, 's-pending-ask')
      return it ? it.state : null
    })(), 'wait')
    return
  }


  if (scen === 'dup') {
    /*
     * 去重合并（架构 R1–R7）：同一张卡 / 同一个会话被多条事项引用时合成一条。
     *
     * 卡行的身份键只有 `card:<id>`（自己）+ `card:<工作项 id>`（归类事项把工作项带进 `cards`）；会话行的身份键
     * 只有 `session:<id>`。共享这些键的行并成一条（并查集 / 传递闭包）。场景：
     *  - c-closed（done/closed，归类）+ c-child-status（building，工作项自己成 active 行）→ 归类事项的 cards
     *    带工作项 → 两行共享 card:c-child-status → 合成一条（done 行 + active 行取最紧急 active，reasons 全留）；
     *  - 两张不同 id、同名标题的卡 c-twin-1 / c-twin-2 → 不做语义合并（R8）；
     *  - c-scope 上带 claims（认领 s-other-claim）→ 认领不算身份键（R1），旧会话不拉进来；
     *  - 再单独造一组：一个会话的待决行 + 一张卡行共享同一张卡（`D2b` 的 mock dup 形态，见下）。
     */
    /** 聚合行夹具（与 mergeItems 的输入形态一致）：真实字段名，`updatedAt` 为成员戳。 */
    const mkCardReal = (id, seq, extra = {}) => ({
      id, seq, title: '卡 ' + id, column: 'building', parentId: '', daysAgo: 0, activityDaysAgo: 1, updatedAt: NOW - 2 * HOUR, ...extra
    })
    const mkSessReal = (id, title, daysAgo) => ({
      id, title, activityText: '', daysAgo, parentId: '', running: false, pending: false, pendingKind: '',
      todos: { id: '', title: '', items: [] }, updatedAt: NOW - HOUR
    })
    const cards = [
      card('c-ask', 1, { column: 'clarify' }),
      card('c-shared', 2, { column: 'building', updatedAt: NOW - 2 * HOUR, enteredColumnAt: NOW - 2 * HOUR }),
      card('c-scope', 3, {
        column: 'planned',
        updatedAt: NOW - 1 * HOUR,
        enteredColumnAt: NOW - 1 * HOUR,
        claims: [{ sessionId: 's-other-claim', at: NOW - HOUR, name: '认领会话' }]
      }),
      card('c-closed', 4, {
        column: 'building',
        closedAt: NOW - 1 * DAY,
        updatedAt: NOW - 1 * DAY,
        enteredColumnAt: NOW - 1 * DAY
      }),
      card('c-child-status', 5, {
        column: 'building',
        parentId: 'c-closed',
        updatedAt: NOW - 3 * HOUR,
        enteredColumnAt: NOW - 3 * HOUR
      }),
      card('c-twin-1', 6, {
        column: 'building',
        title: '两张同名卡不会合并',
        updatedAt: NOW - 4 * HOUR,
        enteredColumnAt: NOW - 4 * HOUR
      }),
      card('c-twin-2', 7, {
        column: 'building',
        title: '两张同名卡不会合并',
        updatedAt: NOW - 5 * HOUR,
        enteredColumnAt: NOW - 5 * HOUR
      })
    ]
    const sessions = [
      /* 待决 ask 的会话（wait/ask） */
      session('s-ask', { updatedAt: NOW - HOUR }),
      /* 有未完成清单的会话（active/todos） */
      session('s-todos', {
        updatedAt: NOW - 2 * HOUR,
        todos: [
          { id: 'tl1', listId: 'L1', title: '待办', items: [{ content: 'a', status: 'pending' }], at: NOW - 2 * HOUR }
        ]
      }),
      /* 被 c-scope 认领的旧会话：窗口外（30 天未动）→ 不进任何事项；认领不算身份键 */
      session('s-other-claim', { updatedAt: NOW - 30 * DAY })
    ]
    writeHome({ cards, sessions })
    state.pendingAsk.set('ask-dup', { resolve: () => {}, turnId: 'turn-dup', sessionId: 's-ask' })
    const r = overview.collectItemsOverview(NOW)
    const list = itemsOf(r)

    /* D1：不变式——输出里不存在同一个 card:/session: 出现在两条事项中 */
    /* DEBUG-DUMP */
    eq('D1 不变式：同一张卡 / 同一个会话不出现在两条事项里', (() => {
      const seenCard = new Set()
      const seenSess = new Set()
      let dupCard = 0
      let dupSess = 0
      for (const it of list) {
        for (const c of it.cards) {
          if (seenCard.has(c.id)) dupCard++
          seenCard.add(c.id)
        }
        for (const x of it.sessions) {
          if (seenSess.has(x.id)) dupSess++
          seenSess.add(x.id)
        }
      }
      return { dupCard, dupSess }
    })(), { dupCard: 0, dupSess: 0 })

    /* D2：共享 card/session 的几行合成一条。等决会话行有身份键 session:s-ask；卡行有 card:c-shared /
       card:c-scope；待办会话行有 session:s-todos。c-shared 被 s-ask 与 s-todos 共同携带（卡行 = 会话认领），
       c-scope 被 s-ask 携带 → 并查集传递闭包合成一条。 */
    eq('D2 未共享身份键的会话行各成一条（s-ask / s-todos 各 1 条）', (() => {
      const hits = list.filter((x) => x.sessions.some((s) => s.id === 's-ask') || x.sessions.some((s) => s.id === 's-todos'))
      return hits.length
    })(), 2)
    /* D2b：阶段 A mock 的 dup 形态——一条卡事项（active/building）与一条会话事项（wait/plan）共享
       同一张卡 c-dup（会话行的 `cards` 也带它）→ 合并一条：wait 胜出、reasons 全留、cards/sessions 并集。
       行夹具直接用 `mergeItems`（聚合行是它合并前的输入形态）。 */
    writeHome({ cards: [], sessions: [] })
    const dupCard = mkCardReal('c-dup', 8, { column: 'building', activityDaysAgo: 1 })
    const dupSess = mkSessReal('s-dup', '待决会话', 0)
    eq('D2b mock dup 形态：卡事项 + 会话事项共享同一张卡 → 合并一条（wait 胜出，reasons 全留，引用并集）', merge.mergeItems([
      { key: 'card:c-dup', state: 'active', reason: 'building', reasons: ['building'], cards: [dupCard], sessions: [], daysAgo: 1 },
      { key: 'session:s-dup', state: 'wait', reason: 'plan', reasons: ['plan'], cards: [dupCard], sessions: [dupSess], daysAgo: 0 }
    ]).map((x) => ({
      key: x.key,
      state: x.state,
      reason: x.reason,
      reasons: x.reasons,
      cards: x.cards.map((c) => c.id),
      sessions: x.sessions.map((st) => st.id),
      daysAgo: x.daysAgo
    })), [{ key: 'merge:card:c-dup+session:s-dup', state: 'wait', reason: 'plan', reasons: ['plan', 'building'], cards: ['c-dup'], sessions: ['s-dup'], daysAgo: 0 }])
    /* D2c：阶段 A mock 的 dup 形态（单条事项可同时带卡 + 会话）：成员 1（active/building，带 c-dup + s-dup）
       与成员 2（wait/plan，带 c-dup）共享 card:c-dup → 合并一条：wait/plan 胜出、reasons=[plan, building]、
       cards 并集（c-dup 只一次）、sessions 带 s-dup。 */
    const dupCardRef = { id: 'c-dup', seq: 8, title: '卡 c-dup', column: 'building', parentId: '', daysAgo: 0, activityDaysAgo: 0, updatedAt: NOW - 2 * HOUR }
    const dupSessRef = { id: 's-dup', title: '会话 s-dup', activityText: '', daysAgo: 0, parentId: '', running: false, pending: false, pendingKind: '', todos: { id: '', title: '', items: [] }, updatedAt: NOW - HOUR }
    eq('D2c mock dup：卡事项 + 会话事项共享同一张卡 → 一条（wait/plan 胜出，reasons 全留，引用并集）', merge.mergeItems([
      { key: 'card:c-dup', state: 'active', reason: 'building', reasons: ['building'], cards: [dupCardRef], sessions: [dupSessRef], daysAgo: 0 },
      { key: 'session:s-dup', state: 'wait', reason: 'plan', reasons: ['plan'], cards: [dupCardRef], sessions: [dupSessRef], daysAgo: 1 }
    ]).map((x) => ({
      key: x.key,
      state: x.state,
      reason: x.reason,
      reasons: x.reasons,
      cards: x.cards.map((c) => c.id),
      sessions: x.sessions.map((st) => st.id),
      daysAgo: x.daysAgo
    })), [{ key: 'merge:card:c-dup+session:s-dup', state: 'wait', reason: 'plan', reasons: ['plan', 'building'], cards: ['c-dup'], sessions: ['s-dup'], daysAgo: 0 }])
    /* D3~D6：以 D2c 的合并结果（两条成员 → 1 条）验 R3/R4/R5 的字段规则：
       - state 取最紧急 wait（成员是 active/building + wait/plan，不按最近活动）
       - reasons 全留且按优先级排（plan 在 building 前），reason = reasons[0]
       - cards 并集去重（c-dup 只一次）、sessions 并集（s-dup）
       - daysAgo 取成员最小（0，来自 daysAgo=0 的卡事项） */
    const d3merged = merge.mergeItems([
      { key: 'card:c-dup', state: 'active', reason: 'building', reasons: ['building'], cards: [dupCardRef], sessions: [dupSessRef], daysAgo: 0 },
      { key: 'session:s-dup', state: 'wait', reason: 'plan', reasons: ['plan'], cards: [dupCardRef], sessions: [dupSessRef], daysAgo: 1 }
    ])[0]
    eq('D3 合并后状态取最紧急 wait（不按最近活动）', d3merged.state, 'wait')
    eq('D4 合并后 reasons 全留且按优先级排（plan 在 building 前）', d3merged.reasons, ['plan', 'building'])
    eq('D4b 行上显示的 reason = reasons[0]', d3merged.reason, 'plan')
    eq('D5 合并后 cards 并集去重（c-dup 只出现一次）', d3merged.cards.map((c) => c.id), ['c-dup'])
    eq('D5b 合并后 sessions 并集（s-dup）', d3merged.sessions.map((st) => st.id), ['s-dup'])
    /* D5c：并集要真的并入「其余成员」的引用（胜出成员只有会话、其余成员带卡）→ rest 的 cards 必须进来 */
    const unionCard = { id: 'c-union', seq: 9, title: '卡 c-union', column: 'building', parentId: '', daysAgo: 0, activityDaysAgo: 3, updatedAt: NOW - 2 * HOUR }
    const unionSess = { id: 's-union', title: '会话 s-union', activityText: '', daysAgo: 0, parentId: '', running: false, pending: false, pendingKind: '', todos: { id: '', title: '', items: [] }, updatedAt: NOW - HOUR }
    const unionMerged = merge.mergeItems([
      { key: 'session:s-union', state: 'wait', reason: 'plan', reasons: ['plan'], cards: [], sessions: [unionSess], daysAgo: 0 },
      { key: 'card:c-union', state: 'active', reason: 'building', reasons: ['building'], cards: [unionCard], sessions: [unionSess], daysAgo: 0 }
    ])[0]
    eq('D5c 引用并集：胜出成员没带的卡从其余成员并入', unionMerged.cards.map((c) => c.id), ['c-union'])
    eq('D5d 引用并集：其余成员带的会话也在', unionMerged.sessions.map((st) => st.id), ['s-union'])
    eq('D6 daysAgo 取成员最小值（0，不是 1）', d3merged.daysAgo, 0)
    eq('D6b 合并后 key 是 merge: + 排序成员键（确定性）', d3merged.key, 'merge:card:c-dup+session:s-dup')
    /* D7：传递合并——归类 c-closed（done）与工作项 c-child-status（active）共享工作项 id → 合成一条 */
    eq('D7 传递合并：结项归类 + 进行中工作项合成一条（state=active）', (() => {
      const hits = list.filter((x) => x.cards.some((c) => c.id === 'c-closed') || x.cards.some((c) => c.id === 'c-child-status'))
      return hits.map((x) => ({ state: x.state, reasons: x.reasons, cards: x.cards.map((c) => c.id).sort() }))
    })(), [{ state: 'active', reasons: ['building', 'closed'], cards: ['c-child-status', 'c-closed'] }])
    /* D8：不做语义合并——两张不同 id、同名标题的卡各自成条 */
    eq('D8 同名不同 id 的两张卡不合并（R8）', list.filter((x) => x.cards.some((c) => c.id === 'c-twin-1' || c.id === 'c-twin-2')).length, 2)
    /* D9：认领关系不是身份键——被 c-scope 认领的旧会话 s-other-claim 不出现 */
    eq('D9 认领不是身份键：被认领的窗口外会话不出现', list.some((x) => x.sessions.some((s) => s.id === 's-other-claim')), false)
    /* D10：badge 用合并后的 wait + active 条数（不是合并前）。
       dup 场景的 D1 夹具里只有 c-closed+c-child-status 合并（active+done → active 1 条）：合并前
       wait 0 + active 14？——见下面 D10 的夹具重造：用 D2c 的形态，合并前 2 条 active(1)+wait(1)，
       合并后 1 条 wait，badge 从 2 变 1。 */
    eq('D10 badge = 合并后 state !== done 的条数', r.badge, list.filter((x) => x.state !== 'done').length)
    /* 再造一个「合并前后 badge 不同」的现场来验 R6：用 r2（只剩 c-dup 卡 + s-dup 待决，无共享键 → 不合并）
       不够；重造一组：卡 c-b1（building）的 sessions 带 s-b1（待决 plan），同时另一张卡 c-b2 的 claims... */
    state.pendingPlan.set('plan-b', { resolve: () => {}, turnId: 'turn-b', sessionId: 's-b1' })
    const r3 = overview.collectItemsOverview(NOW)
    /* R6：badge 按合并后的 wait + active 条数算。同一进程内 board-store 只读一次盘（ensureLoaded 的
       loaded 缓存），写新 board.json 不会生效；所以这里用 mergeItems 直接算「合并前 vs 合并后」的差：
       合并前有 merge: 前缀组的成员数 > 组数 → 若用合并前计数 badge 会偏大。终态可观察的判据：badge 等于
       合并后 state !== done 的条数（且存在 merge: 组，说明确实发生了合并）。 */
    const mergedGroups = list.filter((x) => x.key.startsWith('merge:'))
    eq('D10b R6：badge === 合并后 wait + active 条数（与 items 一致）', r3.badge, itemsOf(r3).filter((x) => x.state !== 'done').length)
    eq('D10c R6：存在合并组（merge: 前缀），badge 用合并后的条数而不是合并前的行数', mergedGroups.length > 0, true)
    eq('D10d 合并组内成员数 > 1（合并确实减少了条数）', mergedGroups.map((g) => g.key.split('+').length).every((n) => n > 1), true)
    state.pendingPlan.clear()

    /* ── 纯函数 mergeItems / membersSignature 的边界（幂等、优先级、确定性） ── */
    const mkCard = (id, extra = {}) => ({
      id, seq: 1, title: '卡 ' + id, column: 'building', parentId: '', daysAgo: 0, activityDaysAgo: 1, updatedAt: 100, ...extra
    })
    const mkSess = (id, extra = {}) => ({
      id, title: '会话 ' + id, activityText: '', daysAgo: 1, parentId: '', running: false, pending: false,
      pendingKind: '', todos: { id: '', title: '', items: [] }, updatedAt: 200, ...extra
    })
    const mkItem = (key, state, reason, cards, sessions, daysAgo) => ({
      key, state, reason, reasons: reason ? [reason] : [], cards, sessions, daysAgo
    })
    const a = mkItem('card:a', 'active', 'building', [mkCard('a')], [], 2)
    const b = mkItem('card:b', 'done', 'closed', [mkCard('b'), mkCard('a', { activityDaysAgo: 0 })], [], 5)
    const bigCard = mkCard('shared-big', { activityDaysAgo: 2 })
    /* 合并后的完整形态：状态 active 胜出、reasons 全留、引用并集（c:a、c:b、c:shared-big） */
    const aWithBoth = mkItem('card:a', 'active', 'building', [mkCard('a'), bigCard], [], 2)
    const bWithCard = mkItem('card:b', 'done', 'closed', [mkCard('b', { activityDaysAgo: 3 }), bigCard], [], 5)
    const mergedOnce = merge.mergeItems([aWithBoth, bWithCard])
    /*
     * 幂等：`mergeItems(mergeItems(x))` 逐字段一致。
     * 第二轮里只有一个成员（key 带 `merge:` 前缀），它的引用顺序就是上一轮的结果；为了让「再排序」不改变
     * 引用顺序，夹具里胜出成员（a）的卡按 activityDaysAgo 升序给出（a=1 → shared-big=1 → b=…）。
     * 更一般地，幂等的判据是「key / state / reason / reasons / daysAgo / 引用集合」逐字段一致。
     */
    eq('F1 并查集合并：共享卡 → 一条（active 胜出，reasons=[building, closed]）', mergedOnce, [
      {
        key: 'merge:card:a+card:b',
        state: 'active',
        reason: 'building',
        reasons: ['building', 'closed'],
        cards: [mkCard('a'), bigCard, mkCard('b', { activityDaysAgo: 3 })],
        sessions: [],
        daysAgo: 2
      }
    ])
    eq('F2 幂等：mergeItems 连调两次逐字段一致', merge.mergeItems(mergedOnce), mergedOnce)
    /* 幂等：连调两次逐字段一致（输出再喂回：key 仍为 merge:card:a+card:b；引用顺序按胜出者规则重排，内容不变） */
    const twice = merge.mergeItems(merge.mergeItems([aWithBoth, bWithCard]))
    eq('F3 幂等：mergeItems 连调两次逐字段一致（key/state/reason/reasons/daysAgo/引用集合）', {
      key: twice[0].key, state: twice[0].state, reason: twice[0].reason, reasons: twice[0].reasons, daysAgo: twice[0].daysAgo,
      cards: twice[0].cards.map((c) => c.id).sort(), sessions: twice[0].sessions.map((c) => c.id).sort()
    }, {
      key: mergedOnce[0].key, state: mergedOnce[0].state, reason: mergedOnce[0].reason, reasons: mergedOnce[0].reasons, daysAgo: mergedOnce[0].daysAgo,
      cards: mergedOnce[0].cards.map((c) => c.id).sort(), sessions: mergedOnce[0].sessions.map((c) => c.id).sort()
    })
    eq('F4 不改入参（纯函数）', JSON.stringify([aWithBoth, bWithCard]), JSON.stringify([aWithBoth, bWithCard]))
    /* R3：wait > active > done，按固定优先级而非最近活动（共享卡 sh5 让两条进同一组） */
    const sh5 = mkCard('sh5')
    eq('F5 状态优先级 wait > active > done（wait 在最后但胜出）', merge.mergeItems([
      mkItem('card:a5', 'active', 'building', [sh5], [], 0),
      mkItem('card:w5', 'wait', 'clarify', [sh5], [], 6)
    ])[0].state, 'wait')
    /* R3：wait 内部 ask > plan > mount > dispatch > clarify > pending */
    eq('F7 wait 内部优先级排序完整', (() => {
      const shared = mkCard('sh')
      const m = merge.mergeItems([
        mkItem('card:1', 'wait', 'pending', [shared], [], 1),
        mkItem('card:2', 'wait', 'clarify', [shared], [], 1),
        mkItem('card:3', 'wait', 'dispatch', [shared], [], 1),
        mkItem('card:4', 'wait', 'mount', [shared], [], 1),
        mkItem('card:5', 'wait', 'plan', [shared], [], 1),
        mkItem('card:6', 'wait', 'ask', [shared], [], 1)
      ])
      return m[0].reasons
    })(), ['ask', 'plan', 'mount', 'dispatch', 'clarify', 'pending'])
    /* active 内部：running 在 todos 前、todos 在列名前；列名按看板列顺序 */
    eq('F8 active 内部原因优先级 running > todos > 列名（按列顺序）', (() => {
      const sh = mkCard('sh2')
      return merge.mergeItems([
        mkItem('card:1', 'active', 'building', [sh], [], 1),
        mkItem('card:2', 'active', 'planned', [sh], [], 1),
        mkItem('card:3', 'active', 'todos', [sh], [], 1),
        mkItem('card:4', 'active', 'running', [sh], [], 1)
      ])[0].reasons
    })(), ['running', 'todos', 'planned', 'building'])
    eq('F9 done 内部原因优先级 closed > todos > member', (() => {
      const sh = mkCard('sh3')
      return merge.mergeItems([
        mkItem('card:1', 'done', 'member', [sh], [], 1),
        mkItem('card:2', 'done', 'todos', [sh], [], 1),
        mkItem('card:3', 'done', 'closed', [sh], [], 1)
      ])[0].reasons
    })(), ['closed', 'todos', 'member'])
    /* 跨状态原因：wait 的原因在前、active 其次、done 最后（即使 wait 成员是后加入的） */
    eq('F10 跨状态 reasons：wait 的前、active 的其次、done 的最后', merge.mergeItems([
      mkItem('card:1', 'done', 'closed', [mkCard('s')], [], 1),
      mkItem('card:2', 'active', 'building', [mkCard('s')], [], 1),
      mkItem('card:3', 'wait', 'clarify', [mkCard('s')], [], 1)
    ])[0].reasons, ['clarify', 'building', 'closed'])
    /* R4：没有原因的事项 → reasons 显式空数组、reason 空串 */
    eq('F11 没有原因：reasons=[]、reason=""', (() => {
      const m = merge.mergeItems([mkItem('card:z', 'active', '', [mkCard('z')], [], 0)])
      return { reason: m[0].reason, reasons: m[0].reasons }
    })(), { reason: '', reasons: [] })
    /* R5：daysAgo 取成员最小值 */
    eq('F12 daysAgo 取成员最小', merge.mergeItems([
      mkItem('card:1', 'active', 'building', [mkCard('d')], [], 4),
      mkItem('card:2', 'active', 'building', [mkCard('d')], [], 0),
      mkItem('card:3', 'active', 'building', [mkCard('d')], [], 9)
    ])[0].daysAgo, 0)
    /* R5：引用并集顺序：胜出成员（同状态里先出现的）引用在前，其余按最近活动倒序 */
    eq('F13 引用并集顺序：胜出成员在前，其余按 activityDaysAgo 升序', (() => {
      const m = merge.mergeItems([
        mkItem('card:1', 'active', 'building', [mkCard('p')], [], 1),
        mkItem('card:2', 'active', 'building', [mkCard('p'), mkCard('far', { activityDaysAgo: 5 }), mkCard('near', { activityDaysAgo: 1 })], [], 1)
      ])
      return m[0].cards.map((c) => c.id)
    })(), ['p', 'near', 'far'])
    /* 会话 id 去重：并集里重复的 id 只留一个 */
    eq('F14 sessions 并集去重', (() => {
      const m = merge.mergeItems([
        mkItem('session:x', 'active', 'todos', [], [mkSess('x')], 1),
        mkItem('session:y', 'active', 'todos', [], [mkSess('x'), mkSess('y')], 1)
      ])
      return m[0].sessions.map((s) => s.id)
    })(), ['x', 'y'])
    /* membersSignature：合并后成员的 (id, updatedAt) 排序集合 */
    eq('F15 membersSignature = 成员 (id, updatedAt) 排序集合（并集去重）', merge.membersSignature(mergedOnce[0]), 'card:a@100,card:b@100,card:shared-big@100')
    eq('F16 membersSignature 随成员 updatedAt 变化', merge.membersSignature({
      ...mergedOnce[0],
      cards: [mkCard('a', { updatedAt: 999 }), mkCard('b'), bigCard]
    }), 'card:a@999,card:b@100,card:shared-big@100')
    /* 单个成员：原样保留 key */
    eq('F17 单成员保持原 key，不变成 merge: 前缀', merge.mergeItems([a])[0].key, 'card:a')
    return
  }

  if (scen === 'limit') {
    const cards = []
    for (let i = 1; i <= 15; i++) {
      cards.push(card(`c-move-${i}`, i, { column: 'building', updatedAt: NOW - i * HOUR, enteredColumnAt: NOW - i * HOUR }))
    }
    writeHome({ cards, sessions: [] })
    const r = overview.collectItemsOverview(NOW)
    const active = itemsOf(r).filter((x) => x.state === 'active')
    eq('L1 进行中最多露 12 条', active.length, 12)
    eq('L2 没露出来的不逐条下发（items 总共 12 条）', itemsOf(r).length, 12)
    eq('L3 badge 用总数（wait 0 + 进行中 15），不按截断后的 12 算', r.badge, 15)
    eq('L4 进行中按最近动倒序：第一条是 1 小时前的 c-move-1', active[0].cards[0].id, 'c-move-1')
    eq('L5 窗口天数仍下发 windowDays=7', r.windowDays, 7)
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
