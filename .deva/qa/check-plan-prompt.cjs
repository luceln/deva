#!/usr/bin/env node
/**
 * 判据：#143 手机端 plan 方案审批卡——pendingPlan 补建 track 与归属匹配。
 *
 * ## 守什么
 *
 *  1. 归属三态：成员会话产生的 plan 归主对话 id；主对话自己的 plan 归自身；父会话不存在的
 *     孤儿成员 plan 归成员会话自身。
 *  2. 补发路径：`attachOpenPrompts` 在内存 `prompts` 没有该 plan 的 track 时，先扫
 *     `pendingPlan` 建 `kind:'plan'` 的 PromptView，再由主对话与成员会话两条路径补发给设备。
 *  3. 去重：pendingPlan 仍在、track 已有该 key 时，重复调用不重复建 track / 不新增渲染条目。
 *  4. 接线：`pendingPlan` 带 plan 文本与 toolUseId，`reviewPlan` 创建时写入、exit_plan 调用传 tc.id。
 *  5. 反向注入（`--break=`）：改回原始 sessionId 相等、去掉 pendingPlan 扫描、去掉 key 去重，
 *     对应断言必须变红。
 *
 * 用法：`node .deva/qa/check-plan-prompt.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plan-prompt')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plan-prompt-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] } }, null, 2)
)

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))
const eq = (n, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 反向注入 ───────────────────────────────────────────────────────────────── */

const BREAKS = {
  'raw-session-only': [
    'views',
    [
      [
        '  return view.sessionId === sessionId || promptOwnerSid(view) === sessionId',
        '  return view.sessionId === sessionId'
      ]
    ]
  ],
  'no-pending-scan': ['hub', [['  ensurePendingPlanPrompts(sessionId)\n', '']]],
  'no-key-dedupe': ['hub', [['    if (prompts.has(key)) continue\n', '']]]
}

/* ── 构建 bundle（真 views / hub / chat-state / chat-bus / chat-store） ─────── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as V from ${JSON.stringify(path.join(WEB, 'views.ts'))}`,
      `export * as H from ${JSON.stringify(path.join(SVC, 'remote', 'hub.ts'))}`,
      `export * as CS from ${JSON.stringify(path.join(SVC, 'chat-state.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as rs from ${JSON.stringify(path.join(SVC, 'remote', 'store.ts'))}`,
      `export * as bus from ${JSON.stringify(path.join(SVC, 'chat-bus.ts'))}`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const hit = BREAKS[BREAK]
    if (!hit) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    const [which, edits] = hit
    const re = which === 'views' ? /remote[\\/]web[\\/]views\.ts$/ : /remote[\\/]hub\.ts$/
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: re }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of edits) {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 70)}`)
            src = src.replace(from, to)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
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
    plugins
  })
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const M = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  return M
}

/* ── 静态：接线 ─────────────────────────────────────────────────────────────── */

/** 按花括号配平切出一段代码（从 needle 处第一个 `{` 起），避免用无锚点的超长跨行正则。 */
function sliceBraced(src, needle) {
  const i = src.indexOf(needle)
  if (i < 0) return ''
  let depth = 0
  let started = false
  for (let j = i; j < src.length; j++) {
    const ch = src[j]
    if (ch === '{') {
      depth++
      started = true
    } else if (ch === '}') {
      depth--
      if (started && depth === 0) return src.slice(i, j + 1)
    }
  }
  return src.slice(i)
}

function statics() {
  const state = stripComments(fs.readFileSync(path.join(SVC, 'chat-state.ts'), 'utf8'))
  const loop = stripComments(fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8'))
  const hub = stripComments(fs.readFileSync(path.join(SVC, 'remote', 'hub.ts'), 'utf8'))

  const block = state.slice(state.indexOf('export const pendingPlan'), state.indexOf('export const pendingAskMain'))
  yes('P0a pendingPlan 条目带 plan 文本与 toolUseId', /plan:\s*string/.test(block) && /toolUseId:\s*string/.test(block))
  const reviewPlanFn = sliceBraced(loop, 'function reviewPlan(')
  const planSetCall = sliceBraced(reviewPlanFn, 'pendingPlan.set(key,')
  yes(
    'P0b reviewPlan 接收 toolUseId 并把 plan、toolUseId 写入 pendingPlan',
    /toolUseId:\s*string/.test(reviewPlanFn) &&
      planSetCall.length > 0 &&
      /\bplan\b/.test(planSetCall) &&
      /\btoolUseId\b/.test(planSetCall)
  )
  yes('P0c exit_plan 调用 reviewPlan 时传 tc.id', /reviewPlan\(turnId,\s*sessionId,\s*plan,\s*tc\.id\)/.test(loop))
  yes('P0d hub 从 pendingPlan 补建缺失的 plan track', /for \(const \[key, p\] of pendingPlan\)/.test(hub) && /kind:\s*'plan'/.test(hub))
  const attachFn = sliceBraced(hub, 'export function attachOpenPrompts(')
  yes(
    'P0e attachOpenPrompts 先补建 pending plan 再遍历补发',
    attachFn.indexOf('ensurePendingPlanPrompts(sessionId)') >= 0 &&
      attachFn.indexOf('ensurePendingPlanPrompts(sessionId)') < attachFn.indexOf('for (const p of prompts.values())')
  )
}

/* ── 动态：真模块跑归属、pendingPlan 补建与去重 ────────────────────────────── */

async function main() {
  console.log(`# 手机端 plan 方案审批卡补发与归属判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const B = await build()
  const V = B.V
  const H = B.H
  const store = B.store
  const rs = B.rs
  const pendingPlan = B.CS.pendingPlan

  /* 夹具：主对话 / 成员会话 / 父会话不存在的孤儿成员。真 chat-store，只进内存缓存。 */
  const mainS = store.ensureSession('qa_main')
  mainS.title = '主对话'
  const memberS = store.ensureSession('qa_member')
  memberS.title = '成员甲'
  memberS.parentId = 'qa_main'
  const orphanS = store.ensureSession('qa_orphan')
  orphanS.title = '孤儿成员'
  orphanS.parentId = 'qa_missing'

  const plan = (key, sessionId, text) => ({
    kind: 'plan',
    key,
    sessionId,
    sessionTitle: '',
    plan: text,
    state: 'open'
  })
  const memberPlan = plan('member-plan', 'qa_member', '成员计划正文')
  const mainPlan = plan('main-plan', 'qa_main', '主计划正文')
  const orphanPlan = plan('orphan-plan', 'qa_orphan', '孤儿计划正文')

  /* 1. 归属三态（纯函数） */
  eq('P1 成员 plan 归主对话 id', V.promptOwnerSid(memberPlan), 'qa_main')
  yes('P2 成员 plan 属于主对话（主对话路径能补发）', V.promptBelongsToSession(memberPlan, 'qa_main'))
  yes('P3 成员 plan 也属于成员会话自身（只打开成员页能补发）', V.promptBelongsToSession(memberPlan, 'qa_member'))
  yes('P4 成员 plan 不属于无关会话', !V.promptBelongsToSession(memberPlan, 'qa_other'))
  eq('P5 主对话自己的 plan 归自身', V.promptOwnerSid(mainPlan), 'qa_main')
  yes('P6 主对话自己的 plan 不属于成员会话', !V.promptBelongsToSession(mainPlan, 'qa_member'))
  eq('P7 孤儿成员 plan 归成员会话自身', V.promptOwnerSid(orphanPlan), 'qa_orphan')
  yes('P8 孤儿成员 plan 不落到不存在的父会话 id', !V.promptBelongsToSession(orphanPlan, 'qa_missing'))

  /* 2. pendingPlan 里有待决 plan，但 hub 内存 prompts 还没有 track */
  const calls = []
  const fake = {
    id: 'qa-web',
    platform: 'web',
    minUpdateMs: 0,
    pageChars: 20000,
    async start(host) {
      host.onState('connected')
    },
    async stop() {},
    async renderTurn() {
      return undefined
    },
    async renderPrompt(chat, view) {
      calls.push({ chat: chat.chatId, view })
      return undefined
    },
    async sendNotice() {
      return undefined
    },
    async sendReply() {
      return undefined
    },
    async startTyping() {},
    async stopTyping() {},
    async deleteMessage() {},
    async openDirect() {
      return undefined
    }
  }

  rs.addBot({
    id: 'qa-web',
    platform: 'web',
    name: 'QA 手机',
    enabled: true,
    createdAt: 1,
    replyMode: 'stream',
    // 只让主对话落在回复范围内：成员会话路径会靠 attachOpenPrompts 单聊补发，便于区分两条路径。
    scope: { mode: 'sessions', personas: [], sessions: ['qa_main'] },
    users: [{ id: 'u1', chatId: 'dev1', pairedAt: 1 }],
    bindings: {},
    settings: {}
  })
  await H.startChannel(fake)
  H.initHub()

  pendingPlan.set('member-plan', {
    resolve: () => {},
    turnId: 't-member',
    sessionId: 'qa_member',
    plan: '成员计划正文',
    toolUseId: 'tc-member'
  })
  pendingPlan.set('main-plan', {
    resolve: () => {},
    turnId: 't-main',
    sessionId: 'qa_main',
    plan: '主计划正文',
    toolUseId: 'tc-main'
  })
  pendingPlan.set('orphan-plan', {
    resolve: () => {},
    turnId: 't-orphan',
    sessionId: 'qa_orphan',
    plan: '孤儿计划正文',
    toolUseId: 'tc-orphan'
  })

  /* 3. 打开主对话：现场补建成员 plan 与主对话自己的 plan */
  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev1' }, 'qa_main')
  await sleep(20)
  const mainKeys = calls.filter((c) => c.chat === 'dev1').map((c) => c.view.key).sort()
  eq('P9 打开主对话补发成员 plan 与自身 plan', mainKeys, ['main-plan', 'member-plan'])
  yes('P10 打开主对话不混入孤儿 plan', !calls.some((c) => c.view.key === 'orphan-plan'), calls.map((c) => c.view.key).join(','))
  const memberCall = calls.find((c) => c.view.key === 'member-plan')
  eq(
    'P11 补建的成员 plan 卡内容与归属正确',
    memberCall
      ? {
          kind: memberCall.view.kind,
          sessionId: memberCall.view.sessionId,
          sessionTitle: memberCall.view.sessionTitle,
          plan: memberCall.view.plan,
          state: memberCall.view.state
        }
      : null,
    { kind: 'plan', sessionId: 'qa_member', sessionTitle: '成员甲', plan: '成员计划正文', state: 'open' }
  )

  /* 4. 重复补发同一张已补建的卡不新增条目 */
  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev1' }, 'qa_main')
  await sleep(20)
  eq('P12 重复补发不重建 track、不新增渲染条目', calls.length, 0)

  /* 5. 打开成员会话（只打开成员页、没打开主对话）：主对话的 track 已存在，成员自己的 plan 可补发 */
  rs.updateChannelConfig('qa-web', (c) => ({
    ...c,
    users: [
      { id: 'u1', chatId: 'dev1', pairedAt: 1 },
      { id: 'u2', chatId: 'dev2', pairedAt: 1 }
    ]
  }))
  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev2' }, 'qa_member')
  await sleep(20)
  yes(
    'P13 打开成员会话补发成员自己的 plan',
    calls.some((c) => c.chat === 'dev2' && c.view.key === 'member-plan'),
    calls.map((c) => `${c.chat}|${c.view.key}`)
  )
  eq('P14 打开成员会话不混入主对话自己的 plan', calls.some((c) => c.view.key === 'main-plan'), false)
  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev2' }, 'qa_member')
  await sleep(20)
  eq('P15 成员路径重复补发不新增条目', calls.length, 0)

  /* 6. 孤儿成员：父会话不存在，仍归成员会话自身，打开它可补发 */
  rs.updateChannelConfig('qa-web', (c) => ({
    ...c,
    users: [
      { id: 'u1', chatId: 'dev1', pairedAt: 1 },
      { id: 'u2', chatId: 'dev2', pairedAt: 1 },
      { id: 'u3', chatId: 'dev3', pairedAt: 1 }
    ]
  }))
  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev3' }, 'qa_orphan')
  await sleep(20)
  eq('P16 孤儿成员页面补发孤儿自己的 plan', calls.map((c) => `${c.chat}|${c.view.key}`), ['dev3|orphan-plan'])

  console.log(`\n${pass} 通过 / ${fail} 失败`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响判据结论 */
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
