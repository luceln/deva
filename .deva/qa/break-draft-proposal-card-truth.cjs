#!/usr/bin/env node
/**
 * 反向验证 `check-draft-proposal-card-truth.cjs`：把「补问卡」那一步改坏，DA 系列必须变红。
 *
 * ## 为什么改「副本」而不是原地改源码
 *
 * 判据支持 `DRAFT_TRUTH_ENTRY` 入口覆盖，所以这里把 `chat-display.ts` 复制成同目录下的
 * 临时文件（相对 import 必须能解析，所以不能放到别处）、改坏、指过去跑一遍，`finally` 删掉。
 * 真实源码全程不被写，比「改真文件再还原」少一个崩溃即留脏的风险。
 *
 * ## 三条注入，各咬不同断言
 *
 *  ① 完全不看卡（回退到只看边车）→ DA2 红：卡已转正却仍是 pending；
 *  ② 看卡但不看 `draft`（有卡就当已转正）→ DA4 红：还是草稿的卡被当成已确认；
 *  ③ 看卡但连 `pending` 都不判（终端态也复算）→ DA6 / DA7 红：用户点过的动作被卡状态改写。
 *
 * ②③ 存在是因为只删整段（①）只能证明「有没有补问」，证明不了「判得对不对」。
 *
 * 用法：node .deva/qa/break-draft-proposal-card-truth.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC = path.join(SVC, 'chat-display.ts')

/* 真实写法（`chat-display.ts` 的 reqdraft 分支）。改这份源码时同步改这里；
   任何一条替换没命中，脚本直接报错退出，绝不当成「反向验证通过」。 */
const ANCHOR = [
  '    const live = status === \'pending\' && seed.cardId ? getCard(seed.cardId) : null',
  '    const resolved = live && live.draft === false ? \'accepted\' : status'
].join('\n')

const INJECTIONS = [
  {
    name: '① 完全不看卡：回退成只看边车',
    patch: "    const resolved = status",
    expect: ['DA2']
  },
  {
    name: '② 看卡但不看 draft：有卡就当已转正',
    patch: [
      "    const live = status === 'pending' && seed.cardId ? getCard(seed.cardId) : null",
      "    const resolved = live ? 'accepted' : status"
    ].join('\n'),
    expect: ['DA4']
  },
  {
    /* 只影响「rejected + 卡已转正」：accepted 那侧算出 `status` 不变，所以 DA6 不会被它咬到
       ——这也是为什么下面还要一条 ④，光靠 ③ 覆盖不到 DA6。 */
    name: '③ 看卡且不看 pending：终端态也被复算',
    patch: [
      "    const live = seed.cardId ? getCard(seed.cardId) : null",
      "    const resolved = live && live.draft === false ? 'accepted' : status"
    ].join('\n'),
    expect: ['DA7']
  },
  {
    name: '④ 完全按卡推导、把边车当废纸（过度推导）',
    patch: [
      "    const live = seed.cardId ? getCard(seed.cardId) : null",
      "    const resolved = live ? (live.draft === false ? 'accepted' : 'pending') : 'rejected'"
    ].join('\n'),
    expect: ['DA5', 'DA6', 'DA7']
  }
]

function runJudge(entry) {
  try {
    return {
      code: 0,
      out: execSync('node .deva/qa/check-draft-proposal-card-truth.cjs', {
        cwd: REPO,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, ...(entry ? { DRAFT_TRUTH_ENTRY: entry } : {}) }
      })
    }
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') }
  }
}

const orig = fs.readFileSync(SRC, 'utf8')
if (!orig.includes(ANCHOR)) {
  console.log('❌ 锚点没找到，反向验证无法进行（源码写法变了就同步改本脚本的 ANCHOR）。')
  console.log('   找的是：\n' + ANCHOR)
  process.exit(1)
}

const baseline = runJudge(null)
console.log('基线：', baseline.code === 0 ? 'PASS ✅' : 'FAIL ❌')
if (baseline.code !== 0) {
  console.log(baseline.out.split('\n').filter((l) => /\bFAIL\b/.test(l)).join('\n'))
  process.exit(1)
}

let valid = 0
for (const inj of INJECTIONS) {
  const copy = path.join(SVC, `__rev-drafttruth-${process.pid}.ts`)
  try {
    const patched = orig.replace(ANCHOR, inj.patch)
    /* 自检：替换必须真的发生。没变说明锚点漂了，此时全绿是假绿。 */
    if (patched === orig) {
      console.log(`\n${inj.name}\n  ❌ 替换没生效（锚点漂了），本条不能算有效`)
      continue
    }
    fs.writeFileSync(copy, patched, 'utf8')
    const r = runJudge(copy)
    const fails = (r.out.match(/^\s+FAIL .*/gm) || []).map((l) => l.trim())
    const hit = inj.expect.filter((id) => fails.some((f) => f.startsWith(`FAIL ${id}`)))
    const red = r.code !== 0 || fails.length > 0
    if (red && hit.length === inj.expect.length) valid++
    console.log(`\n${inj.name}`)
    console.log(`  退出码 ${r.code} | FAIL ${fails.length} 条 | 期望变红的 ${inj.expect.join('/')} 命中 ${hit.length}/${inj.expect.length}`)
    console.log(`  ${red && hit.length === inj.expect.length ? '✅ 变红' : '❌ 没变红（判据无效！）'}`)
    fails.slice(0, 8).forEach((l) => console.log('   ', l))
  } finally {
    try { fs.unlinkSync(copy) } catch { /* ignore */ }
  }
}

const final = runJudge(null)
console.log('\n副本已删；真实源码未被改（本脚本只读源码，写的是副本）')
console.log('还原后：', final.code === 0 ? 'PASS ✅' : 'FAIL ❌')
console.log(`反向注入有效性：${valid} / ${INJECTIONS.length} 条`)
process.exit(valid === INJECTIONS.length && final.code === 0 ? 0 : 1)
