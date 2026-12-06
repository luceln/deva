/**
 * 「Deva 手机版」里的**自建中转服务器**配置区（#28 后续需求，本轮只出无样式骨架）。
 *
 * ## 为什么需要它
 *
 * 现在「手机版走官方中转还是自建中转」只能改 `~/.deva-plus/config.json` 里
 * `remote.bots[platform=web].settings.relayUrl`，而且**必须先完全退出程序**再改——
 * 用户自己搭了华为云中转（https，公网 IP），每次换地址都被逼着退程序手改文件。
 * 这一块就是把那件事搬到界面上：选方式 → 填地址 → 保存并重出二维码。
 *
 * ## 本轮的边界（原型）
 *
 * - **不接 IPC、不写配置**：`mode` / `url` 是本地 `useState`，保存只给一句假成功提示。
 * - 只用现有类名：`.cf-set` / `.cf-set__row` / `.cf-set__label` / `.cf-set__hint` /
 *   `.cf-input` / `.cf-seg` / `.cf-badge` / `.btn` / `.md-code`（命令块与复制按钮都借
 *   对话里代码块那一套，等宽与复制行为不另起一份）。骨架阶段的布局用内联样式，
 *   形态定稿后再收进 CSS。
 * - 命令原文来自 `docs/手机版自建服务器接入说明.md` 第三节，一个字符不改（`<公网IP>` 是占位，照原样留）。
 *
 * ## 折叠区为什么默认收起
 *
 * 「怎么搭」是一次性动作，搭完永远不再看；常驻展开会把「选方式 / 填地址」这两件常做的事
 * 挤到下面。收起态只留一行标题，点开才展开八步。
 */
import { useState } from 'react'
import { Check, ChevronDown, Copy } from 'lucide-react'
import { useI18n } from '../i18n/i18n'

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
  /* 原型：本地状态。真接的时候这两项由 `phone.state` 里的 relayUrl 初始化。 */
  const [mode, setMode] = useState<RelayMode>('official')
  const [url, setUrl] = useState('')
  const [saved, setSaved] = useState('')
  const [open, setOpen] = useState(false)

  const save = (): void => {
    setSaved(t('phone.relay.saved').replace('{url}', url || t('phone.relay.emptyUrl')))
  }

  return (
    <section className="cf-set" aria-label={t('phone.relay.title')} style={{ marginTop: 12 }}>
      <div className="cf-set__row">
        <div className="cf-set__label">
          {t('phone.relay.mode')}
          <span className="cf-set__hint">{t('phone.relay.modeHint')}</span>
        </div>
        <div className="cf-seg" role="radiogroup" aria-label={t('phone.relay.mode')}>
          {(['official', 'self'] as RelayMode[]).map((m) => (
            <button
              key={m}
              role="radio"
              aria-checked={mode === m}
              className={`cf-seg__opt${mode === m ? ' is-on' : ''}`}
              onClick={() => {
                setMode(m)
                setSaved('')
              }}
            >
              {m === 'official' ? t('phone.relay.official') : t('phone.relay.self')}
            </button>
          ))}
        </div>
      </div>

      {/* 官方中转：地址与「怎么搭」都无关，整段不渲染（只留「中转方式」一行）。
          自建才出现地址框与搭建指引——用户要的是「选官方时界面别多出两行废话」。 */}
      {mode === 'self' && (
        <>
          <div className="cf-set__row">
            <div className="cf-set__label">
              {t('phone.relay.url')}
              <span className="cf-set__hint">{t('phone.relay.urlHint')}</span>
            </div>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', width: 'min(440px, 50vw)' }}>
              <input
                className="cf-input"
                style={{ flex: 1, minWidth: 0 }}
                value={url}
                placeholder={t('phone.relay.urlPlaceholder')}
                disabled={mode !== 'self'}
                onChange={(e) => {
                  setUrl(e.target.value)
                  setSaved('')
                }}
              />
              <button className="btn btn--primary btn--sm" disabled={mode !== 'self'} onClick={save}>
                {t('phone.relay.save')}
              </button>
            </div>
          </div>

          {saved && (
            <div className="cf-set__row">
              <span className="cf-set__hint">{saved}</span>
            </div>
          )}

          <div className="cf-set__row">
            <button className="cf-setrow__open" aria-expanded={open} onClick={() => setOpen(!open)}>
              <span className="cf-setrow__name">{t('phone.relay.fold')}</span>
              <span className="cf-setrow__chevron" style={{ transform: open ? 'rotate(180deg)' : undefined }}>
                <ChevronDown size={15} />
              </span>
            </button>
          </div>

          {open && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '0 14px 14px' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span className="cf-set__label">{t('phone.relay.serverTitle')}</span>
                  <span className="cf-set__hint">{t('phone.relay.serverHint')}</span>
                </div>
              </div>
              {STEPS.map((s, i) => (
                <div key={s.title}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <span className="cf-badge">{i + 1}</span>
                    <span className="cf-set__label">{t(`phone.relay.${s.title}`)}</span>
                  </div>
                  <p className="cf-set__hint" style={{ margin: '0 0 6px' }}>
                    {t(`phone.relay.${s.note}`)}
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {s.cmds.map((c) => (
                      <CommandBlock key={c.text.slice(0, 24)} block={c} />
                    ))}
                  </div>
                </div>
              ))}
              <div>
                <span className="cf-set__label">{t('phone.relay.clientTitle')}</span>
                <p className="cf-set__hint" style={{ margin: '4px 0 0' }}>
                  {t('phone.relay.clientText')}
                </p>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}