#!/usr/bin/env node
/**
 * 判据：#28 决策 `reason` 从决策数据 → DisplayBlock 全程不丢。
 *
 * ## 为什么要这条
 *
 * #28 的聚合卡（渲染层 `904ee21`）要求每行显示「所属卡号 + conclusion + reason」（已确认决策 D5）。
 * 界面当初显示不出 reason，不是界面漏了，是**协议里没带**：`DisplayBlock.reqdecision` 只有
 * `conclusion / stage / seq / cardTitle`。所以这条判据钉住整条链路上的每一跳：
 *
 *   board_propose_decision 入参 reason
 *     → `addDecision` 落 `card.decisions[].reason`（后端必填，`board_get` 读得到）
 *     → `seedForDecision` 把 reason 存进重建种子（边车 `reqproposals`）
 *     → `chat-display.ts` 的 `reqCardBlock` 重建 `DisplayBlock.reqdecision.reason`
 *
 * 外加两条回落：旧边车（M1 / M2 早期）种子没有 `reason` 时回落工具入参；两处都没有时给空串
 * （协议里 `reason` 是**必有字段**，不许出现 `undefined`——渲染层按必有写，不写缺省分支）。
 *
 * ## 反向验证（`--break`）
 *
 * 打包期用 esbuild 在内存里改源文本（不动磁盘）：
 *  - `--break=display`：把 `chat-display.ts` 里的 `reason: seed.reason || str(a.reason)` 整行删掉
 *    → 「重建拿得到 reason」与「回落工具入参」两条应红；
 *  - `--break=seed`：把 `seedForDecision` 里的 `reason: decision.reason` 删掉
 *    → 「种子带 reason」与「重建拿得到 reason」两条应红（重建回落工具入参，若入参也没给就空串）。
 *
 * 破坏后仍全绿 = 这条判据量不到缺陷（假绿），脚本自己报错。
 *
 * 用法：
 *   node .deva/qa/check-decision-reason.cjs
 *   node .deva/qa/check-decision-reason.cjs --break=display
 *   node .deva/qa/check-decision-reason.cjs --break=seed
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'decision-reason')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const NOW = 1700000000000
const REASON = '同一个失败在三个页面有四种说法，用户以为是四件不同的事'

/* ── 隔离 DEVA_HOME + 一张卡（seedForDecision / addDecision 都要它）────────── */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-reason-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) {
  fs.mkdirSync(process.env[k], { recursive: true })
}
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
const BOARD = path.join(process.env.DEVA_HOME, 'board.json')
const CARD = {
  id: 'card-1',
  seq: 7,
  title: '失败文案统一改写为规范用语',
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' }
}
fs.writeFileSync(BOARD, JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'P' }], cards: [CARD] }, null, 2))

/* ── 打包（可选破坏）──────────────────────────────────────────────────────── */
function bundle() {
  const patches = {
    display: (src) => src.replace(/^.*reason: seed\.reason \|\| str\(a\.reason\),.*$/m, ''),
    seed: (src) => src.replace(/^\s*reason: decision\.reason,$/m, '')
  }
  /*
   * 用 onLoad 在打包期改源文本：**同步 API（buildSync）不支持 plugin**，所以这里走异步
   * `esbuild.build`（`main` 是 async 函数，`bundle()` 用 `await` 拿结果）。
   */
  const plugin = {
    name: 'break',
    setup(build) {
      build.onLoad({ filter: /(chat-display|req-proposal)\.ts$/ }, (args) => {
        let contents = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'display' && args.path.endsWith('chat-display.ts')) contents = patches.display(contents)
        if (BREAK === 'seed' && args.path.endsWith('req-proposal.ts')) contents = patches.seed(contents)
        return { contents, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SVC, 'req-proposal.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'board-decision.ts'))}\n`
  )
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent',
      alias: { electron: STUB },
      plugins: [plugin],
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    .then((b) => {
      const Module = require('module')
      const m = new Module()
      m._compile(b.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
      return m.exports
    })
    .finally(() => {
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
    })
}

let pass = 0
let fail = 0
const assert = (n, cond, d) => {
  if (cond) {
    pass++
    console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
  }
}

async function main() {
  const M = await bundle()
  const AI = { id: 'general', name: 'General' }
const toolUse = (id, args) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name: 'board_propose_decision', input: args }]
})
const rebuild = (messages, reqproposals) =>
  M.toDisplayMessages(messages, { reqproposals }).flatMap((m) => m.blocks).find((b) => b.kind === 'reqdecision')

/* ── 1. 第一跳：addDecision 把 reason 落进 card.decisions[] ────────────────── */
const added = M.addDecision(
  'card-1',
  { conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, scope: 'renderer/i18n', stage: 'semantic', status: 'proposed' },
  AI
)
assert('D1 addDecision 写成功', added.ok === true, JSON.stringify(added).slice(0, 80))
const disk = JSON.parse(fs.readFileSync(BOARD, 'utf8')).cards[0]
assert(
  'D2 决策数据里 reason 就是原话（board_get 读到的就是它）',
  disk.decisions[0]?.reason === REASON,
  String(disk.decisions[0]?.reason).slice(0, 40)
)

/* ── 2. 第二跳：seedForDecision 把 reason 带进重建种子 ─────────────────────── */
const seed = M.seedForDecision('card-1', { conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, stage: 'semantic' })
assert('D3 seedForDecision 带上 reason', seed?.reason === REASON, String(seed?.reason).slice(0, 40))
assert('D4 种子里 conclusion / stage 未受影响', seed?.conclusion === '失败原因统一用「无法 + 动词」句式' && seed?.stage === 'semantic')

/* ── 3. 第三跳：重开重建的 DisplayBlock 拿得到 reason ─────────────────────── */
const args = { cardId: 'card-1', conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, scope: 'renderer/i18n', stage: 'semantic' }
const blk = rebuild([toolUse('tu1', args)], { tu1: { status: 'pending', seed } })
assert('D5 重建出的是 reqdecision 块', blk?.kind === 'reqdecision', blk?.kind)
assert('D6 DisplayBlock.reqdecision.reason 与决策数据一致（全程不丢）', blk?.reason === REASON, String(blk?.reason).slice(0, 40))

/* ── 4. 旧边车回落：种子没 reason 时读工具入参 ─────────────────────────────── */
const oldSeed = { ...seed }
delete oldSeed.reason
const oldBlk = rebuild([toolUse('tu2', args)], { tu2: { status: 'pending', seed: oldSeed } })
assert('D7 旧边车（种子缺 reason）→ 回落工具入参', oldBlk?.reason === REASON, String(oldBlk?.reason).slice(0, 40))

/* ── 5. 两处都没有 → 空串，不许 undefined ──────────────────────────────────── */
const bareBlk = rebuild(
  [toolUse('tu3', { cardId: 'card-1', conclusion: '只有结论', stage: 'detail' })],
  { tu3: { status: 'pending', seed: oldSeed } }
)
assert('D8 种子与入参都没有 reason → 空串（协议必有字段，不许 undefined）', bareBlk?.reason === '', JSON.stringify(bareBlk?.reason))

/* ── 6. reason 不参与确认路径（确认仍按 conclusion 认目标）──────────────────── */
const accepted = rebuild(
  [toolUse('tu4', args)],
  { tu4: { status: 'accepted', seed } }
)
assert('D9 终态（accepted）重建仍带着 reason', accepted?.reason === REASON && accepted?.status === 'accepted', String(accepted?.status))

/*
 * ── 7. 种子是唯一真源：与工具入参冲突时取种子 ────────────────────────────────
 *
 * 这一条同时是「第二跳」的反向锚：若 `seedForDecision` 漏了 reason，重建会静默落到入参上，
 * 界面看似正常——但流式铸卡（读种子）与重开重建（读入参）就成了两份数据源。
 * 这里故意让两边不一致，钉住「读种子」。
 */
const stale = rebuild(
  [toolUse('tu5', { ...args, reason: '入参里那份旧理由（用户编辑前的）' })],
  { tu5: { status: 'pending', seed } }
)
assert('D10 种子与入参冲突时取种子（单一真源，不是两处拼）', stale?.reason === REASON, String(stale?.reason).slice(0, 40))

try {
  fs.rmSync(ROOT, { recursive: true, force: true })
} catch {
  /* ignore */
}

if (BREAK) {
  /* 破坏模式：必须有断言变红，否则说明判据量不到缺陷（假绿）。 */
  const effective = fail > 0
  console.log(`\n反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：PASS ${pass} / FAIL ${fail}`)
  process.exit(effective ? 0 : 1)
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}

main()