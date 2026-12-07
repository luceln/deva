/*
 * 「Deva 手机版 › 自建中转服务器」原型的截图脚本（mock 预览，127.0.0.1:5173）。
 *
 * 出的两张图对应用户要确认的两个形态：官方态（只有方式一行）/ 自建态（方式 + 地址 + 折叠指引）。
 * 面板滚动在 `.cf-conv` 内部（不是整页），所以滚动与裁剪都针对那一块，不能用全页截图。
 *
 * 用法：先 `npm run dev:renderer` 起预览，再 node .deva/qa/shoot-phone-relay.cjs
 * 产物：.deva/design/shots/phone-relay-{official,self}.png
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
    await page.waitForSelector('.bots-card', { timeout: 8000 })
    /* 二维码那块默认展开，先收起来，突出中转设置区。 */
    await page.evaluate(() => document.querySelector('.phone-panel__close')?.click())
    const shot = async (name) => {
      const box = await page.evaluate(() => {
        /* 详情面板的滚动容器是 `.cf-profile`（实测 924×820、overflow:auto）；
           往上找「能滚」的祖先会先撞上刚好的 `.bots-detail`，所以直接点名。 */
        const el = document.querySelector('.cf-profile') || document.querySelector('.bots-detail')
        const r = el.getBoundingClientRect()
        return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.min(r.width, window.innerWidth), height: Math.min(r.height, window.innerHeight) }
      })
      await page.screenshot({ path: path.join(OUT, `phone-relay-${name}.png`), clip: box })
      console.log('shot', `phone-relay-${name}.png`, JSON.stringify(box))
    }

    await shot('official')

    /* 切到「自建中转」：地址框与折叠指引才出现。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => /自建中转/.test(x.textContent || ''))
      b.click()
    })
    await page.waitForSelector('.cf-input')
    await page.click('.cf-input')
    await page.type('.cf-input', 'https://120.46.60.188')
    await sleep(300)
    await shot('self')

    /* 第三张（附带）：展开后的搭建指引，看卡片节奏与命令块。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.bots-btn')].find((x) => /看怎么搭/.test(x.textContent || ''))
      b.click()
    })
    await sleep(500)
    await page.evaluate(() => {
      const pane = document.querySelector('.cf-profile')
      const target = [...document.querySelectorAll('.bots-card__label')].find((x) => /服务器端/.test(x.textContent || ''))
      if (pane && target) pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12
    })
    await sleep(300)
    await shot('guide')
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})