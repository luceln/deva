import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { launchApp, measureViewport } from './helpers/app'

/**
 * 桌面端真机 e2e 主场景（看板 #210）。
 *
 * 走的是**看板 CRUD**这条高频路径：它不依赖模型供应商（临时 DEVA_HOME 里没有密钥，走对话会先落到
 * 「选模型」引导页），IM 却全程走真 IPC、真写盘，所以「界面显示」与「磁盘内容」可以互相对账——
 * 这正是判据要咬的东西：界面上看见卡不算完，board.json 里得有它。
 *
 * 每条用例一个独立进程 + 一份临时 DEVA_HOME（见 helpers/app.ts 的注释）。
 */

/** 中文长标题：超过 60 字，用来压卡面单行省略与列宽。 */
const LONG_CN =
  '这是一段用来压测卡面排版与详情页标题换行的中文长标题它需要明显超过六十字并继续写下去直到足够长为止再补几个字'
/** 无空格长串：40+ 字符，用来压「有没有 word-break、会不会把页面撑出横向滚动」。 */
const LONG_TOKEN = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4y5z6'

test('[E1] 正常：新建卡走真 IPC，卡面可见且重开应用仍在', async ({}, testInfo) => {
  /* 标题带本次运行的时间戳：断言才有意义（写死一个固定标题，库里本来就有一张就永远绿）。 */
  const title = `e2e 真机卡 ${Date.now().toString(36)}`
  const run = await launchApp()
  const { home, win, errors } = run
  try {
    /* 「不弹可见窗口」不是嘴上承诺：主窗口必须真的不可见。 */
    expect(run.windowHidden).toBe(true)

    await win.getByLabel('看板').click()
    await expect(win.getByText('这张板上还没有卡')).toBeVisible()

    await win.getByRole('button', { name: '新建卡' }).first().click()
    await win.getByPlaceholder('一句话说清要做什么').fill(title)
    await win.getByRole('button', { name: '创建', exact: true }).click()

    /* 建完落到卡详情页：标题在真界面上。 */
    await expect(win.getByText(title).first()).toBeVisible()
    await win.screenshot({ path: testInfo.outputPath('e1-detail.png') })

    /* 真落盘：board.json 里必须有这张卡，字段是主进程写出来的（不是界面自己编的）。 */
    const board = await readBoardAfterWrite(home)
    const found = board.cards.find((c) => c.title === title) as Record<string, unknown> | undefined
    expect(found).toBeTruthy()
    const saved = found as { title: string; column?: string; draft?: boolean }
    /* 落盘标题必须等于「本次运行才知道的值」：写死一个固定标题的话，库里本来就有那张卡时永远是绿的。 */
    expect(saved.title).toBe(title)
    expect(saved.column).toBe('clarify')
    expect(saved.draft).toBe(true)
  } finally {
    await run.close({ keepData: true })
  }

  /* 重开应用（同一个 home）：卡还在，且看板里看得见——这条才证明数据真在磁盘上。 */
  const again = await launchApp({ home })
  try {
    await again.win.getByLabel('看板').click()
    await expect(again.win.getByText(title).first()).toBeVisible()
    await again.win.screenshot({ path: testInfo.outputPath('e1-reopen.png') })
    expect(errors).toEqual([])
  } finally {
    await again.close()
  }
})

test('[E2] 空：看板空态与会话起点文案正确，无 console error', async ({}, testInfo) => {
  const run = await launchApp()
  try {
    /* 空会话：全新 DEVA_HOME 下没有会话，起点屏要给「怎么开始」，不是一片空白。 */
    await expect(run.win.getByText('暂无对话')).toBeVisible()
    await expect(run.win.getByText('快速开启对话')).toBeVisible()
    await expect(run.win.getByText('选择一个角色，点头像即可直接开始')).toBeVisible()

    await run.win.getByLabel('看板').click()
    /* 空看板：空态要说明「现在没有卡」并指出去哪新建。 */
    await expect(run.win.getByText('这张板上还没有卡')).toBeVisible()
    await expect(run.win.getByText('点「新建卡」创建第一张卡')).toBeVisible()
    await run.win.screenshot({ path: testInfo.outputPath('e2-empty.png') })

    /* 空态最容易带出「找不到 X」这类 console error，一并咬住。 */
    expect(run.errors).toEqual([])
  } finally {
    await run.close()
  }
})

test('[E3] 长：60 字以上中文 + 无空格超长串，卡面与页面都不横向溢出', async ({}, testInfo) => {
  const title = `${LONG_CN} ${LONG_TOKEN}`
  expect(title.length).toBeGreaterThan(60)
  const run = await launchApp()
  try {
    await run.win.getByLabel('看板').click()
    await run.win.getByRole('button', { name: '新建卡' }).first().click()
    await run.win.getByPlaceholder('一句话说清要做什么').fill(title)
    await run.win.getByRole('button', { name: '创建', exact: true }).click()
    await expect(run.win.getByText(LONG_TOKEN).first()).toBeVisible()

    /* 详情页：标题区与整页都不许被长串撑出横向滚动。 */
    const detail = await measureViewport(run.win)
    expect(detail.doc.scrollWidth).toBeLessThanOrEqual(detail.doc.clientWidth)
    expect(detail.overflowing).toEqual([])
    await run.win.screenshot({ path: testInfo.outputPath('e3-detail.png') })

    /* 看板列里：卡面同理。 */
    await run.win.getByRole('button', { name: '返回看板' }).first().click()
    await expect(run.win.getByText(LONG_TOKEN).first()).toBeVisible()
    const board = await measureViewport(run.win)
    expect(board.doc.scrollWidth).toBeLessThanOrEqual(board.doc.clientWidth)
    expect(board.overflowing).toEqual([])
    await run.win.screenshot({ path: testInfo.outputPath('e3-board.png') })

    /* 可点控件尺寸只测不判（≥44px 那条见判据里的 PENDING 行：本仓按钮实测 18～40px）。 */
    fs.writeFileSync(testInfo.outputPath('measure.json'), JSON.stringify(board.clickables), 'utf8')

    expect(run.errors).toEqual([])
  } finally {
    await run.close()
  }
})

/** 等 board.json 出现并解析（主进程写盘有几百毫秒的去抖）。 */
async function readBoardAfterWrite(home: string): Promise<{ cards: Array<Record<string, unknown>> }> {
  const file = path.join(home, 'board.json')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as { cards: Array<Record<string, unknown>> }
      } catch {
        /* 写一半的中间态，继续等 */
      }
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('board.json 20 秒内没有落盘')
}
