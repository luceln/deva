#!/usr/bin/env node
/**
 * #277 判据：更新源前缀、预置候选、并发测速选源、缓存、下载换源。
 *
 * 测产品真身（esbuild 打包 updater.ts + update-sources.ts + config.ts 后 require，不在判据里复刻逻辑）：
 *   prefix-host      只填 host：<前缀>/<通道>.yml 与 <前缀>/update/<通道>.yml 两条并发；都命中时只留根目录那份
 *   prefix-path      带路径前缀（/update）：只试 <前缀>/<通道>.yml，不追加 /update、不回头试根
 *   proxy-url        代理 feed = <前缀>/https://github.com/luceln/deva/releases/download/v<版本>；
 *                    正式/预览两通道各取对应 yml 与带版本号的安装包名；代理 yml 版本与候选不符则不采用
 *   preset-default-off  缺省（或非布尔值）不探测公共代理、get-sources 无代理行
 *   preset-on        开关打开：三个预置代理都探测、最快者排第一、GitHub 直连垫底；全不可用回落 GitHub 直连
 *   speed-order      两 mock 源吞吐不同时选快的；下载第一个 feed = 最快源；缓存记下测速（不含 chosen 字段）
 *   timeout          单源测速超时（4 秒，测速阶段独立预算）判失败、不拖垮别源；yml 不挂时整次探测 < 5 秒；超时源不留测速记录
 *   cache-ttl        写 userData/update-sources-cache.json；6 小时内同源不再测速（但仍发 yml 判活）；过期重测；
 *                    写缓存失败 / 缓存文件坏掉都不中断检查
 *   fallback-network 下载网络类错误按 feeds 顺序换源；全失败回落 GitHub 直连；全网络失败则 error/download；
 *                    feed 全部不可用回落 GitHub 检查
 *   no-switch-404    404 / 校验失败不换源（只试当前 feed，直接 error/download）
 *   multi-range-flag 自建镜像 feed 传 useMultipleRangeRequest:true；代理 feed 传 false
 *   legacy-mirror-url 旧配置值 https://120.46.60.188/update 不改配置仍可检查更新；同 feedBase 只探一次 / 不重复列
 *   scheme-add       无协议前缀自动补 https://（设置写入 + 手改配置读取）
 *   feed-latest      最高版本 ≤ 本机 → 直接 latest、不打 GitHub
 *   get-sources      update:get-sources 只读缓存不发网络；字段完整、chosen 唯一
 *   settings-keep    setPresetProxies / setMirrorUrl / setAcceptPreview 互不冲掉；同值短路不写盘；IPC 类型守卫
 *   custom-proxy-prefix  自定义代理前缀（含非预置）走 checkUpdate 真接线进入 GitHub 代理路径；开关决定预置是否参与
 *   preset-feed-empty-mirror  mirrorUrl 留空仍探预置 feed（check 与 get-sources 同口径）
 *   retry-after-fallback 全部 feed 失败过后点下载仍发请求（不立刻抛「没有可用的更新源」）
 *   probe-wallclock  yml 判活阶段墙钟预算 5 秒（挂起源按 4 秒超时判失败；yml 快时该场景全程仍 < 5 秒）；host 前缀两条路径并发
 *   mark-feed-good   markFeedGood 在缓存无条目时补条目；占位条目不产生 measuredAt
 *   cache-corrupt-warn   缓存损坏打 warn（不静默），仍 available
 *   expired-chosen   过期缓存不把 chosen 标在过期行、所有行 measuredAt 为 null
 *   channel-report   acceptPreview 开但候选是正式版时，代理测速与 chosen 仍能读到（channel 口径一致）
 *   preferred-boost  上次成功源的加权不自我强化：新测速快 5% 就让位
 *   budget-independent  一个候选 yml 挂死时，健康源的测速不被判活预算砍掉（独立 4 秒测速预算内测出 speedBps 数值）
 *   cold-cache-dedupe   冷缓存 + 旧 /update 配置也只有 1 条 feed 行
 *   notes-independent   yml 挂死 + 测速把 5 秒判活预算耗光后，版本说明（notes/<版本>.md）仍读得到
 *   feed-reachable      feed 的 yml 通、Range 测速没拿到响应头时，get-sources 仍把该 feed 当可达（不列代理行）
 *
 * 反向注入（`--break=<name>`）：见文件末 BREAK_WANT。
 * 用法：node .deva/qa/check-update-sources.cjs [--break=<name>]
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, SVC } = H
const OUT = path.join(QA, 'dist', 'update-sources')
const BREAK = H.breakArg()

const { root: ROOT, writeCfg, readCfg } = H.makeTempHome('deva-update-sources-')

const realPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

const LATEST_API = 'https://api.github.com/repos/luceln/deva/releases/latest'
const LIST_API = 'https://api.github.com/repos/luceln/deva/releases?per_page=30'
const PRESET_FEED = 'https://120.46.60.188'
const PROXIES = ['https://wget.la', 'https://gh-proxy.org', 'https://gh-proxy.com']
const GITHUB = 'https://github.com/luceln/deva/releases'
const GH_DIR = (v) => `${GITHUB}/download/v${v}`
const CUR = '0.1.18-plus.6'
const V = '0.1.18-plus.7'
const PV = '0.1.18-plus.7.dev.2'
const RANGE_BYTES = 512 * 1024

/* ── 反向注入 ─────────────────────────────────────────────────────────────── */

const BREAKS = {
  /** 缺省（没写 usePresetProxies）当开，显式 false / 非布尔仍关 → preset-default-off.1 / .2 / .3 红。 */
  'preset-default-on': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        '  return updateSection().usePresetProxies === true',
        '  return updateSection().usePresetProxies === undefined\n    ? true\n    : updateSection().usePresetProxies === true'
      ]
    ]
  },
  /** 测速结果不参与选源（slow.test 两源场景里慢源被排到前面）→ speed-order.2 / speed-order.3 红。 */
  'skip-probe': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  if (a.speedBps != null && b.speedBps != null) {',
        "  if (String((a as any).feedBase ?? (a as any).prefix).includes('slow.test')) return -1\n" +
          "  if (String((b as any).feedBase ?? (b as any).prefix).includes('slow.test')) return 1\n" +
          '  if (a.speedBps != null && b.speedBps != null) {'
      ]
    ]
  },
  /** 任何下载错误都换源（连 404 / 校验失败也换）→ no-switch-404.* 红。 */
  'switch-on-404': {
    file: /services[\\/]updater\.ts$/,
    edits: [['        if (!isNetworkDownloadError(e)) throw e\n', '']]
  },
  /** 缓存永不过期（a.test 源的测速条目不按 TTL 过期）→ cache-ttl.3（过期重测）红。 */
  'cache-ignores-ttl': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '      if (isFresh(prev, now)) {',
        "      if (isFresh(prev, now) || (p.feedBase === 'https://a.test' && isMeasured(prev))) {"
      ]
    ]
  },
  /** 预置代理打开时，代理 feed 仍传 useMultipleRangeRequest:true（GitHub CDN 多 range 回 501 的老毛病）→ multi-range-flag.2 红。 */
  'proxy-multirange-on': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "updater.setFeedURL({ provider: 'generic', url: feedUrl, useMultipleRangeRequest: false })",
        "updater.setFeedURL({ provider: 'generic', url: feedUrl, useMultipleRangeRequest: readUsePresetProxies() })"
      ]
    ]
  },
  /**
   * 代理探测多做两条「兼容」请求（结果不参与选源）：`.../releases/latest/download/<通道文件>` 与目录下的 latest.yml
   * → proxy-url.1（出现 /releases/latest/download）与 proxy-url.5（预览通道也请求了 latest.yml）红；其余代理断言不受影响。
   */
  'proxy-url-latest-download': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  if (!valid.length) return []\n  const ranked = await measureAndRank(valid, opts.cacheChannel)\n',
        '  if (!valid.length) return []\n' +
          '  await Promise.allSettled(\n' +
          '    prefixes.flatMap((prefix) => [\n' +
          '      readChannelYml(`${prefix}/${RELEASES_URL}/latest/download`, opts.channel, deadline),\n' +
          "      readChannelYml(`${prefix}/${ghPath}`, 'latest' as UpdateChannel, deadline)\n" +
          '    ])\n' +
          '  )\n' +
          '  const ranked = await measureAndRank(valid, opts.cacheChannel)\n'
      ]
    ]
  },
  /** 自定义代理前缀不进 GitHub 代理路径（只认预置开关）→ custom-proxy.* 红。 */
  'custom-proxy-not-wired': {
    file: /services[\\/]updater\.ts$/,
    edits: [['    if (mirrorUrl && mirrorUrl !== PRESET_FEED) proxyPrefixes.push(mirrorUrl)\n', '']]
  },
  /** 留空 mirrorUrl 不探预置 feed（回退到「没填就没源」的旧口径）→ preset-feed-empty-mirror.* 红。 */
  'preset-feed-requires-mirror': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  if (!prefixes.includes(PRESET_FEED)) prefixes.push(PRESET_FEED)',
        '  if (opts.prefix && !prefixes.includes(PRESET_FEED)) prefixes.push(PRESET_FEED)'
      ],
      [
        '  if (opts.mirrorUrl !== PRESET_FEED) addFeed(PRESET_FEED)',
        '  if (opts.mirrorUrl && opts.mirrorUrl !== PRESET_FEED) addFeed(PRESET_FEED)'
      ]
    ]
  },
  /** 全部源都失败过后重试不再发请求（退回「没有可用的更新源」的旧口径）→ retry-after-fallback.2 红。 */
  'retry-keeps-no-source': {
    file: /services[\\/]updater\.ts$/,
    edits: [['    const list = pending.length ? pending : feeds\n', '    const list = pending\n']]
  },
  /** yml 判活超时收回 30 秒（不按 4 秒 + 5 秒总预算收紧）→ probe-wallclock.* 红。 */
  'yml-timeout-30s': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [['const YML_TIMEOUT_MS = 4_000', 'const YML_TIMEOUT_MS = 30_000']]
  },
  /** 缓存无条目时 markFeedGood 不补条目（只改已有条目）→ mark-feed-good.1 红。 */
  'mark-good-no-insert': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  next[key] = { ...(prev ?? { at: Date.now(), speedBps: null, ttfbMs: null }), lastGood: true }\n',
        '  if (prev) next[key] = { ...prev, lastGood: true }\n'
      ]
    ]
  },
  /**
   * 版本说明复用已耗尽的判活 deadline（#277 三轮遗留）→ 只剩 notes-independent.1 红。
   * 照旧发 notes 请求（httpCalls 记得到，notes-independent.2 仍绿），但预算负数时请求按 1ms 超时后抛错 → notes 为空。
   */
  'notes-shared-deadline': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  const notes = await readNotes(chosen.feedBase, max)\n',
        '  ;(globalThis as any).__qaReadNotesDeadline = deadline\n' +
          '  const notes = await readNotes(chosen.feedBase, max)\n' +
          '  ;(globalThis as any).__qaReadNotesDeadline = 0\n'
      ],
      [
        '    const res = await httpFetch(`${feedBase}/notes/${encodeURIComponent(version)}.md`, {\n      signal: AbortSignal.timeout(NOTES_TIMEOUT_MS)\n    })\n',
        '    const __d = (globalThis as any).__qaReadNotesDeadline as number\n' +
          '    const __ms = __d ? Math.min(NOTES_TIMEOUT_MS, __d - Date.now()) : NOTES_TIMEOUT_MS\n' +
          '    const res = await httpFetch(`${feedBase}/notes/${encodeURIComponent(version)}.md`, {\n' +
          '      signal: AbortSignal.timeout(Math.max(1, __ms))\n' +
          '    })\n' +
          "    if (__d && __ms <= 0) throw new Error('notes deadline exhausted')\n"
      ]
    ]
  },
  /** yml 通但测速没拿到响应头时不落缓存条目（报告靠条目判 feed 可达 → 误报不可达）→ feed-reachable.1 红。 */
  'feed-reachable-skip-unmeasured': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '    next[key] = {\n      at: valid ? r.at : (prev?.at ?? r.at),',
        '    if (valid || prev) next[key] = {\n      at: valid ? r.at : (prev?.at ?? r.at),'
      ]
    ]
  },
  /**
   * 测速复用 yml 判活阶段的 deadline（预算串台）→ 只应让 budget-independent.1 红。
   * 收窄到「yml 判活阶段实际耗掉 ≥3 秒」才共享，且用完立即清掉，不泄漏到后续用例 / 代理测速。
   */
  'speed-shares-yml-deadline': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  const tied = valid.filter((v) => compareVersions(v.version, max) === 0)\n  const ranked = await measureAndRank(tied, opts.channel)\n',
        '  const tied = valid.filter((v) => compareVersions(v.version, max) === 0)\n' +
          '  ;(globalThis as any).__qaYmlDeadline = Date.now() - (deadline - PROBE_BUDGET_MS) >= 3000 ? deadline : 0\n' +
          '  const ranked = await measureAndRank(tied, opts.channel)\n' +
          '  ;(globalThis as any).__qaYmlDeadline = 0\n'
      ],
      [
        '  const deadline = now + SPEED_TIMEOUT_MS\n',
        '  const deadline = ((globalThis as any).__qaYmlDeadline as number) || now + SPEED_TIMEOUT_MS\n'
      ]
    ]
  },
  /** 缓存损坏静默吞掉（无 warn）→ cache-corrupt-warn.1 红。 */
  'cache-corrupt-silent': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [['    console.warn(`[update-sources] cache unreadable, reset: ${file}`)\n', '']]
  },
  /** 过期缓存仍把 chosen 标在过期测速的行上 → expired-chosen.1 红。 */
  'stale-cache-chosen': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '  const chosenRow = ranked.find((r) => r.fresh) ?? ranked.find((r) => r.lastGood)\n',
        '  const chosenRow = ranked.find((r) => r.fresh) ?? ranked.find((r) => r.entry) ?? ranked.find((r) => r.lastGood)\n'
      ]
    ]
  },
  /** 旧 /update 前缀不按 feedBase 去重（只在 legacy-dedupe 夹具里生效）→ legacy-mirror-url.5 / .6 / .7 红。 */
  'legacy-no-dedupe': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        '      if (seen.has(feedBase)) continue\n',
        '      if (!(globalThis as any).__qaLegacyNoDedupe && seen.has(feedBase)) continue\n'
      ],
      [
        "    if (r.kind !== 'feed' || seenFeedBase.has(r.feedBase)) return\n",
        "    if (r.kind !== 'feed' || (!(globalThis as any).__qaLegacyNoDedupe && seenFeedBase.has(r.feedBase))) return\n"
      ]
    ]
  },
  /** TTL 内连 yml 判活也一起缓存（第二次检查不再发 yml 请求）→ cache-ttl.2b 红。 */
  'cache-yml-cached': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        'export function compareVersions(a: string, b: string): number {',
        'const __qaYmlMemo = new Map<string, ChannelYml>()\n\nexport function compareVersions(a: string, b: string): number {'
      ],
      [
        '  const url = `${feedBase}/${file}`\n  const ms = budgeted(deadline, YML_TIMEOUT_MS)',
        '  const url = `${feedBase}/${file}`\n  if (__qaYmlMemo.has(url)) return __qaYmlMemo.get(url)!\n  const ms = budgeted(deadline, YML_TIMEOUT_MS)'
      ],
      [
        '  return parseUpdateInfo(await res.text(), file, new URL(url)) as ChannelYml',
        '  const __parsed = parseUpdateInfo(await res.text(), file, new URL(url)) as ChannelYml\n  __qaYmlMemo.set(url, __parsed)\n  return __parsed'
      ]
    ]
  }
}

/* ── 桩（harness 的 electron 桩没有 app.getPath，这里补上 userData，供缓存落盘） ── */

const STUBS = H.updaterStubs('__US__')
{
  const marker = 'exports.app = {\n  getVersion: () => C.version,'
  if (!STUBS.electron.includes(marker)) throw new Error('harness electron 桩形状变了：找不到 app.getVersion 锚点')
  STUBS.electron = STUBS.electron.replace(
    marker,
    "exports.app = {\n  getPath: (k) => { if (k !== 'userData') throw new Error('unexpected getPath ' + k); return C.userData },\n  getVersion: () => C.version,"
  )
}

let BUNDLE = ''

async function buildBundle() {
  BUNDLE = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as updater from ${JSON.stringify(path.join(SVC, 'updater.ts'))}`,
      `export * as sources from ${JSON.stringify(path.join(SVC, 'update-sources.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`
    ].join('\n'),
    stubs: STUBS,
    BREAK,
    BREAKS
  })
}

/* ── 夹具：yml、站点、测速响应体 ────────────────────────────────────────────── */

/** electron-builder 产出的 channel yml（字段与真实 latest.yml 同形）。 */
function yml(version) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: DevaPlus-${version}-setup.exe`,
    '    sha512: c2hhNTEy',
    '    size: 88036432',
    `path: DevaPlus-${version}-setup.exe`,
    'sha512: c2hhNTEy',
    "releaseDate: '2026-12-24T14:33:48.000Z'"
  ].join('\n')
}

/** 一个 feed 站点（根目录或某个路径下）的 yml + 安装包测速条目。 */
function feedSite(version, opts = {}) {
  const { ms = 20, at = '' } = opts
  const p = at ? `${at}/` : ''
  return {
    [`${p}latest.yml`]: { text: yml(version) },
    [`${p}plus.yml`]: { text: yml(version) },
    [`${p}DevaPlus-${version}-setup.exe`]: { ms }
  }
}

/** 代理前缀下的 GitHub 下载目录（<前缀>/https://github.com/luceln/deva/releases/download/v<版本>）。 */
function proxySite(version, channel, ms) {
  const dir = GH_DIR(version)
  const file = channel === 'plus' ? 'plus.yml' : 'latest.yml'
  return {
    [`${dir}/${file}`]: { text: yml(version) },
    [`${dir}/DevaPlus-${version}-setup.exe`]: { ms }
  }
}

/** 三个预置代理各自的站点表（ms 按 PROXIES 顺序）。 */
function proxySites(version, channel, msList) {
  const out = {}
  PROXIES.forEach((p, i) => {
    out[p] = proxySite(version, channel, msList[i] ?? 30)
  })
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 测速用的响应体：延迟 ms 后一次给出 512 KiB（sampleMs ≈ ms）。给 signal 时，abort 会像真 fetch 一样让读抛错。 */
function speedBody(ms, signal) {
  let sent = false
  return {
    getReader() {
      return {
        async read() {
          if (sent) return { done: true }
          sent = true
          if (signal) {
            if (signal.aborted) throw new Error('aborted')
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, ms)
              signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t)
                  reject(new Error('aborted'))
                },
                { once: true }
              )
            })
          } else if (ms > 0) await sleep(ms)
          return { done: false, value: new Uint8Array(RANGE_BYTES) }
        },
        async cancel() {}
      }
    }
  }
}

/** 一直不回应的请求：只在 signal abort（4 秒测速超时）时 reject。 */
function hangUntilAbort(init) {
  return new Promise((_resolve, reject) => {
    const sig = init && init.signal
    if (!sig) return
    if (sig.aborted) return reject(new Error('aborted'))
    sig.addEventListener('abort', () => reject(new Error('aborted')))
  })
}

function latestBody(version) {
  return {
    tag_name: `v${version}`,
    assets: [`DevaPlus-${version}-setup.exe`, 'latest.yml'].map((name) => ({ name, state: 'uploaded' }))
  }
}

function listBody(version) {
  return [
    {
      tag_name: `v${version}`,
      draft: false,
      published_at: '2027-01-01T00:00:00Z',
      assets: [`DevaPlus-${version}-setup.exe`, 'plus.yml'].map((name) => ({ name, state: 'uploaded' }))
    }
  ]
}

let udSeq = 0
function fresh(over) {
  return H.loadFresh({
    bundle: BUNDLE,
    controlGlobal: '__US__',
    writeCfg,
    defaults: () => {
      const ud = path.join(ROOT, 'ud', String(++udSeq))
      fs.mkdirSync(ud, { recursive: true })
      return {
        version: CUR,
        packaged: false,
        installedByNsis: false,
        portable: false,
        userData: ud,
        ipcHandlers: {},
        httpCalls: [],
        rangeCalls: [],
        netCalls: [],
        netRequests: [],
        openCalls: [],
        settleCalls: [],
        quitCalls: [],
        updChecks: 0,
        allowAtCheck: [],
        states: [],
        feedCalls: [],
        euDownloads: [],
        latestYmlVersion: CUR,
        plusYmlVersion: CUR,
        latestTag: `v${CUR}`,
        assets: [],
        sites: {},
        httpLatest: null,
        httpList: null,
        dlAttempts: 0,
        dlUrls: [],
        downloadPlan: null,
        /**
         * 假路由：GitHub API 两个地址按 httpLatest / httpList 回；其余 URL 按 sites（最长前缀）查相对路径。
         * 带 Range 头的请求（安装包测速）走 speedBody / hang；没有的按站点条目回文本或 404。
         */
        httpImpl: async function (u, init) {
          const C = this
          const isRange = !!(init && init.headers && init.headers.Range)
          if (isRange) C.rangeCalls.push(u)
          if (u === LATEST_API || u === LIST_API) {
            const r = u === LATEST_API ? C.httpLatest : C.httpList
            if (!r) throw new Error('GitHub API not configured in this case: ' + u)
            if (r.throw) throw new Error(r.throw)
            return {
              ok: r.ok !== false,
              status: r.status ?? (r.ok === false ? 500 : 200),
              json: async () => r.body,
              text: async () => ''
            }
          }
          const bases = Object.keys(C.sites).sort((a, b) => b.length - a.length)
          const base = bases.find((k) => u === k || u.startsWith(`${k}/`))
          const rel = base ? decodeURIComponent(u.slice(base.length + 1)) : ''
          const entry = base ? C.sites[base][rel] : undefined
          if (!entry) return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) }
          if (entry.hang) return hangUntilAbort(init)
          if (entry.throw) throw new Error(entry.throw)
          if (entry.ok === false) {
            return { ok: false, status: entry.status ?? 500, text: async () => entry.text ?? '', json: async () => ({}) }
          }
          if (isRange) {
            if (entry.ms === undefined) return { ok: false, status: 404, text: async () => 'no installer', json: async () => ({}) }
            return { ok: true, status: 206, body: speedBody(entry.ms, init && init.signal), text: async () => '' }
          }
          return {
            ok: true,
            status: 200,
            text: async () => entry.text ?? '',
            json: async () => ({}),
            body: entry.ms !== undefined ? speedBody(entry.ms, init && init.signal) : undefined
          }
        }
      }
    },
    onCreate: (mod, C) => {
      mod.updater.onUpdateState((s) => C.states.push(s))
      // downloadPlan(u, n)：按第 n 次下载抛错（返回字符串）或成功（返回 null），用来测换源 / 不换源
      if (typeof C.downloadPlan === 'function') {
        C.autoUpdater.downloadUpdate = async () => {
          C.dlAttempts += 1
          const u = C.feedCalls.length ? C.feedCalls[C.feedCalls.length - 1].url : ''
          C.dlUrls.push(u)
          const msg = C.downloadPlan(u, C.dlAttempts)
          if (msg) throw new Error(msg)
        }
      }
    },
    over
  })
}

const { check, state: R } = H.createReporter()
let OBS_N = 0
function obs(id, label, detail) {
  OBS_N += 1
  console.log(`  OBS  ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
}

const stateOf = (mod) => mod.updater.updateSnapshot().state
const readCacheFile = (userData) => {
  const f = path.join(userData, 'update-sources-cache.json')
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
}

function countCfgWrites(fn) {
  const realRename = fs.renameSync
  const realWrite = fs.writeFileSync
  let n = 0
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('config.json')) n += 1
    return realRename(from, to)
  }
  fs.writeFileSync = (file, ...rest) => {
    if (String(file).endsWith('config.json')) n += 1
    return realWrite(file, ...rest)
  }
  try {
    fn()
  } finally {
    fs.renameSync = realRename
    fs.writeFileSync = realWrite
  }
  return n
}

/* ── prefix-host / prefix-path ─────────────────────────────────────────────── */

async function prefixTests() {
  // 只填 host：根 404，回退到 /update 命中
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://feeder.test' } },
      sites: { 'https://feeder.test': feedSite(V, { at: 'update', ms: 20 }) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'prefix-host.1',
      '只填 host：先试 <前缀>/latest.yml',
      C.httpCalls.includes('https://feeder.test/latest.yml'),
      JSON.stringify(C.httpCalls)
    )
    check(
      'prefix-host.2',
      'host 前缀根 404 → 回退 <前缀>/update/latest.yml 命中并 available',
      C.httpCalls.includes('https://feeder.test/update/latest.yml') && s.phase === 'available' && s.release?.version === V,
      JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
    )
  }
  // 只填 host：根与 /update 两条并发都发；都命中时只留根目录（根优先，/update 那份旧版本不参与）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://feeder.test' } },
      sites: {
        'https://feeder.test': {
          ...feedSite(V, { ms: 20 }),
          'update/latest.yml': { text: yml('0.1.18-plus.1') }
        }
      }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'prefix-host.3',
      'host 前缀根与 /update 同时命中：两条并发都发出，只留根目录（/update 的旧版本不参与）',
      s.phase === 'available' &&
        s.release?.version === V &&
        C.httpCalls.includes('https://feeder.test/latest.yml') &&
        C.httpCalls.includes('https://feeder.test/update/latest.yml'),
      JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
    )
  }
  // 带路径前缀：只试 <前缀>/latest.yml，不追加 /update、不回头试根
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://feeder.test/update' } },
      sites: { 'https://feeder.test': feedSite(V, { at: 'update', ms: 20 }) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'prefix-path.1',
      '带路径前缀：探测 <前缀>/latest.yml 并 available',
      C.httpCalls.includes('https://feeder.test/update/latest.yml') &&
        s.phase === 'available' &&
        s.release?.version === V,
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
    check(
      'prefix-path.2',
      '带路径前缀不追加 /update、也不回头试根',
      !C.httpCalls.some((u) => u.includes('/update/update/')) && !C.httpCalls.includes('https://feeder.test/latest.yml'),
      JSON.stringify(C.httpCalls)
    )
  }
}

/* ── proxy-url ─────────────────────────────────────────────────────────────── */

async function proxyUrlTests() {
  // 正式通道：代理前缀拼 <前缀>/https://github.com/luceln/deva/releases/download/v<版本>
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    const dir = GH_DIR(V)
    check(
      'proxy-url.1',
      '代理 feed = <前缀>/https://github.com/.../releases/download/v<版本>（不认 /releases/latest/download）',
      PROXIES.every((p) => C.httpCalls.includes(`${p}/${dir}/latest.yml`)) &&
        !C.httpCalls.some((u) => u.includes('/releases/latest/download')),
      JSON.stringify(C.httpCalls.filter((u) => u.startsWith('https://')))
    )
    check(
      'proxy-url.2',
      '代理测速请求的是代理 yml 给的带版本号安装包名',
      PROXIES.every((p) => C.rangeCalls.includes(`${p}/${dir}/DevaPlus-${V}-setup.exe`)),
      JSON.stringify(C.rangeCalls)
    )
    check('proxy-url.3', 'GitHub 候选 available 且版本正确', s.phase === 'available' && s.release?.version === V, JSON.stringify(s))
    await mod.updater.downloadUpdate()
    check(
      'proxy-url.4',
      '下载第一个 feed 是测速最快的代理 feed',
      C.feedCalls.length >= 1 && C.feedCalls[0].url === `${PROXIES[0]}/${dir}`,
      JSON.stringify(C.feedCalls)
    )
  }
  // 预览通道：预览候选取名 plus.yml
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true, acceptPreview: true } },
      httpList: { body: listBody(PV) },
      plusYmlVersion: PV,
      sites: proxySites(PV, 'plus', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    const dir = GH_DIR(PV)
    check(
      'proxy-url.5',
      '预览候选（dev.N）：代理 feed 取 plus.yml（不取 latest.yml）',
      PROXIES.every((p) => C.httpCalls.includes(`${p}/${dir}/plus.yml`)) &&
        !PROXIES.some((p) => C.httpCalls.includes(`${p}/${dir}/latest.yml`)) &&
        s.phase === 'available' &&
        s.release?.version === PV,
      JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
    )
    check(
      'proxy-url.6',
      '预览候选下测速用的安装包名带预览版本号',
      PROXIES.every((p) => C.rangeCalls.includes(`${p}/${dir}/DevaPlus-${PV}-setup.exe`)),
      JSON.stringify(C.rangeCalls)
    )
  }
  // 代理 yml 版本与候选版本不符 → 不采用代理，只剩 GitHub 直连
  {
    const dir = GH_DIR(V)
    const sites = {}
    PROXIES.forEach((p) => {
      sites[p] = {
        [`${dir}/latest.yml`]: { text: yml(CUR) },
        [`${dir}/DevaPlus-${V}-setup.exe`]: { ms: 20 }
      }
    })
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'proxy-url.7',
      '代理 yml 版本与候选不符 → 不采用代理，直接用 GitHub 直连 feed',
      C.feedCalls.length === 1 && C.feedCalls[0].url === dir && C.rangeCalls.length === 0,
      JSON.stringify({ feeds: C.feedCalls, range: C.rangeCalls })
    )
  }
}

/* ── preset-default-off / preset-on ────────────────────────────────────────── */

async function presetTests() {
  // 缺省（不写 usePresetProxies）：公共代理不进候选。mirrorUrl 给它写预置前缀——与留空等价（都只探预置 feed），
  // 但不受「留空 mirrorUrl 不探预置 feed」那条破坏性注入牵连（见 preset-feed-empty-mirror）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: PRESET_FEED } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    mod.updater.registerUpdaterIpc(() => null)
    check(
      'preset-default-off.1',
      '缺省：getPresetProxies() 与 IPC update:get-preset-proxies 都为 false',
      mod.updater.getPresetProxies() === false && C.ipcHandlers['update:get-preset-proxies'](null) === false,
      JSON.stringify({ direct: mod.updater.getPresetProxies(), ipc: C.ipcHandlers['update:get-preset-proxies'](null) })
    )
    const reportBefore = C.ipcHandlers['update:get-sources'](null)
    check(
      'preset-default-off.3',
      'get-sources：缺省无任何代理行（只有预置 feed 行 + GitHub 直连行）',
      Array.isArray(reportBefore.sources) &&
        !reportBefore.sources.some((r) => r.kind === 'proxy') &&
        reportBefore.sources.filter((r) => r.kind === 'feed').length === 1 &&
        reportBefore.sources.filter((r) => r.kind === 'feed')[0].prefix === PRESET_FEED &&
        reportBefore.sources.some((r) => r.kind === 'github' && r.prefix === GITHUB),
      JSON.stringify(reportBefore)
    )
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'preset-default-off.2',
      '缺省不探测任何公共代理（无代理 yml / 测速请求）',
      !C.httpCalls.some((u) => PROXIES.some((p) => u.startsWith(p))) &&
        !C.rangeCalls.some((u) => PROXIES.some((p) => u.startsWith(p))),
      JSON.stringify(C.httpCalls)
    )
  }
  // 开关关（显式 false）：下载 feed 只有 GitHub 直连一条
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: false } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'preset-default-off.4',
      '开关关（显式 false）：下载 feed 只有 GitHub 直连一条',
      C.feedCalls.length === 1 && C.feedCalls[0].url === GH_DIR(V),
      JSON.stringify(C.feedCalls)
    )
  }
  // 非布尔值（手改坏）：严格 === true 才算开
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: 'yes' } },
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    check(
      'preset-default-off.5',
      'usePresetProxies 非布尔（"yes"）按关：getPresetProxies false、无代理请求',
      mod.updater.getPresetProxies() === false && !C.httpCalls.some((u) => PROXIES.some((p) => u.startsWith(p))),
      JSON.stringify({ v: mod.updater.getPresetProxies(), calls: C.httpCalls })
    )
  }
  // 开关打开：三个预置代理都参与，最快者排第一、GitHub 直连垫底
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    mod.updater.registerUpdaterIpc(() => null)
    check('preset-on.1a', '配置 usePresetProxies=true：getPresetProxies() 为 true', mod.updater.getPresetProxies() === true, String(mod.updater.getPresetProxies()))
    await mod.updater.checkUpdate()
    const dir = GH_DIR(V)
    check(
      'preset-on.1',
      '开关打开：三个预置代理的 yml 都探测',
      PROXIES.every((p) => C.httpCalls.includes(`${p}/${dir}/latest.yml`)),
      JSON.stringify(C.httpCalls)
    )
    const report = C.ipcHandlers['update:get-sources'](null)
    const proxyRows = report.sources.filter((r) => r.kind === 'proxy')
    const chosenRows = report.sources.filter((r) => r.chosen)
    check(
      'preset-on.2',
      'get-sources：3 个 proxy 行 + 1 个 github 行，chosen 是测速最快的代理',
      proxyRows.length === 3 &&
        report.sources.some((r) => r.kind === 'github') &&
        chosenRows.length === 1 &&
        chosenRows[0].prefix === PROXIES[0] &&
        proxyRows.every((r) => typeof r.speedBps === 'number'),
      JSON.stringify(report.sources.map((r) => ({ p: r.prefix, k: r.kind, bps: r.speedBps, c: r.chosen })))
    )
    await mod.updater.downloadUpdate()
    check(
      'preset-on.3',
      '下载首选 feed = 最快代理；代理全可用时不碰 GitHub',
      C.feedCalls.length === 1 && C.feedCalls[0].url === `${PROXIES[0]}/${dir}` && C.euDownloads.length === 1,
      JSON.stringify({ feeds: C.feedCalls, eu: C.euDownloads.length })
    )
    check('preset-on.4', '下载完成 phase=downloaded', stateOf(mod).phase === 'downloaded', JSON.stringify(stateOf(mod)))
  }
  // 代理全不可用 → 回落 GitHub 直连
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: {}
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'preset-on.5',
      '开关打开但代理 yml 全 404 → GitHub 直连兜底（feed 只有 GitHub direct）',
      C.feedCalls.length === 1 && C.feedCalls[0].url === GH_DIR(V) && stateOf(mod).phase === 'downloaded',
      JSON.stringify({ feeds: C.feedCalls, s: stateOf(mod).phase })
    )
  }
  // 代理都失败后 + 下载第一个失败 → 最终 github 直连是最后一条
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260]),
      downloadPlan: (_u, n) => (n === 1 ? 'socket hang up' : null)
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'preset-on.6',
      '最快代理下载网络失败 → 下一源是第二个代理（按测速顺序），不是 GitHub',
      C.dlUrls.length === 2 && C.dlUrls[1] === `${PROXIES[1]}/${GH_DIR(V)}` && stateOf(mod).phase === 'downloaded',
      JSON.stringify(C.dlUrls)
    )
  }
}

/* ── speed-order / timeout ─────────────────────────────────────────────────── */

async function speedTests() {
  // 两 mock 源：slow.test 250ms/512KiB（≈2 MB/s）、预置 feed 20ms/512KiB（≈26 MB/s）
  {
    const SLOW = 'https://slow.test'
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: SLOW } },
      packaged: true,
      installedByNsis: true,
      latestYmlVersion: V,
      sites: { [SLOW]: feedSite(V, { ms: 250 }), [PRESET_FEED]: feedSite(V, { ms: 20 }) }
    })
    mod.updater.registerUpdaterIpc(() => null)
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'speed-order.1',
      '两源同版本 → 都测速，state available',
      s.phase === 'available' &&
        s.release?.version === V &&
        C.rangeCalls.includes(`${SLOW}/DevaPlus-${V}-setup.exe`) &&
        C.rangeCalls.includes(`${PRESET_FEED}/DevaPlus-${V}-setup.exe`),
      JSON.stringify({ s: s.phase, range: C.rangeCalls })
    )
    const report = C.ipcHandlers['update:get-sources'](null)
    const fast = report.sources.find((r) => r.prefix === PRESET_FEED)
    const slow = report.sources.find((r) => r.prefix === SLOW)
    const chosen = report.sources.filter((r) => r.chosen)
    obs(
      'speed-order',
      '两源测速值（bps）',
      JSON.stringify({ fast: fast?.speedBps, slow: slow?.speedBps, fastTtfb: fast?.ttfbMs, slowTtfb: slow?.ttfbMs })
    )
    check(
      'speed-order.2',
      '测速快的源（20ms）选为首选，慢源（250ms）仍留在列表里带测速值',
      !!fast &&
        !!slow &&
        typeof fast.speedBps === 'number' &&
        typeof slow.speedBps === 'number' &&
        fast.speedBps > slow.speedBps * 2 &&
        chosen.length === 1 &&
        chosen[0].prefix === PRESET_FEED,
      JSON.stringify(report.sources.map((r) => ({ p: r.prefix, bps: r.speedBps, c: r.chosen })))
    )
    await mod.updater.downloadUpdate()
    check(
      'speed-order.3',
      '下载第一个 feed = 测速最快的源',
      C.feedCalls.length === 1 && C.feedCalls[0].url === PRESET_FEED,
      JSON.stringify(C.feedCalls)
    )
    const cache = readCacheFile(C.userData)
    const kFast = `latest|${PRESET_FEED}`
    const kSlow = `latest|${SLOW}`
    check(
      'speed-order.4',
      '缓存记下两源测速、不含 chosen 字段（首选由测速结果算，不落盘）',
      !!cache &&
        !!cache[kFast] &&
        !!cache[kSlow] &&
        typeof cache[kFast].speedBps === 'number' &&
        typeof cache[kSlow].speedBps === 'number' &&
        !('chosen' in cache[kFast]) &&
        !('chosen' in cache[kSlow]) &&
        typeof cache[kFast].at === 'number',
      JSON.stringify(cache && { fast: cache[kFast], slow: cache[kSlow] })
    )
  }
  // 单源测速挂住（测速阶段 4 秒超时）：不拖垮别源；yml 快 + 单源 4 秒超时，本场景全程 < 5 秒
  {
    const HANG = 'https://hang.test'
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: HANG } },
      packaged: true,
      installedByNsis: true,
      latestYmlVersion: V,
      sites: {
        [HANG]: {
          'latest.yml': { text: yml(V) },
          [`DevaPlus-${V}-setup.exe`]: { hang: true }
        },
        [PRESET_FEED]: feedSite(V, { ms: 20 })
      }
    })
    mod.updater.registerUpdaterIpc(() => null)
    const t0 = Date.now()
    await mod.updater.checkUpdate()
    const elapsed = Date.now() - t0
    obs('timeout', '含 4 秒测速超时的整次检查耗时（ms）', elapsed)
    check(
      'timeout.1',
      '单源测速超时（4 秒，测速阶段独立预算）判失败，本场景全程 < 5 秒',
      elapsed < 5000 && C.rangeCalls.includes(`${HANG}/DevaPlus-${V}-setup.exe`),
      JSON.stringify({ elapsed, range: C.rangeCalls })
    )
    await mod.updater.downloadUpdate()
    check(
      'timeout.2',
      '超时源不选中：首选是另一个可用源（预置 feed）',
      C.feedCalls.length === 1 && C.feedCalls[0].url === PRESET_FEED && stateOf(mod).phase === 'downloaded',
      JSON.stringify({ feeds: C.feedCalls, s: stateOf(mod).phase })
    )
    const report = C.ipcHandlers['update:get-sources'](null)
    const hangRow = report.sources.find((r) => r.prefix === HANG)
    check(
      'timeout.3',
      '超时源没有测速记录（speedBps / ttfbMs / measuredAt 均为 null，不当成 0 速）',
      !!hangRow && hangRow.speedBps === null && hangRow.ttfbMs === null && hangRow.measuredAt === null,
      JSON.stringify(hangRow)
    )
  }
}

/* ── cache-ttl ─────────────────────────────────────────────────────────────── */

async function cacheTests() {
  const A = 'https://a.test'
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: A } },
      latestYmlVersion: V,
      sites: { [A]: feedSite(V, { ms: 30 }), [PRESET_FEED]: feedSite(V, { ms: 60 }) }
    })
    await mod.updater.checkUpdate()
    const cache = readCacheFile(C.userData)
    const kA = `latest|${A}`
    const kP = `latest|${PRESET_FEED}`
    check(
      'cache-ttl.1',
      '首次检查写 userData/update-sources-cache.json：两源测速，缓存不含 chosen 字段',
      !!cache &&
        !!cache[kA] &&
        !!cache[kP] &&
        typeof cache[kA].speedBps === 'number' &&
        typeof cache[kP].speedBps === 'number' &&
        !('chosen' in cache[kA]) &&
        !('chosen' in cache[kP]),
      JSON.stringify(cache)
    )
    const nAfter1 = C.rangeCalls.length
    check('cache-ttl.1b', '前置：首次检查两个源各测速一次', nAfter1 === 2, JSON.stringify(C.rangeCalls))
    // 6 小时内再检查：测速请求不重复
    await mod.updater.checkUpdate()
    check(
      'cache-ttl.2',
      '6 小时内再检查：同源不再重新测速（Range 请求数不变）',
      C.rangeCalls.length === nAfter1 && stateOf(mod).phase === 'available',
      JSON.stringify({ before: nAfter1, after: C.rangeCalls.length })
    )
    // TTL 内省掉的只是 512KiB 测速；yml 判活每次都发（版本每天在变）
    check(
      'cache-ttl.2b',
      '6 小时内再检查：yml 判活每次都发（两次检查后各源 yml 请求数 === 2）',
      C.httpCalls.filter((u) => u === `${A}/latest.yml`).length === 2 &&
        C.httpCalls.filter((u) => u === `${PRESET_FEED}/latest.yml`).length === 2,
      JSON.stringify({ a: C.httpCalls.filter((u) => u === `${A}/latest.yml`).length, p: C.httpCalls.filter((u) => u === `${PRESET_FEED}/latest.yml`).length, calls: C.httpCalls })
    )
    // 把缓存时间戳改到 7 小时前 → 过期重测
    const old = Date.now() - 7 * 60 * 60 * 1000
    const expired = JSON.parse(JSON.stringify(cache))
    for (const k of Object.keys(expired)) expired[k].at = old
    fs.writeFileSync(path.join(C.userData, 'update-sources-cache.json'), JSON.stringify(expired))
    await mod.updater.checkUpdate()
    check(
      'cache-ttl.3',
      '缓存过期（7 小时前）→ 重新测速（Range 请求数 +2）',
      C.rangeCalls.length === nAfter1 + 2,
      JSON.stringify({ before: nAfter1, after: C.rangeCalls.length })
    )
  }
  // 写缓存失败（userData 是个文件、建不了目录）→ 不中断检查
  {
    const bad = path.join(ROOT, 'not-a-dir')
    fs.writeFileSync(bad, 'x')
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: A } },
      latestYmlVersion: V,
      userData: bad,
      sites: { [A]: feedSite(V, { ms: 20 }) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'cache-ttl.4',
      '写缓存失败（userData 不可用）不中断检查：仍 available',
      s.phase === 'available' && s.release?.version === V && C.rangeCalls.length === 1,
      JSON.stringify({ s: s.phase, range: C.rangeCalls })
    )
  }
  // 缓存文件坏掉（非 JSON）→ 静默降级、重新测速
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: A } },
      latestYmlVersion: V,
      sites: { [A]: feedSite(V, { ms: 20 }) }
    })
    fs.writeFileSync(path.join(C.userData, 'update-sources-cache.json'), '{broken json')
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'cache-ttl.5',
      '缓存文件损坏 → 静默降级（重新测速、不报错、available）',
      s.phase === 'available' && s.release?.version === V && C.rangeCalls.length === 1,
      JSON.stringify({ s: s.phase, range: C.rangeCalls })
    )
  }
}

/* ── fallback-network / no-switch-404 ──────────────────────────────────────── */

const DL_FEED = 'https://dl.test'

function dlSetup(over = {}) {
  return {
    config: { update: { mirrorUrl: DL_FEED } },
    packaged: true,
    installedByNsis: true,
    latestYmlVersion: V,
    sites: { [DL_FEED]: feedSite(V, { ms: 20 }), [PRESET_FEED]: feedSite(V, { ms: 150 }) },
    ...over
  }
}

async function fallbackTests() {
  // 网络错误按 feeds 顺序换源，最后 GitHub 直连成功
  {
    const { mod, C } = fresh(
      dlSetup({
        downloadPlan: (_u, n) => (n === 1 ? 'net::ERR_CONNECTION_RESET' : n === 2 ? 'socket hang up' : null)
      })
    )
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'fallback-network.1',
      '网络类错误按 feeds 顺序换源：自定义 feed → 预置 feed → GitHub 直连',
      JSON.stringify(C.dlUrls) ===
        JSON.stringify([DL_FEED, PRESET_FEED, GH_DIR(V)]) &&
        JSON.stringify(C.feedCalls.map((f) => f.url)) === JSON.stringify(C.dlUrls),
      JSON.stringify({ dlUrls: C.dlUrls, feeds: C.feedCalls.map((f) => f.url) })
    )
    check(
      'fallback-network.2',
      '前两源网络失败后 GitHub 直连成功 → phase=downloaded',
      stateOf(mod).phase === 'downloaded' && C.dlAttempts === 3,
      JSON.stringify({ s: stateOf(mod).phase, n: C.dlAttempts })
    )
  }
  // 所有源都网络失败 → error/download，最后尝试的是 GitHub 直连
  {
    const { mod, C } = fresh(dlSetup({ downloadPlan: () => 'ETIMEDOUT' }))
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = stateOf(mod)
    check(
      'fallback-network.3',
      '全网络失败 → error/download，三条 feed 依次试完（最后是 GitHub 直连）',
      s.phase === 'error' &&
        s.stage === 'download' &&
        C.dlAttempts === 3 &&
        C.dlUrls[C.dlUrls.length - 1] === GH_DIR(V),
      JSON.stringify({ s: { phase: s.phase, stage: s.stage, msg: s.message }, dlUrls: C.dlUrls })
    )
  }
  // feed 全部不可用（404）→ 回落 GitHub 检查
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: DL_FEED } },
      latestYmlVersion: V,
      sites: {},
      httpLatest: { body: latestBody(V) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'fallback-network.4',
      'feed 全 404 → 回落 GitHub 检查（available，GitHub API 被调）',
      s.phase === 'available' && s.release?.version === V && C.httpCalls.includes(LATEST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
}

async function noSwitchTests() {
  // 404：不换源
  {
    const { mod, C } = fresh(dlSetup({ downloadPlan: (_u, n) => (n === 1 ? 'HttpError: 404 Not Found' : null) }))
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = stateOf(mod)
    check(
      'no-switch-404.1',
      '下载 404 不换源：只试当前 feed 一次，直接 error/download',
      C.dlAttempts === 1 && C.feedCalls.length === 1 && s.phase === 'error' && s.stage === 'download' && /404/.test(s.message),
      JSON.stringify({ s: { phase: s.phase, stage: s.stage, msg: s.message }, feeds: C.feedCalls.length })
    )
  }
  // 校验失败：不换源
  {
    const { mod, C } = fresh(
      dlSetup({ downloadPlan: (_u, n) => (n === 1 ? 'sha512 checksum mismatch' : null) })
    )
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = stateOf(mod)
    check(
      'no-switch-404.2',
      '校验失败（sha512 mismatch）不换源：只试一次，error/download',
      C.dlAttempts === 1 && C.feedCalls.length === 1 && s.phase === 'error' && s.stage === 'download' && /sha512/.test(s.message),
      JSON.stringify({ s: { phase: s.phase, stage: s.stage, msg: s.message }, feeds: C.feedCalls.length })
    )
  }
}

/* ── multi-range-flag ──────────────────────────────────────────────────────── */

async function multiRangeTests() {
  // 自建镜像 feed（自定义前缀本身是镜像）→ true
  {
    const { mod, C } = fresh(dlSetup())
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const f = C.feedCalls[0] || {}
    check(
      'multi-range-flag.1',
      '自建镜像 feed：setFeedURL 传 useMultipleRangeRequest:true（url 是镜像目录）',
      f.provider === 'generic' && f.url === DL_FEED && f.useMultipleRangeRequest === true,
      JSON.stringify(C.feedCalls)
    )
  }
  // 代理 feed → false
  {
    const { mod, C } = fresh({
      config: { update: { usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const f = C.feedCalls[0] || {}
    check(
      'multi-range-flag.2',
      '代理 feed：setFeedURL 传 useMultipleRangeRequest:false',
      f.provider === 'generic' && f.url === `${PROXIES[0]}/${GH_DIR(V)}` && f.useMultipleRangeRequest === false,
      JSON.stringify(C.feedCalls)
    )
  }
  // GitHub 直连：只记观察值（卡片只要求代理 false、自建 true）
  {
    const { mod, C } = fresh({
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const f = C.feedCalls[0] || {}
    obs('multi-range-flag', 'GitHub 直连 feed 的 useMultipleRangeRequest', JSON.stringify({ url: f.url, flag: f.useMultipleRangeRequest }))
  }
}

/* ── legacy-mirror-url ─────────────────────────────────────────────────────── */

async function legacyTests() {
  const LEGACY = 'https://120.46.60.188/update'
  const { mod, C } = fresh({
    config: { update: { mirrorUrl: LEGACY } },
    latestYmlVersion: V,
    sites: { 'https://120.46.60.188': feedSite(V, { at: 'update', ms: 20 }) }
  })
  mod.updater.registerUpdaterIpc(() => null)
  check(
    'legacy-mirror-url.1',
    '旧配置值原样读回（不改配置）',
    mod.updater.getMirrorUrl() === LEGACY && readCfg().update.mirrorUrl === LEGACY,
    JSON.stringify({ got: mod.updater.getMirrorUrl(), cfg: readCfg() })
  )
  await mod.updater.checkUpdate()
  const s = stateOf(mod)
  check(
    'legacy-mirror-url.2',
    '旧值仍能检查更新：探测 <值>/latest.yml 并 available',
    C.httpCalls.includes(`${LEGACY}/latest.yml`) && s.phase === 'available' && s.release?.version === V,
    JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
  )
  check(
    'legacy-mirror-url.3',
    '旧值不再追加 /update（无 /update/update/ 请求）',
    !C.httpCalls.some((u) => u.includes('/update/update/')),
    JSON.stringify(C.httpCalls)
  )
  const report = C.ipcHandlers['update:get-sources'](null)
  const rows = report.sources
  const feedRows = rows.filter((r) => r.kind === 'feed')
  check(
    'legacy-mirror-url.4',
    'get-sources：旧值与前缀目录解析到同一 feedBase，只列一条 feed 行；另有 github 行',
    feedRows.length === 1 && feedRows[0].prefix === LEGACY && rows.some((r) => r.kind === 'github'),
    JSON.stringify(rows)
  )
}

/** 旧值 `.../update` 与预置前缀（`https://120.46.60.188`）解析到同一个 feed 目录：同一份 yml / 测速 / feed 都不能重复。 */
async function legacyDedupeTests() {
  const LEGACY = 'https://120.46.60.188/update'
  const FEED_BASE = 'https://120.46.60.188/update'
  globalThis.__qaLegacyNoDedupe = 1
  const { mod, C } = fresh({
    config: { update: { mirrorUrl: LEGACY } },
    packaged: true,
    installedByNsis: true,
    latestYmlVersion: V,
    sites: { 'https://120.46.60.188': feedSite(V, { at: 'update', ms: 20 }) },
    downloadPlan: () => 'ETIMEDOUT'
  })
  mod.updater.registerUpdaterIpc(() => null)
  await mod.updater.checkUpdate()
  const ymlCalls = C.httpCalls.filter((u) => u === `${FEED_BASE}/latest.yml`)
  const speedCalls = C.rangeCalls.filter((u) => u === `${FEED_BASE}/DevaPlus-${V}-setup.exe`)
  check(
    'legacy-mirror-url.5',
    '旧 /update 值与前缀目录同一 feedBase：yml 只探一次、512KiB 只测一次',
    ymlCalls.length === 1 && speedCalls.length === 1,
    JSON.stringify({ yml: ymlCalls.length, speed: speedCalls.length, http: C.httpCalls, range: C.rangeCalls })
  )
  const rows = C.ipcHandlers['update:get-sources'](null).sources
  const feedRows = rows.filter((r) => r.kind === 'feed')
  check(
    'legacy-mirror-url.6',
    'get-sources 不列两行同速（feed 行只有 1 条，没有同 feedBase 的重复行）',
    feedRows.length === 1 && feedRows[0].prefix === LEGACY && new Set(rows.map((r) => `${r.kind}|${r.prefix}`)).size === rows.length,
    JSON.stringify(rows)
  )
  await mod.updater.downloadUpdate()
  const urls = C.feedCalls.map((f) => f.url)
  check(
    'legacy-mirror-url.7',
    'found.feeds 去重：下载候选是 [旧目录 feed, GitHub 直连]，没有重复的同目录 feed',
    JSON.stringify(urls) === JSON.stringify([FEED_BASE, GH_DIR(V)]),
    JSON.stringify(urls)
  )
  delete globalThis.__qaLegacyNoDedupe
}

/* ── scheme-add ────────────────────────────────────────────────────────────── */

async function schemeTests() {
  {
    const { mod, C } = fresh({})
    const n = mod.sources.normalizeSourcePrefix
    check(
      'scheme-add.1',
      'normalizeSourcePrefix：无协议补 https://、去空白与末尾斜杠、空串→""、非法→null',
      n('120.46.60.188') === 'https://120.46.60.188' &&
        n(' 120.46.60.188/update/ ') === 'https://120.46.60.188/update' &&
        n('https://wget.la') === 'https://wget.la' &&
        n('') === '' &&
        n('ftp://bad') === null &&
        n(null) === null,
      JSON.stringify({ a: n('120.46.60.188'), b: n(' 120.46.60.188/update/ '), c: n('ftp://bad'), d: n(null) })
    )
    const ok = mod.updater.setMirrorUrl('120.46.60.188')
    check(
      'scheme-add.2',
      'setMirrorUrl 接受无协议前缀并补 https:// 落盘',
      ok === true && mod.updater.getMirrorUrl() === 'https://120.46.60.188' && readCfg().update?.mirrorUrl === 'https://120.46.60.188',
      JSON.stringify({ ok, got: mod.updater.getMirrorUrl(), cfg: readCfg() })
    )
    const ok2 = mod.updater.setMirrorUrl('120.46.60.188/update/')
    check(
      'scheme-add.3',
      'setMirrorUrl 带路径和末尾斜杠的无协议前缀 → https://120.46.60.188/update',
      ok2 === true && mod.updater.getMirrorUrl() === 'https://120.46.60.188/update',
      JSON.stringify({ ok2, got: mod.updater.getMirrorUrl() })
    )
    const ok3 = mod.updater.setMirrorUrl('ftp://bad')
    check('scheme-add.4', 'setMirrorUrl 其它协议仍拒绝（false）', ok3 === false && mod.updater.getMirrorUrl() === 'https://120.46.60.188/update', JSON.stringify({ ok3 }))
  }
  // 手改配置写了无协议值 → 检查时也补成 https 前缀去探
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'feeder.test' } },
      latestYmlVersion: V,
      sites: { 'https://feeder.test': feedSite(V, { ms: 20 }) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'scheme-add.5',
      '配置里的无协议值读取时补 https:// 并正常检查（available）',
      mod.updater.getMirrorUrl() === 'https://feeder.test' &&
        C.httpCalls.includes('https://feeder.test/latest.yml') &&
        s.phase === 'available' &&
        s.release?.version === V,
      JSON.stringify({ got: mod.updater.getMirrorUrl(), s: s.phase, calls: C.httpCalls })
    )
  }
}

/* ── feed-latest ───────────────────────────────────────────────────────────── */

async function feedLatestTests() {
  const M = 'https://m.test'
  // 版本等于本机 → latest，不打 GitHub（GitHub API 设成不可达，回落就会 error）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: M } },
      latestYmlVersion: V,
      sites: { [M]: feedSite(CUR, { ms: 20 }), [PRESET_FEED]: feedSite(CUR, { ms: 20 }) },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'feed-latest.1',
      '最高版本等于本机 → 直接 latest、不打 GitHub API',
      s.phase === 'latest' && !C.httpCalls.includes(LATEST_API) && !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // 版本低于本机 → 同样 latest，不打 GitHub
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: M } },
      latestYmlVersion: V,
      sites: { [M]: feedSite('0.1.18-plus.5', { ms: 20 }), [PRESET_FEED]: feedSite('0.1.18-plus.5', { ms: 20 }) },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'feed-latest.2',
      '最高版本低于本机 → 直接 latest、不打 GitHub API',
      s.phase === 'latest' && !C.httpCalls.includes(LATEST_API) && !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // 取两源最高版本：自定义低于本机、预置等于本机 → max 仍 ≤ 本机 → latest，不打 GitHub
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: M } },
      latestYmlVersion: V,
      sites: { [M]: feedSite('0.1.18-plus.5', { ms: 20 }), [PRESET_FEED]: feedSite(CUR, { ms: 20 }) },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'feed-latest.3',
      '两源取最高版本后仍 ≤ 本机 → latest、不打 GitHub API',
      s.phase === 'latest' && !C.httpCalls.includes(LATEST_API) && !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // 自定义低、预置更高 → 有新版；且注速只在给出最高版本的源里测（低版本源不测速）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: M } },
      latestYmlVersion: V,
      sites: { [M]: feedSite('0.1.18-plus.5', { ms: 20 }), [PRESET_FEED]: feedSite(V, { ms: 60 }) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'feed-latest.4',
      '只有预置源有更高版本 → available 取预置版本，且只对给出最高版本的源测速',
      s.phase === 'available' &&
        s.release?.version === V &&
        C.rangeCalls.length === 1 &&
        C.rangeCalls[0] === `${PRESET_FEED}/DevaPlus-${V}-setup.exe`,
      JSON.stringify({ s: s.phase, v: s.release?.version, range: C.rangeCalls })
    )
  }
}

/* ── get-sources ───────────────────────────────────────────────────────────── */

async function getSourcesTests() {
  const M = 'https://m.test'
  const { mod, C } = fresh({
    config: { update: { mirrorUrl: M } },
    latestYmlVersion: V,
    sites: { [M]: feedSite(V, { ms: 20 }), [PRESET_FEED]: feedSite(V, { ms: 120 }) }
  })
  mod.updater.registerUpdaterIpc(() => null)
  await mod.updater.checkUpdate()
  const callsBefore = C.httpCalls.length
  const rangeBefore = C.rangeCalls.length
  const report = C.ipcHandlers['update:get-sources'](null)
  check(
    'get-sources.1',
    'update:get-sources 只读缓存：不发任何网络请求',
    C.httpCalls.length === callsBefore && C.rangeCalls.length === rangeBefore,
    JSON.stringify({ http: C.httpCalls.length - callsBefore, range: C.rangeCalls.length - rangeBefore })
  )
  const rows = report.sources
  check(
    'get-sources.2',
    '报告每行字段完整（prefix/kind/speedBps/ttfbMs/chosen/measuredAt），chosen 恰好一个',
    rows.length >= 3 &&
      rows.every(
        (r) =>
          typeof r.prefix === 'string' &&
          ['feed', 'proxy', 'github'].includes(r.kind) &&
          'speedBps' in r &&
          'ttfbMs' in r &&
          typeof r.chosen === 'boolean' &&
          'measuredAt' in r
      ) &&
      rows.filter((r) => r.chosen).length === 1,
    JSON.stringify(rows)
  )
  const cache = readCacheFile(C.userData)
  const kM = `latest|${M}`
  const rowM = rows.find((r) => r.prefix === M)
  check(
    'get-sources.3',
    '报告里的测速 / measuredAt 与缓存一致，chosen 指向最快源',
    !!cache &&
      !!cache[kM] &&
      !!rowM &&
      rowM.speedBps === cache[kM].speedBps &&
      rowM.measuredAt === cache[kM].at &&
      rowM.chosen === true &&
      rows.find((r) => r.prefix === GITHUB)?.measuredAt === null,
    JSON.stringify({ rowM, cache: cache && cache[kM], github: rows.find((r) => r.prefix === GITHUB) })
  )
  // 空缓存 + 开关打开：列表仍带 3 个代理行，且不发网络
  {
    const { mod: m2, C: c2 } = fresh({
      config: { update: { usePresetProxies: true } }
    })
    m2.updater.registerUpdaterIpc(() => null)
    const rep = c2.ipcHandlers['update:get-sources'](null)
    check(
      'get-sources.4',
      '无缓存时也返回候选列表（3 代理 + GitHub），speedBps/measuredAt 为 null，且不发网络',
      rep.sources.filter((r) => r.kind === 'proxy').length === 3 &&
        rep.sources.some((r) => r.kind === 'github') &&
        rep.sources.every((r) => r.measuredAt === null) &&
        c2.httpCalls.length === 0,
      JSON.stringify(rep)
    )
  }
}

/* ── settings-keep ─────────────────────────────────────────────────────────── */

async function settingsTests() {
  const M = 'https://m.test'
  {
    const { mod } = fresh({ config: { update: { mirrorUrl: M, usePresetProxies: true, acceptPreview: true } } })
    const r1 = mod.updater.setPresetProxies(false)
    const c1 = readCfg().update
    check(
      'settings-keep.1',
      'setPresetProxies(false) 不冲掉 mirrorUrl 与 acceptPreview',
      r1 === true && c1.mirrorUrl === M && c1.acceptPreview === true && c1.usePresetProxies === false,
      JSON.stringify(c1)
    )
    const r2 = mod.updater.setMirrorUrl('https://n.test')
    const c2 = readCfg().update
    check(
      'settings-keep.2',
      'setMirrorUrl 不冲掉 usePresetProxies 与 acceptPreview',
      r2 === true && c2.mirrorUrl === 'https://n.test' && c2.acceptPreview === true && c2.usePresetProxies === false,
      JSON.stringify(c2)
    )
    const r3 = mod.updater.setAcceptPreview(false)
    const c3 = readCfg().update
    check(
      'settings-keep.3',
      'setAcceptPreview 不冲掉 mirrorUrl 与 usePresetProxies',
      r3 === true && c3.mirrorUrl === 'https://n.test' && c3.usePresetProxies === false && c3.acceptPreview === false,
      JSON.stringify(c3)
    )
  }
  // 同值短路不写盘
  {
    const { mod } = fresh({ config: { update: { usePresetProxies: true } } })
    let ok
    const writes = countCfgWrites(() => {
      ok = mod.updater.setPresetProxies(true)
    })
    check('settings-keep.4', 'setPresetProxies 同值短路：返回 true 且不写盘', ok === true && writes === 0, JSON.stringify({ ok, writes }))
  }
  // IPC 类型守卫与读写（开关显式给 false，避免依赖「缺省=关」那一层，见 preset-default-off）
  {
    const { mod, C } = fresh({ config: { update: { usePresetProxies: false } } })
    mod.updater.registerUpdaterIpc(() => null)
    const bad = C.ipcHandlers['update:set-preset-proxies'](null, 'true')
    const okTrue = C.ipcHandlers['update:set-preset-proxies'](null, true)
    const got = C.ipcHandlers['update:get-preset-proxies'](null)
    check(
      'settings-keep.5',
      'IPC set-preset-proxies 非布尔入参 → false；true 落盘且 get 回 true',
      bad === false && okTrue === true && got === true && readCfg().update?.usePresetProxies === true,
      JSON.stringify({ bad, okTrue, got, cfg: readCfg() })
    )
    check(
      'settings-keep.6',
      'IPC 通道已注册（get/set-preset-proxies、get-sources）',
      typeof C.ipcHandlers['update:get-preset-proxies'] === 'function' &&
        typeof C.ipcHandlers['update:set-preset-proxies'] === 'function' &&
        typeof C.ipcHandlers['update:get-sources'] === 'function',
      JSON.stringify(Object.keys(C.ipcHandlers))
    )
  }
}

/* ── #277 审查返工补的缺口（自定义代理前缀 / 留空 mirrorUrl / 重试 / 墙钟 / markFeedGood / 缓存告警 / 过期 chosen） ── */

async function customProxyPrefixTests() {
  // 自定义代理前缀 https://wget.la（开关显式关）：feed 阶段没有 yml → 回落 GitHub，拿到版本号后走代理路径拼 feed
  {
    const dir = GH_DIR(V)
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://wget.la', usePresetProxies: false } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: { 'https://wget.la': proxySite(V, 'latest', 20) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'custom-proxy.1',
      '自定义代理前缀（开关关）：feed 无 yml → checkUpdate 走 GitHub 代理路径拼 <前缀>/https://github.com/.../download/v<版本>/latest.yml 并测速',
      C.httpCalls.includes(`https://wget.la/${dir}/latest.yml`) &&
        C.rangeCalls.includes(`https://wget.la/${dir}/DevaPlus-${V}-setup.exe`) &&
        s.phase === 'available' &&
        s.release?.version === V,
      JSON.stringify({ s: s.phase, calls: C.httpCalls, range: C.rangeCalls })
    )
    check(
      'custom-proxy.2',
      '开关关：预置的另外两条公共代理（gh-proxy.org / gh-proxy.com）不参与',
      !C.httpCalls.some((u) => /gh-proxy\.(org|com)/.test(u)) && !C.rangeCalls.some((u) => /gh-proxy\.(org|com)/.test(u)),
      JSON.stringify(C.httpCalls)
    )
    await mod.updater.downloadUpdate()
    check(
      'custom-proxy.3',
      '下载 feed = 自定义代理 feed（useMultipleRangeRequest:false）',
      C.feedCalls.length >= 1 &&
        C.feedCalls[0].url === `https://wget.la/${dir}` &&
        C.feedCalls[0].useMultipleRangeRequest === false,
      JSON.stringify(C.feedCalls)
    )
  }
  // 开关打开 + 自定义代理前缀 = 预置之一：三条都测、自定义前缀不重复探测
  {
    const dir = GH_DIR(V)
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://wget.la', usePresetProxies: true } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    await mod.updater.checkUpdate()
    check(
      'custom-proxy.4',
      '开关打开：三条预置代理都参与（自定义前缀与预置相同时不重复测速）',
      PROXIES.every((p) => C.httpCalls.includes(`${p}/${dir}/latest.yml`)) &&
        C.rangeCalls.filter((u) => u === `https://wget.la/${dir}/DevaPlus-${V}-setup.exe`).length === 1,
      JSON.stringify({ calls: C.httpCalls, range: C.rangeCalls })
    )
    await mod.updater.downloadUpdate()
    check(
      'custom-proxy.5',
      '开关打开：最快代理（wget.la）仍是下载首选',
      C.feedCalls.length === 1 && C.feedCalls[0].url === `https://wget.la/${dir}`,
      JSON.stringify(C.feedCalls)
    )
  }
  // 非预置的自定义代理前缀（https://myproxy.test）：开关关也要走代理路径
  {
    const dir = GH_DIR(V)
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: 'https://myproxy.test' } },
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: latestBody(V) },
      latestYmlVersion: V,
      sites: { 'https://myproxy.test': proxySite(V, 'latest', 20) }
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'custom-proxy.6',
      '非预置的自定义前缀（开关关）：同样拼出 <前缀>/https://github.com/... 代理 feed 并用于下载',
      C.httpCalls.includes(`https://myproxy.test/${dir}/latest.yml`) &&
        C.feedCalls.length === 1 &&
        C.feedCalls[0].url === `https://myproxy.test/${dir}` &&
        stateOf(mod).phase === 'downloaded',
      JSON.stringify({ calls: C.httpCalls, feeds: C.feedCalls })
    )
  }
}

async function presetFeedEmptyMirrorTests() {
  // mirrorUrl 留空：预置 feed 仍参与探测
  {
    const { mod, C } = fresh({
      latestYmlVersion: V,
      sites: { [PRESET_FEED]: feedSite(V, { ms: 20 }) },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'preset-feed-empty-mirror.1',
      'mirrorUrl 留空：仍探测预置 feed（120.46.60.188），有更高版本即 available、不打 GitHub',
      C.httpCalls.includes(`${PRESET_FEED}/latest.yml`) &&
        s.phase === 'available' &&
        s.release?.version === V &&
        !C.httpCalls.includes(LATEST_API) &&
        !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
    )
  }
  // mirrorUrl 留空 + 预置 feed 版本等于本机 → 直接 latest、不打 GitHub
  {
    const { mod, C } = fresh({
      latestYmlVersion: V,
      sites: { [PRESET_FEED]: feedSite(CUR, { ms: 20 }) },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'preset-feed-empty-mirror.2',
      'mirrorUrl 留空 + 预置 feed 版本不高于本机 → latest、不打 GitHub',
      C.httpCalls.includes(`${PRESET_FEED}/latest.yml`) && s.phase === 'latest' && !C.httpCalls.includes(LATEST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // get-sources 同口径：mirrorUrl 留空也列预置 feed 行（开关显式关，避免依赖「缺省=关」那一层）
  {
    const { mod, C } = fresh({ config: { update: { usePresetProxies: false } } })
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    check(
      'preset-feed-empty-mirror.3',
      'get-sources：mirrorUrl 留空时列预置 feed 行 + GitHub 行（开关关，无代理行）',
      rep.sources.some((r) => r.prefix === PRESET_FEED && r.kind === 'feed') &&
        rep.sources.some((r) => r.kind === 'github') &&
        !rep.sources.some((r) => r.kind === 'proxy') &&
        C.httpCalls.length === 0,
      JSON.stringify(rep)
    )
  }
  // mirrorUrl 留空 + 预置 feed 不可用 → 回落 GitHub 检查
  {
    const { mod, C } = fresh({
      latestYmlVersion: V,
      sites: {},
      httpLatest: { body: latestBody(V) }
    })
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'preset-feed-empty-mirror.4',
      'mirrorUrl 留空 + 预置 feed 404 → 回落 GitHub 检查（available）',
      C.httpCalls.includes(`${PRESET_FEED}/latest.yml`) &&
        C.httpCalls.includes(LATEST_API) &&
        s.phase === 'available' &&
        s.release?.version === V,
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // 留空 mirrorUrl + 开关开：报告含预置 feed、3 代理、GitHub
  {
    const { mod, C } = fresh({ config: { update: { usePresetProxies: true } } })
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    check(
      'preset-feed-empty-mirror.5',
      'get-sources：mirrorUrl 留空 + 开关开 → 预置 feed 行 + 3 个 proxy 行 + GitHub 行',
      rep.sources.some((r) => r.prefix === PRESET_FEED && r.kind === 'feed') &&
        rep.sources.filter((r) => r.kind === 'proxy').length === 3 &&
        rep.sources.some((r) => r.kind === 'github'),
      JSON.stringify(rep)
    )
  }
}

async function retryAfterAllFailedTests() {
  // 三个 feed 全网络失败后点「重试」：仍会真的发出下载尝试
  {
    const { mod, C } = fresh(dlSetup({ downloadPlan: (_u, n) => (n <= 3 ? 'ETIMEDOUT' : null) }))
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s1 = stateOf(mod)
    check(
      'retry-after-fallback.1',
      '前置：首轮三条 feed 全网络失败 → error/download',
      s1.phase === 'error' && s1.stage === 'download' && C.dlAttempts === 3,
      JSON.stringify({ s: s1.phase, n: C.dlAttempts })
    )
    const ret = await mod.updater.downloadUpdate()
    const s2 = stateOf(mod)
    check(
      'retry-after-fallback.2',
      '全部 feed 失败过后点下载（重试）：仍发请求（不立刻抛「没有可用的更新源」），成功即 downloaded',
      ret === true && C.dlAttempts > 3 && s2.phase === 'downloaded',
      JSON.stringify({ ret, n: C.dlAttempts, s: s2.phase, msg: s2.phase === 'error' ? s2.message : undefined })
    )
  }
}

async function probeWallClockTests() {
  // yml 挂起（无响应）→ yml 超时收紧到 4 秒（判活阶段预算 5 秒），有效源仍被选中；本场景有效源测速快，全程仍 < 5 秒
  {
    const HANG = 'https://hangyml.test'
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: HANG } },
      latestYmlVersion: V,
      sites: {
        [HANG]: { 'latest.yml': { hang: true }, 'update/latest.yml': { hang: true } },
        [PRESET_FEED]: feedSite(V, { ms: 20 })
      }
    })
    const t0 = Date.now()
    await mod.updater.checkUpdate()
    const elapsed = Date.now() - t0
    obs('probe-wallclock', 'yml 挂起源 + 有效源 的整次检查耗时（ms）', elapsed)
    check(
      'probe-wallclock.1',
      'yml 挂起的源按超时判失败（yml 阶段预算 5 秒）：本场景全程 < 5 秒，另一个源仍 available',
      elapsed < 5000 && stateOf(mod).phase === 'available' && stateOf(mod).release?.version === V,
      JSON.stringify({ elapsed, s: stateOf(mod).phase, calls: C.httpCalls })
    )
  }
  // host 前缀两条路径并发：根 yml 挂起时 /update 路径仍能在判活阶段（5 秒预算）内出结果；本场景全程 < 5 秒
  {
    const HOST = 'https://hostconc.test'
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: HOST } },
      latestYmlVersion: V,
      sites: {
        [HOST]: {
          'latest.yml': { hang: true },
          'update/latest.yml': { text: yml(V) },
          [`update/DevaPlus-${V}-setup.exe`]: { ms: 20 }
        },
        [PRESET_FEED]: feedSite(V, { ms: 20 })
      }
    })
    const t0 = Date.now()
    await mod.updater.checkUpdate()
    const elapsed = Date.now() - t0
    obs('probe-wallclock', 'host 前缀根 yml 挂起 + /update 有效 的整次检查耗时（ms）', elapsed)
    check(
      'probe-wallclock.2',
      'host 前缀两条路径并发：根 yml 挂起时 /update 路径的 yml 仍被请求、本场景全程 < 5 秒且 available',
      elapsed < 5000 &&
        C.httpCalls.includes(`${HOST}/latest.yml`) &&
        C.httpCalls.includes(`${HOST}/update/latest.yml`) &&
        stateOf(mod).phase === 'available' &&
        stateOf(mod).release?.version === V,
      JSON.stringify({ elapsed, s: stateOf(mod).phase, calls: C.httpCalls })
    )
  }
}

async function markGoodTests() {
  // 下载成功时缓存里没有该源条目（缓存被删 / 写失败）→ markFeedGood 补条目
  {
    const { mod, C } = fresh(dlSetup())
    await mod.updater.checkUpdate()
    const f = path.join(C.userData, 'update-sources-cache.json')
    if (fs.existsSync(f)) fs.unlinkSync(f)
    await mod.updater.downloadUpdate()
    const after = readCacheFile(C.userData)
    const key = `latest|${DL_FEED}`
    check(
      'mark-feed-good.1',
      'markFeedGood 在缓存无条目时补条目并标 lastGood（缓存不写 chosen）',
      !!after && !!after[key] && after[key].lastGood === true && !('chosen' in after[key]),
      JSON.stringify(after)
    )
    // 占位条目（无测速值）在报告里不算「有测速」：measuredAt 为 null
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    const row = rep.sources.find((r) => r.prefix === DL_FEED)
    check(
      'mark-feed-good.2',
      'markFeedGood 补的占位条目（speedBps/ttfbMs 均 null）在 get-sources 里 measuredAt 为 null',
      !!row && row.measuredAt === null && row.speedBps === null && row.ttfbMs === null,
      JSON.stringify(row)
    )
  }
  // chosen 靠 lastGood：占位条目（无测速值）上标 lastGood，独立于「缓存无条目时补条目」那条路径
  {
    const { mod, C } = fresh(dlSetup())
    await mod.updater.checkUpdate()
    const f = path.join(C.userData, 'update-sources-cache.json')
    const cur = JSON.parse(fs.readFileSync(f, 'utf8'))
    for (const k of Object.keys(cur)) cur[k] = { at: cur[k].at, speedBps: null, ttfbMs: null, lastGood: false }
    fs.writeFileSync(f, JSON.stringify(cur))
    await mod.updater.downloadUpdate()
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    const row = rep.sources.find((r) => r.prefix === DL_FEED)
    check(
      'mark-feed-good.3',
      '无新鲜测速时 chosen 靠 lastGood 标在下载成功的源上（该行 measuredAt 仍为 null）',
      !!row && row.chosen === true && row.measuredAt === null && rep.sources.filter((r) => r.chosen).length === 1,
      JSON.stringify(rep.sources)
    )
  }
}

async function cacheCorruptWarnTests() {
  // 缓存文件损坏：不静默，输出 warn（仍静默降级、不中断检查）
  {
    const warns = []
    const realWarn = console.warn
    console.warn = (...a) => {
      warns.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
    }
    let s = null
    let C = null
    try {
      const r = fresh({
        config: { update: { mirrorUrl: 'https://a.test' } },
        latestYmlVersion: V,
        sites: { 'https://a.test': feedSite(V, { ms: 20 }) }
      })
      C = r.C
      fs.writeFileSync(path.join(C.userData, 'update-sources-cache.json'), '{broken json')
      await r.mod.updater.checkUpdate()
      s = stateOf(r.mod)
    } finally {
      console.warn = realWarn
    }
    check(
      'cache-corrupt-warn.1',
      '缓存文件损坏时输出 warn（提到缓存文件），且检查仍 available',
      warns.some((w) => /update-sources-cache|缓存/.test(w)) && s && s.phase === 'available',
      JSON.stringify({ warns, s: s && s.phase, userData: C && C.userData })
    )
  }
}

async function expiredChosenTests() {
  // 过期缓存不把 chosen 标在带过期测速的那一行上
  {
    const M = 'https://m.test'
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: M } },
      latestYmlVersion: V,
      sites: { [M]: feedSite(V, { ms: 20 }), [PRESET_FEED]: feedSite(V, { ms: 120 }) }
    })
    await mod.updater.checkUpdate()
    const f = path.join(C.userData, 'update-sources-cache.json')
    const cache = JSON.parse(fs.readFileSync(f, 'utf8'))
    const old = Date.now() - 7 * 60 * 60 * 1000
    for (const k of Object.keys(cache)) cache[k].at = old
    fs.writeFileSync(f, JSON.stringify(cache))
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    check(
      'expired-chosen.1',
      '缓存过期（7 小时前）且无 lastGood：get-sources 不标任何 chosen（过期测速不当首选依据）',
      rep.sources.length >= 2 && rep.sources.every((r) => r.chosen === false),
      JSON.stringify(rep.sources)
    )
    check(
      'expired-chosen.2',
      '缓存过期（7 小时前）：所有行 measuredAt 为 null（过期测速值不再当测速时间戳展示）',
      rep.sources.length >= 2 && rep.sources.every((r) => r.measuredAt === null),
      JSON.stringify(rep.sources)
    )
  }
}

/* ── channel-report：acceptPreview 开 + 候选是正式版 + 代理可用 ─────────────── */

async function channelReportTests() {
  const dir = GH_DIR(V)
  {
    const { mod, C } = fresh({
      config: { update: { acceptPreview: true, usePresetProxies: true } },
      httpList: { body: listBody(V) },
      sites: proxySites(V, 'latest', [20, 150, 260])
    })
    mod.updater.registerUpdaterIpc(() => null)
    await mod.updater.checkUpdate()
    const s = stateOf(mod)
    check(
      'channel-report.0',
      '前置：acceptPreview 开 + GitHub 候选是正式版 x.y.z-plus.N（V）→ available，代理 feed 走 latest.yml',
      s.phase === 'available' &&
        s.release?.version === V &&
        PROXIES.every((p) => C.httpCalls.includes(`${p}/${dir}/latest.yml`)),
      JSON.stringify({ s: s.phase, v: s.release?.version, calls: C.httpCalls })
    )
    const report = C.ipcHandlers['update:get-sources'](null)
    const proxyRows = report.sources.filter((r) => r.kind === 'proxy')
    const chosenRows = report.sources.filter((r) => r.chosen)
    check(
      'channel-report.1',
      'acceptPreview 开但候选是正式版：代理行取到测速值（speedBps / measuredAt 非空），chosen 落在最快代理行',
      proxyRows.length === 3 &&
        proxyRows.every((r) => typeof r.speedBps === 'number' && r.measuredAt !== null) &&
        chosenRows.length === 1 &&
        chosenRows[0].prefix === PROXIES[0],
      JSON.stringify(report.sources)
    )
  }
}

/* ── preferred-boost：加权不自我强化（上次成功源快不到 10% 也要让位给更快的） ── */

async function preferredBoostTests() {
  const A = 'https://boost.test'
  // 例 1：A（20ms）最快并被下载成功 → markFeedGood 把 A 记成「上次成功源」（缓存 chosen=true）
  const first = fresh({
    config: { update: { mirrorUrl: A } },
    packaged: true,
    installedByNsis: true,
    latestYmlVersion: V,
    sites: { [A]: feedSite(V, { ms: 20 }), [PRESET_FEED]: feedSite(V, { ms: 200 }) }
  })
  await first.mod.updater.checkUpdate()
  await first.mod.updater.downloadUpdate()
  check(
    'preferred-boost.1',
    '前置：首轮 A（20ms）最快并被下载成功 → lastGood=A（缓存不写 chosen）、下载 feed 是 A',
    first.C.feedCalls.length === 1 && first.C.feedCalls[0].url === A && stateOf(first.mod).phase === 'downloaded',
    JSON.stringify({ feeds: first.C.feedCalls, s: stateOf(first.mod).phase })
  )
  // 例 2：沿用同一 userData（缓存里 A 是上次成功源），把缓存改过期、测速换成 A 1050ms / B 1000ms（B 快约 5%，用 3 秒级延时拉开绝对差以免抖动）
  const ud = first.C.userData
  const f = path.join(ud, 'update-sources-cache.json')
  const cache = JSON.parse(fs.readFileSync(f, 'utf8'))
  const old = Date.now() - 7 * 60 * 60 * 1000
  for (const k of Object.keys(cache)) cache[k].at = old
  fs.writeFileSync(f, JSON.stringify(cache))
  const { mod, C } = fresh({
    config: { update: { mirrorUrl: A } },
    packaged: true,
    installedByNsis: true,
    latestYmlVersion: V,
    userData: ud,
    sites: { [A]: feedSite(V, { ms: 3150 }), [PRESET_FEED]: feedSite(V, { ms: 3000 }) }
  })
  await mod.updater.checkUpdate()
  const after = readCacheFile(ud)
  const kA = `latest|${A}`
  const kB = `latest|${PRESET_FEED}`
  obs(
    'preferred-boost',
    '上次成功源 A 与新测源 B 的实测速度（bps）',
    JSON.stringify({ a: after?.[kA]?.speedBps, b: after?.[kB]?.speedBps })
  )
  check(
    'preferred-boost.2',
    '上次成功源 A 的加权不自我强化：B 新测速比 A 快约 5% → 排序首选换到 B（缓存不含 chosen）',
    !!after &&
      !!after[kA] &&
      !!after[kB] &&
      typeof after[kA].speedBps === 'number' &&
      typeof after[kB].speedBps === 'number' &&
      after[kB].speedBps > after[kA].speedBps &&
      !('chosen' in after[kA]) &&
      !('chosen' in after[kB]),
    JSON.stringify({ a: after?.[kA], b: after?.[kB] })
  )
  await mod.updater.downloadUpdate()
  check(
    'preferred-boost.3',
    '首选换到 B 后下载第一候选就是 B（预置 feed）',
    C.feedCalls.length === 1 && C.feedCalls[0].url === PRESET_FEED && stateOf(mod).phase === 'downloaded',
    JSON.stringify({ feeds: C.feedCalls.map((x) => x.url), s: stateOf(mod).phase })
  )
}

/* ── budget-independent：一个候选 yml 挂死，不把健康源的测速预算拖没 ───────────── */

async function budgetIndependentTests() {
  const HANG = 'https://hangbudget.test'
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: HANG } },
      latestYmlVersion: V,
      sites: {
        [HANG]: { 'latest.yml': { hang: true }, 'update/latest.yml': { hang: true } },
        [PRESET_FEED]: feedSite(V, { ms: 1500 })
      }
    })
    const t0 = Date.now()
    await mod.updater.checkUpdate()
    const elapsed = Date.now() - t0
    obs('budget-independent', 'yml 挂死（4s 超时）+ 健康源测速 1.5s 的整次检查耗时（ms）', elapsed)
    const cache = readCacheFile(C.userData)
    const e = cache && cache[`latest|${PRESET_FEED}`]
    check(
      'budget-independent.1',
      'yml 挂死（4s 超时）时健康源（512KiB body 需 ~1.5s）仍在独立 4 秒测速预算内测完：speedBps 有数值（不是只有 TTFB）',
      !!e && typeof e.speedBps === 'number' && e.speedBps > 0,
      JSON.stringify({ elapsed, e })
    )
    check(
      'budget-independent.2',
      '健康源被选为 feed、state=available',
      stateOf(mod).phase === 'available' && stateOf(mod).release?.version === V,
      JSON.stringify({ s: stateOf(mod).phase, elapsed })
    )
  }
}

/* ── cold-cache-dedupe：冷缓存下旧 /update 配置也不能列两条同目录 feed ─────────── */

async function coldCacheDedupeTests() {
  const LEGACY = 'https://120.46.60.188/update'
  {
    const { mod, C } = fresh({ config: { update: { mirrorUrl: LEGACY } } })
    mod.updater.registerUpdaterIpc(() => null)
    const rep = C.ipcHandlers['update:get-sources'](null)
    const feedRows = rep.sources.filter((r) => r.kind === 'feed')
    check(
      'cold-cache-dedupe.1',
      '冷缓存（未检查过）+ 旧 /update 配置：get-sources 只有 1 条 feed 行（不列两条同目录）',
      feedRows.length === 1 && rep.sources.some((r) => r.kind === 'github'),
      JSON.stringify(rep.sources)
    )
  }
}

/* ── notes-independent：判活 / 测速把 5 秒判活预算耗光后，版本说明仍要读得到 ─────── */

async function notesTests() {
  const NOTE_TXT = '## 本次更新\n- 修复更新源选择\n- 判活与测速分阶段计时'
  const SLOWYML = 'https://slowyml.test'
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: SLOWYML } },
      latestYmlVersion: V,
      sites: {
        // 自定义前缀的 yml 挂死（4 秒超时），预置 feed 健康但测速要 1.3 秒：5 秒判活预算到读 notes 时已耗尽
        [SLOWYML]: { 'latest.yml': { hang: true }, 'update/latest.yml': { hang: true } },
        [PRESET_FEED]: { ...feedSite(V, { ms: 1300 }), [`notes/${V}.md`]: { text: NOTE_TXT } }
      }
    })
    const t0 = Date.now()
    await mod.updater.checkUpdate()
    const elapsed = Date.now() - t0
    const s = stateOf(mod)
    obs('notes-independent', 'yml 挂死 4s + 测速 1.3s 后整次检查耗时（ms）', elapsed)
    check(
      'notes-independent.1',
      'yml 挂死（4s）+ 测速（1.3s）把 5 秒判活预算耗光后，候选 feed 的版本说明仍读得到（notes 独立超时）',
      s.phase === 'available' && s.release?.notes === NOTE_TXT,
      JSON.stringify({ elapsed, notes: s.release?.notes ?? null, calls: C.httpCalls })
    )
    check(
      'notes-independent.2',
      '前置：版本说明请求确实发到了候选 feed 的 notes/<版本>.md',
      C.httpCalls.includes(`${PRESET_FEED}/notes/${V}.md`),
      JSON.stringify(C.httpCalls)
    )
  }
}

/* ── feed-reachable：yml 通、Range 没拿到响应头时，报告仍认这个 feed 可达 ─────── */

async function feedReachableTests() {
  const M = 'https://mreach.test'
  const { mod, C } = fresh({
    config: { update: { mirrorUrl: M, usePresetProxies: true } },
    latestYmlVersion: V,
    sites: {
      [M]: {
        'latest.yml': { text: yml(V) },
        'plus.yml': { text: yml(V) },
        // 测速请求不给响应头（4 秒超时）→ speedBps / ttfbMs 都拿不到
        [`DevaPlus-${V}-setup.exe`]: { hang: true }
      }
    }
  })
  mod.updater.registerUpdaterIpc(() => null)
  await mod.updater.checkUpdate()
  const report = C.ipcHandlers['update:get-sources'](null)
  const feedRow = report.sources.find((r) => r.prefix === M)
  check(
    'feed-reachable.1',
    'feed 的 yml 通、Range 测速没拿到响应头：get-sources 仍认该 feed 可达，不列 GitHub 代理候选',
    !!feedRow &&
      !report.sources.some((r) => r.kind === 'proxy') &&
      report.sources.some((r) => r.kind === 'github'),
    JSON.stringify(report.sources)
  )
  check(
    'feed-reachable.2',
    '该 feed 行没有测速值 → speedBps / ttfbMs / measuredAt 均为 null（不冒充已测速）',
    !!feedRow && feedRow.speedBps === null && feedRow.ttfbMs === null && feedRow.measuredAt === null,
    JSON.stringify(feedRow)
  )
}

/* ── 主流程 ───────────────────────────────────────────────────────────────── */

/* 每组带看门狗：某组 promise 永不落地时（无 timer 挂着）不至于让 Node 直接静默 exit 0。 */
async function runGroup(name, fn, limitMs = 45000) {
  let timer
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => {
      check(`group-timeout.${name}`, `测例组 ${name} 在 ${limitMs}ms 内未结束（有 promise 永不落地）`, false, 'timeout')
      resolve()
    }, limitMs)
  })
  try {
    await Promise.race([fn(), guard])
  } finally {
    clearTimeout(timer)
  }
}

let MAIN_DONE = false
process.on('beforeExit', () => {
  if (!MAIN_DONE) {
    console.error('判据提前退出：main 未跑完事件循环就空了（有 promise 永不落地），按失败处理')
    process.exitCode = 1
  }
})

async function main() {
  await buildBundle()
  const groups = [
    ['prefix', prefixTests],
    ['proxy-url', proxyUrlTests],
    ['preset', presetTests],
    ['speed', speedTests],
    ['cache', cacheTests],
    ['fallback', fallbackTests],
    ['no-switch', noSwitchTests],
    ['multi-range', multiRangeTests],
    ['legacy', legacyTests],
    ['legacy-dedupe', legacyDedupeTests],
    ['scheme', schemeTests],
    ['feed-latest', feedLatestTests],
    ['get-sources', getSourcesTests],
    ['settings', settingsTests],
    ['custom-proxy-prefix', customProxyPrefixTests],
    ['preset-feed-empty-mirror', presetFeedEmptyMirrorTests],
    ['retry-after-fallback', retryAfterAllFailedTests],
    ['mark-feed-good', markGoodTests],
    ['cache-corrupt-warn', cacheCorruptWarnTests],
    ['expired-chosen', expiredChosenTests],
    ['channel-report', channelReportTests],
    ['preferred-boost', preferredBoostTests],
    ['budget-independent', budgetIndependentTests],
    ['cold-cache-dedupe', coldCacheDedupeTests],
    ['probe-wallclock', probeWallClockTests],
    ['notes-independent', notesTests],
    ['feed-reachable', feedReachableTests]
  ]
  for (const [name, fn] of groups) await runGroup(name, fn)
  console.log(`\nOBS 计数：${OBS_N}`)
  MAIN_DONE = true
  H.finish({ state: R, BREAK, BREAK_WANT })
}

const BREAK_WANT = {
  'preset-default-on': ['preset-default-off.1', 'preset-default-off.2', 'preset-default-off.3'],
  'skip-probe': ['speed-order.2', 'speed-order.3'],
  'switch-on-404': ['no-switch-404.1', 'no-switch-404.2'],
  'cache-ignores-ttl': ['cache-ttl.3'],
  'proxy-multirange-on': ['multi-range-flag.2'],
  'proxy-url-latest-download': ['proxy-url.1', 'proxy-url.5'],
  'custom-proxy-not-wired': ['custom-proxy.1', 'custom-proxy.3', 'custom-proxy.6'],
  'preset-feed-requires-mirror': [
    'preset-feed-empty-mirror.1',
    'preset-feed-empty-mirror.2',
    'preset-feed-empty-mirror.3',
    'preset-feed-empty-mirror.4',
    'preset-feed-empty-mirror.5'
  ],
  'retry-keeps-no-source': ['retry-after-fallback.2'],
  'yml-timeout-30s': ['probe-wallclock.1', 'probe-wallclock.2'],
  'mark-good-no-insert': ['mark-feed-good.1'],
  'cache-corrupt-silent': ['cache-corrupt-warn.1'],
  'stale-cache-chosen': ['expired-chosen.1'],
  'legacy-no-dedupe': ['legacy-mirror-url.5', 'legacy-mirror-url.6', 'legacy-mirror-url.7'],
  'cache-yml-cached': ['cache-ttl.2b'],
  'notes-shared-deadline': ['notes-independent.1'],
  'speed-shares-yml-deadline': ['budget-independent.1'],
  'feed-reachable-skip-unmeasured': ['feed-reachable.1']
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

/* process.exit 会跳过 finally，临时 bundle / 临时目录与平台还原放到 exit 钩子里（同步执行）。 */
H.onExit(() => {
  if (BUNDLE) fs.unlinkSync(BUNDLE)
})
H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))
H.onExit(() => Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }))
