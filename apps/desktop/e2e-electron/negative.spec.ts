import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { launchApp } from './helpers/app'

/**
 * 负例（反向控制）：**这一条必须失败**。
 *
 * 它验的不是产品，是**测试装置自己**：故意让主进程出错（把 board.json 写成结构异常的 JSON，
 * 主进程载入时会抛「board.json 结构异常（cards 不是数组）」并拒绝写盘），再把断言放在磁盘上——
 * 如果 e2e 把这种情况读成通过，说明它只是「点一遍没崩就算过」，那本卡的所有绿都不能信。
 *
 * 所以它被 `@negative` 打标：常规运行用 `--grep-invert=@negative` 排除，判据再单独跑一遍、
 * **期望非 0 退出并留下 trace**。不要给它加 `test.fail()`——那会把「期望失败」记成绿，
 * 恰好掩盖掉它要验的东西。
 */
test('[N1] 错：主进程抛错时必须报失败并留 trace @negative', async ({}, testInfo) => {
  const run = await launchApp({ boardSeed: '{"cards":"boom"}' })
  const file = path.join(run.home, 'board.json')
  try {
    await run.win.getByLabel('看板').click()
    await run.win.getByRole('button', { name: '新建卡' }).first().click()
    await run.win.getByPlaceholder('一句话说清要做什么').fill('负例卡')
    await run.win.getByRole('button', { name: '创建', exact: true }).click()

    /* 主进程把错如实报到界面上（拒绝覆盖原文件、原件改名保留），这条是「主进程真的抛了错」的证据。 */
    await expect(run.win.getByText('看板没有写入磁盘')).toBeVisible()
    /* 卡只在内存里：界面看得见它。 */
    await expect(run.win.getByText('负例卡').first()).toBeVisible()
    await run.win.screenshot({ path: testInfo.outputPath('n1-refused-write.png') })

    /* 断言落在磁盘上：它必然失败——主进程压根没写盘，原文件已被改名成 board.json.corrupt-<时间戳>。
       这条失败就是本用例的产出。 */
    await expect.poll(() => fs.existsSync(file), { timeout: 5000 }).toBe(true)
  } finally {
    await run.close()
  }
})
