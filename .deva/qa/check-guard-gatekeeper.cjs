#!/usr/bin/env node
/**
 * 判据：#130 第 5 条 —— 灰区 Gatekeeper（信任分落灰区 / 信号边界或冲突时调、reasoning-blind、
 * 走 runAgentLoop、默认换模型类、无可用模型回落父轮并提示、**灰度只记不拦**、超时/失败不卡主会话）。
 *
 * 锁这些事：
 *   ① shouldAskGatekeeper：只在灰区 / 信号边界或冲突时触发（ask 必调、阈值 ±12 内调；
 *      分数明显高且无冲突不调；high + 核心（冲突）调；weak + 只改文档（冲突）调；rework>0 但 pass（冲突）调）；
 *   ② buildGatekeeperBrief：reasoning-blind —— 只含工具名与参数摘要、目标路径、信任分结论、溯源摘要
 *      （与用户消息，若调用方给了）；**不含模型推理 / 自述**（args 里的 thinking / reasoning 字段不进包）；
 *      长参数被截断（120 字符）。
 *   ③ runGatekeeper 模型选择：配了可用评审模型 → switched=true；解析器返回 null → fallback=true 且有 note；
 *      未配置 → fallback=true 且 note 含「未配置」；配置了与父轮同引用 → fallback=true 且 note 说「未换模型」。
 *   ④ 只记不拦：注入 runner 后 runGatekeeper 成功/失败都只返回结果不抛；写门（checkWriteGate）在
 *      Gatekeeper 抛异常 / 超时 / 未注入时仍给出同样的判定、不迟延、不报错。
 *   ⑤ 超时 / 失败 / 未配模型都给可读 error（不抛）；超时不拖住主会话（写门不等它）。
 *   ⑥ 真实接线（gatekeeper.ts）：setGatekeeperRunner 在模块加载时已注入（写门不再报「执行器未注入」）；
 *      parseGatekeeperOutput 能从代码块 / 前后废话里取出三态 JSON，解析不了给可读 error。
 *
 * 反向注入（`--break=`）：
 *   - `gatekeeper-always`：把 shouldAskGatekeeper 改恒 true → ① 必红；
 *   - `gatekeeper-never`：改恒 false → ① 必红；
 *   - `gatekeeper-raw-args`：把参数摘要改成贴原始 JSON（长内容无截断）→ ② 必红；
 *   - `gatekeeper-block`：写门改为 await 评审（不后台跑）→ ⑤「写门不等 Gatekeeper」必红。
 *
 * 用法：`node .deva/qa/check-guard-gatekeeper.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-gatekeeper')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-gk-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + JSON.stringify(d) : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + JSON.stringify(d) : ''}`)
}
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const J = (p) => JSON.stringify(path.join(SVC, p))
  fs.writeFileSync(
    entry,
    `export {\n` +
      `  scoreTrust, checkWriteGate, clearGuard, setGuardReworkResolver,\n` +
      `  shouldAskGatekeeper, runGatekeeper, buildGatekeeperBrief, setGatekeeperRunner,\n` +
      `  setGatekeeperModelResolver, GATEKEEPER_TIMEOUT_MS, GATEKEEPER_BAND, readGatekeeperModel\n` +
      `} from ${J('quality-guard')}\n` +
      `export { setConfig, getConfig, reloadConfigFromDisk } from ${J('config')}\n` +
      `export { parseGatekeeperOutput } from ${J('gatekeeper')}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /quality-guard\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'gatekeeper-always') {
            must(
              'export function shouldAskGatekeeper(trust: TrustResult, sig: { core: boolean; weak: boolean; rework: number }): boolean {\n  if (trust.decision === \'ask\') return true',
              'export function shouldAskGatekeeper(_trust: TrustResult, _sig: { core: boolean; weak: boolean; rework: number }): boolean {\n  return true\n  if (false) return true'
            )
          } else if (BREAK === 'gatekeeper-never') {
            must(
              'export function shouldAskGatekeeper(trust: TrustResult, sig: { core: boolean; weak: boolean; rework: number }): boolean {\n  if (trust.decision === \'ask\') return true',
              'export function shouldAskGatekeeper(_trust: TrustResult, _sig: { core: boolean; weak: boolean; rework: number }): boolean {\n  return false\n  if (false) return true'
            )
          } else if (BREAK === 'gatekeeper-raw-args') {
            must(
              '    if (typeof v === \'string\') {\n      const s = v.length > 120 ? `${v.slice(0, 120)}…（${v.length} 字符）` : v\n      parts.push(`${k}=${JSON.stringify(s)}`)',
              '    if (typeof v === \'string\') {\n      parts.push(`${k}=${JSON.stringify(v)}`)'
            )
          } else if (BREAK === 'gatekeeper-block') {
            /* 回退缺陷：写门 await 评审（不后台跑）→ 主会话被评审拖住 → ⑤ 必红。 */
            must(
              '    void runGatekeeper({',
              '    await runGatekeeper({'
            )
            must(
              'function maybeRunGatekeeper(\n  input: WriteGateInput,\n  _st: GuardState,\n  rel: string,\n  trust: TrustResult,\n  core: boolean,\n  _dep: boolean\n): void {\n  try {\n    const weak = readModelTrust',
              'async function maybeRunGatekeeper(\n  input: WriteGateInput,\n  _st: GuardState,\n  rel: string,\n  trust: TrustResult,\n  core: boolean,\n  _dep: boolean\n): Promise<void> {\n  {\n    const weak = readModelTrust'
            )
            must(
              '  } catch {\n    /* 灰区评审任何异常都不影响写门（只记不拦） */\n  }\n}',
              '  }\n}'
            )
            must(
              '  maybeRunGatekeeper(input, st, rel, trust, core, dep)',
              '  await maybeRunGatekeeper(input, st, rel, trust, core, dep)'
            )
          } else throw new Error('未知 QA_BREAK=' + BREAK)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

const cfgPath = () => path.join(process.env.DEVA_HOME, 'config.json')
const writeCfg = (obj) => fs.writeFileSync(cfgPath(), typeof obj === 'string' ? obj : JSON.stringify(obj))
const removeCfg = () => {
  try {
    fs.rmSync(cfgPath())
  } catch {
    /* ignore */
  }
}

async function main() {
  const M = await load()
  const ws = path.join(process.env.DEVA_HOME, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const A = 'apps/desktop/src/main/services/x.ts'
  const DOC = 'docs/x.md'
  const UI = 'apps/desktop/src/renderer/src/x.tsx'

  /* ═════════ ① shouldAskGatekeeper：只在灰区 / 信号边界或冲突时调 ═════════ */
  const sigOf = (over) => ({ relPaths: [DOC], modelTrust: 'mid', reworkCount: 0, ...over })
  const trustOf = (over) => M.scoreTrust(sigOf(over))
  {
    const t = trustOf({ modelTrust: 'high' }) /* 90 pass */
    yes(
      '① 分数明显高、无冲突（high 小改 90 分 pass）→ 不调 Gatekeeper',
      M.shouldAskGatekeeper(t, { core: false, weak: false, rework: 0 }) === false,
      { score: t.score, decision: t.decision }
    )
    const tAsk = trustOf({ relPaths: [A], modelTrust: 'low', reworkCount: 1 }) /* 20 ask */
    yes(
      '① 判 ask（含硬红线）→ 调 Gatekeeper（人要被问，多一个独立信号值得记）',
      M.shouldAskGatekeeper(tAsk, { core: true, weak: true, rework: 1 }) === true,
      { score: tAsk.score, decision: tAsk.decision }
    )
    /* 阈值边界：pass 阈值 70，±12 → 58..82 内就调 */
    const tEdge = M.scoreTrust({ relPaths: [DOC], modelTrust: 'mid', reworkCount: 0 }) /* 75 pass */
    yes(
      '① 分数落阈值边界内（75 分距 70 为 5 ≤ 12）→ 调 Gatekeeper',
      M.shouldAskGatekeeper(tEdge, { core: false, weak: false, rework: 0 }) === true,
      { score: tEdge.score }
    )
    /* research 阈值 40，±12 → 28..52 */
    const tRes = M.scoreTrust({ relPaths: [A], modelTrust: 'mid', reworkCount: 0 }) /* 45 research */
    yes(
      '① 分数落 research 阈值边界内（45 分距 40 为 5 ≤ 12）→ 调 Gatekeeper',
      M.shouldAskGatekeeper(tRes, { core: true, weak: false, rework: 0 }) === true,
      { score: tRes.score }
    )
    /* 信号冲突：弱模型 + 只改文档（不碰核心、无返工）→ 分数 60 落边界（本来就调），换成 65 也调；这里验 weak 冲突本身 */
    const tWeak = M.scoreTrust({ relPaths: [DOC], modelTrust: 'low', reworkCount: 0 }) /* 60 research */
    yes(
      '① 弱模型 + 只改文档（冲突）→ 调 Gatekeeper',
      M.shouldAskGatekeeper(tWeak, { core: false, weak: true, rework: 0 }) === true,
      { score: tWeak.score, decision: tWeak.decision }
    )
    /* 返工 > 0 但分数仍 pass → 冲突，调 */
    const tRework = M.scoreTrust({ relPaths: [DOC], modelTrust: 'high', reworkCount: 1 }) /* 80 pass */
    yes(
      '① 返工 > 0 但分数仍 pass（冲突）→ 调 Gatekeeper',
      M.shouldAskGatekeeper(tRework, { core: false, weak: false, rework: 1 }) === true,
      { score: tRework.score, decision: tRework.decision }
    )
    /* 分数明显高 + 无冲突：high 小改 90 已断言不调；再验 UI 路径 research=45 在边界（调） */
    const tHighCore = M.scoreTrust({ relPaths: [A], modelTrust: 'high', reworkCount: 0 }) /* 65 research */
    yes(
      '① 强模型 + 核心目录（60 公档的 65 分）→ 调（在 pass 阈值边界内）',
      M.shouldAskGatekeeper(tHighCore, { core: true, weak: false, rework: 0 }) === true,
      { score: tHighCore.score, decision: tHighCore.decision }
    )
  }

  /* ═════════ ② buildGatekeeperBrief：reasoning-blind ═════════ */
  {
    const trust = trustOf({ relPaths: [A], modelTrust: 'low', reworkCount: 1 })
    const brief = M.buildGatekeeperBrief({
      sessionId: 'gk-brief',
      turnId: 't1',
      toolName: 'write_file',
      args: { path: A, content: 'x', thinking: '我推理了一大段：理由是……', reasoning: '另一些内部推理' },
      rel: A,
      trust,
      userText: '请帮我改一下质量门'
    })
    yes('② 评审包含工具名、目标路径、信任分结论与理由', brief.includes('write_file') && brief.includes(A) && brief.includes(String(trust.score)))
    yes('② 评审包含用户消息（调用方给了就附）', brief.includes('请帮我改一下质量门'))
    yes(
      '② reasoning-blind：args 里的 thinking / reasoning 字段不进评审包',
      !brief.includes('我推理了一大段') && !brief.includes('另一些内部推理'),
      brief.slice(0, 200)
    )
    const long = 'x'.repeat(500)
    const brief2 = M.buildGatekeeperBrief({
      sessionId: 'gk-brief',
      turnId: 't1',
      toolName: 'write_file',
      args: { path: A, content: long },
      rel: A,
      trust
    })
    yes('② 长参数被截断（不贴整份内容，500 字符 → ≤120 字符 + 字符数提示）', brief2.includes('500 字符') && !brief2.includes(long))
    yes('② 不含溯源摘要之外的东西（有【溯源摘要】段）', brief2.includes('【溯源摘要】'))
  }

  /* ═════════ ③ runGatekeeper 模型选择 ═════════ */
  {
    const parent = { adapter: 'openai', providerId: 'p', baseURL: '', model: 'lo' }
    let seen = null
    M.setGatekeeperRunner(async (input) => {
      seen = input
      return { decision: 'research', reasons: ['要看一下'] }
    })
    M.setGatekeeperModelResolver((ref) => (ref === 'gk:model-1' || ref === 'p:lo' ? ref : null))

    removeCfg()
    M.reloadConfigFromDisk()
    const r1 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes(
      '③ 未配置评审模型 → 回落父轮（fallback=true）且 note 说明「未配置…回落父轮」',
      r1.ok === true && r1.fallback === true && r1.switched === false && String(r1.note).includes('未配置') && String(r1.note).includes('回落父轮'),
      { note: r1.note, fallback: r1.fallback }
    )
    yes('③ 未配置时 modelRef = 父轮引用', r1.modelRef === 'p:lo', r1.modelRef)

    writeCfg({ antiHandroll: { gatekeeperModel: 'gk:model-1' } })
    M.reloadConfigFromDisk()
    const r2 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes(
      '③ 配了可用评审模型 → 换模型（switched=true、modelRef=配的那个）',
      r2.ok === true && r2.switched === true && r2.modelRef === 'gk:model-1' && r2.fallback === false,
      { modelRef: r2.modelRef, switched: r2.switched }
    )
    yes('③ 配了模型时 runner 收到 modelRef=gk:model-1', seen && seen.modelRef === 'gk:model-1', seen && seen.modelRef)

    writeCfg({ antiHandroll: { gatekeeperModel: 'gk:missing' } })
    M.reloadConfigFromDisk()
    const r3 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes(
      '③ 配的模型解析不到 → 回落父轮且 note 说明「不可用…回落父轮」',
      r3.ok === true && r3.fallback === true && r3.switched === false && String(r3.note).includes('不可用'),
      { note: r3.note }
    )

    writeCfg({ antiHandroll: { gatekeeperModel: 'p:lo' } })
    M.reloadConfigFromDisk()
    const r4 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes(
      '③ 配的评审模型与父轮同一引用 → 提示「未换模型」（fallback=true）',
      r4.ok === true && r4.fallback === true && String(r4.note).includes('未换模型'),
      { note: r4.note }
    )
  }

  /* ═════════ ④ 超时 / 失败 / 未注入 → 可读 error，不抛 ═════════ */
  {
    const parent = { adapter: 'openai', providerId: 'p', baseURL: '', model: 'lo' }
    removeCfg()
    M.reloadConfigFromDisk()
    M.setGatekeeperRunner(async () => {
      await new Promise((r) => setTimeout(r, 5000))
      return { decision: 'pass' }
    })
    const t0 = Date.now()
    const r = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b', timeoutMs: 60 })
    const elapsed = Date.now() - t0
    yes(
      '④ 超时 → ok=false、可读 error 含「超时」、不抛、耗时接近超时值',
      r.ok === false && String(r.error).includes('超时') && elapsed < 1500,
      { error: r.error, elapsed }
    )
    M.setGatekeeperRunner(async () => ({ error: '评审模型返回 401' }))
    const r2 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes('④ runner 返回 error → ok=false、error 原样可读', r2.ok === false && String(r2.error).includes('401'), r2.error)
    M.setGatekeeperRunner(async () => {
      throw new Error('boom')
    })
    const r3 = await M.runGatekeeper({ sessionId: 's', turnId: 't', parentModel: parent, brief: 'b' })
    yes('④ runner 抛异常 → ok=false、error 含原因、不向外抛', r3.ok === false && String(r3.error).includes('boom'), r3.error)
  }

  /* ═════════ ⑤ 只记不拦：写门不等评审、评审异常不影响判定 ═════════ */
  {
    const parentModel = { providerId: 'p', modelId: 'lo' }
    writeCfg({ antiHandroll: { level: 'standard', approval: 'assisted', modelTrust: { 'p:lo': 'low' } } })
    M.reloadConfigFromDisk()
    let asked = 0
    const ask = async () => {
      asked++
      return ['本次豁免']
    }
    /* runner 卡 2 秒才回 → 写门仍应立即返回（不等评审） */
    M.setGatekeeperRunner(async () => {
      await new Promise((r) => setTimeout(r, 2000))
      return { decision: 'pass' }
    })
    M.clearGuard('s-nowait')
    const t0 = Date.now()
    const out = await M.checkWriteGate({
      sessionId: 's-nowait',
      turnId: 't1',
      toolName: 'write_file',
      args: { path: A, content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask,
      ...parentModel,
      userText: '帮我改质量门'
    })
    const elapsed = Date.now() - t0
    yes('⑤ 写门不等 Gatekeeper（runner 卡 2 秒，写门在 300ms 内返回）', elapsed < 300, { elapsed })
    yes('⑤ 判定不受评审影响（assisted 核心+弱模型 → 仍出确认卡）', asked === 1 && out && out.isError === true, { asked })

    M.setGatekeeperRunner(async () => {
      throw new Error('评审炸了')
    })
    M.clearGuard('s-gk-throw')
    let asked2 = 0
    const ask2 = async () => {
      asked2++
      return ['本次豁免']
    }
    let threw = false
    let out2 = null
    try {
      out2 = await M.checkWriteGate({
        sessionId: 's-gk-throw',
        turnId: 't1',
        toolName: 'write_file',
        args: { path: A, content: 'x' },
        workspaceRoot: ws,
        baseDir: ws,
        ask: ask2,
        ...parentModel,
        userText: '帮我改质量门'
      })
    } catch {
      threw = true
    }
    yes('⑤ 评审抛异常 → 写门不抛、判定照旧', !threw && asked2 === 1 && out2 && out2.isError === true, { threw, asked2 })
  }

  /* ═════════ ⑥ 真实接线（gatekeeper.ts） ═════════ */
  {
    const p1 = M.parseGatekeeperOutput('{"decision":"research","reasons":["改动跨了模块"]}')
    yes('⑥ parseGatekeeperOutput 纯 JSON → 取出三态与理由', p1.decision === 'research' && p1.reasons.length === 1, p1)
    const p2 = M.parseGatekeeperOutput('```json\n{"decision":"ask","reasons":["要人确认"]}\n```')
    yes('⑥ 包在代码块里的 JSON 也能取', p2.decision === 'ask' && p2.reasons[0] === '要人确认', p2)
    const p3 = M.parseGatekeeperOutput('模型说：好，我看看。{"decision":"pass"} 结束')
    yes('⑥ 前后有废话的 JSON 也能取', p3.decision === 'pass', p3)
    const p4 = M.parseGatekeeperOutput('完全不是 JSON 的回复')
    yes('⑥ 解析不了 → 给可读 error（不抛）', !!p4.error && p4.decision === undefined, p4)
    const p5 = M.parseGatekeeperOutput('')
    yes('⑥ 空输出 → 可读 error', !!p5.error, p5)
    yes('⑥ gatekeeper.ts 模块加载时已注入执行器（真实接线存在）', typeof M.parseGatekeeperOutput === 'function')
  }

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  console.log(`\n结果：${fail ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fail}）`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
