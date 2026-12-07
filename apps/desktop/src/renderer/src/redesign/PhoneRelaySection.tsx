/**
 * 「Deva 手机版」里的**自建中转服务器**配置区（原型阶段，假数据）。
 *
 * ## 为什么需要它
 *
 * 「手机版走官方中转还是自建中转」现在只能改 `~/.deva-plus/config.json` 里
 * `remote.bots[platform=web].settings.relayUrl`，而且**必须先退出程序**再改。用户自己搭了
 * 华为云中转（https，公网 IP），每次换地址都被逼着退程序手改文件。这一块把这件事搬到界面上。
 *
 * ## 类名为什么是 `.bots-card` 而不是 `.cf-set`
 *
 * 这个区块长在「Deva 手机版」详情里，那个面板（`PhonePane` / `BotsPane`）的每张卡都是
 * `.bots-card`（`padding: 14px 16px`、`margin-bottom: 12px`、一行一个「标签 + 副说明 + 控件」）。
 * `.cf-set` 是设置/备份/导入那些面板的表单行体系（`padding: 12px 14px`、行间 `border-top`）——
 * 把它塞进手机面板会和上面的卡差一档内边距，两块卡片密度对不上。
 * 所以这里**照本面板的写法**：一件事一张 `.bots-card`，卡片自己带 12px 下边距，
 * 连底部安全警告的间隔也由这张卡的 `margin-bottom` 提供（与 `BotsPane` 一致，不再另加间距类）。
 *
 * ## 本轮的边界（原型）
 *
 * - **不接 IPC、不写配置**：`mode` / `url` 是本地 `useState`，保存只弹一句假成功。
 * - 输入的控件用现成的 `.cf-input` / `.cf-seg` / `.btn`；命令块复用对话里 `.md-code` 那一套
 *   （等宽 + 复制按钮），等宽与复制行为不另起一份。
 * - 命令原文来自 `docs/手机版自建服务器接入说明.md` 第三节，一个字符不改（`<公网IP>` 是占位）。
 *
 * ## 折叠区为什么默认收起
 *
 * 「怎么搭」是一次性动作，搭完永远不再看；常驻展开会把「选方式 / 填地址」这两件常做的事挤下去。
 */
import { useState } from 'react'
import { Check, ChevronDown, Copy } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'

type RelayMode = 'official' | 'self'

/** 一条可复制的命令块：`lang` 只用于头部标签，`text` 原样喂给剪贴板。 */
type CmdBlock = { lang: string; text: string }

/** 服务器端一步：标题 + 一句说明 + 一到两段命令（nginx 片段与随后那条 reload 是两段）。 */
type Step = { title: string; note: string; cmds: CmdBlock[] }

const NODE20: CmdBlock = {
  lang: 'bash',
  text: `curl -fsSL https://deb.nodesource.com/setup_20.x -o /tmp/nodesource.sh
bash /tmp/nodesource.sh
apt-get install -y nodejs
node -v    # 应 ≥ v20`
}

const DEPLOY: CmdBlock = { lang: 'bash', text: 'pnpm relay-node:deploy root@<公网IP>' }

const HOST: CmdBlock = {
  lang: 'bash',
  text: `sed -i 's/^#\\? *HOST=.*/HOST=127.0.0.1/' /etc/deva-relay/relay.env
grep -q '^HOST=' /etc/deva-relay/relay.env || echo 'HOST=127.0.0.1' >> /etc/deva-relay/relay.env
systemctl restart deva-relay
ss -lntp | grep 8787    # 应看到 127.0.0.1:8787`
}

const NGINX_ACME: CmdBlock = {
  lang: 'bash',
  text: `apt-get update
apt-get install -y nginx socat cron
curl -fsS https://get.acme.sh | sh -s email=你的邮箱@example.com`
}

const SIGN: CmdBlock = {
  lang: 'bash',
  text: `~/.acme.sh/acme.sh --issue --server letsencrypt -d <公网IP> \\
  -w /var/www/letsencrypt --certificate-profile shortlived --days 3`
}

const INSTALL_CERT: CmdBlock = {
  lang: 'bash',
  text: `mkdir -p /etc/nginx/ssl
~/.acme.sh/acme.sh --install-cert -d <公网IP> --ecc \\
  --key-file /etc/nginx/ssl/ip.key \\
  --fullchain-file /etc/nginx/ssl/ip.crt \\
  --reloadcmd "systemctl reload nginx"`
}

const NGINX_443: CmdBlock = {
  lang: 'nginx',
  text: `map $http_upgrade $connection_upgrade { default upgrade; "" close; }

server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /var/www/letsencrypt;
    location /.well-known/acme-challenge/ { try_files $uri =404; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl http2 default_server;
    listen [::]:443 ssl http2 default_server;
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
}`
}

const RELOAD: CmdBlock = { lang: 'bash', text: 'nginx -t && systemctl reload nginx' }

const VERIFY: CmdBlock = {
  lang: 'bash',
  text: `# 从外网（任意外部机器）：
curl https://<公网IP>/healthz        # 期望 ok，且不加 -k 也能过证书验证
curl -I http://<公网IP>/             # 期望 301 跳到 https`
}

const RENEW: CmdBlock = {
  lang: 'bash',
  text: `crontab -l | grep acme      # 应有 48 5,11,17,23 * * * ... --cron
~/.acme.sh/acme.sh --cron --home /root/.acme.sh   # 演练，应显示下次续期时间`
}

/** 八步：文案 key 按下标拼（`phone.relay.s1title` / `s1note`），命令块是常量。 */
const STEPS: Step[] = [
  { title: 's1title', note: 's1note', cmds: [NODE20] },
  { title: 's2title', note: 's2note', cmds: [DEPLOY] },
  { title: 's3title', note: 's3note', cmds: [HOST] },
  { title: 's4title', note: 's4note', cmds: [NGINX_ACME] },
  { title: 's5title', note: 's5note', cmds: [SIGN] },
  { title: 's6title', note: 's6note', cmds: [INSTALL_CERT, NGINX_443, RELOAD] },
  { title: 's7title', note: 's7note', cmds: [VERIFY] },
  { title: 's8title', note: 's8note', cmds: [RENEW] }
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
      <pre className="md-code__body">
        <code>{block.text}</code>
      </pre>
    </div>
  )
}

export function PhoneRelaySection(): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  /* 原型：本地状态。真接的时候这两项由 `phone.state` 里的 relayUrl 初始化。 */
  const [mode, setMode] = useState<RelayMode>('official')
  const [url, setUrl] = useState('')
  const [open, setOpen] = useState(false)

  /* 假保存：只弹一句成功提示，不写配置。 */
  const save = (): void => {
    toast.show({
      variant: 'success',
      message: t('phone.relay.saved').replace('{url}', url || t('phone.relay.emptyUrl'))
    })
  }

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
                onClick={() => setMode(m)}
              >
                {m === 'official' ? t('phone.relay.official') : t('phone.relay.self')}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 官方中转：地址与「怎么搭」都无关，整段不渲染（只留上面那张「中转方式」卡）。 */}
      {mode === 'self' && (
        <div className="bots-card">
          {/* 输入框不挤在标签旁边：`.cf-input` 本来就是占满一行宽的控件（`width: 100%`），
              挤进标签行会把「服务器地址」压成两行。照 `phone.connectNew` 那张卡的形状——
              标签行放行尾动作，宽控件放在行下面的块里。 */}
          <div className="bots-card__row">
            <div className="bots-card__label">
              {t('phone.relay.url')}
              <span className="bots-card__hint">{t('phone.relay.urlHint')}</span>
            </div>
            <button className="btn btn--primary btn--sm" onClick={save}>
              {t('phone.relay.save')}
            </button>
          </div>
          <input
            className="cf-input"
            value={url}
            placeholder={t('phone.relay.urlPlaceholder')}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>
      )}

      {/* 搭建指引：一行标签 + 行尾按钮（与上面「已连接的手机」那张卡的形状一致），
          展开内容作为同一张卡下面的块。 */}
      {mode === 'self' && (
        <div className="bots-card">
          <div className="bots-card__row">
            <div className="bots-card__label">
              {t('phone.relay.guide')}
              <span className="bots-card__hint">{t('phone.relay.guideHint')}</span>
            </div>
            <button className="bots-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
              {t('phone.relay.fold')}
              <ChevronDown
                size={13}
                className="cf-setrow__chevron"
                style={{ transform: open ? 'rotate(180deg)' : undefined }}
              />
            </button>
          </div>
        </div>
      )}

      {mode === 'self' && open && (
        <>
          <div className="bots-card">
            {/* 说明挂在标签列里（`gap: 3px`），不另用 `<p>` —— 段落自带 UA 外边距，
                那是不在设计系统里的数值。 */}
            <div className="bots-card__label">
              {t('phone.relay.serverTitle')}
              <span className="bots-card__hint">{t('phone.relay.serverHint')}</span>
            </div>
          </div>
          {STEPS.map((s, i) => (
            <div className="bots-card" key={s.title}>
              <div className="bots-card__row">
                <span className="cf-badge">{i + 1}</span>
                <div className="bots-card__label">
                  {t(`phone.relay.${s.title}`)}
                  <span className="bots-card__hint">{t(`phone.relay.${s.note}`)}</span>
                </div>
              </div>
              {s.cmds.map((c) => (
                <CommandBlock key={c.text.slice(0, 24)} block={c} />
              ))}
            </div>
          ))}
          <div className="bots-card">
            <div className="bots-card__label">
              {t('phone.relay.clientTitle')}
              <span className="bots-card__hint">{t('phone.relay.clientText')}</span>
            </div>
          </div>
        </>
      )}
    </>
  )
}
