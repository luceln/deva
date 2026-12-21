import { expect, test, type Page } from '@playwright/test'
import { fresh, openBoard, openCard, openChat, sheetButton, switchProject } from './helpers'

/**
 * 看板（mobile-plus）—— 从旧走查脚本 `.loop/verify-mobile.cjs` 迁来的断言：
 * B1–B10（207–480 行）、H1–H5（536–774 行）、E1–E2（1320–1384 行）、F5–F6（1758–1835 行）、
 * G4（2265–2304 行）、G6–G8（2387–2496 行）、I6（2640–2704 行），外加一条 TOOLBAR（工具条改版）。
 *
 * 只读的页面状态（几何 / 焦点 / 计数快照）用 `page.evaluate` 读，断言仍走 `expect`；
 * 交互一律走 locator / 真实鼠标键盘，不用 evaluate 代替点击；没有固定 sleep。
 *
 * 与旧脚本的口径差异（均为产品现状变化，逐条见各测试注释）：
 *  - 工具条分段从「需求 / 归类」两项变成「全部 / 需求 / Bug / 归类」四项，默认选中「全部」（G7 / I6）；
 *  - 筛选无结果的空态文案从「没有符合条件…」改成「没有匹配的卡」+「清空搜索」（B10）；
 *  - 归档 / 回收站的 toast 文案为「已重新打开，回到实现中」「已恢复到原来的列」（E1 / E2）。
 */

/* ─────────────── 局部 helper（只在本 spec 内用，不动 helpers.ts） ─────────────── */

/** 阶段条：按列名取计数（`.mx-stages__n`）。 */
async function stageNums(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const out: Record<string, number> = {}
    for (const b of document.querySelectorAll('.mx-stages__btn')) {
      const label = (b.querySelector('span')?.textContent ?? '').trim()
      out[label] = Number(b.querySelector('.mx-stages__n')?.textContent ?? 0)
    }
    return out
  })
}

const stageBtn = (page: Page, label: string): ReturnType<Page['locator']> =>
  page.locator('.mx-stages__btn').filter({ hasText: label })

/** 点阶段条上的某一列，并等它成为选中态。 */
async function pickStage(page: Page, label: string): Promise<void> {
  const b = stageBtn(page, label)
  await b.click()
  await expect(b).toHaveAttribute('aria-pressed', 'true')
}

/** 当前列里的某张卡（按 `#seq` 认）。 */
const cardOf = (page: Page, seq: number): ReturnType<Page['locator']> =>
  page.locator('.mx-card').filter({ hasText: `#${seq}` })

/** 工具条最右的「筛选」按钮（激活后带计数徽标，文案仍含「筛选」）。 */
const filterBtn = (page: Page): ReturnType<Page['locator']> =>
  page.locator('.mx-boardbar__btn').filter({ hasText: '筛选' })

/** 工具条分段（全部 / 需求 / Bug / 归类）——限定在 `.mx-boardbar` 内，避开筛选 Sheet 里的同名 `.seg`。 */
const scopeBtn = (page: Page, label: string): ReturnType<Page['locator']> =>
  page.locator('.mx-boardbar .seg button').filter({ hasText: label })

/** 打开某张卡的 `⋯` 菜单 Sheet。 */
async function openCardMenu(page: Page, seq: number): Promise<void> {
  await cardOf(page, seq).locator('.mx-card__more').click()
  await expect(page.locator('dialog.sheet')).toBeVisible()
}

/**
 * 点卡底「推进到…」并等这张卡离开当前列。
 *
 * 同一张卡 500ms 内的第二次推进会**被静默忽略**（B10 的去重口径，见 `BoardPage` 的 `lastAdvance`），
 * 所以「点了没动」时要再点一次 —— 用 `toPass` 重试动作本身，不写死等待时间。
 */
async function advanceUntilLeaves(page: Page, seq: number): Promise<void> {
  const c = cardOf(page, seq)
  await expect(async () => {
    if ((await c.count()) > 0) await c.locator('.mx-card__act').click({ timeout: 2_000 })
    await expect(c).toHaveCount(0, { timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
}

/** 从卡菜单 Sheet 点「移到其他列」，等换到列选择 Sheet。 */
async function openMoveSheet(page: Page): Promise<void> {
  await page.locator('dialog.sheet button').filter({ hasText: '移到其他列' }).click()
  await expect(page.locator('dialog.sheet .sheet__t')).toContainText('移到其他列')
}

/** 看板工具条 / 阶段 / 视图的当前快照（旧脚本的 g7a 同口径）。 */
async function boardSnapshot(page: Page): Promise<{ pid: string; cond: string; stageOn: string; viewOn: string }> {
  return page.evaluate(() => ({
    pid: (document.querySelector('.mx-boardbar__btn')?.textContent ?? '').trim(),
    cond: document.querySelector('.mx-conds')?.textContent ?? '',
    stageOn: (document.querySelector('.mx-stages__btn.is-on')?.textContent ?? '').replace(/\s+/g, ''),
    viewOn: (document.querySelector('.mx-board .seg button.is-on')?.textContent ?? '').trim()
  }))
}

/* ─────────────── B. 看板首页 ─────────────── */

test('B1 阶段条四项（待澄清/澄清确认/方案确认/实现中 + 已取消），切到实现中只显示该列卡', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  const btns = page.locator('.mx-stages__btn')
  await expect(btns).toHaveCount(5)
  const labels = await btns.evaluateAll((els) => els.map((b) => (b.textContent ?? '').replace(/\s+/g, '')))
  for (const name of ['待澄清', '澄清确认', '方案确认', '实现中', '已取消']) {
    expect(
      labels.some((x) => x.startsWith(name)),
      `阶段条应有「${name}」`
    ).toBe(true)
  }

  await pickStage(page, '实现中')
  // 只显示「实现中」这一列：待澄清的 #102 不在视野里，列里确实有卡
  await expect(page.locator('.mx-board')).not.toContainText('#102')
  await expect(page.locator('.mx-card').first()).toBeVisible()
  const ids = await page.locator('.mx-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-board-card')))
  expect(ids.length, '实现中列应有卡').toBeGreaterThan(0)
  expect(ids.sort()).toEqual(['card_104', 'card_98', 'card_99'])
})

test('B2 超 7 天筛选出条件条，清掉筛选恢复全部且保留搜索词', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  // 展开搜索并输入「端」
  await page.locator('.mx-top .ib[aria-label="搜索"]').click()
  const input = page.locator('.mx-board input')
  await expect(input).toBeVisible()
  await input.fill('端')
  await expect(input).toHaveValue('端')
  const q0 = await input.inputValue()

  // 筛选 Sheet →「超 7 天」→ Esc 关闭
  await filterBtn(page).click()
  await expect(page.locator('dialog.sheet')).toBeVisible()
  await page.locator('dialog.sheet button').filter({ hasText: '超 7 天' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)

  // 生效条件条：列出「超 7 天」+「清掉筛选」，卡片被筛掉一部分
  const conds = page.locator('.mx-conds')
  await expect(conds).toBeVisible()
  await expect(conds).toContainText('超 7 天')
  await expect(conds).toContainText('清掉筛选')
  const filtered = await page.locator('.mx-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-board-card')))
  expect(filtered.length, '「超 7 天」+ 搜索「端」应至少留下一张卡').toBeGreaterThan(0)

  // 清掉筛选：条件条消失、恢复全部（同搜索词下卡变多）、搜索词保留
  await page.locator('.mx-conds button').filter({ hasText: '清掉筛选' }).click()
  await expect(page.locator('.mx-conds')).toHaveCount(0)
  await expect(page.locator('.mx-board input')).toHaveValue(q0)
  const after = await page.locator('.mx-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-board-card')))
  expect(filtered.length, '清掉筛选后应比筛选时多').toBeLessThan(after.length)
})

test('B3 已取消列表有重新打开 / 移到回收站，重新打开后回待澄清列', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '已取消')

  const list = page.locator('.mx-cancel')
  await expect(list).toBeVisible()
  const row = list.locator('.mx-row').filter({ hasText: '#72' })
  await expect(row).toBeVisible()
  await expect(row.locator('.mx-card__main')).toContainText('#72')
  await expect(row.locator('button').filter({ hasText: '重新打开' })).toBeVisible()
  await expect(row.locator('button').filter({ hasText: '移到回收站' })).toBeVisible()

  await row.locator('button').filter({ hasText: '重新打开' }).click()
  await expect(page.locator('.toast').filter({ hasText: '已重新打开' })).toBeVisible()
  // 已取消清空后，阶段条只剩四列
  await expect(page.locator('.mx-stages__btn')).toHaveCount(4)

  await pickStage(page, '待澄清')
  await expect(cardOf(page, 72)).toBeVisible()
  await expect(page.locator('.mx-board')).toContainText('#72')
})

test('B4 归类下工作项卡面有 ↳#60、标签、dragged 徽标、停滞与最近活动互斥', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await scopeBtn(page, '归类').click()
  await expect(page.locator('.mx-catstats')).toBeVisible()

  // 进 #60 归类详情的「看板视图」看工作项卡面
  await page.locator('.mx-card__main').filter({ hasText: '#60' }).click()
  await expect(page.locator('.mx-cardpage')).toBeVisible()
  await page.locator('.mx-cardpage button').filter({ hasText: '看板视图' }).click()
  await expect(page.locator('.mx-catboard')).toBeVisible()

  const kid = page.locator('.mx-catboard .mx-card').filter({ hasText: '#61' })
  await expect(kid).toBeVisible()
  await expect(kid.locator('.mx-card__hier')).toBeVisible()
  await expect(kid.locator('.mx-card__hier')).toHaveAttribute('aria-label', /属于 #60 手机端/)

  const text = await kid.innerText()
  expect(text, '卡面应有标题「停靠区」').toContain('停靠区')
  expect(text, 'dragged 卡应有「手工改列」徽标').toContain('手工改列')
  expect(text.includes('没动') && /天前|小时前|分钟前/.test(text), '停滞与最近活动只应出现一个').toBe(false)
})

test('B5 草稿卡有确认成立，点后草稿徽标消失并出成功 toast', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '澄清确认')

  const c = cardOf(page, 101)
  await expect(c).toBeVisible()
  await expect(c).toContainText('草稿')
  await expect(c.locator('.mx-card__act')).toHaveText('确认成立')

  await c.locator('.mx-card__act').click()
  await expect(page.locator('.toast').filter({ hasText: '已确认，卡片已转为正式卡' })).toBeVisible()
  await expect(cardOf(page, 101)).not.toContainText('草稿')
})

test('B6 dragged 卡有确认留在此列，点后徽标消失', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await pickStage(page, '实现中')

  const c = cardOf(page, 61)
  await expect(c).toBeVisible()
  await expect(c).toContainText('手工改列')
  await expect(c.locator('.mx-card__act')).toHaveText('确认留在此列')

  await c.locator('.mx-card__act').click()
  await expect(page.locator('.toast').filter({ hasText: '已确认留在本列' })).toBeVisible()
  await expect(cardOf(page, 61)).not.toContainText('手工改列')
})

test('B7 缺证据时推进被拦并给缺口说明；补足确认决策后再点换列成功（澄清确认→方案确认→实现中）', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '澄清确认')

  // 点「推进到方案确认」：只有 proposed 决策 → 门拦下
  await cardOf(page, 100).locator('.mx-card__act').click()
  const dlg = page.locator('dialog.dlg')
  await expect(dlg).toBeVisible()
  const modal = await page.evaluate(() => {
    const d = document.querySelector('dialog.dlg') as HTMLDialogElement | null
    return !!d && d.matches(':modal')
  })
  expect(modal, '推进门确认框应为原生 :modal dialog').toBe(true)
  await expect(dlg).toContainText('推进门未通过')
  await expect(dlg).toContainText('还没有 confirmed 决策')

  // 取消：板上零变化，卡仍在「澄清确认」组里
  await dlg.locator('button').filter({ hasText: '取消' }).click()
  await expect(dlg).toHaveCount(0)
  await expect(page.locator('.mx-group__head')).toContainText('澄清确认')
  await expect(cardOf(page, 100)).toBeVisible()

  // 补足：进卡详情 → 决策页签 → 确认 d7
  await openCard(page, 100)
  await page.locator('.mx-tab').filter({ hasText: '决策' }).click()
  await page.locator('.mx-panel button').filter({ hasText: '确认' }).click()
  await expect(page.locator('.mx-panel .mx-dec[data-decision="d7"]')).toHaveClass(/mx-dec--confirmed/)

  // 返回看板（卡详情左上角返回）
  await page.locator('.mx-cardpage .mx-iconbtn').first().click()
  await expect(page.locator('.mx-board')).toBeVisible()

  // 再点推进：这次过门，卡离开「澄清确认」进「方案确认」
  await pickStage(page, '澄清确认')
  await advanceUntilLeaves(page, 100)
  await pickStage(page, '方案确认')
  await expect(cardOf(page, 100)).toBeVisible()

  // 再从方案确认推进到「实现中」（building 门：已有 confirmed 决策 + 验收标准非空 → 放行）
  await advanceUntilLeaves(page, 100)
  await pickStage(page, '实现中')
  await expect(cardOf(page, 100)).toBeVisible()
})

test('B8 归类卡显示描述摘要、标签（≤3 +N）、进度、最近活动、统计含 dropped', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await scopeBtn(page, '归类').click()

  const cat = page.locator('.mx-card').filter({ hasText: '#60' })
  await expect(cat).toContainText('手机网页端的功能归类')
  // 4 枚标签只显示 3 枚 + 「+1」
  await expect(cat.locator('.mx-card__tags .mx-tag')).toHaveText(['手机端', '界面', '停靠区', '+1'])
  await expect(cat).toContainText('已交付')
  await expect(cat).toContainText('最近活动')
  // 统计条：含 dropped（工作项已取消）
  await expect(page.locator('.mx-catstats')).toContainText('工作项已取消')
})

test('B9 归类视图搜索无匹配与空项目分别显示对应空态与清空按钮', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await scopeBtn(page, '归类').click()
  await expect(page.locator('.mx-catstats')).toBeVisible()

  await page.locator('.mx-top .ib[aria-label="搜索"]').click()
  const input = page.locator('.mx-board input')
  await input.fill('zzz不存在zzz')
  await expect(input).toHaveValue('zzz不存在zzz')

  const empty = page.locator('.mx-board .mx-empty')
  await expect(empty).toContainText('没有匹配的归类')
  await expect(empty.locator('button').filter({ hasText: '清空搜索' })).toBeVisible()

  // 收起搜索框（同时清掉搜索词）：归类列表恢复
  // 注：旧脚本此处再点一次「清空搜索」，但收起搜索已把 query 清空、按钮已不在，那一步本就是空操作，
  // 这里换成直接验证「收起搜索 → 列表回来」这条等效事实。
  await page.locator('.mx-top .ib[aria-label="搜索"]').click()
  await expect(page.locator('.mx-board input')).toHaveCount(0)
  await expect(page.locator('.mx-card').filter({ hasText: '#60' })).toBeVisible()

  // 切到空项目：归类视图没有归类 → 对应空态
  await switchProject(page, '空项目')
  await expect(page.locator('.mx-board .mx-empty')).toContainText('还没有归类')
})

test('B10 连点两次推进只推一列只出一个 toast；筛选无结果有空态', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '待澄清')

  // 同一坐标连点两次「推进」：第二下落在 400ms 指针锁里（同卡 500ms 去重也在），只推一列
  const act = page.locator('.mx-card[data-board-card="card_102"] .mx-card__act')
  await expect(act).toBeVisible()
  const box = await act.boundingBox()
  expect(box, '#102 的推进按钮应有几何').not.toBeNull()
  const x = Math.round(box!.x + box!.width / 2)
  const y = Math.round(box!.y + box!.height / 2)
  await page.mouse.click(x, y)
  await page.mouse.click(x, y)

  await expect(page.locator('.toast')).toHaveCount(1)
  await expect(page.locator('.toast')).toContainText('推进到澄清确认')

  await pickStage(page, '澄清确认')
  await expect(cardOf(page, 102)).toBeVisible()
  await pickStage(page, '实现中')
  await expect(cardOf(page, 102)).toHaveCount(0)

  // 筛选无结果：空态 + 清空搜索（文案按现状：旧脚本的「没有符合条件…」已改为「没有匹配的卡」）
  await page.locator('.mx-top .ib[aria-label="搜索"]').click()
  await page.locator('.mx-board input').fill('zzz不存在zzz')
  const empty = page.locator('.mx-board .mx-empty')
  await expect(empty).toContainText('没有匹配的卡')
  await expect(empty.locator('button').filter({ hasText: '清空搜索' })).toBeVisible()
})

/* ─────────────── H. 卡菜单「移到其他列」 ─────────────── */

test('H1 卡菜单「移到其他列」退回：澄清确认→待澄清，计数跟着变，落「手工改列」且可「确认留在此列」消掉；按钮 aria-label 与热区 ≥44、键盘 Enter 可触发', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '澄清确认')
  const before = await stageNums(page)

  await openCardMenu(page, 100)
  const items = await page
    .locator('dialog.sheet [role="menuitem"]')
    .evaluateAll((els) => els.map((b) => (b.textContent ?? '').trim()))
  expect(items, '卡菜单应提供「移到其他列」').toContain('移到其他列')

  await openMoveSheet(page)

  // 目标列按钮：三个（待澄清 / 方案确认 / 实现中），不含当前列「澄清确认」；aria-label 完整、热区 ≥44
  const targets = await page.locator('dialog.sheet [role="menuitem"]').evaluateAll((els) =>
    els.map((b) => {
      const r = b.getBoundingClientRect()
      return {
        label: b.getAttribute('aria-label') ?? '',
        text: (b.textContent ?? '').trim(),
        w: Math.round(r.width),
        h: Math.round(r.height)
      }
    })
  )
  expect(targets, '「移到其他列」应列出其余三列').toHaveLength(3)
  for (const t of targets) {
    expect(t.label.startsWith('移到'), `按钮「${t.text}」应有「移到…」aria-label`).toBe(true)
    expect(t.h, `按钮「${t.text}」热区高度应 ≥44`).toBeGreaterThanOrEqual(44)
    expect(t.w, `按钮「${t.text}」热区宽度应 ≥44`).toBeGreaterThanOrEqual(44)
  }
  expect(targets.some((t) => t.text === '移到待澄清'), '应有「移到待澄清」').toBe(true)
  expect(
    targets.some((t) => t.text === '移到澄清确认'),
    '当前列「澄清确认」不应出现在目标列表里'
  ).toBe(false)

  // 键盘 Enter 触发（不是只有点按能用）
  await page.locator('dialog.sheet button').filter({ hasText: '移到待澄清' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
  await expect(page.locator('.toast').filter({ hasText: '已移到「待澄清」' })).toBeVisible()

  // 计数跟着变：澄清确认 -1、待澄清 +1
  const after = await stageNums(page)
  expect(after['澄清确认'], '澄清确认应少一张').toBe(before['澄清确认'] - 1)
  expect(after['待澄清'], '待澄清应多一张').toBe(before['待澄清'] + 1)

  await pickStage(page, '待澄清')
  const c = cardOf(page, 100)
  await expect(c).toContainText('#100')
  await expect(c).toContainText('手工改列')
  await expect(c.locator('.mx-card__act')).toHaveText('确认留在此列')

  await c.locator('.mx-card__act').click()
  await expect(cardOf(page, 100)).not.toContainText('手工改列')
})

test('H2 跨列退回：实现中→待澄清直接移动（不过门），分组计数跟着变，落「手工改列」', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '实现中')
  const before = await stageNums(page)

  await openCardMenu(page, 104)
  await openMoveSheet(page)
  await page.locator('dialog.sheet button').filter({ hasText: '移到待澄清' }).click()
  await expect(page.locator('dialog.sheet')).toHaveCount(0)

  await expect(page.locator('.toast').filter({ hasText: '已移到「待澄清」' })).toBeVisible()
  const after = await stageNums(page)
  expect(after['实现中'], '实现中应少一张').toBe(before['实现中'] - 1)
  expect(after['待澄清'], '待澄清应多一张').toBe(before['待澄清'] + 1)

  await pickStage(page, '待澄清')
  const c = cardOf(page, 104)
  await expect(c).toContainText('#104')
  await expect(c).toContainText('手工改列')
  await expect(c.locator('.mx-card__act')).toHaveText('确认留在此列')
})

test('H3 往前移动过证据门：跨列门缺列全部门并拦下，取消零变化；带缺口强推后落列 + dragged；门齐直接换列不弹门', async ({ page }) => {
  const dlg = page.locator('dialog.dlg')

  // ① 待澄清 #103 → 实现中：跨三道门，逐门列出并拦下
  await fresh(page)
  await openBoard(page)
  const before = await stageNums(page)
  await openCardMenu(page, 103)
  await openMoveSheet(page)
  await page.locator('dialog.sheet button').filter({ hasText: '移到实现中' }).click()

  await expect(dlg).toBeVisible()
  const gateModal = await page.evaluate(() => {
    const d = document.querySelector('dialog.dlg') as HTMLDialogElement | null
    return !!d && d.matches(':modal')
  })
  expect(gateModal, '证据门确认框应为原生 :modal dialog').toBe(true)
  for (const t of [
    '推进门未通过',
    '澄清确认：已满足',
    '方案确认：未满足',
    '实现中：未满足',
    '还没有方案决策',
    '最远可达：澄清确认'
  ]) {
    await expect(dlg, `门禁文案应包含「${t}」`).toContainText(t)
  }

  await dlg.locator('button').filter({ hasText: '取消' }).click()
  await expect(dlg).toHaveCount(0)
  const afterCancel = await stageNums(page)
  expect(afterCancel['澄清确认'], '取消后计数应零变化').toBe(before['澄清确认'])

  // ② 往前门缺：澄清确认的 #100 移到方案确认被拦（只有 proposed 决策），取消不动；带缺口强推后落列 + dragged
  await pickStage(page, '澄清确认')
  const forceBefore = await stageNums(page)
  await openCardMenu(page, 100)
  await openMoveSheet(page)
  await page.locator('dialog.sheet button').filter({ hasText: '移到方案确认' }).click()
  await expect(dlg).toBeVisible()
  await expect(dlg).toContainText('推进门未通过')
  await expect(dlg).toContainText('还没有 confirmed 决策')

  await dlg.locator('button').filter({ hasText: '带缺口强推' }).click()
  await expect(dlg).toHaveCount(0)
  await expect(page.locator('.toast').filter({ hasText: '已强推到「方案确认」' })).toBeVisible()
  const afterForce = await stageNums(page)
  expect(afterForce['澄清确认'], '强推后澄清确认应少一张').toBe(forceBefore['澄清确认'] - 1)
  expect(afterForce['方案确认'], '强推后方案确认应多一张').toBe(forceBefore['方案确认'] + 1)

  await pickStage(page, '方案确认')
  const c100 = cardOf(page, 100)
  await expect(c100).toContainText('#100')
  await expect(c100).toContainText('手工改列')
  await expect(c100.locator('.mx-card__act')).toHaveText('确认留在此列')

  // ③ 门齐的往前移动：待澄清 #102 → 澄清确认 直接换列（不弹门）
  await fresh(page)
  await openBoard(page)
  await openCardMenu(page, 102)
  await openMoveSheet(page)
  await page.locator('dialog.sheet button').filter({ hasText: '移到澄清确认' }).click()
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
  await expect(dlg, '门齐时不应弹证据门确认框').toHaveCount(0)
  await expect(page.locator('.toast').filter({ hasText: '已移到「澄清确认」' })).toBeVisible()

  await pickStage(page, '澄清确认')
  const c102 = cardOf(page, 102)
  await expect(c102).toContainText('#102')
  await expect(c102).toContainText('手工改列')
  await expect(c102.locator('.mx-card__act')).toHaveText('确认留在此列')
})

test('H4 已取消与四列来回：卡菜单「移到已取消」离开四列；已取消列表「重新打开」回待澄清且不带 dragged', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await openCardMenu(page, 102)
  await page.locator('dialog.sheet button').filter({ hasText: '移到已取消' }).click()
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
  await expect(page.locator('.toast').filter({ hasText: '已移到已取消' })).toBeVisible()
  await expect(cardOf(page, 102), '#102 应离开待澄清列').toHaveCount(0)

  await pickStage(page, '已取消')
  const row = page.locator('.mx-cancel .mx-row').filter({ hasText: '#102' })
  await expect(row).toBeVisible()
  const reopen = row.locator('button').filter({ hasText: '重新打开' })
  await expect(reopen).toBeVisible()
  await reopen.click()
  await expect(page.locator('.toast').filter({ hasText: '已重新打开' })).toBeVisible()

  await pickStage(page, '待澄清')
  const c = cardOf(page, 102)
  await expect(c).toContainText('#102')
  await expect(c, '重新打开回待澄清不带「手工改列」').not.toContainText('手工改列')
  await expect(c.locator('.mx-card__act')).toHaveText(/^推进到/)
})

test('H5 草稿卡菜单不提供「移到其他列」（对齐电脑端草稿不可拖）', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '澄清确认')

  await openCardMenu(page, 101)
  const items = await page
    .locator('dialog.sheet [role="menuitem"]')
    .evaluateAll((els) => els.map((b) => (b.textContent ?? '').trim()))
  expect(items.length, '草稿卡菜单应至少有一项').toBeGreaterThan(0)
  expect(items, '草稿卡不提供「移到其他列」').not.toContain('移到其他列')
})

/* ─────────────── E. 归档 / 回收站 ─────────────── */

test('E1 归档页已结项行有结项于/原列/重新打开，点后出 toast 并回到原列', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await page.locator('.mx-top .ib[aria-label="归档"]').click()
  const pg = page.locator('.mx-archive')
  await expect(pg).toBeVisible()

  const row = pg.locator('.mx-card').filter({ hasText: '#70' })
  await expect(row).toBeVisible()
  await expect(row).toContainText('结项于')
  await expect(row).toContainText('原列：实现中')
  await expect(row.locator('.mx-btn')).toHaveText('重新打开')

  await row.locator('.mx-btn').click()
  await expect(page.locator('.toast').filter({ hasText: '已重新打开，回到实现中' })).toBeVisible()
  await expect(pg.locator('.mx-card').filter({ hasText: '#70' }), '重新打开后应移出已结项列表').toHaveCount(0)

  // 返回看板 → #70 回到「实现中」列
  await pg.locator('.mx-iconbtn').first().click()
  await expect(page.locator('.mx-board')).toBeVisible()
  await pickStage(page, '实现中')
  await expect(cardOf(page, 70)).toBeVisible()
})

test('E2 回收站行有剩余天数，剩 ≤3 天带警告样式；恢复后出 toast 并移出列表', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await page.locator('.mx-top .ib[aria-label="归档"]').click()
  const pg = page.locator('.mx-archive')
  await expect(pg).toBeVisible()

  await pg.locator('.seg button').filter({ hasText: '回收站' }).click()

  const r71 = pg.locator('.mx-card').filter({ hasText: '#71' })
  const r73 = pg.locator('.mx-card').filter({ hasText: '#73' })
  await expect(r71).toBeVisible()
  await expect(r73).toBeVisible()

  // #71：剩 27 天，不标警告；#73：剩 2 天（≤3），带 mx-warn
  await expect(r71.locator('.mx-chip')).toHaveText(/剩余 \d+ 天/)
  await expect(r71.locator('.mx-chip.mx-warn')).toHaveCount(0)
  await expect(r73.locator('.mx-chip')).toHaveText(/剩余 [0-3] 天/)
  await expect(r73.locator('.mx-chip.mx-warn')).toHaveCount(1)

  await r71.locator('.mx-btn').click()
  await expect(page.locator('.toast').filter({ hasText: '已恢复到原来的列' })).toBeVisible()
  await expect(pg.locator('.mx-card').filter({ hasText: '#71' }), '恢复后应移出回收站列表').toHaveCount(0)
})

/* ─────────────── F. Sheet 焦点回退与连点指针锁 ─────────────── */

test('F5 Sheet 关闭焦点回触发按钮：筛选 Esc 回「筛选」；卡菜单两次 Esc 依次回 Sheet 内、再回 .mx-card__more', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  const sheet = page.locator('dialog.sheet')
  const dlg = page.locator('dialog.dlg')

  // ① 筛选 Sheet：Esc 关闭后焦点回「筛选」触发按钮
  await filterBtn(page).focus()
  await filterBtn(page).click()
  await expect(sheet).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect
    .poll(() => page.evaluate(() => (document.activeElement?.textContent ?? '').trim()), { message: 'Esc 后焦点应回到「筛选」按钮' })
    .toContain('筛选')

  // ② 卡菜单 Sheet → 「移到回收站」确认框：两次 Esc 依次关确认框、关 Sheet，焦点最后回到 ⋯ 按钮
  const more = page.locator('.mx-card__more').first()
  await more.focus()
  await more.click()
  await expect(sheet).toBeVisible()
  await sheetButton(page, '移到回收站')
  await expect(dlg).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(dlg).toHaveCount(0)
  await expect(sheet, '第一次 Esc 只关确认框，Sheet 仍在').toHaveCount(1)
  await expect
    .poll(() => page.evaluate(() => !!document.querySelector('dialog.sheet')?.contains(document.activeElement)), {
      message: '确认框关闭后焦点应回到 Sheet 内'
    })
    .toBe(true)

  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect
    .poll(() => page.evaluate(() => !!document.activeElement?.classList.contains('mx-card__more')), {
      message: 'Sheet 关闭后焦点应回到 .mx-card__more'
    })
    .toBe(true)
})

test('F6 推进后 400ms 指针锁：连点同一点不误触相邻卡（#103 留在原列，只一次 toast，无弹框）', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await pickStage(page, '待澄清')

  const act = page.locator('.mx-card[data-board-card="card_102"] .mx-card__act')
  await expect(act).toBeVisible()
  const box = await act.boundingBox()
  expect(box, '#102 的推进按钮应有几何').not.toBeNull()
  const x = Math.round(box!.x + box!.width / 2)
  const y = Math.round(box!.y + box!.height / 2)

  // 同一坐标连点两下：第二下不得落到位移上来的 #103 上
  await page.mouse.click(x, y)
  await page.mouse.click(x, y)

  await expect(page.locator('dialog.dlg'), '不应弹出证据门确认框').toHaveCount(0)
  await expect(page.locator('.toast'), '只应出一次 toast').toHaveCount(1)
  await expect(page.locator('.mx-card[data-board-card="card_103"]'), '#103 应留在原列').toHaveCount(1)
  await expect(page.locator('.mx-card[data-board-card="card_102"]'), '#102 应已离开待澄清').toHaveCount(0)
})

/* ─────────────── G4. Sheet 内按钮关闭后焦点回触发按钮 ─────────────── */

test('G4 Sheet 内「关闭」「清掉筛选」按钮关闭弹层后焦点回「筛选」触发按钮，不落 BODY', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  const sheet = page.locator('dialog.sheet')

  // ① 「关闭」
  await filterBtn(page).focus()
  await filterBtn(page).click()
  await expect(sheet).toBeVisible()
  await page.locator('dialog.sheet button').filter({ hasText: '关闭' }).click()
  await expect(sheet).toHaveCount(0)
  const g4a = await page.evaluate(() => ({
    focus: (document.activeElement?.textContent ?? '').trim(),
    isBody: document.activeElement === document.body
  }))
  expect(g4a.isBody, '「关闭」后焦点不应落回 BODY').toBe(false)
  expect(g4a.focus, '「关闭」后焦点应回「筛选」按钮').toContain('筛选')

  // ② 选中「超 7 天」后点「清掉筛选」
  await filterBtn(page).focus()
  await filterBtn(page).click()
  await expect(sheet).toBeVisible()
  await page.locator('dialog.sheet .seg button').filter({ hasText: '超 7 天' }).click()
  await page.locator('dialog.sheet button').filter({ hasText: '清掉筛选' }).click()
  await expect(sheet).toHaveCount(0)
  await expect(page.locator('.mx-conds'), '清掉筛选后条件条应消失').toHaveCount(0)
  const g4b = await page.evaluate(() => ({
    focus: (document.activeElement?.textContent ?? '').trim(),
    isBody: document.activeElement === document.body
  }))
  expect(g4b.isBody, '「清掉筛选」后焦点不应落回 BODY').toBe(false)
  expect(g4b.focus, '「清掉筛选」后焦点应回「筛选」按钮').toContain('筛选')
})

/* ─────────────── G6. mock 种子 F 卡是合法相邻列推进 ─────────────── */

test('G6 mock 种子两张 F 卡为合法相邻列：方案确认 → 实现中、澄清确认 → 方案确认', async ({ page }) => {
  await openChat(page)

  const a = page.locator('.mx-req').filter({ hasText: '#99' }).first()
  const b = page.locator('.mx-req').filter({ hasText: '#100' }).first()
  await expect(a).toContainText('推进 · 方案确认 → 实现中')
  await expect(b).toContainText('推进 · 澄清确认 → 方案确认')
  await expect(b, '#100 不该出现跨列推进').not.toContainText('澄清确认 → 实现中')
})

/* ─────────────── G7. 切项目不串筛选与阶段 ─────────────── */

test('G7 切项目不串筛选与阶段：Deva 的「超 7 天」/方案确认不带去 Deva Plus，切回 Deva 恢复；视图选择跨项目保留', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  // Deva：加「超 7 天」并切到「方案确认」列
  await filterBtn(page).click()
  await expect(page.locator('dialog.sheet')).toBeVisible()
  await page.locator('dialog.sheet .seg button').filter({ hasText: '超 7 天' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
  await pickStage(page, '方案确认')

  const g7a = await boardSnapshot(page)
  expect(g7a.pid).toContain('Deva')
  expect(g7a.cond).toContain('超 7 天')
  expect(g7a.stageOn.startsWith('方案确认'), 'Deva 应停在「方案确认」').toBe(true)
  // 工具条分段改成四项后默认选中「全部」（旧脚本这里是「需求」）
  expect(g7a.viewOn, '分段默认选中「全部」').toBe('全部')

  // 切去 Deva Plus：筛选 / 阶段不跟过去，卡片照常显示
  await switchProject(page, 'Deva Plus')
  const g7b = await boardSnapshot(page)
  expect(g7b.cond, 'Deva 的「超 7 天」不应带到 Deva Plus').toBe('')
  expect(await page.locator('.mx-card').count(), 'Deva Plus 应有卡').toBeGreaterThan(0)
  expect(g7b.stageOn.startsWith('方案确认'), 'Deva Plus 不该停在 Deva 的「方案确认」').toBe(false)
  expect(g7b.viewOn).toBe('全部')

  // 切回 Deva：筛选与阶段各自恢复
  await switchProject(page, 'Deva')
  const g7c = await boardSnapshot(page)
  expect(g7c.cond, '切回 Deva 应恢复「超 7 天」').toContain('超 7 天')
  expect(g7c.stageOn.startsWith('方案确认'), '切回 Deva 应恢复「方案确认」').toBe(true)
  expect(g7c.viewOn).toBe('全部')

  // 视图选择（全局）：Deva 切到归类，切去 Deva Plus 仍是归类，切回来也保留
  await scopeBtn(page, '归类').click()
  await expect(page.locator('.mx-catstats')).toBeVisible()
  await switchProject(page, 'Deva Plus')
  expect((await boardSnapshot(page)).viewOn, '视图选择应跨项目保留（归类）').toBe('归类')
  await switchProject(page, 'Deva')
  expect((await boardSnapshot(page)).viewOn, '切回 Deva 仍应是归类').toBe('归类')
})

/* ─────────────── G8. 卡面归属链接与评论按钮热区 ─────────────── */

test('G8 卡面归属链接 aria-label 完整且热区 ≥44；评论按钮热区 ≥44', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await switchProject(page, 'Deva Plus')
  await scopeBtn(page, '归类').click()
  await expect(page.locator('.mx-catstats')).toBeVisible()

  // 进入归类详情「看板视图」才有工作项卡面
  await page.locator('.mx-card__main').filter({ hasText: '#60' }).click()
  await expect(page.locator('.mx-cardpage')).toBeVisible()
  await page.locator('.mx-cardpage button').filter({ hasText: '看板视图' }).click()
  await expect(page.locator('.mx-catboard')).toBeVisible()

  const g8 = await page.evaluate(() => {
    const box = (el: Element): { w: number; h: number } => {
      const r = el.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height) }
    }
    return {
      kids: [...document.querySelectorAll('.mx-cardpage .mx-card__hier')].map((e) => ({
        label: e.getAttribute('aria-label') ?? '',
        ...box(e)
      })),
      cm: [...document.querySelectorAll('.mx-cardpage .mx-card__comments')].map((e) => box(e))
    }
  })

  expect(g8.kids.length, '看板视图里应有工作项卡面的归属链接').toBeGreaterThan(0)
  for (const k of g8.kids) {
    expect(k.label, '归属链接 aria-label 应完整（含「属于」）').toContain('属于')
    expect(k.w, `归属链接热区宽度应 ≥44（aria-label: ${k.label}）`).toBeGreaterThanOrEqual(44)
    expect(k.h, `归属链接热区高度应 ≥44（aria-label: ${k.label}）`).toBeGreaterThanOrEqual(44)
  }
  expect(g8.cm.length, '看板视图里应有评论按钮').toBeGreaterThan(0)
  for (const x of g8.cm) {
    expect(x.w, '评论按钮热区宽度应 ≥44').toBeGreaterThanOrEqual(44)
    expect(x.h, '评论按钮热区高度应 ≥44').toBeGreaterThanOrEqual(44)
  }
})

/* ─────────────── I6. 看板页按钮与图标尺寸统一 ─────────────── */

test('I6 看板页：顶栏 .ib 44×44（返回 26 / 其余 22），工具条与阶段条 36 高、图标 18/16，推进按钮 36/13px/11px/14px，卡片更多与评论图标 22/16', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await expect(page.locator('.mx-boardbar')).toBeVisible()

  const i6 = await page.evaluate(() => {
    const rect = (el: Element): { w: number; h: number } => {
      const r = el.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height) }
    }
    const icon = (el: Element | null): number => {
      const svg = el?.querySelector('svg')
      return svg ? Math.round(svg.getBoundingClientRect().width) : 0
    }
    const cs = (el: Element | null): CSSStyleDeclaration | null => (el ? getComputedStyle(el) : null)
    const btns = (sel: string): Element[] => [...document.querySelectorAll(sel)]
    return {
      top: btns('.mx-top .ib').map((x) => ({ ...rect(x), icon: icon(x), label: x.getAttribute('aria-label') || '' })),
      bar: btns('.mx-boardbar__btn').map((x) => ({
        ...rect(x),
        icon: icon(x),
        fs: cs(x)?.fontSize,
        rad: cs(x)?.borderRadius
      })),
      seg: btns('.mx-board .seg button').map((x) => ({
        ...rect(x),
        fs: cs(x)?.fontSize,
        text: (x.textContent ?? '').trim()
      })),
      stages: btns('.mx-stages__btn').map((x) => ({ ...rect(x), fs: cs(x)?.fontSize, icon: icon(x) })),
      groupHead: btns('.mx-group__head').map((x) => ({ ...rect(x), icon: icon(x) })),
      more: btns('.mx-card__more').map((x) => ({ ...rect(x), icon: icon(x) })),
      comments: btns('.mx-card__comments').map((x) => ({ ...rect(x), icon: icon(x) })),
      act: btns('.mx-card__act').map((x) => ({
        ...rect(x),
        fs: cs(x)?.fontSize,
        rad: cs(x)?.borderRadius,
        padL: cs(x)?.paddingLeft,
        padR: cs(x)?.paddingRight
      })),
      progIcon: btns('.mx-cardprog > svg').map((x) => Math.round(x.getBoundingClientRect().width))
    }
  })

  expect(i6.top.length, '顶栏应有 4 个 .ib（返回 / 搜索 / 归档 / 新建）').toBe(4)
  expect(i6.top.every((x) => x.w === 44 && x.h === 44), '顶栏 .ib 应 44×44').toBe(true)
  expect(i6.top[0].icon, '返回图标应 26').toBe(26)
  expect(i6.top.slice(1).every((x) => x.icon === 22), '其余顶栏图标应 22').toBe(true)

  expect(i6.bar.length, '工具条应有 2 个按钮（项目 / 筛选）').toBe(2)
  expect(
    i6.bar.every((x) => x.h === 36 && x.icon === 18 && x.fs === '13px' && x.rad === '11px'),
    '工具条按钮应 36 高 / 图标 18 / 13px / 圆角 11px'
  ).toBe(true)

  // 分段从 2 项（需求 / 归类）变成 4 项（全部 / 需求 / Bug / 归类），字号 13px（工具条内更紧凑）、高 30
  expect(i6.seg.length, '看板分段应有 4 项').toBe(4)
  expect(i6.seg.map((s) => s.text)).toEqual(['全部', '需求', 'Bug', '归类'])
  expect(
    i6.seg.every((s) => s.h === 30 && s.fs === '13px'),
    '分段按钮应高 30 / 字号 13px'
  ).toBe(true)

  expect(i6.stages.length, '阶段条应有 5 项（四列 + 已取消）').toBe(5)
  expect(i6.stages.every((x) => x.h === 36 && x.fs === '13px'), '阶段条按钮应 36 高 / 13px').toBe(true)
  expect(i6.stages[4].icon, '「已取消」项图标应 16').toBe(16)

  expect(i6.groupHead.length).toBeGreaterThanOrEqual(1)
  expect(i6.groupHead.every((x) => x.h === 46 && x.icon === 18), '分组头应 46 高 / 图标 18').toBe(true)

  expect(i6.more.length).toBeGreaterThanOrEqual(2)
  expect(i6.more.every((x) => x.w === 44 && x.h === 44 && x.icon === 22), '卡面 ⋯ 应 44×44 / 图标 22').toBe(true)

  expect(i6.comments.length).toBeGreaterThanOrEqual(2)
  expect(i6.comments.every((x) => x.w === 44 && x.h === 44 && x.icon === 16), '评论按钮应 44×44 / 图标 16').toBe(true)

  expect(i6.act.length).toBeGreaterThanOrEqual(2)
  expect(
    i6.act.every((x) => x.h === 36 && x.fs === '13px' && x.rad === '11px' && x.padL === '14px' && x.padR === '14px'),
    '推进按钮应 36 高 / 13px / 圆角 11px / 左右 14px'
  ).toBe(true)

  expect(i6.progIcon.every((x) => x === 14), '功能点进度图标应 14').toBe(true)
})

/* ─────────────── TOOLBAR. 看板工具条一行三项 ─────────────── */

test('TOOLBAR 工具条一行三项（项目 / 分段 / 筛选）：不换行、筛选最右、默认「全部」，切类型与归类网格可用，筛选激活后仍不溢出', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  const bar = page.locator('.mx-boardbar')
  await expect(bar).toBeVisible()
  await expect(page.locator('.mx-boardbar > *'), '工具条应只有 3 个子项').toHaveCount(3)

  /** 工具条几何：子项盒、整条宽度、横向溢出情况。 */
  const geo = (): Promise<{
    kids: { cls: string; top: number; bottom: number; left: number; right: number }[]
    barRight: number
    barHeight: number
    scrollWidth: number
    clientWidth: number
    docScroll: number
  }> =>
    page.evaluate(() => {
      const el = document.querySelector('.mx-boardbar') as HTMLElement
      const br = el.getBoundingClientRect()
      return {
        kids: [...el.children].map((c) => {
          const r = c.getBoundingClientRect()
          return {
            cls: typeof c.className === 'string' ? c.className : '',
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right
          }
        }),
        barRight: br.right,
        barHeight: Math.round(br.height),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        docScroll: document.documentElement.scrollWidth
      }
    })

  const g = await geo()
  expect(g.kids).toHaveLength(3)
  // 三项在同一行：上下边互相重叠（没有换行），整条工具条只有一行高
  expect(
    Math.max(...g.kids.map((k) => k.top)),
    '三个子项应垂直重叠在同一行（不换行）'
  ).toBeLessThan(Math.min(...g.kids.map((k) => k.bottom)))
  expect(g.barHeight, '工具条应只有一行高').toBeLessThanOrEqual(56)

  // 顺序：项目按钮 → .seg → 筛选按钮，且筛选在最右、贴到工具条右边 12px 内
  expect(g.kids[0].cls, '第一个子项应是项目按钮').toContain('mx-boardbar__btn')
  expect(g.kids[1].cls, '第二个子项应是 .seg').toContain('seg')
  expect(g.kids[2].cls, '第三个子项应是筛选按钮').toContain('mx-boardbar__btn--filter')
  for (let i = 1; i < g.kids.length; i++) {
    expect(g.kids[i].left, `第 ${i + 1} 个子项应排在前面那个之后`).toBeGreaterThanOrEqual(g.kids[i - 1].right - 1)
  }
  expect(g.kids[2].right, '筛选按钮应是最右的一个').toBe(Math.max(...g.kids.map((k) => k.right)))
  const gap = g.barRight - g.kids[2].right
  expect(gap, '筛选按钮右边距不应为负（没被挤出工具条）').toBeGreaterThanOrEqual(0)
  expect(gap, '筛选按钮应贴到工具条右边 12px 内').toBeLessThanOrEqual(12)

  // 不横向溢出
  expect(g.scrollWidth, '工具条自身不应横向溢出').toBeLessThanOrEqual(g.clientWidth)
  expect(g.docScroll, '整页不应横向溢出（390 宽）').toBeLessThanOrEqual(390)

  // 分段四项，默认选中「全部」
  const segButtons = page.locator('.mx-boardbar .seg button')
  await expect(segButtons).toHaveText(['全部', '需求', 'Bug', '归类'])
  await expect(page.locator('.mx-boardbar .seg button.is-on')).toHaveText('全部')
  await expect(scopeBtn(page, '全部')).toHaveAttribute('aria-pressed', 'true')

  // 「需求」：只剩需求卡（待澄清列里的 Bug #103 被滤掉）
  await scopeBtn(page, '需求').click()
  await expect(page.locator('.mx-boardbar .seg button.is-on')).toHaveText('需求')
  await expect(page.locator('.mx-card[data-board-card="card_103"]')).toHaveCount(0)
  await expect(page.locator('.mx-card[data-board-card="card_102"]')).toHaveCount(1)

  // 「Bug」：只剩 Bug 卡
  await scopeBtn(page, 'Bug').click()
  await expect(page.locator('.mx-boardbar .seg button.is-on')).toHaveText('Bug')
  await expect(page.locator('.mx-card[data-board-card="card_102"]')).toHaveCount(0)
  await expect(page.locator('.mx-card[data-board-card="card_103"]')).toHaveCount(1)

  // 「归类」：进归类网格（阶段条消失、归类统计条出现）
  await scopeBtn(page, '归类').click()
  await expect(page.locator('.mx-boardbar .seg button.is-on')).toHaveText('归类')
  await expect(page.locator('.mx-catstats')).toBeVisible()
  await expect(page.locator('.mx-stages')).toHaveCount(0)

  // 回到「全部」，激活「超 7 天」后仍然一行、不溢出
  await scopeBtn(page, '全部').click()
  await expect(page.locator('.mx-stages')).toBeVisible()
  await filterBtn(page).click()
  await expect(page.locator('dialog.sheet')).toBeVisible()
  await page.locator('dialog.sheet .seg button').filter({ hasText: '超 7 天' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
  await expect(filterBtn(page)).toHaveClass(/is-on/)
  await expect(page.locator('.mx-boardbar__n'), '筛选按钮应带 1 个生效条件徽标').toHaveText('1')

  const g2 = await geo()
  expect(g2.kids).toHaveLength(3)
  expect(g2.scrollWidth, '筛选激活后工具条仍不应横向溢出').toBeLessThanOrEqual(g2.clientWidth)
  expect(g2.docScroll, '筛选激活后整页仍不应横向溢出（390 宽）').toBeLessThanOrEqual(390)
  expect(
    Math.max(...g2.kids.map((k) => k.top)),
    '筛选激活后三个子项仍应在同一行'
  ).toBeLessThan(Math.min(...g2.kids.map((k) => k.bottom)))
  const gap2 = g2.barRight - g2.kids[2].right
  expect(gap2, '筛选激活后筛选按钮仍应贴到工具条右边 12px 内').toBeLessThanOrEqual(12)
  expect(gap2).toBeGreaterThanOrEqual(0)
})
