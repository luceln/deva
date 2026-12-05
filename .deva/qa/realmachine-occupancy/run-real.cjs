/**
 * 真机验证 runner：工作区占用（W2 / AC2 / AC3）。
 *
 * 起一次真实 Electron，在隔离的 HOME/APPDATA/DEVA_HOME 里跑 `main-runner.ts`。
 *
 * ## 为什么起真机
 *
 * 静态判据只能证明源码写法，证明不了主进程服务在**真实 Electron 运行时**里
 * 的行为——`chat-store` 的模块级缓存、`app.getPath` 的真实解析、IPC 装配，
 * 在 node 里 mock 一遍等于测自己写的 mock。
 *
 * ## 隔离
 *
 * 见 `main-runner.ts` 文件头。这里负责在 Electron 起来**之前**设 `DEVA_HOME`
 * （`getDevaHome()` 第一次读就缓存），并保证临时根跑完删干净。
 *
 * 真实 `C:\Users\lucel\.deva`、`.deva-plus`、`%APPDATA%\@deva` 一个字节不碰。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..', '..')
const DIST = path.join(QA, 'dist')
const ELECTRON = path.join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe')

const ROOT = process.env.QA_KEEP_ROOT || path.join(os.tmpdir(), `deva-occ-${Date.now()}`)
const RESULT = path.join(ROOT, 'result.txt')
const DEVA_HOME = path.join(ROOT, 'deva-home')
/** 主进程构建产物在 apps/desktop/out/，不是仓库根的 out/。 */
const APP_OUT = path.join(REPO, 'apps', 'desktop', 'out')

async function build() {
  fs.mkdirSync(DIST, { recursive: true })
  /*
   * 把 `main-runner.ts` 与它 require 的主进程源码**一起打包**。
   *
   * 为什么不 require `apps/desktop/out/main/index.js`：那是单文件 bundle，
   * 里面没有 `services/chat-store.js` 这种独立模块可 require。
   *
   * 为什么仍然值得在真 Electron 里跑：验的是**真实运行时**——
   * `app.getPath` / `getDevaHome()` 的模块级缓存 / 真实 fs 写入路径，
   * 这些在 node 里 mock 一遍等于测自己写的 mock。逻辑本身与 `out/` 同源。
   */
  await esbuild.build({
    entryPoints: [path.join(QA, 'main-runner.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(DIST, 'main-runner.cjs'),
    external: ['electron'],
    logLevel: 'warning'
  })
  console.log('bundle ok → dist/main-runner.cjs')
}

function run() {
  return new Promise((resolve) => {
    fs.writeFileSync(RESULT, '')
    const env = {
      ...process.env,
      DEVA_HOME,
      QA_RESULT: RESULT,
      QA_ROOT: ROOT,
      QA_APP_OUT: APP_OUT,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    }
    const child = spawn(ELECTRON, [path.join(DIST, 'main-runner.cjs')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stderr = ''
    child.stdout.on('data', (d) => process.stdout.write(String(d)))
    child.stderr.on('data', (d) => {
      const s = String(d)
      stderr += s
      // 过滤 GPU/sandbox 之类的无意义噪音
      if (
        !/GPU|gpu_|sandbox|DevTools|Fontconfig|libva|Vulkan|d3d11|angle|Network service|disk_cache|CreateInstance|dxgi|vulkan/i.test(
          s
        )
      ) {
        process.stderr.write(s)
      }
    })
    child.on('exit', (code) => resolve({ code, stderr }))
  })
}

async function main() {
  if (!fs.existsSync(ELECTRON)) {
    console.error(`==SKIP== 找不到 electron.exe：${ELECTRON}`)
    console.error('  未执行任何断言，退出码 0 不等于通过。')
    process.exit(0)
  }
  if (!fs.existsSync(path.join(APP_OUT, 'main', 'index.js'))) {
    console.error(`==SKIP== 找不到 ${path.join(APP_OUT, 'main', 'index.js')} —— 先跑 pnpm build`)
    console.error('  未执行任何断言，退出码 0 不等于通过。')
    process.exit(0)
  }

  fs.mkdirSync(DEVA_HOME, { recursive: true })
  await build()
  const { code } = await run()

  const text = fs.existsSync(RESULT) ? fs.readFileSync(RESULT, 'utf8') : ''
  const passes = (text.match(/^PASS /gm) || []).length
  const fails = (text.match(/^FAIL /gm) || []).length
  console.log(`\n==RESULT== ${fails === 0 ? 'ALL PASS' : `${fails} FAIL`}（PASS ${passes}）`)

  if (!process.env.QA_KEEP_ROOT) {
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {}
  } else {
    console.log(`保留临时根：${ROOT}`)
  }
  process.exit(fails === 0 && code === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
