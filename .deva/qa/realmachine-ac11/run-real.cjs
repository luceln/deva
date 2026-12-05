/**
 * 真机验证 runner：AC11「删除后分支仍在」（W6）。
 *
 * 起**一个** Electron 进程跑完整条链路。隔离与 `realmachine-worktree-root` 同一套做法
 * （见 main-runner.ts 头部）：Electron 用真实 USERPROFILE/APPDATA 启动，ready 之后才改 env，
 * `DEVA_HOME` 在 spawn 时给。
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

const ROOT = process.env.QA_KEEP_ROOT || path.join(os.tmpdir(), `deva-ac11-${Date.now()}`)
const RESULT = path.join(ROOT, 'result.txt')
const DEVA_HOME = path.join(ROOT, 'deva-home')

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

function runPhase(phase) {
  return new Promise((resolve) => {
    const phaseResult = path.join(ROOT, `result-${phase}.txt`)
    fs.writeFileSync(phaseResult, '')
    const env = {
      ...process.env,
      DEVA_HOME,
      QA_RESULT: phaseResult,
      QA_ROOT: ROOT,
      QA_PHASE: phase,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1'
    }
    const child = spawn(ELECTRON, [path.join(DIST, 'main-runner.cjs')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    child.stdout.on('data', (d) => process.stdout.write(String(d)))
    child.stderr.on('data', (d) => {
      const s = String(d)
      if (!/GPU|gpu_|sandbox|DevTools|Fontconfig|libva|Vulkan|d3d11|angle|Network service|disk_cache|CreateInstance|dxgi|vulkan/i.test(s)) {
        process.stderr.write(s)
      }
    })
    child.on('close', (code) => {
      console.log(`--- 阶段 ${phase} 退出码 ${code} ---`)
      const txt = fs.existsSync(phaseResult) ? fs.readFileSync(phaseResult, 'utf8') : ''
      const fails = txt.split('\n').filter((l) => l.startsWith('FAIL '))
      const passes = txt.split('\n').filter((l) => l.startsWith('PASS '))
      resolve({ code, fails, passes, txt })
    })
  })
}

async function main() {
  console.log(`临时根: ${ROOT}`)
  console.log(`DEVA_HOME: ${DEVA_HOME}`)
  console.log('')
  fs.mkdirSync(ROOT, { recursive: true })
  fs.writeFileSync(RESULT, '')
  fs.mkdirSync(DEVA_HOME, { recursive: true })

  const allFails = []
  let totalPass = 0
  const { code, fails, passes } = await runPhase('main')
  allFails.push(...fails)
  totalPass += passes.length
  if (code !== 0 && fails.length === 0) {
    allFails.push(`FAIL 阶段 main 异常退出（code=${code}）且没有失败行 —— 可能没跑到脚本`)
  }

  console.log(`\n===== 汇总：PASS=${totalPass} FAIL=${allFails.length} =====`)
  for (const f of allFails) console.log(`  ✗ ${f.slice(5)}`)

  if (process.env.QA_KEEP) {
    console.log(`\n（QA_KEEP=1，保留 ${ROOT} 供检查）`)
    return allFails.length === 0 ? 0 : 1
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
    console.log(`已清理临时目录: ${ROOT}`)
  } catch (e) {
    console.log(`清理失败（请手动删）: ${ROOT} —— ${e.message}`)
  }
  return allFails.length === 0 ? 0 : 1
}

build()
  .then(main)
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e)
    process.exit(3)
  })