/*
 * 看板卡详情「决策」区的真页面判据（`npm run dev:renderer` 起的 127.0.0.1:5173 + dev-mock）。
 *
 * 验收对象：卡 #7「失败文案统一改写为规范用语」的**决策页签**。它一张卡上凑齐四态
 * （待确认 1 / 已确认 2 / 已驳回 1 / 已失效 1），是这一轮改版（决策区按状态分层）的样板。
 *
 * ## 怎么跑（一条命令）
 *
 *   node .deva/qa/shoot-board-decisions.cjs
 *
 * 前置：另开一个终端跑 `npm run dev:renderer`（只有渲染层 + mock 桥，不需要 Electron）。
 * 5173 没起时本判据**显式 SKIP 并 exit 0**（不静默、也不报红）。
 * 换端口调试可用 `PREVIEW_URL=http://127.0.0.1:<port>/` 覆盖（SKIP 分支就是这么验的）。
 * 截图落在 `.deva/design/shots/`：`30-dec-wide.png` … `35-dec-three-options.png`。
 *
 * ## 覆盖什么（按这一轮的设计条款分组）
 *
 *   A 四态标识：左色轨 2px 且四态四色（accent/success/danger/border-strong）、每条有状态徽标、
 *     已确认徽标是「中性底 + 描边」弱一档；**已驳回不划删除线、已失效率要划**（反向断言）；
 *     已驳回结论前有 ✕。
 *   B 裁决时间：已确认/已驳回/已失效分别显示「确认于 / 驳回于 / 失效于 YYYY-MM-DD」；
 *     **待确认不显示任何时间块**（老数据缺 `decidedAt` 时不许回落 `createdAt`）。
 *   C 折叠头：有 `rejected` → 「还考虑过 N 个方案」，且 N 与该条目折叠区里「未采用此方案」行数一致；
 *     已驳回 → 「提议理由」；**任何折叠头都不许是「未采用此方案」**（它是字段标签）。
 *   D 候选块：点「标记为已失效」后，「选择取代它的决策」独占一行、在列表上方；列表占满整行；
 *     候选**只列待确认 / 已确认**（已驳回 / 已失效不可作取代者）；
 *     超长结论折两行且没有单行省略号；每条候选 `title` 是全文。
 *   E 排序：默认「最新」、按 `decidedAt ?? createdAt` 倒序；点「最早」完全反转；
 *     与状态筛选共存；切页签回来回到默认（不持久化）。
 *     **关键**：`dc_7_3`（12-01 提议、12-08 才确认）必须排在 `dc_7_1`（12-08 12:20 提议、待确认）
 *     之前——只按 `createdAt` 排它会掉到倒数第二，这一条是唯一能区分两种排序实现的断言。
 *   F 宽度：`.bd__dec` 右缘与 `.bd__dsec` 右缘齐（≤2px）、宽度占满（≥区块 90%）；760 视口不横向溢出。
 *     **不断言「决策右缘 == 提交条目右缘」**：提交条目自带 `max-width: 620px`（既有设计，
 *     实测 `.bd__commit` right ≈978 而容器 1258），那条比不出来，比了就是给自己造一条必红断言。
 *
 * ## 反向验证
 *
 *   node .deva/qa/shoot-board-decisions.cjs --break=sort|strike|single
 *
 * 改磁盘源码（备份 + **无条件还原**）→ 重载页面 → 只该红对应那一组。三条分别打：
 *   sort   排序键只取 `createdAt`（丢掉 `?? decidedAt`）          → 只该红 E 组
 *   strike 给「已驳回」结论加回删除线（CSS）                       → 只该红 A5-rejected
 *   single 候选块改回左右两列（CSS `flex-direction: row`）         → 只该红 D1-stacked
 *
 * ## 两条已知坑（本仓踩过，别再踩）
 *
 * 1. 截图必须带 `animations: 'disabled'`：页面上有 `animation: … infinite` 的元素时，
 *    CDP 截图默认等「动画稳定帧」，会一路等到 protocolTimeout 超时（看起来像页面卡死，其实没有）。
 * 2. **不要**用「看板数据零变化」这类断言比 `board.json` 字节——`board-store` 落盘会归一化
 *    （省略空数组、补 `dragged:false`），什么都没做字节也变。本判据全程只读不写，故不涉及；
 *    若将来加写操作，请按业务字段比。
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SHOTS = path.join(REPO, '.deva', 'design', 'shots')
const URL_5173 = process.env.PREVIEW_URL || 'http://127.0.0.1:5173/'

const BLOCK_SRC = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/BoardDecisionBlock.tsx')
const BOARD_CSS = path.join(REPO, 'apps/desktop/src/renderer/src/redesign/board.css')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 本机 Chrome。找不到就直接报错（不是 SKIP：缺浏览器是判据环境没配好，不是产品没做）。 */
function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  return cands.find((p) => fs.existsSync(p)) || null
}

/** dev server 在不在。**连不上就 SKIP**：判据的价值全在真页面，没起服务等于「没跑」。 */
async function devServerAlive(ms = 1500) {
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    const res = await fetch(URL_5173, { signal: ac.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

/* --------------------------------------------------------------------------
 * 反向验证要改的三处（改磁盘源码，跑完无条件还原）
 * ------------------------------------------------------------------------ */

/**
 * 每个反证：`file` + `from`(必须唯一) + `to`。锚点不在/不唯一就抛错退出——
 * 反向验证若锚点写错，`replace` 静默无效、`--break` 照样「跑完没红几条」，等于空转。
 */
const BREAKS = {
  sort: {
    file: BLOCK_SRC,
    from: 'return typeof at === \'number\' && Number.isFinite(at) ? at : d.createdAt',
    to: 'return d.createdAt',
    desc: '排序键只取 createdAt（丢掉 ?? decidedAt）',
    /* E5 两条在只按 createdAt 排时**恰好仍绿**：已确认那两条的 createdAt 先后与 decidedAt 相同
       （一条 NOW-12h、一条 12-01），所以「筛选 + 排序」那两条打的是另一个 bug（筛选时丢掉排序），
       不是排序键。反证期望里如实写三条。 */
    expect: ['E2-order', 'E3-key', 'E4-reverse']
  },
  strike: {
    file: BOARD_CSS,
    from: '.bd__dec--rejected .bd__decconcl {\n  color: var(--fg-muted);\n}',
    to: '.bd__dec--rejected .bd__decconcl {\n  color: var(--fg-muted);\n  text-decoration: line-through;\n}',
    desc: '给「已驳回」结论加回删除线',
    expect: ['A5-rejected']
  },
  single: {
    file: BOARD_CSS,
    from: '.bd__decsupersedebox {\n  display: flex;\n  flex-direction: column;',
    to: '.bd__decsupersedebox {\n  display: flex;\n  flex-direction: row;',
    desc: '候选块改回左右两列（标签与列表并排）',
    expect: ['D1-single-column']
  }
}

/** 应用一个反证，返回还原函数。备份优先，`finally` 里无条件还原。 */
function applyBreak(name) {
  const b = BREAKS[name]
  const bak = `${b.file}.dec-bak`
  fs.copyFileSync(b.file, bak)
  const restore = () => {
    if (fs.existsSync(bak)) {
      fs.copyFileSync(bak, b.file)
      fs.unlinkSync(bak)
    }
  }
  const src = fs.readFileSync(b.file, 'utf8')
  if (src.split(b.from).length - 1 !== 1) {
    restore()
    console.error(`反证 ${name} 的锚点在 ${path.basename(b.file)} 里不唯一/不存在，判据已对不上产品，先修判据`)
    process.exit(2)
  }
  fs.writeFileSync(b.file, src.replace(b.from, b.to))
  return restore
}

/* --------------------------------------------------------------------------
 * 页面测量（在真页面里跑，返回纯数据）
 * ------------------------------------------------------------------------ */

/** 取主题 token 的真实 rgb（`borderLeftColor` 是 rgb，直接跟 `var(--x)` 的原文比不了）。 */
const TOKENS = () => {
  const probe = document.createElement('div')
  document.body.appendChild(probe)
  const read = (v, prop) => {
    probe.style[prop] = `var(${v})`
    const out = getComputedStyle(probe)[prop]
    probe.style[prop] = ''
    return out
  }
  const out = {}
  for (const v of ['--accent', '--success', '--danger', '--border-strong', '--bg-inset', '--accent-tint']) {
    out[v] = { color: read(v, 'color'), bg: read(v, 'backgroundColor') }
  }
  probe.remove()
  return out
}

/** 五条决策的状态、色轨、徽标、删除线、裁决时间、折叠头、折叠区行数。 */
const STATES = () =>
  [...document.querySelectorAll('.bd__dec')].map((li) => {
    const cs = getComputedStyle(li)
    const badge = li.querySelector('.bd__decbadge')
    const bcs = badge ? getComputedStyle(badge) : null
    const concl = li.querySelector('.bd__decconcl')
    const ccs = concl ? getComputedStyle(concl) : null
    const head = li.querySelector('.bd__decmorehd')
    return {
      status: li.className.replace('bd__dec bd__dec--', ''),
      trackColor: cs.borderLeftColor,
      trackW: cs.borderLeftWidth,
      badgeText: badge ? badge.textContent.trim() : null,
      badgeBg: bcs ? bcs.backgroundColor : null,
      badgeBorder: bcs ? bcs.borderColor : null,
      badgeW: badge ? Math.round(badge.getBoundingClientRect().width) : null,
      badgeH: badge ? Math.round(badge.getBoundingClientRect().height) : null,
      deco: ccs ? ccs.textDecorationLine : null,
      concl: concl ? concl.textContent : '',
      decided: (li.querySelector('.bd__decdecided') || {}).textContent || null,
      foldHead: head ? head.textContent.trim() : null,
      rejectedRows: li.querySelectorAll('.bd__decrejected').length
    }
  })

/** 渲染顺序（默认「最新」/ 点「最早」/ 筛选后都读它）。 */
const ORDER = () =>
  [...document.querySelectorAll('.bd__dec')].map((li) => {
    const c = li.querySelector('.bd__decconcl')
    return {
      status: li.className.replace('bd__dec bd__dec--', ''),
      head: (c ? c.textContent : '').replace(/^✕/, '').slice(0, 10),
      decided: (li.querySelector('.bd__decdecided') || {}).textContent || null
    }
  })

/** 排序控件当前选中的是哪个（`aria-checked` 才是可读真相，`is-on` 只是视觉类）。 */
const SEG_STATE = () =>
  [...document.querySelectorAll('.bd__seg .cf-seg__opt')].map((b) => ({
    text: b.textContent.trim(),
    on: b.getAttribute('aria-checked') === 'true'
  }))

/** 宽度对照（决策条目 vs 决策区块；`.bd__commit` 只作参考打印，不做断言）。 */
const WIDTHS = () => {
  const decs = document.querySelector('.bd__decs')
  const dsec = decs ? decs.parentElement : null
  const box = (e) => {
    if (!e) return null
    const r = e.getBoundingClientRect()
    return { left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width) }
  }
  return {
    dsec: box(dsec),
    decs: [...document.querySelectorAll('.bd__dec')].map(box),
    actrow: box(document.querySelector('.bd__decactrow')),
    commit: box(document.querySelector('.bd__commit')),
    doc: { scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth }
  }
}

/** 候选块（「标记为已失效」展开后）的几何与文字。 */
const CANDIDATE = () => {
  const box = document.querySelector('.bd__decsupersedebox')
  if (!box) return null
  const label = box.querySelector('.bd__decstagelabel')
  const list = box.querySelector('.bd__decsupersedelist')
  const rect = (e) => {
    if (!e) return null
    const r = e.getBoundingClientRect()
    return {
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
      w: Math.round(r.width),
      h: Math.round(r.height)
    }
  }
  return {
    box: rect(box),
    label: label ? { ...rect(label), text: label.textContent.trim() } : null,
    list: rect(list),
    opts: [...box.querySelectorAll('.bd__decsupersedeopt')].map((o) => {
      const t = o.querySelector('.bd__decsupersedetext')
      const cs = t ? getComputedStyle(t) : null
      const lh = cs ? parseFloat(cs.lineHeight) : 0
      const bd = o.querySelector('.cf-badge')
      return {
        text: t ? t.textContent : null,
        textLen: t ? Array.from(t.textContent).length : 0,
        title: t ? t.getAttribute('title') : null,
        badge: bd ? bd.textContent.trim() : null,
        lines: t && lh ? Math.round(t.getBoundingClientRect().height / lh) : null,
        textOverflow: cs ? cs.textOverflow : null,
        clamp: cs ? cs.webkitLineClamp : null,
        scrollH: t ? t.scrollHeight : null,
        clientH: t ? t.clientHeight : null,
        endsEllipsis: t ? /…$/.test(t.textContent) : null
      }
    })
  }
}

/* --------------------------------------------------------------------------
 * 进入决策页签（可重跑：上一次可能停在详情页别的页签）
 * ------------------------------------------------------------------------ */
async function openDecisions(page) {
  await page.goto(URL_5173, { waitUntil: 'networkidle0' })
  await sleep(600)
  /* 上次可能停在某张卡的详情页：先退出去，再点「看板」，保证从列表开始。 */
  const back = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /返回看板/.test(x.textContent || ''))
    if (!b) return false
    b.click()
    return true
  })
  if (back) await sleep(900)
  const nav = await page.evaluate(() => {
    if (document.querySelector('.bd__card')) return 'already'
    const btn = [...document.querySelectorAll('.cf-navbtn')].find(
      (b) => /看板/.test(b.textContent || '') || (b.getAttribute('aria-label') || b.title) === '看板'
    )
    if (!btn) return false
    btn.click()
    return 'clicked'
  })
  if (nav !== 'already') await sleep(1400)
  const opened = await page.evaluate((title) => {
    const el = [...document.querySelectorAll('.bd__card')].find((c) => (c.textContent || '').includes(title))
    if (!el) return false
    el.click()
    return true
  }, '失败文案统一改写为规范用语')
  if (!opened) throw new Error('看板上找不到卡 #7「失败文案统一改写为规范用语」（mock 数据变了？）')
  await sleep(1300)
  const tab = await page.evaluate(() => {
    const t = [...document.querySelectorAll('.bd__tab')].find((b) => /^决策/.test((b.textContent || '').trim()))
    if (!t) return false
    t.click()
    return true
  })
  if (!tab) throw new Error('卡详情里找不到「决策」页签')
  await sleep(800)
}

/** 按文案点按钮（找不到 / 被禁用都抛错，不静默跳过）。`prefix` 用于「已确认 2」这类带计数的 chip。 */
async function clickByText(page, scope, text, { prefix = false } = {}) {
  const hit = await page.evaluate(
    ({ scope, text, prefix }) => {
      const root = scope ? document.querySelector(scope) : document
      if (!root) return 'no-scope'
      const b = [...root.querySelectorAll('button')].find((x) => {
        const t = (x.textContent || '').trim()
        return prefix ? t.startsWith(text) : t === text
      })
      if (!b) return 'no-button'
      if (b.disabled) return 'disabled'
      b.click()
      return 'ok'
    },
    { scope, text, prefix }
  )
  if (hit !== 'ok') throw new Error(`点「${text}」失败：${hit}`)
  await sleep(500)
}

/* --------------------------------------------------------------------------
 * 断言主体
 * ------------------------------------------------------------------------ */

/** mock 数据里的固定文案（只在 detail 串里用）。 */
const D_LONG = '未采用的替代方案下沉' // dc_7_5：确认 12-08 14:20，结论最长（候选行里折两行的那条）
const D_EARLY = '对象列显示具体文件名' // dc_7_3：提议 12-01 10:00、确认 12-08 13:30（排序键的活证据）
const D_LATE = '详情页用单列滚动，不' // dc_7_1：提议 12-08 12:20、仍待确认
const D_SUPERSEDED = '决策条目里「否掉了」' // dc_7_4：失效 12-08 09:00
const D_REJECTED = '失败原因统一用「无法' // dc_7_2：驳回 12-06 16:05
const EXPECT_NEW = [D_LONG, D_EARLY, D_LATE, D_SUPERSEDED, D_REJECTED]

/**
 * 跑 A–F。`chk(id, cond, label, detail)` 由调用方给（正常跑打印、反证跑静默收集），
 * `shot(name)` 在反证跑里是 `null`（断的界面截图没有价值，别覆盖掉正向截图）。
 */
async function runChecks(page, chk, shot) {
  const tokens = await page.evaluate(TOKENS)
  const st = await page.evaluate(STATES)
  const byStatus = (s) => st.filter((x) => x.status === s)
  const rej = byStatus('rejected')
  const sup = byStatus('superseded')
  const conf = byStatus('confirmed')
  const prop = byStatus('proposed')[0]
  const pick = (arr) => arr.map((x) => x && x.badgeBg).join(',')

  /* ── A 四态标识 ─────────────────────────────────────────────────── */
  console.log('\n--- A. 四态标识（色轨 / 徽标 / 删除线 / ✕） ---')
  const counts = { proposed: byStatus('proposed').length, confirmed: conf.length, rejected: rej.length, superseded: sup.length }
  chk(
    'A1-counts',
    st.length === 5 && counts.confirmed === 2 && counts.proposed === 1 && counts.rejected === 1 && counts.superseded === 1,
    '卡 #7 五条决策、四态齐（已确认 2 条）',
    `total=${st.length} ${JSON.stringify(counts)}`
  )

  /* 色轨颜色要跟**主题 token 的真 rgb**比：`borderLeftColor` 算出的是 rgb，跟 `var(--x)` 原文比不了。 */
  const want = {
    proposed: tokens['--accent'].color,
    confirmed: tokens['--success'].color,
    rejected: tokens['--danger'].color,
    superseded: tokens['--border-strong'].color
  }
  for (const s of ['proposed', 'confirmed', 'rejected', 'superseded']) {
    const items = byStatus(s)
    chk(
      `A2-${s}-track`,
      items.length > 0 && items.every((i) => i.trackColor === want[s] && i.trackW === '2px'),
      `左色轨：${s} 用语义色、2px`,
      `实测 ${items.map((i) => `${i.trackColor}/${i.trackW}`).join(' ')} 期望 ${want[s]}/2px`
    )
  }
  chk('A2-distinct', new Set(st.map((i) => i.trackColor)).size === 4, '四态色轨四色互不相同', st.map((i) => i.trackColor).join(' '))

  const BADGE = { proposed: '待确认', confirmed: '已确认', rejected: '已驳回', superseded: '已失效' }
  chk(
    'A3-badges',
    st.length === 5 && st.every((i) => i.badgeText === BADGE[i.status]),
    '每条决策都有状态徽标，且徽标文字与状态一一对应',
    st.map((i) => `${i.status}=${i.badgeText}`).join(' ')
  )

  /* 已确认徽标：中性底（`--bg-inset`）+ 自己的描边；`待确认` 才是 accent 实心淡底。
     两者底色必须不同——「已确认不给徽标」是旧版，这一轮给了，但权重压在待确认之下。 */
  const baseBorder = sup[0] ? sup[0].badgeBorder : null
  chk(
    'A4-confirmed-badge',
    conf.length === 2 && conf.every((i) => i.badgeBg === tokens['--bg-inset'].bg && i.badgeBorder !== baseBorder),
    '「已确认」徽标＝中性底 --bg-inset + 自己的描边（弱一档，不是无徽标）',
    `bg ${pick(conf)} 期望 ${tokens['--bg-inset'].bg}；border ${conf.map((i) => i.badgeBorder).join(',')} vs 灰徽标 ${baseBorder}`
  )
  chk(
    'A4-proposed-accent',
    !!prop && prop.badgeBg === tokens['--accent-tint'].bg,
    '「待确认」徽标是 accent 实心淡底，比「已确认」响一档',
    `bg ${pick([prop])} 期望 ${tokens['--accent-tint'].bg}`
  )

  /* 两条反向断言：已驳回**不带**删除线（改成 ✕ + 降灰），已失效**必须带**。
     写成「有降灰就算过」会把两者混成一类——这正是旧版的问题。 */
  chk('A5-rejected', rej.length === 1 && rej.every((i) => i.deco === 'none'), '「已驳回」结论**不划**删除线', `textDecorationLine=${rej.map((i) => i.deco).join(',')}`)
  chk(
    'A5-superseded',
    sup.length === 1 && sup.every((i) => /line-through/.test(i.deco || '')),
    '「已失效」结论**划**删除线',
    `textDecorationLine=${sup.map((i) => i.deco).join(',')}`
  )
  chk('A6-x', rej.length === 1 && /^✕/.test((rej[0] || {}).concl.trim()), '「已驳回」结论前带 ✕（替代删除线的降权手法）', (rej[0] || {}).concl.slice(0, 4))

  /* 徽标在长结论旁边**不许被挤成竖排**（旧版踩过：`flex-shrink:1` 一路缩到「待/确/认」逐字换行）。
     判据：宽 ≥ 高（横排）且高度只有一行。最长那条结论（89 字）就在这页上，天然是压力样本。 */
  chk(
    'A7-badge-one-line',
    st.length === 5 && st.every((i) => i.badgeW !== null && i.badgeW > i.badgeH && i.badgeH <= 26),
    '状态徽标在长结论旁仍横排一行（没被挤成竖排）',
    st.map((i) => `${i.badgeW}x${i.badgeH}`).join(' ')
  )

  /* ── B 裁决时间 ─────────────────────────────────────────────────── */
  console.log('\n--- B. 裁决时间（缺失不回落 createdAt） ---')
  chk('B1-none-on-proposed', !!prop && prop.decided === null, '「待确认」不显示任何时间块', `decided=${prop && prop.decided}`)
  chk(
    'B2-confirmed',
    conf.length === 2 && conf.every((i) => /^确认于 \d{4}-\d{2}-\d{2}$/.test(i.decided || '')),
    '已确认显示「确认于 YYYY-MM-DD」',
    conf.map((i) => i.decided).join(' | ')
  )
  chk('B3-rejected', rej.length === 1 && /^驳回于 \d{4}-\d{2}-\d{2}$/.test((rej[0] || {}).decided || ''), '已驳回显示「驳回于 YYYY-MM-DD」', (rej[0] || {}).decided)
  chk('B3-superseded', sup.length === 1 && /^失效于 \d{4}-\d{2}-\d{2}$/.test((sup[0] || {}).decided || ''), '已失效显示「失效于 YYYY-MM-DD」', (sup[0] || {}).decided)
  /* 时间块取的是 `decidedAt`：这条 12-01 就提出来了、12-08 13:30 才确认，
     显示的必须是 12-08（用 `createdAt` 会显示 12-01，用户看到的时间就和排序对不上）。 */
  const early = st.find((i) => i.concl.includes(D_EARLY))
  chk(
    'B4-decided-not-created',
    !!early && early.decided === '确认于 2026-12-08',
    '时间块取裁决时刻：12-01 提议、12-08 才确认的那条显示 12-08（不是提议日）',
    `${early && early.decided}（该条 createdAt 是 12-01）`
  )

  /* 第三颗按钮：`dc_7_1` 待确认、`replaces` 指向**已确认**的 `dc_7_3`（可落地）→ 应该是三颗：
     「确认取代 / 仅采纳新的 / 驳回」。中间那颗是「只采纳新的、旧结论不失效」（`replace: false`）；
     少了它，用户认为「两件事并行成立」时只能驳回候选、或让旧结论被白白顶掉。 */
  const threeOpts = await page.evaluate(() => {
    const li = [...document.querySelectorAll('.bd__dec')].find((x) => /bd__dec--proposed/.test(x.className))
    if (!li) return null
    const row = li.querySelector('.bd__decactrow')
    return {
      replaces: ((li.querySelector('.bd__decreplacesline') || {}).textContent || '').trim(),
      labels: row ? [...row.querySelectorAll('.btn')].map((b) => (b.textContent || '').trim()) : []
    }
  })
  chk(
    'B5-three-options',
    !!threeOpts &&
      threeOpts.labels.length === 3 &&
      threeOpts.labels[0] === '确认取代' &&
      threeOpts.labels[1] === '仅采纳新的' &&
      threeOpts.labels[2] === '否掉',
    '带可落地 replaces 的待确认候选有三颗按钮：确认取代 / 仅采纳新的 / 否掉',
    threeOpts ? `replaces="${threeOpts.replaces}" labels=${JSON.stringify(threeOpts.labels)}` : 'null'
  )
  if (shot) await shot('35-dec-three-options.png')

  /* ── C 折叠头三个分支 ───────────────────────────────────────────── */
  console.log('\n--- C. 折叠头三分支 ---')
  const withAlt = st.filter((i) => i.status !== 'rejected')
  chk(
    'C1-altcount',
    withAlt.length === 4 && withAlt.every((i) => i.foldHead === `还考虑过 ${i.rejectedRows} 个方案` && i.rejectedRows === 1),
    '有 rejected 的条目折叠头＝「还考虑过 N 个方案」，N 与该条目折叠区里「未采用此方案」的行数一致',
    withAlt.map((i) => `${i.foldHead}（区里 ${i.rejectedRows} 行）`).join(' / ')
  )
  chk('C2-rejected', rej.length === 1 && rej[0].foldHead === '提议理由', '已驳回的折叠头是「提议理由」', (rej[0] || {}).foldHead)
  chk(
    'C3-no-label-as-head',
    st.every((i) => i.foldHead !== '未采用此方案'),
    '任何折叠头都不是「未采用此方案」（字段标签当折叠头会读成「上面这条没被采用」）',
    st.map((i) => i.foldHead).join(' | ')
  )

  /* 展开折叠区：「未采用此方案」必须仍作为字段标签存在（只是不再当折叠头）。 */
  const fold = await page.evaluate(() => {
    const li = [...document.querySelectorAll('.bd__dec')].find((x) => /bd__dec--proposed/.test(x.className))
    const d = li ? li.querySelector('details') : null
    if (!d) return null
    d.open = true
    return {
      labels: [...d.querySelectorAll('.bd__declabel')].map((e) => e.textContent.trim()),
      altRows: d.querySelectorAll('.bd__decrejected').length,
      head: (d.querySelector('.bd__decmorehd') || {}).textContent || null
    }
  })
  chk(
    'C4-label-keeps',
    !!fold && fold.labels.includes('未采用此方案') && fold.altRows === 1,
    '展开后「未采用此方案」仍是折叠区里的字段标签',
    fold ? `labels=${JSON.stringify(fold.labels)} altRows=${fold.altRows}` : 'null'
  )

  if (shot) await shot('30-dec-wide.png')

  /* ── D 候选块（单列 + 折两行 + title） ─────────────────────────── */
  console.log('\n--- D. 候选块（「标记为已失效」展开后） ---')
  const opened = await page.evaluate((needle) => {
    const li = [...document.querySelectorAll('.bd__dec')].find((x) => (x.querySelector('.bd__decconcl') || {}).textContent.includes(needle))
    if (!li) return 'no-item'
    const b = [...li.querySelectorAll('.bd__decactrow button')].find((x) => (x.textContent || '').includes('标记为已失效'))
    if (!b) return 'no-button'
    if (b.disabled) return 'disabled'
    b.click()
    return 'ok'
  }, D_EARLY)
  chk('D0-open', opened === 'ok', '已确认条目上能展开「标记为已失效」', opened)
  await sleep(500)
  const cand = await page.evaluate(CANDIDATE)
  if (shot) await shot('33-dec-candidate.png')

  /* 用户明确要求的是「标签独占一行、列表在下面」，不是左右两列：
     左列只放 6 个字的标签时，下面几行候选全挤在右列、左边空一大块。
     三件事一次说完（同一条设计）：标签与列表同列起点、标签在上、两者都占满整行——
     拆成两条的话，改回两列会同时红两条，反证就看不出「只红对应那一条」了。 */
  const stacked = !!cand && !!cand.label && !!cand.list
  chk(
    'D1-single-column',
    stacked &&
      Math.abs(cand.label.left - cand.list.left) <= 1 &&
      cand.label.bottom <= cand.list.top + 1 &&
      cand.label.w >= cand.box.w * 0.95 &&
      cand.list.w >= cand.box.w * 0.95 &&
      Math.abs(cand.list.right - cand.box.right) <= 2,
    '「选择取代它的决策」独占一行、在候选列表**上方**，两者都占满整行（不是左右两列）',
    stacked
      ? `label ${cand.label.left}..${cand.label.right}/${cand.label.top}..${cand.label.bottom} w=${cand.label.w}；list ${cand.list.left}..${cand.list.right}/${cand.list.top}..${cand.list.bottom} w=${cand.list.w}；box.w=${cand.box.w}`
      : 'null'
  )
  const longOpt = cand ? cand.opts.find((o) => o.textLen >= 60) : null
  chk('D3-two-lines', !!longOpt && longOpt.lines === 2, '超长结论折两行显示（不是压成一行）', longOpt ? `lines=${longOpt.lines} len=${longOpt.textLen}` : 'null')
  chk(
    'D3-no-ellipsis',
    !!longOpt && longOpt.textOverflow === 'clip' && longOpt.endsEllipsis === false && longOpt.scrollH === longOpt.clientH,
    '没有被单行省略号截断：text-overflow 是 clip、文本不以 … 收尾、内容未被裁（scrollH==clientH）',
    longOpt ? `textOverflow=${longOpt.textOverflow} clamp=${longOpt.clamp} scrollH=${longOpt.scrollH} clientH=${longOpt.clientH} …尾=${longOpt.endsEllipsis}` : 'null'
  )
  chk(
    'D4-title',
    !!cand &&
      cand.opts.length === 2 &&
      cand.opts.every((o) => !!o.title && Array.from(o.title).length >= o.textLen && !/…$/.test(o.title.trim())),
    '每条候选都带 title 且是完整结论（悬停可看全文）',
    cand ? cand.opts.map((o) => `title=${Array.from(o.title || '').length}/${o.textLen}`).join(' ') : 'null'
  )
  /* 候选**只列「待确认 / 已确认」**：已驳回（这条方案本身被否过）、已失效（已在别的链上）不能当取代者，
     否则会造出「一条没被采纳的方案取代了某条既定结论」这种读不通的链条。
     卡 #7 有 1 条待确认（dc_7_1）+ 1 条已确认（dc_7_5）可作 dc_7_3 的取代者 → 恰好 2 条。 */
  chk(
    'D5-only-live-candidates',
    !!cand && cand.opts.length === 2 && cand.opts.every((o) => o.badge === '待确认' || o.badge === '已确认'),
    '候选只列「待确认 / 已确认」（已驳回 / 已失效不可作取代者）',
    cand ? cand.opts.map((o) => o.badge).join(',') : 'null'
  )
  /* 收起候选块，后面的排序截图才不会被它撑长。 */
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.bd__decsupersedebox .bd__decacts button')].find((x) => (x.textContent || '').trim() === '取消')
    if (b) b.click()
  })
  await sleep(300)

  /* ── E 排序 ─────────────────────────────────────────────────────── */
  console.log('\n--- E. 排序（decidedAt ?? createdAt，最易假绿） ---')
  const segs = await page.evaluate(SEG_STATE)
  chk(
    'E1-default-newest',
    segs.length === 2 && segs.some((s) => s.text === '最新' && s.on) && segs.some((s) => s.text === '最早' && !s.on),
    '默认选中「最新」',
    JSON.stringify(segs)
  )
  const orderNew = await page.evaluate(ORDER)
  chk(
    'E2-order',
    orderNew.length === 5 && orderNew.every((o, i) => o.head === EXPECT_NEW[i]),
    '默认顺序＝按 decidedAt ?? createdAt 倒序',
    orderNew.map((o) => o.head).join(' | ')
  )
  /* **这一条是唯一能区分两种排序实现的断言**：
     dc_7_3 提议早（12-01）、确认晚（12-08 13:30），dc_7_1 提议晚（12-08 12:20）、还没确认。
     按 `decidedAt ?? createdAt` 排 → dc_7_3 在前；只按 `createdAt` 排 → dc_7_3 掉到倒数第二。 */
  const iEarly = orderNew.findIndex((o) => o.head === D_EARLY)
  const iLate = orderNew.findIndex((o) => o.head === D_LATE)
  chk(
    'E3-key',
    iEarly >= 0 && iLate >= 0 && iEarly < iLate,
    '排序键是 decidedAt ?? createdAt：早提议/晚确认的那条排在晚提议/待确认的那条**之前**',
    `idx(${D_EARLY})=${iEarly} < idx(${D_LATE})=${iLate}`
  )

  await clickByText(page, '.bd__seg', '最早')
  const orderOld = await page.evaluate(ORDER)
  chk(
    'E4-reverse',
    orderOld.length === 5 && orderOld.every((o, i) => o.head === EXPECT_NEW[4 - i]),
    '点「最早」后顺序完全反转',
    orderOld.map((o) => o.head).join(' | ')
  )
  if (shot) await shot('31-dec-sort-earliest.png')

  /* 筛选与排序共存：切到「已确认」后，顺序仍由排序键决定（两个方向都看）。 */
  await clickByText(page, '.bd__decfilter', '已确认', { prefix: true })
  const fOld = await page.evaluate(ORDER)
  chk(
    'E5-filter-oldest',
    fOld.length === 2 && fOld[0].head === D_EARLY && fOld[1].head === D_LONG,
    '筛选「已确认」+「最早」：仍按裁决时刻升序（排序没被筛选吃掉）',
    fOld.map((o) => o.head).join(' | ')
  )
  await clickByText(page, '.bd__seg', '最新')
  const fNew = await page.evaluate(ORDER)
  chk(
    'E5-filter-order',
    fNew.length === 2 && fNew[0].head === D_LONG && fNew[1].head === D_EARLY,
    '筛选「已确认」+「最新」：按裁决时刻倒序',
    fNew.map((o) => o.head).join(' | ')
  )
  if (shot) await shot('32-dec-filter-confirmed.png')

  /* 排序不持久化：切页签（组件卸载重建）回来应回到默认「最新」。 */
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.bd__decfilter__opt')].find((x) => (x.textContent || '').trim().startsWith('全部'))
    if (b) b.click()
  })
  await sleep(300)
  const tabClick = async (label) =>
    page.evaluate((lb) => {
      const t = [...document.querySelectorAll('.bd__tab')].find((b) => (b.textContent || '').trim().startsWith(lb))
      if (!t) return false
      t.click()
      return true
    }, label)
  const t1 = await tabClick('描述')
  await sleep(500)
  const t2 = await tabClick('决策')
  await sleep(600)
  const segs2 = await page.evaluate(SEG_STATE)
  chk(
    'E6-no-persist',
    t1 && t2 && segs2.some((s) => s.text === '最新' && s.on),
    '切走再回来回到默认「最新」（排序不按卡/不按会话持久化）',
    `${t1}/${t2} ${JSON.stringify(segs2)}`
  )

  /* ── F 宽度 ─────────────────────────────────────────────────────── */
  console.log('\n--- F. 宽度（占满容器 / 窄窗不溢出） ---')
  await page.setViewport({ width: 1568, height: 1200, deviceScaleFactor: 1 })
  await sleep(500)
  const w = await page.evaluate(WIDTHS)
  chk(
    'F1-right-edge',
    !!w.dsec && w.decs.length === 5 && w.decs.every((d) => Math.abs(d.right - w.dsec.right) <= 2),
    '每条决策的右缘与决策区块右缘齐（≤2px）',
    `dec ${w.decs.map((d) => d.right).join(',')} vs dsec ${w.dsec && w.dsec.right}`
  )
  /* 阈值 90%：旧版每处 `max-width: min(100%, 520px)`，在 1568 视口下条目只剩 520 宽（约 57%），
     这条断言就是防它悄悄回来。`.bd__commit` 只打印作参考——提交条目自带 `max-width: 620px`，比不得。 */
  chk(
    'F1-fullwidth',
    !!w.dsec && w.decs.length === 5 && w.decs.every((d) => d.w >= w.dsec.w * 0.9),
    '决策条目占满区块宽度（删掉 max-width 520 后不再只占左半）',
    `dec.w=${w.decs.map((d) => d.w).join(',')} dsec.w=${w.dsec && w.dsec.w} 提交条目 right=${w.commit && w.commit.right}（仅参考，不断言）`
  )

  await page.setViewport({ width: 760, height: 1200, deviceScaleFactor: 1 })
  await sleep(600)
  const w2 = await page.evaluate(WIDTHS)
  chk('F2-narrow-no-overflow', w2.doc.scrollW <= w2.doc.clientW, '760 视口无横向溢出', `scrollW=${w2.doc.scrollW} clientW=${w2.doc.clientW}`)
  chk(
    'F2-narrow-align',
    !!w2.dsec && w2.decs.length === 5 && w2.decs.every((d) => Math.abs(d.right - w2.dsec.right) <= 2),
    '760 视口下决策条目仍与区块右缘齐',
    `dec ${w2.decs.map((d) => d.right).join(',')} vs dsec ${w2.dsec && w2.dsec.right}`
  )
  if (shot) await shot('34-dec-narrow-760.png')
  await page.setViewport({ width: 1568, height: 1200, deviceScaleFactor: 1 })
  await sleep(300)
}

/* --------------------------------------------------------------------------
 * 入口
 * ------------------------------------------------------------------------ */

/** 截图。**必须带 `animations: 'disabled'`**：页面上有无限动画时 CDP 会等到 protocolTimeout。 */
function makeShot(page) {
  return (name) => page.screenshot({ path: path.join(SHOTS, name), fullPage: true, animations: 'disabled' })
}

async function main() {
  const breakArg = process.argv.find((a) => a.startsWith('--break'))
  const breakName = breakArg ? breakArg.split('=')[1] || '' : ''
  if (breakName && !BREAKS[breakName]) {
    console.error(`--break 只认 ${Object.keys(BREAKS).join(' / ')}，收到「${breakName}」`)
    process.exit(2)
  }

  if (!(await devServerAlive())) {
    /* 显式 SKIP，不静默也不报红：没起 dev server 等于「没跑」，不能算通过。 */
    console.log(`==SKIP== ${URL_5173} 上没有 dev server（先跑 npm run dev:renderer），本次未跑`)
    process.exit(0)
  }
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  fs.mkdirSync(SHOTS, { recursive: true })

  let restore = () => {}
  let browser = null
  const pageErrors = []
  const fails = []
  let pass = 0
  let shot = null
  let chk
  if (breakName) {
    console.log(`\n[反证 ${breakName}] ${BREAKS[breakName].desc}`)
    restore = applyBreak(breakName)
  }

  try {
    browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'], protocolTimeout: 120000 })
    const page = await browser.newPage()
    page.on('pageerror', (e) => pageErrors.push(e.message))
    await page.setViewport({ width: 1568, height: 1200, deviceScaleFactor: 1 })
    await sleep(400) /* 等 vite 的文件监听把改过的源码重编一次 */

    if (breakName) {
      chk = (id, cond) => {
        if (!cond) fails.push(id)
      }
    } else {
      shot = makeShot(page)
      chk = (id, cond, label, detail) => {
        if (cond) {
          pass++
          console.log(`  PASS [${id}] ${label}${detail ? ` :: ${detail}` : ''}`)
        } else {
          fails.push(id)
          console.log(`  FAIL [${id}] ${label}${detail ? ` :: ${detail}` : ''}`)
        }
      }
    }

    await openDecisions(page)
    await runChecks(page, chk, shot)

    /* 页面里的报错也算红：断言全过但控制台在报错，说明有东西静默坏了（React key / 渲染分支）。 */
    if (pageErrors.length) {
      chk('Z-pageerror', false, '页面无运行时报错', pageErrors.slice(0, 2).join(' / '))
    } else {
      chk('Z-pageerror', true, '页面无运行时报错', '0 条')
    }
  } finally {
    if (browser) await browser.close()
    restore()
  }

  if (breakName) {
    const want = BREAKS[breakName].expect
    const missing = want.filter((id) => !fails.includes(id))
    const extra = fails.filter((id) => !want.includes(id))
    console.log(`  变红的断言：${fails.length ? fails.join(', ') : '（无）'}`)
    console.log(`  期望变红：${want.join(', ')}`)
    if (missing.length) console.log(`  ✗ 该红没红：${missing.join(', ')}（这条断言守不住这处改动）`)
    if (extra.length) console.log(`  ✗ 额外变红：${extra.join(', ')}（与其他断言耦合，或反证改得太宽）`)
    const ok = missing.length === 0 && extra.length === 0
    console.log(ok ? '\n结论：反证成立 —— 只有期望的那几条变红' : '\n结论：反证不成立')
    process.exit(ok ? 0 : 1)
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) console.log(`未过断言：${fails.join(', ')}`)
  console.log(`截图：${SHOTS}`)
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error(String((e && e.stack) || e).slice(0, 2000))
  process.exit(1)
})
