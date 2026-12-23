import type { PluginOption } from 'vite'

/**
 * #138 阶段 3：PC / 手机两份「原型预览」构建共用的 head 注入。
 *
 * 1) 窄 CSP：原型预览产物是单文件（脚本、样式全部内联），且只读本地 mock、不该发任何请求。
 *    因此把 HTML 里原有的宽 CSP（产品 `index.html` 自带的 `default-src 'self'` 那串）整条去掉，
 *    换上只允许内联脚本/样式、禁止一切网络请求的窄策略。此串已由架构实测：内联 classic + inline module
 *    都能跑，`fetch` 被拦。
 * 2) favicon：去掉 HTML 里原有的 `<link rel="icon">`，统一补 `data:,` 空图标。
 *    原因有两层：① 没有图标时浏览器会自动请求源站根 `/favicon.ico` 而 404（#138 阶段 2 验收 FAIL 的回归项）；
 *    ② 窄 CSP 的 `img-src data: blob:` 不允许加载同目录的 `favicon.svg`，留真图标反而会被拦成 console error。
 *    手机端 `publicDir` 仍保留（`favicon.svg` / PWA 图标照常复制到产物目录供 LAN 托管使用），只是 HTML 不再引用。
 *
 * 只注入到预览构建产物，产品 renderer / mobile 的 index.html 行为不动。
 */
const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'"

/** 去掉 HTML 里已有的 CSP meta（可能跨多行）。 */
function stripExistingCsp(html: string): string {
  return html.replace(/^[ \t]*<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>[ \t]*\r?\n/gim, '')
}

/** 去掉 HTML 里已有的图标 link（窄 CSP 不允许加载外部 svg 图标，统一换成 data:,）。 */
function stripExistingIcons(html: string): string {
  return html.replace(/^[ \t]*<link\b[^>]*\brel\s*=\s*["']?icon["']?[^>]*>[ \t]*\r?\n/gim, '')
}

export function previewHeadPlugin(): PluginOption {
  return {
    name: 'preview-head',
    transformIndexHtml: {
      order: 'post',
      handler(html: string): string {
        const out = stripExistingIcons(stripExistingCsp(html))
        const lines = [
          `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}" />`,
          '<link rel="icon" href="data:," />'
        ]
        return out.replace(/<\/head>/i, `    ${lines.join('\n    ')}\n  </head>`)
      }
    }
  }
}
