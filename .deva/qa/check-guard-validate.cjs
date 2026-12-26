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
 *   6. `terms` 里 `coined: true` 且本轮没问过用户 → 报错（#151 返修：该条补齐了四要素，断言看 message 里的
 *      「自造词」，不被四要素遮蔽）；本轮问过用户 → 通过（自造词免可核 `sourceRef`）；
 *   7. 全部补齐后 `ok: true`；
 *   8. （#151）`restatement` 空 / `externalAcceptance` 空或有空白项 / 术语缺 `plain`·`quote`·`askFor`·`sourceRef` /
 *      `sourceRef` 不可核（没抓过的网址、越界行号） / `clarifications` 非空但本轮没问过 → 各报对应 issue；
 *      补齐或 `askedThisTurn: true` → 通过；`clarifications` 空数组不要求问过；
 *   9. （#151）`light` 档也要求 `restatement` + `externalAcceptance`；`none` 档不要求；`clarifications` 只在 `full` 查
 *      （`light` 档非空且本轮没问过也放行）。
 *
 * 反向注入（`--break=`）：
 *   - `no-ref-check`：`checkRef` 恒返回 null（不核引用）→ 判据 2 必红；
 *   - `no-confirm`：不看 `confirmed`（基线没有的新增项直接过）→ 判据 5 必红；
 *   - `no-asked`：不看 `askedThisTurn`（只关 selfBuild 那条）→ 判据 3 必红。
 *
 * #151 追加（restatement / terms 四要素 / 可核 sourceRef / clarifications 须问过）：
 *   - `no-restatement`：`checkRestatement` 恒不报 → 判据 ⑧ restatement / ⑨ light 缺 restatement 必红；
 *   - `no-source-ref-check`：`terms[*].sourceRef` 不调 `checkRef` → 判据 ⑧ 两条 sourceRef 不可核必红；
 *   - `no-clarif-asked`：`clarifications` 不看 `askedThisTurn` → 判据 ⑧ clarifications 未问过必红；
 *   - `coined-needs-sourceref`（返修）：自造词也要 `sourceRef` → 判据 ⑥ 自造词问过即通过 必红；
 *   - `no-coined-asked`（返修）：自造词不看 `askedThisTurn` → 判据 ⑥ 自造词未经确认必红；
 *   - `clarif-in-light`（返修）：把 `clarifications` 须问过的规则也塞进 light 档 → 判据 ⑨「light 档 clarifications 非空且
 *     本轮没问过仍通过」必红（钉住 light 有意不查 clarifications，不被顺手搬进去）。
 *   - `no-empty-baseline-escape`：空基线不再按 light 放行 → 判据 ⑩ 两条放行断言必红（钉住 #205/#207 的空基线死路修复）。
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
            must('  if (typeof brief.selfBuild === \'string\' && brief.selfBuild.trim() && !opts.askedThisTurn) {', '  if (false) {')
          } else if (BREAK === 'no-restatement') {
            must("  if (typeof brief.restatement !== 'string' || !brief.restatement.trim()) {", '  if (false) {')
          } else if (BREAK === 'no-source-ref-check') {
            must("        const bad = checkRef(sourceRef, prov, opts.root)\n        if (bad) add(`terms[${i}]`, `terms[${i}] 的 sourceRef \\`${sourceRef}\\`：${bad}`)", '        void sourceRef')
          } else if (BREAK === 'no-clarif-asked') {
            must('    if (!opts.askedThisTurn) {\n      add(\'clarifications\'', '    if (false) {\n      add(\'clarifications\'')
          } else if (BREAK === 'coined-needs-sourceref') {
            must('      if (coined) return\n', '')
          } else if (BREAK === 'no-coined-asked') {
            must('      if (coined && !opts.askedThisTurn) {', '      if (false) {')
          } else if (BREAK === 'clarif-in-light') {
            must(
              '    checkRestatement(brief, add)\n    checkExternalAcceptance(brief, add)\n    return { ok: issues.length === 0, issues }',
              "    checkRestatement(brief, add)\n    checkExternalAcceptance(brief, add)\n    if (Array.isArray(brief.clarifications) && brief.clarifications.length > 0 && !opts.askedThisTurn) add('clarifications', 'light 也查 clarifications')\n    return { ok: issues.length === 0, issues }"
            )
          } else if (BREAK === 'no-empty-baseline-escape') {
            /* 回退缺陷：空基线不再按 light 放行（又把「改界面 + 本机无基线」变回死路）→ ⑩ 两条放行断言必红。 */
            must(
              "    if (hasVerifiableReuse || brief.compare.noBaseline === true) intensity = 'light'",
              "    if (false) intensity = 'light'"
            )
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
    restatement: '按上下文简报（context brief）的做法：先读盘上原文再合并，冲突时不写盘',
    externalAcceptance: ['运行 node .deva/qa/check-guard-validate.cjs 全绿'],
    clarifications: [],
    gaps: [],
    terms: [
      {
        term: '上下文简报（context brief）',
        source: '本仓 notes/implemented',
        plain: '把一次检索到的可复用实现与缺口整理成一份结构化摘要',
        quote: '上下文简报',
        sourceRef: 'src/widget.ts:1',
        askFor: '让 agent 在写代码前先给出可复用的实现与引用'
      }
    ],
    citations: [],
    pendingReview: []
  }
  const full = { ...base }

  /* 7. 补齐后 ok */
  const rOk = M.validateBrief(full, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑦ 补齐后 ok: true', rOk.ok === true, JSON.stringify(rOk.issues))

  /* 8. #151：restatement / externalAcceptance / terms 四要素 / sourceRef 可核 / clarifications 须问过 */
  const rNoRestate = M.validateBrief({ ...full, restatement: '  ' }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ restatement 为空 → 报 restatement', fieldsOf(rNoRestate).includes('restatement'), msgOf(rNoRestate, 'restatement'))
  const rNoExt = M.validateBrief({ ...full, externalAcceptance: [] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ externalAcceptance 为空 → 报 externalAcceptance', fieldsOf(rNoExt).includes('externalAcceptance'), msgOf(rNoExt, 'externalAcceptance'))
  const rExtBlank = M.validateBrief({ ...full, externalAcceptance: ['运行测试', '   '] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ externalAcceptance 有一条空白 → 报 externalAcceptance[1]', fieldsOf(rExtBlank).includes('externalAcceptance[1]'), JSON.stringify(fieldsOf(rExtBlank)))
  for (const [key, label] of [['plain', 'plain'], ['quote', 'quote'], ['askFor', 'askFor']]) {
    const rMissing = M.validateBrief(
      { ...full, terms: [{ ...full.terms[0], [key]: '' }] },
      prov,
      { uiTask: false, askedThisTurn: false, root: ws }
    )
    yes(`⑧ 术语缺 ${label} → 报 terms[0]`, fieldsOf(rMissing).includes('terms[0]') && msgOf(rMissing, 'terms[0]').includes(label), msgOf(rMissing, 'terms[0]'))
  }
  const rNoSrcRef = M.validateBrief({ ...full, terms: [{ ...full.terms[0], sourceRef: '' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ 术语缺 sourceRef → 报 terms[0]', msgOf(rNoSrcRef, 'terms[0]').includes('sourceRef'), msgOf(rNoSrcRef, 'terms[0]'))
  const rBadSrcRef = M.validateBrief({ ...full, terms: [{ ...full.terms[0], sourceRef: 'https://example.com/never-fetched' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ sourceRef 是本会话没抓过的网址 → 报 terms[0] 不可核', msgOf(rBadSrcRef, 'terms[0]').includes('sourceRef') && msgOf(rBadSrcRef, 'terms[0]').includes('没抓取过'), msgOf(rBadSrcRef, 'terms[0]'))
  const rBadSrcFile = M.validateBrief({ ...full, terms: [{ ...full.terms[0], sourceRef: 'src/widget.ts:99' }] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ sourceRef 行号越界 → 报 terms[0] 不可核', msgOf(rBadSrcFile, 'terms[0]').includes('行号越界'), msgOf(rBadSrcFile, 'terms[0]'))
  const rClarNoAsk = M.validateBrief(
    { ...full, clarifications: [{ question: '改卡面还是详情页？', chosen: '详情页' }] },
    prov,
    { uiTask: false, askedThisTurn: false, root: ws }
  )
  yes('⑧ clarifications 非空但本轮没问过 → 报 clarifications', fieldsOf(rClarNoAsk).includes('clarifications'), msgOf(rClarNoAsk, 'clarifications'))
  const rClarAsked = M.validateBrief(
    { ...full, clarifications: [{ question: '改卡面还是详情页？', chosen: '详情页' }] },
    prov,
    { uiTask: false, askedThisTurn: true, root: ws }
  )
  yes('⑧ clarifications 非空且本轮问过 → 通过', rClarAsked.ok === true, JSON.stringify(rClarAsked.issues))
  const rClarBad = M.validateBrief({ ...full, clarifications: [{ question: '改哪里？', chosen: '' }] }, prov, { uiTask: false, askedThisTurn: true, root: ws })
  yes('⑧ clarifications 缺 chosen → 报 clarifications[0]', fieldsOf(rClarBad).includes('clarifications[0]'), msgOf(rClarBad, 'clarifications[0]'))
  const rClarEmpty = M.validateBrief({ ...full, clarifications: [] }, prov, { uiTask: false, askedThisTurn: false, root: ws })
  yes('⑧ clarifications 空数组且没问过 → 不报', rClarEmpty.ok === true, JSON.stringify(rClarEmpty.issues))

  /* 9. #151：light 档也要求 restatement + externalAcceptance */
  const lightBase = {
    tier: 1,
    query: 'widget',
    generatedAt: 1700000000000,
    reuse: [],
    rejected: ['不复用现成库：它是同步 API，这里要异步'],
    selfBuild: '',
    outOfScope: [],
    acceptance: ['正常：空输入不崩'],
    gaps: [],
    terms: [],
    citations: [],
    pendingReview: []
  }
  const lightMissing = M.validateBrief(lightBase, [], { uiTask: false, askedThisTurn: false, root: ws, intensity: 'light' })
  yes(
    '⑨ light 缺 restatement / externalAcceptance → 两项都报（rejected / acceptance 过了）',
    !fieldsOf(lightMissing).includes('rejected') && !fieldsOf(lightMissing).includes('acceptance') && fieldsOf(lightMissing).includes('restatement') && fieldsOf(lightMissing).includes('externalAcceptance'),
    JSON.stringify(fieldsOf(lightMissing))
  )
  const lightOk = M.validateBrief(
    { ...lightBase, restatement: '用术语重写后的需求', externalAcceptance: ['跑 node .deva/qa/check-guard-validate.cjs'] },
    [],
    { uiTask: false, askedThisTurn: false, root: ws, intensity: 'light' }
  )
  yes('⑨ light 补齐 restatement + externalAcceptance → 通过', lightOk.ok === true, JSON.stringify(lightOk.issues))
  /* light 档**有意**不查 clarifications（只在 full 查，见 `brief-validate.ts` light 分支注释）：
     非空但本轮没问过也放行。防「把 full 档的 clarifications 规则误搬进 light」的回归
     （反向注入 `clarif-in-light` 把该规则塞进 light 分支 → 这条必红）。 */
  const lightClar = M.validateBrief(
    { ...lightBase, restatement: 'x', externalAcceptance: ['y'], clarifications: [{ question: 'q', chosen: 'c' }] },
    [],
    { uiTask: false, askedThisTurn: false, root: ws, intensity: 'light' }
  )
  yes(
    '⑨ light 档 clarifications 非空且本轮没问过 → 仍通过（clarifications 只在 full 查）',
    lightClar.ok === true,
    JSON.stringify(lightClar.issues)
  )
  const lightBlankExt = M.validateBrief(
    { ...lightBase, restatement: 'x', externalAcceptance: ['  '] },
    [],
    { uiTask: false, askedThisTurn: false, root: ws, intensity: 'light' }
  )
  yes(
    '⑨ light externalAcceptance 只有空白 → 报 externalAcceptance[0]',
    fieldsOf(lightBlankExt).some((f) => f.startsWith('externalAcceptance')),
    JSON.stringify(fieldsOf(lightBlankExt))
  )
  const noneSkip = M.validateBrief(lightBase, [], { uiTask: false, askedThisTurn: false, root: ws, intensity: 'none' })
  yes('⑨ none 档不要求 restatement / externalAcceptance（trivial 空壳能过）', noneSkip.ok === true, JSON.stringify(noneSkip.issues))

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

  /* ⑩ 空基线兜底（#205 / #207）：full + uiTask 但本机无基线时不再硬失败 */
  const cmpEmpty = { baseline: [], current: ['现状一行'], add: [{ text: '新增做法', inBaseline: true }] }
  const rEmptyNoEvidence = M.validateBrief(
    { ...full, reuse: [{ text: 'x', ref: 'src/widget.ts:99' }], compare: cmpEmpty },
    prov,
    { uiTask: true, askedThisTurn: false, root: ws }
  )
  yes(
    '⑩ uiTask + 空基线 + 无可核 reuse → 仍报 compare.baseline',
    fieldsOf(rEmptyNoEvidence).includes('compare.baseline'),
    JSON.stringify(fieldsOf(rEmptyNoEvidence))
  )
  const rEmptyEvidence = M.validateBrief({ ...full, compare: cmpEmpty }, prov, { uiTask: true, askedThisTurn: false, root: ws })
  yes('⑩ uiTask + 空基线 + 可核 reuse 证据 → 按 light 放行（不报 compare.baseline）', rEmptyEvidence.ok === true, JSON.stringify(rEmptyEvidence.issues))
  const rEmptyDeclared = M.validateBrief(
    { ...full, reuse: [{ text: 'x', ref: 'src/widget.ts:99' }], compare: { ...cmpEmpty, noBaseline: true } },
    prov,
    { uiTask: true, askedThisTurn: false, root: ws }
  )
  yes('⑩ uiTask + 空基线 + 显式 noBaseline 声明 → 放行（即便 reuse 不可核）', rEmptyDeclared.ok === true, JSON.stringify(rEmptyDeclared.issues))
  /* 有基线时仍走 full、逐条核引用（不放成摆设）：baseline 引用越界 → 报错 */
  const rBaselineOob = M.validateBrief(
    { ...full, compare: { baseline: [{ text: 'x', ref: 'src/widget.ts:99' }], current: ['x'], add: [{ text: 'y', inBaseline: true }] } },
    prov,
    { uiTask: true, askedThisTurn: false, root: ws }
  )
  yes('⑩ 有基线但引用越界 → 仍报 compare.baseline[0]（有基线不放成摆设）', fieldsOf(rBaselineOob).includes('compare.baseline[0]'), JSON.stringify(fieldsOf(rBaselineOob)))

  /* 6. 自造词须用户确认（#151 返修：补齐四要素，让这条只剩自造词规则可失败；断言看 message 里的「自造词」） */
  const rCoined = M.validateBrief(
    {
      ...full,
      terms: [{ term: '写前门', source: '自造', coined: true, plain: '写文件前的拦截门', quote: '写前门', askFor: '让 agent 先补简报再写' }]
    },
    prov,
    { uiTask: false, askedThisTurn: false, root: ws }
  )
  yes('⑥ 自造词未经用户确认 → 报错', fieldsOf(rCoined).includes('terms[0]') && msgOf(rCoined, 'terms[0]').includes('自造词'), msgOf(rCoined, 'terms[0]'))
  const rCoinedAsked = M.validateBrief(
    {
      ...full,
      terms: [{ term: '写前门', source: '自造', coined: true, plain: '写文件前的拦截门', quote: '写前门', askFor: '让 agent 先补简报再写' }]
    },
    prov,
    { uiTask: false, askedThisTurn: true, root: ws }
  )
  yes('⑥ 自造词本轮问过用户 → 通过（自造词免可核 sourceRef，见 ⑧）', rCoinedAsked.ok === true, JSON.stringify(rCoinedAsked.issues))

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
