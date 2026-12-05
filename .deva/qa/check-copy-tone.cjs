#!/usr/bin/env node
/**
 * 二开失败文案的正式度 —— 判据。
 *
 * ## 为什么要有这个脚本
 *
 * `apps/desktop/src/renderer/src/i18n/fork.ts` 是二开专属词条文件（自述见该文件开头）。
 * 2026-11 这批失败文案（导入面板 32 条 + 新工作区选择器 16 条，及散落在 backup / wt 里的提示）
 * 定过一套写法口径，缺陷是**成片出现**的，不是单句偶发：
 *
 *   · 口语谓语：「解析不了」「存不了」「搬不了」「读不出来」
 *   · 实现词：「解析」（用户不知道解析什么）
 *   · 程序视角：「拒写」
 *   · 破折号当连接词：「已达上限——删掉几条…」
 *   · 无条件的「请稍后重试」（用户不知道等什么）
 *
 * 原版 `messages.ts` 实测：`无法` 26 次 / `没能` 4 次，「……不了」全文仅 1 次 ——
 * 口语感是真的。所以这几条判据钉的是「二开文案不许比原版更口语」。
 *
 * ## 判定范围
 *
 * 只扫 `fork.ts`。**不扫 `messages.ts`**：那是上游原版，存量债按仓库克制原则不改
 * （`:1335` 的「用不了」、`:1389` 的「读不出来」、`:1581` 的记忆文件都是原版原文）。
 * 拿原版存量当违规会逼着人去改上游文件，下次合并直接冲突。
 *
 * ## 为什么扫「含中文的非注释行」而不是只扫 reason 块
 *
 * 第一版判据只扫 `settings.import.reason.*` 与 `cf.wtpick.reason.*` 这 48 条，
 * 结果 `secretNote.rekeyed`（「用不了」）、`unrecoverable.hint`（「读不出来」）、
 * `cf.backup.restoreCorruptSecrets` 等 7 条同类问题全漏了 —— 它们不在 reason 块里。
 * 词条按功能分块存放，同类文案却会散落在任何块里，所以判据按**语言特征**扫全量。
 *
 * 反向验证见 `break-copy-tone.cjs`。
 */
const fs = require('fs')
const path = require('path')

const { stripComments } = require('./lib/strip-comments.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
/* 输入路径可被环境变量覆盖：break-copy-tone.cjs 靠它把判据指向注入了缺陷的副本。
   覆盖率要求见该脚本顶部注释——「判据的输入是文件路径，不是写死的源码文本」。 */
const FORK = process.env.DEVA_COPY_TONE_FORK || path.join(ROOT, 'apps/desktop/src/renderer/src/i18n/fork.ts')
const PANE = path.join(ROOT, 'apps/desktop/src/renderer/src/redesign/ImportPane.tsx')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass += 1
  console.log(`  PASS ${n}${d ? ` :: ${d}` : ''}`)
}
const bad = (n, d) => {
  fail += 1
  console.log(`  FAIL ${n}${d ? ` :: ${d}` : ''}`)
}

/*
 * 剥注释再扫。fork.ts 的注释里**确实**有「……不了 / 读不出来」「——」这些字样
 * （就是这段口径本身写在那儿的），不剥会把注释当成违规，判据永远红。
 * 剥注释保留字符串字面量，而我们要查的正是字符串里的中文。
 */
const forkRaw = fs.readFileSync(FORK, 'utf8')
const fork = stripComments(forkRaw)

/* ── 1. 采集「含中文的非注释行」 ── */
const ZH = /[\u4e00-\u9fff]/
const lines = fork.split(/\r?\n/).map((text, i) => ({ no: i + 1, text }))
const zhLines = lines.filter((l) => ZH.test(l.text))
console.log(`== 扫描面 ==\n  fork.ts 含中文的非注释行 = ${zhLines.length}（剥注释后）\n`)

/* 判据统一形状：命中即列出「行号 + 原文」，全绿则 0 命中。 */
function assertClean(title, re, why) {
  const hit = zhLines.filter((l) => re.test(l.text))
  if (hit.length === 0) {
    ok(title, `0 命中 / ${re}`)
  } else {
    bad(title, `${hit.length} 命中 / ${re} —— ${why}`)
    for (const h of hit) console.log(`         :${h.no}  ${h.text.trim()}`)
  }
  return hit.length
}

console.log('== 2. 文案正式度（口语句式）==')
assertClean('无「…不了 / 不出来」', /不了|不出来/, '规范：失败谓语用「无法 / 没能」+ 动词')
assertClean('无实现词「解析」', /解析/, '用户不知道解析什么；用「无法读取」')
assertClean('无程序视角「拒写」', /拒写/, '「拒写」是程序视角，用户看到的是「没能写入」')
/*
 * 破折号。原写法是「已达上限——删掉几条…」，用破折号承担连接词。
 * 判据直接查 `—` 字符：中文文案里出现单个或成对的 `—` 都该来看一眼，
 * 不写「排除某位置」这类猜测性负向断言（AGENTS.md：兜底/绕弯的正则 = 假绿来源）。
 * 英文侧同理查 ` — ` 这种 em dash 连接。
 */
assertClean('无破折号（中文侧）', /—/, '破折号当连接词：同一因果句用逗号，补充说明用句号')
assertClean('无条件「请稍后重试」已清零', /请稍后重试/, '要说重试就说清等什么（等它关掉 / 等附件导完）')

/* ── 3. 48 条 reason 的中英同键与字数 ── */
/*
 * 用运行时字典取值，而不是正则抓源码：多行值（键后换行、值在下一行）、
 * 注释穿插、同名键在 zh / en 各出现一次 —— 正则在这三种情况都会数错。
 */
let buildSync
try {
  ;({ buildSync } = require('esbuild'))
} catch {
  console.log('\n  跳过「中英同键」检查：本机没有 esbuild（apps/desktop 依赖未安装）')
}
if (buildSync) {
  const os = require('os')
  const out = path.join(os.tmpdir(), `fork-i18n-${process.pid}.cjs`)
  buildSync({
    entryPoints: [path.join(ROOT, 'apps/desktop/src/renderer/src/i18n/messages.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: out,
    external: ['react', 'react-dom'],
    logLevel: 'error'
  })
  const dicts = (() => {
    const m = require(out)
    return m.messages || m.default || m
  })()
  const zh = dicts['zh-CN'] || dicts.zhCN
  const en = dicts.en
  const get = (o, k) => k.split('.').reduce((x, p) => (x && typeof x === 'object' ? x[p] : undefined), o)

  const IMPORT_KEYS = [
    'budget', 'full', 'tooLong', 'missingRoot', 'importedProviderMissing', 'configWriteFailed',
    'targetConfigUnreadable', 'linkFailed', 'targetWriteFailed', 'noEncryption', 'targetBlocked',
    'targetUnreadable', 'copyTruncated', 'sourceSecretsCorrupt', 'sourceSecretsUnreadable',
    'sourceMcpUnreadable', 'sourceMcpCorrupt', 'sourceMcpEnabledUnknown', 'mcpWriteFailed',
    'mcpUnsafeId', 'sourceConfigUnreadable', 'sourceConfigCorrupt', 'sourceMemoryUnreadable',
    'sourceMemoryCorrupt', 'sourceDirUnreadable', 'sourceFileUnreadable', 'sourceNotAFile',
    'secretsWriteFailed', 'secretsStoreUnreadable', 'avatarCopyFailed', 'sessionHistoryLocked',
    'sessionMediaMissing'
  ].map((k) => `settings.import.reason.${k}`)
  const WTPICK_KEYS = [
    'not-a-repo', 'bad-base', 'bad-branch', 'branch-exists', 'path-exists', 'path-too-long',
    'path-inside-repo', 'path-outside-root', 'slug-collision', 'no-git', 'error',
    'needs-confirm', 'record-write-failed', 'mkdir-failed', 'add-failed', 'verify-failed'
  ].map((k) => `cf.wtpick.reason.${k}`)
  const ALL = [...IMPORT_KEYS, ...WTPICK_KEYS]

  console.log('\n== 4. 48 条 reason：中英同键 + 字数 ==')
  const missing = []
  for (const k of ALL) {
    const z = get(zh, k)
    const e = get(en, k)
    if (typeof z !== 'string' || typeof e !== 'string') missing.push(`${k}（zh=${typeof z} en=${typeof e}）`)
  }
  /* 键数必须正好 48；数错了说明键表本身抄错，先修键表再判。 */
  if (missing.length === 0 && ALL.length === 48) ok('48 条 reason 中英都存在', `zh + en 各 ${ALL.length} 条`)
  else bad('reason 中英取值不全', `${missing.length} 条缺：${missing.slice(0, 3).join(' / ')}`)
  if (ALL.length === 48) ok('键表条数 = 48', '32 import + 16 wtpick')
  else bad('键表条数不对', `实际 ${ALL.length}，应为 48`)

  /*
   * 40 字上限**只约束原因列**：界面是三列「步骤 · 对象 · 原因」，原因列窄。
   * hint / storeUnreadable 这类整行提示不受此限（实测 55 / 61 字是有意为之）。
   * 字符数用码点数（[...s].length，一个汉字算 1），不用 .length（会把代理对算 2）也不用字节数。
   */
  const L = (s) => [...s].length
  const over = ALL.map((k) => [k, L(get(zh, k))]).filter(([, n]) => n > 40)
  if (over.length === 0) ok('原因列全部 ≤40 字（码点）')
  else {
    bad('原因列有超 40 字的', `${over.length} 条`)
    for (const [k, n] of over) console.log(`         ${n}  ${k}`)
  }

  /* ImportPane 里静态引用的每个键都必须取得到 —— 缺一个，界面就露出原始错误码。 */
  const paneKeys = [...fs.readFileSync(PANE, 'utf8').matchAll(/'settings\.import\.reason\.([A-Za-z]+)'/g)].map(
    (m) => m[1]
  )
  const paneMissing = paneKeys.filter((k) => typeof get(zh, `settings.import.reason.${k}`) !== 'string')
  if (paneKeys.length >= 32 && paneMissing.length === 0)
    ok('ImportPane 引用的 32 个键都能取到', `${paneKeys.length} 个`)
  else bad('ImportPane 引用键取不到', `共 ${paneKeys.length} 个，缺 ${paneMissing.length}：${paneMissing.join(' / ')}`)

  try {
    fs.unlinkSync(out)
  } catch {}
}

console.log(fail === 0 ? `\n==RESULT== ${pass} PASS / 0 FAIL` : `\n==RESULT== ${pass} PASS / ${fail} FAIL`)
process.exit(fail === 0 ? 0 : 1)