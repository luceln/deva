/**
 * 真机验证（dev 版插件链路）：插件写 config.json → dev 实例的模型列表不重启即更新。
 *
 * 连的是 `pnpm dev -- --remote-debugging-port=9500` 那个实例（真实主进程 + 真实渲染层）。
 * 会在 ~/.deva-plus-dev/config.json 里临时加一个 provider，结束时还原。
 *
 *   node .deva/qa/plugin-dev-live.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PORT = 9500
/**
 * 被测实例的数据目录。
 *
 * 不能写死 `~/.deva-plus-dev`：`pnpm dev` 只在调用方没设 DEVA_HOME 时才用它
 * （`main/index.ts` 的 `||=`），验证实例常常带着自己的临时目录跑。写死会让这个脚本
 * 改一个文件、读另一个实例，两边都"成功"——直到有人去看界面。
 */
const HOME = process.env.HOTVERIFY_HOME
if (!HOME) {
  console.error('缺 HOTVERIFY_HOME：填被验证实例实际用的 DEVA_HOME（看它的 config.json 在哪）')
  process.exit(2)
}
const CFG = path.join(HOME, 'config.json')
const PROVIDER_ID = 'magpie-qalive'
const GATEWAY = 'http://127.0.0.1:3425/v1'

const log = []
let failed = 0
const ok = (name, cond, evidence) => {
  if (!cond) failed++
  log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${evidence !== undefined ? ' :: ' + evidence : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:5173'))
if (!page) {
  console.error('找不到渲染层页面：dev 实例需要用 --remote-debugging-port=9500 启动')
  process.exit(2)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener('open', r))
let id = 0
const pending = new Map()
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})
const send = (method, params = {}) =>
  new Promise((res) => {
    const i = ++id
    pending.set(i, res)
    ws.send(JSON.stringify({ id: i, method, params }))
  })
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  if (r.result?.exceptionDetails) return { __err: String(r.result.exceptionDetails.exception?.description ?? '').slice(0, 300) }
  return r.result?.result?.value
}
await send('Runtime.enable')

const original = fs.readFileSync(CFG, 'utf8')

/** 界面侧的模型列表里，这个 provider 有哪些模型（走 window.deva.config.get，即渲染层看到的那份）。 */
const readProviderModels = `(async () => {
  const cfg = await window.deva.config.get()
  const hit = (cfg?.models?.providers ?? []).find((p) => p.id === ${JSON.stringify(PROVIDER_ID)})
  return hit ? hit.models.map((m) => m.id) : null
})()`

try {
  const bridge = await ev(`typeof window.deva?.config?.get === 'function'`)
  ok('连到的是真 Electron 实例', bridge === true, JSON.stringify(bridge))
  if (bridge !== true) throw new Error('不是真实例，后续无意义')

  const before = await ev(readProviderModels)
  ok('起始：界面里没有这个 provider', before === null, JSON.stringify(before))

  // 模拟插件：原子写（tmp + rename），和 lib/deva-files.mjs 的 writeJson 一致
  const cfg = JSON.parse(original)
  cfg.models ??= {}
  cfg.models.providers = [
    ...(cfg.models.providers ?? []),
    {
      id: PROVIDER_ID,
      name: 'magpie',
      kind: 'custom',
      purpose: 'llm',
      accent: '#8a8a94',
      adapter: 'openai',
      apiHost: GATEWAY,
      enabled: true,
      models: ['deepseek-v3', 'qwen3:8b'].map((m) => ({ id: m, name: m, enabled: true }))
    }
  ]
  const tmp = `${CFG}.qalive.tmp`
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2))
  fs.renameSync(tmp, CFG)

  // 不重启、不刷新页面，等界面自己更新
  let seen = null
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    seen = await ev(readProviderModels)
    if (Array.isArray(seen) && seen.length === 2) break
    await sleep(200)
  }
  ok('不重启：渲染层读到了插件写的 provider', Array.isArray(seen), JSON.stringify(seen))
  ok('不重启：两个模型都在（含带冒号的 id）', Array.isArray(seen) && seen.includes('qwen3:8b') && seen.length === 2, JSON.stringify(seen))

  /*
   * 自激回归：本进程随后自己写一次盘，界面不该出现异常反复刷新。
   * 判据用「写完之后模型列表还是这两个」——刷新循环会把插件写的内容卷掉。
   */
  const wrote = await ev(`window.deva.config.set({ theme: 'dark' }).then(r => r)`)
  ok('本进程写入成功', wrote?.ok === true, JSON.stringify(wrote))
  await sleep(1200)
  const after = await ev(readProviderModels)
  ok('自己写盘没把插件写的模型抹掉', Array.isArray(after) && after.length === 2, JSON.stringify(after))
} finally {
  fs.writeFileSync(CFG, original)
  await sleep(900)
  const gone = await ev(readProviderModels)
  ok('还原后界面里已消失', gone === null, JSON.stringify(gone))
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  if (shot.result?.data) {
    fs.mkdirSync('.loop/img', { recursive: true })
    fs.writeFileSync('.loop/img/plugin-dev-live.png', Buffer.from(shot.result.data, 'base64'))
  }
}

console.log(log.join('\n'))
console.log(`\n结论：${failed === 0 ? '全部通过' : failed + ' 条失败'}`)
process.exit(failed === 0 ? 0 : 1)
