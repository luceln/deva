#!/usr/bin/env node
/**
 * 判据：#203 思考 / 工具块按需按块拉取与出站尺寸防护。
 *
 * ## 守什么
 *
 *  1. **协议**（`shared/remote-web.ts` / `shared/remote-web-plus.ts`）：占位块带稳定的 `(src, id)` 与 `chars`，
 *     `text` 是空串；`THINKING_INLINE_CHARS = 200`、`TOOL_COMMAND_PREVIEW_CHARS` 存在；`err` 多了 `too_large`；
 *     `PlusFeature` 多 `thinking`，`plus_thinking` 请求 / 头帧 / 块帧与 `PlusThinkingError` 四码齐全；
 *     `toolBodyText` 是工具展开正文的唯一口径。
 *  2. **投影**（`views.ts`）：≤200 字的思考整段内联（不拉），更长的出占位（`text: ''` + chars + src + id）；
 *     工具块命令只留前 60 字、`chars` = 展开正文长度、`id` = tool_use id，摘要不再内联；既没命令也没摘要只带 name。
 *  3. **裁页兜底**（`views.ts` 的 `fitToBudget`）：一页密封后超预算就从页头**按展示投影下标整组**丢消息，
 *     `start` 跟着前移，至少留最新一组；没超预算时原样返回（消息数组与 start 都不动）。
 *  4. **拉取端**（`thinking.ts`）：按 `(sid, src, id)` 取 step / tail / tool 三种来源；放得下走头帧带全文
 *     （`chunks: 0`），更长按 40k 分块（头帧 `chunks > 0` + i 升序块帧）；会话或块不在 → `not-found`，
 *     参数不全 → `invalid`，超过 `THINKING_MAX_CHARS` → `too-large`；**只读**（不碰历史锁、不写盘）。
 *  5. **出站防护**：`RawConn.maxTextChars` 由 relay / 内网两处传输层给出，`secure.ts` 拦下超限帧改发
 *     `err{code:'too_large'}`（不是静默断连）；两个中转的 `MAX_FRAME` 仍是 1 MiB（没被调大也没被调小）。
 *  6. **流式帧**（`chat-stream.ts`）：入参序列化超过 8k 字符的 tool 帧整帧不带 `args`；一次 flush 攒下的
 *     正文 / 思考按 8k 拆成多帧（单帧不超中转上限）。
 *  7. **手机端**：`thinking-cache` 键含 sid（切会话不串）、同 key 在途去重、并发上限 2、`not-found` 清该块缓存、
 *     `clearThinkingCache(sid)` 清整个会话；`plus-real` 按 rid 收头帧 / 块帧、断线与 `session_gone` 清缓存与在途、
 *     能力位 `thinking` 才发帧；`display-level` 的占位块点开才走 `LazyBody`。
 *  8. **反向注入**（`--break=<name>`）：每个变体都要让至少一条断言红（见 BREAKS），锚点不在了直接报错（防假红）。
 *
 * 用法：`node .deva/qa/check-203-thinking-lazy.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const MOBILE = path.join(SRC, 'mobile-plus')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'thinking-lazy')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-thinking-lazy-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] }, display: { messageLevel: 'all' } }, null, 2)
)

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
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))
const eq = (n, a, e) => {
  const A = JSON.stringify(a)
  const E = JSON.stringify(e)
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 反向注入：每处编辑锚点必须存在，否则报错（防止改名后「注入没生效」却当红） ── */

/**
 * 每个变体：`[文件过滤器, [[锚点, 替换], ...]]`。
 * 锚点必须逐字存在（`readSrc` 与打包插件都会核），防止改名后「注入没生效」却当成红。
 */
const BREAKS = {
  /** 工具块命令不截断（整条内联）→ T1 必须变红。 */
  'no-cmd-cut': [
    [/web[\/]views\.ts$/, [['const head = command ? command.slice(0, TOOL_COMMAND_PREVIEW_CHARS) : undefined', 'const head = command']]]
  ],
  /** 工具块继续内联摘要 → T2 必须变红。 */
  'tool-inline-summary': [
    [
      /web[\/]views\.ts$/,
      [['    chars: toolBodyText(command, summary).length,', "    chars: toolBodyText(command, summary).length,\n    text: summary,"]]
    ]
  ],
  /** 思考块一律内联（不出占位）→ K2 必须变红。 */
  'inline-always': [
    [
      /web[\/]views\.ts$/,
      [["if (text.length <= THINKING_INLINE_CHARS) return { k: 'thinking', text }", "return { k: 'thinking', text }"]]
    ]
  ],
  /** 占位块的 chars 写成 0（折叠行拿不到长度）→ K2 必须变红。 */
  'chars-zero': [
    [
      /web[\/]views\.ts$/,
      [["return { k: 'thinking', text: '', chars: text.length, src, id }", "return { k: 'thinking', text: '', chars: 0, src, id }"]]
    ]
  ],
  /** 裁页恒不裁 → C2 / C3 必须变红。 */
  'no-cut': [[/web[\/]views\.ts$/, [['  if (cut === 0) return { messages, start }', '  return { messages, start }']]]],
  /** 裁页只丢一条（把「序号.1」拆开）→ C3 的同组断言必须变红。 */
  'partial-group': [
    [
      /web[\/]views\.ts$/,
      [['    while (next < messages.length && groupOf(messages[next]) === key) next++', '    next = cut + 1']]
    ]
  ],
  /** 拉取端不分块（超长也塞进一条头帧）→ H2 必须变红。 */
  'no-chunk': [[/web[\/]thinking\.ts$/, [['if (text.length <= THINKING_CHUNK_CHARS) {', 'if (true) {']]]],
  /** 块取不到时回空串而不是 not-found → H3 / H4 必须变红。 */
  'missing-as-empty': [
    [/web[\/]thinking\.ts$/, [['const text = partText(sid, src, id)', "const text = partText(sid, src, id) ?? ''"]]]
  ],
  /** 不判超长 → H7 必须变红。 */
  'no-too-large': [[/web[\/]thinking\.ts$/, [['if (text.length > THINKING_MAX_CHARS)', 'if (false)']]]],
  /** 出站不判超限（超限帧照发）→ G2 必须变红。 */
  'no-outbound-guard': [[/web[\/]secure\.ts$/, [['if (max !== undefined) {', 'if (false) {']]]],
  /** 在途不去重（同 key 发两次）→ A1 必须变红。 */
  'no-dedupe': [
    [/features[\/]chat[\/]thinking-cache\.ts$/, [['  const already = inflight.get(key)\n  if (already) return already\n', '']]]
  ],
  /** 并发不限 → A2 / A3 必须变红。 */
  'parallel-unbounded': [[/features[\/]chat[\/]thinking-cache\.ts$/, [['const MAX_PARALLEL = 2', 'const MAX_PARALLEL = 99']]]]
}

/** 读源码并套上当前 `--break` 的编辑（静态断言与打包都走这里，静态锚点的注入才真生效）。 */
function readSrc(file) {
  let src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  if (!BREAK) return src
  const list = BREAKS[BREAK]
  if (!list) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  // 过滤器一律按正斜杠路径匹配：Windows 上 `a.path` 是反斜杠，而 BREAKS 里的 `[\/]` 只含正斜杠，
  // 拿原样路径去试会一处都匹配不上——注入静默失效，`--break` 就成了空防线（实测踩过）。
  const norm = file.replace(/\\/g, '/')
  for (const [filter, edits] of list) {
    if (!filter.test(norm)) continue
    let hit = false
    for (const [from, to] of edits) {
      if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
      src = src.replace(from, to)
      hit = true
    }
    if (hit) appliedBreaks.add(BREAK)
  }
  return src
}

/** 本轮真被注入过的变体集合：`--break` 跑完要核它非空，否则就是「注入没进」而不是「断言不咬」。 */
const appliedBreaks = new Set()

/** 打包时把同一套编辑注入源码（运行时断言也受影响）。 */
function breakPlugin() {
  if (!BREAK) return []
  const list = BREAKS[BREAK]
  return [
    {
      name: 'qa-break',
      setup(b) {
        b.onLoad({ filter: /\.tsx?$/ }, (a) => {
          const norm = a.path.replace(/\\/g, '/')
          if (!list.some(([filter]) => filter.test(norm))) return null
          const contents = readSrc(a.path)
          return { contents, loader: norm.endsWith('.tsx') ? 'tsx' : 'ts' }
        })
      }
    }
  ]
}

const readWeb = (name) => readSrc(path.join(WEB, name))
const viewsSrc = stripComments(readWeb('views.ts'))
const thinkingSrc = stripComments(readWeb('thinking.ts'))
const secureSrc = stripComments(readWeb('secure.ts'))
const connSrc = stripComments(readWeb('conn.ts'))
const adapterSrc = stripComments(readWeb('adapter.ts'))
const membersSrc = stripComments(readWeb('members.ts'))
const streamSrc = stripComments(readWeb('chat-stream.ts'))
const relaySrc = stripComments(readWeb('relay.ts'))
const serverSrc = stripComments(readWeb('server.ts'))
const webSrc = stripComments(readSrc(path.join(SHARED, 'remote-web.ts')))
const cryptoSrc = stripComments(readSrc(path.join(SHARED, 'remote-crypto.ts')))
const plusSrc = stripComments(readSrc(path.join(SHARED, 'remote-web-plus.ts')))
const cacheSrc = stripComments(readSrc(path.join(MOBILE, 'features', 'chat', 'thinking-cache.ts')))
const levelSrc = stripComments(readSrc(path.join(MOBILE, 'features', 'chat', 'display-level.tsx')))
const realSrc = stripComments(readSrc(path.join(MOBILE, 'plus-real.ts')))
const relayAppSrc = stripComments(readSrc(path.join(REPO, 'apps', 'relay', 'src', 'index.ts')))
const relayNodeSrc = stripComments(readSrc(path.join(REPO, 'apps', 'relay-node', 'src', 'relay.ts')))

/* ── S：静态契约与接线 ─────────────────────────────────────────────────────── */

function statics() {
  yes(
    'S1 shared/remote-web：占位块字段与阈值',
    /export type WebPartSrc = 'step' \| 'tail' \| 'tool'/.test(webSrc) &&
      /export const THINKING_INLINE_CHARS = 200/.test(webSrc) &&
      /export const TOOL_COMMAND_PREVIEW_CHARS = \d+/.test(webSrc) &&
      /\| \{ k: 'thinking'; text: string; chars\?: number; src\?: WebPartSrc; id\?: string \}/.test(webSrc) &&
      /\| \{ k: 'tool'; name: string; command\?: string; text\?: string; chars\?: number; id\?: string \}/.test(webSrc) &&
      /code: 'bad_request' \| 'gone' \| 'version' \| 'too_large'/.test(webSrc)
  )
  yes(
    'S2 shared/remote-web-plus：plus_thinking 三帧 + 能力位 + 口径单源 toolBodyText',
    /\| 'thinking'/.test(plusSrc) &&
      /\| \{ t: 'plus_thinking'; rid: string; sid: string; src\?: WebPartSrc; id: string \}/.test(plusSrc) &&
      /\| \{ t: 'plus_thinking'; rid: string; ok: true; chars: number; chunks: number; text\?: string \}/.test(plusSrc) &&
      /\| \{ t: 'plus_thinking_chunk'; rid: string; i: number; text: string \}/.test(plusSrc) &&
      /export type PlusThinkingError = 'invalid' \| 'not-found' \| 'too-large' \| 'error'/.test(plusSrc) &&
      /export const THINKING_CHUNK_CHARS = 40_000/.test(plusSrc) &&
      /export function toolBodyText\(command\?: string, summary\?: string\): string \{/.test(plusSrc)
  )
  const toolPartAt = viewsSrc.indexOf('function toolPart(b:')
  const toolPartBrace = toolPartAt >= 0 ? viewsSrc.indexOf('): WebPart {', toolPartAt) : -1
  const toolPartBody = toolPartBrace >= 0 ? sliceBraced(viewsSrc, viewsSrc.indexOf('{', toolPartBrace)) : ''
  yes(
    'S3 views.toolPart：命令截断 + chars + id，不再内联摘要',
    !!toolPartBody &&
      /command\.slice\(0, TOOL_COMMAND_PREVIEW_CHARS\)/.test(toolPartBody) &&
      /chars: toolBodyText\(command, summary\)\.length/.test(toolPartBody) &&
      /id: b\.id/.test(toolPartBody) &&
      !/text:/.test(toolPartBody) &&
      /if \(!command && !summary\) return \{ k: 'tool', name: b\.name \}/.test(toolPartBody)
  )
  const thinkPartAt = viewsSrc.indexOf('function thinkingPart(')
  const thinkPartBody = thinkPartAt >= 0 ? sliceBraced(viewsSrc, viewsSrc.indexOf('{', thinkPartAt)) : ''
  yes(
    'S4 views.thinkingPart：200 字内联，超出出占位（text 空串）',
    !!thinkPartBody &&
      /if \(text\.length <= THINKING_INLINE_CHARS\) return \{ k: 'thinking', text \}/.test(thinkPartBody) &&
      /return \{ k: 'thinking', text: '', chars: text\.length, src, id \}/.test(thinkPartBody) &&
      /thinkingPart\(think, 'tail', anchor\)/.test(viewsSrc) &&
      /thinkingPart\(think, 'step', b\.id\)/.test(viewsSrc)
  )
  yes(
    'S5 views.fitToBudget：页头整组丢消息、start 前移、至少留一组、预算留余量',
    /const PAGE_SEALED_BUDGET = 900_000/.test(viewsSrc) &&
      /export function sealedCharsEstimate\(plainBytes: number\): number/.test(viewsSrc) &&
      /const groupOf = \(m: WebMessage\): string => m\.id\.split\('\.'\)\[0\]/.test(viewsSrc) &&
      /while \(next < messages\.length && groupOf\(messages\[next\]\) === key\) next\+\+/.test(viewsSrc) &&
      /if \(next >= messages\.length\) break/.test(viewsSrc)
  )
  yes(
    'S6 adapter：plus_thinking 路由 + 能力位 + 两处 history 帧都过 fitToBudget',
    /case 'plus_thinking':\n\s*return handlePlusThinking\(\(f\) => conn\.send\(f\), f\)/.test(adapterSrc) &&
      /'chat-bg', 'thinking'/.test(adapterSrc) &&
      (adapterSrc.match(/const page = fitToBudget\(messages, start, \{ t: 'history'/g) || []).length === 2 &&
      (adapterSrc.match(/messages: page\.messages, start: page\.start/g) || []).length === 2
  )
  yes(
    'S7 members：成员会话一页同样过 fitToBudget',
    /const page = fitToBudget\(messages, start, \{ t: 'plus_member_history'/.test(membersSrc) &&
      /messages: page\.messages, start: page\.start/.test(membersSrc)
  )
  yes(
    'S8 thinking.ts：只读 + 三种来源 + 三个失败码',
    /src === 'tool'/.test(thinkingSrc) &&
      /s\.thinkingTail\?\.\[id\]/.test(thinkingSrc) &&
      /s\.thinking\?\.\[id\]/.test(thinkingSrc) &&
      /toolBodyText\(command, summary\)/.test(thinkingSrc) &&
      /fail\('not-found'/.test(thinkingSrc) &&
      /fail\('invalid'/.test(thinkingSrc) &&
      /fail\('too-large'/.test(thinkingSrc) &&
      !/historyLocked|\.save\(|writeFile/.test(thinkingSrc)
  )
  yes(
    'S9 出站防护：传输层给出上限、secure 拦下改发 err.too_large',
    /readonly maxTextChars\?: number/.test(connSrc) &&
      /maxTextChars: RELAY_MAX_TEXT_CHARS/.test(relaySrc) &&
      /maxTextChars: MAX_FRAME_CHARS \* 3 - 64/.test(serverSrc) &&
      /if \(max !== undefined\) \{/.test(secureSrc) &&
      /ch\.sealWithin\(frame, max\)/.test(secureSrc) &&
      /code: 'too_large'/.test(secureSrc) &&
      /ch\.sealWithin\(\{ t: 'err', code: 'too_large', message: TOO_LARGE_MESSAGE \}, max\)/.test(secureSrc) &&
      /'text' in err\) raw\.sendText\(err\.text\)/.test(secureSrc)
  )
  yes(
    'S13b 加密通道 sealWithin：超限不消耗发送序号（seal 走同一个 sealAt）',
    /sealWithin\(payload: unknown, maxChars: number\): \{ text: string \} \| \{ tooLarge: number \}/.test(cryptoSrc) &&
      /this\.sealAt\(this\.sendSeq\++, payload\)/.test(cryptoSrc) &&
      /this\.sealAt\(this\.sendSeq, payload\)/.test(cryptoSrc) &&
      /if \(text\.length > maxChars\) return \{ tooLarge: text\.length \}\n\s*this\.sendSeq\+\+/.test(cryptoSrc)
  )
  yes(
    'S10 两个中转的 MAX_FRAME 仍是 1 MiB（只加说明，没调数）',
    /const MAX_FRAME = 1024 \* 1024/.test(relayAppSrc) && /export const MAX_FRAME = 1024 \* 1024/.test(relayNodeSrc)
  )
  yes(
    'S11 chat-stream：大入参省略 args + 正文 / 思考按 8k 分块',
    /const STREAM_TEXT_CHUNK_CHARS = 8_000/.test(streamSrc) &&
      /const STREAM_TOOL_ARGS_CHARS = 8_000/.test(streamSrc) &&
      /if \(size <= STREAM_TOOL_ARGS_CHARS\) return \{ \.\.\.tool \}/.test(streamSrc) &&
      /return \{ \.\.\.tool, args: undefined \}/.test(streamSrc)
  )
  yes(
    'S12 手机端：缓存键含 sid、并发 2、帧分派与会话清理',
    /function keyOf\(sid: string, src: WebPartSrc, id: string\): string \{\n\s*return `\$\{sid\}\|\$\{src\}\|\$\{id\}`/.test(cacheSrc) &&
      /const MAX_PARALLEL = 2/.test(cacheSrc) &&
      /case 'plus_thinking':\n\s*this\.onThinking\(f\)/.test(realSrc) &&
      /case 'plus_thinking_chunk':\n\s*this\.onThinkingChunk\(f\)/.test(realSrc) &&
      /clearThinkingCache\(id\)/.test(realSrc) &&
      /this\.thinkingSupported = thinking/.test(realSrc)
  )
  yes(
    'S13 display-level：占位块（带 id）点开才拉，内联块照旧直接画',
    /function LazyBody\(/.test(levelSrc) &&
      /peekThinking\(sid, src, id\)/.test(levelSrc) &&
      /pullThinking\(fetcher, sid, src, id\)/.test(levelSrc) &&
      /src="tool"/.test(levelSrc) &&
      /src=\{d\.src \?\? 'step'\}/.test(levelSrc)
  )
}

/* ── 构建 bundle（真 chat-store / chat-display / views / thinking / secure / chat-stream） ── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as V from ${JSON.stringify(path.join(WEB, 'views.ts'))}`,
      `export * as TH from ${JSON.stringify(path.join(WEB, 'thinking.ts'))}`,
      `export * as SEC from ${JSON.stringify(path.join(WEB, 'secure.ts'))}`,
      `export * as CS from ${JSON.stringify(path.join(WEB, 'chat-stream.ts'))}`,
      `export * as D from ${JSON.stringify(path.join(SVC, 'chat-display.ts'))}`,
      `export * as TA from ${JSON.stringify(path.join(SVC, 'thinking-anchor.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as rw from ${JSON.stringify(path.join(SHARED, 'remote-web.ts'))}`,
      `export * as rwp from ${JSON.stringify(path.join(SHARED, 'remote-web-plus.ts'))}`,
      `export * as C from ${JSON.stringify(path.join(SHARED, 'remote-crypto.ts'))}`,
      `export * as TC from ${JSON.stringify(path.join(MOBILE, 'features', 'chat', 'thinking-cache.ts'))}`
    ].join('\n')
  )
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins: breakPlugin()
  })
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return require(out)
}

/* ── 运行时 ───────────────────────────────────────────────────────────────── */

/** 造一个会话：一条 user + 一条 assistant（带 tool_use 与 text），并写上三条边车。 */
function seed(store, id, opt) {
  const s = store.ensureSession(id, { personaId: 'general' })
  s.messages = [
    { role: 'user', content: '跑一下' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '先看一眼' },
        { type: 'tool_use', id: 'tu1', name: 'run_command', input: { command: opt.command } },
        { type: 'tool_result', tool_use_id: 'tu1', content: 'ok', is_error: false }
      ]
    }
  ]
  s.thinking = { tu1: opt.step }
  s.thinkingTail = {}
  s.summaries = { tu1: opt.summary }
  store.save(id)
  return s
}

async function runtime(M) {
  const { V, TH, SEC, CS, D, TA, store, rw, rwp, C, TC } = M

  /* K：投影 */
  const SHORT = 'x'.repeat(rw.THINKING_INLINE_CHARS)
  seed(store, 'sess203-short', { command: 'ls', summary: '列目录', step: SHORT })
  const shortParts = V.toWebRange(D.loadDisplay('sess203-short'), 0, D.loadDisplay('sess203-short').length, false, 'sess203-short')[1].parts
  const shortThink = shortParts.find((p) => p.k === 'thinking')
  yes('K1 ≤200 字的思考整段内联（不带 id、不拉取）', !!shortThink && shortThink.text === SHORT && shortThink.id === undefined, JSON.stringify(shortThink && shortThink.text.length))

  const LONG = 'y'.repeat(rw.THINKING_INLINE_CHARS + 1)
  seed(store, 'sess203-long', { command: 'cat a.ts', summary: '读了 a.ts', step: LONG })
  const longAll = D.loadDisplay('sess203-long')
  const longParts = V.toWebRange(longAll, 0, longAll.length, false, 'sess203-long')[1].parts
  const longThink = longParts.find((p) => p.k === 'thinking')
  yes(
    'K2 超过 200 字的思考出占位：text 空串 + chars 全文长度 + src=step + id=tool_use id',
    !!longThink && longThink.text === '' && longThink.chars === LONG.length && longThink.src === 'step' && longThink.id === 'tu1',
    JSON.stringify(longThink)
  )

  /* 收尾步（tail）占位：正文锚点由 thinkingTail 提供 */
  const s2 = store.ensureSession('sess203-tail', { personaId: 'general' })
  s2.messages = [
    { role: 'user', content: '说点什么' },
    { role: 'assistant', content: [{ type: 'text', text: '最终回答' }] }
  ]
  const anchorOf = TA.thinkingTailAnchor('最终回答')
  s2.thinking = {}
  s2.thinkingTail = { [anchorOf]: 'z'.repeat(400) }
  s2.summaries = {}
  store.save('sess203-tail')
  const tailAll = D.loadDisplay('sess203-tail')
  const tailParts = V.toWebRange(tailAll, 0, tailAll.length, false, 'sess203-tail')[1].parts
  const tailThink = tailParts.find((p) => p.k === 'thinking')
  yes(
    'K3 收尾步思考占位用 src=tail，id 是正文锚点',
    !!tailThink && tailThink.src === 'tail' && tailThink.id === anchorOf && tailThink.text === '',
    JSON.stringify({ src: tailThink && tailThink.src, id: tailThink && tailThink.id })
  )

  /* 工具块占位 */
  const longCmd = `grep -rn "foo" ${'deep/'.repeat(30)}*`
  seed(store, 'sess203-tool', { command: longCmd, summary: '找到 3 处', step: SHORT })
  const toolAll = D.loadDisplay('sess203-tool')
  const toolParts = V.toWebRange(toolAll, 0, toolAll.length, false, 'sess203-tool')[1].parts
  const tool = toolParts.find((p) => p.k === 'tool')
  yes(
    'T1 工具块：命令只留前 60 字、chars = 展开正文长度、id = tool_use id',
    !!tool &&
      tool.command === longCmd.slice(0, rw.TOOL_COMMAND_PREVIEW_CHARS) &&
      tool.chars === rwp.toolBodyText(longCmd, '找到 3 处').length &&
      tool.id === 'tu1',
    JSON.stringify({ cmd: tool && tool.command, chars: tool && tool.chars })
  )
  yes('T2 工具块不再内联摘要（text 缺省）', !!tool && tool.text === undefined, JSON.stringify(tool && tool.text))

  /* 既没命令也没摘要：只带 name（不产占位）。直接喂一条展示消息——chat-display 会把没摘要的已完成调用补成
     「未完成」，走真实会话到不了「摘要为空」这条分支。 */
  const bare = V.toWebMessages(
    {
      role: 'assistant',
      blocks: [
        { kind: 'text', text: '看完了' },
        { kind: 'tool', id: 'tu9', name: 'list_dir', args: { path: '.' }, status: 'ok' }
      ],
      durationMs: 0
    },
    0,
    false,
    undefined,
    undefined,
    'all'
  )
  const plainTool = (bare[0] && bare[0].parts || []).find((p) => p.k === 'tool')
  yes(
    'T3 没命令也没摘要的工具块只带 name（不产占位、不拉取）',
    !!plainTool && plainTool.name === 'list_dir' && plainTool.id === undefined && plainTool.chars === undefined,
    JSON.stringify(plainTool)
  )

  /* C：裁页 */
  const small = [
    { id: '1', role: 'user', text: 'a' },
    { id: '2', role: 'assistant', parts: [{ k: 'text', text: 'b' }] }
  ]
  const kept = V.fitToBudget(small, 7, { t: 'history', sid: 'x', start: 7, end: 9, total: 9 })
  yes('C1 一页没超预算时原样返回（消息与 start 都不动）', kept.messages === small && kept.start === 7, JSON.stringify(kept.start))

  const big = []
  for (let i = 0; i < 30; i++) {
    big.push({ id: String(i), role: 'assistant', parts: [{ k: 'text', text: 'w'.repeat(40_000) }] })
    big.push({ id: `${i}.1`, role: 'assistant', parts: [{ k: 'text', text: 'v'.repeat(40_000) }] })
  }
  const fit = V.fitToBudget(big, 0, { t: 'history', sid: 'x', start: 0, end: big.length, total: big.length })
  const bytes = Buffer.byteLength(JSON.stringify({ t: 'history', sid: 'x', messages: fit.messages, start: fit.start, end: big.length, total: big.length }))
  yes(
    'C2 超预算就从页头裁：估算密封长度落回 900k 内、start 前移到裁后首条的展示下标',
    fit.messages.length < big.length &&
      V.sealedCharsEstimate(bytes) <= 900_000 &&
      fit.start === Number(fit.messages[0].id.split('.')[0]),
    JSON.stringify({ cut: big.length - fit.messages.length, start: fit.start, est: V.sealedCharsEstimate(bytes) })
  )
  const groups = new Set(big.map((m) => m.id.split('.')[0]))
  const keptGroups = new Set(fit.messages.map((m) => m.id.split('.')[0]))
  const wholeGroups = [...keptGroups].every((g) => fit.messages.filter((m) => m.id.split('.')[0] === g).length >= 2)
  yes(
    'C3 按展示投影下标整组丢（同一条消息拆出的「序号.N」不拆开），且至少留最新一组',
    wholeGroups && keptGroups.has('29') && groups.size > keptGroups.size,
    JSON.stringify({ keptGroups: keptGroups.size, last: fit.messages[fit.messages.length - 1].id })
  )

  /* H：拉取端回帧 */
  const sent = []
  const send = (f) => sent.push(f)

  await TH.handlePlusThinking(send, { rid: 'r1', sid: 'sess203-long', src: 'step', id: 'tu1' })
  eq('H1 短内容（≤40k）：一条头帧带全文、chunks=0', sent.map((f) => [f.t, f.ok, f.chunks, (f.text || '').length]), [['plus_thinking', true, 0, LONG.length]])

  sent.length = 0
  const HUGE = 'q'.repeat(100_000)
  const s4 = store.ensureSession('sess203-big', { personaId: 'general' })
  s4.messages = [{ role: 'user', content: 'go' }]
  s4.thinking = { tu7: HUGE }
  s4.thinkingTail = {}
  s4.summaries = {}
  store.save('sess203-big')
  await TH.handlePlusThinking(send, { rid: 'r2', sid: 'sess203-big', id: 'tu7' })
  const head = sent[0]
  const chunks = sent.filter((f) => f.t === 'plus_thinking_chunk')
  yes(
    'H2 长内容：头帧 chunks=3 不带 text，随后 3 条块帧 i=0..2 拼起来等于全文',
    head && head.ok === true && head.chunks === 3 && head.text === undefined && chunks.length === 3 &&
      chunks.map((c) => c.i).join(',') === '0,1,2' &&
      chunks.map((c) => c.text).join('') === HUGE,
    JSON.stringify({ chunks: head && head.chunks, n: chunks.length })
  )

  sent.length = 0
  await TH.handlePlusThinking(send, { rid: 'r3', sid: 'sess203-big', id: 'nope' })
  const nf = sent[0]
  yes('H3 块已不在（删轮 / 回滚）→ ok:false + not-found', sent.length === 1 && nf.ok === false && nf.error === 'not-found', JSON.stringify(nf))

  sent.length = 0
  await TH.handlePlusThinking(send, { rid: 'r4', sid: 'sess203-gone', id: 'tu1' })
  yes('H4 会话不在 → not-found（不是静默成功）', sent.length === 1 && sent[0].ok === false && sent[0].error === 'not-found')

  sent.length = 0
  await TH.handlePlusThinking(send, { rid: 'r5', sid: 'sess203-long', src: 'step' })
  yes('H5 参数不全（缺 id）→ invalid，且 rid 原样带回', sent.length === 1 && sent[0].error === 'invalid' && sent[0].rid === 'r5', JSON.stringify(sent[0]))

  sent.length = 0
  await TH.handlePlusThinking(send, { rid: 'r6', sid: 'sess203-long', src: 'bogus', id: 'tu1' })
  yes('H6 src 不在三值内 → invalid', sent.length === 1 && sent[0].error === 'invalid')

  sent.length = 0
  const s5 = store.ensureSession('sess203-toolbig', { personaId: 'general' })
  s5.messages = [{ role: 'user', content: 'go' }]
  s5.thinking = {}
  s5.thinkingTail = {}
  s5.summaries = { tu8: 'r'.repeat(rwp.THINKING_MAX_CHARS + 10) }
  store.save('sess203-toolbig')
  await TH.handlePlusThinking(send, { rid: 'r7', sid: 'sess203-toolbig', src: 'tool', id: 'tu8' })
  yes('H7 超过 THINKING_MAX_CHARS → too-large（手机不拉整段）', sent.length === 1 && sent[0].error === 'too-large', JSON.stringify(sent[0] && sent[0].error))

  sent.length = 0
  await TH.handlePlusThinking(send, { rid: 'r8', sid: 'sess203-tool', src: 'tool', id: 'tu1' })
  const toolFrame = sent[0]
  eq(
    'H8 src=tool：回的是展开正文（$ 完整命令 + 摘要），与投影算 chars 的口径一致',
    [toolFrame.ok, toolFrame.text, toolFrame.text.length],
    [true, rwp.toolBodyText(longCmd, '找到 3 处'), rwp.toolBodyText(longCmd, '找到 3 处').length]
  )

  /* 出站防护：真握手 → 发一条超限帧，应改发 err.too_large 而不断连 */
  const frames = []
  let closed = false
  const secret = C.randomKey(32)
  const { hi, priv } = C.phoneHello('pair', 'dev203')
  let inner = null
  const gate = SEC.createSecureGate({
    lookup: async () => ({ secret }),
    onProven: () => undefined,
    onFailed: () => undefined,
    sink: {
      attach(conn) {
        inner = conn
        return { onFrame: () => undefined, onClose: () => undefined }
      }
    }
  })
  const rawHandlers = gate.attach({
    via: 'relay',
    remote: 'qa',
    maxTextChars: 2_000,
    sendText: (text) => frames.push(text),
    close: () => {
      closed = true
    }
  })
  rawHandlers.onText(JSON.stringify(hi))
  await sleep(5)
  const reply = JSON.parse(frames.shift())
  const phone = C.phoneFinish(hi, priv, secret, reply)
  rawHandlers.onText(JSON.stringify(phone.seal({ t: 'refresh' })))
  await sleep(5)
  yes('G1 握手后建出站连接（出站帧经 secure 的 send 走）', !!inner && typeof inner.send === 'function' && inner.visible === true)
  frames.length = 0
  inner.send({ t: 'history', sid: 's', messages: [{ id: '1', role: 'assistant', parts: [{ k: 'text', text: 'w'.repeat(4_000) }] }], start: 0, end: 1, total: 1 })
  const out = frames.map((t) => phone.open(JSON.parse(t)))
  yes(
    'G2 超限帧被拦下，改发 err.too_large（不是静默断连、也不是把大帧发出去）',
    !closed && out.length === 1 && !!out[0] && out[0].t === 'err' && out[0].code === 'too_large',
    JSON.stringify(out.map((f) => (f && f.t) + ':' + (f && f.code)))
  )
  frames.length = 0
  inner.send({ t: 'pong' })
  const passthrough = frames.map((t) => phone.open(JSON.parse(t)))
  yes(
    'G3 被拦之后下一帧仍能解开（试封没跳号），没超限的帧照常发出',
    passthrough.length === 1 && !!passthrough[0] && passthrough[0].t === 'pong',
    JSON.stringify(passthrough)
  )

  /* 流式帧：大入参省略、长文本分块 */
  const streamed = []
  const hub = new CS.ChatStreamHub((sid, f) => streamed.push(f))
  hub.onEvent('turn1', 's1', { type: 'turn_start' })
  hub.onEvent('turn1', 's1', {
    type: 'tool_call',
    id: 'c1',
    name: 'write_file',
    args: { path: 'a', content: 'x'.repeat(20_000) }
  })
  hub.flush('s1')
  const bigTool = streamed.find((f) => f.tool)
  yes(
    'F1 入参超过 8k 字符的 tool 帧整帧不带 args（其余字段照旧）',
    !!bigTool && bigTool.tool.args === undefined && bigTool.tool.name === 'write_file' && bigTool.tool.status === 'running',
    JSON.stringify(bigTool && Object.keys(bigTool.tool))
  )
  streamed.length = 0
  hub.onEvent('turn1', 's1', { type: 'text_delta', text: 'w'.repeat(20_000) })
  hub.flush('s1')
  const textFrames = streamed.filter((f) => f.text)
  yes(
    'F2 一次 flush 攒的 20k 正文拆成多帧，每帧不超 8k',
    textFrames.length === 3 &&
      textFrames.every((f) => f.text.length <= 8_000) &&
      textFrames.map((f) => f.text).join('') === 'w'.repeat(20_000),
    JSON.stringify(textFrames.map((f) => f.text.length))
  )
  hub.stop()

  /* 手机端缓存：去重 / 并发 / 清理 */
  const calls = []
  const resolvers = []
  const fetcher = (sid, src, id) => {
    calls.push(`${sid}|${src}|${id}`)
    return new Promise((res) => resolvers.push(res))
  }
  const p1 = TC.pullThinking(fetcher, 'S', 'step', 'A')
  const p2 = TC.pullThinking(fetcher, 'S', 'step', 'A')
  yes('A1 同一个 key 连拉两次只发一帧（在途共用同一个 promise）', calls.length === 1 && p1 === p2, JSON.stringify(calls))
  TC.pullThinking(fetcher, 'S', 'step', 'B')
  TC.pullThinking(fetcher, 'S', 'step', 'C')
  yes('A2 并发上限 2：第三块排队，暂不发帧', calls.length === 2, JSON.stringify(calls))
  resolvers[0]({ ok: true, text: 'AAA' })
  await sleep(5)
  yes('A3 前一帧回来后队列里的第三块才发出', calls.length === 3 && calls[2] === 'S|step|C', JSON.stringify(calls))
  const cached = TC.peekThinking('S', 'step', 'A')
  yes('A4 成功后写缓存（peek 命中）', cached === 'AAA', JSON.stringify(cached))
  resolvers[1]({ ok: true, text: 'BBB' })
  resolvers[2]({ ok: true, text: 'CCC' })
  await sleep(5)
  const before = calls.length
  const again = await TC.pullThinking(fetcher, 'S', 'step', 'B')
  yes('A5 再展开同一块走缓存、不再发帧', again.ok === true && again.text === 'BBB' && calls.length === before)

  TC.clearThinkingCache('S')
  yes('A6 clearThinkingCache(sid) 清掉该会话的所有块', TC.peekThinking('S', 'step', 'A') === null && TC.peekThinking('S', 'step', 'B') === null)
  let nfCalls = 0
  const nfFetch = () => {
    nfCalls++
    return Promise.resolve({ ok: false, error: 'not-found' })
  }
  const gone = await TC.pullThinking(nfFetch, 'S', 'step', 'Z')
  const retry = await TC.pullThinking(nfFetch, 'S', 'step', 'Z')
  yes(
    'A7 not-found 不写缓存、在途放掉（再点一次会重新问电脑）',
    gone.ok === false && doneOk(retry) === false && nfCalls === 2 && TC.peekThinking('S', 'step', 'Z') === null,
    JSON.stringify({ calls: nfCalls })
  )
  TC.resetThinkingInflight()
  const s6 = await TC.pullThinking(undefined, 'S', 'step', 'Q')
  yes('A8 没有拉取入口（旧电脑端没声明能力）→ 直接 failed，不发帧', s6.ok === false && s6.error === 'failed')
}

const doneOk = (r) => r && r.ok === true

async function main() {
  statics()
  const M = await build()
  await runtime(M)
  console.log(`\n${pass} 通过 / ${fail} 失败${BREAK ? `（--break=${BREAK}）` : ''}`)
  // 两种失败都要报：注入根本没进源码（appliedBreaks 空），和注入进了但断言不咬（fail 为 0）。
  if (BREAK && appliedBreaks.size === 0) {
    console.log(`QA_BREAK=${BREAK} 的编辑一处都没落进源码 —— 注入失效（先查锚点与路径过滤器）`)
  } else if (BREAK && fail === 0) {
    console.log(`QA_BREAK=${BREAK} 没有让任何断言变红 —— 这个注入无效（注入进了但断言不咬）`)
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
    fs.rmSync(OUT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(fail || (BREAK && (fail === 0 || appliedBreaks.size === 0)) ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
