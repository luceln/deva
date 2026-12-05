/**
 * 派发卡的**清单界面**判据（真浏览器跑交互）。
 *
 * ## 为什么单独一条
 * `check-dispatch-card.cjs` 用 SSR，`useEffect` 不执行，所以那张清单（3 行可勾选、
 * 徽标计数、「还有 N 条未列出」）在 SSR 里根本不存在。上一轮因此把这 4 条断言删了。
 * 删的理由（不跑 effect / `SeedRow` 未导出）都对，但结论错了：把同一个组件打进浏览器
 * bundle、让 React 真跑 effect，就能测。本判据补的就是这一块。
 *
 * ## 测什么（AC4：用户能挑上下文，且知道有多少没列出来）
 *   S1 清单渲染出 N 行、N 个勾选框，默认全勾（用户拍板「默认全带」）
 *   S2 默认收起（卡上先只看结论），点开才出清单
 *   S3 取消一行 → 该行变灰划掉、勾选框变未选、徽标计数减一
 *   S4 droppedCount > 0 → 明说「还有 N 条未列出」（静默丢会让人以为全在这儿了）
 *
 * ## 反向验证（验收标准）
 *   `--reverse` 在**副本**上注入：删掉 dropped 提示那一段，S4 必须变红。
 *   副本写进临时目录，跑完即删；产品文件一个字节不动（脚本末尾核对 md5）。
 *
 * ## 成本
 * 起一次无头 Chrome + 一次 esbuild，约 3-5 秒。所以不进 `pnpm check` 默认队列，
 * 单独挂 `pnpm check:dispatch-ui`（见 package.json）。
 *
 * 用法：node check-dispatch-seed-ui.cjs [--reverse]
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src/renderer/src')
/**
 * 被测组件。默认读产品文件；`QA_CARD` 可指向一份**副本**（用于反向验证：
 * 把 `keptCount` 固定成常量、删掉某段渲染等，注入只发生在副本上，产品源码不动）。
 * 副本要放在产品同目录（组件的相对 import 才能解析）。
 */
const CARD = process.env.QA_CARD ? path.resolve(process.env.QA_CARD) : path.join(SRC, 'features/chat/DispatchRequestCard.tsx')

const reverse = process.argv.includes('--reverse')

const ok = (label, detail) => console.log(`  PASS ${label}${detail === undefined ? '' : ' :: ' + detail}`)
const bad = (label, detail) => console.log(`  FAIL ${label}${detail === undefined ? '' : ' :: ' + detail}`)
let pass = 0
let fail = 0
const check = (cond, label, detail) => {
  if (cond) {
    pass++
    ok(label, detail)
  } else {
    fail++
    bad(label, detail)
  }
}

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')

/**
 * 浏览器入口。`PREVIEW` 里的 3 条 + droppedCount 5 是判据自己给的**主进程侧数据**
 * （桩的是 IPC 边界，不是组件逻辑）；组件拿到它之后怎么渲染、怎么计数、怎么勾选，全是真的。
 */
function entrySource(cardPath) {
  return [
    "import React from 'react'",
    "import { createRoot } from 'react-dom/client'",
    `import { DispatchRequestCard } from ${JSON.stringify(cardPath.split(path.sep).join('/'))}`,
    '',
    'const PREVIEW = {',
    '  revision: 7,',
    '  items: [',
    "    { id: 'a:1', text: '要带过去的结论一', fullLength: 8 },",
    "    { id: 'a:2', text: '要带过去的结论二', fullLength: 8 },",
    "    { id: 'a:3', text: '要带过去的结论三', fullLength: 8 }",
    '  ],',
    '  droppedCount: 5',
    '};',
    '// 主进程 IPC 边界：判据自己给数据，不连真主进程',
    '(window as any).deva = { chat: { seedPreview: async () => PREVIEW, respondDispatch: async () => {} } };',
    'const block = { kind: "dispatch", key: "k1", summary: "S", hint: "H", pending: true }',
    "createRoot(document.getElementById('root') as HTMLElement).render(",
    '  <DispatchRequestCard block={block as any} pending onRespond={() => {}} onClose={() => {}} />',
    ')'
  ].join('\n')
}

async function main() {
  const { runInBrowser } = require('./_render/browser-run.cjs')
  const before = md5(CARD)
  console.log(`\n== 派发卡清单界面（真浏览器跑 effect）==`)
  console.log(`  DispatchRequestCard.tsx md5 = ${before}${reverse ? '（--reverse：在副本上注入）' : ''}`)

  /* ── 反向验证：在副本上删掉 dropped 提示 ── */
  let entry = CARD
  if (reverse) {
    const src = fs.readFileSync(CARD, 'utf8')
    const anchor = "{dropped > 0 && <p className=\"cf-setrow__note--warn\">{fill(t('chat.dispatch.ctxDropped'), dropped)}</p>}"
    if (!src.includes(anchor)) {
      console.log(`  FAIL R0 注入锚点未找到（产品代码已改？本判据需同步）`)
      process.exitCode = 1
      return
    }
    /*
     * 副本必须落在**产品同目录**：组件用了 `../../i18n/i18n` 这类相对 import，
     * 放到临时目录就全部解析不到（esbuild 的 alias 只认已知的入口后缀）。
     * 跑完立刻删；`R1` 与末尾的 md5 核对保证产品文件本身没被改动。
     */
    const dir = path.dirname(CARD)
    const copy = path.join(dir, `.DispatchRequestCard.qa-inject-${process.pid}.tsx`)
    fs.writeFileSync(copy, src.replace(anchor, '{false && null}'))
    entry = copy
    console.log(`  注入：删掉「还有 N 条未列出」渲染 → 副本 ${path.basename(copy)}`)
    process.on('exit', () => fs.rmSync(copy, { force: true }))
  }

  const { result, pageErrors } = await runInBrowser({
    entry,
    entrySource: entrySource(entry),
    tag: 'seed-ui',
    drive: async (page) => {
      /*
       * 交互步骤的超时**不直接抛**：抛了会让 `runInBrowser` 整体失败，
       * 已经采到的数据（初始徽标、清单行数…）随异常一起丢掉，最后只剩一行 ERR。
       * 所以每步自己记失败原因，把能采到的都采下来，交给断言阶段一起报。
       */
      const stepErrors = []
      const step = async (label, fn) => {
        try {
          await fn()
        } catch (e) {
          stepErrors.push(`${label}：${(e && e.message) || e}`)
        }
      }
      // 每一步失败后仍尽量往下走（后续步骤也许还能采到东西），只是标记出问题的那步
      const snapshot = () =>
        page.evaluate(() => {
          const boxes = [...document.querySelectorAll('.proto-seed__item input[type=checkbox]')]
          const items = [...document.querySelectorAll('.proto-seed__item')]
          const head = document.querySelector('.proto-seed__head')
          const note = document.querySelector('.cf-setrow__note--warn')
          return {
            expanded: head ? head.getAttribute('aria-expanded') : null,
            rows: items.length,
            boxes: boxes.length,
            checked: boxes.filter((b) => b.checked).length,
            badge: (document.querySelector('.cf-badge') || {}).textContent || '',
            noteText: note ? note.textContent.trim() : null,
            secondOff: items[1] ? items[1].classList.contains('is-off') : null,
            firstOff: items[0] ? items[0].classList.contains('is-off') : null,
            rowTexts: items.map((li) => li.textContent.trim())
          }
        })

      // 首帧 + effect：等清单徽标出现（说明 ready 态已到）
      let initial = await snapshot()
      if (!initial.badge) {
        await step('等待预览就绪（.cf-badge）', () =>
          page.waitForFunction(() => !!document.querySelector('.cf-badge'), { timeout: 8000 })
        )
        initial = await snapshot()
        if (!initial.badge) {
          const dbg = await page.evaluate(() => (document.getElementById('root') || {}).innerHTML || '')
          console.log('  [debug] root.innerHTML =', JSON.stringify(String(dbg).slice(0, 500)))
        }
      }

      // 展开清单
      await step('展开清单', async () => {
        await page.evaluate(() => {
          const head = document.querySelector('.proto-seed__head')
          if (head) head.click()
        })
        await page.waitForFunction(() => document.querySelectorAll('.proto-seed__item').length > 0, { timeout: 5000 })
      })
      const opened = await snapshot()

      // 取消第二条
      await step('取消第二条', async () => {
        await page.evaluate(() => {
          const boxes = [...document.querySelectorAll('.proto-seed__item input[type=checkbox]')]
          if (boxes[1]) boxes[1].click()
        })
        await page.waitForFunction(
          () => {
            const boxes = [...document.querySelectorAll('.proto-seed__item input[type=checkbox]')]
            return boxes.length > 1 && !boxes[1].checked
          },
          { timeout: 5000 }
        )
      })
      const after = await snapshot()

      return { initial, opened, after, stepErrors }
    }
  })

  const { initial, opened, after, stepErrors } = result

  if (pageErrors.length) {
    check(false, '页面无 JS 报错', pageErrors.join(' | '))
  } else {
    check(true, '页面无 JS 报错')
  }

  /*
   * 交互步骤失败的检查放在断言**之前**，但**不中断**后续断言：
   * 这样超时的时候，已经能判的那些（初始徽标、清单行数）照样给出结论，
   * 而不是整个判据崩成一行 ERR、什么都不知道。
   */
  check(
    stepErrors.length === 0,
    'X0 交互步骤全部走完（任何一步超时都会让后面的断言失去意义）',
    stepErrors.length ? stepErrors.join(' / ') : undefined
  )

  /* ── S1 清单渲染：3 行 3 勾全选 ── */
  check(opened.rows === 3, 'S1a 清单渲染出 3 行（预览给了 3 条）', `rows=${opened.rows}`)
  check(opened.boxes === 3, 'S1b 每行一个勾选框', `boxes=${opened.boxes}`)
  check(opened.checked === 3, 'S1c 默认全勾（用户拍板「默认全带」）', `checked=${opened.checked}`)

  /* ── S2 默认收起，点开才出清单 ── */
  check(initial.expanded === 'false', 'S2a 初始收起（aria-expanded=false）', `aria-expanded=${initial.expanded}`)
  check(
    initial.rows === 0,
    'S2b 收起时清单不在 DOM 里（卡上先只看「带 N 条」这个结论）',
    `rows=${initial.rows}`
  )

  /* ── S3 取消一行 → 计数与样式跟着变 ── */
  /*
   * 先断言**初始**徽标。少了这条，S3b 就只能验到「取消之后是 2 条」，
   * 验不到「从 3 变 2」——把 keptCount 写死成 2 时，取消前后都是 2 条，
   * 旧写法（includes('2') && !includes('3')）照样全绿。
   */
  check(
    initial.badge === '3 条',
    'S3b0 初始徽标应为「3 条」（不验初始值就验不到「从 3 变 2」）',
    `badge="${initial.badge}"`
  )
  check(after.checked === 2, 'S3a 取消一条后已勾 2/3', `checked=${after.checked}`)
  /*
   * 精确相等，不用 `includes('2')`：后者在「13 条 → 12 条」时也命中 12 里的那个 2，
   * 计数整体加 10 这种错照样全绿。
   */
  check(after.badge === '2 条', 'S3b 徽标计数从「3 条」变「2 条」', `badge="${after.badge}"`)
  check(after.secondOff === true, 'S3c 取消的那行加 .is-off（变灰划掉，看得出不带走）', `is-off=${after.secondOff}`)
  check(after.firstOff === false, 'S3d 没动的那行仍是正常态', `is-off=${after.firstOff}`)

  /* ── S4 droppedCount 必须明说 ── */
  check(
    opened.noteText !== null,
    'S4a droppedCount=5 时必须渲染「还有 N 条未列出」（静默丢会让人以为全在这儿了）',
    `note=${opened.noteText === null ? '缺失' : JSON.stringify(opened.noteText)}`
  )
  check(
    opened.noteText !== null && opened.noteText.includes('5'),
    'S4b 提示里带上具体的条数（不能只说「还有若干条」）',
    `note=${opened.noteText === null ? '缺失' : JSON.stringify(opened.noteText)}`
  )

  /* ── 产品文件未被改动（反向验证只在副本上） ── */
  const afterMd5 = md5(CARD)
  check(afterMd5 === before, 'R1 产品 DispatchRequestCard.tsx 未被改动', `${before} → ${afterMd5}`)

  console.log(`\n==RESULT== ${fail === 0 ? 'ALL PASS' : fail + ' FAIL'}（PASS ${pass}）`)
  process.exitCode = fail === 0 ? 0 : 1
}

main().catch((e) => {
  // 配置类错误（如 CHROME_PATH 指错）与断言失败都是退出码 1，但性质不同：前者一条断言都没跑。
  const msg = (e && e.message) || ''
  if (/CHROME_PATH|Chrome/i.test(msg)) {
    console.error(`\n==FAIL（配置）== ${msg}`)
    console.error('  本判据一条断言都没跑：这不是「判据红了」，是浏览器没找到。')
  } else {
    console.error('ERR', msg)
  }
  process.exitCode = 1
})