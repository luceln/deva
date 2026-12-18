#!/usr/bin/env node
/*
 * #40：AI 工具支持改卡类型与归类归属（已有看板迁移）——行为级判据。
 *
 * 验的是模型真正走的两条工具调用链（`executeTool('board_set_card_type' / 'board_assign_child')`）
 * 与服务层守卫（`setCardType` / `assignChild`），外加一份「旧模型」样例数据走完整理链路：
 * 旧归类（无 cardType、带工作项占列）→ category，旧工作项挂回 parentId，再把缺列 / 需换列的卡移到目标列。
 *
 * 断言分五组：
 *   S  工具可从 tool_search 看到并调用（toolUsage / toolSpecs / tool_search 枚举）
 *   L  旧数据载入后的读侧口径（effectiveCardType 推断、缺 column 归一、草稿对齐、不写盘回填）
 *   M  旧看板整理链路（改类型 / 挂入 / 换归类 / 移出 / 挂回 / 移列 / 幂等 noop 不写盘）
 *   P  正向：工作项 ⇄ 归类（无工作项时两个方向都能改）
 *   N  反向：降级有工作项、工作项升归类、挂自己、挂子孙、目标非归类、草稿归类、跨项目、结项 / 回收站、
 *      target 快照不符、参数缺失；V 为服务层直调守卫
 *
 * 跑法：node .deva/qa/check-board-migrate.cjs [--break=a|b|c|d|e|f|g|h]
 * 反向（注入产品源码内存副本，不改盘）：
 *   a 去掉 setCardType 的「有工作项不许降级」守卫       → N1 / V1 红
 *   b 去掉 setCardType 的「工作项不许升归类」守卫       → N2 红
 *   c 去掉 assignChild 的「不能挂自己」守卫           → N3 红
 *   d 去掉 assignChild 的「目标必须是归类」守卫       → N5 / V3 红
 *   e setCardType 按「有效类型」判 noop（老归类不写盘）→ M2 / M3 红
 *   f 去掉 assertBoardTarget 的 revision 比对         → N8e 红
 *   g 移出归类时不删 childState                        → M12 红
 *   h 去掉 parentId 缺省拒绝                          → N11a 红
 * 跑完逐条核对「该红的红了没」。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SRC_MAIN = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const DAY = 86400000

let pass = 0
let fail = 0
const results = []
function check(id, label, cond, actual) {
  if (cond) {
    pass++
    results.push({ id, good: true })
    console.log(`  PASS ${id} ${label}`)
  } else {
    fail++
    results.push({ id, good: false })
    const shown = actual === undefined ? '' : ` :: 实际=${String(actual).slice(0, 240)}`
    console.log(`  FAIL ${id} ${label}${shown}`)
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-migrate-'))
process.env.DEVA_HOME = home
fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
const boardPath = () => path.join(home, 'board.json')
/*
 * 质量门默认三列全开：AI 的 `board_move` 往前推只会提交推进申请（列不变，等用户点确认）。
 * 本判据要验「整理时把旧工作项移到目标列」这一步真的落盘，所以在临时 DEVA_HOME 里把质量门关掉
 * ——这是既有设计，不是 #40 的缺口；默认门开着时移列需用户确认，已在回报里列为兼容注意点。
 */
fs.writeFileSync(
  path.join(home, 'board-settings.json'),
  JSON.stringify({ qualityGates: { clarified: false, planned: false, building: false } })
)

/* 「旧模型」样例卡：没有 cardType（除非显式给），也没有 comments / decisions / creator，
   模拟重构前写下的数据；column 故意在一张旧工作项上缺失。 */
const legacyCard = (o) => ({
  id: o.id,
  seq: o.seq,
  title: o.title,
  kind: 'req',
  ...(o.column ? { column: o.column } : {}),
  projectId: o.projectId ?? 'p1',
  draft: o.draft === true,
  dragged: false,
  createdAt: Date.now() - 30 * DAY,
  updatedAt: Date.now() - 10 * DAY,
  ...(o.parentId ? { parentId: o.parentId } : {}),
  ...(o.childOrder !== undefined ? { childOrder: o.childOrder } : {}),
  ...(o.childState ? { childState: o.childState } : {}),
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(o.closedAt ? { closedAt: o.closedAt } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {})
})

function writeHome(cards) {
  fs.writeFileSync(
    boardPath(),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(...cards.map((c) => c.seq)),
        projects: [
          { id: 'p1', name: '旧看板', createdAt: 1, updatedAt: 1 },
          { id: 'p2', name: '另一个项目', createdAt: 1, updatedAt: 1 }
        ],
        cards
      },
      null,
      2
    )
  )
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-migrate')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const outFile = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { toolUsage, buildToolSearchTool } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-search'))}\n` +
      `export { cache as boardCache, getCard, allCards } from ${JSON.stringify(path.join(SRC_MAIN, 'board-store'))}\n` +
      `export { effectiveCardType } from ${JSON.stringify(path.join(SRC, 'shared', 'board-protocol'))}\n` +
      `export { snapshotOf } from ${JSON.stringify(path.join(SRC_MAIN, 'board-target'))}\n` +
      `export { setCardType, assignChild } from ${JSON.stringify(path.join(SRC_MAIN, 'board'))}\n`
  )
  const swap = (src, anchor, repl, tag) => {
    if (!src.includes(anchor)) throw new Error(`break ${tag} 锚点没命中：${anchor}`)
    return src.replace(anchor, repl)
  }
  const breakPlugin = {
    name: 'break-migrate',
    setup(build) {
      build.onLoad({ filter: /services[\\/]board-card\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'a') src = swap(src, '    if (kids.length > 0) {', '    if (false) {', 'a')
        if (BREAK === 'b') src = swap(src, '  } else if (c.parentId) {', '  } else if (false) {', 'b')
        if (BREAK === 'e') {
          src = swap(
            src,
            '  if (c.cardType === cardType) return { ok: true, card: c }',
            '  if (effectiveCardType(c, [...cache.values()].some((x) => x.parentId === c.id)) === cardType) return { ok: true, card: c }',
            'e'
          )
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
      build.onLoad({ filter: /services[\\/]board-child\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'c') src = swap(src, '  if (parent.id === c.id) {', '  if (false) {', 'c')
        if (BREAK === 'd') {
          src = swap(src, '  if (effectiveCardType(parent, parentHasChildren) !== \'category\') {', '  if (false) {', 'd')
        }
        if (BREAK === 'g') {
          src = swap(
            src,
            '    delete c.parentId\n    delete c.childOrder\n    delete c.childState\n    delete c.shelvedAt',
            '    delete c.parentId\n    delete c.childOrder\n    delete c.shelvedAt',
            'g'
          )
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
      build.onLoad({ filter: /services[\\/]board-target\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'f') {
          src = swap(
            src,
            '  if (target.revision !== undefined && target.revision !== null) {\n    const actual = c.revision ?? 0\n    const want = typeof target.revision === \'number\' && Number.isFinite(target.revision) ? target.revision : 0\n    if (want !== actual) {',
            '  if (target.revision !== undefined && target.revision !== null) {\n    const actual = c.revision ?? 0\n    const want = typeof target.revision === \'number\' && Number.isFinite(target.revision) ? target.revision : 0\n    if (false) {',
            'f'
          )
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
      build.onLoad({ filter: /services[\\/]tools\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'h') src = swap(src, "  if (!('parentId' in a) || a.parentId === undefined) {", '  if (false) {', 'h')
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
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins: BREAK ? [breakPlugin] : []
  })
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(outFile)
  try {
    fs.unlinkSync(outFile)
  } catch {
    /* ignore */
  }
  return mod
}

const ctx = { sessionId: 'sess-migrate', personaId: 'qa', workspaceRoot: null, memoryScopeRoot: null, signal: undefined }

const BREAKS = {
  a: ['N1', 'V1'],
  b: ['N2'],
  c: ['N3'],
  d: ['N5', 'V3'],
  e: ['M2', 'M3'],
  f: ['N8e'],
  g: ['M12'],
  h: ['N11a']
}

async function main() {
  const T = await buildBundle()
  const { executeTool, getCard, allCards, effectiveCardType, snapshotOf, toolUsage, buildToolSearchTool, toolSpecs, setCardType, assignChild } = T

  const targetOf = (id) => snapshotOf(getCard(id))
  const diskCard = (id) => JSON.parse(fs.readFileSync(boardPath(), 'utf8')).cards.find((c) => c.id === id)
  const readDisk = () => fs.readFileSync(boardPath(), 'utf8')
  const lineOf = (content, seq) => String(content).split('\n').find((l) => l.includes(`#${seq} `)) ?? ''

  /* ── S：工具可从 tool_search 看到并调用 ── */
  const uType = toolUsage('board_set_card_type')
  const uAssign = toolUsage('board_assign_child')
  check('S1', 'toolUsage(board_set_card_type) 返回完整用法并写清 cardType / 归类', typeof uType === 'string' && uType.includes('cardType') && uType.includes('归类'), uType)
  check('S2', 'toolUsage(board_assign_child) 返回完整用法并写清 parentId / 移出', typeof uAssign === 'string' && uAssign.includes('parentId') && uAssign.includes('移出'), uAssign)
  const specType = toolSpecs.find((t) => t.name === 'board_set_card_type')
  const specAssign = toolSpecs.find((t) => t.name === 'board_assign_child')
  check(
    'S3',
    '工具表里有两条新工具且**常驻**（#91：完整定义在工具表里，描述不再让先去 tool_search）',
    !!specType &&
      !!specAssign &&
      !specType.description.includes('tool_search') &&
      !specAssign.description.includes('tool_search') &&
      specType.description.length > 150,
    [specType && specType.description.slice(0, 80), specAssign && specAssign.description.slice(0, 80)]
  )
  const searchEnum = buildToolSearchTool().inputSchema.properties.names.items.enum
  check('S4', 'tool_search 的 names 枚举不含常驻的看板工具（#91）', !searchEnum.includes('board_set_card_type') && !searchEnum.includes('board_assign_child'), searchEnum)

  /* ── 旧模型样例数据（一张盘只读一次；全部用例共用）── */
  writeHome([
    legacyCard({ id: 'catA', seq: 1, title: '旧归类A', column: 'building' }),
    legacyCard({ id: 'kidA1', seq: 2, title: '旧工作项A1', parentId: 'catA' }), // 故意缺 column
    legacyCard({ id: 'kidA2', seq: 3, title: '旧工作项A2', parentId: 'catA', column: 'building', childOrder: 2, childState: 'doing', draft: true }),
    legacyCard({ id: 'catB', seq: 4, title: '旧归类B', column: 'clarified' }),
    legacyCard({ id: 'loose', seq: 5, title: '散卡', column: 'clarify' }),
    legacyCard({ id: 'kidB1', seq: 6, title: '旧工作项B1', parentId: 'catB', column: 'clarified', childOrder: 1, childState: 'pending' }),
    legacyCard({ id: 'flip', seq: 7, title: '可来回改的卡', column: 'planned', cardType: 'item' }),
    legacyCard({ id: 'staleCard', seq: 8, title: '快照卡', column: 'clarify', cardType: 'item' }),
    legacyCard({ id: 'draftCat', seq: 9, title: '草稿归类', column: 'clarify', draft: true, cardType: 'category' }),
    legacyCard({ id: 'plain', seq: 10, title: '普通工作项', column: 'clarify', cardType: 'item' }),
    legacyCard({ id: 'otherProj', seq: 11, title: '别的项目的卡', column: 'clarify', cardType: 'item', projectId: 'p2' }),
    legacyCard({ id: 'closedOld', seq: 12, title: '已结项旧卡', column: 'building', closedAt: Date.now() - 5 * DAY }),
    legacyCard({ id: 'trashOld', seq: 13, title: '回收站旧卡', column: 'clarify', discardedAt: Date.now() - 2 * DAY })
  ])

  /* ── L：旧数据载入后的读侧口径 ── */
  const catA0 = getCard('catA')
  const kidA1_0 = getCard('kidA1')
  const kidA2_0 = getCard('kidA2')
  const hasKidsA = allCards().some((c) => c.parentId === 'catA')
  check('L1', '旧归类没有 cardType、读侧按有工作项判为归类（不写盘回填）', catA0.cardType === undefined && effectiveCardType(catA0, hasKidsA) === 'category', [catA0.cardType, effectiveCardType(catA0, hasKidsA)])
  const getA0 = await executeTool('board_get', { cardId: 'catA' }, ctx)
  check('L2', 'board_get 旧归类显示「归类（旧数据推断：有工作项）」', getA0.content.includes('归类（旧数据推断：有工作项）'), getA0.content)
  check('L3', '旧工作项缺 column 归一成 clarify（不丢卡）且 board_get 显示待澄清', kidA1_0.column === 'clarify' && getCard('kidA1') !== undefined, kidA1_0.column)
  const getKidA1_0 = await executeTool('board_get', { cardId: 'kidA1' }, ctx)
  check('L4', 'board_get 旧工作项显示 板 / 列：需求 / 待澄清', getKidA1_0.content.includes('需求 / 待澄清'), getKidA1_0.content)
  check('L5', '载入期不再把「父正式 + 子草稿」的工作项自动转正（旧工作项 draft true 保持 true）', kidA2_0.draft === true, kidA2_0.draft)
  const list0 = await executeTool('board_list', { project: 'p1', includeDrafts: true }, ctx)
  check('L6', 'board_list 旧归类行显示「归类（旧数据推断）」', lineOf(list0.content, 1).includes('归类（旧数据推断）'), lineOf(list0.content, 1))

  /* ── M：旧看板整理链路 ── */
  const m1 = await executeTool('board_set_card_type', { cardId: 'catA', cardType: 'category', target: targetOf('catA') }, ctx)
  check(
    'M1',
    '旧归类 → category 成功，回执说明之前无字段 / 按归类推断',
    !m1.isError && m1.content.includes('显式写入 cardType: category') && m1.content.includes('之前没有 cardType 字段') && m1.content.includes('2 张工作项'),
    m1.content
  )
  const diskCatA1 = diskCard('catA')
  check('M2', '落盘 catA.cardType=category、修订号 +1、原 column 不动', diskCatA1.cardType === 'category' && diskCatA1.revision === 1 && diskCatA1.column === 'building', diskCatA1)
  const getA1 = await executeTool('board_get', { cardId: 'catA' }, ctx)
  check('M3', '读侧改显式归类：board_get 不再显示「旧数据推断」', getA1.content.includes('类型：归类（容器，装工作项）') && !getA1.content.includes('旧数据推断'), getA1.content)
  const list1 = await executeTool('board_list', { project: 'p1', includeDrafts: true }, ctx)
  check('M3b', 'board_list 旧归类行不再显示「旧数据推断」', lineOf(list1.content, 1).includes('归类') && !lineOf(list1.content, 1).includes('旧数据推断'), lineOf(list1.content, 1))
  check('M4', '改归类类型后旧工作项 parentId 原样保留', diskCard('kidA1').parentId === 'catA' && diskCard('kidA2').parentId === 'catA', [diskCard('kidA1').parentId, diskCard('kidA2').parentId])

  const m5 = await executeTool('board_assign_child', { cardId: 'loose', parentId: 'catA', target: targetOf('loose') }, ctx)
  check('M5', '散卡挂入归类成功，回执给出位次 / 状态 / draft', !m5.isError && m5.content.includes('挂到归类') && m5.content.includes('第 3 位') && m5.content.includes('未开始') && m5.content.includes('正式'), m5.content)
  const diskLoose = diskCard('loose')
  check('M6', '落盘 loose.parentId=catA / childOrder=3 / childState=pending / draft=false', diskLoose.parentId === 'catA' && diskLoose.childOrder === 3 && diskLoose.childState === 'pending' && diskLoose.draft === false, diskLoose)

  const m7 = await executeTool('board_set_card_type', { cardId: 'catB', cardType: 'category', target: targetOf('catB') }, ctx)
  check('M7', '第二张旧归类也改成 category', !m7.isError && diskCard('catB').cardType === 'category', m7.content)
  const m8 = await executeTool('board_assign_child', { cardId: 'kidA2', parentId: 'catB', target: targetOf('kidA2') }, ctx)
  check('M8', '换归类成功，回执写清原归类 / 新归类 / 状态保留', !m8.isError && m8.content.includes('换到') && m8.content.includes('状态 进行中 保留'), m8.content)
  const diskKidA2 = diskCard('kidA2')
  check('M9', '落盘 kidA2.parentId=catB / childOrder=2 / childState 仍为 doing', diskKidA2.parentId === 'catB' && diskKidA2.childOrder === 2 && diskKidA2.childState === 'doing', diskKidA2)

  const shelf = await executeTool('board_child_state', { cardId: 'kidB1', shelved: true, target: targetOf('kidB1') }, ctx)
  check('M10', '先把旧工作项 B1 搁置（用于验移出时一并清 shelvedAt）', !shelf.isError && typeof diskCard('kidB1').shelvedAt === 'number', shelf.content)
  const m11 = await executeTool('board_assign_child', { cardId: 'kidB1', parentId: null, target: targetOf('kidB1') }, ctx)
  check('M11', '从归类移出成功，回执写清清了哪些字段', !m11.isError && m11.content.includes('移出') && m11.content.includes('已清 parentId / childOrder / childState / shelvedAt') && m11.content.includes('原搁置标记一并清除'), m11.content)
  const diskKidB1 = diskCard('kidB1')
  check(
    'M12',
    '落盘 kidB1 已清 parentId/childOrder/childState/shelvedAt，卡保留、draft 与列不变',
    !('parentId' in diskKidB1) && !('childOrder' in diskKidB1) && !('childState' in diskKidB1) && !('shelvedAt' in diskKidB1) && diskKidB1.draft === false && diskKidB1.column === 'clarified',
    diskKidB1
  )
  const m13 = await executeTool('board_assign_child', { cardId: 'kidB1', parentId: 'catB', target: targetOf('kidB1') }, ctx)
  check('M13', '原旧工作项挂回 parentId（重挂成功，回执给出位次）', !m13.isError && m13.content.includes('挂到归类') && m13.content.includes('第 3 位'), m13.content)
  const diskKidB1b = diskCard('kidB1')
  check('M14', '落盘 kidB1.parentId=catB / childOrder=3 / childState=pending', diskKidB1b.parentId === 'catB' && diskKidB1b.childOrder === 3 && diskKidB1b.childState === 'pending', diskKidB1b)

  const mv = await executeTool('board_move', { cardId: 'kidA1', column: 'clarified', target: targetOf('kidA1') }, ctx)
  check('M15', '旧工作项（归一后在 clarify）移到目标列 clarified 成功', !mv.isError, mv.content)
  const diskKidA1 = diskCard('kidA1')
  const getKidA1 = await executeTool('board_get', { cardId: 'kidA1' }, ctx)
  check('M16', '落盘 kidA1.column=clarified、parentId 仍 catA、读侧显示澄清确认', diskKidA1.column === 'clarified' && diskKidA1.parentId === 'catA' && getKidA1.content.includes('需求 / 澄清确认'), [diskKidA1.column, diskKidA1.parentId])
  const getA2 = await executeTool('board_get', { cardId: 'catA' }, ctx)
  const getB2 = await executeTool('board_get', { cardId: 'catB' }, ctx)
  check('M17', '整理后两张归类的工作项数正确（catA 2 张、catB 2 张）', getA2.content.includes('工作项 2 张') && getB2.content.includes('工作项 2 张'), [getA2.content, getB2.content])
  const consistent = ['catA', 'catB'].every((id) => effectiveCardType(getCard(id), allCards().some((x) => x.parentId === id)) === 'category') &&
    ['kidA1', 'kidA2', 'kidB1', 'loose'].every((id) => effectiveCardType(getCard(id), false) === 'item')
  check('M18', '数据与读侧 effectiveCardType 一致（两个归类 + 四个工作项/散卡为工作项）', consistent, ['catA', 'catB', 'kidA1', 'kidA2', 'kidB1', 'loose'].map((id) => [id, getCard(id).cardType, effectiveCardType(getCard(id), allCards().some((x) => x.parentId === id))]))

  const bytes0 = readDisk()
  const revA = getCard('catA').revision
  const noopType = await executeTool('board_set_card_type', { cardId: 'catA', cardType: 'category', target: targetOf('catA') }, ctx)
  check('M19', '重复设同一类型：幂等未改动、不写盘（字节不变）', !noopType.isError && noopType.content.includes('未改动') && getCard('catA').revision === revA && readDisk() === bytes0, noopType.content)
  const revLoose = getCard('loose').revision
  const noopAssign = await executeTool('board_assign_child', { cardId: 'loose', parentId: 'catA', target: targetOf('loose') }, ctx)
  check('M20', '重复挂同一归类：幂等未改动、不重排、不写盘', !noopAssign.isError && noopAssign.content.includes('未改动') && getCard('loose').revision === revLoose && readDisk() === bytes0, noopAssign.content)

  /* ── P：正向（无工作项时工作项 ⇄ 归类）── */
  const p1 = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'category', target: targetOf('flip') }, ctx)
  check('P1', '工作项 → 归类（无工作项）成功，回执写之前值', !p1.isError && p1.content.includes('从工作项改为归类') && diskCard('flip').cardType === 'category', p1.content)
  const p2 = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'item', target: targetOf('flip') }, ctx)
  check('P2', '归类 → 工作项（无工作项）成功，回执写之前值', !p2.isError && p2.content.includes('从归类改为工作项') && diskCard('flip').cardType === 'item', p2.content)
  const flipRev = getCard('flip').revision
  const p3 = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'item', target: targetOf('flip') }, ctx)
  check('P3', '已是工作项再设 item：未改动、修订号不变', !p3.isError && p3.content.includes('未改动') && getCard('flip').revision === flipRev, p3.content)

  /* ── N：反向 ── */
  const n1 = await executeTool('board_set_card_type', { cardId: 'catA', cardType: 'item', target: targetOf('catA') }, ctx)
  check(
    'N1',
    '归类名下有工作项时降级为工作项被拒，错误信息可执行（点名工作项 + 移出 / 换归类）',
    n1.isError && n1.content.includes('名下还有') && n1.content.includes('2 张工作项') && n1.content.includes('board_assign_child') && n1.content.includes('parentId: null') && diskCard('catA').cardType === 'category',
    n1.content
  )
  const n2 = await executeTool('board_set_card_type', { cardId: 'kidA1', cardType: 'category', target: targetOf('kidA1') }, ctx)
  check(
    'N2',
    '工作项改成归类被拒，错误信息指向先移出归类',
    n2.isError && n2.content.includes('工作项只能是工作项') && n2.content.includes('board_assign_child') && n2.content.includes('parentId: null') && diskCard('kidA1').cardType === undefined,
    n2.content
  )
  const n3 = await executeTool('board_assign_child', { cardId: 'catB', parentId: 'catB', target: targetOf('catB') }, ctx)
  check('N3', '挂到自己被拒', n3.isError && n3.content.includes('不能把一张卡挂到它自己下面'), n3.content)
  const n4 = await executeTool('board_assign_child', { cardId: 'catA', parentId: 'kidA1', target: targetOf('catA') }, ctx)
  check('N4', '挂到自己的工作项（子孙）下面被拒', n4.isError && n4.content.includes('自己的工作项'), n4.content)
  const n5 = await executeTool('board_assign_child', { cardId: 'loose', parentId: 'flip', target: targetOf('loose') }, ctx)
  check('N5', '目标不是归类被拒', n5.isError && n5.content.includes('不是归类'), n5.content)
  const n6a = await executeTool('board_set_card_type', { cardId: 'closedOld', cardType: 'category', target: targetOf('closedOld') }, ctx)
  const n6b = await executeTool('board_assign_child', { cardId: 'closedOld', parentId: 'catA', target: targetOf('closedOld') }, ctx)
  const n6c = setCardType('closedOld', 'category')
  const n6d = assignChild('closedOld', 'catA')
  check(
    'N6',
    '已结项旧卡：两条工具与服务层都拒写',
    n6a.isError && n6a.content.includes('结项') && n6b.isError && n6b.content.includes('结项') && !n6c.ok && n6c.message.includes('结项') && !n6d.ok && n6d.message.includes('结项'),
    [n6a.content, n6b.content, n6c, n6d]
  )
  const n7a = await executeTool('board_set_card_type', { cardId: 'trashOld', cardType: 'category', target: targetOf('trashOld') }, ctx)
  const n7b = await executeTool('board_assign_child', { cardId: 'trashOld', parentId: 'catA', target: targetOf('trashOld') }, ctx)
  const n7c = setCardType('trashOld', 'category')
  const n7d = assignChild('trashOld', 'catA')
  check(
    'N7',
    '回收站旧卡：两条工具与服务层都拒写',
    n7a.isError && n7a.content.includes('回收站') && n7b.isError && n7b.content.includes('回收站') && !n7c.ok && n7c.message.includes('回收站') && !n7d.ok && n7d.message.includes('回收站'),
    [n7a.content, n7b.content, n7c, n7d]
  )

  const flipSnap = targetOf('flip')
  const n8a = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'category', target: { ...flipSnap, cardId: 'loose' } }, ctx)
  check('N8a', 'target.cardId 与 cardId 不一致被拒', n8a.isError && n8a.content.includes('不一致'), n8a.content)
  const n8b = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'category', target: { cardId: 'flip', projectId: 'p1' } }, ctx)
  check('N8b', 'target 快照不完整被拒', n8b.isError && n8b.content.includes('快照不完整'), n8b.content)
  const kidA2Snap = targetOf('kidA2')
  const n8c = await executeTool('board_assign_child', { cardId: 'kidA2', parentId: 'catB', target: { ...kidA2Snap, parentId: null } }, ctx)
  check('N8c', 'target.parentId 与实际不符被拒（归类不符）', n8c.isError && n8c.content.includes('归类不符'), n8c.content)
  const catASnap = targetOf('catA')
  const n8d = await executeTool('board_set_card_type', { cardId: 'catA', cardType: 'category', target: { ...catASnap, cardType: 'item' } }, ctx)
  check('N8d', 'target.cardType 与实际不符被拒（卡类型不符）', n8d.isError && n8d.content.includes('卡类型不符'), n8d.content)
  const staleSnap = targetOf('staleCard')
  const bump = await executeTool('board_update', { cardId: 'staleCard', title: '快照卡（改过）', target: staleSnap }, ctx)
  const n8e = await executeTool('board_set_card_type', { cardId: 'staleCard', cardType: 'category', target: staleSnap }, ctx)
  check('N8e', '旧 revision 快照被拒（stale，要求重新 board_get）', !bump.isError && n8e.isError && n8e.content.includes('已被改动') && n8e.content.includes('重新 board_get'), n8e.content)
  const n8f = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'category' }, ctx)
  check('N8f', '缺 target 目标卡快照被拒', n8f.isError && n8f.content.includes('目标卡快照'), n8f.content)

  const n9 = await executeTool('board_assign_child', { cardId: 'plain', parentId: 'draftCat', target: targetOf('plain') }, ctx)
  check('N9', '目标归类还是草稿被拒（forbidden，先确认归类）', n9.isError && n9.content.includes('forbidden') && n9.content.includes('还是草稿'), n9.content)
  const n10 = await executeTool('board_assign_child', { cardId: 'otherProj', parentId: 'catA', target: targetOf('otherProj') }, ctx)
  check('N10', '跨项目挂归类被拒', n10.isError && n10.content.includes('不能跨项目'), n10.content)
  const n11a = await executeTool('board_assign_child', { cardId: 'flip', target: targetOf('flip') }, ctx)
  check('N11a', 'parentId 缺省被拒（不猜是移出还是漏填）', n11a.isError && n11a.content.includes('parentId 必传'), n11a.content)
  const n11b = await executeTool('board_assign_child', { cardId: 'flip', parentId: '   ', target: targetOf('flip') }, ctx)
  check('N11b', 'parentId 空串被拒（移出请传 null）', n11b.isError && n11b.content.includes('不能是空串'), n11b.content)
  const n11c = await executeTool('board_set_card_type', { cardId: 'flip', cardType: 'container', target: targetOf('flip') }, ctx)
  check('N11c', 'cardType 非法值被拒', n11c.isError && n11c.content.includes('只能是 category'), n11c.content)

  /* ── V：服务层直调守卫（不经工具层）── */
  const v1 = setCardType('catA', 'item')
  check('V1', '服务层 setCardType 拦有工作项降级', !v1.ok && v1.reason === 'invalid' && v1.message.includes('工作项'), v1)
  const v2 = assignChild('catA', 'kidA1')
  check('V2', '服务层 assignChild 拦挂到自己的工作项', !v2.ok && v2.reason === 'invalid' && v2.message.includes('自己的工作项'), v2)
  const v3 = assignChild('plain', 'flip')
  check('V3', '服务层 assignChild 拦目标不是归类', !v3.ok && v3.reason === 'invalid' && v3.message.includes('不是归类'), v3)

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) {
    process.exit(fail > 0 ? 1 : 0)
  }
  const want = BREAKS[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAKS).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})
