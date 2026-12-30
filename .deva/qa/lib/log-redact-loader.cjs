/**
 * 产品脱敏实现 `apps/desktop/src/main/services/log-redact.ts` 的打包加载器（QA 侧）。
 *
 * 为什么要有这一层：QA 证据日志（`stdout.log` / `stderr.log`）落盘前必须走**同一套**秘密规则，
 * 不许在 `.deva/qa/` 里另写一份（两套正则必然漂移：产品加了一条、QA 漏一条就是泄密面）。
 * `log-redact.ts` 是纯函数模块（无 import、无 electron、无 I/O），用 esbuild 打进 cjs 直接 require，
 * 沿 `proc-exec-loader.cjs` 的同一套做法（临时入口 ts + 打包到 dist + require 后删中间产物）。
 *
 * 缓存：同一进程只打包一次。缓存的是**进行中的 promise**——并发调用共用同一次打包，
 * 不会各自写同一个临时文件互相删掉（旧实现只缓存结果，两个并发调用会撞在 `bundle-<pid>.cjs` 上）。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const QA = path.resolve(__dirname, '..')
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const DIST = path.join(QA, 'dist', 'log-redact')

let inflight = null
let counter = 0

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const tag = `${process.pid}-${++counter}`
  const entry = path.join(DIST, `entry-${tag}.ts`)
  const out = path.join(DIST, `bundle-${tag}.cjs`)
  fs.writeFileSync(entry, `export * as R from ${JSON.stringify(path.join(SRC_MAIN, 'log-redact'))}\n`)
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
  const mod = require(out).R
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  if (!mod || typeof mod.redact !== 'function') {
    throw new Error('log-redact 加载失败：打包产物里没有 redact()（产品导出已变？）')
  }
  return mod
}

/**
 * @returns {Promise<{redact:(text:string)=>string, redactValue:(v:unknown)=>unknown}>}
 */
function loadLogRedact() {
  if (!inflight) {
    inflight = build().catch((e) => {
      inflight = null // 失败不缓存，下次可重试
      throw e
    })
  }
  return inflight
}

module.exports = { loadLogRedact }
