/**
 * 判据：`chat:create-session` 缺省 `modelRef` 的模型回退，以及「无可用模型」时不再崩。
 *
 * 复现真机 bug：协议里 `modelRef` 可选，远程通道 / 脚本入口可不带；早先它被空串直接塞进
 * `ensureSession({ model })`，之后每轮 `resolveModelRef('', config)` 解析不出、`config` 缺省时
 * 得 undefined → 读 `.providerId` 崩，且错误被写进会话。
 *
 * 被测行为：
 *   - 不传 modelRef → 落库 `model` 非空且等于当前 activeModelId（能解析、`providerId` 不 undefined）；
 *   - modelRef 指向不存在的模型 → 返回错误、不建会话（不建注定跑不起来的会话）；
 *   - 没有默认模型 → 返回错误、不建会话；
 *   - 无可用模型时发消息 → 不抛（不崩）、不把用户消息/错误写进会话。
 *
 * 做法：真跑 `chat.ts` 的 `registerChatIpc`（electron 桩把 `ipcMain.handle` 收进一张表里），
 * 每个场景独立子进程 + 独立临时 DEVA_HOME（**不碰真实 ~/.deva-plus**）。
 *
 * 用法：`node .deva/qa/check-create-session-model.cjs`（退出码 0 = 全过）。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const cp = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SHARED_STUB = path.join(QA, 'stubs', 'electron.cjs')
const DIST = path.join(QA, 'dist', 'create-session-model')

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fails.push(name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : ''))
    console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}

/** electron 桩：复用共享桩的 safeStorage/app，补一个把 ipcMain.handle 收进全局表里的壳。 */
function writeStub() {
  fs.mkdirSync(DIST, { recursive: true })
  const file = path.join(DIST, 'electron-stub.cjs')
  fs.writeFileSync(
    file,
    `const base = require(${JSON.stringify(SHARED_STUB)})
const handlers = new Map()
globalThis.__ipcHandlers = handlers
const ipcMain = {
  handle: (ch, fn) => handlers.set(ch, fn),
  removeHandler: (ch) => handlers.delete(ch),
  on: () => {},
  once: () => {},
  removeAllListeners: () => {}
}
module.exports = { ...base, ipcMain }
`
  )
  return file
}

function buildBundle(stub) {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  const J = (p) => JSON.stringify(path.join(SRC, 'main/services', p))
  fs.writeFileSync(
    entry,
    [
      `export { registerChatIpc } from ${J('chat.ts')}`,
      `export { sendMessage } from ${J('chat-turns.ts')}`,
      `export { ensureSession, getSession } from ${J('chat-store.ts')}`,
      `export { resolveModelRef } from ${J('model-resolve.ts')}`
    ].join('\n')
  )
  const out = path.join(DIST, 'bundle.cjs')
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: stub },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  return out
}

/** 临时 home + config.json（决定 activeModelId 与 providers）。 */
function makeHome(tag, cfg) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `deva-model-${tag}-`))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2))
  return home
}

/** 在独立子进程里跑一段场景代码，回传它 process.stdout 里的 '@@...' JSON。 */
function runChild(bundle, home, code) {
  const wrapped = `;(async () => {\n${code}\n})().catch((e) => { console.log('@@' + JSON.stringify({ threw: String((e && e.message) || e) })) })`
  const env = {
    ...process.env,
    DEVA_HOME: home,
    TEST_HOME: home,
    TEST_APPDATA: path.join(home, 'appdata'),
    TEST_APP_PATH: REPO
  }
  const out = cp.execFileSync(process.execPath, ['-e', wrapped], { env, encoding: 'utf8' })
  const at = out.indexOf('@@')
  return JSON.parse(out.slice(at + 2))
}

const PROV = { models: { providers: [{ id: 'p1', adapter: 'openai', apiHost: 'http://127.0.0.1:1', models: [{ id: 'm1' }] }], activeModelId: 'p1:m1' } }
const NO_MODEL = { models: { providers: [], activeModelId: '' } }

function main() {
  const stub = writeStub()
  const bundle = buildBundle(stub)

  const mkSession = (sid, extra = '{}') =>
    `const api = require(${JSON.stringify(bundle)})
api.registerChatIpc(() => null)
const h = globalThis.__ipcHandlers.get('chat:create-session')
const r = h(null, { sessionId: ${JSON.stringify(sid)}, workspaceRoot: null, personaId: null, focusRoot: null, seed: { kind: 'none' }, revision: 0, ...${extra} })
const s = api.getSession(${JSON.stringify(sid)})
const resolved = s && s.model ? api.resolveModelRef(s.model, undefined) : null
console.log('@@' + JSON.stringify({ r, model: s ? s.model : null, resolved }))`

  // 判据 1：不传 modelRef → model 非空且等于 activeModelId，且解析得到有效 providerId
  {
    const home = makeHome('s1', PROV)
    const r = runChild(bundle, home, mkSession('s1'))
    ok(r.r && r.r.ok === true, '判据1a：不传 modelRef 建会话不报错', r.r)
    ok(typeof r.model === 'string' && r.model === 'p1:m1', '判据1b：落库 model 非空且等于 activeModelId', r.model)
    ok(r.resolved && r.resolved.providerId === 'p1' && r.resolved.model === 'm1', '判据1c：该 model 能解析出 providerId（此后每轮不会再抛 providerId）', r.resolved)
  }
  // 判据 2：modelRef 指向不存在的模型 → 报错、不建会话
  {
    const home = makeHome('s2', PROV)
    const r = runChild(bundle, home, mkSession('s2', `{ modelRef: 'ghost:nope' }`))
    ok(r.r && r.r.ok === false && typeof r.r.error === 'string' && r.r.error.length > 0, '判据2a：坏 modelRef 返回错误', r.r)
    ok(r.model === null, '判据2b：坏 modelRef 不建会话（不留下注定跑不起来的会话）', r.model)
  }
  // 判据 3：没有默认模型 → 报错、不建会话
  {
    const home = makeHome('s3', NO_MODEL)
    const r = runChild(bundle, home, mkSession('s3'))
    ok(r.r && r.r.ok === false && typeof r.r.error === 'string', '判据3a：无默认模型返回错误', r.r)
    ok(r.model === null, '判据3b：无默认模型不建会话', r.model)
  }
  // 判据 4：无可用模型时发消息 → 不抛（不崩）、不把用户消息 / 错误写进会话
  {
    const home = makeHome('s4', NO_MODEL)
    const code = `const api = require(${JSON.stringify(bundle)})
api.ensureSession('sx')
const before = api.getSession('sx').messages.length
let threw = null, out = null
try { out = await api.sendMessage({ sessionId: 'sx', text: 'hi', model: undefined, workspaceRoot: null, attachments: [] }) }
catch (e) { threw = String((e && e.message) || e) }
const s = api.getSession('sx')
console.log('@@' + JSON.stringify({ threw, turnId: out && out.turnId, before, after: s.messages.length, notices: (s.notices || []).length }))`
    const r = runChild(bundle, home, code)
    ok(!r.threw, '判据4a：无可用模型发消息不抛异常（不崩）', r.threw)
    ok(typeof r.turnId === 'string' && r.turnId.length > 0, '判据4b：正常返回 turnId（一次性错误事件路径）', r.turnId)
    ok(r.after === r.before, '判据4c：不把用户消息写进会话（不重复显示）', { before: r.before, after: r.after })
    ok(r.notices === 0, '判据4d：不把内部错误落成会话 notices', r.notices)
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

main()