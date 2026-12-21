import { defineConfig } from '@playwright/test'

/**
 * 手机端二开走查：复用 `vite.mobile-plus.config.ts` 的 5199 预览服务（mock 模式）。
 * 浏览器用本机已装的 chromium-1234（对应 @playwright/test 1.62.1），视口与真机一致 390×844。
 */
export default defineConfig({
  testDir: './e2e',
  snapshotDir: './e2e/__screenshots__',
  fullyParallel: true,
  retries: 1,
  timeout: 60_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5199',
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    isMobile: true,
    hasTouch: true,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry'
  },
  projects: [
    {
      name: 'mobile-chrome',
      use: {}
    }
  ],
  webServer: {
    command: 'pnpm exec vite --config vite.mobile-plus.config.ts --port 5199 --strictPort',
    url: 'http://localhost:5199/',
    reuseExistingServer: true,
    timeout: 120_000
  }
})
