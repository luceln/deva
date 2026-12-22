#!/usr/bin/env node
/**
 * 判据：#106 上下文简报生成器（`main/services/research-brief.ts` 的 `buildBrief` / `runNetworkResearch` / `saveBrief`）。
 *
 * 锁这些事：
 *   1. 档 1：本地命中 → `reuse` 带 `path:line` 引用、`researchSeed` 为 null、`gaps` 列出待模型回填的三项；
 *   2. 档 2 未获联网同意：**不触网**，返回 `researchSeed`（query / found / gaps / queries / maxRounds=2），
 *      `gaps` 写「待用户同意联网」；`networkDeclined` 时写「用户未同意」；
 *   3. 档 2 已获同意但没连 anysearch MCP：`runNetworkResearch` 回「未连接 anysearch MCP」并记 `gaps`、
 *      引用为空、轮次 0、不抛错；
 *   4. 未挂载工作区：两路本地检索都在 `gaps` 写明、`reuse` 为空、仍落档 2；
 *   5. `items.json` 命中的条目进 `reuse`（ref 用来源指针或 `knowledge:<id>`）且 `hitIds` 返回；
 *      `buildBrief` 自身不写 `usage.hits`（调用方结束后合并写一次）；
 *   6. `saveBrief` 按会话落盘、会话 id 做文件名安全化（`../` 不越出目录）；空会话 id 返回 null。
 *   7. **#131 分级回填**：`briefIntensityOf` 分档→强度映射（改界面→恒 full（档 0 撞界面路径也升）、档 2→full、
 *      档 0→none、其余→light）；`validateBrief` 按强度分级校验（none 只校验 query、light 只要求
 *      rejected+acceptance、full 全套；`uiTask` 为真时不管传什么都升 full）；强度缺失回落 full；
 *      `trivial:true` 的空壳简报走 none 能过门（修掉「空壳 reuse 为空反而过不了」的死路）；
 *      `selfBuild` 非空 / `terms` 含 `coined:true` 的 `ask_user` 前置与强度无关，始终检查。
 *   8. **#131 生产形状**（`production-wiring` 场景，走 `executeTool('knowledge_brief')` + `checkWriteGate`）：
 *      - 缺陷 A：trivial 首次返回档 0 简报并提示「带同 query 再调一次」；第二次同 query 走 none 校验通过；
 *        通过后写非界面路径放行；写 renderer 路径 → 出「缺基线对照」确认卡（改界面路径即升 full 要 compare）；
 *      - 缺陷 B：会话认领了看板卡（`claimedCardIdForSession` = cardA）时 `knowledge_brief` 通过 → 写门直接放行
 *        （`noteBriefValidated` / `wasAsked` 与写门落同一个 `taskId` 桶，不再「简报刚通过写门又拦」）；
 *        light 简报写 renderer 路径 → 升 full 要 compare；写非界面路径 → 按 light 免 compare 放行。
 *
 * 反向注入（`--break=`，esbuild onLoad 改 research-brief.ts / brief-validate.ts）：
 *   - `no-network-gate`：档 2 不看 `networkApproved` 直接跑网络 → `tier2-seed` 场景红（没有确认种子）；
 *   - `no-declined-text`：取消过联网也写「待用户同意联网」→ `tier2-declined` 场景红；
 *   - `force-full`：`briefIntensityOf` 恒返回 full（等于不分级）→ `intensity-tiers` 场景红（trivial 又过不了门）；
 *   - `none-skips-query`：none 档连 query 都不校验 → `intensity-tiers` 场景红（空 query 的 trivial 也放行）；
 *   - `ui-not-full`：`validateBrief` 里 `uiTask` 不再升 full → `intensity-tiers` 的 T13/T13b 红；
 *   - `no-taskid-resolver`：`quality-guard` 的 `resolveTaskId` 不认注入的解析器（只认显式 taskId / 回落 sess:）
 *     → `production-wiring` 的 P7/P8 红（有认领卡时简报记在 sess 桶、写门查 cardA 桶又拦）。
 *
 * 用法：`node .deva/qa/check-knowledge-brief.cjs [--break=<name>]`（退出码 0 = 全过）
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
const BREAK =
  (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'knowledge-brief')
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
const yes = (l, cond, detail) => (cond ? ok(l, detail) : bad(l, detail))

const itemsFile = () => path.join(process.env.DEVA_HOME, 'knowledge', 'items.json')
const ws = () => path.join(process.env.DEVA_HOME, 'ws')

function plantWorkspace() {
  const root = ws()
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'widget.ts'), 'export const widget = "缓存逻辑"\n')
  return root
}

/** 写一份只有一张卡（cardA）的 board.json，供「有认领卡」的生产形状用。 */
function plantBoard() {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: 1,
        projects: [{ id: 'p1', name: 'QA 项目', root: ws(), createdAt: 1, updatedAt: 1 }],
        cards: [
          {
            id: 'cardA',
            seq: 1,
            title: '卡 A',
            kind: 'req',
            column: 'clarify',
            draft: false,
            projectId: 'p1',
            createdAt: 1,
            updatedAt: 1,
            creator: { id: 'user', name: '用户' },
            claims: []
          }
        ]
      },
      null,
      2
    )
  )
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  const J = (p) => JSON.stringify(path.join(SRC_MAIN, p))
  fs.writeFileSync(
    entry,
    `export * from ${J('research-brief')}\n` +
      `export * from ${J('knowledge')}\n` +
      `export * from ${J('brief-validate')}\n` +
      /* #131 生产形状（缺陷 A/B）：工具层 + 写门 + 板库的认领查询（`tools.ts` 加载时就注入了 taskId 解析器）。 */
      `export { executeTool } from ${J('tools')}\n` +
      `export { checkWriteGate, clearGuard, getValidatedBrief } from ${J('quality-guard')}\n` +
      `export { claimedCardIdForSession, touchClaim, getCard } from ${J('board-store')}\n` +
      `export { reloadConfigFromDisk } from ${J('config')}\n`
  )
  const plugins = []
  if (BREAK) {
    const mustReplace = (src, from, to) => {
      if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
      return src.replace(from, to)
    }
    plugins.push({
      name: 'break',
      setup(b) {
        /* 只认 main/services 下的生成器：`shared/research-brief.ts` 同名前缀，宽 filter 会误改它并报锚点缺失。 */
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]research-brief\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'no-network-gate') {
            src = mustReplace(src, '    if (input.networkApproved) {', '    if (true) {')
          } else if (BREAK === 'no-declined-text') {
            src = mustReplace(
              src,
              "        input.networkDeclined ? '未做网络调研（用户未同意）' : '未做网络调研（待用户同意联网）'",
              "        '未做网络调研（待用户同意联网）'"
            )
          }
          /* 其余 break 改的是 brief-validate.ts / quality-guard.ts，这里原样放行。 */
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]brief-validate\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'none-skips-query') {
            src = mustReplace(src, "add('query', '字段 query 缺失或为空')", 'void 0')
          } else if (BREAK === 'force-full') {
            src = mustReplace(
              src,
              "  if (uiTask || tier === 2) return 'full'\n  if (tier === 0) return 'none'\n  return 'light'\n",
              "  return 'full'\n"
            )
          } else if (BREAK === 'ui-not-full') {
            src = mustReplace(src, "  const intensity: BriefIntensity = opts.uiTask ? 'full' : requested", '  const intensity: BriefIntensity = requested')
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
        b.onLoad({ filter: /[\\/]main[\\/]services[\\/]quality-guard\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (BREAK === 'no-taskid-resolver') {
            src = mustReplace(src, '  const injected = taskIdResolver ? taskIdResolver(sessionId) : undefined', '  const injected = undefined')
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

async function runScenario(scen) {
  const B = require(BUNDLE)
  const K = B

  if (scen === 'local-tier1') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root })
    eq('L1 本地有命中、不动核心 → 档 1', r.tier, 1)
    yes('L2 reuse 非空', r.brief.reuse.length >= 1, String(r.brief.reuse.length))
    const ref = r.brief.reuse[0].ref
    yes('L3 reuse 带 path:line 引用', typeof ref === 'string' && /^src\/widget\.ts:\d+$/.test(ref), ref)
    eq('L4 档 1 不出联网确认种子', r.researchSeed, null)
    eq('L5 档 1 不触网（无引用）', r.brief.citations, [])
    yes('L6 gaps 列出待模型回填的三项', ['rejected 为空', 'outOfScope 为空', 'terms 为空'].every((t) => r.brief.gaps.some((g) => g.includes(t))), JSON.stringify(r.brief.gaps))
    eq('L7 简报字段齐全', typeof r.brief.generatedAt === 'number' && Array.isArray(r.brief.acceptance) && typeof r.brief.selfBuild === 'string', true)
    eq('L8 没动 items.json（absent 时不建文件）', fs.existsSync(itemsFile()), false)
    return
  }

  if (scen === 'tier2-seed') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true } })
    eq('S1 新依赖 / 新算法 → 档 2', r.tier, 2)
    yes('S2 未获同意 → 出联网确认种子', !!r.researchSeed, JSON.stringify(r.researchSeed))
    if (r.researchSeed) {
      const s = r.researchSeed
      eq('S3 种子 query 回带', s.query, 'widget')
      yes('S4 种子 found 一句话说清本地查到了什么', typeof s.found === 'string' && s.found.includes('本地查到'), s.found)
      yes('S5 种子 gaps 非空', Array.isArray(s.gaps) && s.gaps.length > 0, JSON.stringify(s.gaps))
      eq('S6 种子 queries 带查询词', s.queries, ['widget'])
      eq('S7 种子 maxRounds 默认 2', s.maxRounds, 2)
    }
    yes('S8 gaps 写「待用户同意联网」', r.brief.gaps.some((g) => g === '未做网络调研（待用户同意联网）'), JSON.stringify(r.brief.gaps))
    eq('S9 未同意时不触网（引用为空）', r.brief.citations, [])
    return
  }

  if (scen === 'tier2-declined') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true }, networkDeclined: true })
    eq('D1 仍是档 2', r.tier, 2)
    yes('D2 取消过联网：gaps 写「用户未同意」', r.brief.gaps.some((g) => g === '未做网络调研（用户未同意）'), JSON.stringify(r.brief.gaps))
    eq('D3 不写「待用户同意联网」', r.brief.gaps.some((g) => g === '未做网络调研（待用户同意联网）'), false)
    return
  }

  if (scen === 'tier2-approved-nomcp') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root, flags: { newDepOrAlgo: true }, networkApproved: true })
    eq('A1 档 2', r.tier, 2)
    eq('A2 已获同意 → 不再出确认种子', r.researchSeed, null)
    yes('A3 没连 anysearch → gaps 写明', r.brief.gaps.some((g) => g.includes('未连接 anysearch MCP')), JSON.stringify(r.brief.gaps))
    eq('A4 引用为空（没有 extract 过的页面）', r.brief.citations, [])
    const net = await B.runNetworkResearch({ query: 'widget', queries: ['widget'], maxRounds: 2 })
    eq('A5 网络循环：轮次 0、引用空、无白名单', [net.rounds, net.citations.length, net.searchedUrls.length, net.extractedUrls.length], [0, 0, 0, 0])
    yes('A6 网络循环 gaps 首条点名 anysearch MCP', net.gaps[0].includes('未连接 anysearch MCP'), net.gaps[0])
    return
  }

  if (scen === 'no-root') {
    const r = await B.buildBrief({ query: '任何东西', root: null })
    eq('R1 未挂载工作区：无命中 → 档 2', r.tier, 2)
    yes('R2 两路本地检索都写「未挂载工作区」', r.brief.gaps.filter((g) => g.includes('未挂载工作区')).length >= 1, JSON.stringify(r.brief.gaps))
    eq('R3 reuse 为空', r.brief.reuse, [])
    yes('R4 仍出联网确认种子', !!r.researchSeed, JSON.stringify(r.researchSeed))
    return
  }

  if (scen === 'items-merged') {
    const root = plantWorkspace()
    const add = K.addKnowledge({ title: 'widget 知识', body: 'widget 的既有结论', tags: ['widget'], source: { kind: 'manual' } })
    yes('I1 先种一条 items.json', add.ok === true, JSON.stringify(add))
    const old = K.addKnowledge(
      { title: 'widget 老知识', body: 'widget 过期的既有结论', tags: ['widget'], source: { kind: 'manual' } },
      Date.now() - 40 * 86400000
    )
    yes('I1b 再种一条已过复审日的', old.ok === true && old.item.reviewAt < Date.now(), JSON.stringify(old.item && old.item.reviewAt))
    const r = await B.buildBrief({ query: 'widget', root })
    const itemRef = r.brief.reuse.find((x) => x.ref === `knowledge:${add.item.id}`)
    yes('I2 items.json 命中的条目进 reuse（ref=knowledge:<id>）', !!itemRef, JSON.stringify(r.brief.reuse.map((x) => x.ref)))
    eq('I3 hitIds 返回命中条目 id', r.hitIds.includes(add.item.id), true)
    yes('I3b 过复审日的条目在简报里标 pendingReview', r.brief.pendingReview.includes('widget 老知识'), JSON.stringify(r.brief.pendingReview))
    eq('I3c 未过复审日的不标', r.brief.pendingReview.includes('widget 知识'), false)
    eq('I4 buildBrief 自身不写 usage.hits', JSON.parse(fs.readFileSync(itemsFile(), 'utf8')).items.find((i) => i.id === add.item.id).usage.hits, 0)
    K.recordKnowledgeHits(r.hitIds)
    eq('I5 调用方合并写一次 usage.hits → 1', JSON.parse(fs.readFileSync(itemsFile(), 'utf8')).items.find((i) => i.id === add.item.id).usage.hits, 1)
    return
  }

  if (scen === 'save-brief') {
    const root = plantWorkspace()
    const r = await B.buildBrief({ query: 'widget', root })
    const file = B.saveBrief('sess/../evil', r.brief)
    yes('F1 落盘成功', typeof file === 'string' && fs.existsSync(file), String(file))
    const briefsRoot = path.join(process.env.DEVA_HOME, 'data', 'knowledge', 'briefs')
    const rel = path.relative(briefsRoot, file)
    yes('F2 会话 id 已安全化：不越出 briefs 目录', !rel.startsWith('..') && !rel.includes(path.sep + '..'), rel)
    const back = JSON.parse(fs.readFileSync(file, 'utf8'))
    eq('F3 落盘内容与简报一致', [back.tier, back.query, back.generatedAt], [r.brief.tier, r.brief.query, r.brief.generatedAt])
    eq('F4 空会话 id 返回 null', B.saveBrief('', r.brief), null)
    return
  }

  if (scen === 'intensity-tiers') {
    const root = plantWorkspace()

    /* ① 分档 → 强度映射（§4.6） */
    eq('T1 档 0（trivial）→ none', B.briefIntensityOf(0, false), 'none')
    eq('T1b 档 0 但改界面路径 → 升 full（改界面路径即升 full）', B.briefIntensityOf(0, true), 'full')
    eq('T2 档 1 非界面 → light', B.briefIntensityOf(1, false), 'light')
    eq('T3 档 1 但改界面 → full', B.briefIntensityOf(1, true), 'full')
    eq('T4 档 2 → full', B.briefIntensityOf(2, false), 'full')

    /* ② trivial 空壳：走 none 只校验 query → 过门（修掉「空壳 reuse 为空反而过不了」的死路） */
    const triv = await B.buildBrief({ query: 'widget', root, trivial: true })
    eq('T5 trivial 空壳：tier 0 且 reuse 为空', [triv.brief.tier, triv.brief.reuse.length], [0, 0])
    const rNone = B.validateBrief(triv.brief, [], {
      uiTask: false,
      askedThisTurn: false,
      root,
      intensity: B.briefIntensityOf(triv.brief.tier, false)
    })
    yes('T6 trivial 走 none 能过门', rNone.ok === true, JSON.stringify(rNone.issues))

    /* ③ 强度缺失 / 非法 → 回落 full：同一份空壳仍被拦 */
    const rMissing = B.validateBrief(triv.brief, [], { uiTask: false, askedThisTurn: false, root })
    yes('T7 强度缺失回落 full：空壳仍被拦', rMissing.ok === false && rMissing.issues.some((i) => i.field === 'reuse'), JSON.stringify(rMissing.issues.map((i) => i.field)))
    const rBogus = B.validateBrief(triv.brief, [], { uiTask: false, askedThisTurn: false, root, intensity: 'half' })
    yes('T7b 强度非法也回落 full', rBogus.ok === false && rBogus.issues.some((i) => i.field === 'reuse'), JSON.stringify(rBogus.issues.map((i) => i.field)))

    /* ④ none 仍校验 query */
    const rEmptyQuery = B.validateBrief({ ...triv.brief, query: '   ' }, [], { uiTask: false, askedThisTurn: false, root, intensity: 'none' })
    yes('T8 none 仍校验 query（空 query 不过）', rEmptyQuery.ok === false && rEmptyQuery.issues.some((i) => i.field === 'query'), JSON.stringify(rEmptyQuery.issues))

    /* ⑤ light：只要求 rejected ≥1 + acceptance ≥1 */
    const light = {
      tier: 1,
      query: 'widget',
      generatedAt: 1700000000000,
      reuse: [],
      rejected: ['不复用现成库：它是同步 API，这里要异步'],
      selfBuild: '',
      outOfScope: [],
      acceptance: ['正常：空输入不崩'],
      gaps: [],
      terms: [],
      citations: [],
      pendingReview: []
    }
    const rLight = B.validateBrief(light, [], { uiTask: false, askedThisTurn: false, root, intensity: 'light' })
    yes('T9 light 只填 rejected+acceptance 就过', rLight.ok === true, JSON.stringify(rLight.issues))
    const rLightNoRej = B.validateBrief({ ...light, rejected: [] }, [], { uiTask: false, askedThisTurn: false, root, intensity: 'light' })
    yes('T10 light 缺 rejected → 报 rejected', rLightNoRej.issues.some((i) => i.field === 'rejected'), JSON.stringify(rLightNoRej.issues))
    const rLightNoAcc = B.validateBrief({ ...light, acceptance: ['  '] }, [], { uiTask: false, askedThisTurn: false, root, intensity: 'light' })
    yes('T10b light 缺 acceptance → 报 acceptance', rLightNoAcc.issues.some((i) => i.field === 'acceptance'), JSON.stringify(rLightNoAcc.issues))
    const rLightAsFull = B.validateBrief(light, [], { uiTask: false, askedThisTurn: false, root, intensity: 'full' })
    yes(
      'T11 同一份 light 简报按 full 校验不过（缺 reuse / outOfScope / terms）',
      ['reuse', 'outOfScope', 'terms'].every((k) => rLightAsFull.issues.some((i) => i.field === k)),
      JSON.stringify(rLightAsFull.issues.map((i) => i.field))
    )

    /* ⑥ 改界面路径即升 full：uiTask 为真时不管传哪个强度都按 full 查（要 compare） */
    const rFullUi = B.validateBrief(light, [], { uiTask: true, askedThisTurn: false, root, intensity: 'full' })
    yes('T12 full + 改界面 → 报 compare', rFullUi.issues.some((i) => i.field === 'compare'), JSON.stringify(rFullUi.issues.map((i) => i.field)))
    const rLightUi = B.validateBrief(light, [], { uiTask: true, askedThisTurn: false, root, intensity: 'light' })
    yes('T13 改界面时 light 也升 full → 报 compare', rLightUi.issues.some((i) => i.field === 'compare'), JSON.stringify(rLightUi.issues.map((i) => i.field)))
    const rNoneUi = B.validateBrief(triv.brief, [], { uiTask: true, askedThisTurn: false, root, intensity: 'none' })
    yes(
      'T13b 改界面时 none（trivial）也升 full → 报 compare（且不再只是 query）',
      rNoneUi.ok === false && rNoneUi.issues.some((i) => i.field === 'compare'),
      JSON.stringify(rNoneUi.issues.map((i) => i.field))
    )

    /* ⑦ selfBuild 非空 / 自造词确认与强度无关，none 档也照查 */
    const rNoneSelf = B.validateBrief({ ...triv.brief, selfBuild: '前四类都不行，只能自研' }, [], { uiTask: false, askedThisTurn: false, root, intensity: 'none' })
    yes('T14 none 档 selfBuild 非空且没问过 → 仍报错', rNoneSelf.issues.some((i) => i.field === 'selfBuild'), JSON.stringify(rNoneSelf.issues))
    const rNoneSelfOk = B.validateBrief({ ...triv.brief, selfBuild: '前四类都不行，只能自研' }, [], { uiTask: false, askedThisTurn: true, root, intensity: 'none' })
    yes('T14b 问过用户 → none 档放行', rNoneSelfOk.ok === true, JSON.stringify(rNoneSelfOk.issues))
    const rLightCoined = B.validateBrief(
      { ...light, terms: [{ term: '写前门', source: '自造', coined: true }] },
      [],
      { uiTask: false, askedThisTurn: false, root, intensity: 'light' }
    )
    yes('T15 light 档自造词未经确认 → 仍报错', rLightCoined.issues.some((i) => i.field === 'terms[0]'), JSON.stringify(rLightCoined.issues))
    return
  }

  if (scen === 'production-wiring') {
    const root = plantWorkspace()
    plantBoard()
    /* #130：本场景锁 #131 的 trivial 回填 / 桶键一致 / 基线对照，属写门「manual 档」语义；默认 approval 现在是
       assisted（信任分放行，首写可能直接过），显式钉成 manual，否则 P2「首写被拦」等断言会被新默认打乱。 */
    fs.writeFileSync(
      path.join(process.env.DEVA_HOME, 'config.json'),
      JSON.stringify({ antiHandroll: { level: 'standard', approval: 'manual' } })
    )
    if (typeof B.reloadConfigFromDisk === 'function') B.reloadConfigFromDisk()
    const ctxOf = (sessionId, turnId) => ({
      sessionId,
      turnId,
      personaId: 'qa',
      workspaceRoot: root,
      memoryScopeRoot: root
    })
    let asked = []
    const ask = async (qs) => {
      asked.push(qs)
      return ['先补简报（推荐）']
    }
    const NO_UI = { path: 'apps/desktop/src/main/services/x.ts', content: 'x' }
    const UI_PATH = { path: 'apps/desktop/src/renderer/src/x.tsx', content: 'x' }
    /* 与生产同形：taskId 由 claimedCardIdForSession 现取（`tools.ts` 加载时已把同一来源注入 quality-guard）。 */
    const gateOf = (sessionId, turnId, args) =>
      B.checkWriteGate({
        sessionId,
        turnId,
        taskId: B.claimedCardIdForSession(sessionId),
        toolName: 'write_file',
        args,
        workspaceRoot: root,
        baseDir: root,
        ask
      })

    /* ── ① 缺陷 A：trivial 照提示「带同 query 再调一次」能过门（无认领卡 → sess 桶） ── */
    const ctxA = ctxOf('sess-A', 'tA1')
    const b1 = await B.executeTool('knowledge_brief', { query: 'widget', trivial: true }, ctxA)
    yes('P1 trivial 首次：档 0 简报并提示「带同 query 再调一次」', b1.isError !== true && /"tier": 0/.test(b1.content) && b1.content.includes('再调一次'), b1.content.slice(-160))
    yes('P1b trivial 首次不算通过（回执不是「简报已通过校验」）', b1.summary !== '简报已通过校验', b1.summary)
    asked = []
    let r = await gateOf('sess-A', 'tA1', NO_UI)
    yes('P2 trivial 首次之后直接写 → 仍被拦（提示没兑现前不算过门）', asked.length === 1 && r && r.isError === true, JSON.stringify({ asked: asked.length, summary: r && r.summary }))
    const b2 = await B.executeTool('knowledge_brief', { query: 'widget', trivial: true }, ctxA)
    yes('P3 trivial 第二次（同 query，无回填字段）→ 走 none 校验通过', b2.isError !== true && b2.summary === '简报已通过校验', JSON.stringify({ isError: b2.isError, summary: b2.summary, content: String(b2.content).slice(0, 160) }))
    asked = []
    r = await gateOf('sess-A', 'tA1', NO_UI)
    yes('P4 trivial 通过后写非界面路径 → 写门放行（不再问）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))

    /* ── ② trivial 简报写 renderer 路径 → 改界面路径即升 full，要 compare ── */
    const ctxU = ctxOf('sess-U', 'tU1')
    await B.executeTool('knowledge_brief', { query: 'widget', trivial: true }, ctxU)
    const u2 = await B.executeTool('knowledge_brief', { query: 'widget', trivial: true }, ctxU)
    yes('P5 trivial（另一会话）第二次通过', u2.isError !== true && u2.summary === '简报已通过校验', u2.summary)
    asked = []
    r = await gateOf('sess-U', 'tU1', UI_PATH)
    yes('P6 trivial 简报写 renderer 路径 → 出「缺基线对照」确认卡（升 full 要 compare）', asked.length === 1 && String(asked[0]?.[0]?.question).includes('基线对照') && r && r.isError === true && r.content.includes('基线对照'), JSON.stringify({ asked: asked.length, summary: r && r.summary }))

    /* ── ③ 缺陷 B：有认领卡时 knowledge_brief 通过 → 写门放行（桶键同一口径） ── */
    B.touchClaim(B.getCard('cardA'), 'sess-B', 'general', 'qa')
    yes('P7 认领卡 A 后 claimedCardIdForSession=cardA', B.claimedCardIdForSession('sess-B') === 'cardA', B.claimedCardIdForSession('sess-B'))
    const ctxB = ctxOf('sess-B', 'tB1')
    const c1 = await B.executeTool('knowledge_brief', { query: 'widget' }, ctxB)
    yes('P8 有认领卡：首次出档 1 简报（待回填）', c1.isError !== true && /"tier": 1/.test(c1.content) && c1.summary !== '简报已通过校验', c1.summary)
    const c2 = await B.executeTool('knowledge_brief', { query: 'widget', rejected: ['不复用现成库：同步 API 不适用'], acceptance: ['正常：空输入不崩'] }, ctxB)
    yes('P9 有认领卡：回填 rejected+acceptance（light）→ 校验通过', c2.isError !== true && c2.summary === '简报已通过校验', JSON.stringify({ isError: c2.isError, summary: c2.summary, content: String(c2.content).slice(0, 200) }))
    const got = B.getValidatedBrief('sess-B', 'tB1')
    yes('P10 通过记录落在卡片桶（getValidatedBrief 取得到）', !!got, got && got.query)
    asked = []
    r = await gateOf('sess-B', 'tB1', UI_PATH)
    yes('P11 light 简报写 renderer 路径 → 升 full 出「缺基线对照」确认卡', asked.length === 1 && String(asked[0]?.[0]?.question).includes('基线对照') && r && r.isError === true, JSON.stringify({ asked: asked.length, summary: r && r.summary }))
    asked = []
    r = await gateOf('sess-B', 'tB1', NO_UI)
    yes('P12 有认领卡：knowledge_brief 通过 → 写非界面路径直接放行（不再弹确认卡）', r === null && asked.length === 0, JSON.stringify({ r, asked: asked.length }))
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ══════════════════ 主控 ══════════════════ */
const SCENARIOS = ['local-tier1', 'tier2-seed', 'tier2-declined', 'tier2-approved-nomcp', 'no-root', 'items-merged', 'save-brief', 'intensity-tiers', 'production-wiring']

async function main() {
  if (MODE.startsWith('--scenario=')) {
    try {
      await runScenario(MODE.slice('--scenario='.length))
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
    process.exit(fail > 0 ? 1 : 0)
  }
  await buildBundle()
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-kb-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'devahome')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app'),
      QA_BUNDLE: BUNDLE
    }
    if (BREAK) env.QA_BREAK = BREAK
    for (const k of ['TEST_HOME', 'TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8' })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(22)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败${BREAK ? `（QA_BREAK=${BREAK}）` : ''}`)
  process.exit(failed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
