/**
 * 网页加载失败（did-fail-load / loadURL reject）→ 可读中文提示。
 * 主进程两处都用：browser 工具的导航失败（index.ts）与交付卡「查看原型」打开失败（host.ts 的 openUrlInBrowser）。
 */

const LOAD_ERRORS: Record<string, string> = {
  ERR_NAME_NOT_RESOLVED: '域名解析失败，请检查网址',
  ERR_CONNECTION_REFUSED: '连接被拒绝（服务可能没有启动）',
  ERR_CONNECTION_TIMED_OUT: '连接超时',
  ERR_CONNECTION_RESET: '连接被重置',
  ERR_CONNECTION_CLOSED: '连接被关闭',
  ERR_INTERNET_DISCONNECTED: '网络未连接',
  ERR_ADDRESS_UNREACHABLE: '地址不可达',
  ERR_FILE_NOT_FOUND: '文件不存在',
  ERR_TOO_MANY_REDIRECTS: '重定向次数过多',
  ERR_SSL_PROTOCOL_ERROR: 'SSL 连接失败',
  ERR_PROXY_CONNECTION_FAILED: '代理连接失败',
  ERR_UNSAFE_PORT: '浏览器禁止访问这个端口'
}

/** 截断过长文本（超长时补省略号）；主进程浏览器相关提示 / 摘要共用。 */
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

export function loadErrorText(msg: string): string {
  const code = msg.match(/ERR_[A-Z_]+/)?.[0] ?? ''
  if (code.startsWith('ERR_CERT_')) return `网站证书无效（${code}）`
  return LOAD_ERRORS[code] ? `${LOAD_ERRORS[code]}（${code}）` : `页面加载失败：${clip(msg.split('\n')[0], 120)}`
}
