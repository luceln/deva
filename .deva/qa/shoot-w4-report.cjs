/*
 * W4 · 成员回传卡的界面实证：**真 Chrome 里跑真组件 + 真 CSS**，三形态 × 明暗 = 6 张主力截图，另加判断未出 / 无 diff / owner 未就绪 3 张回归屏。
 *
 * ## 为什么不能只读代码
 *
 * 「照原型做了」这句话靠读代码证不了。原型里每条视觉规格（卡宽 560、正文降色、左竖线、
 * 步骤标签列宽、判断块底色、按钮排布）都可能在实现时写错一个 token、漏一条 `is-quiet` 覆盖，
 * 而类型检查与 jscpd 都不会报。
 *
 * ## 为什么不用现成的 `_render/browser-run.cjs`
 *
 * 它把 CSS 当空处理（`loader: {'.css': 'empty'}`）——那是给「只断言 DOM 结构」的判据用的。
 * 本脚本要断言**视觉规格**，没样式时每一条都在无样式环境下过：卡宽量出整行宽、
 * token 全是 transparent、橙色竖线宽度 0px。这类假绿比没断言更糟（第一版就踩到了）。
 * 所以这里自己打包，并把四份 CSS 原文拼进 `<style>`。
 *
 * ## 三屏（照原型 .loop/artifacts/W4/page-handoff.html）
 *
 *  · A 纯汇报：needsVerdict=false，只有「做了什么」一行
 *  · B 要拍板：needsVerdict=true + 判断块 + 两个按钮 + 跳转
 *  · C 读改动：B 的基础上展开「看读了哪些改动」
 *
 * ## 用法
 *   node shoot-w4-report.cjs                   出 9 张图到 .deva/qa/dist/w4-shots/（6 主力 + 3 回归）
 *   node shoot-w4-report.cjs --reverse-noowner  反向验证：故意给 noowner 屏传一个有值的 owner，
 *                                               确认「没有空头像圈」那条断言会变红（审查 HIGH-3 的修法要能反向验证）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const SHOTS = path.join(QA, 'dist', 'w4-shots')

/** 反向验证：noowner 屏故意破坏「owner 为空时不画头像」，看断言会不会红。 */
const REV = process.argv.find((a) => a.startsWith('--reverse-noowner'))
/** 'owner' = 给有值的 owner（等价于「没走为空那支」）；'empty' = 仍画 Avatar 但无 persona（审查的注入形态）。 */
const REVERSE_NOOWNER = REV ? (REV.split('=')[1] || 'owner') : null

const CARD = R('features/chat/MemberReportCard.tsx')
const SHELL_COMMON = R('redesign/shell-common.tsx')
const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('features/chat/member-report-card.css')
]

let pass = 0
const fails = []
const check = (cond, label, detail) => {
  if (cond) {
    pass++
    console.log(`  PASS ${label}${detail ? ` :: ${detail}` : ''}`)
  } else {
    fails.push(label)
    console.log(`  FAIL ${label}${detail ? ` :: ${detail}` : ''}`)
  }
}

/** 三屏的 report 数据（照原型 page-handoff.html 的文案）。 */
const REPORTS = {
  quiet: {
    id: 'rp_quiet',
    member: 'Deva',
    title: '导入面板失败原因',
    summary: '',
    steps: [{ label: 'did', text: '导入面板里写死的「导入失败」换成按错误码查表，补了 6 个码的文案。' }],
    needsVerdict: false,
    files: [],
    checks: [],
    links: []
  },
  action: {
    id: 'rp_action',
    member: 'Deva',
    title: '交差分流按 needsAction 拆开',
    summary: '分流改好了，但它同时影响纯汇报那条路，要你定是否一起合。',
    steps: [
      { label: 'did', text: '在交差入口按 needsAction 分开处理：要拍板的排队等回答，纯汇报直接进对话。' },
      { label: 'hit', text: '分流点原来只在一处，两个调用方都走它；只改一处会让另一处的纯汇报也被挂起等回答。' },
      { label: 'fix', text: '把分流提到共用函数里，两个调用方都改成调它，各自传自己的标志位。' }
    ],
    needsVerdict: true,
    files: [
      'main/services/chat-task-handoff.ts',
      'main/services/chat-members.ts',
      'renderer/src/redesign/MemberBar.tsx'
    ],
    checks: [],
    links: [],
    verdict: {
      conclusion: 'merge',
      why: '读了 3 个文件的改动：chat-task-handoff.ts 把 needsAction 分流提到共用函数，chat-members.ts 的调用方补传标志位，MemberBar.tsx 只动了等待态的文案。分流前后两条路的落点都没变，纯汇报仍然是「进对话不等待」。',
      files: [
        {
          path: 'main/services/chat-task-handoff.ts',
          note: '新增 commitHandoff()，按 needsAction 决定入队还是直接投递。原两处内联逻辑删掉。'
        },
        {
          path: 'main/services/chat-members.ts',
          note: '调用方补传 needsAction，取值来自成员回报里的同名字段，未改判断规则。'
        },
        {
          path: 'renderer/src/redesign/MemberBar.tsx',
          note: '等待态文案换成 cf.member.waitShort，只是显示，无逻辑改动。'
        }
      ],
      risk:
        '唯一风险：chat-members.ts 的旧调用没传标志位时会默认成「要拍板」，历史会话重放可能多出等待项。已确认历史记录都带这个字段。'
    }
  },
  /* 判断还没出来：有可合并改动、但根会话还没读过 → 不该出现可点的决定按钮。 */
  pending: {
    id: 'rp_pending',
    member: 'Deva',
    title: '交差分流按 needsAction 拆开',
    summary: '分流改好了，等根会话读过改动再定能不能合。',
    steps: [
      { label: 'did', text: '在交差入口按 needsAction 分开处理：要拍板的排队等回答，纯汇报直接进对话。' }
    ],
    needsVerdict: true,
    files: ['main/services/chat-task-handoff.ts', 'main/services/chat-members.ts'],
    checks: [],
    links: []
  },
  /* 无 diff 的交付（架构方案 / 只读）：即便 needsVerdict 为真，也只该是普通交付卡。 */
  nodiff: {
    id: 'rp_nodiff',
    member: 'Deva',
    title: '会话卡架构方案',
    summary: '方案写完了，没有需要合回的代码改动。',
    steps: [{ label: 'did', text: '梳理了会话卡的状态联动，产出方案文档，未改代码。' }],
    needsVerdict: true,
    files: [],
    checks: [],
    links: []
  }
}

const ENTRY = `
import { createRoot } from 'react-dom/client'
import { MemberReportCard, MemberReportMessage } from ${JSON.stringify(CARD.split(path.sep).join('/'))}
import { Avatar } from ${JSON.stringify(SHELL_COMMON.split(path.sep).join('/'))}

const quiet = ${JSON.stringify(REPORTS.quiet)}
const action = ${JSON.stringify(REPORTS.action)}
const pending = ${JSON.stringify(REPORTS.pending)}
const nodiff = ${JSON.stringify(REPORTS.nodiff)}

/*
 * 主角色的最小人造 persona：Avatar 用 seed=persona.id 确定性画 Humation 头像，avatar='' 回落到由 id 生成。
 * 必须有真 persona —— Avatar 在 !user && !persona 时返回空占位圈（shell-common.tsx:299），
 * 那会让截图里出现一个空白灰块（暗色下几乎纯黑），看起来像头像坏了。
 * 头像是 .cf-msg 第一列（32px），它影响卡体起始 x 位置，不能用外壳顶替。
 */
const OWNER = {
  id: 'persona-deva-w4',
  name: 'Deva',
  desc: '与用户一起把事情做成的工作伙伴',
  avatar: '',
  avatarImage: '',
  model: '',
  workspace: '',
  prompt: '',
  scope: 'builtin',
  source: 'builtin',
  enabled: true
}

/* 结构照产品（原型同）：头像列 + .cf-msg__body + 成员名一行，卡片在下面。 */
function Stage() {
  return (
    <div className="cf-msgs" style={{ padding: '24px' }}>
      <div className="cf-msg" data-scene="quiet">
        <Avatar persona={OWNER} size={32} />
        <div className="cf-msg__body">
          <div className="cf-msg__head"><span className="cf-msg__name">{OWNER.name}</span></div>
          <MemberReportCard report={quiet} />
        </div>
      </div>
      <div className="cf-msg" data-scene="action" style={{ marginTop: '24px' }}>
        <Avatar persona={OWNER} size={32} />
        <div className="cf-msg__body">
          <div className="cf-msg__head"><span className="cf-msg__name">{OWNER.name}</span></div>
          <MemberReportCard report={action} onDecide={() => {}} onOpenMember={() => {}} />
        </div>
      </div>
      {/* 判断未出：有 diff、无 verdict → 判断块显示「等它读过」，但**不出决定按钮**（只留跳转）。 */}
      <div className="cf-msg" data-scene="pending" style={{ marginTop: '24px' }}>
        <Avatar persona={OWNER} size={32} />
        <div className="cf-msg__body">
          <div className="cf-msg__head"><span className="cf-msg__name">{OWNER.name}</span></div>
          <MemberReportCard report={pending} onDecide={() => {}} onOpenMember={() => {}} />
        </div>
      </div>
      {/* 无 diff（架构方案 / 只读交付）：即便 needsVerdict 真，也只该是普通交付卡。 */}
      <div className="cf-msg" data-scene="nodiff" style={{ marginTop: '24px' }}>
        <Avatar persona={OWNER} size={32} />
        <div className="cf-msg__body">
          <div className="cf-msg__head"><span className="cf-msg__name">{OWNER.name}</span></div>
          <MemberReportCard report={nodiff} onDecide={() => {}} onOpenMember={() => {}} />
        </div>
      </div>
      {/*
       * owner 未就绪那一屏：**渲染产品的 MemberReportMessage**，owner 传 undefined。
       * 不能手拼 <div class="cf-msg">：那壳子里压根没有 Avatar，「没有空头像圈」就成了恒真断言
       * （审查 HIGH-3 插了一个真实空 Avatar 后立刻变红，说明断言有效、只是当时验不到）。
       * 渲染真组件后，这个场景才真的走到 Conversation.tsx 的 owner 为空分支上。
       */}
      <div data-scene="noowner" style={{ marginTop: '24px' }}>
        {/*
         * 反向验证两种缺陷形态（审查 HIGH-3 的修法要能反向验证）：
         *  --reverse-noowner=owner  → 没走「owner 为空」那支，头像和名字都画了
         *  --reverse-noowner=empty  → 正是审查注入的形态：画 Avatar 但没 persona（空占位圈）
         * 都不传时走产品真实路径（owner 为 undefined）。
         */}
        ${REVERSE_NOOWNER === 'owner'
          ? `<MemberReportMessage report={action} onDecide={() => {}} onOpenMember={() => {}} owner={OWNER} avatar={<Avatar persona={OWNER} size={32} />} />`
          : REVERSE_NOOWNER === 'empty'
            ? `<MemberReportMessage report={action} onDecide={() => {}} onOpenMember={() => {}} owner={OWNER} avatar={<Avatar size={32} />} />`
            : `<MemberReportMessage report={action} onDecide={() => {}} onOpenMember={() => {}} />`}
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')).render(<Stage />)
`

/** 打出浏览器 bundle + 把四份 CSS 原文拼进页面。 */
async function build() {
  // 词条表重新打一遍：dist/messages.cjs 是上一次构建的缓存，改过 i18n 词条却不重打，
  // 截图会拿着旧文案「过」断言（这一轮真踩到：改「待拍板」→「待处理」后仍显示旧词）。
  await require('./_render/render-tsx.cjs').ensureMessages()

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w4-shot-'))
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)
  /** 打在临时目录里的入口，解析不到仓库的 node_modules → 显式给搜索路径。 */
  const dir2 = dir
  fs.writeFileSync(
    path.join(dir2, 'path-shim.cjs'),
    [
      'const j = (...a) => a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g, "/")',
      'const path = j',
      'path.join = j',
      'path.resolve = j',
      'path.dirname = (p) => j(p).split("/").slice(0, -1).join("/")',
      'path.sep = "/"',
      'path.default = path',
      'module.exports = path'
    ].join('\n')
  )
  // 浏览器里没有 require，词条必须在打包时就变成静态 JSON
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir2, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')

  /*
   * profile 桩：`useProfile()` 在无 Provider 时直接抛（store/profile.tsx:65），
   * 而 Avatar 一进来就调它。截图里不验头像的配置能力，只求它画得出来。
   */
  fs.writeFileSync(
    path.join(dir2, 'profile-shim.ts'),
    [
      'export function useProfile() {',
      '  return { name: "你", avatar: "", avatarImage: "", setAvatar: () => {}, setAvatarImage: () => {} }',
      '}',
      'export function ProfileProvider({ children }: { children?: any }) { return children }',
      'export const DEFAULT_PROFILE = { name: "你", avatar: "", avatarImage: "" }'
    ].join('\n')
  )

  await esbuild.build({
    entryPoints: [path.join(dir2, 'entry.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir2, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'stub-i18n',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir2, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir2, 'i18n-zh-shim.cjs') }))
          b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /store\/profile$/ }, () => ({ path: path.join(dir2, 'profile-shim.ts') }))
        }
      }
    ]
  })
  // CSS 原文注进来：esbuild 的 .css loader 只会产出独立文件或置空，这里要的是同页生效
  const css = CSS.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="dark"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      /*
       * window.deva 桩：shell-common.tsx:47 在**模块加载时**就读 window.deva.platform（IS_MAC），
       * 缺了会抛 "Cannot read properties of undefined (reading 'platform')"。
       * 只给平台，别的一概不提供——组件若在运行中途真去调 IPC，会当场报错暴露，不被桩悄悄吃掉。
       */
      '<script>window.deva = { platform: "win32" }</script>',
      '</head><body><div id="root"></div>',
      '<script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return dir
}

/** 本机 Chrome（与 _render/browser-run.cjs 同一套候选）。 */
function findChrome() {
  const env = process.env.CHROME_PATH
  if (env) {
    if (!fs.existsSync(env)) throw new Error(`CHROME_PATH 指向的文件不存在：${env}`)
    return env
  }
  const cands = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null,
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

const SCENES = [
  { scene: 'quiet', theme: 'dark', name: 'A-quiet-dark' },
  { scene: 'quiet', theme: 'light', name: 'A-quiet-light' },
  { scene: 'action', theme: 'dark', name: 'B-action-dark' },
  { scene: 'action', theme: 'light', name: 'B-action-light' },
  { scene: 'action', theme: 'dark', name: 'C-diff-dark', expand: true },
  { scene: 'action', theme: 'light', name: 'C-diff-light', expand: true },
  /*
   * D/E/F 三屏不属于「三屏 × 明暗」，是**反馈回归屏**：
   *  · D owner 未就绪 → 头像与名字一起不画（审查 HIGH-3）
   *  · E 判断未出 → 不得出现可点的决定按钮（反馈 ①）
   *  · F 无 diff → 退化成普通交付卡（反馈 ④）
   * 出图是为了人眼复核，不进交付的 6 张主力截图。
   */
  { scene: 'noowner', theme: 'dark', name: 'D-noowner-dark', extra: true },
  /* 反馈回归屏：判断未出（不得有可点决定按钮）与无 diff（退化成普通交付卡）。 */
  { scene: 'pending', theme: 'dark', name: 'E-pending-dark', extra: true },
  { scene: 'nodiff', theme: 'dark', name: 'F-nodiff-dark', extra: true }
]

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  const browser = await puppeteer.launch({
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  })

  const headBgs = {}
  try {
    for (const s of SCENES) {
      const page = await browser.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(String(e.message)))
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push('console: ' + msg.text())
      })
      await page.setViewport({ width: 900, height: 700, deviceScaleFactor: 2 })
      await page.goto(url)
      try {
        await page.waitForFunction(() => document.querySelector('.cf-hf'), { timeout: 8000 })
      } catch (e) {
        const html = await page.evaluate(() => document.body.innerHTML.slice(0, 800))
        throw new Error(`首帧没渲染出 .cf-hf。页面报错：${pageErrors.join(' | ') || '（无）'}；body=${html}`)
      }

      await page.evaluate((theme) => {
        document.documentElement.setAttribute('data-theme', theme)
      }, s.theme)
      await page.evaluate((scene) => {
        document.querySelectorAll('[data-scene]').forEach((el) => {
          if (el.getAttribute('data-scene') !== scene) el.remove()
        })
      }, s.scene)
      if (s.expand) {
        await page.evaluate(() => document.querySelector('.cf-hf__more')?.click())
        await new Promise((r) => setTimeout(r, 150))
      }

      const d = await page.evaluate(() => {
        const root = document.querySelector('.cf-hf')
        if (!root) return { found: false }
        const card = root.querySelector('.autotaskcard') || root.querySelector('.card')
        const cardCs = getComputedStyle(card)
        const head = root.querySelector('.autotaskcard__chead') || root.querySelector('.card__head')
        const body = root.querySelector('.reqcard__co-body') || root.querySelector('.card__body')
        const stepText = root.querySelector('.cf-hf__text')
        const hit = root.querySelector('.cf-hf__step.is-hit .cf-hf__text')
        const hitCs = hit ? getComputedStyle(hit) : null
        return {
          found: true,
          quiet: root.classList.contains('is-quiet'),
          action: root.classList.contains('is-action'),
          cardWidth: Math.round(card.getBoundingClientRect().width),
          rootWidth: Math.round(root.getBoundingClientRect().width),
          cardBorderStart: cardCs.borderInlineStartWidth + ' ' + cardCs.borderInlineStartColor,
          /*
           * 头像必须真有内容：Avatar 在 !user && !persona 时只返回空 div.cf-ava（shell-common.tsx:299），
           * 那是一个空白灰块（暗色下几乎纯黑）。上一版截图正是这样，而 64 条断言全 PASS ——
           * 因为它只验卡片，没人验头像位。这条专治它：必须存在 .cf-ava__face（真有头像才画的那层）。
           */
          faceBox: (() => {
            const ava = document.querySelector('.cf-msg > .cf-ava')
            if (!ava) return { present: false }
            const face = ava.querySelector('.cf-ava__face')
            if (!face) return { present: true, face: false }
            const r = face.getBoundingClientRect()
            const svg = face.querySelector('svg')
            return {
              present: true,
              face: true,
              w: Math.round(r.width),
              h: Math.round(r.height),
              svg: !!svg,
              svgPaths: svg ? svg.querySelectorAll('path,circle,ellipse,rect,polygon').length : 0
            }
          })(),
          headBg: getComputedStyle(card).backgroundColor,
          bodyFont: getComputedStyle(body).fontFamily,
          stepColor: stepText ? getComputedStyle(stepText).color : null,
          hitBorderWidth: hitCs ? hitCs.borderInlineStartWidth : null,
          hitBorderColor: hitCs ? hitCs.borderInlineStartColor : null,
          badgeText: root.querySelector('.card__badge')?.textContent ?? '',
          headText: head?.textContent ?? '',
          /* 名字行（.cf-msg__head）在不在这条消息里：owner 未就绪时它必须一起消失。 */
          hasNameRow: !!root.closest('.cf-msg')?.querySelector('.cf-msg__head'),
          judge: !!root.querySelector('.cf-hf__judge'),
          acts: !!root.querySelector('.cf-hf__acts'),
          verdictText: root.querySelector('.cf-hf__verdict')?.textContent ?? '',
          dotClass: root.querySelector('.cf-hf__dot')?.className ?? '',
          /* 顺序：交差详情 → 判断依据 → 决定按钮（判断与按钮收在卡片底部）。 */
          order: (() => {
            const j = root.querySelector('.cf-hf__judge')
            const a = root.querySelector('.cf-hf__acts')
            const st = root.querySelector('.cf-hf__steps')
            const before = (x, y) => !!(x && y && x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING)
            return { stepsBeforeJudge: before(st, j), judgeBeforeActs: before(j, a) }
          })(),
          /* 底部按钮组右对齐：沿用 .autotaskcard__cfoot 的 flex-end 排布。 */
          actsJustify: (() => {
            const a = root.querySelector('.cf-hf__acts')
            return a ? getComputedStyle(a).justifyContent : null
          })(),
          /* 决定按钮（.btn）：判断未出时应为空；就绪后必须存在且 enabled（反馈 ①②）。 */
          decideBtns: Array.from(root.querySelectorAll('.cf-hf__acts .btn')).map((b) => ({
            t: b.textContent.trim(),
            disabled: b.disabled
          })),
          diffs: root.querySelectorAll('.cf-hf__diff').length,
          moreVisible: !!root.querySelector('.cf-hf__more')
        }
      })

      if (pageErrors.length) check(false, `${s.name} 页面无 JS 报错`, pageErrors.join('; '))
      await page.screenshot({ path: path.join(SHOTS, `${s.name}.png`) })
      await page.close()

      headBgs[s.name] = d.headBg
      console.log(`\n--- ${s.name} ---`)

      if (s.scene === 'quiet') {
        check(d.found && d.quiet, `${s.name} 是纯汇报形态（is-quiet）`)
        check(!d.judge, `${s.name} 没有判断块`)
        check(!d.acts, `${s.name} 没有拍板按钮`)
        check(d.badgeText.includes('已完成'), `${s.name} 徽标是「已完成」`, d.badgeText)
        check(d.diffs === 0, `${s.name} 没有改动清单`)
        // 暗色下 .card 与容器同色，去掉卡头底色后全靠这道 --border-strong 竖线撑出轮廓（原型注释里截图确认过）
        check(d.cardBorderStart.startsWith('3px'), `${s.name} 左侧 3px 边界竖线`, d.cardBorderStart)
      } else if (s.scene === 'noowner') {
        /*
         * owner 未就绪分支：头像与名字**一起不画**。
         * 上一版这里是「Avatar 返回空占位圈 + 名字退回 m.report.member（成员名）」——
         * 一个空圈配一个别人的名字，自相矛盾。这条专治它。
         */
        check(!d.faceBox.present, `${s.name} 没有空头像圈`, JSON.stringify(d.faceBox))
        check(!d.hasNameRow, `${s.name} 没有名字行（不与空头像自相矛盾）`)
        check(d.found && d.action, `${s.name} 卡片照常渲染（只是没有头像列）`)
        check(d.acts && d.judge, `${s.name} 内容完整（判断块 + 按钮都在）`)
      } else if (s.scene === 'pending') {
        /* 反馈 ①：判断还没出来 → 不得出现可点的决定按钮（只留跳转），且判断块在步骤之前。 */
        check(d.found && d.action, `${s.name} 是要拍板形态（有 diff、待判断）`)
        check(d.judge, `${s.name} 有判断块（说明在等）`)
        check(d.verdictText.includes('等它读过改动再给判断'), `${s.name} 判断位写「等它读过」`, d.verdictText)
        check(d.dotClass.includes('is-wait'), `${s.name} 判断未出时圆点是中性灰（不是成功色）`, d.dotClass)
        check(d.decideBtns.length === 0, `${s.name} 判断未出时不出决定按钮`, `btns=${JSON.stringify(d.decideBtns)}`)
        check(d.order.stepsBeforeJudge, `${s.name} 交差详情在判断依据之前（判断收底部）`)
      } else if (s.scene === 'nodiff') {
        /* 反馈 ④：没有可合并改动 → 普通交付卡，不出现判断块与合并按钮。 */
        check(d.found && d.quiet, `${s.name} 无 diff 退化成普通交付卡（is-quiet）`)
        check(!d.judge, `${s.name} 无判断块`)
        check(!d.acts, `${s.name} 无合并不合按钮`)
        check(d.badgeText.includes('已完成'), `${s.name} 徽标是「已完成」`, d.badgeText)
      } else {
        check(d.found && d.action, `${s.name} 是要拍板形态（is-action）`)
        check(d.judge, `${s.name} 有判断块`)
        /* 徽标文案照原型（page-handoff.html 屏 B 是「待处理」，与 .badge--pending 的警示语义色配套）。 */
        check(d.badgeText.includes('待处理'), `${s.name} 徽标是「待处理」`, d.badgeText)
        check(d.acts, `${s.name} 有拍板按钮行`)
        /* 反馈 ②：判断已就绪（action 屏带 verdict）→ 两个决定按钮必须存在且不置灰。 */
        check(
          d.decideBtns.length === 2 && d.decideBtns.every((b) => !b.disabled),
          `${s.name} 判断就绪后「合并 / 先不合」可点`,
          JSON.stringify(d.decideBtns)
        )
        /* 反馈 ③（按最新要求）：交差详情 → 判断依据 → 决定按钮，按钮组收在卡片底部并右对齐。 */
        check(
          d.order.stepsBeforeJudge && d.order.judgeBeforeActs,
          `${s.name} 顺序为 详情 → 判断依据 → 按钮（按钮在底部）`,
          JSON.stringify(d.order)
        )
        check(
          d.actsJustify === 'flex-end' || d.actsJustify === 'flow-end',
          `${s.name} 底部按钮组右对齐`,
          d.actsJustify
        )
        check(d.moreVisible, `${s.name} 有「看读了哪些改动」入口`)
        if (s.expand) check(d.diffs === 3, `${s.name} 展开后有 3 条改动`, `diffs=${d.diffs}`)
        else check(d.diffs === 0, `${s.name} 未展开时没有改动清单`)
      }

      // 三屏共同的视觉规格（这些都是「无样式时也会过」的那类，所以要连样式一起验）
      if (s.scene !== 'noowner') {
        check(
          d.faceBox.present && d.faceBox.face && d.faceBox.w >= 28 && d.faceBox.h >= 28,
          `${s.name} 头像真画出来了（有 .cf-ava__face 且非空）`,
          JSON.stringify(d.faceBox)
        )
        check(
          d.faceBox.svg && d.faceBox.svgPaths > 0,
          `${s.name} 头像内有真的图形（不是空 face 层）`,
          `paths=${d.faceBox.svgPaths}`
        )
      }
      check(!d.headText.includes('Deva'), `${s.name} 卡头无成员名（设计确认过的取舍）`, d.headText.trim())
      check(!/mono|Consolas|Menlo/i.test(d.bodyFont), `${s.name} 卡体是正文字体`, d.bodyFont.split(',')[0])
      check(d.cardWidth === 560, `${s.name} 卡体宽 560`, `${d.cardWidth}px`)
      check(d.rootWidth === 560, `${s.name} 外层宽 560（未被 grid 拉宽）`, `${d.rootWidth}px`)
      if (s.scene === 'action' && s.expand) {
        check(
          d.hitBorderWidth === '2px' && /rgb\(2[0-9]{2}, 1[0-9]{2}|rgb\(2[0-9]{2}, 15[0-9]/.test(d.hitBorderColor || ''),
          `${s.name} 「遇到什么」有 2px 橙色左竖线`,
          `${d.hitBorderWidth} ${d.hitBorderColor}`
        )
      }
    }

    /*
     * 明暗两套的区分用**要拍板**形态比：它沿用结项卡的 accent 卡面（default `.autotaskcard--card`），
     * 明暗主题 token 不同。纯汇报形态走 is-done 的中性卡面，也能比，但这里统一取 action 屏。
     */
    const dark = headBgs['B-action-dark']
    const light = headBgs['B-action-light']
    check(dark !== light, '明暗两套真的不同（卡面底色不一）', `${dark} vs ${light}`)
    check(dark !== 'rgba(0, 0, 0, 0)', '暗色卡面底色不是透明（token 真的加载了）', dark)
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  console.log(`截图：${path.relative(REPO, SHOTS).split(path.sep).join('/')}/（${SCENES.length} 张）`)
  if (fails.length) {
    fails.forEach((f) => console.log(`  红：${f}`))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error('出图失败：', e.message)
  process.exit(1)
})