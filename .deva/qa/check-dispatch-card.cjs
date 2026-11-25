/*
 * 派发确认卡：**真渲染**判据（W3）。
 *
 * ## 为什么重写
 *
 * 旧版（278 行）在脚本里自己拼 `card({items,dropped,...})` 模板串、再断言自己拼的东西，
 * **从不读组件**。实测：把 `DispatchRequestCard.tsx` 的「先不用」改成 `DO-NOT-USE`，
 * 旧判据仍然 `ALL PASS（5 态）`——它测的是脚本自己，不是产品。假绿比没有更危险。
 *
 * 现在：esbuild 打包真实 .tsx → `react-dom/server` 渲出组件**自己产出的 DOM** → 断言那个 DOM。
 * 环境入口（i18n / Toast / store）由 `_render/stub-env.cjs` 桩掉，组件本身是真的。
 *
 * ## 能测什么、测不了什么（明说，不留假断言）
 *
 * 能测（SSR 首帧即可决定）：
 *   - 待处理态（pending）：问句 / 灰字取模型原文、两个按钮的文字与形态、无内联样式等硬规矩
 *   - 四种终态（accepted / declined / failed / aborted）：各显示各的文案，互不冒充
 *   - 用到的 i18n 键是否真实存在（`t()` 缺键会把键名画到界面上）
 *
 * **测不了的（已删）**：
 *   - 视觉间距 / 颜色 → 那是浏览器截图的事，不是静态判据能断言的东西。
 *
 * **清单的四条已补上，但不在这里**：清单只在 `phase.kind === 'ready'` 时渲染，
 * ready 由 `useEffect` 里的异步预览决定，SSR 不跑 effect —— 所以本判据（SSR）看不到。
 * 上一轮因此删了它们。现在改由 `check-dispatch-seed-ui.cjs` 用**真浏览器**跑 effect 覆盖
 * （3 行 3 勾全选 / 取消一条 / 徽标计数 / 「还有 N 条未列出」）。
 * 这里删掉不是「测不了」，是「换到能测的地方去了」。
 *
 * ## 用法
 *   node check-dispatch-card.cjs
 *   node check-dispatch-card.cjs --html   额外写出 dispatch-card-states.html（真渲染产物）
 */
const { writeFileSync, readFileSync } = require('fs')
const { join, dirname } = require('path')

const here = dirname(__filename)
const R = join(here, '..', '..', 'apps/desktop/src/renderer/src')
const render = require('./_render/render-tsx.cjs')

const fails = []
let total = 0
function check(cond, msg) {
  total++
  if (!cond) fails.push(msg)
}

/**
 * 产品组件（判据要守的**真身**）。P1 比对的就是这个路径，与下面 `ENTRY` 解耦——
 * 即使将来给 `ENTRY` 加了「指向副本」的开关，P1 仍然盯产品文件。
 */
const CARD = join(R, 'features/chat/DispatchRequestCard.tsx')
/** 实际拿来渲染的入口。默认就是产品文件；注入验证时才会指向副本。 */
const ENTRY = process.env.QA_CARD ? process.env.QA_CARD : CARD

/** 组件里的静态文案（问句/灰字由 props 给，这里给一组固定的模型原文用作探针） */
const SUMMARY = 'PROBE-SUMMARY-带这些结论去新工作区？'
const HINT = 'PROBE-HINT-第三四轮定下的做法'

function blockFor(decided, failReason) {
  return {
    kind: 'dispatch',
    key: 'key-probe',
    summary: SUMMARY,
    hint: HINT,
    pending: true,
    ...(decided ? { decided } : {}),
    ...(failReason ? { failReason } : {})
  }
}

async function main() {
  const { makeRenderer, SRC } = render
  /*
   * P1 自证：跑之前先记产品文件的 md5，结束时核对一致。
   *
   * 守的是「判据断言的是没被换过的东西」。有它才敢说「渲染值来自产品组件」——
   * 判据期间若有人（或某个注入脚本）把组件换成了副本，这里直接红，
   * 不会拿副本的渲染结果冒充产品行为。
   */
  const { createHash } = require('crypto')
  const cardMd5 = createHash('md5').update(readFileSync(CARD)).digest('hex')

  const { render: renderCard } = await makeRenderer({
    entry: ENTRY,
    name: 'dispatch-card',
    exportName: 'DispatchRequestCard'
  })

  /* ── 一、待处理态（pending）：结构 + 文案 + 硬规矩 ── */
  const pending = renderCard({ block: blockFor(null) })

  check(/class="msg__mount"/.test(pending), `pending: 缺 .msg__mount 外壳（产品既有卡壳）`)
  check(/msg__mount-actions-end/.test(pending), `pending: 缺 .msg__mount-actions-end`)
  check(pending.includes(SUMMARY), `pending: 问句应取模型给的 summary（探针值没上屏）`)
  check(pending.includes(HINT), `pending: 灰字应取模型给的 hint（探针值没上屏）`)
  check(!pending.includes('新建工作区并带上这段讨论？'), `pending: 有模型 summary 时不该回落到默认问句`)

  /* 两按钮用词。
   *
   * **期望值必须写死字面量，不能从产品词条取。** 上一版是
   * `const t = zh.chat.dispatch` 再 `pending.includes(t.skip)`——渲染值来自
   * `messages.ts`、期望值也来自 `messages.ts`，把词条改成 `ZZZ_PROBE` 时两边一起变，
   * 断言恒真（实测 58 项照样 ALL PASS）。那种写法看着「不手抄、永远跟产品同步」，
   * 实际是自证：它只能证明「渲染用了词条表」，证明不了「渲染出的字是这两个字」。
   *
   * 写死的代价是词条改文案时这里会红——**那是应该红**：用户能看见的字变了，
   * 就得有人确认一次「是有意改的」。这正是判据要拦的事。
   *
   * 失败时打出实际渲染到的按钮文字，不然只说「应为先不用」看不出到底变成了什么。
   */
  const buttonTexts = [...pending.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]*>/g, '').trim()
  )
  const expectBtn = (want) => {
    const ok = buttonTexts.includes(want)
    check(ok, `pending: 应有按钮「${want}」（写死字面量，不从词条取） :: 实际按钮=${JSON.stringify(buttonTexts)}`)
  }
  expectBtn('先不用')
  expectBtn('建好并进去')
  check(!pending.includes('>取消<') && !pending.includes('>确定<'), `pending: 不该出现「取消 / 确定」`)

  /* 按钮形态：两个都是 .btn，右颗是 primary；不许用二开自造的 .cf-btn */
  const btnCount = (pending.match(/class="btn btn--sm/g) || []).length
  check(btnCount === 2, `pending: 两个按钮都应是 .btn btn--sm（实际 ${btnCount} 个）`)
  check(/btn btn--sm btn--primary/.test(pending), `pending: 「建好并进去」应是主按钮 btn--primary`)
  check(!/cf-btn/.test(pending), `pending: 不该用二开自造的 .cf-btn`)

  /* 硬规矩（在真实 DOM 上验，不是模板串） */
  check(!/style="/.test(pending), `pending: 出现内联样式`)
  check(!/vertical-align/.test(pending), `pending: 出现 vertical-align（图标对齐该用 flex）`)
  check(!/<details|<summary/.test(pending), `pending: 用了原生 details/summary（渲染层全库 0 处）`)
  check(/<svg[^>]*class="lucide/.test(pending), `pending: 卡头应带真实图标（lucide svg 未渲染出来）`)

  /* ── 二、四种终态：各说各的，不互相冒充 ── */
  const accepted = renderCard({ block: blockFor('accepted') })
  const declined = renderCard({ block: blockFor('declined') })
  const failed = renderCard({ block: blockFor('failed', 'PROBE-REASON-工作区被占用了') })
  const aborted = renderCard({ block: blockFor('aborted') })

  for (const [name, h] of [
    ['accepted', accepted],
    ['declined', declined],
    ['failed', failed],
    ['aborted', aborted]
  ]) {
    check(/class="msg__mount is-decided/.test(h), `${name}: 终态应有 is-decided`)
    // 终态不该再有可点按钮（点第二次没人接）
    check(!/<button[^>]*>(先不用|建好并进去)/.test(h), `${name}: 终态不该还留着可点按钮`)
  }

  /*
   * 四态的期望文案一律**写死字面量**，不从产品词条取（理由同上：取自词条就是自证）。
   * 这里同时把「不回落」的否定断言也写成字面量——用 `t.failedBody` 当否定基准的话，
   * 词条一改，否定断言跟着改，就永远否不掉东西。
   */
  check(accepted.includes('is-ok'), `accepted: 应带 is-ok（成功态样式）`)
  check(declined.includes('已跳过'), 'declined: 应显示「已跳过」')
  check(declined.includes('先不用'), 'declined: 徽标应为「先不用」')
  check(declined.includes('这次没有新建工作区，继续在当前对话里。'), 'declined: 应显示 declinedBody 原文')

  check(failed.includes('没有建成'), 'failed: 应显示「没有建成」')
  check(failed.includes('失败'), 'failed: 徽标应为「失败」')
  /* 关键：失败原因是主进程原文，必须原样上屏（不能被固定文案盖掉） */
  check(failed.includes('PROBE-REASON-工作区被占用了'), `failed: 必须原样显示 failReason（原因被吞了）`)
  check(
    !failed.includes('这次没能新建工作区，可以再试一次。'),
    'failed: 有 failReason 时不该回落到固定文案 failedBody'
  )

  check(aborted.includes('已中止'), 'aborted: 标题应为「已中止」')
  check(aborted.includes('这一轮已停止，没有再新建工作区。'), 'aborted: 应显示 abortedBody 原文')

  /*
   * 四态文案两两不同 —— 把 aborted 画成「先不用」是这次要防的核心缺陷
   * （主进程 DispatchOutcome 把 aborted 与 declined 分开，界面也必须分开）。
   *
   * **按字段精确相等**，不用 `includes` 子串：整段文本 `!==` 只要求「有一处不同」，
   * 只改 aborted 标题、徽标仍写「先不用」的话，整段仍然不同 → 判据全绿。
   * 那正是要防的缺陷（中止冒充用户拒绝）。三个字段各自单独比，任一字段被冒充就红。
   */
  const field = (h, cls) => {
    const m = h.match(new RegExp(`<span class="${cls}"[^>]*>([\\s\\S]*?)</span>`))
    return m ? m[1].replace(/<[^>]*>/g, '').trim() : null
  }

  /** 标题 / 徽标 / 正文各取一次（徽标与正文的容器不同，正则分开写）。 */
  const pick = (h) => {
    const title = field(h, 'msg__mount-title')
    const badge = h.match(/<span class="msg__mount-badge[^"]*"[^>]*>([\s\S]*?)<\/span>/)
    const body = h.match(/<div class="msg__mount-body[^"]*"[^>]*>\s*<span>([\s\S]*?)<\/span>/)
    return {
      title,
      badge: badge ? badge[1].replace(/<[^>]*>/g, '').trim() : null,
      body: body ? body[1].replace(/<[^>]*>/g, '').trim() : null
    }
  }
  const states = {
    accepted: pick(accepted),
    declined: pick(declined),
    failed: pick(failed),
    aborted: pick(aborted)
  }

  // 先保证三字段都取到了：取不到时后面「两两不同」会退化成 null !== null 的假通过。
  for (const [name, f] of Object.entries(states)) {
    check(
      f.title !== null && f.badge !== null && f.body !== null,
      `${name}: 终态三字段（标题/徽标/正文）都应渲染出来`,
      `title=${JSON.stringify(f.title)} badge=${JSON.stringify(f.badge)} body=${JSON.stringify(f.body)}`
    )
  }

  const pairs = [
    ['declined', 'aborted'],
    ['declined', 'failed'],
    ['failed', 'aborted'],
    ['accepted', 'aborted'],
    ['accepted', 'declined'],
    ['accepted', 'failed']
  ]
  for (const [a, b] of pairs) {
    for (const k of ['title', 'badge', 'body']) {
      check(
        states[a][k] !== null && states[a][k] !== states[b][k],
        `${a} 与 ${b} 的 ${k} 不应相同（会把中止/失败画成用户拒绝） :: ${JSON.stringify(states[a][k])} vs ${JSON.stringify(states[b][k])}`
      )
    }
  }
  check(
    !states.aborted.badge.includes('先不用') && !states.aborted.body.includes('先不用'),
    'aborted: 徽标与正文都不该出现「先不用」（中止不是用户选择）'
  )

  /* ── 三、用到的 i18n 键必须真实存在 ──
   * `t()` 缺键返回键名本身，界面就会直接显示 `chat.xxx.yyy`。
   * 从组件源码抓 `t('...')` 调用，逐个查产品词条表。 */
  const src = readFileSync(CARD, 'utf8')
  const keys = [...src.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1])
  const uniq = [...new Set(keys)]
  const zh = require(join(here, '_render/i18n-zh.cjs')).zh
  const has = (k) => {
    let cur = zh
    for (const p of k.split('.')) {
      if (typeof cur !== 'object' || cur === null || !(p in cur)) return false
      cur = cur[p]
    }
    return typeof cur === 'string'
  }
  const missing = uniq.filter((k) => !has(k))
  /*
   * `t()` 缺键会直接把键名画到界面上（`i18n.tsx` 的 `resolve()` 里 `return key`），
   * 用户就会看到 `chat.tool.completed` 这种原文。所以这里**不留白名单**：
   * 任何一个用到的键不存在都必须红。
   *
   * 历史：这里曾有一份 KNOWN_MISSING 白名单把两个真缺陷盖住（chat.tool.completed /
   * chat.dispatch.doneAccepted），导致「成功建好」的卡把键名显示给用户而判据全绿。
   * 白名单式「已知问题」等于自己给自己开免责，比假绿更糟——补上词条，删掉白名单。
   */
  check(missing.length === 0, `用到了不存在的 i18n 键（t() 会把键名直接显示给用户）：${missing.join(', ')}`)

  /* ── 四、自造类名（只看 CSS，这条不依赖渲染） ── */
  const css = readFileSync(join(R, 'features/chat/dispatch-card.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const selfMade = [...css.matchAll(/\.([a-z][a-zA-Z0-9_-]*)/g)].map((m) => m[1])
  // 允许产品既有前缀/类：cf-* / is-* / msg__mount*（卡壳与正文行）
  const bad = selfMade.filter(
    (c) =>
      !c.startsWith('proto-') && !c.startsWith('cf-') && c !== 'is-open' && c !== 'is-off' && c !== 'msg__mount' && c !== 'msg__mount-body'
  )
  check(bad.length === 0, `自造类名未加 proto- 前缀：${[...new Set(bad)].join(', ')}`)

  /* ── 输出 ── */
  if (process.argv.includes('--html')) {
    const states = [
      ['待处理（模型提议）', pending],
      ['accepted 已建好', accepted],
      ['declined 先不用', declined],
      ['failed 没有建成', failed],
      ['aborted 已中止', aborted]
    ]
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>派发卡 · 真渲染</title>
<style>${readFileSync(join(R, 'styles/tokens.css'), 'utf8')}
${readFileSync(join(R, 'styles/app.css'), 'utf8')}
${readFileSync(join(R, 'redesign/redesign.css'), 'utf8')}
${readFileSync(join(R, 'features/chat/dispatch-card.css'), 'utf8')}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font-family:var(--font-ui,system-ui,sans-serif)}
.demo{max-width:720px;margin:0 0 36px}.demo h2{font-size:13px;margin:0 0 10px;color:var(--fg-muted)}
</style></head><body>
${states.map(([label, h]) => `<section class="demo"><h2>${label}</h2>${h}</section>`).join('\n')}
</body></html>`
    const out = join(here, 'dispatch-card-states.html')
    writeFileSync(out, html, 'utf8')
    console.log('HTML: ' + out)
  }

  /*
   * P1 自证：产品组件 md5 在判据期间没变，**而且**这次渲染的就是产品文件本身。
   *
   * 两条缺一不可：
   *  - md5 前后一致 → 判据期间没人偷偷换文件；
   *  - `ENTRY` 就是 `CARD` → 现在跑的确实是真身，不是 `QA_CARD` 指向的副本。
   * 只留前一条的话，用 `QA_CARD=某个副本` 跑时它照样绿，而那正是要防的「拿副本冒充产品」。
   * （`QA_CARD` 存在的意义是做反向验证：那条路径下 P1 应当**红**，提醒你看的是副本的结果。）
   */
  const cardMd5After = createHash('md5').update(readFileSync(CARD)).digest('hex')
  check(
    cardMd5After === cardMd5,
    `P1a 产品 DispatchRequestCard.tsx 在判据期间未被改动 :: ${cardMd5} → ${cardMd5After}`
  )
  check(
    ENTRY === CARD,
    `P1b 渲染入口就是产品文件（不是 QA_CARD 指向的副本） :: ENTRY=${ENTRY}`
  )

  if (fails.length) {
    console.log('FAIL')
    for (const f of fails) console.log('  ✗ ' + f)
    process.exit(1)
  }
  console.log(`ALL PASS（${total} 项，真渲染）`)
}

function zhValue(zh, k) {
  let cur = zh
  for (const p of k.split('.')) cur = cur[p]
  return cur
}

main().catch((e) => {
  console.error(e)
  process.exit(3)
})