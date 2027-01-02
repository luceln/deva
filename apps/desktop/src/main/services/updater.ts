/**
 * 检查更新（设置 → 关于 →「检查更新」）。只在用户点按钮时检查，不在后台自动检查。
 *
 * 检查：默认查 GitHub 上最新的正式版（预发布版不算），和本机版本比较；设置里打开「接收预览版更新」
 * （#155）后改查 plus 通道里**按发布时间最新**的一条 Release（预览版与正式版同属该通道，见 latestCandidate）。
 * 来源见 latestRelease / latestCandidate：先问 API，不行再读网页 / releases.atom。
 * 更新的源先走 feed（`update-sources.ts` 的 probeFeedSources）：用户填的前缀（`update.mirrorUrl`）与预置自建
 * feed（PRESET_FEED）并发探测 yml，读到合法版本号且不高于本机 → 直接收口为已是最新（不打 GitHub）；
 * 有更高版本 → 在给出该版本的源里测速选最快；全部失败才回落上面的 GitHub 检查（留空 = 只用预置 feed）。
 * GitHub 候选版本拿到后，打开 `update.usePresetProxies` 时的公共代理、以及没解析成 feed 目录的自定义前缀
 * （如 `https://wget.la`）参与代理测速，都不通就用 GitHub 直连 feed。
 * 有新版时按安装方式分两种（见 shared/update.ts 的 UpdateMode）：
 *  - Windows 上用 exe 装的：electron-updater 读 Release 里的 latest.yml（预览包是 plus.yml）——feed 指向
 *    候选那个 Release 的下载目录（generic），通道由 getUpdater() 按候选的版本形状设成 'plus' / 'latest'，
 *    应用内下载（校验 sha512），点「重启并安装」后静默覆盖安装并自动重开；下好了没点，下次退出时也会装上；
 *    候选来自镜像时 feed 设成 generic（镜像目录），下载抛错再切回 GitHub 上该候选的 Release 目录重试一次；
 *  - Windows 便携版（zip 解压运行的）：在浏览器里打开新版 zip 的直链，用户解压替换；
 *  - 其他情形（mac 包没正式签名做不了自动安装、开发模式）：在浏览器里打开对应安装包的直链。
 *
 * 网络都走 Chromium 网络栈：查 API 用 httpFetch（同模型请求，先直连，直连不通才走系统代理）；读网页、下载
 * （net.fetch / net.request，electron-updater 内部也用 net.request）走系统代理。
 */
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain, net, shell, type BrowserWindow } from 'electron'
import { autoUpdater, CancellationToken, type AppUpdater } from 'electron-updater'
import {
  RELEASES_URL,
  type UpdateMode,
  type UpdateRelease,
  type UpdateSourcesReport,
  type UpdateState,
  type UpdateStateInput
} from '../../shared/update'
import { httpFetch } from '../http'
import { getConfig, isConfigHeld, setConfigDetailed } from './config'
import { isEn } from '../locale'
import { settleActiveTurns } from './chat'
import { installedByNsis, isPortable } from './portable'
import { APP_DISPLAY_NAME, ARTIFACT_NAME_PREFIX, DEB_INSTALL_DIR } from '../../shared/brand'
import {
  compareVersions,
  getSourcesReport,
  isFeedFailed,
  markFeedFailed,
  markFeedGood,
  normalizeSourcePrefix,
  PRESET_FEED,
  PRESET_GITHUB_PROXIES,
  probeFeedSources,
  probeProxySources,
  type GenericFeed,
  type UpdateChannel
} from './update-sources'

// 二开版自己的仓库（上游是 sqfcyily/deva）。这里的 API 两个地址必须与 electron-builder.yml
// 的 publish.owner 一致：只改 publish 不改这里的话，应用内「检查更新」仍去查上游 Release，发现上游发新版
// 就提示更新，用户点下去装回原版——正是 DevaPlus 要避免的。仓库根地址只定义一份在 shared/update.ts 的
// RELEASES_URL（update-sources.ts 的代理 feed 路径与渲染层 mock 都从它派生），这里的 RELEASES 与
// RELEASES_ATOM / ATOM_TAG_HREF 都由它来。
const LATEST_API = 'https://api.github.com/repos/luceln/deva/releases/latest'
/**
 * 预览通道候选（#155）：一次拿回最近 30 个 Release 的 tag / draft / 发布时间 / 文件状态
 * （额度够用：开关开时一次检查只打一次）。
 */
const RELEASES_API = 'https://api.github.com/repos/luceln/deva/releases?per_page=30'
const RELEASES = RELEASES_URL
/** releases.atom：API 不行（如 IP 额度用完 403）时回落读它；也是 electron-updater 的 GitHub 源选版的同一来源。 */
const RELEASES_ATOM = `${RELEASES}.atom`
/**
 * releases.atom 里每条 entry 的链接形态 `<link ... href="<RELEASES>/tag/<tag>">`（取 tag；只认这种 href，
 * 不扫 Release 正文里指向 tag 的链接）。
 */
const ATOM_TAG_HREF = new RegExp(`href="${RELEASES.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tag/([^"?#\\s]+)"`, 'g')
const TIMEOUT_MS = 15_000
/**
 * 更新源（#158/#277）：配置里没有默认值，用户可在 config.json 的 `update.mirrorUrl` 填「前缀」，比如
 * `https://120.46.60.188` 或旧的 `https://120.46.60.188/update`（对应 ECS 上 nginx 的 /var/www/deva-update
 * 静态目录，CI 把 latest.yml / plus.yml / 安装包 / blockmap / notes/<版本>.md 同步上去）；留空则用预置
 * 自建 feed（PRESET_FEED，见 update-sources.ts）。前缀解析、测速与缓存都在 update-sources.ts，这里只负责接线。
 */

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

/**
 * 候选的下载源（#158/#277）：每条都是 generic（目录型 feed，读目录下的 `<通道>.yml`），由 update-sources.ts
 * 的 GenericFeed 描述。不再用 provider: 'github'——它的 GitHubProvider 是读 releases.atom 自己挑 tag，而 atom 把
 * GitHub 上标成 Latest 的正式版排第一条、并不是严格的发布时间倒序（2026-12-30 实测：v0.1.19-plus.1 排在 dev.2 /
 * dev.1 前面），它的 tag 预发布首段也是 plus，于是开着预览开关时 eu 挑到的正是同版本的正式版 → 读 latest.yml
 * 拿到一样的版本号 → 「update metadata not found in this release」。指到候选目录就只可能读到候选自己的元数据。
 * found.feeds 是有序候选列表：首个失败（网络类错误）依次换下一个，最后一条始终是 GitHub 直连 release 目录。
 */
let getWindow: () => BrowserWindow | null = () => null
let state: UpdateState = { phase: 'idle', acceptPreview: false }
/** 状态监听器（手机端 plus_update 推送用，见 onUpdateState）；与 IPC 推送同时通知。 */
const listeners = new Set<(s: UpdateState) => void>()
/** 最近一次查到的新版；下载失败后「重试」直接用它，不用重新检查。 */
let found: { release: UpdateRelease; mode: UpdateMode; installerUrl: string | null; feeds: GenericFeed[] } | null =
  null
/** 首次下载时才配置（也就只有 Windows exe 安装的会用到）。 */
let updater: AppUpdater | null = null
/**
 * 检查代号（#155）：每发起一次检查递增，「接收预览版更新」开关一变也递增——让在途的旧检查结果作废
 * （它按旧开关选了候选，回来时不能再把 state 覆盖掉）。
 */
let checkSeq = 0

/**
 * 在途的更新下载（#285）：cancelUpdate（桌面 IPC `update:cancel` / 手机端 plus_update_act 的 cancel）与
 * 空闲看门狗都靠它拿 CancellationToken。reason 记录这次取消是谁发起的：'user' = 用户取消（状态已回 idle，
 * 不报错）；'idle' = 看门狗判定长时间没有进度（按下载超时报错）。
 */
let activeDownload: { token: CancellationToken; reason: 'user' | 'idle' | null } | null = null
/** 上一次 downloadUpdate 还没收尾完（取消后正在中止在途请求 / 清临时文件）：新的一次先等它结束再开（#285）。 */
let downloadInFlight: Promise<void> | null = null
/** 下载空闲看门狗的计时器（#285）。 */
let downloadIdleTimer: ReturnType<typeof setTimeout> | null = null
/** 最近一次收到下载进度事件的时刻（看门狗据此算空闲了多久）。 */
let downloadProgressAt = 0
/**
 * 下载空闲看门狗阈值（#285）：连续这么久没有任何下载进度就取消这次下载并按失败报错。
 * 60 秒：electron-updater 的 download-progress 按收到的每块数据发（DownloadProgressTransform），
 * 正常下载哪怕很慢也在持续出块、不断刷新计时；和流式对话的空闲阈值（providers/sse.ts 的 STREAM_IDLE_MS）
 * 同一口径。真的僵死的半开连接（socket 不报错也不再吐数据）才会 60 秒一个字节都没有。
 */
export const DOWNLOAD_IDLE_MS = 60_000
/** electron-updater 在 pending 里记「已下好」信息的文件名（DownloadedUpdateHelper.getUpdateInfoFile）。 */
const UPDATE_INFO_FILE = 'update-info.json'
/** electron-updater 的临时下载件名（createTempUpdateFile：`temp-<安装包>` 或 `0-temp-…` / `1-temp-…`）。 */
const PENDING_TEMP_RE = /^(?:\d+-)?temp-/i
/** 删文件时算「被占用」的错误码：Windows 上文件还被句柄 / 别的进程占着就是这几个（#284）。 */
const LOCKED_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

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

/** config.json 顶层 `update` 段现在的原始内容（写回时先摊开它，别把同段的其它键冲掉）。 */
function updateSection(): Record<string, unknown> {
  const u = getConfig().update
  return u && typeof u === 'object' && !Array.isArray(u) ? { ...(u as Record<string, unknown>) } : {}
}

/**
 * 「启用预置公共 GitHub 代理」开关（#277）：读 config.json 顶层 `update.usePresetProxies`，严格 `=== true`
 * 才算开；缺省 / 不是布尔都按关（公共可改 yml 与 exe，安装包没有代码签名，必须用户显式开启）。
 */
function readUsePresetProxies(): boolean {
  return updateSection().usePresetProxies === true
}

/** 设置页读「预置公共代理」开关当前值（缺省 false）。 */
export function getPresetProxies(): boolean {
  return readUsePresetProxies()
}

/**
 * 切「启用预置公共 GitHub 代理」：写 config.json 的 `update.usePresetProxies`（摊开同段其它键）。
 * 与当前值相同短路返回 true（不写盘）；配置导入中 / 写盘失败返回 false。
 */
export function setPresetProxies(v: boolean): boolean {
  if (readUsePresetProxies() === v) return true
  if (isConfigHeld()) return false
  const r = setConfigDetailed({ update: { ...updateSection(), usePresetProxies: v } })
  if (!r.ok) {
    console.warn(`[updater] 写「预置公共代理」开关失败：${r.code ?? 'unknown'}`)
    return false
  }
  return true
}

/** 当前生效的更新源前缀；空串 = 没配（只用预置 feed）。 */
function readMirrorUrl(): string {
  return normalizeSourcePrefix(updateSection().mirrorUrl) ?? ''
}

/** 设置页读的当前更新源前缀（空串 = 没配）。 */
export function getMirrorUrl(): string {
  return readMirrorUrl()
}

/**
 * 设置更新源前缀（#158/#277）：写 config.json 的 `update.mirrorUrl`（`setConfigDetailed`，同段其它键保留）。
 * 值非法（不是 http(s) URL，且不是用来清空的空串）返回 false 且不写盘；配置导入中 / 写盘失败返回 false；
 * 与当前值相同短路返回 true（不写盘）。不带协议的前缀补 `https://` 后写入。
 */
export function setMirrorUrl(v: string): boolean {
  const next = normalizeSourcePrefix(v)
  if (next === null) return false
  if (readMirrorUrl() === next) return true
  if (isConfigHeld()) return false
  const update = updateSection()
  if (next) update.mirrorUrl = next
  else delete update.mirrorUrl
  const r = setConfigDetailed({ update })
  if (!r.ok) {
    console.warn(`[updater] 写更新镜像地址失败：${r.code ?? 'unknown'}`)
    return false
  }
  return true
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
  // 摊开同段的其它键（如 #158 的 mirrorUrl）：setConfigDetailed 顶层是替换语义，只写 acceptPreview 会把它们冲掉
  const r = setConfigDetailed({ update: { ...updateSection(), acceptPreview: v } })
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

/** #284：更新缓存里的临时下载件清不掉（被占用）时的提示。 */
function cacheLockedMessage(): string {
  return isEn()
    ? `The update cache is in use. Quit ${APP_DISPLAY_NAME} completely, reopen it, and try again.`
    : `更新缓存被占用，请完全退出 ${APP_DISPLAY_NAME} 后重开再试`
}

/** #285：下载长时间没有任何进度（看门狗判定僵死）时的提示。 */
function downloadStalledMessage(): string {
  return isEn()
    ? 'The update download stalled (no progress for a long time) and was stopped. Try again.'
    : '下载长时间没有进度，已中断，请重试'
}

/**
 * electron-updater 自己放待安装文件的缓存目录（`<缓存根>/<updaterCacheDirName>/pending`，Windows 上是
 * `%LOCALAPPDATA%\devaplus-updater\pending`）：沿用它内部的 getOrCreateDownloadHelper 拿，目录名以打包时
 * 写进 app-update.yml 的 updaterCacheDirName 为准，不在这里另抄一套目录规则（#284）。
 * 拿不到（开发模式没有 app-update.yml、测试桩没这个方法）返回 null，清理跳过。
 */
async function getPendingDir(u: AppUpdater): Promise<string | null> {
  const h = u as unknown as { getOrCreateDownloadHelper?: () => Promise<{ cacheDirForPendingUpdate: string }> }
  if (typeof h.getOrCreateDownloadHelper !== 'function') return null
  try {
    const helper = await h.getOrCreateDownloadHelper()
    return helper.cacheDirForPendingUpdate || null
  } catch (e) {
    console.warn('[updater] 取更新缓存目录失败，跳过清理：', errorText(e))
    return null
  }
}

/** update-info.json 是否已过期：读不出来、没写 fileName、或它记的那个安装包已经不在了。 */
function updateInfoStale(dir: string): boolean {
  try {
    const info = JSON.parse(readFileSync(join(dir, UPDATE_INFO_FILE), 'utf8')) as { fileName?: unknown } | null
    if (typeof info?.fileName !== 'string' || !info.fileName) return true
    return !existsSync(join(dir, info.fileName))
  } catch {
    return true
  }
}

/**
 * #284：清理更新缓存里残留的东西——electron-updater 没下完的临时文件（断流 / 失败 / 取消后留下的）以及
 * 过期的 update-info.json（它记的安装包已经不在了）。尽力而为：删不掉不抛，只记日志；
 * 只有「临时文件删不掉且是占用类错误（EPERM / EBUSY / EACCES）」才返回 locked=true——调用方据此直接报
 * 「更新缓存被占用」，不再进 electron-updater 去撞同一个锁死的 temp（createTempUpdateFile 三次 unlink 失败后
 * 会固定复用 `2-temp-…`，重试恒 EPERM）。
 */
async function cleanPendingUpdateFiles(u: AppUpdater, when: string): Promise<{ locked: boolean }> {
  const dir = await getPendingDir(u)
  if (!dir) return { locked: false }
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    // 目录还不存在（没下过 / 已清空）→ 没什么可清
    return { locked: false }
  }
  let locked = false
  for (const name of names) {
    if (!PENDING_TEMP_RE.test(name)) continue
    try {
      unlinkSync(join(dir, name))
      console.warn(`[updater] 清掉残留的临时下载文件（${when}）：${name}`)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? ''
      if (code === 'ENOENT') continue
      if (LOCKED_CODES.has(code)) locked = true
      console.warn(`[updater] 清理临时下载文件失败（${when}）：${name}（${code || errorText(e)}）`)
    }
  }
  if (names.includes(UPDATE_INFO_FILE) && updateInfoStale(dir)) {
    try {
      unlinkSync(join(dir, UPDATE_INFO_FILE))
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? ''
      if (code !== 'ENOENT') console.warn(`[updater] 清理过期 update-info.json 失败（${when}）：${code || errorText(e)}`)
    }
  }
  return { locked }
}

/** 布置下载空闲看门狗（#285）：到点没收到过任何进度事件就判定僵死，取消这次下载（见 DOWNLOAD_IDLE_MS）。 */
function armDownloadWatchdog(): void {
  disarmDownloadWatchdog()
  if (!activeDownload) return
  downloadProgressAt = Date.now()
  const tick = (): void => {
    downloadIdleTimer = null
    const a = activeDownload
    if (!a || a.reason !== null) return
    const idle = Date.now() - downloadProgressAt
    if (idle >= DOWNLOAD_IDLE_MS) {
      a.reason = 'idle'
      a.token.cancel()
      return
    }
    downloadIdleTimer = setTimeout(tick, DOWNLOAD_IDLE_MS - idle)
  }
  downloadIdleTimer = setTimeout(tick, DOWNLOAD_IDLE_MS)
}

function disarmDownloadWatchdog(): void {
  if (downloadIdleTimer !== null) {
    clearTimeout(downloadIdleTimer)
    downloadIdleTimer = null
  }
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

/** 候选版本是不是预览包（`<x.y.z>-plus.<N>.dev.<k>`）：决定它那个 Release 里是 plus.yml 还是 latest.yml。 */
function isPreviewBuild(version: string): boolean {
  return /\.dev\.\d+$/.test(version)
}

/**
 * 候选版本的 Release 里 yml 文件名（eu 的 channel）：预览包 plus.yml、正式版 latest.yml，与「接收预览版更新」
 * 开关无关（那是缓存键与报告的通道，见 GenericFeed.cacheChannel）。
 */
function ymlChannelOf(version: string): UpdateChannel {
  return isPreviewBuild(version) ? 'plus' : 'latest'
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
 * 预览通道的候选（#155，仅开关打开时走）：plus 通道的非 draft Release 里**按发布时间最新**的那条。
 * 为什么不按「最高 semver」：semver 里 `0.1.18-plus.7.dev.1 > 0.1.18-plus.7`（本仓 compareVersions 也这么比），
 * 正式版晚于同号预览版发布后，按 max 选会把正式版漏掉 / 错配。为什么不照 electron-updater 读 releases.atom：
 * atom 的条目顺序不是发布时间的倒序——GitHub 把标成 Latest 的正式版排第一条（2026-12-30 实测 v0.1.19-plus.1
 * 在 dev.2 前面），而它的 tag 预发布首段同样是 plus，交给 eu 自己挑会选到同版本的正式版。所以候选按 API 的
 * published_at 选（失败回落 atom 时按 feed 顺序），下载时再把 feed 指到候选自己那个 Release 目录（见
 * GenericFeed / getUpdater），eu 读到的 yml 就是候选的。本仓正式版频道也是 plus，所以「开着但一个预览版都没有」
 * 时选到的自然是最新正式版，不报错。先问 API（一次拿到 tag / draft / 发布时间 / 文件状态），不行再读 releases.atom。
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
 * `checkUpdate` 的 phase 守卫（#190 单一来源）：正在检查 / 下载 / 已下好时不重查，免得把进度或「重启并安装」冲掉。
 * 导出给 `remote/web/update.ts` 先判能否受理（不能回 busy，能就先回执再后台执行）。
 */
export function canCheckUpdate(): boolean {
  return state.phase !== 'checking' && state.phase !== 'downloading' && state.phase !== 'downloaded'
}

/**
 * `downloadUpdate` 的 found / phase 守卫（#190 单一来源）：没查到候选、或正在下载 / 已下好时不受理。
 */
export function canDownloadUpdate(): boolean {
  return found !== null && state.phase !== 'downloading' && state.phase !== 'downloaded'
}

/**
 * GitHub 候选的直连 feed：候选那个 Release 的下载目录（generic，不再用 provider: 'github'）。
 * `channel` 是 eu 读的 yml 通道（按候选版本形状，见 ymlChannelOf）；`cacheChannel` 是缓存键与报告用的通道
 * （按「接收预览版更新」开关，与 update-sources.ts 的 getSourcesReport 同一口径）。
 */
function githubDirectFeed(version: string, channel: UpdateChannel, cacheChannel: UpdateChannel): GenericFeed {
  return {
    url: `${RELEASES}/download/v${version}`,
    prefix: RELEASES_URL,
    channel,
    cacheChannel,
    sourceKind: 'github',
    proxy: false
  }
}

/**
 * 检查更新。返回 true = 已受理（结果经 state / 监听器推送）；false = 被 phase 守卫挡下（正在检查 / 下载 / 已下好）。
 */
export async function checkUpdate(): Promise<boolean> {
  // 正在下载 / 已下好时不重查，免得把进度或「重启并安装」冲掉
  if (!canCheckUpdate()) return false
  const seq = ++checkSeq
  const acceptPreview = readAcceptPreview()
  const mirrorUrl = readMirrorUrl()
  const usePresetProxies = readUsePresetProxies()
  setState({ phase: 'checking' })
  try {
    const mode: UpdateMode = installModeOf()
    const channel: UpdateChannel = acceptPreview ? 'plus' : 'latest'
    // 先探 feed（#158/#277）：用户填的前缀（留空时只探预置自建 feed）并发判活 yml；全部不可用才回落 GitHub
    const outcome = await probeFeedSources({ prefix: mirrorUrl, channel, currentVersion: app.getVersion() })
    if (seq !== checkSeq) return true
    // feed 读通了、本机已是最新（或更新）→ 直接收口，不打 GitHub（见 probeFeedSources 注释）
    if (outcome.kind === 'latest') {
      found = null
      setState({ phase: 'latest' })
      return true
    }
    if (outcome.kind === 'found') {
      const tag = `v${outcome.version}`
      const name = installerName(outcome.version)
      const release: UpdateRelease = {
        version: outcome.version,
        pageUrl: `${RELEASES}/tag/${tag}`,
        notes: outcome.notes
      }
      found = {
        release,
        mode,
        // feed 只托管 Windows 安装包（CI 的 mirror job 只传 setup.exe），便携版 / mac / linux 的直链仍走 GitHub
        installerUrl: name ? `${RELEASES}/download/${tag}/${encodeURIComponent(name)}` : null,
        feeds: [...outcome.feeds, githubDirectFeed(outcome.version, ymlChannelOf(outcome.version), channel)]
      }
      setState({ phase: 'available', release, mode, file: name })
      return true
    }
    console.warn('[updater] 更新源 feed 不可用，回落 GitHub 检查')
    // 开关关：只查正式版（releases/latest，原路径不变）；开：plus 通道里按发布时间最新的一条（含预览版）
    const { tag, hasFile } = await (acceptPreview ? latestCandidate() : latestRelease())
    if (seq !== checkSeq) return true
    const version = tag.replace(/^v/, '')
    if (compareVersions(version, app.getVersion()) <= 0) {
      found = null
      setState({ phase: 'latest' })
      return true
    }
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
    // eu 读的 yml 通道名按候选版本形状定（预览包 plus / 正式版 latest）；缓存键与报告用 `channel`
    // （按「接收预览版更新」开关）——两件事分开：开着预览开关但候选是正式版时，缓存要落在报告读得到的那一档
    const ghChannel: UpdateChannel = ymlChannelOf(version)
    /*
     * GitHub 侧候选源（#277）：只有拿到候选版本号之后才算得出来。
     *  - 预置公共 GitHub 代理：`update.usePresetProxies` 打开才参与；
     *  - 用户填的前缀：走到这里说明上面 feed 探测没拿到任何 yml（拿到了就已经收口了），所以它不是自建 feed
     *    目录，按 GitHub 代理前缀一起试（`https://wget.la` 这类）；预置自建 feed 自己是 feed 目录，不参与。
     * 都不通就只剩 GitHub 直连 feed（恒在 feeds 末位）。
     */
    const proxyPrefixes: string[] = []
    if (mirrorUrl && mirrorUrl !== PRESET_FEED) proxyPrefixes.push(mirrorUrl)
    if (usePresetProxies) proxyPrefixes.push(...PRESET_GITHUB_PROXIES)
    let feeds: GenericFeed[] = []
    if (proxyPrefixes.length) {
      feeds = await probeProxySources({
        version,
        channel: ghChannel,
        cacheChannel: channel,
        prefixes: proxyPrefixes
      })
      if (seq !== checkSeq) return true
    }
    feeds.push(githubDirectFeed(version, ghChannel, channel))
    const release: UpdateRelease = { version, pageUrl: `${RELEASES}/tag/${tag}` }
    found = {
      release,
      mode,
      installerUrl: name ? `${RELEASES}/download/${tag}/${encodeURIComponent(name)}` : null,
      feeds
    }
    setState({ phase: 'available', release, mode, file: name })
  } catch (e) {
    if (seq !== checkSeq) return true
    // #285：检查失败就把旧候选作废（与 error/check 不带 release 同口径）：界面此时只给「重新检查」，
    // 留着旧 found 会让 downloadUpdate / 手机端 download 仍以为有候选可下（守卫放行却下的是没核实过的旧版）。
    found = null
    setState({ phase: 'error', stage: 'check', message: errorText(e) })
  }
  return true
}

function getUpdater(feed: GenericFeed): AppUpdater {
  const allowPrerelease = readAcceptPreview()
  if (!updater) {
    updater = autoUpdater
    updater.autoDownload = false
    // #284：不让 electron-updater 在下载失败 / 不支持时改走 web installer（会弹系统浏览器让人手装、
    // 也不经过安装包的 sha512 校验）；本应用只用下好的完整安装包。
    updater.disableWebInstaller = true
    // 下好了没点「重启并安装」：下次退出时静默装上（不自动重开）
    updater.autoInstallOnAppQuit = true
    updater.on('download-progress', (p) => {
      // #285：有进度就刷新空闲看门狗（看门狗按距上次进度的时长算，见 DOWNLOAD_IDLE_MS）
      downloadProgressAt = Date.now()
      const percent = Math.floor(p.percent)
      if (state.phase === 'downloading' && percent !== state.percent) setState({ ...state, percent })
    })
    // 出错时 electron-updater 既 reject 又 emit('error')；没人监听 'error' 会被当成未捕获异常
    updater.on('error', (e) => console.warn('[updater]', e.message))
  }
  /*
   * 每次下载前按本次候选重设通道三项（#155，同一实例上次可能是另一条通道）：
   *  - allowPrerelease：关时只升正式版；
   *  - channel 必须显式设：装了预览包的用户 app-update.yml 里烘着 publish.channel=plus，electron-updater 的
   *    provider 通道名取 `updater.channel || options.channel`（GenericProvider.js:11-14，GitHubProvider.js:36-38），
   *    不覆盖的话关开关后仍读 plus.yml → 永久 ERR_UPDATER_CHANNEL_FILE_NOT_FOUND。这里按「本次候选那个 Release 里
   *    实际有哪个 yml」设：候选来自镜像按开关（镜像目录里开时读 plus.yml、关时读 latest.yml）；候选来自 GitHub
   *   按版本形状（预览包只产 plus.yml，正式版只产 latest.yml）——generic 的 GenericProvider 不做 404 回落，
   *    设错文件名直接 404。不能设 null（_channel 非 null 时赋 null 抛 ERR_UPDATER_INVALID_CHANNEL，AppUpdater.js:34-46）；
   *  - channel 的 setter 会顺手把 allowDowngrade 置 true（AppUpdater.js:45），要紧跟复位。
   */
  updater.allowPrerelease = allowPrerelease
  updater.channel = feed.channel
  updater.allowDowngrade = false
  /*
   * feed 每次按本次候选显式设成 generic（#158 起的做法）：镜像指向镜像目录，GitHub 候选指向它自己的
   * `releases/download/v<version>`。setFeedURL 只替换 provider 与 clientPromise（AppUpdater.js:195-207）；探针实测
   * setFeedURL 不会清 updateInfoAndProvider（上次 check 留下的），但 checkForUpdates 每次都重新走
   * getUpdateInfoAndProvider → clientPromise → 新 provider，所以切 feed 后再 check 读的就是新 feed 的 yml。
   */
  const feedUrl = feed.url
  if (feed.sourceKind === 'github') {
    updater.setFeedURL({ provider: 'generic', url: feedUrl })
  } else if (feed.proxy) {
    // 代理 feed 经 GitHub CDN 多 range 会回 501，必须显式关掉（见 update-sources.ts 的 GenericFeed）
    updater.setFeedURL({ provider: 'generic', url: feedUrl, useMultipleRangeRequest: false })
  } else {
    // 自建 feed（nginx 实测 206 multipart）保持 true
    updater.setFeedURL({ provider: 'generic', url: feedUrl, useMultipleRangeRequest: true })
  }
  return updater
}

/**
 * 让 eu 按 release 读一遍 feed 的元数据并核对版本（#158 抽出来给镜像 / GitHub 两条路共用）。
 * electron-updater 得先自己查一遍（读 Release 里的更新元数据：正式通道 latest.yml，预览通道 plus.yml）才能下载。
 */
async function prepareDownload(u: AppUpdater, release: UpdateRelease): Promise<void> {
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
}

/**
 * 下载出错要不要换下一个源：只对网络类错误换源；404 / 校验失败不换（那说明这个源的内容本身不对，
 * 换出去只会把问题掩盖掉）。沿用 Navide updater-mirror-feed 那套错误特征；`5xx` 也认（包含错误正文
 * 只写了状态码的形态，如 electron-updater 的 HttpError: 502 / 网关返回的 502）。
 */
function isNetworkDownloadError(e: unknown): boolean {
  const msg = errorText(e)
  return /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|net::ERR_|timeout|HttpError:\s*5\d\d|429|(?:^|\s)5\d\d(?:\s|$)/i.test(
    msg
  )
}

/**
 * 取消正在进行的更新下载（#285；桌面 IPC `update:cancel` 与手机端 plus_update_act 的 `cancel` 共用）。
 * 返回 true = 已受理（状态立刻回 idle）；false = 当前没在下载。
 * 取消不是错误：状态在这里先推回 idle（界面马上回到「检查更新」），在途的 downloadOnce 看到 token 已取消后
 * 只做收尾（清临时文件），不会再把状态覆盖成 error。
 */
export function cancelUpdate(): boolean {
  const a = activeDownload
  if (state.phase !== 'downloading' || !a || a.reason !== null || a.token.cancelled) return false
  a.reason = 'user'
  a.token.cancel()
  setState({ phase: 'idle' })
  return true
}

/**
 * 下载更新（仅 installMode === 'auto' 走应用内下载；其余打开浏览器下载页，同上游）。
 * 返回 true = 已受理；false = 被 phase / found 守卫挡下。
 */
export async function downloadUpdate(): Promise<boolean> {
  // `!found` 落在 canDownloadUpdate() 里（单一来源），这里再写一遍只是给 TS 收窄类型
  if (!canDownloadUpdate() || !found) return false
  // #285：上一次下载刚被取消、还在收尾（中止在途请求 / 清临时文件）时先等它结束——否则 eu 的 downloadUpdate
  // 会把还在进行的旧 downloadPromise 原样返回，新的一次会跟着吃 CancellationError。
  if (downloadInFlight) await downloadInFlight
  // 等待期间状态可能变了（又有人点了下载 / 开关切了把候选清了）：重新过一遍守卫
  if (!canDownloadUpdate() || !found) return false
  const { release, mode, installerUrl, feeds } = found
  if (mode !== 'auto') {
    await shell.openExternal(installerUrl ?? release.pageUrl)
    return true
  }
  const run = downloadOnce(release, feeds)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  downloadInFlight = settled
  try {
    return await run
  } finally {
    if (downloadInFlight === settled) downloadInFlight = null
  }
}

/**
 * 一次应用内下载（downloadUpdate 的实体）：带 CancellationToken（#285 取消 / 看门狗）、
 * 下载前 / 失败后 / 取消后清 pending 缓存（#284）。
 */
async function downloadOnce(release: UpdateRelease, feeds: GenericFeed[]): Promise<boolean> {
  setState({ phase: 'downloading', release, percent: 0 })
  // found.feeds 是有序候选：第一个失败（仅网络类错误）换下一个，最后一条是 GitHub 直连 feed。
  // 本次会话失败的源跳过；全都被标过时按原顺序把全集再试一遍（总得发请求，不能一次都不试就报没有源）
  const pending = feeds.filter((f) => !isFeedFailed(f))
  const list = pending.length ? pending : feeds
  const token = new CancellationToken()
  let cur: AppUpdater | null = null
  activeDownload = { token, reason: null }
  armDownloadWatchdog()
  try {
    let lastErr: unknown = null
    for (const feed of list) {
      // #285：已取消（用户取消 / 看门狗判超时）就不再试下一个源
      if (token.cancelled) break
      try {
        const u = getUpdater(feed)
        cur = u
        await prepareDownload(u, release)
        // #284：真正下载前先清掉缓存里残留的临时下载件（上一次断流 / 失败 / 取消留下的）；清不掉（被占用）
        // 就直接报错，不再进 electron-updater 的 createTempUpdateFile 去撞同一个锁死的 temp（它三次 unlink
        // 失败后会固定复用 `2-temp-…`，重试恒 EPERM）。
        const pre = await cleanPendingUpdateFiles(u, '下载前')
        if (pre.locked) {
          setState({ phase: 'error', stage: 'download', message: cacheLockedMessage(), ...(found ? { release } : {}) })
          return true
        }
        await u.downloadUpdate(token)
        markFeedGood(feed)
        lastErr = null
        break
      } catch (e) {
        lastErr = e
        // #285：取消不是错误，不换源重试（收尾在下面的 token.cancelled 分支）
        if (token.cancelled) break
        // 版本已变（prepareDownload 清掉了 found）：不换源重试（同旧行为）；404 / 校验失败也不换
        if (found === null) throw e
        if (!isNetworkDownloadError(e)) throw e
        console.warn('[updater] 更新源下载失败，切下一个源重试：', errorText(e))
        markFeedFailed(feed)
      }
    }
    if (!token.cancelled) {
      if (lastErr) throw lastErr
      setState({ phase: 'downloaded', release })
      return true
    }
    // #285：取消 / 超时收尾——builder-util-runtime 补丁已让断流时先关写流，这里把这次没下完的临时件清掉
    const reason = activeDownload?.reason ?? 'user'
    if (cur) await cleanPendingUpdateFiles(cur, reason === 'idle' ? '下载超时后' : '取消下载后')
    if (reason === 'idle') {
      // 看门狗判僵死：按下载失败报错（用户取消不报错，状态已由 cancelUpdate 回 idle）
      setState({
        phase: 'error',
        stage: 'download',
        message: downloadStalledMessage(),
        ...(found ? { release } : {})
      })
    }
    return true
  } catch (e) {
    // #284：失败后同样清一次残留（这次 / 上次留下的临时件），让下一次「重试」不再撞同一个锁死文件；删不掉只记日志
    if (cur) await cleanPendingUpdateFiles(cur, '下载失败后')
    setState(
      // 候选已被清（prepareDownload 发现更新源已变、found = null）：error 状态不再带旧候选——
      // 界面正是靠「error/download 有没有 release」区分「重试=重发下载」与「重试=重新检查」（mobile-plus /
      // 桌面 UpdateSection）。带着旧候选的话重试仍发 downloadUpdate，被 canDownloadUpdate 的 found 守卫挡掉：
      // 手机端回「当前更新状态不能执行这个操作」，桌面端点了没反应（2026-12-30 用户遇到的就是这条）。
      { phase: 'error', stage: 'download', message: errorText(e), ...(found ? { release } : {}) }
    )
  } finally {
    disarmDownloadWatchdog()
    if (activeDownload?.token === token) activeDownload = null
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
  // #285：取消正在进行的下载（状态回 idle，见 cancelUpdate）
  ipcMain.handle('update:cancel', (): boolean => cancelUpdate())
  ipcMain.handle('update:install', () => installUpdate())
  ipcMain.handle('update:set-accept-preview', (_e, v: unknown): boolean =>
    typeof v === 'boolean' ? setAcceptPreview(v) : false
  )
  // 更新源前缀（#158/#277）：不进 UpdateState（避免动手机端协议），单独通道读写 config.json 的 update.mirrorUrl
  ipcMain.handle('update:get-mirror', (): string => getMirrorUrl())
  ipcMain.handle('update:set-mirror', (_e, v: unknown): boolean => (typeof v === 'string' ? setMirrorUrl(v) : false))
  // 预置公共 GitHub 代理开关（#277）：默认关，用户显式打开才参与测速
  ipcMain.handle('update:get-preset-proxies', (): boolean => getPresetProxies())
  ipcMain.handle('update:set-preset-proxies', (_e, v: unknown): boolean =>
    typeof v === 'boolean' ? setPresetProxies(v) : false
  )
  // 当前候选源与缓存里的最近测速结果（只读缓存，不发网络请求）
  ipcMain.handle(
    'update:get-sources',
    (): UpdateSourcesReport =>
      getSourcesReport({
        mirrorUrl: readMirrorUrl(),
        usePresetProxies: readUsePresetProxies(),
        channel: readAcceptPreview() ? 'plus' : 'latest'
      })
  )
}
