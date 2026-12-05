#!/usr/bin/env node
/**
 * 结项产物回流判据（P1-a / P1-b / P0）。
 *
 * 断言（各自独立子进程 + 独立 DEVA_HOME，board-store 懒加载不跨进程复用）：
 *  1. `get`    —— 已结项卡：`board_get` 输出出现 `## 结项结论` 且四组各段齐全；
 *                 未结项卡：**不出现**该段（反向验证）。
 *  2. `search` —— `board_search` 能搜到已结项卡（按结项结论里的词命中），
 *                 且附「已结项 · N 条结论」摘要；不塞全文（反向验证：正文原句不出现）。
 *  3. `list`   —— `board_list` **不出现**结项卡（反向验证：过滤没被改动）。
 *  4. `reflow` —— P0：会话存在 → 走 session；会话不存在 → 走 in-process；
 *                 两条都不该因失败影响结项。
 *
 * 用法：node .deva/qa/check-closeout-reflow.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const yes = (n, c, d) => (c ? ok(n, d) : bad(n, d))

/** 合成入口：一次 bundle 拿到 tools / store / reflow 全套（同一份模块实例）。 */
function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'reflow')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `reflow-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as tools from ${JSON.stringify(path.join(SVC, 'tools.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as memory from ${JSON.stringify(path.join(SVC, 'board-closeout-memory.ts'))}`,
      `export * as chat from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as bg from ${JSON.stringify(path.join(SVC, 'background-tasks.ts'))}`,
    ].join('\n')
  )
  const b = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

const NOW = 1700000000000
const DAY = 86400000

function mkClosed(extra = {}) {
  return {
    id: 'card-closed',
    seq: 1,
    title: '主键方案改造',
    kind: 'req',
    column: 'building',
    projectId: 'p1',
    draft: false,
    createdAt: NOW - 5 * DAY,
    updatedAt: NOW - DAY,
    enteredColumnAt: NOW - 2 * DAY,
    closedAt: NOW - DAY,
    description: '做完了。',
    comments: [],
    decisions: [],
    commits: [],
    verifications: [],
    milestones: [],
    claims: [],
    creator: { id: 'user', name: '本机用户' },
    closeout: {
      closedAt: NOW - DAY,
      stable1: 'Postgres 用 uuid 类型存储\n不用 text 存 uuid，索引更大',
      stable2: '迁移脚本统一放 db/migrations',
      improve1: '改主键前先跑一遍全量回归',
      improve2: '不要在生产库上直接试迁移'
    },
    ...extra
  }
}

function mkOpen(extra = {}) {
  const c = mkClosed(extra)
  delete c.closedAt
  delete c.closeout
  return { ...c, id: 'card-open', seq: 2, title: '还在做的需求', updatedAt: NOW, ...extra }
}

function writeHome(cards, config) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify({
      version: 1,
      lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
      projects: [{ id: 'p1', name: '默认项目', root: REPO, createdAt: 1, updatedAt: 1 }],
      cards
    }, null, 2)
  )
  if (config) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(config, null, 2))
}

const ctxOf = () => ({ sessionId: '', personaId: '', workspaceRoot: REPO, memoryScopeRoot: REPO })

/* ───────────────────────── 场景 1：board_get 输出结项四组 ───────────────────────── */
async function scenarioGet(api) {
  const out = await api.tools.executeTool('board_get', { seq: 1 }, ctxOf())
  const text = String(out.content)

  yes('G1 已结项卡输出含「## 结项结论」', /^## 结项结论$/m.test(text), '')
  yes('G2 四组标题齐全（stable1/stable2/improve1/improve2）', [
    '稳定知识 1 · 定下来的事实',
    '稳定知识 2 · 沉淀的做法',
    '流程改进 1 · 下次该照做的',
    '流程改进 2 · 下次该避免的'
  ].every((h) => text.includes(`### ${h}`)), '')
  yes('G3 多行组被拆成两条 bullet（没有整段挤在一行）',
    /- Postgres 用 uuid 类型存储\n- 不用 text 存 uuid，索引更大/.test(text), '')
  yes('G4 四组的正文都在（不是只出标题）', [
    'Postgres 用 uuid 类型存储',
    '迁移脚本统一放 db/migrations',
    '改主键前先跑一遍全量回归',
    '不要在生产库上直接试迁移'
  ].every((s) => text.includes(s)), '')

  /* 反向：未结项卡不应出现结项段。 */
  const out2 = await api.tools.executeTool('board_get', { seq: 2 }, ctxOf())
  const text2 = String(out2.content)
  yes('G5 未结项卡不含「## 结项结论」（反向）', !text2.includes('## 结项结论'), '')
  yes('G6 未结项卡仍能正常读出标题', text2.includes('还在做的需求'), '')

  console.log('\n----- board_get #1 输出的「结项结论」段原文 -----')
  const lines = text.split('\n')
  const i = lines.indexOf('## 结项结论')
  if (i >= 0) console.log(lines.slice(i, i + 16).join('\n'))
  console.log('----- 原文结束 -----\n')
}

/* ───────────────────────── 场景 2：board_search 能搜到结项卡 ───────────────────────── */
async function scenarioSearch(api) {
  /* 搜结项结论里才有的词（标题、描述、评论里都没有）。 */
  const out = await api.tools.executeTool('board_search', { query: '全量回归' }, ctxOf())
  const text = String(out.content)
  console.log('----- board_search「全量回归」原文 -----')
  console.log(text)
  console.log('----- 原文结束 -----\n')

  yes('S1 搜结项结论里的词能命中已结项卡', text.includes('主键方案改造'), '')
  yes('S2 命中项标出「结项结论」', text.includes('命中：') && text.includes('结项结论'), '')
  yes('S3 附「已结项 · N 条结论」摘要', /已结项 · \d+ 条结论/.test(text), '')
  yes('S4 摘要里指路 board_get', text.includes('用 board_get 看全文'), '')
  /* 反向：不塞全文（否则一次搜索输出会爆）。 */
  yes('S5 不把结项正文原句塞进搜索结果（反向）',
    !text.includes('Postgres 用 uuid 类型存储') && !text.includes('迁移脚本统一放 db/migrations'), '')

  /* 反向：结项卡在前，能按标题也命中（不因为纳入结项卡而改变原有匹配）。 */
  const out2 = await api.tools.executeTool('board_search', { query: '还在做的需求' }, ctxOf())
  yes('S6 未结项卡照旧能搜到', String(out2.content).includes('还在做的需求'), '')

  /* 反向：搜一个谁都没有的词 → 0 命中。 */
  const out3 = await api.tools.executeTool('board_search', { query: 'zzz-not-exist-zzz' }, ctxOf())
  yes('S7 搜不到时给 0 命中提示', /没有卡命中/.test(String(out3.content)), '')
}

/* ───────────────────────── 场景 3：board_list 没变（结项卡仍不出现） ───────────────────────── */
async function scenarioList(api) {
  const out = await api.tools.executeTool('board_list', {}, ctxOf())
  const text = String(out.content)
  yes('L1 board_list 不含结项卡（反向：过滤没动）', !text.includes('主键方案改造'), '')
  yes('L2 board_list 含未结项卡', text.includes('还在做的需求'), '')
  const openIds = api.store.listCards().map((c) => c.id)
  const allIds = api.store.allCards().map((c) => c.id)
  yes('L3 listCards 不含结项卡、allCards 含（过滤在 store 层，未被改动）',
    !openIds.includes('card-closed') && allIds.includes('card-closed'),
    `listCards=${JSON.stringify(openIds)} allCards=${JSON.stringify(allIds)}`)
}

/* ───────────────────────── 场景 4：P0 分流（B 优先 / A 回退） ───────────────────────── */
async function scenarioReflow(api) {
  /* 卡没有 sessionId → 应走 in-process（但那要调模型，本次没配可用模型 → null）。 */
  const card = mkClosed()
  const r1 = api.memory.reflowCloseoutToMemory(card)
  yes('R1 无 sessionId + 无可用模型 → 返回 null（不炸、不影响结项）', r1 === null, `实际=${JSON.stringify(r1)}`)

  /* 没有 improve 内容 → 不走任何一条路。 */
  const empty = mkClosed()
  empty.closeout = { closedAt: NOW, stable1: '有稳定知识', stable2: '', improve1: '', improve2: '' }
  const r2 = api.memory.reflowCloseoutToMemory(empty)
  yes('R2 只有 stable、没有 improve → 返回 null（不写记忆）', r2 === null, `实际=${JSON.stringify(r2)}`)

  /* 没有 closeout → 返回 null。 */
  const r3 = api.memory.reflowCloseoutToMemory(mkOpen())
  yes('R3 未结项的卡 → 返回 null', r3 === null, `实际=${JSON.stringify(r3)}`)

  /* 项目未绑目录 → 返回 null（没有项目记忆可写）。 */
  const noRoot = mkClosed({ projectId: 'p-noroot' })
  const r4 = api.memory.reflowCloseoutToMemory(noRoot)
  yes('R4 项目未绑定目录 → 返回 null', r4 === null, `实际=${JSON.stringify(r4)}`)
}

/* ───────────────────────── 场景 5：P0 B 路线真的会投递到会话 ───────────────────────── */
async function scenarioDeliverSession(api) {
  /*
   * 造一个真会话（ensureSession 会落盘），把卡的 sessionId 指过去，
   * 断言 reflowCloseoutToMemory 返回 'session' —— 即「B 路线被选中且投递成功」。
   */
  const sid = 'sess-reflow-qa'
  api.chat.ensureSession(sid, {})
  const card = mkClosed({ sessionId: sid })
  const r = api.memory.reflowCloseoutToMemory(card)
  yes('D1 会话存在 → 走 B（返回 session）', r === 'session', `实际=${JSON.stringify(r)}`)

  /* 投递后通知会立刻被 wakeForNotices 消费成一条历史消息（队列随之清空）——这是设计如此。
     所以断言改看**会话历史里那条 NOTIFY_MARKER 消息**，那才是真正交给模型的东西。 */
  const sess = api.chat.getSession(sid)
  const notifyMsg = (sess?.messages ?? []).find(
    (m) => typeof m.content === 'string' && m.content.includes('结项回流')
  )
  yes('D2 会话历史里出现结项回流通知（NOTIFY_MARKER 消息）', !!notifyMsg, `messages=${(sess?.messages ?? []).length}`)
  const body = typeof notifyMsg?.content === 'string' ? notifyMsg.content : ''
  yes('D3 通知正文含 improve1 内容', body.includes('改主键前先跑一遍全量回归'), '')
  yes('D4 通知正文含 improve2 内容', body.includes('不要在生产库上直接试迁移'), '')
  yes('D5 通知正文**不含** stable 内容（只写 improve）',
    !body.includes('Postgres 用 uuid 类型存储') && !body.includes('迁移脚本统一放 db/migrations'), '')
  yes('D6 通知正文要求 feedback 类型', /type:\s*"feedback"/.test(body), '')
  yes('D7 通知正文要求「原因」「何时适用」两行', body.includes('原因：') && body.includes('何时适用：'), '')
  yes('D8 通知正文带来源标记 > 来自结项 #1', body.includes('> 来自结项 #1'), '')
  yes('D9 通知正文明确不写 stable', /不写 `stable1`/.test(body), '')
  yes('D10 通知要求每句 ≤... / 一条一句', body.includes('每条只写一句经验'), '')

  console.log('\n----- 投递给会话的通知正文原文 -----')
  console.log(body)
  console.log('----- 原文结束 -----\n')
}

/* ───────────────────────── 主进程 ───────────────────────── */
async function runScenario(scen) {
  const api = bundle()
  if (scen === 'get') return scenarioGet(api)
  if (scen === 'search') return scenarioSearch(api)
  if (scen === 'list') return scenarioList(api)
  if (scen === 'reflow') return scenarioReflow(api)
  if (scen === 'session') return scenarioDeliverSession(api)
  throw new Error('未知场景：' + scen)
}

async function main() {
  if (MODE.startsWith('--scenario=')) {
    const scen = MODE.slice('--scenario='.length)
    /* 每个场景自己的 home（board-store 在本进程内懒加载一次）。 */
    if (scen === 'get' || scen === 'search' || scen === 'list') writeHome([mkClosed(), mkOpen()])
    if (scen === 'reflow') {
      writeHome([mkClosed(), mkOpen(), mkClosed({ id: 'card-noroot', seq: 3, projectId: 'p-noroot' })])
      /* 追加一个没有 root 的项目，供 R4 用。 */
      const f = path.join(process.env.DEVA_HOME, 'board.json')
      const b = JSON.parse(fs.readFileSync(f, 'utf8'))
      b.projects.push({ id: 'p-noroot', name: '未绑目录项目', root: null, createdAt: 1, updatedAt: 1 })
      fs.writeFileSync(f, JSON.stringify(b, null, 2))
    }
    if (scen === 'session') writeHome([mkClosed({ sessionId: 'sess-reflow-qa' })])
    await runScenario(scen)
    console.log(`  —— ${scen}: PASS=${pass} FAIL=${fail}`)
    process.exit(fail > 0 ? 1 : 0)
  }

  const scen = ['get', 'search', 'list', 'reflow', 'session']
  const results = []
  for (const s of scen) {
    console.log(`\n=== 场景 ${s} ===`)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `deva-reflow-${s}-`))
    const env = {
      ...process.env,
      DEVA_HOME: home,
      TEST_HOME: home,
      TEST_APPDATA: path.join(home, 'appdata'),
      TEST_TMP: home
    }
    const child = spawnSync(process.execPath, [__filename, `--scenario=${s}`], { env, encoding: 'utf8', timeout: 180000 })
    const body = (child.stdout || '') + (child.stderr || '')
    process.stdout.write(body)
    const m = /PASS=(\d+) FAIL=(\d+)/.exec(body)
    results.push({ s, pass: m ? +m[1] : 0, fail: m ? +m[2] : (child.status === 0 ? 0 : 1) })
  }

  const tp = results.reduce((a, r) => a + r.pass, 0)
  const tf = results.reduce((a, r) => a + r.fail, 0)
  console.log(`\n===== 总计 PASS=${tp} FAIL=${tf} =====`)
  process.exit(tf > 0 ? 1 : 0)
}

main().catch((e) => { console.error('崩溃：', e && e.stack ? e.stack : e); process.exit(1) })
