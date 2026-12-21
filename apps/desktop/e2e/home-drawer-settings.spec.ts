import { expect, test, type Locator, type Page } from '@playwright/test'
import { dialogButton, fresh, openBoard, openDrawer, sheetButton } from './helpers'

/**
 * 首页弹层 / 抽屉 / 设置对话框 —— 从旧走查脚本 `.loop/verify-mobile.cjs` 迁来的六条断言：
 * A6（90–114 行 筛选 Sheet）、A7（115–138 行 遮罩滚轮）、A8（139–173 行 移到回收站确认框）、
 * E3（1386–1438 行 抽屉）、E4（1439–1476 行 设置页）、G5（2306–2386 行 原版对话框）。
 *
 * 只读的页面状态（`:modal` / 焦点 / 滚动位置 / 结构快照）用 `page.evaluate` 读，断言仍走 `expect`；
 * 旧脚本里的 `sleep()` 一律换成 web-first 断言、`expect.poll` 或按动画帧采样，没有固定等待。
 */

/** 采样若干动画帧内的 `.dlg` 是否出现：验「回车提交后不会因为同一次按键又重开」。 */
async function dlgSeenAcrossFrames(page: Page, frames: number): Promise<boolean[]> {
  return page.evaluate(async (n) => {
    const seen: boolean[] = []
    for (let i = 0; i < n; i++) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()))
      seen.push(!!document.querySelector('.dlg'))
    }
    return seen
  }, frames)
}

test('A6 筛选 Sheet 原生 dialog + 焦点陷阱 + Esc 关闭还焦点', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  await page.locator('.mx-boardbar__btn').filter({ hasText: '筛选' }).click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()

  // 原生 dialog：showModal() 打开（:modal），且焦点已经进到弹层内
  const opened = await page.evaluate(() => {
    const d = document.querySelector('dialog.sheet') as HTMLDialogElement | null
    return { modal: !!d && d.matches(':modal'), inside: !!d && d.contains(document.activeElement) }
  })
  expect(opened.modal, 'dialog.sheet 必须是原生 :modal（showModal 打开）').toBe(true)
  expect(opened.inside, '打开后焦点应落在 Sheet 内').toBe(true)

  // 焦点陷阱：连按 12 次 Tab，焦点始终不逃出 Sheet
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    await expect
      .poll(() => page.evaluate(() => !!document.querySelector('dialog.sheet')?.contains(document.activeElement)), {
        message: `第 ${i + 1} 次 Tab 后焦点仍应在 Sheet 内`
      })
      .toBe(true)
  }

  // Esc 关闭弹层，并把焦点还给「筛选」触发按钮
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect
    .poll(() => page.evaluate(() => (document.activeElement?.textContent ?? '').trim()))
    .toContain('筛选')
})

test('A7 Sheet 打开时遮罩滚轮不带动背景滚动', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  // 矮视口让看板列表可滚（旧脚本同口径：390×480）
  await page.setViewportSize({ width: 390, height: 480 })
  try {
    const stage = page.locator('.mx-stages__btn').filter({ hasText: '实现中' })
    await stage.click()
    await expect(stage).toHaveClass(/is-on/)

    // 背景滚到 100（先确认这个视口下确实可滚）
    const st0 = await page.evaluate(() => {
      const el = document.querySelector('.mx-scroll') as HTMLElement | null
      if (!el) return -1
      el.scrollTop = 100
      return el.scrollTop
    })
    expect(st0, '矮视口下 .mx-scroll 应可滚动（scrollTop 能推到 100）').toBeGreaterThan(0)

    await page.locator('.mx-boardbar__btn').filter({ hasText: '筛选' }).click()
    await expect(page.locator('dialog.sheet')).toBeVisible()

    // 遮罩上滚轮：滚轮是异步生效的，连续采样 20 帧读背景滚动位置，全程都不应动
    await page.mouse.move(10, 10)
    await page.mouse.wheel(0, 300)
    const samples = await page.evaluate(async () => {
      const out: number[] = []
      for (let i = 0; i < 20; i++) {
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
        const el = (document.querySelector('.mx-scroll') ?? document.querySelector('.mx-board')) as HTMLElement | null
        out.push(el ? el.scrollTop : -1)
      }
      return out
    })
    expect(samples, 'Sheet 打开时遮罩上的滚轮不应带动背景滚动').toEqual(samples.map(() => st0))

    await page.keyboard.press('Escape')
    await expect(page.locator('dialog.sheet')).toHaveCount(0)
  } finally {
    await page.setViewportSize({ width: 390, height: 844 })
  }
})

test('A8 移到回收站确认框为原生 dialog，Esc 只关确认框，取消后卡仍在', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  const sheet = page.locator('dialog.sheet')
  const dlg = page.locator('dialog.dlg')

  // 卡菜单（Sheet）→「移到回收站」→ 确认框叠在 Sheet 上面
  await page.locator('.mx-card__more').first().click()
  await expect(sheet).toBeVisible()

  await sheetButton(page, '移到回收站')
  await expect(dlg).toBeVisible()
  const dlgModal = await page.evaluate(() => {
    const d = document.querySelector('dialog.dlg') as HTMLDialogElement | null
    return !!d && d.matches(':modal')
  })
  expect(dlgModal, '确认框必须是原生 :modal dialog').toBe(true)
  await expect(sheet, '确认框打开时卡菜单 Sheet 仍在').toHaveCount(1)

  // Esc 只关最上面的确认框，Sheet 仍在
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)
  await expect(sheet, 'Esc 只关确认框，Sheet 仍在').toHaveCount(1)

  // 再开确认框 → 点「取消」：确认框关、Sheet 仍在、卡还在看板上
  await sheetButton(page, '移到回收站')
  await expect(dlg).toBeVisible()
  await dialogButton(page, '取消')
  await expect(dlg).toHaveCount(0)
  await expect(sheet).toHaveCount(1)
  expect(await page.locator('.mx-card').count(), '取消后看板上的卡不应减少').toBeGreaterThan(0)

  // 最后 Esc 关掉 Sheet
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
})

test('E3 抽屉只保留原版角色分组（无成员分组）；看板入口在底部、设置上面，点看板能进看板页', async ({ page }) => {
  await fresh(page)
  await openDrawer(page)
  await expect(page.locator('.drawer')).toBeVisible()

  const e3 = await page.evaluate(() => {
    const d = document.querySelector('.drawer')
    return {
      text: d?.innerText || '',
      secs: [...(d?.querySelectorAll('.sec') || [])].map((x) => (x as HTMLElement).innerText.trim()),
      navs: [...(d?.querySelectorAll('.nav') || [])].map((x) => (x as HTMLElement).innerText.replace(/\s+/g, ''))
    }
  })

  // 分组只剩「角色」一个（无成员分组），成员（后端 / 审查 / 验收）不是抽屉入口
  await expect(page.locator('.drawer .sec')).toHaveText(['角色'])
  expect(e3.secs).toEqual(['角色'])
  expect(e3.text, '抽屉里不应再出现「成员」').not.toContain('成员')
  for (const name of ['后端', '审查', '验收']) {
    expect(e3.navs.some((x) => x.includes(name)), `抽屉里不应出现成员入口「${name}」`).toBe(false)
  }

  // 入口齐备，且看板在底部、设置上面（倒数第二 / 倒数第一）
  expect(e3.navs).toContain('全部对话4')
  expect(e3.navs).toContain('看板')
  expect(e3.navs).toContain('设置')
  expect(e3.navs[e3.navs.length - 2], '看板入口应紧挨在「设置」上面').toBe('看板')
  expect(e3.navs[e3.navs.length - 1], '设置应是抽屉最后一个入口').toBe('设置')

  // 「全部对话」回到首页列表：4 条会话，含主对话
  await page.locator('.drawer .nav').filter({ hasText: '全部对话' }).click()
  await expect(page.locator('.drawer')).toHaveCount(0)
  await expect(page.locator('.page .row')).toHaveCount(4)
  await expect(page.locator('.page')).toContainText('主对话')

  // 再开抽屉点「看板」：进看板页，抽屉收起
  await openDrawer(page)
  await page.locator('.drawer .nav').filter({ hasText: '看板' }).click()
  await expect(page.locator('.mx-board')).toBeVisible()
  await expect(page.locator('.drawer')).toHaveCount(0)
})

test('E4 原版设置页分组结构（电脑 / 模型 / 提醒与显示 / 这台手机），点「模型」进入模型设置页且无「需在电脑端配置」空态', async ({ page }) => {
  await fresh(page)
  await openDrawer(page)
  await page.locator('.drawer .nav').filter({ hasText: '设置' }).click()

  const settingsPage = page.locator('.page:not(.mx)')
  await expect(settingsPage).toBeVisible()
  await expect(page.locator('.page:not(.mx) .set__cap').first()).toBeVisible()

  const e4a = await page.evaluate(() => {
    const pg = document.querySelector('.page:not(.mx)') || document.querySelector('.page')
    return {
      caps: [...(pg?.querySelectorAll('.set__cap') || [])].map((x) => (x as HTMLElement).innerText.trim()),
      cells: [...(pg?.querySelectorAll('.cell') || [])].map((x) => (x as HTMLElement).innerText.replace(/\s+/g, ' ')),
      text: (pg as HTMLElement | null)?.innerText || ''
    }
  })

  // 四个分组标题：电脑 / 模型 / 提醒与显示 / 这台手机
  expect(e4a.caps.some((c) => c.includes('电脑')), '应有「电脑」分组').toBe(true)
  expect(e4a.caps.some((c) => c.includes('模型')), '应有「模型」分组').toBe(true)
  expect(e4a.caps.some((c) => c.includes('提醒与显示')), '应有「提醒与显示」分组').toBe(true)
  expect(e4a.caps.some((c) => c.includes('这台手机')), '应有「这台手机」分组').toBe(true)
  expect(e4a.cells.some((c) => c.includes('模型')), '应有「模型」设置项').toBe(true)
  expect(e4a.text, '设置页不应出现「需在电脑端配置」空态').not.toContain('需在电脑端配置')

  // 点「模型」进模型设置页：有真实内容（.mx-models / .mx-pd），不是「需在电脑端配置」只读空态
  await page.locator('.page:not(.mx) .cell').filter({ hasText: '模型' }).first().click()
  const modelPage = page.locator('.mx-settings')
  await expect(modelPage).toBeVisible()
  await expect(page.locator('.mx-settings .mx-models, .mx-settings .mx-pd').first()).toBeVisible()
  await expect(modelPage).not.toContainText('需在电脑端配置')
})

test('G5 原版对话框回车提交后关闭且不重开；保存 / Esc / 遮罩 / 危险确认框路径正常', async ({ page }) => {
  const errs: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') errs.push(m.text().slice(0, 300))
  })
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + String(e.stack || e.message).slice(0, 500)))

  await page.goto('/dlg-harness.html')
  const dlg = page.locator('.dlg')
  const input = page.locator('.dlg input.dlg__in')
  const cell = (text: string): Locator => page.locator('.app .cell').filter({ hasText: text })
  const renamed = (): Promise<string | null> =>
    page.evaluate(() => (window as unknown as { __renamed?: string }).__renamed ?? null)

  // ① 回车提交：关闭、改名生效，且同一次 Enter 的后续事件不会把对话框重新打开
  await cell('显示为').click()
  await expect(dlg).toBeVisible()
  await expect(input).toBeFocused()
  await input.fill('新手机')
  await input.press('Enter')
  await expect(dlg).toHaveCount(0)
  await expect.poll(renamed).toBe('新手机')
  const seen = await dlgSeenAcrossFrames(page, 10)
  expect(seen, '回车提交后对话框不应被同一次按键重新打开').toEqual(seen.map(() => false))

  // ② 点「保存」提交
  await cell('显示为').click()
  await expect(dlg).toBeVisible()
  await expect(input).toBeFocused()
  await input.fill('保存名')
  await page.locator('.dlg button').filter({ hasText: '保存' }).click()
  await expect(dlg).toHaveCount(0)
  await expect.poll(renamed).toBe('保存名')

  // ③ Esc（输入框聚焦时按 Esc）关闭
  await cell('显示为').click()
  await expect(dlg).toBeVisible()
  await expect(input).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)

  // ④ 点遮罩（对话框外左上角）关闭
  await cell('显示为').click()
  await expect(dlg).toBeVisible()
  await page.mouse.click(4, 4)
  await expect(dlg).toHaveCount(0)

  // ⑤ 危险确认框：有 danger 按钮，点「取消」关闭
  await cell('断开').click()
  await expect(dlg).toBeVisible()
  await expect(page.locator('.dlg .is-danger')).toBeVisible()
  await page.locator('.dlg button').filter({ hasText: '取消' }).click()
  await expect(dlg).toHaveCount(0)

  expect(errs, '整段走查不应有 console error / pageerror').toEqual([])
})
