#!/usr/bin/env node
/*
 * #87 判据：看板面板新增「全部」板视图（默认进入，需求与 Bug 一起看）。
 *
 * 覆盖三层：
 *   A 界面（dev-mock 预览 127.0.0.1:5173，headless Chrome）：
 *     A1 默认进入「全部」：页签三项 全部 / 需求 / Bug，「全部」选中
 *     A2 全部视图里需求与 Bug 都出现，且每张卡都带需求 / Bug 徽标（与 mock 卡 kind 一致）
 *     A3 全部视图里需求 / Bug 的卡数分别等于 mock 里两板的工作项数
 *     A4 切到「需求」：只剩需求板的工作项、卡面不重复挂板属徽标
 *     A5 切到「Bug」：只剩 Bug 板的工作项、卡面不重复挂板属徽标
 *     A6 单板下左栏归类组仍全量显示（不因切板消失）
 *     A7 全部视图点「新建卡」：板属只有 需求 / Bug 两项（没有「全部」），默认落需求
 *     A8 Bug 单板点「新建卡」：默认落 Bug（单板新建行为与改前一致）
 *     A9 设置 › 看板偏好 › 默认看板：选项含 全部 / 需求 / Bug，默认「全部」选中
 *     A10 在设置里改默认板为「需求」→ 刷新后默认停在需求板（旧配置显式 req 行为不变）；
 *         改回「全部」→ 刷新后默认回到全部；mock 收到非法 defaultKind 时忽略、不写坏
 *   C 主进程设置读写（bundle `main/services/board-settings.ts`，独立临时 DEVA_HOME）：
 *     C1 DEFAULT_BOARD_SETTINGS.defaultKind === 'all'
 *     C2 无配置文件 → all
 *     C3 缺 defaultKind 字段 → all
 *     C4 显式 req → req
 *     C5 显式 bug → bug
 *     C6 显式 all → all
 *     C7 未知值 → all（不是回落 req）
 *     C8 类型不对（数字）→ all
 *     C9 写入 all / req / bug 分别落盘并可读回
 *     C10 写入非法值被忽略（不写坏、不整体拒绝）
 *
 * 反向注入（`--break=`，UI 断点临时改磁盘源码、跑完还原；主进程断点走 esbuild onLoad）：
 *   --break=no-all-filter   全部视图仍按 req 过滤            → A2 / A3 红
 *   --break=no-kind-badge   全部视图不挂板属徽标              → A2 红
 *   --break=default-req     默认视图改回需求                  → A1 / A10 红
 *   --break=main-fallback-req  主进程缺字段 / 未知值回落 req   → C3 / C7 / C8 / C8b 红
 *   --break=main-reject-all    主进程写入拒绝 all              → C9 红
 *
 * 用法：node .deva/qa/check-board-all-view.cjs [--break=...]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const STUB = path.join(QA, 'stub-electron.cjs')
const SHOTS = path.join(REPO, '.deva', 'design', 'shots')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = []
let pass = 0
let fail = 0
const ok = (id, label, cond, extra) => {
  if (cond) {
    pass++
    log.push(`PASS ${id} ${label}${extra ? ' :: ' + extra : ''}`)
  } else {
    fail++
    log.push(`FAIL ${id} ${label}${extra ? ' :: ' + extra : ''}`)
  }
}

const findChrome = () =>
  [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ]
    .filter(Boolean)
    .find((p) => fs.existsSync(p))

/* ── 主进程设置 bundle ─────────────────────────────────────────────────────── */
async function buildSettingsBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'board-all-view')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `settings-entry-${process.pid}.ts`)
  const outFile = path.join(outDir, `settings-bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export { readBoardSettings, writeBoardSettings } from ${JSON.stringify(
      path.join(SRC, 'main', 'services', 'board-settings')
    )}\n` + `export { DEFAULT_BOARD_SETTINGS } from ${JSON.stringify(path.join(SRC, 'shared', 'board-protocol'))}\n`
  )
  const swap = (src, anchor, repl, tag) => {
    if (!src.includes(anchor)) throw new Error(`break ${tag} 锚点没命中：${anchor}`)
    return src.replace(anchor, repl)
  }
  const breakPlugin = {
    name: 'break-board-settings',
    setup(build) {
      build.onLoad({ filter: /services[\\/]board-settings\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'main-fallback-req') {
          src = swap(src, "        : 'all',", "        : 'req',", 'main-fallback-req')
        }
        if (BREAK === 'main-reject-all') {
          src = swap(src, " || patch.defaultKind === 'all'", '', 'main-reject-all')
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins: BREAK.startsWith('main-') ? [breakPlugin] : []
  })
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(outFile)
  try {
    fs.unlinkSync(outFile)
  } catch {
    /* ignore */
  }
  return mod
}

function runMainSettings(mod) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-board-all-'))
  process.env.DEVA_HOME = home
  const file = () => path.join(home, 'board-settings.json')
  const writeRaw = (obj) => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(file(), JSON.stringify(obj))
  }
  const disk = () => JSON.parse(fs.readFileSync(file(), 'utf8'))

  ok('C1', 'DEFAULT_BOARD_SETTINGS.defaultKind 默认是 all', mod.DEFAULT_BOARD_SETTINGS.defaultKind === 'all', mod.DEFAULT_BOARD_SETTINGS.defaultKind)

  try {
    fs.rmSync(file(), { force: true })
  } catch {
    /* ignore */
  }
  ok('C2', '无配置文件时 defaultKind = all', mod.readBoardSettings().defaultKind === 'all', mod.readBoardSettings().defaultKind)

  writeRaw({})
  ok('C3', '缺 defaultKind 字段（旧配置没配过）→ all', mod.readBoardSettings().defaultKind === 'all', mod.readBoardSettings().defaultKind)

  writeRaw({ defaultKind: 'req' })
  ok('C4', '显式存 req → 原样保留 req', mod.readBoardSettings().defaultKind === 'req', mod.readBoardSettings().defaultKind)

  writeRaw({ defaultKind: 'bug' })
  ok('C5', '显式存 bug → 原样保留 bug', mod.readBoardSettings().defaultKind === 'bug', mod.readBoardSettings().defaultKind)

  writeRaw({ defaultKind: 'all' })
  ok('C6', '显式存 all → 原样保留 all', mod.readBoardSettings().defaultKind === 'all', mod.readBoardSettings().defaultKind)

  writeRaw({ defaultKind: 'weird' })
  ok('C7', '未知值 → 回落 all（不是 req）', mod.readBoardSettings().defaultKind === 'all', mod.readBoardSettings().defaultKind)

  writeRaw({ defaultKind: 123 })
  ok('C8', '类型不对（数字）→ 回落 all', mod.readBoardSettings().defaultKind === 'all', mod.readBoardSettings().defaultKind)

  writeRaw({ columnWidth: '280' })
  const withOther = mod.readBoardSettings()
  ok('C8b', '缺 defaultKind 但其它字段有效：其它字段保留、defaultKind = all', withOther.defaultKind === 'all' && withOther.columnWidth === '280', JSON.stringify(withOther))

  /* 从显式 req 起写 all：避免「缺省本来就是 all」把「写入 all 被拒」误判成通过。 */
  writeRaw({ defaultKind: 'req' })
  let r = mod.writeBoardSettings({ defaultKind: 'all' })
  ok('C9a', '写入 all：成功且回执与磁盘都是 all', r.ok === true && r.card?.defaultKind === 'all' && disk().defaultKind === 'all', JSON.stringify({ r, disk: disk().defaultKind }))
  r = mod.writeBoardSettings({ defaultKind: 'req' })
  ok('C9b', '写入 req：成功且落盘 req', r.ok === true && r.card?.defaultKind === 'req' && disk().defaultKind === 'req', JSON.stringify({ r, disk: disk().defaultKind }))
  r = mod.writeBoardSettings({ defaultKind: 'bug' })
  ok('C9c', '写入 bug：成功且落盘 bug', r.ok === true && r.card?.defaultKind === 'bug' && disk().defaultKind === 'bug', JSON.stringify({ r, disk: disk().defaultKind }))

  r = mod.writeBoardSettings({ defaultKind: 'weird' })
  ok('C10a', '写入非法 defaultKind 被忽略：不写坏、原值 bug 保持', r.ok === true && r.card?.defaultKind === 'bug' && disk().defaultKind === 'bug', JSON.stringify({ r, disk: disk().defaultKind }))
  r = mod.writeBoardSettings({ columnWidth: '280', defaultKind: 'weird' })
  const after = disk()
  ok('C10b', '非法 defaultKind 与合法字段同批写入：合法字段照改、defaultKind 不变', r.ok === true && after.columnWidth === '280' && after.defaultKind === 'bug', JSON.stringify({ r, after }))

  try {
    fs.rmSync(home, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/* ── UI 反向注入：临时改磁盘源码（留 .qa-bak 兜底，跑完必还原） ─────────────── */
const UI_PATCHES = {
  'no-all-filter': {
    file: path.join(SRC, 'renderer', 'src', 'redesign', 'BoardPane.tsx'),
    from: "kind === 'all' ? projectCards : projectCards.filter((c) => c.kind === kind)",
    to: "kind === 'all' ? projectCards.filter((c) => c.kind === 'req') : projectCards.filter((c) => c.kind === kind)"
  },
  'no-kind-badge': {
    file: path.join(SRC, 'renderer', 'src', 'redesign', 'BoardWorkspace.tsx'),
    from: 'showKind={kind === \'all\'}',
    to: 'showKind={false}'
  },
  'default-req': {
    file: path.join(SRC, 'renderer', 'src', 'redesign', 'BoardPane.tsx'),
    from: "const [kind, setKind] = useState<BoardViewKind>('all')",
    to: "const [kind, setKind] = useState<BoardViewKind>('req')",
    second: { from: 'setKind(settings.defaultKind)', to: "setKind('req')" }
  }
}

function applyUiPatch(name) {
  const p = UI_PATCHES[name]
  if (!p) return null
  const original = fs.readFileSync(p.file, 'utf8')
  if (!original.includes(p.from)) throw new Error(`break ${name} 锚点没命中：${p.from}`)
  let next = original.replace(p.from, p.to)
  if (p.second) {
    if (!next.includes(p.second.from)) throw new Error(`break ${name} 第二锚点没命中：${p.second.from}`)
    next = next.replace(p.second.from, p.second.to)
  }
  const bak = p.file + '.qa-bak'
  fs.writeFileSync(bak, original)
  fs.writeFileSync(p.file, next)
  return () => {
    fs.writeFileSync(p.file, fs.readFileSync(bak, 'utf8'))
    try {
      fs.unlinkSync(bak)
    } catch {
      /* ignore */
    }
  }
}

/* ── UI 判据 ─────────────────────────────────────────────────────────────── */
async function runUi() {
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
    })
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })

    const openBoard = async () => {
      await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })
      await sleep(900)
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.cf-navbtn')].find((x) =>
          (x.getAttribute('aria-label') || '').includes('看板')
        )
        b?.click()
      })
      await sleep(1100)
    }
    const boardState = () =>
      page.evaluate(async () => {
        const radios = [...document.querySelectorAll('.bd-workspace__kind [role="radio"]')].map((r) => ({
          text: (r.textContent || '').trim(),
          checked: r.getAttribute('aria-checked') === 'true'
        }))
        const cards = [...document.querySelectorAll('.bd__card')].map((c) => ({
          id: c.getAttribute('data-board-card'),
          badge: (c.querySelector('.bd__kindbadge')?.textContent || '').trim()
        }))
        const raw = await window.deva.board.list()
        /* 归类判定底集含已结项 / 回收站（与界面 `catalogCards` 同口径：只剩结项子卡的旧归类仍是归类）。 */
        const archived = [...(await window.deva.board.listClosed()), ...(await window.deva.board.listTrash())]
        const hasKids = new Set([...raw, ...archived].filter((c) => c.parentId).map((c) => c.parentId))
        const isCat = (c) => c.cardType === 'category' || (!c.cardType && hasKids.has(c.id))
        /* 正常四列视图不渲染「已取消」旁路列（它有自己的已取消视图），期望集合同样排除。 */
        const items = raw.filter((c) => !isCat(c) && c.column !== 'cancel')
        return {
          radios,
          cards,
          totalBadge: (document.querySelector('.bd-workspace__total')?.textContent || '').trim(),
          catRows: document.querySelectorAll('.bd__left .bd__catrow').length,
          expected: {
            req: items.filter((c) => c.kind === 'req').map((c) => c.id).sort(),
            bug: items.filter((c) => c.kind === 'bug').map((c) => c.id).sort(),
            kindById: Object.fromEntries(items.map((c) => [c.id, c.kind]))
          }
        }
      })
    const clickKind = async (label) => {
      await page.evaluate((t) => {
        const btn = [...document.querySelectorAll('.bd-workspace__kind [role="radio"]')].find(
          (r) => (r.textContent || '').trim() === t
        )
        btn?.click()
      }, label)
      await sleep(350)
    }
    const clickNewCard = async () => {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('.bd-workspace__actions button')].find(
          (b) => (b.textContent || '').trim() === '新建卡'
        )
        btn?.click()
      })
      await sleep(350)
      return page.evaluate(() => {
        const modal = document.querySelector('.modal__card[role="dialog"]')
        if (!modal) return null
        const field = [...modal.querySelectorAll('.cf-field')].find((f) =>
          (f.querySelector('.cf-field__label')?.textContent || '').includes('所属板')
        )
        const radios = field
          ? [...field.querySelectorAll('[role="radio"]')].map((r) => ({
              text: (r.textContent || '').trim(),
              checked: r.getAttribute('aria-checked') === 'true'
            }))
          : []
        return { radios }
      })
    }
    const closeModal = async () => {
      await page.evaluate(() => document.querySelector('.modal__card[role="dialog"] .cf-modal__close')?.click())
      await sleep(250)
    }

    await openBoard()
    let st = await boardState()
    const labelOf = (k) => (k === 'bug' ? 'Bug' : '需求')

    /* A1 默认进入全部 */
    ok(
      'A1',
      '默认进入「全部」：页签三项 全部 / 需求 / Bug，且「全部」选中',
      JSON.stringify(st.radios.map((r) => r.text)) === JSON.stringify(['全部', '需求', 'Bug']) &&
        st.radios[0]?.checked === true &&
        st.radios.filter((r) => r.checked).length === 1,
      JSON.stringify(st.radios)
    )

    /* A2 需求与 Bug 都出现，且每张卡都带正确的板属徽标 */
    const allIds = st.cards.map((c) => c.id).sort()
    const expectAll = [...st.expected.req, ...st.expected.bug].sort()
    const badgeWrong = st.cards.filter((c) => c.badge !== labelOf(st.expected.kindById[c.id]))
    ok(
      'A2a',
      '全部视图里需求与 Bug 卡都出现（DOM 卡集合 = mock 两板工作项集合）',
      JSON.stringify(allIds) === JSON.stringify(expectAll) && st.expected.req.length > 0 && st.expected.bug.length > 0,
      `DOM=${allIds.length} 期望=${expectAll.length}（req ${st.expected.req.length} / bug ${st.expected.bug.length}）`
    )
    ok(
      'A2b',
      '全部视图里每张卡都带需求 / Bug 徽标，且与卡的 kind 一致',
      st.cards.length > 0 && badgeWrong.length === 0,
      badgeWrong.length ? JSON.stringify(badgeWrong.slice(0, 5)) : `全部 ${st.cards.length} 张都有正确徽标`
    )

    /* A3 两板卡数分别等于 mock 工作项数 */
    const reqBadges = st.cards.filter((c) => c.badge === '需求').length
    const bugBadges = st.cards.filter((c) => c.badge === 'Bug').length
    ok(
      'A3',
      '全部视图下需求 / Bug 卡数分别等于两板工作项数，头部总数 = 两者之和',
      reqBadges === st.expected.req.length &&
        bugBadges === st.expected.bug.length &&
        st.totalBadge === String(expectAll.length),
      `需求=${reqBadges}/${st.expected.req.length} Bug=${bugBadges}/${st.expected.bug.length} 头部=${st.totalBadge}/${expectAll.length}`
    )

    /* A4 切到需求单板 */
    await clickKind('需求')
    const reqSt = await boardState()
    ok(
      'A4a',
      '切到「需求」：选中需求页签，只出现需求板工作项',
      reqSt.radios.find((r) => r.text === '需求')?.checked === true &&
        JSON.stringify(reqSt.cards.map((c) => c.id).sort()) === JSON.stringify(reqSt.expected.req) &&
        reqSt.expected.req.length > 0,
      `DOM=${reqSt.cards.length} 期望=${reqSt.expected.req.length}`
    )
    ok(
      'A4b',
      '需求单板下卡面不重复挂板属徽标（与改前一致）',
      reqSt.cards.every((c) => c.badge === ''),
      JSON.stringify(reqSt.cards.filter((c) => c.badge !== '').slice(0, 3))
    )
    ok(
      'A4c',
      '需求单板头部计数 = 需求板工作项数',
      reqSt.totalBadge === String(reqSt.expected.req.length),
      `${reqSt.totalBadge} vs ${reqSt.expected.req.length}`
    )

    /* A5 切到 Bug 单板 */
    await clickKind('Bug')
    const bugSt = await boardState()
    ok(
      'A5a',
      '切到「Bug」：选中 Bug 页签，只出现 Bug 板工作项',
      bugSt.radios.find((r) => r.text === 'Bug')?.checked === true &&
        JSON.stringify(bugSt.cards.map((c) => c.id).sort()) === JSON.stringify(bugSt.expected.bug) &&
        bugSt.expected.bug.length > 0,
      `DOM=${bugSt.cards.length} 期望=${bugSt.expected.bug.length}`
    )
    ok(
      'A5b',
      'Bug 单板下卡面不重复挂板属徽标（与改前一致）',
      bugSt.cards.every((c) => c.badge === ''),
      JSON.stringify(bugSt.cards.filter((c) => c.badge !== '').slice(0, 3))
    )
    ok(
      'A5c',
      'Bug 单板头部计数 = Bug 板工作项数',
      bugSt.totalBadge === String(bugSt.expected.bug.length),
      `${bugSt.totalBadge} vs ${bugSt.expected.bug.length}`
    )

    /* A6 左栏归类组仍全量显示 */
    ok(
      'A6',
      '单板（需求 / Bug）下左栏归类组仍全量显示，不因切板消失',
      reqSt.catRows > 0 && bugSt.catRows === reqSt.catRows && st.catRows === reqSt.catRows,
      `全部=${st.catRows} 需求=${reqSt.catRows} Bug=${bugSt.catRows}`
    )

    /* A7 全部视图新建卡默认落需求 */
    await clickKind('全部')
    const dlgAll = await clickNewCard()
    ok(
      'A7',
      '全部视图「新建卡」：板属只给 需求 / Bug（没有全部），默认选中需求',
      Boolean(dlgAll) &&
        JSON.stringify(dlgAll.radios.map((r) => r.text)) === JSON.stringify(['需求', 'Bug']) &&
        dlgAll.radios.find((r) => r.text === '需求')?.checked === true,
      JSON.stringify(dlgAll)
    )
    await closeModal()

    /* A8 Bug 单板新建卡默认落 Bug */
    await clickKind('Bug')
    const dlgBug = await clickNewCard()
    ok(
      'A8',
      'Bug 单板「新建卡」：默认选中 Bug（单板新建行为与改前一致）',
      Boolean(dlgBug) && dlgBug.radios.find((r) => r.text === 'Bug')?.checked === true,
      JSON.stringify(dlgBug)
    )
    await closeModal()

    /* A9 设置 › 看板偏好 › 默认看板 */
    const openBoardSettings = async () => {
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.cf-navbtn')].find((x) =>
          (x.getAttribute('aria-label') || '').includes('设置')
        )
        b?.click()
      })
      await sleep(400)
      await page.evaluate(() => {
        const n = [...document.querySelectorAll('.cf-nav__item')].find((x) =>
          (x.textContent || '').includes('看板偏好')
        )
        n?.click()
      })
      await sleep(400)
    }
    const defaultKindRadios = () =>
      page.evaluate(() => {
        const g = [...document.querySelectorAll('.cf-pane [role="radiogroup"]')].find(
          (x) => x.getAttribute('aria-label') === '默认看板'
        )
        return g
          ? [...g.querySelectorAll('[role="radio"]')].map((r) => ({
              text: (r.textContent || '').trim(),
              checked: r.getAttribute('aria-checked') === 'true'
            }))
          : []
      })
    await openBoardSettings()
    const setRadios0 = await defaultKindRadios()
    ok(
      'A9',
      '设置 › 看板偏好 › 默认看板：选项含 全部 / 需求 / Bug，默认「全部」选中',
      JSON.stringify(setRadios0.map((r) => r.text)) === JSON.stringify(['全部', '需求', 'Bug']) &&
        setRadios0.find((r) => r.text === '全部')?.checked === true,
      JSON.stringify(setRadios0)
    )

    /* A10 改默认板为需求 → 刷新后停在需求；改回全部 → 刷新后回到全部 */
    await page.evaluate(() => {
      const g = [...document.querySelectorAll('.cf-pane [role="radiogroup"]')].find(
        (x) => x.getAttribute('aria-label') === '默认看板'
      )
      const btn = [...(g?.querySelectorAll('[role="radio"]') ?? [])].find((r) => (r.textContent || '').trim() === '需求')
      btn?.click()
    })
    await sleep(500)
    const persistedReq = await page.evaluate(async () => (await window.deva.board.getSettings()).defaultKind)
    await closeModal()
    await openBoard()
    const afterReqReload = await boardState()
    ok(
      'A10a',
      '设置里把默认看板改成「需求」→ 落盘 req，刷新后默认停在需求单板（只出现需求卡）',
      persistedReq === 'req' &&
        afterReqReload.radios.find((r) => r.text === '需求')?.checked === true &&
        JSON.stringify(afterReqReload.cards.map((c) => c.id).sort()) === JSON.stringify(afterReqReload.expected.req),
      `persisted=${persistedReq} checked=${JSON.stringify(afterReqReload.radios)} DOM=${afterReqReload.cards.length}`
    )

    await openBoardSettings()
    await page.evaluate(() => {
      const g = [...document.querySelectorAll('.cf-pane [role="radiogroup"]')].find(
        (x) => x.getAttribute('aria-label') === '默认看板'
      )
      const btn = [...(g?.querySelectorAll('[role="radio"]') ?? [])].find((r) => (r.textContent || '').trim() === '全部')
      btn?.click()
    })
    await sleep(500)
    await closeModal()
    await openBoard()
    const afterAllReload = await boardState()
    ok(
      'A10b',
      '设置里改回「全部」→ 刷新后默认回到全部视图（两板都出现）',
      afterAllReload.radios.find((r) => r.text === '全部')?.checked === true &&
        afterAllReload.cards.some((c) => c.badge === '需求') &&
        afterAllReload.cards.some((c) => c.badge === 'Bug'),
      JSON.stringify(afterAllReload.radios)
    )

    const invalid = await page.evaluate(async () => {
      await window.deva.board.setSettings({ defaultKind: 'weird' })
      return (await window.deva.board.getSettings()).defaultKind
    })
    ok('A10c', 'mock 收到非法 defaultKind 时忽略、不写坏（保持 all）', invalid === 'all', String(invalid))

    if (!BREAK) {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
      await sleep(150)
      fs.mkdirSync(SHOTS, { recursive: true })
      await page.screenshot({ path: path.join(SHOTS, 'board-all-view-1280.png') })
    }

    ok('A11', '控制台无报错', errors.length === 0, errors.slice(0, 3).join(' | '))
  } finally {
    await browser.close()
  }
}

async function main() {
  const restore = BREAK in UI_PATCHES ? applyUiPatch(BREAK) : null
  try {
    if (restore) await sleep(700)
    const mod = await buildSettingsBundle()
    runMainSettings(mod)
    await runUi()
  } finally {
    if (restore) restore()
  }
}

main()
  .catch((e) => {
    fail++
    log.push('FAIL 脚本异常 :: ' + (e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : String(e)))
  })
  .finally(() => {
    console.log(log.join('\n'))
    console.log(`\n${pass}/${pass + fail} passed` + (BREAK ? `（break=${BREAK}，预期相关断言变红）` : ''))
    process.exit(fail ? 1 : 0)
  })
