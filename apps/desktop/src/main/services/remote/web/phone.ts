import { ipcMain, type BrowserWindow } from 'electron'
import { randomBytes, randomInt } from 'node:crypto'
import { hostname } from 'node:os'
import QRCode from 'qrcode'
import { formatTicket } from '../../../../shared/remote-crypto'
import { OFFICIAL_RELAY_URL } from '../../../../shared/remote-web'
import type { PhoneDeviceView, PhoneLinkResult, PhoneLinkStatus, PhoneQrResult, PhoneState, PhoneVia } from '../../../../shared/phone'
import { isEn } from '../../../locale'
import { deleteSecretsByPrefix, readSecret, setSecret } from '../../secrets'
import { onHubChange, startChannel, stopChannel } from '../hub'
import { DEFAULT_SCOPE, addBot, deleteBot, getBot, listBots, updateBot, type BotConfig } from '../store'
import type { AdapterHost, ChannelId } from '../types'
import { PhoneAdapter, removeDevice } from './adapter'
import type { RawSink } from './conn'
import { cancelPairTickets, consumeTicket, deviceKey, failTicket, issueTicket, listDevices, ticketSecret, type PhoneDevice } from './devices'
import { createSecureGate, type SecretResult } from './secure'
import { relayPageUrl, startRelayClient, type RelayClient } from './relay'
import { syncRelayPage } from './page-sync'
import { lanAddresses, startLanServer, type LanServer } from './server'
import { hasAnyPreview, onPreviewsChanged } from '../../previews'

/**
 * 把面板上填的中转地址规范化成**存进配置的那个值**；不合法返回 `null`。
 *
 * 规则与 `relay.ts` 的 `relayWsBase` 同一套（先 `new URL`、清掉 `#` 与 `?`、去掉末尾斜杠），
 * 但**返回值是 http(s)**——存的是「用户填的那个地址」，`ws(s)://` 只在连中转时由 `relayWsBase`
 * 现推。不能直接调 `relayWsBase`：它返回 `ws://`，存下来会让面板显示 `ws://1.2.3.4`
 * （用户填的是 https），刷新一次就怀疑自己填错了。
 *
 * 清 `?` 与 `#` 是**必要的**：`relayWsBase` 连接时就把它们丢掉了，留着的话面板显示的是
 * `https://x?a=1`、实际连的是 `https://x`——「显示的」与「实际用的」成了两个值。
 */
function normalizeRelayUrl(raw: string): string | null {
  const t = raw.trim()
  if (!t) return '' // 空串 = 官方中转，合法
  let u: URL
  try {
    u = new URL(t)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  u.hash = ''
  u.search = ''
  /* 结尾斜杠去掉（`relayWsBase` 也这么收），`https://a/` 与 `https://a` 存成同一个值。 */
  const href = u.href.replace(/\/+$/, '')
  return href || null
}

/**
 * Deva 手机版的电脑端入口（单例）：「手机」面板（图标栏左下角）里的「Deva 手机版」。
 *
 * 存为一个 platform = 'web' 的机器人（hub 往它推交互卡与通知，已配对用户 = 设备），用户在面板的 + 里添加后才有，最多一个。
 *
 * 连接方式在扫码时选（对比稿 design/phone-conn.html 方案 D）：中转（地址留空 = Deva 官方中转）或局域网直连。
 * 手机网页从哪个地址打开就只走那一路，所以「走哪条路」是设备的属性（PhoneDevice.via），不是全局开关。
 * 两条通道按需运行：有手机走它、或正在显示它的二维码 / 复制的链接还没过期时才开；最后一台局域网手机移除后端口自动关闭。
 *
 * 配对：二维码 = 中转页面（或局域网地址）+ 桌面 id + 一次性配对票据，手机扫码打开即自动连接（不用输任何东西）。
 */

const WEB_PORT_DEFAULT = 17800
/** 二维码 / 链接到期后通道再开这么久：刚扫上的手机可能还在加载页面。 */
const HOLD_GRACE_MS = 30_000
/** 二维码收起后通道再留这么久才关。 */
const RELEASE_DELAY_MS = 5_000
const SECRET_KEY = (id: ChannelId, field: string): string => `remote:${id}:${field}`

interface PhoneSettings {
  relayUrl: string
  /**
   * **上一次合法的自建地址**（留存用，不是当前生效的地址）。
   *
   * `relayUrl` 空串 = 官方中转，切一趟官方再切回来用户填的长地址就没了。这个字段单独存一份，
   * 切回自建时预填。**切官方（`relayUrl` 置空）时不动它**，只有在填了非空地址时才更新。
   *
   * ⚠️ **只用于预填输入框，不参与「当前用哪个中转」的判定**：二维码 / 复制链接（`pairLink`）
   * 与桌面连接（`openRelay`）都只读 `relayUrl`。让它参与取址就会长出「界面没保存也能出真码」
   * 的隐藏通路，界面显示与实际连接随之分叉（2026-12-11 那次「切走 tab 回来变回官方」就是它）。
   */
  lastSelfRelayUrl: string
  port: number
  deskId: string
  /** 扫码默认选的方式（上次选的）。 */
  lastVia: PhoneVia
}

function settingsOf(bot: BotConfig): PhoneSettings {
  const s = bot.settings
  const legacyRelay = s.relay && typeof s.relay === 'object' ? (s.relay as Record<string, unknown>) : null
  // 旧版：mode = official / custom / relay / lan（二选一）；更早的「手机网页」开了中转的算自建中转。
  const relayUrl =
    s.mode === 'official'
      ? ''
      : typeof s.relayUrl === 'string'
        ? s.relayUrl
        : legacyRelay?.enabled === true && typeof legacyRelay.url === 'string'
          ? legacyRelay.url
          : ''
  return {
    relayUrl,
    /*
     * 存量数据没有这个字段：此时**用当前生效的 `relayUrl` 兜底** —— 自建态下它就是用户上次填的地址，
     * 不兜底等于升级后所有人都要重填一遍。官方态 `relayUrl` 是空串，兜底也自然是空串。
     */
    lastSelfRelayUrl: typeof s.lastSelfRelayUrl === 'string' ? s.lastSelfRelayUrl : relayUrl,
    port: typeof s.port === 'number' && s.port >= 1024 && s.port <= 65535 ? Math.floor(s.port) : WEB_PORT_DEFAULT,
    deskId: typeof s.deskId === 'string' && s.deskId ? s.deskId : randomBytes(8).toString('hex'),
    lastVia: s.lastVia === 'lan' || s.lastVia === 'relay' ? s.lastVia : s.mode === 'lan' ? 'lan' : 'relay'
  }
}

/** 设备走哪条路（旧数据迁移时已补上，缺省按中转）。 */
function viaOf(d: PhoneDevice): PhoneVia {
  return d.via === 'lan' ? 'lan' : 'relay'
}

/**
 * 这台电脑的「Deva 手机版」：默认没有，用户在「手机」面板的 + 里添加后才有，最多一个。
 * 历史上多建的手机网页一并清掉（只留最早那个），旧版设置顺手规范化。
 */
function phoneBot(): BotConfig | null {
  const webs = listBots()
    .filter((b) => b.platform === 'web')
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const extra of webs.slice(1)) deleteBot(extra.id)
  const cur = webs[0]
  if (!cur) return null
  const s = settingsOf(cur)
  const old = cur.settings
  const legacy = 'mode' in old || 'relay' in old || 'lan' in old || 'tokens' in old
  if (
    legacy ||
    old.relayUrl !== s.relayUrl ||
    old.lastSelfRelayUrl !== s.lastSelfRelayUrl ||
    old.port !== s.port ||
    old.deskId !== s.deskId ||
    old.lastVia !== s.lastVia
  ) {
    // 旧版只运行一种连接方式：已连接的手机都走它，补上 via。
    const oldVia: PhoneVia = old.mode === 'lan' ? 'lan' : 'relay'
    updateBot(cur.id, (b) => ({
      ...b,
      scope: DEFAULT_SCOPE,
      settings: { ...s },
      users: b.users.map((u) => ((u as PhoneDevice).via ? u : ({ ...u, via: oldVia } as PhoneDevice)))
    }))
    return getBot(cur.id) ?? cur
  }
  return cur
}

/** 添加（已有就返回已有的）：建好即启用，面板上直接出二维码。 */
function addPhoneBot(): BotConfig {
  const cur = phoneBot()
  if (cur) return cur
  const bot: BotConfig = {
    id: `bot_${Date.now().toString(36)}_${randomInt(0, 36 ** 4).toString(36)}`,
    platform: 'web',
    name: isEn() ? 'Deva Mobile' : 'Deva 手机版',
    enabled: true,
    createdAt: Date.now(),
    replyMode: 'final',
    scope: DEFAULT_SCOPE,
    users: [],
    bindings: {},
    settings: { ...settingsOf({ settings: {} } as BotConfig) }
  }
  addBot(bot)
  return bot
}

// ───────── 运行时 ─────────

const OFF: PhoneLinkStatus = { state: 'off' }

/** 正在运行的手机通道（启用时才有）：中转、局域网两条通道按需启停。 */
class PhoneChannel extends PhoneAdapter {
  links: Record<PhoneVia, PhoneLinkStatus> = { relay: OFF, lan: OFF }
  private hub: AdapterHost | null = null
  private gate: RawSink | null = null
  private relay: RelayClient | null = null
  /** 每开一次中转加一：旧客户端关掉后（或同步回调早于赋值时）的状态回调据此认出来。 */
  private relayGen = 0
  private lan: LanServer | null = null
  private closed = false
  /**
   * 有已登记的预览（#138 阶段 1）：预览地址 /preview/... 走内网 server，PC localUrl 与手机 lanUrl 都指向它，
   * 所以哪怕只经中转配对、没有任何局域网设备，也得把内网 server 起来（只在这一条满足时才起，不常开）。
   */
  private previewWanted = false
  /** 预览登记通知的退订句柄（stop 时退订，避免旧通道被换掉后还响应通知）。 */
  private offPreviews: (() => void) | null = null
  /** 扫码（qr）/ 复制的链接（link）要求通道开到什么时候。 */
  private holds: Record<PhoneVia, { qr: number; link: number }> = { relay: { qr: 0, link: 0 }, lan: { qr: 0, link: 0 } }
  private holdTimer: ReturnType<typeof setTimeout> | null = null
  /** 启停一律串行，免得两次调整交错。 */
  private queue: Promise<void> = Promise.resolve()

  constructor(
    id: ChannelId,
    private settings: PhoneSettings,
    private onStatus: () => void,
    onDevicesChanged: () => void,
    onPaired: (did: string) => void
  ) {
    super(id, { deskId: settings.deskId, onDevicesChanged, onPaired })
  }

  async start(host: AdapterHost): Promise<void> {
    await super.start(host)
    this.hub = host
    this.closed = false
    this.previewWanted = hasAnyPreview()
    this.offPreviews = onPreviewsChanged(() => {
      this.previewWanted = hasAnyPreview()
      void this.sync()
    })
    const id = this.id
    this.gate = createSecureGate({
      sink: this,
      lookup: async (auth): Promise<SecretResult> => {
        if (auth.kind === 'resume') {
          const key = await deviceKey(id, auth.id)
          return key ? { secret: key } : { error: '这台手机已在电脑上被移除，请在电脑上重新扫码。', removed: true }
        }
        const secret = ticketSecret(auth.id, auth.kind)
        if (secret) return { secret }
        return {
          error:
            auth.kind === 'pair'
              ? '二维码已失效（每个二维码只能用一次，2 分钟后自动换新）。请在电脑上扫描最新的二维码。'
              : '安装凭证已过期，请在电脑上重新扫码。'
        }
      },
      onProven: (auth) => {
        if (auth.kind !== 'resume') consumeTicket(auth.id)
      },
      onFailed: (auth) => {
        if (auth.kind !== 'resume') failTicket(auth.id)
      }
    })
    this.report()
    await this.sync()
  }

  async stop(): Promise<void> {
    this.closed = true
    this.offPreviews?.()
    this.offPreviews = null
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
    await this.queue
    this.relayGen++
    this.relay?.close()
    this.relay = null
    const lan = this.lan
    this.lan = null
    await super.stop()
    if (lan) await lan.close()
  }

  /** 设备增删（扫码配对、移除、手机自己断开）：顺带按设备启停通道。 */
  protected override devicesChanged(): void {
    super.devicesChanged()
    void this.sync()
  }

  /** 扫码 / 复制链接：让这条通道开到票据过期之后。扫码换了方式时，另一条不再为扫码开着。 */
  hold(via: PhoneVia, kind: 'qr' | 'link', until: number): Promise<void> {
    if (kind === 'qr') {
      this.holds.relay.qr = 0
      this.holds.lan.qr = 0
      this.holds[via].qr = until + HOLD_GRACE_MS
    } else this.holds[via].link = Math.max(this.holds[via].link, until + HOLD_GRACE_MS)
    return this.sync()
  }

  /**
   * 二维码收起：通道不再为扫码开着（复制出去的链接照旧）。留几秒再关：
   * 「再连一台」、切回这个页面等马上又要出码的情况不必重连一遍。
   */
  releaseQr(): Promise<void> {
    const soon = Date.now() + RELEASE_DELAY_MS
    this.holds.relay.qr = Math.min(this.holds.relay.qr, soon)
    this.holds.lan.qr = Math.min(this.holds.lan.qr, soon)
    return this.sync()
  }

  /** 重试：只重启出错的通道。 */
  retry(): Promise<void> {
    return this.serial(async () => {
      if (this.links.relay.state === 'error') await this.closeLink('relay')
      if (this.links.lan.state === 'error') await this.closeLink('lan')
      await this.reconcile()
    })
  }

  /** 按「有没有手机在用 / 是否在扫码」启停两条通道。 */
  sync(): Promise<void> {
    return this.serial(() => this.reconcile())
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(fn).catch((e) => console.warn('[remote/web] 手机通道调整失败：', (e as Error)?.message ?? e))
    return this.queue
  }

  private wanted(via: PhoneVia): boolean {
    const now = Date.now()
    const h = this.holds[via]
    return (
      h.qr > now ||
      h.link > now ||
      (via === 'lan' && this.previewWanted) ||
      listDevices(this.id).some((d) => viaOf(d) === via)
    )
  }

  private async reconcile(): Promise<void> {
    if (this.closed || !this.gate) return
    for (const via of ['relay', 'lan'] as const) {
      const running = via === 'relay' ? !!this.relay : !!this.lan
      if (!this.wanted(via)) {
        if (running || this.links[via].state !== 'off') await this.closeLink(via)
      } else if (!running && this.links[via].state !== 'error') {
        // 出错的（端口被占用、密钥库不可用）不自动反复重试，等用户点重试或改设置。
        await (via === 'relay' ? this.openRelay() : this.openLan())
      }
    }
    this.scheduleHoldExpiry()
  }

  private async openRelay(): Promise<void> {
    /*
     * 取址与铸二维码（`pairLink` 的 `base`）**必须是同一套：只认 `relayUrl`**，空串 = 官方。
     *
     * 这里曾经也带 `lastSelfRelayUrl` 兜底，两边看起来「一致」，但一致的方向是错的：
     * 只要 `relayUrl` 为空，桌面就连到上次填过的自建中转，而面板按 `relayUrl` 推导显示「官方中转」——
     * 界面显示 A、实际连 B。删掉兜底之后两边都只认 `relayUrl`，「显示的」与「实际连的」是同一个值，
     * 不需要再额外透出一个 `effectiveRelayUrl` 之类的第二真相源。
     */
    const url = this.settings.relayUrl || OFFICIAL_RELAY_URL
    if (!url) return this.setLink('relay', 'error', '还没有可用的中转地址，请填写自己部署的中转地址，或改用局域网连接。')
    const key = await deskKey(this.id)
    if (!key) return this.setLink('relay', 'error', '系统密钥存储不可用，无法安全保存中转密钥。')
    if (this.closed || !this.gate) return
    this.setLink('relay', 'connecting')
    const gen = ++this.relayGen
    this.relay = startRelayClient({
      url,
      deskId: this.settings.deskId,
      key,
      sink: this.gate,
      onState: (state, error) => {
        if (gen === this.relayGen) this.setLink('relay', state, state === 'error' ? error : undefined)
        /*
         * 连上自建中转后顺手把自带的手机页同步上去（#157）：官方中转（relayUrl 为空）不推——那是别人的服务。
         * 不阻塞连接、不弹 UI；同一中转推成功过一次后 syncRelayPage 自己会跳过，失败只记日志、下次重连再试。
         */
        if (state === 'on' && gen === this.relayGen && this.settings.relayUrl) {
          void syncRelayPage({ relayUrl: this.settings.relayUrl, deskId: this.settings.deskId, key }).catch((e) =>
            console.warn(`[relay-page] 同步手机页失败：${(e as Error)?.message ?? e}`)
          )
        }
      }
    })
  }

  private async openLan(): Promise<void> {
    if (!this.gate) return
    this.setLink('lan', 'connecting')
    try {
      this.lan = await startLanServer(this.settings.port, this.gate)
      this.setLink('lan', 'on')
    } catch (e) {
      this.setLink('lan', 'error', (e as Error)?.message ?? String(e))
    }
  }

  private async closeLink(via: PhoneVia): Promise<void> {
    if (via === 'relay') {
      const relay = this.relay
      this.relay = null
      this.relayGen++
      relay?.close()
    } else {
      const lan = this.lan
      this.lan = null
      if (lan) await lan.close()
    }
    this.setLink(via, 'off')
  }

  /** 扫码 / 链接的保留期到了就再调整一次（通道可能该关了）。 */
  private scheduleHoldExpiry(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
    const now = Date.now()
    const next = Math.min(
      ...(['relay', 'lan'] as const).flatMap((v) => [this.holds[v].qr, this.holds[v].link]).filter((t) => t > now),
      Infinity
    )
    if (next !== Infinity) this.holdTimer = setTimeout(() => void this.sync(), next - now + 50)
  }

  private setLink(via: PhoneVia, state: PhoneLinkStatus['state'], error?: string): void {
    this.links = { ...this.links, [via]: { state, error } }
    this.report()
    this.onStatus()
  }

  /** 报给 hub 的总状态：有通道出错算出错，有通道在连算连接中。 */
  private report(): void {
    const ls = [this.links.relay, this.links.lan]
    const err = ls.find((l) => l.state === 'error')
    this.hub?.onState(err ? 'error' : ls.some((l) => l.state === 'connecting') ? 'connecting' : 'connected', err?.error)
  }
}

/** 中转用的桌面密钥（首次用时生成）：中转据此认定桌面 id 归这台电脑。 */
async function deskKey(id: ChannelId): Promise<string | null> {
  const k = SECRET_KEY(id, 'deskKey')
  const read = await readSecret(k)
  // 只有 `ok` 才算拿到既有密钥；`absent` / `unreadable` / `store-unreadable` 都往下走去新建。
  //
  // `unreadable` 时新建覆盖旧密文是刻意的：这把密钥只在本机用于本地加解密自己产生的数据，
  // 不像服务商 API 密钥那样有价值，解不开就没有别的办法恢复；而 `store-unreadable` 时
  // `setSecret` 会自己失败并返回 ok:false，这里返回 null 让上层报错，不会静默造出一把假密钥。
  if (read.kind === 'ok') return read.value
  const key = randomBytes(32).toString('base64url')
  return (await setSecret(k, key)).ok ? key : null
}

let channel: PhoneChannel | null = null

// ───────── IPC ─────────

export function registerPhoneIpc(getWindow: () => BrowserWindow | null): void {
  const send = (ch: string, payload: unknown): void => {
    const w = getWindow()
    if (w && !w.isDestroyed()) w.webContents.send(ch, payload)
  }
  const push = (): void => send('phone:changed', publicState())
  onHubChange(push)

  const launch = async (): Promise<void> => {
    const bot = phoneBot()
    if (channel) await stopChannel(channel.id)
    channel = null
    if (!bot || !bot.enabled) return push()
    const ch = new PhoneChannel(bot.id, settingsOf(bot), push, push, (did) => {
      const d = listDevices(bot.id).find((x) => x.id === did)
      send('phone:paired', { id: did, name: d?.name ?? '' })
    })
    channel = ch
    await startChannel(ch)
    push()
  }

  ipcMain.handle('phone:get-state', () => publicState())

  ipcMain.handle('phone:add', async (): Promise<PhoneState> => {
    addPhoneBot()
    await launch()
    return publicState()
  })

  // 删除：断开并移除所有已连接的手机（设备密钥、推送密钥、中转密钥一并清掉），之后要重新添加并扫码。
  ipcMain.handle('phone:remove', async (): Promise<PhoneState> => {
    const bot = phoneBot()
    if (bot) {
      cancelPairTickets(true)
      if (channel) await stopChannel(channel.id)
      channel = null
      await deleteSecretsByPrefix(SECRET_KEY(bot.id, ''))
      deleteBot(bot.id)
    }
    push()
    return publicState()
  })

  ipcMain.handle('phone:set-enabled', async (_e, enabled: unknown): Promise<PhoneState> => {
    const bot = phoneBot()
    if (!bot) return publicState()
    updateBot(bot.id, (b) => ({ ...b, enabled: enabled === true }))
    if (enabled !== true) cancelPairTickets(true)
    await launch()
    return publicState()
  })

  ipcMain.handle('phone:retry', async (): Promise<{ ok: true }> => {
    await channel?.retry()
    return { ok: true }
  })

  /** 带一次性配对票据的网页地址（二维码与「复制链接」共用）：按所选方式给中转页面或局域网地址。 */
  const pairLink = async (kind: 'pair' | 'link', viaArg: unknown): Promise<PhoneLinkResult> => {
    const bot = phoneBot()
    if (!bot || !bot.enabled || !channel) return { ok: false, error: '请先启用 Deva 手机版。' }
    const via: PhoneVia = viaArg === 'lan' ? 'lan' : 'relay'
    const s = settingsOf(bot)
    let base: string | null
    if (via === 'lan') {
      const ip = lanAddresses()[0]
      base = ip ? `http://${ip}:${s.port}/` : null
      if (!base) return { ok: false, error: '没有找到可用的局域网地址，请检查网络连接。' }
    } else {
      /*
       * 取址**只认 `relayUrl`**（空串 = 官方中转），不许拿 `lastSelfRelayUrl` 兜底。
       *
       * 曾经在这里加过一档 `relayUrl || lastSelfRelayUrl || 官方`，为的是让「框里预填、还没点保存」
       * 也能出码。后果是出现一条隐藏通路：**界面没保存也能出真码**——码里编自建地址、手机真的连上，
       * 而 `relayUrl` 仍是空串，面板按 `relayUrl` 推导就显示成「官方中转」（用户 2026-12-11 反馈
       * 「我是自己中转连接成功的，切走 tab 回来又变回官方」）。`phone:link`（复制链接）同样走这里，
       * 于是连「复制链接」也能绕过保存。
       *
       * 现在只有一条真相：`relayUrl` 是「当前在用的中转」，空 = 官方。写它的地方**只有**
       * `phone:set-relay`（点保存 / 切到自建时当场保存）。`lastSelfRelayUrl` 只用于预填输入框，
       * 不参与取址——否则「码里是 A、界面显示 B」这类分叉一定会再长出来。
       */
      base = relayPageUrl(s.relayUrl || OFFICIAL_RELAY_URL)
      if (!base) return { ok: false, error: '中转地址无效。' }
    }
    // 记下这次选的方式：下次扫码默认还用它。
    if (s.lastVia !== via) updateBot(bot.id, (b) => ({ ...b, settings: { ...b.settings, lastVia: via } }))
    const t = issueTicket(kind)
    await channel.hold(via, kind === 'pair' ? 'qr' : 'link', t.expiresAt)
    const q = new URLSearchParams({ d: s.deskId, p: formatTicket(t.id, t.secret), n: hostname().slice(0, 40) })
    return { ok: true, url: `${base}#${q.toString()}`, expiresAt: t.expiresAt }
  }

  ipcMain.handle('phone:qr', async (_e, via: unknown): Promise<PhoneQrResult> => {
    const r = await pairLink('pair', via)
    if (!r.ok) return r
    return { ...r, qr: await QRCode.toDataURL(r.url, { margin: 1, width: 440, errorCorrectionLevel: 'M' }) }
  })

  // 不方便扫码时：复制一次性链接（发到手机上点开，或在别的设备的浏览器里打开），10 分钟内有效、只能用一次。
  ipcMain.handle('phone:link', (_e, via: unknown): Promise<PhoneLinkResult> => pairLink('link', via))

  ipcMain.handle('phone:qr-cancel', async (): Promise<{ ok: true }> => {
    cancelPairTickets()
    await channel?.releaseQr()
    return { ok: true }
  })

  ipcMain.handle('phone:remove-device', async (_e, did: unknown): Promise<{ ok: true }> => {
    const bot = phoneBot()
    if (typeof did === 'string' && bot) {
      channel?.dropDevice(did)
      await removeDevice(bot.id, did)
      await channel?.sync()
      push()
    }
    return { ok: true }
  })

  /**
   * 批量移除已连接的手机（**保留「Deva 手机版」本身**，不删配置、不删中转密钥）。
   *
   * ## 为什么是 IPC 而不是让前端循环调单台
   *
   * 前端循环 = N 次 IPC 往返 + N 次 `phone:changed` 推送；中途失败没有回滚点，用户会看到
   * 列表删了一半、说不清还剩什么。这里一次清完，只推一次最终状态。
   *
   * ## `opts.via`
   *
   * 省略 = 全清；传 `'relay'` / `'lan'` 只清**走那条路连过的**设备。换中转地址 / 方式只会废掉
   * 中转那条链路，局域网手机不该跟着被误伤——前端那条路径会传 `{ via: 'relay' }`。
   *
   * 清理动作用的是单台那条现成路径（`dropDevice` 给手机发 `removed` 并断连，`removeDevice` 删白名单、
   * 绑定与设备密钥），只是把「循环」搬到主进程里。`sync()` 只调一次：清完后按「还有没有设备在用」
   * 重新裁决两条通道的启停，旧的中转通道会自己关掉。
   */
  ipcMain.handle('phone:remove-devices', async (_e, opts: unknown): Promise<PhoneState> => {
    const bot = phoneBot()
    if (!bot) return publicState()
    const raw = opts && typeof opts === 'object' ? (opts as { via?: unknown }).via : undefined
    const via: PhoneVia | null = raw === 'relay' || raw === 'lan' ? raw : null
    const targets = listDevices(bot.id).filter((d) => !via || viaOf(d) === via)
    for (const d of targets) {
      channel?.dropDevice(d.id)
      await removeDevice(bot.id, d.id)
    }
    await channel?.sync()
    push()
    return publicState()
  })

  /**
   * 改中转地址（空串 = 回到官方中转）。
   *
   * ## 校验必须在主进程
   *
   * 渲染层的校验只是「填的时候就提示」，不能当唯一防线：面板是 `contextBridge` 后面的一层
   * HTML，任何一处漏判（或 IPC 被直接调）都会把 `ftp://x` 写进配置，之后连中转时才失败，
   * 而且失败点离用户的操作很远。
   *
   * 抛错而不是返回 `{ ok:false }`：这条契约是「成功给新状态、失败抛」，渲染层 `catch` 到的
   * `message` 就是给人看的那句话（`contextBridge` 会把 Error 的 message 透过去）。
   *
   * ## 为什么改完必须重建 channel
   *
   * `PhoneChannel` 在构造时把 `settingsOf(bot)` **快照**进去了（`relay` 与 `server` 都用那份），
   * 只改配置不重建 = 界面显示新地址、实际还连着旧中转。走 `launch()` 是现成的那条路：
   * 它 `stopChannel` 旧通道 → 按最新 settings `new PhoneChannel(...)` → `startChannel`。
   */
  ipcMain.handle('phone:set-relay', async (_e, relayUrl: unknown): Promise<PhoneState> => {
    const bot = phoneBot()
    if (!bot) throw new Error('还没有添加「Deva 手机版」，无法设置中转地址')
    if (typeof relayUrl !== 'string') throw new Error('中转地址无效，应形如 https://1.2.3.4')
    const next = normalizeRelayUrl(relayUrl)
    if (next === null) throw new Error('中转地址无效，应形如 https://1.2.3.4')
    if (next !== settingsOf(bot).relayUrl) {
      /*
       * 写 settings 时以 `settingsOf(bot)` 为底，而不是 `...bot.settings`：后者的旧字段
       * （`mode` / `relay` / `lan` / `tokens`）会被 `settingsOf` 优先认，写进去的 `relayUrl`
       * 反倒被 `mode: 'official'` 折算成空串——用户填了地址、界面仍显示官方。
       * `settingsOf` 的返回值就是「归一后的 settings」，用它当底天然没有旧字段。
       *
       * 两个地址字段的分工：`relayUrl` = 当前生效的；`lastSelfRelayUrl` = 上次填过的自建地址
       * （用于切回自建时预填）。**切官方（`next === ''`）只把 `relayUrl` 清空，`lastSelfRelayUrl`
       * 原样留着** —— 这正是「切走一趟再切回来不用重填」的根据；填了非空地址才顺手更新它。
       */
      const base = settingsOf(bot)
      const settings = { ...base, relayUrl: next, lastSelfRelayUrl: next || base.lastSelfRelayUrl }
      updateBot(bot.id, (b) => ({ ...b, settings }))
      /*
       * 旧配对链接一并作废：`devices.ts` 的 `cancelPairTickets(true)` 就是这个语义
       * （「改中转地址或端口：链接也一并作废」）。换地址后旧链接指向旧中转，留着必然扫不上，
       * 让它在扫码时才失败不如当场作废。
       */
      cancelPairTickets(true)
      /* 重建通道：新地址此刻起生效（旧通道里是旧 settings 的快照）。 */
      await launch()
    }
    push()
    return publicState()
  })

  // 启动时：添加过且启用着就连上。
  void launch().catch((e) => console.warn('[remote/web] 手机访问启动失败：', (e as Error)?.message ?? e))
}

/** 「手机」面板上的状态（没添加时 added = false，其余为默认值）。 */
export function publicState(): PhoneState {
  const bot = phoneBot()
  const s = settingsOf(bot ?? ({ settings: {} } as BotConfig))
  /*
   * 中转地址在界面上可改（`phone:set-relay`）。给的是**落到配置里、真正被用的那一个**
   * （`settingsOf()` 已把旧版 `mode` / `relay` 一并折算进来），不是面板自己存的副本——
   * 否则「显示的」与「实际连的」会分叉。
   */
  const base = { lastVia: s.lastVia, relayUrl: s.relayUrl, lastSelfRelayUrl: s.lastSelfRelayUrl }
  if (!bot) return { added: false, enabled: false, ...base, links: { relay: OFF, lan: OFF }, devices: [] }
  const online = channel?.onlineDevices() ?? new Set<string>()
  const devices: PhoneDeviceView[] = listDevices(bot.id)
    .map((d: PhoneDevice) => ({
      id: d.id,
      name: d.name || '手机',
      kind: d.kind,
      via: viaOf(d),
      pairedAt: d.pairedAt,
      lastSeen: d.lastSeen,
      online: online.has(d.id),
      push: !!d.push
    }))
    .sort((a, b) => b.pairedAt - a.pairedAt)
  return {
    added: true,
    enabled: bot.enabled,
    ...base,
    links: bot.enabled && channel ? { ...channel.links } : { relay: OFF, lan: OFF },
    devices
  }
}
