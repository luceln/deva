#!/usr/bin/env node
/**
 * 判据：内置技能（随安装包分发、代码合成、恒启用）：
 *  - `reframe` / `sharpen`（原文集成 cursor/plugins 的 pstack，MIT）；
 *  - `prototype-preview`（#162：原型预览交付指引，产品自带）。
 *
 * 锁的事：
 *  1. 内置技能都在 `listSkills()` 里，`source: 'builtin'`、`enabled: true`、`roles: null`；
 *  2. reframe / sharpen 正文是上游原文：`reframe` 含四个步骤关键句，`sharpen` 含四个问题关键句（不是缩写 / 改写）；
 *  3. `name` / `description` 取上游原值（逐字），`license` = MIT、`metadata.commit` = 9e278fe4；
 *  4. prototype-preview 的 description / instructions 含交付要点（两个路径、present_files、手机「原型预览」页、
 *     电脑内置浏览器、单文件与 30MB 上限）；
 *  5. 进得了模型清单与 skill 工具加载链：`enabledSkillSummaries()` 含各条、`loadSkillInstructionsByName()`
 *     在「本轮无任何工具」时也能加载 reframe/sharpen（它们不需要工具）、`getSkill()` 按 id 取到、`BUILTIN_SKILL_IDS` 含之；
 *  5b. `BUILTIN_REQUIRES` 登记了 prototype-preview → present_files：主会话（工具表含 present_files）列得出、加载得了；
 *     成员会话（工具表按 tool-catalog 的 MEMBER_EXCLUDED 剔掉 present_files）既不列也加载不到，reframe/sharpen 照旧列出；
 *  6. 磁盘上存在同名目录也不影子内置（保留 id）：目录里的 `reframe/SKILL.md`、`prototype-preview/SKILL.md` 被跳过。
 *
 * 反向注入（`--break=`，esbuild onLoad 改源码）：
 *   - `drop-sharpen`：`BUILTIN_SKILLS` 数组去掉 `BUILTIN_SHARPEN` → 含 sharpen 的断言变红；
 *   - `truncate-reframe`：把 `reframe` 正文第 4 步换成别的内容 → 正文关键句断言变红；
 *   - `drop-prototype-preview`：`BUILTIN_SKILLS` 数组去掉 `BUILTIN_PROTOTYPE_PREVIEW` → 含 prototype-preview 的断言变红；
 *   - `drop-prototype-preview-require`：`BUILTIN_REQUIRES` 去掉 prototype-preview 那行 → 成员会话「不列 / 取不到」的断言变红。
 *
 * 用法：`node .deva/qa/check-builtin-skills.cjs`（退出码 0 = 全过）
 *       `node .deva/qa/check-builtin-skills.cjs --break=drop-sharpen`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC_MAIN = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')
const STUB = path.join(QA, 'stub-electron.cjs')
const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const DIST = path.join(QA, 'dist', 'builtin-skills')
const BUNDLE = path.join(DIST, BREAK ? `bundle-${BREAK}.cjs` : 'bundle.cjs')

/** 在本进程起临时 DEVA_HOME（不碰真实 ~/.deva-plus）。 */
const ROOT = path.join(os.tmpdir(), `deva-builtin-skills-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
const HOME = path.join(ROOT, 'devahome')
fs.mkdirSync(HOME, { recursive: true })
process.env.DEVA_HOME = HOME
process.env.TEST_HOME = path.join(ROOT, 'home')
process.env.TEST_APPDATA = path.join(ROOT, 'appdata')
for (const k of ['TEST_HOME', 'TEST_APPDATA']) fs.mkdirSync(process.env[k], { recursive: true })

let pass = 0
const fails = []
const ok = (cond, name, detail) => {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fails.push(name)
    console.log(`  FAIL ${name}${detail !== undefined ? '  → ' + JSON.stringify(detail) : ''}`)
  }
}
const includes = (hay, needle, name) => ok(typeof hay === 'string' && hay.includes(needle), name, needle)

async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(DIST, { recursive: true })
  const entry = path.join(DIST, `entry-${BREAK || 'base'}.ts`)
  fs.writeFileSync(
    entry,
    `export * from ${JSON.stringify(path.join(SRC_MAIN, 'skills'))}\nexport { MEMBER_EXCLUDED } from ${JSON.stringify(path.join(SRC_MAIN, 'tool-catalog'))}\n`
  )
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /skills\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'drop-sharpen') {
            must('  BUILTIN_REFRAME,\n  BUILTIN_SHARPEN,\n  BUILTIN_PROTOTYPE_PREVIEW\n]', '  BUILTIN_REFRAME,\n  BUILTIN_PROTOTYPE_PREVIEW\n]')
          } else if (BREAK === 'truncate-reframe') {
            must('4. Rewrite their description with the new words.', '4. (removed)')
          } else if (BREAK === 'drop-prototype-preview') {
            must('  BUILTIN_SHARPEN,\n  BUILTIN_PROTOTYPE_PREVIEW\n]', '  BUILTIN_SHARPEN\n]')
          } else if (BREAK === 'drop-prototype-preview-require') {
            must("  'create-mcp': 'create_mcp',\n  'prototype-preview': 'present_files'\n}", "  'create-mcp': 'create_mcp'\n}")
          } else {
            throw new Error('未知 QA_BREAK=' + BREAK)
          }
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: BUNDLE,
    alias: { electron: STUB },
    plugins,
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
    logLevel: 'error'
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
}

function main() {
  const S = require(BUNDLE)
  /* ── 1. 空目录（首次运行、无自定义技能）→ 只有内置 ── */
  ok(!fs.existsSync(path.join(HOME, 'skills')), '前置：DEVA_HOME 下还没有 skills 目录')
  const list = S.listSkills()
  const byId = new Map(list.map((s) => [s.id, s]))
  ok(byId.has('reframe'), 'listSkills 含内置 reframe')
  ok(byId.has('sharpen'), 'listSkills 含内置 sharpen')
  ok(byId.has('prototype-preview'), 'listSkills 含内置 prototype-preview')
  const rf = byId.get('reframe')
  const sp = byId.get('sharpen')
  const pp = byId.get('prototype-preview')
  ok(!!rf && rf.source === 'builtin' && rf.enabled === true && rf.roles === null, 'reframe 是内置 / 启用 / 全角色', rf && { source: rf.source, enabled: rf.enabled, roles: rf.roles })
  ok(!!sp && sp.source === 'builtin' && sp.enabled === true && sp.roles === null, 'sharpen 是内置 / 启用 / 全角色', sp && { source: sp.source, enabled: sp.enabled, roles: sp.roles })
  ok(!!pp && pp.source === 'builtin' && pp.enabled === true && pp.roles === null, 'prototype-preview 是内置 / 启用 / 全角色', pp && { source: pp.source, enabled: pp.enabled, roles: pp.roles })

  /* ── 2. name / description 取上游原值 ── */
  ok(rf && rf.name === 'reframe', 'reframe name 原值', rf && rf.name)
  ok(sp && sp.name === 'sharpen', 'sharpen name 原值', sp && sp.name)
  ok(
    rf &&
      rf.description ===
        'Teach the expert words for what the operator is building, borrow words from neighboring fields that solved the same problem, then rewrite their description with them. Use for /reframe.',
    'reframe description 逐字取上游'
  )
  ok(sp && sp.description === 'Make a task deeper, not bigger, then rewrite the prompt. Use for /sharpen.', 'sharpen description 逐字取上游')

  /* ── 3b. prototype-preview（#162）：名称 / description / 正文要点 ── */
  ok(pp && pp.name === 'prototype-preview', 'prototype-preview name = id', pp && pp.name)
  includes(pp && pp.description, 'out/mobile-preview/index.html', 'prototype-preview description 点出手机原型路径')
  includes(pp && pp.description, 'out/pc-preview/index.html', 'prototype-preview description 点出 PC 原型路径')
  includes(pp && pp.description, 'present_files', 'prototype-preview description 点出交付方式')
  includes(pp && pp.description, '原型预览', 'prototype-preview description 点出手机「原型预览」入口')
  includes(pp && pp.instructions, 'out/mobile-preview/index.html', 'prototype-preview 正文写清手机视口输出路径')
  includes(pp && pp.instructions, 'out/pc-preview/index.html', 'prototype-preview 正文写清 PC 视口输出路径')
  includes(pp && pp.instructions, 'present_files', 'prototype-preview 正文要求用 present_files 交付')
  includes(pp && pp.instructions, '绝对路径', 'prototype-preview 正文要求交付绝对路径')
  includes(pp && pp.instructions, '抽屉', 'prototype-preview 正文告诉用户手机 App 抽屉里的「原型预览」页')
  includes(pp && pp.instructions, '内置浏览器', 'prototype-preview 正文告诉用户电脑端在 Deva 内置浏览器里打开')
  includes(pp && pp.instructions, '远程中转', 'prototype-preview 正文说明远程中转也能看')
  includes(pp && pp.instructions, '30MB', 'prototype-preview 正文写清单文件 gzip 上限 30MB')
  includes(pp && pp.instructions, './assets/', 'prototype-preview 正文写清不能引用 ./assets/ 外部资源')
  ok(pp && Array.isArray(pp.allowedTools) && pp.allowedTools.includes('present_files'), 'prototype-preview allowedTools 含 present_files', pp && pp.allowedTools)

  /* ── 3. 正文原样：reframe 四个步骤 / sharpen 四个问题 ── */
  includes(rf && rf.instructions, 'Start from their own files, code and description, not a summary.', 'reframe 开篇句在正文')
  includes(rf && rf.instructions, 'Give 8 to 12 terms, ranked by how much each would change what gets built.', 'reframe 步骤 1 关键句')
  includes(rf && rf.instructions, 'Pick 2 or 3 neighboring fields that solved the same shape of problem under other names.', 'reframe 步骤 2 关键句')
  includes(rf && rf.instructions, "Name what they didn't mention but should care about.", 'reframe 步骤 3 关键句')
  includes(rf && rf.instructions, 'Rewrite their description with the new words.', 'reframe 步骤 4 关键句')
  includes(sp && sp.instructions, 'I want a deeper version of this task, not a bigger one.', 'sharpen 开篇句在正文')
  includes(sp && sp.instructions, 'Say what a top professional in this field would do here that I\'m not asking for.', 'sharpen 问题 1 关键句')
  includes(sp && sp.instructions, 'Name the rawest material they would start from instead of what has already been digested for me.', 'sharpen 问题 2 关键句')
  includes(sp && sp.instructions, 'Name the specific methods and tools they would use.', 'sharpen 问题 3 关键句')
  includes(sp && sp.instructions, 'Say what, other than you or me, would show the result is right.', 'sharpen 问题 4 关键句')

  /* ── 4. 许可 / 来源署名保留 ── */
  ok(rf && rf.license === 'MIT' && rf.metadata && rf.metadata.commit === '9e278fe4', 'reframe license=MIT 且带上游 commit 署名', rf && { license: rf.license, metadata: rf.metadata })
  ok(sp && sp.license === 'MIT' && sp.metadata && sp.metadata.commit === '9e278fe4', 'sharpen license=MIT 且带上游 commit 署名', sp && { license: sp.license, metadata: sp.metadata })

  /* ── 5. 链路：模型清单 / 加载 / 按 id 取 / 保留 id 集合 ── */
  /* hasTool 口径同 agent-loop：offeredTools 含该工具才为 true。
     主会话工具表含 present_files；成员会话按 tool-catalog 的 MEMBER_EXCLUDED 把它剔掉（present_files: member false）。 */
  const MAIN_OFFERED = ['read_file', 'bash', 'present_files', 'create_skill', 'propose_agent', 'create_mcp']
  const hasMain = (n) => MAIN_OFFERED.includes(n)
  const memberOffered = new Set(['read_file', 'bash', 'present_files', 'create_skill'])
  for (const n of S.MEMBER_EXCLUDED) memberOffered.delete(n)
  const hasMember = (n) => memberOffered.has(n)
  ok(
    S.MEMBER_EXCLUDED.has('present_files') && !hasMember('present_files'),
    '前置：present_files 在 MEMBER_EXCLUDED 里（成员会话工具表没有它）',
    S.MEMBER_EXCLUDED.has('present_files')
  )

  const sums = S.enabledSkillSummaries('any-persona', () => false)
  const sumNames = sums.map((s) => s.name)
  ok(sumNames.includes('reframe') && sumNames.includes('sharpen'), 'enabledSkillSummaries 含 reframe / sharpen（不需要工具，无任何工具时也进模型技能清单）', sumNames)
  ok(!sumNames.includes('prototype-preview'), '本轮无任何工具时 enabledSkillSummaries 不列 prototype-preview（BUILTIN_REQUIRES 要 present_files）', sumNames)
  const mainSumNames = S.enabledSkillSummaries('any-persona', hasMain).map((s) => s.name)
  ok(mainSumNames.includes('prototype-preview'), '主会话（offeredTools 含 present_files）enabledSkillSummaries 列出 prototype-preview', mainSumNames)
  const memberSumNames = S.enabledSkillSummaries('member-persona', hasMember).map((s) => s.name)
  ok(!memberSumNames.includes('prototype-preview'), '成员会话（offeredTools 无 present_files）enabledSkillSummaries 不列 prototype-preview', memberSumNames)
  ok(memberSumNames.includes('reframe') && memberSumNames.includes('sharpen'), '成员会话仍列出 reframe / sharpen（它们不需要工具）', memberSumNames)
  const loaded = S.loadSkillInstructionsByName('reframe', 'any-persona', () => false)
  ok(
    !!loaded && loaded.instructions.includes('Give 8 to 12 terms'),
    '无任何工具时仍可加载 reframe（它不需要工具）',
    loaded && loaded.name
  )
  const loadedPp = S.loadSkillInstructionsByName('prototype-preview', 'any-persona', hasMain)
  ok(
    !!loadedPp && loadedPp.instructions.includes('out/mobile-preview/index.html'),
    '主会话可经 skill 工具加载 prototype-preview（正文带输出路径）',
    loadedPp && loadedPp.name
  )
  const memberLoadedPp = S.loadSkillInstructionsByName('prototype-preview', 'member-persona', hasMember)
  ok(
    memberLoadedPp === null,
    '成员会话 loadSkillInstructionsByName 取不到 prototype-preview（返回 null，不是加载后才发现调不了）',
    memberLoadedPp && memberLoadedPp.name
  )
  ok(!!S.getSkill('reframe') && !!S.getSkill('sharpen') && !!S.getSkill('prototype-preview'), 'getSkill 按 id 取到三条')
  ok(
    S.BUILTIN_SKILL_IDS.includes('reframe') &&
      S.BUILTIN_SKILL_IDS.includes('sharpen') &&
      S.BUILTIN_SKILL_IDS.includes('prototype-preview'),
    'BUILTIN_SKILL_IDS 含 reframe / sharpen / prototype-preview'
  )

  /* ── 6. 保留 id：磁盘同名目录不影子内置、不出现两条 ── */
  fs.mkdirSync(path.join(HOME, 'skills', 'reframe'), { recursive: true })
  fs.writeFileSync(
    path.join(HOME, 'skills', 'reframe', 'SKILL.md'),
    '---\nname: reframe\ndescription: 磁盘上的冒名目录\n---\n\n磁盘正文\n'
  )
  const list2 = S.listSkills()
  const reframes = list2.filter((s) => s.id === 'reframe')
  ok(reframes.length === 1, '磁盘同名 reframe 目录被跳过，只有一条内置 reframe', reframes.length)
  ok(reframes[0] && reframes[0].source === 'builtin', '保留下来的是内置那条（不是磁盘冒名的）', reframes[0] && reframes[0].source)

  /* prototype-preview 也是保留 id：磁盘同名目录不能影子它 */
  fs.mkdirSync(path.join(HOME, 'skills', 'prototype-preview'), { recursive: true })
  fs.writeFileSync(
    path.join(HOME, 'skills', 'prototype-preview', 'SKILL.md'),
    '---\nname: prototype-preview\ndescription: 磁盘上的冒名目录\n---\n\n磁盘正文\n'
  )
  const pps = S.listSkills().filter((s) => s.id === 'prototype-preview')
  ok(pps.length === 1, '磁盘同名 prototype-preview 目录被跳过，只有一条内置 prototype-preview', pps.length)
  ok(pps[0] && pps[0].source === 'builtin', '保留下来的是内置 prototype-preview（不是磁盘冒名的）', pps[0] && pps[0].source)

  console.log(`\n结论：PASS ${pass} / FAIL ${fails.length}`)
  if (fails.length) {
    console.log('失败项：' + fails.join(' | '))
  }
  return fails.length === 0 ? 0 : 1
}

build()
  .then(() => {
    let code = 1
    try {
      code = main()
    } catch (e) {
      console.error('判据异常：', e && e.stack ? e.stack : e)
      code = 1
    }
    try {
      fs.rmSync(ROOT, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    process.exit(code)
  })
  .catch((e) => {
    console.error(e && e.stack ? e.stack : e)
    process.exit(1)
  })
