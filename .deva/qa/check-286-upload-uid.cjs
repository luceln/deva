#!/usr/bin/env node
/**
 * #286 判据（电脑端侧）：手机端撤回带附件的排队消息后，附件还能被同一会话重新引用、再次发送。
 *
 * 守的是这一条链路上「静默失效」的三处：
 *   · `remote/web/files.ts` 的 `takeUploads`：发送时删掉 uploads 登记 → 撤回后再拿同一 uid 发就「附件已失效」；
 *     返回的 InsertAttachment 不带 uid → 手机端不知道把哪个上传放回输入框。
 *   · `chat-inserts.ts` 的 `cleanInsertAttachments`：插入（排队）/ 撤回 / 退回输入框都要经过它清洗，
 *     漏了 uid → 排队时附件丢了上传编号，撤回回执还回去的附件再发送就对不上了。
 *
 * 测产品真身（esbuild 打包后 import，不在判据里复刻逻辑）：
 *   W1 上传收齐 → takeUploads 返回的附件带 uid（= 上传编号）、path / name / kind / size 齐全
 *   W2 同一 uid 第二次 takeUploads 仍成功（发送时不再删登记）→ 撤回后重新发送拿得到同一份文件
 *   W3 别的设备拿同一 uid → null（仍只认上传它的那台设备）；没传完 / 不存在的 uid → null
 *   W4 cleanInsertAttachments 保留 uid；旧客户端没带 uid 的附件不凭空长出一个 uid
 *   W5 端到端：上传 → 清洗（排队）→ 再清洗（撤回回执的 mergeInserts）后 uid 仍在，
 *      拿回执里的 uid 再 takeUploads 成功、指向同一路径（撤回后能再次发送）
 *   W6 静态接线：adapter 的 insert 把带 uid 的 files 传下去；chat-act withdraw 走 rt.withdrawInserts
 * 反向注入（`--break=<名>`，内存里改源码，不碰磁盘）：见 BREAK_WANT / BREAK_STRICT。
 *
 * 用法：
 *   node .deva/qa/check-286-upload-uid.cjs
 *   node .deva/qa/check-286-upload-uid.cjs --break=delete-after-take
 * 退出码：0 全通过（注入模式下 = 期望集合里的断言全红、且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const OUT = path.join(QA, 'dist', 'upload-uid')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-upload-uid-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DEVA_HOME, { recursive: true })

let pass = 0
let fail = 0
const failedIds = []
function check(id, label, cond, detail) {
  const good = !!cond
  const extra = detail !== undefined ? ` :: ${detail}` : ''
  if (good) {
    pass++
    console.log(`  PASS ${id} ${label}${extra}`)
  } else {
    fail++
    failedIds.push(id)
    console.log(`  FAIL ${id} ${label}${extra}`)
  }
}

/* ── 反向注入：esbuild onLoad 改内存里的源码，不动磁盘 ─────────────────────────── */

const BREAKS = {
  /** takeUploads 仍按旧行为把登记删掉 → 撤回后再取同一个 uid 就失效（W2 / W5 红）。 */
  'delete-after-take': {
    file: /remote[\\/]web[\\/]files\.ts$/,
    edits: [
      [
        '  for (const id of ids) {\n    const u = uploads.get(id as string)\n    if (u) u.at = Date.now()\n  }\n',
        '  for (const id of ids) uploads.delete(id as string)\n'
      ]
    ]
  },
  /** takeUploads 返回的附件不带 uid → 手机端无从知道把哪个上传放回输入框（W1 / W2 / W5 红）。 */
  'no-uid-in-take': {
    file: /remote[\\/]web[\\/]files\.ts$/,
    edits: [["      ...(u.size ? { size: u.size } : {}),\n      uid: id as string\n", "      ...(u.size ? { size: u.size } : {})\n"]]
  },
  /** cleanInsertAttachments 清洗时把 uid 丢了（排队 / 撤回那条路）→ W4 / W5 红。 */
  'drop-uid-clean': {
    file: /services[\\/]chat-inserts\.ts$/,
    edits: [
      [
        "      // #286：手机上传件的上传编号要跟着排队消息一起留存，撤回 / 退回输入框时原样还回手机\n      ...(typeof a.uid === 'string' && a.uid ? { uid: a.uid } : {})\n",
        ''
      ]
    ]
  }
}

const BREAK_WANT = {
  'delete-after-take': ['W2', 'W5'],
  'no-uid-in-take': ['W1', 'W2', 'W5'],
  'drop-uid-clean': ['W4', 'W5']
}
const BREAK_STRICT = Object.keys(BREAK_WANT)
if (BREAK && !BREAKS[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  process.exit(1)
}

/* ── 桩模块：files.ts / chat-inserts.ts 依赖、但与本次要测的行为无关的部分（按键 = 相对导入的模块名） ── */

const STUBS = {
  config: 'export function getDevaHome() { return process.env.DEVA_HOME }',
  attachments:
    "export function stageUploadedFile() {}\nexport const ATTACHMENTS_ONLY_QUESTION = '（附件）'\nexport async function buildAttachmentPart() { return { part: null, note: '' } }",
  'attachment-image': "export function attachmentImage() { return '' }",
  deliverables: "export function deliveredPath() { return '' }",
  previews:
    "export function previewBySourceSync() { return null }\nexport function previewDir() { return '' }\nexport const PREVIEW_GZIP_MAX_BYTES = 30 * 1024 * 1024",
  'office-text': "export function officeText() { return '' }"
}

const STUB_RE = new RegExp(`^\\.\\.?/(?:\\.\\./)*(${Object.keys(STUBS).join('|')})$`)

async function build() {
  fs.mkdirSync(OUT, { recursive: true })
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const stubDir = path.join(OUT, `stubs-${tag}`)
  fs.mkdirSync(stubDir, { recursive: true })
  const alias = {}
  for (const [name, code] of Object.entries(STUBS)) {
    const file = path.join(stubDir, `${name}.mjs`)
    fs.writeFileSync(file, code)
    alias[name] = file
  }
  const entry = path.join(OUT, `entry-${tag}.ts`)
  fs.writeFileSync(
    entry,
    [
      `export * as files from ${JSON.stringify(path.join(WEB, 'files.ts'))}`,
      `export * as inserts from ${JSON.stringify(path.join(SVC, 'chat-inserts.ts'))}`
    ].join('\n')
  )
  const breakPlugin = {
    name: 'break',
    setup(b) {
      if (!BREAK) return
      const spec = BREAKS[BREAK]
      b.onLoad({ filter: spec.file }, (a) => {
        let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
        for (const [from, to] of spec.edits) {
          if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
          src = src.replace(from, to)
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  }
  const stubPlugin = {
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: STUB_RE }, (a) => {
        const name = a.path.split('/').pop()
        if (alias[name]) return { path: alias[name] }
        return null
      })
    }
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    plugins: [breakPlugin, stubPlugin]
  })
  const bundle = path.join(OUT, `bundle-${tag}.cjs`)
  fs.writeFileSync(bundle, r.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return { bundle, stubDir }
}

/* ── W：上传 → 排队 → 撤回 → 再次发送 ─────────────────────────────────────── */

const b64u = (buf) => Buffer.from(buf).toString('base64url')

function uploadOnce(mod, uid, name, content, device = 'dev_A') {
  const frames = []
  const send = (f) => frames.push(f)
  mod.files.uploadBegin(device, { uid, name, size: content.length }, send)
  mod.files.uploadChunk(device, { uid, seq: 0, data: b64u(content) }, send)
  mod.files.uploadEnd(device, uid, send)
  return frames
}

async function main() {
  const { bundle, stubDir } = await build()
  const mod = require(bundle)
  try {
    fs.unlinkSync(bundle)
  } catch {
    /* ignore */
  }

  /* W1：收齐后取附件，带 uid 与全部展示字段 */
  const content = Buffer.from('hello from phone')
  const frames1 = uploadOnce(mod, 'up-286-aaa1', '截图 1.png', content)
  const taken1 = mod.files.takeUploads('dev_A', ['up-286-aaa1'])
  const a1 = Array.isArray(taken1) ? taken1[0] : null
  check(
    'W1',
    '上传收齐 → takeUploads 返回的附件带 uid，且 path / name / kind / size 齐全',
    frames1.some((f) => f.t === 'upload' && f.uid === 'up-286-aaa1' && f.state === 'done') &&
      !!a1 &&
      a1.uid === 'up-286-aaa1' &&
      typeof a1.path === 'string' &&
      a1.path.length > 0 &&
      a1.name === '截图 1.png' &&
      a1.kind === 'image' &&
      a1.size === content.length,
    JSON.stringify({ frames1, a1 })
  )

  /* W2：同一 uid 第二次取仍成功、指向同一份文件（发送时不再删登记）→ 撤回后再发能查到 */
  const taken2 = mod.files.takeUploads('dev_A', ['up-286-aaa1'])
  const a2 = Array.isArray(taken2) ? taken2[0] : null
  check(
    'W2',
    '同一 uid 发送后再次 takeUploads 仍成功、同一路径同一 uid（登记没被删）',
    !!a2 && a2.uid === 'up-286-aaa1' && a2.path === a1?.path && fs.existsSync(a2.path) && fs.readFileSync(a2.path, 'utf8') === 'hello from phone',
    JSON.stringify({ taken2 })
  )

  /* W3：仍只认上传它的那台设备；不存在的 uid / 没传完 → null */
  const otherDev = mod.files.takeUploads('dev_B', ['up-286-aaa1'])
  const missing = mod.files.takeUploads('dev_A', ['up-286-nope'])
  check('W3', '别的设备拿同一 uid → null（仍只认上传它的设备）；不存在的 uid → null', otherDev === null && missing === null, JSON.stringify({ otherDev, missing }))

  /* W4：cleanInsertAttachments 保留 uid；旧客户端没带 uid 的附件不长出 uid 字段 */
  const withUid = mod.inserts.cleanInsertAttachments([{ path: 'C:/tmp/a.png', name: 'a.png', kind: 'image', size: 3, uid: 'up-286-aaa1' }])
  const withoutUid = mod.inserts.cleanInsertAttachments([{ path: 'C:/tmp/b.png', name: 'b.png', kind: 'image' }])
  check(
    'W4',
    'cleanInsertAttachments 保留 uid；没带 uid 的附件不凭空多出 uid 字段',
    withUid.length === 1 && withUid[0].uid === 'up-286-aaa1' && withoutUid.length === 1 && !('uid' in withoutUid[0]),
    JSON.stringify({ withUid, withoutUid })
  )

  /* W5：端到端——上传 → 排队清洗 → 撤回清洗（mergeInserts 同一条 cleanInsertAttachments）→ 拿回执 uid 再次 takeUploads */
  const frames5 = uploadOnce(mod, 'up-286-bbb2', '报告.pdf', Buffer.from('pdf-bytes'))
  const files5 = mod.files.takeUploads('dev_A', ['up-286-bbb2'])
  const queued = mod.inserts.cleanInsertAttachments(files5) // insertMessage 入口
  const withdrawn = mod.inserts.cleanInsertAttachments(queued) // mergeInserts（撤回回执）
  const back = withdrawn[0]
  const refetch = back && back.uid ? mod.files.takeUploads('dev_A', [back.uid]) : null
  const refetched = Array.isArray(refetch) ? refetch[0] : null
  check(
    'W5',
    '端到端：上传 → 排队 → 撤回回执里的附件仍带 uid，拿这个 uid 能再次取到同一份文件',
    frames5.some((f) => f.state === 'done') &&
      withdrawn.length === 1 &&
      back.uid === 'up-286-bbb2' &&
      back.kind === 'file' &&
      !!refetched &&
      refetched.path === back.path &&
      refetched.uid === 'up-286-bbb2',
    JSON.stringify({ back, refetched })
  )

  /* W6：静态接线（剥注释后找）——adapter 插入时把带 uid 的 files 传下去；chat-act 的 withdraw 走 rt.withdrawInserts */
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const adapterSrc = stripComments(fs.readFileSync(path.join(WEB, 'adapter.ts'), 'utf8'))
  const actSrc = stripComments(fs.readFileSync(path.join(WEB, 'chat-act.ts'), 'utf8'))
  const adapterSends = adapterSrc.includes('...(files.length ? { attachments: files } : {})')
  const actWithdraws = /case 'withdraw':[\s\S]{0,120}rt\.withdrawInserts\(sid\)/.test(actSrc)
  check(
    'W6',
    '静态接线：adapter 的插入把 files（带 uid）交给 rt.insert；chat-act 的 withdraw 回的是 rt.withdrawInserts(sid)',
    adapterSends && actWithdraws,
    JSON.stringify({ adapterSends, actWithdraws })
  )

  try {
    fs.rmSync(stubDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  fs.rmSync(ROOT, { recursive: true, force: true })

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  if (!BREAK) process.exit(fail > 0 ? 1 : 0)
  const want = BREAK_WANT[BREAK]
  const red = new Set(failedIds)
  const missed = want.filter((id) => !red.has(id))
  const extra = BREAK_STRICT.includes(BREAK) ? [...red].filter((id) => !want.includes(id)) : []
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  if (extra.length) console.log(`  反向失败：严格集合多红了 ${extra.join(', ')}`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 || extra.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
