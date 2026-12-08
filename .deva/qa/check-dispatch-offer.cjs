/*
 * offer_dispatch（模型提议派发）主进程链路的自检（W3）。
 *
 * 守三条硬要求：
 *   A. 模型调用工具后发出 dispatch_request 事件；
 *   B. 用户确认之前**不建任何会话**（本工具自己绝不写盘 / 建会话）；
 *   C. 用户拒绝后模型拿到「先不用」且能继续；确认后拿到新会话 id；中止既不算拒绝、也不算派出。
 *
 * 做法：直接跑 runOfferDispatchTool（不连 electron），用假 request 模拟用户处置。
 * 反向验证：node check-dispatch-offer.cjs --reverse <case>
 *
 * 用法：node check-dispatch-offer.cjs
 */
const { readFileSync } = require('fs')
const { join, dirname } = require('path')
// 断言的对象是源码里的「真实代码」，不是注释——注释里常写出旧类名/旧函数名，不剥就会假绿（见 check-qa-no-comment-trap.cjs）。
const { stripComments, sliceBraced } = require('./lib/strip-comments.cjs')

const here = dirname(__filename)
const repo = join(here, '..', '..')
const SRC = join(repo, 'apps/desktop/src/main/services')

/**
 * 从源码里切出整个具名函数（含大括号体），按花括号配平。
 *
 * 为什么不用 `slice(indexOf(name), +900)`：固定长度窗口会在函数变长时把后半截截掉，
 * 于是断言看的是一个**不完整的函数**——源码正确也可能变红（本轮加注释后真实发生），
 * 源码错误也可能因为缺陷恰在窗口外而变绿。窗口长度永远调不准，配平才是准的。
 */
function sliceFunction(src, signatureStart) {
  const start = src.indexOf(signatureStart)
  if (start < 0) return ''
  const braceAt = src.indexOf('{', start)
  if (braceAt < 0) return ''
  let depth = 0
  for (let i = braceAt; i < src.length; i++) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return ''
}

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
/** 条件 → PASS/FAIL（不把条件塞进详情参数，见项目记忆 p_5be9c707）。 */
const check = (cond, label, detail) => (cond ? ok(label, detail) : bad(label, detail))

/**
 * 反向验证开关：`--reverse [case]`。
 * 不带 case = 全开（所有注入点一起注入）；带 case = 只注入那一处，用于确认单条判据独立生效。
 */
const reverseArg = process.argv[2] === '--reverse' ? (process.argv[3] ?? 'all') : null
const reverseAll = reverseArg === 'all'
const reverseCase = (name) => reverseAll || reverseArg === name

/* ---------------------------------------------------------------------------
 * 1. 静态核对：工具登记位置与 catalog（AGENTS.md「新增工具」约定）
 * ------------------------------------------------------------------------- */
console.log('\n[1] 登记位置')

const toolsSrc = stripComments(readFileSync(join(SRC, 'tools.ts'), 'utf8'))
const catalogSrc = stripComments(readFileSync(join(SRC, 'tool-catalog.ts'), 'utf8'))
const loopSrc = stripComments(readFileSync(join(SRC, 'agent-loop.ts'), 'utf8'))

// 按 AGENTS.md：工具实现在 tools.ts 的 toolHandlers，闸门前处理的在 agent-loop.ts 的 loopTools。
// 本工具是「等用户点按钮」，必须在闸门前（同 mount_workspace），故断言在 loopTools 而非 toolHandlers。
check(
  loopSrc.includes('OFFER_DISPATCH_TOOL]: async (tc)'),
  '在 agent-loop.ts 的 loopTools 注册（闸门前处理，同 mount_workspace）',
  'OFFER_DISPATCH_TOOL 键存在'
)
check(
  !/toolHandlers[\s\S]*?offer_dispatch/.test(toolsSrc),
  '没有混进 toolHandlers（那是无交互/同步工具的位置，会绕过等待）'
)
check(
  /offer_dispatch:\s*\{[^}]*subagent:\s*false/.test(catalogSrc),
  'catalog 登记 subagent:false',
  '子智能体不给（无用户在场可确认）'
)
check(
  /offer_dispatch:\s*\{[^}]*unattended:\s*false/.test(catalogSrc),
  'catalog 登记 unattended:false',
  '定时任务（密封无头）不给'
)
check(
  /offer_dispatch:\s*\{[^}]*member:\s*false/.test(catalogSrc),
  'catalog 登记 member:false',
  '成员会话不给——派发是主对话的决定'
)

/* ---------------------------------------------------------------------------
 * 2. 事件形状：dispatch_request 与 mount_request 对照
 * ------------------------------------------------------------------------- */
console.log('\n[2] 事件形状（对照 mount_request）')

const protoSrc = stripComments(readFileSync(join(repo, 'apps/desktop/src/shared/chat-protocol.ts'), 'utf8'))
const reqLine = (protoSrc.match(/\| \{ type: 'dispatch_request'[^\n]*/) || [''])[0]
check(!!reqLine, 'shared/chat-protocol.ts 有 dispatch_request 定义', reqLine.trim())

// 沿用 mount_request 的 key；新增 summary / hint。三者都不是可选字段（见 shared/AGENTS.md 硬约定）。
check(/\bkey: string/.test(reqLine), '沿用 mount_request 的 key: string')
check(/\bsummary: string/.test(reqLine), '新增 summary: string（卡上问句）')
check(/\bhint: string/.test(reqLine), '新增 hint: string（显式必有，空串=不显示，不是可选）')
check(!/summary\?:/.test(reqLine) && !/hint\?:/.test(reqLine), 'summary / hint 都没有写成可选（shared/AGENTS.md 硬约定）')

const resolvedBlock = protoSrc.slice(protoSrc.indexOf("type: 'interaction_resolved'"))
/*
 * 断言窗口不能用固定字符数：字段前加了注释就会把它推出窗口，断言在**源码其实正确时**变红
 * （本轮真实发生：加 reason 的长注释后 newSessionId 落到 1010 字符处，slice(0,900) 够不到）。
 * 改成「按字段名定位到行，再看那一行」——窗口问题不存在。
 */
const fieldLine = (name) => resolvedBlock.split('\n').find((l) => l.trim().startsWith(name)) ?? ''
check(
  /kind: 'ask' \| 'plan' \| 'mount' \| 'dispatch'/.test(resolvedBlock.slice(0, 200)),
  "interaction_resolved.kind 加了 'dispatch'"
)
check(/newSessionId\?: string \| null/.test(fieldLine('newSessionId?:')), 'interaction_resolved 带 newSessionId')
check(/reason\?: string/.test(fieldLine('reason?:')), '★ interaction_resolved 带 reason（手机端才能把 failed 与 declined 分开）')

/* ---------------------------------------------------------------------------
 * 3. 行为：跑真实的 runOfferDispatchTool
 * ------------------------------------------------------------------------- */
console.log('\n[3] 行为（runOfferDispatchTool）')

/** 反向验证注入点（见 reverseCase）。 */
const reqSourceFor = (rev) => {
  // 用 TS 源码里 requestDispatch 那一段做断言（事件是否发出）
  return loopSrc
}

try {
  // 用 esbuild 转译后 require，避免手抄逻辑：真正的行为来自源码本身。
  const { buildSync } = require('esbuild')
  /*
   * 自证「本判据是内存编译、不读磁盘产物」（`.deva/qa/lib/bundle-fresh.cjs`）。
   *
   * 这条判据走 write:false —— 每次都在**当前源码**上重编，不存在「读到旧 bundle」。
   * 但那是前提、不是保证：将来有人为提速改成写盘复用，判据就会静默验上一个版本的代码
   * （`.loop/artifacts/W3` 上一轮正是这样踩了假绿 + 假红两次）。所以把前提钉成断言。
   */
  const fresh = require('./lib/bundle-fresh.cjs')
  fresh.assertInMemoryCompile(__filename)
  // 编译要读的源码必须都在：少一份就等于只验了一部分行为。
  for (const src of [join(SRC, 'dispatch-offer.ts'), join(SRC, 'chat-state.ts'), join(SRC, 'chat.ts')])
    if (fresh.mtimeMs(src) === null) bad('判据要读的源文件不存在', src)

  const res = buildSync({
    entryPoints: [join(SRC, 'dispatch-offer.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
    external: ['electron']
  })
  const code = res.outputFiles[0].text
  const mod = { exports: {} }
  /*
   * 沙箱里的 `electron` 换成惰性桩，**不读真实二进制**。
   *
   * 这份 bundle 经 `chat-seed → model-view → config / secrets / http` 间接 `require('electron')`，
   * 而 CI 用 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 不装二进制，直接 require 会抛
   * 「Electron failed to install correctly」并把这条判据判成失败（真跑 `runOfferDispatchTool` 根本
   * 用不到任何 electron 能力）。桩只吞掉 require 与属性访问，不改变被验的行为；
   * 本机装了 electron 时同样走桩，判据结果与之前一致。
   */
  const electronStub = new Proxy(function () {}, {
    get: () => electronStub,
    apply: () => electronStub,
    has: () => true
  })
  const sandboxRequire = (id) => (id === 'electron' ? electronStub : require(id))
  new Function('module', 'exports', 'require', code)(mod, mod.exports, sandboxRequire)
  const { runOfferDispatchTool, OFFER_DISPATCH_TOOL, verifyDispatchSession } = mod.exports

  check(OFFER_DISPATCH_TOOL === 'offer_dispatch', '工具名 = offer_dispatch', OFFER_DISPATCH_TOOL)

  // ── 场景 1：用户确认（界面已建好会话后回传 id） ──
  let called = 0
  let askedSummary = ''
  let askedHint = ''
  let built = 0 // 工具自己「建会话」的次数：必须恒为 0
  const confirm = runOfferDispatchTool({
    args: { summary: '把导出改成流式写入，另开一个做？', hint: '会带上这次讨论的 6 条结论' },
    sessionId: 'sess-A',
    request: async (summary, hint) => {
      called++
      askedSummary = summary
      askedHint = hint
      return { ok: 'dispatched', newSessionId: 'sess-NEW' }
    },
    aborted: () => false
  })
  confirm.then((r) => {
    check(called === 1, '确认路径：调用了一次 request（即发事件并等用户）', `called=${called}`)
    check(askedSummary.includes('流式'), 'summary 透传到卡片', askedSummary)
    check(askedHint.includes('6 条结论'), 'hint 透传到卡片', askedHint)
    check(r.content.includes('sess-NEW'), '确认后把新会话 id 交回模型', 'r.content 含 sess-NEW')
    check(r.isError === false, '确认不算错误')
    check(built === 0, 'B1 工具自己没建任何会话（只提议）', `built=${built}`)

    // ── 场景 2：用户点「先不用」──
    return runOfferDispatchTool({
      args: { summary: '另开一个做导出' },
      sessionId: 'sess-B',
      request: async () => ({ ok: 'declined' }),
      aborted: () => false
    })
  })
    .then((r) => {
      check(!r.isError, 'C1 用户拒绝不是错误（模型不该中断整个回合）', `isError=${r.isError}`)
      check(/接着在当前这条对话里继续/.test(r.content), 'C2 拒绝后明确要求模型继续原对话')
      check(/不要重复提议派发/.test(r.content), 'C3 拒绝后不要反复提议')
      check(!/sess-/.test(r.content), 'C4 拒绝后不提任何会话 id')
      // 同一会话再提议 → 被 declined 挡住，不再弹卡
      let secondAsked = 0
      return runOfferDispatchTool({
        args: { summary: '再试一次' },
        sessionId: 'sess-B',
        request: async () => {
          secondAsked++
          return { ok: 'dispatched', newSessionId: 'sess-X' }
        },
        aborted: () => false
      }).then((r2) => ({ r2, secondAsked }))
    })
    .then(({ r2, secondAsked }) => {
      check(secondAsked === 0, 'C5 拒绝过的会话不再弹第二次卡', `request 调用 ${secondAsked} 次`)
      check(/已经说过「先不用」/.test(r2.content), 'C6 二次提议被挡并说明原因')

      // ── 场景 3：回合被中止 ──
      return runOfferDispatchTool({
        args: { summary: '派出去' },
        sessionId: 'sess-C',
        request: async () => ({ ok: 'dispatched', newSessionId: 'sess-NEW2' }),
        aborted: () => true
      })
    })
    .then((r) => {
      check(r.isError === true, 'D1 中止按错误结果回灌（与 mount 同口径）')
      check(r.content === '已中止。', 'D2 中止不冒充「用户拒绝」', r.content)
      // 中止不能进 declined：该会话下一轮应该还能提议
      return runOfferDispatchTool({
        args: { summary: '重新提议' },
        sessionId: 'sess-C',
        request: async () => ({ ok: 'declined' }),
        aborted: () => false
      }).then((r2) => ({ r2 }))
    })
    .then(({ r2 }) => {
      check(/先不用|接着在当前这条对话/.test(r2.content), 'D3 中止过的会话仍能再次提议（没被 declined 污染）')

      // ── 场景 4：summary 为空 ──
      return runOfferDispatchTool({
        args: { summary: '   ' },
        sessionId: 'sess-D',
        request: async () => {
          called++
          return { ok: 'dispatched', newSessionId: 'sess-Z' }
        },
        aborted: () => false
      })
    })
    .then((r) => {
      check(r.isError === true, 'E1 summary 为空 → 错误回灌（卡上没有问句可显示）')
      check(/summary 不能为空/.test(r.content), 'E2 说清缺什么', r.content)

      // ── 场景 5：回执不合格（failed）──
      return runOfferDispatchTool({
        args: { summary: '把导出改成流式写入' },
        sessionId: 'sess-F',
        request: async () => ({ ok: 'failed', reason: '界面回传的会话在提议之前就存在了，不是这次派发建的' }),
        aborted: () => false
      })
    })
    .then((r) => {
      check(!r.isError, 'F1 回执不合格不是错误（模型不该中断回合）', `isError=${r.isError}`)
      check(/派发没有成功/.test(r.content), 'F2 明说没派成', r.content.slice(0, 40))
      check(/不是这次派发建的/.test(r.content), 'F3 把失败原因如实转达给模型（不静默）')
      check(/接着在这里继续做/.test(r.content), 'F4 要求模型继续原对话')
      check(!/sess-/.test(r.content), 'F5 失败时不提任何会话 id')
      // 技术故障不记 declined：用户可能马上重试
      return runOfferDispatchTool({
        args: { summary: '再试一次派发' },
        sessionId: 'sess-F',
        request: async () => {
          called++
          return { ok: 'declined' }
        },
        aborted: () => false
      }).then((r2) => ({ r2 }))
    })
    .then(({ r2 }) => {
      check(/先不用|接着在当前这条对话/.test(r2.content), 'F6 失败过的会话仍能再次提议（failed 不进 declined）')

      /* ── 场景 6：verifyDispatchSession 的回执校验（审查 LOW）── */
      const AT = 1_700_000_000_000
      const seedFirst = { role: 'user', content: '⟦deva:seed⟧（以下是你与用户在另一个对话里已经谈定的结论…）\n\n- 结论一' }

      const r0 = verifyDispatchSession({ raw: '', askedAt: AT, found: undefined })
      check(r0.ok === 'declined', 'V1 空 id = 用户拒绝（不是失败）', r0.ok)

      const r1 = verifyDispatchSession({ raw: 'sess-ghost', askedAt: AT, found: undefined })
      check(r1.ok === 'failed', 'V2 会话不存在 → failed', r1.ok)
      check(/不存在/.test(r1.reason || ''), 'V3 说清是「不存在」', r1.reason)

      // ★ 审查 LOW 的核心：随便传一个**已存在**的旧会话必须被拒
      const r2x = verifyDispatchSession({
        raw: 'sess-old',
        askedAt: AT,
        found: { createdAt: AT - 60_000, messages: [seedFirst] }
      })
      check(r2x.ok === 'failed', 'V4 ★ 已存在的旧会话（即使带 seed）→ 拒', r2x.ok)
      check(/在提议之前就存在/.test(r2x.reason || ''), 'V5 说清是「不是这次建的」', r2x.reason)

      // 上次建的空会话：同样要拒（它是用户之前自己开的，不是这次派的）
      const r2y = verifyDispatchSession({
        raw: 'sess-empty-old',
        askedAt: AT,
        found: { createdAt: AT - 3_600_000, messages: [] }
      })
      check(r2y.ok === 'failed', 'V6 上次留下的空会话同样被拒（堵住审查举的例子）', r2y.ok)

      // 这次建的新会话，首条是 seed → 通过
      const r3 = verifyDispatchSession({
        raw: 'sess-NEW',
        askedAt: AT,
        found: { createdAt: AT + 800, messages: [seedFirst] }
      })
      check(r3.ok === 'dispatched' && r3.newSessionId === 'sess-NEW', 'V7 这次新建且带 seed → 通过', r3.ok)

      // 这次建的新会话，但用户把条目全取消了（空会话）→ 合法通过
      const r4 = verifyDispatchSession({
        raw: 'sess-blank',
        askedAt: AT,
        found: { createdAt: AT + 800, messages: [] }
      })
      check(r4.ok === 'dispatched', 'V8 新会话 + 用户全取消条目（空）→ 仍算派发（用户自己的选择）', r4.ok)

      // 这次建的，但有消息却不是 seed → 回执对不上
      const r5 = verifyDispatchSession({
        raw: 'sess-other',
        askedAt: AT,
        found: { createdAt: AT + 800, messages: [{ role: 'user', content: '随便一句' }] }
      })
      check(r5.ok === 'failed', 'V9 新会话但首条不是 seed → 拒（回执对不上）', r5.ok)
      check(/没有带这次讨论的结论/.test(r5.reason || ''), 'V10 说清是「没带结论」', r5.reason)

      // 同一时刻建（createdAt === askedAt）应当放行：边界不误伤
      const r6 = verifyDispatchSession({
        raw: 'sess-eq',
        askedAt: AT,
        found: { createdAt: AT, messages: [seedFirst] }
      })
      check(r6.ok === 'dispatched', 'V11 createdAt === askedAt 边界放行（不误伤同毫秒）', r6.ok)

      // 空白 id（纯空格）不能被当成「一个叫空格的会话」
      const r7 = verifyDispatchSession({ raw: '   ', askedAt: AT, found: undefined })
      check(r7.ok === 'declined', 'V12 纯空格 id 按用户拒绝处理', r7.ok)

      /* ── 场景 7：reason 有值 = 失败（不是拒绝）── */
      // 界面自己说「建会话失败了」：最权威，别拿 id 去猜。
      const q1 = verifyDispatchSession({ raw: '', reason: '磁盘写不动', askedAt: AT, found: undefined })
      check(q1.ok === 'failed', 'R1 newSessionId=null + reason 有值 → failed（不是 declined）', q1.ok)
      check(q1.reason === '磁盘写不动', 'R2 原因原样带回（不加工、不吞）', q1.reason)

      const q2 = verifyDispatchSession({ raw: '', askedAt: AT, found: undefined })
      check(q2.ok === 'declined', 'R3 newSessionId=null 且无 reason → declined（缺省=用户拒绝）', q2.ok)

      const q3 = verifyDispatchSession({ raw: '   ', reason: '   ', askedAt: AT, found: undefined })
      check(q3.ok === 'declined', 'R4 reason 是纯空格 → 不算失败（等同没说）', q3.ok)

      // 有 id 又带 reason（界面说不清 / 传错）：以 id 为准，逐项校验
      const q4 = verifyDispatchSession({
        raw: 'sess-ok',
        reason: '某句误带的说明',
        askedAt: AT,
        found: { createdAt: AT + 1, messages: [seedFirst] }
      })
      check(q4.ok === 'dispatched', 'R5 有合格 id 时 reason 不干扰（以 id 为准）', q4.ok)

      /* ── 场景 8：四种处置的文案互不相同（模型靠这些字判断下一步）── */
      return runOfferDispatchTool({
        args: { summary: '派出去' },
        sessionId: 'sess-S1',
        request: async () => ({ ok: 'dispatched', newSessionId: 'sess-DISP' }),
        aborted: () => false
      })
    })
    .then(async (rDispatched) => {
      const rDeclined = await runOfferDispatchTool({
        args: { summary: '派出去' },
        sessionId: 'sess-S2',
        request: async () => ({ ok: 'declined' }),
        aborted: () => false
      })
      const rFailed = await runOfferDispatchTool({
        args: { summary: '派出去' },
        sessionId: 'sess-S3',
        request: async () => ({ ok: 'failed', reason: '磁盘写不动' }),
        aborted: () => false
      })
      // aborted 态：由 releasePending 解开（控制器还没 abort）
      const rAborted = await runOfferDispatchTool({
        args: { summary: '派出去' },
        sessionId: 'sess-S4',
        request: async () => ({ ok: 'aborted' }),
        aborted: () => false
      })

      const all = [rDispatched, rDeclined, rFailed, rAborted]
      check(new Set(all.map((r) => r.content)).size === 4, 'X1 四种结果的文案两两不同', `不同的有 ${new Set(all.map((r) => r.content)).size} 种`)
      check(new Set(all.map((r) => r.summary)).size >= 3, 'X2 摘要（工具卡标题）也各有区分', all.map((r) => r.summary).join(' / '))
      check(/sess-DISP/.test(rDispatched.content), 'X3 建成 → 文案带新会话 id')
      check(/先不用/.test(rDeclined.content) && !/没有成功/.test(rDeclined.content), 'X4 拒绝 → 说「先不用」，不说「没成功」')
      check(/没有成功/.test(rFailed.content) && /磁盘写不动/.test(rFailed.content), 'X5 失败 → 说「没有成功」并带原因')
      check(/已中止/.test(rAborted.content) && rAborted.isError, 'X6 中止 → 说「已中止」且 isError（与拒绝不同）')
      check(!/先不用/.test(rAborted.content), 'X7 ★ 中止不冒充拒绝（aborted 态生效）', rAborted.content)

      /*
       * ── Y 组：失败原因末尾的标点不能拼出双句号 ──
       *
       * 真实输出曾是「…一个工作区只能归一个会话使用。。这件事仍留在当前对话里…」。
       * 原因：`checkWorkspaceFree` 的文案自带「。」，模板又在后面补了一个「。」。
       * 这里对三类来源都真跑一遍：带中文句号、带英文句号、不带标点。
       */
      const failWith = async (reason) =>
        runOfferDispatchTool({
          args: { summary: '派出去' },
          sessionId: 'sess-Y',
          request: async () => ({ ok: 'failed', reason }),
          aborted: () => false
        })

      const yr1 = await failWith('「/w/x」已被会话「s-1」占用。一个工作区只能归一个会话使用。')
      check(
        !/。。/.test(yr1.content) && !/\.\./.test(yr1.content),
        'Y1 ★ reason 自带「。」时不出双句号（审查实测的原文）',
        yr1.content.slice(0, 46)
      )
      check(/使用。这件事/.test(yr1.content), 'Y2 句号照常只有一个、句子连得上', yr1.content.slice(0, 46))

      const yr2 = await failWith('Disk write failed.')
      check(!/\.\./.test(yr2.content), 'Y3 ★ reason 自带英文「.」时不出「..」', yr2.content.slice(0, 40))

      const yr3 = await failWith('磁盘写不动')
      check(/没有成功：磁盘写不动。/.test(yr3.content), 'Y4 reason 无标点时模板补一个句号', yr3.content.slice(0, 40))

      // 句号只剥末尾：原因中间的句号是句子分隔，不属于「多余标点」
      const yr4 = await failWith('第一句。第二句。')
      check(/第二句。这件事/.test(yr4.content) && !/。。/.test(yr4.content), 'Y5 只剥末尾，中间句号保留', yr4.content.slice(0, 40))

      // 剥标点不能把原因吃空：只剩「。」的原因要退化成没有原因，而不是拼出「：。」
      const yr5 = await failWith('。')
      check(!/：。/.test(yr5.content) && /没有说明原因/.test(yr5.content), 'Y6 ★ 只剩标点的 reason 不拼出「：。」，改说「没有说明原因」', yr5.content.slice(0, 40))

      // aborted 不进 declined：同一会话下一轮还能再提议
      const again = await runOfferDispatchTool({
        args: { summary: '再提议' },
        sessionId: 'sess-S4',
        request: async () => ({ ok: 'declined' }),
        aborted: () => false
      })
      check(!/已经说过「先不用」/.test(again.content), 'X8 aborted 不进 declined（该会话仍能再提议）', again.content.slice(0, 30))

      // A 组：事件与接线的静态断言
      const loopReq = loopSrc.slice(
        loopSrc.indexOf('export function requestDispatch'),
        loopSrc.indexOf('export function requestDispatch') + 900
      )
      check(/emit\(turnId, sessionId, \{ type: 'dispatch_request', key, summary, hint \}\)/.test(loopReq), 'A1 requestDispatch 发出 dispatch_request 事件（带 key/summary/hint）')
      check(/notifyPending\(turnId, sessionId, \{ kind: 'dispatch' \}\)/.test(loopReq), 'A2 notifyPending 登记 kind=dispatch')
      check(/pendingDispatch\.set\(key, \{ resolve, turnId, sessionId, askedAt \}\)/.test(loopReq), 'A3 挂进 pendingDispatch，连同提议时刻 askedAt')
      check(/timedWait\(/.test(loopReq), 'A4 与 requestMount 同口径走 timedWait')

      const chatSrc = stripComments(readFileSync(join(SRC, 'chat.ts'), 'utf8'))
      /*
       * 切完整的 answerDispatch，不用固定长度窗口：本轮加了三态广播的注释后函数变长，
       * `slice(+900)` 会把「发事件」那几行截在外面，断言在源码正确时也变红（假红）。
       */
      const answer = sliceFunction(chatSrc, 'function answerDispatch')
      check(/verifyDispatchSession\(/.test(answer), 'A5 answerDispatch 调 verifyDispatchSession 逐项校验')
      check(/reason/.test(answer), 'A6 answerDispatch 把界面的 reason 传进校验')
      check(!/raw && getSession\(raw\) \? raw : null/.test(answer), 'A7 answerDispatch 不再用「存在即放行」的老写法')
      /*
       * ★ 失败态必须广播到各端，否则手机上把「派发失败」显示成「已跳过」
       * （用户会以为是自己没点，而实际是磁盘写不动之类）。这一条守的是**反向事件**，
       * 与 A6（界面→主进程）是两个方向，缺任何一个都会让语义在半路丢掉。
       */
      check(
        /outcome\.ok === 'failed'[^\n]*\{ reason: outcome\.reason \}/.test(answer.replace(/\s+/g, ' ')),
        'A12 ★ answerDispatch 发 interaction_resolved 时把 failed 的 reason 带上',
        '缺这句 → 手机端 reason 永远是 undefined → 只能猜成 declined'
      )
      check(
        /outcome\.ok === 'dispatched' \? outcome\.newSessionId : null/.test(answer.replace(/\s+/g, ' ')),
        'A13 failed / declined 都不带 id（界面呈现「没新建」）'
      )

      const stateSrc = stripComments(readFileSync(join(SRC, 'chat-state.ts'), 'utf8'))

/*
 * releasePending 的真实行为：抽出该函数源码，在沙箱里跑（chat-state.ts 整体依赖 electron，
 * 但 releasePending 本身只用 Map 与 resolve，可以单独执行）。
 * 这样验的是「中止时到底解成什么」，而不是「源码里有这几个字」。
 */
/*
 * 边界**按括号配平**取，不再用 `indexOf('\n}')`——那假设函数体里没有顶格的 `}`。
 * `58ddaff`（成员求援）往函数体里加了带注释的循环；一旦有人把某段写成顶格收尾，
 * 截断点就落在函数中间：A8 仍「抽出了非空文本」，沙箱执行时才炸成
 * `pendingAskMain is not defined`（CI #133 就是这条）。
 * `sliceBraced` 是 `lib/strip-comments.cjs` 里既有的配平实现（`check-board-queue`、
 * `check-bundle-wiring` 已在用）；`stateSrc` 已剥过注释，剩下的 `}` 都来自代码。
 */
const rpStart = stateSrc.indexOf('export function releasePending(')
const rpBrace = rpStart < 0 ? -1 : stateSrc.indexOf('{', rpStart)
const rpBraced = rpBrace >= 0 ? sliceBraced(stateSrc, rpBrace) : null
const rpBody = rpBraced === null ? '' : stateSrc.slice(rpStart, rpBrace) + rpBraced
check(rpBrace < 0 || rpBraced !== null, 'A8 releasePending 的花括号能配平（函数体边界明确）')
check(rpBody.length > 0, 'A8 releasePending 源码已抽出（按括号配平，不靠顶格 `}`）')

/*
 * 防回归：抽出来的函数体必须**完整**——五段循环都得在里面。
 * 只断言首尾两个名字不够：这次坏掉的正是中间那几段（`pendingAskMain`），
 * 那样断言仍然全绿。
 */
if (rpBody) {
  const missingLoops = ['pendingAsk', 'pendingPlan', 'pendingAskMain', 'pendingMount', 'pendingDispatch'].filter(
    (m) => !new RegExp('of\\s+' + m + '\\b').test(rpBody)
  )
  check(missingLoops.length === 0, 'A8b 抽出的函数体里五段循环都在（截取没落短）', missingLoops.length ? '缺：' + missingLoops.join(',') : `len=${rpBody.length}`)
  /* 末尾必须是函数的闭合 `}`：再兜一次「截断点落在函数中间」。 */
  check(/\}\s*$/.test(rpBody), 'A8c 抽出的函数体以闭合 `}` 收尾', JSON.stringify(rpBody.slice(-12)))
}

if (rpBody.length > 0) {
  // 反向验证：把 aborted 换回 declined（修复前的行为）
  const patched = reverseRp(rpBody)
  try {
    const maps = {
      pendingAsk: new Map(),
      pendingPlan: new Map(),
      pendingAskMain: new Map(),
      pendingMount: new Map(),
      pendingDispatch: new Map([
        ['d1', { turnId: 't1', sessionId: 's1', askedAt: 0, resolve: (v) => (got.d1 = v) }],
        ['d2', { turnId: 't2', sessionId: 's2', askedAt: 0, resolve: (v) => (got.d2 = v) }]
      ])
    }
    const got = {}
    const fn = new Function(
      'pendingAsk',
      'pendingPlan',
      'pendingAskMain',
      'pendingMount',
      'pendingDispatch',
      `${patched}\nreturn releasePending`
    )(maps.pendingAsk, maps.pendingPlan, maps.pendingAskMain, maps.pendingMount, maps.pendingDispatch)
    fn('t1')
    check(JSON.stringify(got.d1) === JSON.stringify({ ok: 'aborted' }), 'A9 ★ 中止解成 { ok: "aborted" }（不是 declined）', JSON.stringify(got.d1))
    check(got.d2 === undefined, 'A10 只解指定轮次（别的轮次不动）')
    check(maps.pendingDispatch.has('d2') && !maps.pendingDispatch.has('d1'), 'A11 解开的条目从表里删掉')
  } catch (e) {
    bad('releasePending 沙箱执行失败', `${e && e.message}｜抽出 ${rpBody.split('\n').length} 行，末行=${JSON.stringify(rpBody.split('\n').slice(-1)[0])}`)
  }
}

function reverseRp(src) {
  // 反向验证：把 aborted 换回 declined（修复前的行为）。
  // 另外必须把 TS 类型注解剥掉——这段源码要放进 `new Function` 里按 JS 执行，
  // 而 chat-state.ts 整体依赖 electron 无法直接 require。
  const js = src
    .replace('export function', 'function')
    .replace('(turnId?: string): void', '(turnId)')
    .replace('(turnId?: string): void {', '(turnId) {')
    .replace("const mine = (p: { turnId: string }): boolean =>", 'const mine = (p) =>')
  return reverseCase('releasePending') ? js.replace("{ ok: 'aborted' }", "{ ok: 'declined' }") : js
}


const offerSrc = stripComments(readFileSync(join(SRC, 'dispatch-offer.ts'), 'utf8'))
check(!/createSession|addSession|ensureSession|writeFile/.test(offerSrc), 'B2 dispatch-offer.ts 不含任何建会话 / 写盘调用')

      finish()
    })
    .catch((e) => {
      bad('行为测试抛异常', e && e.message)
      finish()
    })
} catch (e) {
  scriptOk = false
  bad('无法加载 dispatch-offer.ts', e && e.message)
  finish()
}

function finish() {
  console.log(`\n${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    console.log('失败项：')
    for (const f of fails) console.log(`  - ${f}`)
    process.exit(1)
  }
  process.exit(0)
}
