#!/usr/bin/env node
/**
 * #224 判据（界面层）：成员进度胶囊的 task / since 与成员下拉的排队项。
 *
 * 主进程那一半（`effectiveWake` 缺省档、`scheduleOf`、`member_status` 列全排队项、协议字段）在
 * `check-224-schedule.cjs`；这份只断**界面真把它显示出来**：
 *
 *   P1 `MemberProgressNotice`（主对话末尾的进度胶囊）：悬停里已交差写「已完成「任务标题」」、
 *      还在做的写「正在做「任务标题」　已用 N 秒」（`since` 走到用时），空的 task 不显示空引号。
 *   P2 用时每秒走：同一条进行中项等 1.2 秒后「已用」变大。
 *   P3 `MemberBar` 下拉：成员在忙时第二行末尾再加一行「排队：X、Y」——排队项全列（含一条超长任务标题），
 *      整行折行不省略号（`scrollWidth <= clientWidth + 1`）。
 *   P4 不在忙的成员不出排队行（只给在忙的）。
 *   P5 空态：`member_progress` 给空数组 → 胶囊整组消失（不残留空胶囊）。
 *
 * 反向注入（`--break=<名>`，见文件内 BREAK_ANCHOR）：
 *   no-progress-task  进度悬停不写任务标题（退回旧文案「已完成 / 工作中」）→ P1 红
 *   no-progress-since 进度悬停不写已用时 → P1 红
 *   no-queue-line     成员下拉不出「排队：…」行 → P3 红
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
  // 成员下拉不出排队行 → P3 红
  'no-queue-line': {
    file: 'renderer/src/redesign/MemberBar.tsx',
    from: `const queuedText = busy && q.queued.length ? fill(t('cf.member.queued'), { names: q.queued.join(t('cf.member.nameSep')) }) : ''`,
    to: `const queuedText = ''`
  }
}
const BREAK_WANT = {
  'no-progress-task': ['P1'],
  'no-progress-since': ['P1', 'P2'],
  'no-queue-line': ['P3']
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

    /** 进度胶囊的当前文本与悬停 title。 */
    const noticeSnap = () =>
      q(() => {
        const pill = document.querySelector('.cf-mprogress__pill')
        return {
          shown: !!pill,
          text: (pill?.querySelector('.cf-mprogress__text')?.textContent || '').trim(),
          title: pill?.getAttribute('title') || '',
          all: document.querySelectorAll('.cf-mprogress').length
        }
      })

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
    await sleep(1400)
    f.notice2 = await noticeSnap()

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

    // 空数组 → 整组消失
    await q(() => window.deva.chat.__previewMemberProgress('sess_preview_5', []))
    await sleep(500)
    f.noticeEmpty = await noticeSnap()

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
    const a = f.notice1 || {}
    if (!a.shown) p.push('member_progress 推了，进度胶囊没出现')
    if (!/已完成「把群聊右侧的待确认停靠区改成按会话记已读」/.test(a.title || ''))
      p.push('悬停里没写已交差那项的任务标题：' + JSON.stringify(a.title))
    if (!/正在做「弹窗头部统一换原版样式」/.test(a.title || '')) p.push('悬停里没写进行中那项的任务标题：' + JSON.stringify(a.title))
    if (!/已用/.test(a.title || '')) p.push('悬停里没写已用时：' + JSON.stringify(a.title))
    if (!/[1-9]\d*/.test((a.title || '').split('已用')[1] || '')) p.push('已用后面没跟时间：' + JSON.stringify(a.title))
    const b = f.noticeBare || {}
    if (!b.shown) p.push('空任务标题那组没显示')
    if (/「」/.test(b.title || '')) p.push('空任务标题显示了空引号：' + JSON.stringify(b.title))
    if (!/工作中/.test(b.title || '')) p.push('没有任务标题的进行中项没退回「工作中」：' + JSON.stringify(b.title))
    return p
  })
  check('P2', '用时每秒在走：同一条进行中等 1.2 秒后，悬停里的「已用」变大', () => {
    const p = []
    const t1 = f.notice1?.title || ''
    const t2 = f.notice2?.title || ''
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
    else if (b <= a) p.push('等 1.4 秒后已用没有变大：' + a + ' → ' + b)
    return p
  })
  check('P3', '成员下拉：在忙的成员多一行「排队：X、Y」——排队项全列（含超长任务标题），整行折行不省略号', () => {
    const p = []
    const rows = f.rows1 || []
    const busy = rows.find((r) => r.name === '后端')
    if (!busy) {
      p.push('成员下拉里找不到「界面」：' + JSON.stringify(rows.map((r) => r.name)))
      return p
    }
    if (!busy.hasQueue) p.push('在忙的成员没出排队行')
    for (const t of ['把导入面板的失败原因按密钥缺失、网络超时、响应格式不对、模型不支持四类分别给出可执行的处理建议并补齐对应文案', '核对设置页三个开关的悬浮说明']) {
      if (!busy.queueText.includes(t)) p.push('排队行漏了一项：' + t)
    }
    if (!/^排队：/.test(busy.queueText)) p.push('排队行文案不对：' + JSON.stringify(busy.queueText))
    if (busy.queueOverflow != null && busy.queueOverflow > 1) p.push('排队行被截断了（overflow）：' + busy.queueOverflow)
    if (!(busy.queueLines >= 2)) p.push('超长排队项没折行（应为 2 行以上）：' + busy.queueLines)
    return p
  })
  check('P4', '不在忙的成员不出排队行（排队行只给在忙的）', () => {
    const p = []
    const rows = f.rows2 || []
    const idle = rows.find((r) => r.name === '后端')
    if (!idle) p.push('停掉后下拉里找不到「界面」：' + JSON.stringify(rows.map((r) => r.name)))
    else if (idle.hasQueue) p.push('不在忙的成员还挂着排队行：' + JSON.stringify(idle.queueText))
    return p
  })
  check('P5', '空态：member_progress 给空数组 → 进度胶囊整组消失（不残留空胶囊）', () => {
    const p = []
    if (f.noticeEmpty?.shown) p.push('空数组后进度胶囊还在：' + JSON.stringify(f.noticeEmpty))
    if ((f.noticeEmpty?.all || 0) > 0) p.push('空数组后还残留 .cf-mprogress 节点')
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
