#!/usr/bin/env node
/**
 * 判据：#100 生成—评审循环（`quality-guard.ts` 的 `countReviewRounds` + `subagent-run.ts` 的轮次上限与模型回落）。
 *
 * 锁这些事：
 *   1. `countReviewRounds` 只数**本轮**（最后一条真正的用户消息之后）的 `run_subagent(agent: 'Review')`：
 *      上一轮派的 Review 不算、工具回灌的 `user`（带 tool_result）不算用户发言、别的子智能体不算；
 *   2. 第 4 次派 `Review`（本轮已派 3 轮）被 `prepareNewSubagent` 拦下：结论说清到上限、`isErr: true`，不跑模型；
 *   3. 指定 `model` 解析不到 → 结论前缀「指定的评审模型不可用，已回落父轮模型：同模型评审」；
 *      没给 `model` → 不提示；给了且与父轮同模型 → 前缀「同模型评审」；
 *   4. 登记点：`rec.model` 写进记录、`runSubagentLoop` 按 `rec.model` 解析回落、非 fork 子智能体只带 1 条消息（全新上下文）。
 *
 * 反向注入（`--break=`）：
 *   - `no-round-limit`：上限比较改成 `>= 99` → 判据 2 必红；
 *   - `no-model-note`：不回写「指定模型不可用」的提示 → 判据 3 必红。
 *
 * 用法：`node .deva/qa/check-guard-review.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-review')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-review-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify(
    {
      models: {
        providers: [
          {
            id: 'p1',
            adapter: 'openai',
            apiHost: 'http://127.0.0.1:9',
            models: [{ id: 'm1', enabled: true }, { id: 'm2', enabled: true }]
          }
        ]
      }
    },
    null,
    2
  )
)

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
    `export { countReviewRounds, countSessionReviewRounds, REVIEW_MAX_ROUNDS, REVIEW_SOFT_ROUNDS } from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
      `export { runSubagentCall, runsInBackground } from ${JSON.stringify(path.join(SVC, 'subagent-run'))}\n` +
      `export { resolveModelRefOrNull } from ${JSON.stringify(path.join(SVC, 'model-resolve'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /subagent-run\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-round-limit') must('if (rounds >= REVIEW_MAX_ROUNDS) {', 'if (rounds >= 99) {')
          else if (BREAK === 'no-model-note') must("'（指定的评审模型不可用，已回落父轮模型：同模型评审）\\n'", "''")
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

const reviewUse = (id) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name: 'run_subagent', input: { agent: 'Review', prompt: '评审对象：方案' } }]
})
const exploreUse = (id) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name: 'run_subagent', input: { agent: 'Explore', prompt: '找东西' } }]
})
const toolResult = (id) => ({ role: 'user', content: [{ type: 'tool_result', toolUseId: id, content: '结论：通过' }] })

function mkRun(M, history) {
  return {
    args: {
      turnId: 'turn-1',
      sessionId: 'sess-review',
      history,
      system: 'sys',
      tools: [],
      personaId: 'general',
      model: { adapter: 'openai', providerId: 'p1', baseURL: 'http://127.0.0.1:9', model: 'm1' },
      effort: undefined,
      ctx: { workspaceRoot: null, memoryScopeRoot: null },
      controller: new AbortController(),
      maxSteps: undefined,
      depth: 0,
      interactive: true,
      allowSubagents: true,
      allowAskUser: false
    },
    offeredTools: new Set(['run_subagent']),
    hasTool: () => false,
    isSub: false,
    evMeta: {}
  }
}

async function main() {
  const M = await load()

  /* 1. countReviewRounds：只数本轮 */
  const hist = [
    { role: 'user', content: '上一轮任务' },
    reviewUse('a1'),
    toolResult('a1'),
    { role: 'user', content: '本轮任务' },
    reviewUse('r1'),
    toolResult('r1'),
    exploreUse('e1'),
    toolResult('e1'),
    reviewUse('r2'),
    toolResult('r2')
  ]
  yes('① 本轮已派 2 轮 Review（上一轮的不算、Explore 不算、tool_result 不算用户发言）', M.countReviewRounds(hist) === 2, String(M.countReviewRounds(hist)))
  yes('① 整个会话共 3 轮 Review', M.countSessionReviewRounds(hist) === 3, String(M.countSessionReviewRounds(hist)))
  yes('① 上限 3 轮 / 建议 2 轮', M.REVIEW_MAX_ROUNDS === 3 && M.REVIEW_SOFT_ROUNDS === 2)

  /* 2. 第 4 次派 Review 被拦（本轮已 3 轮） */
  const hist3 = [
    { role: 'user', content: '本轮任务' },
    reviewUse('r1'),
    toolResult('r1'),
    reviewUse('r2'),
    toolResult('r2'),
    reviewUse('r3'),
    toolResult('r3')
  ]
  const rCap = await M.runSubagentCall(mkRun(M, hist3), { id: 'call-4', name: 'run_subagent', args: { agent: 'Review', prompt: '评审第 4 轮' } })
  yes('② 第 4 轮被拦：isErr 且结论说到 3 轮上限', rCap.isErr === true && rCap.conclusion.includes('上限'), rCap.conclusion.slice(0, 80))
  yes('② 结论指路「交用户决定」', rCap.conclusion.includes('用户决定'), rCap.conclusion.slice(0, 80))

  /* 3. 模型回落前缀（用空 prompt 让准备阶段就返回错误结论，不触网） */
  const run = mkRun(M, [{ role: 'user', content: '本轮任务' }])
  const rBadModel = await M.runSubagentCall(run, { id: 'c1', name: 'run_subagent', args: { agent: 'Review', prompt: '', model: 'nope:missing' } })
  yes('③ 指定模型解析不到 → 结论前缀「已回落父轮模型」', rBadModel.conclusion.includes('已回落父轮模型'), rBadModel.conclusion.slice(0, 60))
  const rNoModel = await M.runSubagentCall(run, { id: 'c2', name: 'run_subagent', args: { agent: 'Review', prompt: '' } })
  yes('③ 没给 model → 不提示「同模型评审」', !rNoModel.conclusion.includes('同模型评审'), rNoModel.conclusion.slice(0, 60))
  const rSameModel = await M.runSubagentCall(run, { id: 'c3', name: 'run_subagent', args: { agent: 'Review', prompt: '', model: 'p1:m1' } })
  yes('③ 给了且与父轮同模型 → 前缀「同模型评审」', rSameModel.conclusion.includes('同模型评审'), rSameModel.conclusion.slice(0, 60))

  /* resolveModelRefOrNull 行为 */
  yes('③ resolveModelRefOrNull 命中已配置模型', M.resolveModelRefOrNull('p1:m2')?.model === 'm2', JSON.stringify(M.resolveModelRefOrNull('p1:m2')))
  yes('③ resolveModelRefOrNull 悬空引用 → null', M.resolveModelRefOrNull('p1:zzz') === null && M.resolveModelRefOrNull('nope') === null)

  /* 4. 登记点（源码锚点） */
  const src = fs.readFileSync(path.join(SVC, 'subagent-run.ts'), 'utf8')
  yes('④ rec.model 写进记录', src.includes('...(modelArg ? { model: modelArg } : {}),'))
  yes('④ runSubagentLoop 按 rec.model 解析并回落父轮', src.includes('model: rec.model ? (resolveModelRefOrNull(rec.model) ?? model) : model,'))
  yes('④ 非 fork 子智能体只带 1 条消息（全新上下文）', src.includes(': [{ role: \'user\', content: prompt }],'))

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
