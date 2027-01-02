#!/usr/bin/env node
/**
 * #51 推进门判据：多列推进逐门证据、拒绝零写入、`maxReachable`、质量门关仍校验证据、
 * 确认时重新评估、人类强推带缺口记录、事务 persist 失败还原内存与 revision 指纹。
 *
 * ## 场景（每个场景独立子进程 + 独立 DEVA_HOME）
 *
 *  1. `multi-pass`           人类一次推 clarify → building（证据齐）：三列逐门通过、三列里程碑各一条、一次落盘。
 *  2. `blocked-zero-write`   反向红：clarified 门缺证据（未解决一级评论）→ 整体拒绝目标列、零写入、`maxReachable`。
 *  3. `proposed-only`        planned 门只有 proposed 决策 → 拒绝、零写入（不能拿 proposed 充 confirmed）。
 *  4. `gate-off-evidence`    qualityGates 全关只免 F 卡，证据校验仍执行（缺口拒；证据齐直接落盘不出卡）。
 *  5. `gate-interval`        质量门按「经过区间」扫：只有中间 planned 开着也出 F 卡；区间全关才直接写。
 *  6. `confirm-invalidated`  F 卡确认时当场重估证据（不看 seed.gates 旧快照）→ 失效拒绝、零写板、卡 held + 回灌。
 *  7. `confirm-target-change` 确认 payload 带 `target` 改推更远的列 → 按新目标走门并落盘。
 *  8. `confirm-stale`        确认前卡被拖走 → `seed.from !== card.column` stale 逻辑保留、零写板。
 *  9. `force-human`          人类带缺口强推 → 推进成功 + 一条 `advance-force` 系统记录；AI 强推被拒。
 * 10. `persist-rollback`     反向红：persist 失败 → `advanceCard` / `setColumn` / `setColumnWithNote` /
 *                             `restoreColumn` 还原内存、`revision` 与 `cardContentHashes`
 *                             （下次成功只 +1）；无半成品落盘。
 * 11. `bypass-paths`        反向红：`setColumnWithNote` 与 `restoreColumn` 的向前目标不得绕过推进门
 *                            （证据缺口与证据齐都拒、AI 一步也拒、零写入）；向后 / 取消 / 同列仍可写。
 *                           反向注入：--break=c 去掉 setColumnWithNote 及其兜底 `applySetColumn` 的
 *                           向前拒、--break=d 去掉 restoreColumn 的向前拒 → bypass-paths 变红。
 * 12. `ai-multi-pass`       #51 决策：AI 也可一次跨多列（质量门全关、证据齐）→ 直接落盘、
 *                           经过三列各一条里程碑、回执逐列说明；**AI / 人类直接 `setColumn` 前向与
 *                           `updateCard` 前向都被拒**（`advanceCard` 是唯一向前写入口）；
 *                           单格推进（回执「已自动回刷一条」）不回归。
 *                           反向注入：--break=f 去掉 `applySetColumn` 的向前守卫 → AM7 / AM8 变红。
 * 13. `ai-multi-gates-on`   AI 跨多列且经过区间有质量门开着 → 只出一张 F 卡、零写盘、种子带逐门证据；
 *                           用户确认后一次落三列、逐列里程碑。
 * 14. `ai-multi-blocked`    反向红：AI 跨多列证据不齐（clarified 有未解决评论 / building 缺验收标准）→
 *                           整体拒绝、零写入、回执带逐门 ✓/✗ 与 maxReachable。
 *                           反向注入：--break=e 把「AI 跨格 forbidden」加回去 → ai-multi-pass 变红。
 *
 * 用法：node .deva/qa/check-board-multi-advance.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : ''

const NOW = 1700000000000
const HUMAN = { kind: 'human', id: 'user', name: '本机用户' }
const AI = { kind: 'ai', id: 'ai-1', name: 'AI' }

const ALL_GATES = { qualityGates: { clarified: true, planned: true, building: true } }

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

async function buildBundle(breakMode) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-multi-advance')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, breakMode ? `bundle-break-${breakMode}.cjs` : 'bundle.cjs')
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as cardMod from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}`,
      `export * as advanceMod from ${JSON.stringify(path.join(SVC, 'board-advance.ts'))}`,
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as chatStore from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`
    ].join('\n')
  )
  const breakPlugin = {
    name: 'break-multi-advance',
    setup(build) {
      if (breakMode === 'a') {
        /* a：推进门判失败后仍然照常写入（去掉题头那道拦截）→ blocked-zero-write 必须变红。 */
        build.onLoad({ filter: /services[\\/]board-advance\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = 'if (!check.ok && !forced) {'
          if (!src.includes(anchor)) throw new Error('break a 锚点没命中：' + anchor)
          src = src.replace(anchor, 'if (false) {')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'b') {
        /* b：persist 失败时不做事务回滚 → persist-rollback 必须变红（内存 / revision 没还原）。 */
        build.onLoad({ filter: /services[\\/]board-tx\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const re = /if \(!persistImpl\(\)\) \{\s*restoreImpl\(before\)/
          if (!re.test(src)) throw new Error('break b 锚点没命中：persist 失败回滚分支')
          src = src.replace(re, 'if (!persistImpl()) {')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'c' || breakMode === 'd') {
        /*
         * c / d：把两条入口的「向前拒」掐掉 → bypass-paths 必须变红。
         * c 针对 setColumnWithNote，d 针对 restoreColumn（两个锚点不同，各掐各的）。
         * c 还要同时掐掉 `applySetColumn` 的向前守卫：那是兜底的真守卫，只掐入口那层检查
         * 仍会被它拒成 invalid，W1-W4 反而看起来全绿（分层防御会把注入掩盖掉）。
         */
        build.onLoad({ filter: /services[\\/]board-card\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor =
            breakMode === 'c'
              ? 'if (isForwardColumn(cur.column, column)) {'
              : 'if (isForwardColumn(c.column, snapshot.column)) {'
          if (!src.includes(anchor)) throw new Error(`break ${breakMode} 锚点没命中：` + anchor)
          src = src.replace(anchor, 'if (false) {')
          if (breakMode === 'c') {
            const guard = 'if (isForwardColumn(c.column, column)) {'
            if (!src.includes(guard)) throw new Error('break c 兜底守卫锚点没命中：' + guard)
            src = src.replace(guard, 'if (false) {')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'e') {
        /* e：把「AI 跨格 forbidden」加回 advanceCard → ai-multi-pass 必须变红（跨列又被拒）。 */
        build.onLoad({ filter: /services[\\/]board-advance\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = 'const check = evaluateAdvance(c, target, gateOpts())'
          if (!src.includes(anchor)) throw new Error('break e 锚点没命中：' + anchor)
          const inject =
            `if (!isHuman(caller) && toIdx - fromIdx > 1) {\n` +
            `    return { ok: false, reason: 'forbidden', message: 'break-e: AI 只能推一格', card: c, gates: [], maxReachable: null }\n` +
            `  }\n  `
          src = src.replace(anchor, inject + anchor)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'f') {
        /* f：去掉 applySetColumn 的向前守卫 → ai-multi-pass 的 AM7 / AM8 必须变红（直接 setColumn 又能向前）。 */
        build.onLoad({ filter: /services[\\/]board-card\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = 'if (isForwardColumn(c.column, column)) {'
          if (!src.includes(anchor)) throw new Error('break f 锚点没命中：' + anchor)
          src = src.replace(anchor, 'if (false) {')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins: breakMode ? [breakPlugin] : []
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

const mkCard = (o = {}) => ({
  id: o.id ?? 'c1',
  seq: o.seq ?? 1,
  title: o.title ?? 'QA 推进卡',
  kind: 'req',
  column: o.column ?? 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: o.comments ?? [],
  decisions: o.decisions ?? [],
  commits: o.commits ?? [],
  verifications: o.verifications ?? [],
  milestones: o.milestones ?? [],
  claims: o.claims ?? [],
  creator: { id: 'user', name: '本机用户' },
  /*
   * #100：进 building 要 `acceptance` 非空（standard 档），这份判据测推进，默认给上。
   * #235：building 门另要求每条未退役验收项至少 1 条 `verify` 绑定，所以默认值从 `['正常：…']`
   * 换成带 `verify` 的对象数组（这份判据测的是多列推进，不是验收门本身）。
   */
  acceptance: o.acceptance ?? [{ id: 'AC-1', text: '正常：推进到实现中', verify: [{ kind: 'manual', note: '人工确认' }] }],
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(typeof o.revision === 'number' ? { revision: o.revision } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {})
})

const confirmed = (over = {}) => ({
  id: 'd-conf',
  conclusion: '采用方案 A',
  reason: '改动面小',
  scope: 'qa',
  stage: 'scope',
  status: 'confirmed',
  decidedBy: 'user',
  createdAt: NOW,
  ...over
})

const openComment = () => ({
  id: 'cm-open',
  authorId: 'user',
  authorName: '本机用户',
  body: '这条还没解决',
  createdAt: NOW
})

const mkSession = (toolUseId, proposal) => ({
  id: 'sess-multi',
  title: 'QA 推进会话',
  createdAt: NOW,
  updatedAt: NOW,
  messages: [
    { role: 'user', content: '推一下' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '提交推进申请' },
        { type: 'tool_use', id: toolUseId, name: 'board_move', input: { cardId: 'c1', column: 'planned' } }
      ]
    },
    { role: 'user', content: [{ type: 'tool_result', toolUseId, content: '已提交推进申请', isError: false }] }
  ],
  reqproposals: { [toolUseId]: proposal }
})

// ══ 子进程：单场景 ═══════════════════════════════════════════════════════════
async function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  if (!bundle) throw new Error('缺 QA_BUNDLE')
  const M = require(bundle)
  const home = process.env.DEVA_HOME
  const boardPath = path.join(home, 'board.json')
  const chatsDir = path.join(home, 'data', 'chats')
  fs.mkdirSync(chatsDir, { recursive: true })
  /* 2026-12-27 拍板后 guard 缺省档是 off（不再要求 acceptance）；本判据验的是 standard 档的门，
     显式钉住，免得断言变成「缺省 off 不拦」。 */
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ antiHandroll: { level: 'standard' } }, null, 2))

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
  const eq = (n, a, e) => {
    const A = JSON.stringify(a)
    const E = JSON.stringify(e)
    A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
  }
  const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

  const writeBoard = (cards, settings) => {
    fs.writeFileSync(
      boardPath,
      JSON.stringify(
        {
          version: 1,
          lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
          projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }],
          cards
        },
        null,
        2
      )
    )
    if (settings) {
      fs.writeFileSync(path.join(home, 'board-settings.json'), JSON.stringify(settings, null, 2))
    } else {
      try {
        fs.unlinkSync(path.join(home, 'board-settings.json'))
      } catch {
        /* ignore */
      }
    }
  }
  const boardBytes = () => fs.readFileSync(boardPath, 'utf8')
  const readBoard = () => JSON.parse(boardBytes())
  const diskCard = (id) => readBoard().cards.find((c) => c.id === id)

  if (scen === 'multi-pass') {
    writeBoard([mkCard({ column: 'clarify', decisions: [confirmed()] })], ALL_GATES)
    M.store.getCard('c1') /* 触发载入，固定 cardContentHashes 基线 */
    const r = M.advanceMod.advanceCard('c1', 'building', HUMAN, { reason: '一次推两格' })
    assert('M1 人类一次推多列成功', r.ok === true, JSON.stringify(r).slice(0, 120))
    eq(
      'M2 逐门结果含三列且全部 ✓',
      (r.gates ?? []).map((g) => [g.column, g.ok]),
      [
        ['clarified', true],
        ['planned', true],
        ['building', true]
      ]
    )
    const c = diskCard('c1')
    eq('M3 列落盘到 building', c.column, 'building')
    eq(
      'M4 经过的每列各追加一条里程碑（纯内存 appendMilestone 后一次落盘）',
      (c.milestones ?? []).map((m) => m.stage),
      ['clarify', 'plan', 'build']
    )
    eq(
      'M5 里程碑 detail 用本次换列说明、title 指向对应列',
      (c.milestones ?? []).map((m) => [m.title, m.detail]),
      [
        ['推进到『澄清确认』', '一次推两格'],
        ['推进到『方案确认』', '一次推两格'],
        ['推进到『实现中』', '一次推两格']
      ]
    )
    eq('M6 正常推进不写 advance-force 系统记录', (c.comments ?? []).length, 0)
    eq('M7 落盘 revision 递增一次', [typeof c.revision, c.revision], ['number', 1])
    return
  }

  if (scen === 'blocked-zero-write') {
    /* 反向红候选 1：clarified 门有未解决的待处理（blocking）一级评论 → 整体拒绝 building，零写入。 */
    writeBoard([mkCard({ column: 'clarify', decisions: [confirmed()], comments: [openComment()] })], ALL_GATES)
    M.store.getCard('c1')
    const beforeBytes = boardBytes()
    const beforeCard = JSON.stringify(M.store.getCard('c1'))
    const r = M.advanceMod.advanceCard('c1', 'building', HUMAN, { reason: '试试' })
    assert('B1 证据不齐整体拒绝（不自动降级到下一个可达列）', r.ok === false && r.reason === 'invalid', JSON.stringify(r).slice(0, 140))
    eq(
      'B2 回执给出每道门 ✓/✗（clarified ✗，其余 ✓）',
      (r.gates ?? []).map((g) => [g.column, g.ok]),
      [
        ['clarified', false],
        ['planned', true],
        ['building', true]
      ]
    )
    assert('B3 缺口事实点名未解决的待处理评论', (r.gates?.[0]?.missing ?? []).some((s) => /待处理的一级评论未解决/.test(s)), JSON.stringify(r.gates?.[0]?.missing))
    eq('B4 maxReachable 指出只到 clarify（不自动跳列）', r.maxReachable, 'clarify')
    assert('B5 message 含逐门 ✓/✗ 与 maxReachable', /✗ clarified/.test(r.message ?? '') && /✓ planned/.test(r.message ?? '') && /maxReachable: clarify/.test(r.message ?? ''), r.message)
    eq('B6 拒绝时 board.json 零写入（字节级不变）', boardBytes() === beforeBytes, true)
    eq('B7 拒绝时内存卡零变化（列 / 里程碑 / 评论）', JSON.stringify(M.store.getCard('c1')) === beforeCard, true)
    return
  }

  if (scen === 'proposed-only') {
    writeBoard(
      [
        mkCard({
          column: 'clarified',
          decisions: [confirmed({ id: 'd-prop', status: 'proposed' })]
        })
      ],
      ALL_GATES
    )
    M.store.getCard('c1')
    const beforeBytes = boardBytes()
    const r = M.advanceMod.advanceCard('c1', 'planned', HUMAN)
    assert('P1 只有 proposed 决策 → planned 门拒绝', r.ok === false && r.reason === 'invalid', JSON.stringify(r).slice(0, 120))
    assert(
      'P2 缺口事实明确说只有 proposed、还没有 confirmed 决策',
      (r.gates?.[0]?.missing ?? []).some((s) => /proposed/.test(s) && /confirmed/.test(s)),
      JSON.stringify(r.gates?.[0]?.missing)
    )
    eq('P3 零写入（仍是 clarified、无里程碑）', [diskCard('c1').column, (diskCard('c1').milestones ?? []).length], ['clarified', 0])
    eq('P4 board.json 字节级不变', boardBytes() === beforeBytes, true)
    return
  }

  if (scen === 'gate-off-evidence') {
    const off = { qualityGates: { clarified: false, planned: false, building: false } }
    writeBoard(
      [
        mkCard({ id: 'c1', seq: 1, column: 'clarify', decisions: [confirmed()], comments: [openComment()] }),
        mkCard({ id: 'c2', seq: 2, column: 'clarify', decisions: [confirmed()] })
      ],
      off
    )
    M.store.getCard('c1')
    const ctx = { sessionId: '', personaId: 'qa', signal: undefined }
    const tg = (id) => {
      const c = diskCard(id)
      return { cardId: id, projectId: 'p1', cardType: 'item', parentId: null, revision: c.revision ?? 0 }
    }
    const before = boardBytes()
    const first = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'clarified' }, ctx)
    assert('O1 质量门关着也不跳过证据校验（缺口仍拒）', first.isError === true && first.summary === '推进门证据不齐', JSON.stringify(first).slice(0, 140))
    assert('O2 拒绝回执含逐门 ✗ 与 maxReachable', /✗ clarified/.test(first.content) && /maxReachable: clarify/.test(first.content), first.content)
    eq('O3 被拒的卡零写入（列未变、字节不变）', [diskCard('c1').column, boardBytes() === before], ['clarify', true])

    const second = await M.tools.executeTool('board_move', { cardId: 'c2', target: tg('c2'), column: 'clarified' }, ctx)
    assert('O4 质量门全关 + 证据齐 → 直接落盘、不出 F 卡', second.isError !== true && !second.reqproposal, JSON.stringify({ err: second.isError, prop: second.reqproposal?.kind }))
    eq('O5 c2 真的换列并回刷 clarify 里程碑', [diskCard('c2').column, (diskCard('c2').milestones ?? []).map((m) => m.stage)], ['clarified', ['clarify']])
    return
  }

  if (scen === 'gate-interval') {
    writeBoard(
      [mkCard({ column: 'clarify', decisions: [confirmed()] })],
      { qualityGates: { clarified: false, planned: true, building: false } }
    )
    M.store.getCard('c1')
    const ctx = { sessionId: '', personaId: 'qa', signal: undefined }
    const tg = () => ({ cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: diskCard('c1').revision ?? 0 })
    const r = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg(), column: 'building' }, ctx)
    assert('I1 经过区间含开着门的列（planned 开着，目标 building 关着）→ 出 F 卡', r.reqproposal?.kind === 'reqadvance', JSON.stringify(r.reqproposal?.kind ?? r.summary))
    eq('I2 F 卡仍不落盘（卡停在 clarify）', diskCard('c1').column, 'clarify')
    eq('I3 F 卡种子带上逐门证据（三列全 ✓）', r.reqproposal?.gates?.map((g) => [g.column, g.ok]), [['clarified', true], ['planned', true], ['building', true]])
    assert('I4 F 卡种子带 targets（列出 > from 的合法目标）', Array.isArray(r.reqproposal?.targets) && r.reqproposal.targets.map((t) => t.to).join(',') === 'clarified,planned,building', JSON.stringify(r.reqproposal?.targets?.map((t) => t.to)))

    /* 同一设置下推到 clarified：经过区间只有 clarified（门关着）→ classifyMove 返回 null → 直接落盘。 */
    const r2 = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg(), column: 'clarified' }, ctx)
    assert('I5 区间内门全关 → 不出 F 卡直接写', r2.isError !== true && r2.reqproposal === undefined, JSON.stringify(r2.summary))
    eq('I6 落盘到 clarified', diskCard('c1').column, 'clarified')
    return
  }

  if (scen === 'confirm-invalidated') {
    /* 提议时快照说 gates 全 ✓，但确认时卡上的 confirmed 决策已经变成 proposed → 必须当场重估并拒绝。 */
    writeBoard(
      [mkCard({ column: 'clarify', decisions: [confirmed({ status: 'proposed' })] })],
      ALL_GATES
    )
    const session = mkSession('tu-a', {
      status: 'pending',
      seed: {
        kind: 'reqadvance',
        cardId: 'c1',
        seq: 1,
        title: 'QA 推进卡',
        from: 'clarify',
        to: 'planned',
        basis: '快照说证据齐',
        gates: [{ column: 'planned', ok: true, evidence: ['旧快照'], missing: [] }]
      }
    })
    fs.writeFileSync(path.join(chatsDir, 'sess-multi.json'), JSON.stringify(session, null, 2))
    const before = boardBytes()
    const r = M.resolve.resolveReq('sess-multi', 'tu-a', 'advance')
    assert('C1 确认时证据已失效 → 拒绝（invalid）且卡落 held', r.ok === false && r.error === 'invalid' && r.status === 'held', JSON.stringify(r).slice(0, 160))
    eq('C2 板上零变化（字节级不变、列仍 clarify）', [boardBytes() === before, diskCard('c1').column], [true, 'clarify'])
    const saved = JSON.parse(fs.readFileSync(path.join(chatsDir, 'sess-multi.json'), 'utf8'))
    const entry = saved.reqproposals['tu-a']
    eq('C3 边车终态 held', entry.status, 'held')
    assert('C4 held 的 error 是当场重估的缺口事实（不是旧快照）', /没有 confirmed 决策/.test(entry.error ?? ''), entry.error)
    const resultText = JSON.stringify(saved.messages)
    assert('C5 回灌 AI：这次推进没有执行 + 卡仍在 clarfy 列', /这次推进没有执行/.test(resultText) && /推进门没有通过/.test(resultText), resultText.slice(-180))
    return
  }

  if (scen === 'confirm-target-change') {
    writeBoard([mkCard({ column: 'clarify', decisions: [confirmed()] })], ALL_GATES)
    const session = mkSession('tu-t', {
      status: 'pending',
      seed: {
        kind: 'reqadvance', cardId: 'c1', seq: 1, title: 'QA 推进卡', from: 'clarify', to: 'planned', basis: '方案已定'
      }
    })
    fs.writeFileSync(path.join(chatsDir, 'sess-multi.json'), JSON.stringify(session, null, 2))
    const r = M.resolve.resolveReq('sess-multi', 'tu-t', 'advance', { target: 'building' })
    assert('T1 确认时改目标列到 building → 成功', r.ok === true && r.status === 'done', JSON.stringify(r).slice(0, 140))
    eq('T2 卡按新目标落盘（跨两格、经过三列）', diskCard('c1').column, 'building')
    eq('T3 经过三列各一条里程碑', (diskCard('c1').milestones ?? []).map((m) => m.stage), ['clarify', 'plan', 'build'])
    const saved = JSON.parse(fs.readFileSync(path.join(chatsDir, 'sess-multi.json'), 'utf8'))
    eq('T4 边车种子同步成实际目标（to=building）且终态 done', [saved.reqproposals['tu-t'].seed.to, saved.reqproposals['tu-t'].status], ['building', 'done'])
    assert('T5 回灌 AI 说移到实现中', /移到「实现中」/.test(JSON.stringify(saved.messages)), JSON.stringify(saved.messages).slice(-160))
    return
  }

  if (scen === 'confirm-stale') {
    writeBoard([mkCard({ column: 'planned', decisions: [confirmed()] })], ALL_GATES)
    const session = mkSession('tu-s', {
      status: 'pending',
      seed: { kind: 'reqadvance', cardId: 'c1', seq: 1, title: 'QA 推进卡', from: 'clarify', to: 'planned', basis: '旧提议' }
    })
    fs.writeFileSync(path.join(chatsDir, 'sess-multi.json'), JSON.stringify(session, null, 2))
    const before = boardBytes()
    const r = M.resolve.resolveReq('sess-multi', 'tu-s', 'advance')
    assert('S1 卡已被拖走（seed.from ≠ card.column）→ stale 且 held', r.ok === false && r.error === 'stale' && r.status === 'held', JSON.stringify(r).slice(0, 140))
    eq('S2 stale 时零写板（列仍 planned、字节不变）', [boardBytes() === before, diskCard('c1').column], [true, 'planned'])
    return
  }

  if (scen === 'force-human') {
    writeBoard(
      [
        mkCard({ id: 'c1', seq: 1, column: 'clarify', comments: [openComment()] }),
        mkCard({ id: 'c2', seq: 2, column: 'clarify', comments: [openComment()] })
      ],
      ALL_GATES
    )
    M.store.getCard('c1')
    const before2 = JSON.stringify(M.store.getCard('c2'))
    const r = M.advanceMod.advanceCard('c1', 'planned', HUMAN, { force: true, reason: '用户确认强推' })
    assert('F1 人类带缺口强推成功（forced）', r.ok === true && r.forced === true, JSON.stringify(r).slice(0, 120))
    const c = diskCard('c1')
    eq('F2 列落盘到目标列（不自动降级）', c.column, 'planned')
    const forceComment = (c.comments ?? []).find((x) => x.systemNote === 'advance-force')
    assert('F3 写了一条 advance-force 系统记录，列出缺口事实', !!forceComment && /强推记录/.test(forceComment.body) && /待处理的一级评论未解决/.test(forceComment.body) && /confirmed 决策/.test(forceComment.body), JSON.stringify(forceComment ?? null))
    eq('F4 强推仍经过两列并各记一条里程碑', (c.milestones ?? []).map((m) => m.stage), ['clarify', 'plan'])

    const r2 = M.advanceMod.advanceCard('c2', 'planned', AI, { force: true })
    assert('F5 AI 带缺口强推被拒（forbidden）', r2.ok === false && r2.reason === 'forbidden', JSON.stringify(r2).slice(0, 120))
    eq('F6 被拒的 c2 零变化（内存与磁盘都没动）', [JSON.stringify(M.store.getCard('c2')) === before2, diskCard('c2').column], [true, 'clarify'])
    return
  }

  if (scen === 'bypass-paths') {
    /*
     * #51 收口：`setColumnWithNote`（退回依据）与 `restoreColumn`（撤销）只做后退；
     * 向前目标不得从这两条路绕过 `advanceCard` 的推进门。卡位设计：
     *  c1 clarify（有未解决评论 → clarified 门 ❌）、c2 clarify（证据齐，给 AI 一步向前与人类都试）、
     *  c3 clarify（证据齐，给 restoreColumn 向前试）、
     *  c4 planned（给 setColumnWithNote 回退与同列撤销试）、c5 planned（给 restoreColumn 回退与 cancel 试）。
     */
    writeBoard(
      [
        mkCard({ id: 'c1', seq: 1, column: 'clarify', comments: [openComment()], decisions: [confirmed()] }),
        mkCard({ id: 'c2', seq: 2, column: 'clarify', decisions: [confirmed()] }),
        mkCard({ id: 'c3', seq: 3, column: 'clarify', decisions: [confirmed()] }),
        mkCard({ id: 'c4', seq: 4, column: 'planned', decisions: [confirmed()] }),
        mkCard({ id: 'c5', seq: 5, column: 'planned', decisions: [confirmed()] })
      ],
      ALL_GATES
    )
    M.store.getCard('c1')
    const beforeBytes = boardBytes()
    const note = { authorId: 'user', authorName: '本机用户', body: '向前备注' }

    /* ① setColumnWithNote 向前：证据不齐（c1 → planned 过 clarified 门 ❌）→ 拒绝、零写入。 */
    const r1 = M.cardMod.setColumnWithNote('c1', 'planned', note, HUMAN)
    assert('W1 setColumnWithNote 向前且证据不齐 → 拒绝（invalid）并指向 advanceCard', r1.ok === false && r1.reason === 'invalid' && /advanceCard/.test(r1.message ?? ''), JSON.stringify(r1).slice(0, 160))
    eq('W2 被拒后 c1 零变化（列 / 评论 / 里程碑）', [diskCard('c1').column, (diskCard('c1').comments ?? []).length, (diskCard('c1').milestones ?? []).length], ['clarify', 1, 0])
    eq('W3 被拒后 board.json 字节不变', boardBytes() === beforeBytes, true)

    /* ② setColumnWithNote 向前：证据齐（c2 → clarified 门 ✓）也不得从退回入口向前写。 */
    const r2 = M.cardMod.setColumnWithNote('c2', 'clarified', note, HUMAN)
    assert('W4 人都不能从 setColumnWithNote 向前写（证据齐也拒，指向 advanceCard）', r2.ok === false && r2.reason === 'invalid' && /advanceCard/.test(r2.message ?? ''), JSON.stringify(r2).slice(0, 160))
    eq('W5 被拒后 c2 零变化（列 / 评论 / 里程碑）', [diskCard('c2').column, (diskCard('c2').comments ?? []).length, (diskCard('c2').milestones ?? []).length], ['clarify', 0, 0])

    /* ③ AI 一步向前（clarify → clarified）：以前 allowed 的整条路也必须被拒（不留绕过口）。 */
    const r3 = M.cardMod.setColumnWithNote('c2', 'clarified', { authorId: 'ai-1', authorName: 'AI', body: 'AI 备注' }, AI)
    assert('W6 AI 一步向前走 setColumnWithNote → 同样拒绝', r3.ok === false && r3.reason === 'invalid', JSON.stringify(r3).slice(0, 160))
    eq('W7 被拒后 board.json 仍字节不变（①②③ 合计零写入）', boardBytes() === beforeBytes, true)

    /* ④ restoreColumn 向前（快照列在当前列之后）→ 拒绝、零写入（内存与磁盘）。 */
    const beforeC3 = JSON.stringify(M.store.getCard('c3'))
    const r4 = M.cardMod.restoreColumn('c3', { column: 'building', enteredColumnAt: NOW - 7777, dragged: true }, 'clarify')
    assert('W8 restoreColumn 向前快照 → 拒绝（invalid）并指向 advanceCard', r4.ok === false && r4.reason === 'invalid' && /advanceCard/.test(r4.message ?? ''), JSON.stringify(r4).slice(0, 160))
    eq('W9 被拒后 c3 内存还原封不动（列 / 进列时刻 / dragged）', JSON.stringify(M.store.getCard('c3')) === beforeC3, true)
    const r4b = M.cardMod.restoreColumn('c1', { column: 'planned' }, 'clarify')
    assert('W10 证据不齐的卡 restoreColumn 向前也拒（同样 invalid）', r4b.ok === false && r4b.reason === 'invalid', JSON.stringify(r4b).slice(0, 140))
    eq('W11 两次 restore 被拒后 board.json 字节不变、c1 仍 clarify', [boardBytes() === beforeBytes, diskCard('c1').column, diskCard('c3').column], [true, 'clarify', 'clarify'])

    /* ⑤ 向后方向保持原行为：setColumnWithNote 回退（planned → clarified）照常写列 + 落退回依据。 */
    const beforeBack = boardBytes()
    const back = M.cardMod.setColumnWithNote('c4', 'clarified', { authorId: 'user', authorName: '本机用户', body: '**退回依据**：走不通' }, HUMAN)
    assert('W12 setColumnWithNote 向后（planned → clarified）照常成功', back.ok === true, JSON.stringify(back).slice(0, 120))
    const c4 = diskCard('c4')
    const rollbackNote = (c4.comments ?? []).find((x) => x.systemNote === 'rollback')
    assert('W13 回退后写了退回依据评论（systemNote: rollback）', c4.column === 'clarified' && !!rollbackNote && /走不通/.test(rollbackNote.body), JSON.stringify(rollbackNote ?? null))
    eq('W14 回退不自动记里程碑（退回原因不该被里程碑淹掉）', (c4.milestones ?? []).length, 0)
    eq('W15 回退确实落盘（字节变了）', boardBytes() !== beforeBack, true)

    /* ⑥ restoreColumn 向后（planned → clarified）照常还原列 / 进列时刻 / dragged。 */
    const backRestore = M.cardMod.restoreColumn('c5', { column: 'clarified', enteredColumnAt: NOW - 5000, dragged: true }, 'planned')
    assert('W16 restoreColumn 向后（planned → clarified）照常成功', backRestore.ok === true, JSON.stringify(backRestore).slice(0, 120))
    const c5 = diskCard('c5')
    eq('W17 向后撤销还原列 / enteredColumnAt / dragged', [c5.column, c5.enteredColumnAt, c5.dragged], ['clarified', NOW - 5000, true])

    /* ⑦ 同列撤销（不是向前）仍允许。 */
    const sameRestore = M.cardMod.restoreColumn('c4', { column: 'clarified' }, 'clarified')
    assert('W18 同列 restoreColumn 仍允许（只还原进列时刻）', sameRestore.ok === true, JSON.stringify(sameRestore).slice(0, 120))

    /* ⑧ cancel 不在四列推进链上，setColumnWithNote 走到 cancel 仍照常（保持原行为）。 */
    const cancel = M.cardMod.setColumnWithNote('c5', 'cancel', { authorId: 'user', authorName: '本机用户', body: '取消依据' }, HUMAN)
    assert('W19 setColumnWithNote → cancel 仍允许（cancel 不属于向前推进链）', cancel.ok === true && diskCard('c5').column === 'cancel', JSON.stringify(cancel).slice(0, 120))
    return
  }
  if (scen === 'persist-rollback') {
    /*
     * 反向红候选 2：把 board.json 换成同名目录 → writeFileAtomic 的 rename 必失败 → persist 返回 false。
     * 必须放最后、且之后不再读盘（只按内存断言；恢复文件后才验证下一次成功写入的 revision）。
     * 起点用 planned：本场景里 setColumnWithNote 要测回滚，而向前走 setColumnWithNote 已被
     * #51 收口拒绝（见 bypass-paths），只有向后（planned → clarify）才会走到事务回滚那条路。
     */
    writeBoard(
      [mkCard({ column: 'planned', decisions: [confirmed()], revision: 3 })],
      ALL_GATES
    )
    M.store.getCard('c1')
    const savedBytes = boardBytes()
    fs.rmSync(boardPath)
    fs.mkdirSync(boardPath)

    const failed = M.advanceMod.advanceCard('c1', 'building', HUMAN, { reason: '落盘失败' })
    assert('R1 persist 失败 → advanceCard 返回 write-failed', failed.ok === false && failed.reason === 'write-failed', JSON.stringify(failed).slice(0, 140))
    const c1 = M.store.getCard('c1')
    eq('R2 回滚内存：列仍 planned、无里程碑、revision 仍 3、时间戳未变', [c1.column, (c1.milestones ?? []).length, c1.revision, c1.updatedAt], ['planned', 0, 3, NOW])

    const setR = M.cardMod.setColumn('c1', 'clarified', false, HUMAN)
    assert('R3 setColumn（回退方向）persist 失败 → 也整体回滚返回 write-failed', setR.ok === false && setR.reason === 'write-failed', JSON.stringify(setR).slice(0, 120))
    eq('R4 setColumn 回滚后列 / revision 仍为原值', [M.store.getCard('c1').column, M.store.getCard('c1').revision], ['planned', 3])

    const noteR = M.cardMod.setColumnWithNote(
      'c1',
      'clarify',
      { authorId: 'user', authorName: '本机用户', body: '**退回依据**：回滚验证' },
      HUMAN
    )
    assert('R5 setColumnWithNote（回退方向）persist 失败 → 也整体回滚返回 write-failed', noteR.ok === false && noteR.reason === 'write-failed', JSON.stringify(noteR).slice(0, 120))
    eq(
      'R6 setColumnWithNote 回滚后列 / 评论 / revision 均还原',
      [M.store.getCard('c1').column, (M.store.getCard('c1').comments ?? []).length, M.store.getCard('c1').revision],
      ['planned', 0, 3]
    )
    assert('R7 磁盘路径上没写出半成品（仍是我们放的目录）', fs.statSync(boardPath).isDirectory())

    /*
     * restoreColumn 也要包事务（#51 审查）：persist 失败后不能只报 write-failed 却把内存留在新列
     * （原实现文案写「内存已还原」但没还原）。
     */
    const restoreR = M.cardMod.restoreColumn(
      'c1',
      { column: 'clarify', enteredColumnAt: NOW - 777, dragged: true },
      'planned'
    )
    assert(
      'R7a restoreColumn persist 失败 → 返回 write-failed（事务回滚）',
      restoreR.ok === false && restoreR.reason === 'write-failed',
      JSON.stringify(restoreR).slice(0, 160)
    )
    {
      const cur = M.store.getCard('c1')
      eq(
        'R7b restoreColumn 回滚后列 / 进列时刻 / dragged / revision 均还原',
        [cur.column, cur.enteredColumnAt, cur.dragged, cur.revision],
        ['planned', NOW, false, 3]
      )
    }

    /* 恢复原 board.json 后再成功推一次：revision 只 +1（证 cardContentHashes 也被快照还原了）。 */
    fs.rmdirSync(boardPath)
    fs.writeFileSync(boardPath, savedBytes)
    const okR = M.advanceMod.advanceCard('c1', 'building', HUMAN, { reason: '恢复后重试' })
    assert('R8 恢复磁盘后同一张卡可再次推进成功', okR.ok === true, JSON.stringify(okR).slice(0, 120))
    const disk = diskCard('c1')
    eq('R9 revision 只 +1（3 → 4，不是少加一次的 3 也不是重复加的 5）', disk.revision, 4)
    eq('R10 恢复后落盘的列与里程碑正确（planned → building 只经过 build 一列）', [disk.column, (disk.milestones ?? []).map((m) => m.stage)], ['building', ['build']])
    return
  }

  if (scen === 'ai-multi-pass') {
    /*
     * #51 决策（b0fe2c6e）：AI 也能一次跨多列——逐门证据全齐、质量门全关时直接落盘。
     * 同时验：AI 的 `setColumn` 跨格不再 forbidden；单格推进回执口径不回归。
     */
    const off = { qualityGates: { clarified: false, planned: false, building: false } }
    writeBoard(
      [
        mkCard({ id: 'c1', seq: 1, column: 'clarify', decisions: [confirmed()] }),
        mkCard({ id: 'c2', seq: 2, column: 'clarify', decisions: [confirmed()] }),
        mkCard({ id: 'c3', seq: 3, column: 'clarify', decisions: [confirmed()] })
      ],
      off
    )
    M.store.getCard('c1')
    const ctx = { sessionId: '', personaId: 'qa', signal: undefined }
    const tg = (id) => {
      const c = diskCard(id)
      return { cardId: id, projectId: 'p1', cardType: 'item', parentId: null, revision: c.revision ?? 0 }
    }

    const r = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'building', reason: '一次跨三列' }, ctx)
    assert('AM1 AI 一次跨三列成功（不再 forbidden）', r.isError !== true, JSON.stringify(r).slice(0, 160))
    assert('AM2 不出 F 卡（门全关直接落盘）', r.reqproposal === undefined, JSON.stringify(r.reqproposal?.kind))
    const c1 = diskCard('c1')
    eq('AM3 列落盘到 building', c1.column, 'building')
    eq('AM4 经过三列各补一条里程碑', (c1.milestones ?? []).map((m) => m.stage), ['clarify', 'plan', 'build'])
    assert(
      'AM5 回执逐列说明自动回刷了 3 条里程碑、不再提「只能推一格」',
      /已逐列自动回刷 3 条里程碑/.test(r.content) && /clarify \/ plan \/ build/.test(r.content) && !/只能推一格/.test(r.content),
      r.content
    )
    eq('AM6 AI 跨列推进不写 advance-force 记录', (c1.comments ?? []).length, 0)

    /* 前向守卫（#51 审查）：`advanceCard` 是唯一向前写入口，直接 `setColumn` / `updateCard` 给前向目标一律拒。 */
    const beforeC2 = JSON.stringify(M.store.getCard('c2'))
    const setR = M.cardMod.setColumn('c2', 'building', false, AI)
    assert(
      'AM7 AI 直接 setColumn 前向（clarify → building）被拒（invalid，指向 advanceCard）',
      setR.ok === false && setR.reason === 'invalid' && /advanceCard/.test(setR.message ?? ''),
      JSON.stringify(setR).slice(0, 160)
    )
    eq(
      'AM8 被拒后 c2 内存与盘上列都没变（零写入）',
      [diskCard('c2').column, JSON.stringify(M.store.getCard('c2')) === beforeC2],
      ['clarify', true]
    )
    const setHuman = M.cardMod.setColumn('c2', 'clarified', false, HUMAN)
    assert(
      'AM8b 人类直接 setColumn 前向一步也拒（同口径，向前只走 advanceCard）',
      setHuman.ok === false && setHuman.reason === 'invalid' && /advanceCard/.test(setHuman.message ?? ''),
      JSON.stringify(setHuman).slice(0, 160)
    )
    const updR = M.cardMod.updateCard({ id: 'c2', column: 'building' }, AI)
    assert(
      'AM8c updateCard 向前改列也被拒（不留无守卫旁路）',
      updR.ok === false && updR.reason === 'invalid' && /advanceCard/.test(updR.message ?? ''),
      JSON.stringify(updR).slice(0, 160)
    )
    eq(
      'AM8d 两次前向拒后 c2 仍 clarify、零里程碑',
      [diskCard('c2').column, (diskCard('c2').milestones ?? []).length],
      ['clarify', 0]
    )

    /* 单格推进不回归：仍走 advanceCard、回执仍是「一条」口径。 */
    const single = await M.tools.executeTool('board_move', { cardId: 'c3', target: tg('c3'), column: 'clarified' }, ctx)
    assert('AM9 单格推进不回归（ok 且列变了）', single.isError !== true && diskCard('c3').column === 'clarified', JSON.stringify(single).slice(0, 140))
    eq('AM10 单格推进只补一条 clarify 里程碑', (diskCard('c3').milestones ?? []).map((m) => m.stage), ['clarify'])
    assert('AM11 单格推进回执仍是「已自动回刷一条」', single.content.includes('已自动回刷一条 `clarify` 里程碑'), single.content)
    return
  }

  if (scen === 'ai-multi-gates-on') {
    /* AI 跨多列 + 经过区间质量门开着 → 只出一张 F 卡、零写盘；用户确认后一次落三列。 */
    writeBoard([mkCard({ column: 'clarify', decisions: [confirmed()] })], ALL_GATES)
    M.store.getCard('c1')
    const ctx = { sessionId: '', personaId: 'qa', signal: undefined }
    const tg = () => ({ cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: diskCard('c1').revision ?? 0 })
    const before = boardBytes()
    const r = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg(), column: 'building', reason: '一次跨三列' }, ctx)
    assert('G1 AI 跨多列经过开着的门 → 出 F 卡（reqadvance）', r.reqproposal?.kind === 'reqadvance', JSON.stringify(r.reqproposal?.kind ?? r.summary))
    eq('G2 F 卡零写盘（卡仍 clarify、字节不变）', [diskCard('c1').column, boardBytes() === before], ['clarify', true])
    eq('G3 种子记下整段目标（from clarify → to building）', [r.reqproposal?.from, r.reqproposal?.to], ['clarify', 'building'])
    eq('G4 种子带逐门证据（三列全 ✓）', r.reqproposal?.gates?.map((g) => [g.column, g.ok]), [['clarified', true], ['planned', true], ['building', true]])

    /* 用户点「确认推进」→ resolveReq 经 advanceCard 一次落三列。 */
    const session = mkSession('tu-ai', {
      status: 'pending',
      seed: { kind: 'reqadvance', cardId: 'c1', seq: 1, title: 'QA 推进卡', from: 'clarify', to: 'building', basis: '一次跨三列' }
    })
    fs.writeFileSync(path.join(chatsDir, 'sess-multi.json'), JSON.stringify(session, null, 2))
    const res = M.resolve.resolveReq('sess-multi', 'tu-ai', 'advance')
    assert('G5 确认推进成功（跨三列）', res.ok === true && res.status === 'done', JSON.stringify(res).slice(0, 160))
    eq('G6 确认后列落盘 building', diskCard('c1').column, 'building')
    eq('G7 确认后逐列补三条里程碑', (diskCard('c1').milestones ?? []).map((m) => m.stage), ['clarify', 'plan', 'build'])
    return
  }

  if (scen === 'ai-multi-blocked') {
    /* 反向红：AI 跨多列证据不齐 → 整体拒绝、零写入、回执逐门 ✓/✗ 与 maxReachable。 */
    const off = { qualityGates: { clarified: false, planned: false, building: false } }
    writeBoard(
      [
        mkCard({ id: 'c1', seq: 1, column: 'clarify', decisions: [confirmed()], comments: [openComment()] }),
        mkCard({ id: 'c2', seq: 2, column: 'clarify', decisions: [confirmed()], acceptance: [] })
      ],
      off
    )
    M.store.getCard('c1')
    const ctx = { sessionId: '', personaId: 'qa', signal: undefined }
    const tg = (id) => {
      const c = diskCard(id)
      return { cardId: id, projectId: 'p1', cardType: 'item', parentId: null, revision: c.revision ?? 0 }
    }
    const before = boardBytes()
    const r1 = await M.tools.executeTool('board_move', { cardId: 'c1', target: tg('c1'), column: 'building' }, ctx)
    assert('MB1 clarified 门有未解决评论 → AI 跨多列整体拒绝', r1.isError === true && r1.summary === '推进门证据不齐', JSON.stringify(r1).slice(0, 160))
    assert('MB2 回执带逐门 ✗ 与 maxReachable', /✗ clarified/.test(r1.content) && /✓ planned/.test(r1.content) && /maxReachable: clarify/.test(r1.content), r1.content)
    eq('MB3 被拒后零写入（列未变、字节不变）', [diskCard('c1').column, boardBytes() === before], ['clarify', true])

    const before2 = boardBytes()
    const r2 = await M.tools.executeTool('board_move', { cardId: 'c2', target: tg('c2'), column: 'building' }, ctx)
    assert('MB4 building 门缺验收标准 → 同样整体拒绝', r2.isError === true && r2.summary === '推进门证据不齐', JSON.stringify(r2).slice(0, 160))
    assert('MB5 缺口事实点名验收标准为空', /验收标准为空/.test(r2.content), r2.content)
    eq('MB6 被拒后 c2 零写入（列未变、字节不变）', [diskCard('c2').column, boardBytes() === before2], ['clarify', true])
    return
  }

  throw new Error('未知场景：' + scen)
}

// ══ 父进程：逐场景起子进程 ═════════════════════════════════════════════════
const SCENARIOS = [
  'multi-pass',
  'blocked-zero-write',
  'proposed-only',
  'gate-off-evidence',
  'gate-interval',
  'confirm-invalidated',
  'confirm-target-change',
  'confirm-stale',
  'force-human',
  'bypass-paths',
  'persist-rollback',
  'ai-multi-pass',
  'ai-multi-gates-on',
  'ai-multi-blocked'
]

if (MODE) {
  Promise.resolve()
    .then(async () => {
      await runScenario(MODE)
    })
    .then(() => {
      console.log(`  〔${MODE}〕done`)
      process.exit(0)
    })
    .catch((e) => {
      console.error('判据崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
} else {
  main().catch((e) => {
    console.error('判据崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}

async function main() {
  const bundle = await buildBundle(BREAK)
  const rows = []
  const breakScenarios = {
    a: ['blocked-zero-write'],
    b: ['persist-rollback'],
    c: ['bypass-paths'],
    d: ['bypass-paths'],
    e: ['ai-multi-pass'],
    f: ['ai-multi-pass']
  }
  const only = BREAK ? breakScenarios[BREAK] ?? [] : SCENARIOS
  if (BREAK && only.length === 0) {
    console.log(`--break=${BREAK} 不认识（可选：${Object.keys(breakScenarios).join(' / ')}）`)
    process.exit(1)
  }
  for (const scen of only) {
    const root = path.join(os.tmpdir(), `deva-multi-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: home,
      TEST_APPDATA: path.join(root, 'app'),
      TEST_TMP: root,
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: bundle
    }
    for (const k of ['TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, scen], { env, encoding: 'utf8', timeout: 120000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const crashed = child.status !== 0 && fails === 0
    rows.push({ scen, code: child.status, passes, fails, crashed })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  console.log('\n-- 汇总 --')
  let totalP = 0
  let totalF = 0
  for (const r of rows) {
    totalP += r.passes
    totalF += r.fails + (r.crashed ? 1 : 0)
    console.log(
      `  ${r.code === 0 && r.fails === 0 && !r.crashed ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(22)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了' : ''}`
    )
  }
  console.log(`\n结果：PASS ${totalP} / FAIL ${totalF}`)
  if (BREAK) {
    const target = only[0]
    const red = rows[0] && rows[0].fails > 0 && !rows[0].crashed
    console.log(
      `反向验证（--break=${BREAK}）：${target} ${red ? '已变红，该断言有效' : '仍然全绿 —— 假绿！'}`
    )
    process.exit(red ? 0 : 1)
  }
  process.exit(totalF > 0 ? 1 : 0)
}
