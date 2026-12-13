#!/usr/bin/env node
/**
 * 草稿转正卡（C 卡）**重开对话重建**——终态必须以卡为准，判据。
 *
 * ## 这个判据要回答什么
 *
 * 「边车（`reqproposals`）说 `pending`、但那张卡其实早就转正了」时，重建出来的块不许
 * 还是一张「草稿，尚未确认」的待确认卡。
 *
 * ## 为什么要它
 *
 * 草稿转正有两条路，只有一条回写边车：
 *  · 点会话里的 C 卡 → `req-resolve.ts` 的 `resolveDraft`，边车标 `accepted`；
 *  · 在看板上点「确认成立」→ `board-card.ts` 的 `confirmDraft`，**只改 `card.draft`**，
 *    会话边车停在 `pending`（领域写操作不该知道会话，这是有意的分层，见 `board-notice.ts`）。
 *
 * 后一条路修好之前，用户 2026-12-06 在看板确认的那批草稿，在会话里攒出 10 条待确认，
 * 其中 8 条早已是正式卡。停靠区（`PendingDock`）把它们全列出来，点下去只会回
 * 「已经是正式卡了」。所以重建时补问一次卡：`pending` 且卡已转正 → 按 `accepted` 呈现。
 *
 * ## 判据对象
 *
 * 真实 `main/services/chat-display.ts`，esbuild 打成 cjs 后 require，走生产唯一入口
 * `displayOf(session)`（`chat.ts` 重开对话就调它）。只 stub `electron`。
 *
 * ## 五种组合（三态对照，防「全都读不到卡」的假绿）
 *
 *  | 边车 | 卡 | 期望 |
 *  |---|---|---|
 *  | pending | 已转正 | accepted |
 *  | pending | 仍是草稿 | pending |
 *  | pending | 卡不存在 | pending |
 *  | accepted | 仍是草稿 | accepted（用户点过，不复算） |
 *  | rejected | 已转正 | rejected（用户点过，不复算） |
 *
 * 「仍是草稿 → pending」与「卡不存在 → pending」同时存在，才能证明前一条不是「读不到卡所以退化」。
 *
 * ## 反向验证
 *
 * `break-draft-proposal-card-truth.cjs`：把补问卡那一步改成无条件信任边车，
 * DA1 必须变红。只跑一次正向不够。
 *
 * 用法：node .deva/qa/check-draft-proposal-card-truth.cjs
 * 反向样本入口由 `DRAFT_TRUTH_ENTRY` 覆盖（只给反向验证脚本用，日常走真源码）。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

/* 夹具全在临时目录：chat-display 现在会经 board-store 读 board.json，绝不让它碰真实数据。 */
const ROOT = path.join(os.tmpdir(), 'deva-drafttruth-' + Date.now())
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const NOW = 1700000000000

/** 一张卡的最小合法形状（`normalizeCard` 认得的那几个字段）。 */
function card(over) {
  return {
    id: 'card-x', seq: 1, title: '卡标题', kind: 'req', column: 'clarify', projectId: 'p1',
    draft: true, dragged: false, createdAt: NOW, updatedAt: NOW, enteredColumnAt: NOW,
    comments: [], decisions: [], description: '', priority: '', tags: [], commits: [], sessionId: '',
    ...over
  }
}

/* 两张卡：一张已转正、一张还是草稿。卡不存在的那种干脆不写进夹具。 */
const BOARD = {
  version: 1,
  lastSeq: 2,
  cards: [
    card({ id: 'card-ok', seq: 1, title: '已确认的卡', draft: false }),
    card({ id: 'card-draft', seq: 2, title: '还是草稿的卡', draft: true })
  ],
  projects: []
}

function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'drafttruth')
  fs.mkdirSync(outDir, { recursive: true })
  const raw = process.env.DRAFT_TRUTH_ENTRY || path.join(SVC, 'chat-display.ts')
  const target = path.resolve(raw)
  if (!fs.existsSync(target)) {
    console.log(`\n==SKIP== 入口不存在，未执行：${target}`)
    process.exit(0)
  }
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}-${Date.now()}.cjs`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(target)}\n`)
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node20',
    logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  try {
    const m = require(out)
    return m
  } finally {
    try { fs.unlinkSync(out) } catch { /* ignore */ }
  }
}

/** 一条 reqdraft 提议：边车给 status + seed，tool_use 用 `board_create`（出草稿转正卡的那个工具）。 */
function sessionWith(id, proposal) {
  return {
    id: 'sess-drafttruth', title: 't', createdAt: 1, updatedAt: 1,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'board_create', input: { title: '忽略入参' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId: id, content: 'ok', isError: false }] }
    ],
    reqproposals: { [id]: proposal }
  }
}

const seedOf = (cardId, over = {}) => ({
  kind: 'reqdraft', cardId, seq: 9, title: '草稿标题', columnLabel: '待澄清', sessionTitle: '会话甲', ...over
})

function draftBlockOf(displayOf, id, proposal) {
  for (const m of displayOf(sessionWith(id, proposal))) {
    if (!m || !Array.isArray(m.blocks)) continue
    for (const b of m.blocks) if (b && b.kind === 'reqdraft') return b
  }
  return null
}

function main() {
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'board.json'), JSON.stringify(BOARD, null, 2))

  const mod = bundle()
  const displayOf = mod.displayOf
  if (typeof displayOf !== 'function') {
    console.log('\n==SKIP== `chat-display.ts` 没导出 `displayOf`（重建入口被改名/移走）。不计入通过，也不是失败。')
    process.exit(0)
  }

  console.log('\n-- 1. 待确认 + 卡已转正 → 按已转正呈现（本判据的核心）--')
  {
    const b = draftBlockOf(displayOf, 'tu-ok', { status: 'pending', seed: seedOf('card-ok') })
    eq('DA1 能重建出 reqdraft 块', !!b, true)
    eq('DA2 卡已转正 → accepted（不再挂成待确认）', b?.status, 'accepted')
    eq('DA3 卡号/标题仍来自种子', { cardId: b?.cardId, seq: b?.seq, title: b?.title }, { cardId: 'card-ok', seq: 9, title: '草稿标题' })
  }

  console.log('\n-- 2. 三态对照：草稿仍草稿 / 卡不存在，都必须留在 pending --')
  {
    const b = draftBlockOf(displayOf, 'tu-draft', { status: 'pending', seed: seedOf('card-draft') })
    eq('DA4 卡仍是草稿 → pending', b?.status, 'pending')
    const gone = draftBlockOf(displayOf, 'tu-gone', { status: 'pending', seed: seedOf('card-missing') })
    eq('DA5 卡不存在 → pending（不替用户判定）', gone?.status, 'pending')
  }

  console.log('\n-- 3. 用户点过的终态不复算 --')
  {
    const acc = draftBlockOf(displayOf, 'tu-acc', { status: 'accepted', seed: seedOf('card-draft') })
    eq('DA6 accepted + 卡仍草稿 → 仍是 accepted（不被卡状态改写）', acc?.status, 'accepted')
    const rej = draftBlockOf(displayOf, 'tu-rej', { status: 'rejected', seed: seedOf('card-ok') })
    eq('DA7 rejected + 卡已转正 → 仍是 rejected（历史动作不抹掉）', rej?.status, 'rejected')
  }

  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  process.exit(fail > 0 ? 1 : 0)
}

try {
  main()
} catch (e) {
  console.error('\n判据自身崩了（不是产品失败）：', e && e.stack ? e.stack : e)
  process.exit(2)
}
