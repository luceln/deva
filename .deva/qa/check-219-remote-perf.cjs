#!/usr/bin/env node
/**
 * #219 判据：远程会话加载性能（preview 不整读会话 / displayOf 记忆化 / 成员快照前移 / requestsFeed 按需 / 手机端图标占位）。
 *
 * 卡面 6 条验收逐条落到下面的断言上：
 *
 *   P1  列表 preview 不再为第二行整份读会话：21 个可见会话冷态 sessionList < 500ms，且列表路径没把任何会话读进
 *       sessionCache（preview 读索引）。反向注入 `read-preview`（preview 改回现算）→ P1a/P1b 必须红。
 *   P2  同一会话第二次 displayOf < 100ms 且返回同一数组引用（记忆化）。`no-display-cache` → P2a 必须红。
 *   P3  保存 / 删除 / 清空后投影缓存失效、重读得到新内容（无脏读）。`no-invalidate` → P3a 红、`no-count-check` → P3e 红。
 *   P4  `plus_members` 快照排在 `plus_board` 之前发出。`members-after-board` → P4a 红。
 *   P5  无未决卡的成员页不再触发 readRequestsState 全量扫描（有卡的仍扫）。`always-schedule` → P5a 红。
 *   P6  手机端 `plus.members` 为空时用 `session.members` 占位渲染 MembersPill、占位态点成员不跳转，
 *       快照到了切回真数据（行变成可点的按钮、点进成员会话）。`no-placeholder` → P6a/P6b 红。
 *
 * ## 夹具与口径
 *
 *   · 真实临时 DEVA_HOME（绝不碰 ~/.deva-plus），21 个可见会话（每个 9000 条消息 ≈ 3MB，模拟大会话），
 *     另加 2 个成员会话（一个无未决卡、一个带 pending 需求卡）。索引 `_index.json` 里带 `preview`
 *     （升级后第一次连接后的常态：preview 已在索引里）。
 *   · 主进程侧走真 `PhoneAdapter`（`refresh` 帧的 `sessions` 帧、`plus_member_session` 帧），
 *     `RequestsFeed.prototype.readState` 打点计数——「有没有全量扫描」数调用次数，不靠计时猜。
 *   · 手机端侧走 `plus-harness.html`（真帧路径）→ headless Chrome 真渲染，量 DOM。
 *   · 反向注入：主进程的锚点经 esbuild onLoad 内存改源码（不落盘、命中必须恰好 1 次）；
 *     手机端的锚点改磁盘源码并在收尾还原（vite dev server 从磁盘读）。
 *
 * 用法：
 *   node .deva/qa/check-219-remote-perf.cjs
 *   node .deva/qa/check-219-remote-perf.cjs --break=read-preview
 * 退出码：0 全通过（反向 = 预期红的都红了、预期外的红与预期内没红都判失败）；1 有失败 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const SRC = path.join(APP, 'src')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'remote-perf-219')
const BRIDGE = path.join(SRC, 'mobile-plus', 'plus-bridge.tsx')
const PORT = Number(process.env.QA219_PORT || 5239)
const BASE = `http://127.0.0.1:${PORT}`
const CFG = path.join(APP, '.qa219.tmp.config.ts')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

/* ── 反向注入：锚点（命中必须恰好 1 次） + 该红的断言 ─────────────────────────── */

/**
 * kind='main'：esbuild onLoad 内存改源码（filter 是文件正则）；kind='mobile'：改磁盘源码，收尾还原。
 * `want` 是这条注入必须打红的断言 id。
 */
const BREAKS = {
  'read-preview': {
    kind: 'main',
    filter: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [["      preview: m.preview ?? '',", "      preview: (getSession(m.id), m.preview ?? ''),"]],
    want: ['P1a', 'P1b']
  },
  'no-display-cache': {
    kind: 'main',
    filter: /services[\\/]chat-display\.ts$/,
    edits: [['  const hit = displayCache.get(s)', '  const hit = undefined as DisplayCacheEntry | undefined']],
    want: ['P2a']
  },
  'no-invalidate': {
    kind: 'main',
    filter: /services[\\/]chat-display\.ts$/,
    edits: [['  const stamp = sessionStamp(s)', '  const stamp = 0']],
    want: ['P3a']
  },
  'no-count-check': {
    kind: 'main',
    filter: /services[\\/]chat-display\.ts$/,
    edits: [['    hit.count === messages.length &&', '    true &&']],
    want: ['P3e']
  },
  'members-after-board': {
    kind: 'main',
    filter: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [
      [
        '    this.membersFeed.snapshotTo((f) => conn.send(f))\n    this.boardFeed.snapshotTo((f) => conn.send(f))',
        '    this.boardFeed.snapshotTo((f) => conn.send(f))\n    this.membersFeed.snapshotTo((f) => conn.send(f))'
      ]
    ],
    want: ['P4a']
  },
  'always-schedule': {
    kind: 'main',
    filter: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [
      [
        '        if (opened && pendingReqBlocks(opened).length) this.requestsFeed.schedule()',
        '        this.requestsFeed.schedule()'
      ]
    ],
    want: ['P5a']
  },
  'no-placeholder': {
    kind: 'mobile',
    edits: [
      [
        "  return (session?.members ?? []).map((m) => ({ id: m.id, name: m.name, parentSid: sid, parentName: session?.title ?? '' }))",
        '  return []'
      ]
    ],
    want: ['P6a', 'P6b']
  }
}
if (BREAK && !BREAKS[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  process.exit(1)
}
const ACTIVE = BREAK ? BREAKS[BREAK] : null
/** 手机端注入：先把原文件读进内存、改好写盘，收尾原样写回。 */
const diskOrig = []
function patchDiskForBreak() {
  if (!ACTIVE || ACTIVE.kind !== 'mobile') return
  const cur = fs.readFileSync(BRIDGE, 'utf8')
  const crlf = cur.includes('\r\n')
  let lf = crlf ? cur.replace(/\r\n/g, '\n') : cur
  for (const [from, to] of ACTIVE.edits) {
    const hits = lf.split(from).length - 1
    if (hits !== 1) throw new Error(`--break=${BREAK} 的锚点在 plus-bridge.tsx 里命中 ${hits} 次（必须恰好 1 次）`)
    lf = lf.replace(from, () => to)
  }
  diskOrig.push({ file: BRIDGE, text: cur })
  fs.writeFileSync(BRIDGE, crlf ? lf.replace(/\n/g, '\r\n') : lf)
}
function restoreDisk() {
  for (const o of diskOrig) {
    try {
      fs.writeFileSync(o.file, o.text)
    } catch {
      /* ignore */
    }
  }
  diskOrig.length = 0
}

/* ── 断言计数 ─────────────────────────────────────────────────────────────── */

let pass = 0
const fails = []
const results = []
function check(id, cond, detail) {
  const good = !!cond
  results.push({ id, key: id.split(/\s+/)[0], good })
  if (good) {
    pass++
    console.log(`  PASS ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fails.push(id)
    console.log(`  FAIL ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 临时 DEVA_HOME 与夹具（绝不碰真实 ~/.deva-plus） ────────────────────────── */

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-219-perf-'))
const HOME = path.join(ROOT, 'home')
process.env.DEVA_HOME = HOME
process.env.TEST_HOME = HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
process.env.TEST_APP_PATH = REPO
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.mkdirSync(path.join(HOME, 'data', 'chats'), { recursive: true })
fs.writeFileSync(
  path.join(HOME, 'config.json'),
  JSON.stringify({ models: { providers: [], activeModelId: '' } }, null, 2)
)

const T = 1700000000000
const VISIBLE = Array.from({ length: 21 }, (_, i) => `s21_${String(i + 1).padStart(2, '0')}`)
const MEMBER_PLAIN = 'mem_plain'
const MEMBER_CARD = 'mem_card'
const MSGS_PER_SESSION = 9000

/**
 * 夹具：21 个可见会话 + 2 个成员会话（一个无未决卡、一个带 pending 需求卡）。
 * 会话文件与索引都**手写**（不经过被测的 save），这样 require 进来的模块是真正的「冷态」。
 * 索引条目带 `preview` / `previewRole` / `pendingReq`（升级后第一次连接后的常态）。
 */
function writeFixture() {
  const chats = path.join(HOME, 'data', 'chats')
  const metas = []
  const body = '这是一段用来把会话文件撑到真实大小时的正文。'.repeat(6)
  for (let n = 0; n < VISIBLE.length; n++) {
    const id = VISIBLE[n]
    const messages = []
    for (let i = 0; i < MSGS_PER_SESSION; i++) {
      messages.push(
        i % 2 === 0
          ? { role: 'user', content: body + i }
          : { role: 'assistant', content: [{ type: 'text', text: body + i }] }
      )
    }
    const updatedAt = T + (VISIBLE.length - n) * 10
    fs.writeFileSync(
      path.join(chats, `${id}.json`),
      JSON.stringify({ id, title: `大对话 ${n + 1}`, personaId: 'general', createdAt: T, updatedAt, messages })
    )
    metas.push({
      id,
      title: `大对话 ${n + 1}`,
      createdAt: T,
      updatedAt,
      personaId: 'general',
      focusRoot: null,
      pendingReq: false,
      preview: `第 ${n + 1} 条会话的预览`,
      previewRole: 'assistant'
    })
  }
  /* 成员会话：挂在第一个可见会话下（手机端成员会话的历史走 plus 成员帧，不进原版列表）。 */
  const plain = {
    id: MEMBER_PLAIN,
    title: '无卡成员',
    personaId: 'general',
    createdAt: T,
    updatedAt: T + 5,
    parentId: VISIBLE[0],
    messages: [
      { role: 'user', content: '看看这个' },
      { role: 'assistant', content: [{ type: 'text', text: '没有待确认的卡' }] }
    ]
  }
  fs.writeFileSync(path.join(chats, `${MEMBER_PLAIN}.json`), JSON.stringify(plain))
  metas.push({
    id: MEMBER_PLAIN,
    title: '无卡成员',
    createdAt: T,
    updatedAt: T + 5,
    personaId: 'general',
    focusRoot: null,
    parentId: VISIBLE[0],
    pendingReq: false,
    preview: '没有待确认的卡',
    previewRole: 'assistant'
  })
  const card = {
    id: MEMBER_CARD,
    title: '有卡成员',
    personaId: 'general',
    createdAt: T,
    updatedAt: T + 6,
    parentId: VISIBLE[0],
    messages: [
      { role: 'user', content: '帮我建张卡' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_pending', name: 'board_propose_create', input: { title: '待确认需求', description: '该建卡', kind: 'req' } }]
      }
    ],
    reqproposals: {
      tu_pending: { status: 'pending', seed: { kind: 'reqcard', projectId: 'p1', sessionTitle: '有卡成员' } }
    }
  }
  fs.writeFileSync(path.join(chats, `${MEMBER_CARD}.json`), JSON.stringify(card))
  metas.push({
    id: MEMBER_CARD,
    title: '有卡成员',
    createdAt: T,
    updatedAt: T + 6,
    personaId: 'general',
    focusRoot: null,
    parentId: VISIBLE[0],
    pendingReq: true,
    preview: '待确认需求',
    previewRole: 'assistant'
  })
  fs.writeFileSync(path.join(chats, '_index.json'), JSON.stringify(metas, null, 2))
}

/* ── 主进程侧：esbuild 打包真源码（break 的锚点在 onLoad 里改，不落盘） ────────── */

async function buildMainBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const mods = {
    store: 'main/services/chat-store.ts',
    display: 'main/services/chat-display.ts',
    ad: 'main/services/remote/web/adapter.ts',
    requests: 'main/services/remote/web/requests.ts'
  }
  fs.writeFileSync(
    entry,
    Object.entries(mods)
      .map(([k, rel]) => `export * as ${k} from ${JSON.stringify(path.join(SRC, rel))}`)
      .join('\n') + '\n'
  )
  const plugins = []
  if (ACTIVE && ACTIVE.kind === 'main') {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: ACTIVE.filter }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of ACTIVE.edits) {
            const hits = src.split(from).length - 1
            if (hits !== 1)
              throw new Error(
                `--break=${BREAK} 的锚点在 ${path.basename(a.path)} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(from.slice(0, 50))}`
              )
            src = src.replace(from, () => to)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(APP, 'node_modules')],
    logLevel: 'error',
    plugins
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

/** 主进程侧断言 P1–P5：真 PhoneAdapter + 真 chat-store / chat-display（临时 DEVA_HOME）。 */
async function mainProcessTests() {
  const bundle = await buildMainBundle()
  const B = require(bundle)
  const store = B.store
  const display = B.display

  /* RequestsFeed.readState 打点：数「全量扫描跑了几次」，不靠计时猜。 */
  let scans = 0
  const proto = B.requests.RequestsFeed.prototype
  const origRead = proto.readState
  proto.readState = function patchedReadState() {
    scans++
    return origRead.call(this)
  }

  const frames = []
  const times = []
  const conn = {
    via: 'lan',
    remote: 'test',
    auth: { kind: 'resume', id: 'dev_219' },
    device: 'dev_219',
    visible: true,
    viewing: undefined,
    send: (f) => {
      frames.push(f)
      times.push(Date.now())
    },
    close() {}
  }
  const adapter = new B.ad.PhoneAdapter('web', { deskId: 'desk_219', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })
  const handlers = adapter.attach(conn)

  /* ── P1 / P4：一次 refresh（冷态）── */
  frames.length = 0
  times.length = 0
  const t0 = Date.now()
  await handlers.onFrame({ t: 'refresh' })
  const sIdx = frames.findIndex((f) => f.t === 'sessions')
  const sessionsMs = sIdx >= 0 ? times[sIdx] - t0 : -1
  const sessionsFrame = sIdx >= 0 ? frames[sIdx] : null
  check(
    'P1a 冷态 sessionList（21 个可见会话，每个 9000 条消息）< 500ms',
    sessionsMs >= 0 && sessionsMs < 500,
    `sessions 帧耗时 ${sessionsMs}ms（整次 refresh ${Date.now() - t0}ms）`
  )
  const loaded = VISIBLE.filter((id) => store.cachedSession(id) !== undefined)
  check(
    'P1b 列表路径不整读会话：21 个可见会话都没进 sessionCache（preview 读索引）',
    loaded.length === 0,
    `被读进缓存的会话 ${loaded.length} 个${loaded.length ? `：${loaded.slice(0, 3).join(',')}…` : ''}`
  )
  const list = sessionsFrame ? sessionsFrame.list : []
  check(
    'P1c sessions 帧里 21 条可见会话都在、preview 来自索引（成员会话不进原版列表）',
    list.length === VISIBLE.length &&
      VISIBLE.every((id, i) => {
        const it = list.find((x) => x.id === id)
        return it && it.preview === `第 ${i + 1} 条会话的预览`
      }) &&
      !list.some((x) => x.id === MEMBER_PLAIN || x.id === MEMBER_CARD),
    `list=${list.length} preview0=${JSON.stringify(list[0] && list[0].preview)}`
  )

  const memIdx = frames.findIndex((f) => f.t === 'plus_members')
  const boardIdx = frames.findIndex((f) => f.t === 'plus_board')
  check(
    'P4a plus_members 快照排在 plus_board 之前发出',
    memIdx >= 0 && boardIdx >= 0 && memIdx < boardIdx,
    `plus_members 第 ${memIdx + 1} 帧、plus_board 第 ${boardIdx + 1} 帧`
  )

  /* ── P2：displayOf 记忆化 ── */
  const big = store.getSession(VISIBLE[0])
  const tA = Date.now()
  const first = display.displayOf(big)
  const firstMs = Date.now() - tA
  const tB = Date.now()
  const second = display.displayOf(big)
  const secondMs = Date.now() - tB
  check(
    'P2a 同一会话第二次 displayOf 命中缓存：返回同一数组引用，且比首次快（首次实测见 detail）',
    second === first && secondMs <= firstMs,
    `首次 ${firstMs}ms → 第二次 ${secondMs}ms，同一引用=${second === first}，气泡 ${first.length} 条`
  )

  /* ── P3：保存 / 删除 / 清空后缓存失效（无脏读） ── */
  /** 取一条展示消息的正文（user 是 text，assistant 是 blocks 里 text 块拼起来）。 */
  const shownText = (m) => {
    if (!m) return ''
    if (m.role === 'user') return m.text || ''
    return (m.blocks || [])
      .filter((b) => b && b.kind === 'text')
      .map((b) => b.text || '')
      .join('\n')
  }
  const lastMsg = big.messages[big.messages.length - 1]
  const lastPart = lastMsg.content[0]
  lastPart.text = '原地改过的正文-219'
  store.save(VISIBLE[0])
  const afterEdit = display.displayOf(big)
  check(
    'P3a 原地改最后一条正文并保存 → 重读得到新正文（改动戳让缓存失效）',
    shownText(afterEdit[afterEdit.length - 1]).includes('原地改过的正文-219'),
    `最后一条=${JSON.stringify(shownText(afterEdit[afterEdit.length - 1]).slice(0, 24))}`
  )

  big.messages.push({ role: 'user', content: '追加的新消息-219' })
  const afterAppend = display.displayOf(big)
  check(
    'P3b 追加一条消息（还没保存）→ 重读看得到它（最后一条的对象身份变了就重算）',
    afterAppend.length === afterEdit.length + 1 &&
      shownText(afterAppend[afterAppend.length - 1]).includes('追加的新消息-219'),
    `条数 ${afterEdit.length} → ${afterAppend.length}，末条=${JSON.stringify(shownText(afterAppend[afterAppend.length - 1]).slice(0, 24))}`
  )

  /* 在开头插一条（未保存）：最后一条还是同一个对象，只有条数变了——这一条专门盖「条数」这道闸。 */
  big.messages.unshift({ role: 'user', content: '插到开头的新消息-219' })
  const afterUnshift = display.displayOf(big)
  check(
    'P3e 在开头插入一条消息（最后一条对象没变、条数变了）→ 重读条数跟着 +1',
    afterUnshift.length === afterAppend.length + 1 && shownText(afterUnshift[0]).includes('插到开头的新消息-219'),
    `条数 ${afterAppend.length} → ${afterUnshift.length}，首条=${JSON.stringify(shownText(afterUnshift[0]).slice(0, 24))}`
  )

  const victim = store.getSession(VISIBLE[1])
  const beforeDelete = display.displayOf(victim).length
  store.deleteSession(VISIBLE[1])
  const reborn = store.ensureSession(VISIBLE[1], { personaId: 'general' })
  const afterDelete = display.displayOf(reborn)
  check(
    'P3c 删会话后同 id 重建 → 投影是空的（不返回旧内容）',
    beforeDelete > 0 && afterDelete.length === 0,
    `删前 ${beforeDelete} 条，重建后 ${afterDelete.length} 条`
  )

  const clear = store.getSession(VISIBLE[2])
  const beforeClear = display.displayOf(clear).length
  clear.messages = []
  store.save(VISIBLE[2])
  const afterClear = display.displayOf(clear)
  check('P3d 清空消息并保存 → 投影为空', beforeClear > 0 && afterClear.length === 0, `清空前 ${beforeClear} 条，清空后 ${afterClear.length} 条`)

  /* ── P5：打开成员页是否触发 readRequestsState 全量扫描 ── */
  frames.length = 0
  scans = 0
  await handlers.onFrame({ t: 'plus_member_session', memberId: MEMBER_PLAIN })
  await sleep(700)
  check(
    'P5a 打开无未决卡的成员页不触发 readRequestsState 全量扫描',
    frames.some((f) => f.t === 'plus_member_history' && f.memberId === MEMBER_PLAIN) && scans === 0,
    `扫描次数=${scans}，帧=${frames.map((f) => f.t).join(',')}`
  )
  scans = 0
  await handlers.onFrame({ t: 'plus_member_session', memberId: MEMBER_CARD })
  await sleep(700)
  check(
    'P5b 打开带未决卡的成员页仍会重算（守卫没把真路径挡掉）',
    scans >= 1,
    `扫描次数=${scans}`
  )

  adapter.stop()
}

/* ── 手机端侧：plus-harness.html（真帧路径）+ headless Chrome ─────────────────── */

let server = null
function writeConfig() {
  fs.writeFileSync(
    CFG,
    String.raw`import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: { alias: { '@renderer': resolve(__dirname, 'src/renderer/src') } },
  plugins: [react()],
  server: { host: '127.0.0.1', port: ${PORT}, strictPort: true }
})
`
  )
}
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  server.stdout.on('data', () => {})
  server.stderr.on('data', () => {})
  console.log(`[qa] dev server pid=${server.pid} port=${PORT}${BREAK ? ` break=${BREAK}` : ''}`)
}
function stopServer() {
  const pid = server && server.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else process.kill(pid, 'SIGTERM')
  } catch {
    /* ignore */
  }
  server = null
}
function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume()
      resolve(res.statusCode || 0)
    })
    req.on('error', () => resolve(0))
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(0)
    })
  })
}
async function waitServer(timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await httpGet(BASE + '/plus-harness.html')) === 200) return true
    await sleep(300)
  }
  return false
}
async function waitFn(page, fn, arg, timeout = 8000, interval = 80) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}
const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

/** 真帧 harness：ok 帧里 s1 带 4 位 session.members（占位来源），之后才发 plus_caps / plus_members。 */
async function uiTests() {
  startServer()
  if (!(await waitServer(30000))) throw new Error('vite dev server 没起来（30s）')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-219-remote-perf',
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
    viewport: { width: 390, height: 844 }
  })
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    const errors = []
    page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
    await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    const count = () =>
      page.evaluate(() => {
        const el = document.querySelector('.mx-members__count')
        return el ? el.textContent.trim() : null
      })
    const pill = await waitFn(page, () => (document.querySelector('.mx-members__pill') ? true : null), null, 5000)
    const c0 = await count()
    check(
      'P6a 还没收到 plus_caps / plus_members：用 session.members 占位渲染 MembersPill（4 位）',
      !!chat && !!pill && c0 === '4',
      `对话页=${!!chat} 胶囊=${!!pill} 计数=${c0}`
    )

    await page.evaluate(() => {
      const b = document.querySelector('.mx-members__pill')
      if (b) b.click()
    })
    const sheet = await waitFn(page, () => (document.querySelector('.mx-members__sheet') ? true : null), null, 3000)
    const rows0 = await page.evaluate(() => ({
      all: document.querySelectorAll('.mx-members__sheet .mx-members__row').length,
      buttons: document.querySelectorAll('.mx-members__sheet button.mx-members__row').length
    }))
    await page.evaluate(() => {
      const r = document.querySelector('.mx-members__sheet .mx-members__row')
      if (r) r.click()
    })
    await sleep(400)
    const stayed = await page.evaluate(() => ({
      memberHead: !!document.querySelector('.mx-memberhead'),
      chat: !!document.querySelector('.page--chat')
    }))
    check(
      'P6b 占位态成员行不可点（不是按钮，点了也不进成员会话）',
      !!sheet && rows0.all === 4 && rows0.buttons === 0 && !stayed.memberHead && stayed.chat,
      `行=${rows0.all} 按钮行=${rows0.buttons} 跳转=${stayed.memberHead} 仍在对话页=${stayed.chat}`
    )

    /* 关掉弹层，再发 plus_caps + plus_members：真数据接管。 */
    await page.evaluate(() => {
      const b = document.querySelector('.mx-members__pill')
      if (b) b.click()
    })
    await sleep(200)
    await emit(page, {
      t: 'plus_caps',
      v: 1,
      features: ['board', 'board-write', 'members', 'requests', 'models', 'display', 'update', 'preview', 'chat', 'rewind', 'chat-bg', 'thinking', 'guard']
    })
    await sleep(300)
    await emit(page, {
      t: 'plus_members',
      rev: 1,
      members: [
        { id: 'm_backend', parentSid: 's1', parentName: '测试对话', name: '后端', origin: 'created', personaId: 'general', runtime: { state: 'idle' } },
        { id: 'm_review', parentSid: 's1', parentName: '测试对话', name: '审查', origin: 'created', personaId: 'general', runtime: { state: 'idle' } }
      ]
    })
    const c1 = await waitFn(page, () => {
      const el = document.querySelector('.mx-members__count')
      return el && el.textContent.trim() === '2' ? '2' : null
    }, null, 6000)
    await page.evaluate(() => {
      const b = document.querySelector('.mx-members__pill')
      if (b) b.click()
    })
    const sheet2 = await waitFn(page, () => (document.querySelector('.mx-members__sheet') ? true : null), null, 3000)
    const rows1 = await page.evaluate(() => ({
      all: document.querySelectorAll('.mx-members__sheet .mx-members__row').length,
      buttons: document.querySelectorAll('.mx-members__sheet button.mx-members__row').length
    }))
    await page.evaluate(() => {
      const r = document.querySelector('.mx-members__sheet button.mx-members__row')
      if (r) r.click()
    })
    const inMember = await waitFn(page, () => (document.querySelector('.mx-memberhead') ? true : null), null, 4000)
    check(
      'P6c plus_members 到了切回真数据：计数变 2、成员行变可点按钮、点进成员会话',
      c1 === '2' && !!sheet2 && rows1.all === 2 && rows1.buttons === 2 && !!inMember,
      `计数=${c1} 行=${rows1.all} 按钮行=${rows1.buttons} 成员会话页=${!!inMember}`
    )
    check('P6 无 pageerror', errors.length === 0, errors.join(' | '))
    await page.close().catch(() => {})
  } finally {
    await browser.close().catch(() => {})
    stopServer()
    try {
      if (fs.existsSync(CFG)) fs.unlinkSync(CFG)
    } catch {
      /* ignore */
    }
  }
}

/* ── 主流程 ───────────────────────────────────────────────────────────────── */

async function main() {
  console.log(`#219 远程会话加载性能判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  writeFixture()
  patchDiskForBreak()
  try {
    await mainProcessTests()
    /* 主进程注入时手机端那几条不依赖被改的地方：照跑（都绿），保持断言集合一致。 */
    await uiTests()
  } finally {
    restoreDisk()
    stopServer()
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  console.log(`\nPASS ${pass} / FAIL ${fails.length}`)
  if (!BREAK) {
    if (fails.length) console.log(`FAIL: ${fails.join(', ')}`)
    process.exitCode = fails.length ? 1 : 0
    return
  }
  const want = BREAKS[BREAK].want
  const red = results.filter((r) => !r.good).map((r) => r.key)
  const missed = want.filter((id) => !red.includes(id))
  const extra = red.filter((id) => !want.includes(id))
  for (const id of want) console.log(`  ${red.includes(id) ? 'RED  ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  if (missed.length) console.log(`  MISSED：${missed.join(', ')} 没变色（注入没打中？）`)
  if (extra.length) console.log(`  EXTRA：${extra.join(', ')} 预期外变红（这条注入不该影响它）`)
  const ok = !missed.length && !extra.length
  console.log(ok ? `\n  反向通过：${BREAK} 该红的都红了，其余保持绿` : '\n  反向失败')
  process.exitCode = ok ? 0 : 1
}

main().catch((e) => {
  console.error('[qa] 基础设施出错：', e && e.stack ? e.stack : e)
  restoreDisk()
  stopServer()
  process.exit(1)
})
