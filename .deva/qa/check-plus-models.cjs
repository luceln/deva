#!/usr/bin/env node
/**
 * 判据：#112 第 6 步——模型设置的下发（快照 + 增量）与写入帧（provider / 模型 / 密钥）的后端侧。
 *
 * 覆盖：`plus_models` / `plus_models_delta`（快照与增量）、`plus_models_act` → `plus_models_act_result`。
 *
 * ## 守什么
 *
 *  1. **协议与接线**：`shared/remote-web-plus.ts` 有这三条服务端帧 + 两条客户端帧与 `PlusFeature` 的 `models`；
 *     adapter 在 hello / refresh 后紧跟待确认请求快照发模型设置快照、按配置 / 密钥变化去抖推增量；
 *     写操作分派在已认证检查之后；协议版本都不升（旧手机忽略新帧）。
 *  2. **快照字段**：provider 列表（id / 名称 / 类型 / 用途 / 协议 / 地址 / 启用 / 模型 / `hasKey` 布尔）、
 *     `activeModelId` / `activeEffort` / `secretsAvailable`；**不含任何密钥明文、不含 `keyMasked`、
 *     不含 `headers`**（自定义请求头可能带 Authorization 之类的敏感值）；脏数据条目被过滤。
 *  3. **增量**：只带变了的服务商（changed 整项覆盖）与删掉的（removed 给 id）；模型 / 推理档 / 加密可用性
 *     这类元字段全量；无变化不发；去抖；rev 单调；没连接不发、基线不动；没基线不发；stop 后不发。
 *  4. **写操作走与 PC 同一服务层**：provider / 模型写走 `mergeModelsPatch` + `setConfigDetailed`
 *     （与 `config:set` 同一路径，`removedProviders` / `removedModels` 声明删除、磁盘基准合并、冲突判定都在里面）；
 *     密钥写走 `secrets.ts` 的 `setSecret` / `deleteSecret`；非法入参、未知 provider / 模型、导入中都有明确回执。
 *  5. **密钥不泄露**：写密钥的回执只带 `hasKey` / `available`，帧里不含密钥原文；快照 / 增量不含明文与掩码；
 *     `secrets.json` 里只有密文；`secret.set` 留空（或全空白）= 不修改（同 PC）；`secret.delete` 幂等且不动启用态。
 *  6. **PC 端立刻刷新**：密钥写入后 `secrets.ts` 复用 `config:changed` 发伪键 `'secrets'`（注册了 IPC 转发后
 *     真能到窗口）；`config.ts` 的写盘通知 `onConfigWritten` 只给主进程内部订阅者，不转发渲染层（不制造刷新循环）。
 *  7. **旧端无 `models` 能力**：原版 `mobile/` 不引用这些帧（经通用扩展点接入）、onFrame 有 default 忽略未知帧。
 *  8. **反向注入**（`--break=`）：每个变体都要让至少一条断言红（见 BREAKS）。
 *
 * 用法：`node .deva/qa/check-plus-models.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'plus-models')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-plus-models-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })

const T = 1700000000000
const SECRET_M1 = 'sk-OLD-M1-SECRET-000'
const HEADER_AUTH = 'Bearer HEADER-SECRET-ABC'
const HEADER_KEY = 'HDR-KEY-SECRET-DEF'

const CFG = {
  theme: 'dark',
  models: {
    activeModelId: 'm1:gpt',
    activeEffort: 'high',
    providers: [
      {
        id: 'm1',
        name: '主服务商',
        kind: 'official',
        purpose: 'llm',
        accent: '#123456',
        adapter: 'openai',
        apiHost: 'https://api.example.com/v1',
        headers: { authorization: HEADER_AUTH, 'x-api-key': HEADER_KEY },
        docUrl: 'https://doc.example.com',
        enabled: true,
        models: [
          { id: 'gpt', name: 'GPT', enabled: true, tags: ['视觉'], contextWindow: 128000, maxOutput: 8192 },
          { id: 'gpt-mini', enabled: false }
        ]
      },
      {
        id: 'm2',
        name: '自定义',
        kind: 'custom',
        adapter: 'anthropic',
        apiHost: 'https://api2.example.com',
        enabled: false,
        models: []
      },
      {
        id: 'm3',
        name: '决策',
        purpose: 'decision',
        adapter: 'jev',
        apiHost: 'https://jev.example.com',
        enabled: false,
        threshold: 0.7,
        models: [{ id: 'jev', enabled: true }]
      },
      {
        id: 'm4',
        name: '脏模型列表',
        adapter: 'openai',
        apiHost: 'https://x.example.com',
        enabled: true,
        models: [{ noId: true }, null, { id: 'ok', enabled: true }]
      },
      { name: '没有 id 的脏数据' }
    ]
  }
}
fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify(CFG, null, 2))
// 密钥库用桩的加密格式（enc:<明文> 的 base64）：与 stub-electron 的 safeStorage 对得上
fs.writeFileSync(
  path.join(process.env.DEVA_HOME, 'secrets.json'),
  JSON.stringify({ m1: Buffer.from(`enc:${SECRET_M1}`, 'utf8').toString('base64') }, null, 2)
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
/* 键顺序无关的深比较（配置落盘会按自己的顺序写键，值一样就算一样） */
const canon = (v) => {
  if (Array.isArray(v)) return v.map(canon)
  if (v && typeof v === 'object') {
    const o = {}
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k])
    return o
  }
  return v
}
const eq = (n, a, e) => {
  const A = JSON.stringify(canon(a))
  const E = JSON.stringify(canon(e))
  A === E ? ok(n, A) : bad(n, `实际=${A} 期望=${E}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readDisk = () => JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'config.json'), 'utf8'))
const diskProvider = (id) => ((readDisk().models || {}).providers || []).find((p) => p && p.id === id) || null

/* ── 反向注入的锚点与改法（esbuild onLoad 改内存里的源码，不动磁盘） ─────────── */

const BREAKS = {
  'leak-headers': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [
      [
        '    models,\n    hasKey\n  }',
        '    models,\n    hasKey,\n    headers: raw.headers\n  }'
      ]
    ]
  },
  'no-has-key': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['    models,\n    hasKey\n  }', '    models,\n    hasKey: false\n  }']]
  },
  'delta-all': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['if (base.sigs.get(p.id) !== providerSig(p)) changed.push(p)', 'changed.push(p)']]
  },
  'no-removed': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['for (const id of base.sigs.keys()) if (!ids.has(id)) removed.push(id)', 'void ids']]
  },
  'rev-fixed': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['rev: ++this.rev,', 'rev: this.rev,']]
  },
  'always-send': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['if (!d.changed.length && !d.removed.length && !d.metaChanged) return', 'void d']]
  },
  'blank-clears': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [["  if (!key) {\n    // 留空 = 不修改", '  if (false) {\n    // 留空 = 不修改']]
  },
  'key-echo': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [
      [
        'return { ok: true, hasKey: await hasSecret(id), available: res.available }',
        'return { ok: true, hasKey: await hasSecret(id), available: res.available, key }'
      ]
    ]
  },
  'drop-headers': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['const nextP = { ...existing, ...patch }', 'const nextP = { ...patch, id, models: existing.models ?? [] }']]
  },
  'no-removed-models': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['if (extra.removedModels && Object.keys(extra.removedModels).length > 0) patch.removedModels = extra.removedModels', 'void extra.removedModels']]
  },
  'no-delete-secret-on-remove': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [['await deleteSecret(r.id)', 'void r.id']]
  },
  'no-auto-enable': {
    file: /remote[\\/]web[\\/]models\.ts$/,
    edits: [
      [
        '{ ...cur, models: nextModels, ...(addedNew && cur.enabled !== true ? { enabled: true } : {}) }',
        '{ ...cur, models: nextModels }'
      ]
    ]
  },
  'no-secrets-event': {
    file: /secrets\.ts$/,
    edits: [["publishConfigChanged({ keys: ['secrets'], source: 'external' })", 'void 0']]
  }
}

/* ── 构建 bundle（真 config / secrets / remote-web/models） ─────────────────── */

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as models from ${JSON.stringify(path.join(WEB, 'models.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`,
      `export * as sec from ${JSON.stringify(path.join(SVC, 'secrets.ts'))}`,
      `export * as rw from ${JSON.stringify(path.join(SHARED, 'remote-web.ts'))}`,
      `export * as rwp from ${JSON.stringify(path.join(SHARED, 'remote-web-plus.ts'))}`,
      `export * as electron from 'electron'`
    ].join('\n')
  )
  const plugins = []
  if (BREAK) {
    const spec = BREAKS[BREAK]
    if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: spec.file }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          for (const [from, to] of spec.edits) {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
            src = src.replace(from, to)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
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
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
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

/* ── 静态：协议帧、类型与 adapter 接线 ───────────────────────────────────────── */

function statics() {
  const rw = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web.ts'), 'utf8'))
  const rwp = stripComments(fs.readFileSync(path.join(SHARED, 'remote-web-plus.ts'), 'utf8'))
  const ad = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const md = stripComments(fs.readFileSync(path.join(WEB, 'models.ts'), 'utf8'))
  const cfg = stripComments(fs.readFileSync(path.join(SVC, 'config.ts'), 'utf8'))
  const sec = stripComments(fs.readFileSync(path.join(SVC, 'secrets.ts'), 'utf8'))

  yes(
    'A1 PlusFeature 多了 models（原有四项保留；#137 追加 display）',
    /export type PlusFeature = 'board' \| 'board-write' \| 'members' \| 'requests' \| 'models' \| 'display'(?: \| 'update')?(?: \| 'preview')?(?: \| '[a-z-]+')*/.test(rwp)
  )
  yes(
    'A2 有 plus_models 请求帧（rid?）与 plus_models_act 请求帧（rid / act: PlusModelsAct）',
    /\|\s*\{\s*t:\s*'plus_models';\s*rid\?:\s*string\s*\}/.test(rwp) &&
      /\|\s*\{\s*t:\s*'plus_models_act';\s*rid:\s*string;\s*act:\s*PlusModelsAct\s*\}/.test(rwp)
  )
  yes(
    'A3 有 plus_models 快照帧（rid? / rev / providers / activeModelId / activeEffort / secretsAvailable）',
    /\|\s*\{\s*t:\s*'plus_models'[\s;]+rid\?:\s*string[\s;]+rev:\s*number[\s;]+providers:\s*PlusProvider\[\][\s;]+activeModelId:\s*string \| null[\s;]+activeEffort:\s*EffortLevel[\s;]+secretsAvailable:\s*boolean[\s;]*\}/.test(
      rwp
    )
  )
  yes(
    'A4 有 plus_models_delta 增量帧（rev / changed / removed / 元字段全量）',
    /\|\s*\{\s*t:\s*'plus_models_delta'[\s;]+rev:\s*number[\s;]+changed:\s*PlusProvider\[\][\s;]+removed:\s*string\[\][\s;]+activeModelId:\s*string \| null[\s;]+activeEffort:\s*EffortLevel[\s;]+secretsAvailable:\s*boolean[\s;]*\}/.test(
      rwp
    )
  )
  yes(
    'A5 有 plus_models_act_result 回执帧（rid / result: PlusModelsActResult）',
    /\|\s*\{\s*t:\s*'plus_models_act_result';\s*rid:\s*string;\s*result:\s*PlusModelsActResult\s*\}/.test(rwp)
  )
  /* 注释已在读入时剥掉（`stripComments`），这里只切出 PlusProvider 的类型正文
     （块尾会带上下一个类型的文档注释，里面的「headers 不进协议」不是字段） */
  const provBlock = rwp.slice(rwp.indexOf('export interface PlusProvider {'), rwp.indexOf('export interface PlusProviderInput'))
  /* 注：注释里会提到「不下发 keyMasked」，所以这里查的是「字段」形态（`keyMasked:` / `keyMasked?:`），
     运行时快照的 JSON 断言在 B6。 */
  yes(
    'A6 PlusProvider 有 hasKey 布尔，且不含 headers / keyMasked 字段；协议与 models.ts 里没有 keyMasked 字段',
    /hasKey:\s*boolean/.test(provBlock) &&
      !/headers/.test(provBlock) &&
      !/keyMasked/.test(provBlock) &&
      !/keyMasked\s*[?:]/.test(rwp) &&
      !/keyMasked\s*[?:]/.test(md)
  )
  const actBlock = rwp.slice(rwp.indexOf('export type PlusModelsAct ='), rwp.indexOf('export type PlusModelsError'))
  yes(
    'A7 PlusModelsAct 六种操作齐全（provider.save / provider.remove / model.save / model.remove / secret.set / secret.delete）',
    ["op: 'provider.save'", "op: 'provider.remove'", "op: 'model.save'", "op: 'model.remove'", "op: 'secret.set'", "op: 'secret.delete'"].every((k) =>
      actBlock.includes(k)
    )
  )
  yes(
    'A8 PlusModelsError 含 bad-action / not-found / invalid / unavailable / store-unreadable / busy / write-failed / error',
    ['bad-action', 'not-found', 'invalid', 'unavailable', 'store-unreadable', 'busy', 'write-failed', 'error'].every((k) =>
      new RegExp(`\\|\\s*'${k}'`).test(rwp.slice(rwp.indexOf('export type PlusModelsError'), rwp.indexOf('export type PlusModelsActResult')))
    )
  )
  yes('A9 协议不升版（PLUS_PROTOCOL_VERSION / WEB_PROTOCOL_VERSION 仍为 1）', /export const WEB_PROTOCOL_VERSION = 1\b/.test(rw) && /export const PLUS_PROTOCOL_VERSION = 1\b/.test(rwp))
  yes(
    'A10 caps 声明 models 能力（原四项保留；#137 追加 display）',
    /features:\s*\['board',\s*'board-write',\s*'members',\s*'requests',\s*'models',\s*'display'(?:,\s*'update')?(?:,\s*'preview')?(?:,\s*'update')?(?:,\s*'[a-z-]+')*\]/.test(ad)
  )
  yes(
    'A11 adapter 分派 plus_models / plus_models_act 到 modelsFeed 与 handlePlusModelsAct',
    /case 'plus_models':\s*\n\s*return this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\), typeof f\.rid === 'string' \? f\.rid : undefined\)/.test(ad) &&
      /case 'plus_models_act':\s*\n\s*return handlePlusModelsAct\(\(f\) => conn\.send\(f\), f\.rid, f\.act\)/.test(ad)
  )
  const authAt = ad.indexOf('if (!did) return conn.close()')
  const caseAt = ad.indexOf("case 'plus_models':")
  yes('A12 模型设置帧的分派在已认证连接检查之后', authAt > 0 && caseAt > authAt, `auth=${authAt} case=${caseAt}`)
  const snapCalls = ad.match(/this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)/g) || []
  const awaitSnap = ad.match(/await this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/g) || []
  const pushCalls = ad.match(/await this\.pushPlusSnapshot\(conn\)/g) || []
  yes(
    'A13 模型设置快照两处发：pushPlusSnapshot 里 await 一次（hello / refresh 共用）、plus_models 请求一次',
    snapCalls.length === 2 && awaitSnap.length === 1 && pushCalls.length === 2,
    `快照=${snapCalls.length} await=${awaitSnap.length} 调用=${pushCalls.length}`
  )
  yes(
    'A14 模型快照 await 且排在待确认请求快照之后，hello 与 refresh 都走 pushPlusSnapshot',
    /this\.requestsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)\n\s*await this\.modelsFeed\.snapshotTo\(\(f\) => conn\.send\(f\)\)/.test(ad) &&
      pushCalls.length === 2
  )
  yes(
    'A15 订阅配置 / 密钥变化（onConfigChanged + onConfigWritten）并 stop 里停 feed',
    /onConfigChanged\(\(p\) => \{\s*\n\s*if \(modelsChangedByKeys\(p\.keys\)\) this\.modelsFeed\.schedule\(\)\s*\n\s*\}\)/.test(ad) &&
      /onConfigWritten\(\(\) => this\.modelsFeed\.schedule\(\)\)/.test(ad) &&
      /this\.modelsFeed\.stop\(\)/.test(ad)
  )
  yes(
    'A16 models.ts 走同一服务层：mergeModelsPatch + setConfigDetailed（同 config:set）、setSecret / deleteSecret；不调 readSecret',
    /import \{ getConfig, isConfigHeld, mergeModelsPatch, setConfigDetailed \} from '\.\.\/\.\.\/config'/.test(md) &&
      /setConfigDetailed\(mergeModelsPatch\(patch\)\)/.test(md) &&
      /import \{ deleteSecret, hasSecret, setSecret \} from '\.\.\/\.\.\/secrets'/.test(md) &&
      /await setSecret\(id, key\)/.test(md) &&
      /await deleteSecret\(id\)/.test(md) &&
      !/readSecret\s*\(/.test(md) &&
      !/readSecret/.test(md.slice(md.indexOf("from '../../secrets'") - 80, md.indexOf("from '../../secrets'")))
  )
  yes(
    'A17 config.ts：写盘成功后发 onConfigWritten，且不接进 config:changed 转发（不制造刷新循环）',
    /publishConfigWritten\(\)\n\s*return \{ ok: true \}/.test(cfg) &&
      /export function onConfigWritten/.test(cfg) &&
      !/onConfigWritten/.test(cfg.slice(cfg.indexOf('export function registerConfigIpc')))
  )
  /* IPC 转发服务层：按通道名切出各自 handler 的实参（从通道名到下一个 `ipcMain.handle` 之前）。
     不在整份 secrets.ts 上开 `[\s\S]{0,N}` 长度窗口 —— 窗口大小调不准，还会跨到别的通道去。 */
  const handlerSeg = (src, ch) => {
    const at = src.indexOf(`'${ch}'`)
    const nxt = at >= 0 ? src.indexOf('ipcMain.handle', at + 1) : -1
    return at >= 0 ? src.slice(at, nxt < 0 ? undefined : nxt) : ''
  }
  const setSeg = handlerSeg(sec, 'secrets:set')
  const delSeg = handlerSeg(sec, 'secrets:delete')
  yes(
    'A18 secrets.ts：publishSecretsChanged 复用 publishConfigChanged 发伪键 secrets，写 / 删 / 整体替换 / 按前缀删都发；IPC 转发服务层',
    /publishConfigChanged\(\{ keys: \['secrets'\], source: 'external' \}\)/.test(sec) &&
      (sec.match(/publishSecretsChanged\(\)/g) || []).length >= 5 &&
      /setSecret\(providerId, key\)/.test(setSeg) &&
      /await deleteSecret\(providerId\)/.test(delSeg)
  )
  /* 原版 mobile/ 不引用 plus 模型设置帧（经通用扩展点接入）；旧手机靠 onFrame 的 default 忽略不认识的帧。 */
  const mobileDir = path.join(SRC, 'mobile')
  const hits = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(ent.name)) {
        const src = stripComments(fs.readFileSync(full, 'utf8'))
        if (/plus_models|plus_caps/.test(src)) hits.push(path.relative(SRC, full))
      }
    }
  }
  walk(mobileDir)
  yes('A19 原版 mobile/ 不引用 plus 模型设置帧（经通用扩展点接入）', hits.length === 0, hits.join(','))
  const appTsx = stripComments(fs.readFileSync(path.join(mobileDir, 'App.tsx'), 'utf8'))
  yes('A20 旧手机的 onFrame 有 default 分支（不认识的帧直接忽略）', /const onFrame[\s\S]*?switch \(f\.t\) \{[\s\S]*?default:/.test(appTsx))
}

/* ── 运行时 ─────────────────────────────────────────────────────────────────── */

async function main() {
  console.log(`[check-plus-models] ${BREAK ? `反向注入 --break=${BREAK}` : '正常'}`)
  console.log('\n-- A. 静态：协议、类型与接线 --')
  statics()

  const M = await build()
  const MD = M.models
  const CFG_MOD = M.config
  const SEC = M.sec

  const act = async (rid, a) => {
    const out = []
    await MD.handlePlusModelsAct((x) => out.push(x), rid, a)
    return out
  }
  const actResult = async (rid, a) => {
    const out = await act(rid, a)
    return { frame: out[0] || {}, result: (out[0] || {}).result || {} }
  }

  /* ── B. 快照与字段 ─────────────────────────────────────────────────────── */
  console.log('\n-- B. 快照与字段 --')
  {
    const st = await MD.readModelsState()
    eq(
      'B1 provider 列表：四个合法条目（没有 id 的脏数据被过滤）',
      st.providers.map((p) => p.id),
      ['m1', 'm2', 'm3', 'm4']
    )
    const m1 = st.providers.find((p) => p.id === 'm1') || {}
    eq(
      'B2 m1 字段：名称 / 类型 / 用途 / 协议 / 地址 / 启用 / 文档 / 品牌色 / 模型 / hasKey',
      {
        name: m1.name,
        kind: m1.kind,
        purpose: m1.purpose,
        adapter: m1.adapter,
        apiHost: m1.apiHost,
        enabled: m1.enabled,
        docUrl: m1.docUrl,
        accent: m1.accent,
        hasKey: m1.hasKey,
        models: m1.models
      },
      {
        name: '主服务商',
        kind: 'official',
        purpose: 'llm',
        adapter: 'openai',
        apiHost: 'https://api.example.com/v1',
        enabled: true,
        docUrl: 'https://doc.example.com',
        accent: '#123456',
        hasKey: true,
        models: [
          { id: 'gpt', name: 'GPT', enabled: true, tags: ['视觉'], contextWindow: 128000, maxOutput: 8192 },
          { id: 'gpt-mini', name: 'gpt-mini', enabled: false }
        ]
      }
    )
    const m2 = st.providers.find((p) => p.id === 'm2') || {}
    const m3 = st.providers.find((p) => p.id === 'm3') || {}
    const m4 = st.providers.find((p) => p.id === 'm4') || {}
    eq(
      'B3 m2 没密钥 / 未启用；m3 决策用途带阈值；m4 脏模型被过滤只留合法的',
      {
        m2: { hasKey: m2.hasKey, enabled: m2.enabled, kind: m2.kind },
        m3: { purpose: m3.purpose, threshold: m3.threshold, models: m3.models },
        m4: { models: m4.models }
      },
      {
        m2: { hasKey: false, enabled: false, kind: 'custom' },
        m3: { purpose: 'decision', threshold: 0.7, models: [{ id: 'jev', name: 'jev', enabled: true }] },
        m4: { models: [{ id: 'ok', name: 'ok', enabled: true }] }
      }
    )
    eq(
      'B4 元字段：activeModelId / activeEffort / secretsAvailable',
      { activeModelId: st.activeModelId, activeEffort: st.activeEffort, secretsAvailable: st.secretsAvailable },
      { activeModelId: 'm1:gpt', activeEffort: 'high', secretsAvailable: true }
    )
    yes(
      'B5 快照不含 headers / keyMasked（敏感请求头与掩码都不在协议里）',
      st.providers.every((p) => !('headers' in p) && !('keyMasked' in p))
    )
    const json = JSON.stringify(st)
    yes(
      'B6 快照 JSON 不含密钥明文、请求头敏感值、keyMasked',
      [SECRET_M1, HEADER_AUTH, HEADER_KEY, 'sk-OLD', 'Bearer', 'keyMasked'].every((x) => !json.includes(x))
    )
    const f = MD.snapshotFrame(st, 7, 'rid-1')
    eq(
      'B7 快照帧形状（t / rid / rev / providers / 元字段）',
      { t: f.t, rid: f.rid, rev: f.rev, n: f.providers.length, activeModelId: f.activeModelId, activeEffort: f.activeEffort, secretsAvailable: f.secretsAvailable },
      { t: 'plus_models', rid: 'rid-1', rev: 7, n: 4, activeModelId: 'm1:gpt', activeEffort: 'high', secretsAvailable: true }
    )
    const f2 = MD.snapshotFrame(st, 8)
    yes('B8 不带 rid 的快照帧里没有 rid 键', !('rid' in f2) && f2.rev === 8)
  }

  /* ── C. 增量与 Feed ───────────────────────────────────────────────────── */
  console.log('\n-- C. 增量与 Feed --')
  {
    const stA = await MD.readModelsState()
    const baseA = MD.baselineOf(stA)
    eq('C1 无变化 → changed / removed 都空、metaChanged=false', MD.diffModels(baseA, stA), { changed: [], removed: [], metaChanged: false })

    const frames = []
    let online = true
    const feed = new MD.ModelsFeed(() => (online ? (f) => frames.push(f) : null))
    await feed.snapshotTo((f) => frames.push(f))
    eq('C2 快照发 rev=1 且带全部服务商', { t: frames[0].t, rev: frames[0].rev, n: frames[0].providers.length }, { t: 'plus_models', rev: 1, n: 4 })
    feed.schedule()
    await sleep(380)
    eq('C3 无变化 schedule 不发帧', frames.length, 1)

    const r4 = await actResult('rid-c4', { op: 'provider.save', provider: { id: 'm4', name: '改名后的 m4' } })
    yes('C4a 改 m4 名称写成功', r4.result.ok === true, JSON.stringify(r4.result))
    feed.schedule()
    await sleep(380)
    const d1 = frames[1] || {}
    eq(
      'C4b 变化后发 delta（rev=2，changed 只带 m4，removed 空）',
      { t: d1.t, rev: d1.rev, ids: (d1.changed || []).map((p) => p.id), name: ((d1.changed || [])[0] || {}).name, removed: d1.removed },
      { t: 'plus_models_delta', rev: 2, ids: ['m4'], name: '改名后的 m4', removed: [] }
    )

    const r5 = await actResult('rid-c5', { op: 'provider.remove', id: 'm3' })
    yes('C5a 删 m3 写成功', r5.result.ok === true, JSON.stringify(r5.result))
    feed.schedule()
    await sleep(380)
    const d2 = frames[2] || {}
    eq('C5b delta（rev=3）：removed 带 m3，changed 空', { rev: d2.rev, changed: d2.changed, removed: d2.removed }, { rev: 3, changed: [], removed: ['m3'] })

    const r6 = await actResult('rid-c6', { op: 'secret.set', providerId: 'm2', key: 'sk-FEED-KEY-111' })
    yes('C6a 给 m2 写密钥成功', r6.result.ok === true && r6.result.hasKey === true, JSON.stringify(r6.result))
    feed.schedule()
    await sleep(380)
    const d3 = frames[3] || {}
    const p2 = (d3.changed || [])[0] || {}
    eq(
      'C6b delta（rev=4）：changed 带 m2（hasKey 变 true、密钥写入后自动启用）',
      { rev: d3.rev, ids: (d3.changed || []).map((p) => p.id), hasKey: p2.hasKey, enabled: p2.enabled, removed: d3.removed },
      { rev: 4, ids: ['m2'], hasKey: true, enabled: true, removed: [] }
    )

    const cur = JSON.parse(JSON.stringify(CFG_MOD.getConfig().models))
    const w = CFG_MOD.setConfigDetailed({ models: { ...cur, activeEffort: 'low' } })
    yes('C7a 改 activeEffort 写盘成功', w.ok === true, JSON.stringify(w))
    feed.schedule()
    await sleep(380)
    const d4 = frames[4] || {}
    eq(
      'C7b 只有元字段变化也发 delta（rev=5，changed / removed 空，activeEffort 更新）',
      { rev: d4.rev, changed: d4.changed, removed: d4.removed, activeEffort: d4.activeEffort },
      { rev: 5, changed: [], removed: [], activeEffort: 'low' }
    )

    await actResult('rid-c8', { op: 'provider.save', provider: { id: 'm4', name: '再改一次' } })
    /* 连打两次 schedule：去抖后只发一帧 */
    feed.schedule()
    feed.schedule()
    await sleep(380)
    const d5 = frames[5] || {}
    eq(
      'C8 再次变化 → rev 单调增（6）；连打两次 schedule 只发一帧',
      { t: d5.t, rev: d5.rev, ids: (d5.changed || []).map((p) => p.id), frames: frames.length },
      { t: 'plus_models_delta', rev: 6, ids: ['m4'], frames: 6 }
    )

    online = false
    await actResult('rid-c9', { op: 'provider.save', provider: { id: 'm4', name: '离线时改的' } })
    feed.schedule()
    await sleep(380)
    eq('C9 没连接时不发帧（基线不动）', frames.length, 6)
    online = true
    feed.schedule()
    await sleep(380)
    const d6 = frames[6] || {}
    eq('C10 连接恢复后补发离线期间的变化（rev 继续增）', { rev: d6.rev, ids: (d6.changed || []).map((p) => p.name) }, { rev: 7, ids: ['离线时改的'] })

    feed.stop()
    await actResult('rid-c11', { op: 'provider.save', provider: { id: 'm4', name: '停掉后改的' } })
    feed.schedule()
    await sleep(380)
    eq('C11 stop 后不再发帧', frames.length, 7)
  }
  {
    const frames = []
    const feed = new MD.ModelsFeed(() => (f) => frames.push(f))
    /* 没发过快照（无基线）：即使有变化也不发 */
    feed.schedule()
    await sleep(380)
    eq('C12 没基线（没发过快照）不推增量', frames.length, 0)
    feed.stop()
  }
  eq(
    'C13 modelsChangedByKeys：只认 models / secrets',
    {
      models: MD.modelsChangedByKeys(['models']),
      secrets: MD.modelsChangedByKeys(['secrets']),
      both: MD.modelsChangedByKeys(['personas', 'models']),
      other: MD.modelsChangedByKeys(['personas', 'layout'])
    },
    { models: true, secrets: true, both: true, other: false }
  )
  {
    const changed = []
    const written = []
    const offA = CFG_MOD.onConfigChanged((p) => changed.push(p))
    const offB = CFG_MOD.onConfigWritten(() => written.push(1))
    const r = await actResult('rid-c14', { op: 'secret.set', providerId: 'm2', key: 'sk-C14-KEY-222' })
    yes('C14a 写密钥成功', r.result.ok === true)
    eq('C14b 密钥变化经 config:changed 发伪键 secrets（PC 端据此重读密钥状态）', changed, [{ keys: ['secrets'], source: 'external' }])
    changed.length = 0
    written.length = 0
    const r2 = await actResult('rid-c15', { op: 'provider.save', provider: { id: 'm2', name: '改名 m2' } })
    yes('C15a 改服务商成功', r2.result.ok === true)
    eq('C15b 配置写盘触发 onConfigWritten（手机端增量靠它），且不发 config:changed（不制造刷新循环）', { changed, written: written.length }, { changed: [], written: 1 })
    offA()
    offB()
  }

  /* ── D. 写操作（provider / 模型） ──────────────────────────────────────── */
  console.log('\n-- D. 写操作（provider / 模型） --')
  {
    const r = await actResult('rid-d1', {
      op: 'provider.save',
      provider: { id: 'm1', name: '主服务商改名', apiHost: 'https://new.example.com/v1' }
    })
    eq('D1a 改已有服务商：ok', { t: r.frame.t, rid: r.frame.rid, ok: r.result.ok }, { t: 'plus_models_act_result', rid: 'rid-d1', ok: true })
    const p = diskProvider('m1') || {}
    eq(
      'D1b 落盘：改了 name / apiHost，headers / accent / docUrl / 模型 / 启用态原样保留',
      {
        name: p.name,
        apiHost: p.apiHost,
        headers: p.headers,
        accent: p.accent,
        docUrl: p.docUrl,
        enabled: p.enabled,
        models: (p.models || []).map((m) => m.id)
      },
      {
        name: '主服务商改名',
        apiHost: 'https://new.example.com/v1',
        headers: { authorization: HEADER_AUTH, 'x-api-key': HEADER_KEY },
        accent: '#123456',
        docUrl: 'https://doc.example.com',
        enabled: true,
        models: ['gpt', 'gpt-mini']
      }
    )
    eq('D1c activeModelId 仍指向还启用的 m1:gpt（没被动）', readDisk().models.activeModelId, 'm1:gpt')

    const r2 = await actResult('rid-d2', {
      op: 'provider.save',
      provider: { id: 'custom-1', name: '新服务商', adapter: 'openai', apiHost: 'https://c.example.com' }
    })
    const c1 = diskProvider('custom-1') || {}
    eq(
      'D2 新建服务商：默认 custom / llm / 未启用 / 空模型',
      { ok: r2.result.ok, kind: c1.kind, purpose: c1.purpose, enabled: c1.enabled, models: c1.models },
      { ok: true, kind: 'custom', purpose: 'llm', enabled: false, models: [] }
    )

    const before = (readDisk().models.providers || []).length
    const bads = [
      ['缺 apiHost', { op: 'provider.save', provider: { id: 'custom-bad1', name: 'x', adapter: 'openai' } }],
      ['不认识的 adapter', { op: 'provider.save', provider: { id: 'custom-bad2', name: 'x', adapter: 'grpc', apiHost: 'https://a.example.com' } }],
      ['id 含冒号', { op: 'provider.save', provider: { id: 'bad:id', name: 'x', adapter: 'openai', apiHost: 'https://a.example.com' } }],
      ['apiHost 非 http(s)', { op: 'provider.save', provider: { id: 'custom-bad3', name: 'x', adapter: 'openai', apiHost: 'ftp://a.example.com' } }],
      ['threshold 超界', { op: 'provider.save', provider: { id: 'm1', threshold: 2 } }],
      ['enabled 不是布尔', { op: 'provider.save', provider: { id: 'm1', enabled: 'yes' } }],
      ['provider 形状不对', { op: 'provider.save', provider: 'x' }]
    ]
    const badResults = []
    for (const [name, a] of bads) {
      const out = await actResult('rid-bad', a)
      badResults.push(`${name}=${out.result.ok ? 'ok' : out.result.error}`)
    }
    eq(
      'D3 非法 provider 全部拒绝（invalid），配置未变',
      { results: badResults, count: (readDisk().models.providers || []).length },
      { results: bads.map(([n]) => `${n}=invalid`), count: before }
    )

    const r4 = await actResult('rid-d4', {
      op: 'model.save',
      providerId: 'm1',
      models: [{ id: 'gpt-mini', name: 'Mini', enabled: true, tags: ['快'], contextWindow: 64000, maxOutput: 2048 }]
    })
    const gptMini = ((diskProvider('m1') || {}).models || []).find((m) => m.id === 'gpt-mini') || {}
    eq(
      'D4 改模型（按 id 原地替换）：名称 / 启用 / 标签 / 覆盖值落盘，其它模型不动',
      { ok: r4.result.ok, mini: gptMini, gpt: ((diskProvider('m1') || {}).models || []).find((m) => m.id === 'gpt') || {} },
      {
        ok: true,
        mini: { id: 'gpt-mini', name: 'Mini', enabled: true, tags: ['快'], contextWindow: 64000, maxOutput: 2048 },
        gpt: { id: 'gpt', name: 'GPT', enabled: true, tags: ['视觉'], contextWindow: 128000, maxOutput: 8192 }
      }
    )

    const r5 = await actResult('rid-d5', {
      op: 'model.save',
      providerId: 'm1',
      models: [{ id: 'gpt-mini', name: 'Mini2', contextWindow: null }]
    })
    const mini2 = ((diskProvider('m1') || {}).models || []).find((m) => m.id === 'gpt-mini') || {}
    eq(
      'D5 contextWindow: null = 清除覆盖（删键，不残留 null）；没给的字段沿用原值',
      { ok: r5.result.ok, mini: mini2 },
      { ok: true, mini: { id: 'gpt-mini', name: 'Mini2', enabled: true, tags: ['快'], maxOutput: 2048 } }
    )

    const badModels = [
      ['空数组', { op: 'model.save', providerId: 'm1', models: [] }],
      ['未知服务商', { op: 'model.save', providerId: 'nope', models: [{ id: 'a' }] }],
      ['空模型 id', { op: 'model.save', providerId: 'm1', models: [{ id: '  ' }] }],
      ['contextWindow 非法', { op: 'model.save', providerId: 'm1', models: [{ id: 'gpt', contextWindow: 1.5 }] }],
      ['tags 不是数组', { op: 'model.save', providerId: 'm1', models: [{ id: 'gpt', tags: 'x' }] }]
    ]
    const badModelResults = []
    for (const [name, a] of badModels) {
      const out = await actResult('rid-bad', a)
      badModelResults.push(`${name}=${out.result.ok ? 'ok' : out.result.error}`)
    }
    eq(
      'D6 非法模型写全部拒绝（invalid / not-found）',
      badModelResults,
      ['空数组=invalid', '未知服务商=not-found', '空模型 id=invalid', 'contextWindow 非法=invalid', 'tags 不是数组=invalid']
    )

    const r7 = await actResult('rid-d7', { op: 'model.remove', providerId: 'm1', modelIds: ['gpt-mini'] })
    eq(
      'D7 删模型：真的从磁盘消失（不被合并补回），gpt 仍在',
      { ok: r7.result.ok, ids: ((diskProvider('m1') || {}).models || []).map((m) => m.id) },
      { ok: true, ids: ['gpt'] }
    )
    const r7b = await actResult('rid-d7b', { op: 'model.remove', providerId: 'm1', modelIds: ['no-such-model'] })
    eq('D7b 删不存在的模型 → not-found', { ok: r7b.result.ok, error: r7b.result.error }, { ok: false, error: 'not-found' })

    /* 自动启用：给未启用的服务商加模型 → 服务商跟着启用（同 PC 的 addModels） */
    const r8 = await actResult('rid-d8', { op: 'model.save', providerId: 'custom-1', models: [{ id: 'c1-model' }] })
    const c1After = diskProvider('custom-1') || {}
    eq(
      'D8 新增模型：默认启用，且自动启用该服务商',
      { ok: r8.result.ok, enabled: c1After.enabled, models: c1After.models },
      { ok: true, enabled: true, models: [{ id: 'c1-model', name: 'c1-model', enabled: true }] }
    )

    /* 删服务商：连密钥一起删；activeModelId 悬空时改选第一个可用模型 */
    const r9 = await actResult('rid-d9', { op: 'provider.remove', id: 'm1' })
    const secRead = await SEC.readSecret('m1')
    eq(
      'D9a 删 m1：服务商没了、它的密钥也删了（同 PC 的 removeProvider）',
      { ok: r9.result.ok, gone: diskProvider('m1') === null, secretKind: secRead.kind },
      { ok: true, gone: true, secretKind: 'absent' }
    )
    eq(
      'D9b activeModelId 原指向 m1:gpt，悬空后改选第一个可用模型（m4:ok，m2 没有模型）',
      readDisk().models.activeModelId,
      'm4:ok'
    )
    const r10 = await actResult('rid-d10', { op: 'provider.remove', id: 'no-such' })
    eq('D10 删不存在的服务商 → not-found', { ok: r10.result.ok, error: r10.result.error }, { ok: false, error: 'not-found' })
  }

  /* ── E. 密钥 ──────────────────────────────────────────────────────────── */
  console.log('\n-- E. 密钥 --')
  {
    const r0 = await actResult('rid-e0', { op: 'provider.save', provider: { id: 'custom-2', name: '密钥测试', adapter: 'openai', apiHost: 'https://k.example.com' } })
    yes('E0 建一个未启用的服务商 custom-2', r0.result.ok === true && (diskProvider('custom-2') || {}).enabled === false)

    const blank1 = await actResult('rid-e1', { op: 'secret.set', providerId: 'custom-2', key: '' })
    const blank2 = await actResult('rid-e1b', { op: 'secret.set', providerId: 'custom-2', key: '   ' })
    eq(
      'E1 留空（或全空白）= 不修改：ok、hasKey=false、不新建密钥、不启用服务商',
      {
        a: { ok: blank1.result.ok, hasKey: blank1.result.hasKey },
        b: { ok: blank2.result.ok, hasKey: blank2.result.hasKey },
        kind: (await SEC.readSecret('custom-2')).kind,
        enabled: (diskProvider('custom-2') || {}).enabled
      },
      { a: { ok: true, hasKey: false }, b: { ok: true, hasKey: false }, kind: 'absent', enabled: false }
    )

    const KEY_A = 'sk-SECRET-ALPHA-999'
    const r2 = await actResult('rid-e2', { op: 'secret.set', providerId: 'custom-2', key: KEY_A })
    const frameJson = JSON.stringify(r2.frame)
    eq(
      'E2a 写密钥回执：只有 ok / hasKey / available，不含 key 字段',
      { t: r2.frame.t, rid: r2.frame.rid, result: r2.result, keys: Object.keys(r2.result).sort() },
      { t: 'plus_models_act_result', rid: 'rid-e2', result: { ok: true, hasKey: true, available: true }, keys: ['available', 'hasKey', 'ok'] }
    )
    yes('E2b 回执帧 JSON 里不含密钥原文', !frameJson.includes(KEY_A) && !frameJson.includes('sk-SECRET'))
    const secA = await SEC.readSecret('custom-2')
    yes('E2c 密钥真写进去了（主进程内可解密出刚写的值）', secA.kind === 'ok' && secA.value === KEY_A, JSON.stringify(secA.kind))
    const secFile = fs.readFileSync(path.join(process.env.DEVA_HOME, 'secrets.json'), 'utf8')
    yes('E2d secrets.json 里只有密文，没有明文', !secFile.includes(KEY_A) && !secFile.includes('sk-SECRET'))
    const st2 = await MD.readModelsState()
    const p2 = st2.providers.find((p) => p.id === 'custom-2') || {}
    eq('E2e 快照里 custom-2 hasKey=true 且自动启用（同 PC 的 setApiKey）', { hasKey: p2.hasKey, enabled: p2.enabled }, { hasKey: true, enabled: true })
    yes('E2f 快照 JSON 里仍不含密钥原文', !JSON.stringify(st2).includes(KEY_A))

    const KEY_B = 'sk-SECRET-BETA-888'
    const r3 = await actResult('rid-e3', { op: 'secret.set', providerId: 'custom-2', key: KEY_B })
    const secB = await SEC.readSecret('custom-2')
    yes('E3 覆盖密钥：回执 ok/hasKey，读回新值', r3.result.ok === true && r3.result.hasKey === true && secB.kind === 'ok' && secB.value === KEY_B && !JSON.stringify(r3.frame).includes(KEY_B))

    const r4 = await actResult('rid-e4', { op: 'secret.set', providerId: 'custom-2', key: '' })
    const secAfterBlank = await SEC.readSecret('custom-2')
    eq(
      'E4 已配置密钥后再留空：不修改（仍是旧值）',
      { ok: r4.result.ok, hasKey: r4.result.hasKey, value: secAfterBlank.kind === 'ok' ? secAfterBlank.value : null },
      { ok: true, hasKey: true, value: KEY_B }
    )

    process.env.TEST_NO_ENCRYPTION = '1'
    const r5 = await actResult('rid-e5', { op: 'secret.set', providerId: 'custom-2', key: 'sk-NOENC' })
    delete process.env.TEST_NO_ENCRYPTION
    const secAfterNoEnc = await SEC.readSecret('custom-2')
    eq(
      'E5 本机没有可用加密存储 → unavailable，原密钥不变',
      { ok: r5.result.ok, error: r5.result.error, value: secAfterNoEnc.kind === 'ok' ? secAfterNoEnc.value : null },
      { ok: false, error: 'unavailable', value: KEY_B }
    )

    const r6 = await actResult('rid-e6', { op: 'secret.delete', providerId: 'custom-2' })
    const secGone = await SEC.readSecret('custom-2')
    eq(
      'E6 删密钥：ok / hasKey=false，读回 absent；启用态不动',
      { ok: r6.result.ok, hasKey: r6.result.hasKey, kind: secGone.kind, enabled: (diskProvider('custom-2') || {}).enabled },
      { ok: true, hasKey: false, kind: 'absent', enabled: true }
    )
    const r7 = await actResult('rid-e7', { op: 'secret.delete', providerId: 'custom-2' })
    eq('E7 删密钥幂等（再删一次仍 ok / hasKey=false）', { ok: r7.result.ok, hasKey: r7.result.hasKey }, { ok: true, hasKey: false })

    const r8a = await actResult('rid-e8', { op: 'secret.set', providerId: 'nope', key: 'sk-X' })
    const r8b = await actResult('rid-e8', { op: 'secret.delete', providerId: 'nope' })
    const r8c = await actResult('rid-e8', { op: 'secret.set', providerId: '', key: 'sk-X' })
    eq(
      'E8 未知服务商 / 空 providerId 被拒',
      [r8a.result.error, r8b.result.error, r8c.result.error],
      ['not-found', 'not-found', 'invalid']
    )

    /* 密钥库损坏：写密钥必须被拒（不能拿空库覆盖掉还能救的文件） */
    const goodFile = fs.readFileSync(path.join(process.env.DEVA_HOME, 'secrets.json'), 'utf8')
    fs.writeFileSync(path.join(process.env.DEVA_HOME, 'secrets.json'), '{bad json')
    SEC.resetForRestore()
    const r9 = await actResult('rid-e9', { op: 'secret.set', providerId: 'custom-1', key: 'sk-CORRUPT' })
    const stillBad = fs.readFileSync(path.join(process.env.DEVA_HOME, 'secrets.json'), 'utf8')
    eq(
      'E9 密钥库损坏时写密钥被拒（store-unreadable），文件原样不动',
      { ok: r9.result.ok, error: r9.result.error, untouched: stillBad === '{bad json' },
      { ok: false, error: 'store-unreadable', untouched: true }
    )
    fs.writeFileSync(path.join(process.env.DEVA_HOME, 'secrets.json'), goodFile)
    SEC.resetForRestore()
  }

  /* ── F. PC 端广播（config:changed 转发） ─────────────────────────────── */
  console.log('\n-- F. PC 端刷新广播 --')
  {
    const sent = M.electron.__test.sent
    const ipc = M.electron.__test.ipcHandlers
    CFG_MOD.registerConfigIpc(() => ({
      isDestroyed: () => false,
      webContents: {
        send: (channel, payload) => sent.push({ channel, payload })
      }
    }))
    SEC.registerSecretsIpc()
    sent.length = 0
    const r = await ipc.get('secrets:set')(null, 'custom-1', 'sk-IPC-KEY-777')
    const cfgEv = sent.filter((x) => x.channel === 'config:changed')
    eq(
      'F1 IPC secrets:set 走 setSecret：返回 ok/available，并向渲染层发 config:changed（伪键 secrets）',
      { result: r, events: cfgEv.map((x) => x.payload) },
      { result: { ok: true, available: true }, events: [{ keys: ['secrets'], source: 'external' }] }
    )
    sent.length = 0
    const r2 = await ipc.get('secrets:delete')(null, 'custom-1')
    eq(
      'F2 IPC secrets:delete 走 deleteSecret：返回 ok，并发 config:changed（伪键 secrets）',
      { result: r2, events: sent.filter((x) => x.channel === 'config:changed').map((x) => x.payload) },
      { result: { ok: true }, events: [{ keys: ['secrets'], source: 'external' }] }
    )
    sent.length = 0
    const r3 = await actResult('rid-f3', { op: 'provider.save', provider: { id: 'custom-1', name: 'F3 改名' } })
    eq(
      'F3 手机端改服务商：写盘成功但不发 config:changed（渲染层靠自己的写路径，不制造刷新循环）',
      { ok: r3.result.ok, events: sent.filter((x) => x.channel === 'config:changed').length },
      { ok: true, events: 0 }
    )
  }

  /* ── G. 非法操作 / 导入中 / 缺 rid / 协议常量 ─────────────────────────── */
  console.log('\n-- G. 非法操作与协议常量 --')
  {
    const r1 = await actResult('rid-g1', { op: 'bogus' })
    eq('G1 不认识的 op → bad-action', { ok: r1.result.ok, error: r1.result.error }, { ok: false, error: 'bad-action' })
    const out2 = []
    await MD.handlePlusModelsAct((x) => out2.push(x), 'rid-g2', null)
    eq('G2 act 不是对象 → bad-action（回执帧）', { t: out2[0] && out2[0].t, error: out2[0] && out2[0].result && out2[0].result.error }, { t: 'plus_models_act_result', error: 'bad-action' })
    const out3 = []
    await MD.handlePlusModelsAct((x) => out3.push(x), '', { op: 'provider.save', provider: {} })
    eq('G3 缺 rid → err（bad_request），不是回执帧', { t: out3[0] && out3[0].t, code: out3[0] && out3[0].code }, { t: 'err', code: 'bad_request' })
    CFG_MOD.beginConfigHold()
    const r4 = await actResult('rid-g4', { op: 'provider.save', provider: { id: 'custom-1', name: '导入中改的' } })
    CFG_MOD.endConfigHold()
    eq('G4 导入中（config 被暂存）写配置 → busy，磁盘不变', { ok: r4.result.ok, error: r4.result.error, name: (diskProvider('custom-1') || {}).name }, { ok: false, error: 'busy', name: 'F3 改名' })
    yes('G5 PLUS_PROTOCOL_VERSION === 1', M.rwp.PLUS_PROTOCOL_VERSION === 1, String(M.rwp.PLUS_PROTOCOL_VERSION))
    yes('G6 WEB_PROTOCOL_VERSION === 1', M.rw.WEB_PROTOCOL_VERSION === 1, String(M.rw.WEB_PROTOCOL_VERSION))
    yes(
      'G7 新增帧全是 plus_ 前缀',
      ['plus_models', 'plus_models_delta', 'plus_models_act', 'plus_models_act_result'].every((t) => t.startsWith('plus_'))
    )
  }

  console.log(`\n${pass} 通过 / ${fail} 失败${BREAK ? `（--break=${BREAK}）` : ''}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* 临时目录删不掉不影响判据结论 */
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
