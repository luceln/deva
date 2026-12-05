/**
 * 真机验证：W3「派发确认卡与两种入口」在**真实 Electron 运行时**里的行为。
 *
 * ## 为什么还要起真机（.loop/artifacts/W3 的 node 脚本已经覆盖了分支逻辑）
 *
 * node 版 stub 了 `chat-store`（内存表）与 `role-home`（固定默认工作区）。那证明的是
 * `chat.ts` 的分支写法，**证明不了**下面这几件只有真机才暴露的事：
 *   · `personaWorkspace()` 走真实 personas 目录：`focusRoot: undefined` 是否真的读到磁盘上的默认工作区；
 *   · `chat-store.getSession()` 走真实 sessionCache：新建会话后能否读回它的 messages；
 *   · `chat-store.save()` 真的落盘：新会话的首条消息是否真写进了磁盘；
 *   · `checkWorkspaceFree()` 走真实占用表：同一目录二次绑定会被挡住。
 *
 * ## 隔离
 *
 * 与 realmachine-occupancy/main-runner.ts 同一套：`DEVA_HOME` 指向临时根
 * （由 run-real.cjs 在 Electron 起来前设好），真实 `.deva` / `.deva-plus` / `%APPDATA%\@deva` 一个字节不碰。
 */
import { app, ipcMain } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const RESULT = process.env.QA_RESULT as string
const ROOT = process.env.QA_ROOT as string
const lines: string[] = []
let pass = 0
let fail = 0

const out = (s: string) => {
  lines.push(s)
  console.log(s)
}
const ok = (n: string, d?: string) => {
  pass++
  out(`  PASS ${n}${d ? ` :: ${d}` : ''}`)
}
const bad = (n: string, d?: string) => {
  fail++
  out(`  FAIL ${n}${d ? ` :: ${d}` : ''}`)
}
const assert = (n: string, c: boolean, d?: string) => (c ? ok(n, d) : bad(n, d))
const flush = () => {
  fs.writeFileSync(RESULT, lines.join('\n') + `\n\n==RESULT== ${fail === 0 ? 'ALL PASS' : `${fail} FAIL`}（PASS ${pass}）\n`)
}

/** 捕获 chat.ts 注册的 handler，才能在真机上直接调它们 */
const handlers: Record<string, (e: unknown, ...a: unknown[]) => unknown> = {}

async function main(): Promise<void> {
  out(`真机 DEVA_HOME = ${process.env.DEVA_HOME}`)
  out(`临时根 = ${ROOT}`)
  out('')

  const personas = await import('../../../apps/desktop/src/main/services/personas')
  const roleHome = await import('../../../apps/desktop/src/main/services/role-home')
  const seed = await import('../../../apps/desktop/src/main/services/chat-seed')
  const S = await import('../../../apps/desktop/src/main/services/chat-store')
  const chat = await import('../../../apps/desktop/src/main/services/chat')

  // 拦截 ipcMain.handle，把 handler 记下来（chat.ts 的 IPC 层就是被测对象本身）
  const origHandle = ipcMain.handle.bind(ipcMain)
  ;(ipcMain as unknown as { handle: unknown }).handle = (ch: string, fn: unknown) => {
    handlers[ch] = fn as (e: unknown, ...a: unknown[]) => unknown
    return origHandle(ch, fn as never)
  }
  chat.registerChatIpc(() => null)

  /* ── 预备：给角色配一个真实的默认工作区 ── */
  const personaWs = path.join(ROOT, 'persona-ws')
  fs.mkdirSync(personaWs, { recursive: true })
  const p = personas.upsertPersona({
    id: 'qa-w3',
    name: 'QA角色',
    workspace: personaWs,
    prompt: 'QA'
  })
  out(`已建角色 ${p.id}，默认工作区 = ${p.workspace}`)
  out(`personaWorkspace() 读到：${roleHome.personaWorkspace('qa-w3')}`)
  assert('P0 真机读到角色默认工作区', roleHome.personaWorkspace('qa-w3') === personaWs, String(roleHome.personaWorkspace('qa-w3')))
  out('')

  /* ── AC6：三态 ── */
  out('== AC6：focusRoot 三态（真机）==')
  const create = handlers['chat:create-session']
  assert('P1 chat:create-session 已注册', typeof create === 'function')
  const mk = (sid: string, extra: Record<string, unknown>) =>
    create(null, { sessionId: sid, workspaceRoot: null, personaId: 'qa-w3', seed: { kind: 'none' }, ...extra }) as {
      ok: boolean
      error?: string
    }
  {
    const r = mk('s-undefined', { focusRoot: undefined })
    const got = S.getSession('s-undefined')?.focusRoot
    out(`   undefined → ${JSON.stringify(r)}，focusRoot = ${JSON.stringify(got)}`)
    assert('AC6-1 undefined → 回落角色默认工作区', r.ok === true && got === personaWs, `期望 ${personaWs}，实际 ${String(got)}`)
  }
  {
    const r = mk('s-null', { focusRoot: null })
    const got = S.getSession('s-null')?.focusRoot
    out(`   null → ${JSON.stringify(r)}，focusRoot = ${JSON.stringify(got)}`)
    assert('AC6-2 null → 仍是 null（空白开局，不静默挂角色工作区）', r.ok === true && got === null, `期望 null，实际 ${String(got)}`)
  }
  {
    const other = path.join(ROOT, 'other-ws')
    fs.mkdirSync(other, { recursive: true })
    const r = mk('s-given', { focusRoot: other })
    const got = S.getSession('s-given')?.focusRoot
    out(`   指定目录 → ${JSON.stringify(r)}，focusRoot = ${JSON.stringify(got)}`)
    assert('AC6-3 指定目录 → 用它，不回落', r.ok === true && got === other, `期望 ${other}，实际 ${String(got)}`)
  }
  out('')

  /* ── AC4 / AC5：真实来源会话 → 带结论新建 ── */
  out('== AC4 / AC5：带结论新建（真机，真实 sessionCache + 真实落盘）==')
  const ROOT_SESS = 'root-w3'
  {
    // 造一段真实讨论：直接写进 store 并落盘
    const s = S.ensureSession(ROOT_SESS, { personaId: 'qa-w3', focusRoot: null })
    s.messages = [
      { id: '0:0:0', role: 'user', content: '导出这块要改成流式写入，现在大包会 OOM。' },
      { id: '1:0:0', role: 'assistant', content: '结论一：读侧靠扫描 504b0708 定界，会被媒体随机字节撞中。' },
      { id: '2:0:0', role: 'assistant', content: '结论二：改成读 zip 中央目录（EOCD 里的偏移），不再扫魔数。' },
      { id: '3:0:0', role: 'assistant', content: '结论三：校验脚本要能反向验证，故意改坏必须变红。' }
    ] as never
    S.save(ROOT_SESS)
  }
  const preview = handlers['chat:seed-preview'](null, { sourceSessionId: ROOT_SESS }) as {
    items: { id: string; text: string; fullLength: number }[]
    droppedCount: number
    revision: number
  }
  out(`   预览条目 ${preview.items.length} 条：`)
  for (const it of preview.items) out(`     ${it.id}  ${it.text.slice(0, 40)}`)
  assert('P2 真机预览拿到条目', preview.items.length > 0, `${preview.items.length} 条`)

  const targetId = preview.items.find((it) => it.text.includes('结论二'))?.id as string
  const build = (sid: string, excludeIds: string[]) =>
    create(null, {
      sessionId: sid,
      workspaceRoot: null,
      personaId: 'qa-w3',
      focusRoot: null,
      seed: { kind: 'dispatch', sourceSessionId: ROOT_SESS, excludeIds },
      revision: preview.revision
    }) as { ok: boolean; error?: string }

  const all = build('s-all', [])
  const one = build('s-one', [targetId])
  out(`   全带：${JSON.stringify(all)}；排除「结论二」：${JSON.stringify(one)}`)
  assert('AC4-1 全带建成', all.ok === true, JSON.stringify(all))
  assert('AC4-2 排除一条也建成', one.ok === true, JSON.stringify(one))

  const textAll = String(S.getSession('s-all')?.messages[0]?.content ?? '')
  const textOne = String(S.getSession('s-one')?.messages[0]?.content ?? '')
  out('   全带正文：')
  for (const l of textAll.split('\n').filter(Boolean)) out(`     │ ${l}`)
  out('   排除「结论二」后正文：')
  for (const l of textOne.split('\n').filter(Boolean)) out(`     │ ${l}`)

  assert('AC5-1 新会话首条是 user 消息', S.getSession('s-one')?.messages[0]?.role === 'user', String(S.getSession('s-one')?.messages[0]?.role))
  assert('AC5-2 首条带来源标注 ⟦deva:seed⟧', textOne.startsWith('⟦deva:seed⟧'), textOne.slice(0, 20))
  assert('AC5-3 新会话只有一条消息（没把整个历史搬过来）', S.getSession('s-one')?.messages.length === 1, `${S.getSession('s-one')?.messages.length} 条`)
  assert('AC4-3 被排除的「结论二」确实没带进来', !textOne.includes('结论二'), '不含')
  assert('AC4-4 其余结论都在（一 / 三）', textOne.includes('结论一') && textOne.includes('结论三'), '都在')

  // 逐行比对：只差被排除那一条
  const lAll = textAll.split('\n').map((l) => l.trim()).filter(Boolean)
  const lOne = textOne.split('\n').map((l) => l.trim()).filter(Boolean)
  const removed = lAll.filter((l) => !lOne.includes(l))
  const added = lOne.filter((l) => !lAll.includes(l))
  out(`   两次输出差异：被移除 ${JSON.stringify(removed)}；新增 ${JSON.stringify(added)}`)
  assert('AC4-5 两次输出只差被排除的那一条', removed.length === 1 && removed[0].includes('结论二'), JSON.stringify(removed))
  assert('AC4-6 没有新增任何行', added.length === 0, JSON.stringify(added))
  out('')

  /* ── 落盘核对：消息是不是真写进了磁盘 ── */
  out('== 落盘核对（真机才有意义）==')
  {
    // chat-store 的落盘位置：DEVA_HOME 下的 chats
    // chat-store.ts:254 的 chatsDir() = join(getDevaHome(), 'data', 'chats')
    const dir = path.join(process.env.DEVA_HOME as string, 'data', 'chats')
    const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes('s-one') || f.includes('root-w3')) : []
    out(`   chats 目录：${dir}`)
    out(`   命中文件：${JSON.stringify(found)}`)
    assert('P3 新会话真落盘（不是只在内存）', found.length > 0, `${found.length} 个`)
    const f = found.find((x) => x.includes('s-one'))
    if (f) {
      const raw = fs.readFileSync(path.join(dir, f), 'utf8')
      assert('P4 落盘内容含首条 seed 消息', raw.includes('deva:seed'), `${raw.length} 字节`)
      assert('P5 落盘内容不含被排除的「结论二」', !raw.includes('结论二'), '不含')
    }
  }
  out('')

  /* ── 工作区占用（真实 occupancy 表）── */
  out('== 工作区占用拦截（真实占用表）==')
  {
    // 目标目录用已占用的 persona-ws（s-undefined 已绑它）。
    // 注意：这里**不能**先无条件建一次 s-occupied——上一版留了一行 `build('s-occupied', [])`，
    // 它先以 focusRoot:null 把会话建成了，于是下面那条「被占用应被拒」的断言永远测不到真东西。
    const r2 = create(null, {
      sessionId: 's-occupied',
      workspaceRoot: null,
      personaId: 'qa-w3',
      focusRoot: personaWs,
      seed: { kind: 'dispatch', sourceSessionId: ROOT_SESS, excludeIds: [] },
      revision: preview.revision
    }) as { ok: boolean; error?: string }
    out(`   目标已占用 → ${JSON.stringify(r2)}`)
    assert('P6 被占用的目录新建被拒', r2.ok === false, JSON.stringify(r2))
    assert('P7 没静默建成（getSession 缺省是 undefined，不是 null）', S.getSession('s-occupied') === undefined, String(S.getSession('s-occupied')))
    assert('P8 错误文案说明是占用（不是 revision 冲突）', /占用/.test(String(r2.error)) && !/又有新进展/.test(String(r2.error)), String(r2.error))
  }
  out('')

  /* ── revision 并发防护（真机）── */
  out('== revision 并发防护（真机）==')
  {
    // 改根会话（追加一条）后再用旧 revision 提交
    const s = S.getSession(ROOT_SESS) as { messages: unknown[] }
    s.messages = [...s.messages, { id: '4:0:0', role: 'assistant', content: '结论四：新增的一条。' }] as never
    S.save(ROOT_SESS)
    const r = create(null, {
      sessionId: 's-stale',
      workspaceRoot: null,
      personaId: 'qa-w3',
      focusRoot: null,
      seed: { kind: 'dispatch', sourceSessionId: ROOT_SESS, excludeIds: [] },
      revision: preview.revision
    }) as { ok: boolean; error?: string }
    out(`   旧 revision 提交 → ${JSON.stringify(r)}`)
    assert('P9 旧 revision 被拒', r.ok === false, JSON.stringify(r))
    assert('P10 拒绝时没有静默建成（getSession 缺省是 undefined）', S.getSession('s-stale') === undefined, String(S.getSession('s-stale')))
    assert('P11 提示要重开卡片再选', /重新打开卡片/.test(String(r.error)), String(r.error))
  }
  out('')

  /* ─────────────────────────────────────────────────────────────────────────
   * 四态（真机）：建成 / 用户拒绝 / 失败（工作区被占）/ 中止（真点停止键）
   *
   * 走的是真实链路：`runOfferDispatchTool` → `requestDispatch`（发 dispatch_request 事件 +
   * 挂进 pendingDispatch）→ 用户处置 → `answerDispatch` / `releasePending`。
   * 模型侧拿到的就是运行中的 `DispatchOutcome`，不是脚本自己编的返回值。
   * ───────────────────────────────────────────────────────────────────────── */
  const offer = await import('../../../apps/desktop/src/main/services/dispatch-offer')
  const loop = await import('../../../apps/desktop/src/main/services/agent-loop')
  const cs = await import('../../../apps/desktop/src/main/services/chat-state')

  /**
   * 发起一次提议并返回「等结果」的 promise；模型端此刻就是挂着的。
   * 注意 `declined` 是 dispatch-offer 的**模块私有 Set**（没有导出、无法清除）：
   * 某个会话一旦被判成拒绝，它后续的提议都会被挡（返回「已提议过」）。
   * 所以四态必须用**四个不同会话**，否则后三态全拿到「已提议过」。
   */
  const offerOnce = (turnId: string, sessionId: string, summary: string) =>
    offer.runOfferDispatchTool({
      args: { summary, hint: '带上这次讨论的结论' },
      sessionId,
      request: (s: string, h: string) => loop.requestDispatch(turnId, sessionId, s, h),
      aborted: () => false
    })

  /** 从 pendingDispatch 里取最新的那一条的 key（requestDispatch 内部 genId，脚本不知道）。 */
  const newestKey = (): string | undefined => [...cs.pendingDispatch.keys()].pop()

  const four: Record<string, { content: string; isError: boolean; summary: string }> = {}

  /* 四个态各用一条独立会话：`declined` 是 dispatch-offer 的模块私有 Set，
     一经记下就挡住该会话后续提议（返回「已提议过」），四态共用一条会话会让后三态全废。 */
  const SESS = {
    dispatched: 'sess-four-ok',
    declined: 'sess-four-decline',
    failed: 'sess-four-fail',
    aborted: 'sess-four-abort'
  }
  for (const sid of Object.values(SESS)) S.ensureSession(sid, { personaId: 'qa-w3', focusRoot: null })

  out('== 四态（真机，模型侧收到的原文）==')

  /* ── 态一：建成 ── */
  {
    const turnId = 'turn-ok'
    const p = offerOnce(turnId, SESS.dispatched, '把导出改成流式写入，另开一条对话做？')
    const key = newestKey() as string
    // 界面：真的建一条新会话（复用 chat:create-session，与卡上「建好并进去」同一条路）。
    // revision 要**此刻**重新取：前面的 revision 测试给 root-w3 追加过一条，旧值必然被拒。
    const fresh = handlers['chat:seed-preview'](null, { sourceSessionId: ROOT_SESS }) as { revision: number }
    const created = create(null, {
      sessionId: 's-dispatch-ok',
      workspaceRoot: null,
      personaId: 'qa-w3',
      focusRoot: null,
      seed: { kind: 'dispatch', sourceSessionId: ROOT_SESS, excludeIds: [] },
      revision: fresh.revision
    }) as { ok: boolean; error?: string }
    assert('D0-0 界面真的建成了新会话', created.ok === true, JSON.stringify(created))
    const answered = handlers['chat:dispatch-response'](null, {
      key,
      newSessionId: created.ok ? 's-dispatch-ok' : null
    }) as { ok: boolean }
    const r = await p
    four.dispatched = r
    out(`   [建成] ok=${answered.ok} isError=${r.isError} summary=${r.summary}`)
    out(`     ${r.content}`)
    assert('D1 建成 → 模型收到「用户已确认派发，新对话是 s-dispatch-ok」', r.content.includes('用户已确认派发') && r.content.includes('s-dispatch-ok'), r.content.slice(0, 60))
  }

  /* ── 态二：用户拒绝（点「先不用」）── */
  {
    const turnId = 'turn-decline'
    const p = offerOnce(turnId, SESS.declined, '要不要另开一条做？')
    const key = newestKey() as string
    handlers['chat:dispatch-response'](null, { key, newSessionId: null })
    const r = await p
    four.declined = r
    out(`   [拒绝] isError=${r.isError} summary=${r.summary}`)
    out(`     ${r.content}`)
    assert('D2 拒绝 → 说「用户选择了先不用」', r.content.includes('先不用'), r.content.slice(0, 60))
    assert('D2b 拒绝 → 不是失败文案', !r.content.includes('派发没有成功'), r.content.includes('派发没有成功') ? '是失败文案' : '不是')
  }

  /* ── 态三：失败（工作区被占）── */
  {
    const turnId = 'turn-fail'
    const p = offerOnce(turnId, SESS.failed, '派到 persona-ws 去？')
    const key = newestKey() as string
    // 界面：真的尝试建会话，被占用拦下 → 把 error 当 reason 回执（卡上失败分支那一行）
    const created = create(null, {
      sessionId: 's-dispatch-fail',
      workspaceRoot: null,
      personaId: 'qa-w3',
      focusRoot: personaWs, // 已被 s-undefined 占着
      seed: { kind: 'dispatch', sourceSessionId: ROOT_SESS, excludeIds: [] },
      revision: preview.revision
    }) as { ok: boolean; error?: string }
    assert('D3-0 界面建会话真的失败（工作区被占）', created.ok === false && /占用/.test(String(created.error)), String(created.error))
    handlers['chat:dispatch-response'](null, {
      key,
      newSessionId: null,
      reason: created.error
    })
    const r = await p
    four.failed = r
    out(`   [失败] isError=${r.isError} summary=${r.summary}`)
    out(`     ${r.content}`)
    assert('D3 失败 → 说「派发没有成功」', r.content.includes('派发没有成功'), r.content.slice(0, 40))
    assert('D3b 失败 → 带上了占用原因原文', /占用/.test(r.content), r.content.slice(0, 120))
    assert('D3c 失败 → 不是拒绝文案', !r.content.includes('先不用'), r.content.includes('先不用') ? '是拒绝文案' : '不是')
    assert(
      'D3d 失败文案没有双句号（trimTrailingStop 生效）',
      !/[.。]{2}/.test(r.content) && !/[.。]。[^\n]/.test(r.content),
      (r.content.match(/.{6}[.。]{2}.{6}/) ?? ['(无连续句号)'])[0]
    )
  }

  /* ── 态四：中止（真点停止键）── */
  {
    const turnId = 'turn-abort'
    const sid = SESS.aborted
    // 先把这一轮登记成「正在跑」+ 一个真的 AbortController，模拟回合进行中。
    // `activeTurns` 在 chat-state（chat-turns 只是转导入），类型是 Map<string, AbortController>。
    const ac = new AbortController()
    cs.activeTurns.set(turnId, ac)
    // 让 runOfferDispatchTool 的 aborted() 反映真实控制器状态
    const p = offer.runOfferDispatchTool({
      args: { summary: '要不要另开一条做？', hint: '' },
      sessionId: sid,
      request: (s: string, h: string) => loop.requestDispatch(turnId, sid, s, h),
      aborted: () => ac.signal.aborted
    })
    const key = newestKey() as string
    assert('D4-0 提议已挂进 awaiting 表', typeof key === 'string' && cs.pendingDispatch.has(key), String(key))
    // **真点停止键**：界面按钮 → window.deva.chat.abort(turnId) → 这个 IPC handler
    const stopRes = handlers['chat:abort'](null, turnId) as { ok: boolean }
    const r = await p
    four.aborted = r
    out(`   [中止] chat:abort 返回 ${JSON.stringify(stopRes)}；isError=${r.isError} summary=${r.summary}`)
    out(`     ${r.content}`)
    assert('D4 点停止键 → 模型收到「已中止」', r.content.includes('已中止'), r.content.slice(0, 60))
    assert('D4b 中止 → 不是拒绝文案（没被写成「先不用」）', !r.content.includes('先不用'), r.content.includes('先不用') ? '被写成拒绝了' : '不是')
    assert('D4c 中止 → 不是失败文案', !r.content.includes('派发没有成功'), r.content.includes('派发没有成功') ? '是失败文案' : '不是')
    assert('D4d 中止后 awaiting 表已清空（不会永久挂着）', cs.pendingDispatch.size === 0, `${cs.pendingDispatch.size} 条残留`)
    cs.activeTurns.delete(turnId)
  }

  /* ── 四态两两不同 ── */
  {
    const texts = Object.entries(four).map(([k, v]) => [k, v.content.trim()])
    const uniq = new Set(texts.map(([, c]) => c))
    out('')
    out(`   四态文案去重后：${uniq.size} 种 / 4`)
    for (const [k, c] of texts) out(`     ${k} → ${c.replace(/\n/g, ' ').slice(0, 46)}…`)
    assert('D5 四种文案两两不同', uniq.size === 4, `${uniq.size} 种`)
    const sums = new Set(Object.values(four).map((v) => v.summary))
    assert('D6 四个 summary 也两两不同', sums.size === 4, [...sums].join(' | '))
  }

  flush()
  app.quit()
}

app.whenReady().then(main).catch((e) => {
  out(`FATAL: ${(e as Error).stack || e}`)
  flush()
  app.quit()
})