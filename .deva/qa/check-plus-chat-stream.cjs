#!/usr/bin/env node
/**
 * 判据：#121 阶段 0+1——手机端 plus 对话流式增量 / 待办清单 / 会话动作 + 思考边车投影。
 *
 * ## 守什么
 *
 *  1. **协议**：`plus_chat_stream`（sid / mid / rev / k / text? / think? / tool? / reset?）、`PlusChatStreamTool`、
 *     `plus_chat_todos`、`plus_chat_act` 请求 + `plus_chat_act_result` 两态回执（成功回显 `k`）；`PlusFeature` 多
 *     `chat`、`rewind`；caps 声明两项；协议版本不升版（旧手机忽略新帧）。判别字段统一叫 `k`（与 `plus_preview`、
 *     `plus_chat_act` 同一命名），不再用 `kind`。
 *  2. **流式增量（ChatStreamHub）**：正文 / 思考增量在节流窗口内合并成一帧；`mid` = 轮次 turnId；`rev` 单调递增；
 *     tool_call → running 帧（带 command），tool_result → 终态帧（ok / error，保留 command）；子智能体（depth>0）与
 *     后台事件（bg）不进主消息流；`stream_reset` 丢掉未发增量并立刻发 `reset:true`；`done` / `error` 先 flush 再清状态、
 *     **终态不新增帧**（块体只 flush + drop + return，不出现 emit）；换轮（新 turn_start）丢掉上一轮状态；`stop()` 后不再发帧。
 *  2b. **跨帧先后（live 帧边界）**：适配器 `onStepSaved` 必须先 `chatStream.flush(sid)` 再 `pushTurn(sid)`（中间不 await）——
 *     已发出的整轮 live 帧之后不得再出现同一 `mid` 的非 reset 增量帧。
 *  3. **待办清单（ChatTodosHub）**：状态变化才广播（整份替换），相同状态不重复发；`forget` / `clear` 清指纹。
 *  3b. **输入框能力（#121 阶段 2）**：`plus_chat_inserts` 是待送达插入消息的整份快照（`sid` + `pending: PendingInsertInfo[]`，
 *     无 `k`、无 `rev`），`ChatInsertsHub` 指纹去重、变化才广播、打开会话 / 重连补发（`snapshot`）、取走后空列表；
 *     `plus_chat_returned`（`sid` + `text` + 附件名数组）是一次性事件，只发 `viewersOf(sid)`、不进快照、重连不重放；
 *     `PLUS_PROTOCOL_VERSION` 仍为 1、阶段 2 自己不加能力位（能力位现为 11 项 = 既有 10 项 + 阶段 3 的 `chat-bg`，见
 *     `check-plus-chat-bg`）；引用解析纯函数在 `shared/quote.ts`
 *     （`splitQuotes` / `leadingQuote` / `withQuote` / `quotePlain`），`ConvMessage.tsx` 不再自己定义、`quoteOf` 留渲染层。
 *  4. **过程块可见性 / 思考边车投影（views.toWebMessages）**：档位 → 过程块可见性的唯一判定是 shared 的
 *     `partVisible`（thinking 只在 `noTools` / `all`，tool 只在 `noThink` / `all`）；思考块按 tool_use id 从
 *     `StoredSession.thinking` 取；旧会话无该字段不产思考块；思考块排在本步工具块之前。
 *  5. **会话动作（plus_chat_act）**：缺 rid 回 `err`；未知动作 / 缺 sid / 非法 turn、mode 回对应错误码；七个动作的
 *     回执形状（成功回显 `k` + data、失败带 error + 可读 message，且错误码不含无产出方的 forbidden / conflict）；
 *     rewind-apply 的 no-session → not-found、busy 原样；只回发起连接。全部转给 `ChatRuntime` 服务层（不另写一份）。
 *  6. **adapter 接线**：`onChatEvent` 转发给 chatStream 与 chatTodos；只发给正看着该会话的连接（`viewersOf(sid)`，
 *     流式增量与 live 帧共用）；`plus_chat_act` 分派在已认证检查之后；打开会话 / 成员会话时补发 todos；会话没了
 *     forget；stop 停掉。
 *  7. **反向注入**（`--break=<name>`）：每个变体都要让至少一条断言红（见 BREAKS）。
 *
 * 用法：`node .deva/qa/check-plus-chat-stream.cjs [--break=<name>]`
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
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-chat-stream')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-chat-stream-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'config.json'),
  JSON.stringify({ models: { activeModelId: 'm1:gpt', providers: [] } }, null, 2)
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

/* ── 反向注入：每个变体对某个源码文件做一处编辑（锚点不在了就报错，防假红） ── */

const BREAKS = {
  'no-merge': [{ filter: /chat-stream\.ts$/, edits: [['st.text += event.text', 'st.text = event.text']] }],
  'no-think': [{ filter: /chat-stream\.ts$/, edits: [['st.think += event.text', 'void event']] }],
  'depth-leaks': [
    {
      filter: /chat-stream\.ts$/,
      edits: [
        ['      case \'tool_call\': {\n        if (event.depth || event.bg) return', '      case \'tool_call\': {\n        if (false) return'],
        ['      case \'tool_result\': {\n        if (event.depth || event.bg) return', '      case \'tool_result\': {\n        if (false) return']
      ]
    }
  ],
  'no-reset': [{ filter: /chat-stream\.ts$/, edits: [['        st.reset = true\n        this.flush(sid)', '        this.flush(sid)']] }],
  'no-flush-on-done': [{ filter: /chat-stream\.ts$/, edits: [['        this.flush(sid)\n        this.drop(sid)', '        this.drop(sid)']] }],
  /** 终态分支里多插一帧 emit（旧 S19 的正则放过它）→ S19 必须变红。 */
  'done-emits-frame': [
    {
      filter: /chat-stream\.ts$/,
      edits: [
        [
          '        this.flush(sid)\n        this.drop(sid)\n        return',
          '        this.flush(sid)\n        this.emit(sid, { mid: \'end\', text: \'\', think: \'\', tools: new Map(), dirty: new Set(), reset: false, timer: null }, { text: \'DONE\' })\n        this.drop(sid)\n        return'
        ]
      ]
    }
  ],
  'todos-always-send': [
    { filter: /chat-todos\.ts$/, edits: [['    if (this.last.get(sid) === sig) return false', '    void sig']] }
  ],
  /** 插入消息快照不去重（相同内容也重复广播）→ I2 必须变红。 */
  'inserts-always-send': [
    { filter: /web[\\/]chat-inserts\.ts$/, edits: [['    if (this.last.get(sid) === sig) return false', '    void sig']] }
  ],
  /** hub 记了指纹却不广播帧 → I1 必须变红。 */
  'no-inserts-frame': [
    {
      filter: /web[\\/]chat-inserts\.ts$/,
      edits: [['    this.broadcast({ t: \'plus_chat_inserts\', sid, pending })\n    return true', '    return true']]
    }
  ],
  /** snapshot 恒空 → 打开会话 / 重连补发拿到空列表 → I4 / P1 / P5 必须变红。 */
  'no-inserts-snapshot': [{ filter: /web[\\/]chat-inserts\.ts$/, edits: [['    return this.now.get(sid) ?? []', '    return []']] }],
  /** 打开会话（最新一页）不再补发 inserts → P1 / P5 必须变红。 */
  'no-inserts-resend': [
    {
      filter: /remote[\\/]web[\\/]adapter\.ts$/,
      edits: [['      this.sendTodosTo(conn, sid)\n      this.sendInsertsTo(conn, sid)', '      this.sendTodosTo(conn, sid)']]
    }
  ],
  /** 退回事件发给所有连接（含没在看这个会话的）→ P4 必须变红。 */
  'returned-broadcast': [
    {
      filter: /remote[\\/]web[\\/]adapter\.ts$/,
      edits: [['    const viewers = this.viewersOf(sid)\n    for (const c of viewers) c.send(frame)', '    for (const c of this.conns) c.send(frame)']]
    }
  ],
  'think-any-level': [
    {
      filter: /shared[\\/]remote-web-plus\.ts$/,
      edits: [["if (kind === 'thinking') return level === 'noTools' || level === 'all'", 'if (kind === \'thinking\') return true']]
    }
  ],
  /** 适配器把 live 帧推到 flush 之前（尾量 delta 会落在 live 帧之后）→ S23 必须变红。 */
  'live-before-flush': [
    {
      filter: /remote[\\/]web[\\/]adapter\.ts$/,
      edits: [['    this.chatStream.flush(sid)\n    this.pushTurn(sid)', '    this.pushTurn(sid)\n    this.chatStream.flush(sid)']]
    }
  ],
  'rid-not-echoed': [
    {
      filter: /chat-act\.ts$/,
      edits: [["send({ t: 'plus_chat_act_result', rid, ok: true, k: key, data })", "send({ t: 'plus_chat_act_result', rid: 'wrong', ok: true, k: key, data })"]]
    }
  ]
}

/**
 * 读源码并套上当前 `--break` 的编辑（静态断言也走这里，静态锚点的反向注入才生效）。
 * 锚点不在了直接抛错，防止「改了个名字所以没注入」却当成真红的假红。
 */
function readSrc(file) {
  let src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  if (!BREAK) return src
  const list = BREAKS[BREAK]
  if (!list) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  for (const { filter, edits } of list) {
    if (!filter.test(file)) continue
    for (const [from, to] of edits) {
      if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
      src = src.replace(from, to)
    }
  }
  return src
}

/* ── 构建 bundle ─────────────────────────────────────────────────────────────── */

async function esbuildBuild(entryCode, plugins) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}-${Math.random().toString(36).slice(2, 8)}.ts`)
  fs.writeFileSync(entry, entryCode)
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
    plugins
  })
  const out = path.join(OUT, `bundle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.cjs`)
  fs.writeFileSync(out, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  return mod
}

function breakPlugin() {
  if (!BREAK) return []
  const edits = BREAKS[BREAK]
  if (!edits) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  return [
    {
      name: 'break',
      setup(b) {
        for (const { filter, edits: list } of edits) {
          b.onLoad({ filter }, (a) => {
            let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
            for (const [from, to] of list) {
              if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
              src = src.replace(from, to)
            }
            return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
          })
        }
      }
    }
  ]
}

/* ── 静态：协议帧、类型与 adapter 接线 ─────────────────────────────────────── */

function statics() {
  const rw = stripComments(readSrc(path.join(SHARED, 'remote-web.ts')))
  const rwp = stripComments(readSrc(path.join(SHARED, 'remote-web-plus.ts')))
  const ad = stripComments(readSrc(path.join(WEB, 'adapter.ts')))
  const ca = stripComments(readSrc(path.join(WEB, 'chat-act.ts')))
  const cs = stripComments(readSrc(path.join(WEB, 'chat-stream.ts')))
  const vw = stripComments(readSrc(path.join(WEB, 'views.ts')))

  yes('S1 PlusFeature 含 chat 与 rewind', /export type PlusFeature = [^\n]*'chat'/.test(rwp) && /export type PlusFeature = [^\n]*'rewind'/.test(rwp))
  yes('S2 caps 的 features 含 chat 与 rewind', /features:\s*\[[^\n]*'chat'[^\n]*'rewind'[^\n]*\]/.test(ad))

  const stream = rwp.slice(rwp.indexOf("t: 'plus_chat_stream'") - 40, rwp.indexOf("t: 'plus_chat_stream'") + 260)
  yes(
    'S3 plus_chat_stream 帧字段（sid / mid / rev / k / text? / think? / tool? / reset?）',
    ['sid: string', 'mid: string', 'rev: number', "k: 'delta'", 'text?: string', 'think?: string', 'tool?: PlusChatStreamTool', 'reset?: true'].every((f) =>
      stream.includes(f)
    )
  )
  const tool = rwp.slice(rwp.indexOf('export interface PlusChatStreamTool'), rwp.indexOf('export interface PlusChatStreamTool') + 300)
  yes(
    'S4 PlusChatStreamTool 字段（id / name / args / status / summary? / command?）',
    ['id: string', 'name: string', 'args: unknown', "status: 'running' | 'ok' | 'error'", 'summary?: string', 'command?: string'].every((f) => tool.includes(f))
  )
  yes('S5 plus_chat_todos 帧（sid / state: TodoState）', /\{ t: 'plus_chat_todos'; sid: string; state: TodoState \}/.test(rwp))
  yes('S6 plus_chat_act 请求帧（rid / sid / act）', /\{ t: 'plus_chat_act'; rid: string; sid: string; act: PlusChatAct \}/.test(rwp))
  yes(
    'S7 plus_chat_act_result 两态（成功回显 k + data / 失败 error + message?）',
    /\{ t: 'plus_chat_act_result'; rid: string; ok: true; k: PlusChatActKey; data: unknown \}/.test(rwp) &&
      /\{ t: 'plus_chat_act_result'; rid: string; ok: false; error: PlusChatActError; message\?: string \}/.test(rwp)
  )
  yes(
    'S7b 流式帧与动作回执的判别字段都叫 k（不再用 kind）',
    /\n\s+k: 'delta'\n/.test(rwp) && /export type PlusChatActKey = PlusChatAct\['k'\]/.test(rwp) && !/kind: 'delta'/.test(rwp) && !/\bkind: key\b/.test(ca)
  )
  const acts = rwp.slice(rwp.indexOf('export type PlusChatAct ='), rwp.indexOf('export type PlusChatActKey'))
  yes(
    'S8 PlusChatAct 七个动作（withdraw / compact / rewind-list / rewind-preview / rewind-apply / rewind-undo / delete-turns）',
    ['withdraw', 'compact', 'rewind-list', 'rewind-preview', 'rewind-apply', 'rewind-undo', 'delete-turns'].every((k) => acts.includes(`k: '${k}'`))
  )
  yes('S9 协议不升版（PLUS_PROTOCOL_VERSION / WEB_PROTOCOL_VERSION 仍为 1）', /export const WEB_PROTOCOL_VERSION = 1\b/.test(rw) && /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp))

  yes('S10 adapter 分派 plus_chat_act 到 handlePlusChatAct（回执只回 conn.send）', /case 'plus_chat_act':\s*\n\s*return handlePlusChatAct\(\(f\) => conn\.send\(f\), f\.rid, f\.sid, f\.act\)/.test(ad))
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_chat_act':")
  yes('S11 plus_chat_act 分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
  yes(
    'S12 adapter 的 onChatEvent 转发给 chatStream 与 chatTodos',
    /this\.chatStream\.onEvent\(p\.turnId, p\.sessionId, p\.event\)/.test(ad) &&
      /if \(p\.event\.type === 'todos'\) this\.chatTodos\.note\(p\.sessionId, p\.event\.state\)/.test(ad)
  )
  yes(
    'S13 流式增量只发给正看着该会话的连接（viewersOf：conn.device && conn.viewing === sid，pushTurn 共用）',
    /new ChatStreamHub\(\(sid, frame\) => \{\s*\n\s*for \(const c of this\.viewersOf\(sid\)\) c\.send\(frame\)/.test(ad) &&
      /private viewersOf\(sid: string\): Conn\[\] \{\s*\n\s*return \[\.\.\.this\.conns\]\.filter\(\(c\) => c\.device && c\.viewing === sid\)\s*\n\s*\}/.test(ad) &&
      /const to = this\.viewersOf\(sid\)\s*\n\s*if \(!to\.length\) return/.test(ad)
  )
  yes('S14 adapter.stop() 停 chatStream 并清 todos', /this\.chatStream\.stop\(\)/.test(ad) && /this\.chatTodos\.clear\(\)/.test(ad))
  yes('S15 会话没了时 forget 流式状态与待办指纹', /this\.chatStream\.forget\(sid\)/.test(ad) && /this\.chatTodos\.forget\(sid\)/.test(ad))
  yes(
    'S16 打开会话 / 打开成员会话都补发当前 todos 状态（sendTodosTo）',
    (ad.match(/this\.sendTodosTo\(conn, /g) || []).length === 2 && /conn\.send\(\{ t: 'plus_chat_todos', sid, state: todoState\(s\?\.todos, s\?\.todoCancelled\) \}\)/.test(ad)
  )

  const ci = stripComments(readSrc(path.join(WEB, 'chat-inserts.ts')))
  const qt = stripComments(readSrc(path.join(SHARED, 'quote.ts')))
  const cm = stripComments(readSrc(path.join(SRC, 'renderer', 'src', 'redesign', 'ConvMessage.tsx')))
  const cp = stripComments(readSrc(path.join(SRC, 'renderer', 'src', 'redesign', 'Composer.tsx')))
  const cv = stripComments(readSrc(path.join(SRC, 'renderer', 'src', 'redesign', 'Conversation.tsx')))
  yes(
    'S25 plus_chat_inserts 快照帧（sid / pending: PendingInsertInfo[]，无 k、无 rev）与 plus_chat_returned 一次性事件（sid / text / attachments: string[]）',
    /\{ t: 'plus_chat_inserts'; sid: string; pending: PendingInsertInfo\[\] \}/.test(rwp) &&
      /\{ t: 'plus_chat_returned'; sid: string; text: string; attachments: string\[\] \}/.test(rwp) &&
      /import type \{[^}]*PendingInsertInfo[^}]*\} from '\.\/chat-protocol'/.test(rwp) &&
      !/\{ t: 'plus_chat_inserts';[^\n]*\bk:/.test(rwp) &&
      !/\{ t: 'plus_chat_inserts';[^\n]*\brev:/.test(rwp)
  )
  const feat = (rwp.match(/export type PlusFeature = [^\n]*/) || [''])[0]
  /* 能力位整表（11 项）由 check-plus-chat-bg 的 S1 守；这里只守阶段约束：版本仍为 1，阶段 2 没给自己加能力位。 */
  yes(
    'S26 阶段约束：协议版本仍为 1，PlusFeature 没有 inserts / returned（整表由 check-plus-chat-bg S1 守）',
    /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp) && !feat.includes("'inserts'") && !feat.includes("'returned'"),
    feat
  )
  yes(
    'S27 adapter 接线：inserts → chatInserts.note（广播）、inserts_returned → sendReturned（只发 viewersOf）、打开会话与成员会话补发 sendInsertsTo、stop 清、会话没了 forget',
    /if \(p\.event\.type === 'inserts'\) this\.chatInserts\.note\(p\.sessionId, p\.event\.pending\)/.test(ad) &&
      /else if \(p\.event\.type === 'inserts_returned'\) this\.sendReturned\(p\.sessionId, p\.event\)/.test(ad) &&
      /new ChatInsertsHub\(\(frame\) => this\.broadcast\(frame\)\)/.test(ad) &&
      (ad.match(/this\.sendInsertsTo\(conn, /g) || []).length === 2 &&
      /conn\.send\(\{ t: 'plus_chat_inserts', sid, pending: this\.chatInserts\.snapshot\(sid\) \}\)/.test(ad) &&
      /this\.chatInserts\.clear\(\)/.test(ad) &&
      /this\.chatInserts\.forget\(sid\)/.test(ad) &&
      /for \(const c of viewers\) c\.send\(frame\)/.test(ad)
  )
  yes(
    'S28 chat-inserts.ts 的 ChatInsertsHub：note / snapshot / forget / clear + 指纹去重（JSON.stringify 相同不发），帧形状整份快照',
    /export class ChatInsertsHub/.test(ci) &&
      /note\(sid: string, pending: PendingInsertInfo\[\]\): boolean/.test(ci) &&
      /snapshot\(sid: string\): PendingInsertInfo\[\]/.test(ci) &&
      /forget\(sid: string\): void/.test(ci) &&
      /clear\(\): void/.test(ci) &&
      /const sig = JSON\.stringify\(pending\)/.test(ci) &&
      /if \(this\.last\.get\(sid\) === sig\) return false/.test(ci) &&
      /this\.broadcast\(\{ t: 'plus_chat_inserts', sid, pending \}\)/.test(ci)
  )
  yes(
    'S29 引用解析纯函数在 shared/quote.ts（splitQuotes / leadingQuote / withQuote / quotePlain），ConvMessage 不再自己定义、quoteOf 仍在渲染层，Composer / Conversation 改从 shared 引用',
    ['splitQuotes', 'leadingQuote', 'withQuote', 'quotePlain'].every((f) => new RegExp(`export function ${f}\\(`).test(qt)) &&
      /export type UserTextSeg = \{ quote: boolean; text: string \}/.test(qt) &&
      /export function withoutQuotes\(/.test(qt) &&
      !/(?:export )?function (?:splitQuotes|leadingQuote|withQuote|quotePlain)\(/.test(cm) &&
      /export function quoteOf\(sel: Selection \| null\)/.test(cm) &&
      /import \{[^}]*splitQuotes[^}]*\} from '\.\.\/\.\.\/\.\.\/shared\/quote'/.test(cm) &&
      /import \{[^}]*leadingQuote[^}]*\} from '\.\.\/\.\.\/\.\.\/shared\/quote'/.test(cp) &&
      /\bwithQuote\b/.test(cp) &&
      /import \{ splitQuotes \} from '\.\.\/\.\.\/\.\.\/shared\/quote'/.test(cv) &&
      !/\n\s+splitQuotes,/.test(cv)
  )

  yes(
    'S17 chat-act 的七个动作都转给 ChatRuntime 服务层（与桌面 IPC 同一个函数）',
    ['withdrawInserts(', 'compact(', 'rewindList(', 'rewindPreview(', 'rewindApply(', 'rewindUndo(', 'deleteTurns('].every((m) => ca.includes(`rt.${m}`))
  )
  yes('S18 chat-act 不直接碰 checkpoints / chat-store（不另写一份回滚）', !/from '.*checkpoints'/.test(ca) && !/from '.*chat-store'/.test(ca))
  /*
   * S19：终态分支（done / error）不新增帧。用 sliceBraced 切出块体逐个判，不用 `||` 兜底正则、
   * 不开长度窗口：块体内 this.emit( 必须为 0，除了 flush / drop / return 不许有别的语句。
   */
  const doneAt = cs.indexOf("case 'done':")
  const errAt = doneAt >= 0 ? cs.indexOf("case 'error':", doneAt) : -1
  const doneBrace = errAt >= 0 ? cs.indexOf('{', errAt) : -1
  const doneBody = doneBrace >= 0 ? sliceBraced(cs, doneBrace) : null
  const doneRest = doneBody
    ? doneBody.replace('this.flush(sid)', '').replace('this.drop(sid)', '').replace(/\breturn\b/g, '')
    : null
  yes(
    'S19 chat-stream 终态分支只 flush + drop + return，块体内不出现 this.emit（终态不新增帧）',
    !!doneBody &&
      /^case 'done':\s*$/.test(cs.slice(doneAt, errAt)) &&
      doneBody.includes('this.flush(sid)') &&
      doneBody.includes('this.drop(sid)') &&
      !doneBody.includes('this.emit(') &&
      /^[\s{};]*$/.test(doneRest),
    doneBody ? doneBody.replace(/\s+/g, ' ').slice(0, 120) : '没切到终态块'
  )
  yes(
    'S20 档位 → 过程块可见性的唯一判定在 shared 的 partVisible（thinking 只在 noTools / all，tool 只在 noThink / all）',
    /export function partVisible\(level: MessageLevel, kind: ProcessPartKind\): boolean \{\s*\n\s*if \(kind === 'thinking'\) return level === 'noTools' \|\| level === 'all'\s*\n\s*return level === 'noThink' \|\| level === 'all'\s*\n\}/.test(
      rwp
    )
  )
  yes(
    'S20b views 调 shared 的 partVisible，自己不再写 thinkVisible / toolVisible',
    /partVisible\(level, 'thinking'\)/.test(vw) && /partVisible\(level, 'tool'\)/.test(vw) && !/function (?:think|tool)Visible/.test(vw)
  )
  yes(
    'S21 toWebMessages 从思考边车按 tool_use id 取思考全文并排在工具块之前（按 partVisible）；#203 超 200 字出占位块',
    /const thinking = sid \? getSession\(sid\)\?\.thinking : undefined/.test(vw) &&
      /const think = thinking\?\.\[b\.id\]\s*\n\s*if \(think && partVisible\(level, 'thinking'\)\) parts\.push\(thinkingPart\(think, 'step', b\.id\)\)/.test(vw) &&
      /function thinkingPart\(text: string, src: WebPartSrc, id: string\): WebPart \{\s*\n\s*if \(text\.length <= THINKING_INLINE_CHARS\) return \{ k: 'thinking', text \}\s*\n\s*return \{ k: 'thinking', text: '', chars: text\.length, src, id \}/.test(
        vw
      )
  )
  yes(
    'S24 PlusChatActError 不含没有产出方的错误码（forbidden / conflict）',
    (() => {
      const at = rwp.indexOf('export type PlusChatActError =')
      const block = at >= 0 ? rwp.slice(at, at + 300) : ''
      return block.includes("'bad-action'") && block.includes("'not-found'") && block.includes("'no-undo'") && !block.includes("'forbidden'") && !block.includes("'conflict'")
    })()
  )
  /*
   * S23：同一 step 的尾量先于 live 帧发出（跨帧先后边界的一个方向，不是「live 之后不再有同 mid 帧」）。
   * 适配器不在这里实例化（它要整套主进程），所以锚在 onStepSaved 的调用顺序上：
   * 必须 **先** chatStream.flush(sid) **再** pushTurn(sid)，中间不能有 await；配合 S19（done 只 flush + drop），
   * 这一步已含在 live 帧里的尾量不会再在其后补发一帧。注意多步回合里 onStepSaved 每步都推整轮 live 帧
   * （mid 整轮固定为 turnId），live 之后仍会有下一步 / 工具结果的同 mid 增量帧，消费端按「live 整轮替换、
   * 其后的 delta 追加」处理（见 chat-stream.ts 契约）。
   */
  const stepAt = ad.indexOf('private onStepSaved(sid: string): void {')
  const stepBrace = stepAt >= 0 ? ad.indexOf('{', stepAt) : -1
  const stepBody = stepBrace >= 0 ? sliceBraced(ad, stepBrace) : null
  const flushAt = stepBody ? stepBody.indexOf('this.chatStream.flush(sid)') : -1
  const pushAt = stepBody ? stepBody.indexOf('this.pushTurn(sid)') : -1
  yes(
    'S23 onStepSaved 先 flush 未发增量再推整轮 live 帧（中间不 await）：同一 step 已含在 live 帧里的尾量不会在其后再补发一帧',
    !!stepBody && flushAt >= 0 && pushAt > flushAt && !/\bawait\b/.test(stepBody.slice(flushAt, pushAt)),
    stepBody ? stepBody.replace(/\s+/g, ' ').slice(0, 140) : '没切到 onStepSaved'
  )
  const mobileDir = path.join(SRC, 'mobile')
  const hits = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = stripComments(fs.readFileSync(full, 'utf8'))
        if (/plus_chat_(stream|todos|act)/.test(src)) hits.push(path.relative(SRC, full))
      }
    }
  }
  walk(mobileDir)
  yes('S22 原版 mobile/ 不引用 plus 对话帧（本轮只做出帧端，手机消费另做）', hits.length === 0, hits.join(','))
}

/* ── 运行时：ChatStreamHub / ChatTodosHub / views 思考投影 ─────────────────── */

async function main() {
  console.log(`# plus 对话流式 / 待办 / 会话动作判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const B = await esbuildBuild(
    [
      `export * as S from ${JSON.stringify(path.join(WEB, 'chat-stream.ts'))}`,
      `export * as T from ${JSON.stringify(path.join(WEB, 'chat-todos.ts'))}`,
      `export * as I from ${JSON.stringify(path.join(WEB, 'chat-inserts.ts'))}`,
      `export * as V from ${JSON.stringify(path.join(WEB, 'views.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`
    ].join('\n'),
    breakPlugin()
  )
  const { S, T, I, V, store } = B

  /* ── 1. 流式增量 ─────────────────────────────────────────────────────────── */
  const frames = []
  const hub = new S.ChatStreamHub((sid, f) => frames.push({ sid, f }))
  const last = () => frames[frames.length - 1] ?? { sid: undefined, f: {} }
  const sid = 'sess_stream_1'

  /* 1a. 正文增量在同一节流窗口内合并；done 先把剩余发完 */
  hub.onEvent('turn-1', sid, { type: 'turn_start', user: { text: 'hi', attachments: [] } })
  hub.onEvent('turn-1', sid, { type: 'text_delta', text: '你' })
  hub.onEvent('turn-1', sid, { type: 'text_delta', text: '好' })
  eq('H1 节流窗口内未到发帧时机', frames.length, 0)
  hub.onEvent('turn-1', sid, { type: 'thinking_delta', text: '先' })
  hub.onEvent('turn-1', sid, { type: 'thinking_delta', text: '想' })
  hub.onEvent('turn-1', sid, { type: 'done' })
  const doneFrames = frames.slice(0)
  yes('H2 done 时 flush 合并后的正文与思考（一帧）', doneFrames.length === 1, JSON.stringify(doneFrames))
  eq(
    'H3 帧形状（sid / mid=turnId / k=delta / text 合并 / think 合并）',
    { sid: last().sid, t: last().f.t, mid: last().f.mid, k: last().f.k, text: last().f.text, think: last().f.think },
    { sid, t: 'plus_chat_stream', mid: 'turn-1', k: 'delta', text: '你好', think: '先想' }
  )
  await sleep(300)
  yes('H4 done 之后不再发帧（终态不新增 done 帧）', frames.length === 1, `frames=${frames.length}`)

  /* 1b. 空轮（没有待发增量）done 不发任何帧 */
  hub.onEvent('turn-2', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-2', sid, { type: 'done' })
  await sleep(300)
  yes('H5 没有增量时 done 不发帧', frames.length === 1, `frames=${frames.length}`)

  /* 1c. tool_call（running，带 command）→ tool_result（终态，保留 command）分两帧 */
  frames.length = 0
  hub.onEvent('turn-3', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-3', sid, { type: 'tool_call', id: 'tu1', name: 'run_command', args: { command: 'npm test' } })
  await sleep(300)
  yes('H6 tool_call 发 running 帧（command 取自 args.command）', frames.length === 1 && last().f.tool && last().f.tool.id === 'tu1' && last().f.tool.status === 'running' && last().f.tool.command === 'npm test', JSON.stringify(last()))
  hub.onEvent('turn-3', sid, { type: 'tool_result', id: 'tu1', name: 'run_command', summary: '退出码 1', isError: true })
  hub.onEvent('turn-3', sid, { type: 'done' })
  await sleep(20)
  eq(
    'H7 tool_result 发终态帧（status=error / summary / 保留 name 与 command）',
    { len: frames.length, status: last().f.tool.status, summary: last().f.tool.summary, name: last().f.tool.name, command: last().f.tool.command },
    { len: 2, status: 'error', summary: '退出码 1', name: 'run_command', command: 'npm test' }
  )

  /* 1d. rev 单调递增 */
  yes('H8 rev 单调递增', frames.length >= 2 && frames[1].f.rev > frames[0].f.rev && frames[0].f.rev > 0, frames.map((x) => x.f.rev).join(','))

  /* 1e. 子智能体（depth>0）与后台事件（bg）不进主消息流 */
  frames.length = 0
  hub.onEvent('turn-4', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-4', sid, { type: 'tool_call', id: 'sub1', name: 'read_file', args: {}, depth: 1 })
  hub.onEvent('turn-4', sid, { type: 'tool_result', id: 'sub1', name: 'read_file', summary: 'ok', isError: false, depth: 1 })
  hub.onEvent('turn-4', sid, { type: 'tool_call', id: 'bg1', name: 'read_file', args: {}, bg: true })
  hub.onEvent('turn-4', sid, { type: 'tool_result', id: 'bg1', name: 'read_file', summary: 'ok', isError: false, bg: true })
  hub.onEvent('turn-4', sid, { type: 'done' })
  await sleep(20)
  yes('H9 子智能体（depth>0）与后台（bg）工具事件被跳过', frames.length === 0, `frames=${frames.length}`)

  /* 1f. stream_reset：丢掉未发增量，立刻发 reset 帧 */
  frames.length = 0
  hub.onEvent('turn-5', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-5', sid, { type: 'text_delta', text: '残缺' })
  hub.onEvent('turn-5', sid, { type: 'stream_reset' })
  await sleep(20)
  eq(
    'H10 stream_reset 立刻发 reset 帧且丢掉未发的残缺增量',
    { len: frames.length, reset: last().f.reset, text: last().f.text, mid: last().f.mid },
    { len: 1, reset: true, text: undefined, mid: 'turn-5' }
  )
  hub.onEvent('turn-5', sid, { type: 'done' })
  await sleep(20)
  yes('H11 reset 后 done 不再补发旧正文', frames.length === 1, `frames=${frames.length}`)

  /* 1g. 换 turnId（新的 turn_start）丢掉上一轮状态 */
  frames.length = 0
  hub.onEvent('turn-6', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-6', sid, { type: 'text_delta', text: '旧轮' })
  hub.onEvent('turn-7', sid, { type: 'turn_start', user: { text: 'y', attachments: [] } })
  hub.onEvent('turn-7', sid, { type: 'text_delta', text: '新轮' })
  hub.onEvent('turn-7', sid, { type: 'done' })
  await sleep(20)
  yes('H12 新 turn_start 丢掉上一轮未发增量（只发新轮，mid 换新）', frames.length === 1 && frames[0].f.mid === 'turn-7' && frames[0].f.text === '新轮', JSON.stringify(frames))

  /* 1h. 不同会话各自成流（按 sid 隔离） */
  frames.length = 0
  hub.onEvent('turn-a', 'sessA', { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-a', 'sessA', { type: 'text_delta', text: 'A' })
  hub.onEvent('turn-b', 'sessB', { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-b', 'sessB', { type: 'text_delta', text: 'B' })
  hub.onEvent('turn-a', 'sessA', { type: 'done' })
  hub.onEvent('turn-b', 'sessB', { type: 'done' })
  await sleep(20)
  eq(
    'H13 会话隔离：两个会话各自一帧，sid / text 不串',
    frames.map((x) => `${x.sid}:${x.f.text}`).sort(),
    ['sessA:A', 'sessB:B']
  )

  /* 1o. stop 之后不再发帧 */
  frames.length = 0
  hub.onEvent('turn-8', sid, { type: 'turn_start', user: { text: 'x', attachments: [] } })
  hub.onEvent('turn-8', sid, { type: 'text_delta', text: '停' })
  hub.stop()
  await sleep(300)
  yes('H14 stop() 后不再发帧（计时器被清）', frames.length === 0, `frames=${frames.length}`)

  /* ── 2. 待办清单状态 ─────────────────────────────────────────────────────── */
  const tf = []
  const todos = new T.ChatTodosHub((f) => tf.push(f))
  const st1 = { active: { id: 'l1', title: '清单', items: [{ content: 'a', status: 'in_progress' }], createdAt: 1, updatedAt: 1 } }
  const st2 = { active: { id: 'l1', title: '清单', items: [{ content: 'a', status: 'completed' }], createdAt: 1, updatedAt: 2 } }
  yes('T1 首次 note 广播一帧 plus_chat_todos', todos.note('s1', st1) === true && tf.length === 1 && tf[0].t === 'plus_chat_todos' && tf[0].sid === 's1' && tf[0].state.active.items[0].status === 'in_progress', JSON.stringify(tf))
  yes('T2 相同状态不重复发（返回 false）', todos.note('s1', st1) === false && tf.length === 1, `frames=${tf.length}`)
  yes('T3 状态变化才再发', todos.note('s1', st2) === true && tf.length === 2 && tf[1].state.active.items[0].status === 'completed')
  yes('T4 不同会话各自记指纹', todos.note('s2', st1) === true && tf.length === 3 && tf[2].sid === 's2')
  todos.forget('s1')
  yes('T5 forget 后同状态再次发（清了指纹）', todos.note('s1', st1) === true && tf.length === 4)
  todos.clear()
  yes('T6 clear 清掉所有指纹', todos.note('s1', st1) === true && todos.note('s2', st1) === true && tf.length === 6)
  tf.length = 0
  yes('T7 空清单（active:null）也照发（null 是合法状态）', todos.note('s3', { active: null }) === true && tf[0].state.active === null)

  /* ── 2b. 待送达的插入消息快照（#121 阶段 2） ─────────────────────────────── */
  const inf = []
  const ins = new I.ChatInsertsHub((f) => inf.push(f))
  const ip1 = [{ text: '插话一', attachments: ['a.png'] }]
  const ip2 = [
    { text: '插话一', attachments: ['a.png'] },
    { text: '插话二', attachments: [] }
  ]
  yes(
    'I1 首次 note 广播一帧 plus_chat_inserts（sid / pending 整份快照）',
    ins.note('s1', ip1) === true && inf.length === 1 && inf[0].t === 'plus_chat_inserts' && inf[0].sid === 's1' && JSON.stringify(inf[0].pending) === JSON.stringify(ip1),
    JSON.stringify(inf)
  )
  yes('I2 相同快照不重复发（返回 false）', ins.note('s1', [{ text: '插话一', attachments: ['a.png'] }]) === false && inf.length === 1, `frames=${inf.length}`)
  yes('I3 内容变化才再发', ins.note('s1', ip2) === true && inf.length === 2 && inf[1].pending.length === 2)
  yes('I4 snapshot 返回当前快照', JSON.stringify(ins.snapshot('s1')) === JSON.stringify(ip2))
  yes('I5 没收到过事件的会话 snapshot 为空数组', JSON.stringify(ins.snapshot('nope')) === '[]')
  yes('I6 不同会话各自记指纹与快照', ins.note('s2', ip1) === true && inf.length === 3 && inf[2].sid === 's2' && JSON.stringify(ins.snapshot('s2')) === JSON.stringify(ip1) && JSON.stringify(ins.snapshot('s1')) === JSON.stringify(ip2))
  yes('I7 取走（drain）后 note([]) 广播空列表、快照变空', ins.note('s1', []) === true && inf.length === 4 && JSON.stringify(inf[3].pending) === '[]' && ins.snapshot('s1').length === 0)
  yes('I8 空列表重复 note 不再发', ins.note('s1', []) === false && inf.length === 4)
  ins.forget('s1')
  yes('I9 forget 清掉指纹与快照（同内容可再发）', JSON.stringify(ins.snapshot('s1')) === '[]' && ins.note('s1', []) === true && inf.length === 5 && ins.note('s1', []) === false)
  ins.clear()
  yes('I10 clear 清掉所有会话的指纹与快照', JSON.stringify(ins.snapshot('s2')) === '[]' && ins.note('s2', ip1) === true && inf.length === 6)

  /* ── 3. 思考边车 → 手机消息投影 ─────────────────────────────────────────── */
  const TH = 'sess_think_1'
  const s = store.ensureSession(TH, { personaId: 'general' })
  s.messages = []
  s.thinking = { tu_1: '我先想想再动手' }
  store.save(TH)
  const msg = {
    role: 'assistant',
    blocks: [
      { kind: 'text', text: '旁白一句' },
      { kind: 'tool', id: 'tu_1', name: 'read_file', args: { path: 'a.ts' }, status: 'ok', summary: '读取 a.ts' },
      { kind: 'text', text: '最终结论' }
    ]
  }
  const parts = (level) => (V.toWebMessages(msg, 3, false, TH, undefined, level)[0] || {}).parts || []
  const atAll = parts('all')
  const kinds = (list) => list.map((p) => p.k)
  yes('K1 all 档：思考块 + 工具块都在，思考在本步工具之前', kinds(atAll).includes('thinking') && kinds(atAll).includes('tool') && kinds(atAll).indexOf('thinking') < kinds(atAll).indexOf('tool'), JSON.stringify(kinds(atAll)))
  yes('K2 思考块正文等于边车里该 tool_use id 的原文', atAll.find((p) => p.k === 'thinking').text === '我先想想再动手')
  const atNoTools = parts('noTools')
  yes('K3 noTools 档：有思考块、无工具块', kinds(atNoTools).includes('thinking') && !kinds(atNoTools).includes('tool'), JSON.stringify(kinds(atNoTools)))
  const atNoThink = parts('noThink')
  yes('K4 noThink 档：有工具块、无思考块', kinds(atNoThink).includes('tool') && !kinds(atNoThink).includes('thinking'), JSON.stringify(kinds(atNoThink)))
  const atBrief = parts('brief')
  yes('K5 brief 档：思考与工具块都不下发', !kinds(atBrief).includes('thinking') && !kinds(atBrief).includes('tool'), JSON.stringify(kinds(atBrief)))
  /* 旧会话（无 thinking 边车）不产思考块 */
  const OLD = 'sess_think_old'
  const so = store.ensureSession(OLD, { personaId: 'general' })
  so.messages = []
  store.save(OLD)
  const oldParts = (V.toWebMessages(msg, 3, false, OLD, undefined, 'all')[0] || {}).parts || []
  yes('K6 旧会话（无 thinking 边车）在 all 档也不产思考块', !kinds(oldParts).includes('thinking') && kinds(oldParts).includes('tool'), JSON.stringify(kinds(oldParts)))
  const noSidParts = (V.toWebMessages(msg, 3, false, undefined, undefined, 'all')[0] || {}).parts || []
  yes('K7 无 sid（不查边车）不产思考块', !kinds(noSidParts).includes('thinking'))

  /* ── 4. plus_chat_act 回执形状（ChatRuntime 用桩，不跑真模型） ───────────── */
  const chatStub = path.join(OUT, `chat-stub-${process.pid}.ts`)
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(chatStub, 'export function getChatRuntime(): any { return (globalThis as any).__chatRuntime ?? null }\n')
  const A = await esbuildBuild(`export * as A from ${JSON.stringify(path.join(WEB, 'chat-act.ts'))}`, [
    {
      name: 'chat-stub',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/\.\.\/chat$/ }, () => ({ path: chatStub }))
      }
    },
    ...breakPlugin()
  ])
  const act = A.A
  const sent = []
  const call = async (rid, aid, a) => {
    sent.length = 0
    act.handlePlusChatAct((f) => sent.push(f), rid, aid, a)
    await sleep(10)
    return sent.slice(0)
  }
  const fake = {
    calls: [],
    withdrawInserts: (sid) => {
      fake.calls.push(['withdraw', sid])
      return { messages: [{ id: 'i1', text: '撤回的插入', attachments: [] }] }
    },
    compact: async (sid) => {
      fake.calls.push(['compact', sid])
      return { turnId: 't1', status: 'none' }
    },
    rewindList: (sid) => {
      fake.calls.push(['rewindList', sid])
      return { turns: [], canUndo: false }
    },
    rewindPreview: async (sid, turn) => {
      fake.calls.push(['rewindPreview', sid, turn])
      return { files: [], commands: ['npm test'] }
    },
    rewindApply: async (req) => {
      fake.calls.push(['rewindApply', req])
      return fake.applyResult
    },
    rewindUndo: async (sid) => {
      fake.calls.push(['rewindUndo', sid])
      return fake.undoResult
    },
    deleteTurns: (sid, turns) => {
      fake.calls.push(['deleteTurns', sid, turns])
      return fake.turnsResult
    },
    applyResult: { ok: true, messages: [], restored: ['a.ts'], skipped: [] },
    undoResult: { ok: true, messages: [], restored: [], skipped: [] },
    turnsResult: []
  }
  globalThis.__chatRuntime = fake
  const SID = 'sess_act_1'

  let f1 = await call('', SID, { k: 'withdraw' })
  yes('A1 缺 rid → err 帧（bad_request）', f1.length === 1 && f1[0].t === 'err' && f1[0].code === 'bad_request', JSON.stringify(f1))
  f1 = await call('r1', SID, null)
  yes('A2 act 不是对象 → bad-action', f1.length === 1 && f1[0].t === 'plus_chat_act_result' && f1[0].ok === false && f1[0].error === 'bad-action', JSON.stringify(f1))
  f1 = await call('r2', SID, { k: 'nope' })
  yes('A3 不认识的动作 → bad-action', f1.length === 1 && f1[0].ok === false && f1[0].error === 'bad-action', JSON.stringify(f1))
  f1 = await call('r3', '', { k: 'withdraw' })
  yes('A4 缺 sid → invalid', f1.length === 1 && f1[0].ok === false && f1[0].error === 'invalid', JSON.stringify(f1))

  f1 = await call('r4', SID, { k: 'withdraw' })
  eq(
    'A5 withdraw 回执（rid 原样带回 / ok / k / data）',
    { len: f1.length, t: f1[0].t, rid: f1[0].rid, ok: f1[0].ok, k: f1[0].k, data: f1[0].data },
    { len: 1, t: 'plus_chat_act_result', rid: 'r4', ok: true, k: 'withdraw', data: { messages: [{ id: 'i1', text: '撤回的插入', attachments: [] }] } }
  )
  f1 = await call('r5', SID, { k: 'compact' })
  eq('A6 compact 回执（异步）', { ok: f1[0].ok, k: f1[0].k, data: f1[0].data, rid: f1[0].rid }, { ok: true, k: 'compact', data: { turnId: 't1', status: 'none' }, rid: 'r5' })
  f1 = await call('r6', SID, { k: 'rewind-list' })
  eq('A7 rewind-list 回执', { ok: f1[0].ok, k: f1[0].k, data: f1[0].data }, { ok: true, k: 'rewind-list', data: { turns: [], canUndo: false } })

  f1 = await call('r7', SID, { k: 'rewind-preview', turn: -1 })
  yes('A8 rewind-preview 非法 turn → invalid', f1[0].ok === false && f1[0].error === 'invalid', JSON.stringify(f1))
  f1 = await call('r8', SID, { k: 'rewind-preview', turn: 2 })
  eq('A9 rewind-preview 回执（转发 turn）', { ok: f1[0].ok, data: f1[0].data }, { ok: true, data: { files: [], commands: ['npm test'] } })
  yes('A10 rewind-preview 真转给了运行时的 rewindPreview(sid, turn)', fake.calls.some((c) => c[0] === 'rewindPreview' && c[1] === SID && c[2] === 2))

  f1 = await call('r9', SID, { k: 'rewind-apply', turn: 1, mode: 'nope' })
  yes('A11 rewind-apply 非法 mode → invalid', f1[0].ok === false && f1[0].error === 'invalid', JSON.stringify(f1))
  fake.applyResult = { ok: true, messages: [], restored: ['a.ts'], skipped: [] }
  f1 = await call('r10', SID, { k: 'rewind-apply', turn: 1, mode: 'both', force: ['a.ts', 3] })
  yes('A12 rewind-apply 回执（成功原样带回）', f1[0].ok === true && f1[0].k === 'rewind-apply' && f1[0].data.restored[0] === 'a.ts', JSON.stringify(f1))
  const applyCall = fake.calls.filter((c) => c[0] === 'rewindApply').pop()
  eq(
    'A13 rewind-apply 的参数（sessionId / turn / mode / force 只留字符串）',
    applyCall && applyCall[1],
    { sessionId: SID, turn: 1, mode: 'both', force: ['a.ts'] }
  )
  fake.applyResult = { ok: false, error: 'no-session' }
  f1 = await call('r11', SID, { k: 'rewind-apply', turn: 1, mode: 'code' })
  yes('A14 rewind-apply 的 no-session → not-found', f1[0].ok === false && f1[0].error === 'not-found', JSON.stringify(f1))
  fake.applyResult = { ok: false, error: 'busy' }
  f1 = await call('r12', SID, { k: 'rewind-apply', turn: 1, mode: 'code' })
  yes('A15 rewind-apply 的 busy 原样带回', f1[0].ok === false && f1[0].error === 'busy', JSON.stringify(f1))

  fake.undoResult = { ok: true, messages: [], restored: ['b.ts'], skipped: [] }
  f1 = await call('r13', SID, { k: 'rewind-undo' })
  yes('A16 rewind-undo 成功回执', f1[0].ok === true && f1[0].k === 'rewind-undo' && f1[0].data.restored[0] === 'b.ts', JSON.stringify(f1))
  fake.undoResult = { ok: false, error: 'no-undo' }
  f1 = await call('r14', SID, { k: 'rewind-undo' })
  yes('A17 rewind-undo 无记录 → no-undo + 可读 message', f1[0].ok === false && f1[0].error === 'no-undo' && typeof f1[0].message === 'string' && f1[0].message.length > 0, JSON.stringify(f1))

  f1 = await call('r15', SID, { k: 'delete-turns', turns: 'x' })
  yes('A18 delete-turns 非法 turns → invalid', f1[0].ok === false && f1[0].error === 'invalid', JSON.stringify(f1))
  fake.turnsResult = null
  f1 = await call('r16', SID, { k: 'delete-turns', turns: [1, 2] })
  yes('A19 delete-turns 遇忙（null）→ busy', f1[0].ok === false && f1[0].error === 'busy', JSON.stringify(f1))
  fake.turnsResult = []
  f1 = await call('r17', SID, { k: 'delete-turns', turns: [1, 2] })
  yes('A20 delete-turns 回执（k / data）', f1[0].ok === true && f1[0].k === 'delete-turns' && Array.isArray(f1[0].data), JSON.stringify(f1))
  const delCall = fake.calls.filter((c) => c[0] === 'deleteTurns').pop()
  eq('A21 delete-turns 转给运行时（sid / turns）', delCall && delCall.slice(1), [SID, [1, 2]])

  globalThis.__chatRuntime = null
  f1 = await call('r18', SID, { k: 'withdraw' })
  yes('A22 运行时未就绪 → error + 可读 message', f1[0].ok === false && f1[0].error === 'error' && typeof f1[0].message === 'string' && f1[0].message.length > 0, JSON.stringify(f1))

  /* ── 5. adapter 接线（#121 阶段 2）：事件 → 广播 / 去重 / 打开会话补发 / returned 只发 viewer / forget / stop ── */
  const AB = await esbuildBuild(
    [
      `export * as ad from ${JSON.stringify(path.join(WEB, 'adapter.ts'))}`,
      `export * as bus from ${JSON.stringify(path.join(SVC, 'chat-bus.ts'))}`,
      `export * as st from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`
    ].join('\n'),
    breakPlugin()
  )
  const ASID = 'sess_ins_1'
  const sIns = AB.st.ensureSession(ASID, { personaId: 'general' })
  sIns.messages = []
  AB.st.save(ASID)
  const adapter = new AB.ad.PhoneAdapter('web', { deskId: 'desk_ins', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })
  const mkConn = () => {
    const frames = []
    const conn = {
      via: 'lan',
      remote: 'test',
      auth: { kind: 'resume', id: 'dev_ins' },
      device: 'dev_ins',
      visible: true,
      viewing: undefined,
      send: (f) => frames.push(f),
      close() {}
    }
    const h = adapter.attach(conn)
    return { conn, frames, h }
  }
  const insOf = (fr) => fr.filter((f) => f.t === 'plus_chat_inserts')
  const retOf = (fr) => fr.filter((f) => f.t === 'plus_chat_returned')

  const c1 = mkConn()
  const c2 = mkConn()
  c1.h.onFrame({ t: 'history', sid: ASID })
  await sleep(10)
  yes(
    'P1 打开会话（最新一页）补发 plus_chat_inserts（当前快照，初始空列表）并且只发给这台连接',
    c1.conn.viewing === ASID &&
      insOf(c1.frames).length === 1 &&
      insOf(c1.frames)[0].sid === ASID &&
      JSON.stringify(insOf(c1.frames)[0].pending) === '[]' &&
      insOf(c2.frames).length === 0,
    JSON.stringify(c1.frames.map((f) => f.t))
  )

  c1.frames.length = 0
  c2.frames.length = 0
  const evIns = (pending) => AB.bus.publishChatEvent({ turnId: '', sessionId: ASID, event: { type: 'inserts', pending } })
  evIns([{ text: '插话一', attachments: ['a.png'] }])
  yes(
    'P2 inserts 事件 → 广播 plus_chat_inserts 给所有已认证连接（在看与没在看的都收到）',
    insOf(c1.frames).length === 1 &&
      insOf(c2.frames).length === 1 &&
      JSON.stringify(insOf(c2.frames)[0].pending) === JSON.stringify([{ text: '插话一', attachments: ['a.png'] }]),
    JSON.stringify([c1.frames, c2.frames])
  )
  c1.frames.length = 0
  c2.frames.length = 0
  evIns([{ text: '插话一', attachments: ['a.png'] }])
  yes('P3 同一快照重复来事件不再广播（指纹去重）', insOf(c1.frames).length === 0 && insOf(c2.frames).length === 0, `${c1.frames.length}/${c2.frames.length}`)

  AB.bus.publishChatEvent({
    turnId: '',
    sessionId: ASID,
    event: { type: 'inserts_returned', text: '插话一', attachments: [{ path: 'E:/tmp/a.png', name: 'a.png', kind: 'image' }] }
  })
  const r1 = retOf(c1.frames)
  yes(
    'P4 inserts_returned 只发给正看着该会话的连接（frame: sid / text / attachments 文件名数组）',
    r1.length === 1 &&
      r1[0].sid === ASID &&
      r1[0].text === '插话一' &&
      JSON.stringify(r1[0].attachments) === JSON.stringify(['a.png']) &&
      retOf(c2.frames).length === 0 &&
      insOf(c2.frames).length === 0,
    JSON.stringify([c1.frames, c2.frames])
  )

  const c3 = mkConn()
  c3.h.onFrame({ t: 'history', sid: ASID })
  await sleep(10)
  yes(
    'P5 重连 / 重新打开会话：补发当前 inserts 快照，不重放 plus_chat_returned（一次性事件不进快照）',
    insOf(c3.frames).length === 1 &&
      JSON.stringify(insOf(c3.frames)[0].pending) === JSON.stringify([{ text: '插话一', attachments: ['a.png'] }]) &&
      retOf(c3.frames).length === 0,
    JSON.stringify(c3.frames.map((f) => f.t))
  )

  c1.frames.length = 0
  evIns([])
  yes('P6 取走 / 退回后事件带空列表 → 广播 pending: []', insOf(c1.frames).length === 1 && JSON.stringify(insOf(c1.frames)[0].pending) === '[]', JSON.stringify(c1.frames))
  const c4 = mkConn()
  c4.h.onFrame({ t: 'history', sid: ASID })
  await sleep(10)
  yes('P7 快照已空：再打开会话补发的是空列表', insOf(c4.frames).length === 1 && JSON.stringify(insOf(c4.frames)[0].pending) === '[]')

  const GSID = 'sess_ins_gone'
  c1.frames.length = 0
  AB.bus.publishChatEvent({ turnId: '', sessionId: GSID, event: { type: 'inserts', pending: [{ text: '待删会话', attachments: [] }] } })
  yes('P8 任意会话的 inserts 事件都广播（帧自带 sid）', insOf(c1.frames).length === 1 && insOf(c1.frames)[0].sid === GSID)
  c1.frames.length = 0
  AB.bus.publishReadChanged({ sessionId: GSID, at: Date.now(), source: 'desktop' })
  await sleep(40)
  const goneFrame = c1.frames.find((f) => f.t === 'session_gone')
  c1.frames.length = 0
  AB.bus.publishChatEvent({ turnId: '', sessionId: GSID, event: { type: 'inserts', pending: [{ text: '待删会话', attachments: [] }] } })
  yes('P9 会话没了 → forget 清掉该会话的插入指纹与快照（同内容再来事件重新广播）', !!goneFrame && insOf(c1.frames).length === 1, JSON.stringify(c1.frames.map((f) => f.t)))

  c1.frames.length = 0
  c2.frames.length = 0
  await adapter.stop()
  AB.bus.publishChatEvent({ turnId: '', sessionId: ASID, event: { type: 'inserts', pending: [{ text: '停之后', attachments: [] }] } })
  AB.bus.publishChatEvent({ turnId: '', sessionId: ASID, event: { type: 'inserts_returned', text: '停之后', attachments: [] } })
  await sleep(10)
  yes(
    'P10 stop() 后 inserts / returned 事件不再发帧（已取消订阅，连接已关）',
    insOf(c1.frames).length === 0 && insOf(c2.frames).length === 0 && retOf(c1.frames).length === 0 && retOf(c2.frames).length === 0,
    `${c1.frames.length}/${c2.frames.length}`
  )

  console.log(`\n${pass} 通过 / ${fail} 失败`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(chatStub)
  } catch {
    /* ignore */
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
