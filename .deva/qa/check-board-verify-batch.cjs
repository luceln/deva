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
 *  6. `repeat-pass`   **单条写入路径连写两次 pass**（真调 `board-verify.ts` 的 `runVerification`，
 *                     不 mock 写入）：仍是一条用例、history 里那条也是 pass、**不产生任何 fail 记录**、
 *                     `everFailed` 不为 true（盘上也不出现这个键）。
 *  7. `repeat-fail`   同一条连写两次 fail → 顶层 + history 一共两条 fail（没有互相覆盖），
 *                     `everFailed === true` 并真落进 board.json。
 *  8. `everfailed-sticky` 走**写入路径**的黏性事实：先 fail 一次、再 pass 21 次 →
 *                     history 被 `slice(-20)` 滚成 20 条（滚掉的那条正是 fail，逐条核对过），
 *                     `everFailed` 仍为 true。这是 #209 结项门读的那一位，此前只有手造 fixture
 *                     （`check-board-fail-first.cjs` 的 F15）验过读侧，写入侧一行断言都没有。
 *  9. `concurrent-same-rev` 同一 `revision` 快照 `Promise.all` 并发写同一张卡 →
 *                     **恰好一笔成功、一笔被拒**且回执要求重取 revision；只有一条用例、
 *                     history 一条首轮 fail、没丢也没重复；`revision` 只 +1。
 *                     ⚠️ 这条路径是**同步串行**的（`runVerification` 返回结果而不是 Promise，
 *                     `runBoardVerify` 里没有 await 间隙）——「并发」在这里的实情是：同一 tick 发起
 *                     两笔、带同一份 revision 快照，能被拦下靠的是 revision 快照门，不是并发锁。
 *                     判据把这句话落成两半：`Q0` 断言写入函数是同步的，`C1/C2` 断言一成一拒。
 *                     哪天写入路径变成真异步，`Q0` 会先红，提醒这条要重新设计。
 * 10. `go-round`       **写入 → 落盘 → 重启回读**闭环（#209 粘性标记）：写 fail 一次 + pass 21 次
 *                     （history 被 `slice(-20)` 滚成 20 条 pass），再由**另一个新进程**第一次
 *                     `getCard` 触发 `ensureLoaded → normalizeCard` 读盘，断言读回来的卡
 *                     `everFailed === true`、`failFirstVerdict` 判 ok、`closeoutItemGaps` 不报
 *                     `fail-first`，并断言 `failFirstExempt === false`（不走老卡豁免兜底）。
 *                     前面 7/8 两条只证明「盘上写了」，F15 的手造 fixture 又绕开了 `normalizeCard`
 *                     ——`board-normalize.ts:281` 那行保留不保留 `everFailed`，此前没有任何判据咬它。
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
 *  - `--break=no-everfailed`：把 `board-verify.ts` 里给 `everFailed` 赋值那行改成 `undefined`
 *    → `everfailed-sticky` 与 `repeat-fail` 必须都变红（写入端一删，全仓没有别的判据会红）。
 *  - `--break=no-everfailed-read`：把 `board-normalize.ts` 里保留 `everFailed` 的那一行删掉
 *    → `go-round` 必须变红（写进盘了、读回来被归一化裁掉，只有重启回读这一段能发现）。
 *
 * 跑法：
 *   node .deva/qa/check-board-verify-batch.cjs
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-tx
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-empty-check
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-nonarray-check
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-item-shape-check
 *   node .deva/qa/check-board-verify-batch.cjs --break=no-everfailed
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

const SCENARIOS = [
  'batch-10',
  'batch-rollback',
  'batch-rerun',
  'single-unchanged',
  'batch-shape',
  'repeat-pass',
  'repeat-fail',
  'everfailed-sticky',
  'concurrent-same-rev',
  'go-round'
]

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
      `export * as verifyMod from ${JSON.stringify(path.join(SVC, 'board-verify.ts'))}`,
      `export * as gates from ${JSON.stringify(path.join(REPO, 'apps', 'desktop', 'src', 'shared', 'board-gates.ts'))}`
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
      if (breakMode === 'no-everfailed-read') {
        /* 删掉 normalizeCard 里保留 everFailed 的那一行 → 写进盘了，重启读盘时被归一裁掉。 */
        build.onLoad({ filter: /services[\\/]board-normalize\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor = '            ...(x.everFailed === true ? { everFailed: true } : {}),\n'
          if (!src.includes(anchor.replace(/\n/g, '\r\n')) && !src.includes(anchor)) {
            throw new Error('break no-everfailed-read 锚点没命中')
          }
          src = src.replace(anchor.replace(/\n/g, '\r\n'), '').replace(anchor, '')
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
      }
      if (breakMode === 'no-everfailed') {
        /* 删掉「给 everFailed 赋值」那一行：写入侧的黏性标记不再落盘，只靠读侧 fixture 的判据照样全绿。 */
        build.onLoad({ filter: /services[\\/]board-verify\.ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          const anchor =
            "    prev?.everFailed === true || prev?.result === 'fail' || input.result === 'fail' ? true : undefined"
          if (!src.includes(anchor)) throw new Error('break no-everfailed 锚点没命中')
          src = src.replace(anchor, '    undefined')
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

  /* ── 单条写入路径（真调 board-verify.ts 的 runVerification，不 mock） ── */
  if (scen === 'repeat-pass') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const r1 = M.verifyMod.runVerification('c1', {
      title: '重复用例',
      category: 'positive',
      result: 'pass',
      evidence: '第一次过'
    })
    assert(
      'Q0 写入函数是同步的（返回结果而不是 Promise —— 并发场景靠这个事实成立）',
      !(r1 instanceof Promise) && r1 && typeof r1.ok === 'boolean',
      String(r1 && r1.constructor && r1.constructor.name)
    )
    const r2 = M.verifyMod.runVerification('c1', {
      title: '重复用例',
      category: 'positive',
      result: 'pass',
      evidence: '第二次还是过'
    })
    assert('Q1 两次 pass 写入都成功', r1.ok === true && r2.ok === true, JSON.stringify({ a: r1.ok, b: r2.ok }))
    const c = diskCard('c1')
    const v = (c.verifications ?? []).find((x) => x.title === '重复用例')
    eq('Q2 仍是同一条用例（不是堆成两条）', (c.verifications ?? []).length, 1)
    eq('Q3 顶层 result = pass', v ? v.result : null, 'pass')
    eq('Q4 history 里那一条也是 pass（全程没红过）', (v?.history ?? []).map((h) => h.result), ['pass'])
    assert('Q5 everFailed 不为 true（没红过就不写这个键）', v && v.everFailed !== true, JSON.stringify({ everFailed: v?.everFailed }))
    assert('Q6 board.json 原文里不出现 everFailed', !boardBytes().includes('everFailed'), `bytes=${boardBytes().length}`)
    return
  }

  if (scen === 'repeat-fail') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const r1 = M.verifyMod.runVerification('c1', {
      title: '重复失败用例',
      category: 'regression',
      result: 'fail',
      evidence: '第一次红'
    })
    const r2 = M.verifyMod.runVerification('c1', {
      title: '重复失败用例',
      category: 'regression',
      result: 'fail',
      evidence: '第二次还是红'
    })
    assert('X1 两次 fail 写入都成功', r1.ok === true && r2.ok === true, JSON.stringify({ a: r1.ok, b: r2.ok }))
    const c = diskCard('c1')
    const v = (c.verifications ?? []).find((x) => x.title === '重复失败用例')
    eq('X2 仍是同一条用例', (c.verifications ?? []).length, 1)
    eq('X3 顶层 + history 一共两条 fail（没有互相覆盖）', [v?.result, ...((v?.history ?? []).map((h) => h.result))], ['fail', 'fail'])
    eq('X4 两次的证据都在（顶层是新的、history 是上一次的）', [v?.evidence, v?.history?.[0]?.evidence], ['第二次还是红', '第一次红'])
    assert('X5 everFailed === true（写入端真的置了这个黏性标记）', v?.everFailed === true, JSON.stringify({ everFailed: v?.everFailed }))
    assert('X6 board.json 原文里落了 everFailed: true', /"everFailed": true/.test(boardBytes()), 'raw board.json')
    return
  }

  if (scen === 'everfailed-sticky') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const first = M.verifyMod.runVerification('c1', {
      title: '先红后绿用例',
      category: 'positive',
      result: 'fail',
      evidence: '首轮红'
    })
    assert('Y1 第 1 次 fail 写入成功', first.ok === true, JSON.stringify({ ok: first.ok }))
    let last = first
    for (let i = 2; i <= 22; i++) {
      last = M.verifyMod.runVerification('c1', {
        title: '先红后绿用例',
        category: 'positive',
        result: 'pass',
        evidence: `第 ${i} 次`
      })
    }
    assert('Y2 之后 21 次 pass 写入全部成功', last.ok === true, JSON.stringify({ ok: last.ok }))
    const c = diskCard('c1')
    const v = (c.verifications ?? []).find((x) => x.title === '先红后绿用例')
    eq('Y3 顶层 result = pass', v?.result, 'pass')
    eq('Y4 history 被 slice(-20) 滚成 20 条（上限真的生效）', (v?.history ?? []).length, 20)
    assert(
      'Y5 滚过之后 history 里一条 fail 都没有（证明旧 fail 已被滚掉）',
      (v?.history ?? []).length > 0 && (v?.history ?? []).every((h) => h.result === 'pass'),
      JSON.stringify((v?.history ?? []).map((h) => h.result))
    )
    eq('Y6 滚掉的正是首轮 fail：history 最早那条是「第 2 次」', v?.history?.[0]?.evidence, '第 2 次')
    assert('Y7 everFailed 仍为 true（走写入路径的黏性标记，不是手造 fixture）', v?.everFailed === true, JSON.stringify({ everFailed: v?.everFailed }))
    return
  }

  if (scen === 'concurrent-same-rev') {
    writeBoard([
      mkCard({
        verifications: [
          {
            id: 'v1',
            title: '并发用例',
            category: 'positive',
            result: 'fail',
            createdAt: NOW,
            evidence: '首轮红'
          }
        ]
      })
    ])
    M.store.getCard('c1')
    const rev = diskCard('c1').revision ?? 0
    const snap = { ...target(), revision: rev }
    /* 同一 tick 发起两笔、带同一份 revision 快照：看的是快照门与「没有丢失更新」。 */
    const [a, b] = await Promise.all([
      M.tools.executeTool('board_verify', { cardId: 'c1', target: snap, title: '并发用例', category: 'positive', result: 'pass', evidence: '并发甲' }, ctx),
      M.tools.executeTool('board_verify', { cardId: 'c1', target: snap, title: '并发用例', category: 'positive', result: 'pass', evidence: '并发乙' }, ctx)
    ])
    const oks = [a, b].filter((r) => r.isError !== true)
    const bads = [a, b].filter((r) => r.isError === true)
    const okEvidence = a.isError !== true ? '并发甲' : '并发乙'
    const badEvidence = a.isError !== true ? '并发乙' : '并发甲'
    eq('C1 两笔并发写：恰好一笔成功', oks.length, 1)
    eq('C2 另一笔被拒', bads.length, 1)
    assert(
      'C3 被拒那笔的回执说清 rev 已过期 + 怎么恢复（summary 是 stale 那一档，正文给出新 revision 的 target）',
      bads.length === 1 &&
        String(bads[0].summary ?? '') === '目标卡已变化，重新读取' &&
        new RegExp(`快照 revision ${rev}，实际 ${rev + 1}`).test(String(bads[0].content ?? '')) &&
        /重试/.test(String(bads[0].content ?? '')) &&
        String(bads[0].content ?? '').includes(`"revision":${rev + 1}`),
      JSON.stringify({ summary: bads[0]?.summary, content: String(bads[0]?.content ?? '').slice(0, 240) })
    )
    const c = diskCard('c1')
    const v = (c.verifications ?? []).find((x) => x.title === '并发用例')
    eq('C4 盘上仍只有一条用例（没被覆盖成两条）', (c.verifications ?? []).length, 1)
    eq('C5 顶层 result = pass（成功那笔的结果）', v?.result, 'pass')
    eq('C6 history 一条（首轮 fail），没丢也没重复', (v?.history ?? []).map((h) => h.result), ['fail'])
    eq('C7 顶层证据是成功那笔的', v?.evidence, okEvidence)
    assert(
      'C8 被拒那笔的证据一个字都没进 board.json（写入被整笔挡住）',
      !boardBytes().includes(badEvidence),
      `被拒证据=${badEvidence}`
    )
    eq('C9 revision 只 +1（被拒那笔没落盘）', (c.revision ?? 0) - rev, 1)
    return
  }

  /* ── 写入 → 落盘 → 重启回读（#209 粘性标记）：这条新进程读盘，走 ensureLoaded → normalizeCard ── */
  if (scen === 'go-round-readback') {
    const card = M.store.getCard('c1') /* 首次调用即触发读盘 + normalizeCard（不是内存里那张卡） */
    const v = ((card && card.verifications) ?? []).find((x) => x.title === '先红后绿用例')
    assert(
      'W1 新进程读盘后 everFailed 仍为 true（normalizeCard 保留了那一行）',
      v?.everFailed === true,
      JSON.stringify({ everFailed: v?.everFailed })
    )
    assert(
      'W2 读回来的卡判 ok（不是 no-fail：history 里已无 fail，全靠黏性标记）',
      M.gates.failFirstVerdict(card).state === 'ok',
      JSON.stringify(M.gates.failFirstVerdict(card))
    )
    assert(
      'W3 这张卡没被老卡豁免兜底（exempt=false，判定真的走了）',
      M.gates.failFirstExempt(card) === false,
      JSON.stringify({ enteredColumnAt: card?.enteredColumnAt, createdAt: card?.createdAt })
    )
    const keys = M.gates.closeoutItemGaps(card).map((g) => g.key)
    assert('W4 结项门不报 fail-first（重启后合规的卡不会被误拦）', !keys.includes('fail-first'), JSON.stringify(keys))
    return
  }

  if (scen === 'go-round') {
    const at = Date.parse('2026-12-28T00:00:00+08:00') /* 门上线之后建的卡，不吃老卡豁免 */
    writeBoard([{ ...mkCard({}), createdAt: at, updatedAt: at, enteredColumnAt: at }])
    M.store.getCard('c1')
    const first = M.verifyMod.runVerification('c1', {
      title: '先红后绿用例',
      category: 'positive',
      result: 'fail',
      evidence: '首轮红'
    })
    assert('G1 第 1 次 fail 写入成功', first.ok === true, JSON.stringify({ ok: first.ok }))
    let last = first
    for (let i = 2; i <= 22; i++) {
      last = M.verifyMod.runVerification('c1', {
        title: '先红后绿用例',
        category: 'positive',
        result: 'pass',
        evidence: `第 ${i} 次`
      })
    }
    assert('G2 之后 21 次 pass 写入全部成功', last.ok === true, JSON.stringify({ ok: last.ok }))
    const v = (diskCard('c1').verifications ?? []).find((x) => x.title === '先红后绿用例')
    assert(
      'G3 盘上 history 已滚成 20 条全 pass（旧 fail 滚掉了），且 everFailed: true 落了盘',
      (v?.history ?? []).length === 20 &&
        (v?.history ?? []).every((h) => h.result === 'pass') &&
        /"everFailed": true/.test(boardBytes()),
      JSON.stringify({ hist: (v?.history ?? []).length, everFailed: v?.everFailed })
    )
    /* 同进程里 store 已经是内存卡，证明不了「重启后回读」：起新进程，只读盘。 */
    const rb = spawnSync(process.execPath, [__filename, 'go-round-readback'], {
      env: process.env,
      encoding: 'utf8',
      timeout: 120000
    })
    const rbOut = `${rb.stdout ?? ''}${rb.stderr ?? ''}`
    process.stdout.write(rbOut)
    assert(
      'G4 读盘子进程干净跑完（exit 0、走到了收尾行；它的 FAIL 行会计入本场景）',
      rb.status === 0 && /〔go-round-readback〕done/.test(rbOut),
      JSON.stringify({ status: rb.status, out: rbOut.slice(0, 160) })
    )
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
    'no-item-shape-check': ['batch-shape'],
    'no-everfailed': ['everfailed-sticky', 'repeat-fail'],
    'no-everfailed-read': ['go-round']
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
    /* 列出的每个场景都必须真变红：只看第一个或只看退出码，分不清「锚点过期 / 断言没咬住」与真的验到了。 */
    const allRed = rows.length === only.length && rows.every((r) => r.fails > 0 && !r.crashed)
    console.log(
      `反向验证（--break=${BREAK}）：${only.join(' / ')} ${allRed ? '已全部变红，该断言有效' : '没有全部变红 —— 假绿！'}`
    )
    process.exit(allRed ? 0 : 1)
  }
  process.exit(totalF > 0 ? 1 : 0)
}
