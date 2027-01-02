#!/usr/bin/env node
/**
 * 判据：#100 就绪定义门（`shared/board-gates.ts` 的 `acceptance` 门 + `main/services/board-advance.ts` 的 `advanceCard`）。
 *
 * 锁这些事：
 *   1. `evaluateGate(card, 'building')` 在 `acceptance` 缺 / 空时 `ok: false` 且 `missing` 含「验收标准」；
 *   2. `acceptance` 非空（#235 起每条是带编号的对象、且至少一条 `verify` 绑定）→ `ok: true`；
 *   3. `opts.requireAcceptance: false`（`off` 档）→ 与加门之前一致（`ok: true`）；
 *   4. `planned` 门不受影响（没有 `acceptance` 也过）；
 *   5. 服务层 `advanceCard`：显式 `standard` 下无 `acceptance` 从「方案确认」推「实现中」被拒并给出缺口文案；
 *      有 `acceptance` → 推得过去；`off` 档与缺省（无 config.json）→ 无 `acceptance` 也推得过去。
 *
 * #235（验收项改对象形状：`{ id, text, verify? }`，building 门另要求每条未退役条目至少 1 条 `verify` 绑定）：
 * 本判据接的是 `evaluateGate` / `advanceCard` 的「有无验收标准」这道门，所以夹具里的验收项从
 * `['正常：…']` 换成 `[{ id: 'AC-1', text: '正常：…', verify: [{ kind: 'manual', note: '人工确认' }] }]`
 * ——不补 `verify` 现在会被门拦（那是 `check-ac-criteria.cjs` 的 A2 专门验的），这里测的是「缺 / 有」。
 *
 * 反向注入（`--break=`）：
 *   - `no-gate`：`requireAcceptance` 恒 false（门不生效）→ 判据 1 必红；
 *   - `always-gate`：`requireAcceptance` 恒 true（不认 `opts`）→ 判据 3 必红。
 *
 * 用法：`node .deva/qa/check-guard-acceptance-gate.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-acceptance-gate')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-accgate-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'src', 'shared', 'board-gates.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'board-advance'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'board-store'))}\n` +
      `export { BOARD_HUMAN_CALLER } from ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'src', 'shared', 'board-protocol.ts'))}\n` +
      `export { reloadConfigFromDisk } from ${JSON.stringify(path.join(SVC, 'config'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        /* 注意：`main/services/board-gates.ts` 是同名的另一个文件（#51 的推进门），这里只改 `shared/` 那份。 */
        b.onLoad({ filter: /[\\/]shared[\\/]board-gates\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-gate') must('  return opts?.requireAcceptance !== false', '  return false')
          else if (BREAK === 'always-gate') must('  return opts?.requireAcceptance !== false', '  return true')
          else throw new Error('未知 QA_BREAK=' + BREAK)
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
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

const NOW = 1700000000000
const decision = {
  id: 'd-qa',
  conclusion: '方案已确认',
  reason: '判据夹具',
  scope: 'qa',
  stage: 'scope',
  status: 'confirmed',
  decidedBy: 'user',
  createdAt: NOW
}
const mkCard = (o) => ({
  id: o.id,
  seq: o.seq ?? 1,
  title: o.title ?? 'QA-acc 卡',
  kind: 'req',
  column: o.column ?? 'planned',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  claims: [],
  decisions: [decision],
  creator: { id: 'user', name: '本机用户' },
  ...(o.acceptance !== undefined ? { acceptance: o.acceptance } : {})
})

function writeBoard(cards) {
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify({ version: 1, projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards }, null, 2)
  )
}

async function main() {
  const M = await load()
  const cardNoAcc = mkCard({ id: 'pure-1', seq: 1 })
  const cardWithAcc = mkCard({
    id: 'pure-2',
    seq: 2,
    acceptance: [{ id: 'AC-1', text: '正常：空输入不崩', verify: [{ kind: 'manual', note: '人工确认' }] }]
  })

  /* 1. 缺 acceptance → building 门不过 */
  const g1 = M.evaluateGate(cardNoAcc, 'building')
  yes('① 无 acceptance：building 门不过', g1.ok === false, JSON.stringify(g1.missing))
  yes('① missing 含「验收标准」', (g1.missing ?? []).some((x) => x.includes('验收标准')), JSON.stringify(g1.missing))

  /* 2. 有 acceptance → 过 */
  const g2 = M.evaluateGate(cardWithAcc, 'building')
  yes('② 有 acceptance：building 门过', g2.ok === true, JSON.stringify(g2.missing))

  /* 3. opts.requireAcceptance: false → 与加门之前一致 */
  const g3 = M.evaluateGate(cardNoAcc, 'building', { requireAcceptance: false })
  yes('③ requireAcceptance: false → 过（off 档）', g3.ok === true, JSON.stringify(g3.missing))

  /* 4. planned 门不受影响 */
  const g4 = M.evaluateGate(cardNoAcc, 'planned')
  yes('④ planned 门不受 acceptance 影响', g4.ok === true, JSON.stringify(g4.missing))

  /* 5. 服务层 advanceCard——先显式钉 standard（2026-12-27 拍板后缺省是 off，不钉的话这条会变成测缺省） */
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'config.json'),
    JSON.stringify({ antiHandroll: { level: 'standard' } })
  )
  M.reloadConfigFromDisk()
  writeBoard([
    mkCard({ id: 'c-noacc', seq: 1 }),
    mkCard({ id: 'c-acc', seq: 2, acceptance: [{ id: 'AC-1', text: '正常：能打开', verify: [{ kind: 'manual', note: '人工确认' }] }] }),
    mkCard({ id: 'c-off', seq: 3 }),
    mkCard({ id: 'c-default', seq: 4 })
  ])
  M.ensureLoaded()
  const r1 = M.advanceCard('c-noacc', 'building', M.BOARD_HUMAN_CALLER)
  yes('⑤ standard 下无 acceptance → advanceCard 拒绝', r1.ok === false && String(r1.message || '').includes('验收标准'), String(r1.message || '').slice(0, 120))
  const r2 = M.advanceCard('c-acc', 'building', M.BOARD_HUMAN_CALLER)
  yes('⑤ 有 acceptance → advanceCard 通过', r2.ok === true, JSON.stringify(r2).slice(0, 120))

  /* off 档：无 acceptance 也推得过去 */
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ antiHandroll: { level: 'off' } }))
  M.reloadConfigFromDisk()
  const r3 = M.advanceCard('c-off', 'building', M.BOARD_HUMAN_CALLER)
  yes('⑤ off 档无 acceptance 也推得过去', r3.ok === true, JSON.stringify(r3).slice(0, 120))

  /* 缺省（没 config.json）＝ off：无 acceptance 也推得过去 */
  fs.rmSync(path.join(process.env.DEVA_HOME, 'config.json'), { force: true })
  M.reloadConfigFromDisk()
  const r4 = M.advanceCard('c-default', 'building', M.BOARD_HUMAN_CALLER)
  yes('⑤ 缺省（无 config.json）无 acceptance 也推得过去', r4.ok === true, JSON.stringify(r4).slice(0, 120))

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${fail ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fail}）`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
