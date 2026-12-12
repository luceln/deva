// End-to-end tick of the **dev** plugin, on the real machine, against the real
// dev build's data directory.
//
// What this covers that the unit tests cannot: the whole chain — selection file
// → syncSelection → writeJson → DevaPlus's watcher re-reading it. The unit tests
// pin each value in isolation; a wrong path or a wrong field name only shows up
// here, and shows up as "nothing happened", which looks like success.
//
// Isolated by construction: it writes into ~/.deva-plus-dev (the dev build's
// directory), never ~/.deva-plus, and restores the file it changed.
//
//   node .deva/qa/plugin-dev-e2e.mjs
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const run = promisify(execFile)
const PLUGIN = process.env.PLUGIN_DIR ?? 'E:/magpie-agent-devaplus-dev'
/** Windows 上 ESM 动态导入只认 file:// URL，不能直接给绝对路径。 */
const asUrl = (p) => pathToFileURL(p).href
const HOME = path.join(os.homedir(), '.deva-plus-dev')
const CFG = path.join(HOME, 'config.json')
const SELECTION = path.join(HOME, '.magpie-agent.json')
const STATE = path.join(HOME, '.magpie-agent.state.json')
const BACKUP = path.join(HOME, '.magpie-agent.config-backup.json')
const GATEWAY = 'http://127.0.0.1:3425/v1'

const log = []
let failed = 0
const ok = (name, cond, evidence) => {
  if (!cond) failed++
  log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${evidence !== undefined ? ' :: ' + evidence : ''}`)
}

if (!fs.existsSync(CFG)) {
  console.error(`找不到 ${CFG}：dev 版 DevaPlus 至少启动一次才有配置`)
  process.exit(2)
}

const original = fs.readFileSync(CFG, 'utf8')
const touched = [SELECTION, STATE, BACKUP].filter((f) => fs.existsSync(f))
const saved = touched.map((f) => [f, fs.readFileSync(f, 'utf8')])
const cleanup = () => {
  fs.writeFileSync(CFG, original)
  for (const [file, body] of saved) fs.writeFileSync(file, body)
  // 本次新建的文件删掉，恢复成「从没连过」
  for (const f of [SELECTION, STATE, BACKUP]) if (!touched.includes(f)) fs.rmSync(f, { force: true })
}

const { files, devaRunning, safeStorageKeyFromDisk } = await import(
  `${asUrl(PLUGIN)}/lib/deva-files.mjs`
)

try {
  // —— 1. 路径指向 dev 版，不是安装版 ——
  const f = files()
  ok('数据目录是 dev 版的 ~/.deva-plus-dev', f.home === HOME, f.home)
  ok('config 指向 dev 版的 config.json', f.config === CFG, f.config)
  ok('选择文件在 dev 版目录内', f.selection === SELECTION, f.selection)

  // —— 2. dev 实例在运行（决定密钥能否立即写）——
  ok('识别到 dev 实例正在运行', (await devaRunning()) === true)

  // —— 3. 按 magpie 的真实格式写选择文件，跑真实 tick ——
  fs.writeFileSync(
    SELECTION,
    JSON.stringify(
      {
        models: [
          { id: 'deepseek-v3', name: 'deepseek-v3' },
          { id: 'qwen3:8b', name: 'qwen3:8b' }
        ],
        gateway: { url: GATEWAY, key: 'qa-gateway-key' }
      },
      null,
      2
    )
  )

  fs.rmSync(STATE, { force: true })
  fs.rmSync(BACKUP, { force: true })

  const script = `
    const { default: agent } = await import(${JSON.stringify(asUrl(PLUGIN + '/index.mjs'))})
    const sent = []
    const input = { client: { app: { log: ({ body }) => { sent.push(body); return { catch() {} } } } } }
    await agent(input)
    await new Promise((r) => setTimeout(r, 2500))
    process.exit(0)
  `
  await run(process.execPath, ['--input-type=module', '-e', script], { timeout: 30000 })

  // —— 4. 配置真的被改写了，且改成了插件会给的形态 ——
  const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'))
  const providers = cfg?.models?.providers ?? []
  const beforeActive = JSON.parse(original)?.models?.activeModelId ?? null
  const magpie = providers.find((p) => String(p.apiHost ?? '').replace(/\/+$/, '') === GATEWAY.replace(/\/+$/, ''))
  ok('配置里出现了指向网关的 provider', Boolean(magpie), JSON.stringify(providers.map((p) => p.id)))
  if (magpie) {
    const ids = (magpie.models ?? []).map((m) => m.id)
    ok('勾选的两个模型都写进去了', ids.length === 2 && ids.includes('deepseek-v3') && ids.includes('qwen3:8b'), JSON.stringify(ids))
    ok('含冒号的模型 id 没被当成非法值拒掉（qwen3:8b）', ids.includes('qwen3:8b'), JSON.stringify(ids))
    ok('provider 名字改成 magpie', magpie.name === 'magpie', String(magpie.name))
    ok('provider 已启用', magpie.enabled === true, String(magpie.enabled))
    /*
     * The model in use is the user's pick and is deliberately left alone when it
     * belongs to another provider (deva-config.mjs:syncSelection — rewriting it
     * on every tick is what used to undo their choice). Only a dangling id that
     * points at *this* provider is corrected. Asserting "it now points at magpie"
     * would demand the opposite of the intended behaviour.
     */
    if (beforeActive && !String(beforeActive).startsWith(`${magpie.id}:`)) {
      ok('用户在其他供应商上选的模型没被改掉', cfg.models.activeModelId === beforeActive, String(cfg.models.activeModelId))
    } else {
      ok('activeModelId 指向这个 provider 的模型', String(cfg.models.activeModelId ?? '').startsWith(`${magpie.id}:`), String(cfg.models.activeModelId))
    }
  }
  ok('原始配置已备份', fs.existsSync(BACKUP))
  ok('state 记录了 providerId', Boolean(JSON.parse(fs.readFileSync(STATE, 'utf8')).providerId))

  // —— 5. 密钥：dev 实例开着，必须等退出才写 ——
  const secrets = path.join(HOME, 'secrets.json')
  const store = fs.existsSync(secrets) ? JSON.parse(fs.readFileSync(secrets, 'utf8')) : {}
  ok('dev 实例开着时不写密钥（等退出）', !(magpie && Object.keys(store).includes(magpie.id)), JSON.stringify(Object.keys(store)))
  const key = await safeStorageKeyFromDisk()
  ok('能解出 dev 版的 safeStorage 密钥', Boolean(key) && key.length === 32, key ? `${key.length} bytes` : 'null')

  // —— 6. 断开：还原到原样 ——
  fs.rmSync(SELECTION, { force: true })
  await run(process.execPath, ['--input-type=module', '-e', script], { timeout: 30000 })
  const restored = JSON.parse(fs.readFileSync(CFG, 'utf8'))
  const stillThere = (restored?.models?.providers ?? []).some(
    (p) => String(p.apiHost ?? '').replace(/\/+$/, '') === GATEWAY.replace(/\/+$/, '')
  )
  // magpie 新加的 provider 被移除 / 或退回原值，两种都算还原；这里断言「不再是插件加的形态」
  ok('断开后不再保留插件加的模型', !stillThere || (restored.models.providers.find((p) => p.apiHost?.includes('3425'))?.models ?? []).length === 0, JSON.stringify(stillThere))
} finally {
  cleanup()
}

console.log(log.join('\n'))
console.log(`\n结论：${failed === 0 ? '全部通过' : failed + ' 条失败'}`)
process.exit(failed === 0 ? 0 : 1)
