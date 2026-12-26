import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { MAX_FRAME_CHARS } from '../../../../shared/remote-web'
import { isPreviewId, isPreviewSessionId, previewDir } from '../../previews'
import type { RawConn, RawSink } from './conn'

/**
 * 内网直连：桌面端自带的 HTTP 服务。托管手机网页（构建产物 out/mobile）、原型预览（DEVA_HOME/previews/<sid>/<id>/）
 * 并在 /ws 上接 WebSocket。
 * 监听全部网卡（手机在同一 Wi-Fi 下扫码即连）；页面只走相对路径，经中转或反代时同样可用。
 */

/** 本机可供局域网访问的 IPv4 地址（常见家用 / 办公网段排前面）：实现在 ./lan.ts，预览 URL 也用它。 */
export { lanAddresses } from './lan'

export interface LanServer {
  port: number
  close(): Promise<void>
}

const PING_EVERY_MS = 30_000

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json'
}

/** 手机网页的静态目录（electron-vite 把主进程打到 out/main，网页构建到 out/mobile）。 */
export function mobileRoot(): string {
  return resolve(join(__dirname, '..', 'mobile'))
}

export function startLanServer(port: number, sink: RawSink): Promise<LanServer> {
  const root = mobileRoot()
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/preview' || path.startsWith('/preview/')) {
      servePreview(req, res)
      return
    }
    serveStatic(root, req, res)
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_CHARS * 3 })

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0]
    // 页面与经中转时一样连 /d/<桌面 id>/ws（局域网只有这一台电脑，不看 id）；/ws 是旧地址。
    if (path !== '/ws' && !/^\/d\/[\w-]{1,64}\/ws$/.test(path)) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, req, sink))
  })

  return new Promise((resolvePromise, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      reject(
        new Error(
          e.code === 'EADDRINUSE'
            ? `端口 ${port} 已被占用，请换一个端口。`
            : e.code === 'EACCES'
              ? `没有权限监听端口 ${port}，请换一个 1024 以上的端口。`
              : `启动内网服务失败：${e.message}`
        )
      )
    })
    server.listen(port, '0.0.0.0', () => {
      server.removeAllListeners('error')
      server.on('error', (e) => console.warn('[remote/web] 内网服务错误：', (e as Error).message))
      resolvePromise({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const ws of wss.clients) ws.terminate()
            wss.close()
            server.close(() => done())
            // 已建立的 keep-alive 连接会让 close 等很久：直接掐断。
            server.closeAllConnections?.()
          })
      })
    })
  })
}

function accept(ws: WebSocket, req: IncomingMessage, sink: RawSink): void {
  const remote = req.socket.remoteAddress ?? '?'
  const conn: RawConn = {
    via: 'lan',
    remote,
    // #203：ws 的 maxPayload 是字节数（密封文本纯 ASCII，字符数 = 字节数）；留 64 字节给信封。
    maxTextChars: MAX_FRAME_CHARS * 3 - 64,
    sendText: (text) => {
      if (ws.readyState === ws.OPEN) ws.send(text)
    },
    close: (code) => ws.close(code ?? 1000)
  }
  const h = sink.attach(conn)
  let alive = true
  const ping = setInterval(() => {
    if (!alive) return ws.terminate()
    alive = false
    ws.ping()
  }, PING_EVERY_MS)
  ws.on('pong', () => (alive = true))
  ws.on('message', (data, isBinary) => {
    if (isBinary) return ws.close(4400, 'binary not allowed')
    h.onText(data.toString())
  })
  ws.on('close', () => {
    clearInterval(ping)
    h.onClose()
  })
  ws.on('error', () => undefined)
}

const NOT_BUILT = 'Deva 手机网页尚未构建（out/mobile 缺失）。'
const PREVIEW_MISSING = '预览不存在或已失效'
/** `/preview/<sid>/<id>[/<rest>]`：两段 id 只认白名单字符（不在这里做目录扫描）。 */
const PREVIEW_ROUTE = /^\/preview\/([^/]+)\/([^/]+)(\/.*)?$/

/** 读请求路径（解码、去掉查询串）。方法不对或编码非法时已回好 405 / 400 并返回 null。 */
function readPath(req: IncomingMessage, res: ServerResponse): string | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end()
    return null
  }
  try {
    return decodeURIComponent((req.url ?? '/').split('?')[0])
  } catch {
    res.writeHead(400).end()
    return null
  }
}

/**
 * 原型预览（#138 阶段 1）：`/preview/<sid>/<id>/...` → `DEVA_HOME/previews/<sid>/<id>/`。
 * 根目录由 previews.ts 的白名单拼出（不是整盘）；穿越校验与 out/mobile 共用 serveFile 的同一套。
 * 没有这个预览（目录或 index.html 缺失）一律 404，不 500。
 */
function servePreview(req: IncomingMessage, res: ServerResponse): void {
  const path = readPath(req, res)
  if (path === null) return
  const m = PREVIEW_ROUTE.exec(path)
  if (!m || !isPreviewSessionId(m[1]) || !isPreviewId(m[2])) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(PREVIEW_MISSING)
    return
  }
  const sid = m[1]
  const id = m[2]
  const rest = m[3]
  const dir = previewDir(sid, id)
  if (!dir || !existsSync(join(dir, 'index.html'))) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(PREVIEW_MISSING)
    return
  }
  // 不带结尾斜杠时补上：页面里的相对路径（./assets/…）要靠它解析到预览目录下，而不是上一层。
  if (rest === undefined) {
    res.writeHead(302, { location: `/preview/${sid}/${id}/` }).end()
    return
  }
  // 元数据（preview.json）含本机路径，gzip 副本（preview.html.gz）是给手机端下载用的附属物：
// 都不经静态路由对外提供（Windows 文件名不分大小写，按小写比）。
  const tail = rest.split('/').pop()?.toLowerCase()
  if (tail === 'preview.json' || tail === 'preview.html.gz') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found')
    return
  }
  serveFile(dir, rest, req, res, { missingStatus: 404, missingText: PREVIEW_MISSING })
}

function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): void {
  const path = readPath(req, res)
  if (path === null) return
  serveFile(root, path, req, res, { missingStatus: 503, missingText: NOT_BUILT })
}

/** 在一个白名单根（out/mobile 或 previews/<sid>/<id>）里按相对路径发文件：防穿越 + 单页回退 + 流式发送。 */
function serveFile(
  root: string,
  relPath: string,
  req: IncomingMessage,
  res: ServerResponse,
  opts: { missingStatus: number; missingText: string }
): void {
  let path = relPath
  if (path === '/' || path === '') path = '/index.html'
  // 反斜杠在 Windows 上是分隔符、在 POSIX 上是合法文件名字符：一律拒掉，免得绕出根目录。
  if (path.includes('\0') || path.includes('\\')) {
    res.writeHead(403).end()
    return
  }
  // `..` 段直接拒：normalize 会把根上的 /.. 折叠成 /，穿越请求就会静默落成 200（单页回退），不如明着 403。
  if (path.split('/').some((seg) => seg === '..')) {
    res.writeHead(403).end()
    return
  }
  // 拼完再 resolve，确保落在 root 之内（防 ../ 穿越）。
  const file = resolve(join(root, normalize(path)))
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403).end()
    return
  }
  let target = file
  if (!existsSync(target) || statSync(target).isDirectory()) {
    // 静态资源缺失 404；其余未知路径回首页（单页应用，以后加前端路由也不用改）。
    if (extname(path)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(path === '/index.html' ? opts.missingText : 'Not found')
      return
    }
    target = join(root, 'index.html')
    if (!existsSync(target)) {
      res.writeHead(opts.missingStatus, { 'content-type': 'text/plain; charset=utf-8' }).end(opts.missingText)
      return
    }
  }
  const ext = extname(target)
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff'
  })
  if (req.method === 'HEAD') return void res.end()
  createReadStream(target)
    .on('error', () => res.destroy())
    .pipe(res)
}
