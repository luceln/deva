/**
 * 判据：`tool_result` 事件带 `reqproposal`（流式铸卡），且子轮不带、不产卡时键不存在。
 *
 * 三层：
 *  1. **单元**（主）：esbuild 把 `agent-loop.ts` 打成一个包，直接调用导出的纯函数
 *     `toolResultEvent`，断言三种输入的输出形状。这是本判据的真正依据——不依赖模型是否配合。
 *  2. **静态结构**：`shared` 的事件成员有该字段；`runGatedTool` 的 emit 走的是那个纯函数
 *     （而不是又手写了一遍载荷，那会绕开单元断言）。
 *  3. **真机**（可选）：连 CDP 抓流事件交叉核对。跑不出来报 SKIP，不算 FAIL。
 */
const fs = require('fs')
const path = require('path')
const os = require('os')

const ROOT = path.resolve(__dirname, '../..')
const SRC = path.join(ROOT, 'apps/desktop/src')
const QA = __dirname
let pass = 0
let fail = 0
const ok = (name, cond, extra) => {
  if (cond) {
    pass++
    console.log('  PASS ' + name + (extra ? ' :: ' + extra : ''))
  } else {
    fail++
    console.log('  FAIL ' + name + (extra ? ' :: ' + extra : ''))
  }
}

const { stripComments } = require('./lib/strip-comments.cjs')

/*
 * 一律写成 `const X = stripComments(readFileSync(<带 .ts/.tsx 字面量的路径>))` 这一行式。
 * **不要**包成 `const readSrc = (rel) => …; const X = readSrc('a.ts')` —— 元判据靠「赋值行里
 * 有源码路径」来认出「这是源码变量」，包一层之后它认不出，会把整个脚本判成「不对源码做正则
 * 断言」而**静默跳过**（实测：包一层后连「把剥注释整个去掉」都不会报红）。
 */
const loop = stripComments(fs.readFileSync(path.join(SRC, 'main/services/agent-loop.ts'), 'utf8'))
const proto = stripComments(fs.readFileSync(path.join(SRC, 'shared/chat-protocol.ts'), 'utf8'))
const displaySrc = stripComments(fs.readFileSync(path.join(SRC, 'main/services/chat-display.ts'), 'utf8'))
const toolsSrc = stripComments(fs.readFileSync(path.join(SRC, 'main/services/tools.ts'), 'utf8'))

/**
 * 从 `fromNeedle` 截到**下一个** `endNeedle` 之前 —— 用于「联合类型里某个成员的全部字段」。
 * 比 `[\s\S]{0,N}` 字符窗口可靠：窗口是「N 个字符内」，成员之间隔着多长的说明注释都会变；
 * 结构边界（下一个同类成员的判别字段）与注释长短无关，也不会越过成员扫到隔壁。
 */
function memberOf(text, fromNeedle, endNeedle) {
  const a = text.indexOf(fromNeedle)
  if (a < 0) return ''
  const b = text.indexOf(endNeedle, a + fromNeedle.length)
  return text.slice(a, b < 0 ? text.length : b)
}

// ── 1. 单元：直接调纯函数 ────────────────────────────────────────────────────
function unit() {
  const esbuild = require(path.join(ROOT, 'node_modules/esbuild'))
  const outDir = path.join(QA, 'dist', 'tr')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, `export { toolResultEvent } from ${JSON.stringify(path.join(SRC, 'main/services/agent-loop'))}\n`)
  const bundle = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    // agent-loop 会 import electron（BrowserWindow 等）：用桩替掉，本判据不碰窗口。
    alias: { electron: path.join(QA, 'stub-electron.cjs') }
  })
  const bundlePath = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(bundlePath, bundle.outputFiles[0].text)
  let M
  try {
    M = require(bundlePath)
  } finally {
    try {
      fs.unlinkSync(entry)
    } catch {}
    try {
      fs.unlinkSync(bundlePath)
    } catch {}
  }

  const base = {
    id: 'tu-1',
    name: 'board_create',
    summary: '已建草稿卡',
    isError: false,
    evMeta: undefined
  }
  const seed = { kind: 'reqdraft', cardId: 'c1', seq: 1, title: 'T', columnLabel: '待澄清', sessionTitle: 'S' }

  const withSeed = M.toolResultEvent({ ...base, isSub: false, reqproposal: seed })
  ok('单元：主轮 + 有种子 → 事件带 reqproposal', 'reqproposal' in withSeed, '键=' + Object.keys(withSeed).join(','))
  ok('单元：带过去的种子就是原对象内容', withSeed.reqproposal?.kind === 'reqdraft', JSON.stringify(withSeed.reqproposal))

  const subWithSeed = M.toolResultEvent({ ...base, isSub: true, reqproposal: seed })
  ok('单元：子轮 + 有种子 → 不带 reqproposal', !('reqproposal' in subWithSeed), '键=' + Object.keys(subWithSeed).join(','))

  const noSeed = M.toolResultEvent({ ...base, isSub: false, reqproposal: undefined })
  ok(
    '单元：不产卡 → 键不存在（不是 undefined）',
    !('reqproposal' in noSeed) && !Object.values(noSeed).includes(undefined),
    '键=' + Object.keys(noSeed).join(',')
  )

  const withMeta = M.toolResultEvent({
    ...base,
    isSub: true,
    reqproposal: seed,
    evMeta: { depth: 1, agent: 'x', parent: 'p1' }
  })
  ok(
    '单元：evMeta 原样带上、且仍不带种子',
    withMeta.depth === 1 && withMeta.agent === 'x' && !('reqproposal' in withMeta),
    JSON.stringify(withMeta)
  )
}

// ── 2. 静态结构 ───────────────────────────────────────────────────────────────
ok(
  'shared 的 tool_result 事件有 reqproposal?: ReqProposalSeed',
  /reqproposal\?:\s*ReqProposalSeed/.test(memberOf(proto, "type: 'tool_result'", "type: '"))
)
ok(
  'runGatedTool 的 tool_result 走纯函数（没有再手写一遍载荷）',
  /*
   * 判据：`runGatedTool` 里通往 `emit` 的 tool_result 是 `toolResultEvent({…})`；
   * 不能出现「手写在 `emit` 内联对象里的 `type: 'tool_result'`」——那会绕开单元断言。
   * `resultParts.push({ type: 'tool_result' … })` 是模型上下文的一部分，不是流事件，不算。
   */
  /toolResultEvent\(\{/.test(loop) && !/emit\([^)]*\{\s*\n\s*type: 'tool_result'/.test(loop)
)
ok(
  '纯函数里子轮守卫与「不产卡时不留键」都在',
  /\.\.\.\(!input\.isSub && input\.reqproposal \? \{ reqproposal: input\.reqproposal \} : \{\}\)/.test(loop)
)
ok(
  'ReqProposalSeed 的 reqdecision 分支含 conclusion / stage',
  (() => {
    const m = memberOf(proto, "kind: 'reqdecision'", "kind: '")
    return /conclusion:\s*string/.test(m) && /stage:\s*'semantic'\s*\|\s*'scope'\s*\|\s*'detail'/.test(m)
  })()
)
ok(
  'chat-display 的 D 卡优先读 seed、缺则回落入参',
  /conclusion:\s*seed\.conclusion \|\| str\(a\.conclusion\)/.test(displaySrc)
)
ok(
  'tools.ts 的 seedForDecision 调用传了结论与 stage',
  /*
   * 断言口径：`seedForDecision(r.card.id, { … })` 这个入参对象里**必须有** `conclusion` 与
   * `stage` 两个字段，中间/后面允许任意别的字段。
   *
   * 走过的两次弯路：
   *   · 最初写死 `{ conclusion, stage }` —— 产品补了必有字段 `reason` 后一直红；
   *   · 改成锁尾的 `{ conclusion, (reason, )?stage }` —— 否决留痕那批又给种子加了
   *     `...(last ? { decisionId: last.id } : {})`，`stage` 后面不再是 `}`，再次假红。
   *   两次都是「把不该锁的东西锁死」，产品没错。
   *
   *   · 第三次（给 D 卡补「将取代」快照）：`seedForDecision` 的入参对象被写成多行，
   *     「只取本行」立刻假红——因为断言量的是**排版**，不是行为。
   *
   * 所以口径改成：从调用点起取到**配对的那个 `}`**，中间换行、加字段都不影响；
   * 只查「这两个字段在不在入参对象里」。它不是空断言：把 `conclusion` 或 `stage`
   * 从调用里拿掉就会红（见本轮反向验证）。
   */
  (() => {
    const at = toolsSrc.indexOf('seedForDecision(r.card.id')
    if (at < 0) return false
    const start = toolsSrc.indexOf('{', at)
    if (start < 0) return false
    let depth = 0
    let end = -1
    for (let i = start; i < toolsSrc.length; i++) {
      const ch = toolsSrc[i]
      if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) {
        end = i
        break
      }
    }
    if (end < 0) return false
    const args = toolsSrc.slice(start + 1, end)
    return /\bconclusion\b\s*[,:}]/.test(args) && /\bstage\b\s*[,:}]/.test(args)
  })()
)

// ── 3. 真机（可选）──────────────────────────────────────────────────────────
const PORT = Number(process.env.P || 9500)

async function live() {
  let list
  try {
    list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  } catch {
    return 'SKIP（无实例）'
  }
  const main = list.find((t) => t.type === 'page' && (t.url.includes('5173') || t.url.includes('out/renderer')))
  if (!main) return 'SKIP（无页面）'

  const ws = new WebSocket(main.webSocketDebuggerUrl)
  await new Promise((r) => ws.addEventListener('open', r))
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  })
  const send = (m, p = {}) =>
    new Promise((res) => {
      const i = ++id
      pending.set(i, res)
      ws.send(JSON.stringify({ id: i, method: m, params: p }))
    })
  const ev = async (x) => {
    const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })
    if (r.result?.exceptionDetails)
      return { __err: String(r.result.exceptionDetails.exception?.description || '').slice(0, 400) }
    return r.result?.result?.value
  }
  await send('Runtime.enable')

  /*
   * 真机只做**交叉核对**：抓一条真实的 `tool_result`（不必是 board_create —— 那依赖模型配合），
   * 断言「产卡的工具带 reqproposal、不产卡的不带」。
   *
   * 产卡那侧用 `board_move`：它只要卡存在就必然产 F 卡种子，比 `board_create` 好命中
   * （后者还要过 `project` 解析）。卡用现成的一张，先取它当前列。
   */
  const cards = JSON.parse(await ev(`(async()=>JSON.stringify(await window.deva.board.list()))()`))
  const card = cards.find((c) => !c.draft && c.columnIndex === undefined && c.column !== 'building')
  if (!card) {
    ws.close()
    return 'SKIP（没有可推进的卡）'
  }
  const model = await ev(
    `(async()=>{const cfg=await window.deva.config.get();const p=(cfg.models.providers||[]).find(x=>x.enabled);if(!p)return null;return{adapter:p.adapter,providerId:p.id,baseURL:p.apiHost||'',model:(p.models||[])[0]?.id}})()`
  )
  if (!model) {
    ws.close()
    return 'SKIP（无可用模型）'
  }
  const sid = 'qa-reqprop-' + Date.now()
  await ev(
    `(async()=>window.deva.chat.createSession({sessionId:${JSON.stringify(sid)},workspaceRoot:null,seed:{kind:'none'}}))()`
  )
  await ev(
    `(()=>{window.__tr=[];if(window.__trooff)window.__trooff();window.__trooff=window.deva.chat.onEvent(p=>{if(p.event?.type==='tool_result')window.__tr.push({name:p.event.name,has:Object.prototype.hasOwnProperty.call(p.event,'reqproposal'),kind:p.event.reqproposal?.kind})})})()`
  )
  const text = '调用 board_move 把卡 id="' + card.id + '" 从 ' + card.column + ' 推到下一列。只调这一个工具。'
  const sendExpr =
    '(async()=>{try{await window.deva.chat.send({sessionId:' +
    JSON.stringify(sid) +
    ',text:' +
    JSON.stringify(text) +
    ',model:' +
    JSON.stringify(model) +
    ",workspaceRoot:null});return 'sent'}catch(e){return 'ERR '+e}})()"
  await ev(sendExpr)
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 3000))
    const hit = await ev(`window.__tr.some(x=>x.name==='board_move')`)
    if (hit) break
  }
  const rows = JSON.parse((await ev(`JSON.stringify(window.__tr)`)) || '[]')
  ws.close()
  const moved = rows.find((x) => x.name === 'board_move')
  if (!moved) return 'SKIP（模型没调 board_move，见下面的单元断言）'
  ok('真机：board_move 的 tool_result 带 reqproposal', moved.has === true, JSON.stringify(moved))
  ok('真机：该 reqproposal.kind 是 reqadvance', moved.kind === 'reqadvance', JSON.stringify(moved.kind))
  const other = rows.find((x) => x.name !== 'board_move')
  if (other) ok('真机：不产卡的工具结果里没有该键', other.has === false, JSON.stringify(other))
  return 'LIVE'
}

// ── 跑 ───────────────────────────────────────────────────────────────────────
unit()
live()
  .then((mode) => {
    console.log(`\n  真机部分: ${mode}`)
    console.log(`\n===== PASS ${pass} / FAIL ${fail} =====`)
    process.exit(fail > 0 ? 1 : 0)
  })
  .catch((e) => {
    console.log('真机部分崩了：', e && e.message)
    console.log(`\n===== PASS ${pass} / FAIL ${fail} =====`)
    process.exit(fail > 0 ? 1 : 0)
  })