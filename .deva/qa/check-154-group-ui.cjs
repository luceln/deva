#!/usr/bin/env node
/**
 * #154 判据（界面层）：团队群在预览里的**可点可交互**。
 *
 * 与 `check-154-group-chat.cjs` 的分工：那边断服务与入口（U1-U5：菜单有「团队群」、右键有「转为团队群」、
 * 「加入团队」两路、原「新工作区」按钮隐藏、行上有群标记）；这份断**用户真正点进去之后看到的东西**：
 *
 *   · 侧栏群行是父行、团队会话缩进挂在它下面（折叠 / 展开）；
 *   · 群头部是团队入口（层叠图标 + 叠放头像 + 计数，如「5 个团队」；窄窗口只留图标 + 数字），
 *     点开下拉列出全部团队（头像 + 名字 + 分支 + 状态，行尾铅笔改名），点一行进它的单聊；
 *   · 群消息三类发言：用户气泡 / 团队（带「团队」标）/ 群管理汇总（单独一块带「汇总」标）；
 *     不显示的成员通知（`notify + quiet`）真的不显示；
 *   · 三个入口在预览里真的改状态：新建团队群（选仓库 → 多一条群会话并切进去）、
 *     转为团队群（右键 → 选仓库 → 新建群会话「<原题> 的团队群」带群、原会话整体成为它的第一个团队，
 *       原会话缩进挂在群下、新群行上有「群」标、右键不再给这项）、
 *     加入团队（新建 / 拉已有会话 → 团队条、团队行、列表都跟着更新；同名重复幂等）；
 *   · 刷新后 mock 状态仍在（localStorage），且**旧版本快照**自动失效、回落新种子；
 *   · 全程无 pageerror / console error（白屏就是 React 崩了）。
 *
 * 用法：
 *   node .deva/qa/check-154-group-ui.cjs
 *   node .deva/qa/check-154-group-ui.cjs --break=no-collapse   （反向注入，见文件内 BREAK_ANCHOR）
 * 退出码：0 全通过（注入模式下 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
/**
 * 反向注入：`node check-154-group-ui.cjs --break=<名>` 在内存里改一处源码，逐条验证「该红的断言真会红」。
 * 锚点 `from` 必须命中恰好 1 次；`BREAK_WANT` 列出这条注入必须打红的断言 id，预期外的红也判失败。
 *
 *   no-short-label   窄窗口短文案为空（只留图标、数字没了）→ G18 红
 *   no-rename-pencil 下拉行上的铅笔改名入口没了 → G17 / G22 红
 *   no-dup-guard     加入弹层里重名判定失效 → G15 红
 *   no-rename-dup    改名弹层里重名判定失效 → G17 红
 *   no-member-cap    预览假桥不拦成员上限 → G16 / G16b / G22 红
 *   no-manager-name  群管理的发言身份名退回角色名 → G5 红
 *   no-role-picker   新建团队群弹层不弹群管理角色 → G24 红
 *   no-convert-new-model 转为团队群找不到「原会话挂进来的新群」（退回旧口径）→ G11 红
 *   no-report-facts  回传卡不画 checks / links 两块 → G47 / G48 红
 *   no-cleanup-warn  清理工作副本不弹 r.warnings → G49 红
 *   no-parent-group  groupIdOf 退回拿 currentSessionId 当群 → G50 红
 *   no-task-speaker  带 report.task 的告知消息退回判成 summary → G51 红
 */
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAK_ANCHOR = {
  'no-short-label': {
    file: 'renderer/src/redesign/GroupThread.tsx',
    from: `<span className="cf-gteambar__short" aria-hidden>
          {short}
        </span>`,
    to: `<span className="cf-gteambar__short" aria-hidden>
          {''}
        </span>`
  },
  'no-rename-pencil': {
    file: 'renderer/src/redesign/GroupThread.tsx',
    from: '{onRename && (',
    to: '{false && onRename && ('
  },
  'no-dup-guard': {
    file: 'renderer/src/redesign/GroupDialogs.tsx',
    // 重名判定挪进了 problemOf（`teamNameProblem` 校验通过后再比重名）——锚点跟着现行写法走
    from: "    if (isDupTeamName(teamNameOf(s), [...inGroup.map((m) => m.name), ...others]))\n      return fill(t('cf.group.nameDup'), { name: teamNameOf(s).trim() })",
    to: "    if (false && isDupTeamName(teamNameOf(s), [...inGroup.map((m) => m.name), ...others]))\n      return fill(t('cf.group.nameDup'), { name: teamNameOf(s).trim() })"
  },
  'no-rename-dup': {
    file: 'renderer/src/redesign/GroupDialogs.tsx',
    from: 'const dup = !problem && isDupTeamName(name, others)',
    to: 'const dup = false && isDupTeamName(name, others)'
  },
  'no-member-cap': {
    file: 'renderer/src/dev-mock/group-mock.ts',
    from: 'if (members.length >= MAX_MEMBERS)\n    return { ok: false, message: `成员已满 ${MAX_MEMBERS} 个',
    to: 'if (false && members.length >= MAX_MEMBERS)\n    return { ok: false, message: `成员已满 ${MAX_MEMBERS} 个'
  },
  // 群管理称呼：群会话里主智能体的发言身份名退回角色名（种子群是 Deva）→ G5 红
  'no-manager-name': {
    file: 'renderer/src/redesign/ConvMessage.tsx',
    from: `        (groupRole === 'summary' || groupRole === 'manager'
          ? t('cf.group.manager')
          : (owner?.name ?? t('cf.assistant')))}`,
    to: `        (groupRole === 'summary' || groupRole === 'manager'
          ? (owner?.name ?? t('cf.assistant'))
          : (owner?.name ?? t('cf.assistant')))}`
  },
  // 群管理角色选择：新建团队群弹层不弹角色（建出来的群只能拿默认角色）→ G24 红
  'no-role-picker': {
    file: 'renderer/src/redesign/GroupDialogs.tsx',
    from: "{mode === 'new' && personas.length > 0 && (",
    to: "{false && mode === 'new' && personas.length > 0 && ("
  },
  // 团队 ≠ 成员会话：memberOf 不再排除 `team: true` 的台账条目（回到 #154 修之前的写法）→ G25 红
  'no-team-exclude': {
    file: 'renderer/src/redesign/ChatFirstShell.tsx',
    from: 'const member = s.members?.find((m) => m.sessionId === currentSessionId && !isTeamMember(m))',
    to: 'const member = s.members?.find((m) => m.sessionId === currentSessionId)'
  },
  // 移除团队：摘了台账却不清 parentId（团队会话回不到顶层）→ G26 红
  'no-team-detach': {
    file: 'renderer/src/dev-mock/group-mock.ts',
    from: '    if (sub && sub.parentId === main.id) delete sub.parentId',
    to: '    if (sub && sub.parentId === main.id) void sub'
  },
  // 解散群：团队会话跟着群一起删（回到旧口径）→ G27 红
  'no-dissolve-detach': {
    file: 'renderer/src/dev-mock/group-mock.ts',
    from: '    if (dissolve) detached.push(x)',
    to: '    if (false && dissolve) detached.push(x)'
  },
  // 转为团队群的新模型：调用方找不到「原会话挂进来的新群」→ 退回旧口径（切回原会话）→ G11 红
  'no-convert-new-model': {
    file: 'renderer/src/store/chat.tsx',
    from: `      const group = list.find(
        (x) =>
          x.group === true &&
          !x.parentId &&
          x.id !== sessionId &&
          (x.members ?? []).some((m) => m.sessionId === sessionId && !m.removed)
      )`,
    to: '      const group = undefined as SessionMeta | undefined'
  },
  // P0-4 等你处理：合成四态不再认 waiting → 胶囊与侧栏都不出「等你处理」→ G29 红
  'no-waiting-mark': {
    file: 'renderer/src/redesign/group-state.ts',
    from: "  if (waiting || live?.attention) return 'waiting'",
    to: "  if (false) return 'waiting'"
  },
  // P0-5 停止：在忙时不出停止键 → G30 红
  'no-stop-button': {
    file: 'renderer/src/redesign/GroupThread.tsx',
    from: '{working && onStop && (',
    to: '{false && working && onStop && ('
  },
  // P0-5 重试：失败时不出重试键 → G31 红
  'no-retry-button': {
    file: 'renderer/src/redesign/GroupThread.tsx',
    from: "{state === 'failed' && onRetry && (",
    to: "{false && state === 'failed' && onRetry && ("
  },
  // P1-7 排序：不再按状态置前（只按加入先后）→ G32 红
  'no-team-sort': {
    file: 'renderer/src/redesign/group-state.ts',
    from: '    .sort((a, b) => a.rank - b.rank || a.i - b.i)',
    to: '    .sort((a, b) => a.i - b.i)'
  },
  // P1-2 谁会响应：永远返回空提示 → G33 红
  'no-respond-hint': {
    file: 'renderer/src/redesign/Composer.tsx',
    from: "    if (!groupTeams || !input.trim()) return ''",
    to: "    if (!groupTeams || !input.trim() || true) return ''"
  },
  // P1-3 投递回执：不再过渡到「已读」→ G34 红
  'no-receipt': {
    file: 'renderer/src/redesign/Composer.tsx',
    from: "      : since < 2600\n        ? 'read'\n        : null",
    to: "      : false\n        ? 'read'\n        : null"
  },
  // P1-6 清理工作副本：会话右键不再给入口 → G35 红
  'no-cleanup-entry': {
    file: 'renderer/src/redesign/Rail.tsx',
    from: '...(cleanupPathOf(menu.id)',
    to: '...(false && cleanupPathOf(menu.id)'
  },
  // #154 修正 1：群里团队的头像不再强制正圆（回到「有 shape 用 shape、没有走旧随机形状」）→ G37 红
  'square-team-face': {
    file: 'renderer/src/redesign/MemberBar.tsx',
    from: '  const avatar = isTeamMember(m)\n    ? serializeAvatarSpec({ shape: \'circle\' })',
    to: '  const avatar = false\n    ? serializeAvatarSpec({ shape: \'circle\' })'
  },
  // #154 修正 2：群设置弹层去掉右上角 ✕（回到只有一行标题的头部）→ G38 红
  'no-dialog-close': {
    file: 'renderer/src/redesign/GroupSettingsDialog.tsx',
    from: `        <button
          type="button"
          className="cf-modal__close"
          title={t('common.close')}
          aria-label={t('common.close')}
          disabled={busy}
          onClick={onClose}
        >
          ✕
        </button>`,
    to: '        {null}'
  },
  // #154 修正 3：空群行回到「占位 chevron」的写法（少 is-empty，就按带 chevron 的列布局）→ G21 红
  'empty-group-indent': {
    file: 'renderer/src/redesign/GroupThread.tsx',
    from: "className={`cf-thread cf-thread--group${teams.length ? '' : ' is-empty'}${isActive ? ' is-active' : ''}`}",
    to: "className={`cf-thread cf-thread--group${''}${isActive ? ' is-active' : ''}`}"
  },
  // #223 拖拽会话入群：满员判定失效（满员也弹确认框、不 toast）→ G40 / G42 红
  'no-drop-full-guard': {
    file: 'renderer/src/redesign/ChatFirstShell.tsx',
    from: 'if (teams.length >= limit) {',
    to: 'if (false && teams.length >= limit) {'
  },
  // #223 拖团队行：顶层列表区不再接「移出群」落点（悬停不高亮、松手不弹确认）→ G41 红
  'no-drop-out-bar': {
    file: 'renderer/src/redesign/Rail.tsx',
    from: `          if (!outTargetOn || !e.dataTransfer.types.includes(DRAG_TEAM_MIME)) return
          if ((e.target as HTMLElement).closest('.cf-gthread')) {
            if (dropOutOver) setDropOutOver(false)
            return
          }`,
    to: `          if (true || !outTargetOn || !e.dataTransfer.types.includes(DRAG_TEAM_MIME)) return
          if ((e.target as HTMLElement).closest('.cf-gthread')) {
            if (dropOutOver) setDropOutOver(false)
            return
          }`
  },
  // #154 弹窗排查：选仓库弹层退回裸 `.modal__title`（没有头部 / ✕）→ G43 红
  'no-dlg-head': {
    file: 'renderer/src/redesign/GroupDialogs.tsx',
    from: `      <DialogHead
        titleId={titleId}
        title={mode === 'new' ? t('cf.group.repoTitleNew') : t('cf.group.repoTitleConvert')}
        busy={busy}
        onClose={onClose}
      />`,
    to: `      <h3 className="modal__title" id={titleId} data-modal-drag>
        {mode === 'new' ? t('cf.group.repoTitleNew') : t('cf.group.repoTitleConvert')}
      </h3>`
  },
  // #154 弹窗排查：加入团队弹层退回裸 `.modal__title` → G44 红
  'no-dlg-head-add': {
    file: 'renderer/src/redesign/GroupDialogs.tsx',
    from: `      <DialogHead titleId={titleId} title={t('cf.group.addTitle')} onClose={onClose} />`,
    to: `      <h3 className="modal__title" id={titleId} data-modal-drag>
        {t('cf.group.addTitle')}
      </h3>`
  },
  // #154 弹窗排查：仓库列表回到「无滚动条槽 + 不借 8px」→ 行被滚动条压住 → G43 红
  'no-list-gutter': {
    file: 'renderer/src/redesign/group-dialog.css',
    from: `  margin: 0 -8px 0 0;
  max-height: 260px;
  overflow-y: auto;
  scrollbar-gutter: stable;`,
    to: `  margin: 0;
  max-height: 260px;
  overflow-y: auto;`
  },
  // #154 改名布局：改名框回到行下展开（不再同行右）→ G45 红
  'no-inline-rename': {
    file: 'renderer/src/redesign/group-dialog.css',
    from: `.cf-grpdlg__pickline {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}`,
    to: `.cf-grpdlg__pickline {
  display: block;
}`
  },
  // #223 群设置团队数上限：保存时丢掉 teamLimit（改了不生效）→ G42 红
  'no-team-limit-save': {
    file: 'renderer/src/redesign/ChatFirstShell.tsx',
    from: "if (!err && patch.teamLimit !== undefined) {",
    to: "if (false && patch.teamLimit !== undefined) {"
  },
  // 回传卡不画判据结果与出处链接（两块都不渲染）→ G47 / G48 红
  'no-report-facts': {
    file: 'renderer/src/features/chat/MemberReportCard.tsx',
    from: '<ReportFacts checks={report.checks ?? []} links={report.links ?? []} />',
    to: '{false && <ReportFacts checks={report.checks ?? []} links={report.links ?? []} />}'
  },
  // 清理工作副本不弹 worktree.remove 的逐条 warning → G49 红
  'no-cleanup-warn': {
    file: 'renderer/src/redesign/ChatFirstShell.tsx',
    from: "      for (const w of r.warnings) toast.show({ variant: 'warning', message: w })\n",
    to: '      void r.warnings\n'
  },
  // 停止团队退回「拿 currentSessionId 当群」→ 团队会话没有 parentId 时仍去打当前群 → G50 红
  'no-parent-group': {
    file: 'renderer/src/redesign/ChatFirstShell.tsx',
    from: '    const gid = team?.parentId\n',
    to: '    const gid = team?.parentId ?? currentSessionId\n'
  },
  // 带 report.task 的告知消息不再排除 summary（退回旧判法）→ G51 红
  'no-task-speaker': {
    file: 'renderer/src/redesign/Conversation.tsx',
    from: '      ? report?.task\n        ? undefined\n        : report?.persona\n',
    to: '      ? report?.persona\n'
  }
}
const BREAK_WANT = {
  'no-short-label': ['G18'],
  'no-rename-pencil': ['G16b', 'G17', 'G22'],
  'no-dup-guard': ['G15'],
  'no-rename-dup': ['G17'],
  'no-member-cap': ['G16', 'G16b', 'G22'],
  'no-manager-name': ['G5'],
  'no-role-picker': ['G24'],
  'no-convert-new-model': ['G11'],
  'no-team-exclude': ['G25'],
  'no-team-detach': ['G26', 'G27'],
  'no-dissolve-detach': ['G27'],
  'no-waiting-mark': ['G29'],
  'no-stop-button': ['G30'],
  'no-retry-button': ['G31'],
  'no-team-sort': ['G32'],
  'no-respond-hint': ['G33'],
  'no-receipt': ['G34'],
  'no-cleanup-entry': ['G35'],
  'square-team-face': ['G37'],
  'no-dialog-close': ['G38'],
  'empty-group-indent': ['G21'],
  'no-drop-full-guard': ['G40'],
  'no-drop-out-bar': ['G41'],
  'no-team-limit-save': ['G42'],
  'no-dlg-head': ['G43'],
  'no-dlg-head-add': ['G44'],
  'no-list-gutter': ['G43'],
  'no-inline-rename': ['G45'],
  'no-report-facts': ['G47', 'G48'],
  'no-cleanup-warn': ['G49'],
  'no-parent-group': ['G50'],
  'no-task-speaker': ['G51']
}
if (BREAK && !BREAK_ANCHOR[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAK_ANCHOR).join(' / ')}）`)
  process.exit(1)
}
const anchorHits = []
const check = (id, label, fn) => {
  let p
  try {
    p = fn()
  } catch (e) {
    p = ['断言抛错：' + (e && e.message)]
  }
  const ok = p === true || (Array.isArray(p) && p.length === 0)
  results.push({ id, label, ok, p })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id} ${label}`)
  if (!ok) for (const x of Array.isArray(p) ? p : [String(p)]) console.log('       → ' + x)
}

async function main() {
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-154-group-ui-'))
  /** 反向注入插件：只改内存里那一份源码（锚点必须恰好命中 1 次，否则直接报错退出）。 */
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const a = BREAK_ANCHOR[BREAK]
      b.onLoad({ filter: /\.(ts|tsx|css)$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        const hits = src.split(a.from).length - 1
        anchorHits.push({ file: a.file, hits })
        if (hits !== 1)
          throw new Error(
            `--break=${BREAK} 的锚点在 ${a.file} 里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(a.from.slice(0, 60))}`
          )
        const loader = args.path.endsWith('.css') ? 'css' : args.path.endsWith('.tsx') ? 'tsx' : 'ts'
        return { contents: src.replace(a.from, () => a.to), loader }
      })
    }
  }
  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, { label: '154-group-ui2', executablePath: chromePath, args: ['--no-sandbox'] })
  const errs = []
  const f = {}
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text())
    })
    await page.setViewport({ width: 1280, height: 900 })
    // 旧版本快照残留（版本号与当前不符）→ 必须回落新种子，不靠用户清缓存
    await page.evaluateOnNewDocument(() => {
      try {
        // 只在还没有当前版本快照时塞旧版本残留（否则刷新会把上一轮真写的状态又盖回旧版）
        if (!localStorage.getItem('deva:chat-mock:v3')) {
          localStorage.setItem('deva:chat-mock:v2', JSON.stringify({ v: 2, sessions: [{ id: 'stale', title: '旧快照残留' }], messages: {} }))
          localStorage.setItem('deva:chat-mock:v3', JSON.stringify({ v: 1, sessions: [{ id: 'stale3', title: '旧快照残留' }], messages: {} }))
        }
      } catch (e) {
        /* 没有 localStorage 时跳过 */
      }
    })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1600)

    const q = (fn, ...args) => page.evaluate(fn, ...args)
    const clickText = (sel, text) =>
      q(
        (s, t) => {
          const el = [...document.querySelectorAll(s)].find((x) => (x.textContent || '').trim().includes(t))
          if (!el) return false
          el.click()
          return true
        },
        sel,
        text
      )
    const threadRows = () =>
      q(() =>
        [...document.querySelectorAll('.cf-thread')].map((r) => ({
          title: (r.querySelector('.cf-thread__title')?.textContent || '').trim(),
          cls: r.className,
          badge: (r.querySelector('.cf-thread__badge')?.textContent || '').trim()
        }))
      )

    /** 弹层几何快照（#154 弹窗样式排查）：头部结构、✕ 位置、内边距、块间距、列表滚动条是否压住行。 */
    const dlgUiSnap = () =>
      q(() => {
        const m = document.querySelector('.modal__card')
        if (!m) return null
        const cs = getComputedStyle(m)
        const head = m.querySelector('.cf-modal__head')
        const title = m.querySelector('.cf-modal__title')
        const close = m.querySelector('.cf-modal__close')
        const cr = m.getBoundingClientRect()
        const hr = head?.getBoundingClientRect()
        const tr = title?.getBoundingClientRect()
        const xr = close?.getBoundingClientRect()
        const kids = [...m.children].map((c) => ({
          cls: typeof c.className === 'string' ? c.className : '',
          mt: parseFloat(getComputedStyle(c).marginTop) || 0,
          mb: parseFloat(getComputedStyle(c).marginBottom) || 0
        }))
        // 头部下第一个正文块（说明文字 / 表单）：左缘应与标题对齐（都在卡片内边距上）
        const body = m.children[1]
        const br = body?.getBoundingClientRect()
        const list = m.querySelector('.cf-grpdlg__list')
        const row = list?.querySelector('.cf-grpdlg__row')
        const lr = list?.getBoundingClientRect()
        const rr = row?.getBoundingClientRect()
        const inp = m.querySelector('.cf-grpdlg__input')
        const ir = inp?.getBoundingClientRect()
        return {
          title: (title?.textContent || '').trim(),
          hasHead: !!head && head.classList.contains('cf-dlghead'),
          hasTitle: !!title && title.classList.contains('cf-modal__title'),
          closeText: (close?.textContent || '').trim(),
          closeTitle: close?.getAttribute('title') || '',
          closeAria: close?.getAttribute('aria-label') || '',
          // ✕ 贴在卡片右上：距卡片顶 / 右都在卡片内边距（20）上下
          closeTop: xr && cr ? Math.round(xr.top - cr.top) : null,
          closeRight: xr && cr ? Math.round(cr.right - xr.right) : null,
          headTop: hr && cr ? Math.round(hr.top - cr.top) : null,
          headLeft: hr && cr ? Math.round(hr.left - cr.left) : null,
          // 标题与下方正文左缘对齐（同一内边距）
          titleLeft: tr && cr ? Math.round(tr.left - cr.left) : null,
          bodyLeft: br && cr ? Math.round(br.left - cr.left) : null,
          pad: cs.padding,
          gap: cs.gap,
          kids,
          // 列表：行右缘距列表右缘（滚动条槽 8px）——不等于 0 才说明滚动条没压住行
          listGapRight: lr && rr ? Math.round(lr.right - rr.right) : null,
          listScroll: list ? list.scrollHeight > list.clientHeight : null,
          listGutter: list ? getComputedStyle(list).scrollbarGutter : '',
          rowW: rr ? Math.round(rr.width) : null,
          inputW: ir ? Math.round(ir.width) : null,
          // 行右缘 vs 卡片右内边距：借出 8px 后应正好贴到卡片右缘（不超出卡片）
          rowRightToCard: rr && cr ? Math.round(cr.right - 20 - rr.right) : null
        }
      })
    /** 「拉已有会话」勾选后的紧凑改名几何：改名框与候选行同一行、行高不翻倍、长标题省略、名字带 title。 */
    const pickUiSnap = () =>
      q(() => {
        const m = document.querySelector('.modal__card')
        if (!m) return null
        const picks = [...m.querySelectorAll('.cf-grpdlg__pick')]
        const rows = picks.map((pick) => {
          const line = pick.querySelector('.cf-grpdlg__pickline')
          const row = pick.querySelector('.cf-grpdlg__pickrow')
          const inp = pick.querySelector('.cf-grpdlg__pickname input')
          const name = pick.querySelector('.cf-grpdlg__name')
          const lbl = pick.querySelector('.cf-grpdlg__picknamelabel')
          const rr = row?.getBoundingClientRect()
          const ir = inp?.getBoundingClientRect()
          const nr = name?.getBoundingClientRect()
          const lr = lbl?.getBoundingClientRect()
          const lir = line?.getBoundingClientRect()
          const checked = !!pick.querySelector('input[type="checkbox"]:checked')
          return {
            checked,
            lineH: lir ? Math.round(lir.height) : null,
            pickH: Math.round(pick.getBoundingClientRect().height),
            // 改名框在行的右侧、同一水平带内（top 落在行的上下边界之间）
            inline: !!(rr && ir) && ir.top >= rr.top - 4 && ir.bottom <= rr.bottom + 4 && ir.left >= rr.right - 2,
            hasLabel: !!lbl,
            labelText: (lbl?.textContent || '').trim(),
            hasInput: !!inp,
            nameTitle: name?.getAttribute('title') || '',
            nameEllipsis: name ? getComputedStyle(name).textOverflow === 'ellipsis' : false,
            nameClipped: !!name && name.scrollWidth > name.clientWidth + 1,
            nameW: nr ? Math.round(nr.width) : null,
            nameLeft: nr ? Math.round(nr.left) : null,
            inputW: ir ? Math.round(ir.width) : null,
            labelLeft: lr ? Math.round(lr.left) : null
          }
        })
        return {
          dialogH: Math.round(m.getBoundingClientRect().height),
          dialogScroll: m.scrollHeight > m.clientHeight,
          picks: rows
        }
      })
    /** 点弹层右上角 ✕：返回点前是否开着、点后是否关掉。 */
    const clickDialogX = async () => {
      const before = await q(() => !!document.querySelector('.modal__card'))
      await q(() => document.querySelector('.modal__card .cf-modal__close')?.click())
      await sleep(400)
      return { before, after: await q(() => !!document.querySelector('.modal__card')) }
    }

    /** 团队入口（紧凑形态）本身：层叠图标 / 叠放头像 / 完整文案 / 窄窗短文案 / 下拉是否开着。 */
    const entrySnap = () =>
      q(() => {
        const bar = document.querySelector('.cf-gteambar')
        if (!bar) return { exists: false }
        const shown = (sel) => {
          const el = bar.querySelector(sel)
          return !!el && getComputedStyle(el).display !== 'none'
        }
        const b = bar.querySelector('.cf-members__entry')?.getBoundingClientRect()
        const ic = bar.querySelector('.cf-gteambar__icon')
        return {
          exists: true,
          icon: !!ic,
          iconClass: ic ? ic.getAttribute('class') || '' : '',
          stack: bar.querySelectorAll('.cf-avstack__ava').length,
          stackShown: shown('.cf-gteambar__stack'),
          label: (bar.querySelector('.cf-gteambar__full')?.textContent || '').trim(),
          short: (bar.querySelector('.cf-gteambar__short')?.textContent || '').trim(),
          fullShown: shown('.cf-gteambar__full'),
          shortShown: shown('.cf-gteambar__short'),
          title: (bar.querySelector('.cf-members__entry')?.getAttribute('aria-label') || '').trim(),
          ddOpen: !!document.querySelector('.cf-gteam__dd'),
          entries: bar.querySelectorAll('.cf-members__entry').length,
          barH: Math.round(bar.getBoundingClientRect().height),
          box: b ? { l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) } : null
        }
      })
    /** 点开团队入口 → 读下拉里的全部团队（头像 / 名字 / 分支 / 状态 / 铅笔）→ 收起（原来开着就只读不关）。 */
    const readTeams = async () => {
      const was = await q(() => !!document.querySelector('.cf-gteam__dd'))
      if (!was) {
        await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
        await sleep(350)
      }
      const res = await q(() => {
        const dd = document.querySelector('.cf-gteam__dd')
        if (!dd) return { open: false, rows: [], head: '', vw: window.innerWidth, vh: window.innerHeight }
        const r = dd.getBoundingClientRect()
        return {
          open: true,
          head: (dd.querySelector('.cf-members__head')?.textContent || '').trim(),
          rows: [...dd.querySelectorAll('.cf-members__row')].map((row) => ({
            name: (row.querySelector('.cf-members__name')?.textContent || '').trim(),
            dir: (row.querySelector('.cf-members__text')?.textContent || '').trim(),
            state: (row.querySelector('.cf-gteam__state')?.textContent || '').trim(),
            avatar: !!row.querySelector('.cf-ava'),
            edit: !!row.querySelector('.cf-gteam__edit')
          })),
          ddOverflow: dd.scrollWidth - dd.clientWidth,
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          vw: window.innerWidth,
          vh: window.innerHeight
        }
      })
      if (!was) {
        await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
        await sleep(250)
      }
      return res
    }
    /** 点团队入口，在下拉里按名字点一行（进它的单聊）；返回是否点到了。 */
    const openTeamRow = async (name) => {
      await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
      await sleep(400)
      const ok = await q((tt) => {
        const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
          (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === tt
        )
        const btn = row?.querySelector('.cf-members__open')
        if (!btn) return false
        btn.click()
        return true
      }, name)
      await sleep(900)
      return ok
    }

    // ── 0. 旧快照不生效：种子里的群会话在、残留会话不在
    f.seed = await q(() => ({
      hasStale: /旧快照残留/.test(document.body.textContent || ''),
      groups: [...document.querySelectorAll('.cf-thread--group')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      kids: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim())
    }))

    // ── 1. 侧栏：群行父行 + 团队缩进 + 折叠
    f.rail = await q(() => {
      const g = [...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))
      const kids = g?.parentElement?.querySelector('.cf-gthread__kids')
      const cs = kids ? getComputedStyle(kids) : null
      const chev = g?.querySelector('.cf-gthread__chev')
      // 头像底板形状：圆形的路径只有两段 A（无 L / Q）。群头像（叠放）与团队行头像都该是圆的。
      const isCircle = (d) => !!d && !/[LQlq]/.test(d) && (d.match(/A/g) || []).length === 2
      const shapeOf = (el) => el?.querySelector('svg path')?.getAttribute('d') || ''
      return {
        hasChev: !!chev,
        kidsCount: kids ? kids.querySelectorAll('.cf-thread--team').length : 0,
        kidsIndented: !!cs && parseFloat(cs.marginLeft) > 0 && parseFloat(cs.borderLeftWidth) > 0,
        // #154 修正：群头像的每一枚、团队行的头像都必须是正圆（主进程建团队时随机挑的 pick / tilt 这类不算）
        groupFaces: [...(g?.querySelectorAll('.cf-group__face') || [])].map((f) => isCircle(shapeOf(f))),
        kidFaces: [...(kids?.querySelectorAll('.cf-thread--team .cf-ava') || [])].map((a) => isCircle(shapeOf(a))),
        // 父行与团队行不能长得一样：团队行标题字号更小
        groupFont: g ? parseFloat(getComputedStyle(g.querySelector('.cf-thread__title')).fontSize) : 0,
        teamFont: kids ? parseFloat(getComputedStyle(kids.querySelector('.cf-thread__title')).fontSize) : 0,
        groupSummary: (g?.querySelector('.cf-thread__sub')?.textContent || '').replace(/\s+/g, ' ').trim()
      }
    })
    await q(() => {
      const g = [...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))
      g?.querySelector('.cf-gthread__chev')?.click()
    })
    await sleep(400)
    f.collapsed = await q(() => ({
      kids: document.querySelectorAll('.cf-gthread__kids').length,
      summary: ([...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))?.querySelector('.cf-thread__sub')?.textContent || '').replace(/\s+/g, ' ').trim(),
      // 点 chevron 不切会话：当前会话仍是原来那条
      active: (document.querySelector('.cf-thread.is-active .cf-thread__title')?.textContent || '').trim()
    }))
    await q(() => {
      const g = [...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))
      g?.querySelector('.cf-gthread__chev')?.click()
    })
    await sleep(400)
    f.expanded = await q(() => document.querySelectorAll('.cf-gthread__kids').length)

    // ── 2. 群会话：头部团队条 + 三类发言
    await clickText('.cf-thread--group', '团队群')
    await sleep(900)
    f.group = await q(() => {
      const msgs = [...document.querySelectorAll('.cf-msgs .cf-msg')].map((m) => ({
        cls: m.className,
        tag: (m.querySelector('.cf-gtag')?.textContent || '').trim(),
        // #154 群管理称呼：发言身份名（去掉「团队 / 汇总」小标后的那截字）
        name: ([...(m.querySelector('.cf-msg__name')?.childNodes || [])]
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent || '')
          .join('') || '').trim(),
        text: (m.querySelector('.cf-msg__text, .msg__content')?.textContent || '').replace(/\s+/g, ' ').trim()
      }))
      return {
        msgs,
        // 成员通知被画成了用户气泡 = 没藏住（真机 quiet 通知必须 notify + quiet 都带）
        quietShown: msgs.some((m) => /is-user/.test(m.cls) && !/is-quiet/.test(m.cls) && /已完成：/.test(m.text)),
        quietCount: msgs.filter((m) => /is-quiet/.test(m.cls)).length,
        // #154 群管理称呼：输入框的发言对象也写「群管理」（不是角色名 Deva）
        ph: (document.querySelector('.cf-draft__ph')?.textContent || '').trim(),
        composerChips: [...document.querySelectorAll('.cf-box__bar .cf-wschip')].map((e) => (e.textContent || '').trim())
      }
    })
    f.groupEntry = await entrySnap()
    f.groupTeams = await readTeams()
    f.group.pills = f.groupTeams.rows
    // 点团队入口 → 下拉里点第一行进单聊
    const firstTeamName = f.groupTeams.rows[0]?.name || ''
    const firstTeamClicked = await openTeamRow(firstTeamName)
    f.teamPillOpen = {
      clicked: firstTeamClicked,
      want: firstTeamName,
      ...(await q(() => ({
        activeTeam: [...document.querySelectorAll('.cf-thread--team.is-active')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
        head: (document.querySelector('.cf-conv__head')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)
      })))
    }

    // ── 3. 空群：不是第一条群会话；空态提示指向「加入团队」；输入框左下角有入口
    f.empty = await q(() => {
      const groups = [...document.querySelectorAll('.cf-thread--group')]
      return {
        firstGroup: (groups[0]?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        firstGroupHasKids: !!groups[0]?.parentElement?.querySelector('.cf-gthread__kids'),
        emptyTitles: groups.map((g) => (g.querySelector('.cf-thread__title')?.textContent || '').trim())
      }
    })
    await clickText('.cf-thread--group', '空群')
    await sleep(800)
    f.emptyView = await q(() => ({
      hint: (document.querySelector('.cf-msgs')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      teamBar: document.querySelectorAll('.cf-gteambar').length,
      addChip: [...document.querySelectorAll('.cf-box__bar .cf-wschip')].map((e) => (e.textContent || '').trim())
    }))

    // ── 4. 加入团队（新建）：错误名留在弹层里 → 改成合法名 → 团队条 / 团队行 / 侧栏都多一位
    await clickText('.cf-box__bar .cf-wschip', '加入团队')
    await sleep(500)
    f.addTeamDlgUi = await dlgUiSnap()
    f.addTeamDlgX = await clickDialogX()
    await clickText('.cf-box__bar .cf-wschip', '加入团队')
    await sleep(500)
    const setName = (v) =>
      q((val) => {
        const m = document.querySelector('.modal__card')
        if (!m) return false
        const ins = [...m.querySelectorAll('input')]
        const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        s.call(ins[0], val)
        ins[0].dispatchEvent(new Event('input', { bubbles: true }))
        if (ins[1]) {
          s.call(ins[1], '验收用团队')
          ins[1].dispatchEvent(new Event('input', { bubbles: true }))
        }
        return true
      }, v)
    await setName('有 空格')
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '加入')
    await sleep(700)
    f.badName = await q(() => {
      const m = document.querySelector('.modal__card')
      return m ? { open: true, err: (m.querySelector('.cf-setrow__note--warn')?.textContent || '').trim() } : { open: false }
    })
    await setName('验收团队')
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '加入')
    await sleep(1200)
    f.addedNew = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      kids: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 80)
    }))
    f.addedNew.entry = await entrySnap()
    f.addedNew.pills = (await readTeams()).rows.map((r) => r.name)
    // 重复点：同名再加一次 → already，不新增
    await clickText('.cf-box__bar .cf-wschip', '加入团队')
    await sleep(500)
    await setName('验收团队')
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '加入')
    await sleep(1200)
    f.addedAgain = await q(() => ({
      kids: document.querySelectorAll('.cf-gthread__kids .cf-thread--team').length,
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 100)
    }))
    f.addedAgain.pills = (await readTeams()).rows.map((r) => r.name)

    // ── 5. 拉已有会话进群
    await clickText('.cf-box__bar .cf-wschip', '加入团队')
    await sleep(500)
    await q(() => {
      const m = document.querySelector('.modal__card')
      const t = m && [...m.querySelectorAll('[role="tab"]')].find((x) => (x.textContent || '').includes('拉已有会话'))
      if (t) t.click()
    })
    await sleep(800)
    f.pullList = await q(() => [...document.querySelectorAll('.modal__card .cf-grpdlg__row')].map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)))
    await q(() => document.querySelector('.modal__card .cf-grpdlg__row')?.click())
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '加入')
    await sleep(1300)
    f.pulled = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      kids: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      topLevelTitles: [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team)')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim())
    }))
    f.pulled.entry = await entrySnap()
    f.pulled.pills = (await readTeams()).rows.map((r) => r.name)

    // ── 6. 新建会话 → 团队群（选仓库 → 建出群会话并切进去）
    await q(() => document.querySelector('.cf-rail__addbtn')?.click())
    await sleep(500)
    await clickText('.cf-addmenu__pop .cf-addmenu__item', '团队群')
    await sleep(900)
    f.newGroupDlg = await q(() => {
      const m = document.querySelector('.modal__card')
      return m ? { title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(), rows: m.querySelectorAll('.cf-grpdlg__row').length } : null
    })
    f.newGroupDlgUi = await dlgUiSnap()
    // 弹层右上角 ✕ 真能关：关掉后重开（主流程还要用它「用这个仓库」）
    f.newGroupDlgX = await clickDialogX()
    await q(() => document.querySelector('.cf-rail__addbtn')?.click())
    await sleep(500)
    await clickText('.cf-addmenu__pop .cf-addmenu__item', '团队群')
    await sleep(900)
    const beforeRows = (await threadRows()).length
    await clickText('.modal__card .modal__actions button', '用这个仓库')
    await sleep(1500)
    f.newGroup = {
      rowsAdded: (await threadRows()).length - beforeRows,
      dialogOpen: await q(() => !!document.querySelector('.modal__card')),
      active: await q(() => ({
        cls: document.querySelector('.cf-thread.is-active')?.className || '',
        title: (document.querySelector('.cf-thread.is-active .cf-thread__title')?.textContent || '').trim()
      }))
    }

    // ── 7. 右键普通会话 → 转为团队群 → 行上有「群」标、右键不再给这项
    const ctxOf = async (titlePart) => {
      await q((t) => {
        const el = [...document.querySelectorAll('.cf-thread:not(.cf-thread--team)')].find((x) => (x.textContent || '').includes(t))
        if (!el) return
        const r = el.getBoundingClientRect()
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 12, clientY: r.top + 12 }))
      }, titlePart)
      await sleep(500)
      return q(() => [...document.querySelectorAll('.cf-ctx [role="menuitem"], .cf-ctx [role="menuitemradio"]')].map((e) => (e.textContent || '').trim()))
    }
    f.ctxPlain = await ctxOf('把导入失败文案统一口径')
    await q(() => {
      const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find((e) => (e.textContent || '').trim() === '转为团队群')
      if (it) it.click()
    })
    await sleep(800)
    // 转换弹层：说明写明是新建一条群会话、原会话成第一个团队；转换不弹群管理角色（沿用原会话的主智能体角色）
    f.convertDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            text: (m.textContent || '').replace(/\s+/g, ' ').trim(),
            roles: m.querySelectorAll('.cf-grpdlg__roles .cf-addmenu__item').length
          }
        : null
    })
    f.convertDlgUi = await dlgUiSnap()
    await clickText('.modal__card .modal__actions button', '用这个仓库')
    await sleep(1400)
    f.converted = {
      rows: (await threadRows()).filter((r) => r.title.includes('把导入失败文案统一口径')),
      dialogOpen: await q(() => !!document.querySelector('.modal__card')),
      // 新模型：新建一条群会话「<原题> 的团队群」，原会话整体成为它的第一个团队（缩进挂在群下）
      newGroup: await q(() => {
        const g = document.querySelector('.cf-thread--group.is-active')
        if (!g) return null
        const kids = g.parentElement?.querySelector('.cf-gthread__kids')
        return {
          title: (g.querySelector('.cf-thread__title')?.textContent || '').trim(),
          badge: (g.querySelector('.cf-thread__badge')?.textContent || '').trim(),
          sub: (g.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim(),
          kidNames: [...(kids?.querySelectorAll('.cf-thread--team .cf-thread__title') || [])].map((x) =>
            (x.textContent || '').trim()
          )
        }
      }),
      // 原会话现在是团队行（不是群行了）：缩进挂在那个新群下
      origAsTeam: await q(() => {
        const t = [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].find(
          (x) => (x.querySelector('.cf-thread__title')?.textContent || '').trim() === '把导入失败文案统一口径'
        )
        if (!t) return { found: false }
        const parentTitle = (
          t.closest('.cf-gthread')?.querySelector('.cf-thread--group .cf-thread__title')?.textContent || ''
        ).trim()
        const topHas = [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group)')].some(
          (x) => (x.querySelector('.cf-thread__title')?.textContent || '').trim() === '把导入失败文案统一口径'
        )
        return { found: true, parentTitle, topHas }
      }),
      toast: await q(() =>
        [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 120)
      ),
      ctxAfter: await ctxOf('把导入失败文案统一口径')
    }
    await page.keyboard.press('Escape')
    await sleep(300)

    // ── 8. 刷新后 mock 状态仍在
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    f.afterReload = await q(() => ({
      groups: [...document.querySelectorAll('.cf-thread--group')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      kids: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      converted: [...document.querySelectorAll('.cf-thread--group')].some((r) => (r.textContent || '').includes('把导入失败文案统一口径')),
      root: document.getElementById('root')?.children.length ?? -1
    }))

    /* ══════════════════════════════════════════════════════════════════════════════
       #154 第二轮：多选「拉已有会话」+ 改名 + 极限布局
       ══════════════════════════════════════════════════════════════════════════════ */

    // 超长标题那条会话此刻还在顶层列表里（后面会被拉进群，改成短团队名）：先量它。
    f.longRow = await q(() => {
      const rows = [...document.querySelectorAll('.cf-thread')]
      const longRow = rows.find((r) => (r.textContent || '').includes('把导入面板的失败原因'))
      const t = longRow?.querySelector('.cf-thread__title')
      return {
        found: !!t,
        ellipsis: t ? getComputedStyle(t).textOverflow : '',
        clipped: t ? t.scrollWidth > t.clientWidth + 1 : false,
        overflow: longRow ? longRow.scrollWidth - longRow.clientWidth : -1,
        railOverflow: (() => {
          const rail = document.querySelector('.cf-rail')
          return rail ? rail.scrollWidth - rail.clientWidth : -1
        })()
      }
    })

    /** 打开「加入团队」弹层并切到「拉已有会话」。 */
    const openPullTab = async () => {
      await clickText('.cf-box__bar .cf-wschip', '加入团队')
      await sleep(500)
      await q(() => {
        const m = document.querySelector('.modal__card')
        const t = m && [...m.querySelectorAll('[role="tab"]')].find((x) => (x.textContent || '').includes('拉已有会话'))
        if (t) t.click()
      })
      await sleep(900)
    }
    /** 弹层里的提交按钮（新建 / 多选共用一个，文案随已选数量变）。 */
    const dialogSnap = () =>
      q(() => {
        const m = document.querySelector('.modal__card')
        if (!m) return null
        const btn = [...m.querySelectorAll('.modal__actions button')].find((b) => /加入|保存/.test(b.textContent || ''))
        return {
          rows: m.querySelectorAll('.cf-grpdlg__pick').length,
          checked: m.querySelectorAll('.cf-grpdlg__pick input[type="checkbox"]:checked').length,
          count: (m.querySelector('.cf-grpdlg__count')?.textContent || '').trim(),
          submitLabel: (btn?.textContent || '').trim(),
          submitDisabled: !!btn && btn.disabled,
          notes: [...m.querySelectorAll('.cf-setrow__note--warn')].map((x) => (x.textContent || '').trim()),
          inputs: [...m.querySelectorAll('.cf-grpdlg__pickname input')].map((i) => i.value)
        }
      })
    /** 勾 / 取消某个候选（按会话标题找那一行）。 */
    const pickByTitle = (title) =>
      q((tt) => {
        const row = [...document.querySelectorAll('.modal__card .cf-grpdlg__pick')].find((r) =>
          (r.querySelector('.cf-grpdlg__name')?.textContent || '').includes(tt)
        )
        const cb = row?.querySelector('input[type="checkbox"]')
        if (!cb) return false
        cb.click()
        return true
      }, title)
    /** 改某个已选候选的团队名（走原生 setter + input 事件，React 受控输入才认）。 */
    const renamePick = (title, value) =>
      q(
        (tt, v) => {
          const row = [...document.querySelectorAll('.modal__card .cf-grpdlg__pick')].find((r) =>
            (r.querySelector('.cf-grpdlg__name')?.textContent || '').includes(tt)
          )
          const inp = row?.querySelector('.cf-grpdlg__pickname input')
          if (!inp) return false
          const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          s.call(inp, v)
          inp.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        },
        title,
        value
      )
    /** 点弹层主按钮。 */
    const clickSubmit = async () => {
      await q(() => {
        const m = document.querySelector('.modal__card')
        const btn = [...(m?.querySelectorAll('.modal__actions button') || [])].find((b) => /加入|保存/.test(b.textContent || ''))
        if (btn && !btn.disabled) btn.click()
      })
      await sleep(1400)
    }
    const toastText = () =>
      q(() => [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | '))
    /** 当前群会话的快照：团队名 / 分支 / 状态一律从「点开团队入口后的下拉」读（头部不再并排摆长胶囊）。 */
    const groupSnap = async () => {
      const base = await q(() => {
        const g = document.querySelector('.cf-thread--group.is-active')
        const rail = document.querySelector('.cf-rail')
        return {
          kids: [...(g?.parentElement?.querySelectorAll('.cf-gthread__kids .cf-thread--team') || [])].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
          summary: (g?.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim(),
          railH: rail ? rail.scrollWidth - rail.clientWidth : 0,
          docH: document.documentElement.scrollWidth - window.innerWidth,
          headerH: document.querySelector('.cf-conv__head')?.getBoundingClientRect().height || 0,
          barH: document.querySelector('.cf-gteambar')?.scrollWidth - document.querySelector('.cf-gteambar')?.clientWidth || 0
        }
      })
      const entry = await entrySnap()
      const teams = await readTeams()
      return { ...base, entry, teams: teams.rows, head: teams.head, pills: teams.rows.map((r) => r.name) }
    }

    // ── 9. 加入团队 · 多选（拉已有会话）：零选禁用、勾选计数、取消不误加、勾几个一次加入
    await clickText('.cf-thread--group .cf-thread__title', '团队群：侧栏层级与加入团队')
    await sleep(700)
    f.multiBefore = await groupSnap()
    await openPullTab()
    f.multi0 = await dialogSnap()
    await pickByTitle('备份目录的清理策略')
    await pickByTitle('导出 日志 打包')
    await sleep(300)
    f.multi2 = await dialogSnap()
    f.multi2Ui = await pickUiSnap()
    f.multi2DlgUi = await dlgUiSnap()
    // 取消：关弹层、不误加
    await q(() => {
      const m = document.querySelector('.modal__card')
      const b = [...(m?.querySelectorAll('.modal__actions button') || [])].find((x) => /取消/.test(x.textContent || ''))
      b?.click()
    })
    await sleep(500)
    f.multiCancelled = { ...(await groupSnap()), dialogOpen: await q(() => !!document.querySelector('.modal__card')) }
    // 再打开：勾选不残留、按钮回到禁用
    await openPullTab()
    f.multiReopen = await dialogSnap()
    // 勾 3 条，其中 2 条名字有问题：含空格的、与群里「界面」重名的；再加一条正常的
    await pickByTitle('备份目录的清理策略')
    await pickByTitle('导出 日志 打包')
    await pickByTitle('界面')
    await sleep(400)
    f.multiBad = await dialogSnap()
    await clickSubmit()
    f.multiBadSubmit = { ...(await dialogSnap()), dialogOpen: await q(() => !!document.querySelector('.modal__card')) }
    // 17 个字超限 → 红字；16 个字刚好通过
    await renamePick('导出 日志 打包', '一二三四五六七八九十一二三四五六七')
    await sleep(250)
    f.multi17 = await dialogSnap()
    await renamePick('导出 日志 打包', '导出日志打包')
    await renamePick('界面', '界面组')
    await sleep(250)
    f.multiFixed = await dialogSnap()
    await clickSubmit()
    f.multiJoined = { ...(await groupSnap()), toast: await toastText(), dialogOpen: await q(() => !!document.querySelector('.modal__card')) }
    // 拉完：这三条不在候选清单里了（不会重复出现）
    await openPullTab()
    f.multiAfterList = await q(() => [...document.querySelectorAll('.modal__card .cf-grpdlg__pick .cf-grpdlg__name')].map((x) => (x.textContent || '').trim()))
    await q(() => {
      const m = document.querySelector('.modal__card')
      const b = [...(m?.querySelectorAll('.modal__actions button') || [])].find((x) => /取消/.test(x.textContent || ''))
      b?.click()
    })
    await sleep(400)

    // ── 10. 极限：一次选 10 个以上（新建一个空群 → 全选 11 个 → 前 10 个进群、多的被成员上限挡住）
    await q(() => document.querySelector('.cf-rail__addbtn')?.click())
    await sleep(500)
    await clickText('.cf-addmenu__pop .cf-addmenu__item', '团队群')
    await sleep(900)
    await clickText('.modal__card .modal__actions button', '用这个仓库')
    await sleep(1500)
    f.newEmptyGroup = await groupSnap()
    await openPullTab()
    f.bulk0 = await dialogSnap()
    // 全选：逐条勾上
    const bulkTitles = await q(() =>
      [...document.querySelectorAll('.modal__card .cf-grpdlg__pick .cf-grpdlg__name')].map((x) => (x.textContent || '').trim())
    )
    for (const t of bulkTitles) await pickByTitle(t)
    await sleep(500)
    f.bulkPicked = await dialogSnap()
    // 长标题那条默认名超 16 字：改名成合法的
    await renamePick('把导入面板的失败原因', '长标题会话')
    await sleep(300)
    f.bulkRenamed = await dialogSnap()
    await clickSubmit()
    f.bulkJoined = {
      ...(await groupSnap()),
      dialogOpen: await q(() => !!document.querySelector('.modal__card')),
      dialog: await dialogSnap()
    }
    await q(() => {
      const m = document.querySelector('.modal__card')
      const b = [...(m?.querySelectorAll('.modal__actions button') || [])].find((x) => /取消/.test(x.textContent || ''))
      b?.click()
    })
    await sleep(400)
    // 10 位团队收成一枚入口：读入口本身（层叠图标 + 3 枚叠放头像 + 「10 个团队」），点开后下拉列出全部 10 个
    f.bulkEntry = await entrySnap()
    f.bulkMore = await readTeams()
    // 再点开，点第三行进它的单聊
    const bulkRowName = f.bulkMore.rows?.[2]?.name || ''
    const bulkRowClicked = await openTeamRow(bulkRowName)
    f.bulkMoreOpen = {
      clicked: bulkRowClicked,
      want: bulkRowName,
      ...(await q(() => ({
        active: (document.querySelector('.cf-thread.is-active .cf-thread__title')?.textContent || '').trim(),
        ddOpen: !!document.querySelector('.cf-gteam__dd')
      })))
    }

    // ── 11. 改名入口（点开团队入口 → 下拉行尾的铅笔）：重名被拒 → 合法名保存 → 入口 / 侧栏同步
    await clickText('.cf-thread--group .cf-thread__title', '团队群：侧栏层级与加入团队')
    await sleep(700)
    await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
    await sleep(400)
    await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '界面'
      )
      row?.querySelector('.cf-gteam__edit')?.click()
    })
    await sleep(500)
    // 铅笔点了会收起下拉；铅笔不在（--break 注入）时下拉还开着，手动收起，免得测宽窗口时把浮层算进溢出
    await q(() => {
      if (document.querySelector('.cf-gteam__dd')) document.querySelector('.cf-gteambar .cf-members__entry')?.click()
    })
    await sleep(250)
    const setRenameInput = (v) =>
      q((val) => {
        const m = document.querySelector('.modal__card')
        const inp = m?.querySelector('.cf-grpdlg__form input')
        if (!inp) return false
        const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        s.call(inp, val)
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }, v)
    f.renameOpen = await q(() => {
      const m = document.querySelector('.modal__card')
      return m ? { title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(), value: m.querySelector('.cf-grpdlg__form input')?.value } : null
    })
    // 改成群里已有的另一个名字（大小写无关的另测）→ 红字 + 保存被拒、原名保留
    await setRenameInput('后端')
    await sleep(250)
    f.renameDup = await q(() => {
      const m = document.querySelector('.modal__card')
      return { notes: m ? [...m.querySelectorAll('.cf-setrow__note--warn')].map((x) => (x.textContent || '').trim()) : null }
    })
    await clickSubmit()
    f.renameDupSubmit = { ...(await groupSnap()), dialogOpen: await q(() => !!document.querySelector('.modal__card')) }
    await setRenameInput('界面主组')
    await sleep(250)
    await clickSubmit()
    f.renamed = {
      ...(await groupSnap()),
      toast: await toastText(),
      dialogOpen: await q(() => !!document.querySelector('.modal__card')),
      notes: (await dialogSnap())?.notes || []
    }

    // ── 12. 极限：窄窗口（940 / 900 / 760px）下群行 / 团队缩进行 / 团队入口 / 头部按钮
    const narrowSnap = () =>
      q(() => {
        const r = (el) => {
          if (!el) return null
          const b = el.getBoundingClientRect()
          return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), w: Math.round(b.width) }
        }
        const shown = (el) => !!el && getComputedStyle(el).display !== 'none'
        const head = document.querySelector('.cf-conv__head')
        const bar = document.querySelector('.cf-gteambar')
        const rail = document.querySelector('.cf-rail')
        const g = document.querySelector('.cf-thread--group.is-active')
        const kids = document.querySelector('.cf-gthread__kids')
        const btns = [...document.querySelectorAll('.cf-conv__head button')].map((b) => ({
          txt: (b.textContent || '').trim().slice(0, 8),
          ...r(b)
        }))
        const entry = bar?.querySelector('.cf-members__entry')
        const idName = document.querySelector('.cf-idbtn__name')
        return {
          vw: window.innerWidth,
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          bodyOverflow: document.body.scrollWidth - window.innerWidth,
          headOverflow: head ? head.scrollWidth - head.clientWidth : -1,
          barOverflow: bar ? bar.scrollWidth - bar.clientWidth : -1,
          railOverflow: rail ? rail.scrollWidth - rail.clientWidth : -1,
          railBox: r(rail),
          headBox: r(head),
          barBox: r(bar),
          groupRow: r(g),
          kidsBox: r(kids),
          kidsLeftBorder: kids ? parseFloat(getComputedStyle(kids).borderLeftWidth) : 0,
          btns,
          // 头部里的按钮必须都落在视口内、且互不重叠（只看同一行上的）
          offscreen: btns.filter((b) => b.r > window.innerWidth + 1 || b.l < -1).map((b) => b.txt),
          entry: bar
            ? {
                exists: true,
                icon: !!bar.querySelector('.cf-gteambar__icon'),
                entries: bar.querySelectorAll('.cf-members__entry').length,
                label: (bar.querySelector('.cf-gteambar__full')?.textContent || '').trim(),
                short: (bar.querySelector('.cf-gteambar__short')?.textContent || '').trim(),
                fullShown: shown(bar.querySelector('.cf-gteambar__full')),
                shortShown: shown(bar.querySelector('.cf-gteambar__short')),
                stackShown: shown(bar.querySelector('.cf-gteambar__stack')),
                stack: bar.querySelectorAll('.cf-avstack__ava').length,
                box: r(entry),
                entryH: entry ? Math.round(entry.getBoundingClientRect().height) : -1
              }
            : { exists: false },
          idName: idName
            ? {
                w: Math.round(idName.getBoundingClientRect().width),
                clipped: idName.scrollWidth > idName.clientWidth + 1,
                text: (idName.textContent || '').trim()
              }
            : null,
          headH: head ? Math.round(head.getBoundingClientRect().height) : -1,
          titleClipped: (() => {
            const t = g?.querySelector('.cf-thread__title')
            return t ? t.scrollWidth > t.clientWidth + 1 : false
          })()
        }
      })
    await page.setViewport({ width: 940, height: 800 })
    await sleep(600)
    f.narrow940 = await narrowSnap()
    await page.setViewport({ width: 900, height: 800 })
    await sleep(600)
    f.narrow900 = await narrowSnap()
    await page.setViewport({ width: 760, height: 800 })
    await sleep(600)
    f.narrow760 = await narrowSnap()
    await page.setViewport({ width: 1280, height: 900 })
    await sleep(600)
    f.wideEntry = await entrySnap()

    // ── 13. 极限：群消息里的无空格长串不撑破气泡、消息区无横向溢出（此时开着的是团队群）
    await clickText('.cf-thread--group .cf-thread__title', '团队群：侧栏层级与加入团队')
    await sleep(800)
    f.longText = await q(() => {
      const msgs = document.querySelector('.cf-msgs')
      const body = [...document.querySelectorAll('.cf-msgs .cf-msg__text, .cf-msgs .msg__content')].map((m) => ({
        w: m.scrollWidth - m.clientWidth,
        cw: m.clientWidth,
        sw: m.scrollWidth
      }))
      return {
        msgsOverflow: msgs ? msgs.scrollWidth - msgs.clientWidth : -1,
        msgTextsOverflow: body.filter((b) => b.w > 1).length,
        msgTextCount: body.length,
        hasLongToken: [...document.querySelectorAll('.cf-msgs .cf-msg__text, .cf-msgs .msg__content')].some((m) =>
          /DevaGroupLayoutExtremesFixture0123456789/.test(m.textContent || '')
        )
      }
    })

    // ── 14. 极限：折叠反复切换不残留（8 次来回）
    const chevClick = () =>
      q(() => {
        const g = [...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))
        g?.querySelector('.cf-gthread__chev')?.click()
      })
    const kidCount = () =>
      q(() => {
        const g = [...document.querySelectorAll('.cf-thread--group')].find((x) => (x.textContent || '').includes('团队群'))
        return g?.parentElement?.querySelector('.cf-gthread__kids') ? 1 : 0
      })
    const flip = []
    for (let i = 0; i < 4; i++) {
      await chevClick()
      await sleep(200)
      flip.push(await kidCount())
      await chevClick()
      await sleep(200)
      flip.push(await kidCount())
    }
    f.flip = flip

    // ── 15. 极限：0 团队 / 1 团队的群
    //   新模型（2026-12-27 拍板）：转为团队群 = 新建群会话 + 原会话整体成为第一个团队，
    //   所以「1 个团队」的群就是第 7 步转换出来的那个（原来那条会话现在是一条团队行）；
    //   「0 个团队」用种子里的空群（空群提示同 G6）。
    // 0 团队：新建一个空群（种子里那条「空群」在 G7 / G9 里已经加了团队，不再空）。
    // 同一张弹层顺带验「群管理角色选择」（新建团队群才弹：默认当前默认角色，可改）。
    await q(() => document.querySelector('.cf-rail__addbtn')?.click())
    await sleep(500)
    await clickText('.cf-addmenu__pop .cf-addmenu__item', '团队群')
    await sleep(900)
    f.newGroupRoles = await q(() => {
      const m = document.querySelector('.modal__card')
      if (!m) return null
      const opt = (x) => x.querySelector('.cf-addmenu__name')?.textContent?.trim() || ''
      return {
        title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
        label: (m.querySelector('.cf-grpdlg__roleslabel')?.textContent || '').trim(),
        names: [...m.querySelectorAll('.cf-grpdlg__roles .cf-addmenu__item')].map(opt),
        picked: [...m.querySelectorAll('.cf-grpdlg__roles .cf-addmenu__item[aria-selected="true"]')].map(opt),
        avatars: m.querySelectorAll('.cf-grpdlg__roles .cf-addmenu__item .cf-ava').length,
        hint: (m.querySelector('.cf-grpdlg__roleshint')?.textContent || '').trim()
      }
    })
    // 选「界面」当群管理角色 → 建群后头部写「群管理」（悬停 title 才是角色名）
    await q(() => {
      const it = [...document.querySelectorAll('.modal__card .cf-grpdlg__roles .cf-addmenu__item')].find(
        (x) => (x.querySelector('.cf-addmenu__name')?.textContent || '').trim() === '界面'
      )
      it?.click()
    })
    await sleep(200)
    f.newGroupRolePicked = await q(() => [
      ...document.querySelectorAll('.modal__card .cf-grpdlg__roles .cf-addmenu__item[aria-selected="true"] .cf-addmenu__name')
    ].map((x) => (x.textContent || '').trim()))
    await clickText('.modal__card .modal__actions button', '用这个仓库')
    await sleep(1500)
    f.zeroTeam = await q(() => {
      const g = document.querySelector('.cf-thread--group.is-active')
      return {
        active: !!g,
        title: (g?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        bar: document.querySelectorAll('.cf-gteambar').length,
        kids: g?.parentElement?.querySelectorAll('.cf-gthread__kids .cf-thread--team').length ?? 0,
        summary: (g?.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim(),
        // #154 修正：空群没有可折叠的东西——不画 chevron，也不占那一列（否则整行比普通对话行右移 20px）
        chev: !!g?.querySelector('.cf-gthread__chev'),
        emptyCls: /(^|\s)is-empty(\s|$)/.test(g?.className || ''),
        // 空群行与普通对话行（非群 / 非团队）头像起点对齐（取同一次布局里的两者左缘）
        faceLeft: g?.querySelector('.cf-thread__face')?.getBoundingClientRect().left ?? null,
        normalFaceLeft:
          [...document.querySelectorAll('.cf-thread:not(.cf-thread--group):not(.cf-thread--team) .cf-thread__face')][0]?.getBoundingClientRect()
            .left ?? null,
        // 群管理称呼：头部写「群管理」+ 群图标，悬停 title 才写角色名；弹层已关
        dialogOpen: !!document.querySelector('.modal__card'),
        headName: (document.querySelector('.cf-idbtn .cf-idbtn__name')?.textContent || '').trim(),
        headIcon: !!document.querySelector('.cf-idbtn--group svg'),
        headTitle: (document.querySelector('.cf-idbtn')?.getAttribute('title') || '').trim()
      }
    })
    await clickText('.cf-thread--group .cf-thread__title', '把导入失败文案统一口径 的团队群')
    await sleep(700)
    f.oneTeam = await q(() => {
      const g = document.querySelector('.cf-thread--group.is-active')
      const kids = g?.parentElement?.querySelector('.cf-gthread__kids')
      const cs = kids ? getComputedStyle(kids) : null
      return {
        active: !!g,
        title: (g?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        bar: document.querySelectorAll('.cf-gteambar').length,
        kids: kids ? kids.querySelectorAll('.cf-thread--team').length : 0,
        indented: !!cs && parseFloat(cs.marginLeft) > 0 && parseFloat(cs.borderLeftWidth) > 0,
        summary: (g?.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim()
      }
    })
    f.oneTeamEntry = await entrySnap()
    f.oneTeamList = await readTeams()

    // ── 16. 刷新后多选进来的团队 / 改名都还在
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    f.afterReload2 = await q(() => ({
      groups: [...document.querySelectorAll('.cf-thread--group')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      kidsAll: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      teamGroups: [...document.querySelectorAll('.cf-thread--group')].map((g) => ({
        title: (g.querySelector('.cf-thread__title')?.textContent || '').trim(),
        sub: (g.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim()
      })),
      root: document.getElementById('root')?.children.length ?? -1
    }))

    /* ══════════════════════════════════════════════════════════════════════════════
       #154 bug 修复：团队 ≠ 成员会话 / 移除团队 / 解散群
       ══════════════════════════════════════════════════════════════════════════════ */
    // 清掉上一轮攒下的 mock 快照、回到干净种子：带 5 位成员的会话「决策卡三形态预览」还在顶层
    // （第 10 节的全选把它一起拉进过批量群，这里必须回到干净种子才验得准）。
    await q(() => {
      try {
        for (const k of Object.keys(localStorage)) if (k.startsWith('deva:chat-mock:')) localStorage.removeItem(k)
      } catch (e) {}
    })
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    // 干净的群（走 mock 桥真建 + 改名，免得跟种子群重名）
    await q(async () => {
      await window.deva.chat.createSession({ sessionId: 'grp_qa_154', group: true, baseRepo: 'E:\\deva' })
      await window.deva.chat.renameSession({ sessionId: 'grp_qa_154', title: '解散测试群' })
    })
    await sleep(1200)
    f.bugSeed = await q(() => ({
      hasMemberSession: [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group)')].some(
        (r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim() === '决策卡三形态预览'
      ),
      group: [...document.querySelectorAll('.cf-thread--group .cf-thread__title')].some(
        (x) => (x.textContent || '').trim() === '解散测试群'
      )
    }))
    await clickText('.cf-thread--group .cf-thread__title', '解散测试群')
    await sleep(800)
    // 拉一条自己带 5 位成员的会话进群当团队
    await openPullTab()
    f.bugPick0 = await dialogSnap()
    await pickByTitle('决策卡三形态预览')
    await sleep(300)
    f.bugPick1 = await dialogSnap()
    await clickSubmit()
    f.bugPulled = await q(() => {
      const g = document.querySelector('.cf-thread--group.is-active')
      const kids = g?.parentElement?.querySelectorAll('.cf-gthread__kids .cf-thread--team') || []
      return {
        dialogOpen: !!document.querySelector('.modal__card'),
        groupTitle: (g?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        kids: [...kids].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim())
      }
    })
    // 点进这条团队会话：它必须还是**自己的完整会话视图**（不是成员会话视图）
    await clickText('.cf-gthread__kids .cf-thread--team .cf-thread__title', '决策卡三形态预览')
    await sleep(900)
    f.bugTeamView = await q(() => {
      const head = document.querySelector('.cf-conv__head')
      return {
        activeTeam: [...document.querySelectorAll('.cf-thread--team.is-active .cf-thread__title')].map((x) => (x.textContent || '').trim()),
        teamTag: (head?.querySelector('.cf-teamtag')?.textContent || '').trim(),
        headText: (head?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        memberBar: head?.querySelectorAll('.cf-members').length ?? 0,
        teamBar: head?.querySelectorAll('.cf-gteambar').length ?? 0,
        memberPill: (head?.querySelector('.cf-members .cf-members__entry')?.textContent || '').trim(),
        back: !!head?.querySelector('.cf-back'),
        msgs: document.querySelectorAll('.cf-msgs .cf-msg').length
      }
    })
    // 点开成员条：列出的应是它自己的 5 位成员
    await q(() => document.querySelector('.cf-conv__head .cf-members .cf-members__entry')?.click())
    await sleep(400)
    f.bugTeamMembers = await q(() => ({
      head: (document.querySelector('.cf-members .cf-members__dd .cf-members__head')?.textContent || '').trim(),
      names: [...document.querySelectorAll('.cf-members .cf-members__dd .cf-members__row .cf-members__name')].map((x) =>
        (x.textContent || '').trim()
      )
    }))
    await q(() => document.querySelector('.cf-conv__head .cf-members .cf-members__entry')?.click())
    await sleep(300)

    // ── 移除团队：回到群 → 团队入口下拉 → 行尾「移除团队」→ 确认
    await clickText('.cf-thread--group .cf-thread__title', '解散测试群')
    await sleep(800)
    await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
    await sleep(400)
    f.bugRemoveEntry = await q(() => {
      const dd = document.querySelector('.cf-gteam__dd')
      const row = [...(dd?.querySelectorAll('.cf-members__row') || [])].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '决策卡三形态预览'
      )
      const btn = row?.querySelector('.cf-gteam__remove')
      return {
        ddOpen: !!dd,
        rows: dd?.querySelectorAll('.cf-members__row').length ?? 0,
        hasRemove: !!btn,
        title: btn?.getAttribute('title') || '',
        aria: btn?.getAttribute('aria-label') || ''
      }
    })
    await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '决策卡三形态预览'
      )
      row?.querySelector('.cf-gteam__remove')?.click()
    })
    await sleep(500)
    f.bugRemoveDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            body: (m.querySelector('.modal__body')?.textContent || '').trim(),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '移除团队')
    await sleep(1300)
    f.bugAfterRemove = await q(() => {
      const groups = [...document.querySelectorAll('.cf-thread--group')]
      const g = groups.find((x) => (x.querySelector('.cf-thread__title')?.textContent || '').trim() === '解散测试群')
      return {
        dialogOpen: !!document.querySelector('.modal__card'),
        groupStill: !!g,
        groupSub: (g?.querySelector('.cf-thread__sub .cf-thread__owner')?.textContent || '').trim(),
        kids: [...(g?.parentElement?.querySelectorAll('.cf-gthread__kids .cf-thread--team') || [])].map((r) =>
          (r.querySelector('.cf-thread__title')?.textContent || '').trim()
        ),
        topHasTeam: [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group)')].some(
          (r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim() === '决策卡三形态预览'
        )
      }
    })
    // 群还在：点进去是空群（0 团队提示）
    await clickText('.cf-thread--group .cf-thread__title', '解散测试群')
    await sleep(800)
    f.bugEmptyGroup = await q(() => ({
      hint: (document.querySelector('.cf-msgs')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      teamBar: document.querySelectorAll('.cf-gteambar').length
    }))
    // 回到顶层的团队会话：自己的成员与历史都还在
    await clickText(
      '.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group) .cf-thread__title',
      '决策卡三形态预览'
    )
    await sleep(900)
    f.bugTeamBack = await q(() => {
      const head = document.querySelector('.cf-conv__head')
      return {
        memberBar: head?.querySelectorAll('.cf-members').length ?? 0,
        memberPill: (head?.querySelector('.cf-members .cf-members__entry')?.textContent || '').trim(),
        teamTag: (head?.querySelector('.cf-teamtag')?.textContent || '').trim(),
        msgs: document.querySelectorAll('.cf-msgs .cf-msg').length,
        back: !!head?.querySelector('.cf-back')
      }
    })

    // ── 解散群：再把它拉回群，然后右键群行 → 解散群
    await clickText('.cf-thread--group .cf-thread__title', '解散测试群')
    await sleep(800)
    await openPullTab()
    await pickByTitle('决策卡三形态预览')
    await sleep(300)
    await clickSubmit()
    f.bugRejoined = await q(() => ({
      kids: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').trim()
      ),
      dialogOpen: !!document.querySelector('.modal__card')
    }))
    f.bugCtx = await ctxOf('解散测试群')
    // #154 P1-1：群行右键只剩「群设置」，解散收进群设置弹层里。
    await q(() => {
      const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find(
        (e) => (e.textContent || '').trim() === '群设置'
      )
      if (it) it.click()
    })
    await sleep(500)
    f.bugSettings = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            names: [...m.querySelectorAll('.cf-grpdlg__teamrow .cf-grpdlg__name')].map((x) => (x.textContent || '').trim()),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '解散群')
    await sleep(500)
    f.bugDissolveDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            body: (m.querySelector('.modal__body')?.textContent || '').trim(),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '解散群')
    await sleep(1300)
    f.bugAfterDissolve = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      groupStill: [...document.querySelectorAll('.cf-thread--group .cf-thread__title')].some(
        (x) => (x.textContent || '').trim() === '解散测试群'
      ),
      topTitles: [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group) .cf-thread__title')].map(
        (x) => (x.textContent || '').trim()
      ),
      kidsLeft: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team .cf-thread__title')].map((x) =>
        (x.textContent || '').trim()
      )
    }))
    // 团队会话还在：点进去自己的成员与历史都在
    await clickText(
      '.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group) .cf-thread__title',
      '决策卡三形态预览'
    )
    await sleep(900)
    f.bugTeamAfterDissolve = await q(() => {
      const head = document.querySelector('.cf-conv__head')
      return {
        memberBar: head?.querySelectorAll('.cf-members').length ?? 0,
        memberPill: (head?.querySelector('.cf-members .cf-members__entry')?.textContent || '').trim(),
        teamTag: (head?.querySelector('.cf-teamtag')?.textContent || '').trim(),
        msgs: document.querySelectorAll('.cf-msgs .cf-msg').length
      }
    })
    // ── 移除成员（非团队）照旧：普通会话的成员条 → 行尾移除 → 确认后成员少一位
    await q(() => document.querySelector('.cf-conv__head .cf-members .cf-members__entry')?.click())
    await sleep(400)
    f.bugMemberBefore = await q(() => ({
      head: (document.querySelector('.cf-members .cf-members__dd .cf-members__head')?.textContent || '').trim(),
      names: [...document.querySelectorAll('.cf-members .cf-members__dd .cf-members__row .cf-members__name')].map((x) =>
        (x.textContent || '').trim()
      )
    }))
    await q(() => {
      const row = document.querySelector('.cf-members .cf-members__dd .cf-members__row')
      row?.querySelector('.cf-members__del')?.click()
    })
    await sleep(500)
    f.bugMemberDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            body: (m.querySelector('.modal__body')?.textContent || '').trim(),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '移除成员')
    await sleep(1200)
    f.bugMemberAfter = await q(() => {
      const head = document.querySelector('.cf-conv__head')
      return {
        memberPill: (head?.querySelector('.cf-members .cf-members__entry')?.textContent || '').trim(),
        topHasTeam: [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group)')].some(
          (r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim() === '决策卡三形态预览'
        )
      }
    })
    // ── #154 P1-6 清理工作副本：G27/G28 后「决策卡三形态预览」回到顶层、focusRoot 是 team/ 分支的 worktree
    await q(() => {
      const row = [...document.querySelectorAll('.cf-rail .cf-thread:not(.cf-thread--team):not(.cf-thread--group)')].find(
        (r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim() === '决策卡三形态预览'
      )
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 220, clientY: 220 }))
    })
    await sleep(450)
    f.cleanupCtx = await q(() => [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].map((e) => (e.textContent || '').trim()))
    await q(() => {
      const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find(
        (e) => (e.textContent || '').trim() === '清理工作副本'
      )
      it?.click()
    })
    await sleep(450)
    f.cleanupDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '清理工作副本')
    await sleep(800)
    f.cleanupAfter = await q(() => ({
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 120),
      // worktree.remove 回的 warnings 逐条弹成 warning toast（G49）
      warnings: [...document.querySelectorAll('.toast.toast--warning .toast__msg')].map((x) => (x.textContent || '').trim())
    }))

    // ── #154 P0-4 / P0-5 / P1-5 / P1-7 / P1-2 / P1-3：团队四态、等你处理、停止回执、重试、排序、提示、投递回执
    await clickText('.cf-thread--group .cf-thread__title', '团队群：侧栏层级与加入团队')
    await sleep(900)
    const openBar = async () => {
      await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
      await sleep(350)
    }
    const closeBar = async () => {
      await q(() => {
        if (document.querySelector('.cf-gteam__dd')) document.querySelector('.cf-gteambar .cf-members__entry')?.click()
      })
      await sleep(200)
    }
    // 等你处理：让「界面」团队摆一张待确认卡
    await q(() => window.deva.chat.__previewTeamAsk('mem_group_front'))
    await sleep(500)
    await openBar()
    f.waitRows = await q(() => [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].map((r) => ({
      name: (r.querySelector('.cf-members__name')?.textContent || '').trim(),
      state: (r.querySelector('.cf-gteam__state')?.textContent || '').trim()
    })))
    f.waitRail = await q(() => [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => ({
      name: (r.querySelector('.cf-thread__title')?.textContent || '').trim(),
      time: (r.querySelector('.cf-thread__time')?.textContent || '').trim()
    })))
    await closeBar()
    await openTeamRow('界面')
    await sleep(700)
    f.waitOpen = await q(() => ({
      active: [...document.querySelectorAll('.cf-thread--team.is-active')].map((r) => (r.querySelector('.cf-thread__title')?.textContent || '').trim()),
      asks: document.querySelectorAll('.cf-msgs .ask').length
    }))
    // 停止：摆工作中 + 2 个后台任务 → 胶囊出「停止」
    await clickText('.cf-thread--group .cf-thread__title', '团队群：侧栏层级与加入团队')
    await sleep(600)
    await q(() => {
      window.deva.chat.__previewTeamState('mem_group_front', 'idle')
      window.deva.chat.__previewTeamTasks('mem_group_front', 2)
      return window.deva.chat.__previewRunning('mem_group_front', true)
    })
    await sleep(600)
    await openBar()
    f.stopEntry = await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '界面'
      )
      return {
        state: (row?.querySelector('.cf-gteam__state')?.textContent || '').trim(),
        hasStop: !!row?.querySelector('.cf-gteam__stop'),
        hasRetry: !!row?.querySelector('.cf-gteam__retry')
      }
    })
    await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '界面'
      )
      row?.querySelector('.cf-gteam__stop')?.click()
    })
    await sleep(450)
    f.stopDialog = await q(() => {
      const m = document.querySelector('.modal__card')
      return m
        ? {
            title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
            btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim())
          }
        : null
    })
    await clickText('.modal__card .modal__actions button', '停止')
    await sleep(900)
    f.stopAfter = await q(() => ({
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 140),
      rail: [...document.querySelectorAll('.cf-gthread__kids .cf-thread--team')].map((r) => ({
        name: (r.querySelector('.cf-thread__title')?.textContent || '').trim(),
        time: (r.querySelector('.cf-thread__time')?.textContent || '').trim()
      }))
    }))
    await closeBar()
    // 重试：摆失败 → 胶囊出「重试」
    await q(() => window.deva.chat.__previewRunning('mem_group_front', false))
    await sleep(300)
    await q(() => window.deva.chat.__previewTeamState('mem_group_front', 'failed'))
    await sleep(500)
    await openBar()
    f.retryEntry = await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '界面'
      )
      return {
        state: (row?.querySelector('.cf-gteam__state')?.textContent || '').trim(),
        hasRetry: !!row?.querySelector('.cf-gteam__retry')
      }
    })
    await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '界面'
      )
      row?.querySelector('.cf-gteam__retry')?.click()
    })
    await sleep(700)
    f.retryAfter = await q(() => ({
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 140)
    }))
    await closeBar()
    // 排序：让「后端」在忙 → 下拉第一行应是它
    await q(() => window.deva.chat.__previewRunning('mem_group_back', true))
    await sleep(500)
    await openBar()
    f.sortNames = await q(() => [...document.querySelectorAll('.cf-gteam__dd .cf-members__row .cf-members__name')].map((x) => (x.textContent || '').trim()))
    await closeBar()
    await q(() => window.deva.chat.__previewRunning('mem_group_back', false))
    await sleep(300)
    // P1-2 谁会响应：选中群会话输入框，敲 @界面
    await q(() => document.querySelector('.cf-draft__input')?.focus())
    await sleep(150)
    await page.keyboard.type('@界面 你好')
    await sleep(350)
    f.hintText = await q(() => (document.querySelector('.cf-group-hint')?.textContent || '').trim())
    await page.keyboard.press('Escape')
    // P1-3 投递回执：让群会话处于运行中，发一条插入
    await q(() => window.deva.chat.__previewRunning('sess_preview_group', true))
    await sleep(400)
    await q(() => document.querySelector('.cf-draft__input')?.focus())
    await page.keyboard.type('插一句')
    await page.keyboard.press('Enter')
    await sleep(500)
    f.insQueued = await q(() => (document.querySelector('.cf-ins__state')?.textContent || '').trim())
    await q(() => window.deva.chat.__previewDeliverInserts('sess_preview_group'))
    await sleep(700)
    f.insRead = await q(() => (document.querySelector('.cf-ins__state')?.textContent || '').trim())
    await q(() => window.deva.chat.__previewRunning('sess_preview_group', false))
    // P1-1 群设置：右键盘 → 群设置弹层（群名 / 仓库 / 群管理角色 / 团队清单 + 保存）
    await q(() => {
      const row = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').includes('团队群：侧栏层级与加入团队')
      )
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 240, clientY: 240 }))
    })
    await sleep(400)
    await q(() => {
      const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find((e) => (e.textContent || '').trim() === '群设置')
      it?.click()
    })
    await sleep(500)
    f.settings = await q(() => {
      const m = document.querySelector('.modal__card')
      if (!m) return null
      const isCircle = (d) => !!d && !/[LQlq]/.test(d) && (d.match(/A/g) || []).length === 2
      const shapeOf = (el) => el?.querySelector('svg path')?.getAttribute('d') || ''
      const head = m.querySelector('.cf-modal__head')
      const close = m.querySelector('.cf-modal__close')
      const cr = m.getBoundingClientRect()
      const br = close?.getBoundingClientRect()
      return {
        title: (m.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
        inputs: [...m.querySelectorAll('.cf-grpdlg__form input')].length,
        // #223 团队数上限（数字输入，默认 3）
        limit: m.querySelector('.cf-grpdlg__limit')?.value ?? null,
        roles: m.querySelectorAll('.cf-grpdlg__roles .cf-addmenu__item').length,
        teams: [...m.querySelectorAll('.cf-grpdlg__teamrow .cf-grpdlg__name')].map((x) => (x.textContent || '').trim()),
        btns: [...m.querySelectorAll('.modal__actions button')].map((b) => (b.textContent || '').trim()),
        // #154 修正：右上角 ✕（照其它弹窗的 `.cf-modal__head` / `.cf-modal__close` 头部）
        hasHead: !!head,
        closeBtn: !!close,
        closeText: (close?.textContent || '').trim(),
        closeTitle: close?.getAttribute('title') || '',
        // ✕ 真的在卡片右上角：贴右边、贴顶（与卡片上 / 右缘的距离都在卡片内边距 20px 左右）
        closeTop: br && cr ? Math.round(br.top - cr.top) : null,
        closeRight: br && cr ? Math.round(cr.right - br.right) : null,
        // 团队清单头像走 memberPersona：与侧栏团队行同一张脸（同为正圆）
        teamAvaCircle: [...m.querySelectorAll('.cf-grpdlg__teamrow .cf-ava')].map((a) => isCircle(shapeOf(a)))
      }
    })
    // 改群名 → 保存
    await q(() => {
      const m = document.querySelector('.modal__card')
      const ins = m ? [...m.querySelectorAll('.cf-grpdlg__form input')] : []
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      if (ins[0]) {
        set.call(ins[0], '界面协作组')
        ins[0].dispatchEvent(new Event('input', { bubbles: true }))
      }
      return true
    })
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '保存')
    await sleep(900)
    f.settingsAfter = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      titles: [...document.querySelectorAll('.cf-thread--group .cf-thread__title')].map((x) => (x.textContent || '').trim()),
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 120)
    }))
    // #154 修正：群设置弹层的右上角 ✕ 真的能关（与「取消」同一个动作）——再开一次弹层，点 ✕ 后弹层应消失
    await q(() => {
      const row = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').includes('界面协作组')
      )
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 240, clientY: 240 }))
    })
    await sleep(400)
    await q(() => {
      const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find((e) => (e.textContent || '').trim() === '群设置')
      it?.click()
    })
    await sleep(500)
    f.settingsClose = await q(() => {
      const m = document.querySelector('.modal__card')
      const before = !!m
      m?.querySelector('.cf-modal__close')?.click()
      return { before }
    })
    await sleep(500)
    f.settingsClose.after = await q(() => !!document.querySelector('.modal__card'))
    // ── #223 拖拽会话入群 / 移出群（原型）
    // ① 拖一条普通会话行到群行：拖起来源行淡化、群行高亮；松手弹改名输入框（预填会话标题）
    await q(() => {
      const rows = [...document.querySelectorAll('.cf-thread')].filter(
        (r) => !r.classList.contains('cf-thread--group') && !r.classList.contains('cf-thread--team')
      )
      const src = rows.find((r) => r.getAttribute('draggable') === 'true')
      const g = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').includes('界面协作组')
      )
      const dt = new DataTransfer()
      window.__d = { src, g, dt }
      src?.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
      g?.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(300)
    f.dragIn = await q(() => {
      const { src, g, dt } = window.__d || {}
      return {
        types: [...(dt?.types || [])],
        srcTitle: (src?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        srcDragging: !!src?.classList.contains('is-dragging'),
        groupHover: !!g?.classList.contains('is-drop'),
        groupDraggable: g?.getAttribute('draggable') || null
      }
    })
    await q(() => {
      const { src, g, dt } = window.__d || {}
      g?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      src?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(500)
    f.dragPrompt = await q(() => {
      const m = document.querySelector('.modal__card')
      const input = m?.querySelector('input')
      return {
        open: !!m,
        title: (m?.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
        value: input?.value ?? null
      }
    })
    // 非法名（带空格）→ 确认键禁用（当场校验）
    await q(() => {
      const input = document.querySelector('.modal__card input')
      if (!input) return
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, '前 端')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await sleep(200)
    f.dragPromptBad = await q(() => ({
      confirmDisabled: !!document.querySelector('.modal__card .modal__actions .btn--primary')?.disabled
    }))
    // 改成合法名 → 确认 → 入群
    await q(() => {
      const input = document.querySelector('.modal__card input')
      if (!input) return
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, '拖进来的团队')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await sleep(200)
    await clickText('.modal__card .modal__actions .btn--primary', '加入群')
    await sleep(1200)
    f.dragJoined = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      kids: [...document.querySelectorAll('.cf-thread--team .cf-thread__title')].map((x) => (x.textContent || '').trim()),
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 160)
    }))
    // ② 满员（此时 3 个团队 = 默认上限 3）：再拖一条普通会话到群行 → 直接 toast，不弹输入框
    await q(() => {
      const rows = [...document.querySelectorAll('.cf-thread')].filter(
        (r) => !r.classList.contains('cf-thread--group') && !r.classList.contains('cf-thread--team')
      )
      const src = rows.find((r) => r.getAttribute('draggable') === 'true')
      const g = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').includes('界面协作组')
      )
      const dt = new DataTransfer()
      src?.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
      g?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      src?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(600)
    f.dragFull = await q(() => ({
      dialogOpen: !!document.querySelector('.modal__card'),
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 160)
    }))
    // ③ 拖团队行 → 拖出群簇、悬停到顶层列表里与普通会话平行的位置（不再要求拖到底部条）→ 整块列表高亮
    //    → 松手弹确认框 → 确认后移出
    await q(() => {
      const kid = document.querySelector('.cf-thread--team')
      const top = [...document.querySelectorAll('.cf-list > .cf-thread')].find((r) => !r.classList.contains('cf-thread--group'))
      const dt = new DataTransfer()
      window.__d2 = { kid, top, dt }
      kid?.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(300)
    // 悬停在群簇（群行 / 团队行）上不算落点：不应高亮
    f.dragOutBar = await q(() => {
      const { kid, dt } = window.__d2 || {}
      const g = document.querySelector('.cf-gthread')
      g?.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return {
        kidTitle: (kid?.querySelector('.cf-thread__title')?.textContent || '').trim(),
        kidDragging: !!kid?.classList.contains('is-dragging'),
        hasTop: !!document.querySelector('.cf-list > .cf-thread:not(.cf-thread--group)'),
        hasBottomBar: !!document.querySelector('.cf-teamdrop'),
        types: [...(dt?.types || [])]
      }
    })
    await sleep(200)
    f.dragOutBar.groupHover = await q(() => !!document.querySelector('.cf-list.is-drop-out'))
    // 悬停到顶层普通会话行（与它平行）→ 整块列表高亮
    await q(() => {
      const { top, dt } = window.__d2 || {}
      top?.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(200)
    f.dragOutBar.hover = await q(() => !!document.querySelector('.cf-list.is-drop-out'))
    await q(() => {
      const { top, dt } = window.__d2 || {}
      top?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      window.__d2?.kid?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(500)
    f.dragOutConfirm = await q(() => {
      const m = document.querySelector('.modal__card')
      return {
        open: !!m,
        title: (m?.querySelector('.cf-modal__title, .modal__title')?.textContent || '').trim(),
        highlightGone: !document.querySelector('.cf-list.is-drop-out')
      }
    })
    await q(() => {
      document
        .querySelector('.modal__card .modal__actions .btn--danger, .modal__card .modal__actions .btn--primary')
        ?.click()
    })
    await sleep(1200)
    f.dragOutAfter = await q(() => ({
      highlightGone: !document.querySelector('.cf-list.is-drop-out'),
      hasBottomBar: !!document.querySelector('.cf-teamdrop'),
      kids: [...document.querySelectorAll('.cf-thread--team .cf-thread__title')].map((x) => (x.textContent || '').trim()),
      toast: [...document.querySelectorAll('[class*="toast"]')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 160)
    }))
    // ④ 群设置「团队数上限」改成 5 → 保存 → 重开看到 5 → 再拖一条进群不再被满员挡住（弹输入框）
    const openGroupSettings = async () => {
      await q(() => {
        const row = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
          (r.querySelector('.cf-thread__title')?.textContent || '').includes('界面协作组')
        )
        row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 240, clientY: 240 }))
      })
      await sleep(400)
      await q(() => {
        const it = [...document.querySelectorAll('.cf-ctx [role="menuitem"]')].find(
          (e) => (e.textContent || '').trim() === '群设置'
        )
        it?.click()
      })
      await sleep(500)
    }
    await openGroupSettings()
    await q(() => {
      const input = document.querySelector('.cf-grpdlg__limit')
      if (!input) return
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(input, '5')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await sleep(200)
    await clickText('.modal__card .modal__actions button', '保存')
    await sleep(900)
    await openGroupSettings()
    f.limitSaved = await q(() => ({ limit: document.querySelector('.cf-grpdlg__limit')?.value ?? null }))
    await q(() => document.querySelector('.cf-modal__close')?.click())
    await sleep(400)
    await q(() => {
      const rows = [...document.querySelectorAll('.cf-thread')].filter(
        (r) => !r.classList.contains('cf-thread--group') && !r.classList.contains('cf-thread--team')
      )
      const src = rows.find((r) => r.getAttribute('draggable') === 'true')
      const g = [...document.querySelectorAll('.cf-thread--group')].find((r) =>
        (r.querySelector('.cf-thread__title')?.textContent || '').includes('界面协作组')
      )
      const dt = new DataTransfer()
      src?.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
      g?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      src?.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await sleep(600)
    f.dragAfterRaise = await q(() => ({ dialogOpen: !!document.querySelector('.modal__card') }))
    await q(() => document.querySelector('.modal__card .modal__actions .btn--ghost')?.click())
    await sleep(300)

    // ── #154 界面缺口（快照注入一次刷新验三件）：回传卡 checks / links、停止团队按 parentId 取群、
    //    定时任务告知（report.task）不判 summary。种子不动，只在快照里改会话 / 消息。
    const chatPersistSrc = fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/chat-persist.ts'), 'utf8')
    const chatKey = /CHAT_MOCK_STORAGE_KEY = '([^']+)'/.exec(chatPersistSrc)[1]
    const chatVer = Number(/CHAT_MOCK_STORAGE_VERSION = (\d+)/.exec(chatPersistSrc)[1])
    f.injected = await q(
      async (key, v) => {
        const list = await window.deva.chat.listAllSessions('')
        const messages = {}
        for (const s of list) messages[s.id] = await window.deva.chat.loadSession(s.id, '')
        const reportSession = '回传卡判据会话（G47）'
        const rep = list.find((s) => s.id === 'sess_preview_3')
        if (rep) rep.title = reportSession
        // ① 回传卡：report.checks / report.links 有值（纯汇报形态）
        messages.sess_preview_3 = [
          ...(messages.sess_preview_3 || []),
          {
            role: 'user',
            text: '界面：侧栏群层级与加入团队',
            attachments: [],
            notify: true,
            quiet: true,
            report: {
              id: 'rep_g47',
              member: '界面',
              title: '侧栏群层级与加入团队',
              summary: '',
              steps: [{ label: 'did', text: '侧栏群会话挂团队缩进，加入团队后侧栏跟着更新。' }],
              needsVerdict: false,
              files: [],
              checks: ['判据：check-154-group-ui 全绿（G47 标记）', '测试：npm run typecheck 0 错'],
              links: ['https://example.com/deva/report#g48-checks-links']
            }
          }
        ]
        // ② 停止归属：群还挂着这个团队，但团队会话自己没有 parentId（= 已被移出群 / 归属断了）
        const team = list.find((s) => s.id === 'mem_group_back')
        if (team) {
          delete team.parentId
          team.title = '后端停止归属'
        }
        const grp = list.find((s) => s.id === 'sess_preview_group')
        const entry = grp && Array.isArray(grp.members) ? grp.members.find((x) => x.sessionId === 'mem_group_back') : null
        if (entry) entry.name = '后端停止归属'
        // ③ 定时任务「只是告知」：quiet 通知 + 以任务身份显示的回复（前一条 quiet 是轮起点）
        const headline = '每晚汇总：昨天 7 次提交'
        messages.sess_preview_group = [
          ...(messages.sess_preview_group || []),
          {
            role: 'user',
            text: headline,
            attachments: [],
            notify: true,
            quiet: true,
            handoff: { title: '每晚汇总', summary: '昨天 7 次提交', content: '', needsAction: false }
          },
          {
            role: 'assistant',
            blocks: [{ kind: 'text', text: headline + '\n\n昨天共 7 次提交，其中 3 次只改文档。' }]
          }
        ]
        localStorage.setItem(key, JSON.stringify({ v, sessions: list, messages }))
        return { key, v, groupTitle: grp ? grp.title : '', reportSession, sessions: list.length }
      },
      chatKey,
      chatVer
    )
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    // ① 回传卡：打开注入了 report 的会话
    await q((title) => {
      const el = [...document.querySelectorAll('.cf-rail .cf-thread__title')].find(
        (x) => (x.textContent || '').trim() === title
      )
      el?.click()
    }, f.injected.reportSession)
    await sleep(900)
    f.reportCard = await q(() => {
      const card = document.querySelector('.cf-hf')
      if (!card) return null
      return {
        labels: [...card.querySelectorAll('.cf-hf__sub')].map((x) => (x.textContent || '').trim()),
        checks: [...card.querySelectorAll('.cf-hf__check')].map((x) => (x.textContent || '').trim()),
        links: [...card.querySelectorAll('.cf-hf__link')].map((a) => ({
          text: (a.textContent || '').trim(),
          href: a.getAttribute('href') || '',
          target: a.getAttribute('target') || ''
        }))
      }
    })
    // ②③ 打开团队群：停止归属 + 定时任务告知的发言身份
    await q((title) => {
      const el = [...document.querySelectorAll('.cf-thread--group .cf-thread__title')].find(
        (x) => (x.textContent || '').trim() === title
      )
      el?.click()
    }, f.injected.groupTitle)
    await sleep(900)
    f.taskSpeaker = await q(() => {
      const hit = [...document.querySelectorAll('.cf-msg')].find((m) => (m.textContent || '').includes('昨天共 7 次提交'))
      if (!hit) return null
      return {
        cls: hit.className,
        summaryTag: [...hit.querySelectorAll('.cf-gtag--summary')].map((x) => (x.textContent || '').trim()),
        taskFace: !!hit.querySelector('.cf-taskface'),
        name: (hit.querySelector('.cf-msg__name')?.textContent || '').trim()
      }
    })
    await q(() => window.deva.chat.__previewRunning('mem_group_back', true))
    await sleep(500)
    // 先点开这条团队会话一次（让 store 缓存它的 runtime——__previewRunning 的 turn_start 只给已缓存 / 正在看的会话置流式）
    await q(() => {
      const el = [...document.querySelectorAll('.cf-thread__title')].find(
        (x) => (x.textContent || '').trim() === '后端停止归属'
      )
      el?.click()
    })
    await sleep(800)
    await q((title) => {
      const el = [...document.querySelectorAll('.cf-thread--group .cf-thread__title')].find(
        (x) => (x.textContent || '').trim() === title
      )
      el?.click()
    }, f.injected.groupTitle)
    await sleep(900)
    await q(() => window.deva.chat.__previewRunning('mem_group_back', true))
    await sleep(600)
    await q(() => document.querySelector('.cf-gteambar .cf-members__entry')?.click())
    await sleep(400)
    f.orphanStopEntry = await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '后端停止归属'
      )
      return { hasStop: !!row?.querySelector('.cf-gteam__stop') }
    })
    await q(() => {
      const row = [...document.querySelectorAll('.cf-gteam__dd .cf-members__row')].find(
        (r) => (r.querySelector('.cf-members__name')?.textContent || '').trim() === '后端停止归属'
      )
      row?.querySelector('.cf-gteam__stop')?.click()
    })
    await sleep(450)
    await clickText('.modal__card .modal__actions button', '停止')
    await sleep(900)
    f.orphanStopAfter = await q(() => ({
      toast: [...document.querySelectorAll('.toast')].map((x) => (x.textContent || '').trim()).filter(Boolean).join(' | ').slice(0, 200)
    }))

  } finally {
    await browser.close()
  }

  console.log('\n[断言]')
  check('G1', '旧版本 localStorage 快照不生效（回落新种子）', () => {
    const p = []
    if (f.seed.hasStale) p.push('页面里出现了旧快照的残留会话')
    if (f.seed.groups.length < 2) p.push('种子里的群会话没出来：' + JSON.stringify(f.seed.groups))
    return p
  })
  check('G2', '侧栏群行是父行，团队会话缩进挂在下面（字号小一档、带左引导线）', () => {
    const p = []
    if (!f.rail.hasChev) p.push('群行没有折叠 chevron')
    if (f.rail.kidsCount !== 2) p.push(`群行下挂的团队行 ${f.rail.kidsCount} 条（应为 2）`)
    if (!f.rail.kidsIndented) p.push('团队行没有缩进 / 左引导线')
    if (!(f.rail.teamFont < f.rail.groupFont)) p.push(`团队行字号 ${f.rail.teamFont} 不小于群行 ${f.rail.groupFont}`)
    if (!/2 个团队/.test(f.rail.groupSummary)) p.push('群行摘要没写团队数：' + f.rail.groupSummary)
    return p
  })
  check('G3', 'chevron 折叠 / 展开：折叠后团队行收起、群行仍显示摘要，且不切会话', () => {
    const p = []
    if (f.collapsed.kids !== 0) p.push('折叠后团队行还在')
    if (!/2 个团队/.test(f.collapsed.summary)) p.push('折叠后群行摘要丢了：' + f.collapsed.summary)
    if (f.expanded !== 1) p.push('再点一次没展开：' + f.expanded)
    return p
  })
  check('G4', '群头部团队入口：层叠图标（区别于成员的 Users）+ 叠放头像 + 计数；点开下拉列出全部团队（头像 + 名字 + 分支 + 状态），点一行进它的单聊', () => {
    const p = []
    const e = f.groupEntry
    if (!e.exists) p.push('群头部没有团队入口')
    else {
      if (!e.icon) p.push('团队入口没有图标')
      if (!/lucide-layers/.test(e.iconClass || '')) p.push('团队入口图标不是层叠图标（应区别于成员的 Users）：' + e.iconClass)
      if (e.stack !== 2) p.push('叠放头像枚数：' + e.stack)
      if (e.label !== '2 个团队') p.push('入口计数不对：' + e.label)
      if (e.entries !== 1) p.push('团队入口不是一枚紧凑胶囊：' + e.entries)
    }
    if (f.group.pills.length !== 2) p.push('下拉团队行数：' + JSON.stringify(f.group.pills))
    const dirs = f.group.pills.map((x) => x.dir)
    if (!dirs.includes('team/ui') || !dirs.includes('team/api')) p.push('分支标签不对：' + JSON.stringify(dirs))
    if (!f.group.pills.every((x) => /空闲|工作中/.test(x.state))) p.push('状态没写：' + JSON.stringify(f.group.pills))
    if (!f.group.pills.every((x) => x.avatar)) p.push('下拉行里没有头像：' + JSON.stringify(f.group.pills))
    if (!/2 个团队/.test(f.groupTeams?.head || '')) p.push('下拉标题不对：' + f.groupTeams?.head)
    if (!f.teamPillOpen.clicked) p.push('下拉里没点到团队行')
    if (!f.teamPillOpen.activeTeam.length) p.push('点团队行没进团队单聊')
    if (f.teamPillOpen.want && !(f.teamPillOpen.activeTeam[0] || '').includes(f.teamPillOpen.want))
      p.push(`点的是「${f.teamPillOpen.want}」，进去的却是「${f.teamPillOpen.activeTeam[0]}」`)
    return p
  })
  check('G5', '群消息三类发言：不显示的成员通知真的不显示；团队发言带「团队」标；群管理（主智能体）的发言身份名写「群管理」而不是角色名，汇总那条单独一块带「汇总」标', () => {
    const p = []
    if (f.group.quietShown) p.push('成员通知被画成了用户气泡（quiet 通知缺 notify 标记）')
    if (f.group.quietCount < 1) p.push('没有 quiet 轮起点')
    const team = f.group.msgs.filter((m) => m.tag === '团队')
    const sum = f.group.msgs.filter((m) => m.tag === '汇总')
    if (team.length < 2) p.push(`带「团队」标的发言 ${team.length} 条（应 ≥2）`)
    if (sum.length !== 1) p.push(`带「汇总」标的发言 ${sum.length} 条（应为 1）`)
    if (!sum.every((m) => /is-gsummary/.test(m.cls))) p.push('汇总那条没有单独一块的样式类 is-gsummary')
    if (!f.group.msgs.some((m) => /is-user/.test(m.cls) && !/is-quiet/.test(m.cls))) p.push('用户气泡没了')
    // 群管理 = 群会话的主智能体（种子群是 Deva）：它自己的发言（直接分派 / 汇总）身份名都写「群管理」
    const managerMsgs = f.group.msgs.filter((m) => m.name === '群管理')
    const direct = managerMsgs.filter((m) => m.tag !== '汇总')
    if (direct.length < 1) p.push('群管理的直接发言（分派那一类）没写成「群管理」：' + JSON.stringify(f.group.msgs.map((m) => m.name)))
    if (sum.length && !sum.every((m) => m.name === '群管理')) p.push('汇总那条的发言身份名不是「群管理」：' + JSON.stringify(sum.map((m) => m.name)))
    if (f.group.msgs.some((m) => m.name === 'Deva')) p.push('群会话里还有发言身份名写成角色名「Deva」的消息')
    // 输入框的发言对象也写「群管理」（种子群的主智能体角色是 Deva）
    if (!/群管理/.test(f.group.ph || '')) p.push('群会话输入框的占位提示没写「群管理」：' + JSON.stringify(f.group.ph))
    if (/Deva/.test(f.group.ph || '')) p.push('群会话输入框的占位提示还在写角色名：' + JSON.stringify(f.group.ph))
    return p
  })
  check('G6', '空群是其中一条状态、不是第一条群会话；空态提示指向「加入团队」，输入框左下角有入口', () => {
    const p = []
    if (!/团队群/.test(f.empty.firstGroup)) p.push('第一条群会话不是有数据的团队群：' + f.empty.firstGroup)
    if (!f.empty.firstGroupHasKids) p.push('第一条群会话下面没有团队行')
    if (f.empty.emptyTitles.length < 2) p.push('没有空群这条状态')
    if (!/加入团队/.test(f.emptyView.hint)) p.push('空群空态没指向「加入团队」：' + f.emptyView.hint)
    if (f.emptyView.teamBar !== 0) p.push('空群头部不该有团队条')
    if (!f.emptyView.addChip.some((t) => t.includes('加入团队'))) p.push('输入框左下角没有「加入团队」：' + JSON.stringify(f.emptyView.addChip))
    return p
  })
  check('G7', '加入团队 · 新建：非法名留在弹层里报原因；合法名加入后团队条 / 团队行 / 侧栏都多一位', () => {
    const p = []
    if (!f.badName.open) p.push('非法名时弹层关了')
    if (!f.badName.err) p.push('非法名没有在弹层里给原因')
    if (f.addedNew.dialogOpen) p.push('加入成功后弹层没关')
    if (!f.addedNew.pills.includes('验收团队')) p.push('下拉团队里没有新团队：' + JSON.stringify(f.addedNew.pills))
    if (!f.addedNew.kids.includes('验收团队')) p.push('侧栏团队行里没有新团队：' + JSON.stringify(f.addedNew.kids))
    if (f.addedNew.entry?.label !== '验收团队') p.push('只有一个团队时入口没直接写团队名：' + JSON.stringify(f.addedNew.entry?.label))
    if (!/验收团队/.test(f.addedNew.toast)) p.push('没给成功提示：' + f.addedNew.toast)
    return p
  })
  check('G8', '加入团队 · 重复点幂等：同名再加不新增、提示「本来就在群里」', () => {
    const p = []
    if (f.addedAgain.pills.filter((x) => x === '验收团队').length !== 1) p.push('同名团队出现了两份：' + JSON.stringify(f.addedAgain.pills))
    if (!/本来就在群里/.test(f.addedAgain.toast)) p.push('没给幂等提示：' + f.addedAgain.toast)
    return p
  })
  check('G9', '加入团队 · 拉已有会话：清单有可选项；加入后它挂到群下、不再留在顶层列表', () => {
    const p = []
    if (!f.pullList.length) p.push('「拉已有会话」清单为空')
    if (f.pulled.dialogOpen) p.push('加入成功后弹层没关')
    if (f.pulled.pills.length !== 2) p.push('空群里的下拉团队应 2 条（验收团队 + 拉进来的）：' + JSON.stringify(f.pulled.pills))
    if (f.pulled.entry?.label !== '2 个团队') p.push('加入后入口计数没变成「2 个团队」：' + JSON.stringify(f.pulled.entry?.label))
    const pulledName = f.pulled.pills.find((x) => x !== '验收团队')
    if (!pulledName) p.push('团队条里没有拉进来的那条会话：' + JSON.stringify(f.pulled.pills))
    if (pulledName && !f.pulled.kids.includes(pulledName)) p.push('侧栏团队行里没有拉进来的那条：' + JSON.stringify(f.pulled.kids))
    if (pulledName && f.pulled.topLevelTitles.includes(pulledName)) p.push('拉进群后它还在顶层会话列表里：' + JSON.stringify(f.pulled.topLevelTitles))
    return p
  })
  check('G10', '新建会话 → 团队群：选仓库（+ 群管理角色）后真的多出一条群会话并切进去', () => {
    const p = []
    if (!f.newGroupDlg || !/新建团队群/.test(f.newGroupDlg.title)) p.push('没弹选仓库弹层：' + JSON.stringify(f.newGroupDlg))
    if (f.newGroupDlg && f.newGroupDlg.rows < 1) p.push('选仓库清单为空')
    if (f.newGroup.rowsAdded !== 1) p.push('新增会话数：' + f.newGroup.rowsAdded)
    if (f.newGroup.dialogOpen) p.push('确认后弹层没关')
    if (!/cf-thread--group/.test(f.newGroup.active.cls)) p.push('新建的不是群会话：' + JSON.stringify(f.newGroup.active))
    return p
  })
  check('G11', '右键「转为团队群」：新建群会话「<原题> 的团队群」带群（行上有「群」标、切到新群），原会话整体成为它的第一个团队（缩进挂在群下、不再在顶层），右键不再给这项', () => {
    const p = []
    if (!f.ctxPlain.includes('转为团队群')) p.push('普通会话右键没有「转为团队群」：' + JSON.stringify(f.ctxPlain))
    if (f.converted.dialogOpen) p.push('确认后弹层没关')
    const g = f.converted.newGroup
    if (!g) p.push('转完没切到新群会话（.cf-thread--group.is-active 没找到）')
    else {
      if (g.title !== '把导入失败文案统一口径 的团队群') p.push('新群标题不对：' + JSON.stringify(g.title))
      if (g.badge !== '群') p.push('新群行上没「群」标：' + JSON.stringify(g.badge))
      if (!/^1 个团队/.test(g.sub)) p.push('新群摘要不是 1 个团队：' + JSON.stringify(g.sub))
      if (g.kidNames.length !== 1 || g.kidNames[0] !== '把导入失败文案统一口径')
        p.push('新群名下的团队行不对：' + JSON.stringify(g.kidNames))
    }
    const t = f.converted.origAsTeam
    if (!t.found) p.push('原会话没成为新群的团队行（.cf-gthread__kids .cf-thread--team 里找不到）')
    else {
      if (t.parentTitle !== '把导入失败文案统一口径 的团队群') p.push('原会话挂错了群：' + JSON.stringify(t.parentTitle))
      if (t.topHas) p.push('转完原会话还在顶层列表里（不再是一条群会话，应只在群下）')
    }
    if (f.converted.ctxAfter.includes('转为团队群')) p.push('已经是团队群了还显示「转为团队群」')
    if (!/原会话成了第一个团队/.test(f.converted.toast || '')) p.push('转换后的提示没说明原会话成了第一个团队：' + JSON.stringify(f.converted.toast))
    return p
  })
  check('G12', '刷新后 mock 状态仍在（新建团队群 / 加入的团队 / 转换出来的群都还在）', () => {
    const p = []
    if (f.afterReload.root <= 0) p.push('刷新后白屏')
    if (!f.afterReload.converted) p.push('转换过的会话刷新后不是群了')
    if (!f.afterReload.kids.includes('验收团队')) p.push('刷新后加入的团队没了：' + JSON.stringify(f.afterReload.kids))
    if (f.afterReload.groups.length < 4) p.push('刷新后群会话数：' + JSON.stringify(f.afterReload.groups))
    return p
  })
  check('G13', '全程无 pageerror / console error（白屏即 React 崩）', () => (errs.length ? errs.slice(0, 6) : true))

  check('G14', '多选 · 零选时确认禁用；勾 2 个计数与按钮文案跟着变；取消不误加；再打开勾选不残留', () => {
    const p = []
    if (!f.multi0 || f.multi0.rows < 10) p.push('候选会话少于 10 条（一次选 10 个以上不够）：' + (f.multi0 && f.multi0.rows))
    if (!f.multi0?.submitDisabled) p.push('一个都没选时确认按钮没禁用：' + JSON.stringify(f.multi0))
    if (f.multi0?.checked !== 0) p.push('打开时就有勾选残留')
    if (f.multi2?.checked !== 2) p.push('勾 2 个后选中数：' + JSON.stringify(f.multi2))
    if (!/加入 2 个/.test(f.multi2?.submitLabel || '')) p.push('按钮文案没写数量：' + f.multi2?.submitLabel)
    if (!/已选 2 个会话/.test(f.multi2?.count || '')) p.push('没有「已选 N 个会话」计数：' + f.multi2?.count)
    if (f.multi2?.inputs?.length !== 2 || f.multi2.inputs.some((n) => !n)) p.push('勾上后没有给团队名输入框预填会话标题：' + JSON.stringify(f.multi2?.inputs))
    if (f.multiCancelled.dialogOpen) p.push('点取消弹层没关')
    if (f.multiCancelled.pills.length !== f.multiBefore.pills.length) p.push('取消后团队条变了（误加）：' + JSON.stringify(f.multiCancelled.pills))
    if (f.multiReopen?.checked !== 0) p.push('再打开勾选没清空：' + JSON.stringify(f.multiReopen))
    if (!f.multiReopen?.submitDisabled) p.push('再打开时确认按钮没禁用')
    return p
  })
  check('G15', '多选 · 名字有问题的行当场红字（含空格 / 重名 / 17 字超限）；改好后一次加入 3 个，团队条 / 侧栏 / 群行摘要同步', () => {
    const p = []
    if (f.multiBad?.checked !== 3) p.push('勾 3 个后选中数：' + JSON.stringify(f.multiBad))
    const notes = f.multiBad?.notes || []
    if (!notes.some((n) => /不能含空格和 @/.test(n))) p.push('含空格的团队名没给红字：' + JSON.stringify(notes))
    if (!notes.some((n) => /已有叫「界面」的团队了，换个名字/.test(n))) p.push('重名的团队名没给红字：' + JSON.stringify(notes))
    if (!f.multiBadSubmit.dialogOpen) p.push('名字有问题时弹层却关了')
    if (!f.multiBadSubmit.notes?.some((n) => /不能含空格和 @|已有叫/.test(n))) p.push('提交被拦时没给原因')
    if (!f.multi17?.notes?.some((n) => /最多 16 个字/.test(n))) p.push('17 个字没提示超限：' + JSON.stringify(f.multi17?.notes))
    if (f.multiFixed?.notes?.length) p.push('改好名字后红字没消：' + JSON.stringify(f.multiFixed.notes))
    if (f.multiJoined.dialogOpen) p.push('加入成功后弹层没关')
    if (f.multiJoined.pills.length !== 5) p.push('下拉团队总数应 5：' + JSON.stringify(f.multiJoined.pills))
    if (f.multiJoined.entry?.label !== '5 个团队') p.push('入口计数没同步到「5 个团队」：' + JSON.stringify(f.multiJoined.entry?.label))
    if (f.multiJoined.entry?.stack !== 3) p.push('入口叠放头像应 3 枚（封顶）：' + f.multiJoined.entry?.stack)
    if (f.multiJoined.kids.length !== 5) p.push('侧栏团队行应 5 条：' + JSON.stringify(f.multiJoined.kids))
    if (!f.multiJoined.pills.includes('导出日志打包'))
      p.push('改名后的团队没进下拉名单：' + JSON.stringify(f.multiJoined.pills))
    if (!f.multiJoined.kids.includes('界面组') || !f.multiJoined.kids.includes('导出日志打包'))
      p.push('改名后的团队没进侧栏团队行：' + JSON.stringify(f.multiJoined.kids))
    if (!/已加入 3 个团队/.test(f.multiJoined.toast)) p.push('成功提示不对：' + f.multiJoined.toast)
    if (!/^5 个团队/.test(f.multiJoined.summary)) p.push('群行摘要数字没同步：' + f.multiJoined.summary)
    const left = f.multiAfterList || []
    if (left.some((t) => /备份目录的清理策略|导出 日志 打包|^界面$/.test(t))) p.push('已进群的会话还留在候选清单里：' + JSON.stringify(left))
    return p
  })
  check('G16', '极限 · 一次全选 11 个：前 10 个一次进群（成员上限 10），多出来的被挡住并在弹层里说清；10 位团队时头部仍是一枚紧凑入口（不撑高、不横向溢出）', () => {
    const p = []
    if (f.newEmptyGroup.pills.length !== 0) p.push('新建的群一开始就有团队条：' + JSON.stringify(f.newEmptyGroup.pills))
    if (!/还没有团队/.test(f.newEmptyGroup.summary)) p.push('0 团队群行摘要不对：' + f.newEmptyGroup.summary)
    if (f.bulk0?.rows !== 11) p.push('候选应有 11 条：' + (f.bulk0 && f.bulk0.rows))
    if (f.bulkPicked?.checked !== 11) p.push('全选后选中数：' + JSON.stringify(f.bulkPicked))
    if (!/加入 11 个/.test(f.bulkPicked?.submitLabel || '')) p.push('全选后按钮文案：' + f.bulkPicked?.submitLabel)
    if (f.bulkRenamed?.notes?.some((n) => /最多 16 个字/.test(n))) p.push('长标题那条没提示超限')
    if (f.bulkJoined.kids.length !== 10) p.push(`侧栏团队行应 10 条：${f.bulkJoined.kids.length}`)
    if (f.bulkJoined.pills.length !== 10) p.push(`下拉团队行应 10 条：${f.bulkJoined.pills.length}`)
    if (f.bulkJoined.entry?.label !== '10 个团队') p.push('入口计数不对：' + JSON.stringify(f.bulkJoined.entry?.label))
    if (f.bulkJoined.entry?.stack !== 3) p.push('入口叠放头像应 3 枚（封顶）：' + f.bulkJoined.entry?.stack)
    if (f.bulkJoined.entry?.entries !== 1) p.push('10 位团队时入口不止一枚：' + f.bulkJoined.entry?.entries)
    if (!/^10 个团队/.test(f.bulkJoined.summary)) p.push('群行摘要数字不对：' + f.bulkJoined.summary)
    if (f.bulkJoined.dialogOpen === false) p.push('多的那 1 个被挡住时弹层却关了（用户看不到原因）')
    const notes = f.bulkJoined.dialog?.notes || []
    if (!notes.some((n) => /已加入 10 个/.test(n) && /成员已满/.test(n))) p.push('部分失败没在弹层里说清：' + JSON.stringify(notes))
    if (f.bulkJoined.dialog?.rows !== 1) p.push('已进群的没从候选里拿掉：' + f.bulkJoined.dialog?.rows)
    if (f.bulkJoined.barH > 1) p.push('团队入口横向溢出：' + f.bulkJoined.barH)
    if (f.bulkJoined.railH > 1) p.push('侧栏横向溢出：' + f.bulkJoined.railH)
    if (f.bulkJoined.docH > 1) p.push('整页横向溢出：' + f.bulkJoined.docH)
    if (f.bulkJoined.headerH > 120) p.push('10 位团队把头部撑到 ' + Math.round(f.bulkJoined.headerH) + 'px（应 ≤120：入口是一枚胶囊）')
    return p
  })
  check('G16b', '团队入口下拉：点开列出全部 10 个团队（头像 + 名字 + 分支 + 状态，每行有铅笔），点一行进它的单聊，浮层不出视口', () => {
    const p = []
    const e = f.bulkEntry || {}
    if (!e.exists) p.push('10 团队时头部没有团队入口')
    else {
      if (!e.icon || e.entries !== 1) p.push('团队入口不是一枚图标胶囊：' + JSON.stringify({ icon: e.icon, entries: e.entries }))
      if (e.label !== '10 个团队') p.push('入口计数不对：' + e.label)
      if (e.stack !== 3) p.push('入口叠放头像枚数：' + e.stack)
    }
    if (!f.bulkMore?.open) p.push('点团队入口没弹下拉')
    if (f.bulkMore?.rows?.length !== 10) p.push('下拉应列出全部 10 个团队：' + (f.bulkMore?.rows || []).length)
    if (!/10 个团队/.test(f.bulkMore?.head || '')) p.push('下拉标题不对：' + f.bulkMore?.head)
    const rows = f.bulkMore?.rows || []
    if (!rows.every((r) => r.avatar && /空闲|工作中/.test(r.state))) p.push('下拉行缺头像或状态：' + JSON.stringify(rows.slice(0, 2)))
    if (!rows.every((r) => !!r.dir)) p.push('下拉行缺第二行（分支 / 职责）：' + JSON.stringify(rows.slice(0, 2)))
    if (!rows.every((r) => r.edit)) p.push('下拉行不是每行都有铅笔改名入口')
    if (f.bulkMore?.ddOverflow > 1) p.push('下拉横向溢出：' + f.bulkMore?.ddOverflow)
    if (f.bulkMore && (f.bulkMore.right > f.bulkMore.vw + 1 || f.bulkMore.left < -1))
      p.push(`下拉出视口左右缘：${f.bulkMore.left}..${f.bulkMore.right} / ${f.bulkMore.vw}`)
    if (f.bulkMore && f.bulkMore.bottom > f.bulkMore.vh + 1) p.push(`下拉出视口下缘：${f.bulkMore.bottom} > ${f.bulkMore.vh}`)
    if (!f.bulkMoreOpen?.clicked) p.push('下拉里没点到团队行')
    if (!f.bulkMoreOpen?.active) p.push('点下拉里的团队没进它的单聊')
    if (f.bulkMoreOpen?.want && !(f.bulkMoreOpen.active || '').includes(f.bulkMoreOpen.want))
      p.push(`点的是「${f.bulkMoreOpen.want}」，进去的却是「${f.bulkMoreOpen.active}」`)
    if (f.bulkMoreOpen?.ddOpen) p.push('点完下拉没收起')
    return p
  })
  check('G17', '改名入口：点开团队入口、下拉行尾的铅笔 → 弹层预填原名；撞名被拒（原名保留）；合法名保存后下拉 / 侧栏 / 提示同步', () => {
    const p = []
    if (!f.renameOpen || !/重命名团队/.test(f.renameOpen.title)) p.push('没弹改名弹层：' + JSON.stringify(f.renameOpen))
    if (f.renameOpen && f.renameOpen.value !== '界面') p.push('改名弹层没预填原名：' + f.renameOpen.value)
    if (!f.renameDup?.notes?.some((n) => /已有叫「后端」的团队了，换个名字/.test(n))) p.push('改名撞名没给红字：' + JSON.stringify(f.renameDup?.notes))
    if (!f.renameDupSubmit.dialogOpen) p.push('撞名时弹层却关了')
    if (f.renameDupSubmit.pills.includes('后端') && f.renameDupSubmit.pills.filter((x) => x === '后端').length > 1)
      p.push('撞名后出现了两个「后端」：' + JSON.stringify(f.renameDupSubmit.pills))
    if (f.renameDupSubmit.pills.length !== 5) p.push('撞名被拒后团队列表变了：' + JSON.stringify(f.renameDupSubmit.pills))
    if (f.renamed.dialogOpen) p.push('改名成功后弹层没关' + (f.renamed.notes?.length ? '（弹层里还写着：' + f.renamed.notes.join(' / ') + '）' : ''))
    if (!f.renamed.pills.includes('界面主组')) p.push('改名后下拉名单没同步：' + JSON.stringify(f.renamed.pills))
    if (f.renamed.pills.includes('界面')) p.push('改名后旧名还在：' + JSON.stringify(f.renamed.pills))
    if (!f.renamed.kids.includes('界面主组')) p.push('改名后侧栏团队行没同步：' + JSON.stringify(f.renamed.kids))
    if (!/界面.*界面主组/.test(f.renamed.toast)) p.push('改名成功提示不对：' + f.renamed.toast)
    return p
  })
  check('G18', '极限 · 窄窗口（940 / 900 / 760px）：无横向溢出、头部按钮都在视口内、团队入口仍是一枚（收起头像与完整文案，只留图标 + 数字）、头部高 ≤120px、角色名不被挤扁、缩进行仍有左引导线', () => {
    const p = []
    // 宽屏（1280）：入口显示叠放头像 + 完整计数
    if (!f.wideEntry?.exists) p.push('1280px 群头部没有团队入口')
    else {
      if (f.wideEntry.label !== '5 个团队') p.push('1280px 入口计数不对：' + f.wideEntry.label)
      if (!f.wideEntry.fullShown) p.push('1280px 入口没显示完整计数')
      if (f.wideEntry.shortShown) p.push('1280px 不该显示窄窗短文案')
      if (!f.wideEntry.stackShown || f.wideEntry.stack !== 3)
        p.push('1280px 入口没叠放 3 枚头像：' + JSON.stringify({ shown: f.wideEntry.stackShown, n: f.wideEntry.stack }))
    }
    for (const [k, sn] of [['940', f.narrow940], ['900', f.narrow900], ['760', f.narrow760]]) {
      if (!sn) {
        p.push(k + 'px 快照为空')
        continue
      }
      if (sn.docOverflow > 1) p.push(`${k}px 整页横向溢出 ${sn.docOverflow}`)
      if (sn.headOverflow > 1) p.push(`${k}px 头部横向溢出 ${sn.headOverflow}`)
      if (sn.barOverflow > 1) p.push(`${k}px 团队入口横向溢出 ${sn.barOverflow}`)
      if (sn.railOverflow > 1) p.push(`${k}px 侧栏横向溢出 ${sn.railOverflow}`)
      if (sn.offscreen.length) p.push(`${k}px 头部按钮出视口：` + JSON.stringify(sn.offscreen))
      if (!(sn.kidsLeftBorder > 0)) p.push(`${k}px 团队缩进行没有左引导线`)
      const e = sn.entry || {}
      if (!e.exists) {
        p.push(`${k}px 没有团队入口`)
      } else {
        if (e.entries !== 1 || !e.icon) p.push(`${k}px 团队入口不是一枚图标胶囊：` + JSON.stringify({ entries: e.entries, icon: e.icon }))
        if (e.fullShown) p.push(`${k}px 窄窗口仍显示完整文案（应只留图标 + 数字）`)
        if (!e.shortShown) p.push(`${k}px 窄窗口短文案没显示`)
        if (e.short !== '5') p.push(`${k}px 窄窗口应只留数字「5」：${JSON.stringify(e.short)}`)
        if (e.stackShown) p.push(`${k}px 窄窗口仍显示叠放头像（应只留图标 + 数字）`)
        if (e.entryH > 30) p.push(`${k}px 团队入口高 ${e.entryH}px（应是一行胶囊）`)
        if (e.box && (e.box.r > sn.vw + 1 || e.box.l < -1)) p.push(`${k}px 团队入口出视口：${JSON.stringify(e.box)}`)
      }
      if (!sn.idName) p.push(`${k}px 找不到头部角色名`)
      else {
        if (sn.idName.clipped) p.push(`${k}px 头部角色名被挤扁：${sn.idName.text}`)
        if (sn.idName.w < 24) p.push(`${k}px 头部角色名太窄（${sn.idName.w}px）：${sn.idName.text}`)
      }
      // 头部高预算：入口是一枚 28px 胶囊，任何宽度下头部都该是单行（实测 ~46px）；超过 120px 就是把对话区挤没了。
      if (sn.headH > 120) p.push(`${k}px 头部被撑到 ${Math.round(sn.headH)}px 高（对话区被挤）`)
      // 头部按钮互不重叠（同一行里 left 递增、不互相盖住）
      const sorted = sn.btns.filter((b) => b && b.w > 0).sort((a, b) => a.l - b.l)
      for (let t = 1; t < sorted.length; t++) {
        const a = sorted[t - 1]
        const b = sorted[t]
        const sameRow = b.t < a.b - 2 && a.t < b.b - 2
        if (sameRow && b.l < a.r - 1) p.push(`${k}px 头部按钮重叠：${a.txt} / ${b.txt}`)
      }
    }
    return p
  })
  check('G19', '极限 · 超长文本：长会话标题省略不撑破侧栏；群消息里的无空格长串不撑破气泡、消息区无横向溢出', () => {
    const p = []
    if (!f.longRow.found) p.push('没找到超长标题的会话行')
    if (f.longRow.ellipsis !== 'ellipsis') p.push('长标题没有省略号：' + f.longRow.ellipsis)
    if (!f.longRow.clipped) p.push('长标题没被截断（可能撑破行）')
    if (f.longRow.overflow > 1) p.push('长标题行横向溢出：' + f.longRow.overflow)
    if (f.longRow.railOverflow > 1) p.push('长标题把侧栏撑出横向滚动：' + f.longRow.railOverflow)
    if (f.longText.msgsOverflow > 1) p.push('消息区横向溢出：' + f.longText.msgsOverflow)
    if (f.longText.msgTextsOverflow > 0) p.push(`有 ${f.longText.msgTextsOverflow} 条消息正文横向溢出`)
    if (f.longText.msgTextCount < 1) p.push('没读到消息正文')
    if (!f.longText.hasLongToken) p.push('群消息里没读到无空格长串样例')
    return p
  })
  check('G20', '极限 · 折叠反复切换 4 个来回：每次展开都正好 1 块团队行、折叠后为 0，无残留', () => {
    const p = []
    const want = [0, 1, 0, 1, 0, 1, 0, 1]
    if (JSON.stringify(f.flip) !== JSON.stringify(want)) p.push('折叠切换序列不对：' + JSON.stringify(f.flip))
    return p
  })
  check('G21', '极限 · 0 团队 / 1 团队：0 团队无团队入口、摘要写「还没有团队」；1 团队入口直接写团队名（认得出是谁）、缩进与左引导线仍成立、摘要写「1 个团队」', () => {
    const p = []
    const z = f.zeroTeam
    if (!z?.active) p.push('新建的空群没切过去（0 团队）：' + JSON.stringify(z))
    if (z?.bar !== 0) p.push('0 团队的群头部有团队入口：' + z?.bar)
    if (z?.kids !== 0) p.push('0 团队的群有缩进块：' + z?.kids)
    if (!/还没有团队/.test(z?.summary || '')) p.push('0 团队摘要不对：' + z?.summary)
    if (z?.chev) p.push('0 团队群还有折叠 chevron（应该没有可点的折叠）')
    if (!z?.emptyCls) p.push('0 团队群没带 is-empty（没有 chevron 的行要按普通对话行对齐）')
    if (z?.faceLeft == null || z?.normalFaceLeft == null) p.push('量不到空群行 / 普通对话行的头像左缘')
    else if (Math.abs(z.faceLeft - z.normalFaceLeft) > 0.5)
      p.push(`空群行头像起点 ${z.faceLeft} 与普通对话行 ${z.normalFaceLeft} 没对齐（应一致，不能缩进）`)
    const o = f.oneTeam
    if (!o?.active) p.push('没切到 1 团队的群')
    if (o?.bar !== 1) p.push('1 团队时团队入口枚数：' + o?.bar)
    if (f.oneTeamEntry?.label !== '把导入失败文案统一口径')
      p.push('1 个团队时入口没直接写出团队名：' + JSON.stringify(f.oneTeamEntry?.label))
    if (!f.oneTeamEntry?.icon) p.push('1 个团队时入口没有图标')
    if (f.oneTeamList?.rows?.length !== 1 || f.oneTeamList.rows[0]?.name !== '把导入失败文案统一口径')
      p.push('1 个团队时下拉名单不对：' + JSON.stringify((f.oneTeamList?.rows || []).map((r) => r.name)))
    if (o?.kids !== 1) p.push('1 团队时侧栏团队行数：' + o?.kids)
    if (!o?.indented) p.push('1 团队时缩进 / 左引导线没成立')
    if (!/^1 个团队/.test(o?.summary || '')) p.push('1 团队摘要不对：' + o?.summary)
    return p
  })
  check('G22', '刷新后：多选进来的 10 个团队、改名后的「界面组」、1 团队的群都还在', () => {
    const p = []
    if (f.afterReload2.root <= 0) p.push('刷新后白屏')
    if (!f.afterReload2.kidsAll.includes('界面主组')) p.push('刷新后改名丢了：' + JSON.stringify(f.afterReload2.kidsAll.slice(0, 20)))
    if (f.afterReload2.kidsAll.includes('界面')) p.push('刷新后旧名「界面」又回来了')
    if (!f.afterReload2.kidsAll.includes('界面组')) p.push('刷新后多选进来的「界面组」没了')
    const bulk = f.afterReload2.teamGroups.find((g) => /^10 个团队/.test(g.sub))
    if (!bulk) p.push('刷新后找不到 10 团队的群：' + JSON.stringify(f.afterReload2.teamGroups))
    const one = f.afterReload2.teamGroups.find((g) => /^1 个团队/.test(g.sub))
    if (!one) p.push('刷新后找不到 1 团队的群：' + JSON.stringify(f.afterReload2.teamGroups))
    return p
  })
  check('G24', '群管理角色选择（新建团队群弹层）：列出花名册角色、默认选中当前默认角色、可改；「转为团队群」弹层写明新建一条群会话带群且不弹角色', () => {
    const p = []
    const cd = f.convertDialog
    if (!cd) p.push('「转为团队群」弹层没打开')
    else {
      if (!/转为团队群/.test(cd.title)) p.push('转换弹层标题不对：' + JSON.stringify(cd.title))
      if (!/新建一条群会话/.test(cd.text) || !/第一个团队/.test(cd.text))
        p.push('转换弹层没说明新模型（新建群会话 + 原会话成为第一个团队）：' + cd.text.slice(0, 120))
      if (cd.roles !== 0) p.push('转为团队群不该弹群管理角色（沿用原会话的主智能体角色）：' + cd.roles)
    }
    const r = f.newGroupRoles
    if (!r) {
      p.push('新建团队群弹层没打开')
      return p
    }
    if (r.label !== '群管理角色') p.push('没写「群管理角色」小标题：' + JSON.stringify(r.label))
    if (r.names.length < 2) p.push('花名册角色没列出来：' + JSON.stringify(r.names))
    if (r.avatars !== r.names.length) p.push('角色行没有头像：' + r.avatars + ' / ' + r.names.length)
    if (r.picked.length !== 1 || r.picked[0] !== 'Deva') p.push('默认没选中当前默认角色（Deva）：' + JSON.stringify(r.picked))
    if (!r.hint) p.push('缺少群管理角色的一行说明')
    if (JSON.stringify(f.newGroupRolePicked) !== JSON.stringify(['界面']))
      p.push('点另一位角色没选中：' + JSON.stringify(f.newGroupRolePicked))
    // 选哪个角色当群管理：建出来的群头部写「群管理」+ 群图标（不是角色名「界面」），悬停 title 才给角色名
    const z = f.zeroTeam
    if (z?.dialogOpen) p.push('新建空群的弹层没关')
    if (z?.headName !== '群管理') p.push('新建群头部没写「群管理」：' + JSON.stringify(z?.headName))
    if (!z?.headIcon) p.push('群头部没有群图标（应与成员 / 团队入口的图标不同）')
    if (!/群管理.*界面/.test(z?.headTitle || '')) p.push('群管理头部的悬停提示里没写所选角色名：' + JSON.stringify(z?.headTitle))
    return p
  })
  check('G25', '团队 ≠ 成员会话：拉一条自己带 5 位成员的会话进群当团队后，点进去仍是它自己的完整会话视图（「团队」标 + 自己的成员条 5 位 + 自己的历史，不是「← 主角色」成员视图）', () => {
    const p = []
    if (!f.bugSeed?.hasMemberSession) p.push('干净种子里「决策卡三形态预览」不在顶层：' + JSON.stringify(f.bugSeed))
    if (!f.bugSeed?.group) p.push('解散测试群没建出来')
    if (f.bugPick1?.checked !== 1) p.push('候选没勾上：' + JSON.stringify(f.bugPick1))
    if (f.bugPulled?.dialogOpen) p.push('加入后弹层没关')
    if (!(f.bugPulled?.kids || []).includes('决策卡三形态预览')) p.push('团队没挂到群下：' + JSON.stringify(f.bugPulled))
    const t = f.bugTeamView || {}
    if (!(t.activeTeam || []).includes('决策卡三形态预览')) p.push('没切到团队会话：' + JSON.stringify(t.activeTeam))
    if (t.teamTag !== '团队') p.push('团队会话头部没有「团队」身份标：' + JSON.stringify(t.teamTag))
    if (t.back) p.push('团队会话被当成成员会话渲染（头部出现「← 主角色」返回条）')
    if (t.memberBar !== 1) p.push('团队会话没显示自己的成员条：' + t.memberBar)
    if (t.teamBar !== 0) p.push('团队会话头部出现了群团队入口（那是群会话才有的）：' + t.teamBar)
    if (t.memberPill !== '5') p.push('成员条计数不对（应为它自己的 5 位成员）：' + JSON.stringify(t.memberPill))
    if (!(t.msgs > 0)) p.push('团队会话自己的历史没显示：' + t.msgs)
    if ((f.bugTeamMembers?.names || []).length !== 5) p.push('成员下拉没列出它自己的 5 位成员：' + JSON.stringify(f.bugTeamMembers))
    return p
  })
  check('G26', '移除团队：下拉行尾有「移除团队」→ 确认框写明移出这个群 → 团队会话回到顶层（历史与 5 位成员都在）、群保留并显示空群提示', () => {
    const p = []
    if (!f.bugRemoveEntry?.ddOpen) p.push('团队入口没弹下拉')
    if (!f.bugRemoveEntry?.hasRemove) p.push('下拉行尾没有「移除团队」按钮')
    if (f.bugRemoveEntry?.title !== '移除团队') p.push('移除按钮 title 不对：' + JSON.stringify(f.bugRemoveEntry?.title))
    const d = f.bugRemoveDialog || {}
    if (!/移出这个群/.test(d.title || '')) p.push('确认框标题不对：' + JSON.stringify(d.title))
    if (!/回到对话列表/.test(d.body || '')) p.push('确认框没说明团队会话回到列表：' + JSON.stringify(d.body))
    if (!(d.btns || []).includes('移除团队')) p.push('确认框没有「移除团队」确认键：' + JSON.stringify(d.btns))
    const a = f.bugAfterRemove || {}
    if (a.dialogOpen) p.push('确认后弹层没关')
    if (!a.groupStill) p.push('移除团队后群没了（群应保留）')
    if (!/还没有团队/.test(a.groupSub || '')) p.push('群行摘要没回到「还没有团队」：' + JSON.stringify(a.groupSub))
    if ((a.kids || []).length !== 0) p.push('群下还挂着团队行：' + JSON.stringify(a.kids))
    if (!a.topHasTeam) p.push('团队会话没回到顶层列表')
    if (!/还没有成员/.test(f.bugEmptyGroup?.hint || '')) p.push('群空态提示不对：' + JSON.stringify(f.bugEmptyGroup?.hint))
    if (f.bugEmptyGroup?.teamBar !== 0) p.push('空群还显示团队入口')
    const b = f.bugTeamBack || {}
    if (b.memberBar !== 1 || b.memberPill !== '5') p.push('回顶层后它自己的成员条丢了：' + JSON.stringify(b))
    if (b.teamTag !== '') p.push('已不在群里却还挂着「团队」标：' + JSON.stringify(b.teamTag))
    if (b.back) p.push('回顶层后被当成成员会话：头部出现返回条')
    if (!(b.msgs > 0)) p.push('回顶层后历史丢了：' + b.msgs)
    return p
  })
  check('G27', '解散群（P1-1 后从群设置进入）：群行右键只有「群设置」→ 弹层里点「解散群」→ 确认后群没了、团队会话还在且历史与 5 位成员都在', () => {
    const p = []
    if (!(f.bugRejoined?.kids || []).includes('决策卡三形态预览')) p.push('重新加入后团队不在群下：' + JSON.stringify(f.bugRejoined))
    const ctx = f.bugCtx || []
    if (!ctx.includes('群设置')) p.push('群行右键没有「群设置」：' + JSON.stringify(ctx))
    if (ctx.includes('删除对话')) p.push('群行右键还摆着「删除对话」')
    if (ctx.includes('解散群')) p.push('群行右键还直接摆着「解散群」（应只在群设置弹层里）')
    const s = f.bugSettings || {}
    if (!/群设置/.test(s.title || '')) p.push('群设置弹层没打开 / 标题不对：' + JSON.stringify(s.title))
    if (!(s.names || []).includes('决策卡三形态预览')) p.push('群设置里没列出团队清单：' + JSON.stringify(s.names))
    if (!(s.btns || []).includes('解散群')) p.push('群设置里没有「解散群」按钮：' + JSON.stringify(s.btns))
    const d = f.bugDissolveDialog || {}
    if (!/解散群/.test(d.title || '')) p.push('解散确认框标题不对：' + JSON.stringify(d.title))
    if (!/团队/.test(d.body || '')) p.push('解散确认框没说明团队会留下：' + JSON.stringify(d.body))
    if (!(d.btns || []).includes('解散群')) p.push('解散确认框没有「解散群」确认键：' + JSON.stringify(d.btns))
    const a = f.bugAfterDissolve || {}
    if (a.dialogOpen) p.push('确认后弹层没关')
    if (a.groupStill) p.push('解散后群还在')
    if (!(a.topTitles || []).includes('决策卡三形态预览')) p.push('解散群把团队会话一起删了 / 没回到顶层：' + JSON.stringify(a.topTitles))
    if ((a.kidsLeft || []).includes('决策卡三形态预览')) p.push('解散后团队行还挂在群下')
    const b = f.bugTeamAfterDissolve || {}
    if (b.memberBar !== 1 || b.memberPill !== '5') p.push('解散群后团队会话的成员条丢了：' + JSON.stringify(b))
    if (!(b.msgs > 0)) p.push('解散群后团队会话的历史丢了：' + b.msgs)
    if (b.teamTag !== '') p.push('解散群后还挂着「团队」标：' + JSON.stringify(b.teamTag))
    return p
  })
  check('G28', '移除成员（非团队）照旧：成员条行尾移除 → 确认框写「移除成员」→ 成员少一位、会话仍在顶层', () => {
    const p = []
    if ((f.bugMemberBefore?.names || []).length !== 5) p.push('移除前成员条没列 5 位：' + JSON.stringify(f.bugMemberBefore))
    const d = f.bugMemberDialog || {}
    if (!/移除成员/.test(d.title || '')) p.push('成员移除确认框标题不对：' + JSON.stringify(d.title))
    if (!(d.btns || []).includes('移除成员')) p.push('确认框没有「移除成员」确认键：' + JSON.stringify(d.btns))
    const a = f.bugMemberAfter || {}
    if (a.memberPill !== '4') p.push('移除后成员条计数应为 4：' + JSON.stringify(a.memberPill))
    if (!a.topHasTeam) p.push('移除成员把会话删掉了')
    return p
  })
  check('G29', 'P0-4 等你处理：团队胶囊与侧栏团队行都标「等你处理」，点开直达那条团队的待确认卡', () => {
    const p = []
    const row = (f.waitRows || []).find((r) => r.name === '界面')
    if (!row) p.push('下拉里找不到「界面」：' + JSON.stringify(f.waitRows))
    else if (row.state !== '等你处理') p.push('团队胶囊没标「等你处理」：' + JSON.stringify(row.state))
    const rail = (f.waitRail || []).find((r) => r.name === '界面')
    if (!rail) p.push('侧栏找不到「界面」团队行：' + JSON.stringify(f.waitRail))
    else if (rail.time !== '等你处理') p.push('侧栏团队行没标「等你处理」：' + JSON.stringify(rail.time))
    if (!(f.waitOpen?.active || []).includes('界面')) p.push('点等你处理的团队没进它的会话：' + JSON.stringify(f.waitOpen))
    if (!(f.waitOpen?.asks > 0)) p.push('进团队会话没看到待确认卡（.ask）：' + JSON.stringify(f.waitOpen))
    return p
  })
  check('G30', 'P0-5 停止：在忙的团队胶囊出「停止」，确认后回执写明后台任务 N/M 已停（不是只写已停止）', () => {
    const p = []
    if (f.stopEntry?.state !== '工作中') p.push('在忙的团队胶囊状态不是「工作中」：' + JSON.stringify(f.stopEntry))
    if (!f.stopEntry?.hasStop) p.push('在忙的团队没出「停止」按钮')
    if (f.stopEntry?.hasRetry) p.push('在忙的团队不该出「重试」')
    if (!/停止团队/.test(f.stopDialog?.title || '')) p.push('停止确认框标题不对：' + JSON.stringify(f.stopDialog))
    if (!/后台任务/.test(f.stopDialog?.body || '') && !/后台任务/.test(f.stopAfter?.toast || ''))
      p.push('停止说明 / 回执没提到后台任务')
    if (!/2\/2|后台任务 2/.test(f.stopAfter?.toast || '')) p.push('停止回执没按回读状态写「2/2」：' + JSON.stringify(f.stopAfter?.toast))
    const rail = (f.stopAfter?.rail || []).find((r) => r.name === '界面')
    if (rail && rail.time === '工作中') p.push('停止后团队还显示「工作中」：' + JSON.stringify(rail))
    return p
  })
  check('G31', 'P0-5 重试：失败的团队胶囊出「重试」，点了走现有发送路径重新派任务并给回执', () => {
    const p = []
    if (f.retryEntry?.state !== '失败') p.push('失败团队状态不是「失败」：' + JSON.stringify(f.retryEntry))
    if (!f.retryEntry?.hasRetry) p.push('失败团队没出「重试」按钮')
    if (!/已重新给/.test(f.retryAfter?.toast || '')) p.push('重试后没给「已重新派任务」回执：' + JSON.stringify(f.retryAfter?.toast))
    return p
  })
  check('G32', 'P1-7 排序：在忙 / 等你处理的团队排在加入顺序之前', () => {
    const p = []
    if ((f.sortNames || [])[0] !== '后端') p.push('在忙的「后端」没排到第一：' + JSON.stringify(f.sortNames))
    return p
  })
  check('G33', 'P1-2 发送前「谁会响应」：@ 到某个团队时提示直接点名，没 @ 时提示群管理分发', () => {
    const p = []
    const hit = f.hintText || ''
    if (!/将响应/.test(hit)) p.push('输入框上方没有「谁会响应」提示：' + JSON.stringify(hit))
    if (!/界面/.test(hit) || !/直接点名/.test(hit)) p.push('@了界面却没提示「直接点名」：' + JSON.stringify(hit))
    return p
  })
  check('G34', 'P1-3 运行中发话回执：排队中 → 送达后变「已读」', () => {
    const p = []
    if (!/排队中|已收到/.test(f.insQueued || '')) p.push('插入后没显示「排队中 / 已收到」：' + JSON.stringify(f.insQueued))
    if (!/已读/.test(f.insRead || '')) p.push('送达后没变「已读」：' + JSON.stringify(f.insRead))
    return p
  })
  check('G35', 'P1-6 清理工作副本：已移出群的团队会话右键有入口 → 确认后清理（分支保留）', () => {
    const p = []
    if (!(f.cleanupCtx || []).includes('清理工作副本')) p.push('会话右键没有「清理工作副本」：' + JSON.stringify(f.cleanupCtx))
    if (!/清理.*工作副本/.test(f.cleanupDialog?.title || '')) p.push('清理确认框标题不对：' + JSON.stringify(f.cleanupDialog))
    if (!/工作副本已清理/.test(f.cleanupAfter?.toast || '')) p.push('清理后没给回执：' + JSON.stringify(f.cleanupAfter?.toast))
    if (!/分支/.test(f.cleanupAfter?.toast || '')) p.push('回执没说明分支保留')
    return p
  })
  check('G36', 'P1-1 群设置：群行右键只给「群设置」，弹层含群名 / 仓库 / 团队数上限（默认 3）/ 群管理角色 / 团队清单，保存后群名同步', () => {
    const p = []
    const s = f.settings || {}
    if (!/群设置/.test(s.title || '')) p.push('群设置弹层没打开：' + JSON.stringify(s.title))
    if (s.inputs !== 3) p.push('群设置应有群名 / 仓库 / 团队数上限三个输入框：' + JSON.stringify(s.inputs))
    if (s.limit !== '3') p.push('团队数上限默认应为 3：' + JSON.stringify(s.limit))
    if (!(s.roles > 0)) p.push('群设置没列群管理角色')
    if (!(s.teams || []).length) p.push('群设置没列团队清单：' + JSON.stringify(s.teams))
    if (!(s.btns || []).includes('解散群')) p.push('群设置没有「解散群」按钮：' + JSON.stringify(s.btns))
    if (f.settingsAfter?.dialogOpen) p.push('保存后弹层没关')
    if (!(f.settingsAfter?.titles || []).includes('界面协作组')) p.push('保存后群名没同步：' + JSON.stringify(f.settingsAfter?.titles))
    if (!/群设置已保存/.test(f.settingsAfter?.toast || '')) p.push('保存后没提示：' + JSON.stringify(f.settingsAfter?.toast))
    return p
  })
  check('G37', '#154 修正 · 群里的头像一律正圆：侧栏群头像每一枚、团队行头像、群设置团队清单头像都无棱角（路径只有圆弧）', () => {
    const p = []
    const gf = f.rail?.groupFaces || []
    if (!gf.length) p.push('群行没读到群头像')
    else if (!gf.every(Boolean)) p.push('侧栏群头像里还有非圆的：' + JSON.stringify(gf))
    const kf = f.rail?.kidFaces || []
    if (!kf.length) p.push('团队行没读到头像')
    else if (!kf.every(Boolean)) p.push('侧栏团队行头像里还有非圆的：' + JSON.stringify(kf))
    const tf = f.settings?.teamAvaCircle || []
    if (!tf.length) p.push('群设置团队清单没读到头像')
    else if (!tf.every(Boolean)) p.push('群设置团队清单头像里还有非圆的：' + JSON.stringify(tf))
    return p
  })
  check('G38', '#154 修正 · 群设置弹层照其它弹窗的头部：`.cf-modal__head` + 标题 + 右上角 ✕（贴右上），点 ✕ 能关弹层', () => {
    const p = []
    const s = f.settings || {}
    if (!s.hasHead) p.push('群设置弹层头部不是 .cf-modal__head')
    if (!s.closeBtn) p.push('群设置弹层没有右上角关闭按钮 .cf-modal__close')
    if (s.closeText !== '✕') p.push('关闭按钮不是 ✕：' + JSON.stringify(s.closeText))
    if (!s.closeTitle) p.push('关闭按钮没有 title（悬停说明）')
    if (s.closeTop == null || s.closeTop > 40) p.push('✕ 没贴在卡片顶部：' + s.closeTop)
    if (s.closeRight == null || s.closeRight > 40) p.push('✕ 没贴在卡片右边：' + s.closeRight)
    const c = f.settingsClose || {}
    if (!c.before) p.push('再开群设置弹层没打开')
    if (c.after) p.push('点 ✕ 后群设置弹层没关')
    return p
  })
  check('G23', '设计系统硬约束：新增界面字号只用 13 / 12 / 11、文案不用中点分隔、颜色只用 tokens 变量', () => {
    const p = []
    const css = fs.readFileSync(path.join(SRC, 'renderer/src/redesign/redesign.css'), 'utf8')
    const dlgCss = fs.readFileSync(path.join(SRC, 'renderer/src/redesign/group-dialog.css'), 'utf8')
    const pick = (text, sel) => {
      const i = text.indexOf(sel)
      if (i < 0) return ''
      const j = text.indexOf('}', i)
      return text.slice(i, j)
    }
    const blocks = [
      ['redesign.css .cf-gteambar', pick(css, '.cf-gteambar {')],
      ['redesign.css .cf-gteambar__icon', pick(css, '.cf-gteambar__icon {')],
      ['redesign.css .cf-gteam__state', pick(css, '.cf-gteam__state {')],
      ['redesign.css .cf-gteam__edit:hover', pick(css, '.cf-gteam__edit:hover {')],
      ['group-dialog.css .cf-grpdlg__pickname', pick(dlgCss, '.cf-grpdlg__pickname {')],
      ['group-dialog.css .cf-grpdlg__count', pick(dlgCss, '.cf-grpdlg__count {')]
    ]
    for (const [name, blk] of blocks) {
      if (!blk) {
        p.push('没找到样式块：' + name)
        continue
      }
      const sizes = [...blk.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1])
      const bad = sizes.filter((s) => !['13', '12', '11'].includes(s))
      if (bad.length) p.push(`${name} 字号不在 13/12/11：${bad.join(',')}`)
      if (/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(blk)) p.push(`${name} 里写死了颜色，没用 tokens 变量`)
    }
    /* fork.ts 是 .ts 源码：先剥注释再断言（`·` 这种字符注释里也可能出现，不剥就是被注释骗过的假绿）。 */
    const forkSrc = stripComments(fs.readFileSync(path.join(SRC, 'renderer/src/i18n/fork.ts'), 'utf8'))
    const grp = forkSrc.slice(forkSrc.indexOf('group: {'))
    const grpEnd = grp.indexOf('\n    },')
    const grpText = grp.slice(0, grpEnd > 0 ? grpEnd : 6000)
    if (/·/.test(grpText)) p.push('cf.group 文案里出现了中点分隔「·」')
    return p
  })

  // ── #223 拖拽会话入群 / 移出群（原型）
  check('G39', '#223 拖普通会话行到群行：源行可拖且淡化、群行悬停高亮；松手弹输入框预填会话标题、非法名当场禁用确认；合法名确认后进群', () => {
    const p = []
    const d = f.dragIn || {}
    if (d.groupDraggable) p.push('群行本身不该可拖')
    if (!(d.types || []).includes('text/deva-session')) p.push('dragstart 没写 text/deva-session：' + JSON.stringify(d.types))
    if (!d.srcDragging) p.push('拖动中的会话行没加 is-dragging')
    if (!d.groupHover) p.push('悬停在群行上时群行没高亮（is-drop）')
    const pr = f.dragPrompt || {}
    if (!pr.open) p.push('松手后没弹加入确认框')
    if (!/把「/.test(pr.title || '')) p.push('加入确认框标题不对：' + JSON.stringify(pr.title))
    if (!pr.value) p.push('加入确认框没预填会话标题：' + JSON.stringify(pr.value))
    if (!f.dragPromptBad?.confirmDisabled) p.push('非法团队名（带空格）时确认键没禁用')
    const j = f.dragJoined || {}
    if (j.dialogOpen) p.push('加入后确认框没关')
    if (!(j.kids || []).includes('拖进来的团队')) p.push('进群后侧栏没有这个团队行：' + JSON.stringify(j.kids))
    return p
  })
  check('G40', '#223 团队数满（默认上限 3）：再拖一条会话到群行直接 toast 提示、不弹确认框', () => {
    const p = []
    const d = f.dragFull || {}
    if (d.dialogOpen) p.push('满员时不该弹确认框')
    if (!/团队数已满 3/.test(d.toast || '')) p.push('满员时没有 toast 提示：' + JSON.stringify(d.toast))
    return p
  })
  check('G41', '#223 拖团队行到顶层列表（与普通会话平行）：悬停群簇不算落点、悬停顶层行整块列表高亮；松手弹确认框，确认后团队移出群、高亮消失（不再有底部落点条）', () => {
    const p = []
    const b = f.dragOutBar || {}
    if (!(b.types || []).includes('text/deva-team-kid')) p.push('dragstart 没写 text/deva-team-kid：' + JSON.stringify(b.types))
    if (!b.kidDragging) p.push('拖动中的团队行没加 is-dragging')
    if (b.hasBottomBar) p.push('仍出现旧的底部 .cf-teamdrop 落点条（应已移除）')
    if (!b.hasTop) p.push('列表里没有顶层普通会话行（测不到平行落点）')
    if (b.groupHover) p.push('悬停在群簇（群行 / 团队行）上不该算移出群落点')
    if (!b.hover) p.push('悬停在顶层普通会话行上时列表没高亮（.cf-list.is-drop-out）')
    const c = f.dragOutConfirm || {}
    if (!c.open) p.push('松手后没弹确认框')
    if (!/移出这个群/.test(c.title || '')) p.push('确认框标题不是移出群确认：' + JSON.stringify(c.title))
    if (!c.highlightGone) p.push('松手后高亮没清')
    const a = f.dragOutAfter || {}
    if (!a.highlightGone) p.push('移出后高亮还在')
    if (a.hasBottomBar) p.push('移出后底部落点条还在')
    if ((a.kids || []).includes(b.kidTitle)) p.push('确认后团队没被移出群：' + JSON.stringify(a.kids))
    return p
  })
  check('G42', '#223 群设置「团队数上限」：默认 3、可改（改 5 保存后重开仍为 5），调高后同一条会话可再拖入群（弹确认框）', () => {
    const p = []
    if (f.limitSaved?.limit !== '5') p.push('改上限后重开没看到新值：' + JSON.stringify(f.limitSaved))
    if (!f.dragAfterRaise?.dialogOpen) p.push('调高上限后再拖入仍被满员挡住')
    return p
  })

  // ── #154 弹窗样式排查：二开弹层照原版弹窗（头部 / ✕ / 间距 / 滚动条）
  check('G43', '#154 弹窗排查 · 选仓库弹层（转为团队群 / 新建团队群）：`.cf-modal__head` + 标题 + 右上角 ✕ 贴角，说明与表单间距回到卡片 gap（无 <p> 自带外边距），仓库列表行不被滚动条压住', () => {
    const p = []
    for (const [key, snap] of [
      ['convert', f.convertDlgUi],
      ['new', f.newGroupDlgUi]
    ]) {
      if (!snap) {
        p.push(key + ' 弹层没打开（读不到几何）')
        continue
      }
      if (!snap.hasHead) p.push(key + ' 弹层头部不是 .cf-modal__head.cf-dlghead')
      if (!snap.hasTitle) p.push(key + ' 弹层标题不是 .cf-modal__title')
      if (snap.closeText !== '✕') p.push(key + ' 弹层没有右上角 ✕：' + JSON.stringify(snap.closeText))
      if (!snap.closeTitle) p.push(key + ' 弹层 ✕ 没有 title')
      if (!snap.closeAria) p.push(key + ' 弹层 ✕ 没有 aria-label')
      if (snap.closeTop == null || snap.closeTop > 40) p.push(key + ' 弹层 ✕ 没贴卡片顶：' + snap.closeTop)
      if (snap.closeRight == null || snap.closeRight > 40) p.push(key + ' 弹层 ✕ 没贴卡片右：' + snap.closeRight)
      if (snap.titleLeft == null || snap.bodyLeft == null || snap.titleLeft !== snap.bodyLeft)
        p.push(key + ' 弹层标题与正文左缘没对齐：' + snap.titleLeft + ' vs ' + snap.bodyLeft)
      // `.modal__actions` 的 margin-top 4 是原版给底部按钮区的，不算间距叠大；只查正文块（标题 / 说明 / 列表 / 表单）
      const badMargin = (snap.kids || []).filter(
        (k) => !/modal__actions/.test(k.cls) && (Math.abs(k.mt) > 0.5 || Math.abs(k.mb) > 0.5)
      )
      if (badMargin.length) p.push(key + ' 弹层里有块自带上下外边距（间距会叠大）：' + JSON.stringify(badMargin))
      if (snap.listGutter !== 'stable') p.push(key + ' 仓库列表没常驻滚动条槽：' + JSON.stringify(snap.listGutter))
      if (snap.listGapRight == null || snap.listGapRight !== 8)
        p.push(key + ' 仓库列表行被滚动条压住 / 未对齐（右缘差应为 8）：' + snap.listGapRight)
      if (snap.rowRightToCard != null && Math.abs(snap.rowRightToCard) > 1)
        p.push(key + ' 仓库行右缘超出 / 缩进卡片内边距：' + snap.rowRightToCard)
    }
    const x = f.newGroupDlgX || {}
    if (!x.before) p.push('新建团队群弹层没打开（点 ✕ 之前）')
    if (x.after) p.push('点 ✕ 后新建团队群弹层没关')
    return p
  })
  check('G44', '#154 弹窗排查 · 加入团队弹层：`.cf-modal__head` + 标题 + 右上角 ✕ 贴角，说明 / 页签 / 表单间距对齐卡片 gap（无 <p> 外边距），点 ✕ 能关', () => {
    const p = []
    const s = f.addTeamDlgUi || {}
    if (!s.hasHead) p.push('加入团队弹层头部不是 .cf-modal__head.cf-dlghead')
    if (!s.hasTitle) p.push('加入团队弹层标题不是 .cf-modal__title')
    if (s.title !== '加入团队') p.push('加入团队弹层标题不对：' + JSON.stringify(s.title))
    if (s.closeText !== '✕') p.push('加入团队弹层没有右上角 ✕：' + JSON.stringify(s.closeText))
    if (!s.closeTitle) p.push('加入团队弹层 ✕ 没有 title')
    if (s.closeTop == null || s.closeTop > 40) p.push('✕ 没贴卡片顶：' + s.closeTop)
    if (s.closeRight == null || s.closeRight > 40) p.push('✕ 没贴卡片右：' + s.closeRight)
    if (s.titleLeft == null || s.bodyLeft == null || s.titleLeft !== s.bodyLeft)
      p.push('标题与正文左缘没对齐：' + s.titleLeft + ' vs ' + s.bodyLeft)
    const badMargin = (s.kids || []).filter(
      (k) => !/modal__actions/.test(k.cls) && (Math.abs(k.mt) > 0.5 || Math.abs(k.mb) > 0.5)
    )
    if (badMargin.length) p.push('弹层里有块自带上下外边距（间距会叠大）：' + JSON.stringify(badMargin))
    const x = f.addTeamDlgX || {}
    if (!x.before) p.push('加入团队弹层没打开（点 ✕ 之前）')
    if (x.after) p.push('点 ✕ 后加入团队弹层没关')
    return p
  })
  check('G45', '#154 改名布局 · 拉已有会话勾 2 条：改名框与候选行同一行（右侧窄输入），行高不翻倍（不出现整行宽输入框），长标题仍单行省略且带 title 提示', () => {
    const p = []
    const s = f.multi2Ui || {}
    const picks = s.picks || []
    const on = picks.filter((x) => x.checked)
    if (on.length !== 2) p.push('勾选后应有 2 个启用行：' + JSON.stringify(picks.map((x) => x.checked)))
    for (const row of on) {
      if (!row.hasInput) p.push('勾选行没有改名输入框')
      if (!row.inline) p.push('改名框不在候选行右侧同一行（仍是行下展开）：' + JSON.stringify(row))
      if (!row.hasLabel) p.push('改名框前没有「团队名」小标')
      if (row.labelText !== '团队名') p.push('改名框小标不是「团队名」：' + JSON.stringify(row.labelText))
      if (row.lineH == null || row.lineH > 40) p.push('启用行高过大（一行应 ≤ 40）：' + row.lineH)
      if (row.inputW == null || row.inputW > 200) p.push('改名框不是窄输入：' + row.inputW)
    }
    // 行内那一行的高度：启用行与未启用行应基本一致（改名框塞进同一行，不另起一行）
    const off = picks.find((x) => !x.checked)
    if (off && on[0] && Math.abs(on[0].lineH - off.lineH) > 6)
      p.push('启用行比未启用行高太多：' + on[0].lineH + ' vs ' + off.lineH)
    // 长标题那条：单行省略仍生效、title 完整
    const clipped = picks.find((x) => x.nameClipped)
    if (!clipped) p.push('没有一条长标题被省略（应至少有一条超宽会话标题）')
    else if (!clipped.nameTitle) p.push('省略的标题没有 title（看不到全名）')
    if (picks.some((x) => x.nameEllipsis === false)) p.push('候选标题不再单行省略')
    return p
  })
  check('G46', '#154 弹窗排查 · 二开弹层不再有裸 `.modal__title` / 自造 `bdp__dlgtitle`：redesign 里所有 `<Modal>` 弹层头部统一走 DialogHead（`.cf-modal__head`）', () => {
    const p = []
    const dir = path.join(SRC, 'renderer/src/redesign')
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.tsx'))
    for (const file of files) {
      const src = stripComments(fs.readFileSync(path.join(dir, file), 'utf8'))
      if (/"modal__title"|'modal__title'|className="modal__title/.test(src)) p.push(file + ' 里还有裸 .modal__title')
      if (/bdp__dlgtitle/.test(src)) p.push(file + ' 里还有自造 .bdp__dlgtitle')
    }
    const modalCount = files.filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('<Modal ') && f !== 'DialogHead.tsx').length
    if (modalCount < 8) p.push('redesign 里 <Modal> 弹层数量异常：' + modalCount)
    return p
  })
  check('G47', '#154 界面缺口 · 回传卡渲染判据结果（report.checks）：带「判据结果」小标题，逐条列出', () => {
    const p = []
    const r = f.reportCard
    if (!r) return ['回传卡没渲染（.cf-hf 不在）']
    if (!r.labels.includes('判据结果')) p.push('没画「判据结果」小标题：' + JSON.stringify(r.labels))
    if (r.checks.length !== 2) p.push('判据条目数不对：' + JSON.stringify(r.checks))
    if (!r.checks.some((x) => x.includes('check-154-group-ui 全绿（G47 标记）')))
      p.push('判据条目没渲染：' + JSON.stringify(r.checks))
    return p
  })
  check('G48', '#154 界面缺口 · 回传卡渲染出处链接（report.links）：带「出处链接」小标题，每条是 http(s) 外链、新窗口打开', () => {
    const p = []
    const r = f.reportCard
    if (!r) return ['回传卡没渲染（.cf-hf 不在）']
    if (!r.labels.includes('出处链接')) p.push('没画「出处链接」小标题：' + JSON.stringify(r.labels))
    const l = r.links[0]
    if (!l) return ['没有 .cf-hf__link：' + JSON.stringify(r)]
    if (l.href !== 'https://example.com/deva/report#g48-checks-links') p.push('链接 href 不对：' + JSON.stringify(l))
    if (!/^https:\/\//.test(l.href)) p.push('链接不是 http(s) 外链：' + JSON.stringify(l))
    if (l.target !== '_blank') p.push('外链没在新窗口打开：' + JSON.stringify(l))
    return p
  })
  check('G49', '#154 界面缺口 · 清理工作副本把 worktree.remove 的 warnings 逐条弹成 warning toast（分支已保留）', () => {
    const p = []
    const ws = f.cleanupAfter?.warnings || []
    if (!ws.some((w) => /分支已保留/.test(w))) p.push('没弹 warning toast 展示 warnings：' + JSON.stringify(ws))
    return p
  })
  check('G50', '#154 界面缺口 · 停止团队按团队会话自己的 parentId 取群：取不到（没有 parentId）就不发停止、给失败提示，绝不打当前会话', () => {
    const p = []
    if (!f.orphanStopEntry?.hasStop) p.push('在忙的团队没出「停止」按钮（前置状态不对）：' + JSON.stringify(f.orphanStopEntry))
    const toast = f.orphanStopAfter?.toast || ''
    if (!/停止团队.*失败/.test(toast)) p.push('没有 parentId 时应给停止失败提示：' + JSON.stringify(toast))
    if (/已停止「/.test(toast)) p.push('仍把停止打给了别的会话（出现已停止回执）：' + JSON.stringify(toast))
    return p
  })
  check('G51', '#154 界面缺口 · 定时任务告知（report.task 有值）不判成群管理汇总：不挂「汇总」标、不画成汇总块，仍按任务身份（闹钟头像 + 任务名）显示', () => {
    const p = []
    const s = f.taskSpeaker
    if (!s) return ['没找到定时任务告知的那条回复']
    if (/is-gsummary/.test(s.cls)) p.push('被画成群管理汇总块：' + JSON.stringify(s.cls))
    if (s.summaryTag.length) p.push('挂了「汇总」标：' + JSON.stringify(s.summaryTag))
    if (!s.taskFace) p.push('不是任务身份（没有 .cf-taskface 闹钟头像）')
    if (!s.name.includes('每晚汇总')) p.push('发言身份名不是任务名：' + JSON.stringify(s.name))
    return p
  })

  const failed = results.filter((r) => !r.ok)
  console.log(`\nPASS ${results.length - failed.length} / FAIL ${failed.length}`)
  if (BREAK) {
    const failedIds = failed.map((r) => r.id)
    const want = BREAK_WANT[BREAK]
    const missed = want.filter((id) => !failedIds.includes(id))
    const extra = failedIds.filter((id) => !want.includes(id))
    console.log(`\n[反向注入 --break=${BREAK}] 锚点命中：${JSON.stringify(anchorHits)}`)
    console.log(`  应红：${want.join(' / ')}；实红：${failedIds.join(' / ') || '（无）'}`)
    if (!anchorHits.length || anchorHits.some((h) => h.hits !== 1)) console.log('  MISSED（注入没生效：锚点没命中）')
    if (missed.length) console.log(`  MISSED（注入没打红）：${missed.join(' / ')}`)
    if (extra.length) console.log(`  EXTRA（预期外的红）：${extra.join(' / ')}`)
    if (missed.length || extra.length || !anchorHits.length) process.exit(1)
    console.log('  注入验证通过：该红的都红了，没有预期外的红')
    process.exit(0)
  }
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})
