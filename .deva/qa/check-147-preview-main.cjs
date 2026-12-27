#!/usr/bin/env node
/**
 * #147 判据：主进程侧原型预览托管 / plus_preview 清单帧 / 失败回滚 / 路径校验 / gz 超限提示。
 * （#163 起：源目录取交付文件所在目录、failed job 不压住更晚登记的 ready、判定只留一处）
 *
 * 测产品真身（esbuild 打包后 import，不在判据里复刻逻辑）：
 *   A 接线：caps 含 preview、pushPlusSnapshot 顺序（caps → plus_preview → 看板 …）、onPreviewsChanged 订阅、
 *      deliverables:inspect 与 agent-loop 调 autoHostDeliveredPreview、协议字段（PlusPreviewItem）、
 *      tools.ts 交付入口用 previews.ts 的 previewKindOfSource（无本地重复判定）、
 *      present_files 工具描述自带原型路径约定（out/mobile-preview/index.html、out/pc-preview/index.html、prototype-preview）
 *   F PreviewFeed（真 DeltaFeed）：空清单发 `items: []`、items 每次全量、rev 单调递增、
 *      状态没变不发帧、无连接不发帧且不耗 rev
 *   B previews.ts（真 ensurePreview / autoHostDeliveredPreview）：幂等复用不重复 build（同 preview 复用，
 *      目录里的标记文件还在）、并发同键只跑一次、ready 项带 sid/tool/index/kind、构建失败失败态带错误文案
 *      并回滚（旧预览仍可用、不留 .tmp 半成品）、登记内容来自交付文件所在目录（不是应用自带 out/ 的诱饵）、
 *      source 缺失 / 相对路径回落应用自带 out/、failed job 残留不压住 ready、building 仍以 job 为准
 *   C 内网 server 预览路由：无 preview → 404 不 500、`..` / 编码 `..` / 反斜杠穿越 → 403、元数据不外泄
 *   D sendDelivered：正常 gz 下发、单文件 gz 超 30MB → 明确提示、登记时已知压不了 → 回发送原因
 *   E #170 失败恢复：failed job 5 分钟 TTL（含 building 不过期）、ensurePreview 成功清同键 failed job、
 *      retryPreview（非法 id / 不存在会话 rejected、找不到 source not-built、已登记 / 边车 / 消息三种 source 都能重登）、
 *      自动重试防抖（刚失败不重试、过 10 秒才重试）、plus_chat_act 的 preview-retry 帧契约
 *
 * 用量：
 *   node .deva/qa/check-147-preview-main.cjs
 *   node .deva/qa/check-147-preview-main.cjs --break=no-cache-reuse|no-rollback|no-path-check|legacy-src-dir|failed-job-wins|ready-beats-building|no-failed-ttl|no-retry-debounce|no-retry-clear-job|duplicate-preview-kind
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
/* 应用自带的 out/<kind>-preview（bundle 的 __dirname/..）：放「诱饵」内容（#163）。
   以前 fixture 把交付文件也造在这里，与应用的 out/ 重合，掩盖了「源目录写死成应用 out/」的 bug。 */
const APP_MOBILE_SRC = path.join(OUT_DESKTOP, 'mobile-preview', 'index.html')
const APP_PC_SRC = path.join(OUT_DESKTOP, 'pc-preview', 'index.html')
const APP_DECOY_MOBILE = '<!doctype html><html><body>app-bundled-mobile-decoy</body></html>'
const APP_DECOY_PC = '<!doctype html><html><body>app-bundled-pc-decoy</body></html>'
/* 用户项目里的交付目录（#163）：交付路径在另一个项目目录下，登记结果必须来自这里（不是应用自带 out/）。 */
const PROJ = path.join(OUT, 'proj-a')
const MOBILE_SRC_DIR = path.join(PROJ, 'out', 'mobile-preview')
const PC_SRC_DIR = path.join(PROJ, 'out', 'pc-preview')
const MOBILE_SRC = path.join(MOBILE_SRC_DIR, 'index.html')
const PC_SRC = path.join(PC_SRC_DIR, 'index.html')
const MOBILE_V1 = '<!doctype html><html><body>proj-mobile-v1</body></html>'
const PC_V1 = '<!doctype html><html><body>proj-pc-v1</body></html>'
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const BREAKS = [
  'no-cache-reuse',
  'no-rollback',
  'no-path-check',
  'legacy-src-dir',
  'failed-job-wins',
  'ready-beats-building',
  'no-failed-ttl',
  'no-retry-debounce',
  'no-retry-clear-job',
  'duplicate-preview-kind'
]
const BREAK_TARGET = {
  'no-cache-reuse': ['B2'],
  'no-rollback': ['B4c'],
  'no-path-check': ['C2', 'C3', 'C4'],
  'legacy-src-dir': ['B1b'],
  'failed-job-wins': ['B8a2'],
  'ready-beats-building': ['B8b'],
  'no-failed-ttl': ['E1b'],
  'no-retry-debounce': ['E4a'],
  'no-retry-clear-job': ['E2'],
  'duplicate-preview-kind': ['A13']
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
  /* #163：把源目录退回「永远用应用自带的 out/<kind>-preview」（bug 前的实现）→ 登记结果变成诱饵内容，B1b 红。 */
  if (BREAK === 'legacy-src-dir' && file.endsWith('/main/services/previews.ts')) {
    const a = `function sourceDirOf(kind: PreviewKind, srcName: string, source: string | undefined): string {
  if (source && isAbsolute(source) && previewKindOfSource(source) === kind) return dirname(resolve(source))
  return resolve(join(__dirname, '..', srcName))
}`
    if (!src.includes(a)) throw new Error('break legacy-src-dir 锚点没命中')
    return src.replace(
      a,
      `function sourceDirOf(kind: PreviewKind, srcName: string, source: string | undefined): string {
  return resolve(join(__dirname, '..', srcName))
}`
    )
  }
  /* #163：恢复「job 永远覆盖 ready」（bug 前的实现）→ failed job 残留压住重新登记的 ready，B8a 红。 */
  if (BREAK === 'failed-job-wins' && file.endsWith('/remote/web/preview.ts')) {
    const a = `    if (j.status === 'failed' && prev && prev.status === 'ready' && prev.updatedAt >= j.updatedAt) continue\n`
    if (!src.includes(a)) throw new Error('break failed-job-wins 锚点没命中')
    return src.replace(a, '')
  }
  /* #163：去掉「只让 failed 让位」这个前提（ready 更新就压过一切）→ building 被 ready 压掉，B8b 红。 */
  if (BREAK === 'ready-beats-building' && file.endsWith('/remote/web/preview.ts')) {
    const a = `    if (j.status === 'failed' && prev && prev.status === 'ready' && prev.updatedAt >= j.updatedAt) continue`
    if (!src.includes(a)) throw new Error('break ready-beats-building 锚点没命中')
    return src.replace(a, `    if (prev && prev.status === 'ready' && prev.updatedAt >= j.updatedAt) continue`)
  }
  /* #170：去掉 failed job 的 TTL 过滤 → 过期的 failed job 仍在 previewItems / job 表里，E1b 红。 */
  if (BREAK === 'no-failed-ttl' && file.endsWith('/main/services/previews.ts')) {
    const a = `    if (j.status === 'failed' && now - j.updatedAt > PREVIEW_FAILED_TTL_MS) {`
    if (!src.includes(a)) throw new Error('break no-failed-ttl 锚点没命中')
    return src.replace(a, `    if (false) {`)
  }
  /* #170：去掉自动重试的防抖窗口 → 刚失败的 job 在 retryFailedPreviews 里也立刻重跑，E4a 红。 */
  if (BREAK === 'no-retry-debounce' && file.endsWith('/main/services/previews.ts')) {
    const a = `      if (now - j.updatedAt < PREVIEW_RETRY_DEBOUNCE_MS) continue\n`
    if (!src.includes(a)) throw new Error('break no-retry-debounce 锚点没命中')
    return src.replace(a, '')
  }
  /* #170：ensurePreview 成功时不再清同键 failed job → 直接 ensurePreview 后 failed job 残留，E2 红。 */
  if (BREAK === 'no-retry-clear-job' && file.endsWith('/main/services/previews.ts')) {
    const a = `      jobs.delete(\`\${sessionId}/\${id}\`)\n`
    if (!src.includes(a)) throw new Error('break no-retry-clear-job 锚点没命中')
    return src.replace(a, '')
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
  deliverables: `exports.deliveredPath = (sid, tool, index) => { const fn = globalThis.__QA147.deliveredPath; return typeof fn === 'function' ? fn(sid, tool, index) : null }\nexports.revealDelivered = async () => 'invalid'`,
  'office-text': `exports.officeText = () => null`,
  chat: `exports.getChatRuntime = () => globalThis.__QA147.rt ?? {}`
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
        const imp = norm(a.importer)
        if (!imp.endsWith('/remote/web/files.ts') && !imp.endsWith('/remote/web/chat-act.ts')) return undefined
        const name = a.path.slice('../../'.length)
        return { path: name, namespace: 'vstub' }
      })
      /* #170：chat-act.ts 只用到 getChatRuntime（retryPreview 与 chat-runtime 无关），整个 chat.ts 不必进 bundle。 */
      build.onResolve({ filter: /^\.\.\/\.\.\/chat$/ }, (a) =>
        norm(a.importer).endsWith('/remote/web/chat-act.ts') ? { path: 'chat', namespace: 'vstub' } : undefined
      )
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
      build.onLoad({ filter: /remote[\\/]web[\\/]preview\.ts$/ }, (a) => ({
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
export * as chatActMod from ${JSON.stringify(p('main/services/remote/web/chat-act.ts'))}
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
  /* #163：原型判定只留 previews.ts 一处；tools.ts 的交付入口直接调 previewKindOfSource，不再自带一份 */
  const tl = stripComments(fs.readFileSync(path.join(SRC, 'main/services/tools.ts'), 'utf8'))
  check(
    'A8',
    'tools.ts 交付入口用 previews.ts 的 previewKindOfSource（无本地重复判定）',
    !/previewKindOfDelivered/.test(tl) &&
      /const kind = previewKindOfSource\(abs\)/.test(tl) &&
      /import \{[^}]*previewKindOfSource[^}]*\} from '\.\/previews'/.test(tl)
  )
  /* #162 配套：模型不先加载 prototype-preview 技能也能从工具描述里知道原型路径约定（技能清单常驻的只有 description） */
  const pfd = (tl.match(/name: 'present_files',\s*\n?\s*description:\s*'([\s\S]*?)',\s*\n\s*inputSchema/) || [])[1] || ''
  check(
    'A9',
    'present_files 描述写明两个原型路径与 prototype-preview 技能',
    pfd.includes('out/mobile-preview/index.html') &&
      pfd.includes('out/pc-preview/index.html') &&
      pfd.includes('prototype-preview') &&
      /自动登记/.test(pfd),
    pfd.slice(-140)
  )
  /* #170：失败恢复的接线（adapter 的 hello / refresh 触发自动重试；chat-act 接 preview-retry；协议加动作不加能力名） */
  const ca = stripComments(fs.readFileSync(path.join(SRC, 'main/services/remote/web/chat-act.ts'), 'utf8'))
  check(
    'A10',
    'adapter：hello 与 refresh 都在快照前调 retryFailedPreviews()（不 await，握手指令不阻塞）',
    /import \{[^}]*\bretryFailedPreviews\b[^}]*\} from '\.\.\/\.\.\/previews'/.test(ad) &&
      (ad.match(/retryFailedPreviews\(\)\s*\n\s*await this\.pushPlusSnapshot\(conn\)/g) || []).length === 2 &&
      (ad.match(/retryFailedPreviews\(\)/g) || []).length === 2
  )
  check(
    'A11',
    'chat-act：ACT_KEYS 含 preview-retry，case 调 retryPreview 并区分 rejected（帧级 fail）/ done（data 回执）',
    /\n  'preview-retry'\n\]/.test(ca) &&
      /import \{ retryPreview \} from '\.\.\/\.\.\/previews'/.test(ca) &&
      /case 'preview-retry':/.test(ca) &&
      /const r = await retryPreview\(sid, /.test(ca) &&
      /if \(r\.status === 'rejected'\) return fail\(r\.error, r\.message\)/.test(ca) &&
      /return ok\(kind, \{\s*\n\s*ok: r\.ok,/.test(ca)
  )
  check(
    'A12',
    '协议：PlusChatAct 新增 preview-retry { id: string }，不新开 PlusFeature（chat 已覆盖）',
    /\| \{ k: 'preview-retry'; id: string \}/.test(rwp) &&
      /export type PlusFeature = 'board' \| 'board-write'[^\n]*\| 'chat' \|[^\n]*'chat-bg'/.test(rwp)
  )
  /* 原型入口判定单源（#170 界面成员遗留）：只在 shared/previews.ts 定义，main 重导出 import，renderer 交付卡与 dev-mock 都直接 import。
     --break=duplicate-preview-kind 会在内存里给 previews.ts 追加一份定义，模拟「又手写一份」→ A13 红。 */
  const sharedPv = stripComments(
    (() => {
      const s = fs.readFileSync(path.join(SRC, 'shared/previews.ts'), 'utf8')
      return BREAK === 'duplicate-preview-kind'
        ? s + '\nexport function previewKindOfSource(source: string): PreviewKind | null { return null }\n'
        : s
    })()
  )
  const rcard = stripComments(fs.readFileSync(path.join(SRC, 'renderer/src/features/chat/DeliverablesCard.tsx'), 'utf8'))
  const rmock = stripComments(fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/bridge.ts'), 'utf8'))
  check(
    'A13',
    'previewKindOfSource 只在 shared/previews.ts 定义；main 重导出 import，renderer 交付卡与 dev-mock 都从 shared import（无第二份实现）',
    (sharedPv.match(/function previewKindOfSource\(/g) || []).length === 1 &&
      !/function previewKindOfSource\(/.test(pv) &&
      /import \{[^}]*\bpreviewKindOfSource\b[^}]*\} from '\.\.\/\.\.\/shared\/previews'/.test(pv) &&
      !/function previewKindOfSource\(/.test(rcard) &&
      /from '\.\.\/\.\.\/\.\.\/\.\.\/shared\/previews'/.test(rcard) &&
      !/function previewKindOfSource\(/.test(rmock) &&
      /from '\.\.\/\.\.\/\.\.\/shared\/previews'/.test(rmock) &&
      !fs.existsSync(path.join(SRC, 'renderer/src/features/chat/deliver-preview-kind.ts'))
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
  check(
    'B1b',
    '登记内容来自交付文件所在目录（#163：不是应用自带 out/mobile-preview 的诱饵）',
    fs.existsSync(path.join(dir1, 'index.html')) && fs.readFileSync(path.join(dir1, 'index.html'), 'utf8') === MOBILE_V1,
    JSON.stringify({ got: fs.existsSync(path.join(dir1, 'index.html')) ? fs.readFileSync(path.join(dir1, 'index.html'), 'utf8') : null, want: MOBILE_V1 })
  )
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
  check(
    'B5',
    '产物不存在：返回 not-built，failed 文案给产物路径约定（不写死本仓构建脚本名），不建半成品目录',
    nb?.ok === false &&
      nb.error === 'not-built' &&
      nb.message.includes('out/mobile-preview/index.html') &&
      !/build:mobile-preview/.test(nb.message) &&
      nbJob?.status === 'failed' &&
      !fs.existsSync(path.join(HOME_MAIN, 'previews', 's3')),
    JSON.stringify(nb)
  )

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

  /* #163 兼容：source 缺失 / 不是绝对路径（IPC 手动调用、老调用方）→ 退回应用自带 out/<kind>-preview */
  const fb1 = await P.ensurePreview('s5', { kind: 'mobile', id: 'm-app', title: '手机原型' })
  const fb1Html = path.join(HOME_MAIN, 'previews', 's5', 'm-app', 'index.html')
  check(
    'B7a',
    '无 source（IPC 手动调用）→ 回落应用自带 out/mobile-preview（兼容老行为）',
    fb1.ok && fs.existsSync(fb1Html) && fs.readFileSync(fb1Html, 'utf8') === APP_DECOY_MOBILE,
    JSON.stringify({ ok: fb1.ok, got: fs.existsSync(fb1Html) ? fs.readFileSync(fb1Html, 'utf8') : null })
  )
  const relSource = path.join('proj-a', 'out', 'mobile-preview', 'index.html')
  const fb2 = await P.ensurePreview('s5', { kind: 'mobile', id: 'm-rel', source: relSource, title: '手机原型' })
  const fb2Html = path.join(HOME_MAIN, 'previews', 's5', 'm-rel', 'index.html')
  check(
    'B7b',
    'source 是相对路径（非绝对）→ 不认，回落应用自带 out/mobile-preview',
    P.previewKindOfSource(relSource) === 'mobile' &&
      fb2.ok &&
      fs.existsSync(fb2Html) &&
      fs.readFileSync(fb2Html, 'utf8') === APP_DECOY_MOBILE,
    JSON.stringify({ ok: fb2.ok, got: fs.existsSync(fb2Html) ? fs.readFileSync(fb2Html, 'utf8') : null })
  )

  /* #163 失败状态覆盖：failed job 残留不压住之后重新登记的 ready（present_files 直接调 ensurePreview，不清 job） */
  const itemsMod = mod.previewFeedMod
  const failedS3 = P.previewJobViews().find((j) => j.sessionId === 's3' && j.id === 'mobile')
  const redo = await P.ensurePreview('s3', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  const items1 = itemsMod.previewItems()
  const s3Item = items1.find((i) => i.id === 'mobile' && i.sid === 's3')
  check(
    'B8a',
    'failed job 残留 + 磁盘已有更晚登记的 ready → previewItems 用 ready（不是永久「构建失败」）',
    redo.ok &&
      failedS3?.status === 'failed' &&
      s3Item?.status === 'ready' &&
      s3Item.tool === 'tu-m' &&
      s3Item.index === 0 &&
      !items1.some((i) => i.id === 'mobile' && i.status === 'failed'),
    JSON.stringify({ redo: redo.ok, failedS3: failedS3?.status, s3Item, items: items1.map((i) => ({ id: i.id, sid: i.sid, status: i.status, updatedAt: i.updatedAt })) })
  )

  /* building 仍以 job 为准：即使磁盘 ready 的 updatedAt 比这次 job 还新（时钟回拨 / 手改元数据） */
  const meta1Path = path.join(HOME_MAIN, 'previews', 's1', 'mobile', 'preview.json')
  const meta1Orig = fs.readFileSync(meta1Path, 'utf8')
  const m1 = JSON.parse(meta1Orig)
  m1.updatedAt = Date.now() + 60000
  fs.writeFileSync(meta1Path, JSON.stringify(m1, null, 2), 'utf8')
  const pBuild = P.autoHostDeliveredPreview('s1', MOBILE_SRC)
  const during = itemsMod.previewItems().find((i) => i.id === 'mobile' && i.status === 'building')
  check(
    'B8b',
    'building 仍以 job 为准（即使磁盘 ready 的 updatedAt 更新）',
    !!pBuild && during?.status === 'building',
    JSON.stringify(itemsMod.previewItems().filter((i) => i.id === 'mobile'))
  )
  await pBuild
  fs.writeFileSync(meta1Path, meta1Orig, 'utf8')

  /* #163 让位条件（failed job 不压住更晚的 ready）：#170 起 ensurePreview 成功会清同键 job，
     这里直接造「failed job + 磁盘上更晚的 ready」（手改 meta.updatedAt 模拟 ready 登记在后）来验 preview.ts 的那条规则 */
  globalThis.__QA147.sessions.s14 = { delivered: { 'tu-fw': [MOBILE_SRC] }, messages: [] }
  const reg14 = await P.ensurePreview('s14', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  fs.renameSync(MOBILE_SRC_DIR, MOBILE_SRC_DIR + '.bak-fw')
  await P.autoHostDeliveredPreview('s14', MOBILE_SRC)
  fs.renameSync(MOBILE_SRC_DIR + '.bak-fw', MOBILE_SRC_DIR)
  const j14 = P.previewJobViews().find((j) => j.sessionId === 's14' && j.id === 'mobile')
  const meta14Path = path.join(HOME_MAIN, 'previews', 's14', 'mobile', 'preview.json')
  const meta14 = JSON.parse(fs.readFileSync(meta14Path, 'utf8'))
  meta14.updatedAt = (j14?.updatedAt ?? Date.now()) + 60000
  fs.writeFileSync(meta14Path, JSON.stringify(meta14, null, 2), 'utf8')
  const items14 = itemsMod.previewItems()
  const s14Ready = items14.find((i) => i.id === 'mobile' && i.sid === 's14')
  const s14Failed = items14.find((i) => i.id === 'mobile' && i.status === 'failed' && i.updatedAt === j14?.updatedAt)
  check(
    'B8a2',
    'failed job 残留 + 磁盘更晚登记的 ready：previewItems 用 ready（failed 让位，不永久「构建失败」）',
    reg14.ok && j14?.status === 'failed' && s14Ready?.status === 'ready' && s14Ready.tool === 'tu-fw' && !s14Failed,
    JSON.stringify({ j14, s14Ready, mobile: items14.filter((i) => i.id === 'mobile').map((i) => ({ status: i.status, sid: i.sid, updatedAt: i.updatedAt })) })
  )
}

/* ── E #170 失败恢复：TTL / 清 job / retryPreview / 自动重试 / 帧契约 ── */
async function retryTests(mod) {
  console.log('\n== E #170 失败恢复 ==')
  const P = mod.previews
  const itemsMod = mod.previewFeedMod
  globalThis.__QA147.home = HOME_MAIN
  const realNow = Date.now
  const sessions = globalThis.__QA147.sessions
  Object.assign(sessions, {
    s6: { messages: [] },
    s8: { delivered: { 'tu-f': [MOBILE_SRC] }, messages: [] },
    s10: { delivered: { 'tu-e2': [MOBILE_SRC] }, messages: [] },
    s11: { delivered: { 'tu-retry': [PC_SRC] }, messages: [] },
    s12: {
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-msg', name: 'present_files', input: { paths: ['relative.html', MOBILE_SRC] } }]
        }
      ]
    },
    s13: { delivered: { 'tu-r13': [PC_SRC] }, messages: [] }
  })

  // E1：failed job 的 5 分钟 TTL（含 building 不过期）
  fs.renameSync(MOBILE_SRC_DIR, MOBILE_SRC_DIR + '.bak-e1')
  const fail8 = await P.autoHostDeliveredPreview('s8', MOBILE_SRC)
  fs.renameSync(MOBILE_SRC_DIR + '.bak-e1', MOBILE_SRC_DIR)
  const j8 = P.previewJobViews().find((j) => j.sessionId === 's8' && j.id === 'mobile')
  const itemsFresh = itemsMod.previewItems()
  check(
    'E1a',
    '前置：failed job 未过期时在 previewItems 里',
    fail8?.ok === false &&
      j8?.status === 'failed' &&
      itemsFresh.some((i) => i.status === 'failed' && i.updatedAt === j8?.updatedAt),
    JSON.stringify({ fail8: fail8?.error, j8 })
  )
  let itemsExpired = null
  let jobsExpired = null
  try {
    const t = realNow() + P.PREVIEW_FAILED_TTL_MS + 1000
    Date.now = () => t
    itemsExpired = itemsMod.previewItems()
    jobsExpired = P.previewJobViews()
  } finally {
    Date.now = realNow
  }
  check(
    'E1b',
    'failed job 超过 5 分钟（TTL）过期：previewItems 不含它、job 表里也清掉',
    !itemsExpired.some((i) => i.status === 'failed' && i.updatedAt === j8?.updatedAt) &&
      !jobsExpired.some((j) => j.sessionId === 's8' && j.id === 'mobile'),
    JSON.stringify({ failedItems: itemsExpired.filter((i) => i.status === 'failed'), jobs: jobsExpired.filter((j) => j.sessionId === 's8') })
  )
  check('E1c', 'TTL 常量为 5 分钟', P.PREVIEW_FAILED_TTL_MS === 5 * 60 * 1000, String(P.PREVIEW_FAILED_TTL_MS))

  const p9 = P.autoHostDeliveredPreview('s9', PC_SRC)
  const j9 = P.previewJobViews().find((j) => j.sessionId === 's9' && j.id === 'pc')
  let buildingItems = null
  try {
    const t = realNow() + P.PREVIEW_FAILED_TTL_MS * 2
    Date.now = () => t
    buildingItems = itemsMod.previewItems()
  } finally {
    Date.now = realNow
  }
  check(
    'E1d',
    'building 不过期：快进 10 分钟后仍列 building',
    j9?.status === 'building' && buildingItems.some((i) => i.status === 'building' && i.updatedAt === j9?.updatedAt),
    JSON.stringify({ j9, building: buildingItems.filter((i) => i.status === 'building') })
  )
  await p9

  // E2：ensurePreview 成功清掉同键 failed job（不经过 autoHost 的删除分支）
  fs.renameSync(MOBILE_SRC_DIR, MOBILE_SRC_DIR + '.bak-e2')
  await P.autoHostDeliveredPreview('s10', MOBILE_SRC)
  fs.renameSync(MOBILE_SRC_DIR + '.bak-e2', MOBILE_SRC_DIR)
  const j10 = P.previewJobViews().find((j) => j.sessionId === 's10' && j.id === 'mobile')
  const redo10 = await P.ensurePreview('s10', { kind: 'mobile', source: MOBILE_SRC, title: '手机原型' })
  const gone10 = !P.previewJobViews().some((j) => j.sessionId === 's10' && j.id === 'mobile')
  check(
    'E2',
    'ensurePreview 成功后清掉同键 failed job',
    j10?.status === 'failed' && redo10.ok && gone10,
    JSON.stringify({ j10: j10?.status, ok: redo10.ok, gone10 })
  )

  // E3：retryPreview 的入参校验与 source 反查
  const rBadId = await P.retryPreview('s6', 'bogus')
  check('E3a', 'retryPreview(id 不是 mobile/pc) → rejected invalid', rBadId.status === 'rejected' && rBadId.error === 'invalid' && !!rBadId.message, JSON.stringify(rBadId))
  const rBadSid = await P.retryPreview('../x', 'mobile')
  check('E3b', 'retryPreview(会话编号不合法) → rejected invalid', rBadSid.status === 'rejected' && rBadSid.error === 'invalid', JSON.stringify(rBadSid))
  const rNoSess = await P.retryPreview('no-such-session', 'mobile')
  check('E3c', 'retryPreview(会话不存在) → rejected not-found', rNoSess.status === 'rejected' && rNoSess.error === 'not-found', JSON.stringify(rNoSess))
  const rNoSrc = await P.retryPreview('s6', 'mobile')
  check(
    'E3d',
    'retryPreview(无登记也没交付记录) → done ok:false not-built，message 说明产物未构建 / 没有交付记录',
    rNoSrc.status === 'done' &&
      rNoSrc.ok === false &&
      rNoSrc.error === 'not-built' &&
      /还没构建/.test(rNoSrc.message || '') &&
      /没有它的交付记录/.test(rNoSrc.message || ''),
    JSON.stringify(rNoSrc)
  )
  const rReg = await P.retryPreview('s1', 'mobile')
  check('E3e', 'retryPreview：source 取自已登记预览的 preview.json（s1/mobile）→ done ok:true', rReg.status === 'done' && rReg.ok === true, JSON.stringify(rReg))
  const rSide = await P.retryPreview('s11', 'pc')
  check(
    'E3f',
    'retryPreview：未登记时从会话边车 delivered 找 source（s11/pc）→ 成功登记',
    rSide.status === 'done' && rSide.ok === true && P.listPreviewsSync('s11').some((p) => p.id === 'pc' && p.source === PC_SRC),
    JSON.stringify({ rSide, list: P.listPreviewsSync('s11').map((p) => p.id) })
  )
  const rMsg = await P.retryPreview('s12', 'mobile')
  check(
    'E3g',
    'retryPreview：无边车时从消息里 present_files 调用参数找 source（s12/mobile）→ 成功登记',
    rMsg.status === 'done' && rMsg.ok === true && P.listPreviewsSync('s12').some((p) => p.id === 'mobile' && p.source === MOBILE_SRC),
    JSON.stringify({ rMsg, list: P.listPreviewsSync('s12').map((p) => p.id) })
  )

  // E4：自动重试防抖（retryFailedPreviews）
  fs.renameSync(PC_SRC_DIR, PC_SRC_DIR + '.bak-e4')
  await P.autoHostDeliveredPreview('s13', PC_SRC)
  fs.renameSync(PC_SRC_DIR + '.bak-e4', PC_SRC_DIR)
  const j13a = P.previewJobViews().find((j) => j.sessionId === 's13' && j.id === 'pc')
  P.retryFailedPreviews()
  const j13b = P.previewJobViews().find((j) => j.sessionId === 's13' && j.id === 'pc')
  check(
    'E4a',
    '刚失败的 job（未过 10 秒防抖窗口）：retryFailedPreviews 不重试，仍 failed 且 updatedAt 未变',
    j13a?.status === 'failed' && j13b?.status === 'failed' && j13b.updatedAt === j13a.updatedAt,
    JSON.stringify({ a: j13a, b: j13b })
  )
  let j13c = null
  try {
    const t = realNow() + P.PREVIEW_RETRY_DEBOUNCE_MS + 1000
    Date.now = () => t
    P.retryFailedPreviews()
    j13c = P.previewJobViews().find((j) => j.sessionId === 's13' && j.id === 'pc')
  } finally {
    Date.now = realNow
  }
  check(
    'E4b',
    '超过 10 秒防抖窗口的 failed job：retryFailedPreviews 触发重试（同步进 building）',
    j13c?.status === 'building',
    JSON.stringify(j13c)
  )
  let settled = false
  for (let i = 0; i < 100 && !settled; i++) {
    await sleep(20)
    settled = !P.previewJobViews().some((j) => j.sessionId === 's13' && j.id === 'pc') && P.listPreviewsSync('s13').some((p) => p.id === 'pc')
  }
  check(
    'E4c',
    '自动重试成功后 s13/pc 已登记 ready 且 job 移除',
    settled,
    JSON.stringify({ jobs: P.previewJobViews().filter((j) => j.sessionId === 's13'), list: P.listPreviewsSync('s13').map((p) => p.id) })
  )
  check('E4d', '防抖常量为 10 秒', P.PREVIEW_RETRY_DEBOUNCE_MS === 10000, String(P.PREVIEW_RETRY_DEBOUNCE_MS))

  // E5：plus_chat_act 的 preview-retry 帧契约（chat-act 真身）
  const ca = mod.chatActMod
  const act = async (sid, payload) => {
    const frames = []
    ca.handlePlusChatAct((f) => frames.push(f), 'rid-e5', sid, payload)
    for (let i = 0; i < 100 && !frames.length; i++) await sleep(20)
    return frames[0]
  }
  const fNoSrc = await act('s6', { k: 'preview-retry', id: 'mobile' })
  check(
    'E5a',
    'preview-retry 帧：找不到 source → ok:true 回执，data = { ok:false, error: not-built, message }',
    fNoSrc?.t === 'plus_chat_act_result' &&
      fNoSrc.rid === 'rid-e5' &&
      fNoSrc.ok === true &&
      fNoSrc.k === 'preview-retry' &&
      fNoSrc.data?.ok === false &&
      fNoSrc.data?.error === 'not-built' &&
      typeof fNoSrc.data?.message === 'string' &&
      fNoSrc.data.message.length > 0,
    JSON.stringify(fNoSrc)
  )
  const fBad = await act('s6', { k: 'preview-retry', id: 'nope' })
  check('E5b', 'preview-retry 帧：id 不认 → ok:false error invalid', fBad?.ok === false && fBad.error === 'invalid' && !!fBad.message, JSON.stringify(fBad))
  const fNoSess = await act('no-such-session', { k: 'preview-retry', id: 'mobile' })
  check('E5c', 'preview-retry 帧：会话不存在 → ok:false error not-found', fNoSess?.ok === false && fNoSess.error === 'not-found', JSON.stringify(fNoSess))
  const fOk = await act('s1', { k: 'preview-retry', id: 'mobile' })
  check(
    'E5d',
    'preview-retry 帧：有 source → ok:true，data = { ok:true }（不带 error / message）',
    fOk?.ok === true &&
      fOk.k === 'preview-retry' &&
      fOk.data?.ok === true &&
      !('error' in (fOk.data || {})) &&
      !('message' in (fOk.data || {})),
    JSON.stringify(fOk)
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
  fs.mkdirSync(path.dirname(APP_MOBILE_SRC), { recursive: true })
  fs.mkdirSync(path.dirname(APP_PC_SRC), { recursive: true })
  fs.mkdirSync(MOBILE_SRC_DIR, { recursive: true })
  fs.mkdirSync(PC_SRC_DIR, { recursive: true })
  fs.mkdirSync(HOME_MAIN, { recursive: true })
  fs.mkdirSync(HOME_FEED, { recursive: true })
  // 应用自带的 out/<kind>-preview（诱饵）与用户项目里的交付目录（真身）分开造（#163）
  fs.writeFileSync(APP_MOBILE_SRC, APP_DECOY_MOBILE, 'utf8')
  fs.writeFileSync(APP_PC_SRC, APP_DECOY_PC, 'utf8')
  fs.writeFileSync(MOBILE_SRC, MOBILE_V1, 'utf8')
  fs.writeFileSync(PC_SRC, PC_V1, 'utf8')

  await buildBundle()
  const mod = require(BUNDLE)

  staticTests()
  await feedTests(mod)
  await previewTests(mod)
  await retryTests(mod)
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
