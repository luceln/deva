#!/usr/bin/env node
/**
 * 判据 1 的反向验证：把 `displayOf` 里两个同类型实参对调，确认判据变红。
 *
 * 做法：把 `chat-display.ts` 复制到临时目录，改 str 副本里的实参顺序，
 * 让探针入口指到副本。**不改仓库文件**（`check-req-cards-sidecar.cjs` 自带的 --reverse
 * 只是把副本路径交过去，产品源码一个字节都不动）。
 *
 * 为什么必须做：位置参数错位是本判据唯一要守的缺陷形态，如果对调了还全绿，
 * 说明判据根本没测到串位（例如夹具里两个边车恰好都是 undefined）。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const QA = path.resolve(__dirname)
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const MAIN = path.join(SRC, 'main', 'services')

const ROOT = path.join(os.tmpdir(), 'deva-reqcards-rev-' + Date.now())
fs.mkdirSync(ROOT, { recursive: true })

const displaySrc = fs.readFileSync(path.join(MAIN, 'chat-display.ts'), 'utf8')

/* 在 displayOf 里把实参对调。要**精确**改这 14 个实参串，改不到就说明源码变了，直接报出来。 */
function swapPairs(src, pairName, a, b) {
  const start = src.indexOf('export function displayOf')
  if (start < 0) throw new Error('displayOf 不见了')
  const end = src.indexOf('\n}', start)
  const seg = src.slice(start, end)
  if (!seg.includes(a) || !seg.includes(b)) throw new Error(`displayOf 里找不到 ${a} 或 ${b}`)
  const swapped = seg.replace(a, '\u0000A\u0000').replace(b, a).replace('\u0000A\u0000', b)
  return src.slice(0, start) + swapped + src.slice(end)
}

/**
 * 反向样本放**同目录换名**，不是临时目录。
 *
 * 为什么：`chat-display.ts` 里全是 `./members`、`../../shared/drafts` 这类相对 import。
 * 挪到 `os.tmpdir()` 后这些相对路径全部失效（实测 esbuild 报 15 个 `Could not resolve`）。
 * 同目录副本的相对路径与原地完全一致，跑完立刻删。
 */
const CASES = [
  ['asks↔autotasks', 's.asks ?? {}', 's.autotasks ?? {}'],
  ['autotasks↔plans', 's.autotasks ?? {}', 's.plans ?? {}'],
  ['asks↔plans', 's.asks ?? {}', 's.plans ?? {}']
]

const madeFiles = []

for (const [name, a, b] of CASES) {
  let patched
  try {
    patched = swapPairs(displaySrc, name, a, b)
  } catch (e) {
    console.log(`\n!! 反向样本失效（${name}）：${e.message}`)
    console.log('   这说明产品源码结构变了，本反向验证这次没有发生 —— 不是「判据通过」。')
    continue
  }
  const suffix = name.replace('↔', '-').replace(/[^\w-]/g, '')
  const target = path.join(MAIN, `__rev-chat-display-${suffix}.ts`)
  fs.writeFileSync(target, patched)
  madeFiles.push(target)

  const probe = path.join(QA, 'check-req-cards-sidecar.cjs')
  let out
  let code = 0
  try {
    out = execFileSync(process.execPath, [probe], {
      env: { ...process.env, REQCARDS_DISPLAY_ENTRY: target },
      encoding: 'utf8'
    })
  } catch (e) {
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`
    code = e.status ?? -1
  }
  const fails = out.split('\n').filter((l) => l.startsWith('  FAIL '))
  console.log(`\n=== 反向：${name} → exit=${code} FAIL=${fails.length} ===`)
  for (const f of fails.slice(0, 8)) console.log(f)
  if (fails.length === 0) console.log('  !! 对调后没有一条变红 —— 判据对这类错位无效')
  if (code === 0) console.log('  !! 对调后退出码仍是 0 —— 判据没有真正失败能力')
}

/* 无论成败都清干净：仓库里不留任何 `__rev-*` 临时副本。 */
for (const f of madeFiles) {
  try { fs.unlinkSync(f) } catch { /* ignore */ }
}
const left = fs.readdirSync(MAIN).filter((f) => f.startsWith('__rev-chat-display'))
console.log(`\n反向副本清理：${left.length === 0 ? '已全部删除' : '残留 ' + left.join(', ')}`)
fs.rmSync(ROOT, { recursive: true, force: true })