#!/usr/bin/env node
/**
 * 判据：#31 手机中转地址的写入口（`phone:set-relay`，主进程 + preload）。
 *
 * ## 守什么
 *
 *  1. **写进去、读回来一致**：合法地址 → `publicState().relayUrl` 就是它；空串 → 回到官方（`''`）；
 *  2. **规范化**：末尾斜杠去掉；`?query` / `#hash` 清掉（`relayWsBase` 连接时本来就丢，
 *     留着会让「面板显示的」与「实际连的」变成两个值）；
 *  3. **非法一律抛错且不改配置**：`ftp://x` / `不是地址` / 数字 / `null`；
 *  4. **改完通道真的重建**（这是本判据的重点，光看代码不算）：
 *     - 拿到的新 `PhoneChannel` **不是**原来那个实例（旧实例里是旧 settings 的快照）；
 *     - 新实例的 `settings.relayUrl` 是新值；
 *     - 让新实例去开中转（`openRelay`），**真的传给 `startRelayClient` 的 url 是新地址**——
 *       空串时给官方地址。这一条才证明「新地址生效」，而不是「配置改了但还连旧的」。
 *
 * ## 怎么拿到「真生效」
 *
 * 打包期用 esbuild 的 `onLoad` 给 `phone.ts` 打两个**只读探针**（不改磁盘、不改被测逻辑）：
 *  - `startRelayClient` 换成记录 url 再转发的壳（并把真实现换成假 client，避免真连网络）；
 *  - `deskKey` 换成常量（隔离系统密钥库，把断言限定在「地址这一条链路」上）；
 *  - 末尾导出 `__probe = { channel: () => channel, relayCalls, openRelay }`。
 *
 * ## 反向（`--break`）
 *
 *  - `--break=nolaunch`：handler 里去掉 `await launch()` → 判据 4 全红（配置改了、通道没换）；
 *  - `--break=slash`：规范化不去末尾斜杠 → 判据 2 红。
 *
 * 用法：
 *   node .deva/qa/check-phone-relay-write.cjs
 *   node .deva/qa/check-phone-relay-write.cjs --break=nolaunch
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const WEB = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services', 'remote', 'web')
const STUB = path.join(QA, 'stub-electron.cjs')
const OUT = path.join(QA, 'dist', 'phone-relay')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-relay-'))
process.env.DEVA_HOME = path.join(ROOT, 'home')
process.env.TEST_HOME = process.env.DEVA_HOME
process.env.TEST_APPDATA = path.join(ROOT, 'app')
process.env.TEST_TMP = ROOT
for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })

/* 一条已添加、已启用的「Deva 手机版」；relayUrl 空（= 官方中转）。 */
const BOT = {
  id: 'bot_test_phone',
  platform: 'web',
  name: 'Deva 手机版',
  enabled: true,
  createdAt: 1700000000000,
  replyMode: 'final',
  scope: { kind: 'all' },
  users: [],
  bindings: {},
  settings: { relayUrl: '', port: 17800, deskId: 'desk_test', lastVia: 'relay' }
}
fs.writeFileSync(path.join(process.env.DEVA_HOME, 'config.json'), JSON.stringify({ remote: { bots: [BOT] } }, null, 2))
fs.mkdirSync(path.join(process.env.DEVA_HOME, 'data', 'chats'), { recursive: true })

/* ── 打包（带探针 / 带破坏）────────────────────────────────────────────── */
function bundle() {
  const plugin = {
    name: 'probe',
    setup(build) {
      build.onLoad({ filter: /phone\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')

        /* 探针 1：记录真正传给 startRelayClient 的 url，并换成假 client（不连网络）。 */
        src = src.replace(
          'const WEB_PORT_DEFAULT = 17800',
          `const WEB_PORT_DEFAULT = 17800
/** 测试探针：每次 openRelay 真正交给 startRelayClient 的 url。 */
const __relayCalls: string[] = []`
        )
        src = src.replace(
          /this\.relay = startRelayClient\(\{/,
          'this.relay = (startRelayClient as unknown as (o: unknown) => RelayClient) && (__relayCalls.push(url), { close() {} }) as RelayClient; void ({'
        )
        /* 探针 2：隔离系统密钥库（断言只关于「地址」这一条链路）。 */
        src = src.replace(
          /async function deskKey\(id: ChannelId\): Promise<string \| null> \{[\s\S]*?\n\}/,
          'async function deskKey(_id: ChannelId): Promise<string | null> { return "test-desk-key" }'
        )

        if (BREAK === 'nolaunch') src = src.replace('      await launch()\n', '')
        if (BREAK === 'slash') src = src.replace("const href = u.href.replace(/\\/+$/, '')", 'const href = u.href')

        /* 末尾导出探针（`channel` 是模块级 let，用 getter 取当前那个）。 */
        src += `
export const __probe = {
  channel: () => channel,
  relayCalls: () => __relayCalls.slice(),
  openRelay: () => (channel as unknown as { openRelay(): Promise<void> }).openRelay()
}
`
        return { contents: src, loader: 'ts' }
      })
    }
  }
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(
    entry,
    `export * as phone from ${JSON.stringify(path.join(WEB, 'phone.ts'))}\n` +
      `export * as stub from ${JSON.stringify(STUB)}\n`
  )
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
      plugins: [plugin],
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
    })
    .then((b) => {
      const Module = require('module')
      const m = new Module()
      m._compile(b.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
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

const diskRelay = () => {
  const c = JSON.parse(fs.readFileSync(path.join(process.env.DEVA_HOME, 'config.json'), 'utf8'))
  return c.remote.bots[0].settings.relayUrl
}

async function main() {
  const M = await bundle()
  const { phone, stub } = M
  phone.registerPhoneIpc(() => stub.__test.makeWindow('main'))
  const setRelay = stub.__test.ipcHandlers.get('phone:set-relay')
  assert('P0 phone:set-relay 已注册', typeof setRelay === 'function', typeof setRelay)
  /* 等启动那次 launch 落定，后面比实例才稳。 */
  await new Promise((r) => setTimeout(r, 50))

  /* ── 1. 初始：官方中转（空串）────────────────────────────────────────── */
  const s0 = phone.publicState()
  assert('1 初始 added / relayUrl', s0.added === true && s0.relayUrl === '', JSON.stringify({ added: s0.added, relayUrl: s0.relayUrl }))
  const ch0 = phone.__probe.channel()
  assert('1 初始就有运行中的通道', !!ch0, String(!!ch0))

  /* ── 2. 合法地址 → 写进去、读回来一致 + 通道重建 ───────────────────────── */
  const s1 = await setRelay(null, 'https://1.2.3.4/')
  assert('2 传合法地址：publicState().relayUrl 变成它（末尾斜杠去掉）', s1.relayUrl === 'https://1.2.3.4', s1.relayUrl)
  assert('2 落盘的也是规范化后的值', diskRelay() === 'https://1.2.3.4', diskRelay())

  const ch1 = phone.__probe.channel()
  assert('2 通道已重建（新实例 ≠ 旧实例）', !!ch1 && ch1 !== ch0, `same=${ch1 === ch0}`)
  assert(
    '2 新通道的 settings 快照里是新地址',
    (ch1 && ch1.settings && ch1.settings.relayUrl) === 'https://1.2.3.4',
    String(ch1 && ch1.settings && ch1.settings.relayUrl)
  )

  /* 让新通道真的去开中转：这一条才证明「新地址生效」。 */
  await phone.__probe.openRelay()
  const calls1 = phone.__probe.relayCalls()
  assert('2 openRelay 真的把新地址交给了 startRelayClient', calls1[calls1.length - 1] === 'https://1.2.3.4', JSON.stringify(calls1))

  /* ── 3. 规范化：query / hash / 端口 / 路径 ─────────────────────────────── */
  const s2 = await setRelay(null, '  https://1.2.3.4:8443/path/?a=1#frag  ')
  assert('3 去空格、清 ?query 与 #hash、保端口与路径', s2.relayUrl === 'https://1.2.3.4:8443/path', s2.relayUrl)

  /* ── 4. 非法输入：抛错且配置不变、通道不重建 ───────────────────────────── */
  const beforeBad = { url: diskRelay(), ch: phone.__probe.channel() }
  for (const [label, bad] of [
    ['ftp://x', 'ftp://x'],
    ['不是地址', '不是地址'],
    ['数字', 123],
    ['null', null]
  ]) {
    let err = null
    try {
      await setRelay(null, bad)
    } catch (e) {
      err = e
    }
    assert(`4 ${label} → 抛错（给人看的那句话）`, !!err && /中转地址无效，应形如 https:\/\/1\.2\.3\.4/.test(err.message), err ? err.message : '没有抛错')
  }
  assert('4 非法输入后配置未变', diskRelay() === beforeBad.url, `${beforeBad.url} → ${diskRelay()}`)
  assert('4 非法输入后通道未重建（还是同一个实例）', phone.__probe.channel() === beforeBad.ch)

  /* ── 5. 空串 → 回到官方中转 ───────────────────────────────────────────── */
  const s3 = await setRelay(null, '')
  assert('5 传空串 → relayUrl 变回空（官方）', s3.relayUrl === '', JSON.stringify(s3.relayUrl))
  assert('5 落盘也是空串', diskRelay() === '', JSON.stringify(diskRelay()))
  assert('5 空串也重建了通道', phone.__probe.channel() !== beforeBad.ch)
  await phone.__probe.openRelay()
  const calls2 = phone.__probe.relayCalls()
  assert(
    '5 空串时 openRelay 用的是官方地址（不是空串）',
    !!calls2[calls2.length - 1] && calls2[calls2.length - 1] !== '',
    JSON.stringify(calls2[calls2.length - 1])
  )

  /* ── 6. 同值不折腾：写同样的地址不重建通道 ─────────────────────────────── */
  await setRelay(null, 'https://relay.example.com')
  const chA = phone.__probe.channel()
  await setRelay(null, 'https://relay.example.com/')
  assert('6 写同一个地址（规范化后相同）不重建通道', phone.__probe.channel() === chA)

  /* ── 7. 静态：契约三处齐（协议字段 / IPC 通道 / preload 方法）────────────── */
  /* 断言跑在**剥掉注释的源码**上：否则注释里写一句 `setRelay: (relayUrl: string)` 就能骗过判据。 */
  const { stripComments } = require(path.join(QA, 'lib', 'strip-comments.cjs'))
  const preload = stripComments(fs.readFileSync(path.join(REPO, 'apps/desktop/src/preload/index.ts'), 'utf8'))
  const shared = stripComments(fs.readFileSync(path.join(REPO, 'apps/desktop/src/shared/phone.ts'), 'utf8'))
  assert('7 协议 PhoneState 有 relayUrl: string', /interface PhoneState \{[\s\S]*?relayUrl: string/.test(shared))
  assert(
    '7 preload 暴露 setRelay 且走 phone:set-relay',
    /setRelay: \(relayUrl: string\): Promise<PhoneState> => ipcRenderer\.invoke\('phone:set-relay', relayUrl\)/.test(preload)
  )

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  if (BREAK) {
    const effective = fail > 0
    console.log(`反向验证（--break=${BREAK}）${effective ? '成立' : '失效（破坏后仍全绿 = 假绿）'}`)
    process.exit(effective ? 0 : 1)
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})