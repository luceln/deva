#!/usr/bin/env node
/**
 * 结项门 cr 里程碑：**老卡可缺，但须留下原因** —— 判据。
 *
 * ## 为什么要有
 *
 * 「结项门必须有一条 cr 阶段里程碑」是 `90d1374`（2026-12-15 23:03）才立的门，
 * 而看板上有一批卡在建这条门之前就存在了。拿后来立的门去卡老卡只有两个结局：
 * 让 AI 补一条假的 cr 里程碑（数据造假，留痕体系直接失真），或者老卡永远结不了项。
 * 所以口径是「按卡创建时间分档 + 老卡必须写明为什么没走 CR」。
 *
 * 这条口径有两种死法，都是静默的：
 *
 *   · **放宽过头**：把 cr 检查改成无条件豁免 → 门等于废掉，新卡也不写 cr 了。
 *   · **放宽不够**：没有留痕判定、或者文案只写「缺 cr 里程碑」→ AI 会去补一条假的。
 *
 * ## 断言
 *
 *  P1  分界常量就是 `90d1374` 的提交时刻（防它被随手改掉、或改成「今天」）
 *  P2  老卡缺 cr、没写原因 → 报 `milestone-cr`，文案说清「本卡建于 CR 流程之前」并要求写明原因
 *  P3  老卡缺 cr、verify 里程碑 detail 写明「未走独立 CR」 → 不报
 *  P4  老卡缺 cr、评论里写明 → 不报
 *  P5  新卡缺 cr、**即使**写了原因 → 仍报（硬门，一个字不放松）
 *  P6  新卡缺 cr → 报，且文案是原句式（不出现「建于 CR 流程之前」）
 *  P7  老卡有 cr 里程碑 → 通过，且不再管有没有原因
 *  P8  「CR 完成」这类正面表述不算原因 → 老卡仍报（否定式才算留痕）
 *  P9  只放宽 cr：老卡缺 build 里程碑仍报 `milestone-build`
 *  P10 边界：createdAt 恰好等于分界 → 算新卡（事后一刻都不算「老卡」）
 *
 * ## 反向注入
 *
 *   `--break=cr-boundary`  把 `legacyBeforeCr` 写成恒 false（即去掉分档）→ P2 / P3 / P4 / P7 / P9 变红
 *   `--break=cr-noreason`  把有原因就放行改成无条件放行 → P2 / P8 变红
 *
 * 反向模式按 `BREAK_WANT` 逐条核对：预期红的都红了，**且预期外的红（EXTRA）判失败**。
 *
 * 用法：`node .deva/qa/check-closeout-cr-legacy.cjs`（退出码 0 = 全过）
 */
'use strict'
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'closeout-cr-legacy')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

/** 每条反向注入必须变红的断言 id（按实际行为校准；预期外的红算 EXTRA 判失败）。 */
const BREAK_WANT = {
  'cr-boundary': ['P2', 'P3', 'P4', 'P7', 'P9'],
  'cr-noreason': ['P2', 'P8']
}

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
  /* 锚点必须唯一命中：0 次是「锚点过期」，>1 次会 `replace` 只换第一处而打错位置。 */
  const hits = lf(src).split(lf(from)).length - 1
  if (hits !== 1) {
    throw new Error(`--break=${BREAK} 的锚点命中 ${hits} 次（要求恰好 1 次，${label}）：${lf(from).slice(0, 120)}`)
  }
  return lf(src).replace(lf(from), lf(to))
}

function breakPatch(src) {
  if (BREAK === 'cr-boundary') {
    /* #217 起老卡判定带 `createdAt > 0`（0 / 缺失按新卡），源码是两行写法。 */
    return mustReplace(
      src,
      "  const legacyBeforeCr =\n    typeof card.createdAt === 'number' && card.createdAt > 0 && card.createdAt < CR_GATE_SINCE",
      '  const legacyBeforeCr = false',
      'cr 分档'
    )
  }
  if (BREAK === 'cr-noreason') {
    /* #214 后 cr 判定抽到 `crStageGap`：老卡「有原因就放行」那行变成 `if (crAbsenceNoted(card)) return null`。 */
    return mustReplace(src, 'if (crAbsenceNoted(card)) return null', 'if (true) return null', 'cr 原因留痕')
  }
  throw new Error(`未知的 --break：${BREAK}`)
}

async function buildBundle() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  fs.writeFileSync(
    entry,
    `export { closeoutItemGaps, crAbsenceNoted, CR_GATE_SINCE } from ${JSON.stringify(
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
  const SINCE = api.CR_GATE_SINCE
  const DAY = 24 * 60 * 60 * 1000
  /* 老卡 / 新卡都以分界常量推出来，判据本身不另抄日期。 */
  const LEGACY = SINCE - 10 * DAY
  const FRESH = SINCE + DAY

  const base = (over) => ({
    id: 'c1',
    seq: 1,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    title: '一张卡',
    createdAt: LEGACY,
    updatedAt: LEGACY,
    projectId: 'p-cr',
    creator: { id: 'user', name: '用户' },
    decisions: [{ id: 'd1', conclusion: '取舍', status: 'confirmed', at: LEGACY }],
    verifications: [{ id: 'v1', summary: '跑过', result: 'pass', at: LEGACY }],
    commits: [{ id: 'k1', sha: 'abc1234', message: 'm', at: LEGACY }],
    features: [{ id: 'f1', text: '做的事', status: 'done' }],
    milestones: [
      { id: 'm1', stage: 'build', title: '实现', at: LEGACY },
      { id: 'm2', stage: 'verify', title: '验收', detail: '通过', at: LEGACY }
    ],
    ...over
  })
  const keys = (card) => api.closeoutItemGaps(card).map((g) => g.key)
  const gapOf = (card, key) => api.closeoutItemGaps(card).find((g) => g.key === key)

  // P1 分界常量 = 引入提交 90d1374 的提交时刻
  ok(
    SINCE === Date.parse('2026-12-15T23:03:06+08:00') && !Number.isNaN(SINCE),
    'P1 分界常量是 90d1374 的提交时刻（2026-12-15T23:03:06+08:00）',
    SINCE
  )

  // P2 老卡缺 cr、没写原因 → 报，且文案教人怎么补
  const legacyNoNote = base({})
  const g2 = gapOf(legacyNoNote, 'milestone-cr')
  ok(
    !!g2 &&
      /CR 通关流程建立之前/.test(g2.detail ?? '') &&
      /未走独立 CR/.test(g2.fix ?? '') &&
      !/^缺少 cr 阶段的里程碑$/.test(g2.detail ?? ''),
    'P2 老卡缺 cr 且没写原因 → 报缺口，文案说清「建于 CR 流程之前」并要求写明原因',
    g2
  )

  // P3 verify 里程碑 detail 写明原因 → 通过
  const legacyMilestoneNote = base({
    milestones: [
      { id: 'm1', stage: 'build', title: '实现', at: LEGACY },
      {
        id: 'm2',
        stage: 'verify',
        title: '验收',
        detail: '本卡在 CR 流程建立前完成，未走独立 CR',
        at: LEGACY
      }
    ]
  })
  ok(!keys(legacyMilestoneNote).includes('milestone-cr'), 'P3 老卡 + verify 里程碑写明原因 → 不报 cr', keys(legacyMilestoneNote))

  // P4 评论里写明原因 → 通过
  const legacyCommentNote = base({
    comments: [{ id: 'cm1', body: '这张卡做的时候还没有 CR 环节，未走独立 CR。', createdAt: LEGACY }]
  })
  ok(!keys(legacyCommentNote).includes('milestone-cr'), 'P4 老卡 + 评论写明原因 → 不报 cr', keys(legacyCommentNote))

  // P5 新卡即使写了原因也是硬门
  const freshWithNote = base({
    createdAt: FRESH,
    comments: [{ id: 'cm2', body: '未走独立 CR', createdAt: FRESH }]
  })
  ok(keys(freshWithNote).includes('milestone-cr'), 'P5 新卡缺 cr（写了原因也照样报）', keys(freshWithNote))

  // P6 新卡的文案是原句式，不掺「老卡」那套
  const g6 = gapOf(base({ createdAt: FRESH }), 'milestone-cr')
  ok(
    !!g6 && !/建于 CR 通关流程建立之前/.test(`${g6.detail ?? ''}${g6.fix ?? ''}`),
    'P6 新卡缺 cr 的文案不掺「老卡」话术',
    g6
  )

  // P7 老卡有 cr 里程碑 → 通过
  const legacyHasCr = base({
    milestones: [
      { id: 'm1', stage: 'build', title: '实现', at: LEGACY },
      { id: 'm2', stage: 'cr', title: '代码审查', at: LEGACY },
      { id: 'm3', stage: 'verify', title: '验收', at: LEGACY }
    ]
  })
  ok(!keys(legacyHasCr).includes('milestone-cr'), 'P7 老卡有 cr 里程碑 → 不报', keys(legacyHasCr))

  // P8 「CR 完成」是正面表述，不能当成没走 CR 的留痕
  const legacyPositive = base({
    comments: [{ id: 'cm3', body: 'CR 完成，合并进 dev。', createdAt: LEGACY }]
  })
  ok(keys(legacyPositive).includes('milestone-cr'), 'P8 只有「CR 完成」不算原因留痕 → 仍报', keys(legacyPositive))
  ok(
    api.crAbsenceNoted(legacyPositive) === false && api.crAbsenceNoted(legacyCommentNote) === true,
    'P8b 留痕判定本身：正面表述 false，否定式 true',
    [api.crAbsenceNoted(legacyPositive), api.crAbsenceNoted(legacyCommentNote)]
  )

  // P9 只放宽 cr，别的阶段门不动
  const legacyNoBuild = base({
    milestones: [{ id: 'm2', stage: 'verify', title: '验收', detail: '未走独立 CR', at: LEGACY }]
  })
  ok(
    keys(legacyNoBuild).includes('milestone-build') && !keys(legacyNoBuild).includes('milestone-cr'),
    'P9 老卡缺 build 里程碑仍报（只放宽 cr）',
    keys(legacyNoBuild)
  )

  // P10 边界：恰好等于分界 → 算新卡
  ok(
    keys(base({ createdAt: SINCE })).includes('milestone-cr'),
    'P10 createdAt 恰等于分界 → 算新卡，cr 仍是硬门'
  )

  console.log('')
  console.log(`${pass} PASS / ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (BREAK) {
    const want = BREAK_WANT[BREAK] || []
    const redIds = fails.map((f) => f.split(' ')[0])
    const missed = want.filter((id) => !redIds.includes(id))
    const extra = redIds.filter((id) => !want.includes(id))
    for (const id of want) console.log(`  ${missed.includes(id) ? 'GREEN' : 'RED  '} ${id}（注入 ${BREAK} 后应当变红）`)
    for (const id of extra) console.log(`  EXTRA ${id}（不在预期清单里，不该红）`)
    if (missed.length) console.log(`反向失败：${missed.join(', ')} 没变红`)
    if (extra.length) console.log(`反向失败：${extra.join(', ')} 不该红却红了`)
    if (!missed.length && !extra.length) console.log('反向通过：预期红的都红了，其余保持通过')
    process.exit(missed.length || extra.length ? 1 : 0)
  }
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
