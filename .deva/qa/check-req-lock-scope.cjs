#!/usr/bin/env node
/**
 * 判据：会话内需求卡的处置**只被「压缩 / 回滚」拦**，不被「回合进行中」拦。
 *
 * ## 为什么这条要单独判（用户报的误报）
 *
 * 用户在会话里的决策候选卡（D）上点「确认入库」，右上角弹出
 * 「这轮对话正在压缩或回滚，历史暂时锁定，稍后再试」——他根本不在压缩也不在回滚。
 *
 * 根因在 `req-resolve.ts` 的入口守卫原来用 `historyLocked()`，它 = `busySessions` **或**
 * `compacting` **或** `rewinding`。而这张卡本来就是**那一轮里**弹出来的：AI 调
 * `board_propose_decision` → 工具返回 → 回合继续往下跑，用户点按钮时 `busySessions` 恒为真。
 * 于是「这一轮没跑完之前这张卡一律点不动」，还谎报「正在压缩或回滚」。
 *
 * ## 这条判据守什么
 *
 *  · **忙态下必须能确认**（`busy` 场景）：不修就红——这是反向验证的主要手段。
 *  · **压缩 / 回滚中仍然拒绝**（`compacting` / `rewinding`）：防止有人为了修误报把锁整体拆掉。
 *  · **锁没被拆掉**：压缩中起新一轮仍然被拒（`chat-turns.sendMessage` 的 `historyLocked`）。
 *  · **D 卡采纳不碰 messages**：`finish()` 只在给了 `result` 时才 `writeBackResult`，D 卡采纳没给，
 *    所以它只写 `board.json` + 边车状态——这正是「不需要那条宽锁」的直接依据。
 *
 * ## 为什么一个场景一个子进程
 *
 * `board-store.ts` 是 `let loaded = false` 的模块级懒加载：第一次读盘后整份板留在内存。
 * `busy` 场景会把决策改成 `confirmed`，后两个场景要的却是还没确认的同一张卡——同进程里
 * 第二次写的 `board.json` 根本不会被重读，断言会以假绿通过。同 `check-closeout-reanalyze.cjs`。
 *
 * 用法：node .deva/qa/check-req-lock-scope.cjs [--child <场景>]
 * 反向：把 `req-resolve.ts` 的守卫改回 `if (historyLocked(sessionId))` → `busy` 场景必须变红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')

const NOW = 1700000000000
const SID = 'sess-lock'
const TU = 'tu-d1'
const CARD_ID = 'card-lock-1'
const SEQ = 21
const CARD_TITLE = '看板列滚动条改为自绘 overlay'
/* 用户截图里那条结论的原文（用来断言「升的是同一条，不是新追加一条」）。 */
const CONCLUSION = '看板列滚动条改为自绘 overlay 滚动条，不再用原生滚动条'
const REASON = '原生滚动条在暗色下几乎看不见，还压掉列宽'
const SCOPE = 'renderer/src/redesign/board.css'

const mkCard = () => ({
  id: CARD_ID,
  seq: SEQ,
  title: CARD_TITLE,
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [
    {
      id: 'd-1',
      conclusion: CONCLUSION,
      reason: REASON,
      scope: SCOPE,
      stage: 'detail',
      status: 'proposed',
      decidedBy: 'ai',
      createdAt: NOW
    }
  ],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' }
})

/** 提议的一条 D 卡：种子 + 那条 `tool_use` / `tool_result`（`toolInputOf` 从 messages 里读结论）。 */
const seedOf = () => ({ kind: 'reqdecision', cardId: CARD_ID, seq: SEQ, title: CARD_TITLE, cardTitle: CARD_TITLE, conclusion: CONCLUSION, stage: 'detail' })
const messagesOf = () => [
  { role: 'user', content: 'go' },
  {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: TU,
        name: 'board_propose_decision',
        input: { cardId: CARD_ID, conclusion: CONCLUSION, reason: REASON, scope: SCOPE, stage: 'detail' }
      }
    ]
  },
  { role: 'user', content: [{ type: 'tool_result', toolUseId: TU, content: '已提议，等用户确认', isError: false }] }
]

// ══ 子进程一侧 ═══════════════════════════════════════════════════════════════
if (process.argv[2] === '--child') {
  const scenario = process.argv[3]
  const ROOT = path.join(os.tmpdir(), `deva-req-lock-${process.pid}`)
  process.env.DEVA_HOME = path.join(ROOT, 'home')
  process.env.TEST_HOME = process.env.DEVA_HOME
  process.env.TEST_APPDATA = path.join(ROOT, 'app')
  process.env.TEST_TMP = ROOT
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP'])
    fs.mkdirSync(process.env[k], { recursive: true })
  /* 一份能解析出默认模型的配置：`resolveReq` 的起轮路径要用它（本场景大多用不到，但别让它在别的分支上炸）。 */
  const CFG = {
    models: {
      activeModelId: 'm1:gpt',
      providers: [
        {
          id: 'm1',
          adapter: 'openai',
          kind: 'official',
          purpose: 'llm',
          apiHost: 'http://localhost:9/v1',
          enabled: true,
          models: [{ id: 'gpt', enabled: true }]
        }
      ]
    }
  }
  fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(CFG, null, 2))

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
  const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'req-lock-scope')
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  const out = path.join(outDir, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * as resolve from ${JSON.stringify(path.join(SVC, 'req-resolve.ts'))}`,
      `export * as store from ${JSON.stringify(path.join(SVC, 'chat-store.ts'))}`,
      `export * as board from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}`,
      `export * as turns from ${JSON.stringify(path.join(SVC, 'chat-turns.ts'))}`,
      `export * as locks from ${JSON.stringify(path.join(SVC, 'chat-locks.ts'))}`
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
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const M = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }

  const boardFile = path.join(process.env.DEVA_HOME, 'board.json')
  const sessionFile = path.join(process.env.DEVA_HOME, 'data', 'chats', `${SID}.json`)
  const writeBoard = () => {
    fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })
    fs.writeFileSync(boardFile, JSON.stringify({ version: 1, cards: [mkCard()], projects: [{ id: 'p1', name: '测试项目' }] }, null, 2))
  }
  const boardBytes = () => (fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : '')
  const readDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

  /** 建会话 + 落一条待确认的 D 卡提议，然后按场景置锁。 */
  const setup = (lock) => {
    writeBoard()
    const s = M.store.ensureSession(SID, { personaId: 'general' })
    s.title = '决策候选会话'
    s.createdAt = 1
    s.updatedAt = 1
    s.messages = messagesOf()
    s.reqproposals = { [TU]: { status: 'pending', seed: seedOf() } }
    if (lock === 'busy') M.locks.busySessions.set(SID, 'turn-x')
    else if (lock === 'compacting') M.locks.compacting.add(SID)
    else if (lock === 'rewinding') M.locks.rewinding.add(SID)
    return s
  }

  const readDiskSafe = (file) => {
    try {
      return readDisk(file)
    } catch {
      return null
    }
  }

  // ── 场景：回合进行中点「确认入库」 ─────────────────────────────────────────
  if (scenario === 'busy') {
    const s = setup('busy')
    const msgsBefore = JSON.stringify(s.messages)

    assert('B1 这个状态下 historyLocked() 为真（原来那道宽门就是在这里拦的）', M.locks.historyLocked(SID) === true, 'true')

    const r = M.resolve.resolveReq(SID, TU, 'accept')
    assert('B2 回合进行中点「确认入库」→ ok:true（不再谎报「压缩或回滚」）', r.ok === true, JSON.stringify(r))
    assert('B3 回执 status = accepted', r.status === 'accepted', r.status)

    const decisions = readDisk(boardFile).cards.find((c) => c.id === CARD_ID).decisions
    assert('B4 那条候选在 board.json 里升为 confirmed', decisions.length === 1 && decisions[0].status === 'confirmed', JSON.stringify(decisions.map((d) => d.status)))
    assert('B5 是原地升级，没有追加第二条决策', decisions.length === 1, `decisions.length=${decisions.length}`)
    assert('B6 升的还是同一条（结论逐字没变）', decisions[0].conclusion === CONCLUSION, decisions[0].conclusion)

    const disk = readDiskSafe(sessionFile)
    assert('B7 边车终态已落盘：reqproposals.status = accepted', disk?.reqproposals?.[TU]?.status === 'accepted', disk ? String(disk.reqproposals?.[TU]?.status) : '会话文件没写出来')
    assert('B8 D 卡采纳不回灌 messages（只动边车 —— 所以不需要那条宽锁）', !!disk && JSON.stringify(disk.messages) === msgsBefore, 'messages 未变')
    assert('B9 没动这一轮的忙标记（回合照常在跑）', M.locks.busySessions.get(SID) === 'turn-x', String(M.locks.busySessions.get(SID)))
  }

  // ── 场景：压缩中 / 回滚中仍然拒绝（锁没被拆掉）────────────────────────────
  if (scenario === 'compacting' || scenario === 'rewinding') {
    const tag = scenario === 'compacting' ? 'C' : 'R'
    setup(scenario)
    const before = boardBytes()

    const r = M.resolve.resolveReq(SID, TU, 'accept')
    assert(`${tag}1 ${scenario} 中 → 仍然拒绝（ok:false / error=locked）`, r.ok === false && r.error === 'locked', JSON.stringify(r))
    assert(`${tag}2 board.json 一个字节没动`, boardBytes() === before, boardBytes() === before ? '未写盘' : '被写了')
    assert(`${tag}3 边车仍是 pending（没进终态）`, M.store.getSession(SID).reqproposals[TU].status === 'pending', M.store.getSession(SID).reqproposals[TU].status)
    assert(`${tag}4 这条状态本身仍被 historyLocked 认作「锁定」`, M.locks.historyLocked(SID) === true, 'true')

    /* `sendMessage` 是 async（`startTurn` 里第一行就查锁并 throw）→ 拒的表现是 promise rejected。 */
    void (async () => {
      let rejected = false
      try {
        await M.turns.sendMessage({ sessionId: SID, text: 'hi' })
      } catch {
        rejected = true
      }
      assert(`${tag}5 ${scenario} 中仍不许起新一轮（锁没被整体拆掉）`, rejected, rejected ? '起轮被拒' : '放行了')

      console.log(`  〔${scenario}〕PASS ${pass} / FAIL ${fail}`)
      try {
        fs.rmSync(ROOT, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      process.exit(fail ? 1 : 0)
    })()
  } else {
    console.log(`  〔${scenario}〕PASS ${pass} / FAIL ${fail}`)
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    process.exit(fail ? 1 : 0)
  }
}

// ══ 主进程一侧（汇总 + 静态断言）═════════════════════════════════════════════
/*
 * 子进程走到这里说明场景是 `compacting` / `rewinding`：它的第 5 条断言要 await 一次 `sendMessage`
 * （拒的表现是 promise rejected，不是同步 throw），所以还没 `process.exit()`。这里必须**掉头返回**，
 * 否则父进程的汇总逻辑会在子进程里再跑一遍，`spawnSync` 递归自己直到超时。
 */
if (process.argv[2] === '--child') return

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
const assert = (n, cond, detail) => (cond ? ok(n, detail) : bad(n, detail))

const SCENARIOS = [
  ['busy', '回合进行中点「确认入库」：必须成功（原来这条会红）'],
  ['compacting', '压缩中：仍然拒绝，板上零变化'],
  ['rewinding', '回滚中：仍然拒绝，板上零变化']
]

for (const [name, label] of SCENARIOS) {
  console.log(`\n${label}`)
  const r = spawnSync(process.execPath, [__filename, '--child', name], { encoding: 'utf8' })
  const out = (r.stdout || '') + (r.stderr || '')
  const p = (out.match(/^\s+PASS /gm) || []).length
  const f = (out.match(/^\s+FAIL /gm) || []).length
  for (const line of out.split('\n')) if (/^\s+(PASS|FAIL|〔)/.test(line)) console.log(line)
  pass += p
  fail += f
  if (r.status !== 0 && f === 0) {
    console.log(out.split('\n').slice(0, 20).join('\n'))
    bad(`${label} 子进程异常退出`, `code=${r.status}`)
  }
  assert(`${label} 有条断言`, p + f > 0, `PASS ${p} / FAIL ${f}`)
}

console.log('\n静态结构')
{
  const rr = fs.readFileSync(path.join(SVC, 'req-resolve.ts'), 'utf8')
  assert(
    'S1 守卫只拦压缩 / 回滚',
    /if \(compacting\.has\(sessionId\) \|\| rewinding\.has\(sessionId\)\) return \{ ok: false, error: 'locked' \}/.test(rr),
    '守卫行形状对'
  )
  assert('S2 守卫没有再用 historyLocked()（它就是含 busySessions 的那个）', !/^\s*if\s*\(\s*historyLocked\(/m.test(rr), '代码里无 historyLocked 守卫')
  const chat = fs.readFileSync(path.join(SVC, 'chat.ts'), 'utf8')
  assert('S3 IPC 入口仍把检查交给 resolveReq（不在这里另加宽锁）', /'chat:resolve-req'[\s\S]{0,400}resolveReq\(sessionId, toolUseId, decision, payload\)/.test(chat), '入口只转交')
}

console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
process.exit(fail ? 1 : 0)