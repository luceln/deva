#!/usr/bin/env node
/**
 * #157 判据：自建中转的手机页自动同步（桌面端 page-sync + 中转 relay-node PageStore）。
 *
 * 测产品真身（esbuild 打包后 require；R9 另真起 relay-node 进程）：
 *   R  中转侧 PageStore：指纹（缺 index.html → null / 16 位 hex / 内容变则变）、GET /page/version、
 *      PUT 成功换目录（旧文件消失）、声明指纹不符 → 400 且旧页不动、路径穿越 / 绝对路径 / 反斜杠 / 重复 /
 *      缺 index.html / 空清单 / 超 200 个 → 400、非 PUT → 405、坏 gzip → 400、br → 415、非 JSON → 400、
 *      超过 24MB → 413、并发第二个 PUT → 409、DeskKeys.has 只读不登记
 *      （R1–R8 / R10 直接驱动真 PageStore / DeskKeys，判据只起一层薄 HTTP 壳把请求转给它；
 *      产品真身的路由与鉴权只有 R9 才打）
 *   R9 鉴权（真 relay-node index.ts 进程：esbuild 打包后 spawn，env 给 PORT / HOST / DATA_DIR / PUBLIC_DIR，
 *      轮询 /healthz 就绪）：错 key → 403 forbidden、无 Bearer → 401 auth、未登记 id → 403 且 desks.json
 *      里没被顺手登记、已登记 id + 正确密钥 → 200 换页（正对照，证明前面几条不是服务一律回绝）
 *   D  桌面侧 syncRelayPage：指纹与中转逐字节同口径（pageBuild === buildFingerprint）、远端一致 → same 且不 PUT、
 *      不一致 → pushed 且真把中转目录换成新页（Bearer 密钥 + gzip）、同一中转推过 → skipped 不再发请求、
 *      403 → failed 且下次重连能再推、回执指纹不符 → failed、本机无手机页 → skipped、地址无效 → failed、
 *      末尾斜杠 / ws:// 规范化、跨实现往返（推送后中转指纹 === 本机指纹）
 *   S  静态接线（剥注释后断言）：phone.ts 在 onState 的 'on' 且填了 relayUrl 时才调 syncRelayPage（条件不含 ||、
 *      全文件的 syncRelayPage 调用都在该 if 块内）；adapter.ts 版本不匹配回 code 'version'；
 *      手机端 link.ts 两处 case 'err'（明文帧 / 加密帧）都认 code === 'version' → kind: 'version'
 *
 * 反向注入（--break=<name>）：见文件末 BREAK_WANT。
 * 用法：node .deva/qa/check-relay-page-sync.cjs [--break=<name>]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const net = require('net')
const zlib = require('zlib')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const WEB = path.join(SRC, 'main', 'services', 'remote', 'web')
const RELAY = path.join(REPO, 'apps', 'relay-node', 'src')
const OUT = path.join(QA, 'dist', 'relay-page-sync')

function breakArg() {
  return (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
}
const BREAK = breakArg()

/* ── 临时目录与清理 ───────────────────────────────────────────────────────── */

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-page-sync-'))
/** R9 真 relay-node 子进程；脚本异常退出时在 exit 钩子里一并杀掉，别留下孤儿进程。 */
let realRelayChild = null
/** esbuild 写出的临时 bundle（dist/relay-page-sync/ 下），退出时一并删掉，别留永久产物。 */
const BUNDLE_FILES = []
process.on('exit', () => {
  try {
    if (realRelayChild && realRelayChild.exitCode === null) realRelayChild.kill()
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  for (const f of BUNDLE_FILES) {
    try {
      fs.rmSync(f, { force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    // 目录空了就顺手删掉（非空则保留，不删别人的东西）
    if (fs.existsSync(OUT) && fs.readdirSync(OUT).length === 0) fs.rmdirSync(OUT)
  } catch {
    /* ignore */
  }
})

/* ── 断言计数 ─────────────────────────────────────────────────────────────── */

const R = { pass: 0, fail: 0, results: [] }
function check(id, label, cond, detail) {
  const good = !!cond
  R.results.push({ id, good })
  if (good) {
    R.pass += 1
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    R.fail += 1
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

/* ── 反向注入 ─────────────────────────────────────────────────────────────── */

const BREAKS = {
  /** 中转不看声明指纹与内容是否一致 → R4 红。 */
  'no-fingerprint-check': {
    file: /relay-node[\\/]src[\\/]page\.ts$/,
    edits: [
      [
        "      if (actual !== parsed.build) {\n        rmSync(next, { recursive: true, force: true })\n        return send(res, 400, { error: 'bad_build', message: `清单指纹与内容不符（声明 ${parsed.build}，实际 ${actual ?? 'null'}）` })\n      }\n",
        ''
      ]
    ]
  },
  /** 中转不校验 `..` 路径 → R5 红（越界由 stage 抛 500，不是 400）。 */
  'no-path-validation': {
    file: /relay-node[\\/]src[\\/]page\.ts$/,
    edits: [["    if (parts.some((p) => p === '' || p === '.' || p === '..')) return `路径无效：${rel}`\n", '']]
  },
  /** 中转不拦并发上传 → R7 红。 */
  'no-busy-guard': {
    file: /relay-node[\\/]src[\\/]page\.ts$/,
    edits: [["    if (this.busy) return send(res, 409, { error: 'busy', message: '另一个手机页正在上传，请稍后重试' })\n", '']]
  },
  /** 真中转的 putPage 不做 keys.has 检查（未登记的 id 会被 verify 顺手登记）→ R9c / R9d 红。 */
  'no-keys-has-guard': {
    file: /relay-node[\\/]src[\\/]index\.ts$/,
    edits: [["    if (!keys.has(id)) return json(403, { error: 'forbidden', message: '这台电脑还没有连过中转' })\n", '']]
  },
  /** 桌面端不比远端指纹、每次都推 → D2 红。 */
  'no-remote-compare': {
    file: /remote[\\/]web[\\/]page-sync\.ts$/,
    edits: [["    if (remote === build) return 'same'\n", '']]
  },
  /** 桌面端不记「这个中转推过了」→ D4 红。 */
  'no-pushed-set': {
    file: /remote[\\/]web[\\/]page-sync\.ts$/,
    edits: [["  if (pushed.has(base)) return 'skipped'\n", '']]
  },
  /** 桌面端 PUT 不带密钥 → D3 红（401）。 */
  'no-auth-header': {
    file: /remote[\\/]web[\\/]page-sync\.ts$/,
    edits: [['        authorization: `Bearer ${target.key}`,', '']]
  },
  /** 桌面端指纹算法取 15 位 → D1 红（与中转不同口径）。 */
  'wrong-fingerprint': {
    file: /remote[\\/]web[\\/]page-sync\.ts$/,
    edits: [["return createHash('sha256').update(entries.join('\\n')).digest('hex').slice(0, 16)", "return createHash('sha256').update(entries.join('\\n')).digest('hex').slice(0, 15)"]]
  }
}

/* ── esbuild 打包 ─────────────────────────────────────────────────────────── */

async function buildBundle({ entryCode, stubs = {}, BREAK_SPEC = BREAK }) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, entryCode)
  let b
  try {
    const plugins = [
      {
        name: 'stubs',
        setup(b) {
          for (const name of Object.keys(stubs)) {
            b.onResolve({ filter: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }, () => ({
              path: name,
              namespace: 'stub'
            }))
          }
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js', resolveDir: OUT }))
        }
      }
    ]
    const spec = BREAK_SPEC ? BREAKS[BREAK_SPEC] : null
    if (BREAK_SPEC && !spec) throw new Error(`未知的 --break=${BREAK_SPEC}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    if (spec) {
      plugins.push({
        name: 'break',
        setup(b) {
          b.onLoad({ filter: spec.file }, (a) => {
            let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
            for (const [from, to] of spec.edits) {
              if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK_SPEC} 的锚点不在了：${from.slice(0, 60)}`)
              src = src.replace(from, to)
            }
            return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        }
      })
    }
    b = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'error',
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
      plugins
    })
  } finally {
    // 构建报错（含 --break 锚点失效）时也要删掉入口，别在 dist/ 里残留 entry-<pid>.ts
    try {
      fs.unlinkSync(entry)
    } catch {
      /* ignore */
    }
  }
  const outFile = path.join(OUT, `bundle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.cjs`)
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  BUNDLE_FILES.push(outFile)
  return outFile
}

/* ── 指纹（协议定义，判据自己算一遍用来造 payload） ───────────────────────── */

function fpOf(dir) {
  const files = []
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(path.join(d, ent.name), rel)
      else if (ent.isFile()) files.push(rel)
    }
  }
  if (!fs.existsSync(path.join(dir, 'index.html'))) return null
  walk(dir, '')
  const entries = files
    .map((rel) => `${rel}\0${crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')}`)
    .sort()
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16)
}

function writeDir(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
}

function payloadOf(files, declared) {
  const entries = Object.entries(files)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([p, c]) => ({ path: p, data: Buffer.from(c).toString('base64') }))
  const build = declared ?? fpOf2(files)
  return JSON.stringify({ build, files: entries })
}

function fpOf2(files) {
  const entries = Object.entries(files)
    .map(([rel, content]) => `${rel}\0${crypto.createHash('sha256').update(Buffer.from(content)).digest('hex')}`)
    .sort()
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16)
}

const gz = (s) => zlib.gzipSync(Buffer.from(s, 'utf8'))

/* ── 起一个带鉴权的真中转（用 relay-node 的 PageStore + DeskKeys） ─────────── */

const DESK_ID = 'desk-page-sync-01'
const KEY = 'k-secret-key-0123456789'

function startRelay(publicDir, dataDir) {
  const store = new relayMod.PageStore(publicDir)
  const keys = new relayMod.DeskKeys(dataDir)
  const log = []
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
  }
  const server = http.createServer((req, res) => {
    const p = String(req.url || '').split('?')[0]
    log.push({ method: req.method, path: p, auth: req.headers.authorization, enc: req.headers['content-encoding'] })
    if (p === '/page/version') return store.version(req, res)
    const m = /^\/page\/([^/]+)$/.exec(p)
    if (!m) return json(res, 404, { error: 'not_found' })
    const key = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim()
    if (!key) return json(res, 401, { error: 'auth' })
    if (!keys.has(m[1])) return json(res, 403, { error: 'forbidden' })
    const v = keys.verify(m[1], key)
    if (v === 'forbidden') return json(res, 403, { error: 'forbidden' })
    void store.put(req, res)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, store, keys, log, url: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

// 关服务前先掐掉 keep-alive 连接：否则 server.close 的回调等连接自然过期（几分钟），判据会静默退出
const closeRelay = (r) =>
  new Promise((res) => {
    r.server.closeAllConnections?.()
    r.server.close(() => res())
  })

const OLD = { 'index.html': '<html>old</html>', 'assets/app-old.js': 'console.log("old")' }
const NEW = {
  'index.html': '<html>new</html>',
  'assets/index-abc.js': 'console.log("new")',
  'assets/index-abc.css': 'body{}',
  'sw.js': 'self.skipWaiting()'
}

/* ── R：中转侧 PageStore ──────────────────────────────────────────────────── */

async function relayTests() {
  // R1：指纹
  {
    const d = path.join(ROOT, 'fp')
    const noIndex = path.join(ROOT, 'fp-noindex')
    fs.mkdirSync(noIndex, { recursive: true })
    fs.writeFileSync(path.join(noIndex, 'a.txt'), 'a')
    writeDir(d, NEW)
    const fp1 = relayMod.buildFingerprint(d)
    const fp2 = relayMod.buildFingerprint(d)
    check('R1a', '缺 index.html 的目录指纹为 null', relayMod.buildFingerprint(noIndex) === null && relayMod.buildFingerprint(path.join(ROOT, 'nope')) === null)
    check('R1b', '有 index.html 时指纹是 16 位十六进制且与协议一致', /^[0-9a-f]{16}$/.test(fp1) && fp1 === fpOf(d) && fp1 === fp2, fp1)
    fs.writeFileSync(path.join(d, 'sw.js'), 'self.skipWaiting();//changed')
    check('R1c', '内容变了指纹就变', relayMod.buildFingerprint(d) !== fp1)
  }

  const publicDir = path.join(ROOT, 'public')
  writeDir(publicDir, OLD)
  const relay = await startRelay(publicDir, path.join(ROOT, 'data'))
  relay.keys.verify(DESK_ID, KEY)
  const base = relay.url

  // R2：version
  {
    const res = await fetch(`${base}/page/version`)
    const body = await res.json()
    check('R2a', 'GET /page/version → { build } 与目录指纹一致', res.status === 200 && body.build === fpOf(publicDir), JSON.stringify(body))
    const head = await fetch(`${base}/page/version`, { method: 'HEAD' })
    check('R2b', 'HEAD /page/version → 200 无正文', head.status === 200 && (await head.text()) === '')
    const post = await fetch(`${base}/page/version`, { method: 'POST' })
    check('R2c', 'POST /page/version → 405', post.status === 405)
  }

  // R3：PUT 成功换页
  {
    const body = payloadOf(NEW)
    const res = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: gz(body)
    })
    const out = await res.json()
    check('R3a', 'PUT（gzip）→ 200 { build } 且与内容指纹一致', res.status === 200 && out.build === fpOf2(NEW), JSON.stringify({ status: res.status, out }))
    check('R3b', '中转 public 目录已换成新页（旧文件消失）', fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8') === NEW['index.html'] && !fs.existsSync(path.join(publicDir, 'assets/app-old.js')) && fs.existsSync(path.join(publicDir, 'assets/index-abc.css')))
    check('R3c', 'PUT 走的是 gzip（请求头记录）', relay.log.some((l) => l.method === 'PUT' && l.enc === 'gzip'))
    const v = await (await fetch(`${base}/page/version`)).json()
    check('R3d', '上传后 /page/version 反映新指纹', v.build === fpOf2(NEW), JSON.stringify(v))
  }

  // R4：声明指纹不符 → 400，旧页不动
  {
    const before = fpOf(publicDir)
    const bad = payloadOf(NEW, '0'.repeat(16))
    const res = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'gzip' },
      body: gz(bad)
    })
    const out = await res.json()
    check('R4a', '声明指纹与内容不符 → 400 bad_build', res.status === 400 && out.error === 'bad_build', JSON.stringify(out))
    check('R4b', '校验失败后旧页原样不动', fpOf(publicDir) === before && fs.existsSync(path.join(publicDir, 'index.html')))
  }

  // R5：清单校验
  const putRaw = async (body, headers = {}) => {
    const res = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'gzip', ...headers },
      body: gz(body)
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  {
    const before = fpOf(publicDir)
    const cases = [
      ['../evil.txt', { 'index.html': 'x', '../evil.txt': 'x' }],
      ['/abs.txt', { 'index.html': 'x', '/abs.txt': 'x' }],
      ['a\\b.txt', { 'index.html': 'x', 'a\\b.txt': 'x' }],
      ['缺 index.html', { 'a.txt': 'x' }],
      ['空清单', {}]
    ]
    for (const [label, files] of cases) {
      const r = await putRaw(payloadOf(files))
      check(`R5-${label}`, `非法清单「${label}」→ 400 bad_files`, r.status === 400 && r.body.error === 'bad_files', JSON.stringify(r))
    }
    // 重复路径：JSON 里同一个 path 两次
    const dup = JSON.stringify({
      build: fpOf2({ 'index.html': 'x' }),
      files: [
        { path: 'index.html', data: Buffer.from('x').toString('base64') },
        { path: 'index.html', data: Buffer.from('x').toString('base64') }
      ]
    })
    const rDup = await putRaw(dup)
    check('R5-重复路径', '重复路径 → 400 bad_files', rDup.status === 400 && rDup.body.error === 'bad_files', JSON.stringify(rDup))
    // 超过 200 个文件
    const many = {}
    for (let i = 0; i < 201; i++) many[`f${i}.txt`] = 'x'
    many['index.html'] = 'x'
    const rMany = await putRaw(payloadOf(many))
    check('R5-超 200 个', '文件数超过 200 → 400 bad_files', rMany.status === 400 && /上限/.test(rMany.body.message || ''), JSON.stringify(rMany))
    check('R5-旧页不动', '以上非法上传都没动旧页', fpOf(publicDir) === before)
  }

  // R6：方法与编码
  {
    const g = await fetch(`${base}/page/${DESK_ID}`, { method: 'GET', headers: { authorization: `Bearer ${KEY}` } })
    check('R6a', 'GET /page/<id> → 405', g.status === 405)
    const badGz = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'gzip' },
      body: Buffer.from('not gzip at all')
    })
    check('R6b', '坏 gzip → 400 bad_gzip', badGz.status === 400 && (await badGz.json()).error === 'bad_gzip')
    const br = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'br' },
      body: Buffer.from('x')
    })
    check('R6c', '不支持的 content-encoding（br）→ 415', br.status === 415)
    const notJson = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'identity' },
      body: 'not json'
    })
    check('R6d', '非 JSON 正文 → 400 bad_json', notJson.status === 400 && (await notJson.json()).error === 'bad_json')
    const noBuild = await putRaw(JSON.stringify({ build: 'zz', files: [] }))
    check('R6e', 'build 不是 16 位 hex → 400 bad_build', noBuild.status === 400 && noBuild.body.error === 'bad_build')
  }

  // R7：并发第二个 PUT → 409
  {
    const body = gz(payloadOf({ 'index.html': '<html>slow</html>' }))
    const first = await new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: relay.server.address().port,
          path: `/page/${DESK_ID}`,
          method: 'PUT',
          headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'gzip', 'content-length': body.length }
        },
        (res) => {
          let text = ''
          res.on('data', (c) => (text += c))
          res.on('end', () => resolve({ status: res.statusCode, text }))
        }
      )
      req.write(body.subarray(0, 8))
      // 等第二个请求进来、拿到 409 之后再把第一个写完
      setTimeout(() => {
        fetch(`${base}/page/${DESK_ID}`, {
          method: 'PUT',
          headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'gzip' },
          body: gz(payloadOf({ 'index.html': '<html>second</html>' }))
        })
          .then(async (r2) => {
            check('R7a', '上传进行中再来一个 PUT → 409 busy', r2.status === 409 && (await r2.json()).error === 'busy', String(r2.status))
          })
          .finally(() => {
            req.end(body.subarray(8))
          })
      }, 120)
    })
    check('R7b', '先到的那个 PUT 正常完成 → 200', first.status === 200, JSON.stringify(first))
    check('R7c', '409 的第二个没覆盖先到的那个', fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8') === '<html>slow</html>')
  }

  // R8：超过 24MB 正文 → 413（放在最后：服务端提前回绝、不读剩余正文，会把这条 keep-alive 连接掐掉，
  // 后面的请求复用它会 ECONNRESET）
  {
    const huge = Buffer.alloc(25 * 1024 * 1024, 0x20)
    const res = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-encoding': 'identity' },
      body: huge
    })
    check('R8', '正文超过 24MB → 413 too_large', res.status === 413 && (await res.json()).error === 'too_large', String(res.status))
  }

  // R10：DeskKeys.has 只读不登记
  {
    const k2 = new relayMod.DeskKeys(path.join(ROOT, 'data2'))
    const before = k2.has(DESK_ID)
    const after = k2.has(DESK_ID)
    check('R10', 'DeskKeys.has：没登记过返回 false 且不顺手登记', before === false && after === false && k2.size === 0, JSON.stringify({ before, after, size: k2.size }))
  }

  await closeRelay(relay)

  // R9：鉴权（密钥错 / 没密钥 / 未登记的 id / 正对照）——打真 relay-node index.ts 进程，不在判据里复刻路由
  await realRelayAuthTests()
}

/* ── R9：真 relay-node 进程（index.ts 的 putPage 鉴权） ───────────────────── */

let relayIndexBundle = ''

const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex')

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

/** 等 promise 或 ms 超时（超时不留下未清理的定时器，免得拖住脚本退出）。 */
function waitOr(ms, promise) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms)
    promise.then(() => {
      clearTimeout(t)
      resolve(true)
    })
  })
}

async function realRelayAuthTests() {
  const publicDir = path.join(ROOT, 'real-public')
  const dataDir = path.join(ROOT, 'real-data')
  writeDir(publicDir, OLD)
  fs.mkdirSync(dataDir, { recursive: true })
  // 预先把 DESK_ID 登记好：desks.json 是「id → 密钥 sha256」的表（见 apps/relay-node/src/keys.ts）
  fs.writeFileSync(path.join(dataDir, 'desks.json'), JSON.stringify({ [DESK_ID]: sha256Hex(KEY) }))

  const port = await freePort()
  const child = spawn(process.execPath, [relayIndexBundle], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, PUBLIC_DIR: publicDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  realRelayChild = child
  let out = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (out += c))
  let exitCode
  const exited = new Promise((resolve) =>
    child.once('exit', (code) => {
      exitCode = code
      resolve(code)
    })
  )
  const base = `http://127.0.0.1:${port}`

  // 等就绪：index.ts 监听成功后 /healthz 回 200；子进程提前退出立刻判失败（别把没起来当成通过）
  const t0 = Date.now()
  let ready = false
  while (Date.now() - t0 < 15000) {
    if (exitCode !== undefined) break
    try {
      const r = await fetch(`${base}/healthz`)
      if (r.status === 200) {
        ready = true
        break
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 60))
  }
  check('R9-ready', '真 relay-node 进程已起且 /healthz 就绪', ready, ready ? base : `exit=${exitCode} 输出：${out.slice(-300)}`)
  if (!ready) {
    if (child.exitCode === null) child.kill()
    await waitOr(2000, exited)
    realRelayChild = null
    return
  }

  try {
    // 鉴权在读正文之前就回绝，所以这里不带正文（带了正文服务端提前关连接，Node fetch 可能抛 ECONNRESET）
    const wrong = await fetch(`${base}/page/${DESK_ID}`, { method: 'PUT', headers: { authorization: 'Bearer wrong-key' } })
    check('R9a', '密钥不对 → 403 forbidden', wrong.status === 403 && (await wrong.json()).error === 'forbidden')
    const none = await fetch(`${base}/page/${DESK_ID}`, { method: 'PUT' })
    check('R9b', '没带密钥 → 401 auth', none.status === 401)
    const unknown = await fetch(`${base}/page/desk-never-seen-01`, { method: 'PUT', headers: { authorization: `Bearer ${KEY}` } })
    check(
      'R9c',
      '没登记过的桌面 id → 403 forbidden（不能自带密钥顶上来）',
      unknown.status === 403 && (await unknown.json()).error === 'forbidden',
      String(unknown.status)
    )
    const desks = JSON.parse(fs.readFileSync(path.join(dataDir, 'desks.json'), 'utf8'))
    check(
      'R9d',
      '未登记的 id 没被顺手写进 desks.json（登记表仍只有原来那一台）',
      !Object.prototype.hasOwnProperty.call(desks, 'desk-never-seen-01') && Object.keys(desks).length === 1 && desks[DESK_ID] === sha256Hex(KEY),
      JSON.stringify(desks)
    )
    // 正对照：已登记 id + 正确密钥 → 走通 putPage 换页（证明前面几条 403 不是服务一律回绝）
    const res = await fetch(`${base}/page/${DESK_ID}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: gz(payloadOf(NEW))
    })
    const body = await res.json()
    check(
      'R9e',
      '已登记 id + 正确密钥 → 200 { build } 且 public 目录换成新页',
      res.status === 200 && body.build === fpOf2(NEW) && fpOf(publicDir) === fpOf2(NEW),
      JSON.stringify({ status: res.status, body })
    )
  } finally {
    if (child.exitCode === null) child.kill()
    const done = await waitOr(3000, exited)
    if (!done && child.exitCode === null) child.kill('SIGKILL')
    realRelayChild = null
  }
}

/* ── D：桌面侧 syncRelayPage ──────────────────────────────────────────────── */

let pageSyncBundle = ''
const CONTROL = '__RP__'
const mobileRoot = path.join(ROOT, 'mobile')

function freshPageSync(over) {
  const C = { mobileRoot, httpCalls: [], httpImpl: null, httpGate: null, ...over }
  globalThis[CONTROL] = C
  delete require.cache[require.resolve(pageSyncBundle)]
  const mod = require(pageSyncBundle).pagesync
  return { mod, C }
}

async function relayWith(files, name) {
  const dir = path.join(ROOT, `public-${name}`)
  writeDir(dir, files)
  const r = await startRelay(dir, path.join(ROOT, `data-${name}`))
  r.keys.verify(DESK_ID, KEY)
  r.dir = dir
  return r
}

async function desktopTests() {
  writeDir(mobileRoot, NEW)
  // D1：指纹与中转同口径
  {
    const { mod } = freshPageSync({})
    const local = mod.pageBuild()
    check('D1', '桌面端 pageBuild 与中转 buildFingerprint 同口径', local === fpOf2(NEW) && local === relayMod.buildFingerprint(mobileRoot), JSON.stringify({ local, relay: relayMod.buildFingerprint(mobileRoot) }))
  }

  // 每个场景起一个独立中转（PageStore 自己缓存指纹，改目录只该经它的 put 发生）
  const rSame = await relayWith(NEW, 'same')
  const rDiff = await relayWith(OLD, 'diff')
  const rBad = await relayWith(OLD, 'badkey')
  const rNorm = await relayWith(NEW, 'norm')

  // D2：远端一致 → same，不 PUT
  {
    rSame.log.length = 0
    const { mod, C } = freshPageSync({})
    const r = await mod.syncRelayPage({ relayUrl: rSame.url, deskId: DESK_ID, key: KEY })
    check('D2a', '远端指纹与本机一致 → same', r === 'same', r)
    check('D2b', 'same 时只发了 GET /page/version，没有 PUT', rSame.log.length === 1 && rSame.log[0].method === 'GET' && rSame.log[0].path === '/page/version', JSON.stringify(rSame.log))
    check('D2c', 'httpFetch 调用的是规范化后的地址', C.httpCalls[0] === `${rSame.url}/page/version`, JSON.stringify(C.httpCalls))
  }

  // D3 / D4：远端不同 → pushed，真把中转目录换掉；再调 → skipped
  {
    rDiff.log.length = 0
    const { mod } = freshPageSync({})
    const r = await mod.syncRelayPage({ relayUrl: rDiff.url, deskId: DESK_ID, key: KEY })
    check('D3a', '远端指纹不同 → pushed', r === 'pushed', r)
    const put = rDiff.log.find((l) => l.method === 'PUT')
    check('D3b', 'PUT 带 Bearer 密钥与 gzip', !!put && put.auth === `Bearer ${KEY}` && put.enc === 'gzip', JSON.stringify(put))
    check('D3c', '中转 public 目录换成了本机手机页', fpOf(rDiff.dir) === fpOf2(NEW) && fs.readFileSync(path.join(rDiff.dir, 'sw.js'), 'utf8') === NEW['sw.js'])
    check('D3d', '跨实现往返：中转 build() === 桌面 pageBuild()', rDiff.store.build() === fpOf2(NEW) && rDiff.store.build() === mod.pageBuild(), JSON.stringify({ relay: rDiff.store.build(), local: mod.pageBuild() }))

    rDiff.log.length = 0
    const again = await mod.syncRelayPage({ relayUrl: rDiff.url, deskId: DESK_ID, key: KEY })
    check('D4a', '同一中转已推过 → skipped', again === 'skipped', again)
    check('D4b', 'skipped 时一个请求都没发', rDiff.log.length === 0, JSON.stringify(rDiff.log))
  }

  // D5：密钥不对 → failed，且失败不入表（换对密钥后还能推）
  {
    rBad.log.length = 0
    const { mod } = freshPageSync({})
    const bad = await mod.syncRelayPage({ relayUrl: rBad.url, deskId: DESK_ID, key: 'wrong-key-xyz' })
    check('D5a', '密钥不对 → failed（不抛异常）', bad === 'failed', bad)
    const good = await mod.syncRelayPage({ relayUrl: rBad.url, deskId: DESK_ID, key: KEY })
    check('D5b', '失败不入表：换对密钥再调能推上去', good === 'pushed' && fpOf(rBad.dir) === fpOf2(NEW), good)
  }

  // D6：回执指纹不符 → failed
  {
    const { mod } = freshPageSync({
      httpImpl: async (u) => {
        if (u.endsWith('/page/version')) return new Response(JSON.stringify({ build: 'aaaaaaaaaaaaaaaa' }), { status: 200 })
        return new Response(JSON.stringify({ build: 'bbbbbbbbbbbbbbbb' }), { status: 200 })
      }
    })
    const r = await mod.syncRelayPage({ relayUrl: 'https://fake.test', deskId: DESK_ID, key: KEY })
    check('D6', '中转回执指纹与本地不一致 → failed', r === 'failed', r)
  }

  // D7：本机没有手机页 → skipped，不发请求
  {
    const emptyRoot = path.join(ROOT, 'mobile-empty')
    fs.mkdirSync(emptyRoot, { recursive: true })
    const { mod, C } = freshPageSync({ mobileRoot: emptyRoot })
    const r = await mod.syncRelayPage({ relayUrl: 'https://fake.test', deskId: DESK_ID, key: KEY })
    check('D7', '本机没有手机页 → skipped 且不发请求', r === 'skipped' && C.httpCalls.length === 0 && mod.pageBuild() === null, JSON.stringify({ r, calls: C.httpCalls }))
  }

  // D8：地址无效 → failed
  {
    const { mod, C } = freshPageSync({})
    const r = await mod.syncRelayPage({ relayUrl: 'not a url', deskId: DESK_ID, key: KEY })
    check('D8', '中转地址无效 → failed 且不发请求', r === 'failed' && C.httpCalls.length === 0, r)
  }

  // D9：地址规范化（末尾斜杠 / ws://）与网络错误
  {
    const { mod } = freshPageSync({})
    const r1 = await mod.syncRelayPage({ relayUrl: `${rNorm.url}/`, deskId: DESK_ID, key: KEY })
    const r2 = await mod.syncRelayPage({ relayUrl: rNorm.url.replace('http://', 'ws://'), deskId: DESK_ID, key: KEY })
    check('D9a', '末尾斜杠的地址同样能用（same）', r1 === 'same', r1)
    check('D9b', 'ws:// 地址规范化后同样能用（same）', r2 === 'same', r2)
    const { mod: mod2 } = freshPageSync({
      httpImpl: async () => {
        throw new Error('ECONNREFUSED')
      }
    })
    const r3 = await mod2.syncRelayPage({ relayUrl: 'http://127.0.0.1:1', deskId: DESK_ID, key: KEY })
    check('D9c', '中转连不上 → failed（不抛异常）', r3 === 'failed', r3)
  }

  await Promise.all([rSame, rDiff, rBad, rNorm].map(closeRelay))
}

/* ── S：静态接线 ──────────────────────────────────────────────────────────── */

function staticTests() {
  const phoneSrc = stripComments(fs.readFileSync(path.join(WEB, 'phone.ts'), 'utf8'))
  const adapterSrc = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const linkSrc = stripComments(fs.readFileSync(path.join(SRC, 'mobile', 'link.ts'), 'utf8'))

  // S1 / S1b：phone.ts 的 onState 回调里，只有 state === 'on' 且填了 relayUrl 才调 syncRelayPage
  {
    const at = phoneSrc.indexOf("if (state === 'on'")
    const lineStart = at < 0 ? -1 : phoneSrc.lastIndexOf('\n', at) + 1
    const lineEnd = at < 0 ? -1 : phoneSrc.indexOf('\n', at)
    const line = at < 0 ? '' : phoneSrc.slice(lineStart, lineEnd === -1 ? phoneSrc.length : lineEnd)
    const condEnd = at < 0 ? -1 : line.indexOf(')', at - lineStart)
    const cond = at < 0 || condEnd < 0 ? '' : line.slice(at - lineStart, condEnd + 1)
    const braceInLine = at < 0 ? -1 : line.indexOf('{', at - lineStart)
    const block = braceInLine < 0 ? null : sliceBraced(phoneSrc, lineStart + braceInLine)
    const calls = (phoneSrc.match(/syncRelayPage\(/g) || []).length
    const inBlock = block ? (block.match(/syncRelayPage\(/g) || []).length : 0
    check(
      'S1',
      "phone.ts 在 onState 的 'on' 且填了 relayUrl 时调 syncRelayPage：`if (state === 'on'` 那一行含 this.settings.relayUrl，块内调 syncRelayPage",
      at >= 0 && line.includes('this.settings.relayUrl') && inBlock >= 1,
      JSON.stringify({ line: line.trim(), inBlock })
    )
    check(
      'S1b',
      'relayUrl 为空不调 syncRelayPage：条件是合取（同一行含 this.settings.relayUrl、不含 ||），且全文件的 syncRelayPage 调用都在该 if 块内',
      at >= 0 && !!block && cond.includes('this.settings.relayUrl') && !cond.includes('||') && calls > 0 && calls === inBlock,
      JSON.stringify({ cond, calls, inBlock })
    )
  }

  // S2：adapter.ts 版本不匹配回 code: 'version'
  check('S2', "adapter.ts 版本不匹配回 code: 'version'", /code:\s*'version'/.test(adapterSrc))

  // S3：link.ts 的 case 'err'（明文帧 onPlain 与加密帧两处）都认 code === 'version' → kind: 'version'
  {
    const lines = linkSrc.split('\n')
    const blocks = []
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*case 'err':\s*$/.test(lines[i])) continue
      const indent = lines[i].match(/^\s*/)[0].length
      let j = i + 1
      while (j < lines.length) {
        const l = lines[j]
        const lIndent = l.match(/^\s*/)[0].length
        if (l.trim() !== '' && lIndent <= indent && /^(case\s|default\s*:)/.test(l.trim())) break
        j += 1
      }
      blocks.push(lines.slice(i, j).join('\n'))
    }
    check(
      'S3',
      "手机端 link.ts 的 case 'err'（明文帧 / 加密帧两处）都认 code === 'version' → kind: 'version'",
      blocks.length === 2 && blocks.every((b) => b.includes("code === 'version'") && b.includes("kind: 'version'")),
      JSON.stringify({ cases: blocks.length })
    )
  }
}

/* ── 主流程 ───────────────────────────────────────────────────────────────── */

let relayMod = {}

const BREAK_WANT = {
  'no-fingerprint-check': ['R4a'],
  'no-path-validation': ['R5-../evil.txt'],
  'no-busy-guard': ['R7a'],
  'no-keys-has-guard': ['R9c', 'R9d'],
  'no-remote-compare': ['D2a'],
  'no-pushed-set': ['D4a'],
  'no-auth-header': ['D3a'],
  'wrong-fingerprint': ['D1']
}

async function main() {
  // 1) 中转侧模块（PageStore / DeskKeys / buildFingerprint）
  const relayBundle = await buildBundle({
    entryCode: [
      `export * as PageStoreNs from ${JSON.stringify(path.join(RELAY, 'page.ts'))}`,
      `export { PageStore, buildFingerprint } from ${JSON.stringify(path.join(RELAY, 'page.ts'))}`,
      `export { DeskKeys } from ${JSON.stringify(path.join(RELAY, 'keys.ts'))}`
    ].join('\n')
  })
  relayMod = require(relayBundle)

  // 1b) 真 relay-node 进程（index.ts）：R9 打它真正的 putPage 鉴权
  relayIndexBundle = await buildBundle({
    entryCode: `export * as relayIndex from ${JSON.stringify(path.join(RELAY, 'index.ts'))}`
  })

  // 2) 桌面侧模块：./server 与 ../../../http 走桩（mobileRoot 指到临时夹具、httpFetch 用 Node 真 fetch）
  pageSyncBundle = await buildBundle({
    entryCode: `export * as pagesync from ${JSON.stringify(path.join(WEB, 'page-sync.ts'))}`,
    stubs: {
      './server': 'exports.mobileRoot = () => globalThis.__RP__.mobileRoot\n',
      '../../../http':
        'exports.httpFetch = async (url, init) => { const C = globalThis.__RP__; C.httpCalls.push(String(url)); if (C.httpGate) await C.httpGate; if (C.httpImpl) return C.httpImpl(String(url), init); return fetch(String(url), init) }\n'
    }
  })

  await relayTests()
  await desktopTests()
  staticTests()

  console.log(`\n结果：PASS ${R.pass} / FAIL ${R.fail}`)
  if (!BREAK) process.exit(R.fail > 0 ? 1 : 0)
  const want = BREAK_WANT[BREAK]
  const red = new Set(R.results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
