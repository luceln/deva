#!/usr/bin/env node
/**
 * 判据：#116 `board_feature` 工具（AI 改一张卡的功能点清单）—— 行为级判据。
 *
 * ## 它管什么
 *
 * 卡 #116 的 8 条验收标准逐条钉住：
 *   1. 正例：空功能点卡 add 一条 → board_get 的 features 段出现该条（带 featureId）、进度由空变 0/1；
 *   2. 正例：done / dropped（带理由）/ 恢复 todo / 改内容 / 删除 五个动作各跑一次，board_get 与预期一致，
 *      dropped 条目带 dropReason；
 *   3. 空：add / set_text 传空串或纯空白被拒、报错透传服务层「功能点的内容不能为空」；
 *      缺 action / 缺 featureId 给可读报错不崩；
 *   4. 长：2000 字文本不截断；文本带换行被压成一行；
 *   5. 错：已结项卡被拒；不存在的 cardId 被拒且不写到别的卡；target 快照不符被拒；
 *      featureId 不存在回 not-found 原文；对 dropped 条目直接标 done 被拒并提示先改状态；
 *   6. 重复：同一文本 add 两次得两条不同 id（不合并）；同一条 done 两次幂等；
 *      remove 两次第二次回 not-found；
 *   7. 并发：两条并发 add 都落盘不丢条目；按 id 改不按下标；
 *   8. 回归：tool-catalog 里 board_feature 为 edit 档、member:false、不进 loopTools；
 *      board_get 的 features-empty 缺口提到该工具，其余 5 处指引文案保持原样；typecheck 通过。
 *
 * ## 为什么一个场景一个子进程
 *
 * `board-store.ts` 是模块级懒加载（`loaded` 只读一次盘）：同一进程里第二次 `writeBoard` 不会被看见。
 * 每个场景由父进程 spawn 一个子进程、各配一个临时 DEVA_HOME（绝不碰 ~/.deva-plus）。
 *
 * ## 反向验证（--break=<name>，必须变红）
 *
 *  - `--break=no-id-in-get`：board_get 的功能点行不再带 featureId（契约问题 ① 回退）→ add-flow 必红；
 *  - `--break=allow-dropped-done`：去掉 done 对 dropped 条目的拦截 → errors 必红；
 *  - `--break=no-target-guard`：boardEntryGuard 跳过 target 快照校验 → errors 必红。
 *
 * 跑法：
 *   node .deva/qa/check-board-feature.cjs
 *   node .deva/qa/check-board-feature.cjs --break=no-id-in-get
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SHARED = path.join(REPO, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

const NOW = 1700000000000
const SCENARIOS = ['add-flow', 'empty-args', 'long-text', 'errors', 'repeat', 'concurrent', 'regression']

/** 各破坏模式下「必须变红」的场景。 */
const BREAK_SCENARIOS = {
  'no-id-in-get': ['add-flow'],
  'allow-dropped-done': ['errors'],
  'no-target-guard': ['errors']
}

/* ── 打包（可带破坏注入）────────────────────────────────────────────────── */
async function buildBundle(breakMode) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-feature')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, breakMode ? `bundle-break-${breakMode}.cjs` : 'bundle.cjs')
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as catalog from ${JSON.stringify(path.join(SVC, 'tool-catalog.ts'))}`,
      `export * as features from ${JSON.stringify(path.join(SVC, 'board-features.ts'))}`
    ].join('\n')
  )
  const patchPlugin = {
    name: 'break-board-feature',
    setup(build) {
      if (!breakMode) return
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        const must = (from, to) => {
          if (!src.includes(from)) throw new Error(`--break=${breakMode} 锚点没命中：${from}`)
          src = src.replace(from, to)
        }
        if (breakMode === 'no-id-in-get') {
          /* 契约问题 ① 回退：board_get 的功能点行不带 featureId。 */
          must(
            'lines.push(`- [${box}] ${f.text}${why}  \\`${f.id}\\``)',
            'lines.push(`- [${box}] ${f.text}${why}`)'
          )
        } else if (breakMode === 'allow-dropped-done') {
          /* 去掉「dropped 条目不能直接标 done」的拦截。 */
          must("if (cur?.status === 'dropped') {", "if (false && cur?.status === 'dropped') {")
        } else if (breakMode === 'no-target-guard') {
          /* 跳过 target 快照校验：错快照 / 错卡也会被放行。 */
          must('if (tg) return { fail: tg }', 'if (false && tg) return { fail: tg }')
        } else {
          throw new Error('未知的 --break=' + breakMode)
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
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
    plugins: breakMode ? [patchPlugin] : []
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
  title: o.title ?? '功能点测试卡',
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
  ...(o.features ? { features: o.features } : {}),
  ...(typeof o.closedAt === 'number' ? { closedAt: o.closedAt } : {}),
  ...(typeof o.discardedAt === 'number' ? { discardedAt: o.discardedAt } : {})
})

// ══ 子进程：单场景 ═══════════════════════════════════════════════════════════
async function runScenario(scen) {
  const bundle = process.env.QA_BUNDLE
  if (!bundle) throw new Error('缺 QA_BUNDLE')
  const M = require(bundle)
  const home = process.env.DEVA_HOME
  const boardPath = path.join(home, 'board.json')
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })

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

  const writeBoard = (cards) =>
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
  const readBoard = () => JSON.parse(fs.readFileSync(boardPath, 'utf8'))
  const diskCard = (id) => readBoard().cards.find((c) => c.id === id)
  const diskFeats = (id) => diskCard(id)?.features ?? []
  const lineOf = (text, needle) => String(text).split('\n').find((l) => l.includes(needle)) ?? '(无这一行)'

  const ctx = { sessionId: 'sess-feature', personaId: 'qa', signal: undefined }
  const exec = (name, args) => M.tools.executeTool(name, args, ctx)
  /* 目标卡快照：五项从内存里的当前卡读（revision 每次写盘都会 +1，写一次就要重取一次）。 */
  const tg = (id = 'c1') => ({
    cardId: id,
    projectId: 'p1',
    cardType: 'item',
    parentId: null,
    revision: M.store.getCard(id)?.revision ?? 0
  })
  const feat = (action, extra = {}) => exec('board_feature', { cardId: 'c1', target: tg(), action, ...extra })

  /* ── 1+2 正例：add 与五个动作 ─────────────────────────────────────────── */
  if (scen === 'add-flow') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')

    const g0 = await exec('board_get', { cardId: 'c1' })
    assert('A1 空功能点卡：board_get 不显示「功能点」一节', !/^## 功能点/m.test(g0.content), lineOf(g0.content, '功能点'))

    const r1 = await feat('add', { text: '登录页能打开' })
    assert('A2 add 成功（不报错）', r1.isError !== true, String(r1.content).slice(0, 160))
    eq('A3 落盘 1 条、状态 todo', diskFeats('c1').map((f) => [f.text, f.status]), [['登录页能打开', 'todo']])
    const id1 = diskFeats('c1')[0]?.id
    assert('A4 铸了 fp_ 前缀的 id', /^fp_\d+_[0-9a-f]{8}$/.test(id1 ?? ''), String(id1))

    const g1 = await exec('board_get', { cardId: 'c1' })
    assert('A5 进度由空变 0/1', /^## 功能点（0\/1）$/m.test(g1.content), lineOf(g1.content, '## 功能点'))
    assert(
      'A6 features 段出现该条且带 featureId',
      g1.content.includes(`- [ ] 登录页能打开  \`${id1}\``),
      lineOf(g1.content, '登录页能打开')
    )

    /* done */
    const r2 = await feat('done', { featureId: id1 })
    assert('A7 done 成功', r2.isError !== true, String(r2.content).slice(0, 160))
    eq('A8 done 后状态 done', diskFeats('c1').map((f) => f.status), ['done'])
    const g2 = await exec('board_get', { cardId: 'c1' })
    assert(
      'A9 board_get 进度 1/1 且打成 [x]',
      /^## 功能点（1\/1）$/m.test(g2.content) && g2.content.includes(`- [x] 登录页能打开  \`${id1}\``),
      lineOf(g2.content, '登录页能打开')
    )

    /* dropped（带理由） */
    const r3 = await feat('dropped', { featureId: id1, reason: '接口不稳' })
    assert('A10 dropped 成功', r3.isError !== true, String(r3.content).slice(0, 160))
    eq('A11 dropped 条目带 dropReason', [diskFeats('c1')[0]?.status, diskFeats('c1')[0]?.dropReason], ['dropped', '接口不稳'])
    const g3 = await exec('board_get', { cardId: 'c1' })
    assert(
      'A12 board_get 打成 [~] 并带废弃原因',
      g3.content.includes(`- [~] 登录页能打开（已废弃：接口不稳）  \`${id1}\``),
      lineOf(g3.content, '登录页能打开')
    )
    assert('A13 dropped 也算了结（进度 1/1）', /^## 功能点（1\/1）$/m.test(g3.content), lineOf(g3.content, '## 功能点'))

    /* 恢复待办 */
    const r4 = await feat('todo', { featureId: id1 })
    assert('A14 恢复待办成功', r4.isError !== true, String(r4.content).slice(0, 160))
    eq('A15 恢复后状态 todo、dropReason 清掉', [diskFeats('c1')[0]?.status, 'dropReason' in diskFeats('c1')[0]], ['todo', false])
    const g4 = await exec('board_get', { cardId: 'c1' })
    assert(
      'A16 board_get 回到 [ ] 且进度 0/1',
      g4.content.includes(`- [ ] 登录页能打开  \`${id1}\``) && /^## 功能点（0\/1）$/m.test(g4.content),
      lineOf(g4.content, '登录页能打开')
    )

    /* 改内容 */
    const r5 = await feat('set_text', { featureId: id1, text: '登录页能用密码登录' })
    assert('A17 set_text 成功', r5.isError !== true, String(r5.content).slice(0, 160))
    eq(
      'A18 内容已改、id 不变',
      [diskFeats('c1')[0]?.text, diskFeats('c1')[0]?.id],
      ['登录页能用密码登录', id1]
    )
    const g5 = await exec('board_get', { cardId: 'c1' })
    assert('A19 board_get 显示新内容', g5.content.includes(`- [ ] 登录页能用密码登录  \`${id1}\``), lineOf(g5.content, '登录页'))

    /* 删除 */
    const r6 = await feat('remove', { featureId: id1 })
    assert('A20 remove 成功', r6.isError !== true, String(r6.content).slice(0, 160))
    eq('A21 删除后 features 字段消失', diskCard('c1').features ?? null, null)
    const g6 = await exec('board_get', { cardId: 'c1' })
    assert('A22 board_get 不再显示功能点一节', !/^## 功能点/m.test(g6.content), lineOf(g6.content, '功能点'))
    return
  }

  /* ── 3 空：空串 / 纯空白 / 缺参 ────────────────────────────────────────── */
  if (scen === 'empty-args') {
    writeBoard([mkCard({ features: [{ id: 'fp_1_aaaaaaaa', text: '已有条目', status: 'todo' }] })])
    M.store.getCard('c1')
    const EMPTY_MSG = '功能点的内容不能为空'

    const r1 = await feat('add', { text: '' })
    assert('E1 add 空串被拒', r1.isError === true, String(r1.content).slice(0, 160))
    assert(`E2 add 空串透传服务层原文「${EMPTY_MSG}」`, r1.content.includes(EMPTY_MSG), String(r1.content).slice(0, 160))

    const r2 = await feat('add', { text: '   \n\t  ' })
    assert('E3 add 纯空白被拒且透传原文', r2.isError === true && r2.content.includes(EMPTY_MSG), String(r2.content).slice(0, 160))

    const r3 = await feat('set_text', { featureId: 'fp_1_aaaaaaaa', text: '' })
    assert('E4 set_text 空串被拒且透传原文', r3.isError === true && r3.content.includes(EMPTY_MSG), String(r3.content).slice(0, 160))

    const r4 = await feat('set_text', { featureId: 'fp_1_aaaaaaaa', text: '  \t ' })
    assert('E5 set_text 纯空白被拒且透传原文', r4.isError === true && r4.content.includes(EMPTY_MSG), String(r4.content).slice(0, 160))

    eq('E6 四次拒绝零写入（仍 1 条、原文未变）', diskFeats('c1').map((f) => f.text), ['已有条目'])

    const r5 = await exec('board_feature', { cardId: 'c1', target: tg() })
    assert(
      'E7 缺 action：可读报错不崩',
      r5.isError === true && /action 只能是 add \/ done \/ dropped \/ todo \/ set_text \/ remove 之一/.test(r5.content) && r5.summary === '参数无效',
      String(r5.content).slice(0, 200)
    )

    const r6 = await feat('done')
    assert(
      'E8 缺 featureId：可读报错不崩',
      r6.isError === true && /done 必须给 featureId/.test(r6.content) && r6.summary === '参数无效',
      String(r6.content).slice(0, 200)
    )

    const r7 = await feat('bogus')
    assert(
      'E9 未知 action 列出六个可选动作',
      r7.isError === true && /add \/ done \/ dropped \/ todo \/ set_text \/ remove/.test(r7.content),
      String(r7.content).slice(0, 200)
    )

    const r8 = await feat('add')
    assert('E10 add 缺 text：可读报错', r8.isError === true && /add 必须给 text/.test(r8.content), String(r8.content).slice(0, 160))

    const r9 = await feat('set_text', { featureId: 'fp_1_aaaaaaaa' })
    assert('E11 set_text 缺 text：可读报错', r9.isError === true && /set_text 必须给 text/.test(r9.content), String(r9.content).slice(0, 160))

    eq('E12 全部拒绝后仍 1 条未变', diskFeats('c1').map((f) => [f.text, f.status]), [['已有条目', 'todo']])
    return
  }

  /* ── 4 长：2000 字不截断 / 换行压一行 ──────────────────────────────────── */
  if (scen === 'long-text') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')
    const long = '功'.repeat(2000)

    const r1 = await feat('add', { text: long })
    assert('L1 2000 字 add 成功', r1.isError !== true, String(r1.content).slice(0, 160))
    const f1 = diskFeats('c1')[0]
    eq('L2 落盘文本长度 = 2000（不截断）', f1?.text.length, 2000)
    assert('L3 落盘内容逐字一致', f1?.text === long, `len=${f1?.text?.length}`)
    const g1 = await exec('board_get', { cardId: 'c1' })
    assert('L4 board_get 输出含完整 2000 字', g1.content.includes(long), `len=${String(g1.content).length}`)

    const r2 = await feat('add', { text: '第一行\n第二行\n  第三行' })
    assert('L5 带换行的 add 成功', r2.isError !== true, String(r2.content).slice(0, 160))
    const f2 = diskFeats('c1')[1]
    eq('L6 换行被压成一行', f2?.text, '第一行 第二行 第三行')
    assert('L7 落盘文本不含换行符', !/[\r\n]/.test(f2?.text ?? ''), JSON.stringify(f2?.text))

    const r3 = await feat('set_text', { featureId: f2.id, text: 'A\n\nB' })
    assert(
      'L8 set_text 带换行也压成一行',
      r3.isError !== true && diskFeats('c1')[1]?.text === 'A B',
      JSON.stringify(diskFeats('c1')[1]?.text)
    )
    return
  }

  /* ── 5 错：结项 / 无卡 / 快照 / not-found / dropped→done ───────────────── */
  if (scen === 'errors') {
    writeBoard([
      mkCard({ id: 'c1', seq: 1, features: [{ id: 'fp_1_aaaaaaaa', text: '已有条目', status: 'todo' }] }),
      mkCard({ id: 'c2', seq: 2, title: '已结项卡', column: 'done', closedAt: NOW }),
      mkCard({ id: 'c3', seq: 3, title: '另一张卡' })
    ])
    M.store.getCard('c1')

    /* 已结项卡：target 快照门先拒（`board-target.ts` 原文，未改写） */
    const r1 = await exec('board_feature', { cardId: 'c2', target: tg('c2'), action: 'add', text: '结项卡上不该能加' })
    assert('X1 已结项卡被拒', r1.isError === true, String(r1.content).slice(0, 160))
    assert('X2 报错透传原文（已结项，不能再写）', /已结项/.test(r1.content) && /不能再写|不能再改/.test(r1.content), String(r1.content).slice(0, 200))
    eq('X3 已结项卡零写入', diskCard('c2').features ?? null, null)

    /* 不存在的 cardId */
    const r2 = await exec('board_feature', {
      cardId: 'nope',
      target: { cardId: 'nope', projectId: 'p1', cardType: 'item', parentId: null, revision: 0 },
      action: 'add',
      text: '不该写到别的卡'
    })
    assert('X4 不存在的 cardId 被拒', r2.isError === true, String(r2.content).slice(0, 160))
    assert('X5 报错说明没有这张卡', /没有这张卡：nope/.test(r2.content), String(r2.content).slice(0, 160))
    eq('X6 不写到别的卡（c1 仍 1 条、c3 仍空）', [diskFeats('c1').length, diskCard('c3').features ?? null], [1, null])

    /* target 快照不符：revision 过期 / 项目不符 */
    const r3 = await exec('board_feature', { cardId: 'c1', target: { ...tg('c1'), revision: 999 }, action: 'add', text: 'stale' })
    assert('X7 target.revision 不符被拒', r3.isError === true && /已被改动|重新读取/.test(r3.content), String(r3.content).slice(0, 200))
    eq('X8 stale 零写入', diskFeats('c1').length, 1)

    const r4 = await exec('board_feature', { cardId: 'c1', target: { ...tg('c1'), projectId: 'p9' }, action: 'add', text: '错项目' })
    assert('X9 target.projectId 不符被拒', r4.isError === true && /目标项目不符/.test(r4.content), String(r4.content).slice(0, 200))

    const r4b = await exec('board_feature', { cardId: 'c1', action: 'add', text: '没带 target' })
    assert('X10 缺 target 快照被拒', r4b.isError === true && /必须带 `target`/.test(r4b.content), String(r4b.content).slice(0, 160))

    /* featureId 不存在 → not-found 原文 */
    const r5 = await feat('done', { featureId: 'fp_不存在' })
    assert(
      'X11 featureId 不存在回 not-found 原文',
      r5.isError === true && r5.content.includes('看板操作被拒绝（not-found）：这张卡上没有这个功能点：fp_不存在'),
      String(r5.content).slice(0, 200)
    )

    /* dropped 条目直接标 done → 拒并提示先改状态 */
    const r6 = await feat('dropped', { featureId: 'fp_1_aaaaaaaa', reason: '先不做' })
    assert('X12 准备：标 dropped 成功', r6.isError !== true, String(r6.content).slice(0, 160))
    const r7 = await feat('done', { featureId: 'fp_1_aaaaaaaa' })
    assert('X13 dropped 条目直接标 done 被拒', r7.isError === true, String(r7.content).slice(0, 200))
    assert('X14 提示先改状态', /先改状态/.test(r7.content), String(r7.content).slice(0, 200))
    eq('X15 被拒后状态仍是 dropped', diskFeats('c1')[0]?.status, 'dropped')

    /* 先 action: todo 再 done 才允许 */
    const r8 = await feat('todo', { featureId: 'fp_1_aaaaaaaa' })
    const r9 = await feat('done', { featureId: 'fp_1_aaaaaaaa' })
    assert(
      'X16 先 todo 再 done 才成功',
      r8.isError !== true && r9.isError !== true && diskFeats('c1')[0]?.status === 'done',
      JSON.stringify(diskFeats('c1'))
    )
    return
  }

  /* ── 6 重复：同文本两条 / done 幂等 / remove 两次 ───────────────────────── */
  if (scen === 'repeat') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')

    const r1 = await feat('add', { text: '重复的条目' })
    const r2 = await feat('add', { text: '重复的条目' })
    assert('R1 同文本 add 两次都成功', r1.isError !== true && r2.isError !== true, String(r2.content).slice(0, 160))
    const feats = diskFeats('c1')
    eq('R2 得两条（不合并）', feats.length, 2)
    assert('R3 两条 id 不同', !!feats[0]?.id && !!feats[1]?.id && feats[0].id !== feats[1].id, `${feats[0]?.id} / ${feats[1]?.id}`)
    const id2 = feats[1]?.id

    const d1 = await feat('done', { featureId: id2 })
    const d2 = await feat('done', { featureId: id2 })
    assert('R4 同一条 done 两次都成功（幂等）', d1.isError !== true && d2.isError !== true, String(d2.content).slice(0, 160))
    const after = diskFeats('c1')
    eq('R5 done 两次后仍两条、状态 [todo, done]', after.map((f) => f.status), ['todo', 'done'])
    eq('R6 两次 done 只动第二条（按 id 不按下标）', after.map((f) => f.id), [feats[0].id, id2])

    const rm1 = await feat('remove', { featureId: id2 })
    assert('R7 第一次 remove 成功', rm1.isError !== true, String(rm1.content).slice(0, 160))
    const rm2 = await feat('remove', { featureId: id2 })
    assert(
      'R8 第二次 remove 回 not-found 原文',
      rm2.isError === true && rm2.content.includes(`看板操作被拒绝（not-found）：这张卡上没有这个功能点：${id2}`),
      String(rm2.content).slice(0, 200)
    )
    eq('R9 只剩第一条（todo）', diskFeats('c1').map((f) => f.status), ['todo'])
    return
  }

  /* ── 7 并发：两条并发 add 都落盘、按 id 改不按下标 ──────────────────────── */
  if (scen === 'concurrent') {
    writeBoard([mkCard({})])
    M.store.getCard('c1')

    /* 服务层并发 add（界面 IPC 走的是同一条路，没有 target 快照门）：两条都要在盘上，不丢条目。 */
    const [a1, a2] = await Promise.all([
      Promise.resolve().then(() => M.features.addFeature('c1', '并发一', { sessionId: 'sess-feature', personaId: 'qa' })),
      Promise.resolve().then(() => M.features.addFeature('c1', '并发二', { sessionId: 'sess-feature', personaId: 'qa' }))
    ])
    assert('C1 两条并发 add 都成功', a1.ok === true && a2.ok === true, JSON.stringify([a1.ok, a2.ok]))
    const feats = diskFeats('c1')
    eq('C2 两条都落盘（不丢条目）', feats.map((f) => f.text).sort(), ['并发一', '并发二'].sort())
    eq('C3 两条 id 不同', new Set(feats.map((f) => f.id)).size, 2)

    /* 按 id 改，不按下标：标第二条 done，第一条必须仍是 todo。 */
    const second = feats.find((f) => f.text === '并发二')
    const d = await feat('done', { featureId: second.id })
    assert('C4 按 id 标第二条 done 成功', d.isError !== true, String(d.content).slice(0, 160))
    eq(
      'C5 只有第二条变 done（按下标会改错条目）',
      diskFeats('c1').map((f) => [f.text, f.status]).sort(),
      [['并发一', 'todo'], ['并发二', 'done']].sort()
    )

    /* 工具层两条并发 add：同一份 target 快照下第一条成功、第二条回 stale（不是静默丢条目），
       拿新快照补发后两条都在盘上。 */
    const t = tg()
    const [p1, p2] = await Promise.all([
      exec('board_feature', { cardId: 'c1', target: t, action: 'add', text: '工具并发一' }),
      exec('board_feature', { cardId: 'c1', target: t, action: 'add', text: '工具并发二' })
    ])
    const okCount = [p1, p2].filter((r) => r.isError !== true).length
    const staleCount = [p1, p2].filter((r) => r.isError === true && /已被改动|重新读取/.test(r.content)).length
    assert('C6 工具层同快照并发 add：一条成功、一条回 stale（不静默丢）', okCount === 1 && staleCount === 1, JSON.stringify([p1.content.slice(0, 60), p2.content.slice(0, 60)]))
    const retry = await feat('add', { text: '工具并发重试' })
    assert('C7 拿新快照补发成功', retry.isError !== true, String(retry.content).slice(0, 160))
    const texts = diskFeats('c1').map((f) => f.text)
    const toolAdded = texts.filter((x) => x === '工具并发一' || x === '工具并发二')
    assert(
      'C8 工具新增共 2 条在盘上（1 条成功 + 1 条重试；stale 那条没写进来）',
      texts.length === 4 && toolAdded.length === 1 && texts.includes('工具并发重试'),
      JSON.stringify(texts)
    )
    return
  }

  /* ── 8 回归：登记 / loopTools / 文案 / typecheck ───────────────────────── */
  if (scen === 'regression') {
    eq('G1 tool-catalog：board_feature 为 edit 档', M.catalog.builtinCategory('board_feature'), 'edit')
    eq('G2 EDIT_TOOLS 含 board_feature', M.catalog.EDIT_TOOLS.has('board_feature'), true)
    eq('G3 member:false（成员会话不给）', M.catalog.MEMBER_EXCLUDED.has('board_feature'), true)

    const loopSrc = fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8')
    assert('G4 不进 loopTools（agent-loop.ts 里没有 board_feature）', !loopSrc.includes('board_feature'), 'grep board_feature in agent-loop.ts')

    /* board_get 的 features-empty 缺口提到该工具 */
    writeBoard([
      mkCard({
        decisions: [
          { id: 'd1', conclusion: '把功能点做成工具', reason: '缺口无法自愈', scope: 'tools', stage: 'detail', status: 'confirmed', createdAt: NOW }
        ]
      })
    ])
    M.store.getCard('c1')
    const g = await exec('board_get', { cardId: 'c1' })
    const gapLine = lineOf(g.content, '功能点还是空的')
    assert('G5 board_get 报出 features-empty 缺口', /已有 1 条已确认的决策，功能点还是空的/.test(gapLine), gapLine)
    assert('G6 缺口修复建议提到 board_feature', /`board_feature` 加功能点/.test(gapLine), gapLine)

    /* 其余 5 处指引文案保持原样（一字不改） */
    const boardSrc = fs.readFileSync(path.join(SVC, 'board.ts'), 'utf8')
    const toolsSrc = fs.readFileSync(path.join(SVC, 'tools.ts'), 'utf8')
    const gatesSrc = fs.readFileSync(path.join(SHARED, 'board-gates.ts'), 'utf8')
    const guidance = [
      ['board.ts 系统提示', boardSrc, '把「接下来真正要做的事」用 board_feature 落成条目（做完标 done，决定不做标 dropped 并写理由）'],
      ['board_propose_decision 描述', toolsSrc, '`board_feature` 把「接下来真正要做的事」落成条目'],
      ['board_verify 描述', toolsSrc, '新冒出来要做的事落成 `board_feature` 条目——别只留在验收结论里'],
      ['board_update 描述', toolsSrc, '验收用 `board_verify`、可勾的条目用 `board_feature`'],
      ['board-gates 修复建议', gatesSrc, "fix: '做完用 board_feature 标 done；决定不做的标 dropped（要写理由）'"]
    ]
    for (const [name, src, needle] of guidance) {
      assert(`G7 指引文案保持原样：${name}`, src.includes(needle), needle.slice(0, 60))
    }

    /* typecheck（node 侧）：tsc --noEmit -p tsconfig.node.json */
    const tscBin = path.join(REPO, 'node_modules', 'typescript', 'bin', 'tsc')
    const tc = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', 'tsconfig.node.json', '--composite', 'false'], {
      cwd: path.join(REPO, 'apps', 'desktop'),
      encoding: 'utf8',
      timeout: 240000
    })
    assert('G8 typecheck:node 通过', tc.status === 0, tc.status === 0 ? 'exit 0' : String(`${tc.stdout ?? ''}${tc.stderr ?? ''}`).slice(0, 400))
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
  const only = BREAK ? BREAK_SCENARIOS[BREAK] ?? [] : SCENARIOS
  if (BREAK && only.length === 0) {
    console.log(`--break=${BREAK} 不认识（可选：${Object.keys(BREAK_SCENARIOS).join(' / ')}）`)
    process.exit(1)
  }
  const rows = []
  for (const scen of only) {
    const root = path.join(os.tmpdir(), `deva-board-feature-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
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
    const child = spawnSync(process.execPath, [__filename, scen], {
      env,
      encoding: 'utf8',
      timeout: scen === 'regression' ? 300000 : 120000
    })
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
      `  ${r.code === 0 && r.fails === 0 && !r.crashed ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(14)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了' : ''}`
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
