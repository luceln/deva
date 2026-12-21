#!/usr/bin/env node
/**
 * 判据：#100 人工审批门（`main/services/quality-guard.ts` 的 `isCommitCommand` / `checkApprovalGate`）。
 *
 * 锁这些事：
 *   1. `isCommitCommand` 按命令段判：`git commit` / `git push` 认，`echo git commit` 不认，
 *      `cd x && git commit`、`FOO=1 git commit`、`git -C repo commit` 认；
 *   2. `run_command` 的 `git commit` 未确认 → 出确认卡；选「确认提交」→ 放行，且**本会话**后续
 *      `git push`（换轮）不再问；选「暂不提交」/ 取消 → 不放行；
 *   3. `board_link_commit` 同样要确认；
 *   4. `strict` 档：`board_link_commit` 前本会话没跑过 `Review` → 直接拒并指路 `run_subagent`；
 *      跑过 ≥ 1 轮 → 走确认卡；`standard` 档不要求 Review；
 *   5. 无人值守（`interactive: false`）与子轮（`depth > 0`）不弹卡、直接拒；
 *   6. `off` 档不拦；非提交类命令（`npm test`）不拦；
 *   7. 登记点核对：`loopTools` 的审批门表是 `run_command` + `board_link_commit` 两项。
 *
 * 反向注入（`--break=`）：
 *   - `no-commit-ask`：`st.commitApproved` 恒为 true（不问就放）→ 判据 2 必红；
 *   - `no-strict-review`：去掉 strict 的 Review 轮次要求 → 判据 4 必红。
 *
 * 用法：`node .deva/qa/check-guard-commit-gate.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-commit-gate')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-commit-'))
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
    `export { isCommitCommand, checkApprovalGate, GIT_COMMIT_RE, GIT_PUSH_RE } from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
      `export { reloadConfigFromDisk } from ${JSON.stringify(path.join(SVC, 'config'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /quality-guard\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-commit-ask') must('  if (st.commitApproved) return null\n', '  return null\n')
          else if (BREAK === 'no-strict-review') must("  if (level === 'strict' && toolName === 'board_link_commit' && countSessionReviewRounds(input.history) < 1) {", '  if (false) {')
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

function setLevel(level) {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ antiHandroll: { level } }))
}

const reviewHistory = [
  { role: 'user', content: '本轮任务' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'run_subagent', input: { agent: 'Review', prompt: '评审' } }] },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: 'r1', content: '通过' }] }
]

async function main() {
  const M = await load()
  setLevel('standard')
  M.reloadConfigFromDisk()

  /* 1. isCommitCommand */
  yes('① git commit 认', M.isCommitCommand('git commit -m "x"') === 'commit')
  yes('① git push 认', M.isCommitCommand('git push origin dev') === 'push')
  yes('① cd x && git commit 认（第二段）', M.isCommitCommand('cd x && git commit -m y') === 'commit')
  yes('① FOO=1 git commit 认（跳过环境变量）', M.isCommitCommand('FOO=1 git commit -m x') === 'commit')
  yes('① git -C repo commit 认（跳过带值全局选项）', M.isCommitCommand('git -C repo commit -m x') === 'commit')
  yes('① echo git commit 不认（不在命令位）', M.isCommitCommand('echo git commit') === null)
  yes('① npm test 不认', M.isCommitCommand('npm test') === null)
  yes('① GIT_COMMIT_RE 仍导出（与 tools.ts 共用）', String(M.GIT_COMMIT_RE) === String(/\bgit\b[^\n]*?\bcommit\b/))

  let asked = []
  let reply = ['确认提交']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const call = (over) =>
    M.checkApprovalGate({
      sessionId: 's-gate',
      turnId: 't1',
      toolName: 'run_command',
      args: { command: 'git commit -m "x"' },
      history: [],
      interactive: true,
      depth: 0,
      ask,
      ...over
    })

  /* 6. 非提交类命令不拦 */
  asked = []
  let r = await call({ args: { command: 'npm test' } })
  yes('⑥ 非提交类命令不拦（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 2. git commit 未确认 → 确认卡 */
  asked = []
  reply = ['确认提交']
  r = await call({})
  yes('② git commit 未确认 → 出确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('git commit'), JSON.stringify(asked[0]?.[0]?.question))
  yes('② 选「确认提交」→ 放行', r === null, JSON.stringify(r && r.content))

  /* 会话级：换轮再 push 不再问 */
  asked = []
  r = await call({ turnId: 't2', args: { command: 'git push origin dev' } })
  yes('② 确认后本会话换轮 git push 不再问', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 另一个会话：重新要确认；选「暂不提交」→ 不放行 */
  asked = []
  reply = ['暂不提交']
  r = await call({ sessionId: 's-gate2' })
  yes('② 选「暂不提交」→ 不放行、isError 说清未确认', r && r.isError === true && r.content.includes('没有确认'), r && r.content)

  /* 取消 */
  asked = []
  reply = null
  r = await call({ sessionId: 's-gate3' })
  yes('② 取消（null）→ 不放行、说清取消', r && r.isError === true && r.content.includes('取消'), r && r.content)

  /* 5. 无人值守 / 子轮 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-gate4', interactive: false })
  yes('⑤ 无人值守（interactive: false）直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)
  r = await call({ sessionId: 's-gate5', depth: 1 })
  yes('⑤ 子轮（depth > 0）直接拒、不弹卡', r && r.isError === true && r.content.includes('无人值守') && asked.length === 0, r && r.content)

  /* 3. board_link_commit 要确认 */
  asked = []
  reply = ['确认提交']
  r = await call({ sessionId: 's-gate6', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' } })
  yes('③ board_link_commit 未确认 → 出确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('board_link_commit'), JSON.stringify(asked[0]?.[0]?.question))
  yes('③ 选「确认提交」→ 放行', r === null)

  /* 4. strict 要求 ≥ 1 轮 Review */
  setLevel('strict')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-strict', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('④ strict 无 Review 轮次 → 直接拒、指路 run_subagent', r && r.isError === true && r.content.includes('Review') && r.content.includes('run_subagent') && asked.length === 0, r && r.content)
  asked = []
  r = await call({ sessionId: 's-strict', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: reviewHistory })
  yes('④ strict 已跑 1 轮 Review → 走确认卡并放行', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length, r: r && r.content }))

  /* standard 不要求 Review */
  setLevel('standard')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-std', toolName: 'board_link_commit', args: { cardId: 'c1', sha: 'abc1234' }, history: [] })
  yes('④ standard 不要求 Review（直接走确认卡）', asked.length === 1 && r === null, JSON.stringify({ asked: asked.length }))

  /* 6. off 档不拦 */
  setLevel('off')
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ sessionId: 's-off', args: { command: 'git commit -m x' } })
  yes('⑥ off 档不拦（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
  setLevel('standard')
  M.reloadConfigFromDisk()

  /* 7. 登记点核对 */
  const loopSrc = stripComments(fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8'))
  const i0 = loopSrc.indexOf('function approvalGateLoopTools')
  const i1 = loopSrc.indexOf('function buildLoopTools', i0)
  const block = i0 >= 0 && i1 > i0 ? loopSrc.slice(i0, i1) : ''
  yes('⑦ 审批门表含 run_command 与 board_link_commit', /return \{ run_command: make\('run_command'\), board_link_commit: make\('board_link_commit'\) \}/.test(block), block.slice(-160).replace(/\n/g, ' '))
  yes('⑦ 审批门调用 checkApprovalGate 并带 history', block.includes('checkApprovalGate({') && block.includes('history,'))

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
