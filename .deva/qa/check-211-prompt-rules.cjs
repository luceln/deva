#!/usr/bin/env node
/**
 * #211 判据：systemPrompt 的【工程纪律】补三条 + Review 子智能体的规则来源改成条件式。
 *
 * ## 为什么要有
 *
 * 这两处都是**所有用户、每一次对话**都会看到的产品层文案（不是本仓专用规程）：
 *
 *  - 三条纪律（⑥ 事实源不复制 / ⑦ 先让问题可判定再动手 / ⑧ 改动规模自报）要进
 *    `chat-prompts.ts` 的【工程纪律】段。⑦ 必须带「项目已有测试框架时」这个条件——
 *    普通用户项目可能没有测试框架，写成「一律先写测试」就是逼模型凭空装依赖或造假。
 *  - `subagents.ts` 的 Review 提示词原先写死「先读 `.deva/anti-handroll.md`、..」，
 *    普通用户项目里没有这个目录，评审第一步就落空；要改成条件式：给了规则文件就读、
 *    读不到就按四类通用判据判，不中断评审。
 *
 * 文案是给模型看的，判断对错只能**读真实文本**：这里用 esbuild 打包后调 `systemPrompt()`
 * 取拼好的提示词（不是读源码里的注释），Review 提示词取 `BUILTIN_SUBAGENTS` 里的真对象。
 *
 * ## 断言
 *
 *  R1  ⑥「事实源不复制」在【工程纪律】段内，要点齐（唯一来源 + 查不到写「待确认」/不猜默认值）
 *  R2  ⑦「先让问题可判定再动手」在段内，要点齐（先补一条当前会失败的测试 + 没测到的说明）
 *  R3  ⑦ 带条件：要求与「项目已有测试框架时」同句；没有裸的「必须先写测试」式无条件要求
 *  R4  ⑧「改动规模自报」在段内，要点齐（文件数 + 行数 + 最该先看哪一处）
 *  R5  ⑥⑦⑧ 三条正文零本仓专名：`.deva` / `check-*.cjs` / `board_verify` 零命中
 *  R6  ⑥⑦⑧ 接在 ⑤ 之后（顺序对），且【工程纪律】原有的 ①～⑤ 与其它规范段没被顺手改掉
 *  R7  ⑥⑦⑧ 只在【工程纪律】一段里（不重复塞进别的段）
 *  T1  三身份同口径：主轮 / 定时任务 / 成员三份提示词里的 ⑥⑦⑧ 文案一字不差（同一常量来源，不各写一份）
 *  T2  三身份都真有这三条：主轮在【工程纪律】段内、成员接在自己那段【工程纪律】之后、定时任务补了同名【工程纪律】小节
 *  S1  Review 提示词不含 `.deva`
 *  S2  Review 提示词是条件式：读不到规则文件（没给或不存在）就按四类通用判据判，不中断评审
 *  S3  Review 提示词仍保住评审本身：只报四类问题 + 结论行格式
 *
 * ## 反向注入（必须变红）
 *
 *   `--break=rule8-vacuous`         把 ⑧ 改成一句恒真的废话（「做了改动就说做了改动」）→ R4 必红
 *   `--break=no-condition`          把 ⑦ 的条件删掉（「改行为前必须先补一条当前会失败的测试」）→ R3 必红
 *   `--break=rule7-always-pass`     把 ⑦ 的「当前会失败的测试」改成「当前会通过的测试」→ R2 必红
 *   `--break=rule6-copy-threshold`  把 ⑥ 的「只在唯一来源定义一处…别复制出第二份」改成「阈值可以复制第二份」→ R1 必红
 *
 * 四条注入**各只红点名的那一条**（见 `BREAK_WANT`），没有连带红：
 *  - ⑥⑦⑧ 的切片锚点只用结构（【工程纪律】行首 + 序号 ⑥ 起至行尾），不依赖 ⑧ 的句尾文案，
 *    所以 rule8-vacuous 改写 ⑧ 不会把三份文本抽成空串（旧实现那样会让 T1 跟着红）。
 *  - R3 只判「条件与要求同句」这一件事，「会失败的测试」这个措辞归 R2 管；
 *    所以 rule7-always-pass 改写测试的成败，只有 R2 红。
 *
 * 用法：
 *   node .deva/qa/check-211-prompt-rules.cjs
 *   node .deva/qa/check-211-prompt-rules.cjs --break=rule8-vacuous
 *   node .deva/qa/check-211-prompt-rules.cjs --break=no-condition
 *   node .deva/qa/check-211-prompt-rules.cjs --break=rule7-always-pass
 *   node .deva/qa/check-211-prompt-rules.cjs --break=rule6-copy-threshold
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO } = H
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'prompt-211')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/* ── 反向注入：在 esbuild 的内存拷贝里改源码，不动仓库文件 ──────────────────── */

const BREAKS = {
  'rule8-vacuous': {
    file: /[\\/]services[\\/]chat-prompts\.ts$/,
    edits: [['改完说清动了几个文件、大约多少行、最该先看哪一处', '做了改动就说做了改动']]
  },
  'no-condition': {
    file: /[\\/]services[\\/]chat-prompts\.ts$/,
    edits: [['项目已有测试框架时，改行为前先补一条当前会失败的测试', '改行为前必须先补一条当前会失败的测试']]
  },
  'rule7-always-pass': {
    file: /[\\/]services[\\/]chat-prompts\.ts$/,
    edits: [['先补一条当前会失败的测试', '先补一条当前会通过的测试']]
  },
  'rule6-copy-threshold': {
    file: /[\\/]services[\\/]chat-prompts\.ts$/,
    edits: [['只在唯一来源定义一处（常量 / 配置 / 一处定义），别复制出第二份', '阈值可以复制第二份']]
  }
}

/** 统一 LF 再替换：源码是 CRLF，多行锚点直接用 \n 匹配会假报「锚点过期」。 */
function mustReplace(src, from, to, label) {
  const lf = src.replace(/\r\n/g, '\n')
  if (!lf.includes(from)) throw new Error(`--break=${BREAK} 的锚点已不在源码里（${label}）`)
  return lf.replace(from, to)
}

function breakPlugin() {
  const spec = BREAKS[BREAK]
  if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  return {
    name: 'break',
    setup(b) {
      b.onLoad({ filter: spec.file }, (a) => {
        let src = fs.readFileSync(a.path, 'utf8')
        for (const [from, to] of spec.edits) src = mustReplace(src, from, to, from.slice(0, 40))
        return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  }
}

async function buildBundle(entryCode, name, withBreak) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const tag = BREAK || 'base'
  const entry = path.join(DIST, `entry-${name}-${tag}-${process.pid}.ts`)
  fs.writeFileSync(entry, entryCode)
  const out = path.join(DIST, `bundle-${name}-${tag}.cjs`)
  const plugins = withBreak ? [breakPlugin()] : []
  try {
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: out,
      alias: { electron: STUB },
      plugins,
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
      logLevel: 'error'
    })
  } finally {
    try {
      fs.unlinkSync(entry)
    } catch {
      /* ignore */
    }
  }
  return out
}

/* ── 取真实文本 ──────────────────────────────────────────────────────────── */

/** 主提示词的真实文本：systemPrompt() 拼完之后那一段【工程纪律】。 */
function engineeringSection(prompt) {
  const line = prompt.split('\n').find((l) => l.startsWith('【工程纪律】'))
  return line || ''
}

/** 从【工程纪律】段里切出 ⑥⑦⑧ 三条（自 ⑥ 起至段尾）。 */
function rules678(section) {
  const i = section.indexOf('⑥')
  return i >= 0 ? section.slice(i) : ''
}

/** 取「⑦ 这条」的整句：从 ⑦ 起到 ⑧ 之前（⑧ 不存在时到段尾）。 */
function rule7(seg) {
  const i = seg.indexOf('⑦')
  if (i < 0) return ''
  const j = seg.indexOf('⑧')
  return j > i ? seg.slice(i, j) : seg.slice(i)
}

/** 从任意一份提示词里切出 ⑥⑦⑧ 三条：定位【工程纪律】那一行，再自 ⑥ 起到行尾。没有这三条时返回空串。
 *
 * 锚点只用**结构**（段标题行首 + 序号 ⑥），不用任何会随文案改动的句子：
 * 旧实现拿 ⑧ 的结尾句「最该先看哪一处。」当切片终点，`--break=rule8-vacuous` 正好把那句换掉，
 * 三份提示词都切成空串 → T1 变红，而三处文案其实仍一致（判据自己的假红）。 */
function rules678Of(text) {
  return rules678(engineeringSection(text))
}

async function main() {
  // 桩模块要 TEST_HOME / TEST_APPDATA / DEVA_HOME：临时目录（绝不碰真实用户目录）。
  const tmp = H.makeTempHome('deva211-')
  H.onExit(() => fs.rmSync(tmp.root, { recursive: true, force: true }))

  const promptBundle = await buildBundle(
    `export { systemPrompt, sealedSystemPrompt, memberSystemPrompt } from ${JSON.stringify(path.join(SRC_MAIN, 'chat-prompts.ts'))}\n`,
    'chat-prompts',
    !!BREAK && BREAKS[BREAK].file.test(path.join(SRC_MAIN, 'chat-prompts.ts'))
  )
  const { systemPrompt, sealedSystemPrompt, memberSystemPrompt } = require(promptBundle)
  const prompt = systemPrompt({ root: null, home: '/tmp/deva-211-home' })
  const section = engineeringSection(prompt)
  const seg = rules678(section)
  // 另两种身份：定时任务（sealedSystemPrompt）与成员（memberSystemPrompt）——它们必须拿到同一份 ⑥⑦⑧
  const sealed = sealedSystemPrompt({ root: null, home: '/tmp/deva-211-home' })
  const member = memberSystemPrompt({
    member: { sessionId: 's-211', name: '成员甲', origin: 'created', personaId: null, root: null, duty: '测试', addedAt: 0 },
    owner: 'Deva',
    dir: { root: null, home: '/tmp/deva-211-home' },
    folder: '/tmp/deva-211-proj',
    personas: [],
    memory: [],
    projectDoc: []
  })

  const subBundle = await buildBundle(
    `export { BUILTIN_SUBAGENTS } from ${JSON.stringify(path.join(SRC_MAIN, 'subagents.ts'))}\n`,
    'subagents',
    false
  )
  const { BUILTIN_SUBAGENTS } = require(subBundle)
  const review = BUILTIN_SUBAGENTS.find((s) => s.name === 'Review')
  const reviewPrompt = (review && review.prompt) || ''

  // ── R1 ⑥ 事实源不复制 ────────────────────────────────────────────────────
  const r1 =
    seg.includes('⑥') &&
    /事实源不复制/.test(seg) &&
    /唯一来源|一处定义|唯一.*来源/.test(seg) &&
    /待确认/.test(seg) &&
    /不猜默认值/.test(seg)
  check('R1', '⑥ 事实源不复制在【工程纪律】段内，要点齐（唯一来源 + 查不到写「待确认」/不猜默认值）', r1, seg.slice(0, 120))

  // ── R2 ⑦ 先让问题可判定再动手 ────────────────────────────────────────────
  const r2 =
    /先让问题可判定/.test(seg) &&
    /会失败的测试/.test(seg) &&
    /转绿/.test(seg) &&
    /没有测试框架/.test(seg) &&
    /不擅自装依赖/.test(seg) &&
    /没测到/.test(seg)
  check('R2', '⑦ 先让问题可判定再动手在段内，要点齐（先补会失败的测试→转绿；没框架不装依赖；结论说没测到）', r2, rule7(seg).slice(0, 200))

  // ── R3 ⑦ 带条件，不是无条件要求先写测试 ──────────────────────────────────
  // 这里只判「条件与要求同句」这件事本身，**不要求「会失败的测试」这个措辞**——
  // 那属 R2 的判据；写成「先补一条当前会通过的测试」时该红的是 R2，R3 仍应绿（条件没被拿走）。
  const r7 = rule7(seg)
  const condSameSentence = /(项目)?已有测试框架时[^。]*先补一条[^。]*测试/.test(r7)
  const naked = /(必须|一律|都要)先写测试/.test(r7) || /任何改动都[^。]*先补一条[^。]*测试/.test(r7)
  check(
    'R3',
    '⑦ 带条件：要求与「项目已有测试框架时」同句，且没有裸的无条件「必须先写测试」',
    condSameSentence && !naked,
    JSON.stringify({ condSameSentence, naked, r7: r7.slice(0, 160) })
  )

  // ── R4 ⑧ 改动规模自报 ────────────────────────────────────────────────────
  const r4 =
    /改动规模自报/.test(seg) &&
    /几个文件/.test(seg) &&
    /多少行/.test(seg) &&
    /最该先看哪一处/.test(seg)
  check('R4', '⑧ 改动规模自报在段内，要点齐（几个文件 + 大约多少行 + 最该先看哪一处）', r4, seg.slice(-160))

  // ── R5 三条正文零本仓专名 ────────────────────────────────────────────────
  const bans = ['\\.deva', 'check-\\*\\.cjs', 'check-[\\w.-]*\\.cjs', 'board_verify']
  const hits = bans.filter((b) => new RegExp(b).test(seg))
  check('R5', '⑥⑦⑧ 三条正文零本仓专名（.deva / check-*.cjs / board_verify 零命中）', hits.length === 0, JSON.stringify(hits))

  // ── R6 顺序 + 原有 ①～⑤ 与其它规范段没被改动 ─────────────────────────────
  const order = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'].map((n) => section.indexOf(n))
  const ascending = order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]))
  const kept = ['只做用户要求的事', '改代码先读周边', '如实汇报', '路径:行号', '找根因'].every((t) => section.includes(t))
  const otherSections = [
    '【环境】',
    '【路径约定】',
    '【问与做】',
    '【工具使用】',
    '【并行调用】',
    '【执行与安全边界】',
    '【外部内容】',
    '【决策与澄清】',
    '【计划先行】',
    '【任务清单】',
    '【看板】',
    '【项目成员】',
    '【成员的回报与拍板】',
    '【技能 Skills】'
  ].filter((s) => !prompt.includes(s))
  check(
    'R6',
    '⑥⑦⑧ 按序接在 ⑤ 之后；【工程纪律】原有 ①～⑤ 与其它规范段都在（没被顺手改掉）',
    ascending && kept && otherSections.length === 0,
    JSON.stringify({ ascending, kept, missingSections: otherSections })
  )

  // ── R7 ⑥⑦⑧ 只在【工程纪律】一段里（别重复塞进别的段） ────────────────────
  const occurrences = (prompt.match(/事实源不复制/g) || []).length + (prompt.match(/改动规模自报/g) || []).length
  check('R7', '⑥⑦⑧ 只在【工程纪律】一段里（事实源不复制 / 改动规模自报各出现 1 次）', occurrences === 2, occurrences)

  // ── T1 三身份同口径：三份提示词里的 ⑥⑦⑧ 文案一字不差 ────────────────────
  const mainRules = rules678Of(prompt)
  const sealedRules = rules678Of(sealed)
  const memberRules = rules678Of(member)
  check(
    'T1',
    '三身份同口径：主轮 / 定时任务 / 成员三份提示词里的 ⑥⑦⑧ 文案一字不差（同一常量来源）',
    !!mainRules && mainRules === sealedRules && mainRules === memberRules,
    JSON.stringify({ main: mainRules.length, sealed: sealedRules.length, member: memberRules.length })
  )

  // ── T2 三身份都真有这三条，且落点对 ──────────────────────────────────────
  const sealedEng = engineeringSection(sealed)
  const memberEng = engineeringSection(member)
  const t2 =
    seg.includes('⑥ 事实源不复制') &&
    seg.includes('⑧ 改动规模自报') &&
    sealedEng.startsWith('【工程纪律】') &&
    sealedEng.includes('⑥ 事实源不复制') &&
    sealedEng.includes('⑧ 改动规模自报') &&
    /^【工程纪律】只做派给你的事/.test(memberEng) &&
    memberEng.includes('⑥ 事实源不复制') &&
    memberEng.includes('⑧ 改动规模自报')
  check(
    'T2',
    '三身份都真有这三条：主轮在【工程纪律】段内、成员接在自己那段【工程纪律】之后、定时任务补了同名【工程纪律】小节',
    t2,
    JSON.stringify({ sealedHead: sealedEng.slice(0, 30), memberHas: memberEng.includes('⑥ 事实源不复制') })
  )

  // ── S1 Review 提示词不含 `.deva` ────────────────────────────────────────
  check(
    'S1',
    'Review 提示词不含 `.deva`（普通用户项目没有这个目录），也不再写死 anti-handroll',
    !!reviewPrompt && !/\.deva/.test(reviewPrompt) && !/anti-handroll/.test(reviewPrompt),
    (reviewPrompt.match(/\.deva|anti-handroll/g) || []).join(',')
  )

  // ── S2 Review 规则来源是条件式：读不到就按四类通用判据判、不中断 ─────────
  const condRead = /(任务包里)?给了规则文件路径|规则文件路径/.test(reviewPrompt) && /先读|读它/.test(reviewPrompt)
  const fallback =
    /读不到/.test(reviewPrompt) &&
    /(按|用).{0,12}(四类|下面四类)?通用判据/.test(reviewPrompt) &&
    /(不要中断|不中断)/.test(reviewPrompt) &&
    /(不要|别).{0,20}(就)?(结束|停下|中止)/.test(reviewPrompt)
  check(
    'S2',
    'Review 提示词是条件式：给了规则文件就读；读不到按四类通用判据判、不中断评审',
    condRead && fallback,
    JSON.stringify({ condRead, fallback, head: reviewPrompt.slice(0, 300) })
  )

  // ── S3 Review 提示词仍保住评审本身 ───────────────────────────────────────
  check(
    'S3',
    'Review 提示词仍保住评审本身：只报四类问题 + 结论行格式',
    /只报四类问题/.test(reviewPrompt) && /结论：通过/.test(reviewPrompt) && /结论：未通过/.test(reviewPrompt),
    ''
  )

  H.finish({ state, BREAK, BREAK_WANT })
}

const BREAK_WANT = {
  'rule8-vacuous': ['R4'],
  'no-condition': ['R3'],
  'rule7-always-pass': ['R2'],
  'rule6-copy-threshold': ['R1']
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})
