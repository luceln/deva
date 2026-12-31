#!/usr/bin/env node
/**
 * 退群后普通会话不可用回归：真实 App + 真实 RealPlusClient 帧路径（无头 Chrome）。
 *
 * 场景：会话曾加入团队，移出后回到普通会话列表（sessions 含它），旧群成员台账仍保留
 * `removed: true` 的同 id 记录。普通会话必须压过旧成员记录：走普通标题栏 / 输入框 /
 * `history` 帧，发送目标是该会话自身；继续走成员分流就会请求 `plus_member_session` 并收到
 * 「成员不存在或已被移除。」、隐藏输入框。
 *
 * 覆盖：C 冷开（列表已有普通会话） / O 已打开成员页时退群（会话变为普通） /
 * R 重连（ok 重置后 caps + members + 普通 sessions 到达）/ M 活跃成员会话仍按成员处理。
 *
 * 反向注入：
 *   --break=old-member-first  成员只按 id 匹配、忽略普通会话优先 → C1/O1/R1 必须变红。
 *   --break=old-back-guard    去掉退页守卫的「已在普通列表」条件 → E 必须变红。
 *   反向模式下「注入后确实变红」才算通过（退出码 0），仍全绿才算失败（退出码 1）。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const root = path.resolve(__dirname, '../../../../..')
const esbuild = require(path.join(root, 'node_modules/esbuild'))
const puppeteer = require(path.join(root, 'node_modules/puppeteer'))
const { launchQaBrowser } = require(path.join(root, '.deva/qa/lib/qa-browser.cjs'))

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAKS = {
  'old-member-first': { anchor: 'return sessions.has(sid) ? undefined : plus.members.find((m) => m.id === sid)', to: 'return plus.members.find((m) => m.id === sid)', expect: ['C1', 'O1', 'R1'] },
  'old-back-guard': {
    anchor: 'if (plus?.membersLoaded && topSid && !sessions.has(topSid) && knownMember.current === topSid && !plus.members.some((m) => m.id === topSid)) back()',
    to: 'if (plus?.membersLoaded && topSid && knownMember.current === topSid && !plus.members.some((m) => m.id === topSid)) back()',
    expect: ['E1']
  }
}
if (BREAK && !BREAKS[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  process.exit(1)
}

const entry = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../mobile/App'
import { createMockBridge } from './plus-bridge'

const sent = []
let membersState = []
window.__sent = sent
window.__setMembers = (list) => { membersState = list }
let events = null
let seq = 0

const link = {
  ready: true,
  start() { events && events.onPhase({ kind: 'ready' }) },
  stop() {},
  send(f) {
    sent.push({ at: Date.now(), frame: f })
    if (!events) return false
    if (f.t === 'history') {
      events.onFrame({
        t: 'history', sid: f.sid,
        messages: f.sid === 'sess_old' ? [{ id: '101', role: 'assistant', parts: [{ k: 'text', text: '普通历史内容' }] }] : [],
        start: 0, end: 1, total: 1
      })
    } else if (f.t === 'plus_member_session') {
      const m = membersState.find((x) => x.id === f.memberId)
      if (!m || m.removed) events.onFrame({ t: 'err', code: 'gone', message: '成员不存在或已被移除。' })
      else events.onFrame({
        t: 'plus_member_history', memberId: f.memberId,
        messages: [{ id: '201', role: 'assistant', parts: [{ k: 'text', text: '成员历史内容' }] }],
        start: 0, end: 1, total: 1
      })
    }
    return true
  },
  history(sid) { this.send({ t: 'history', sid }) },
  refresh() {},
  async models() { return [] },
  async setPush() { return { ok: true, message: '' } },
  async result() { return { ok: true, message: '' } },
  async upload(_b, _n, onProgress) { onProgress(1); return { uid: 'u-' + (++seq) } },
  async sendText(sid, text, files) { sent.push({ at: Date.now(), frame: { t: 'send', sid, text, cid: 'c' + (++seq), ...(files && files.length ? { files } : {}) } }); return { ok: true } },
  stopTurn() {},
  createSession() { return null }
}

const mock = {
  deskId: 'qa-desk', computer: '测试电脑', desks: [],
  createLink(_d, _a, ev) { events = ev; return link },
  subscribe() { return () => {} },
  setToast() {},
}
window.__emit = (f) => { events && events.onFrame(f) }

createRoot(document.getElementById('root')).render(<App bridge={createMockBridge(mock)} />)
`

const OLD = {
  id: 'sess_old', title: '老会话', personaId: 'general', createdAt: 1, updatedAt: 100, preview: '',
  busy: false, waiting: false, kind: 'chat', members: []
}
const GROUP = {
  id: 'g_main', title: '旧团队群', personaId: 'general', createdAt: 1, updatedAt: 100, preview: '',
  busy: false, waiting: false, kind: 'chat', members: [{ id: 'm_backend', name: '后端' }]
}
const MEMBER_ACTIVE = {
  id: 'sess_old', parentSid: 'g_main', parentName: '旧团队群', name: '成员会话',
  origin: 'created', personaId: 'general', runtime: { state: 'idle' }
}
const MEMBER_REMOVED = { ...MEMBER_ACTIVE, removed: true }
const caps = { t: 'plus_caps', v: 1, features: ['board', 'members', 'requests', 'display', 'update', 'preview'] }

async function main() {
  const stubCss = {
    name: 'stub-css',
    setup(b) {
      b.onResolve({ filter: /\.css$/ }, (a) => ({ path: a.path, namespace: 'stub-css' }))
      b.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
    }
  }
  // 反向注入：按选中的锚点精确替换一次（命中次数必须正好 1）。
  let breakHits = 0
  const breakPlugin = {
    name: 'break-removed-top-session',
    setup(b) {
      if (!BREAK) return
      const { anchor, to } = BREAKS[BREAK]
      b.onLoad({ filter: /plus-bridge\.tsx$/ }, (a) => {
        const src = fs.readFileSync(a.path, 'utf8')
        const hits = src.split(anchor).length - 1
        if (hits !== 1) throw new Error(`break ${BREAK} 锚点命中 ${hits} 次（应为 1）`)
        breakHits++
        return { contents: src.replace(anchor, to), loader: 'tsx' }
      })
    }
  }
  const out = path.join(root, 'out/qa-removed-top-session-bundle.js')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  await esbuild.build({
    stdin: { contents: entry, resolveDir: path.resolve(__dirname, '..'), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [breakPlugin, stubCss], logLevel: 'error', outfile: out
  }).then((r) => fs.writeFileSync(out, r.outputFiles[0].text))

  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/bundle.js"></script>`
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.setHeader('content-type', 'text/javascript')
      res.end(fs.readFileSync(out))
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end(html)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const BASE = `http://127.0.0.1:${server.address().port}/`
  let browser
  let passed = 0
  let failed = 0
  const failedIds = []
  const check = (label, cond, detail) => {
    if (cond) { passed++; console.log(`  PASS ${label}`) }
    else { failed++; failedIds.push(label); console.log(`  FAIL ${label}${detail !== undefined ? ` :: ${detail}` : ''}`) }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'removed-top-session',
      executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      args: ['--no-sandbox'],
      viewport: { width: 390, height: 844 }
    })

    const emit = (page, f) => page.evaluate((x) => window.__emit(x), f)
    const state = (page) => page.evaluate(() => ({
      memberHead: !!document.querySelector('.mx-memberhead'),
      title: (document.querySelector('.tb__title') || {}).textContent || '',
      composer: !!document.querySelector('.cmp__box'),
      input: !!document.querySelector('.cmp__input'),
      body: document.body.innerText,
      toastText: (document.querySelector('.toasts') || {}).innerText || '',
      sent: window.__sent.map((x) => x.frame)
    }))
    const hasFrame = (sent, t, sid) => sent.some((f) => f.t === t && (!sid || f.sid === sid || f.memberId === sid))
    const noMemberError = (st) => !st.toastText.includes('成员不存在') && !st.body.includes('成员不存在或已被移除')
    // 等待标题
    const pageTitle = async (page, title) => page.waitForFunction(
      (t) => ((document.querySelector('.tb__title') || {}).textContent || '') === t, { timeout: 4000 }, title
    )
    const sendMsg = async (page, text) => {
      if (!(await page.$('.cmp__input'))) return false
      await page.type('.cmp__input', text)
      await page.click('.cmp__go')
      await sleep(300)
      return true
    }

    // ── C 冷开：退群后列表已有普通会话，旧群仍留 removed 成员记录；从首页点开它 ──────
    {
      const page = await browser.newPage()
      const errs = []
      page.on('pageerror', (e) => errs.push(e.message))
      await page.goto(BASE)
      await page.waitForFunction(() => typeof window.__emit === 'function')
      await emit(page, {
        t: 'ok', v: 1, desk: { id: 'qa-desk', computer: '测试电脑' }, device: { id: 'dev-1', name: '手机' },
        sessions: [OLD], prompts: [], vapid: null
      })
      await emit(page, { t: 'personas', list: [] })
      await emit(page, caps)
      await page.evaluate((m) => window.__setMembers(m), [MEMBER_REMOVED])
      await emit(page, { t: 'plus_members', rev: 1, members: [MEMBER_REMOVED] })
      await page.waitForSelector('.row__title', { timeout: 4000 })
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('.row__title')].find((e) => e.textContent === '老会话')
        if (!row) throw new Error('首页找不到旧会话')
        row.closest('button, a, .row')?.click() ?? row.click()
      })
      await sleep(600)
      const st = await state(page)
      check('C1 退群后普通会话不显示成员标题栏', !st.memberHead, JSON.stringify({ title: st.title, memberHead: st.memberHead }))
      check('C2 标题为原普通会话', st.title === '老会话', st.title)
      check('C3 输入框可见可输入', st.composer && st.input)
      check('C4 不再请求成员历史', !hasFrame(st.sent, 'plus_member_session', 'sess_old'), JSON.stringify(st.sent.map((f) => f.t)))
      check('C5 走普通 history 帧', hasFrame(st.sent, 'history', 'sess_old'))
      check('C6 显示普通会话历史', st.body.includes('普通历史内容'))
      check('C7 没有成员不存在提示', noMemberError(st), JSON.stringify(st.toastText))
      await sendMsg(page, '普通消息')
      const after = await state(page)
      const send = after.sent.find((f) => f.t === 'send')
      check('C8 发送目标是原普通会话自身', !!send && send.sid === 'sess_old' && send.text === '普通消息', JSON.stringify(send))
      check('C 无 pageerror', errs.length === 0, errs.join(' | '))
      await page.close().catch(() => {})
    }

    // ── O 已打开页面：先是活跃成员会话，退群后变普通会话，仍停留在该页 ──────────
    {
      const page = await browser.newPage()
      const errs = []
      page.on('pageerror', (e) => errs.push(e.message))
      await page.goto(BASE + '#o=qa-desk.g_main')
      await page.waitForFunction(() => typeof window.__emit === 'function')
      await emit(page, {
        t: 'ok', v: 1, desk: { id: 'qa-desk', computer: '测试电脑' }, device: { id: 'dev-1', name: '手机' },
        sessions: [GROUP], prompts: [], vapid: null
      })
      await emit(page, { t: 'personas', list: [] })
      await emit(page, caps)
      await page.evaluate((m) => window.__setMembers(m), [MEMBER_ACTIVE])
      await emit(page, { t: 'plus_members', rev: 1, members: [MEMBER_ACTIVE] })
      await page.waitForSelector('.mx-members__pill', { timeout: 4000 })
      await page.click('.mx-members__pill')
      await page.waitForSelector('.mx-members__row', { timeout: 4000 })
      await page.click('.mx-members__row')
      await page.waitForSelector('.mx-memberhead', { timeout: 4000 })
      await page.waitForFunction(() => document.body.innerText.includes('成员历史内容'), { timeout: 4000 })
      const active = await state(page)
      check('M1 活跃成员会话仍走成员标题栏与成员历史', active.memberHead && hasFrame(active.sent, 'plus_member_session', 'sess_old') && active.body.includes('成员历史内容'))
      const beforeCount = active.sent.filter((f) => f.t === 'history' && f.sid === 'sess_old').length
      // 退群：普通会话回到 sessions，旧成员台账更新为 removed（该条仍留在快照里）。
      await page.evaluate((m) => window.__setMembers(m), [MEMBER_REMOVED])
      await emit(page, { t: 'sessions', list: [GROUP, OLD] })
      await emit(page, { t: 'plus_members', rev: 2, members: [MEMBER_REMOVED] })
      await pageTitle(page, '老会话').catch(() => {})
      await sleep(500)
      const st = await state(page)
      check('O1 已打开旧页面时退群：成员标题栏消失', !st.memberHead, JSON.stringify({ title: st.title, memberHead: st.memberHead }))
      check('O2 切回原普通会话标题', st.title === '老会话', st.title)
      check('O3 输入框恢复', st.composer && st.input)
      check('O4 身份切换后重新拉普通 history', st.sent.filter((f) => f.t === 'history' && f.sid === 'sess_old').length > beforeCount)
      check('O5 显示普通会话历史', st.body.includes('普通历史内容'))
      check('O6 没有成员不存在提示', noMemberError(st), JSON.stringify(st.toastText))
      await sendMsg(page, '退群后的消息')
      const after = await state(page)
      const send = after.sent.filter((f) => f.t === 'send').pop()
      check('O7 发送目标是原普通会话自身', !!send && send.sid === 'sess_old' && send.text === '退群后的消息', JSON.stringify(send))

      // ── R 重连：ok 重置 plus，caps + members + 普通 sessions 重新到达 ─────────
      const beforeReconnect = after.sent.length
      await emit(page, {
        t: 'ok', v: 1, desk: { id: 'qa-desk', computer: '测试电脑' }, device: { id: 'dev-1', name: '手机' },
        sessions: [GROUP, OLD], prompts: [], vapid: null
      })
      await sleep(120)
      await emit(page, caps)
      await sleep(120)
      await emit(page, { t: 'plus_members', rev: 3, members: [MEMBER_REMOVED] })
      await sleep(500)
      const rc = await state(page)
      const newFrames = rc.sent.slice(beforeReconnect)
      check('R1 重连后仍是普通会话页', !rc.memberHead && rc.title === '老会话', JSON.stringify({ title: rc.title, memberHead: rc.memberHead }))
      check('R2 重连后输入框仍在', rc.composer && rc.input)
      check('R3 重连后不再请求旧成员历史', !newFrames.some((f) => f.t === 'plus_member_session' && f.memberId === 'sess_old'), JSON.stringify(newFrames.map((f) => f.t)))
      check('R4 重连后没有成员不存在提示', noMemberError(rc), JSON.stringify(rc.toastText))
      await sendMsg(page, '重连后的消息')
      const afterRc = await state(page)
      const sendRc = afterRc.sent.filter((f) => f.t === 'send').pop()
      check('R5 重连后发送目标仍是普通会话', !!sendRc && sendRc.sid === 'sess_old' && sendRc.text === '重连后的消息', JSON.stringify(sendRc))

      // ── E 旧群台账把该条记录整条删掉（plus_members 已无同 id）：不能误判成员消失退回上一页 ──
      await page.evaluate((m) => window.__setMembers(m), [])
      await emit(page, { t: 'plus_members', rev: 4, members: [] })
      await sleep(400)
      const ev = await state(page)
      check('E1 台账已无该成员记录：仍停在普通会话', !ev.memberHead && ev.title === '老会话', JSON.stringify({ title: ev.title, memberHead: ev.memberHead }))
      check('E2 台账已清仍可输入', ev.composer && ev.input)
      check('O/R/E 无 pageerror', errs.length === 0, errs.join(' | '))
      await page.close().catch(() => {})
    }
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.close()
  }
  console.log(`\n共 ${passed} PASS / ${failed} FAIL`)
  if (BREAK) {
    const expect = BREAKS[BREAK].expect
    const hit = expect.every((id) => failedIds.some((l) => l.startsWith(id + ' ')))
    const redIds = failedIds.map((l) => l.split(' ')[0])
    console.log(hit ? `[反向通过] ${BREAK} 注入让 ${expect.join('/')} 变红（实际红：${redIds.join('/')}）` : `[反向失败] ${BREAK} 注入后未全部变红（期望 ${expect.join('/')}，实际红：${redIds.join('/') || '无'}）`)
    process.exitCode = hit && breakHits === 1 ? 0 : 1
    return
  }
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch((e) => { console.error(e); process.exit(1) })
