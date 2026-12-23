#!/usr/bin/env node
/**
 * 判据：#130 后端 A/B/C（信任分判定器 + 审批方式四档分叉 + 返工信号）。
 *
 * 锁这些事：
 *   A 配置与读取（零行为变化）：
 *     ① readApprovalMode 缺失 / 非法 / 读失败 → 回落 assisted（不得回落 off）；四档合法值原样；
 *     ② readModelTrust 缺省 / 未知键 → mid；配了 high/low 原样；
 *     ③ readGatekeeperModel 未配 → undefined；
 *     ④ antiHandroll 段**深合并**：只写 level 不会抹掉 approval / modelTrust 等兄弟键。
 *   B 信任分三信号 + 阈值三态（纯函数 scoreTrust）：
 *     ⑤ 问题大小（核心目录 -30 / 界面 -15 / 新依赖 -25 / 改动大 -20 / 小改 -10）；
 *     ⑥ 模型强度（high 0 / mid -15 / low -30）；
 *     ⑦ 返工（每项 -10，封顶 -30）；
 *     ⑧ 阈值三态 pass / research / ask（含 light/full 分档）；
 *     ⑨ 硬红线（核心目录 + 弱模型 / 返工 → 直接 ask）；
 *     ⑩ UI 路径否决 pass（最低 research，强度至少 full）。
 *   C 写门按 approval 四档分叉（checkWriteGate）：
 *     ⑪ manual：无简报首写出确认卡；
 *     ⑫ assisted（默认）：小改静默放行 / 核心中段兜底放行（#129 调研挪到决策点，不再要求简报、不出卡）/ 硬红线出卡；
 *     ⑬ auto：非硬红线一律放行 / 硬红线出卡；
 *     ⑭ off：不拦；
 *     ⑮ firstWriteDone 不短路核心：先小改放行后写核心（弱模型硬红线），仍被重新判定出卡；
 *     ⑯ 返工解析器接入：注入返工次数后，同一小改（弱模型）从放行降级为出确认卡；
 *     ⑰ assisted 硬红线出卡 → 选「本次豁免」→ 重试同一写入放行、不再弹卡（豁免只属本任务）；
 *     ⑱ auto 硬红线出卡 → 选「本次豁免」→ 重试同一写入放行、不再弹卡。
 *
 * 反向注入（`--break=`）：
 *   - `no-ui-veto`：把 scoreTrust 里「界面路径否决 pass」掐掉 → ⑩ 必红；
 *   - `no-hardline`：把硬红线掐掉 → ⑨ 必红；
 *   - `no-rework`：把返工扣分掐掉 → ⑦ 与 ⑯ 必红； *   - `no-core-shortcircuit`：把「firstWriteDone 只对非硬信号短路」改成无条件短路 → ⑮ 必红；
 *   - `no-exempt-before-ask`：把豁免放行从 ask 分支之前拿掉（回退缺陷）→ ⑰⑱ 必红。
 *
 * 用法：`node .deva/qa/check-guard-trust.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'guard-trust')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-guard-trust-'))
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
      `  scoreTrust, checkWriteGate, readApprovalMode, readModelTrust, readGatekeeperModel,\n` +
      `  clearGuard, setGuardReworkResolver, touchesCorePath, touchesDependencyPath\n` +
      `} from ${J('quality-guard')}\n` +
      `export { setConfig, getConfig, reloadConfigFromDisk, mergeAntiHandrollPatch } from ${J('config')}\n`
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
          if (BREAK === 'no-ui-veto') {
            must(
              "  if (ui && decision === 'pass') {\n    decision = 'research'\n    intensity = 'full'\n",
              "  if (false && ui && decision === 'pass') {\n    decision = 'research'\n    intensity = 'full'\n"
            )
          } else if (BREAK === 'no-hardline') {
            must('  const hardRedline = core && (weak || rework > 0)', '  const hardRedline = false')
          } else if (BREAK === 'no-rework') {
            must('  if (rework > 0) {\n    score -= rework * 10', '  if (false) {\n    score -= rework * 10')
          } else if (BREAK === 'no-core-shortcircuit') {
            must('  if (st.firstWriteDone && !hardSignal) return null', '  if (st.firstWriteDone) return null')
          } else if (BREAK === 'no-exempt-before-ask') {
            /* 回退缺陷：豁免放行不在 ask 分支之前（选完豁免重试又弹同一张卡）→ ⑰⑱ 必红。 */
            must(
              '  if (st.exempt) {\n    st.firstWriteDone = true\n    ev(\'gate-pass\', `${toolName}：豁免`)\n    return null\n  }\n\n  /* ask（含硬红线）',
              '  /* ask（含硬红线）'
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

  /* ═══════════ A 配置与读取 ═══════════ */
  removeCfg()
  M.reloadConfigFromDisk()
  yes('① 无 config → readApprovalMode 回落 assisted', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  yes('① 无 config → readModelTrust 回落 mid', M.readModelTrust('p', 'm') === 'mid', M.readModelTrust('p', 'm'))
  yes('③ 无 config → readGatekeeperModel undefined', M.readGatekeeperModel() === undefined, String(M.readGatekeeperModel()))

  for (const ap of ['manual', 'assisted', 'auto', 'off']) {
    writeCfg({ antiHandroll: { approval: ap } })
    M.reloadConfigFromDisk()
    yes(`① approval=${ap} 原样`, M.readApprovalMode() === ap, M.readApprovalMode())
  }
  writeCfg({ antiHandroll: { approval: 'offf' } })
  M.reloadConfigFromDisk()
  yes('① 拼错 approval → 回落 assisted（不降成 off）', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  writeCfg({ antiHandroll: { approval: 3 } })
  M.reloadConfigFromDisk()
  yes('① 非字符串 approval → 回落 assisted', M.readApprovalMode() === 'assisted', M.readApprovalMode())
  writeCfg('{ not json')
  try {
    M.reloadConfigFromDisk()
  } catch {
    /* 读失败允许抛，只要 readApprovalMode 不抛、回落 assisted */
  }
  let apBad = 'THREW'
  try {
    apBad = M.readApprovalMode()
  } catch (e) {
    apBad = 'THREW:' + e.message
  }
  yes('① config 坏 JSON → readApprovalMode 回落 assisted 不抛', apBad === 'assisted', apBad)

  writeCfg({ antiHandroll: { modelTrust: { 'p:hi': 'high', 'p:lo': 'low' } } })
  M.reloadConfigFromDisk()
  yes('② modelTrust 配 high 原样', M.readModelTrust('p', 'hi') === 'high', M.readModelTrust('p', 'hi'))
  yes('② modelTrust 配 low 原样', M.readModelTrust('p', 'lo') === 'low', M.readModelTrust('p', 'lo'))
  yes('② modelTrust 未知键 → mid', M.readModelTrust('p', 'zz') === 'mid', M.readModelTrust('p', 'zz'))
  writeCfg({ antiHandroll: { gatekeeperModel: 'gk:model-1' } })
  M.reloadConfigFromDisk()
  yes('③ gatekeeperModel 配了原样', M.readGatekeeperModel() === 'gk:model-1', M.readGatekeeperModel())

  /* ④ antiHandroll 深合并：只改 level，不抹掉 approval / modelTrust */
  writeCfg({ antiHandroll: { level: 'standard', approval: 'assisted', modelTrust: { 'p:hi': 'high' } } })
  M.reloadConfigFromDisk()
  const merged = M.mergeAntiHandrollPatch({ antiHandroll: { level: 'auto' } })
  yes(
    '④ 深合并后 antiHandroll 兄弟键都在（level=auto 且 approval / modelTrust 保留）',
    merged.antiHandroll.level === 'auto' &&
      merged.antiHandroll.approval === 'assisted' &&
      merged.antiHandroll.modelTrust &&
      merged.antiHandroll.modelTrust['p:hi'] === 'high',
    merged.antiHandroll
  )
  /* 走真实写盘：setConfig(mergeAntiHandrollPatch(...)) 后 reload，磁盘上也应是合并结果 */
  M.setConfig(M.mergeAntiHandrollPatch({ antiHandroll: { level: 'auto' } }))
  M.reloadConfigFromDisk()
  const diskAh = (M.getConfig().antiHandroll) || {}
  yes(
    '④ 写盘后磁盘 antiHandroll 仍含 approval（未被单键写抹掉）',
    diskAh.level === 'auto' && diskAh.approval === 'assisted' && diskAh.modelTrust && diskAh.modelTrust['p:hi'] === 'high',
    diskAh
  )

  /* ═══════════ B 信任分三信号 + 阈值三态（scoreTrust 纯函数） ═══════════ */
  removeCfg()
  M.reloadConfigFromDisk()
  const tr = (name, sig, pred) => {
    const r = M.scoreTrust(sig)
    yes(name, pred(r), { score: r.score, decision: r.decision, intensity: r.intensity, hard: r.hardRedline })
  }
  const A = 'apps/desktop/src/main/services/x.ts' // 核心目录
  const UI = 'apps/desktop/src/renderer/src/x.tsx' // 界面基线
  const DOC = 'docs/x.md' // 非核心非界面

  /* ⑤ 问题大小 */
  tr('⑤ 小改(非核心/mid)：100-10-15=75 → pass/none', { relPaths: [DOC], modelTrust: 'mid', reworkCount: 0 }, (r) => r.score === 75 && r.decision === 'pass' && r.intensity === 'none')
  tr('⑤ 核心目录：-30 → 45 → research/full', { relPaths: [A], modelTrust: 'mid', reworkCount: 0 }, (r) => r.score === 45 && r.decision === 'research' && r.intensity === 'full')
  tr('⑤ 新依赖(package.json)：-25 → 50 → research/full', { relPaths: ['package.json'], modelTrust: 'mid', reworkCount: 0 }, (r) => r.score === 50 && r.decision === 'research' && r.intensity === 'full')
  tr('⑤ 改动大(bigChange)：-20 → 65 → research/light', { relPaths: [DOC], bigChange: true, modelTrust: 'mid', reworkCount: 0 }, (r) => r.score === 65 && r.decision === 'research' && r.intensity === 'light')
  yes('⑤ touchesCorePath / touchesDependencyPath 判对', M.touchesCorePath(A) === true && M.touchesCorePath(DOC) === false && M.touchesDependencyPath('package.json') === true && M.touchesDependencyPath(DOC) === false)

  /* ⑥ 模型强度 */
  tr('⑥ high 不扣：90 → pass', { relPaths: [DOC], modelTrust: 'high', reworkCount: 0 }, (r) => r.score === 90 && r.decision === 'pass')
  tr('⑥ mid -15：75 → pass', { relPaths: [DOC], modelTrust: 'mid', reworkCount: 0 }, (r) => r.score === 75 && r.decision === 'pass')
  tr('⑥ low -30：60 → research/light', { relPaths: [DOC], modelTrust: 'low', reworkCount: 0 }, (r) => r.score === 60 && r.decision === 'research' && r.intensity === 'light')

  /* ⑦ 返工（每项 -10，封顶 -30） */
  tr('⑦ 返工 2 项：-20 → 55 → research/light', { relPaths: [DOC], modelTrust: 'mid', reworkCount: 2 }, (r) => r.score === 55 && r.decision === 'research' && r.intensity === 'light')
  tr('⑦ 返工 3 项：-30 → 45 → research/full', { relPaths: [DOC], modelTrust: 'mid', reworkCount: 3 }, (r) => r.score === 45 && r.decision === 'research' && r.intensity === 'full')
  tr('⑦ 返工封顶 3 项（传 5 与传 3 同分）', { relPaths: [DOC], modelTrust: 'mid', reworkCount: 5 }, (r) => r.score === 45)

  /* ⑧ 阈值三态 */
  tr('⑧ pass≥70', { relPaths: [DOC], modelTrust: 'high', reworkCount: 0 }, (r) => r.score === 90 && r.decision === 'pass')
  tr('⑧ research full（<55）', { relPaths: [A], modelTrust: 'mid', reworkCount: 0 }, (r) => r.decision === 'research' && r.intensity === 'full')
  tr('⑧ ask（<40）：core+low = 30', { relPaths: [A], modelTrust: 'low', reworkCount: 0 }, (r) => r.score === 30 && r.decision === 'ask' && r.intensity === 'full')

  /* ⑨ 硬红线：核心 + 弱模型 / 核心 + 返工 → 直 ask（不管分数多少都 ask） */
  tr('⑨ 硬红线 core+low → ask', { relPaths: [A], modelTrust: 'low', reworkCount: 0 }, (r) => r.hardRedline === true && r.decision === 'ask')
  /* 关键歧义用例：core + 强模型 + 返工 1 项 = 100-30-0-10-10 = 50（本应 research），硬红线把它抬到 ask。
     这条能真正区分「硬红线」是否生效（其余 core+弱模型/返工用例分数已 <40，本身就 ask，测不出硬红线）。 */
  tr('⑨ 硬红线 core+返工（high, rework1）：50 分本应 research，硬红线 → ask', { relPaths: [A], modelTrust: 'high', reworkCount: 1 }, (r) => r.score === 50 && r.hardRedline === true && r.decision === 'ask')
  tr('⑨ 核心+强模型+无返工 → 不算硬红线（research）', { relPaths: [A], modelTrust: 'high', reworkCount: 0 }, (r) => r.hardRedline === false && r.decision === 'research' && r.score === 60)

  /* ⑩ UI 路径否决 pass：界面路径分数再高也最低 research + 强度至少 full */
  tr('⑩ 界面路径 + 强模型：75 分本可 pass，被否决 → research/full', { relPaths: [UI], modelTrust: 'high', reworkCount: 0 }, (r) => r.score === 75 && r.decision === 'research' && r.intensity === 'full')
  tr('⑩ 界面路径 + 弱模型：research 强度也保底 full', { relPaths: [UI], modelTrust: 'low', reworkCount: 0 }, (r) => r.decision === 'research' && r.intensity === 'full')

  /* ═══════════ C 写门 approval 四档分叉 ═══════════ */
  let asked = []
  let reply = ['本次豁免']
  const ask = async (qs) => {
    asked.push(qs)
    return reply
  }
  const gate = (sessionId, turnId, over = {}) =>
    M.checkWriteGate({
      sessionId,
      turnId,
      toolName: 'write_file',
      args: { path: DOC, content: 'x' },
      workspaceRoot: ws,
      baseDir: ws,
      ask,
      ...over
    })
  const setApproval = (approval) => {
    writeCfg({ antiHandroll: { level: 'standard', approval, modelTrust: { 'p:hi': 'high', 'p:lo': 'low' } } })
    M.reloadConfigFromDisk()
  }
  const HI = { providerId: 'p', modelId: 'hi' }
  const LO = { providerId: 'p', modelId: 'lo' }

  /* ⑪ manual：无简报首写出确认卡 */
  setApproval('manual')
  M.clearGuard('s-manual')
  asked = []
  let r = await gate('s-manual', 't1')
  yes('⑪ manual 无简报首写 → 出确认卡（问 1 次、isError）', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })

  /* ⑫ assisted：小改静默放行 / 核心要求简报（不出卡）/ 硬红线出卡 */
  setApproval('assisted')
  M.clearGuard('s-a-pass')
  asked = []
  r = await gate('s-a-pass', 't1', { args: { path: DOC, content: 'x' }, ...HI })
  yes('⑫ assisted 小改(非核心) → 静默放行（不问）', r === null && asked.length === 0, { r, asked: asked.length })
  M.clearGuard('s-a-research')
  asked = []
  r = await gate('s-a-research', 't1', { args: { path: A, content: 'x' }, ...HI })
  yes('⑫ assisted 核心目录(信任分 research) → 写门兜底放行（不再要求简报、不出卡）', r === null && asked.length === 0, { r, asked: asked.length })
  M.clearGuard('s-a-ask')
  asked = []
  r = await gate('s-a-ask', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑫ assisted 硬红线(核心+弱模型) → 出确认卡（问 1 次）', asked.length === 1 && r && r.isError === true, { asked: asked.length })

  /* ⑬ auto：非硬红线一律放行 / 硬红线出卡 */
  setApproval('auto')
  M.clearGuard('s-auto-pass')
  asked = []
  r = await gate('s-auto-pass', 't1', { args: { path: DOC, content: 'x' }, ...LO })
  yes('⑬ auto 非硬红线（弱模型小改）→ 放行（不问）', r === null && asked.length === 0, { r, asked: asked.length })
  M.clearGuard('s-auto-ask')
  asked = []
  r = await gate('s-auto-ask', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑬ auto 硬红线(核心+弱模型) → 出确认卡', asked.length === 1 && r && r.isError === true, { asked: asked.length })

  /* ⑭ off：不拦 */
  setApproval('off')
  M.clearGuard('s-off')
  asked = []
  r = await gate('s-off', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑭ approval=off → 不拦（核心+弱模型也放行）', r === null && asked.length === 0, { r, asked: asked.length })

  /* ⑮ firstWriteDone 不短路核心：先小改放行后写核心仍被重新判定 */
  setApproval('assisted')
  M.clearGuard('s-core')
  asked = []
  r = await gate('s-core', 't1', { args: { path: DOC, content: 'x' }, ...HI })
  yes('⑮ 先写非核心小改 → 放行（firstWriteDone）', r === null && asked.length === 0, { r })
  asked = []
  r = await gate('s-core', 't1', { args: { path: 'docs/y.md', content: 'x' }, ...HI })
  yes('⑮ 再写非核心 → 短路放行', r === null && asked.length === 0, { r })
  asked = []
  r = await gate('s-core', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑮ 再写核心目录(弱模型硬红线) → 不被 firstWriteDone 短路，仍出卡', asked.length === 1 && r && r.isError === true, { r: r && r.summary, asked: asked.length })

  /* ⑯ 返工解析器接入：注入返工次数后，同一小改（弱模型）从「research 段兜底放行」降级为「出确认卡」 */
  setApproval('assisted')
  M.setGuardReworkResolver((sid) => (sid === 's-rework' ? 3 : 0))
  M.clearGuard('s-norework')
  asked = []
  r = await gate('s-norework', 't1', { args: { path: DOC, content: 'x' }, ...LO })
  yes('⑯ 无返工（解析器返回 0）：弱模型小改 60 分 → research 段兜底放行', r === null && asked.length === 0, { r })
  M.clearGuard('s-rework')
  asked = []
  r = await gate('s-rework', 't1', { args: { path: DOC, content: 'x' }, ...LO })
  yes('⑯ 返工 3 项（解析器返回 3）：同一小改扣到 30 分 → 出确认卡', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })

  /* ⑰ assisted 硬红线（核心 + 弱模型）：选「本次豁免」后重试同一写入放行、不再弹卡。
     缺陷背景：豁免放行排在 ask 分支之后 → 选完豁免重试又弹同一张卡，硬红线场景没有出口。 */
  setApproval('assisted')
  M.clearGuard('s-a-exempt')
  asked = []
  reply = ['本次豁免']
  r = await gate('s-a-exempt', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes(
    '⑰ assisted 硬红线 → 出确认卡（问 1 次、回执是「已豁免本轮」）',
    asked.length === 1 && r && r.isError === true && String(r.summary).includes('豁免'),
    { asked: asked.length, summary: r && r.summary }
  )
  r = await gate('s-a-exempt', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑰ 选豁免后重试同一写入 → 放行、不再弹卡', r === null && asked.length === 1, { r, asked: asked.length })
  r = await gate('s-a-exempt', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑰ 豁免后连写核心（硬信号）仍放行、不再弹卡', r === null && asked.length === 1, { r, asked: asked.length })
  asked = []
  r = await gate('s-a-exempt', 't2', { args: { path: A, content: 'x' }, ...LO, taskId: 'task-2' })
  yes('⑰ 换新任务（taskId）豁免不沿用 → 重新出卡', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })

  /* ⑱ auto 硬红线：同理 */
  setApproval('auto')
  M.clearGuard('s-auto-exempt')
  asked = []
  reply = ['本次豁免']
  r = await gate('s-auto-exempt', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑱ auto 硬红线 → 出确认卡（问 1 次）', asked.length === 1 && r && r.isError === true, { asked: asked.length, summary: r && r.summary })
  r = await gate('s-auto-exempt', 't1', { args: { path: A, content: 'x' }, ...LO })
  yes('⑱ auto 选豁免后重试同一写入 → 放行、不再弹卡', r === null && asked.length === 1, { r, asked: asked.length })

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
