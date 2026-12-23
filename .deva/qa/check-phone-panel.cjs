/*
 * 「Deva 手机版」面板 7 条反馈的真渲染判据（mock 预览，127.0.0.1:5173）。
 *
 * 用户原话与对应判据：
 *   一   「填了 http 却报 301，没人告诉我要改」     → 判据 1：http 出红字「地址要用 https://」+ 一键改 https
 *   二   「教程没有默认收起」                        → 判据 2：首屏 0 个命令块，点开才出
 *   三   「局域网不应该有官方、中转的区分」          → 判据 3：局域网时整块不渲染
 *   四   「提示的位置有问题，放在最下面谁也看不到」  → 判据 4：安全提示在扫码卡之后、教程之前（页面级一行）
 *   五   「自建未填要遮罩；切官方也要遮罩+刷新」     → 判据 5：空地址提示块；切官方有过程态
 *   补   「输入 http 时应该明确校验失败」            → 判据 6：输入即校验、非法/空禁用保存
 *   新   「『查』比数字宽，标题起点差几像素」        → 判据 7：步骤标记定宽，前三行标题左边界相等
 *
 * ## 结构（重设计后，断言全按这个找）
 *   整个自建教程是**一张** `.cf-set.relay-tut`，卡内用 `.cf-set__row` 分行：
 *     - 地址标签行 `.cf-set__row.relay-urlrow`，协议状态在它的 `.cf-set__hint` 里
 *     - 输入框 + 保存按钮在 `.relay-urlbox__field`（同一行，按钮在右）
 *     - 校验/警告是 `.cf-schedprev.is-invalid`（红色，输入框下面）
 *     - 折叠头**只有一个** `.relay-fold`（第 0 步与 11 步共用）
 *     - 步骤行 `.relay-step`，标记 `.cf-badge`（第 0 步是「查」，1–11 是数字）
 *   `.bots-card` 现在只剩「已连接的手机」和「中转方式」两张——**地址卡已经不是 `.bots-card`**。
 *
 * ## 反向（`--break=g|h|i|j`，改磁盘源码后自动还原）
 *   g. 协议状态退回「https 就显示、http 不显示」→ 判据 1 必须红
 *   h. 教程退回常显（`useState(true)`）→ 判据 2 必须红
 *   i. 局域网判断去掉（恒渲染）→ 判据 3 必须红
 *   j. 步骤标记去掉定宽（`width: 20px` 拿掉）→ 判据 7 必须红
 *
 * 用法：先 `npm run dev:renderer` 起预览，再 node .deva/qa/check-phone-panel.cjs [--break=g|h|i|j]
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
  const C = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/phone.css')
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
    /* 退回旧行为：https 显示、http 什么都不显示（「协议状态按实际值提示」被撤掉）。 */
    stage(F, "{check.kind === 'ok' && check.proto === 'https' && (", '{true && (')
    stage(F, "{check.kind === 'ok' && check.proto === 'http' && (", '{false && (')
  }
  if (BREAK === 'h') stage(F, 'const [guideOpen, setGuideOpen] = useState(false)', 'const [guideOpen, setGuideOpen] = useState(true)')
  if (BREAK === 'i') stage(F, "if (via === 'lan') return null", 'if (false) return null')
  /* j：把步骤标记的定宽拿掉——「查」是全角、比数字宽，标题起点立刻错开。 */
  if (BREAK === 'j') stage(C, '.relay-step > .cf-badge {\n  flex: none;\n  width: 20px;\n  padding: 1px 0;\n  text-align: center;\n}', '.relay-step > .cf-badge {\n  flex: none;\n  padding: 1px 0;\n  text-align: center;\n}')
  /*
   * k：把已删除的「还没填服务器地址 + 展开」提示块加回来——它与折叠头重复，
   * 判据「地址空着时不再有那块」必须红。插在折叠头注释之前。
   */
  if (BREAK === 'k') {
    stage(
      F,
      '          {/* 第 0 步 + 11 步：共用一个开关',
      '          {check.kind === \'empty\' && !guideOpen && (\n' +
        '            <div className="relay-guide__mask">\n' +
        '              <b>还没填服务器地址</b>\n' +
        '              <button type="button" className="bots-btn" onClick={() => setGuideOpen(true)}>展开</button>\n' +
        '            </div>\n' +
        '          )}\n' +
        '          {/* 第 0 步 + 11 步：共用一个开关'
    )
    stage(C, '/* 切回官方中转的过程', '.relay-guide__mask { display: flex; padding: 12px 14px; }\n.relay-guide__mask .bots-btn { margin-left: auto; }\n\n/* 切回官方中转的过程')
  }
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
     所以这里先留一个「从备份文件还原」的兜底，再叠上正常路径的还原。
     反向 `j` 改的是 `phone.css`，两份都要备份。 */
  const F_SRC = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/PhoneRelaySection.tsx')
  const C_SRC = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/phone.css')
  const BAKS = [F_SRC, C_SRC].map((f) => [f, `${f}.qa-bak`])
  if (BREAK) for (const [f, b] of BAKS) fs.copyFileSync(f, b)
  const restoreAll = () => {
    for (const [f, b] of BAKS) {
      if (fs.existsSync(b)) {
        fs.copyFileSync(b, f)
        fs.unlinkSync(b)
      }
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

    /**
     * 截图。必须带 `animations: 'disabled'`：切回官方的过程态里有个 `Loader2` 带
     * `bots-spin 1s linear infinite`（transform 无限循环），CDP 截图默认等「动画稳定帧」，
     * 会一路等到 protocolTimeout 超时。动画本来就该一直转，不是产品缺陷，关掉再截即可。
     */
    const shot = (name) => page.screenshot({ path: path.join(OUT, name), fullPage: false, animations: 'disabled' })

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

    /**
     * 点「中转方式」分段控件。**切中转方式有二次确认弹窗**（`PhoneRelaySection` 的 `switchMode` →
     * `dialog.confirm`，标题「切换中转方式？」，确认按钮「切换」）：不点确认，mode 不会变，后面
     * `.relay-tut` / 地址框 / 折叠头都不会渲染。已经在目标模式时 `switchMode` 直接 return、不弹窗，
     * 所以等不到弹窗就按原样继续。
     */
    const clickMode = async (label) => {
      const ok = await page.evaluate((lb) => {
        const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => x.textContent.trim() === lb)
        if (!b) return false
        b.click()
        return true
      }, label)
      if (!ok) throw new Error(`找不到「${label}」`)
      const confirmed = await page.evaluate(async () => {
        const t0 = Date.now()
        while (Date.now() - t0 < 800) {
          const card = [...document.querySelectorAll('.modal__card')].find((c) =>
            c.textContent.includes('切换中转方式')
          )
          const btns = card ? [...card.querySelectorAll('.modal__actions button')] : []
          const btn = btns[btns.length - 1]
          if (btn && !btn.disabled) {
            btn.click()
            return true
          }
          await new Promise((r) => setTimeout(r, 20))
        }
        return false
      })
      /* 确认后 switchMode 还要清远程设备 + 落盘（异步）：多等一点，等新状态画出来。 */
      await sleep(confirmed ? 600 : 300)
    }

    /* 当前 url 输入框：`.relay-urlbox__field` 里那个（自建态下唯一）。 */
    const setUrl = async (v) => {
      await page.evaluate((val) => {
        const input = document.querySelector('.relay-urlbox__field input.cf-input')
        if (!input) throw new Error('找不到地址输入框 .relay-urlbox__field input.cf-input')
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, val)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }, v)
      await sleep(250)
    }

    /**
     * 地址那一块的状态：标签行的 hint + 输入框下面的红字 + 保存按钮 + 一键改 https。
     *
     * 重设计后地址不再是 `.bots-card`：标签行是 `.relay-urlrow`，红字是 `.relay-urlbox` 里的
     * `.cf-schedprev.is-invalid`（旧版是橙色 `.cf-setrow__note--warn`，已不存在）。
     */
    const urlState = () =>
      page.evaluate(() => {
        const row = document.querySelector('.relay-urlrow')
        const box = document.querySelector('.relay-urlbox')
        if (!row || !box) return null
        const invalid = [...box.querySelectorAll('.cf-schedprev.is-invalid')].map((e) => e.textContent.replace(/\s+/g, ' ').trim())
        const btn = box.querySelector('button.btn--primary')
        const upgrade = box.querySelector('.relay-upgrade')
        return {
          /* 红字行（校验失败 / http 警告）；没有则 null。 */
          warn: invalid.length ? invalid.join(' | ') : null,
          /* 标签行的协议状态（HTTPS（443） / 未装证书前可填 http://）。 */
          hint: [...row.querySelectorAll('.cf-set__hint')].map((h) => h.textContent.trim()).join(' | ') || null,
          saveDisabled: btn ? btn.disabled : null,
          upgrade: upgrade ? upgrade.textContent.trim() : null,
          /* 旧类名必须已经不存在——防止有人把旧的橙色提示又加回来。 */
          legacyWarn: document.querySelectorAll('.cf-setrow__note--warn').length
        }
      })

    console.log('\n--- 0. 进自建态 ---')
    await clickMode('自建中转')
    await sleep(300)

    console.log('\n--- 2. 教程默认收起 ---')
    await scrollTop()
    const collapsed = await page.evaluate(() => ({
      cmds: document.querySelectorAll('.relay-cmd').length,
      folds: [...document.querySelectorAll('.relay-fold')].map((f) => (f.textContent || '').replace(/\s+/g, ' ').trim()),
      tut: !!document.querySelector('.relay-tut'),
      /* 第 0 步与 11 步共用**一个**折叠头；旧的独立「先看现在是什么状态」标题已不在折叠头里。 */
      s0InFold: [...document.querySelectorAll('.relay-fold')].some((b) => b.textContent.includes('先看现在是什么状态')),
      steps: document.querySelectorAll('.relay-step').length,
      expanded: document.querySelector('.relay-fold')?.getAttribute('aria-expanded')
    }))
    chk(collapsed.cmds === 0, '首屏 0 个命令块（命令全收起）', `cmds=${collapsed.cmds}`)
    chk(collapsed.tut && collapsed.folds.length === 1, '教程是一张 .relay-tut、折叠头只有 1 个', `folds=${collapsed.folds.length} ${JSON.stringify(collapsed.folds)}`)
    chk(/搭建步骤/.test(collapsed.folds[0] || ''), '折叠头是「搭建步骤（11 步）」', collapsed.folds[0])
    chk(collapsed.s0InFold === false, '第 0 步不再单独占一个折叠头（与 11 步合并）', String(collapsed.s0InFold))
    chk(collapsed.expanded === 'false', '折叠头 aria-expanded=false', collapsed.expanded)
    chk(collapsed.steps === 0, '收起时步骤行一个都不渲染', `steps=${collapsed.steps}`)
    await shot('collapsed.png')

    await page.evaluate(() => document.querySelector('.relay-fold')?.click())
    await sleep(350)
    const expanded = await page.evaluate(() => {
      const steps = [...document.querySelectorAll('.relay-step')]
      const badges = steps.map((s) => s.querySelector('.cf-badge')?.textContent ?? null)
      return {
        cmds: document.querySelectorAll('.relay-cmd').length,
        steps: steps.length,
        badges,
        digits: badges.filter((b) => b !== null && /^\d+$/.test(b)).length,
        check: badges.filter((b) => b === '查').length
      }
    })
    chk(expanded.cmds >= 12, '点开后命令块全出来（查 + 11 步）', `cmds=${expanded.cmds}`)
    chk(expanded.digits === 11, '11 个数字徽标（1–11）', `digits=${expanded.digits} ${JSON.stringify(expanded.badges)}`)
    chk(expanded.check === 1, '第 0 步的徽标是「查」（不再是数字 0）', `查×${expanded.check}`)
    await shot('expanded.png')

    console.log('\n--- 7. 步骤标记定宽对齐 ---')
    /* 「查」是全角、比半角数字宽：标记不定宽时，后面标题的起点会差几个像素。
       量前三行 `.cf-set__label` 的 left，必须完全相等。 */
    const align = await page.evaluate(() => {
      const steps = [...document.querySelectorAll('.relay-step')].slice(0, 3)
      return {
        lefts: steps.map((s) => {
          const l = s.querySelector('.cf-set__label')
          return l ? +l.getBoundingClientRect().left.toFixed(2) : null
        }),
        badgeWidths: steps.map((s) => {
          const b = s.querySelector('.cf-badge')
          return b ? +b.getBoundingClientRect().width.toFixed(2) : null
        }),
        badges: steps.map((s) => s.querySelector('.cf-badge')?.textContent ?? null)
      }
    })
    const sameLeft = align.lefts.length === 3 && align.lefts.every((v) => v !== null && v === align.lefts[0])
    chk(sameLeft, '前三行步骤标题左边界完全相等（「查」与数字对齐）', `${JSON.stringify(align.lefts)} 徽标=${JSON.stringify(align.badges)} 宽=${JSON.stringify(align.badgeWidths)}`)
    chk(align.badgeWidths.every((w) => w === align.badgeWidths[0]), '步骤标记定宽（前三行同宽）', JSON.stringify(align.badgeWidths))

    /* 再点一次收回去：重复操作要能来回。 */
    await page.evaluate(() => document.querySelector('.relay-fold')?.click())
    await sleep(300)
    const reCollapsed = await page.evaluate(() => document.querySelectorAll('.relay-cmd').length)
    chk(reCollapsed === 0, '再点一次收回去（重复操作可用）', `cmds=${reCollapsed}`)

    console.log('\n--- 6. 输入即校验（地址框）---')
    await setUrl('abc')
    const invalid = await urlState()
    chk(/地址应形如/.test(invalid.warn || ''), '输入 abc（无协议）立刻行内报格式错', JSON.stringify(invalid.warn))
    chk(invalid.saveDisabled === true, '格式非法时保存按钮禁用', String(invalid.saveDisabled))
    chk(invalid.legacyWarn === 0, '不再用旧的橙色 .cf-setrow__note--warn（校验失败是红色）', `legacy=${invalid.legacyWarn}`)
    await shot('url-invalid.png')

    await setUrl('')
    const empty = await urlState()
    chk(empty.saveDisabled === true, '清空后保存按钮禁用', String(empty.saveDisabled))
    chk(!/地址应形如/.test(empty.warn || ''), '清空时不报格式错（只是还没填）', String(empty.warn))
    chk(/未装证书前可填 http:\/\//.test(empty.hint || ''), '清空时标签行给「未装证书前可填 http://」', JSON.stringify(empty.hint))

    console.log('\n--- 1. http 要明确警告（本次最重要的一条）---')
    await setUrl('http://120.46.60.188')
    const http = await urlState()
    /* 「HTTP（80）」这个文案已经不存在：现在填 http 时标签行不显示协议名，只在输入框下方出红字。
       文案真值见 i18n `phone.relay.httpWarn`——当前是「请使用 https:// 链接」。 */
    chk(/请使用 https:\/\//.test(http.warn || ''), '填 http 时输入框下方红字直说要 https', JSON.stringify(http.warn))
    chk(!/HTTP（80）/.test(`${http.warn || ''}${http.hint || ''}`), '不再显示「HTTP（80）」这类协议名', JSON.stringify([http.hint, http.warn]))
    chk(!/连不上|失效|301/.test(http.warn || ''), '不再解释失效原理（只说要用 https）', JSON.stringify(http.warn))
    chk(!/已配好 https/.test(`${http.warn || ''}${http.hint || ''}`), '不再出现写死的「已配好 https」', JSON.stringify([http.hint, http.warn]))
    chk(http.upgrade === '改成 https://', '给出一键改 https 的动作', String(http.upgrade))
    chk(http.saveDisabled === false, 'http 不算错，保存仍可用（第 11 步之前填 http 是合法的）', String(http.saveDisabled))
    await shot('url-http.png')

    /* 一键改 https：点一下值就变，状态行跟着变。
       反向 `g` 下这个按钮不存在（http 分支被关掉）——不抛异常，让它继续跑完剩下的断言，
       否则崩溃会盖掉后面的结果，看起来像「判据自己坏了」而不是「产品坏了」。 */
    const upgradeClicked = await page.evaluate(() => {
      const b = document.querySelector('.relay-upgrade')
      if (!b) return false
      b.click()
      return true
    })
    await sleep(250)
    const upgraded = await page.evaluate(() => {
      const input = document.querySelector('.relay-urlbox__field input.cf-input')
      return input?.value ?? null
    })
    chk(upgradeClicked && upgraded === 'https://120.46.60.188', '点「改成 https://」后地址框值变成 https', `${upgraded} (clicked=${upgradeClicked})`)

    console.log('\n--- 1b. https 正常态 ---')
    const https = await urlState()
    chk(/HTTPS（443）/.test(https.hint || ''), '填 https 时标签行显示 HTTPS（443）', JSON.stringify(https.hint))
    chk(https.warn === null, 'https 下没有红字警告', String(https.warn))
    chk(https.saveDisabled === false, 'https 下保存可用', String(https.saveDisabled))
    await shot('url-https.png')

    console.log('\n--- 5. 空地址时不再有多余的提示块 ---')
    await setUrl('')
    await sleep(250)
    /*
     * 这块提示（「还没填服务器地址 + 展开」）**已删除**：紧跟其后的折叠头本身就带「展开」，
     * 两个入口指向同一个折叠，用户看到的是同一句话加两个一样的按钮（用户原话「这个是多余的」）。
     * 所以这里反过来断言它不存在——防的是有人把它加回来。
     */
    const needUrl = await page.evaluate(() => {
      const m = document.querySelector('.relay-guide__mask')
      const fold = document.querySelector('.relay-fold')
      return {
        mask: !!m,
        /* 空地址时地址框的占位符 + urlHint 已经说了「还没填」，这是删掉提示块的前提。 */
        placeholder: document.querySelector('.relay-urlbox__field input.cf-input')?.placeholder ?? null,
        foldExpandBtns: fold ? [...fold.querySelectorAll('button')].length : 0,
        foldText: fold ? fold.textContent.replace(/\s+/g, ' ').trim() : null
      }
    })
    chk(needUrl.mask === false, '地址空着时不再有「还没填服务器地址 + 展开」那块（与折叠头重复）', JSON.stringify(needUrl))
    chk(/https/.test(needUrl.placeholder || ''), '地址空着时占位符仍在（删提示块后不能连「要填什么」都没有）', JSON.stringify(needUrl.placeholder))
    chk(/搭建步骤/.test(needUrl.foldText || '') && /展开/.test(needUrl.foldText || ''), '折叠头本身仍带「展开」，是唯一入口', JSON.stringify(needUrl.foldText))
    await shot('need-url.png')
    /* 点折叠头能展开：删掉重复入口后，这个唯一入口必须真的好用。 */
    await page.evaluate(() => document.querySelector('.relay-fold')?.click())
    await sleep(350)
    const afterExpand = await page.evaluate(() => ({
      mask: !!document.querySelector('.relay-guide__mask'),
      cmds: document.querySelectorAll('.relay-cmd').length
    }))
    chk(afterExpand.mask === false && afterExpand.cmds > 0, '点折叠头能展开、命令出来', JSON.stringify(afterExpand))
    await page.evaluate(() => document.querySelector('.relay-fold')?.click())
    await sleep(250)

    console.log('\n--- 3. 局域网不显示中转卡 ---')
    await clickMode('官方中转')
    await sleep(300)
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
      /* 地址区与教程现在都在 `.relay-tut` 里（不是 `.bots-card`）。 */
      tut: !!document.querySelector('.relay-tut'),
      url: !!document.querySelector('.relay-urlbox__field input.cf-input'),
      fold: !!document.querySelector('.relay-fold'),
      cards: document.querySelectorAll('.bots-card').length
    }))
    chk(lanState.relayMode === false, '局域网时「中转方式」卡不渲染', JSON.stringify(lanState))
    chk(lanState.tut === false && lanState.url === false && lanState.fold === false, '局域网时地址框与搭建指引也不渲染', JSON.stringify(lanState))
    await shot('lan-no-relay.png')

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
    /* 必须先在**自建态**量：`.relay-tut` 只在自建模式下渲染，官方模式下它不存在，
       `beforeTut` 会恒为 false——那是判据自己没准备好，不是位置错了。 */
    await clickMode('自建中转')
    await sleep(300)
    await scrollTop()
    const warnPos = await page.evaluate(() => {
      const warn = document.querySelector('.bots-warn')
      if (!warn) return null
      const devs = document.querySelector('.phone-devs')
      const tut = document.querySelector('.relay-tut')
      return {
        /* 用户要求「用回原版的位置，就放扫码卡片的下边，不用嵌在里面」→ 页面级一行，不属于任何卡。 */
        inCard: !!warn.closest('.bots-card'),
        afterDevs: !!(devs && devs.compareDocumentPosition(warn) & Node.DOCUMENT_POSITION_FOLLOWING),
        beforeTut: !!(tut && warn.compareDocumentPosition(tut) & Node.DOCUMENT_POSITION_FOLLOWING),
        text: warn.textContent.trim(),
        inViewportTop: warn.getBoundingClientRect().top < window.innerHeight / 2
      }
    })
    chk(warnPos !== null, '安全提示还在（没被删掉）', JSON.stringify(warnPos?.text?.slice(0, 30)))
    chk(warnPos?.inCard === false, '安全提示是页面级一行，不嵌在任何 .bots-card 里', String(warnPos?.inCard))
    chk(warnPos?.afterDevs && warnPos?.beforeTut, '位置在扫码卡之后、自建教程之前', JSON.stringify({ afterDevs: warnPos?.afterDevs, beforeTut: warnPos?.beforeTut }))
    chk(warnPos?.inViewportTop, '进面板不用滚动就能看到（在首屏上半屏）', String(warnPos?.inViewportTop))
    chk(/读写文件、运行命令/.test(warnPos?.text || ''), '文案原样保留', warnPos?.text?.slice(0, 40))
    await shot('security-warn.png')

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
      document.querySelector('.relay-urlbox__field button.btn--primary')?.click()
    })
    await sleep(800)
    const savedUrl = await page.evaluate(() => {
      const input = document.querySelector('.relay-urlbox__field input.cf-input')
      return input?.value ?? ''
    })
    chk(savedUrl === 'https://120.46.60.188', '自建地址保存成功（切官方才有东西可切）', savedUrl)

    /* 点「官方中转」，先过二次确认弹窗的「切换」，再抓过程态（异步落盘期间的那一帧，最短停留 400ms）。 */
    const switchingSeen = await page.evaluate(async () => {
      const waitFor = async (fn, ms) => {
        const t0 = Date.now()
        while (Date.now() - t0 < ms) {
          const r = fn()
          if (r) return r
          await new Promise((res) => setTimeout(res, 15))
        }
        return null
      }
      const b = [...document.querySelectorAll('.cf-seg__opt')].find((x) => x.textContent.trim() === '官方中转')
      b.click()
      /* 确认弹窗：不点「切换」就停在弹窗上，mode 不会变，过程态也不会出现。 */
      const confirm = await waitFor(() => {
        const card = [...document.querySelectorAll('.modal__card')].find((c) =>
          c.textContent.includes('切换中转方式')
        )
        const btns = card ? [...card.querySelectorAll('.modal__actions button')] : []
        const btn = btns[btns.length - 1]
        return btn && !btn.disabled ? btn : null
      }, 1200)
      if (confirm) confirm.click()
      /* 落盘是异步的：确认后立刻轮询，过程态最短停留 400ms（见 PhoneRelaySection 的 setSwitching）。 */
      const m = await waitFor(() => document.querySelector('.relay-switching'), 900)
      return { shown: !!m, text: m ? m.textContent.replace(/\s+/g, ' ').trim() : null }
    })
    chk(switchingSeen.shown, '切回官方时出现过程态遮罩', JSON.stringify(switchingSeen))
    chk(/正在切回官方中转/.test(switchingSeen.text || ''), '写清在做什么（不是瞬间跳变）', switchingSeen.text)
    await shot('switching-official.png')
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
      const tut = document.querySelector('.relay-tut')
      const invalid = document.querySelector('.relay-urlbox .cf-schedprev.is-invalid')
      return {
        docOver: doc.scrollWidth - doc.clientWidth,
        tutOver: tut ? tut.scrollWidth - tut.clientWidth : -1,
        warn: invalid ? invalid.textContent.replace(/\s+/g, ' ').trim() : null,
        invalidOver: invalid ? invalid.scrollWidth - invalid.clientWidth : -1
      }
    })
    chk(narrow.docOver === 0, '[900] 无横向滚动', `over=${narrow.docOver}`)
    chk(narrow.tutOver === 0, '[900] 教程卡不溢出', `over=${narrow.tutOver}`)
    chk(/请使用 https:\/\//.test(narrow.warn || ''), '[900] 红字警告文案仍完整显示', JSON.stringify(narrow.warn))
    chk(narrow.invalidOver === 0, '[900] 红字行自身不横向截断', `over=${narrow.invalidOver}`)
    await shot('narrow-900.png')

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
