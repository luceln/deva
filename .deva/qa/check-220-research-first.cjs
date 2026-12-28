#!/usr/bin/env node
/**
 * #220 判据：产品层常驻规范【先调研再动手】写进 systemPrompt（三身份共用同一常量）。
 *
 * ## 为什么读拼出来的文本
 *
 * 这段是**所有用户、每一次对话**都会看到的规范段：做新功能 / 改界面 / 技术选型前先联网调研
 * 业界与开源方案（先搜问题本身 → GitHub 高星 → linux.do 开源推广），不要凭记忆。
 * 判它有没有落到模型眼前，只能读**真实拼好的提示词文本**：esbuild 打包后调三个身份的函数取文本，
 * 不是 grep 源码常量名（常量名改了、没被拼进去，grep 常量名照样绿）。
 *
 * ## 断言
 *
 *  R1a 【先调研再动手】段在主轮 systemPrompt 里，且①②③④ 四点序号都在（常驻段，不靠设置开关）
 *  R1b ① 来源清单七组齐且按序：要解决的问题本身 → GitHub 高星 → 社区（linux.do/V2EX/Reddit/HN）→ 微信公众号 → 大厂博客/InfoQ/Martin Fowler → arXiv/官方文档 → Stack Overflow/SegmentFault/掘金/知乎/OSChina/阿里云 → 垂直与官方论坛
 *  R1f ① 微信公众号那项写明 site:mp.weixin.qq.com 搜 + 搜到直接读全文（含大厂技术团队）
 *  R1g ① Stack Overflow 那项写明含 agents.stackoverflow.com + SegmentFault/掘金/知乎/OSChina/阿里云开发者社区
 *  R1h ① 最后一组含 Hugging Face 论坛、OpenAI 开发者社区、语言官方论坛（Python 与 Rust 等）
 *  R1c ② 出处可点开 + 写清选了它（或否掉它）的理由
 *  R1d ③ 没找到要写明「查了哪些地方、没找到」，不假装查过
 *  R1e ④ 纯 bug 修复 / 小改文案等不必调研（有豁免，不是一律要求调研）
 *  R1i ④ 的例外：同一个 bug 修过多次仍复发（反复修不好）时，必须先联网调研成因与业界做法
 *  R2  该段零本仓专名：`.deva` / `check-*.cjs` / `board_verify` 零命中（对所有用户项目成立）
 *  T1  三身份同口径：主轮 / 定时任务 / 成员三份提示词里的这段文案一字不差
 *  T2  三身份都真有这一段（不是只有主轮有）
 *  S1  既有规范段没被破坏：主轮【工程纪律】①～⑤ 与主要规范段标题仍在
 *
 *  S1 只断文本，不断言模型真的会去联网——那不可由静态判据判定。
 *
 * ## 反向注入（`--break=<名>`，在 esbuild 内存拷贝里改源码，不动仓库文件）
 *
 *   drop-linuxdo 删掉「→ linux.do、V2EX、Reddit、Hacker News 等社区的开源推广帖与讨论」→ 只红 R1b
 *   drop-wechat 删掉「→ 微信公众号的技术文章（含大厂技术团队，用 site:mp.weixin.qq.com 搜，搜到直接读全文）」→ 红 R1b 与 R1f
 *   drop-so 删掉「→ Stack Overflow（含 agents.stackoverflow.com）、SegmentFault、掘金、知乎、OSChina、阿里云开发者社区等问答与踩坑帖」→ 红 R1b 与 R1g
 *   drop-forum 删掉「→ Hugging Face 论坛、OpenAI 开发者社区、Python 与 Rust 等语言官方论坛」→ 红 R1b 与 R1h
 *   drop-notfound 删掉 ③ 整句（换成「③ 查过就行；」）→ 只红 R1d
 *   drop-reasons 删掉「选了它（或否掉它）的理由」的措辞 → 只红 R1c
 *   drop-retry-rule 删掉「；但同一个 bug 修过多次仍复发（反复修不好）时，必须先联网调研这类问题的成因与业界做法」→ 只红 R1i
 *
 * 七条注入都改的是**共用常量**（三身份同源），所以 T1 三份仍一字不差、T2 也都还在；
 * 切片锚点只用结构（行首 `【先调研再动手】` + 序号），不依赖被改的句子，避免连带红。
 * 预期外的红报 EXTRA 判失败。
 *
 * 用法：
 *   node .deva/qa/check-220-research-first.cjs
 *   node .deva/qa/check-220-research-first.cjs --break=drop-linuxdo
 *   node .deva/qa/check-220-research-first.cjs --break=drop-wechat
 *   node .deva/qa/check-220-research-first.cjs --break=drop-so
 *   node .deva/qa/check-220-research-first.cjs --break=drop-forum
 *   node .deva/qa/check-220-research-first.cjs --break=drop-notfound
 *   node .deva/qa/check-220-research-first.cjs --break=drop-reasons
 *   node .deva/qa/check-220-research-first.cjs --break=drop-retry-rule
 * 退出码：0 全通过（反向 = 该红的红了且无 EXTRA）；1 有失败 / 反向没打中 / 锚点失效。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO } = H
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'prompt-220')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/* ── 反向注入：改 esbuild 内存里的源码，不动仓库文件 ───────────────────────── */

const PROMPTS = /[\\/]services[\\/]chat-prompts\.ts$/

const BREAKS = {
  'drop-linuxdo': {
    edits: [[' → linux.do、V2EX、Reddit、Hacker News 等社区的开源推广帖与讨论', '']]
  },
  'drop-wechat': {
    edits: [[' → 微信公众号的技术文章（含大厂技术团队，用 site:mp.weixin.qq.com 搜，搜到直接读全文）', '']]
  },
  'drop-so': {
    edits: [
      [
        ' → Stack Overflow（含 agents.stackoverflow.com）、SegmentFault、掘金、知乎、OSChina、阿里云开发者社区等问答与踩坑帖',
        ''
      ]
    ]
  },
  'drop-forum': {
    edits: [[' → Hugging Face 论坛、OpenAI 开发者社区、Python 与 Rust 等语言官方论坛', '']]
  },
  'drop-notfound': {
    edits: [
      [
        '③ 查过但没找到，就写明「查了哪些地方、没找到」，不假装查过；',
        '③ 查过就行；'
      ]
    ]
  },
  'drop-reasons': {
    edits: [['写清出处链接以及选了它（或否掉它）的理由', '写清出处链接']]
  },
  'drop-retry-rule': {
    edits: [['；但同一个 bug 修过多次仍复发（反复修不好）时，必须先联网调研这类问题的成因与业界做法', '']]
  }
}

/** 锚点必须命中恰好 1 次——命中 0 次是锚点过期，命中多次是改错了地方。 */
function mustReplaceOnce(src, from, to, label) {
  const lf = src.replace(/\r\n/g, '\n')
  const hits = lf.split(from).length - 1
  if (hits !== 1) throw new Error(`--break=${BREAK} 的锚点命中 ${hits} 次（必须恰好 1 次）：${label}`)
  return lf.replace(from, () => to)
}

function breakPlugin() {
  const spec = BREAKS[BREAK]
  if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  return {
    name: 'break',
    setup(b) {
      b.onLoad({ filter: PROMPTS }, (a) => {
        let src = fs.readFileSync(a.path, 'utf8')
        for (const [from, to] of spec.edits) src = mustReplaceOnce(src, from, to, from.slice(0, 44))
        return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  }
}

/* ── 切片：只用结构（行首段标题 + 序号），不依赖会被注入改动的句子 ──────────── */

/** 取提示词里以 `【先调研再动手】` 开头的整行（没有则空串）。 */
function researchSection(text) {
  return text.split('\n').find((l) => l.startsWith('【先调研再动手】')) || ''
}

/** 取该段里的某一条（① 起至下一条序号之前）。 */
function itemOf(sec, n) {
  const marks = ['①', '②', '③', '④', '⑤']
  const i = sec.indexOf(marks[n])
  if (i < 0) return ''
  const j = n + 1 < marks.length ? sec.indexOf(marks[n + 1], i + 1) : -1
  return j > i ? sec.slice(i, j) : sec.slice(i)
}

async function main() {
  const tmp = H.makeTempHome('deva220-')
  H.onExit(() => fs.rmSync(tmp.root, { recursive: true, force: true }))

  const useBreak = BREAK && BREAKS[BREAK] ? BREAK : ''
  if (BREAK && !useBreak) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  const bundle = await H.buildBundle({
    outDir: DIST,
    entryCode: `export { systemPrompt, sealedSystemPrompt, memberSystemPrompt } from ${JSON.stringify(path.join(SRC_MAIN, 'chat-prompts.ts'))}\n`,
    stubs: { electron: fs.readFileSync(STUB, 'utf8') },
    BREAK: '',
    BREAKS: {},
    extraPlugins: useBreak ? [breakPlugin()] : []
  })
  H.onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  const { systemPrompt, sealedSystemPrompt, memberSystemPrompt } = require(bundle)

  const home = '/tmp/deva-220-home'
  const mainText = systemPrompt({ root: null, home }, [], [], [])
  const sealedText = sealedSystemPrompt({ root: null, home }, [], [], [])
  const memberText = memberSystemPrompt({
    member: { sessionId: 's-220', name: '成员甲', origin: 'created', personaId: null, root: null, duty: '测试', addedAt: 0 },
    owner: 'Deva',
    dir: { root: null, home },
    folder: '/tmp/deva-220-proj',
    personas: [],
    memory: [],
    projectDoc: []
  })

  const sec = researchSection(mainText)
  const sealedSec = researchSection(sealedText)
  const memberSec = researchSection(memberText)

  const i1 = itemOf(sec, 0)
  const i2 = itemOf(sec, 1)
  const i3 = itemOf(sec, 2)
  const i4 = itemOf(sec, 3)

  // ── R1a 段在主轮 systemPrompt 里，四点序号齐全 ─────────────────────────────
  check(
    'R1a',
    '【先调研再动手】段在主轮 systemPrompt 里，①②③④ 四点序号都在（常驻段）',
    !!sec && /【先调研再动手】/.test(sec) && ['①', '②', '③', '④'].every((m) => sec.includes(m)),
    sec ? sec.slice(0, 60) : '（没找到该段）'
  )

  // ── R1b ① 来源清单齐且按序 ───────────────────────────────────────────────
  const pProblem = i1.indexOf('要解决的问题')
  const pGithub = i1.indexOf('GitHub')
  const pLinuxdo = i1.indexOf('linux.do')
  const pWechat = i1.indexOf('微信公众号')
  const pBlog = i1.indexOf('大厂技术博客')
  const pArxiv = i1.indexOf('arXiv')
  const pDoc = i1.indexOf('官方文档')
  const pSo = i1.indexOf('Stack Overflow')
  const pForum = i1.indexOf('Hugging Face 论坛')
  const ordered =
    pGithub > pProblem &&
    pLinuxdo > pGithub &&
    pWechat > pLinuxdo &&
    pBlog > pWechat &&
    pArxiv > pBlog &&
    pDoc > pArxiv &&
    pSo > pDoc &&
    pForum > pSo
  check(
    'R1b',
    '① 来源清单七组齐且按序：要解决的问题本身 → GitHub 高星 → 社区（linux.do/V2EX/Reddit/HN）→ 微信公众号 → 大厂博客/InfoQ/Martin Fowler → arXiv/官方文档 → Stack Overflow/SegmentFault/掘金/知乎/OSChina/阿里云 → 垂直与官方论坛（HF/OpenAI/语言官方）',
    pProblem >= 0 &&
      ordered &&
      /高星/.test(i1) &&
      /V2EX/.test(i1) &&
      /Reddit/.test(i1) &&
      /Hacker News/.test(i1) &&
      /InfoQ/.test(i1) &&
      /Martin Fowler/.test(i1) &&
      /官方文档/.test(i1) &&
      /Stack Overflow/.test(i1) &&
      /SegmentFault/.test(i1) &&
      /掘金/.test(i1) &&
      /知乎/.test(i1) &&
      /OSChina/.test(i1) &&
      /阿里云开发者社区/.test(i1) &&
      /OpenAI 开发者社区/.test(i1) &&
      /语言官方论坛/.test(i1),
    JSON.stringify({ pProblem, pGithub, pLinuxdo, pWechat, pBlog, pArxiv, pDoc, pSo, pForum })
  )

  // ── R1f 微信公众号那项：写明 site:mp.weixin.qq.com 搜 + 搜到直接读全文 ─────
  const wechatItem = /微信公众号[^；、]*/.test(i1) ? i1.match(/微信公众号[^；、]*/)[0] : ''
  const r1f =
    /site:mp\.weixin\.qq\.com/.test(wechatItem) &&
    /搜/.test(wechatItem) &&
    /(直接)?读全文/.test(wechatItem) &&
    /(大厂技术团队|含大厂)/.test(wechatItem)
  check(
    'R1f',
    '① 微信公众号那项写明用 site:mp.weixin.qq.com 搜、搜到直接读全文（含大厂技术团队）',
    r1f,
    wechatItem.slice(0, 160)
  )

  // ── R1g Stack Overflow 那项：含 agents.stackoverflow.com + 各问答站 ────────
  const soItem = /Stack Overflow[^；]*/.test(i1) ? i1.match(/Stack Overflow[^；]*/)[0] : ''
  const r1g =
    /agents\.stackoverflow\.com/.test(soItem) &&
    /SegmentFault/.test(soItem) &&
    /掘金/.test(soItem) &&
    /知乎/.test(soItem) &&
    /OSChina/.test(soItem) &&
    /阿里云开发者社区/.test(soItem)
  check(
    'R1g',
    '① Stack Overflow 那项写明含 agents.stackoverflow.com，并列出 SegmentFault / 掘金 / 知乎 / OSChina / 阿里云开发者社区',
    r1g,
    soItem.slice(0, 160)
  )

  // ── R1h 最后一组（垂直 / 官方论坛）───────────────────────────────────────
  const forumItem = i1.includes('→ Hugging Face 论坛') ? i1.slice(i1.indexOf('→ Hugging Face 论坛') + 2) : ''
  const r1h =
    /Hugging Face 论坛/.test(forumItem) &&
    /OpenAI 开发者社区/.test(forumItem) &&
    /语言官方论坛/.test(forumItem) &&
    /(Python 与 Rust 等|语言官方论坛)/.test(forumItem)
  check(
    'R1h',
    '① 最后一组是垂直 / 官方论坛：Hugging Face 论坛、OpenAI 开发者社区、语言官方论坛（Python 与 Rust 等）',
    r1h,
    forumItem.slice(0, 160)
  )

  // ── R1c ② 出处可点开 + 选/否理由 ────────────────────────────────────────
  const r1c =
    /出处/.test(i2) &&
    /(点开|链接|可核|核实)/.test(i2) &&
    /(选了它|选它|选了)/.test(i2) &&
    /(否掉|不要它|没选)/.test(i2) &&
    /理由/.test(i2)
  check('R1c', '② 出处可点开核实 + 写清选了它（或否掉它）的理由', r1c, i2.slice(0, 120))

  // ── R1d ③ 没找到要写明、不假装查过 ──────────────────────────────────────
  const r1d = /没找到/.test(i3) && /查了哪些地方/.test(i3) && /不假装查过/.test(i3)
  check('R1d', '③ 查过但没找到要写明「查了哪些地方、没找到」，不假装查过', r1d, i3.slice(0, 120))

  // ── R1e ④ 纯 bug 修复 / 小改文案不必调研 ────────────────────────────────
  const r1e = /bug 修复/.test(i4) && /小改文案|改文案/.test(i4) && /(不必|不需要|不用)调研/.test(i4)
  check('R1e', '④ 纯 bug 修复 / 小改文案等不必调研（有豁免，不是一律要求）', r1e, i4.slice(0, 120))

  // ── R1i ④ 的例外：同一 bug 反复修不好时，必须先联网调研成因与业界做法 ──────
  const retryClause = '；但同一个 bug 修过多次仍复发（反复修不好）时，必须先联网调研这类问题的成因与业界做法'
  const r1i = i4.includes(retryClause)
  check(
    'R1i',
    '④ 有例外条款：同一个 bug 修过多次仍复发（反复修不好）时，必须先联网调研这类问题的成因与业界做法',
    r1i,
    i4.slice(-100)
  )

  // ── R2 零本仓专名 ────────────────────────────────────────────────────────
  const bans = ['\\.deva', 'check-[\\w.-]*\\.cjs', 'board_verify']
  const hits = bans.filter((b) => new RegExp(b).test(sec))
  check('R2', '该段零本仓专名（.deva / check-*.cjs / board_verify 零命中）', hits.length === 0, JSON.stringify(hits))

  // ── T1 三身份同口径：这段文案一字不差 ───────────────────────────────────
  check(
    'T1',
    '三身份同口径：主轮 / 定时任务 / 成员三份提示词里的这段一字不差',
    !!sec && sec === sealedSec && sec === memberSec,
    JSON.stringify({ main: sec.length, sealed: sealedSec.length, member: memberSec.length })
  )

  // ── T2 三份里都真有这一段 ───────────────────────────────────────────────
  check(
    'T2',
    '三份提示词里都真有【先调研再动手】段（不是只有主轮有）',
    !!sec && !!sealedSec && !!memberSec && sealedSec.startsWith('【先调研再动手】') && memberSec.startsWith('【先调研再动手】'),
    JSON.stringify({ main: !!sec, sealed: !!sealedSec, member: !!memberSec })
  )

  // ── S1 既有规范段没被破坏（只断文本，不断言模型真会联网） ────────────────
  const keptRules = ['① 只做用户要求的事', '⑤ 找根因', '⑥ 事实源不复制', '⑧ 改动规模自报'].every((t) => mainText.includes(t))
  const keptSections = ['【环境】', '【路径约定】', '【问与做】', '【工具使用】', '【外部内容】', '【工程纪律】', '【技能 Skills】'].every(
    (s) => mainText.includes(s)
  )
  check(
    'S1',
    '既有规范段没被破坏：【工程纪律】①～⑤⑧ 与主要规范段标题仍在主轮提示词里',
    keptRules && keptSections,
    JSON.stringify({ keptRules, keptSections })
  )

  /* ── 收尾：正常模式看 FAIL；反向模式看「该红的红、无 EXTRA」 ─────────────── */
  console.log(`\nPASS ${state.pass} / FAIL ${state.fail}`)
  if (!useBreak) {
    process.exit(state.fail > 0 ? 1 : 0)
  }
  const want = BREAKS[BREAK].want
  const red = new Set(state.results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  const extra = [...red].filter((id) => !want.includes(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  if (missed.length) console.log(`  MISSED：${missed.join(', ')} 没变色`)
  if (extra.length) console.log(`  EXTRA：${extra.join(', ')} 预期外的红`)
  const ok = missed.length === 0 && extra.length === 0
  console.log(ok ? `\n  反向通过：${BREAK} 该红的都红了，其余保持绿` : '\n  反向失败')
  process.exit(ok ? 0 : 1)
}

// --break 的预期清单按实际行为校准：只列真正依赖那一句的断言
BREAKS['drop-linuxdo'].want = ['R1b']
BREAKS['drop-wechat'].want = ['R1b', 'R1f']
BREAKS['drop-so'].want = ['R1b', 'R1g']
BREAKS['drop-forum'].want = ['R1b', 'R1h']
BREAKS['drop-notfound'].want = ['R1d']
BREAKS['drop-reasons'].want = ['R1c']
BREAKS['drop-retry-rule'].want = ['R1i']

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})
