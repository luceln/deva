#!/usr/bin/env node
/**
 * 判据：崩溃取证真的能落文件。
 *
 * ## 为什么要有
 *
 * 正式版（安装版）没有控制台。主进程遇到未捕获异常时 Electron/Node 的默认行为是**直接死掉、
 * 什么都不留**，用户侧看到的就是「Repeatedly 闪退、查不到痕迹」。取证代码本身也是「静默的东西」：
 * 它写不进去、或者只写进了内存没落盘，界面上一模一样看不出来——所以必须有判据盯着。
 *
 * ## 怎么验（为什么不是「跑一下 dev 实例看看」）
 *
 * 用 **真子进程** 跑打包后的 `crash-log.ts`，让它真的抛一次异常 / 拒绝一个 promise：
 *
 *   · 抛异常那条：断言子进程**退出码为 1**（保留原崩溃语义，没被吞掉）**且**日志里有那一条；
 *   · 拒绝那条：断言子进程**正常退出**（只记录不退出，别改语义）**且**日志里有那一条。
 *
 * 这比「在 dev 实例里临时塞一行 throw」强的地方：它是可重复的判据，能进 CI，且**同时**验证了
 * 「记录」与「退出语义」两件事——后者一旦写错（吞掉异常让 app 假活），是最危险的回归。
 *
 * 不碰真实 `~/.deva-plus`：`app.getPath('userData')` 由 `stub-electron.cjs` 指到临时目录。
 *
 * 用法：
 *   node .deva/qa/check-crash-log.cjs           # 正跑
 *   node .deva/qa/break-crash-log.cjs           # 反向注入（证明本判据不是假绿）
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
/** 断言：条件 → PASS/FAIL（不把「条件」当详情传给 ok()，那会让假绿看起来也是绿的）。 */
const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

/*
 * 读源码后**立刻剥掉注释**：本脚本对这两个文件全是 `/re/.test(源码)` 的正则断言，
 * 而注释里天然会写出要断言的片段（`crashReporter.start({`、`logCrash('…')`、
 * `process.on('uncaughtException'` 都可能在说明「为什么这么写」的注释里出现）。
 * 不剥注释 → 把真实调用删掉、注释留着，A2–A7 照样绿。
 */
const { stripComments } = require('./lib/strip-comments.cjs')

const indexSrc = stripComments(fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf8'))
const logSrc = stripComments(fs.readFileSync(path.join(SVC, 'crash-log.ts'), 'utf8'))

// ── A. 静态结构：取证必须真的接上了线 ────────────────────────────────────────
function staticChecks() {
  console.log('\nA. 静态结构')

  /**
   * `uncaughtException` 只能在**进程启动的极早阶段**生效才有意义（闪退可能发生在初始化任何一步）。
   * 故要求调用点出现在 `app.whenReady()` 之前。
   */
  const installAt = indexSrc.indexOf('installCrashHandlers()')
  const readyAt = indexSrc.indexOf('app.whenReady()')
  assert(
    'A1 installCrashHandlers() 在 whenReady 之前调用',
    installAt >= 0 && readyAt >= 0 && installAt < readyAt,
    installAt < 0 ? '没找到调用点' : `install@${installAt} whenReady@${readyAt}`
  )

  assert(
    'A2 crashReporter.start 已开启且不开上报',
    /crashReporter\.start\(\{/.test(indexSrc) && /uploadToServer:\s*false/.test(indexSrc),
    /uploadToServer:\s*false/.test(indexSrc) ? 'uploadToServer:false' : '缺 uploadToServer:false'
  )

  // 渲染进程退出：此前只 console.error（正式版看不见），必须改成同时落文件。
  /*
   * 渲染进程退出：此前只 `console.error`（正式版看不见），必须改成**同时**落文件。
   * 判据要盯住「真的调了」，而不是「附近出现过 logCrash 这个词」——把调用替换成一句死代码
   * （`void details.reason`）也能骗过粗糙的 `/logCrash\(/` 检查（反向注入 ⑦ 就是这么漏的）。
   */
  const goneAt = indexSrc.indexOf("on('render-process-gone'")
  const goneBlock =
    goneAt >= 0
      ? indexSrc.slice(goneAt, indexSrc.indexOf('revealOnce(', goneAt) + 200)
      : ''
  assert(
    'A3 render-process-gone 落文件',
    /logCrash\(\s*'render-process-gone'/.test(goneBlock),
    goneBlock.match(/logCrash\([^)]{0,40}/)?.[0] ?? '处理器内没有 logCrash 调用'
  )

  assert(
    'A4 无响应也落文件（unresponsive）',
    /on\('unresponsive'/.test(indexSrc) &&
      /logCrash\(\s*'unresponsive'/.test(indexSrc),
    'unresponsive 处理器内调 logCrash'
  )

  assert(
    'A5 ready 后绑路径并打印位置',
    /bindCrashLogPath\(\)/.test(indexSrc) && /崩溃日志/.test(indexSrc)
  )

  // 两个全局兜底都要在，且类型名对得上（写错事件名 = 一条都收不到）。
  assert(
    'A6 uncaughtException 兜底存在',
    /process\.on\('uncaughtException'/.test(logSrc),
    'process.on'
  )
  assert(
    'A7 unhandledRejection 兜底存在',
    /process\.on\('unhandledRejection'/.test(logSrc)
  )
  /*
   * 关键语义（用切片判、不用宽正则：本文件的**注释里**也写着这两个事件名，宽正则会撞到注释，
   * 变成一条永远绿的假断言——`process.exit` 在注释后面 600 字符内就有一处）。
   */
  const handlerBody = (evt) => {
    const at = logSrc.indexOf(`process.on('${evt}'`)
    if (at < 0) return ''
    // 取到下一个 `process.on(` 或文件末尾为止（两个 handler 相邻）。
    const next = logSrc.indexOf('process.on(', at + 1)
    return logSrc.slice(at, next > 0 ? next : logSrc.length)
  }
  /*
   * `uncaughtException` 记完必须**显式退出**。不加这个监听时 Node 自己会终止进程；
   * 一旦加了监听，默认终止就被关掉了——不 exit 就等于把异常吞了，进程带着坏状态继续跑，比崩溃更糟。
   */
  assert(
    'A8 uncaughtException 记完仍按原语义退出',
    /process\.exit\(1\)/.test(handlerBody('uncaughtException')),
    'handler 内有 process.exit(1)'
  )
  // 反过来的语义：`unhandledRejection` 默认只警告不退出，改成退出就是无谓地杀进程。
  assert(
    'A9 unhandledRejection 只记录不退出',
    handlerBody('unhandledRejection').length > 0 &&
      !/process\.exit/.test(handlerBody('unhandledRejection')),
    handlerBody('unhandledRejection') ? 'handler 内无 process.exit' : '没找到 handler'
  )

  // 同步写：崩溃路径上异步写来不及落盘。
  assert(
    'A10 用 appendFileSync 同步落盘',
    /appendFileSync\(/.test(logSrc) &&
      !/from 'fs\/promises'|createWriteStream\(|\.promises\./.test(logSrc),
    '只有同步 appendFileSync'
  )
}

// ── B. 真跑：子进程真的崩溃 / 拒绝 ───────────────────────────────────────────
function bundleCrashLog(outDir) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `crash-log-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SVC, 'crash-log.ts'))}\n`
  )
  const b = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB }
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

/**
 * 跑一个子进程：`script` 里用 `M` 指代打包后的模块。
 * 返回 { code, log }（log = 崩溃日志全文，不存在则空串）。
 */
function runChild(bundlePath, script, env, logFile) {
  const childFile = `${bundlePath}.child-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`
  fs.writeFileSync(
    childFile,
    `const M = require(${JSON.stringify(bundlePath)})\n` + script,
    'utf8'
  )
  try {
    const r = spawnSync(process.execPath, [childFile], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 30000
    })
    let log = ''
    try {
      log = fs.readFileSync(logFile, 'utf8')
    } catch {
      /* 没生成就是空 */
    }
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', log }
  } finally {
    try {
      fs.unlinkSync(childFile)
    } catch {
      /* ignore */
    }
  }
}

const LOG_RE = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[[A-Za-z-]+\] /

function liveChecks() {
  console.log('\nB. 真跑（子进程）')
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'deva-crash-'))
  const home = path.join(tmp, 'home')
  const appData = path.join(tmp, 'appdata')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(appData, { recursive: true })
  const env = { TEST_HOME: home, TEST_APPDATA: appData }
  const logFile = path.join(appData, 'devaplus', 'logs', 'main-crash.log')
  const bundlePath = bundleCrashLog(path.join(QA, 'dist', 'crash'))
  const cleanup = () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
      fs.unlinkSync(bundlePath)
    } catch {
      /* ignore */
    }
  }

  try {
    // B1：uncaughtException —— 记完必须退出（code 1），且日志有那条。
    const b1 = runChild(
      bundlePath,
      `M.installCrashHandlers()\nM.bindCrashLogPath()\nsetTimeout(() => { throw new Error('crash-probe') }, 10)\n`,
      env,
      logFile
    )
    assert('B1 uncaughtException 后进程退出码为 1', b1.code === 1, `code=${b1.code}`)
    assert(
      'B2 日志里有这次崩溃（带栈）',
      /\[uncaughtException\]/.test(b1.log) && /crash-probe/.test(b1.log),
      b1.log ? b1.log.split('\n').find((l) => l.includes('crash-probe')) : '日志文件不存在'
    )
    assert(
      'B3 日志行格式统一（[ISO] [类型]）',
      LOG_RE.test(b1.log),
      // 旧版正则的 test 会因多次调用状态漂移，这里用无 g 的正则。
      b1.log.split('\n').find((l) => l.trim()) || '(空)'
    )
    assert(
      'B4 栈是多行保留（不是压成一行）',
      b1.log.split('\n').filter((l) => l.trim()).length >= 2,
      `非空行数=${b1.log.split('\n').filter((l) => l.trim()).length}`
    )

    // B5：unhandledRejection —— 只记录，不退出（子进程自己走到末尾 => code 0）。
    fs.rmSync(path.dirname(logFile), { recursive: true, force: true })
    const b5 = runChild(
      bundlePath,
      `M.installCrashHandlers()\nM.bindCrashLogPath()\nPromise.reject(new Error('reject-probe'))\nsetTimeout(() => { console.log('STILL-ALIVE') }, 200)\n`,
      env,
      logFile
    )
    assert('B5 unhandledRejection 后进程正常活着', b5.code === 0, `code=${b5.code}`)
    assert(
      'B6 日志里有这次拒绝',
      /\[unhandledRejection\]/.test(b5.log) && /reject-probe/.test(b5.log),
      b5.log ? b5.log.split('\n').find((l) => l.includes('reject-probe')) : '日志文件不存在'
    )

    // B7：reason 不是 Error（字符串 / undefined）——不能因此丢掉那条记录。
    fs.rmSync(path.dirname(logFile), { recursive: true, force: true })
    const b7 = runChild(
      bundlePath,
      `M.installCrashHandlers()\nM.bindCrashLogPath()\nPromise.reject('plain-string-reason')\nsetTimeout(() => { console.log('OK') }, 200)\n`,
      env,
      logFile
    )
    assert(
      'B7 非 Error 的拒绝原因也不丢',
      b7.code === 0 && /plain-string-reason/.test(b7.log),
      b7.log ? b7.log.split('\n').find((l) => l.includes('plain-string')) : '日志文件不存在'
    )

    // B8：ready 之前发生的错误先攒着，bind 之后补写（否则最早那几条恰好是最关键的）。
    fs.rmSync(path.dirname(logFile), { recursive: true, force: true })
    const b8 = runChild(
      bundlePath,
      `M.logCrash('early', 'BEFORE-READY-PROBE')\nM.bindCrashLogPath()\nM.logCrash('late', 'AFTER-READY-PROBE')\n`,
      env,
      logFile
    )
    assert(
      'B8 ready 前的记录在 bind 后补写、且顺序在前',
      b8.code === 0 &&
        /BEFORE-READY-PROBE/.test(b8.log) &&
        b8.log.indexOf('BEFORE-READY') < b8.log.indexOf('AFTER-READY'),
      b8.log ? b8.log.replace(/\n/g, ' | ').slice(0, 160) : '日志文件不存在'
    )

    // B9：多次写入是**追加**，不是覆盖（崩溃前可能已经记过别的）。
    //     先写一条、再换一个进程写第二条——跨进程才证明是真追加（同进程内写内存 prove 不了落盘）。
    fs.rmSync(path.dirname(logFile), { recursive: true, force: true })
    const b9a = runChild(bundlePath, `M.bindCrashLogPath()\nM.logCrash('t', 'FIRST-WRITE')\n`, env, logFile)
    const b9 = runChild(bundlePath, `M.bindCrashLogPath()\nM.logCrash('t', 'SECOND-WRITE')\n`, env, logFile)
    assert(
      'B9 追加写入不覆盖已有内容（跨进程）',
      b9a.code === 0 && b9.code === 0 && /FIRST-WRITE/.test(b9.log) && /SECOND-WRITE/.test(b9.log),
      `first=${/FIRST-WRITE/.test(b9.log)} second=${/SECOND-WRITE/.test(b9.log)}`
    )
  } finally {
    cleanup()
  }
}

staticChecks()
liveChecks()

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail ? 1 : 0)