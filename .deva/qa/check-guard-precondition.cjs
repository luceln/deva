#!/usr/bin/env node
/**
 * 判据：#100 工具调用前拦截 · 前置条件检查（`main/services/quality-guard.ts` 的 `checkWriteGate`）。
 *
 * 锁这些事：
 *   1. 本轮没有通过校验的上下文简报 → `write_file` 被拦、出确认卡（复用 `ask_user` 的提问函数）；
 *   2. 选「本次豁免」→ 回 `isError` 要求重新调用；同一 `turnId` 再写放行（`firstWriteDone`）；
 *   3. 换 `turnId` 后再写又被拦（豁免只对本轮有效）；
 *   4. 选「先做调研」→ 回 `isError` 指路 `knowledge_brief`；取消（`null`）→ 不放行；
 *   5. `briefValidated` 之后直接放行、不再问；
 *   6. `off` 档不拦；子轮（`depth > 0`）与定时任务（`interactive: false`）不拦；
 *   7. 登记点核对：`loopTools` 的写前拦截表只有 `write_file` / `edit_file`（`run_command` 不在这张表）。
 *
 * 反向注入（`--break=`）：
 *   - `no-turn-reset`：换轮不清 `exempt` → 判据 3 必红；
 *   - `no-off`：`off` 档仍拦 → 判据 6 必红。
 *
 * 用法：`node .deva/qa/check-guard-precondition.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-precondition')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-pre-'))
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
    `export * from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n` +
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
          if (BREAK === 'no-turn-reset') must('    st.exempt = false\n', '')
          else if (BREAK === 'no-off') must("  if (level === 'off') return null\n", '')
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

function setConfig(obj) {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(obj, null, 2))
}

async function main() {
  const M = await load()
  const ws = path.join(process.env.DEVA_HOME, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  /* 一个可记录提问的桩 ask：默认回答「本次豁免」。 */
  let asked = []
  let reply = ['本次豁免']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const call = (over) =>
    M.checkWriteGate({
      sessionId: 's1',
      turnId: 't1',
      toolName: 'write_file',
      args: { path: 'src/a.ts', content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask,
      ...over
    })

  /* 1. 没简报 → 拦并出确认卡 */
  asked = []
  let r = await call({})
  yes('① 无简报首次写 → 出确认卡（问了 1 次）', asked.length === 1, JSON.stringify(asked[0]?.[0]?.question))
  yes('① 回执 isError 且指路重新调用', r && r.isError === true && r.content.includes('豁免'), r && r.content)
  yes('① 确认卡选项「先做调研（推荐）」在前', asked[0]?.[0]?.options?.[0]?.label?.startsWith('先做调研'), JSON.stringify(asked[0]?.[0]?.options))

  /* 2. 同一 turnId 再写 → 放行（不再问） */
  asked = []
  r = await call({})
  yes('② 豁免后同轮再写放行（return null，不再问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 3. 换轮再写 → 又被拦 */
  asked = []
  r = await call({ turnId: 't2' })
  yes('③ 换 turnId 后再写又被拦（豁免只对本轮）', asked.length === 1 && r && r.isError === true, JSON.stringify({ asked: asked.length, r: r && r.summary }))

  /* 4. 选「先做调研」/ 取消 */
  asked = []
  reply = ['先做调研（推荐）']
  r = await call({ turnId: 't3' })
  yes('④ 选「先做调研」→ isError 指路 knowledge_brief', r && r.isError === true && r.content.includes('knowledge_brief'), r && r.content)
  reply = null
  r = await call({ turnId: 't4' })
  yes('④ 取消（null）→ 不放行、回 isError', r && r.isError === true && r.content.includes('取消'), r && r.content)

  /* 5. 简报已通过 → 直接放行 */
  asked = []
  reply = ['本次豁免']
  M.noteBriefValidated('s1', 't5', { tier: 1, query: 'q', generatedAt: 1, reuse: [], rejected: ['x'], selfBuild: '', outOfScope: ['x'], acceptance: ['x'], gaps: [], terms: [], citations: [], pendingReview: [] })
  r = await call({ turnId: 't5' })
  yes('⑤ 简报通过后直接放行（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 6. 子轮 / 定时任务 / off 档 */
  asked = []
  r = await call({ turnId: 't6', depth: 1 })
  yes('⑥ depth > 0 不拦', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
  r = await call({ turnId: 't7', interactive: false })
  yes('⑥ interactive: false（定时任务）不拦', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
  setConfig({ antiHandroll: { level: 'off' } })
  M.reloadConfigFromDisk()
  asked = []
  r = await call({ turnId: 't8' })
  yes('⑥ off 档不拦', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
  setConfig({ antiHandroll: { level: 'standard' } })
  M.reloadConfigFromDisk()

  /* 7. 登记点核对：loopTools 的写前拦截表只有两个文件编辑工具 */
  const loopSrc = fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8')
  const i0 = loopSrc.indexOf('function writeGuardLoopTools')
  const i1 = loopSrc.indexOf('function approvalGateLoopTools')
  const wg = i0 >= 0 && i1 > i0 ? loopSrc.slice(i0, i1) : ''
  const ret = /return \{([^}]*)\}/.exec(wg.slice(wg.indexOf('const handler')))?.[1] ?? ''
  const keys = [...ret.matchAll(/\b([a-z_]+)\s*:/g)].map((m) => m[1]).sort()
  yes('⑦ 写前拦截表只有 write_file / edit_file', JSON.stringify(keys) === JSON.stringify(['edit_file', 'write_file']), JSON.stringify(keys))
  yes('⑦ run_command 不在写前拦截表里（归提交门）', !keys.includes('run_command'), JSON.stringify(keys))
  yes('⑦ loopTools 接入了两张表', loopSrc.includes('...writeGuardLoopTools(') && loopSrc.includes('...approvalGateLoopTools('))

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
