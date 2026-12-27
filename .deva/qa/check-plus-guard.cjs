#!/usr/bin/env node
/**
 * 判据：#165 尾巴——电脑端把质量护栏档位（`config.json` 的 `antiHandroll.level`）下发给手机端。
 *
 * 背景：手机端看板推进门 / 结项门要按与桌面端同一个 `GateOpts` 算（`gateOpts()`：`on = level !== 'off'`），
 * 但手机端读不到电脑端 config，只能吃电脑端下发的档位。之前没有任何 plus 帧带这个值，手机端只能按
 * `requireAcceptance: true` 拦 → 同一张卡两端结论相反（桌面端缺省档已是 `off`）。
 *
 * 下发形状（照 `plus_display` 那套「快照 + 增量 + rev」）：
 *   `plus_guard`       { t, rid?, rev, level: GuardLevel }   hello / refresh 后推、请求时回
 *   `plus_guard_delta` { t, rev, level: GuardLevel }         档位变了才推（去抖 300ms）
 *   `PlusFeature` 多 `'guard'`；值域 `GuardLevel = 'off' | 'standard' | 'strict'`（与 `readGuardLevel` 同一份）。
 *   只带档位一个字段；不新开写操作（不做 `plus_guard_act`，手机端改档位不在本任务范围）。
 *
 * 覆盖：
 *   S 静态（剥注释）：协议帧 / 类型单源 / adapter 接线（caps、快照、订阅、分发、stop）/ 无写操作帧
 *   R 运行时（真 adapter + 真 config + 临时 DEVA_HOME）：
 *     R1 refresh 后 caps 含 guard、快照带当前档位与 rev
 *     R2 plus_guard 请求回快照（rid 原样带回、rev 递增）
 *     R3 PC 端写盘改档位 → 去抖后广播 plus_guard_delta（新值 + rev 递增）
 *     R4 写同一档位（没变）→ 不产生多余增量帧
 *     R5 再改一次 → 又一次 delta（rev 继续递增）
 *     R6 外部改 config.json（reload + publishConfigChanged，模拟 config-watch）→ delta 带新值
 *     R7 非法档位 → 按 `off` 下发（与 readGuardLevel 同一回落）
 *     R8 adapter.stop() 之后不再推帧
 *
 * 用法：
 *   node .deva/qa/check-plus-guard.cjs
 *   node .deva/qa/check-plus-guard.cjs --break=<name>
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { QA, WEB, SVC, SHARED } = H
const OUT = path.join(QA, 'dist', 'plus-guard')
const BREAK = H.breakArg()

const { root: ROOT, writeCfg, readCfg } = H.makeTempHome('deva-plus-guard-')

const CONTROL = {
  version: '0.0.0-test',
  packaged: false,
  ipcHandlers: {},
  openCalls: [],
  netCalls: [],
  netRequests: [],
  updChecks: 0,
  quitCalls: [],
  euDownloads: [],
  httpCalls: []
}

const DEV = 'dev_165'

const { check, state } = H.createReporter()

/* ── 反向注入（esbuild 内存改源码，不动磁盘） ─────────────────────────────────── */

const BREAKS = {
  // 快照 / 增量永远读成 off（档位没下发到位）
  'stale-level': {
    file: /remote[\\/]web[\\/]guard\.ts$/,
    edits: [['return { level: readGuardLevel() }', "return { level: 'off' }"]]
  },
  // 本进程写盘不推（PC 端改档位手机端看不到）
  'no-push': {
    file: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [['onConfigWritten(() => this.guardFeed.schedule()),', 'onConfigWritten(() => {}),']]
  },
  // 外部改 config.json 不推（只认本进程写盘）
  'no-external': {
    file: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [['if (guardChangedByKeys(p.keys)) this.guardFeed.schedule()', 'if (false) this.guardFeed.schedule()']]
  },
  // 快照 rev 不递增（恒 0）
  'rev-fixed': {
    file: /remote[\\/]web[\\/]guard\.ts$/,
    edits: [["return { t: 'plus_guard', ...(rid ? { rid } : {}), rev, level: st.level }", "return { t: 'plus_guard', ...(rid ? { rid } : {}), rev: 0, level: st.level }"]]
  },
  // caps 不声明 guard（手机端以为旧电脑端）
  'no-caps': {
    file: /remote[\\/]web[\\/]adapter\.ts$/,
    edits: [["'chat-bg', 'thinking', 'guard']", "'chat-bg', 'thinking']"]]
  }
}

/* ── S：静态（剥注释） ────────────────────────────────────────────────────── */

function staticTests() {
  const rwp = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const qg = stripComments(fs.readFileSync(path.join(SVC, 'quality-guard.ts'), 'utf8'))
  const guardPath = path.join(WEB, 'guard.ts')
  const guard = fs.existsSync(guardPath) ? stripComments(fs.readFileSync(guardPath, 'utf8')) : ''

  check('S1', "PlusFeature 多 'guard'（原有能力保留）", /export type PlusFeature = [^\n]*'guard'/.test(rwp))
  check(
    'S2',
    '协议：客户端 plus_guard 请求帧（rid?）',
    /\|\s*\{\s*t:\s*'plus_guard';\s*rid\?:\s*string\s*\}/.test(rwp)
  )
  check(
    'S3',
    '协议：服务端快照帧 plus_guard（rid? / rev / level: GuardLevel）',
    /\|\s*\{\s*t:\s*'plus_guard';\s*rid\?:\s*string;\s*rev:\s*number;\s*level:\s*GuardLevel\s*\}/.test(rwp)
  )
  check(
    'S4',
    '协议：服务端增量帧 plus_guard_delta（rev / level: GuardLevel）',
    /\|\s*\{\s*t:\s*'plus_guard_delta';\s*rev:\s*number;\s*level:\s*GuardLevel\s*\}/.test(rwp)
  )
  check(
    'S5',
    "GuardLevel 值域与 quality-guard 实际定义一致：'off' | 'standard' | 'strict'（不含 approval 的 assisted）",
    /export type GuardLevel = 'off' \| 'standard' \| 'strict'\s*$/m.test(rwp) && !/GuardLevel[^\n]*assisted/.test(rwp)
  )
  check(
    'S6',
    '档位类型单源：quality-guard 从 shared 取 GuardLevel（不再自己声明一份字面量联合）',
    /import type \{ GuardLevel \} from '\.\.\/\.\.\/shared\/remote-web-plus'/.test(qg) &&
      !/export type GuardLevel = 'off'/.test(qg)
  )
  check(
    'S7',
    'guard.ts 复用 readGuardLevel（不另读 config），且继承 DeltaFeed',
    guard !== '' && /import \{ readGuardLevel \} from '\.\.\/\.\.\/quality-guard'/.test(guard) && /extends DeltaFeed</.test(guard)
  )
  check(
    'S8',
    'guard.ts 不写配置（只读下发，无 setConfig / 写入口）',
    guard !== '' && !/setConfig|writeDisplayLevel|setConfigDetailed/.test(guard)
  )
  check('S9', '不新开写操作帧 plus_guard_act（手机端改档位不在本任务范围）', !/plus_guard_act/.test(rwp) && !/plus_guard_act/.test(ad))
  check(
    'S10',
    "adapter：capsFrame 的 features 含 'guard'",
    /features:\s*\[[^\]]*'guard'[^\]]*\]/.test(ad)
  )
  check('S11', 'adapter：持有 guardFeed 字段并接 feedBroadcast', /private readonly guardFeed = new GuardFeed\(\(\) => this\.feedBroadcast\(\)\)/.test(ad))
  check(
    'S12',
    'adapter：分发 plus_guard 请求（snapshotTo + rid 原样带回）',
    /case 'plus_guard':\s*\n\s*return this\.guardFeed\.snapshotTo\(\(f\) => conn\.send\(f\), typeof f\.rid === 'string' \? f\.rid : undefined\)/.test(ad)
  )
  check(
    'S13',
    'adapter：pushPlusSnapshot 里推 guard 快照（hello / refresh 共用）',
    (ad.match(/this\.guardFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []).length === 1 &&
      ad.indexOf('this.displayFeed.snapshotTo') < ad.indexOf('this.guardFeed.snapshotTo')
  )
  check(
    'S14',
    'adapter：档位变更两条路都 schedule（onConfigChanged 按 keys 含 antiHandroll；onConfigWritten 本进程写盘）',
    /if \(guardChangedByKeys\(p\.keys\)\) this\.guardFeed\.schedule\(\)/.test(ad) &&
      /onConfigWritten\(\(\) => this\.guardFeed\.schedule\(\)\)/.test(ad)
  )
  check('S15', 'adapter：stop() 里 guardFeed.stop()', /this\.guardFeed\.stop\(\)/.test(ad))
}

/* ── R：运行时（真 adapter + 真 config） ───────────────────────────────────── */

async function buildAdapterBundle() {
  // refresh 会走完整快照链（含模型快照读密钥库有无），electron 桩补一个 safeStorage（判据不碰真实密钥库）。
  const stubs = H.updaterStubs('__QGUARD__')
  stubs.electron += `
exports.safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s) => Buffer.from(String(s), 'utf8'),
  decryptString: (b) => b.toString('utf8')
}
`
  const bundle = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as ad from ${JSON.stringify(path.join(WEB, 'adapter.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`
    ].join('\n'),
    stubs,
    BREAK,
    BREAKS
  })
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
  globalThis.__QGUARD__ = CONTROL
  writeCfg({ antiHandroll: { level: 'standard' } })
  const bundle = await buildAdapterBundle()
  delete require.cache[require.resolve(bundle)]
  const AB = require(bundle)

  const adapter = new AB.ad.PhoneAdapter('web', { deskId: 'desk_165', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })

  const frames = []
  const conn = {
    via: 'lan',
    remote: 'test',
    auth: { kind: 'resume', id: DEV },
    device: DEV,
    visible: true,
    viewing: undefined,
    send: (f) => frames.push(f),
    close() {}
  }
  const handlers = adapter.attach(conn)

  const snaps = () => frames.filter((f) => f.t === 'plus_guard')
  const deltas = () => frames.filter((f) => f.t === 'plus_guard_delta')
  const caps = () => frames.filter((f) => f.t === 'plus_caps')
  const setLevel = (level) => AB.config.setConfigDetailed(AB.config.mergeAntiHandrollPatch({ antiHandroll: { level } }))

  /* R1：refresh 推 caps + 档位快照 */
  frames.length = 0
  handlers.onFrame({ t: 'refresh' })
  await H.waitFor(() => snaps().length >= 1, 800)
  const c1 = caps()
  const s1 = snaps()
  check(
    'R1',
    "refresh 后 caps 的 features 含 'guard'，且推 plus_guard 快照（level=standard、rev 为正整数）",
    c1.length >= 1 &&
      Array.isArray(c1[c1.length - 1].features) &&
      c1[c1.length - 1].features.includes('guard') &&
      s1.length === 1 &&
      s1[0].level === 'standard' &&
      Number.isInteger(s1[0].rev) &&
      s1[0].rev > 0,
    JSON.stringify({ caps: c1.length ? c1[c1.length - 1].features : null, snaps: s1 })
  )
  const rev1 = s1.length ? s1[0].rev : 0

  /* R2：plus_guard 请求回快照，rid 原样带回，rev 递增 */
  frames.length = 0
  handlers.onFrame({ t: 'plus_guard', rid: 'q1' })
  const s2 = snaps()
  check(
    'R2',
    'plus_guard 请求 → 快照带 rid=q1、level=standard，rev 比上一份大',
    s2.length === 1 && s2[0].rid === 'q1' && s2[0].level === 'standard' && s2[0].rev > rev1,
    JSON.stringify(s2)
  )
  const rev2 = s2.length ? s2[0].rev : 0

  /* R3：PC 端写盘改档位 → 去抖后广播增量（新值 + rev 递增） */
  frames.length = 0
  const w3 = setLevel('strict')
  check('R3a', '前置：setConfigDetailed 写盘成功', w3 && w3.ok === true, JSON.stringify(w3))
  check('R3b', '同一 tick 里还没发增量（去抖）', deltas().length === 0, JSON.stringify(deltas()))
  await H.wait(420)
  const d3 = deltas()
  check(
    'R3',
    '去抖后广播 plus_guard_delta：level=strict、rev 递增',
    d3.length === 1 && d3[0].level === 'strict' && d3[0].rev > rev2,
    JSON.stringify(d3)
  )
  const rev3 = d3.length ? d3[0].rev : rev2

  /* R4：写同一档位（没变）→ 不产生多余增量帧 */
  frames.length = 0
  setLevel('strict')
  await H.wait(420)
  check('R4', '写同一档位不产生增量帧（基线与新值相同）', deltas().length === 0, JSON.stringify(deltas()))

  /* R5：再改一次（off）→ 又一次 delta，rev 继续递增 */
  frames.length = 0
  setLevel('off')
  await H.wait(420)
  const d5 = deltas()
  check(
    'R5',
    '再改档位（off）→ plus_guard_delta 带 off，rev 比上一份大',
    d5.length === 1 && d5[0].level === 'off' && d5[0].rev > rev3,
    JSON.stringify(d5)
  )
  const rev5 = d5.length ? d5[0].rev : rev3

  /* R6：外部改 config.json（模拟 config-watch：reload + publishConfigChanged）→ delta 带新值 */
  frames.length = 0
  writeCfg({ ...readCfg(), antiHandroll: { level: 'standard' } })
  const rr = AB.config.reloadConfigFromDisk()
  if (rr.ok) AB.config.publishConfigChanged({ keys: rr.changedKeys, source: 'external' })
  await H.wait(420)
  const d6 = deltas()
  check(
    'R6',
    '外部改 config.json → 广播 plus_guard_delta：level=standard、rev 递增',
    rr.ok === true &&
      rr.changedKeys.includes('antiHandroll') &&
      d6.length === 1 &&
      d6[0].level === 'standard' &&
      d6[0].rev > rev5,
    JSON.stringify({ rr, deltas: d6 })
  )

  /* R7：非法档位 → 按 off 下发（与 readGuardLevel 同一回落） */
  frames.length = 0
  setLevel('bogus')
  await H.wait(420)
  const d7 = deltas()
  check(
    'R7',
    '非法档位（bogus）按 off 下发（与桌面端 readGuardLevel 同一回落）',
    d7.length === 1 && d7[0].level === 'off',
    JSON.stringify(d7)
  )

  /* R8：adapter.stop() 之后不再推帧 */
  frames.length = 0
  await adapter.stop()
  setLevel('standard')
  await H.wait(420)
  check('R8', 'stop() 之后改档位不再广播帧', deltas().length === 0, JSON.stringify(deltas()))
}

const BREAK_WANT = {
  'stale-level': ['R1', 'R2'],
  'no-push': ['R3', 'R5', 'R7'],
  'no-external': ['R6'],
  'rev-fixed': ['R1', 'R2'],
  'no-caps': ['R1']
}

async function main() {
  console.log('=== S 静态（剥注释） ===')
  staticTests()
  console.log('\n=== R 运行时（真 adapter + 真 config） ===')
  try {
    await runtimeTests()
  } catch (e) {
    check('R0', '运行时用例整体跑通', false, (e && e.stack ? e.stack : String(e)).split('\n')[0])
  }
  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))
