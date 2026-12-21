import { expect, type Page } from '@playwright/test'

export const MOCK_URL = '/?mock=1'

/** 重新进入 mock 首页，等首屏渲染完成（替代旧脚本的 goto + 900ms 固定等待）。 */
export async function fresh(page: Page): Promise<void> {
  await page.goto(MOCK_URL)
  await expect(page.locator('.mx, .page').first()).toBeVisible()
}

export async function openDrawer(page: Page): Promise<void> {
  if ((await page.locator('.drawer').count()) === 0) {
    await page.locator('.ib[aria-label="全部对话"]').click()
  }
  await expect(page.locator('.drawer')).toBeVisible()
}

export async function openBoard(page: Page): Promise<void> {
  if ((await page.locator('.mx-board').count()) > 0) return
  await openDrawer(page)
  await page.locator('.drawer .nav').filter({ hasText: '看板' }).click()
  await expect(page.locator('.mx-board')).toBeVisible()
}

export async function openChat(page: Page): Promise<void> {
  await fresh(page)
  await page.locator('.row').filter({ hasText: '主对话' }).click()
  await expect(page.locator('.page--chat.mx')).toBeVisible()
}

export async function switchProject(page: Page, name: string): Promise<void> {
  await page.locator('.mx-boardbar__btn').first().click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await sheet.locator('button').filter({ hasText: name }).first().click()
  await expect(sheet).toHaveCount(0)
}

export async function openCard(page: Page, seq: number): Promise<void> {
  await page.locator('.mx-card__main').filter({ hasText: `#${seq}` }).first().click()
  await expect(page.locator('.mx-cardpage')).toBeVisible()
}

export async function clickText(page: Page, selector: string, text: string): Promise<void> {
  await page.locator(selector).filter({ hasText: text }).first().click()
}

export async function sheetButton(page: Page, text: string): Promise<void> {
  await page.locator('dialog.sheet button').filter({ hasText: text }).first().click()
}

export async function dialogButton(page: Page, text: string): Promise<void> {
  await page.locator('dialog.dlg button').filter({ hasText: text }).first().click()
}
