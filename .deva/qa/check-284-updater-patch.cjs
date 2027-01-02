#!/usr/bin/env node
/**
 * #284 判据：更新下载断流 / 取消后，目标文件的写流已经在回调之前关掉（文件可删、能原地重建），
 * 而且补丁作用在 **electron-updater 实际解析到的** builder-util-runtime 上（不是只看顶层 node_modules）。
 *
 * 背景：electron-updater@6.3.9 声明并解析到它自己那层 node_modules 里的 builder-util-runtime@9.2.10，
 * 顶层 node_modules 的 builder-util-runtime@9.7.0 只是 electron-builder 构建期用的。所以补丁必须打在
 * 9.2.10 上（pnpm patchedDependencies），并核对：
 *   S1 从 electron-updater 的目录解析 builder-util-runtime：解析到的版本 = electron-updater 在 package.json 里
 *      声明的那一个；它位于 electron-updater 自己的 node_modules 下（顶层那份是另一个版本就说明打错了对象）
 *   S2 解析到的那份 out/httpExecutor.js（剥掉注释后）带着回移的修复：configurePipes 有 fail 先关 fileOut 再回调、
 *      response 的 error/aborted/close 会 destroy 各流（isResponseEnded）、doDownload 把 request 错误与取消接到它
 *      （reportFailure、options.onCancel(() => request.abort())）
 *   S3 pnpm 配置与锁文件：pnpm-workspace.yaml 的 patchedDependencies、pnpm-lock.yaml 的 patchedDependencies 与
 *      electron-updater 快照的 patch_hash、patches/ 目录里的补丁文件——都指向同一个版本；没有别的
 *      builder-util-runtime 版本还挂着补丁（上一版错打在 9.7.0 的配置要清干净）
 *   R1 真实 Electron 主进程 + 真实 HTTP 服务，响应发了一半把 socket 销毁（断流）：下载 Promise 拒绝；回调返回那一刻
 *      立刻 unlink 目标文件并原地重建写内容都成功（Windows 上有挂起句柄时重建会 EPERM）
 *   R2 同样的真实链路，服务端持续吐数据、下载中途 cancellationToken.cancel()：Promise 以 cancelled 拒绝，
 *      目标文件同样可删可重建
 *   R3 正常下载仍能完整收下、内容一致
 *   Rclean 临时下载目录由父进程创建、在 Electron 子进程退出（句柄释放）之后删除，跑完 %TEMP% 无残留
 *
 * 反向注入：`--break=leak-on-fail` —— 把解析到的那份 httpExecutor.js 拷到临时目录，去掉 fail 里的 close 与
 * destroyStreams 挂钩（回到 9.2.10 原行为），让驱动加载这个坏副本。R1 / R2 必红、R3 仍绿（严格集合）。
 *
 * 用法：
 *   node .deva/qa/check-284-updater-patch.cjs
 *   node .deva/qa/check-284-updater-patch.cjs --break=leak-on-fail
 * 退出码：0 全通过（反向则「确实变红、且严格等于期望集合」才算通过）；1 有失败 / 注入没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const DESKTOP = path.join(REPO, 'apps', 'desktop')
const OUT = path.join(QA, 'dist', 'bur-patch-284')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const BREAK_WANT = { 'leak-on-fail': ['R1', 'R2'] }
const BREAK_STRICT = Object.keys(BREAK_WANT)
if (BREAK && !BREAK_WANT[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
  process.exit(1)
}

let pass = 0
let fail = 0
const failedIds = []
function check(id, label, cond, detail) {
  const good = !!cond
  if (good) {
    pass++
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail++
    failedIds.push(id)
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** electron-updater 实际解析到的 electron-updater / builder-util-runtime（真实路径，不看顶层 node_modules）。 */
function resolveReal() {
  const euMain = require.resolve('electron-updater', { paths: [DESKTOP] })
  const euOut = path.dirname(euMain)
  const euPkg = JSON.parse(fs.readFileSync(path.join(euOut, '..', 'package.json'), 'utf8'))
  const declared = euPkg.dependencies['builder-util-runtime']
  const burMain = require.resolve('builder-util-runtime', { paths: [euOut] })
  const burOut = path.dirname(burMain)
  const burRoot = path.resolve(burOut, '..')
  const burPkg = JSON.parse(fs.readFileSync(path.join(burRoot, 'package.json'), 'utf8'))
  return { euOut, euPkg, declared, burOut, burRoot, burPkg, burFile: path.join(burOut, 'httpExecutor.js') }
}

/** 真实 Electron 主进程驱动：真实 HTTP 断流 / 取消 / 正常下载，验证回调返回那一刻目标文件可删可重建。 */
const DRIVER = `'use strict'
const { app } = require('electron')
const http = require('http')
const fs = require('fs')
const path = require('path')
const REPO = process.env.DEVA_REPO
function load() {
  if (process.env.DEVA_EU_FILE) {
    const file = process.env.DEVA_EU_FILE
    return { file, mod: require(file), bur: require.resolve('builder-util-runtime', { paths: [path.dirname(file)] }) }
  }
  const euDir = path.dirname(require.resolve('electron-updater', { paths: [path.join(REPO, 'apps', 'desktop')] }))
  const file = path.join(euDir, 'electronHttpExecutor.js')
  return { file, mod: require(file), bur: require.resolve('builder-util-runtime', { paths: [euDir] }) }
}
function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
}
async function canRemove(dest) {
  const out = { exists: fs.existsSync(dest), unlinked: false, recreated: false, err: '' }
  try {
    fs.unlinkSync(dest)
    out.unlinked = true
  } catch (e) {
    out.err += 'unlink=' + (e.code || e.message) + ' '
  }
  if (out.unlinked) {
    try {
      fs.writeFileSync(dest, 'recreated')
      out.recreated = true
    } catch (e) {
      out.err += 'recreate=' + (e.code || e.message)
    }
  }
  return out
}
async function main() {
  const { mod, bur, file } = load()
  const { CancellationToken } = require(bur)
  // 临时下载目录由父进程建好、从 DEVA_TMP_ROOT 传入；删除也归父进程（在 Electron 退出、句柄释放之后）
  const tmp = process.env.DEVA_TMP_ROOT
  if (!tmp) throw new Error('DEVA_TMP_ROOT 未传：临时下载目录应由判据父进程创建')
  console.log('INFO ' + JSON.stringify({ euFile: file, bur, burVersion: require(path.join(path.dirname(bur), '..', 'package.json')).version }))
  const executor = new mod.ElectronHttpExecutor()
  {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '200000' })
      res.write(Buffer.alloc(4096, 7))
      setTimeout(() => res.socket && res.socket.destroy(), 80)
    })
    const port = await listen(srv)
    const dest = path.join(tmp, 'abort.bin')
    let outcome = ''
    try {
      await executor.download(new URL('http://127.0.0.1:' + port + '/pkg.exe'), dest, { cancellationToken: new CancellationToken() })
      outcome = 'resolved'
    } catch (e) {
      outcome = 'rejected:' + (e && e.name) + ':' + String(e && e.message).split('\\n')[0]
    }
    console.log('ABORT ' + JSON.stringify({ outcome, ...(await canRemove(dest)) }))
    srv.close()
  }
  {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '100000000' })
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(timer)
        res.write(Buffer.alloc(8192, 3))
      }, 20)
      res.on('close', () => clearInterval(timer))
    })
    const port = await listen(srv)
    const dest = path.join(tmp, 'cancel.bin')
    const token = new CancellationToken()
    let outcome = ''
    const p = executor.download(new URL('http://127.0.0.1:' + port + '/pkg.exe'), dest, { cancellationToken: token })
    setTimeout(() => token.cancel(), 300)
    try {
      await p
      outcome = 'resolved'
    } catch (e) {
      outcome = 'rejected:' + (e && e.name) + ':' + String(e && e.message).split('\\n')[0]
    }
    console.log('CANCEL ' + JSON.stringify({ outcome, ...(await canRemove(dest)) }))
    srv.close()
  }
  {
    const body = Buffer.alloc(40000, 9)
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) })
      res.end(body)
    })
    const port = await listen(srv)
    const dest = path.join(tmp, 'ok.bin')
    let outcome = ''
    try {
      await executor.download(new URL('http://127.0.0.1:' + port + '/pkg.exe'), dest, { cancellationToken: new CancellationToken() })
      outcome = 'resolved'
    } catch (e) {
      outcome = 'rejected:' + (e && e.name) + ':' + String(e && e.message).split('\\n')[0]
    }
    const size = fs.existsSync(dest) ? fs.statSync(dest).size : -1
    const same = size > 0 && fs.readFileSync(dest).equals(body)
    console.log('OK ' + JSON.stringify({ outcome, size, same }))
    srv.close()
  }
}
app.whenReady().then(
  () => main().then(() => app.exit(0), (e) => { console.error('driver failed', e && e.stack || e); app.exit(2) }),
  (e) => { console.error('app ready failed', e && e.stack || e); app.exit(2) }
)
`

function electronBinary() {
  // DEVA_ELECTRON_BIN 是仓内既有的 Electron 路径约定（driver.cjs 也传它）；设了就以它为准，指不到就返回 null，
  // 不回落到仓里那份——缺 exe 夹具靠它触发「找不到可执行文件」分支
  const override = process.env.DEVA_ELECTRON_BIN
  if (override) return fs.existsSync(override) ? override : null
  // electron 包在普通 node 里 require 出来就是可执行文件路径
  try {
    const p = require(path.join(REPO, 'node_modules', 'electron'))
    if (typeof p === 'string' && fs.existsSync(p)) return p
  } catch {
    /* fallthrough */
  }
  const guess = path.join(REPO, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  return fs.existsSync(guess) ? guess : null
}

/** 反向注入用：把解析到的包拷到临时目录并撤掉 fail 的「先关写流再回调」与 destroyStreams（回到 9.2.10 原行为）。 */
function makeBrokenCopy(real) {
  const root = path.join(OUT, 'broken')
  fs.rmSync(root, { recursive: true, force: true })
  const burDst = path.join(root, 'node_modules', 'builder-util-runtime')
  fs.mkdirSync(path.join(burDst, 'out'), { recursive: true })
  fs.writeFileSync(path.join(burDst, 'package.json'), JSON.stringify({ name: 'builder-util-runtime', version: real.burPkg.version, main: 'out/index.js' }))
  for (const f of fs.readdirSync(real.burOut)) {
    if (!f.endsWith('.js')) continue
    fs.copyFileSync(path.join(real.burOut, f), path.join(burDst, 'out', f))
  }
  const target = path.join(burDst, 'out', 'httpExecutor.js')
  let src = fs.readFileSync(target, 'utf8')
  const anchors = [
    [
      '        fileOut.close(() => {\n            if (!options.options.cancellationToken.cancelled) {\n                options.callback(error);\n            }\n        });\n',
      '        if (!options.options.cancellationToken.cancelled) {\n            options.callback(error);\n        }\n'
    ],
    ['    response.on("error", destroyStreams);\n    response.on("aborted", destroyStreams);\n    response.on("close", destroyStreams);\n', '']
  ]
  for (const [from, to] of anchors) {
    if (!src.includes(from)) throw new Error('QA_BREAK=leak-on-fail 的锚点不在了：' + from.slice(0, 50))
    src = src.replace(from, to)
  }
  fs.writeFileSync(target, src)
  // electron-updater 的 electronHttpExecutor 拷到同一棵临时 node_modules 下，让它 require 到坏副本
  const euDst = path.join(root, 'node_modules', 'electron-updater', 'out')
  fs.mkdirSync(euDst, { recursive: true })
  fs.writeFileSync(path.join(root, 'node_modules', 'electron-updater', 'package.json'), JSON.stringify({ name: 'electron-updater', version: real.euPkg.version }))
  const euFile = path.join(euDst, 'electronHttpExecutor.js')
  fs.copyFileSync(path.join(real.euOut, 'electronHttpExecutor.js'), euFile)
  return euFile
}

function main() {
  console.log('=== S #284 补丁作用在 electron-updater 实际解析到的 builder-util-runtime 上 ===')
  const real = resolveReal()
  check(
    'S1',
    'electron-updater 解析到的 builder-util-runtime 版本 = 它声明的版本，且在它自己的 node_modules 下',
    real.burPkg.version === real.declared && real.burRoot.startsWith(path.join(REPO, 'node_modules', 'electron-updater') + path.sep),
    JSON.stringify({ eu: real.euPkg.version, declared: real.declared, resolved: real.burPkg.version, burRoot: real.burRoot })
  )
  const src = stripComments(fs.readFileSync(real.burFile, 'utf8'))
  const markers = {
    fail: src.includes('const fail = (error) => {'),
    closeBeforeCallback: /fileOut\.close\(\(\) => \{\s*if \(!options\.options\.cancellationToken\.cancelled\) \{\s*options\.callback\(error\)/.test(src),
    destroyStreams: src.includes('isResponseEnded') && src.includes('response.on("aborted", destroyStreams)') && src.includes('response.on("close", destroyStreams)'),
    reportFailure: src.includes('reportFailure = configurePipes(options, response)') && src.includes('error => reportFailure(error)'),
    cancelAbort: src.includes('options.onCancel(() => request.abort())')
  }
  check('S2', '解析到的那份 httpExecutor.js 带着回移的修复（fail 先关文件再回调 / 断流 destroy 各流 / request 错误与取消接 fail）', Object.values(markers).every(Boolean), JSON.stringify(markers))

  const ws = fs.readFileSync(path.join(REPO, 'pnpm-workspace.yaml'), 'utf8')
  const lock = fs.readFileSync(path.join(REPO, 'pnpm-lock.yaml'), 'utf8')
  const patchFile = path.join(REPO, 'patches', `builder-util-runtime@${real.declared}.patch`)
  const lockHash = (lock.match(/patchedDependencies:\n\s+builder-util-runtime@([^\n:]+):\n\s+hash: ([0-9a-f]+)\n\s+path: patches\/builder-util-runtime@[^\n]+?\.patch/) || [])[2]
  const lockVersions = [...lock.matchAll(/^\s{2}builder-util-runtime@([^\s:(]+)(\(patch_hash=[^)]*\))?:/gm)].map((m) => ({ v: m[1], patched: !!m[2] }))
  const patchedLockVersions = lockVersions.filter((x) => x.patched).map((x) => x.v)
  check(
    'S3',
    'pnpm 配置与锁文件：workspace 的 patchedDependencies、锁文件 patch_hash、patches/ 补丁文件都只指向 electron-updater 用的那个版本（旧版本补丁已清掉）',
    new RegExp(`patchedDependencies:\\n\\s+builder-util-runtime@${real.declared.replace(/\./g, '\\.')}: patches/builder-util-runtime@${real.declared.replace(/\./g, '\\.')}\\.patch`).test(ws) &&
      !!lockHash &&
      fs.existsSync(patchFile) &&
      patchedLockVersions.length === 1 &&
      patchedLockVersions[0] === real.declared &&
      new RegExp(`electron-updater@[^\\n]+:\\n(?:.*\\n)*?\\s+builder-util-runtime: ${real.declared.replace(/\./g, '\\.')}\\(patch_hash=${lockHash}\\)`).test(lock) &&
      [...fs.readdirSync(path.join(REPO, 'patches'))].filter((f) => f.startsWith('builder-util-runtime@')).length === 1,
    JSON.stringify({ declared: real.declared, lockHash, patchedLockVersions, patchFiles: fs.readdirSync(path.join(REPO, 'patches')) })
  )

  console.log('\n=== R 真实 Electron 主进程 + 真实 HTTP：断流 / 取消后回调返回时目标文件可删可重建 ===')
  fs.mkdirSync(OUT, { recursive: true })
  const driverFile = path.join(OUT, 'driver.cjs')
  fs.writeFileSync(driverFile, DRIVER)
  let euOverride = ''
  if (BREAK === 'leak-on-fail') euOverride = makeBrokenCopy(real)
  const exe = electronBinary()
  if (!exe) {
    // 找不到 electron 就跳过 R1/R2/R3 等于零断言静默通过（正常模式 rc=0），必须显式判失败
    check('Renv', '找得到 electron 可执行文件（缺它就无法验证 R1/R2/R3，不能静默算通过）', false, 'electron 可执行文件不存在：node_modules/electron 未安装或 DEVA_ELECTRON_BIN 指向的路径不存在')
    finish()
    return
  }
  const env = { ...process.env, DEVA_REPO: REPO }
  if (euOverride) env.DEVA_EU_FILE = euOverride
  else delete env.DEVA_EU_FILE
  // 临时下载目录由父进程建、父进程删：spawnSync 返回时 Electron 子进程已经退出（驱动里的 ok.bin 等句柄随之释放），
  // 这时 rmSync 才删得干净。旧写法把删除放在驱动进程里 try/catch 吞掉，--break=leak-on-fail 下坏副本不关写流，
  // 每次都在 %TEMP% 留一个 bur-patch-284-*/ok.bin 目录
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bur-patch-284-'))
  env.DEVA_TMP_ROOT = tmpDir
  const r = spawnSync(exe, [driverFile], { env, encoding: 'utf8', timeout: 90000 })
  fs.rmSync(tmpDir, { recursive: true, force: true })
  const tmpGone = !fs.existsSync(tmpDir)
  const lines = String(r.stdout || '').split(/\r?\n/)
  const grab = (tag) => {
    const l = lines.find((x) => x.startsWith(tag + ' '))
    try {
      return l ? JSON.parse(l.slice(tag.length + 1)) : null
    } catch {
      return null
    }
  }
  const info = grab('INFO')
  const abort = grab('ABORT')
  const cancel = grab('CANCEL')
  const ok = grab('OK')
  if (r.status !== 0 || !abort || !cancel || !ok) {
    check('R0', 'Electron 驱动跑完并输出三组结果', false, JSON.stringify({ status: r.status, stdout: String(r.stdout || '').slice(-800), stderr: String(r.stderr || '').slice(-800) }))
    finish()
    return
  }
  check('R1', '断流（响应中途 socket 销毁）：下载拒绝，回调返回时目标文件可 unlink、可原地重建', /^rejected:/.test(abort.outcome) && abort.exists && abort.unlinked && abort.recreated, JSON.stringify(abort))
  check('R2', '取消（下载中途 cancel）：以 cancelled 拒绝，回调返回时目标文件可 unlink、可原地重建', /^rejected:/.test(cancel.outcome) && /cancelled|cancel/i.test(cancel.outcome) && cancel.exists && cancel.unlinked && cancel.recreated, JSON.stringify(cancel))
  check('R3', '正常下载仍完整收下：内容与源一致', ok.outcome === 'resolved' && ok.size === 40000 && ok.same === true, JSON.stringify(ok))
  check('Rclean', 'Electron 子进程退出后判据父进程删掉临时下载目录，无 %TEMP% 残留', tmpGone, tmpDir)
  if (!BREAK) check('Rinfo', '驱动解析到的 builder-util-runtime 路径就是 S1 解析到的那份', info.bur === require.resolve('builder-util-runtime', { paths: [real.euOut] }), JSON.stringify(info))
  finish()
}

function finish() {
  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  if (!BREAK) process.exit(fail > 0 ? 1 : 0)
  const want = BREAK_WANT[BREAK]
  const red = new Set(failedIds)
  const missed = want.filter((id) => !red.has(id))
  const extra = BREAK_STRICT.includes(BREAK) ? [...red].filter((id) => !want.includes(id)) : []
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  if (extra.length) console.log(`  反向失败：严格集合多红了 ${extra.join(', ')}`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 || extra.length > 0 ? 1 : 0)
}

try {
  main()
} catch (e) {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
}
