/**
 * 共享执行器 `apps/desktop/src/main/services/proc-exec.ts` 的打包加载器（QA 侧）。
 *
 * 沿现有 esbuild 模式（见 `check-confirm-existing-draft.cjs` 的 `buildBundle`）：临时写一个只做
 * re-export 的入口 ts，打包成 cjs 到 `dist/`，require 后删掉中间产物。`proc-exec` 是纯 Node 模块
 * （只依赖 `node:child_process` + `./exec-policy`），不 import electron，所以不需要 electron 桩。
 *
 * 缓存：同一进程内只打包一次（多条判据共用，避免每处各打一份）。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const QA = path.resolve(__dirname, '..')
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const DIST = path.join(QA, 'dist', 'proc-exec')

let cached = null

/**
 * @returns {Promise<{spawnManaged:Function, execCapture:Function, EXEC_CAPTURE_BYTES:number,
 *   EXEC_KILL_GRACE_MS:number}>}
 */
async function loadProcExec() {
  if (cached) return cached
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, `entry-${process.pid}.ts`)
  const out = path.join(DIST, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, `export * as P from ${JSON.stringify(path.join(SRC_MAIN, 'proc-exec'))}\n`)
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(out).P
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  cached = mod
  return mod
}

module.exports = { loadProcExec }
