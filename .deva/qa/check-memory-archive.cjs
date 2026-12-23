/**
 * 判据：memory_write 写满时「搬进遗忘区」而不是拒写 / 调模型归纳。
 *
 * 背景（issue #61 的最小移植）：旧版写满会同步调模型归纳（最坏 90 秒 ×2），拒写文案又引导模型
 * 「删几条再写」，实测一次写记忆能卡 5~6 分钟。现在改成同步的纯文件操作：把最久没被用过 / 更新过的旧条目整条
 * 搬进 `memory-archive.json`（原文不丢），主记忆里留一行索引（`m_archive` / `r_archive` / `p_archive`）。
 *
 * 为什么必须用 bundle 真跑：这条路径涉及 `writeMemory` → `memory-archive` → `atomic-write` 三层文件操作
 * 与工具层的三态读守卫，读源码看不出「有没有真的调模型」「归档是不是逐字保留」。所以：
 *   · 真 bundle（esbuild，electron 走桩），直接调 `memoryWriteTool`
 *   · 每个场景独立子进程 + 独立临时 `DEVA_HOME`（`config.ts` 的 `home` 是模块级缓存，同进程换不掉）
 *   · 第 9 条反向验证：把 `memory-archive.ts` 换成错误实现（倒序挑选 / 正文截断）再打包，
 *     对应判据必须**变红**——否则那些判据是恒真的，证明不了任何东西。
 *
 * 判据清单：
 *   1. 写满时 `memory_write` 秒级返回成功；`memoryModel` 指向黑洞（127.0.0.1:1）也不影响（证明没调模型）
 *   2. 主记忆条数与索引字数回到预算内
 *   3. 被搬条目原文逐字留在归档文件里、且主记忆里已无这些 id
 *   4. 主记忆里有合法 v2 索引行（type: reference），标题 ≤60 字、含条数、不提 memory_recall
 *   5. 连写 5 次都秒返、归档 id 不重复、仍在预算内
 *   6. 排序守「最久没被用过 / 更新过先走 + 最近 3 天活跃过的排最后」
 *   7. 三态读守卫：文件读不出来时拒写、坏文件一个字节不动
 *   8. 角色层同样成立，索引是 `r_archive`、归档是每角色一份
 *   9. 反向验证（见上）
 *  11. 使用信号：memory_read 按 id 读到正文才记 lastUsedAt / usedCount，且不刷 updatedAt
 *  12. 空：旧条目无使用字段视为从未用过；读不存在的 id 不写盘；不带 ids 的索引读不写盘、不记使用
 *  13. 长：50 条混合（只改过 / 只读过 / 都有）选出的淘汰集合符合顺序
 *  14. 错：lastUsedAt 字符串 / NaN、usedCount 负数被丢弃；文件读不出来不写使用记录
 *  15. 重复：同一条连读两次 usedCount=2、lastUsedAt 取后一次
 *  16. 前置守卫：Promise.all 两次读同一层计数都累计（当前同步无 await，实际串行；防将来异步化丢计数）
 *
 * 用法：node .deva/qa/check-memory-archive.cjs
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const DIST = path.join(QA, 'dist', 'check-memory-archive')
const STUB = path.join(QA, 'stub-electron.cjs')
const DAY = 24 * 60 * 60 * 1000

const MUTANTS = {
  none: null,
  // 挑选顺序反了：变成「最近更新过的先走」——判据 6 必须变红。
  rev: (src) =>
    src.replace(
      'for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]',
      'for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i]'
    ),
  // 归档时把正文截断——判据 3 必须变红。
  trunc: (src) => src.replace('body: v.body,', 'body: String(v.body).slice(0, 5),'),
  // 排序退回只按 updatedAt（忽略 lastUsedAt / usedCount）——判据 11d / 13（读过更靠后）必须变红。
  'updated-only': (src) =>
    src
      .replace(
        'const activeAt = (e: EntryLike): number => Math.max(e.updatedAt, e.lastUsedAt ?? 0)',
        'const activeAt = (e: EntryLike): number => Math.max(e.updatedAt, 0)'
      )
      .replace('    e.usedCount ?? 0,\n', '    0,\n'),
  // parseEntry 丢掉使用字段——判据 11a / 15a（记录用例）必须变红。
  'drop-use-fields': (src) =>
    src
      .replace(
        "if (typeof e.lastUsedAt === 'number' && Number.isFinite(e.lastUsedAt)) out.lastUsedAt = e.lastUsedAt",
        'void 0'
      )
      .replace(
        "    if (typeof e.usedCount === 'number' && Number.isFinite(e.usedCount) && e.usedCount >= 0)\n      out.usedCount = Math.floor(e.usedCount)",
        '    void 0'
      )
}

const BUNDLE_OF = (mutant) => path.join(DIST, mutant === 'none' ? 'bundle.cjs' : `bundle-${mutant}.cjs`)

async function build(mutant) {
  const out = BUNDLE_OF(mutant)
  const entry = path.join(DIST, 'entry.ts')
  fs.mkdirSync(DIST, { recursive: true })
  const mod = (f) => JSON.stringify(path.join(SRC, f))
  fs.writeFileSync(
    entry,
    [
      `export * as mem from ${mod('memory.ts')}`,
      `export * as memread from ${mod('memory-read.ts')}`,
      `export * as arc from ${mod('memory-archive.ts')}`,
      `export * as tools from ${mod('memory-tools.ts')}`,
      `export * as prompt from ${mod('memory-prompt.ts')}`,
      ''
    ].join('\n')
  )
  const mutate = MUTANTS[mutant]
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: out,
    alias: { electron: STUB },
    external: ['electron'],
    logLevel: 'error',
    plugins: mutate
      ? [
          {
            name: 'mutate-archive',
            setup(b) {
              const want =
                mutant === 'drop-use-fields'
                  ? /[\\/]services[\\/]memory\.ts$/
                  : /[\\/]services[\\/]memory-archive\.ts$/
              b.onLoad({ filter: /[\\/]services[\\/]memory(?:-archive)?\.ts$/ }, (args) => {
                // 只改真的源文件：entry.ts 也在 `check-memory-archive/` 目录下，滤太松会连它一起命中。
                if (!want.test(args.path)) return undefined
                const before = fs.readFileSync(args.path, 'utf8')
                const after = mutate(before)
                if (after === before) throw new Error(`突变体 ${mutant} 没匹配到目标代码，反向验证会假装通过`)
                return { contents: after, loader: 'ts' }
              })
            }
          }
        ]
      : []
  })
}

// ───────────────────────── 子进程：真跑场景 ─────────────────────────

async function child() {
  const scenario = process.env.CHECK_MEM_SCENARIO
  const mutant = process.env.CHECK_MEM_MUTANT || 'none'
  const B = require(BUNDLE_OF(mutant))
  const home = process.env.DEVA_HOME

  let pass = 0
  const fails = []
  const ok = (cond, name, detail) => {
    if (cond) {
      pass++
      console.log('PASS  ' + name)
    } else {
      fails.push(name)
      console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail).slice(0, 400) : ''}`)
    }
  }

  const access = (over = {}) => ({
    global: 'rw',
    role: { personaId: 'test', name: '测试角色', mode: 'rw' },
    project: 'rw',
    ...over
  })
  // memoryModel 字段已在 ToolContext 里删除；这里故意还塞一个指向黑洞的模型：
  // 如果哪天有人把「调模型归纳」塞回写入路径，它会卡死在 127.0.0.1:1 上，秒级的断言立刻变红。
  const BLACKHOLE = { adapter: 'openai', providerId: 'x', baseURL: 'http://127.0.0.1:1/v1', model: 'm' }
  const ctxOf = (over = {}) => ({
    workspaceRoot: home,
    memoryScopeRoot: home,
    memoryAccess: access(over.access),
    memoryModel: BLACKHOLE
  })

  /** 铺一份「已经写满」的记忆文件：条数打满 + 索引字数超预算，条目都是 30 天前更新的。 */
  const fill = (file, n, titleLen, now) => {
    const entries = []
    for (let i = 0; i < n; i++) {
      const t = `旧记忆${i}`.padEnd(titleLen, '·').slice(0, 60)
      entries.push({
        id: `m_${String(i).padStart(8, '0')}`,
        type: 'user',
        title: t,
        body: `正文${i}：${'x'.repeat(40)}`,
        createdAt: now - (200 - i) * DAY,
        updatedAt: now - (200 - i) * DAY
      })
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 2, entries }, null, 2))
    return entries
  }

  if (scenario === 'full') {
    const now = Date.now()
    const G = B.mem.GLOBAL_SCOPE
    const lim = B.mem.memoryLimits(G)
    const memFile = B.mem.memoryPath(G)
    const fixture = fill(memFile, lim.maxEntries, 30, now)
    const before = B.mem.listMemories(G)
    ok(
      before.length >= lim.maxEntries && B.mem.memoryUsage(before) > lim.budget,
      `前置：确实写满（${before.length} 条 / ${B.mem.memoryUsage(before)} 字，上限 ${lim.maxEntries} 条 / ${lim.budget} 字）`
    )

    const t0 = Date.now()
    const r = await B.tools.memoryWriteTool({ type: 'feedback', title: '新的做事方式', body: '规则：先方案后执行' }, ctxOf())
    const ms = Date.now() - t0
    ok(r.isError !== true, '1 写满时 memory_write 返回成功（不是拒写）', r.content.slice(0, 200))
    ok(ms < 1000, `1 秒级返回（实测 ${ms}ms；memoryModel 指向黑洞也没被调用）`)
    ok(/搬进遗忘区/.test(r.content) && r.content.includes(B.mem.archivePath(G)), '1 结果里说明搬了哪些、归档文件在哪')

    const after = B.mem.listMemories(G)
    const usedAfter = B.mem.memoryUsage(after)
    ok(after.length <= lim.maxEntries, `2 条数回到上限内（${after.length} / ${lim.maxEntries}）`)
    ok(usedAfter <= lim.budget, `2 索引字数回到预算内（${usedAfter} / ${lim.budget}）`)
    ok(!!after.find((e) => e.title === '新的做事方式'), '2 新条目确实写进去了')

    const moved = r.listing ? 'listing' : null
    void moved
    const arch = B.arc.readArchive(B.mem.archivePath(G))
    const byOriginal = new Map(arch.map((a) => [a.originalId, a]))
    // 从 fixture 里找「被搬走的那批」：主记忆里已经没有的 id
    const goneIds = fixture.map((e) => e.id).filter((id) => !after.some((e) => e.id === id))
    ok(goneIds.length > 0, `3 确有旧条目被搬走（${goneIds.length} 条）`)
    ok(
      goneIds.every((id) => {
        const a = byOriginal.get(id)
        const src = fixture.find((e) => e.id === id)
        return a && a.title === src.title && a.body === src.body && a.type === src.type
      }),
      '3 被搬条目原文逐字留在归档文件里（title / body / type 一致）'
    )
    ok(
      goneIds.every((id) => byOriginal.get(id) && byOriginal.get(id).fromScope === 'global' && byOriginal.get(id).reason),
      '3 归档带 fromScope / reason'
    )
    ok(!after.some((e) => goneIds.includes(e.id)), '3 被搬条目已从主记忆移除')

    const index = after.find((e) => e.id === 'm_archive')
    ok(!!index, '4 主记忆里有 m_archive 索引行')
    ok(index && index.type === 'reference' && index.title.length <= 60, '4 索引行是合法 v2 条目（reference）且标题 ≤60 字', index && index.title)
    ok(index && /\d+ 条/.test(index.title) && index.title.includes('遗忘区'), '4 索引标题含条数', index && index.title)
    ok(index && !/memory_recall/.test(index.title) && !/memory_recall/.test(r.content), '4 文案不指向没移植的 memory_recall')
    ok(!fs.readdirSync(home).some((f) => /^tmp|\.tmp$/.test(f)), '写盘没留下 tmp 临时文件')

    let allFast = true
    let slowest = 0
    for (let i = 0; i < 5; i++) {
      const t = Date.now()
      const rr = await B.tools.memoryWriteTool({ type: 'user', title: `连续写${i}`, body: '' }, ctxOf())
      const d = Date.now() - t
      slowest = Math.max(slowest, d)
      if (rr.isError === true || d >= 1000) allFast = false
    }
    ok(allFast, `5 连写 5 次都成功且都 <1000ms（最慢 ${slowest}ms）`)
    const arch2 = B.arc.readArchive(B.mem.archivePath(G))
    ok(new Set(arch2.map((a) => a.id)).size === arch2.length, `5 归档 id 无重复（${arch2.length} 条）`)
    const after2 = B.mem.listMemories(G)
    ok(
      after2.length <= lim.maxEntries && B.mem.memoryUsage(after2) <= lim.budget,
      `5 连写后仍在预算内（${after2.length} 条 / ${B.mem.memoryUsage(after2)} 字）`
    )
  }

  if (scenario === 'fresh') {
    const now = Date.now()
    const G = B.mem.GLOBAL_SCOPE
    const lim = B.mem.memoryLimits(G)
    const memFile = B.mem.memoryPath(G)
    const fixture = fill(memFile, lim.maxEntries - 2, 30, now)
    const keep = {
      id: 'm_keep0001',
      type: 'user',
      title: '刚更新过的'.padEnd(30, '·').slice(0, 60),
      body: 'keep',
      createdAt: now - 150 * DAY,
      updatedAt: now
    }
    const old = {
      id: 'm_old00001',
      type: 'user',
      title: '最久没更新的'.padEnd(30, '·').slice(0, 60),
      body: 'old',
      createdAt: now - 400 * DAY,
      updatedAt: now - 400 * DAY
    }
    fs.writeFileSync(memFile, JSON.stringify({ version: 2, entries: [...fixture, keep, old] }, null, 2))
    const before = B.mem.listMemories(G)
    ok(before.length === lim.maxEntries && B.mem.memoryUsage(before) > lim.budget, '6 前置：满额（100 条且超预算）')

    const r = await B.tools.memoryWriteTool({ type: 'user', title: '新的一条'.padEnd(30, '·').slice(0, 60), body: '' }, ctxOf())
    ok(r.isError !== true, '6 满额时写入成功', r.content.slice(0, 160))
    const after = B.mem.listMemories(G)
    const gone = before.map((e) => e.id).filter((id) => !after.some((e) => e.id === id))
    ok(gone.includes('m_old00001'), '6a 被搬走的含最久没被用过 / 更新过的那条', gone)
    ok(!gone.includes('m_keep0001'), '6b 最近更新过的（新鲜期）没被搬走', gone)
  }

  if (scenario === 'guard') {
    const G = B.mem.GLOBAL_SCOPE
    const memFile = B.mem.memoryPath(G)
    fs.mkdirSync(path.dirname(memFile), { recursive: true })
    const broken = '{"version":2,"entries":[{"id":"m_1","type":"user","title":"半截'
    fs.writeFileSync(memFile, broken)
    const r = await B.tools.memoryWriteTool({ type: 'user', title: '不该写进去', body: 'x' }, ctxOf())
    ok(r.isError === true && /读不出/.test(r.content), '7 读不出来时明确拒写（不是「已记住」）', r.content.slice(0, 160))
    ok(r.summary === '未写入', '7 摘要标明未写入', r.summary)
    ok(fs.readFileSync(memFile, 'utf8') === broken, '7 坏文件一个字节都没动')
    ok(!fs.existsSync(B.mem.archivePath(G)), '7 没走到搬走那一步（不产生归档文件）')
  }

  if (scenario === 'role') {
    const now = Date.now()
    const scope = { kind: 'role', personaId: 'test' }
    const lim = B.mem.memoryLimits(scope)
    const memFile = B.mem.memoryPath(scope)
    const fixture = fill(memFile, lim.maxEntries, 30, now)
    const before = B.mem.listMemories(scope)
    ok(before.length >= lim.maxEntries && B.mem.memoryUsage(before) > lim.budget, '8 前置：角色记忆写满')

    const t0 = Date.now()
    const r = await B.tools.memoryWriteTool(
      { type: 'feedback', title: '角色经验一条', body: '规则', scope: 'role' },
      ctxOf({ access: { global: 'ro' } })
    )
    const ms = Date.now() - t0
    ok(r.isError !== true, '8 角色记忆写满时写入成功', r.content.slice(0, 200))
    ok(ms < 1000, `8 秒级返回（实测 ${ms}ms）`)
    const after = B.mem.listMemories(scope)
    const index = after.find((e) => e.id === 'r_archive')
    ok(!!index, '8 索引行是 r_archive')
    const archFile = B.mem.archivePath(scope)
    ok(archFile.includes(`memory-archive${path.sep}test.json`), '8 角色归档每角色一份（不与其他角色共用）', archFile)
    const arch = B.arc.readArchive(archFile)
    const goneIds = fixture.map((e) => e.id).filter((id) => !after.some((e) => e.id === id))
    ok(goneIds.length > 0 && goneIds.every((id) => arch.some((a) => a.originalId === id)), '8 角色层归档同样保留原文')
    ok(B.mem.memoryUsage(after) <= lim.budget, '8 角色层字数回到预算内')
  }

  if (scenario === 'usage') {
    const now = Date.now()
    const G = B.mem.GLOBAL_SCOPE
    const memFile = B.mem.memoryPath(G)
    const base = now - 10 * DAY
    const write = (entries) => {
      fs.mkdirSync(path.dirname(memFile), { recursive: true })
      fs.writeFileSync(memFile, JSON.stringify({ version: 2, entries }, null, 2))
    }
    const mk = (id, upd, last, used) => ({
      id,
      type: 'user',
      title: id,
      body: 'x',
      createdAt: upd,
      updatedAt: upd,
      ...(last !== undefined ? { lastUsedAt: last } : {}),
      ...(used !== undefined ? { usedCount: used } : {})
    })

    /* 11 正常：memory_read 按 id 读到正文 → 记 lastUsedAt / usedCount，且不刷 updatedAt。 */
    write([{ id: 'm_u1', type: 'user', title: '读我', body: 'b', createdAt: base, updatedAt: base }])
    await B.tools.memoryReadTool({ ids: ['m_u1'] }, ctxOf())
    let e = B.mem.listMemories(G).find((x) => x.id === 'm_u1')
    ok(typeof e.lastUsedAt === 'number' && e.lastUsedAt > base, '11a 读一次后 lastUsedAt 写入（> updatedAt 原值）', e)
    ok(e.usedCount === 1, '11b usedCount=1', e.usedCount)
    ok(e.updatedAt === base, '11c updatedAt 未被读取刷新', { updatedAt: e.updatedAt, base })

    /* 11d/11e 排序：活跃早的先搬、同活跃次数少的先搬、3 天内读过或改过的排最后。 */
    const A = mk('m_a', now - 10 * DAY, undefined, 0)
    const Bn = mk('m_b', now - 10 * DAY, now - 9 * DAY, 5)
    const C = mk('m_c', now - 9 * DAY, undefined, 0)
    const D = mk('m_d', now - 1 * 60 * 60 * 1000, undefined, 0)
    const E = mk('m_e', now - 10 * DAY, now - 1 * DAY, 0)
    const order = B.arc
      .pickEvictionVictims([A, Bn, C, D, E], { indexId: 'm_archive', needChars: 999, needSlots: 999, lineLength: () => 10 })
      .map((x) => x.id)
    ok(order[0] === 'm_a' && order[1] === 'm_c' && order[2] === 'm_b', '11d 活跃早先搬、同活跃次数少先搬', order)
    ok(order[order.length - 1] === 'm_d' && order[order.length - 2] === 'm_e', '11e 3 天内更新过 / 读过的排最后', order)

    /* 12 空：旧条目无使用字段＝从未用过；读不存在的 id 不写盘。 */
    write([{ id: 'm_old', type: 'user', title: '旧', body: 'x', createdAt: base, updatedAt: base }])
    e = B.mem.listMemories(G)[0]
    ok(e && e.usedCount === undefined && e.lastUsedAt === undefined, '12a 旧条目无使用字段（视为从未用过 / 次数 0）', e)
    const beforeRaw = fs.readFileSync(memFile, 'utf8')
    await B.tools.memoryReadTool({ ids: ['m_nope'] }, ctxOf())
    ok(fs.readFileSync(memFile, 'utf8') === beforeRaw, '12b 读不存在的 id 不写盘（文件一字节未动）')

    /* 12c/12d 索引读（不带 ids）不算使用：不写盘、不产生 lastUsedAt / usedCount。 */
    await B.tools.memoryReadTool({}, ctxOf())
    ok(fs.readFileSync(memFile, 'utf8') === beforeRaw, '12c 不带 ids 的索引读不写盘（文件一字节未动）')
    e = B.mem.listMemories(G).find((x) => x.id === 'm_old')
    ok(e && e.lastUsedAt === undefined && e.usedCount === undefined, '12d 索引读不记 lastUsedAt / usedCount', e)

    /* 13 长：50 条混合（只改过 / 只读过 / 两者都有），选出的淘汰集合符合顺序。 */
    const many = []
    for (let i = 0; i < 50; i++) {
      const upd = now - (100 - i) * DAY
      const last = i % 3 === 0 ? now - (80 - i) * DAY : undefined
      const used = i % 3 === 0 ? i : i % 3 === 1 ? 0 : undefined
      many.push(mk('m_l' + String(i).padStart(2, '0'), upd, last, used))
    }
    const active = (x) => Math.max(x.updatedAt, x.lastUsedAt ?? 0)
    const expected = [...many]
      .sort((a, b) => {
        const fa = now - active(a) < 3 * DAY ? 1 : 0
        const fb = now - active(b) < 3 * DAY ? 1 : 0
        if (fa !== fb) return fa - fb
        if (active(a) !== active(b)) return active(a) - active(b)
        const ua = a.usedCount ?? 0
        const ub = b.usedCount ?? 0
        if (ua !== ub) return ua - ub
        if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
        return a.createdAt - b.createdAt
      })
      .slice(0, 10)
      .map((x) => x.id)
    const got = B.arc
      .pickEvictionVictims(many, { indexId: 'm_archive', needChars: 0, needSlots: 10, lineLength: () => 10 })
      .map((x) => x.id)
    ok(JSON.stringify(got) === JSON.stringify(expected), '13 50 条混合选出的淘汰集合符合顺序', { got, expected })

    /* 14 错：坏使用字段被 parseEntry 丢弃；文件读不出来不写使用记录。 */
    write([
      { id: 'm_bad1', type: 'user', title: '坏字段', body: 'x', createdAt: base, updatedAt: base, lastUsedAt: 'yesterday', usedCount: -3 },
      { id: 'm_bad2', type: 'user', title: 'NaN', body: 'x', createdAt: base, updatedAt: base, lastUsedAt: Number.NaN, usedCount: 2.7 }
    ])
    let es = B.mem.listMemories(G)
    const b1 = es.find((x) => x.id === 'm_bad1')
    const b2 = es.find((x) => x.id === 'm_bad2')
    ok(b1.lastUsedAt === undefined && b1.usedCount === undefined, '14a lastUsedAt 字符串 / usedCount 负数被丢弃', b1)
    ok(b2.lastUsedAt === undefined && b2.usedCount === 2, '14b lastUsedAt=NaN 丢弃、usedCount 小数取整（2.7→2）', b2)

    const broken = '{"version":2,"entries":[{"id":"m_x","type":"user","title":"半截'
    fs.writeFileSync(memFile, broken)
    const rr = await B.tools.memoryReadTool({ ids: ['m_x'] }, ctxOf())
    ok(rr.isError === true && /读不出/.test(rr.content), '14c 文件读不出来时按读取失败返回（不写使用记录）', rr.content.slice(0, 120))
    ok(fs.readFileSync(memFile, 'utf8') === broken, '14d 读不出来时文件一字节未动')

    /* 15 重复：同一条连读两次 usedCount=2、lastUsedAt 取后一次。 */
    write([{ id: 'm_rep', type: 'user', title: '重复读', body: 'x', createdAt: base, updatedAt: base }])
    await B.tools.memoryReadTool({ ids: ['m_rep'] }, ctxOf())
    const firstAt = B.mem.listMemories(G).find((x) => x.id === 'm_rep').lastUsedAt
    await new Promise((res) => setTimeout(res, 8))
    await B.tools.memoryReadTool({ ids: ['m_rep'] }, ctxOf())
    e = B.mem.listMemories(G).find((x) => x.id === 'm_rep')
    ok(e.usedCount === 2, '15a 同一条连读两次 usedCount=2', e.usedCount)
    ok(e.lastUsedAt > firstAt, '15b lastUsedAt 取后一次', { firstAt, last: e.lastUsedAt })

    /*
     * 16 前置守卫：Promise.all 两次 memory_read 同一层，两条计数都累计。
     * memoryReadTool 当前是同步、无 await 的，Promise.all 实际串行、断言恒真；这组断言只防将来异步化时丢计数，
     * 不代表已证明并发安全。
     */
    write([
      { id: 'm_c1', type: 'user', title: '并发1', body: 'x', createdAt: base, updatedAt: base },
      { id: 'm_c2', type: 'user', title: '并发2', body: 'x', createdAt: base, updatedAt: base }
    ])
    await Promise.all([
      B.tools.memoryReadTool({ ids: ['m_c1'] }, ctxOf()),
      B.tools.memoryReadTool({ ids: ['m_c2'] }, ctxOf())
    ])
    es = B.mem.listMemories(G)
    ok(
      es.find((x) => x.id === 'm_c1').usedCount === 1 && es.find((x) => x.id === 'm_c2').usedCount === 1,
      '16 前置守卫（当前同步串行）两次读同一层两条计数都累计',
      es.map((x) => [x.id, x.usedCount])
    )
  }

  if (scenario === 'prompt') {
    // 决策④：归档路径写进系统提示词（不进记忆预算），措辞不提没移植的 memory_recall。
    const G = B.mem.GLOBAL_SCOPE
    const all = B.prompt.memoryPromptSection(access(), home).join('\n')
    ok(all.includes('遗忘区'), '10 提示词里讲了遗忘区（写满会搬走、原文不删）')
    ok(all.includes(B.mem.archivePath(G)), '10 提示词里给出了全局归档的绝对路径', B.mem.archivePath(G))
    ok(
      all.includes(B.mem.archivePath({ kind: 'role', personaId: 'test' })) &&
        all.includes(B.mem.archivePath({ kind: 'project', root: home })),
      '10 可写的角色 / 项目层也各给一条路径'
    )
    ok(!/memory_recall/.test(all), '10 提示词不提没移植的 memory_recall（改为 read_file 按路径看）')
    ok(/read_file/.test(all), '10 提示词指明了用 read_file 查原文')
    // 只读层不该出现路径：本次执行压根不会往那一层搬东西
    const ro = B.prompt.memoryPromptSection(access({ global: 'ro' }), home).join('\n')
    ok(!ro.includes(B.mem.archivePath(G)), '10 全局只读时不给全局归档路径（避免模型去改只读层）')
  }

  console.log(`子进程结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  process.exit(fails.length ? 1 : 0)
}

// ───────────────────────── 父进程：编排 + 反向验证 ─────────────────────────

function runChild(scenario, mutant) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `deva-memarch-${scenario}-`))
  const r = spawnSync(process.execPath, [__filename], {
    env: { ...process.env, CHECK_MEM_SCENARIO: scenario, CHECK_MEM_MUTANT: mutant || 'none', DEVA_HOME: home },
    encoding: 'utf8'
  })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  fs.rmSync(home, { recursive: true, force: true })
  return { code: r.status, out }
}

async function parent() {
  if (!fs.existsSync(STUB)) {
    console.error(`缺 electron 桩：${STUB}`)
    process.exit(2)
  }
  for (const m of Object.keys(MUTANTS)) {
    try {
      await build(m)
    } catch (e) {
      console.error(`突变体 ${m} 打包失败：${e && e.message ? e.message : e}`)
      process.exit(2)
    }
  }

  let pass = 0
  const fails = []
  const ok = (cond, name, detail) => {
    if (cond) {
      pass++
      console.log('PASS  ' + name)
    } else {
      fails.push(name)
      console.log(`FAIL  ${name}${detail !== undefined ? '  → ' + String(detail).slice(0, 600) : ''}`)
    }
  }

  for (const scenario of ['full', 'fresh', 'guard', 'role', 'usage', 'prompt']) {
    const r = runChild(scenario, 'none')
    const bad = r.out.split('\n').filter((l) => l.startsWith('FAIL '))
    ok(r.code === 0 && bad.length === 0, `${scenario}: 全部通过`, bad.join(' / '))
    // 顺便把子进程的 PASS 行汇总上来，避免父层只报一条「全部通过」看不出覆盖面
    for (const line of r.out.split('\n')) if (line.startsWith('PASS ')) console.log('  · ' + line.slice(5))
  }

  // 反向验证 ①：挑选顺序反了 → 判据 6a / 6b 必须变红
  const rev = runChild('fresh', 'rev')
  ok(/FAIL {2}6a/.test(rev.out), '9 反向验证：挑选顺序反了 → 6a（最久没被用过 / 更新过先走）变红', rev.out.slice(0, 400))
  ok(/FAIL {2}6b/.test(rev.out), '9 反向验证：挑选顺序反了 → 6b（新鲜期排最后）变红', rev.out.slice(0, 400))

  // 反向验证 ②：归档时截断正文 → 判据 3 必须变红
  const trunc = runChild('full', 'trunc')
  ok(/FAIL {2}3 被搬条目原文逐字/.test(trunc.out), '9 反向验证：归档截断正文 → 判据 3（原文逐字）变红', trunc.out.slice(0, 400))

  // 反向验证 ③：排序退回只按 updatedAt → 判据 11d / 13 必须变红
  const updOnly = runChild('usage', 'updated-only')
  ok(/FAIL {2}11d /.test(updOnly.out), '9 反向验证：排序只看 updatedAt → 11d（读过更靠后）变红', updOnly.out.slice(0, 400))
  ok(/FAIL {2}13 /.test(updOnly.out), '9 反向验证：排序只看 updatedAt → 13（50 条集合）变红', updOnly.out.slice(0, 400))

  // 反向验证 ④：parseEntry 丢使用字段 → 判据 11a / 15a 必须变红
  const dropUse = runChild('usage', 'drop-use-fields')
  ok(/FAIL {2}11a /.test(dropUse.out), '9 反向验证：parseEntry 丢字段 → 11a（记录用例）变红', dropUse.out.slice(0, 400))
  ok(/FAIL {2}15a /.test(dropUse.out), '9 反向验证：parseEntry 丢字段 → 15a（连读计数）变红', dropUse.out.slice(0, 400))

  // 突变体自己也要能被识别：没匹配到目标代码时 build 会抛错，前面已拦。
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  process.exit(fails.length ? 1 : 0)
}

if (process.env.CHECK_MEM_SCENARIO) child()
else parent()