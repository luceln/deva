#!/usr/bin/env node
/**
 * 判据：#28 决策 `reason` 从决策数据 → DisplayBlock 全程不丢。
 *
 * ## 为什么要这条
 *
 * #28 的聚合卡（渲染层 `904ee21`）要求每行显示「所属卡号 + conclusion + reason」（已确认决策 D5）。
 * 界面当初显示不出 reason，不是界面漏了，是**协议里没带**：`DisplayBlock.reqdecision` 只有
 * `conclusion / stage / seq / cardTitle`。所以这条判据钉住整条链路上的每一跳：
 *
 *   board_propose_decision 入参 reason
 *     → `addDecision` 落 `card.decisions[].reason`（后端必填，`board_get` 读得到）
 *     → `seedForDecision` 把 reason 存进重建种子（边车 `reqproposals`）
 *     → `chat-display.ts` 的 `reqCardBlock` 重建 `DisplayBlock.reqdecision.reason`
 *
 * 外加两条回落：旧边车（M1 / M2 早期）种子没有 `reason` 时回落工具入参；两处都没有时给空串
 * （协议里 `reason` 是**必有字段**，不许出现 `undefined`——渲染层按必有写，不写缺省分支）。
 *
 * ## 取代对象的快照（`replaces`）
 *
 * 同一张 D 卡的另一个字段：这条候选打算取代哪条决策。它走同一条链（`addDecision` 的 `replaces`
 * → `seedForDecision` 的快照 → `DisplayBlock.reqdecision.replaces`），所以 R1–R10 也在这里断言；
 * 快照不带 `status`、没有取代意图时**键不出现**（渲染层按「在不在」决定出不出三选项）。
 *
 * ## 反向验证（`--break`）
 *
 * 打包期用 esbuild 在内存里改源文本（不动磁盘）：
 *  - `--break=display`：把 `chat-display.ts` 里的 `reason: seed.reason || str(a.reason)` 整行删掉
 *    → 「重建拿得到 reason」与「回落工具入参」两条应红；
 *  - `--break=seed`：把 `seedForDecision` 里的 `reason: decision.reason` 删掉
 *    → 「种子带 reason」与「重建拿得到 reason」两条应红（重建回落工具入参，若入参也没给就空串）。
 *  - `--break=replaces`：把 `seedForDecision` 里写 `replaces` 快照的那一行删掉
 *    → R1 / R2 / R4 应红；
 *  - `--break=replacesdisplay`：把 `chat-display.ts` 透传 `seed.replaces` 的那一行删掉
 *    → R4 应红（种子有、块没有 = 重开对话才看得到三选项）。
 *  - `--break=stream`：把**渲染层** `store/chat.tsx` 的 `reqBlockFromSeed` 里透传 `replaces`
 *    的那一行删掉 → R9 应红（流式卡静默丢字段，要重开对话才正常）。
 *  - `--break=batch`：把**渲染层** `DecisionBatchCard.tsx` 里那条 `replace:false` 载荷删掉
 *    → R10 应红（批量卡里的取代候选只能默认「确认即取代」）。
 *
 * 破坏后仍全绿 = 这条判据量不到缺陷（假绿），脚本自己报错。
 *
 * 用法：
 *   node .deva/qa/check-decision-reason.cjs
 *   node .deva/qa/check-decision-reason.cjs --break=display
 *   node .deva/qa/check-decision-reason.cjs --break=seed
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'decision-reason')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const NOW = 1700000000000
const REASON = '同一个失败在三个页面有四种说法，用户以为是四件不同的事'

/* ── 隔离 DEVA_HOME + 一张卡（seedForDecision / addDecision 都要它）────────── */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-reason-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) {
  fs.mkdirSync(process.env[k], { recursive: true })
}
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
const BOARD = path.join(process.env.DEVA_HOME, 'board.json')
const CARD = {
  id: 'card-1',
  seq: 7,
  title: '失败文案统一改写为规范用语',
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' }
}
fs.writeFileSync(BOARD, JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'P' }], cards: [CARD] }, null, 2))

/* ── 打包（可选破坏）──────────────────────────────────────────────────────── */
function bundle() {
  const patches = {
    display: (src) => src.replace(/^.*reason: seed\.reason \|\| str\(a\.reason\),.*$/m, ''),
    seed: (src) => src.replace(/^\s*reason: decision\.reason,$/m, ''),
    /* 取代快照两跳各一个破坏点：种子不带 → 块也拿不到；只有显示端漏 → 种子有、块没有。 */
    replaces: (src) => src.replace(/^.*\.\.\.\(target \?.*$/m, ''),
    replacesdisplay: (src) => src.replace(/^.*\.\.\.\(seed\.replaces \?.*$/m, '')
  }
  /*
   * 用 onLoad 在打包期改源文本：**同步 API（buildSync）不支持 plugin**，所以这里走异步
   * `esbuild.build`（`main` 是 async 函数，`bundle()` 用 `await` 拿结果）。
   */
  const plugin = {
    name: 'break',
    setup(build) {
      build.onLoad({ filter: /(chat-display|req-proposal)\.ts$/ }, (args) => {
        let contents = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'display' && args.path.endsWith('chat-display.ts')) contents = patches.display(contents)
        if (BREAK === 'seed' && args.path.endsWith('req-proposal.ts')) contents = patches.seed(contents)
        if (BREAK === 'replaces' && args.path.endsWith('req-proposal.ts')) contents = patches.replaces(contents)
        if (BREAK === 'replacesdisplay' && args.path.endsWith('chat-display.ts'))
          contents = patches.replacesdisplay(contents)
        return { contents, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SVC, 'req-proposal.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'board-decision.ts'))}\n`
  )
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent',
      alias: { electron: STUB },
      plugins: [plugin],
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    .then((b) => {
      const Module = require('module')
      const m = new Module()
      m._compile(b.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
      return m.exports
    })
    .finally(() => {
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
    })
}

let pass = 0
let fail = 0
const assert = (n, cond, d) => {
  if (cond) {
    pass++
    console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
  }
}

async function main() {
  const M = await bundle()
  const AI = { id: 'general', name: 'General' }
  /* 人：`isHuman` 认 `kind: 'human'` + `id: 'user'`（见 `board-store.ts`）；驳回只能人来点。 */
  const HUMAN = { kind: 'human', id: 'user', name: '本机用户' }
const toolUse = (id, args) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name: 'board_propose_decision', input: args }]
})
const rebuild = (messages, reqproposals) =>
  M.toDisplayMessages(messages, { reqproposals }).flatMap((m) => m.blocks).find((b) => b.kind === 'reqdecision')

/* ── 1. 第一跳：addDecision 把 reason 落进 card.decisions[] ────────────────── */
const added = M.addDecision(
  'card-1',
  { conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, scope: 'renderer/i18n', stage: 'semantic', status: 'proposed' },
  AI
)
assert('D1 addDecision 写成功', added.ok === true, JSON.stringify(added).slice(0, 80))
const disk = JSON.parse(fs.readFileSync(BOARD, 'utf8')).cards[0]
assert(
  'D2 决策数据里 reason 就是原话（board_get 读到的就是它）',
  disk.decisions[0]?.reason === REASON,
  String(disk.decisions[0]?.reason).slice(0, 40)
)

/* ── 2. 第二跳：seedForDecision 把 reason 带进重建种子 ─────────────────────── */
const seed = M.seedForDecision('card-1', { conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, stage: 'semantic' })
assert('D3 seedForDecision 带上 reason', seed?.reason === REASON, String(seed?.reason).slice(0, 40))
assert('D4 种子里 conclusion / stage 未受影响', seed?.conclusion === '失败原因统一用「无法 + 动词」句式' && seed?.stage === 'semantic')

/* ── 3. 第三跳：重开重建的 DisplayBlock 拿得到 reason ─────────────────────── */
const args = { cardId: 'card-1', conclusion: '失败原因统一用「无法 + 动词」句式', reason: REASON, scope: 'renderer/i18n', stage: 'semantic' }
const blk = rebuild([toolUse('tu1', args)], { tu1: { status: 'pending', seed } })
assert('D5 重建出的是 reqdecision 块', blk?.kind === 'reqdecision', blk?.kind)
assert('D6 DisplayBlock.reqdecision.reason 与决策数据一致（全程不丢）', blk?.reason === REASON, String(blk?.reason).slice(0, 40))

/* ── 4. 旧边车回落：种子没 reason 时读工具入参 ─────────────────────────────── */
const oldSeed = { ...seed }
delete oldSeed.reason
const oldBlk = rebuild([toolUse('tu2', args)], { tu2: { status: 'pending', seed: oldSeed } })
assert('D7 旧边车（种子缺 reason）→ 回落工具入参', oldBlk?.reason === REASON, String(oldBlk?.reason).slice(0, 40))

/* ── 5. 两处都没有 → 空串，不许 undefined ──────────────────────────────────── */
const bareBlk = rebuild(
  [toolUse('tu3', { cardId: 'card-1', conclusion: '只有结论', stage: 'detail' })],
  { tu3: { status: 'pending', seed: oldSeed } }
)
assert('D8 种子与入参都没有 reason → 空串（协议必有字段，不许 undefined）', bareBlk?.reason === '', JSON.stringify(bareBlk?.reason))

/* ── 6. reason 不参与确认路径（确认仍按 conclusion 认目标）──────────────────── */
const accepted = rebuild(
  [toolUse('tu4', args)],
  { tu4: { status: 'accepted', seed } }
)
assert('D9 终态（accepted）重建仍带着 reason', accepted?.reason === REASON && accepted?.status === 'accepted', String(accepted?.status))

/*
 * ── 7. 种子是唯一真源：与工具入参冲突时取种子 ────────────────────────────────
 *
 * 这一条同时是「第二跳」的反向锚：若 `seedForDecision` 漏了 reason，重建会静默落到入参上，
 * 界面看似正常——但流式铸卡（读种子）与重开重建（读入参）就成了两份数据源。
 * 这里故意让两边不一致，钉住「读种子」。
 */
const stale = rebuild(
  [toolUse('tu5', { ...args, reason: '入参里那份旧理由（用户编辑前的）' })],
  { tu5: { status: 'pending', seed } }
)
assert('D10 种子与入参冲突时取种子（单一真源，不是两处拼）', stale?.reason === REASON, String(stale?.reason).slice(0, 40))

/*
 * ── 8. 取代对象的快照（`replaces`）──────────────────────────────────────────
 *
 * 会话里那张 D 卡要说清「将取代『旧结论』」，用户才知道「确认并让旧的失效」与「只采纳新的」
 * 各自会发生什么。它跟 `reason` 走同一条链，同样必须是**种子里的快照**而不是回查看板：
 * 旧条事后被改结论 / 被删，历史卡不该跟着变。
 *
 * 快照刻意**不带 `status`**：状态是活数据，快照里存一份会让界面按旧值判断
 * 「这条还能不能被取代」。这里把键集合钉死，多写一个字段就红。
 */
const oldDec = disk.decisions[0]
const added2 = M.addDecision(
  'card-1',
  {
    conclusion: '改用短句重写失败提示',
    reason: '旧口径在三个页面读起来像四件事',
    scope: 'renderer/i18n',
    stage: 'detail',
    status: 'proposed',
    replaces: oldDec.id
  },
  AI
)
assert('R0 新候选带 replaces 写成功（前提）', added2.ok === true, JSON.stringify(added2).slice(0, 80))
const newDecId = added2.ok ? added2.card.decisions[added2.card.decisions.length - 1].id : 'none'
const seedReplacing = M.seedForDecision('card-1', {
  conclusion: '改用短句重写失败提示',
  reason: '旧口径在三个页面读起来像四件事',
  stage: 'detail',
  decisionId: newDecId,
  replacesDecisionId: oldDec.id
})
assert(
  'R1 种子带上 replaces，id 指向被取代的那条',
  seedReplacing?.replaces?.id === oldDec.id,
  JSON.stringify(seedReplacing?.replaces)
)
assert(
  'R2 快照抄的是**旧条**的结论与理由（不是新条的）',
  seedReplacing?.replaces?.conclusion === oldDec.conclusion && seedReplacing?.replaces?.reason === oldDec.reason,
  JSON.stringify({ conclusion: seedReplacing?.replaces?.conclusion, reason: String(seedReplacing?.replaces?.reason).slice(0, 20) })
)
assert(
  'R3 快照只有 id / conclusion / reason / status 四个键（状态是发起时刻的，不存实时值）',
  JSON.stringify(Object.keys(seedReplacing?.replaces ?? {}).sort()) === JSON.stringify(['conclusion', 'id', 'reason', 'status']),
  JSON.stringify(Object.keys(seedReplacing?.replaces ?? {}))
)
assert(
  'R3b 快照里的 status 是「待确认」（目标当时的状态）',
  seedReplacing?.replaces?.status === 'proposed',
  String(seedReplacing?.replaces?.status)
)
const blkReplacing = rebuild([toolUse('tu6', { cardId: 'card-1', conclusion: '改用短句重写失败提示', stage: 'detail' })], {
  tu6: { status: 'pending', seed: seedReplacing }
})
assert(
  'R4 重建的块带着同一份快照（流式与重开看到的是同一句「将取代『…』」）',
  JSON.stringify(blkReplacing?.replaces) === JSON.stringify(seedReplacing?.replaces),
  JSON.stringify(blkReplacing?.replaces)
)

/* 没有取代意图：两处都**不能有这个键**，渲染层要按「在不在」决定出不出三选项。 */
const seedPlain = M.seedForDecision('card-1', { conclusion: '只采纳新的', reason: '旧的留着', stage: 'detail' })
assert('R5 没有取代意图 → 种子里没有 replaces 这个键', seedPlain !== null && !('replaces' in seedPlain), Object.keys(seedPlain ?? {}).join(','))
const blkPlain = rebuild([toolUse('tu7', { cardId: 'card-1', conclusion: '只采纳新的', stage: 'detail' })], {
  tu7: { status: 'pending', seed: seedPlain }
})
assert('R6 块里也没有这个键（不是 `replaces: undefined`）', blkPlain !== null && !('replaces' in blkPlain), Object.keys(blkPlain ?? {}).join(','))
const seedGhost = M.seedForDecision('card-1', {
  conclusion: 'x',
  reason: 'y',
  stage: 'detail',
  replacesDecisionId: 'no-such-decision'
})
assert('R7 指向不存在的决策 → 不给空壳（键不出现，免得界面画「将取代『』」）', seedGhost !== null && !('replaces' in seedGhost), Object.keys(seedGhost ?? {}).join(','))

/* 旧边车（本轮之前写下的种子整条没有 replaces）→ 块上也没有；D 卡退回两选项，默认行为仍是取代。 */
const legacySeed = { ...seedReplacing }
delete legacySeed.replaces
const oldSidecarBlk = rebuild([toolUse('tu8', { cardId: 'card-1', conclusion: '改用短句重写失败提示', stage: 'detail' })], {
  tu8: { status: 'pending', seed: legacySeed }
})
assert('R8 旧边车（种子无 replaces）重建不带这个键，不回落去查板', oldSidecarBlk !== null && !('replaces' in oldSidecarBlk), Object.keys(oldSidecarBlk ?? {}).join(','))

/* ── R9：流式铸卡这条路（**渲染层** `reqBlockFromSeed`）也必须透传 replaces ──
 * 主进程重建（R4）早就带；但 AI 刚提议那一刻，块是渲染层按种子自己拼的（`store/chat.tsx`）。
 * `DisplayBlock.replaces` 是可选字段，那条逐字段手抄的路径漏抄它 TS 也不报错——会**静默丢**，
 * 于是流式卡不显示「将取代『…』」、也出不了三选项，要重开一次对话（走主进程重建）才正常。
 * 这里钉住那一行透传；`--break=stream` 把它删掉，这条必须变红。 */
let chatStoreSrc = fs.readFileSync(
  path.join(REPO, 'apps', 'desktop', 'src', 'renderer', 'src', 'store', 'chat.tsx'),
  'utf8'
)
if (BREAK === 'stream')
  chatStoreSrc = chatStoreSrc.replace('...(seed.replaces ? { replaces: seed.replaces } : {})', '')
assert(
  'R9 流式块（reqBlockFromSeed）透传 replaces，AI 刚提议时不用重开对话',
  chatStoreSrc.includes('...(seed.replaces ? { replaces: seed.replaces } : {})'),
  chatStoreSrc.includes('...(seed.replaces ? { replaces: seed.replaces } : {})') ? '有透传行' : '缺 replaces 透传'
)

/* ── R10：**批量卡**（`DecisionBatchCard.tsx`）逐条确认时也要能带 `replace:false` ──
 * 单条卡（R9 那条链）已能选「仅采纳新的」；聚合卡当初逐条 `resolveReq(d.id,'accept')` 不带载荷，
 * 于是一份批量里出现取代候选时只能默认「确认即取代」，用户没法保留旧结论。这里钉住那一行：
 * 带 `replaces` 且被勾成「仅采纳新的」的候选，确认时带 `{ replace: false }`。
 * `--break=batch` 把它删掉，这条必须变红。 */
let batchSrc = fs.readFileSync(
  path.join(REPO, 'apps', 'desktop', 'src', 'renderer', 'src', 'features', 'chat', 'DecisionBatchCard.tsx'),
  'utf8'
)
const BATCH_PAYLOAD = "decision === 'accept' && keepNew[d.id] ? { replace: false } : undefined"
if (BREAK === 'batch') batchSrc = batchSrc.replace(BATCH_PAYLOAD, 'undefined')
assert(
  'R10 批量卡确认带 replaces 的候选时能带 replace:false（仅采纳新的）',
  batchSrc.includes(BATCH_PAYLOAD),
  batchSrc.includes(BATCH_PAYLOAD) ? '有载荷行' : '缺 replace:false 载荷'
)

/*
 * ── 11. 拒绝「取代已驳回 / 已失效」的目标（提议阶段就拦）──────────────────────
 *
 * 真机复现过的一种静默失效：AI 把一条已驳回的决策 id 传给 `supersedesDecisionId`，提议照样通过，
 * 卡上还写着「将取代一条已确认决策」；点确认后新条静默落 `confirmed`、旧条一字未动
 * （确认流里「旧条仍可被取代才做第二笔」那个条件直接跳过），回执只说「已入库」。
 * 用户以为自己取代了别人，实际什么都没发生——没有任何人告诉他。
 *
 * 所以在提议阶段就拒（`invalid-target`，与 `not-found` 分开：后者会让模型以为自己查错板了）。
 * 判据两条：**被拒** + **磁盘业务字段零变化**（比整份字节：这里没有任何别的写入会掺进来，
 * 若将来有，改成比 `cards[0].decisions` 的长度与逐条 id）。
 */
const rejectDec = M.addDecision(
  'card-1',
  { conclusion: '被驳回的决策', reason: '先驳回的理由', scope: 'renderer', stage: 'detail', status: 'proposed' },
  AI
)
assert('Q0 造一条决策再驳回（前提）', rejectDec.ok === true, JSON.stringify(rejectDec).slice(0, 80))
const rejectId = rejectDec.card.decisions[rejectDec.card.decisions.length - 1].id
M.setDecisionStatus('card-1', rejectId, { status: 'rejected', rejectReason: '用户先驳回' }, HUMAN)
const beforeBad = fs.readFileSync(BOARD, 'utf8')
const badReplaces = M.addDecision(
  'card-1',
  {
    conclusion: '试图取代已驳回',
    reason: '不该通过的理由',
    scope: 'renderer',
    stage: 'detail',
    status: 'proposed',
    replaces: rejectId
  },
  AI
)
assert(
  'Q1 取代已驳回的决策 → 提议被拒（invalid-target，不静默通过）',
  badReplaces.ok === false && badReplaces.reason === 'invalid-target',
  JSON.stringify(badReplaces).slice(0, 140)
)
const sameBytes = fs.readFileSync(BOARD, 'utf8') === beforeBad
assert('Q2 被拒时 board.json 业务字段零变化（没有任何新决策落盘）', sameBytes, sameBytes ? '字节相同' : 'board.json 被改写')

/* 已失效的目标同理（文案要区分「已驳回」与「已失效」，用户才知道该怎么办）。 */
const supA = M.addDecision(
  'card-1',
  { conclusion: '将被标失效的决策', reason: '它的理由', scope: 'renderer', stage: 'detail', status: 'proposed' },
  AI
)
const supB = M.addDecision(
  'card-1',
  { conclusion: '取代它的决策', reason: '新理由', scope: 'renderer', stage: 'detail', status: 'proposed' },
  AI
)
const supAId = supA.card.decisions[supA.card.decisions.length - 1].id
const supBId = supB.card.decisions[supB.card.decisions.length - 1].id
M.setDecisionStatus('card-1', supAId, { status: 'superseded', supersedes: supBId }, HUMAN)
const badSuperseded = M.addDecision(
  'card-1',
  { conclusion: '试图取代已失效', reason: '不该通过的理由', scope: 'renderer', stage: 'detail', status: 'proposed', replaces: supAId },
  AI
)
assert(
  'Q3 取代已失效的决策 → 同样 invalid-target，且文案说「已失效」',
  badSuperseded.ok === false &&
    badSuperseded.reason === 'invalid-target' &&
    /已失效/.test(badSuperseded.message ?? ''),
  JSON.stringify(badSuperseded).slice(0, 140)
)

try {
  fs.rmSync(ROOT, { recursive: true, force: true })
} catch {
  /* ignore */
}

if (BREAK) {
  /* 破坏模式：必须有断言变红，否则说明判据量不到缺陷（假绿）。 */
  const effective = fail > 0
  console.log(`\n反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：PASS ${pass} / FAIL ${fail}`)
  process.exit(effective ? 0 : 1)
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}

main()