/**
 * 日志脱敏：把日志文本里不该外流的凭据与身份信息替换成占位符。**纯函数**，无 I/O。
 *
 * 两处调用：写盘前（落盘即干净）与导出时再跑一遍（防旧文件 / 漏网）。
 * 规则只认「形状」不认来源，所以每条都是确定性的：同样的输入永远得到同样的输出。
 *
 * 不做的：不尝试解 base64 / 压缩内容；不解析 HTML。日志是纯文本，这些形状覆盖不到的东西
 * 应当在上游不入日志（见 `app-log.ts` 的调用约定）。
 */

/** 单条脱敏规则：在整段文本上做替换。 */
interface RedactRule {
  name: string
  pattern: RegExp
  replace: string
}

const RULES: RedactRule[] = [
  // `Authorization: Bearer …` / `Authorization: Basic …` / `authorization=`
  { name: 'authorization-header', pattern: /\b(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s,;"']+/gi, replace: '$1***' },
  // `x-api-key: …` / `api-key=…` / `apikey=…`
  { name: 'api-key-header', pattern: /\b((?:x-api-key|api-key|apikey|api_key)\s*[:=]\s*)[^\s,;"']+/gi, replace: '$1***' },
  // 裸 `Bearer <token>`
  { name: 'bearer', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, replace: 'Bearer ***' },
  // `sk-…` 类密钥（OpenAI / Anthropic `sk-ant-…` / `sk-proj-…` 都落在这里）
  { name: 'sk-key', pattern: /\bsk-[A-Za-z0-9_-]{8,}/g, replace: 'sk-***' },
  // GitHub 个人访问令牌
  { name: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g, replace: 'gh-***' },
  // URL 查询串里的 token / key / secret / password
  {
    name: 'url-query-secret',
    pattern: /([?&](?:token|key|secret|password|passwd|api_key|apikey|access_token|auth|sig)=)[^&\s"']+/gi,
    replace: '$1***'
  },
  // Windows 用户目录：`C:\Users\<名>\…` → `~\…`
  { name: 'win-user-path', pattern: /([A-Za-z]:\\Users\\)[^\\\s"']+/gi, replace: '~' },
  // POSIX 用户目录：`/home/<名>/…`、`/Users/<名>/…` → `~/…`
  { name: 'posix-user-path', pattern: /(\/(?:home|Users)\/)[^/\s"']+/g, replace: '~' },
  // 邮箱
  { name: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, replace: '***@***' }
]

/** 把一段日志文本里的凭据、路径用户名、邮箱换成占位符。 */
export function redact(text: string): string {
  if (typeof text !== 'string' || !text) return ''
  let out = text
  for (const r of RULES) out = out.replace(r.pattern, r.replace)
  return out
}

/**
 * 递归脱敏一个附加字段对象（日志的 `extra`）：字符串值走 `redact`，其余原样。
 * 数组 / 嵌套对象按深度递归；非字符串标量（数字 / 布尔 / null）直接返回，不转成字符串。
 */
export function redactValue(v: unknown): unknown {
  if (typeof v === 'string') return redact(v)
  if (Array.isArray(v)) return v.map(redactValue)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = redactValue(val)
    return out
  }
  return v
}
