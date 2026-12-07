/*
 * 模型提议派发：卡片**按钮级**答复路径的判据（W3）。
 *
 * 核心要证的一件事：**两个按钮点了都会回执**，没有「点了不回」的路径。
 * 模型在 agent-loop 里等这一次答复，`timedWait` **没有超时**（不是「超时兜底」）——
 * 漏回就是永久挂住，只有中止回合或退出应用才解得开。
 *
 * ## 本条判据的范围（别越界，也别以为它管了全部）
 *
 * 只管**按钮级**的两条路径：
 *   - 「建好并进去」成功 → `onRespond(key, sessionId)`
 *   - 「先不用」         → `onRespond(key, null)`
 *
 * **不管**第三条：提交**失败**时也要回执（`onRespond(key, null, r.error)`）。
 * 那条在 `check-dispatch-failure.cjs` 的 A5/A6。实测确认过：把失败分支的回执删掉，
 * 本脚本仍然 ALL PASS（18 项）——它确实不覆盖那条，这是分工，不是漏。
 *
 * ## 做法与局限
 *
 * 从源码里截出 submit / decline 两个函数体做**结构**断言（正则 + 括号配对）。
 * 这是静态判据：它证明「代码里有这个调用」，不证明「运行时真的走到」。
 * 行为级的那一半在 `check-dispatch-card.cjs`（真 SSR 渲染，读组件产出的 DOM）、
 * `check-dispatch-hub.cjs`（真跑总线）与 `check-dispatch-offer.cjs`（真跑 runOfferDispatchTool）里。
 * 同目录的 `check-dispatch-failure.cjs` 也是静态的（结构断言），只补本脚本没覆盖的失败分支。
 *
 * 反向验证：去掉任一处 onRespond 调用，本脚本必须变红。
 *
 * 用法：node check-dispatch-resolve.cjs
 */
const { readFileSync } = require('fs')
const { join, dirname } = require('path')
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const here = dirname(__filename)
const R = join(here, '..', '..', 'apps/desktop/src/renderer/src')
/*
 * 四份源码读进来**立刻剥注释**，而且是逐个剥 —— 本脚本对它们全是 `/re/.test(源码)` 的
 * 正则断言，注释里天然会写出被断言的片段（`dangerouslySetInnerHTML` 就写在 G1 的说明
 * 注释里；卡片 handler 名、store 的 `decided: 'aborted' as const` 同理）。
 *
 * 2026-12-08 之前这里只给 `card` 剥了一份、还只服务 G1 一条断言；其余三份始终是原文，
 * 靠元判据「有一个变量剥了就算过」蒙混过去。T1 收紧成逐个判之后才暴露。
 *
 * 写法必须是「赋值行内带源码路径 + stripComments 包裹」，**不要**包一层
 * `const read = (p) => …; const card = read('a.tsx')`：元判据靠赋值行认变量，
 * 包一层它就认不出，会把整个脚本判成「不对源码做正则断言」而静默跳过。
 */
const card = stripComments(readFileSync(join(R, 'features/chat/DispatchRequestCard.tsx'), 'utf8'))
const blocks = stripComments(readFileSync(join(R, 'features/chat/blocks.tsx'), 'utf8'))
const store = stripComments(readFileSync(join(R, 'store/chat.tsx'), 'utf8'))
const bridge = stripComments(readFileSync(join(R, 'features/chat/seed-bridge.ts'), 'utf8'))

const fails = []
const check = (ok, msg) => { if (!ok) fails.push(msg) }

/** 从源码里取一个箭头函数的完整函数体（按缩进配对，足够稳）。 */
function bodyOf(src, startMarker) {
  const i = src.indexOf(startMarker)
  if (i < 0) return null
  // 从 startMarker 起找到第一个 `{`，再按大括号深度配对
  let j = src.indexOf('{', i)
  if (j < 0) return null
  let depth = 0
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++
    else if (src[k] === '}') {
      depth--
      if (depth === 0) return src.slice(j, k + 1)
    }
  }
  return null
}

const submitBody = bodyOf(card, 'const submit = (): void =>')
const declineBody = bodyOf(card, 'const decline = (): void =>')

/* ── A. 两个按钮各自都有回执路径 ── */
check(!!submitBody, 'A1 找不到 submit 函数体')
check(!!declineBody, 'A2 找不到 decline 函数体')

if (submitBody) {
  // 建好之后必须把新会话 id 回给主进程
  check(
    /if \(pending && onRespond\) onRespond\(key, r\.sessionId\)/.test(submitBody),
    'A3 submit 成功后必须 onRespond(key, sessionId)'
  )
  // 成功分支里，onRespond 必须在 setPhase(done) 之前（模型可能立刻用这个 id）
  const iResp = submitBody.indexOf('onRespond(key, r.sessionId)')
  const iDone = submitBody.indexOf("setPhase({ kind: 'done'")
  check(iResp >= 0 && iDone >= 0 && iResp < iDone, 'A4 回执应先于转终态')
}

if (declineBody) {
  // 「先不用」必须回 null（= declined）
  check(
    /if \(pending && onRespond\) onRespond\(key, null\)/.test(declineBody),
    'A5 decline 必须 onRespond(key, null)'
  )
  /*
   * onRespond 之前只允许一种 return：`if (decided) return`——那是**已经答过就不重复答**的
   * 幂等守卫（防双击发出两次回执），不是漏回。任何别的 return 都意味着有路径不回。
   */
  const before = declineBody.slice(0, declineBody.indexOf('onRespond'))
  const returns = before.match(/\breturn\b/g) || []
  const guards = before.match(/if \(decided\) return/g) || []
  check(returns.length === guards.length, 'A6 decline 里除了「已答过」的幂等守卫，不该有别的 return')
}

/* ── B. 两个按钮都真的接上了 handler ── */
check(/onClick=\{decline\}/.test(card), 'B1 「先不用」按钮必须接 decline')
check(/onClick=\{submit\}/.test(card), 'B2 「建好并进去」按钮必须接 submit')

/* ── C.「先不用」不能被 disabled 锁住 ── */
// 只允许 busy 时禁用；不能因为预览没加载完就锁死（那样模型只能等超时）
const skipBtn = card.match(/<button[^>]*onClick=\{decline\}[^>]*>/)
check(!!skipBtn, 'C1 找不到「先不用」按钮')
if (skipBtn) {
  check(!/disabled=\{[^}]*ready/.test(skipBtn[0]), 'C2 「先不用」不能依赖 ready（预览失败也必须能回绝）')
}

/* ── D. 事件 → block → 渲染，链完整 ── */
check(/case 'dispatch_request':/.test(store), 'D1 store 未处理 dispatch_request 事件')
/*
 * D2 原先用 `[\s\S]{0,300}` 从 case 标签往后扫 300 字符：窗口可能越过本 case 的
 * `return next` 扫到隔壁 case。改成按**结构**截取 —— 从 `case 'dispatch_request':`
 * 到下一个 `case ` 之前就是这条分支的全部代码，与字符数无关。
 */
const d2At = store.indexOf("case 'dispatch_request':")
const d2End = d2At < 0 ? -1 : store.indexOf('case ', d2At + 1)
const d2Seg = d2At < 0 ? '' : store.slice(d2At, d2End < 0 ? store.length : d2End)
check(d2Seg.length > 0 && /pending: true/.test(d2Seg), 'D2 dispatch_request 必须落成 pending:true 的卡（否则不会回执）')
check(/if \(block\.kind === 'dispatch'\)/.test(blocks), 'D3 blocks.tsx 未注册 dispatch 渲染分支')
check(/<DispatchRequestCard[^>]*onRespond=\{onDispatchReq\}/.test(blocks), 'D4 卡片未接 onDispatchReq')
/*
 * D5 原用 400 字符窗口跨过类型成员之间的说明注释才够到 `key: string`。改为按**成员**截取：
 * `kind: 'dispatch'` 到下一个 `kind:` 之间就是这个联合成员的全部字段，剥了注释也不怕变短变长。
 */
const d5At = store.indexOf("kind: 'dispatch'")
const d5End = d5At < 0 ? -1 : store.indexOf('kind:', d5At + 1)
const d5Member = d5At < 0 ? '' : store.slice(d5At, d5End < 0 ? store.length : d5End)
check(d5Member.length > 0 && /key: string/.test(d5Member), 'D5 ChatBlock 缺 dispatch 类型')

/* ── E. 回执真的发到主进程（不是只改界面状态） ── */
check(/respondDispatch/.test(bridge), 'E1 seed-bridge 未封装 respondDispatch')
check(/window\.deva\.chat\.respondDispatch\(r\)/.test(bridge), 'E2 seed-bridge 未真正调用 IPC')
/*
 * E3 原来写的是 `/const respondDispatch = [\s\S]{0,900}A|(B)\)/` —— 那个 `|` 不是
 * 「A 或 B 二选一」的兜底，而是**把整条断言劈成两半**：第一半是「900 字符内出现 A」，
 * 第二半退化成一个裸的 `/\{ key, newSessionId \}\)/`，在文件任何位置命中都算过。
 * 实测：源码里根本没有 `const respondDispatch = `（真实写法带类型标注 `: DispatchReqHandler = `），
 * 这条一直是靠第二半在别处（`respondDispatchBridge(reason ? … : { key, newSessionId })`）
 * 命中才绿的。现在按类型标注定位、按大括号配平取函数体，再在体内断言完整转发形态。
 */
const e3At = store.indexOf('const respondDispatch: DispatchReqHandler =')
const e3Arrow = e3At < 0 ? -1 : store.indexOf('=>', e3At)
const e3Brace = e3Arrow < 0 ? -1 : store.indexOf('{', e3Arrow)
const e3Body = e3Brace < 0 ? '' : sliceBraced(store, e3Brace) ?? ''
check(
  /respondDispatchBridge\(reason \? \{ key, newSessionId, reason \} : \{ key, newSessionId \}\)/.test(e3Body),
  'E3 store 的 respondDispatch 未把 {key,newSessionId} 转给 IPC 桥（本处只验转发；卡片失败分支让不让 reason 出门归 check-dispatch-failure 的 A5）'
)
// 转发层里 reason 的形状必须存在（否则桥收到没有 reason 的回执，主进程读不到第三态）
check(
  /reason \? \{ key, newSessionId, reason \} : \{ key, newSessionId \}/.test(store),
  'E4 store 转发层缺「有 reason 才带 reason」的形状（本处只验形状，不验失败分支是否真的传了值）'
)

/* ── F. 两种触发共用同一组件（不是两套） ── */
const cardDefs = [...card.matchAll(/export function DispatchRequestCard/g)].length
check(cardDefs === 1, `F1 应只有一个 DispatchRequestCard 定义，实际 ${cardDefs}`)
check(/block\?:/.test(card), 'F2 组件应通过可选 block 支持模型提议与用户自开两种来源')
check(/pending = block\?\.pending === true/.test(card), 'F3 应由 block.pending 区分「有模型在等」')

/* ── G. 模型给的文案按纯文本处理（不当 HTML 渲染） ── */
/* `card` 读取时已剥注释（注释里就写着「绝不用 dangerouslySetInnerHTML」）。
   这里不再单独再剥一遍：同一份源码用两种剥法，会让人以为这条断言特殊，其实是全局口径。 */
check(!/dangerouslySetInnerHTML/.test(card), 'G1 不应用 dangerouslySetInnerHTML 渲染模型文案')
check(/const question = block\?\.summary/.test(card), 'G2 卡上问句应取模型的 summary')
check(/const hint = block \? block\.hint/.test(card), 'G3 灰字应取模型的 hint（空串=不显示）')

/* ── H. 别处答复（手机端）也能收敛 ── */
/*
 * H1 的这个分支是**无花括号的单语句 if**（`if (…)
  return { … }`），配平取不到块，
 * 所以按「语句边界」截：从条件到紧随其后的 `return b`（同一个 map 回调的兜底返回）。
 * 原来的 200 字符窗口会越过这条 if，扫到文件别处的 `decided: ev.newSessionId`。
 */
const h1At = store.indexOf("ev.kind === 'dispatch' && b.kind === 'dispatch'")
const h1End = h1At < 0 ? -1 : store.indexOf('return b', h1At)
const h1Seg = h1At < 0 ? '' : store.slice(h1At, h1End < 0 ? store.length : h1End)
check(h1Seg.length > 0 && /decided: ev\.newSessionId/.test(h1Seg), 'H1 interaction_resolved 缺 dispatch 分支（手机端答复后桌面卡会一直待处理）')

if (fails.length) {
  console.log('FAIL')
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
}
console.log(`ALL PASS（${18} 项）`)
