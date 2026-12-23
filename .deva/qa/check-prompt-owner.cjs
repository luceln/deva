#!/usr/bin/env node
/**
 * 判据：#143 手机端审批卡（ask_user 交互卡）主进程侧的归属匹配与补发。
 *
 * ## 守什么
 *
 *  1. **归属口径**：成员会话产生的 ask 卡归它的主对话；主对话自己产生的卡仍归自身；父会话不存在的
 *     孤儿成员卡归成员会话自身，不落到不存在的父会话 id。
 *  2. **补发匹配**：`attachOpenPrompts` 用 `promptBelongsToSession` 而不是原始 sessionId 相等——
 *     打开主对话能补发成员来源的卡；打开成员会话也能补发它自己的卡（只打开成员页、没打开主对话时）。
 *  3. **去重**：同一张卡对同一个私聊重复补发不新增条目（posts 的去重键不变）。
 *  4. **回归**：`promptMember` 仍把成员卡映射到主对话（桌面 MemberAsks 的展示依据），主对话自己的卡不映射。
 *  5. **反向注入**（`--break=`）：把匹配改回原始 sessionId 相等、或去掉 posts 去重，至少一条断言变红。
 *
 * 用法：`node .deva/qa/check-prompt-owner.cjs [--break=<name>]`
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
const OUT = path.join(QA, 'dist', 'prompt-owner')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-prompt-owner-'))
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
  'attach-no-dedupe': [
    'hub',
    [
      [
        '    if (promptBelongsToSession(p.view, sessionId) && !p.posts.some((x) => chatKey(x.chat) === chatKey(chat))) {',
        '    if (promptBelongsToSession(p.view, sessionId)) {'
      ]
    ]
  ]
}

/* ── 构建 bundle（真 views / hub / chat-store，不桩业务模块） ─────────────────── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as V from ${JSON.stringify(path.join(WEB, 'views.ts'))}`,
      `export * as H from ${JSON.stringify(path.join(SVC, 'remote', 'hub.ts'))}`,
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

/* ── 静态：接线与旧匹配是否还在 ─────────────────────────────────────────────── */

function statics() {
  const views = stripComments(fs.readFileSync(path.join(WEB, 'views.ts'), 'utf8'))
  const hub = stripComments(fs.readFileSync(path.join(SVC, 'remote', 'hub.ts'), 'utf8'))
  const adapter = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))

  yes('A1 views 导出 promptBelongsToSession 与 promptOwnerSid', /export function promptBelongsToSession\(/.test(views) && /export function promptOwnerSid\(/.test(views))
  yes('A2 hub.attachOpenPrompts 用归属纯函数匹配', /promptBelongsToSession\(p\.view, sessionId\)/.test(hub))
  yes('A3 hub 不再用原始 sessionId 相等匹配补发', !/p\.sessionId === sessionId && !p\.posts\.some/.test(hub))
  yes('A4 history 打开主对话时仍补发', /if \(conn\.device\) attachOpenPrompts\(\{ channel: this\.id, chatId: conn\.device \}, sid\)/.test(adapter))
  const memberCase = adapter.slice(adapter.indexOf("case 'plus_member_session':"), adapter.indexOf("case 'plus_resolve_req':"))
  yes('A5 plus_member_session 打开成员会话时也补发', /attachOpenPrompts\(\{ channel: this\.id, chatId: conn\.device \}, f\.memberId\)/.test(memberCase))
  yes('A6 成员路径只在最新页（无 before）补发', /typeof f\.before !== 'number'/.test(memberCase))
}

/* ── 动态：真模块跑归属、补发与去重 ─────────────────────────────────────────── */

async function main() {
  console.log(`# 手机端审批卡主进程补发与归属判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const B = await build()
  const V = B.V
  const H = B.H
  const store = B.store
  const rs = B.rs

  /* 夹具：主对话 / 成员会话 / 父会话不存在的孤儿成员。真 chat-store，只进内存缓存。 */
  const mainS = store.ensureSession('qa_main')
  mainS.title = '主对话'
  const memberS = store.ensureSession('qa_member')
  memberS.title = '成员甲'
  memberS.parentId = 'qa_main'
  const orphanS = store.ensureSession('qa_orphan')
  orphanS.title = '孤儿成员'
  orphanS.parentId = 'qa_missing'

  const ask = (key, sessionId) => ({ kind: 'ask', key, sessionId, sessionTitle: '', questions: [], state: 'open' })
  const memberAsk = ask('member-ask', 'qa_member')
  const mainAsk = ask('main-ask', 'qa_main')
  const orphanAsk = ask('orphan-ask', 'qa_orphan')

  /* 1. 归属口径（纯函数） */
  eq('B1 成员卡归主对话 id', V.promptOwnerSid(memberAsk), 'qa_main')
  yes('B2 成员卡同时属于主对话（主对话路径能补发）', V.promptBelongsToSession(memberAsk, 'qa_main'))
  yes('B3 成员卡也属于成员会话自身（只打开成员页能补发）', V.promptBelongsToSession(memberAsk, 'qa_member'))
  yes('B4 成员卡不属于无关会话', !V.promptBelongsToSession(memberAsk, 'qa_other'))
  eq('B5 主对话自己的卡归自身', V.promptOwnerSid(mainAsk), 'qa_main')
  yes('B6 主对话卡不属于成员会话', !V.promptBelongsToSession(mainAsk, 'qa_member'))
  eq('B7 孤儿成员卡归成员会话自身', V.promptOwnerSid(orphanAsk), 'qa_orphan')
  yes('B8 孤儿成员卡不落到不存在的父会话 id', !V.promptBelongsToSession(orphanAsk, 'qa_missing'))

  /* 2. 回归：promptMember 的成员卡映射不变（桌面 MemberAsks 依据） */
  eq('B9 promptMember 仍把成员卡映射到主对话', V.promptMember(memberAsk), {
    sid: 'qa_main',
    name: '成员甲',
    id: 'qa_member'
  })
  eq('B10 promptMember 不映射主对话自己的卡', V.promptMember(mainAsk), undefined)
  eq('B11 promptMember 对孤儿成员仍返回 undefined（走普通展示）', V.promptMember(orphanAsk), undefined)

  /* 3. 补发路径：先用没有 chatId 的配置造卡，再加两台“手机”分别打开主对话 / 成员会话 */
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
      calls.push(`${chat.chatId}|${view.key}`)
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
    scope: { mode: 'all', personas: [], sessions: [] },
    users: [],
    bindings: {},
    settings: {}
  })
  await H.startChannel(fake)
  H.initHub()

  B.bus.publishChatEvent({
    turnId: 't-member',
    sessionId: 'qa_member',
    event: { type: 'ask_user', key: 'member-ask', questions: [{ question: '允许执行吗？', options: ['允许', '拒绝'] }] }
  })
  B.bus.publishChatEvent({
    turnId: 't-main',
    sessionId: 'qa_main',
    event: { type: 'ask_user', key: 'main-ask', questions: [{ question: '主对话确认？', options: ['确认', '取消'] }] }
  })
  await sleep(10)

  rs.updateChannelConfig('qa-web', (c) => ({
    ...c,
    users: [
      { id: 'u1', chatId: 'dev1', pairedAt: 1 },
      { id: 'u2', chatId: 'dev2', pairedAt: 1 }
    ]
  }))

  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev1' }, 'qa_main')
  await sleep(20)
  yes('B12 打开主对话补发成员来源的卡', calls.includes('dev1|member-ask'), calls.join(','))
  yes('B13 打开主对话也补发主对话自己的卡', calls.includes('dev1|main-ask'), calls.join(','))

  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev2' }, 'qa_member')
  await sleep(20)
  yes('B14 打开成员会话补发成员自己的卡', calls.includes('dev2|member-ask'), calls.join(','))
  yes('B15 打开成员会话不会混入主对话自己的卡', !calls.includes('dev2|main-ask'), calls.join(','))

  calls.length = 0
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev1' }, 'qa_main')
  H.attachOpenPrompts({ channel: 'qa-web', chatId: 'dev2' }, 'qa_member')
  await sleep(20)
  yes('B16 重复补发同一张卡不产生新条目（posts 去重键不变）', calls.length === 0, `新增渲染=${calls.join(',') || '0'}`)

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
