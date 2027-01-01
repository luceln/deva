#!/usr/bin/env node
/**
 * #158 判据：更新镜像（用户自填的更新源）——镜像优先、失败回落 GitHub，没填完全不碰镜像。
 *
 * 测产品真身（esbuild 打包 updater.ts 后 require，不在判据里复刻逻辑）：
 *   M  正常：填了镜像先读 `<镜像>/latest.yml`（预览开关开时读 `plus.yml`），有更高版本即 available；
 *      版本说明读 `<镜像>/notes/<版本>.md`，拿不到就是空串；镜像路径不碰 GitHub API
 *   N  空 / 错：镜像 404、超时、返回非 yml、版本号不合法 → 回落 GitHub 检查（照旧 available / latest / error）；
 *      镜像 200 且版本不高于当前（等于 / 低于都算）→ 直接 latest、不打 GitHub（连不上 GitHub 的用户靠这条）；
 *      checking 中切「接收预览版更新」→ 在途镜像结果被 checkSeq 作废，不覆盖成 available；
 *      没填镜像（缺省 / 空串 / 非法值）→ 不打用户自填的镜像、也不打其它镜像地址；预置自建 feed 仍探（#277），
 *      它不通再只走 GitHub
 *   D  下载：镜像候选 → `setFeedURL({ provider: 'generic', url: 镜像 })` 并下好；
 *      GitHub 候选 → `setFeedURL({ provider: 'generic', url: <RELEASES>/download/v<候选版本> })`
 *      （不再用 provider: 'github'——它读 releases.atom 自己挑 tag，Latest 置顶时选到同版本正式版，
 *       见 updater.ts 的 FeedSource 注释），通道按候选版本形状设为 plus / latest；
 *      镜像下载抛错 → 切回 GitHub 上该候选的 Release 目录重试一次，第二次成功即 downloaded；
 *      版本已变（守卫触发、found 被清）→ 不重试 GitHub，error/download；
 *      便携版等非自动安装的镜像候选 → openExternal 打开 GitHub release 直链（镜像只托管 setup.exe）
 *   S  设置：getMirrorUrl / setMirrorUrl —— 去空白与末尾斜杠、空串清除、非法值返回 false 且不写盘、
 *      同值短路不写盘、setAcceptPreview 不冲掉 mirrorUrl、config 里 update 段的其它键保留
 *   P  通道：预览开关开 → 镜像读 plus.yml；关 → latest.yml
 *   I  IPC：update:get-mirror / update:set-mirror 注册且入参类型守卫正确
 *
 * 反向注入（`--break=<name>`）：见文件末 BREAK_WANT。
 * 用法：node .deva/qa/check-update-mirror.cjs [--break=<name>]
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, SVC, WEB, SHARED } = H
const OUT = path.join(QA, 'dist', 'update-mirror')
const BREAK = H.breakArg()

const MIRROR = 'https://mirror.test/update'
const LATEST_API = 'https://api.github.com/repos/luceln/deva/releases/latest'
const LIST_API = 'https://api.github.com/repos/luceln/deva/releases?per_page=30'
/* #277：预置自建 feed 始终参与探测（留空配置也探它），它不是用户填的镜像——断言 GitHub 侧调用时排除它。 */
const PRESET_FEED = 'https://120.46.60.188'
const apiCalls = (calls) => calls.filter((u) => u.startsWith('https://api.github.com/'))

const { root: ROOT, writeCfg, readCfg } = H.makeTempHome('deva-update-mirror-')

const realPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

/* ── 反向注入 ─────────────────────────────────────────────────────────────── */

const BREAKS = {
  /** 填了镜像也不先读镜像 → M1 红。 */
  'no-mirror-first': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        'const outcome = await probeFeedSources({ prefix: mirrorUrl, channel, currentVersion: app.getVersion() })',
        "const outcome = { kind: 'failed' as const }"
      ]
    ]
  },
  /** 镜像失败直接抛错、不回落 GitHub → N1 红。 */
  'mirror-no-fallback': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [["  if (!valid.length) return { kind: 'failed' }", "  if (!valid.length) throw new Error('no feed')"]]
  },
  /** 镜像说「本机已是最新」也当成失败去回落 GitHub → N4 / N7a 红。 */
  'mirror-latest-falls-to-github': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        "if (compareVersions(max, opts.currentVersion) <= 0) return { kind: 'latest' }",
        "if (compareVersions(max, opts.currentVersion) <= 0) return { kind: 'failed' }"
      ]
    ]
  },
  /** 只把「版本等于本机」判成 latest、低于本机的当有新版 → N7a 红（N4 仍绿，证明 N7a 单守 < 这一侧）。 */
  'mirror-only-equal-latest': {
    file: /services[\\/]update-sources\.ts$/,
    edits: [
      [
        "if (compareVersions(max, opts.currentVersion) <= 0) return { kind: 'latest' }",
        "if (compareVersions(max, opts.currentVersion) === 0) return { kind: 'latest' }"
      ]
    ]
  },
  /** 镜像返回后不查 checkSeq、照写 state → N7d 红（切开关后旧镜像结果覆盖成 available）。 */
  'no-seq-after-mirror': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        '    const outcome = await probeFeedSources({ prefix: mirrorUrl, channel, currentVersion: app.getVersion() })\n    if (seq !== checkSeq) return true\n',
        '    const outcome = await probeFeedSources({ prefix: mirrorUrl, channel, currentVersion: app.getVersion() })\n'
      ]
    ]
  },
  /** 镜像下载失败不切回 GitHub 重试 → D3 红。 */
  'no-github-retry': {
    file: /services[\\/]updater\.ts$/,
    edits: [['        if (!isNetworkDownloadError(e)) throw e', '        throw e']]
  },
  /** feed 永远设 GitHub 目录 → D1 红（镜像候选也去 GitHub 下）。 */
  'feed-always-github': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        '  const feedUrl = feed.url\n',
        "  const feedUrl = 'https://github.com/luceln/deva/releases/download/v0.1.18-plus.7'\n"
      ]
    ]
  },
  /** setMirrorUrl 不校验非法值 → S3 红。 */
  'set-mirror-no-validate': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  if (next === null) return false\n', '']]
  },
  /** setAcceptPreview 只写 acceptPreview、不摊开同段 → S5 红（mirrorUrl 被冲掉）。 */
  'accept-preview-clobbers-mirror': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        'const r = setConfigDetailed({ update: { ...updateSection(), acceptPreview: v } })',
        'const r = setConfigDetailed({ update: { acceptPreview: v } })'
      ]
    ]
  },
  /** 镜像候选的 installerUrl 指向镜像而不是 GitHub 直链 → M7b 红（便携版下载链接被换到只托管 setup.exe 的镜像上）。 */
  'mirror-installer-url': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        'installerUrl: name ? `${RELEASES}/download/${tag}/${encodeURIComponent(name)}` : null,',
        'installerUrl: name ? `${mirrorUrl}/${encodeURIComponent(name)}` : null,'
      ]
    ]
  }
}

/* ── 桩 ───────────────────────────────────────────────────────────────────── */

const STUBS = H.updaterStubs('__UM__')

let BUNDLE = ''

async function buildBundle() {
  BUNDLE = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as updater from ${JSON.stringify(path.join(SVC, 'updater.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`
    ].join('\n'),
    stubs: STUBS,
    BREAK,
    BREAKS
  })
}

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

function fresh(over) {
  return H.loadFresh({
    bundle: BUNDLE,
    controlGlobal: '__UM__',
    writeCfg,
    onCreate: (mod, C) => mod.updater.onUpdateState((s) => C.states.push(s)),
    defaults: () => ({
      version: '0.1.18-plus.6',
      packaged: false,
      installedByNsis: false,
      portable: false,
      ipcHandlers: {},
      httpCalls: [],
      netCalls: [],
      netRequests: [],
      openCalls: [],
      settleCalls: [],
      quitCalls: [],
      updChecks: 0,
      allowAtCheck: [],
      states: [],
      feedCalls: [],
      latestYmlVersion: '0.1.18-plus.6',
      plusYmlVersion: '0.1.18-plus.6',
      latestTag: 'v0.1.18-plus.6',
      assets: [],
      euDownloads: [],
      downloadGate: null,
      downloadError: null,
      /** 镜像上的文件：{ 'latest.yml': { ok, status, text }, 'plus.yml': …, 'notes/<v>.md': … } */
      mirrorFiles: {},
      /** GitHub API 响应（缺省：无新版 0.1.18-plus.6） */
      httpLatest: null,
      httpList: null,
      /** 镜像下载失败一次后置 true，第二次（GitHub）成功 */
      failFirstDownload: false,
      httpImpl: async function (u) {
        const C = this
        if (u.startsWith(MIRROR + '/')) {
          const rel = u.slice(MIRROR.length + 1)
          const f = C.mirrorFiles[rel]
          if (!f) return { ok: false, status: 404, text: async () => 'not found', json: async () => ({}) }
          if (f.throw) throw new Error(f.throw)
          return {
            ok: f.ok !== false,
            status: f.status ?? (f.ok === false ? 500 : 200),
            text: async () => f.text ?? '',
            json: async () => f.json ?? {}
          }
        }
        const r = u === LATEST_API ? C.httpLatest : u === LIST_API ? C.httpList : undefined
        if (!r) throw new Error('unexpected httpFetch: ' + u)
        if (r.throw) throw new Error(r.throw)
        return {
          ok: r.ok !== false,
          status: r.status ?? (r.ok === false ? 500 : 200),
          json: async () => r.body,
          text: async () => ''
        }
      }
    }),
    over
  })
}

const { check, state: R } = H.createReporter()

/* ── M / P：镜像优先 ───────────────────────────────────────────────────────── */

async function mirrorFirstTests() {
  // M1–M3：正式通道，镜像有 0.1.18-plus.7
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: {
        'latest.yml': { text: yml('0.1.18-plus.7') },
        'notes/0.1.18-plus.7.md': { text: '# 修复\n- 某条改动\n' }
      },
      latestYmlVersion: '0.1.18-plus.7'
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'M1',
      '填了镜像：先读 <镜像>/latest.yml，不碰 GitHub API',
      C.httpCalls[0] === `${MIRROR}/latest.yml` && !C.httpCalls.includes(LATEST_API),
      JSON.stringify(C.httpCalls)
    )
    check('M2', '镜像有更高版本 → available 且版本取镜像 yml', s.phase === 'available' && s.release?.version === '0.1.18-plus.7', JSON.stringify(s))
    check('M3', '版本说明取 <镜像>/notes/<版本>.md', s.release?.notes === '# 修复\n- 某条改动', JSON.stringify(s.release?.notes))
  }
  // M4：notes 拿不到 → 空串，不报错
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('M4', 'notes 文件不在 → notes 为空串且仍 available', s.phase === 'available' && s.release?.notes === '', JSON.stringify(s.release))
    check('M4b', 'notes 请求的是 notes/0.1.18-plus.7.md', C.httpCalls.includes(`${MIRROR}/notes/0.1.18-plus.7.md`), JSON.stringify(C.httpCalls))
  }
  // M5 / P1：预览开关开 → 读 plus.yml
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR, acceptPreview: true } },
      mirrorFiles: { 'plus.yml': { text: yml('0.1.18-plus.7.dev.2') } },
      plusYmlVersion: '0.1.18-plus.7.dev.2'
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('P1', '预览开关开 → 镜像读 plus.yml（不是 latest.yml）', C.httpCalls[0] === `${MIRROR}/plus.yml`, JSON.stringify(C.httpCalls))
    check('P2', '预览通道候选取 plus.yml 的版本', s.phase === 'available' && s.release?.version === '0.1.18-plus.7.dev.2', JSON.stringify(s))
  }
  // M6：镜像候选的 state.file 是 setup.exe 名（installerName 的结果；installerUrl 的 GitHub 直链在 M7b 断言）
  {
    const { mod } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('M6', 'available 的 file 是 setup.exe 名', s.phase === 'available' && s.file === 'DevaPlus-0.1.18-plus.7-setup.exe', JSON.stringify(s))
  }
  // M7：便携版走镜像候选 → 点下载打开的是 GitHub release 直链（镜像只托管 setup.exe，便携 zip 不在镜像上）
  {
    const { mod, C } = fresh({
      portable: true,
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'M7a',
      '便携版（portable）镜像候选 → mode=portable、file 是 portable.zip 名',
      s.phase === 'available' && s.mode === 'portable' && s.file === 'DevaPlus-0.1.18-plus.7-portable.zip',
      JSON.stringify(s)
    )
    const ok = await mod.updater.downloadUpdate()
    const want = 'https://github.com/luceln/deva/releases/download/v0.1.18-plus.7/DevaPlus-0.1.18-plus.7-portable.zip'
    check(
      'M7b',
      '便携版点下载：openExternal 打开的是 GitHub release 直链（不是镜像地址）',
      ok === true && C.openCalls.length === 1 && C.openCalls[0] === want,
      JSON.stringify(C.openCalls)
    )
  }
}

/* ── N：回落与「没填就不碰」 ───────────────────────────────────────────────── */

const GH_LATEST = { body: { tag_name: 'v0.1.18-plus.7', assets: [{ name: 'DevaPlus-0.1.18-plus.7-setup.exe', state: 'uploaded' }, { name: 'latest.yml', state: 'uploaded' }] } }

async function fallbackTests() {
  // N1：镜像 404 → 回落 GitHub
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: {},
      httpLatest: GH_LATEST
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('N1', '镜像 404 → 回落 GitHub 检查并 available', s.phase === 'available' && s.release?.version === '0.1.18-plus.7' && C.httpCalls.includes(LATEST_API), JSON.stringify({ s, calls: C.httpCalls }))
  }
  // N2：镜像超时（httpFetch 抛错）→ 回落
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { throw: 'timeout' } },
      httpLatest: GH_LATEST
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('N2', '镜像请求抛错 → 回落 GitHub 检查', s.phase === 'available' && C.httpCalls.includes(LATEST_API), JSON.stringify({ s: s.phase, calls: C.httpCalls }))
  }
  // N3：镜像返回非 yml（HTML 页面）→ 回落
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: '<html><body>404</body></html>' } },
      httpLatest: GH_LATEST
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('N3', '镜像返回非 yml → 回落 GitHub 检查', s.phase === 'available' && C.httpCalls.includes(LATEST_API), JSON.stringify({ s: s.phase, calls: C.httpCalls }))
  }
  // N4：镜像 200 且版本等于当前 → 直接 latest，不打 GitHub（GitHub 设为不可达，若回落就会变成 error）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.6') } },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'N4',
      '镜像版本等于当前 → 直接 latest，不打 GitHub API（GitHub 不可达也不受影响）',
      s.phase === 'latest' && !C.httpCalls.includes(LATEST_API) && !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s: s.phase, calls: C.httpCalls })
    )
  }
  // N7a：镜像 200 但版本低于本机 → 同样直接 latest，不打 GitHub（GitHub 不可达也不受影响）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.5') } },
      httpLatest: { throw: 'github unreachable' },
      httpList: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'N7a',
      '镜像版本低于本机（0.1.18-plus.5 < 0.1.18-plus.6）→ 直接 latest，不打 GitHub API',
      s.phase === 'latest' && s.release === undefined && !C.httpCalls.includes(LATEST_API) && !C.httpCalls.includes(LIST_API),
      JSON.stringify({ s, calls: C.httpCalls })
    )
  }
  // N7b–d：checking 中切「接收预览版更新」→ 在途镜像结果被 checkSeq 丢弃，不得覆盖成 available
  {
    const gate = H.deferred()
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR, acceptPreview: false } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } },
      latestYmlVersion: '0.1.18-plus.7',
      httpGate: gate.promise,
      httpLatest: GH_LATEST
    })
    const p = mod.updater.checkUpdate()
    await H.waitFor(() => C.httpCalls.length === 1)
    check(
      'N7b',
      '前置：check 挂在镜像 httpFetch 时 state=checking',
      C.httpCalls[0] === `${MIRROR}/latest.yml` && mod.updater.updateSnapshot().state.phase === 'checking',
      JSON.stringify({ calls: C.httpCalls, phase: mod.updater.updateSnapshot().state.phase })
    )
    const r = mod.updater.setAcceptPreview(true)
    const s = mod.updater.updateSnapshot().state
    check(
      'N7c',
      'checking 中切开关 → 返回 true、state 回 idle、acceptPreview=true',
      r === true && s.phase === 'idle' && s.acceptPreview === true,
      JSON.stringify({ r, s })
    )
    gate.resolve()
    await p
    await H.wait(20)
    const after = mod.updater.updateSnapshot().state
    const dl = await mod.updater.downloadUpdate()
    check(
      'N7d',
      '在途镜像结果（0.1.18-plus.7）被 checkSeq 作废：state 仍 idle、无 release、found 未写入（downloadUpdate 返回 false）',
      after.phase === 'idle' && after.acceptPreview === true && after.release === undefined && dl === false && C.euDownloads.length === 0,
      JSON.stringify({ after, dl, eu: C.euDownloads.length })
    )
  }
  // N8：镜像 404 + GitHub 也不可达 → error（check）
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: {},
      httpLatest: { throw: 'github unreachable' }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'N8',
      '镜像 404 + GitHub 也不可达 → phase error（stage=check）',
      s.phase === 'error' && s.stage === 'check' && C.httpCalls.includes(LATEST_API),
      JSON.stringify({ s, calls: C.httpCalls })
    )
  }
  // N5：没填镜像（缺省）→ 不碰用户镜像（预置 feed 仍探，见 #277），GitHub 侧只打 releases/latest
  {
    const { mod, C } = fresh({ httpLatest: GH_LATEST })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    const gh = apiCalls(C.httpCalls)
    check(
      'N5',
      '没填镜像 → 不碰镜像（只探预置 feed），GitHub API 只打 releases/latest 一次',
      s.phase === 'available' &&
        !C.httpCalls.some((u) => u.startsWith(MIRROR)) &&
        C.httpCalls.includes(`${PRESET_FEED}/latest.yml`) &&
        gh.length === 1 &&
        gh[0] === LATEST_API,
      JSON.stringify(C.httpCalls)
    )
  }
  // N6：镜像地址是非法值（手改坏）→ 当没填
  {
    const { mod, C } = fresh({ config: { update: { mirrorUrl: 'ftp://bad' } }, httpLatest: GH_LATEST })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('N6', 'mirrorUrl 非法（ftp://）→ 当没填，只走 GitHub', s.phase === 'available' && !C.httpCalls.some((u) => u.startsWith('ftp://')), JSON.stringify(C.httpCalls))
  }
}

/* ── D：下载走哪个 feed、失败回落 ─────────────────────────────────────────── */

async function downloadTests() {
  // D1：镜像候选 → generic feed 下载
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } },
      latestYmlVersion: '0.1.18-plus.7',
      packaged: true,
      installedByNsis: true
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    const last = C.feedCalls[C.feedCalls.length - 1]
    check('D1', '镜像候选下载：setFeedURL generic 指向镜像', last && last.provider === 'generic' && last.url === MIRROR, JSON.stringify(C.feedCalls))
    check('D2', '镜像候选下载完成 → downloaded', s.phase === 'downloaded' && s.release?.version === '0.1.18-plus.7' && C.euDownloads.length === 1, JSON.stringify({ s, n: C.euDownloads.length }))
  }
  // D3：镜像下载抛错 → 切回 GitHub 重试一次成功
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } },
      latestYmlVersion: '0.1.18-plus.7',
      packaged: true,
      installedByNsis: true,
      downloadError: 'mirror 502',
      failFirstDownload: true
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    const kinds = C.feedCalls.map((f) => f.provider)
    check('D3', '镜像下载抛错 → 切回 GitHub 候选目录再试一次（第二次仍是 generic，但 url 指向 GitHub）', kinds.length >= 2 && kinds[kinds.length - 2] === 'generic' && kinds[kinds.length - 1] === 'generic' && C.feedCalls.at(-2).url === MIRROR && C.feedCalls.at(-1).url === 'https://github.com/luceln/deva/releases/download/v0.1.18-plus.7', JSON.stringify(C.feedCalls))
    const lastF = C.feedCalls[C.feedCalls.length - 1] || {}
    check('D4', 'GitHub 重试的 feed 是候选那个 Release 的下载目录（luceln/deva 的 releases/download/v<版本>），通道 latest（正式版版本形状）', lastF.url === 'https://github.com/luceln/deva/releases/download/v0.1.18-plus.7' && C.autoUpdater.channel === 'latest', JSON.stringify({ lastF, channel: C.autoUpdater.channel }))
    check('D5', '重试成功 → downloaded（不再报错）', s.phase === 'downloaded' && C.euDownloads.length === 2, JSON.stringify({ s, n: C.euDownloads.length }))
  }
  // D6：GitHub 候选 → generic feed 指向候选 Release 目录
  {
    const { mod, C } = fresh({ httpLatest: GH_LATEST, latestYmlVersion: '0.1.18-plus.7', packaged: true, installedByNsis: true })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const last = C.feedCalls[C.feedCalls.length - 1]
    check('D6', 'GitHub 候选下载：setFeedURL generic 指向候选 Release 目录（不是 github provider）', last && last.provider === 'generic' && last.url === 'https://github.com/luceln/deva/releases/download/v0.1.18-plus.7' && C.autoUpdater.channel === 'latest', JSON.stringify(C.feedCalls))
  }
  // D7：镜像下载时版本已变（守卫触发）→ 不重试 GitHub，error/download
  {
    const { mod, C } = fresh({
      config: { update: { mirrorUrl: MIRROR } },
      mirrorFiles: { 'latest.yml': { text: yml('0.1.18-plus.7') } },
      latestYmlVersion: '0.1.18-plus.9',
      packaged: true,
      installedByNsis: true
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'D7',
      '下载前版本已变（守卫）→ 不切 GitHub 重试，error/download 且提示更新源已变化',
      s.phase === 'error' && s.stage === 'download' && /更新源已变化/.test(s.message) && C.euDownloads.length === 0 && C.feedCalls.length === 1,
      JSON.stringify({ s, feeds: C.feedCalls, n: C.euDownloads.length })
    )
  }
}

/* ── S：设置读写 ───────────────────────────────────────────────────────────── */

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

async function settingsTests() {
  // S1：写入（去空白与末尾斜杠）并读回
  {
    const { mod, C } = fresh({})
    mod.updater.registerUpdaterIpc(() => null)
    const ok = mod.updater.setMirrorUrl('  https://mirror.test/update/  ')
    check('S1', 'setMirrorUrl 去空白与末尾斜杠后写入并读回', ok === true && mod.updater.getMirrorUrl() === MIRROR, JSON.stringify({ ok, got: mod.updater.getMirrorUrl() }))
    check('S2', 'config.json 的 update.mirrorUrl 落盘', readCfg().update?.mirrorUrl === MIRROR, JSON.stringify(readCfg()))
    check('S2b', 'IPC 通道已注册（update:get-mirror / update:set-mirror）', typeof C.ipcHandlers['update:get-mirror'] === 'function' && typeof C.ipcHandlers['update:set-mirror'] === 'function', JSON.stringify(Object.keys(C.ipcHandlers)))
  }
  // S3：非法值返回 false 且不写盘、旧值保留
  {
    const { mod } = fresh({ config: { update: { mirrorUrl: MIRROR } } })
    const before = readCfg().update.mirrorUrl
    let ok
    let writes
    writes = countCfgWrites(() => {
      ok = mod.updater.setMirrorUrl('ftp://bad')
    })
    check('S3', '非法值（ftp://）→ false、不写盘、旧值保留', ok === false && writes === 0 && readCfg().update.mirrorUrl === before && mod.updater.getMirrorUrl() === MIRROR, JSON.stringify({ ok, writes, cfg: readCfg() }))
    let ok2
    let writes2
    writes2 = countCfgWrites(() => {
      ok2 = mod.updater.setMirrorUrl('not a url')
    })
    check('S3b', '非法值（不是 URL）→ false、不写盘', ok2 === false && writes2 === 0, JSON.stringify({ ok2, writes2 }))
  }
  // S4：空串清除；同值短路不写盘
  {
    const { mod } = fresh({ config: { update: { mirrorUrl: MIRROR } } })
    let writes
    let ok
    writes = countCfgWrites(() => {
      ok = mod.updater.setMirrorUrl(MIRROR)
    })
    check('S4', '同值短路：不写盘且返回 true', ok === true && writes === 0, JSON.stringify({ ok, writes }))
    const cleared = mod.updater.setMirrorUrl('')
    check('S4b', '空串清除镜像地址', cleared === true && mod.updater.getMirrorUrl() === '' && readCfg().update?.mirrorUrl === undefined, JSON.stringify({ cleared, cfg: readCfg() }))
  }
  // S5：setAcceptPreview 不冲掉 mirrorUrl；mirrorUrl 写入不冲掉 acceptPreview
  {
    const { mod } = fresh({ config: { update: { mirrorUrl: MIRROR, acceptPreview: false } } })
    const ok = mod.updater.setAcceptPreview(true)
    check('S5', 'setAcceptPreview(true) 后 mirrorUrl 仍在', ok === true && readCfg().update?.mirrorUrl === MIRROR && readCfg().update?.acceptPreview === true, JSON.stringify(readCfg()))
    const ok2 = mod.updater.setMirrorUrl('https://other.test/u')
    check('S5b', 'setMirrorUrl 后 acceptPreview 仍在', ok2 === true && readCfg().update?.acceptPreview === true && readCfg().update?.mirrorUrl === 'https://other.test/u', JSON.stringify(readCfg()))
  }
  // S6：IPC 入参类型守卫
  {
    const { mod, C } = fresh({ config: { update: { mirrorUrl: MIRROR } } })
    mod.updater.registerUpdaterIpc(() => null)
    const bad = C.ipcHandlers['update:set-mirror'](null, 123)
    const got = C.ipcHandlers['update:get-mirror'](null)
    check('S6', 'IPC set-mirror 非字符串入参 → false；get-mirror 回当前值', bad === false && got === MIRROR && mod.updater.getMirrorUrl() === MIRROR, JSON.stringify({ bad, got }))
  }
}

/* ── 主流程 ───────────────────────────────────────────────────────────────── */

async function main() {
  await buildBundle()
  await mirrorFirstTests()
  await fallbackTests()
  await downloadTests()
  await settingsTests()
  H.finish({ state: R, BREAK, BREAK_WANT })
}

const BREAK_WANT = {
  'no-mirror-first': ['M1', 'M2'],
  'mirror-no-fallback': ['N1'],
  'mirror-latest-falls-to-github': ['N4', 'N7a'],
  'mirror-only-equal-latest': ['N7a'],
  'no-seq-after-mirror': ['N7d'],
  'no-github-retry': ['D3', 'D5'],
  'feed-always-github': ['D1'],
  'set-mirror-no-validate': ['S3'],
  'accept-preview-clobbers-mirror': ['S5'],
  'mirror-installer-url': ['M7b']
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
