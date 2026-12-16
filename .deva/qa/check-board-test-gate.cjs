#!/usr/bin/env node
/*
 * #58 测试命令质量门 —— 行为级判据。
 *
 * 覆盖（已澄清边界）：
 *  - 未配命令 → 挂提交与结项都放行，不写 testCommand / testCheck；
 *  - 配了命令但没跑过 → 同步门（closeoutCard / 纯判定）拒绝且零写入；项目根不可用时
 *    挂提交与结项都拒且零写入（不瞎跑）；
 *  - 服务层自动跑：退出码 0 放行、复用未过期通过结果不重复跑；非 0 拒绝并把
 *    stdout/stderr 尾部回灌（长输出只留尾部）；超时拒绝且进程树被杀；
 *  - HEAD 变化 / 命令变化后旧结果过期 → 同步门拒绝、自动重跑后放行；
 *  - 人类 / 强推路径不能绕过（taskboard:closeout、taskboard:add-commit、force 选项都不行）；
 *  - board_get 的缺口提示与完成门同口径（同一份 detail）；
 *  - board_set_test_command 工具设置 / 清空 / 非法命令拒绝 / 只读 IPC 视图；
 *  - 自动跑测试不顶高 revision、不刷 updatedAt：跑前拿的 target 快照仍有效，能直接挂着提交；
 *  - --break=<name> 反向注入确认会红（gate-bypass / auto-run-skip / auto-run-touch-updated / stale-head /
 *    stale-command / tail-strip / timeout-not-ok）。
 *
 * 跑法：
 *   node .deva/qa/check-board-test-gate.cjs
 *   node .deva/qa/check-board-test-gate.cjs --break=gate-bypass
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME（board-store 模块级只读一次盘）；bundle 在父进程
 * 构建一次，子进程通过 QA_BUNDLE 复用。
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
/*
 * 断言助手：
 *  - eq(id, 说明, 实际, 期望)：相等时把实际值当详情打印，不等时打印期望与实际；
 *  - truthy(id, 说明, 条件, 详情)：条件为假时打印详情（用于「含某段文字」这类断言）；
 *  - 布尔条件式调用：`eq(id, 说明, 条件, true|false)` 也合法——第二项是布尔时按条件式处理，
 *    不把 `true`/`false` 当期望值去比。
 */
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
  if (a === e) ok(id, actual)
  else bad(id, `实际=${actualOf(actual)} 期望=${actualOf(expected)}`)
}
const truthy = (id, cond, detail) => {
  if (cond) ok(id)
  else bad(id, detail)
}

/* ── 父进程：构建 bundle / 跑场景 / 反向注入 ───────────────────────────────── */

const ENTRY_EXPORTS = `
import * as tools from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}
import * as board from ${JSON.stringify(path.join(SRC_MAIN, 'board'))}
import * as checks from ${JSON.stringify(path.join(SRC_MAIN, 'board-checks'))}
import * as gates from ${JSON.stringify(path.join(SRC_MAIN, 'board-gates'))}
import * as ipc from ${JSON.stringify(path.join(SRC_MAIN, 'board-ipc'))}
import * as target from ${JSON.stringify(path.join(SRC_MAIN, 'board-target'))}
import { toolUsage } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-search'))}
export * as stub from ${JSON.stringify(STUB)}
export { tools, board, checks, gates, ipc, target, toolUsage }
`

const BREAKS = {
  'gate-bypass': {
    file: 'board-gates.ts',
    from: "  if (!command) return { ok: true, reason: 'not-configured' }",
    to: "  if (true) return { ok: true, reason: 'not-configured' }",
    scenario: 'fail-tail',
    expectFail: 'FT1'
  },
  'auto-run-skip': {
    file: 'board-checks.ts',
    from: 'export async function ensureTestCheck(cardId: string): Promise<EnsureTestCheckResult> {',
    to:
      'export async function ensureTestCheck(cardId: string): Promise<EnsureTestCheckResult> {\n' +
      '  void cardId\n  return { skipped: false, ran: false, ok: true }',
    scenario: 'fail-tail',
    expectFail: 'FT1'
  },
  /*
   * #58 复核阻塞项：自动跑测试若再写 `updatedAt`（旧实现就是这样），`contentHashOf` 会判成内容变化 →
   * `revision + 1` → AI 手里的 target 快照变 stale。注入回那一行，AR3/AR2/AR4 必须红。
   */
  'auto-run-touch-updated': {
    file: 'board-checks.ts',
    from: '  c.testCheck = check\n',
    to: '  c.testCheck = check\n  c.updatedAt = Date.now()\n',
    scenario: 'auto-run-revision',
    expectFail: 'AR3'
  },
  'stale-head-bypass': {
    file: 'board-gates.ts',
    from: '  if (prevHead !== curHead) {',
    to: '  if (false) {',
    scenario: 'stale-head',
    expectFail: 'SH4'
  },
  'stale-command-bypass': {
    file: 'board-gates.ts',
    from: '  if (check.command.trim() !== command) {',
    to: '  if (false) {',
    scenario: 'stale-command',
    expectFail: 'SC4'
  },
  'tail-strip': {
    file: 'board-gates.ts',
    from: '  if (out) blocks.push(`stdout 尾部：\\n${out}`)',
    to: '  if (false) blocks.push(`stdout 尾部：\\n${out}`)',
    scenario: 'fail-tail',
    expectFail: 'FT2'
  },
  'timeout-not-ok': {
    file: 'board-gates.ts',
    from: '  if (!check.ok || check.exitCode !== 0 || check.timedOut || check.error) {',
    to: '  if (!check.ok && false) {',
    scenario: 'timeout-kill',
    expectFail: 'TK1'
  },
  /*
   * #58 复核阻塞项：界面能经 `taskboard:update` 改测试命令（旧实现就是这么漏出去的）。
   * 把 IPC 入口的守卫短路掉，ST18 必须红。
   */
  'ipc-test-gate-open': {
    file: 'board-ipc.ts',
    from: '  const hit = TEST_GATE_FIELDS.filter((k) => p[k] !== undefined)',
    to: '  const hit: string[] = []',
    scenario: 'set-tool',
    expectFail: 'ST19'
  }
}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-test-gate')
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
  const root = path.join(os.tmpdir(), `deva-testgate-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
  const scenarios = [
    'unconfigured',
    'missing-sync',
    'no-root',
    'pass-auto',
    'fail-tail',
    'timeout-kill',
    'stale-head',
    'stale-command',
    'human-force',
    'set-tool',
    'auto-run-revision'
  ]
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

/* ── 子进程：场景夹具与断言 ─────────────────────────────────────────────────── */

const CTX = { sessionId: 'sess-testgate', personaId: 'qa', signal: undefined }
const CLOSEOUT_VALUES = { stable1: '稳定项', stable2: '', improve1: '', improve2: '' }

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const readBoard = () => JSON.parse(fs.readFileSync(boardPath(), 'utf8'))
const rawBoard = () => fs.readFileSync(boardPath(), 'utf8')
const cardOf = (id) => readBoard().cards.find((c) => c.id === id)
const repoDir = () => path.join(process.env.QA_ROOT, 'repo')

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr || r.stdout}`)
  return r.stdout
}

function setupRepo() {
  const repo = repoDir()
  fs.mkdirSync(repo, { recursive: true })
  fs.writeFileSync(path.join(repo, 'README.md'), 'qa init\n')
  git(repo, ['init', '-q'])
  git(repo, ['add', 'README.md'])
  git(repo, ['-c', 'user.email=qa@test', '-c', 'user.name=QA', 'commit', '-q', '-m', 'init'])
  return { repo, head: git(repo, ['rev-parse', 'HEAD']).trim() }
}

function commitChange(repo, file, text, msg) {
  fs.writeFileSync(path.join(repo, file), text)
  git(repo, ['add', file])
  git(repo, ['-c', 'user.email=qa@test', '-c', 'user.name=QA', 'commit', '-q', '-m', msg])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

function writeScript(repo, name, body) {
  fs.writeFileSync(path.join(repo, name), body)
}

const PASS_SCRIPT =
  "const fs=require('fs');fs.appendFileSync('qa-runs.txt','run\\n');console.log('PASS_MARK');process.exit(0)\n"
const PASS2_SCRIPT =
  "const fs=require('fs');fs.appendFileSync('qa-runs.txt','run2\\n');console.log('PASS2_MARK');process.exit(0)\n"
const FAIL_SCRIPT =
  "const old='OLD_START_'+'x'.repeat(20000)+'_STDOUT_END_MARK';process.stdout.write(old);" +
  "process.stderr.write('STDERR_TAIL_MARK');process.exit(3)\n"
const HANG_SCRIPT =
  "const fs=require('fs');const {spawn}=require('child_process');" +
  "fs.writeFileSync('qa-pids.txt', String(process.pid));" +
  "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});" +
  "fs.appendFileSync('qa-pids.txt', ',' + c.pid);" +
  "setTimeout(()=>{},60000)\n"

function baseCard(id, head, overrides = {}) {
  return {
    id,
    seq: overrides.seq ?? 1,
    title: overrides.title ?? `QA 测试门 ${id}`,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    projectId: 'p1',
    draft: false,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    enteredColumnAt: 1700000000000,
    comments: [],
    claims: [],
    creator: { id: 'user', name: '本机用户' },
    decisions: [
      {
        id: 'd-qa',
        conclusion: '方案已确认',
        reason: '判据夹具',
        scope: 'qa',
        stage: 'scope',
        status: 'confirmed',
        decidedBy: 'user',
        createdAt: 1700000000000
      }
    ],
    verifications: [{ id: 'v-qa', title: '冒烟', category: 'positive', result: 'pass', createdAt: 1700000000000 }],
    milestones: [
      { id: 'm-build', at: 1700000000001, stage: 'build', title: '实现' },
      { id: 'm-cr', at: 1700000000002, stage: 'cr', title: 'CR' },
      { id: 'm-verify', at: 1700000000003, stage: 'verify', title: '验收' }
    ],
    commits: [{ sha: head, message: 'init', at: 1700000000000, source: 'manual' }],
    ...overrides
  }
}

function writeHome(cards, projectRoot, opts = {}) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    boardPath(),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq ?? 0)),
        projects: [
          {
            id: 'p1',
            name: 'QA 项目',
            root: projectRoot === undefined ? null : projectRoot,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        cards
      },
      null,
      2
    )
  )
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board-settings.json'),
    JSON.stringify({ qualityGates: { clarified: false, planned: false, building: false } })
  )
  if (opts.raw) {
    /* 某些场景先写别的再覆盖 */
  }
}

function targetOf(cardId) {
  const c = cardOf(cardId)
  return {
    cardId,
    projectId: (c && c.projectId) || 'p1',
    cardType: (c && c.cardType) || 'item',
    parentId: (c && c.parentId) || null,
    revision: c && typeof c.revision === 'number' ? c.revision : 0
  }
}

function runCount(file = 'qa-runs.txt') {
  const p = path.join(repoDir(), file)
  if (!fs.existsSync(p)) return 0
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

function waitDead(pids, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((p) => !isAlive(p))) return true
    const until = Date.now() + 80
    while (Date.now() < until) {
      /* 短暂等待，不引依赖 */
    }
  }
  return pids.every((p) => !isAlive(p))
}

function registerIpc(T) {
  T.ipc.registerBoardIpc(() => null)
  const handlers = T.stub.__test.ipcHandlers
  return (channel, ...args) => {
    const fn = handlers.get(channel)
    if (!fn) throw new Error(`IPC 未注册：${channel}`)
    return Promise.resolve(fn({}, ...args))
  }
}

async function runScenario(scen) {
  const T = require(process.env.QA_BUNDLE)
  const executeTool = T.tools.executeTool

  if (scen === 'unconfigured') {
    const { repo, head } = setupRepo()
    writeHome([baseCard('c1', head, { commits: [] })], repo)
    const r = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: targetOf('c1') }, CTX)
    eq('UC1 未配命令：挂提交放行', Boolean(r.isError), false)
    eq('UC2 未配命令：提交已挂上', (cardOf('c1').commits || []).length, 1)
    const skipped = await T.checks.ensureTestCheck('c1')
    eq('UC3 ensureTestCheck 对未配命令返回 skipped', { skipped: skipped.skipped, ok: skipped.ok, ran: skipped.ran }, {
      skipped: true,
      ok: true,
      ran: false
    })
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('UC4 未配命令：结项放行', close.ok, true)
    truthy('UC5 结项后 closedAt 已写', typeof cardOf('c1').closedAt === 'number')
    eq('UC6 未配命令不写 testCommand / testCheck 键', {
      hasCmd: Object.prototype.hasOwnProperty.call(cardOf('c1'), 'testCommand'),
      hasCheck: Object.prototype.hasOwnProperty.call(cardOf('c1'), 'testCheck')
    }, { hasCmd: false, hasCheck: false })
    return
  }

  if (scen === 'missing-sync') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-pass.cjs' })], repo)
    const rawBefore = rawBoard()
    const card = T.board.getCard('c1')
    const v = T.checks.testGateVerdict(card)
    eq('MS1 纯判定：配了命令没跑过 → reason=missing', { ok: v.ok, reason: v.reason }, { ok: false, reason: 'missing' })
    const pure = T.gates.evaluateTestGate(card, { headSha: head })
    eq('MS2 pure evaluateTestGate 同口径 missing', { ok: pure.ok, reason: pure.reason }, { ok: false, reason: 'missing' })
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('MS3 closeoutCard 被拒', close.ok, false)
    truthy('MS4 拒绝消息含「还没有跑过测试」', String(close.message || '').includes('还没有跑过测试'), close.message)
    eq('MS5 结项被拒零写入（board.json 字节不变）', rawBoard() === rawBefore, true)
    eq('MS6 没有写 closedAt', cardOf('c1').closedAt, undefined)
    return
  }

  if (scen === 'no-root') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-pass.cjs', commits: [] })], null)
    const rawBefore = rawBoard()
    const link = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: targetOf('c1') }, CTX)
    eq('NR1 项目根未绑定：挂提交被拒', Boolean(link.isError), true)
    truthy('NR2 拒绝原因说清没有绑定项目根目录', String(link.content).includes('没有绑定项目根目录'), link.content)
    eq('NR3 挂提交被拒且零写入（board.json 字节不变）', rawBoard() === rawBefore, true)
    eq('NR4 挂提交被拒：commits 未变', (cardOf('c1').commits || []).length, 0)
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('NR5 项目根未绑定：结项被拒', close.ok, false)
    truthy('NR6 结项拒绝消息也说清没有绑定项目根目录', String(close.message).includes('没有绑定项目根目录'), close.message)
    eq('NR7 结项被拒零写入（board.json 字节不变）', rawBoard() === rawBefore, true)
    return
  }

  if (scen === 'pass-auto') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome(
      [
        baseCard('c1', head, { testCommand: 'node qa-pass.cjs', commits: [] }),
        baseCard('c2', head, { seq: 2, testCommand: 'node qa-pass.cjs' })
      ],
      repo
    )
    const link = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: targetOf('c1') }, CTX)
    eq('PA1 exit 0 → 挂提交放行', Boolean(link.isError), false)
    eq('PA2 测试命令真在项目根跑了一次', runCount(), 1)
    const chk = cardOf('c1').testCheck
    eq('PA3 检查结果写卡：ok/exitCode/headSha', chk && { ok: chk.ok, exitCode: chk.exitCode, headSha: chk.headSha }, {
      ok: true,
      exitCode: 0,
      headSha: head
    })
    truthy('PA4 检查结果记录了 stdout 尾部', String(chk && chk.stdoutTail).includes('PASS_MARK'), chk && chk.stdoutTail)
    eq('PA5 挂提交成功：commits 含该提交', (cardOf('c1').commits || []).some((x) => x.sha === head), true)

    const reuse = await T.checks.ensureTestCheck('c1')
    eq('PA6 未过期通过结果复用：不重复跑', { ran: reuse.ran, ok: reuse.ok, runs: runCount() }, { ran: false, ok: true, runs: 1 })

    const close1 = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('PA7 结项复用通过结果：放行', close1.ok, true)
    eq('PA8 结项没有再跑测试', runCount(), 1)

    const callIpc = registerIpc(T)
    const close2 = await callIpc('taskboard:closeout', 'c2', CLOSEOUT_VALUES)
    eq('PA9 人类 IPC 结项：服务层自动跑一次并放行', close2.ok, true)
    eq('PA10 IPC 自动跑一次测试（总次数 2）', runCount(), 2)
    eq('PA11 IPC 结项也记录了 testCheck', cardOf('c2').testCheck && cardOf('c2').testCheck.ok, true)
    return
  }

  if (scen === 'fail-tail') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-fail.cjs', FAIL_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-fail.cjs', commits: [] })], repo)
    const link = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: targetOf('c1') }, CTX)
    eq('FT1 非 0 退出 → 挂提交被拒', Boolean(link.isError), true)
    truthy('FT2 拒绝回执含 stdout 尾部标记', String(link.content).includes('STDOUT_END_MARK'), link.content)
    truthy('FT3 拒绝回执含 stderr 尾部标记', String(link.content).includes('STDERR_TAIL_MARK'), link.content)
    truthy('FT4 拒绝回执含退出码 3', String(link.content).includes('退出码 3'), link.content)
    truthy('FT5 长输出只留尾部：开头旧标记不在回执里', !String(link.content).includes('OLD_START_'), link.content.slice(0, 200))
    truthy('FT6 截断处有说明', String(link.content).includes('前面已截断'))
    eq('FT7 挂提交被拒：commits 未写入', (cardOf('c1').commits || []).length, 0)
    const chk = cardOf('c1').testCheck
    eq('FT8 卡上记录失败结果', chk && { ok: chk.ok, exitCode: chk.exitCode }, { ok: false, exitCode: 3 })
    truthy('FT9 stdoutTail 存了尾部且长度受限', chk && chk.stdoutTail.length <= 9000 && chk.stdoutTail.includes('STDOUT_END_MARK'), chk && chk.stdoutTail.length)
    const rawAfterLink = rawBoard()
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('FT10 非 0 结果：结项被拒', close.ok, false)
    truthy('FT11 结项拒绝消息含测试通过缺口与输出尾部', String(close.message).includes('测试通过') && String(close.message).includes('STDOUT_END_MARK'), close.message)
    eq('FT12 结项被拒零写入（board.json 字节不变）', rawBoard() === rawAfterLink, true)
    return
  }

  if (scen === 'timeout-kill') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-hang.cjs', HANG_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-hang.cjs', testTimeoutMs: 800, commits: [] })], repo)
    const started = Date.now()
    const link = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: targetOf('c1') }, CTX)
    const elapsed = Date.now() - started
    eq('TK1 超时 → 挂提交被拒', Boolean(link.isError), true)
    truthy('TK2 拒绝回执说清超时被终止', String(link.content).includes('超时') && String(link.content).includes('被终止'), link.content)
    truthy('TK3 没等到 60 秒（超时生效）', `耗时 ${elapsed}ms < 15000ms`, elapsed < 15000, elapsed)
    const chk = cardOf('c1').testCheck
    eq('TK4 超时不算通过：timedOut/ok', chk && { timedOut: chk.timedOut, ok: chk.ok }, { timedOut: true, ok: false })
    eq('TK5 超时被拒：commits 未写入', (cardOf('c1').commits || []).length, 0)
    const pidsPath = path.join(repo, 'qa-pids.txt')
    truthy('TK6 子进程记录了 pid', fs.existsSync(pidsPath))
    const pids = fs.existsSync(pidsPath)
      ? fs.readFileSync(pidsPath, 'utf8').split(',').map((s) => Number(s.trim())).filter((n) => n > 0)
      : []
    eq('TK7 记录到父 + 孙两个进程 pid', pids.length, 2)
    truthy('TK8 超时后进程树被杀（父 + 孙都不在了）', pids.length > 0 && waitDead(pids, 3000), pids)
    const rawAfter = rawBoard()
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('TK9 超时结果：结项被拒', close.ok, false)
    truthy('TK10 结项拒绝消息含超时与输出', String(close.message).includes('超时'), close.message)
    eq('TK11 结项被拒零写入', rawBoard() === rawAfter, true)
    return
  }

  if (scen === 'stale-head') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-pass.cjs' })], repo)
    const first = await T.checks.ensureTestCheck('c1')
    eq('SH1 初始 HEAD 上跑测试通过', { ran: first.ran, ok: first.ok, runs: runCount() }, { ran: true, ok: true, runs: 1 })
    const reuse = await T.checks.ensureTestCheck('c1')
    eq('SH2 同一 HEAD 复用', { ran: reuse.ran, runs: runCount() }, { ran: false, runs: 1 })

    const head2 = commitChange(repo, 'README.md', 'qa change\n', 'second')
    truthy('SH3 HEAD 变了', `${head.slice(0, 7)} → ${head2.slice(0, 7)}`, head2 !== head)
    const rawBefore = rawBoard()
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('SH4 HEAD 变化后旧结果过期：同步结项被拒', close.ok, false)
    truthy('SH5 拒绝消息说清 HEAD 已变化 / 过期', String(close.message).includes('HEAD 已变化') && String(close.message).includes('过期'), close.message)
    eq('SH6 过期判定不写盘（board.json 字节不变）', rawBoard() === rawBefore, true)
    const rerun = await T.checks.ensureTestCheck('c1')
    eq('SH7 自动重跑后放行', { ran: rerun.ran, ok: rerun.ok, runs: runCount() }, { ran: true, ok: true, runs: 2 })
    eq('SH8 新结果记录新 HEAD', cardOf('c1').testCheck.headSha, head2)
    eq('SH9 重跑通过后结项放行', T.board.closeoutCard('c1', CLOSEOUT_VALUES).ok, true)
    return
  }

  if (scen === 'stale-command') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeScript(repo, 'qa-pass2.cjs', PASS2_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-pass.cjs' })], repo)
    const first = await T.checks.ensureTestCheck('c1')
    eq('SC1 初始命令跑通过', { ok: first.ok, runs: runCount() }, { ok: true, runs: 1 })
    const set = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: targetOf('c1'), command: 'node qa-pass2.cjs' },
      CTX
    )
    eq('SC2 通过 AI 工具改命令成功', Boolean(set.isError), false)
    eq('SC3 新命令已写卡，旧检查记录仍是旧命令', {
      cmd: cardOf('c1').testCommand,
      checkCmd: cardOf('c1').testCheck.command
    }, { cmd: 'node qa-pass2.cjs', checkCmd: 'node qa-pass.cjs' })
    const rawBefore = rawBoard()
    const close = T.board.closeoutCard('c1', CLOSEOUT_VALUES)
    eq('SC4 命令变化后旧结果过期：同步结项被拒', close.ok, false)
    truthy('SC5 拒绝消息说清测试命令已改 / 过期', String(close.message).includes('测试命令已改') && String(close.message).includes('过期'), close.message)
    eq('SC6 过期判定不写盘', rawBoard() === rawBefore, true)
    const rerun = await T.checks.ensureTestCheck('c1')
    eq('SC7 按新命令自动重跑通过', { ok: rerun.ok, runs: runCount() }, { ok: true, runs: 2 })
    eq('SC8 新结果记录新命令', cardOf('c1').testCheck.command, 'node qa-pass2.cjs')
    eq('SC9 重跑通过后结项放行', T.board.closeoutCard('c1', CLOSEOUT_VALUES).ok, true)
    return
  }

  if (scen === 'human-force') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-fail.cjs', FAIL_SCRIPT)
    writeHome(
      [
        baseCard('c1', head, {
          column: 'planned',
          testCommand: 'node qa-fail.cjs',
          commits: []
        }),
        baseCard('c2', head, { seq: 2, commits: [] })
      ],
      repo
    )
    const callIpc = registerIpc(T)
    /* 强推路径：人带 force 把卡推进 building（plan → building 会经过多列；用 force 跳过证据门也无妨）。 */
    await callIpc('taskboard:advance-force', 'c1', 'building', false)
    eq('HF1 强推后卡在 building', cardOf('c1').column, 'building')

    const close = await callIpc('taskboard:closeout', 'c1', CLOSEOUT_VALUES)
    eq('HF2 人类 IPC 结项被测试门拒绝', close.ok, false)
    truthy('HF3 人类拒绝消息含测试通过缺口与输出尾部', String(close.message).includes('测试通过') && String(close.message).includes('STDERR_TAIL_MARK'), close.message)
    eq('HF4 人类 IPC 结项被拒：没有写 closedAt', cardOf('c1').closedAt, undefined)
    eq('HF5 人类 IPC 结项被拒：commits 未变', (cardOf('c1').commits || []).length, 0)

    const forced = T.board.closeoutCard('c1', CLOSEOUT_VALUES, { force: true })
    eq('HF6 直接调 closeoutCard 传 force 也不能绕过', forced.ok, false)

    const add = await callIpc('taskboard:add-commit', 'c1', { sha: head, message: 'init' })
    eq('HF7 人类 IPC 挂提交也被测试门拒绝', add.ok, false)
    truthy('HF8 人类挂提交拒绝消息含测试输出尾部', String(add.message).includes('STDERR_TAIL_MARK'), add.message)
    eq('HF9 人类挂提交被拒：commits 仍未变', (cardOf('c1').commits || []).length, 0)

    /* board_get 缺口提示与完成门同口径：同一段测试失败 detail 在两边都出现。 */
    const get = await executeTool('board_get', { cardId: 'c1' }, CTX)
    truthy('HF10 board_get 含「结项还缺「测试通过」」', String(get.content).includes('结项还缺「测试通过」'), String(get.content).slice(-500))
    const sharedDetail = '测试命令 `node qa-fail.cjs` 未通过（退出码 3）'
    truthy('HF11 board_get 与完成门含同一段测试失败 detail', String(get.content).includes(sharedDetail) && String(close.message).includes(sharedDetail), { get: String(get.content).includes(sharedDetail), close: String(close.message).includes(sharedDetail) })
    const get2 = await executeTool('board_get', { cardId: 'c2' }, CTX)
    truthy('HF12 未配命令的卡：board_get 不报测试通过缺口', !String(get2.content).includes('结项还缺「测试通过」'))
    truthy('HF13 board_get 展示测试命令与最近一次检查', String(get.content).includes('测试命令：`node qa-fail.cjs`') && String(get.content).includes('最近一次测试：'), String(get.content).slice(0, 1200))
    return
  }

  if (scen === 'set-tool') {
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome([baseCard('c1', head)], repo)
    const callIpc = registerIpc(T)
    const usage = T.toolUsage('board_set_test_command')
    truthy('ST1 工具已登记且说明可见', !!usage && usage.includes('测试命令') && usage.includes('board_link_commit'), usage)

    const state0 = await callIpc('taskboard:test-gate-state', 'c1')
    eq('ST2 只读 IPC 初始状态：未配置、门放行', {
      configured: state0 && state0.configured,
      timeoutMs: state0 && state0.timeoutMs,
      lastCheck: state0 && state0.lastCheck,
      gate: state0 && state0.gate
    }, {
      configured: false,
      timeoutMs: 120000,
      lastCheck: null,
      gate: { ok: true, reason: 'not-configured', message: '' }
    })

    const badCmd = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: targetOf('c1'), command: 'npm test && echo done' },
      CTX
    )
    eq('ST3 非法 shell 命令被拒', Boolean(badCmd.isError), true)
    truthy('ST4 拒绝消息说清不支持 shell 语法', String(badCmd.content).includes('不支持 shell 语法'), badCmd.content)
    eq('ST5 非法命令没有写卡', cardOf('c1').testCommand, undefined)

    const set = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: targetOf('c1'), command: 'node qa-pass.cjs', timeoutMs: 5000 },
      CTX
    )
    eq('ST6 设置测试命令成功', Boolean(set.isError), false)
    eq('ST7 卡上写入 testCommand / testTimeoutMs', {
      cmd: cardOf('c1').testCommand,
      timeout: cardOf('c1').testTimeoutMs
    }, { cmd: 'node qa-pass.cjs', timeout: 5000 })

    const state1 = await callIpc('taskboard:test-gate-state', 'c1')
    eq('ST8 只读 IPC：已配置但还没跑过 → gate.reason=missing', {
      configured: state1.configured,
      command: state1.command,
      timeoutMs: state1.timeoutMs,
      ok: state1.gate.ok,
      reason: state1.gate.reason
    }, { configured: true, command: 'node qa-pass.cjs', timeoutMs: 5000, ok: false, reason: 'missing' })
    truthy('ST9 missing 的 gate.message 说清还没跑过', state1.gate.message.includes('还没有跑过测试'), state1.gate.message)

    const get = await executeTool('board_get', { cardId: 'c1' }, CTX)
    truthy('ST10 board_get 显示测试命令与超时', String(get.content).includes('测试命令：`node qa-pass.cjs`（超时 5000ms）'), String(get.content).slice(0, 1000))

    const staleTarget = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: { ...targetOf('c1'), revision: 0 }, command: 'node qa-pass.cjs' },
      CTX
    )
    truthy('ST11 旧 target 快照被拒', String(staleTarget.content).includes('已被改动') || /stale/i.test(String(staleTarget.content)), staleTarget.content)

    const badTimeout = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: targetOf('c1'), command: 'node qa-pass.cjs', timeoutMs: 0 },
      CTX
    )
    eq('ST12 timeoutMs=0 被拒', Boolean(badTimeout.isError), true)

    const clearing = await executeTool(
      'board_set_test_command',
      { cardId: 'c1', target: targetOf('c1'), command: null },
      CTX
    )
    eq('ST13 清空测试命令成功', Boolean(clearing.isError), false)
    eq('ST14 清空后 testCommand / testTimeoutMs 均被删', {
      cmd: cardOf('c1').testCommand,
      timeout: cardOf('c1').testTimeoutMs
    }, { cmd: undefined, timeout: undefined })
    const state2 = await callIpc('taskboard:test-gate-state', 'c1')
    eq('ST15 清空后只读 IPC 回到未配置、放行', {
      configured: state2.configured,
      ok: state2.gate.ok,
      reason: state2.gate.reason
    }, { configured: false, ok: true, reason: 'not-configured' })
    eq('ST16 清空后 closeoutCard 直接放行', T.board.closeoutCard('c1', CLOSEOUT_VALUES).ok, true)
    const missingState = await callIpc('taskboard:test-gate-state', 'nope')
    eq('ST17 不存在的卡返回 null', missingState, null)

    /*
     * #58 复核阻塞项：测试门字段只能由 AI 工具设置（`board_set_test_command`），界面只读。
     * `taskboard:update` / `taskboard:create` 是渲染层的写通道，带这两个字段必须被拒，
     * 且**整次写被拒**（不静默丢字段、也不顺手改别的）——静默丢会让用户以为改了。
     *
     * 用一个**新建的、未结项**的卡做夹具：c1 在前一条已经结项，拿它测「被拒」会因为
     * 「已结项不能再改」而假绿（反向注入也验不出来）。
     */
    const created = await callIpc('taskboard:create', {
      title: '正常建的卡',
      creator: { id: 'user', name: '本机用户' }
    })
    eq('ST18 界面建卡（不带测试门字段）仍放行', created.ok, true)
    const newId = created.card && created.card.id

    const updDenied = await callIpc('taskboard:update', { id: newId, testCommand: 'node qa-pass.cjs' })
    eq('ST19 界面经 taskboard:update 改测试命令被拒', { ok: updDenied.ok, reason: updDenied.reason }, {
      ok: false,
      reason: 'invalid'
    })
    truthy('ST20 拒绝消息点名「只能由 AI」', /只能由 AI/.test(String(updDenied.message)), updDenied.message)
    eq('ST21 被拒后卡上仍未配测试命令（整次写没落地）', cardOf(newId).testCommand, undefined)

    const updTimeout = await callIpc('taskboard:update', { id: newId, testTimeoutMs: 5000 })
    eq('ST22 只带 testTimeoutMs 也被拒', { ok: updTimeout.ok, reason: updTimeout.reason }, { ok: false, reason: 'invalid' })

    const updOk = await callIpc('taskboard:update', { id: newId, title: '改个标题' })
    eq('ST23 不带测试门字段的正常更新仍放行', { ok: updOk.ok, title: cardOf(newId).title }, {
      ok: true,
      title: '改个标题'
    })
    const updUndef = await callIpc('taskboard:update', { id: newId, testCommand: undefined, title: '再改一次' })
    eq('ST24 testCommand: undefined 视同没传（不误拒正常编辑）', { ok: updUndef.ok, title: cardOf(newId).title }, {
      ok: true,
      title: '再改一次'
    })

    const createDenied = await callIpc('taskboard:create', { title: '界面建的卡', testCommand: 'node qa-pass.cjs' })
    eq('ST25 界面建卡时带测试命令被拒', { ok: createDenied.ok, reason: createDenied.reason }, {
      ok: false,
      reason: 'invalid'
    })
    eq('ST26 被拒的建卡没有落盘', readBoard().cards.some((c) => c.title === '界面建的卡'), false)
    return
  }

  if (scen === 'auto-run-revision') {
    /*
     * #58 复核阻塞项：自动跑测试是机器行为，不是人或 AI 改卡——
     *  - `revision` 必须不变（否则 AI 手里的 target 快照被自己触发的测试顶成 stale）；
     *  - `updatedAt` 必须不变（它是「有人在管」的时间；#59 最近事项也拿它算活动时间，
     *    自动跑测试不该让一张没人管的卡浮上来）。
     * 断言走真实链路：ensureTestCheck 自动跑 → 拿跑前快照直接 board_link_commit。
     */
    const { repo, head } = setupRepo()
    writeScript(repo, 'qa-pass.cjs', PASS_SCRIPT)
    writeHome([baseCard('c1', head, { testCommand: 'node qa-pass.cjs', commits: [], revision: 3 })], repo)
    eq('AR1 夹具：卡上 revision 3、配了测试命令', { revision: cardOf('c1').revision, cmd: cardOf('c1').testCommand }, {
      revision: 3,
      cmd: 'node qa-pass.cjs'
    })
    const revBefore = cardOf('c1').revision
    const updBefore = cardOf('c1').updatedAt
    /* 跑前先拿一份 target 快照——这正是 AI 在 board_get 之后、挂提交之前手里那份。 */
    const snap = targetOf('c1')

    const run1 = await T.checks.ensureTestCheck('c1')
    eq('AR2 自动跑测试真的跑了并给出通过结果', { ran: run1.ran, ok: run1.ok, runs: runCount() }, { ran: true, ok: true, runs: 1 })
    eq('AR3 自动跑测试后 revision 不变', cardOf('c1').revision, revBefore)
    eq('AR4 自动跑测试不刷 updatedAt（机器跑不算人做的事）', cardOf('c1').updatedAt, updBefore)
    eq('AR5 跑前拿的 target 快照仍有效（不 stale）', T.target.assertBoardTarget(snap), { ok: true })
    truthy('AR6 testCheck 已写卡（检查结果本身要落）', Boolean(cardOf('c1').testCheck && cardOf('c1').testCheck.ok))

    const link = await executeTool('board_link_commit', { cardId: 'c1', sha: head, target: snap }, CTX)
    eq('AR7 用跑前的快照挂提交成功', Boolean(link.isError), false)
    eq('AR8 提交已挂上', (cardOf('c1').commits || []).some((x) => x.sha === head), true)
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
