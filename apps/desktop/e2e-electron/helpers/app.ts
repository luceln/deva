import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'

/**
 * 真机 e2e 的启动器：每个场景**一个独立进程 + 一份临时 DEVA_HOME**。
 *
 * 为什么必须独立进程：主进程里有模块级单例（config / secrets / home 缓存），同进程内重置不掉，
 * 同一个 Electron 实例里连做两个场景会互相污染（前一个场景建的卡留在后一个的索引里）。
 * 为什么 DEVA_HOME 要临时目录：判据绝不碰真实 `~/.deva-plus`（见 .deva/qa/AGENTS.md）。
 * `isolateDevData()` 用的是 `||=`，外部传入的 DEVA_HOME 优先；APPDATA / LOCALAPPDATA 一并指过去，
 * 免得 userData、缓存、单实例锁落到真实位置。
 *
 * 应用根默认由本文件位置推（`apps/desktop/e2e-electron/helpers` → `apps/desktop`），
 * 反向注入时判据会把 spec 拷到别处跑，那时用 `DEVA_E2E_APP_PATH` 指回真应用根。
 */
export const APP_PATH = (process.env.DEVA_E2E_APP_PATH || '').trim() || path.resolve(__dirname, '..', '..')

export interface LaunchedApp {
  app: ElectronApplication
  /** 主窗口。 */
  win: Page
  /** 本次运行的临时 DEVA_HOME（看 `data/`、`board.json` 落在这里）。 */
  home: string
  /** 临时根目录（home 的父目录）。 */
  root: string
  /** 渲染层报告的 console error / 未捕获异常，用例末尾断言为空。 */
  errors: string[]
  /**
   * 应用自己建了几个窗口（app 自身状态，能在用例里当断言）。
   * 注意这里**不**返回「窗口是否被隐藏」：那是本 helper 自己设的状态，回读一遍不构成证据（同义反复）。
   */
  windowCount: number
  /**
   * 关掉应用并删掉临时目录。用例必须放在 `finally` 里调，否则会留一堆后台进程。
   * `keepData: true` 只关进程、保留 home 与磁盘数据（「重开应用数据还在」那条要用它）。
   */
  close: (opts?: { keepData?: boolean }) => Promise<void>
}

export interface LaunchOptions {
  /** 复用已有 home（验证「重开应用数据还在」时用）。 */
  home?: string
  /** 启动前往 home 里预置 board.json 原文（负例用它把文件弄坏）。 */
  boardSeed?: string
}

export async function launchApp(opts: LaunchOptions = {}): Promise<LaunchedApp> {
  const root = opts.home ? path.dirname(opts.home) : fs.mkdtempSync(path.join(os.tmpdir(), 'deva-e2e-210-'))
  const home = opts.home ?? path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  if (opts.boardSeed !== undefined) fs.writeFileSync(path.join(home, 'board.json'), opts.boardSeed, 'utf8')

  const app = await electron.launch({
    args: [APP_PATH],
    cwd: APP_PATH,
    env: {
      ...process.env,
      DEVA_HOME: home,
      APPDATA: path.join(root, 'appdata'),
      LOCALAPPDATA: path.join(root, 'localappdata')
    },
    /* 首次冷启要几十秒（首帧 + 会话索引扫描），给足启动超时。 */
    timeout: 120_000
  })

  const win = await app.firstWindow({ timeout: 60_000 })
  const errors: string[] = []
  win.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))

  /* 不弹可见窗口：主窗口是 `show: false` 建出来的，随后由 ready-to-show / 首帧兜底计时器 `win.show()`
     拉起（实测那一刻 `isVisible()` 为 true，还会抢焦点）。这里把它设成**零不透明 + 不进任务栏 + 不占焦点**
     ——对外完全看不见，但 Chromium 仍在正常渲染。
     不能改成 `hide()`：隐藏窗口会停止动画帧，Playwright 的可操作判定（visible/stable）会一直等下去，
     点击全部 30 秒超时；那是把「窗口藏起来」换成「测试点不动」，问题只是挪了地方。
     也不能靠渲染层 CSS 藏内容——那是用隐藏掩盖渲染问题。
     注意：这段是**本 helper 做的事**，所以它不回读自己的结果当断言（回读 setOpacity 恒等于 0，恒绿）。 */
  const windowCount = await app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows()
    const quiet = (w: Electron.BrowserWindow): void => {
      w.setOpacity(0)
      w.setSkipTaskbar(true)
      w.blur()
    }
    for (const w of wins) {
      quiet(w)
      w.on('show', () => quiet(w))
    }
    return wins.length
  })

  await win.waitForLoadState('domcontentloaded')
  /* 等外壳真起来：左侧导航的「看板」按钮出现＝preload 桥 + 渲染层都就绪了，比 sleep 可靠。 */
  await win.getByLabel('看板').waitFor({ state: 'visible', timeout: 60_000 })

  const close = async (opts: { keepData?: boolean } = {}): Promise<void> => {
    await app.close().catch(() => undefined)
    if (!opts.keepData) fs.rmSync(root, { recursive: true, force: true })
  }

  return { app, win, home, root, errors, windowCount, close }
}

/** 等磁盘上的 board.json 出现/可解析，返回解析后的内容（`state.board.cards`）。 */
export async function readBoard(home: string): Promise<{ cards: Array<Record<string, unknown>> }> {
  const file = path.join(home, 'board.json')
  const deadline = Date.now() + 20_000
  let last = ''
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (e) {
        last = String((e as Error).message)
      }
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`board.json 迟迟没有落盘或解析不了${last ? `（${last}）` : ''}`)
}

/**
 * 量布局用的选择器。**每个类名都必须在 renderer 源码里真有定义**——写错一个，`querySelectorAll`
 * 查不到就是空集，`expect(overflowing).toEqual([])` 会恒绿（写过一版把 `.bd__card` 拼成 `.bd-card`，
 * 就是这么恒绿的）。判据 S3b 逐个核类名是否存在于 `renderer/src`。
 */
export const LAYOUT_BOXES = [
  '.bd__card',
  '.bd__col',
  '.bd__cols',
  '.bd__detailwrap',
  '.cf-conv',
  '.cf-thread',
  'h1',
  'h2'
] as const

/**
 * 两种视图下**必须命中 ≥1 个**的选择器（命中 0 = 选择器写错或界面没渲染，两者都是红）。
 * 详情页没有列与卡（`.bd__col` / `.bd__card` 只在列表视图），所以两套分开列。
 */
export const REQUIRED_HITS: Record<'detail' | 'board', string[]> = {
  detail: ['.cf-conv', '.bd__detailwrap'],
  board: ['.bd__cols', '.bd__col', '.bd__card']
}

/** 量页面几何：几个选择器各命中多少 + 是否横向溢出 + 可点控件尺寸分布。 */
export async function measureViewport(
  win: Page,
  view: 'detail' | 'board'
): Promise<{
  doc: { scrollWidth: number; clientWidth: number }
  hits: Record<string, number>
  /** REQUIRED_HITS[view] 里命中 0 的选择器（非空 = 断言不成立，别把它当空跑通过）。 */
  missing: string[]
  overflowing: Array<{ cls: string; scrollWidth: number; clientWidth: number }>
  clickables: { total: number; ok44: number; minH: number; minW: number; sample: Array<{ t: string; h: number; w: number }> }
}> {
  const required = REQUIRED_HITS[view]
  const r = await win.evaluate(
    ({ boxes, required }) => {
      const de = document.documentElement
      const hits: Record<string, number> = {}
      const overflowing: Array<{ cls: string; scrollWidth: number; clientWidth: number }> = []
      for (const sel of boxes) {
        const found = Array.from(document.querySelectorAll(sel))
        hits[sel] = found.length
        for (const el of found) {
          if (el.scrollWidth > el.clientWidth + 1) {
            overflowing.push({
              cls: String(el.className || sel).slice(0, 40),
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth
            })
          }
        }
      }
      const clickables: Array<{ t: string; h: number; w: number }> = []
      const sel = 'button, [role="button"], a, input, textarea, [role="radio"], select'
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const b = el.getBoundingClientRect()
        const s = getComputedStyle(el)
        if (!b.width || !b.height || s.display === 'none' || s.visibility === 'hidden') continue
        clickables.push({
          t: String(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 16),
          h: Math.round(b.height),
          w: Math.round(b.width)
        })
      }
      const bad = clickables.filter((c) => c.h < 44 || c.w < 44)
      return {
        doc: { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth },
        hits,
        missing: required.filter((s) => !hits[s]),
        overflowing,
        clickables: {
          total: clickables.length,
          ok44: clickables.length - bad.length,
          minH: clickables.length ? Math.min(...clickables.map((c) => c.h)) : 0,
          minW: clickables.length ? Math.min(...clickables.map((c) => c.w)) : 0,
          sample: bad.slice(0, 6)
        }
      }
    },
    { boxes: [...LAYOUT_BOXES], required }
  )
  return r
}
