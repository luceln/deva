#!/usr/bin/env node
/**
 * #195 判据：收尾步思考锚点 `thinkingTail` 边车 + 删轮修剪 + 删空清 `thinking` / `thinkingTail`。
 *
 * ## 守什么
 *
 *   S  静态（剥注释）
 *     S1 StoredSession 加了可选边车 `thinkingTail?: Record<string, string>`
 *     S2 共用锚点函数 `thinkingTailAnchor`：sha1 前 16 位、输入先 trim（照 listing.ts 的 digestOf 写法）
 *     S3 写入（agent-loop）/ 投影（views）/ 修剪（chat）都 import 同一份 thinking-anchor，不各写一份 sha1
 *     S4 commitStep 保留「有工具 → thinking[tool_use.id]」分支，其后补「无工具收尾步 → thinkingTail[锚点]」分支
 *     S5 删空全部轮分支 `s.thinking` 与 `s.thinkingTail` 都清成 `{}`
 *     S6 非全删分支按存活消息的 text 块重算锚点修剪 thinkingTail（pruneThinkingTail）
 *     S7 回滚快照与 RewindUndo.state 带上 thinkingTail（撤销回滚不丢 / 不残留）
 *     S8 endReply 在 keepLastText 之后、最后一个 text 块之前插 thinking 块，且受 partVisible(level,'thinking') 管
 *     S9 shared 协议未动（ProcessPartKind 仍只有 thinking / tool 两类）
 *
 *   R  运行时（真 chat-store + 真 chat.ts IPC + 真 views 投影 + 脚本化模型桩，临时 DEVA_HOME）
 *     R1 纯对话收尾步：思考按正文锚点记进 thinkingTail，不占 thinking 边车
 *     R1b all 档：thinking 块插在最终正文之前
 *     R1c noTools 有思考块；noThink / brief 不出思考块
 *     R2 带工具的步行为不变：thinking 按首个 tool_use id 记，thinkingTail 只记收尾步（共 1 个键）
 *     R2b 有工具的轮 all 档投影顺序：thinking → tool → thinking → text
 *     R3 旧会话（无 thinkingTail 字段）all 档不产思考块，读后不补写该字段
 *     R4 删掉第一轮：thinkingTail 只留存活正文的锚点（不入 liveUseIds 的 thinking 照常剪成 {}）
 *     R4b 落盘后清会话缓存重载：thinkingTail 原样保留
 *     R5 删空全部轮：s.messages 为空且 s.thinking / s.thinkingTail 都是 `{}`
 *     R6 已知代价：两条逐字相同的最终回答共用一段思考（后写入覆盖），只留一个键
 *
 * ## 反向注入（--break=<name>）
 *   no-tail-write        agent-loop 不写 thinkingTail              → R1 红
 *   no-prune             chat.ts 不剪 thinkingTail                 → R4 红
 *   no-clear-tail        删空分支不清 thinkingTail                 → R5 红
 *   no-clear-thinking    删空分支不清 thinking                     → R5 红
 *   thinking-any-level   views 去掉 partVisible(level,'thinking')  → R1c 红
 *   tail-after-text      思考块补在正文之后而不是之前               → R1b 红
 *
 * 用法：
 *   node .deva/qa/check-195-thinking-tail.cjs
 *   node .deva/qa/check-195-thinking-tail.cjs --break=no-tail-write
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO, SVC, WEB, SHARED, STUB } = H
const OUT = path.join(QA, 'dist', 'qa-195')
const BREAK = H.breakArg()

const { root: ROOT, writeCfg } = H.makeTempHome('deva-plus-195-')
writeCfg({ models: { providers: [], activeModelId: '' } })

/* ── 反向注入：把实现改错一处（锚点不在就抛错，防「注入其实是空转」） ─────────── */

const BREAKS = {
  'no-tail-write': {
    file: /agent-loop\.ts$/,
    edits: [
      [
        'else if (sess && !isSub && assistantText.trim())\n      sess.thinkingTail = { ...sess.thinkingTail, [thinkingTailAnchor(assistantText)]: st.thinking }',
        'else if (sess && !isSub && assistantText.trim()) void assistantText'
      ]
    ]
  },
  'no-prune': {
    file: /services[\\/]chat\.ts$/,
    edits: [['  s.thinkingTail = pruneThinkingTail(s.messages, s.thinkingTail)', '  void pruneThinkingTail']]
  },
  'no-clear-tail': {
    file: /services[\\/]chat\.ts$/,
    edits: [['  s.thinking = {}\n  s.thinkingTail = {}', '  s.thinking = {}']]
  },
  'no-clear-thinking': {
    file: /services[\\/]chat\.ts$/,
    edits: [['  s.thinking = {}\n  s.thinkingTail = {}', '  s.thinkingTail = {}']]
  },
  'thinking-any-level': {
    file: /web[\\/]views\.ts$/,
    edits: [["    if (at >= 0 && lastText.trim() && partVisible(level, 'thinking')) {", '    if (at >= 0 && lastText.trim()) {']]
  },
  'tail-after-text': {
    file: /web[\\/]views\.ts$/,
    edits: [["      if (think) next.splice(at, 0, { k: 'thinking', text: think })", "      if (think) next.push({ k: 'thinking', text: think })"]]
  }
}

const { check, state } = H.createReporter()

/* ── S：静态（剥注释） ─────────────────────────────────────────────────────── */

function staticTests() {
  const storeSrc = stripComments(fs.readFileSync(path.join(SVC, 'chat-store.ts'), 'utf8'))
  const anchorSrc = stripComments(fs.readFileSync(path.join(SVC, 'thinking-anchor.ts'), 'utf8'))
  const loopSrc = stripComments(fs.readFileSync(path.join(SVC, 'agent-loop.ts'), 'utf8'))
  const chatSrc = stripComments(fs.readFileSync(path.join(SVC, 'chat.ts'), 'utf8'))
  const viewsSrc = stripComments(fs.readFileSync(path.join(WEB, 'views.ts'), 'utf8'))
  const stateSrc = stripComments(fs.readFileSync(path.join(SVC, 'chat-state.ts'), 'utf8'))
  const rwpSrc = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))

  check(
    'S1',
    'StoredSession 加了可选边车 thinkingTail?: Record<string, string>',
    /^  thinkingTail\?: Record<string, string>$/m.test(storeSrc) && /^  thinking\?: Record<string, string>$/m.test(storeSrc)
  )
  check(
    'S2',
    '共用锚点 thinkingTailAnchor：sha1 前 16 位、输入先 trim（照 listing.ts digestOf 写法）',
    /export function thinkingTailAnchor\(text: string\): string \{/.test(anchorSrc) &&
      /createHash\('sha1'\)\.update\(text\.trim\(\)\)\.digest\('hex'\)\.slice\(0, 16\)/.test(anchorSrc)
  )
  check(
    'S3',
    '写入（agent-loop）/ 投影（views）/ 修剪（chat）import 同一份 thinking-anchor，三处都不自己写 createHash',
    /import \{ thinkingTailAnchor \} from '\.\/thinking-anchor'/.test(loopSrc) &&
      /import \{ thinkingTailAnchor \} from '\.\.\/\.\.\/thinking-anchor'/.test(viewsSrc) &&
      /import \{ thinkingTailAnchor \} from '\.\/thinking-anchor'/.test(chatSrc) &&
      (loopSrc.match(/createHash\(/g) || []).length === 0 &&
      (viewsSrc.match(/createHash\(/g) || []).length === 0 &&
      (chatSrc.match(/createHash\(/g) || []).length === 0
  )

  const csAt = loopSrc.indexOf('async function commitStep(')
  const csBrace = csAt >= 0 ? loopSrc.indexOf('{', csAt) : -1
  const csBody = csBrace >= 0 ? sliceBraced(loopSrc, csBrace) : null
  check(
    'S4',
    'commitStep 保留「有工具 → thinking[tool_use.id]」分支，其后补「无工具收尾步 → thinkingTail[锚点]」分支',
    !!csBody &&
      /if \(sess && toolCalls\.length\) sess\.thinking = \{ \.\.\.sess\.thinking, \[toolCalls\[0\]\.id\]: st\.thinking \}/.test(csBody) &&
      /else if \(sess && !isSub && assistantText\.trim\(\)\)\n\s*sess\.thinkingTail = \{ \.\.\.sess\.thinkingTail, \[thinkingTailAnchor\(assistantText\)\]: st\.thinking \}/.test(
        csBody
      )
  )

  const clearAt = chatSrc.indexOf('if (del.size === ranges.length) {')
  const clearBrace = clearAt >= 0 ? chatSrc.indexOf('{', clearAt) : -1
  const clearBody = clearBrace >= 0 ? sliceBraced(chatSrc, clearBrace) : null
  // 上游 0.1.19 把「删空全部轮」抽成了 clearAllTurns(s)：清空项（含二开新增的 thinking / thinkingTail）改落在它体内，
  // 删空分支只调它。故认两种落点：分支体内直接清（旧写法），或分支调 clearAllTurns(s) 且它体内清这两项。
  const allAt = chatSrc.indexOf('function clearAllTurns(')
  const allBrace = allAt >= 0 ? chatSrc.indexOf('{', allAt) : -1
  const allBody = allBrace >= 0 ? sliceBraced(chatSrc, allBrace) : null
  const clearsThinking = (body) =>
    !!body && /s\.thinking = \{\}/.test(body) && /s\.thinkingTail = \{\}/.test(body)
  check(
    'S5',
    '删空全部轮分支把 s.thinking 与 s.thinkingTail 都清成 {}',
    (clearsThinking(allBody) && !!clearBody && /clearAllTurns\(s\)/.test(clearBody)) || clearsThinking(clearBody)
  )
  check(
    'S6',
    '非全删分支按存活消息的 text 块重算锚点修剪 thinkingTail（pruneThinkingTail）',
    /s\.thinkingTail = pruneThinkingTail\(s\.messages, s\.thinkingTail\)/.test(chatSrc) &&
      /for \(const p of m\.content\) if \(p\.type === 'text' && p\.text\.trim\(\)\) live\.add\(thinkingTailAnchor\(p\.text\)\)/.test(chatSrc)
  )
  check(
    'S7',
    '回滚快照与 RewindUndo.state 带上 thinkingTail（撤销回滚不丢 / 不残留）',
    /thinkingTail: s\.thinkingTail,/.test(chatSrc) && /thinkingTail: StoredSession\['thinkingTail'\]/.test(stateSrc)
  )

  const erAt = viewsSrc.indexOf('const endReply = (last: boolean): void => {')
  const erBrace = erAt >= 0 ? viewsSrc.indexOf('{', erAt) : -1
  const erBody = erBrace >= 0 ? sliceBraced(viewsSrc, erBrace) : null
  check(
    'S8',
    "endReply 在 keepLastText 之后、最后一个 text 块之前插 thinking 块（#203 起经 thinkingPart 出占位），且受 partVisible(level,'thinking') 管",
    !!erBody &&
      erBody.indexOf('keepLastText(parts)') < erBody.indexOf("next.splice(at, 0, thinkingPart(think, 'tail', anchor))") &&
      /next\.map\(\(p\) => p\.k\)\.lastIndexOf\('text'\)/.test(erBody) &&
      /partVisible\(level, 'thinking'\)/.test(erBody)
  )
  check('S9', 'shared 协议未动：ProcessPartKind 仍只有 thinking / tool 两类', /export type ProcessPartKind = 'thinking' \| 'tool'/.test(rwpSrc))
}

/* ── R：运行时 ─────────────────────────────────────────────────────────────── */

const CTRL = { scripts: [] }

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const provStub = path.join(OUT, `providers-stub-${process.pid}.ts`)
  fs.writeFileSync(
    provStub,
    `export function streamChat(_cfg: unknown, _req: unknown): AsyncGenerator<unknown> {
  const C = (globalThis as any).__Q195__
  const script = (C.scripts.shift() || []) as unknown[]
  return (async function* () {
    for (const ev of script) yield ev
  })()
}
`
  )
  H.onExit(() => {
    try {
      fs.unlinkSync(provStub)
    } catch {
      /* ignore */
    }
  })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const J = (p) => JSON.stringify(p)
  fs.writeFileSync(
    entry,
    [
      `export { runAgentLoop } from ${J(path.join(SVC, 'agent-loop.ts'))}`,
      `export { registerChatIpc, getChatRuntime } from ${J(path.join(SVC, 'chat.ts'))}`,
      `export * as store from ${J(path.join(SVC, 'chat-store.ts'))}`,
      `export * as V from ${J(path.join(WEB, 'views.ts'))}`,
      `export * as anchor from ${J(path.join(SVC, 'thinking-anchor.ts'))}`,
      `export { displayOf } from ${J(path.join(SVC, 'chat-display.ts'))}`
    ].join('\n')
  )
  const plugins = [
    {
      name: 'providers-stub',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/providers$/ }, (a) =>
          /agent-loop\.ts$/.test(a.importer) ? { path: provStub } : undefined
        )
      }
    }
  ]
  if (BREAK) plugins.push(H.makeBreakPlugin(BREAK, BREAKS))
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const bundle = path.join(OUT, `bundle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.cjs`)
  fs.writeFileSync(bundle, r.outputFiles[0].text)
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  return bundle
}

async function runtimeTests() {
  globalThis.__Q195__ = CTRL
  const bundle = await buildBundle()
  const B = require(bundle)
  B.registerChatIpc(() => null)
  const rt = B.getChatRuntime()
  const delTurns = (_e, sid, _root, turns) => rt.deleteTurns(sid, turns)
  const anchorOf = B.anchor.thinkingTailAnchor

  const access = { global: 'rw', role: { personaId: 'general', name: 'Deva', mode: 'rw' }, project: 'rw' }
  const model = { adapter: 'openai', providerId: 'p', baseURL: 'http://127.0.0.1:1', model: 'm' }
  const runTurn = async (sid) => {
    const s = B.store.getSession(sid)
    const controller = new AbortController()
    await B.runAgentLoop({
      turnId: `t_${Math.random().toString(36).slice(2)}`,
      sessionId: sid,
      history: s.messages,
      system: '',
      tools: [],
      personaId: 'general',
      model,
      ctx: { workspaceRoot: null, memoryScopeRoot: null, homeDir: process.env.DEVA_HOME, memoryAccess: access, signal: controller.signal },
      controller,
      depth: 0,
      interactive: true,
      allowAskUser: true,
      allowSubagents: false
    })
  }
  const partsOf = (s, level) => {
    const dm = B.displayOf(s)
    const i = dm.findIndex((m) => m.role === 'assistant')
    if (i < 0) return []
    const list = B.V.toWebMessages(dm[i], i, false, s.id, undefined, level)
    return (list[0] || { parts: [] }).parts
  }
  const kinds = (parts) => parts.map((p) => p.k)

  /* R1 / R1b / R1c：纯对话收尾步 → thinkingTail 写入 + 投影 */
  const s1 = B.store.ensureSession('s195_tail', { personaId: 'general' })
  s1.messages = [{ role: 'user', content: '问一下' }]
  CTRL.scripts.push([
    { type: 'thinking_delta', text: '我在想怎么答' },
    { type: 'text_delta', text: '这是最终答案' },
    { type: 'done', stopReason: 'end_turn' }
  ])
  await runTurn('s195_tail')
  const tailKey = anchorOf('这是最终答案')
  check(
    'R1',
    '纯对话收尾步：思考按正文锚点记进 thinkingTail（不占 thinking 边车）',
    !!s1.thinkingTail && s1.thinkingTail[tailKey] === '我在想怎么答' && !(s1.thinking && s1.thinking[tailKey]),
    JSON.stringify({ tail: s1.thinkingTail, thinking: s1.thinking })
  )
  const pAll = partsOf(s1, 'all')
  check(
    'R1b',
    'all 档：thinking 块插在最终正文之前，两块正文一致',
    pAll.length === 2 &&
      pAll[0].k === 'thinking' &&
      pAll[0].text === '我在想怎么答' &&
      pAll[1].k === 'text' &&
      pAll[1].text === '这是最终答案',
    JSON.stringify(kinds(pAll))
  )
  check(
    'R1c',
    'noTools 档有思考块；noThink / brief 档不出思考块（partVisible 管着）',
    kinds(partsOf(s1, 'noTools')).includes('thinking') &&
      !kinds(partsOf(s1, 'noThink')).includes('thinking') &&
      !kinds(partsOf(s1, 'brief')).includes('thinking'),
    JSON.stringify({ noTools: kinds(partsOf(s1, 'noTools')), noThink: kinds(partsOf(s1, 'noThink')), brief: kinds(partsOf(s1, 'brief')) })
  )

  /* R2 / R2b：带工具的一步 + 收尾步 */
  const s2 = B.store.ensureSession('s195_tool', { personaId: 'general' })
  s2.messages = [{ role: 'user', content: '看下文件' }]
  CTRL.scripts.push([
    { type: 'thinking_delta', text: '先看下文件' },
    { type: 'tool_call', id: 'tu_195', name: 'read_file', args: { path: 'a.ts' } },
    { type: 'done', stopReason: 'tool_use' }
  ])
  CTRL.scripts.push([
    { type: 'thinking_delta', text: '看完了，答一下' },
    { type: 'text_delta', text: '看完了，一切正常' },
    { type: 'done', stopReason: 'end_turn' }
  ])
  await runTurn('s195_tool')
  check(
    'R2',
    '带工具的步行为不变：thinking 按首个 tool_use id 记，thinkingTail 只记收尾步（共 1 个键）',
    !!s2.thinking &&
      s2.thinking.tu_195 === '先看下文件' &&
      !!s2.thinkingTail &&
      s2.thinkingTail[anchorOf('看完了，一切正常')] === '看完了，答一下' &&
      Object.keys(s2.thinkingTail).length === 1,
    JSON.stringify({ thinking: s2.thinking, tail: s2.thinkingTail })
  )
  const p2 = kinds(partsOf(s2, 'all'))
  check(
    'R2b',
    '有工具的轮 all 档投影顺序：thinking(工具步) → tool → thinking(收尾步) → text',
    JSON.stringify(p2) === JSON.stringify(['thinking', 'tool', 'thinking', 'text']),
    JSON.stringify(p2)
  )

  /* R3：旧会话（无 thinkingTail 字段） */
  const s3 = B.store.ensureSession('s195_old', { personaId: 'general' })
  s3.messages = [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] }
  ]
  check(
    'R3',
    '旧会话（无 thinkingTail 字段）：all 档不产思考块，读后也不补写该字段',
    !kinds(partsOf(s3, 'all')).includes('thinking') && s3.thinkingTail === undefined,
    JSON.stringify({ kinds: kinds(partsOf(s3, 'all')), tail: s3.thinkingTail })
  )

  /* R4 / R4b：删轮修剪 + 落盘重开 */
  const sd = B.store.ensureSession('s195_del', { personaId: 'general' })
  sd.messages = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: [{ type: 'text', text: '第二答' }] }
  ]
  sd.thinking = { tu_195: '有工具的思考' }
  sd.thinkingTail = { [anchorOf('第一答')]: '想第一答', [anchorOf('第二答')]: '想第二答' }
  B.store.save('s195_del')
  delTurns(null, 's195_del', null, [0])
  check(
    'R4',
    '删掉第一轮：thinkingTail 只留存活正文的锚点（按 text 块重算），thinking 照常剪成 {}',
    !!sd.thinkingTail &&
      Object.keys(sd.thinkingTail).length === 1 &&
      sd.thinkingTail[anchorOf('第二答')] === '想第二答' &&
      !sd.thinkingTail[anchorOf('第一答')] &&
      !!sd.thinking &&
      Object.keys(sd.thinking).length === 0,
    JSON.stringify({ tail: sd.thinkingTail, thinking: sd.thinking })
  )
  B.store.invalidateIndex()
  const reloaded = B.store.getSession('s195_del')
  check(
    'R4b',
    '落盘后重载（清会话缓存）：thinkingTail 原样保留（整份 JSON 带出新字段）',
    !!reloaded &&
      !!reloaded.thinkingTail &&
      reloaded.thinkingTail[anchorOf('第二答')] === '想第二答' &&
      Object.keys(reloaded.thinkingTail).length === 1,
    JSON.stringify(reloaded && reloaded.thinkingTail)
  )

  /* R5：删空全部轮——thinking 与 thinkingTail 都清成 {} */
  const sc = B.store.ensureSession('s195_clr', { personaId: 'general' })
  sc.messages = [
    { role: 'user', content: '只有一轮' },
    { role: 'assistant', content: [{ type: 'text', text: '唯一回答' }] }
  ]
  sc.thinking = { tu_clr: '本轮思考' }
  sc.thinkingTail = { [anchorOf('唯一回答')]: '收尾思考' }
  B.store.save('s195_clr')
  delTurns(null, 's195_clr', null, [0])
  const sc2 = B.store.getSession('s195_clr')
  check(
    'R5',
    '删空全部轮：messages 清空，s.thinking 与 s.thinkingTail 都是 {}',
    !!sc2 &&
      sc2.messages.length === 0 &&
      JSON.stringify(sc2.thinking) === '{}' &&
      JSON.stringify(sc2.thinkingTail) === '{}',
    JSON.stringify(sc2 && { msgs: sc2.messages.length, thinking: sc2.thinking, tail: sc2.thinkingTail })
  )

  /* R6：已知代价——两条逐字相同的最终回答共用一段思考 */
  const s4 = B.store.ensureSession('s195_same', { personaId: 'general' })
  s4.messages = [{ role: 'user', content: '问一' }]
  CTRL.scripts.push([
    { type: 'thinking_delta', text: '第一段思考' },
    { type: 'text_delta', text: '好的' },
    { type: 'done', stopReason: 'end_turn' }
  ])
  await runTurn('s195_same')
  s4.messages.push({ role: 'user', content: '问二' })
  CTRL.scripts.push([
    { type: 'thinking_delta', text: '第二段思考' },
    { type: 'text_delta', text: '好的' },
    { type: 'done', stopReason: 'end_turn' }
  ])
  await runTurn('s195_same')
  check(
    'R6',
    '已知代价：两条逐字相同的最终回答共用一段思考（后写入覆盖），只留一个键',
    !!s4.thinkingTail &&
      Object.keys(s4.thinkingTail).length === 1 &&
      s4.thinkingTail[anchorOf('好的')] === '第二段思考',
    JSON.stringify(s4.thinkingTail)
  )
}

const BREAK_WANT = {
  'no-tail-write': ['R1'],
  'no-prune': ['R4'],
  'no-clear-tail': ['R5'],
  'no-clear-thinking': ['R5'],
  'thinking-any-level': ['R1c'],
  'tail-after-text': ['R1b']
}

async function main() {
  console.log(`#195 收尾步思考锚点 thinkingTail 判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  console.log('\n=== S 静态（剥注释） ===')
  staticTests()
  console.log('\n=== R 运行时（真 chat-store + 真 chat IPC + 真 views 投影 + 脚本化模型桩） ===')
  await runtimeTests()
  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))
