#!/usr/bin/env node
/**
 * #213 判据：「拆方法」「可观测性」两个产品层开关（`config.json` 的 `promptExtras` 段）
 * 真的在控制每轮 systemPrompt 里那两段规范——默认关、开了就注入、关了就没有、切换下一轮即生效。
 *
 * ## 为什么要有
 *
 * 这是**所有用户每一次对话**都会看到的产品层文案，而且带一个容易写错的语义：
 *
 *  - **默认关**：没配置 / 配了非布尔（`"true"` / `1` / `null`）都按关。写成「不是 false 就是开」，
 *    等于给每个用户默认塞两段长规范——用户明确要求「默认可以关闭」。
 *  - **关着时一个字都不拼**：不只是「不出现那两段」，而是其它段一个字节不变、不留空行。
 *  - **热更新**：`getConfig()` 是内存态、每轮现取，切开关后下一轮就变，不用重启、不用重开会话。
 *    这条只能靠「同一进程里改内存态 → 再取一次文本」验，重新 require 一遍等于换了新进程，测不出问题。
 *  - 三处身份（主轮 / 定时任务 / 成员）必须同口径，否则会出现「主对话有、派出去的成员没有」。
 *
 * 文案是给模型看的，判对错只能读**真实拼出来的文本**：这里用 esbuild 打包后调 `systemPrompt()` /
 * `sealedSystemPrompt()` / `memberSystemPrompt()`，不读源码里的常量名。
 *
 * ## 断言
 *
 *  D1  默认关：不设 config 时三段提示词都不含这两段，`readPromptExtras()` 两键 false，`promptExtraSections()` 空
 *  D2  四组合：只开拆方法 / 只开可观测性 / 都开 / 都关，各组合里出现的段集合正确
 *  D3  热更新：同一进程里改内存态 config，下一次调用立刻反映；关掉立刻消失（不重新 require、不重建模块）
 *  D4  宽容读：`promptExtras` 写成 `"yes"` / `1` / `null` / `"true"` 都当关，不崩不抛
 *  D5  重复：同一组开关下连取三次文本完全一致，每段只出现一次（不累积）
 *  D6  三处同口径：主轮 / 定时任务 / 成员在同一组开关下都体现（开都有、关都无）
 *  D7  段文零本仓专名：`.deva/qa` / `check-*.cjs` / `board_` / `anti-handroll` / `E:\deva` 零命中
 *  D8  关着时一字不多：关时的行序列与开时的行序列只差这两段（顺序接在规范块内、无空段、无残留空行）
 *  D9  段体量：每段 10~45 行（内容要够用，但不能把提示词撑爆）
 *  D10 长段完整：两段合计 > 1200 字符，且首行与末行都在拼出来的文本里（没被截断）
 *  D11 设置页单写一键不丢兄弟键：`mergePromptExtrasPatch` 只覆盖点名的那一键
 *
 * ## 反向注入（必须变红）
 *
 *   `--break=always-on`    把开关判定改成恒真 → 默认关那条（D1）必红
 *   `--break=default-on`   把默认值改成开启（不是 false 就当开）→ D1 必红
 *
 * 用法：
 *   node .deva/qa/check-213-prompt-extras.cjs
 *   node .deva/qa/check-213-prompt-extras.cjs --break=always-on
 *   node .deva/qa/check-213-prompt-extras.cjs --break=default-on
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const H = require('./lib/updater-harness.cjs')

const { QA, REPO } = H
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'prompt-213')
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/** 两段规范的识别标记（段首那一行就以它开头）。 */
const MARK_METHOD = '【拆方法】'
const MARK_OBS = '【可观测性】'

/* ── 反向注入：在 esbuild 的内存拷贝里改源码，不动仓库文件 ──────────────────── */

const BREAKS = {
  'always-on': {
    file: /[\\/]services[\\/]prompt-extras\.ts$/,
    edits: [['return raw[key] === true', 'return true']]
  },
  'default-on': {
    file: /[\\/]services[\\/]prompt-extras\.ts$/,
    edits: [['return raw[key] === true', 'return raw[key] === false ? false : true']]
  }
}

function breakPlugin() {
  const spec = BREAKS[BREAK]
  if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  return {
    name: 'break',
    setup(b) {
      b.onLoad({ filter: spec.file }, (a) => {
        let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
        for (const [from, to] of spec.edits) {
          if (!src.includes(from)) throw new Error(`--break=${BREAK} 的锚点已不在源码里：${from.slice(0, 60)}`)
          src = src.replace(from, to)
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  }
}

async function buildBundle(entryCode, name, withBreak) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, `entry-${name}-${process.pid}.ts`)
  fs.writeFileSync(entry, entryCode)
  const out = path.join(DIST, `bundle-${name}-${BREAK || 'base'}.cjs`)
  try {
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: out,
      alias: { electron: STUB },
      plugins: withBreak ? [breakPlugin()] : [],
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

/** 工作目录给死值：文本长度与内容都不随机器变，判据才稳定。 */
const DIR = { root: '/tmp/deva-213-proj', home: '/tmp/deva-213-home' }

function memberArgs() {
  return {
    member: { sessionId: 's-213', name: '成员甲', origin: 'created', personaId: null, root: null, duty: '测试', addedAt: 0 },
    owner: 'Deva',
    dir: DIR,
    folder: '/tmp/deva-213-proj/src',
    personas: [],
    memory: [],
    projectDoc: []
  }
}

async function main() {
  // 桩模块要 TEST_HOME / TEST_APPDATA：临时目录（绝不碰真实用户目录）。
  const tmp = H.makeTempHome('deva213-')
  H.onExit(() => fs.rmSync(tmp.root, { recursive: true, force: true }))

  const entry = [
    `export { systemPrompt, sealedSystemPrompt, memberSystemPrompt } from ${JSON.stringify(path.join(SRC_MAIN, 'chat-prompts.ts'))}`,
    `export { getConfig, setConfig, mergePromptExtrasPatch } from ${JSON.stringify(path.join(SRC_MAIN, 'config.ts'))}`,
    `export { readPromptExtras, promptExtraSections } from ${JSON.stringify(path.join(SRC_MAIN, 'prompt-extras.ts'))}`,
    ''
  ].join('\n')
  const bundle = await buildBundle(entry, 'extras', !!BREAK && !!BREAKS[BREAK])
  const M = require(bundle)
  const { systemPrompt, sealedSystemPrompt, memberSystemPrompt, setConfig, readPromptExtras, promptExtraSections, mergePromptExtrasPatch } = M

  /** 三段身份在「当前 config」下拼出来的文本。 */
  const texts = () => ({
    main: systemPrompt(DIR),
    sealed: sealedSystemPrompt(DIR),
    member: memberSystemPrompt(memberArgs())
  })
  const hasMark = (t, mark) => t.includes(mark)

  /* ── D1 默认关 ─────────────────────────────────────────────────────────── */
  {
    const t = texts()
    const st = readPromptExtras()
    const d1 =
      !hasMark(t.main, MARK_METHOD) &&
      !hasMark(t.main, MARK_OBS) &&
      !hasMark(t.sealed, MARK_METHOD) &&
      !hasMark(t.sealed, MARK_OBS) &&
      !hasMark(t.member, MARK_METHOD) &&
      !hasMark(t.member, MARK_OBS) &&
      st.methodGranularity === false &&
      st.observabilityTracing === false &&
      promptExtraSections().length === 0
    check('D1', '默认关：不设 config 时三段提示词都不含这两段，读取两键 false、段列表为空', d1, JSON.stringify(st))
  }

  /* ── D9 段体量（先拿段列表，后面的断言都用它） ──────────────────────────── */
  setConfig({ promptExtras: { methodGranularity: true, observabilityTracing: true } })
  const sections = promptExtraSections()
  const bothText = systemPrompt(DIR)
  // 段行数：段首那一行起，到下一段的段首为止（段内各点是一行一条）
  const iM = sections.findIndex((l) => l.startsWith(MARK_METHOD))
  const iO = sections.findIndex((l) => l.startsWith(MARK_OBS))
  const methodLines = iM >= 0 && iO > iM ? sections.slice(iM, iO) : []
  const obsLines = iO >= 0 ? sections.slice(iO) : []

  /* ── D2 四组合 ─────────────────────────────────────────────────────────── */
  {
    const cases = []
    const run = (mg, ob) => {
      setConfig({ promptExtras: { methodGranularity: mg, observabilityTracing: ob } })
      const t = texts()
      return {
        main: [hasMark(t.main, MARK_METHOD), hasMark(t.main, MARK_OBS)],
        sealed: [hasMark(t.sealed, MARK_METHOD), hasMark(t.sealed, MARK_OBS)],
        member: [hasMark(t.member, MARK_METHOD), hasMark(t.member, MARK_OBS)]
      }
    }
    for (const [mg, ob, want] of [
      [true, false, [true, false]],
      [false, true, [false, true]],
      [true, true, [true, true]],
      [false, false, [false, false]]
    ]) {
      const got = run(mg, ob)
      const same = (a) => a[0] === want[0] && a[1] === want[1]
      cases.push({ mg, ob, ok: same(got.main) && same(got.sealed) && same(got.member), got })
    }
    check(
      'D2',
      '四组合：只开拆方法 / 只开可观测性 / 都开 / 都关，三段身份里出现的段集合都对',
      cases.every((c) => c.ok),
      JSON.stringify(cases.filter((c) => !c.ok))
    )
  }

  /* ── D3 热更新：同一模块实例，改内存态 → 下一次调用立刻变 ───────────────── */
  {
    setConfig({ promptExtras: { methodGranularity: true, observabilityTracing: false } })
    const on = systemPrompt(DIR).includes(MARK_METHOD)
    setConfig({ promptExtras: { methodGranularity: false, observabilityTracing: false } })
    const off = systemPrompt(DIR).includes(MARK_METHOD)
    const sameModule = M.systemPrompt === systemPrompt && typeof bundle === 'string'
    check(
      'D3',
      '热更新：同一进程里改内存态 config，下一次 systemPrompt 立刻反映（开→有、关→无），未重新载入模块',
      on && !off && sameModule,
      JSON.stringify({ on, off, sameModule })
    )
  }

  /* ── D4 宽容读：非布尔 / null 一律当关 ─────────────────────────────────── */
  {
    const bad = []
    for (const v of ['yes', 'true', 1, null, {}, []]) {
      setConfig({ promptExtras: { methodGranularity: v, observabilityTracing: v } })
      const st = readPromptExtras()
      const t = systemPrompt(DIR)
      // 数组 / 对象也会被 setConfig 原样写进 config，读侧必须当关（不能抛）
      if (st.methodGranularity !== false || st.observabilityTracing !== false || t.includes(MARK_METHOD) || t.includes(MARK_OBS))
        bad.push(v === null ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v))
    }
    check('D4', '宽容读：写成 "yes" / "true" / 1 / null / {} / [] 都当关，不崩不抛', bad.length === 0, JSON.stringify(bad))
  }

  /* ── D5 重复：连取三次文本一致，每段只出现一次 ──────────────────────────── */
  {
    setConfig({ promptExtras: { methodGranularity: true, observabilityTracing: true } })
    const a = systemPrompt(DIR)
    const b = systemPrompt(DIR)
    const c = systemPrompt(DIR)
    const count = (s, m) => s.split(m).length - 1
    const d5 =
      a === b && b === c && count(a, MARK_METHOD) === 1 && count(a, MARK_OBS) === 1 && count(a, '【环境】') === 1
    check(
      'D5',
      '重复：连取三次文本完全一致，两段各只出现一次（不累积、不重复注入）',
      d5,
      JSON.stringify({ method: count(a, MARK_METHOD), obs: count(a, MARK_OBS) })
    )
  }

  /* ── D6 三处同口径 ─────────────────────────────────────────────────────── */
  {
    setConfig({ promptExtras: { methodGranularity: false, observabilityTracing: true } })
    const t = texts()
    const d6 =
      !hasMark(t.main, MARK_METHOD) &&
      hasMark(t.main, MARK_OBS) &&
      !hasMark(t.sealed, MARK_METHOD) &&
      hasMark(t.sealed, MARK_OBS) &&
      !hasMark(t.member, MARK_METHOD) &&
      hasMark(t.member, MARK_OBS)
    check(
      'D6',
      '三处同口径：主轮 / 定时任务 / 成员在同一组开关下表现一致（都开都有、都关都无）',
      d6,
      JSON.stringify({ main: hasMark(t.main, MARK_OBS), sealed: hasMark(t.sealed, MARK_OBS), member: hasMark(t.member, MARK_OBS) })
    )
  }

  /* ── D7 段文零本仓专名 ─────────────────────────────────────────────────── */
  {
    const segText = sections.join('\n')
    const bans = ['\\.deva/qa', '\\.deva', 'check-[a-z0-9-]*\\.cjs', 'board_', 'anti-handroll', 'E:\\\\deva']
    const hits = bans.filter((b) => new RegExp(b, 'i').test(segText))
    check('D7', '段文零本仓专名（.deva/qa、check-*.cjs、board_、anti-handroll、E:\\deva 零命中）', hits.length === 0, JSON.stringify(hits))
  }

  /* ── D8 关着时一字不多：行序列只差这两段 ───────────────────────────────── */
  {
    setConfig({ promptExtras: { methodGranularity: false, observabilityTracing: false } })
    const closedLines = systemPrompt(DIR).split('\n')
    setConfig({ promptExtras: { methodGranularity: true, observabilityTracing: true } })
    const openLines = systemPrompt(DIR).split('\n')
    const seg = promptExtraSections()
    // 在 open 里找到与 seg 完全相同的连续片段，删掉它，剩下的必须与关时逐行相同
    let at = -1
    for (let i = 0; i + seg.length <= openLines.length; i++) {
      if (seg.every((l, k) => openLines[i + k] === l)) {
        at = i
        break
      }
    }
    const stripped = at < 0 ? null : [...openLines.slice(0, at), ...openLines.slice(at + seg.length)]
    const noBlank = closedLines.every((l) => l.trim().length > 0)
    const ok = stripped !== null && stripped.length === closedLines.length && stripped.every((l, i) => l === closedLines[i]) && noBlank
    check(
      'D8',
      '关着时一字不多：开时的行序列 = 关时行序列 + 恰好这两段（接在规范块内、无空段、无残留空行）',
      ok,
      JSON.stringify({ at, segLines: seg.length, open: openLines.length, closed: closedLines.length, noBlank })
    )
    // 段内顺序：拆方法在前，可观测性在后
    const methodAt = bothText.indexOf(MARK_METHOD)
    const obsAt = bothText.indexOf(MARK_OBS)
    check('D8b', '两段的顺序稳定（拆方法在可观测性之前），且都在【工程纪律】之后', methodAt > 0 && obsAt > methodAt && methodAt > bothText.indexOf('【工程纪律】'), JSON.stringify({ methodAt, obsAt }))
  }

  /* ── D9 段体量 ─────────────────────────────────────────────────────────── */
  {
    const per = [methodLines.length, obsLines.length]
    check('D9', '段体量：每段 10~45 行（够用又不撑爆提示词）', per.every((n) => n >= 10 && n <= 45), JSON.stringify(per))
  }

  /* ── D10 长段完整注入 ──────────────────────────────────────────────────── */
  {
    const total = sections.join('\n').length
    const first = sections[0] || ''
    const last = sections[sections.length - 1] || ''
    const d10 = total > 1200 && bothText.includes(first) && bothText.includes(last)
    check('D10', '长段完整：两段合计 > 1200 字符，首行与末行都在拼出来的文本里（没被截断）', d10, JSON.stringify({ total }))
  }

  /* ── D11 设置页单写一键不丢兄弟键 ──────────────────────────────────────── */
  {
    setConfig({ promptExtras: { methodGranularity: false, observabilityTracing: true } })
    const merged = mergePromptExtrasPatch({ promptExtras: { methodGranularity: true } })
    const mg = merged.promptExtras || {}
    check(
      'D11',
      '设置页单写一键不丢兄弟键：mergePromptExtrasPatch 只覆盖点名那一键（并发连点不丢另一开关）',
      mg.methodGranularity === true && mg.observabilityTracing === true,
      JSON.stringify(mg)
    )
  }

  H.finish({ state, BREAK, BREAK_WANT })
}

const BREAK_WANT = {
  'always-on': ['D1'],
  'default-on': ['D1']
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})
