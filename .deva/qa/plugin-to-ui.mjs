// 串联验证：magpie 勾选 → 插件真实 tick 写 config.json → DevaPlus 不重启就出现在模型列表里。
//
// 前面的两条判据各管一半：plugin-dev-e2e 只验「插件写对了文件」，hotverify-cdp 只验
// 「外部改了文件界面会刷新」，中间恰好是「插件写的那份就是界面读到的那份」这段没有任何断言。
// 这里把两半接起来：调用插件真实的 devaAgent()，然后在同一个 DevaPlus 实例上用 CDP 读渲染层。
//
//   node .deva/qa/plugin-to-ui.mjs
//
// 需要 `pnpm dev -- --remote-debugging-port=9500` 在跑。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const run = promisify(execFile)
const PLUGIN = process.env.PLUGIN_DIR ?? 'E:/magpie-agent-devaplus-dev'
const asUrl = (p) => pathToFileURL(p).href
const PORT = 9500
const HOME = path.join(os.homedir(), '.deva-plus-dev')
const CFG = path.join(HOME, 'config.json')
const SELECTION = path.join(HOME, '.magpie-agent.json')
const STATE = path.join(HOME, '.magpie-agent.state.json')
const BACKUP = path.join(HOME, '.magpie-agent.config-backup.json')
const GATEWAY = 'http://127.0.0.1:3425/v1'

const log = []
let failed = 0
const ok = (name, cond, evidence) => {
  if (!cond) failed++
  log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${evidence !== undefined ? ' :: ' + evidence : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!fs.existsSync(CFG)) {
  console.error(`找不到 ${CFG}：dev 版 DevaPlus 至少启动一次才有配置`)
  process.exit(2)
}

const original = fs.readFileSync(CFG, 'utf8')
const touched = [SELECTION, STATE, BACKUP].filter((f) => fs.existsSync(f))
const saved = touched.map((f) => [f, fs.readFileSync(f, 'utf8')])
const cleanup = () => {
  fs.writeFileSync(CFG, original)
  for (const [file, body] of saved) fs.writeFileSync(file, body)
  for (const f of [SELECTION, STATE, BACKUP]) if (!touched.includes(f)) fs.rmSync(f, { force: true })
}

// —— 连渲染层（真实例才有 window.deva）——
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:5173'))
if (!page) {
  console.error('找不到渲染层页面：dev 实例要用 --remote-debugging-port=9500 启动')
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
  if (r.result?.exceptionDetails) {
    return { __err: String(r.result.exceptionDetails.exception?.description ?? '').slice(0, 300) }
  }
  return r.result?.result?.value
}
await send('Runtime.enable')

/** 界面侧：指向网关的那个 provider 有哪些模型（走 window.deva.config.get）。 */
const readUiIds = `(async () => {
  const cfg = await window.deva.config.get()
  const hit = ((cfg?.models?.providers) ?? []).find(
    (p) => String(p.apiHost ?? '').replace(/\\/+$/, '') === ${JSON.stringify(GATEWAY.replace(/\/+$/, ''))}
  )
  return hit ? hit.models.map((m) => m.id) : null
})()`

try {
  const bridge = await ev(`typeof window.deva?.config?.get === 'function'`)
  ok('连到的是真 Electron 实例', bridge === true, JSON.stringify(bridge))
  if (bridge !== true) throw new Error('不是真实例，后续无意义')

  const before = await ev(readUiIds)
  ok('起始：界面里还没有网关 provider', before === null, JSON.stringify(before))

  // —— magpie 勾选：写它自己格式的选择文件，然后跑插件真实入口 ——
  const picked = ['deepseek-v3', 'qwen3:8b']
  fs.writeFileSync(
    SELECTION,
    JSON.stringify(
      {
        models: picked.map((m) => ({ id: m, name: m })),
        gateway: { url: GATEWAY, key: 'qa-gateway-key' }
      },
      null,
      2
    )
  )
  fs.rmSync(STATE, { force: true })
  fs.rmSync(BACKUP, { force: true })

  const script = `
    const fs = await import('node:fs')
    const { default: agent } = await import(${JSON.stringify(asUrl(PLUGIN + '/index.mjs'))})
    await agent({ client: { app: { log: () => ({ catch() {} }) } } })
    /*
     * devaAgent() 只是 start() 的包装，真正的 tick 是 loop() 里 fire-and-forget 的异步任务。
     * 而 tick 里写 state 是在**处理完网关密钥之后**——那一步在 Windows 上要先解 DPAPI
     * （跑一条 PowerShell）再查进程是否在运行（又一条）。固定等几秒会让 state 有时没写成，
     * 而断开那支的入口正是 \`if (!state) return\`：看起来像「断开不生效」，实际是上一次没记完账。
     * 所以这里让子进程盯到 state 真的落盘再退出。
     */
    const done = () => fs.existsSync(${JSON.stringify(STATE)})
    const deadline = Date.now() + 25000
    while (Date.now() < deadline && !done()) await new Promise((r) => setTimeout(r, 200))
    process.exit(0)
  `
  await run(process.execPath, ['--input-type=module', '-e', script], { timeout: 60000 })

  // 插件已经写完了文件；这里只等 Deva 的 watcher 消费，不重启、不刷新页面
  let ui = null
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    ui = await ev(readUiIds)
    if (Array.isArray(ui) && ui.length === picked.length) break
    await sleep(200)
  }
  ok('插件 tick 之后，界面不重启就出现网关 provider', Array.isArray(ui), JSON.stringify(ui))
  ok('界面读到的正是勾选的那两个模型', Array.isArray(ui) && picked.every((m) => ui.includes(m)), JSON.stringify(ui))

  // —— 主进程侧也要认：发送链路的可用性判定走 getConfig()，不只是界面显示 ——
  const resolvable = await ev(`(async () => {
    const cfg = await window.deva.config.get()
    const p = ((cfg?.models?.providers) ?? []).find((x) => String(x.apiHost ?? '').includes('3425'))
    if (!p) return null
    return { id: p.id, models: p.models.map((m) => m.id) }
  })()`)
  ok('主进程内存里也是这份配置（发送链路读同一处）', resolvable?.models?.length === picked.length, JSON.stringify(resolvable))
} finally {
  fs.rmSync(SELECTION, { force: true })
  // 走插件自己的还原路径，而不是直接写回原始字节：断开逻辑本身也要覆盖
  try {
    const script = `
      const fs = await import('node:fs')
      const { default: agent } = await import(${JSON.stringify(asUrl(PLUGIN + '/index.mjs'))})
      await agent({ client: { app: { log: () => ({ catch() {} }) } } })
      /*
       * devaAgent() 返回时 tick 才刚发出去（loop() 里是 fire-and-forget 的异步任务），
       * 而断开这一支写回还原之后还要调 devaRunning()（Windows 上是一条 PowerShell，
       * 自带 8 秒上限）。固定等一个时长必然时快时慢，所以让子进程自己盯文件：
       * 网关 provider 真的从磁盘上消失了才退出。
       */
      const gone = () => {
        try {
          const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(CFG)}, 'utf8'))
          return !((cfg?.models?.providers) ?? []).some((p) => String(p.apiHost ?? '').includes('3425'))
        } catch {
          return false
        }
      }
      const deadline = Date.now() + 20000
      while (Date.now() < deadline && !gone()) await new Promise((r) => setTimeout(r, 200))
      process.exit(0)
    `
    await run(process.execPath, ['--input-type=module', '-e', script], { timeout: 30000 })
    /*
     * 两段等待分开：先等磁盘上还原真的发生（这一段取决于插件那条 PowerShell 什么时候回来），
     * 再等 Deva 的 watcher 把结果推上来。合并成一次固定等待就会时快时慢。
     */
    const stillInFile = () => {
      try {
        const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'))
        return ((cfg?.models?.providers) ?? []).some((p) => String(p.apiHost ?? '').includes('3425'))
      } catch {
        return false
      }
    }
    const fileDeadline = Date.now() + 15000
    while (Date.now() < fileDeadline && stillInFile()) await sleep(200)
    ok('断开后磁盘上的网关 provider 已被还原', !stillInFile())

    let gone = null
    const uiDeadline = Date.now() + 8000
    while (Date.now() < uiDeadline) {
      gone = await ev(readUiIds)
      if (gone === null) break
      await sleep(200)
    }
    ok('断开后界面里即时消失（同样不用重启）', gone === null, JSON.stringify(gone))
  } catch (e) {
    ok('断开后界面里即时消失（同样不用重启）', false, String(e?.message ?? e))
  }
  cleanup()
}

console.log(log.join('\n'))
console.log(`\n结论：${failed === 0 ? '全部通过' : failed + ' 条失败'}`)
process.exit(failed === 0 ? 0 : 1)
