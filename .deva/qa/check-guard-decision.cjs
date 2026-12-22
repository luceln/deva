#!/usr/bin/env node
/**
 * 判据：#129 写决策节点的调研门（`main/services/quality-guard.ts` 的 `checkDecisionGate`）。
 *
 * 锁这些事（写决策时按信任分决定要不要先做调研；写前门另由 check-guard-trust 锁「降为兜底」）：
 *   ① level=off / approval=off → 不拦（决策直接落盘）；
 *   ② 子轮（depth>0）/ 定时任务（interactive:false）→ 不拦；
 *   ③ 信任分 pass（小修小补的非核心 scope + 强模型）→ 放行、不出卡、不要求简报（不触发联网）；
 *   ④ 信任分 research（核心 scope + 中等模型）→ isError 指路 knowledge_brief、不出卡；
 *   ⑤ 信任分 ask / 硬红线（核心 + 弱模型）→ 出确认卡；选「本次豁免」→ 放行，重试不再拦；
 *   ⑥ 本任务简报已通过（noteBriefValidated）→ 决策直接放行，不重复调研（一次调研覆盖同一任务多个决策点）。
 *
 * 反向注入（`--break=`，必须变红）：
 *   - `no-brief-pass`：把「本任务简报已通过 → 决策放行」的提前 return 掐掉 → ⑥ 必红；
 *   - `pass-blocks`：把「trust.decision === 'pass' → 放行」掐掉（pass 落到 research 分支）→ ③ 必红。
 *
 * 用法：`node .deva/qa/check-guard-decision.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-decision')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-decision-'))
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

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const J = (p) => JSON.stringify(path.join(SVC, p))
  fs.writeFileSync(
    entry,
    `export { checkDecisionGate, clearGuard, noteBriefValidated, setGuardReworkResolver } from ${J('quality-guard')}\n` +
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
          if (BREAK === 'no-brief-pass') {
            must('  if (st.briefValidated && st.brief) {\n    ev(\'gate-pass\', `决策：本任务简报已通过`)', '  if (false && st.briefValidated && st.brief) {\n    ev(\'gate-pass\', `决策：本任务简报已通过`)')
          } else if (BREAK === 'pass-blocks') {
            must('  if (trust.decision === \'pass\') {\n    ev(\'gate-pass\', `决策放行 ${trust.score}`)', '  if (false && trust.decision === \'pass\') {\n    ev(\'gate-pass\', `决策放行 ${trust.score}`)')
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

const cfgPath = () => path.join(process.env.DEVA_HOME, 'config.json')
const writeCfg = (obj) => fs.writeFileSync(cfgPath(), JSON.stringify(obj))

async function main() {
  const M = await load()

  let asked = []
  let reply = ['本次豁免']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const dgate = (sessionId, turnId, over = {}) =>
    M.checkDecisionGate({
      sessionId,
      turnId,
      scope: 'docs/x.md',
      providerId: 'p',
      modelId: 'hi',
      ask,
      ...over
    })
  // 模型信任档：p:hi=high、p:lo=low；未知键（p:zz）=mid。assisted / standard 默认。
  const setBase = (over = {}) => {
    writeCfg({ antiHandroll: { level: 'standard', approval: 'assisted', modelTrust: { 'p:hi': 'high', 'p:lo': 'low' }, ...over } })
    M.reloadConfigFromDisk()
  }

  /* ① level=off / approval=off → 不拦 */
  setBase({ level: 'off' })
  M.clearGuard('d-off')
  asked = []
  let r = await dgate('d-off', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo' })
  yes('① level=off → 决策不拦（核心+弱模型也放行）', r === null && asked.length === 0, { r, asked: asked.length })

  setBase({ approval: 'off' })
  M.clearGuard('d-apoff')
  asked = []
  r = await dgate('d-apoff', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo' })
  yes('① approval=off → 决策不拦', r === null && asked.length === 0, { r, asked: asked.length })

  /* ② 子轮 / 无人值守 → 不拦 */
  setBase()
  M.clearGuard('d-depth')
  asked = []
  r = await dgate('d-depth', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo', depth: 1 })
  yes('② 子轮(depth>0) → 不拦', r === null && asked.length === 0, { r, asked: asked.length })
  M.clearGuard('d-remote')
  asked = []
  r = await dgate('d-remote', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo', interactive: false })
  yes('② 定时任务(interactive:false) → 不拦', r === null && asked.length === 0, { r, asked: asked.length })

  /* ③ pass：小修小补的非核心 scope + 强模型 → 放行、不要求简报、不出卡 */
  setBase()
  M.clearGuard('d-pass')
  asked = []
  r = await dgate('d-pass', 't1', { scope: 'docs/x.md', providerId: 'p', modelId: 'hi' })
  yes('③ 非核心 scope + 强模型 → 信任分 pass 放行（不要求简报、不出卡）', r === null && asked.length === 0, { r, asked: asked.length })

  /* ④ research：核心 scope + 中等模型 → isError 指路 knowledge_brief、不出卡 */
  M.clearGuard('d-research')
  asked = []
  r = await dgate('d-research', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'zz' })
  yes(
    '④ 核心 scope + 中等模型 → 要求先做调研（isError、指路 knowledge_brief、不出卡）',
    r && r.isError === true && asked.length === 0 && String(r.content).includes('knowledge_brief'),
    { isError: r && r.isError, asked: asked.length, content: String(r.content || '').slice(0, 120) }
  )

  /* ⑤ ask / 硬红线：核心 + 弱模型 → 出确认卡；选豁免 → 放行，重试不再拦 */
  M.clearGuard('d-ask')
  asked = []
  reply = ['本次豁免']
  r = await dgate('d-ask', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo' })
  yes('⑤ 核心 + 弱模型（硬红线）→ 出确认卡（问 1 次）', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })
  r = await dgate('d-ask', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo' })
  yes('⑤ 选「本次豁免」后重试同一决策 → 放行、不再弹卡', r === null && asked.length === 1, { r, asked: asked.length })

  /* ⑥ 本任务简报已通过 → 决策直接放行，不重复调研（即便硬红线也放行：已经调研过） */
  M.clearGuard('d-brief')
  asked = []
  M.noteBriefValidated('d-brief', 't1', { tier: 0, query: 'q', reuse: [], rejected: [], selfBuild: '', outOfScope: [], acceptance: [], gaps: [], terms: [], citations: [], pendingReview: [], generatedAt: 1 })
  r = await dgate('d-brief', 't1', { scope: 'main/services/x.ts', providerId: 'p', modelId: 'lo' })
  yes('⑥ 本任务简报已通过 → 决策直接放行（不再要求调研、不出卡）', r === null && asked.length === 0, { r, asked: asked.length })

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
