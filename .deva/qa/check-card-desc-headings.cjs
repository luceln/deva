#!/usr/bin/env node
/**
 * 卡面三小标题（#208 功能点 3）—— 判据。
 *
 * ## 为什么要有
 *
 * `board_create` / `board_update` 的写卡描述要求用三个固定小标题：**事实源**（只写以哪个文件为准，
 * 别把阈值与措辞抄进正文）/ **不做什么**（这次不做的边界）/ **约束与禁止项**（硬约束与禁止做法，
 * 查不到列待确认、不许猜默认值）。三个都是纯写法、0 工具成本，但描述改了没人看得见——
 * 这三块正是防 AI 自作主张的那几道：缺「不做什么」它会自己加功能，缺「事实源」阈值会被抄进正文然后过期。
 *
 * 读的是**打包后的真实工具表**（`toolSpecs`），不是源码文本：描述是在 `tools.ts` 里拼出来的
 * （`CARD_DESC_HEADINGS_RULE` 常量拼进两条描述），断源码字符串会被注释与常量绕过去。
 *
 * ## 断言（逐行 `PASS/FAIL <id> <label> :: detail`）
 *
 *   H0 读到了 board_create / board_update 两条描述（非空且够长——防 bundle 出问题时空串被当成「不含小标题」）
 *   H1 board_create 描述含三个固定小标题（`**事实源**` / `**不做什么**` / `**约束与禁止项**`）
 *   H2 board_update 描述含同样三个小标题
 *   H3 两处口径一致（同一条小标题那一行原文，一字不差）
 *
 * ## 反向注入（`--break=` 必须精确打红 `BREAK_WANT` 里列的那几条）
 *
 * 注入点在 **bundle 之后的数据上**（直接改 `toolSpecs` 里的 `description`），不在源码文本上：
 * 源码里那段文案只要改一个字，源码锚点就会以「锚点不在了」抛错，而 CI 不跑 `--break`，
 * 那种失效只能手工发现。改数据则与文案无关，断言该红的照样红。
 *
 *   `--break=no-headings`   两条描述都摘掉三小标题那几行 → H1 / H2 必红；H3 连带红（两处都空不算一致）
 *   `--break=only-update`   只摘 board_update 那一条 → H2 / H3 必红（H1 仍绿：两条描述各断各的）
 *
 * ## 用法
 *
 *   node .deva/qa/check-card-desc-headings.cjs
 *   node .deva/qa/check-card-desc-headings.cjs --break=no-headings
 *   node .deva/qa/check-card-desc-headings.cjs --break=only-update
 * 退出码：0 通过（反向模式：该红的都红了）；1 有断言失败 / 反向注入没变色。
 */
'use strict'
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const DIST = path.join(H.QA, 'dist', 'card-desc-headings')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

const BREAK_WANT = {
  'no-headings': ['H1', 'H2', 'H3'],
  'only-update': ['H2', 'H3']
}

const HEADINGS = ['**事实源**', '**不做什么**', '**约束与禁止项**']

async function main() {
  /* 装配（chat-store 桩 + entryCode + electron 桩）在 lib 的 buildToolSpecsBundle 里，与
     check-board-testfirst-desc.cjs 共用同一份：tools.ts 的依赖图一变，桩的过滤条件只改一处。 */
  const bundle = await H.buildToolSpecsBundle({ outDir: DIST })
  const { toolSpecs } = require(bundle)
  const find = (name) => toolSpecs.find((t) => t.name === name)
  const descOf = (name) => {
    const s = find(name)
    return (s && typeof s.description === 'string' && s.description) || ''
  }

  /* 反向注入：在**读出来的描述**上摘掉三小标题那几行（不动源码，锚点不会因为文案改字而失效）。 */
  const stripHeadings = (d) => d.split('\n').filter((l) => !HEADINGS.some((k) => l.includes(k))).join('\n')
  if (BREAK === 'no-headings' || BREAK === 'only-update') {
    for (const t of toolSpecs) {
      if (t.name === 'board_create' && BREAK === 'no-headings') t.description = stripHeadings(t.description || '')
      if (t.name === 'board_update') t.description = stripHeadings(t.description || '')
    }
  }

  const createDesc = descOf('board_create')
  const updateDesc = descOf('board_update')
  check(
    'H0',
    '读到了 board_create / board_update 两条真实描述（非空且够长，不是 bundle 出问题时的空串）',
    createDesc.length > 200 && updateDesc.length > 200,
    `board_create ${createDesc.length} 字 / board_update ${updateDesc.length} 字`
  )

  const missingOf = (d) => HEADINGS.filter((k) => !d.includes(k))
  check(
    'H1',
    'board_create 描述含三个固定小标题（事实源 / 不做什么 / 约束与禁止项）',
    missingOf(createDesc).length === 0,
    missingOf(createDesc).join(',') || '三处齐'
  )
  check('H2', 'board_update 描述含同样三个固定小标题', missingOf(updateDesc).length === 0, missingOf(updateDesc).join(',') || '三处齐')

  /* 同一行原文逐字比：三个小标题各自的说明句在两条描述里必须一字不差（各写一套必然漂移）。 */
  const lineWith = (text, kw) => (text.split('\n').find((l) => l.includes(kw)) || '').trim()
  const bad = HEADINGS.filter((kw) => {
    const a = lineWith(createDesc, kw)
    return a === '' || a !== lineWith(updateDesc, kw)
  })
  check('H3', '两处口径一致（同一条小标题那一行原文，一字不差）', bad.length === 0, bad.length ? bad.join(',') : '三行都一致')

  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
