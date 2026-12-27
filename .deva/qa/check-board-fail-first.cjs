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
 *  F8b 豁免判定本身：老卡 true、新卡 false
 *  F8c 老数据缺 enteredColumnAt：只给 createdAt（门前）→ 仍豁免（回退 createdAt 的那一支）
 *  F9  新卡边界：enteredColumnAt 恰好等于分界 → 算新卡，仍要被拦
 *  F9b 新卡缺 enteredColumnAt：只给 createdAt（门后）→ 仍算新卡、照报（回退不能变成恒豁免）
 *  F10 只豁免这一条：老卡缺 acceptance 推进「实现中」照样被拦（决策 5582391b 不放宽）
 *  F11 一条验收都没有 → 只报既有 verification 缺口，不重复报 fail-first
 *      （走 `failFirstVerdict` 的 `total === 0` 早退分支，**不受下面两处注入影响**）
 *  F12 弱档：3 条验收里只有 1 条先红 → 通过
 *  F13 长：30 条 acceptance + 40 条 verification（20 条各带 5 条 history）→ 判定 < 50ms
 *  F14 缺口三件套成对：label / detail / fix 都非空（缺口 + 补法）
 *  F15 黏性标记 `everFailed`：1 条 fail + 21 条 pass（fail 已被 history 的 `slice(-20)` 滚掉）→ 仍 ok
 *  F15b 对照：同一条 history 不带 `everFailed`（老数据）→ 判 no-fail（证明 F15 靠的是黏性标记）
 *  F16  档位开关（#100）：`opts.requireFailFirst === false`（`antiHandroll.level === 'off'`）→ 这条缺口不报、
 *       closeoutGate 也不因它拒；不给 opts（缺省 true）→ 照报（老调用方语义不变）
 *
 * ## 反向注入（`--break` 必须精确打红 BREAK_WANT 里列的那几条，不是「有红就算」）
 *
 *   `--break=fail-first-always-true`  判定恒真 → F3 / F3b / F4 / F5 / F5b / F6 / F9 / F9b / F14 /
 *                                     F15b / F16 变红
 *                                     （F11 不红：走 total===0 早退；F15 不红：黏性标记那条仍判 ok；
 *                                      F15b 红：`hit = list[0]` 让「不带 everFailed 的老数据」也被判 ok，
 *                                      对照那一侧正好掉下来；F9b / F16 红：这两条都断言「该报 fail-first」，
 *                                      判定恒真后缺口不再出现）
 *   `--break=exempt-all`              老卡豁免恒真 → F3 / F3b / F4 / F5 / F5b / F6 / F8b / F9 / F9b /
 *                                      F14 / F15 / F15b / F16 变红（F15 红：state 从 ok 变 exempt；
 *                                      F8b 红：豁免判定本身被改坏；F9b / F16 红：豁免恒真后该报的缺口没了）
 *   `--break=ff-ignores-opts`         档位开关恒真 → F16 必红
 *   `--break=ff-no-fallback`          老数据回退 `createdAt` 改成 `undefined` → F8c 必红
 *                                     （F9b 仍绿：它那一侧本来就不该豁免；两侧一红一绿才说明分支持平）
 *
 * 用法：`node .deva/qa/check-board-fail-first.cjs`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const DIST = path.join(H.QA, 'dist', 'board-fail-first')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/* 反向注入：改的是 esbuild 内存里的源码，锚点不在就抛错（防「锚点失效被读成注入成功」）。 */
const BREAKS = {
  'fail-first-always-true': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [["  const hit = list.find((v) => everFailed(v) && v.result === 'pass')", '  const hit = list[0]']]
  },
  'exempt-all': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [['export function failFirstExempt(card: BoardCard): boolean {\n', 'export function failFirstExempt(card: BoardCard): boolean {\n  if (true) return true\n']]
  },
  'ff-ignores-opts': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    edits: [['  return opts?.requireFailFirst !== false', '  return true']]
  },
  'ff-no-fallback': {
    file: /[\\/]shared[\\/]board-gates\.ts$/,
    /* 老数据缺 enteredColumnAt 时不回退 createdAt（直接当新卡）→ F8c 必红。 */
    edits: [['? card.enteredColumnAt : card.createdAt', '? card.enteredColumnAt : undefined']]
  }
}

/** 该红的断言 id：`finish()` 逐条核对是否真变红（只看退出码分不清「锚点过期」与「断言验到了」）。
 *  每一档都把**实际会红的全部 id** 列全，不只列「主要的几条」——漏列的 id 悄悄变绿时没人会发现。 */
const BREAK_WANT = {
  'fail-first-always-true': ['F3', 'F3b', 'F4', 'F5', 'F5b', 'F6', 'F9', 'F9b', 'F14', 'F15b', 'F16'],
  'exempt-all': ['F3', 'F3b', 'F4', 'F5', 'F5b', 'F6', 'F8b', 'F9', 'F9b', 'F14', 'F15', 'F15b', 'F16'],
  'ff-ignores-opts': ['F16'],
  'ff-no-fallback': ['F8c']
}

async function main() {
  const bundle = await H.buildBundle({
    outDir: DIST,
    entryCode: `export { closeoutItemGaps, closeoutGate, evaluateGate, FAIL_FIRST_SINCE, failFirstVerdict, failFirstExempt } from ${JSON.stringify(
      path.join(H.SRC, 'shared', 'board-gates.ts')
    )}\n`,
    stubs: { electron: fs.readFileSync(H.STUB, 'utf8') },
    BREAK,
    BREAKS
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })

  const api = require(bundle)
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
      /* #214：cr 那条要带 CR 引用（或写明没走 CR），否则缺一条 `milestone-cr` 缺口，
         下面「正常卡 closeoutGate 整体 ok」的断言就不是在验 fail-first 这一条了。 */
      { id: 'm2', stage: 'cr', title: '代码审查', at: FRESH, link: { kind: 'cr', ref: '#123' } },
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
  check(
    'F1',
    '分界常量是 #209 门上线时刻（2026-12-27T00:00:00+08:00）',
    SINCE === Date.parse('2026-12-27T00:00:00+08:00') && !Number.isNaN(SINCE),
    SINCE
  )

  // F2 正常：history 有 fail、当前 pass
  const good = base({})
  check('F2', '正常：history 有 fail、当前 pass → 不报 fail-first', !keys(good).includes('fail-first'), keys(good))
  check(
    'F2b',
    '正常卡 closeoutGate 整体 ok:true（缺口列表为空）',
    api.closeoutGate(good, [good]).ok === true,
    api.closeoutGate(good, [good])
  )

  // F3 空：首次即 pass（history 为空）
  const noHistory = base({ verifications: onlyPass(FRESH) })
  const g3 = ffOf(noHistory)
  check(
    'F3',
    '空：首次即 pass（history 空）→ 报 fail-first，文案含「没有先失败的运行记录」',
    !!g3 && /没有先失败的运行记录/.test(g3.detail ?? ''),
    g3
  )
  check(
    'F3b',
    '缺口 fix 说清怎么补（board_verify 先记 fail、实现后记 pass）',
    !!g3 && /board_verify/.test(g3.fix ?? '') && /fail/.test(g3.fix ?? '') && /pass/.test(g3.fix ?? ''),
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
  check(
    'F4',
    '错（回归）：曾 fail、最新又 fail → 报，文案与「无先红记录」可区分',
    !!g4 && !/没有先失败的运行记录/.test(g4.detail ?? '') && /回归|又/.test(g4.detail ?? ''),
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
  check('F5', '错（pending）：曾 fail、最新还是 pending → 报第三种文案', !!g5 && /pending|待验|没跑完/.test(g5.detail ?? ''), g5)
  check(
    'F5b',
    '三种情形的 detail 各不相同（无先红 / 回归 fail / 还 pending）',
    !!g3 && !!g4 && !!g5 && new Set([g3.detail, g4.detail, g5.detail]).size === 3,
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
  check(
    'F6',
    '重复：连跑两次 pass（history 无 fail）→ 仍报，与首次即 pass 同口径',
    !!g6 && /没有先失败的运行记录/.test(g6.detail ?? ''),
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
  check(
    'F7',
    '重复：fail 写两次 + 当前 pass → 通过，fail-first 缺口不重复计',
    gaps(twoFail).filter((g) => g.key === 'fail-first').length === 0,
    keys(twoFail)
  )

  // F8 老卡豁免：enteredColumnAt 在分界之前
  const legacy = base({ enteredColumnAt: LEGACY, createdAt: LEGACY, verifications: onlyPass(LEGACY) })
  check('F8', '老卡豁免：enteredColumnAt 在门前 → 不因缺先红记录被拒', !keys(legacy).includes('fail-first'), keys(legacy))
  check('F8b', '豁免判定本身：老卡 true、新卡 false', api.failFirstExempt(legacy) === true && api.failFirstExempt(good) === false)

  // F9 新卡边界：enteredColumnAt 恰好等于分界
  const boundary = base({ enteredColumnAt: SINCE, createdAt: SINCE, verifications: onlyPass(SINCE) })
  check('F9', '新卡边界：enteredColumnAt 恰等于分界 → 算新卡，仍被拦', keys(boundary).includes('fail-first'), keys(boundary))

  /* F8c / F9b 老数据兼容分支：门上线前的卡没有 `enteredColumnAt` 这个字段，只能回退看 `createdAt`。
     两侧都要钉住——缺了回退，老卡会被当新卡永远结不了项；回退写成恒真，新卡就被整条门放过了。 */
  const legacyNoEntered = base({ createdAt: LEGACY, updatedAt: LEGACY, verifications: onlyPass(LEGACY) })
  delete legacyNoEntered.enteredColumnAt
  check(
    'F8c',
    '老数据缺 enteredColumnAt：只给 createdAt（门前）→ 仍豁免（failFirstExempt=true、不报 fail-first）',
    api.failFirstExempt(legacyNoEntered) === true && !keys(legacyNoEntered).includes('fail-first'),
    { exempt: api.failFirstExempt(legacyNoEntered), keys: keys(legacyNoEntered) }
  )
  const freshNoEntered = base({ createdAt: FRESH, updatedAt: FRESH, verifications: onlyPass(FRESH) })
  delete freshNoEntered.enteredColumnAt
  check(
    'F9b',
    '新卡缺 enteredColumnAt：只给 createdAt（门后）→ 仍算新卡、照报 fail-first（回退不能变恒豁免）',
    api.failFirstExempt(freshNoEntered) === false && keys(freshNoEntered).includes('fail-first'),
    { exempt: api.failFirstExempt(freshNoEntered), keys: keys(freshNoEntered) }
  )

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
  check(
    'F10',
    '老卡缺 acceptance 推进「实现中」仍被拦（不顺手放宽 5582391b）',
    gate.ok === false && gate.missing.some((m) => /验收标准为空/.test(m)),
    gate
  )

  // F11 一条验收都没有 → 只报既有 verification 缺口，不重复报 fail-first
  const noVerify = base({ verifications: [] })
  check(
    'F11',
    '没有验收时只报既有 verification 缺口，不重复报 fail-first（走 total===0 早退分支）',
    keys(noVerify).includes('verification') && !keys(noVerify).includes('fail-first'),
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
  check('F12', '弱档：至少一条先失败后通过即可（其余一次过不拦）', !keys(weak).includes('fail-first'), keys(weak))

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
  check('F13', `长：30 条 acceptance + 40 条 verification（20 条各带 5 条 history）→ 单次判定 ${ms.toFixed(2)}ms < 50ms`, ms < 50, `${ms.toFixed(2)}ms`)

  // F14 缺口三件套成对
  const g14 = g3
  check(
    'F14',
    '缺口 + 补法成对（label / detail / fix 都非空且 label 说清是哪一条）',
    !!g14 && !!g14.label && !!g14.detail && !!g14.fix && g14.label.includes('先失败'),
    g14
  )

  /*
   * F15 黏性标记 `everFailed`：1 条 fail 之后又连跑 21 条 pass，`history` 只留最近 20 条，
   * 那条 old fail 早被 `slice(-20)` 滚出去了——只看 history 的话会误判成「一次就过」，
   * 把一条真走完了先红后绿的用例重新拦下来。写入端置的 `everFailed: true` 就是防这个。
   */
  const rolled = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        everFailed: true,
        history: Array.from({ length: 20 }, (_, i) => ({ result: 'pass', at: FRESH - 20000 + i * 1000 }))
      }
    ]
  })
  check(
    'F15',
    '长（#209 黏性标记）：1 条 fail + 21 条 pass、fail 已被 history 的 slice(-20) 滚掉 → 仍判 ok、不报缺口',
    api.failFirstVerdict(rolled).state === 'ok' && !keys(rolled).includes('fail-first'),
    { verdict: api.failFirstVerdict(rolled), keys: keys(rolled) }
  )
  /* 对照：同一条 history 但不带 everFailed（老数据形态）→ 只能靠 history，判 no-fail。
     没有这条对照，F15 无法证明「是黏性标记在起作用」而不是别的原因让它变绿。 */
  const rolledNoFlag = base({
    verifications: [
      {
        id: 'v1',
        title: '验的东西',
        category: 'positive',
        result: 'pass',
        createdAt: FRESH,
        history: Array.from({ length: 20 }, (_, i) => ({ result: 'pass', at: FRESH - 20000 + i * 1000 }))
      }
    ]
  })
  check(
    'F15b',
    '对照：同一条 history 不带 everFailed（老数据）→ 判 no-fail 并报缺口（证明确实靠黏性标记）',
    api.failFirstVerdict(rolledNoFlag).state === 'no-fail' && keys(rolledNoFlag).includes('fail-first'),
    { verdict: api.failFirstVerdict(rolledNoFlag), keys: keys(rolledNoFlag) }
  )

  /* F16 档位开关：`antiHandroll.level === 'off'` 时调用方传 `requireFailFirst: false`，这条缺口不报；
     不给 opts 的调用方（连 dev-mock 预览）仍按缺省 true 报——别把「档位关掉」写成「把门删掉」。 */
  const ffOff = api.closeoutItemGaps(noHistory, { requireFailFirst: false }).map((g) => g.key)
  check(
    'F16',
    '档位 off：`requireFailFirst: false` → 不报 fail-first，closeoutGate 也不因它拒；不给 opts（缺省 true）→ 照报',
    !ffOff.includes('fail-first') &&
      keys(noHistory).includes('fail-first') &&
      api.closeoutGate(noHistory, [noHistory], undefined, { requireFailFirst: false }).ok === true &&
      api.closeoutGate(noHistory, [noHistory]).ok === false,
    { offKeys: ffOff, defaultKeys: keys(noHistory), offGate: api.closeoutGate(noHistory, [noHistory], undefined, { requireFailFirst: false }).ok }
  )

  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
