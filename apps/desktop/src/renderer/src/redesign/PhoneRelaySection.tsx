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
import { TriangleAlert, Check, ChevronDown, Copy, Loader2 } from 'lucide-react'
import type { PhoneState, PhoneVia } from '../../../shared/phone'
import { useI18n } from '../i18n/i18n'
import { useDialog } from '../components/DialogProvider'
import { useToast } from '../components/ToastProvider'

/**
 * 地址草稿：跨「组件挂载」存活——用户填了一半、切走再回来（组件重挂载）应当还在。
 * 放模块级而不是 localStorage：本仓没有用 localStorage 存界面状态的先例，一个面板单例，
 * 模块变量足够，也不会把用户填的地址留在磁盘上。保存成功后同步为已保存值。
 */
let relayDraftUrl: string | null = null

type RelayMode = 'official' | 'self'

/**
 * 消息档位（#137）：**与移动端「显示档位」同一套取值与措辞**（`mobile-plus/features/chat/display-level.tsx` 的
 * `MsgLevel`：brief / noTools / noThink / all，默认 brief），这里不另起一套枚举或别名。
 * 唯一值是 `config.json` 顶层 `display.messageLevel`，读写走既有 `config:get` / `config:set`（顶层浅合并），
 * 外部改动（手机端等）经 `config:changed`（keys 含 `display`）刷新。
 */
type MsgLevel = 'brief' | 'noTools' | 'noThink' | 'all'
const MSG_LEVELS: readonly MsgLevel[] = ['brief', 'noTools', 'noThink', 'all']

/** 从整份配置里取 `display.messageLevel`；缺省、类型不对或不认识的值一律回落默认「精简」。 */
function levelOfConfig(cfg: Record<string, unknown> | null | undefined): MsgLevel {
  const display = cfg && typeof cfg === 'object' ? (cfg as { display?: unknown }).display : undefined
  const raw = display && typeof display === 'object' ? (display as { messageLevel?: unknown }).messageLevel : undefined
  return typeof raw === 'string' && (MSG_LEVELS as readonly string[]).includes(raw) ? (raw as MsgLevel) : 'brief'
}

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
  via,
  mode,
  onModeChange,
  refresh
}: {
  state: PhoneState
  /**
   * 扫码后手机走哪条路。**局域网时不渲染「中转方式」那一块**（局域网直连不经过任何服务器，
   * 把中转配置摆在那里只会让人以为还得配一遍）；「消息档位」是通用显示设置，两种方式都常驻显示。
   */
  via: PhoneVia
  /** 当前中转方式。**由 `PhoneDetail` 持有**：二维码的可扫与否要按它判断（自建态地址还没填 → 码不可用），
   *  两处必须是同一份状态，不能再各存一份。 */
  mode: RelayMode
  onModeChange: (m: RelayMode) => void
  /** 确认切换后重取二维码（`PhoneDetail` 的 `useQr` 回调）。清设备时 `relayUrl` 可能没变，靠值变化间接触发不可靠。 */
  refresh: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  /* 初值：草稿优先（跨挂载存活）→ 当前生效地址 → 上次合法自建地址（切回自建时预填，官方态 relayUrl 为空）。 */
  const [url, setUrl] = useState(() => relayDraftUrl ?? (state.relayUrl || state.lastSelfRelayUrl))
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
  /**
   * 消息档位（#137）：唯一值 `config.json` 顶层 `display.messageLevel`，缺省「精简」。
   * 挂载时经 `config:get` 读一次；外部改动（手机端等）经 `config:changed`（keys 含 `display`）刷新；
   * 自己点选用 `config:set` 写，成功后重读一次 `config:get` 按回流值更新（`set` 自己不会广播 changed）。
   */
  const [level, setLevel] = useState<MsgLevel>('brief')
  /** 写盘期间锁住控件，避免连点让两次 set/get 交错。 */
  const [levelBusy, setLevelBusy] = useState(false)

  useEffect(() => {
    let live = true
    const read = (): void => {
      void window.deva.config
        .get()
        .then((cfg) => {
          if (live) setLevel(levelOfConfig(cfg))
        })
        .catch(() => {
          /* 读不到就保持当前值（初值「精简」），不打断面板。 */
        })
    }
    read()
    /* 同 store/models 那条订阅的防御：preload 未及时更新时 onChanged 可能不存在，退化为只在挂载时读一次。 */
    const onChanged = window.deva.config.onChanged
    const off =
      typeof onChanged === 'function'
        ? onChanged((p) => {
            if (p.keys.includes('display')) read()
          })
        : undefined
    return () => {
      live = false
      off?.()
    }
  }, [])

  /** 选档：先写 `display.messageLevel`，成功后重读配置按回流值更新；失败保留原选中并提示。 */
  const pickLevel = (next: MsgLevel): void => {
    if (next === level || levelBusy) return
    setLevelBusy(true)
    void window.deva.config
      .set({ display: { messageLevel: next } })
      .then((res) => {
        if (res && res.ok === false) throw new Error(res.error || 'config-set-failed')
        return window.deva.config.get()
      })
      .then((cfg) => setLevel(levelOfConfig(cfg)))
      .catch(() => {
        toast.show({ variant: 'error', message: t('phone.level.saveFail') })
      })
      .finally(() => setLevelBusy(false))
  }

  /* 外部改了地址（另开面板、或本次保存后主进程推送）→ 跟着更新。
     只在「新地址非空」时覆盖草稿：切官方（relayUrl 置空）不能把用户填了一半的草稿抹掉。 */
  useEffect(() => {
    if (state.relayUrl && state.relayUrl !== url) {
      setUrl(state.relayUrl)
      relayDraftUrl = state.relayUrl
    }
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
      /* 只有非空保存才更新草稿/输入框；切官方（空串）保留草稿，下次切回自建还能带出上次地址。 */
      if (s.relayUrl) {
        setUrl(s.relayUrl)
        relayDraftUrl = s.relayUrl
      }
      onModeChange(s.relayUrl ? 'self' : 'official')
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

  /*
   * 切换中转方式：**先二次确认，再落盘**。两种方向都确认（用户明确要弹窗警告）：
   * 切官方会立刻重建链路、切断旧码；切自建虽只是露出地址框，但「切了这个就删掉远程的手机」，
   * 用户要的就是这一下确认。确认后统一清掉「远程」设备（中转只涉及远程，局域网设备不动）。
   */
  const switchMode = async (m: RelayMode): Promise<void> => {
    if (m === mode || busy) return
    const ok = await dialog.confirm({
      title: t('phone.relay.switchTitle'),
      message: m === 'official' ? t('phone.relay.switchToOfficial') : t('phone.relay.switchToSelf'),
      confirmText: t('phone.relay.switchOk'),
      variant: 'danger'
    })
    if (!ok) return

    /* 清「远程」设备。失败就中止切换，别留下一半状态（设备还在、模式已变）。 */
    try {
      if (state.devices.some((d) => d.via === 'relay')) {
        await window.deva.phone.removeDevices({ via: 'relay' })
      }
    } catch (e) {
      toast.show({ variant: 'error', message: (e as Error)?.message || t('phone.relay.switchRemoveFail') })
      return
    }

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
      onModeChange(m)
      try {
        if (!(await applyRelay(''))) {
          onModeChange(state.relayUrl ? 'self' : 'official') // 落盘失败就退回真实状态，别让界面撒谎
          return
        }
        toast.show({ variant: 'success', message: t('phone.relay.savedOfficial') })
        /* 设备已在上面清掉，不再提示「需重新扫码」。确认后显式重取码：relayUrl 若未变，值变化触发不可靠。 */
        refresh()
      } finally {
        const left = 400 - (Date.now() - shownAt)
        if (left > 0) await new Promise((r) => window.setTimeout(r, left))
        setSwitching(false)
      }
      return
    }
    onModeChange(m)
    /*
     * 切到「自建中转」：**当场把地址存下去**，不留「框里预填、配置里没存」的中间态。
     *
     * 为什么必须存：出码只认配置里的 `relayUrl`，为空就是官方地址（`lastSelfRelayUrl` 只用来
     * **预填输入框**，不参与「当前用哪个中转」的判定）。只改本地模式不写配置时，面板的中转方式
     * （由 `state.relayUrl` 推导，见 `PhonePane` 的 `relayMode`）与实际出码会各说各话，
     * 切走再回来就掉回「官方中转」——那正是用户 2026-12-11 报的现象（「我是自己中转连接成功的，
     * 后面切换其他 tab 回来后，又回到默认的官方中转了」）。
     *
     * 存下去之后三方口径才对得上：面板显示 = 二维码里的地址 = 配置文件里的 `relayUrl`。
     * 取址优先用框里当前填的（用户可能刚改过），没有就沿用上次填过的那条预填地址；
     * 两者都不合法（首次用自建）就不写，照旧露出输入框等用户填——此时二维码遮罩成
     * 「先填写服务器地址并保存」（`PhonePane` 的 `qrUnavailable`），不会给一张官方码让用户误扫。
     */
    if (m === 'self' && !state.relayUrl) {
      const target = check.kind === 'ok' ? check : checkUrl(state.lastSelfRelayUrl)
      if (target.kind === 'ok') {
        if (!(await applyRelay(target.url))) {
          onModeChange('official') // 落盘失败就退回真实状态，别让界面撒谎
          return
        }
        toast.show({ variant: 'success', message: t('phone.relay.switchedSelf').replace('{url}', target.url) })
        refresh() // 地址已落盘，取新码
      }
      /* 没地址可存（首次用自建）：二维码是「先填写服务器地址」的遮罩态，不取码——
         取到的会是一张官方码，占着票据却没人能扫；等用户保存后 relayUrl 变了会自己取。 */
      return
    }
    refresh()
  }

  /* 消息档位（#137）：给已连接手机设的显示档位，四档同移动端「显示档位」（精简 / 不显示工具调用 /
     不展示思考 / 全部消息），默认精简。读写 config.json 顶层 `display.messageLevel`（config:get / config:set），
     外部改动经 config:changed(keys 含 display) 刷新。
     **不随连接方式变化**：它是通用显示设置，局域网连接、甚至没有手机在线时也常驻显示（用户 2026-12-23 要求）。 */
  const levelCard = (
    <div className="bots-card">
      <div className="bots-card__row">
        <div className="bots-card__label">
          {t('phone.level.title')}
          <span className="bots-card__hint">{t('phone.level.hint')}</span>
        </div>
        <div className="cf-seg" role="radiogroup" aria-label={t('phone.level.title')}>
          {MSG_LEVELS.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={level === k}
              className={`cf-seg__opt${level === k ? ' is-on' : ''}`}
              disabled={levelBusy}
              onClick={() => pickLevel(k)}
            >
              {t(`phone.level.${k}`)}
            </button>
          ))}
        </div>
      </div>
    </div>
  )

  /* 局域网：只不渲染「中转方式」那一块（局域网直连不经过任何服务器），消息档位仍常驻显示。 */
  if (via === 'lan') return <>{levelCard}</>

  return (
    <>
      {/* 中转方式：模式开关，不属于教程，留独立一张。 */}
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

      {levelCard}

      {mode === 'self' && (
        /*
         * **一张卡**装完整个自建中转教程（前置三条 → 地址 → 第 0 步 → 11 步）。
         *
         * 用户原话：「教程卡片有些啰嗦了，一个自建中转教程不就行了？搞这么多卡片」。
         * 原来每样东西一张 `.bots-card`，一屏能堆六七张卡、每张只装一句话。
         * 现在卡内用 `.cf-set__row` 分行（它自带 `+ .cf-set__row` 的上分隔线，是设置区现成的行体系），
         * 只有「中转方式」（及紧跟它的「消息档位」）留在外面独立成卡——那是模式开关/通用设置，不属于教程。
         */
        <div className="cf-set relay-tut">
          {/* 前置三条：只列「必须有」的三样。 */}
          <div className="cf-set__row">
            <div className="cf-set__label">
              {t('phone.relay.preTitle')}
              <span className="cf-set__hint">{t('phone.relay.pre1')}</span>
              <span className="cf-set__hint">{t('phone.relay.pre2')}</span>
              <span className="cf-set__hint">{t('phone.relay.pre3')}</span>
            </div>
          </div>

          {/* 服务器地址：标签 + 状态在上一行，输入框与保存按钮在下一行。
              保存按钮不放标签行——那会让它看着像标签的一部分，且把「地址」和「动作」挤在一起。 */}
          <div className="cf-set__row relay-urlrow">
            <div className="cf-set__label">
              {t('phone.relay.url')}
              {/* 协议状态按实际值显示。原来这行是写死的「已配好 https（443）」，
                  用户填着 http 也被这么告知，扫码报 301 时完全不知道为什么——那是界面在撒谎。 */}
              {check.kind === 'ok' && check.proto === 'https' && (
                <span className="cf-set__hint">{t('phone.relay.httpsOk')}</span>
              )}
              {(check.kind === 'empty' || check.kind === 'invalid') && (
                <span className="cf-set__hint">{t('phone.relay.urlHint')}</span>
              )}
            </div>
          </div>
          <div className="relay-urlbox">
            <div className="relay-urlbox__field">
              <input
                className="cf-input"
                value={url}
                placeholder={t('phone.relay.urlPlaceholder')}
                onChange={(e) => {
                  setUrl(e.target.value)
                  relayDraftUrl = e.target.value
                  if (err) setErr('')
                }}
              />
              <button className="btn btn--primary btn--sm" onClick={() => void save()} disabled={!canSave}>
                {t('phone.relay.save')}
              </button>
            </div>
            {/*
              校验提示放**输入框下面**、红色，形状照日程编辑弹窗的「红字行」（`.cf-schedprev.is-invalid`）：
              输入框下方一行红字 + 警示图标，阻断保存。`TasksPane.tsx:914` 已经把它复用成通用提交失败提示，
              不是日程专用样式。橙色 `.cf-setrow__note--warn` 是「风险提示」，校验失败该用红色。
            */}
            {shownErr && (
              <div className="cf-schedprev is-invalid">
                <TriangleAlert size={13} />
                <span>{shownErr}</span>
              </div>
            )}
            {check.kind === 'ok' && check.proto === 'http' && (
              <div className="cf-schedprev is-invalid">
                <TriangleAlert size={13} />
                <span>{t('phone.relay.httpWarn')}</span>
                <button type="button" className="relay-upgrade" onClick={() => setUrl(toHttps(url))}>
                  {t('phone.relay.toHttps')}
                </button>
              </div>
            )}
          </div>

          {/*
            地址框下面**不再有「还没填服务器地址 + 展开」那一行**：紧跟其后的折叠头本身就带「展开」，
            两个入口指向同一个折叠，用户看到的是同一句话加两个一样的按钮（用户原话：「这个是多余的」）。
            地址空着这件事，输入框的占位符和 `urlHint`（未装证书前可填 http://）已经说了。
          */}

          {/* 第 0 步 + 11 步：共用一个开关（都在「完整步骤」这件事里，分两个开关会让人以为要看两遍）。
              这里**不放步骤编号**——它是标题，编号 0 挂在标题前面会被读成「第 0 号标题」。 */}
          <button
            type="button"
            className="relay-fold"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen(!guideOpen)}
          >
            <span className="cf-set__label">
              {t('phone.relay.guide')}
              <span className="cf-set__hint">{t('phone.relay.guideHint')}</span>
            </span>
            <span className="relay-fold__act">{guideOpen ? t('phone.relay.collapsing') : t('phone.relay.expand')}</span>
            <ChevronDown size={13} className="cf-setrow__chevron" style={{ transform: guideOpen ? 'rotate(180deg)' : undefined }} />
          </button>

          {guideOpen && (
            <div className="relay-steps">
              {/* 第 0 步：先查缺什么，避免把整套流程从头再跑一遍。
                  标记用「查」不用数字——它只读不装，标题的「11 步」数的是部署步骤。 */}
              <div className="cf-set__row relay-step">
                <span className="cf-badge">查</span>
                <div className="cf-set__label">
                  {t('phone.relay.s0title')}
                  <span className="cf-set__hint">{t('phone.relay.s0note')}</span>
                </div>
              </div>
              <div className="relay-step__body">
                {CHECK_STATE().map((c) => (
                  <CommandBlock key={c.text.slice(0, 24)} block={c} />
                ))}
                <div className="cf-set__hint">{t('phone.relay.s0ok')}</div>
              </div>

              {STEPS.map((s, i) => (
                <div key={s.key}>
                  <div className="cf-set__row relay-step">
                    <span className="cf-badge">{i + 1}</span>
                    <div className="cf-set__label">
                      {t(`phone.relay.${s.key}title`)}
                      <span className="cf-set__hint">{t(`phone.relay.${s.key}note`)}</span>
                    </div>
                  </div>
                  <div className="relay-step__body">
                    {/* 证书提醒邮箱：只进 acme.sh 那行，放在这一步而不是首屏。 */}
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
                    <div className="cf-set__hint">{t(`phone.relay.${s.key}ok`)}</div>
                    <Troubleshoot items={s.fails} />
                  </div>
                </div>
              ))}

              {/* 末尾：已经装好的用户只需重复「部署」这一步，别白重做一遍。 */}
              <div className="cf-set__row relay-step">
                <div className="cf-set__label">
                  {t('phone.relay.doneTitle')}
                  <span className="cf-set__hint">{t('phone.relay.doneText')}</span>
                </div>
              </div>
            </div>
          )}
        </div>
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
