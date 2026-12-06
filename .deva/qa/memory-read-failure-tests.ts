import * as fs from 'fs'
import * as path from 'path'

type Eq = (name: string, actual: unknown, expected: unknown) => unknown

/**
 * 记忆读失败的错误分类（第三批·4，审查 P2-14）。
 *
 * 若干入口先用 `listMemories()`（读失败即折成空数组）再判「有没有条目」，于是**文件损坏**被报成
 * 「没有记忆」/「不存在这条」。用户看到「这里还没有记忆，不需要整理」，实际是他手改坏了 memory.json，
 * 排障方向完全被带偏。
 *
 * 判据：入口统一走三态 `readMemories`，`unreadable` 明确报读失败（`readFailed`）。
 *
 * 每步独立子进程（记忆路径与缓存都是模块级）。
 */
export async function memoryReadFailure(eq: Eq): Promise<void> {
  const step = process.env.MEM_READ_STEP ?? ''

  if (!step) {
    const { spawnSync } = await import('child_process')
    const run = (name: string): { code: number; out: string } => {
      const child = spawnSync(process.execPath, [path.join(__dirname, 'test.cjs'), 'memreadfail'], {
        env: { ...process.env, MEM_READ_STEP: name, DEVA_HOME: path.join(process.env.DEVA_HOME!, `sub-${name}`) },
        encoding: 'utf8'
      })
      return { code: child.status ?? -1, out: `${child.stdout ?? ''}${child.stderr ?? ''}` }
    }
    for (const name of ['condense', 'panel', 'deleteTool', 'writeTool', 'readTool']) {
      const r = run(name)
      eq(`memreadfail/${name}: sub-process exit 0`, r.code, 0)
      if (r.out.includes('FAIL '))
        eq(`memreadfail/${name}: no failed assertion`, r.out.split('\n').filter((l) => l.startsWith('FAIL ')), [])
    }
    return
  }

  const home = process.env.DEVA_HOME!
  fs.mkdirSync(home, { recursive: true })
  // 半截 JSON：能读到字节，解析不了 → readMemories 返回 unreadable
  fs.writeFileSync(path.join(home, 'memory.json'), '{"version":1,"entries":[{"id":"m_1","content":"x"')

  if (step === 'condense') {
    const { condenseMemories } = await import('../../apps/desktop/src/main/services/memory-condense')
    const { GLOBAL_SCOPE } = await import('../../apps/desktop/src/main/services/memory')
    const r = await condenseMemories(
      GLOBAL_SCOPE,
      { adapter: 'openai', providerId: 'x', baseURL: 'http://127.0.0.1:1/v1', model: 'm' } as never
    )
    if (r.ok) {
      eq('condense: 损坏时不该成功', 'ok', 'not-ok')
      return
    }
    eq('condense: 读失败单独成码（不是 empty）', r.code, 'readFailed')
    eq('condense: 原因说明是读不出来', /读不出/.test(r.reason), true)
  }

  if (step === 'panel') {
    const { registerMemoryIpc } = await import('../../apps/desktop/src/main/services/memory')
    const T = require('./stub-electron.cjs')
    registerMemoryIpc()
    const list = T.__test.ipcHandlers.get('memory:list') as (e: unknown, root?: string) => unknown
    // memory:list 现在直接抛/返回空快照都会误导；要求它明确表达读失败
    const r = (await Promise.resolve(list({}))) as { entries?: unknown[]; readError?: string }
    eq('panel: 带出读失败信息（界面据此区分「读不出」与「没有」）', typeof r.readError === 'string' && r.readError.length > 0, true)
    eq('panel: 读失败时条目为空但明确带 readError', r.entries?.length, 0)
    // 正常（无文件）时不得带 readError，否则界面会把「第一次用」显示成「文件坏了」
    fs.rmSync(path.join(home, 'memory.json'), { force: true })
    const ok = (await Promise.resolve(list({}))) as { readError?: string }
    eq('panel: 确实没有记忆时不带 readError', ok.readError, undefined)
  }

  if (step === 'deleteTool') {
    const { executeTool } = await import('../../apps/desktop/src/main/services/tools')
    /*
     * `memoryAccess` 必须给：工具入口第一步就是 `const access = ctx.memoryAccess; if (!access) return NO_ACCESS`
     * （`memory-tools.ts:189`），不带它会被拦成「当前对话不能使用记忆。」/摘要「不可用」，
     * 根本走不到本用例要测的「读失败」分支。真机上这一字段由 `chat-turns.ts` 每轮写入。
     */
    const r = (await executeTool(
      'memory_delete',
      { id: 'm_1' },
      {
        memoryScopeRoot: undefined,
        workspaceRoot: home,
        globalMemoryReadonly: false,
        memoryAccess: { global: 'rw', role: { personaId: 'test', name: 'test', mode: 'rw' }, project: 'rw' }
      } as never
    )) as { content: string; summary: string; isError?: boolean }
    eq('deleteTool: 明确是读失败而不是「不存在」', /读不出/.test(r.content), true)
    eq('deleteTool: 摘要标明失败', r.summary, '读取失败')
    /*
     * `isError` 单独一条是恒真的：`NO_ACCESS` 也是 `isError: true`（`memory-tools.ts:92`），
     * access 门把请求拦下时这条照样绿。必须和「读失败」的专属摘要绑在一起——
     * 摘掉 `memoryAccess` 退回 `NO_ACCESS` 时，它会跟着一起红。
     */
    eq(
      'deleteTool: isError 且摘要是读失败专属（不是 NO_ACCESS 的「不可用」）',
      r.isError === true && r.summary === '读取失败',
      true
    )
    /*
     * 「文件一个字节都不该动」同理恒真：access 门压根不会去动文件，只断言「文件没变」区分不出
     * 「读失败后正确地没写」和「根本没执行到那一层」。把「此刻确实在读失败路径」与「文件未变」
     * 绑成一条，才有区分力。
     */
    eq(
      'deleteTool: 读失败路径下文件保持原样',
      r.summary === '读取失败' &&
        fs.readFileSync(path.join(home, 'memory.json'), 'utf8').startsWith('{"version":1,"entries":[{"id":"m_1"'),
      true
    )
  }

  if (step === 'readTool') {
    const { executeTool } = await import('../../apps/desktop/src/main/services/tools')
    // `memoryAccess` 同上：缺了会被 `memory-tools.ts:133` 的 access 门拦成「不可用」。
    const r = (await executeTool(
      'memory_read',
      {},
      {
        memoryScopeRoot: undefined,
        workspaceRoot: home,
        memoryAccess: { global: 'rw', role: { personaId: 'test', name: 'test', mode: 'rw' }, project: 'rw' }
      } as never
    )) as { content: string; summary: string; isError?: boolean }
    eq('readTool: 读失败要如实说，不能显示「尚无记忆」', /读不出/.test(r.content), true)
    /*
     * 「不出现『当前尚无全局记忆』」单独一条也是恒真的：`NO_ACCESS` 的文案是
     * 「当前对话不能使用记忆。」，本来就不含这句话，access 门拦下时它必然绿。
     * 绑定读失败专属摘要（`NO_ACCESS` 是「不可用」，读失败是「读取失败」）才有区分力。
     */
    eq(
      'readTool: 读失败路径下才谈得上「不出现尚无记忆」',
      r.summary === '读取失败' && r.content.includes('当前尚无全局记忆') === false,
      true
    )
  }

  if (step === 'writeTool') {
    /*
     * 写入这条路：守卫原先在 `memory-consolidate.ts` 的 `writeMemoryWithConsolidation` 里（归纳已下线，
     * 那条支路整段删除），现在搬到工具层 `memory-tools.ts` 的 `memoryWriteTool`。
     * 语义不变：文件读不出来时绝不能把盘上内容当空、拿一条新增覆盖掉整份还能抢救的记忆。
     */
    const { executeTool } = await import('../../apps/desktop/src/main/services/tools')
    const before = fs.readFileSync(path.join(home, 'memory.json'), 'utf8')
    const r = (await executeTool(
      'memory_write',
      { type: 'user', title: '新的一条', body: 'x' },
      {
        memoryScopeRoot: undefined,
        workspaceRoot: home,
        memoryAccess: { global: 'rw', role: { personaId: 'test', name: 'test', mode: 'rw' }, project: 'rw' }
      } as never
    )) as { content: string; summary: string; isError?: boolean }
    eq('writeTool: 失败原因指向读不出来', /读不出/.test(r.content), true)
    eq('writeTool: 摘要标明未写入（不是 NO_ACCESS 的「不可用」）', r.summary, '未写入')
    eq('writeTool: 坏文件一个字节都没动', fs.readFileSync(path.join(home, 'memory.json'), 'utf8'), before)
    eq('writeTool: 没有生成遗忘区文件（说明没走到搬走那一步）', fs.existsSync(path.join(home, 'memory-archive.json')), false)
  }
}
