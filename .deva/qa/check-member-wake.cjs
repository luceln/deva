#!/usr/bin/env node
/*
 * `member_send` 唤醒三态（`wake: 'now' | 'group' | 'never'`）的行为判据。
 *
 * ## 为什么这么验
 *
 * 三态的表现在 `chat-members.ts` 的 `planConclusion()` 里：它同时决定「这次交差唤不唤醒主智能体」和
 * 「要不要带 `report`（→ 出合并判断卡，`needsVerdict`）」。只读源码核对无法证伪：
 *
 *   · `groups` 改成只收 `'group'` 之后，`'now'` 那段若没写对，源码里照样有 `wake = true`；
 *   · `needsVerdict = wake && !deferred` 被改成 `wake || !deferred`，两行都还在、评审看不出差别，
 *     但**纯汇报与 deferred 交差都会带上 report**，主对话会无故多出合并判断卡；
 *   · `openTaskWake()` 的旧盘归一漏了 `reportToMe: true`，老会话里的派发从此不再唤醒主智能体。
 *
 * 所以这里**真调产品函数**，断言返回值。
 *
 * ## 做法（照 check-w4-ac9.cjs 的路子：只改副本，产品文件一个字节不动）
 *
 *  1. 读 `chat-members.ts` 源码，把 `planConclusion` / `parseWake` / `openTaskWake` /
 *     `memberGroupsWaiting` 这四个**模块私有的**符号补一行 `export { … as __… }`，
 *     写成 `dist/member-wake/` 下的插桩副本（产品文件前后比 md5，不一致就 exit 2）。
 *     补 export 只是为了把它们取出来看，函数体一个字不动。
 *  2. esbuild 把副本打成 bundle（`electron` 指向 `stub-electron.cjs`；副本在 dist/ 下，
 *     它自己的相对 import 由插件按 `main/services/` 解析，产品源码之间的 import 照常由 esbuild 解析）。
 *  3. `memberDispatches` 是产品导出的派发表，直接把 fixture 摆进去就当「还有谁在做」；
 *     `memberGroupsWaiting` 用补的 export 直接观察（第 10 条要验它被清掉）。
 *
 * ## 判据（编号与任务表一致）
 *
 *   1 同轮 A=now、B=group：A 交差立刻唤醒（不等 B），B 交差再唤醒一次
 *   2 同轮两个 group：第一个交差 wake=false 且被压住（无 report），第二个才唤醒
 *   3 单个 never 正常完成：kind=report、无唤醒
 *   4 `report_to_me: true` 等价 'group'（同组齐了才唤醒）
 *   5 `report_to_me: false` / 不传参数 等价 'never'
 *   6 `wake` 传非法值 + `report_to_me: true` → 回落 'group'，不崩
 *   7 `needsVerdict` 未被带偏：now 且未压住 → 有 report；group 被压住 → 无 report；
 *     7c 补的是 `&& !deferred` 那半句唯一可观察处：同一次交差既醒（now）又有组还没齐 → 只醒、不出合并卡
 *   8 旧盘归一：`openTasks: [{ reportToMe: true }]` → 'group'，false / 缺省 → 'never'，显式 wake 优先
 *   9 now + stopped：不单独唤醒；同组已在等唤醒时仍唤醒
 *  10 now 唤醒后把该组从 memberGroupsWaiting 清掉（不留欠唤醒），且自己不往里加
 *  11 「写路径只写 wake」的契约：`sendToMember` 函数体里不再出现 `reportToMe`
 *
 * ## 第 11 条为什么是静态契约检查，而不是再插桩
 *
 * 上面十条都靠「真调产品函数」验行为；这一条验的是**写进去的字段名**，而写路径（`sendToMember`）
 * 造一条真派发要会话、成员解析、起轮一堆前置，成本远大于风险：一旦有人把它改回布尔
 * `reportToMe`，`planConclusion` 读 `d.wake` 会静默拿到 `undefined` 而落到 `'never'`——
 * 全链路一声不响地不再唤醒主智能体，正是最该挡住的那类回退。静态断言几行就能挡住。
 *
 * 位置必须精确到函数体内，不能全文搜：`parseWake` / `openTaskWake` 合法地出现 `reportToMe`
 * （旧参数 / 旧盘归一），`members.ts` 的注释里也有——所以先**剥注释**，再按「`function sendToMember(`
 * 到下一个顶层函数」切段，最后还要断言这段确实是它（含 `setOpenTasks(` 与 `setDispatches(`）。
 *
 * ## 反向验证（--reverse）
 *
 * 每条行为都有对应的错误实现，逐个注入、逐个实跑，**列出的每一条都必须变红**（见 MUTATIONS，共 13 条；
 * 其中 `write-path-comment-mention` 是 `expect: []`，表示「这一处必须**保持全绿**」——它反过来证明
 * 第 11 条「先剥注释再断言」不是摆设：不剥的话，函数体里一句提到 `reportToMe` 的注释就会让判据假红）。
 * 只注入一处就宣布「反向成立」是不够的：不同行为要各自的红项对得上，才说明断言真落在那段代码上。
 * 写这条判据时实测过一次「注入后一条都没红」——那次的注入（`wake || !deferred`）与产品行为等价，
 * 于是它什么也没证明；后来换成 `= true` / `= wake` 两条，并补了 7c 才真正守住 `!deferred`。
 *
 * 用法：
 *   node check-member-wake.cjs                      正向（应全绿）
 *   node check-member-wake.cjs --reverse=all       逐条注入错误实现，核对红项
 *   node check-member-wake.cjs --reverse=drop-now  只跑某一条
 */
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SERVICES = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const SRC = path.join(SERVICES, 'chat-members.ts')
const ELECTRON_STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'member-wake')

/*
 * 隔离数据目录：被 bundle 进去的 `config.ts` 里 `configRoot()` **首次调用就会保证目录存在**，
 * 不设 `DEVA_HOME` 就去碰用户真实的 `~/.deva-plus` 了（判据只读配置，但没理由碰真数据）。
 * `TEST_HOME` / `TEST_APPDATA` 是 `stub-electron.cjs` 的约定：缺了它调用 `app.getPath` 会抛错。
 */
process.env.DEVA_HOME = process.env.DEVA_HOME || path.join(OUT, 'home')
process.env.TEST_HOME = process.env.TEST_HOME || path.join(OUT, 'home')
process.env.TEST_APPDATA = process.env.TEST_APPDATA || path.join(OUT, 'appdata')

const md5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')

/** 剥注释的共用实现（`.deva/qa/lib/strip-comments.cjs`，走状态机、保护字符串字面量）。 */
const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))

/* --------------------------------------------------------------------------
 * 1. 插桩副本：只补一行 export，函数体不动
 * ------------------------------------------------------------------------ */

/**
 * 副本末尾补的导出。四个符号都是模块私有的：
 *  · planConclusion —— 分流本体（要验的就是它）
 *  · parseWake —— member_send 入参 → 三态
 *  · openTaskWake —— 落盘的旧记录 → 三态
 *  · memberGroupsWaiting —— 「已有交差、还在等同组」的组集合（第 10 条要验它被清掉）
 */
const PROBE_EXPORT =
  '\nexport { planConclusion as __planConclusion, parseWake as __parseWake,' +
  ' openTaskWake as __openTaskWake, memberGroupsWaiting as __memberGroupsWaiting }\n'

/** 找不到补 export 的锚点 / 函数被改名 / 私有符号被搬走时**必须报错**，不能静默当成「验过了」。 */
function instrument(src) {
  const problems = []
  for (const name of ['planConclusion', 'parseWake', 'openTaskWake', 'memberGroupsWaiting']) {
    if (!src.includes(name)) problems.push(`源码里找不到 ${name}（被改名或搬走了？本判据的断言对象已不存在）`)
  }
  // 锚在「这几个符号确实在同一个文件里」这件事上：planConclusion 的定义行。
  const anchor = 'function planConclusion('
  if (!src.includes(anchor)) problems.push(`源码里找不到锚点「${anchor}」，插桩副本无法确认对的是哪段逻辑`)
  if (problems.length) {
    console.error('判据自检失败（不是被测代码的问题）：' + SRC)
    for (const p of problems) console.error('  · ' + p)
    process.exit(2)
  }
  return src + PROBE_EXPORT
}

/**
 * 取产品源码的一次精确替换。**锚点不在就报错退出**——这是上一轮学到的：
 * 反向验证若锚点写错（产品早改过），`replace` 静默不变、`--reverse` 照样「成立」，等于空转。
 */
function mustReplace(src, from, to, what) {
  if (!src.includes(from)) {
    console.error(`反证注入失败：找不到「${what}」那段代码，本判据已经对不上产品，先修判据`)
    console.error('  期望片段：' + from.replace(/\n/g, '\\n').slice(0, 160))
    process.exit(2)
  }
  return src.replace(from, to)
}

/** 把（可能被改坏的）源码打成 bundle 并 require。 */
async function buildBundle(src, tag) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const copy = path.join(OUT, `chat-members.${tag}.ts`)
  fs.writeFileSync(copy, src)
  const res = await esbuild.build({
    entryPoints: [copy],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    alias: { electron: ELECTRON_STUB },
    plugins: [
      {
        name: 'probe-relatives',
        setup(build) {
          build.onResolve({ filter: /^\.\.?\// }, (a) => {
            /*
             * 只改**插桩副本自己**的相对 import（它躺在 dist/ 里，相对路径本已失效）；
             * 产品源码之间的相对 import 交还 esbuild 默认解析——一概改写成 services 目录下的话，
             * `main/providers/index.ts` 里的 `./anthropic` 之类会被解析到错的地方（实测 45 个错误）。
             */
            if (path.resolve(a.importer) !== path.resolve(copy)) return null
            const abs = path.resolve(SERVICES, a.path)
            const cands = [abs, `${abs}.ts`, `${abs}.tsx`, path.join(abs, 'index.ts')]
            const hit = cands.find((p) => fs.existsSync(p) && fs.statSync(p).isFile())
            if (!hit) return { errors: [{ text: `插桩副本的 import 解析不到：${a.path}` }] }
            return { path: hit }
          })
        }
      }
    ]
  })
  const bundle = path.join(OUT, `bundle.${tag}.cjs`)
  fs.writeFileSync(bundle, res.outputFiles[0].text)
  return require(bundle)
}

/* --------------------------------------------------------------------------
 * 2. 场景：每个断言给一个 id（反向验证按 id 核对红项）
 * ------------------------------------------------------------------------ */

const MODEL = 'test:model'

/** 一条派发（`MemberDispatch` 的形状，见 chat-members.ts）。 */
const dispatch = (over) => ({
  toolUseId: 'tu_x',
  model: MODEL,
  wake: 'never',
  group: 'g1',
  task: '任务',
  delivered: true,
  ...over
})

const MAIN = { id: 's_main' }
const REF = { sessionId: 's_sub', name: '前端', removed: false }

/**
 * 取顶层函数 `name` 的函数体（已剥注释的源码，按行切）：
 * 从 `^function name(` 起到**下一个顶层函数**为止。找不到返回 null。
 *
 * 为什么按行而不按花括号配对：产品里这个函数含带 `${…}` 的模板串，花括号计数要先写一个
 * 认字符串的小词法分析器；而本仓顶层函数一律写在行首（`/^(?:export )?(?:async )?function /`），
 * 按行切既够准又好读。切完还要求它含 `setOpenTasks(` 与 `setDispatches(`（调用方再断言），
 * 这样「切错段」会当场露出来，而不是变成一条恒绿的断言。
 */
function functionBodyOf(code, name) {
  const lines = code.split('\n')
  const startRe = new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\(`)
  const nextRe = /^(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$]/
  const start = lines.findIndex((l) => startRe.test(l))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (nextRe.test(lines[i])) {
      end = i
      break
    }
  }
  return { from: start + 1, lines: end - start, text: lines.slice(start, end).join('\n') }
}

/**
 * 跑全部场景，返回 `[{id, label, cond, detail}]`。**不改全局、不打日志**——
 * 正向跑一次打印，反向每注入一处再跑一次比对红项。
 *
 * `src` 是**这次要验的那份源码**（正向是插桩副本的原料，反向是注入后的副本）：
 * 第 11 条是静态契约，必须跟着同一份源码走，否则 `--reverse` 注入不到它。
 */
function evaluate(m, src) {
  const out = []
  const say = (id, label, cond, detail) => out.push({ id, label, cond, detail })
  const reset = () => {
    m.memberDispatches.clear()
    m.__memberGroupsWaiting.clear()
  }
  const plan = (closing, status = 'done', text = '做完了', toMain = undefined) =>
    m.__planConclusion(MAIN, REF, closing, '任务', status, text, undefined, toMain)

  /* ── 1. 同轮 A=now、B=group：A 立刻醒，B 交差再醒一次 ───────────────── */
  {
    reset()
    const A = dispatch({ toolUseId: 'tu_A', wake: 'now', group: 'g1' })
    const B = dispatch({ toolUseId: 'tu_B', wake: 'group', group: 'g1' })
    m.memberDispatches.set('s_sub', [B]) // A 已从派发表取走（reportMemberTurn 的做法）
    const pa = plan([A])
    say(
      '1a',
      "A=now 交差时立刻唤醒（不等同组 B）",
      pa.kind === 'notice' && pa.notice.wake === true,
      `kind=${pa.kind} wake=${pa.notice ? pa.notice.wake : '-'}`
    )
    say(
      '1b',
      "A=now 交差时没被 deferred 压住（needsVerdict=true，带 report）",
      !!pa.report && pa.report.needsVerdict === true,
      `report=${pa.report ? JSON.stringify({ nv: pa.report.needsVerdict }) : '无'}`
    )
    m.memberDispatches.clear()
    const pb = plan([B])
    say(
      '1c',
      "B=group 交差后再唤醒一次（A 已先醒过，不吞掉 B）",
      pb.kind === 'notice' && pb.notice.wake === true,
      `kind=${pb.kind} wake=${pb.notice ? pb.notice.wake : '-'}`
    )
  }

  /* ── 2. 同轮两个 group：只在第二个交差时醒 ─────────────────────────── */
  {
    reset()
    const A = dispatch({ toolUseId: 'tu_A', wake: 'group', group: 'g2' })
    const B = dispatch({ toolUseId: 'tu_B', wake: 'group', group: 'g2' })
    m.memberDispatches.set('s_sub', [B])
    const pa = plan([A])
    say('2a', '第一个 group 交差不唤醒', pa.notice ? pa.notice.wake === false : pa.kind === 'report', `kind=${pa.kind} wake=${pa.notice ? pa.notice.wake : '-'}`)
    say('2b', '第一个 group 交差被 deferred 压住（无 report）', pa.report === undefined, `report=${pa.report ? '有' : '无'}`)
    say('2c', '第一个 group 交差把组记进等唤醒', m.__memberGroupsWaiting.has('g2'), `waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`)
    m.memberDispatches.clear()
    const pb = plan([B])
    say('2d', '第二个 group 交差唤醒（组齐了）', pb.kind === 'notice' && pb.notice.wake === true, `kind=${pb.kind} wake=${pb.notice ? pb.notice.wake : '-'}`)
    say('2e', '第二个 group 交差后该组从等唤醒里清掉', !m.__memberGroupsWaiting.has('g2'), `waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`)
  }

  /* ── 3. 单个 never 正常完成：纯回复、零唤醒 ────────────────────────── */
  {
    reset()
    const N = dispatch({ toolUseId: 'tu_N', wake: 'never' })
    const p = plan([N], 'done', '补了文案')
    say('3a', 'never 正常完成 → kind=report（以成员身份直接回复用户）', p.kind === 'report', `kind=${p.kind}`)
    say('3b', 'never 正常完成不带 report（不出合并判断卡）', p.kind === 'report' ? p.report.needsVerdict === false : false, p.kind === 'report' ? `needsVerdict=${p.report.needsVerdict}` : '-')
    say('3c', 'never 不往等唤醒里塞东西（零唤醒）', m.__memberGroupsWaiting.size === 0, `waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`)
  }

  /* ── 4. 兼容映射：report_to_me: true ≡ group ──────────────────────── */
  {
    reset()
    const w = m.__parseWake({ report_to_me: true })
    say('4a', 'report_to_me: true → group', w === 'group', `wake=${w}`)
    const A = dispatch({ toolUseId: 'tu_A', wake: w, group: 'g4' })
    const B = dispatch({ toolUseId: 'tu_B', wake: w, group: 'g4' })
    m.memberDispatches.set('s_sub', [B])
    const pa = plan([A])
    say('4b', '按旧参数派的两项：第一个交差被压住', pa.report === undefined && m.__memberGroupsWaiting.has('g4'), `report=${pa.report ? '有' : '无'} waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`)
    m.memberDispatches.clear()
    const pb = plan([B])
    say('4c', '按旧参数派的两项：齐了才唤醒', pb.kind === 'notice' && pb.notice.wake === true, `kind=${pb.kind} wake=${pb.notice ? pb.notice.wake : '-'}`)
  }

  /* ── 5. 兼容映射：report_to_me: false / 不传 ≡ never ───────────────── */
  {
    reset()
    say('5a', 'report_to_me: false → never', m.__parseWake({ report_to_me: false }) === 'never', '')
    say('5b', '不传 wake 也不传 report_to_me → never（默认档）', m.__parseWake({ task: 'x' }) === 'never', '')
    const N = dispatch({ toolUseId: 'tu_N', wake: m.__parseWake({ report_to_me: false }) })
    const p = plan([N])
    say('5c', '旧参数 false 派的那项交差 → 纯回复、不唤醒', p.kind === 'report', `kind=${p.kind}`)
  }

  /* ── 6. 非法 wake 值 → 回落旧参数，不崩 ─────────────────────────── */
  {
    reset()
    let threw = null
    let w1 = null
    try {
      w1 = m.__parseWake({ wake: 'always', report_to_me: true })
    } catch (e) {
      threw = String(e && e.message)
    }
    say('6a', "wake='always' + report_to_me: true → 回落 group（不崩）", threw === null && w1 === 'group', threw ? `抛错：${threw}` : `wake=${w1}`)
    const w2 = m.__parseWake({ wake: 'sometimes' })
    say('6b', "wake 非法又没有旧参数 → 回落 never", w2 === 'never', `wake=${w2}`)
    let threw2 = null
    try {
      const N = dispatch({ toolUseId: 'tu_N', wake: w1 })
      plan([N])
    } catch (e) {
      threw2 = String(e && e.message)
    }
    say('6c', '整数被拒后那次交差照常走完（不因非法入参中断）', threw2 === null, threw2 ? `抛错：${threw2}` : '')
  }

  /* ── 7. needsVerdict 未被带偏（最要紧的那条）─────────────────────── */
  {
    reset()
    const A = dispatch({ toolUseId: 'tu_A', wake: 'now', group: 'g7' })
    const pa = plan([A])
    say(
      '7a',
      "now 且 deferred=false → needsVerdict=true（要主智能体拍板，带 report）",
      pa.kind === 'notice' && !!pa.report && pa.report.needsVerdict === true,
      `kind=${pa.kind} report=${pa.report ? '有' : '无'}`
    )
    reset()
    const B = dispatch({ toolUseId: 'tu_B', wake: 'group', group: 'g7' })
    const C = dispatch({ toolUseId: 'tu_C', wake: 'group', group: 'g7' })
    m.memberDispatches.set('s_sub', [C])
    const pb = plan([B])
    say(
      '7b',
      'group 被压住（deferred=true, wake=false）→ needsVerdict=false（不出合并卡）',
      pb.report === undefined && pb.kind === 'notice' && pb.notice.wake === false,
      `kind=${pb.kind} report=${pb.report ? '有' : '无'}`
    )
    /*
     * 7c 是 `&& !deferred` 那半句唯一能被观察到的地方：同一次交差里既有 'now'（要醒）、
     * 又有一项 'group' 的同组还在做（deferred）。此时 wake=true 但 deferred 也 true ——
     * 只唤醒、**不出合并卡**（那组还没齐，现在没东西可合）。
     * 少了 `!deferred`，这里就会凭空多一张合并判断卡。
     */
    reset()
    const N = dispatch({ toolUseId: 'tu_N', wake: 'now', group: 'gNow' })
    const G = dispatch({ toolUseId: 'tu_G', wake: 'group', group: 'gHalf' })
    const stillRunning = dispatch({ toolUseId: 'tu_R', wake: 'group', group: 'gHalf' })
    m.memberDispatches.set('s_sub', [stillRunning])
    const pc = plan([N, G])
    say(
      '7c',
      'wake=true 但同组还在做（deferred=true）→ 只唤醒、不带 report（不出合并卡）',
      pc.kind === 'notice' && pc.notice.wake === true && pc.report === undefined,
      `kind=${pc.kind} wake=${pc.notice ? pc.notice.wake : '-'} report=${pc.report ? '有' : '无'}`
    )
  }

  /* ── 8. 旧盘归一（MemberRef.openTasks 是落盘的）──────────────────── */
  {
    const c = (o) => m.__openTaskWake({ toolUseId: 'tu_o', group: 'g8', ...o })
    say('8a', "旧记录 reportToMe: true（无 wake）→ group", c({ reportToMe: true }) === 'group', `wake=${c({ reportToMe: true })}`)
    say('8b', '旧记录 reportToMe: false → never', c({ reportToMe: false }) === 'never', `wake=${c({ reportToMe: false })}`)
    say('8c', '旧记录既无 wake 也无 reportToMe → never', c({}) === 'never', `wake=${c({})}`)
    say('8d', "有显式 wake 时以它为准（wake:'now' + 旧 reportToMe:true → now）", c({ wake: 'now', reportToMe: true }) === 'now', `wake=${c({ wake: 'now', reportToMe: true })}`)
    say('8e', '新记录三种 wake 原样透传', ['now', 'group', 'never'].every((w) => c({ wake: w }) === w), '')
  }

  /* ── 9. now + stopped ────────────────────────────────────────────── */
  {
    reset()
    const A = dispatch({ toolUseId: 'tu_A', wake: 'now', group: 'g9' })
    const pa = plan([A], 'stopped', '')
    say('9a', 'now + stopped、同组无人等唤醒 → 不单独唤醒', pa.kind === 'notice' && pa.notice.wake === false, `kind=${pa.kind} wake=${pa.notice ? pa.notice.wake : '-'}`)
    reset()
    const B = dispatch({ toolUseId: 'tu_B', wake: 'now', group: 'g9' })
    m.__memberGroupsWaiting.add('g9') // 同组已有交差在等它
    const pb = plan([B], 'stopped', '')
    say('9b', 'now + stopped、但同组已在等唤醒 → 照样唤醒', pb.kind === 'notice' && pb.notice.wake === true, `kind=${pb.kind} wake=${pb.notice ? pb.notice.wake : '-'}`)
  }

  /* ── 10. now 唤醒后把该组从等唤醒里清掉（不留欠唤醒）────────────── */
  {
    reset()
    const A = dispatch({ toolUseId: 'tu_A', wake: 'now', group: 'g10' })
    m.__memberGroupsWaiting.add('g10')
    const pa = plan([A])
    say(
      '10a',
      'now 唤醒后把该组从 memberGroupsWaiting 清掉（欠唤醒由本次兑付）',
      pa.notice && pa.notice.wake === true && !m.__memberGroupsWaiting.has('g10'),
      `wake=${pa.notice ? pa.notice.wake : '-'} waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`
    )
    reset()
    const B = dispatch({ toolUseId: 'tu_B', wake: 'now', group: 'g11' })
    plan([B])
    say('10b', 'now 自己不进等唤醒（不会留下欠唤醒再多唤一次）', m.__memberGroupsWaiting.size === 0, `waiting=${[...m.__memberGroupsWaiting].join(',') || '空'}`)
  }

  /* ── 11. 写路径契约：sendToMember 只写 wake，不写 reportToMe ─────────
   * 这一条与上面十条不同：不调函数，读源码。理由见文件头「第 11 条为什么是静态契约检查」。
   * 源码先剥注释（`members.ts` 与本文件的注释里都提到 reportToMe，不剥会误判），
   * 再切到 `sendToMember` 函数体（`parseWake` / `openTaskWake` 合法地出现 reportToMe，全文搜会误判）。 */
  {
    const code = stripComments(src)
    const body = functionBodyOf(code, 'sendToMember')
    const looksRight =
      !!body && body.text.includes('setOpenTasks(') && body.text.includes('setDispatches(') && !body.text.includes('planConclusion')
    say(
      '11a',
      '切到的是 sendToMember 本体（含 setOpenTasks / setDispatches，不含 planConclusion）',
      looksRight,
      body ? `行 ${body.from}–${body.from + body.lines - 1}，共 ${body.lines} 行` : '没找到 function sendToMember('
    )
    say(
      '11b',
      '写路径不出现 reportToMe（新落盘记录只写 wake）',
      looksRight && !body.text.includes('reportToMe'),
      looksRight ? (body.text.includes('reportToMe') ? '函数体里仍有 reportToMe' : '函数体干净') : '段没切对，本条不成立'
    )
    /*
     * 11c 是 11b 的配套：只断言「没有 reportToMe」会被「什么都不写」假绿
     * （两个字段都不写，planConclusion 照样当 'never'）。所以要求它确实写了 wake。
     */
    say(
      '11c',
      '写路径确实写了 wake（不是两边都没写）',
      looksRight && body.text.includes('wake'),
      looksRight ? (body.text.includes('wake') ? 'wake 在' : '函数体里连 wake 都没有') : '段没切对，本条不成立'
    )
  }

  return out
}

/* --------------------------------------------------------------------------
 * 3. 错误实现（反向验证）
 * ------------------------------------------------------------------------ */

/**
 * 每条：`apply(src)` 把产品副本改成一种**真实的错误实现**，`expect` 是必须变红的断言 id。
 *
 * 为什么不用「直接删代码」：删了常常崩成 ReferenceError，红得不明不白；换成「另一种看似合理的实现」
 * 才贴近二开里真会写出来的缺陷，也才能证明断言落在**行为**上而不是落在「代码还在不在」上。
 */
const MUTATIONS = [
  {
    name: 'drop-now',
    desc: "删掉 'now' 那段（= 三态只做了 group/never，now 落回不唤醒）",
    apply: (src) => {
      const start = src.indexOf("  const closingNow = closing.filter((d) => d.wake === 'now')")
      if (start < 0) {
        console.error("反证注入失败：找不到 closingNow 那段")
        process.exit(2)
      }
      const end = src.indexOf('const needsVerdict', start)
      if (end < 0) {
        console.error('反证注入失败：找不到 needsVerdict（closingNow 段尾）')
        process.exit(2)
      }
      return src.slice(0, start) + src.slice(end)
    },
    expect: ['1a', '1b', '7a', '7c', '9b', '10a']
  },
  {
    name: 'groups-legacy-bool',
    desc: "groups 仍按旧布尔收（`d.reportToMe`）= 三态没接进汇总判定",
    apply: (src) =>
      mustReplace(
        src,
        "const groups = new Set(closing.filter((d) => d.wake === 'group').map((d) => d.group))",
        'const groups = new Set(closing.filter((d) => d.reportToMe).map((d) => d.group))',
        "groups 只收 'group'"
      ),
    expect: ['1c', '2b', '2c', '2d', '4b', '4c', '7b', '7c']
  },
  {
    name: 'needsverdict-always',
    desc: 'needsVerdict 恒 true（deferred 交差也带 report → 还没齐就出合并判断卡）',
    apply: (src) => mustReplace(src, 'const needsVerdict = wake && !deferred', 'const needsVerdict = true', 'needsVerdict 判定'),
    expect: ['2b', '4b', '7b', '7c']
  },
  {
    name: 'needsverdict-drop-deferred',
    desc: 'needsVerdict 只看 wake（丢掉 `&& !deferred`：同组还在做也出合并卡）',
    apply: (src) => mustReplace(src, 'const needsVerdict = wake && !deferred', 'const needsVerdict = wake', 'needsVerdict 判定'),
    expect: ['7c']
  },
  {
    name: 'parse-ignore-legacy',
    desc: 'parseWake 不再回落旧参数（`report_to_me` 失效，老调用方全部降成 never）',
    apply: (src) =>
      mustReplace(src, "return a.report_to_me === true ? 'group' : 'never'", "return 'never'", 'parseWake 的旧参数回落'),
    expect: ['4a', '4b', '4c', '6a']
  },
  {
    name: 'gate-wake-only',
    desc: '交付闸门只看 wake（`if (!wake)`）：deferred 的交差也被当普通汇报发出去',
    apply: (src) => mustReplace(src, 'if (!wake && !deferred) {', 'if (!wake) {', '交付闸门 !wake && !deferred'),
    expect: ['2b', '4b', '7b']
  },
  {
    name: 'groups-include-never',
    desc: "groups 收 `d.wake !== 'now'`（把 never 也当成要汇总 → never 也会唤醒）",
    apply: (src) =>
      mustReplace(
        src,
        "const groups = new Set(closing.filter((d) => d.wake === 'group').map((d) => d.group))",
        "const groups = new Set(closing.filter((d) => d.wake !== 'now').map((d) => d.group))",
        "groups 只收 'group'"
      ),
    expect: ['3a', '3b', '5c']
  },
  {
    name: 'parse-default-group',
    desc: "parseWake 的缺省档写成 'group'（默认不再是不唤醒）",
    apply: (src) => mustReplace(src, "return a.report_to_me === true ? 'group' : 'never'", "return a.report_to_me === true ? 'group' : 'group'", 'parseWake 的旧参数回落'),
    expect: ['5a', '5b', '5c', '6b']
  },
  {
    name: 'write-path-legacy-bool',
    desc: '写路径改回布尔 `reportToMe`（落盘记录不带 wake → planConclusion 静默当 never）',
    apply: (src) =>
      mustReplace(
        src,
        'const open: OpenTask = { toolUseId, wake, group, task: title }',
        'const open: OpenTask = { toolUseId, reportToMe: wake !== \'never\', group, task: title }',
        'sendToMember 写 OpenTask 的那行（只写 wake）'
      ),
    expect: ['11b']
  },
  {
    name: 'write-path-comment-mention',
    desc: '函数体里加一行提到 reportToMe 的注释（**必须保持全绿**：证明「先剥注释」是这条判据的必要条件）',
    apply: (src) =>
      mustReplace(
        src,
        'const open: OpenTask = { toolUseId, wake, group, task: title }',
        '// 旧字段 reportToMe 已废，不要再写它\n  const open: OpenTask = { toolUseId, wake, group, task: title }',
        'sendToMember 写 OpenTask 的那行（只写 wake）'
      ),
    expect: []
  },
  {
    name: 'opentask-ignore-legacy',
    desc: 'openTaskWake 不再认旧布尔（旧会话落盘的派发全部降成 never）',
    apply: (src) => mustReplace(src, "return o.reportToMe === true ? 'group' : 'never'", "return 'never'", 'openTaskWake 的旧盘归一'),
    expect: ['8a']
  },
  {
    name: 'now-keep-waiting',
    desc: 'now 唤醒后不清 memberGroupsWaiting（留下欠唤醒）',
    apply: (src) => mustReplace(src, 'for (const g of nowGroups) memberGroupsWaiting.delete(g)', '', 'now 唤醒后清等唤醒'),
    expect: ['10a']
  },
  {
    name: 'now-respect-stopped',
    desc: 'now 无条件尊重 stopped（同组在等唤醒时也不唤醒）',
    apply: (src) =>
      mustReplace(
        src,
        'if (status !== \'stopped\' || [...nowGroups].some((g) => memberGroupsWaiting.has(g))) {',
        "if (status !== 'stopped') {",
        "now 的 stopped 判定"
      ),
    expect: ['9b']
  }
]

/* --------------------------------------------------------------------------
 * 4. 跑
 * ------------------------------------------------------------------------ */

let pass = 0
const fails = []
const ok = (label, detail) => {
  pass++
  console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
}
const bad = (label, detail) => {
  fails.push(label)
  console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
}
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail))

async function main() {
  const md5Before = md5(SRC)
  const raw = fs.readFileSync(SRC, 'utf8')
  const base = instrument(raw)
  const reverseArg = process.argv.find((a) => a.startsWith('--reverse'))

  if (!reverseArg) {
    const m = await buildBundle(base, 'base')
    const results = evaluate(m, base)
    for (const r of results) check(r.cond, `${r.id} ${r.label}`, r.detail)
    if (md5Before !== md5(SRC)) {
      bad('产品文件未被改动', `md5 变了：${md5Before} → ${md5(SRC)}`)
    } else {
      ok('产品文件未被改动（插桩只改副本）', md5Before.slice(0, 8))
    }
    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (fails.length) {
      console.log('红的：' + fails.join(' | '))
      process.exitCode = 1
    }
    return
  }

  const only = reverseArg.includes('=') ? reverseArg.split('=')[1] : 'all'
  const picked = only === 'all' ? MUTATIONS : MUTATIONS.filter((x) => x.name === only)
  if (!picked.length) {
    console.error(`没有名为 ${only} 的反证，可选：all、${MUTATIONS.map((x) => x.name).join('、')}`)
    process.exit(2)
  }
  console.log('== 反向验证：逐个注入错误实现，核对变红的断言 ==\n')
  let badCount = 0
  for (const mut of picked) {
    const mutated = mut.apply(base)
    const m = await buildBundle(mutated, mut.name)
    const results = evaluate(m, mutated)
    const red = results.filter((r) => !r.cond).map((r) => r.id)
    const missing = mut.expect.filter((id) => !red.includes(id))
    const extra = red.filter((id) => !mut.expect.includes(id))
    /*
     * `expect: []` 的反证表示「这一处**必须保持全绿**」（目前只有 `write-path-comment-mention`：
     * 函数体里加一行提到 reportToMe 的注释，判据不许因此变红）。对它来说，只要红了一条就算不成立。
     */
    const confirmed = missing.length === 0 && (mut.expect.length > 0 || red.length === 0)
    console.log(`  ${confirmed ? '成立' : '不成立'} --reverse=${mut.name}：${mut.desc}`)
    console.log(`    应红：${mut.expect.join(',')}`)
    console.log(`    实红：${red.join(',') || (mut.expect.length ? '（一条都没红——断言没落在这段代码上！）' : '无（本条要求保持全绿）')}`)
    if (missing.length) console.log(`    该红没红：${missing.join(',')}  ← 这条行为没有被判据守住`)
    if (extra.length) console.log(`    额外红了：${extra.join(',')}  ← 期望清单要补上（别当噪音忽略）`)
    if (!confirmed) badCount += 1
  }
  if (md5Before !== md5(SRC)) {
    console.error(`产品文件被改动了！${md5Before} → ${md5(SRC)}`)
    process.exit(2)
  }
  console.log(`\n反证结论：${badCount ? `不成立 ${badCount}/${picked.length}` : `全部成立 ${picked.length}/${picked.length}`}`)
  process.exit(badCount ? 1 : 0)
}

main().catch((e) => {
  console.error(String((e && e.message) || e).slice(0, 1200))
  process.exit(2)
})
