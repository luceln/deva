#!/usr/bin/env node
/**
 * #147 判据：主进程侧原型预览托管 / plus_preview 清单帧 / 失败回滚 / 路径校验 / gz 超限提示。
 *
 * 测产品真身（esbuild 打包后 import，不在判据里复刻逻辑）：
 *   A 接线：caps 含 preview、pushPlusSnapshot 顺序（caps → plus_preview → 看板 …）、onPreviewsChanged 订阅、
 *      deliverables:inspect 与 agent-loop 调 autoHostDeliveredPreview、协议字段（PlusPreviewItem）
 *   F PreviewFeed（真 DeltaFeed）：空清单发 `items: []`、items 每次全量、rev 单调递增、
 *      状态没变不发帧、无连接不发帧且不耗 rev
 *   B previews.ts（真 ensurePreview / autoHostDeliveredPreview）：幂等复用不重复 build（同 preview 复用，
 *      目录里的标记文件还在）、并发同键只跑一次、ready 项带 sid/tool/index/kind、构建失败失败态带错误文案
 *      并回滚（旧预览仍可用、不留 .tmp 半成品）
 *   C 内网 server 预览路由：无 preview → 404 不 500、`..` / 编码 `..` / 反斜杠穿越 → 403、元数据不外泄
 *   D sendDelivered：正常 gz 下发、单文件 gz 超 30MB → 明确提示、登记时已知压不了 → 回发送原因
 *
 * 用量：
 *   node .deva/qa/check-147-preview-main.cjs
 *   node .deva/qa/check-147-preview-main.cjs --break=no-cache-reuse|no-rollback|no-path-check
 * 退出码：0 全通过（反向则「对应断言确实变红」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const esbuild = require('esbuild')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const OUT = path.join(QA, 'dist', 'preview-main')
const OUT_DESKTOP = path.join(OUT, 'out')
const MAIN_DIR = path.join(OUT_DESKTOP, 'main')
const BUNDLE = path.join(MAIN_DIR, 'bundle.cjs')
const HOME_MAIN = path.join(OUT, 'deva-home')
const HOME_FEED = path.join(OUT, 'feed-home')
const MOBILE_SRC_DIR = path.join(OUT_DESKTOP, 'mobile-preview')
const PC_SRC_DIR = path.join(OUT_DESKTOP, 'pc-preview')
const MOBILE_SRC = path.join(MOBILE_SRC_DIR, 'index.html')
const PC_SRC = path.join(PC_SRC_DIR, 'index.html')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const BREAKS = ['no-cache-reuse', 'no-rollback', 'no-path-check']
const BREAK_TARGET = {
  'no-cache-reuse': ['B2'],
  'no-rollback': ['B4c'],
  'no-path-check': ['C2', 'C3', 'C4']
}
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

let pass = 0
let fail = 0
const failedList = []
function check(id, label, cond, detail) {
  const good = !!cond
  const extra = detail !== undefined ? ` :: ${detail}` : ''
  if (good) {
    pass++
    console.log(`  PASS ${id}${extra}`)
  } else {
    fail++
    failedList.push(id)
    console.log(`  FAIL ${id}${extra}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const norm = (p) => p.replace(/\\/g, '/')

globalThis.__QA147 = {
  home: HOME_MAIN,
  sessions: {},
  handlers: Object.create(null),
  deliveredPath: null
}

/* ── 反向注入：esbuild onLoad 改内存里的源码，不动磁盘 ─────────────────────────── */
function breakEdits(file, src) {
  if (!BREAK) return src
  if (BREAK === 'no-cache-reuse' && file.endsWith('/main/services/previews.ts')) {
    const a = "    if (existing && existing.stamp === stamp && existsSync(join(dir, 'index.html'))) {"
    if (!src.includes(a)) throw new Error('break no-cache-reuse 锚点没命中')
    return src.replace(a, a.replace('if (existing', 'if (false && existing'))
  }
  if (BREAK === 'no-rollback' && file.endsWith('/main/services/previews.ts')) {
    const a = `    } catch (e) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      // 旧目录挪开了但新目录没换成：挪回去，保证旧预览仍然可用。
      if (movedOld && !existsSync(dir)) await fs.rename(old, dir).catch(() => undefined)
      throw e
    }`
    if (!src.includes(a)) throw new Error('break no-rollback 锚点没命中')
    return src.replace(a, `    } catch (e) {
      throw e
    }`)
  }
  if (BREAK === 'no-path-check' && file.endsWith('/remote/web/server.ts')) {
    const a1 = String.raw`  if (path.includes('\0') || path.includes('\\')) {`
    const a2 = "  if (path.split('/').some((seg) => seg === '..')) {"
    if (!src.includes(a1) || !src.includes(a2)) throw new Error('break no-path-check 锚点没命中')
    return src.replace(a1, '  if (false) {').replace(a2, '  if (false) {')
  }
  return src
}

const VIRTUAL = {
  electron: `module.exports = {
  ipcMain: { handle(ch, fn) { (globalThis.__QA147.handlers ||= {})[ch] = fn } },
  BrowserWindow: class { constructor() { throw new Error('no window in QA') } },
  app: { getPath: () => globalThis.__QA147.home, isPackaged: false }
}`,
  config: `exports.getDevaHome = () => globalThis.__QA147.home`,
  'chat-store': `exports.getSession = (id) => (globalThis.__QA147.sessions || {})[id]`,
  store: `exports.listBots = () => []`,
  lan: `exports.lanAddresses = () => ['192.168.1.10']`,
  attachments: `exports.stageUploadedFile = () => {}`,
  'attachment-image': `exports.attachmentImage = () => null`,
  deliverables: `exports.deliveredPath = (sid, tool, index) => { const fn = globalThis.__QA147.deliveredPath; return typeof fn === 'function' ? fn(sid, tool, index) : null }`,
  'office-text': `exports.officeText = () => null`
}

function stubPlugin() {
  return {
    name: 'stub-electron',
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'vstub' }))
      build.onResolve({ filter: /^ws$/ }, () => ({ path: 'ws', external: true }))
      build.onResolve({ filter: /^\.\/config$/ }, (a) =>
        norm(a.importer).endsWith('/main/services/previews.ts') ? { path: 'config', namespace: 'vstub' } : undefined
      )
      build.onResolve({ filter: /^\.\/chat-store$/ }, (a) =>
        norm(a.importer).endsWith('/main/services/previews.ts') ? { path: 'chat-store', namespace: 'vstub' } : undefined
      )
      build.onResolve({ filter: /^\.\/remote\/store$/ }, (a) =>
        norm(a.importer).endsWith('/main/services/previews.ts') ? { path: 'store', namespace: 'vstub' } : undefined
      )
      build.onResolve({ filter: /^\.\/remote\/web\/lan$/ }, (a) =>
        norm(a.importer).endsWith('/main/services/previews.ts') ? { path: 'lan', namespace: 'vstub' } : undefined
      )
      build.onResolve({ filter: /^\.\.\/\.\.\/(attachments|attachment-image|deliverables|office-text)$/ }, (a) => {
        if (!norm(a.importer).endsWith('/remote/web/files.ts')) return undefined
        const name = a.path.slice('../../'.length)
        return { path: name, namespace: 'vstub' }
      })
      build.onLoad({ filter: /.*/, namespace: 'vstub' }, (a) => ({
        contents: VIRTUAL[a.path] ?? 'module.exports = {}',
        loader: 'js'
      }))
      build.onLoad({ filter: /services[\\/]previews\.ts$/ }, (a) => ({
        contents: breakEdits(norm(a.path), fs.readFileSync(a.path, 'utf8')),
        loader: 'ts'
      }))
      build.onLoad({ filter: /remote[\\/]web[\\/]server\.ts$/ }, (a) => ({
        contents: breakEdits(norm(a.path), fs.readFileSync(a.path, 'utf8')),
        loader: 'ts'
      }))
    }
  }
}

/* 修正：previews.ts 里的 './remote/web/lan' 让默认 esbuild 解析，但 stub 掉配置等后 lan 自身没问题。 */
function rewriteEntry() {
  const p = (x) => norm(path.join(SRC, x))
  return `export * as previews from ${JSON.stringify(p('main/services/previews.ts'))}
export * as previewFeedMod from ${JSON.stringify(p('main/services/remote/web/preview.ts'))}
export * as serverMod from ${JSON.stringify(p('main/services/remote/web/server.ts'))}
export * as filesMod from ${JSON.stringify(p('main/services/remote/web/files.ts'))}
`
}

async function buildBundle() {
  const entry = path.join(OUT, 'entry.ts')
  fs.writeFileSync(entry, rewriteEntry(), 'utf8')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    logLevel: 'silent',
    plugins: [stubPlugin()]
  })
}

/* ── A 静态接线 ─────────────────────────────────────────────── */
function staticTests() {
  console.log('\n== A 接线 ==')
  const ad = stripComments(fs.readFileSync(path.join(SRC, 'main/services/remote/web/adapter.ts'), 'utf8'))
  const rwp = stripComments(fs.readFileSync(path.join(SRC, 'shared/remote-web-plus.ts'), 'utf8'))
  const pv = stripComments(fs.readFileSync(path.join(SRC, 'main/services/previews.ts'), 'utf8'))
  const dl = stripComments(fs.readFileSync(path.join(SRC, 'main/services/deliverables.ts'), 'utf8'))
  const al = stripComments(fs.readFileSync(path.join(SRC, 'main/services/agent-loop.ts'), 'utf8'))
  const pf = stripComments(fs.readFileSync(path.join(SRC, 'main/services/remote/web/preview.ts'), 'utf8'))
  const fl = stripComments(fs.readFileSync(path.join(SRC, 'main/services/remote/web/files.ts'), 'utf8'))

  check('A1', "caps features 含 'preview'", /features:\s*\[[^\]]*'preview'[^\]]*\]/.test(ad))
  check(
    'A2',
    'pushPlusSnapshot：caps 之后紧接着发 plus_preview 快照，且整个快照序列只发一次',
    /conn\.send\(this\.capsFrame\(\)\)\n\s*this\.previewFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/.test(ad) &&
      (ad.match(/this\.previewFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []).length === 1
  )
  check(
    'A3',
    'adapter 订阅 onPreviewsChanged → previewFeed.schedule；stop 里 previewFeed.stop',
    /onPreviewsChanged\(\(\) => this\.previewFeed\.schedule\(\)\)/.test(ad) && /this\.previewFeed\.stop\(\)/.test(ad)
  )
  check(
    'A4',
    'preview.ts：清单来自 listAllPreviewsSync + previewLocatorSync，ready 项带 sid/tool/index/kind',
    /listAllPreviewsSync/.test(pf) &&
      /previewLocatorSync/.test(pf) &&
      /status: 'ready', sid: p\.sessionId, tool: loc\.tool, index: loc\.index/.test(pf) &&
      /kind/.test(pf)
  )
  check(
    'A5',
    '会话内自动托管：deliverables:inspect 与 agent-loop 都调 autoHostDeliveredPreview',
    /autoHostDeliveredPreview\(sessionId, p\)/.test(dl) && /autoHostDeliveredPreview\(sessionId, p\)/.test(al)
  )
  check(
    'A6',
    '协议：plus_preview 帧与 PlusPreviewItem（三态 + updatedAt + error + sid/tool/index/kind）',
    /\{ t: 'plus_preview'; k: 'list'; rev\?: number; items: PlusPreviewItem\[\] \}/.test(rwp) &&
      /export interface PlusPreviewItem \{[\s\S]*?status: 'building' \| 'ready' \| 'failed'[\s\S]*?updatedAt: number[\s\S]*?error\?: string[\s\S]*?sid\?: string[\s\S]*?tool\?: string[\s\S]*?index\?: number[\s\S]*?kind\?: PreviewKind/.test(
        rwp
      )
  )
  check(
    'A7',
    'failed 错误提示来自 gzipNote（超 30MB / 含外部资源），不是静默回落',
    /gzipSkip/.test(pv) && /gzipNote/.test(pv) && /PREVIEW_GZIP_MAX_BYTES/.test(fl)
  )
}

/* ── F PreviewFeed ──────────────────────────────────────────── */
async function feedTests(mod) {
  console.log('\n== F PreviewFeed ==')
  const { PreviewFeed } = mod.previewFeedMod
  const { ensurePreview } = mod.previews
  globalThis.__QA147.home = HOME_FEED
  globalThis.__QA147.sessions = {
    sf: { delivered: { tf: [MOBILE_SRC, PC_SRC] }, messages: [] }
  }
  const sent = []
  let connected = true
  const feed = new PreviewFeed(() => (connected ? (f) => sent.push(f) : null))

  feed.snapshotTo((f) => sent.push(f))
  const f1 = sent[0]
  check('F1', '首份快照是 plus_preview 清单帧，空清单显式 items: []', f1?.t === 'plus_preview' && f1.k === 'list' && Array.isArray(f1.items) && f1.items.length === 0, JSON.stringify(f1))
  check('F1b', '快照带数字 rev', typeof f1?.rev === 'number' && Number.isInteger(f1.rev) && f1.rev >= 1, String(f1?.rev))

  const e1 = await ensurePreview('sf', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  check('F2a', '登记后清单从空变 1 条（前置）', e1.ok, JSON.stringify(e1.error))
  feed.schedule()
  await sleep(380)
  const f2 = sent[1]
  check(
    'F2b',
    '状态变化推全量 items：ready 项带 sid/tool/index/kind',
    f2?.t === 'plus_preview' &&
      f2.k === 'list' &&
      f2.items.length === 1 &&
      f2.items[0].status === 'ready' &&
      f2.items[0].sid === 'sf' &&
      f2.items[0].tool === 'tf' &&
      f2.items[0].index === 0 &&
      f2.items[0].kind === 'mobile',
    JSON.stringify(f2?.items?.[0])
  )
  check('F3', 'rev 单调递增', f2.rev > f1.rev, `${f1.rev} -> ${f2.rev}`)

  feed.schedule()
  await sleep(380)
  check('F4', '状态没变再 schedule 不发帧、不耗 rev', sent.length === 2, `frames=${sent.length}`)

  // 断连期间变化：不发帧，也不耗 rev；重连后快照拿当前全量
  connected = false
  await ensurePreview('sf', { kind: 'pc', source: PC_SRC, title: 'PC 原型' })
  feed.schedule()
  await sleep(380)
  check('F5', '无连接时变化不发帧', sent.length === 2, `frames=${sent.length}`)
  connected = true
  feed.snapshotTo((f) => sent.push(f))
  const f6 = sent[2]
  check(
    'F6',
    '重连快照：rev 紧接上次发过的帧 +1（无连接的变化没耗 rev），items 全量 2 条',
    f6?.rev === f2.rev + 1 && f6.items.length === 2,
    `rev=${f6?.rev} 期望=${f2.rev + 1} items=${f6?.items?.length}`
  )
  check(
    'F7',
    '每帧 items 都是全量数组（不是增量 diff），rev 严格递增',
    sent.every((f) => Array.isArray(f.items)) && sent.every((f, i) => i === 0 || f.rev > sent[i - 1].rev)
  )
  feed.stop()
  globalThis.__QA147.home = HOME_MAIN
}

/* ── B previews ─────────────────────────────────────────────── */
async function previewTests(mod) {
  console.log('\n== B previews / 自动托管 ==')
  const P = mod.previews
  globalThis.__QA147.home = HOME_MAIN
  globalThis.__QA147.sessions = {
    s1: { delivered: { 'tu-m': [MOBILE_SRC] }, messages: [] },
    s2: { delivered: { 'tu-p': [PC_SRC] }, messages: [] },
    s3: { delivered: { 'tu-m': [MOBILE_SRC] }, messages: [] }
  }

  const r1 = await P.ensurePreview('s1', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  check('B1', '首次登记成功：落盘 index.html / gz / 元数据，gzip=true', r1.ok && r1.reused === false && r1.preview.gzip === true, JSON.stringify(r1))

  const dir1 = path.join(HOME_MAIN, 'previews', 's1', 'mobile')
  const marker = path.join(dir1, 'qa-marker.txt')
  fs.writeFileSync(marker, 'keep', 'utf8')
  const gz1 = path.join(dir1, 'preview.html.gz')
  const gzM = fs.statSync(gz1).mtimeMs
  const r2 = await P.ensurePreview('s1', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  check(
    'B2',
    '同 preview 幂等复用：reused=true、不重拷产物（标记文件还在、gz 没被改写）',
    r2.ok && r2.reused === true && fs.existsSync(marker) && fs.statSync(gz1).mtimeMs === gzM,
    JSON.stringify({ reused: r2.reused, marker: fs.existsSync(marker) })
  )

  // 自动托管：并发同键只跑一次；立即进 building；成功后转 ready 并带定位
  fs.writeFileSync(MOBILE_SRC, '<!doctype html><html><body>v2</body></html>', 'utf8')
  const p1 = P.autoHostDeliveredPreview('s1', MOBILE_SRC)
  const p2 = P.autoHostDeliveredPreview('s1', MOBILE_SRC)
  const building = P.previewJobViews().find((j) => j.sessionId === 's1' && j.id === 'mobile')
  check('B3a', 'autoHostDeliveredPreview 并发同 (sid,id) 返回同一个 Promise（只跑一次）', !!p1 && p1 === p2, String(p1 === p2))
  check('B3b', '托管进行中出现在 job 表（building）', building?.status === 'building', JSON.stringify(building))
  const rr = await p1
  check('B3c', '托管成功：写回新产物、job 移除', rr.ok && rr.reused === false && !P.previewJobViews().some((j) => j.sessionId === 's1' && j.id === 'mobile'), JSON.stringify(rr))
  const ready = P.listAllPreviewsSync().find((p) => p.sessionId === 's1' && p.id === 'mobile')
  const loc = P.previewLocatorSync('s1', MOBILE_SRC)
  check(
    'B3d',
    '清单定位：previewLocatorSync 由会话边车 delivered 给出 tool/index',
    !!ready && !!loc && loc.tool === 'tu-m' && loc.index === 0,
    JSON.stringify(loc)
  )
  check('B3e', 'previewKindOfSource 只认 out/{mobile,pc}-preview/index.html', P.previewKindOfSource(MOBILE_SRC) === 'mobile' && P.previewKindOfSource(PC_SRC) === 'pc' && P.previewKindOfSource(path.join(OUT, 'other.html')) === null)
  /* 无边车老会话：入参混合（相对路径 / 非字符串 / 绝对路径）按原始下标找，不因前面不可用项前移（与 deliveredPath 同口径） */
  globalThis.__QA147.sessions.s4 = {
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-old', name: 'present_files', input: { paths: ['out/rel.html', 42, MOBILE_SRC] } }]
      }
    ]
  }
  const locOld = P.previewLocatorSync('s4', MOBILE_SRC)
  check(
    'B3f',
    '无边车老会话混合入参：previewLocatorSync 按原始下标定位（第 2 项，不是过滤后的第 0 项）',
    locOld?.tool === 'tu-old' && locOld.index === 2,
    JSON.stringify(locOld)
  )
  check('B3g', '相对路径项不参与匹配（「只认绝对路径」）', P.previewLocatorSync('s4', 'out/rel.html') === null)

  // 失败回滚：旧预览保持可用、不留半成品
  const rOld = await P.ensurePreview('s2', { kind: 'pc', source: PC_SRC, title: 'PC 原型' })
  check('B4a', '先有一份可用旧预览（前置）', rOld.ok, JSON.stringify(rOld.error))
  const oldHtml = fs.readFileSync(PC_SRC, 'utf8')
  fs.writeFileSync(PC_SRC, '<!doctype html><html><body>v2-bad</body></html>', 'utf8')
  fs.mkdirSync(path.join(PC_SRC_DIR, 'preview.json'), { recursive: true }) // 让 staging 里 writeMeta 失败（EISDIR）
  const bad = await P.autoHostDeliveredPreview('s2', PC_SRC)
  const pcDir = path.join(HOME_MAIN, 'previews', 's2', 'pc')
  const leftovers = fs.readdirSync(path.join(HOME_MAIN, 'previews', 's2')).filter((n) => n.startsWith('.'))
  const failJob = P.previewJobViews().find((j) => j.sessionId === 's2' && j.id === 'pc')
  check('B4b', '构建失败：返回 ok:false 并留下 failed 状态与错误文案', bad?.ok === false && failJob?.status === 'failed' && !!failJob.error, JSON.stringify(failJob))
  check('B4c', '失败回滚：不留 .tmp 半成品目录', leftovers.length === 0, JSON.stringify(leftovers))
  check('B4d', '失败回滚：旧预览仍在且内容还是旧版', fs.existsSync(path.join(pcDir, 'index.html')) && fs.readFileSync(path.join(pcDir, 'index.html'), 'utf8') === oldHtml)
  fs.rmSync(path.join(PC_SRC_DIR, 'preview.json'), { recursive: true, force: true })
  fs.writeFileSync(PC_SRC, oldHtml, 'utf8')

  // 产物不存在：not-built 并记 failed，不留目录
  fs.renameSync(MOBILE_SRC_DIR, MOBILE_SRC_DIR + '.bak')
  const nb = await P.autoHostDeliveredPreview('s3', MOBILE_SRC)
  fs.renameSync(MOBILE_SRC_DIR + '.bak', MOBILE_SRC_DIR)
  const nbJob = P.previewJobViews().find((j) => j.sessionId === 's3' && j.id === 'mobile')
  check('B5', '产物不存在：返回 not-built，failed 带构建命令提示，不建半成品目录', nb?.ok === false && nb.error === 'not-built' && /build:mobile-preview/.test(nb.message) && nbJob?.status === 'failed' && !fs.existsSync(path.join(HOME_MAIN, 'previews', 's3')), JSON.stringify(nb))

  // 路径校验（previews.ts 白名单）
  check(
    'B6',
    'previewDir 路径穿越 / 非法 id 一律 null',
    P.previewDir('../../etc', 'mobile') === null &&
      P.previewDir('..', 'mobile') === null &&
      P.previewDir('s1', '../mobile') === null &&
      P.previewDir('s1', 'a/b') === null &&
      P.previewLocatorSync('../s1', MOBILE_SRC) === null
  )
}

/* ── C 内网 server 预览路由 ──────────────────────────────────── */
function httpGet(port, rawPath) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d.toString()))
      res.on('end', () => resolve({ status: res.statusCode || 0, body }))
    })
    req.on('error', (e) => resolve({ status: 0, body: String(e.message) }))
    req.setTimeout(3000, () => req.destroy())
    req.end()
  })
}

async function serverTests(mod) {
  console.log('\n== C server 预览路由 ==')
  const serverMod = mod.serverMod
  const PORT = Number(process.env.QA147_PORT || 18147)
  const sink = { attach: () => ({ onText() {}, onClose() {} }) }
  const lan = await serverMod.startLanServer(PORT, sink)
  try {
    const ok = await httpGet(PORT, '/preview/s1/mobile/')
    check('C0', '已登记预览可打开（200）', ok.status === 200 && /<!doctype html>/i.test(ok.body), `status=${ok.status}`)
    const missing = await httpGet(PORT, '/preview/s1/no-such-preview/')
    check('C1', '无 preview 返回 404 且不是 500', missing.status === 404 && !(missing.status >= 500), `status=${missing.status} body=${missing.body.slice(0, 40)}`)
    const t1 = await httpGet(PORT, '/preview/s1/mobile/../../../etc/passwd')
    check('C2', '`..` 路径穿越被拒（403）', t1.status === 403, `status=${t1.status}`)
    const t2 = await httpGet(PORT, '/preview/s1/mobile/%2e%2e/%2e%2e/secret')
    check('C3', '百分号编码的 `..` 穿越被拒（403）', t2.status === 403, `status=${t2.status}`)
    const t3 = await httpGet(PORT, '/preview/s1/mobile/%5c..%5csecret')
    check('C4', '反斜杠穿越被拒（403）', t3.status === 403, `status=${t3.status}`)
    const meta = await httpGet(PORT, '/preview/s1/mobile/preview.json')
    const gz = await httpGet(PORT, '/preview/s1/mobile/preview.html.gz')
    check('C5', '元数据与 gz 副本不经静态路由外泄（404）', meta.status === 404 && gz.status === 404, `meta=${meta.status} gz=${gz.status}`)
  } finally {
    await lan.close()
  }
}

/* ── D sendDelivered gz 下发与超限提示 ───────────────────────── */
async function fileTests(mod) {
  console.log('\n== D sendDelivered ==')
  const files = mod.filesMod
  const P = mod.previews
  globalThis.__QA147.home = HOME_MAIN
  globalThis.__QA147.deliveredPath = () => MOBILE_SRC
  const gzPath = path.join(HOME_MAIN, 'previews', 's1', 'mobile', 'preview.html.gz')
  const metaPath = path.join(HOME_MAIN, 'previews', 's1', 'mobile', 'preview.json')

  const mk = (layout) => {
    const frames = []
    return files.sendDelivered({ rid: 'rid-1', sid: 's1', tool: 'tu-m', index: 0 }, (f) => frames.push(f)).then(() => frames)
  }
  const gzBuf = require('zlib').gzipSync(Buffer.from(fs.readFileSync(MOBILE_SRC, 'utf8'), 'utf8'))
  fs.writeFileSync(gzPath, gzBuf)
  const okFrames = await mk()
  check(
    'D0',
    '登记了 gzip 的原型：下发 application/gzip 字节（file ok + chunk）',
    okFrames[0]?.t === 'file' && okFrames[0].ok === true && okFrames[0].mime === 'application/gzip' && okFrames.some((f) => f.t === 'file_chunk'),
    JSON.stringify(okFrames[0])
  )

  fs.truncateSync(gzPath, P.PREVIEW_GZIP_MAX_BYTES + 1)
  const overFrames = await mk()
  const over = overFrames[0]
  check(
    'D1',
    '单文件 gz 超过 30MB：拒绝下发并提示「请在电脑上查看」',
    over?.t === 'file' && over.ok === false && /30MB/.test(over.message || '') && /电脑上查看/.test(over.message || '') && !overFrames.some((f) => f.t === 'file_chunk'),
    JSON.stringify(over)
  )
  check('D1b', 'gz 上限常量就是 30MB', P.PREVIEW_GZIP_MAX_BYTES === 30 * 1024 * 1024, String(P.PREVIEW_GZIP_MAX_BYTES))

  // 登记时已知压不了（超限 / 含外部资源）：元数据记 gzipSkip，Info 带 gzipNote
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  delete meta.gzip
  meta.gzipSkip = 'too-large'
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8')
  fs.rmSync(gzPath, { force: true })
  const noteInfo = P.previewBySourceSync('s1', MOBILE_SRC)
  check('D2a', '元数据 gzipSkip → Info.gzipNote 带提示（不泄露为静默缺省）', noteInfo?.gzip !== true && /30MB/.test(noteInfo?.gzipNote || ''), JSON.stringify({ gzip: noteInfo?.gzip, note: noteInfo?.gzipNote }))
  const skipFrames = await mk()
  check('D2b', 'sendDelivered 按 gzipNote 回错（含「电脑上查看」），不回落去发 30MB 原文件', skipFrames[0]?.t === 'file' && skipFrames[0].ok === false && /电脑上查看/.test(skipFrames[0].message || '') && !skipFrames.some((f) => f.t === 'file_chunk'), JSON.stringify(skipFrames[0]))
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(MAIN_DIR, { recursive: true })
  fs.mkdirSync(MOBILE_SRC_DIR, { recursive: true })
  fs.mkdirSync(PC_SRC_DIR, { recursive: true })
  fs.mkdirSync(HOME_MAIN, { recursive: true })
  fs.mkdirSync(HOME_FEED, { recursive: true })
  fs.writeFileSync(MOBILE_SRC, '<!doctype html><html><body>v1</body></html>', 'utf8')
  fs.writeFileSync(PC_SRC, '<!doctype html><html><body>pc-v1</body></html>', 'utf8')

  await buildBundle()
  const mod = require(BUNDLE)

  staticTests()
  await feedTests(mod)
  await previewTests(mod)
  await serverTests(mod)
  await fileTests(mod)

  console.log(`\n${fail === 0 ? 'OK' : 'FAILED'} ${pass} passed, ${fail} failed${BREAK ? ` (break=${BREAK})` : ''}`)
  if (BREAK) {
    const targets = BREAK_TARGET[BREAK] || []
    const hit = targets.some((id) => failedList.includes(id))
    if (!hit) {
      console.log(`BREAK 未变色：${BREAK} 需要至少一条目标断言变红（${targets.join(', ')}），实际失败=${failedList.join(',') || '无'}`)
      process.exit(1)
    }
    console.log(`BREAK 生效：${failedList.join(', ')} 变红`)
    process.exit(0)
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
