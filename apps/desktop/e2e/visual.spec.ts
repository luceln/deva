import { expect, test, type Page } from '@playwright/test'
import { clickText, fresh, openBoard, openCard, openDrawer, switchProject } from './helpers'

/**
 * 旧走查脚本 `.loop/verify-mobile.cjs` 的 E5「视觉与几何」（原第 1477–1641 行）迁到 Playwright。
 *
 * 12 个检查点一一对应旧脚本的 12 个 label：chat / drawer / board / board-menu / card-detail /
 * category-view / category-detail / archive-closed / archive-trash / settings / model-settings /
 * E5-dialog。判据原样保留：
 *   - `documentElement.scrollWidth <= 390`（无横向溢出）；
 *   - 选择器 `.mx .mx-iconbtn, .mx .mx-btn:not(.mx-btn--sm), .mx .ib, .mx .btn:not(.mx-btn--sm),
 *     dialog.sheet button` 里可见控件宽高均 ≥ 44；
 *   - 全程控制台无 error（`console` 的 error + `pageerror`，在导航前就挂好监听）。
 *
 * 每屏另留一张 `toHaveScreenshot` 视觉基线（`e2e/__screenshots__/visual.spec.ts-snapshots/`）。
 */

const WIDTH = 390
const HEIGHT = 844
/** 旧脚本的临时验收页：单挂原版（非 `.mx`）设置页，验原版对话框。 */
const HARNESS_URL = '/dlg-harness.html'
/** 旧脚本 geom() 里的同一串选择器，逐字符保留。 */
const GEOM_SEL =
  '.mx .mx-iconbtn, .mx .mx-btn:not(.mx-btn--sm), .mx .ib, .mx .btn:not(.mx-btn--sm), dialog.sheet button'

type Small = { c: string; t: string; w: number; h: number }

/** 控制台错误收集：必须在任何 goto 之前调用（监听器挂上之后才导航）。 */
function collectConsoleErrors(page: Page): string[] {
  const errs: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') errs.push(`console.error: ${msg.text()}`)
  })
  page.on('pageerror', (err) => errs.push(`pageerror: ${err.message}`))
  return errs
}

/**
 * 冻结 `Date.now()`（定时器照常跑，只是时间不再前进）。
 *
 * mock 数据与界面上的时间文案都相对「现在」生成：入口屏会话行的时:分、卡面「最近活动 N 分钟前」、
 * 归档行「结项于 YYYY-MM-DD」、回收站「剩余 N 天」——不冻结的话同一屏隔一天/隔一分钟截图就对不上，
 * 基线第二天必挂。冻结到一个固定时刻后这些文案全部确定，断言本身一条不减。
 */
async function freezeClock(page: Page): Promise<void> {
  await page.clock.setFixedTime(new Date('2026-12-20T10:00:00+08:00'))
}

/** 进入 mock 入口屏（全部对话）并等 4 条会话行都渲染完，避免量测/截图落在半成品上。 */
async function openLanding(page: Page): Promise<void> {
  await fresh(page)
  await expect(page.locator('.page .row')).toHaveCount(4)
}

/** 量几何：横向溢出 + 偏小控件清单（`page.evaluate` 只负责量，断言交给 `expect`）。 */
async function measure(page: Page): Promise<{ sw: number; small: Small[] }> {
  return page.evaluate((sel) => {
    const sw = document.documentElement.scrollWidth
    const small = [...document.querySelectorAll(sel)]
      .filter((e) => {
        const r = e.getBoundingClientRect()
        const cs = getComputedStyle(e)
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'
      })
      .map((e) => {
        const r = e.getBoundingClientRect()
        const el = e as HTMLElement
        return {
          c: e.className.toString().slice(0, 26),
          t: (el.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 10),
          w: Math.round(r.width),
          h: Math.round(r.height)
        }
      })
      .filter((x) => x.w < 44 || x.h < 44)
    return { sw, small }
  }, GEOM_SEL)
}

/** 旧脚本 `geom(label)` 的断言：390 宽无横向溢出、主要可点控件 ≥ 44。 */
async function expectGeometry(page: Page, label: string): Promise<void> {
  const g = await measure(page)
  expect(g.sw, `${label} 屏：390 宽无横向溢出（scrollWidth <= ${WIDTH}）`).toBeLessThanOrEqual(WIDTH)
  expect(g.small, `${label} 屏：主要可点控件宽高均 ≥ 44`).toEqual([])
}

/**
 * 原版居中对话框（`src/mobile/dialog.tsx`）的按钮：`.dlg` 是 `role=dialog` 的 div，不是原生 `<dialog>`，
 * 所以 helpers 里的 `dialogButton()`（找 `dialog.dlg button`）够不着它，这里按 `.dlg` 点。
 */
async function dlgButton(page: Page, text: string): Promise<void> {
  await page.locator('.dlg .dlg__btns button').filter({ hasText: text }).first().click()
}

/* ══════════════════════ E5：12 个检查点 ══════════════════════ */

/**
 * 旧脚本的 `await fresh(); await geom('chat')` 落在入口屏（全部对话列表）上——
 * `/?mock=1` 开局就是这个屏，不是会话页。这里原样保留那条量测，
 * 顺手再把真正的会话屏（含停靠区）拍一张 `chat.png` 基线。
 */
test('E5-chat 入口屏（全部对话）390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)

  await expectGeometry(page, 'chat')
  await expect(page).toHaveScreenshot('chat-list.png', { fullPage: false })

  await page.locator('.row').filter({ hasText: '主对话' }).click()
  await expect(page.locator('.page--chat.mx')).toBeVisible()
  await expect(page.locator('.page--chat.mx .mx-dock')).toBeVisible()
  await expect(page).toHaveScreenshot('chat.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-drawer 抽屉 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openDrawer(page)
  await expect(page.locator('.drawer .nav').filter({ hasText: '看板' })).toBeVisible()

  await expectGeometry(page, 'drawer')
  await expect(page).toHaveScreenshot('drawer.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-board 看板首页（一行工具条）390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await expect(page.locator('.mx-boardbar')).toBeVisible()
  await expect(page.locator('.mx-boardbar')).toContainText('Deva')
  await expect(page.locator('.mx-stages__btn').first()).toBeVisible()
  await expect(page.locator('.mx-card__main').first()).toBeVisible()

  await expectGeometry(page, 'board')
  await expect(page).toHaveScreenshot('board.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-board-menu 卡操作菜单 Sheet 打开时 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({
  page
}) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)

  await page.locator('.mx-card__more').first().click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet.locator('button').filter({ hasText: '移到回收站' })).toBeVisible()

  await expectGeometry(page, 'board-menu')
  await expect(page).toHaveScreenshot('board-menu.png', { fullPage: false })

  // Sheet 是原生 dialog：Esc 由浏览器触发 cancel → 关闭（不是 sleep 出来的）。
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)

  expect(errs).toEqual([])
})

test('E5-card-detail 卡详情 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await clickText(page, '.mx-stages__btn', '实现中')
  await openCard(page, 99)
  await expect(page.locator('.mx-cardpage .mx-top__title')).toHaveText('#99')
  await expect(page.locator('.mx-cardpage .mx-cardhead__title')).toBeVisible()

  await expectGeometry(page, 'card-detail')
  await expect(page).toHaveScreenshot('card-detail.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-category-view 归类视图（Deva Plus）390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({
  page
}) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await clickText(page, '.mx-board .seg button', '归类')
  await expect(page.locator('.mx-boardbar')).toContainText('Deva Plus')
  await expect(page.locator('.mx-card__main').filter({ hasText: '#60' })).toBeVisible()

  await expectGeometry(page, 'category-view')
  await expect(page).toHaveScreenshot('category-view.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-category-detail 归类详情 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await clickText(page, '.mx-board .seg button', '归类')
  await openCard(page, 60)
  await expect(page.locator('.mx-cardpage .mx-top__title')).toHaveText('#60')
  await expect(page.locator('.mx-cardpage .mx-cardhead__title')).toBeVisible()

  await expectGeometry(page, 'category-detail')
  await expect(page).toHaveScreenshot('category-detail.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-archive-closed 归档-已结项 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await page.locator('.mx-board [aria-label="归档"]').click()
  await expect(page.locator('.mx-archive')).toBeVisible()
  await expect(page.locator('.mx-archive .mx-card__main').filter({ hasText: '#70' })).toBeVisible()

  await expectGeometry(page, 'archive-closed')
  await expect(page).toHaveScreenshot('archive-closed.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-archive-trash 归档-回收站 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openBoard(page)
  await page.locator('.mx-board [aria-label="归档"]').click()
  await expect(page.locator('.mx-archive')).toBeVisible()
  await clickText(page, '.mx-archive .seg button', '回收站')
  await expect(page.locator('.mx-archive .mx-card__main').filter({ hasText: '#71' })).toBeVisible()
  await expect(page.locator('.mx-archive .mx-card__main').filter({ hasText: '#73' })).toBeVisible()

  await expectGeometry(page, 'archive-trash')
  await expect(page).toHaveScreenshot('archive-trash.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-settings 设置页 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openDrawer(page)
  await clickText(page, '.drawer .nav', '设置')
  await expect(page.locator('.page .set__cap').first()).toBeVisible()
  await expect(page.locator('.page .cell').filter({ hasText: '断开' })).toBeVisible()

  await expectGeometry(page, 'settings')
  await expect(page).toHaveScreenshot('settings.png', { fullPage: false })

  expect(errs).toEqual([])
})

test('E5-model-settings 模型设置页 390 宽无横向溢出、主要可点控件 ≥44、控制台无 error', async ({ page }) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await openLanding(page)
  await openDrawer(page)
  await clickText(page, '.drawer .nav', '设置')
  await expect(page.locator('.page .set__cap').first()).toBeVisible()
  await clickText(page, '.page .cell', '模型')
  const models = page.locator('.mx-settings')
  await expect(models).toBeVisible()
  await expect(models).toContainText('模型服务商')
  await expect(models).toContainText('OpenAI')

  await expectGeometry(page, 'model-settings')
  await expect(page).toHaveScreenshot('model-settings.png', { fullPage: false })

  expect(errs).toEqual([])
})

/**
 * 旧脚本的 `E5-dialog`：走非 `.mx` 路径的原版设置页（`dlg-harness.html`），验原版对话框——
 * 遮罩居中 + role=dialog + aria-modal + 输入框自动聚焦并全选 + dialog 矩形在 390×844 内 +
 * 按钮 取消|保存；取消 / Esc / 点遮罩三种都能关；「断开」是 danger 确认框且矩形在视口内；全程无 console error。
 */
test('E5-dialog 非 .mx 原版设置页对话框：遮罩居中、输入框自动聚焦并全选、取消/Esc/点遮罩关闭、danger 确认框样式正常', async ({
  page
}) => {
  const errs = collectConsoleErrors(page)
  await freezeClock(page)
  await page.goto(HARNESS_URL)
  const shownAs = page.locator('.app .cell').filter({ hasText: '显示为' })
  await expect(shownAs).toBeVisible()

  // 验收页是原版路径：整页不该出现二开的 .mx 根类。
  const outside = await page.evaluate(() => !document.querySelector('.mx'))
  expect(outside, 'dlg-harness 页面无 .mx').toBe(true)

  /* ── 「显示为」：输入框对话框 ── */
  await shownAs.click()
  const dlg = page.locator('.dlg')
  await expect(dlg).toBeVisible()
  await expect(page.locator('.dim.dim--center')).toBeVisible()

  const inp = dlg.locator('input.dlg__in')
  await expect(inp).toBeFocused()

  const d1 = await page.evaluate(() => {
    const d = document.querySelector('.dlg')
    const el = d?.querySelector('input.dlg__in') as HTMLInputElement | null
    const r = d?.getBoundingClientRect()
    return {
      dim: !!document.querySelector('.dim.dim--center'),
      role: d?.getAttribute('role'),
      modal: d?.getAttribute('aria-modal'),
      focused: document.activeElement === el,
      selStart: el?.selectionStart,
      selEnd: el?.selectionEnd,
      len: el?.value.length,
      rect: r
        ? {
            l: Math.round(r.left),
            t: Math.round(r.top),
            r: Math.round(r.right),
            b: Math.round(r.bottom),
            w: Math.round(r.width),
            h: Math.round(r.height)
          }
        : null,
      btns: d ? [...d.querySelectorAll('.dlg__btns button')].map((b) => (b as HTMLElement).innerText.trim()) : []
    }
  })

  expect(d1.dim, '遮罩 .dim.dim--center 在').toBe(true)
  expect(d1.role, '对话框 role=dialog').toBe('dialog')
  expect(d1.modal, '对话框 aria-modal=true').toBe('true')
  expect(d1.focused, '输入框自动聚焦').toBe(true)
  expect(d1.selStart, '输入框全选（起点 0）').toBe(0)
  expect(d1.selEnd, '输入框全选（终点 = 文本长度）').toBe(d1.len)
  expect(d1.len, '输入框里有当前设备名').toBeGreaterThan(0)
  expect(d1.rect, '对话框有矩形').not.toBeNull()
  expect(d1.rect?.l ?? -1, '对话框左边在视口内').toBeGreaterThanOrEqual(0)
  expect(d1.rect?.r ?? WIDTH + 1, '对话框右边不超出 390').toBeLessThanOrEqual(WIDTH)
  expect(d1.rect?.t ?? -1, '对话框上边在视口内').toBeGreaterThanOrEqual(0)
  expect(d1.rect?.b ?? HEIGHT + 1, '对话框下边不超出 844').toBeLessThanOrEqual(HEIGHT)
  expect(d1.rect?.w ?? 0, '对话框宽度 > 200').toBeGreaterThan(200)
  expect(d1.btns.join('|'), '按钮就是 取消 | 保存').toBe('取消|保存')

  await expect(page).toHaveScreenshot('settings-dialog-rename.png', { fullPage: false })

  // ①点「取消」关
  await dlgButton(page, '取消')
  await expect(dlg).toHaveCount(0)

  // ②Esc 关（输入框自动聚焦，Esc 由输入框的 onKeyDown 接）
  await shownAs.click()
  await expect(dlg).toBeVisible()
  await expect(inp).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)

  // ③点遮罩（视口左上角 4,4，对话框之外）关
  await shownAs.click()
  await expect(dlg).toBeVisible()
  await page.locator('.dim.dim--center').click({ position: { x: 4, y: 4 } })
  await expect(dlg).toHaveCount(0)

  /* ── 「断开」：danger 确认框 ── */
  await clickText(page, '.app .cell', '断开')
  await expect(dlg).toBeVisible()
  await expect(dlg.locator('.dlg__btns button.is-danger')).toBeVisible()

  const d4 = await page.evaluate(() => {
    const d = document.querySelector('.dlg')
    const r = d?.getBoundingClientRect()
    return {
      danger: !!d?.querySelector('.dlg__btns button.is-danger'),
      rect: r ? { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) } : null,
      btns: d ? [...d.querySelectorAll('.dlg__btns button')].map((b) => (b as HTMLElement).innerText.trim()) : []
    }
  })

  expect(d4.danger, '危险按钮 .is-danger 在').toBe(true)
  expect(d4.btns, '危险确认框有 取消 + 确认两个按钮').toHaveLength(2)
  expect(d4.rect, '危险确认框有矩形').not.toBeNull()
  expect(d4.rect?.l ?? -1, '危险确认框左边在视口内').toBeGreaterThanOrEqual(0)
  expect(d4.rect?.r ?? WIDTH + 1, '危险确认框右边不超出 390').toBeLessThanOrEqual(WIDTH)
  expect(d4.rect?.t ?? -1, '危险确认框上边在视口内').toBeGreaterThanOrEqual(0)
  expect(d4.rect?.b ?? HEIGHT + 1, '危险确认框下边不超出 844').toBeLessThanOrEqual(HEIGHT)

  await expect(page).toHaveScreenshot('settings-dialog-disconnect.png', { fullPage: false })

  await dlgButton(page, '取消')
  await expect(dlg).toHaveCount(0)

  expect(errs, '全程控制台无 error').toEqual([])
})
