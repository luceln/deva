#!/usr/bin/env node
/**
 * 结项候选 AI 判据（M1）。
 *
 * 四类断言（各自独立子进程 + 独立 DEVA_HOME，board-store 懒加载不跨进程复用）：
 *  1. `parse`   —— 解析层纯函数单测：坏 JSON→parse-failed(null)、编造 ref 被丢、manual 被丢、
 *                  `[一级]` 标记被丢、reply 缺省补 false、stable1/improve1 同句去重、每组截断到 5。
 *  2. `input`   —— 输入白名单：卡评论 authorName（哨兵 __AUTH_CARD__）与提交评论 author（哨兵 __AUTH_COMMIT__）
 *                  都出现在输出里（防取错字段静默 undefined）；里程碑标题一个都不出现；层级标记正确、uuid 不出现。
 *  3. `normal`  —— 正常卡 + mock 模型服务（本地 HTTP SSE）：拿到四组非空，且各条出处能过校验。
 *  4. `no-model`—— 不配模型：返 {ok:false, reason:'no-model'}。
 *
 * 用法：node .deva/qa/check-closeout-ai.cjs
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''

let pass = 0
let fail = 0
const ok = (n, d) => { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
const eq = (l, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? ok(l, A) : bad(l, `实际=${A} 期望=${E}`) }

/** 合成入口：一次 bundle 拿到 input / parse / ai / board-store 全套（同一份模块实例）。 */
function bundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'closeout')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `closeout-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as input from ${JSON.stringify(path.join(SVC, 'board-closeout-input.ts'))}`,
      `export * as parse from ${JSON.stringify(path.join(SVC, 'board-closeout-parse.ts'))}`,
      `export * as ai from ${JSON.stringify(path.join(SVC, 'board-closeout-ai.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`
    ].join('\n')
  )
  const b = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'silent',
    alias: { electron: STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(out, b.outputFiles[0].text)
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  const mod = require(out)
  try { fs.unlinkSync(out) } catch { /* ignore */ }
  return mod
}

/* ── 构造卡（同 probe/check-board-move-gate 的可被 normalizeCard 接受的形状） ── */
const NOW = 1700000000000
function mkCard(extra = {}) {
  return {
    id: 'card-q',
    seq: 1,
    title: 'QA 结项卡',
    kind: 'req',
    column: 'building',
    projectId: 'p1',
    draft: false,
    createdAt: NOW,
    updatedAt: NOW,
    enteredColumnAt: NOW,
    comments: [],
    decisions: [],
    commits: [],
    verifications: [],
    milestones: [],
    claims: [],
    creator: { id: 'user', name: '本机用户' },
    ...extra
  }
}

function writeHome(cards, config) {
  fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(process.env.DEVA_HOME, 'board.json'),
    JSON.stringify({ version: 1, lastSeq: Math.max(0, ...cards.map((c) => c.seq)), projects: [{ id: 'p1', name: '默认项目', createdAt: 1, updatedAt: 1 }], cards }, null, 2)
  )
  if (config) fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(config, null, 2))
}

/* ───────────────────────── 场景 1：解析层单测 ───────────────────────── */
function scenarioParse(api) {
  const parse = api.parse.parseCloseoutCandidates
  const ctx = {
    decisionScopes: ['board-archive.ts'],
    commitShas: ['abcdef1'],
    commentAuthors: ['用户']
  }
  /* P1 坏 JSON → null（映射成 parse-failed）。 */
  eq('P1 坏 JSON 返 null（=parse-failed）', parse('好的，结果是：{ 不是 json }', ctx), null)
  eq('P2 缺组键返 null', parse('{"stable1":[]}', ctx), null)

  /* P3 合法基线：四组各一条，出函数。 */
  const base = parse(
    JSON.stringify({
      stable1: [{ text: '用软删不物理删', src: { kind: 'decision', ref: 'board-archive.ts' } }],
      stable2: [{ text: '按职责拆模块', src: { kind: 'commit', ref: 'abcdef1' } }],
      improve1: [{ text: '删后给恢复窗口', src: { kind: 'verify' } }],
      improve2: [{ text: '别再拍脑袋定保留期', src: { kind: 'comment', ref: '用户' } }]
    }),
    ctx
  )
  eq('P3 四组合法→各 1 条', base && [base.stable1.length, base.stable2.length, base.improve1.length, base.improve2.length], [1, 1, 1, 1])

  /* P4 编造 ref（不在输入作者集合）→ 丢该条。 */
  const p4 = parse(
    JSON.stringify({ stable1: [], stable2: [], improve1: [], improve2: [{ text: '假出处', src: { kind: 'comment', ref: '不存在的人' } }] }),
    ctx
  )
  eq('P4 编造 comment ref 被丢', p4 && p4.improve2.length, 0)

  /* P5 manual 被丢（模型禁用）。 */
  const p5 = parse(
    JSON.stringify({ stable1: [{ text: '手动条', src: { kind: 'manual' } }], stable2: [], improve1: [], improve2: [] }),
    ctx
  )
  eq('P5 kind=manual 被丢', p5 && p5.stable1.length, 0)

  /* P6 text 含 [一级] 标记 → 丢。 */
  const p6 = parse(
    JSON.stringify({ stable1: [{ text: '[一级] 用户：某句', src: { kind: 'decision', ref: 'board-archive.ts' } }], stable2: [], improve1: [], improve2: [] }),
    ctx
  )
  eq('P6 含 [一级] 标记被丢', p6 && p6.stable1.length, 0)

  /* P7 reply 缺省补 false，显式 true 保留。 */
  const p7 = parse(
    JSON.stringify({
      stable1: [],
      stable2: [],
      improve1: [],
      improve2: [
        { text: '来自一级评论', src: { kind: 'comment', ref: '用户' } },
        { text: '来自二级回复', src: { kind: 'comment', ref: '用户', reply: true } }
      ]
    }),
    ctx
  )
  eq('P7 reply 缺省补 false / 显式 true 保留', p7 && p7.improve2.map((c) => c.src.reply), [false, true])
  eq('P7b reply 是 boolean 不是 undefined', p7 && typeof p7.improve2[0].src.reply, 'boolean')

  /* P8 stable1 与 improve1 同句 → improve1 去重删掉。 */
  const p8 = parse(
    JSON.stringify({
      stable1: [{ text: '同一句', src: { kind: 'decision', ref: 'board-archive.ts' } }],
      stable2: [],
      improve1: [{ text: '同一句', src: { kind: 'verify' } }],
      improve2: []
    }),
    ctx
  )
  eq('P8 同句 stable1/improve1 去重（improve1 清空、stable1 留）', p8 && [p8.stable1.length, p8.improve1.length], [1, 0])

  /* P9 编造 commit ref（非 7 位 hex）被丢。 */
  const p9 = parse(
    JSON.stringify({ stable1: [], stable2: [{ text: '错 sha', src: { kind: 'commit', ref: 'ZZZZZZZ' } }], improve1: [], improve2: [] }),
    ctx
  )
  eq('P9 非 7 位 hex 的 commit ref 被丢', p9 && p9.stable2.length, 0)

  /* P10 每组超 5 条 → 截断到 5。 */
  const many = Array.from({ length: 8 }, (_, i) => ({ text: `条 ${i}`, src: { kind: 'verify' } }))
  const p10 = parse(JSON.stringify({ stable1: many, stable2: [], improve1: [], improve2: [] }), ctx)
  eq('P10 单组超 5 条截断到 5', p10 && p10.stable1.length, 5)
}

/* ───────────────────────── 场景 2：输入白名单 ───────────────────────── */
function scenarioInput(api) {
  const build = api.input.buildCloseoutInput
  const card = mkCard({
    title: '输入白名单卡',
    description: '正文'.repeat(10),
    decisions: [{ id: 'd1', conclusion: '用软删', rejected: '物理删', reason: '可恢复', scope: 'board-archive.ts', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }],
    commits: [
      {
        sha: 'abcdef1234567890',
        message: 'feat: 软删',
        at: NOW,
        comments: [{ id: 'cc1', author: '__AUTH_COMMIT__', body: '提交下的讨论' }]
      }
    ],
    verifications: [{ id: 'v1', title: '删后能恢复', category: 'positive', result: 'pass', command: 'test x', evidence: '全绿', createdAt: NOW }],
    comments: [
      { id: 'c1', authorId: 'u', authorName: '__AUTH_CARD__', body: '一级评论正文', createdAt: NOW, kind: 'note' },
      { id: 'c2', authorId: 'u', authorName: '用户', body: '二级回复正文', createdAt: NOW + 1, kind: 'note', parentId: 'c1' },
      { id: 'c3', authorId: 'sys', authorName: '系统', body: '系统代笔不该出现', createdAt: NOW + 2, kind: 'event' }
    ],
    milestones: [
      { id: 'm1', at: NOW, stage: 'clarify', title: '里程碑甲-澄清完成' },
      { id: 'm2', at: NOW + 1, stage: 'close', title: '里程碑乙-结项' },
      { id: 'm3', at: NOW + 2, stage: 'build', title: '里程碑丙-代码完成' }
    ]
  })
  const out = build(card, 'zh')

  /* 5b 哨兵：两套作者字段都进输入。 */
  eq('IN1 卡评论哨兵 __AUTH_CARD__ 出现在输入里', out.includes('__AUTH_CARD__'), true)
  eq('IN2 提交评论哨兵 __AUTH_COMMIT__ 出现在输入里', out.includes('__AUTH_COMMIT__'), true)

  /* 里程碑零泄漏。 */
  const leaked = card.milestones.filter((m) => out.includes(m.title)).map((m) => m.title)
  eq('IN3 里程碑标题零泄漏', leaked, [])

  /* event 类评论不进输入。 */
  eq('IN4 event 类评论不进输入', out.includes('系统代笔不该出现'), false)

  /* 层级标记：一级 / 回复 @父作者 都在，uuid 不在。 */
  eq('IN5 一级评论带 [一级] 标记', out.includes('[一级] __AUTH_CARD__'), true)
  eq('IN6 二级回复带 [回复 @父作者] 标记', out.includes('[回复 @__AUTH_CARD__]'), true)
  eq('IN7 评论 uuid 不出现（parentId 不进输入）', out.includes('c1') && out.split('\n').some((l) => l.includes('[回复 @c1')), false)
  /* 决策材料：rejected 与 reason 都要在（一等材料）。 */
  eq('IN8 决策被否方案 + 理由都在', out.includes('物理删') && out.includes('可恢复'), true)
}

/* ───────────────────────── mock 模型服务（OpenAI SSE） ───────────────────────── */
/**
 * 起一个本地 OpenAI SSE 服务。
 *
 * `delayMs`：发完最后一段正文后**先不结束**，等这么久再发 `[DONE]`。
 * 用来给 abort 判据留出「请求必然还在进行中」的窗口——没有它，请求会瞬间跑完，
 * 取消请求到达时早就结束了，判据变成「验了一个不存在的竞态」。
 *
 * `stat`：对外暴露的计数。`requests` 是「服务端真的收到了几次请求」，
 * 缓存判据必须比这个数（证明第二次没打网络），不能只看返回值。
 */
function startMockServer(replyObj, opts = {}) {
  const delayMs = opts.delayMs ?? 0
  const stat = { requests: 0, aborted: 0 }
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      stat.requests += 1
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const payload = JSON.stringify(replyObj)
        /* 分两段发正文，验证适配器能拼接多 chunk。 */
        const mid = Math.floor(payload.length / 2)
        const parts = [payload.slice(0, mid), payload.slice(mid)]
        for (const p of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`)
        const finish = () => {
          if (res.writableEnded || res.destroyed) return
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
        }
        if (delayMs > 0) setTimeout(finish, delayMs)
        else finish()
        /* 客户端中止时记一笔：证明「取消真的把连接断了」。 */
        req.on('aborted', () => { stat.aborted += 1 })
        res.on('close', () => { if (!res.writableEnded) stat.aborted += 1 })
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, stat }))
  })
}

/* ───────────────────────── 场景 3：正常卡（mock 模型） ───────────────────────── */
async function scenarioNormal(api) {
  const reply = {
    stable1: [{ text: '用软删不物理删，可恢复', src: { kind: 'decision', ref: 'board-archive.ts' } }],
    stable2: [{ text: '按职责拆模块再落功能', src: { kind: 'commit', ref: 'abcdef1' } }],
    improve1: [{ text: '删除操作都要给恢复窗口', src: { kind: 'verify' } }],
    improve2: [{ text: '保留期别拍脑袋定', src: { kind: 'comment', ref: '用户' } }]
  }
  const { server, port } = await startMockServer(reply)
  try {
    writeHome(
      [
        mkCard({
          id: 'card-normal',
          column: 'building',
          decisions: [{ id: 'd1', conclusion: '用软删', reason: '可恢复', scope: 'board-archive.ts', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }],
          commits: [{ sha: 'abcdef1234567890', message: 'feat: 软删', at: NOW }],
          verifications: [{ id: 'v1', title: '删后能恢复', category: 'positive', result: 'pass', createdAt: NOW }],
          comments: [{ id: 'c1', authorId: 'u', authorName: '用户', body: '一定别拍脑袋', createdAt: NOW, kind: 'note' }]
        })
      ],
      {
        models: {
          activeModelId: 'mock:m1',
          providers: [{ id: 'mock', adapter: 'openai', apiHost: `http://127.0.0.1:${port}/v1`, enabled: true, models: [{ id: 'm1', enabled: true }] }]
        }
      }
    )
    const r = await api.ai.suggestCloseoutCandidates('card-normal', { lang: 'zh', reqId: 'req-normal' })
    eq('NM1 正常卡 ok=true', r.ok, true)
    const g = r.ok ? r.groups : null
    eq('NM2 四组都非空', g && [g.stable1.length, g.stable2.length, g.improve1.length, g.improve2.length].every((n) => n >= 1), true)
    const s1 = g && g.stable1[0] && g.stable1[0].src
    const i2 = g && g.improve2[0] && g.improve2[0].src
    eq('NM3 stable1 出处 kind/ref/reply', s1 && [s1.kind, s1.ref, s1.reply], ['decision', 'board-archive.ts', false])
    eq('NM4 improve2 出处 kind/ref/reply', i2 && [i2.kind, i2.ref, i2.reply], ['comment', '用户', false])
    /* M2 缓存未做（M1），但这里顺带确认重复调用仍 ok（不崩）。 */
    const r2 = await api.ai.suggestCloseoutCandidates('card-normal', { lang: 'zh', reqId: 'req-normal-2' })
    eq('NM5 二次调用仍 ok', r2.ok, true)
  } finally {
    server.close()
  }
}

/* ───────────────────────── 场景 4：不配模型 ───────────────────────── */
async function scenarioNoModel(api) {
  writeHome([mkCard({ id: 'card-nomodel', column: 'building' })], { models: { providers: [] } })
  const r = await api.ai.suggestCloseoutCandidates('card-nomodel', { lang: 'zh', reqId: 'req-nm' })
  eq('NO1 无模型返 ok=false', r.ok, false)
  eq('NO2 reason=no-model', !r.ok && r.reason, 'no-model')
}

/* ───────────────────────── 场景 5：中止（abort） ───────────────────────── */
/**
 * `taskboard:closeout-cancel` 按 reqId 中止进行中的请求。
 *
 * 这条链路上「看起来没问题」的坏法有两种，都必须抓得住：
 *   · 取消请求到了主进程，但 `cancelCloseoutCandidates` 找不到 reqId（表没登记）→
 *     请求照跑，界面上一句话都没有，用户以为取消了。
 *   · 中止了但函数返回 `ok:true` 或 reason 是别的（如 unknown），界面按「成功」渲染。
 *
 * 判据因此要比三样：`reason === 'aborted'`、服务端连接**真的断了**、**缓存没有被写**。
 */
async function scenarioAbort(api) {
  const reply = {
    stable1: [{ text: '这条不该出现在缓存里', src: { kind: 'decision', ref: 'board-archive.ts' } }],
    stable2: [{ text: '二', src: { kind: 'commit', ref: 'abcdef1' } }],
    improve1: [{ text: '三', src: { kind: 'verify' } }],
    improve2: [{ text: '四', src: { kind: 'comment', ref: '用户' } }]
  }
  /* 3 秒延迟：给「发起 → 取消」留出足够窗口，避免请求已经跑完才取消。 */
  const { server, port, stat } = await startMockServer(reply, { delayMs: 3000 })
  try {
    writeHome(
      [
        mkCard({
          id: 'card-abort',
          column: 'building',
          decisions: [{ id: 'd1', conclusion: '用软删', reason: '可恢复', scope: 'board-archive.ts', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }],
          commits: [{ sha: 'abcdef1234567890', message: 'feat: 软删', at: NOW }],
          comments: [{ id: 'c1', authorId: 'u', authorName: '用户', body: '别拍脑袋', createdAt: NOW, kind: 'note' }]
        })
      ],
      {
        models: {
          activeModelId: 'mock:m1',
          providers: [{ id: 'mock', adapter: 'openai', apiHost: `http://127.0.0.1:${port}/v1`, enabled: true, models: [{ id: 'm1', enabled: true }] }]
        }
      }
    )
    const reqId = 'req-abort-1'
    /* 不等它跑完：先发起，再在请求进行中取消。 */
    const pending = api.ai.suggestCloseoutCandidates('card-abort', { lang: 'zh', reqId })
    /* 等服务端确实收到请求再取消，否则取消可能早于登记，测出来的是另一个 bug。 */
    for (let i = 0; i < 200 && stat.requests === 0; i += 1) await new Promise((r) => setTimeout(r, 10))
    eq('AB1 服务端已收到请求（否则取消测的是空跑）', stat.requests, 1)
    api.ai.cancelCloseoutCandidates(reqId)
    const r = await pending
    eq('AB2 中止后返回 ok=false', r.ok, false)
    eq('AB3 reason=aborted（不是 unknown / timeout）', !r.ok && r.reason, 'aborted')
    /* 连接断开的证据：等一会儿让服务端感知到。 */
    for (let i = 0; i < 200 && stat.aborted === 0; i += 1) await new Promise((res) => setTimeout(res, 10))
    eq('AB4 服务端看到连接被断开（不是只在本地返回）', stat.aborted > 0, true)
    /*
     * 缓存未被写：中止的请求不能留下半份候选。
     * 用第二次不带 reqId 的调用探——若缓存里有值，它会**直接命中、不再打网络**。
     */
    const before = stat.requests
    const r2 = await api.ai.suggestCloseoutCandidates('card-abort', { lang: 'zh', reqId: 'req-abort-2' })
    eq('AB5 中止后缓存未命中（第二次仍打网络）', stat.requests > before, true)
    eq('AB6 第二次正常拿到候选', r2.ok, true)
    /*
     * 取消一个不存在的 reqId：正常情况，不得抛异常（主进程会打一行 warn）。
     */
    let threw = false
    try { api.ai.cancelCloseoutCandidates('req-never-existed') } catch { threw = true }
    eq('AB7 取消不存在的 reqId 不抛异常（false=没抛）', threw, false)
  } finally {
    server.close()
  }
}

/* ───────────────────────── 场景 6：缓存指纹 ───────────────────────── */
/**
 * 进程内缓存：键 = cardId + **留痕指纹**（updatedAt|comments|decisions|commits|verifications 的条数）。
 *
 * 两个方向都要验，只验一边等于没验：
 *   · 留痕**没变** → 第二次必须命中缓存（不打网络）。命中不了就是白算，用户每次开结项页都等一遍模型。
 *   · 留痕**变了** → 第二次必须**不命中**（重算）。命中旧值就是把上一条留痕的候选配给新留痕，
 *     用户拿着过期建议结项——这是本功能最坏的失败方式，且从界面完全看不出来。
 *
 * 判据一律用**服务端收到的请求数**判断命中与否，不看返回值
 * ——返回值两边一样（都是 ok:true + 四组），看返回值永远分辨不出有没有命中缓存。
 */
async function scenarioCache(api) {
  const reply = {
    stable1: [{ text: '第一版候选', src: { kind: 'decision', ref: 'board-archive.ts' } }],
    stable2: [{ text: '二', src: { kind: 'commit', ref: 'abcdef1' } }],
    improve1: [{ text: '三', src: { kind: 'verify' } }],
    improve2: [{ text: '四', src: { kind: 'comment', ref: '用户' } }]
  }
  const { server, port, stat } = await startMockServer(reply)
  try {
    writeHome(
      [
        mkCard({
          id: 'card-cache',
          column: 'building',
          decisions: [{ id: 'd1', conclusion: '用软删', reason: '可恢复', scope: 'board-archive.ts', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: NOW }],
          commits: [{ sha: 'abcdef1234567890', message: 'feat: 软删', at: NOW }],
          comments: [{ id: 'c1', authorId: 'u', authorName: '用户', body: '别拍脑袋', createdAt: NOW, kind: 'note' }]
        })
      ],
      {
        models: {
          activeModelId: 'mock:m1',
          providers: [{ id: 'mock', adapter: 'openai', apiHost: `http://127.0.0.1:${port}/v1`, enabled: true, models: [{ id: 'm1', enabled: true }] }]
        }
      }
    )

    /* 第一次：必须打网络。 */
    const r1 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-1' })
    eq('CA1 首次 ok', r1.ok, true)
    eq('CA2 首次打了一次网络', stat.requests, 1)

    /* 第二次（留痕没变）：必须命中缓存，请求数不涨。 */
    const r2 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-2' })
    eq('CA3 留痕未变仍 ok', r2.ok, true)
    eq('CA4 留痕未变 → 命中缓存，不再打网络', stat.requests, 1)
    eq('CA5 命中缓存返回的是同一份候选', JSON.stringify(r2.groups), JSON.stringify(r1.groups))

    /* `force: true`（「重新分析」按钮）：必须绕过缓存、重新打网络。 */
    const r3 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-3', force: true })
    eq('CA6 force=true 绕过缓存（请求数 +1）', { ok: r3.ok, requests: stat.requests }, { ok: true, requests: 2 })

    /*
     * 改了留痕（加一条评论）→ 指纹变 → 必须重算。
     * 这里是「缓存最坏的失败方式」：不重算就会把上一版候选当新建议给用户。
     */
    const before = stat.requests
    const c = api.store.getCard('card-cache')
    c.comments.push({ id: 'c2', authorId: 'u', authorName: '用户', body: '新增的一条留痕', createdAt: NOW + 1, kind: 'note' })
    c.updatedAt = NOW + 1
    api.store.persist()
    const r4 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-4' })
    eq('CA7 留痕变了 → 不命中缓存，重新打网络', stat.requests, before + 1)
    eq('CA8 重算后仍 ok', r4.ok, true)

    /*
     * 指纹由「五个数」拼成：`updatedAt` 与四个条数。CA7 同时改了两类，
     * 分不清是哪个起作用。下面两条**各自只动一类**，把口径独立锁住——
     * 只动时间不改条数、只改条数不动时间，都必须不命中。
     * （若指纹退化成只看条数，CA9 会绿；只看时间，CA10 会绿。）
     */
    const afterCa7 = stat.requests
    /* CA9：只动 updatedAt，条数一条不动 → 必须不命中。 */
    c.updatedAt = NOW + 100
    api.store.persist()
    const r5 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-5' })
    eq('CA9 只改 updatedAt（条数不变）→ 不命中缓存', { ok: r5.ok, requests: stat.requests }, { ok: true, requests: afterCa7 + 1 })

    /* CA10：把 updatedAt 固定住，只加一条评论（条数变）→ 必须不命中。 */
    const afterCa9 = stat.requests
    c.updatedAt = NOW + 100
    c.comments.push({ id: 'c3', authorId: 'u', authorName: '用户', body: '又一条留痕（时间不变）', createdAt: NOW + 2, kind: 'note' })
    api.store.persist()
    const r6 = await api.ai.suggestCloseoutCandidates('card-cache', { lang: 'zh', reqId: 'cache-6' })
    eq('CA10 只改条数（updatedAt 不变）→ 不命中缓存', { ok: r6.ok, requests: stat.requests }, { ok: true, requests: afterCa9 + 1 })
  } finally {
    server.close()
  }
}

/* ───────────────────────── runner ───────────────────────── */
async function runScenario(scen) {
  const api = bundle()
  if (scen === 'parse') return scenarioParse(api)
  if (scen === 'input') return scenarioInput(api)
  if (scen === 'normal') return scenarioNormal(api)
  if (scen === 'no-model') return scenarioNoModel(api)
  if (scen === 'abort') return scenarioAbort(api)
  if (scen === 'cache') return scenarioCache(api)
  throw new Error('未知场景 ' + scen)
}

const SCENARIOS = ['parse', 'input', 'normal', 'no-model', 'abort', 'cache']

function runAll() {
  const rows = []
  for (const scen of SCENARIOS) {
    const root = path.join(os.tmpdir(), `deva-closeout-${scen}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    const env = {
      ...process.env,
      DEVA_HOME: home,
      DEVA_HTTP: 'node', // 走 Node 全局 fetch，本地 mock 服务无需 Electron Chromium 会话
      TEST_HOME: path.join(root, 'up'),
      TEST_APPDATA: path.join(root, 'app'),
      USERPROFILE: path.join(root, 'up'),
      HOME: path.join(root, 'up'),
      APPDATA: path.join(root, 'app')
    }
    for (const k of ['TEST_HOME', 'TEST_APPDATA']) fs.mkdirSync(env[k], { recursive: true })
    const child = spawnSync(process.execPath, [__filename, `--scenario=${scen}`], { env, encoding: 'utf8', timeout: 120000 })
    const out = `${child.stdout ?? ''}${child.stderr ?? ''}`
    console.log(`\n-- ${scen} --`)
    console.log(out.trimEnd() || '(无输出)')
    const fails = out.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: child.status, fails })
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) console.log(`  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(12)} fail=${r.fails} exit=${r.code}`)
  console.log(`\n  共 ${rows.length} 个场景，${failed.length} 个失败`)
  process.exit(failed.length > 0 ? 1 : 0)
}

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length)).catch((e) => { console.error('场景崩了：', e && e.stack ? e.stack : e); process.exit(1) })
} else {
  runAll()
}
