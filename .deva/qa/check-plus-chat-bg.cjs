#!/usr/bin/env node
/**
 * 判据：#121 阶段 3（主进程）——后台任务快照 `plus_chat_bg`、两个会话动作、三种新消息块、交付物 path/size、能力位 `chat-bg`。
 *
 * ## 守什么
 *
 *  1. **协议**：`PlusFeature` 多一项 `'chat-bg'`（共 11 项）；`plus_chat_bg` 帧 `{ t, sid, list: PlusChatBgTask[] }`
 *     是整份快照（无 `k`、无 `rev`）；`PlusChatBgTask` = id / agent / title / running / step?；`PLUS_PROTOCOL_VERSION`
 *     仍为 1（旧手机忽略不认识的帧）。
 *  2. **两动作**：`PlusChatAct` 加 `{ k:'stop-subagent'; id }` 与 `{ k:'reveal'; tool; index }`；`PlusChatActError` 仍是原 7 个
 *     码、不新增；失败只用 bad-action / invalid / not-found / error；都走服务层唯一实现（`stopBackgroundSubagent` /
 *     `revealDelivered`，与桌面 IPC 同一个函数）。
 *  3. **三种新块**：`WebPart` 加 `compaction`（text + summary + first? + steps?）、`error`（text = 原始 message）、
 *     `notice`（code + text）；**三种的 `text` 都是必填**（旧手机只认 text / file / receipt，其余走 `note` 兜底）。
 *     notice 的 `code` 引用 `shared/chat-protocol.ts` 的 `NoticeCode` / `NOTICE_CODES` 单一来源（`WebNoticeCode` 不再另写字面量，
 *     判据也从同一份取表）。views 投影逐种验证：三块都带非空 `text`；notice 的 8 个 code 都有文案；compaction 的 first / steps 分支对。
 *  4. **WebDelivered.path / size**：只对已交付、且磁盘上确实是文件的才下发（真实路径 + 真实字节数）；文件不存在 /
 *     是目录 → 两个字段都省略（不造）。查法只走 `deliverables.ts` 的 `deliveredEntries`（与 inspect / reveal 同口径）：
 *     会话 / 调用查不到或没有 sid 时也不从块 args 另算；旧会话混合入参里相对路径 / 非字符串项也占原始下标出一块
 *     （非字符串项 name 为空串、无 path / size），与桌面交付卡 inspect 的数组下标一致。
 *  5. **后台任务快照（ChatBgHub）**：名单来自会话 `background` 边车 + 运行表 `backgroundSubagents`（实时定 running）；
 *     指纹去重（相同快照不再发）；`step` 只在运行中有，来自带 `bg` 与 `parent` 的工具事件（tool_call 记、tool_result 清），
 *     不带 `bg` / 没有 `parent` 的事件不动它；任务结束不再带 `step`；`forget` / `clear` 清指纹；会话已被删时 `refresh`
 *     直接返回 false（不广播空快照、不填指纹）。
 *  6. **接线**：adapter 的 onChatEvent 喂 `chatBg.onEvent`；`onBackgroundChanged` → `chatBg.refresh`；打开会话 / 成员会话
 *     补发 `sendBgTo`（`take` 记指纹，只发这台连接）；会话没了 forget；stop() 清；caps 的 features 含 `'chat-bg'`；subagent-run 在
 *     任务开始与结束都 `publishBackgroundChanged`。能力位口径（对齐手机端）：电脑端在 `plus_caps` 里声明 `chat-bg`，
 *     `plus_chat_bg` 照旧推给已认证连接（与 `plus_chat_stream` / `plus_chat_inserts` 同一惯例，不设手机→电脑端的能力声明帧），
 *     旧手机忽略未知帧、新手机按收到的 `plus_caps` 判断收不收。
 *  7. **反向注入**（`--break=<name>`，9 条）：no-text-fallback / no-error-text（去掉三新块的 text 兜底）、
 *     no-chat-bg-feature（去掉能力位）、new-error-code（新造错误码）、no-bg-dedupe（快照不去重）、
 *     bg-step-leak（无 bg 戳的事件也进步骤）、no-path-size（交付物只给 path 不给 size）、
 *     no-bg-hook（subagent-run 不推开始快照）、no-stop-action（ACT_KEYS 漏 stop-subagent）。每条都要让至少一条断言红。
 *
 * 用法：`node .deva/qa/check-plus-chat-bg.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

/**
 * 切出一个具名函数 / 方法 / 箭头回调的整段函数体（按花括号配平），替代 `[\s\S]{0,N}` 长度窗口。
 *
 * 窗口的 N 永远调不准：函数长一点就够不到（假红），开大了又会跨到隔壁函数（假绿）。
 * 按花括号配平切的是「这一个函数的边界」，长度无关。
 *
 * `needle` 是函数名在源码里的**唯一出现处**（`export function foo(` / `export async function foo(` 等）：
 * 从它之后先配平**参数表的圆括号**（参数类型里带 `{ id: string }` 这种花括号，直接找第一个 `{`
 * 会切到类型字面量上）；再从 `)` 之后找函数体的 `{`——**跳过返回类型里的 `{ … }` 字面量**
 * （`): { conclusion: string; isErr: boolean } {` 这种，第一个 `{` 是返回类型，不是函数体）。
 * 找不到 needle / 参数表配不平 / 找不到函数体 / 花括号配不平（源码是坏的）→ 返回 `null`，
 * 调用方据此判红而不是当成「找到了」。
 */
function fnBodyOf(src, needle) {
  const at = src.indexOf(needle)
  if (at < 0) return null
  if (src.indexOf(needle, at + 1) >= 0) return null // 出现多处 → 有歧义，不猜
  const paren = src.indexOf('(', at + needle.length - 1)
  if (paren < 0) return null
  let depth = 0
  let close = -1
  for (let i = paren; i < src.length; i++) {
    if (src[i] === '(') depth += 1
    else if (src[i] === ')') {
      depth -= 1
      if (depth === 0) {
        close = i
        break
      }
    }
  }
  if (close < 0) return null
  /* 从 `)` 之后找函数体的 `{`：先试第一个 `{`，若它的配对 `}` 之后（跳过空白）紧跟的仍是 `{`，
     说明刚切到的是返回类型字面量，那个才是函数体。箭头函数 / 普通函数都收敛到「以 `{` 起、配平结束」。 */
  let from = close + 1
  for (let guard = 0; guard < 8; guard++) {
    const open = src.indexOf('{', from)
    if (open < 0) return null
    const block = sliceBraced(src, open)
    if (!block) return null
    const after = /^\s*\{/.test(src.slice(open + block.length))
    if (!after) return block
    from = src.indexOf('{', open + block.length)
    if (from < 0) return null
  }
  return null
}

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-chat-bg')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-chat-bg-'))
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
  /** notice 块不带 text（去掉旧手机兜底）→ N1 / N6 必须变红。 */
  'no-text-fallback': [
    {
      filter: /web[\\/]views\.ts$/,
      edits: [
        [
          "parts.push({ k: 'notice', code: b.code, text: NOTICE_TEXT[b.code] ?? b.code })",
          "parts.push({ k: 'notice', code: b.code } as never)"
        ]
      ]
    }
  ],
  /** error 块不带 text → N2 / N6 必须变红。 */
  'no-error-text': [
    {
      filter: /web[\\/]views\.ts$/,
      edits: [["parts.push({ k: 'error', text: b.message })", "parts.push({ k: 'error' } as never)"]]
    }
  ],
  /** caps 的 features 去掉 chat-bg → S8 必须变红。 */
  'no-chat-bg-feature': [
    { filter: /web[\\/]adapter\.ts$/, edits: [[`'rewind', 'chat-bg', 'thinking'`, `'rewind', 'thinking'`]] }
  ],
  /** stop-subagent 失败回执用了一个新错误码 → C3 / S5 必须变红。 */
  'new-error-code': [
    {
      filter: /web[\\/]chat-act\.ts$/,
      edits: [
        [
          "if (!rt.stopSubagent(sid, id)) return fail('not-found', '这个后台任务不存在或已经结束。')",
          "if (!rt.stopSubagent(sid, id)) return fail('gone' as never, '这个后台任务不存在或已经结束。')"
        ]
      ]
    }
  ],
  /** 快照不去重（相同快照重复广播）→ B2 / AD3 必须变红。 */
  'no-bg-dedupe': [
    { filter: /web[\\/]chat-bg\.ts$/, edits: [['if (this.last.get(sid) === sig) return false', 'if (false) return false']] }
  ],
  /** 不带 bg 戳的主消息流事件也进步骤 → B7 必须变红。 */
  'bg-step-leak': [
    { filter: /web[\\/]chat-bg\.ts$/, edits: [['if (!ev.bg || !ev.parent) return false', 'if (!ev.parent) return false']] }
  ],
  /** 交付物只给 path 不给 size → D1 必须变红。 */
  'no-path-size': [
    {
      filter: /web[\\/]views\.ts$/,
      edits: [['...(real ? { path: real.path, size: real.size } : {})', '...(real ? { path: real.path } : {})']]
    }
  ],
  /** subagent-run 不在任务开始时推一次快照 → S8 必须变红。 */
  'no-bg-hook': [
    {
      filter: /subagent-run\.ts$/,
      edits: [
        [
          "  // 手机端 plus_chat_bg 快照据此重算（见 remote/web/chat-bg.ts）：任务开始。\n  publishBackgroundChanged(sessionId)\n",
          ''
        ]
      ]
    }
  ],
  /** ACT_KEYS 漏掉 stop-subagent → C1 必须变红。 */
  'no-stop-action': [
    { filter: /web[\\/]chat-act\.ts$/, edits: [[`  'stop-subagent',\n  'reveal',`, `  'reveal',`]] }
  ]
}

/** 读源码并套上当前 `--break` 的编辑（静态断言也走这里，静态锚点的反向注入才生效）。锚点不在了直接抛错。 */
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

async function esbuildBuild(entryCode, plugins, electronAlias) {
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
    alias: { electron: electronAlias || STUB },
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

/* ── 静态：协议、类型、接线 ─────────────────────────────────────────────────── */

const ACT_ERRORS = ['bad-action', 'invalid', 'not-found', 'busy', 'no-undo', 'bad-turn', 'error']
/* 终止码单一来源：`shared/chat-protocol.ts` 的 `NOTICE_CODES`（`NoticeCode` 是它的成员类型，`remote-web.ts` 的
 * `WebNoticeCode` 只引用它）。判据从同一份取表，不另写字面量；契约仍要求 8 个码（丢了就 S6 红）。 */
function noticeCodesOf(cp) {
  const m = cp.match(/export const NOTICE_CODES = \[([\s\S]*?)\] as const/)
  return m ? (m[1].match(/'([^']+)'/g) || []).map((x) => x.slice(1, -1)) : []
}
const NOTICE_CODES = noticeCodesOf(stripComments(readSrc(path.join(SHARED, 'chat-protocol.ts'))))

function statics() {
  const rwp = stripComments(readSrc(path.join(SHARED, 'remote-web-plus.ts')))
  const rw = stripComments(readSrc(path.join(SHARED, 'remote-web.ts')))
  const ad = stripComments(readSrc(path.join(WEB, 'adapter.ts')))
  const ca = stripComments(readSrc(path.join(WEB, 'chat-act.ts')))
  const vw = stripComments(readSrc(path.join(WEB, 'views.ts')))
  const sr = stripComments(readSrc(path.join(SVC, 'subagent-run.ts')))
  const bt = stripComments(readSrc(path.join(SVC, 'background-tasks.ts')))
  const dl = stripComments(readSrc(path.join(SVC, 'deliverables.ts')))
  const cs = stripComments(readSrc(path.join(SVC, 'chat.ts')))

  const feat = (rwp.match(/export type PlusFeature = [^\n]*/) || [''])[0]
  yes(
    'S1 PLUS_PROTOCOL_VERSION 仍为 1，PlusFeature 含 chat-bg（至少 11 项，后续能力位可追加）',
    /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp) && feat.includes("'chat-bg'") && (feat.match(/'/g) || []).length >= 22,
    feat
  )
  yes(
    'S2 plus_chat_bg 帧：{ t: plus_chat_bg; sid: string; list: PlusChatBgTask[] }（无 k、无 rev）',
    /\| \{ t: 'plus_chat_bg'; sid: string; list: PlusChatBgTask\[\] \}/.test(rwp) &&
      !/\{ t: 'plus_chat_bg';[^\n]*\bk:/.test(rwp) &&
      !/\{ t: 'plus_chat_bg';[^\n]*\brev:/.test(rwp)
  )
  const bgTask = rwp.slice(rwp.indexOf('export interface PlusChatBgTask'), rwp.indexOf('export interface PlusChatBgTask') + 400)
  yes(
    'S3 PlusChatBgTask 字段（id / agent / title / running / step?）',
    ['id: string', 'agent: string', 'title: string', 'running: boolean', 'step?: string'].every((f) => bgTask.includes(f)),
    bgTask.replace(/\s+/g, ' ').slice(0, 160)
  )
  const acts = rwp.slice(rwp.indexOf('export type PlusChatAct ='), rwp.indexOf('export type PlusChatActKey'))
  yes(
    'S4 PlusChatAct 增两动作（stop-subagent: id / reveal: tool + index），原七动作仍在',
    acts.includes("k: 'stop-subagent'; id: string") &&
      acts.includes("k: 'reveal'; tool: string; index: number") &&
      ['withdraw', 'compact', 'rewind-list', 'rewind-preview', 'rewind-apply', 'rewind-undo', 'delete-turns'].every((k) => acts.includes(`k: '${k}'`)),
    acts.replace(/\s+/g, ' ').slice(0, 200)
  )
  const errBlock = rwp.slice(rwp.indexOf('export type PlusChatActError ='), rwp.indexOf('export type PlusChatActError =') + 300)
  yes(
    'S5 PlusChatActError 不扩展（仍原 7 个码：bad-action / invalid / not-found / busy / no-undo / bad-turn / error）',
    ACT_ERRORS.every((c) => errBlock.includes(`'${c}'`)) && (errBlock.match(/'/g) || []).length === ACT_ERRORS.length * 2,
    errBlock.replace(/\s+/g, ' ').slice(0, 160)
  )
  yes(
    'S6 WebPart 三新块：compaction（text + summary + first? + steps?）/ error（text）/ notice（code + text），text 均必填；notice 的 code 用 chat-protocol 的 NoticeCode 单一来源',
    /\{ k: 'compaction'; text: string; summary: string; first\?: boolean; steps\?: number \}/.test(rw) &&
      /\{ k: 'error'; text: string \}/.test(rw) &&
      /\{ k: 'notice'; code: WebNoticeCode; text: string \}/.test(rw) &&
      !/\{ k: '(?:compaction|error|notice)'[^}]*\btext\?:/.test(rw) &&
      /export type WebNoticeCode = NoticeCode\b/.test(rw) &&
      /import type \{[^}]*\bNoticeCode\b[^}]*\} from '\.\/chat-protocol'/.test(rw) &&
      !/export type WebNoticeCode =\s*\|/.test(rw) &&
      NOTICE_CODES.length === 8
  )
  const wdStart = rw.indexOf('export interface WebDelivered {')
  const wd = rw.slice(wdStart, rw.indexOf('\n}', wdStart))
  yes(
    'S7 WebDelivered 加可选 path? / size?（只对已交付文件，可选）',
    wd.includes('path?: string') && wd.includes('size?: number')
  )
  yes(
    'S8 adapter caps 的 features 含 chat-bg',
    /features: \[[^\n]*'chat-bg'[^\n]*\]/.test(ad)
  )
  yes(
    'S9 adapter 接线：ChatBgHub 广播、onChatEvent → onEvent、onBackgroundChanged → refresh、两处 sendBgTo（take 记指纹）、stop 清、会话没了 forget',
    /new ChatBgHub\(\(frame\) => this\.broadcast\(frame\)\)/.test(ad) &&
      /this\.chatBg\.onEvent\(p\.sessionId, p\.event\)/.test(ad) &&
      /onBackgroundChanged\(\(sid\) => this\.chatBg\.refresh\(sid\)\)/.test(ad) &&
      /import \{[^}]*onBackgroundChanged[^}]*\} from '\.\.\/\.\.\/chat-bus'/.test(ad) &&
      (ad.match(/this\.sendBgTo\(conn, /g) || []).length === 2 &&
      /conn\.send\(\{ t: 'plus_chat_bg', sid, list: this\.chatBg\.take\(sid\) \}\)/.test(ad) &&
      /this\.chatBg\.clear\(\)/.test(ad) &&
      /this\.chatBg\.forget\(sid\)/.test(ad)
  )
  yes(
    'S10 subagent-run 在任务开始（入运行表后）与结束（出运行表后）各推一次 publishBackgroundChanged(sessionId)',
    /import \{ publishBackgroundChanged \} from '\.\/chat-bus'/.test(sr) &&
      (sr.match(/publishBackgroundChanged\(sessionId\)/g) || []).length === 2 &&
      (() => {
        /* 切出 launchBackgroundSubagent 的整段函数体（按花括号配平），在函数体内断「入表后推一次、出表后推一次」。
           原来这两条是 `[\s\S]{0,160}` / `[\s\S]{0,200}` 长度窗口：函数一长就够不到（假红）、开大了会跨到隔壁
           函数（假绿）。切边界与长度无关，且顺带排除了「窗口能跨到别的函数去凑出一次匹配」。 */
        const body = fnBodyOf(sr, 'function launchBackgroundSubagent(')
        if (!body) return false
        const setAt = body.indexOf('backgroundSubagents.set(tc.id, entry)')
        const delAt = body.indexOf('backgroundSubagents.delete(tc.id)')
        const pubs = [...body.matchAll(/publishBackgroundChanged\(sessionId\)/g)].map((m) => m.index)
        return setAt >= 0 && delAt >= 0 && pubs.length === 2 && pubs[0] > setAt && pubs[1] > delAt
      })(),
    `函数体 ${(() => {
      const b = fnBodyOf(sr, 'function launchBackgroundSubagent(')
      return b ? `${b.length} 字 / publish ${(b.match(/publishBackgroundChanged\(sessionId\)/g) || []).length} 次` : '切不出来'
    })()}`
  )
  const keys = (ca.match(/const ACT_KEYS: readonly PlusChatActKey\[\] = \[[\s\S]*?\]/) || [''])[0]
  const failCodes = [...ca.matchAll(/fail\('([a-z-]+)'/g)].map((m) => m[1])
  yes(
    'S11 chat-act：两动作进 ACT_KEYS、走服务层（rt.stopSubagent / revealDelivered），失败回执只用既有错误码',
    keys.includes("'stop-subagent'") &&
      keys.includes("'reveal'") &&
      /rt\.stopSubagent\(sid, id\)/.test(ca) &&
      /await revealDelivered\(sid, tool, a\.index\)/.test(ca) &&
      failCodes.length > 0 &&
      failCodes.every((c) => ACT_ERRORS.includes(c)),
    `codes=${[...new Set(failCodes)].join(',')}`
  )
  yes(
    'S12 服务层唯一实现：stopBackgroundSubagent（chat.ts 的 chat:stop-subagent 调它、ChatRuntime.stopSubagent 挂它）、revealDelivered（deliverables:reveal 调它）',
    /export function stopBackgroundSubagent\(sessionId: string, toolUseId: string\): boolean/.test(bt) &&
      /ok: stopBackgroundSubagent\(sessionId, toolUseId\)/.test(cs) &&
      /stopSubagent: stopBackgroundSubagent/.test(cs) &&
      /stopSubagent\(sessionId: string, toolUseId: string\): boolean/.test(cs) &&
      /export async function revealDelivered\(\s*\n?\s*sessionId: unknown,\s*\n?\s*toolUseId: unknown,\s*\n?\s*index: unknown\s*\n?\s*\): Promise<RevealDeliveredResult>/.test(dl) &&
      /ok: \(await revealDelivered\(sessionId, toolUseId, index\)\) === 'ok'/.test(dl)
  )
  yes(
    'S12b 交付物查法单一来源：deliveredEntries / usablePath 只在 deliverables.ts 定义并导出，deliveredPath / revealDelivered / inspect 与 views 投影都从它派生（无第二套自抄）',
    /export function deliveredEntries\(/.test(dl) &&
      (dl.match(/function deliveredEntries\(/g) || []).length === 1 &&
      /export function usablePath\(/.test(dl) &&
      (dl.match(/function usablePath\(/g) || []).length === 1 &&
      !/function revealTarget\(/.test(dl) &&
      !/function deliveredPaths\(/.test(dl) &&
      /* 三处「体内确实调了 deliveredEntries」按花括号配平切出各自函数体再断，不用长度窗口
         （原来分别是 `[\s\S]{0,180}` / `{0,320}` / `{0,260}`：窗口长度是拍的，函数一变长就假红、
         开大了又能从别的函数凑出匹配）。 */
      (() => {
        const a = fnBodyOf(dl, 'export function deliveredPath(')
        const b = fnBodyOf(dl, 'export async function revealDelivered(')
        const c = fnBodyOf(dl, 'deliverables:inspect')
        return Boolean(a) && /deliveredEntries\(/.test(a) && Boolean(b) && /deliveredEntries\(/.test(b) && Boolean(c) && /deliveredEntries\(/.test(c)
      })() &&
      /import \{[^}]*\bdeliveredEntries\b[^}]*\} from '\.\.\/\.\.\/deliverables'/.test(vw) &&
      /import \{[^}]*\busablePath\b[^}]*\} from '\.\.\/\.\.\/deliverables'/.test(vw) &&
      (vw.match(/deliveredEntries\(/g) || []).length >= 1 &&
      !/\.delivered\b/.test(vw) &&
      !/isAbsolute\(/.test(vw)
  )
  yes(
    'S13 views 投影：notice / error / compaction 三种新块各自成块（带 text），交付物带 path + size',
    /parts\.push\(\{ k: 'notice', code: b\.code, text: NOTICE_TEXT\[b\.code\] \?\? b\.code \}\)/.test(vw) &&
      /parts\.push\(\{ k: 'error', text: b\.message \}\)/.test(vw) &&
      /k: 'compaction',\s*\n\s*text: compactionText\(b\),/.test(vw) &&
      /\.\.\.\(real \? \{ path: real\.path, size: real\.size \} : \{\}\)/.test(vw)
  )
}

/* ── 运行时 ─────────────────────────────────────────────────────────────────── */

async function main() {
  console.log(`# plus 后台任务快照 / 两会话动作 / 三新块 / 交付物 path+size 判据${BREAK ? `（--break=${BREAK}）` : ''}`)
  statics()

  const B = await esbuildBuild(
    [
      `export * as BG from ${JSON.stringify(path.join(WEB, 'chat-bg.ts'))}`,
      `export * as V from ${JSON.stringify(path.join(WEB, 'views.ts'))}`,
      `export * as C from ${JSON.stringify(path.join(SVC, 'chat-state.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as SX from ${JSON.stringify(path.join(SVC, 'subagent-store.ts'))}`
    ].join('\n'),
    breakPlugin()
  )
  const { BG, V, C, store, SX } = B

  /* ── B. 后台任务快照（ChatBgHub） ─────────────────────────────────────────── */
  const sid = 'sess_bg_1'
  const s = store.ensureSession(sid, { personaId: 'general' })
  s.messages = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_bg1', name: 'run_subagent', input: { agent: 'Explore', description: '查数据源', prompt: 'x' } }
      ]
    },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: 'tu_bg1', content: '已在后台启动' }] }
  ]
  s.background = { tu_bg1: 'running' }
  store.save(sid)
  const entry = { sessionId: sid, subagentId: 'sub_x', controller: new AbortController(), silent: false, stoppedByUser: false, group: 'g1' }
  C.backgroundSubagents.set('tu_bg1', entry)

  const bf = []
  const hub = new BG.ChatBgHub((f) => bf.push(f))
  const lastB = () => bf[bf.length - 1] ?? {}

  const snap = hub.snapshot(sid)
  eq('B1 快照形状（id / agent / title / running，运行中没有 step），agent/title 取自派发入参', snap, [
    { id: 'tu_bg1', agent: 'Explore', title: '查数据源', running: true }
  ])
  yes('B2 refresh 首次广播一帧 plus_chat_bg（整份 list、带 sid）', hub.refresh(sid) === true && bf.length === 1 && lastB().t === 'plus_chat_bg' && lastB().sid === sid && Array.isArray(lastB().list) && lastB().list.length === 1, JSON.stringify(lastB()))
  yes('B3 相同快照不再广播（指纹去重）', hub.refresh(sid) === false && bf.length === 1, `frames=${bf.length}`)

  const evCall = (o) => hub.onEvent(sid, o)
  yes(
    'B4 带 bg + parent 的 tool_call → step 记为命令（run_command 取 args.command），并广播新快照',
    evCall({ type: 'tool_call', id: 't1', name: 'run_command', args: { command: 'npm test' }, bg: true, parent: 'tu_bg1' }) === true &&
      bf.length === 2 &&
      lastB().list[0].step === 'npm test' &&
      lastB().list[0].running === true,
    JSON.stringify(lastB())
  )
  yes('B5 同一 step 重复上报不再广播', evCall({ type: 'tool_call', id: 't2', name: 'run_command', args: { command: 'npm test' }, bg: true, parent: 'tu_bg1' }) === false && bf.length === 2)
  yes(
    'B6 无命令的 tool_call → step 记为「工具名 + 路径」（read_file 取 args.path）',
    evCall({ type: 'tool_call', id: 't3', name: 'read_file', args: { path: 'a.ts' }, bg: true, parent: 'tu_bg1' }) === true &&
      bf.length === 3 &&
      lastB().list[0].step === 'read_file a.ts',
    JSON.stringify(lastB())
  )
  yes(
    'B7 没有 bg 戳的事件（主消息流里带 parent 的）不动步骤、不发帧',
    evCall({ type: 'tool_call', id: 'main1', name: 'read_file', args: { path: 'main.ts' }, parent: 'tu_bg1' }) === false && bf.length === 3,
    `frames=${bf.length}`
  )
  yes(
    'B8 带 bg 但没有 parent 的事件（结束时的壳结果 / 后台网页）不动步骤、不发帧',
    evCall({ type: 'tool_result', id: 'tu_bg1', name: 'run_subagent', summary: '已完成', isError: false, bg: true }) === false && bf.length === 3,
    `frames=${bf.length}`
  )
  yes(
    'B9 文本增量等非工具事件不触发快照广播',
    evCall({ type: 'text_delta', text: 'hi' }) === false && bf.length === 3
  )
  yes(
    'B10 带 bg + parent 的 tool_result 清掉该任务的 step 并广播（回到无 step）',
    evCall({ type: 'tool_result', id: 't3', name: 'read_file', summary: 'ok', isError: false, bg: true, parent: 'tu_bg1' }) === true &&
      bf.length === 4 &&
      !('step' in lastB().list[0]),
    JSON.stringify(lastB())
  )

  // 任务结束（成功 / 失败 / 被停止都同一条路）：运行表里删掉 + 边车改成终态
  C.backgroundSubagents.delete('tu_bg1')
  s.background = { tu_bg1: 'ok' }
  hub.refresh(sid)
  eq('B11 任务结束：快照保留该项但 running=false、无 step', lastB().list, [{ id: 'tu_bg1', agent: 'Explore', title: '查数据源', running: false }])

  // 边车写 running 但已不在运行表（进程退出过）：按 running:false 下发
  // 先把快照推回 running:true 并广播——B11 刚发过同样的 false 快照，不改回的话下面的 refresh 会被指纹去重吞掉，断言读到的还是 B11 那一帧
  s.background = { tu_bg1: 'running' }
  C.backgroundSubagents.set('tu_bg1', entry)
  const b12back = hub.refresh(sid)
  C.backgroundSubagents.delete('tu_bg1')
  const b12n = bf.length
  yes(
    'B12 边车写 running 但运行表没有 → running:false（不以边车为准），且这一帧是真新播的（帧数 +1）',
    b12back === true && lastB().list[0].running === true && hub.refresh(sid) === true && bf.length === b12n + 1 && lastB().list[0].id === 'tu_bg1' && lastB().list[0].running === false,
    JSON.stringify(lastB())
  )

  // 续聊卡（send_to_subagent）：记录挂在 to 指向的子智能体上，标题优先本次 description，agent 取记录里的类型名
  s.messages.push({
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu_bg2', name: 'send_to_subagent', input: { to: 'sub_x', description: '接着查', prompt: 'y' } }]
  })
  SX.saveSubagent({
    id: 'sub_x',
    sessionId: sid,
    agent: 'Explore',
    description: '原任务描述',
    originToolId: 'tu_bg0',
    toolIds: ['tu_bg0', 'tu_bg2'],
    workspaceRoot: null,
    system: '',
    tools: [],
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  s.background = { tu_bg2: 'running' }
  store.save(sid)
  C.backgroundSubagents.set('tu_bg2', { ...entry, subagentId: 'sub_x', group: 'g2' })
  hub.refresh(sid)
  const t2 = lastB().list.find((x) => x.id === 'tu_bg2')
  yes(
    'B13 续聊（send_to_subagent）：id 是本次调用 id，title 取本次 description，agent 取 to 指向的记录里的类型名',
    !!t2 && t2.title === '接着查' && t2.agent === 'Explore',
    JSON.stringify(lastB().list)
  )
  // 记录被清理且入参不带 agent：agent 回落为空串、title 回落为空串（不拿 to 的 id 充数）
  s.messages.push({
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu_bg3', name: 'send_to_subagent', input: { to: 'sub_missing', description: '', prompt: 'z' } }]
  })
  s.background = { tu_bg2: 'running', tu_bg3: 'running' }
  store.save(sid)
  C.backgroundSubagents.set('tu_bg3', { ...entry, subagentId: 'sub_missing', group: 'g3' })
  hub.refresh(sid)
  const t3 = lastB().list.find((x) => x.id === 'tu_bg3')
  yes(
    'B13b 续聊无记录且入参没有 agent：agent 回落为空串、title 回落为空串（不拿 to 的 id 充数）',
    !!t3 && t3.agent === '' && t3.title === '' && t3.running === true,
    JSON.stringify(lastB().list)
  )
  C.backgroundSubagents.delete('tu_bg3')

  hub.forget(sid)
  s.background = { tu_bg1: 'ok' }
  C.backgroundSubagents.delete('tu_bg2')
  yes('B14 forget 清掉指纹：同快照可再次广播', hub.refresh(sid) === true && lastB().sid === sid, `frames=${bf.length}`)
  hub.clear()
  yes('B15 clear 清掉所有会话指纹（同快照可再次广播）', hub.refresh(sid) === true)

  // 没有后台任务的会话：快照是空数组，也要发一份 list: []（手机据此收起胶囊）
  const EMPTY_SID = 'sess_bg_empty'
  const se = store.ensureSession(EMPTY_SID, { personaId: 'general' })
  se.messages = []
  se.background = undefined
  store.save(EMPTY_SID)
  bf.length = 0
  yes(
    'B16 没有后台任务的会话也发 list: [] 快照（空列表同样是合法快照），且重复 refresh 去重',
    hub.snapshot(EMPTY_SID).length === 0 && hub.refresh(EMPTY_SID) === true && bf.length === 1 && Array.isArray(lastB().list) && lastB().list.length === 0 && lastB().sid === EMPTY_SID && hub.refresh(EMPTY_SID) === false && bf.length === 1,
    JSON.stringify(bf)
  )

  // step 只出现在「运行中且有步骤」的任务上；缺省连键都不出（不序列化 undefined / null）
  C.backgroundSubagents.set('tu_bg2', { ...entry, group: 'g2' })
  s.background = { tu_bg1: 'ok', tu_bg2: 'running' }
  hub.refresh(sid)
  hub.onEvent(sid, { type: 'tool_call', id: 't9', name: 'run_command', args: { command: 'npm run build' }, bg: true, parent: 'tu_bg2' })
  const snap17 = hub.snapshot(sid)
  const live17 = snap17.find((x) => x.id === 'tu_bg2')
  const dead17 = snap17.find((x) => x.id === 'tu_bg1')
  yes(
    'B17 step 缺省时不出现 step 键（不序列化 undefined / null）：已结束无 step 的任务没有该键，运行中且有步骤的带 step 字符串',
    !!dead17 &&
      !('step' in dead17) &&
      JSON.stringify(dead17) === '{"id":"tu_bg1","agent":"Explore","title":"查数据源","running":false}' &&
      !!live17 &&
      live17.running === true &&
      live17.step === 'npm run build' &&
      !JSON.stringify(snap17).includes('"step":null') &&
      !JSON.stringify(snap17).includes('"step":undefined'),
    JSON.stringify(snap17)
  )

  // 会话被删（forget 之后后台子智能体收尾 / 边车晚到还会 refresh）：直接返回 false，不广播已删会话的空快照、也不填指纹
  const b18n = bf.length
  yes(
    'B18 会话已不存在时 refresh 直接返回 false：不广播空快照、不填指纹',
    hub.refresh('sess_deleted_never_created') === false && bf.length === b18n,
    `frames=${bf.length}`
  )

  /* ── V. 三新块与交付物 path/size（views 投影） ───────────────────────────── */
  const msgOf = (blocks) => {
    const id = `sess_v_${Math.random().toString(36).slice(2, 8)}`
    const ss = store.ensureSession(id, { personaId: 'general' })
    ss.messages = []
    store.save(id)
    return V.toWebMessages({ role: 'assistant', blocks }, 1, false, id, undefined, 'all')[0]
  }
  const partsOf = (blocks) => (msgOf(blocks) || {}).parts || []
  const partOf = (blocks, k) => partsOf(blocks).find((p) => p.k === k)

  const N = partOf([{ kind: 'notice', code: 'aborted' }], 'notice')
  yes('N1 notice 块：{ k: notice, code, text }，text 必填且非空', !!N && N.code === 'aborted' && typeof N.text === 'string' && N.text.length > 0, JSON.stringify(N))
  const allCodes = NOTICE_CODES.map((code) => partsOf([{ kind: 'notice', code }]).find((p) => p.k === 'notice'))
  yes(
    'N2 notice 的 8 个 code 全部有中文文案（text 非空、code 原样；NOTICE_CODES 解析出 8 个才算，空数组不得恒真）',
    NOTICE_CODES.length === 8 &&
      allCodes.length === 8 &&
      allCodes.every((p, i) => p && p.code === NOTICE_CODES[i] && typeof p.text === 'string' && p.text.length > 0 && p.text !== p.code),
    JSON.stringify(allCodes.map((p) => p && p.text))
  )
  const E = partOf([{ kind: 'error', message: '请求失败：HTTP 401' }], 'error')
  eq('N3 error 块：{ k: error, text }，text = 原始 message', E, { k: 'error', text: '请求失败：HTTP 401' })

  const C1 = partOf([{ kind: 'compaction', summary: 'S-摘要', steps: 3 }], 'compaction')
  eq('N4 compaction（进行中压缩，有步骤）：{ k, text, summary, steps }', C1, { k: 'compaction', text: '此前 3 步已压缩为摘要', summary: 'S-摘要', steps: 3 })
  const C2 = partOf([{ kind: 'compaction', summary: 'S-摘要', steps: 0 }], 'compaction')
  eq('N5 compaction（steps=0）：text「此前的步骤已压缩为摘要」并保留 steps:0', C2, { k: 'compaction', text: '此前的步骤已压缩为摘要', summary: 'S-摘要', steps: 0 })
  const C3 = partOf([{ kind: 'compaction', summary: 'S-摘要', first: true }], 'compaction')
  eq('N6 compaction（两轮之间、first）：text「较早的对话已压缩为摘要」+ first', C3, { k: 'compaction', text: '较早的对话已压缩为摘要', summary: 'S-摘要', first: true })
  const C4 = partOf([{ kind: 'compaction', summary: 'S-摘要' }], 'compaction')
  eq('N7 compaction（两轮之间、非 first）：text「以上对话已压缩为摘要」', C4, { k: 'compaction', text: '以上对话已压缩为摘要', summary: 'S-摘要' })

  yes(
    'N8 旧手机兜底前提：三种新块都带非空字符串 text（旧手机按 note 渲染不会出空行）',
    [N, E, C1, C2, C3, C4].every((p) => p && typeof p.text === 'string' && p.text.length > 0),
    JSON.stringify([N, E, C1, C2, C3, C4])
  )

  /* 交付物 path / size：只认磁盘上确实存在的文件 */
  const dv = path.join(ROOT, 'deliv')
  fs.mkdirSync(path.join(dv, 'adir'), { recursive: true })
  const realFile = path.join(dv, 'real.txt')
  fs.writeFileSync(realFile, 'hello world')
  const missing = path.join(dv, 'missing.txt')
  const dirPath = path.join(dv, 'adir')
  const DSID = 'sess_deliv_1'
  const sd = store.ensureSession(DSID, { personaId: 'general' })
  sd.messages = []
  sd.delivered = { tu_pf: [realFile, missing, dirPath] }
  store.save(DSID)
  const dparts = (V.toWebMessages(
    {
      role: 'assistant',
      blocks: [
        { kind: 'tool', id: 'tu_pf', name: 'present_files', args: { paths: ['real.txt', 'missing.txt', 'adir'] }, status: 'ok', summary: '交付 3 个文件' },
        { kind: 'text', text: '交付完成' }
      ]
    },
    1,
    false,
    DSID,
    undefined,
    'all'
  )[0] || {}).parts || []
  const files = dparts.filter((p) => p.k === 'file').map((p) => p.file)
  eq('D1 已交付文件带真实 path 与 size（字节数）', { n: files.length, path: files[0] && files[0].path, size: files[0] && files[0].size }, { n: 3, path: realFile, size: 11 })
  yes('D2 磁盘上不存在的交付物不带 path/size（不造）', !!files[1] && !('path' in files[1]) && !('size' in files[1]), JSON.stringify(files[1]))
  yes('D3 交付记录指向目录（不是文件）不带 path/size', !!files[2] && !('path' in files[2]) && !('size' in files[2]), JSON.stringify(files[2]))
  yes('D4 三个交付物的 tool / index / name 仍原样保留', files.map((f) => `${f.tool}:${f.index}:${f.name}`).join(',') === 'tu_pf:0:real.txt,tu_pf:1:missing.txt,tu_pf:2:adir', JSON.stringify(files))

  /* 交付物查法只走 deliveredEntries：旧会话混合入参（相对路径 / 非字符串 / 绝对路径）每一项都占原始下标、都出块
     （与桌面 inspect 的数组下标同一口径），只有绝对路径那项带 path / size；非字符串项 name 为空串。 */
  const MXSID = 'sess_deliv_mix'
  const sMixV = store.ensureSession(MXSID, { personaId: 'general' })
  sMixV.messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_mixv', name: 'present_files', input: { paths: ['rel0.txt', 42, realFile] } }] }
  ]
  sMixV.delivered = undefined
  store.save(MXSID)
  const mixParts = (V.toWebMessages(
    {
      role: 'assistant',
      blocks: [
        {
          kind: 'tool',
          id: 'tu_mixv',
          name: 'present_files',
          args: { paths: ['rel0.txt', 42, realFile] },
          status: 'ok',
          summary: '交付 3 个文件'
        }
      ]
    },
    1,
    false,
    MXSID,
    undefined,
    'all'
  )[0] || {}).parts || []
  const mixFiles = mixParts.filter((p) => p.k === 'file').map((p) => p.file)
  yes(
    'D5 旧交付物混合入参：3 项全出、下标不挪位（非字符串项也占位、name 空串），只有绝对路径那项带 path / size',
    mixFiles.length === 3 &&
      mixFiles.map((f) => `${f.index}:${f.name}`).join(',') === '0:rel0.txt,1:,2:real.txt' &&
      !('path' in mixFiles[0]) &&
      !('path' in mixFiles[1]) &&
      mixFiles[2].path === realFile &&
      mixFiles[2].size === 11,
    JSON.stringify(mixFiles)
  )
  /* 会话在但查不到这次交付（deliveredEntries → not-found）/ 没有 sid（→ invalid）：不从块 args 另算 path / size */
  const EMPTYSID = 'sess_deliv_empty'
  const sEmpty = store.ensureSession(EMPTYSID, { personaId: 'general' })
  sEmpty.messages = []
  sEmpty.delivered = undefined
  store.save(EMPTYSID)
  const oneBlock = { kind: 'tool', id: 'tu_nf', name: 'present_files', args: { paths: [realFile] }, status: 'ok', summary: '交付 1 个文件' }
  const nfParts = (V.toWebMessages({ role: 'assistant', blocks: [oneBlock] }, 1, false, EMPTYSID, undefined, 'all')[0] || {}).parts || []
  const nfFile = (nfParts.find((p) => p.k === 'file') || {}).file
  yes(
    'D6 会话里查不到该交付（not-found）：块仍按原始下标在，但不从 args 另算 path / size（与 inspect 回 [] 同口径）',
    !!nfFile && nfFile.index === 0 && nfFile.name === 'real.txt' && !('path' in nfFile) && !('size' in nfFile),
    JSON.stringify(nfFile)
  )
  const noSidFile = ((V.toWebMessages({ role: 'assistant', blocks: [oneBlock] }, 1, false, undefined, undefined, 'all')[0] || {}).parts || []).find(
    (p) => p.k === 'file'
  )
  yes(
    'D7 没有 sid（invalid）：同样不给 path / size',
    !!noSidFile && !('path' in noSidFile.file) && !('size' in noSidFile.file),
    JSON.stringify(noSidFile)
  )

  /* ── A. 两动作的回执（chat-act，运行时用桩） ─────────────────────────────── */
  const chatStub = path.join(OUT, `chat-stub-${process.pid}.ts`)
  fs.writeFileSync(chatStub, 'export function getChatRuntime(): any { return (globalThis as any).__chatRuntime ?? null }\n')
  /* 本地 electron 桩：在共用桩上补一个会记账的 shell.showItemInFolder（判据要断言「真的放行才调用」） */
  const elecStub = path.join(OUT, `electron-plus-${process.pid}.cjs`)
  fs.writeFileSync(
    elecStub,
    [
      `const base = require(${JSON.stringify(STUB)})`,
      `globalThis.__revealedRows = globalThis.__revealedRows || []`,
      `module.exports = Object.assign({}, base, { shell: Object.assign({}, base.shell, { showItemInFolder: (p) => globalThis.__revealedRows.push(p) }) })`
    ].join('\n')
  )
  const A = await esbuildBuild(
    `export * as A from ${JSON.stringify(path.join(WEB, 'chat-act.ts'))}\nexport * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
    [
      {
        name: 'chat-stub',
        setup(b) {
          b.onResolve({ filter: /^\.\.\/\.\.\/chat$/ }, () => ({ path: chatStub }))
        }
      },
      {
        name: 'electron-plus',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: elecStub }))
        }
      },
      ...breakPlugin()
    ],
    elecStub
  )
  const act = A.A
  const ASES = 'sess_act_bg'
  const sAct = A.store.ensureSession(ASES, { personaId: 'general' })
  sAct.messages = []
  sAct.delivered = { tu_pf: [realFile, missing, dirPath] }
  A.store.save(ASES)
  globalThis.__revealedRows = []
  const sent = []
  const call = async (rid, aid, a) => {
    sent.length = 0
    act.handlePlusChatAct((f) => sent.push(f), rid, aid, a)
    await sleep(10)
    return sent.slice(0)
  }
  const fake = {
    stopSubagent(sid, id) {
      fake.calls.push(['stopSubagent', sid, id])
      return fake.stopResult
    },
    stopResult: true,
    calls: []
  }
  globalThis.__chatRuntime = fake
  const SID = 'sess_act_bg'

  let f = await call('c1', SID, { k: 'stop-subagent', id: 'tu_bg1' })
  eq('C1 stop-subagent 成功回执（rid 原样 / ok / k / data.id）', { t: f[0].t, rid: f[0].rid, ok: f[0].ok, k: f[0].k, data: f[0].data }, { t: 'plus_chat_act_result', rid: 'c1', ok: true, k: 'stop-subagent', data: { id: 'tu_bg1' } })
  eq('C2 stop-subagent 转给运行时 stopSubagent(sid, id)（不自己读运行表）', fake.calls.pop(), ['stopSubagent', SID, 'tu_bg1'])

  f = await call('c3', SID, { k: 'stop-subagent', id: '  ' })
  yes('C3 stop-subagent 空 id → invalid', f[0].ok === false && f[0].error === 'invalid' && typeof f[0].message === 'string', JSON.stringify(f))
  fake.stopResult = false
  f = await call('c4', SID, { k: 'stop-subagent', id: 'nope' })
  yes('C4 stop-subagent 找不到（false）→ not-found（不新增错误码）', f[0].ok === false && f[0].error === 'not-found' && f[0].rid === 'c4', JSON.stringify(f))

  f = await call('c5', SID, { k: 'reveal', tool: 'tu_pf', index: 0 })
  yes(
    'C5 reveal 成功回执（rid / ok / k / data: tool + index），且真的把该文件交给 shell.showItemInFolder',
    f[0].ok === true && f[0].k === 'reveal' && f[0].rid === 'c5' && f[0].data.tool === 'tu_pf' && f[0].data.index === 0 && globalThis.__revealedRows.length === 1 && globalThis.__revealedRows[0] === realFile,
    JSON.stringify([f, globalThis.__revealedRows])
  )
  f = await call('c6', SID, { k: 'reveal', tool: '', index: 0 })
  yes('C6 reveal 空 tool → invalid', f[0].ok === false && f[0].error === 'invalid', JSON.stringify(f))
  f = await call('c7', SID, { k: 'reveal', tool: 'tu_pf', index: -1 })
  yes('C7 reveal 非法 index → invalid', f[0].ok === false && f[0].error === 'invalid', JSON.stringify(f))
  f = await call('c8', SID, { k: 'reveal', tool: 'tu_pf', index: 1 })
  yes('C8 reveal 文件不存在 → not-found（且不调用 showItemInFolder）', f[0].ok === false && f[0].error === 'not-found' && f[0].rid === 'c8' && globalThis.__revealedRows.length === 1, JSON.stringify(f))
  f = await call('c9', SID, { k: 'reveal', tool: 'tu_pf', index: 2 })
  yes('C9 reveal 指向目录（不是文件）→ not-found', f[0].ok === false && f[0].error === 'not-found' && globalThis.__revealedRows.length === 1, JSON.stringify(f))
  f = await call('c9b', SID, { k: 'reveal', tool: 'tu_other', index: 0 })
  yes('C9b reveal 不在交付记录里的调用 → not-found', f[0].ok === false && f[0].error === 'not-found', JSON.stringify(f))

  /* 旧交付物（没有边车、入参是相对路径 → 没有可用的 path）：回 invalid；序号 / 会话对不上回 not-found */
  const OLDID = 'sess_act_old'
  const sOld = A.store.ensureSession(OLDID, { personaId: 'general' })
  sOld.messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_old', name: 'present_files', input: { paths: ['a.txt', 'b.txt'] } }]
    }
  ]
  sOld.delivered = undefined
  A.store.save(OLDID)
  f = await call('c9c', OLDID, { k: 'reveal', tool: 'tu_old', index: 0 })
  yes('C9c reveal 没有 path 的旧交付物 → invalid（不是 not-found / error）', f[0].ok === false && f[0].error === 'invalid' && f[0].rid === 'c9c' && globalThis.__revealedRows.length === 1, JSON.stringify(f))
  f = await call('c9d', OLDID, { k: 'reveal', tool: 'tu_old', index: 5 })
  yes('C9d reveal 旧交付物但序号对不上 → not-found', f[0].ok === false && f[0].error === 'not-found', JSON.stringify(f))
  f = await call('c9e', 'sess_no_such', { k: 'reveal', tool: 'tu_pf', index: 0 })
  yes('C9e reveal 会话不存在 → not-found', f[0].ok === false && f[0].error === 'not-found', JSON.stringify(f))

  /* 旧交付物混合入参（中间项才是真实路径）：序号按原始下标走，不前移（['rel0', abs1, 'rel2'] 的第 1 项就是 abs1） */
  const MIXID = 'sess_act_mix'
  const sMix = A.store.ensureSession(MIXID, { personaId: 'general' })
  sMix.messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_mix', name: 'present_files', input: { paths: ['rel0.txt', realFile, 'rel2.txt'] } }] }
  ]
  sMix.delivered = undefined
  A.store.save(MIXID)
  f = await call('c9f', MIXID, { k: 'reveal', tool: 'tu_mix', index: 1 })
  yes(
    'C9f 旧交付物混合入参：index 1 就是第 1 项（不因第 0 项不可用而前移），真的是它才交给 showItemInFolder',
    f[0].ok === true && f[0].data.index === 1 && globalThis.__revealedRows.length === 2 && globalThis.__revealedRows[1] === realFile,
    JSON.stringify([f, globalThis.__revealedRows])
  )
  f = await call('c9g', MIXID, { k: 'reveal', tool: 'tu_mix', index: 0 })
  yes(
    'C9g 同一次交付里第 0 项是不可用相对路径 → invalid（不挪到第 1 项）',
    f[0].ok === false && f[0].error === 'invalid' && globalThis.__revealedRows.length === 2,
    JSON.stringify(f)
  )

  globalThis.__chatRuntime = null
  f = await call('c10', SID, { k: 'stop-subagent', id: 'tu_bg1' })
  yes('C10 运行时未就绪 → error + 可读 message', f[0].ok === false && f[0].error === 'error' && typeof f[0].message === 'string', JSON.stringify(f))
  f = await call('c11', '', { k: 'stop-subagent', id: 'tu_bg1' })
  yes('C11 缺 sid → invalid', f[0].ok === false && f[0].error === 'invalid')
  f = await call('c12', SID, { k: 'nope' })
  yes('C12 不认识的动作 → bad-action（错误码不扩展）', f[0].ok === false && f[0].error === 'bad-action' && f[0].rid === 'c12', JSON.stringify(f))

  /* ── AD. adapter 接线（会话快照补发 / 变化广播 / 去重 / 停止后不发） ─────── */
  const AB = await esbuildBuild(
    [
      `export * as ad from ${JSON.stringify(path.join(WEB, 'adapter.ts'))}`,
      `export * as bus from ${JSON.stringify(path.join(SVC, 'chat-bus.ts'))}`,
      `export * as st from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as cs from ${JSON.stringify(path.join(SVC, 'chat-state.ts'))}`
    ].join('\n'),
    breakPlugin()
  )
  const ASID = 'sess_bg_ad'
  const sa = AB.st.ensureSession(ASID, { personaId: 'general' })
  sa.messages = [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_ad1', name: 'run_subagent', input: { agent: 'General', description: '写文档', prompt: 'x' } }]
    }
  ]
  sa.background = { tu_ad1: 'running' }
  AB.st.save(ASID)
  AB.cs.backgroundSubagents.set('tu_ad1', {
    sessionId: ASID,
    subagentId: 'sub_ad',
    controller: new AbortController(),
    silent: false,
    stoppedByUser: false,
    group: 'gad'
  })
  const adapter = new AB.ad.PhoneAdapter('web', { deskId: 'desk_bg', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })
  const mkConn = () => {
    const frames = []
    const conn = {
      via: 'lan',
      remote: 'test',
      auth: { kind: 'resume', id: 'dev_bg' },
      device: 'dev_bg',
      visible: true,
      viewing: undefined,
      send: (x) => frames.push(x),
      close() {}
    }
    const h = adapter.attach(conn)
    return { conn, frames, h }
  }
  const bgOf = (fr) => fr.filter((x) => x.t === 'plus_chat_bg')

  const c1 = mkConn()
  const c2 = mkConn()
  c1.h.onFrame({ t: 'history', sid: ASID })
  await sleep(10)
  yes(
    'AD1 打开会话（最新一页）补发 plus_chat_bg 快照，只发给这台连接',
    bgOf(c1.frames).length === 1 && bgOf(c1.frames)[0].sid === ASID && bgOf(c1.frames)[0].list.length === 1 && bgOf(c1.frames)[0].list[0].id === 'tu_ad1' && bgOf(c1.frames)[0].list[0].running === true && bgOf(c2.frames).length === 0,
    JSON.stringify(c1.frames.map((x) => x.t))
  )

  c1.frames.length = 0
  c2.frames.length = 0
  AB.bus.publishBackgroundChanged(ASID)
  yes(
    'AD2 快照没变时 publishBackgroundChanged 不广播（指纹去重）',
    bgOf(c1.frames).length === 0 && bgOf(c2.frames).length === 0,
    `${c1.frames.length}/${c2.frames.length}`
  )

  AB.bus.publishChatEvent({
    turnId: '',
    sessionId: ASID,
    event: { type: 'tool_call', id: 'st1', name: 'run_command', args: { command: 'pnpm test' }, bg: true, parent: 'tu_ad1' }
  })
  const st1 = bgOf(c1.frames)
  yes(
    'AD3 后台工具事件（bg + parent）→ 广播新快照，step = 命令；在看与没在看的连接都收到',
    st1.length === 1 && bgOf(c2.frames).length === 1 && st1[0].sid === ASID && st1[0].list[0].step === 'pnpm test',
    JSON.stringify([c1.frames, c2.frames])
  )

  c1.frames.length = 0
  c2.frames.length = 0
  AB.cs.backgroundSubagents.delete('tu_ad1')
  sa.background = { tu_ad1: 'ok' }
  AB.bus.publishBackgroundChanged(ASID)
  const st2 = bgOf(c1.frames)
  yes(
    'AD4 任务结束（publishBackgroundChanged）→ 广播 running:false、无 step 的快照',
    st2.length === 1 && st2[0].list[0].running === false && !('step' in st2[0].list[0]) && bgOf(c2.frames).length === 1,
    JSON.stringify(st2)
  )

  c1.frames.length = 0
  await adapter.stop()
  AB.bus.publishBackgroundChanged(ASID)
  AB.bus.publishChatEvent({
    turnId: '',
    sessionId: ASID,
    event: { type: 'tool_call', id: 'st2', name: 'read_file', args: { path: 'a.ts' }, bg: true, parent: 'tu_ad1' }
  })
  await sleep(10)
  yes('AD5 stop() 后不再发 plus_chat_bg（已取消订阅、连接已关）', bgOf(c1.frames).length === 0, `frames=${c1.frames.length}`)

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
