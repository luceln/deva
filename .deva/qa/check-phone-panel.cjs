/*
 * 「Deva 手机版」面板 7 条反馈的真渲染判据（mock 预览，127.0.0.1:5173）。
 *
 * 用户原话与对应判据：
 *   一   「填了 http 却报 301，没人告诉我要改」     → 判据 1：http 显示警告 + 一键改 https
 *   二   「教程没有默认收起」                        → 判据 2：首屏 0 个命令块，点开才出
 *   三   「局域网不应该有官方、中转的区分」          → 判据 3：局域网时整块不渲染
 *   四   「提示的位置有问题，放在最下面谁也看不到」  → 判据 4：安全提示在「已连接的手机」卡内、二维码上方
 *   五   「自建未填要遮罩；切官方也要遮罩+刷新」     → 判据 5：空地址提示块；切官方有过程态
 *   补   「输入 http 时应该明确校验失败」            → 判据 6：输入即校验、非法/空禁用保存
 *
 * ## 反向（`--break`）
 *   g. 把协议状态退回写死的「已配好 https（443）」→ 判据 1 必须红
 *   h. 把教程退回常显（`useState(true)`）→ 判据 2 必须红
 *   i. 把局域网判断去掉（恒渲染）→ 判据 3 必须红
 *
 * 用法：先 `npm run dev:renderer` 起预览，再 node .deva/qa/check-phone-panel.cjs [--break=g|h|i]
 * 产物：.deva/qa/dist/phone-panel/*.png
 */
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const OUT = path.join(QA, 'dist', 'phone-panel')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'g' : (BREAK_ARG || '').split('=')[1] || ''

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

/**
 * 反向验证：在浏览器里改写源码常量做不到（已打包），所以用「进页面之前注入一份改过的模块」
 * 也不现实。这里改成**改磁盘源码 + 跑完还原**，由 `--break` 分支在 main 里做。
 */
function patchSources() {
  const F = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/PhoneRelaySection.tsx')
  const P = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/PhonePane.tsx')
  const saved = []
  const edit = (file, from, to) => {
    const src = fs.readFileSync(file, 'utf8')
    if (src.split(from).length - 1 !== 1) throw new Error(`${path.basename(file)} 里那一处不唯一，反向 ${BREAK} 有歧义`)
    saved.push([file, src])
    fs.writeFileSync(file, src.replace(from, to))
  }
  /* 一次反向要改多处时，**先全部校验再落盘**：改到一半抛异常会留下半改的源码，
     而 `main` 里的 `restore()` 只还原 `saved` 里已记下的那几处——上一版就在这儿漏过，
     把 `{check.kind === 'ok' && check.proto === 'https' && (` 留成了 `{true && (`。 */
  const plan = []
  const stage = (file, from, to) => {
    const src = fs.readFileSync(file, 'utf8')
    if (src.split(from).length - 1 !== 1) throw new Error(`${path.basename(file)} 里那一处不唯一，反向 ${BREAK} 有歧义`)
    plan.push([file, from, to])
  }
  if (BREAK === 'g') {
    /* 退回写死的静态 hint：不管填什么都显示「已配好 https（443）」。 */
    stage(F, "{check.kind === 'ok' && check.proto === 'https' && (", '{true && (')
    stage(F, "{check.kind === 'ok' && check.proto === 'http' && (", '{false && (')
  }
  if (BREAK === 'h') stage(F, 'const [guideOpen, setGuideOpen] = useState(false)', 'const [guideOpen, setGuideOpen] = useState(true)')
  if (BREAK === 'i') stage(F, "if (via === 'lan') return null", 'if (false) return null')
  for (const [file, from, to] of plan) edit(file, from, to)
  return () => {
    for (const [file, src] of saved) fs.writeFileSync(file, src)
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))

  /* 反向改的是磁盘源码，**必须无条件还原**：`patchSources` 自己抛异常时 `restore` 根本没赋上值，
     所以这里先留一个「从备份文件还原」的兜底，再叠上正常路径的还原。 */
  const F_SRC = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/PhoneRelaySection.tsx')
  const F_BAK = `${F_SRC}.qa-bak`
  if (BREAK) fs.copyFileSync(F_SRC, F_BAK)
  const restoreAll = () => {
    if (fs.existsSync(F_BAK)) {
      fs.copyFileSync(F_BAK, F_SRC)
      fs.unlinkSync(F_BAK)
    }
  }
  let restore = () => {}
  try {
    restore = BREAK ? patchSources() : () => {}
  } catch (e) {
    restoreAll()
    throw e
  }
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ` :: ${d}` : ''}`)
    }
  }

  const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
    await page.setViewport({ width: 1280, height: 1400, deviceScaleFactor: 2 })
    await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })

    /* 进「手机」面板。 */
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title) === '手机')
      if (!btn) throw new Error('左栏没有「手机」按钮')
      btn.click()
    })
    await page.waitForSelector('.phone-row', { timeout: 8000 })
    await page.evaluate(() => document.querySelector('.phone-row').click())
    await page.waitForSelector('.bots-card', { timeout: 8000 })
    await sleep(400)

    /* 把详情滚动容器滚到顶，后续量位置都以它为准。 */
    const scrollTop = () => page.evaluate(() => {
      const el = document.querySelector('.cf-profile') || document.querySelector('.bots-detail')
      el.scrollTop = 0
    })

    const clickMode = async (label) => {
      const ok = await page.evaluate((lb) => {
        const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => x.textContent.trim() === lb)
        if (!b) return false
        b.click()
        return true
      }, label)
      if (!ok) throw new Error(`找不到「${label}」`)
      await sleep(300)
    }

    /* 当前 url 输入框（自建态下唯一那个）。 */
    const setUrl = async (v) => {
      await page.evaluate((val) => {
        const input = [...document.querySelectorAll('.bots-card input.cf-input')].find((i) => i.type !== 'email')
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, val)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }, v)
      await sleep(250)
    }

    /** 地址框那一张卡里的状态行（label 下第一条 hint 或警告）。 */
    const urlState = () =>
      page.evaluate(() => {
        const card = [...document.querySelectorAll('.bots-card')].find((c) => c.textContent.includes('服务器地址'))
        if (!card) return null
        const warn = card.querySelector('.cf-setrow__note--warn')
        const hint = card.querySelector('.bots-card__label .bots-card__hint')
        const btn = card.querySelector('button.btn--primary')
        const upgrade = card.querySelector('.relay-upgrade')
        return {
          warn: warn ? warn.textContent.replace(/\s+/g, ' ').trim() : null,
          hint: hint ? hint.textContent.trim() : null,
          saveDisabled: btn ? btn.disabled : null,
          upgrade: upgrade ? upgrade.textContent.trim() : null
        }
      })

    console.log('\n--- 0. 进自建态 ---')
    await clickMode('自建中转')
    await sleep(300)

    console.log('\n--- 2. 教程默认收起 ---')
    await scrollTop()
    const collapsed = await page.evaluate(() => ({
      cmds: document.querySelectorAll('.relay-cmd').length,
      folds: document.querySelectorAll('.relay-fold').length,
      s0: [...document.querySelectorAll('.relay-fold')].some((b) => b.textContent.includes('先看现在是什么状态')),
      guide: [...document.querySelectorAll('.relay-fold')].some((b) => b.textContent.includes('完整步骤')),
      s0expanded: [...document.querySelectorAll('.relay-fold')][0]?.getAttribute('aria-expanded')
    }))
    chk(collapsed.cmds === 0, '首屏 0 个命令块（命令全收起）', `cmds=${collapsed.cmds}`)
    chk(collapsed.s0 && collapsed.guide, '第 0 步与完整步骤两个标题都在首屏', JSON.stringify(collapsed))
    chk(collapsed.s0expanded === 'false', '折叠头 aria-expanded=false', collapsed.s0expanded)
    await page.screenshot({ path: path.join(OUT, 'collapsed.png'), fullPage: false })

    await page.evaluate(() => document.querySelector('.relay-fold').click())
    await sleep(350)
    const expanded = await page.evaluate(() => ({
      cmds: document.querySelectorAll('.relay-cmd').length,
      steps: [...document.querySelectorAll('.bots-card')].filter((c) => c.querySelector('.cf-badge') && /\d/.test(c.querySelector('.cf-badge').textContent)).length
    }))
    chk(expanded.cmds >= 12, '点开后命令块全出来（第 0 步 + 11 步）', `cmds=${expanded.cmds}`)
    await page.screenshot({ path: path.join(OUT, 'expanded.png'), fullPage: false })
    /* 再点一次收回去：重复操作要能来回。 */
    await page.evaluate(() => document.querySelector('.relay-fold').click())
    await sleep(300)
    const reCollapsed = await page.evaluate(() => document.querySelectorAll('.relay-cmd').length)
    chk(reCollapsed === 0, '再点一次收回去（重复操作可用）', `cmds=${reCollapsed}`)

    console.log('\n--- 6. 输入即校验（地址框）---')
    await setUrl('abc')
    const invalid = await urlState()
    chk(/地址应形如/.test(invalid.warn || ''), '输入 abc（无协议）立刻行内报格式错', JSON.stringify(invalid.warn))
    chk(invalid.saveDisabled === true, '格式非法时保存按钮禁用', String(invalid.saveDisabled))
    await page.screenshot({ path: path.join(OUT, 'url-invalid.png'), fullPage: false })

    await setUrl('')
    const empty = await urlState()
    chk(empty.saveDisabled === true, '清空后保存按钮禁用', String(empty.saveDisabled))
    chk(!/地址应形如/.test(empty.warn || ''), '清空时不报格式错（只是还没填）', String(empty.warn))

    console.log('\n--- 1. http 要明确警告（本次最重要的一条）---')
    await setUrl('http://120.46.60.188')
    const http = await urlState()
    chk(/HTTP（80）/.test(http.warn || ''), '填 http 时状态行显示 HTTP（80）', JSON.stringify(http.warn))
    chk(/连不上/.test(http.warn || ''), '并说清后果：服务器装好 https 后这个地址会连不上', JSON.stringify(http.warn))
    chk(!/已配好 https/.test(`${http.warn || ''}${http.hint || ''}`), '不再出现写死的「已配好 https」', JSON.stringify([http.hint, http.warn]))
    chk(http.upgrade === '改成 https://', '给出一键改 https 的动作', String(http.upgrade))
    chk(http.saveDisabled === false, 'http 不算错，保存仍可用（第 11 步之前填 http 是合法的）', String(http.saveDisabled))
    await page.screenshot({ path: path.join(OUT, 'url-http.png'), fullPage: false })

    /* 一键改 https：点一下值就变，状态行跟着变。 */
    await page.evaluate(() => document.querySelector('.relay-upgrade').click())
    await sleep(250)
    const upgraded = await page.evaluate(() => {
      const input = [...document.querySelectorAll('.bots-card input.cf-input')].find((i) => i.type !== 'email')
      return input.value
    })
    chk(upgraded === 'https://120.46.60.188', '点「改成 https://」后地址框值变成 https', upgraded)

    console.log('\n--- 1b. https 正常态 ---')
    const https = await urlState()
    chk(/HTTPS（443）/.test(https.hint || ''), '填 https 时状态行显示 HTTPS（443）', JSON.stringify(https.hint))
    chk(https.warn === null, 'https 下没有警告', String(https.warn))
    chk(https.saveDisabled === false, 'https 下保存可用', String(https.saveDisabled))
    await page.screenshot({ path: path.join(OUT, 'url-https.png'), fullPage: false })

    console.log('\n--- 5. 空地址时教程区给提示块 ---')
    await setUrl('')
    await sleep(250)
    const needUrl = await page.evaluate(() => {
      const m = document.querySelector('.relay-guide__mask')
      return m ? { text: m.textContent.replace(/\s+/g, ' ').trim(), hasBtn: !!m.querySelector('button') } : null
    })
    chk(needUrl !== null && /还没填服务器地址/.test(needUrl.text), '地址空着时出现「还没填服务器地址」提示块', JSON.stringify(needUrl))
    chk(needUrl && needUrl.hasBtn, '提示块里有「展开」按钮（想看步骤的人不用自己找）', JSON.stringify(needUrl))
    await page.screenshot({ path: path.join(OUT, 'need-url.png'), fullPage: false })
    /* 展开后提示块要让位：用户主动点开要看步骤，不能还糊一层。 */
    await page.evaluate(() => document.querySelector('.relay-guide__mask button').click())
    await sleep(350)
    const afterExpand = await page.evaluate(() => ({
      mask: !!document.querySelector('.relay-guide__mask'),
      cmds: document.querySelectorAll('.relay-cmd').length
    }))
    chk(afterExpand.mask === false && afterExpand.cmds > 0, '展开后提示块让位、命令出来', JSON.stringify(afterExpand))
    await page.evaluate(() => document.querySelector('.relay-fold').click())
    await sleep(250)

    console.log('\n--- 3. 局域网不显示中转卡 ---')
    await clickMode('官方中转')
    await sleep(300)
    const officialCards = await page.evaluate(() => document.querySelectorAll('.bots-card').length)
    /* 远程 + 局域网的分段控件在二维码面板里。面板可能已经展开（有手机时默认收着，没有时默认展开），
       所以先看 `.phone-seg` 在不在，不在才去点「连接新手机」。 */
    const segReady = await page.evaluate(() => !!document.querySelector('.phone-seg'))
    if (!segReady) {
      const segOpened = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('连接新手机'))
        if (!b) return false
        b.click()
        return true
      })
      if (!segOpened) throw new Error('找不到「连接新手机」，二维码面板也打不开')
      await sleep(600)
    }
    const hasViaSeg = await page.evaluate(() => !!document.querySelector('.phone-seg'))
    chk(hasViaSeg, '二维码面板里有「远程 / 局域网」分段控件', String(hasViaSeg))

    const relayVisible = await page.evaluate(() => [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('中转方式')))
    chk(relayVisible, '远程模式下「中转方式」卡在', String(relayVisible))

    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.phone-seg .cf-seg__opt')].find((x) => x.textContent.trim() === '局域网')
      if (!b) throw new Error('找不到「局域网」')
      b.click()
    })
    await sleep(600)
    const lanState = await page.evaluate(() => ({
      relayMode: [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('中转方式')),
      url: [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('服务器地址')),
      guide: [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('完整步骤')),
      cards: document.querySelectorAll('.bots-card').length
    }))
    chk(lanState.relayMode === false, '局域网时「中转方式」卡不渲染', JSON.stringify(lanState))
    chk(lanState.url === false && lanState.guide === false, '局域网时地址框与搭建指引也不渲染', JSON.stringify(lanState))
    await page.screenshot({ path: path.join(OUT, 'lan-no-relay.png'), fullPage: false })

    /* 切回远程：整块回来（重复操作试两次）。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.phone-seg .cf-seg__opt')].find((x) => x.textContent.trim() === '远程')
      b.click()
    })
    await sleep(600)
    const backRelay = await page.evaluate(() => [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('中转方式')))
    chk(backRelay, '切回远程后「中转方式」卡回来', String(backRelay))
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.phone-seg .cf-seg__opt')].find((x) => x.textContent.trim() === '局域网')
      b.click()
    })
    await sleep(500)
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.phone-seg .cf-seg__opt')].find((x) => x.textContent.trim() === '远程')
      b.click()
    })
    await sleep(500)
    const twice = await page.evaluate(() => [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('中转方式')))
    chk(twice, '远程→局域网→远程 走两遍仍然正确', String(twice))

    console.log('\n--- 4. 安全提示的位置 ---')
    await scrollTop()
    const warnPos = await page.evaluate(() => {
      const warn = document.querySelector('.bots-warn.phone-warn')
      if (!warn) return null
      const card = warn.closest('.bots-card')
      const qrPanel = document.querySelector('.phone-panel')
      const head = card?.querySelector('.bots-card__row')
      return {
        inDevicesCard: !!card && card.classList.contains('phone-devs'),
        afterHead: !!(head && head.compareDocumentPosition(warn) & Node.DOCUMENT_POSITION_FOLLOWING),
        aboveQr: !!(qrPanel && warn.compareDocumentPosition(qrPanel) & Node.DOCUMENT_POSITION_FOLLOWING),
        text: warn.textContent.trim(),
        inViewportTop: warn.getBoundingClientRect().top < window.innerHeight / 2
      }
    })
    chk(warnPos !== null, '安全提示还在（没被删掉）', JSON.stringify(warnPos?.text))
    chk(warnPos?.inDevicesCard, '安全提示挪进了「已连接的手机」卡', String(warnPos?.inDevicesCard))
    chk(warnPos?.afterHead && warnPos?.aboveQr, '位置在卡头之后、二维码面板之前', JSON.stringify(warnPos))
    chk(warnPos?.inViewportTop, '进面板不用滚动就能看到（在首屏上半屏）', String(warnPos?.inViewportTop))
    chk(/读写文件、运行命令/.test(warnPos?.text || ''), '文案原样保留', warnPos?.text)
    await page.screenshot({ path: path.join(OUT, 'security-warn.png'), fullPage: false })

    console.log('\n--- 5b. 切回官方要有过程态 ---')
    /* 先填一个地址存下来，才有「切回官方」可切。 */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.phone-panel__close')][0]
      if (b) b.click()
    })
    await sleep(300)
    await clickMode('自建中转')
    await setUrl('https://120.46.60.188')
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('.bots-card')].find((c) => c.textContent.includes('服务器地址'))
      card.querySelector('button.btn--primary').click()
    })
    await sleep(800)
    const savedUrl = await page.evaluate(() => {
      const input = [...document.querySelectorAll('.bots-card input.cf-input')].find((i) => i.type !== 'email')
      return input?.value ?? ''
    })
    chk(savedUrl === 'https://120.46.60.188', '自建地址保存成功（切官方才有东西可切）', savedUrl)

    /* 点「官方中转」，立刻抓过程态（异步落盘期间的那一帧）。 */
    const switchingSeen = await page.evaluate(async () => {
      const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => x.textContent.trim() === '官方中转')
      b.click()
      /* 落盘是异步的：等一拍再抓，过程态应该还在。 */
      await new Promise((r) => setTimeout(r, 30))
      const m = document.querySelector('.relay-switching')
      return { shown: !!m, text: m ? m.textContent.replace(/\s+/g, ' ').trim() : null }
    })
    chk(switchingSeen.shown, '切回官方时出现过程态遮罩', JSON.stringify(switchingSeen))
    chk(/正在切回官方中转/.test(switchingSeen.text || ''), '写清在做什么（不是瞬间跳变）', switchingSeen.text)
    await page.screenshot({ path: path.join(OUT, 'switching-official.png'), fullPage: false })
    await sleep(900)
    const afterSwitch = await page.evaluate(() => ({
      switching: !!document.querySelector('.relay-switching'),
      relayMode: [...document.querySelectorAll('.bots-card')].some((c) => c.textContent.includes('中转方式'))
    }))
    chk(afterSwitch.switching === false, '切完之后过程态消失', String(afterSwitch.switching))

    console.log('\n--- 7. 窗口拉窄 900px ---')
    await page.setViewport({ width: 900, height: 1400, deviceScaleFactor: 2 })
    await sleep(400)
    await clickMode('自建中转')
    await setUrl('http://120.46.60.188')
    const narrow = await page.evaluate(() => {
      const doc = document.documentElement
      const card = [...document.querySelectorAll('.bots-card')].find((c) => c.textContent.includes('服务器地址'))
      return {
        docOver: doc.scrollWidth - doc.clientWidth,
        cardOver: card ? card.scrollWidth - card.clientWidth : -1,
        warn: card?.querySelector('.cf-setrow__note--warn')?.textContent.trim() ?? null
      }
    })
    chk(narrow.docOver === 0, '[900] 无横向滚动', `over=${narrow.docOver}`)
    chk(narrow.cardOver === 0, '[900] 地址卡不溢出', `over=${narrow.cardOver}`)
    chk(/HTTP（80）/.test(narrow.warn || ''), '[900] 警告文案仍完整显示', JSON.stringify(narrow.warn))
    await page.screenshot({ path: path.join(OUT, 'narrow-900.png'), fullPage: false })

    console.log(`\n结论${BREAK ? '[反向验证（期望红）]' : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK)
      console.log(
        '截图：' +
          ['collapsed.png', 'expanded.png', 'url-invalid.png', 'url-http.png', 'url-https.png', 'need-url.png', 'lan-no-relay.png', 'security-warn.png', 'switching-official.png', 'narrow-900.png']
            .map((f) => path.join(OUT, f))
            .join('\n      ')
      )
    if (fails.length) process.exitCode = 1
  } finally {
    restore()
    restoreAll()
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
