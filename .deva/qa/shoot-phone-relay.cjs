/*
 * 「Deva 手机版 › 自建中转服务器」原型的截图脚本（mock 预览，127.0.0.1:5173）。
 *
 * 出的图：
 *   official   官方态（只有「中转方式」一张卡）
 *   self-top   自建态首屏：前置三条 + 服务器地址框 + 第 0 步状态检查（不展开任何折叠）
 *   step-deploy 第 3 步「部署」的四段式（含 ✅ 判据；⚠️ 排障折叠已展开）
 *   step-cert  第 9 步「申请证书」的四段式（重点：证书不幂等 + 限流说明 + ⚠️ 折叠展开）
 *   empty      地址框留空时，命令里保留 <你的服务器公网IP> 占位
 *   phone-tab  左栏「手机」tab / 面板整体
 *
 * 详情面板滚动容器是 `.cf-profile`（overflow:auto）；往上找能滚的祖先会先撞上 `.bots-detail`，直接点名。
 *
 * 用法：先 `npm run dev:renderer` 起预览，再 node .deva/qa/shoot-phone-relay.cjs
 * 产物：.deva/design/shots/phone-relay-<name>.png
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
    page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
    await page.setViewport({ width: 1280, height: 1500, deviceScaleFactor: 2 })
    await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title) === '手机')
      if (!btn) throw new Error('左栏没有「手机」按钮')
      btn.click()
    })
    await page.waitForSelector('.phone-row', { timeout: 8000 })
    await page.evaluate(() => document.querySelector('.phone-row').click())
    await page.waitForSelector('.bots-card', { timeout: 8000 })

    const clip = () =>
      page.evaluate(() => {
        const el = document.querySelector('.cf-profile') || document.querySelector('.bots-detail')
        const r = el.getBoundingClientRect()
        const cards = [...el.querySelectorAll('.bots-card')]
        const last = cards[cards.length - 1]
        const contentBottom = last ? last.getBoundingClientRect().bottom - r.top + 16 : r.height
        return {
          x: Math.max(0, r.x),
          y: Math.max(0, r.y),
          width: Math.min(r.width, window.innerWidth),
          height: Math.min(Math.max(120, contentBottom), r.height)
        }
      })
    const shot = async (name) => {
      await page.screenshot({ path: path.join(OUT, `phone-relay-${name}.png`), clip: await clip() })
      console.log('shot', `phone-relay-${name}.png`)
    }
    const clickText = async (text, sel) => {
      await page.evaluate(
        (t, s) => {
          const b = [...document.querySelectorAll(s)].find((x) => (x.textContent || '').includes(t))
          if (!b) throw new Error('找不到按钮：' + t)
          b.click()
        },
        text,
        sel
      )
      await sleep(250)
    }
    /** 滚到指定文本所在的卡，并把它顶到面板上沿。 */
    const scrollTo = async (text, sel = '.bots-card__label') => {
      await page.evaluate(
        (t, s) => {
          const pane = document.querySelector('.cf-profile')
          const target = [...document.querySelectorAll(s)].find((x) => (x.textContent || '').includes(t))
          if (pane && target) pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12
        },
        text,
        sel
      )
      await sleep(250)
    }

    /* ① 官方态（先收起二维码面板的头部，突出中转区） */
    await page.evaluate(() => document.querySelector('.phone-panel__close')?.click())
    await sleep(200)
    await shot('official')
    await shot('phone-tab')

    /* ② 自建态首屏 */
    await clickText('自建中转', '.cf-seg__opt')
    await page.waitForSelector('.cf-input')
    await sleep(300)
    await shot('self-top')

    /* 非法地址：不调接口，行内提示 */
    await page.evaluate(() => document.querySelectorAll('.cf-input')[0].focus())
    await page.type('.cf-input', 'relay.example.com')
    await clickText('保存并重新生成二维码', '.btn')
    await sleep(300)
    await shot('save-invalid')
    /* 清空重填合法地址 → 保存（真调 phone.setRelay，mock 会改内存 relayUrl 并回推） */
    await page.evaluate(() => document.querySelectorAll('.cf-input')[0].focus())
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    await page.type('.cf-input', 'https://120.46.60.188')
    await sleep(200)
    await clickText('保存并重新生成二维码', '.btn')
    await sleep(500)
    await shot('save-ok')
    await scrollTo('部署中转程序')
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('.bots-card')].find((c) =>
        /部署中转程序/.test((c.querySelector('.bots-card__label') || {}).textContent || '')
      )
      card?.querySelector('.bots-btn')?.click()
    })
    await sleep(250)
    await shot('step-deploy')

    /* 第 2 步「装 Node.js 20」：必须先加 NodeSource 源（系统源只有 18） */
    await scrollTo('装 Node.js 20')
    await shot('step-node')

    /* 第 7 步「配 80 站点」：先删 nginx 自带 default，否则 duplicate default_server */
    await scrollTo('配 80 站点')
    await shot('step-site80')

    /* 第 9 步「申请证书」：证书不幂等 + 限流说明 */
    await scrollTo('申请证书')
    await page.evaluate(() => {
      /* 找到「申请证书」这张卡里的「⚠️ 没成功？」按钮并展开 */
      const labels = [...document.querySelectorAll('.bots-card')]
      const card = labels.find((c) => /申请证书/.test((c.querySelector('.bots-card__label') || {}).textContent || ''))
      card?.querySelector('.bots-btn')?.click()
    })
    await sleep(250)
    await shot('step-cert')

    /* ③ 空地址时的占位（新开一次，清空地址） */
    await page.evaluate(() => {
      const pane = document.querySelector('.cf-profile')
      if (pane) pane.scrollTop = 0
    })
    await sleep(150)
    await page.evaluate(() => document.querySelectorAll('.cf-input')[0].focus())
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.press('Backspace')
    await sleep(250)
    await scrollTo('连上服务器')
    await shot('empty')

    /* ④ 窄窗口下的换行：面板压到 ~1100 视口，看第 7 步那条最长的 cp 备份命令是否完整换行显示 */
    await page.setViewport({ width: 1100, height: 1500, deviceScaleFactor: 2 })
    await sleep(400)
    await scrollTo('配 80 站点')
    await shot('wrap-site80-narrow')
    await page.setViewport({ width: 1280, height: 1500, deviceScaleFactor: 2 })
    await sleep(300)
    await scrollTo('装 Node.js 20')
    await shot('wrap-node')

    /* ⑤ 切回官方中转要真落盘（不是只改本地 state），地址随之清空 */
    await page.evaluate(() => {
      const pane = document.querySelector('.cf-profile')
      if (pane) pane.scrollTop = 0
    })
    await sleep(200)
    await clickText('官方中转', '.cf-seg__opt')
    await sleep(500)
    await shot('switch-official')
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
