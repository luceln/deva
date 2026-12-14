/**
 * check-member-model-autonomy.ts 的 runner：每个场景一个独立进程（被测模块有模块级缓存）。
 * 跑法：node .deva/qa/check-member-model-autonomy.cjs [场景名...]
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const QA = __dirname
const ROOT = process.env.QA_SRC || path.resolve(QA, '..', '..')
const DIST = path.join(QA, 'dist')
const STUB = path.join(QA, 'stub-electron.cjs')
const TMP_ROOT = path.join(os.tmpdir(), 'deva-member-autonomy')
const ALL = ['denied', 'unchanged', 'ok', 'target-unavailable', 'not-found', 'autonomy-toggle']

const scenarios = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const toRun = scenarios.length ? scenarios : ALL

async function build() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(ROOT, '.deva', 'qa', 'check-member-model-autonomy.ts')
  const selfRepo = path.resolve(QA, '..', '..')
  const nodePaths = [
    path.join(selfRepo, 'node_modules'),
    path.join(selfRepo, 'apps', 'desktop', 'node_modules'),
    path.join(ROOT, 'node_modules'),
    path.join(ROOT, 'apps', 'desktop', 'node_modules')
  ].filter((p) => fs.existsSync(p))
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(DIST, 'check-member-model-autonomy.cjs'),
    alias: { electron: STUB },
    nodePaths,
    external: ['electron'],
    logLevel: 'warning'
  })
  console.log('bundle ok → dist/check-member-model-autonomy.cjs')
}

function runOne(name) {
  return new Promise((resolve) => {
    const root = path.join(TMP_ROOT, `${name}-${Date.now()}`)
    for (const d of ['home', 'appdata', 'dst']) fs.mkdirSync(path.join(root, d), { recursive: true })
    const env = {
      ...process.env,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'home'),
      HOME: path.join(root, 'home'),
      DEVA_HOME: path.join(root, 'dst')
    }
    const child = spawn(process.execPath, [path.join(DIST, 'check-member-model-autonomy.cjs'), name], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {}
      resolve({ name, code, out })
    })
  })
}

;(async () => {
  await build()
  let fail = 0
  for (const name of toRun) {
    const r = await runOne(name)
    process.stdout.write(r.out)
    const okShell = r.code === 0 && !/^FAIL /m.test(r.out)
    console.log(okShell ? `  ✓ ${name}\n` : `  ✗ ${name}（exit=${r.code}）\n`)
    if (!okShell) fail++
  }
  console.log(`共 ${toRun.length} 个场景，${fail} 个失败。`)
  process.exit(fail ? 1 : 0)
})()
