#!/usr/bin/env node
/**
 * 判据：#100 `exit_plan` 结构化输出校验（`main/services/quality-guard.ts` 的 `validatePlanSections`）。
 *
 * 锁这些事：
 *   1. 四种小标题写法都认：`## 标题`、整行加粗 `**标题**`、编号行 `1. 标题：…`、`【标题】…`；
 *   2. 只有标题没正文算缺段；缺的段名逐个列出、错误文案给推荐标题；
 *   3. 四段齐全 → `missing` 为空；
 *   4. `strict` 档每段正文 ≥ 20 个非空白字符（`minChars: 20`），不够算缺；
 *   5. 登记点核对：`agent-loop.ts` 的 `exit_plan` 处理先调 `validatePlanSections` 再调 `reviewPlan`
 *      （缺段时在 `reviewPlan` 之前就 return，不弹计划卡）。
 *
 * 反向注入（`--break=`）：
 *   - `no-body`：只要标题命中就算有段（不看正文）→ 判据 2 必红；
 *   - `no-strict`：忽略 `minChars` → 判据 4 必红。
 *
 * 用法：`node .deva/qa/check-guard-plan.cjs [--break=<name>]`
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
const OUT = path.join(QA, 'dist', 'guard-plan')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-plan-'))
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
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SVC, 'quality-guard'))}\n`)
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
          if (BREAK === 'no-body') {
            must('    const len = body.replace(/\\s+/g, \'\').length\n', '    const len = 999\n')
          } else if (BREAK === 'no-strict') {
            must('  const minChars = Math.max(1, opts.minChars ?? 1)', '  const minChars = 1')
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

const FOUR = ['复用调研', '否决的替代方案', '验收标准', '不做什么']
const body20 = '这里写了足够长的正文内容用来通过严格档的二十字符门槛要求'

async function main() {
  const M = await load()

  /* 1. 四种标题格式 */
  const md = `## 复用调研\n查过 tools.ts 的 numberedText。\n## 否决的替代方案\n否掉 ajv：不想加依赖。\n## 验收标准\n正常与空输入各一条。\n## 不做什么\n不改手机端。\n`
  yes('① `## 标题` 四段齐 → missing 为空', M.validatePlanSections(md).missing.length === 0, JSON.stringify(M.validatePlanSections(md).missing))

  const bold = `**复用调研**\n查过 tools.ts。\n**否决的替代方案**\n否掉 ajv。\n**验收标准**\n正常一条。\n**不做什么**\n不动手机端。\n`
  yes('① 整行加粗四段齐 → missing 为空', M.validatePlanSections(bold).missing.length === 0, JSON.stringify(M.validatePlanSections(bold).missing))

  const numbered = `1. 复用调研：查过 tools.ts。\n2. 否决的替代方案：否掉 ajv。\n3. 验收标准：正常一条。\n4. 不做什么：不动手机端。\n`
  yes('① 编号行四段齐 → missing 为空', M.validatePlanSections(numbered).missing.length === 0, JSON.stringify(M.validatePlanSections(numbered).missing))

  const bracket = `【复用调研】查过 tools.ts。\n【否决的替代方案】否掉 ajv。\n【验收标准】正常一条。\n【不做什么】不动手机端。\n`
  yes('① `【标题】` 四段齐 → missing 为空', M.validatePlanSections(bracket).missing.length === 0, JSON.stringify(M.validatePlanSections(bracket).missing))

  /* 2. 只有标题没正文算缺 */
  const noBody = `## 复用调研\n## 否决的替代方案\n## 验收标准\n## 不做什么\n`
  const rNoBody = M.validatePlanSections(noBody)
  yes('② 只有标题没正文 → 四段全算缺', rNoBody.missing.length === 4, JSON.stringify(rNoBody.missing))
  yes('② 错误文案给出推荐标题', rNoBody.detail.some((d) => d.includes('## 复用调研')), rNoBody.detail[0])

  /* 缺段逐个列出 */
  const partial = `## 复用调研\n查过 tools.ts。\n## 验收标准\n正常一条。\n`
  const rp = M.validatePlanSections(partial)
  yes('② 缺的段名逐个列出', JSON.stringify(rp.missing) === JSON.stringify(['否决的替代方案', '不做什么']), JSON.stringify(rp.missing))

  /* 3. 全缺（空计划） */
  const re = M.validatePlanSections('')
  yes('③ 空计划 → 四段全缺', re.missing.length === 4, JSON.stringify(re.missing))

  /* 4. strict：每段正文 ≥ 20 个非空白字符 */
  const short = `## 复用调研\n短。\n## 否决的替代方案\n否掉 ajv。\n## 验收标准\n正常一条。\n## 不做什么\n不动手机端。\n`
  yes('④ standard（缺省 minChars=1）：短正文过', M.validatePlanSections(short).missing.length === 0, JSON.stringify(M.validatePlanSections(short).missing))
  const strict = M.validatePlanSections(short, { minChars: 20 })
  yes('④ strict（minChars=20）：正文不足 20 字的段算缺', strict.missing.length === 4, JSON.stringify(strict.missing))
  const long = `## 复用调研\n${body20}\n## 否决的替代方案\n${body20}\n## 验收标准\n${body20}\n## 不做什么\n${body20}\n`
  yes('④ strict：每段 ≥ 20 字 → 过', M.validatePlanSections(long, { minChars: 20 }).missing.length === 0, JSON.stringify(M.validatePlanSections(long, { minChars: 20 }).missing))

  /* 5. agent-loop 的 exit_plan 处理顺序 */
  const loopSrc = stripComments(fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8'))
  const iExit = loopSrc.indexOf('exit_plan: async (tc)')
  const iVal = loopSrc.indexOf('validatePlanSections(', iExit)
  const iReview = loopSrc.indexOf('await reviewPlan(', iExit)
  yes('⑤ exit_plan 处理里 validatePlanSections 在 reviewPlan 之前', iExit >= 0 && iVal > iExit && iReview > iVal, JSON.stringify({ iExit, iVal, iReview }))
  const between = iVal > 0 && iReview > iVal ? loopSrc.slice(iVal, iReview) : ''
  yes('⑤ 缺段时在 reviewPlan 之前就 return（不弹计划卡）', /if \(sec\.missing\.length\)[\s\S]*?return \{[\s\S]*?isError: true/.test(between))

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
