#!/usr/bin/env node
/**
 * 判据：#100 上下文简报校验器（`main/services/brief-validate.ts` 的 `validateBrief`）。
 *
 * 锁这些事：
 *   1. `buildBrief` 原样产出的空简报校验失败，并逐条列出 `rejected` / `outOfScope` / `acceptance` / `terms` 缺；
 *   2. 引用核验：不存在的文件、越界行号、本会话没抓过的网址各报对应 issue；读过的那一行才认；
 *   3. `selfBuild` 非空且 `askedThisTurn: false` 报错；`askedThisTurn: true` 时不报；
 *   4. `uiTask: true` 且无 `compare` 报错；
 *   5. `compare.add` 有 `inBaseline: false` 未确认报错，`confirmed: true` 时过；
 *   6. `terms` 里 `coined: true` 且本轮没问过用户 → 报错；
 *   7. 全部补齐后 `ok: true`。
 *
 * 反向注入（`--break=`）：
 *   - `no-ref-check`：`checkRef` 恒返回 null（不核引用）→ 判据 2 必红；
 *   - `no-confirm`：不看 `confirmed`（基线没有的新增项直接过）→ 判据 5 必红；
 *   - `no-asked`：不看 `askedThisTurn` → 判据 3 必红。
 *
 * 用法：`node .deva/qa/check-guard-validate.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-validate')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-validate-'))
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
const fieldsOf = (r) => r.issues.map((x) => x.field)
const msgOf = (r, field) => (r.issues.find((x) => x.field === field) || {}).message || ''

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SVC, 'brief-validate'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'brief-provenance'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'research-brief'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /brief-validate\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-ref-check') {
            must('export function checkRef(ref: string, prov: ProvEntry[], root: string | null): string | null {', 'export function checkRef(ref: string, prov: ProvEntry[], root: string | null): string | null {\n  return null')
          } else if (BREAK === 'no-confirm') {
            must("if (item.inBaseline === false && item.confirmed !== true) {", 'if (false) {')
          } else if (BREAK === 'no-asked') {
            must("} else if (brief.selfBuild.trim() && !opts.askedThisTurn) {", '} else if (false) {')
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

async function main() {
  const M = await load()
  const ws = path.join(process.env.DEVA_HOME, 'ws')
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
  fs.writeFileSync(path.join(ws, 'src', 'widget.ts'), 'export const widget = "缓存逻辑"\nexport const b = 1\nexport const c = 2\n')

  const S = 'sess-validate'
  /* 本会话读过 src/widget.ts 第 1–3 行（模拟 read_file 成功返回）。 */
  M.noteProvenance(S, 'read_file', { path: 'src/widget.ts' }, { content: '     1\ta\n     2\tb\n     3\tc' }, ws)
  const prov = M.getProvenance(S)

  /* 1. 生成器原样产出的空简报 */
  const built = await M.buildBrief({ query: 'widget', root: ws, trivial: false })
  const empty = built.brief
  const r1 = M.validateBrief(empty, [], { uiTask: false, askedThisTurn: false, root: ws })
  const f1 = fieldsOf(r1)
  yes('① 空简报校验失败', r1.ok === false, `issues=${r1.issues.length}`)
  yes('① 逐条列出 rejected / outOfScope / acceptance / terms 缺', ['rejected', 'outOfScope', 'acceptance', 'terms'].every((k) => f1.includes(k)), JSON.stringify([...new Set(f1)]))

  const base = {
    tier: 1,
    query: 'widget',
    generatedAt: 1700000000000,
    reuse: [{ text: '仓内已有 widget 实现', ref: 'src/widget.ts:1' }],
    rejected: ['不复用现成库：它是同步 API，这里要异步'],
    selfBuild: '',
    outOfScope: ['不改手机端'],
    acceptance: ['正常：空输入不崩'],
    gaps: [],
    terms: [{ term: '上下文简报（context brief）', source: '本仓 notes/implemented' }],
    citations: [],
    pendingReview: []
  }
  const full = { ...base }

  /* 7. 补齐后 ok */
  const rOk = M.validateBrief(full, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑦ 补齐后 ok: true', rOk.ok === true, JSON.stringify(rOk.issues))

  /* 2. 引用核验 */
  const rMissing = M.validateBrief({ ...full, reuse: [{ text: 'x', ref: 'src/missing.ts:1' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('② 不存在的文件报「文件不存在」', msgOf(rMissing, 'reuse[0]').includes('文件不存在'), msgOf(rMissing, 'reuse[0]'))
  const rOob = M.validateBrief({ ...full, reuse: [{ text: 'x', ref: 'src/widget.ts:99' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('② 越界行号报「行号越界」', msgOf(rOob, 'reuse[0]').includes('行号越界'), msgOf(rOob, 'reuse[0]'))
  const rUnread = M.validateBrief({ ...full, reuse: [{ text: 'x', ref: 'src/widget.ts:1' }] }, [], { uiTask: false, askedThisTurn: false, root: ws })
  yes('② 文件在但本会话没读过 → 报「没读过这一行」', msgOf(rUnread, 'reuse[0]').includes('没读过'), msgOf(rUnread, 'reuse[0]'))
  const rUrl = M.validateBrief({ ...full, reuse: [{ text: 'x', ref: 'https://example.com/nope' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('② 没抓过的网址报「没抓取过」', msgOf(rUrl, 'reuse[0]').includes('没抓取过'), msgOf(rUrl, 'reuse[0]'))
  const rUnreadLine = M.validateBrief(
    { ...full, reuse: [{ text: 'x', ref: 'src/widget.ts:1' }] },
    [{ kind: 'path', path: path.join(ws, 'src', 'widget.ts'), start: 2, end: 3, source: 'read_file' }],
    { uiTask: false, askedThisTurn: false, root: ws }
  )
  yes('② 读过的区间不含该行 → 报「没读过这一行」', msgOf(rUnreadLine, 'reuse[0]').includes('没读过'), msgOf(rUnreadLine, 'reuse[0]'))

  /* 3. selfBuild */
  const rSelf = M.validateBrief({ ...full, selfBuild: '前四类都不行，只能自研' }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('③ selfBuild 非空且本轮没问过用户 → 报错', fieldsOf(rSelf).includes('selfBuild'), msgOf(rSelf, 'selfBuild'))
  const rSelfOk = M.validateBrief({ ...full, selfBuild: '前四类都不行，只能自研' }, prov, { uiTask: false, askedThisTurn: true, root: ws })
  yes('③ 本轮问过用户 → 不报 selfBuild', !fieldsOf(rSelfOk).includes('selfBuild'), JSON.stringify(fieldsOf(rSelfOk)))

  /* 4. uiTask 缺 compare */
  const rUi = M.validateBrief(full, prov, { uiTask: true, askedThisTurn: false, root: ws })
  yes('④ uiTask: true 且无 compare → 报错', fieldsOf(rUi).includes('compare'), msgOf(rUi, 'compare'))

  /* 5. compare.add 未确认 */
  const cmpBase = { baseline: [{ text: '基线做法', ref: 'src/widget.ts:2' }], current: ['现状一行'], add: [{ text: '新增做法', inBaseline: false }] }
  const rAdd = M.validateBrief({ ...full, compare: cmpBase }, prov, { uiTask: true, askedThisTurn: false, root: ws })
  yes('⑤ compare.add 基线没有且未确认 → 报错', fieldsOf(rAdd).includes('compare.add[0]'), msgOf(rAdd, 'compare.add[0]'))
  const rAddOk = M.validateBrief(
    { ...full, compare: { ...cmpBase, add: [{ text: '新增做法', inBaseline: false, confirmed: true }] } },
    prov,
    { uiTask: true, askedThisTurn: false, root: ws }
  )
  yes('⑤ confirmed: true → 过', rAddOk.ok === true, JSON.stringify(rAddOk.issues))

  /* 6. 自造词须用户确认 */
  const rCoined = M.validateBrief(
    { ...full, terms: [{ term: '写前门', source: '自造', coined: true }] },
    prov,
    { uiTask: false, askedThisTurn: false, root: ws }
  )
  yes('⑥ 自造词未经用户确认 → 报错', fieldsOf(rCoined).includes('terms[0]'), msgOf(rCoined, 'terms[0]'))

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
