/*
 * 「Deva 手机版 › 自建中转服务器」原型的截图脚本（mock 预览，127.0.0.1:5173）。
 *
 * 出的三张图对应原型要看的三个形态：收起态 / 展开的服务器端命令 / 展开到底的本地端。
 * 面板滚动在 `.cf-conv` 内部（不是整页），所以滚动与裁剪都针对那一块，不能用全页截图。
 *
 * 用法：先 `npm run dev:renderer` 起预览，再 node .deva/qa/shoot-phone-relay.cjs
 * 产物：.deva/design/shots/phone-relay-{collapsed,server,client}.png
 */
const fs = require('fs')
const path = require('path')
const QA = __dirname
const REPO = path.join(QA, '..', '..')
const OUT = path.join(REPO, '.deva', 'design', 'shots')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 1280, height: 860, deviceScaleFactor: 2 })
    await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })
    /* 左栏图标：「手机」tab。按 aria-label 找，不靠顺序。 */
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title) === '手机')
      if (!btn) throw new Error('左栏没有「手机」按钮')
      btn.click()
    })
    await page.waitForSelector('.phone-row', { timeout: 8000 })
    await page.evaluate(() => document.querySelector('.phone-row').click())
    await page.waitForSelector('.cf-set', { timeout: 8000 })
    /* 二维码那块默认展开，先收起来，突出中转设置区。 */
    await page.evaluate(() => document.querySelector('.phone-panel__close')?.click())
    /* 切到「自建中转」并填一个地址：这才是用户实际会停在上面的形态。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => /自建中转/.test(x.textContent || ''))
      b.click()
    })
    await page.waitForSelector('.cf-input:not([disabled])')
    await page.click('.cf-input')
    await page.type('.cf-input', 'https://120.46.60.188')
    await sleep(300)

    const shot = async (name) => {
      const box = await page.evaluate(() => {
        const sec = document.querySelector('.cf-set')
        const pane = sec.closest('.cf-conv') || sec.closest('.cf-profile') || sec
        const r = pane.getBoundingClientRect()
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.min(r.width, window.innerWidth), height: Math.min(r.height, window.innerHeight) }
      })
      await page.screenshot({ path: path.join(OUT, `phone-relay-${name}.png`), clip: box })
      console.log('shot', `phone-relay-${name}.png`, JSON.stringify(box))
    }

    await shot('collapsed')

    /* 展开折叠区，滚到「① 服务器端」开头。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.cf-set button')].find((x) => /看怎么搭/.test(x.textContent || ''))
      b.click()
    })
    await sleep(400)
    await page.evaluate(() => {
      /* 滚动容器不一定是 `.cf-conv`；从区块往上找第一个真的能滚的祖先。 */
      const sec = document.querySelector('.cf-set')
      let pane = sec.parentElement
      while (pane && pane !== document.body && pane.scrollHeight <= pane.clientHeight + 4) pane = pane.parentElement
      const target = [...sec.querySelectorAll('.cf-set__label')].find((x) => /服务器端/.test(x.textContent || ''))
      if (pane && target) pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12
    })
    await sleep(300)
    await shot('server')

    /* 滚到底：②本地端。 */
    await page.evaluate(() => {
      const sec = document.querySelector('.cf-set')
      let pane = sec.parentElement
      while (pane && pane !== document.body && pane.scrollHeight <= pane.clientHeight + 4) pane = pane.parentElement
      if (pane) pane.scrollTop = pane.scrollHeight
    })
    await sleep(300)
    await shot('client')
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})