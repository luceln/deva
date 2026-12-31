#!/usr/bin/env node
/**
 * 判据：回合收尾时同一批待送达插话必须**一轮同时交给模型**，不得拆成多轮。
 *
 * ## 为什么需要
 *
 * 二开提交 8f2c6c56（「插入消息逐条成块」）把 `chat-turns.ts` 的 `flushInserts` 从上游的「整队合并成一条
 * 普通消息发出」改成「第一条按普通消息起轮、其余的重新插进刚起的那一轮」。工具边界那条路有 `takeInserts`
 * 把插话取走，没问题；但**收尾起的续轮若模型直接文字作答（没有工具调用），就没有工具边界**，重新插进去的
 * 插话只能留在 `pendingInserts` 里，到这一轮结束又被 `flushInserts` 当下一轮发出——用户看到同一批连发的
 * 两条消息被一条一条送出（实际拆成两轮，模型第一轮只看到第一条）。
 *
 * 本判据真跑 `chat-turns.ts` 的 `sendMessage` / `insertMessage` / `runTurn`（只把 `./agent-loop` 的
 * `runAgentLoop` 换成脚本控制的桩，模拟「一步无工具调用的纯文本回复」或「一步里调 takeInserts」），
 * 在临时 DEVA_HOME 里观察：
 *
 *   · 收尾同批多条 → 只多起一轮续轮，续轮模型首步的 history 末条同时含 A 与 B（不拆轮、不丢）；
 *   · 工具边界逐条 → `takeInserts` 仍逐条返回各自一项（8f2c6c56 的「逐条成块」契约不变）；
 *   · 跨边界时序 → 边界前到的 A 在第一步送达、边界后到的 B 在下一步送达（可分轮，不丢不并）；
 *   · 边界前送 A、收尾仍在队里的 B → 续轮只发 B（A 不重复）；
 *   · 错误 / 停止 → 仍合并退回输入框（inserts_returned），不起续轮；
 *   · 带 dispatchId 的同批收尾 → 全部记为已送达（markDispatchesDelivered）。
 *
 * ## 反向注入（`--break=<名>`，逐条必须真红；预期外的红报 EXTRA 判失败）
 *
 *   flush-split      把 flushInserts 改回 8f2c6c56 的「第一条起轮 + 其余重插」→ 收尾同批相关断言必须红。
 *   take-first-only  `takeInsertsList` 只返回队首（丢掉其余）→ 工具边界逐条断言 S3a 必须红。
 *
 * ## 用法
 *   node .deva/qa/check-insert-flush-together.cjs
 *   node .deva/qa/check-insert-flush-together.cjs --break=flush-split
 *   node .deva/qa/check-insert-flush-together.cjs --break=take-first-only
 * 退出码：0 全通过（反向 = 预期红的都红了、其余保持绿）；1 有失败 / 注入未就绪 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB_ELECTRON = path.join(QA, 'stub-electron.cjs')
const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

/* ── 反向注入：改源码锚点（必须恰好命中 1 次），只在 dist 的加载里生效，产品文件一字不动 ── */
const SPLIT_SEND = `  sendMessage(
    {
      sessionId,
      text,
      model: queue[queue.length - 1].model,
      workspaceRoot: null,
      ...(attachments.length ? { attachments: attachments.map((a) => a.path) } : {})
    },
    queue.every((e) => e.fromRemote)
  ).catch(giveBack)`
const SPLIT_SEND_OLD = `  const [first, ...rest] = queue
  const firstAtts = cleanInsertAttachments(first.attachments)
  sendMessage(
    {
      sessionId,
      text: first.text,
      model: first.model,
      workspaceRoot: null,
      ...(firstAtts.length ? { attachments: firstAtts.map((a) => a.path) } : {})
    },
    queue.every((e) => e.fromRemote)
  )
    .then(() => {
      for (const e of rest)
        insertMessage(
          {
            sessionId,
            text: e.text,
            model: e.model,
            ...(e.attachments.length ? { attachments: e.attachments } : {})
          },
          e.fromRemote
        )
    })
    .catch(giveBack)`
const BREAKS = {
  'flush-split': {
    edits: [[SPLIT_SEND, SPLIT_SEND_OLD]]
  },
  'take-first-only': {
    edits: [
      [
        '  return queue.map((e) => ({ text: e.text, attachments: cleanInsertAttachments(e.attachments) }))',
        '  return queue.slice(0, 1).map((e) => ({ text: e.text, attachments: cleanInsertAttachments(e.attachments) }))'
      ]
    ]
  }
}
const EXPECT_RED = {
  'flush-split': ['S1a', 'S1b', 'S1c', 'S1d', 'S2a'],
  'take-first-only': ['S3a']
}
const ACTIVE = BREAK ? BREAKS[BREAK] : null
if (BREAK && !ACTIVE) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  process.exit(2)
}

/* ── 临时 DEVA_HOME：绝不碰真实 ~/.deva-plus ── */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-insert-flush-'))
const HOME = path.join(ROOT, 'home')
const DIST = path.join(ROOT, 'dist')
process.env.DEVA_HOME = HOME
process.env.TEST_HOME = HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
process.env.TEST_APP_PATH = REPO
process.env.ELECTRON_DISABLE_SANDBOX = '1'
fs.mkdirSync(path.join(HOME, 'data', 'chats'), { recursive: true })
fs.mkdirSync(DIST, { recursive: true })
// 本机地址（127.0.0.1）不需要密钥：resolveAvailability 直接放行，不发真实请求（runAgentLoop 已换成桩）。
fs.writeFileSync(
  path.join(HOME, 'config.json'),
  JSON.stringify(
    {
      models: {
        providers: [{ id: 'p1', adapter: 'openai', apiHost: 'http://127.0.0.1:1', models: [{ id: 'm1' }] }],
        activeModelId: 'p1:m1'
      }
    },
    null,
    2
  )
)

/* ── 断言登记 ── */
const MATRIX = {
  S1a: '收尾同批 A+B → 只多起一轮续轮（loopCalls = 2，不是 3）',
  S1b: '收尾同批 A+B → 续轮模型首步的 history 末条同时含 A 与 B',
  S1c: '收尾同批 A+B → 会话历史最终只有 2 条用户消息（T0、A+B 一条），不拆成两条',
  S1d: '收尾同批 A+B → turn_start 事件 2 次（原轮 + 一轮续轮）',
  S2a: '收尾同批 3 条 A/B/C → 只多起一轮续轮（loopCalls = 2）且续轮首步同时含三条',
  S2b: '收尾合并后待送达队列已清空（takeInserts 返回 null，无残留）',
  S3a: '工具边界 takeInserts 逐条返回 2 项（不合并，各自 A、B）',
  S3b: '工具边界取走后正常结束不再起续轮（loopCalls = 1）',
  S4a: '跨边界：A 在第一步边界前送达，第一步 takeInserts 只含 A',
  S4b: '跨边界：B 在边界后插入，第二步 takeInserts 只含 B；两条各送一次，loopCalls = 1',
  S5a: '错误结束 → inserts_returned 含 A+B，不起续轮（loopCalls = 1）',
  S5b: '错误结束 → 会话历史只有 T0，A/B 未进历史',
  S6a: '停止（aborted 非 interrupt）→ inserts_returned 含 A+B，不起续轮（loopCalls = 1）',
  S7a: '边界前送 A、收尾仍在队里的 B → 续轮只发 B（A 不重复），总轮数 2',
  S8a: '带 dispatchId 的同批收尾 → 全部记为已送达（tu_a、tu_b 都在 deliveredDispatchIds）',
  S9a: '立即插入打断本轮（interrupt）→ 队列接着以一轮发出（loopCalls = 2，续轮含 A），不退回输入框'
}
const passes = []
const fails = []
const check = (id, cond, detail) => {
  if (!MATRIX[id]) throw new Error('断言 id 不在矩阵里：' + id)
  if (cond) {
    passes.push(id)
    console.log(`  PASS ${id} ${MATRIX[id]}`)
  } else {
    fails.push(id)
    console.log(`  FAIL ${id} ${MATRIX[id]}${detail === undefined ? '' : '  → ' + JSON.stringify(detail)}`)
  }
}

/* ── 打包：真实 chat-turns.ts + 真依赖；只把 ./agent-loop 的 runAgentLoop 换成脚本控制的桩 ── */
function applyEdits(src) {
  let out = src
  for (const [from, to] of ACTIVE.edits) {
    const hits = out.split(from).length - 1
    if (hits !== 1) throw new Error(`--break=${BREAK} 锚点命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(from.slice(0, 80))}`)
    out = out.replace(from, () => to)
  }
  return out
}

async function buildBundle() {
  const entry = path.join(DIST, 'entry.ts')
  const J = (p) => JSON.stringify(path.join(SRC, p))
  fs.writeFileSync(
    entry,
    [
      `export { sendMessage, insertMessage, takeInserts, takeInsertsList } from ${J('main/services/chat-turns.ts')}`,
      `export { busySessions } from ${J('main/services/chat-locks.ts')}`,
      `export { getSession } from ${J('main/services/chat-store.ts')}`,
      `export { onChatEvent } from ${J('main/services/chat-bus.ts')}`,
      `export { memberDispatches, deliveredDispatchIds } from ${J('main/services/chat-members.ts')}`
    ].join('\n')
  )
  const stubPath = path.join(DIST, 'agent-loop-stub.ts')
  fs.writeFileSync(
    stubPath,
    `export async function runAgentLoop(args: any): Promise<any> { return (globalThis as any).__runAgentLoop(args) }\n`
  )
  const plugins = [
    {
      name: 'stub-agent-loop',
      setup(b) {
        b.onResolve({ filter: /^\.\/agent-loop$/ }, (args) => {
          if (!args.importer.replace(/\\/g, '/').endsWith('/main/services/chat-turns.ts')) return null
          return { path: stubPath }
        })
      }
    }
  ]
  if (ACTIVE) {
    plugins.push({
      name: 'break-anchors',
      setup(b) {
        b.onLoad({ filter: /chat-turns\.ts$/ }, (args) => {
          if (!args.path.replace(/\\/g, '/').endsWith('/main/services/chat-turns.ts')) return null
          return { contents: applyEdits(fs.readFileSync(args.path, 'utf8')), loader: 'ts' }
        })
      }
    })
  }
  const out = path.join(DIST, 'bundle.cjs')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB_ELECTRON },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error',
    plugins
  })
  return require(out)
}

/* ── 小工具 ── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const deferred = () => {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}
const MODEL = { adapter: 'openai', providerId: 'p1', baseURL: 'http://127.0.0.1:1', model: 'm1' }
/** 一条消息的纯文本（content 可能是字符串或内容块数组）。 */
const textOf = (m) => {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  return (m.content || [])
    .map((p) => (p && p.type === 'text' ? p.text : ''))
    .join('')
}
/** 等会话安静下来：连续 quietMs 不在忙（续轮起轮之间有极短的微任务间隙，不能只判一次）。 */
async function waitQuiet(M, sid, ms = 6000, quietMs = 250) {
  const t0 = Date.now()
  let quietSince = null
  while (Date.now() - t0 < ms) {
    if (M.busySessions.has(sid)) quietSince = null
    else if (quietSince === null) quietSince = Date.now()
    else if (Date.now() - quietSince >= quietMs) return true
    await sleep(15)
  }
  return false
}
/** 记录每个会话被 runAgentLoop 调了几次、每次进来时 history 末条是什么。 */
let loopLog = []
globalThis.__runAgentLoop = async () => ({ stopReason: 'end_turn', text: '' })

function recordLoop(args) {
  const h = args.history || []
  loopLog.push({ sid: args.sessionId, lastUser: textOf(h[h.length - 1]), historyLen: h.length })
}
const loopsOf = (sid) => loopLog.filter((l) => l.sid === sid)

async function main() {
  const M = await buildBundle()
  const events = []
  M.onChatEvent((p) => events.push(p))
  const eventsOf = (sid) => events.filter((e) => e.sessionId === sid)
  const turnStartsOf = (sid) => eventsOf(sid).filter((e) => e.event.type === 'turn_start')
  const returnedOf = (sid) => eventsOf(sid).filter((e) => e.event.type === 'inserts_returned')

  console.log(`插话收尾合并判据（反向注入：${BREAK || '未开'}）`)

  /* ── S1：收尾同批 A+B → 一轮同时交给模型 ── */
  {
    const sid = 's_flush_ab'
    loopLog = []
    const gate = deferred()
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      if (loopsOf(sid).length === 1) await gate.promise
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    const a = M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    const b = M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    if (!a.ok || !b.ok) throw new Error('插入入队失败：' + JSON.stringify([a, b]))
    gate.resolve()
    await waitQuiet(M, sid)
    const loops = loopsOf(sid)
    check('S1a', loops.length === 2, { loopCalls: loops.length })
    check('S1b', loops.length >= 2 && loops[1].lastUser.includes('A') && loops[1].lastUser.includes('B'), {
      continuationLastUser: loops[1] && loops[1].lastUser
    })
    const msgs = M.getSession(sid).messages
    const users = msgs.filter((m) => m.role === 'user')
    check(
      'S1c',
      users.length === 2 && textOf(users[1]).includes('A') && textOf(users[1]).includes('B'),
      users.map(textOf)
    )
    check('S1d', turnStartsOf(sid).length === 2, { turnStarts: turnStartsOf(sid).length })
  }

  /* ── S2：收尾同批 3 条 A/B/C → 同样只多起一轮；队列清空 ── */
  {
    const sid = 's_flush_abc'
    loopLog = []
    const gate = deferred()
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      if (loopsOf(sid).length === 1) await gate.promise
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    for (const t of ['A', 'B', 'C']) M.insertMessage({ sessionId: sid, text: t, model: MODEL }, false)
    gate.resolve()
    await waitQuiet(M, sid)
    const loops = loopsOf(sid)
    const last = loops[1] && loops[1].lastUser
    check(
      'S2a',
      loops.length === 2 && !!last && last.includes('A') && last.includes('B') && last.includes('C'),
      { loopCalls: loops.length, continuationLastUser: last }
    )
    check('S2b', M.takeInserts(sid) === null)
  }

  /* ── S3：工具边界逐条成块（8f2c6c56 契约不变） ── */
  {
    const sid = 's_boundary'
    loopLog = []
    const gate = deferred()
    let taken1 = null
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      await gate.promise
      taken1 = await args.takeInserts()
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    gate.resolve()
    await waitQuiet(M, sid)
    check(
      'S3a',
      Array.isArray(taken1) && taken1.length === 2 && taken1[0].text === 'A' && taken1[1].text === 'B',
      taken1 && taken1.map((t) => t.text)
    )
    check('S3b', loopsOf(sid).length === 1, { loopCalls: loopsOf(sid).length })
  }

  /* ── S4：跨边界时序（A 边界前、B 边界后）仍可分两次送达 ── */
  {
    const sid = 's_cross'
    loopLog = []
    const gate1 = deferred()
    const gate2 = deferred()
    let t1 = null
    let t2 = null
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      await gate1.promise
      t1 = await args.takeInserts()
      await gate2.promise
      t2 = await args.takeInserts()
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    gate1.resolve()
    // 等第一步把 A 取走（t1 赋值）后再插 B
    for (let i = 0; i < 100 && !t1; i++) await sleep(10)
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    gate2.resolve()
    await waitQuiet(M, sid)
    check('S4a', Array.isArray(t1) && t1.length === 1 && t1[0].text === 'A', t1 && t1.map((t) => t.text))
    check(
      'S4b',
      Array.isArray(t2) && t2.length === 1 && t2[0].text === 'B' && loopsOf(sid).length === 1,
      { t2: t2 && t2.map((t) => t.text), loopCalls: loopsOf(sid).length }
    )
  }

  /* ── S5：错误结束 → 合并退回，不起续轮 ── */
  {
    const sid = 's_error'
    loopLog = []
    const gate = deferred()
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      await gate.promise
      return { stopReason: 'error', errorMessage: 'boom', text: '' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    gate.resolve()
    await waitQuiet(M, sid)
    const ret = returnedOf(sid)
    check(
      'S5a',
      ret.length === 1 && ret[0].event.text.includes('A') && ret[0].event.text.includes('B') && loopsOf(sid).length === 1,
      { returned: ret.map((r) => r.event.text), loopCalls: loopsOf(sid).length }
    )
    const users = M.getSession(sid).messages.filter((m) => m.role === 'user')
    check('S5b', users.length === 1 && textOf(users[0]) === 'T0', users.map(textOf))
  }

  /* ── S6：停止（aborted 非 interrupt）→ 合并退回，不起续轮 ── */
  {
    const sid = 's_abort'
    loopLog = []
    const gate = deferred()
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      await gate.promise
      args.controller.abort()
      return { stopReason: 'aborted', text: '' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    gate.resolve()
    await waitQuiet(M, sid)
    const ret = returnedOf(sid)
    check(
      'S6a',
      ret.length === 1 && ret[0].event.text.includes('A') && ret[0].event.text.includes('B') && loopsOf(sid).length === 1,
      { returned: ret.map((r) => r.event.text), loopCalls: loopsOf(sid).length }
    )
  }

  /* ── S7：边界前送 A、收尾仍在队里的 B → 续轮只发 B（A 不重复） ── */
  {
    const sid = 's_mixed'
    loopLog = []
    const gate1 = deferred()
    const gate2 = deferred()
    let t1 = null
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      if (loopsOf(sid).length === 1) {
        await gate1.promise
        t1 = await args.takeInserts()
        await gate2.promise
      }
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false)
    gate1.resolve()
    for (let i = 0; i < 100 && !t1; i++) await sleep(10)
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false)
    gate2.resolve()
    await waitQuiet(M, sid)
    const loops = loopsOf(sid)
    const cont = loops[1] && loops[1].lastUser
    check(
      'S7a',
      Array.isArray(t1) &&
        t1.length === 1 &&
        t1[0].text === 'A' &&
        loops.length === 2 &&
        cont === 'B',
      { t1: t1 && t1.map((t) => t.text), loopCalls: loops.length, continuationLastUser: cont }
    )
  }

  /* ── S8：带 dispatchId 的同批收尾 → 全部记为已送达 ── */
  {
    const sid = 's_dispatch'
    loopLog = []
    M.memberDispatches.set(sid, [
      { toolUseId: 'tu_a', model: MODEL, delivered: false, group: 'g', task: 'A' },
      { toolUseId: 'tu_b', model: MODEL, delivered: false, group: 'g', task: 'B' }
    ])
    const gate = deferred()
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      if (loopsOf(sid).length === 1) await gate.promise
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    M.insertMessage({ sessionId: sid, text: 'A', model: MODEL }, false, 'tu_a')
    M.insertMessage({ sessionId: sid, text: 'B', model: MODEL }, false, 'tu_b')
    gate.resolve()
    await waitQuiet(M, sid)
    const delivered = M.deliveredDispatchIds(sid)
    check('S8a', delivered.has('tu_a') && delivered.has('tu_b'), [...delivered])
    M.memberDispatches.delete(sid)
  }

  /* ── S9：立即插入打断本轮（interrupt）→ 队列接着发出，不退回输入框 ── */
  {
    const sid = 's_interrupt'
    loopLog = []
    globalThis.__runAgentLoop = async (args) => {
      recordLoop(args)
      if (loopsOf(sid).length === 1) {
        await new Promise((r) => {
          if (args.controller.signal.aborted) r()
          else args.controller.signal.addEventListener('abort', r, { once: true })
        })
        return { stopReason: 'aborted', text: '' }
      }
      return { stopReason: 'end_turn', text: 'ok' }
    }
    await M.sendMessage({ sessionId: sid, text: 'T0', model: MODEL, workspaceRoot: null }, false)
    for (let i = 0; i < 100 && loopsOf(sid).length < 1; i++) await sleep(10)
    const r = M.insertMessage({ sessionId: sid, text: 'A', model: MODEL, immediate: true }, false)
    if (!r.ok) throw new Error('立即插入入队失败：' + JSON.stringify(r))
    await waitQuiet(M, sid)
    const loops = loopsOf(sid)
    const cont = loops[1] && loops[1].lastUser
    check(
      'S9a',
      loops.length === 2 && cont === 'A' && returnedOf(sid).length === 0,
      { loopCalls: loops.length, continuationLastUser: cont, returned: returnedOf(sid).length }
    )
  }

  /* ── 收尾 ── */
  console.log(`\n通过 ${passes.length} / 失败 ${fails.length}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (BREAK) {
    const want = EXPECT_RED[BREAK]
    const missed = want.filter((id) => !fails.includes(id))
    const extra = fails.filter((id) => !want.includes(id))
    if (missed.length || extra.length) {
      console.log(`反向注入 ${BREAK} 不成立：预期红但没红 ${JSON.stringify(missed)}；预期外红 ${JSON.stringify(extra)}`)
      process.exit(1)
    }
    console.log(`反向注入 ${BREAK} 成立：预期红的 ${want.length} 条都红了（${want.join(', ')}）`)
    process.exit(0)
  }
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error('判据脚本出错：', (e && e.stack) || e)
  process.exit(1)
})
