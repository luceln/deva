#!/usr/bin/env node
/**
 * 结项门「先失败后通过」证据链（#209）—— 判据。
 *
 * ## 为什么要有
 *
 * 实测 712 条验收记录里只有 31 条（4.4%）曾经失败过 = 96% 是「先写功能后补测试」。
 * 用户 2026-12-26 拍板测试必须前置，本门把这件事做成**卡上可查的证据**：
 * 结项时至少有一条 `verification` 满足「`history` 里出现过 `result='fail'`、当前 `result='pass'`」。
 *
 * 这条口径有三种死法，都是静默的：
 *
 *   · **放宽过头**：判定恒真（`hit` 永远有值）→ 门等于废掉，本判据 F3/F4/F5 必须变红。
 *   · **文案混成一句**：无先红记录 / 最新回归 fail / 最新还 pending 三种情形说同一句话 →
 *     模型与用户分不清该补哪一步。
 *   · **老卡没豁免**：门上线前就进列的卡拿不到先红记录，只能永远结不了项或造假。
 *
 * ## 断言
 *
 *  F1  分界常量 = 本门上线时刻（2026-12-27T00:00:00+08:00）
 *  F2  正常：history 有 fail、当前 pass → 不报 `fail-first`，closeoutGate 整体 ok:true
 *  F3  空：首次即 pass（history 为空）→ 报，文案含「没有先失败的运行记录」且 fix 说清怎么补
 *  F4  错（回归）：曾 fail、最新又 fail → 报，文案与 F3 可区分
 *  F5  错（没跑完）：曾 fail、最新 pending → 报，文案是第三种（与 F3 / F4 都不同）
 *  F6  重复：同一用例连跑两次 pass（history 两条 pass）→ 仍报，且与 F3 同口径
 *  F7  重复：fail 连写两次（history 两条 fail）→ 通过，fail-first 缺口不重复计
 *  F8  老卡豁免：enteredColumnAt 在分界之前 → 不因缺先红记录被拒
 *  F9  新卡边界：enteredColumnAt 恰好等于分界 → 算新卡，仍要被拦
 *  F10 只豁免这一条：老卡缺 acceptance 推进「实现中」照样被拦（决策 5582391b 不放宽）
 *  F11 一条验收都没有 → 只报既有 verification 缺口，不重复报 fail-first
 *  F12 弱档：3 条验收里只有 1 条先红 → 通过
 *  F13 长：30 条 acceptance + 40 条 verification（20 条各带 5 条 history）→ 判定 < 50ms
 *  F14 缺口三件套成对：label / detail / fix 都非空（缺口 + 补法）
 *
 * ## 反向注入
 *
 *   `--break=fail-first-always-true`  判定恒真 → F3 / F4 / F5 / F6 / F9 / F11 变红
 *   `--break=exempt-all`              老卡豁免恒真 → F9 变红
 *
 * 用法：`node .deva/qa/check-board-fail-first.cjs`（退出码 0 = 全过）
 */
'use strict'
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'board-fail-first')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fails.push(name)
    console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}

/** 统一 LF 再比：源码是 CRLF，多行锚点直接用 \n 匹配会假报「锚点过期」。 */
function mustReplace(src, from, to, label) {
  const lf = (s) => s.replace(/\r\n/g, '\n')
  if (!lf(src).includes(lf(from))) throw new Error(`--break=${BREAK} 的锚点已不在源码里（${label}）`)
  return lf(src).replace(lf(from), lf(to))
}

function breakPatch(src) {
  if (BREAK === 'fail-first-always-true') {
    return mustReplace(
      src,
      '  const hit = list.find((v) => everFailed(v) && v.result === \'pass\')',
      '  const hit = list[0]',
      '先失败后通过判定'
    )
  }
  if (BREAK === 'exempt-all') {
    return mustReplace(
      src,
      'export function failFirstExempt(card: BoardCard): boolean {\n',
      'export function failFirstExempt(card: BoardCard): boolean {\n  if (true) return true\n',
      '老卡豁免'
    )
  }
  throw new Error(`未知的 --break：${BREAK}`)
}

async function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    `export { closeoutItemGaps, closeoutGate, evaluateGate, FAIL_FIRST_SINCE, failFirstVerdict, failFirstExempt } from ${JSON.stringify(
      path.join(SRC, 'shared', 'board-gates.ts')
    )}\n`
  )
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  const plugins = BREAK
    ? [
        {
          name: 'break',
          setup(b) {
            b.onLoad({ filter: /[\\/]shared[\\/]board-gates\.ts$/ }, (a) => {
              const src = breakPatch(fs.readFileSync(a.path, 'utf8'))
              return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
            })
          }
        }
      ]
    : []
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

async function main() {
  const api = require(await buildBundle())
  const SINCE = api.FAIL_FIRST_SINCE
  const DAY = 24 * 60 * 60 * 1000
  /* 新卡 / 老卡都以分界常量推出来，判据本身不另抄日期。 */
  const FRESH = SINCE + DAY
  const LEGACY = SINCE - 10 * DAY

  const base = (over) => ({
    id: 'c1',
    seq: 1,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    title: '一张卡',
    createdAt: FRESH,
    updatedAt: FRESH,
    enteredColumnAt: FRESH,
    projectId: 'p-ff',
    creator: { id: 'user', name: '用户' },
    decisions: [{ id: 'd1', conclusion: '取舍', status: 'confirmed', at: FRESH }],
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        history: [{ result: 'fail', at: FRESH - 1000 }]
      }
    ],
    commits: [{ id: 'k1', sha: 'abc1234', message: 'm', at: FRESH }],
    features: [{ id: 'f1', text: '做的事', status: 'done' }],
    milestones: [
      { id: 'm1', stage: 'build', title: '实现', at: FRESH },
      { id: 'm2', stage: 'cr', title: '代码审查', at: FRESH },
      { id: 'm3', stage: 'verify', title: '验收', detail: '通过', at: FRESH }
    ],
    ...over
  })
  const gaps = (card) => api.closeoutItemGaps(card)
  const keys = (card) => gaps(card).map((g) => g.key)
  const ffOf = (card) => gaps(card).find((g) => g.key === 'fail-first')
  /** 一条「首次即 pass、从没失败过」的验收（96% 的那种形态）。 */
  const onlyPass = (at) => [
    { id: 'v1', title: '验的东西', category: 'positive', result: 'pass', createdAt: at }
  ]

  // F1 分界常量 = 本门上线时刻
  ok(
    SINCE === Date.parse('2026-12-27T00:00:00+08:00') && !Number.isNaN(SINCE),
    'F1 分界常量是 #209 门上线时刻（2026-12-27T00:00:00+08:00）',
    SINCE
  )

  // F2 正常：history 有 fail、当前 pass
  const good = base({})
  ok(!keys(good).includes('fail-first'), 'F2 正常：history 有 fail、当前 pass → 不报 fail-first', keys(good))
  ok(
    api.closeoutGate(good, [good]).ok === true,
    'F2b 正常卡 closeoutGate 整体 ok:true（缺口列表为空）',
    api.closeoutGate(good, [good])
  )

  // F3 空：首次即 pass（history 为空）
  const noHistory = base({ verifications: onlyPass(FRESH) })
  const g3 = ffOf(noHistory)
  ok(
    !!g3 && /没有先失败的运行记录/.test(g3.detail ?? ''),
    'F3 空：首次即 pass（history 空）→ 报 fail-first，文案含「没有先失败的运行记录」',
    g3
  )
  ok(
    !!g3 && /board_verify/.test(g3.fix ?? '') && /fail/.test(g3.fix ?? '') && /pass/.test(g3.fix ?? ''),
    'F3b 缺口 fix 说清怎么补（board_verify 先记 fail、实现后记 pass）',
    g3
  )

  // F4 错（回归）：曾 fail、最新又 fail
  const regressed = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'fail',
        createdAt: FRESH,
        history: [{ result: 'fail', at: FRESH - 1000 }]
      }
    ]
  })
  const g4 = ffOf(regressed)
  ok(
    !!g4 && !/没有先失败的运行记录/.test(g4.detail ?? '') && /回归|又/.test(g4.detail ?? ''),
    'F4 错（回归）：曾 fail、最新又 fail → 报，文案与「无先红记录」可区分',
    g4
  )

  // F5 错（没跑完）：曾 fail、最新 pending
  const pending = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pending',
        createdAt: FRESH,
        history: [{ result: 'fail', at: FRESH - 1000 }]
      }
    ]
  })
  const g5 = ffOf(pending)
  ok(
    !!g5 && /pending|待验|没跑完/.test(g5.detail ?? ''),
    'F5 错（pending）：曾 fail、最新还是 pending → 报第三种文案',
    g5
  )
  ok(
    !!g3 && !!g4 && !!g5 && new Set([g3.detail, g4.detail, g5.detail]).size === 3,
    'F5b 三种情形的 detail 各不相同（无先红 / 回归 fail / 还 pending）',
    [g3 && g3.detail, g4 && g4.detail, g5 && g5.detail]
  )

  // F6 重复：同一用例连跑两次 pass（history 两条 pass）→ 仍报，口径同 F3
  const twoPass = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        history: [
          { result: 'pass', at: FRESH - 2000 },
          { result: 'pass', at: FRESH - 1000 }
        ]
      }
    ]
  })
  const g6 = ffOf(twoPass)
  ok(
    !!g6 && /没有先失败的运行记录/.test(g6.detail ?? ''),
    'F6 重复：连跑两次 pass（history 无 fail）→ 仍报，与首次即 pass 同口径',
    g6
  )

  // F7 重复：fail 写两次（history 两条 fail）→ 通过，且不重复计数
  const twoFail = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        history: [
          { result: 'fail', at: FRESH - 2000 },
          { result: 'fail', at: FRESH - 1000 }
        ]
      }
    ]
  })
  ok(
    gaps(twoFail).filter((g) => g.key === 'fail-first').length === 0,
    'F7 重复：fail 写两次 + 当前 pass → 通过，fail-first 缺口不重复计',
    keys(twoFail)
  )

  // F8 老卡豁免：enteredColumnAt 在分界之前
  const legacy = base({ enteredColumnAt: LEGACY, createdAt: LEGACY, verifications: onlyPass(LEGACY) })
  ok(
    !keys(legacy).includes('fail-first'),
    'F8 老卡豁免：enteredColumnAt 在门前 → 不因缺先红记录被拒',
    keys(legacy)
  )
  ok(api.failFirstExempt(legacy) === true && api.failFirstExempt(good) === false, 'F8b 豁免判定本身：老卡 true、新卡 false')

  // F9 新卡边界：enteredColumnAt 恰好等于分界
  const boundary = base({ enteredColumnAt: SINCE, createdAt: SINCE, verifications: onlyPass(SINCE) })
  ok(keys(boundary).includes('fail-first'), 'F9 新卡边界：enteredColumnAt 恰等于分界 → 算新卡，仍被拦', keys(boundary))

  // F10 只豁免「先失败后通过」这一条：老卡缺 acceptance 推进 building 照样被拦（决策 5582391b）
  const legacyNoAcc = base({
    column: 'planned',
    createdAt: LEGACY,
    updatedAt: LEGACY,
    enteredColumnAt: LEGACY,
    acceptance: [],
    verifications: []
  })
  const gate = api.evaluateGate(legacyNoAcc, 'building')
  ok(
    gate.ok === false && gate.missing.some((m) => /验收标准为空/.test(m)),
    'F10 老卡缺 acceptance 推进「实现中」仍被拦（不顺手放宽 5582391b）',
    gate
  )

  // F11 一条验收都没有 → 只报既有 verification 缺口，不重复报 fail-first
  const noVerify = base({ verifications: [] })
  ok(
    keys(noVerify).includes('verification') && !keys(noVerify).includes('fail-first'),
    'F11 没有验收时只报既有 verification 缺口，不重复报 fail-first',
    keys(noVerify)
  )

  // F12 弱档：3 条验收里只有 1 条先红 → 通过
  const weak = base({
    verifications: [
      {
        id: 'v1',
        title: '先红的那条',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        history: [{ result: 'fail', at: FRESH - 1000 }]
      },
      { id: 'v2', title: '一次就过的一条', category: 'positive', result: 'pass', createdAt: FRESH },
      { id: 'v3', title: '一次就过的另一条', category: 'negative', result: 'pass', createdAt: FRESH }
    ]
  })
  ok(
    !keys(weak).includes('fail-first'),
    'F12 弱档：至少一条先失败后通过即可（其余一次过不拦）',
    keys(weak)
  )

  // F13 长：30 条 acceptance + 40 条 verification（20 条各带 5 条 history）→ < 50ms
  const big = base({
    acceptance: Array.from({ length: 30 }, (_, i) => `验收标准第 ${i + 1} 条：正常路径可判定`),
    verifications: Array.from({ length: 40 }, (_, i) => ({
      id: `v${i}`,
      title: `用例 ${i + 1}`,
      category: 'positive',
      result: 'pass',
      createdAt: FRESH,
      ...(i < 20
        ? {
            history: [
              { result: 'fail', at: FRESH - 5000 },
              { result: 'pass', at: FRESH - 4000 },
              { result: 'fail', at: FRESH - 3000 },
              { result: 'fail', at: FRESH - 2000 },
              { result: 'fail', at: FRESH - 1000 }
            ]
          }
        : {})
    }))
  })
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < 20; i++) api.closeoutItemGaps(big)
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 20
  ok(ms < 50, `F13 长：30 条 acceptance + 40 条 verification（20 条各带 5 条 history）→ 单次判定 ${ms.toFixed(2)}ms < 50ms`)

  // F14 缺口三件套成对
  const g14 = g3
  ok(
    !!g14 && !!g14.label && !!g14.detail && !!g14.fix && g14.label.includes('先失败'),
    'F14 缺口 + 补法成对（label / detail / fix 都非空且 label 说清是哪一条）',
    g14
  )

  console.log('')
  console.log(`${pass} PASS / ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
