#!/usr/bin/env node
/**
 * `launchCloseoutConversation`（「结项」按钮 → 结项对话）——判据。
 *
 * ## 它只管一件事：把用户送到「这张卡的结项对话」
 *
 * 它**不产候选、不写板**（产候选由会话内 AI 调 `board_propose_closeout`）。所以这里要守的是
 * 「把用户正确地带到哪去」，以及「带不过去时如实报拒绝理由」。几个静默坏法：
 *
 *  - 有来源会话却新开了一个 → 用户在一个空白对话里，看不到这张卡的历史（审计面丢了）；
 *  - 无会话时没建会话 / 建了但没落盘 → 界面切过去是空的，或重启就没了；
 *  - 已结项 / 回收站 / 非 building 的卡也能发起 → 打开一个点了也结不了的对话；
 *  - 没有模型时硬建会话 → 建了也跑不起来，用户对着一个永远转圈的对话。
 *
 * ## 断言（每态一条，reason 逐字比，不能靠「都是 ok:false」凑数）
 *
 *   A. 有会话且还在 → `{ok:true, sessionId:原, created:false}`（复用，不新建）
 *   B. 无会话 + 有模型 → `{ok:true, sessionId:新, created:true}`，标题「结项 #N 标题」，
 *      新建会话**已落盘**（data/chats/<id>.json 存在），model 取解析出的引用
 *   C. 来源会话已被删（sessionId 指向不存在的会话）→ 等同无会话，新建（created:true）
 *   D. 卡不存在 / 已结项 / 回收站 / 非 building → `{ok:false, reason}`（四种 reason 各自对）
 *   E. 无会话 + 无模型 → `{ok:false, reason:'no-model'}`（不做半成品会话）
 *
 * ## 反向验证
 *
 *  - 把「有会话 → 复用」分支的 `return { ok: true, sessionId: sid, created: false }` 改成
 *    走新建分支 → A 的 created 变 true、sessionId 变 → A 红；
 *  - 把 `cardRejectReason` 里 `card.column !== 'building'` 那半段删掉 → D 的 not-building 红；
 *  - 把无模型分支 `if (!resolved) return {ok:false,reason:'no-model'...}` 删掉 →
 *    E 会因为建了会话而不再返回 no-model（甚至会崩，因无 config）→ E 红。
 *
 * 用法：node .deva/qa/check-closeout-launch.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

const NOW = 1700000000000
const CFG = { models: { activeModelId: 'm1:gpt', providers: [{ id: 'm1', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://127.0.0.1:9/v1', enabled: true, models: [{ id: 'gpt', enabled: true }] }] } }
const boardPath = () => path.join(process.env.DEVA_HOME, 'board.json')

function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout-launch')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, [
    `export * as launch from ${JSON.stringify(path.join(SVC, 'board-closeout-launch.ts'))}`,
    `export * as chat from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`
  ].join('\n'))
  const b = esbuild.buildSync({
    entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node20',
    logLevel: 'silent', alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const m = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return m
}

const mkCard = (o) => ({
  id: o.id, seq: o.seq ?? 1, title: o.title ?? 'QA 结项卡', kind: 'req', column: o.column ?? 'building',
  projectId: 'p1', draft: false, createdAt: NOW, updatedAt: NOW, enteredColumnAt: NOW,
  comments: [], decisions: [], commits: [], verifications: [], milestones: [], claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...(o.sessionId ? { sessionId: o.sessionId } : {}),
  ...(o.closedAt ? { closedAt: o.closedAt } : {}),
  ...(o.discardedAt ? { discardedAt: o.discardedAt } : {})
})

function writeHome(cards, config) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(boardPath(), JSON.stringify({
    version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)),
    projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards
  }, null, 2))
  if (config) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(config, null, 2))
}

function run(api, scen) {
  const launch = api.launch.launchCloseoutConversation
  if (typeof launch !== 'function') throw new Error('launchCloseoutConversation 未导出')

  if (scen === 'with-session') {
    writeHome([mkCard({ id: 'card-1', seq: 3, title: '复用会话卡', sessionId: 'sess-exist' })], CFG)
    api.chat.ensureSession('sess-exist', { model: 'm1:gpt' })
    const r = launch('card-1')
    eq('A1 有会话 + 有可用模型 → ok:true', r.ok, true)
    eq('A2 复用原会话（sessionId 不变、created=false）', { sessionId: r.sessionId, created: r.created }, { sessionId: 'sess-exist', created: false })
    return
  }

  if (scen === 'session-no-model') {
    /*
     * 有来源会话，但会话模型为空、全局默认也空、无 provider 可扫 → **不发空壳通知**，直接 no-model。
     * 旧写法在这里返回 `{ok:true, sessionId}` 并给 `providerId:''` 的空壳起一轮，用户看到的是
     * 「暂时打不开结项对话，请稍后重试」（前端 `closeoutUnavailable`），**永远看不到**该去选模型。
     */
    writeHome([mkCard({ id: 'card-1', seq: 3, title: '复用会话卡', sessionId: 'sess-exist' })])
    api.chat.ensureSession('sess-exist', {})
    const before = (api.chat.getSession('sess-exist').messages ?? []).length
    const r = launch('card-1')
    eq('A0a 有会话但无模型 → reason=no-model（不发空壳）', { ok: r.ok, reason: r.reason }, { ok: false, reason: 'no-model' })
    const after = api.chat.getSession('sess-exist').messages ?? []
    eq('A0b 没往会话里塞 NOTIFY（不发注定失败的通知）', after.length, before)
    return
  }

  if (scen === 'new-session') {
    writeHome([mkCard({ id: 'card-1', seq: 5, title: '登录改版' })], CFG)
    const r = launch('card-1')
    eq('B1 无会话 → ok:true created=true', { ok: r.ok, created: r.created }, { ok: true, created: true })
    eq('B2 新 sessionId 不是空、不是 card 的旧值', typeof r.sessionId === 'string' && r.sessionId.length > 0, true)
    const s = api.chat.getSession(r.sessionId)
    eq('B3 新会话已存在（getSession 取得到）', !!s, true)
    eq('B4 标题「结项 #5 登录改版」', s?.title, '结项 #5 登录改版')
    eq('B5 model 取解析出的引用 m1:gpt', s?.model, 'm1:gpt')
    /* 落盘：data/chats/<id>.json 真存在（ensureSession 建档 + saveProject 落盘）。 */
    const f = path.join(process.env.DEVA_HOME, 'data', 'chats', r.sessionId + '.json')
    eq('B6 新会话已落盘（chats/<id>.json 存在）', fs.existsSync(f), true)
    return
  }

  if (scen === 'deleted-session') {
    /* 卡指向一个不存在的会话（来源会话被删）→ 等同无会话 → 新建。 */
    writeHome([mkCard({ id: 'card-1', seq: 2, title: '来源被删', sessionId: 'sess-gone' })], CFG)
    const r = launch('card-1')
    eq('C1 来源会话已删 → created=true（不把用户送进死会话）', { ok: r.ok, created: r.created }, { ok: true, created: true })
    eq('C2 新会话 id ≠ 已删的那个', r.sessionId !== 'sess-gone', true)
    return
  }

  if (scen === 'reject') {
    writeHome([
      mkCard({ id: 'closed', seq: 1, closedAt: NOW }),
      mkCard({ id: 'trashed', seq: 2, discardedAt: NOW }),
      mkCard({ id: 'clarify', seq: 3, column: 'clarify' })
    ], CFG)
    const rc = launch('closed'); const rt = launch('trashed'); const rq = launch('clarify'); const rn = launch('nope')
    eq('D1 已结项 → reason=closed', { ok: rc.ok, reason: rc.reason }, { ok: false, reason: 'closed' })
    eq('D2 回收站 → reason=discarded', { ok: rt.ok, reason: rt.reason }, { ok: false, reason: 'discarded' })
    eq('D3 非 building → reason=not-building', { ok: rq.ok, reason: rq.reason }, { ok: false, reason: 'not-building' })
    eq('D4 卡不存在 → reason=not-found', { ok: rn.ok, reason: rn.reason }, { ok: false, reason: 'not-found' })
    /* 拒绝时不许建会话：data/chats 下不该凭空多出文件（除 0 以外）。 */
    const chats = fs.readdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats')).filter((f) => f.endsWith('.json'))
    eq('D5 四道拒绝都没建会话（chats 下无新文件）', chats.length, 0)
    return
  }

  if (scen === 'no-model') {
    /* 无 config.json（= 没有默认模型），卡无来源会话 → 不该硬建会话。 */
    writeHome([mkCard({ id: 'card-1', seq: 1, title: '无模型' })])
    const r = launch('card-1')
    eq('E1 无会话 + 无模型 → reason=no-model', { ok: r.ok, reason: r.reason }, { ok: false, reason: 'no-model' })
    const chats = fs.readdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats')).filter((f) => f.endsWith('.json'))
    eq('E2 无模型不建半成品会话', chats.length, 0)
    return
  }

  /*
   * ── C 步（结项侧兜底）：`activeModelId` 被清空后还能不能用 ──────────────────
   *
   * 根因：`resolveDefaultModel()` 只读 `config.models.activeModelId`，解析不到就返回 null、
   * **从不扫 provider 列表**。用户删掉 provider 时那个字段会被清成 null，于是即便还配着
   * 别的可用模型，也会被报成「没有可用模型」。这里逐条守住兜底与「不发空壳通知」。
   */
  if (scen === 'scan-fallback') {
    /* 状态：activeModelId 悬空（provider 已被删），但还配着一个可用 provider。 */
    const cfg = {
      models: {
        activeModelId: 'gone:whatever',
        providers: [
          { id: 'goneed', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://x', enabled: false, models: [{ id: 'x', enabled: true }] },
          { id: 'm2', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://127.0.0.1:9/v1', enabled: true, models: [{ id: 'first', enabled: true }, { id: 'second', enabled: true }] }
        ]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 9, title: '扫描兜底' })], cfg)
    const r = launch('card-1')
    eq('F1 默认模型悬空 + 有可用 provider → 仍成功', { ok: r.ok, created: r.created }, { ok: true, created: true })
    const s = r.ok ? api.chat.getSession(r.sessionId) : null
    eq('F2 会话模型 = 扫到的第一个可用（m2:first）', s?.model, 'm2:first')
    eq('F3 新建会话已落盘', r.ok ? fs.existsSync(path.join(process.env.DEVA_HOME, 'data', 'chats', r.sessionId + '.json')) : false, true)
    return
  }

  if (scen === 'scan-fallback-with-session') {
    /* 有来源会话，但会话里存的模型已失效；activeModelId 也悬空 → 必须走扫描兜底而不是报 no-model。 */
    const cfg = {
      models: {
        activeModelId: 'gone:whatever',
        providers: [{ id: 'm3', adapter: 'anthropic', kind: 'official', purpose: 'llm', apiHost: 'http://127.0.0.1:9', enabled: true, models: [{ id: 'c1', enabled: true }] }]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 4, title: '会话模型失效', sessionId: 'sess-stale' })], cfg)
    const sess = api.chat.ensureSession('sess-stale', { model: 'deletedmodel:xx' })
    void sess
    const r = launch('card-1')
    eq('F4 会话模型失效 + 默认悬空 → 走兜底仍 ok', { ok: r.ok, created: r.created }, { ok: true, created: false })
    eq('F5 复用原会话（不新建）', r.ok ? r.sessionId : null, 'sess-stale')
    /*
     * Bug1（核心）：起轮体检（chat-turns.ts:550）只读 `session.model`，它失效就直接抛「模型不可用」。
     * 旧写法只把扫到的模型当 enqueueNotice 的兜底传参、**没写回 session.model** → 扫描明明找到 m3:c1，
     * 真起轮却立刻抛错，C 步兜底等于白做。这里钉住「launch 后 session.model 已被写成扫到的可用模型」。
     */
    eq('F5b 会话模型失效时 launch 把可用模型写回 session.model（m3:c1）', api.chat.getSession('sess-stale')?.model, 'm3:c1')
    /* 证明真起了一轮（NOTIFY 已进历史）——写回后体检放行、走到投递，而不是被拦在轮前。 */
    const hist = api.chat.getSession('sess-stale')?.messages ?? []
    eq('F5c launch 后真起了一轮（历史里有 NOTIFY 消息）', hist.some((m) => typeof m.content === 'string' && m.content.includes('⟦deva:notify⟧')), true)
    return
  }

  if (scen === 'no-model-no-shell') {
    /*
     * 全失效：有来源会话、会话模型悬空、activeModelId 悬空、provider 全停用 →
     * 必须 `{ok:false, reason:'no-model'}`，且**不发一条注定失败的（空壳）通知**。
     */
    const cfg = {
      models: {
        activeModelId: 'gone:whatever',
        providers: [{ id: 'off', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://x', enabled: false, models: [{ id: 'a', enabled: true }] }]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 7, title: '全失效', sessionId: 'sess-hollow' })], cfg)
    api.chat.ensureSession('sess-hollow', { model: 'deletedmodel:xx' })
    const before = (api.chat.getSession('sess-hollow').messages ?? []).length
    const r = launch('card-1')
    eq('G1 全失效 → reason=no-model', { ok: r.ok, reason: r.reason }, { ok: false, reason: 'no-model' })
    /* 空壳的判据：会话里没有多出通知消息（旧写法会 push 一条 NOTIFY 并起一轮）。 */
    const after = api.chat.getSession('sess-hollow').messages ?? []
    eq('G2 不发空壳通知（会话历史没多出 NOTIFY）', after.length, before)
    eq('G3 历史里没有 notify 标记', after.some((m) => typeof m.content === 'string' && m.content.includes('⟦deva:notify⟧')), false)
    return
  }

  if (scen === 'scan-order') {
    /* 扫描口径：按 providers 数组顺序取第一个 **已启用** provider 下第一个 **已启用** 模型。 */
    const cfg = {
      models: {
        providers: [
          { id: 'p-off', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://x', enabled: false, models: [{ id: 'a', enabled: true }] },
          { id: 'p-on', adapter: 'openai', kind: 'official', purpose: 'llm', apiHost: 'http://y', enabled: true, models: [{ id: 'disabled', enabled: false }, { id: 'ok', enabled: true }] }
        ]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 11, title: '顺序' })], cfg)
    const r = launch('card-1')
    eq(
      'F6 跳过停用的 provider 与停用的模型，取 p-on:ok',
      r.ok ? api.chat.getSession(r.sessionId)?.model : null,
      'p-on:ok'
    )
    return
  }

  if (scen === 'purpose-skip') {
    /*
     * 回归本轮真缺陷：**判用途看 `purpose`，不是 `kind`**。
     *
     * 真实产品里 provider 的 `kind` 只有 `custom` / `official`（来源），`purpose` 才是用途
     * （`llm` / `image` / `stt` / `decision`…）。旧代码用 `kind !== 'llm'` 判对话用途，于是每个
     * 真实 provider（kind=custom/official）都被跳过、扫描恒为空——就是这个场景要钉住的。
     *
     * 卡无来源会话 + activeModelId=null，唯一一个 provider：enabled、kind='official'、purpose='llm'、
     * 其下 1 个 enabled 模型 → 必须扫到它、建会话成功。旧代码（kind 判据）会跳过 → no-model。
     */
    const cfg = {
      models: {
        activeModelId: null,
        providers: [
          {
            id: 'real',
            kind: 'official', // 来源，不是用途
            purpose: 'llm', // 用途＝对话
            adapter: 'openai',
            apiHost: 'http://127.0.0.1:9/v1',
            enabled: true,
            models: [{ id: 'gpt-x', enabled: true }]
          }
        ]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 13, title: '真实 provider（kind=official）' })], cfg)
    const r = launch('card-1')
    eq('F7 kind=official+purpose=llm 的真 provider 能被扫到 → ok', { ok: r.ok, created: r.created }, { ok: true, created: true })
    eq('F8 会话 model = real:gpt-x', r.ok ? api.chat.getSession(r.sessionId)?.model : null, 'real:gpt-x')
    return
  }

  if (scen === 'non-llm-purpose') {
    /* 反：provider 全是非 llm 用途（image / stt / decision 等）→ 一律跳过、返回 no-model。 */
    const cfg = {
      models: {
        activeModelId: null,
        providers: [
          { id: 'img', kind: 'custom', purpose: 'image', adapter: 'openai', apiHost: 'http://x', enabled: true, models: [{ id: 'dalle', enabled: true }] },
          { id: 'asr', kind: 'custom', purpose: 'stt', adapter: 'openai', apiHost: 'http://y', enabled: true, models: [{ id: 'whisper', enabled: true }] },
          { id: 'dec', kind: 'custom', purpose: 'decision', adapter: 'openai', apiHost: 'http://z', enabled: true, models: [{ id: 'cls', enabled: true }] }
        ]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 14, title: '只有非对话用途' })], cfg)
    const r = launch('card-1')
    eq('F9 只有 image/stt/decision 用途 → reason=no-model', { ok: r.ok, reason: r.reason }, { ok: false, reason: 'no-model' })
    const chats = fs.readdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats')).filter((f) => f.endsWith('.json'))
    eq('F10 非对话用途不建会半成品会话', chats.length, 0)
    return
  }

  if (scen === 'non-llm-then-llm') {
    /* 顺序：非 llm 用途的 provider 排在前面也得被跳过，取后面那个 purpose=llm 的。 */
    const cfg = {
      models: {
        activeModelId: null,
        providers: [
          { id: 'img', kind: 'custom', purpose: 'image', adapter: 'openai', apiHost: 'http://x', enabled: true, models: [{ id: 'dalle', enabled: true }] },
          { id: 'talk', kind: 'official', purpose: 'llm', adapter: 'anthropic', apiHost: 'http://y', enabled: true, models: [{ id: 'claude', enabled: true }] }
        ]
      }
    }
    writeHome([mkCard({ id: 'card-1', seq: 15, title: '非对话在前' })], cfg)
    const r = launch('card-1')
    eq('F11 跳过前面的 image provider，取后面的 talk:claude', r.ok ? api.chat.getSession(r.sessionId)?.model : null, 'talk:claude')
    return
  }

  throw new Error('未知场景：' + scen)
}

const SCENARIOS = [
  'with-session',
  'session-no-model',
  'new-session',
  'deleted-session',
  'reject',
  'no-model',
  /* C 步（结项侧兜底）四条 */
  'scan-fallback',
  'scan-fallback-with-session',
  'no-model-no-shell',
  'scan-order',
  /* 本轮真缺陷（kind→purpose）回归 */
  'purpose-skip',
  'non-llm-purpose',
  'non-llm-then-llm'
]

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-col-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env, DEVA_HOME: home, TEST_HOME: home,
      TEST_APPDATA: path.join(root, 'app'), TEST_TMP: root,
      USERPROFILE: path.join(root, 'up'), HOME: path.join(root, 'up'), APPDATA: path.join(root, 'app')
    }
    for (const k of ['TEST_APPDATA', 'USERPROFILE', 'APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8', timeout: 60000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const passes = out.split('\n').filter((l) => l.startsWith('  PASS ')).length
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    pass += passes
    fail += fails
    const crashed = child.status !== 0 && fails === 0
    if (crashed) fail += 1
    rows.push({ scen, code: child.status, passes, fails, crashed })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  console.log('\n-- 逐场景汇总 --')
  for (const r of rows)
    console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(15)} pass=${r.passes} fail=${r.fails} exit=${r.code}${r.crashed ? ' ← 子进程崩了却没打 FAIL 行' : ''}`)
  const failedScen = rows.filter((r) => r.code !== 0 || r.fails > 0).length
  console.log(`\n  共 ${rows.length} 个场景，${failedScen} 个失败`)
  console.log(`\n===== 小结: PASS ${pass} / FAIL ${fail} =====`)
  if (pass === 0 && fail === 0) { console.log('  !! 一条断言都没执行。'); process.exit(1) }
  process.exit(fail > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  /*
   * 单独跑某场景时也要自备临时 home（`runAll` 会给，但直接跑 `--scenario=` 不会）。
   * 原来的写法在这里 `path.join(undefined, …)` 崩掉，表现为「with-session 场景失败」而非断言失败。
   */
  if (!process.env.DEVA_HOME) {
    const root = path.join(os.tmpdir(), `deva-col-solo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(path.join(root, 'app'), { recursive: true })
    fs.mkdirSync(path.join(root, 'up'), { recursive: true })
    process.env.DEVA_HOME = home
    process.env.TEST_HOME = home
    process.env.TEST_APPDATA = path.join(root, 'app')
    process.env.TEST_TMP = root
    process.env.USERPROFILE = path.join(root, 'up')
    process.env.HOME = path.join(root, 'up')
    process.env.APPDATA = path.join(root, 'app')
  }
  /* 场景函数同步返回；显式 exit 防止背景 runTurn 的网络请求把事件循环挂住。 */
  try {
    run(bundle(), MODE.slice('--scenario='.length))
    process.exit(fail > 0 ? 1 : 0)
  } catch (e) {
    console.error('场景崩了：', e && e.stack ? e.stack : e)
    process.exit(1)
  }
} else {
  runAll()
}
