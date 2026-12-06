/**
 * 判据：memory_write 写满时「搬进遗忘区」而不是拒写 / 调模型归纳。
 *
 * 背景（issue #61 的最小移植）：旧版写满会同步调模型归纳（最坏 90 秒 ×2），拒写文案又引导模型
 * 「删几条再写」，实测一次写记忆能卡 5~6 分钟。现在改成同步的纯文件操作：把最久未更新的旧条目整条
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
 *   6. 排序守「最久未更新先走 + 最近 3 天更新过的排最后」
 *   7. 三态读守卫：文件读不出来时拒写、坏文件一个字节不动
 *   8. 角色层同样成立，索引是 `r_archive`、归档是每角色一份
 *   9. 反向验证（见上）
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
  trunc: (src) => src.replace('body: v.body,', 'body: String(v.body).slice(0, 5),')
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
              b.onLoad({ filter: /memory-archive\.ts$/ }, (args) => {
                // 只改真的源文件：entry.ts 也在 `check-memory-archive/` 目录下，滤太松会连它一起命中。
                if (!/[\\/]services[\\/]memory-archive\.ts$/.test(args.path)) return undefined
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
    ok(gone.includes('m_old00001'), '6a 被搬走的含最久未更新的那条', gone)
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

  for (const scenario of ['full', 'fresh', 'guard', 'role', 'prompt']) {
    const r = runChild(scenario, 'none')
    const bad = r.out.split('\n').filter((l) => l.startsWith('FAIL '))
    ok(r.code === 0 && bad.length === 0, `${scenario}: 全部通过`, bad.join(' / '))
    // 顺便把子进程的 PASS 行汇总上来，避免父层只报一条「全部通过」看不出覆盖面
    for (const line of r.out.split('\n')) if (line.startsWith('PASS ')) console.log('  · ' + line.slice(5))
  }

  // 反向验证 ①：挑选顺序反了 → 判据 6a / 6b 必须变红
  const rev = runChild('fresh', 'rev')
  ok(/FAIL {2}6a/.test(rev.out), '9 反向验证：挑选顺序反了 → 6a（最久未更新先走）变红', rev.out.slice(0, 400))
  ok(/FAIL {2}6b/.test(rev.out), '9 反向验证：挑选顺序反了 → 6b（新鲜期排最后）变红', rev.out.slice(0, 400))

  // 反向验证 ②：归档时截断正文 → 判据 3 必须变红
  const trunc = runChild('full', 'trunc')
  ok(/FAIL {2}3 被搬条目原文逐字/.test(trunc.out), '9 反向验证：归档截断正文 → 判据 3（原文逐字）变红', trunc.out.slice(0, 400))

  // 突变体自己也要能被识别：没匹配到目标代码时 build 会抛错，前面已拦。
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  process.exit(fails.length ? 1 : 0)
}

if (process.env.CHECK_MEM_SCENARIO) child()
else parent()