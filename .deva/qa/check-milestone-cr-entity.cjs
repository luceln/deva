#!/usr/bin/env node
/**
 * #214 判据：启用 `board_milestone.link.kind = 'cr'` + 结项门 cr 口径（「有 CR 引用」或「写明为什么没走」）。
 *
 * ## 为什么要有
 *
 * 用户 2026-12-27 确认：#214 **不做新 CR 实体**，直接启用协议里早就留好的 `link.kind: 'cr'`。
 * 这条改动有两个方向都容易静默做错：
 *
 *   · **没删干净**：服务层放行了、工具层还在拒（或反过来），模型传 cr 拿到「本版没有 CR 实体」，
 *     于是它照旧不带 link、把 CR 号写进 detail——门看起来还在，其实永远拿不到可回溯的 CR 引用。
 *   · **软校验说假话**：`canResolveCommit` 认的是 sha 形状（`/^[0-9a-f]{4,40}$/i`），无条件对 `#123`
 *     调它，回执会多一句「提交未能在当前工作区里解析到」；`milestoneReminders` 拿 ref 比 `commits[].sha`
 *     也会加一句「还没挂到这张卡上」。两条都是把 CR 当提交判，白告诉模型「你写错了」。
 *   · **结项门放太松**：把「写明原因」写成扫全卡评论（沿用 `crAbsenceNoted`），卡上随便一条评论
 *     写「未走 CR」就放行；反过来，只看「有没有 stage=cr 的里程碑」等于给空话开门。
 *   · **放宽过头**：`link.kind` 不再校验 → 任意字符串入库，界面渲染成 `CR xxx` 一堆垃圾。
 *
 * 这些都不是「看一眼眼熟」，只能**真调**：`addMilestone` 落盘后读 `board.json` 看存了什么、
 * `executeTool('board_milestone', …)` 看真实回执文案、`closeoutItemGaps` 看缺口 key 与文案。
 *
 * ## 断言（服务层 P / 工具层 T / 归一化 N / 结项门 G）
 *
 *  P1  `addMilestone({stage:'cr', link:{kind:'cr', ref:'#123'}})` → ok，落盘保留 `{kind:'cr', ref:'#123'}`
 *  P2  `link:{kind:'cr', ref:'   '}`（纯空白）→ 拒，文案说清 ref 不能为空
 *  P3  `link:{kind:'pr', ref:'x'}` 未知 kind → 仍拒（放宽只到 commit / cr 两值）
 *  T1  工具 schema `board_milestone` 的 `link.kind.enum` 含 `cr`，且描述不再写「只能 commit」
 *  T2  `executeTool('board_milestone', link:{kind:'cr', ref:'#123'})` → 成功；回执不含「本版没有 CR 实体」、
 *      不含「未能在当前工作区里解析到」（不对 cr 跑提交软校验）、不含「还没挂到这张卡上」（不拿 cr ref 比 commits）
 *  T3  工具层 cr ref 空白 → 拒（与 T2 成对：放过有效 ref，不是放过一切）
 *  T4  工具层未知 kind（`pr`）→ 拒，文案说「只能是 commit 或 cr」
 *  T5  工具层 commit link 仍做软校验：ref `zzz`（非 sha 形状）→ 回执含「未能在当前工作区里解析到」
 *      （证明 kind 分支没有把提交那条一起关掉）
 *  T6  工具层 link.ref 非字符串（`ref: 123`）→ 拒（isError），文案含「必须是字符串」且**不含**「不能为空」
 *      （工具层在调 addMilestone 之前也得把类型错误报对，不能兜成空串说「不能为空」）
 *  S1  源码（剥注释后）`tools.ts` / `board-milestone.ts` 不再出现「本版没有 CR 实体」这类拒绝话术
 *  N1  `normalizeCard` 原样保留 cr link（`board-normalize.ts` 的放行回归）
 *  G1  新卡：有 cr 里程碑、无 link、没写原因 → 报 `milestone-cr`，detail 说清「既没有 CR 引用，也没写明为什么没走 CR」
 *  G2  新卡：cr 里程碑带 `link:{kind:'cr'}` → 不报
 *  G3  新卡：cr 里程碑无 link，detail 写「未走独立 CR」→ 不报
 *  G4  新卡：cr 里程碑无 link，只有**评论**写了「未走 CR」→ 仍报（原因必须写在那条 cr 里程碑里）
 *  G5  新卡：根本没有 cr 里程碑，评论写了原因 → 仍报「缺少 cr 阶段的里程碑」（新卡不吃老卡那套豁免）
 *  G6  老卡（createdAt < CR_GATE_SINCE）：有 cr 里程碑、无 link、无原因 → 不报（老卡口径不变）
 *  G7  老卡：缺 cr、没写原因 → 报，文案仍是「本卡建于 CR 通关流程建立之前」（分档没被 #214 顺手删掉）
 *  G8  新卡：cr 里程碑 title「无 CR 反馈」→ 仍报（含糊表述不算「为什么没走 CR」）
 *  G9  新卡：cr 里程碑 detail「没有 CR 意见」→ 仍报
 *  G10 新卡：detail「未走 CR」→ 不报（明确否定式）
 *  G11 新卡：detail「没走独立 CR：改动很小」→ 不报
 *  G12 新卡：detail「无独立 CR」→ 不报
 *  G13 新卡：detail「本卡在 CR 流程建立前完成」→ 不报
 *  G14 老卡：缺 cr，评论只写「无 CR 反馈」→ 仍报（含糊表述不算留痕）
 *  G15 老卡：缺 cr，评论写「没走独立 CR」→ 不报（明确句式仍认）
 *  G16 createdAt: 0 的卡缺 cr → 按新卡处理：detail 是「缺少 cr 阶段的里程碑」，不带老卡话术
 *  G17 createdAt: 0 的卡有 cr 里程碑但无 link 无原因 → 报（老卡才会放行；0 不是老卡）
 *  P4  `link.ref` 非字符串（`ref: 123`）→ 拒，文案是「ref 必须是字符串」（不是「不能为空」）
 *
 * ## 反向注入（必须变红）
 *
 *   `--break=cr-stage-only`  cr 判定改回「只看有没有 stage=cr 的里程碑」→ G1 / G4 / G8 / G9 / G17 红
 *   `--break=cr-note-any`    cr 判定改成无条件放行（= 把「写明原因」这半废掉）
 *                            → G1 / G4 / G5 / G8 / G9 / G16 / G17 红
 *   `--break=old-reject`     board-milestone 恢复旧行为（cr 一律拒绝）→ P1 / P2 / P4 / T2 / T2b 红
 *   `--break=note-wide`      把 CR_ABSENT_NOTE 退回 #217 之前的宽正则（`(没有|无)\s*CR` 也认）
 *                            → G8 / G9 / G14 红（含糊表述被放行）
 *   `--break=ref-type`       把 `link.ref` 的类型校验退回旧写法（非字符串当空串）
 *                            → P4 红（文案又变回「不能为空」）
 *   `--break=ref-type-tool`  把**工具层** `board_milestone` 的 ref 类型校验退回旧写法 → T6 红
 *   `--break=zero-legacy`    去掉 `createdAt > 0`（0 又按老卡算）→ G16 / G17 红
 *
 * 反向模式逐条核对 `BREAK_WANT`：预期红的都红了，**且不在预期清单里的红（EXTRA）判失败**。
 *
 * 用法：
 *   node .deva/qa/check-milestone-cr-entity.cjs
 *   node .deva/qa/check-milestone-cr-entity.cjs --break=cr-stage-only
 * 退出码：0 全通过（反向 = 指定断言确实变红才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SRC_MAIN = path.join(SRC, 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const DIST = path.join(QA, 'dist', 'milestone-cr-entity')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)

const BREAKS = ['cr-stage-only', 'cr-note-any', 'old-reject', 'note-wide', 'ref-type', 'ref-type-tool', 'zero-legacy']
/** 每条反向注入必须变红的断言 id（按实际行为校准：只列真正依赖被改那处的断言，其余红了算 EXTRA）。 */
const BREAK_WANT = {
  'cr-stage-only': ['G1', 'G4', 'G8', 'G9', 'G17'],
  'cr-note-any': ['G1', 'G4', 'G5', 'G8', 'G9', 'G16', 'G17'],
  'old-reject': ['P1', 'P2', 'P4', 'T2', 'T2b'],
  'note-wide': ['G8', 'G9', 'G14'],
  'ref-type': ['P4'],
  'ref-type-tool': ['T6'],
  'zero-legacy': ['G16', 'G17']
}
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fails.push(name)
    console.log(`  FAIL ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}

/** 去掉注释与块注释（源码扫描只看真实字符串，别被注释里的话骗过）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/* ── 打 bundle：服务层 + 工具层 + 归一化（只改内存源码，不写磁盘） ── */
function breakPlugin(esbuild) {
  const patch = (re, from, to, tag) => ({
    name: `break-${tag}`,
    setup(b) {
      b.onLoad({ filter: re }, (a) => {
        const src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
        /* 锚点必须唯一命中：命中 0 次是「锚点过期」，命中 >1 次会 `replace` 只换第一处而打错位置。 */
        const hits = src.split(from).length - 1
        if (hits !== 1) {
          throw new Error(`--break=${BREAK} 的锚点命中 ${hits} 次（要求恰好 1 次，${tag}）：${from.slice(0, 120)}`)
        }
        return { contents: src.replace(from, to), loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  })
  if (BREAK === 'cr-stage-only') {
    return [
      patch(
        /shared[\\/]board-gates\.ts$/,
        '  if (crMilestones.some((m) => m.link?.kind === \'cr\' || crMilestoneNoted(m))) return null\n',
        '  if (crMilestones.length > 0) return null\n',
        'stage-only'
      )
    ]
  }
  if (BREAK === 'cr-note-any') {
    return [
      patch(
        /shared[\\/]board-gates\.ts$/,
        '  if (crMilestones.length === 0) {\n',
        '  return null\n  if (crMilestones.length === 0) {\n',
        'note-any'
      )
    ]
  }
  if (BREAK === 'old-reject') {
    return [
      patch(
        /services[\\/]board-milestone\.ts$/,
        "    if (link.kind !== 'commit' && link.kind !== 'cr') {\n",
        "    if (link.kind === 'cr') {\n      return { ok: false, reason: 'invalid', message: '本版没有 CR / PR 实体（注入）', card: c }\n    }\n    if (link.kind !== 'commit') {\n",
        'old-reject'
      )
    ]
  }
  if (BREAK === 'note-wide') {
    /* 退回 #217 之前的宽正则（`(没有|无)\s*CR` 也认）：含糊的「无 CR 反馈」「没有 CR 意见」会被放行。 */
    return [
      patch(
        /shared[\\/]board-gates\.ts$/,
        "  /(未走|没走)\\s*(独立\\s*)?CR|(无|没有|没)\\s*独立\\s*CR|CR\\s*[^。\\n]{0,10}(之前|以前|前完成|前做完|尚未建立|未建立)/\n",
        "  /(未走|没走|没有|无)\\s*(独立\\s*)?CR|CR\\s*[^。\\n]{0,10}(之前|以前|前完成|前做完|尚未建立|未建立)/\n",
        'note-wide'
      )
    ]
  }
  if (BREAK === 'ref-type') {
    /* 退回旧写法：非字符串的 ref 被当空串 → 文案变回「不能为空」。 */
    return [
      patch(
        /services[\\/]board-milestone\.ts$/,
        "    const rawRef: unknown = link.ref\n    if (rawRef !== undefined && typeof rawRef !== 'string') {\n      return {\n        ok: false,\n        reason: 'invalid',\n        message: `link.ref 必须是字符串，收到：${typeof rawRef}`,\n        card: c\n      }\n    }\n    const ref = typeof rawRef === 'string' ? rawRef.trim() : ''\n",
        "    const ref = typeof link.ref === 'string' ? link.ref.trim() : ''\n",
        'ref-type'
      )
    ]
  }
  if (BREAK === 'ref-type-tool') {
    /* 退回工具层旧写法：`board_milestone` handler 在调 addMilestone 前把非字符串 ref 兜成空串。 */
    return [
      patch(
        /services[\\/]tools\.ts$/,
        "    const rawRef: unknown = l.ref\n    if (rawRef !== undefined && typeof rawRef !== 'string') {\n      return {\n        content: `link.ref 必须是字符串，收到：${typeof rawRef}。${extraNote}`,\n        summary: '参数无效',\n        isError: true\n      }\n    }\n    const ref = typeof rawRef === 'string' ? rawRef.trim() : ''\n",
        "    const ref = typeof l.ref === 'string' ? l.ref.trim() : ''\n",
        'ref-type-tool'
      )
    ]
  }
  if (BREAK === 'zero-legacy') {
    /* 去掉 `createdAt > 0`：createdAt: 0 又按老卡算（0 < CR_GATE_SINCE）。 */
    return [
      patch(
        /shared[\\/]board-gates\.ts$/,
        "  const legacyBeforeCr =\n    typeof card.createdAt === 'number' && card.createdAt > 0 && card.createdAt < CR_GATE_SINCE\n",
        "  const legacyBeforeCr = typeof card.createdAt === 'number' && card.createdAt < CR_GATE_SINCE\n",
        'zero-legacy'
      )
    ]
  }
  return []
}

async function buildBundle() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, 'entry.ts')
  const out = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')
  fs.writeFileSync(
    entry,
    [
      `export { executeTool, toolSpecs } from ${JSON.stringify(path.join(SRC_MAIN, 'tools.ts'))}`,
      `export { snapshotOf } from ${JSON.stringify(path.join(SRC_MAIN, 'board-target.ts'))}`,
      `export { addMilestone } from ${JSON.stringify(path.join(SRC_MAIN, 'board-milestone.ts'))}`,
      `export { normalizeCard } from ${JSON.stringify(path.join(SRC_MAIN, 'board-normalize.ts'))}`,
      `export { closeoutItemGaps, CR_GATE_SINCE, crAbsenceNoted } from ${JSON.stringify(
        path.join(SRC, 'shared', 'board-gates.ts')
      )}`,
      ''
    ].join('\n')
  )
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    plugins: BREAK ? breakPlugin(esbuild) : [],
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return out
}

const PROJECT = 'p-cr214'
const CREATOR = { id: 'user', name: '用户' }

function card(over) {
  return {
    id: 'c1',
    seq: 1,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    title: '一张卡',
    projectId: PROJECT,
    creator: CREATOR,
    comments: [],
    decisions: [],
    verifications: [],
    commits: [],
    ...over
  }
}

function plantBoard(home, cards) {
  fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'board.json'),
    JSON.stringify(
      {
        version: 1,
        lastSeq: cards.reduce((m, c) => Math.max(m, c.seq), 0),
        projects: [{ id: PROJECT, name: 'QA', root: null, createdAt: 1, updatedAt: 1 }],
        cards
      },
      null,
      2
    )
  )
}

async function main() {
  const home = process.env.QA_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'deva-cr214-'))
  fs.mkdirSync(home, { recursive: true })
  process.env.DEVA_HOME = home
  const boardPath = path.join(home, 'board.json')
  const readBoard = () => JSON.parse(fs.readFileSync(boardPath, 'utf8'))
  const cardOf = (id) => readBoard().cards.find((c) => c.id === id)

  const FRESH = Date.now() // 新卡：晚于 CR_GATE_SINCE
  plantBoard(home, [
    card({ id: 'svc1', seq: 1, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 'svc2', seq: 2, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 'svc3', seq: 3, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 't1', seq: 4, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 't2', seq: 5, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 't3', seq: 6, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 't4', seq: 7, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 't5', seq: 8, createdAt: FRESH, updatedAt: FRESH }),
    card({ id: 'svc4', seq: 9, createdAt: FRESH, updatedAt: FRESH })
  ])

  const M = require(await buildBundle())
  const { addMilestone, executeTool, toolSpecs, snapshotOf, normalizeCard, closeoutItemGaps, CR_GATE_SINCE } = M
  const ctx = { sessionId: 'sess-QA', personaId: 'qa' }
  const target = (id) => snapshotOf(cardOf(id))
  const call = (id, args) => executeTool('board_milestone', { cardId: id, target: target(id), ...args }, ctx)

  console.log('-- 服务层 addMilestone（P）--')
  const r1 = addMilestone('svc1', { stage: 'cr', title: 'CR 反馈处理完了', link: { kind: 'cr', ref: '#123' } })
  const stored1 = (cardOf('svc1').milestones ?? [])[0]
  ok(
    r1.ok === true && !!stored1 && stored1.link?.kind === 'cr' && stored1.link?.ref === '#123',
    'P1 addMilestone 收 link:{kind:"cr",ref:"#123"} → ok 且落盘保留 kind/ref',
    { ok: r1.ok, link: stored1 && stored1.link, msg: r1.message }
  )
  const r2 = addMilestone('svc2', { stage: 'cr', title: 'CR', link: { kind: 'cr', ref: '   ' } })
  ok(
    r2.ok === false && /不能为空/.test(r2.message ?? ''),
    'P2 link:{kind:"cr",ref:"   "} → 拒，文案说清 ref 不能为空',
    { ok: r2.ok, msg: r2.message }
  )
  const r3 = addMilestone('svc3', { stage: 'cr', title: 'CR', link: { kind: 'pr', ref: 'x' } })
  ok(
    r3.ok === false && /只能是 commit 或 cr/.test(r3.message ?? ''),
    'P3 未知 kind（pr）仍拒（放宽只到 commit / cr 两值）',
    { ok: r3.ok, msg: r3.message }
  )
  /* #217：ref 类型不对要给类型文案，不能把「不是字符串」说成「不能为空」。 */
  const r4 = addMilestone('svc4', { stage: 'cr', title: 'CR', link: { kind: 'cr', ref: 123 } })
  ok(
    r4.ok === false && /ref 必须是字符串/.test(r4.message ?? '') && !/不能为空/.test(r4.message ?? ''),
    'P4 link.ref 非字符串（ref: 123）→ 拒，文案是「ref 必须是字符串」（不是「不能为空」）',
    { ok: r4.ok, msg: r4.message }
  )

  console.log('-- 工具层 schema 与执行（T）--')
  const spec = toolSpecs.find((t) => t.name === 'board_milestone')
  const linkProps = spec && spec.inputSchema && spec.inputSchema.properties && spec.inputSchema.properties.link
  const enumVals = linkProps && linkProps.properties && linkProps.properties.kind && linkProps.properties.kind.enum
  ok(
    Array.isArray(enumVals) && enumVals.includes('cr') && enumVals.includes('commit'),
    'T1 schema link.kind.enum = [commit, cr]',
    enumVals
  )
  ok(
    !!linkProps && !/只能\s*commit/.test(String(linkProps.description ?? '')),
    'T1b schema link 描述不再写「只能 commit」',
    linkProps && linkProps.description
  )

  const t2 = await call('t1', { stage: 'cr', title: 'CR 反馈处理完了', link: { kind: 'cr', ref: '#123' } })
  const t2c = String(t2.content ?? '')
  ok(
    t2.isError !== true &&
      !/本版没有 CR/.test(t2c) &&
      !/未能在当前工作区里解析到/.test(t2c) &&
      !/还没挂到这张卡上/.test(t2c),
    'T2 工具层收 cr link → 成功；回执无「本版没有 CR 实体」/「未解析到」/「还没挂到这张卡上」',
    { isError: t2.isError, content: t2c.slice(0, 240) }
  )
  ok(
    (cardOf('t1').milestones ?? []).some((m) => m.stage === 'cr' && m.link?.kind === 'cr' && m.link?.ref === '#123'),
    'T2b 工具层写入的 cr link 真的落盘了',
    cardOf('t1').milestones
  )

  const t3 = await call('t2', { stage: 'cr', title: 'CR', link: { kind: 'cr', ref: '  ' } })
  ok(
    t3.isError === true && /不能为空/.test(String(t3.content ?? '')),
    'T3 工具层 cr ref 空白 → 拒（不是放过一切）',
    { isError: t3.isError, content: String(t3.content ?? '').slice(0, 200) }
  )
  const t4 = await call('t3', { stage: 'cr', title: 'CR', link: { kind: 'pr', ref: 'x' } })
  ok(
    t4.isError === true && /只能是 commit 或 cr/.test(String(t4.content ?? '')),
    'T4 工具层未知 kind 仍拒，文案说「只能是 commit 或 cr」',
    { isError: t4.isError, content: String(t4.content ?? '').slice(0, 200) }
  )
  const t5 = await call('t4', { stage: 'build', title: '实现完了', link: { kind: 'commit', ref: 'zzz-not-a-sha' } })
  const t5c = String(t5.content ?? '')
  ok(
    t5.isError !== true && /未能在当前工作区里解析到/.test(t5c) && /还没挂到这张卡上/.test(t5c),
    'T5 commit link 仍做软校验（非 sha 形状 → 两条提醒都在，kind 分支没把提交那条关掉）',
    t5c.slice(0, 260)
  )
  /* #217：工具层也要先把「非字符串」当类型错误报，别在调 addMilestone 之前兜成空串说「不能为空」。 */
  const t6 = await call('t5', { stage: 'cr', title: 'CR', link: { kind: 'cr', ref: 123 } })
  const t6c = String(t6.content ?? '')
  ok(
    t6.isError === true && /必须是字符串/.test(t6c) && !/不能为空/.test(t6c),
    'T6 工具层 link.ref 非字符串（ref: 123）→ 拒，文案含「必须是字符串」且不含「不能为空」',
    { isError: t6.isError, content: t6c.slice(0, 200) }
  )

  console.log('-- 源码话术（S）--')
  const toolsSrc = stripComments(fs.readFileSync(path.join(SRC_MAIN, 'tools.ts'), 'utf8'))
  const msSrc = stripComments(fs.readFileSync(path.join(SRC_MAIN, 'board-milestone.ts'), 'utf8'))
  ok(
    !/本版没有 CR|没有 CR \/ PR 实体|这一版没有 CR/.test(toolsSrc) && !/本版没有 CR|这一版没有 CR/.test(msSrc),
    'S1 源码（剥注释）不再有「本版没有 CR 实体」这类拒绝话术',
    {
      tools: /本版没有 CR|没有 CR \/ PR 实体|这一版没有 CR/.test(toolsSrc),
      milestone: /本版没有 CR|这一版没有 CR/.test(msSrc)
    }
  )

  console.log('-- 归一化（N）--')
  const norm = normalizeCard(
    card({
      id: 'n1',
      seq: 20,
      createdAt: FRESH,
      updatedAt: FRESH,
      milestones: [{ id: 'm1', at: FRESH, stage: 'cr', title: 'CR 反馈处理完了', link: { kind: 'cr', ref: '#123' } }]
    })
  )
  const nm = norm && (norm.milestones ?? [])[0]
  ok(
    !!nm && nm.link?.kind === 'cr' && nm.link?.ref === '#123',
    'N1 normalizeCard 保留 cr link（board-normalize.ts:346 的放行回归）',
    nm && nm.link
  )

  console.log('-- 结项门 cr 口径（G）--')
  const DAY = 24 * 60 * 60 * 1000
  const LEGACY = CR_GATE_SINCE - 10 * DAY
  const gateBase = (over) => ({
    id: 'g1',
    seq: 30,
    kind: 'req',
    cardType: 'item',
    column: 'building',
    draft: false,
    dragged: false,
    title: '一张卡',
    projectId: PROJECT,
    creator: CREATOR,
    createdAt: FRESH,
    updatedAt: FRESH,
    decisions: [{ id: 'd1', conclusion: '取舍', status: 'confirmed', at: FRESH }],
    verifications: [{ id: 'v1', summary: '跑过', result: 'pass', at: FRESH }],
    commits: [{ id: 'k1', sha: 'abc1234', message: 'm', at: FRESH }],
    milestones: [
      { id: 'mb', at: FRESH, stage: 'build', title: '实现' },
      { id: 'mv', at: FRESH, stage: 'verify', title: '验收', detail: '通过' }
    ],
    ...over
  })
  const gapsOf = (c) => closeoutItemGaps(c)
  const keys = (c) => gapsOf(c).map((g) => g.key)
  const crGap = (c) => gapsOf(c).find((g) => g.key === 'milestone-cr')
  const withCr = (cr) => [...gateBase().milestones, { id: 'mc', at: FRESH, stage: 'cr', title: 'CR 反馈处理完了', ...cr }]

  const g1 = crGap(gateBase({ milestones: withCr({}) }))
  ok(
    !!g1 &&
      /既没有 CR 引用，也没写明为什么没走 CR/.test(g1.detail ?? '') &&
      /kind: 'cr'/.test(g1.fix ?? ''),
    'G1 新卡：cr 里程碑无 link 无原因 → 报 milestone-cr，文案点明缺 CR 引用或原因',
    g1
  )
  ok(
    !keys(gateBase({ milestones: withCr({ link: { kind: 'cr', ref: '#123' } }) })).includes('milestone-cr'),
    'G2 新卡：cr 里程碑带 link:{kind:"cr"} → 不报',
    keys(gateBase({ milestones: withCr({ link: { kind: 'cr', ref: '#123' } }) }))
  )
  ok(
    !keys(gateBase({ milestones: withCr({ detail: '本卡未走独立 CR：改动很小，直接审的' }) })).includes('milestone-cr'),
    'G3 新卡：cr 里程碑 detail 写明「未走独立 CR」→ 不报',
    keys(gateBase({ milestones: withCr({ detail: '本卡未走独立 CR：改动很小，直接审的' }) }))
  )
  ok(
    keys(
      gateBase({
        milestones: withCr({ detail: '代码已合并' }),
        comments: [{ id: 'cm1', body: '未走独立 CR', createdAt: FRESH }]
      })
    ).includes('milestone-cr'),
    'G4 新卡：原因只写在评论里 → 仍报（原因必须在 cr 里程碑里）',
    keys(
      gateBase({
        milestones: withCr({ detail: '代码已合并' }),
        comments: [{ id: 'cm1', body: '未走独立 CR', createdAt: FRESH }]
      })
    )
  )
  ok(
    keys(gateBase({ comments: [{ id: 'cm2', body: '未走独立 CR', createdAt: FRESH }] })).includes('milestone-cr'),
    'G5 新卡：没有 cr 里程碑、评论写了原因 → 仍报（新卡不吃老卡豁免）',
    keys(gateBase({ comments: [{ id: 'cm2', body: '未走独立 CR', createdAt: FRESH }] }))
  )
  ok(
    !keys(gateBase({ createdAt: LEGACY, updatedAt: LEGACY, milestones: withCr({}) })).includes('milestone-cr'),
    'G6 老卡：有 cr 里程碑、无 link 无原因 → 不报（老卡口径不变）',
    keys(gateBase({ createdAt: LEGACY, updatedAt: LEGACY, milestones: withCr({}) }))
  )
  const g7 = crGap(gateBase({ createdAt: LEGACY, updatedAt: LEGACY }))
  ok(
    !!g7 && /CR 通关流程建立之前/.test(g7.detail ?? '') && /未走独立 CR/.test(g7.fix ?? ''),
    'G7 老卡缺 cr 且没写原因 → 仍报老话术（分档没被顺手删掉）',
    g7
  )

  /* ── #217 三条遗留：CR_ABSENT_NOTE 收紧 / createdAt: 0 按新卡 ── */
  const gapOf = (detail) => crGap(gateBase({ milestones: withCr({ detail }) }))
  const noCrGap = (detail) => !keys(gateBase({ milestones: withCr({ detail }) })).includes('milestone-cr')

  /* 含糊表述不是「为什么没走 CR」：以前 `(没有|无)\s*CR` 也认，把它们放行了。 */
  const g8 = crGap(gateBase({ milestones: withCr({ title: '无 CR 反馈' }) }))
  ok(!!g8, 'G8 新卡：cr 里程碑 title「无 CR 反馈」→ 仍报 milestone-cr（含糊表述不得放行）', g8)
  const g9 = gapOf('没有 CR 意见')
  ok(!!g9, 'G9 新卡：cr 里程碑 detail「没有 CR 意见」→ 仍报 milestone-cr（含糊表述不得放行）', g9)

  /* 明确句式才放行：四种写法各断一条，收紧时不能把真的否定式一起收没了。 */
  ok(noCrGap('未走 CR'), 'G10 新卡：detail「未走 CR」→ 明确否定式，放行', gapOf('未走 CR'))
  ok(noCrGap('没走独立 CR：改动很小'), 'G11 新卡：detail「没走独立 CR」→ 放行', gapOf('没走独立 CR：改动很小'))
  ok(noCrGap('无独立 CR'), 'G12 新卡：detail「无独立 CR」→ 放行', gapOf('无独立 CR'))
  ok(noCrGap('本卡在 CR 流程建立前完成'), 'G13 新卡：detail「CR 流程建立前完成」→ 放行', gapOf('本卡在 CR 流程建立前完成'))

  /* 老卡那条扫全卡的 `crAbsenceNoted` 走同一张正则表：含糊表述同样不得当留痕。 */
  const legacyVague = keys(
    gateBase({ createdAt: LEGACY, updatedAt: LEGACY, comments: [{ id: 'cm-vague', body: '无 CR 反馈', createdAt: LEGACY }] })
  )
  ok(legacyVague.includes('milestone-cr'), 'G14 老卡：缺 cr，评论只写「无 CR 反馈」→ 仍报（含糊表述不算留痕）', legacyVague)
  const legacyExplicit = keys(
    gateBase({ createdAt: LEGACY, updatedAt: LEGACY, comments: [{ id: 'cm-explicit', body: '没走独立 CR', createdAt: LEGACY }] })
  )
  ok(!legacyExplicit.includes('milestone-cr'), 'G15 老卡：缺 cr，评论写「没走独立 CR」→ 不报（明确句式仍认）', legacyExplicit)

  /* createdAt: 0 是「没填」不是「1970 年建的」：按新卡处理（以前 0 < CR_GATE_SINCE 被当老卡）。 */
  const g16 = crGap(gateBase({ createdAt: 0, updatedAt: 0 }))
  ok(
    !!g16 && g16.detail === '缺少 cr 阶段的里程碑',
    'G16 createdAt: 0 的卡缺 cr → 按新卡处理（detail 是「缺少 cr 阶段的里程碑」，不带老卡话术）',
    g16
  )
  const g17 = crGap(gateBase({ createdAt: 0, updatedAt: 0, milestones: withCr({}) }))
  ok(!!g17, 'G17 createdAt: 0 的卡有 cr 里程碑但无 link 无原因 → 仍报（老卡才放行；0 不是老卡）', g17)

  console.log('')
  console.log(`结果：PASS ${pass} / FAIL ${fails.length}${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    const redIds = fails.map((f) => f.split(' ')[0])
    const missed = want.filter((id) => !redIds.includes(id))
    const extra = redIds.filter((id) => !want.includes(id))
    for (const id of want) console.log(`  ${missed.includes(id) ? 'GREEN' : 'RED  '} ${id}（注入 ${BREAK} 后应当变红）`)
    for (const id of extra) console.log(`  EXTRA ${id}（不在预期清单里，不该红）`)
    if (missed.length) console.log(`反向失败：${missed.join(', ')} 没变红`)
    if (extra.length) console.log(`反向失败：${extra.join(', ')} 不该红却红了`)
    if (!missed.length && !extra.length) console.log('结论：PASS —— 反向通过：预期红的都红了，其余保持通过')
    process.exit(missed.length || extra.length ? 1 : 0)
  }
  if (fails.length) {
    console.log('失败项：' + fails.join('；'))
    process.exit(1)
  }
  console.log('结论：PASS —— 全部断言通过')
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
