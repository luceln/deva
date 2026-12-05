/**
 * M1 判据①：**静默错位**。
 *
 * 证明 `toDisplayMessages` 重构成 options 对象之后，几种形状相同的 `Record<string, …>` 边车
 * （`asks` / `autotasks` / `reqproposals`）**各自落到自己那张卡上**，不会串。
 *
 * 为什么这条判据要紧：这几张边车在重构前是靠**位置**传的，其中三个都是 `Record<string, …>`，
 * 插错位 TS 从不报错，运行期表现为「问答卡的答案显示到定时任务卡上」。类型检查对这类错误完全免疫，
 * 所以必须用行为断言证明。
 *
 * 做法：构造一条同轮的历史 —— `ask_user` + `create_task` + `board_propose_decision` 三个 tool_use，
 * 三条边车都只认**自己的** toolUseId，其余 id 不给他们填。若实现里串了位，卡片就会拿到别人的终态
 * （或直接拿不到），断言随之变红。
 *
 * 用法：node .deva/qa/check-m1-sidecar-misalign.cjs
 */
const path = require('path')
const fs = require('fs')
const os = require('os')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const ENTRY = path.join(QA, '_m1-entry.ts')
const BUNDLE = path.join(QA, '_m1-bundle.cjs')

/** 临时 DEVA_HOME：判据不许碰真实数据目录（见本目录 AGENTS.md）。 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-misalign-'))
process.env.DEVA_HOME = path.join(root, 'home')
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  process.env.USERPROFILE = root
  process.env.HOME = root
  /* stub-electron 要求这几个都存在（它按 env 拼路径，绝不指向真实用户目录）。 */
  process.env.TEST_HOME = root
  process.env.TEST_APPDATA = root

let failures = 0
function check(cond, label, detail) {
  if (cond) {
    console.log(`PASS :: ${label}`)
    return
  }
  failures++
  console.log(`FAIL :: ${label}`)
  if (detail !== undefined) console.log(`       ${JSON.stringify(detail)}`)
}

async function build() {
  fs.writeFileSync(
    ENTRY,
    [
      "export { displayOf, toDisplayMessages } from '../../apps/desktop/src/main/services/chat-display'",
      "export * as stub from './stub-electron.cjs'"
    ].join(String.fromCharCode(10))
  )
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    /*
     * `electron` 换成桩：`chat-display.ts` 会间接 import 用 `app.isPackaged` / IPC 的模块，
     * 真 electron 在纯 node 里 require 不了。桩只提供路径与空实现，不碰真实用户目录。
     */
    alias: { electron: path.join(QA, 'stub-electron.cjs') },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps/desktop/node_modules')],
    logLevel: 'error'
  })
}

const ASK_ID = 'tu_ask_1'
const TASK_ID = 'tu_task_1'
const DEC_ID = 'tu_dec_1'

/** 三个 tool_use 同一条 assistant 消息里（真实形态：一轮里连续调用）。 */
const messages = [
  { role: 'user', content: '把这些处理一下' },
  {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: ASK_ID, name: 'ask_user', input: { questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } },
      { type: 'tool_use', id: TASK_ID, name: 'create_task', input: { title: '每晚汇总', kind: 'report', prompt: '汇总今天的改动', schedule: { kind: 'daily', at: '23:00' } } },
      { type: 'tool_use', id: DEC_ID, name: 'board_propose_decision', input: { cardId: 'c1', conclusion: '统一用「无法+动词」', reason: '口径统一', scope: '文案', stage: 'scope' } }
    ]
  }
]

async function main() {
  await build()
  const mod = require(BUNDLE)
  const { toDisplayMessages, displayOf } = mod

  /*
   * 关键：三条边车只认自己的 id。
   *  · asks 只有 ASK_ID 的答复；
   *  · autotasks 只有 TASK_ID 的 created；
   *  · reqproposals 只有 DEC_ID 的种子。
   * 任何一处「按位置串了」，卡片就会拿到别人的值或空值 —— 下面的逐条断言会抓到。
   */
  const asks = { [ASK_ID]: { answers: ['B'] } }
  const autotasks = { [TASK_ID]: { status: 'created', taskId: 'task_42' } }
  const reqproposals = {
    [DEC_ID]: {
      status: 'pending',
      seed: { kind: 'reqdecision', cardId: 'c1', seq: 7, title: '失败文案', cardTitle: '失败文案' }
    }
  }

  /*
   * **必须走 `displayOf`**（重开对话的真实入口），不能直接调 `toDisplayMessages` 传具名参数：
   * 静默错位发生在 `displayOf` 把 session 的各个边车**搬进** options 那一步，直接调就把这一步绕过了，
   * 判据会在「边车对调」的实现上照样全绿（反向验证当场证明过：见本轮记录）。
   */
  const out = displayOf({ id: 's1', messages, asks, autotasks, reqproposals })

  const blocks = out.flatMap((m) => m.blocks ?? [])
  const ask = blocks.find((b) => b.kind === 'ask' && b.id === ASK_ID)
  const task = blocks.find((b) => b.kind === 'autotaskcard' && b.id === TASK_ID)
  const dec = blocks.find((b) => b.kind === 'reqdecision' && b.id === DEC_ID)

  check(!!ask, '问答卡被重建出来', blocks.map((b) => b.kind))
  check(ask && JSON.stringify(ask.answers) === JSON.stringify(['B']), '问答卡拿到的是 asks 边车的答复（B）', ask && ask.answers)

  check(!!task, '定时任务名片被重建出来', blocks.map((b) => b.kind))
  check(task && task.status === 'created', '定时任务名片拿到 autotasks 的 created 终态', task && task.status)
  check(task && task.taskId === 'task_42', '定时任务名片拿到自己的 taskId（不是别人的）', task && task.taskId)

  check(!!dec, 'D 决策卡被重建出来', blocks.map((b) => b.kind))
  check(dec && dec.status === 'pending', 'D 卡终态取 reqproposals（pending）', dec && dec.status)
  check(dec && dec.seq === 7, 'D 卡拿到自己种子的 seq', dec && dec.seq)
  check(dec && dec.conclusion === '统一用「无法+动词」', 'D 卡结论从 tool_use 入参来', dec && dec.conclusion)
  /* E1 定案：第三档与后端同一套，`scope` 原样透传；非法值落 detail。 */
  check(dec && dec.stage === 'scope', 'D 卡 stage 与后端枚举同一套（scope）', dec && dec.stage)

  /* 反向：三条边车互不污染 —— 问答卡不该带上 autotask 的 taskId，任务名片不该有 answers。 */
  check(ask && !('taskId' in ask), '问答卡上没有 autotasks 的字段（未串位）', Object.keys(ask || {}))
  check(task && !('answers' in task), '任务名片上没有 asks 的字段（未串位）', Object.keys(task || {}))
  check(dec && !('answers' in dec) && !('taskId' in dec), 'D 卡上没有前两者的字段（未串位）', Object.keys(dec || {}))

  /*
   * 反向：非法 stage 落 detail（保证后端 enum 不收的值不会被带进协议）。
   * 必须单独造一条 input —— 复用上面 `messages` 的话入参本就是合法 `scope`，这条断言会假通过。
   */
  const BAD_DEC_ID = 'tu_dec_bad'
  const bad = toDisplayMessages(
    [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: BAD_DEC_ID, name: 'board_propose_decision', input: { cardId: 'c1', conclusion: 'x', stage: 'nonsense' } }
        ]
      }
    ],
    {
      reqproposals: {
        [BAD_DEC_ID]: { status: 'pending', seed: { kind: 'reqdecision', cardId: 'c1', seq: 7, title: 't', cardTitle: 't' } }
      }
    }
  )
  const badDec = bad.flatMap((m) => m.blocks ?? []).find((b) => b.kind === 'reqdecision')
  check(badDec && badDec.stage === 'detail', '入参 stage 非法时回落 detail', badDec && badDec.stage)

  /* 反向：没有边车 ⇒ 不出需求卡（旧数据 / 非这些工具的调用）。 */
  const none = toDisplayMessages(messages, {})
  const anyReq = none.flatMap((m) => m.blocks ?? []).some((b) => String(b.kind).startsWith('req'))
  check(!anyReq, '无 reqproposals 边车时不出需求卡（M1 之前的历史）', none.flatMap((m) => m.blocks ?? []).map((b) => b.kind))

  fs.rmSync(root, { recursive: true, force: true })
  for (const f of [ENTRY, BUNDLE]) if (fs.existsSync(f)) fs.rmSync(f)
  console.log(failures === 0 ? '\n=== ALL PASS ===' : `\n=== ${failures} FAIL ===`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('判据脚本自身出错：', e)
  process.exit(2)
})