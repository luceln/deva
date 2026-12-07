/**
 * 「Deva 手机版」里的**自建中转服务器**配置区：中转方式 + 服务器地址（真写配置）+ 搭建指引。
 *
 * ## 为什么需要它
 *
 * 「手机版走官方中转还是自建中转」现在只能改 `~/.deva-plus/config.json` 里
 * `remote.bots[platform=web].settings.relayUrl`，而且**必须先退出程序**再改。用户自己搭了一台云服务器
 * 当中转（https + 公网地址），每次换地址都被逼着退程序手改文件。这一块把这件事搬到界面上。
 *
 * ## 通用性（用户点名的两句）
 *
 * 「你这个是按我们自己服务器写的是吧？能不能做通用的」「我们发了三个端，linux、mac、win 客户端，
 * 云服务器的系统也不一样」。三处硬绑已解开：
 *
 * 1. **地址自动替换**：`<你的服务器公网IP>` 不是死占位符。用户在地址框填 `https://1.2.3.4` 或
 *    `https://relay.example.com`，下面每段命令里的地址自动换成解析出的 hostname（剥协议 / 路径 / 端口，
 *    保留域名或 IP）。框空着就还是醒目占位，不会变空白。
 * 2. **服务器发行版**：**不做 tab**（维护两套整篇指引必漂）。主线 Ubuntu 22.04/24.04，CentOS / Rocky /
 *    EulerOS 的差异在对应命令行内注明（`# CentOS / Rocky / EulerOS: …`）。防火墙两套都写——那里的差异
 *    不是一条命令能概括，且最易失败。
 * 3. **本地客户端三平台**：只影响一条 `ssh` 命令，在「① 连上服务器」下加一句注解即可（Windows 10/11
 *    自带 ssh，PowerShell 里粘贴；macOS / Linux 用终端）。**不做三平台切换器，也不写三套步骤。**
 *
 * ## 结构：第 0 步 + 四段式
 *
 * 首屏不展开任何折叠，只放「前置条件三条 + 服务器地址框 + 第 0 步状态检查」，让「我现在到底还差什么」
 * 一眼可见。之后每一步固定四段：标题 → 一句说明（≤25 字，不讲原理）→ 命令块 → **✅ 看到这个就算成功**
 * （常显，机器可判定的输出）→ **⚠️ 没成功？**（折叠，2–3 条 症状→修法）。
 *
 * 判据一律取「能机器判定的输出」：装 Node 看 `node -v`、部署看 `systemctl is-active`、**放行端口要看
 * 手机 4G 打开 `http://<IP>` 能出页面**（服务器自己 `curl` 只证明本机，是最常见的假成功）。
 *
 * ## 几条硬约束（有出处，别改回去）
 *
 * - **申请证书不幂等**：Let's Encrypt 对同一标识符 7 天内最多签 5 张，官方点名「反复重装排障」是主因
 *   （https://letsencrypt.org/docs/rate-limits/）。这一步必须写明「重跑会跳过、`--force` 才重签、
 *   排错用 `--staging` 试跑」。
 * - **配置写盘**：本指引改的整份文件（nginx 站点）用「先备份 + 覆盖式 heredoc」写，不用 `>>` 追加。
 *   `relay.env` 例外：它是程序生成、含未知变量，覆盖会丢变量，所以用 `sed` 就地改 + `grep` 守卫补行
 *   （幂等，等价于「缺则补」）。
 * - **重载用 `nginx -t && systemctl reload`**，不用 `restart`（reload 不中断、语法错自动回滚）。
 * - **命令块不带 `$` 前缀、不混预期输出**（否则复制下来会报错），预期输出只写在 ✅ 判据行。
 * - **不为 Win/mac/Linux 做切换器**，也不把三平台命令堆成一坨。
 *
 * ## 本轮的边界（原型）
 *
 * 不接 IPC、不写配置：`mode` / `url` / 邮箱是本地 `useState`，保存只弹一句假成功。命令与占位符
 * **不进 i18n**（只翻说明文字）。
 *
 * ## 类名为什么是 `.bots-card`
 *
 * 这个区块长在「Deva 手机版」详情里，那个面板每张卡都是 `.bots-card`（`padding: 14px 16px`、
 * `margin-bottom: 12px`）。`.cf-set` 是设置/备份面板的表单行体系，密度差一档。所以照本面板写法：
 * 一件事一张 `.bots-card`，卡片自带下边距，连底部安全警告的间隔也由它提供，不另加间距类。
 */
import { useEffect, useState } from 'react'
import { Check, ChevronDown, Copy, Loader2 } from 'lucide-react'
import type { PhoneState, PhoneVia } from '../../../shared/phone'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'

type RelayMode = 'official' | 'self'

/** 一条可复制的命令块：`lang` 只用于头部标签，`text` 原样喂给剪贴板（不含预期输出）。 */
type CmdBlock = { lang: string; text: string }

/** 命令生成时能用的变量：地址、证书提醒邮箱。 */
type Ctx = { host: string; email: string }

/** 一步：标题 / 说明 / 命令 / 判据（✅）/ 排障（⚠️，i18n key 列表）。 */
type Step = {
  key: string
  cmds: (c: Ctx) => CmdBlock[]
  fails: string[]
}

/** 地址：填了就换成填的，空着保留醒目占位（不能是空白）。 */
const IP_PLACEHOLDER = '<你的服务器公网IP>'
const ip = (c: Ctx): string => c.host || IP_PLACEHOLDER

/**
 * 从用户填的地址里取出 hostname：`https://1.2.3.4:8443/x` → `1.2.3.4`。
 * 没写协议也认（`1.2.3.4` 当 `https://1.2.3.4`）；解析不出来就回空串，让占位顶上去。
 * 用 `URL` 而不是正则：端口、路径、大小写、IPv6 方括号都由它处理，自己写正则会漏。
 */
function hostOf(raw: string): string {
  const v = raw.trim()
  if (!v) return ''
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`).hostname
  } catch {
    return ''
  }
}

/** 地址规范化：只收 http(s)，去掉尾部斜杠；不合法返回 null（界面据此行内提示、不落盘）。 */
function normalizeRelayUrl(raw: string): string | null {
  const v = raw.trim()
  if (!/^https?:\/\//i.test(v)) return null
  try {
    const u = new URL(v)
    if (!u.hostname) return null
    return v.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/**
 * 输入过程中就判地址（不等点保存）。
 *
 * 为什么要单独一个函数、而不是只在 `save()` 里判：原来只在保存时校验，用户输完地址看着一切正常，
 * 点保存才可能报错；而 `normalizeRelayUrl` 认 `http` 与 `https` 两种，填 http 连保存都不报错，
 * 于是「界面说配好了 → 扫码报 301」——用户完全不知道问题出在哪。
 *
 * 三态：
 * - `empty` 还没填（保存按钮禁用，但不报错——刚切过来就是空的）
 * - `invalid` 格式不对（没写协议、hostname 空）：行内报错、保存禁用
 * - `ok` 合法；`proto` 再分 http / https。**http 不算错**：指引第 11 步之前填 http 是合法的
 *   （那时服务器还没证书），禁掉会让流程走不通。要的是说清「现在什么状态、什么时候必须改」。
 */
type UrlCheck = { kind: 'empty' } | { kind: 'invalid' } | { kind: 'ok'; proto: 'http' | 'https'; url: string }

function checkUrl(raw: string): UrlCheck {
  const v = raw.trim()
  if (!v) return { kind: 'empty' }
  const url = normalizeRelayUrl(v)
  if (!url) return { kind: 'invalid' }
  return { kind: 'ok', proto: /^https:\/\//i.test(url) ? 'https' : 'http', url }
}

/** 把 `http://x` 一键改成 `https://x`（已是 https 或没写协议的原样返回，交给校验去报）。 */
function toHttps(raw: string): string {
  return raw.trim().replace(/^http:\/\//i, 'https://')
}

/* ── 各步的命令（无 `$` 前缀、不带预期输出；`#` 只用于「换个系统怎么改」，不讲原理） ── */

/** 第 0 步：一条命令看清服务器现在缺什么。 */
const CHECK_STATE = (): CmdBlock[] => [
  {
    lang: 'bash',
    text: `for c in node nginx; do printf '%-8s %s\\n' "$c" "$(command -v $c || echo 未安装)"; done
systemctl is-active nginx deva-relay`
  }
]

const SSH = (c: Ctx): CmdBlock[] => [{ lang: 'bash', text: `ssh root@${ip(c)}` }]

const NODE = (): CmdBlock[] => [
  {
    /* Ubuntu 24.04 官方源里的 nodejs 是 18.19.1，而 `install.sh:23-26` 硬校验 ≥20 否则直接退出——
       所以必须先加 NodeSource 源再装，直接 `apt install nodejs` 装出来的一定不够。 */
    lang: 'bash',
    text: `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
# CentOS / Rocky / EulerOS: curl -fsSL https://rpm.nodesource.com/setup_20.x | sudo bash - && sudo dnf install -y nodejs`
  }
]

/** 部署在**自己的电脑**、项目根目录执行（不是服务器上）。 */
const DEPLOY = (c: Ctx): CmdBlock[] => [{ lang: 'bash', text: `pnpm relay-node:deploy root@${ip(c)}` }]

/** 让 relay 只听本机：sed 就地改 + grep 守卫补行（覆盖整份会丢 relay.env 里其它变量）。 */
const HOST_ONLY = (): CmdBlock[] => [
  {
    lang: 'bash',
    text: `sudo sed -i 's/^#\\? *HOST=.*/HOST=127.0.0.1/' /etc/deva-relay/relay.env
grep -q '^HOST=' /etc/deva-relay/relay.env || echo 'HOST=127.0.0.1' | sudo tee -a /etc/deva-relay/relay.env
sudo systemctl restart deva-relay`
  }
]

const NGINX = (): CmdBlock[] => [
  { lang: 'bash', text: 'sudo apt install -y nginx          # CentOS / Rocky / EulerOS: sudo dnf install -y nginx' }
]

/** acme.sh 官方安装（唯一的官方方式就是 curl | sh，脚本来自 acmesh-official/acme.sh）。 */
const ACME = (c: Ctx): CmdBlock[] => [
  {
    lang: 'bash',
    text: c.email ? `curl https://get.acme.sh | sh -s email=${c.email}` : 'curl https://get.acme.sh | sh'
  }
]

/** 80 站点：整份文件我们完全掌握，用「先备份 + 覆盖式 heredoc」，不用 `>>` 追加。
 *  `rm -f sites-enabled/default` 必须在 heredoc 之前：Ubuntu 装 nginx 自带的那份也是
 *  `default_server`，与我们这份同时存在会让 `nginx -t` 直接报 duplicate default server。 */
const SITE80 = (): CmdBlock[] => [
  {
    lang: 'bash',
    text: `sudo cp /etc/nginx/sites-available/deva-relay /etc/nginx/sites-available/deva-relay.bak 2>/dev/null
sudo rm -f /etc/nginx/sites-enabled/default
sudo mkdir -p /var/www/letsencrypt/.well-known/acme-challenge
sudo tee /etc/nginx/sites-available/deva-relay >/dev/null <<'EOF'
server {
    listen 80 default_server;
    server_name _;
    root /var/www/letsencrypt;
    location /.well-known/acme-challenge/ { try_files $uri =404; }
    location / { return 404; }
}
EOF
sudo ln -sf /etc/nginx/sites-available/deva-relay /etc/nginx/sites-enabled/deva-relay
sudo nginx -t && sudo systemctl reload nginx`
  }
]

/** 防火墙：两套都写（差异不是一条命令能概括，且这一步最易失败）。 */
const FIREWALL = (): CmdBlock[] => [
  { lang: 'bash', text: 'sudo ufw allow 80,443/tcp' },
  { lang: 'bash', text: 'sudo firewall-cmd --permanent --add-service={http,https} && sudo firewall-cmd --reload' }
]

/** 申请证书：绝不幂等的那一步（限流说明写在 note / fails 里）。 */
const ISSUE = (c: Ctx): CmdBlock[] => [
  {
    lang: 'bash',
    text: `sudo ~/.acme.sh/acme.sh --issue -d ${ip(c)} -w /var/www/letsencrypt \\
  --server letsencrypt --certificate-profile shortlived --days 3`
  }
]

/** 安装证书 + 443 反代：同样是整份文件，覆盖式 heredoc。 */
const CERT443 = (c: Ctx): CmdBlock[] => [
  {
    lang: 'bash',
    text: `sudo mkdir -p /etc/nginx/ssl
sudo ~/.acme.sh/acme.sh --install-cert -d ${ip(c)} --ecc \\
  --key-file /etc/nginx/ssl/ip.key --fullchain-file /etc/nginx/ssl/ip.crt \\
  --reloadcmd "systemctl reload nginx"`
  },
  {
    lang: 'bash',
    text: `sudo cp /etc/nginx/sites-available/deva-relay /etc/nginx/sites-available/deva-relay.bak 2>/dev/null
sudo tee /etc/nginx/sites-available/deva-relay >/dev/null <<'EOF'
map $http_upgrade $connection_upgrade { default upgrade; "" close; }

server {
    listen 80 default_server;
    server_name _;
    root /var/www/letsencrypt;
    location /.well-known/acme-challenge/ { try_files $uri =404; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl http2 default_server;
    server_name _;
    ssl_certificate /etc/nginx/ssl/ip.crt;
    ssl_certificate_key /etc/nginx/ssl/ip.key;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
EOF
sudo nginx -t && sudo systemctl reload nginx`
  }
]

/**
 * 十一步。顺序按「先看清状态 → 连上 → 装依赖 → 部署 → 收紧 → 放行 → 签证书 → 上 https」排；
 * 「放行端口」必须排在「申请证书」之前，否则 Let's Encrypt 的 80 验证进不来。
 */
const STEPS: Step[] = [
  { key: 's1', cmds: SSH, fails: ['s1f1', 's1f2'] },
  { key: 's2', cmds: NODE, fails: ['s2f1', 's2f2'] },
  { key: 's3', cmds: DEPLOY, fails: ['s3f1', 's3f2'] },
  { key: 's4', cmds: HOST_ONLY, fails: ['s4f1'] },
  { key: 's5', cmds: NGINX, fails: ['s5f1'] },
  { key: 's6', cmds: ACME, fails: ['s6f1'] },
  { key: 's7', cmds: SITE80, fails: ['s7f1', 's7f2'] },
  { key: 's8', cmds: FIREWALL, fails: ['s8f1', 's8f2'] },
  { key: 's9', cmds: ISSUE, fails: ['s9f1', 's9f2', 's9f3'] },
  { key: 's10', cmds: CERT443, fails: ['s10f1', 's10f2'] },
  { key: 's11', cmds: () => [], fails: ['s11f1'] }
]
/** 命令块：结构照对话里的 `.md-code`（头部语言名 + 复制），复制走原生桥、失败回退。 */
function CommandBlock({ block }: { block: CmdBlock }): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    const p = window.deva?.clipboard?.writeText(block.text) ?? navigator.clipboard.writeText(block.text)
    void p.then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <div className="md-code">
      <div className="md-code__head">
        <span className="md-code__lang">{block.lang}</span>
        <button type="button" className="md-code__copy" onClick={copy}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? t('phone.relay.copied') : t('phone.relay.copy')}
        </button>
      </div>
      <pre className="md-code__body relay-cmd">
        <code>{block.text}</code>
      </pre>
    </div>
  )
}

/** 「⚠️ 没成功？」折叠：只折排障，命令和判据始终常显（不嵌套折叠）。 */
function Troubleshoot({ items }: { items: string[] }): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="bots-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('phone.relay.failTitle')}
        <ChevronDown
          size={13}
          className="cf-setrow__chevron"
          style={{ transform: open ? 'rotate(180deg)' : undefined }}
        />
      </button>
      {open && (
        <div className="bots-card__hint">
          {items.map((k) => (
            <div key={k}>{t(`phone.relay.${k}`)}</div>
          ))}
        </div>
      )}
    </>
  )
}

export function PhoneRelaySection({
  state,
  via
}: {
  state: PhoneState
  /**
   * 扫码后手机走哪条路。**局域网时整块不渲染**（连「中转方式」卡都不出现）：
   * 局域网直连根本不经过任何服务器，把中转配置摆在那里只会让人以为还得配一遍。
   */
  via: PhoneVia
}): React.JSX.Element | null {
  const { t } = useI18n()
  const toast = useToast()
  /* 初值取真实配置：`relayUrl` 非空就是自建，空串走官方。 */
  const [mode, setMode] = useState<RelayMode>(state.relayUrl ? 'self' : 'official')
  const [url, setUrl] = useState(state.relayUrl)
  /* 邮箱只用来拼 acme.sh 那行，一次性输入，不持久化（多存一个字段不值）。 */
  const [email, setEmail] = useState('')
  /** 行内校验 / 主进程报错的提示；成功保存后清空。 */
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  /**
   * 切回官方中转的过程态：要作废旧票据、重建连接，给一个明确的「在做什么」，
   * 而不是点一下界面瞬间跳变、用户不知道发生了什么。
   */
  const [switching, setSwitching] = useState(false)
  /**
   * 教程（第 0 步 + 11 步）是否展开，默认收起。
   *
   * 文件头一直写着「首屏不展开任何折叠」，但实际每步都是常显的——第 0 步的命令块直接露在首屏，
   * 下面 11 步全铺开，用户一进来先看到一屏 bash。收起后首屏只剩前置三条 + 地址框 + 第 0 步标题，
   * 「我现在还差什么」一眼可见。不记忆：每次进来都从收起开始。
   */
  const [guideOpen, setGuideOpen] = useState(false)

  /* 外部改了地址（另开面板、或本次保存后主进程推送）→ 跟着更新，不覆盖正在输入的内容：
     `relayUrl` 只在保存时变，所以按它做依赖不会打断打字。 */
  useEffect(() => {
    setUrl(state.relayUrl)
    setMode(state.relayUrl ? 'self' : 'official')
  }, [state.relayUrl])

  /* 命令里要用的变量只在这里算一次，往下都是纯展示。 */
  const ctx: Ctx = { host: hostOf(url), email: email.trim() }

  /**
   * 输入即校验：每次渲染都按当前 `url` 算一次，用户打字的过程中提示就跟着变，不等点保存。
   * 纯函数、无副作用，不用 state。
   */
  const check = checkUrl(url)
  /** 主进程报的错（`err`）优先于本地格式错：那是保存之后才知道的真结果。 */
  const localErr = check.kind === 'invalid' ? t('phone.relay.urlInvalid') : ''
  const shownErr = err || localErr
  /** 地址空着或格式非法时不能保存——不让用户点了才知道不行。 */
  const canSave = !busy && check.kind === 'ok'

  /** 写配置并采用主进程回的新状态；报错原样显示（主进程会 throw「中转地址无效，应形如 https://1.2.3.4」）。 */
  const applyRelay = async (next: string): Promise<boolean> => {
    setBusy(true)
    setErr('')
    try {
      const s = await window.deva.phone.setRelay(next)
      setUrl(s.relayUrl)
      setMode(s.relayUrl ? 'self' : 'official')
      setErr('')
      return true
    } catch (e) {
      setErr((e as Error)?.message || t('phone.relay.saveFail'))
      return false
    } finally {
      setBusy(false)
    }
  }

  /**
   * 保存自建地址。只负责自建：保存按钮长在 `mode === 'self'` 区块里，
   * 切回官方走分段控件（`switchMode` 里当场落盘），这里不需要 official 分支。
   */
  const save = async (): Promise<void> => {
    if (!canSave) return
    /* `before` 必须在 `applyRelay` 之前取：它成功后会改 `state.relayUrl`，之后再取就恒等于新值。 */
    const before = state.relayUrl
    /* 到这儿 `check.kind` 一定是 `ok`（`canSave` 已经拦住别的），取规范化后的地址。 */
    const normalized = check.kind === 'ok' ? check.url : ''
    if (!(await applyRelay(normalized))) return
    toast.show({ variant: 'success', message: t('phone.relay.saved').replace('{url}', normalized) })
    /* 地址变了 → 旧链接作废（devices.ts 同一语义），已配对手机必须重扫。 */
    if (before !== normalized && state.devices.length > 0) {
      toast.show({ variant: 'warning', message: t('phone.relay.rescan') })
    }
  }

  /* 切回官方要立刻落盘（不是只改本地 state）；切到自建只是露出地址框，等用户点保存。 */
  const switchMode = async (m: RelayMode): Promise<void> => {
    if (m === mode || busy) return
    const before = state.relayUrl
    setErr('')
    if (m === 'official' && state.relayUrl) {
      /*
       * 切回官方要给过程：作废旧票据 + 重建连接不是瞬间的事，界面直接跳变会让人以为没生效。
       *
       * **最短停留 400ms**：`setRelay` 在真机上走 IPC（几十毫秒到几百毫秒），但快的时候
       * 一次 await 就回来了，`setSwitching(true)` 与 `finally` 里的 false 会被 React 批到同一帧，
       * 过程态一帧都没画出来——等于没做。给个下限，让「在做什么」真的能被看见。
       */
      const shownAt = Date.now()
      setSwitching(true)
      setMode(m)
      try {
        if (!(await applyRelay(''))) {
          setMode(state.relayUrl ? 'self' : 'official') // 落盘失败就退回真实状态，别让界面撒谎
          return
        }
        toast.show({ variant: 'success', message: t('phone.relay.savedOfficial') })
        /* 分段控件直接切也会 `setRelay('')` 作废旧票据 —— 用户常常连保存都不点，最易在这一步断掉手机。 */
        if (before !== '' && state.devices.length > 0) {
          toast.show({ variant: 'warning', message: t('phone.relay.rescan') })
        }
      } finally {
        const left = 400 - (Date.now() - shownAt)
        if (left > 0) await new Promise((r) => window.setTimeout(r, left))
        setSwitching(false)
      }
      return
    }
    setMode(m)
  }

  /* 局域网：整块不渲染（连「中转方式」都不出现）。 */
  if (via === 'lan') return null

  return (
    <>
      <div className="bots-card">
        <div className="bots-card__row">
          <div className="bots-card__label">
            {t('phone.relay.mode')}
            <span className="bots-card__hint">{t('phone.relay.modeHint')}</span>
          </div>
          <div className="cf-seg" role="radiogroup" aria-label={t('phone.relay.mode')}>
            {(['official', 'self'] as RelayMode[]).map((m) => (
              <button
                key={m}
                role="radio"
                aria-checked={mode === m}
                className={`cf-seg__opt${mode === m ? ' is-on' : ''}`}
                disabled={switching}
                onClick={() => void switchMode(m)}
              >
                {m === 'official' ? t('phone.relay.official') : t('phone.relay.self')}
              </button>
            ))}
          </div>
        </div>
      </div>

      {mode === 'self' && (
        <>
          {/* ── 首屏（不展开任何折叠就能看到）：前置三条 → 地址框 ── */}

          {/* 前置三条：只列「必须有」的三样，别扩成清单。 */}
          <div className="bots-card">
            <div className="bots-card__label">
              {t('phone.relay.preTitle')}
              <span className="bots-card__hint">{t('phone.relay.pre1')}</span>
              <span className="bots-card__hint">{t('phone.relay.pre2')}</span>
              <span className="bots-card__hint">{t('phone.relay.pre3')}</span>
            </div>
          </div>

          {/* 服务器地址：输入框自带 100% 宽，标签行只放行尾的保存按钮（照 phone.connectNew）。 */}
          <div className="bots-card">
            <div className="bots-card__row">
              <div className="bots-card__label">
                {t('phone.relay.url')}
                {/* 协议状态按实际值显示。原来这行是写死的「已配好 https（443）」，
                    用户填着 http 也被这么告知，扫码报 301 时完全不知道为什么——那是界面在撒谎。 */}
                {check.kind === 'ok' && check.proto === 'https' && (
                  <span className="bots-card__hint">{t('phone.relay.httpsOk')}</span>
                )}
                {check.kind === 'ok' && check.proto === 'http' && (
                  <span className="cf-setrow__note--warn">
                    {t('phone.relay.httpWarn')}
                    <button type="button" className="relay-upgrade" onClick={() => setUrl(toHttps(url))}>
                      {t('phone.relay.toHttps')}
                    </button>
                  </span>
                )}
                {(check.kind === 'empty' || check.kind === 'invalid') && (
                  <span className="bots-card__hint">{t('phone.relay.urlHint')}</span>
                )}
              </div>
              <button className="btn btn--primary btn--sm" onClick={() => void save()} disabled={!canSave}>
                {t('phone.relay.save')}
              </button>
            </div>
            <input
              className="cf-input"
              value={url}
              placeholder={t('phone.relay.urlPlaceholder')}
              onChange={(e) => {
                setUrl(e.target.value)
                if (err) setErr('')
              }}
            />
            {/* 行内提示用既有的 `.cf-setrow__note--warn`（11px 橙字），不用 badge 装警告文案。 */}
            {shownErr && <div className="cf-setrow__note--warn">{shownErr}</div>}
          </div>

          {/*
            地址空着时，教程区域给一块遮罩式提示：命令里的地址会退回 <你的服务器公网IP> 占位，
            照着复制容易填错，而用户此刻确实还没有这个地址。
            **展开后就不挡**：第一次搭服务器的人正是先要读这些步骤才知道怎么拿到地址，
            把他主动点开的内容再糊一层是敌意设计。遮罩只在「收着、还用不了」时站着。
          */}
          <div className="relay-guide">
            {/*
              地址空着、教程还收着时，先给一块「还差什么」：命令里的地址会退回占位符，照着复制容易填错，
              而用户此刻确实还没有这个地址。
              **排在两个折叠标题之前**——它是「为什么现在还用不了」的答案，放在步骤后面等于让人先
              划过两个看不懂的标题才读到。展开后这块不渲染：第一次搭服务器的人正是先要读步骤才知道
              怎么拿到地址，把他主动点开的内容再糊一层是敌意设计。
            */}
            {check.kind === 'empty' && !guideOpen && (
              <div className="relay-guide__mask">
                <b>{t('phone.relay.needUrl')}</b>
                <span>{t('phone.relay.needUrlSub')}</span>
                <button type="button" className="bots-btn" onClick={() => setGuideOpen(true)}>
                  {t('phone.relay.expand')}
                </button>
              </div>
            )}

            {/* 第 0 步：标题常显（一眼看到「先查缺什么」这件事），命令块折起来。 */}
            <div className="bots-card">
              <button
                type="button"
                className="relay-fold"
                aria-expanded={guideOpen}
                onClick={() => setGuideOpen(!guideOpen)}
              >
                <span className="cf-badge">0</span>
                <span className="bots-card__label">
                  {t('phone.relay.s0title')}
                  <span className="bots-card__hint">{t('phone.relay.s0note')}</span>
                </span>
                <ChevronDown size={13} className="cf-setrow__chevron" style={{ transform: guideOpen ? 'rotate(180deg)' : undefined }} />
              </button>
            </div>

            {/* 11 步：与第 0 步同一个开关（都在「完整步骤」这件事里，分两个开关会让人以为要看两遍）。 */}
            <div className="bots-card">
              <button
                type="button"
                className="relay-fold"
                aria-expanded={guideOpen}
                onClick={() => setGuideOpen(!guideOpen)}
              >
                <span className="bots-card__label">
                  {t('phone.relay.guide')}
                  <span className="bots-card__hint">{t('phone.relay.guideHint')}</span>
                </span>
                <span className="relay-fold__act">
                  {guideOpen ? t('phone.relay.collapsing') : t('phone.relay.expand')}
                </span>
                <ChevronDown size={13} className="cf-setrow__chevron" style={{ transform: guideOpen ? 'rotate(180deg)' : undefined }} />
              </button>
            </div>

            {guideOpen && (
              <>
                <div className="bots-card">
                  {CHECK_STATE().map((c) => (
                    <CommandBlock key={c.text.slice(0, 24)} block={c} />
                  ))}
                  <div className="bots-card__hint">{t('phone.relay.s0ok')}</div>
                </div>
                {STEPS.map((s, i) => (
                  <div className="bots-card" key={s.key}>
                    <div className="bots-card__row">
                      <span className="cf-badge">{i + 1}</span>
                      <div className="bots-card__label">
                        {t(`phone.relay.${s.key}title`)}
                        <span className="bots-card__hint">{t(`phone.relay.${s.key}note`)}</span>
                      </div>
                    </div>
                    {/* 证书提醒邮箱：只进 acme.sh 那行，放在这一步而不是首屏（首屏只留前置+地址+第 0 步）。 */}
                    {s.key === 's6' && (
                      <input
                        className="cf-input"
                        type="email"
                        value={email}
                        placeholder={t('phone.relay.emailPlaceholder')}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    )}
                    {s.cmds(ctx).map((c) => (
                      <CommandBlock key={c.text.slice(0, 24)} block={c} />
                    ))}
                    <div className="bots-card__hint">{t(`phone.relay.${s.key}ok`)}</div>
                    <Troubleshoot items={s.fails} />
                  </div>
                ))}

                {/* 末尾：已经装好的用户只需重复「部署」这一步，别白重做一遍。 */}
                <div className="bots-card">
                  <div className="bots-card__label">
                    {t('phone.relay.doneTitle')}
                    <span className="bots-card__hint">{t('phone.relay.doneText')}</span>
                  </div>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* 切回官方中转的过程：盖住下方整块，写清在做什么（不是瞬间跳变）。 */}
      {switching && (
        <div className="relay-switching" role="status" aria-live="polite">
          <Loader2 size={20} className="bots-spin" />
          <b>{t('phone.relay.switching')}</b>
          <span>{t('phone.relay.switchingSub')}</span>
        </div>
      )}
    </>
  )
}
