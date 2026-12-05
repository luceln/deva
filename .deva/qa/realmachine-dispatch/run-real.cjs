/**
 * 真机验证 runner：W3 派发确认卡与两种入口。
 *
 * 起一次真实 Electron，在隔离的 HOME / DEVA_HOME 里跑 main-runner.ts。
 * 隔离与清理逻辑照 realmachine-occupancy/run-real.cjs。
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

const ROOT = process.env.QA_KEEP_ROOT || path.join(os.tmpdir(), `deva-dispatch-${Date.now()}`)
const RESULT = path.join(ROOT, 'result.txt')
const DEVA_HOME = path.join(ROOT, 'deva-home')
const APP_OUT = path.join(REPO, 'apps', 'desktop', 'out')

async function build() {
  fs.mkdirSync(DIST, { recursive: true })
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
  fs.mkdirSync(DEVA_HOME, { recursive: true })
  fs.writeFileSync(RESULT, '')
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      DEVA_HOME,
      // **不改 USERPROFILE / APPDATA**：实测会让 Electron 在 app.whenReady 之前静默退出
      // （见项目记忆：改这两个会导致 0x8... 退出）。隔离只靠 DEVA_HOME。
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
      if (
        !/GPU|gpu_|sandbox|DevTools|Fontconfig|libva|Vulkan|d3d11|angle|Network service|disk_cache|CreateInstance|dxgi|vulkan/i.test(
          s
        )
      )
        process.stderr.write(s)
    })
    const timer = setTimeout(() => {
      console.error('!! 真机超时（120s），结束进程')
      child.kill()
    }, 120000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      const text = fs.existsSync(RESULT) ? fs.readFileSync(RESULT, 'utf8') : ''
      resolve({ code, text, stderr })
    })
  })
}

;(async () => {
  await build()
  const r = await run()
  console.log('')
  console.log('==== 真机结果 ====')
  console.log(r.text.trim() || '(无输出)')
  const failed = !r.text.includes('ALL PASS')
  if (!process.env.QA_KEEP_ROOT && fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
})()