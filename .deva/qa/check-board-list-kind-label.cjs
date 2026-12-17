#!/usr/bin/env node
/**
 * #87 判据：`board_list` / `board_search` 的每一行标出板属（需求 / Bug），与 `board_get` 的「板 / 列」同口径。
 *
 * 缺陷（实发）：`cardLine` 的 `bits` 里没有 `c.kind`，省略 `kind` 混列时模型分不清哪行是需求板、
 * 哪行是 Bug 板——AI 曾把 #32、#47 两张 Bug 当需求看，全程没意识到 bug 板没查。
 * `board_get` 本来就标「板 / 列：需求 / Bug」，同一张卡两种视图信息不一致。
 *
 * 本判据锁五件事：
 *   1. 省略 `kind` 混列：每一行（顶层卡与工作项行）都带板属，且**紧跟标题、排在列之前**（先板后列，
 *      与 `board_get` 同序），每行只出现一个板属段（标题里写「需求」不算数——按 ` · ` 分段判）；
 *   2. 省略 `kind` 时**头部带两板计数**「共 N 张卡（需求 X / Bug Y）」，两数之和等于总数（列 / 草稿
 *      筛选后也按筛后集合算）；不读行也要在头部看见混着 Bug（用户口径：查询就该都查到，不等提醒）；
 *   3. 传 `kind` 筛选：头部保持原写法「（需求）/（Bug）」、不带两板计数，行里仍带板属（不靠读者去猜头部管的是哪张板）；
 *   4. `board_search` 命中行同样带板属（与 `board_list` 共用 `cardLine`，传 kind 时也一样），且省略
 *      kind 时头部带两板**命中**计数（按实际命中集算，两数之和等于命中数），传 kind 时头部不带计数；
 *   5. `board_get` 的「板 / 列」文案与列表行同口径（两处不打架）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 tools.ts 源码）：
 *   - `no-kind-label`：删掉 `cardLine` 里的 `kindLabel(c.kind)` → L/K/S 系列红，`board_get` 那条仍绿
 *     （证明判据咬的是列表行，且 board_get 没被连带改坏）；
 *   - `bug-as-req`：`kindLabel` 恒返回「需求」→ Bug 卡的行与 board_get 都红；
 *   - `no-kind-counts`：`board_list` 头部省略 kind 时不写两板计数 → H 系列红；
 *   - `no-search-kind-counts`：`board_search` 头部省略 kind 时不写两板命中计数 → SH 系列红。
 *
 * 用法：`node .deva/qa/check-board-list-kind-label.cjs`（退出码 0 = 全过）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'board-list-kind')
const BUNDLE = path.join(BUNDLE_DIR, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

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
const eq = (l, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`)
}

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')
const mkCard = (o) => ({
  id: o.id,
  seq: o.seq ?? 1,
  title: o.title ?? 'QA 卡',
  kind: o.kind ?? 'req',
  column: o.column ?? 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  enteredColumnAt: 1700000000000,
  comments: [],
  decisions: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...(o.cardType ? { cardType: o.cardType } : {}),
  ...(o.parentId ? { parentId: o.parentId } : {})
})

function writeHome(cards) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    boardPath(),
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

const ctx = { sessionId: 'sess-QA', personaId: 'qa', signal: undefined }

/** 一张卡的行 → 按 ` · ` 切出的段（去掉前缀 `- ` 与末尾 `` `id` ``）。 */
function segsOf(line, id) {
  const body = line.replace(/^- /, '').replace(/\s+`[^`]+`$/, '')
  return { segs: body.split(' · '), id }
}

/** 在一份列表 / 搜索输出里按卡 id 找行并切段；找不到返回 null。 */
function rowOf(content, id) {
  const line = content.split('\n').find((l) => l.startsWith('- ') && l.endsWith('`' + id + '`'))
  return line ? segsOf(line, id) : null
}

const kindSeg = (segs) => segs.filter((x) => x === '需求' || x === 'Bug')

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n`)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]services[\\/]tools\.ts$/ }, (a) => {
          /* tools.ts 是 CRLF：先归一成 LF 再按锚点替换，否则 `\n` 锚点永远对不上。 */
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-kind-label') {
            must(
              '    /* #87：每行标板属（与 `board_get` 的「板 / 列」同口径，排在列前 = 先板后列）。 */\n    kindLabel(c.kind),\n',
              ''
            )
          } else if (BREAK === 'bug-as-req') {
            must("  return kind === 'req' ? '需求' : 'Bug'", "  return '需求'")
          } else if (BREAK === 'no-kind-counts') {
            must(
              "    : `（需求 ${cards.filter((c) => c.kind === 'req').length} / Bug ${cards.filter((c) => c.kind === 'bug').length}）`",
              "    : ''"
            )
          } else if (BREAK === 'no-search-kind-counts') {
            must("  const kindBreakdown = kind ? '' : `（需求 ${hitReq} / Bug ${hitBug}）`", "  const kindBreakdown = ''")
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'silent'
  }).then((r) => fs.writeFileSync(BUNDLE, r.outputFiles[0].text))
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return BUNDLE
}

async function runScenario() {
  const T = require(BUNDLE)
  const executeTool = T.executeTool

  writeHome([
    mkCard({ id: 'a', seq: 1, kind: 'req', title: '需求卡甲', column: 'clarify' }),
    mkCard({ id: 'b', seq: 2, kind: 'bug', title: '缺陷卡乙', column: 'building' }),
    mkCard({ id: 'c', seq: 3, kind: 'req', title: '工作项丙', parentId: 'a', cardType: 'item', column: 'clarify' }),
    mkCard({ id: 'd', seq: 4, kind: 'bug', title: '搜索命中缺陷', column: 'clarify' }),
    mkCard({ id: 'e', seq: 5, kind: 'req', title: '搜索命中需求', column: 'clarify' })
  ])

  /* ── 1. 省略 kind 混列：头部带两板计数，每行都标板属，紧跟标题、排在列前 ── */
  const all = await executeTool('board_list', {}, ctx)
  const allHead = all.content.split('\n')[0]
  eq('L0 混列头部不写单一板名（省略 kind）', /（需求）|（Bug）|只看/.test(allHead), false)
  const bd = allHead.match(/共 (\d+) 张卡（需求 (\d+) \/ Bug (\d+)）/)
  eq('H1 混列头部带两板计数（需求 3 / Bug 2）', bd ? [bd[2], bd[3]] : null, ['3', '2'])
  eq('H2 两板计数之和等于总数（3 + 2 = 5）', bd ? Number(bd[2]) + Number(bd[3]) === Number(bd[1]) && Number(bd[1]) === 5 : false, true)
  const clarOnly = await executeTool('board_list', { column: 'clarify' }, ctx)
  const bd2 = clarOnly.content.split('\n')[0].match(/共 (\d+) 张卡（需求 (\d+) \/ Bug (\d+)）/)
  eq(
    'H3 列筛选后计数按筛后集合算（clarify：需求 3 / Bug 1，和 = 4）',
    bd2 ? [bd2[2], bd2[3], Number(bd2[2]) + Number(bd2[3]) === Number(bd2[1]) && Number(bd2[1]) === 4] : null,
    ['3', '1', true]
  )
  const expect = { a: '需求', b: 'Bug', c: '需求', d: 'Bug', e: '需求' }
  for (const [id, want] of Object.entries(expect)) {
    const row = rowOf(all.content, id)
    if (!row) {
      bad(`L1 混列里找得到 #${id} 的行`, false)
      continue
    }
    const ks = kindSeg(row.segs)
    eq(`L1 #${id} 行带板属 ${want}（且只带一个）`, ks, [want])
    const titleIdx = row.segs.findIndex((x) => x === (id === 'a' ? '需求卡甲' : id === 'b' ? '缺陷卡乙' : id === 'c' ? '工作项丙' : id === 'd' ? '搜索命中缺陷' : '搜索命中需求'))
    eq(`L2 #${id} 的板属紧跟标题`, row.segs[titleIdx + 1], want)
    /* 顶层卡：板属下一段是 `[列]`（先板后列，与 board_get「板 / 列」同序）；工作项行是 ↳ 段。 */
    if (id !== 'c') eq(`L3 #${id} 的板属排在列之前`, row.segs[titleIdx + 2].startsWith('['), true)
    else eq('L3 工作项行也标板属且后接 ↳ 工作项', row.segs[titleIdx + 2].startsWith('↳ 工作项'), true)
  }

  /* ── 2. 传 kind 筛选：头部说清哪张板，行里仍带板属 ── */
  const reqOnly = await executeTool('board_list', { kind: 'req' }, ctx)
  eq('K0 kind=req 头部不带两板计数', /（需求 \d+ \/ Bug \d+）/.test(reqOnly.content.split('\n')[0]), false)
  eq('K1 kind=req 头部保持原写法「（需求）」', reqOnly.content.split('\n')[0].includes('共 3 张卡（需求）'), true)
  eq('K2 kind=req 只列需求板的卡', ['a', 'c', 'e'].every((id) => rowOf(reqOnly.content, id)) && !rowOf(reqOnly.content, 'b'), true)
  eq(
    'K3 kind=req 每行仍带板属「需求」',
    ['a', 'c', 'e'].every((id) => JSON.stringify(kindSeg(rowOf(reqOnly.content, id).segs)) === JSON.stringify(['需求'])),
    true
  )
  const bugOnly = await executeTool('board_list', { kind: 'bug' }, ctx)
  eq('K4 kind=bug 头部保持原写法「（Bug）」', bugOnly.content.split('\n')[0].includes('共 2 张卡（Bug）'), true)
  eq(
    'K5 kind=bug 每行仍带板属「Bug」',
    ['b', 'd'].every((id) => JSON.stringify(kindSeg(rowOf(bugOnly.content, id).segs)) === JSON.stringify(['Bug'])),
    true
  )
  const bugClarify = await executeTool('board_list', { kind: 'bug', column: 'clarify' }, ctx)
  eq('K6 kind+column 筛选：只剩 d 且带 Bug', JSON.stringify(kindSeg(rowOf(bugClarify.content, 'd').segs)), JSON.stringify(['Bug']))

  /* ── 3. board_search 命中行同样带板属 ── */
  const search = await executeTool('board_search', { query: '搜索命中' }, ctx)
  eq('S1 搜索命中 2 张卡（d/e）', ['d', 'e'].every((id) => rowOf(search.content, id)) && !rowOf(search.content, 'a'), true)
  eq('S2 搜索命中行：d 标 Bug', JSON.stringify(kindSeg(rowOf(search.content, 'd').segs)), JSON.stringify(['Bug']))
  eq('S3 搜索命中行：e 标 需求', JSON.stringify(kindSeg(rowOf(search.content, 'e').segs)), JSON.stringify(['需求']))
  const searchBug = await executeTool('board_search', { query: '搜索命中', kind: 'bug' }, ctx)
  eq('S4 搜索带 kind=bug：只命中 d 且标 Bug', JSON.stringify(kindSeg(rowOf(searchBug.content, 'd').segs)), JSON.stringify(['Bug']))
  eq('S5 搜索带 kind=bug：需求卡 e 不在结果里', rowOf(searchBug.content, 'e'), null)
  /* 头部两板命中计数（#87，与 board_list 同口径；按实际命中集算，不是候选集） */
  const sHead = search.content.split('\n')[0]
  const sbd = sHead.match(/^命中 (\d+) 张卡（需求 (\d+) \/ Bug (\d+)）（跨全部项目/)
  eq('SH1 搜索省略 kind：头部带两板命中计数（需求 1 / Bug 1）', sbd ? [sbd[2], sbd[3]] : null, ['1', '1'])
  eq('SH2 搜索头部两数之和等于命中数（1 + 1 = 2）', sbd ? Number(sbd[2]) + Number(sbd[3]) === Number(sbd[1]) && Number(sbd[1]) === 2 : false, true)
  const searchOne = await executeTool('board_search', { query: '需求卡甲' }, ctx)
  const sbd2 = searchOne.content.split('\n')[0].match(/^命中 (\d+) 张卡（需求 (\d+) \/ Bug (\d+)）/)
  eq(
    'SH3 只命中需求板时按命中集计（需求 1 / Bug 0，和 = 1）',
    sbd2 ? [sbd2[2], sbd2[3], Number(sbd2[2]) + Number(sbd2[3]) === Number(sbd2[1]) && Number(sbd2[1]) === 1] : null,
    ['1', '0', true]
  )
  const sHeadBug = searchBug.content.split('\n')[0]
  eq('SH4 搜索带 kind=bug：头部不带两板计数', /（需求 \d+ \/ Bug \d+）/.test(sHeadBug), false)
  eq('SH5 搜索带 kind=bug：头部保持原写法（命中 1 张卡（跨全部项目…）', sHeadBug.startsWith('命中 1 张卡（跨全部项目'), true)

  /* ── 4. board_get 的「板 / 列」同口径，不受列表改动影响 ── */
  const ga = await executeTool('board_get', { cardId: 'a' }, ctx)
  const gb = await executeTool('board_get', { cardId: 'b' }, ctx)
  eq('G1 board_get 需求卡：板 / 列 = 需求 / 待澄清', ga.content.includes('- 板 / 列：需求 / 待澄清'), true)
  eq('G2 board_get Bug 卡：板 / 列 = Bug / 实现中', gb.content.includes('- 板 / 列：Bug / 实现中'), true)
  const listKindA = kindSeg(rowOf(all.content, 'a').segs)[0]
  const getKindA = (ga.content.match(/- 板 \/ 列：([^ /]+) \//) || [])[1]
  const listKindB = kindSeg(rowOf(all.content, 'b').segs)[0]
  const getKindB = (gb.content.match(/- 板 \/ 列：([^ /]+) \//) || [])[1]
  eq('G3 同一张需求卡：列表行与 board_get 板属一致', [listKindA, getKindA], ['需求', '需求'])
  eq('G4 同一张 Bug 卡：列表行与 board_get 板属一致', [listKindB, getKindB], ['Bug', 'Bug'])
}

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario()
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const root = path.join(os.tmpdir(), `deva-blk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  const home = path.join(root, 'devahome')
  fs.mkdirSync(home, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    USERPROFILE: path.join(root, 'up'),
    HOME: path.join(root, 'up'),
    APPDATA: path.join(root, 'app'),
    QA_BUNDLE: BUNDLE,
    ...(BREAK ? { QA_BREAK: BREAK } : {})
  }
  for (const k of ['USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
  const child = spawnSync(process.execPath, [__filename, '--scenario=main'], { env, encoding: 'utf8' })
  const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
  console.log(out.trimEnd() || '(无输出)')
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
  const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
  console.log(`\n  共 ${passes + fails} 条断言（${passes} PASS / ${fails} FAIL）${BREAK ? `，QA_BREAK=${BREAK}` : ''}`)
  process.exit(child.status !== 0 || fails > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
