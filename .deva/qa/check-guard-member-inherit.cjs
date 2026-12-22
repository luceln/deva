#!/usr/bin/env node
/**
 * 判据：#133 成员继承主对话的调研结论（`main/services/quality-guard.ts` 的成员放行令牌）。
 *
 * 锁这些事：
 *   ① 主对话（会话组根）调研通过（noteBriefValidated）→ 给会话组挂令牌；成员 hasGroupPass=true，根自身 false；
 *   ② 成员会话写门 research 段：无令牌 → 要求先做调研（isError、指路 knowledge_brief、不出卡）；
 *      有令牌（父会话已调研通过）→ 继承放行（r=null、不出卡）；
 *   ③ 令牌过期后又拦：短 TTL 过期后成员重新要求调研；
 *   ④ startNewTask / clearGroupPass 清令牌 → 成员重新要求调研（限定同一派发批次）；
 *   ⑤ 不绕过硬拒绝：核心 + 弱模型（ask / 硬红线）时，即便主对话有令牌，成员仍各自出确认卡；
 *   ⑥ 根会话自身不走继承（hasGroupPass 对根恒 false），写门仍按 #129 兜底放行。
 *
 * 反向注入（`--break=`，必须变红）：
 *   - `no-inherit`：hasGroupPass 恒 false（继承失效）→ ② 的「有令牌继承放行」必红；
 *   - `inherit-ask`：继承不再排除 ask（去掉 `trust.decision !== 'ask'`）→ ⑤ 必红。
 *
 * 用法：`node .deva/qa/check-guard-member-inherit.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-member-inherit')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-inherit-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + JSON.stringify(d) : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + JSON.stringify(d) : ''}`)
}
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const J = (p) => JSON.stringify(path.join(SVC, p))
  fs.writeFileSync(
    entry,
    `export {\n` +
      `  checkWriteGate, clearGuard, noteBriefValidated, setGuardParentResolver,\n` +
      `  noteGroupPassed, clearGroupPass, hasGroupPass, startNewTask\n` +
      `} from ${J('quality-guard')}\n` +
      `export { reloadConfigFromDisk } from ${J('config')}\n`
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
          if (BREAK === 'no-inherit') {
            must('  if (!t) return false\n  return t.expiresAt > Date.now()', '  if (!t) return false\n  return false')
          } else if (BREAK === 'inherit-ask') {
            must('  if (!isRoot && trust.decision !== \'ask\' && hasGroupPass(sessionId)) {', '  if (!isRoot && hasGroupPass(sessionId)) {')
          } else throw new Error('未知 QA_BREAK=' + BREAK)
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

const writeCfg = (obj) => fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(obj))
const BRIEF = { tier: 0, query: 'q', reuse: [], rejected: [], selfBuild: '', outOfScope: [], acceptance: [], gaps: [], terms: [], citations: [], pendingReview: [], generatedAt: 1 }

async function main() {
  const M = await load()
  writeCfg({ antiHandroll: { level: 'standard', approval: 'assisted', modelTrust: { 'p:hi': 'high', 'p:lo': 'low' } } })
  M.reloadConfigFromDisk()

  /* 父会话关系桩：mem-* 的父会话都是 main-A；main-A 无父会话（会话组根）。 */
  const PARENTS = { 'mem-1': 'main-A', 'mem-2': 'main-A', 'mem-3': 'main-A', 'mem-4': 'main-A', 'mem-5': 'main-A', 'mem-6': 'main-A' }
  M.setGuardParentResolver((s) => PARENTS[s])

  const ws = path.join(process.env.DEVA_HOME, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  let asked = []
  let reply = ['本次豁免']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const gate = (sessionId, over = {}) =>
    M.checkWriteGate({
      sessionId,
      turnId: 't1',
      toolName: 'write_file',
      args: { path: 'apps/desktop/src/main/services/x.ts', content: 'x' }, // 核心路径 + 中等模型 = research 段
      workspaceRoot: ws,
      baseDir: ws,
      providerId: 'p',
      modelId: 'zz',
      ask,
      ...over
    })

  /* ① 主对话调研通过 → 令牌挂会话组；成员 hasGroupPass=true，根自身 false */
  M.clearGuard('main-A')
  M.clearGroupPass('main-A')
  yes('① 未调研时：成员 hasGroupPass=false、根 hasGroupPass=false', M.hasGroupPass('mem-1') === false && M.hasGroupPass('main-A') === false)
  M.noteBriefValidated('main-A', 'tB', BRIEF)
  yes('① 主对话 noteBriefValidated → 成员 hasGroupPass=true（令牌挂到会话组）', M.hasGroupPass('mem-1') === true, M.hasGroupPass('mem-1'))
  yes('① 根会话自身 hasGroupPass=false（不从自己继承）', M.hasGroupPass('main-A') === false)

  /* ② 成员写门 research 段：无令牌 → 要求调研；有令牌 → 继承放行 */
  M.clearGuard('main-A')
  M.clearGroupPass('main-A')
  asked = []
  let r = await gate('mem-1')
  yes(
    '② 成员无令牌 + research 段 → 要求先做调研（isError、指路 knowledge_brief、不出卡）',
    r && r.isError === true && asked.length === 0 && String(r.content).includes('knowledge_brief'),
    { isError: r && r.isError, asked: asked.length }
  )
  M.noteGroupPassed('main-A')
  asked = []
  r = await gate('mem-2')
  yes('② 成员有令牌（父会话已调研通过）→ 继承放行（r=null、不出卡）', r === null && asked.length === 0, { r, asked: asked.length })

  /* ③ 令牌过期后又拦 */
  M.noteGroupPassed('main-A', 5)
  await sleep(40)
  yes('③ 令牌过期后 hasGroupPass=false', M.hasGroupPass('mem-3') === false)
  asked = []
  r = await gate('mem-3')
  yes('③ 令牌过期后成员 research 段 → 再次要求调研', r && r.isError === true && asked.length === 0, { isError: r && r.isError, asked: asked.length })

  /* ④ startNewTask 清令牌 → 成员重新要求调研 */
  M.noteGroupPassed('main-A')
  yes('④ 开新任务前成员 hasGroupPass=true', M.hasGroupPass('mem-4') === true)
  M.startNewTask('main-A')
  yes('④ startNewTask 清掉会话组令牌 → 成员 hasGroupPass=false', M.hasGroupPass('mem-4') === false)
  asked = []
  r = await gate('mem-4')
  yes('④ 开新任务后成员 research 段 → 重新要求调研（限同一派发批次）', r && r.isError === true && asked.length === 0, { isError: r && r.isError, asked: asked.length })

  /* ⑤ 不绕过硬拒绝：核心 + 弱模型（ask/硬红线），有令牌也出确认卡 */
  M.noteGroupPassed('main-A')
  asked = []
  r = await gate('mem-5', { modelId: 'lo' })
  yes('⑤ 成员核心+弱模型（硬红线）即便有令牌 → 仍各自出确认卡（不绕过硬拒绝）', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })

  /* ⑥ 根会话自身不走继承：写门按 #129 兜底放行（research 段直接放行） */
  M.clearGuard('main-A')
  M.clearGroupPass('main-A')
  asked = []
  r = await gate('main-A')
  yes('⑥ 根会话 research 段 → 写门兜底放行（不走继承、不出卡）', r === null && asked.length === 0, { r, asked: asked.length })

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
