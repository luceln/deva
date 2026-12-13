/**
 * 配置热更新（magpie 等插件改写 config.json 后不重启即生效）。
 *
 * 跑法：`node .deva/qa/driver.cjs cfgwatch`
 * 每个步骤独立子进程（`config` / `lastWritten` 都是模块级状态，同进程换目录会读到上一段的结论）。
 *
 * 为什么要这组判据：这条链路有三处「删掉它照样全绿」的静默失效，既有判据一条都咬不住——
 *  1. 监听文件而非目录 → 原子写的 rename 让句柄指向旧 inode，改了永不触发；
 *  2. 不比对内容 → 自己写盘也触发事件，转成「广播 → 回写 → 再触发」的自激循环；
 *  3. 接管后不同步 `lastWritten` → 用户下一次在设置里改模型被判「外部改过」而静默丢弃。
 */
import * as fs from 'fs'
import * as path from 'path'

type Eq = (name: string, actual: unknown, expected: unknown) => unknown

const home = () => process.env.DEVA_HOME!
const cfgFile = () => path.join(home(), 'config.json')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 往磁盘写一份完整配置（模拟插件：整份 JSON 覆盖）。 */
const writeDisk = (cfg: Record<string, unknown>): void => {
  fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2))
}

const provider = (id: string, models: string[]) => ({
  id,
  name: id,
  kind: 'custom',
  purpose: 'llm',
  adapter: 'openai',
  apiHost: 'http://127.0.0.1:3425/v1',
  enabled: true,
  models: models.map((m) => ({ id: m, name: m, enabled: true }))
})

/** 等一个条件成立，最多 timeoutMs。事件是异步的，不能写完立刻断言。 */
async function until(fn: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await sleep(50)
  }
  return false
}

export async function configWatch(eq: Eq): Promise<void> {
  const step = process.env.CFW_STEP ?? ''
  const cfg = await import('../../apps/desktop/src/main/services/config')
  const watchMod = await import('../../apps/desktop/src/main/services/config-watch')

  fs.mkdirSync(home(), { recursive: true })

  if (step === 'external') {
    // 基线：启动时只有 A 模型。
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    eq('external: 启动读到的模型数', providerModels(cfg, 'magpie'), 1)

    const events: Array<{ keys: string[]; source: string }> = []
    cfg.onConfigChanged((p) => events.push({ keys: p.keys, source: p.source }))
    watchMod.startConfigWatcher()

    // 外部改写：加一个模型（magpie 的实际行为）。
    writeDisk({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' }
    })

    const applied = await until(() => providerModels(cfg, 'magpie') === 2)
    eq('external: 不重启即读到新模型', applied, true)
    eq('external: 主进程内存里拿到 2 个', providerModels(cfg, 'magpie'), 2)
    eq('external: 广播了 models', events.some((e) => e.keys.includes('models')), true)
    eq('external: 广播来源标为 external', events.find((e) => e.keys.includes('models'))?.source, 'external')
  }

  if (step === 'noloop') {
    /*
     * 自激回归：本进程写盘 → 文件事件 → 重读发现内容没变 → 不广播。
     * 若实现不比对内容，这里会看到一批「写入触发自己」的广播，而渲染层收到就会回写，形成循环。
     */
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    cfg.getConfig() // 建立载入基线
    const events: string[][] = []
    cfg.onConfigChanged((p) => events.push(p.keys))
    watchMod.startConfigWatcher()
    await sleep(400) // 让监听就绪

    const written = cfg.setConfig({ theme: 'dark' })
    eq('noloop: 本进程写入成功', written, true)
    await sleep(1500)
    eq('noloop: 自己写盘不产生广播', events.length, 0)
    // 反向：外部改动仍然要广播，证明「不广播」不是因为整条链路死了。
    const before = events.length
    writeDisk({ ...(JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) as object), theme: 'light' } as Record<string, unknown>)
    const got = await until(() => events.length > before)
    eq('noloop: 外部改动仍会广播（反向验证）', got, true)
  }

  if (step === 'baseline') {
    /*
     * 关键回归：外部改动被接管后，用户在设置里改 models 必须还能写进去。
     * 不同步 `lastWritten` 时，这次写入会以 config-changed-externally 整次取消、且界面只有 console.warn。
     */
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    cfg.setConfig({ models: cfg.getConfig().models }) // 先成功写一次，建立 lastWritten 基线
    watchMod.startConfigWatcher()
    await sleep(400)

    // 外部追加模型（模拟插件）
    writeDisk({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' }
    })
    eq('baseline: 外部改动已被接管', await until(() => providerModels(cfg, 'magpie') === 2), true)

    // 用户随后在设置里改（渲染层整段回写的形式）
    const r = cfg.setConfigDetailed({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:b-model' }
    })
    eq('baseline: 接管后用户写入仍成功', r.ok, true)
    eq('baseline: 失败原因', r.ok ? null : r.code, null)
    const disk = JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) as {
      models?: { activeModelId?: string; providers?: Array<{ models?: unknown[] }> }
    }
    eq('baseline: 用户选择已落盘', disk.models?.activeModelId, 'magpie:b-model')
    eq('baseline: 插件写的模型没被抹掉', disk.models?.providers?.[0]?.models?.length, 2)
  }

  if (step === 'missing') {
    /*
     * 瞬时的「文件不在了」（原子写 rename 的窗口）不能清空内存。
     * 清空的后果不是「少一个模型」，而是全库会话被判 missing、体检拒绝所有发送。
     */
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    eq('missing: 基线模型数', providerModels(cfg, 'magpie'), 1)
    watchMod.startConfigWatcher()
    await sleep(400)

    fs.rmSync(cfgFile(), { force: true })
    await sleep(1200)
    eq('missing: 瞬态缺失不清空内存', providerModels(cfg, 'magpie'), 1)
    eq('missing: 载入态没被改成 absent', cfg.getConfigLoadKind(), 'ok')
  }

  if (step === 'corrupt') {
    // 外部写坏了：保留上一份可用配置，不能把内存换成 {}。
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    cfg.getConfig()
    watchMod.startConfigWatcher()
    await sleep(400)

    fs.writeFileSync(cfgFile(), '{"models":{断')
    await sleep(1200)
    eq('corrupt: 坏文件不清空内存', providerModels(cfg, 'magpie'), 1)

    // 反向：修好之后必须能接管（否则「保留」变成永久冻结）。
    writeDisk({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' }
    })
    eq('corrupt: 修好后能接管', await until(() => providerModels(cfg, 'magpie') === 2), true)
  }

  if (step === 'replace') {
    /*
     * 原子写的两种形态都要接住：
     *  a. tmp + rename 覆盖（`writeFileAtomic` 的实际写法）；
     *  b. 删掉再新建（备份还原会整目录替换，inode 是新的）。
     *
     * ⚠️ 在 Windows 上 `fs.watch(文件)` 对 (a) 仍会收到事件（实测），所以**单独看 (a) 咬不住
     * 「必须监听目录」**；(b) 才会让旧句柄彻底失效。两条一起断言，实现退化成监听文件时 (b) 必红。
     */
    writeDisk({ models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' } })
    cfg.getConfig()
    watchMod.startConfigWatcher()
    await sleep(400)

    const tmp = path.join(home(), 'config.json.tmp')
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        { models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' } },
        null,
        2
      )
    )
    fs.renameSync(tmp, cfgFile())
    eq('replace: tmp+rename 后能收到', await until(() => providerModels(cfg, 'magpie') === 2), true)

    // 删掉再新建：inode 变化，监听文件本身时句柄指向已删除的那份。
    fs.rmSync(cfgFile(), { force: true })
    await sleep(500)
    writeDisk({
      models: { providers: [provider('magpie', ['a-model', 'b-model', 'c-model'])], activeModelId: 'magpie:a-model' }
    })
    eq('replace: 删后重建仍能收到', await until(() => providerModels(cfg, 'magpie') === 3), true)
  }
  if (step === 'absorbed') {
    /*
     * 外部改动撞上「本进程恰好也在写」的时序 —— 这正是 magpie 写模型时 DevaPlus 的真实处境：
     * 勾完模型那一刻，界面里任何一次 `config:set`（改主题、切会话把最近使用模型记账）都会先走
     * `rereadForWrite()`，把磁盘内容接管进内存。接管之后内存已等于磁盘，`config-watch` 收到文件事件
     * 时 `changedKeys` 为空、不再广播 —— 旧实现到此为止，渲染层永远收不到这次变化（用户看到的正是
     * 「magpie 里勾完模型，当前会话没动静，切个会话回来才刷新」）。
     *
     * 两条断言分别咬住两个修复点：
     *  a. 接管后补发广播（否则这次 models 变动没有任何人报）；
     *  b. 接管时同步 `lastWritten` 基线（否则渲染层随后回写 models 会被判「被外部改过」而整次取消）。
     */
    writeDisk({
      models: { providers: [provider('magpie', ['a-model'])], activeModelId: 'magpie:a-model' },
      theme: 'light'
    })
    cfg.getConfig()
    // 先成功写一次：建立 theme / models 的 lastWritten 基线，才有「本进程写过这些键」的前提。
    eq('absorbed: 建立基线', cfg.setConfig({ theme: 'light', models: cfg.getConfig().models }), true)

    const seenEvents: Array<{ keys: string[]; source: string }> = []
    cfg.onConfigChanged((p) => seenEvents.push({ keys: p.keys, source: p.source }))
    watchMod.startConfigWatcher()
    await sleep(400)
    eq('absorbed: 监听就绪前没有广播', seenEvents.length, 0)

    // 时序：插件写盘（加一个模型）→ 不等 300ms 防抖，本进程立刻写一个不相干的键。
    // 这一下 `setConfig` 里的 rereadForWrite 就会把磁盘那份静默接管进内存。
    writeDisk({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' },
      theme: 'light'
    })
    eq('absorbed: 不相干的写入本身成功', cfg.setConfig({ theme: 'dark' }), true)
    eq('absorbed: 接管后内存里已有插件加的模型', providerModels(cfg, 'magpie'), 2)

    const got = await until(() => seenEvents.some((e) => e.keys.includes('models')))
    eq('absorbed(a): 被接管的外部改动仍然广播了 models', got, true)
    eq('absorbed(a): 广播来源标为 external', seenEvents.find((e) => e.keys.includes('models'))?.source, 'external')

    // 落盘内容不能丢插件加的模型（接管是「以磁盘为基准」写的）。
    const onDisk = JSON.parse(fs.readFileSync(cfgFile(), 'utf8')) as {
      models?: { providers?: Array<{ id?: string; models?: unknown[] }> }
      theme?: string
    }
    eq('absorbed: 磁盘上插件加的模型还在', onDisk.models?.providers?.[0]?.models?.length, 2)
    eq('absorbed: 本次 patch 的 theme 也落盘了', onDisk.theme, 'dark')

    // b. 基线已对齐：渲染层式的 models 回写不能再被判「被外部改过」。
    const echo = cfg.setConfigDetailed({
      models: { providers: [provider('magpie', ['a-model', 'b-model'])], activeModelId: 'magpie:a-model' }
    })
    eq('absorbed(b): 接管后回写 models 不被判外部改动', echo.ok, true)
    eq('absorbed(b): 失败原因', echo.ok ? null : echo.code, null)

    // 防自激：广播不能卷成「广播 → 回写 → 写盘 → 广播」，等一轮防抖再看有没有新增。
    const settled = seenEvents.length
    await sleep(1200)
    eq('absorbed: 之后没有重复广播（不自激）', seenEvents.length, settled)
  }
}

/** 从主进程内存态里数某个 provider 的模型数（读的就是发送链路真正用的那份）。 */
function providerModels(
  cfg: { getConfig: () => Record<string, unknown> },
  pid: string
): number {
  const models = cfg.getConfig().models as { providers?: Array<{ id?: string; models?: unknown[] }> } | undefined
  const found = models?.providers?.find((p) => p?.id === pid)
  return Array.isArray(found?.models) ? found!.models!.length : -1
}
