#!/usr/bin/env node
/**
 * `board_verify` 批量写验收（items 数组，#119）—— 行为级判据。
 *
 * ## 它管什么
 *
 * 一条 `runVerification` 自带 `target.revision` 快照比对，每写一条 persist 成功就 revision +1：
 * 并发 / 连续写多条时第一条成功、其余撞「目标卡已变化」（#112 实测 8 条 7 条失败）。
 * #119 让 `board_verify` 认 `items` 数组：整批一次 revision 校验、包在 `board-tx.ts` 的
 * `transaction()` 里写一次盘（revision 只 +1）。判据要钉住的就是这几条：
 *
 *  1. `batch-10`     一遍传 10 条 → 10 条全落盘、revision 只 +1、回执逐条含序号 / 标题 / 新写入或第几次重跑。
 *  2. `batch-rollback` 批里第 3 条非法（空标题）→ 整批回滚，前 2 条也没写入（字节级零变化），
 *                     报错指明「第 3 条」；枚举错（category 打错）同样指明第 3 条。
 *  3. `batch-rerun`   批内两条同 title → 与单条一致：旧结论进 history、顶层是新的那次的 result，
 *                     新用例 history 为空（「按用例维度」规矩不变）。
 *  4. `single-unchanged` 不给 `items`（单条写法）→ 行为不变：正常写、回执是单条口径；
 *                     revision 过期仍拒「目标卡已变化，重新读取」；缺 title/category/result 报参数无效。
 *  5. `batch-shape`   `items` 形状不是合法数组时逐条拒绝、报错可读不崩、盘字节不变：
 *                     空数组 `[]`、非数组 `'abc'` / `123`、元素非对象 `[null]` / `[1]` /
 *                     第二条为字符串（报错指明「第 2 条」）。
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME（board-store 模块级只读一次盘）；bundle 在父进程构建一次。
 *
 * ## 反向验证（--break=<name>，必须变红）
 *
 *  - `--break=no-tx`：把 `runVerifications` 的 `transaction(...)` 拆掉（逐条直调 runVerification）→
 *    `batch-10` 必须变红（revision 被批内顶掉 / 第 2 条起撞 stale）。
 *  - `--break=no-rollback`：`transaction()` 遇上 `ok:false` 不回滚 → `batch-rollback` 必须变红
 *    （前 2 条留在内存 / 盘上）。
 *  - `--break=no-index`：失败消息不包「第 N 条：」→ `batch-rollback` 必须变红。
 *  - `--break=no-empty-check`：去掉空数组拦截（`raw.length === 0`）→ `batch-shape` 必须变红
 *    （空数组落到合法分支、返回成功而不是「未改板」）。
 *  - `--break=no-nonarray-check`：去掉「items 必须是数组」拦截 → `batch-shape` 必须变红
 *    （非数组落到单条缺参分支，报错不再是「items 必须是数组」）。
 *  - `--break=no-item-shape-check`：去掉数组元素「必须是对象」拦截 → `batch-shape` 必须变红
 *    （`[null]` / `[1]` 不再报「第 N 条：必须是对象」）。
 *
 * 跑法：
 *   node .deva/qa/check-board-verify-batch.cjs
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-tx
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-empty-check
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-nonarray-check
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-item-shape-check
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
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

const NOW = 1700000000000
const AI = { kind: 'ai', id: 'ai-1', name: 'AI' }

const SCENARIOS = ['batch-10', 'batch-rollback', 'batch-rerun', 'single-unchanged', 'batch-shape']

async function buildBundle(breakMode) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-verify-batch')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, breakMode ? `bundle-break-${breakMode}.cjs` : 'bundle.cjs')
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as verifyMod from ${JSON.stringify(path.join(SVC, 'board-verify.ts'))}`
    ].join('\n')
  )
  const breakPlugin = {
    name: 'break-verify-batch',
    setup(build) {
      if (breakMode === 'no-tx') {
        /* 批入口没有包进事务 → 批内第一条 persist 会把 revision 顶掉，第 2 条撞 stale。 */
        build.onLoad({ filter: /services[\\/]board-verify\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = '  return transaction(() => {\n    const written'
          if (!src.includes(anchor)) throw new Error('break no-tx 锚点没命中')
          src = src.replace(anchor, '  return ((() => {\n    const written')
          const tail = '    return { ok: true as const, card: card as BoardCard, written }\n  })\n}'
          if (!src.includes(tail)) throw new Error('break no-tx 收尾锚点没命中')
          src = src.replace(tail, '    return { ok: true as const, card: card as BoardCard, written }\n  })() as BoardWriteResult<BoardCard>)\n}')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-rollback') {
        /* transaction 遇上 ok:false 不回滚 → 前 2 条留在内存 / 盘上。 */
        build.onLoad({ filter: /services[\\/]board-tx\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const re = /if \(isFailedResult\(result\)\) \{\s*if \(touched\) restoreImpl\(before\)/
          if (!re.test(src)) throw new Error('break no-rollback 锚点没命中')
          src = src.replace(re, 'if (isFailedResult(result)) { if (false) restoreImpl(before)')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-index') {
        /* 失败消息不包「第 N 条：」。 */
        build.onLoad({ filter: /services[\\/]board-verify\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = 'return { ...r, message: `第 ${i + 1} 条：${r.message ?? \'\'}` }'
          if (!src.includes(anchor)) throw new Error('break no-index 锚点没命中')
          src = src.replace(anchor, 'return { ...r }')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-empty-check') {
        /* 空数组拦截去掉 → items: [] 落到合法分支，返回成功而不是「未改板」。 */
        build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          /* 单行锚点：tools.ts 工作副本是 CRLF，带换行的锚点会失配。 */
          const anchor = 'if (raw.length === 0) {'
          if (!src.includes(anchor)) throw new Error('break no-empty-check 锚点没命中')
          src = src.replace(anchor, 'if (false && raw.length === 0) {')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-nonarray-check') {
        /* 「items 必须是数组」拦截去掉 → 非数组落到单条缺参分支，报错文案不同。 */
        build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = '  if (a.items !== undefined && !Array.isArray(a.items)) {'
          if (!src.includes(anchor)) throw new Error('break no-nonarray-check 锚点没命中')
          src = src.replace(anchor, '  if (false && a.items !== undefined && !Array.isArray(a.items)) {')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-item-shape-check') {
        /* 数组元素「必须是对象」拦截去掉 → [null] / [1] 不再报「第 N 条：必须是对象」。 */
        build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = "      if (!it || typeof it !== 'object') {"
          if (!src.includes(anchor)) throw new Error('break no-item-shape-check 锚点没命中')
          src = src.replace(anchor, '      if (false) {')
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
  title: o.title ?? 'QA 验收卡',
  kind: 'req',
  column: o.column ?? 'building',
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
  acceptance: o.acceptance ?? ['正常：验收写多条'],
  ...(typeof o.revision === 'number' ? { revision: o.revision } : {})
})

/** `items` 数组里一项（枚举字面量类型由工具层 / 服务层收窄，这里只是测试数据）。 */
const vItem = (i, over = {}) => ({
  title: `用例 ${i}`,
  category: 'positive',
  result: 'pass',
  ...over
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

  const writeBoard = (cards) => {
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
  }
  const boardBytes = () => fs.readFileSync(boardPath, 'utf8')
  const readBoard = () => JSON.parse(boardBytes())
  const diskCard = (id) => readBoard().cards.find((c) => c.id === id)

  const ctx = { sessionId: 'sess-verify', personaId: 'qa', signal: undefined }
  const target = () => {
    const c = diskCard('c1')
    return { cardId: 'c1', projectId: 'p1', cardType: 'item', parentId: null, revision: c.revision ?? 0 }
  }

  if (scen === 'batch-10') {
    writeBoard([mkCard({})])
    M.store.getCard('c1') /* 触发载入，固定 revision / cardContentHashes 基线 */
    const before = diskCard('c1').revision ?? 0
    const items = Array.from({ length: 10 }, (_, i) => vItem(i + 1))
    const r = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target(), items }, ctx)
    assert('P1 一次传 10 条成功（工具不报错）', r.isError !== true, JSON.stringify(r).slice(0, 160))
    const c = diskCard('c1')
    eq('P2 10 条全部落盘', (c.verifications ?? []).length, 10)
    eq('P3 顶部汇总：10 条全 pass', (c.verifications ?? []).filter((v) => v.result === 'pass').length, 10)
    eq('P4 revision 整批只 +1', (c.revision ?? 0) - before, 1)
    assert('P5 回执逐条写清序号 + 标题', (r.content.match(/\d+\. 「用例 \d+」/g) ?? []).length === 10, r.content.slice(0, 200))
    assert('P6 回执说明新用例（没有「第 N 次运行」）', !/次运行/.test(r.content), r.content.slice(0, 200))
    eq('P7 每条都是新用例（history 空）', (c.verifications ?? []).every((v) => !(v.history ?? []).length), true)
    return
  }

  if (scen === 'batch-rollback') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const beforeBytes = boardBytes()
    const beforeCard = JSON.stringify(M.store.getCard('c1'))

    /* 第 3 条空标题 → 整批不写、报错指明第 3 条。 */
    const items = [vItem(1), vItem(2), vItem(3, { title: '   ' }), vItem(4)]
    const r = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target(), items }, ctx)
    assert('R1 第 3 条空标题 → 工具拒（isError）', r.isError === true, JSON.stringify(r).slice(0, 160))
    assert('R2 报错指明第 3 条', /第 3 条：/.test(r.content), r.content.slice(0, 200))
    assert('R3 报错是服务层原话（用例标题（title）不能为空）', /用例标题（title）不能为空/.test(r.content), r.content.slice(0, 200))
    eq('R4 整批回滚：board.json 字节级不变', boardBytes() === beforeBytes, true)
    eq('R5 整批回滚：内存卡零变化（verifications 仍空）', JSON.stringify(M.store.getCard('c1')) === beforeCard, true)

    /* 枚举错也指明第 3 条：category 打错。 */
    const items2 = [vItem(1), vItem(2), vItem(3, { category: 'bogus' }), vItem(4)]
    const r2 = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target(), items: items2 }, ctx)
    assert('R6 第 3 条枚举错 → 拒', r2.isError === true, JSON.stringify(r2).slice(0, 160))
    assert('R7 枚举错报错也指明第 3 条', /第 3 条：/.test(r2.content), r2.content.slice(0, 200))
    eq('R8 枚举错同样整批回滚（字节级不变）', boardBytes() === beforeBytes, true)
    return
  }

  if (scen === 'batch-rerun') {
    writeBoard([
      mkCard({
        verifications: [
          {
            id: 'v1',
            title: '已有用例',
            category: 'positive',
            result: 'fail',
            createdAt: NOW,
            command: 'npm test'
          }
        ]
      })
    ])
    M.store.getCard('c1')
    const before = diskCard('c1').revision ?? 0
    /* 批内两条同名：「已有用例」重跑 + 「新用例」 */
    const items = [
      { title: '已有用例', category: 'regression', result: 'pass', evidence: '这次过了' },
      { title: '新用例', category: 'negative', result: 'fail' }
    ]
    const r = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target(), items }, ctx)
    assert('N1 批里带重跑成功', r.isError !== true, JSON.stringify(r).slice(0, 160))
    const c = diskCard('c1')
    const old = (c.verifications ?? []).find((v) => v.title === '已有用例')
    assert('N2 同名重跑是一条（不是两条）', (c.verifications ?? []).filter((v) => v.title === '已有用例').length === 1, JSON.stringify((c.verifications ?? []).map((v) => v.title)))
    eq('N3 同名重跑：顶层 result 是新的 pass', old.result, 'pass')
    eq('N4 同名重跑：旧结论进 history（fail，一条）', (old.history ?? []).map((h) => h.result), ['fail'])
    eq('N5 同名重跑：category 以新的为准（regression）', old.category, 'regression')
    eq('N6 同名重跑：顶层带新 evidence', old.evidence, '这次过了')
    const fresh = (c.verifications ?? []).find((v) => v.title === '新用例')
    eq('N7 新用例 history 为空', fresh ? (fresh.history ?? []).length : -1, 0)
    eq('N8 revision 整批只 +1', (c.revision ?? 0) - before, 1)
    assert('N9 回执写清「第 2 次运行」且标了新用例', /第 2 次运行/.test(r.content) && /新用例/.test(r.content), r.content.slice(0, 300))
    return
  }

  if (scen === 'single-unchanged') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const before = diskCard('c1').revision ?? 0
    /* 单条写法（不给 items）照旧：正常写、回执是单条口径。 */
    const r = await M.tools.executeTool(
      'board_verify',
      { cardId: 'c1', target: target(), title: '单条用例', category: 'positive', result: 'pass', command: 'npm test' },
      ctx
    )
    assert('S1 单条写法仍成功', r.isError !== true, JSON.stringify(r).slice(0, 160))
    const c = diskCard('c1')
    eq('S2 单条落盘 1 条', (c.verifications ?? []).length, 1)
    eq('S3 单条 revision +1', (c.revision ?? 0) - before, 1)
    assert('S4 单条回执是单条口径（已记验收「单条用例」…到 #1）', /已记验收「单条用例」/.test(r.content) && /共 1 条用例/.test(r.content), r.content.slice(0, 200))

    /* target.revision 过期仍拒。 */
    const stale = { ...target(), revision: (c.revision ?? 0) - 1 }
    const r2 = await M.tools.executeTool(
      'board_verify',
      { cardId: 'c1', target: stale, title: '过期用例', category: 'positive', result: 'pass' },
      ctx
    )
    assert('S5 target.revision 过期仍拒（目标卡已变化，重新读取）', r2.isError === true && /重新读取|目标卡已变化|stale/.test(JSON.stringify(r2)), JSON.stringify(r2).slice(0, 200))
    eq('S6 过期拒绝零写入（仍 1 条）', (diskCard('c1').verifications ?? []).length, 1)

    /* 单条缺 title/category/result：明确报参数无效。 */
    const r3 = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target() }, ctx)
    assert('S7 单条缺 title/category/result → 参数无效', r3.isError === true && /参数无效/.test(r3.summary ?? ''), JSON.stringify({ s: r3.summary, c: (r3.content ?? '').slice(0, 120) }))
    return
  }

  if (scen === 'batch-shape') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const beforeBytes = boardBytes()
    const beforeCard = JSON.stringify(M.store.getCard('c1'))

    /* 六种非法形状逐条试：都必须被拒、报错可读不崩、盘字节零变化。 */
    const shapeCase = async (label, items, re) => {
      const r = await M.tools.executeTool('board_verify', { cardId: 'c1', target: target(), items }, ctx)
      const content = String(r.content ?? '')
      assert(`${label} → 拒（isError）`, r.isError === true, JSON.stringify(r).slice(0, 160))
      assert(`${label} → 报错原文匹配`, re.test(content), content.slice(0, 200))
      eq(`${label} → summary=参数无效`, r.summary, '参数无效')
      eq(`${label} → 盘字节不变`, boardBytes() === beforeBytes, true)
    }

    await shapeCase('Z1 items: [] 空数组', [], /items 是空数组[\s\S]*未改板/)
    await shapeCase('Z2 items: "abc" 非数组', 'abc', /items 必须是数组[\s\S]*未改板/)
    await shapeCase('Z3 items: 123 非数组', 123, /items 必须是数组[\s\S]*未改板/)
    await shapeCase('Z4 items: [null] 元素非对象', [null], /第 1 条：必须是对象/)
    await shapeCase('Z5 items: [1] 元素非对象', [1], /第 1 条：必须是对象/)
    await shapeCase('Z6 第二条为字符串', [vItem(1), 'x'], /第 2 条：必须是对象/)

    eq('Z7 六种边界都拒后仍零写入（verifications 0）', (diskCard('c1').verifications ?? []).length, 0)
    eq('Z8 六种边界都拒后 revision 仍 0', diskCard('c1').revision ?? 0, 0)
    eq('Z9 六种边界都拒后内存卡未变', JSON.stringify(M.store.getCard('c1')) === beforeCard, true)
    return
  }

  console.error(`不认识的场景：${scen}`)
  process.exit(1)
}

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
    'no-tx': ['batch-10'],
    'no-rollback': ['batch-rollback'],
    'no-index': ['batch-rollback'],
    'no-empty-check': ['batch-shape'],
    'no-nonarray-check': ['batch-shape'],
    'no-item-shape-check': ['batch-shape']
  }
  const only = BREAK ? breakScenarios[BREAK] ?? [] : SCENARIOS
  if (BREAK && only.length === 0) {
    console.log(`--break=${BREAK} 不认识（可选：${Object.keys(breakScenarios).join(' / ')}）`)
    process.exit(1)
  }
  for (const scen of only) {
    const root = path.join(os.tmpdir(), `deva-verify-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
      `  ${r.code === 0 && r.fails === 0 && !r.crashed ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(20)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了' : ''}`
    )
  }
  console.log(`\n结果：PASS ${totalP} / FAIL ${totalF}`)
  if (BREAK) {
    const target = only[0]
    const red = rows[0] && rows[0].fails > 0 && !rows[0].crashed
    console.log(`反向验证（--break=${BREAK}）：${target} ${red ? '已变红，该断言有效' : '仍然全绿 —— 假绿！'}`)
    process.exit(red ? 0 : 1)
  }
  process.exit(totalF > 0 ? 1 : 0)
}
