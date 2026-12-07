#!/usr/bin/env node
/**
 * 判据：两条「决策已确认、代码没实现」的缺口。
 *
 *  ## 一、子卡状态跟随父卡 draft（决策 #1）
 *
 *  决策原文：「父卡正式 → 其下所有子卡（含之后新增）正式；父卡草稿 → 子卡草稿；
 *  子卡不再独立走草稿确认；顶层卡仍恒草稿。」
 *
 *  守四件事：
 *   - **建子卡时跟随**（服务层 `createCard` 自己算，不信调用方传的 `draft`）；
 *   - **确认父卡时级联**（现有子卡一并转正，`enteredColumnAt` 不动）；
 *   - **子卡不能单独确认**（决策说「不再独立走草稿确认」）；
 *   - **顶层卡行为一个字没变**（回归）。
 *
 *  ## 二、看板搜索按编号（seq）匹配（决策 #1）
 *
 *  守三件事：
 *   - `#14` 与 `14` 都能命中 14 号卡，且命中里标明是「编号」；
 *   - `#abc` / `#` 不当编号，走原逻辑、不崩；
 *   - 纯数字不会**替代**文本匹配（标题里带 14 的卡照样命中）。
 *
 *  ## 反向（`--break`）
 *
 *  - `--break=create`：`createCard` 的 `draft` 改回 `input.draft !== false`（不跟随父卡）
 *    → 「建子卡跟随」两条红；
 *  - `--break=confirm`：`confirmDraft` 去掉级联循环 → 「确认父卡级联」红；
 *  - `--break=childguard`：`confirmDraft` 去掉「子卡不许单独确认」那道 → 对应用例红；
 *  - `--break=seq`：搜索去掉 seq 匹配 → 两条编号命中红。
 *
 * 用法：
 *   node .deva/qa/check-decision-gaps.cjs
 *   node .deva/qa/check-decision-gaps.cjs --break=seq
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'decision-gaps')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-gaps-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

const NOW = 1700000000000
const card = (id, seq, over) => ({
  id,
  seq,
  title: '卡 ' + seq,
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
  creator: { id: 'user', name: '本机用户' },
  ...over
})
const BOARD = path.join(process.env.DEVA_HOME, 'board.json')
const writeBoard = (cards) =>
  fs.writeFileSync(BOARD, JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'P' }], cards }, null, 2))
const diskCard = (id) => JSON.parse(fs.readFileSync(BOARD, 'utf8')).cards.find((c) => c.id === id)

/* 早于「现在」的进列时刻：用来验证级联**没有**顺手刷新它。 */
const OLD_ENTERED = NOW - 5 * 24 * 3600 * 1000

function bundle() {
  const patches = {
    create: (src) => src.replace('const draft = parent ? parent.draft !== false : input.draft !== false', 'const draft = input.draft !== false'),
    confirm: (src) =>
      src.replace(
        `  for (const child of cache.values()) {
    if (child.parentId !== id) continue
    child.draft = false
    child.dragged = false
    child.updatedAt = now
  }
`,
        ''
      ),
    childguard: (src) =>
      src.replace(
        `  if (c.parentId) {
    return {
      ok: false,
      reason: 'invalid',
      message: '子卡的草稿状态跟随父卡，不能单独确认；请确认父卡（父卡转正时子卡一并转正）'
    }
  }
`,
        ''
      ),
    seq: (src) =>
      src.replace("if (seqQuery !== null && c.seq === seqQuery) where.push('编号')", ''),
    /* 去掉 `draftProposal` 里按 `parentId` 拦子卡那一行 → 子草稿又会出 C 卡。 */
    ccard: (src) => src.replace("  if (card.parentId) return {}", ''),
    /* 去掉 `updateCard` 里对子卡 `draft` 的拦截 → 能把子卡与父卡掰开。 */
    updguard: (src) => src.replace("if (c.parentId && c.draft !== input.draft) {", 'if (false) {')
  }
  const plugin = {
    name: 'break',
    setup(build) {
      build.onLoad({ filter: /(board-card|tools)\.ts$/ }, (args) => {
        let contents = fs.readFileSync(args.path, 'utf8')
        if (args.path.endsWith('board-card.ts')) {
          if (BREAK === 'create') contents = patches.create(contents)
          if (BREAK === 'confirm') contents = patches.confirm(contents)
          if (BREAK === 'childguard') contents = patches.childguard(contents)
          if (BREAK === 'updguard') contents = patches.updguard(contents)
        }
        if (BREAK === 'seq' && args.path.endsWith('tools.ts')) contents = patches.seq(contents)
        if (BREAK === 'ccard' && args.path.endsWith('tools.ts')) contents = patches.ccard(contents)
        return { contents, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * as card from ${JSON.stringify(path.join(SVC, 'board-card.ts'))}\n` +
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n` +
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`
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
      plugins: BREAK ? [plugin] : [],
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

/* 人的身份三件套（`isHuman` 认 `kind: 'human'` + `id: 'user'`）；少一个 `kind` 就变成 AI 了。 */
const HUMAN = { id: 'user', name: '本机用户', kind: 'human' }
const CTX = { workspaceRoot: process.env.DEVA_HOME, memoryScopeRoot: process.env.DEVA_HOME }

async function main() {
  /* ── 夹具 ────────────────────────────────────────────────────────────────
   * **一次写全**：`board-store.ts` 是模块级 `let loaded = false` 懒加载，中途改 board.json
   * 不会重读（没有 reload 通道）。所以所有场景的卡都必须在第一次 ensureLoaded 之前落好。
   *
   * p-draft 草稿父卡；p-done 正式父卡；p-idem 已正式父卡（幂等用）；top-draft 顶层草稿卡（回归）；
   * p-guard 专供「子卡不许单独确认」；p-up / top-up 供 `updateCard` 那条路径。
   * 子卡 ch-a1/ch-a2 挂 p-draft；ch-b1 挂 p-done；ch-c1 挂 p-idem；ch-guard 挂 p-guard；ch-up 挂 p-up。
   * 编号：#1/#2/#3/#4/#30/#40/#42 是父卡，#10 起是子卡；另放 #14 / #15 供搜索。
   */
  writeBoard([
    card('p-draft', 1, { draft: true, enteredColumnAt: OLD_ENTERED }),
    card('p-done', 2, { draft: false, enteredColumnAt: OLD_ENTERED }),
    card('p-idem', 3, { draft: false }),
    card('top-draft', 4, { draft: true }),
    card('ch-a1', 10, { parentId: 'p-draft', childState: 'pending', draft: true, enteredColumnAt: OLD_ENTERED }),
    card('ch-a2', 11, { parentId: 'p-draft', childState: 'pending', draft: true, enteredColumnAt: OLD_ENTERED }),
    card('ch-b1', 12, { parentId: 'p-done', childState: 'pending', draft: false }),
    card('ch-c1', 13, { parentId: 'p-idem', childState: 'pending', draft: false }),
    /* 专供「子卡不许单独确认」用：父卡仍是草稿，子卡也草稿。 */
    card('p-guard', 30, { draft: true }),
    card('ch-guard', 31, { parentId: 'p-guard', childState: 'pending', draft: true }),
    /* 供 updateCard 那条路径：子卡草稿、父卡草稿、顶层草稿。 */
    card('p-up', 40, { draft: true }),
    card('ch-up', 41, { parentId: 'p-up', childState: 'pending', draft: true }),
    card('top-up', 42, { draft: true }),
    card('card-14', 14, { title: '滚动条压卡宽', description: '列滚动条不再挤压卡宽' }),
    card('card-15', 15, { title: '这里标题里有个 14 但编号是 15' })
  ])

  const M = await bundle()
  const { card: C, tools: T } = M

  /* ── 一、子卡跟随父卡 draft ──────────────────────────────────────────── */
  console.log('一、子卡状态跟随父卡 draft')

  /* a) 建子卡：服务层自己按父卡算，故意传反的 `draft` 也不能生效。 */
  const made1 = C.createCard({ title: '新子卡（父卡草稿）', parentId: 'p-draft', draft: false, creator: HUMAN })
  assert('A1 父卡草稿时建子卡 → draft:true（忽略入参里的 false）', made1.ok === true && made1.card.draft === true, JSON.stringify(made1.ok && made1.card.draft))
  /*
   * A5：子草稿**不出** C 卡（草稿转正提议）。出了也点不出结果——`confirmDraft` 直接拒子卡，
   * 所以那条提议是死路。这里直接用 `board_create` 工具走一遍，看回执里有没有 `reqproposal`。
   */
  const toolChild = await T.executeTool(
    'board_create',
    { title: 'AI 建的子卡（父卡草稿）', parentId: 'p-draft' },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  assert('A5 草稿父卡下建子卡：回执里不带 reqproposal（子卡不单独走草稿确认）', !('reqproposal' in toolChild), Object.keys(toolChild).join(','))
  const toolTop = await T.executeTool(
    'board_create',
    { title: 'AI 建的顶层卡', project: 'p1' },
    { ...CTX, sessionId: 'sess-1', personaId: 'ai-1' }
  )
  assert('A6 顶层草稿卡仍出 C 卡（reqproposal 还在）', 'reqproposal' in toolTop, Object.keys(toolTop).join(','))
  const made2 = C.createCard({ title: '新子卡（父卡正式）', parentId: 'p-done', draft: true, creator: HUMAN })
  assert('A2 父卡正式时建子卡 → draft:false（忽略入参里的 true）', made2.ok === true && made2.card.draft === false, JSON.stringify(made2.ok && made2.card.draft))
  const made3 = C.createCard({ title: '顶层卡', draft: false, creator: HUMAN })
  assert('A3 顶层卡仍按入参：传 false 就是正式（行为未变）', made3.ok === true && made3.card.draft === false)
  const made4 = C.createCard({ title: '顶层卡默认', creator: HUMAN })
  assert('A4 顶层卡不传 draft → 仍是草稿（行为未变）', made4.ok === true && made4.card.draft === true)

  /* b) 确认父卡 → 现有子卡一并转正，enteredColumnAt 不动。 */
  const conf = C.confirmDraft('p-draft', HUMAN)
  assert('B1 确认父卡成功', conf.ok === true, JSON.stringify(conf).slice(0, 80))
  assert('B2 父卡自己转正', diskCard('p-draft').draft === false)
  assert('B3 两个原有子卡一并转正', diskCard('ch-a1').draft === false && diskCard('ch-a2').draft === false, JSON.stringify([diskCard('ch-a1').draft, diskCard('ch-a2').draft]))
  assert('B4 建卡时新建的那张子卡也转正（它在 cache 里）', diskCard(made1.card.id).draft === false, String(diskCard(made1.card.id).draft))
  assert('B5 子卡的 enteredColumnAt 没被动过', diskCard('ch-a1').enteredColumnAt === OLD_ENTERED && diskCard('ch-a2').enteredColumnAt === OLD_ENTERED, `${diskCard('ch-a1').enteredColumnAt}`)
  assert('B6 父卡的 enteredColumnAt 也没动', diskCard('p-draft').enteredColumnAt === OLD_ENTERED)
  assert('B7 子卡的列没被改', diskCard('ch-a1').column === 'building', diskCard('ch-a1').column)
  assert('B8 别的父卡下的子卡不受影响', diskCard('ch-b1').draft === false && diskCard('ch-c1').draft === false)

  /* c) 父卡已正式时再确认 → 幂等不报错。 */
  const conf2 = C.confirmDraft('p-idem', HUMAN)
  assert('C1 已正式的父卡再确认 → 幂等 ok', conf2.ok === true, JSON.stringify(conf2).slice(0, 80))
  assert('C2 幂等后子卡仍正式', diskCard('ch-c1').draft === false)

  /* d) 子卡不能单独确认（决策：不再独立走草稿确认）。 */
  const solo = C.confirmDraft('ch-guard', HUMAN)
  assert('D1 子卡单独确认被拒（invalid）', solo.ok === false && solo.reason === 'invalid', JSON.stringify(solo).slice(0, 120))
  assert('D2 被拒后子卡仍是草稿（没有半截写入）', diskCard('ch-guard').draft === true)
  /* 父卡仍草稿：确认父卡时子卡跟着转正，两条路都走通。 */
  const guardParent = C.confirmDraft('p-guard', HUMAN)
  assert('D3 父卡转正后该子卡也转正', guardParent.ok === true && diskCard('ch-guard').draft === false, String(diskCard('ch-guard').draft))

  /* e) 顶层卡确认行为未变（回归）。 */
  const topConf = C.confirmDraft('top-draft', HUMAN)
  assert('E1 顶层草稿卡确认 → ok 且 draft:false', topConf.ok === true && diskCard('top-draft').draft === false)

  /*
   * f) 第三条改 `draft` 的路径：`updateCard`。它能把子卡与父卡掰开（父卡草稿、子卡正式），
   *    所以要拦；顶层卡照旧能改。
   */
  const upChild = C.updateCard({ id: 'ch-up', draft: false })
  assert('F1 updateCard 改子卡 draft → 被拒（invalid）', upChild.ok === false && upChild.reason === 'invalid', JSON.stringify(upChild).slice(0, 110))
  assert('F2 被拒后子卡仍是草稿', diskCard('ch-up').draft === true)
  const upChildSame = C.updateCard({ id: 'ch-up', draft: true })
  assert('F3 updateCard 传与现状相同的 draft → 放行（不算「掰开」，幂等）', upChildSame.ok === true, JSON.stringify(upChildSame).slice(0, 90))
  const upTop = C.updateCard({ id: 'top-up', draft: false })
  assert('F4 updateCard 改顶层卡 draft 仍然可以（行为未变）', upTop.ok === true && diskCard('top-up').draft === false)

  /* ── 二、看板搜索按编号匹配 ─────────────────────────────────────────── */
  console.log('\n二、看板搜索支持按 #编号(seq) 匹配')
  const search = async (query) => {
    const r = await T.executeTool('board_search', { query }, CTX)
    return String(r.content ?? '')
  }

  const s1 = await search('#14')
  assert('S1 搜 #14 → 命中 14 号卡并标「编号」', /#14[\s\S]*?命中：编号/.test(s1), s1.split('\n').slice(0, 3).join(' ⏎ '))
  assert('S2 搜 #14 不命中 15 号卡', !/#15 /.test(s1), s1.split('\n').find((l) => l.includes('#15')) ?? '(无)')

  const s2 = await search('14')
  assert('S3 搜 14（不带 #）→ 同样按编号命中 14 号卡', /#14[\s\S]*?命中：编号/.test(s2), s2.split('\n').slice(0, 3).join(' ⏎ '))
  assert(
    'S4 搜 14 时标题里的 14 也照样命中（编号不替代文本匹配）',
    /#15[\s\S]*?命中：标题/.test(s2),
    s2.split('\n').find((l) => l.includes('#15')) ?? '(无)'
  )

  const s3 = await search('#abc')
  assert('S5 搜 #abc → 不当编号、不崩、0 条', /没有卡命中/.test(s3), s3.split('\n')[0])
  const s4 = await search('#')
  assert('S6 搜 # → 不当编号、不崩（0 条）', /没有卡命中/.test(s4), s4.split('\n')[0])
  const s5 = await search('#014')
  assert('S7 搜 #014 → 前导 0 仍按 14 号命中', /#14[\s\S]*?命中：编号/.test(s5), s5.split('\n')[0])

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (BREAK) {
    const effective = fail > 0
    console.log(`反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：PASS ${pass} / FAIL ${fail}`)
    process.exit(effective ? 0 : 1)
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})