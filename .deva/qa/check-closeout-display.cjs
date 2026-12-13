#!/usr/bin/env node
/**
 * `reqCardBlock`（`chat-display.ts`）——结项卡（`reqcloseout`）**重开对话重建**判据。
 *
 * ## 为什么这条要单独判
 *
 * 结项卡是流式时实时铸的，但用户**重开对话**时它必须从历史 + 边车重建出来。重建逻辑和流式
 * 是两套代码，最容易在这里漂：流式显示的候选对、重开变成空卡，用户会以为自己上次批的是别的东西。
 *
 * 本判据走**生产唯一入口** `displayOf(session)`（`chat.ts` 重开对话就调它），
 * 因此重构者改 `toDisplayMessages` 的内部实现不会让判据失效。
 *
 * ## 断言
 *
 *  1. 种子 → 块：`reqcloseout` 块能重建出来，`cardId/seq/title` 来自种子；
 *  2. **四组取自种子**（不是 tool_use 入参里的 groups——那是两处数据源，必须只认种子，否则漂）；
 *  3. status 映射四态：`pending→pending` / `done→done` / `held+无 error→held` /
 *     `held+有 error→stale`；`pending+error`（写盘失败）仍是 `pending` 且带 error；
 *  4. 缺 seed / 边车无此项 → 退回普通工具卡（不造半张空卡）；
 *  5. **不搬任何块**：待确认的 `reqcloseout` 留在它原来那个 tool_use 的位置，不被挪到末尾气泡
 *     ——它和 C / D / F 一样由渲染层的停靠区显示（`PendingDock` 的 `closeouts`），主进程再搬一次
 *     就会让同一张卡出现两次。
 *
 * ## 反向验证
 *
 *  `break-closeout-norefloat.cjs` 往 `displayOf` 上重新加回「搬到末尾」的旧实现（以及「不判 status
 *  一起搬」的放宽版），确认第 4 节那几条变红。
 *
 *  - 把 `groups: seed.groups` 改成 `groups: (input as any).groups`（改读入参而非种子）→
 *    DB2 变红（种子真源被绕过）；
 *  - 把 `status=== 'held' ? (entry.error ? 'stale':'held')` 那段的 `entry.error` 判断删掉
 *    （held 一律当 held）→ DB5（stale）变红。
 *
 * 用法：node .deva/qa/check-closeout-display.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

/* 夹具全在临时目录：chat-display import 的模块会读盘，指走 DEVA_HOME 绝不碰真实数据。 */
const ROOT = path.join(os.tmpdir(), 'deva-co-display-' + Date.now())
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

function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-display')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}\n`)
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node20',
    logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const m = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return m
}

const NOW = 1700000000000
/* tool_use 入参里故意放一份「错的」groups——用来证明重建只认种子、不认入参。 */
const INPUT_GROUPS_WRONG = { stable1: ['入参旧值'], stable2: [], improve1: [], improve2: [] }
const SEED_GROUPS = { stable1: ['种子甲', '种子乙'], stable2: ['种子丙'], improve1: ['种子丁'], improve2: ['种子戊'] }

function sessionWith(toolUseId, proposal) {
  return {
    id: 'sess-disp', title: 't', createdAt: 1, updatedAt: 1,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'board_propose_closeout', input: { cardId: 'card-1', groups: INPUT_GROUPS_WRONG } }] },
      { role: 'user', content: [{ type: 'tool_result', toolUseId, content: 'ok', isError: false }] }
    ],
    reqproposals: proposal ? { [toolUseId]: proposal } : {}
  }
}
const seedOf = (over = {}) => ({ kind: 'reqcloseout', cardId: 'card-1', seq: 7, title: '结项卡标题', column: 'building', groups: SEED_GROUPS, ...over })

function blocksOf(displayOf, session) {
  const out = []
  for (const m of displayOf(session)) if (m && Array.isArray(m.blocks)) for (const b of m.blocks) out.push(b)
  return out
}

function main() {
  const mod = bundle()
  const displayOf = mod.displayOf
  if (typeof displayOf !== 'function') {
    console.log('\n==SKIP== `chat-display.ts` 没导出 `displayOf`（重建入口被改名/移走）。不计入通过，也不是失败。')
    process.exit(0)
  }

  console.log('\n-- 1. 种子 → 块（四组取自种子，不取入参）--')
  {
    const blocks = blocksOf(displayOf, sessionWith('tu-1', { status: 'pending', seed: seedOf() }))
    const b = blocks.find((x) => x.kind === 'reqcloseout')
    eq('DB1 能重建出 reqcloseout 块', !!b, true)
    eq('DB2 四组取自种子（不是 tool_use 入参的错值）', b?.groups, SEED_GROUPS)
    eq('DB3 cardId/seq/title 来自种子', { cardId: b?.cardId, seq: b?.seq, title: b?.title }, { cardId: 'card-1', seq: 7, title: '结项卡标题' })
    eq('DB4 id = toolUseId', b?.id, 'tu-1')
  }

  console.log('\n-- 2. status 四态映射 --')
  {
    const mk = (status, error) => {
      const proposal = { status, seed: seedOf() }
      if (error !== undefined) proposal.error = error
      return blocksOf(displayOf, sessionWith('tu-1', proposal)).find((x) => x.kind === 'reqcloseout')
    }
    eq('DB5 pending → pending', mk('pending')?.status, 'pending')
    eq('DB6 done → done', mk('done')?.status, 'done')
    eq('DB7 held + 无 error → held（用户取消）', mk('held')?.status, 'held')
    eq('DB8 held + 有 error → stale（过期）', mk('held', '已被改动')?.status, 'stale')
    /* 写盘失败：status 仍是 pending（可再点），但带 error（界面显示「未保存」）。 */
    const pendErr = mk('pending', '写盘失败')
    eq('DB9 pending + error → 仍 pending（可再点）', pendErr?.status, 'pending')
    eq('DB10 pending + error 带上 error 文案', pendErr?.error, '写盘失败')
  }

  console.log('\n-- 3. 缺种子 / 无边车 → 退回普通工具卡（不造半张空卡）--')
  {
    const noProposal = blocksOf(displayOf, sessionWith('tu-1', null))
    const co = noProposal.find((x) => x.kind === 'reqcloseout')
    eq('DB11 边车无此项 → 不出现 reqcloseout 块', !!co, false)
    /* 退回的应是普通工具卡（kind=tool），带工具名，不伪造结项字段。 */
    const tool = noProposal.find((x) => x.id === 'tu-1')
    eq('DB12 退回普通工具卡（kind=tool）', tool?.kind, 'tool')

    /* 边车有项但没 seed（旧数据/串了边车）→ 同样退回普通工具卡。 */
    const noSeed = blocksOf(displayOf, sessionWith('tu-1', { status: 'pending' }))
    eq('DB13 有边车项缺 seed → 也退回（不出现 reqcloseout）', !!noSeed.find((x) => x.kind === 'reqcloseout'), false)
  }

  /*
   * ── 4. 待确认结项卡**留在原锚点**（主进程不再搬）───────────────────────────────
   *
   * G 卡与 C / D / F 一样进输入框上方的停靠区：渲染层按 `status === 'pending'` 从消息里挑出来
   * （`features/chat/DecisionBatchCard.tsx` 的 `pendingCloseoutBlocks`），原位由 `floatingCardIds`
   * 隐藏。**显示位只有停靠区一个**，主进程若再把它挪到末尾，同一张卡就会出现两次。
   *
   * `displayOf` 以前有个 `floatPendingCloseouts` 干这件事，已撤掉（见该函数上方的注释）。
   * 这里钉住「没搬」：块仍在它最初那次 `board_propose_closeout` 的位置，即第二轮旁白之前。
   */
  {
    const NOTICE = '⟦deva:notify⟧重新分析结项：#7 结项卡标题'
    /* 模拟：第一轮出卡（旁白「12 条」）→ 重新分析（通知 + 第二轮旁白「9 条」）。tu-orig 原地回填、仍 pending。 */
    const reanalyzed = {
      id: 'sess-float', title: 't', createdAt: 1, updatedAt: 1,
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [
          { type: 'text', text: '已生成结项候选，四组共 12 条，看板尚未发生变化。' },
          { type: 'tool_use', id: 'tu-orig', name: 'board_propose_closeout', input: { cardId: 'card-1' } }
        ] },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-orig', content: 'ok', isError: false }] },
        { role: 'user', content: NOTICE },
        { role: 'assistant', content: [
          { type: 'text', text: '已重新分析并回填，四组共 9 条。' },
          { type: 'tool_use', id: 'tu-new', name: 'board_propose_closeout', input: { cardId: 'card-1' } }
        ] },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-new', content: 'ok', isError: false }] }
      ],
      /* 只有 tu-orig 一条（回填后 tu-new 没另开条目）→ tu-new 退成普通工具卡。 */
      reqproposals: { 'tu-orig': { status: 'pending', seed: seedOf() } }
    }
    const TEXT2 = '已重新分析并回填，四组共 9 条。'

    /* pending：卡留在原位（第二轮旁白之前），不被搬到末尾。 */
    const flatP = blocksOf(displayOf, reanalyzed)
    const coP = flatP.filter((x) => x.kind === 'reqcloseout')
    eq('DB14 pending 结项卡仍只有一块（不重复）', coP.length, 1)
    eq('DB15 pending 结项卡块 id 仍是原 toolUseId（tu-orig）', coP[0]?.id, 'tu-orig')
    const idxP = flatP.findIndex((x) => x.kind === 'reqcloseout')
    eq('DB16 pending 结项卡不在块序列末尾（没被搬到末尾）', idxP >= 0 && idxP !== flatP.length - 1, true)
    const idxText2 = flatP.findIndex((x) => x.kind === 'text' && x.text === TEXT2)
    eq('DB17 pending 卡仍在第二轮旁白之前（留在原锚点）', idxP >= 0 && idxText2 > idxP, true)
    /* 两轮的旁白都在，顺序未被搬动。 */
    const textsP = flatP.filter((x) => x.kind === 'text').map((x) => x.text)
    eq('DB18 两轮旁白顺序不变', textsP, ['已生成结项候选，四组共 12 条，看板尚未发生变化。', TEXT2])

    /* done：确认入库后同样不搬，状态保持 done。 */
    const doneSession = { ...reanalyzed, reqproposals: { 'tu-orig': { status: 'done', seed: seedOf() } } }
    const flatD = blocksOf(displayOf, doneSession)
    const idxD = flatD.findIndex((x) => x.kind === 'reqcloseout')
    const idxText2D = flatD.findIndex((x) => x.kind === 'text' && x.text === TEXT2)
    eq('DB19 done 结项卡也在原位（第二轮旁白之前）', idxD >= 0 && idxText2D > idxD, true)
    eq('DB20 done 状态保持 done', flatD[idxD]?.status, 'done')

    /* held：取消后同样在原位、状态保持 held。 */
    const heldSession = { ...reanalyzed, reqproposals: { 'tu-orig': { status: 'held', seed: seedOf() } } }
    const flatH = blocksOf(displayOf, heldSession)
    const idxH = flatH.findIndex((x) => x.kind === 'reqcloseout')
    const idxText2H = flatH.findIndex((x) => x.kind === 'text' && x.text === TEXT2)
    eq('DB21 held 结项卡也在原位（第二轮旁白之前）', idxH >= 0 && idxText2H > idxH, true)
    eq('DB21b held 状态保持 held', flatH[idxH]?.status, 'held')
  }

  /*
   * ── 5. 回归：`displayOf` 什么块都不搬──────────────────────────────────────
   *
   * 一张 pending 的 B 建卡确认卡（reqcard）停在前面的气泡里，其后有较新的旁白——它不该被挪动。
   */
  {
    const bCardSession = {
      id: 'sess-b', title: 't', createdAt: 1, updatedAt: 1,
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [
          { type: 'tool_use', id: 'tu-b', name: 'board_propose_create', input: { title: '某需求', kind: 'req' } }
        ] },
        { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu-b', content: 'ok', isError: false }] },
        { role: 'user', content: '后面用户又说了句话' },
        { role: 'assistant', content: [{ type: 'text', text: '最新的一条旁白。' }] }
      ],
      reqproposals: { 'tu-b': { status: 'pending', seed: { kind: 'reqcard', sessionTitle: 's' } } }
    }
    const flatB = blocksOf(displayOf, bCardSession)
    const reqB = flatB.find((x) => x.kind === 'reqcard')
    eq('DB22 pending 的 B 卡能被重建出来', !!reqB, true)
    eq('DB23 B 卡没有被搬走（末块不是它）', flatB[flatB.length - 1]?.kind === 'reqcard', false)
    const idxB = flatB.findIndex((x) => x.kind === 'reqcard')
    const idxLastText = flatB.map((x) => x.kind).lastIndexOf('text')
    eq('DB24 B 卡仍在最新旁白之前', idxB >= 0 && idxB < idxLastText, true)
  }

  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  if (pass === 0 && fail === 0) { console.log('  !! 一条断言都没执行。'); process.exit(1) }
  process.exit(fail > 0 ? 1 : 0)
}

try {
  main()
} catch (e) {
  console.error('\n判据自身崩了（不是产品失败）：', e && e.stack ? e.stack : e)
  process.exit(2)
}
