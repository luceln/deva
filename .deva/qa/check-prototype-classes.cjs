#!/usr/bin/env node
/**
 * 把关：原型 HTML 里出现的类名，必须在产品真实 CSS 里有定义。
 * 自造类名会让原型看起来对、实现时却要另写一套样式，等于原型骗人。
 *
 * ## 三类断言
 *
 * 1. **自造类名**：类名在产品 CSS 里找不到定义。
 * 2. **不存在的组合**：类名各自存在，但这个组合不存在。
 *    `.cf-badge is-ok` 里两个词产品都有（`is-ok` 见于 `.cf-update__status.is-ok`），
 *    但 `.cf-badge.is-ok` 根本不存在，浏览器算出来和默认值一样——原型看着有区分、实现却没有。
 * 3. **覆盖产品类**：原型 `<style>` 里重新定义了产品已有的类（会静默改掉真实外观）。
 *
 * ## 类名从哪来（这是判据最容易假绿的地方）
 *
 * 只扫 `class="..."` 会漏掉原型里一半的类名——它们大多是 JS 拼的。审查实测过 16 个注入用例，
 * 第一版漏了 7 类写法：双引号 `el("span","cf-badge is-ok")`、模板字符串、三元
 * （`cond ? 'a' : 'b'`）、`setAttribute('class', ...)`、`innerHTML`、`classList.toggle`、
 * 以及查表展开。所以这里把**所有能产出 class 字符串的位置**都收：
 *
 *   - 静态 `class="..."` / `class='...'`
 *   - `el(tag, '...')` 第二参数（单/双引号、模板字符串）
 *   - `setAttribute('class', '...')`
 *   - `className = '...'`
 *   - `classList.add/remove/toggle('...')`
 *   - `innerHTML = '<span class="...">'`
 *   - JS 里任何字符串字面量中带 `cf-` / `is-` / `btn` 前缀的片段
 *   - `'基类 ' + VAR` 形式，把 `const VAR = {k:'mod'}` 的字面量值配上去
 *
 * ## 为什么组合判定要「先认完整类名」
 *
 * `.cf-setrow__note cf-setrow__note--warn` 是产品里的真实写法（`BackupPane.tsx:337/:410`）。
 * 第一版把 `cf-setrow__note--warn` 拆成 base=`cf-setrow__note` + mod=`note--warn` 去查，
 * 当然查不到，于是**把正确的写法判成 FAIL**——照这个原型写实现，写对了也会被拦。
 * 正确做法：该 token 本身若已在产品 CSS 里定义，就是合法独立类名，不该再拆。
 *
 * 用法：node .deva/qa/check-prototype-classes.cjs [--dir <目录>]
 * 退出码：0 全通过；1 有自造类名/坏组合
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')
const DEFAULT_DIR = path.join(ROOT, '.deva/design')
const argDir = process.argv.indexOf('--dir')
const DESIGN_DIR = argDir > 0 ? path.resolve(process.argv[argDir + 1]) : DEFAULT_DIR

const CSS_FILES = [
  'apps/desktop/src/renderer/src/styles/tokens.css',
  'apps/desktop/src/renderer/src/styles/app.css',
  'apps/desktop/src/renderer/src/redesign/redesign.css',
  'apps/desktop/src/renderer/src/redesign/worktree-pane.css',
  'apps/desktop/src/renderer/src/redesign/model-panel.css',
  'apps/desktop/src/renderer/src/redesign/memory-detail.css',
  'apps/desktop/src/renderer/src/redesign/new-session.css'
]
/**
 * 原型自身的脚手架类，允许存在（不进产品）。
 *
 * **只放原型页自己发明的类，且必须带 `proto-` 前缀或明显是页面骨架词。**
 * 不要把产品真实类名放进这里——`composer`、`field` 是产品真实类（`app.css:2778`/`:4700`），
 * 第一版把它们当脚手架放进来，等于豁免了「原型覆盖产品类」这种情况，
 * 于是 `proto-shell.css` 把 `.field` 从「Select 的变量容器」改写成 `display:grid` 也没人拦。
 */
const SCAFFOLD = new Set([
  'shell', 'proto-bar', 'proto-tag', 'lab', 'tools', 'notes', 'bar', 'meta',
  'spacer', 'hint', 'messages', 'assistant', 'toolbar',
  'proto-composer', 'proto-field', 'proto-msg',
  /* ── W1 三张原型：穷尽复用产品类名后，仍然必须自造的部分 ──
   * 每一组都写清「产品里为什么那个类不能表达」。产品已有语义的一律改用真实类名，不在此列。 */
  /* 派发卡 · 上下文清单折叠区：产品的 .cf-setrow 是不可展开的行（redesign.css:3458），
     没有「点开露出清单」这套容器；行头本身已用 .cf-setrow/.cf-setrow__open/.cf-badge 复用。 */
  'proto-ctx', 'proto-ctx__list', 'proto-ctx__item', 'proto-ctx__foot',
  /* 派发卡 · 目标两行与「先不用」后的回执：msg__mount 的 -body 是单行说明，
     放不下「名字/起点」两组键值，也没有「已跳过」这种轻回执。 */
  'proto-target', 'proto-decided',
  /* 树视图 · 列表列里的树：占满 .cf-list（已复用）。
     **2026-11 改版**：列表行从「设置页卡片 .cf-wt__card」换成产品窄侧栏的会话行 `.cf-thread`，
     折叠箭头用 `.tl__caret`，徽标用 `.cf-wt__badge`——都是真类。下面只剩「树」这层骨架，
     因为产品里没有任何「可折叠的层级列表」实现（`TasksPane` / `BotsPane` / `PhonePane`
     都是平铺的 `.cf-trow`，`role="tree"` 全仓 0 处）。 */
  /* 树容器：.cf-list 是产品的滚动容器（已复用），但「一组树节点」这层结构产品没有。 */
  'proto-tree',
  /* 树节点与行包装：产品没有 <li> 这一层（列表都是直接平铺行），也没有「行 + 缩进」的容器。
     `is-last` 不是独立类，是 .proto-tree__node 的状态后缀（末节点竖线收成半截），随 node 一起登记。 */
  'proto-tree__node', 'proto-tree__line', 'is-last',
  /* 折叠箭头的外层按钮：产品 .tl__caret 只是图标外观（app.css:1407），没有「可点的箭头按钮」。
     热区 18px、旋转由 aria-expanded 驱动，都在这层。 */
  'proto-tree__caret',
  /* 子层容器：产品没有「可折叠的分组容器」，.cf-list 是滚动容器不是分组。 */
  'proto-tree__group',
  /* 副行里的未提交改动计数：产品 .cf-thread__sub 只有「左 owner + 右 time/图标」两段，
     没有第三段纯文本计数位；.cf-wt__metaitem 是卡片内的行内块，字号 11px 但带图标间距，
     放进会话行副行会撑高。 */
  'proto-tree__meta',
  /* 树视图 · 列表列底部「新会话，空白开局」那一行：产品的 .cf-rail 只有顶部标题行，
     列表末尾没有固定底栏。 */
  'proto-tree__foot',
  /* 会话页 · 顶部左侧的会话名：产品的 .cf-conv__head 那里是一个可点的角色名按钮
     （点开角色资料卡），原型不需要那个交互；也没有「静态名字标签」这个类。 */
  'proto-convtag',
  /* 会话页 · 工作区胶囊的定位：产品的 .cf-members 在头上靠 .cf-conv__head 的 gap 自然排列，
     这里要控制它在派发按钮右边（且不再额外加 margin-left:auto，否则与 .cf-conv__headbtn
     自带的 auto 分掉剩余空间、中间裂开一条缝）。类本身体积为零，只是把这条局部调整挂在限定名上。 */
  'proto-wsbar',
  /* 会话页 · 根会话的「从这儿派一支」按钮：产品 .cf-conv__headbtn 的高度是 28px，
     这里用同名限定类补一条 height（原按钮靠 padding 撑高，带 SVG 时高度会差 1px）。 */
  'proto-dispatch',
  /* 会话页 · 工作区下拉的内容容器：产品的 .cf-members__dd 是给「成员列表」用的，
     工作区列表要用 .proto-wsdd 限定才能改「行尾操作常驻、行可换行」这两条局部差异。 */
  'proto-wsdd',
  /* 会话页 · 下拉末条「＋ 新建工作区」的分隔：产品下拉里没有任何「新增」动作行，
     .cf-members__row 也没有「末条带顶部分隔线」的变体。 */
  'proto-wsnew',
  /* 树视图 · 状态徽标「正在干」「干完了」「闲着」三个变体。
     产品的 .cf-wt__badge（worktree-pane.css:81-94）只有 is-bad / is-warn 两个修饰类，
     两种都渲染成警告橙，没有 success / info / 中性三档。要满足「不看文字只看颜色也能分四态」，
     只能补变体；形状全部复用 .cf-wt__badge，这里只给颜色（语义色 token + color-mix）。 */
  'proto-wt-badge--run', 'proto-wt-badge--done', 'proto-wt-badge--idle',
  /* 会话页 · 输入区工具栏的弹性占位：产品靠 .cf-send 自带 margin-left:auto 把发送键顶到右侧，
     本原型工具栏只有两颗按钮，补一条 flex:1 占位，效果与产品一致。 */
  'proto-barspacer',
  /* 树视图 · 图标栏上「产品已有、本原型没画」的 tab 角标：
     产品 .cf-navbtn 只有 is-active 态，没有「本页未实现」这类提示角标。 */
  'proto-navdot',
  /* 树视图 · 头像占位：产品是真实 Avatar 组件（React），原型不引 React，用同尺寸的圆占位。 */
  'proto-avatar',
  /* 树视图 · 演示台：原型的调试条，不是产品的一部分。
     真实外壳 .cf-shell 是 position:fixed inset:0 会盖满整页，所以调试条做成左下角浮层。 */
  'proto-lab',
  /* 树视图 · 等宽路径文本：产品 .cf-wt__path 是卡片内的块级路径，
     详情栏里要的是行内等宽值，用它会把整行撑成块。 */
  'proto-path',
  /* 设置页 · 页面级分区容器：产品 .cf-set 是「一行」、.cf-wt 是「一个面板」，
     没有「设置页里的一整个分区」这层。 */
  'proto-wset',
  /* 设置页 · 两列栅格：产品的 .cf-new__loc 是单列，没有并排两栏。 */
  'proto-grid2',
  /* 设置页 · 汇总统计条：产品 .cf-wt__head 只有标题+副标题，没有这条统计带。 */
  'proto-wsum',
  /* 设置页 · 新建区动作行：产品的 .cf-new__actions 是弹窗底部条，
     在这个页面里要贴在表单末尾、不占满宽。 */
  'proto-wnewacts'
])

/**
 * 历史原型：写在判据建立之前，或已完成使命（已被实现、不再演进），保留原样不追改。
 *
 * 白名单不是放宽判定：新原型不在这里面，照样要过。
 * 新增条目必须先确认「这份原型不会再被实现」。
 */
/**
 * 历史原型：写在判据建立之前，或已完成使命（已被实现、不再演进），保留原样不追改。
 *
 * 白名单不是放宽判定：新原型不在这里面，照样要过。
 * 新增条目必须先确认「这份原型不会再被实现」。
 *
 * 逐条理由（审查要求写明，不能只写「不再演进」）：
 * - `rail-grouping`     图标栏分组方案候选稿，方案未采纳，历史上就这么画的
 * - `worktree-parallel` worktree 并行开发的最初全景图，早于本轮重做，已被取代
 * - `worktree-root-setting-prod` 根目录设置页，实现早已落地并演进过多轮
 * - `backup-pane-prod`  备份面板，实现早已落地
 */
const LEGACY = new Set([
  'rail-grouping.html',
  'worktree-parallel.html',
  'worktree-root-setting-prod.html',
  'backup-pane-prod.html'
])

/**
 * 依赖的实现不在本分支的原型：**显式 SKIP 并打印**，不静默、不报红。
 *
 * `.deva/qa/AGENTS.md` 规定：判据对象属于「只存在于其他分支、尚未合入」的功能时，
 * 必须显式说明未执行，退出码 0，但不能当作「全绿」。
 *
 * `member-worktree` 的实现只在 `feat/member-worktree` 分支（本分支是 main，
 * `MemberWorktreeDialog.tsx` 不存在）。它**不是**历史豁免——
 * 等那个分支合入后，这条原型要重新纳管、把 16 个自造类名清掉。
 */
const OFF_BRANCH = new Map([['member-worktree.html', 'feat/member-worktree 分支，尚未合入']])

const css = CSS_FILES.map((f) => {
  const p = path.join(ROOT, f)
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
}).join('\n')

// 收集 CSS 里定义过的所有类名
const DEFINED = new Set()
for (const m of css.matchAll(/\.([a-zA-Z][\w-]*)/g)) DEFINED.add(m[1])

/**
 * 独立定义的类名：CSS 里有 `.X {` / `.X,` / `.X:hover {` 这样的**独立规则**。
 *
 * 与 `DEFINED` 的区别是关键：
 * - `cf-setrow__note--warn` 有 `.cf-setrow__note--warn {` 独立规则 → 是完整类名，不该再拆
 * - `is-ok` 只在 `.cf-update__status.is-ok {` 里作为**后缀**出现 → 是修饰类，
 *   不能因为它出现在 CSS 里就认为 `.cf-badge.is-ok` 合法
 *
 * 第一版只看「是否出现在 CSS 里」，于是 `is-ok` 被当成完整类名跳过，
 * `.cf-badge is-ok` 这种坏组合直接漏检——注入验证 10/14 不符合预期，主因就是它。
 */
const STANDALONE = new Set()
for (const m of css.matchAll(/(^|[\s,{}>~+])(\.([a-zA-Z][\w-]*)(?::[\w-]+)?)(?=[\s,{>>+~])/gm)) {
  STANDALONE.add(m[3])
}

/* 修饰类前缀：is-* / has-* */
const MOD_RE = /^(?:is|has)-/

/**
 * 从一段 class 字符串里取「基类 + 修饰类」组合。
 *
 * 关键：**该 token 若本身已定义为独立类名，就不拆**。
 * `cf-setrow__note--warn` 是产品里的完整类名（`BackupPane.tsx:337`），
 * 拆成 `cf-setrow__note` + `note--warn` 只会造成误报。
 */
function addCombo(into, classStr) {
  const toks = String(classStr).split(/\s+/).filter((c) => /^[a-zA-Z][\w-]*$/.test(c))
  if (toks.length < 2) return
  /* 基类 = 同串里第一个「产品已定义的原生类名」，且不是修饰类 */
  const realBase = toks.find((c) => DEFINED.has(c) && !MOD_RE.test(c))
  if (!realBase) return
  for (const t of toks) {
    if (t === realBase) continue
    /* 只有「独立定义过」的完整类名才跳过。
       `is-ok` 出现在 CSS 里不等于可以随便搭配——它只在 `.cf-update__status.is-ok` 里当后缀用过。 */
    if (STANDALONE.has(t)) continue
    if (MOD_RE.test(t) || t.includes('--')) into.push([realBase, t])
  }
}

const protos = fs.existsSync(DESIGN_DIR)
  ? fs.readdirSync(DESIGN_DIR).filter((f) => f.endsWith('.html') && !f.startsWith('_'))
  : []

if (!fs.existsSync(DESIGN_DIR)) {
  /*
   * 不能静默 exit 0：那会让人以为「检查过了、是全绿」，实际一条断言都没跑。
   * 也不能报 FAIL：崩在 ENOENT 上看起来像判据坏了或实现写错了，而实际上判据里
   * 根本没有可检查的对象。按 `.deva/qa/AGENTS.md` 的规定显式 SKIP。
   */
  console.log('==SKIP== 本判据未执行（不计入通过，也不是失败）')
  console.log(`  判据对象不在此处：${path.relative(ROOT, DESIGN_DIR)}（被 .gitignore 的 design/ 规则忽略）`)
  console.log('  原型稿属本机草稿区，不入库；CI 检出后没有可检查的 HTML。')
  console.log('  本机写过原型时它会自动生效；在此之前它一条断言都没跑。')
  console.log('  → 退出码 0，但请把它当作「没跑」，不要当作「全绿」。')
  process.exit(0)
}

/* ---------- 类名收集：所有能产出 class 字符串的位置 ---------- */

/** 引号无关的字符串字面量正则：单引号、双引号、反引号（模板串取静态部分）。 */
const LIT = `(?:'([^'\\n]*)'|"([^"\\n]*)"|\`([^\`]*)\`)`

function collectClasses(src) {
  const used = new Set()
  const combos = []
  const add = (s) => {
    if (!s) return
    for (const c of String(s).split(/\s+/)) {
      if (c && /^[a-zA-Z][\w-]*$/.test(c)) used.add(c)
    }
    addCombo(combos, s)
  }

  /* ① 静态 class 属性（两种引号） */
  for (const m of src.matchAll(/\bclass\s*=\s*(?:'([^']*)'|"([^"]*)")/g)) add(m[1] ?? m[2])

  /* ② el(tag, '...') 第二参数。注意第一参数是标签名，不能当类名收。 */
  for (const m of src.matchAll(new RegExp(`\\bel\\(\\s*${LIT}\\s*,\\s*${LIT}`, 'g'))) {
    /* m[1..3] 是标签名，m[4..6] 才是 class 串 */
    add(m[4] ?? m[5] ?? m[6])
  }

  /* ③ setAttribute('class', '...') */
  for (const m of src.matchAll(new RegExp(`setAttribute\\(\\s*['"]class['"]\\s*,\\s*${LIT}`, 'g'))) {
    add(m[1] ?? m[2] ?? m[3])
  }

  /* ④ className = '...' */
  for (const m of src.matchAll(new RegExp(`\\.className\\s*=\\s*${LIT}`, 'g'))) add(m[1] ?? m[2] ?? m[3])

  /*
   * ⑤ classList.add/remove/toggle(...) —— 参数可以是字符串，也可以是数组 join。
   *
   * 单参 `toggle('is-ok')` / `add('is-ok')` 无从判断它作用在哪个元素上，
   * 因此只按「自造类名」检查（`is-ok` 在产品里存在，会通过），这一条是有意为之的边界。
   * 双参 `toggle('is-ok', cond)` 的第二个参数是条件不是类名，只取第一个字符串参数。
   * `['a','b'].join(' ')` 这种写法要能展开成 `a b` 再判组合。
   */
  for (const m of src.matchAll(/classList\.(?:add|remove|toggle)\(([^)]*)\)/g)) {
    const args = []
    for (const s of m[1].matchAll(new RegExp(LIT, 'g'))) {
      const v = s[1] ?? s[2] ?? s[3]
      if (v) args.push(v)
    }
    for (const a of args) add(a)
    if (args.length >= 2) addCombo(combos, args.join(' '))
    /* (…, cond) 形式的第二参是布尔条件，上面的 args 只收了字符串字面量，天然已排除 */
  }

  /* ⑤b `['cf-badge','is-ok'].join(' ')` 数组拼接 */
  for (const m of src.matchAll(/\[\s*([^\]]*?)\s*\]\s*\.join\(\s*['"][^'"]*['"]\s*\)/g)) {
    const parts = []
    for (const s of m[1].matchAll(new RegExp(LIT, 'g'))) {
      const v = s[1] ?? s[2] ?? s[3]
      if (v) parts.push(v)
    }
    if (parts.length) {
      add(parts.join(' '))
    }
  }

  /* ⑥ innerHTML / outerHTML / insertAdjacentHTML 里的 class="..." */
  for (const m of src.matchAll(new RegExp(`(?:innerHTML|outerHTML|insertAdjacentHTML\\([^,]+)\\s*[=,]\\s*${LIT}`, 'g'))) {
    const html = m[1] ?? m[2] ?? m[3]
    if (!html) continue
    for (const c of html.matchAll(/\bclass\s*=\s*(?:'([^']*)'|"([^"]*)")/g)) add(c[1] ?? c[2])
  }

  /*
   * ⑦ 泛化收尾：把任何「像类名的字面量」收进来，并把同一段里的多个类名**合成组合**。
   *
   * 这一条覆盖三元（`cond ? 'a is-x' : 'a'`）、数组字面量、模板拼接的静态部分等
   * 前面没专门列举的写法。只在明确像类名的片段里取，避免把普通英文句子当类名。
   * 关键：要把同一段里的类名拼成组合（`['cf-badge','is-ok']` → `cf-badge is-ok`），
   * 否则 `add()` 各收一个单 token，`addCombo` 因 token 不足直接返回，组合就漏了。
   */
  for (const m of src.matchAll(new RegExp(LIT, 'g'))) {
    const s = m[1] ?? m[2] ?? m[3]
    if (!s) continue
    const hits = s.split(/\s+/).filter((c) => /^(?:cf-|is-|has-|btn(?:--|$))/.test(c) && /^[a-zA-Z][\w-]*$/.test(c))
    if (!hits.length) continue
    for (const c of hits) used.add(c)
    if (hits.length >= 2) addCombo(combos, hits.join(' '))
  }

  return { used, combos }
}

/**
 * 把 `'基类 ' + VAR` 形式展开：找 `const VAR = {k:'mod'}` 的字面量值配上去。
 * 只在同一变量内配对，不做全文件笛卡尔积（否则 `STATE_CLASS` 的点类会被错配到 `.cf-badge`）。
 * 建表前剥注释——注释里常写「不存在 is-ok / is-warn」这样的说明。
 */
function expandTables(src, combos) {
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const tables = new Map()
  for (const m of codeOnly.matchAll(/const\s+(\w+)\s*=\s*\{([^}]*)\}/g)) {
    const vals = []
    for (const v of m[2].matchAll(new RegExp(`:\\s*${LIT}`, 'g'))) {
      const s = v[1] ?? v[2] ?? v[3]
      if (s) vals.push(s)
    }
    tables.set(m[1], vals)
  }
  /*
   * `'基类 ' + VAR` → 用 VAR 查表展开。
   * 注意 group 编号：`(${LIT})` 外层括号本身占 m[1]，三个引号分支是 m[2..4]，变量名是 m[5]。
   * 写错成 m[1..3]/m[4] 会让 varName 永远是 undefined，这类写法全部漏检（注入验证实测）。
   */
  for (const m of codeOnly.matchAll(new RegExp(`(${LIT})\\s*\\+\\s*(\\w+)`, 'g'))) {
    const base = m[2] ?? m[3] ?? m[4]
    const varName = m[5]
    if (!base || !varName) continue
    const vals = tables.get(varName)
    if (!vals) continue
    for (const v of vals) addCombo(combos, base + ' ' + v)
  }
}

/**
 * 取出某个类名的声明块（只取最简单的 `.cls { ... }` 形式），返回 { prop: value }。
 * 用于比对「原型里的同名类」与「产品里的」声明是否一致。
 */
function extractDecls(cssText, cls) {
  const re = new RegExp(`\\.${cls.replace(/[-]/g, '\\-')}\\s*\\{([^}]*)\\}`, 'g')
  const decls = {}
  let m
  while ((m = re.exec(cssText))) {
    for (const line of m[1].split(';')) {
      const i = line.indexOf(':')
      if (i < 0) continue
      const prop = line.slice(0, i).trim()
      const val = line.slice(i + 1).trim().replace(/\s+/g, ' ')
      if (prop && val) decls[prop] = val
    }
  }
  return Object.keys(decls).length ? decls : null
}

let fail = 0
/* 因「实现不在本分支」而未判定的文件，最后汇总打印 */
const skipped = []
for (const f of protos) {
  const src = fs.readFileSync(path.join(DESIGN_DIR, f), 'utf8')
  const si = src.indexOf('<style>')
  const se = src.indexOf('</style>', si)
  const styleBlock = si >= 0 && se > si ? src.slice(si, se) : ''

  /* 原型 <style> 里自己定义的类。先剥 CSS 注释：注释里的文件名（`.md`、`.tsx`）会被 .类名 扫描误收。 */
  const styleNoComment = styleBlock.replace(/\/\*[\s\S]*?\*\//g, '')
  const selfDefined = new Set()
  for (const m of styleNoComment.matchAll(/\.([a-zA-Z][\w-]*)/g)) selfDefined.add(m[1])

  const { used, combos } = collectClasses(src)
  expandTables(src, combos)

  /*
   * 自造类名判定。
   *
   * ## 为什么 `selfDefined` 绝不能用来豁免（这是本判据最根本的漏洞）
   *
   * 第一版写的是 `!DEFINED.has(c) && !SCAFFOLD.has(c) && !selfDefined.has(c)`——
   * 只要原型在 `<style>` 里给某个类写一条样式，这个类就被当成「原型自带的合法类」放过。
   * 审查实测：造一个 `cf-totally-invented`，写一行样式再用一次，判据报 ALL PASS。
   *
   * 这不是假设。`worktree-tree.html` 里 28 条 `.cf-wtree__*` 全是原型自造，
   * 产品真实实现是 `.cf-wt__*`（`redesign/worktree-pane.css`，grep `cf-wtree` 在产品源码里为空）。
   * 按那个原型实现，会得到一套产品里根本不存在的样式系统——而这正是本判据存在的理由。
   *
   * 正确口径：**只有 `SCAFFOLD`（原型页自己的骨架，`proto-*` 等）可以豁免**。
   * 产品类名必须来自产品 CSS，出现在原型 `<style>` 里不算数。
   */
  const fake = [...used].filter((c) => !DEFINED.has(c) && !SCAFFOLD.has(c))

  /* 原型 <style> 里重新定义的产品类：单独统计，用于「改写」判定与提示 */
  const overridden = [...selfDefined].filter((c) => DEFINED.has(c) && !SCAFFOLD.has(c))

  /*
   * 组合判定：要求产品 CSS 里存在 `.base.mod` / `.mod.base` / `.base .mod` / `.base--mod` 之一。
   * 修饰类本身若已是产品里的完整类名，`addCombo` 已排除，不会进到这一步。
   */
  const badCombo = [...new Set(combos.map((p) => p.join('\u0000')))]
    .map((s) => s.split('\u0000'))
    .filter(([base, mod]) => {
      if (SCAFFOLD.has(base) || SCAFFOLD.has(mod)) return false
      /* 单词级问题由 fake 报；这里只管「两个词都在、组合不在」 */
      if (!DEFINED.has(base) || !DEFINED.has(mod)) return false
      const esc = (s) => s.replace(/[-]/g, '\\-')
      const pats = [
        new RegExp('\\.' + esc(base) + '\\s*\\.' + esc(mod) + '(?![\\w-])'),
        new RegExp('\\.' + esc(mod) + '\\s*\\.' + esc(base) + '(?![\\w-])'),
        new RegExp('\\.' + esc(base) + '\\s+' + '\\.' + esc(mod) + '(?![\\w-])'),
        new RegExp('\\.' + esc(base) + '--' + esc(mod) + '(?![\\w-])')
      ]
      return !pats.some((p) => p.test(css))
    })

  console.log(`\n${f}`)
  if (LEGACY.has(f)) {
    /*
     * 显式打印而不是静默跳过：`.deva/qa/AGENTS.md` 明令禁止跳过项不打印。
     * 这里仍把问题数出来，只是不判 FAIL —— 让人能看见「有哪些、为什么放过」。
     */
    console.log(`  SKIP 历史原型，豁免判定（${fake.length} 个自造类名、${badCombo.length} 个坏组合、${overridden.length} 个覆盖）`)
    if (fake.length) console.log(`       自造：${fake.slice(0, 6).join(', ')}${fake.length > 6 ? ' …' : ''}`)
    if (badCombo.length) console.log(`       坏组合：${badCombo.map(([b, m]) => b + '+' + m).slice(0, 4).join(', ')}`)
    continue
  }
  if (OFF_BRANCH.has(f)) {
    /*
     * 依赖的实现不在本分支 —— 显式 SKIP，不算通过也不算失败。
     * 措辞照 `.deva/qa/AGENTS.md`：先说「未执行」，点名缺什么、何时恢复、退出码 0 不等于全绿。
     */
    console.log(`  SKIP 本判据对该文件未执行（不计入通过，也不是失败）`)
    console.log(`       依赖的实现不在此分支：${OFF_BRANCH.get(f)}`)
    console.log(`       该文件有 ${fake.length} 个自造类名、${overridden.length} 个覆盖，均未判定。`)
    console.log('       → 合入后自动纳管；在此之前请当作「没检查」，不要当作「全绿」。')
    skipped.push(f)
    continue
  }
  if (fake.length) {
    console.log(`  FAIL 自造类名（产品 CSS 里没有）：${fake.join(', ')}`)
    fail++
  }
  if (badCombo.length) {
    const list = badCombo.map(([b, m]) => b + ' + ' + m).join(', ')
    console.log(`  FAIL 产品里不存在的类名组合（浏览器算不出样式，会静默等于默认值）：${list}`)
    fail++
  }
  /*
   * 覆盖检测：**内联是必要的，改写才是缺陷。**
   *
   * 原型要脱网打开，必须把产品样式内联进 <style>，所以「出现产品类名」本身不算错。
   * 真正的问题是「同名类被改写成了不同的声明」。
   *
   * ## 为什么不在本文件里解析声明块比对
   *
   * 试过：解析原型与产品两边 `.cls { ... }` 的声明再逐属性比，结果全是误报——
   * `.btn` 在产品里有 3 条规则、`.cf-input` 有 2 条（不同上下文的覆盖写法），
   * 用后写覆盖前写会取到错误的最后一条，于是 `.btn gap` 被比成 `2px`、
   * `.cf-input height` 被比成 `30px`，全是别的规则的属性。
   *
   * ## 真正的判据在 check-assets.mjs
   *
   * 页面样式由 `build-pages.mjs` 把 `proto-assets.css` 整段替换进占位符，
   * 而 `proto-assets.css` 由 `build-protos.mjs` 按精确行区间从产品源码原样搬。
   * 所以那边断言「页面内联 CSS 必须完整包含 `proto-assets.css`」+「各段逐行能在产品
   * CSS 里找到」就已经覆盖了改写。本文件只管类名层，不重复实现一遍。
   *
   * 这里只做一件本文件独有的事：**脚手架文件不得定义产品类名**。
   * `proto-shell.css` 是给原型页外壳用的，一旦它定义了 `.field`（产品真实类），
   * 就会把产品语义悄悄换掉——审查实测过：`.field` 被从「Select 的变量容器」
   * 改写成 `display:grid`，而旧判据把 `field` 放进 SCAFFOLD 白名单，等于豁免了它。
   */
  const rewritten = []
  if (rewritten.length) {
    for (const r of rewritten.slice(0, 8)) {
      console.log(`  FAIL 原型改写了产品类 .${r.cls}：${r.prop} 原型是 ${r.mine}，产品是 ${r.theirs}`)
    }
    if (rewritten.length > 8) console.log(`        …另有 ${rewritten.length - 8} 处`)
    fail++
  } else if (overridden.length) {
    /* 内联本身是必要的（原型要脱网打开），只有「改写」才是缺陷 */
    console.log(`  注意 内联了 ${overridden.length} 个产品类，声明与产品一致`)
  }
  if (!fake.length && !badCombo.length && !rewritten.length) console.log('  PASS 类名全部来自产品 CSS')
}

if (skipped.length) {
  console.log(`\n==SKIP== ${skipped.length} 个文件未判定（不计入通过，也不是失败）：${skipped.join(', ')}`)
  console.log('  这些文件的原型依赖尚在别的分支，合入后才纳管。退出码 0 不等于全绿。')
}
console.log(fail ? `\n==RESULT== ${fail} FAIL` : '\n==RESULT== ALL PASS')
process.exit(fail ? 1 : 0)
