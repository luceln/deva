/**
 * 电脑端「手机」面板里「Deva 手机版」⇄ 主进程（services/remote/web/phone.ts）的数据形状。
 */

/**
 * 手机走哪条路连到这台电脑：relay = 经中转（地址留空 = Deva 官方中转）；lan = 局域网直连（不经过任何服务器）。
 * 扫码时选定（对比稿 design/phone-conn.html 方案 D）：手机网页从哪个地址打开就只走那一路，之后不会变。
 */
export type PhoneVia = 'relay' | 'lan'

/** 一条通道的运行状态：off = 没有手机在用、也没在扫码，不运行。 */
export interface PhoneLinkStatus {
  state: 'off' | 'connecting' | 'on' | 'error'
  error?: string
}

export interface PhoneDeviceView {
  id: string
  name: string
  /** standalone = 主屏幕应用；browser = 浏览器标签页。 */
  kind?: 'browser' | 'standalone'
  via: PhoneVia
  pairedAt: number
  lastSeen?: number
  online: boolean
  /** 开了推送通知。 */
  push: boolean
}

export interface PhoneState {
  /** 添加过「Deva 手机版」（默认没有，最多一个）。 */
  added: boolean
  enabled: boolean
  /** 扫码默认选的方式（上次选的）。 */
  lastVia: PhoneVia
  /**
   * 当前中转地址：空串 = 走官方中转；非空 = 自建（形如 `https://1.2.3.4`，无末尾斜杠）。
   *
   * 界面上可改（`phone:set-relay`）。**空串与「没设置」是同一件事**，都表示官方中转——
   * 所以这里用空串而不是 `undefined`，界面不必判两种「没填」。
   */
  relayUrl: string
  /**
   * **上一次合法的自建地址**（不是当前生效的地址——当前生效的仍是 `relayUrl`）。
   *
   * 只用于「切回自建中转」时预填输入框：`relayUrl` 在官方态是空串，切走一趟就没了，
   * 而用户填的地址通常很长、记不住。切官方时**不清它**，`setRelay(非空)` 时顺手更新。
   *
   * ⚠️ **它不参与「当前用哪个中转」的判定**：二维码 / 复制链接 / 实际连接一律只认 `relayUrl`。
   * 别拿它兜底出码或连接——那会造出「界面显示官方、实际连着自建」的分叉。
   */
  lastSelfRelayUrl: string
  /** 两条通道各自的状态：有手机在用、或正在显示它的二维码时才运行。 */
  links: Record<PhoneVia, PhoneLinkStatus>
  devices: PhoneDeviceView[]
}

export type PhoneQrResult = { ok: true; url: string; qr: string; expiresAt: number } | { ok: false; error: string }

/** 「复制链接」：一次性链接（10 分钟内有效，不随二维码刷新作废）。 */
export type PhoneLinkResult = { ok: true; url: string; expiresAt: number } | { ok: false; error: string }

/** 有新手机扫码连上（面板上的二维码据此原地变成「已连接」）。 */
export interface PhonePairedEvent {
  id: string
  name: string
}
