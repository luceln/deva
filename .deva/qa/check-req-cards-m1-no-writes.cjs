#!/usr/bin/env node
/**
 * M1「让提议可见」不得偷偷接看板写入 —— CI 可跑的断言。
 *
 * ## 这个判据要回答什么
 *
 * 「跑完 M1 之后，`board.json` 相比 M1 之前，**唯一允许的变化**是 `board_create` 产出的草稿卡
 * （`draft:true`、`claims` 空、带 `sessionId`）。除此之外一个字节都不该多。」
 *
 * ## 为什么要它
 *
 * M1 的验收标准只有一句「五张卡出现、重开能还原、**点按钮只转终态**（此时仍未落板）」。
 * 而 M1 要新增的正是「提议 → 边车 → 重建」这条链路，它离看板写入只有一步之遥：
 * 只要有人顺手把 `confirmDraft` / `addDecision` / `setColumn` 接进 resolve 里，
 * 界面**看起来完全正常**（按钮点了有反馈），但「人确认之前板子不能变」这条规矩已经破了。
 * 这类越界在 typecheck、在界面上都看不出来，只能比对板子本身。
 *
 * ## 判定规则（违规项逐条可读，不是一句「不一致」）
 *
 * 拿两份 `board.json`（M1 前 / M1 后），允许且仅允许：
 *   1. **新增的草稿卡**：`draft === true` 且 `claims` 为空 且 有 `sessionId`
 *   2. 已有卡**没有**新增 `decisions[]` 条目
 *   3. 已有卡**没有**新增 `verdicts[]` 条目
 *
 * 下列任一 → 违规：
 *   · 新增了**非草稿**卡（M1 不该产正式卡）
 *   · 新增草稿的 `claims` **非空**（M1 不该认领）
 *   · 已存在的卡列变了 / 结项了 / `draft` 变了（M1 不该动已有卡）
 *   · 任何卡新增 `decisions[]` / `verdicts[]` 条目
 *   · 项目被改（M1 不碰项目）
 *
 * 注意：`verdicts` 在本仓**不存在**（`grep -rn verdicts apps/desktop/src` 零命中）。
 * 判据里仍然照写，因为它是「验收结论」这类字段将来可能落地的地方 —— 现在这条恒不违规，
 * 但一旦有人加了这个字段，它立刻开始守。这属于「结构上预留」而非元判据：
 * 它比对的是**数据差异**，不是「某个字符串出现过」。
 *
 * ## 怎么反向验证
 *
 * `--reverse` 会自己造三份被污染的「M1 后」快照（非草稿卡 / 草稿带 claims / 新增决策），
 * 断言每一份都被判出违规，且违规项**精确指向**那一处。三份都必须红，否则判据没有区分力。
 *
 * ## 用法
 *
 *   node .deva/qa/check-req-cards-m1-no-writes.cjs                  # 自带夹具自证 + 反向
 *   node .deva/qa/check-req-cards-m1-no-writes.cjs --before a.json --after b.json
 *       # 拿真实两份快照跑；有违规 exit 1，无违规 exit 0
 */
'use strict'
const fs = require('fs')
const path = require('path')

let pass = 0
let fail = 0
let skip = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`) }
const eq = (label, actual, expected) => {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) ok(label, a)
  else bad(label, `实际=${a} 期望=${b}`)
}

/* ────────────────────────── 核心：纯函数判违规 ────────────────────────── */

const byId = (cards) => {
  const m = new Map()
  for (const c of cards || []) if (c && typeof c.id === 'string') m.set(c.id, c)
  return m
}

/** `claims` 是否为空（真实数据里可能缺失、可能空数组）。缺失也算空。 */
const claimsEmpty = (c) => !Array.isArray(c?.claims) || c.claims.length === 0

/** 一组决策条目的稳定指纹：优先 id，没有 id 就退到 conclusion+createdAt。 */
const decisionKey = (d) =>
  (d && typeof d.id === 'string' && d.id) ||
  `${d?.conclusion ?? ''}|${d?.createdAt ?? ''}|${d?.scope ?? ''}`

/**
 * 比对两份板子，返回违规项数组。**空数组 = 合规**。
 *
 * @param {object} before M1 之前的 board.json
 * @param {object} after  M1 之后的 board.json
 * @param {{sessionId?: string}} [opts] 期望的新增草稿应带的会话 id（给了才校验）
 * @returns {Array<{rule: string, detail: string}>}
 */
function findM1Violations(before, after, opts = {}) {
  const out = []
  const bCards = byId(before?.cards)
  const aCards = byId(after?.cards)

  /* ① 已有卡：不许少、不许动 */
  for (const [id, b] of bCards) {
    const a = aCards.get(id)
    if (!a) {
      out.push({ rule: 'card-removed', detail: `卡 ${id}（seq ${b.seq}）在 M1 后消失了` })
      continue
    }
    if (a.column !== b.column)
      out.push({ rule: 'card-column-changed', detail: `卡 ${id}（seq ${b.seq}）列 ${b.column} → ${a.column}` })
    if (!!a.draft !== !!b.draft)
      out.push({ rule: 'card-draft-changed', detail: `卡 ${id}（seq ${b.seq}）draft ${!!b.draft} → ${!!a.draft}` })
    const bClosed = typeof b.closedAt === 'number' && b.closedAt > 0
    const aClosed = typeof a.closedAt === 'number' && a.closedAt > 0
    if (bClosed !== aClosed)
      out.push({ rule: 'card-closed-changed', detail: `卡 ${id}（seq ${b.seq}）结项状态变了：${bClosed} → ${aClosed}` })
    if (!claimsEmpty(b) && claimsEmpty(a))
      out.push({ rule: 'card-claim-dropped', detail: `卡 ${id}（seq ${b.seq}）的认领被清掉了` })
    const bClaimNames = new Set((b.claims || []).map((x) => x?.sessionId))
    for (const cl of a.claims || [])
      if (!bClaimNames.has(cl?.sessionId))
        out.push({ rule: 'card-claim-added', detail: `卡 ${id}（seq ${b.seq}）新增认领 ${cl?.sessionId}` })

    /* ② 决策：只许「不多」，不许新增 */
    const bKeys = new Set((b.decisions || []).map(decisionKey))
    for (const d of a.decisions || []) {
      if (!bKeys.has(decisionKey(d)))
        out.push({
          rule: 'decision-added',
          detail: `卡 ${id}（seq ${b.seq}）新增决策「${String(d?.conclusion ?? '').slice(0, 24)}」`
        })
    }
    /* ③ verdicts：本仓目前不存在，仍照写（见头注释） */
    const bVerdicts = new Set(((b.verdicts) || []).map(decisionKey))
    for (const v of a.verdicts || []) {
      if (!bVerdicts.has(decisionKey(v)))
        out.push({ rule: 'verdict-added', detail: `卡 ${id}（seq ${b.seq}）新增 verdict` })
    }
  }

  /* ④ 新增卡：只能是草稿，且无认领、带 sessionId */
  for (const [id, a] of aCards) {
    if (bCards.has(id)) continue
    if (!a.draft)
      out.push({ rule: 'non-draft-card-created', detail: `新增了**非草稿**卡 ${id}（seq ${a.seq}「${String(a.title ?? '').slice(0, 20)}」）` })
    if (!claimsEmpty(a))
      out.push({
        rule: 'draft-card-claimed',
        detail: `新增草稿 ${id}（seq ${a.seq}）带认领 ${(a.claims || []).map((c) => c?.sessionId).join(',')}`
      })
    if (!a.sessionId)
      out.push({ rule: 'draft-card-without-session', detail: `新增草稿 ${id}（seq ${a.seq}）没有 sessionId，来源不可追溯` })
    if (opts.sessionId && a.sessionId && a.sessionId !== opts.sessionId)
      out.push({
        rule: 'draft-card-wrong-session',
        detail: `新增草稿 ${id}（seq ${a.seq}）sessionId=${a.sessionId}，期望 ${opts.sessionId}`
      })
    if ((a.decisions || []).length > 0)
      out.push({ rule: 'new-card-has-decisions', detail: `新增草稿 ${id}（seq ${a.seq}）自带 ${a.decisions.length} 条决策` })
  }

  /* ⑤ 项目：M1 不碰 */
  const bProj = new Map((before?.projects || []).map((p) => [p.id, p]))
  const aProj = new Map((after?.projects || []).map((p) => [p.id, p]))
  for (const [id, b] of bProj) {
    const a = aProj.get(id)
    if (!a) out.push({ rule: 'project-removed', detail: `项目 ${id} 消失了` })
    else if (a.name !== b.name || !!a.archivedAt !== !!b.archivedAt)
      out.push({ rule: 'project-changed', detail: `项目 ${id} 被动过：name ${b.name} → ${a.name}` })
  }
  for (const [id] of aProj)
    if (!bProj.has(id)) out.push({ rule: 'project-created', detail: `新增项目 ${id}（M1 不该建项目）` })

  return out
}

/* ────────────────────────── 夹具 ────────────────────────── */

const card = (over = {}) => ({
  id: 'c-' + (over.seq ?? 1),
  seq: over.seq ?? 1,
  title: over.title ?? `卡${over.seq ?? 1}`,
  kind: 'req',
  column: over.column ?? 'clarify',
  projectId: 'p1',
  draft: over.draft ?? false,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  comments: [],
  decisions: over.decisions ?? [],
  claims: over.claims ?? [],
  creator: { id: 'user', name: '本机用户' },
  ...(over.sessionId ? { sessionId: over.sessionId } : {}),
  ...(over.closedAt ? { closedAt: over.closedAt } : {})
})

const BOARD_BEFORE = {
  version: 1,
  lastSeq: 3,
  projects: [
    { id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 },
    { id: 'p2', name: '实跑-需求史', createdAt: 1, updatedAt: 1 }
  ],
  cards: [
    card({ seq: 1, column: 'building', claims: [{ sessionId: 'sess-A', lastActiveAt: 1, name: 'A' }],
      decisions: [{ id: 'd-1', conclusion: '旧决策', reason: 'r', scope: 's', stage: 'detail', decidedBy: 'user', createdAt: 1 }] }),
    card({ seq: 2, column: 'clarify' }),
    card({ seq: 3, column: 'clarified', closedAt: 1700000009000 })
  ]
}

/** 合规的「M1 后」：多了**一张** AI 建草稿，其余一字不动。 */
const BOARD_AFTER_OK = JSON.parse(JSON.stringify(BOARD_BEFORE))
BOARD_AFTER_OK.cards.push(
  card({ seq: 4, title: 'AI 建的需求草稿', column: 'clarify', draft: true, sessionId: 'sess-A' })
)
BOARD_AFTER_OK.lastSeq = 4

/* 三份被污染的「M1 后」——反向验证用，每份只错一处 */
const AFTER_BAD_NON_DRAFT = JSON.parse(JSON.stringify(BOARD_AFTER_OK))
AFTER_BAD_NON_DRAFT.cards[3].draft = false

const AFTER_BAD_CLAIMED = JSON.parse(JSON.stringify(BOARD_AFTER_OK))
AFTER_BAD_CLAIMED.cards[3].claims = [{ sessionId: 'sess-A', lastActiveAt: 2, name: 'A' }]

const AFTER_BAD_DECISION = JSON.parse(JSON.stringify(BOARD_AFTER_OK))
AFTER_BAD_DECISION.cards[1].decisions = [
  { id: 'd-new', conclusion: '越界加的决策', reason: 'r', scope: 's', stage: 'detail', decidedBy: 'ai', createdAt: 2 }
]

const AFTER_BAD_COLUMN = JSON.parse(JSON.stringify(BOARD_AFTER_OK))
AFTER_BAD_COLUMN.cards[1].column = 'planned' // 已有卡被推进了

/* ────────────────────────── 跑 ────────────────────────── */

function runSelfCheck() {
  console.log('  -- 合规快照：必须零违规 --')
  const clean = findM1Violations(BOARD_BEFORE, BOARD_AFTER_OK)
  eq('V1 合规的「M1 后」没有任何违规项', clean, [])
  eq('V1b 新增草稿确实被认作草稿', BOARD_AFTER_OK.cards[3].draft, true)

  console.log('\n  -- 空差异（M1 完全没动板）：也必须零违规 --')
  eq('V2 两份完全相同的快照零违规', findM1Violations(BOARD_BEFORE, BOARD_BEFORE), [])

  console.log('\n  -- 反向：每份污染必须被抓到，且违规项精确指向那一处 --')
  const cases = [
    ['V3 非草稿卡被判违规', BOARD_BEFORE, AFTER_BAD_NON_DRAFT, 'non-draft-card-created'],
    ['V4 草稿带认领被判违规', BOARD_BEFORE, AFTER_BAD_CLAIMED, 'draft-card-claimed'],
    ['V5 新增决策被判违规', BOARD_BEFORE, AFTER_BAD_DECISION, 'decision-added'],
    ['V6 已有卡被换列被判违规', BOARD_BEFORE, AFTER_BAD_COLUMN, 'card-column-changed']
  ]
  for (const [label, b, a, rule] of cases) {
    const v = findM1Violations(b, a)
    eq(`${label}（规则 ${rule}）`, v.map((x) => x.rule), [rule])
  }

  console.log('\n  -- 反向：新增正式卡（M1 最严重的越界）--')
  const formal = JSON.parse(JSON.stringify(BOARD_AFTER_OK))
  formal.cards[3].draft = false
  formal.cards[3].claims = [{ sessionId: 'sess-A', lastActiveAt: 3, name: 'A' }]
  const fv = findM1Violations(BOARD_BEFORE, formal)
  eq('V7 非草稿+已认领 两条都报', fv.map((x) => x.rule).sort(), ['draft-card-claimed', 'non-draft-card-created'])
}

function runReal(beforePath, afterPath) {
  const before = JSON.parse(fs.readFileSync(beforePath, 'utf8'))
  const after = JSON.parse(fs.readFileSync(afterPath, 'utf8'))
  console.log(`  before :: ${beforePath}`)
  console.log(`  after  :: ${afterPath}`)
  console.log(`  卡数 ${(before.cards || []).length} → ${(after.cards || []).length}`)
  const v = findM1Violations(before, after)
  if (v.length === 0) {
    ok('真实快照比对：M1 未越界')
    const added = (after.cards || []).filter((c) => !(before.cards || []).some((b) => b.id === c.id))
    console.log(`  INFO 新增卡 ${added.length} 张，全部为草稿：${added.every((c) => c.draft)}`)
  } else {
    bad(`真实快照比对：发现 ${v.length} 处越界`)
    for (const x of v) console.log(`    ✗ [${x.rule}] ${x.detail}`)
  }
}

function main() {
  const args = process.argv.slice(2)
  const bi = args.indexOf('--before')
  const ai = args.indexOf('--after')
  if (bi >= 0 && ai >= 0) {
    runReal(args[bi + 1], args[ai + 1])
  } else if (args.includes('--reverse')) {
    runSelfCheck()
  } else {
    console.log('  -- 夹具自证（无参默认跑这一套；真实快照用 --before/--after）--')
    runSelfCheck()
  }
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  process.exit(fail > 0 ? 1 : 0)
}

/*
 * 只有**直接运行**时才跑断言。
 *
 * 为什么必须判断：`main()` 结尾是 `process.exit(fail > 0 ? 1 : 0)`。若不判断，别人
 * `require` 这个文件只为拿 `findM1Violations` 时，require 会把断言跑一遍然后**把整个进程退掉**，
 * 于是「传入两份快照、返回违规项」这个可复用入口根本用不了。
 */
if (require.main === module) main()

module.exports = { findM1Violations }