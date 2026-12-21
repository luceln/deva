import { expect, test, type Page } from '@playwright/test'
import type { BoardCard, BoardProject } from '../src/shared/board-protocol'
import type { PlusMemberEntry, PlusProvider, PlusRequest } from '../src/shared/remote-web-plus'
import type { WebServerFrame } from '../src/shared/remote-web'
import { openBoard, openCard, openDrawer, switchProject } from './helpers'

/**
 * 真实连接（`plus-real.ts`）的看板消费层：只读快照 + `plus_act` 写操作。
 *
 * 用 `plus-harness.html` 把真实 `App` 挂在一个只发帧的假 Link 上：`getPlus` 省略，`plus`
 * 必须由 `App.onFrame` 把 `plus_*` 帧喂给 `RealPlusClient` 得到。覆盖：
 *   - 无 `plus_caps` 时二开入口隐藏，收到 `plus_caps` 后入口出现；
 *   - 分块快照按 rev 组装（chunk 没收齐前不落板）；
 *   - delta 按 id 覆盖 / 删除，projects 与 testGate 全量替换；
 *   - 更小 rev 的快照 / delta 被丢弃；
 *   - 真实连接下对话页仍套 `.mx` 但原版布局与停靠区不出现；
 *   - 只读模式写入口置灰 / 隐藏，归档与回收站可看；
 *   - 有 `board-write` 时写入口打开，`plus_act` 成功等 delta 更新、失败 toast 且不改本地。
 */

const HARNESS_URL = '/plus-harness.html'
const NOW = 1_700_000_000_000

const emit = (page: Page, frame: WebServerFrame): Promise<void> =>
  page.evaluate((f) => {
    ;(window as unknown as { __plusHarness: { emit(frame: WebServerFrame): void } }).__plusHarness.emit(
      f as WebServerFrame
    )
  }, frame)

function project(id: string, name: string): BoardProject {
  return { id, name, root: id === 'p1' ? 'E:/deva' : null, createdAt: NOW, updatedAt: NOW }
}

function card(
  id: string,
  seq: number,
  title: string,
  extra: Partial<BoardCard> = {}
): BoardCard {
  return {
    id,
    seq,
    title,
    kind: 'req',
    cardType: 'item',
    column: 'clarify',
    draft: false,
    dragged: false,
    createdAt: NOW,
    updatedAt: NOW,
    enteredColumnAt: NOW,
    projectId: 'p1',
    creator: { id: 'user', name: '我' },
    comments: [],
    decisions: [],
    ...extra
  }
}

const CAPS: WebServerFrame = { t: 'plus_caps', v: 1, features: ['board'] }

async function openHarness(page: Page): Promise<void> {
  await page.goto(HARNESS_URL)
  await expect(page.locator('.ib[aria-label="全部对话"]')).toBeVisible()
}

async function closeDrawer(page: Page): Promise<void> {
  await page.locator('.dim--drawer').click({ position: { x: 380, y: 400 } })
  await expect(page.locator('.drawer')).toHaveCount(0)
}

test('真实连接：没有 plus_caps 时二开入口隐藏，收到 plus_caps 后入口出现', async ({ page }) => {
  await openHarness(page)
  await openDrawer(page)
  await expect(page.locator('.drawer .nav').filter({ hasText: '看板' })).toHaveCount(0)
  await closeDrawer(page)

  // 旧电脑端没有 plus_caps：对话页保持原版（不切 .mx），也不出现停靠区 / 成员入口。
  await page.locator('.row').filter({ hasText: '测试对话' }).click()
  await expect(page.locator('.page--chat')).toBeVisible()
  await expect(page.locator('.page--chat.mx')).toHaveCount(0)
  await expect(page.locator('.mx-dock')).toHaveCount(0)
  await page.locator('.page--chat .ib[aria-label="back"]').click()
  await expect(page.locator('.ib[aria-label="全部对话"]')).toBeVisible()

  // 只有 plus_caps 且声明 board，App 才把 plus 置为真实 PlusSource。
  await emit(page, { t: 'plus_caps', v: 1, features: [] })
  await openDrawer(page)
  await expect(page.locator('.drawer .nav').filter({ hasText: '看板' })).toHaveCount(0)
  await closeDrawer(page)

  await emit(page, CAPS)
  await openDrawer(page)
  await expect(page.locator('.drawer .nav').filter({ hasText: '看板' })).toBeVisible()
})

test('真实连接：分块快照组装、delta 覆盖/删除、rev 乱序丢弃、只读看板与测试门', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS)

  const p1 = project('p1', '真实项目')
  const p2 = project('p2', '第二项目')
  const c1 = card('c1', 1, '一号卡', {
    acceptance: ['验收标准一'],
    features: [{ id: 'f1', text: '功能点一', status: 'done' }],
    testCommand: 'npm test',
    testCheck: {
      command: 'npm test',
      exitCode: 0,
      ok: true,
      at: NOW,
      durationMs: 1200,
      timeoutMs: 120000,
      headSha: 'abc',
      stdoutTail: '',
      stderrTail: ''
    }
  })
  const c2 = card('c2', 2, '二号卡')
  const c3 = card('c3', 3, '第二项目卡', { projectId: 'p2' })
  const closed = card('c-closed', 4, '已结项卡', { closedAt: NOW, projectId: 'p1' })
  const trashed = card('c-trash', 5, '回收站卡', { discardedAt: NOW, projectId: 'p1' })
  const gate = { c1: { headSha: 'abc', rootFound: true } }

  // 先发头帧 + 第二块（故意乱序）：还没收齐，看板不落卡。
  await emit(page, { t: 'plus_board', rev: 1, projects: [p1, p2], total: 5, chunks: 2, testGate: gate })
  await emit(page, { t: 'plus_board_chunk', rev: 1, i: 1, cards: [c3, closed, trashed] })
  await openBoard(page)
  await expect(page.locator('.mx-board')).toBeVisible()
  await expect(page.locator('.mx-card')).toHaveCount(0)

  // 第一块到齐后按 rev 组装整份快照。
  await emit(page, { t: 'plus_board_chunk', rev: 1, i: 0, cards: [c1, c2] })
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡' })).toBeVisible()
  await expect(page.locator('.mx-card').filter({ hasText: '#2 二号卡' })).toBeVisible()
  await expect(page.locator('.mx-card').filter({ hasText: '#3 第二项目卡' })).toHaveCount(0)

  // 只读：新建置灰，卡面没有推进按钮和 ⋯ 菜单。
  await expect(page.locator('.mx-board .ib[aria-label="新建"]')).toBeDisabled()
  await expect(page.locator('.mx-card__more')).toHaveCount(0)
  await expect(page.locator('.mx-card__act')).toHaveCount(0)

  // 项目切换：第二项目只有 #3。
  await switchProject(page, '第二项目')
  await expect(page.locator('.mx-card').filter({ hasText: '#3 第二项目卡' })).toBeVisible()
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡' })).toHaveCount(0)
  await switchProject(page, '真实项目')
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡' })).toBeVisible()

  // 归档 / 回收站列表来自同一份快照；只读下恢复 / 重新打开置灰。
  await page.locator('.mx-board .ib[aria-label="归档"]').click()
  await expect(page.locator('.mx-archive')).toBeVisible()
  await expect(page.locator('.mx-archive').filter({ hasText: '已结项卡' })).toBeVisible()
  await expect(page.locator('.mx-archive button').filter({ hasText: '重新打开' }).first()).toBeDisabled()
  await page.locator('.mx-archive .seg button').filter({ hasText: '回收站' }).click()
  await expect(page.locator('.mx-archive').filter({ hasText: '回收站卡' })).toBeVisible()
  await expect(page.locator('.mx-archive button').filter({ hasText: '恢复' }).first()).toBeDisabled()
  await page.locator('.mx-archive .ib[aria-label="返回"]').click()
  await expect(page.locator('.mx-board')).toBeVisible()

  // 卡详情：验收标准、功能点、测试门都按快照渲染，只读不显示输入框。
  await openCard(page, 1)
  await expect(page.locator('.mx-cardpage')).toContainText('验收标准一')
  await expect(page.locator('.mx-cardpage')).toContainText('功能点一')
  await expect(page.locator('.mx-testzone')).toContainText('测试门通过')
  await expect(page.locator('.mx-cardpage textarea')).toHaveCount(0)
  await page.locator('.mx-cardpage .ib[aria-label="返回"]').click()
  await expect(page.locator('.mx-board')).toBeVisible()

  // delta rev 2：c1 整张覆盖（标题变了），c2 删除，projects / testGate 全量替换。
  const c1Changed = { ...c1, title: '一号卡（改）' }
  await emit(page, {
    t: 'plus_board_delta',
    rev: 2,
    projects: [p1, p2],
    changed: [c1Changed],
    removed: ['c2'],
    testGate: gate
  })
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡（改）' })).toBeVisible()
  await expect(page.locator('.mx-card').filter({ hasText: '#2 二号卡' })).toHaveCount(0)

  // 乱序：更小 rev 的整份快照与 delta 都必须丢弃，不能把 rev 2 的结果盖回去。
  await emit(page, {
    t: 'plus_board',
    rev: 1,
    projects: [p1],
    total: 1,
    chunks: 1,
    testGate: gate
  })
  await emit(page, { t: 'plus_board_chunk', rev: 1, i: 0, cards: [card('c1', 1, '旧标题')] })
  await emit(page, {
    t: 'plus_board_delta',
    rev: 1,
    projects: [p1],
    changed: [card('c1', 1, '更旧的标题')],
    removed: [],
    testGate: gate
  })
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡（改）' })).toBeVisible()
  await expect(page.locator('.mx-card').filter({ hasText: '旧标题' })).toHaveCount(0)

  // testGate 与 card.testCheck 一起喂 evaluateTestGate：HEAD 变了 → 测试门拦住。
  await openCard(page, 1)
  await emit(page, {
    t: 'plus_board_delta',
    rev: 3,
    projects: [p1, p2],
    changed: [],
    removed: [],
    testGate: { c1: { headSha: 'def', rootFound: true } }
  })
  await expect(page.locator('.mx-testzone')).toContainText('HEAD 变了')
})

test('真实连接：对话页套 .mx 后原版布局不被破坏、不出现停靠区 / 状态行', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS)

  await page.locator('.row').filter({ hasText: '测试对话' }).click()
  await expect(page.locator('.page--chat.mx')).toBeVisible()
  await expect(page.locator('.page--chat.mx .tb')).toBeVisible()
  await expect(page.locator('.page--chat.mx .cmp')).toBeVisible()
  await expect(page.locator('.mx-dock')).toHaveCount(0)
  await expect(page.locator('.mx-status')).toHaveCount(0)

  // 无横向溢出；对话页仍占满外壳高度。
  const geom = await page.evaluate(() => {
    const p = document.querySelector('.page--chat')?.getBoundingClientRect()
    const app = document.querySelector('.app')?.getBoundingClientRect()
    return {
      sw: document.documentElement.scrollWidth,
      pageH: p ? Math.round(p.height) : 0,
      appH: app ? Math.round(app.height) : 0
    }
  })
  expect(geom.sw).toBeLessThanOrEqual(390)
  expect(geom.pageH).toBe(geom.appH)
})

const CAPS_WRITE: WebServerFrame = { t: 'plus_caps', v: 1, features: ['board', 'board-write'] }
const CAPS_MEMBERS: WebServerFrame = { t: 'plus_caps', v: 1, features: ['board', 'members'] }
const CAPS_REQUESTS: WebServerFrame = { t: 'plus_caps', v: 1, features: ['board', 'requests'] }
const CAPS_WRITE_REQUESTS: WebServerFrame = {
  t: 'plus_caps',
  v: 1,
  features: ['board', 'board-write', 'requests']
}

function member(id: string, name: string, extra: Partial<PlusMemberEntry> = {}): PlusMemberEntry {
  return {
    id,
    parentSid: 's1',
    parentName: '测试对话',
    name,
    origin: 'created',
    personaId: 'general',
    runtime: { state: 'idle' },
    ...extra
  }
}

type SentMemberSession = { t: 'plus_member_session'; memberId: string; before?: number }

async function sentMemberSessions(page: Page): Promise<SentMemberSession[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentMemberSession[]).filter(
      (f) => f.t === 'plus_member_session'
    )
  )
}

type SentSend = { t: 'send'; sid: string; text: string; cid: string }

async function sentSends(page: Page): Promise<SentSend[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentSend[]).filter((f) => f.t === 'send')
  )
}

async function openHarnessChat(page: Page): Promise<void> {
  await page.locator('.row').filter({ hasText: '测试对话' }).click()
  await expect(page.locator('.page--chat.mx')).toBeVisible()
}

type SentAct = { t: 'plus_act'; rid: string; act: Record<string, unknown> }

async function sentActs(page: Page): Promise<SentAct[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentAct[]).filter(
      (f) => f.t === 'plus_act'
    )
  )
}

async function waitAct(page: Page, count: number): Promise<SentAct[]> {
  await expect.poll(async () => (await sentActs(page)).length).toBe(count)
  return sentActs(page)
}

function writeSnapshot(cards: BoardCard[]): WebServerFrame[] {
  const p1 = project('p1', '真实项目')
  return [
    { t: 'plus_board', rev: 1, projects: [p1], total: cards.length, chunks: 1, testGate: {} },
    { t: 'plus_board_chunk', rev: 1, i: 0, cards }
  ]
}

test('真实连接写操作：plus_act 发出、成功不乐观改本地、收到 delta 才更新并 toast', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE)
  const c1 = card('c1', 1, '一号卡', { acceptance: ['验收标准一'] })
  for (const f of writeSnapshot([c1])) await emit(page, f)
  await openBoard(page)

  // board-write 能力打开写入口：新建可点，卡面出现推进按钮。
  await expect(page.locator('.mx-board .ib[aria-label="新建"]')).toBeEnabled()
  const row = page.locator('.mx-card').filter({ hasText: '#1 一号卡' })
  const actBtn = row.locator('.mx-card__act')
  await expect(actBtn).toContainText('推进到澄清确认')
  await actBtn.click()

  const [sent] = await waitAct(page, 1)
  expect(sent.act).toEqual({ act: 'set-column', id: 'c1', column: 'clarified', dragged: false })

  // 回执成功但 delta 还没到：界面不先改列；成功 toast 按回执出。
  await emit(page, { t: 'plus_act_result', rid: sent.rid, result: { ok: true, card: c1 } })
  await expect(actBtn).toContainText('推进到澄清确认')
  await expect(page.locator('.toast').last()).toContainText('推进到澄清确认')

  // delta 到达后才移动卡。
  const moved = { ...c1, column: 'clarified' as const, dragged: false }
  await emit(page, {
    t: 'plus_board_delta',
    rev: 2,
    projects: [project('p1', '真实项目')],
    changed: [moved],
    removed: [],
    testGate: {}
  })
  await expect(page.locator('.mx-card').filter({ hasText: '#1 一号卡' }).locator('.mx-card__act')).toContainText(
    '推进到方案确认'
  )
})

test('真实连接写操作：门禁拒绝与执行异常都 toast 原文且不改本地', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE)
  const c1 = card('c1', 1, '一号卡')
  const c2 = card('c2', 2, '二号卡')
  for (const f of writeSnapshot([c1, c2])) await emit(page, f)
  await openBoard(page)

  const row1 = page.locator('.mx-card').filter({ hasText: '#1 一号卡' })
  await row1.locator('.mx-card__act').click()
  const [first] = await waitAct(page, 1)
  // 门禁拒绝：没有 message 时用 gates 逐门信息拼 toast，不更新卡。
  await emit(page, {
    t: 'plus_act_result',
    rid: first.rid,
    result: {
      ok: false,
      reason: 'invalid',
      gates: [
        {
          column: 'clarified',
          ok: false,
          evidence: ['待处理的一级评论 1 条'],
          missing: ['还有 1 条待处理的一级评论未解决（c1）']
        }
      ]
    }
  })
  await expect(page.locator('.toast').last()).toContainText('还有 1 条待处理的一级评论未解决')
  await expect(row1.locator('.mx-card__act')).toContainText('推进到澄清确认')

  const row2 = page.locator('.mx-card').filter({ hasText: '#2 二号卡' })
  await row2.locator('.mx-card__act').click()
  const [, second] = await waitAct(page, 2)
  // 电脑端执行抛异常：toast 主进程原文，不更新卡。
  await emit(page, {
    t: 'plus_act_result',
    rid: second.rid,
    result: { ok: false, reason: 'error', message: '电脑端执行失败：磁盘只读' }
  })
  await expect(page.locator('.toast').last()).toContainText('电脑端执行失败：磁盘只读')
  await expect(row2.locator('.mx-card__act')).toContainText('推进到澄清确认')
  expect((await sentActs(page)).length).toBe(2)
})

test('真实连接成员：无 members 能力时成员入口隐藏（会话带成员名单也不渲染）', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS)
  await openHarnessChat(page)
  await expect(page.locator('.mx-members__pill')).toHaveCount(0)

  // 旧电脑端即使误发成员快照，能力未声明也不渲染入口。
  await emit(page, { t: 'plus_members', rev: 1, members: [member('m_backend', '后端')] })
  await expect(page.locator('.mx-members__pill')).toHaveCount(0)
})

test('真实连接成员：入口与弹层、运行态、removed 隐藏、进成员会话取历史并接 live 增量', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MEMBERS)
  await emit(page, {
    t: 'plus_members',
    rev: 1,
    members: [
      member('m_backend', '后端', {
        duty: '接口与主进程',
        task: '给手机端补看板 IPC',
        runtime: { state: 'working', since: NOW - 140_000, task: '给手机端补看板 IPC' }
      }),
      member('m_review', '审查', {
        duty: '独立审查',
        task: '审查界面结构',
        last: { task: '审第 1 版方案', status: 'done', at: NOW - 86_400_000 },
        runtime: { state: 'waiting-user', wait: 'ask', task: '等你确认审查范围' }
      }),
      member('m_verify', '验收', {
        duty: '真机验收',
        last: { task: '复测 360 宽', status: 'failed', at: NOW - 5 * 3_600_000 }
      }),
      member('m_removed', '已移除', { removed: true })
    ]
  })
  await openHarnessChat(page)

  const pill = page.locator('.mx-members__pill')
  await expect(pill).toHaveAttribute('aria-label', '3 位成员')
  await pill.click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet).toContainText('3 位成员')
  await expect(sheet.locator('.mx-members__row')).toHaveCount(3)
  await expect(sheet).toContainText('后端')
  await expect(sheet).toContainText('审查')
  await expect(sheet).toContainText('验收')
  await expect(sheet).not.toContainText('已移除')
  // 运行态：工作中转圈 + 任务，等用户显示「在等你处理」，空闲显示最近一次结果。
  await expect(sheet.locator('.mx-members__now')).toHaveCount(1)
  await expect(sheet).toContainText('给手机端补看板 IPC')
  await expect(sheet).toContainText('在等你处理')
  await expect(sheet).toContainText('等你确认审查范围')
  await expect(sheet).toContainText('复测 360 宽')

  // 进入成员会话：发 plus_member_session，标题栏是成员身份，输入框与主对话共用同一个 Composer。
  await sheet.locator('.mx-members__row').filter({ hasText: '后端' }).click()
  await expect(page.locator('.mx-memberhead')).toBeVisible()
  await expect(page.locator('.tb__title')).toHaveText('后端')
  await expect(page.locator('.mx-memberhead .mx-back')).toHaveAttribute('aria-label', '返回 测试对话')
  await expect(page.locator('.cmp')).toBeVisible()
  await expect(page.locator('.mx-wait')).toHaveCount(0)
  await expect.poll(async () => (await sentMemberSessions(page)).length).toBe(1)
  expect((await sentMemberSessions(page))[0]).toEqual({ t: 'plus_member_session', memberId: 'm_backend' })

  // 最新一页历史到达后显示。
  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    messages: [{ id: '0', role: 'assistant', parts: [{ k: 'text', text: '看板查询接口已经整理完。' }] }],
    start: 0,
    end: 1,
    total: 1
  })
  await expect(page.locator('.msgs')).toContainText('看板查询接口已经整理完')

  // live:true 进行中这一轮接到当前流（保留已有消息，接上新的一段）。
  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    live: true,
    messages: [
      { id: '1', role: 'user', text: '继续补上成员入口' },
      { id: '2', role: 'assistant', parts: [{ k: 'text', text: '成员入口已经接好。' }] }
    ],
    start: 1,
    end: 3,
    total: 3
  })
  await expect(page.locator('.msgs')).toContainText('看板查询接口已经整理完')
  await expect(page.locator('.msgs')).toContainText('继续补上成员入口')
  await expect(page.locator('.msgs')).toContainText('成员入口已经接好')

  // 接不上的 live（start 超过已有 total）丢掉，不拿它整段替换。
  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    live: true,
    messages: [{ id: '9', role: 'assistant', parts: [{ k: 'text', text: '不该出现的 live 段' }] }],
    start: 10,
    end: 11,
    total: 11
  })
  await expect(page.locator('.msgs')).not.toContainText('不该出现的 live 段')

  // 在成员会话里发消息：走同一个 send 帧（sid 是成员 id），先出乐观气泡，历史里对上后换成记录里那条（不重复）。
  await page.locator('.cmp textarea').fill('看板 IPC 的字段清单发我一份')
  await page.locator('.cmp__go').click()
  await expect.poll(async () => (await sentSends(page)).length).toBe(1)
  expect(await sentSends(page)).toMatchObject([{ t: 'send', sid: 'm_backend', text: '看板 IPC 的字段清单发我一份' }])
  await expect(page.locator('.msgs .u-wrap.is-out')).toHaveCount(1)
  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    live: true,
    messages: [{ id: '3', role: 'user', text: '看板 IPC 的字段清单发我一份' }],
    start: 3,
    end: 4,
    total: 4
  })
  await expect(page.locator('.msgs .u-wrap.is-out')).toHaveCount(0)
  await expect(page.locator('.msgs .u').filter({ hasText: '看板 IPC 的字段清单发我一份' })).toHaveCount(1)

  // 返回主会话，成员入口还在。
  await page.locator('.mx-memberhead .mx-back').click()
  await expect(page.locator('.tb__title')).toHaveText('测试对话')
  await expect(page.locator('.mx-members__pill')).toHaveAttribute('aria-label', '3 位成员')

  // 在等你处理的成员：输入框仍在，上方一行拦发提示，发送键置灰、按 Enter 也不发。
  await page.locator('.mx-members__pill').click()
  await page.locator('.mx-members__row').filter({ hasText: '审查' }).click()
  await expect(page.locator('.mx-wait')).toHaveText('成员正在等你处理，请回主对话的卡片答复。')
  await page.locator('.cmp textarea').fill('先按你说的改对比度')
  await expect(page.locator('.cmp__go')).toBeDisabled()
  await page.locator('.cmp textarea').press('Enter')
  await expect.poll(async () => (await sentSends(page)).length).toBe(1)

  // 已移除的成员：会话还在，输入框隐藏、只剩只读历史。
  await emit(page, { t: 'plus_members_delta', rev: 2, changed: [member('m_review', '审查', { removed: true })], gone: [] })
  await expect(page.locator('.mx-memberhead')).toBeVisible()
  await expect(page.locator('.mx-wait')).toHaveCount(0)
  await expect(page.locator('.cmp')).toHaveCount(0)
})

test('真实连接成员：delta 整项覆盖与 removed 隐藏、gone 移出、rev 乱序丢弃', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MEMBERS)
  const base = [
    member('m_backend', '后端'),
    member('m_review', '审查'),
    member('m_verify', '验收')
  ]
  await emit(page, { t: 'plus_members', rev: 1, members: base })
  await openHarnessChat(page)

  const pill = page.locator('.mx-members__pill')
  await expect(pill).toHaveAttribute('aria-label', '3 位成员')
  await pill.click()
  const sheet = page.locator('dialog.sheet')
  await expect(sheet.locator('.mx-members__row')).toHaveCount(3)

  // rev 2：审查被移除（removed:true 仍在名单里但不进入口），验收进入工作中。
  await emit(page, {
    t: 'plus_members_delta',
    rev: 2,
    changed: [
      member('m_review', '审查', { removed: true }),
      member('m_verify', '验收', { runtime: { state: 'working', since: NOW - 1000, task: '复测中' } })
    ],
    gone: []
  })
  await expect(pill).toHaveAttribute('aria-label', '2 位成员')
  await expect(sheet.locator('.mx-members__row')).toHaveCount(2)
  await expect(sheet).not.toContainText('审查')
  await expect(sheet).toContainText('复测中')
  await expect(sheet.locator('.mx-members__now')).toHaveCount(1)

  // 乱序：更小的 rev 快照 / delta 都不能把 rev 2 的状态盖回去。
  await emit(page, { t: 'plus_members', rev: 1, members: base })
  await emit(page, {
    t: 'plus_members_delta',
    rev: 1,
    changed: [member('m_review', '审查'), member('m_backend', '后端')],
    gone: []
  })
  await expect(pill).toHaveAttribute('aria-label', '2 位成员')
  await expect(sheet.locator('.mx-members__row')).toHaveCount(2)

  // rev 3：gone 整项移除；验收还在，点进去后主对话被删（gone）就退回主会话。
  await emit(page, { t: 'plus_members_delta', rev: 3, changed: [], gone: ['m_backend'] })
  await expect(pill).toHaveAttribute('aria-label', '1 位成员')
  await expect(sheet.locator('.mx-members__row')).toHaveCount(1)
  await expect(sheet).toContainText('验收')
  await sheet.locator('.mx-members__row').filter({ hasText: '验收' }).click()
  await expect(page.locator('.mx-memberhead')).toBeVisible()
  await expect.poll(async () => (await sentMemberSessions(page)).length).toBe(1)
  await emit(page, { t: 'plus_members_delta', rev: 4, changed: [], gone: ['m_verify'] })
  await expect(page.locator('.tb__title')).toHaveText('测试对话')
  await expect(page.locator('.mx-members__pill')).toHaveCount(0)
})

test('真实连接成员：成员会话往前翻页发 plus_member_session before 并拼到前面', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MEMBERS)
  await emit(page, { t: 'plus_members', rev: 1, members: [member('m_backend', '后端')] })
  await openHarnessChat(page)
  await page.locator('.mx-members__pill').click()
  await page.locator('dialog.sheet .mx-members__row').filter({ hasText: '后端' }).click()
  await expect(page.locator('.mx-memberhead')).toBeVisible()
  await expect.poll(async () => (await sentMemberSessions(page)).length).toBe(1)

  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    messages: [{ id: '40', role: 'assistant', parts: [{ k: 'text', text: '较新的一页消息' }] }],
    start: 40,
    end: 80,
    total: 80
  })
  await expect(page.locator('.msgs')).toContainText('较新的一页消息')

  // 滚到顶部：发 before=40 拉更早一页。
  await page.evaluate(() => {
    const el = document.querySelector('.msgs')
    if (el) {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    }
  })
  await expect.poll(async () => (await sentMemberSessions(page)).length).toBe(2)
  expect((await sentMemberSessions(page))[1]).toEqual({
    t: 'plus_member_session',
    memberId: 'm_backend',
    before: 40
  })

  await emit(page, {
    t: 'plus_member_history',
    memberId: 'm_backend',
    messages: [{ id: '0', role: 'assistant', parts: [{ k: 'text', text: '更早的一页消息' }] }],
    start: 0,
    end: 40,
    total: 80
  })
  await expect(page.locator('.msgs')).toContainText('更早的一页消息')
  await expect(page.locator('.msgs')).toContainText('较新的一页消息')
})

/* ─────────────── 真实连接：待确认请求与结项 ─────────────── */

type SentResolve = {
  t: 'plus_resolve_req'
  rid: string
  sid: string
  reqId: string
  choice: string
  payload?: Record<string, unknown>
}
type SentLaunch = { t: 'plus_closeout_launch'; rid: string; cardId: string }

async function sentResolves(page: Page): Promise<SentResolve[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentResolve[]).filter(
      (f) => f.t === 'plus_resolve_req'
    )
  )
}

async function waitResolve(page: Page, count: number): Promise<SentResolve[]> {
  await expect.poll(async () => (await sentResolves(page)).length).toBe(count)
  return sentResolves(page)
}

async function sentLaunches(page: Page): Promise<SentLaunch[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentLaunch[]).filter(
      (f) => f.t === 'plus_closeout_launch'
    )
  )
}

async function waitLaunch(page: Page, count: number): Promise<SentLaunch[]> {
  await expect.poll(async () => (await sentLaunches(page)).length).toBe(count)
  return sentLaunches(page)
}

async function sentHistories(page: Page): Promise<Array<{ t: 'history'; sid: string }>> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as Array<{ t: string }>).filter(
      (f) => f.t === 'history'
    ) as Array<{ t: 'history'; sid: string }>
  )
}

function req(sid: string, block: PlusRequest['block']): PlusRequest {
  return { sid, block }
}

function sampleRequests(): PlusRequest[] {
  return [
    req('s1', {
      kind: 'reqcard',
      id: 'rb1',
      title: '建卡卡标题',
      desc: '建卡卡正文',
      cardKind: 'req',
      sessionTitle: '测试对话'
    }),
    req('s1', {
      kind: 'reqdraft',
      id: 'rc1',
      seq: 101,
      title: '调研来源优先级与知识库接入',
      columnLabel: '待澄清',
      sessionTitle: '测试对话'
    }),
    req('s1', {
      kind: 'reqdecision',
      id: 'd1',
      conclusion: '归类详情只保留工作项与概览',
      reason: '电脑端归类详情没有提交页签',
      stage: 'semantic',
      seq: 99,
      cardTitle: '看板需求'
    }),
    req('s1', {
      kind: 'reqdecision',
      id: 'd2',
      conclusion: '二开样式全部挂在 .mx 根类下',
      reason: '原版 mobile.css 不动',
      stage: 'detail',
      seq: 99,
      cardTitle: '看板需求',
      replaces: {
        id: 'd0',
        status: 'confirmed',
        conclusion: '停靠区只做点按切换',
        reason: '触屏拖拽与滚动冲突'
      }
    }),
    req('s1', {
      kind: 'reqadvance',
      id: 'rf1',
      cardId: 'c1',
      seq: 99,
      title: '推进卡标题',
      from: 'planned',
      to: 'building',
      basis: '方案结构已完成，可以进入实现',
      gates: [{ column: 'building', ok: true, evidence: ['界面结构已确认'], missing: [] }],
      targets: []
    }),
    req('s1', {
      kind: 'reqcloseout',
      id: 'rg1',
      cardId: 'c1',
      seq: 98,
      title: '结项卡标题',
      groups: {
        stable1: ['稳定结论'],
        stable2: ['值得沉淀的做法'],
        improve1: ['下次该照做的'],
        improve2: ['下次该避免的']
      }
    }),
    req('s1', {
      kind: 'reqknowledge',
      id: 'h1',
      title: '知识条目：停靠区只留待确认',
      body: '知识正文内容',
      tags: ['手机端', '停靠区'],
      source: { kind: 'closeout-stable', cardId: 'c1', seq: 99 },
      dupOf: { id: 'k0', title: '旧知识' },
      itemId: 'k0',
      supersedes: 'k-old'
    }),
    req('s1', {
      kind: 'reqresearch',
      id: 'ri1',
      query: '调研 React 19 状态管理',
      found: '本地查到 useSyncExternalStore',
      gaps: ['缺官方迁移指南'],
      queries: ['React 19 useSyncExternalStore'],
      maxRounds: 2
    })
  ]
}

test('真实连接请求：无 requests 能力时停靠区与内联请求卡都不显示', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE)
  await openHarnessChat(page)

  // 电脑端即使误发请求快照 / 增量，能力未声明也不渲染。
  await emit(page, { t: 'plus_requests', rev: 1, requests: sampleRequests() })
  await expect(page.locator('.mx-dock')).toHaveCount(0)
  await expect(page.locator('.msgs .mx-req')).toHaveCount(0)
  await emit(page, { t: 'plus_requests_delta', rev: 2, changed: [], removed: ['h1'] })
  await expect(page.locator('.mx-dock')).toHaveCount(0)

  // 有 board-write 但没有 requests：看板卡菜单也不出现「结项」入口。
  await page.locator('.page--chat .ib[aria-label="back"]').click()
  const c1 = card('c1', 1, '无能力卡', { column: 'building' })
  for (const frame of writeSnapshot([c1])) await emit(page, frame)
  await openBoard(page)
  await page.locator('.mx-card').filter({ hasText: '#1 无能力卡' }).locator('.mx-card__more').click()
  await expect(page.locator('dialog.sheet .mx-menu__btn').filter({ hasText: '结项' })).toHaveCount(0)
})

test('真实连接请求：快照渲染 B/C/D 批量/F/G/H/I，增量覆盖与删除，rev 乱序丢弃', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_REQUESTS)
  const requests = sampleRequests()
  await emit(page, { t: 'plus_requests', rev: 1, requests })
  await openHarnessChat(page)

  // B 建卡卡在消息流里；其余七项进停靠区（D×2 合成批量卡）。
  await expect(page.locator('.msgs .mx-req').filter({ hasText: '建卡卡标题' })).toBeVisible()
  await expect(page.locator('.msgs .mx-req')).toContainText('建卡卡正文')
  await expect(page.locator('.mx-dock')).toBeVisible()
  await expect(page.locator('.mx-dock .mx-req:not(.mx-batch)')).toHaveCount(5)
  await expect(page.locator('.mx-dock .mx-batch')).toHaveCount(1)

  const c = page.locator('.mx-dock .mx-req').filter({ hasText: '调研来源优先级与知识库接入' })
  await expect(c).toContainText('草稿转正 · 待澄清')
  await expect(c).toContainText('确认转正')
  await expect(c).toContainText('驳回')

  const batch = page.locator('.mx-batch')
  await expect(batch).toContainText('决策候选 2 条待确认')
  await expect(batch.locator('.mx-batch__row')).toHaveCount(2)
  await expect(batch).toContainText('归类详情只保留工作项与概览')
  await expect(batch).toContainText('停靠区只做点按切换')

  const f = page.locator('.mx-dock .mx-req').filter({ hasText: '推进卡标题' })
  for (const s of ['推进 · 方案确认 → 实现中', '推进门', '已满足', '界面结构已确认', '确认推进', '先不动']) {
    await expect(f).toContainText(s)
  }

  const g = page.locator('.mx-dock .mx-req').filter({ hasText: '结项卡标题' })
  for (const s of ['结项提议', '稳定结论', '值得沉淀的做法', '下次该照做的', '下次该避免的', '确认入库', '取消']) {
    await expect(g).toContainText(s)
  }

  const h = page.locator('.mx-dock .mx-req').filter({ hasText: '知识条目：停靠区只留待确认' })
  for (const s of [
    '知识入库',
    '更新已有条目',
    '知识正文内容',
    '手机端',
    '停靠区',
    '结项结论（#99）',
    '知识库里已有「旧知识」（k0）',
    '入库后取代旧条目 k-old',
    '确认入库',
    '取消'
  ]) {
    await expect(h).toContainText(s)
  }

  const i = page.locator('.mx-dock .mx-req').filter({ hasText: '调研 React 19 状态管理' })
  for (const s of [
    '联网调研',
    '本地查到 useSyncExternalStore',
    '缺官方迁移指南',
    'React 19 useSyncExternalStore',
    '2 轮',
    '同意联网',
    '取消'
  ]) {
    await expect(i).toContainText(s)
  }

  // rev 2：H 更新、C 移除；新内容立即反映。
  const hChanged = {
    ...requests.find((r) => r.block.id === 'h1')!,
    block: {
      ...(requests.find((r) => r.block.id === 'h1')!.block as Extract<PlusRequest['block'], { kind: 'reqknowledge' }>),
      title: '知识条目：更新后的标题',
      body: '更新后的知识正文'
    }
  }
  const iChanged = {
    ...requests.find((r) => r.block.id === 'ri1')!,
    block: {
      ...(requests.find((r) => r.block.id === 'ri1')!.block as Extract<PlusRequest['block'], { kind: 'reqresearch' }>),
      found: '本地新增查到 use() 钩子'
    }
  }
  await emit(page, { t: 'plus_requests_delta', rev: 2, changed: [hChanged, iChanged], removed: ['rc1'] })
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '调研来源优先级与知识库接入' })).toHaveCount(0)
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '知识条目：更新后的标题' })).toContainText(
    '更新后的知识正文'
  )
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '调研 React 19 状态管理' })).toContainText(
    '本地新增查到 use() 钩子'
  )
  await expect(page.locator('.mx-dock .mx-req:not(.mx-batch)')).toHaveCount(4)

  // 乱序：更小的 rev 快照与增量都不能把 rev 2 盖回去。
  await emit(page, { t: 'plus_requests', rev: 1, requests })
  await emit(page, { t: 'plus_requests_delta', rev: 1, changed: [], removed: ['h1', 'ri1'] })
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '知识条目：更新后的标题' })).toHaveCount(1)
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '调研 React 19 状态管理' })).toHaveCount(1)
  await expect(page.locator('.mx-dock .mx-req').filter({ hasText: '调研来源优先级与知识库接入' })).toHaveCount(0)
})

test('真实连接请求：确认/驳回/暂缓处置发 plus_resolve_req，批量决策逐条发出', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_REQUESTS)
  const requests = sampleRequests().filter((r) => r.block.kind !== 'reqcard' && r.block.kind !== 'reqdraft')
  await emit(page, { t: 'plus_requests', rev: 1, requests })
  await openHarnessChat(page)

  // F 先不动 → hold；成功后由 delta 移除。
  const f = page.locator('.mx-dock .mx-req').filter({ hasText: '推进卡标题' })
  await f.locator('button').filter({ hasText: '先不动' }).click()
  let resolves = await waitResolve(page, 1)
  expect(resolves[0]).toMatchObject({ sid: 's1', reqId: 'rf1', choice: 'hold' })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[0].rid, result: { ok: true, status: 'held' } })
  await emit(page, { t: 'plus_requests_delta', rev: 2, changed: [], removed: ['rf1'] })
  await expect(f).toHaveCount(0)

  // H 确认入库 → accept；成功 toast。
  const h = page.locator('.mx-dock .mx-req').filter({ hasText: '知识条目：停靠区只留待确认' })
  await h.locator('button').filter({ hasText: '确认入库' }).click()
  resolves = await waitResolve(page, 2)
  expect(resolves[1]).toMatchObject({ sid: 's1', reqId: 'h1', choice: 'accept' })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[1].rid, result: { ok: true, status: 'accepted' } })
  await emit(page, { t: 'plus_requests_delta', rev: 3, changed: [], removed: ['h1'] })
  await expect(h).toHaveCount(0)
  await expect(page.locator('.toast').last()).toContainText('已写入知识库')

  // I 取消 → reject。
  const i = page.locator('.mx-dock .mx-req').filter({ hasText: '调研 React 19 状态管理' })
  await i.locator('button').filter({ hasText: '取消' }).click()
  resolves = await waitResolve(page, 3)
  expect(resolves[2]).toMatchObject({ sid: 's1', reqId: 'ri1', choice: 'reject' })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[2].rid, result: { ok: true, status: 'rejected' } })
  await emit(page, { t: 'plus_requests_delta', rev: 4, changed: [], removed: ['ri1'] })
  await expect(i).toHaveCount(0)

  // G 确认入库 → accept，payload 带四组终稿；成功 toast。
  const g = page.locator('.mx-dock .mx-req').filter({ hasText: '结项卡标题' })
  await g.locator('button').filter({ hasText: '确认入库' }).click()
  resolves = await waitResolve(page, 4)
  expect(resolves[3]).toMatchObject({ sid: 's1', reqId: 'rg1', choice: 'accept' })
  expect(resolves[3].payload).toEqual({
    groups: {
      stable1: ['稳定结论'],
      stable2: ['值得沉淀的做法'],
      improve1: ['下次该照做的'],
      improve2: ['下次该避免的']
    }
  })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[3].rid, result: { ok: true, status: 'accepted' } })
  await emit(page, { t: 'plus_requests_delta', rev: 5, changed: [], removed: ['rg1'] })
  await expect(g).toHaveCount(0)
  await expect(page.locator('.toast').last()).toContainText('已结项')

  // 批量决策：确认选中 → 两条依次 accept（批量卡逐条等回执，第一条成功后发第二条）。
  const batch = page.locator('.mx-batch')
  await batch.locator('.mx-batch__foot button').filter({ hasText: '确认选中' }).click()
  resolves = await waitResolve(page, 5)
  expect(resolves[4]).toMatchObject({ sid: 's1', reqId: 'd1', choice: 'accept' })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[4].rid, result: { ok: true, status: 'accepted' } })
  resolves = await waitResolve(page, 6)
  expect(resolves[5]).toMatchObject({ sid: 's1', reqId: 'd2', choice: 'accept' })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[5].rid, result: { ok: true, status: 'accepted' } })
  await emit(page, { t: 'plus_requests_delta', rev: 6, changed: [], removed: ['d1', 'd2'] })
  await expect(page.locator('.mx-batch')).toHaveCount(0)
})

test('真实连接请求：单条 D 驳回带理由；失败 toast 电脑端原文与错误码兜底，卡不消失', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_REQUESTS)
  const d = req('s1', {
    kind: 'reqdecision',
    id: 'd1',
    conclusion: '单条决策结论',
    reason: '单条决策理由',
    stage: 'scope',
    seq: 99,
    cardTitle: '单条决策卡'
  })
  const h = req('s1', {
    kind: 'reqknowledge',
    id: 'h1',
    title: '知识条目：失败反例',
    body: '知识正文',
    tags: [],
    source: { kind: 'manual' }
  })
  const f = req('s1', {
    kind: 'reqadvance',
    id: 'rf1',
    cardId: 'c1',
    seq: 99,
    title: '失败推进卡',
    from: 'clarified',
    to: 'planned',
    basis: '可以推进',
    gates: [{ column: 'planned', ok: true, evidence: ['方案决策已确认'], missing: [] }],
    targets: []
  })
  await emit(page, { t: 'plus_requests', rev: 1, requests: [d, h, f] })
  await openHarnessChat(page)

  // 单条 D：否掉 → 填理由 → 确认驳回，payload 带 rejectReason。
  const dc = page.locator('.mx-dock .mx-req').filter({ hasText: '单条决策卡' })
  await dc.locator('button').filter({ hasText: '否掉' }).click()
  const input = dc.locator('input.mx-input')
  await expect(input).toBeVisible()
  await input.fill('这条不采纳')
  await dc.locator('button').filter({ hasText: '确认驳回' }).click()
  let resolves = await waitResolve(page, 1)
  expect(resolves[0]).toMatchObject({ sid: 's1', reqId: 'd1', choice: 'reject', payload: { rejectReason: '这条不采纳' } })
  await emit(page, { t: 'plus_resolve_req_result', rid: resolves[0].rid, result: { ok: true, status: 'rejected' } })
  await emit(page, { t: 'plus_requests_delta', rev: 2, changed: [], removed: ['d1'] })
  await expect(dc).toHaveCount(0)

  // 失败反例 1：电脑端给 message → 原样 toast，卡还在、内联显示原因。
  const hc = page.locator('.mx-dock .mx-req').filter({ hasText: '知识条目：失败反例' })
  await hc.locator('button').filter({ hasText: '确认入库' }).click()
  resolves = await waitResolve(page, 2)
  await emit(page, {
    t: 'plus_resolve_req_result',
    rid: resolves[1].rid,
    result: { ok: false, error: 'stale', message: '这条知识在你确认前已被改动，未写入' }
  })
  await expect(page.locator('.toast').last()).toContainText('这条知识在你确认前已被改动，未写入')
  await expect(hc).toHaveCount(1)
  await expect(hc).toContainText('这条知识在你确认前已被改动，未写入')

  // 失败反例 2：电脑端没给 message → 按错误码显示本地文案。
  const fc = page.locator('.mx-dock .mx-req').filter({ hasText: '失败推进卡' })
  await fc.locator('button').filter({ hasText: '确认推进' }).click()
  resolves = await waitResolve(page, 3)
  await emit(page, {
    t: 'plus_resolve_req_result',
    rid: resolves[2].rid,
    result: { ok: false, error: 'locked' }
  })
  await expect(page.locator('.toast').last()).toContainText('这轮对话正在压缩或回滚')
  await expect(fc).toHaveCount(1)
  await expect(fc).toContainText('这轮对话正在压缩或回滚')
})

test('真实连接结项：plus_closeout_launch 失败 toast 原文、成功切到返回的 sessionId 会话', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE_REQUESTS)
  const c1 = card('c1', 1, '一号卡', { column: 'building' })
  for (const frame of writeSnapshot([c1])) await emit(page, frame)
  await openBoard(page)

  const openCloseoutMenu = async (): Promise<void> => {
    const row = page.locator('.mx-card').filter({ hasText: '#1 一号卡' })
    await row.locator('.mx-card__more').click()
    await page.locator('dialog.sheet .mx-menu__btn').filter({ hasText: '结项' }).click()
  }

  await openCloseoutMenu()
  let launches = await waitLaunch(page, 1)
  expect(launches[0]).toMatchObject({ cardId: 'c1' })
  await emit(page, {
    t: 'plus_closeout_launch_result',
    rid: launches[0].rid,
    result: { ok: false, reason: 'not-building', message: '只能在「实现中」结项，这张卡当前不在实现中' }
  })
  await expect(page.locator('.toast').last()).toContainText('只能在「实现中」结项')
  await expect(page.locator('.mx-board')).toBeVisible()

  // 成功：回执带新会话 id，切到该会话并拉历史。
  await openCloseoutMenu()
  launches = await waitLaunch(page, 2)
  await emit(page, {
    t: 'session',
    s: {
      id: 's2',
      title: '结项 #1 一号卡',
      personaId: 'general',
      createdAt: NOW,
      updatedAt: NOW,
      preview: '',
      busy: false,
      waiting: false,
      kind: 'chat',
      members: []
    }
  })
  await emit(page, {
    t: 'plus_closeout_launch_result',
    rid: launches[1].rid,
    result: { ok: true, sessionId: 's2', created: true }
  })
  await expect(page.locator('.page--chat.mx')).toBeVisible()
  await expect(page.locator('.tb__title')).toHaveText('结项 #1 一号卡')
  await expect.poll(async () => (await sentHistories(page)).some((h) => h.sid === 's2')).toBe(true)

  // 返回看板再发起：没给 message 的 no-model 用本地提示兜底。
  await page.locator('.page--chat .ib[aria-label="back"]').click()
  await expect(page.locator('.mx-board')).toBeVisible()
  await openCloseoutMenu()
  launches = await waitLaunch(page, 3)
  await emit(page, {
    t: 'plus_closeout_launch_result',
    rid: launches[2].rid,
    result: { ok: false, reason: 'no-model' }
  })
  await expect(page.locator('.toast').last()).toContainText('还没有可用的模型')
  await expect(page.locator('.mx-board')).toBeVisible()
})

/* ─────────────── 真实连接：模型设置与密钥 ─────────────── */

type SentModelsAct = { t: 'plus_models_act'; rid: string; act: Record<string, unknown> }

async function sentModelActs(page: Page): Promise<SentModelsAct[]> {
  return page.evaluate(() =>
    ((window as unknown as { __plusHarness: { sent: unknown[] } }).__plusHarness.sent as SentModelsAct[]).filter(
      (f) => f.t === 'plus_models_act'
    )
  )
}

async function waitModelAct(page: Page, count: number): Promise<SentModelsAct[]> {
  await expect.poll(async () => (await sentModelActs(page)).length).toBe(count)
  return sentModelActs(page)
}

async function openRealSettings(page: Page): Promise<void> {
  await openDrawer(page)
  await page.locator('.drawer .nav').filter({ hasText: '设置' }).click()
  await expect(page.locator('.scroll.set')).toBeVisible()
}

async function openRealModelSettings(page: Page): Promise<void> {
  await openRealSettings(page)
  await page.locator('.set .cell').filter({ hasText: '模型设置' }).click()
  await expect(page.locator('.mx-settings')).toBeVisible()
}

function wireProvider(id: string, name: string, extra: Partial<PlusProvider> = {}): PlusProvider {
  return {
    id,
    name,
    kind: 'official',
    purpose: 'llm',
    adapter: 'openai',
    apiHost: 'https://api.openai.com/v1',
    accent: '#10a37f',
    enabled: true,
    hasKey: true,
    models: [],
    ...extra
  }
}

function modelsSnapshot(rev: number, providers: PlusProvider[]): WebServerFrame {
  return {
    t: 'plus_models',
    rev,
    providers,
    activeModelId: 'p_openai:gpt-4o',
    activeEffort: 'default',
    secretsAvailable: true
  }
}

function modelsDelta(
  rev: number,
  changed: PlusProvider[],
  removed: string[],
  extra: { secretsAvailable?: boolean } = {}
): WebServerFrame {
  return {
    t: 'plus_models_delta',
    rev,
    changed,
    removed,
    activeModelId: 'p_openai:gpt-4o',
    activeEffort: 'default',
    secretsAvailable: extra.secretsAvailable ?? true
  }
}

const CAPS_MODELS: WebServerFrame = { t: 'plus_caps', v: 1, features: ['board', 'models'] }

const P_OPENAI = wireProvider('p_openai', 'OpenAI', {
  models: [
    { id: 'gpt-4o', name: 'GPT-4o', enabled: true, contextWindow: 128000, maxOutput: 16384 },
    { id: 'gpt-4o-mini', name: 'GPT-4o mini', enabled: true }
  ]
})
const P_CUSTOM = wireProvider('p_custom', '我的中转', {
  kind: 'custom',
  adapter: 'openai',
  apiHost: 'https://relay.example/v1',
  accent: '#8a8a94',
  enabled: false,
  hasKey: false,
  models: []
})

test('真实连接模型设置：无 models 能力时入口隐藏，声明后出现并渲染快照', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE)
  await openRealSettings(page)
  await expect(page.locator('.set .cell').filter({ hasText: '模型设置' })).toHaveCount(0)

  // 电脑端即使误发 plus_models，能力未声明也不建源、不出现入口。
  await emit(page, modelsSnapshot(1, [P_OPENAI, P_CUSTOM]))
  await expect(page.locator('.set .cell').filter({ hasText: '模型设置' })).toHaveCount(0)

  // 声明 models 后入口出现；再发快照渲染列表。
  await emit(page, CAPS_MODELS)
  await expect(page.locator('.set .cell').filter({ hasText: '模型设置' })).toBeVisible()
  await emit(page, modelsSnapshot(1, [P_OPENAI, P_CUSTOM]))
  await page.locator('.set .cell').filter({ hasText: '模型设置' }).click()
  await expect(page.locator('.mx-settings')).toBeVisible()
  const rows = page.locator('.mx-provider-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'OpenAI' })).toContainText('2 个模型')
  await expect(rows.filter({ hasText: '我的中转' })).toContainText('0 个模型')

  // 打开详情：官方服务商名称只读、密钥占位显示已配置、模型清单渲染。
  await rows.filter({ hasText: 'OpenAI' }).click()
  await expect(page.locator('.mx-pd')).toBeVisible()
  await expect(page.locator('.mx-pd__name')).toHaveText('OpenAI')
  await expect(page.locator('#mx-model-key')).toHaveAttribute('placeholder', /已配置/)
  await expect(page.locator('#mx-model-key')).toHaveValue('')
  await expect(page.locator('.mx-model-row')).toHaveCount(2)
})

test('真实连接模型设置：delta 覆盖/删除、rev 乱序丢弃', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MODELS)
  await emit(page, modelsSnapshot(1, [P_OPENAI, P_CUSTOM]))
  await openRealModelSettings(page)
  await expect(page.locator('.mx-provider-row')).toHaveCount(2)

  const renamed = { ...P_OPENAI, name: 'OpenAI 新' }
  await emit(page, modelsDelta(2, [renamed], ['p_custom']))
  await expect(page.locator('.mx-provider-row')).toHaveCount(1)
  await expect(page.locator('.mx-provider-row').filter({ hasText: 'OpenAI 新' })).toBeVisible()

  // 乱序：更小 rev 的快照与 delta 都不能把 rev 2 盖回去。
  await emit(page, modelsSnapshot(1, [P_OPENAI, P_CUSTOM]))
  await emit(page, modelsDelta(1, [P_CUSTOM], ['p_openai']))
  await expect(page.locator('.mx-provider-row')).toHaveCount(1)
  await expect(page.locator('.mx-provider-row').filter({ hasText: 'OpenAI 新' })).toBeVisible()
})

test('真实连接模型设置：改服务商/模型、加删模型、加删服务商都发 plus_models_act 并等 delta', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MODELS)
  await emit(page, modelsSnapshot(1, [P_OPENAI, P_CUSTOM]))
  await openRealModelSettings(page)

  // 自定义服务商改名。
  await page.locator('.mx-provider-row').filter({ hasText: '我的中转' }).click()
  const nameInput = page.locator('.mx-pd__name-input')
  await nameInput.fill('新中转')
  await nameInput.press('Enter')
  let acts = await waitModelAct(page, 1)
  expect(acts[0].act).toEqual({ op: 'provider.save', provider: { id: 'p_custom', name: '新中转' } })
  await emit(page, { t: 'plus_models_act_result', rid: acts[0].rid, result: { ok: true } })
  let current = { ...P_CUSTOM, name: '新中转' }
  await emit(page, modelsDelta(2, [current], []))
  await expect(page.locator('.mx-pd__name-input')).toHaveValue('新中转')

  // 改协议（segment）。
  await page.locator('.seg button').filter({ hasText: 'Responses' }).click()
  acts = await waitModelAct(page, 2)
  expect(acts[1].act).toEqual({ op: 'provider.save', provider: { id: 'p_custom', adapter: 'responses' } })
  await emit(page, { t: 'plus_models_act_result', rid: acts[1].rid, result: { ok: true } })
  current = { ...current, adapter: 'responses' }
  await emit(page, modelsDelta(3, [current], []))
  await expect(page.locator('.seg button').filter({ hasText: 'Responses' })).toHaveAttribute('aria-pressed', 'true')

  // 改 API 地址：去尾斜杠后提交。
  const host = page.locator('#mx-model-host')
  await host.fill('https://relay2.example/v1/')
  await host.evaluate((el) => (el as HTMLInputElement).blur())
  acts = await waitModelAct(page, 3)
  expect(acts[2].act).toEqual({
    op: 'provider.save',
    provider: { id: 'p_custom', apiHost: 'https://relay2.example/v1' }
  })
  await emit(page, { t: 'plus_models_act_result', rid: acts[2].rid, result: { ok: true } })
  current = { ...current, apiHost: 'https://relay2.example/v1' }
  await emit(page, modelsDelta(4, [current], []))
  await expect(host).toHaveValue('https://relay2.example/v1')

  // 加模型。
  await page.locator('.mx-field__link').filter({ hasText: '添加模型' }).click()
  await page.locator('.mx-model-add input').fill('my-model')
  await page.locator('.mx-model-add button').filter({ hasText: '添加' }).click()
  acts = await waitModelAct(page, 4)
  expect(acts[3].act).toEqual({
    op: 'model.save',
    providerId: 'p_custom',
    models: [{ id: 'my-model', name: 'my-model', enabled: true }]
  })
  await emit(page, { t: 'plus_models_act_result', rid: acts[3].rid, result: { ok: true } })
  current = { ...current, models: [{ id: 'my-model', name: 'my-model', enabled: true }] }
  await emit(page, modelsDelta(5, [current], []))
  const modelRow = page.locator('.mx-model-row').filter({ hasText: 'my-model' })
  await expect(modelRow).toBeVisible()

  // 改模型显示名。
  await modelRow.locator('button[aria-label="编辑模型"]').click()
  const displayName = page.locator('#mx-model-name')
  await displayName.fill('我的模型')
  await displayName.press('Enter')
  acts = await waitModelAct(page, 5)
  expect(acts[4].act).toEqual({
    op: 'model.save',
    providerId: 'p_custom',
    models: [{ id: 'my-model', name: '我的模型' }]
  })
  await emit(page, { t: 'plus_models_act_result', rid: acts[4].rid, result: { ok: true } })
  current = { ...current, models: [{ id: 'my-model', name: '我的模型', enabled: true }] }
  await emit(page, modelsDelta(6, [current], []))
  await expect(displayName).toHaveValue('我的模型')

  // 删模型。
  await page.locator('.mx-top .ib').click()
  await expect(page.locator('.mx-pd')).toBeVisible()
  await page.locator('.mx-model-row').filter({ hasText: '我的模型' }).locator('button[aria-label="删除"]').click()
  acts = await waitModelAct(page, 6)
  expect(acts[5].act).toEqual({ op: 'model.remove', providerId: 'p_custom', modelIds: ['my-model'] })
  await emit(page, { t: 'plus_models_act_result', rid: acts[5].rid, result: { ok: true } })
  current = { ...current, models: [] }
  await emit(page, modelsDelta(7, [current], []))
  await expect(page.locator('.mx-model-row')).toHaveCount(0)

  // 启用服务商开关。
  await page.locator('.mx-pd__topbar .sw').click()
  acts = await waitModelAct(page, 7)
  expect(acts[6].act).toEqual({ op: 'provider.save', provider: { id: 'p_custom', enabled: true } })
  await emit(page, { t: 'plus_models_act_result', rid: acts[6].rid, result: { ok: true } })
  current = { ...current, enabled: true }
  await emit(page, modelsDelta(8, [current], []))
  await expect(page.locator('.mx-pd__topbar .sw')).toHaveAttribute('aria-pressed', 'true')

  // 新增服务商：成功后进详情，等 delta 到达才渲染出来。
  await page.locator('.mx-top .ib').click()
  await page.locator('.mx-models__add').click()
  acts = await waitModelAct(page, 8)
  const createdInput = acts[7].act.provider as Record<string, unknown>
  expect(acts[7].act.op).toBe('provider.save')
  expect(createdInput).toMatchObject({
    name: '自定义服务商',
    kind: 'custom',
    purpose: 'llm',
    adapter: 'openai',
    apiHost: 'https://'
  })
  const newId = String(createdInput.id)
  await emit(page, { t: 'plus_models_act_result', rid: acts[7].rid, result: { ok: true } })
  const createdProvider = wireProvider(newId, '自定义服务商', {
    kind: 'custom',
    adapter: 'openai',
    apiHost: 'https://',
    accent: '#8a8a94',
    enabled: false,
    hasKey: false,
    models: []
  })
  await emit(page, modelsDelta(9, [createdProvider], []))
  await expect(page.locator('.mx-pd__name-input')).toHaveValue('自定义服务商')

  // 删除服务商：确认对话框 → provider.remove → delta removed 回列表。
  await page.locator('.mx-pd__topbar button[aria-label="删除服务商"]').click()
  const dialog = page.locator('dialog.dlg')
  await expect(dialog).toBeVisible()
  await dialog.locator('button').filter({ hasText: '删除' }).click()
  acts = await waitModelAct(page, 9)
  expect(acts[8].act).toEqual({ op: 'provider.remove', id: newId })
  await emit(page, { t: 'plus_models_act_result', rid: acts[8].rid, result: { ok: true } })
  await emit(page, modelsDelta(10, [], [newId]))
  await expect(page.locator('.mx-models')).toBeVisible()
  await expect(page.locator('.mx-provider-row').filter({ hasText: '自定义服务商' })).toHaveCount(0)
})

test('真实连接模型设置：密钥只发新值、留空不保存、删除密钥、失败 toast 与 delta 刷新', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_MODELS)
  await emit(page, modelsSnapshot(1, [P_CUSTOM]))
  await openRealModelSettings(page)
  await page.locator('.mx-provider-row').filter({ hasText: '我的中转' }).click()
  await expect(page.locator('.mx-pd')).toBeVisible()

  const keyInput = page.locator('#mx-model-key')
  await expect(keyInput).toHaveValue('')
  await expect(keyInput).toHaveAttribute('placeholder', '粘贴密钥')
  await expect(page.locator('.mx-pd button').filter({ hasText: '删除密钥' })).toHaveCount(0)

  // 填入新密钥：只发 secret.set + 明文 key，不带掩码 / 其它字段。
  await keyInput.fill('sk-test-secret')
  await keyInput.press('Enter')
  let acts = await waitModelAct(page, 1)
  expect(acts[0].act).toEqual({ op: 'secret.set', providerId: 'p_custom', key: 'sk-test-secret' })
  expect(Object.keys(acts[0].act)).toEqual(['op', 'providerId', 'key'])
  await emit(page, { t: 'plus_models_act_result', rid: acts[0].rid, result: { ok: true, hasKey: true } })
  // 回执成功但 delta 未到：hasKey 仍由 delta 刷新；输入框已清空。
  await expect(keyInput).toHaveValue('')
  await expect(keyInput).toHaveAttribute('placeholder', '粘贴密钥')
  await emit(page, modelsDelta(2, [{ ...P_CUSTOM, hasKey: true }], []))
  await expect(keyInput).toHaveAttribute('placeholder', /已配置/)
  await expect(keyInput).toHaveValue('')
  await expect(page.locator('.mx-pd button').filter({ hasText: '删除密钥' })).toBeVisible()

  // 留空 / 全空白不保存：不发新请求。
  await keyInput.fill('   ')
  await keyInput.press('Enter')
  await page.waitForTimeout(150)
  expect((await sentModelActs(page)).length).toBe(1)
  await expect(keyInput).toHaveValue('')

  // 删除密钥：发 secret.delete，delta 刷新回未配置。
  await page.locator('.mx-pd button').filter({ hasText: '删除密钥' }).click()
  acts = await waitModelAct(page, 2)
  expect(acts[1].act).toEqual({ op: 'secret.delete', providerId: 'p_custom' })
  await emit(page, { t: 'plus_models_act_result', rid: acts[1].rid, result: { ok: true, hasKey: false } })
  await emit(page, modelsDelta(3, [{ ...P_CUSTOM, hasKey: false }], []))
  await expect(keyInput).toHaveAttribute('placeholder', '粘贴密钥')
  await expect(page.locator('.mx-pd button').filter({ hasText: '删除密钥' })).toHaveCount(0)

  // 失败：电脑端给 message → 原样 toast，草稿保留；没给 message → 错误码本地兜底。
  await keyInput.fill('sk-bad')
  await keyInput.press('Enter')
  acts = await waitModelAct(page, 3)
  await emit(page, {
    t: 'plus_models_act_result',
    rid: acts[2].rid,
    result: { ok: false, error: 'store-unreadable', message: '密钥库文件损坏，无法读取' }
  })
  await expect(page.locator('.toast').last()).toContainText('密钥库文件损坏，无法读取')
  await expect(keyInput).toHaveValue('sk-bad')

  await keyInput.fill('sk-again')
  await keyInput.press('Enter')
  acts = await waitModelAct(page, 4)
  await emit(page, {
    t: 'plus_models_act_result',
    rid: acts[3].rid,
    result: { ok: false, error: 'unavailable' }
  })
  await expect(page.locator('.toast').last()).toContainText('加密存储')

  // 元字段全量替换：secretsAvailable 变 false 后输入框禁用并提示。
  await emit(page, modelsDelta(4, [], [], { secretsAvailable: false }))
  await expect(keyInput).toBeDisabled()
  await expect(page.locator('.mx-warn').filter({ hasText: '加密存储' })).toBeVisible()
})

test('真实连接评论：#112 系统留痕评论（advance-force）不出现「标已解决」，普通评论照旧可标已解决', async ({ page }) => {
  await openHarness(page)
  await emit(page, CAPS_WRITE)
  const NOWC = 1_700_000_000_000
  const comments: BoardCard['comments'] = [
    {
      id: 'sys1',
      authorId: 'general',
      authorName: 'Deva',
      createdAt: NOWC,
      body: '带缺口强推：澄清确认 → 实现中（缺口：缺确认决策）',
      resolved: false,
      blocking: false,
      systemNote: 'advance-force'
    },
    {
      id: 'u1',
      authorId: 'user',
      authorName: '我',
      createdAt: NOWC + 1_000,
      body: '人工评论：补一下空态',
      resolved: false,
      blocking: true
    },
    {
      id: 'sys2',
      authorId: 'general',
      authorName: 'Deva',
      createdAt: NOWC + 2_000,
      body: '第二条系统留痕：回退到澄清确认',
      resolved: false,
      blocking: false,
      systemNote: 'rollback'
    }
  ]
  const c1 = card('c1', 1, '一号卡', { comments })
  for (const f of writeSnapshot([c1])) await emit(page, f)
  await openBoard(page)
  await openCard(page, 1)
  await page.locator('.mx-tab').filter({ hasText: '评论' }).first().click()
  await expect(page.locator('.mx-panel')).toContainText('人工评论：补一下空态')

  const sysItem = page.locator('.mx-comment').filter({ hasText: '带缺口强推' })
  await expect(sysItem).toBeVisible()
  await expect(sysItem.locator('button').filter({ hasText: '标已解决' })).toHaveCount(0)
  await expect(sysItem.locator('button').filter({ hasText: '转为记录' })).toHaveCount(0)
  await expect(sysItem.locator('button').filter({ hasText: '标为待处理' })).toHaveCount(0)
  await expect(sysItem.locator('button').filter({ hasText: '回复' })).toBeVisible()

  const rollbackItem = page.locator('.mx-comment').filter({ hasText: '第二条系统留痕' })
  await expect(rollbackItem.locator('button').filter({ hasText: '标已解决' })).toHaveCount(0)

  // 普通未解决评论仍有「标已解决」，点了发 comment-resolve。
  const humanItem = page.locator('.mx-comment').filter({ hasText: '人工评论：补一下空态' })
  const resolveBtn = humanItem.locator('button').filter({ hasText: '标已解决' })
  await expect(resolveBtn).toBeVisible()
  await resolveBtn.click()
  const [sent] = await waitAct(page, 1)
  expect(sent.act).toEqual({ act: 'comment-resolve', id: 'c1', commentId: 'u1', resolved: true })
})
