/**
 * 判据：换中转地址后「保存并重新生成二维码」必须当场换码（#31 真机缺陷复查）。
 *
 * ## 守什么
 *
 * 保存一个**不同**的地址后，二维码必须立刻变成新码、且**编的是新值**：
 * 旧码里的票据已被主进程 `cancelPairTickets(true)` 作废，扫旧码必挂「二维码已失效」。
 * 只看「图片变了」不够 —— 必须用 jsQR 解码出里面的 host，逐条比对新旧地址。
 *
 * ## 怎么验
 *
 * 连 dev 实例（需先 `pnpm dev -- --remote-debugging-port=9500`），**走界面**：
 * 添加「Deva 手机版」→ 点「保存并重新生成二维码」→ 5 秒内取码 → md5 + jsQR 解码。
 * 覆盖四条：换成另一个自建地址 / 再换一个 / 切回官方 / 面板收着时保存再展开。
 *
 * ## 数据
 *
 * 用 `127.0.0.x:9`（discard 端口，连接立刻被拒）而不是真服务器：出码不依赖网络，
 * 这样本机离线也能验，且几个地址一眼能分辨。跑完 `phone.remove()` 清掉。
 *
 * ## 反向（必须红）
 *
 * 撤掉修复（`PhonePane.tsx` 里 `useQr` 不带 `relayUrl`）再跑：②③④ 全红（实测 6 FAIL / 15 PASS），
 * 第 ⑤ 条「收起再展开」修与不修都过 —— 展开本来就靠 `active` 变化重新取码，它验的是另一条路径。
 *
 * 用法：node .deva/qa/check-relay-qr-rebuild.mjs
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

const PORT = 9500
const SHOTS = '.deva/qa/dist/relay-qr'
const JSQR = readFileSync('node_modules/jsqr/dist/jsQR.js', 'utf8')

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
mkdirSync(SHOTS, { recursive: true })

const log = []
const ok = (name, cond, extra) => {
  log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra === undefined ? '' : ` :: ${extra}`}`)
  return cond
}
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  if (r.result?.data) writeFileSync(`${SHOTS}/${name}.png`, Buffer.from(r.result.data, 'base64'))
}

/* ── 页面侧小工具：都是「真点」「真派事件」，不直接改 DOM 值 ── */
const clickText = (text, sel = 'button') =>
  ev(`(() => {
    const el = Array.from(document.querySelectorAll(${JSON.stringify(sel)})).find(e => e.textContent.trim().includes(${JSON.stringify(text)}))
    if (!el) return 'not-found'
    el.click()
    return 'clicked'
  })()`)

/**
 * 取二维码 <img> 的 dataURL。
 * 必须用 `alt="QR"` 锁定真码：取码中/失败时那块会换成**占位二维码**（`src` 为空时 `QrBox` 画的是占位图），
 * 按「任意 data:image/png」抓会抓到占位图 —— md5 变了、却解不出内容，正是假绿的形态。
 */
const qrDataUrl = () =>
  ev(`(() => {
    const img = document.querySelector('.phone-qr img[alt="QR"]')
    return img ? img.src : null
  })()`)

const md5 = (dataUrl) => createHash('md5').update(Buffer.from(dataUrl.split(',')[1], 'base64')).digest('hex')

/** 在页面里解码二维码（jsQR 注进页面，画到画布上取像素，不落盘）。 */
const ensureJsQr = () => ev(`(() => { if (!window.jsQR) { ${JSQR}; window.__jsqr = window.jsQR } return typeof window.jsQR })()`)
const decode = (dataUrl) =>
  !dataUrl ? null : ev(`(async () => {
    const img = new Image()
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = ${JSON.stringify(dataUrl)} })
    const c = document.createElement('canvas')
    c.width = img.width; c.height = img.height
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const d = ctx.getImageData(0, 0, c.width, c.height)
    const r = window.jsQR(d.data, d.width, d.height)
    return r ? r.data : null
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

/**
 * 等二维码「变成 md5 不同的新图 **且** 解出的 host 满足 expect」。
 * 只比 md5 会假绿（占位图、加载中的遮罩都会让字节变），所以解码判定必须在循环里。
 */
const waitNewQr = async (prevMd5, expect, limitMs = 5000) => {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < limitMs) {
    const u = await qrDataUrl()
    if (u) {
      const m = md5(u)
      if (m !== prevMd5) {
        const data = await decode(u)
        const host = hostOf(data)
        last = { url: u, md5: m, data, host, elapsed: Date.now() - t0 }
        if (expect(host, data)) return last
      }
    }
    await wait(120)
  }
  return { ...(last || { url: null, md5: null, data: null, host: null }), elapsed: Date.now() - t0, timeout: true }
}

/** 等真二维码出现（面板刚展开/刚切方式时那块是占位图或暂无 img），超时返回 null。 */
const waitQr = async (limitMs = 8000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < limitMs) {
    const u = await qrDataUrl()
    if (u) return u
    await wait(150)
  }
  return null
}

/** host 是否在编码数据里（新码应当包含新 host，不含旧 host）。 */
const hostOf = (data) => {
  try {
    return new URL(data.split('#')[0]).host
  } catch {
    return null
  }
}

/* ── 准备：把「手机」面板点到位（幂等） ── */
await send('Page.navigate', { url: 'http://127.0.0.1:5173/' })
await wait(5000)
await ensureJsQr()

/**
 * 幂等就位：不管上次跑完 / 跑挂留下什么状态都能接住。
 * 反向验证那次（故意回退修复）结束时环境永远不是空的：已添加手机版、`relayUrl` 可能非空、
 * 二维码区可能收着 —— 这些都要能处理，不能因 `qrDataUrl()` 返回 null 就 `md5(null)` 崩。
 */
const ensureReady = async () => {
  /* 点「手机」图标（图标栏 cf-navbtn，aria-label=手机），重复点无副作用 */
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

  /* 二维码区不在（面板收着 / 已配对）→ 点「连接新手机」展开 */
  if (!(await ev(`!!document.querySelector('.phone-qr')`))) {
    await clickText('连接新手机')
    await wait(1000)
  }
  ok('.phone-qr 在（二维码区已展开）', (await ev(`!!document.querySelector('.phone-qr')`)) === true)

  /* 归一到官方中转：上次可能停在自建，走界面切回（不直接写 IPC） */
  if ((await ev(`window.deva.phone.getState()`)).relayUrl !== '') {
    await clickText('官方中转', '.cf-seg__opt')
    for (let i = 0; i < 40 && (await ev(`window.deva.phone.getState()`)).relayUrl !== ''; i++) await wait(150)
    await wait(600)
  }
  ok('初始是官方中转', (await ev(`window.deva.phone.getState()`)).relayUrl === '')
}

await ensureReady()

/* ── ① 官方码（基线） ── */
const url0 = await waitQr()
ok('面板里已经有二维码', !!url0)
const md0 = url0 ? md5(url0) : null
const data0 = await decode(url0)
ok('官方码能解码', !!data0, data0 ? `${data0.slice(0, 60)}…` : 'null')
ok('官方码 host 是官方中转', hostOf(data0) !== null && !hostOf(data0).startsWith('127.'), hostOf(data0))
await shot('01-official')

/* ── ② 保存自建 A：5 秒内换码，且编的是 A ── */
const A = 'https://127.0.0.1:9'
/* 地址框只在本面板选「自建中转」时存在（官方模式下整段收掉） */
ok('切到自建中转露出地址框', (await clickText('自建中转', '.cf-seg__opt')) === 'clicked')
await wait(400)
ok('地址框可写', (await setAddress(A)) === A)
await wait(200)
await clickText('保存并重新生成二维码')
const gotA = await waitNewQr(md0, (h, d) => h === '127.0.0.1:9' && !String(d).includes('m.deva.chat'))
ok('保存后 5 秒内换码（A）', !gotA.timeout, `elapsed=${gotA.elapsed}ms md5 ${md0} → ${gotA.md5}`)
ok('新码编的是 A 地址（不是旧码）', gotA.host === '127.0.0.1:9', `${gotA.host} · ${String(gotA.data).slice(0, 60)}…`)
ok('新码不再是官方 host', gotA.host !== hostOf(data0), `${hostOf(data0)} → ${gotA.host}`)
await shot('02-saved-a')

/* ── ③ 再换自建 B：又是新码 ── */
const B = 'https://127.0.0.2:9'
ok('地址框改成 B', (await setAddress(B)) === B)
await wait(200)
await clickText('保存并重新生成二维码')
const gotB = await waitNewQr(gotA.md5 ?? md0, (h) => h === '127.0.0.2:9')
ok('保存后 5 秒内换码（B）', !gotB.timeout, `elapsed=${gotB.elapsed}ms md5 ${gotA.md5} → ${gotB.md5}`)
ok('新码编的是 B 地址', gotB.host === '127.0.0.2:9', String(gotB.host))
ok('B 的码不含 A 的 host', !String(gotB.data).includes('127.0.0.1'), String(gotB.data).slice(0, 60))
await shot('03-saved-b')

/* ── ④ 切回官方：码要变回官方 ── */
await clickText('官方中转', '.cf-seg__opt')
const gotOff = await waitNewQr(gotB.md5 ?? md0, (h) => h === hostOf(data0), 8000)
ok('切回官方后换码', !gotOff.timeout, `elapsed=${gotOff.elapsed}ms md5 ${gotB.md5} → ${gotOff.md5}`)
ok('码里 host 变回官方', gotOff.host === hostOf(data0), `${gotB.host} → ${gotOff.host}`)
ok('配置也回到空串（真的落盘）', (await ev(`window.deva.phone.getState()`)).relayUrl === '')
await shot('04-official-back')

/* ── ⑤ 面板收着时保存，再展开：应是新码 ── */
await clickText('自建中转', '.cf-seg__opt')
await wait(400)
const C = 'https://127.0.0.3:9'
ok('地址框改成 C', (await setAddress(C)) === C)
await wait(200)
await clickText('保存并重新生成二维码')
await wait(1500)
/* 收起二维码区（`panelOpen=false`）→ 再点开 */
const collapsed = await ev(`(() => {
  const b = Array.from(document.querySelectorAll('button')).find(e => (e.getAttribute('aria-label') || '') === '关闭' || /收起|关闭/.test(e.textContent.trim()))
  if (b) { b.click(); return 'collapsed' }
  return 'no-close-btn'
})()`)
log.push(`INFO 收起二维码：${collapsed}`)
await wait(500)
await clickText('连接新手机')
await wait(500)
const expanded = await waitNewQr(md0, (h) => h === '127.0.0.3:9', 8000)
ok('收起再展开后是新地址 C 的码', expanded.host === '127.0.0.3:9', String(expanded.host))
await shot('05-collapse-expand')

/* ── 清理 ── */
const removed = await ev(`window.deva.phone.remove()`)
ok('清理：已删除 Deva 手机版', removed.added === false, JSON.stringify({ added: removed.added, relayUrl: removed.relayUrl }))

console.log(log.join('\n'))
console.log(`\n结果：PASS ${log.filter((l) => l.startsWith('PASS')).length} / FAIL ${log.filter((l) => l.startsWith('FAIL')).length}`)
console.log(`截图：${SHOTS}/`)
ws.close()
process.exit(log.some((l) => l.startsWith('FAIL')) ? 1 : 0)
