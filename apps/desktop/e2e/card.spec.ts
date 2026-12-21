import { expect, test, type Locator, type Page } from '@playwright/test'
import { dialogButton, fresh, openBoard, openCard, openChat, sheetButton, switchProject } from './helpers'

/**
 * 卡详情 / 卡内决策与确认卡 —— 从旧走查脚本 `.loop/verify-mobile.cjs` 迁来的断言：
 * C1–C10（第 776–1100 行）、D1–D5（1101–1319）、F1–F4（1642–1757）、F7/F7b/F8（1837–1931）、I7（2706–2767）。
 *
 * 每条旧 check 对应一个 test，标题保留原 ID 与原描述；断言用 Playwright locator + web-first assertions，
 * `page.evaluate` 只用于读 DOM / 几何 / 焦点这类 locator 拿不到的状态（不代替点击，不截图）。
 * 每个 test 自己 `fresh()` 起步：mock 后端状态是每页内存，刷新即回初始夹具，测试之间互不影响。
 */

/* ─────────────── 局部 helper（不改共享 helpers.ts） ─────────────── */

function stageButton(page: Page, stage: string): Locator {
  return page.locator('.mx-stages__btn').filter({ hasText: stage }).first()
}

/** 进看板并切到指定阶段（可选先切项目），等阶段条真的选中。 */
async function openStage(page: Page, stage: string, project?: string): Promise<void> {
  await fresh(page)
  await openBoard(page)
  if (project) await switchProject(page, project)
  await stageButton(page, stage).click()
  await expect(stageButton(page, stage)).toHaveClass(/is-on/)
}

/** 切到卡详情里的某个页签，返回页签面板 locator。 */
async function openTab(page: Page, label: string): Promise<Locator> {
  await page.locator('.mx-tab').filter({ hasText: label }).first().click()
  await expect(page.locator('.mx-tab.is-on')).toContainText(label)
  return page.locator('.mx-panel')
}

/** 卡详情顶栏「返回」回看板。 */
async function backToBoard(page: Page): Promise<void> {
  await page.locator('.mx-cardpage .mx-top .ib[aria-label="返回"]').click()
  await expect(page.locator('.mx-board')).toBeVisible()
}

/** 打开看板 → 切到归类视图（旧脚本的「归类」seg）。 */
async function openCategoryView(page: Page, project?: string): Promise<void> {
  await fresh(page)
  await openBoard(page)
  if (project) await switchProject(page, project)
  await page.locator('.mx-board .seg button').filter({ hasText: '归类' }).first().click()
  await expect(page.locator('.mx-catstats')).toBeVisible()
}

/* ─────────────── C. 卡详情 ─────────────── */

test('C1 卡详情顶栏有返回、六页签、标题行（类型/负责会话/最近活动）；草稿卡顶栏有确认成立', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)
  await expect(page.locator('.mx-cardpage .mx-top .ib[aria-label="返回"]')).toBeVisible()
  const tabs = page.locator('.mx-cardpage .mx-tab')
  await expect(tabs).toHaveCount(6)
  await expect(tabs.first()).toContainText('概览')
  const head = page.locator('.mx-cardpage .mx-cardhead')
  await expect(head).toContainText('需求')
  await expect(head).toContainText('最近活动')

  // 草稿卡（#101 在「澄清确认」）顶栏给「确认成立」
  await fresh(page)
  await openBoard(page)
  await stageButton(page, '澄清确认').click()
  await openCard(page, 101)
  await expect(page.locator('.mx-cardpage button').filter({ hasText: '确认成立' })).toBeVisible()
  await expect(page.locator('.mx-cardpage')).toContainText('草稿')
})

test('C2 工作项卡顶部有「属于 #60 手机端」与移出归类，点后关系条消失并出 toast', async ({ page }) => {
  await openStage(page, '实现中', 'Deva Plus')
  await openCard(page, 61)
  const pg = page.locator('.mx-cardpage')
  await expect(pg.locator('.mx-relbar')).toContainText('属于 #60 手机端')
  const detach = pg.locator('button').filter({ hasText: '移出归类' }).first()
  await expect(detach).toBeVisible()

  await detach.click()
  await expect(pg).not.toContainText('属于 #60')
  await expect(pg.locator('.mx-relbar')).toHaveCount(0)
  await expect(page.locator('.toast').last()).toContainText('已移出归类')
})

test('C3 决策页签：候选取代给两选一、驳回可重新考虑并改理由、已确认可标失效、已失效可恢复，按建议退回把卡退到澄清确认', async ({ page }) => {
  // #99：已确认（可标失效）、带 replaces 的待确认（确认取代 / 仅采纳新的）、驳回入口、折叠区「范围与层级」
  await openStage(page, '实现中')
  await openCard(page, 99)
  const p99 = await openTab(page, '决策')
  for (const s of ['确认取代', '仅采纳新的', '否掉', '标记为已失效', '范围与层级']) await expect(p99).toContainText(s)

  // #98：已失效建议退回、驳回可重新考虑并补理由、已失效可恢复
  await fresh(page)
  await openBoard(page)
  await stageButton(page, '实现中').click()
  await openCard(page, 98)
  const p98 = await openTab(page, '决策')
  for (const s of ['依据已失效，建议退回澄清确认', '按建议退回', '重新考虑', '补充/修改理由', '恢复']) await expect(p98).toContainText(s)

  await p98.locator('button').filter({ hasText: '补充/修改理由' }).first().click()
  const ta = p98.locator('textarea')
  await expect(ta).toBeVisible()
  const done = p98.locator('button').filter({ hasText: /^完成$/ })
  await expect(done).toBeVisible()
  await ta.fill('真机走查未覆盖')
  await done.click()
  await expect(p98).toContainText('真机走查未覆盖')

  await p98.locator('button').filter({ hasText: '按建议退回' }).first().click()
  await backToBoard(page)
  await stageButton(page, '澄清确认').click()
  await expect(page.locator('.mx-card[data-board-card="card_98"]')).toBeVisible()
})

test('C4 提交页签显示提交与增删行；验收显示汇总与分组；动态页签 50 条后出「展开其余 5 条」并可展开', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)

  const commits = await openTab(page, '提交')
  for (const s of ['c423ff77', '+921', '-268', 'fix(mobile)']) await expect(commits).toContainText(s)

  const verify = await openTab(page, '验收')
  for (const s of ['通过 1', '待验 1', '失败 0', '正例', '回归']) await expect(verify).toContainText(s)

  const activity = await openTab(page, '动态')
  await expect(activity).toContainText('真实 App 路径已接好')

  // #104 有 55 条里程碑：50 条后出「展开其余 5 条」，点开即全展开
  await fresh(page)
  await openBoard(page)
  await stageButton(page, '实现中').click()
  await openCard(page, 104)
  const act104 = await openTab(page, '动态')
  const more = act104.locator('button').filter({ hasText: '展开其余' })
  await expect(more).toHaveText(/展开其余 5 条/)
  await more.click()
  await expect(act104.locator('button').filter({ hasText: '展开其余' })).toHaveCount(0)
})

test('C5 评论页签计数正确、已解决无回响折叠、有用户回复的不折叠，回复与删除确认可用', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)
  const panel = await openTab(page, '评论')

  await expect(panel).toContainText('7 条评论，1 条待处理')
  await expect(panel.locator('.mx-ccollapsed')).toHaveCount(1)
  await expect(panel.locator('.mx-replies').filter({ hasText: '等我看完再定' })).toHaveCount(1)
  await expect(panel.locator('.mx-row__body').first()).toBeVisible()

  // 展开已解决折叠条
  await panel.locator('.mx-ccollapsed').first().click()
  await expect(panel.locator('.mx-ccollapsed')).toHaveCount(0)

  // 回复一条 → 计数 +1
  await panel.locator('button').filter({ hasText: '回复' }).first().click()
  const box = page.locator('.mx-replybox')
  await expect(box).toBeVisible()
  await box.locator('textarea').fill('已看过，没问题。')
  await box.locator('button').filter({ hasText: '提交评论' }).click()
  await expect(panel).toContainText('8 条评论')

  // 删除确认框：原生 dialog、modal、文案带「删除」，取消后消失
  await panel.locator('button').filter({ hasText: '删除' }).first().click()
  const dlg = page.locator('dialog.dlg')
  await expect(dlg).toBeVisible()
  expect(await dlg.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(true)
  await expect(dlg).toContainText('删除')
  await dialogButton(page, '取消')
  await expect(page.locator('dialog.dlg')).toHaveCount(0)
})

test('C6 测试区只读展示：通过 / 未跑过 / 命令变了 / HEAD 变了 / 超时 / 无法执行 / 失败 / 找不到项目根，未配置不渲染', async ({ page }) => {
  const cases: { seq: number; stage: string; plus: boolean; text: string[] }[] = [
    { seq: 99, stage: '实现中', plus: false, text: ['测试门通过', '通过', '退出码 0', '12400'] },
    { seq: 100, stage: '澄清确认', plus: false, text: ['测试门未通过：还没有跑过测试'] },
    { seq: 102, stage: '待澄清', plus: false, text: ['测试门未通过：测试命令改了，旧结果已过期'] },
    { seq: 103, stage: '待澄清', plus: false, text: ['测试门未通过：最近一次检查超时'] },
    { seq: 104, stage: '实现中', plus: false, text: ['测试门未通过：测试命令无法执行'] },
    { seq: 98, stage: '实现中', plus: false, text: ['测试门未通过：最近一次检查未通过'] },
    { seq: 61, stage: '实现中', plus: true, text: ['测试门未通过：HEAD 变了，旧结果已过期'] },
    { seq: 62, stage: '澄清确认', plus: true, text: ['测试门未通过：找不到项目根，无法运行测试'] }
  ]
  for (const c of cases) {
    await openStage(page, c.stage, c.plus ? 'Deva Plus' : undefined)
    await openCard(page, c.seq)
    const zone = page.locator('.mx-testzone')
    await expect(zone, `#${c.seq} 的测试区`).toBeVisible()
    for (const s of c.text) await expect(zone, `#${c.seq} 的测试区`).toContainText(s)
  }

  // #101 没配测试命令：测试区整块不渲染
  await openStage(page, '澄清确认')
  await openCard(page, 101)
  await expect(page.locator('.mx-testzone')).toHaveCount(0)
})

test('C7 页签左右箭头循环、Home/End 跳首尾且选中同步', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)

  await page.locator('.mx-tab').first().focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.mx-tab:focus')).toContainText('决策')
  await page.keyboard.press('End')
  await expect(page.locator('.mx-tab:focus')).toContainText('评论')
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('.mx-tab:focus')).toContainText('概览')
  await page.keyboard.press('Home')
  await expect(page.locator('.mx-tab:focus')).toContainText('概览')
  await expect(page.locator('.mx-tab[aria-selected="true"]')).toContainText('概览')
})

test('C8 归类详情：归类标识、标题 #60 手机端、项目、最近活动、标签、看板视图/结项/添加工作项与五页签', async ({ page }) => {
  await openCategoryView(page, 'Deva Plus')
  await page.locator('.mx-card__main').filter({ hasText: '#60' }).first().click()
  const pg = page.locator('.mx-cardpage')
  await expect(pg).toBeVisible()

  await expect(pg.locator('.mx-kicker')).toHaveText('归类')
  await expect(pg.locator('.mx-cardhead')).toContainText('手机端')
  await expect(pg.locator('.mx-cardhead')).toContainText('#60')
  await expect(pg.locator('.mx-cardhead')).toContainText('Deva Plus')
  await expect(pg.locator('.mx-cardhead')).toContainText('最近活动')
  expect(await pg.locator('.mx-tag').count()).toBeGreaterThanOrEqual(3)
  for (const label of ['看板视图', '结项', '添加工作项']) {
    await expect(pg.locator('button').filter({ hasText: label }).first()).toBeVisible()
  }
  await expect(pg.locator('.mx-tab')).toHaveCount(5)
  await expect(pg.locator('.mx-tab').first()).toContainText('工作项')
})

test('C9 工作项页签可切阶段轨道（含四种状态词）；添加工作项弹层列出已有卡并提示已在 #65，可取消', async ({ page }) => {
  await openCategoryView(page, 'Deva Plus')
  await page.locator('.mx-card__main').filter({ hasText: '#60' }).first().click()
  const pg = page.locator('.mx-cardpage')
  await expect(pg).toBeVisible()

  await pg.locator('.seg button').filter({ hasText: '阶段轨道' }).first().click()
  await expect(pg.locator('.mx-kidrail').first()).toBeVisible()
  for (const s of ['未开始', '进行中', '已完成', '已废弃']) await expect(pg).toContainText(s)

  await pg.locator('button').filter({ hasText: '添加工作项' }).first().click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet).toContainText('#66')
  await expect(sheet).toContainText('已在 #65')
  await sheetButton(page, '取消')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)
})

test('C10 卡详情空态分别给出没有决策/提交/验收/评论文案，390 宽无横向溢出', async ({ page }) => {
  await openStage(page, '待澄清')
  await openCard(page, 102)

  const empties: [string, string][] = [
    ['决策', '还没有决策'],
    ['提交', '还没有关联提交'],
    ['验收', '还没有验收记录'],
    ['评论', '还没有评论']
  ]
  for (const [tab, text] of empties) {
    const panel = await openTab(page, tab)
    await expect(panel, `${tab} 页签空态`).toContainText(text)
  }

  const overflow = await page.evaluate(() => {
    const w = document.documentElement.clientWidth
    const bad = [...document.querySelectorAll('.mx-cardpage *')]
      .filter((e) => {
        const r = e.getBoundingClientRect()
        return r.width > 0 && r.right > w + 1
      })
      .slice(0, 5)
      .map((e) => String(e.className).slice(0, 30))
    return { sw: document.documentElement.scrollWidth, cw: w, bad }
  })
  expect(overflow.bad, JSON.stringify(overflow)).toEqual([])
  expect(overflow.sw, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.cw + 1)
})

test('C11 概览验收标准只读逐条展示：trim 去空、位于功能点之后、长条目换行不溢出；缺失或全空的老卡整块不渲染', async ({
  page
}) => {
  // #100：acceptance 带首尾空格与空条目，展示时 trim 去空且只读
  await openStage(page, '澄清确认')
  await openCard(page, 100)
  const acc = page.locator('.mx-cardpage section[aria-label="验收标准"]')
  await expect(acc).toBeVisible()
  await expect(acc.locator('.mx-sec__title')).toHaveText('验收标准')
  await expect(acc.locator('li')).toHaveCount(2)
  await expect(acc.locator('li').nth(0)).toHaveText('推进前有 confirmed 决策')
  await expect(acc.locator('li').nth(1)).toHaveText('验收用例前置并写进卡')
  await expect(acc.locator('button, input, textarea, select')).toHaveCount(0)

  const order = await page.evaluate(() => {
    const sections = [...document.querySelectorAll('.mx-cardpage .mx-panel > .mx-sec')]
    const feat = sections.findIndex((s) => s.querySelector('.mx-fplist'))
    const acceptance = sections.findIndex((s) => s.getAttribute('aria-label') === '验收标准')
    return { feat, acceptance }
  })
  expect(order.feat).toBeGreaterThanOrEqual(0)
  expect(order.acceptance).toBeGreaterThan(order.feat)

  // #98：超长验收条目在 390 宽内换行，不产生横向溢出
  await openStage(page, '实现中')
  await openCard(page, 98)
  const longSec = page.locator('.mx-cardpage section[aria-label="验收标准"]')
  await expect(longSec.locator('li')).toHaveCount(2)
  const longGeo = await longSec.locator('li').last().evaluate((el) => {
    const s = getComputedStyle(el)
    return { wrap: s.overflowWrap, sw: el.scrollWidth, cw: el.clientWidth }
  })
  expect(longGeo.wrap).toBe('anywhere')
  expect(longGeo.sw).toBeLessThanOrEqual(longGeo.cw + 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

  // 老卡：缺失 acceptance（#101）或全空（#102）都不渲染空块
  for (const [seq, stage] of [
    [101, '澄清确认'],
    [102, '待澄清']
  ] as const) {
    await openStage(page, stage)
    await openCard(page, seq)
    await expect(page.locator('.mx-cardpage section[aria-label="验收标准"]'), `#${seq} 不应渲染验收标准块`).toHaveCount(0)
  }
})

/* ─────────────── D. 停靠区确认卡 ─────────────── */

test('D1 F 推进卡展示依据、推进门（已满足带证据 / 未满足带缺口）与确认推进、先不动、查看卡片', async ({ page }) => {
  await openChat(page)

  const rf1 = page.locator('.mx-req').filter({ hasText: '推进 · 方案确认 → 实现中' }).filter({ hasText: '#99' })
  await expect(rf1).toBeVisible()
  for (const s of ['推进门', '已满足', '界面结构已确认', '方案决策已确认', '确认推进', '先不动']) {
    await expect(rf1, 'rf1（#99，门已满足）').toContainText(s)
  }

  const rf2 = page.locator('.mx-req').filter({ hasText: '推进 · 澄清确认 → 方案确认' }).filter({ hasText: '#100' })
  await expect(rf2).toBeVisible()
  for (const s of ['未满足', '还没有 confirmed 决策', '证据：只有 1 条待确认决策']) {
    await expect(rf2, 'rf2（#100，门未满足）').toContainText(s)
  }
})

test('D2 G 结项卡四组候选可添加/删除、分析中显示三步、确认入库后卡消失并出 toast', async ({ page }) => {
  await openChat(page)

  const g1 = page.locator('.mx-req').filter({ hasText: '结项提议' }).filter({ hasText: '#98' })
  const g2 = page.locator('.mx-req').filter({ hasText: '正在分析' })
  for (const s of ['这次定下来的事实', '值得沉淀的做法', '下次该照做的', '下次该避免的', '确认入库']) {
    await expect(g1, 'g1（#98 结项提议）').toContainText(s)
  }
  for (const s of ['正在分析', '读评论', '汇决策', '拟候选']) await expect(g2, 'g2（分析中）').toContainText(s)

  await expect(g1.locator('button').filter({ hasText: '添加一条' })).toHaveCount(4)
  await expect(g1.locator('textarea')).toHaveCount(4)

  // 第一组加一条 → 候选 2 条、空值、带删除按钮；填字后删掉，回到 4 条
  const grp = g1.locator('.mx-co__group').first()
  await grp.locator('button').filter({ hasText: '添加一条' }).first().click()
  await expect(g1.locator('textarea')).toHaveCount(5)
  await expect(grp.locator('.mx-co__cand')).toHaveCount(2)
  const lastCand = grp.locator('.mx-co__cand').last()
  await expect(lastCand.locator('textarea')).toHaveValue('')
  await expect(lastCand.locator('.mx-co__del')).toBeVisible()
  await lastCand.locator('textarea').fill('新增一条事实')
  await expect(lastCand.locator('textarea')).toHaveValue('新增一条事实')
  await lastCand.locator('.mx-co__del').click()
  await expect(g1.locator('textarea')).toHaveCount(4)

  // 确认入库 → 卡消失 + toast
  await g1.locator('button').filter({ hasText: '确认入库' }).first().click()
  await expect(page.locator('.mx-req').filter({ hasText: '结项提议' }).filter({ hasText: '#98' })).toHaveCount(0)
  await expect(page.locator('.toast').last()).toContainText('已结项')
})

test('D3 批量决策卡默认全选、取消全选后确认禁用、单选改计数、全部否决先弹确认框、确认选中出成功 toast', async ({ page }) => {
  await openChat(page)

  const b = page.locator('.mx-batch')
  await expect(b).toBeVisible()
  await expect(b).toContainText('决策候选 2 条待确认')
  const boxes = b.locator('.mx-batch__row input[type=checkbox]')
  const radios = b.locator('.mx-batch__row input[type=radio]')
  await expect(boxes).toHaveCount(2)
  await expect(boxes.nth(0)).toBeChecked()
  await expect(boxes.nth(1)).toBeChecked()
  await expect(radios).toHaveCount(2)
  await expect(radios.nth(0)).toBeChecked()
  await expect(radios.nth(1)).not.toBeChecked()
  for (const s of ['确认后旧的失效', '只采纳新的、旧的保留', '将取代一条已确认决策']) await expect(b).toContainText(s)

  const all = b.locator('.mx-batch__all')
  const confirm = b.locator('.mx-batch__foot button').filter({ hasText: '确认选中' })
  await expect(all).toHaveText('取消全选')

  // 取消全选 → 全不勾、确认禁用、全选按钮改文案
  await all.click()
  await expect(boxes.nth(0)).not.toBeChecked()
  await expect(boxes.nth(1)).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  await expect(confirm).toHaveText('确认选中 (0)')
  await expect(all).toHaveText('全选')

  // 全选，再取消第一条 → 确认选中 (1) 且可点
  await all.click()
  await expect(boxes.nth(0)).toBeChecked()
  await expect(boxes.nth(1)).toBeChecked()
  await boxes.nth(0).click()
  await expect(confirm).toHaveText('确认选中 (1)')
  await expect(confirm).toBeEnabled()

  // 全部否决 → 原生确认框（modal）→ 取消
  await b.locator('.mx-batch__foot button').filter({ hasText: '全部否决' }).click()
  const dlg = page.locator('dialog.dlg')
  await expect(dlg).toBeVisible()
  expect(await dlg.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(true)
  await expect(dlg).toContainText('否决这 2 条决策候选')
  await dialogButton(page, '取消')
  await expect(page.locator('dialog.dlg')).toHaveCount(0)

  // 确认选中 1 条 → 成功 toast
  await confirm.click()
  await expect(page.locator('.toast').last()).toContainText('已确认 1 条决策')
})

test('D4 X 纠正卡展示来源/目标/迁移记录/明细/原因/风险提示；驳回出 toast，确认迁移出「已把 1 项记录从 #98 迁到 #99」', async ({ page }) => {
  await openChat(page)

  const x = page.locator('.mx-req').filter({ hasText: '误挂纠正' })
  await expect(x).toBeVisible()
  // 纠正卡详情默认收起（「迁移记录」行在外层、「来源」等行在折叠区里）：展开一次把明细看清
  if ((await x.locator('.mx-req__row').filter({ hasText: '来源' }).count()) === 0) {
    await x.locator('.mx-req__fold').first().click()
  }
  for (const s of ['误挂纠正', '来源', '#98', '目标', '#99', '迁移记录', '记录明细', '纠正原因', '不能撤销', '驳回', '确认迁移']) {
    await expect(x, '纠正卡').toContainText(s)
  }

  // 驳回 → toast + 卡消失
  await x.locator('button').filter({ hasText: '驳回' }).first().click()
  await expect(page.locator('.toast').last()).toContainText('已驳回')
  await expect(page.locator('.mx-req').filter({ hasText: '误挂纠正' })).toHaveCount(0)

  // 重进会话（mock 状态回到初始夹具）→ 确认迁移
  await openChat(page)
  const x2 = page.locator('.mx-req').filter({ hasText: '误挂纠正' })
  await expect(x2).toBeVisible()
  await x2.locator('button').filter({ hasText: '确认迁移' }).first().click()
  await expect(page.locator('.toast').last()).toContainText('已把 1 项记录从 #98 迁到 #99')
  await expect(page.locator('.mx-req').filter({ hasText: '误挂纠正' })).toHaveCount(0)
})

test('D5 Sheet 上叠原生确认框：两层都 modal，Esc 只关确认框并把焦点还给 Sheet', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await page.locator('.mx-card__more').first().click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()

  const trash = sheet.locator('button').filter({ hasText: '移到回收站' }).first()
  await trash.focus()
  await trash.click()

  const dlg = page.locator('dialog.dlg')
  await expect(dlg).toBeVisible()
  const before = await page.evaluate(() => {
    const d = document.querySelector('dialog.dlg')
    const s = document.querySelector('dialog.sheet') as HTMLDialogElement | null
    return {
      dlgModal: !!d && (d as HTMLDialogElement).matches(':modal'),
      sheetOpen: !!s && s.open,
      focusInDlg: !!d && d.contains(document.activeElement)
    }
  })
  expect(before).toEqual({ dlgModal: true, sheetOpen: true, focusInDlg: true })

  await page.keyboard.press('Escape')
  await expect(page.locator('dialog.dlg')).toHaveCount(0)
  const after = await page.evaluate(() => {
    const s = document.querySelector('dialog.sheet') as HTMLDialogElement | null
    return { sheetOpen: !!s && s.open, focusInSheet: !!s && s.contains(document.activeElement) }
  })
  expect(after).toEqual({ sheetOpen: true, focusInSheet: true })
})

/* ─────────────── F. planned 卡 / 视图记忆 / 换卡重置 / 长串换行 / 结项自动候选 ─────────────── */

test('F1 planned 卡在「方案确认」组可见，详情阶段显示「方案确认」、来源会话行可见', async ({ page }) => {
  await openStage(page, '方案确认')
  await expect(page.locator('.mx-card[data-board-card="card_105"]')).toBeVisible()
  await expect(page.locator('.mx-group__head')).toContainText('方案确认')

  await openCard(page, 105)
  await expect(page.locator('.mx-cardpage .mx-chip').filter({ hasText: '方案确认' })).toHaveCount(1)
  await expect(page.locator('.mx-cardpage')).toContainText('来源')
  await expect(page.locator('.mx-cardpage')).toContainText('主对话')
})

test('F2 planned 卡推进按 building 门：缺证据拦下给缺口，确认决策后进「实现中」', async ({ page }) => {
  await openStage(page, '方案确认')
  await openCard(page, 105)
  await backToBoard(page)
  await expect(page.locator('.mx-board')).toBeVisible()

  // 缺 confirmed 决策 → 推进被 building 门拦下
  await page.locator('.mx-card[data-board-card="card_105"] .mx-card__act').click()
  const dlg = page.locator('dialog.dlg')
  await expect(dlg).toBeVisible()
  expect(await dlg.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(true)
  for (const s of ['推进门未通过', '推进到「实现中」', '还没有 confirmed 决策']) await expect(dlg).toContainText(s)
  await dialogButton(page, '取消')
  await expect(page.locator('dialog.dlg')).toHaveCount(0)

  // 卡详情里把那条 proposed 决策确认掉
  await openCard(page, 105)
  const panel = await openTab(page, '决策')
  await panel.locator('button').filter({ hasText: /^确认$/ }).first().click()
  await expect(panel).not.toContainText('待确认')
  await backToBoard(page)

  await stageButton(page, '方案确认').click()
  await page.locator('.mx-card[data-board-card="card_105"] .mx-card__act').click()
  await stageButton(page, '实现中').click()
  await expect(page.locator('.mx-card[data-board-card="card_105"]')).toBeVisible()
})

test('F3 从卡详情返回看板后，搜索词 / 阶段选择 / 卡片列表保持', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await page.locator('.mx-board [aria-label="搜索"]').click()
  const input = page.locator('.mx-search input')
  await expect(input).toBeVisible()
  await input.fill('看板')
  await stageButton(page, '方案确认').click()

  await expect(page.locator('.mx-search input')).toHaveValue('看板')
  await expect(page.locator('.mx-card[data-board-card="card_105"]')).toBeVisible()

  await openCard(page, 105)
  await backToBoard(page)

  await expect(page.locator('.mx-search input')).toHaveValue('看板')
  await expect(page.locator('.mx-stages__btn.is-on')).toContainText('方案确认')
  await expect(page.locator('.mx-card[data-board-card="card_105"]')).toBeVisible()
})

test('F4 从归类工作项点「评论」跳到卡 B，卡 B 直接停在评论页签', async ({ page }) => {
  await openCategoryView(page, 'Deva Plus')
  await page.locator('.mx-card__main').filter({ hasText: '#60' }).first().click()
  await expect(page.locator('.mx-cardpage')).toBeVisible()

  await page.locator('.mx-cardpage button').filter({ hasText: '看板视图' }).first().click()
  await expect(page.locator('.mx-cardpage.mx-catboard')).toBeVisible()
  await expect(page.locator('.mx-catview__bar')).toBeVisible()

  await page.locator('.mx-card[data-board-card="card_61"] .mx-card__comments').click()
  await expect(page.locator('.mx-tab.is-on')).toContainText('评论')
  await expect(page.locator('.mx-cardhead__title')).toContainText('停靠区')
})

test('F7 长英文串 / URL 可在评论正文、详情标题换行，不产生横向溢出（scrollWidth <= clientWidth）', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)
  const panel = await openTab(page, '评论')

  await panel.locator('.mx-creplytop__ph').first().click()
  const composer = page.locator('.mx-composer')
  await expect(composer).toBeVisible()
  const longTok = 'https://example.com/' + 'x'.repeat(120)
  await composer.locator('textarea').fill(longTok)
  await composer.locator('button').filter({ hasText: '提交评论' }).click()
  await expect(composer).toHaveCount(0)

  const longBody = page.locator('.mx-comment .mx-row__body').filter({ hasText: 'https://example.com/' })
  await expect(longBody).toHaveCount(1)

  const geo = await page.evaluate(() => {
    const cs = (el: Element | null) => {
      if (!el) return null
      const s = getComputedStyle(el)
      return { wrap: s.overflowWrap, sw: el.scrollWidth, cw: el.clientWidth }
    }
    const bodies = [...document.querySelectorAll('.mx-comment .mx-row__body')]
    return {
      overflow: document.documentElement.scrollWidth,
      firstBody: cs(bodies[0] ?? null),
      longBody: cs(bodies[bodies.length - 1] ?? null),
      cardhead: cs(document.querySelector('.mx-cardhead__title'))
    }
  })
  expect(geo.firstBody, JSON.stringify(geo)).not.toBeNull()
  expect(geo.firstBody!.wrap).toBe('anywhere')
  expect(geo.firstBody!.sw).toBeLessThanOrEqual(geo.firstBody!.cw)
  expect(geo.longBody!.wrap).toBe('anywhere')
  expect(geo.longBody!.sw).toBeLessThanOrEqual(geo.longBody!.cw)
  expect(geo.cardhead, JSON.stringify(geo)).not.toBeNull()
  expect(geo.cardhead!.wrap).toBe('anywhere')
  expect(geo.overflow).toBeLessThanOrEqual(390)

})

test('F7b 卡面标题 .mx-card__title 设了 overflow-wrap: anywhere 且不溢出', async ({ page }) => {
  await openStage(page, '实现中')
  const cardTitle = await page.evaluate(() => {
    const e = document.querySelector('.mx-card__title')
    if (!e) return null
    const s = getComputedStyle(e)
    return { wrap: s.overflowWrap, sw: e.scrollWidth, cw: e.clientWidth }
  })
  expect(cardTitle).not.toBeNull()
  expect(cardTitle!.wrap).toBe('anywhere')
  expect(cardTitle!.sw).toBeLessThanOrEqual(cardTitle!.cw + 1)
})

test('F8 发起结项卡分析完成后原地自动出现四组候选（无需切页重挂）', async ({ page }) => {
  await openStage(page, '实现中')
  await page.locator('.mx-card[data-board-card="card_98"] .mx-card__more').click()
  await expect(page.locator('dialog.sheet')).toBeVisible()
  await sheetButton(page, '结项')
  await expect(page.locator('dialog.sheet')).toHaveCount(0)

  // 停靠区在会话页：回首页再点进主对话看新请求
  await page.locator('.mx-board .mx-iconbtn').first().click()
  await page.locator('.row').filter({ hasText: '主对话' }).first().click()
  await expect(page.locator('.page--chat.mx')).toBeVisible()

  const card = page.locator('.mx-req').filter({ hasText: '结项提议' }).filter({ hasText: '#98' }).last()
  // 分析中：三步文案、还没有候选输入框
  await expect(card, '结项卡（分析中）').toContainText('正在分析')
  await expect(card.locator('textarea')).toHaveCount(0)

  // 原地自动变成四组候选（不切页、不重挂）：等它自己出现
  await expect(card.locator('textarea')).toHaveCount(4, { timeout: 5000 })
  for (const s of ['这次定下来的事实', '值得沉淀的做法', '下次该照做的', '下次该避免的']) {
    await expect(card, '结项卡（四组候选）').toContainText(s)
  }
})

/* ─────────────── I7. 卡详情几何 ─────────────── */

test('I7 卡详情：页签 36 高 / 13px；功能点复选 18、不做与删除图标按钮 44×44 / 图标 19、加一条 36/13px；标签删除图标 12、测试折叠图标 14', async ({ page }) => {
  await openStage(page, '实现中')
  await openCard(page, 99)

  const i7 = await page.evaluate(() => {
    const rect = (el: Element | null) => {
      const r = el?.getBoundingClientRect()
      return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null
    }
    const icon = (el: Element | null) => {
      const svg = el?.querySelector('svg')
      return svg ? Math.round(svg.getBoundingClientRect().width) : 0
    }
    const tabs = [...document.querySelectorAll('.mx-tab')]
    const feat = [...document.querySelectorAll('.mx-sec')].find((x) => x.querySelector('.mx-fplist'))
    const fActs = feat ? [...feat.querySelectorAll('.mx-fpacts .ib')] : []
    const fBoxes = feat ? [...feat.querySelectorAll('.mx-fprow > input[type="checkbox"]')] : []
    const fAdd = feat ? feat.querySelector('.mx-fpadd .btn') : null
    const tagX = document.querySelector('.mx-tag__x')
    const testToggle = document.querySelector('.mx-testoutput__toggle')
    const topBack = document.querySelector('.mx-cardpage .mx-top .ib')
    return {
      top: { ...(rect(topBack) ?? { w: 0, h: 0 }), icon: icon(topBack) },
      tabs: tabs.map((x) => ({ ...(rect(x) ?? { w: 0, h: 0 }), fs: getComputedStyle(x).fontSize })),
      boxes: fBoxes.map((x) => rect(x)),
      acts: fActs.map((x) => ({ ...(rect(x) ?? { w: 0, h: 0 }), icon: icon(x) })),
      add: fAdd
        ? {
            ...(rect(fAdd) ?? { w: 0, h: 0 }),
            fs: getComputedStyle(fAdd).fontSize,
            rad: getComputedStyle(fAdd).borderRadius,
            padL: getComputedStyle(fAdd).paddingLeft
          }
        : null,
      tagX: tagX ? { ...(rect(tagX) ?? { w: 0, h: 0 }), icon: icon(tagX) } : null,
      testToggleIcon: icon(testToggle)
    }
  })

  expect(i7.top).toEqual({ w: 44, h: 44, icon: 26 })
  expect(i7.tabs).toHaveLength(6)
  expect(i7.tabs.map((x) => `${x.h}/${x.fs}`)).toEqual(Array.from({ length: 6 }, () => '36/13px'))
  expect(i7.boxes).toEqual(Array.from({ length: 3 }, () => ({ w: 18, h: 18 })))
  expect(i7.acts).toEqual(Array.from({ length: 6 }, () => ({ w: 44, h: 44, icon: 19 })))
  expect(i7.add, '功能点「加一条」按钮').not.toBeNull()
  expect(i7.add!.h).toBe(36)
  expect(i7.add!.fs).toBe('13px')
  expect(i7.add!.rad).toBe('11px')
  expect(i7.add!.padL).toBe('14px')
  expect(i7.tagX, '标签删除按钮').not.toBeNull()
  expect(i7.tagX!.w).toBe(22)
  expect(i7.tagX!.h).toBe(22)
  expect(i7.tagX!.icon).toBe(12)
  expect(i7.testToggleIcon).toBe(14)
})
