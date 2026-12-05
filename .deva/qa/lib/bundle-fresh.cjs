/**
 * 判据脚本共用：**运行之前**确认自己读的 esbuild bundle 是新鲜的，否则宁可报错退出。
 *
 * ## 为什么必须有
 *
 * `.loop/artifacts/W3/` 上一轮真实踩过两次同一个坑：
 *
 * 1. **假绿**：改了 `chat-seed.ts` 之后没重建 `out/seed.cjs`，判据读的是旧产物，
 *    于是「seed id 退回两段」这个变异被四个判据同时判成通过。
 * 2. **假红**：同一次没重建，`AC6` 报 3 FAIL——被读到的是自己注入的旧产物，
 *    据此写出「AC6 无判据覆盖」这个错误结论，整轮返工。
 *
 * 两种都是「判据在验一个已经不存在的世界」。判据自己是守门人，读错对象比没有判据更糟：
 * 它会给出一个**看起来确凿**的结论，而没人会去怀疑产物的时间戳。
 *
 * ## 判据不是「文件比源文件新」那么简单
 *
 * 只比 `bundle.mtime >= src.mtime` 不够：esbuild 会解析 **整条 import 链**，
 * `chat-seed.ts` 里 import 的 `model-view.ts` 改了，`seed.cjs` 同样过期。
 * 所以这里收的是**源文件列表**，逐个比；任一比产物新就判过期。
 *
 * 用 mtime 而非内容哈希：判据要的是「有没有可能在源码改动后没重建」，
 * mtime 对「改了又改回来」会误报过期——但那只是多跑一次重建，代价远小于假绿。
 *
 * ## 用法
 *
 * ```js
 * const { assertBundleFresh } = require('./lib/bundle-fresh.cjs')
 * // 在任何「读产物」的动作之前调用；过期直接抛错，进程退出码非 0
 * assertBundleFresh(OUT, [ENTRY_SRC, DEP_A_SRC, DEP_B_SRC])
 *
 * // 只在反向验证里主动制造过期（不要放进正常路径）
 * require('./lib/bundle-fresh.cjs').expectStale()  // 过期就通过、新鲜反而报错
 * ```
 */

const { statSync } = require('fs')

/** 反向验证开关：设了就「过期才算通过」，用来证明这条校验真的会拦人。 */
let expectStaleMode = false

/**
 * 声明「本判据在反向验证过期场景」：此时新鲜反而报错。
 * 只为让反向验证能自证，正常跑判据时**绝不**调用它。
 */
function expectStale() {
  expectStaleMode = true
}

/** 取 mtime 毫秒；文件不存在返回 null（不抛，由调用方决定怎么说）。 */
function mtimeMs(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

/**
 * 校验产物不比它的源文件旧。
 *
 * @param {string} bundle   编出来的产物路径
 * @param {string[]} sources 参与编译的源文件（**必须含整条 import 链上会变的部分**）
 * @param {object} [opts]
 * @param {string} [opts.what] 报告里用的名字（缺省用 bundle 的文件名）
 * @returns {{ bundle: string, newest: { file: string, mtimeMs: number } | null }}
 * @throws 产物缺失 / 源文件缺失 / 产物比源文件旧 —— 一律**直接抛错**，绝不静默放行
 */
function assertBundleFresh(bundle, sources, opts = {}) {
  const what = opts.what || bundle.split(/[\\/]/).pop()
  const bMs = mtimeMs(bundle)
  if (bMs === null)
    throw new Error(
      `[bundle-fresh] ${what} 不存在：${bundle}\n` +
        `判据要读编译产物，先跑对应的 build 脚本。`
    )

  let newest = null
  for (const src of sources) {
    const ms = mtimeMs(src)
    if (ms === null)
      throw new Error(
        `[bundle-fresh] ${what} 的源文件不存在：${src}\n` +
          `判据脚本里的源文件列表写错了，或文件被移到别处。`
      )
    if (!newest || ms > newest.mtimeMs) newest = { file: src, mtimeMs: ms }
  }

  if (expectStaleMode) {
    // 反向验证：要求「已过期」。过期（产物比源旧）才通过。
    if (newest && bMs >= newest.mtimeMs)
      throw new Error(
        `[bundle-fresh] 反向验证预期产物过期，实际是新鲜的：${what}\n` +
          `产物 ${bMs} >= 源 ${newest.mtimeMs}（${newest.file}）。这条校验本身没生效。`
      )
    return { bundle, newest }
  }

  if (newest && bMs < newest.mtimeMs) {
    const fmt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
    throw new Error(
      `[bundle-fresh] ${what} 是旧产物，拒绝用它跑判据。\n` +
        `  产物：${fmt(bMs)}  ${bundle}\n` +
        `  源：  ${fmt(newest.mtimeMs)}  ${newest.file}\n` +
        `源码比产物新，说明改了源码没重建。先跑对应的 build 脚本再跑判据——\n` +
        `否则判据验的是上一个版本的代码：既可能假绿（缺陷已改掉却没被看见），\n` +
        `也可能假红（自己注入的旧产物被读到）。`
    )
  }
  return { bundle, newest }
}

/**
 * 只判断不抛：给「想让判据自己决定怎么报」的场景用（例如要把它算作一条 FAIL 而非直接崩）。
 * 语义与 assertBundleFresh 一致。
 */
function isBundleFresh(bundle, sources) {
  try {
    assertBundleFresh(bundle, sources)
    return true
  } catch {
    return false
  }
}

/**
 * 给「内存里现编」的判据用（`esbuild.buildSync({ write: false })`）。
 *
 * 内存编译的判据不存在「读到旧 bundle」的问题——每次都在当前源码上重编。所以它**不需要**
 * `assertBundleFresh`。这里提供的是另一件事：让判据能**自证**自己确实是内存编译。
 *
 * 检查两件，缺一即报错（说明这条判据已经或将要变成「读磁盘产物」）：
 * 1. 脚本源码里有 `write: false`（内存编译）；
 * 2. 脚本源码里没有把产物路径交给 `readFileSync` / `require()` 的写法。
 *
 * @param {string} scriptPath 判据脚本自身路径
 */
function assertInMemoryCompile(scriptPath) {
  const { readFileSync } = require('fs')
  const src = readFileSync(scriptPath, 'utf8')
  if (!/write:\s*false/.test(src))
    throw new Error(
      `[bundle-fresh] ${scriptPath} 没有 write:false —— 它不是内存编译。\n` +
        `若它读磁盘产物，请在读之前调 assertBundleFresh(产物, 源文件列表)。`
    )
  // 读产物的典型写法：readFileSync(<…out/…>) / require(<…out/…>)
  const offender = /(?:readFileSync|require)\([^)\n]*\bout[/\\][^)\n]*\)/.exec(src)
  if (offender)
    throw new Error(
      `[bundle-fresh] ${scriptPath} 有读磁盘产物的写法：${offender[0]}\n` +
        `这条判据是按内存编译设计的；改成读产物就必须先调 assertBundleFresh，\n` +
        `否则源码改了没重建时它会静默验上一个版本。`
    )
}

module.exports = { assertBundleFresh, isBundleFresh, assertInMemoryCompile, expectStale, mtimeMs }