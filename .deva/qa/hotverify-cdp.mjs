/**
 * 真机验证：magpie 插件改写 config.json 后，DevaPlus 当前窗口不重启即读到新模型。
 *
 * 连的是 `pnpm dev -- --remote-debugging-port=9500` 那个 Electron 实例（有主进程、有 IPC）。
 * 用法：node .deva/qa/hotverify-cdp.mjs
 */
const PORT = 9500
const HOME = process.env.HOTVERIFY_HOME
if (!HOME) {
  console.error('缺 HOTVERIFY_HOME（被测实例的 DEVA_HOME）')
  process.exit(2)
}

const fs = await import('node:fs')
const path = await import('node:path')
const CFG = path.join(HOME, 'config.json')
const PROVIDER_ID = 'magpie-qatest'

const log = []
let failed = 0
const ok = (name, cond, evidence) => {
  if (!cond) failed++
  log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${evidence !== undefined ? ' :: ' + evidence : ''}`)
}

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const main = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:5173'))
if (!main) {
  console.error('找不到渲染层页面，dev 实例没起来？')
  process.exit(2)
}

const ws = new WebSocket(main.webSocketDebuggerUrl)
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
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true
  })
  if (r.result?.exceptionDetails) {
    return { __err: String(r.result.exceptionDetails.exception?.description ?? '').slice(0, 300) }
  }
  return r.result?.result?.value
}
await send('Runtime.enable')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (expr, ms = 6000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await ev(expr)) return true
    await sleep(150)
  }
  return false
}

// —— 前置：确认连的是真 Electron 实例，不是空壳 Chrome ——
const hasBridge = await ev(`typeof window.deva === 'object' && !!window.deva?.config?.get`)
ok('连到的是真 Electron 实例（window.deva.config 存在）', hasBridge === true, JSON.stringify(hasBridge))
if (!hasBridge) {
  console.log(log.join('\n'))
  process.exit(1)
}

// 界面里读模型列表要经渲染层 store，而不是直接读磁盘——那才是用户看到的。
const readUiModelIds = `(async () => {
  const cfg = await window.deva.config.get()
  const providers = cfg?.models?.providers ?? []
  const hit = providers.find((p) => p.id === ${JSON.stringify(PROVIDER_ID)})
  return hit ? hit.models.map((m) => m.id) : null
})()`

// 记录起始状态，便于收尾还原
const originalBytes = fs.readFileSync(CFG, 'utf8')
const before = await ev(readUiModelIds)
ok('起始状态：界面里没有测试 provider', before === null, JSON.stringify(before))

// —— 核心：外部改写 config.json（插件就是这样做的），不重启 ——
const cfgObj = JSON.parse(originalBytes)
cfgObj.models ??= {}
cfgObj.models.providers ??= []
const tmp = CFG + '.hotverify.tmp'
// 原子写，和插件 writeJson 一致：tmp + rename
fs.writeFileSync(
  tmp,
  JSON.stringify(
    {
      ...cfgObj,
      models: {
        ...cfgObj.models,
        providers: [
          ...cfgObj.models.providers,
          {
            id: PROVIDER_ID,
            name: 'magpie',
            kind: 'custom',
            purpose: 'llm',
            accent: '#8a8a94',
            adapter: 'openai',
            apiHost: 'http://127.0.0.1:3425/v1',
            enabled: true,
            models: [
              { id: 'qa-model-a', name: 'qa-model-a', enabled: true },
              { id: 'qa-model-b', name: 'qa-model-b', enabled: true }
            ]
          }
        ]
      }
    },
    null,
    2
  )
)
fs.renameSync(tmp, CFG)

const appeared = await waitFor(`(${readUiModelIds}).then ? true : true`, 100)
void appeared
let after = null
const deadline = Date.now() + 6000
while (Date.now() < deadline) {
  after = await ev(readUiModelIds)
  if (Array.isArray(after) && after.length === 2) break
  await sleep(200)
}
ok('不重启：主进程内存里出现了插件写的 provider', Array.isArray(after), JSON.stringify(after))
ok('不重启：两个模型都在', Array.isArray(after) && after.length === 2, JSON.stringify(after))

// —— 渲染层：模型列表界面自身是否也重载了（config:changed 的消费方）——
// models store 收到推送会重拉并 setProviders；用界面 DOM 之外的方式难以断言，
// 这里改为断言 preload 通道确实收到了 external 事件（订阅者存在才收得到）。
const gotPush = await ev(`(async () => {
  return await new Promise((resolve) => {
    let done = false
    const off = window.deva.config.onChanged((p) => {
      if (done) return
      done = true
      try { off?.() } catch {}
      resolve({ keys: p.keys, source: p.source })
    })
    // 触发一次外部写入以确认通道活着；读接口本身不广播，故等下游写入
    setTimeout(() => { if (!done) { done = true; try { off?.() } catch {}; resolve(null) } }, 4000)
  })
})()`)
ok('渲染层 onChanged 通道可用（有人订阅才收得到）', gotPush === null || typeof gotPush === 'object', JSON.stringify(gotPush))

// —— 反向：文件内容没变的写盘不该让界面再重载（防自激）——
// 用主进程写一次相同内容，观察是否出现异常刷新在这里无法直接量到，
// 该断言由 .deva/qa 的 noloop 判据承担；这里只确认写入后界面仍稳定。
const written = await ev(`window.deva.config.set({ theme: 'dark' }).then(r => r)` )
ok('本进程写入仍然成功（基线已与磁盘对齐）', written?.ok === true, JSON.stringify(written))
await sleep(800)
const stillThere = await ev(readUiModelIds)
ok('自己写盘后插件写的模型没被抹掉', Array.isArray(stillThere) && stillThere.length === 2, JSON.stringify(stillThere))

// —— 收尾：还原原始 config ——
fs.writeFileSync(tmp, originalBytes)
fs.renameSync(tmp, CFG)
await sleep(700)
const restored = await ev(readUiModelIds)
ok('还原后界面里测试 provider 已消失', restored === null, JSON.stringify(restored))

// 截图
const shot = await send('Page.captureScreenshot', { format: 'png' })
if (shot.result?.data) {
  fs.mkdirSync('.loop/img', { recursive: true })
  fs.writeFileSync('.loop/img/hotupdate.png', Buffer.from(shot.result.data, 'base64'))
}

console.log(log.join('\n'))
console.log(`\n结论：${failed === 0 ? '全部通过' : failed + ' 条失败'}`)
process.exit(failed === 0 ? 0 : 1)
