#!/usr/bin/env node
/*
 * 最近事项总览（#76 事实活动流）—— 行为级判据。
 *
 * ## 形状
 *
 * `collectItemsOverview(now)` 返回 `SentenceOverview`：
 *   `{ at, windowDays, badge, items }`（去 AI 摘要后不再有 `summary` / `sentence`）。
 * 一条事项 = 一个对象：`{ key, state, reason, reasons, cards, sessions, daysAgo }`，
 * `state` 就是三组（`doing` 正在做 / `prep` 准备做 / `done` 已完成），`items` 按
 * doing → prep → done 输出，组内已排序；`badge` = 正在做条数。
 *
 * ## 覆盖（卡 #76 验收：正常 / 空 / 长 / 错 / 重复 / 回归）
 *
 *  - 正常（`normal`）：7 天窗口（卡的 `max(updatedAt, enteredColumnAt, milestone.at, commit.at)`、
 *    会话的 `max(updatedAt, lastActivityAt)`）；三组输出顺序；正在做组内「在跑置顶 → 其余按活动时间倒序」；
 *    准备做组内按「创建时间倒序」（`createdDaysAgo` 升序，无创建时间的会话排最后按活动倒序）；
 *    已完成组内按完成/活动天数升序；工作项归属归类行、归类不在时自成一类；卡片 ref 带 `createdDaysAgo`；
 *    定时任务 / 归档 / 无对话 / 窗口外 / cancel 列 / 失败交差的成员都不出现；协议无 `sentence`/`summary`。
 *  - 空（`empty`）：没有近 7 天活动 → `items: []`、`badge: 0`，无摘要占位字段。
 *  - 普通主对话（`plain`，真实 smoke 回归）：有对话、无清单、不在跑的主会话回合运行中进「正在做 / running」、
 *    徽标 1；回合结束（busySessions 释放）不能凭空消失，落进「已完成」且无原因标记；窗口外 / 无对话仍不出现。
 *  - 长（`long`）：200+ 条活动完整下发（不再有 12 条截断），三组顺序稳定、key 唯一；
 *    渲染层契约（静态）：`.cf-items` 唯一滚动容器、已完成段默认折叠（`useState(false)`）、段内列表不设滚动。
 *  - 错（`errors`）：待决请求（ask/plan/mount/dispatch）一律不进列表、尤其不归入正在做（含在跑且待决）；
 *    回收站卡（未结 / 已结）、归档 / 不存在的会话、指向已移除父卡的工作项都不引用已移除对象。
 *  - 重复（`repeat`）：同一事实输入连续调用逐字段一致；不新增持久化副本（目录快照前后一致）；
 *    不发模型请求（bundle 里没有 `items-summarize` / `compaction` / `providers` 模块，`fetch` 调用 0 次）。
 *  - 合并（`merged`）：已结项父卡与仍在做的子卡共享身份键 → 并成一条，状态取最紧急（doing）、
 *    原因全留（doing → prep → done 排序）、引用并集去重。
 *  - 重取触发（`trigger`，独立验收 D1 / D2 返工）：入口徽标重取由「在跑会话集合 + 待决请求」派生签名——
 *    回合开始 / **并发第二个会话开始** / 结束回落、交互卡待决（ask / plan / mount）与**派发卡待决**
 *    （`dispatch_request`）出现与消失都换签名；`unread` / `attention` / `startedAt` 变化不换签名
 *    （不额外读盘）；hook 比对签名、不轮询（S10-S15）。
 *  - 回归（父进程结构断言）：`items-summarize.ts` 已删除、`compaction.summarize` 不再导出、
 *    `items:overview-changed` 生产/消费链路已删、shared 无 `sentence`/`summary`/`SentenceSummaryState`。
 *
 * ## 跑法
 *
 *   node .deva/qa/check-items-overview.cjs
 *   node .deva/qa/check-items-overview.cjs --break=no-window
 *   node .deva/qa/check-items-overview.cjs --break=trigger-old-bool   （签名退回布尔翻转 → S11 / S12 红）
 *   node .deva/qa/check-items-overview.cjs --break=trigger-no-dispatch （拿掉派发待决段 → S14 / S15 红）
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME（board-store / chat-store / tasks 都是模块级只读一次盘）；
 * bundle 在父进程构建一次，子进程通过 QA_BUNDLE 复用。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO_ROOT = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'services')
const SRC_SHARED = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

let pass = 0
let fail = 0
const failIds = []
const ok = (id, label, extra) => {
  pass++
  console.log(`  PASS ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const bad = (id, label, extra) => {
  fail++
  failIds.push(id)
  console.log(`  FAIL ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const actualOf = (v) => {
  if (v === undefined) return '(undefined)'
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 260 ? s.slice(0, 260) + '…' : s
}
const eq = (id, actual, expected, label = '') => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(id, label)
  else bad(id, `${label}实际=${actualOf(actual)} 期望=${actualOf(expected)}`)
}
const truthy = (id, cond, label, detail) => {
  if (cond) ok(id, label)
  else bad(id, label, detail)
}

/* ── 父进程：构建 bundle / 跑场景 / 结构断言 / 反向注入 ─────────────────────── */

const ENTRY_EXPORTS = `
import * as overview from ${JSON.stringify(path.join(SRC_MAIN, 'items-overview.ts'))}
import * as locks from ${JSON.stringify(path.join(SRC_MAIN, 'chat-locks.ts'))}
import * as state from ${JSON.stringify(path.join(SRC_MAIN, 'chat-state.ts'))}
import * as merge from ${JSON.stringify(path.join(SRC_MAIN, 'items-merge.ts'))}
export * as stub from ${JSON.stringify(STUB)}
export { overview, locks, state, merge }
`

/**
 * 反向注入：把实现改错，断言必须变红。`from` 必须逐字符出现在源码里（找不到会直接报错，
 * 免得「注入点失效 → 判据还绿」）。
 */
const BREAKS = {
  'no-window': {
    file: 'items-overview.ts',
    from: '    .filter((c) => cardActivityAt(c) > 0 && now - cardActivityAt(c) <= WINDOW_DAYS * DAY_MS)',
    to: '    .filter((c) => cardActivityAt(c) > 0)',
    scenario: 'normal',
    expectFail: 'N9'
  },
  /* 待决请求不跳过、当成正在做塞进列表 → N10 必须红。 */
  'pending-into-doing': {
    file: 'items-overview.ts',
    from: '  if (s.pending) return null',
    to: "  if (s.pending) return { key: sessionKey(s.id), state: 'doing', reason: 'running', reasons: ['running'], cards: [], sessions: [s], daysAgo: s.daysAgo }",
    scenario: 'normal',
    expectFail: 'N10'
  },
  'bad-badge': {
    file: 'items-overview.ts',
    from: '  return { at: now, windowDays: WINDOW_DAYS, badge: doingItems.length, items }',
    to: '  return { at: now, windowDays: WINDOW_DAYS, badge: merged.length, items }',
    scenario: 'normal',
    expectFail: 'N8'
  },
  'no-running-first': {
    file: 'items-overview.ts',
    from: '  const lr = Number(isLiveItem(b)) - Number(isLiveItem(a))\n  if (lr !== 0) return lr\n',
    to: '  const lr = 0\n  if (lr !== 0) return lr\n',
    scenario: 'normal',
    expectFail: 'N3'
  },
  'prep-by-activity': {
    file: 'items-overview.ts',
    from: '  const dk = ka === kb ? 0 : ka < kb ? -1 : 1\n  if (dk !== 0) return dk\n',
    to: '  const dk = 0\n  if (dk !== 0) return dk\n',
    scenario: 'normal',
    expectFail: 'N5'
  },
  'no-discard-filter': {
    file: 'items-overview.ts',
    from: "    .filter((c) => !isClosed(c) && typeof c.discardedAt !== 'number')",
    to: '    .filter((c) => !isClosed(c))',
    scenario: 'errors',
    expectFail: 'E3'
  },
  'no-merge': {
    file: 'items-overview.ts',
    from: '  const merged = mergeItems([...doing, ...prep, ...done])',
    to: '  const merged = [...doing, ...prep, ...done]',
    scenario: 'merged',
    expectFail: 'M1'
  },
  /* 普通主对话的兜底行被拿掉 → 回合结束后会话消失、列表为空 → P3 必须红（smoke 缺口回归）。 */
  'plain-dropped': {
    file: 'items-overview.ts',
    from: "  return {\n    key: sessionKey(s.id),\n    state: 'done',\n    reason: '',\n    reasons: [],\n    cards: [],\n    sessions: [s],\n    daysAgo: s.daysAgo\n  }\n}",
    to: '  return null\n}',
    scenario: 'plain',
    expectFail: 'P3'
  }
}

function buildBundle(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'items-overview')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const entry = path.join(outDir, `entry-${stamp}.ts`)
  const out = path.join(outDir, `bundle-${stamp}.cjs`)
  fs.writeFileSync(entry, ENTRY_EXPORTS)
  const b = breakName ? BREAKS[breakName] : null
  if (breakName && !b) throw new Error(`未知 --break=${breakName}；可选：${Object.keys(BREAKS).join(' / ')}`)
  const plugins = b
    ? [
        {
          name: 'break-inject',
          setup(build) {
            build.onLoad({ filter: new RegExp(`services[\\\\/]${b.file.replace('.', '\\.')}$`) }, (args) => {
              let src = fs.readFileSync(args.path, 'utf8')
              if (!src.includes(b.from)) {
                throw new Error(`--break=${breakName} 注入点没找到（${b.file}）：${b.from}`)
              }
              src = src.replace(b.from, b.to)
              return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
            })
          }
        }
      ]
    : []
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      logLevel: 'silent',
      metafile: true,
      alias: { electron: STUB },
      plugins
    })
    .then((res) => {
      fs.writeFileSync(out, res.outputFiles[0].text)
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
      return { out, inputs: Object.keys(res.metafile.inputs).map((p) => p.replace(/\\/g, '/')) }
    })
}

function runChild(scenario, bundlePath) {
  const root = path.join(
    os.tmpdir(),
    `deva-itemsoverview-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  )
  const home = path.join(root, 'devahome')
  const up = path.join(root, 'up')
  const app = path.join(root, 'app')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(up, { recursive: true })
  fs.mkdirSync(app, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    QA_ROOT: root,
    QA_BUNDLE: bundlePath,
    USERPROFILE: up,
    HOME: up,
    APPDATA: app,
    TEST_HOME: up,
    TEST_APPDATA: app
  }
  const child = spawnSync(process.execPath, [__filename, `--scenario=${scenario}`], {
    env,
    encoding: 'utf8',
    timeout: 120000
  })
  return {
    root,
    status: child.status,
    signal: child.signal,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`
  }
}

function readSrc(...parts) {
  const file = path.join(REPO_ROOT, ...parts)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

/** 父进程结构断言：模型链路 / 摘要字段 / UI 单滚动容器与默认折叠契约。 */
function structuralChecks(inputs) {
  console.log('\n-- 结构（去模型入口 / 字段清理 / UI 契约）--')
  const mainOverview = readSrc('apps', 'desktop', 'src', 'main', 'services', 'items-overview.ts')
  const mainIndex = readSrc('apps', 'desktop', 'src', 'main', 'index.ts')
  const preload = readSrc('apps', 'desktop', 'src', 'preload', 'index.ts')
  const shared = readSrc('apps', 'desktop', 'src', 'shared', 'items-overview.ts')
  const compaction = readSrc('apps', 'desktop', 'src', 'main', 'services', 'compaction.ts')
  const pane = readSrc('apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'ItemsOverviewPane.tsx')
  const css = readSrc('apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'redesign.css')

  truthy(
    'S1',
    !fs.existsSync(path.join(SRC_MAIN, 'items-summarize.ts')),
    '摘要生成模块 items-summarize.ts 已删除',
    '文件仍在'
  )
  truthy(
    'S2',
    !inputs.some((p) => /items-summarize\.ts$/.test(p)) &&
      !/from '[^']*(items-summarize|compaction|model-resolve|providers\/)/.test(mainOverview) &&
      !/streamChat\s*\(/.test(mainOverview),
    '总览源码不引模型链路（无 items-summarize / compaction / providers / streamChat），bundle 里也没有摘要模块',
    inputs.filter((p) => /items-summarize/.test(p))
  )
  truthy(
    'S3',
    !/summarize|attachSentences|items:overview-changed|emitOverviewChanged/i.test(mainOverview),
    'items-overview.ts 不再引用摘要生成与推送通道',
    '源码仍有残留'
  )
  truthy(
    'S4',
    mainIndex.includes('registerItemsOverviewIpc()') && !mainIndex.includes('registerItemsOverviewIpc(() =>'),
    'main/index.ts 不再给总览注入通知窗口 getter',
    '仍传 getter'
  )
  truthy(
    'S5',
    !preload.includes('items:overview-changed'),
    'preload 不再暴露 items:overview-changed 订阅',
    '仍有监听'
  )
  truthy(
    'S6',
    !/\bSentenceSummaryState\b/.test(shared) &&
      !/^\s*summary\s*:/m.test(shared) &&
      !/^\s*sentence\s*:/m.test(shared) &&
      shared.includes('createdDaysAgo'),
    'shared 协议已删除 summary / sentence / SentenceSummaryState，并新增 createdDaysAgo',
    { hasSummaryState: /\bSentenceSummaryState\b/.test(shared) }
  )
  truthy(
    'S7',
    !/export async function summarize\(/.test(compaction),
    'compaction.summarize 不再导出（无消费方）',
    '仍 export'
  )

  /* UI 契约（静态）：长列表 200+ 条时仍只有 `.cf-items` 一个滚动容器、已完成段默认折叠、段内列表不设滚动。 */
  const itemsRule = (css.match(/\.cf-items\s*\{([^}]*)\}/) ?? [])[1] ?? ''
  const cardsRule = (css.match(/\.cf-rel__cards\s*\{([^}]*)\}/) ?? [])[1] ?? ''
  truthy(
    'S8',
    /overflow-y:\s*auto/.test(itemsRule) && !/overflow|max-height/.test(cardsRule),
    '长列表仍只有一个滚动容器（.cf-items overflow-y:auto，.cf-rel__cards 不设滚动 / max-height）',
    { itemsRule: !!itemsRule, cardsRule: !!cardsRule }
  )
  truthy(
    'S9',
    /const \[doneOpen, setDoneOpen\] = useState\(false\)/.test(pane) && /ref=\{scrollerRef\}/.test(pane),
    '已完成段默认折叠（doneOpen 初值 false）且滚动容器只挂在 .cf-items 上',
    '未找到默认折叠或 scrollerRef'
  )

  /*
   * 重取时机（#76 验收返工 D1 / D2）：从「anyStreaming 布尔翻转」改成「在跑会话集合 + 待决请求」的
   * 派生签名变化才重取（Rail 算签名 → hook 比对上一次签名）。仍不被面板开着门控、也不轮询。
   * 签名本身的行为断言见 `triggerChecks`（S11 / S12 / S13）。
   */
  const hook = readSrc('apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'use-items-overview.ts')
  const rail = readSrc('apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'Rail.tsx')
  const shell = readSrc('apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'ChatFirstShell.tsx')
  const railTag = (shell.match(/<Rail\b[\s\S]*?\/>/) ?? [''])[0]
  const s10 = {
    hookParam: /export function useItemsOverview\(\s*open: boolean,\s*trigger: string\s*\)/.test(hook),
    hookCompares: /if\s*\(\s*lastTrigger\.current\s*!==\s*trigger\s*\)\s*reload\(\)/.test(hook),
    hookNoBool: !/anyStreaming/.test(hook),
    hookNoPoll: !/setInterval|setTimeout/.test(hook),
    railSig: /overviewTriggerOf\(sessionStates,\s*pendingCards,\s*pendingDispatchCards\)/.test(rail),
    railPasses: /useItemsOverview\(overviewView,\s*overviewTrigger\)/.test(rail),
    shellProp: /pendingCards=\{pendingCards\}/.test(railTag) && /pendingDispatchCards=\{pendingDispatchCards\}/.test(railTag)
  }
  truthy(
    'S10',
    Object.values(s10).every(Boolean),
    '重取触发 = 在跑会话集合 / 待决请求签名变化（Rail 算签名给 hook 比对，不再用布尔翻转；不轮询）',
    s10
  )
}

/* ── 重取触发签名（D1 并发第二会话 / D2 待决出现）：纯函数行为断言 ───────────── */

const TRIGGER_SRC = [
  'apps',
  'desktop',
  'src',
  'renderer',
  'src',
  'redesign',
  'items-overview-trigger.ts'
]

const TRIGGER_BREAKS = {
  /* 退回旧行为（只看「有没有会话在跑」的布尔、不含待决）→ D1（S11）与 D2（S12）必须红。 */
  'trigger-old-bool': {
    from: '  return `streaming:${streaming.join(\',\')}|pending:${pending.join(\';\')}|dispatch:${dispatch.join(\';\')}`',
    to: '  return `anyStreaming:${streaming.length > 0}`',
    expectFail: ['S11', 'S12']
  },
  /* 把签名里的派发待决段整个拿掉（保留 ask/plan/mount）→ 派发卡两条（S14 / S15）必须红。 */
  'trigger-no-dispatch': {
    from: '  return `streaming:${streaming.join(\',\')}|pending:${pending.join(\';\')}|dispatch:${dispatch.join(\';\')}`',
    to: '  return `streaming:${streaming.join(\',\')}|pending:${pending.join(\';\')}`',
    expectFail: ['S14', 'S15']
  }
}

/**
 * 触发签名模块的独立 bundle（纯 TS，不引 React / 主进程服务，父进程 require 不碰真实 DEVA_HOME）。
 */
function buildTrigger(breakName) {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'items-overview')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `trigger-${process.pid}-${Date.now()}.cjs`)
  const src = path.join(REPO_ROOT, ...TRIGGER_SRC)
  const b = breakName ? TRIGGER_BREAKS[breakName] : null
  if (breakName && !b) throw new Error(`未知触发注入=${breakName}；可选：${Object.keys(TRIGGER_BREAKS).join(' / ')}`)
  const plugins = b
    ? [
        {
          name: 'trigger-break',
          setup(build) {
            build.onLoad({ filter: /items-overview-trigger\.ts$/ }, (args) => {
              let code = fs.readFileSync(args.path, 'utf8')
              if (!code.includes(b.from)) throw new Error(`触发注入点没找到（${args.path}）：${b.from}`)
              code = code.replace(b.from, b.to)
              return { contents: code, loader: 'ts', resolveDir: path.dirname(args.path) }
            })
          }
        }
      ]
    : []
  return esbuild
    .build({
      entryPoints: [src],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      logLevel: 'silent',
      plugins
    })
    .then((res) => {
      fs.writeFileSync(out, res.outputFiles[0].text)
      try {
        return require(out)
      } finally {
        try {
          fs.rmSync(out, { force: true })
        } catch {
          /* ignore */
        }
      }
    })
}

function triggerChecks(t) {
  console.log('\n-- 重取触发签名（在跑会话集合 + 待决请求）--')
  if (!t || typeof t.overviewTriggerOf !== 'function') {
    bad('S11', '触发签名函数 overviewTriggerOf 存在（items-overview-trigger.ts）', typeof (t && t.overviewTriggerOf))
    bad('S12', '待决请求出现 / 消失换签名', '(函数不存在)')
    bad('S13', '无关字段不换签名', '(函数不存在)')
    bad('S14', '派发卡待决出现 / 消失换签名', '(函数不存在)')
    bad('S15', '派发卡与 ask 互不干扰', '(函数不存在)')
    return
  }
  const live = (over = {}) => ({ streaming: true, attention: false, unread: false, ...over })
  const pc = (kind, key) => ({ kind, key })
  const sig = (states, cards = {}, dispatch = {}) => t.overviewTriggerOf(states, cards, dispatch)

  const none = sig({})
  const one = sig({ a: live({ startedAt: 1 }) })
  const two = sig({ a: live({ startedAt: 1 }), b: live({ startedAt: 2 }) })
  truthy(
    'S11',
    one !== none &&
      two !== one &&
      sig({ a: live({ startedAt: 1 }) }) === one &&
      sig({ b: live({ startedAt: 2 }), a: live({ startedAt: 1 }) }) === two,
    '在跑会话集合变就换签名（回合开始 / D1 并发第二会话开始 / 结束回落），同集合重复调用稳定',
    { none, one, two }
  )

  const base = sig({ a: live() })
  const ask = sig({ a: live() }, { a: [pc('ask', 'ask_1')] })
  const plan = sig({ a: live() }, { a: [pc('plan', 'plan_1')] })
  const mount = sig({ a: live() }, { a: [pc('mount', 'mount_1')] })
  const dropped = sig({ a: live() }, {})
  truthy(
    'S12',
    ask !== base && plan !== base && mount !== base && dropped === base,
    'D2 待决请求出现（ask / plan / mount 任一）与消失都换签名，回到无待决时与原签名一致',
    { base, ask, plan, mount, dropped }
  )

  const noisy = sig({ a: live({ startedAt: 1, unread: true, attention: true }) })
  const idleOnly = sig({ a: { streaming: false, attention: false, unread: false } })
  truthy(
    'S13',
    noisy === one && sig({ a: live({ startedAt: 99 }) }) === one && sig({ a: live() }, { b: [] }) === base && idleOnly === none,
    '无关字段（unread / attention / startedAt）与空挂待决表不换签名 → 不额外读盘',
    { one, noisy, none, idleOnly }
  )

  /* 派发卡（`dispatch_request`）待决——#76 D2 第三类：单独一份 state，进签名第三段。 */
  const dsp = sig({ a: live() }, {}, { a: ['dispatch_1'] })
  const dspOther = sig({ a: live() }, {}, { a: ['dispatch_2'] })
  const dspBack = sig({ a: live() }, {}, {})
  truthy(
    'S14',
    dsp !== base && dspOther !== dsp && dspBack === base && sig({ a: live() }, {}, { a: [] }) === base,
    'D2(dispatch) 派发卡待决出现 / 换 key / 消失都换签名，空挂表与原签名一致',
    { base, dsp, dspOther, dspBack }
  )

  const askOnly = sig({ a: live() }, { a: [pc('ask', 'ask_1')] }, {})
  const dspOnly = sig({ a: live() }, {}, { a: ['dispatch_1'] })
  const both = sig({ a: live() }, { a: [pc('ask', 'ask_1')] }, { a: ['dispatch_1'] })
  truthy(
    'S15',
    askOnly !== dspOnly &&
      both !== askOnly &&
      both !== dspOnly &&
      sig({ a: live() }, { a: [pc('ask', 'ask_1')] }, { b: [] }) === askOnly &&
      sig({ a: live() }, {}, { a: ['dispatch_1'] }) === dspOnly,
    '派发卡与 ask 互不干扰：两段各自计入，并存时与任一单独都不同，去掉另一方不受影响',
    { askOnly, dspOnly, both }
  )
}

async function runAll() {
  const { out: bundle, inputs } = await buildBundle(null)
  structuralChecks(inputs)
  let trigger = null
  try {
    trigger = await buildTrigger()
  } catch (e) {
    console.log('\n-- 重取触发签名 --\n  触发签名模块构建失败：' + (e && e.message ? e.message.split('\n')[0] : e))
  }
  triggerChecks(trigger)
  const scenarios = ['normal', 'plain', 'empty', 'long', 'errors', 'merged', 'repeat']
  const rows = []
  for (const scen of scenarios) {
    const r = runChild(scen, bundle)
    console.log(`\n-- ${scen} --`)
    console.log(r.output.trimEnd() || '(无输出)')
    const fails = r.output.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    rows.push({ scen, code: r.status, fails, signal: r.signal })
    try {
      fs.rmSync(r.root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const failed = rows.filter((r) => r.code !== 0 || r.fails > 0)
  console.log('\n-- 汇总 --')
  for (const r of rows) {
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(15)} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`
    )
  }
  const parentFails = fail
  console.log(
    `\n  场景 ${rows.length} 个（失败 ${failed.length}），结构 / 触发断言失败 ${parentFails} 条，合计 FAIL=${parentFails + rows.reduce((n, r) => n + r.fails, 0)}`
  )
  process.exit(failed.length || parentFails ? 1 : 0)
}

async function runBreak() {
  const tb = TRIGGER_BREAKS[BREAK]
  if (tb) {
    const before = failIds.length
    const expect = Array.isArray(tb.expectFail) ? tb.expectFail : [tb.expectFail]
    console.log(`-- break=${BREAK} → 触发签名，期望 ${expect.join(' / ')} 红 --`)
    const mod = await buildTrigger(BREAK)
    triggerChecks(mod)
    const hitIds = failIds.slice(before)
    const missing = expect.filter((id) => !hitIds.includes(id))
    if (!missing.length) {
      console.log(`\nBREAK OK：注入 ${BREAK} 后 ${expect.join(' / ')} 变红（反向验证成立）`)
      process.exit(0)
    }
    console.log(`\nBREAK 未生效：${missing.join(' / ')} 没有变红`)
    process.exit(1)
  }
  const b = BREAKS[BREAK]
  if (!b) {
    console.error(`未知 --break=${BREAK}；可选：${Object.keys(BREAKS).concat(Object.keys(TRIGGER_BREAKS)).join(' / ')}`)
    process.exit(2)
  }
  const { out: bundle } = await buildBundle(BREAK)
  const r = runChild(b.scenario, bundle)
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
  const lines = r.output.split('\n')
  const hit = lines.some((l) => l.startsWith(`  FAIL ${b.expectFail} `))
  console.log(`-- break=${BREAK} → 场景 ${b.scenario}，期望 ${b.expectFail} 红 --`)
  console.log(r.output.trimEnd() || '(无输出)')
  if (hit) {
    console.log(`\nBREAK OK：注入 ${BREAK} 后 ${b.expectFail} 变红（反向验证成立）`)
    process.exit(0)
  }
  console.log(`\nBREAK 未生效：${b.expectFail} 没有变红`)
  process.exit(1)
}

/* ── 子进程：夹具 ─────────────────────────────────────────────────────────── */

const NOW = 1700000000000
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
const MIN = 60 * 1000

/** 一张卡（协议字段尽量齐，`over` 覆盖差异项）。 */
const card = (id, seq, over = {}) => ({
  id,
  seq,
  title: `QA 卡 ${seq}`,
  kind: 'req',
  cardType: 'item',
  column: 'clarify',
  projectId: 'p1',
  draft: false,
  dragged: false,
  createdAt: NOW - 60 * DAY,
  updatedAt: NOW - 30 * DAY,
  enteredColumnAt: NOW - 30 * DAY,
  comments: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  decisions: [],
  milestones: [],
  commits: [],
  verifications: [],
  ...over
})

/** 一个会话文件（`StoredSession` 最小形状：至少一条 user 消息）。 */
const session = (id, over = {}) => ({
  id,
  title: `会话 ${id}`,
  createdAt: NOW - 30 * DAY,
  updatedAt: NOW - HOUR,
  messages: [{ role: 'user', content: '你好' }],
  ...over
})

/** 主对话 `members[]` 里的一条成员条目（`last` = 最近一次交差）。 */
const memberRef = (sessionId, last) => ({
  sessionId,
  name: `成员-${sessionId}`,
  origin: 'created',
  personaId: 'qa',
  root: null,
  duty: '',
  addedAt: NOW - 10 * DAY,
  ...(last ? { last: { text: '已交差', ...last } } : {})
})

/** 一份清单日志条目（`activeTodoList` 的输入形状）。 */
const todoEntry = (id, listId, title, items, at) => ({
  id,
  listId,
  title,
  items,
  at
})

function writeHome({ cards = [], sessions = [], tasks = [] } = {}) {
  const home = process.env.DEVA_HOME
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: Math.max(0, ...cards.map((c) => c.seq ?? 0)),
        projects: [{ id: 'p1', name: 'QA 项目', root: null, createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
  const chatsDir = path.join(home, 'data', 'chats')
  fs.mkdirSync(chatsDir, { recursive: true })
  for (const s of sessions) fs.writeFileSync(path.join(chatsDir, `${s.id}.json`), JSON.stringify(s))
  fs.writeFileSync(path.join(home, 'tasks.json'), JSON.stringify({ version: 1, tasks }))
}

function makeTask(id, sessionId) {
  return {
    id,
    title: `定时任务 ${id}`,
    prompt: '定时跑一下',
    auth: { personaId: 'qa', modelRef: null },
    schedule: { kind: 'recurring', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
    status: 'active',
    sessionId,
    createdAt: NOW - 10 * DAY,
    consecutiveErrors: 0,
    runs: [],
    lastRunAt: null,
    nextRunAt: NOW + DAY
  }
}

/** 协议事项列表（`collectItemsOverview()` 的 `items`）。 */
const itemsOf = (r) => r.items
const itemWithCard = (r, id) => itemsOf(r).find((x) => x.cards.some((c) => c.id === id))
const itemWithSession = (r, id) => itemsOf(r).find((x) => x.sessions.some((s) => s.id === id))
const hasCard = (r, id) => itemWithCard(r, id) !== undefined
const hasSession = (r, id) => itemWithSession(r, id) !== undefined
const rootCardOf = (r, id) => itemsOf(r).find((x) => x.key === 'card:' + id)
const keysOf = (r, state) => itemsOf(r).filter((x) => x.state === state).map((x) => x.key)
const sortedStr = (arr) => [...arr].sort()

/** 递归读目录：相对路径 → 文本。用于「连续调用不新增 / 改动持久化文件」。 */
function snapshotDir(root) {
  const out = {}
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const r = rel ? rel + '/' + name : name
      const st = fs.statSync(full)
      if (st.isDirectory()) walk(full, r)
      else out[r] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(root, '')
  return out
}

/* ── 子进程：场景与断言 ───────────────────────────────────────────────────── */

async function runScenario(scen) {
  const T = require(process.env.QA_BUNDLE)
  const overview = T.overview
  const locks = T.locks
  const state = T.state

  if (scen === 'normal') {
    const cards = [
      card('c-building', 1, {
        column: 'building',
        createdAt: NOW - 10 * DAY - 2 * HOUR,
        updatedAt: NOW - 1 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 1 * DAY - 2 * HOUR
      }),
      card('c-planned', 2, {
        column: 'planned',
        createdAt: NOW - 9 * DAY - 2 * HOUR,
        updatedAt: NOW - 2 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 2 * DAY - 2 * HOUR
      }),
      card('c-milestone', 3, {
        column: 'building',
        createdAt: NOW - 12 * DAY - 2 * HOUR,
        updatedAt: NOW - 20 * DAY,
        enteredColumnAt: NOW - 20 * DAY,
        milestones: [{ id: 'm1', at: NOW - 3 * DAY - 2 * HOUR, stage: 'build', title: '实现' }]
      }),
      card('c-clarify-new', 4, {
        column: 'clarify',
        createdAt: NOW - 2 * HOUR,
        updatedAt: NOW - 3 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 3 * DAY - 2 * HOUR
      }),
      card('c-clarified-mid', 5, {
        column: 'clarified',
        createdAt: NOW - 2 * DAY - 2 * HOUR,
        updatedAt: NOW - 2 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 2 * DAY - 2 * HOUR
      }),
      card('c-clarify-old', 6, {
        column: 'clarify',
        createdAt: NOW - 5 * DAY - 2 * HOUR,
        updatedAt: NOW - 5 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 5 * DAY - 2 * HOUR
      }),
      card('c-closed', 7, {
        column: 'building',
        createdAt: NOW - 20 * DAY - 2 * HOUR,
        closedAt: NOW - 1 * DAY - 2 * HOUR,
        updatedAt: NOW - 1 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 1 * DAY - 2 * HOUR
      }),
      card('c-child', 8, {
        column: 'building',
        parentId: 'c-clarify-new',
        createdAt: NOW - 2 * HOUR,
        updatedAt: NOW - 1 * HOUR,
        enteredColumnAt: NOW - 1 * HOUR
      }),
      card('c-orphan-child', 9, {
        column: 'building',
        parentId: 'c-gone',
        createdAt: NOW - 3 * DAY - 2 * HOUR,
        updatedAt: NOW - 2 * HOUR,
        enteredColumnAt: NOW - 2 * HOUR
      }),
      card('c-stale-clarify', 10, { column: 'clarify' }),
      card('c-cancel', 11, {
        column: 'cancel',
        createdAt: NOW - 2 * HOUR,
        updatedAt: NOW - 1 * HOUR,
        enteredColumnAt: NOW - 1 * HOUR
      }),
      card('c-closed-old', 12, {
        column: 'building',
        createdAt: NOW - 30 * DAY,
        closedAt: NOW - 8 * DAY,
        updatedAt: NOW - 8 * DAY,
        enteredColumnAt: NOW - 8 * DAY
      })
    ]
    const sessions = [
      session('s-running', {
        updatedAt: NOW - 2 * HOUR,
        lastActivityAt: NOW - 2 * HOUR,
        todos: [
          todoEntry(
            'tu1',
            'td-1',
            '在跑的清单',
            [
              { content: '第一步', status: 'completed' },
              { content: '第二步', status: 'pending' }
            ],
            NOW - 2 * HOUR
          )
        ]
      }),
      session('s-running2', { updatedAt: NOW - 1 * DAY - 2 * HOUR }),
      session('s-todos', {
        updatedAt: NOW - 4 * HOUR,
        todos: [todoEntry('tu2', 'td-2', '待办清单', [{ content: '还没做', status: 'pending' }], NOW - 4 * HOUR)]
      }),
      session('s-done-todos', {
        updatedAt: NOW - 2 * DAY - 2 * HOUR,
        todos: [todoEntry('tu3', 'td-3', '做完的清单', [{ content: '做完', status: 'completed' }], NOW - 2 * DAY)]
      }),
      session('s-main', {
        updatedAt: NOW - 10 * DAY,
        members: [
          memberRef('mem-delivered', { at: NOW - 3 * HOUR, status: 'done' }),
          memberRef('mem-failed', { at: NOW - 3 * HOUR, status: 'failed' }),
          memberRef('mem-with-todos', { at: NOW - 3 * HOUR, status: 'done' }),
          memberRef('mem-ghost', { at: NOW - 2 * HOUR, status: 'done' })
        ]
      }),
      session('mem-delivered', { parentId: 's-main', updatedAt: NOW - 3 * HOUR }),
      session('mem-failed', { parentId: 's-main', updatedAt: NOW - 3 * HOUR }),
      session('mem-with-todos', {
        parentId: 's-main',
        updatedAt: NOW - 3 * HOUR,
        todos: [todoEntry('tu4', 'td-4', '成员没做完', [{ content: '还没做', status: 'pending' }], NOW - 3 * HOUR)]
      }),
      session('s-pending-ask', { updatedAt: NOW - 1 * HOUR }),
      session('s-pending-plan', { updatedAt: NOW - 1 * HOUR }),
      session('s-pending-mount', { updatedAt: NOW - 1 * HOUR }),
      session('s-pending-dispatch', { updatedAt: NOW - 1 * HOUR }),
      session('s-pending-run', { updatedAt: NOW - 1 * HOUR }),
      session('s-old', { updatedAt: NOW - 30 * DAY }),
      session('s-archived', { archived: true, updatedAt: NOW - 1 * HOUR }),
      session('s-nomsg', { messages: [], updatedAt: NOW - 1 * HOUR }),
      session('s-activity-window', {
        updatedAt: NOW - 8 * DAY,
        lastActivityAt: NOW - 1 * DAY - 2 * HOUR,
        todos: [todoEntry('tu5', 'td-5', '越窗的清单', [{ content: '还在做', status: 'pending' }], NOW - 1 * DAY)]
      }),
      session('task-qa1', {
        updatedAt: NOW - 1 * HOUR,
        todos: [todoEntry('tu6', 'td-6', '定时清单', [{ content: '定时做', status: 'pending' }], NOW - 1 * HOUR)]
      })
    ]
    const tasks = [makeTask('t1', 'task-qa1')]
    writeHome({ cards, sessions, tasks })
    locks.busySessions.set('s-running', 'turn-1')
    locks.busySessions.set('s-running2', 'turn-2')
    locks.busySessions.set('s-pending-run', 'turn-3')
    state.pendingAsk.set('ask-1', { resolve: () => {}, turnId: 'turn-a', sessionId: 's-pending-ask' })
    state.pendingPlan.set('plan-1', { resolve: () => {}, turnId: 'turn-b', sessionId: 's-pending-plan', plan: '', toolUseId: '' })
    state.pendingMount.set('mount-1', { resolve: () => {}, turnId: 'turn-c', sessionId: 's-pending-mount' })
    state.pendingDispatch.set('disp-1', {
      resolve: () => {},
      turnId: 'turn-d',
      sessionId: 's-pending-dispatch',
      askedAt: NOW - HOUR
    })
    state.pendingAsk.set('ask-run', { resolve: () => {}, turnId: 'turn-e', sessionId: 's-pending-run' })

    const r = overview.collectItemsOverview(NOW)

    eq('N1', ['at', 'windowDays', 'badge', 'items'].filter((k) => k in r), ['at', 'windowDays', 'badge', 'items'], '总览字段只含 at/windowDays/badge/items（无 summary）')
    eq('N1b', Object.keys(r).sort(), ['at', 'badge', 'items', 'windowDays'], '总览对象没有多余字段')
    eq('N1c', [r.at, r.windowDays], [NOW, 7], 'at/windowDays')

    const shape = {
      keys: sortedStr([...new Set(itemsOf(r).flatMap((x) => Object.keys(x)))]),
      states: sortedStr([...new Set(itemsOf(r).map((x) => x.state))]),
      reasonIsFirst: itemsOf(r).every((x) => x.reason === x.reasons[0]),
      reasonsUnique: itemsOf(r).every((x) => new Set(x.reasons).size === x.reasons.length && x.reasons.length > 0),
      keyUnique: new Set(itemsOf(r).map((x) => x.key)).size === itemsOf(r).length,
      noSentence: itemsOf(r).every((x) => !('sentence' in x))
    }
    eq(
      'N2',
      shape,
      {
        keys: ['cards', 'daysAgo', 'key', 'reason', 'reasons', 'sessions', 'state'],
        states: ['doing', 'done', 'prep'],
        reasonIsFirst: true,
        reasonsUnique: true,
        keyUnique: true,
        noSentence: true
      },
      '事项形状（无 sentence、state 只含三档）'
    )

    const doingKeys = [
      'session:s-running',
      'session:s-running2',
      'card:c-orphan-child',
      'card:c-building',
      'card:c-planned',
      'card:c-milestone'
    ]
    const prepKeys = [
      'card:c-clarify-new',
      'card:c-clarified-mid',
      'card:c-clarify-old',
      'session:mem-with-todos',
      'session:s-todos',
      'session:s-activity-window'
    ]
    const doneKeys = ['session:mem-delivered', 'card:c-closed', 'session:s-done-todos']

    eq('N3', keysOf(r, 'doing'), doingKeys, '正在做顺序：在跑置顶（活动倒序）→ 其余按活动倒序')
    eq(
      'N4',
      (() => {
        const run = itemWithSession(r, 's-running')
        const run2 = itemWithSession(r, 's-running2')
        return {
          runReasons: run ? run.reasons : null,
          runReason: run ? run.reason : null,
          runDays: run ? run.daysAgo : null,
          run2Days: run2 ? run2.daysAgo : null
        }
      })(),
      { runReasons: ['running', 'todos'], runReason: 'running', runDays: 0, run2Days: 1 },
      '在跑会话：reason=running、未完成清单并入 reasons、天数按活动倒序'
    )
    eq('N5', keysOf(r, 'prep'), prepKeys, '准备做顺序：按创建时间倒序（无创建时间的会话排最后、按活动倒序）')
    eq('N6', keysOf(r, 'done'), doneKeys, '已完成顺序（贴在最后）')
    eq('N7', itemsOf(r).map((x) => x.key), [...doingKeys, ...prepKeys, ...doneKeys], '三组整体顺序：正在做 → 准备做 → 已完成')
    eq('N8', r.badge, doingKeys.length, '徽标 = 正在做条数')

    eq(
      'N9',
      {
        stale: hasCard(r, 'c-stale-clarify'),
        closedOld: hasCard(r, 'c-closed-old'),
        cancel: hasCard(r, 'c-cancel'),
        oldSession: hasSession(r, 's-old'),
        archived: hasSession(r, 's-archived'),
        nomsg: hasSession(r, 's-nomsg'),
        task: hasSession(r, 'task-qa1'),
        failedMember: hasSession(r, 'mem-failed'),
        ghostMember: hasSession(r, 'mem-ghost')
      },
      {
        stale: false,
        closedOld: false,
        cancel: false,
        oldSession: false,
        archived: false,
        nomsg: false,
        task: false,
        failedMember: false,
        ghostMember: false
      },
      '窗口外 / 归档 / 无对话 / 定时任务 / cancel / 失败交差 / 不存在会话都不出现'
    )

    eq(
      'N10',
      ['s-pending-ask', 's-pending-plan', 's-pending-mount', 's-pending-dispatch', 's-pending-run'].map((id) => hasSession(r, id)),
      [false, false, false, false, false],
      '待决请求（含在跑且待决）不进列表、不归入正在做'
    )

    const refShape = (() => {
      const it = itemWithCard(r, 'c-clarify-new')
      const cardKeys = sortedStr([...new Set(itemsOf(r).flatMap((x) => x.cards.flatMap((c) => Object.keys(c))))])
      const sessionKeys = sortedStr([...new Set(itemsOf(r).flatMap((x) => x.sessions.flatMap((s) => Object.keys(s))))])
      return { cardKeys, sessionKeys, createdNew: it ? it.cards[0].createdDaysAgo : null }
    })()
    eq(
      'N11',
      refShape,
      {
        cardKeys: ['activityDaysAgo', 'column', 'createdDaysAgo', 'id', 'seq', 'title'],
        sessionKeys: ['activityDaysAgo', 'id', 'title'],
        createdNew: 0
      },
      '卡片 / 会话引用字段（卡带 createdDaysAgo）'
    )

    const createdOf = (cardId) => {
      const it = itemWithCard(r, cardId)
      return it ? it.cards.find((c) => c.id === cardId).createdDaysAgo : null
    }
    const activityOf = (cardId) => {
      const it = itemWithCard(r, cardId)
      return it ? it.cards.find((c) => c.id === cardId).activityDaysAgo : null
    }
    eq(
      'N11b',
      {
        buildingCreated: createdOf('c-building'),
        milestoneActivity: activityOf('c-milestone'),
        midCreated: createdOf('c-clarified-mid'),
        oldCreated: createdOf('c-clarify-old'),
        closedCreated: createdOf('c-closed')
      },
      {
        buildingCreated: 10,
        milestoneActivity: 3,
        midCreated: 2,
        oldCreated: 5,
        closedCreated: 20
      },
      'createdDaysAgo / activityDaysAgo 数值'
    )

    eq(
      'N12',
      {
        atw: (() => {
          const it = itemWithSession(r, 's-activity-window')
          return it ? { state: it.state, daysAgo: it.daysAgo, activity: it.sessions[0].activityDaysAgo } : null
        })(),
        doneTodos: (() => {
          const it = itemWithSession(r, 's-done-todos')
          return it ? { state: it.state, reason: it.reason } : null
        })()
      },
      {
        atw: { state: 'prep', daysAgo: 1, activity: 1 },
        doneTodos: { state: 'done', reason: 'todos' }
      },
      '会话窗口按 max(updatedAt,lastActivityAt)；完成清单会话进已完成'
    )

    const parentItem = itemWithCard(r, 'c-clarify-new')
    eq(
      'N13',
      {
        childOwnRow: rootCardOf(r, 'c-child') !== undefined,
        parentCards: parentItem ? parentItem.cards.map((c) => c.id) : null,
        orphanOwn: rootCardOf(r, 'c-orphan-child') !== undefined
      },
      {
        childOwnRow: false,
        parentCards: ['c-clarify-new', 'c-child'],
        orphanOwn: true
      },
      '工作项归到归类行的 cards；父卡不在（不存在/已移除）时自己成行'
    )

    const closedItem = itemWithCard(r, 'c-closed')
    eq(
      'N14',
      closedItem
        ? {
            state: closedItem.state,
            reason: closedItem.reason,
            daysAgo: closedItem.daysAgo,
            activity: closedItem.cards[0].activityDaysAgo
          }
        : null,
      { state: 'done', reason: 'closed', daysAgo: 1, activity: 1 },
      '结项卡进已完成：daysAgo 按结项时间、activityDaysAgo 按最近活动'
    )

    const allCardIds = new Set(cards.map((c) => c.id))
    const allSessionIds = new Set(sessions.map((s) => s.id))
    const referenced = {
      cards: [...new Set(itemsOf(r).flatMap((x) => x.cards.map((c) => c.id)))],
      sessions: [...new Set(itemsOf(r).flatMap((x) => x.sessions.map((s) => s.id)))]
    }
    eq(
      'N15',
      {
        danglingCards: referenced.cards.filter((id) => !allCardIds.has(id)),
        danglingSessions: referenced.sessions.filter((id) => !allSessionIds.has(id)),
        goneRef: referenced.cards.includes('c-gone'),
        excludedRefs: referenced.cards.filter((id) => ['c-stale-clarify', 'c-cancel', 'c-closed-old'].includes(id)),
        excludedSessions: referenced.sessions.filter((id) =>
          ['s-old', 's-archived', 's-nomsg', 'task-qa1', 'mem-failed', 'mem-ghost', 's-pending-run'].includes(id)
        )
      },
      { danglingCards: [], danglingSessions: [], goneRef: false, excludedRefs: [], excludedSessions: [] },
      '输出只引用真实存在且未移除 / 未排除的卡与会话'
    )
    return
  }

  if (scen === 'plain') {
    /*
     * 普通主对话（#76 真实 smoke 的缺口）：有消息、不是定时任务、没有清单、不在跑。
     * 回合**运行中**要在「正在做」里有它（running）；回合**结束后**不能凭空消失——落进「已完成」
     * （无原因标记），整份列表不能变成空数组（那样入口 badge=0 + 空态「最近没有在推进的事」）。
     * 窗口外 / 无对话的会话仍不出现：放宽的是「没清单的普通对话不许丢」，不是纳入条件。
     */
    const sessions = [
      session('s-chat', {
        title: '修隔离小项目的 npm test',
        updatedAt: NOW - 5 * MIN,
        messages: [
          { role: 'user', content: '读文件、跑 npm test、改 src/math.js，再跑一次 npm test' },
          { role: 'assistant', content: '测试通过。' }
        ]
      }),
      session('s-chat-stale', { updatedAt: NOW - 30 * DAY }),
      session('s-chat-nomsg', { messages: [], updatedAt: NOW - HOUR })
    ]
    writeHome({ cards: [], sessions })

    /* ① 回合运行中（busySessions 有它）→ 正在做 / running / 徽标 1。 */
    locks.busySessions.set('s-chat', 'turn-chat')
    const running = overview.collectItemsOverview(NOW)
    eq(
      'P1',
      { badge: running.badge, doing: keysOf(running, 'doing'), prep: keysOf(running, 'prep'), done: keysOf(running, 'done') },
      { badge: 1, doing: ['session:s-chat'], prep: [], done: [] },
      '回合运行中：当前会话进正在做、徽标 1'
    )
    eq(
      'P2',
      (() => {
        const it = itemWithSession(running, 's-chat')
        return it
          ? { state: it.state, reason: it.reason, reasons: it.reasons, cards: it.cards.length, daysAgo: it.daysAgo, ref: it.sessions[0] }
          : null
      })(),
      {
        state: 'doing',
        reason: 'running',
        reasons: ['running'],
        cards: 0,
        daysAgo: 0,
        ref: { id: 's-chat', title: '修隔离小项目的 npm test', activityDaysAgo: 0 }
      },
      '运行中行：state=doing / reason=running / 只挂本会话'
    )

    /* ② 回合结束（busySessions 释放）→ 不能消失：落进已完成；徽标按「正在做」回落 0。 */
    locks.busySessions.delete('s-chat')
    const ended = overview.collectItemsOverview(NOW)
    eq(
      'P3',
      { badge: ended.badge, doing: keysOf(ended, 'doing'), prep: keysOf(ended, 'prep'), done: keysOf(ended, 'done') },
      { badge: 0, doing: [], prep: [], done: ['session:s-chat'] },
      '回合结束：普通主对话落进已完成，不再被丢掉（列表不为空）'
    )
    eq(
      'P4',
      (() => {
        const it = itemWithSession(ended, 's-chat')
        return it
          ? { key: it.key, state: it.state, reason: it.reason, reasons: it.reasons, cards: it.cards.length, sessions: it.sessions.map((s) => s.id), daysAgo: it.daysAgo }
          : null
      })(),
      { key: 'session:s-chat', state: 'done', reason: '', reasons: [], cards: 0, sessions: ['s-chat'], daysAgo: 0 },
      '结束后的会话行：done / 无原因标记（reason 空串、reasons []）/ 仍引用本会话'
    )
    eq(
      'P5',
      { stale: hasSession(ended, 's-chat-stale'), nomsg: hasSession(ended, 's-chat-nomsg'), total: ended.items.length },
      { stale: false, nomsg: false, total: 1 },
      '窗口外 / 无对话的会话仍不出现（纳入条件不放松）'
    )
    eq(
      'P6',
      JSON.stringify(overview.collectItemsOverview(NOW)) === JSON.stringify(ended),
      true,
      '同一事实重取结果稳定（面板打开 / 回合结束重取幂等）'
    )
    return
  }

  if (scen === 'empty') {
    writeHome({ cards: [], sessions: [], tasks: [] })
    let fetches = 0
    const origFetch = global.fetch
    global.fetch = () => {
      fetches++
      return Promise.reject(new Error('qa: no model request expected'))
    }
    const r = overview.collectItemsOverview(NOW)
    eq('K1', r, { at: NOW, windowDays: 7, badge: 0, items: [] }, '无近 7 天活动：空数组、badge 0、无摘要占位字段')

    /* 全在窗口外 / 归档 / 回收站 → 同样空。 */
    writeHome({
      cards: [
        card('c-old', 1, { column: 'building' }),
        card('c-trash', 2, { column: 'building', updatedAt: NOW - HOUR, discardedAt: NOW - HOUR })
      ],
      sessions: [session('s-old', { updatedAt: NOW - 30 * DAY }), session('s-archived', { archived: true })]
    })
    const r2 = overview.collectItemsOverview(NOW)
    eq('K2', r2, { at: NOW, windowDays: 7, badge: 0, items: [] }, '只有窗口外 / 归档 / 已移除对象时结果为空')
    eq('K3', fetches, 0, '空场景不触发任何模型请求（fetch 调用 0 次）')
    global.fetch = origFetch
    return
  }

  if (scen === 'long') {
    const cards = []
    const sessions = []
    for (let i = 0; i < 200; i++) {
      cards.push(
        card(`c-d${i}`, 1 + i, {
          column: i % 2 === 0 ? 'building' : 'planned',
          createdAt: NOW - 30 * DAY,
          updatedAt: NOW - (i % 5) * DAY - HOUR,
          enteredColumnAt: NOW - (i % 5) * DAY - HOUR
        })
      )
    }
    for (let i = 0; i < 40; i++) {
      const k = i % 7
      cards.push(
        card(`c-p${i}`, 300 + i, {
          column: i % 2 === 0 ? 'clarify' : 'clarified',
          createdAt: NOW - k * DAY - 2 * HOUR,
          updatedAt: NOW - k * DAY - 2 * HOUR,
          enteredColumnAt: NOW - k * DAY - 2 * HOUR
        })
      )
    }
    for (let i = 0; i < 15; i++) {
      const k = i % 4
      cards.push(
        card(`c-x${i}`, 500 + i, {
          column: 'building',
          createdAt: NOW - 30 * DAY,
          closedAt: NOW - k * DAY - 2 * HOUR,
          updatedAt: NOW - k * DAY - 2 * HOUR,
          enteredColumnAt: NOW - k * DAY - 2 * HOUR
        })
      )
    }
    for (let i = 0; i < 5; i++) {
      sessions.push(session(`s-run-${i}`, { updatedAt: NOW - (i % 3) * DAY - 2 * HOUR }))
    }
    sessions.push(
      session('s-todos-long', {
        updatedAt: NOW - 3 * HOUR,
        todos: [todoEntry('tul', 'tdl', '长清单', [{ content: 'x', status: 'pending' }], NOW - 3 * HOUR)]
      })
    )
    writeHome({ cards, sessions })
    for (let i = 0; i < 5; i++) locks.busySessions.set(`s-run-${i}`, `turn-l${i}`)
    const r = overview.collectItemsOverview(NOW)
    const items = itemsOf(r)
    const states = items.map((x) => x.state)
    const countState = (s) => states.filter((x) => x === s).length

    eq('L1', items.length, 261, '200+ 条活动（261 条）完整下发')
    eq('L2', [countState('doing'), countState('prep'), countState('done')], [205, 41, 15], '三组条数（无 12 条截断）')
    eq('L3', r.badge, 205, '徽标 = 正在做 205 条')

    const rank = { doing: 0, prep: 1, done: 2 }
    const sortedStates = states.every((s, i) => i === 0 || rank[states[i - 1]] <= rank[s])
    truthy('L4', sortedStates, '三组顺序：正在做 → 准备做 → 已完成')

    eq(
      'L5',
      items.slice(0, 5).map((x) => x.key),
      ['session:s-run-0', 'session:s-run-3', 'session:s-run-1', 'session:s-run-4', 'session:s-run-2'],
      '正在做组内：在跑会话置顶，按活动时间倒序（并列按 key 稳定）'
    )
    const doingCards = items.slice(5, 205)
    const doingSorted = doingCards.every((x, i) => {
      if (i === 0) return true
      const p = doingCards[i - 1]
      return p.daysAgo < x.daysAgo || (p.daysAgo === x.daysAgo && p.key < x.key)
    })
    truthy('L6', doingSorted, '正在做组内其余：按活动时间倒序（并列按 key 稳定）')

    const prepItems = items.slice(205, 246)
    const prepCards = prepItems.filter((x) => x.cards.length > 0)
    const prepCardSorted = prepCards.every((x, i) => i === 0 || prepCards[i - 1].cards[0].createdDaysAgo <= x.cards[0].createdDaysAgo)
    eq(
      'L7',
      {
        prepCardCount: prepCards.length,
        prepCardSorted,
        lastPrepKey: prepItems[prepItems.length - 1].key,
        lastPrepNoCard: prepItems[prepItems.length - 1].cards.length === 0
      },
      { prepCardCount: 40, prepCardSorted: true, lastPrepKey: 'session:s-todos-long', lastPrepNoCard: true },
      '准备做：40 张卡按创建时间倒序，无创建时间的清单会话排最后'
    )
    const doneItems = items.slice(246)
    const doneSorted = doneItems.every((x, i) => i === 0 || doneItems[i - 1].daysAgo <= x.daysAgo)
    truthy('L8', doneSorted && doneItems.every((x) => x.reason === 'closed'), '已完成：按完成天数倒序、全是结项卡')
    eq('L9', new Set(items.map((x) => x.key)).size, 261, '261 条 key 全部唯一')

    const refCount = new Map()
    for (const it of items) for (const c of it.cards) refCount.set(c.id, (refCount.get(c.id) ?? 0) + 1)
    const missing = []
    const dup = []
    for (const c of cards) {
      const n = refCount.get(c.id) ?? 0
      if (n === 0) missing.push(c.id)
      if (n > 1) dup.push(c.id)
    }
    eq('L10', { missing, dup, total: refCount.size }, { missing: [], dup: [], total: 255 }, '255 张卡全部出现且每张只挂一次')
    return
  }

  if (scen === 'errors') {
    const cards = [
      card('c-alive', 1, { column: 'building', createdAt: NOW - 2 * DAY, updatedAt: NOW - HOUR, enteredColumnAt: NOW - HOUR }),
      card('c-trash', 2, { column: 'building', updatedAt: NOW - HOUR, enteredColumnAt: NOW - HOUR, discardedAt: NOW - HOUR }),
      card('c-trash-clarify', 4, { column: 'clarify', updatedAt: NOW - HOUR, discardedAt: NOW - HOUR }),
      card('c-child-of-trash', 5, {
        column: 'building',
        parentId: 'c-trash',
        createdAt: NOW - DAY,
        updatedAt: NOW - HOUR,
        enteredColumnAt: NOW - HOUR
      }),
      card('c-clarify-alive', 6, {
        column: 'clarify',
        createdAt: NOW - 2 * HOUR,
        updatedAt: NOW - 2 * HOUR,
        enteredColumnAt: NOW - 2 * HOUR
      })
    ]
    const sessions = [
      session('s-ask', { updatedAt: NOW - HOUR }),
      session('s-plan', { updatedAt: NOW - HOUR }),
      session('s-mount', { updatedAt: NOW - HOUR }),
      session('s-dispatch', { updatedAt: NOW - HOUR }),
      session('s-busy-pending', { updatedAt: NOW - HOUR }),
      session('s-main', {
        updatedAt: NOW - 10 * DAY,
        members: [memberRef('mem-missing', { at: NOW - 2 * HOUR, status: 'done' })]
      }),
      session('s-alive-todos', {
        updatedAt: NOW - 2 * HOUR,
        todos: [todoEntry('te', 'td-e', '清单', [{ content: 'x', status: 'pending' }], NOW - 2 * HOUR)],
        claims: ['card-ghost']
      }),
      session('s-archived', { archived: true, updatedAt: NOW - HOUR })
    ]
    writeHome({ cards, sessions })
    locks.busySessions.set('s-busy-pending', 'turn-ep')
    state.pendingAsk.set('ask-e', { resolve: () => {}, turnId: 'te-a', sessionId: 's-ask' })
    state.pendingPlan.set('plan-e', { resolve: () => {}, turnId: 'te-b', sessionId: 's-plan', plan: '', toolUseId: '' })
    state.pendingMount.set('mount-e', { resolve: () => {}, turnId: 'te-c', sessionId: 's-mount' })
    state.pendingDispatch.set('disp-e', { resolve: () => {}, turnId: 'te-d', sessionId: 's-dispatch', askedAt: NOW - HOUR })
    state.pendingAsk.set('ask-e2', { resolve: () => {}, turnId: 'te-e', sessionId: 's-busy-pending' })

    const r = overview.collectItemsOverview(NOW)

    eq(
      'E1',
      ['s-ask', 's-plan', 's-mount', 's-dispatch', 's-busy-pending'].map((id) => hasSession(r, id)),
      [false, false, false, false, false],
      '待决请求不进列表（ask / plan / mount / dispatch / 在跑且待决）'
    )
    eq(
      'E2',
      keysOf(r, 'doing').filter((k) =>
        ['session:s-ask', 'session:s-plan', 'session:s-mount', 'session:s-dispatch', 'session:s-busy-pending'].includes(k)
      ),
      [],
      '待决请求不被归入正在做'
    )
    eq(
      'E3',
      { any: hasCard(r, 'c-trash'), own: rootCardOf(r, 'c-trash') !== undefined },
      { any: false, own: false },
      '回收站里的未结卡不出现'
    )
    eq(
      'E4',
      { clarify: hasCard(r, 'c-trash-clarify'), childOfTrash: hasCard(r, 'c-child-of-trash') },
      { clarify: false, childOfTrash: true },
      '回收站里的待澄清卡不出现（挂在它下面的工作项自己成行）'
    )
    const orphan = rootCardOf(r, 'c-child-of-trash')
    eq(
      'E5',
      orphan ? orphan.cards.map((c) => c.id) : null,
      ['c-child-of-trash'],
      '父卡已移除的工作项自己成行，且不引用已移除的父卡'
    )
    eq(
      'E6',
      { archived: hasSession(r, 's-archived'), ghost: hasSession(r, 'mem-missing') },
      { archived: false, ghost: false },
      '已归档会话与不存在的成员会话不出现'
    )
    const allCardIds = new Set(cards.map((c) => c.id))
    const allSessionIds = new Set(sessions.map((s) => s.id))
    const referenced = {
      cards: [...new Set(itemsOf(r).flatMap((x) => x.cards.map((c) => c.id)))],
      sessions: [...new Set(itemsOf(r).flatMap((x) => x.sessions.map((s) => s.id)))]
    }
    eq(
      'E7',
      {
        danglingCards: referenced.cards.filter((id) => !allCardIds.has(id)),
        danglingSessions: referenced.sessions.filter((id) => !allSessionIds.has(id)),
        trashRefs: referenced.cards.filter((id) => id.startsWith('c-trash'))
      },
      { danglingCards: [], danglingSessions: [], trashRefs: [] },
      '结果里没有不存在的引用，也没有已移除对象'
    )
    eq(
      'E8',
      {
        doing: keysOf(r, 'doing'),
        prep: keysOf(r, 'prep'),
        done: keysOf(r, 'done'),
        badge: r.badge
      },
      {
        doing: ['card:c-alive', 'card:c-child-of-trash'],
        prep: ['card:c-clarify-alive', 'session:s-alive-todos'],
        done: [],
        badge: 2
      },
      '正常对象仍按三组输出（待决不占位）'
    )
    return
  }

  if (scen === 'merged') {
    const cards = [
      card('c-parent', 30, {
        column: 'building',
        createdAt: NOW - 30 * DAY,
        closedAt: NOW - 1 * DAY - 2 * HOUR,
        updatedAt: NOW - 1 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 1 * DAY - 2 * HOUR
      }),
      card('c-work', 31, {
        column: 'building',
        parentId: 'c-parent',
        createdAt: NOW - 4 * DAY,
        updatedAt: NOW - 2 * HOUR,
        enteredColumnAt: NOW - 2 * HOUR
      }),
      card('c-work2', 32, {
        column: 'clarify',
        parentId: 'c-parent',
        createdAt: NOW - 3 * DAY - 2 * HOUR,
        updatedAt: NOW - 3 * HOUR,
        enteredColumnAt: NOW - 3 * HOUR
      })
    ]
    writeHome({ cards })
    const r = overview.collectItemsOverview(NOW)
    const items = itemsOf(r)
    eq('M1', items.length, 1, '共享身份键的三条（父卡已结项 + 两个工作项）并成一条')
    const it = items[0]
    eq(
      'M2',
      it
        ? { key: it.key, state: it.state, reason: it.reason, reasons: it.reasons, daysAgo: it.daysAgo }
        : null,
      {
        key: 'merge:card:c-parent+card:c-work+card:c-work2',
        state: 'doing',
        reason: 'building',
        reasons: ['building', 'clarify', 'closed'],
        daysAgo: 0
      },
      '合并后状态取最紧急（doing）、原因全留且按 doing → prep → done 排序'
    )
    eq('M3', it ? it.cards.map((c) => c.id) : null, ['c-work', 'c-work2', 'c-parent'], '引用并集去重（胜出成员在前，其余按最近活动倒序）')
    eq('M4', { badge: r.badge, prep: keysOf(r, 'prep').length, done: keysOf(r, 'done').length }, { badge: 1, prep: 0, done: 0 }, '合并后只计一条正在做')
    return
  }

  if (scen === 'repeat') {
    const cards = [
      card('c-run', 1, { column: 'building', createdAt: NOW - 5 * DAY, updatedAt: NOW - 2 * HOUR, enteredColumnAt: NOW - 2 * HOUR }),
      card('c-prep', 2, { column: 'clarify', createdAt: NOW - 1 * DAY - 2 * HOUR, updatedAt: NOW - 1 * DAY, enteredColumnAt: NOW - 1 * DAY }),
      card('c-parent', 3, {
        column: 'building',
        closedAt: NOW - 2 * DAY - 2 * HOUR,
        updatedAt: NOW - 2 * DAY - 2 * HOUR,
        enteredColumnAt: NOW - 2 * DAY - 2 * HOUR
      }),
      card('c-work', 4, {
        column: 'building',
        parentId: 'c-parent',
        createdAt: NOW - 3 * DAY,
        updatedAt: NOW - HOUR,
        enteredColumnAt: NOW - HOUR
      })
    ]
    const sessions = [
      session('s-run', { updatedAt: NOW - HOUR }),
      session('s-todos', {
        updatedAt: NOW - 2 * HOUR,
        todos: [todoEntry('tr', 'td-r', '清单', [{ content: 'x', status: 'pending' }], NOW - 2 * HOUR)]
      })
    ]
    writeHome({ cards, sessions })
    locks.busySessions.set('s-run', 'turn-r')
    let fetches = 0
    const origFetch = global.fetch
    global.fetch = () => {
      fetches++
      return Promise.reject(new Error('qa: no model request expected'))
    }

    const warm = overview.collectItemsOverview(NOW)
    const before = snapshotDir(process.env.DEVA_HOME)
    const runs = [
      overview.collectItemsOverview(NOW),
      overview.collectItemsOverview(NOW),
      overview.collectItemsOverview(NOW)
    ]
    const after = snapshotDir(process.env.DEVA_HOME)

    eq(
      'R1',
      runs.map((x) => JSON.stringify(x) === JSON.stringify(warm)),
      [true, true, true],
      '同一事实输入连续调用结果稳定（逐字段一致）'
    )
    eq(
      'R2',
      {
        added: Object.keys(after).filter((k) => !(k in before)),
        removed: Object.keys(before).filter((k) => !(k in after)),
        changed: Object.keys(before).filter((k) => before[k] !== after[k])
      },
      { added: [], removed: [], changed: [] },
      '连续调用不新增 / 修改任何持久化文件（无持久化副本）'
    )
    eq('R3', fetches, 0, '连续调用不发起任何模型请求（fetch 0 次）')
    truthy('R4', itemsOf(warm).length > 0, '重复场景夹具确实产出了事项', itemsOf(warm).length)
    global.fetch = origFetch
    return
  }

  throw new Error('未知场景 ' + scen)
}

/* ── 入口 ───────────────────────────────────────────────────────────────────── */

if (MODE.startsWith('--scenario=')) {
  runScenario(MODE.slice('--scenario='.length))
    .then(() => {
      if (fail > 0) process.exit(1)
    })
    .catch((e) => {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    })
} else if (BREAK) {
  runBreak().catch((e) => {
    console.error('break 运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll().catch((e) => {
    console.error('运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}
