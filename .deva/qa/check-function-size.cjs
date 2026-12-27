#!/usr/bin/env node
/**
 * 函数大小棘轮（#208 功能点 1/2）—— 判据。
 *
 * ## 为什么要有
 *
 * `AGENTS.md:48` 写着「函数超过约 150 行或包含多个阶段时，按阶段拆成具名函数」，但没有任何检查。
 * 实测全仓 ≥150 行的函数 157 个（最大 `createMockApi` 3057 行在 `renderer/src/dev-mock/bridge.ts`）。
 * 规则只写在文档里对模型不算数，只有门能拦住。价值也不是「让人读得动」（本仓无人工 review），
 * 而是**判据挂得上**：一个 600 行的函数内部分支只能整段测，没有可判定的独立边界。
 *
 * ## 棘轮：只拦新增，存量全进基线
 *
 * 照 `.deva/qa/check-duplication.cjs:1-27` 的做法——阈值设成「有超长就红」，第一次跑就全红，
 * 然后所有人把这条关掉（jscpd 官方点名的坑）。所以：
 *   · `.function-size-baseline.json` 记下「已知的超阈值函数」→ `文件#函数名` : 当时的行数；
 *   · 之后**只报基线里没有的**；基线里已有的函数再长也不拦（长多少只打一行提示，不判红）。
 *     为什么增长不拦：卡面（#208）的验收口径是「只拦新增」；而且一旦拦增长，给老函数多写 3 行
 *     就红，会和「一上线全红」走到同一个结局。
 *   · `--update-baseline` 是唯一写基线的入口（有意保留 / 拆完之后重写）。
 *
 * ## 口径（改了这里要同步改注释与判据）
 *
 *   · 扫 `apps/desktop/src` 下 `.ts` / `.tsx`（跳过 `.d.ts`），不看 `node_modules` / `out` / `dist`。
 *   · 函数形态：function 声明 / 函数表达式 / 箭头函数 / 类方法 / 构造函数 / 对象字面量方法 /
 *     类属性上的箭头函数。**有函数体的才算**（重载签名、declare 不算）。
 *   · 行数 = `end.line - start.line + 1`，`getStart()` 起算（**不含**前面的 JSDoc 与空行，
 *     量的是代码本身）；嵌套函数各自独立计。
 *   · 阈值：`lines >= 150`（「约 150 行」落成可判定的 ≥150）。
 *   · 基线键 = `相对仓库路径#函数名`；同名函数在同一文件里按出现顺序加 `#2` `#3` 后缀。
 *     匿名函数用父上下文起名（`<cb:useMemo>`、`<anonymous>`），仍然重名的走同一套后缀规则。
 *   · 语法错误的文件：**跳过并说明原因**（第几行、什么错），不参与超长判定，也不算「新增」。
 *
 * ## 不做什么（边界）
 *
 *   · **并发与中断不在范围**：判据是纯只读扫描，不碰任何共享状态；基线更新（`--update-baseline`）
 *     是人工动作，不是并发写盘——两个人同时跑 `--update-baseline` 时**后写者胜**（写盘走
 *     `临时文件 + rename`，读者不会读到半截 JSON）。真要做「合并两人结果」是另一个功能，这里不做。
 *   · `--root=` 不是仓库默认扫描根时，`--update-baseline` 拒绝写**仓库基线**（别处扫描结果写进去会把
 *     真仓库的存量全当成新增，或反过来把新增全放过）；`--root` 与 `--baseline` 都指到临时目录
 *     （验收演示）放行。
 *   · 不做函数级调用图 / 路径覆盖率 / 复杂度（本仓无人工 review，图上没有读者，见 #208「不做什么」）。
 *   · 不拦基线内函数变长（只打一行提示）——理由见上「棘轮」段。
 *   · 卡面三小标题不在这里断：那是另一件事，判据在 `.deva/qa/check-card-desc-headings.cjs`
 *     （一个判据一个可判定项；混在一起会让 CI 步骤名「函数大小」因 tools.ts 改一句文案而红，看名字定位不到）。
 *
 * ## 断言（逐行 `PASS/FAIL <id> <label> :: detail`）
 *
 * 真实仓库：
 *   R1 扫到了源码文件与函数（防「扫了个空目录 → 新增 0 处」的假绿）
 *   R2 没有语法错误的源码文件（有就列出来：文件被跳过、不误报为超长，但 R2 自己变红——
 *      「跳过必须说出来」，静默跳过会把「没检查到」读成「检查通过」）
 *   R3 基线文件可读、阈值与判据一致（防改阈值后旧基线悄悄放宽）
 *   R4 基线里没有低于阈值的条目（自洽）
 *   R5 **新增超阈值函数 0 处**（有就逐条 `文件:起始行:函数名 (N 行)` 列出来）
 *
 * 夹具自检（在系统临时目录里造，不动仓库源码）：
 *   T1 200 行的函数声明 → 被报出，格式 `文件:行号:函数名 (200 行)`
 *   T2 900 行的函数 → 报得对、不崩，基线单条记录仍很小
 *   T3 语法错误的文件 → 跳过并给出原因，不误报为超长
 *   T4 重复：同一函数已在基线 → 再判仍绿；基线序列化两次字节一致（不重复记录、不漂移）
 *   T5 七种函数形态各 151 行 → 七条都报出、名字都对
 *   T6 阈值边界：149 行不报、150 行报
 *   T7 `--update-baseline` 的根守卫（纯函数三态）：非默认扫描根 + 仓库基线 → 拒；
 *      非默认根 + 临时基线 → 放行；默认根 → 放行
 *   T8 `--update-baseline` 往返（真起子进程走 CLI，临时目录里跑）：200 行函数先红（R5）→
 *      `--update-baseline` 写基线 → 再判 added=0 转绿；不留 `.tmp` 残留（写盘走临时文件 + rename）
 *
 * ## 反向注入（`--break=` 必须精确打红 `BREAK_WANT` 里列的那几条）
 *
 *   `--break=always-green`  把判定换成恒绿（新增恒为 0 处）→ T1 / T2 / T3 / T5 / T6 必红
 *                           （这就是「恒绿的假实现」：它能让 R5 假 PASS，但夹具自检会把它揪出来。
 *                            T3 连带红：它除了断「语法错文件被跳过」，还断「同目录正常文件照常报出」）
 *   `--break=silent-skip`   语法错误文件静默跳过、不记原因 → T3 必红
 *
 * ## 用法
 *
 *   node .deva/qa/check-function-size.cjs                    # 判据模式（CI / driver 用这个）
 *   node .deva/qa/check-function-size.cjs --update-baseline   # 有意保留 / 拆完后重写基线（只写仓库根那份）
 *   node .deva/qa/check-function-size.cjs --break=always-green
 *   node .deva/qa/check-function-size.cjs --root=<dir> --baseline=<file>   # 验收演示：在临时目录上跑，不动仓库源码
 * 退出码：0 通过；1 有新增超阈值函数 / 自检失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const H = require('./lib/updater-harness.cjs')

const REPO = H.REPO
const LIMIT = 150
/** `typescript` 只在 `apps/desktop/package.json` 的 devDependencies 里（靠 pnpm 提升到根 node_modules）。
 *  不写裸 `require('typescript')`：换包管理器 / 没装依赖时那会变成一句 `Cannot find module` 裸崩，
 *  看不出是哪个判据缺依赖。照 `updater-harness.cjs:207` 走显式路径，找不到时给可读的话。 */
function loadTypescript() {
  const p = path.join(REPO, 'node_modules', 'typescript')
  try {
    return require(p)
  } catch (e) {
    console.log(`结论：FAIL —— 找不到 typescript（${p}）：先跑 pnpm install（它是 apps/desktop 的 devDependency，被提升到根 node_modules）`)
    console.log(`  原始错误：${e && e.message ? e.message : e}`)
    process.exit(1)
  }
}
const ts = loadTypescript()
/** `--root=<dir>` / `--baseline=<file>` 只给验收演示用（在临时目录里造 200 行函数跑红→转绿，不动仓库源码）。 */
const DEFAULT_SCAN_ROOT = path.join(REPO, 'apps', 'desktop', 'src')
const DEFAULT_BASELINE = path.join(REPO, '.function-size-baseline.json')
function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : dflt
}
const SCAN_ROOT = path.resolve(argOf('root', DEFAULT_SCAN_ROOT))
const BASELINE = path.resolve(argOf('baseline', DEFAULT_BASELINE))
const BREAK = H.breakArg()
const { check, state } = H.createReporter()

/** 两条反向注入都是自注入（判据自己改行为），不走 esbuild。 */
const BREAK_WANT = {
  'always-green': ['T1', 'T2', 'T3', 'T5', 'T6'],
  'silent-skip': ['T3']
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const fmt = (f) => `${f.file}:${f.line}:${f.name} (${f.lines} 行)`

/** 相对仓库路径（不在仓库里的夹具文件改成相对扫描根）。 */
function relFile(abs, root) {
  const r = path.relative(REPO, abs)
  if (!r.startsWith('..') && !path.isAbsolute(r)) return r.split(path.sep).join('/')
  return path.relative(root, abs).split(path.sep).join('/')
}

function walkSourceFiles(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'out') continue
      walkSourceFiles(p, out)
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
      out.push(p)
    }
  }
  return out
}

/** 类名（往上找最近的 ClassLike），对象字面量里没有就返回空串。 */
function classNameOf(node) {
  let q = node.parent
  while (q && !ts.isClassLike(q)) q = q.parent
  return q && q.name ? q.name.text : ''
}

/** 函数名：声明用名字，方法用 `类.名`，赋值给变量的用变量名，匿名回调挂到父调用上。 */
function nameOf(node, sf) {
  const p = node.parent
  if (ts.isFunctionDeclaration(node)) return node.name ? node.name.text : '<anonymous>'
  if (ts.isConstructorDeclaration(node)) return `${classNameOf(node)}.constructor`
  if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
    const cls = classNameOf(node)
    const own = node.name ? node.name.getText(sf) : '<anonymous>'
    return cls ? `${cls}.${own}` : own
  }
  if (p && ts.isVariableDeclaration(p) && p.name) return p.name.getText(sf)
  if (p && ts.isPropertyDeclaration(p)) {
    const cls = classNameOf(p)
    const own = p.name ? p.name.getText(sf) : '<anonymous>'
    return cls ? `${cls}.${own}` : own
  }
  if (p && ts.isPropertyAssignment(p)) return p.name.getText(sf)
  if (p && ts.isBinaryExpression(p)) return p.left.getText(sf).slice(0, 40)
  if (p && ts.isExportAssignment(p)) return 'export default'
  if (p && ts.isCallExpression(p)) {
    const callee = p.expression.getText(sf).replace(/\s+/g, '').slice(0, 40)
    return `<cb:${callee}>`
  }
  return '<anonymous>'
}

/**
 * 扫一个目录，返回所有「有函数体」的函数及行数。
 * 语法错误的文件进 `skipped`（带原因），不参与超长判定——**跳过必须说出来**，不能静默当通过。
 */
function scanFunctions(root) {
  const files = walkSourceFiles(root, [])
  const functions = []
  const skipped = []
  for (const abs of files) {
    const src = fs.readFileSync(abs, 'utf8')
    const sf = ts.createSourceFile(
      abs,
      src,
      ts.ScriptTarget.Latest,
      true,
      abs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )
    const diags = sf.parseDiagnostics || []
    if (diags.length) {
      /* 反向注入 silent-skip：静默跳过（不记原因）——T3 会红，证明「跳过必须打印」这条在判据里真被咬着。 */
      if (BREAK === 'silent-skip') continue
      const d = diags[0]
      const at = sf.getLineAndCharacterOfPosition(d.start || 0).line + 1
      skipped.push({
        file: relFile(abs, root),
        reason: `TS 语法错误 ${diags.length} 处（第 ${at} 行：${ts.flattenDiagnosticMessageText(d.messageText, ' ')}）`
      })
      continue
    }
    const seen = new Map()
    const visit = (n) => {
      const isFn =
        ts.isFunctionDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n) ||
        ts.isGetAccessor(n) ||
        ts.isSetAccessor(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n)
      if (isFn && n.body) {
        const startLine = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
        const endLine = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1
        const name = nameOf(n, sf)
        const base = `${relFile(abs, root)}#${name}`
        const nth = (seen.get(base) || 0) + 1
        seen.set(base, nth)
        functions.push({
          file: relFile(abs, root),
          line: startLine,
          endLine,
          lines: endLine - startLine + 1,
          name,
          key: nth === 1 ? base : `${base}#${nth}`
        })
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { files, functions, skipped }
}

/** 基线条目：`文件#函数名` → 行数。只记 ≥ LIMIT 的（低于阈值的不该进基线）。 */
function buildBaselineEntries(scan) {
  const entries = {}
  for (const f of scan.functions) {
    if (f.lines >= LIMIT) entries[f.key] = f.lines
  }
  return entries
}

/** 基线序列化：键排序 + 固定缩进，两次同样的扫描出同样的字节（不漂移）。 */
function serializeBaseline(entries) {
  const sorted = {}
  for (const k of Object.keys(entries).sort()) sorted[k] = entries[k]
  return JSON.stringify({ version: 1, limit: LIMIT, entries: sorted }, null, 2) + '\n'
}

/**
 * 拿扫描结果比基线。**只拦新增**（基线里没有的）；基线里已有、行数变多的进 `grown`（只提示不判红）。
 * `--break=always-green` 在这里把结果换成恒绿——模拟「判据被改成永远报 0 新增」的假实现。
 */
function compare(scan, entries) {
  const current = scan.functions.filter((f) => f.lines >= LIMIT)
  if (BREAK === 'always-green') return { current, added: [], grown: [], gone: [] }
  const added = current.filter((f) => !hasOwn(entries, f.key))
  const grown = current.filter((f) => hasOwn(entries, f.key) && f.lines > entries[f.key])
  const curKeys = new Set(current.map((f) => f.key))
  const gone = Object.keys(entries).filter((k) => !curKeys.has(k))
  return { current, added, grown, gone }
}

/**
 * `--update-baseline` 的守卫（纯函数，不碰盘，好断言）：**别处扫描结果不许写进仓库基线**。
 *
 * 基线记的是仓库 `apps/desktop/src` 的函数。把临时目录 / 别处的扫描结果写进仓库那份基线，
 * 真仓库的存量会全被当成「新增」，或者反过来把新增全放过。
 * 判定看「写的是不是仓库那份基线」：`--root` 与 `--baseline` 都指向临时目录（验收演示）放行。
 */
function shouldRefuseBaselineWrite({ scanRoot, baseline }) {
  return path.resolve(scanRoot) !== path.resolve(DEFAULT_SCAN_ROOT) && path.resolve(baseline) === path.resolve(DEFAULT_BASELINE)
}

/* ────────────────────────── 夹具生成：每个函数恰好 N 行 ────────────────────────── */
function fill(n, indent) {
  let s = ''
  for (let i = 0; i < n; i++) s += `${indent}const v${i} = ${i}\n`
  return s
}
const genDecl = (name, lines) => `export function ${name}() {\n${fill(lines - 3, '  ')}  return 0\n}\n`
const genArrow = (name, lines) => `export const ${name} = () => {\n${fill(lines - 3, '  ')}  return 0\n}\n`
const genExpr = (name, lines) => `export const ${name} = function () {\n${fill(lines - 3, '  ')}  return 0\n}\n`
const genMethod = (cls, name, lines) =>
  `export class ${cls} {\n  ${name}() {\n${fill(lines - 3, '    ')}    return 0\n  }\n}\n`
const genCtor = (cls, lines) =>
  `export class ${cls} {\n  constructor() {\n${fill(lines - 3, '    ')}    void 0\n  }\n}\n`
const genObjMethod = (key, lines) =>
  `export const obj = {\n  ${key}() {\n${fill(lines - 3, '    ')}    return 0\n  }\n}\n`
const genPropArrow = (cls, name, lines) =>
  `export class ${cls} {\n  ${name} = () => {\n${fill(lines - 3, '    ')}    return 0\n  }\n}\n`

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  return root
}

/** 夹具自检：证明「新增判定」不是恒绿（T1/T2/T5/T6 就是被 `--break=always-green` 打红的那几条）。 */
function selfTests(tmpRoot) {
  const t1 = writeTree(path.join(tmpRoot, 't1'), { 'a.ts': genDecl('bigFn', 200) })
  const s1 = scanFunctions(t1)
  const a1 = compare(s1, {}).added
  check(
    'T1',
    '200 行的函数声明被报出，格式「文件:行号:函数名 (N 行)」',
    a1.length === 1 && fmt(a1[0]) === 'a.ts:1:bigFn (200 行)',
    a1.length ? fmt(a1[0]) : '（没报出任何函数）'
  )

  const t2 = writeTree(path.join(tmpRoot, 't2'), { 'huge.ts': genDecl('hugeFn', 900) })
  const s2 = scanFunctions(t2)
  const a2 = compare(s2, {}).added
  const e2 = buildBaselineEntries(s2)
  const bytes2 = serializeBaseline(e2)
  check(
    'T2',
    '900 行的函数报得对、不崩；基线单条记录仍很小（不因行数大而膨胀）',
    a2.length === 1 && a2[0].lines === 900 && bytes2.length <= 200 && bytes2.split('\n').every((l) => l.length <= 120),
    `${a2.length ? fmt(a2[0]) : '（没报出）'} / 基线 ${bytes2.length} 字节`
  )

  const t3 = writeTree(path.join(tmpRoot, 't3'), {
    'broken.ts': 'export function broken( {\n  const x = 1\n',
    'good.ts': genDecl('okFn', 200)
  })
  const s3 = scanFunctions(t3)
  const a3 = compare(s3, {}).added
  check(
    'T3',
    '语法错误的文件被跳过并给出原因（不误报为超长），同目录的正常文件照常报出',
    s3.skipped.length === 1 &&
      s3.skipped[0].file === 'broken.ts' &&
      /语法错误/.test(s3.skipped[0].reason) &&
      !s3.functions.some((f) => f.file === 'broken.ts') &&
      a3.length === 1 &&
      a3[0].name === 'okFn',
    JSON.stringify(s3.skipped)
  )

  const e1 = buildBaselineEntries(s1)
  const bytes1 = serializeBaseline(e1)
  const again = serializeBaseline(buildBaselineEntries(scanFunctions(t1)))
  const cmp1 = compare(scanFunctions(t1), e1)
  check(
    'T4',
    '重复：同一函数已在基线里 → 再判仍绿；基线序列化两次字节一致（不重复记录、不漂移）',
    cmp1.added.length === 0 &&
      again === bytes1 &&
      Object.keys(e1).length === 1 &&
      Object.keys(JSON.parse(again).entries).length === 1,
    `条目 ${JSON.stringify(e1)}`
  )

  const t5 = writeTree(path.join(tmpRoot, 't5'), {
    'forms.ts': [
      genDecl('declSix', 151),
      genMethod('K', 'methodSix', 151),
      genCtor('K', 151),
      genArrow('arrowSix', 151),
      genExpr('exprSix', 151),
      genObjMethod('objMethodSix', 151),
      genPropArrow('K', 'propArrowSix', 151)
    ].join('\n')
  })
  const s5 = scanFunctions(t5)
  const a5 = compare(s5, {}).added
  const want5 = [
    'K.constructor',
    'K.methodSix',
    'K.propArrowSix',
    'arrowSix',
    'declSix',
    'exprSix',
    'objMethodSix'
  ]
  const got5 = a5.map((f) => f.name).sort()
  check(
    'T5',
    '七种函数形态各 151 行都被报出：声明 / 类方法 / 构造函数 / 箭头赋值 / 函数表达式 / 对象方法 / 类属性箭头',
    got5.length === want5.length && want5.every((n, i) => got5[i] === n) && a5.every((f) => f.lines === 151),
    got5.join(', ')
  )

  const t6 = writeTree(path.join(tmpRoot, 't6'), {
    'edge.ts': genDecl('fn149', 149) + genDecl('fn150', 150)
  })
  const a6 = compare(scanFunctions(t6), {}).added
  check(
    'T6',
    '阈值边界：149 行不报、150 行报（「约 150 行」落成 ≥150）',
    a6.length === 1 && a6[0].name === 'fn150' && a6[0].lines === 150,
    a6.map(fmt).join('; ')
  )

  /* T7：`--update-baseline` 的根守卫（纯函数，不动盘）。三态各断一次：拒 / 放行 / 放行。
     把 `&&` 写成 `||` 这类改动会让「非默认根 + 临时基线」也被拒，T7 立刻红。 */
  const t7scan = path.join(tmpRoot, 't7-scan')
  const t7base = path.join(tmpRoot, 't7-baseline.json')
  const rRefuse = shouldRefuseBaselineWrite({ scanRoot: t7scan, baseline: DEFAULT_BASELINE })
  const rTmpBoth = shouldRefuseBaselineWrite({ scanRoot: t7scan, baseline: t7base })
  const rDefault = shouldRefuseBaselineWrite({ scanRoot: DEFAULT_SCAN_ROOT, baseline: DEFAULT_BASELINE })
  check(
    'T7',
    '--update-baseline 根守卫：非默认扫描根 + 仓库基线 → 拒；非默认根 + 临时基线 → 放行；默认根 → 放行',
    rRefuse === true && rTmpBoth === false && rDefault === false,
    `非默认根+仓库基线=${rRefuse ? '拒' : '放行'} / 非默认根+临时基线=${rTmpBoth ? '拒' : '放行'} / 默认根=${rDefault ? '拒' : '放行'}`
  )

  /* T8：`--update-baseline` 的往返——真起子进程走 CLI（不是进程内拼函数）：临时目录造 200 行函数
     → 判一次应红（R5 点名）→ `--update-baseline --root=<tmp> --baseline=<tmp>` → 再判一次应绿
     （added=0），且不留 `.tmp` 残留（写盘走临时文件 + rename）。
     子进程不带 `--break`，所以这条与 `--break=always-green` 无关（恒绿时它照样绿）。
     子进程自己也会跑到 T8，所以传 QA_FNSIZE_NESTED=1：子进程里不再递归起子进程，只打印一行 SKIP。 */
  const nested = process.env.QA_FNSIZE_NESTED === '1'
  if (nested) {
    console.log('  SKIP T8 嵌套子进程内不再递归起子进程（T8 由外层那次跑断）')
  } else {
    const t8root = writeTree(path.join(tmpRoot, 't8'), { 'a.ts': genDecl('bigFn', 200) })
    const t8base = path.join(tmpRoot, 't8-baseline.json')
    const runCli = (args) =>
      spawnSync(process.execPath, [__filename, ...args], {
        encoding: 'utf8',
        timeout: 120000,
        env: { ...process.env, QA_FNSIZE_NESTED: '1' }
      })
    const before = runCli([`--root=${t8root}`, `--baseline=${t8base}`])
    const upd = runCli([`--root=${t8root}`, `--baseline=${t8base}`, '--update-baseline'])
    const after = runCli([`--root=${t8root}`, `--baseline=${t8base}`])
    const leftover = fs.readdirSync(tmpRoot).filter((n) => n.startsWith('t8-baseline.json') && n !== 't8-baseline.json')
    let t8entries = null
    try {
      t8entries = JSON.parse(fs.readFileSync(t8base, 'utf8')).entries
    } catch {
      t8entries = null
    }
    check(
      'T8',
      '--update-baseline 往返：临时目录里 200 行函数先红（R5）→ --update-baseline 写基线 → 再判 added=0 转绿，不留 .tmp 残留',
      before.status === 1 &&
        /FAIL R5/.test(before.stdout) &&
        upd.status === 0 &&
        /基线已重写/.test(upd.stdout) &&
        t8entries !== null &&
        Object.keys(t8entries).length === 1 &&
        /#bigFn$/.test(Object.keys(t8entries)[0]) &&
        after.status === 0 &&
        /新增 0 处/.test(after.stdout) &&
        leftover.length === 0,
      `before exit=${before.status}（${/FAIL R5/.test(before.stdout) ? 'R5 红' : 'R5 没红'}）/ upd exit=${upd.status} / ` +
        `after exit=${after.status}（${/新增 0 处/.test(after.stdout) ? 'added=0' : '还有新增'}）/ ` +
        `基线条目 ${t8entries ? JSON.stringify(Object.keys(t8entries)) : '读不出'} / .tmp 残留 ${leftover.length} 个`
    )
  }
}

async function main() {
  if (process.argv.includes('--update-baseline')) {
    /* 别处扫描结果不许写进**仓库基线**（判定见 shouldRefuseBaselineWrite，T7 断它）。 */
    if (shouldRefuseBaselineWrite({ scanRoot: SCAN_ROOT, baseline: BASELINE })) {
      console.log(
        `结论：FAIL —— --update-baseline 只写仓库基线（扫描根须为 ${path.relative(REPO, DEFAULT_SCAN_ROOT)}），` +
          `当前 --root=${SCAN_ROOT}；验收演示请把 --baseline 也指到临时文件，或不要带 --root`
      )
      process.exit(1)
    }
    const scan = scanFunctions(SCAN_ROOT)
    const entries = buildBaselineEntries(scan)
    /* 原子写：临时文件 + rename，读者不会读到半截 JSON（并发时后写者胜，见头部「不做什么」）。 */
    const tmp = `${BASELINE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, serializeBaseline(entries))
    fs.renameSync(tmp, BASELINE)
    console.log(
      `基线已重写：${path.relative(REPO, BASELINE)} —— ${Object.keys(entries).length} 条（≥${LIMIT} 行的函数全记下）`
    )
    console.log(`扫描：${scan.files.length} 个源码文件 / ${scan.functions.length} 个函数；语法错误文件 ${scan.skipped.length} 个`)
    if (scan.skipped.length) console.log(JSON.stringify(scan.skipped))
    console.log('注意：重写会把当前所有超阈值函数都记为「已知」，包括这段时间新加的。只在拆完 / 有意保留时用。')
    process.exit(0)
  }

  console.log(`阈值：函数 ≥${LIMIT} 行；扫描：${path.relative(REPO, SCAN_ROOT)}`)
  const scan = scanFunctions(SCAN_ROOT)
  check(
    'R1',
    '扫到了源码文件与函数（防「扫空目录 → 新增 0 处」的假绿）',
    scan.files.length > 0 && scan.functions.length > 0,
    `${scan.files.length} 个文件 / ${scan.functions.length} 个函数`
  )
  check(
    'R2',
    '没有语法错误的源码文件（有就跳过并说明原因，不误报为超长）',
    scan.skipped.length === 0,
    scan.skipped.length ? JSON.stringify(scan.skipped) : '0 个'
  )

  let entries = {}
  if (!fs.existsSync(BASELINE)) {
    check('R3', '基线文件存在且可读', false, `缺少 ${path.relative(REPO, BASELINE)}：先跑 --update-baseline`)
  } else {
    let json = null
    try {
      json = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
    } catch (e) {
      check('R3', '基线文件存在且可读', false, `JSON 解析失败：${e.message}`)
    }
    if (json) {
      entries = json.entries || {}
      check(
        'R3',
        '基线可读、阈值与判据一致（防改阈值后旧基线悄悄放宽）',
        json.limit === LIMIT && typeof entries === 'object',
        `limit=${json.limit}，条目 ${Object.keys(entries).length} 条`
      )
      const below = Object.entries(entries).filter(([, v]) => !(typeof v === 'number' && v >= LIMIT))
      check('R4', '基线里没有低于阈值的条目（自洽）', below.length === 0, below.length ? JSON.stringify(below.slice(0, 5)) : '0 条')
    }
  }

  const cmp = compare(scan, entries)
  check(
    'R5',
    '新增超阈值函数 0 处',
    cmp.added.length === 0,
    cmp.added.length
      ? cmp.added.slice(0, 8).map(fmt).join('; ') + (cmp.added.length > 8 ? ` …等 ${cmp.added.length} 处` : '')
      : '新增 0 处'
  )
  if (cmp.grown.length) {
    console.log(
      `  · 基线内变大 ${cmp.grown.length} 处（只提示不拦；跑 --update-baseline 可刷新记录）：` +
        cmp.grown.map((f) => `${f.file}:${f.line}:${f.name} (${entries[f.key]}→${f.lines} 行)`).join('; ')
    )
  }
  if (cmp.gone.length) {
    console.log(`  · 基线里已拆到阈值以下 / 已不存在的 ${cmp.gone.length} 条（跑 --update-baseline 可清理）`)
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-qa-fnsize-'))
  H.onExit(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })
  selfTests(tmpRoot)

  if (!BREAK) {
    if (state.fail === 0) {
      console.log(`\n结论：PASS —— 新增 0 处（现状 ≥${LIMIT} 行函数 ${cmp.current.length} 个，全部在基线里）`)
    } else if (cmp.added.length) {
      console.log(`\n结论：FAIL —— 新增 ${cmp.added.length} 处超阈值函数（≥${LIMIT} 行）`)
      for (const f of cmp.added) console.log(`  ${fmt(f)}`)
      console.log('怎么修：按阶段拆成具名函数（AGENTS.md「函数大小」）；确认是有意保留的，再跑')
      console.log('  node .deva/qa/check-function-size.cjs --update-baseline')
    } else {
      console.log(`\n结论：FAIL —— 新增 0 处，但上面有 ${state.fail} 条断言失败（基线 / 语法错误文件 / 自检）`)
    }
  }
  H.finish({ state, BREAK, BREAK_WANT })
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
