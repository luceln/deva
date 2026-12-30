/**
 * 渲染层组件的「真渲染」桩：让判据能 SSR 出**组件自己产出的 HTML**。
 *
 * ## 桩什么、不桩什么
 *
 * 桩掉的只有 **provider hook**（`useI18n` / `useToast` / `useChatState` / `useChatActions` /
 * `useExtensions` / `useModels` / `useChatStream`）：SSR 里没有那些 Provider，取 context 必抛。
 *
 * **纯函数不桩**：`fill` / `findActive` 这类有真实实现的，一律从被打包的真实模块透传
 * （见文件末尾的 `...realModels()`）。桩掉纯函数等于用假逻辑测组件，那是另一种假绿。
 *
 * 组件的 JSX、它取的文案、它的类名、它的分支逻辑**全是真的**——改一个字符，渲染结果就变。
 *
 * ## 词条从哪来
 * `i18n-zh.cjs` 运行时读 esbuild 打出来的 `dist/messages.cjs`（产品 `messages.ts` 的产物），
 * 不手抄。
 */
const path = require('path')

const DIST = path.join(__dirname, '..', 'dist')

/* ── i18n：走产品同一份词条表 ── */
const i18nZh = require('./i18n-zh.cjs')
const getZh = () => i18nZh.zh

function lookup(cur, parts) {
  for (const p of parts) {
    if (typeof cur !== 'object' || cur === null || !(p in cur)) return null
    cur = cur[p]
  }
  return cur
}

/** 与产品 i18n 的 `t()` 同语义：缺键返回键名本身。 */
function t(key, vars) {
  const zh = getZh()
  const v = lookup(zh, key.split('.'))
  if (typeof v !== 'string') return key
  return vars ? v.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : v
}

function useI18n() {
  return { t, locale: 'zh', setLocale: () => {} }
}
function I18nProvider({ children }) {
  return children
}

/* ── Toast：记录调用，判据可断言「弹没弹、弹的什么」 ──
 *
 * **必须挂在 `globalThis` 上**：判据 `require` 的是本文件的一份实例，而组件里的那份是
 * esbuild 内联进 bundle 的**另一份**实例——两份模块作用域互不相通，各记各的数组。
 * 挂 local 时判据永远读到空数组，于是「断言了 toast 但从没验到」——正是本仓判据假绿的经典形态
 * （2026-12-10 写 `check-card-toast-direction.cjs` 时踩到：`resolveReq` 也是同一个原因）。
 */
const toastCalls = (globalThis.__qaToastCalls ||= [])
function useToast() {
  return {
    show: (o) => {
      toastCalls.push(o)
      return toastCalls.length
    },
    dismiss: () => {},
    clear: () => {}
  }
}
function ToastProvider({ children }) {
  return children
}

/* ── Dialog：confirm 一律返回 true（判据要验「点了之后真发生什么」），调用记录留在 `dialogCalls` ── */
const dialogCalls = (globalThis.__qaDialogCalls ||= [])
/* 判据从页面上下文读调用记录：模块作用域变量在浏览器打包里取不到，挂到 window 上。 */
if (typeof window !== 'undefined') window.__dialogCalls = dialogCalls
function useDialog() {
  return {
    confirm: async (o) => {
      dialogCalls.push(o)
      return true
    },
    alert: async (o) => {
      dialogCalls.push(o)
    },
    prompt: async (o) => {
      dialogCalls.push(o)
      return null
    }
  }
}
function DialogProvider({ children }) {
  return children
}

/* ── store/chat：组件用到的字段给空值（不渲染额外内容，不影响按钮/卡片断言） ── */
let stubState = {
  currentSessionId: 'sess-root',
  streaming: false,
  todos: { active: null },
  pendingInserts: [],
  currentBinding: { model: null },
  sessions: [],
  // #154 起 ModelPanel 改用 allSessions（团队会话不在顶层 sessions 里）；桩得跟上真实 state 形状，
  // 缺了它 SSR 渲 Composer 时 `allSessions.find` 直接抛错。
  allSessions: [],
  brokenModels: []
}
/* 与 `toastCalls` 同一个理由：判据 `setStubAction('resolveReq', …)` 改的是自己那份，
   组件里的那份要真被改到，只能共用 `globalThis` 上的同一张表。 */
const stubActions = (globalThis.__qaStubActions ||= {
  dispatchSession: async () => ({ ok: true, sessionId: 'sess-new' }),
  cancelTodoList: () => {},
  withdrawInserts: () => {},
  stopSubagent: () => {},
  setSessionModel: () => {},
  setSessionEffort: () => {},
  respondDispatch: () => {}
})
function useChatState() {
  return stubState
}
function useChatActions() {
  return stubActions
}
function useChatStream() {
  return { messages: [], streaming: false, reconnecting: null, compacting: false, turnId: null }
}
function setStubState(next) {
  stubState = { ...stubState, ...next }
}
function setStubAction(name, fn) {
  stubActions[name] = fn
}

/* ── extensions：Composer 只用到 skills 清单 ── */
function useExtensions() {
  return { skills: [], personas: [], setSkills: () => {}, refresh: () => {} }
}

/* ── models：只桩 hook；纯函数在下面从真实模块透传 ── */
function useModels() {
  return {
    activeModel: null,
    providers: [],
    setActiveModel: () => {},
    activeEffort: null,
    setActiveEffort: () => {},
    models: [],
    loading: false,
    error: null
  }
}

/**
 * 真实 `store/models` 的纯函数（`enabledLlmGroups` / `findActive` / `hasUsableModel` / `settleRemovedProviders`）。
 * 由 `render-tsx.cjs` 打包成 `dist/real-models.cjs`；拿不到就退化为空对象（判据会显式报错，
 * 不会静默把纯函数变成 undefined 再假装通过）。
 */
function realModels() {
  try {
    const m = require(path.join(DIST, 'real-models.cjs'))
    return {
      enabledLlmGroups: m.enabledLlmGroups,
      findActive: m.findActive,
      hasUsableModel: m.hasUsableModel,
      settleRemovedProviders: m.settleRemovedProviders
    }
  } catch {
    return {}
  }
}

module.exports = {
  t,
  useI18n,
  I18nProvider,
  useToast,
  ToastProvider,
  toastCalls,
  useDialog,
  DialogProvider,
  dialogCalls,
  useChatState,
  useChatActions,
  useChatStream,
  useExtensions,
  useModels,
  setStubState,
  setStubAction,
  ...realModels()
}