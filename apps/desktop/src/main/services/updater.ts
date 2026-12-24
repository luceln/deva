/**
 * 检查更新（设置 → 关于 →「检查更新」）。只在用户点按钮时检查，不在后台自动检查。
 *
 * 检查：默认查 GitHub 上最新的正式版（预发布版不算），和本机版本比较；设置里打开「接收预览版更新」
 * （#155）后改查 plus 通道里**按发布时间最新**的一条 Release（预览版与正式版同属该通道，见 latestCandidate）。
 * 来源见 latestRelease / latestCandidate：先问 API，不行再读网页 / releases.atom。
 * 有新版时按安装方式分两种（见 shared/update.ts 的 UpdateMode）：
 *  - Windows 上用 exe 装的：electron-updater 读 Release 里的 latest.yml（开着「接收预览版更新」时读
 *    plus.yml——通道由 getUpdater() 按开关显式把 updater.channel 设成 'plus' / 'latest'），应用内下载
 *    （校验 sha512），点「重启并安装」后静默覆盖安装并自动重开；下好了没点，下次退出时也会装上；
 *  - Windows 便携版（zip 解压运行的）：在浏览器里打开新版 zip 的直链，用户解压替换；
 *  - 其他情形（mac 包没正式签名做不了自动安装、开发模式）：在浏览器里打开对应安装包的直链。
 *
 * 网络都走 Chromium 网络栈：查 API 用 httpFetch（同模型请求，先直连，直连不通才走系统代理）；读网页、下载
 * （net.fetch / net.request，electron-updater 内部也用 net.request）走系统代理。
 */
import { app, ipcMain, net, shell, type BrowserWindow } from 'electron'
import { autoUpdater, type AppUpdater } from 'electron-updater'
import type { UpdateMode, UpdateRelease, UpdateState, UpdateStateInput } from '../../shared/update'
import { httpFetch } from '../http'
import { getConfig, isConfigHeld, setConfigDetailed } from './config'
import { settleActiveTurns } from './chat'
import { installedByNsis, isPortable } from './portable'
import { ARTIFACT_NAME_PREFIX, DEB_INSTALL_DIR } from '../../shared/brand'

// 二开版自己的仓库（上游是 sqfcyily/deva）。三处地址必须与 electron-builder.yml 的 publish.owner 一致：
// 只改 publish 不改这里的话，应用内「检查更新」仍去查上游 Release，发现上游发新版就提示更新，
// 用户点下去装回原版——正是 DevaPlus 要避免的。
const LATEST_API = 'https://api.github.com/repos/luceln/deva/releases/latest'
/**
 * 预览通道候选（#155）：一次拿回最近 30 个 Release 的 tag / draft / 发布时间 / 文件状态
 * （额度够用：开关开时一次检查只打一次）。
 */
const RELEASES_API = 'https://api.github.com/repos/luceln/deva/releases?per_page=30'
const RELEASES = 'https://github.com/luceln/deva/releases'
/** releases.atom：API 不行（如 IP 额度用完 403）时回落读它；也是 electron-updater 的 GitHub 源选版的同一来源。 */
const RELEASES_ATOM = `${RELEASES}.atom`
/**
 * releases.atom 里每条 entry 的链接形态 `<link ... href="<RELEASES>/tag/<tag>">`（取 tag；只认这种 href，
 * 不扫 Release 正文里指向 tag 的链接）。
 */
const ATOM_TAG_HREF = new RegExp(`href="${RELEASES.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tag/([^"?#\\s]+)"`, 'g')
const TIMEOUT_MS = 15_000

interface GithubRelease {
  tag_name: string
  /** state：uploaded = 已传完；open = 还在上传 */
  assets?: { name: string; state?: string }[]
}

/** releases 列表里的一项：比单个 Release 多 draft（草稿不算候选）与发布时间（按发布先后选候选）。 */
interface GithubReleaseItem extends GithubRelease {
  draft?: boolean
  published_at?: string
  created_at?: string
}

/** 最新正式版。 */
interface LatestRelease {
  tag: string
  /** 这个文件是否已传完、可以下载。 */
  hasFile: (name: string) => Promise<boolean>
}

let getWindow: () => BrowserWindow | null = () => null
let state: UpdateState = { phase: 'idle', acceptPreview: false }
/** 状态监听器（手机端 plus_update 推送用，见 onUpdateState）；与 IPC 推送同时通知。 */
const listeners = new Set<(s: UpdateState) => void>()
/** 最近一次查到的新版；下载失败后「重试」直接用它，不用重新检查。 */
let found: { release: UpdateRelease; mode: UpdateMode; installerUrl: string | null } | null = null
/** 首次下载时才配置（也就只有 Windows exe 安装的会用到）。 */
let updater: AppUpdater | null = null
/**
 * 检查代号（#155）：每发起一次检查递增，「接收预览版更新」开关一变也递增——让在途的旧检查结果作废
 * （它按旧开关选了候选，回来时不能再把 state 覆盖掉）。
 */
let checkSeq = 0

/**
 * 「接收预览版更新」开关（#155）：读 config.json 顶层 `update.acceptPreview`，严格 `=== true` 才算开；
 * 缺省 / 不是布尔（手改坏、旧配置）都按关。只读不写，唯一写入口是 setAcceptPreview。
 */
function readAcceptPreview(): boolean {
  const u = getConfig().update
  const v =
    u && typeof u === 'object' && !Array.isArray(u) ? (u as { acceptPreview?: unknown }).acceptPreview : undefined
  return v === true
}

function setState(next: UpdateStateInput): void {
  // acceptPreview 在这里一处统一填（#155）：始终跟当前设置一致，调用方只描述 phase 相关字段
  state = { ...next, acceptPreview: readAcceptPreview() } as UpdateState
  const win = getWindow()
  if (win && !win.isDestroyed()) win.webContents.send('update:state', state)
  for (const cb of listeners) {
    try {
      cb(state)
    } catch {
      /* 单个监听方出错不影响更新状态机 */
    }
  }
}

/**
 * 开关真的变了才动 state（#155）：
 *  - 下载中 / 已下好：phase 与进度不动（正在下的还是那一版，下好了仍可重启安装），只把新开关值带进 state 并广播；
 *  - 其余 phase：旧候选是按旧通道查的、作废回 idle，在途的检查靠 checkSeq 丢弃结果。
 */
function syncAcceptPreview(next: boolean): void {
  if (state.acceptPreview === next) return
  checkSeq += 1
  if (state.phase === 'downloading' || state.phase === 'downloaded') {
    setState(state)
    return
  }
  found = null
  setState({ phase: 'idle' })
}

/** config.json 的 `update.acceptPreview` 被外部改动（手改文件 / 外部广播）后把 state 对齐过去；返回是否真的变了。 */
export function syncAcceptPreviewFromConfig(): boolean {
  const next = readAcceptPreview()
  if (state.acceptPreview === next) return false
  syncAcceptPreview(next)
  return true
}

/**
 * 切换「接收预览版更新」（#155）：唯一写入口（桌面 IPC 与手机 plus_update_act 都调它）。
 * 写 config.json 顶层 `update` 段（setConfigDetailed，顶层浅合并），成功后同步 state 并广播——setState 会
 * 发 `update:state`、通知 onUpdateState 监听方。配置导入中 / 写盘失败返回 false，state 不动。
 * 要写的值与 config 里已有的相同就不写盘（不调 setConfigDetailed，不多一次 rename）——同值连设两次幂等，
 * 只把 state 对齐到 config（外部改动后 state 可能还没跟上）。
 */
export function setAcceptPreview(v: boolean): boolean {
  if (readAcceptPreview() === v) {
    syncAcceptPreview(v)
    return true
  }
  if (isConfigHeld()) return false
  const r = setConfigDetailed({ update: { acceptPreview: v } })
  if (!r.ok) {
    console.warn(`[updater] 写「接收预览版更新」失败：${r.code ?? 'unknown'}`)
    return false
  }
  syncAcceptPreview(v)
  return true
}

/** 订阅更新状态变化（只在状态真的被 setState 改时回调）；返回取消订阅函数。 */
export function onUpdateState(cb: (s: UpdateState) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 比较 x.y.z[-pre]。x.y.z 相同时正式版比预发布版新（0.5.0 > 0.5.0-beta.1），
 * 装了预发布版的用户才能收到同号正式版的更新；都是预发布版时按后缀比较（beta.2 > beta.1）。
 */
function compareVersions(a: string, b: string): number {
  const [ca, preA = ''] = a.split(/-(.*)/)
  const [cb, preB = ''] = b.split(/-(.*)/)
  const pa = ca.split('.').map(Number)
  const pb = cb.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return Math.sign(d)
  }
  if (preA === preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  return Math.sign(preA.localeCompare(preB, 'en', { numeric: true }))
}

/**
 * 是否经 exe 安装程序装的。开发模式、便携版（zip 解压运行）都不是——这些情形交给 electron-updater
 * 会另装出一份 DevaPlus。
 */
function canAutoInstall(): boolean {
  return process.platform === 'win32' && app.isPackaged && installedByNsis()
}

/** 本机的安装方式（同一口径在检查与快照两处用，避免两处算得不一样）。 */
function installModeOf(): UpdateMode {
  return canAutoInstall() ? 'auto' : isPortable() ? 'portable' : 'manual'
}

/** 给手机端 plus_update 快照 / 增量用的只读状态：本机版本、安装方式与当前更新状态。 */
export function updateSnapshot(): { version: string; installMode: UpdateMode; state: UpdateState } {
  return { version: app.getVersion(), installMode: installModeOf(), state }
}

/**
 * Linux 的安装方式：AppImage 运行时会带上 APPIMAGE 环境变量；deb 固定装在 /opt/DevaPlus（见 electron-builder 的
 * deb 目标与 executableName）。都不是（开发模式、自己解压的 linux-unpacked）返回 null。
 * 路径写错不会崩，只会让 Linux 上的自动更新静默退化成"开浏览器下载"——故必须随 productName 一起改。
 */
function linuxPackage(): 'appimage' | 'deb' | null {
  if (!app.isPackaged) return null
  if (process.env.APPIMAGE) return 'appimage'
  if (process.execPath.startsWith(`${DEB_INSTALL_DIR}/`)) return 'deb'
  return null
}

/**
 * 本机该下载的文件名（安装包 / 便携版 zip / AppImage / deb）；没有对应文件的情形返回 null（只能打开 Release 页面）。
 * 前缀必须与 electron-builder.yml 各段 artifactName 的 ${productName} 一致，否则能查到新版却下到 404。
 */
function installerName(version: string): string | null {
  if (process.platform === 'win32')
    return isPortable() ? `${ARTIFACT_NAME_PREFIX}-${version}-portable.zip` : `${ARTIFACT_NAME_PREFIX}-${version}-setup.exe`
  if (process.platform === 'darwin') {
    // x64 版经 Rosetta 跑在 Apple 芯片上时 process.arch 也是 x64，改推原生的 arm64 包
    const arm = process.arch === 'arm64' || app.runningUnderARM64Translation
    return `${ARTIFACT_NAME_PREFIX}-${version}-${arm ? 'arm64' : 'x64'}.dmg`
  }
  // Linux：按安装方式给同类包，文件名带架构（见 electron-builder.yml 的 linux.artifactName）。
  // 注意 electron-builder 用的是各格式自己的架构名：AppImage 的 x64 叫 x86_64、deb 叫 amd64，arm64 都不变，
  // 不是 Windows/macOS 那套 x64。下载后由用户自己替换 / 安装，不做应用内自动安装。
  if (process.platform === 'linux') {
    const pkg = linuxPackage()
    if (pkg === 'deb') return `${ARTIFACT_NAME_PREFIX}-${version}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}.deb`
    if (pkg === 'appimage') {
      const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'i386' : 'x86_64'
      return `${ARTIFACT_NAME_PREFIX}-${version}-${arch}.AppImage`
    }
  }
  return null
}

/**
 * 先问 API：一次请求连文件列表一起拿到，平时又快又稳。但未登录时每个 IP 每小时只有 60 次，代理的出口 IP 多人共用，
 * 额度常被用光而返回 403（issue #39），所以 API 走 httpFetch 先直连、用自己的 IP。API 还是不行时改读网页（不占这个额度，
 * electron-updater 的 GitHub 源也这么读），不过网页的 releases/latest 有时十几秒才回、甚至 504，只作后备。
 * 两边都不行时报网页那边的错。
 */
async function latestRelease(): Promise<LatestRelease> {
  try {
    return await latestFromApi()
  } catch (e) {
    console.warn('[updater] GitHub API unavailable, falling back to the web page:', errorText(e))
    return await latestFromWeb()
  }
}

async function latestFromApi(): Promise<LatestRelease> {
  const res = await httpFetch(LATEST_API, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const data = (await res.json()) as GithubRelease
  const uploaded = new Set((data.assets ?? []).filter((a) => a.state !== 'open').map((a) => a.name))
  return { tag: data.tag_name, hasFile: async (name) => uploaded.has(name) }
}

/** 网页地址带 Accept: application/json 时跳转到最新正式版，并返回含 tag_name 的 JSON（没有文件列表）。 */
async function latestFromWeb(): Promise<LatestRelease> {
  const res = await net.fetch(`${RELEASES}/latest`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const tag = ((await res.json()) as { tag_name?: unknown }).tag_name
  if (typeof tag !== 'string' || !tag) throw new Error('GitHub: tag_name missing')
  return { tag, hasFile: (name) => assetReady(tag, name) }
}

/**
 * 该版本的 Release 里这个文件是否已传完、可以下载。只问 github.com：有文件时回 302 跳到下载服务器（不跟过去），
 * 没有或还在上传时回 404。
 */
function assetReady(tag: string, name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const req = net.request({
      method: 'HEAD',
      url: `${RELEASES}/download/${tag}/${encodeURIComponent(name)}`,
      redirect: 'manual'
    })
    const timer = setTimeout(() => {
      req.abort()
      reject(new Error('GitHub: request timed out'))
    }, TIMEOUT_MS)
    // 先到的结果为准；不调 followRedirect，请求随即取消，之后的 error 事件落到已定的 Promise 上不起作用
    const settle = (fn: () => void): void => {
      clearTimeout(timer)
      fn()
    }
    req.on('redirect', () => settle(() => resolve(true)))
    req.on('response', (res) => {
      const code = res.statusCode
      settle(() =>
        code === 404 ? resolve(false) : code < 300 ? resolve(true) : reject(new Error(`GitHub HTTP ${code}`))
      )
    })
    req.on('error', (e) => settle(() => reject(e)))
    req.end()
  })
}

/**
 * 这个 Release tag 属于哪个更新通道（#155），与 electron-updater 同口径（`semver.prerelease(tag)?.[0]`）：
 * `0.1.18-plus.6.dev.3` → `'plus'`；正式版 `0.1.18-plus.7` 的预发布首段也是 `plus`（本仓版本号都带 `-plus.N`），
 * 所以正式版与预览版同属 plus 通道；没有预发布段的 tag（如 `0.1.18`）返回 null。
 * 不像版本号的乱 tag（`v1`、`v2025.1`）也返回 null——不让它把真候选盖掉。
 */
function tagChannel(tag: string): string | null {
  const version = tag.replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+(-.+)?$/.test(version)) return null
  const dash = version.indexOf('-')
  if (dash < 0) return null
  return version.slice(dash + 1).split('.')[0] || null
}

/**
 * 预览通道的候选（#155，仅开关打开时走）：plus 通道的非 draft Release 里**按发布时间最新**的那条，
 * 与 electron-updater 同口径——allowPrerelease 时它的 GitHubProvider 读 releases.atom，按 feed 顺序
 * （发布时间倒序）取**第一条**通道名相同的 entry（GitHubProvider.js:51-82），而不是比 semver 大小。
 * 为什么不按「最高 semver」：semver 里 `0.1.18-plus.7.dev.1 > 0.1.18-plus.7`（本仓 compareVersions 也这么比），
 * 正式版晚于同号预览版发布后，check 会选 dev.k 而 eu 选正式版（或反过来），用户被反复提示有更新、点下载却
 * 抛「update metadata not found」。本仓正式版频道也是 plus，所以「开着但一个预览版都没有」时选到的自然是最新
 * 正式版，不报错。先问 API（一次拿到 tag / draft / 发布时间 / 文件状态），不行再读 releases.atom。
 */
async function latestCandidate(): Promise<LatestRelease> {
  try {
    return await candidateFromApi()
  } catch (e) {
    console.warn('[updater] GitHub API unavailable, falling back to the releases feed:', errorText(e))
    return await candidateFromWeb()
  }
}

async function candidateFromApi(): Promise<LatestRelease> {
  const res = await httpFetch(RELEASES_API, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const list = (await res.json()) as unknown
  if (!Array.isArray(list)) throw new Error('GitHub: releases is not a list')
  let best: { tag: string; at: string; uploaded: Set<string> } | null = null
  for (const rel of list as GithubReleaseItem[]) {
    if (!rel || typeof rel.tag_name !== 'string' || rel.draft === true) continue
    if (tagChannel(rel.tag_name) !== 'plus') continue
    // 按发布时间（ISO 字符串直接比大小）选最新；同一时间保留先出现的（列表本身倒序）
    const at = rel.published_at || rel.created_at || ''
    if (best && at <= best.at) continue
    const uploaded = new Set((rel.assets ?? []).filter((a) => a.state !== 'open').map((a) => a.name))
    best = { tag: rel.tag_name, at, uploaded }
  }
  if (!best) throw new Error('GitHub: no plus release')
  const { tag, uploaded } = best
  return { tag, hasFile: async (name) => uploaded.has(name) }
}

/** releases.atom 路径：按 feed 顺序（发布时间倒序）取第一条 plus 通道的 entry；atom 没有文件状态，走 HEAD 检查。 */
async function candidateFromWeb(): Promise<LatestRelease> {
  const res = await net.fetch(RELEASES_ATOM, {
    headers: { accept: 'application/atom+xml' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`)
  const xml = await res.text()
  let tag: string | null = null
  for (const m of xml.matchAll(ATOM_TAG_HREF)) {
    let t = m[1]
    try {
      t = decodeURIComponent(t)
    } catch {
      /* 不是合法百分号编码就按原样用 */
    }
    if (tagChannel(t) !== 'plus') continue
    tag = t
    break
  }
  if (!tag) throw new Error('GitHub: no plus release in feed')
  const picked = tag
  return { tag: picked, hasFile: (name) => assetReady(picked, name) }
}

/**
 * Windows 自动更新要读的更新元数据是否就绪（#155）。正式通道只看 latest.yml（原有口径）；预览通道与
 * electron-updater 的回落顺序一致：元数据文件名是 `<通道>.yml`，通道取 `updater.channel || semver.prerelease(
 * currentVersion)[0]`（GitHubProvider.js:36-38；win32 下无平台后缀，见 Provider.js:20-35、util.js:33-35），
 * 而 getUpdater() 现在把 updater.channel 显式设成 `plus` / `latest`；allowPrerelease 时 tag 的预发布首段
 * （本仓都是 plus）还会再覆盖一次通道名（GitHubProvider.js:119-121），404 才回落 latest.yml（:123-128）。
 * 所以开着时 plus.yml 或 latest.yml 任一已传完就算就绪。
 */
function metadataReady(acceptPreview: boolean, hasFile: (name: string) => Promise<boolean>): Promise<boolean> {
  if (!acceptPreview) return hasFile('latest.yml')
  return hasFile('plus.yml').then((ok) => ok || hasFile('latest.yml'))
}

/**
 * 检查更新。返回 true = 已受理（结果经 state / 监听器推送）；false = 被 phase 守卫挡下（正在检查 / 下载 / 已下好）。
 */
export async function checkUpdate(): Promise<boolean> {
  // 正在下载 / 已下好时不重查，免得把进度或「重启并安装」冲掉
  if (state.phase === 'checking' || state.phase === 'downloading' || state.phase === 'downloaded') return false
  const seq = ++checkSeq
  const acceptPreview = readAcceptPreview()
  setState({ phase: 'checking' })
  try {
    // 开关关：只查正式版（releases/latest，原路径不变）；开：plus 通道里按发布时间最新的一条（含预览版）
    const { tag, hasFile } = await (acceptPreview ? latestCandidate() : latestRelease())
    if (seq !== checkSeq) return true
    const version = tag.replace(/^v/, '')
    if (compareVersions(version, app.getVersion()) <= 0) {
      found = null
      setState({ phase: 'latest' })
      return true
    }
    const mode: UpdateMode = installModeOf()
    // 发版时常是先在网页上发布 Release、CI 几分钟后才把安装包传上来：本机要用的文件传完之前不算有新版，
    // 免得用户点了下载却下不到（Windows 自动更新还要 latest.yml；预览通道还要 plus.yml）
    const name = installerName(version)
    const ready =
      name === null ||
      (await Promise.all([hasFile(name), mode === 'auto' ? metadataReady(acceptPreview, hasFile) : true])).every(
        Boolean
      )
    if (seq !== checkSeq) return true
    if (!ready) {
      found = null
      setState({ phase: 'latest' })
      return true
    }
    const release = { version, pageUrl: `${RELEASES}/tag/${tag}` }
    const installerUrl = name ? `${RELEASES}/download/${tag}/${encodeURIComponent(name)}` : null
    found = { release, mode, installerUrl }
    setState({ phase: 'available', release, mode, file: name })
  } catch (e) {
    if (seq !== checkSeq) return true
    setState({ phase: 'error', stage: 'check', message: errorText(e) })
  }
  return true
}

function getUpdater(): AppUpdater {
  const allowPrerelease = readAcceptPreview()
  if (!updater) {
    updater = autoUpdater
    updater.autoDownload = false
    // 下好了没点「重启并安装」：下次退出时静默装上（不自动重开）
    updater.autoInstallOnAppQuit = true
    updater.on('download-progress', (p) => {
      const percent = Math.floor(p.percent)
      if (state.phase === 'downloading' && percent !== state.percent) setState({ ...state, percent })
    })
    // 出错时 electron-updater 既 reject 又 emit('error')；没人监听 'error' 会被当成未捕获异常
    updater.on('error', (e) => console.warn('[updater]', e.message))
  }
  /*
   * 每次下载前按当前开关重设通道三项（#155，同一实例上次可能是另一条通道）：
   *  - allowPrerelease：关时只升正式版；
   *  - channel 必须显式设：装了预览包的用户 app-update.yml 里烘着 publish.channel=plus，electron-updater 的
   *    GitHubProvider 通道名取 `updater.channel || options.channel`（GitHubProvider.js:36-38），不覆盖的话
   *    关开关后仍读 plus.yml，且只有 allowPrerelease 为真才 404 回落（:123-128）→ 永久 ERR_UPDATER_CHANNEL_FILE_NOT_FOUND。
   *    开时也显式设 'plus'，与 check 的 plus 通道候选对齐；不能设 null（_channel 非 null 时赋 null 抛
   *    ERR_UPDATER_INVALID_CHANNEL，AppUpdater.js:34-46）；
   *  - channel 的 setter 会顺手把 allowDowngrade 置 true（AppUpdater.js:45），要紧跟复位。
   */
  updater.allowPrerelease = allowPrerelease
  updater.channel = allowPrerelease ? 'plus' : 'latest'
  updater.allowDowngrade = false
  return updater
}

/**
 * 下载更新（仅 installMode === 'auto' 走应用内下载；其余打开浏览器下载页，同上游）。
 * 返回 true = 已受理；false = 被 phase / found 守卫挡下。
 */
export async function downloadUpdate(): Promise<boolean> {
  if (!found || state.phase === 'downloading' || state.phase === 'downloaded') return false
  const { release, mode, installerUrl } = found
  if (mode !== 'auto') {
    await shell.openExternal(installerUrl ?? release.pageUrl)
    return true
  }
  setState({ phase: 'downloading', release, percent: 0 })
  try {
    const u = getUpdater()
    // electron-updater 得先自己查一遍（读 Release 里的更新元数据：正式通道 latest.yml，预览通道 plus.yml）才能下载
    const r = await u.checkForUpdates()
    if (!r || compareVersions(r.updateInfo.version, app.getVersion()) <= 0)
      throw new Error('update metadata not found in this release')
    // 检查到点下载之间（或下载失败后过一阵点「重试」）又发了新 Release 时，eu 会按最新 feed 选到更新的版本装上，
    // 而 state 记的仍是检查时报的 release——界面显示的与实际安装的对不上。这时不下载：清掉旧候选（「重试」不再
    // 拿它），让用户重新检查更新
    if (compareVersions(r.updateInfo.version, release.version) !== 0) {
      found = null
      throw new Error(`更新源已变化（实际可用 ${r.updateInfo.version}），请重新检查更新`)
    }
    await u.downloadUpdate()
    setState({ phase: 'downloaded', release })
  } catch (e) {
    setState({ phase: 'error', stage: 'download', message: errorText(e), release })
  }
  return true
}

/**
 * 重启并安装（仅 phase === 'downloaded' 且 updater 已就绪）。
 * 返回 true = 已受理（quitAndInstall 随即执行）；false = 被 phase 守卫挡下。
 */
export async function installUpdate(): Promise<boolean> {
  if (state.phase !== 'downloaded' || !updater) return false
  // 先把进行中的回合收尾落盘：quitAndInstall 会立刻拉起安装程序，安装程序一两秒后就强杀还没退出的 DevaPlus，
  // 等不到 before-quit 里那 3 秒收尾
  await settleActiveTurns(3000)
  // 静默安装 + 装完自动重开
  updater.quitAndInstall(true, true)
  return true
}

export function registerUpdaterIpc(getWin: () => BrowserWindow | null): void {
  getWindow = getWin
  // 重启后把「接收预览版更新」（#155）从 config.json 读进 state（经 setState 统一填 acceptPreview），
  // renderer 首帧 getState 才拿得到；此时窗口还没建，不会推到渲染层
  setState({ phase: 'idle' })
  ipcMain.handle('update:get-state', (): UpdateState => state)
  ipcMain.handle('update:check', () => checkUpdate())
  ipcMain.handle('update:download', () => downloadUpdate())
  ipcMain.handle('update:install', () => installUpdate())
  ipcMain.handle('update:set-accept-preview', (_e, v: unknown): boolean =>
    typeof v === 'boolean' ? setAcceptPreview(v) : false
  )
}
