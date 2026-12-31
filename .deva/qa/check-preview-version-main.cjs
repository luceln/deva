#!/usr/bin/env node
/**
 * #246 同源（手机端）判据·主进程侧：`WebDelivered.preview.updatedAt` 版本戳随视图投影下发。
 *
 * 测产品真身（esbuild 打包 views.ts + previews.ts 后 import，不在判据里复刻逻辑）：
 *   P1 投影带版本：会话里登记的预览经 `toWebRange` 投影成 `file.preview`，带 `updatedAt`（number），
 *      与 `preview.json` 里这一版的值一致（不是 undefined / 0）。
 *   P2 重新登记后版本变：同一 preview id 的 `updatedAt` 变了（模拟重新登记 / 产物更新），
 *      再投影一次得到的 `file.preview.updatedAt` 跟着变（手机端缓存键因此换新）。
 *   P3 必有字段：所有 `file.preview` 都带 number 型 `updatedAt`（无 preview 的 file 不要求）。
 *   P4 同版稳定：同一份登记连续投影两次，`updatedAt` 完全相同（同版连开不重拉）。
 *
 * 反向注入：`--break=no-version`（views.ts 不填 updatedAt、写死 0）→ P1 / P2 / P3 必红。
 *
 * 用法：
 *   node .deva/qa/check-preview-version-main.cjs
 *   node .deva/qa/check-preview-version-main.cjs --break=no-version
 * 退出码：0 全通过（反向则「对应断言确实变红」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require(path.join(path.resolve(__dirname, '..', '..'), 'node_modules', 'esbuild'))

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const OUT = path.join(QA, 'dist', 'preview-version-main')
const BUNDLE = path.join(OUT, 'bundle.cjs')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const BREAKS = ['no-version']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

let pass = 0
let fail = 0
function check(id, cond, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

/* views.ts 的相对依赖里，只有 previews / deliverables / display 在投影路径上真用到，其它打桩。 */
const VIRTUAL = {
  electron: `module.exports = { ipcMain: { handle() {} }, BrowserWindow: class { constructor() { throw new Error('no window in QA') } }, app: { getPath: () => globalThis.__PVM.home, isPackaged: false } }`,
  config: `exports.getDevaHome = () => globalThis.__PVM.home`,
  'chat-store': `exports.getSession = () => undefined`,
  store: `exports.listBots = () => []`,
  lan: `exports.lanAddresses = () => ['192.168.1.10']`,
  deliverables: `exports.deliveredEntries = () => ({ entries: globalThis.__PVM.entries || [] })\nexports.usablePath = (p) => typeof p === 'string' && p.length > 0`,
  display: `exports.readDisplayLevel = () => 'all'`
}

function stubPlugin() {
  const norm = (s) => String(s ?? '').replace(/\\/g, '/')
  return {
    name: 'stub',
    setup(b) {
      // electron
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'vstub' }))
      // previews.ts 的四个相对依赖
      const pv = (imp) => norm(imp).endsWith('/main/services/previews.ts')
      b.onResolve({ filter: /^\.\/(config|chat-store)$/ }, (a) => (pv(a.importer) ? { path: a.path.slice(2), namespace: 'vstub' } : undefined))
      b.onResolve({ filter: /^\.\/remote\/(store|web\/lan)$/ }, (a) =>
        pv(a.importer) ? { path: a.path.replace(/^\.\/remote\//, '').replace('web/lan', 'lan'), namespace: 'vstub' } : undefined
      )
      // views.ts 的相对依赖
      const vw = (imp) => norm(imp).endsWith('/main/services/remote/web/views.ts')
      b.onResolve({ filter: /^\.\/display$/ }, (a) => (vw(a.importer) ? { path: 'display', namespace: 'vstub' } : undefined))
      b.onResolve({ filter: /^\.\.\/\.\.\/(tasks|deliverables|chat-store|thinking-anchor|members|attachments|config|model-resolve|personas)$/ }, (a) => {
        if (!vw(a.importer)) return undefined
        const name = a.path.slice('../../'.length)
        return { path: name, namespace: 'vstub' }
      })
      b.onLoad({ filter: /.*/, namespace: 'vstub' }, (a) => ({
        contents: VIRTUAL[a.path] ?? 'module.exports = {}',
        loader: 'js'
      }))
    }
  }
}

function breakPlugin() {
  return {
    name: 'break',
    setup(b) {
      if (BREAK !== 'no-version') return
      b.onLoad({ filter: /remote[\\/]web[\\/]views\.ts$/ }, (a) => {
        const src = fs.readFileSync(a.path, 'utf8')
        const anchor = '        updatedAt: p.updatedAt'
        if (!src.includes(anchor)) throw new Error('break no-version 锚点没命中')
        return { contents: src.replace(anchor, '        updatedAt: 0'), loader: 'ts' }
      })
    }
  }
}

async function build() {
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, 'entry.ts')
  fs.writeFileSync(
    entry,
    `export { toWebRange } from ${JSON.stringify(path.join(SRC, 'main/services/remote/web/views.ts'))}\n` +
      `export * as previews from ${JSON.stringify(path.join(SRC, 'main/services/previews.ts'))}\n`
  )
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    logLevel: 'silent',
    plugins: [breakPlugin(), stubPlugin()]
  })
}

function writePreview(home, sid, id, updatedAt, source) {
  const dir = path.join(home, 'previews', sid, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>v</body></html>')
  fs.writeFileSync(
    path.join(dir, 'preview.json'),
    JSON.stringify({ v: 1, id, sessionId: sid, kind: 'mobile', source, createdAt: 1000, updatedAt, stamp: 'qa' }, null, 2)
  )
}

async function main() {
  console.log('\n== 构建（真实 views.ts + previews.ts） ==')
  await build()
  const mod = require(BUNDLE)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-pvm-'))
  try {
    const sid = 'sess1'
    const id = 'mobile'
    const source = path.join(home, 'proj', 'out', 'mobile-preview', 'index.html')
    globalThis.__PVM = { home, entries: [source] }
    writePreview(home, sid, id, 1111, source)

    const msgs = [
      {
        role: 'assistant',
        blocks: [{ kind: 'tool', id: 'tool1', name: 'present_files', status: 'ok', args: { paths: [source] } }]
      }
    ]
    const previewOf = (out) => {
      const files = []
      for (const m of out) for (const p of m.parts ?? []) if (p.k === 'file' && p.file?.preview) files.push(p.file.preview)
      return files[0]
    }

    console.log('\n== P1 投影带版本 ==')
    const pv1 = previewOf(mod.toWebRange(msgs, 0, msgs.length, false, sid))
    check('P1a', !!pv1, JSON.stringify(pv1))
    check('P1b', !!pv1 && typeof pv1.updatedAt === 'number' && pv1.updatedAt === 1111, JSON.stringify(pv1?.updatedAt))

    console.log('\n== P4 同版稳定 ==')
    const pv1b = previewOf(mod.toWebRange(msgs, 0, msgs.length, false, sid))
    check('P4', !!pv1 && pv1.updatedAt === pv1b?.updatedAt, JSON.stringify([pv1?.updatedAt, pv1b?.updatedAt]))

    console.log('\n== P2 重新登记后版本变 ==')
    writePreview(home, sid, id, 2222, source)
    const pv2 = previewOf(mod.toWebRange(msgs, 0, msgs.length, false, sid))
    check('P2', !!pv2 && pv2.updatedAt === 2222 && pv2.updatedAt !== pv1.updatedAt, JSON.stringify([pv1?.updatedAt, pv2?.updatedAt]))

    console.log('\n== P3 必有字段 ==')
    const allFiles = []
    for (const m of mod.toWebRange(msgs, 0, msgs.length, false, sid)) for (const p of m.parts ?? []) if (p.k === 'file') allFiles.push(p.file)
    const withPv = allFiles.filter((f) => f.preview)
    check(
      'P3',
      withPv.length > 0 && withPv.every((f) => typeof f.preview.updatedAt === 'number' && Number.isFinite(f.preview.updatedAt)),
      JSON.stringify(withPv.map((f) => f.preview.updatedAt))
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }

  console.log(`\n共 ${pass} 通过 / ${fail} 失败`)
  const wantRed = BREAK === 'no-version'
  if (wantRed) {
    const red = fail > 0
    console.log(red ? `==RESULT== break=${BREAK} 确实变红（${fail} 条失败）` : `==RESULT== break=${BREAK} 没变色！`)
    process.exit(red ? 0 : 1)
  }
  console.log(fail === 0 ? '==RESULT== all pass' : '==RESULT== failed')
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
