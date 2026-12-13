/**
 * 把真实 React 组件 SSR 成 HTML，供判据断言。
 *
 * 这是修「假绿判据」的核心基建：以前的 `check-dispatch-card.cjs` 自己拼 HTML 模板串
 * 再断言自己拼的东西——把组件里的「先不用」改成 `DO-NOT-USE` 它仍然全绿。
 * 现在断言的对象是**组件真的渲染出来的 DOM**。
 *
 * 做法：
 *   1. esbuild 把 .tsx 打成 CJS（react 设为 external，避免出现两份 React）
 *   2. 用 alias 把环境入口（i18n / Toast / store）指到 `stub-env.cjs`
 *   3. `renderToStaticMarkup` 出 HTML 字符串
 *
 * 局限（必须知道）：
 *   - SSR 只跑首帧，`useEffect` 不执行 → 卡片的「预览拉取」不会发生。
 *     所以断言初始态（loading）可靠；要测 ready / failed / done 这些**由 effect 驱动**的状态，
 *     用 `renderWith` 传入一个 `useEffect` 立即执行的变体，或直接测组件里的纯函数/分支文本。
 *   - 组件若在某状态下才渲染某段文案，SSR 拿不到，除非那个状态能由 props 直接决定。
 *     判据里凡是「做不到」的都已删掉，不留假断言。
 */
const esbuild = require('esbuild')
const path = require('path')
const fs = require('fs')

const QA = path.join(__dirname, '..')
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
const DIST = path.join(QA, 'dist')

const STUB = path.join(__dirname, 'stub-env.cjs')

/** 需要被桩掉的环境入口（说明符以这些结尾即视为命中） */
const STUB_TARGETS = [
  '/i18n/i18n',
  '/components/ToastProvider',
  '/store/chat',
  '/store/extensions',
  '/store/models',
  '/features/chat/seed-bridge'
]

function stubPlugin() {
  return {
    name: 'stub-env',
    setup(build) {
      build.onResolve({ filter: /(i18n\/i18n|components\/ToastProvider|store\/chat|store\/extensions|store\/models|seed-bridge)$/ }, (args) => {
        const norm = args.path.split('\\').join('/')
        if (!STUB_TARGETS.some((t) => norm.endsWith(t))) return null
        // 只桩产品内的这三处；node_modules 里的同名路径（若有）放过
        if (!args.resolveDir || !args.resolveDir.split('\\').join('/').includes('/apps/desktop/src/renderer/src')) return null
        return { path: STUB }
      })
    }
  }
}

let built = new Set()

/**
 * 打包一个入口（幂等）。
 * @param {string} entry tsx/ts 的绝对路径
 * @param {string} name  产物名（dist/<name>.cjs）
 */
async function buildTsx(entry, name, opts = {}) {
  const out = path.join(DIST, `${name}.cjs`)
  if (built.has(out) && !opts.force) return out
  fs.mkdirSync(DIST, { recursive: true })
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
    plugins: [stubPlugin()],
    logLevel: 'warning'
  })
  built.add(out)
  return out
}

/** react / react-dom 从仓库根解析（判据脚本自身不在 apps/desktop 下） */
function react() {
  return require(path.join(REPO, 'node_modules/react'))
}
function server() {
  return require(path.join(REPO, 'node_modules/react-dom/server'))
}

/**
 * 渲染一个组件为 HTML。
 * @param {string} entry  组件文件绝对路径
 * @param {string} name   产物名
 * @param {string} exportName 组件导出名
 * @param {object} props  props
 */
async function renderComponent(entry, name, exportName, props = {}) {
  const out = await buildTsx(entry, name)
  delete require.cache[require.resolve(out)]
  const mod = require(out)
  const C = mod[exportName]
  if (!C) throw new Error(`${name} 未导出 ${exportName}`)
  const React = react()
  const { renderToStaticMarkup } = server()
  return renderToStaticMarkup(React.createElement(C, props))
}

/** 直接取桩模块（判据用它重置 state / 读 toast 调用记录） */
function stub() {
  return require(STUB)
}

/**
 * 准备打包 i18n 词条（供 stub-env 使用）。
 *
 * `QA_I18N_ENTRY` 可指向一份**替代的词条文件副本**（反向验证用：删掉一个键，
 * 看判据是否变红）。这样注入只发生在副本上，不必改产品源码。
 */
async function ensureMessages() {
  const override = process.env.QA_I18N_ENTRY
  const entry = override ? path.resolve(override) : path.join(SRC, 'i18n/messages.ts')
  const tag = override ? 'messages-override' : 'messages'
  const out = path.join(DIST, `${tag}.cjs`)
  await buildTsx(entry, tag, { force: true })
  return out
}

/**
 * 把 `store/models.tsx` 打一份 CJS，供桩模块透传**真实的纯函数**（findActive 等）。
 * 桩掉纯函数等于用假逻辑测组件，所以这里宁可多打一份。
 */
async function ensureRealModels() {
  const out = path.join(DIST, 'real-models.cjs')
  if (fs.existsSync(out)) return out
  fs.mkdirSync(DIST, { recursive: true })
  await esbuild.build({
    entryPoints: [path.join(SRC, 'store/models.tsx')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
    logLevel: 'warning'
  })
  return out
}

/**
 * 一次性初始化：打完 messages 与目标组件。
 * 返回渲染函数，判据里直接 `const h = await render(props)`。
 */
async function makeRenderer({ entry, name, exportName, props }) {
  await ensureMessages()
  await ensureRealModels()
  const { renderToStaticMarkup } = server()
  const React = react()
  const out = await buildTsx(entry, name)
  delete require.cache[require.resolve(out)]
  const mod = require(out)
  const C = mod[exportName]
  if (!C) throw new Error(`${name} 未导出 ${exportName}`)
  return {
    render: (p = props ?? {}) => renderToStaticMarkup(React.createElement(C, p)),
    React,
    Component: C
  }
}

module.exports = {
  SRC,
  DIST,
  buildTsx,
  renderComponent,
  makeRenderer,
  ensureMessages,
  ensureRealModels,
  stubPlugin,
  stub,
  react,
  server
}