#!/usr/bin/env node
/**
 * 阶段二 #272 判据：会话文件冷热分离（`checkpoints` / `summaries` / `thinking` / `thinkingTail` /
 * `durations` 五个冷字段写到旁文件 `<id>.cold.json`，主文件不再内嵌它们）。
 *
 * ## 被测契约（与主进程实现对齐的口径）
 *
 *  - 写：`saveOutcome` 把五个冷字段写到同目录 `<id>.cold.json`；主文件不含这五个键；21MB 级会话主文件 ≤ 原主文件
 *    JSON 大小的 20%（绝对 ≤ 4MB 只作观察值，不判 FAIL：真实会话里 todos / reqproposals 这些热字段本来就大）。
 *  - 读：主文件内嵌的五个字段优先；主文件没有且有旁文件就合并旁文件（上游旧格式照常可读）；
 *        旁文件缺失 / 截断时不抛错、降级为空，messages 与 todos 不丢。
 *  - 导入：`importSessions` 复制旁文件；上游内嵌旧格式、二开新格式（旁文件）、旧版 deva 三种来源导入后
 *    读回都完整；已存在时的判定（`decideExisting` / `appendSourceTail`）只比 messages，不看冷字段；
 *    `updated` 分支按「只增不改」把源里目标没有的冷字段键（按 toolUseId）并进来，重叠键保留目标值；
 *    `copied` 分支在同进程已预热缓存的情况下，先把旁文件搬到位再 adopt（缓存里冷字段完整）；
 *    重复导入源没变时不动旁文件（mtime 不变），目标旁文件位置被占（目录）时如实报失败、不静默。
 *  - 生命周期：`deleteSession` 连旁文件一起删；备份扫描（`scanHome`）把旁文件收进清单；索引重建不把它当会话、
 *    也不读它（用 readFileSync 计数 + 坏内容哨兵量出来）；导入闸门的会话计数不含旁文件；
 *    导入器枚举不把旁文件当成一条叫 `xxx.cold` 的会话。
 *
 * 旁文件的形状**只认扁平**（顶层就是五个字段，与实现 `coldPayloadOf` / `attachColdFields` 一致，见 `pickCold`），
 * 不认「包一层 `cold`」——那层容忍是假宽容，实现不写也不读那种形状。
 * 旁文件里除五个冷字段外还会带实现写的 `coldRev` 指纹字段（主文件同名字段与之配对）；判据不绑它的取值，
 * 只按「多出来的非冷键」忽略。
 *
 * ## 覆盖（任务口径：正常 / 空 / 长 / 错 / 重复 / 并发）
 *
 *  - 正例（`big-save` + `big-read`，21MB 级）：B0 夹具自查、B5 存盘结果、B1 主文件不含五字段、
 *    B2 主文件 ≤ 原主文件 20%、B3 旁文件含五字段且与保存前逐字段一致；新进程冷读 B6 messages / B7 todos /
 *    B8 summaries / B9 checkpoints / B10 thinking / B11 thinkingTail+durations / B12 元信息逐字段一致。
 *    `OBS T1` 单次 `saveOutcome` 耗时只作观察值（墙钟绑本机速度，硬门禁是字段完整性与主文件大小）。
 *  - 空（旁文件缺失，`missing`）与无冷字段会话（`empty`）：M1–M6；E1–E2（E3 是否生成旁文件只作观察）。
 *  - 错（`corrupt`）：旁文件截断（X1–X3）与合法 JSON 但类型不对（X4–X5；X6 只告警不判红）。
 *  - 重复（`repeat`）：连续两次保存 P1–P3（第二次后旁文件仍完整、值不变），冷读 P4 逐字段一致。
 *    另有「旧格式读入后再保存」的迁移（`inline` 的 R2 / R2b 与 `inline-read` 的 R3）。
 *  - 旧格式读取与内嵌优先（`inline`）：R0 纯内嵌读回完整；R1 主文件内嵌与旁文件都在时内嵌优先。
 *  - 导入兼容（`import` + `import-read`）：up（上游内嵌五字段）/ old（旧版 deva，只有部分冷字段）/
 *    new（真 `saveOutcome` 产出的旁文件格式）三种来源，各自 I_<kind>_1 报告 copied、
 *    I_<kind>_2..7 读回 messages / todos / summaries / checkpoints / thinking / thinkingTail+durations 与源一致；
 *    I_new_8 旁文件被原样复制到目标。
 *  - 已存在时的合并（`import-merge` + `mg-read`）：G1 消息相同、冷字段不同 → 跳过（只比 messages）；
 *    G2 源多出尾部 → updated；G3 追加后 messages 完整；G4 追加后重叠键仍是目标原值、源新增 toolUseId 的
 *    冷字段新键已合并进来（只增不改）；G5 追加后主文件仍不含五字段；G6 被跳过的那条冷字段没被源覆盖。
 *  - 三处「跳过 .cold.json」各自有量得到的断言：
 *    · 索引重建（`lc-index` 的 L4c）：旁文件改成非法 JSON 哨兵 + 给 `fs.readFileSync` 打补丁计数，重建索引时
 *      不得读它；`--break=index-no-skip` 打红；
 *    · 导入闸门计数（`gate-count` 的 C1）：`canImportFromDir` 的 summary.sessions = 真实会话数（不含旁文件）；
 *      `--break=gate-counts-cold` 打红；
 *    · 导入器枚举（`import` 的 I_9 / I_10）：导入结果里没有 `xxx.cold` 这种多余 id，目标 chats 目录也没有
 *      `xxx.cold.json` 这种多出来的文件；`--break=sid-no-skip` 打红。
 *  - 同进程缓存预热（`adopt`）：同一子进程先 `ensureSession`（只入内存）再导入同 id 的新格式源，导入后内存
 *    对象冷字段完整、再 save 后新进程冷读仍完整（adopt 顺序错→缓存被清空→下次 save 把空冷字段写出去）。
 *  - copyCold 的幂等与失败分支（`reimport`）：重复导入同源 → 旁文件 mtime 不变；目标旁文件位置被目录占住
 *    → 报失败（id = 会话 id，reason 含 target-blocked）、源旁文件字节没丢、主文件 messages 仍完整；
 *    Q4 同进程预热缓存后，copyCold 失败不做 adopt（缓存里的预热对象没被换掉）。
 *  - 第二轮审查补的断言（`degraded` / `backup-fail` / `merge-shape` / `updated-adopt-fail`）：
 *    · `degraded`（Y1–Y5，第三轮改口径）：旁文件某字段形状不合格 → getSession 带 field-shape 降级（Y1）；
 *      field-shape 是永久拒写：保存后旁文件字节不变（Y2）、主文件不沿用旧 `coldRev`（Y3）；
 *      `adoptSessionFile` 后降级标记不丢、原因转成 `rev`（Y4）；rev 降级再保存会**自愈**：主+旁 `coldRev`
 *      相同、旁文件被重写为新快照（Y5）。
 *    · `backup-fail`（Y6–Y7）：`fs.renameSync` 打桩抛 EPERM（备份改名失败）→ 不写旁文件（原字节一字不变）、
 *      主文件也不写 `coldRev`。
 *    · `merge-shape`（Y8–Y11）：目标 `summaries` 形状不合格 + 源消息严格超集 → updated；不合格字段按空表逐键合并
 *      （结果是源的合法条目，Y10）、其余合格字段重叠键仍是目标值、源新键已并入（Y11）。
 *    · `updated-adopt-fail`（Y12）：`fs.readFileSync` 打桩在 adopt 读带尾部的主文件时抛 EACCES → 不合并冷字段，
 *      追加进主文件的尾部没被缓存旧消息盖回去。
 *  - 第三轮口径：rev 降级（主旧 rev + 旁新 rev）当次不合并，但**下一次保存允许自愈**（主+旁整对重写成同一个
 *    新 `coldRev`）；read / parse / shape / field-shape / backup-failed 才永久拒写。
 *    · `self-heal`（Z1–Z7）：父进程造「主旧 rev + 旁新 rev」→ 新进程冷读 degraded=rev、冷字段全空、messages
 *      完整（Z1 Z2）→ 加一条新消息 + 新 thinking 保存一次 → 主/旁 `coldRev` 相同（Z3）、旁文件重写为新快照
 *      且新冷字段落盘（Z4）→ 再起一个进程冷读：不降级（Z5）、主/旁 rev 相同（Z6）、新冷字段与 messages 完整（Z7）。
 *    · `corrupt-trunc` 的 X7：parse 降级保存后旁文件字节一字不变（永久拒写）。
 *  - 生命周期（`lifecycle`）：L2 保存后旁文件落盘、L4 删索引后重建只列 1 条（旁文件不被当会话）、
 *    L4c 索引重建不读旁文件、L3 备份扫描收进 `<id>.cold.json`、L5 备份导出成功、L6/L7 备份还原到另一个
 *    home 后旁文件跟着回来且冷读一致、L1 删会话连旁文件一起删。
 *  - 并发：`saveOutcome` / `getSession` 都是同步函数，没有真正的并发窗口；`double-save` 用同一轮微任务里
 *    两次保存/读回验证「重复调用不互相踩」（K1–K2）。
 *
 * ## 反向注入（--break=<name>，在子进程里给导出的函数包一层，模拟实现退化）
 *   inline-kept           存盘后把冷字段也写回主文件（没拆出去）        → B1 B2
 *   sidecar-empty         存盘后把旁文件清成 {}                         → B3 B8 B9 B10 B11
 *   read-drops-messages   读回时丢 messages                             → B6
 *   no-merge-read         读回时不合并旁文件（冷字段全空）               → B8 B9 B10 B11
 *   missing-throws        旁文件缺失时 getSession 抛错                   → M1（M2–M6 级联）
 *   missing-drops-messages 旁文件缺失时读回丢 messages                   → M2
 *   corrupt-throws        旁文件不是合法 JSON 时抛错                     → X1（X2 X3 级联）
 *   repeat-loses-cold     第二次保存后旁文件没了                         → P3 P4
 *   inline-not-priority   旁文件覆盖主文件内嵌值                         → R1
 *   resave-drops-cold     旧格式读入再保存后没写旁文件                   → R2b R3
 *   import-no-sidecar     导入后不把旁文件搬过去                         → I_new_4 I_new_5 I_new_6 I_new_7 I_new_8
 *   append-wipes-cold     追加尾部时把目标的旁文件删了                   → G4
 *   delete-keeps-cold     删除会话不删旁文件                             → L1
 *   scan-excludes-cold    备份扫描把旁文件排除掉                         → L3
 *   index-no-skip         索引重建不跳过旁文件（当会话解析它）           → L4c
 *   gate-counts-cold      导入闸门把旁文件数进会话数                     → C1
 *   sid-no-skip           导入器不跳过旁文件名（当成会话 id）            → I_9 I_10
 *   adopt-before-cold     先 adopt 再搬旁文件（adopt 顺序反了）          → A1
 *   merge-no-cold         追加尾部后不合并源冷字段新键                   → G4
 *   reimport-rewrites     重复导入时源旁文件内容没变也重写               → Q1
 *   adopt-drops-degraded  adopt 只搬可枚举属性（降级标记丢）             → Y4
 *   rev-reused-on-skip    本轮没写旁文件时主文件沿用旧 coldRev           → Y3
 *   backup-fail-overwrites 备份改名失败仍覆盖旧旁文件                    → Y6
 *   shape-field-skipped   目标形状不合格字段没被合并（仍是原样字符串）   → Y10
 *   updated-adopt-fail-merges updated 分支 adopt 失败仍合并（尾部被盖回） → Y12
 *   copycold-still-adopts copyCold 失败后仍做 adopt                      → Q4
 *   rev-heal-refused      rev 降级也当永久拒写（保存不改旁文件）         → Z3 Z4（重启进程 Z5–Z7 级联）
 *   heal-rev-desync       自愈后主文件 coldRev 没同步（仍旧值）          → Z3（重启进程 Z5–Z7 级联）
 *   degraded-no-heal      degraded-adopt 里的 rev 降级被当永久拒写       → Y5
 *   parse-degrade-overwrites parse 降级保存仍覆盖旁文件                  → X7
 *
 * ## 跑法
 *
 *   node .deva/qa/check-session-cold-split.cjs
 *   node .deva/qa/check-session-cold-split.cjs --break=inline-kept
 *   node .deva/qa/check-session-cold-split.cjs --only=big          （只跑某个场景组，调试用）
 *
 * 每个场景独立子进程 + 独立 DEVA_HOME（临时目录），bundle 在父进程用 esbuild 构建一次、子进程经 QA_BUNDLE
 * 复用。只用合成夹具，绝不读写真实 `~/.deva-plus`。退出码 0 = 全通过；1 = 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO_ROOT = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'main')
const STUB = path.join(QA, 'stub-electron.cjs')
const MODE = process.argv[2] || ''
const ARGS = process.argv.slice(2)
const BREAK = (ARGS.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)
const ONLY = (ARGS.find((a) => a.startsWith('--only=')) ?? '').slice('--only='.length)

/* ── 断言计数（子进程里用：每个场景一个子进程，各算各的） ──────────────────────── */

let pass = 0
let fail = 0
const actualOf = (v) => {
  if (v === undefined) return '(undefined)'
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 260 ? s.slice(0, 260) + '…' : s
}
const ok = (id, label, extra) => {
  pass++
  console.log(`  PASS ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const bad = (id, label, extra) => {
  fail++
  console.log(`  FAIL ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
const truthy = (id, cond, label, detail) => {
  if (cond) ok(id, label)
  else bad(id, label, detail)
}
/** 观察值（耗时 / 体积这类绑本机速度的量）：打印出来但不判 FAIL。 */
const obs = (id, label, extra) => {
  console.log(`  OBS  ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}
/** 告警（实现未明确约定、只记录现状的量）：打印但不判 FAIL。 */
const warn = (id, label, extra) => {
  console.log(`  WARN ${id} ${label}${extra !== undefined ? ' :: ' + actualOf(extra) : ''}`)
}

/* ── 公共常量与工具 ─────────────────────────────────────────────────────────── */

/** 冷字段（按实现契约：这五个写到旁文件，主文件不再内嵌）。 */
const COLD_KEYS = ['checkpoints', 'summaries', 'thinking', 'thinkingTail', 'durations']
const NOW = 1700000000000
const HOUR = 3600000
const MB = 1024 * 1024

/** 字段内容指纹（比较逐字段一致用；大字符串不直接进输出）。 */
function h(v) {
  const s = JSON.stringify(v)
  return crypto.createHash('sha256').update(s === undefined ? 'undefined' : s).digest('hex').slice(0, 16)
}
const cmp = (id, label, got, expected) => {
  const g = h(got)
  const e = h(expected)
  truthy(id, g === e, label, { got: g, expected: e })
}

/** 会话 id → 主文件名 / 旁文件名（与 chat-store 的 safeId 同一白名单）。 */
const safeId = (id) => id.replace(/[^A-Za-z0-9_-]/g, '')
const chatsDirOf = (home) => path.join(home, 'data', 'chats')
const mainFileOf = (home, id) => path.join(chatsDirOf(home), `${safeId(id)}.json`)
const coldFileOf = (home, id) => path.join(chatsDirOf(home), `${safeId(id)}.cold.json`)
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 旁文件里的冷字段：**只认扁平形状**（顶层就是五个字段，与实现 `coldPayloadOf` / `attachColdFields` 的读写形状一致）。
 * 不是对象 / 没有任何一个冷字段 → null。
 */
function pickCold(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
  return COLD_KEYS.some((k) => k in doc) ? doc : null
}

/** 空值判定（降级为空的等价说法：缺省 / null / 空对象）。 */
const isEmptyCold = (v) => v === undefined || v === null || (typeof v === 'object' && Object.keys(v).length === 0)

/**
 * 旁文件里除五个冷字段之外的键（实现会带 `coldRev` 指纹；判据不绑它的取值，只把它从「逐字段一致」比较里剔掉）。
 * 只用于「旁文件里该有什么」的比对——主文件 / 读回对象上的非冷字段仍然照常逐字段比。
 */
const restOf = (doc) => {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {}
  const out = {}
  for (const k of Object.keys(doc)) if (!COLD_KEYS.includes(k)) out[k] = doc[k]
  return out
}

/**
 * 索引重建「不读旁文件」的量化手段（两件一起用，任一被读都能被抓到）：
 *  1. **坏内容哨兵**：把旁文件改成非法 JSON（`{ "QA_INDEX_NO_SKIP_SENTINEL": { "thinking": { "tu_x": "半截`）。
 *     若重建索引时把它当会话文件解析，`JSON.parse` 必然抛错（实现会 catch 成「坏文件」跳过，不会报错），
 *     所以光看结果看不出来——这也是为什么 L4 以前删了跳过也照样绿。
 *  2. **读盘计数**：在子进程里给 `fs.readFileSync` 打补丁，凡路径以 `.cold.json` 结尾的读都记进
 *     `globalThis.__QA_COLD_READS__`。重建索引只要读了旁文件，计数就非 0。
 * 两条都在 `lc-index` 里断言（L4c）。
 */
const INDEX_COLD_SENTINEL = 'QA_INDEX_NO_SKIP_SENTINEL'

/** 把某会话的旁文件改成非法 JSON（保留 `INDEX_COLD_SENTINEL` 字样便于排查是哪条夹具）。 */
function corruptColdForIndex(p) {
  fs.writeFileSync(p, `{ "${INDEX_COLD_SENTINEL}": { "thinking": { "tu_x": "半截`)
}

/** 子进程里数 `.cold.json` 的 readFileSync 次数（返回恢复函数；`get` 取计数）。 */
function patchColdReads() {
  const fsm = require('fs')
  const orig = fsm.readFileSync
  const reads = []
  globalThis.__QA_COLD_READS__ = reads
  fsm.readFileSync = function (p, ...rest) {
    const s = String(p)
    if (s.endsWith('.cold.json')) reads.push(path.basename(s))
    return orig.call(fsm, p, ...rest)
  }
  return () => {
    fsm.readFileSync = orig
  }
}

/* ── 夹具（父进程写盘与子进程算期望共用同一份，保证确定一致） ─────────────────── */

/** 21MB 级合成会话：五个冷字段合计 ≈ 21MB，messages ≈ 1.5MB（拆分后主文件约 1.5MB）。 */
function bigFixture() {
  const messages = []
  for (let i = 0; i < 30; i++) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `big-${i}:` + 'a'.repeat(50000) })
  const cps = []
  for (let i = 0; i < 8000; i++) {
    cps.push({ kind: 'file', path: `E:/work/project/src/module-${i}.ts`, post: `post-${i}`, seq: i, added: i, removed: 1 })
  }
  const summaries = {}
  for (let i = 0; i < 3000; i++) summaries[`s_${String(i).padStart(4, '0')}`] = `summary-${i}:` + 'z'.repeat(280)
  const durations = {}
  for (let i = 0; i < 200; i++) durations[`tu_d_${i}`] = 100 + i
  return {
    id: 'sess-big',
    title: '大夹具会话',
    createdAt: NOW - 30 * HOUR,
    updatedAt: NOW,
    messages,
    todos: [{ id: 'td-big', listId: 'l-big', title: '大夹具清单', items: [{ content: '做一件事', status: 'pending' }], at: NOW }],
    summaries,
    thinking: { tu_big_1: 't'.repeat(18 * MB) },
    thinkingTail: { 'anc-big': 'q'.repeat(2 * MB) },
    checkpoints: { tu_big_1: cps },
    durations,
    lastKnown: { 'e:/work/project/src/module-0.ts': 'post-0' }
  }
}

/** 五个冷字段的 JSON 字节数合计（B0 夹具自查）。 */
function coldBytesOf(fx) {
  let total = 0
  for (const k of COLD_KEYS) total += Buffer.byteLength(JSON.stringify(fx[k] ?? null))
  return total
}

/** 小夹具：五个冷字段 + messages + todos + 一个非冷字段（lastKnown）。 */
function smallFixture(id) {
  return {
    id,
    title: `${id} 标题`,
    createdAt: NOW - 10 * HOUR,
    updatedAt: NOW - HOUR,
    messages: [
      { role: 'user', content: `${id} 第一句` },
      { role: 'assistant', content: `${id} 回答第一句` },
      { role: 'user', content: `${id} 第二句` },
      { role: 'assistant', content: `${id} 收尾回答` }
    ],
    todos: [
      {
        id: `td-${id}`,
        listId: `l-${id}`,
        title: `${id} 清单`,
        items: [
          { content: '一项待办', status: 'pending' },
          { content: '已完成项', status: 'completed' }
        ],
        at: NOW - 2 * HOUR
      }
    ],
    summaries: { [`tu_${id}_1`]: `${id} 摘要一`, [`tu_${id}_2`]: `${id} 摘要二` },
    thinking: { [`tu_${id}_1`]: `${id} 思考一`.repeat(10), [`tu_${id}_2`]: `${id} 思考二`.repeat(5) },
    thinkingTail: { [`anc-${id}`]: `${id} 收尾思考`.repeat(6) },
    durations: { [`tu_${id}_1`]: 1234, [`tu_${id}_2`]: 567 },
    checkpoints: {
      [`tu_${id}_1`]: [{ kind: 'file', path: `E:/work/${id}.ts`, post: 'post-1', seq: 1, added: 3, removed: 1 }]
    },
    lastKnown: { [`e:/work/${id}.ts`]: 'post-1' }
  }
}

/** 上游旧格式：五个冷字段全部内嵌在主文件里。 */
function upstreamInlineFixture(id) {
  return { ...smallFixture(id), title: `${id} 上游内嵌会话` }
}

/** 旧版 deva：只有部分冷字段（summaries / thinking / checkpoints 内嵌），没有 thinkingTail / durations。 */
function oldDevaFixture() {
  const f = smallFixture('old-deva')
  delete f.thinkingTail
  delete f.durations
  delete f.lastKnown
  f.title = '旧版 deva 会话'
  f.bucket = 'legacy-project-bucket'
  return f
}

/** `import` 场景的三种来源（父进程写盘与子进程算期望都调这一份）。 */
function importKinds() {
  return [
    { key: 'up', id: 'up-inline', fx: upstreamInlineFixture('up-inline') },
    { key: 'old', id: 'old-deva', fx: oldDevaFixture() },
    { key: 'new', id: 'new-split', fx: smallFixture('new-split') }
  ]
}

/**
 * `merge-shape` 场景夹具（第二轮审查第 10 条）：
 *  - 目标（旧格式内嵌）的 `summaries` 形状不合格（字符串，不是 Record<string,string>），其余冷字段合法；
 *  - 源（旧格式内嵌）消息是目标的严格超集（→ updated 分支）、冷字段全部合法且带新键 `SHAPE_NEW_KEY`。
 * 期望：`mergeColdAdditive` 对目标不合格的那个字段「按空表逐键合并」（结果 = 源的合法条目），其余字段遵守
 * 「只增不改」（重叠键仍是目标原值、新键并入）。
 */
const BAD_TARGET_SUMMARIES = '目标这个字段形状不合格'
const SHAPE_NEW_KEY = 'tu_shape-up_new'
const SHAPE_TAIL = { role: 'assistant', content: 'shape-merge 源侧尾部消息' }
function shapeTargetDoc(id) {
  const f = smallFixture(id)
  return { ...f, summaries: BAD_TARGET_SUMMARIES }
}
function shapeSourceDoc(id) {
  const f = smallFixture(id)
  return {
    ...f,
    messages: [...f.messages, SHAPE_TAIL],
    summaries: { [`tu_${id}_1`]: '源侧摘要', [SHAPE_NEW_KEY]: '源侧新摘要' },
    thinking: { [`tu_${id}_1`]: '源侧思考', [SHAPE_NEW_KEY]: '源侧新思考' },
    thinkingTail: { [`anc-${id}`]: '源侧收尾', [SHAPE_NEW_KEY]: '源侧新收尾' },
    durations: { [`tu_${id}_1`]: 42, [SHAPE_NEW_KEY]: 43 },
    checkpoints: {
      [`tu_${id}_1`]: [{ kind: 'file', path: 'E:/src-shape.ts', post: 'src', seq: 9 }],
      [SHAPE_NEW_KEY]: [{ kind: 'file', path: 'E:/src-shape-new.ts', post: 'srcnew', seq: 1 }]
    }
  }
}

/** 无冷字段会话的 messages（`empty` 场景）。 */
const emptyMessages = () => [
  { role: 'user', content: '你好' },
  { role: 'assistant', content: '你好，有什么能帮你' }
]

/* ── 反向注入：在子进程里给导出的函数包一层，模拟实现退化 ─────────────────────── */

const homeDir = () => process.env.DEVA_HOME

const BREAKS = {
  /* 存盘后把冷字段又写回主文件（等于没拆出去）→ B1（主文件含五字段）/ B2（主文件没瘦身，仍 ≈ 原大小）红。 */
  'inline-kept': {
    case: 'big',
    expect: ['B1', 'B2'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const r = real(id)
        const main = readJson(mainFileOf(homeDir(), id))
        const cold = pickCold(readJson(coldFileOf(homeDir(), id)))
        if (main && cold) {
          Object.assign(main, cold)
          fs.writeFileSync(mainFileOf(homeDir(), id), JSON.stringify(main, null, 2))
        }
        return r
      }
    }
  },
  /* 存盘后把旁文件清成 {} → B3（旁文件被清空）+ 读回 B8–B11（冷字段降级为空）红。 */
  'sidecar-empty': {
    case: 'big',
    expect: ['B3', 'B8', 'B9', 'B10', 'B11'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const r = real(id)
        if (fs.existsSync(coldFileOf(homeDir(), id))) fs.writeFileSync(coldFileOf(homeDir(), id), '{}')
        return r
      }
    }
  },
  /* 读回时丢 messages → B6 红。 */
  'read-drops-messages': {
    case: 'big',
    expect: ['B6'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        const s = real(id)
        return s ? { ...s, messages: [] } : s
      }
    }
  },
  /* 读回时不合并旁文件（冷字段全空）→ B8/B9/B10/B11 红（messages / todos 仍完整）。 */
  'no-merge-read': {
    case: 'big',
    expect: ['B8', 'B9', 'B10', 'B11'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        const s = real(id)
        if (s) for (const k of COLD_KEYS) delete s[k]
        return s
      }
    }
  },
  /* 旁文件缺失时读取抛错（不降级）→ M1 红，读不出来的 M2–M6 随之级联红。 */
  'missing-throws': {
    case: 'missing',
    expect: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        if (fs.existsSync(mainFileOf(homeDir(), id)) && !fs.existsSync(coldFileOf(homeDir(), id))) {
          throw new Error('QA_BREAK: 旁文件缺失')
        }
        return real(id)
      }
    }
  },
  /* 旁文件缺失时读回丢 messages → M2 红。 */
  'missing-drops-messages': {
    case: 'missing',
    expect: ['M2'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        const s = real(id)
        if (s && fs.existsSync(mainFileOf(homeDir(), id)) && !fs.existsSync(coldFileOf(homeDir(), id))) {
          return { ...s, messages: [] }
        }
        return s
      }
    }
  },
  /* 旁文件不是合法 JSON 时读回抛错（不降级）→ X1 红，读不出来的 X2/X3 级联红。 */
  'corrupt-throws': {
    case: 'corrupt',
    expect: ['X1', 'X2', 'X3'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        const p = coldFileOf(homeDir(), id)
        if (fs.existsSync(p)) JSON.parse(fs.readFileSync(p, 'utf8'))
        return real(id)
      }
    }
  },
  /* 第二次保存把旁文件弄丢 → P3（旁文件仍完整）/ P4（读回逐字段一致）红。 */
  'repeat-loses-cold': {
    case: 'repeat',
    expect: ['P3', 'P4'],
    wrap(api) {
      const real = api.saveOutcome
      let calls = 0
      api.saveOutcome = (id) => {
        const r = real(id)
        calls++
        if (calls >= 2) fs.rmSync(coldFileOf(homeDir(), id), { force: true })
        return r
      }
    }
  },
  /* 旁文件覆盖主文件内嵌值（内嵌不优先）→ R1 红。 */
  'inline-not-priority': {
    case: 'inline',
    expect: ['R1'],
    wrap(api) {
      const real = api.getSession
      api.getSession = (id) => {
        const s = real(id)
        const cold = pickCold(readJson(coldFileOf(homeDir(), id)))
        if (s && cold) for (const k of COLD_KEYS) s[k] = cold[k]
        return s
      }
    }
  },
  /* 旧格式读入后再保存没写旁文件（主文件又没了内嵌字段 → 冷数据丢了）→ R2b / R3 红。 */
  'resave-drops-cold': {
    case: 'inline',
    expect: ['R2b', 'R3'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const r = real(id)
        fs.rmSync(coldFileOf(homeDir(), id), { force: true })
        return r
      }
    }
  },
  /* 导入后不把旁文件搬过去 → 新格式来源读回缺冷字段、目标也没有旁文件。 */
  'import-no-sidecar': {
    case: 'import',
    expect: ['I_new_4', 'I_new_5', 'I_new_6', 'I_new_7', 'I_new_8'],    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        for (const id of [...(r.copied || []), ...(r.updated || [])]) fs.rmSync(coldFileOf(homeDir(), id), { force: true })
        return r
      }
    }
  },
  /* 追加尾部时把目标的旁文件删了 → G4（追加后冷字段仍是目标原值）红。 */
  'append-wipes-cold': {
    case: 'import-merge',
    expect: ['G4'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        for (const id of r.updated || []) fs.rmSync(coldFileOf(homeDir(), id), { force: true })
        return r
      }
    }
  },
  /* 删除会话不删旁文件 → L1 红。 */
  'delete-keeps-cold': {
    case: 'lifecycle',
    expect: ['L1'],
    wrap(api) {
      const real = api.deleteSession
      api.deleteSession = (id) => {
        real(id)
        fs.writeFileSync(coldFileOf(homeDir(), id), '{}')
      }
    }
  },
  /* 备份扫描把旁文件排除掉 → L3 红。 */
  'scan-excludes-cold': {
    case: 'lifecycle',
    expect: ['L3'],
    wrap(api) {
      const real = api.scanHome
      api.scanHome = async (home, onTick) => {
        const r = await real(home, onTick)
        r.files = r.files.filter((f) => !f.path.endsWith('.cold.json'))
        return r
      }
    }
  },
  /* 索引重建不跳过旁文件（把 `.cold.json` 当会话文件读一遍，且内容坏就静默当坏文件）→ L4c 红。 */
  'index-no-skip': {
    case: 'lifecycle',
    expect: ['L4c'],
    wrap(api) {
      const real = api.listSessions
      api.listSessions = () => {
        const r = real()
        const dir = chatsDirOf(homeDir())
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.cold.json')) continue
          // 模拟「没跳过」：按会话文件解析它（坏内容 → JSON.parse 抛错被吞），并记一次读盘
          try {
            JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
          } catch {
            /* 与实现里「坏文件跳过」同形 */
          }
        }
        return r
      }
    }
  },
  /* 导入闸门把旁文件数进会话数 → C1 红。 */
  'gate-counts-cold': {
    case: 'gate-count',
    expect: ['C1'],
    wrap(api) {
      const real = api.canImportFromDir
      api.canImportFromDir = (dir) => {
        const r = real(dir)
        const dirChats = chatsDirOf(dir)
        const extra = fs.existsSync(dirChats) ? fs.readdirSync(dirChats).filter((n) => n.endsWith('.cold.json')).length : 0
        if (r && r.ok && r.summary) r.summary = { ...r.summary, sessions: r.summary.sessions + extra }
        return r
      }
    }
  },
  /* 导入器不跳过旁文件名（`<id>.cold.json` 被当成一条 id 叫 `<id>.cold` 的会话）：导入报告多出 `xxx.cold`
   * 这样的 id（I_9），且 `<extraId>.json` = `xxx.cold.json` 这种多余文件落在目标 chats 目录（I_10）。 */
  'sid-no-skip': {
    case: 'import',
    expect: ['I_9', 'I_10'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const dir = chatsDirOf(homeDir())
        const srcDir = chatsDirOf(src)
        for (const name of fs.existsSync(srcDir) ? fs.readdirSync(srcDir) : []) {
          if (!name.endsWith('.cold.json')) continue
          const extraId = name.slice(0, -5) // `xxx.cold`
          if (!(r.copied || []).includes(extraId)) r.copied = [...(r.copied || []), extraId]
          /*
           * 「旁文件被当成一条会话、内容没有 id → 判坏源 → 原样复制」：目标落点按 `<extraId>.json` 算，就是
           * `xxx.cold.json`。真实实现里这还会把原来的旁文件覆写掉——这里只造出**多出来的那个文件名**：
           * 在目标目录写一个 `xxx.cold.json` 已经是存在的（旁文件本来就叫这名），所以「多出来」表现为
           * **同名文件被坏源覆写**：内容变成旁文件字节（没有 id）→ 旁文件不再是合法冷字段。
           * I_10 判：旁文件必须是合法冷字段形状（被坏源覆写后就不是了）。
           */
          const dest = path.join(dir, `${extraId}.json`)
          fs.writeFileSync(dest, `{"QA_SID_NO_SKIP":true,"id":null,"messages":[]}`)
        }
        return r
      }
    }
  },
  /* 先 adopt 再搬旁文件（顺序反了）：导入后缓存里的冷字段没了 → A1（内存对象）红；再 save 一次时缓存是空的
   * （「空不覆盖实」只保住磁盘旁文件），下一次冷读仍按旁文件合并——所以 A3 在这个实现下是绿的、A2 也绿。
   * 因此期望只写 A1（真能变红的那条）。 */
  'adopt-before-cold': {
    case: 'adopt',
    expect: ['A1'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const s = api.getSession('adopt-1')
        if (s) for (const k of COLD_KEYS) delete s[k]
        api.saveOutcome('adopt-1')
        return r
      }
    }
  },
  /* 追加尾部后不合并源冷字段新键（updated 分支丢源侧新 toolUseId 的边车）→ G4 红。 */
  /* 追加尾部后不合并源冷字段的新键（模拟「只做 appendSourceTail、没做 mergeColdAdditive」）。
   * 注入必须让下一次冷读**按字段合并路径**走（不是因指纹不符整条降级），否则 G4 变红的原因和它想验的
   * 「新键没并进来」混在一起：所以删键之后把旁文件与主文件里的 `coldRev` 一并去掉——主文件没指纹时
   * attachColdFields 不核指纹、按字段合并；此时重叠键仍是目标原值（overlapDiff 空）、只有新键缺（missingNew 非空）。 */
  'merge-no-cold': {
    case: 'import-merge',
    expect: ['G4'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const dir = chatsDirOf(homeDir())
        for (const id of r.updated || []) {
          const p = path.join(dir, `${id}.cold.json`)
          const cold = readJson(p)
          if (!cold) continue
          for (const k of COLD_KEYS) {
            const v = cold[k]
            if (!v || typeof v !== 'object') continue
            delete v[MG_NEW_TU]
          }
          delete cold.coldRev
          fs.writeFileSync(p, JSON.stringify(cold, null, 2))
          const mp = path.join(dir, `${id}.json`)
          const main = readJson(mp)
          if (main) {
            delete main.coldRev
            fs.writeFileSync(mp, JSON.stringify(main, null, 2))
          }
        }
        return r
      }
    }
  },
  /* 重复导入时源旁文件内容没变也重写（mtime 被刷）→ Q1 红。
   * 子进程里要模拟「重写」：把旁文件字节原样写回也会刷新 mtime，但必须在**第二次导入之后**做——
   * 这样即便实现真的没重写（same 分支 return），注入也会把 mtime 改掉 → Q1 必须红。 */
  'reimport-rewrites': {
    case: 'reimport',
    expect: ['Q1'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const dir = chatsDirOf(homeDir())
        for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
          if (!name.endsWith('.cold.json')) continue
          const p = path.join(dir, name)
          const raw = fs.readFileSync(p, 'utf8')
          const st = fs.statSync(p)
          fs.writeFileSync(p, raw)
          fs.utimesSync(p, new Date(st.mtimeMs + 5000), new Date(st.mtimeMs + 5000))
        }
        return r
      }
    }
  },
  /* ── 第二轮审查之后补的反向注入（新增断言各自的「删掉实现就变红」证明） ── */
  /* adoptSessionFile 只搬可枚举属性（旧行为）：不可枚举的降级标记在 adopt 后丢了 → Y4 红。 */
  'adopt-drops-degraded': {
    case: 'degraded',
    expect: ['Y4'],
    wrap(api) {
      const real = api.adoptSessionFile
      api.adoptSessionFile = (id, opts) => {
        const r = real(id, opts)
        const s = api.getSession(id)
        // 模拟旧实现：Object.assign 搬不过不可枚举属性 → 把缓存对象上的不可枚举自有属性全删掉
        if (s) {
          for (const k of Object.getOwnPropertyNames(s)) {
            if (!Object.prototype.propertyIsEnumerable.call(s, k)) delete s[k]
          }
        }
        return r
      }
    }
  },
  /* 本轮没写旁文件（降级）时主文件沿用旧 coldRev（旧行为）→ Y3 红。 */
  'rev-reused-on-skip': {
    case: 'degraded',
    expect: ['Y3'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const o = real(id)
        const mp = mainFileOf(homeDir(), id)
        const m = readJson(mp)
        if (m && !('coldRev' in m)) {
          m.coldRev = '1:old-rev-reused'
          fs.writeFileSync(mp, JSON.stringify(m, null, 2))
        }
        return o
      }
    }
  },
  /* 备份改名失败仍然覆盖旧旁文件（旧行为）→ Y6 红。 */
  'backup-fail-overwrites': {
    case: 'backup-fail',
    expect: ['Y6'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const o = real(id)
        const s = api.ensureSession(id, { focusRoot: null })
        const payload = {}
        for (const k of COLD_KEYS) if (s[k] !== undefined) payload[k] = s[k]
        if (Object.keys(payload).length > 0) {
          fs.writeFileSync(coldFileOf(homeDir(), id), JSON.stringify({ ...payload, coldRev: '1:forced' }, null, 2))
        }
        return o
      }
    }
  },
  /* 目标字段形状不合格时没做合并（仍旧原样留着字符串）→ Y10 红。 */
  'shape-field-skipped': {
    case: 'merge-shape',
    expect: ['Y10'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const s = api.getSession(process.env.QA_ID || 'shape-up')
        if (s) s.summaries = BAD_TARGET_SUMMARIES
        return r
      }
    }
  },
  /* updated 分支 adopt 失败仍继续合并（旧行为）：saveOutcome 用缓存里的旧 messages 把刚追加的尾部盖回去 → Y12 红。 */
  'updated-adopt-fail-merges': {
    case: 'updated-adopt-fail',
    expect: ['Y12'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        const s = api.getSession(process.env.QA_ID || 'upd-fail')
        if (s) api.saveOutcome(s.id)
        return r
      }
    }
  },
  /* copyCold 失败后仍做 adopt（旧行为）：缓存被换成新主文件那份（messages 是源的）→ Q4 红。 */
  'copycold-still-adopts': {
    case: 'reimport',
    expect: ['Q4'],
    wrap(api) {
      const real = api.importSessions
      api.importSessions = (src) => {
        const r = real(src)
        api.adoptSessionFile('blk-1', { reloadCold: true })
        return r
      }
    }
  },
  /* ── 第三轮口径（rev 降级自愈）的反向注入 ── */
  /* rev 降级也当永久拒写（旧行为）：保存后旁文件还原旧字节、主文件去掉 coldRev → Z3 Z4 红（重启进程里 Z5–Z7 跟着红）。 */
  'rev-heal-refused': {
    case: 'self-heal',
    expect: ['Z3', 'Z4'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const s = api.getSession(id)
        const wasRev = !!s && api.coldDegradedReason(s) === 'rev'
        const coldPath = coldFileOf(homeDir(), id)
        const oldBytes = wasRev && fs.existsSync(coldPath) ? fs.readFileSync(coldPath, 'utf8') : null
        const o = real(id)
        if (wasRev) {
          if (oldBytes !== null) fs.writeFileSync(coldPath, oldBytes)
          const mp = mainFileOf(homeDir(), id)
          const m = readJson(mp)
          if (m && 'coldRev' in m) {
            delete m.coldRev
            fs.writeFileSync(mp, JSON.stringify(m, null, 2))
          }
        }
        return o
      }
    }
  },
  /* 自愈写了旁文件但主文件 coldRev 没同步（仍是旧值）→ Z3 红（主/旁 rev 不相同；重启进程里 Z5–Z7 跟着红）。 */
  'heal-rev-desync': {
    case: 'self-heal',
    expect: ['Z3'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const s = api.getSession(id)
        const wasRev = !!s && api.coldDegradedReason(s) === 'rev'
        const o = real(id)
        if (wasRev) {
          const mp = mainFileOf(homeDir(), id)
          const m = readJson(mp)
          if (m) {
            m.coldRev = '1:stale-old-rev'
            fs.writeFileSync(mp, JSON.stringify(m, null, 2))
          }
        }
        return o
      }
    }
  },
  /* degraded-adopt 里的 rev 降级被当永久拒写（旧行为）→ Y5 红（旁文件没被重写、主文件没拿到新指纹）。 */
  'degraded-no-heal': {
    case: 'degraded',
    expect: ['Y5'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const s = api.getSession(id)
        const wasRev = !!s && api.coldDegradedReason(s) === 'rev'
        const coldPath = coldFileOf(homeDir(), id)
        const oldBytes = wasRev && fs.existsSync(coldPath) ? fs.readFileSync(coldPath, 'utf8') : null
        const o = real(id)
        if (wasRev) {
          if (oldBytes !== null) fs.writeFileSync(coldPath, oldBytes)
          const mp = mainFileOf(homeDir(), id)
          const m = readJson(mp)
          if (m && 'coldRev' in m) {
            delete m.coldRev
            fs.writeFileSync(mp, JSON.stringify(m, null, 2))
          }
        }
        return o
      }
    }
  },
  /* parse 降级也当可覆盖（旧行为）：保存后把截断的旁文件改写 → X7 红。 */
  'parse-degrade-overwrites': {
    case: 'corrupt',
    expect: ['X7'],
    wrap(api) {
      const real = api.saveOutcome
      api.saveOutcome = (id) => {
        const s = api.getSession(id)
        const wasParse = !!s && api.coldDegradedReason(s) === 'parse'
        const o = real(id)
        if (wasParse) {
          fs.writeFileSync(coldFileOf(homeDir(), id), JSON.stringify({ summaries: {}, coldRev: '1:forced' }, null, 2))
        }
        return o
      }
    }
  }
}

function applyBreak(api, name) {
  const spec = BREAKS[name]
  if (!spec) throw new Error(`未知 QA_BREAK=${name}；可选：${Object.keys(BREAKS).join(' / ')}`)
  spec.wrap(api)
}

/* ── 子进程：把 bundle 里的导出整理成 api（反向注入包在这一层） ───────────────── */

function makeApi(raw) {
  const api = {
    ensureSession: raw.chatStore.ensureSession,
    saveOutcome: raw.chatStore.saveOutcome,
    getSession: raw.chatStore.getSession,
    deleteSession: raw.chatStore.deleteSession,
    listSessions: raw.chatStore.listSessions,
    adoptSessionFile: raw.chatStore.adoptSessionFile,
    coldDegradedReason: raw.sessionCold.coldDegradedReason,
    importSessions: raw.importer.importSessions,
    canImportFromDir: raw.gate.canImportFromDir,
    scanHome: raw.manifest.scanHome,
    exportBundle: raw.exportBundle,
    restoreBundle: raw.restoreBundle
  }
  if (process.env.QA_BREAK) applyBreak(api, process.env.QA_BREAK)
  return api
}

function safeGet(api, id) {
  try {
    const s = api.getSession(id)
    return { s, err: s ? null : 'getSession 返回 undefined' }
  } catch (e) {
    return { s: undefined, err: String((e && e.message) || e) }
  }
}

/** 把夹具塞进一条真会话对象（`ensureSession` 新建/取出 → 赋值 → 由 `saveOutcome` 落盘）。 */
function seedSession(api, id, fx, title) {
  const s = api.ensureSession(id, { focusRoot: null })
  s.title = title || fx.title || `${id} 标题`
  s.createdAt = fx.createdAt ?? s.createdAt
  s.updatedAt = fx.updatedAt ?? s.updatedAt
  s.messages = fx.messages
  s.todos = fx.todos
  s.summaries = fx.summaries
  s.thinking = fx.thinking
  s.thinkingTail = fx.thinkingTail
  s.durations = fx.durations
  s.checkpoints = fx.checkpoints
  if (fx.lastKnown) s.lastKnown = fx.lastKnown
  return s
}

/* ── 子进程：各场景断言 ─────────────────────────────────────────────────────── */

/* 追加尾部场景：尾部消息带一条 tool_use（id = MG_NEW_TU），源侧冷字段里有该 toolUseId 的新键
 * （thinking / summaries / checkpoints / durations）——用来测「updated 只增不改地合并源冷字段」：
 * 新键必须被并进来，重叠键必须仍是目标原值。 */
const MG_NEW_TU = 'tu_mg_tail_new'
const MG_TAIL_MSG = {
  role: 'assistant',
  content: [{ type: 'tool_use', id: MG_NEW_TU, name: 'board_draft', input: { title: '源侧新卡' } }]
}
/** 源侧（mg-tail.json）带的冷字段：重叠键给不同值（不该覆盖目标），新键给新值（该合并进来）。 */
const MG_SRC_THINKING = { 'tu_mg-tail_1': '源侧不同的思考', [MG_NEW_TU]: '源侧新思考' }
const MG_SRC_SUMMARIES = { 'tu_mg-tail_1': '源侧不同的摘要', [MG_NEW_TU]: '源侧新摘要' }
const MG_SRC_CHECKPOINTS = {
  'tu_mg-tail_1': [{ kind: 'file', path: 'E:/src-diff.ts', post: 'src-post', seq: 9, added: 1, removed: 1 }],
  [MG_NEW_TU]: [{ kind: 'file', path: 'E:/src-new.ts', post: 'new-post', seq: 1, added: 2, removed: 0 }]
}
const MG_SRC_DURATIONS = { 'tu_mg-tail_1': 999, [MG_NEW_TU]: 888 }

/** `updated-adopt-fail` 场景：源比目标多出来的尾部消息（内容里的标记用来让 readFileSync 打桩认出「已追加后的主文件」）。 */
const UPD_FAIL_TAIL = { role: 'assistant', content: 'QA_UPD_FAIL_TAIL_MARKER：源侧多出来的一轮' }

/** `self-heal` 场景（第三轮口径）：rev 降级后新加的一条消息与新 thinking。 */
const HEAL_NEW_MSG = { role: 'assistant', content: 'QA_HEAL_NEW_MSG：自愈时新加的一条消息' }
const HEAL_NEW_THINKING = 'QA_HEAL_NEW_THINKING：自愈时新写入的思考'

const SCENARIOS = {
  /* 正例（21MB 级）：保存下来之后，主文件不含五个冷字段、且只剩原主文件的 ≤ 20%；旁文件含五个冷字段且与保存前一致。 */
  'big-save': (api) => {
    const home = process.env.DEVA_HOME
    const fx = bigFixture()
    const coldBytes = coldBytesOf(fx)
    truthy('B0', coldBytes >= 20 * MB, '夹具是 21MB 级（五个冷字段合计 ≥ 20MB）', {
      coldBytes,
      messagesBytes: Buffer.byteLength(JSON.stringify(fx.messages))
    })
    const seeded = seedSession(api, fx.id, fx)
    /* 拆分前「原主文件」的 JSON 大小（与 saveOutcome 同一序列化口径：JSON.stringify(…, null, 2)；夹具无媒体 blob）。 */
    const baselineBytes = Buffer.byteLength(JSON.stringify(seeded, null, 2))
    const t0 = performance.now()
    let outcome
    try {
      outcome = api.saveOutcome(fx.id)
    } catch (e) {
      bad('B5', "saveOutcome 返回 'saved'", String((e && e.message) || e))
      return
    }
    const ms = performance.now() - t0
    obs('T1', '单次 saveOutcome 耗时（观察值，不判 FAIL；硬门禁是主文件大小与读回一致性）', { ms: +ms.toFixed(1), outcome })
    truthy('B5', outcome === 'saved', "saveOutcome 返回 'saved'", { outcome })

    const mainPath = mainFileOf(home, fx.id)
    const mainRaw = fs.existsSync(mainPath) ? fs.readFileSync(mainPath, 'utf8') : ''
    let main = null
    try {
      main = JSON.parse(mainRaw)
    } catch {
      /* 解析失败 → 留 null，B1 判红 */
    }
    const present = main ? COLD_KEYS.filter((k) => k in main) : [...COLD_KEYS]
    truthy('B1', !!main && present.length === 0, '主文件不含五个冷字段（checkpoints / summaries / thinking / thinkingTail / durations）', {
      parseOk: !!main,
      stillPresent: present
    })
    const mainBytes = Buffer.byteLength(mainRaw)
    const coldPath = coldFileOf(home, fx.id)
    const mainShare = baselineBytes > 0 ? mainBytes / baselineBytes : Infinity
    /*
     * 口径（按真实会话 sess_mwh4e9ts_e6 实测：原 22.7MB → 主文件 3.23MB + 旁文件 19.44MB，主文件里 todos 0.7M、
     * reqproposals 0.56M 这些热字段本来就大）：硬门禁是相对线「主文件 ≤ 原主文件 JSON 大小的 20%」，
     * 绝对 4MB 只作观察值打印，不判 FAIL（真实数据会擦 3MB 那条早期估算的绝对线）。
     */
    obs('B2v', '实测字节：主文件 / 拆分前原主文件 / 旁文件（B2 门禁是主文件 ≤ 原主文件 20%；绝对 ≤ 4MB 仅观察）', {
      mainBytes,
      baselineBytes,
      mainSharePct: +(mainShare * 100).toFixed(1),
      coldFileBytes: fs.existsSync(coldPath) ? fs.statSync(coldPath).size : 0,
      under4MB: mainBytes <= 4 * MB
    })
    truthy(
      'B2',
      baselineBytes > 0 && mainBytes > 0 && mainShare <= 0.2,
      '主文件 ≤ 原主文件 JSON 大小的 20%（拆分后主文件只剩热字段）',
      { mainSharePct: +(mainShare * 100).toFixed(1), mainBytes, baselineBytes }
    )

    const coldObj = pickCold(readJson(coldPath))
    const mismatch = coldObj ? COLD_KEYS.filter((k) => h(coldObj[k]) !== h(fx[k])) : [...COLD_KEYS]
    truthy('B3', fs.existsSync(coldPath) && !!coldObj && mismatch.length === 0, '旁文件 <id>.cold.json 存在且五个冷字段与保存前逐字段一致', {
      exists: fs.existsSync(coldPath),
      coldBytes: fs.existsSync(coldPath) ? fs.statSync(coldPath).size : 0,
      mismatch,
      extraKeys: Object.keys(restOf(coldObj)).slice(0, 4)
    })
  },

  /* 正例（新进程冷读）：合并后的内容与保存前逐字段一致。 */
  'big-read': (api) => {
    const fx = bigFixture()
    const { s, err } = safeGet(api, fx.id)
    const ids = ['B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12']
    if (!s) {
      for (const id of ids) bad(id, '冷读失败：getSession 没有返回会话', err)
      return
    }
    cmp('B6', '读回 messages 与保存前一致（全部 30 条）', s.messages, fx.messages)
    cmp('B7', '读回 todos 与保存前一致', s.todos, fx.todos)
    cmp('B8', '读回 summaries 与保存前一致', s.summaries, fx.summaries)
    cmp('B9', '读回 checkpoints 与保存前一致', s.checkpoints, fx.checkpoints)
    cmp('B10', '读回 thinking 与保存前一致', s.thinking, fx.thinking)
    truthy('B11', h(s.thinkingTail) === h(fx.thinkingTail) && h(s.durations) === h(fx.durations), '读回 thinkingTail / durations 与保存前一致', {
      thinkingTail: h(s.thinkingTail) === h(fx.thinkingTail),
      durations: h(s.durations) === h(fx.durations)
    })
    truthy(
      'B12',
      s.id === fx.id && s.title === fx.title && s.createdAt === fx.createdAt && s.updatedAt === fx.updatedAt && h(s.lastKnown) === h(fx.lastKnown),
      '非冷字段（id / title / createdAt / updatedAt / lastKnown）读回不变',
      { id: s.id === fx.id, title: s.title, createdAt: s.createdAt === fx.createdAt, updatedAt: s.updatedAt === fx.updatedAt, lastKnown: h(s.lastKnown) === h(fx.lastKnown) }
    )
  },

  /* 小夹具存盘（其它场景的前置步骤）。 */
  'small-save': (api) => {
    const id = process.env.QA_ID
    const fx = smallFixture(id)
    seedSession(api, id, fx)
    const o = api.saveOutcome(id)
    console.log(
      `  (前置) ${id}: saveOutcome=${o} main=${fs.existsSync(mainFileOf(process.env.DEVA_HOME, id))} cold=${fs.existsSync(coldFileOf(process.env.DEVA_HOME, id))}`
    )
  },

  /* 空 / 缺失：旁文件不在时照常读，messages 与 todos 完整，冷字段降级为空。 */
  missing: (api) => {
    const id = process.env.QA_ID
    const fx = smallFixture(id)
    const { s, err } = safeGet(api, id)
    truthy('M1', !!s && !err, '旁文件缺失时 getSession 不抛错、仍返回会话', err || { id: s.id })
    if (!s) {
      for (const k of ['M2', 'M3', 'M4', 'M5', 'M6']) bad(k, 'getSession 没返回会话，无法继续', err)
      return
    }
    cmp('M2', '旁文件缺失时 messages 完整', s.messages, fx.messages)
    cmp('M3', '旁文件缺失时 todos 完整', s.todos, fx.todos)
    truthy('M4', isEmptyCold(s.summaries), '旁文件缺失时 summaries 降级为空', { got: actualOf(s.summaries) })
    truthy('M5', isEmptyCold(s.thinking), '旁文件缺失时 thinking 降级为空', { got: actualOf(s.thinking) })
    truthy(
      'M6',
      isEmptyCold(s.checkpoints) && isEmptyCold(s.thinkingTail) && isEmptyCold(s.durations),
      '旁文件缺失时 checkpoints / thinkingTail / durations 也降级为空',
      {
        checkpoints: isEmptyCold(s.checkpoints),
        thinkingTail: isEmptyCold(s.thinkingTail),
        durations: isEmptyCold(s.durations)
      }
    )
  },

  /* 错（截断）：旁文件不是合法 JSON → 不抛错、消息与 todos 不丢、冷字段降级为空。 */
  'corrupt-trunc': (api) => {
    const id = process.env.QA_ID
    const fx = smallFixture(id)
    const { s, err } = safeGet(api, id)
    truthy('X1', !!s && !err, '旁文件截断（不是合法 JSON）时 getSession 不抛错', err || { id: s.id })
    if (!s) {
      for (const k of ['X2', 'X3']) bad(k, 'getSession 没返回会话，无法继续', err)
      return
    }
    cmp('X2', '旁文件截断时 messages / todos 完整', { messages: s.messages, todos: s.todos }, { messages: fx.messages, todos: fx.todos })
    truthy('X3', isEmptyCold(s.summaries) && isEmptyCold(s.thinking), '旁文件截断时 summaries / thinking 降级为空', {
      summaries: isEmptyCold(s.summaries),
      thinking: isEmptyCold(s.thinking)
    })
    /* 第三轮口径：parse 降级是永久拒写——保存一次，旁文件字节必须一字不变（rev 降级才允许自愈） */
    const coldPath = coldFileOf(process.env.DEVA_HOME, id)
    const beforeBytes = fs.readFileSync(coldPath, 'utf8')
    let o
    try {
      o = api.saveOutcome(id)
    } catch (e) {
      bad('X7', 'parse 降级保存不改旁文件字节', String((e && e.message) || e))
      return
    }
    const afterBytes = fs.readFileSync(coldPath, 'utf8')
    truthy('X7', o === 'saved' && afterBytes === beforeBytes, 'parse 降级是永久拒写：saveOutcome 后旁文件字节一字不变', {
      outcome: o,
      same: afterBytes === beforeBytes
    })
  },

  /* 错（字段类型不对，但 JSON 合法）：至少不抛错、不污染 messages / todos；是否按空处理只记录不断言。 */
  'corrupt-type': (api) => {
    const id = process.env.QA_ID
    const fx = smallFixture(id)
    const { s, err } = safeGet(api, id)
    truthy('X4', !!s && !err, '旁文件是合法 JSON 但字段类型不对时 getSession 不抛错', err || { id: s.id })
    if (!s) {
      bad('X5', '类型不对的旁文件不污染 messages / todos', 'getSession 没返回会话')
      return
    }
    cmp('X5', '类型不对的旁文件不污染 messages / todos', { messages: s.messages, todos: s.todos }, { messages: fx.messages, todos: fx.todos })
    const degraded = COLD_KEYS.every((k) => isEmptyCold(s[k]))
    if (degraded) ok('X6', '类型不对的冷字段按空处理（降级）')
    else warn('X6', '类型不对的冷字段未按空处理（现状记录，不判 FAIL）', { summaries: typeof s.summaries, thinking: typeof s.thinking })
  },

  /* 重复：同一条会话连续保存两次，主文件仍不含五字段，旁文件仍完整且值一致。 */
  repeat: (api) => {
    const home = process.env.DEVA_HOME
    const id = 'sess-repeat'
    const fx = smallFixture(id)
    seedSession(api, id, fx)
    let o1
    let o2
    try {
      o1 = api.saveOutcome(id)
      o2 = api.saveOutcome(id)
    } catch (e) {
      bad('P1', "连续两次 saveOutcome 都返回 'saved'", String((e && e.message) || e))
      return
    }
    truthy('P1', o1 === 'saved' && o2 === 'saved', "连续两次 saveOutcome 都返回 'saved'", { o1, o2 })
    const main = readJson(mainFileOf(home, id))
    const present = main ? COLD_KEYS.filter((k) => k in main) : null
    truthy('P2', !!main && present.length === 0, '第二次保存后主文件仍不含五个冷字段', { stillPresent: present })
    const coldObj = pickCold(readJson(coldFileOf(home, id)))
    const mismatch = coldObj ? COLD_KEYS.filter((k) => h(coldObj[k]) !== h(fx[k])) : [...COLD_KEYS]
    truthy('P3', !!coldObj && mismatch.length === 0, '第二次保存后旁文件仍含五个冷字段且值与保存前一致（幂等）', {
      coldOk: !!coldObj,
      mismatch
    })
  },

  'repeat-read': (api) => {
    const fx = smallFixture('sess-repeat')
    const { s, err } = safeGet(api, 'sess-repeat')
    if (!s) {
      bad('P4', '重复保存后冷读逐字段一致', err)
      return
    }
    const diff = []
    if (h(s.messages) !== h(fx.messages)) diff.push('messages')
    if (h(s.todos) !== h(fx.todos)) diff.push('todos')
    for (const k of COLD_KEYS) if (h(s[k]) !== h(fx[k])) diff.push(k)
    truthy('P4', diff.length === 0, '重复保存后新进程冷读逐字段一致（messages / todos / 五个冷字段）', { diff })
  },

  /* 旧格式：纯内嵌照常可读；内嵌与旁文件都在时内嵌优先；内嵌旧格式读入后再保存 → 迁到旁文件。 */
  inline: (api) => {
    const home = process.env.DEVA_HOME
    const fa = upstreamInlineFixture('in-a')
    const { s: a, err: errA } = safeGet(api, 'in-a')
    if (!a) bad('R0', '纯内嵌旧格式（无旁文件）读回完整', errA)
    else {
      const diff = []
      if (h(a.messages) !== h(fa.messages)) diff.push('messages')
      if (h(a.todos) !== h(fa.todos)) diff.push('todos')
      for (const k of COLD_KEYS) if (h(a[k]) !== h(fa[k])) diff.push(k)
      truthy('R0', diff.length === 0, '纯内嵌旧格式（无旁文件）读回完整', { diff })
    }
    const fb = upstreamInlineFixture('in-b')
    const sideCold = pickCold(readJson(coldFileOf(home, 'in-b')))
    const { s: b, err: errB } = safeGet(api, 'in-b')
    if (!b) bad('R1', '主文件内嵌优先于旁文件', errB)
    else {
      const diff = COLD_KEYS.filter((k) => h(b[k]) !== h(fb[k]))
      truthy('R1', diff.length === 0, '主文件内嵌优先于旁文件（旁文件有不同值时不覆盖内嵌）', { diff, sidecarPresent: !!sideCold })
    }
    let o = null
    try {
      o = api.saveOutcome('in-a')
    } catch (e) {
      bad('R2', '旧格式读入后再保存：主文件不再内嵌五个冷字段', String((e && e.message) || e))
      bad('R2b', '旧格式读入后再保存：旁文件含完整的五个冷字段', 'saveOutcome 抛错')
      return
    }
    const main = readJson(mainFileOf(home, 'in-a'))
    const present = main ? COLD_KEYS.filter((k) => k in main) : [...COLD_KEYS]
    truthy('R2', o === 'saved' && !!main && present.length === 0, '旧格式读入后再保存：主文件不再内嵌五个冷字段', {
      outcome: o,
      stillPresent: present
    })
    const coldObj = pickCold(readJson(coldFileOf(home, 'in-a')))
    const mismatch = coldObj ? COLD_KEYS.filter((k) => h(coldObj[k]) !== h(fa[k])) : [...COLD_KEYS]
    truthy('R2b', !!coldObj && mismatch.length === 0, '旧格式读入后再保存：旁文件含完整的五个冷字段', {
      coldOk: !!coldObj,
      mismatch
    })
  },

  'inline-read': (api) => {
    const fa = upstreamInlineFixture('in-a')
    const { s, err } = safeGet(api, 'in-a')
    if (!s) {
      bad('R3', '旧格式读入再保存后冷读逐字段一致', err)
      return
    }
    const diff = []
    if (h(s.messages) !== h(fa.messages)) diff.push('messages')
    if (h(s.todos) !== h(fa.todos)) diff.push('todos')
    for (const k of COLD_KEYS) if (h(s[k]) !== h(fa[k])) diff.push(k)
    truthy('R3', diff.length === 0, '旧格式读入再保存后冷读逐字段一致', { diff })
  },

  /* 导入兼容：三种来源各跑一次 importSessions，报 copied 且无失败；新格式的旁文件被复制。 */
  import: (api) => {
    const home = process.env.DEVA_HOME
    const srcs = { up: process.env.QA_SRC_UP, old: process.env.QA_SRC_OLD, new: process.env.QA_SRC_NEW }
    const all = { copied: [], skipped: [], updated: [], failed: [] }
    for (const k of importKinds()) {
      let r
      try {
        r = api.importSessions(srcs[k.key])
      } catch (e) {
        bad(`I_${k.key}_1`, `${k.key} 源：importSessions 不抛错且报 copied`, String((e && e.message) || e))
        continue
      }
      for (const f of ['copied', 'skipped', 'updated']) all[f].push(...(r[f] || []))
      all.failed.push(...(r.failed || []))
      const failedFor = (r.failed || []).filter((f) => f.id === k.id)
      truthy(`I_${k.key}_1`, (r.copied || []).includes(k.id) && failedFor.length === 0, `${k.key} 源：importSessions 报 copied 且无失败记录`, {
        copied: (r.copied || []).includes(k.id),
        skipped: (r.skipped || []).includes(k.id),
        failed: failedFor.slice(0, 2)
      })
    }
    const srcCold = coldFileOf(srcs.new, 'new-split')
    const dstCold = coldFileOf(home, 'new-split')
    const srcRaw = fs.existsSync(srcCold) ? fs.readFileSync(srcCold, 'utf8') : null
    const dstRaw = fs.existsSync(dstCold) ? fs.readFileSync(dstCold, 'utf8') : null
    truthy('I_new_8', srcRaw !== null && dstRaw !== null && srcRaw === dstRaw, '新格式导入：旁文件被复制到目标（字节一致）', {
      srcHasCold: srcRaw !== null,
      dstHasCold: dstRaw !== null,
      sameBytes: srcRaw !== null && dstRaw !== null && srcRaw === dstRaw
    })
    /*
     * `sessionIdOf` 的「跳过旁文件」验收：删掉跳过会把 `<id>.cold.json` 当成一条 id 叫 `<id>.cold` 的会话
     * （内容没有 id → 判坏源 → 原样复制成 `xxx.cold.json`），导入报告里多出 `<id>.cold` 这样的 id。
     */
    const expectedIds = new Set(importKinds().map((k) => k.id))
    const extraIds = [...new Set([...all.copied, ...all.skipped, ...all.updated])].filter((id) => !expectedIds.has(id))
    truthy('I_9', extraIds.length === 0, '导入报告里的 id 只有三份真实会话（没有 `xxx.cold` 这种旁文件被当成会话的 id）', {
      extraIds: extraIds.slice(0, 6),
      reported: [...new Set([...all.copied, ...all.skipped, ...all.updated])].sort()
    })
    const dir = chatsDirOf(home)
    const strayCold = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.cold.json')) : []
    const strayIds = strayCold.map((n) => n.slice(0, -'.cold.json'.length))
    const stray = strayIds.filter((id) => !expectedIds.has(id))
    /* `xxx.cold.json`（旁文件被当会话复制出来的那个名字）单独点名：它必然不在 expectedIds 里（真实 id 不会以 .cold 结尾） */
    const badTail = strayIds.filter((id) => id.endsWith('.cold'))
    const newSplitCold = fs.existsSync(coldFileOf(home, 'new-split')) && fs.existsSync(mainFileOf(home, 'new-split'))
    const dirList = fs.existsSync(dir) ? fs.readdirSync(dir) : []
    /* 目标旁文件必须是合法冷字段形状（被 `xxx.cold` 坏源覆写后就不是了） */
    const coldOfNew = pickCold(readJson(coldFileOf(home, 'new-split')))
    const coldNewOk = !!coldOfNew && COLD_KEYS.every((k) => k in coldOfNew)
    obs('I_10v', '目标 chats 目录清单与 new-split 旁文件形状', { dirList, coldNewOk })
    truthy(
      'I_10',
      stray.length === 0 && badTail.length === 0 && newSplitCold && coldNewOk,
      '目标 chats 目录里只有真实会话的旁文件：没有 `xxx.cold.json` 这种多出来的（旁文件也没被坏源覆写）',
      { dirList, strayCold, stray, badTail, newSplitCold, coldNewOk }
    )
  },
  'import-read': (api) => {
    for (const k of importKinds()) {
      const { s, err } = safeGet(api, k.id)
      if (!s) {
        for (const suf of ['2', '3', '4', '5', '6', '7']) bad(`I_${k.key}_${suf}`, `${k.key} 导入后读不出会话`, err)
        continue
      }
      cmp(`I_${k.key}_2`, `${k.key} 导入后 messages 与源一致`, s.messages, k.fx.messages)
      cmp(`I_${k.key}_3`, `${k.key} 导入后 todos 与源一致`, s.todos, k.fx.todos)
      cmp(`I_${k.key}_4`, `${k.key} 导入后 summaries 与源一致`, s.summaries, k.fx.summaries)
      cmp(`I_${k.key}_5`, `${k.key} 导入后 checkpoints 与源一致`, s.checkpoints, k.fx.checkpoints)
      cmp(`I_${k.key}_6`, `${k.key} 导入后 thinking 与源一致`, s.thinking, k.fx.thinking)
      truthy(
        `I_${k.key}_7`,
        h(s.thinkingTail) === h(k.fx.thinkingTail) && h(s.durations) === h(k.fx.durations),
        `${k.key} 导入后 thinkingTail / durations 与源一致`,
        { thinkingTail: h(s.thinkingTail) === h(k.fx.thinkingTail), durations: h(s.durations) === h(k.fx.durations) }
      )
    }
  },

  /* 已存在时的合并：目标先存成新格式（旁文件），源为内嵌旧格式。 */
  'mg-save': (api) => {
    const home = process.env.DEVA_HOME
    for (const id of ['mg-same', 'mg-tail']) {
      seedSession(api, id, smallFixture(id))
      const o = api.saveOutcome(id)
      console.log(`  (前置) ${id}: saveOutcome=${o} cold=${fs.existsSync(coldFileOf(home, id))}`)
    }
  },

  'mg-import': (api) => {
    let r
    try {
      r = api.importSessions(process.env.QA_SRC_MG)
    } catch (e) {
      bad('G1', '目标已有、消息相同但冷字段不同 → 判 skipped（只比 messages）', String((e && e.message) || e))
      bad('G2', '源是目标消息的严格超集 → 判 updated（追加尾部）', 'importSessions 抛错')
      return
    }
    truthy(
      'G1',
      (r.skipped || []).includes('mg-same') && !(r.updated || []).includes('mg-same') && !(r.copied || []).includes('mg-same'),
      '目标已有、消息相同但冷字段不同 → 判 skipped（只比 messages）',
      { skipped: (r.skipped || []).includes('mg-same'), updated: (r.updated || []).includes('mg-same'), copied: (r.copied || []).includes('mg-same') }
    )
    truthy('G2', (r.updated || []).includes('mg-tail'), '源是目标消息的严格超集 → 判 updated（追加尾部）', {
      updated: (r.updated || []).includes('mg-tail'),
      failed: (r.failed || []).slice(0, 2)
    })
  },

  'mg-read': (api) => {
    const home = process.env.DEVA_HOME
    const tailFx = smallFixture('mg-tail')
    const sameFx = smallFixture('mg-same')
    const { s: t, err: errT } = safeGet(api, 'mg-tail')
    if (!t) {
      bad('G3', '追加尾部后 mg-tail 的 messages = 目标原消息 + 源新增尾部', errT)
      bad('G4', '追加尾部后 mg-tail 的冷字段：重叠键是目标原值、源新增 toolUseId 的新键已合并进来（只增不改）', errT)
      bad('G5', '追加尾部后 mg-tail 的主文件仍不含五个冷字段', errT)
    } else {
      cmp('G3', '追加尾部后 mg-tail 的 messages = 目标原消息 + 源新增尾部', t.messages, [...tailFx.messages, MG_TAIL_MSG])
      /*
       * G4 两半：重叠键（tu_mg-tail_1 等）仍是目标原值；源侧带新 toolUseId（MG_NEW_TU）的键已并进来。
       * 合并口径是「只增不改」：目标没有的键从源补，重叠键保留目标。
       */
      const overlapDiff = []
      for (const k of COLD_KEYS) {
        for (const key of Object.keys(tailFx[k] || {})) {
          const got = t[k] && t[k][key]
          if (h(got) !== h(tailFx[k][key])) overlapDiff.push(`${k}.${key}`)
        }
      }
      const expectNew = {
        thinking: MG_SRC_THINKING[MG_NEW_TU],
        summaries: MG_SRC_SUMMARIES[MG_NEW_TU],
        checkpoints: MG_SRC_CHECKPOINTS[MG_NEW_TU],
        durations: MG_SRC_DURATIONS[MG_NEW_TU]
      }
      const missingNew = Object.keys(expectNew).filter((k) => h(t[k] && t[k][MG_NEW_TU]) !== h(expectNew[k]))
      truthy(
        'G4',
        overlapDiff.length === 0 && missingNew.length === 0,
        '追加尾部后 mg-tail 的冷字段：重叠键是目标原值、源新增 toolUseId 的新键已合并进来（只增不改）',
        { overlapDiff, missingNew }
      )
      const main = readJson(mainFileOf(home, 'mg-tail'))
      const present = main ? COLD_KEYS.filter((k) => k in main) : [...COLD_KEYS]
      truthy('G5', !!main && present.length === 0, '追加尾部后 mg-tail 的主文件仍不含五个冷字段', { stillPresent: present })
    }
    const { s: m, err: errM } = safeGet(api, 'mg-same')
    if (!m) bad('G6', '被跳过的 mg-same 内容与冷字段仍是目标原值（源未覆盖）', errM)
    else {
      const diff = COLD_KEYS.filter((k) => h(m[k]) !== h(sameFx[k]))
      truthy('G6', diff.length === 0 && h(m.messages) === h(sameFx.messages), '被跳过的 mg-same 内容与冷字段仍是目标原值（源未覆盖）', { diff })
    }
  },

  /* 同进程缓存预热下的 copied 导入：先 ensureSession（只入内存不落盘），再导入同 id 的新格式源。 */
  adopt: (api) => {
    const home = process.env.DEVA_HOME
    const id = 'adopt-1'
    const fx = smallFixture(id)
    const pre = api.ensureSession(id, { focusRoot: null })
    pre.title = '导入前已入缓存的空壳'
    pre.messages = []
    const onDiskBefore = fs.existsSync(mainFileOf(home, id))
    let r
    try {
      r = api.importSessions(process.env.QA_SRC_ADOPT)
    } catch (e) {
      bad('A1', '同进程预热缓存后导入：内存对象冷字段与源一致', String((e && e.message) || e))
      bad('A2', '同进程预热缓存后导入：再 saveOutcome 后旁文件仍完整', 'importSessions 抛错')
      return
    }
    obs('A0', '导入前目标主文件是否已在盘上（应 false：只有内存空壳）', { onDiskBefore, copied: (r.copied || []).includes(id) })
    const { s, err } = safeGet(api, id)
    if (!s) {
      bad('A1', '同进程预热缓存后导入：内存对象冷字段与源一致', err)
      bad('A2', '同进程预热缓存后导入：再 saveOutcome 后旁文件仍完整', 'getSession 没返回')
      return
    }
    const diffA1 = []
    if (h(s.messages) !== h(fx.messages)) diffA1.push('messages')
    for (const k of COLD_KEYS) if (h(s[k]) !== h(fx[k])) diffA1.push(k)
    truthy('A1', diffA1.length === 0, '同进程预热缓存后导入：内存对象 messages 与五个冷字段与源一致（adopt 在搬旁文件之后）', {
      diff: diffA1,
      sameObject: s === pre
    })
    let o
    try {
      o = api.saveOutcome(id)
    } catch (e) {
      bad('A2', '同进程预热缓存后导入：再 saveOutcome 后旁文件仍完整', String((e && e.message) || e))
      return
    }
    const coldObj = pickCold(readJson(coldFileOf(home, id)))
    const mismatch = coldObj ? COLD_KEYS.filter((k) => h(coldObj[k]) !== h(fx[k])) : [...COLD_KEYS]
    truthy('A2', o === 'saved' && !!coldObj && mismatch.length === 0, '同进程预热缓存后导入：再 saveOutcome 后旁文件仍含五个冷字段且与源一致', {
      outcome: o,
      coldOk: !!coldObj,
      mismatch
    })
  },

  'adopt-read': (api) => {
    const fx = smallFixture('adopt-1')
    const { s, err } = safeGet(api, 'adopt-1')
    if (!s) {
      bad('A3', '导入 + 再保存后新进程冷读逐字段一致', err)
      return
    }
    const diff = []
    if (h(s.messages) !== h(fx.messages)) diff.push('messages')
    for (const k of COLD_KEYS) if (h(s[k]) !== h(fx[k])) diff.push(k)
    truthy('A3', diff.length === 0, '导入 + 再保存后新进程冷读逐字段一致（冷字段没被空缓存写丢）', { diff })
  },

  /* 单源单会话首次导入（reimport 的前置）：报 copied，且目标主文件 + 旁文件到位。 */
  'import-once': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID
    let r
    try {
      r = api.importSessions(process.env.QA_SRC)
    } catch (e) {
      bad('R0a', '首次导入单会话：importSessions 不抛错且报 copied', String((e && e.message) || e))
      return
    }
    truthy('R0a', (r.copied || []).includes(id) && (r.failed || []).length === 0, '首次导入单会话：报 copied 且无失败', {
      copied: (r.copied || []).includes(id),
      failed: (r.failed || []).slice(0, 2)
    })
    truthy('R0b', fs.existsSync(mainFileOf(home, id)) && fs.existsSync(coldFileOf(home, id)), '首次导入单会话：主文件与旁文件都到位', {
      main: fs.existsSync(mainFileOf(home, id)),
      cold: fs.existsSync(coldFileOf(home, id))
    })
  },

  /* 重复导入同源：旁文件 mtime 不变（copyCold 的 same 分支不重写）。 */
  reimport: (api) => {
    const home = process.env.DEVA_HOME
    const p = coldFileOf(home, 'new-split')
    let r
    try {
      r = api.importSessions(process.env.QA_SRC_REIMPORT)
    } catch (e) {
      bad('Q1', '重复导入同源：旁文件 mtime 不变（内容一致不重写）', String((e && e.message) || e))
      return
    }
    const after = fs.existsSync(p) ? fs.statSync(p).mtimeMs : null
    const before = Number(process.env.QA_COLD_MTIME_BEFORE)
    obs('Q1v', '重复导入前后旁文件 mtime', { before, after, copied: (r.copied || []).includes('new-split'), skipped: (r.skipped || []).includes('new-split') })
    truthy('Q1', after !== null && after === before, '重复导入同源：旁文件 mtime 不变（内容一致不重写）', { before, after })
  },

  /* 目标旁文件位置被目录占住（blocked）：报失败（id = 会话 id，reason 含 target-blocked），不静默、源字节不丢。
   * 前提是这次导入走的是 copied 分支（目标主文件不存在 / 不是有效会话），copyCold 才会跑——见父进程夹具。 */
  'reimport-blocked': (api) => {
    const home = process.env.DEVA_HOME
    const src = process.env.QA_SRC_BLK
    const srcCold = coldFileOf(src, 'blk-1')
    const srcRaw = fs.existsSync(srcCold) ? fs.readFileSync(srcCold, 'utf8') : null
    /*
     * 先预热缓存（只入内存、不落盘），再导入：copyCold 因目标被目录占住而失败 → afterCopied 不能 adopt
     * （Q4）。缓存里这份预热对象是「没被 adopt」的可观察证据。
     */
    const pre = api.ensureSession('blk-1', { focusRoot: null })
    pre.title = '导入前预热的旧对象'
    pre.messages = []
    let r
    try {
      r = api.importSessions(src)
    } catch (e) {
      bad('Q2', '目标旁文件被目录占住：导入报失败且不抛错', String((e && e.message) || e))
      bad('Q3', '目标旁文件被目录占住：源旁文件字节没被丢、被占的目录原样留着、已导入的会话 messages 仍可读', 'importSessions 抛错')
      bad('Q4', 'copyCold 失败后不 adopt：缓存里的预热对象没被换掉（仍空 messages、无冷字段）', 'importSessions 抛错')
      return
    }
    const failedFor = (r.failed || []).filter((f) => f.id === 'blk-1' && /target-blocked/.test(String(f.reason || '')))
    truthy('Q2', failedFor.length > 0, '目标旁文件被目录占住：失败清单里有 id=blk-1、reason 含 target-blocked 的记录（不静默跳过）', {
      failed: (r.failed || []).slice(0, 4),
      copied: (r.copied || []).includes('blk-1')
    })
    const mainDoc = readJson(mainFileOf(home, 'blk-1'))
    const coldPath = coldFileOf(home, 'blk-1')
    const coldStillDir = fs.existsSync(coldPath) && fs.statSync(coldPath).isDirectory()
    truthy(
      'Q3',
      srcRaw !== null && coldStillDir && !!mainDoc && h(mainDoc.messages) === h(smallFixture('blk-1').messages),
      '目标旁文件被目录占住：源旁文件字节没被丢、被占的目录原样留着、已导入的会话主文件 messages 仍完整',
      { srcHasCold: srcRaw !== null, coldStillDir, mainReadable: !!mainDoc }
    )
    const cached = api.ensureSession('blk-1', { focusRoot: null })
    const msgLen = Array.isArray(cached.messages) ? cached.messages.length : 'not-array'
    truthy(
      'Q4',
      cached === pre && msgLen === 0 && COLD_KEYS.every((k) => isEmptyCold(cached[k])) && cached.title === '导入前预热的旧对象',
      'copyCold 失败后不 adopt：缓存里的预热对象没被换掉（仍空 messages、无冷字段、标题仍是旧值）',
      { sameObject: cached === pre, msgLen, coldEmpty: COLD_KEYS.filter((k) => !isEmptyCold(cached[k])), title: cached.title }
    )
  },

  /*
   * 第二轮审查新断言（降级 + adopt）+ 第三轮口径（rev 降级自愈）：
   *  目标 `adg-1` 由 small-save 正常保存（主文件带 coldRev、旁文件五字段齐全），父进程把旁文件的
   *  `thinking` 改成字符串（合法 JSON、形状不合格 → attachColdFields 判 field-shape 降级，其余四字段仍可加载）。
   *  子进程：
   *   Y1 getSession 带 field-shape 降级标记；
   *   Y2 field-shape 是永久拒写：saveOutcome 后旁文件字节不被覆盖；
   *   Y3 本轮没写旁文件 → 主文件不写 coldRev（不沿用旧指纹）；
   *   Y4 adoptSessionFile 后降级标记还在（主文件已无指纹、旁文件仍带指纹 → 原因转成 rev）；
   *   Y5 rev 降级再保存会自愈：主+旁 coldRev 相同、旁文件被重写为新快照（新冷字段落盘）。
   */
  'degraded-adopt': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID
    const coldPath = coldFileOf(home, id)
    const before = fs.readFileSync(coldPath, 'utf8')
    const { s, err } = safeGet(api, id)
    if (!s) {
      for (const k of ['Y1', 'Y2', 'Y3', 'Y4', 'Y5']) bad(k, '降级场景：getSession 没返回会话', err)
      return
    }
    const degraded0 = api.coldDegradedReason(s)
    truthy(
      'Y1',
      degraded0 !== null && degraded0.startsWith('field-shape'),
      '旁文件某字段形状不合格：getSession 带降级标记（原因 field-shape:*）',
      { degraded: degraded0, loadedRest: COLD_KEYS.filter((k) => !isEmptyCold(s[k])) }
    )
    const o1 = api.saveOutcome(id)
    const afterFirst = fs.readFileSync(coldPath, 'utf8')
    truthy('Y2', o1 === 'saved' && afterFirst === before, 'field-shape 降级是永久拒写：saveOutcome 后旁文件字节不被覆盖', {
      outcome: o1,
      same: afterFirst === before
    })
    const main1 = readJson(mainFileOf(home, id))
    truthy('Y3', !!main1 && !('coldRev' in main1), 'field-shape 拒写后主文件不沿用旧 coldRev（本轮没写旁文件就不写指纹）', {
      hasColdRev: !!main1 && 'coldRev' in main1,
      coldRev: main1 && main1.coldRev
    })
    let adopted
    try {
      adopted = api.adoptSessionFile(id)
    } catch (e) {
      bad('Y4', 'adoptSessionFile 后降级标记还在', String((e && e.message) || e))
      bad('Y5', 'rev 降级再保存会自愈：主+旁 coldRev 相同、旁文件被重写为新快照', 'adoptSessionFile 抛错')
      return
    }
    const s2 = api.ensureSession(id, { focusRoot: null })
    const degraded1 = api.coldDegradedReason(s2)
    /* 主文件已无指纹、旁文件仍带指纹 → 原因转成 rev；要点是标记还在、不为 null */
    truthy('Y4', degraded1 === 'rev', 'adoptSessionFile 后降级标记还在（不可枚举标记随 adopt 搬过来；主无指纹 + 旁有指纹 → 原因 rev）', {
      before: degraded0,
      after: degraded1,
      adoptOutcome: adopted && adopted.outcome
    })
    /*
     * 第三轮口径：rev 降级允许下一次保存自愈。rev 降级当次不合并 → 内存里冷字段是空的，这里新写一个
     * thinking 再保存：整对（主 + 旁）重写成同一个新 coldRev，旁文件被重写为新快照。
     */
    s2.thinking = { tu_adg_heal: 'rev 自愈后新写入的思考' }
    const o2 = api.saveOutcome(id)
    const main2 = readJson(mainFileOf(home, id))
    const cold2 = readJson(coldPath)
    const afterSecond = fs.readFileSync(coldPath, 'utf8')
    truthy(
      'Y5',
      o2 === 'saved' &&
        !!main2 &&
        typeof main2.coldRev === 'string' &&
        !!cold2 &&
        cold2.coldRev === main2.coldRev &&
        afterSecond !== before &&
        h(cold2.thinking) === h({ tu_adg_heal: 'rev 自愈后新写入的思考' }),
      'rev 降级再保存会自愈：主+旁 coldRev 相同、旁文件被重写为新快照（新冷字段落盘）',
      {
        outcome: o2,
        mainRev: main2 && main2.coldRev,
        coldRev: cold2 && cold2.coldRev,
        rewritten: afterSecond !== before,
        thinking: actualOf(cold2 && cold2.thinking)
      }
    )
  },

  /*
   * 第二轮审查：备份改名失败时不写旁文件。
   *  内存里没有这份旁文件的指纹（`ensureSession` 新建的对象 → 没读过旁文件）→ `writeColdFile` 见到
   *  「目标已有旁文件、内存无指纹」必须先备份再覆盖；把 `fs.renameSync` 打桩成抛 EPERM（模拟备份失败），
   *  此时不许再写旁文件（原字节必须一字不变），主文件也不写 coldRev。
   */
  'backup-fail': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID
    const fx = smallFixture(id)
    const coldPath = coldFileOf(home, id)
    const before = fs.readFileSync(coldPath, 'utf8')
    const fsm = require('fs')
    const realRename = fsm.renameSync
    let renameCalls = 0
    fsm.renameSync = function (a, b) {
      if (String(a).endsWith('.cold.json')) {
        renameCalls++
        const err = new Error('QA 注入：备份改名失败（EPERM）')
        err.code = 'EPERM'
        throw err
      }
      return realRename.call(fsm, a, b)
    }
    let o
    try {
      const s = api.ensureSession(id, { focusRoot: null })
      s.title = fx.title
      s.messages = fx.messages
      s.todos = fx.todos
      s.summaries = fx.summaries
      s.thinking = fx.thinking
      s.thinkingTail = fx.thinkingTail
      s.durations = fx.durations
      s.checkpoints = fx.checkpoints
      o = api.saveOutcome(id)
    } finally {
      fsm.renameSync = realRename
    }
    const after = fs.readFileSync(coldPath, 'utf8')
    const main = readJson(mainFileOf(home, id))
    truthy(
      'Y6',
      renameCalls > 0 && after === before,
      '旧旁文件备份改名失败（EPERM）时不写旁文件：原字节一字不变',
      { renameCalls, same: after === before, beforeLen: before.length, afterLen: after.length }
    )
    truthy('Y7', !!main && !('coldRev' in main), '备份失败没写旁文件：主文件也不写 coldRev', {
      outcome: o,
      hasColdRev: !!main && 'coldRev' in main
    })
  },

  /*
   * 第三轮口径（rev 降级自愈）第一步：新进程冷读「主旧 rev + 旁新 rev」→ degraded=rev、冷字段全空、
   * messages 完整；加一条新消息 + 新 thinking 保存一次 → 主+旁 coldRev 相同、旁文件被重写为新快照。
   */
  'self-heal-read': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID || 'heal-1'
    const fx = smallFixture(id)
    const coldPath = coldFileOf(home, id)
    const beforeBytes = fs.readFileSync(coldPath, 'utf8')
    const { s, err } = safeGet(api, id)
    if (!s) {
      for (const k of ['Z1', 'Z2', 'Z3', 'Z4']) bad(k, 'rev 自愈场景：getSession 没返回会话', err)
      return
    }
    const degraded0 = api.coldDegradedReason(s)
    truthy('Z1', degraded0 === 'rev', '主旧 rev + 旁新 rev：getSession 降级原因为 rev（当次不合并）', { degraded: degraded0 })
    truthy(
      'Z2',
      COLD_KEYS.every((k) => isEmptyCold(s[k])) && h(s.messages) === h(fx.messages),
      'rev 不符当次不合并：五个冷字段全空、messages 完整',
      { notEmpty: COLD_KEYS.filter((k) => !isEmptyCold(s[k])), msgSame: h(s.messages) === h(fx.messages) }
    )
    s.messages = [...s.messages, HEAL_NEW_MSG]
    s.thinking = { tu_heal_new: HEAL_NEW_THINKING }
    const o = api.saveOutcome(id)
    const main = readJson(mainFileOf(home, id))
    const cold = readJson(coldPath)
    const coldRaw = fs.readFileSync(coldPath, 'utf8')
    truthy(
      'Z3',
      o === 'saved' && !!main && typeof main.coldRev === 'string' && !!cold && cold.coldRev === main.coldRev,
      'rev 降级保存会自愈：主文件与旁文件 coldRev 相同（整对重写成同一个新指纹）',
      { outcome: o, mainRev: main && main.coldRev, coldRev: cold && cold.coldRev, sideRevBefore: process.env.QA_SIDE_REV }
    )
    truthy(
      'Z4',
      coldRaw !== beforeBytes &&
        !!cold &&
        cold.coldRev !== process.env.QA_SIDE_REV &&
        h(cold.thinking) === h({ tu_heal_new: HEAL_NEW_THINKING }),
      '自愈保存：旁文件被重写为新快照（新冷字段落盘、指纹重新算过）',
      { rewritten: coldRaw !== beforeBytes, coldRev: cold && cold.coldRev, thinking: actualOf(cold && cold.thinking) }
    )
  },

  /* 第三轮口径第二步：自愈后重启（新进程）冷读 → 不再降级、主/旁 rev 相同、新冷字段在、messages 完整。 */
  'self-heal-reread': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID || 'heal-1'
    const fx = smallFixture(id)
    const { s, err } = safeGet(api, id)
    if (!s) {
      for (const k of ['Z5', 'Z6', 'Z7']) bad(k, '自愈后重启冷读：getSession 没返回会话', err)
      return
    }
    const degraded = api.coldDegradedReason(s)
    truthy('Z5', degraded === null, '自愈后重启冷读不再降级（coldDegradedReason 为 null）', { degraded })
    const main = readJson(mainFileOf(home, id))
    const cold = readJson(coldFileOf(home, id))
    truthy(
      'Z6',
      !!main && !!cold && typeof main.coldRev === 'string' && main.coldRev === cold.coldRev,
      '自愈后重启：主/旁 coldRev 相同',
      { mainRev: main && main.coldRev, coldRev: cold && cold.coldRev }
    )
    truthy(
      'Z7',
      h(s.thinking) === h({ tu_heal_new: HEAL_NEW_THINKING }) && h(s.messages) === h([...fx.messages, HEAL_NEW_MSG]),
      '自愈后重启冷读：新冷字段在、messages 完整（原消息 + 新加的一条）',
      { thinking: actualOf(s.thinking), msgLen: Array.isArray(s.messages) ? s.messages.length : null }
    )
  },

  /* 第二轮审查：「目标字段形状不合格时按空表逐键合并（不整块替换）」。 */
  'merge-shape': (api) => {
    const id = process.env.QA_ID || 'shape-up'
    const fx = smallFixture(id)
    const src = shapeSourceDoc(id)
    let r
    try {
      r = api.importSessions(process.env.QA_SRC_SHAPE)
    } catch (e) {
      for (const k of ['Y8', 'Y9', 'Y10', 'Y11']) bad(k, '形状不合格目标的 updated 合并：importSessions 抛错', String((e && e.message) || e))
      return
    }
    truthy('Y8', (r.updated || []).includes(id) && !(r.failed || []).some((f) => f.id === id), '形状不合格目标 + 源消息严格超集：判 updated 且无失败', {
      updated: (r.updated || []).includes(id),
      failed: (r.failed || []).filter((f) => f.id === id).slice(0, 2)
    })
    const { s, err } = safeGet(api, id)
    if (!s) {
      for (const k of ['Y9', 'Y10', 'Y11']) bad(k, '形状不合格目标的 updated 合并：读不回会话', err)
      return
    }
    cmp('Y9', 'updated 合并后 messages = 目标原消息 + 源尾部', s.messages, [...fx.messages, SHAPE_TAIL])
    /* `summaries` 在目标里形状不合格（字符串）→ 按空表逐键合并：结果就是源那份合法条目（含新键） */
    cmp('Y10', '目标字段形状不合格（summaries 是字符串）→ 按空表逐键合并：结果是源的合法条目', s.summaries, src.summaries)
    /* 其余四个字段目标合格：重叠键仍是目标原值、源新键并入（只增不改） */
    const wantOther = {
      thinking: { ...fx.thinking, [SHAPE_NEW_KEY]: src.thinking[SHAPE_NEW_KEY] },
      thinkingTail: { ...fx.thinkingTail, [SHAPE_NEW_KEY]: src.thinkingTail[SHAPE_NEW_KEY] },
      durations: { ...fx.durations, [SHAPE_NEW_KEY]: src.durations[SHAPE_NEW_KEY] },
      checkpoints: { ...fx.checkpoints, [SHAPE_NEW_KEY]: src.checkpoints[SHAPE_NEW_KEY] }
    }
    const diffOther = ['thinking', 'thinkingTail', 'durations', 'checkpoints'].filter((k) => h(s[k]) !== h(wantOther[k]))
    truthy('Y11', diffOther.length === 0, '其余四个合格字段：重叠键仍是目标原值、源新键已并入（只增不改）', {
      diff: diffOther,
      got: diffOther.map((k) => ({ [k]: actualOf(s[k]) }))
    })
  },

  /*
   * 第二轮审查：`updated` 分支 adopt 失败时不合并冷字段。
   *  场景：同进程先 `getSession(id)` 把旧对象载入缓存（旧 messages，无尾部）；导入时目标主文件被 `appendSourceTail`
   *  追加了尾部——此时把 `fs.readFileSync` 打桩：**读到带尾部标记的那份目标主文件**时抛 EACCES 一次（模拟
   *  adopt 读盘失败）。实现此时必须跳过 `mergeColdAdditive`（否则 `saveOutcome` 会用缓存里旧 messages 把刚追加
   *  的尾部盖回去）。判据：导入后主文件里仍有尾部（没被盖回），且失败清单里有该 id。
   */
  'updated-adopt-fail': (api) => {
    const home = process.env.DEVA_HOME
    const id = process.env.QA_ID || 'upd-fail'
    const mainPath = mainFileOf(home, id)
    const pre = api.getSession(id)
    const preLen = pre && Array.isArray(pre.messages) ? pre.messages.length : -1
    const fsm = require('fs')
    const origRead = fsm.readFileSync
    let tripped = 0
    fsm.readFileSync = function (p, ...rest) {
      const raw = origRead.call(fsm, p, ...rest)
      if (String(p) === mainPath && tripped === 0) {
        let txt = ''
        try {
          txt = typeof raw === 'string' ? raw : String(raw)
        } catch {
          txt = ''
        }
        if (txt.includes(UPD_FAIL_TAIL.content)) {
          tripped++
          const err = new Error('QA 注入：adopt 读主文件失败（EACCES）')
          err.code = 'EACCES'
          throw err
        }
      }
      return raw
    }
    let r
    try {
      r = api.importSessions(process.env.QA_SRC_UPD)
    } finally {
      fsm.readFileSync = origRead
    }
    const mainAfter = readJson(mainPath)
    const tailKept = !!mainAfter && Array.isArray(mainAfter.messages) && mainAfter.messages.some((m) => m && m.content === UPD_FAIL_TAIL.content)
    truthy(
      'Y12',
      tripped > 0 && tailKept,
      'updated 分支 adopt 失败（读主文件 EACCES）时不合并冷字段：追加进主文件的尾部没有被缓存旧消息盖回去',
      {
        tripped,
        preLen,
        tailKept,
        mainLen: mainAfter && mainAfter.messages ? mainAfter.messages.length : null,
        failed: (r.failed || []).filter((f) => f.id === id).slice(0, 2),
        updated: (r.updated || []).includes(id)
      }
    )
  },

  /* 生命周期：保存 → 删索引重建 → 备份扫描 → 删除会话。 */
  'lc-save': (api) => {
    const home = process.env.DEVA_HOME
    seedSession(api, 'lc-1', smallFixture('lc-1'), '生命周期会话')
    const o = api.saveOutcome('lc-1')
    truthy('L2', o === 'saved' && fs.existsSync(coldFileOf(home, 'lc-1')), '保存后旁文件落在 chats 目录', {
      outcome: o,
      cold: fs.existsSync(coldFileOf(home, 'lc-1'))
    })
  },

  'lc-index': (api) => {
    const home = process.env.DEVA_HOME
    const fx = smallFixture('lc-1')
    const coldBack = coldFileOf(home, 'lc-1')
    const coldRaw = fs.existsSync(coldBack) ? fs.readFileSync(coldBack, 'utf8') : null
    /*
     * 索引重建「不跳过旁文件」的量法：旁文件先改成非法 JSON（坏内容哨兵），再打 `fs.readFileSync` 计数。
     * 重建索引时若读了旁文件，计数非 0（且解析失败会被静默当坏文件，L4 看不出差异——所以 L4c 单独立）。
     * 做完恢复原旁文件字节，再冷读 L4b。
     */
    corruptColdForIndex(coldBack)
    const restoreReads = patchColdReads()
    let list
    let coldReads
    try {
      list = api.listSessions()
      coldReads = [...(globalThis.__QA_COLD_READS__ || [])]
    } catch (e) {
      restoreReads()
      if (coldRaw !== null) fs.writeFileSync(coldBack, coldRaw)
      bad('L4', '删索引后重建：只列出 1 条会话且标题正确（旁文件不被当成会话）', String((e && e.message) || e))
      bad('L4b', '索引重建后冷读仍逐字段完整', 'listSessions 抛错')
      bad('L4c', '索引重建不读旁文件（readFileSync 没碰 .cold.json）', 'listSessions 抛错')
      return
    }
    restoreReads()
    if (coldRaw !== null) fs.writeFileSync(coldBack, coldRaw)
    truthy('L4', list.length === 1 && list[0].id === 'lc-1' && list[0].title === '生命周期会话', '删索引后重建：只列出 1 条会话且标题正确（旁文件不被当成会话）', {
      count: list.length,
      ids: list.map((m) => m.id),
      title: list[0] && list[0].title
    })
    truthy('L4c', coldReads.length === 0, '索引重建不读旁文件（旁文件是坏 JSON 也不被解析，readFileSync 计数 0）', {
      coldReads,
      sentinel: INDEX_COLD_SENTINEL
    })
    const { s } = safeGet(api, 'lc-1')
    truthy('L4b', !!s && COLD_KEYS.every((k) => h(s[k]) === h(fx[k])), '索引重建后冷读仍逐字段完整', { got: !!s })
  },

  /* 导入闸门：会话计数不含旁文件（`canImportFromDir` 的 summary.sessions = 真实会话数）。 */
  'gate-count': (api) => {
    const src = process.env.QA_SRC_GATE
    const realSessions = Number(process.env.QA_GATE_REAL)
    const coldFiles = Number(process.env.QA_GATE_COLD)
    let r
    try {
      r = api.canImportFromDir(src)
    } catch (e) {
      bad('C1', '导入闸门 summary.sessions = 真实会话数（不含旁文件）', String((e && e.message) || e))
      return
    }
    truthy(
      'C1',
      r && r.ok === true && r.summary && r.summary.sessions === realSessions,
      '导入闸门 summary.sessions = 真实会话数（旁文件不计入、也不因它读不出来而报 source-partially-unreadable）',
      { ok: r && r.ok, code: r && r.code, sessions: r && r.summary && r.summary.sessions, expected: realSessions, coldFiles }
    )
  },

  'lc-scan': async (api) => {
    const res = await api.scanHome(process.env.DEVA_HOME)
    const file = res.files.find((f) => f.path === 'data/chats/lc-1.cold.json')
    truthy('L3', !!file && !res.excluded.includes('data/chats/lc-1.cold.json'), '备份扫描（scanHome）把旁文件收进清单、不排除', {
      found: !!file,
      excluded: res.excluded.slice(0, 6)
    })
  },

  'lc-delete': (api) => {
    const home = process.env.DEVA_HOME
    try {
      api.deleteSession('lc-1')
    } catch (e) {
      bad('L1', 'deleteSession 后主文件与旁文件都删掉', String((e && e.message) || e))
      return
    }
    const mainLeft = fs.existsSync(mainFileOf(home, 'lc-1'))
    const coldLeft = fs.existsSync(coldFileOf(home, 'lc-1'))
    truthy('L1', !mainLeft && !coldLeft, 'deleteSession 后主文件与旁文件都删掉', { mainLeft, coldLeft })
  },

  /* 备份导出（在删除之前的 home 上做）。 */
  'lc-export': async (api) => {
    let r
    try {
      r = await api.exportBundle({ targetPath: process.env.QA_BUNDLE_OUT })
    } catch (e) {
      bad('L5', '备份导出成功', String((e && e.message) || e))
      return
    }
    truthy('L5', r && r.ok === true && r.files > 0, '备份导出成功（scanHome 收到旁文件后它才在包里）', r && r.ok ? { files: r.files, bytes: r.bytes, excluded: r.excluded.slice(0, 6) } : r)
  },

  /* 备份还原到另一个空 home：旁文件与主文件一起回来，冷读逐字段一致。 */
  'lc-restore': async (api) => {
    const home = process.env.DEVA_HOME
    let r
    try {
      r = await api.restoreBundle({ bundlePath: process.env.QA_BUNDLE_OUT, overwriteConfirmed: true })
    } catch (e) {
      bad('L6', '备份还原后旁文件与主文件都回到目标 home', String((e && e.message) || e))
      bad('L7', '备份还原后冷读五个冷字段与源一致', 'restoreBundle 抛错')
      return
    }
    const mainOk = fs.existsSync(mainFileOf(home, 'lc-1'))
    const coldOk = fs.existsSync(coldFileOf(home, 'lc-1'))
    truthy('L6', r && r.ok === true && mainOk && coldOk, '备份还原后旁文件与主文件都回到目标 home', {
      restored: r && r.ok === true,
      files: r && r.ok ? r.files : undefined,
      mainOk,
      coldOk
    })
    const { s, err } = safeGet(api, 'lc-1')
    const fx = smallFixture('lc-1')
    if (!s) {
      bad('L7', '备份还原后冷读五个冷字段与源一致', err)
      return
    }
    const diff = []
    if (h(s.messages) !== h(fx.messages)) diff.push('messages')
    for (const k of COLD_KEYS) if (h(s[k]) !== h(fx[k])) diff.push(k)
    truthy('L7', diff.length === 0, '备份还原后冷读五个冷字段与源一致', { diff })
  },

  /* 空：完全没有冷字段的会话照常保存 / 读回。 */
  'empty-save': (api) => {
    const home = process.env.DEVA_HOME
    const s = api.ensureSession('sess-empty', { focusRoot: null })
    s.title = '无冷字段会话'
    s.messages = emptyMessages()
    const o = api.saveOutcome('sess-empty')
    truthy('E1', o === 'saved', "无冷字段的会话 saveOutcome 返回 'saved'", { outcome: o })
    obs('E3', '无冷字段的会话保存后是否生成旁文件（观察值，不判 FAIL）', { cold: fs.existsSync(coldFileOf(home, 'sess-empty')) })
  },

  'empty-read': (api) => {
    const { s, err } = safeGet(api, 'sess-empty')
    truthy('E2', !!s && !err && h(s.messages) === h(emptyMessages()), '无冷字段的会话读回 messages 一致、不抛错', err || { got: !!s })
  },

  /* 并发（同一轮微任务两次保存；saveOutcome 是同步函数，量的是「连调两次不互相踩」）。 */
  'double-save': async (api) => {
    const home = process.env.DEVA_HOME
    const fx = smallFixture('sess-dbl')
    seedSession(api, 'sess-dbl', fx)
    const [o1, o2] = await Promise.all([
      Promise.resolve().then(() => api.saveOutcome('sess-dbl')),
      Promise.resolve().then(() => api.saveOutcome('sess-dbl'))
    ])
    truthy('K1', o1 === 'saved' && o2 === 'saved', '同一轮微任务两次保存都返回 saved', { o1, o2 })
    const main = readJson(mainFileOf(home, 'sess-dbl'))
    const coldObj = pickCold(readJson(coldFileOf(home, 'sess-dbl')))
    const mainClean = !!main && COLD_KEYS.every((k) => !(k in main))
    const coldOk = !!coldObj && COLD_KEYS.every((k) => h(coldObj[k]) === h(fx[k]))
    truthy('K2', mainClean && coldOk, '两次保存后主文件不含五字段、旁文件五个字段完整', { mainClean, coldOk })
  }
}

/* ── 父进程：bundle 构建与场景编排 ──────────────────────────────────────────── */

const ENTRY = `
import * as chatStore from ${JSON.stringify(path.join(SRC_MAIN, 'services', 'chat-store.ts'))}
import * as importer from ${JSON.stringify(path.join(SRC_MAIN, 'importer-sessions.ts'))}
import * as gate from ${JSON.stringify(path.join(SRC_MAIN, 'importer-gate.ts'))}
import * as sessionCold from ${JSON.stringify(path.join(SRC_MAIN, 'services', 'session-cold.ts'))}
import * as manifest from ${JSON.stringify(path.join(SRC_MAIN, 'services', 'bundle-manifest.ts'))}
import { exportBundle } from ${JSON.stringify(path.join(SRC_MAIN, 'services', 'bundle-export.ts'))}
import { restoreBundle } from ${JSON.stringify(path.join(SRC_MAIN, 'services', 'bundle-import.ts'))}
export { chatStore, importer, gate, sessionCold, manifest, exportBundle, restoreBundle }
`

async function buildBundle() {
  const esbuild = require(path.join(REPO_ROOT, 'node_modules', 'esbuild'))
  const outDir = path.join(QA, 'dist', 'session-cold-split')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const entry = path.join(outDir, `entry-${stamp}.ts`)
  const out = path.join(outDir, `bundle-${stamp}.cjs`)
  fs.writeFileSync(entry, ENTRY)
  try {
    const res = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      logLevel: 'silent',
      alias: { electron: STUB }
    })
    fs.writeFileSync(out, res.outputFiles[0].text)
  } finally {
    try {
      fs.unlinkSync(entry)
    } catch {
      /* ignore */
    }
  }
  return out
}

function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `deva-cold-${tag}-`))
}

/** 直接写一份会话主文件到 `<home>/data/chats/<name>`（造上游旧格式 / 源的夹具）。 */
function writeChat(home, name, obj) {
  const dir = chatsDirOf(home)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 2))
}

function runChild(bundle, scenario, home, extra = {}) {
  const root = path.dirname(home)
  const up = path.join(root, 'up')
  const app = path.join(root, 'app')
  fs.mkdirSync(up, { recursive: true })
  fs.mkdirSync(app, { recursive: true })
  const env = {
    ...process.env,
    DEVA_HOME: home,
    QA_BUNDLE: bundle,
    QA_BREAK: BREAK,
    TEST_HOME: up,
    TEST_APPDATA: app,
    USERPROFILE: up,
    HOME: up,
    ...extra
  }
  const child = spawnSync(process.execPath, [__filename, `--scenario=${scenario}`], {
    env,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024
  })
  return { scenario, status: child.status, signal: child.signal, output: `${child.stdout ?? ''}${child.stderr ?? ''}` }
}

function makeCtx(bundle) {
  const ctx = { cleanup: [], outputs: [], rows: [] }
  ctx.run = (scenario, home, extra) => {
    const r = runChild(bundle, scenario, home, extra)
    const fails = r.output.split('\n').filter((l) => l.startsWith('  FAIL ')).length
    ctx.outputs.push({ ...r, fails })
    ctx.rows.push({ scen: scenario, code: r.status, fails, signal: r.signal })
    console.log(`\n-- ${scenario} --`)
    console.log(r.output.trimEnd() || '(无输出)')
    return r
  }
  return ctx
}

function cleanupContext(ctx, bundle) {
  for (const dir of ctx.cleanup) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(bundle, { force: true })
  } catch {
    /* ignore */
  }
}

const CASES = {
  /* 正例（21MB 级）：保存 → 新进程冷读。 */
  big: (ctx) => {
    const root = tempRoot('big')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('big-save', home)
    ctx.run('big-read', home)
  },

  /* 空 / 缺失：保存后删掉旁文件，再冷读。 */
  missing: (ctx) => {
    const root = tempRoot('missing')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('small-save', home, { QA_ID: 'sess-small' })
    const p = coldFileOf(home, 'sess-small')
    const had = fs.existsSync(p)
    fs.rmSync(p, { force: true })
    console.log(`  (parent) 删旁文件：${had ? '已删除' : '本来就没有（实现尚未写出旁文件）'}`)
    ctx.run('missing', home, { QA_ID: 'sess-small' })
  },

  /* 错：旁文件截断（不是合法 JSON）；再改成合法 JSON 但字段类型不对。 */
  corrupt: (ctx) => {
    const root = tempRoot('corrupt')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('small-save', home, { QA_ID: 'sess-corrupt' })
    const p = coldFileOf(home, 'sess-corrupt')
    const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : JSON.stringify({ summaries: { tu_1: '半截旁文件夹具'.repeat(50) } })
    const cut = Math.max(1, Math.floor(raw.length / 2))
    fs.writeFileSync(p, raw.slice(0, cut))
    console.log(`  (parent) 旁文件截断为 ${cut} 字节（原 ${raw.length} 字节）`)
    ctx.run('corrupt-trunc', home, { QA_ID: 'sess-corrupt' })
    fs.writeFileSync(p, JSON.stringify({ summaries: 42, thinking: ['x'], checkpoints: 'oops', thinkingTail: null, durations: 7 }))
    console.log('  (parent) 旁文件改写为合法 JSON、字段类型不对')
    ctx.run('corrupt-type', home, { QA_ID: 'sess-corrupt' })
  },

  /* 重复：同一会话连续保存两次 → 新进程冷读。 */
  repeat: (ctx) => {
    const root = tempRoot('repeat')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('repeat', home)
    ctx.run('repeat-read', home)
  },

  /* 旧格式：内嵌读回、内嵌优先、读入后再保存迁移到旁文件。 */
  inline: (ctx) => {
    const root = tempRoot('inline')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    writeChat(home, 'in-a.json', upstreamInlineFixture('in-a'))
    writeChat(home, 'in-b.json', upstreamInlineFixture('in-b'))
    writeChat(home, 'in-b.cold.json', {
      summaries: { tu_in_b_1: '旁文件里的摘要' },
      thinking: { tu_in_b_1: '旁文件里的思考' },
      thinkingTail: { 'anc-in-b': '旁文件里的收尾思考' },
      durations: { tu_in_b_1: 9999 },
      checkpoints: { tu_in_b_1: [{ kind: 'file', path: 'E:/other.ts', post: 'other-post', seq: 9 }] }
    })
    ctx.run('inline', home)
    ctx.run('inline-read', home)
  },

  /* 导入兼容：上游内嵌 / 旧版 deva / 二开旁文件三种来源，导入后逐字段读回。 */
  import: (ctx) => {
    const root = tempRoot('import')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const srcUp = path.join(root, 'src-up')
    const srcOld = path.join(root, 'src-old')
    const srcNew = path.join(root, 'src-new')
    writeChat(srcUp, 'up-inline.json', upstreamInlineFixture('up-inline'))
    writeChat(srcOld, 'old-deva.json', oldDevaFixture())
    /* 二开新格式源用真 saveOutcome 造（旁文件长什么样由实现决定，不由判据手写） */
    ctx.run('small-save', srcNew, { QA_ID: 'new-split' })
    /* 三种来源各只放一个主文件（不含 _index.json）：I_9 / I_10 判「导入报告与目标目录里没有 `xxx.cold` 这种多余 id」 */
    for (const d of [srcUp, srcOld, srcNew]) fs.rmSync(path.join(chatsDirOf(d), '_index.json'), { force: true })
    ctx.run('import', home, { QA_SRC_UP: srcUp, QA_SRC_OLD: srcOld, QA_SRC_NEW: srcNew })
    ctx.run('import-read', home)
  },
  /* 已存在时的合并：目标新格式（旁文件）+ 源内嵌旧格式。 */
  'import-merge': (ctx) => {
    const root = tempRoot('merge')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-merge')
    ctx.run('mg-save', home)
    const same = smallFixture('mg-same')
    const tail = smallFixture('mg-tail')
    writeChat(src, 'mg-same.json', {
      ...same,
      thinking: { [`tu_${same.id}_1`]: '源侧不同的思考' },
      summaries: { [`tu_${same.id}_1`]: '源侧不同的摘要' }
    })
    writeChat(src, 'mg-tail.json', {
      ...tail,
      messages: [...tail.messages, MG_TAIL_MSG],
      thinking: MG_SRC_THINKING,
      summaries: MG_SRC_SUMMARIES,
      checkpoints: MG_SRC_CHECKPOINTS,
      durations: MG_SRC_DURATIONS
    })
    ctx.run('mg-import', home, { QA_SRC_MG: src })
    ctx.run('mg-read', home)
  },

  /* 同进程缓存预热下的 copied 导入（adopt 顺序）：先导入进缓存，再导入同 id 的新格式源，然后新进程冷读。 */
  adopt: (ctx) => {
    const root = tempRoot('adopt')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-adopt')
    ctx.run('small-save', src, { QA_ID: 'adopt-1' })
    ctx.run('adopt', home, { QA_SRC_ADOPT: src })
    ctx.run('adopt-read', home)
  },

  /* copyCold 的幂等与失败分支：重复导入同源（mtime 不变）+ 目标旁文件位置被目录占住（报 target-blocked）。 */
  /* 首次导入：单源单会话（new-split，新格式带旁文件）→ copied。用 small-save 的源目录；
   * 三份来源路径指向同一目录，只为复用 `import` 场景的形状（importKinds 的 id 都在这一份源里）。 */
  reimport: (ctx) => {
    const root = tempRoot('reimport')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-reimport')
    /* 首次导入：单源单会话（new-split，新格式带旁文件）→ copied */
    ctx.run('small-save', src, { QA_ID: 'new-split' })
    ctx.run('import-once', home, { QA_SRC: src, QA_ID: 'new-split' })
    const p = coldFileOf(home, 'new-split')
    const before = fs.existsSync(p) ? fs.statSync(p).mtimeMs : null
    if (before !== null) {
      // 把 mtime 改成明显更早，重写时若被刷新（原子写的 rename）就会看得出来
      const past = new Date(before - 60000)
      fs.utimesSync(p, past, past)
    }
    const stampBefore = fs.existsSync(p) ? fs.statSync(p).mtimeMs : null
    /* 第二次：同一份源再导一次（同进程里比 mtime） */
    ctx.run('reimport', home, { QA_SRC_REIMPORT: src, QA_COLD_MTIME_BEFORE: String(stampBefore) })
    /* 失败分支：目标旁文件位置被同名目录占住（目标主文件不存在，走 copied 分支才会跑 copyCold） */
    const homeB = path.join(root, 'homeB')
    const srcB = path.join(root, 'src-blk')
    ctx.run('small-save', srcB, { QA_ID: 'blk-1' })
    fs.mkdirSync(chatsDirOf(homeB), { recursive: true })
    fs.mkdirSync(coldFileOf(homeB, 'blk-1'), { recursive: true })
    ctx.run('reimport-blocked', homeB, { QA_SRC_BLK: srcB })
  },

  /* 导入闸门：源目录 2 条真会话 + 1 个旁文件，summary.sessions 必须是 2。 */
  'gate-count': (ctx) => {
    const root = tempRoot('gate')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-gate')
    writeChat(src, 'gate-a.json', smallFixture('gate-a'))
    writeChat(src, 'gate-b.json', smallFixture('gate-b'))
    /* 旁文件用非法 JSON 的坏内容：闸门若没跳过它，会把它当会话解析（读坏就静默）并多数一条 */
    corruptColdForIndex(coldFileOf(src, 'gate-a'))
    ctx.run('gate-count', home, { QA_SRC_GATE: src, QA_GATE_REAL: '2', QA_GATE_COLD: '1' })
  },

  /* 第二轮审查：降级标记经 adopt 不丢 + 不沿用旧 coldRev。 */
  degraded: (ctx) => {
    const root = tempRoot('degraded')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('small-save', home, { QA_ID: 'adg-1' })
    const cold = readJson(coldFileOf(home, 'adg-1'))
    if (cold) {
      // 合法 JSON、只有一个字段形状不合格（thinking 成了字符串）
      cold.thinking = 'broken-shape-string'
      fs.writeFileSync(coldFileOf(home, 'adg-1'), JSON.stringify(cold, null, 2))
    }
    ctx.run('degraded-adopt', home, { QA_ID: 'adg-1' })
  },

  /* 第二轮审查：备份改名失败时不写旁文件。 */
  'backup-fail': (ctx) => {
    const root = tempRoot('backupfail')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    fs.mkdirSync(chatsDirOf(home), { recursive: true })
    /* 来路不明的旁文件：本进程内存里没有它的指纹（没读过它），内容与将要写出的新冷字段不同 */
    fs.writeFileSync(
      coldFileOf(home, 'bak-1'),
      JSON.stringify({ summaries: { tu_old: '来路不明的旧旁文件内容' }, coldRev: '1:unknown' }, null, 2)
    )
    ctx.run('backup-fail', home, { QA_ID: 'bak-1' })
  },

  /* 第三轮口径（rev 自愈）：构造「旁已写新 rev、主仍旧 rev」→ 新进程冷读 → 保存一次 → 重启冷读。 */
  'self-heal': (ctx) => {
    const root = tempRoot('selfheal')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('small-save', home, { QA_ID: 'heal-1' })
    const p = coldFileOf(home, 'heal-1')
    const doc = readJson(p)
    const mainRev = (readJson(mainFileOf(home, 'heal-1')) || {}).coldRev
    if (doc) {
      /* 旁文件内容改了、指纹写成另一个值；主文件一个字节都不动（仍是旧 rev） */
      doc.coldRev = '2:sidecar-newer-rev'
      doc.summaries = { ...(doc.summaries || {}), tu_heal_side: '旁文件新 rev 那份的摘要' }
      fs.writeFileSync(p, JSON.stringify(doc, null, 2))
    }
    console.log(`  (parent) 主文件旧 rev=${mainRev}；旁文件已写新 rev=${doc && doc.coldRev}`)
    ctx.run('self-heal-read', home, { QA_ID: 'heal-1', QA_SIDE_REV: '2:sidecar-newer-rev' })
    ctx.run('self-heal-reread', home, { QA_ID: 'heal-1' })
  },

  /* 第二轮审查：目标字段形状不合格时按空表逐键合并（不整块替换）。 */
  'merge-shape': (ctx) => {
    const root = tempRoot('mergeshape')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-shape')
    writeChat(home, 'shape-up.json', shapeTargetDoc('shape-up'))
    writeChat(src, 'shape-up.json', shapeSourceDoc('shape-up'))
    ctx.run('merge-shape', home, { QA_SRC_SHAPE: src, QA_ID: 'shape-up' })
  },

  /* 第二轮审查：updated 分支 adopt 失败时不合并冷字段（避开把刚追加的尾部盖回去）。 */
  'updated-adopt-fail': (ctx) => {
    const root = tempRoot('updfail')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    const src = path.join(root, 'src-upd')
    const fx = smallFixture('upd-fail')
    writeChat(home, 'upd-fail.json', fx)
    writeChat(src, 'upd-fail.json', { ...fx, messages: [...fx.messages, UPD_FAIL_TAIL] })
    ctx.run('updated-adopt-fail', home, { QA_SRC_UPD: src, QA_ID: 'upd-fail' })
  },

  /* 生命周期：保存 → 删索引重建 → 备份扫描 → 删除会话。 */
  lifecycle: (ctx) => {
    const root = tempRoot('lc')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('lc-save', home)
    fs.rmSync(path.join(chatsDirOf(home), '_index.json'), { force: true })
    ctx.run('lc-index', home)
    ctx.run('lc-scan', home)
    const out = path.join(root, 'lc-backup.dbk')
    ctx.run('lc-export', home, { QA_BUNDLE_OUT: out })
    const homeB = path.join(root, 'homeB')
    fs.mkdirSync(homeB, { recursive: true })
    ctx.run('lc-restore', homeB, { QA_BUNDLE_OUT: out })
    ctx.run('lc-delete', home)
  },

  /* 空：完全没有冷字段的会话。 */
  empty: (ctx) => {
    const root = tempRoot('empty')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('empty-save', home)
    ctx.run('empty-read', home)
  },

  /* 并发：同一轮微任务里两次保存。 */
  'double-save': (ctx) => {
    const root = tempRoot('dbl')
    ctx.cleanup.push(root)
    const home = path.join(root, 'home')
    ctx.run('double-save', home)
  }
}

async function runAll() {
  const bundle = await buildBundle()
  const ctx = makeCtx(bundle)
  const names = Object.keys(CASES).filter((n) => !ONLY || n === ONLY)
  for (const n of names) {
    try {
      await CASES[n](ctx)
    } catch (e) {
      console.error(`\n-- ${n} 场景组崩了：`, e && e.stack ? e.stack : e)
      ctx.rows.push({ scen: `${n}(崩)`, code: 1, fails: 1, signal: null })
    }
  }
  cleanupContext(ctx, bundle)
  const failed = ctx.rows.filter((r) => r.code !== 0 || r.fails > 0)
  const totalFail = ctx.rows.reduce((n, r) => n + r.fails, 0)
  console.log('\n-- 汇总 --')
  for (const r of ctx.rows) {
    console.log(
      `  ${r.code === 0 && r.fails === 0 ? 'OK  ' : 'FAIL'} ${r.scen.padEnd(22)} fail=${r.fails} exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}`
    )
  }
  console.log(`\n  场景 ${ctx.rows.length} 个（失败 ${failed.length}），合计 FAIL=${totalFail}`)
  process.exit(failed.length || totalFail ? 1 : 0)
}

async function runBreak() {
  const spec = BREAKS[BREAK]
  if (!spec) {
    console.error(`未知 --break=${BREAK}；可选：${Object.keys(BREAKS).join(' / ')}`)
    process.exit(2)
  }
  const bundle = await buildBundle()
  const ctx = makeCtx(bundle)
  try {
    await CASES[spec.case](ctx)
  } catch (e) {
    console.error('case 崩了：', e && e.stack ? e.stack : e)
    cleanupContext(ctx, bundle)
    process.exit(1)
  }
  cleanupContext(ctx, bundle)
  const failIds = new Set()
  for (const o of ctx.outputs) {
    for (const line of o.output.split('\n')) {
      const m = /^  FAIL (\S+) /.exec(line)
      if (m) failIds.add(m[1])
    }
  }
  const missing = spec.expect.filter((id) => !failIds.has(id))
  console.log(`\n-- 反向注入 ${BREAK} → 场景组 ${spec.case}，期望红：${spec.expect.join(' / ')} --`)
  for (const id of spec.expect) console.log(`  ${failIds.has(id) ? 'RED  ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(`  实际红断言：${[...failIds].join(' / ') || '（无）'}`)
  console.log(missing.length ? `\nBREAK 未生效：${missing.join(' / ')} 没有变红` : `\nBREAK OK：注入 ${BREAK} 后 ${spec.expect.join(' / ')} 变红（反向验证成立）`)
  process.exit(missing.length ? 1 : 0)
}

/* ── 入口 ──────────────────────────────────────────────────────────────────── */

const SCENARIO = MODE.startsWith('--scenario=') ? MODE.slice('--scenario='.length) : ''

if (SCENARIO) {
  ;(async () => {
    try {
      const raw = require(process.env.QA_BUNDLE)
      const api = makeApi(raw)
      const fn = SCENARIOS[SCENARIO]
      if (!fn) throw new Error('未知场景 ' + SCENARIO)
      await fn(api)
      process.exit(fail > 0 ? 1 : 0)
    } catch (e) {
      console.error('场景崩了：', e && e.stack ? e.stack : e)
      process.exit(1)
    }
  })()
} else if (BREAK) {
  runBreak().catch((e) => {
    console.error('反向注入运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
} else {
  runAll().catch((e) => {
    console.error('运行失败：', e && e.stack ? e.stack : e)
    process.exit(1)
  })
}
