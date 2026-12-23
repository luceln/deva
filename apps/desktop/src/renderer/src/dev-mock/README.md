# dev-mock —— 让真实 renderer 在纯浏览器里跑起来

## 怎么用

```bash
cd apps/desktop
pnpm dev:renderer          # 只起 renderer，不带 electron
# 然后开 http://127.0.0.1:5173
```

Electron 开发照旧 `pnpm dev`（`electron-vite dev`），两者互不影响。

## 怎么生效

`src/renderer/src/main.tsx` 的**第一个** import 是 `./dev-mock/install`。它做一件事：

```ts
if (window.deva) return   // Electron 里：真实桥已存在，什么都不做
window.deva = createMockDeva()  // 浏览器里：挂假桥
```

只有一个判断条件。**不用** `import.meta.env.DEV`、不用 URL 参数 —— `window.deva` 的有无就是
环境本身（Electron 的 preload 一定会挂它，浏览器一定没有），零开关，生产构建也不会误挂。

## 三个文件

| 文件 | 管什么 |
|---|---|
| `data.ts` | 假数据。字段全部按真实类型抄，见各常量上方注释指向的行号 |
| `board-data.ts` | 看板假数据（`BOARD_CARDS` / `BOARD_META`）。需求 14 张、Bug 4 张，含空列、草稿卡、手工改列卡、超长标题；#96/#97/#98 是三张「区块最近操作时间」三态样板卡（全橙 / 全灰 / 混合+空态） |
| `bridge.ts` | 26 个命名空间的实现 + Proxy 兜底，`createMockDeva()` |
| `install.ts` | 注入 + 时序说明（**为什么必须是第一个 import**） |

## 怎么写「界面 + mock」这条新路

界面原型阶段（见 `notes/proposed/2026-12-17-items-sentence-overview-phase-a.md`）**不接真主进程**：
渲染层新组件读的是本目录 `bridge.ts` 的 `items.overview()` 一下（`itemsOverviewMock()`，[bridge.ts:254](./bridge.ts)）。

- **场景切换**照「看板设置存 localStorage」的先例：种子数据按情景表（`normal` / `empty` / `noCache` / `summarizing` /
  `modelUnavailable` / `error` / `long` / `merged`）在 `bridge.ts` 里选一份返回，情景键写 localStorage（带版本号，旧值自动失效）。
- 预览里切情景的入口（URL 参数或控制台函数）**只留在 dev-mock 里**，产品组件不读它、不认识它；
  产品只消费 `window.deva` 的形状，Electron 里同一份组件走真的 `items:overview`。
- 情景表与字段名**跟协议草案同步**：阶段 B 把 `shared/items-overview.ts` 扩成新协议时，mock 的假数据要一起改
  （mock 是协议的镜子，不是协议本身）。
- 依赖注入：`ItemsOverviewPane` 已接受 `onOpenBoardCard` / `onOpenThread` 回调（[ItemsOverviewPane.tsx:49-50](../redesign/ItemsOverviewPane.tsx)），
  新组件照这个形状收 props，别在里面直接读 `store/chat`。

## mock 必须自带极限样例

**每个界面文本域必须有超长样例**（`.deva/qa/` 下的 `check-mock-extremes.cjs` 判据强制）。正常长度由默认数据覆盖；空态由界面用例覆盖，不要求每个域都有空串样例。

阈值（与手机端 mock 那份 README、`check-mock-extremes.cjs` 统一）：

- 超长 = 中文 **≥60 字**，或一个**无空格长串 ≥40 字符**（URL / 路径 / 文件名）。

为什么要这样：

- 平时 `pnpm dev:renderer` 开预览，看到的是正常长度的数据，**长文本的折行、截断、撑破在这一步根本不会出现**，等真机或用户那边才炸。
- 走查时临时往 `data.ts` 塞一条长样例能验一次，但**不入库**，下次重写 mock 又没了，等于每次重做。
- 固定进默认 mock，等于把「长文本」这一边界状态变成每次预览都跑得出来的常驻用例。

样例写法照 `board-data.ts:1346-1350` 的「超长标题」卡：**边界样例单独成条**，注释写明它在验哪一类边界（卡面 160px 最窄列截断 + 详情页标题换行），不把超长混进正常卡里，免得一个变量干扰别的形态。

新增字段 / 新增模块时，**同一个提交里**把对应的超长样例一起补上，别留到以后。

## ⚠️ 改 `main.tsx` 时要守住的一条

`redesign/shell-common.tsx:37` 有一行**模块级**语句：

```ts
export const IS_MAC = window.deva.platform === 'darwin'
```

模块**求值**时就执行，不是函数体内。ESM 按 import 声明顺序深度优先求值，所以
`./dev-mock/install` 排在第一位才能赶在它前面跑完。挪到 `import { App }` 之后会得到：

```
TypeError: Cannot read properties of undefined (reading 'platform')
```

而且报错位置在 `shell-common.tsx`，很容易被误判成「组件有 bug」。

另外两处看着危险但安全（都在函数体内）：`path-compare.ts:26`、`resizable.tsx:51`（后者还有 try/catch）。

## 首屏必须真实实现的方法（不能靠 Proxy）

Proxy 兜底返回 `Promise.resolve(null)`。对「列表为空」安全，对「`config.getSync()` 返回 null」
就是白屏。所以这些是按各 Provider 的 useEffect 实测出来、逐个写了真实形状的：

```
ThemeProvider   config.getSync().theme             ThemeContext.tsx:26
                window.setOverlaySymbolColor        ThemeContext.tsx:77
I18nProvider    config.getSync().locale             i18n.tsx:31
ModelsProvider  secrets.list / available            models.tsx:173
                config.get()                        models.tsx:195
ExtensionsProv  skills.onChanged / skills.list      extensions.tsx:238
                mcp.onStatus / mcp.list             extensions.tsx:256
                personas.list                       extensions.tsx:294
ProfileProvider profile.get                         profile.tsx:25
ChatProvider    chat.listSessions / onEvent         chat.tsx:1421 / :1648
                chat.onSessionsChanged              chat.tsx:1937
TaskProvider    tasks.list / onChanged              tasks.tsx:51 / :57
WorktreeProv    worktree.list / onChanged / onSize  worktree.tsx:100 / :119 / :133
ChatFirstShell  window.onFullScreen / isFullScreen  ChatFirstShell.tsx:65 / :66
                tasks.onNavigate                    ChatFirstShell.tsx:422
```

## ⚠️ 订阅类方法必须返回函数，否则整棵树会白屏

**这是最坑的一处**：Proxy 兜底返回 `Promise.resolve(null)`，而这样的返回值直接被写进
`useEffect` 的返回位置时，React 会把它当 cleanup 调，报错只有一句
`TypeError: destroy is not a function`（生产版）或 `c2 is not a function`（压缩后），
**完全看不出是谁**，现象是一切换 tab 整个 `#root` 变空。

已实测出的两处（都长得像正常代码，因为真实 preload 确实返回退订函数）：

```ts
// store/remote-sync.ts:36   —— chat 命名空间
useEffect(() => window.deva.chat.onRemoteChange(cb), [])
// features/browser/BrowserCapsule.tsx:93 —— browser 命名空间
useEffect(() => api.onLiveFrame((f) => setFrame(...)), [api])
```

所以 **`chat.onRemoteChange`、`browser.onLiveFrame`** 以及 `browser` 的
`thumbnail / liveStart / liveStop / setPreviewPinned` 都写了真实形状。

**定位手法**（以后再遇到同类崩溃，别靠猜）：从 React fiber 上直接读每个组件的 hook 链里
`{tag, create, destroy}` 节点，打印 `destroy` 不是函数的组件名。

```js
const key = Object.keys(root).find((k) => k.startsWith('__reactContainer$'))
// 遍历 fiber.child / fiber.sibling，读 fiber.memoizedState.next 链上的 effect 节点
```

## 兜底的两层（都必要）

1. **命名空间层**：`window.deva.chat.<没实现的方法>()` → `Promise.resolve(null)`
2. **顶层**：`window.deva.<没列进 25 个的命名空间>` → 同样兜底

第 2 层是实测补上的：只做第 1 层时 `window.deva.notARealNamespace.doStuff()` 直接抛
`TypeError: Cannot read properties of undefined`。兜底节点既能当函数调、又能继续取属性
（`d.foo.bar.baz()` 也返回 null），并特意让 `then` 返回 undefined，避免被 Promise 链误判成 thenable。

## 边界（这是预览，不是测试环境）

- **数据全是假的**，不读 `~/.deva-plus/`，也不落盘。`config.set` 只改内存，刷新页面即回默认。
- 发送消息 / 建任务 / 建工作区一律返回失败或空 —— 预览态没有主进程在跑。
- **不能拿它当验收判据**：`.deva/qa/_render/stub-env.cjs:9-10` 那条原则同样适用 ——
  「桩掉纯函数等于用假逻辑测组件」。这里桩的是 IPC 边界，但 mock 数据本身会成为被测对象。
  要真做验收，走 `.deva/qa/` 的 `runInBrowser()`（单组件 + 真实组件逻辑）。
- 缺数据时界面显示空列表是对的，不要为了「好看」往 `data.ts` 里编造不存在的字段形状。