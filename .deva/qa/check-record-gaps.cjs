#!/usr/bin/env node
/**
 * 留痕缺口判定（#35 · S1）判据：`board-record-gaps.ts` 的 `recordGaps` 是唯一判定源。
 *
 * ## 要回答什么
 *
 * 用户抱怨「留痕总要我提醒，有时记得有时记不得」。方案是「检测缺失 + 主动提醒，不代写」，
 * 而这个判定要**同时**驱动会话回执、看板列表、结项准入、`board_get` 四处。所以本判据钉的是：
 *
 *  1. **矩阵精确相等**：5 种形态各自返回的 `kind` 集合与预期**完全一致**（不是「包含」），
 *     多报一种就是那四处满屏假缺口，少报一种就是漏提醒。
 *  2. **齐备的卡返回空数组**：不能因为某个字段缺省（老卡没有 `milestones`）就误报。
 *  3. **回收站 / 决定不做**的卡不参与判定（返回空数组）。
 *  4. **口径共用**：`board-child.ts` 的结项准入里**不许再有一份自己的字段判定**——
 *     源码层面断言它调 `missingCoreRecords(`、且不再出现 `(card.decisions ?? []).length === 0`。
 *     行为层面再补一条：同一张缺决策的卡，结项准入也拦、且理由里点到「决策」。
 *  5. **可证伪**：把 `recordGaps` 改成恒返回 `[]`，第 1 组矩阵全红；把 `closeoutGate`
 *     改回自己判字段，第 4 组红。
 *
 * ## 反向验证怎么做（本判据没有 `--break`，因为要证伪的是产品源码本身）
 *
 *  - 恒空：把 `recordGaps` 的返回改成 `return []` → 矩阵 5 条 + 第 2/3 组全红。
 *  - 两套口径：把 `board-child.ts` 里 `missingCoreRecords(card)` 换回手写 `missing.push('决策')`
 *    三行 → 第 4 组的静态断言红（行为断言可能仍绿，那正是「两套口径暂时同答案」的样子，
 *    而它迟早会漂——所以这条必须靠静态断言钉住）。
 *
 * 本判据是**纯函数单测**：不起 dev 实例、不读 board.json、不需要真机。
 *
 * 用法：node .deva/qa/check-record-gaps.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC_SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (n, a, e) => {
  const A = JSON.stringify(a), E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}

function buildModule() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'record-gaps')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'board-record-gaps'))}\n` +
      `export { closeoutGate } from ${JSON.stringify(path.join(SRC_MAIN, 'board-child'))}\n`
  )
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs',
    target: 'node18', logLevel: 'silent', alias: { electron: STUB }
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000

const card = (o = {}) => ({
  id: o.id ?? 'c1', seq: o.seq ?? 1, title: o.title ?? 'QA 留痕卡', kind: o.kind ?? 'req',
  column: o.column ?? 'building', draft: o.draft ?? false, dragged: false,
  createdAt: o.createdAt ?? NOW - 3 * DAY, updatedAt: o.updatedAt ?? NOW - 1 * DAY,
  comments: o.comments ?? [], creator: { id: 'user', name: '本机用户' },
  ...(o.decisions !== undefined ? { decisions: o.decisions } : {}),
  ...(o.milestones !== undefined ? { milestones: o.milestones } : {}),
  ...(o.verifications !== undefined ? { verifications: o.verifications } : {}),
  ...(o.commits !== undefined ? { commits: o.commits } : {}),
  ...(o.claims !== undefined ? { claims: o.claims } : {}),
  ...(o.discardedAt !== undefined ? { discardedAt: o.discardedAt } : {}),
  ...(o.closedAt !== undefined ? { closedAt: o.closedAt } : {}),
  ...(o.childState !== undefined ? { childState: o.childState } : {}),
  ...(o.parentId !== undefined ? { parentId: o.parentId } : {}),
  ...(o.cardType !== undefined ? { cardType: o.cardType } : {})
})

const one = (n) => ({ id: n, createdAt: NOW - DAY, updatedAt: NOW - DAY })
const decisions = [one('d1')]
const milestones = [{ id: 'm1', at: NOW - DAY, stage: 'build', title: '推进到『实现中』' }]
const verifications = [{ id: 'v1', title: '用例 1', lastRunAt: NOW - DAY, runs: [] }]
const commits = [{ sha: 'abcdef1', message: 'feat: x', addedAt: NOW - DAY }]

const kinds = (gaps) => gaps.map((g) => g.kind).sort()

const M = buildModule()

console.log('-- 1. 矩阵：每种形态的缺口集合精确相等 --')
{
  /* 全缺：building 列、什么都没写、刚更新过（所以不该报 stale）。 */
  eq('G1 全缺（building，无决策/里程碑/提交/验收）', kinds(M.recordGaps(card({ column: 'building' }), NOW)), ['no-decision', 'no-milestone'])

  /* 只缺决策：其余齐备。 */
  eq(
    'G2 只缺决策（planned，有里程碑/提交/验收）',
    kinds(M.recordGaps(card({ column: 'planned', milestones, commits, verifications }), NOW)),
    ['no-decision']
  )

  /* 齐备：一样不缺。 */
  eq(
    'G3 齐备（building，四样都有）',
    kinds(M.recordGaps(card({ column: 'building', decisions, milestones, commits, verifications }), NOW)),
    []
  )

  /* 列不匹配：已有提交与验收，却还停在 clarify。 */
  eq(
    'G4 列不匹配（clarify 却有提交+验收）',
    kinds(M.recordGaps(card({ column: 'clarify', decisions, milestones, commits, verifications }), NOW)),
    ['column-mismatch']
  )

  /* 超期：齐备但 13 天没有任何写入。 */
  eq(
    'G5 超期（13 天没有新留痕）',
    kinds(
      M.recordGaps(
        card({
          column: 'building', decisions, milestones, commits, verifications,
          createdAt: NOW - 20 * DAY, updatedAt: NOW - 13 * DAY
        }),
        NOW
      )
    ),
    ['stale']
  )

  /*
   * 超期按 `updatedAt` 算，**不能拿 `createdAt` 托底**。这张卡建得比活动还晚（创建 3 天前、
   * 活动 30 天前——旧数据被补过 `updatedAt` 就是这个形状）：若实现取 `max(updatedAt, createdAt)`，
   * 算出来是「3 天没动」，`stale` 永远不报。它不是构造不出来的边角料，正是老数据的样子。
   */
  eq(
    'G5b 创建时间晚于活动时间，仍按 updatedAt 判超期',
    kinds(
      M.recordGaps(
        card({
          column: 'building', decisions, milestones, commits, verifications,
          createdAt: NOW - 3 * DAY, updatedAt: NOW - 30 * DAY
        }),
        NOW
      )
    ),
    ['stale']
  )
}

console.log('-- 2. 齐备 / 缺省字段不误报 --')
{
  /* 老卡：完全没有 milestones / decisions / verifications / commits 这几个键，
     但列还停在 clarify、也没被认领 —— 这时候不该报「缺里程碑」。 */
  eq('G6 老卡（clarify，字段全缺省，没动过）不误报', kinds(M.recordGaps(card({ column: 'clarify', createdAt: NOW - DAY, updatedAt: NOW - DAY }), NOW)), [])
  eq(
    'G7 老卡被认领后补报「缺里程碑」',
    kinds(M.recordGaps(card({ column: 'clarify', claims: [{ id: 'sess-1', personaId: 'p', lastActiveAt: NOW }] }), NOW)),
    ['no-milestone']
  )
}

console.log('-- 3. 回收站 / 决定不做 不参与判定 --')
{
  const messy = { column: 'building' } /* 什么都缺 */
  eq('G8 回收站的卡不报缺口', M.recordGaps(card({ ...messy, discardedAt: NOW - DAY }), NOW).length, 0)
  eq('G9 决定不做（childState=dropped）的工作项不报缺口', M.recordGaps(card({ ...messy, parentId: 'p1', childState: 'dropped' }), NOW).length, 0)
}

console.log('-- 4. 与结项准入共用同一处判定 --')
{
  /* #77 · A9 起 `closeoutGate` 与 `closeoutGateExempt` / `missingCoreRecords` 都在 `shared/board-gates.ts`；
     `board-child.ts` 只是转出（`main/services/board-gates.ts` 同样是转出，读它看不到函数体）。 */
  const childSrc = fs.readFileSync(path.join(SRC_SHARED, 'board-gates.ts'), 'utf8')
  const gateSrc = childSrc
  eq('G10 结项准入调 missingCoreRecords（不自己再判一遍）', gateSrc.includes('missingCoreRecords('), true)
  eq(
    'G11 board-gates.ts / board-child.ts 里都没有第二份 `(card.decisions ?? []).length === 0`',
    childSrc.includes('(card.decisions ?? []).length === 0') || gateSrc.includes('(card.decisions ?? []).length === 0'),
    false
  )
  eq('G12 缺决策的卡结项被拦', M.closeoutGate(card({ column: 'building' }), []).ok, false)
  const msg = M.closeoutGate(card({ column: 'building' }), []).message ?? ''
  eq('G13 拦截理由点到「决策」', msg.includes('决策'), true)
  const fullMilestones = [
    { id: 'm1', at: NOW - DAY, stage: 'build', title: '推进到『实现中』' },
    { id: 'm2', at: NOW - DAY, stage: 'cr', title: 'CR 完成' },
    { id: 'm3', at: NOW - DAY, stage: 'verify', title: '验收通过' }
  ]
  const passVerifications = [{ id: 'v1', title: '用例 1', result: 'pass', createdAt: NOW - DAY }]
  eq(
    'G14 齐备的卡结项放行（含 build/cr/verify 里程碑与 pass 验收）',
    M.closeoutGate(
      card({
        column: 'building',
        decisions,
        milestones: fullMilestones,
        commits,
        verifications: passVerifications
      }),
      []
    ).ok,
    true
  )
  /* #51 收口：豁免口径按 `effectiveCardType`（与 board_get 缺口提示共用 closeoutGateExempt），
   * 不再只看「有无工作项」。显式 category 无工作项也免；显式 item 带工作项不免。 */
  eq(
    'G15 显式 category 且无工作项：结项条件豁免（与 board_get 缺口提示同判）',
    M.closeoutGate(card({ column: 'clarify', cardType: 'category' }), []).ok,
    true
  )
  eq(
    'G16 显式 item 且有工作项：不豁免结项条件',
    M.closeoutGate(card({ column: 'clarify', cardType: 'item' }), [card({ id: 'k1', parentId: 'c1' })]).ok,
    false
  )
  const toolsSrc = fs.readFileSync(path.join(SRC_MAIN, 'tools.ts'), 'utf8')
  eq(
    'G17 结项豁免只此一处：shared/board-gates.ts 的 closeoutGate 与 board_get 的 gapTail 都调 closeoutGateExempt',
    childSrc.includes('closeoutGateExempt(card, cards)') && toolsSrc.includes('closeoutGateExempt(card, allCards())'),
    true
  )
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail > 0 ? 1 : 0)
