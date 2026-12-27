import { defineConfig } from '@playwright/test'

/**
 * 桌面端真机 e2e（看板 #210）：`_electron.launch` 起**真主进程**、走真 IPC、真落盘。
 *
 * 与手机端 mock 预览那套并存、互不影响：那条是 `playwright.config.ts` → `./e2e`，
 * 起 vite mock（端口 5199）、跑在浏览器里，验的是界面；这条验的是「桌面端从主进程到磁盘」。
 * 所以两条各有自己的 testDir、各自一条命令（`npm run test:e2e` 照旧只跑手机端那套）。
 *
 * 一致性优先的几处取舍：
 * - `workers: 1`、`fullyParallel: false`：桌面端本来就是单实例，并发跑会抢托盘、单实例锁与同一份
 *   userData 之外的全局资源，得到的红是环境的红不是产品的红。
 * - `retries: 0`：重试会把 flaky 掩盖成绿；本卡验收要求「连跑两遍结果一致」，靠的是真稳。
 * - `trace: 'retain-on-failure'`：失败必须留现场，否则「报失败」只是嘴上说。
 * - `timeout: 180000`：冷启一次几十秒（首帧 + 索引扫描），单个用例给足；断言等待另设 15 秒。
 */
export default defineConfig({
  testDir: './e2e-electron',
  /* 产物落在已被 .gitignore 忽略的目录里（见仓库根 .gitignore 的 apps/desktop/test-results/）。 */
  outputDir: './test-results/electron',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: './test-results/electron/results.json' }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 20_000
  }
})
