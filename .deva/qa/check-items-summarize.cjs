#!/usr/bin/env node
/**
 * 「最近事项·一句话」`items-summarize.ts` —— 行为级判据（#76 阶段 B / 阶段 C）。
 *
 * ## 它管什么
 *
 * 一句话由 `attachSentences(draft)` 同步返回（不 await 模型）。几条静默坏法：
 *
 *  - 缓存指纹不随合并后成员变 → 成员增删/对象被写入刷了 `updatedAt` 后还回旧句子；
 *  - 指纹不看模型 / 语言 → 换模型、切英文后还回旧句子；
 *  - 没缓存却不去起后台生成 → 永远停在 `pending`；
 *  - 失败不冷却 → 每次取数都打一次模型（限流时雪崩）；
 *  - 模型解析不了却仍标 `ok` → 界面显示空白而不是提示「用默认文案」；
 *  - `cleanSentence` 不剥 Markdown / 不取首行 / 超长不截断 → 一句里夹着 `##`、列表符，或模型多给十几个字
 *    就整条退回规则文案；
 *  - 收窄后为空（真判空）不留痕 → 主进程日志里只有抛错那一支，分不清是没调模型还是被收窄规则判空。
 *
 * ## 跑法
 *
 *   node .deva/qa/check-items-summarize.cjs
 *   node .deva/qa/check-items-summarize.cjs --break=no-signature
 *
 * 每个场景一个子进程 + 独立 DEVA_HOME（config / secrets / 会话存档都是模块级只读一次盘）。
 * 模型用本地 HTTP 桩（OpenAI Chat Completions 风味，SSE），`DEVA_HTTP=node` 走 Node fetch。
 * 不读写真实 `~/.deva-plus`。
 *
 * 本判据只测 `items-summarize.ts` 的行为与 `cleanSentence` 口径；不测模型本身的质量。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const SCEN = (process.argv.find((a) => a.startsWith('--scenario=')) ?? '').slice('--scenario='.length)
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (id, label) => {
  pass++
  console.log(`  PASS ${id} ${label}`)
}
const bad = (id, label, extra) => {
  fail++
  console.log(`  FAIL ${id} ${label}${extra !== undefined ? ' :: ' + extra : ''}`)
}
const eq = (id, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) ok(id, '')
  else bad(id, `实际=${clip(a)} 期望=${clip(e)}`)
}
const clip = (s) => (s && s.length > 300 ? s.slice(0, 300) + '…' : s)
const truthy = (id, cond, detail) => {
  if (cond) ok(id, '')
  else bad(id, '', detail)
}

const NOW = 1700000000000
const HOUR = 60 * 60 * 1000

const ENTRY_EXPORTS = `
import * as summarize from ${JSON.stringify(path.join(SRC_MAIN, 'items-summarize.ts'))}
import * as config from ${JSON.stringify(path.join(SRC_MAIN, 'config.ts'))}
export { summarize, config }
`

/* ── 父进程：构建 bundle 与 --break 注入 ───────────────────────────────────── */

const BREAKS = {
  /* 指纹不看合并后成员的 signature（R5）：成员换 → 仍命中旧缓存。 */
  'no-signature': {
    from: '${locale}\\u0000${model.providerId}:${model.model}\\u0000${entry.signature}\\u0000${entry.material}',
    to: '${locale}\\u0000${model.providerId}:${model.model}\\u0000${entry.material}',
    scenario: 'cache',
    expectFail: 'C3'
  },
  /* 指纹不看模型：换模型后仍回旧句子。 */
  'no-model': {
    from: '${locale}\\u0000${model.providerId}:${model.model}\\u0000${entry.signature}\\u0000${entry.material}',
    to: '${locale}\\u0000${entry.signature}\\u0000${entry.material}',
    scenario: 'cache',
    expectFail: 'C4'
  },
  /* 指纹不看 locale：切英文后仍回旧句子。 */
  'no-locale': {
    from: '${locale}\\u0000${model.providerId}:${model.model}\\u0000${entry.signature}\\u0000${entry.material}',
    to: '${model.providerId}:${model.model}\\u0000${entry.signature}\\u0000${entry.material}',
    scenario: 'cache',
    expectFail: 'C5'
  },
  /* 没缓存也不起后台生成 → 永远 pending。 */
  'no-generate': {
    from: '  if (fresh.size > 0) startGeneration(model, locale, fresh)',
    to: '  if (fresh.size === 0) startGeneration(model, locale, fresh)',
    scenario: 'cache',
    expectFail: 'C1'
  },
  /* 失败不记冷却 → 每次都重新打模型。 */
  'no-cooldown': {
    from: '    if (at !== undefined && now - at < FAIL_RETRY_MS) continue',
    to: '    if (false) continue',
    scenario: 'cooldown',
    expectFail: 'K3'
  },
  /* 失败冷却判断反了（超过 60s 才跳过）→ 冷却期内还会打模型。 */
  'cooldown-inverted': {
    from: '    if (at !== undefined && now - at < FAIL_RETRY_MS) continue',
    to: '    if (at !== undefined && now - at > FAIL_RETRY_MS) continue',
    scenario: 'cooldown',
    expectFail: 'K2b'
  },
  /* 没有可用模型却仍标 ok（不标 modelUnavailable）。 */
  'no-model-state': {
    from: "    return { ...base, summary: 'modelUnavailable', items: draft.entries.map((e) => ({ ...e.item, sentence: '' })) }",
    to: "    return { ...base, summary: 'ok', items: draft.entries.map((e) => ({ ...e.item, sentence: '' })) }",
    scenario: 'no-model',
    expectFail: 'M1'
  },
  /* cleanSentence 不取首行：整段返回。 */
  'clean-multiline': {
    from: '    .find((l) => l.length > 0)',
    to: '    .filter((l) => l.length > 0)\n    .join(" ")',
    scenario: 'clean',
    expectFail: 'S1'
  },
  /* cleanSentence 不剥 Markdown 标题。 */
  'clean-markdown': {
    from: "    .replace(/^#{1,6}\\s+/, '')",
    to: "    .replace(/^\\u0000/, '')",
    scenario: 'clean',
    expectFail: 'S2'
  },
  /* cleanSentence 超长不截断（直接原样返回）。 */
  'clean-truncate': {
    from: '  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line',
    to: '  return line',
    scenario: 'clean',
    expectFail: 'S3'
  },
  /* 判空不留痕（去掉 warn 的标识文案）→ 留痕断言 C6b 必须红。 */
  'no-empty-log': {
    from: "'[items-summarize] 一句话判空：'",
    to: "'[items-summarize] 失败：'",
    scenario: 'cache',
    expectFail: 'C6b'
  },
  /* 截断上限固定按中文 48（不看句子语种）→ zh 界面下的英文长句被 48 截：L1 必须红。 */
  'lang-ignore': {
    from: '  const max = isCjkSentence(line) ? MAX_CHARS_ZH : MAX_CHARS_EN',
    to: '  const max = MAX_CHARS_ZH',
    scenario: 'lang',
    expectFail: 'L1'
  },
  /* CJK 检测恒 false（永远当英文句）→ en 界面下的中文长句按 96 不截：L2 必须红。 */
  'cjk-always-en': {
    from: '  return cjk / chars.length >= CJK_RATIO',
    to: '  return false',
    scenario: 'lang',
    expectFail: 'L2'
  }
}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'items-summarize')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const entry = path.join(outDir, `entry-${stamp}.ts`)
  const out = path.join(outDir, `bundle-${stamp}.cjs`)
  fs.writeFileSync(entry, ENTRY_EXPORTS)
  const b = breakName ? BREAKS[breakName] : null
  if (breakName && !b) throw new Error(`未知 --break=${breakName}；可选：${Object.keys(BREAKS).join(' / ')}`)
  const plugins = b
    ? [
        {
          name: 'break-inject',
          setup(build) {
            build.onLoad({ filter: /services[\\/]items-summarize\.ts$/ }, (args) => {
              let src = fs.readFileSync(args.path, 'utf8')
              if (!src.includes(b.from)) throw new Error(`--break=${breakName} 注入点没找到：${b.from}`)
              src = src.replace(b.from, b.to)
              return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
            })
          }
        }
      ]
    : []
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      logLevel: 'silent',
      alias: { electron: STUB },
      plugins
    })
    .then((res) => {
      fs.writeFileSync(out, res.outputFiles[0].text)
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
      return out
    })
}

/* ── 子进程：本地模型 HTTP 桩 ───────────────────────────────────────────────── */

/**
 * 起一个 OpenAI Chat Completions 风味的本地服务。`modes` 按请求顺序消费：
 *   { kind: 'ok', text: '...' }      → SSE 正常返回一段 content + [DONE]
 *   { kind: 'http', status: 500 }    → 非 2xx，错误正文
 *   { kind: 'neterror' }             → 直接断开连接（可重试错误）
 * 每个请求记在 `calls`（方法 / 路径 / 收到的 body.completion，便于断言「有没有重复打」）。
 */
function startModelStub(modes) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      let parsed = null
      try {
        parsed = JSON.parse(body)
      } catch {
        /* ignore */
      }
      calls.push({ url: req.url, model: parsed && parsed.model, stream: !!(parsed && parsed.stream) })
      const mode = modes.shift() ?? { kind: 'ok', text: '默认一句话' }
      if (mode.kind === 'neterror') {
        req.socket.destroy()
        return
      }
      if (mode.kind === 'http') {
        res.writeHead(mode.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'stub error', type: 'server_error' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const chunk = {
        id: 'chatcmpl-stub',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: (parsed && parsed.model) || 'm',
        choices: [{ index: 0, delta: { content: mode.text }, finish_reason: null }]
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      res.write(
        `data: ${JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        })}\n\n`
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({ base: `http://127.0.0.1:${port}/v1`, calls, server })
    })
  })
}

/** 等待：轮询直到条件成立或超时（用于等后台生成落进缓存）。 */
async function waitFor(cond, ms = 8000, step = 50) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, step))
  }
  return false
}

/* ── 子进程：夹具 ─────────────────────────────────────────────────────────── */

const mkEntry = (id, signature, material = `事项 ${id} 的素材`) => ({
  item: {
    key: id,
    state: 'active',
    reason: 'building',
    reasons: ['building'],
    cards: [],
    sessions: [],
    daysAgo: 0,
    sentence: ''
  },
  material,
  signature
})
const mkDraft = (entries) => ({ at: NOW, windowDays: 7, badge: entries.length, entries })

function writeConfig(obj) {
  fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(obj, null, 2))
}

const provider = (id, base, modelId, extra = {}) => ({
  id,
  name: id,
  adapter: 'openai',
  kind: 'official',
  purpose: 'llm',
  apiHost: base,
  enabled: true,
  models: [{ id: modelId, enabled: true }],
  ...extra
})

const cfgWith = (base, extra = {}) => ({
  locale: 'zh-CN',
  models: { activeModelId: 'p1:m1', providers: [provider('p1', base, 'm1')] },
  ...extra
})

/* ── 场景 ─────────────────────────────────────────────────────────────────── */

/** 缓存 / 指纹 / 生成 / 各种 summary 态：一个进程里依次走（缓存是模块级）。 */
async function sceneCache(T) {
  const { attachSentences, cleanSentence } = T.summarize
  const stub = await startModelStub([
    { kind: 'ok', text: '## 标题\n- 正在实现一件事' },
    { kind: 'ok', text: '第二条的一句话' },
    { kind: 'ok', text: '换了签名后的一句' },
    { kind: 'ok', text: '换了模型后的一句' },
    { kind: 'ok', text: 'one sentence in english' },
    { kind: 'ok', text: 'one sentence in english' },
    { kind: 'ok', text: 'one sentence in english' },
    /* C6：模型返回符号串，收窄后为空（真判空） */
    { kind: 'ok', text: '**' }
  ])
  writeConfig(cfgWith(stub.base))

  /* C1：首次取数 → 全部 pending（没缓存，后台起生成），不阻塞返回 */
  const draft = mkDraft([mkEntry('card:a', 'card:a@100'), mkEntry('card:b', 'card:b@100')])
  const first = attachSentences(draft)
  eq('C1 首次取数：没缓存 → summary=pending，句子为空串', {
    summary: first.summary,
    sentences: first.items.map((x) => x.sentence)
  }, { summary: 'pending', sentences: ['', ''] })
  eq('C1b 首次取数下发了 base 字段（at / windowDays / badge）', {
    at: first.at,
    windowDays: first.windowDays,
    badge: first.badge
  }, { at: NOW, windowDays: 7, badge: 2 })

  /* C2：后台生成完成后下一轮取数 → ok，句子来自模型且已收成一句（剥掉 ## 与列表符） */
  await waitFor(() => stub.calls.length >= 2)
  await new Promise((r) => setTimeout(r, 300))
  const second = attachSentences(draft)
  eq('C2 下一轮取数：生成完了 → summary=ok，句子已收窄（取首行、剥 Markdown）', {
    summary: second.summary,
    a: second.items[0].sentence,
    b: second.items[1].sentence
  }, { summary: 'ok', a: '标题', b: '第二条的一句话' })
  eq('C2b 缓存命中后不再打模型（调用数停在 2）', stub.calls.length, 2)

  /* C3（R5）：合并后成员的 signature 变了（成员对象被写入刷了 updatedAt）→ 指纹变 → 重新生成 */
  const draftSig = mkDraft([mkEntry('card:a', 'card:a@200'), mkEntry('card:b', 'card:b@100')])
  const third = attachSentences(draftSig)
  eq('C3 成员 signature 变 → 指纹变 → 重新生成（pending，句子空）', {
    summary: third.summary,
    a: third.items[0].sentence,
    b: third.items[1].sentence
  }, { summary: 'pending', a: '', b: '第二条的一句话' })
  await waitFor(() => attachSentences(draftSig).summary === 'ok')
  const fourth = attachSentences(draftSig)
  eq('C3b 新指纹生成完 → 新句子（旧句子不串）', fourth.items[0].sentence, '换了签名后的一句')

  /* C4：换配置里的默认模型 → 指纹变 → 重新生成（不是回旧句子） */
  const wrote = T.config.setConfig({
    locale: 'zh-CN',
    models: {
      activeModelId: 'p1:m1',
      providers: [provider('p1', stub.base, 'm1'), provider('p2', stub.base, 'm2')]
    },
    items: { modelRef: 'p2:m2' }
  })
  truthy('C4-pre setConfig 成功', wrote === true, `wrote=${wrote}`)
  const fifth = attachSentences(draftSig)
  eq('C4 换模型（items.modelRef 指向 p2:m2）→ 指纹变 → 重新生成', fifth.summary, 'pending')
  await waitFor(() => attachSentences(draftSig).summary === 'ok')
  const sixth = attachSentences(draftSig)
  eq('C4b 新模型生成完 → 新句子', sixth.items[0].sentence, '换了模型后的一句')

  /* C5：切语言 → 指纹变 → 重新生成（config 模块有内存缓存，必须走 setConfig 才生效） */
  T.config.setConfig({ locale: 'en' })
  const seventh = attachSentences(draftSig)
  eq('C5 切 locale=en → 指纹变 → 重新生成', seventh.summary, 'pending')
  await waitFor(() => attachSentences(draftSig).summary === 'ok')
  const eighth = attachSentences(draftSig)
  eq('C5b 新语言的句子（英文）', eighth.items[0].sentence, 'one sentence in english')

  /* C6：模型有返回但收窄后为空（示例 `**` 剥完符号即空）→ 这是真判空，不是超长（超长已改截断）：
     要留痕（console.warn 带模型引用 + 原始长度 + 收窄结果），且 summary 转 unavailable。 */
  const warned = []
  const realWarn = console.warn
  console.warn = (...args) => {
    warned.push(args.map(String).join(' '))
  }
  try {
    const draftEmpty = mkDraft([mkEntry('card:empty', 'card:empty@1')])
    attachSentences(draftEmpty)
    await waitFor(() => attachSentences(draftEmpty).summary === 'unavailable', 8000, 50)
    eq('C6 模型返回符号串（收窄后为空）→ 记失败转 unavailable（不静默）', attachSentences(draftEmpty).summary, 'unavailable')
    truthy(
      'C6b 判空打了一条 warn（含模型引用 + rawLength + cleaned）',
      warned.some((w) => w.includes('[items-summarize] 一句话判空：') && w.includes('p2:m2') && w.includes('rawLength=2') && w.includes('cleaned=""')),
      JSON.stringify(warned)
    )
  } finally {
    console.warn = realWarn
  }

  stub.server.close()
}

/** 上限按句子实际语种判、不跟 `config.locale` 走：zh 界面下英文句按 96，en 界面下中文句按 48。 */
async function sceneLang(T) {
  const { attachSentences } = T.summarize
  const stub = await startModelStub([
    { kind: 'ok', text: 'a'.repeat(97) },
    { kind: 'ok', text: '中'.repeat(49) }
  ])
  writeConfig(cfgWith(stub.base))

  /* L1：界面 zh（locale=zh-CN），模型给英文长句 → 按英文上限 96 截（不是 48） */
  const enDraft = mkDraft([mkEntry('card:en', 'card:en@1')])
  attachSentences(enDraft)
  await waitFor(() => attachSentences(enDraft).summary === 'ok', 8000, 50)
  const enSentence = attachSentences(enDraft).items[0].sentence
  eq('L1 zh 界面 + 英文长句 → 按英文上限 96 截（不是 48）', {
    len: enSentence.length,
    tail: enSentence.slice(-1)
  }, { len: 96, tail: '…' })

  /* L2：切到英文界面（locale=en），模型给中文长句 → 按中文上限 48 截（不是 96） */
  T.config.setConfig({ locale: 'en' })
  const zhDraft = mkDraft([mkEntry('card:zh', 'card:zh@1')])
  attachSentences(zhDraft)
  await waitFor(() => attachSentences(zhDraft).summary === 'ok', 8000, 50)
  const zhSentence = attachSentences(zhDraft).items[0].sentence
  eq('L2 en 界面 + 中文长句 → 按中文上限 48 截（不是 96）', {
    len: zhSentence.length,
    tail: zhSentence.slice(-1)
  }, { len: 48, tail: '…' })

  stub.server.close()
}
async function sceneCooldown(T) {
  const { attachSentences } = T.summarize
  const stub = await startModelStub([
    { kind: 'http', status: 500 },
    { kind: 'http', status: 500 },
    { kind: 'http', status: 500 },
    { kind: 'http', status: 500 }
  ])
  writeConfig(cfgWith(stub.base))
  const draft = mkDraft([mkEntry('card:k', 'card:k@1')])

  const r1 = attachSentences(draft)
  eq('K1 首次取数（失败还没发生）→ pending', r1.summary, 'pending')
  /* summarize 对 500 会重试 3 次退避（1s/2s），等它失败落进 failedAt */
  await waitFor(() => attachSentences(draft).summary === 'unavailable', 20000, 100)
  const callsAfterFail = stub.calls.length
  truthy('K1b 失败后进冷却（summary=unavailable）', attachSentences(draft).summary === 'unavailable', `summary=${attachSentences(draft).summary}`)
  /* K2：冷却期内反复取数不再打模型 */
  for (let i = 0; i < 5; i++) attachSentences(draft)
  eq('K2 冷却期内反复取数不打模型（调用数不变）', stub.calls.length, callsAfterFail)
  eq('K2b 冷却期内取数 → summary=unavailable，句子空', attachSentences(draft).items[0].sentence, '')

  /* K3：把失败时刻往前拨 61s（冷却过期）→ 再取数会重新打模型（调用数增加） */
  /* 直接改 Date.now 太侵入；用新的 badge 变体？冷却按同一指纹记的。这里等不了 60s。
     改时间：把 Date.now 包一层（只在本次调用期间）。 */
  const realNow = Date.now
  Date.now = () => realNow() + 61_000
  try {
    const after = attachSentences(draft)
    await waitFor(() => stub.calls.length > callsAfterFail, 3000, 50)
    truthy('K3 冷却过期（61s 后）→ 重新打模型', stub.calls.length > callsAfterFail, `calls=${stub.calls.length} 基线=${callsAfterFail}`)
    eq('K3b 冷却过期后重新取 → pending（重新生成中）', after.summary, 'pending')
  } finally {
    Date.now = realNow
  }
  stub.server.close()
}

/** 模型不可用态。 */
async function sceneNoModel(T) {
  const { attachSentences } = T.summarize
  /* 没有任何 provider / 没有 activeModelId */
  writeConfig({ locale: 'zh-CN', models: { providers: [] } })
  const draft = mkDraft([mkEntry('card:n', 'card:n@1')])
  const r = attachSentences(draft)
  eq('M1 没有可用模型 → summary=modelUnavailable（不调模型）', r.summary, 'modelUnavailable')
  eq('M1b 没有可用模型：句子空串、条目形状不变', { n: r.items.length, s: r.items[0].sentence, key: r.items[0].key }, { n: 1, s: '', key: 'card:n' })

  /* 有 items.modelRef 但指向不存在的服务商 → 回落默认激活模型；默认也没有 → modelUnavailable */
  writeConfig({ locale: 'zh-CN', models: { providers: [] }, items: { modelRef: 'nope:x' } })
  eq('M2 items.modelRef 非法且无默认模型 → modelUnavailable', attachSentences(draft).summary, 'modelUnavailable')

  /* 空 entries → ok + 空 items（不调模型、不查模型） */
  const empty = attachSentences(mkDraft([]))
  eq('M3 空 entries → summary=ok、items=[]（不查模型）', { summary: empty.summary, len: empty.items.length }, { summary: 'ok', len: 0 })
}

/** items.modelRef 优先于全局默认模型：ref 合法时用它（不是默认那个）；ref 非法时回落默认。 */
async function sceneModelRef(T) {
  const { attachSentences } = T.summarize
  const stubA = await startModelStub([{ kind: 'ok', text: '来自 itemsRef' }])
  const stubB = await startModelStub([{ kind: 'ok', text: '来自默认模型' }, { kind: 'ok', text: '来自默认模型2' }])
  writeConfig({
    locale: 'zh-CN',
    items: { modelRef: 'p-ref:m-ref' },
    models: {
      activeModelId: 'p-def:m-def',
      providers: [provider('p-ref', stubA.base, 'm-ref'), provider('p-def', stubB.base, 'm-def')]
    }
  })
  const draft = mkDraft([mkEntry('card:r', 'card:r@1')])
  attachSentences(draft)
  await waitFor(() => stubA.calls.length >= 1 && attachSentences(draft).summary === 'ok', 8000, 50)
  eq('R1 items.modelRef 合法 → 走它（打的是 p-ref 的模型 m-ref）', { model: stubA.calls[0] && stubA.calls[0].model, defCalls: stubB.calls.length }, { model: 'm-ref', defCalls: 0 })
  eq('R1b 句子来自 items.modelRef 指定的模型', attachSentences(draft).items[0].sentence, '来自 itemsRef')

  /* 改成非法 ref → 回落默认激活模型（同一 config 模块缓存 → 用 setConfig 才生效，改文件不会） */
  T.config.setConfig({ items: { modelRef: 'gone:x' } })
  const draft2 = mkDraft([mkEntry('card:r', 'card:r@1'), mkEntry('card:r2', 'card:r2@1')])
  const r2 = attachSentences(draft2)
  await waitFor(() => stubB.calls.length >= 2 && attachSentences(draft2).summary === 'ok', 8000, 50)
  eq('R2 items.modelRef 非法 → 回落默认激活模型（打 p-def 的 m-def）', [...new Set(stubB.calls.map((c) => c.model))], ['m-def'])
  eq('R2b 回落生成的句子来自默认模型', attachSentences(draft2).items.filter((x) => x.key === 'card:r2')[0].sentence, '来自默认模型2')
  stubA.server.close()
  stubB.server.close()
}

/** cleanSentence 口径（纯函数，不用 stub）。 */
function sceneClean(T) {
  const { cleanSentence } = T.summarize
  const F = cleanSentence
  eq('S1 取首个非空行（多行只留第一句）', F('第一句\n第二句\n第三句'), '第一句')
  eq('S2 剥 Markdown 标题 / 引用 / 列表 / 加粗 / 行内代码 / 链接', F('## 标题 **重点**\n- 其余'), '标题 重点')
  eq('S2b 列表项前导符剥掉', F('- 一项内容'), '一项内容')
  eq('S2c 链接只留文字', F('[文字](https://x.example/y)'), '文字')
  eq('S2d 「摘要：」前缀剥掉', F('摘要： 一句话内容'), '一句话内容')
  eq('S3 中文超过 48 字 → 截断到 48（含省略号）', F('中'.repeat(49)), '中'.repeat(47) + '…')
  eq('S3b 中文正好 48 字 → 保留', F('中'.repeat(48)), '中'.repeat(48))
  eq('S3c 英文超过 96 字符 → 截断到 96（含省略号，按句子语种判）', F('a'.repeat(97)), 'a'.repeat(95) + '…')
  eq('S3d 英文 96 字符 → 保留', F('a'.repeat(96)), 'a'.repeat(96))
  eq('S3e 截断结果长度不超过上限（中文 200 字）', F('中'.repeat(200)).length, 48)
  eq('S3f 截断结果末尾是省略号', F('中'.repeat(200)).endsWith('…'), true)
  eq('S3g 截断后去掉断点前的空白（不留「… 」）', F('中'.repeat(46) + ' ' + '中'.repeat(10)), '中'.repeat(46) + '…')
  /* CJK 比例 < 30% 视为英文句（英文里夹一个中文词）：按 96 截 */
  eq('S3h 英文里夹一个中文词（CJK<30%）→ 按英文上限 96 截', F('a'.repeat(96) + '中').length, 96)
  /* CJK 比例 ≥ 30% 视为中文句（中文里夹英文缩写）：按 48 截 */
  eq('S3i 中文里夹英文缩写（CJK≥30%）→ 按中文上限 48 截', F('中'.repeat(47) + 'AI'), '中'.repeat(47) + '…')
  eq('S4 空串 / 只有空白 → 空串', F('   \n  '), '')
  /* 口径：先逐行 trim 再剥符号，所以「只有列表符 + 空白」的行 trim 后只剩 '-'，剥不掉。
     这不是 bug（这种行也不是一句人话），判据如实记录当前口径。 */
  eq('S4b 只有列表符的行 trim 后剩单个符号（剥不掉，如实记录）', F('-   '), '-')
  eq('S5 首行是空行时跳过空行', F('\n\n第二行有字'), '第二行有字')
}

/* ── 场景表 ───────────────────────────────────────────────────────────────── */

const SCENARIOS = {
  cache: sceneCache,
  lang: sceneLang,
  cooldown: sceneCooldown,
  'no-model': sceneNoModel,
  modelRef: sceneModelRef,
  clean: sceneClean
}

function runChild(scenario, bundlePath) {
  const root = path.join(os.tmpdir(), `deva-itemssummarize-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  const home = path.join(root, 'devahome')
  const up = path.join(root, 'up')
  const app = path.join(root, 'app')
  for (const d of [home, up, app]) fs.mkdirSync(d, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    QA_ROOT: root,
    QA_BUNDLE: bundlePath,
    DEVA_HTTP: 'node',
    USERPROFILE: up,
    HOME: up,
    APPDATA: app,
    TEST_HOME: up,
    TEST_APPDATA: app,
    TEST_APP_PATH: app
  }
  const child = spawnSync(process.execPath, [__filename, `--scenario=${scenario}`], {
    env,
    encoding: 'utf8',
    timeout: 180000
  })
  return { root, status: child.status, signal: child.signal, output: `${child.stdout ?? ''}${child.stderr ?? ''}` }
}

async function runAll() {
  const bundle = await buildBundle(null)
  const rows = []
  for (const scen of Object.keys(SCENARIOS)) {
    const r = runChild(scen, bundle)
    console.log(`\n-- ${scen} --`)
    console.log(r.output.trimEnd() || '(无输出)')
    const fails = r.output.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    const passes = r.output.split('\n').filter((l) => l.startsWith('  PASS ')).length
    rows.push({ scen, code: r.status, fails, passes, signal: r.signal })
    try {
      fs.rmSync(r.root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) {
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(12)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`
    )
  }
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length ? 1 : 0)
}

async function runBreak() {
  const b = BREAKS[BREAK]
  if (!b) {
    console.error(`未知 --break=${BREAK}；可选：${Object.keys(BREAKS).join(' / ')}`)
    process.exit(2)
  }
  const bundle = await buildBundle(BREAK)
  const r = runChild(b.scenario, bundle)
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const lines = r.output.split('\n')
  const hit = lines.some((l) => l.startsWith(`  FAIL ${b.expectFail} `))
  console.log(`-- break=${BREAK} → 场景 ${b.scenario}，期望 ${b.expectFail} 红 --`)
  console.log(r.output.trimEnd() || '(无输出)')
  if (hit) {
    console.log(`\nBREAK OK：注入 ${BREAK} 后 ${b.expectFail} 变红（反向验证成立）`)
    process.exit(0)
  }
  console.log(`\nBREAK 未生效：${b.expectFail} 没有变红`)
  process.exit(1)
}

/* ── 入口 ─────────────────────────────────────────────────────────────────── */

if (SCEN) {
  const T = require(process.env.QA_BUNDLE)
  Promise.resolve()
    .then(() => SCENARIOS[SCEN](T))
    .then(() => {
      if (fail > 0) process.exit(1)
    })
    .catch((e) => {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
} else if (BREAK) {
  runBreak().catch((e) => {
    console.error('break 运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll().catch((e) => {
    console.error('运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}
