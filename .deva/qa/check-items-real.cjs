#!/usr/bin/env node
/*
 * #76 最近事项：**真机（Electron dev + CDP 9500）** 界面判据。
 *
 * 为什么要有它：`.deva/qa/check-items-ui.cjs` 跑的是 dev-mock 假桥（浏览器里的组件树）；
 * 这条跑在真的 Electron 进程上，走真主进程 `items:overview`（读真 board.json 的卡）、
 * 真 preload、真 store 事件流。两者互不替代。
 *
 * ## 两种模式
 *
 * 1) `node .deva/qa/check-items-real.cjs empty`
 *    对着**当前正在跑、且最近 7 天确实没有活动**的实例（默认真实数据目录）。只读：断言入口无徽标、
 *    点开面板出空态、无段头、无模型入口，再点返回恢复入口行。不写任何数据。
 *
 * 2) `node .deva/qa/check-items-real.cjs seeded`
 *    对着一个用**隔离 DEVA_HOME** 起、且磁盘上有夹具数据的实例。夹具与启动方式：
 *
 *      node .deva/qa/items76-fixture.cjs .deva/qa/dist/items76-home     # 写 25 张卡的 board.json + 指向 mock 的 config.json
 *      # 停掉原 dev 实例，再用隔离 DEVA_HOME 起一份（Windows 隐藏窗口）：
 *      #   $env:DEVA_HOME='E:\deva\.deva\qa\dist\items76-home'
 *      #   Start-Process 'C:\nvm4w\nodejs\pnpm.cmd' -ArgumentList 'dev','--','--remote-debugging-port=9500' -WorkingDirectory 'E:\deva' -WindowStyle Hidden
 *      node .deva/qa/check-items-real.cjs seeded
 *
 *    夹具里的卡带 `qa76-` 前缀，时间相对生成时刻（所以跑之前要现生成一份）；这条模式会真的往
 *    隔离看板写一张新卡（`QA-76 回合结束刷新卡`）并建/删一个 `qa76-items-turn-*` 会话，只动隔离 home。
 *    脚本自己在 127.0.0.1:18176 起一个极简 OpenAI 兼容 mock 上游（夹具 config.json 指的就是它），
 *    让「回合在跑 → 回合结束」在真机上发生。覆盖：
 *      S   入口徽标 = 15（正在做条数）/ 面板打开 / 三段头计数 / 三组顺序 / 行内 tag 与天数 /
 *          默认折叠（正在做开，其余收）/ 无模型入口与摘要占位 / 无横向溢出
 *      T   准备做展开：先 5 条 + 「还有 4 条」（按创建天数倒序）→ 点开 9 条全出 → 再收起 → 0；
 *          已完成展开 1 条（已结项）→ 再收起
 *      L   长列表：`.cf-items` 是唯一滚动容器、段内无嵌套滚动 / max-height；滚到 300px 时
 *          正在做段头吸顶（sticky 贴容器顶）；滚动不改折叠
 *      R   回合：面板开着时发一个真回合（本地 mock 上游、约 2 秒流）→ 重开面板看「在跑」行
 *          （正在做 16 = 15 卡 + 1 在跑会话）；在跑期间新造一张卡 → 面板不自己变（仍 16）；
 *          回合结束后面板**自动刷新（不重开）**：新卡出现在正在做、「在跑」行消失、计数回到 16
 *      P   重复：关面板再开回默认折叠；准备做开收两次结果一致；全程无 pageerror
 *
 * 判据只用「界面真渲染出来的东西」+ `window.deva.items.overview()` 的返回值互相对照，
 * 不直接改 DOM。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const OUT = path.join(QA, 'dist', 'items76-real')
const CDP = process.env.QA_CDP || 'http://127.0.0.1:9500'
const UPSTREAM_PORT = 18176
const MODE = process.argv[2] || ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
const fails = []
const ok = (name, cond, detail) => {
  if (cond) {
    pass++
    console.log('  PASS ' + name + (detail === undefined ? '' : ' :: ' + fmt(detail)))
  } else {
    fails.push(name + (detail === undefined ? '' : ' -> ' + fmt(detail)))
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' -> ' + fmt(detail)))
  }
}
const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual) === JSON.stringify(expected) ? actual : { actual, expected })
function fmt(v) {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

async function cdpAlive() {
  try {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 1500)
    const r = await fetch(`${CDP}/json/version`, { signal: ac.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}

/* ── 页面内取数（只读 DOM；与 check-items-ui.cjs 同一套类名） ───────────────── */
const PANEL = () => {
  const entryBtn = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
  const box = document.querySelector('.cf-items')
  return {
    entry: entryBtn ? { text: entryBtn.textContent.trim(), badge: entryBtn.querySelector('.cf-badge')?.textContent.trim() || null } : null,
    title: document.querySelector('.cf-rail__title')?.textContent.trim() || null,
    count: document.querySelector('.cf-rail__count')?.textContent.trim() || null,
    heads: [...document.querySelectorAll('.cf-items__hd')].map((h) => ({
      label: h.querySelector('.cf-items__hdt')?.textContent.trim(),
      count: h.querySelector('.cf-items__hdc')?.textContent.trim(),
      open: h.getAttribute('aria-expanded')
    })),
    rows: [...document.querySelectorAll('.cf-items .cf-rel__cards > li.cf-rel__card')].map((li) => ({
      title: li.querySelector('.cf-rel__cardtitle')?.textContent.trim(),
      tag: li.querySelector('.cf-items__tag')?.textContent.trim() || null,
      live: !!li.querySelector('.cf-items__tag.is-live'),
      age: li.querySelector('.cf-items__age')?.textContent.trim() || null
    })),
    more: [...document.querySelectorAll('.cf-items__more')].map((b) => b.textContent.trim()),
    modelEls: document.querySelectorAll('[class*="cf-items__model"]').length,
    text: box ? box.textContent || '' : '',
    box: box
      ? (() => {
          const r = box.getBoundingClientRect()
          return { sw: box.scrollWidth, cw: box.clientWidth, sh: box.scrollHeight, ch: box.clientHeight, top: r.top, bottom: r.bottom }
        })()
      : null,
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }
}

/** 某一段（按段头文字找）当前渲染出来的行 + 底部按钮（遇到下一个段头就停）。 */
const SECTION = (lb) => {
  const head = [...document.querySelectorAll('.cf-items__hd')].find((x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === lb)
  if (!head) return null
  let el = head.nextElementSibling
  const rows = []
  const more = []
  while (el && !(el.classList && el.classList.contains('cf-items__hd'))) {
    if (el.tagName === 'UL') {
      for (const li of el.children) {
        rows.push({
          title: li.querySelector('.cf-rel__cardtitle')?.textContent.trim(),
          tag: li.querySelector('.cf-items__tag')?.textContent.trim() || null,
          age: li.querySelector('.cf-items__age')?.textContent.trim() || null
        })
      }
    }
    if (el.classList && el.classList.contains('cf-items__more')) more.push(el.textContent.trim())
    el = el.nextElementSibling
  }
  return { rows, more }
}

let page = null
const ev = (fn, ...args) => page.evaluate(fn, ...args)
const shot = async (name) => {
  fs.mkdirSync(OUT, { recursive: true })
  await page.screenshot({ path: path.join(OUT, name + '.png'), animations: 'disabled' })
}

const waitPanel = async (wantOpen) => {
  for (let i = 0; i < 40; i++) {
    const open = await ev(() => !!document.querySelector('.cf-items'))
    if (open === wantOpen) return true
    await sleep(150)
  }
  return false
}
const openPanel = async () => {
  const entry = await ev(() => {
    const b = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
    if (!b) return null
    const e = { text: b.textContent.trim(), badge: b.querySelector('.cf-badge')?.textContent.trim() || null }
    b.click()
    return e
  })
  await waitPanel(true)
  await sleep(700)
  return entry
}
const closePanel = async () => {
  await ev(() => document.querySelector('.cf-rail__back')?.click())
  await waitPanel(false)
  await sleep(250)
}
const clickHead = async (lb) => {
  await ev((label) => {
    const h = [...document.querySelectorAll('.cf-items__hd')].find((x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === label)
    h?.click()
  }, lb)
  await sleep(400)
}
const clickMoreIn = async (lb) => {
  await ev((label) => {
    const head = [...document.querySelectorAll('.cf-items__hd')].find((x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === label)
    let el = head?.nextElementSibling
    while (el && !(el.classList && el.classList.contains('cf-items__hd'))) {
      if (el.classList && el.classList.contains('cf-items__more')) el.click()
      el = el.nextElementSibling
    }
  }, lb)
  await sleep(400)
}

/* ── 本地 mock 上游（OpenAI 兼容；只为让真机起一个「慢回合」） ─────────────── */
function startUpstream() {
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url.includes('/chat/completions')) {
        const stream = /"stream"\s*:\s*true/.test(body)
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'qa76',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
            })
          )
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const chunks = ['你好', '，', '这是', ' QA ', '回合', '。']
        let i = 0
        const timer = setInterval(() => {
          if (i < chunks.length) {
            res.write(
              `data: ${JSON.stringify({
                id: 'qa76',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: chunks[i] }, finish_reason: null }]
              })}\n\n`
            )
            i++
          } else {
            res.write(
              `data: ${JSON.stringify({
                id: 'qa76',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
              })}\n\n`
            )
            res.write('data: [DONE]\n\n')
            clearInterval(timer)
            res.end()
          }
        }, 1100)
        /* Node 16+ 的 IncomingMessage 'close' 在请求体读完时就触发（不是断连）；要看客户端断开得听 res。 */
        res.on('close', () => clearInterval(timer))
        return
      }
      if (req.url.includes('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-model', object: 'model' }] }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  return new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(UPSTREAM_PORT, '127.0.0.1', () => resolve(srv))
  })
}

/* ── 模式一：空态（真实数据，只读） ──────────────────────────────────────── */
async function runEmpty() {
  console.log('\n-- E 空态（当前真实实例：最近 7 天无活动）--')
  await ev(() => {
    if (document.querySelector('.cf-items')) document.querySelector('.cf-rail__back')?.click()
  })
  await sleep(500)
  const d0 = await ev(PANEL)
  ok('E1 入口行「最近事项」存在、无徽标', !!d0.entry && d0.entry.text === '最近事项' && d0.entry.badge === null, d0.entry)
  const api = await ev(async () => {
    const o = await window.deva.items.overview()
    return o ? { badge: o.badge, n: o.items.length } : null
  })
  ok('E2 主进程协议侧确实为空（badge 0 / items 0）', !!api && api.badge === 0 && api.n === 0, api)
  await openPanel()
  const d = await ev(PANEL)
  await shot('empty')
  ok('E3 面板标题「最近事项」、无段头', d.title === '最近事项' && d.heads.length === 0, { title: d.title, heads: d.heads })
  ok('E4 空态文案', /最近没有在推进的事/.test(d.text), d.text.slice(0, 60))
  ok('E5 无模型入口 / 摘要占位', d.modelEls === 0 && !/生成模型|正在整理|摘要暂不可用/.test(d.text), { modelEls: d.modelEls })
  await closePanel()
  const after = await ev(PANEL)
  ok('E6 返回后入口行恢复', !!after.entry && after.entry.text === '最近事项', after.entry)
}

/* ── 模式二：夹具数据（隔离 DEVA_HOME） ────────────────────────────────── */
async function runSeeded() {
  const srv = await startUpstream()
  try {
    console.log('\n-- S 入口徽标 / 面板打开 / 三组顺序 --')
    /* 源码闸：确认页面加载的是改后的渲染层（删了 ItemsModelChip、sha 存在） */
    const gate = await ev(async () => {
      /* vite 对不存在的 .tsx 会回落 index.html：带 JS 模块内容才算还活着。 */
      const chipR = await fetch('/src/redesign/ItemsModelChip.tsx').then(async (r) => ({ ct: r.headers.get('content-type') || '', body: (await r.text()).slice(0, 400) })).catch(() => ({ ct: '', body: '' }))
      const pane = await fetch('/src/redesign/ItemsOverviewPane.tsx?raw').then((r) => r.text()).catch(() => '')
      const rail = await fetch('/src/redesign/Rail.tsx?raw').then((r) => r.text()).catch(() => '')
      return {
        chipAlive: chipR.ct.includes('javascript') || /ItemsModelChip/.test(chipR.body),
        hasProto: pane.includes('ProtoCardRef'),
        hasBucket: pane.includes('itemBucket'),
        railReadsBadge: rail.includes('overview.data.badge'),
        railNoChip: !rail.includes('ItemsModelChip'),
        sharedTypes: pane.includes("shared/items-overview")
      }
    })
    ok('S0 加载的是改后源码（ItemsModelChip 已不在、pane 无 ProtoCardRef/itemBucket、Rail 读 data.badge、pane 用 shared 类型）', gate.chipAlive === false && gate.hasProto === false && gate.hasBucket === false && gate.railReadsBadge === true && gate.railNoChip === true && gate.sharedTypes === true, gate)

    const api0 = await ev(async () => {
      const o = await window.deva.items.overview()
      return { badge: o.badge, byState: o.items.reduce((a, i) => ((a[i.state] = (a[i.state] || 0) + 1), a), {}), n: o.items.length }
    })
    ok('S1 协议侧：badge 15 / doing 15 prep 9 done 1', api0.badge === 15 && api0.byState.doing === 15 && api0.byState.prep === 9 && api0.byState.done === 1, api0)

    const entry = await openPanel()
    await shot('seeded-default')
    ok('S2 入口行「最近事项」徽标 = 15（与协议 badge 同一个数）', !!entry && entry.badge === '15', entry)
    let d = await ev(PANEL)
    eq('S3 顶行标题 / 计数', [d.title, d.count], ['最近事项', '15'])
    eq('S4 三段头顺序 + 计数 + 默认折叠（正在做开，其余收）', d.heads, [
      { label: '正在做', count: '15', open: 'true' },
      { label: '准备做', count: '9', open: 'false' },
      { label: '已完成', count: '1', open: 'false' }
    ])
    eq('S5 正在做 15 行顺序（活动倒序：今天 2 → 1 天前 11 → 2 天前 → 3 天前；行首带 #seq）', d.rows.map((r) => r.title), [
      '#1QA-76 正在做·实现中（今天）',
      '#2QA-76 正在做·方案确认（今天）',
      '#3QA-76 正在做·1 天前',
      ...Array.from({ length: 10 }, (_, i) => `#${i + 6}QA-76 长列表第 ${i + 1} 条`),
      '#4QA-76 正在做·2 天前',
      '#5QA-76 正在做·3 天前'
    ])
    eq('S6 正在做 tag / 天数（实现中 / 方案确认）', [d.rows[0].tag, d.rows[0].age, d.rows[1].tag, d.rows[1].age, d.rows[2].tag, d.rows[2].age, d.rows[13].age, d.rows[14].age], ['实现中', '今天', '方案确认', '今天', '实现中', '1 天前', '2 天前', '3 天前'])
    ok('S7 无模型入口 / 摘要占位', d.modelEls === 0 && !/生成模型|正在整理|摘要暂不可用/.test(d.text), { modelEls: d.modelEls })
    ok('S8 面板与整页无横向溢出', d.box.sw <= d.box.cw + 1 && d.docOver <= 1, { box: d.box, docOver: d.docOver })

    console.log('\n-- T 折叠 / 还有 N 条 --')
    await clickHead('准备做')
    d = await ev(PANEL)
    let sec = await ev(SECTION, '准备做')
    ok('T1 准备做展开后先露 5 条 + 「还有 4 条」', sec.rows.length === 5 && sec.more.join('|') === '还有 4 条', { n: sec.rows.length, more: sec.more })
    eq('T2 前 5 条（按创建天数倒序；行首带 #seq）', sec.rows.map((r) => r.title), [
      '#16QA-76 准备做·待澄清（今天创建）',
      '#17QA-76 准备做·澄清确认（1 天前创建）',
      '#18QA-76 准备做·x1（1 天前创建）',
      '#19QA-76 准备做·x2（2 天前创建）',
      '#20QA-76 准备做·待澄清（3 天前创建）'
    ])
    eq('T2b 准备做 tag / 创建天数文案', sec.rows.slice(0, 2).map((r) => [r.tag, r.age]), [['待澄清', '今天创建'], ['澄清确认', '1 天前创建']])
    await clickMoreIn('准备做')
    sec = await ev(SECTION, '准备做')
    ok('T3 点「还有 4 条」后 9 条全出、按钮消失', sec.rows.length === 9 && sec.more.length === 0, { n: sec.rows.length, more: sec.more })
    eq('T4 后 4 条顺序（3 / 4 / 5 / 6 天前创建）', sec.rows.slice(5).map((r) => r.title), [
      '#21QA-76 准备做·x3（3 天前创建）',
      '#22QA-76 准备做·x4（4 天前创建）',
      '#23QA-76 准备做·x5（5 天前创建）',
      '#24QA-76 准备做·x6（6 天前创建）'
    ])
    await clickHead('已完成')
    sec = await ev(SECTION, '已完成')
    eq('T5 已完成为 1 条已结项（tag 已结项 / 今天）', sec.rows.map((r) => [r.title, r.tag, r.age]), [['#25QA-76 已完成·已结项（5 小时前）', '已结项', '今天']])
    await clickHead('已完成')
    await clickHead('准备做')
    sec = await ev(SECTION, '准备做')
    d = await ev(PANEL)
    ok('T6 收起后两段都回到 0 行、只剩正在做 15 行', sec.rows.length === 0 && d.rows.length === 15 && d.heads.map((h) => h.open).join(',') === 'true,false,false', { prep: sec.rows.length, rows: d.rows.length })

    console.log('\n-- L 长列表 / 单滚动 / 吸顶 --')
    d = await ev(PANEL)
    ok('L1 .cf-items 可滚（scrollHeight > clientHeight）', d.box.sh > d.box.ch + 1, { sh: d.box.sh, ch: d.box.ch })
    const scrollAudit = await ev(() => {
      const panel = document.querySelector('.cf-items')
      const hit = []
      for (const el of panel.querySelectorAll('*')) {
        const cs = getComputedStyle(el)
        if (/(auto|scroll)/.test(cs.overflowY) || /(auto|scroll)/.test(cs.overflowX) || cs.maxHeight !== 'none')
          hit.push({ cls: String(el.className), oy: cs.overflowY, mh: cs.maxHeight })
      }
      return hit
    })
    ok('L2 段内无嵌套滚动 / max-height', scrollAudit.length === 0, scrollAudit.slice(0, 5))
    const sticky = await ev(async () => {
      const panel = document.querySelector('.cf-items')
      panel.scrollTop = 300
      await new Promise((r) => setTimeout(r, 400))
      const pr = panel.getBoundingClientRect()
      const h = document.querySelector('.cf-items .cf-items__hd.is-open')
      const hr = h.getBoundingClientRect()
      return { scrolled: panel.scrollTop, delta: Math.round((hr.top - pr.top) * 100) / 100, pos: getComputedStyle(h).position, rows: document.querySelectorAll('.cf-items .cf-rel__cards > li.cf-rel__card').length }
    })
    ok('L3 滚动 300px 后正在做段头吸顶（sticky、差 ≤2px），折叠不变', sticky.scrolled >= 290 && Math.abs(sticky.delta) <= 2 && sticky.pos === 'sticky' && sticky.rows === 15, sticky)
    await shot('seeded-scrolled')
    await ev(() => {
      const el = document.querySelector('.cf-items')
      if (el) el.scrollTop = 0
    })
    await sleep(300)

    console.log('\n-- R 回合在跑 / 回合结束自动刷新 --')
    await closePanel()
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'qa76-items-ws-'))
    const sid = 'qa76-items-turn-' + Date.now()
    const made = await ev(async (a) => {
      try {
        const r = await window.deva.chat.createSession({ sessionId: a.sid, workspaceRoot: a.ws, focusRoot: a.ws, modelRef: 'qa76-mock:mock-model', seed: { kind: 'none' }, revision: 0 })
        return r
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e).slice(0, 200) }
      }
    }, { sid, ws })
    ok('R1 建会话成功', made && made.ok === true, made)
    const sent = await ev(async (a) => {
      try {
        const r = await window.deva.chat.send({
          sessionId: a.sid,
          text: '你好',
          model: { adapter: 'openai', providerId: 'qa76-mock', baseURL: 'http://127.0.0.1:18176/v1', model: 'mock-model' },
          workspaceRoot: a.ws,
          focusRoot: a.ws,
          modelRef: 'qa76-mock:mock-model'
        })
        return { ok: true, turnId: r && r.turnId }
      } catch (e) {
        return { ok: false, err: String((e && e.message) || e).slice(0, 300) }
      }
    }, { sid, ws })
    ok('R2 真回合已发出', sent.ok === true, sent)

    /*
     * 回合在跑：立刻打开面板（打开会重取）→ 正在做 = 15 卡 + 1 在跑会话 = 16，首行是「在跑」会话。
     * 会话行标题取会话名（首条用户消息派生），只断言 tag=在跑 与 live 样式。
     */
    await openPanel()
    d = await ev(PANEL)
    await shot('turn-running')
    const liveRows = d.rows.filter((r) => r.live)
    ok('R3 回合在跑：面板正在做 16（15 卡 + 1 在跑会话）、首行 tag「在跑」、顶行计数 16', d.heads[0].count === '16' && d.count === '16' && liveRows.length === 1 && liveRows[0].tag === '在跑' && d.rows[0].live, { head: d.heads[0], count: d.count, liveRows, first: d.rows[0] })

    /* 在跑期间造一张新卡：面板不自己变（没有推送通道），计数仍 16、行里没有新卡 */
    const mk = await ev(async () => {
      const r = await window.deva.board.create({ title: 'QA-76 回合结束刷新卡', kind: 'req', column: 'building', draft: false, projectId: 'default', creator: { id: 'user', name: 'QA-76' } })
      return r && r.ok !== false && r.card ? { cid: r.card.id } : { err: (r && r.reason) || 'fail' }
    })
    ok('R4 在跑期间新建一张卡成功', !!mk.cid, { cid: mk.cid ? mk.cid.slice(0, 8) : null, mk })
    await sleep(900)
    const stale = await ev(PANEL)
    ok('R5 新卡还没进面板（正在做仍 16、无新卡行、仍有在跑行；证明没有轮询/推送）', stale.heads[0].count === '16' && stale.rows.length === 16 && stale.rows.filter((r) => r.live).length === 1 && !stale.rows.some((r) => /回合结束刷新卡/.test(r.title || '')), { head: stale.heads[0], n: stale.rows.length, live: stale.rows.filter((r) => r.live).length })

    /*
     * 等回合结束 + 自动刷新（hook 在 anyStreaming 真→假 时 reload，不需要重开面板）。
     * 只看 DOM：新卡行出现、在跑行消失、正在做仍是 16（15 旧卡 + 新卡）。
     */
    const done = await (async () => {
      for (let i = 0; i < 100; i++) {
        const s = await ev(PANEL)
        const live = s.rows.filter((r) => r.live).length
        const hasNew = s.rows.some((r) => /回合结束刷新卡/.test(r.title || ''))
        if (hasNew && live === 0) return { i, head: s.heads[0], count: s.count, n: s.rows.length, first: s.rows[0] && s.rows[0].title, waitMs: i * 300 }
        await sleep(300)
      }
      return null
    })()
    d = await ev(PANEL)
    await shot('turn-ended')
    ok('R6 回合结束后面板自动刷新（未重开）：新卡出现在正在做、「在跑」行消失、计数 16', !!done && done.head.count === '16' && done.count === '16' && done.n === 16 && /回合结束刷新卡/.test(done.first || ''), done || { head: d.heads[0], count: d.count, n: d.rows.length, titles: d.rows.slice(0, 3).map((r) => r.title) })
    /* 协议侧同一时刻也对得上（badge 16、无 session 在 running） */
    const apiAfter = await ev(async () => {
      const o = await window.deva.items.overview()
      return { badge: o.badge, doing: o.items.filter((i) => i.state === 'doing').length, running: o.items.filter((i) => i.reasons.includes('running')).length }
    })
    ok('R7 协议侧与面板一致（badge 16 / doing 16 / 无 running）', apiAfter.badge === 16 && apiAfter.doing === 16 && apiAfter.running === 0, apiAfter)


    console.log('\n-- P 重复 --')
    await closePanel()
    const entryAgain = await openPanel()
    d = await ev(PANEL)
    ok('P1 关面板后入口徽标 16；再开回默认折叠（正在做开、其余收）', d.heads.map((h) => h.open).join(',') === 'true,false,false' && entryAgain.badge === '16' && d.count === '16', { heads: d.heads, badge: entryAgain && entryAgain.badge, count: d.count })
    const seq = []
    for (let i = 0; i < 3; i++) {
      await clickHead('准备做')
      const s = await ev(SECTION, '准备做')
      seq.push(s.more.join('|') || (s.rows.length ? 'expanded-all:' + s.rows.length : 'collapsed'))
    }
    eq('P2 准备做连续开→收→开结果一致', seq, ['还有 4 条', 'collapsed', '还有 4 条'])
    await closePanel()
    await ev((a) => window.deva.chat.deleteSession(a.sid).catch(() => {}), { sid })
  } finally {
    try {
      srv.close()
    } catch {}
  }
}

;(async () => {
  if (!(await cdpAlive())) {
    console.log(`==SKIP== CDP 连不上（${CDP}）。先起 dev 实例：pnpm dev -- --remote-debugging-port=9500`)
    process.exit(0)
  }
  if (MODE !== 'empty' && MODE !== 'seeded') {
    console.error('用法：node .deva/qa/check-items-real.cjs empty | seeded')
    process.exit(2)
  }
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const browser = await puppeteer.connect({ browserURL: CDP, defaultViewport: null })
  const pages = await browser.pages()
  page = pages.find((p) => p.url().startsWith('http://127.0.0.1:5173')) || pages[0]
  if (!page) throw new Error('找不到 5173 的页面（dev 实例没把界面起起来？）')
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String((e && e.message) || e).slice(0, 300)))
  try {
    if (MODE === 'empty') await runEmpty()
    else await runSeeded()
    ok('全程无 pageerror', pageErrors.length === 0, pageErrors.slice(0, 3))
  } catch (e) {
    fails.push('脚本异常：' + String((e && e.message) || e).slice(0, 300))
    console.log('  FAIL 脚本异常 :: ' + String((e && e.stack) || e).slice(0, 600))
  } finally {
    try {
      await browser.disconnect()
    } catch {}
  }
  console.log(`\n结论[${MODE}]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    console.log('失败项：')
    for (const f of fails) console.log('  - ' + f)
  }
  process.exit(fails.length ? 1 : 0)
})()
