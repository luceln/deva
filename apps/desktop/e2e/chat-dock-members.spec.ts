import { expect, test, type Page } from '@playwright/test'
import { clickText, fresh, openBoard, openChat } from './helpers'

/**
 * 会话页 / 停靠区 / 成员 / 首页头像：从旧走查脚本 `.loop/verify-mobile.cjs` 迁来的断言。
 *
 * 原 ID 与描述逐条保留：A9（toast）、G1（Sheet 外观）、G2（会话头成员入口与成员弹层）、
 * G3（真实 chat.tsx 路径 / chat-harness.html）、I1（停靠区无极拖拽）、I2（确认按钮尺寸）、
 * I3（首页列表群组头像）、I4（批量决策卡布局与尺寸）、I5（单会话单头像 / 无成员入口）。
 *
 * 全部用 Playwright locator + web-first 断言；`page.evaluate` 只用来读 DOM / 几何 / 计算样式，
 * 断言仍用 `expect`。不用固定 sleep，也不用截图（截图基线在 visual spec 里）。
 */

/* ─────────────── 本 spec 自己的小工具（共享 helper 在 ./helpers.ts，不改它） ─────────────── */

interface DockGeom {
  state: string | null
  t: number
  b: number
  h: number
  pos: string
  cmpTop: number | null
}

/** 停靠区与输入栏的几何（top / bottom / height / 状态 / 输入栏顶边）。 */
function dockGeom(page: Page): Promise<DockGeom | null> {
  return page.evaluate(() => {
    const d = document.querySelector('.mx-dock') as HTMLElement | null
    if (!d) return null
    const r = d.getBoundingClientRect()
    const cmp = document.querySelector('.cmp')?.getBoundingClientRect()
    return {
      state: d.dataset.state ?? null,
      t: Math.round(r.top),
      b: Math.round(r.bottom),
      h: Math.round(r.height),
      pos: getComputedStyle(d).position,
      cmpTop: cmp ? Math.round(cmp.top) : null
    }
  })
}

/** 旧脚本的 ±18px 容差比较。 */
function near(a: number, b: number, tol = 18): boolean {
  return Math.abs(a - b) <= tol
}

/** 等停靠区落到判据（松手后高度有 0.24s 过渡），再取最终几何供断言。 */
async function dockSettled(page: Page, ok: (g: DockGeom) => boolean): Promise<DockGeom> {
  await expect
    .poll(
      async () => {
        const g = await dockGeom(page)
        return !!g && ok(g)
      },
      { timeout: 8_000 }
    )
    .toBe(true)
  const g = await dockGeom(page)
  if (!g) throw new Error('停靠区不在页面上')
  return g
}

/**
 * 在停靠区头行上做一次真实鼠标拖拽（dy > 0 向下、dy < 0 向上）。
 *
 * 产品按「松手速度」判甩动（`Dock.tsx` 的 `FLING_VELOCITY = 0.5px/ms`），所以每一步都等浏览器画完
 * 一帧再发下一个点位：每步位移固定 4px、步间隔不小于一帧（16.7ms），速度落在 0.25px/ms 以下，
 * 是「慢慢拖到某处松手」而不是甩动。这是手势节奏本身，不是同步用的固定 sleep。
 */
async function dragDock(page: Page, dy: number): Promise<void> {
  const box = await page.locator('.mx-dock__head').boundingBox()
  if (!box) throw new Error('找不到 .mx-dock__head')
  const x = box.x + box.width / 2
  const y = box.y + Math.min(24, box.height / 2)
  const steps = Math.max(12, Math.ceil(Math.abs(dy) / 4))
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x, y + (dy * i) / steps)
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())))
  }
  await page.mouse.up()
}

/**
 * 底部 Sheet 有 0.24s 入场动画（原版 `.sheet` 的 `rise`，从下方上移）：等它落到视口底部
 * （layout 底边 844）再量几何，否则读到的是动画途中的 rect。不 sleep。
 */
async function waitSheetRise(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const r = document.querySelector('dialog.sheet')?.getBoundingClientRect()
          return r ? Math.round(r.bottom) : -1
        }),
      { timeout: 5_000 }
    )
    .toBe(844)
}

/** 收集页面上的 console error 与未捕获异常（旧脚本的 `errs`）。 */
function collectErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 300))
  })
  page.on('pageerror', (e) => errors.push(`PAGEERROR ${String(e.stack ?? e.message).slice(0, 500)}`))
  return errors
}

/* ─────────────── A9 ─────────────── */

test('A9 成功 / 失败分别出 .toast 与 .toast.is-error，2.6s 后消失', async ({ page }) => {
  await fresh(page)
  await openBoard(page)

  // 成功：#102（待澄清，无未解决待处理评论）点「推进到澄清确认」，证据门通过 → 普通 toast
  await page.locator('.mx-card').filter({ hasText: '#102' }).first().locator('.mx-card__act').click()
  const toast = page.locator('.toast').first()
  await expect(toast).toBeVisible()
  await expect(toast).toContainText('推进到澄清确认')
  await expect(page.locator('.toast.is-error')).toHaveCount(0)
  // 2.6s 后自动消失：用带 timeout 的断言等它归零，不 sleep
  await expect(page.locator('.toast')).toHaveCount(0, { timeout: 8_000 })

  // 失败：#100 的 F 卡确认推进 → 方案确认门未通过 → 错误 toast
  await openChat(page)
  const advanceCard = page.locator('.mx-req').filter({ hasText: '#100' })
  await expect(advanceCard).toBeVisible()
  await advanceCard.locator('.mx-req__acts button').filter({ hasText: '确认推进' }).click()
  const errToast = page.locator('.toast.is-error')
  await expect(errToast).toBeVisible()
  await expect(errToast).toContainText('方案确认只有 1 条 proposed')
})

/* ─────────────── G1 ─────────────── */

test('G1 Sheet 恢复底色 var(--bg) 与原版内边距（8px / 含底部安全区）、圆角，关闭态 dialog.sheet display:none', async ({ page }) => {
  await fresh(page)
  await openBoard(page)
  await clickText(page, '.mx-boardbar__btn', '筛选')
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await waitSheetRise(page)

  const g1 = await page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    if (!d) return null
    const cs = getComputedStyle(d)
    const r = d.getBoundingClientRect()
    const pageEl = document.querySelector('.page')
    // 关闭态：临时挂一个未打开的 dialog.sheet（只在 .mx 里读复位规则的 display，不参与任何交互）
    const probe = document.createElement('dialog')
    probe.className = 'sheet'
    const wrap = document.createElement('div')
    wrap.className = 'mx'
    wrap.appendChild(probe)
    document.body.appendChild(wrap)
    const closedDisplay = getComputedStyle(probe).display
    wrap.remove()
    return {
      bg: cs.backgroundColor,
      pageBg: pageEl ? getComputedStyle(pageEl).backgroundColor : '',
      padTop: cs.paddingTop,
      padBottom: cs.paddingBottom,
      radius: cs.borderRadius,
      display: cs.display,
      rect: { w: Math.round(r.width), b: Math.round(r.bottom) },
      closedDisplay
    }
  })
  expect(g1, 'dialog.sheet 应当已经打开').not.toBeNull()
  const g = g1!
  expect(g.bg).not.toBe('rgba(0, 0, 0, 0)')
  expect(g.bg).toBe(g.pageBg)
  expect(g.padTop).toBe('8px')
  expect(parseFloat(g.padBottom)).toBeGreaterThanOrEqual(10)
  expect(g.radius.startsWith('24px 24px 0px 0px')).toBe(true)
  expect(g.display).toBe('flex')
  expect(g.rect.w).toBe(390)
  expect(g.rect.b).toBe(844)
  expect(g.closedDisplay).toBe('none')
})

/* ─────────────── G2 ─────────────── */

test('G2 主会话标题栏群组头像 4 人像 + 成员入口为 PC 形态（Users 图标 15px + 数字 3，13px / gap 6）；点开成员弹层可进入 3 位成员会话并返回主对话', async ({ page }) => {
  await openChat(page)
  const pill = page.locator('.mx-members__pill')
  await expect(pill).toBeVisible()
  await expect(pill).toHaveAttribute('aria-label', '3 位成员')
  // 标题栏群组头像：主角色 + 3 位成员共 4 个人像
  await expect(page.locator('.tb .ava--group')).toHaveCount(1)
  await expect(page.locator('.tb .ava--group .ava__member')).toHaveCount(4)

  const head = await page.evaluate(() => {
    const p = document.querySelector('.mx-members__pill') as HTMLElement | null
    if (!p) return null
    const r = p.getBoundingClientRect()
    const icon = p.querySelector('svg')
    const cs = getComputedStyle(p)
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      text: p.innerText.trim(),
      faces: p.querySelectorAll('.ava--group .ava__member').length,
      iconW: icon ? Math.round(icon.getBoundingClientRect().width) : 0,
      fontSize: cs.fontSize,
      gap: cs.gap
    }
  })
  expect(head, '成员入口应当已经渲染').not.toBeNull()
  const h0 = head!
  expect(h0.w).toBeGreaterThanOrEqual(44)
  expect(h0.h).toBeGreaterThanOrEqual(44)
  expect(h0.text).toBe('3')
  expect(h0.faces).toBe(0)
  expect(h0.iconW).toBe(15)
  expect(h0.fontSize).toBe('13px')
  expect(h0.gap).toBe('6px')

  // 点开成员弹层
  await pill.click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet.locator('.mx-members__row')).toHaveCount(3)
  await waitSheetRise(page)
  await expect(sheet).toContainText('后端')
  await expect(sheet).toContainText('审查')
  await expect(sheet).toContainText('验收')
  await expect(sheet).toContainText('在等你处理')
  await expect(sheet).toContainText('给手机端补看板 IPC')
  await expect(sheet).toContainText('复测 360 宽')

  const sheetGeom = await page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    if (!d) return null
    const dr = d.getBoundingClientRect()
    const rows = [...d.querySelectorAll('.mx-members__row')].map((r) => {
      const b = r.getBoundingClientRect()
      return {
        text: (r as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
        t: Math.round(b.top),
        b: Math.round(b.bottom),
        h: Math.round(b.height)
      }
    })
    return { modal: d.matches(':modal'), rect: { t: Math.round(dr.top), b: Math.round(dr.bottom) }, rows }
  })
  expect(sheetGeom, '成员弹层应当是原生 dialog').not.toBeNull()
  const s0 = sheetGeom!
  expect(s0.modal).toBe(true)
  expect(s0.rect.t).toBeGreaterThanOrEqual(0)
  expect(s0.rect.b).toBeLessThanOrEqual(844)
  expect(s0.rows).toHaveLength(3)
  expect(s0.rows.every((r) => r.h >= 44 && r.t >= 0 && r.b <= 844)).toBe(true)
  const rowText = s0.rows.map((r) => r.text).join('|')
  expect(rowText).toContain('审查')
  expect(rowText).toContain('在等你处理')
  expect(rowText).toContain('给手机端补看板 IPC')
  expect(rowText).toContain('复测 360 宽')

  // 3 位成员各自进会话：标题栏是成员身份（‹ Deva | 头像 24 + 成员名），没有状态行 / 停靠区 / 弹层
  const targets: [string, string][] = [
    ['后端', '看板查询接口'],
    ['审查', '第一版看完了'],
    ['验收', '复测 360']
  ]
  for (let i = 0; i < targets.length; i++) {
    const [name, snippet] = targets[i]
    if (i > 0) {
      // 回到主对话后重新点开成员入口
      await expect(pill).toBeVisible()
      await pill.click()
      await expect(sheet).toBeVisible()
    }
    await page.locator('dialog.sheet .mx-members__row').filter({ hasText: name }).first().click()
    await expect(page.locator('.mx-memberhead')).toBeVisible()
    await expect(page.locator('.tb__title')).toHaveText(name)

    const back = page.locator('.mx-memberhead .mx-back')
    await expect(back).toContainText('Deva')
    await expect(back).toHaveAttribute('title', '返回 Deva')
    await expect(back).toHaveAttribute('aria-label', '返回 Deva')
    await expect(page.locator('.mx-memberhead .mx-members__sep')).toHaveCount(1)
    const headAva = await page.evaluate(() => Math.round(document.querySelector('.mx-memberhead .ava')?.getBoundingClientRect().width ?? 0))
    expect(headAva).toBe(24)

    await expect(page.locator('.msgs .ga__who').first()).toHaveText(name)
    await expect(page.locator('.msgs')).toContainText(snippet)
    await expect(page.locator('.mx-status')).toHaveCount(0)
    await expect(page.locator('.mx-dock')).toHaveCount(0)
    await expect(page.locator('dialog.sheet')).toHaveCount(0)

    await page.locator('.mx-back').click()
    await expect(page.locator('.tb__title')).toHaveText('主对话')
  }
})

/* ─────────────── G3 ─────────────── */

test('G3 真实 chat.tsx 路径（无 .mx-mock）下停靠区 / 状态行命中 .mx 样式', async ({ page }) => {
  const errors = collectErrors(page)
  await page.goto('/chat-harness.html')
  const dock = page.locator('.mx-dock')
  const status = page.locator('.mx-status')
  await expect(dock).toBeVisible()
  await expect(status).toBeVisible()
  await expect(page.locator('.page--chat')).toBeVisible()

  const g3 = await page.evaluate(() => {
    const root = document.querySelector('.page--chat')
    const d = document.querySelector('.mx-dock')
    const st = document.querySelector('.mx-status')
    const dr = d?.getBoundingClientRect()
    return {
      mockShell: !!document.querySelector('.mx-mock'),
      rootClass: root?.className ?? '',
      dock: d
        ? { display: getComputedStyle(d).display, borderTop: getComputedStyle(d).borderTopWidth, h: Math.round(dr ? dr.height : 0) }
        : null,
      status: st
        ? {
            display: getComputedStyle(st).display,
            paddingLeft: getComputedStyle(st).paddingLeft,
            fontSize: getComputedStyle(st).fontSize,
            text: (st as HTMLElement).innerText.trim()
          }
        : null,
      reqs: document.querySelectorAll('.mx-req').length
    }
  })
  expect(g3.mockShell, '真实路径不该出现 .mx-mock 壳').toBe(false)
  expect(g3.rootClass.split(' ')).toContain('mx')
  expect(g3.dock, '停靠区应当渲染').not.toBeNull()
  expect(g3.dock!.display).toBe('flex')
  expect(g3.dock!.borderTop).toBe('1px')
  expect(g3.dock!.h).toBeGreaterThan(300)
  expect(g3.dock!.h).toBeLessThan(500)
  expect(g3.status, '状态行应当渲染').not.toBeNull()
  expect(g3.status!.display).toBe('flex')
  expect(g3.status!.paddingLeft).toBe('12px')
  expect(g3.status!.fontSize).toBe('12px')
  expect(g3.status!.text).toContain('正在处理')
  expect(g3.reqs).toBeGreaterThanOrEqual(1)
  await expect(page.locator('.mx-req')).toHaveCount(g3.reqs)
  expect(errors).toEqual([])
})

/* ─────────────── I1 ─────────────── */

test('I1 停靠区无极拖拽：上拖 120 停在松手高度、下拖 60 跟着回落，拖到底收起，上拖到顶全屏，全屏下拖 100 停在松手处', async ({ page }) => {
  await openChat(page)
  const d0 = await dockSettled(page, (g) => g.state === 'peek')
  expect(d0.state).toBe('peek')

  // 上拖 120：停在松手处（custom），高度 +120、顶边上移 120、底边不动
  await dragDock(page, -120)
  const d1 = await dockSettled(page, (g) => g.state === 'custom' && near(g.h - d0.h, 120) && near(d0.t - g.t, 120) && near(g.b, d0.b))
  expect(d1.state).toBe('custom')
  expect(Math.abs(d1.h - d0.h - 120)).toBeLessThanOrEqual(18)
  expect(Math.abs(d0.t - d1.t - 120)).toBeLessThanOrEqual(18)
  expect(Math.abs(d1.b - d0.b)).toBeLessThanOrEqual(18)

  // 下拖 60：跟着回落到新的松手高度
  await dragDock(page, 60)
  const d2 = await dockSettled(page, (g) => g.state === 'custom' && near(d1.h - g.h, 60) && near(g.t - d1.t, 60) && near(g.b, d0.b))
  expect(d2.state).toBe('custom')
  expect(Math.abs(d1.h - d2.h - 60)).toBeLessThanOrEqual(18)
  expect(Math.abs(d2.t - d1.t - 60)).toBeLessThanOrEqual(18)
  expect(Math.abs(d2.b - d0.b)).toBeLessThanOrEqual(18)

  // 拖到底：收起（只剩头行）
  await dragDock(page, 300)
  const d3 = await dockSettled(page, (g) => g.state === 'collapsed' && g.h <= 60)
  expect(d3.state).toBe('collapsed')
  expect(d3.h).toBeLessThanOrEqual(60)

  // 右侧图标重新展开：回到收起前的自定义高度
  // 用 tap（真机是触屏）：头行在 pointerdown 就 setPointerCapture，真实鼠标 click 会被浏览器改派给头行本身；
  // 另外拖拽后 300ms 内产品会忽略补发的 click，所以用 toPass 重试，不 sleep
  await expect(async () => {
    await page.locator('.mx-dock__head .mx-iconbtn').tap()
    await expect(page.locator('.mx-dock')).toHaveAttribute('data-state', 'custom', { timeout: 600 })
  }).toPass({ timeout: 8_000 })
  const d4 = await dockSettled(page, (g) => g.state === 'custom' && near(g.h, d2.h))
  expect(d4.state).toBe('custom')
  expect(Math.abs(d4.h - d2.h)).toBeLessThanOrEqual(18)

  // 上拖到顶：全屏（贴顶部安全区，高度铺满视口）
  await dragDock(page, -340)
  const d5 = await dockSettled(page, (g) => g.state === 'full' && g.t === 0 && g.h === 844)
  expect(d5.state).toBe('full')
  expect(d5.t).toBe(0)
  expect(d5.h).toBe(844)

  // 全屏下拖 100：停在松手处，底边仍落在输入框上沿
  await dragDock(page, 100)
  const d6 = await dockSettled(
    page,
    (g) => g.state === 'custom' && near(g.t, 100) && near(g.b, d0.b) && near(g.cmpTop ?? -999, d0.b)
  )
  expect(d6.state).toBe('custom')
  expect(Math.abs(d6.t - 100)).toBeLessThanOrEqual(18)
  expect(Math.abs(d6.b - d0.b)).toBeLessThanOrEqual(18)
  expect(Math.abs((d6.cmpTop ?? -999) - d0.b)).toBeLessThanOrEqual(18)
})

/* ─────────────── I8 ─────────────── */

test('I8 停靠区头行鼠标点击生效；收起态上拖正文随高度渐显；上拖到顶与全屏下拖全程跟手不跳', async ({ page }) => {
  await openChat(page)
  const dock = page.locator('.mx-dock')
  await dockSettled(page, (g) => g.state === 'peek')

  // 1. 鼠标点击（不是 tap）：主区域切档、右侧图标收起 / 展开
  await page.locator('.mx-dock__handle').click()
  await expect(dock).toHaveAttribute('data-state', 'mid')
  await page.locator('.mx-dock__head .mx-iconbtn').click()
  await expect(dock).toHaveAttribute('data-state', 'collapsed')
  await page.locator('.mx-dock__head .mx-iconbtn').click()
  await expect(dock).toHaveAttribute('data-state', 'mid')
  await page.locator('.mx-dock__head .mx-iconbtn').click()
  await expect(dock).toHaveAttribute('data-state', 'collapsed')
  const d0 = await dockSettled(page, (g) => g.state === 'collapsed' && g.h <= 60)

  const headPoint = async (): Promise<{ x: number; y: number }> => {
    const box = await page.locator('.mx-dock__head').boundingBox()
    if (!box) throw new Error('找不到 .mx-dock__head')
    return { x: box.x + box.width / 2, y: box.y + Math.min(24, box.height / 2) }
  }
  const nextFrame = (): Promise<void> =>
    page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())))

  // 2. 从收起态上拖：正文随高度连续露出，不是松手 / 过阈值才突然出现
  const p0 = await headPoint()
  const bodySamples: { hidden: boolean; bodyH: number; dockH: number; cardVisible: number }[] = []
  await page.mouse.move(p0.x, p0.y)
  await page.mouse.down()
  const stepsUp = 60
  for (let i = 1; i <= stepsUp; i++) {
    await page.mouse.move(p0.x, p0.y - i * 4)
    await nextFrame()
    bodySamples.push(
      await page.evaluate(() => {
        const d = document.querySelector('.mx-dock') as HTMLElement | null
        const b = d?.querySelector('.mx-dock__body') as HTMLElement | null
        const card = d?.querySelector('.mx-req') as HTMLElement | null
        const br = b?.getBoundingClientRect()
        const cr = card?.getBoundingClientRect()
        const dr = d?.getBoundingClientRect()
        return {
          hidden: b?.hidden ?? true,
          bodyH: Math.round(br?.height ?? 0),
          dockH: Math.round(dr?.height ?? 0),
          cardVisible: br && cr ? Math.max(0, Math.min(br.bottom, cr.bottom) - Math.max(br.top, cr.top)) : 0
        }
      })
    )
  }
  await page.mouse.up()
  const dOpen = await dockSettled(page, (g) => g.state === 'custom' && g.h > d0.h + 180)
  expect(dOpen.h).toBeGreaterThan(d0.h + 180)
  const visible = bodySamples.filter((s) => s.dockH >= d0.h + 8)
  expect(visible.length).toBeGreaterThan(30)
  expect(visible.every((s) => !s.hidden && s.cardVisible > 0)).toBe(true)
  for (let i = 1; i < visible.length; i++) {
    expect(visible[i].dockH).toBeGreaterThanOrEqual(visible[i - 1].dockH)
    expect(visible[i].cardVisible).toBeGreaterThanOrEqual(visible[i - 1].cardVisible - 1)
  }
  expect(visible[visible.length - 1].cardVisible).toBeGreaterThan(100)

  // 3. 顶部拖拽线性：一路拖过原正文区（旧阈值区）时顶边每帧都跟手，不卡住、不跳
  const topStart = await dockGeom(page)
  if (!topStart) throw new Error('停靠区不在页面上')
  const p1 = await headPoint()
  const topSamples: { t: number; b: number; h: number; cmpTop: number | null }[] = []
  await page.mouse.move(p1.x, p1.y)
  await page.mouse.down()
  const stepsTop = 100
  for (let i = 1; i <= stepsTop; i++) {
    await page.mouse.move(p1.x, p1.y - i * 4)
    await nextFrame()
    if (i >= 2) {
      const g = await dockGeom(page)
      if (!g) throw new Error('停靠区不在页面上')
      topSamples.push({ t: g.t, b: g.b, h: g.h, cmpTop: g.cmpTop })
    }
  }
  await page.mouse.up()
  const dyTop = stepsTop * 4
  topSamples.forEach((s, idx) => {
    const moved = (idx + 2) * 4 // idx 0 对应 i=2（已越过起拖阈值）
    expect(Math.abs(s.t - (topStart.t - moved))).toBeLessThanOrEqual(3)
    expect(Math.abs(s.b - topStart.b)).toBeLessThanOrEqual(2)
    expect(Math.abs(s.h - (topStart.h + moved))).toBeLessThanOrEqual(3)
    expect(Math.abs((s.cmpTop ?? -999) - (topStart.cmpTop ?? -999))).toBeLessThanOrEqual(2)
  })
  const dTop = await dockSettled(
    page,
    (g) => g.state === 'custom' && near(g.t, topStart.t - dyTop) && near(g.b, d0.b)
  )
  expect(Math.abs(dTop.t - (topStart.t - dyTop))).toBeLessThanOrEqual(4)
  expect(Math.abs(dTop.b - d0.b)).toBeLessThanOrEqual(2)

  // 4. 全屏下拖：顶边跟手、松手后顶边不弹高，底边平滑收回输入框上沿
  for (const next of ['peek', 'mid', 'full']) {
    await page.locator('.mx-dock__handle').click()
    await expect(dock).toHaveAttribute('data-state', next)
  }
  await dockSettled(page, (g) => g.state === 'full' && g.t === 0 && g.h === 844)
  const p2 = await headPoint()
  const downSamples: { t: number; b: number }[] = []
  await page.mouse.move(p2.x, p2.y)
  await page.mouse.down()
  const stepsDown = 25
  for (let i = 1; i <= stepsDown; i++) {
    await page.mouse.move(p2.x, p2.y + i * 4)
    await nextFrame()
    if (i >= 2) {
      const g = await dockGeom(page)
      if (!g) throw new Error('停靠区不在页面上')
      downSamples.push({ t: g.t, b: g.b })
    }
  }
  downSamples.forEach((s, idx) => {
    const moved = (idx + 2) * 4
    expect(Math.abs(s.t - moved)).toBeLessThanOrEqual(2)
    expect(s.b).toBe(844)
  })
  await page.evaluate(() => {
    const w = window as unknown as { __dockRelease?: { t: number; b: number }[] }
    const arr: { t: number; b: number }[] = []
    w.__dockRelease = arr
    let n = 0
    const tick = (): void => {
      const r = document.querySelector('.mx-dock')?.getBoundingClientRect()
      if (r) arr.push({ t: Math.round(r.top), b: Math.round(r.bottom) })
      if (++n < 30) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await page.mouse.up()
  await expect
    .poll(async () =>
      page.evaluate(() => (window as unknown as { __dockRelease?: unknown[] }).__dockRelease?.length ?? 0)
    )
    .toBeGreaterThanOrEqual(28)
  const rel = await page.evaluate(
    () => (window as unknown as { __dockRelease?: { t: number; b: number }[] }).__dockRelease ?? []
  )
  expect(rel.every((s) => Math.abs(s.t - 100) <= 2)).toBe(true)
  for (let i = 1; i < rel.length; i++) expect(rel[i].b).toBeLessThanOrEqual(rel[i - 1].b + 1)
  expect(rel[rel.length - 1].b).toBeLessThanOrEqual(788)
  const dFull = await dockSettled(
    page,
    (g) => g.state === 'custom' && near(g.t, 100) && near(g.b, d0.b) && near(g.cmpTop ?? -999, d0.b)
  )
  expect(Math.abs(dFull.t - 100)).toBeLessThanOrEqual(2)
  expect(Math.abs(dFull.b - d0.b)).toBeLessThanOrEqual(2)
  expect(Math.abs((dFull.cmpTop ?? -999) - d0.b)).toBeLessThanOrEqual(2)
})

/* ─────────────── I2 ─────────────── */

test('I2 卡片确认按钮 36px 高、13px 字、11px 圆角、0 14px 内边距；输入框停止按钮保持 36×36 且在输入框内垂直居中', async ({ page }) => {
  await openChat(page)
  await expect(page.locator('.cmp__go')).toBeVisible()
  const btns = page.locator('.mx-req__acts .btn, .mx-batch__foot .btn')
  await expect(btns.first()).toBeVisible()
  expect(await btns.count()).toBeGreaterThanOrEqual(5)

  const btnGeom = await page.evaluate(() => {
    const R = (e: Element) => {
      const r = e.getBoundingClientRect()
      const cs = getComputedStyle(e)
      return {
        txt: ((e as HTMLElement).innerText || e.getAttribute('aria-label') || '').trim().slice(0, 16),
        w: Math.round(r.width),
        h: Math.round(r.height),
        fs: cs.fontSize,
        pad: cs.padding,
        br: cs.borderRadius,
        cy: (r.top + r.bottom) / 2
      }
    }
    const stop = document.querySelector('.cmp__go')
    const box = document.querySelector('.cmp__box')
    const list = [...document.querySelectorAll('.mx-req__acts .btn, .mx-batch__foot .btn')].filter((e) => {
      const r = e.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    const sr = stop?.getBoundingClientRect()
    const br = box?.getBoundingClientRect()
    return {
      stop: stop ? R(stop) : null,
      boxH: br ? Math.round(br.height) : 0,
      stopCenterDelta: sr && br ? Number(((sr.top + sr.bottom) / 2 - (br.top + br.bottom) / 2).toFixed(2)) : null,
      btns: list.map(R)
    }
  })
  expect(btnGeom.stop, '输入框停止按钮应当在页面上').not.toBeNull()
  expect(btnGeom.stop!.w).toBe(36)
  expect(btnGeom.stop!.h).toBe(36)
  expect(Math.abs(btnGeom.stopCenterDelta ?? 99)).toBeLessThanOrEqual(0.5)
  expect(btnGeom.btns.length).toBeGreaterThanOrEqual(5)
  // 每个确认按钮都是 36px 高 / 13px 字 / 11px 圆角 / 0 14px 内边距
  expect(btnGeom.btns.map((b) => `${b.h}|${b.fs}|${b.br}|${b.pad}`)).toEqual(btnGeom.btns.map(() => '36|13px|11px|0px 14px'))
})

/* ─────────────── I3 ─────────────── */

test('I3 首页列表主会话行渲染群组头像（4 人像，与标题栏一致），其他会话保持单头像', async ({ page }) => {
  await fresh(page)
  const rows = page.locator('.page .row')
  await expect(rows.first()).toBeVisible()

  const main = rows.filter({ hasText: '主对话' }).first()
  await expect(main).toBeVisible()
  await expect(main.locator('.ava--group')).toHaveCount(1)
  await expect(main.locator('.ava--group .ava__member')).toHaveCount(4)
  await expect(main.locator('.ava:not(.ava--group)')).toHaveCount(0)

  const others = rows.filter({ hasNotText: '主对话' })
  const otherCount = await others.count()
  expect(otherCount).toBeGreaterThanOrEqual(3)
  await expect(others.locator('.ava--group')).toHaveCount(0)
  await expect(others.locator('.ava:not(.ava--group)')).toHaveCount(otherCount)
})

/* ─────────────── I4 ─────────────── */

test('I4 批量决策卡：行内结论与阶段左右对齐、取代块 warning tint、理由缩进、底栏三按钮与停止按钮同高 36px', async ({ page }) => {
  const errors = collectErrors(page)
  await openChat(page)
  const batch = page.locator('.mx-batch')
  await expect(batch).toBeVisible()
  await batch.scrollIntoViewIfNeeded()

  const footBtns = page.locator('.mx-batch__foot .btn')
  await expect(footBtns).toHaveCount(3)
  await expect(footBtns).toHaveText(['取消全选', '全部否决 (2)', '确认选中 (2)'])
  await expect(page.locator('.mx-batch__rephd')).toContainText('将取代一条已确认决策')
  await expect(page.locator('.mx-batch__reason').first()).toContainText('理由：')
  await expect(batch.locator('.mx-batch__choices label')).toHaveCount(2)

  const i4 = await page.evaluate(() => {
    const b = document.querySelector('.mx-batch')
    if (!b) return null
    const cs = (el: Element | null) => (el ? getComputedStyle(el) : null)
    const footBtns = [...b.querySelectorAll('.mx-batch__foot .btn')].map((x) => {
      const st = getComputedStyle(x)
      const r = x.getBoundingClientRect()
      const icon = x.querySelector('svg')
      return {
        text: (x as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
        w: Math.round(r.width),
        h: Math.round(r.height),
        fontSize: st.fontSize,
        borderRadius: st.borderRadius,
        padL: st.paddingLeft,
        padR: st.paddingRight,
        icon: icon ? Math.round(icon.getBoundingClientRect().width) : 0
      }
    })
    const stop = document.querySelector('.cmp__go')
    const sr = stop?.getBoundingClientRect()
    const row = b.querySelector('.mx-batch__row')
    const pick = row?.querySelector('.mx-batch__pick')
    const concl = row?.querySelector('.mx-batch__concl')
    const stage = row?.querySelector('.mx-batch__stage')
    const rep = b.querySelector('.mx-batch__rep')
    const choices = b.querySelector('.mx-batch__choices')
    const reason = b.querySelector('.mx-batch__reason')
    const cr = concl?.getBoundingClientRect()
    const sgr = stage?.getBoundingClientRect()
    return {
      footBtns,
      stop: sr ? { w: Math.round(sr.width), h: Math.round(sr.height) } : null,
      rowHead: !!row?.querySelector('.mx-batch__head'),
      rowGap: cs(b.querySelector('.mx-batch__list'))?.gap,
      pickWrapsBox: !!pick && !!pick.querySelector('input[type=checkbox]') && (pick.textContent ?? '').trim().length > 0,
      stageRight: cr && sgr ? sgr.right >= cr.right - 1 && sgr.left > cr.left : false,
      repBlock: rep
        ? {
            border: cs(rep)?.borderTopWidth,
            radius: cs(rep)?.borderRadius,
            bg: cs(rep)?.backgroundColor,
            hd: (rep.querySelector('.mx-batch__rephd') as HTMLElement | null)?.innerText.trim() ?? ''
          }
        : null,
      choices: choices ? [...choices.querySelectorAll('label')].map((l) => ({ text: (l as HTMLElement).innerText.trim(), h: Math.round(l.getBoundingClientRect().height) })) : [],
      reasonIndent: reason ? parseFloat(cs(reason)?.paddingLeft || '0') : 0,
      reasonText: (reason as HTMLElement | null)?.innerText.trim() ?? ''
    }
  })
  expect(i4, '批量决策卡应当渲染').not.toBeNull()
  const v = i4!
  expect(v.footBtns).toHaveLength(3)
  expect(v.footBtns.every((x) => x.h === 36 && x.fontSize === '13px' && x.borderRadius === '11px' && x.padL === '14px' && x.padR === '14px')).toBe(true)
  expect(v.footBtns.filter((x) => x.icon > 0).length).toBe(2)
  expect(v.footBtns.filter((x) => x.icon > 0).every((x) => x.icon === 13)).toBe(true)
  const footText = v.footBtns.map((x) => x.text).join('|')
  expect(footText).toContain('取消全选')
  expect(footText).toContain('全部否决 (2)')
  expect(footText).toContain('确认选中 (2)')
  expect(v.stop, '输入框停止按钮应当在页面上').not.toBeNull()
  expect(v.stop!.w).toBe(36)
  expect(v.stop!.h).toBe(36)
  expect(v.rowHead).toBe(true)
  expect(v.rowGap).toBe('normal')
  expect(v.pickWrapsBox).toBe(true)
  expect(v.stageRight).toBe(true)
  expect(v.repBlock, '取代块应当渲染').not.toBeNull()
  expect(v.repBlock!.border).toBe('1px')
  expect(v.repBlock!.hd).toContain('将取代一条已确认决策')
  expect(v.choices).toHaveLength(2)
  expect(v.choices.every((x) => x.h >= 36)).toBe(true)
  expect(v.reasonIndent).toBe(26)
  expect(v.reasonText).toContain('理由：')
  expect(errors).toEqual([])
})

/* ─────────────── I5 ─────────────── */

test('I5 发版检查 / 看板走查 / 每日小结标题栏都是各自的单头像，不出现群组头像与成员入口', async ({ page }) => {
  const errors = collectErrors(page)
  for (const name of ['发版检查', '看板走查', '每日小结']) {
    await fresh(page)
    await page.locator('.page .row').filter({ hasText: name }).first().click()
    await expect(page.locator('.page--chat')).toBeVisible()
    await expect(page.locator('.tb__title')).toHaveText(name)
    await expect(page.locator('.tb .ava--group')).toHaveCount(0)
    await expect(page.locator('.tb .ava:not(.ava--group)')).toHaveCount(1)
    await expect(page.locator('.mx-members__pill')).toHaveCount(0)
  }
  expect(errors).toEqual([])
})

/* ─────────────── I6 ─────────────── */

test('I6 消息流里的看板建卡卡不被消息区的 flex 压扁：停靠区展开 / 收起两态都完整展示，可滚到全文、按钮可点', async ({
  page
}) => {
  const errors = collectErrors(page)
  await openChat(page)

  // 主对话加长到几屏：消息区可滚动，建卡卡在头部上方（不在初始视口里）。
  const geom = () =>
    page.evaluate(() => {
      const msgs = document.querySelector('.msgs') as HTMLElement
      const card = [...document.querySelectorAll('.msgs .mx-req')].pop() as HTMLElement | undefined
      if (!card) return null
      const c = card.getBoundingClientRect()
      const m = msgs.getBoundingClientRect()
      const btn = card.querySelector('.mx-req__acts .btn') as HTMLElement | null
      const hit = btn
        ? document.elementFromPoint(btn.getBoundingClientRect().left + btn.getBoundingClientRect().width / 2, btn.getBoundingClientRect().top + btn.getBoundingClientRect().height / 2)
        : null
      return {
        dock: document.querySelector('.mx-dock')?.getAttribute('data-state') ?? null,
        cardH: Math.round(c.height),
        cardScrollH: card.scrollHeight,
        cardTop: Math.round(c.top),
        cardBottom: Math.round(c.bottom),
        msgsTop: Math.round(m.top),
        msgsBottom: Math.round(m.bottom),
        msgsScrollH: msgs.scrollHeight,
        msgsClientH: msgs.clientHeight,
        btnText: btn?.innerText ?? '',
        btnClickable: !!btn && (hit === btn || !!hit?.closest('.mx-req__acts'))
      }
    })
  const pick = (g: NonNullable<Awaited<ReturnType<typeof geom>>>) => ({
    cardH: g.cardH,
    btnText: g.btnText,
    btnClickable: g.btnClickable
  })

  // 停靠区展开（peek）：卡片不被 flex-shrink 压扁，可滚到完全在视口里，按钮可点。
  await expect(page.locator('.mx-dock')).toHaveAttribute('data-state', 'peek')
  // 压扁时高度只有 2px（卡头 + 类型两行）；完整高度 200 以上，卡内内容没被卡片自身裁掉（scrollHeight 与高度一致，差 2px 是边框）。
  const peekInitial = await geom()
  expect(peekInitial, '消息流里应当有建卡确认卡').not.toBeNull()
  expect(peekInitial!.cardH).toBeGreaterThan(200)
  expect(peekInitial!.cardScrollH).toBeLessThanOrEqual(peekInitial!.cardH)
  expect(peekInitial!.msgsScrollH).toBeGreaterThan(peekInitial!.msgsClientH * 3)

  // 滚到卡片：全文（含「驳回 / 创建并认领」）完整落在消息区视口内，按钮能点。
  await page.locator('.msgs .mx-req').last().scrollIntoViewIfNeeded()
  await expect
    .poll(async () => {
      const g = await geom()
      return !!g && g.cardTop >= g.msgsTop - 1 && g.cardBottom <= g.msgsBottom + 1
    })
    .toBe(true)
  expect(pick((await geom())!)).toEqual({ cardH: peekInitial!.cardH, btnText: '驳回', btnClickable: true })

  // 收起停靠区：消息区变高，卡片仍完整、仍可滚到全文，按钮仍可点。
  await page.locator('.mx-dock__head .mx-iconbtn').click()
  await expect(page.locator('.mx-dock')).toHaveAttribute('data-state', 'collapsed')
  await expect.poll(async () => (await geom())?.msgsClientH ?? 0).toBeGreaterThan(peekInitial!.msgsClientH)
  await page.locator('.msgs .mx-req').last().scrollIntoViewIfNeeded()
  await expect
    .poll(async () => {
      const g = await geom()
      return !!g && g.cardTop >= g.msgsTop - 1 && g.cardBottom <= g.msgsBottom + 1
    })
    .toBe(true)
  const collapsed = await geom()
  expect(pick(collapsed!)).toEqual({ cardH: peekInitial!.cardH, btnText: '驳回', btnClickable: true })
  expect(collapsed!.cardScrollH).toBeLessThanOrEqual(peekInitial!.cardH)

  // 再展开回 peek：仍不压扁。
  await page.locator('.mx-dock__head .mx-iconbtn').click()
  await expect(page.locator('.mx-dock')).toHaveAttribute('data-state', 'peek')
  await expect.poll(async () => (await geom())?.cardH ?? 0).toBe(peekInitial!.cardH)
  expect(errors).toEqual([])
})
