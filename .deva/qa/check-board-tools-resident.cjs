#!/usr/bin/env node
/**
 * 判据：#91 看板工具常驻 + board_get 按段读取（fields）+ 找不到卡带下一步 + BOARD_GUIDE 常驻规则。
 *
 * 背景：AI 用 `node -e readFileSync('board.json')` 绕过看板工具，理由之一是「board_* 首次调用要先
 * tool_search 查用法、担心 board_list 输出太长」。原版 Deva 不做权限层（§13.3），所以本次只降摩擦 + 引导：
 *
 *   ① board_* 全部常驻：工具表里是完整定义（描述不带「调用前先用 tool_search 查看用法」、参数带含义）；
 *      tool_search 的可选工具名（enum）里没有 board_*，「没查用法就调用」闸门（unknownUsages）也不含它们；
 *      `toolUsage('board_get')` 照样给完整用法（tool_search 兜底 / 判据读同一份文本）；
 *   ② board_get 的 `fields` 只输出请求的段（desc / features / closeout / decisions / commits / comments /
 *      gaps / blocks），不传时输出全部段；非法段名报错并列出可用段；
 *   ③ 找不到卡（board_get / board_move 等）的错误文案带下一步（board_search / board_list），不只说「没有」；
 *   ④ BOARD_GUIDE 写明「board.json 只能通过 board_* 工具读写」；且它随消息**下发一次**
 *      （`residentGuidePart`：首次附上、已告知过不再附、没有看板工具时不附）。
 *
 * 反向注入（`--break=`，esbuild onLoad 改源码）：
 *   - `board-deferred`：把 board_* 退回按需加载 → ①② 红（描述带 LOOKUP_HINT、enum 里有 board_*、闸门含它）；
 *   - `no-fields`：board_get 忽略 fields（永远全部段）→ B 系列红；
 *   - `no-error-hint`：找不到卡只回「没有这张卡」→ C 系列红；
 *   - `no-resident-guide`：不下发 BOARD_GUIDE → D2 红。
 *
 * 用法：`node .deva/qa/check-board-tools-resident.cjs`（退出码 0 = 全过）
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
const { CHAT_STORE_STUB } = require('./lib/updater-harness.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length) || process.env.QA_BREAK || ''
const BUNDLE_DIR = path.join(QA, 'dist', 'board-tools-resident')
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
const yes = (l, cond, detail) => (cond ? ok(l, detail === undefined ? '' : String(detail).slice(0, 120)) : bad(l, detail === undefined ? '' : String(detail).slice(0, 200)))

const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')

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

const now = Date.now()
const cardFull = {
  id: 'c1',
  seq: 1,
  title: '有全部段的卡',
  kind: 'req',
  column: 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: now - 20 * 86400000,
  updatedAt: now - 20 * 86400000,
  enteredColumnAt: now - 20 * 86400000,
  descriptionUpdatedAt: now - 15 * 86400000,
  descriptionUpdatedBy: '本机用户',
  description: '这套方案定了用 A；B 被否。',
  features: [
    { id: 'f1', text: '做到第一件事', status: 'todo' },
    { id: 'f2', text: '做到第二件事', status: 'done' }
  ],
  decisions: [
    {
      id: 'd1',
      scope: 'board-store.ts',
      stage: 'scope',
      conclusion: '用方案 A',
      reason: 'B 会改公共接口',
      status: 'confirmed',
      decidedBy: '本机用户',
      proposedBy: '本机用户',
      createdAt: now - 18 * 86400000,
      decidedAt: now - 17 * 86400000
    }
  ],
  commits: [{ sha: 'abcdef1234567890abcdef1234567890abcdef12', message: 'feat: 做了点什么', at: now - 16 * 86400000 }],
  comments: [
    { id: 'cm1', authorId: 'user', authorName: '本机用户', body: '这条评论要回', createdAt: now - 14 * 86400000, blocking: true }
  ],
  claims: [],
  creator: { id: 'user', name: '本机用户' }
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(BUNDLE_DIR, { recursive: true })
  const entry = path.join(BUNDLE_DIR, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'tools'))}\n` +
      `export { toolUsage, buildToolSearchTool, unknownUsages, residentGuidePart, residentToolNames } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-search'))}\n`
  )
  const plugins = [
    {
      name: 'stub-chat-store',
      setup(b) {
        b.onResolve({ filter: /^\.\/chat-store$/ }, (args) => {
          if (/board-(store|merge)\.ts$/.test(args.importer)) {
            const p = path.join(BUNDLE_DIR, 'chat-store-stub.ts')
            fs.writeFileSync(p, CHAT_STORE_STUB)
            return { path: p }
          }
          return null
        })
      }
    }
  ]
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /[\\/]services[\\/](tools|tool-search)\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const isTools = path.basename(a.path) === 'tools.ts'
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了（${path.basename(a.path)}）：${from.slice(0, 80)}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'board-deferred') {
            if (isTools)
              must(
                "  return d ? deferTool(t, d.brief, d.guide) : t\n})",
                "  return d ? deferTool(t, d.brief, d.guide) : t.name.startsWith('board_') ? deferTool(t, '看板', BOARD_GUIDE) : t\n})"
              )
          } else if (BREAK === 'no-fields') {
            if (isTools) must('  const want = (k: GetField): boolean => !fields || fields.has(k)', '  const want = (k: GetField): boolean => true')
          } else if (BREAK === 'no-error-hint') {
            if (isTools) must('function noCardContent(cardId: string): string {\n', 'function noCardContent(cardId: string): string {\n  if (true) return `没有这张卡：${cardId}`\n')
          } else if (BREAK === 'no-resident-guide') {
            if (!isTools) must('  if (!fresh.length) return null', '  if (true) return null')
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

const ctx = { sessionId: 'sess-91', personaId: 'qa', signal: undefined }

async function runScenario() {
  const T = require(BUNDLE)
  const { executeTool, toolSpecs, toolUsage, buildToolSearchTool, unknownUsages, residentGuidePart } = T

  /* ── A. 常驻 ── */
  const boards = toolSpecs.filter((t) => t.name.startsWith('board_'))
  eq('A1 看板工具 21 个（20 个曾按需加载 + 一直常驻的 board_update）都在工具表里', boards.length >= 20, true)
  const deferredLeak = boards.filter((t) => /调用前先用 tool_search/.test(t.description)).map((t) => t.name)
  eq('A2 没有 board_* 带「调用前先用 tool_search 查看用法」', deferredLeak, [])
  const thin = boards.filter((t) => (t.description || '').length < 80).map((t) => t.name)
  eq('A3 每个 board_* 的描述都是完整定义（不是一句话 brief）', thin, [])
  const getSpec = boards.find((t) => t.name === 'board_get')
  const getParamDescs = Object.values((getSpec.inputSchema || {}).properties || {}).filter((p) => p && typeof p.description === 'string' && p.description)
  eq('A4 board_get 的参数带含义（不是被剥掉说明的参数骨架）', getParamDescs.length, 4)
  const enumNames = buildToolSearchTool().inputSchema.properties.names.items.enum
  const boardInEnum = enumNames.filter((n) => n.startsWith('board_'))
  eq('A5 tool_search 可选名（enum）里没有 board_*', boardInEnum, [])
  yes('A6 tool_search 本身还在，且仍列着 browser 等仍按需加载的工具', enumNames.includes('browser') && enumNames.includes('create_task'), enumNames.join(','))
  const gateSet = [...unknownUsages([], new Set(boards.map((b) => b.name)))]
  eq('A7 「没查用法就调用」闸门不再对 board_* 触发（unknownUsages 无 board_*）', gateSet.filter((n) => n.startsWith('board_')), [])
  const usage = toolUsage('board_get')
  yes('A8 toolUsage(board_get) 仍给完整用法（tool_search 兜底与判据读到同一份）', !!usage && usage.includes('fields') && usage.includes('补充说明'), (usage || '').slice(0, 80))
  yes('A9 toolUsage 里带着 BOARD_GUIDE 的 board.json 规则', !!usage && usage.includes('board.json'), '')

  /* ── 数据：一张有全部段的卡 ── */
  writeHome([cardFull])

  /* ── B. fields 按段读取 ── */
  const all = await executeTool('board_get', { cardId: 'c1' }, ctx)
  const allSegs = ['## 描述', '## 功能点', '## 决策', '## 关联提交', '## 评论']
  yes('B1 不传 fields：全部段都在（与以往一致）', allSegs.every((s) => all.content.includes(s)), allSegs.filter((s) => !all.content.includes(s)).join(','))
  yes('B2 不传 fields：不带「按 fields 只输出了」尾注', !all.content.includes('按 fields 只输出了'), '')
  const headLines = ['# #1 有全部段的卡', '- id：`c1`', '- 板 / 列：需求 / 待澄清', '- 修订：']
  yes('B3 不传 fields：头部基本信息完整', headLines.every((s) => all.content.includes(s)), '')

  const onlyDec = await executeTool('board_get', { cardId: 'c1', fields: ['decisions'] }, ctx)
  yes('B4 fields=[decisions]：有决策段', onlyDec.content.includes('## 决策（1）') && onlyDec.content.includes('用方案 A'), '')
  yes(
    'B5 fields=[decisions]：没有描述 / 功能点 / 关联提交 / 评论',
    !onlyDec.content.includes('## 描述') && !onlyDec.content.includes('## 功能点') && !onlyDec.content.includes('## 关联提交') && !onlyDec.content.includes('## 评论'),
    ''
  )
  yes('B6 fields=[decisions]：头部仍在（卡身份与修订照旧给出）', onlyDec.content.includes('# #1 有全部段的卡') && onlyDec.content.includes('- 修订：'), '')
  yes('B7 fields=[decisions]：末尾说明只输出了哪段、其余省略', onlyDec.content.includes('按 fields 只输出了：决策') && onlyDec.content.includes('省略'), '')
  yes('B8 fields 时明显更短（省 token）', onlyDec.content.length < all.content.length * 0.6, `${onlyDec.content.length} vs ${all.content.length}`)

  const onlyDesc = await executeTool('board_get', { cardId: 'c1', fields: ['desc'] }, ctx)
  yes('B9 fields=[desc]：有描述段（含描述时效），无决策 / 评论', onlyDesc.content.includes('## 描述') && onlyDesc.content.includes('描述最后更新') && !onlyDesc.content.includes('## 决策') && !onlyDesc.content.includes('## 评论'), '')
  const two = await executeTool('board_get', { cardId: 'c1', fields: ['comments', 'commits'] }, ctx)
  yes('B10 fields=[comments,commits]：两段都在，决策 / 描述不在', two.content.includes('## 评论（1）') && two.content.includes('## 关联提交（1）') && !two.content.includes('## 决策') && !two.content.includes('## 描述'), '')
  const tails = await executeTool('board_get', { cardId: 'c1', fields: ['gaps', 'blocks'] }, ctx)
  yes('B11 fields=[gaps,blocks]：末尾两段可单独取（有缺口段）', tails.content.includes('## 留痕缺口'), tails.content.slice(-120))
  const noTails = await executeTool('board_get', { cardId: 'c1', fields: ['decisions'] }, ctx)
  yes('B12 fields=[decisions]：不取 gaps/blocks 时这两段不出现', !noTails.content.includes('## 留痕缺口') && !noTails.content.includes('## 各区块状态'), '')
  const bad = await executeTool('board_get', { cardId: 'c1', fields: ['nope'] }, ctx)
  yes(
    'B13 fields 有未知段名：报错并列出可用段 + 下一步（省略 fields）',
    bad.isError === true && bad.content.includes('不认识的段') && bad.content.includes('decisions') && bad.content.includes('省略 fields'),
    bad.content.slice(0, 120)
  )

  /* ── C. 找不到卡带下一步 ── */
  const miss = await executeTool('board_get', { cardId: 'no-such-id' }, ctx)
  yes(
    'C1 board_get 找不到卡：回执带 board_search / board_list 的下一步与「id 不是 #序号」',
    miss.isError === true && miss.content.includes('没有这张卡') && miss.content.includes('board_search') && miss.content.includes('board_list') && miss.content.includes('不是 `#序号`'),
    miss.content.slice(0, 160)
  )
  const missSeq = await executeTool('board_get', { seq: 999, project: 'p1' }, ctx)
  yes(
    'C2 board_get 按 seq 找不到：回执带 board_list 的下一步',
    missSeq.isError === true && missSeq.content.includes('没有序号为 999 的卡') && missSeq.content.includes('board_list'),
    missSeq.content.slice(0, 120)
  )
  const missClose = await executeTool('board_propose_closeout', { cardId: 'no-such-id' }, ctx)
  yes(
    'C3 其它工具（board_propose_closeout）找不到卡：同样带下一步',
    missClose.isError === true && missClose.content.includes('没有这张卡') && missClose.content.includes('board_search'),
    missClose.content.slice(0, 120)
  )

  /* ── D. BOARD_GUIDE ── */
  const offered = new Set(boards.map((b) => b.name))
  const part1 = residentGuidePart([], offered)
  yes('D1 首次（历史里没有）：residentGuidePart 给出 BOARD_GUIDE 文本', !!part1 && part1.type === 'text' && part1.text.includes('board.json'), part1 ? part1.text.slice(0, 80) : '(null)')
  yes(
    'D2 文本写明：看板数据文件只能通过 board_* 工具读写 + 原因（三方合并 / 归一）',
    !!part1 && part1.text.includes('`~/.deva-plus/board.json`') && part1.text.includes('只能通过 board_* 工具读写') && part1.text.includes('三方合并'),
    part1 ? part1.text.slice(0, 140) : ''
  )
  yes('D3 挂了 guide 记录（下次据此判定已告知，压缩抹掉后会补发）', !!part1 && part1.listing && part1.listing.kind === 'guide' && part1.listing.listed.some((x) => x.key === 'board-guide'), part1 && JSON.stringify(part1.listing))
  const hist = [{ role: 'user', content: [part1] }]
  const part2 = residentGuidePart(hist, offered)
  yes('D4 已告知过：再调返回 null（不重复占一份）', part2 === null, part2)
  const part3 = residentGuidePart([], new Set(['browser']))
  yes('D5 没有提供任何看板工具时：不附（不塞给无关对话）', part3 === null, part3)
  const guideLines = (part1 ? part1.text : '').split('\n')
  yes('D6 board.json 规则排在 GUIDE 首位（最容易被读到/遵守）', guideLines[0].includes('board.json'), guideLines[0])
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
  const root = path.join(os.tmpdir(), `deva-btr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  const home = path.join(root, 'devahome')
  fs.mkdirSync(home, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    USERPROFILE: path.join(root, 'up'),
    HOME: path.join(root, 'up'),
    APPDATA: path.join(root, 'app'),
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
