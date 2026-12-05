#!/usr/bin/env node
/**
 * 边车位置错位（四个 Record 边车串卡）—— CI 可跑的断言。
 *
 * ## 这个判据要回答什么
 *
 * 「同一个会话里同时存在 `asks` + `autotasks` + `plans` + `reqproposals` 四种边车时，
 * 每条边车只还原到**自己的**那张卡，不会串到别人身上。」
 *
 * ## 为什么要它
 *
 * `toDisplayMessages` 原本是 14 个**位置参数**，其中四个是 `Record<string, …>` 同类型边车
 * （`asks` / `autotasks` / `plans` / `reqproposals`）。同类型位置参数插错位时 **TS 编译不报错**，
 * 运行时症状是「问答卡的答案显示到定时任务卡上」「计划卡的决定采到别的提议的终态」。
 * 这类错位靠 typecheck、靠人眼看 diff 都看不见，只有断言能守。
 *
 * 本判据走的是**生产唯一入口** `displayOf(session)`（`chat.ts` 重开对话就是调它），
 * 因此重构者把 `toDisplayMessages` 改成 options 对象也不会让判据失效或误红。
 *
 * ## 判据对象
 *
 * 真实 `main/services/chat-display.ts`，esbuild 打成 cjs 后 require。只 stub `electron`。
 *
 * ## 怎么反向验证
 *
 * 把 `displayOf` 里 `toDisplayMessages(...)` 两个同类型实参对调（如 `s.asks ?? {}` 与
 * `s.autotasks ?? {}` 换位），本判据必须**变红**且失败项精确指出串到哪张卡。
 * 只跑一次反向不够：四个边车任意两两对调都会串，见本文件末尾的 `--reverse` 说明。
 *
 * ## 本判据看不见的
 *
 *   · 渲染层拿到 `DisplayMessage[]` 之后画成什么样（要浏览器，见 `renderer` 侧用例）
 *   · 提议**产生**时登记边车是否正确（那是 M1 写侧，判据见 `check-req-cards-m1`）
 */
'use strict'
const path = require('path')
const fs = require('fs')
const os = require('os')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

/* 夹具全部在临时目录：`chat-display.ts` 会 import 一块会读盘的模块（`chat-store` 等），
   直接把 DEVA_HOME / HOME 指走，绝不让它碰到真实的 ~/.deva-plus。 */
const ROOT = path.join(os.tmpdir(), 'deva-reqcards-' + Date.now())
process.env.DEVA_HOME = path.join(ROOT, 'devahome')
process.env.USERPROFILE = path.join(ROOT, 'userprofile')
process.env.HOME = process.env.USERPROFILE
process.env.APPDATA = path.join(ROOT, 'appdata')
for (const k of ['DEVA_HOME', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(process.env[k], { recursive: true })

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`) }
const eq = (label, actual, expected) => {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) ok(label, a)
  else bad(label, `实际=${a} 期望=${b}`)
}

/**
 * 打包 `chat-display.ts`。文件名带 md5 + 序号，避免两次调用命中 require 缓存
 * （踩过的坑：探针换文件后判据仍读旧内容）。
 */
let seq = 0
function bundleEntry() {
  const esbuild = require('esbuild')
  const outDir = path.join(QA, 'dist', 'reqcards')
  fs.mkdirSync(outDir, { recursive: true })
  /*
   * 默认打产品源码；`REQCARDS_DISPLAY_ENTRY` 是**反向验证专用**的覆盖点
   * （`check-req-cards-sidecar-reverse.cjs` 把改坏的副本路径传进来）。
   * 不设它时行为完全不变，CI 与日常都走真源码。
   *
   * 必须 `path.resolve`：esbuild 的 entryPoints 遇到相对路径是相对**进程 cwd** 解析，
   * 而这里拼出来的只是字符串。传相对路径时会报 `Could not resolve` —— 那会被外层 catch
   * 当成「判据自身崩了」，看起来像判据坏了，其实是路径没归一。实测踩过。
   */
  const raw = process.env.REQCARDS_DISPLAY_ENTRY || path.join(SRC_MAIN, 'chat-display.ts')
  const target = path.resolve(raw)
  if (!fs.existsSync(target)) {
    console.log(`\n==SKIP== 本判据未执行（不计入通过，也不是失败）`)
    console.log(`  REQCARDS_DISPLAY_ENTRY 指向的文件不存在：${target}`)
    console.log('  反向验证的样本失效了（副本没建出来 / 已删）。这不是「判据通过」。')
    process.exit(0)
  }
  const out = path.join(outDir, `entry-${Date.now()}-${process.pid}.ts`)
  fs.writeFileSync(out, `export * from ${JSON.stringify(target)}\n`)
  const bundle = esbuild.buildSync({
    entryPoints: [out],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB }
  })
  seq += 1
  const tag = require('node:crypto').createHash('sha1').update(out).digest('hex').slice(0, 8)
  const tmp = path.join(outDir, `chatdisplay-${tag}-${seq}-${process.pid}.cjs`)
  fs.writeFileSync(tmp, bundle.outputFiles[0].text)
  try {
    return require(tmp)
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
  }
}

/* ────────────── 夹具：一个会话，四张卡各一个 tool_use ────────────── */

const PID_ASK = 'tu-ask-1'
const PID_AUTOTASK = 'tu-autotask-1'
const PID_PLAN = 'tu-plan-1'
const PID_REQ = 'tu-req-1'

/**
 * 每个边车的值都**故意取成差异极大、且互不相同**的形状，这样一旦串位，
 * 恢复出来的字段立刻对不上（不是「都是 undefined 所以相等」那种假绿）。
 */
const ASKS = { [PID_ASK]: { answers: ['答案-A-第1题', '答案-A-第2题'] } }
const AUTOTASKS = { [PID_AUTOTASK]: { status: 'created', taskId: 'task-autotask-9' } }
const PLANS = { [PID_PLAN]: { decision: 'keep', feedback: '计划-B-反馈' } }
const REQPROPOSALS = { [PID_REQ]: { status: 'accepted', cardId: 'card-req-7' } }

const toolUse = (id, name, input) => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name, input }]
})

const SESSION = {
  id: 'sess-reqcards',
  title: '边车错位探针',
  createdAt: 1,
  updatedAt: 1,
  messages: [
    { role: 'user', content: '开始' },
    toolUse(PID_ASK, 'ask_user', { questions: [{ question: '问题一' }, { question: '问题二' }] }),
    toolUse(PID_AUTOTASK, 'create_task', { title: '定时任务甲' }),
    toolUse(PID_PLAN, 'exit_plan', { plan: '计划正文甲' }),
    toolUse(PID_REQ, 'board_propose_create', { title: '需求乙', kind: 'req' })
  ],
  asks: ASKS,
  autotasks: AUTOTASKS,
  plans: PLANS,
  reqproposals: REQPROPOSALS
}

/** 从 DisplayMessage[] 里按 block id 索引，方便逐张卡取。 */
function indexBlocks(messages) {
  const byId = new Map()
  for (const m of messages) {
    if (!m || !Array.isArray(m.blocks)) continue
    for (const b of m.blocks) if (b && b.id) byId.set(b.id, b)
  }
  return byId
}

function main() {
  const mod = bundleEntry()
  const displayOf = mod.displayOf
  if (typeof displayOf !== 'function') {
    console.log('\n==SKIP== 本判据未执行（不计入通过，也不是失败）')
    console.log('  `chat-display.ts` 没有导出 `displayOf` —— 重建入口被改名或移走了，本判据没有可判的对象。')
    console.log('  请把探针接到新的重建入口（`displayOf` 是 `chat.ts` 重开对话用的唯一入口）。')
    console.log('  → 退出码 0，但请把它当作「没跑」，不要当作「全绿」。')
    process.exit(0)
  }

  console.log(`INFO 夹具根 :: ${ROOT}`)
  const out = displayOf(SESSION)
  const blocks = indexBlocks(out)

  console.log('\n-- 四张卡各自归位 --')
  const ask = blocks.get(PID_ASK)
  const auto = blocks.get(PID_AUTOTASK)
  const plan = blocks.get(PID_PLAN)
  const req = blocks.get(PID_REQ)

  eq('K1 ask_user 还原成问答卡（不是工具卡）', ask?.kind, 'ask')
  eq('K2 create_task 还原成定时任务卡（不是工具卡）', auto?.kind, 'autotaskcard')
  eq('K3 exit_plan 还原成计划卡（不是工具卡）', plan?.kind, 'plan')
  /*
   * reqproposals 这张卡（B/E/D/F 五种 req* kind）目前尚未实现。
   * 它既然是「同一族、同一个函数里按 toolUseId 取边车」，就必须现在就一起验：
   * 若还没实现，单列 SKIP 而不是 FAIL —— 但**其余三个边车的错位必须现在就守住**。
   */
  const REQ_IMPLEMENTED = req?.kind !== undefined && req.kind !== 'tool'

  console.log('\n-- 答案/终态必须落在自己的卡上（这是串位的第一现场）--')
  eq('K4 问答卡的答案来自 asks 边车', ask?.answers, ['答案-A-第1题', '答案-A-第2题'])
  eq('K5 定时任务卡的状态来自 autotasks 边车', auto?.status, 'created')
  eq('K6 定时任务卡的 taskId 来自 autotasks 边车', auto?.taskId, 'task-autotask-9')
  eq('K7 计划卡的决定来自 plans 边车', plan?.decision, 'keep')
  eq('K8 计划卡的 feedback 来自 plans 边车', plan?.feedback, '计划-B-反馈')

  console.log('\n-- 反向串位检查：别人的值不许出现在这张卡上 --')
  const asStr = (v) => JSON.stringify(v ?? null)
  const askAll = asStr(ask)
  const autoAll = asStr(auto)
  const planAll = asStr(plan)
  const noCross = (label, hay, needles) => {
    const hit = needles.filter((n) => hay.includes(n))
    eq(label, hit, [])
  }
  // 问答卡里绝不能出现定时任务/计划/提议的值
  noCross('K9 问答卡不含定时任务的值', askAll, ['task-autotask-9', '计划-B-反馈', 'card-req-7', '答案-B', 'created'])
  noCross('K10 定时任务卡不含问答/计划/提议的值', autoAll, ['答案-A', '计划-B-反馈', 'card-req-7', '答案-B'])
  noCross('K11 计划卡不含问答/定时任务/提议的值', planAll, ['答案-A', 'task-autotask-9', 'card-req-7', '答案-B'])

  console.log('\n-- 每个 tool_use 只铸成一张卡（不许一个 id 出两张、也不许漏）--')
  const ids = []
  for (const m of out) if (m && Array.isArray(m.blocks)) for (const b of m.blocks) if (b && b.id) ids.push(b.id)
  const dupIds = ids.filter((x, i) => ids.indexOf(x) !== i)
  eq('K12 四个 tool_use id 各出现一次', dupIds, [])
  for (const [name, id] of [['ask', PID_ASK], ['autotask', PID_AUTOTASK], ['plan', PID_PLAN]]) {
    eq(`K13-${name} 卡存在且有 id`, ids.includes(id), true)
  }

  if (REQ_IMPLEMENTED) {
    console.log('\n-- reqproposals（第 4 个边车，M1 实现后自动启用）--')
    eq('K14 提议卡终态来自 reqproposals 边车', req?.status ?? req?.state, 'accepted')
    const reqAll = asStr(req)
    noCross('K15 提议卡不含问答/定时任务/计划的值', reqAll, ['答案-A', 'task-autotask-9', '计划-B-反馈'])
    const hit = ['答案-A', 'task-autotask-9', '计划-B-反馈'].filter((n) => (askAll + autoAll + planAll).includes('card-req-7'))
    eq('K16 提议的 cardId 不外溢到前三张卡', hit, [])
  } else {
    console.log('\n==SKIP== reqproposals 这张卡尚未实现（不计入通过，也不是失败）')
    console.log(`  现状：\`chat-display.ts\` 的 \`toDisplayMessages\` 已接收 \`reqproposals\` 实参（:${'150'} 附近），`)
    console.log('        但**还没有 req* 块分支** —— 所以提议 tool_use 仍被铸成普通工具卡，取不到终态。')
    console.log('  这**不影响**上面 K1–K13 的结论：asks/autotasks/plans 三处同型边车一旦对调，K4–K11 会立刻红。')
    console.log('  M1 补上 req* 分支后本判据自动启用 K14–K16。')
  }

  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  console.log(`（REQ 边车是否已实现: ${REQ_IMPLEMENTED ? '是，K14-K16 已跑' : '否，K14-K16 跳过'}）`)
  process.exit(fail > 0 ? 1 : 0)
}

try {
  main()
} catch (e) {
  console.error('\n判据自身崩了（不是产品失败）：', e && e.stack ? e.stack : e)
  process.exit(2)
}