#!/usr/bin/env node
/**
 * #155 判据：发版预览通道（「接收预览版更新」开关）——主进程 updater 逻辑与配置接线。
 *
 * 测产品真身（esbuild 打包后 import，不在判据里复刻逻辑）：
 *   A  关（默认）：`checkUpdate` 只读 `releases/latest`，不打 `releases?per_page=30`，state.acceptPreview=false
 *   B  开：请求 `releases?per_page=30`、过滤 draft、按 `published_at`（缺则 `created_at`，都缺空串）
 *      取**发布时间最新**的 plus 通道条目（不是 semver 最大；相等保留先出现的）；`assets[].state === 'open'`
 *      判未就绪；乱 tag / 非 plus 通道跳过；无预览 Release 时按正式版候选比较（不报错）
 *   C  API 失败回落 `releases.atom`（404 / 网络错 / atom 也失败）：按 feed 顺序取**第一条** plus 通道、
 *      tag 只认 `<link href=".../releases/tag/<tag>">`（不扫正文）、乱 tag / 非 plus 跳过；
 *      atom 路径用 HEAD 判就绪、HEAD 404 未就绪
 *   D  版本比较：`0.1.18-plus.6.dev.12345 > 0.1.18-plus.6`；本机预览版能升正式版 `0.1.18-plus.7`；正式版更高不误报；
 *      同号预览版数字比较（.dev.10 > .dev.9）
 *   E  `setAcceptPreview`：写 config / state 更新；available → idle 清 found 且 checkSeq 作废在途检查；
 *      downloading / downloaded 保持 phase；写失败 / isConfigHeld 返回 false 且 state 不变；
 *      非布尔入参 IPC 返回 false、远程回 invalid 且不写 config；
 *      同值短路：连设两次同一值只写一次盘（第二次零写盘）、值相同但 state 落后时仍对齐 state 并通知
 *   F  `metadataReady`：关只看 latest.yml；开时 plus.yml 就绪即可（或 latest.yml 其一）；
 *      候选是正式版、只有 latest.yml 无 plus.yml（真实形态）→ available
 *   G  `getUpdater()` 每次调用重设三项：allowPrerelease / channel（开 plus、关 latest）/ allowDowngrade=false；
 *      真 electron-updater 的 GitHubProvider 实跑：app-update.yml 烘着 channel: plus + 开关关 → 走 latest.yml
 *      （没覆盖 channel 时会读 plus.yml 得 404）；同一份 feed 上 check 的候选与 eu 选到的 tag 一致；
 *      开通道 + 最新 plus 是正式版（只有 latest.yml）→ 先请求 plus.yml（404）再回落 latest.yml；
 *      下载前版本一致：eu 返回的版本与候选一致才 downloaded，不一致 → error/download（文案含实际版本号）、
 *      不调 eu downloadUpdate、清 found（重试不再调 eu）
 *   H  静态：`release.yml` 的 plan job `if` 挡 `.dev.` tag、`preview.yml` 的 prerelease / publish.channel=plus /
 *      `.dev.` 版本号构造（剥 YAML 注释后断言）
 *   I  adapter：config 改动 keys 含 `update` → `syncAcceptPreviewFromConfig` 对齐 + `updateFeed.schedule()` 广播；
 *      keys 不含 update 不触发；本进程写盘（setAcceptPreview）经 onConfigWritten 广播
 *  反向注入（`--break=<name>`）：见文件末 BREAK_WANT。每条都要让至少一条指定断言变红。
 *
 * 桩与 esbuild 打包、`--break` 解析、临时 DEVA_HOME、断言计数在 `lib/updater-harness.cjs`（与
 * check-plus-update.cjs 共用）；计数挂在 `globalThis.__PV__` 上。
 * 平台临时置 `'win32'`（installerName / 自动安装判定），退出时还原。
 *
 * 用法：
 *   node .deva/qa/check-preview-update.cjs
 *   node .deva/qa/check-preview-update.cjs --break=<name>
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO, SRC, SVC, WEB, SHARED, STUB } = H
const OUT = path.join(QA, 'dist', 'preview-update')
const BREAK = H.breakArg()

const LATEST_API = 'https://api.github.com/repos/luceln/deva/releases/latest'
const LIST_API = 'https://api.github.com/repos/luceln/deva/releases?per_page=30'
/* #277：预置自建 feed 始终参与探测（留空配置也探它）；量 GitHub 侧调用时先把它过滤掉。 */
const PRESET_FEED = 'https://120.46.60.188'
const apiCalls = (calls) => calls.filter((u) => u.startsWith('https://api.github.com/'))
const RELEASES = 'https://github.com/luceln/deva/releases'
const ATOM = `${RELEASES}.atom`

const { root: ROOT, cfgFile: CFG_FILE, writeCfg, readCfg } = H.makeTempHome('deva-preview-update-')

const realPlatform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })

/* ── 反向注入：esbuild onLoad 改内存里的源码，不动磁盘 ─────────────────────────── */

const BREAKS = {
  /** 关着时也走预览候选接口 → A1 必须变红。 */
  'off-hits-list': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        'const { tag, hasFile } = await (acceptPreview ? latestCandidate() : latestRelease())',
        'const { tag, hasFile } = await latestCandidate()'
      ]
    ]
  },
  /** 开时不过滤 draft → B2 必须变红（会选中 draft 的 .dev.99999）。 */
  'no-draft-filter': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    if (!rel || typeof rel.tag_name !== 'string' || rel.draft === true) continue", "    if (!rel || typeof rel.tag_name !== 'string') continue"]]
  },
  /** 不看发布时间、谁先出现选谁 → B2 / B8a / B8b 必须变红。 */
  'ignore-published-at': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    if (best && at <= best.at) continue", '    if (best) continue']]
  },
  /** 不筛通道（乱 tag 也当候选）→ B10 必须变红。 */
  'no-channel-filter': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    if (tagChannel(rel.tag_name) !== 'plus') continue\n", '']]
  },
  /** 不看 created_at 回落 → B9a 必须变红。 */
  'no-created-at-fallback': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    const at = rel.published_at || rel.created_at || ''", "    const at = rel.published_at || ''"]]
  },
  /** 去掉同值短路 → E1e / E7b 必须变红（同值再设又落一次盘）。 */
  'no-same-value-short-circuit': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  if (readAcceptPreview() === v) {\n    syncAcceptPreview(v)\n    return true\n  }\n', '']]
  },
  /** 写盘失败仍改 state → E5a 必须变红。 */
  'write-fail-still-state': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "  const r = setConfigDetailed({ update: { ...updateSection(), acceptPreview: v } })\n  if (!r.ok) {\n    console.warn(`[updater] 写「接收预览版更新」失败：${r.code ?? 'unknown'}`)\n    return false\n  }\n  syncAcceptPreview(v)\n",
        '  const r = setConfigDetailed({ update: { ...updateSection(), acceptPreview: v } })\n  void r\n  syncAcceptPreview(v)\n'
      ]
    ]
  },
  /** allowPrerelease 写死 false → G2a / G2b 必须变红。 */
  'allow-prerelease-false': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  const allowPrerelease = readAcceptPreview()', '  const allowPrerelease = false']]
  },
  /** 不把 state==='open' 的 asset 判为未就绪 → B5 必须变红。 */
  'open-asset-ready': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "    const uploaded = new Set((rel.assets ?? []).filter((a) => a.state !== 'open').map((a) => a.name))",
        '    const uploaded = new Set((rel.assets ?? []).map((a) => a.name))'
      ]
    ]
  },
  /** API 失败不回落 releases.atom → C1a 必须变红。 */
  'no-atom-fallback': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "  } catch (e) {\n    console.warn('[updater] GitHub API unavailable, falling back to the releases feed:', errorText(e))\n    return await candidateFromWeb()\n  }",
        '  } catch (e) {\n    throw e\n  }'
      ]
    ]
  },
  /** atom 候选不按通道过滤（乱 tag 也认）→ C4 必须变红。 */
  'atom-any-tag': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    if (tagChannel(t) !== 'plus') continue\n    tag = t\n    break", '    tag = t\n    break']]
  },
  /** atom 正文里被转义的 tag 链接也算候选（把 &quot; 解回引号）→ C5a 必须变红。 */
  'atom-decode-body': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  const xml = await res.text()', '  const xml = (await res.text()).replace(/&quot;/g, \'"\')']]
  },
  /** 关开关时不覆盖 channel（保留 app-update.yml 的 plus）→ G1d / G4a / G4b 必须变红。 */
  'channel-not-set-when-off': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  updater.channel = feed.channel\n', "  if (allowPrerelease) updater.channel = feed.channel\n"]]
  },
  /** channel setter 之后不复位 allowDowngrade → G1e / G2e 必须变红。 */
  'downgrade-not-reset': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  updater.allowDowngrade = false\n', '']]
  },
  /** 下载前不比对 eu 查到的版本与候选版本 → G8b / G8c / G8d 必须变红。 */
  'drop-download-version-check': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        '  if (compareVersions(r.updateInfo.version, release.version) !== 0) {\n    found = null\n    throw new Error(`更新源已变化（实际可用 ${r.updateInfo.version}），请重新检查更新`)\n  }\n',
        ''
      ]
    ]
  },
  /** error 状态在候选被清后仍带着旧 release（界面会把「重试」做成死按钮）→ G8e 必须变红。 */
  'error-keeps-cleared-candidate': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "{ phase: 'error', stage: 'download', message: errorText(e), ...(found ? { release } : {}) }",
        "{ phase: 'error', stage: 'download', message: errorText(e), release }"
      ]
    ]
  },
  /** GitHub 候选的下载 feed 退回 provider: 'github'（2026-12-30 出过的真实故障）→ G9b 必须变红。 */
  'release-feed-as-github-provider': {
    file: /services[\\/]updater\.ts$/,
    edits: [["updater.setFeedURL({ provider: 'generic', url: feedUrl })", "updater.setFeedURL({ provider: 'github', owner: 'luceln', repo: 'deva' })"]]
  },
  /* ── #284 / #285 反向注入（严格集合，见 BREAK_STRICT） ─────────────────────── */
  /** 不设 disableWebInstaller → J1 必须变红。 */
  'no-disable-web-installer': {
    file: /services[\\/]updater\.ts$/,
    edits: [['    updater.disableWebInstaller = true\n', '']]
  },
  /** 下载前不清 pending（pre 恒当没被占用）→ J2a / J2b / J4a / J4b / J4c 必须变红。 */
  'no-clean-before-download': {
    file: /services[\\/]updater\.ts$/,
    edits: [["        const pre = await cleanPendingUpdateFiles(u, '下载前')\n", '        const pre = { locked: false }\n']]
  },
  /** 下载失败后不清 pending → J3 必须变红。 */
  'no-clean-on-fail': {
    file: /services[\\/]updater\.ts$/,
    edits: [["    if (cur) await cleanPendingUpdateFiles(cur, '下载失败后')\n", '']]
  },
  /** 清不掉（EPERM）也不拦、照常进下载 → J4a / J4b / J4c 必须变红。 */
  'ignore-locked-cache': {
    file: /services[\\/]updater\.ts$/,
    edits: [['        if (pre.locked) {\n', '        if (false) {\n']]
  },
  /** 不把 CancellationToken 传给 eu.downloadUpdate → J5 / J6d 必须变红。 */
  'drop-token-arg': {
    file: /services[\\/]updater\.ts$/,
    edits: [['        await u.downloadUpdate(token)\n', '        await u.downloadUpdate()\n']]
  },
  /** cancelUpdate 不真的取消（直接回 false）→ J6a 必须变红。 */
  'cancel-no-op': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "  a.reason = 'user'\n  a.token.cancel()\n  setState({ phase: 'idle' })\n  return true\n",
        '  return false\n'
      ]
    ]
  },
  /** 不注册 update:cancel IPC → J7 必须变红。 */
  'no-cancel-ipc': {
    file: /services[\\/]updater\.ts$/,
    edits: [["  ipcMain.handle('update:cancel', (): boolean => cancelUpdate())\n", '']]
  },
  /** 检查失败不作废旧候选 → J8a 必须变红。 */
  'check-fail-keeps-found': {
    file: /services[\\/]updater\.ts$/,
    edits: [
      [
        "    found = null\n    setState({ phase: 'error', stage: 'check', message: errorText(e) })\n",
        "    setState({ phase: 'error', stage: 'check', message: errorText(e) })\n"
      ]
    ]
  },
  /** 不布空闲看门狗 → J10a / J10b / J10c / J11a / J11b / J11c 必须变红。 */
  'no-watchdog': {
    file: /services[\\/]updater\.ts$/,
    edits: [['  activeDownload = { token, reason: null }\n  armDownloadWatchdog()\n', '  activeDownload = { token, reason: null }\n']]
  }
}

/* ── 控制对象默认值、桩、esbuild 打包（共用 lib/updater-harness.cjs） ──────────── */

const STUBS = H.updaterStubs('__PV__')

let UPD_BUNDLE = ''

async function buildUpdaterBundle() {
  UPD_BUNDLE = await H.buildBundle({
    outDir: OUT,
    entryCode: [
      `export * as updater from ${JSON.stringify(path.join(SVC, 'updater.ts'))}`,
      `export * as webupdate from ${JSON.stringify(path.join(WEB, 'update.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`,
      `export * as sharedUpdate from ${JSON.stringify(path.join(SHARED, 'update.ts'))}`
    ].join('\n'),
    stubs: STUBS,
    BREAK,
    BREAKS
  })
}

const ASSET_SETUP = (v) => ({ name: `DevaPlus-${v}-setup.exe`, state: 'uploaded' })
const assetsFor = (v, extra = []) => [ASSET_SETUP(v), ...extra]

/**
 * 每次 fresh() 重新 require bundle（updater / config 模块状态全新），并写一份新的 config.json。
 * 控制对象里与网络 / 磁盘打桩有关的三个钩子（桩里按 `C.netFetch(...)` 调，`this` 即控制对象）：
 *   netFetch / netRequest：electron.net 的 fetch / request（atom 与 HEAD 判定）
 *   httpImpl：updater 的 httpFetch（API 两个地址）
 */
function fresh(over) {
  return H.loadFresh({
    bundle: UPD_BUNDLE,
    controlGlobal: '__PV__',
    writeCfg,
    onCreate: (mod, C) => mod.updater.onUpdateState((s) => C.states.push(s)),
    defaults: () => ({
      version: '0.1.18-plus.6',
      packaged: false,
      installedByNsis: false,
      portable: false,
      ipcHandlers: {},
      httpCalls: [],
      netFetchCalls: [],
      headCalls: [],
      openCalls: [],
      settleCalls: [],
      quitCalls: [],
      updChecks: 0,
      allowAtCheck: [],
      states: [],
      latestYmlVersion: '9.9.9',
      plusYmlVersion: '9.9.9',
      latestTag: 'v9.9.9',
      assets: [],
      httpLatest: null,
      httpList: null,
      webLatest: null,
      atom: null,
      headImpl: null,
      httpGate: null,
      httpError: null,
      downloadGate: null,
      downloadError: null,
      euDownloads: [],
      downloadTokens: [],
      netCalls: [],
      netRequests: [],
      autoUpdater: null,
      httpImpl: async function (u) {
        const C = this
        const r = u === LATEST_API ? C.httpLatest : u === LIST_API ? C.httpList : undefined
        if (!r) throw new Error('unexpected httpFetch: ' + u)
        if (r.throw) throw new Error(r.throw)
        return { ok: r.ok !== false, status: r.status ?? (r.ok === false ? 500 : 200), json: async () => r.body }
      },
      netFetch: async function (u) {
        const C = this
        const s = String(u)
        C.netFetchCalls.push(s)
        if (s.endsWith('/releases.atom')) {
          const r = C.atom
          if (!r) throw new Error('ATOM_NOT_SET')
          if (r.throw) throw new Error(r.throw)
          return {
            ok: r.ok !== false,
            status: r.status ?? (r.ok === false ? 500 : 200),
            text: async () => r.text ?? '',
            json: async () => ({})
          }
        }
        if (s.endsWith('/releases/latest')) {
          const r = C.webLatest
          if (!r) throw new Error('WEB_LATEST_NOT_SET')
          if (r.throw) throw new Error(r.throw)
          return { ok: r.ok !== false, status: r.status ?? (r.ok === false ? 500 : 200), json: async () => r.body ?? {} }
        }
        throw new Error('unexpected net.fetch: ' + s)
      },
      netRequest: function (opts) {
        const C = this
        const rec = { method: opts.method, url: String(opts.url) }
        C.headCalls.push(rec)
        const handlers = {}
        const req = {
          on(ev, fn) {
            ;(handlers[ev] || (handlers[ev] = [])).push(fn)
            return req
          },
          end() {
            const out = C.headImpl ? C.headImpl(rec.url) : { status: 404 }
            setImmediate(() => {
              if (out && out.redirect) for (const fn of handlers.redirect || []) fn()
              else if (out && typeof out.status === 'number')
                for (const fn of handlers.response || []) fn({ statusCode: out.status })
              else for (const fn of handlers.error || []) fn(new Error((out && out.error) || 'head error'))
            })
          },
          abort() {}
        }
        return req
      }
    }),
    over
  })
}

/* ── 断言与工具（共用 lib/updater-harness.cjs） ──────────────────────────────── */

const { check, state: R } = H.createReporter()
const { wait, waitFor, deferred } = H

/** 剥 YAML 注释（整行 # 与行内「空白 + #」），只留会被解析的内容。 */
function stripYamlComments(src) {
  return src
    .split(/\r?\n/)
    .map((line) => {
      if (line.trimStart().startsWith('#')) return ''
      return line.replace(/\s+#.*$/, '')
    })
    .join('\n')
}

/**
 * 数一次操作里 config.json 落了几次盘：writeFileAtomic 是「写 .tmp 再 renameSync 覆盖」，外加 rename
 * 失败时直接写目标文件的兜底（atomic-write.ts），两种落盘都计数。patch fs 模块上的函数是因为 esbuild
 * 把 `import { renameSync } from 'fs'` 编成 `require('fs').renameSync`（调用时现取属性）。
 */
function countCfgWrites(fn) {
  const realRename = fs.renameSync
  const realWrite = fs.writeFileSync
  let n = 0
  fs.renameSync = (from, to) => {
    if (String(to) === CFG_FILE) n += 1
    return realRename(from, to)
  }
  fs.writeFileSync = (file, ...rest) => {
    if (String(file) === CFG_FILE) n += 1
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

/* ── A：关闭状态（默认） ───────────────────────────────────────────────────── */

async function offTests() {
  const { mod, C } = fresh({
    version: '0.1.18-plus.6',
    httpLatest: {
      body: {
        tag_name: 'v0.1.18-plus.7',
        assets: assetsFor('0.1.18-plus.7', [
          { name: 'latest.yml', state: 'uploaded' }
        ])
      }
    },
    httpList: {
      body: [
        {
          tag_name: 'v0.1.18-plus.6.dev.99999',
          assets: assetsFor('0.1.18-plus.6.dev.99999', [{ name: 'plus.yml', state: 'uploaded' }])
        }
      ]
    }
  })
  const accepted = await mod.updater.checkUpdate()
  const s = mod.updater.updateSnapshot().state
  const gh = apiCalls(C.httpCalls)
  check(
    'A1',
    '关：checkUpdate 的 GitHub 侧只读 releases/latest 一次（预置 feed 探测不算），未打 releases?per_page=30',
    accepted === true &&
      gh.length === 1 &&
      gh[0] === LATEST_API &&
      !C.httpCalls.some((u) => u.includes('/releases?per_page=30')),
    JSON.stringify(C.httpCalls)
  )
  check(
    'A2',
    '关：state=available 取 releases/latest 的 v0.1.18-plus.7（不取列表里的 .dev.99999）',
    s.phase === 'available' && s.release.version === '0.1.18-plus.7',
    JSON.stringify(s)
  )
  check('A3', '关：state.acceptPreview === false', s.acceptPreview === false, JSON.stringify(s.acceptPreview))
  check('A4', '关：不走 web / atom / HEAD 回落', C.netFetchCalls.length === 0 && C.headCalls.length === 0, JSON.stringify({ net: C.netFetchCalls, head: C.headCalls.length }))
}

/* ── B：开启预览通道 ───────────────────────────────────────────────────────── */

async function onTests() {
  const dev = '0.1.18-plus.6.dev.12345'
  /* B1–B4：过滤 draft、按发布时间取最新（不是 semver 最大）、去 tag 的 v 前缀 */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          {
            tag_name: 'v0.1.18-plus.6.dev.99999',
            draft: true,
            published_at: '2026-12-24T09:00:00Z',
            assets: assetsFor('0.1.18-plus.6.dev.99999')
          },
          { tag_name: 'v0.1.18-plus.6.dev.1234', published_at: '2026-12-20T09:00:00Z', assets: assetsFor('0.1.18-plus.6.dev.1234') },
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.7') },
          { tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) },
          { tag_name: 'v0.1.18-plus.6', published_at: '2026-12-21T09:00:00Z', assets: assetsFor('0.1.18-plus.6') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    const gh = apiCalls(C.httpCalls)
    check(
      'B1',
      '开：GitHub 侧请求 releases?per_page=30 一次（预置 feed 探测不算），不打 releases/latest',
      gh.length === 1 && gh[0] === LIST_API && !C.httpCalls.includes(LATEST_API),
      JSON.stringify(C.httpCalls)
    )
    check(
      'B2',
      '开：过滤 draft、按发布时间取最新（.dev.12345 发布于 12-23，晚于 semver 更高的 .7；不是 draft 的 .dev.99999 也不是更早的 .dev.1234）',
      s.phase === 'available' && s.release.version === dev,
      JSON.stringify(s)
    )
    check('B3', '开：state.acceptPreview === true', s.acceptPreview === true, JSON.stringify(s.acceptPreview))
    check(
      'B4',
      '开：tag 的 v 前缀去掉（release.version 不带 v，pageUrl 用原 tag）',
      s.release.version === dev && s.release.pageUrl === `${RELEASES}/tag/v${dev}`,
      JSON.stringify(s.release)
    )
  }

  /* B5：assets[].state === 'open' → 未就绪 → latest */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          {
            tag_name: `v${dev}`,
            published_at: '2026-12-23T09:00:00Z',
            assets: [
              { name: `DevaPlus-${dev}-setup.exe`, state: 'open' },
              { name: 'plus.yml', state: 'uploaded' }
            ]
          }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('B5', "开：assets[].state === 'open' 判未就绪 → phase latest", s.phase === 'latest', JSON.stringify(s))
  }

  /* B6：无预览 Release：只有正式版候选，按正式版比较，不报错 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.6', published_at: '2026-12-18T09:00:00Z', assets: assetsFor('0.1.18-plus.6') },
          { tag_name: 'v0.1.18-plus.5', published_at: '2026-12-17T09:00:00Z', assets: assetsFor('0.1.18-plus.5') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B6',
      '开：无预览 Release（最新发布的正式版等于本机）→ latest，不报错',
      s.phase === 'latest',
      JSON.stringify(s)
    )
  }

  /* B7：全是 draft → 没有候选 → error（不静默当 latest） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [{ tag_name: `v${dev}`, draft: true, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) }]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('B7', '开：列表全是 draft（无候选）→ error/check（不报假 latest）', s.phase === 'error' && s.stage === 'check', JSON.stringify(s))
  }

  /* B8a：正式版晚于同号预览版发布 → 选正式版（数组顺序故意把正式版放后面，证明看时间不看位置） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: `v${dev}`, published_at: '2026-12-22T09:00:00Z', assets: assetsFor(dev) },
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-23T09:00:00Z', assets: assetsFor('0.1.18-plus.7') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B8a',
      '开：正式版 0.1.18-plus.7 晚于同号预览版发布 → 选正式版（0.1.18-plus.7）',
      s.phase === 'available' && s.release.version === '0.1.18-plus.7',
      JSON.stringify(s)
    )
  }

  /* B8b：预览版晚于同号正式版发布 → 选预览版（semver 更小的它仍是候选） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.7') },
          { tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B8b',
      '开：预览版 .dev.12345 晚于同号正式版 0.1.18-plus.7 发布 → 选预览版（不是 semver 更高的 .7）',
      s.phase === 'available' && s.release.version === dev,
      JSON.stringify(s)
    )
  }

  /* B9a：published_at 缺失回落 created_at */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.6.dev.11111', created_at: '2026-12-23T09:00:00Z', assets: assetsFor('0.1.18-plus.6.dev.11111') },
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.7') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B9a',
      '开：published_at 缺失回落 created_at 比较（created_at 12-23 的 .dev.11111 胜过 published_at 12-22 的 .7）',
      s.phase === 'available' && s.release.version === '0.1.18-plus.6.dev.11111',
      JSON.stringify(s)
    )
  }

  /* B9b：两个发布时间都缺 → 都当空串、相等保留先出现的 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.6.dev.11111', assets: assetsFor('0.1.18-plus.6.dev.11111') },
          { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B9b',
      '开：published_at / created_at 都缺 → 时间相等保留先出现的（.dev.11111，不改选 semver 更高的 .7）',
      s.phase === 'available' && s.release.version === '0.1.18-plus.6.dev.11111',
      JSON.stringify(s)
    )
  }

  /* B10：乱 tag（v1 / v2025.1）与非 plus 通道条目跳过 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          null,
          { tag_name: 'v1', published_at: '2026-12-25T09:00:00Z', assets: assetsFor('1') },
          { tag_name: 'v2025.1', published_at: '2026-12-25T08:00:00Z', assets: assetsFor('2025.1') },
          { tag_name: 'v0.1.19-beta.1', published_at: '2026-12-25T07:00:00Z', assets: assetsFor('0.1.19-beta.1') },
          { tag_name: 'v0.1.19', published_at: '2026-12-25T06:00:00Z', assets: assetsFor('0.1.19') },
          { tag_name: 123, published_at: '2026-12-25T05:00:00Z', assets: [] },
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.7') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'B10',
      '开：乱 tag（v1 / v2025.1 / 非字符串）与非 plus 通道（beta.1 / 无预发布段的 0.1.19）跳过 → 选 v0.1.18-plus.7',
      s.phase === 'available' && s.release.version === '0.1.18-plus.7',
      JSON.stringify(s)
    )
  }
}

/* ── C：API 失败回落 releases.atom ─────────────────────────────────────────── */

/**
 * 造一份贴近真实 GitHub releases.atom 的 feed：每条 entry 有 `<link rel="alternate" href=".../releases/tag/<tag>">`
 * 与 `<content type="html">`（正文里的链接在真实 feed 里是 HTML 转义的 `&quot;`）。
 * `entries` 项可为 tag 字符串，或 { tag, content, contentFirst }（contentFirst 把正文放到 link 前面）。
 */
function atomXml(entries) {
  return `<?xml version="1.0"?><feed>${entries
    .map((e) => {
      const tag = typeof e === 'string' ? e : e.tag
      const content = typeof e === 'string' ? '' : e.content || ''
      const link = `<link rel="alternate" type="text/html" href="${RELEASES}/tag/${tag}"/>`
      const body = `<content type="html">${content}</content>`
      return `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-12-23T09:00:00Z</updated>${
        e && e.contentFirst ? body + link : link + body
      }<title>${tag}</title></entry>`
    })
    .join('')}</feed>`
}

async function atomTests() {
  const dev = '0.1.18-plus.6.dev.12345'
  /* C1：API 404 → atom 回落；packaged+nsis（auto）下 HEAD 判就绪（setup + plus.yml，不查 latest.yml） */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { ok: false, status: 404 },
      atom: { text: atomXml([`v${dev}`, 'v0.1.18-plus.5']) },
      headImpl: (u) => (u.includes('plus.yml') || /-setup\.exe$/.test(u) ? { redirect: true } : { status: 404 }),
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'C1a',
      'API 404 → 回落 releases.atom（net.fetch 请求 releases.atom）',
      C.netFetchCalls.length === 1 && C.netFetchCalls[0] === ATOM,
      JSON.stringify(C.netFetchCalls)
    )
    check('C1b', 'atom 按 feed 顺序取第一条 plus 通道 tag → available .dev.12345', s.phase === 'available' && s.release.version === dev, JSON.stringify(s))
    const heads = C.headCalls.map((x) => x.url)
    check(
      'C1c',
      'atom 路径用 HEAD 判就绪：HEAD 查了 setup.exe 与 plus.yml，未查 latest.yml',
      heads.length === 2 &&
        C.headCalls.every((x) => x.method === 'HEAD') &&
        heads.some((u) => u.endsWith(`/download/v${dev}/DevaPlus-${dev}-setup.exe`)) &&
        heads.some((u) => u.endsWith('/download/v0.1.18-plus.6.dev.12345/plus.yml')) &&
        !heads.some((u) => u.endsWith('/latest.yml')),
      JSON.stringify(heads)
    )
  }

  /* C2：API 抛网络错 → atom 回落；HEAD 404 → 未就绪 → latest */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: { throw: 'ECONNRESET' },
      atom: { text: atomXml([`v${dev}`]) },
      headImpl: () => ({ status: 404 })
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'C2',
      'API 抛错 → 回落 atom；HEAD 404 → 未就绪 phase latest',
      C.netFetchCalls.includes(ATOM) && C.headCalls.length >= 1 && s.phase === 'latest',
      JSON.stringify({ net: C.netFetchCalls, head: C.headCalls.length, s })
    )
  }

  /* C3：API 403 且 atom 也 503 → error/check（不静默） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: { ok: false, status: 403 },
      atom: { ok: false, status: 503 }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('C3', 'API 403 且 atom 503 → error/check（带原因）', s.phase === 'error' && s.stage === 'check' && typeof s.message === 'string', JSON.stringify(s))
  }

  /* C4：feed 顺序取第一条有效 plus；乱 tag / 非 plus 跳过（没有 v 前缀的 tag 也认） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: { ok: false, status: 404 },
      atom: { text: atomXml(['v1', 'v2025.1', 'v0.1.19-beta.1', 'v0.1.19', '0.1.18-plus.6.dev.22222', 'v0.1.18-plus.7']) },
      headImpl: () => ({ redirect: true })
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'C4',
      'atom：跳过乱 tag（v1 / v2025.1）与非 plus 通道（beta.1 / 无预发布段的 0.1.19），取 feed 第一条有效 plus（无 v 前缀的 .dev.22222，不改选 semver 更高的 .7）',
      s.phase === 'available' && s.release.version === '0.1.18-plus.6.dev.22222',
      JSON.stringify(s)
    )
    check(
      'C4b',
      'atom：tag 原样保留在 pageUrl（没有 v 前缀就按原样拼）',
      s.release?.pageUrl === `${RELEASES}/tag/0.1.18-plus.6.dev.22222`,
      JSON.stringify(s.release)
    )
  }

  /* C5：只认 <link href=".../releases/tag/<tag>">——正文里的 tag 链接（真实 feed 里是 &quot; 转义）不算 */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: { ok: false, status: 404 },
      atom: {
        text: atomXml([
          {
            tag: 'v0.1.18-plus.6.dev.20000',
            content:
              '&lt;p&gt;上一版 &lt;a href=&quot;https://github.com/luceln/deva/releases/tag/v0.1.18-plus.6.dev.99999&quot;&gt;old&lt;/a&gt;&lt;/p&gt;',
            contentFirst: true
          },
          'v0.1.18-plus.6.dev.10000'
        ])
      },
      headImpl: () => ({ redirect: true })
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'C5a',
      "atom：entry 正文里指向他版 tag 的链接（&quot; 转义）不当作候选，仍取 <link href> 的 .dev.20000（不是正文里的 .dev.99999）",
      s.phase === 'available' && s.release.version === '0.1.18-plus.6.dev.20000',
      JSON.stringify(s)
    )
    check(
      'C5b',
      'atom：HEAD 查的是 <link href> 那个 tag 的产物（/download/v0.1.18-plus.6.dev.20000/）',
      C.headCalls.length >= 1 && C.headCalls.every((x) => x.url.includes('/download/v0.1.18-plus.6.dev.20000/')),
      JSON.stringify(C.headCalls.map((x) => x.url))
    )
  }
}

/* ── D：版本比较 ───────────────────────────────────────────────────────────── */

async function versionTests() {
  const dev = '0.1.18-plus.6.dev.12345'
  /* D1：0.1.18-plus.6 本机 < 0.1.18-plus.6.dev.12345 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) }] }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('D1', '0.1.18-plus.6.dev.12345 > 0.1.18-plus.6（正式版本机能收到同号预览版）', s.phase === 'available' && s.release.version === dev, JSON.stringify(s))
  }

  /* D2：本机预览版能升正式版 0.1.18-plus.7（开通道：正式版 0.1.18-plus.7 最新发布） */
  {
    const { mod } = fresh({
      version: dev,
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-23T09:00:00Z', assets: assetsFor('0.1.18-plus.7') },
          { tag_name: `v${dev}`, published_at: '2026-12-22T09:00:00Z', assets: assetsFor(dev) }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'D2a',
      '本机预览版 + 开通道（正式版 0.1.18-plus.7 最新发布）→ 能升正式版 0.1.18-plus.7',
      s.phase === 'available' && s.release.version === '0.1.18-plus.7',
      JSON.stringify(s)
    )
  }
  {
    const { mod } = fresh({
      version: dev,
      httpLatest: { body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) } }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('D2b', '本机预览版 + 关通道 → 仍能收到正式版 0.1.18-plus.7', s.phase === 'available' && s.release.version === '0.1.18-plus.7', JSON.stringify(s))
  }

  /* D3：最新发布的候选（.6.dev.12345）比本机的正式版 0.1.18-plus.7 低 → 不误报 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.7',
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) },
          { tag_name: 'v0.1.18-plus.6', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.6') }
        ]
      }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'D3',
      '本机正式版 0.1.18-plus.7 高于最新发布的候选 .6.dev.12345 → latest，不误报',
      s.phase === 'latest',
      JSON.stringify(s)
    )
  }

  /* D4：同号预览版与本机做数字比较（.dev.10 > .dev.9） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6.dev.9',
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: 'v0.1.18-plus.6.dev.10', published_at: '2026-12-23T09:00:00Z', assets: assetsFor('0.1.18-plus.6.dev.10') }] }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'D4a',
      '同号预览版按数字比较：本机 .dev.9，候选 .dev.10 → available .dev.10',
      s.phase === 'available' && s.release.version === '0.1.18-plus.6.dev.10',
      JSON.stringify(s)
    )
  }
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6.dev.10',
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: 'v0.1.18-plus.6.dev.9', published_at: '2026-12-23T09:00:00Z', assets: assetsFor('0.1.18-plus.6.dev.9') }] }
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'D4b',
      '同号预览版按数字比较：本机 .dev.10，候选 .dev.9 → latest（不被字符串序误导）',
      s.phase === 'latest',
      JSON.stringify(s)
    )
  }
}


/* ── E：setAcceptPreview 与状态机 ──────────────────────────────────────────── */

async function setAcceptTests() {
  /* E1：写 config、state 更新、广播；同值连设两次只写一次盘 */
  {
    const { mod, C } = fresh()
    const snap = () => mod.updater.updateSnapshot().state
    let r1
    const w1 = countCfgWrites(() => {
      r1 = mod.updater.setAcceptPreview(true)
    })
    check(
      'E1a',
      'setAcceptPreview(true) → 返回 true、config.update.acceptPreview=true、state.acceptPreview=true',
      r1 === true && readCfg().update?.acceptPreview === true && snap().acceptPreview === true,
      JSON.stringify({ r1, cfg: readCfg().update, st: snap().acceptPreview })
    )
    check('E1b', 'onUpdateState 收到 acceptPreview=true 的通知', C.states.some((s) => s.acceptPreview === true), JSON.stringify(C.states.map((s) => s.acceptPreview)))
    check('E1c', '值变了才写盘：第一次 setAcceptPreview(true) 落盘 1 次（writeFileAtomic 的 rename）', w1 === 1, JSON.stringify(w1))
    let r2
    const w2 = countCfgWrites(() => {
      r2 = mod.updater.setAcceptPreview(true)
    })
    check(
      'E1d',
      '同值连设第二次：返回 true、零写盘（不调 setConfigDetailed）、config 与 state 仍为 true',
      r2 === true && w2 === 0 && readCfg().update?.acceptPreview === true && snap().acceptPreview === true,
      JSON.stringify({ r2, w2, cfg: readCfg().update, st: snap().acceptPreview })
    )
    let r3
    const w3 = countCfgWrites(() => {
      r3 = mod.updater.setAcceptPreview(false)
    })
    check(
      'E1e',
      '再设回 false → 落盘 1 次、config 写 false、state.acceptPreview=false',
      r3 === true && w3 === 1 && readCfg().update?.acceptPreview === false && snap().acceptPreview === false,
      JSON.stringify({ r3, w3, cfg: readCfg().update, st: snap().acceptPreview })
    )
  }

  /* E2：available → idle，清 found（随后 downloadUpdate 直接 false） */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      httpLatest: {
        body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) }
      }
    })
    await mod.updater.checkUpdate()
    check('E2a', '前置：check 后 available', mod.updater.updateSnapshot().state.phase === 'available', mod.updater.updateSnapshot().state.phase)
    const r = mod.updater.setAcceptPreview(true)
    const s = mod.updater.updateSnapshot().state
    check('E2b', 'available 下切开关 → 返回 true、state 回 idle、acceptPreview=true', r === true && s.phase === 'idle' && s.acceptPreview === true, JSON.stringify(s))
    const dl = await mod.updater.downloadUpdate()
    check(
      'E2c',
      'available 切开关后 found 已清：downloadUpdate 返回 false、不触发下载 / 浏览器',
      dl === false && C.openCalls.length === 0 && C.updChecks === 0,
      JSON.stringify({ dl, open: C.openCalls.length, updChecks: C.updChecks })
    )
  }

  /* E3：在途检查被 checkSeq 作废 */
  {
    const gate = deferred()
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpGate: gate.promise,
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) }] }
    })
    const p = mod.updater.checkUpdate()
    await waitFor(() => C.httpCalls.length >= 1)
    check('E3a', '开：check 挂在 httpFetch 时 state=checking', mod.updater.updateSnapshot().state.phase === 'checking', mod.updater.updateSnapshot().state.phase)
    const r = mod.updater.setAcceptPreview(false)
    const s = mod.updater.updateSnapshot().state
    check('E3b', 'checking 中切开关 → 返回 true、state 回 idle、acceptPreview=false', r === true && s.phase === 'idle' && s.acceptPreview === false, JSON.stringify(s))
    gate.resolve()
    await p
    await wait(20)
    const after = mod.updater.updateSnapshot().state
    check('E3c', '在途检查回来被 checkSeq 作废：state 仍 idle（不覆盖成 available/latest）', after.phase === 'idle' && after.acceptPreview === false, JSON.stringify(after))
  }

  /* E4：downloaded / downloading 保持 phase */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: '0.1.18-plus.7'
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const before = mod.updater.updateSnapshot().state
    check('E4a', '前置：auto 下载完成 → downloaded', before.phase === 'downloaded', JSON.stringify(before))
    const r = mod.updater.setAcceptPreview(true)
    const s = mod.updater.updateSnapshot().state
    check(
      'E4b',
      'downloaded 下切开关 → phase / release 保持 downloaded，acceptPreview=true',
      r === true && s.phase === 'downloaded' && s.release.version === '0.1.18-plus.7' && s.acceptPreview === true,
      JSON.stringify(s)
    )
  }
  {
    const gate = deferred()
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      downloadGate: gate.promise,
      httpLatest: { body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: '0.1.18-plus.7'
    })
    await mod.updater.checkUpdate()
    const p = mod.updater.downloadUpdate()
    await waitFor(() => mod.updater.updateSnapshot().state.phase === 'downloading')
    const r = mod.updater.setAcceptPreview(true)
    const s = mod.updater.updateSnapshot().state
    check(
      'E4c',
      'downloading 下切开关 → phase=downloading / percent 保持，acceptPreview=true',
      r === true && s.phase === 'downloading' && s.percent === 0 && s.acceptPreview === true,
      JSON.stringify(s)
    )
    gate.resolve()
    await p
    const done = mod.updater.updateSnapshot().state
    check('E4d', '放行后走到 downloaded 且 acceptPreview 跟随为 true', done.phase === 'downloaded' && done.acceptPreview === true, JSON.stringify(done))
  }

  /* E5：写盘失败 / isConfigHeld → 返回 false 且 state 不变 */
  {
    const { mod } = fresh()
    const snap = () => mod.updater.updateSnapshot().state
    const before = JSON.stringify(snap())
    writeCfg('{ 坏 json')
    const r = mod.updater.setAcceptPreview(true)
    check('E5a', '写盘失败（config 读不出）→ 返回 false、state 不变', r === false && JSON.stringify(snap()) === before, JSON.stringify({ r, st: snap() }))
    check('E5b', '写失败时磁盘 config 原文不被覆盖', fs.readFileSync(CFG_FILE, 'utf8') === '{ 坏 json')
    writeCfg({})
    mod.config.beginConfigHold()
    const r2 = mod.updater.setAcceptPreview(true)
    check(
      'E5c',
      'isConfigHeld 时 → 返回 false、state 不变、config 未写',
      r2 === false && snap().acceptPreview === false && readCfg().update === undefined,
      JSON.stringify({ r2, st: snap(), update: readCfg().update })
    )
    mod.config.endConfigHold()
  }

  /* E6：非布尔入参——IPC 返回 false、远程回 invalid，且都不写 config */
  {
    const { mod, C } = fresh()
    mod.updater.registerUpdaterIpc(() => null)
    const h = C.ipcHandlers['update:set-accept-preview']
    check('E6a', 'IPC update:set-accept-preview 已注册', typeof h === 'function')
    const bads = ['true', 1, null, undefined, {}, []]
    const out = bads.map((v) => h({}, v))
    check('E6b', 'IPC 非布尔 / 缺省入参全部返回 false', out.every((x) => x === false), JSON.stringify(out))
    check('E6c', 'IPC 非布尔被拒后不写 config、state 不变（acceptPreview=false）', readCfg().update === undefined && mod.updater.updateSnapshot().state.acceptPreview === false, JSON.stringify({ cfg: readCfg().update, st: mod.updater.updateSnapshot().state.acceptPreview }))
    check('E6d', 'IPC 布尔 true 返回 true 并写 config / 更新 state', h({}, true) === true && readCfg().update?.acceptPreview === true && mod.updater.updateSnapshot().state.acceptPreview === true)
  }
  {
    const { mod, C } = fresh()
    const all = []
    const send = (f) => all.push(f)
    const replyOf = (rid) => all.find((f) => f.t === 'plus_update_act_result' && f.rid === rid)
    const snap = () => mod.updater.updateSnapshot().state
    const bads = ['yes', 1, null, undefined, {}]
    let n = 0
    for (const bad of bads) {
      const rid = `rbad${++n}`
      mod.webupdate.handlePlusUpdateAct(send, rid, 'set-accept-preview', bad)
      await waitFor(() => replyOf(rid))
    }
    const replies = bads.map((_, i) => replyOf(`rbad${i + 1}`)?.result)
    check(
      'E6e',
      '远程 set-accept-preview 非布尔 / 缺省 → ok:false / invalid',
      replies.every((r) => r && r.ok === false && r.error === 'invalid'),
      JSON.stringify(replies)
    )
    check('E6f', '远程 invalid 被拒后不写 config、state 不变', readCfg().update === undefined && snap().acceptPreview === false, JSON.stringify({ cfg: readCfg().update, st: snap().acceptPreview }))
    mod.webupdate.handlePlusUpdateAct(send, 'rok', 'set-accept-preview', true)
    await waitFor(() => replyOf('rok'))
    check(
      'E6g',
      '远程 set-accept-preview(true) → ok:true、写 config、state.acceptPreview=true',
      replyOf('rok')?.result?.ok === true && readCfg().update?.acceptPreview === true && snap().acceptPreview === true,
      JSON.stringify({ r: replyOf('rok')?.result, cfg: readCfg().update, st: snap().acceptPreview })
    )
  }

  /* E7：值相同但 state 落后于 config（外部改动后 state 还没跟上）→ 同值短路仍对齐 state 并通知，且零写盘 */
  {
    const { mod, C } = fresh({ config: { update: { acceptPreview: true } } })
    const snap = () => mod.updater.updateSnapshot().state
    check(
      'E7a',
      '前置：config.update.acceptPreview=true，state.acceptPreview 还停在 false（模块初始值）',
      readCfg().update?.acceptPreview === true && snap().acceptPreview === false,
      JSON.stringify({ cfg: readCfg().update, st: snap().acceptPreview })
    )
    let r
    const w = countCfgWrites(() => {
      r = mod.updater.setAcceptPreview(true)
    })
    const s = snap()
    check('E7b', '同值短路：零写盘（不调 setConfigDetailed）', w === 0, JSON.stringify(w))
    check(
      'E7c',
      '同值短路仍对齐 state：acceptPreview=true、phase=idle，并经 onUpdateState 通知',
      r === true && s.acceptPreview === true && s.phase === 'idle' && C.states.some((x) => x.acceptPreview === true),
      JSON.stringify({ r, s, states: C.states.map((x) => x.acceptPreview) })
    )
  }
}

/* ── F：metadataReady ──────────────────────────────────────────────────────── */

async function metadataTests() {
  const v = '0.1.18-plus.7'
  /* F1：关（auto）只看 latest.yml——plus.yml 有、latest.yml 没有 → 未就绪 */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: `v${v}`, assets: assetsFor(v, [{ name: 'plus.yml', state: 'uploaded' }]) } },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    check('F1', '关（auto）：plus.yml 已传但 latest.yml 未传 → 未就绪 latest', mod.updater.updateSnapshot().state.phase === 'latest', JSON.stringify(mod.updater.updateSnapshot().state))
  }
  /* F2：关（auto）latest.yml 有 → 就绪 available */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: `v${v}`, assets: assetsFor(v, [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    check('F2', '关（auto）：latest.yml 已传 → 就绪 available', mod.updater.updateSnapshot().state.phase === 'available', JSON.stringify(mod.updater.updateSnapshot().state))
  }
  /* F3：开（auto）是预览版候选、plus.yml 就绪即可（无 latest.yml） */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) }] },
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('F3', '开（auto）：预览版候选、plus.yml 就绪（无 latest.yml）→ available', s.phase === 'available' && s.release.version === dev, JSON.stringify(s))
  }
  /* F4：开（auto）候选是正式版、只传了 latest.yml（无 plus.yml）→ available（正式版发布只有 latest.yml 的真实形态） */
  {
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${v}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(v, [{ name: 'latest.yml', state: 'uploaded' }]) }] },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    const s = mod.updater.updateSnapshot().state
    check('F4', '开（auto）：候选是正式版 0.1.18-plus.7、只有 latest.yml（无 plus.yml）→ available', s.phase === 'available' && s.release.version === v, JSON.stringify(s))
  }
  /* F5：开（auto）两者都未传 → latest */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev) }] },
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    check('F5', '开（auto）：plus.yml 与 latest.yml 都未传 → 未就绪 latest', mod.updater.updateSnapshot().state.phase === 'latest', JSON.stringify(mod.updater.updateSnapshot().state))
  }
}

/* ── G：getUpdater 的三项重设 + 真 electron-updater 的 GitHubProvider ───────── */

/**
 * 真 electron-updater 的 GitHubProvider（node_modules/electron-updater/out/providers/GitHubProvider.js）
 * 配假 executor，真走它「读 releases.atom 选 tag → 定通道 → 取 `<channel>.yml`」的流程。
 *   au              updater.getUpdater() 设过三项的 autoUpdater（取它的 channel / allowPrerelease）
 *   optionsChannel  app-update.yml 里烘的 publish.channel（预览包是 'plus'）
 *   feedTags        releases.atom 的顺序（GitHub 按发布时间倒序）
 *   files           { version: [该 Release 里存在的元数据文件名] }，不在表里的请求回 404
 * 返回 { providerChannel, version, tag, requests, error }（error 是错误信息，成功为 null）。
 */
async function runRealProvider({ optionsChannel, au, feedTags, apiLatestTag, files }) {
  const providerPath = path.join(REPO, 'node_modules', 'electron-updater', 'out', 'providers', 'GitHubProvider.js')
  const { GitHubProvider } = require(providerPath)
  // electron-updater 的 GitHubProvider 判 404 用的是它自己依赖树里的 builder-util-runtime 的 HttpError 类，
  // 用顶层那份 new 出来的实例 instanceof 对不上，不会走它的 404 分支——按 GitHubProvider 位置解析同一份。
  const { HttpError } = require(require.resolve('builder-util-runtime', { paths: [path.dirname(providerPath)] }))
  const requests = []
  const yml = (ver) =>
    `version: ${ver}\nfiles:\n  - url: DevaPlus-${ver}-setup.exe\n    sha512: abc\n    size: 1\npath: DevaPlus-${ver}-setup.exe\nsha512: abc\n`
  const executor = {
    async request(opts) {
      const p = opts.path
      requests.push(p)
      if (p === '/luceln/deva/releases.atom') return atomXml(feedTags)
      if (p === '/luceln/deva/releases/latest') return JSON.stringify({ tag_name: apiLatestTag })
      const m = /^\/luceln\/deva\/releases\/download\/([^/]+)\/([^/]+)$/.exec(p)
      if (m) {
        const tag = decodeURIComponent(m[1])
        const file = decodeURIComponent(m[2])
        const ver = tag.replace(/^v/, '')
        if ((files[ver] || []).includes(file)) return yml(ver)
        throw new HttpError(404, 'not found')
      }
      throw new Error('unexpected provider request: ' + p)
    }
  }
  const provider = new GitHubProvider(
    { provider: 'github', owner: 'luceln', repo: 'deva', channel: optionsChannel },
    {
      get channel() {
        return au.channel
      },
      get allowPrerelease() {
        return au.allowPrerelease
      },
      currentVersion: '0.1.18-plus.6',
      fullChangelog: false
    },
    { executor, platform: 'win32', isUseMultipleRangeRequest: false }
  )
  try {
    const info = await provider.getLatestVersion()
    return { providerChannel: provider.channel, version: String(info.version), tag: info.tag, requests, error: null }
  } catch (e) {
    return { providerChannel: provider.channel, version: null, tag: null, requests, error: e && e.message ? e.message : String(e), code: e && e.code }
  }
}

/**
 * 真 electron-updater 的 GenericProvider（node_modules/electron-updater/out/providers/GenericProvider.js）配假
 * executor：验 updater.ts 现在用的「feed 指向候选 Release 目录」能按 updater.channel 读到 yml、装包 URL 也解对。
 *   url    configuration.url（`…/releases/download/v<version>`）
 *   au     取它的 channel（updater.channel）
 *   files  { version: [该目录里有的元数据文件名] }，不在表里的请求回 404
 */
async function runGenericProvider({ url, au, files }) {
  const providerPath = path.join(REPO, 'node_modules', 'electron-updater', 'out', 'providers', 'GenericProvider.js')
  const { GenericProvider } = require(providerPath)
  const { HttpError } = require(require.resolve('builder-util-runtime', { paths: [path.dirname(providerPath)] }))
  const requests = []
  const yml = (ver) =>
    `version: ${ver}\nfiles:\n  - url: DevaPlus-${ver}-setup.exe\n    sha512: abc\n    size: 1\npath: DevaPlus-${ver}-setup.exe\nsha512: abc\n`
  const executor = {
    async request(opts) {
      const p = opts.path
      requests.push(p)
      const m = /^\/luceln\/deva\/releases\/download\/([^/]+)\/([^/]+)$/.exec(p)
      if (m) {
        const tag = decodeURIComponent(m[1])
        const file = decodeURIComponent(m[2])
        const ver = tag.replace(/^v/, '')
        if ((files[ver] || []).includes(file)) return yml(ver)
        throw new HttpError(404, 'not found')
      }
      throw new Error('unexpected provider request: ' + p)
    }
  }
  const provider = new GenericProvider(
    { provider: 'generic', url },
    {
      get channel() {
        return au.channel
      },
      get allowPrerelease() {
        return au.allowPrerelease
      },
      currentVersion: '0.1.18-plus.6',
      fullChangelog: false
    },
    { executor, platform: 'win32', isUseMultipleRangeRequest: false }
  )
  try {
    const info = await provider.getLatestVersion()
    const resolved = provider.resolveFiles(info).map((f) => String(f.url))
    return { version: String(info.version), requests, resolved, error: null }
  } catch (e) {
    return { version: null, requests, resolved: [], error: e && e.message ? e.message : String(e), code: e && e.code }
  }
}

async function updaterFlagTests() {
  /* G1：关时首次下载 → allowPrerelease=false、channel='latest'、allowDowngrade=false */
  {
    const v = '0.1.18-plus.7'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: `v${v}`, assets: assetsFor(v, [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check('G1a', '关：下载完成后 autoUpdater.allowPrerelease=false', C.autoUpdater.allowPrerelease === false, JSON.stringify(C.autoUpdater.allowPrerelease))
    check('G1b', '关：checkForUpdates 当时 allowPrerelease=false', JSON.stringify(C.allowAtCheck) === '[false]', JSON.stringify(C.allowAtCheck))
    check('G1c', '关：phase downloaded', mod.updater.updateSnapshot().state.phase === 'downloaded', mod.updater.updateSnapshot().state.phase)
    check('G1d', "关：channel 重设为 'latest'（盖过 app-update.yml 烘的 channel: plus）", C.autoUpdater.channel === 'latest', JSON.stringify(C.autoUpdater.channel))
    check(
      'G1e',
      '关：allowDowngrade === false（channel setter 会把它置 true，必须紧跟复位）',
      C.autoUpdater.allowDowngrade === false,
      JSON.stringify(C.autoUpdater.allowDowngrade)
    )
  }

  /* G2：开时首次下载 → allowPrerelease=true、channel='plus'、allowDowngrade=false */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) }] },
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check('G2a', '开：下载完成后 autoUpdater.allowPrerelease=true', C.autoUpdater.allowPrerelease === true, JSON.stringify(C.autoUpdater.allowPrerelease))
    check('G2b', '开：checkForUpdates 当时 allowPrerelease=true', JSON.stringify(C.allowAtCheck) === '[true]', JSON.stringify(C.allowAtCheck))
    check('G2c', '开：phase downloaded', mod.updater.updateSnapshot().state.phase === 'downloaded', mod.updater.updateSnapshot().state.phase)
    check('G2d', "开：channel 重设为 'plus'", C.autoUpdater.channel === 'plus', JSON.stringify(C.autoUpdater.channel))
    check(
      'G2e',
      '开：allowDowngrade === false（channel setter 会把它置 true，必须紧跟复位）',
      C.autoUpdater.allowDowngrade === false,
      JSON.stringify(C.autoUpdater.allowDowngrade)
    )
  }

  /* G3：同一 updater 实例重设——先关着下载失败（建实例 latest），随后开通道再下载应重设为 plus */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) }] },
      latestYmlVersion: '0.1.18-plus.7',
      plusYmlVersion: dev,
      downloadError: 'boom'
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s1 = mod.updater.updateSnapshot().state
    check(
      'G3a',
      '前置：关着下载失败（error/download），第一次 checkForUpdates 时 allowPrerelease=false',
      s1.phase === 'error' && s1.stage === 'download' && JSON.stringify(C.allowAtCheck) === '[false]',
      JSON.stringify({ s: s1, at: C.allowAtCheck })
    )
    check(
      'G3a2',
      '下载抛错但候选还在：error 状态带 release（界面「重试」仍是重发下载）',
      s1.phase === 'error' && s1.release?.version === '0.1.18-plus.7',
      JSON.stringify(s1.release)
    )
    C.downloadError = null
    writeCfg({ update: { acceptPreview: true } })
    mod.config.reloadConfigFromDisk()
    const aligned = mod.updater.syncAcceptPreviewFromConfig()
    check(
      'G3b',
      'syncAcceptPreviewFromConfig 对齐外部 config：返回 true、state 回 idle、acceptPreview=true',
      aligned === true && mod.updater.updateSnapshot().state.phase === 'idle' && mod.updater.updateSnapshot().state.acceptPreview === true,
      JSON.stringify({ aligned, st: mod.updater.updateSnapshot().state })
    )
    await mod.updater.checkUpdate()
    const s2 = mod.updater.updateSnapshot().state
    await mod.updater.downloadUpdate()
    const s3 = mod.updater.updateSnapshot().state
    check('G3c', '切到预览通道后再 check 取 .dev.12345 → available', s2.phase === 'available' && s2.release.version === dev, JSON.stringify(s2))
    check(
      'G3d',
      '同一 updater 实例第二次下载前 allowPrerelease 重设为 true（[false, true]）',
      C.autoUpdater.allowPrerelease === true && JSON.stringify(C.allowAtCheck) === '[false,true]' && s3.phase === 'downloaded',
      JSON.stringify({ flag: C.autoUpdater.allowPrerelease, at: C.allowAtCheck, phase: s3.phase })
    )
    check(
      'G3e',
      "同一实例第二次下载前 channel 也重设回 'plus'、allowDowngrade 仍为 false",
      C.autoUpdater.channel === 'plus' && C.autoUpdater.allowDowngrade === false,
      JSON.stringify({ channel: C.autoUpdater.channel, allowDowngrade: C.autoUpdater.allowDowngrade })
    )
  }

  /* G4：真实场景——预览包 app-update.yml 烘着 channel: plus（options.channel='plus'）+ 开关关 → 真 eu 走 latest.yml */
  {
    const v = '0.1.18-plus.7'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: `v${v}`, assets: assetsFor(v, [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'G4a',
      '前置：关着下载完成，getUpdater 设过三项（channel=latest / allowPrerelease=false / allowDowngrade=false）',
      C.autoUpdater.channel === 'latest' && C.autoUpdater.allowPrerelease === false && C.autoUpdater.allowDowngrade === false,
      JSON.stringify({ channel: C.autoUpdater.channel, allowPrerelease: C.autoUpdater.allowPrerelease, allowDowngrade: C.autoUpdater.allowDowngrade })
    )
    const r = await runRealProvider({
      optionsChannel: 'plus',
      au: C.autoUpdater,
      feedTags: [`v${v}`, 'v0.1.18-plus.6'],
      apiLatestTag: `v${v}`,
      files: { [v]: ['latest.yml'] }
    })
    check(
      'G4b',
      "真 GitHubProvider 的通道名是 'latest'（updater.channel 覆盖了 app-update.yml 的 options.channel=plus）",
      r.providerChannel === 'latest',
      JSON.stringify(r.providerChannel)
    )
    check(
      'G4c',
      '开关关 + app-update.yml channel=plus：真 provider 只请求 latest.yml、不请求 plus.yml，解析出 0.1.18-plus.7',
      r.error === null && r.version === v && r.requests.some((p) => p.endsWith('/latest.yml')) && !r.requests.some((p) => p.endsWith('/plus.yml')),
      JSON.stringify({ error: r.error, version: r.version, requests: r.requests })
    )
    const bad = await runRealProvider({
      optionsChannel: 'plus',
      au: { channel: null, allowPrerelease: false },
      feedTags: [`v${v}`, 'v0.1.18-plus.6'],
      apiLatestTag: `v${v}`,
      files: { [v]: ['latest.yml'] }
    })
    check(
      'G4d',
      '负对照：不覆盖 channel（updater.channel 为空）时同一个 provider 去读 plus.yml → 404（ERR_UPDATER_CHANNEL_FILE_NOT_FOUND），证明 G4c 不是空过',
      bad.version === null && bad.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' && bad.requests.some((p) => p.endsWith('/plus.yml')),
      JSON.stringify({ code: bad.code, error: bad.error, requests: bad.requests })
    )
  }

  /* G5：同一份 feed 上 check 选的候选与真 eu 选到的 tag 一致（防「check 与 eu 各选各的」错配） */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const feedTags = [`v${dev}`, 'v0.1.18-plus.7'] // feed 顺序：.dev.12345 更晚发布在前；semver 上 .7 更高
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: 'v0.1.18-plus.7', published_at: '2026-12-22T09:00:00Z', assets: assetsFor('0.1.18-plus.7') },
          { tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) }
        ]
      },
      plusYmlVersion: dev,
      latestYmlVersion: '0.1.18-plus.7'
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    check('G5a', 'check 按发布时间选到 .dev.12345（.7 的 semver 更高但发布更早）', s.phase === 'downloaded' && s.release?.version === dev, JSON.stringify(s))
    const r = await runRealProvider({
      optionsChannel: 'latest',
      au: C.autoUpdater,
      feedTags,
      apiLatestTag: 'v0.1.18-plus.7',
      files: { [dev]: ['plus.yml'], '0.1.18-plus.7': ['plus.yml'] }
    })
    check(
      'G5b',
      '真 eu（allowPrerelease=true）在 feed 上按顺序取第一条 plus entry（.dev.12345），与 check 的候选是同一条 tag',
      r.error === null && !!s.release && r.tag === `v${s.release.version}`,
      JSON.stringify({ error: r.error, euTag: r.tag, checkVersion: s.release?.version, requests: r.requests })
    )
  }

  /* G6：开着开关但最新 plus 是正式版（该 Release 只有 latest.yml 无 plus.yml）→ channel 设 latest、feed 指向该 Release 目录 */
  {
    const v = '0.1.18-plus.7'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${v}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(v, [{ name: 'latest.yml', state: 'uploaded' }]) }] },
      latestYmlVersion: v
    })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'G6a',
      '开 + 正式版候选：channel=latest（该 Release 只有 latest.yml；generic 不做 404 回落）、allowPrerelease=true、allowDowngrade=false',
      C.autoUpdater.channel === 'latest' && C.autoUpdater.allowPrerelease === true && C.autoUpdater.allowDowngrade === false,
      JSON.stringify({ channel: C.autoUpdater.channel, allowPrerelease: C.autoUpdater.allowPrerelease, allowDowngrade: C.autoUpdater.allowDowngrade })
    )
    const r = await runGenericProvider({
      url: `https://github.com/luceln/deva/releases/download/v${v}`,
      au: C.autoUpdater,
      files: { [v]: ['latest.yml'] }
    })
    check(
      'G6b',
      '真 GenericProvider 在候选 Release 目录上按 channel=latest 只读 latest.yml，解析出 0.1.18-plus.7',
      r.error === null &&
        r.version === v &&
        r.requests.length === 1 &&
        r.requests[0] === `/luceln/deva/releases/download/v${v}/latest.yml`,
      JSON.stringify(r)
    )
  }

  /* G7：下载前版本一致——eu 返回的版本与候选一致 → 照常 downloaded、state.release 与候选相同 */
  {
    const dev = '0.1.18-plus.6.dev.12345'
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: { body: [{ tag_name: `v${dev}`, published_at: '2026-12-23T09:00:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) }] },
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    const s0 = mod.updater.updateSnapshot().state
    check('G7a', '前置：check 后 available，候选 .dev.12345', s0.phase === 'available' && s0.release?.version === dev, JSON.stringify(s0))
    const ok = await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    check('G7b', 'eu 返回版本与候选一致（.dev.12345）→ 照常 downloaded、返回 true', ok === true && s.phase === 'downloaded', JSON.stringify(s))
    check('G7c', 'state.release 与候选相同（.dev.12345）', s.release?.version === dev, JSON.stringify(s.release))
    check('G7d', '一致时 eu 的 downloadUpdate 被调一次（没被版本比对误拦）', C.euDownloads.length === 1, JSON.stringify(C.euDownloads.length))
  }

  /* G8：下载前版本一致——eu 返回更高的版本（检查与下载之间又发了新 Release）→ error/download、不下载、清 found */
  {
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      packaged: true,
      installedByNsis: true,
      httpLatest: { body: { tag_name: 'v0.1.18-plus.7', assets: assetsFor('0.1.18-plus.7', [{ name: 'latest.yml', state: 'uploaded' }]) } },
      latestYmlVersion: '0.1.18-plus.8' // eu 下载前查到的是 .8（比 check 时的候选 .7 新）
    })
    await mod.updater.checkUpdate()
    const s0 = mod.updater.updateSnapshot().state
    check('G8a', '前置：check 拿到候选 0.1.18-plus.7', s0.phase === 'available' && s0.release?.version === '0.1.18-plus.7', JSON.stringify(s0))
    const ret = await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    check('G8b', 'eu 返回 0.1.18-plus.8 ≠ 候选 0.1.18-plus.7 → error / stage download', ret === true && s.phase === 'error' && s.stage === 'download', JSON.stringify(s))
    check('G8c', '错误文案含实际版本号 0.1.18-plus.8', typeof s.message === 'string' && s.message.includes('0.1.18-plus.8'), JSON.stringify(s.message))
    check('G8d', '不一致时不调 eu 的 downloadUpdate（不把 eu 选的新版装掉）', C.euDownloads.length === 0, JSON.stringify(C.euDownloads.length))
    check(
      'G8e',
      '候选已被清：error 状态不带 release（界面据此把「重试」做成重新检查；带着旧候选会被 canDownloadUpdate 挡掉）',
      s.release === undefined,
      JSON.stringify(s)
    )
    const checksBefore = C.updChecks
    const retry = await mod.updater.downloadUpdate()
    const s2 = mod.updater.updateSnapshot().state
    check(
      'G8f',
      'found 已清：再点下载（重试）返回 false、不再调 eu checkForUpdates（updChecks 不变）、state 保持 error/download',
      retry === false && C.updChecks === checksBefore && s2.phase === 'error' && s2.stage === 'download',
      JSON.stringify({ retry, updChecks: C.updChecks, checksBefore, st: s2 })
    )
    check('G8g', '失败后 eu 的 downloadUpdate 一次都没被调', C.euDownloads.length === 0, JSON.stringify(C.euDownloads.length))
    const canDl = mod.updater.canDownloadUpdate()
    const canCk = mod.updater.canCheckUpdate()
    const recheck = await mod.updater.checkUpdate()
    const s3 = mod.updater.updateSnapshot().state
    check(
      'G8h',
      '该状态下「重新检查」可受理（canCheckUpdate=true、canDownloadUpdate=false），checkUpdate 重新拿到候选 0.1.18-plus.7',
      canCk === true && canDl === false && recheck === true && s3.phase === 'available' && s3.release?.version === '0.1.18-plus.7',
      JSON.stringify({ canCk, canDl, recheck, s3 })
    )
  }

  /*
   * G9：GitHub releases.atom 把 Latest 正式版置顶（真实 feed 顺序，2026-12-30 实测）→ 松开
   * 预览开关时不能交给 eu 自己按 feed 顺序挑 tag：它第一条 plus 就是那个同版本的正式版，
   * checkForUpdates 返回 updateInfo.version === 当前版本 → prepareDownload 抛
   * 「update metadata not found in this release」（用户报「更新不了」）。下载 feed 改成直接指向
   * check 选中的候选 tag 的 download 目录（generic），eu 读的就是那份 plus.yml。
   */
  {
    const cur = '0.1.19-plus.1'
    const dev = '0.1.19-plus.1.dev.2'
    const { mod, C } = fresh({
      version: cur,
      packaged: true,
      installedByNsis: true,
      config: { update: { acceptPreview: true } },
      httpList: {
        body: [
          { tag_name: `v${dev}`, published_at: '2026-12-30T16:50:00Z', assets: assetsFor(dev, [{ name: 'plus.yml', state: 'uploaded' }]) },
          { tag_name: `v${cur}`, published_at: '2026-12-28T14:41:00Z', assets: assetsFor(cur, [{ name: 'plus.yml', state: 'uploaded' }]) }
        ]
      },
      plusYmlVersion: dev
    })
    await mod.updater.checkUpdate()
    const s1 = mod.updater.updateSnapshot().state
    check('G9a', 'check 仍选到发布更晚的 dev.2（不受 atom 置顶影响）', s1.phase === 'available' && s1.release?.version === dev, JSON.stringify(s1))
    await mod.updater.downloadUpdate()
    const s2 = mod.updater.updateSnapshot().state
    const feedOpts = (C.feedCalls || []).at(-1)
    check(
      'G9b',
      '下载的 feed 是候选 tag 的 download 目录（generic），不是 github provider（交它选会选到置顶正式版）',
      s2.phase === 'downloaded' &&
        !!feedOpts &&
        feedOpts.provider === 'generic' &&
        feedOpts.url === `https://github.com/luceln/deva/releases/download/v${dev}`,
      JSON.stringify({ s2, feedOpts })
    )
    const r = await runRealProvider({
      optionsChannel: 'plus',
      au: C.autoUpdater,
      feedTags: [`v${cur}`, `v${dev}`],
      apiLatestTag: `v${cur}`,
      files: { [cur]: ['plus.yml'], [dev]: ['plus.yml'] }
    })
    check(
      'G9c',
      '前提：真 GitHubProvider 在「Latest 置顶」的 feed 上选到同版本正式版（不是 dev.2）→ 所以不能交给它选',
      r.error === null && r.tag === `v${cur}`,
      JSON.stringify({ error: r.error, tag: r.tag, requests: r.requests })
    )
    const g = await runGenericProvider({
      url: `https://github.com/luceln/deva/releases/download/v${dev}`,
      au: C.autoUpdater,
      files: { [dev]: ['plus.yml'], [cur]: ['plus.yml', 'latest.yml'] }
    })
    check(
      'G9d',
      '真 GenericProvider 在候选 Release 目录上按 channel=plus 读 dev.2 的 plus.yml，解析出版本与安装包 URL 都指向 dev.2',
      g.error === null &&
        g.version === dev &&
        g.requests.length === 1 &&
        g.requests[0] === `/luceln/deva/releases/download/v${dev}/plus.yml` &&
        g.resolved.length === 1 &&
        g.resolved[0] === `https://github.com/luceln/deva/releases/download/v${dev}/DevaPlus-${dev}-setup.exe`,
      JSON.stringify(g)
    )
  }
}


/* ── H：静态（工作流） ─────────────────────────────────────────────────────── */

function staticTests() {
  const rel = stripYamlComments(fs.readFileSync(path.join(REPO, '.github', 'workflows', 'release.yml'), 'utf8'))
  const pv = stripYamlComments(fs.readFileSync(path.join(REPO, '.github', 'workflows', 'preview.yml'), 'utf8'))

  /* release.yml：plan job 块里必须有一行 `if:` 同时含 event_name 与 .dev. */
  const planAt = rel.search(/^ {2}plan:\s*$/m)
  let planBlock = ''
  if (planAt >= 0) {
    const rest = rel.slice(planAt)
    const lines = rest.split('\n')
    const out = [lines[0]]
    for (let i = 1; i < lines.length; i++) {
      if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) break
      out.push(lines[i])
    }
    planBlock = out.join('\n')
  }
  check('H1', 'release.yml 含 plan job', planAt >= 0 && planBlock.length > 0)
  const ifLine = (planBlock.match(/^\s+if:\s*(.+)$/m) || [])[1] || ''
  check(
    'H2',
    "release.yml plan job 的 if 挡住带 .dev. 的 tag（剥注释后）",
    ifLine.includes('github.event_name') && ifLine.includes('contains(github.ref_name') && ifLine.includes("'.dev.'"),
    JSON.stringify(ifLine)
  )

  check('H3', 'preview.yml 发布预览 Release 标 prerelease: true', /^\s*prerelease:\s*true\s*$/m.test(pv))
  check('H4', 'preview.yml 打包带 publish.channel=plus（产出 plus.yml）', pv.includes('publish.channel=plus'))
  check(
    'H5',
    'preview.yml 预览序号按当前版本独立从 1 起编（同版本已有 dev tag 最大序号 + 1；HEAD 已有同版本预览 tag 时复用，不跳号；不用 GITHUB_RUN_NUMBER）',
    pv.includes('execFileSync("git", ["ls-remote", "--tags", "origin"]') &&
      pv.includes('let next = 1') &&
      pv.includes('for (const v of same.values()) next = Math.max(next, v.n + 1)') &&
      pv.includes('for (const v of same.values()) if (v.sha === head) reused = Math.max(reused, v.n)') &&
      pv.includes('const version = `${base}.dev.${reused || next}`') &&
      !/process\.env\.GITHUB_RUN_NUMBER/.test(pv)
  )
  check('H6', 'preview.yml 的 Release tag 用 v 前缀指向构建产物版本', /tag_name:\s*v\$\{\{\s*needs\.build\.outputs\.version/.test(pv))
  check('H7', 'preview.yml 在 push 到 dev 时触发', /branches:\s*\[dev\]/.test(pv))
  check(
    'H8',
    'preview.yml 的 Release 用 target_commitish 指向本次提交（不传的话 tag 落在默认分支 main 的旧提交上，HEAD 已有预览 tag 时复用号也失效）',
    /target_commitish:\s*\$\{\{\s*github\.sha\s*\}\}/.test(pv)
  )
  check(
    'H9',
    'preview.yml 有 gate job：等这个提交的 CI push run 跑完，只放行 success（CI 红 / 取消不出预览包、不占号）',
    /^ {2}gate:\s*$/m.test(pv) &&
      pv.includes('actions/workflows/ci.yml/runs?head_sha=${sha}&event=push') &&
      pv.includes('run.conclusion === "success"') &&
      pv.includes('process.exit(1)')
  )
  check(
    'H10',
    'preview.yml 的 build job needs: gate（CI 没过就不打包、不建 tag）',
    /^ {2}build:\s*$/m.test(pv) && /^ {2}build:\s*\n\s+needs:\s*gate\s*$/m.test(pv)
  )
}

/* ── I：adapter 接线（config 改动 → 对齐 + schedule） ───────────────────────── */

async function esbuildBundle(entryCode, plugins, electronAlias) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const entry = path.join(OUT, `entry-${tag}.ts`)
  fs.writeFileSync(entry, entryCode)
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    alias: { electron: electronAlias || STUB },
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    plugins
  })
  const outFile = path.join(OUT, `bundle-${tag}.cjs`)
  fs.writeFileSync(outFile, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const mod = require(outFile)
  try {
    fs.unlinkSync(outFile)
  } catch {
    /* ignore */
  }
  return mod
}

async function adapterTests() {
  writeCfg({})
  const euStub = path.join(OUT, `eu-stub-${process.pid}.cjs`)
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(
    euStub,
    [
      'const au = { autoDownload: true, allowPrerelease: false, autoInstallOnAppQuit: false,',
      '  on() { return au },',
      "  async checkForUpdates() { return { updateInfo: { version: '9.9.9' } } },",
      '  async downloadUpdate() {},',
      '  quitAndInstall() {} }',
      'exports.autoUpdater = au'
    ].join('\n')
  )
  const AB = await esbuildBundle(
    [
      `export * as ad from ${JSON.stringify(path.join(WEB, 'adapter.ts'))}`,
      `export * as config from ${JSON.stringify(path.join(SVC, 'config.ts'))}`,
      `export * as updater from ${JSON.stringify(path.join(SVC, 'updater.ts'))}`
    ].join('\n'),
    [
      {
        name: 'eu-stub',
        setup(b) {
          b.onResolve({ filter: /^electron-updater$/ }, () => ({ path: euStub }))
        }
      }
    ]
  )
  const frames = []
  const adapter = new AB.ad.PhoneAdapter('web', { deskId: 'desk_pv', onDevicesChanged() {}, onPaired() {} })
  await adapter.start({ onMessage() {}, onAction: async () => ({ ok: true }), onState() {} })
  const conn = {
    via: 'lan',
    remote: 'test',
    auth: { kind: 'resume', id: 'dev_pv' },
    device: 'dev_pv',
    visible: true,
    viewing: undefined,
    send: (x) => frames.push(x),
    close() {}
  }
  adapter.attach(conn)
  const feed = adapter.updateFeed
  const updateOf = () => frames.filter((f) => f.t === 'plus_update')
  feed.snapshotTo((f) => frames.push(f))
  check(
    'I0',
    '前置：updateFeed 快照基线的 state.acceptPreview=false',
    updateOf().length === 1 && updateOf()[0].state.acceptPreview === false,
    JSON.stringify(updateOf())
  )

  frames.length = 0
  writeCfg({ update: { acceptPreview: true } })
  const reloaded = AB.config.reloadConfigFromDisk()
  check('I1', 'reloadConfigFromDisk 认出 update 键变化', reloaded.ok === true && reloaded.changedKeys.includes('update'), JSON.stringify(reloaded))
  AB.config.publishConfigChanged({ keys: ['update'], source: 'external' })
  await wait(420)
  const uf1 = updateOf()
  check(
    'I2',
    'adapter：config 改动 keys 含 update → syncAcceptPreviewFromConfig 对齐 + updateFeed.schedule 广播（state.acceptPreview=true）',
    uf1.length === 1 && uf1[0].state.acceptPreview === true && AB.updater.updateSnapshot().state.acceptPreview === true,
    JSON.stringify(uf1)
  )

  frames.length = 0
  writeCfg({ update: { acceptPreview: true }, display: { messageLevel: 'all' } })
  AB.config.reloadConfigFromDisk()
  AB.config.publishConfigChanged({ keys: ['display'], source: 'external' })
  await wait(420)
  check('I3', 'adapter：keys 不含 update 的 config 改动不触发 plus_update 广播', updateOf().length === 0, JSON.stringify(updateOf()))

  frames.length = 0
  const r = AB.updater.setAcceptPreview(false)
  await wait(420)
  const uf2 = updateOf()
  check(
    'I4',
    'adapter：本进程写盘（setAcceptPreview(false)）经 onConfigWritten 对齐并广播 acceptPreview=false',
    r === true && uf2.length === 1 && uf2[0].state.acceptPreview === false && AB.updater.updateSnapshot().state.acceptPreview === false,
    JSON.stringify({ r, uf2 })
  )

  await adapter.stop()
  try {
    fs.unlinkSync(euStub)
  } catch {
    /* ignore */
  }
}

/* ── J：#284 下载缓存清理 / #285 取消下载、error 态重新检查、空闲看门狗 ───── */

const DL_CANDIDATE = '0.1.18-plus.7'
/** 供 J 段复用的一份「已打包、NSIS 安装、正式通道、候选 .7、eu 元数据版本匹配」的 fresh 覆盖。 */
const AUTO_DL_BASE = () => ({
  version: '0.1.18-plus.6',
  packaged: true,
  installedByNsis: true,
  latestYmlVersion: DL_CANDIDATE,
  httpLatest: {
    body: {
      tag_name: `v${DL_CANDIDATE}`,
      assets: assetsFor(DL_CANDIDATE, [{ name: 'latest.yml', state: 'uploaded' }])
    }
  }
})

/** 给 stub 的 autoUpdater 挂上 electron-updater 的下载缓存目录（getOrCreateDownloadHelper 的最小形态）。 */
function attachPendingDir(C, dir) {
  C.autoUpdater.getOrCreateDownloadHelper = async () => ({ cacheDirForPendingUpdate: dir })
}

async function cacheAndCancelTests() {
  /* J1：getUpdater 设 disableWebInstaller = true（#284） */
  {
    const { mod, C } = fresh(AUTO_DL_BASE())
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check(
      'J1',
      'getUpdater 设 updater.disableWebInstaller = true（失败不走 web installer）',
      C.autoUpdater.disableWebInstaller === true,
      String(C.autoUpdater.disableWebInstaller)
    )
  }

  /* J2：下载前清掉残留 temp-* 与过期 update-info.json；没过期的 update-info.json 不动（#284） */
  {
    const dir = path.join(ROOT, 'pending-J2')
    fs.mkdirSync(dir, { recursive: true })
    const tempFile = path.join(dir, `2-temp-DevaPlus-${DL_CANDIDATE}-setup.exe`)
    const staleInfo = path.join(dir, 'update-info.json')
    fs.writeFileSync(tempFile, 'partial')
    fs.writeFileSync(staleInfo, JSON.stringify({ fileName: `DevaPlus-${DL_CANDIDATE}-setup.exe` }))
    const { mod, C } = fresh(AUTO_DL_BASE())
    attachPendingDir(C, dir)
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check('J2a', '下载前清掉残留的 temp-* 临时下载件', !fs.existsSync(tempFile), `exists=${fs.existsSync(tempFile)}`)
    check('J2b', 'update-info.json 记的安装包已不在 → 判过期并清掉', !fs.existsSync(staleInfo), `exists=${fs.existsSync(staleInfo)}`)
    check('J2c', '清理后照常调用 eu.downloadUpdate 并走到 downloaded', C.euDownloads.length === 1 && mod.updater.updateSnapshot().state.phase === 'downloaded', JSON.stringify({ eu: C.euDownloads.length, s: mod.updater.updateSnapshot().state }))
  }
  {
    const dir = path.join(ROOT, 'pending-J2keep')
    fs.mkdirSync(dir, { recursive: true })
    const kept = path.join(dir, `DevaPlus-${DL_CANDIDATE}-setup.exe`)
    const info = path.join(dir, 'update-info.json')
    fs.writeFileSync(kept, 'downloaded')
    fs.writeFileSync(info, JSON.stringify({ fileName: `DevaPlus-${DL_CANDIDATE}-setup.exe` }))
    const { mod, C } = fresh(AUTO_DL_BASE())
    attachPendingDir(C, dir)
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    check('J2d', 'update-info.json 记的安装包还在 → 不算过期、保留', fs.existsSync(info) && fs.existsSync(kept), `info=${fs.existsSync(info)} kept=${fs.existsSync(kept)}`)
  }

  /* J3：下载失败后清掉这次没下完的 temp-*（#284）——temp 是这次下载过程中才出现的（前清理时还没有） */
  {
    const dir = path.join(ROOT, 'pending-J3')
    fs.mkdirSync(dir, { recursive: true })
    const tempFile = path.join(dir, '1-temp-DevaPlus-0.1.18-plus.7-setup.exe')
    const { mod, C } = fresh({ ...AUTO_DL_BASE(), downloadError: 'boom' })
    attachPendingDir(C, dir)
    C.downloadImpl = async () => {
      fs.writeFileSync(tempFile, 'partial')
    }
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s = mod.updater.updateSnapshot().state
    check(
      'J3',
      '下载失败（error/download）后清掉这次留下的 temp-* 临时下载件',
      s.phase === 'error' && s.stage === 'download' && !fs.existsSync(tempFile),
      JSON.stringify({ phase: s.phase, stage: s.stage, exists: fs.existsSync(tempFile) })
    )
  }

  /* J4：清不掉（EPERM）→ 直接 error 文案、不进 eu 下载；中英两套文案（#284） */
  for (const [id, locale, wantText] of [
    ['J4a', 'zh', '更新缓存被占用，请完全退出 DevaPlus 后重开再试'],
    ['J4d', 'en', 'The update cache is in use. Quit DevaPlus completely, reopen it, and try again.']
  ]) {
    const dir = path.join(ROOT, `pending-J4-${locale}`)
    fs.mkdirSync(dir, { recursive: true })
    const tempFile = path.join(dir, '2-temp-DevaPlus-0.1.18-plus.7-setup.exe')
    fs.writeFileSync(tempFile, 'locked')
    const { mod, C } = fresh({ ...AUTO_DL_BASE(), config: { locale } })
    attachPendingDir(C, dir)
    const realUnlink = fs.unlinkSync
    let sawLockedUnlink = false
    fs.unlinkSync = (p) => {
      if (p === tempFile) {
        sawLockedUnlink = true
        const e = new Error('EPERM: operation not permitted, unlink')
        e.code = 'EPERM'
        throw e
      }
      return realUnlink(p)
    }
    try {
      await mod.updater.checkUpdate()
      const r = await mod.updater.downloadUpdate()
      const s = mod.updater.updateSnapshot().state
      check(
        id,
        `temp 删不掉（EPERM）→ 直接 error/download + 「更新缓存被占用」文案（${locale}）`,
        sawLockedUnlink && r === true && s.phase === 'error' && s.stage === 'download' && s.message === wantText,
        JSON.stringify({ sawLockedUnlink, r, s })
      )
      if (locale === 'zh') {
        check('J4b', '清不掉时不进 electron-updater 下载（不撞同一个锁死文件）', C.euDownloads.length === 0, `euDownloads=${C.euDownloads.length}`)
        // 文件还锁着：再点一次下载仍直接报同样的错误（不 hang、不进 eu）
        const again = await mod.updater.downloadUpdate()
        const s2 = mod.updater.updateSnapshot().state
        check(
          'J4c',
          '锁还在时重试仍直接报被占用（不换源、不进 eu）',
          again === true && s2.phase === 'error' && s2.message === wantText && C.euDownloads.length === 0,
          JSON.stringify({ again, s2, eu: C.euDownloads.length })
        )
      }
    } finally {
      fs.unlinkSync = realUnlink
    }
  }

  /* J5 / J6：CancellationToken 传给 eu；取消回 idle、不报错；取消后能再下（#285） */
  {
    const gate = deferred()
    const { mod, C } = fresh({ ...AUTO_DL_BASE(), downloadGate: gate.promise })
    await mod.updater.checkUpdate()
    const p = mod.updater.downloadUpdate()
    await waitFor(() => mod.updater.updateSnapshot().state.phase === 'downloading' && C.downloadTokens.length === 1)
    const tok = C.downloadTokens[0]
    check(
      'J5',
      'downloadUpdate 把 CancellationToken 传给 eu.downloadUpdate（未取消）',
      C.downloadTokens.length === 1 && !!tok && typeof tok.cancel === 'function' && tok.cancelled === false,
      JSON.stringify({ n: C.downloadTokens.length, cancelled: tok && tok.cancelled })
    )
    const ok = mod.updater.cancelUpdate()
    const s1 = mod.updater.updateSnapshot().state
    check('J6a', 'cancelUpdate() → true，状态立刻回 idle（不派发 error）', ok === true && s1.phase === 'idle', JSON.stringify({ ok, s1 }))
    gate.resolve()
    await p
    await wait(20)
    const s2 = mod.updater.updateSnapshot().state
    check('J6b', '取消后收尾：状态仍 idle，没有变成 error/download', s2.phase === 'idle', JSON.stringify(s2))
    check('J6d', '取消真的作用在 token 上（token.cancelled=true，中止在途请求）', tok?.cancelled === true, String(tok && tok.cancelled))
    C.downloadGate = null
    await mod.updater.downloadUpdate()
    const s3 = mod.updater.updateSnapshot().state
    check(
      'J6c',
      '取消后下一次下载能成功：downloaded、eu 被调第 2 次',
      s3.phase === 'downloaded' && C.euDownloads.length === 2,
      JSON.stringify({ s3, eu: C.euDownloads.length })
    )
  }

  /* J7：update:cancel IPC 注册（#285） */
  {
    const { mod, C } = fresh()
    mod.updater.registerUpdaterIpc(() => null)
    const h = C.ipcHandlers['update:cancel']
    check(
      'J7',
      '注册 update:cancel IPC：没在下载时调用返回 false',
      typeof h === 'function' && h() === false,
      `typeof=${typeof h}`
    )
  }

  /* J8：先查出候选、再检查失败 → 旧候选作废（error/check 只能重新检查）；且 error 态允许重新检查（#285） */
  {
    const goodList = {
      body: [{ tag_name: `v${DL_CANDIDATE}`, published_at: '2026-12-22T09:00:00Z', assets: assetsFor(DL_CANDIDATE, [{ name: 'latest.yml', state: 'uploaded' }]) }]
    }
    const { mod, C } = fresh({
      version: '0.1.18-plus.6',
      config: { update: { acceptPreview: true } },
      httpList: goodList
    })
    await mod.updater.checkUpdate()
    C.httpList = { ok: false, status: 403 }
    C.atom = { ok: false, status: 503 }
    await mod.updater.checkUpdate()
    const s1 = mod.updater.updateSnapshot().state
    const canDl = mod.updater.canDownloadUpdate()
    const dl = await mod.updater.downloadUpdate()
    check(
      'J8a',
      '检查失败（error/check）后旧候选作废：canDownloadUpdate=false、downloadUpdate 返回 false',
      s1.phase === 'error' && s1.stage === 'check' && canDl === false && dl === false,
      JSON.stringify({ s1, canDl, dl })
    )
    const canCk = mod.updater.canCheckUpdate()
    C.httpList = goodList
    C.atom = null
    const rc = await mod.updater.checkUpdate()
    const s2 = mod.updater.updateSnapshot().state
    check(
      'J8b',
      'error/check 态允许重新检查：canCheckUpdate=true，重新 check 成功走到 available',
      canCk === true && rc === true && s2.phase === 'available' && s2.release?.version === DL_CANDIDATE,
      JSON.stringify({ canCk, rc, s2 })
    )
  }

  /* J9：下载失败（error/download）后仍可重新检查（#285） */
  {
    const { mod } = fresh({ ...AUTO_DL_BASE(), downloadError: 'net down' })
    await mod.updater.checkUpdate()
    await mod.updater.downloadUpdate()
    const s1 = mod.updater.updateSnapshot().state
    const canCk = mod.updater.canCheckUpdate()
    const rc = await mod.updater.checkUpdate()
    const s2 = mod.updater.updateSnapshot().state
    check(
      'J9',
      '下载失败（error/download）后 canCheckUpdate=true、重新 check 成功回到 available',
      s1.phase === 'error' && s1.stage === 'download' && canCk === true && rc === true && s2.phase === 'available' && s2.release?.version === DL_CANDIDATE,
      JSON.stringify({ s1, canCk, rc, s2 })
    )
  }

  /* J10 / J11：下载空闲看门狗（#285）——假时钟接管长定时器（只截 >=1s 的 setTimeout，测试里的 wait(5/20) 照常走真表） */
  {
    const realSetTimeout = global.setTimeout
    const realClearTimeout = global.clearTimeout
    const realNow = Date.now
    let capped = null
    /**
     * 看门狗定时器被布下的那一刻（`armDownloadWatchdog` 里 `setTimeout(tick, DOWNLOAD_IDLE_MS)` 的调用点）。
     * 产品先 `downloadProgressAt = Date.now()` 再 setTimeout，所以这里记到的时刻 >= `downloadProgressAt`；
     * 触发 tick 取 `armedAt + 60000`，`idle = Date.now() - downloadProgressAt >= DOWNLOAD_IDLE_MS` 恒成立。
     * 旧夹具在 `downloadUpdate()` 之前取 t0（起点在调用之后几毫秒），假时钟到 t0+60000 时 idle 差出几毫秒
     * → 看门狗不取消，J10b/J10c 偶发抖红（2027-01-02 独立回归 20 次红 1 次；在 t0 后插 8ms 人工延迟稳定复现）。
     */
    let armedAt = null
    const fakeId = { __qaWatchdog: true }
    global.setTimeout = function (cb, ms, ...args) {
      if (typeof ms === 'number' && ms >= 1000) {
        capped = cb
        armedAt = Date.now()
        return fakeId
      }
      return realSetTimeout(cb, ms, ...args)
    }
    global.clearTimeout = function (id) {
      if (id && id.__qaWatchdog) {
        capped = null
        return
      }
      return realClearTimeout(id)
    }
    const fireAt = (fn, at) => {
      Date.now = () => at
      try {
        if (typeof fn === 'function') fn()
      } finally {
        Date.now = realNow
      }
    }
    try {
      /* J10：一直没进度 → 看门狗到点取消、收尾为 error/download 停滞文案 */
      {
        const gate = deferred()
        const { mod, C } = fresh({ ...AUTO_DL_BASE(), downloadGate: gate.promise })
        await mod.updater.checkUpdate()
        const p = mod.updater.downloadUpdate()
        await waitFor(() => mod.updater.updateSnapshot().state.phase === 'downloading' && !!capped && C.downloadTokens.length === 1, 400)
        const fire = capped
        // 从看门狗真实布下的时刻算满一个 DOWNLOAD_IDLE_MS（不用 downloadUpdate 之前的 t0，见 armedAt 注释）
        const fireAtMs = armedAt + 60000
        check(
          'J10a',
          '下载开始即布下空闲看门狗（DOWNLOAD_IDLE_MS = 60000）',
          typeof fire === 'function' && mod.updater.DOWNLOAD_IDLE_MS === 60000,
          JSON.stringify({ has: typeof fire, ms: mod.updater.DOWNLOAD_IDLE_MS })
        )
        fireAt(fire, fireAtMs)
        check('J10b', '连续 60s 没有进度 → 看门狗取消 token', C.downloadTokens[0]?.cancelled === true, String(C.downloadTokens[0]?.cancelled))
        gate.resolve()
        await p
        await wait(20)
        const s = mod.updater.updateSnapshot().state
        check(
          'J10c',
          '看门狗取消后收尾为 error/download + 下载停滞文案',
          s.phase === 'error' && s.stage === 'download' && s.message === '下载长时间没有进度，已中断，请重试',
          JSON.stringify(s)
        )
      }
      /* J11：有进度就刷新空闲计时（30s 处来了进度 → 不取消、重排；再过满 60s 没新进度才取消） */
      {
        const gate = deferred()
        const { mod, C } = fresh({ ...AUTO_DL_BASE(), downloadGate: gate.promise })
        await mod.updater.checkUpdate()
        const t0 = Date.now()
        const p = mod.updater.downloadUpdate()
        await waitFor(() => mod.updater.updateSnapshot().state.phase === 'downloading' && !!capped && C.downloadTokens.length === 1, 400)
        const fire0 = capped
        capped = null
        Date.now = () => t0 + 30000
        try {
          C.autoUpdater.emit('download-progress', { percent: 10 })
          if (typeof fire0 === 'function') fire0()
        } finally {
          Date.now = realNow
        }
        const fire1 = capped
        check(
          'J11a',
          '有进度（30s 处）→ tick 不取消、重排下一次看门狗',
          mod.updater.updateSnapshot().state.phase === 'downloading' && C.downloadTokens[0]?.cancelled === false && typeof fire1 === 'function',
          JSON.stringify({ phase: mod.updater.updateSnapshot().state.phase, cancelled: C.downloadTokens[0]?.cancelled, hasNext: typeof fire1 })
        )
        fireAt(fire1, t0 + 90000)
        check('J11b', '进度过后再过满 60s 没新进度 → 才取消', C.downloadTokens[0]?.cancelled === true, String(C.downloadTokens[0]?.cancelled))
        gate.resolve()
        await p
        await wait(20)
        const s = mod.updater.updateSnapshot().state
        check(
          'J11c',
          '超时收尾为 error/download + 下载停滞文案',
          s.phase === 'error' && s.stage === 'download' && s.message === '下载长时间没有进度，已中断，请重试',
          JSON.stringify(s)
        )
      }
    } finally {
      global.setTimeout = realSetTimeout
      global.clearTimeout = realClearTimeout
      Date.now = realNow
    }
  }
}

/* ── 主入口 ──────────────────────────────────────────────────────────────── */

const BREAK_WANT = {
  'off-hits-list': ['A1'],
  'no-draft-filter': ['B2'],
  'ignore-published-at': ['B2', 'B8a', 'B8b'],
  'no-channel-filter': ['B10'],
  'no-created-at-fallback': ['B9a'],
  'no-same-value-short-circuit': ['E1d', 'E7b'],
  'write-fail-still-state': ['E5a'],
  'allow-prerelease-false': ['G2a', 'G2b'],
  'open-asset-ready': ['B5'],
  'no-atom-fallback': ['C1a'],
  'atom-any-tag': ['C4'],
  'atom-decode-body': ['C5a'],
  'channel-not-set-when-off': ['G1d', 'G4a', 'G4b', 'G4c'],
  'downgrade-not-reset': ['G1e', 'G2e'],
  'drop-download-version-check': ['G8b', 'G8c', 'G8d'],
  'release-feed-as-github-provider': ['G9b'],
  'error-keeps-cleared-candidate': ['G8e'],
  /* #284 / #285：严格集合（见 BREAK_STRICT） */
  'no-disable-web-installer': ['J1'],
  'no-clean-before-download': ['J2a', 'J2b', 'J4a', 'J4b', 'J4c', 'J4d'],
  'no-clean-on-fail': ['J3'],
  'ignore-locked-cache': ['J4a', 'J4b', 'J4c', 'J4d'],
  'drop-token-arg': ['J5', 'J6d', 'J10b', 'J11a', 'J11b'],
  'cancel-no-op': ['J6a', 'J6b', 'J6c', 'J6d'],
  'no-cancel-ipc': ['J7'],
  'check-fail-keeps-found': ['J8a'],
  'no-watchdog': ['J10a', 'J10b', 'J10c', 'J11a', 'J11b', 'J11c']
}

/** 这些注入的失败集合必须严格等于 BREAK_WANT（多红一条也算反向失败）。 */
const BREAK_STRICT = [
  'no-disable-web-installer',
  'no-clean-before-download',
  'no-clean-on-fail',
  'ignore-locked-cache',
  'drop-token-arg',
  'cancel-no-op',
  'no-cancel-ipc',
  'check-fail-keeps-found',
  'no-watchdog'
]

async function main() {
  await buildUpdaterBundle()

  console.log('=== A 关闭状态（默认正式通道） ===')
  await offTests()
  console.log('\n=== B 开启预览通道 ===')
  await onTests()
  console.log('\n=== C API 失败回落 releases.atom ===')
  await atomTests()
  console.log('\n=== D 版本比较 ===')
  await versionTests()
  console.log('\n=== E setAcceptPreview 与状态机 ===')
  await setAcceptTests()
  console.log('\n=== F metadataReady ===')
  await metadataTests()
  console.log('\n=== G getUpdater 三项 + 真 GitHubProvider ===')
  await updaterFlagTests()
  console.log('\n=== H 静态（release.yml / preview.yml） ===')
  staticTests()
  console.log('\n=== I adapter 接线 ===')
  await adapterTests()
  console.log('\n=== J #284 缓存清理 / #285 取消与看门狗 ===')
  await cacheAndCancelTests()

  H.finish({ state: R, BREAK, BREAK_WANT, STRICT: BREAK_STRICT })
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})

H.onExit(() => {
  if (UPD_BUNDLE) fs.unlinkSync(UPD_BUNDLE)
})
H.onExit(() => fs.rmSync(ROOT, { recursive: true, force: true }))
H.onExit(() => Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }))
