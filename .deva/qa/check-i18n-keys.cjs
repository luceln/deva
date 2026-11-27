/**
 * i18n 结构校验：**我们二开词条的 key 必须都还在**，并且**任何新增都得说清来源**。
 *
 * 背景：`MessageTree` 是索引签名（`[key: string]: string | MessageTree`），少写一个 key 编译器完全不报；
 * 这与 preload 那次「删掉方法 tsc 仍通过」是同一类静默失效。所以这里不依赖编译器，直接加载模块、
 * 把嵌套字典摊平成点分 key 再比对。
 *
 * ## 判定规则（三条，按顺序）
 *
 * 1. `missing`（基线里有、现在没了）→ **判失败**。我们自己的词条被谁删了。
 * 2. `extra` 落在**二开子树**下 → **判失败**，文案写明「跑 --write-baseline」。
 *    这类是我们自己新加的词条忘了登记，`cf.wtpick.reason.*` 那 6 个就是这么漏掉的。
 * 3. `extra` 不在二开子树下 → 看它在**上游键快照**里有没有：
 *    - 有 → 上游合并带来的新增，只报个数、不拦截（拦它等于让合并上游变难，与本文目的相反）。
 *    - 没有 → **判失败**。这是「新增但没有任何来源」的孤儿键：既不是二开子树（说明 fork.ts
 *      没登记），也不在上游（说明不是上游带来的）。它只能是我们自己加的，只是加错了地方。
 *
 * ## 规则 3 为什么必要（这是本判据最容易被绕过的地方）
 *
 * 只按「二开子树」分流，**漏账口子会从 `cf.wtpick` 挪到 `cf.*` 直属区**：`cf` 下有 125 个直属键，
 * 按子树规则 `cf` 顶层不可能是二开子树（见下），于是在 `cf.` 下新增键永远不会被判红。
 * 而实测上游最近 80 个提交就在 `cf.*` 下新增了 24 个键（`cf.memTitle` / `cf.multiSelect` /
 * `cf.fWorkspace` / `cf.wsChange`…）——这一层是**上游真在演进**的地方，洞是真的会漏东西。
 * 规则 3 不看「key 住哪」，只看「这个 key 有没有来源」，所以住在哪都堵得住。
 *
 * 本轮实测（写这条规则时的账面）：当前有 421 个键在上游快照里没有，其中 326 个在 `fork.ts` 里
 * （规则 2 管），95 个既不在 `fork.ts` 也不在上游（`chat.dispatch.*` 26 / `cf.modelSwap.*` 45 /
 * `cf.profile.*` 3 / `cf.insert.files` 1 / `cf.wtpick` 18 / `extensions.skillSharedTip`、
 * `chat.tool.completed`）——这 95 个就是规则 3 要抓的存量。它们**当天就在基线里**，所以改为
 * **只对新增开口**：基线里的 key 是既成事实，不回溯判红（见下「存量不回溯」）。
 *
 * ## 二开子树怎么取
 *
 * 不写死名单（`fork.ts` 顶部注释只说 `settings.import` 与 `cf.wt` 两棵，实际是 5 棵，名单一写就漏）。
 * 从 `fork.ts` 的 `forkZhCN` / `forkEn` 两个导出**现解析**：先 `flatten` 剥掉语言层、取叶子，
 * 再取每个叶子的**最上层祖先前缀**。实测得到 5 棵：`cf.backup` / `cf.hf` / `cf.wt` / `cf.wtpick` /
 * `settings.import`。
 *
 * **必须剥语言层**：`forkZhCN` / `forkEn` 各自摊平后前缀本身就是 `settings.*` / `cf.*`；
 * 若把两棵导出对象当成两棵子树直接摊平，会得到 700 来个「子树」，等于把整棵 `cf` / `settings`
 * 都算成二开，上游新增全被误判。
 *
 * **只取最上层，不再展开下层**：`cf.wtpick` 整个归二开（`fork.ts` 里就是 `cf.wtpick.reason.*`），
 * 所以在它下面新增任何键判红都是**正确行为**，不是缺陷——不要为此放宽。
 *
 * ## 为什么不拿 `git show HEAD:` 当「原版」
 *
 * 两个理由，任一都足以否掉：
 * - **语义错**：`HEAD` 是本仓的上一版，**已经包含我们自己的提交**。实测 `HEAD:messages.ts` 里
 *   `cf.wtpick.reason.add-failed`、`cf.modelSwap.title`、`chat.dispatch.title` 全都在（1780 键，
 *   与工作区一致）。拿它当「原版」，等于把二开新增全部算成上游。
 * - **时点错**：判据要回答的是「新增的键该不该登记」，`HEAD` 版本随提交移动，同一份改动的结论
 *   会随提交时机变化（提交前判红、提交后自动变绿），这正是要堵的「忘了跑也不红」。
 * 所以用**入库的上游键快照**。更新方式：`node .deva/qa/check-i18n-keys.cjs --write-upstream-baseline`，
 * 在**合完上游那一次提交**之后跑（见下）。
 *
 * ## 存量不回溯
 *
 * 上面那 95 个孤儿键从今天起就是基线里的既有项，**不判红**（否则这条判据一上线就红 95 条，
 * 谁都会顺手把它关掉）。做法：只有 `extra`（不在基线里）才进入规则 2 / 3 的分流。
 * 打开这个口子的代价写在 `notes/` 里，不藏在这里。要清存量，按下面的「清理方式」逐棵搬。
 *
 * ## 基线之外只放宽一处
 *
 * **只比 key 集合，不比文案值**（基线存的是排序后的 key 数组）。存了值就意味着以后谁正常改一句
 * 文案都会红。真要核对「搬运时有没有手滑改文案」，手动跑一次 `--verify-values`
 * （值快照存本地、不入库、不进 CI）。
 *
 * 用法：
 *   node .deva/qa/check-i18n-keys.cjs                       # 默认：三条规则都生效（CI 与 driver 用这个）
 *   node .deva/qa/check-i18n-keys.cjs --write-baseline      # 我们有意增删二开词条后跑（见下）
 *   node .deva/qa/check-i18n-keys.cjs --write-upstream-baseline # 合完上游后跑，更新上游键快照
 *   node .deva/qa/check-i18n-keys.cjs --write-values        # 写本地值快照（.i18n-values.local.json，已忽略）
 *   node .deva/qa/check-i18n-keys.cjs --verify-values       # 逐字比对本地值快照（一次性核对，默认不跑）
 *
 * `--write-baseline` 什么时候需要：**我们自己**增删了词条就**必须**重跑，不跑门禁会红——这正是本判据
 * 想要的。上游合并带来的新增词条**不需要**跑它（它们在二开子树之外、且在上游快照里），
 * **但合完上游要跑 `--write-upstream-baseline`**，把新带上来的上游键记进快照。
 * 换句话说：看到规则 2 / 3 判红，说明确实漏跑了，不是判据太严。
 *
 * ## 清理方式（那 95 个存量孤儿）
 *
 * 按棵搬进 `fork.ts`，一次一棵、一个提交：`cf.modelSwap`（45）→ `chat.dispatch`（26）→
 * `cf.wtpick` 直属（18）→ `cf.profile`（3）→ 其余 3 个散键。搬完一棵跑一次 `--write-baseline`。
 *
 * 探针与真实使用路径一致：esbuild 把 messages.ts / fork.ts 各打成一个 CJS 包，在 Node 里 require 后读导出。
 * 不给产品代码加任何只供测试用的导出。
 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const esbuild = require('esbuild')

const QA = __dirname
const ROOT = path.resolve(QA, '..', '..')
const ENTRY = path.join(ROOT, 'apps', 'desktop', 'src', 'renderer', 'src', 'i18n', 'messages.ts')
/** 二开独有词条的唯一来源：子树从它的 `forkZhCN` / `forkEn` 现解析，不写死名单。 */
const FORK_ENTRY = path.join(ROOT, 'apps', 'desktop', 'src', 'renderer', 'src', 'i18n', 'fork.ts')
/** 入库的结构基线：只有 key 名，没有文案值。 */
const BASELINE = path.join(QA, 'i18n-keys.baseline.json')
/**
 * 入库的上游键快照：上游（`origin` 上游 / `upstream-mirror` 分支）那一份 `messages.ts` 的 key 集合。
 * 用来判「一个 extra 键是不是上游带来的」。为什么不用 `git show HEAD:`——见文件头。
 */
const UPSTREAM = path.join(QA, 'i18n-upstream-keys.json')
/** 本地值快照：只用于手动 `--verify-values`，不入库、不进 CI。 */
const VALUES = path.join(QA, 'i18n-values.local.json')

/** 递归摊平：`{ a: { b: 'x' } }` → `{ 'a.b': 'x' }`。空对象记成一个哨兵值，便于比对结构。 */
function flatten(node, prefix = '', out = {}) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    out[prefix] = JSON.stringify(node)
    return out
  }
  const keys = Object.keys(node)
  if (!keys.length) out[prefix] = '<empty-object>'
  for (const k of keys) flatten(node[k], prefix ? `${prefix}.${k}` : k, out)
  return out
}

/** 加载 messages.ts，返回 { 'zh-CN': {点分key: 值}, en: {...} }。 */
function collect() {
  const mod = requireBundled(ENTRY)
  const out = {}
  for (const locale of Object.keys(mod.messages)) out[locale] = flatten(mod.messages[locale])
  return out
}

/** 排序稳定的 key 集合（入库形态：只有 key，没有值）。 */
const keySets = (flat) => {
  const out = {}
  for (const locale of Object.keys(flat).sort()) out[locale] = Object.keys(flat[locale]).sort()
  return out
}

/**
 * 把模块打成 CJS 包、require 出来。打完立刻删临时文件。
 *
 * 临时文件名**必须**带上 entry 的路径特征与会话内序号，两个都要：
 *  - 只带序号：不同 entry 两次调用若碰巧撞在同一序号上，`require` 会命中上一次的缓存，
 *    拿到的还是另一个文件的打包结果（实测踩过：探针换文件后判据仍读旧内容，判据假绿）。
 *  - 只带 entry 名：同一个 entry 被调两次（如 messages.ts 与它的副本指同一路径）时文件名相同，
 *    同样命中缓存。所以用「路径 md5 前缀 + 递增序号」两段拼。
 */
let bundleSeq = 0
function requireBundled(entry) {
  const bundle = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent'
  })
  bundleSeq += 1
  const tag = require('node:crypto').createHash('sha1').update(path.resolve(entry)).digest('hex').slice(0, 8)
  const tmp = path.join(QA, `.i18n-probe-${tag}-${bundleSeq}-${process.pid}.cjs`)
  fs.writeFileSync(tmp, bundle.outputFiles[0].text)
  try {
    return require(tmp)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * 二开子树集合（`Set<'cf.backup' | 'cf.hf' | 'cf.wt' | 'cf.wtpick' | 'settings.import'>`）。
 *
 * 从 `fork.ts` 的 `forkZhCN` / `forkEn` 导出**现解析**，不写死名单——见文件头「二开子树怎么取」。
 * 取每个叶子的**最上层祖先前缀**（`cf.wtpick.reason.add-failed` → `cf.wtpick`）：
 * 子树下任意深度新增都判红，这正是想要的。
 *
 * 任何一个语言块解析不出叶子都直接抛错：静默返回空集合等于这条判据失效（`.deva/qa/AGENTS.md` 禁静默）。
 */
function collectForkSubtrees() {
  const mod = requireBundled(FORK_ENTRY)
  const exportsInFork = Object.keys(mod).filter((k) => mod[k] && typeof mod[k] === 'object')
  if (!exportsInFork.length) {
    throw new Error(`fork.ts 没有导出任何对象（实际导出：${Object.keys(mod).join(', ') || '无'}）`)
  }
  const subtrees = new Set()
  for (const name of exportsInFork) {
    const leaves = Object.keys(flatten(mod[name]))
    if (!leaves.length) throw new Error(`fork.ts 的导出 ${name} 解析出 0 个叶子`)
    for (const leaf of leaves) {
      const segs = leaf.split('.')
      // 只取最上层（2 段）前缀；1 段的叶子说明 fork.ts 里直接挂了顶层键，没有可用的子树，
      // 这种形状判不了，直接报出来让人决定，不静默放过。
      if (segs.length < 2) throw new Error(`fork.ts 里有 1 段的叶子（${leaf}），判据无法把它归成一棵子树`)
      subtrees.add(segs.slice(0, 2).join('.'))
    }
  }
  if (!subtrees.size) throw new Error('fork.ts 解析出的二开子树为空，判据无法区分二开与上游新增')
  return subtrees
}

/**
 * `key` 是否落在某个二开子树下（含子树本身那一层，如 key 正好是 `cf.wtpick`）。
 *
 * 判法与 `collectForkSubtrees` 的口径对称：子树都是 2 段前缀，所以判到 2 段为止。
 */
function inForkSubtree(key) {
  const segs = key.split('.')
  return segs.length >= 2 && forkSubtrees.has(segs.slice(0, 2).join('.'))
}

const argv = process.argv.slice(2)
const current = collect()

if (argv.includes('--write-baseline')) {
  const snapshot = keySets(current)
  fs.writeFileSync(BASELINE, `${JSON.stringify(snapshot, null, 2)}\n`)
  console.log(`baseline written: ${path.relative(ROOT, BASELINE)}`)
  for (const [loc, keys] of Object.entries(snapshot)) console.log(`  ${loc}: ${keys.length} keys`)
  process.exit(0)
}

/**
 * 更新上游键快照：从**纯上游镜像分支**读那棵不含 fork.ts 的 `messages.ts`，只取 key。
 *
 * ## 为什么只认 `upstream-mirror`
 *
 * 本仓的 `main` / `dev` / `origin/*` **全都含 `fork.ts`**，也就是全都带着二开历史——它们是
 * 「本仓的另一个时点」，不是上游。拿它们当上游源，等于把二开键算成上游，正好放过要抓的东西。
 * 实测 `main:messages.ts` 里确实没有 `cf.wtpick.reason.needs-confirm`（那 6 个键还没合进去），
 * 看起来"像"上游，但它只是老版本，一旦哪天合了二开就污染了。所以候选只留镜像分支。
 *
 * ## 为什么不用 `git show HEAD:`
 *
 * 见文件头「为什么不拿 git show HEAD: 当原版」：`HEAD` 已含我们自己的提交，语义上不是原版。
 *
 * ## 谁来跑
 *
 * **只在合完上游那次提交后，由维护者本地手动跑**（`upstream-mirror` 是本地分支）。
 * CI 不跑它，只读入库的 `i18n-upstream-keys.json`——这样 CI 完全不依赖 git 历史与分支，
 * 浅克隆也能用。取不到镜像就明确失败、不写文件，绝不静默写一份空快照。
 */
if (argv.includes('--write-upstream-baseline')) {
  const MSG_REL = 'apps/desktop/src/renderer/src/i18n/messages.ts'
  // 优先真正的远程上游（`upstream` remote 的 `main`），退回本地镜像分支。
  // 远程上游永远不含 fork.ts，是最可靠的原版来源。
  const candidates = ['upstream/main', 'upstream-mirror']
  let used = null
  let src = null
  for (const ref of candidates) {
    try {
      src = execFileSync('git', ['show', `${ref}:${MSG_REL}`], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
      })
      used = ref
      break
    } catch {
      /* 这个 ref 不存在或没有这个文件，试下一个 */
    }
  }
  if (!used) {
    console.error('拿不到上游 messages.ts：试过 ' + candidates.join(' / '))
    console.error('先 git fetch 出上游镜像分支（upstream-mirror 必须是不含 fork.ts 的那一支）。')
    console.error('**没有写任何文件。**')
    process.exit(2)
  }
  // 上游那份文件只 import 了 shared/brand，和本仓结构一致，所以放到**同目录换名**再打包：
  // 相对 import 才能解析（拷到别处会报 Could not resolve，那会让整次快照变成空）。
  const tmpTs = path.join(path.dirname(ENTRY), `.__upstream-messages-${process.pid}.ts`)
  fs.writeFileSync(tmpTs, src)
  let mod
  try {
    mod = requireBundled(tmpTs)
  } finally {
    fs.rmSync(tmpTs, { force: true })
  }
  if (!mod.messages) {
    console.error(`上游 ${used} 的 messages.ts 没有导出 messages，**没有写任何文件**`)
    process.exit(2)
  }
  const snapshot = keySets(
    Object.fromEntries(Object.entries(mod.messages).map(([loc, tree]) => [loc, flatten(tree)]))
  )
  // 自证：上游那一份不该含二开叶子，含了就说明这个 ref 不是纯上游，拒绝写入。
  const forkLeaves = new Set()
  const forkMod = requireBundled(FORK_ENTRY)
  for (const name of Object.keys(forkMod)) {
    if (forkMod[name] && typeof forkMod[name] === 'object') {
      for (const leaf of Object.keys(flatten(forkMod[name]))) forkLeaves.add(leaf)
    }
  }
  const leaked = [...forkLeaves].filter((k) => (snapshot['zh-CN'] || []).includes(k))
  if (leaked.length) {
    console.error(`${used} 的 messages.ts 里出现了 ${leaked.length} 个二开叶子（如 ${leaked[0]}）`)
    console.error('它不是纯上游分支，**没有写任何文件**。换一个不含 fork.ts 的镜像分支。')
    process.exit(2)
  }
  fs.writeFileSync(UPSTREAM, `${JSON.stringify(snapshot, null, 2)}\n`)
  console.log(`upstream baseline written from ${used}: ${path.relative(ROOT, UPSTREAM)}`)
  for (const [loc, keys] of Object.entries(snapshot)) console.log(`  ${loc}: ${keys.length} keys`)
  console.log(`自证：上游快照里 0 个二开叶子（共比对 ${forkLeaves.size} 个）`)
  process.exit(0)
}

if (argv.includes('--write-values')) {
  const snapshot = {}
  for (const locale of Object.keys(current).sort()) {
    snapshot[locale] = {}
    for (const k of Object.keys(current[locale]).sort()) snapshot[locale][k] = current[locale][k]
  }
  fs.writeFileSync(VALUES, `${JSON.stringify(snapshot, null, 2)}\n`)
  console.log(`values snapshot written (local only): ${path.relative(ROOT, VALUES)}`)
  console.log('注意：这个文件不入库、不进 CI，只在手动核对「搬运有没有改文案」时用。')
  process.exit(0)
}

if (argv.includes('--verify-values')) {
  if (!fs.existsSync(VALUES)) {
    console.error(`没有值快照：${path.relative(ROOT, VALUES)}`)
    console.error('先跑 node .deva/qa/check-i18n-keys.cjs --write-values')
    process.exit(2)
  }
  const want = JSON.parse(fs.readFileSync(VALUES, 'utf8'))
  const problems = []
  for (const locale of Object.keys(want)) {
    const got = current[locale]
    if (!got) {
      problems.push(`${locale}: 整个语言块缺失`)
      continue
    }
    const changed = Object.keys(want[locale]).filter((k) => got[k] !== undefined && want[locale][k] !== got[k])
    for (const k of changed.slice(0, 20)) {
      problems.push(`${locale}.${k}\n      快照: ${want[locale][k]}\n      现在: ${got[k]}`)
    }
    if (changed.length > 20) problems.push(`${locale}: 另有 ${changed.length - 20} 个值不同，已省略`)
  }
  if (problems.length) {
    console.error('文案逐字比对失败（--verify-values）：')
    console.error(problems.join('\n'))
    process.exit(1)
  }
  console.log('文案逐字一致（--verify-values，本地一次性核对，不属于默认校验）')
  process.exit(0)
}

// 默认：只比 key 集合。文案值不参与比对——改文案不该让这条门禁变红。
//
// **三条判定**（全文见文件头）：
//  1. missing → 判失败；
//  2. extra 落在二开子树下 → 判失败（二开新增忘了登记基线）；
//  3. extra 不在二开子树下，且不在上游键快照里 → 判失败（新增却没有来源的孤儿键）。
//     其余 extra 是上游合并带来的，只报个数、不拦截。
// 三条都只对 `extra`（基线之外）生效：存量孤儿不回溯，见文件头「存量不回溯」。
const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
if (!fs.existsSync(UPSTREAM)) {
  console.error(`缺少上游键快照：${path.relative(ROOT, UPSTREAM)}`)
  console.error('先跑 node .deva/qa/check-i18n-keys.cjs --write-upstream-baseline')
  console.error('没有它就无法判断「新增的键是不是上游带来的」，**不能跳过这项直接放行**。')
  console.error('exit=2')
  process.exit(2)
}
const upstreamSnapshot = JSON.parse(fs.readFileSync(UPSTREAM, 'utf8'))
const forkSubtrees = collectForkSubtrees()
const problems = []
const upstreamAdded = []
let total = 0
for (const locale of Object.keys(baseline)) {
  const want = baseline[locale]
  const got = current[locale] ? Object.keys(current[locale]) : null
  if (!got) {
    problems.push(`${locale}: 整个语言块缺失`)
    continue
  }
  total += want.length
  const wantSet = new Set(want)
  const gotSet = new Set(got)
  const upstreamSet = new Set(upstreamSnapshot[locale] || [])
  const missing = want.filter((k) => !gotSet.has(k))
  const extra = got.filter((k) => !wantSet.has(k))
  // 一次分区，三个桶互斥且并集等于 extra。
  const inFork = []
  const orphan = []
  const fromUpstream = []
  for (const k of extra) {
    if (inForkSubtree(k)) inFork.push(k)
    else if (!upstreamSet.has(k)) orphan.push(k)
    else fromUpstream.push(k)
  }
  if (missing.length) problems.push(`${locale}: 少了 ${missing.length} 个 key\n    ${missing.join('\n    ')}`)
  if (inFork.length) {
    problems.push(
      `${locale}: 多了 ${inFork.length} 个二开词条但没登记基线（跑 --write-baseline）\n    ${inFork.join('\n    ')}`
    )
  }
  if (orphan.length) {
    problems.push(
      `${locale}: 多了 ${orphan.length} 个既不在二开子树、也不在上游快照里的键（新增没有来源）\n` +
        `    这多半是我们自己加的词条，但加在了 fork.ts 之外。要么搬进 fork.ts，要么跑 --write-baseline：\n    ${orphan.join('\n    ')}`
    )
  }
  if (fromUpstream.length) upstreamAdded.push(`${locale} +${fromUpstream.length}`)
}

if (problems.length) {
  console.error('i18n 结构校验失败：')
  console.error(problems.join('\n'))
  console.error(
    '\n（判三条：基线里的 key 是否都还在；二开子树下是否多了没登记基线的词条；' +
      '是否多了既不在二开子树也不在上游快照里的键。上游带来的新增只报个数、不拦截）'
  )
  console.error('exit=1')
  process.exit(1)
}
const countText = Object.keys(baseline)
  .map((l) => `${l}=${baseline[l].length}`)
  .join(', ')
const addedText = upstreamAdded.length ? `，另有 ${upstreamAdded.join(' / ')} 项上游新增（不拦截）` : ''
console.log(`  PASS i18n key 集合与基线一致 :: ${countText}（共 ${total}）${addedText}`)
