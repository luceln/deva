/**
 * 判据：换中转地址（自建 ⇄ 官方）后必须提示「已配对的手机需要重新扫码」，没有已配对设备时**静默**。
 *
 * ## 为什么要这条
 *
 * 每次改中转地址，主进程 `phone:set-relay` 都会 `cancelPairTickets(true)` 把旧票据作废 ——
 * 已配对的手机旧链接当场失效。用户不知道就断在那儿。所以地址一变必须提醒；反过来，
 * 没有已配对手机时提醒纯属噪音，不能弹。
 *
 * ## 覆盖
 *
 *  - 入口②：分段控件直接切「官方中转」（这条连保存都不用点，最易断手机）；
 *  - 入口②'：自建保存按钮换一个新地址；
 *  - 无设备：上面两个入口都**不该**出 warning（只有 success）；
 *  - 入口①：「保存按钮 + official 模式」在当前 UI 下**不可达**（保存按钮长在 `mode === 'self'` 块里），
 *    只能做静态校验（见文件末尾 STATIC 段）：确认那个分支也写了同样的 guard。
 *
 * ## toast 判定
 *
 * 只认 `.toast--warning` 且文案是 `phone.relay.rescan`，判定前先等屏上 toast 数归零
 * （否则上一条 success 还在，会把条数数错 —— 上轮就在这里假通过过一次）。
 *
 * 用法：
 *   node .deva/qa/check-relay-rescan-toast.mjs --devices=0
 *   node .deva/qa/check-relay-rescan-toast.mjs --devices=1 [--remove-device] [--cleanup]
 */
import { readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const flag = (name, def = false) => (argv.includes(`--${name}`) ? true : def)
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.split('=')[1] : def
}
const EXPECT_DEVICES = Number(opt('devices', '0'))
const REMOVE_DEVICE = flag('remove-device')
const CLEANUP = flag('cleanup')
const SHOTS = '.deva/qa/dist/relay-qr'
const RESCAN = '地址变了，已配对的手机需要重新扫码连接'
const SAVED_OFFICIAL = '已切回官方中转'

const PORT = 9500
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const main = list.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:5173'))
if (!main) {
  console.log('FAIL 找不到 dev 页面：先跑 pnpm dev -- --remote-debugging-port=9500')
  process.exit(1)
}
const ws = new WebSocket(main.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener('open', r))
let seq = 0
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
    const i = ++seq
    pending.set(i, res)
    ws.send(JSON.stringify({ id: i, method, params }))
  })
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description || '').slice(0, 400))
  return r.result?.result?.value
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
await send('Runtime.enable')
await send('Page.enable')

const log = []
const ok = (name, cond, extra) => log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra === undefined ? '' : ` :: ${extra}`}`)
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  if (r.result?.data) writeFileSync(`${SHOTS}/${name}.png`, Buffer.from(r.result.data, 'base64'))
}

const clickText = (text, sel = 'button') =>
  ev(`(() => {
    const el = Array.from(document.querySelectorAll(${JSON.stringify(sel)})).find(e => e.textContent.trim().includes(${JSON.stringify(text)}))
    if (!el) return 'not-found'
    el.click(); return 'clicked'
  })()`)

const setAddress = (value) =>
  ev(`(() => {
    const inp = Array.from(document.querySelectorAll('input.cf-input')).find(i => (i.placeholder || '').includes('https'))
    if (!inp) return 'no-input'
    const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    set.call(inp, ${JSON.stringify(value)})
    inp.dispatchEvent(new Event('input', { bubbles: true }))
    return inp.value
  })()`)

/** 屏上所有 toast：variant + 文案。 */
const toasts = () =>
  ev(`Array.from(document.querySelectorAll('.toast')).map(t => ({
    variant: (String(t.className).match(/toast--(\\w+)/) || [])[1] || 'default',
    msg: (t.querySelector('.toast__msg') || {}).textContent || ''
  }))`)

/** 判定前清屏：等 toast 数归零（有就先按关闭按钮点掉，别干等 3.5 秒）。 */
const waitToastClear = async (limitMs = 6000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < limitMs) {
    const n = await ev(`document.querySelectorAll('.toast').length`)
    if (n === 0) return true
    await ev(`Array.from(document.querySelectorAll('.toast__close')).forEach(b => b.click())`)
    await wait(150)
  }
  return false
}

/** 触发动作后收 toast（最多等 2.5 秒让它们都冒出来）。 */
const captureToasts = async () => {
  const t0 = Date.now()
  let last = []
  while (Date.now() - t0 < 2500) {
    last = await toasts()
    await wait(120)
    const n = await ev(`document.querySelectorAll('.toast').length`)
    if (n > 0) {
      await wait(400) // 多给 400ms，双 toast（success + warning）几乎同时 push
      return await toasts()
    }
  }
  return last
}

const hasWarning = (arr) => arr.some((t) => t.variant === 'warning' && t.msg.includes(RESCAN))
const hasSuccess = (arr) => arr.some((t) => t.variant === 'success')

/* ── 就位：进「手机」面板（已添加就直接用，未添加则添加） ── */
await send('Page.navigate', { url: 'http://127.0.0.1:5173/' })
await wait(5000)
await ev(`(() => {
  const nav = Array.from(document.querySelectorAll('.cf-navbtn')).find(b => b.getAttribute('aria-label') === '手机')
  if (nav) nav.click()
})()`)
await wait(1200)
let st = await ev(`window.deva.phone.getState()`)
if (!st.added) {
  await ev(`document.querySelector('.cf-rail__addbtn').click()`)
  await wait(600)
  ok('加号菜单里有「Deva 手机版」', (await clickText('Deva 手机版', '.cf-addmenu__item')) === 'clicked')
  await wait(3500)
  st = await ev(`window.deva.phone.getState()`)
}
ok('已添加并启用 Deva 手机版', st.added === true && st.enabled === true, JSON.stringify({ added: st.added, enabled: st.enabled }))
ok(`设备数 = ${EXPECT_DEVICES}（前置数据）`, st.devices.length === EXPECT_DEVICES, `实际 ${st.devices.length}`)

/* 前置：归一到「自建」模式（后面要测切官方）。走界面，不用 IPC 写。 */
const ensureSelf = async () => {
  if ((await ev(`window.deva.phone.getState()`)).relayUrl !== '') return
  await clickText('自建中转', '.cf-seg__opt')
  await wait(400)
  await setAddress('https://127.0.0.9:9')
  await wait(150)
  await clickText('保存并重新生成二维码')
  await waitToastClear()
  await wait(600)
}
await ensureSelf()
ok('前置：已处于自建中转', (await ev(`window.deva.phone.getState()`)).relayUrl !== '')

/* ── 入口②：分段控件直接切「官方中转」 ── */
await waitToastClear()
ok('切官方前屏上无 toast', (await ev(`document.querySelectorAll('.toast').length`)) === 0)
await clickText('官方中转', '.cf-seg__opt')
const tSeg = await captureToasts()
ok('入口② 切官方：有 success', hasSuccess(tSeg), JSON.stringify(tSeg))
ok(`入口② 切官方：${EXPECT_DEVICES > 0 ? '有' : '无'}重扫 warning`, hasWarning(tSeg) === EXPECT_DEVICES > 0, JSON.stringify(tSeg))
if (EXPECT_DEVICES > 0) {
  const w = tSeg.find((t) => t.variant === 'warning')
  ok('入口② warning 文案是「需重新扫码」', !!w && w.msg.includes(RESCAN), w ? w.msg : 'none')
}
await shot(`toast-seg-official-${EXPECT_DEVICES}`)
ok('入口② 配置真的切回官方（relayUrl 空）', (await ev(`window.deva.phone.getState()`)).relayUrl === '')

/* ── 入口②'：自建保存按钮换一个新地址 ── */
await waitToastClear()
await clickText('自建中转', '.cf-seg__opt')
await wait(400)
await setAddress('https://127.0.0.8:9')
await wait(150)
ok('自建地址框可写', (await ev(`(() => {
  const i = Array.from(document.querySelectorAll('input.cf-input')).find(x => (x.placeholder||'').includes('https'))
  return i ? i.value : null
})()`)) === 'https://127.0.0.8:9')
await clickText('保存并重新生成二维码')
const tSave = await captureToasts()
ok('入口②\' 保存自建：有 success', hasSuccess(tSave), JSON.stringify(tSave))
ok(`入口②\' 保存自建：${EXPECT_DEVICES > 0 ? '有' : '无'}重扫 warning`, hasWarning(tSave) === EXPECT_DEVICES > 0, JSON.stringify(tSave))
await shot(`toast-save-self-${EXPECT_DEVICES}`)

/* ── 可选：移除设备后复验静默（同一会话内，验 devices=0 的静默） ── */
if (REMOVE_DEVICE) {
  const n0 = (await ev(`window.deva.phone.getState()`)).devices.length
  const clicked = await ev(`(() => {
    const b = document.querySelector('.cf-rowdel'); if (!b) return 'no-btn'; b.click(); return 'clicked'
  })()`)
  ok('设备行有移除按钮', clicked === 'clicked')
  await wait(500)
  const confirmed = await clickText('移除', '.btn')
  ok('移除对话框可确认', confirmed === 'clicked')
  for (let i = 0; i < 30 && (await ev(`window.deva.phone.getState()`)).devices.length !== 0; i++) await wait(150)
  ok('设备已移除（devices=0）', (await ev(`window.deva.phone.getState()`)).devices.length === 0, `${n0} → ${(await ev(`window.deva.phone.getState()`)).devices.length}`)

  await waitToastClear()
  await clickText('自建中转', '.cf-seg__opt')
  await wait(400)
  await setAddress('https://127.0.0.7:9')
  await wait(150)
  await clickText('保存并重新生成二维码')
  const tSilent = await captureToasts()
  ok('无设备：保存自建只 success、无 warning', hasSuccess(tSilent) && !hasWarning(tSilent), JSON.stringify(tSilent))
  await waitToastClear()
  await clickText('官方中转', '.cf-seg__opt')
  const tSilent2 = await captureToasts()
  ok('无设备：切官方只 success、无 warning', hasSuccess(tSilent2) && !hasWarning(tSilent2), JSON.stringify(tSilent2))
}

/* ── STATIC：入口①（保存按钮 + official 模式）不可达，只能静态确认分支里也写了 guard ── */
const src = readFileSync('apps/desktop/src/renderer/src/redesign/PhoneRelaySection.tsx', 'utf8')
const officialSaveBranch = /if \(mode === 'official'\) \{[\s\S]*?if \(before !== '' && state\.devices\.length > 0\)[\s\S]*?phone\.relay\.rescan[\s\S]*?return\s*\n\s*\}/.test(src)
ok('STATIC 入口①（save/ official 分支）也带 before + devices 的 guard', officialSaveBranch)
const segBranch = /if \(m === 'official' && state\.relayUrl\) \{[\s\S]*?if \(before !== '' && state\.devices\.length > 0\)[\s\S]*?phone\.relay\.rescan/.test(src)
ok('STATIC 入口②（switchMode/ official 分支）带同样 guard', segBranch)

/* ── 清理 ── */
if (CLEANUP) {
  const removed = await ev(`window.deva.phone.remove()`)
  ok('清理：已删除 Deva 手机版', removed.added === false, JSON.stringify({ added: removed.added }))
}

console.log(log.join('\n'))
console.log(`\n结果：PASS ${log.filter((l) => l.startsWith('PASS')).length} / FAIL ${log.filter((l) => l.startsWith('FAIL')).length}`)
console.log(`截图：${SHOTS}/toast-*.png`)
ws.close()
process.exit(log.some((l) => l.startsWith('FAIL')) ? 1 : 0)
