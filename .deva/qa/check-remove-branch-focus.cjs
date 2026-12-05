/**
 * 判据：删除工作区的「分支怎么办」对话框，**默认焦点必须在安全键上**（W6 / AC11 · BLOCKER）。
 *
 * ## 守什么
 *
 * W6 R1 的 BLOCKER：这个对话框原本走 `dialog.confirm`，而 `components/DialogProvider.tsx:124`
 * 的确认键**硬编码 `autoFocus`**。把「连分支一起删除」放在确认键上，结果是：
 *   · 焦点一打开就落在**破坏性**键上；
 *   · 提示写着「默认保留分支」，用户按 Enter 却删掉分支。
 * 键盘用户看不到焦点在哪一行，这比改动前的「说保留、实际删」更容易中招。
 *
 * 所以这里断言三件事，全部**真浏览器 + 真组件**（`_render/browser-run.cjs`，React 真跑 effect，
 * `autoFocus` 真的生效——SSR 拿不到 `document.activeElement`）：
 *
 *   F1 对话框打开后，`document.activeElement` 是**安全键**（「保留分支」），不是「连分支一起删除」
 *   F2 真的按一次 Enter，结果必须是 `false`（保留）——这是 BLOCKER 的正面证明
 *   F3 按 Esc 也是 `false`（Modal 的 onClose → 保留）
 *   F4 只有**点击**破坏性键才得到 `true`（保证「要删必须显式选择」这条路真的存在）
 *   F5 两个键都渲染出来了（否则前面几条会因为「找不到按钮」而空跑）
 *
 * ## 为什么不做成源码扫描
 *
 * 「焦点落在哪儿」是浏览器行为：`autoFocus` 由 React 在 commit 阶段处理，SSR 完全看不到。
 * 扫源码只能证明「写了 autoFocus」，证明不了「谁拿到了焦点」——而 BLOCKER 恰恰是后者。
 */
'use strict'
const path = require('path')

const REPO = path.resolve(__dirname, '..', '..')
const DIALOG = path.join(REPO, 'apps', 'desktop', 'src', 'renderer', 'src', 'redesign', 'RemoveBranchDialog.tsx')
const { runInBrowser } = require('./_render/browser-run.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d ? ' :: ' + d : ''}`)
}

/*
 * 浏览器入口：把真实 `RemoveBranchDialog` 挂上去，并把每次 `onDone` 的实参记到
 * `window.__answers`，判据在 Node 侧读它。
 *
 * 用 `branch: 'wt/a'` 这种真实形态，不写「示例」——文案里的 `{branch}` 替换也一并被验到。
 */
const ENTRY = `
import { createRoot } from 'react-dom/client'
import { RemoveBranchDialog } from ${JSON.stringify(DIALOG)}

declare global { interface Window { __answers: boolean[] } }
window.__answers = []

createRoot(document.getElementById('root')).render(
  <RemoveBranchDialog branch="wt/a" onDone={(v) => { window.__answers.push(v) }} />
)
`

async function main() {
  const { result, pageErrors } = await runInBrowser({
    entry: DIALOG,
    entrySource: ENTRY,
    tag: 'branchask',
    settleMs: 600,
    drive: async (page) => {
      /* ── F5 + F1：两个键都在，且焦点在安全键 ── */
      const buttons = await page.$$eval('.modal__actions button', (els) =>
        els.map((e) => e.textContent.trim())
      )
      const active = await page.evaluate(() => {
        const el = document.activeElement
        return el ? { text: el.textContent.trim(), tag: el.tagName } : null
      })

      /* ── F2：真按 Enter ── */
      await page.keyboard.press('Enter')
      await new Promise((r) => setTimeout(r, 120))
      const afterEnter = await page.evaluate(() => window.__answers.slice())

      /*
       * ── F3：Esc。
       *
       * 组件被卸载后（`onDone` 只在父组件把它移除时才消失；这个判据里父组件不卸载它），
       * 所以用 `reload` 重置场景，而不是在同一页面里连按两次。
       */
      await page.reload()
      await new Promise((r) => setTimeout(r, 500))
      await page.keyboard.press('Escape')
      await new Promise((r) => setTimeout(r, 120))
      const afterEsc = await page.evaluate(() => window.__answers.slice())

      /* ── F4：点破坏性键才得到 true ── */
      await page.reload()
      await new Promise((r) => setTimeout(r, 500))
      const deleteBtn = await page.$$('.modal__actions button')
      // 破坏性键是第一个（安全键在右）
      await deleteBtn[0].click()
      await new Promise((r) => setTimeout(r, 120))
      const afterClick = await page.evaluate(() => window.__answers.slice())

      return { buttons, active, afterEnter, afterEsc, afterClick }
    }
  })

  const r = result
  console.log('  INFO 渲染出的 button 文字 :: ' + JSON.stringify(r.buttons))
  console.log('  INFO 打开后的 activeElement :: ' + JSON.stringify(r.active))
  console.log('  INFO 按 Enter 后的 answers :: ' + JSON.stringify(r.afterEnter))
  console.log('  INFO 按 Esc   后的 answers :: ' + JSON.stringify(r.afterEsc))
  console.log('  INFO 点破坏性键后的 answers :: ' + JSON.stringify(r.afterClick))
  if (pageErrors.length) console.log('  INFO pageErrors :: ' + JSON.stringify(pageErrors))

  /* F5：两个键都在（防「找不到按钮」导致后续空跑） */
  const hasKeep = r.buttons.some((b) => b.includes('保留分支'))
  const hasDelete = r.buttons.some((b) => b.includes('连分支一起删除'))
  if (hasKeep && hasDelete) ok('F5 两个键都渲染出来了', JSON.stringify(r.buttons))
  else bad('F5 两个键都渲染出来了', `保留分支=${hasKeep} 连分支一起删除=${hasDelete}`)

  /* F1：焦点在安全键 */
  const activeIsKeep = !!r.active && r.active.text.includes('保留分支')
  if (activeIsKeep) ok('F1 打开后焦点在「保留分支」', JSON.stringify(r.active))
  else bad('F1 打开后焦点在「保留分支」', `实际=${JSON.stringify(r.active)}（若是「连分支一起删除」＝ BLOCKER 复现）`)

  /* F2：Enter → false */
  if (r.afterEnter.length === 1 && r.afterEnter[0] === false)
    ok('F2 真按 Enter → 保留分支（false）', JSON.stringify(r.afterEnter))
  else bad('F2 真按 Enter → 保留分支（false）', `实际=${JSON.stringify(r.afterEnter)}（true 意味着按 Enter 会删分支）`)

  /* F3：Esc → false */
  if (r.afterEsc.length === 1 && r.afterEsc[0] === false)
    ok('F3 按 Esc → 保留分支（false）', JSON.stringify(r.afterEsc))
  else bad('F3 按 Esc → 保留分支（false）', `实际=${JSON.stringify(r.afterEsc)}`)

  /* F4：点破坏性键 → true（这条证明「要删确实能删」，不是两边都 false） */
  if (r.afterClick.length === 1 && r.afterClick[0] === true)
    ok('F4 点「连分支一起删除」→ true', JSON.stringify(r.afterClick))
  else bad('F4 点「连分支一起删除」→ true', `实际=${JSON.stringify(r.afterClick)}（若恒 false，说明这个选项根本不起作用）`)

  if (pageErrors.length) bad('F0 页面无 JS 异常', JSON.stringify(pageErrors))
  else ok('F0 页面无 JS 异常')

  console.log(`\n==RESULT== ${pass} PASS / ${fail} FAIL`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  console.log(`\n==RESULT== ${pass} PASS / ${fail} FAIL`)
  process.exit(1)
})