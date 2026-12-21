#!/usr/bin/env node
/**
 * 判据：#29 功能点独立成字段（主进程部分：协议 + 白名单 + 迁移 + AI 读取 + 局部写入口）。
 *
 * ## 守什么
 *
 *  1. **迁移**：描述正文里 3 条 `- [ ]` → `features` 3 条、描述里那 3 行没了、`board.json.bak-*` 存在；
 *  2. **幂等**：再启动一次不变、不多备份（features 的 id 也不变，不许重铸）；
 *  3. **白名单**：带 `features` 的卡连续载入 2 次、中间 `persist()` 一次，字段仍在
 *     （专防 `BOARD_CARD_KNOWN_KEYS` 漏加 —— 本仓丢过 `projectId` / `verifications` 两次）；
 *  4. **AI 读取**：`board_get` 输出含 `## 功能点`，三态分别打成 `[x]` / `[ ]` / `[~] …（已废弃：…）`；
 *  5. **按 id 局部改**：勾中间一条只变那条；删掉中间一条再勾另一条，仍改对条目（下标会指错）；
 *  6. **边界**：围栏代码块里的 `- [ ]` 不迁；迁完描述为空 → `description` 消失；`features` 有值不再迁。
 *
 * ## 为什么要一个场景一个子进程
 *
 * `board-store.ts` 是 `let loaded = false` 的**模块级懒加载**：同一个进程里第二次 `ensureLoaded`
 * 直接 return，「再启动一次」根本验不到。所以每个场景由父进程 spawn 一个子进程跑。
 *
 * ## 反向（`--break`）
 *
 *  - `--break=normalize`：摘掉 `normalizeCard` return 里 features 那一行输出——**白名单只负责告警、
 *    不负责保留字段**，所以真丢字段的是这一行（漏了它才是静默丢，本仓丢过 `projectId` / `verifications`）
 *    → 判据 3 必红；
 *  - `--break=idem`：迁移时**不删描述里的行** + 去掉「features 有值就跳过」守卫
 *    → 第二次载入会再迁一遍（重复条目），判据 1 的「描述里那几行没了」与判据 2 都必红；
 *  - `--break=ipc`：`toggleFeature` 改成按数组下标 [0] 改（不按 id）
 *    → 判据 5 的「只变那一条」必红。
 *
 * 用法：
 *   node .deva/qa/check-feature-points-fields.cjs
 *   node .deva/qa/check-feature-points-fields.cjs --break=whitelist
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SVC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'feature-points-fields')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CHILD = (() => {
  const i = process.argv.indexOf('--child')
  return i >= 0 ? process.argv[i + 1] : ''
})()

const NOW = 1700000000000
const card = (id, seq, over) => ({
  id,
  seq,
  title: '卡 ' + seq,
  kind: 'req',
  column: 'building',
  projectId: 'p1',
  draft: false,
  createdAt: NOW,
  updatedAt: NOW,
  enteredColumnAt: NOW,
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  claims: [],
  creator: { id: 'user', name: '本机用户' },
  ...over
})
const writeBoard = (file, cards) =>
  fs.writeFileSync(file, JSON.stringify({ version: 1, projects: [{ id: 'p1', name: 'P' }], cards }, null, 2))
const readBoard = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

/* ── 打包（可带破坏）────────────────────────────────────────────────────── */
function bundle(entrySrc, tag) {
  const patches = {
    normalize: (src) => src.replace('...(features && features.length ? { features } : {}),', ''),
    idem: (src) =>
      src
        /* 两处都要去掉：`pendingFeatureMigrations` 的预检 + `migrateFeaturesIntoFields` 的主守卫。
           只去一处的话第二次载入「预检说有活、迁移又跳过」——只多备份，不会真重迁。 */
        .split('if (c.features && c.features.length) continue')
        .join('')
        .replace("const rest = removeDescriptionLines(c.description ?? '', lines)", 'const rest = c.description'),
    ipc: (src) =>
      src.replace(
        "const hit = findFeature(c, featureId)\n  if (!hit) return notFound(featureId)\n  if (hit.fp.status === 'dropped')",
        "const hit = c.features?.length ? { index: 0, fp: c.features[0] } : undefined\n  if (!hit) return notFound(featureId)\n  if (hit.fp.status === 'dropped')"
      )
  }
  const plugin = {
    name: 'break',
    setup(build) {
      build.onLoad({ filter: /(board-normalize|board-features)\.ts$/ }, (args) => {
        let contents = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'normalize' && args.path.endsWith('board-normalize.ts')) contents = patches.normalize(contents)
        if (BREAK === 'idem' && args.path.endsWith('board-features.ts')) contents = patches.idem(contents)
        if (BREAK === 'ipc' && args.path.endsWith('board-features.ts')) contents = patches.ipc(contents)
        return { contents, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${tag}-${process.pid}.ts`)
  fs.writeFileSync(entry, entrySrc)
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  return esbuild
    .build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'silent',
      alias: { electron: STUB },
      plugins: BREAK ? [plugin] : [],
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    .then((b) => {
      const Module = require('module')
      const m = new Module()
      m._compile(b.outputFiles[0].text, path.join(OUT, `bundle-${tag}.cjs`))
      return m.exports
    })
    .finally(() => {
      try {
        fs.unlinkSync(entry)
      } catch {
        /* ignore */
      }
    })
}

const loadStore = () =>
  bundle(
    `export * from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n` +
      `export * from ${JSON.stringify(path.join(SVC, 'board-features.ts'))}\n`,
    'store'
  )

/* ── 子进程场景 ──────────────────────────────────────────────────────────── */
async function runChild(name) {
  const home = process.env.DEVA_HOME
  const boardFile = path.join(home, 'board.json')
  const backups = () => fs.readdirSync(home).filter((f) => f.startsWith('board.json.bak-')).sort()
  let pass = 0
  let fail = 0
  const assert = (n, cond, d) => {
    if (cond) {
      pass++
      console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
    } else {
      fail++
      console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
    }
  }

  if (name === 'migrate-1') {
    const M = await loadStore()
    const n = backups().length
    M.ensureLoaded()
    const c1 = M.getCard('card-migrate')
    const c2 = M.getCard('card-empty-after')
    const c3 = M.getCard('card-fence')
    const c4 = M.getCard('card-no-overwrite')
    assert('① 迁移：3 条任务 → features 3 条', c1?.features?.length === 3, String(c1?.features?.length))
    assert('① 迁移：勾选态映射成 done/todo', c1?.features?.[0]?.status === 'done' && c1?.features?.[1]?.status === 'todo', JSON.stringify(c1?.features?.map((f) => f.status)))
    assert('① 迁移：id 是 fp_ 前缀且互不相同', (c1?.features ?? []).every((f) => /^fp_/.test(f.id)) && new Set((c1?.features ?? []).map((f) => f.id)).size === 3)
    assert('① 迁移：描述里那 3 行没了', !/- \[[ xX]\]/.test(c1?.description ?? ''), JSON.stringify(c1?.description))
    /*
     * 迁移会新增两份 `.bak-`：#29 迁移自己的那份 + #85 落盘前备份那份（`persist()` 写前备份）。
     * 所以这里不再钉「恰好 +1」，改钉「新增的备份里有一份留着迁移前的 `- [ ]` 原文」。
     */
    const added = backups().slice(n)
    const keptOriginal = added.some((f) => fs.readFileSync(path.join(home, f), 'utf8').includes('- [ ]'))
    assert('① 迁移：原文件备份存在（新增备份含迁移前的 - [ ] 原文）', added.length >= 1 && keptOriginal, `${n} → ${backups().length}`)
    assert('⑥ 迁完描述为空 → description 消失', c2 && !('description' in c2), JSON.stringify(c2?.description))
    assert('⑥ 围栏代码块里的 - [ ] 不迁', (c3?.features?.length ?? 0) === 0 && (c3?.description ?? '').includes('- [ ]'), String(c3?.features?.length))
    assert('⑥ features 有值 + 描述又有 - [ ] → 不再迁', (c4?.features?.length ?? 0) === 1 && (c4?.description ?? '').includes('- [ ]'), String(c4?.features?.length))
  }

  if (name === 'migrate-2') {
    const M = await loadStore()
    const before = backups().length
    const ids = readBoard(boardFile).cards.find((c) => c.id === 'card-migrate').features.map((f) => f.id)
    M.ensureLoaded()
    const after = readBoard(boardFile).cards.find((c) => c.id === 'card-migrate').features.map((f) => f.id)
    assert('② 幂等：再启动一次 features 仍 3 条、id 不变', after.length === 3 && JSON.stringify(after) === JSON.stringify(ids), `${ids.length} → ${after.length}`)
    assert('② 幂等：不多备份', backups().length === before, `${before} → ${backups().length}`)
  }

  if (name === 'whitelist-1') {
    const M = await loadStore()
    M.ensureLoaded()
    const c = M.getCard('card-keep')
    assert('③ 白名单：features 读得进内存', c?.features?.length === 3, String(c?.features?.length))
    M.persist()
    const disk = readBoard(boardFile).cards.find((x) => x.id === 'card-keep')
    assert('③ 白名单：persist 之后磁盘上仍有 features', disk?.features?.length === 3, String(disk?.features?.length))
  }

  if (name === 'whitelist-2') {
    const M = await loadStore()
    M.ensureLoaded()
    const c = M.getCard('card-keep')
    assert('③ 白名单：第二次启动 features 仍在（漏加白名单这里就没了）', c?.features?.length === 3, String(c?.features?.length))
    assert('③ 白名单：dropReason 只在 dropped 上保留', c?.features?.[1]?.dropReason === '接口不稳' && !('dropReason' in (c?.features?.[0] ?? {})), JSON.stringify(c?.features?.map((f) => f.dropReason)))
  }

  if (name === 'board-get') {
    const M = await bundle(
      `export * from ${JSON.stringify(path.join(SVC, 'tools.ts'))}\n`,
      'tools'
    )
    const r = await M.executeTool('board_get', { cardId: 'card-keep' }, { workspaceRoot: home, memoryScopeRoot: home })
    const text = String(r.content ?? '')
    assert('④ board_get 输出含 ## 功能点', text.includes('## 功能点'), text.split('\n').find((l) => l.includes('功能点')) ?? '')
    assert('④ done 打成 - [x]', /- \[x] .*第一条/.test(text), text.split('\n').find((l) => l.includes('第一条')) ?? '')
    assert('④ todo 打成 - [ ]', /- \[ ] .*第二条/.test(text), text.split('\n').find((l) => l.includes('第二条')) ?? '')
    assert('④ dropped 打成 - [~] 且带废弃原因', /- \[~] .*废弃那条.*（已废弃：接口不稳）/.test(text), text.split('\n').find((l) => l.includes('废弃那条')) ?? '')
    assert('④ 进度按 (done+dropped)/total', text.includes('## 功能点（2/3）'), text.split('\n').find((l) => l.startsWith('## 功能点')) ?? '')
  }

  if (name === 'ipc') {
    const M = await bundle(
      `export * as ipc from ${JSON.stringify(path.join(SVC, 'board-ipc.ts'))}\n` +
        `export * as stub from ${JSON.stringify(STUB)}\n` +
        `export * as store from ${JSON.stringify(path.join(SVC, 'board-store.ts'))}\n`,
      'ipc'
    )
    M.ipc.registerBoardIpc(() => M.stub.__test.makeWindow('main'))
    const h = M.stub.__test.ipcHandlers
    const call = (cardId, action) => h.get('taskboard:feature-write')(null, cardId, action)
    const diskFeatures = () => readBoard(boardFile).cards.find((c) => c.id === 'card-ipc').features

    const r1 = call('card-ipc', { action: 'toggle', id: 'fp_b' })
    const f1 = diskFeatures()
    assert('⑤ 按 id 勾中间一条：写成功', r1.ok === true, JSON.stringify(r1).slice(0, 80))
    assert('⑤ 只变那一条（a 未动、b done、c 未动）', f1[0].status === 'todo' && f1[1].status === 'done' && f1[2].status === 'todo', JSON.stringify(f1.map((f) => f.status)))

    const r2 = call('card-ipc', { action: 'remove', id: 'fp_a' })
    assert('⑤ 删一条成功', r2.ok === true && diskFeatures().length === 2, String(diskFeatures().length))
    /* 删掉中间之后下标全前移：这时候按下标改就会改错条目。 */
    call('card-ipc', { action: 'toggle', id: 'fp_c' })
    const f3 = diskFeatures()
    assert('⑤ 删中间一条再勾另一条：仍按 id 改对（不是按下标）', f3.length === 2 && f3.find((f) => f.id === 'fp_c').status === 'done' && f3.find((f) => f.id === 'fp_b').status === 'done', JSON.stringify(f3.map((f) => `${f.id}:${f.status}`)))

    const r4 = call('card-ipc', { action: 'set-status', id: 'fp_b', status: 'dropped', dropReason: '接口不稳' })
    assert('⑤ 设「不做」+ 原因', r4.ok === true && diskFeatures().find((f) => f.id === 'fp_b').dropReason === '接口不稳', JSON.stringify(diskFeatures().map((f) => f.dropReason)))
    const r5 = call('card-ipc', { action: 'set-status', id: 'fp_b', status: 'done' })
    assert('⑤ 从 dropped 复活会清掉 dropReason', r5.ok === true && !('dropReason' in diskFeatures().find((f) => f.id === 'fp_b')), JSON.stringify(diskFeatures().find((f) => f.id === 'fp_b')))
    const r6 = call('card-ipc', { action: 'add', text: '新加一条' })
    assert('⑤ 加一条成功', r6.ok === true && diskFeatures().length === 3, String(diskFeatures().length))
    const r7 = call('card-ipc', { action: 'nope' })
    assert('⑤ 不认识的操作 → invalid（不静默成功）', r7.ok === false && r7.reason === 'invalid', JSON.stringify(r7).slice(0, 60))
  }

  console.log(`  〔${name}〕PASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}

/* ── 父进程：造夹具 + spawn ─────────────────────────────────────────────── */
function main() {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-fp-'))
  const HOMES = {}
  const mkHome = (name) => {
    const home = path.join(ROOT, name)
    fs.mkdirSync(path.join(home, 'data', 'chats'), { recursive: true })
    HOMES[name] = home
    return home
  }

  const h1 = mkHome('migrate')
  writeBoard(path.join(h1, 'board.json'), [
    card('card-migrate', 1, { description: '先看现状。\n\n- [x] 第一条已完成\n- [ ] 第二条待办\n- [x] 第三条已完成\n\n尾巴一段。' }),
    card('card-empty-after', 2, { description: '- [ ] 只这一条' }),
    card('card-fence', 3, { description: '示例：\n\n```md\n- [ ] 这是代码块里的示例\n```\n' }),
    card('card-no-overwrite', 4, { features: [{ id: 'fp_x', text: '已有字段', status: 'todo' }], description: '- [ ] 用户后手写进正文的' })
  ])

  const h2 = mkHome('whitelist')
  writeBoard(path.join(h2, 'board.json'), [
    card('card-keep', 5, {
      features: [
        { id: 'fp_a', text: '第一条', status: 'done' },
        { id: 'fp_b', text: '废弃那条', status: 'dropped', dropReason: '接口不稳' },
        { id: 'fp_c', text: '第二条', status: 'todo' }
      ],
      description: '纯文本，不含任务列表。'
    })
  ])

  const h3 = mkHome('ipc')
  writeBoard(path.join(h3, 'board.json'), [
    card('card-ipc', 6, {
      features: [
        { id: 'fp_a', text: 'A', status: 'todo' },
        { id: 'fp_b', text: 'B', status: 'todo' },
        { id: 'fp_c', text: 'C', status: 'todo' }
      ]
    })
  ])

  const plan = [
    ['migrate-1', h1],
    ['migrate-2', h1],
    ['whitelist-1', h2],
    ['whitelist-2', h2],
    ['board-get', h2],
    ['ipc', h3]
  ]
  let bad = 0
  for (const [name, home] of plan) {
    const { execFileSync } = require('child_process')
    try {
      const out = execFileSync(process.execPath, [__filename, '--child', name, ...(BREAK ? [`--break=${BREAK}`] : [])], {
        env: { ...process.env, DEVA_HOME: home, TEST_HOME: home, TEST_APPDATA: path.join(ROOT, 'app'), TEST_TMP: ROOT },
        encoding: 'utf8',
        stdio: 'pipe'
      })
      process.stdout.write(out)
    } catch (e) {
      bad++
      process.stdout.write(String(e.stdout ?? ''))
      process.stdout.write(String(e.stderr ?? '').split('\n').slice(0, 6).join('\n') + '\n')
    }
  }

  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }

  if (BREAK) {
    const effective = bad > 0
    console.log(`\n反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}：${bad} 个场景变红`)
    process.exit(effective ? 0 : 1)
  }
  console.log(`\n结果：${bad ? 'FAIL' : 'PASS'}（${bad} 个场景失败）`)
  process.exit(bad ? 1 : 0)
}

if (CHILD) runChild(CHILD)
else main()