#!/usr/bin/env node
/**
 * 判据：手机端评论页签——系统留痕评论不出现「标已解决」（#112 真机验收缺陷）。
 *
 * ## 守什么
 *
 * 带缺口强推会在卡上写一条系统留痕评论（`systemNote: 'advance-force'`）。这类评论不挡门
 * （`board-protocol.ts:616-619` 的 `isBlockingComment` 对 `systemNote` 恒为 false），也不该有
 * 「标已解决」——电脑端 `BoardCommentThread.tsx:454` 用 `!root.systemNote` 守着；手机端
 * `CardComments.tsx` 曾对未解决评论无条件渲染「标已解决」，真机截图 `.loop/ac16/shots/hG-system-note.png`
 * 抓到了。
 *
 * 本判据对**真实 `CardComments.tsx`** 做 SSR（esbuild 打包真实 .tsx → `react-dom/server`），
 * 断言**组件自己渲染出来的 DOM**：
 *   1. 未解决、带 `systemNote: 'advance-force'` 的一级评论：**没有**「标已解决」；也没有「标为待处理」；
 *      但「回复 / 删除」仍在（其它评论行为不变）。
 *   2. 同一张卡上普通未解决的一级评论（人工、非留痕）：**有**「标已解决」与「标为待处理」。
 *   3. 已解决的一级评论（含系统留痕被标过 resolved 的畸形数据）：有「重新打开」，没有「标已解决」。
 *      系统留痕「重新打开」在截图中是否出现过不在本判据范围，这里只守「标已解决」不出现。
 *   4. 只读（`readOnly`）时整块没有操作按钮。
 *   5. 静态：`CardComments.tsx` 剥注释后，`标已解决` 那个按钮的 `onClick={() => act.commentResolve(…)` 的渲染
 *      受 `!root.systemNote` 守卫包着（先剥注释，防注释里的示例串骗过）。
 *   6. 对照：电脑端 `BoardCommentThread.tsx` 的「标已解决」仍有 `!root.systemNote`（同一口径，一边改了一边别漏）。
 *
 * ## 反向验证（`--break=<name>`，esbuild onLoad 改内存源码，不动磁盘）
 *   - `no-guard`：把 `!root.systemNote && (` 的守卫去掉（恢复缺陷）→ 断言 1 红。
 *   - `guard-always`：把 `!root.systemNote && (` 改成 `root.systemNote && (` → 断言 2 红（普通人评论没「标已解决」了）。
 *
 * 用法：`node .deva/qa/check-plus-card-comments.cjs [--break=no-guard|guard-always]`
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const PLUS = path.join(SRC, 'mobile-plus')
const CARD_COMMENTS = path.join(PLUS, 'features', 'board', 'CardComments.tsx')
const PC_THREAD = path.join(SRC, 'renderer', 'src', 'redesign', 'BoardCommentThread.tsx')
const OUT = path.join(QA, 'dist', 'plus-card-comments')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const { stripComments } = require('./lib/strip-comments.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

/* ── 反向注入的锚点与改法（只改内存里的 CardComments.tsx） ───────────────────── */

const ANCHOR = '!root.systemNote && (\n                          <button type="button" className="mx-cact" onClick={() => act.commentResolve(card.id, root.id, true)}>'
/* onLoad 的 filter 正则必须真的命中：没命中的话 onLoad 不会跑，反向注入静默失效（本轮踩过一次：
   `cardcomments.tsx` 小写匹配不到驼峰 `CardComments.tsx`，两次 --break 照样 17/17 PASS）。 */
const BREAKS = {
  'no-guard': [
    ANCHOR,
    'true && (\n                          <button type="button" className="mx-cact" onClick={() => act.commentResolve(card.id, root.id, true)}>'
  ],
  'guard-always': [
    ANCHOR,
    'root.systemNote && (\n                          <button type="button" className="mx-cact" onClick={() => act.commentResolve(card.id, root.id, true)}>'
  ]
}

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.tsx`)
  fs.writeFileSync(entry, `export { CardComments } from ${JSON.stringify(CARD_COMMENTS)}\n`)
  const plugins = []
  let injected = false
  if (BREAK) {
    const edit = BREAKS[BREAK]
    if (!edit) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
    plugins.push({
      name: 'break',
      setup(b) {
        /* 大小写不敏感、按绝对路径比。注意 esbuild 在 Windows 上对 onLoad filter 有个坑：
           `cardcomments.tsx$` 匹配不到驼峰文件名 `CardComments.tsx`（实测 `\.tsx$` 才进得去），
           所以用宽一点的 `.tsx$`，里面再按路径精确比对。 */
        b.onLoad({ filter: /\.tsx$/ }, (a) => {
          if (path.resolve(a.path).toLowerCase() !== path.resolve(CARD_COMMENTS).toLowerCase()) return null
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          if (src.split(edit[0]).length !== 2) throw new Error(`QA_BREAK=${BREAK} 的锚点不唯一或不在：${edit[0].slice(0, 50)}`)
          src = src.replace(edit[0], edit[1])
          injected = true
          return { contents: src, loader: 'tsx', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const out = path.join(OUT, `bundle-${process.pid}.cjs`)
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
    plugins,
    logLevel: 'warning',
    outfile: out
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const M = require(out)
  try {
    fs.unlinkSync(out)
  } catch {
    /* ignore */
  }
  /* 反向注入必须真的改到源码：没改到就报错退出，不许 17/17 PASS 冒充反向验证。 */
  if (BREAK && !injected) throw new Error(`QA_BREAK=${BREAK} 没有注入到 CardComments.tsx`)
  return M
}

/* ── 静态：源码守卫 + 电脑端对照 ─────────────────────────────────────────── */

function statics() {
  const raw = fs.readFileSync(CARD_COMMENTS, 'utf8')
  const code = stripComments(raw)
  /*
   * 「标已解决」按钮必须被 `!root.systemNote` 包着。剥注释后找那一处 `commentResolve(…, true)` 的按钮，
   * 看它前面的同一段表达式里有没有 `!root.systemNote && (`。
   */
  const askAt = code.indexOf('act.commentResolve(card.id, root.id, true)')
  const before = askAt > 0 ? code.slice(Math.max(0, askAt - 260), askAt) : ''
  yes('S1 CardComments 有 commentResolve(…, true) 的按钮', askAt > 0)
  const s2 = /!\s*root\.systemNote\s*&&\s*\(\s*<button\b/.test(before)
  yes('S2 「标已解决」按钮的渲染受 !root.systemNote 守卫（剥注释后）', s2, before.trim().slice(-120))
  /*
   * 剥注释自证：在内存副本里把守卫挪进注释（代码里换成 `true && (`），剥完注释后 S2 的同一条正则必须红。
   * 若 stripComments 失效、注释没被剥掉，这里会认成守卫 → 判据假绿。
   */
  /* 把守卫挪进注释（代码里换成 `true && (`）；若剥注释失效，会把注释里的守卫当成代码 —— S3 就红。 */
  const guardCode = raw.indexOf('!root.systemNote && (')
  const tampered = stripComments(
    guardCode > 0 ? raw.slice(0, guardCode) + 'true && ( /* !root.systemNote && ( */' + raw.slice(guardCode + '!root.systemNote && ('.length) : raw
  )
  const tAt = tampered.indexOf('act.commentResolve(card.id, root.id, true)')
  const tBefore = tAt > 0 ? tampered.slice(Math.max(0, tAt - 260), tAt) : ''
  yes(
    'S3 剥注释自证：守卫只写在注释里时 S2 的正则认不到',
    guardCode > 0 && tAt > 0 && !/!\s*root\.systemNote\s*&&\s*\(\s*<button\b/.test(tBefore),
    JSON.stringify(tBefore.trim().slice(-60))
  )

  const pc = stripComments(fs.readFileSync(PC_THREAD, 'utf8'))
  /* 电脑端「标已解决」在哪一行：`onSetBlocking && !root.resolved && !root.systemNote && (` 后跟着包含 boardCommentResolve 的按钮 */
  const pcAt = pc.search(/onSetBlocking\s*&&\s*!\s*root\.resolved\s*&&\s*!\s*root\.systemNote\s*&&\s*\(/)
  yes('S4 电脑端 BoardCommentThread 的「标已解决」同样带 !root.systemNote（对照）', pcAt > 0, pcAt > 0 ? `at ${pcAt}` : '')
}

/* ── 真渲染：CardComments 自己产出的 DOM ─────────────────────────────────── */

function cardWith(comments) {
  return {
    id: 'c1',
    seq: 1,
    title: '判据卡',
    kind: 'req',
    cardType: 'item',
    column: 'clarify',
    draft: false,
    dragged: false,
    createdAt: 1,
    updatedAt: 2,
    enteredColumnAt: 1,
    projectId: 'p1',
    creator: { id: 'user', name: '我' },
    decisions: [],
    comments
  }
}

const cm = (id, authorId, authorName, body, at, extra = {}) => ({
  id,
  authorId,
  authorName,
  createdAt: at,
  body,
  resolved: false,
  blocking: false,
  ...extra
})

/** 从渲染出的 HTML 里按评论正文找到它所在的那一块（`.mx-comment`），返回该块里的按钮文字清单。 */
function buttonsOf(html, bodyText) {
  /* 一块评论 = 从 `<div class="mx-comment">`（一级，不含 ` is-reply`）到下一个块开头或 `</section>`。 */
  const starts = []
  const re = /<div class="mx-comment(?:"| is-reply")>/g
  let m
  while ((m = re.exec(html))) starts.push({ at: m.index, reply: m[0].includes('is-reply') })
  const at = html.indexOf(bodyText)
  if (at < 0) return { found: false, buttons: [], seg: '' }
  let start = -1
  for (const s of starts) if (s.at < at) start = s.at
  const next = starts.find((s) => s.at > at)
  const end = next ? next.at : html.indexOf('</section>', at)
  const seg = html.slice(start, end > start ? end : html.length)
  const buttons = [...seg.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((x) => x[1].replace(/<[^>]*>/g, '').trim())
  return { found: start >= 0, buttons, seg }
}

async function main() {
  console.log(`# 手机端评论页签：系统留痕不出现「标已解决」${BREAK ? `（--break=${BREAK}）` : ''}`)
  /*
   * `mobile/strings.ts` 在模块顶层读 `navigator.language`（判中英文）；Node 24 的全局 `navigator` 是只读 getter，
   * 只能 `defineProperty` 盖一层（`data.ts` 同样依赖它）。
   */
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
  statics()

  const M = await build()
  const React = require(path.join(REPO, 'node_modules', 'react'))
  const { renderToStaticMarkup } = require(path.join(REPO, 'node_modules', 'react-dom', 'server'))
  const render = (comments, readOnly = false) =>
    renderToStaticMarkup(React.createElement(M.CardComments, { card: cardWith(comments), act: {}, readOnly }))

  /* 1. 系统留痕（未解决）：没有「标已解决」、没有「转为记录」；回复 / 删除还在 */
  const systemNote = cm('s1', 'general', 'Deva', '带缺口强推：澄清确认 → 实现中', 100, { systemNote: 'advance-force' })
  const human = cm('u1', 'user', '我', '人工评论：补一下空态', 200, { blocking: true })
  const humanAi = cm('u2', 'general', 'Deva', 'AI 报告：这条需要处理', 300, { blocking: true })
  const humanRecord = cm('u4', 'user', '我', '人工记录：不需要处理', 350, { blocking: false })
  const resolvedSys = cm('s2', 'general', 'Deva', '留痕被标过已解决（畸形数据）', 400, { resolved: true, systemNote: 'advance-force' })
  const resolvedHuman = cm('u3', 'user', '我', '已解决的人工评论', 500, { resolved: true, blocking: true })

  const html = render([systemNote, human, humanAi, humanRecord, resolvedSys, resolvedHuman])
  if (process.env.QA_DUMP) console.log(html.replace(/<svg[\s\S]*?<\/svg>/g, '').slice(0, 8000))

  const sys = buttonsOf(html, systemNote.body)
  yes('R0 系统留痕评论渲染出来了', sys.found)
  yes('R1 系统留痕：没有「标已解决」', sys.found && !sys.buttons.includes('标已解决'), JSON.stringify(sys.buttons))
  yes('R2 系统留痕：没有「标为待处理」/「转为记录」', sys.found && !sys.buttons.includes('标为待处理') && !sys.buttons.includes('转为记录'), JSON.stringify(sys.buttons))
  yes('R3 系统留痕：回复、删除仍在（其它评论行为不变）', sys.buttons.includes('回复') && sys.buttons.includes('删除'), JSON.stringify(sys.buttons))

  const hum = buttonsOf(html, human.body)
  yes('R4 待处理的普通未解决评论：有「标已解决」', hum.found && hum.buttons.includes('标已解决'), JSON.stringify(hum.buttons))
  yes('R5 待处理的普通未解决评论：有「转为记录」与回复、删除', hum.buttons.includes('转为记录') && hum.buttons.includes('回复') && hum.buttons.includes('删除'), JSON.stringify(hum.buttons))

  const rec = buttonsOf(html, humanRecord.body)
  yes('R5b 记录型（非待处理）普通未解决评论：有「标已解决」与「标为待处理」', rec.found && rec.buttons.includes('标已解决') && rec.buttons.includes('标为待处理'), JSON.stringify(rec.buttons))

  const ai = buttonsOf(html, humanAi.body)
  yes('R6 AI 写的普通报告（非留痕）：有「标已解决」', ai.found && ai.buttons.includes('标已解决'), JSON.stringify(ai.buttons))

  const rs = buttonsOf(html, resolvedSys.body)
  yes('R7 已解决的系统留痕：没有「标已解决」', rs.found && !rs.buttons.includes('标已解决'), JSON.stringify(rs.buttons))
  yes('R8 已解决的系统留痕：有「重新打开」（已解决块的口径不变）', rs.buttons.includes('重新打开'), JSON.stringify(rs.buttons))

  const rh = buttonsOf(html, resolvedHuman.body)
  yes('R9 已解决的人工评论：有「重新打开」、没有「标已解决」', rh.found && rh.buttons.includes('重新打开') && !rh.buttons.includes('标已解决'), JSON.stringify(rh.buttons))

  /* 2. 只读：整块没有操作按钮 */
  const ro = render([systemNote, human], true)
  yes('R10 只读（readOnly）：没有任何评论操作按钮', !/<button\b[^>]*>(标已解决|标为待处理|转为记录|回复|删除|重新打开)<\/button>/.test(ro), '')
  yes('R11 只读：正文与评论本身仍然渲染', ro.includes(systemNote.body) && ro.includes(human.body))

  console.log(`\n${pass} 通过 / ${fail} 失败${BREAK ? `（--break=${BREAK}）` : ''}`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据异常：', e && e.stack ? e.stack : e)
  process.exit(1)
})
