'use strict'
/**
 * 判据用「真实数据副本」：把 `~/.deva-plus` 的数据拷到临时目录，判据只在副本上跑（绝不写回真实目录）。
 * check-items-index-only / check-startup-no-full-load 共用这一份（两处各抄一遍的后果是修一个坑要改两处）。
 *
 * 为什么要重试 + 逐文件拷：
 *   开发机上的 DevaPlus 可能正在跑，`data/chats/` 里的文件随时被轮转 / 改名 / 删（写盘走 tmp + rename），
 *   整目录 `cpSync` 撞上这种竞争会抛 `ENOENT`，判据就随机冒红。所以：
 *   - 目录列举、单文件拷贝都带重试（ENOENT / EBUSY / EPERM 这类瞬时错误）；
 *   - 重试后仍 ENOENT 的**源文件**跳过并记进 `skipped`（它已经不在源盘上了）；
 *   - 副本里的 `_index.json` 再对一次账：跳过没拷到的会话条目，免得索引指向不存在的文件
 *     （否则子进程按索引开第一条会话会 ENOENT）。
 *   其它错误（ENOSPC 之类）照旧抛出去，不吞。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const TRANSIENT = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'EAGAIN'])
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** 跑 fn，瞬时错误重试 tries 次。返回 { ok, value } / { ok:false, error }；非瞬时错误直接抛。 */
function withRetry(fn, tries = 4) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return { ok: true, value: fn() }
    } catch (e) {
      last = e
      if (!e || !TRANSIENT.has(e.code)) throw e
      sleep(10 * (i + 1))
    }
  }
  return { ok: false, error: last }
}

function copyFile(src, dest, stats) {
  const r = withRetry(() => fs.copyFileSync(src, dest))
  if (r.ok) {
    stats.copied++
    return true
  }
  stats.skipped.push(path.basename(src))
  return false
}

/** 递归拷目录：先列（可重试）再逐个拷；目录读不出来就当空目录。 */
function copyTree(srcDir, destDir, stats, { skipNames = [] } = {}) {
  fs.mkdirSync(destDir, { recursive: true })
  const list = withRetry(() => fs.readdirSync(srcDir, { withFileTypes: true }), 5)
  if (!list.ok) return
  for (const ent of list.value) {
    if (skipNames.includes(ent.name)) continue
    const s = path.join(srcDir, ent.name)
    const d = path.join(destDir, ent.name)
    if (ent.isDirectory()) {
      copyTree(s, d, stats, { skipNames })
    } else if (ent.isFile()) {
      copyFile(s, d, stats)
    }
  }
}

/**
 * 拷一份 `~/.deva-plus` 的数据到临时目录。返回 `{ root, home, sessionCount, skipped }`；
 * 本机没有可用真实数据（目录不在 / 读不出 / 没有会话文件）返回 null。
 * 调用方负责在收尾时 `fs.rmSync(root, { recursive: true, force: true })`。
 */
function copyRealHome(prefix = 'deva-real-') {
  const src = path.join(os.homedir(), '.deva-plus')
  const chats = path.join(src, 'data', 'chats')
  if (!fs.existsSync(chats)) return null
  const listed = withRetry(() => fs.readdirSync(chats), 4)
  if (!listed.ok) return null
  const names = listed.value.filter((n) => n.endsWith('.json') && n !== '_index.json')
  if (!names.length) return null
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const home = path.join(root, 'devahome')
  const destChats = path.join(home, 'data', 'chats')
  fs.mkdirSync(path.dirname(destChats), { recursive: true })
  const stats = { copied: 0, skipped: [] }
  /* `_index.dirty` 是运行中实例的写盘标记，不是索引状态：带过去会让判据测「重建」而不是「读索引」。 */
  copyTree(chats, destChats, stats, { skipNames: ['_index.dirty'] })
  for (const f of ['board.json', 'config.json', 'tasks.json']) {
    const s = path.join(src, f)
    if (!fs.existsSync(s)) continue
    withRetry(() => fs.copyFileSync(s, path.join(home, f)))
  }
  if (!fs.existsSync(path.join(home, 'board.json'))) {
    fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({ version: 1, lastSeq: 0, projects: [], cards: [] }))
  }
  /* 对账：跳过没拷到的会话条目，索引不指向不存在的文件（否则子进程按索引开会话 ENOENT）。 */
  if (stats.skipped.length) {
    const idxFile = path.join(destChats, '_index.json')
    const read = withRetry(() => fs.readFileSync(idxFile, 'utf8'))
    if (read.ok) {
      try {
        const arr = JSON.parse(read.value)
        if (Array.isArray(arr)) {
          const skip = new Set(stats.skipped)
          const kept = arr.filter((m) => !skip.has(`${m && m.id}.json`))
          if (kept.length !== arr.length) fs.writeFileSync(idxFile, JSON.stringify(kept))
        }
      } catch {
        /* 索引本身坏了就不动它：判据另有损坏场景，这里只负责不丢真数据 */
      }
    }
  }
  let sessionCount = 0
  try {
    sessionCount = fs.readdirSync(destChats).filter((n) => n.endsWith('.json') && n !== '_index.json').length
  } catch {
    sessionCount = 0
  }
  return { root, home, sessionCount, skipped: stats.skipped }
}

module.exports = { copyRealHome, withRetry }
