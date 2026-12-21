import { app, ipcMain, safeStorage } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome, publishConfigChanged } from './config'

/**
 * 密钥安全存储（主进程）。
 * 用 Electron safeStorage 加密（OS 凭据体系：Win DPAPI / macOS Keychain / Linux libsecret），
 * 密文（base64）落盘 `~/.deva-plus/secrets.json`（与非敏感 config.json 同一根目录，可被 DEVA_HOME 覆盖）。
 * 即便放在点目录，也**始终保持加密、绝不明文**。
 *
 * ⚠️ 密文绑定的是**本应用**、不只是 OS 用户账户：`safeStorage` 在 Windows 上是 `v10` + AES-256-GCM，
 * 那把 AES 密钥用 DPAPI 保护后存在 `userData/Local State` 的 `os_crypt.encrypted_key` —— **每个 app 一份**
 * （macOS 同理，Keychain 项按应用隔离）。所以别的应用（含原版 Deva）的密文复制过来必然解不开，
 * 跨应用导入必须先解密再重加密（见 `services/secret-rekey.ts`）。
 * **明文永不出主进程**——不提供 get 给渲染层，解密只在主进程内被 provider 调用时发生。
 * 详见 docs/architecture/security.md。
 */

// providerId -> base64(密文)
let store: Record<string, string> = {}
let filePath = ''
let loaded = false

/**
 * 通知「密钥库变了」。
 *
 * 复用 `config:changed` 这条主进程→渲染层通道，`keys` 带**伪键 `'secrets'`**（不是 config.json 的键）：
 * 渲染层的 models store 据此重读 `secrets:list`，把「未配置密钥」角标立刻刷掉——原先没有密钥变更事件，
 * 渲染层只在窗口 focus 时才重读，手机端（或导入 / magpie）改了密钥电脑要切一下窗口才看见。
 * 手机端 plus_models 的下发（`remote/web/models.ts`）也订阅同一条事件重算 `hasKey`。
 */
function publishSecretsChanged(): void {
  publishConfigChanged({ keys: ['secrets'], source: 'external' })
}

/** 首次载入的结果（照搬 config.ts 的 ConfigLoadKind 那套）。 */
export type SecretsLoadKind = 'ok' | 'absent' | 'corrupt'
let loadKind: SecretsLoadKind = 'ok'

/** 从旧位置 userData/secrets.json 一次性迁移（密文原样搬运，加密不受路径影响）。 */
async function migrateLegacy(): Promise<void> {
  try {
    const legacy = join(app.getPath('userData'), 'secrets.json')
    const raw = await fs.readFile(legacy, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
      store = parsed as Record<string, string>
      await persist() // 写到新位置 ~/.deva-plus/secrets.json（旧文件保留，作兜底，不删）
      loadKind = 'ok'
      return
    }
    // 旧文件存在但内容为空对象：确实是「没有密钥」
    loadKind = 'absent'
  } catch (e) {
    /*
     * 旧位置也没有 → 真的没配过（absent）。
     * 旧文件在但解析不了 → **不知道里面有什么**（corrupt），不能当成空库。
     */
    loadKind = (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'corrupt'
  }
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return
  filePath = join(getDevaHome(), 'secrets.json')
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      store = parsed as Record<string, string>
      loadKind = 'ok'
    } else {
      // 解析成非对象（字符串 / 数字 / null）：内容不合约定，等同坏文件
      loadKind = 'corrupt'
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      // 新位置不存在：尝试从旧 userData 位置迁移一次
      await migrateLegacy()
    } else {
      /*
       * 文件在但读不出来（半截写入的 JSON 语法错、EACCES、EBUSY）→ **不知道里面有什么**。
       * 以前这里一律 `store = {}`，于是用户看到「我的密钥怎么全没了」——而实际上该去修 secrets.json。
       * 这条不能当成空库（A42，与 config.ts 的 P1-3 同形）。
       */
      loadKind = 'corrupt'
    }
  }
  loaded = true
}

/*
 * 这里原先还有一对 `getSecretsLoadKind()`（同步）/ `readSecretsLoadKind()`（异步）用来暴露 `loadKind`，
 * 已经删除：**两者都没有生产调用点**。
 *
 * 为什么不留着：同步版首次载入前只能返回 `'ok'`，谁在「载入还没发生」的那一刻用它，就会误判成
 * 「密钥库没问题」——这正是本轮要消灭的那类静默。留一个只能被用错的接口，不如不留。
 *
 * 需要区分「真没配过」与「库读不出来」的地方，一律用 `readSecret()` 的返回值：
 * 它先 `await ensureLoaded()`，坏库时明确回 `store-unreadable`，`absent` 只在真的没有该 key 时出现。
 */

async function persist(): Promise<void> {
  // 原子写（同步）：写到一半崩溃不会留下半截 JSON——那样下次载入解析失败即视为空库，全部密钥丢失。
  // 同步写还免得两次并发的 persist 同时写同一个临时文件。
  writeFileAtomic(filePath, JSON.stringify(store, null, 2))
}

/**
 * 取解密后的密钥，**三态**返回。
 *
 * ## 为什么不能再用 `string | null`
 *
 * 以前 `catch { return null }`，于是三种完全不同的情况同形：
 *  1. 没配过（`store` 里没有这个 key）；
 *  2. 这台机器没有可用加密（Linux 缺 libsecret）；
 *  3. **有密文但解不开**（换了 OS 账户 / 换机 / DPAPI 凭据损坏）。
 *
 * 第 3 种是本次导入最可能踩到的：密文从原版搬过来了，但 `decryptString` 抛错。返回 null 会让界面
 * 显示「没配过密钥」，用户去重填一遍——而实际是解不开，重填能解决，但他永远不知道原因；更糟的是
 * 请求侧会拿空串去请求，得到的 `401` 被归成「密钥错误」而不是「本地解不开」。
 *
 * 四态：
 *  - `absent`：真没配过。调用方按「无密钥」处理（本地 Ollama 这类可无钥的服务照常继续）；
 *  - `ok`：取到了明文；
 *  - `unreadable`：**有密文但解不出来**，或本机压根没有加密能力。调用方必须**明确报错**，不能静默用空值；
 *  - `store-unreadable`：**整份密钥库读不出来**（文件内容坏 / 读不出），所以「不知道这个 key 有没有」。
 *
 * 为什么第 4 态不能折进 `absent`（A42）：`secrets.json` 内容坏时 `store` 是空的，`store[key]` 自然取不到，
 * 但那跟「用户没配过」是两件事——前者要修文件 / 重填全部密钥，后者只要填这一次。折进 `absent` 的后果是
 * 全部服务商一起判 `nokey`、全库会话红标 + 体检拒绝发送，用户看到「我密钥怎么全没了」。
 *
 * 绝不经 IPC 返回渲染层（明文不出主进程这一条不变）；渲染层要看「配没配」用 `hasSecret`。
 */
export type SecretRead =
  | { kind: 'absent' }
  | { kind: 'ok'; value: string }
  /** `reason` 是给人看的原因，`code` 供调用方分类（`no-encryption` 可指引装 libsecret，`decrypt-failed` 指引重填）。 */
  | { kind: 'unreadable'; code: 'no-encryption' | 'decrypt-failed'; reason: string }
  | { kind: 'store-unreadable'; reason: string }

/**
 * @param key 键约定：provider 用 providerId；MCP 用 `mcp:<serverId>:<field>`；remote 用 `remote:<botId>:<field>`。
 */
export async function readSecret(key: string): Promise<SecretRead> {
  await ensureLoaded()
  /*
   * 整份库读不出来：**不知道**这个 key 有没有，绝不能报 `absent`（那会说成「没配过」）。
   * 放在查 `store[key]` 之前：此时 store 是空的，先查只会得到 absent。
   */
  if (loadKind === 'corrupt') {
    return {
      kind: 'store-unreadable',
      reason: '密钥库文件读不出来（内容损坏或被占用），无法判断密钥是否存在，需要检查 secrets.json 或重新填写'
    }
  }
  const enc = store[key]
  // 没这个 key 才是「没配过」。注意 `!enc` 与「配了空值」区分：空值在 setSecret 里已被当作删除。
  if (!enc) return { kind: 'absent' }
  if (!safeStorage.isEncryptionAvailable()) {
    return {
      kind: 'unreadable',
      code: 'no-encryption',
      reason: '本机没有可用的加密存储（Linux 需 libsecret / gnome-keyring），已保存的密文无法解密'
    }
  }
  try {
    return { kind: 'ok', value: safeStorage.decryptString(Buffer.from(enc, 'base64')) }
  } catch (e) {
    /*
     * 解不开最典型的原因是**换了 OS 用户账户 / 换了机器**：DPAPI 密文绑定账户。
     * 这条必须让用户看到「是解不开，不是没配」——两者的处置不同（重填 vs 什么都不用做）。
     */
    return {
      kind: 'unreadable',
      code: 'decrypt-failed',
      reason: `密钥密文解不开（多半是换了 Windows 账户或换了机器），需要重新填写：${(e as Error)?.message ?? e}`
    }
  }
}

/*
 * ⚠️ 这里原先有一个 `getSecret(): Promise<string | null>` 兼容层（把 `unreadable` 折成 `null`）。
 * 本轮把所有调用点都迁到 `readSecret` 之后它已无调用者，随即删除——留着它，下一个人会顺手用回那个
 * 「解不开 = 没配过」的版本，而这正是这次要消灭的静默。凡是要密钥，一律 `readSecret` 并显式处理三态。
 */

/**
 * 主进程内部使用：写入 / 更新密钥（空串视为删除）。加密不可用时拒绝写入（绝不静默存明文）。
 * 供 secrets:set IPC 与 MCP 连接层（mcp:<id>:<field>）共用。
 */
export async function setSecret(
  key: string,
  value: string
): Promise<{ ok: boolean; available: boolean }> {
  await ensureLoaded()
  const available = safeStorage.isEncryptionAvailable()
  /*
   * 库内容坏掉时**拒绝写入**。
   *
   * 不拒的后果是数据丢失级：此刻 `store` 是空的（解析失败没装进来），写一条新密钥再 `persist()`
   * 就整份覆盖——用户原本那十几个服务商的密钥一条不剩，而返回值还是 `ok:true`，界面显示「已保存」。
   * 实测确认过：损坏的 `{bad json` 在 `setSecret('newkey','v')` 之后变成 `{"newkey":"..."}`，
   * 其它键全没了。
   *
   * `readSecret` 早就把 `corrupt` 放在查 `store[key]` 之前（见 :137 的注释），这里是同一层保护的
   * 写侧对应物。修好 `secrets.json` 之后自然恢复——不需要为它开一条「先备份再覆盖」的通道：
   * 用户此刻要做的是去修那个文件，而不是让应用替他猜里面原本有什么。
   */
  if (loadKind === 'corrupt') return { ok: false, available }
  if (!value) {
    delete store[key]
    await persist()
    publishSecretsChanged()
    return { ok: true, available }
  }
  if (!available) return { ok: false, available }
  store[key] = safeStorage.encryptString(value).toString('base64')
  await persist()
  publishSecretsChanged()
  return { ok: true, available }
}

/** 是否已配置某密钥（布尔，不回显明文）。 */
export async function hasSecret(key: string): Promise<boolean> {
  await ensureLoaded()
  return Boolean(store[key])
}

/**
 * 备份还原专用：**整体替换**密钥库（值是已加密的 base64 密文）。
 *
 * 为什么必须整份替换，而不是逐条 `setSecret`：
 *  - 逐条写会**留下目标上原有的、包里没有的键**。还原的语义是「回到导出那一刻」，
 *    那些多出来的键属于另一个环境（甚至是导出后新配的服务商），混进来会让状态既不是旧也不是新。
 *  - 逐条写没法表达「包里某条密钥在本环境解不开、应当原样保留密文」这种情况 ——
 *    那种条目的值本身就是有效密文，只是不属于本机，整份替换正好能原样带过去。
 *
 * `loadKind === 'corrupt'` 时**拒绝**：与 `setSecret` 同一层保护。此刻 `store` 是空的，
 * 覆盖会把那份可能还能救的文件彻底毁掉（见 setSecret 的注释里那次实测）。
 *
 * 内存态与磁盘必须同时更新：绕过 `store` 直接写盘的话，本进程后续 `readSecret` 仍读旧内存，
 * 「还原了但要重启才生效」正是这条路径最容易留下的坑。
 */
export async function replaceAllSecrets(next: Record<string, string>): Promise<{ ok: boolean; reason?: string }> {
  await ensureLoaded()
  if (loadKind === 'corrupt') {
    return { ok: false, reason: '密钥库文件当前读不出来（内容损坏或被占用），为免覆盖掉还能救的内容，拒绝写入' }
  }
  store = { ...next }
  try {
    await persist()
  } catch (e) {
    return { ok: false, reason: `密钥库写盘失败：${(e as Error)?.message ?? e}` }
  }
  publishSecretsChanged()
  return { ok: true }
}

/**
 * 备份还原专用：把内存态**清空重来**，让下一次读写以磁盘现状为准。
 *
 * ## 为什么必须有
 *
 * `ensureLoaded()` 是「本进程只读一次盘」的守卫。而还原流程会把整个 home 换掉：
 *  - 还原前：`store` 装着旧机器的密钥、`filePath` 指向旧路径、`loadKind` 可能是 `corrupt`
 *    （旧库读不出来时）或 `ok`；
 *  - 还原后：磁盘上是新写的内容，但内存里仍是上面那份。
 *
 * 结果就是 `replaceAllSecrets` 拿 `loadKind === 'corrupt'` 直接**拒绝写入**，密钥一条都还原不了 ——
 * 而这是一个荒谬的死锁：用户正是因为旧库坏了才来还原的，却被"保护旧库"的逻辑挡住。
 * 更普遍的情况是内存里的旧 `store` 继续被读取，还原后界面显示的仍是旧机器的密钥。
 *
 * 还原会整目录替换，旧库**本来就不再需要保护**了，所以这里显式放开守卫是正确语义，
 * 不是绕过校验。
 */
export function resetForRestore(): void {
  store = {}
  filePath = ''
  loaded = false
  loadKind = 'ok'
}


/**
 * 导入专用：**原样写入一段已有密文**（base64），不加密也不解密。
 *
 * 为什么要这个入口：某些调用方手里只有密文、拿不到也不该拿到明文（例如备份迁移里搬同一应用自己的库）。
 * 注意**不能拿它做跨应用导入**：`safeStorage` 的密钥按应用隔离，别的应用的密文在这里解不开
 * （见文件头）。跨应用必须走 `services/secret-rekey.ts` 的「解密 → 重加密」。
 * 而直接往 secrets.json 写文件是错的——`store` 是进程内缓存，`ensureLoaded` 只在首次载入，
 * 绕开它写盘会让本进程继续用旧内存态，导入的密钥「导了但用不上」，要重启才生效。
 *
 * 加密不可用时拒绝（与 setSecret 同口径：绝不静默存明文）；已有同 key 不覆盖（调用方先 hasSecret 判断）。
 *
 * **四种失败各有原因，必须分开报**：以前统一返回 boolean，调用方（导入器）只能把它们一起算成「跳过」——
 * 于是**写盘失败穿上「已存在」的衣服**，界面「跳过 N」把真失败盖住。这与记忆那条是同一个病：返回值粒度不足。
 */
export type ImportSecretResult =
  /** 已写入目标 secrets.json */
  | { ok: true }
  /** 目标已有同名 key：保留本地的，属于正常跳过 */
  | { ok: false; code: 'exists' }
  /** key / 密文为空：源数据有问题，跳过 */
  | { ok: false; code: 'invalid' }
  /** 系统未提供加密（无 DPAPI / keychain）：不能存明文，只能跳过 */
  | { ok: false; code: 'no-encryption' }
  /** 目标密钥库文件本身读不出来：此刻写进去会把整份库覆盖掉，所以拒绝 */
  | { ok: false; code: 'store-unreadable' }
  /** 内存里写进去了但没落盘：这是**真失败**，重启后密钥就没了 */
  | { ok: false; code: 'write-failed' }

export async function importEncryptedSecret(
  key: string,
  cipherTextBase64: string
): Promise<ImportSecretResult> {
  await ensureLoaded()
  /*
   * `trim()` 而不是裸 `!cipherTextBase64`：纯空白 `"   "` 是非空字符串，以前会被当成密文写进 store，
   * 重启后解密失败、请求拿到空值 401，而界面显示「已配置」。导入器入口已挡一次，这里是**第二层**——
   * 这个函数是公开 API，将来别的调用方（批量导入、迁移工具）不该靠调用方自觉。
   */
  if (!key.trim() || !cipherTextBase64.trim()) return { ok: false, code: 'invalid' }
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, code: 'no-encryption' }
  // 库坏时拒绝：同 `setSecret` 的理由——此刻 store 为空，写进去再 persist 会把整份库覆盖掉。
  if (loadKind === 'corrupt') return { ok: false, code: 'store-unreadable' }
  if (key in store) return { ok: false, code: 'exists' }
  store[key] = cipherTextBase64
  try {
    await persist()
  } catch (e) {
    // 落盘失败：把内存态退回原状再报错，否则本次进程内 getSecret 能取到、重启后消失（最难查的一种）。
    delete store[key]
    console.warn('[secrets] 导入的密钥写盘失败：', (e as Error)?.message ?? e)
    return { ok: false, code: 'write-failed' }
  }
  return { ok: true }
}

/** 删除某密钥（幂等）。库坏时不动盘：此刻 store 是空的，`persist()` 会用空库覆盖掉那份可能还能救的文件。 */
export async function deleteSecret(key: string): Promise<void> {
  await ensureLoaded()
  if (loadKind === 'corrupt') return
  if (key in store) {
    delete store[key]
    await persist()
    publishSecretsChanged()
  }
}

/** 删除某前缀下的所有密钥（如删除 MCP 服务时清 `mcp:<id>:` 全部字段）。库坏时不动盘，理由同上。 */
export async function deleteSecretsByPrefix(prefix: string): Promise<void> {
  await ensureLoaded()
  if (loadKind === 'corrupt') return
  let changed = false
  for (const k of Object.keys(store)) {
    if (k.startsWith(prefix)) {
      delete store[k]
      changed = true
    }
  }
  if (changed) {
    await persist()
    publishSecretsChanged()
  }
}

export function registerSecretsIpc(): void {
  // 写入 / 更新密钥；空串视为删除。加密不可用时拒绝写入（绝不静默存明文）。
  // 直接转发给服务层的 `setSecret`（原先这里复制了一份同样的守卫与加密逻辑，两处容易改一处漏一处）。
  ipcMain.handle(
    'secrets:set',
    async (_e, providerId: string, key: string): Promise<{ ok: boolean; available: boolean }> => setSecret(providerId, key)
  )

  // 是否已配置密钥（布尔，不回显明文）
  ipcMain.handle('secrets:has', async (_e, providerId: string): Promise<boolean> => {
    await ensureLoaded()
    return Boolean(store[providerId])
  })

  ipcMain.handle('secrets:delete', async (_e, providerId: string): Promise<{ ok: true }> => {
    // 同 `setSecret`：转发服务层（库坏时不动盘、删了才发变更通知，都在 `deleteSecret` 里）
    await deleteSecret(providerId)
    return { ok: true }
  })

  // 已配置密钥的 providerId 列表
  ipcMain.handle('secrets:list', async (): Promise<string[]> => {
    await ensureLoaded()
    return Object.keys(store)
  })

  // 当前环境是否支持加密（用于 UI 降级提示）
  ipcMain.handle('secrets:available', (): boolean => safeStorage.isEncryptionAvailable())
}
