/*
 * 远程通道（hub）对「提议派发」的**行为级**验证（W3）。
 *
 * ## 为什么重写
 *
 * 旧版（392 行）全是「从 hub.ts 抽源码文本 + 正则正匹配」。这类断言对**行为**无感：
 * 往 `applyResolution` 的 dispatch 分支注入致命早退（`renderPrompt(p); return`——prompt 不删、
 * turn 不翻回 running，卡永久停在 open），源码里那几行文本仍在，旧判据照样
 * `26 PASS 0 FAIL`。这是本次要修的三种假绿之一。
 *
 * ## 现在怎么做
 *
 * 真跑总线，不看源码长相：
 *   1. 把 hub.ts 的源码**读出来加插桩**（挂出私有 `prompts` / `turns` 到 globalThis），
 *      写到 `dist/` 下的副本 —— **产品文件一个字节不动**（前后比对 md5）
 *   2. esbuild 把副本 + chat-bus 打成一个 bundle（同一个模块实例，事件能互通）
 *   3. 注册一个**真实 RemoteAdapter 接口的假适配器**，`startChannel` 起通道
 *   4. 往总线 `publishChatEvent` 发事件，直接观察 prompts / turns 与 adapter 收到的 renderPrompt
 *
 * ## 守什么
 *   - 收到 `dispatch_request` → 建 prompt（kind=dispatch、state=open、带 summary/hint）、turn 等用户
 *   - 答复 → prompt 删掉、turn 翻回 running、卡被重画成终态
 *   - 三态（dispatched / declined / failed）各画各的，失败不显示成「已跳过」
 *
 * ## 用法
 *   node check-dispatch-hub.cjs            行为验证
 *   node check-dispatch-hub.cjs --reverse  注入「结算后早退」，H3/H4 必须变红
 */
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const here = __dirname
const repo = path.join(here, '..', '..')
const SERVICES = path.join(repo, 'apps/desktop/src/main/services')
const OUT = path.join(here, 'dist', 'hub')
const HUB = path.join(SERVICES, 'remote/hub.ts')
const HUB_DIR = path.dirname(HUB)

const reverse = process.argv.includes('--reverse')
const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')
const HUB_MD5_BEFORE = md5(HUB)

let pass = 0
const fails = []
const ok = (label, detail) => {
  pass++
  console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
}
const bad = (label, detail) => {
  fails.push(label)
  console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
}
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail))

/* --------------------------------------------------------------------------
 * 1. 造插桩副本（不改产品文件）
 * ------------------------------------------------------------------------ */
function buildBundle() {
  fs.mkdirSync(OUT, { recursive: true })
  let src = fs.readFileSync(HUB, 'utf8')

  const P_ANCHOR = 'const prompts = new Map<string, PromptTrack>()'
  const T_ANCHOR = 'const turns = new Map<string, TurnTrack>()'
  if (!src.includes(P_ANCHOR) || !src.includes(T_ANCHOR)) {
    console.error('!! 私有 Map 锚点未命中，hub.ts 结构变了')
    process.exit(2)
  }
  src = src.replace(P_ANCHOR, `${P_ANCHOR}\n;(globalThis as any).__PROMPTS = prompts`)
  src = src.replace(T_ANCHOR, `${T_ANCHOR}\n;(globalThis as any).__TURNS = turns`)

  /*
   * 反向验证：在 dispatch 结算后立刻 return —— 跳过 prompts.delete 与 turn 翻回 running。
   * 这正是「卡永久停在 open」那个真实缺陷形态。
   */
  const CLEANUP_ANCHOR = '  renderPrompt(p)\n  prompts.delete(ev.key)'
  if (reverse) {
    if (!src.includes(CLEANUP_ANCHOR)) {
      console.error('!! 清理代码锚点未命中，无法注入缺陷')
      process.exit(2)
    }
    src = src.replace(CLEANUP_ANCHOR, '  renderPrompt(p)\n  return\n  prompts.delete(ev.key)')
    console.log('== --reverse：已注入「结算后早退」缺陷 ==')
  }

  /* 副本在 dist/ 下，相对 import 会按副本目录解析 → 改写成相对原目录的绝对路径 */
  src = src.replace(/(from\s+)'(\.[^']*)'/g, (_m, pre, rel) => {
    const abs = path.resolve(HUB_DIR, rel)
    for (const c of [abs, `${abs}.ts`, `${abs}.tsx`, path.join(abs, 'index.ts')]) {
      if (fs.existsSync(c)) return `${pre}'${c.replace(/\\/g, '/')}'`
    }
    return `${pre}'${abs.replace(/\\/g, '/')}'`
  })

  const hubCopy = path.join(OUT, 'hub.harness.ts')
  fs.writeFileSync(hubCopy, src, 'utf8')

  const entry = path.join(OUT, 'entry.ts')
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(hubCopy)}`,
      `export * from ${JSON.stringify(path.join(SERVICES, 'chat-bus.ts'))}`,
      `export * from ${JSON.stringify(path.join(SERVICES, 'remote/store.ts'))}`
    ].join('\n'),
    'utf8'
  )

  const bundle = path.join(OUT, 'hubdbg.cjs')
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    logLevel: 'error',
    external: ['electron']
  })
  return bundle
}

/* --------------------------------------------------------------------------
 * 2. electron 最小桩（external 只是不打包，require 时仍要能解析）
 * ------------------------------------------------------------------------ */
function installElectronStub() {
  const stub = path.join(OUT, 'electron-stub.cjs')
  fs.writeFileSync(
    stub,
    `module.exports = {
      app: { isPackaged: false, getPath: () => '/tmp/deva-hub-qa', getName: () => 'deva', whenReady: async () => {}, on: () => {} },
      ipcMain: { handle() {}, on() {} },
      safeStorage: { isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s },
      session: {},
      BrowserWindow: class {},
      shell: { openExternal() {} },
      dialog: {},
      Menu: { setApplicationMenu() {} },
      nativeTheme: { shouldUseDarkColors: false, on() {} },
      Notification: class { static isSupported() { return false } show() {} },
      clipboard: { writeText() {}, readText: () => '' },
      screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 }, scaleFactor: 1 }) },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      WebContentsView: class {}
    }`,
    'utf8'
  )
  const electronPaths = require.resolve('electron', { paths: [repo] })
  const Module = require('module')
  const orig = Module._resolveFilename
  require.cache[electronPaths] = { id: electronPaths, filename: electronPaths, loaded: true, exports: require(stub) }
  Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron') return electronPaths
    return orig.call(this, request, ...rest)
  }
}

/* --------------------------------------------------------------------------
 * 3. 假适配器（实现真实 RemoteAdapter 接口）
 * ------------------------------------------------------------------------ */
function makeAdapter() {
  const rendered = []
  const adapter = {
    id: 'web',
    platform: 'web',
    minUpdateMs: 0,
    pageChars: 4000,
    async start(host) {
      // hub 的 liveAdapter() 只在 connected 时返回 adapter
      host.onState('connected')
    },
    async renderTurn() {
      return { id: 'turn-msg-1' }
    },
    async renderPrompt(_chat, view, handle) {
      rendered.push({ key: view.key, kind: view.kind, state: view.state })
      return handle ?? { id: `prompt-${view.key}` }
    },
    async sendNotice() {
      return { id: 'notice-1' }
    },
    async sendReply() {
      return { id: 'reply-1' }
    },
    async startTyping() {},
    async stopTyping() {},
    async deleteMessage() {},
    async openDirect() {
      return undefined
    }
  }
  return { adapter, rendered }
}

const tick = () => new Promise((r) => setTimeout(r, 15))

/* --------------------------------------------------------------------------
 * 4. 跑
 * ------------------------------------------------------------------------ */
async function main() {
  const bundle = buildBundle()
  installElectronStub()
  delete require.cache[require.resolve(bundle)]
  const H = require(bundle)

  const PROMPTS = () => globalThis.__PROMPTS
  const TURNS = () => globalThis.__TURNS

  const { adapter, rendered } = makeAdapter()

  const SESSION = 'sess-hub-qa'
  const TURN = 'turn-hub-qa'

  console.log('== 手机端派发链路（行为级，真跑 hub）==')
  console.log(`  hub 源码 md5 = ${HUB_MD5_BEFORE}`)
  console.log('')

  /* 起通道 + 配对用户 + 绑定会话 */
  await H.startChannel(adapter)
  H.addBot({
    id: 'web',
    platform: 'web',
    name: '测试机器人',
    enabled: true,
    createdAt: Date.now(),
    replyMode: 'stream',
    scope: { mode: 'all' },
    users: [{ id: 'u1', name: '用户一', chatId: 'chat-1', pairedAt: Date.now() }],
    bindings: { 'chat-1': SESSION },
    settings: {}
  })
  H.initHub()

  /* ── H1/H2：dispatch_request 必须建卡 ── */
  const KEY = 'dispatch-key-1'
  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: {
      type: 'dispatch_request',
      key: KEY,
      summary: '把导出改成流式写入，另开一个做？',
      hint: '带上这次讨论的结论'
    }
  })
  await tick()

  const p = PROMPTS().get(KEY)
  const t = TURNS().get(TURN)
  check(!!p, 'H1 收到 dispatch_request → prompts 里有条目（否则手机端看不到这张卡）')
  check(p?.view.kind === 'dispatch', 'H1b 条目 kind=dispatch', String(p?.view.kind))
  check(p?.view.state === 'open', 'H1c 条目 state=open', String(p?.view.state))
  check(String(p?.view.summary).includes('流式'), 'H1d 卡上带模型给的 summary', String(p?.view.summary))
  check(p?.view.hint === '带上这次讨论的结论', 'H1e 卡上带模型给的 hint', String(p?.view.hint))
  check(t?.status === 'waiting', 'H2 turn 置为 waiting（手机才显示「等待你的决定」）', String(t?.status))

  /* ── H3/H4/H5：答复「先不用」必须收干净 ── */
  const before = rendered.filter((r) => r.key === KEY).length
  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: { type: 'interaction_resolved', key: KEY, kind: 'dispatch', newSessionId: null }
  })
  await tick()

  const still = PROMPTS().get(KEY)
  const t2 = TURNS().get(TURN)
  const after = rendered.filter((r) => r.key === KEY).length
  check(!still, 'H3 答复后 prompts 条目被删掉（早退会让它永久停在 open）', still ? '还在' : '已删')
  check(t2?.status === 'running', 'H4 答复后 turn 从 waiting 翻回 running', String(t2?.status))
  check(after > before, 'H5 卡被重画成终态（renderPrompt 次数增加）', `${before} → ${after}`)
  check(
    rendered[rendered.length - 1]?.state === 'declined',
    'H5b 无 id 无 reason → declined（用户点了先不用）',
    String(rendered[rendered.length - 1]?.state)
  )

  /* ── H6：失败（带 reason）必须画成 failed，不能显示成「已跳过」 ── */
  const KEY2 = 'dispatch-key-2'
  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: { type: 'dispatch_request', key: KEY2, summary: '第二次提议', hint: '' }
  })
  await tick()
  const p2 = PROMPTS().get(KEY2)
  check(!!p2, 'H6 第二张卡也建了 prompt')

  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: {
      type: 'interaction_resolved',
      key: KEY2,
      kind: 'dispatch',
      newSessionId: null,
      reason: '工作区被占'
    }
  })
  await tick()

  const still2 = PROMPTS().get(KEY2)
  const t3 = TURNS().get(TURN)
  const lastState = rendered[rendered.length - 1]?.state
  check(!still2, 'H6b 带 reason 也把 prompts 清掉（不因多一个字段而卡住）', still2 ? '还在' : '已删')
  check(t3?.status === 'running', 'H6c 带 reason 也让 turn 翻回 running', String(t3?.status))
  check(
    lastState === 'failed',
    'H6d 失败画成 failed（不能画成 declined——那会让用户以为是自己没点）',
    String(lastState)
  )

  /* ── H7：建成（带 id）必须画成 dispatched ── */
  const KEY3 = 'dispatch-key-3'
  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: { type: 'dispatch_request', key: KEY3, summary: '第三次提议', hint: '' }
  })
  await tick()
  H.publishChatEvent({
    turnId: TURN,
    sessionId: SESSION,
    event: { type: 'interaction_resolved', key: KEY3, kind: 'dispatch', newSessionId: 'sess-new-qa' }
  })
  await tick()
  check(
    rendered[rendered.length - 1]?.state === 'dispatched',
    'H7 建成画成 dispatched',
    String(rendered[rendered.length - 1]?.state)
  )

  /* ── 产品文件未被改动 ── */
  const after_md5 = md5(HUB)
  check(after_md5 === HUB_MD5_BEFORE, 'P1 产品 hub.ts 未被改动（插桩只发生在 dist/ 副本里）', `${HUB_MD5_BEFORE} → ${after_md5}`)

  console.log('')
  if (fails.length) {
    console.log(`==RESULT== ${fails.length} FAIL（PASS ${pass}）`)
    for (const f of fails) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log(`==RESULT== ALL PASS（${pass} 项，行为级）`)
}

main().catch((e) => {
  console.error('FATAL:', e)
  process.exit(3)
})