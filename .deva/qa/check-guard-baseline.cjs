#!/usr/bin/env node
/**
 * 判据：#100 基线对照（`main/services/quality-guard.ts` 的 `isBaselinePath` / `checkWriteGate` 的界面路径分支）。
 *
 * 锁这些事：
 *   1. 路径段匹配不是子串：`apps/desktop/src/renderer/src/x.tsx` 真、`docs/renderer.md` 假、`src/rendererish/a.ts` 假；
 *   2. 配置 `antiHandroll.baselineDirs` 覆盖默认目录表（同一份默认表在 `shared/research-brief.ts`）；
 *   3. 命中界面路径、本轮简报已通过但缺 `compare` → 出确认卡拦下（选「先补简报」→ 回 isError 说缺基线对照）；
 *   4. `compare` 齐、`add` 全是 `inBaseline: true` 或已 `confirmed` → 放行；
 *   5. `inBaseline: false` 未确认 → 逐项问；「确认要加」→ 放行并把 `confirmed: true` 写回简报文件；
 *      「不加了」→ 不放行；
 *   6. 非界面路径不受基线对照约束（同一份已通过简报、无 compare → 放行）。
 *
 * 反向注入（`--break=`）：
 *   - `substring`：`isBaselinePath` 改成子串 `includes` → 判据 1 必红；
 *   - `no-gap`：`baselineGapOf` 恒返回 null（缺 compare 也不拦）→ 判据 3 必红。
 *
 * 用法：`node .deva/qa/check-guard-baseline.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-baseline')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-base-'))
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
          if (BREAK === 'substring') {
            must('  return false\n}\n\n/** 把工具入参里的 `path`', '  return DEFAULT_BASELINE_DIRS.some((d) => norm.includes(d))\n}\n\n/** 把工具入参里的 `path`')
          } else if (BREAK === 'no-gap') {
            must('function baselineGapOf(brief: ResearchBrief): BaselineGap {', 'function baselineGapOf(brief: ResearchBrief): BaselineGap {\n  if (brief) return null')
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

const briefOf = (compare) => ({
  tier: 1,
  query: 'q',
  generatedAt: 1700000000000,
  reuse: [],
  rejected: ['x'],
  selfBuild: '',
  outOfScope: ['x'],
  acceptance: ['x'],
  gaps: [],
  terms: [],
  citations: [],
  pendingReview: [],
  ...(compare ? { compare } : {})
})

async function main() {
  const M = await load()
  const ws = path.join(process.env.DEVA_HOME, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  /* 1. 段匹配不是子串 */
  yes('① apps/.../renderer/src/x.tsx 为真', M.isBaselinePath('apps/desktop/src/renderer/src/x.tsx') === true)
  yes('① docs/renderer.md 为假', M.isBaselinePath('docs/renderer.md') === false)
  yes('① src/rendererish/a.ts 为假', M.isBaselinePath('src/rendererish/a.ts') === false)
  yes('① apps/desktop/src/mobile/x.ts 为真', M.isBaselinePath('apps/desktop/src/mobile/x.ts') === true)
  yes('① main/services/x.ts 为假', M.isBaselinePath('apps/desktop/src/main/services/x.ts') === false)

  /* 2. 配置覆盖目录表 */
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ antiHandroll: { baselineDirs: ['ui'] } }))
  M.reloadConfigFromDisk()
  yes('② 配置 baselineDirs 覆盖：src/ui/a.ts 为真', M.isBaselinePath('src/ui/a.ts') === true)
  yes('② 配置覆盖后 renderer 不再算基线', M.isBaselinePath('apps/desktop/src/renderer/src/x.tsx') === false)
  fs.rmSync(path.join(process.env.DEVA_HOME, 'config.json'))
  M.reloadConfigFromDisk()
  /* #130：本判据锁的是写门「manual 档」的基线对照语义；默认 approval 现在是 assisted（信任分放行），
     这里显式钉成 manual，避免断言变成「assisted 信任分放行」而非「简报已通过后的 compare 校验」。 */
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'config.json'),
    JSON.stringify({ antiHandroll: { level: 'standard', approval: 'manual' } })
  )
  M.reloadConfigFromDisk()

  /* 一个可记录提问的桩 ask */
  let asked = []
  let reply = ['先补简报（推荐）']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const call = (over) =>
    M.checkWriteGate({
      sessionId: 's-base',
      turnId: 't1',
      toolName: 'write_file',
      args: { path: 'apps/desktop/src/renderer/src/x.tsx', content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask,
      ...over
    })

  /* 3. 命中界面路径、简报已通过但缺 compare → 拦 */
  M.clearGuard('s-base')
  M.noteBriefValidated('s-base', 't1', briefOf(undefined))
  asked = []
  reply = ['先补简报（推荐）']
  let r = await call({ turnId: 't1' })
  yes('③ 缺 compare 时出确认卡（问了 1 次）', asked.length === 1, JSON.stringify(asked[0]?.[0]?.question))
  yes('③ 确认卡说清「缺基线对照」', String(asked[0]?.[0]?.question).includes('基线对照'), String(asked[0]?.[0]?.question))
  yes('③ 选「先补简报」→ 回 isError 指路补 compare', r && r.isError === true && r.content.includes('基线对照'), r && r.content)

  /* 6. 非界面路径：同一份无 compare 的简报 → 放行 */
  asked = []
  r = await call({ turnId: 't1', args: { path: 'apps/desktop/src/main/services/a.ts', content: 'x' } })
  yes('⑥ 非界面路径不受基线对照约束（放行）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 4. compare 齐、add 全 inBaseline: true → 放行 */
  M.clearGuard('s-base')
  M.noteBriefValidated('s-base', 't2', briefOf({ baseline: [{ text: '基线做法', ref: 'src/a.ts:1' }], current: ['现状'], add: [{ text: '沿用基线做法', inBaseline: true }] }))
  asked = []
  r = await call({ turnId: 't2' })
  yes('④ compare 齐、add 都在基线里 → 放行（不问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

  /* 5. inBaseline: false 未确认 → 逐项问 */
  const cmpBrief = briefOf({
    baseline: [{ text: '基线做法', ref: 'src/a.ts:1' }],
    current: ['现状'],
    add: [
      { text: '新增做法甲', inBaseline: false },
      { text: '新增做法乙', inBaseline: false }
    ]
  })
  M.clearGuard('s-base')
  M.noteBriefValidated('s-base', 't3', cmpBrief)
  asked = []
  reply = ['确认要加', '确认要加']
  r = await call({ turnId: 't3' })
  yes('⑤ 未确认新增项逐项问（2 项问 2 题）', asked.length === 1 && asked[0].length === 2, JSON.stringify(asked[0]?.map((q) => q.question)))
  yes('⑤ 全部确认 → 放行', r === null, JSON.stringify(r))
  const dir = path.join(process.env.DEVA_HOME, 'data', 'knowledge', 'briefs', 's-base')
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : []
  const saved = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).find((b) => b.compare && b.compare.add.length === 2)
  yes('⑤ confirmed: true 写回简报文件', !!saved && saved.compare.add.every((x) => x.confirmed === true), JSON.stringify(saved && saved.compare.add))

  /* 5b. 用户选「不加了」→ 不放行 */
  M.clearGuard('s-base')
  M.noteBriefValidated('s-base', 't4', briefOf({ baseline: [{ text: '基线做法', ref: 'src/a.ts:1' }], current: ['现状'], add: [{ text: '新增做法丙', inBaseline: false }] }))
  asked = []
  reply = ['不加了']
  r = await call({ turnId: 't4' })
  yes('⑤ 用户选「不加了」→ 不放行、说清哪项没确认', r && r.isError === true && r.content.includes('新增做法丙'), r && r.content)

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
