#!/usr/bin/env node
/**
 * #244 证据日志脱敏判据：`stdout.log` / `stderr.log` 落盘即脱敏（整行有界策略）。
 *
 * ## 为什么有它
 *
 * #244 验收 fail：`run-qa.cjs` 跑出来的 stdout.log 里 `ghp_…` 与 `Authorization: Bearer …` 原文落盘。
 * 修法**不另写秘密正则**：复用 `apps/desktop/src/main/services/log-redact.ts` 的 `redact`
 * （经 `log-redact-loader.cjs` 打包，与 `check-app-log.cjs` 验的是同一份代码）。
 *
 * ## 策略（第一版被独审推翻，这里记下为什么）
 *
 * 第一版是「攒到上限就切一刀，用 `redact(head)+redact(tail)==redact(whole)` 判切点安全」。
 * 独审反例证明它不成立：等式只说明**当前这段文本**里没有匹配跨过边界，未来到达的 suffix 仍可能让
 * 已输出的 prefix 变成 secret 的一部分（`'a'.repeat(89)+' Authorization:'+' '.repeat(25)+'SECRET\n'`：
 * 切在 `Authorization:` 之后，`SECRET` 后到就不再被匹配；切在关键词内部、长邮箱 `@` 之后同理）。
 *
 * 现在的策略是**整行有界缓冲**：
 * - 只有拿到完整行（含 `\n`）才把整行交给 `redact`，一次判定，不切、不推未来；
 * - 行长度超过 `REDACT_LINE_CAP`：在任何前缀落盘之前丢弃整行、进入丢弃态直到换行，换行到达后
 *   只输出一条明确的截断标记（`truncationMarker`），计 `suppressedChars` / `truncatedLines`；
 * - 因此**超长单行会丢诊断内容**（不假称无损），短行正常；内存与单次 `redact` 入参都有上界。
 *
 * ## 验什么
 *
 * 单元（直接喂 chunk，边界确定）：
 *   S1 上限为正且不大；S2 跨 chunk 秘密不漏；S3 多字节中文；S4 末尾无换行（≤ 上限）仍脱敏；
 *   S5 超长无换行：有界 + 整行截断标记、不落前缀；S6 超长秘密行不泄漏；
 *   S7 随机切块 == 整段 redact（行在上限内）；S8-S10 独审三个反例（关键词跨段、关键词内部硬切、长邮箱）；
 *   S11 上限边界（正好上限 / 上限+1）；S12 超长行之后的行仍正常处理；S13 EOF 时处于丢弃态；
 *   S14 连续两行超长 → truncatedLines=2；S0c 并发 loadLogRedact 共用同一次打包。
 * 端到端（真实进程 → runProc → 磁盘文件）：
 *   L1-L4 stdout/stderr 脱敏、跨块到达、末尾无换行；L5 超长行截断标记 + 后续行正常 + meta 计数；
 *   L6 logBytes == 两文件大小；L7 rawBytes == 原始输出字节（与 logBytes 分开）；L8 logsRedacted；
 *   L9 证据目录只有 3 个文件、任何文件无明文；L10 非秘密诊断保留；L11 上限仍 log-capped；
 *   M1-M3 meta 字符串也过产品 redact（邮箱 / 用户目录 / Authorization），长值有界截断；
 *   E1-E2 onData 内部错误（redact 抛错 / 写盘异步报错）→ 停进程 + status 非 ok（log-error）。
 *
 * ## 反向注入
 *
 * `--break=no-log-redact`：把 redact 换成恒等函数，涉密断言必须转红。
 *
 * 用法：`node .deva/qa/check-proc-log-redact.cjs [--break=no-log-redact]`
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { Writable } = require('node:stream')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const { runProc } = require(path.join(QA, 'lib', 'proc-run.cjs'))
const { loadProcExec } = require(path.join(QA, 'lib', 'proc-exec-loader.cjs'))

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAKS = ['no-log-redact']

let pass = 0
const fails = []
function ok(id, label) {
  pass++
  console.log(`  PASS ${id} ${label}`)
}
function bad(id, detail) {
  fails.push(id)
  console.log(`  FAIL ${id} ${detail}`)
}
function expect(id, label, cond, detail) {
  if (cond) ok(id, label)
  else bad(id, `${label}（${detail}）`)
}

const q = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`
const identity = (s) => s

const TMP = path.join(QA, 'dist', 'proc-log-redact-tmp')
function fixture(name, body) {
  fs.mkdirSync(TMP, { recursive: true })
  const p = path.join(TMP, name)
  fs.writeFileSync(p, body)
  return p
}

/* 夹具输出（纯 ASCII，字符数 == 字节数，便于把 rawBytes 算准）。全部是假秘密。 */
const GH = 'ghp_' + 'B'.repeat(24)
const SK = 'sk-' + 'C'.repeat(24)
const JWT = 'eyJhbGciOiJIUzI1NiJ9.payload.sig'
const BASIC_OUT = ['step 1/3 ok', `Authorization: Bearer ${JWT}`, `--token=${GH}`].join('\n') + '\n'
const BASIC_ERR = `ERR ${SK} done\n`
/** 任何日志文件里都不该出现的明文片段。 */
const RAW_MARKS = ['ghp_BBBB', 'eyJhbGci', 'sk-CCCC', 'Z'.repeat(24)]

function readEv(meta, file) {
  try {
    return fs.readFileSync(path.join(REPO, meta.evidenceDir, file), 'utf8')
  } catch {
    return ''
  }
}
function evSize(meta, file) {
  try {
    return fs.statSync(path.join(REPO, meta.evidenceDir, file)).size
  } catch {
    return -1
  }
}

async function main() {
  if (BREAK && !BREAKS.includes(BREAK)) {
    console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
    process.exit(1)
  }

  /* ── 模块加载 ─────────────────────────────────────────────────────────── */
  let streamMod = null
  try {
    streamMod = require(path.join(QA, 'lib', 'log-stream-redact.cjs'))
  } catch {
    streamMod = null
  }
  let redactMod = null
  try {
    redactMod = await require(path.join(QA, 'lib', 'log-redact-loader.cjs')).loadLogRedact()
  } catch {
    redactMod = null
  }
  expect('S0a', '有流式脱敏模块 lib/log-stream-redact.cjs', !!streamMod && typeof streamMod.createRedactStream === 'function', '模块缺失')
  expect('S0b', '能复用 log-redact.ts 的 redact（打包加载）', !!redactMod && typeof redactMod.redact === 'function', '加载失败')
  /* 并发加载：两个同时发起的 loadLogRedact 必须共用同一次打包（旧实现只缓存结果，
     两个并发调用会写同一个 bundle-<pid>.cjs 再互相删掉）。 */
  {
    let same = false
    let leftovers = -1
    try {
      const loader = require(path.join(QA, 'lib', 'log-redact-loader.cjs'))
      const [x, y] = await Promise.all([loader.loadLogRedact(), loader.loadLogRedact(), loader.loadLogRedact()])
      const distDir = path.join(QA, 'dist', 'log-redact')
      leftovers = fs.existsSync(distDir) ? fs.readdirSync(distDir).filter((f) => /^(entry|bundle)-/.test(f)).length : 0
      same = x === y && typeof x.redact === 'function'
    } catch (e) {
      same = false
    }
    expect('S0c', '并发 loadLogRedact 共用同一次打包（同实例、无残留临时文件）', same && leftovers === 0, `same=${same} leftovers=${leftovers}`)
  }
  const redact = redactMod && typeof redactMod.redact === 'function' ? redactMod.redact : null
  /* 反向注入：redact 换成恒等函数（走 --break 时后面涉密断言应转红）。 */
  const R = BREAK ? identity : redact

  /* ── 单元：createRedactStream ─────────────────────────────────────────── */
  if (streamMod && redact) {
    const { createRedactStream, REDACT_LINE_CAP, truncationMarker } = streamMod
    const collect = () => {
      let out = ''
      const s = createRedactStream({ redact: R, onText: (t) => (out += t) })
      return { s, text: () => out }
    }
    const feed = (s, text, step) => {
      const buf = Buffer.from(text, 'utf8')
      for (let i = 0; i < buf.length; i += step) s.push(buf.subarray(i, i + step))
    }

    expect('S1a', '单行上限是正数且不大（性能安全值）', Number.isFinite(REDACT_LINE_CAP) && REDACT_LINE_CAP > 0 && REDACT_LINE_CAP <= 4096, String(REDACT_LINE_CAP))

    /* S2 秘密跨 chunk（明确切在秘密中间） */
    {
      const c = collect()
      c.s.push(Buffer.from('auth> Authorization: Bea', 'utf8'))
      c.s.push(Buffer.from(`rer ${JWT}\n`, 'utf8'))
      c.s.push(Buffer.from('tail gh', 'utf8'))
      c.s.push(Buffer.from(`p_${'B'.repeat(24)}\n`, 'utf8'))
      c.s.end()
      const t = c.text()
      expect('S2a', '跨 chunk 的 Bearer 令牌不漏', !t.includes('eyJhbGci') && t.includes('Authorization: ***'), JSON.stringify(t))
      expect('S2b', '跨 chunk 的 ghp_ 令牌不漏', !t.includes('ghp_') && t.includes('gh-***'), JSON.stringify(t))
    }

    /* S3 多字节 UTF-8 被 chunk 切在字节中间 */
    {
      const c = collect()
      const buf = Buffer.from('中文诊断: 完成\n', 'utf8')
      c.s.push(buf.subarray(0, 2))
      c.s.push(buf.subarray(2, 8))
      c.s.push(buf.subarray(8))
      c.s.end()
      expect('S3', '多字节中文跨 chunk 不乱码', c.text() === '中文诊断: 完成\n', JSON.stringify(c.text()))
    }

    /* S4 末尾无换行（行在上限内） */
    {
      const c = collect()
      c.s.push(Buffer.from(`no-newline-tail ${SK}`, 'utf8'))
      c.s.end()
      expect('S4', '末尾无换行也脱敏', !c.text().includes('sk-CCCC') && c.text().includes('sk-***'), JSON.stringify(c.text()))
    }

    /* S5 超长无换行：有界、整行截断标记、不输出任何前缀 */
    {
      const c = collect()
      const N = 2 * 1024 * 1024
      const chunk = 'y'.repeat(64 * 1024)
      for (let i = 0; i < N / chunk.length; i++) c.s.push(Buffer.from(chunk, 'utf8'))
      c.s.end()
      const st = c.s.stats()
      const t = c.text()
      expect('S5a', '超长无换行：pending 峰值有界（不随总量增长）', st.peakPendingChars <= REDACT_LINE_CAP + 2, `峰值 ${st.peakPendingChars} / 上限 ${REDACT_LINE_CAP}`)
      expect('S5b', '超长无换行：不输出任何内容前缀（只有截断标记）', t === truncationMarker(N, REDACT_LINE_CAP), JSON.stringify(t.slice(0, 120)))
      expect('S5c', '超长无换行：truncatedLines=1 且 suppressedChars 记全', st.truncatedLines === 1 && st.suppressedChars === N, JSON.stringify(st))
    }

    /* S6 超长秘密行（200KB 无分隔）：整行丢弃，后半截不落盘 */
    {
      const c = collect()
      const big = 'Bearer ' + 'A'.repeat(200000) + '\n'
      feed(c.s, big, 64 * 1024)
      c.s.end()
      const t = c.text()
      expect('S6a', '超长秘密行不泄漏（无长 A 串）', !t.includes('A'.repeat(16)), `长度 ${t.length}`)
      expect('S6b', '超长秘密行走整行截断（标记 + 计数）', t === truncationMarker(big.length - 1, REDACT_LINE_CAP) && c.s.stats().truncatedLines === 1, JSON.stringify(t.slice(0, 100)))
    }

    /* S7 随机切块后拼接 == 整段 redact（行在上限内；拆块不改变脱敏结果） */
    {
      let seed = 20261230
      const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
      const pieces = [
        'Authorization: Bearer ' + JWT,
        '--token=' + GH,
        'api_key=abcdef123456',
        'mail: someone@example.com',
        'sk-' + 'D'.repeat(20),
        'plain diagnostic text',
        'https://x.test/?token=abc123&ok=1'
      ]
      expect('S7pre', 'S7 每行都在单行上限内（超限会走整行截断，是另一条规则）', pieces.every((p) => p.length + 1 <= REDACT_LINE_CAP), `最长 ${Math.max(...pieces.map((p) => p.length))} / 上限 ${REDACT_LINE_CAP}`)
      let okAll = true
      let why = ''
      for (let round = 0; round < 12 && okAll; round++) {
        const lines = []
        const nLines = 3 + Math.floor(rnd() * 4)
        for (let i = 0; i < nLines; i++) lines.push(pieces[Math.floor(rnd() * pieces.length)])
        const text = lines.join('\n') + '\n'
        const expected = redact(text)
        const c = collect()
        const buf = Buffer.from(text, 'utf8')
        let pos = 0
        while (pos < buf.length) {
          const step = 1 + Math.floor(rnd() * 17)
          c.s.push(buf.subarray(pos, pos + step))
          pos += step
        }
        c.s.end()
        if (c.text() !== expected) {
          okAll = false
          why = `round ${round}: out=${JSON.stringify(c.text()).slice(0, 160)} expected=${JSON.stringify(expected).slice(0, 160)}`
        }
      }
      expect('S7', '随机切块拼接结果 == 整段 redact', okAll, why)
    }

    /* S8 独审反例 1：'a'*89 + ' Authorization:' + 25 空格 + 'SECRET\n'（切在 Authorization: 之后会漏） */
    {
      const line = 'a'.repeat(89) + ' Authorization:' + ' '.repeat(25) + 'SECRET\n'
      const c = collect()
      feed(c.s, line, 7)
      c.s.end()
      const t = c.text()
      expect('S8a', '反例1：SECRET 不泄漏', !t.includes('SECRET'), JSON.stringify(t.slice(-80)))
      expect('S8b', '反例1：整行按 redact 语义脱敏（前缀与取值一起判）', t === redact(line), JSON.stringify(t.slice(-80)))
    }

    /* S9 独审反例 2：硬切在关键词内部（Authorization / Bearer 被 chunk 切开） */
    {
      const line = 'Author' + 'ization: ' + 'Bearer ' + JWT + '\n'
      const c = collect()
      feed(c.s, line, 3)
      c.s.end()
      const t = c.text()
      expect('S9a', '反例2a：Authorization/Bearer 被 chunk 切在关键词内部仍脱敏', !t.includes('eyJhbGci') && !t.includes('Bearer '), JSON.stringify(t))
      const line2 = 'x Bea' + 'rer ' + JWT + ' tail\n'
      const c2 = collect()
      feed(c2.s, line2, 2)
      c2.s.end()
      const t2 = c2.text()
      expect('S9b', '反例2b：裸 Bearer 跨 chunk 仍脱敏', !t2.includes('eyJhbGci') && t2.includes('Bearer ***'), JSON.stringify(t2))
    }

    /* S10 独审反例 3：长邮箱 @ 之后才到（切在 @ 前会漏 domain） */
    {
      const line = 'x'.repeat(200) + '@' + 'example.com\n'
      const c = collect()
      feed(c.s, line, 11)
      c.s.end()
      const t = c.text()
      expect('S10a', '反例3：长邮箱整行脱敏，domain 不泄漏', !t.includes('example.com') && !t.includes('x'.repeat(16)), JSON.stringify(t))
      expect('S10b', '反例3：输出 == redact(整行)', t === redact(line), JSON.stringify(t))
    }

    /* S11 上限边界：正好上限 → 正常脱敏；上限+1 → 整行截断 */
    {
      const exact = 'k'.repeat(REDACT_LINE_CAP - 1) + '\n'
      const c1 = collect()
      feed(c1.s, exact, 13)
      c1.s.end()
      expect('S11a', '行内容 == 上限：正常输出、不截断', c1.text() === exact && c1.s.stats().truncatedLines === 0, `len=${c1.text().length} st=${JSON.stringify(c1.s.stats())}`)
      const over = 'k'.repeat(REDACT_LINE_CAP + 1) + '\n'
      const c2 = collect()
      feed(c2.s, over, 13)
      c2.s.end()
      expect('S11b', '行内容 == 上限+1：整行截断（不输出前缀）', c2.text() === truncationMarker(REDACT_LINE_CAP + 1, REDACT_LINE_CAP) && c2.s.stats().truncatedLines === 1, JSON.stringify(c2.text().slice(0, 80)))
    }

    /* S12 超长行之后的行仍正常处理 */
    {
      const over = 'q'.repeat(REDACT_LINE_CAP + 50) + '\n'
      const after = `after: Bearer ${JWT} ok\n`
      const c = collect()
      feed(c.s, over + after, 29)
      c.s.end()
      const t = c.text()
      expect('S12a', '超长行之后的普通行照常输出并脱敏', t === truncationMarker(over.length - 1, REDACT_LINE_CAP) + redact(after), JSON.stringify(t.slice(-80)))
      expect('S12b', '超长行自身内容不落盘', !t.includes('q'.repeat(20)), '仍含长 q 串')
    }

    /* S13 EOF 时正处于丢弃态（超长行没有换行） */
    {
      const tail = 'w'.repeat(REDACT_LINE_CAP + 10)
      const c = collect()
      feed(c.s, tail, 17)
      c.s.end()
      expect('S13', 'EOF 落在超长行中间：也输出截断标记并计数', c.text() === truncationMarker(tail.length, REDACT_LINE_CAP) && c.s.stats().truncatedLines === 1, JSON.stringify(c.text().slice(0, 80)))
    }

    /* S14 连续两行超长 → truncatedLines=2 */
    {
      const l1 = 'm'.repeat(REDACT_LINE_CAP + 5) + '\n'
      const l2 = 'n'.repeat(REDACT_LINE_CAP + 7) + '\n'
      const c = collect()
      feed(c.s, l1 + l2, 31)
      c.s.end()
      expect('S14', '两行超长 → truncatedLines=2 且两行都只有标记', c.s.stats().truncatedLines === 2 && c.text() === truncationMarker(l1.length - 1, REDACT_LINE_CAP) + truncationMarker(l2.length - 1, REDACT_LINE_CAP), JSON.stringify(c.s.stats()))
    }
  } else {
    for (const id of ['S1a', 'S2a', 'S2b', 'S3', 'S4', 'S5a', 'S5b', 'S5c', 'S6a', 'S6b', 'S7pre', 'S7', 'S8a', 'S8b', 'S9a', 'S9b', 'S10a', 'S10b', 'S11a', 'S11b', 'S12a', 'S12b', 'S13', 'S14']) bad(id, '流式脱敏模块或 log-redact 未就绪')
  }

  /* ── 端到端：真实进程 → runProc → 磁盘日志 ─────────────────────────────── */
  const P = await loadProcExec()
  const runner = { spawnManaged: P.spawnManaged, maxLogBytes: P.EXEC_CAPTURE_BYTES }

  /* L1/L2 两份日志都脱敏；L6/L7/L8/L9/L10 同一份证据一起看 */
  const fBasic = fixture(
    'basic.js',
    `process.stdout.write(${JSON.stringify(BASIC_OUT)})\nprocess.stderr.write(${JSON.stringify(BASIC_ERR)})\n`
  )
  const l1 = await runProc({
    label: 'redact-basic',
    command: `${q(process.execPath)} ${q(fBasic)}`,
    timeoutMs: 30000,
    timeoutRationale: '夹具只写 3 行后退出，实测 < 3s（含 bash 启动 ~1.5s）；30s 是余量',
    runner,
    redact: BREAK ? identity : undefined
  })
  const out1 = readEv(l1, 'stdout.log')
  const err1 = readEv(l1, 'stderr.log')
  expect('L1a', 'stdout.log 无 ghp_ 明文', !out1.includes('ghp_'), JSON.stringify(out1.slice(0, 200)))
  expect('L1b', 'stdout.log 无 Bearer 令牌明文', !out1.includes('eyJhbGci'), JSON.stringify(out1.slice(0, 200)))
  expect('L1c', 'stdout.log 有打码占位（可看出被脱敏）', out1.includes('Authorization: ***') && out1.includes('gh-***'), JSON.stringify(out1.slice(0, 200)))
  expect('L2', 'stderr.log 同样脱敏（sk- 无明文）', !err1.includes('sk-CCCC') && err1.includes('sk-***'), JSON.stringify(err1.slice(0, 200)))
  expect('L10', '非秘密诊断内容原样保留', out1.includes('step 1/3 ok'), JSON.stringify(out1.slice(0, 200)))
  expect('L8', 'meta 明确标注已脱敏（logsRedacted=true）', l1.logsRedacted === true, `实得 ${JSON.stringify(l1.logsRedacted)}`)
  expect('L6', 'logBytes == 两个 .log 实际字节之和', l1.logBytes === evSize(l1, 'stdout.log') + evSize(l1, 'stderr.log'), `logBytes=${l1.logBytes} files=${evSize(l1, 'stdout.log')}+${evSize(l1, 'stderr.log')}`)
  const rawBasic = Buffer.byteLength(BASIC_OUT, 'utf8') + Buffer.byteLength(BASIC_ERR, 'utf8')
  expect('L7a', 'rawBytes == 子进程原始输出字节（未脱敏口径）', l1.rawBytes === rawBasic, `rawBytes=${l1.rawBytes} 期望=${rawBasic}`)
  expect('L7b', 'logBytes 与 rawBytes 分开且各自准确（脱敏后更短）', l1.logBytes < l1.rawBytes && l1.logBytes > 0, `logBytes=${l1.logBytes} rawBytes=${l1.rawBytes}`)
  expect('L8b', '普通短行不触发截断（logsTruncated=false）', l1.logsTruncated === false && l1.redaction.truncatedLines === 0, JSON.stringify({ logsTruncated: l1.logsTruncated, redaction: l1.redaction }))
  {
    const dir = path.join(REPO, l1.evidenceDir)
    const files = fs.readdirSync(dir).sort()
    expect('L9a', '证据目录只有 meta.json / stderr.log / stdout.log（无旁路原始文件）', JSON.stringify(files) === JSON.stringify(['meta.json', 'stderr.log', 'stdout.log']), JSON.stringify(files))
    const leaked = files.filter((f) => RAW_MARKS.some((m) => fs.readFileSync(path.join(dir, f), 'utf8').includes(m)))
    expect('L9b', '证据目录里任何文件（含 meta）都不含明文秘密', leaked.length === 0, `明文出现在：${leaked.join(',')}`)
  }

  /* L3 跨块到达的秘密 + L4 末尾无换行 */
  const PIECES = ['auth> Authorization: Bea', `rer ${JWT}\n`, `tail ${GH}`]
  const fSplit = fixture(
    'split.js',
    [
      `const sleep = (ms) => new Promise((r) => setTimeout(r, ms))`,
      `;(async () => {`,
      `  process.stdout.write(${JSON.stringify(PIECES[0])})`,
      `  await sleep(250)`,
      `  process.stdout.write(${JSON.stringify(PIECES[1])})`,
      `  await sleep(250)`,
      `  process.stdout.write(${JSON.stringify(PIECES[2])})`, // 末尾无换行
      `})()`
    ].join('\n') + '\n'
  )
  const l3 = await runProc({
    label: 'redact-split',
    command: `${q(process.execPath)} ${q(fSplit)}`,
    timeoutMs: 30000,
    timeoutRationale: '夹具分三段、段间各睡 250ms 后退出，实测 < 4s；30s 是余量',
    runner,
    redact: BREAK ? identity : undefined
  })
  const out3 = readEv(l3, 'stdout.log')
  expect('L3a', '跨块到达的 Bearer 令牌仍脱敏', !out3.includes('eyJhbGci') && out3.includes('Authorization: ***'), JSON.stringify(out3))
  expect('L3b', '跨块到达的 ghp_ 令牌仍脱敏', !out3.includes('ghp_') && out3.includes('gh-***'), JSON.stringify(out3))
  expect('L4', '末尾无换行的一行仍脱敏', !out3.includes('ghp_') && out3.includes('tail gh-***'), JSON.stringify(out3))

  /* L5 超长行（300KB 无换行）→ 整行截断标记；后续行照常脱敏/保留 */
  const XS = 300 * 1024
  const LONG_TAIL = `\nsummary: Bearer ${'Z'.repeat(40)} end\nPASS tail-line-kept\n`
  const fLong = fixture(
    'long.js',
    `process.stdout.write('x'.repeat(${XS}))\nprocess.stdout.write(${JSON.stringify(LONG_TAIL)})\n`
  )
  const l5 = await runProc({
    label: 'redact-long',
    command: `${q(process.execPath)} ${q(fLong)}`,
    timeoutMs: 40000,
    timeoutRationale: '夹具一次吐 ~300KB 后退出，实测 < 5s（超长行整行丢弃，不做 redact）；40s 是余量',
    runner,
    redact: BREAK ? identity : undefined
  })
  const out5 = readEv(l5, 'stdout.log')
  const capChars = streamMod ? streamMod.REDACT_LINE_CAP : 1024
  const mark5 = streamMod ? streamMod.truncationMarker(XS, capChars) : '超长行已截断'
  expect('L5a', '300KB 超长行被整行截断：只有截断标记，没有前缀内容', out5.startsWith(mark5) && !out5.includes('x'.repeat(64)), JSON.stringify(out5.slice(0, 120)))
  expect('L5b', '超长行之后的秘密行仍被脱敏', !out5.includes('Z'.repeat(24)) && out5.includes('summary: Bearer *** end'), JSON.stringify(out5.slice(-160)))
  expect('L5c', '超长行之后的诊断行保留', out5.includes('PASS tail-line-kept'), '诊断行丢了')
  expect('L5d', 'meta 暴露 pending 峰值且 ≤ 上限（有界）', typeof l5.redaction.peakPendingChars === 'number' && l5.redaction.peakPendingChars <= capChars + 2, `peak=${l5.redaction.peakPendingChars} cap=${capChars}`)
  expect('L5e', 'meta 记 logsTruncated=true、truncatedLines=1、suppressedChars 记全', l5.logsTruncated === true && l5.redaction.truncatedLines === 1 && l5.redaction.suppressedChars === XS, JSON.stringify({ logsTruncated: l5.logsTruncated, redaction: l5.redaction }))

  /* L11 上限仍生效：小上限 runner（只把这个数调小，不复制阈值），超限停命令且文件不超上限 */
  const fFlood = fixture(
    'flood-secret.js',
    [
      'const line = "Authorization: Bearer " + "eyJtopic".repeat(8) + " payload\\n"',
      'for (let i = 0; i < 2000; i++) process.stdout.write(line)',
      'setTimeout(() => {}, 8000)'
    ].join('\n') + '\n'
  )
  const l11 = await runProc({
    label: 'redact-cap',
    command: `${q(process.execPath)} ${q(fFlood)}`,
    timeoutMs: 30000,
    timeoutRationale: '小上限（4KB）下超限即杀树：夹具刷 ~200KB 触发 abort，实测 < 5s；30s 是余量',
    runner: { spawnManaged: P.spawnManaged, maxLogBytes: 4096 },
    redact: BREAK ? identity : undefined
  })
  expect('L11a', '超限仍如实分类 log-capped 且 killInvoked', l11.status === 'log-capped' && l11.killInvoked === true, `status=${l11.status} kill=${l11.killInvoked}`)
  expect('L11b', '超限后日志文件不超过上限', evSize(l11, 'stdout.log') <= 4096, `实得 ${evSize(l11, 'stdout.log')}`)
  expect('L11c', '超限日志里也没有明文秘密', !readEv(l11, 'stdout.log').includes('eyJtopic'), '明文仍在')
  expect('L11d', 'rawBytes 仍如实统计原始输出（大于未截断的日志）', l11.rawBytes > 4096 && l11.rawBytes > l11.logBytes, `raw=${l11.rawBytes} log=${l11.logBytes}`)

  /* ── M：meta 字符串也过产品 redact（邮箱 / 用户目录 / Authorization），长值有界 ── */
  {
    const EMAIL = 'someone@example.com'
    const WINPATH = 'C:\\Users\\alice\\deva'
    /* 令牌放句末、用空格收尾：产品 authorization-header 规则的取值类是 [^\s,;"']+，
       中文逗号不在排除集里，紧跟在令牌后的「，预计」会被一起吃掉——那是产品规则的既有形态，
       这里不改产品，只把断言放在规则边界清楚的位置。 */
    const rationale = `沿用上次耗时：联系 ${EMAIL}，目录 ${WINPATH}，预计 < 3s Authorization: Bearer ${JWT}`
    const fm = fixture('meta.js', 'process.stdout.write("meta-ok\\n")\n')
    const m1 = await runProc({
      label: 'redact-meta',
      command: `${q(process.execPath)} ${q(fm)}`,
      env: { ...process.env, DEVA_HOME: WINPATH },
      timeoutMs: 30000,
      timeoutRationale: rationale,
      runner
    })
    const metaText = readEv(m1, 'meta.json')
    expect('M1a', 'meta 的 timeoutRationale 过产品 redact：邮箱/用户目录/令牌都不明文', !metaText.includes(EMAIL) && !metaText.includes('alice') && !metaText.includes('eyJhbGci'), JSON.stringify(m1.timeoutRationale))
    expect('M1b', 'meta 仍保留非秘密文字（可读）', /沿用上次耗时/.test(metaText) && /预计 < 3s/.test(metaText), '非秘密文字被抹掉了')
    expect('M2', 'meta.env 的值也过产品 redact（用户目录打码）', !JSON.stringify(m1.env).includes('alice'), JSON.stringify(m1.env.DEVA_HOME))
    const LONG = 'z'.repeat(5000)
    const m3 = await runProc({
      label: 'redact-meta-long',
      command: `${q(process.execPath)} ${q(fm)}`,
      timeoutMs: 30000,
      timeoutRationale: `${LONG} Bearer ${JWT}`,
      runner
    })
    const r3 = String(m3.timeoutRationale)
    expect('M3', 'meta 长值有界：截断到上限并标出未记录字符数', r3.length <= 2048 + 60 && r3.includes('未记录') && !r3.includes('eyJhbGci'), `len=${r3.length} tail=${JSON.stringify(r3.slice(-60))}`)
  }

  /* ── E：onData 内部捕获脱敏/写盘错误 → 停进程 + status 非 ok ─────────────── */
  {
    const fe = fixture('err.js', 'process.stdout.write("Authorization: Bearer ' + JWT + '\\n");setTimeout(() => {}, 20000)\n')
    /* 只在「日志行」上抛错（输入含令牌）：meta 的 command / timeoutRationale 不含令牌，
       否则脱敏 meta 时也会抛，测到的就不是「onData 里脱敏抛错」了。 */
    const boom = (s) => {
      if (String(s).includes('eyJhbGci')) throw new Error('injected redact failure')
      return redact(s)
    }
    const e1 = await runProc({
      label: 'redact-err-redact',
      command: `${q(process.execPath)} ${q(fe)}`,
      timeoutMs: 15000,
      timeoutRationale: '夹具起后不断输出，注入的 redact 在日志行上抛错 → 立即 abort 杀树，实测 < 5s；15s 是余量',
      runner,
      redact: boom
    })
    expect('E1a', '脱敏抛错不吞：status 非 ok（log-error）', e1.status === 'log-error', `实得 ${e1.status}`)
    expect('E1b', '脱敏抛错：meta 记 logError 且已停进程（killInvoked）', typeof e1.logError === 'string' && /injected redact failure/.test(e1.logError) && e1.killInvoked === true, JSON.stringify({ logError: e1.logError, killInvoked: e1.killInvoked }))
    expect('E1c', '脱敏抛错：abortCause 写明 log-error（不冒充超时/取消）', e1.abortCause === 'log-error', `实得 ${e1.abortCause}`)

    /* 写盘异步报错：用 DI 注入一个 write 就报错的 Writable */
    const mkFailStream = () =>
      new Writable({
        write(_chunk, _enc, cb) {
          cb(new Error('injected write failure'))
        }
      })
    const e2 = await runProc({
      label: 'redact-err-write',
      command: `${q(process.execPath)} ${q(fe)}`,
      timeoutMs: 15000,
      timeoutRationale: '夹具起后不断输出，注入的写盘流首次 write 即报错 → 立即 abort 杀树，实测 < 5s；15s 是余量',
      runner,
      redact: BREAK ? identity : undefined,
      openLogStream: mkFailStream
    })
    expect('E2a', '写盘异步报错不吞：status 非 ok（log-error）', e2.status === 'log-error', `实得 ${e2.status}`)
    expect('E2b', '写盘报错：meta 记 logError 且已停进程', typeof e2.logError === 'string' && /injected write failure/.test(e2.logError) && e2.killInvoked === true, JSON.stringify({ logError: e2.logError, killInvoked: e2.killInvoked }))
  }

  /* ── 汇总 ──────────────────────────────────────────────────────────────── */
  console.log(`\n合计：PASS ${pass} / FAIL ${fails.length}${BREAK ? `  [--break=${BREAK}：期望涉密断言转红]` : ''}`)
  if (fails.length) {
    console.log('FAIL 项：' + fails.join(' '))
    process.exit(1)
  }
  process.exit(0)
}

main().catch((e) => {
  console.error('判据自身崩了：', e && e.stack ? e.stack : e)
  process.exit(2)
})
