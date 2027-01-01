#!/usr/bin/env node
/**
 * #224 判据（界面层）：成员进度胶囊的 task / since 与成员下拉的排队项。
 *
 * 主进程那一半（`effectiveWake` 缺省档、`scheduleOf`、`member_status` 列全排队项、协议字段）在
 * `check-224-schedule.cjs`；这份只断**界面真把它显示出来**：
 *
 *   P1 `MemberProgressNotice`（主对话末尾的进度胶囊）：悬停浮层里已交差写「已完成「任务标题」」、
 *      还在做的写「正在做「任务标题」　已用 N 秒」（`since` 走到用时），空的 task 不显示空引号。
 *   P2 用时每秒走：悬停浮层里「已用」随时间变大。
 *   P3 `MemberBar` 下拉：**不再有「排队：…」行**（2026-12-31 用户决定撤掉 #224 那一行：成员行只留
 *      当前在做的任务 + 用时；排队项改由 #257 调度总览展现）。两个状态（在忙 / 不在忙）都不许出现
 *      `.cf-members__queued` / `.cf-members__sub--queue`，且成员行高不随排队条数增长。
 *   P4 不在忙的成员同样不出排队行。
 *   P5 空态：`member_progress` 给空数组 → 胶囊整组消失（不残留空胶囊 / 浮层）。
 *   P6 #273：胶囊不再用原生 title（改 portal 自绘浮层），鼠标停留 3 秒期间浮层始终存在、已用时持续更新。
 *      原生 title 会随「已用 N 秒」每秒重置而闪烁，P6 就是守这条不被退回。
 *   P7 #274：确认卡卡头标题按**实际可用宽度**省略（不再是写死的 45% 上限）：宽容器下省略号紧贴右侧
 *      动作（间隙 ≤ 10px，不提前留一大片空白）；容器压到 420px 窄容器时仍省略、仍留在卡内不溢出。
 *
 * 反向注入（`--break=<名>`，见文件内 BREAK_ANCHOR）：
 *   no-progress-task  进度悬停不写任务标题（退回旧文案「已完成 / 工作中」）→ P1 红
 *   no-progress-since 进度悬停不写已用时 → P1 红
 *
 * 用法：
 *   node .deva/qa/check-224-member-ui.cjs
 *   node .deva/qa/check-224-member-ui.cjs --break=no-progress-task
 * 退出码：0 全通过（注入模式下 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

const BREAK_ANCHOR = {
  // 悬停里不再写任务标题（退回旧文案）→ P1 红
  'no-progress-task': {
    file: 'renderer/src/redesign/Composer.tsx',
    from: `  const doing = task ? fill(t('cf.member.progressDoing'), { task }) : t('cf.member.working')`,
    to: `  const doing = t('cf.member.working')`
  },
  // 悬停里不写已用时 → P1 / P2 红
  'no-progress-since': {
    file: 'renderer/src/redesign/Composer.tsx',
    from: `    typeof i.since === 'number'`,
    to: `    false && typeof i.since === 'number'`
  },
  // 退回原生 title 悬停（去掉自绘浮层）→ #273 的 P6 红，且悬停内容无从读取（P1 / P2 红）
  'title-back': {
    file: 'renderer/src/redesign/Composer.tsx',
    from: `        aria-describedby={open ? tipId : undefined}
        onMouseEnter={openTip}
        onMouseLeave={scheduleClose}`,
    to: `        title={tip}`
  },
  // #274 确认卡卡头标题加回写死的 45% 上限 → P7 红（宽容器下省略号后空一大片）
  'title-45-cap': {
    file: 'renderer/src/styles/app.css',
    from: `时它跟着可用宽度自然收窄。 */\n  flex: 1 1 auto;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;`,
    to: `时它跟着可用宽度自然收窄。 */\n  max-width: 45%;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;`
  },
  // 成员下拉又把排队行加回来 → P3 红
  'queue-line-back': {
    file: 'renderer/src/redesign/MemberBar.tsx',
    from: `                    <span className="cf-members__sub">{sub}</span>
`,
    to: `                    <span className="cf-members__sub">{sub}</span>
                    <span className="cf-members__sub cf-members__sub--queue"><span className="cf-members__queued">排队：X</span></span>
`
  }
}
const BREAK_WANT = {
  'no-progress-task': ['P1'],
  'no-progress-since': ['P1', 'P2', 'P6'],
  'title-back': ['P1', 'P2', 'P6'],
  'title-45-cap': ['P7'],
  'queue-line-back': ['P3', 'P4']
}
if (BREAK && !BREAK_ANCHOR[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAK_ANCHOR).join(' / ')}）`)
  process.exit(1)
}

const anchorHits = []
const check = (id, label, fn) => {
  let p
  try {
    p = fn()
  } catch (e) {
    p = ['断言抛错：' + (e && e.message)]
  }
  const ok = p === true || (Array.isArray(p) && p.length === 0)
  results.push({ id, label, ok, p })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id} ${label}`)
  if (!ok) for (const x of Array.isArray(p) ? p : [String(p)]) console.log('       → ' + x)
}

async function main() {
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-224-member-ui-'))
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const a = BREAK_ANCHOR[BREAK]
      b.onLoad({ filter: /\.(ts|tsx)$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        const hits = src.split(a.from).length - 1
        anchorHits.push({ file: a.file, hits })
        if (hits !== 1)
          throw new Error(
            `--break=${BREAK} 的锚点在 ${a.file} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(a.from.slice(0, 60))}`
          )
        return { contents: src.replace(a.from, () => a.to), loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
      })
      // CSS 锚点（#274 的 45% 上限在 styles/app.css 里注入）：非 .ts/.tsx 文件走这条
      if (a.file.endsWith('.css')) {
        b.onLoad({ filter: /\.css$/ }, (args) => {
          const norm = args.path.replace(/\\/g, '/')
          if (!norm.endsWith('/' + a.file)) return null
          const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
          const hits = src.split(a.from).length - 1
          anchorHits.push({ file: a.file, hits })
          if (hits !== 1)
            throw new Error(
              `--break=${BREAK} 的锚点在 ${a.file} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(a.from.slice(0, 60))}`
            )
          return { contents: src.replace(a.from, () => a.to), loader: 'css' }
        })
      }
    }
  }

  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, { label: '224-member-ui', executablePath: chromePath, args: ['--no-sandbox'] })
  const errs = []
  const f = {}
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text())
    })
    await page.setViewport({ width: 1280, height: 900 })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1800)

    const q = (fn, ...args) => page.evaluate(fn, ...args)

    /** 进度胶囊的当前文本（`pillTitle` 是原生 title：改成自绘浮层后应恒为 null）。 */
    const noticeSnap = () =>
      q(() => {
        const pill = document.querySelector('.cf-mprogress__pill')
        return {
          shown: !!pill,
          text: (pill?.querySelector('.cf-mprogress__text')?.textContent || '').trim(),
          pillTitle: pill ? pill.getAttribute('title') : null,
          all: document.querySelectorAll('.cf-mprogress').length
        }
      })
    /** 自绘悬停浮层（`.cf-mprogress__tip`，role=tooltip）的当前状态。 */
    const tipSnap = () =>
      q(() => {
        const tipEl = document.querySelector('.cf-mprogress__tip')
        return {
          exists: !!tipEl,
          text: (tipEl?.innerText || '').trim(),
          role: tipEl?.getAttribute('role') || null
        }
      })
    /** 把鼠标移到进度胶囊上 → 等浮层出现 → 读浮层文本（#273：悬停内容看 portal 浮层，不再读 title）。 */
    const hoverTip = async () => {
      const pill = await page.$('.cf-mprogress__pill')
      if (!pill) return { exists: false, text: '', role: null }
      await pill.hover()
      await sleep(300)
      return tipSnap()
    }

    // ── P1 / P2：主对话（默认落在 SESSIONS[0] = sess_preview_5）推一条 member_progress
    const sinceAgo = 90000
    await q(
      (ago) => {
        const now = Date.now()
        return window.deva.chat.__previewMemberProgress('sess_preview_5', [
          {
            items: [
              { sid: 'mem_preview_b', name: '后端', status: 'done', task: '把群聊右侧的待确认停靠区改成按会话记已读', since: null },
              { sid: 'mem_preview_a', name: '界面', status: 'running', task: '弹窗头部统一换原版样式', since: now - ago }
            ]
          }
        ])
      },
      sinceAgo
    )
    await sleep(600)
    f.notice1 = await noticeSnap()
    f.tip1 = await hoverTip()
    // #273：悬停后停留 3 秒（浮层里的「已用」每秒重渲染），全程采样浮层是否一直存在（不闪、常驻）
    const stay = []
    for (let i = 0; i < 7; i++) {
      stay.push(await tipSnap())
      await sleep(450)
    }
    f.stay = stay
    f.tip2 = stay[stay.length - 1]

    // 空 task 的进行中项：不显示空引号（退回旧文案「工作中」）
    await q(() =>
      window.deva.chat.__previewMemberProgress('sess_preview_5', [
        {
          items: [
            { sid: 'mem_preview_b', name: '后端', status: 'done', task: '', since: null },
            { sid: 'mem_preview_a', name: '界面', status: 'running', task: '', since: null }
          ]
        }
      ])
    )
    await sleep(500)
    f.noticeBare = await noticeSnap()
    f.tipBare = await hoverTip()

    // 空数组 → 整组消失（连浮层一起）
    await q(() => window.deva.chat.__previewMemberProgress('sess_preview_5', []))
    await sleep(500)
    f.noticeEmpty = await noticeSnap()
    f.tipEmpty = await tipSnap()

    // ── P7（#274）：确认卡卡头标题按实际可用宽度省略，不再写死 45% 上限
    //   切到种着草稿转正卡（#26）的那条会话；把 #26 的标题换成真实长度的长串后量：
    //   宽容器下省略号应紧贴右侧动作（间隙 ≤ 10px）；容器压到 420px 时仍省略、仍在卡内不溢出。
    await q(() => {
      const hit = [...document.querySelectorAll('button, div')].filter((r) =>
        (r.textContent || '').trim().startsWith('把导入失败文案统一口径')
      )
      if (hit[0]) hit[0].click()
    })
    await sleep(900)
    const headGeom = () =>
      q(() => {
        const card = [...document.querySelectorAll('.autotaskcard')].find((c) =>
          (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#26')
        )
        if (!card) return null
        const title = card.querySelector('.autotaskcard__ctitle')
        if (!title.getAttribute('data-qa-274')) {
          title.setAttribute('data-qa-274', '1')
          title.textContent = '#26 统一失败文案并把导入面板与设置页两处都收口，之后可继续并行推进会话消息档位与内容宽度两项'
        }
        const acts = card.querySelector('.autotaskcard__headacts')
        const tr = title.getBoundingClientRect()
        const ar = acts.getBoundingClientRect()
        const cr = card.getBoundingClientRect()
        return {
          titleClipped: title.scrollWidth > title.clientWidth + 1,
          gapToActs: +(ar.left - tr.right).toFixed(1),
          actsInside: ar.right <= cr.right + 0.5,
          cardOverflow: card.scrollWidth > card.clientWidth + 1,
          cardW: Math.round(cr.width)
        }
      })
    f.headWide = await headGeom()
    // 窄容器：把 #26 卡片自身压到 420px（等价于窗口变窄 / 会话内容宽度调小）
    await q(() => {
      const card = [...document.querySelectorAll('.autotaskcard')].find((c) =>
        (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#26')
      )
      if (card) card.style.width = '420px'
    })
    await sleep(250)
    f.headNarrow = await headGeom()
    await q(() => {
      const card = [...document.querySelectorAll('.autotaskcard')].find((c) =>
        (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#26')
      )
      if (card) card.style.width = ''
    })
    await sleep(200)
    // 量完切回默认会话（sess_preview_5），P3 / P4 要在它上面看成员下拉
    await q(() => {
      const hit = [...document.querySelectorAll('button, div')].filter((r) =>
        (r.textContent || '').trim().startsWith('决策卡三形态预览')
      )
      if (hit[0]) hit[0].click()
    })
    await sleep(900)

    // ── P3 / P4：MemberBar 下拉——把「后端」摆成在忙（后台轮），开下拉读排队行
    //   （`mem_preview_a` 种子里挂着待确认的联网调研需求卡，任何状态都先显示成「等你处理」，不用它测）
    await q(() => window.deva.chat.__previewRunning('mem_preview_b', true))
    await sleep(500)
    await q(() => document.querySelector('.cf-conv__head .cf-members__entry')?.click())
    await sleep(400)
    const rowsSnap = () =>
      q(() => {
        const dd = document.querySelector('.cf-members__dd')
        if (!dd) return null
        return [...dd.querySelectorAll('.cf-members__row')].map((row) => {
          const qEl = row.querySelector('.cf-members__queued')
          const r = qEl?.getBoundingClientRect()
          return {
            name: (row.querySelector('.cf-members__name')?.textContent || '').trim(),
            sub: (row.querySelector('.cf-members__sub .cf-members__text')?.textContent || '').trim(),
            hasQueue: !!qEl,
            queueText: (qEl?.textContent || '').trim(),
            queueW: r ? Math.round(r.width) : null,
            queueLines: r ? Math.round(r.height / Math.max(1, parseFloat(getComputedStyle(qEl).lineHeight) || 16)) : 0,
            queueOverflow: qEl ? qEl.scrollWidth - qEl.clientWidth : null
          }
        })
      })
    f.rows1 = await rowsSnap()
    // 收起下拉：把「界面」停掉再开一次，验证不在忙就不出排队行
    await q(() => document.querySelector('.cf-conv__head .cf-members__entry')?.click())
    await sleep(300)
    await q(() => window.deva.chat.__previewRunning('mem_preview_b', false))
    await sleep(500)
    await q(() => document.querySelector('.cf-conv__head .cf-members__entry')?.click())
    await sleep(400)
    f.rows2 = await rowsSnap()
  } finally {
    await browser.close()
    fs.rmSync(uiDir, { recursive: true, force: true })
  }

  check('P1', '进度胶囊悬停：已交差写「已完成「任务标题」」，进行中写「正在做「任务标题」　已用 N 秒」；空任务标题不显示空引号', () => {
    const p = []
    const a = f.tip1 || {}
    if (!f.notice1?.shown) p.push('member_progress 推了，进度胶囊没出现')
    if (!a.exists) p.push('悬停后没有浮层')
    if (!/已完成「把群聊右侧的待确认停靠区改成按会话记已读」/.test(a.text || ''))
      p.push('悬停里没写已交差那项的任务标题：' + JSON.stringify(a.text))
    if (!/正在做「弹窗头部统一换原版样式」/.test(a.text || '')) p.push('悬停里没写进行中那项的任务标题：' + JSON.stringify(a.text))
    if (!/已用/.test(a.text || '')) p.push('悬停里没写已用时：' + JSON.stringify(a.text))
    if (!/[1-9]\d*/.test((a.text || '').split('已用')[1] || '')) p.push('已用后面没跟时间：' + JSON.stringify(a.text))
    const b = f.tipBare || {}
    if (!f.noticeBare?.shown) p.push('空任务标题那组没显示')
    if (/「」/.test(b.text || '')) p.push('空任务标题显示了空引号：' + JSON.stringify(b.text))
    if (!/工作中/.test(b.text || '')) p.push('没有任务标题的进行中项没退回「工作中」：' + JSON.stringify(b.text))
    return p
  })
  check('P2', '用时每秒在走：同一条进行中等 3 秒后，悬停浮层里的「已用」变大', () => {
    const p = []
    const t1 = f.tip1?.text || ''
    const t2 = f.tip2?.text || ''
    const m = (s) => {
      const mm = /已用\s*(?:(\d+)\s*分\s*)?(?:(\d+)\s*秒)?/.exec(s)
      if (!mm) return NaN
      const min = Number(mm[1] || 0)
      const sec = Number(mm[2] || 0)
      if (!mm[1] && !mm[2]) return NaN
      return min * 60 + sec
    }
    const a = m(t1)
    const b = m(t2)
    if (!Number.isFinite(a) || !Number.isFinite(b)) p.push('悬停里读不到「已用 N 秒」：' + JSON.stringify([t1, t2]))
    else if (b <= a) p.push('等 3 秒后已用没有变大：' + a + ' → ' + b)
    return p
  })
  check('P3', '成员下拉不再有「排队：…」行（#224 那一行已撤掉）：在忙的成员也只显示当前项 + 用时', () => {
    const p = []
    const rows = f.rows1 || []
    const busy = rows.find((r) => r.name === '后端')
    if (!busy) {
      p.push('成员下拉里找不到「后端」：' + JSON.stringify(rows.map((r) => r.name)))
      return p
    }
    if (busy.hasQueue) p.push('在忙的成员又挂出排队行了：' + JSON.stringify(busy.queueText))
    if (rows.some((r) => r.hasQueue)) p.push('下拉里还有排队行：' + JSON.stringify(rows.filter((r) => r.hasQueue).map((r) => r.name)))
    if (!busy.sub) p.push('在忙的成员第二行没有当前任务')
    return p
  })
  check('P4', '不在忙的成员不出排队行（与 P3 同一口径：谁都不出）', () => {
    const p = []
    const rows = f.rows2 || []
    const idle = rows.find((r) => r.name === '后端')
    if (!idle) p.push('停掉后下拉里找不到「界面」：' + JSON.stringify(rows.map((r) => r.name)))
    else if (idle.hasQueue) p.push('不在忙的成员还挂着排队行：' + JSON.stringify(idle.queueText))
    return p
  })
  check('P5', '空态：member_progress 给空数组 → 进度胶囊整组消失（不残留空胶囊 / 浮层）', () => {
    const p = []
    if (f.noticeEmpty?.shown) p.push('空数组后进度胶囊还在：' + JSON.stringify(f.noticeEmpty))
    if ((f.noticeEmpty?.all || 0) > 0) p.push('空数组后还残留 .cf-mprogress 节点')
    if (f.tipEmpty?.exists) p.push('空数组后悬停浮层还在')
    return p
  })
  check('P6', '#273 悬停常驻不闪：胶囊不再用原生 title（改 portal 浮层），鼠标停留 3 秒期间浮层始终存在、已用时持续更新', () => {
    const p = []
    if ((f.notice1?.pillTitle ?? null) !== null)
      p.push('胶囊还挂着原生 title（会随已用秒数每秒重置而闪烁）：' + JSON.stringify(f.notice1?.pillTitle))
    if (!f.tip1?.exists) p.push('悬停后没有浮层')
    if (f.tip1?.role !== 'tooltip') p.push('浮层 role 不是 tooltip：' + JSON.stringify(f.tip1?.role))
    const stay = f.stay || []
    if (stay.length < 7) p.push('停留期间采样次数不足：' + stay.length)
    const gone = stay.map((s, i) => (s.exists ? null : i)).filter((x) => x !== null)
    if (gone.length) p.push('停留期间浮层消失过（会闪）：第 ' + gone.join('、') + ' 次采样不存在')
    const parseUsed = (s) => {
      const mm = /已用\s*(?:(\d+)\s*分\s*)?(?:(\d+)\s*秒)?/.exec(s || '')
      if (!mm || (!mm[1] && !mm[2])) return NaN
      return Number(mm[1] || 0) * 60 + Number(mm[2] || 0)
    }
    const secs = stay.map((s) => parseUsed(s.text))
    const grew = secs.some((v, i) => i > 0 && Number.isFinite(v) && Number.isFinite(secs[i - 1]) && v > secs[i - 1])
    if (!grew) p.push('停留期间已用时没有随时间更新：' + JSON.stringify(secs))
    return p
  })
  check('P7', '#274 确认卡卡头标题按实际可用宽度省略：宽容器下省略号紧贴右侧动作（间隙 ≤ 10px），窄容器仍省略、不溢出', () => {
    const p = []
    const w = f.headWide
    const n = f.headNarrow
    if (!w) return ['找不到草稿转正卡 #26 的卡头']
    if (!w.titleClipped) p.push('宽容器下长标题没有省略：' + JSON.stringify(w))
    if (!(w.gapToActs >= 0 && w.gapToActs <= 10))
      p.push('宽容器下省略号与右侧动作之间空了：gapToActs=' + w.gapToActs + '（应 ≤ 10，说明还在写死 45% 上限）')
    if (!w.actsInside) p.push('宽容器下右侧动作越出卡片：' + JSON.stringify(w))
    if (w.cardOverflow) p.push('宽容器下卡片横向溢出：' + JSON.stringify(w))
    if (!n) p.push('窄容器量测失败')
    else {
      if (!n.titleClipped) p.push('窄容器下长标题没有省略：' + JSON.stringify(n))
      if (!(n.gapToActs >= 0 && n.gapToActs <= 10)) p.push('窄容器下省略号与右侧动作之间空了：gapToActs=' + n.gapToActs)
      if (!n.actsInside) p.push('窄容器下右侧动作越出卡片：' + JSON.stringify(n))
      if (n.cardOverflow) p.push('窄容器下卡片横向溢出：' + JSON.stringify(n))
    }
    return p
  })
  check('E', '全程无 pageerror / console error', () => errs)

  const failed = results.filter((r) => !r.ok)
  console.log(`\nPASS ${results.length - failed.length} / FAIL ${failed.length}`)
  if (BREAK) {
    const failedIds = failed.map((r) => r.id)
    const want = BREAK_WANT[BREAK]
    const missed = want.filter((id) => !failedIds.includes(id))
    const extra = failedIds.filter((id) => !want.includes(id))
    console.log(`\n[反向注入 --break=${BREAK}] 锚点命中：${JSON.stringify(anchorHits)}`)
    console.log(`  应红：${want.join(' / ')}；实红：${failedIds.join(' / ') || '（无）'}`)
    if (!anchorHits.length || anchorHits.some((h) => h.hits !== 1)) console.log('  MISSED（注入没生效：锚点没命中）')
    if (missed.length) console.log(`  MISSED（注入没打红）：${missed.join(' / ')}`)
    if (extra.length) console.log(`  EXTRA（预期外的红）：${extra.join(' / ')}`)
    if (missed.length || extra.length || !anchorHits.length) process.exit(1)
    console.log('  注入验证通过：该红的都红了，没有预期外的红')
    process.exit(0)
  }
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})
