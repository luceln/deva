/**
 * 反向验证：把 switchMemberModel 里的**授权守卫**删掉后，S1（未授权 → 拒绝）必须变红。
 *
 * 只有守卫真的在挡事，删掉它 S1 才会从 denied 变成「直接换了」而判 FAIL。
 * 若删了守卫 S1 仍 PASS，说明这条判据没测到守卫（假绿），本脚本以非零退出报警。
 *
 * 跑法：node .deva/qa/break-member-model-autonomy.cjs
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
const TMP_ROOT = path.join(os.tmpdir(), 'deva-break-member-autonomy')

const GUARD =
  "  // 授权先于一切副作用判定：没开就明确拒绝，别先探目标可用性再去写。\n" +
  "  if (!getMemberModelAutonomy(main.id)) return { status: 'denied', member: member.name, toRef: to }"

async function buildBroken() {
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(ROOT, '.deva', 'qa', 'check-member-model-autonomy.ts')
  const selfRepo = path.resolve(QA, '..', '..')
  const nodePaths = [
    path.join(selfRepo, 'node_modules'),
    path.join(selfRepo, 'apps', 'desktop', 'node_modules'),
    path.join(ROOT, 'node_modules'),
    path.join(ROOT, 'apps', 'desktop', 'node_modules')
  ].filter((p) => fs.existsSync(p))
  let replaced = 0
  const strip = {
    name: 'strip-guard',
    setup(b) {
      b.onLoad({ filter: /chat-members\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (src.includes(GUARD)) {
          src = src.replace(GUARD, '  // [break] 授权守卫已删除')
          replaced++
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(DIST, 'break-member-autonomy-broken.cjs'),
    alias: { electron: STUB },
    nodePaths,
    external: ['electron'],
    plugins: [strip],
    logLevel: 'warning'
  })
  if (replaced !== 1) throw new Error(`未能唯一定位并删除授权守卫（replaced=${replaced}）`)
  console.log('broken bundle ok（守卫已删除）')
}

function run() {
  return new Promise((resolve) => {
    const root = path.join(TMP_ROOT, `denied-${Date.now()}`)
    for (const d of ['home', 'appdata', 'dst']) fs.mkdirSync(path.join(root, d), { recursive: true })
    const env = {
      ...process.env,
      TEST_HOME: path.join(root, 'home'),
      TEST_APPDATA: path.join(root, 'appdata'),
      USERPROFILE: path.join(root, 'home'),
      HOME: path.join(root, 'home'),
      DEVA_HOME: path.join(root, 'dst')
    }
    const child = spawn(process.execPath, [path.join(DIST, 'break-member-autonomy-broken.cjs'), 'denied'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', () => {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {}
      resolve(out)
    })
  })
}

;(async () => {
  await buildBroken()
  const out = await run()
  process.stdout.write(out)
  // 删了守卫：S1 的 denied 断言应 FAIL（实际变成没被拒）
  const red = /^FAIL S1 未授权 → 拒（denied）/m.test(out)
  console.log(red ? '✅ 反向验证通过：删掉授权守卫后 S1 变红' : '❌ 反向验证失败：删掉守卫 S1 仍绿，判据假绿')
  process.exit(red ? 0 : 1)
})()
