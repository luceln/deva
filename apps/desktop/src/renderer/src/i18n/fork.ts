/**
 * 二开独有词条。
 *
 * 为什么单独一块：这些词条（设置 › 导入 `settings.import`、设置 › 工作区 `cf.wt`）只存在于 DevaPlus，
 * 上游没有对应位置，留在 `messages.ts` 里每次合并上游都要在同一个大文件里解冲突。搬出来之后，
 * 上游改动不会再撞到它们。
 *
 * 注入方式：`messages.ts` 在 zhCN / en 定义完后把这两棵子树**深合并**进去——注意 `settings.import`
 * 是 `settings` 的子键，浅合并会把整个 `settings` 替换掉，连带丢光其中其它词条。
 * 因此这里的对象必须保持原有的层级路径（`{ settings: {...}, cf: {...} }`），注入方按层合并。
 *
 * 新增词条：直接加到对应子树里；`MessageTree` 是索引签名，漏 key 编译器不会报，
 * 所以文案完整性靠 `.deva/qa/check-i18n-keys.cjs`（逐 key 比集合与值）把关。
 */
import type { MessageTree } from './messages'

export const forkZhCN = {
  /* #139 内置浏览器的设备预设入口（按钮上的悬停提示；档名本身来自 shared/device-presets.ts，两端共用）。 */
  browser: {
    devicePreset: '设备预设'
  },
  settings: {
    /* 原版「通用」那几行的悬浮提示（`title` 属性）：原版行上没有说明，二开补上，写法照原版风格（短句、无句号）。 */
    languageHint: '界面显示语言，切换后立即生效',
    themeHint: '界面配色，可跟随系统',
    chatFontSizeHint: '对话正文的字号',
    closeToTrayHint: '关闭窗口后留在系统托盘，不退出应用',
    /* #213 提示词扩展：两个规范注入开关（`promptExtras` 段，缺省 false）。规范正文在主进程。 */
    promptExtras: {
      methodGranularity: '拆方法',
      methodGranularityHint: '每轮带上拆方法规范：函数多长算长（按语言给信号）、按业务动作拆、拆完证明行为没变',
      observabilityTracing: '可观测性',
      observabilityTracingHint: '每轮带上可观测性规范：先看项目现有 trace / 日志基建，再按 traceId 反查调用链或做最小埋点',
      saveFailed: '无法保存这个开关，配置未写入磁盘'
    },
    /* 更新相关三处悬浮提示：「关于」页的检查更新按钮、「更新」页的两行设置。 */
    update: {
      checkHint: '手动检查是否有新版本',
      acceptPreviewHint: '开启后检查更新会包含预览版（Windows 安装版走应用内增量更新）',
      mirrorUrlHint: '留空直连 GitHub；填写后优先走镜像，失败回退 GitHub'
    },
    /* #144 联网调研（knowledge.network）设置分区。
       阈值/缺省：开 / 每轮 3 / 每小时 30 / 24 小时，与主进程一致。 */
    knowledgeNetwork: {
      /* 行内不写解释文字：下面这些 `*Hint` / `desc` 都挂在 `title`（原生悬浮提示）上，见 KnowledgeNetwork.tsx。 */
      desc: '本地资料不足时允许模型提议联网，提议经确认卡同意后才联网',
      enabled: '允许联网调研',
      enabledHint: '关闭后不再提议联网，回答限于本地资料',
      perTurnTasks: '每轮最多联网任务数',
      perTurnTasksHint: '每轮最多同时调研的问题数，1 至 5',
      hourlyCap: '每小时上限',
      hourlyCapHint: '每小时联网调研次数上限，超出后不再提议',
      cacheTtl: '缓存有效期（小时）',
      cacheTtlHint: '调研结果的缓存时长，期间同一问题不重复联网'
    },
    import: {
      desc: '从原版 Deva 导入对话、服务商、角色、记忆与技能；只补缺失项，可重复执行',
      unavailable: '当前版本还没接通导入通道，请重启应用后再试。',
      source: '原版数据目录',
      sourceHint: '只读，不修改原版文件',
      probing: '正在检查…',
      overview: '原版数据',
      overviewHint: '含应用自带的服务商与角色，实际只导入你新增的部分',
      gateRunning: '原版 Deva 正在运行，请先退出它再导入。',
      gateNoSource: '没有找到原版 Deva 的数据目录，可能还没用过原版。',
      recheck: '重新检查',
      reprobe: '刷新状态',
      run: '开始导入',
      runAgain: '再次导入',
      running: '正在导入…',
      runFailed: '导入没能开始：',
      stepHint: '复制期间请勿退出应用；已复制的部分下次会直接跳过。',
      done: '导入完成',
      doneWithFailures: '导入完成，但有 {n} 条失败',
      noop: '无新增，跳过 {n} 个（之前已经导入过了）',
      countCopied: '新增 {n}',
      countSkipped: '跳过 {n}',
      countFailed: '失败 {n}',
      showDetail: '明细',
      hideDetail: '收起',
      moreDetail: '…还有 {n} 条，已省略',
      failures: '失败条目',
      failureCount: '{n} 条',
      failureCountCapped: '共 {total} 条，显示前 {shown} 条',
      failureExpand: '展开看全部 {n} 条',
      failureCollapse: '收起，只看前几条',
      failureHint: '这些条目没有被写入。记忆类失败通常是总量或条数已达上限，删掉几条不再需要的记忆后重新导入即可补齐。',
      reason: {
        /*
         * 改写口径（2026-11-27，按原版 23 条失败文案的实测分布定）：
         * - 每条 ≤40 字、一句话一件事；32 条实测中位 29 字（改写前 34，原版 21）
         * - **不重复对象列**：界面是三列「步骤 · 对象 · 原因」，哪个文件由对象列说，
         *   原因列再写文件名就是同一件事说两遍（这也是老 `sourceSecretsCorrupt` 的病）
         * - **给用户能做的动作**，并说清在哪做；确实没有可做动作时只陈述事实
         * - **禁无条件的「请稍后重试」**：原版 22 条里 0 次。要说重试就说清等什么
         * - **原因列要独立成句**：对象列对无具体对象的失败显示 `—`，
         *   所以首句必须自带主语（「密钥文件无法读取」），不能裸起谓语
         * - **失败谓语统一用「无法 + 动词」**：不用「解析」这类实现词，
         *   也不用「……不了 / 读不出来」这类口语。原版正例见
         *   `messages.ts:213` `importErrGeneric`「无法读取该文件…」
         *   （实测：48 条 min 10 / 中位 24 / max 38，import 32 条中位 29）
         */
        budget: '记忆总量已达上限，删掉几条旧记忆再导入',
        full: '记忆条数已达上限，删掉几条旧记忆再导入',
        tooLong: '单条记忆超过长度上限，精简后再导入',
        missingRoot: '这个项目没有记录路径，无法确定归属，已跳过',
        importedProviderMissing: '配置里找不到刚导入的服务商，重新导入一次就能补上',
        configWriteFailed: '配置没能写入（权限或磁盘已满）',
        // 目标 config.json 在但读不出来（半截 JSON / 被占用）。此刻写回等于用空配置覆盖用户的原有配置。
        targetConfigUnreadable: '本应用的配置无法读取，为免覆盖原有配置，服务商一个都没导入',
        linkFailed: '没能建立链接（权限不足）',
        // 写目标失败（mkdir / 复制 / 建链接）。原始 Node 错误串（含本机绝对路径）只进后台日志，不进界面。
        targetWriteFailed: '没能写入目标位置（权限不足、磁盘已满或路径有问题）',
        noEncryption: '这台机器无法保存密钥，去「设置 › 模型」手动重填',
        targetBlocked: '目标位置被同名文件夹或文件占住，没有写入',
        targetUnreadable: '目标位置有同名条目无法读取（可能被其他程序占用），没有覆盖',
        copyTruncated: '文件复制不完整，半截副本已丢弃，重新导入一次',
        sourceSecretsCorrupt: '密钥文件无法读取，一个都没导入。去「设置 › 模型」把密钥重填一遍',
        sourceSecretsUnreadable: '密钥文件可能被其他程序占用，一个都没导入。关掉占用它的程序后重新导入',
        sourceMcpUnreadable: 'MCP 配置文件可能被占用，服务一个都没导入。关掉占用它的程序后重新导入',
        sourceMcpCorrupt: 'MCP 配置文件无法读取，服务都没导入。修好原版配置后再导一次',
        sourceMcpEnabledUnknown: '服务已导入，但读不出它原本是开还是关，去「设置 › 扩展」按需打开',
        mcpWriteFailed: '没能写入本地 MCP 配置（权限或磁盘已满），重启后这条会丢失',
        mcpUnsafeId: 'id 含冒号或分隔符，不能用作配置键。在原版 Deva 里改个名字后重导',
        sourceConfigUnreadable: '配置文件可能被占用，服务商一个都没导入。关掉可能占用它的程序后重新导入',
        sourceConfigCorrupt: '配置文件无法读取，服务商一个都没导入。去「设置 › 模型」重新添加',
        sourceMemoryUnreadable: '记忆文件可能被占用，这个范围没导入。关掉可能占用它的程序后重新导入',
        sourceMemoryCorrupt: '记忆文件无法读取，这个范围没导入。修好原版记忆后再导一次',
        sourceDirUnreadable: '目录没能读取，里面的数据一个都没导入。检查权限，或关掉占用程序后重新导入',
        sourceFileUnreadable: '文件可能被占用，这一条没有导入。关掉占用它的程序后重新导入',
        sourceNotAFile: '同名文件夹占了位置，这一条无法导入。先去原版 Deva 里处理它',
        secretsWriteFailed: '密钥没能写入本地密钥文件（权限或磁盘已满）',
        secretsStoreUnreadable: '本地密钥文件无法读取（内容损坏或被占用）。为免覆盖其他密钥，这次一条都没写',
        avatarCopyFailed: '角色头像没能复制，角色本身已导入，可以使用',
        // 会话这一轮还在进行、历史被锁定：说明「不是失败、稍后会补」，并给出下一步。
        sessionHistoryLocked: '这轮对话还在进行，历史暂时锁定。聊完再导入一次就会补上，数据没丢',
        // 附件没准备好：主档先不发布，避免带进来一个打不开附件的会话。
        sessionMediaMissing: '附件还没准备好，为避免导入后打不开，这条会话这次没有导入。等附件导完再导一次'
      },
      // 密钥行的附加说明（见 ImportPane 的 secretsRow）。{n} 是条数。
      secretNote: {
        noEncryption: '这台机器无法保存密钥，请手动重填 {n} 个',
        invalid: '{n} 个密钥在源里是空值或坏值',
        skipped: '{n} 个已存在，保留本地',
        ignored: '{n} 个不适用，已忽略',
        failed: '{n} 个没能写入',
        rekeyed: '其中 {n} 条之前无法使用，这次修好了'
      },
      // 由外部插件托管、因此没有导入的项。{n} 是条数。与「已存在，跳过」严格分开说。
      // 单复数分开写，英文不能出现「1 belong to a plugin」。
      pluginManagedN: '{n} 个由插件管理，未导入',
      pluginManagedNOne: '1 个由插件管理，未导入',
      pluginManagedHint:
        '这些由插件自己创建和维护，装上对应插件就会自动出现，不需要也不应该手动导入。要改它们请去插件里改。',
      // 明细里「分组名 + 具体 id」之间、以及 id 之间的分隔符：英文不能用全角冒号/顿号。
      listColon: '：',
      listSep: '、',
      // 密钥明细里按分类列 id 时的分组标题
      secretGroup: {
        noEncryption: '需手动重填',
        invalid: '源里是空值',
        skipped: '已存在，保留本地',
        ignored: '不适用',
        failed: '写入失败',
        rekeyed: '已修好',
        pluginManaged: '由插件管理，未导入'
      },
      // 「N 条密钥需要重新填写」：面板级警告，不是失败。{n} 是条数。
      unrecoverable: {
        title: '{n} 条密钥需要重新填写',
        hint: '这几条是原版加密的，本应用无法读取。去「设置 › 模型」把对应的密钥重新填一遍就能用；别的都已导入，不用重来。',
        more: '还有 {n} 条',
        goSettings: '去设置 › 模型重填'
      },
      steps: {
        gate: '检查原版状态',
        providers: '服务商',
        secrets: 'API 密钥',
        personas: '角色',
        personaEnabled: '启用角色',
        memories: '记忆',
        skills: '技能',
        sessions: '对话记录',
        mcp: 'MCP 服务',
        assoc: '附件',
        // 附件按类细分（主进程的 step 是 `assoc:<kind>`）：失败清单据此分组，用户一眼看出是哪一类出的错
        'assoc:media': '附件（媒体）',
        'assoc:checkpoints': '附件（回滚面板）',
        'assoc:subagents': '附件（子智能体记录）',
        'assoc:toolResults': '附件（工具结果）',
        cache: '刷新会话列表',
        done: '收尾',
        // 整轮级别的异常：失败发生在哪一步已无法确定，主进程记成 unknown
        unknown: '整轮导入',
        // 导入期间暂存的用户配置改动，收尾时回写失败（id 形如 user-patch#1）
        config: '配置回写'
      },
      idWholeRun: '整轮导入',
      idDir: '目标目录',
      idConfig: '配置文件',
      idUnsafeId: '不能用作配置键的 id：',
      assoc: {
        media: '图片附件',
        checkpoints: '回滚检查点',
        subagents: '子智能体记录',
        toolResults: '工具结果'
      },
      stat: {
        sessions: '对话',
        providers: '服务商',
        personas: '角色',
        memories: '记忆',
        skills: '技能',
        attachments: '附件'
      }
    }
  },
  cf: {
    /* #154 P1-3 投递回执三态：已收到（主进程收下）→ 排队中（等当前步骤结束）→ 已读（已送达）。 */
    insert: {
      received: '已收到',
      queued: '排队中',
      read: '已读'
    },
    /* 二开新增的三个设置 tab 名（nav 项与页面 `h2.cf-pane__title` 共用同一键）。
       「对话」= 成员交差回流默认 + 质量护栏 + 联网调研；「数据」= 导入 + 备份 + 导出日志；
       「更新」= 预览版通道 + 更新镜像地址（二开更新偏好，不塞进原版关于页）。 */
    dialogPane: {
      title: '对话'
    },
    dataPane: {
      title: '数据'
    },
    updatePane: {
      title: '更新'
    },
    /* #144 主对话等待区里，成员会话的需求卡胶囊与回执。 */
    member: {
      waitReq: '{name}有一张需求卡等你确认',
      doneReq: '已处理{name}的需求卡',
      // #224 成员进度（主对话末尾的胶囊悬停）
      progressDoing: '正在做「{task}」',
      progressDone: '已完成「{task}」',
      progressUsed: '已用 {time}'
    },
    /* #154 群聊：团队群的新建 / 转换 / 加入入口与空群提示（预览态走 mock 真交互）。 */
    group: {
      teamGroup: '团队群',
      marker: '群',
      convert: '转为团队群',
      addTeam: '加入团队',
      emptyHint: '这个群还没有成员：在输入框左下角点「加入团队」，把团队拉进来',
      /* 选仓库（新建团队群 / 转为团队群共用） */
      repoTitleNew: '新建团队群',
      repoTitleConvert: '把这条会话转为团队群',
      repoDesc: '选一个仓库：团队分支从它的 dev 分支切出，每位团队各占一个工作副本。',
      convertDesc:
        '选一个仓库：会新建一条群会话来带这个群，原会话整体成为它的第一个团队；历史与成员班子都保留，另给它一条 team/ 分支。',
      /* 群管理 = 群会话的主智能体（不是新实体）：头部与它自己的发言都写这个名字 */
      manager: '群管理',
      managerTitle: '群管理（主智能体角色：{name}）',
      managerRole: '群管理角色',
      managerRoleHint: '群管理就是群会话的主智能体：由它分派任务、汇总收口。选哪个角色，设定与头像就跟着用哪个。',
      repoCurrent: '当前项目',
      repoOther: '其他仓库',
      repoPlaceholder: '也可以直接填仓库目录的完整路径',
      repoEmpty: '还没有可用的仓库：先打开一个项目，或在上面的输入框里填仓库目录。',
      repoRequired: '请选一个仓库（团队分支的起点）。',
      repoConfirm: '用这个仓库',
      cancel: '取消',
      createFailed: '建群失败，请重试。',
      convertFailed: '转为团队群失败，请重试。',
      converted: '已转为团队群',
      convertedTeam: '已转为团队群：原会话成了第一个团队',
      /* 加入团队（新建团队 / 拉已有会话） */
      addTitle: '加入团队',
      addDesc: '新建一个团队，或把已有会话拉进群当团队。',
      addTabNew: '新建团队',
      addTabPull: '拉已有会话',
      addNameLabel: '团队名',
      addNamePlaceholder: '最多 16 个字，如「前端」',
      addDutyLabel: '职责',
      addDutyPlaceholder: '一句话说清它负责什么，如「侧栏与对话流」',
      /* 团队名校验（与主进程 TEAM_NAME_MAX = 16 同口径） */
      nameEmpty: '请填团队名（最多 16 个字，如「前端」）。',
      nameTooLong: '团队名最多 16 个字，不含空格和 @，如「前端」。',
      nameBadChars: '团队名不能含空格和 @，如「前端」。',
      nameDup: '群里已有叫「{name}」的团队了，换个名字。',
      nameDupIdem: '群里已有叫「{name}」的团队了。换个名字，或直接点「加入」复用已有那条，不会新建第二份。',
      /* 拉已有会话：可多选；每个选中的会话成为一个团队，团队名默认取会话标题、可逐个改 */
      pickHint: '可多选：勾选后它就成为群里的团队，团队名默认取会话标题，可逐个改。',
      pickCount: '已选 {n} 个会话',
      pickSubmit: '加入 {n} 个',
      joinedMany: '已加入 {n} 个团队',
      joinedMixed: '已加入 {n} 个团队，其中 {m} 个本来就在群里',
      joinedPartial: '已加入 {n} 个；还有 {k} 个没加入：{reason}',
      /* 改团队名（真机主进程 `chat:rename-team`） */
      renameTitle: '重命名团队',
      renameLabel: '团队名',
      renameAction: '重命名团队',
      renameSubmit: '保存',
      renameBusy: '正在保存…',
      renameDone: '已把团队「{from}」改名为「{to}」',
      renameFailed: '改团队名失败，请重试。',
      renameUnsupported: '改团队名失败，请重试。',
      addPullEmpty: '没有可以拉进群的会话：普通会话都已经在群里，或已归档。',
      addPullHint: '拉进群后它的历史保留，工作目录换成群里的新工作副本。',
      addSubmit: '加入',
      addBusy: '正在加入…',
      addDone: '已加入团队「{name}」',
      addAlready: '「{name}」本来就在群里了，没有重复建工作副本',
      addFailed: '加入团队失败，请重试。',
      /* 群会话消息流里「群管理汇总」那一块的角标 */
      summary: '汇总',
      /* 侧栏：群行是父行、团队会话缩进挂在下面 */
      teamCount: '{n} 个团队',
      noTeam: '还没有团队',
      working: '工作中',
      idle: '空闲',
      teamTag: '团队',
      expandTeams: '展开团队',
      collapseTeams: '收起团队',
      teamWorkingN: '{n} 个在忙',
      /* 移除团队 / 解散群（#154）：移团队 = 台账摘掉它、它回到列表；解散群 = 只删群，团队都留下 */
      removeTeam: '移除团队',
      removeTeamOf: '移除团队 {name}',
      removeTeamTitle: '把团队「{name}」移出这个群？',
      removeTeamMessage: '它回到对话列表，历史、成员与工作副本都保留；这个群继续留着。',
      removeTeamBusyMessage:
        '「{name}」正在工作，移出后当前任务会中止；它回到对话列表，历史、成员与工作副本都保留，这个群继续留着。',
      dissolve: '解散群',
      dissolveTitle: '解散群「{name}」？',
      dissolveMessage: '群会删除，名下 {n} 个团队各自回到对话列表，历史、成员与工作副本都保留。',
      dissolveNoTeam: '群会删除。这个群还没有团队，不会影响其他会话。',
      teamTagTitle: '团队「{name}」在群「{group}」里',
      /* P0-4 / P1-5 四态：空闲 / 工作中 / 等你处理 / 失败 */
      waitingYou: '等你处理',
      failed: '失败',
      waitingHint: '这个团队在等你处理：点开直达它的待确认卡',
      failedHint: '上次任务失败，可点重试',
      /* P0-5 停止 / 重试 */
      stopTeam: '停止',
      stopTeamOf: '停止团队 {name}',
      stopTeamTitle: '停止团队「{name}」？',
      stopTeamMessage: '会中止它当前的回合；后台任务也会一并停掉。停止不是移除，团队留在群里，之后可以重新派活。',
      stopTeamBusyMessage: '「{name}」正在工作，会中止它当前的回合；后台任务也会一并停掉。停止不是移除，团队留在群里。',
      stopFailed: '停止团队「{name}」失败，请重试。',
      stoppedNoTask: '已停止「{name}」，它当时没有在跑的任务',
      stoppedAll: '已停止「{name}」，后台任务 {stopped}/{total} 已停',
      stoppedSome: '已停止「{name}」，仍有 {remaining} 个后台任务未停（共 {total} 个）',
      retryTeam: '重试',
      retryTeamOf: '重试团队 {name}',
      retryText: '请接着上次的任务重试：{task}',
      retrySent: '已重新给「{name}」派了重试任务',
      retryFailed: '重试「{name}」没发出去，请检查模型设置后再试。',
      /* P1-2 发送前「谁会响应」 */
      respondLine: '将响应：{who}',
      respondDirect: '{names}（直接点名）',
      respondManager: '{name} 分发（没有直接点名的团队）',
      respondMissing: '不可用：{names}（没有工作副本）',
      /* P1-1 群设置 */
      settings: '群设置',
      settingsTitle: '群设置',
      groupNameLabel: '群名',
      groupNamePlaceholder: '这个团队群的名字',
      repoLabel: '仓库（团队分支的起点）',
      managerNow: '当前群管理角色：{name}',
      teamsLabel: '团队清单',
      removeTeamHint: '移除团队只把它移出这个群：会话、历史与工作副本都保留，之后可单独清理工作副本。',
      settingsSave: '保存',
      settingsSaving: '正在保存…',
      settingsSaved: '群设置已保存',
      settingsFailed: '保存群设置失败，请重试。',
      personaUnsupported: '换群管理角色失败，请重试。',
      /* #223 拖拽会话入群 / 移出群（原型）：拖到群行入群（弹输入框改团队名）、拖到列表底部条移出群 */
      dropJoinTitle: '把「{name}」拉进这个群',
      dropJoinMessage: '加入后它成为群里的一个团队：起个名字（最多 16 个字，不含空格和 @，群里不能重名）。',
      dropJoinLabel: '团队名',
      dropJoinConfirm: '加入群',
      dropJoinBusy: '「{name}」正在工作，等它停下来再加入团队。',
      dropJoinFailed: '加入团队失败，请重试。',
      membersFull: '这个群的团队数已满 {n} 个（可在群设置里调高上限）。',
      teamLimitLabel: '团队数上限',
      teamLimitHint: '这个群最多能放几个团队（1 到 {max}，默认 3）',
      teamLimitInvalid: '团队数上限要填 1 到 {max} 之间的整数。',
      teamLimitUnsupported: '改团队数上限失败，请重试。',
      /* P1-6 清理工作副本 */
      cleanupWorktree: '清理工作副本',
      cleanupTitle: '清理这个团队的工作副本？',
      cleanupMessage: '会删除它的工作副本目录（未提交的改动会一起丢掉），分支默认保留。历史与会话不受影响。',
      cleanupDone: '工作副本已清理',
      cleanupDoneKept: '工作副本已清理，分支仍保留',
      cleanupFailed: '清理工作副本失败，请重试。'
    },
    /* #195 设置 › 数据 › 导出日志（运行日志 zip，排查用）。 */
    logExport: {
      title: '导出日志',
      hint: '打包近 3 天的运行日志（已脱敏），用于排查问题',
      btn: '导出日志',
      exporting: '正在导出…',
      done: '已导出：{path}',
      failed: '导出失败，请重试'
    },
    /* ── 模型总览（A · 紧凑表格）＋「AI 自主切换成员模型」授权开关 ────────────────
       一个入口看全「主对话 + 每位成员现在用什么模型」，并在这里按对象逐个换。
       与输入框贴片的分工：贴片 = 换**当前这一个**对话的模型（即时生效）；总览 = 一次看全、按对象批量。
       授权开关的措辞按 #44 已确认语义写：只授权成员模型、开启不立刻换、关闭不回滚。 */
    modelRoster: {
      title: '模型总览',
      mainRole: '主对话',
      /* 只留「默认模型不变」这一条范围事实；前半句「只作用于勾选的对象」是把勾选框复述一遍，删。 */
      scopeNote: '不影响全局默认模型。',
      entry: '模型总览',
      filterAll: '全部 {n}',
      filterInvalid: '仅失效 {n}',
      runningCount: '{n} 位运行中',
      clearSelection: '清除选择',
      selectedCount: '已选 {n} 项',
      selectedHidden: '，筛选外 {n} 项',
      batchLabel: '统一目标',
      batchPlaceholder: '选择目标模型',
      fill: '填入已选',
      colSelect: '选择',
      colObject: '对象',
      colCurrent: '当前模型',
      colTarget: '改成',
      selectAllAria: '选择当前筛选内可更换的对象',
      rowSelectAria: '选择{name}',
      rowTargetAria: '{name}的目标模型',
      keepUnchanged: '保持不变',
      followDefault: '跟随默认',
      followDefaultActual: '实际使用 {model}',
      running: '运行中',
      runningNote: '结束后可更换',
      runningTitle: '正在运行，结束后可更换',
      /* 行内只放短标签（宽窗 240px 列、窄窗更窄，整句放不下）；完整处置句子在
         `cf.modelSwap.kind.*`，作为 title 挂在同一个元素上。 */
      kindShort: {
        missing: '模型已删除',
        disabled: '服务商已停用',
        'model-disabled': '模型已停用',
        malformed: '配置异常',
        nokey: '缺少密钥',
        keyunreadable: '密钥读不出'
      },
      pendingApply: '待应用',
      resultChanged: '已更换',
      resultFailed: '无法保存，原模型未变',
      resultUnchanged: '未改动',
      apply: '应用更改',
      applyN: '应用 {n} 项更改',
      applying: '正在更换模型…',
      pendingN: '{n} 项待应用',
      restKept: '，其余已选项保持不变',
      selectPrompt: '为已选对象指定目标模型',
      nothingSelected: '未选择的对象保持不变',
      summaryDone: '已更换 {n} 项。',
      summaryPartial: '已更换 {n} 项，失败 {m} 项。成功项保留。',
      summaryRetry: '已更换 {n} 项，此前成功项未重复提交。',
      retry: '重试失败项',
      emptyInvalid: '没有失效模型，所有模型都能正常使用。',
      viewAll: '查看全部',
      close: '关闭',
      noCandidates: '没有可用的模型。请先在「设置 › 模型」添加并启用一个模型。',
      autonomyTitle: '允许 AI 自主切换成员模型',
      autonomyDesc: '允许 AI 按任务为成员选择并更换模型',
      autonomyOffNote: '关闭后不再自动切换，已切换的模型保留',
      autonomySaveFailed: '无法保存授权开关，请重试。',

    },
    /* ── #201「成员交差回流主智能体」开关：设置里那一项只管新建会话的默认值，会话菜单里的三态管这一个会话。
       开关只管「交差」这一档（成员任务完成时回不回流主智能体），不管讨论期「发言档」（成员以自己身份直连）。 */
    wakeReport: {
      defaultLabel: '新建会话默认回流主智能体',
      defaultLabelHint: '新建会话的默认值：成员交差后是否把结论回流到主智能体',
      defaultSaveFailed: '无法保存默认设置，请重试。',
      section: '成员交差回流',
      follow: '跟随全局默认（当前：{state}）',
      stateOn: '开',
      stateOff: '关',
      saveFailed: '无法保存开关，请重试。'
    },
    backup: {
      intro: '卸载重装后恢复原有数据',
      exportTitle: '导出备份',
      exportDesc: '包含会话、附件、角色、记忆、技能、配置与定时任务',
      plainWarning: '密钥明文',
      exportBtn: '导出到文件',
      /*
       * 导出分三段显示。`exportPreparing` 是「点下去但还没收到第一个进度事件」时用的：
       * 准备阶段（扫文件）的第一个事件通常在几毫秒内到，但不显示点东西会让人以为没点中。
       * `exportScanning` 只报计数不报百分比 —— 扫描前不知道总数（见 `ExportProgress`）。
       */
      exportPreparing: '正在准备…',
      exportScanning: '正在扫描文件（已扫 {done} 个）…',
      exportHashing: '正在校验内容 {done}/{total}…',
      exporting: '正在打包 {done}/{total}…',
      exportDone: '已导出：{path}',
      exportFailed: '导出失败：磁盘空间不足',
      restoreTitle: '从备份还原',
      restoreDesc: '恢复前自动备份当前数据',
      chooseBtn: '选择备份包…',
      restoreBtn: '开始还原',
      overwriteConfirmBtn: '确认覆盖并还原',
      restoring: '正在还原（{step} {done}/{total}）…',
      restoreDone: '还原完成：{files} 个文件，{secrets}。',
      restoreRestart: '建议重启应用，让所有改动都生效。',
      restoreFailed: '还原失败',
      notABundle: '这不是本应用导出的备份包',
      overwriteWarn: '会覆盖当前数据',
      containsSecrets: '这个包含有密钥，还原后 API 密钥会自动恢复，无需重新填写。',
      kvExportedAt: '导出时间',
      kvFiles: '内容',
      kvAppVersion: '导出版本',
      kvSecrets: '密钥',
      yes: '含（明文）',
      no: '不含',
      excludedNote: '以下派生内容不会还原（会自动重建）：{list}',
      secretsAbsent: '包里不含密钥',
      secretsNoEncryption: '本机没有可用的加密存储，密钥未还原，请在设置里重新填写',
      secretsRestored: '已还原 {n} 条密钥',
      restoreBackupAt: '覆盖前的那份数据已备份到：{path}（觉得还原不对，可以把它拷回去）',
      restoreRelinked: '{n} 个外部链接已重新连上',
      restoreDowngraded: '以下 {n} 项原本指向外部目录，但外部目录已不在了，还原成了独立副本（不再与外部仓库联动）：{list}',
      restoreUnrecovered: '以下 {n} 项内容没有恢复：它们原本指向外部目录，而外部目录和备份包里都没有内容，只剩空目录。请重新挂载，或手动把内容拷回：{list}',
      restoreIncomplete: '以下 {n} 项只恢复了一部分，能用但缺了内容（括号里是「缺几个/共几个」）：{list}',
      restoreIncompleteTruncated: '注意：上面这些缺失中有的是导出时就截断了，不是包坏了。{why}。重新导出一次并挑重点目录，可以补回来。',
      restoreDirsFailed: '以下 {n} 个空目录没能建回来（常见原因是同名的文件占了位置）：{list}',
      truncatedTooBig: '导出时这些目录超过了体积上限',
      truncatedTooMany: '导出时这些目录的文件数超过了条数上限',
      truncatedUnreadable: '导出时这些目录无法读取（多半是权限问题）',
      restoreCorruptSecrets: '原来的密钥库无法读取（文件已损坏），没有覆盖它，而是改名保留在：{path}。可以从这里抢救，或删掉它让应用重新生成一份。',
      restoreConfigStale: '配置重读失败（{msg}），界面上看到的可能还是旧配置。重启应用可让它生效。'
    },
    /* ── #100 质量护栏档位（设置 › 看板） ── */
    antiHandroll: {
      label: '质量护栏',
      hint: '写入与提交前的内置检查，按档位生效',
      levelOff: '关闭',
      levelStandard: '标准',
      levelStrict: '严格',
      descOff: '默认关闭；在上面选「标准」或「严格」开启后，写文件前要过上下文简报、改界面前做基线对照、方案需四段齐全、无验收标准不进「实现中」、提交前要你确认',
      descStandard: '写文件前需通过校验的上下文简报；改界面前做基线对照；方案四段齐全；无验收标准不进「实现中」；提交门由「审批方式」判定',
      descStrict: '较「标准」更严：方案每段不少于 20 字；挂提交前本会话至少 1 轮 Review',
      saveFailed: '无法保存这一档，配置未写入磁盘',
      /* ── #130 审批方式（与 level 正交）：质量/调研门怎么判、何时弹卡 ── */
      approvalLabel: '审批方式',
      approvalManual: '人工确认',
      approvalAssisted: '信任分驱动（默认）',
      approvalAuto: '更松',
      approvalOff: '不拦',
      approvalDescManual: '每道门都需手动确认，最频繁',
      approvalDescAssisted: '例行小改按信任分放行；大改、弱模型或近期返工才需调研或确认',
      approvalDescAuto: '阈值更高，几乎全部放行，仅硬性安全红线拦下',
      approvalDescOff: '不弹质量与调研确认卡，提交门也不拦；质量护栏档位仍然生效'
    },
    wt: {
      paneTitle: '工作区',
      paneHint: '每个工作区是独立目录，有独立依赖，改动互不影响',
      rootLabel: '根目录',
      rootHint: '工作区均创建于此目录下',
      rootDefault: '默认',
      rootModified: '已修改',
      rootChange: '更改',
      rootReset: '恢复默认',
      rootOpen: '打开',
      rootSave: '保存',
      rootCancel: '取消',
      rootLoadFailed: '读取根目录失败',
      rootSaveFailed: '保存根目录失败',
      rootOutsideBadge: '不在当前根内',
      rootOutsideNote: '此处不能新建；想把根设到这里，在上面改根目录',
      refresh: '刷新',
      empty: '还没有独立工作区。在新建会话时选「独立工作区」即可创建。',
      loadFailed: '读取工作区列表失败：{msg}',
      storeUnreadable: '工作区记录文件无法读取，下面显示的不是全部工作区。请在设置里重试。',
      notWired: '这个操作还没接通',
      detached: '分离头指针',
      unmanagedTitle: 'git 里登记、但不是 Deva 建的',
      unmanagedHint: '只做展示，不参与任何操作。',
      baseLabel: '切出自 {label}',
      lockedBy: '{label} 正在操作这个目录的 git',
      mergeInProgress: '合并进行中，还有 {n} 个冲突待处理',
      sizePending: '统计中…',
      sizeUnknown: '占用未知',
      noSession: '无关联会话',
      sessionCount: '{n} 个会话',
      // 违规共写：该工作区被**两棵不相干的协作树**同时绑上（AC2）。
      // 同一主对话与它的成员共用目录是设计内的，不算违规，所以这里用「共写」而不是「N 个会话」。
      sharedWrite: '违规共写',
      dirtyMeta: '{n} 个未提交改动',
      // dirtyCount 的 null 与 0 语义不同：null 是「目录不在、无法统计」，0 是「干净」。
      dirtyUnknown: '无法统计改动',
      dirtyClean: '没有未提交改动',
      memoryShared: '与主仓库 {repoRoot} 共享项目私有记忆',
      rebuild: '重建',
      rebuildDone: '工作区已重建',
      revealFailed: '打不开这个目录（可能已不在受信范围内），请从合并面板或工作区列表重试。',
      rebuildFail: {
        notFound: '找不到这条工作区记录，可能已被移除。',
        dirExists: '目录还在（{path}），不需要重建。要重置请先删除再重建。',
        branchMissing: '分支 {branch} 已经不在了。重建等于新开一个同名分支，需要你先决定分支怎么处理。',
        installing: '正在安装依赖，等它结束或失败后再重建。',
        addFailed: 'git worktree add 失败，详见日志。',
        verifyFailed: '建出来了，但回读核对不上（目录 / 分支 / git 登记有一项不符），请先手工确认再使用。'
      },
      state: {
        ok: '正常',
        dirMissing: '工作区目录已缺失',
        prunable: '工作区目录已缺失（git 登记可清理）',
        branchMismatch: '工作区已被切到 {actual}，不再是 {branch}'
      },
      deps: {
        pending: '待安装依赖',
        installing: '安装中',
        ready: '依赖就绪',
        failed: '依赖安装失败',
        skipped: '无需安装依赖',
        retry: '重试安装',
        // §7.7 屏⑤：失败时必须与明细同屏出现。只说失败不说还能用，用户会以为整个工作区废了。
        stillUsable: '会话仍可使用，只是 pnpm / npm 之类的命令会失败。',
        retryReason: {
          'not-found': '找不到这个工作区，可能已被删除。',
          'already-installing': '依赖正在安装，等这一轮结束再看。',
          'no-lockfile': '没有 lockfile，无处可装依赖。',
          'unsupported-language': '这个项目不是 Node 工程，Deva 不代为安装依赖。',
          'write-failed': '写记录失败，记录没写进去，刷新列表后重试一次。',
          error: '发起安装失败，重试一次。'
        }
      },
      remove: {
        title: '删除工作区',
        installing: '正在安装依赖，等它结束或失败后再删。',
        prune: '移除登记',
        pruneHint: '不删除任何文件（目录本来就不存在），只清理 git 登记。',
        branchKept: '分支 {branch} 会保留。',
        confirm:
          '要删除这个工作区吗？\n\n· 目录和它里面的文件会一并删除，包括未提交的改动，无法撤销。\n· 分支 {branch} 及其上的提交会保留，之后还能从这个分支继续。\n\n{path}',
        branchAsk: '分支 {branch} 怎么办？',
        branchAskBody:
          '默认保留分支 {branch}，它上面的提交都还在，之后可以用 git branch 找回或继续在上面干活。\n\n只有确定不要这些提交了，才选「一起删除」。',
        branchDelete: '连分支一起删除',
        branchKeep: '保留分支',
        dirtyTitle: '有未提交的改动',
        dirtyConfirm: '这个工作区里还有 {n} 处未提交的改动，删除会把它们一起丢掉，无法找回。确定继续吗？',
        force: '仍然删除',
        failed: '删除失败',
        done: '工作区已删除',
        pruneDone: 'git 登记已清理'
      },
      merge: {
        merge: '合并',
        title: '合并回 {target}',
        // 四个 blocker 与主进程 `MergeBlocker` 一一对应（`Record<MergeBlocker, string>` 兜住漏配）。
        // 每句都说清「为什么不能合并」，而不是只说「不能合并」——用户要的是下一步该做什么。
        blocker: {
          targetNotSet: '还不能合并：还没指定要合回哪个分支。先在合并面板里选一个目标分支。',
          sourceMissing: '还不能合并：工作区目录已不存在。',
          sourceBranchChanged: '还不能合并：工作区已不在它原来的分支上。',
          installing: '还不能合并：依赖还在安装，装完再合并。'
        },
        resolve: '处理冲突',
        close: '收起',
        noTarget: '未指定目标',
        // ── 四个圆点的固定标题：按 id 取，不按 status —— 通过与否标题都一样，用户才能横向对比 ──
        check: {
          C1: '工作区的未提交改动',
          C2: '工作区还在自己的分支上',
          C4: '目标分支仍在原处',
          C5: '改动与本次合并无交集'
        },
        // ── reason 的说明句。检查阶段主进程只给结构化事实、message 是空串，文案全在这里拼 ──
        reason: {
          dirty: '该工作区有 {n} 个未提交改动，它们不会被合并（merge 只合并已提交的内容）。',
          branchChanged: '该工作区已不在分支 {branch} 上（现在是 {actual}）。',
          busy: '目标目录还有未收尾的 git 操作（{op}），请先完成或中止。',
          sourceMissing: '工作区目录已不存在，这一项无法检查。',
          notCheckedOut: '分支 {branch} 当前没有被任何工作区检出，无法合并。请先在一个目录里检出它。',
          overlap: '有 {n} 个文件在目标目录有未提交改动，合并会覆盖它们。',
          unknown: '这一项无法判断（{path} 无法读取）。'
        },
        targetNotSet: '还没有合并目标。选一个本地分支作为目标。',
        pickTarget: '选择目标分支',
        useTarget: '设为目标并合并',
        upToDate: '目标分支已包含该工作区的全部提交，无需合并。',
        success: '已合并到 {target}',
        successSha: '合并提交 {sha}',
        showOutput: '显示 git 的输出',
        hideOutput: '收起 git 的输出',
        behind: '合并成功；期间该工作区又有 {n} 个新提交尚未合并，可再次合并。',
        again: '再次合并',
        conflict: '合并有冲突，需要你处理',
        failed: '合并失败',
        overlapTitle: '以下 {n} 个文件在目标目录有未提交改动，合并会覆盖它们：',
        stashThenMerge: '先存起来再合并',
        iWillHandle: '我去终端自己处理',
        iWillHandleHint: '在目标目录里先 git status 看一眼，自己提交或 stash 之后再回来合并。',
        cancel: '取消',
        abortFailed: '中止合并失败',
        aborted: '已中止合并，冲突已清除',
        copyAbort: '复制中止命令',
        copied: '已复制到剪贴板',
        copyFailed: '复制失败，请手动选中命令复制',
        retry: '再试一次',
        stashUnstaged: '改动已回来，其中 {n} 个文件从「已暂存」变回了「未暂存」，需要的话重新 git add。',
        stashPopConflict: '改动回来了但有冲突，stash 条目也还留着（可再次 git stash pop）。',
        // 四个失败出口的文案。cf.wt 下没有同名键（那层是 git 面板的），这里自带一份，
        // 免得将来 git 面板改文案时把这个面板的话一起改掉。
        abortMerge: '中止合并',
        openTerminal: '在终端打开目标目录',
        copyCommand: '复制 git 命令',
        reveal: '在文件管理器打开'
      },
      reveal: '在文件管理器打开'
    },
    /*
     * 「＋ 新工作区」起点选择器（redesign/NewWorktreePicker.tsx）的失败原因。
     *
     * 原先放在 messages.ts，2026-11-27 搬到这里：fork.ts 自述「二开词条只放这里」，
     * 留在 messages.ts 等于每轮合并上游都在同一个大文件里解冲突（这批键是二开才有的）。
     * 渲染侧用 `` `cf.wtpick.reason.${res.reason}` `` 动态拼键，搬动不涉及改代码。
     *
     * 口径同 settings.import.reason：一句话一件事、说明下一步在哪做，不写「请稍后重试」。
     * 这批本来就短，补动作时不许膨胀（16 条改写前中位 14 字，改写后 19 字）。
     */
    wtpick: {
      reason: {
        'not-a-repo': '这个目录不是 git 仓库，换一个仓库目录。',
        'bad-base': '起点无效，换一个分支或提交。',
        'bad-branch': '起点不能用作分支名，换一个。',
        'branch-exists': '这个分支名已存在，改个名字。',
        'path-exists': '这个目录已存在，不会覆盖或删除它。请换一个路径。',
        'path-too-long': '路径太长，超过上限 180 字符，换个短一点的。',
        'path-inside-repo': '工作区不能放在仓库里面，换一个位置。',
        'path-outside-root': '工作区必须建在当前根目录内，可在「设置 › 工作区」改根目录。',
        'slug-collision': '这个名称和已有工作区冲突，换一个。',
        'no-git': '没找到 git，请先安装。',
        error: '检查没能完成，再试一次。',
        /* create 自己产生的五个码（不是 precheck 透传的）。
           不补就会让用户看到 `mkdir-failed` 这样的英文码——`createMessage` 在缺词条时回落成原始码。 */
        'needs-confirm': '这个操作需要先确认。',
        'record-write-failed': '工作区建好了，但记录没写上。刷新列表后重试一次。',
        'mkdir-failed': '无法创建目录，请检查磁盘空间和写入权限。',
        'add-failed': 'git 没能建出工作区，可能磁盘满或权限不够。',
        'verify-failed': '建完了但校验不通过，已尝试清理。看「设置 › 工作区」确认状态。'
      }
    },
    /*
     * 成员回传卡（W4，features/chat/MemberReportCard.tsx）。
     * 键名短（hf = handoff，与 .cf-hf 类名同族），排查时一眼能对上组件。
     */
    hf: {
      kind: '成员交差',
      did: '做了什么',
      hit: '遇到什么',
      fix: '怎么解决',
      checks: '判据结果',
      links: '出处链接',
      pending: '待处理',
      done: '已完成',
      merged: '已合并',
      held: '先不合',
      mergeable: '能合',
      notMergeable: '先别合',
      noVerdict: '等它读过改动再给判断',
      diffToggle: '看读了哪些改动',
      merge: '合并',
      hold: '先不合',
      jump: '去工作区会话聊',
      receiptMerge: '已记下：合并',
      receiptHold: '已记下：先不合，留在工作区',
      decidedAlready: '这项已经拍过板了',
      decideFailed: '没找到这项交差，可能是对话已被改动',
      decideCompacting: '这段对话正在压缩，等压缩完再点'
    },
    /*
     * 事项总览（redesign/ItemsOverviewPane.tsx）：左栏的「最近事项」面板，数据跨会话与看板两边。
     * **不挂在 `cf.board.*` 下**——它不是看板的一面，挂在看板名字下会让人以为它只关于看板。
     */
    items: {
      /* 最近事项（#76 事实活动流）：三组（正在做 / 准备做 / 已完成）由主进程切好，界面只挑文案。
         窗口天数从 `windowDays` 取，界面不写死；不调模型，没有摘要 / 生成态这类文案。 */
      title: '最近事项',
      window: '最近 {n} 天有动静的卡与会话',
      /* #76 定稿三档（用户原话）：正在做（已动工）/ 准备做（近几天新建、还没动工）/ 已完成（铁底）。
         「等你处理」一档整档去掉——等用户回答的条目直接不进列表，停靠区已有入口。 */
      stateDoing: '正在做',
      statePrep: '准备做',
      stateDone: '已完成',
      empty: '最近没有在推进的事。在对话里交代一件事后，这里会列出来。',
      loadFailed: '读不到事项总览',
      retry: '重试',
      more: '还有 {n} 条',
      /* 关联卡 / 关联会话：展开一条事项后露出的两组引用（不是「分组」，不按组显示）。 */
      cardCount: '{n} 张卡',
      sessionCount: '{n} 个会话',
      refsCards: '关联卡',
      refsSessions: '关联会话',
      running: '在跑',
      chipTodos: '清单',
      today: '今天',
      daysAgo: '{n} 天前',
      /* #76 第三版：「准备做」按卡的创建时间排，行上的天数标明是「创建」而不是「最近活动」。 */
      createdToday: '今天创建',
      createdDaysAgo: '{n} 天前创建',
      /* 已完成 / 刚交差的原因：`closed` / `member` 两值（列名走看板列词条）。 */
      viaClosed: '已结项',
      viaMember: '成员已交差',
      /* 关联卡 / 会话之外的其余原因（`reasons` 第二个起）：展开后列在它们前面。 */
      otherReasons: '其他原因'
    },
    /* 变更记录（#113，`redesign/ReleaseSummaryPane.tsx`）：上次发版以来做了哪些功能、哪些是半成品、
       新建了哪些卡、有哪些未提交改动。二开新增，上游无此面。 */
    release: {
      entry: '变更记录',
      title: '上次发版以来',
      tabItems: '事项',
      tabCards: '卡片',
      baseNone: '没有可比基线',
      baseTag: '自 {name}',
      ahead: '领先 {n} 个提交，当前 {branch}',
      /* 事项视图的四段。`cardSource='none'`（没接看板）时只出「功能线 / 未提交」两段。 */
      secLines: '功能线',
      /* 未完成归类段（#150）：只列本次发版涉及、下面还有未完成工作项的归类；没有就整段不渲染。 */
      secIncomplete: '未完成归类',
      secHalf: '半成品',
      secNew: '新建卡',
      secUncommitted: '未提交',
      emptyLines: '上次发版以来没有新的提交。',
      emptyHalf: '没有半成品。',
      emptyNew: '没有新建卡。',
      emptyUncommitted: '没有未提交的改动。',
      emptyGroup: '暂无',
      /* 未提交统计：N 个文件、增删行数。 */
      uncommittedStat: '{files} 个文件，+{add} / -{del} 行',
      commitsCount: '{n} 个提交',
      draft: '草稿',
      closedAt: '结项 {date}',
      newAt: '新建于 {date}',
      /* 卡已被删：卡号还留着，但打不开、不崩。 */
      cardMissing: '#{seq} 已不存在',
      /* 根部/顶部未完成归类警示（#150）：只列本次发版涉及、还有未完成工作项的归类。 */
      warnTitle: '发版前还有未完成的归类',
      incompleteReq: '归类 #{seq}「{title}」',
      incompleteLead: '{req}还有 {n} 张工作项未完成：',
      incompleteShelved: '另搁置 {n} 张',
      /* 未完成归类段里的展开 / 收起与行内统计。 */
      expandIncomplete: '展开未完成工作项',
      collapseIncomplete: '收起未完成工作项',
      incompleteOpen: '未完成 {n} 张',
      incompleteStats: '已交付 {delivered}，取消 {dropped}',
      /* 单卡所属归类（`parentSeq`）：功能线 / 半成品卡上的一行副文。 */
      parentReq: '所属归类 #{seq}',
      /* 卡片视图三段的分组名（与看板侧栏一致）。 */
      kindReq: '需求',
      kindBug: 'Bug',
      kindCategory: '归类',
      loadFailed: '读不到变更汇总',
      retry: '重试'
    },
    /*
     * 看板（redesign/BoardPane.tsx）。二开新增，上游无此面。
     * 列名与「谁负责」是本面自己的词，不复用 tasks.*（那是定时任务，语义不同）。
     */
    board: {
      tab: '看板',
      title: '看板',
      /* 看板左栏（筛选栏）收起 / 展开。**不复用 `cf.collapseList`**——那指会话列表，
         两者左栏独立，提示文案要各说各的。 */
      collapseSide: '收起筛选栏',
      expandSide: '展开筛选栏',
      subAll: '全部',
      subReq: '需求',
      subBug: 'Bug',
      /* 旧的四个互斥筛选项（全部/我负责的/我创建的/草稿）已被四个可叠加维度取代：
         搜索 + 停滞 + 缺失 + 草稿。「我负责的 / 我创建的」按用户决定删除，
         owner 也不再显示在卡面上，所以 filterMine / filterCreated / owner / unassigned
         这几个键一并删掉——留着会让人以为还有那个功能。 */
      filterDrafts: '草稿',
      /* 草稿筛选项的两个选项。**不能写成「不显示 / 显示」**：`filters.drafts` 为真时
          `BoardPane.tsx:203` 把非草稿卡滤掉，即「只看草稿」，不是「显示草稿」。
          「不显示」会被读成「所有卡都不显示」，正好反了。 */
      draftsAll: '全部',
      draftsOnly: '仅草稿 {n}',
      /* 项目那一行的小标题。左栏四组统一成「小标题 + 控件」后，
         这一组原来没有小标题，与其余三组节奏不一致。 */
      projectLabel: '项目',
      /** 主进程项目通道未接时的占位项目名（只在前端 mock 阶段出现）。 */
      projectDefaultName: '默认项目',
      /* 需求/Bug 分段的读屏名称。原来借用 `title`（「看板」），
         但那个标题已从左栏删掉——它是重复信息（左栏本来就在看板 tab 下）。 */
      kindLabel: '类型',
      /* ── 搜索 ── */
      searchPlaceholder: '搜索标题、评论、标签',
      /* ── 停滞 ── */
      filterStale: '停滞',
      staleNone: '不限',
      staleOver: '超 {n} 天',
      /* 卡面记号：只写天数，不写「已停滞」——图标已经说了。 */
      staleDays: '{n} 天',
      staleTitle: '在这列已停留 {n} 天',
      /* ── 缺失 ── */
      filterMissing: '缺失',
      missingNone: '不限',
      missingNoComment: '未写评论',
      /* ── 留痕缺口（判定在主进程 `board-record-gaps.ts`，这里只是短名与拼句） ──
         详情页顶部一句「这张卡缺：A；B」，卡面一个徽标，页签上一句「最后动过」。
         措辞一律短名：长句是给 AI 看的事实描述（`recordGaps` 的 `detail`），一行里拼四条读不动。 */
      gapsPrefix: '这张卡缺：{list}',
      gapsSep: '；',
      gapsMore: '，等 {n} 项',
      gap_no_decision: '还没有决策',
      gap_no_milestone: '一条里程碑都没有',
      gap_no_verification: '还没有验收记录',
      gap_no_commit: '已结项但没有提交',
      gap_column_mismatch: '列与留痕不一致',
      gap_stale: '很久没有新留痕',
      gapBadge: '缺留痕',
      gapBadgeTitle: '这张卡该有的留痕有缺，点开看详情',
      /* ── 区块标题右边的「最近操作时间」（页签上不显示时间，见 BoardCardDetail.blockNoteFor） ──
       * 日期**一律绝对**（`YYYY/M/D`，与详情页右上角同一写法）：用户 2026-12-08 指出同一页里
       * 「12 小时前」和「2026/11/7」并存是两套写法，统一成绝对日期。
       * 因此「落后整卡」不再有专属句式（原来那句 `{n} 天没有更新` 已删）——它只靠橙色区分，
       * 措辞与正常态同一句。 */
      blockRecent: '本区最近 {date} 有更新',
      /* 落后 1 天单独一句：英文的「1 day」与「N days」是两个词形，不在代码里拼复数。 */
      blockBehindOne: '本区最近 {date} 有更新，已落后 1 天',
      blockBehind: '本区最近 {date} 有更新，已落后 {n} 天',
      /* ≥7 天：**换句式**（档位化说法）+ 转橙。精确天数退到 `blockStaleTitle` 的悬停里。 */
      blockStale: '本区最近 {date} 有更新，已 7 天以上没动',
      blockStaleTitle: '已 {n} 天没动',
      blockNoRecords: '本区还没有记录',
      /* 描述区：来源是**整卡更新时间**，不是描述专属时间戳，所以措辞不能说「本区」。 */
      blockLastOp: '最近操作 {date}',
      blockLastOpTitle: '这是整卡的最后更新时间，不是描述这一块单独的修改时间',
      /* 已取消列的卡面出路：回收到「待澄清」重新走一遍流程（详情页 Select 仍可改到任意列）。 */
      reopen: '重新打开',
      reopened: '已重新打开，回到待澄清',
      /* 已结项卡重新打开：回到的是**结项时那一列**（`reopen` 不改 column），所以文案要带列名，
         不能沿用 `reopened`（那句写死「回到待澄清」，只适用于已取消列重开）。 */
      reopenedToColumn: '已重新打开，回到{col}',
      reopenFailed: '无法重新打开，卡可能已被改动',
      /* 删除降级到详情页（卡面不再有「丢弃」）。动作名如实反映「可还原」，
         不用「丢弃」——那听起来像永久扔掉，与「回收站 / 可还原」矛盾。 */
      moveToTrash: '移到回收站',
      movedToTrash: '已移到回收站',
      /* 卡面右上角 ⋯ 菜单。 */
      cardMenu: '更多操作',
      moveToCancel: '移到已取消',
      movedToCancel: '已移到已取消',
      trashConfirm: '移到回收站后 30 天内可还原，之后将自动清除。',
      /* 归档视图（已结项 + 回收站）——一个入口、两个 tab。 */
      archiveEntry: '已结项与回收站',
      archiveTitle: '已结项与回收站',
      tabClosed: '已结项',
      tabTrash: '回收站',
      closedEmpty: '还没有已结项的卡',
      closedEmptyHint: '卡在「实现中」列点「结项」后会出现在这里',
      trashEmpty: '回收站是空的',
      trashEmptyHint: '从卡详情「移到回收站」的卡会在这里保留 30 天',
      remainingDays: '剩余 {n} 天',
      restoreDiscarded: '恢复',
      trashedRestored: '已恢复到原来的列',
      trashRestoreFailed: '无法恢复这张卡',
      closedAtMeta: '结项于 {at}',
      trashedAtMeta: '移入回收站于 {at}',
      wasColumn: '原列：{col}',
      /* 空列提示。所有列共用同一句——图标已经区分了列含义，文字再区分是啰嗦。
         原值是单个「空」字，太简陋（用户反馈），改成一句完整短语。 */
      emptyCol: '暂无卡片',
      /* ── 工作项（归类详情里的那张列表）──
         术语（2026-12 定稿）：**归类**是容器、不占列；**工作项**是占列推进的卡（需求 / Bug 都算）。
         父卡 / 子卡 / 子项一律废弃，界面、注释、状态词表必须同一个词，改要全局改。
         状态词：未开始 / 进行中 / 已完成 / 已废弃。 */
      kidsProgress: '{done}/{total} 做完',
      kidsDropped: '{n} 已废弃',
      kidsShelved: '{n} 已搁置',
      kidPending: '未开始',
      kidDoing: '进行中',
      kidDone: '已完成',
      kidDropped: '已废弃',
      kidShelved: '已搁置',
      kidShelvedFrom: '已搁置（原：{state}）',
      /* 工作项行的两个动作：搁置 / 解冻。**文案不带「工作项」二字**——它就在工作项行上，
         主语是那一行，加上去反而像在说别的对象。 */
      kidShelve: '搁置',
      kidUnshelve: '解冻',
      kidStateMenu: '改状态',
      /* 归类详情这页是工作项列表；工作项自己的详情页把这一页签换成「功能点」
         （见 BoardCardDetail.renderKids）——「功能点」是工作项下更细的一层，不是它的同义词。 */
      kidsTab: '工作项',
      kidsEmpty: '还没有拆出工作项',
      /* ── 层级标识（Deva-36）──
         术语：**「归类」只归到左栏那一组与主区面包屑里**——那是用户要点的入口，必须有名字；
         卡面与详情页头部同一套词（「属于 / 下有 N 个工作项」），不再区分「入口叫法」与「卡面叫法」。
         层级两个词是**归类**（容器）与**工作项**（占列的卡）：父卡 / 子卡 / 子项已废弃，
         英文对应 category / work item（父卡→category、子卡→work item、子项→work item）。 */
      /* 归类的左栏分组标题 + 面包屑根。 */
      categoryGroup: '归类',
      /* 左栏筛选区的可访问名（`role="group"` 没有名字时读屏只会念「组」）。 */
      filtersLabel: '筛选',
      /* 「筛选」小标题后面的生效数（第 4 版：数字不占控制条）。
         仅作读屏文案，视觉上就是标题后跟一个数字。 */
      filtersActive: '已启用 {n} 个筛选条件',
      /* 详情页标题下的「+ 添加工作项」：归类之下加工作项的入口（第十四批起只对归类出现）。 */
      addKid: '添加工作项',
      /* 详情页头部徽标 / 新建对话框的类型选项：归类是一种**独立对象**，不是卡上的开关。 */
      categoryTag: '归类',
      /* 新建对话框最上面那一栏：先定「建归类还是建需求」。 */
      addCardType: '建什么',
      addCardTypeItem: '需求',
      addCardTypeCategory: '归类',
      /* 主区面包屑：`← 全部列`。返回全部列视图。 */
      /* 归类视图面包屑：回到**这张归类自己的详情页**，带序号。只有一个占位符 `{seq}`。 */
      categoryBackToDetail: '返回 #{seq}',
      /* 归类详情页层级行里的「看板视图」：进这张归类名下需求的四列过滤视图。 */
      categoryBoardView: '看板视图',
      /* 归类视图标题条右端那颗按钮：进这张归类的详情页（第十七批）。 */
      categoryOpenDetail: '归类详情',
      /* 归类视图面包屑（第二十批）：退出筛选、回全部四列。**不带序号** —— 带 `#7` 会让人
         以为要去「#7」那个地方，实际是离开它。 */
      categoryBackAll: '全部看板',
      /* 主区顶部的视图切换（第十六批）：需求看板 = 四列；归类看板 = 归类卡片网格。 */
      viewTabsLabel: '主区视图',
      viewItems: '需求看板',
      viewCategories: '归类看板',
      workspaceItems: '工作项看板',
      backToItems: '返回工作项看板',
      backToCancelled: '返回已取消',
      searchCategories: '搜索归类',
      retryLoad: '重试加载',
      loadingItems: '正在加载看板',
      loadFailed: '无法读取看板数据',
      loadFailedHint: '可能是连接中断或主进程暂时不可用，当前项目与筛选条件不会丢失。',
      archiveLoadFailed: '无法读取归档数据',
      detailRegion: '卡片详情',
      inspectionRegion: '卡片详情检查栏',
      emptyBoardHint: '点「新建卡」创建第一张卡',
      clearSearch: '清空搜索',
      cancelEmpty: '还没有已取消的卡',
      cancelEmptyHint: '把需要暂时搁置的卡移到「已取消」后会显示在这里',
      expandDetail: '展开完整详情',
      /* 归类看板一张归类都没有时的空态：必须说清下一步去哪建。 */
      categoryBoardEmpty: '还没有归类。点「新建」，在「建什么」里选「归类」建一张。',
      /* 归类网格搜索没命中：与「还没有归类」分开说，否则搜一次就以为归类没了。 */
      categorySearchEmpty: '没有匹配的归类',
      /* 归类卡上 0 个工作项时的进度说明。不写 `0/0`：它和满进度在空条上几乎一样，扫不出来。 */
      categoryNoKids: '未拆解',
      /* 归类卡底部：「最近活动 2 天前」。`{at}` 由 `activityLabel()` 给。 */
      categoryLastActivity: '最近活动 {at}',
      /* 卡面 / 详情页头部：工作项写「↳ 属于 #7 某标题」。只有一个占位符 `{card}`，
         由调用方拼成 `#7 标题`——两个占位符会让「标题为空」时留下一个孤零零的 `#7 · `。 */
      kidBelongsTo: '属于 {card}',
      /* 卡面 / 详情页头部：归类写「下有 3 个工作项」。 */
      categoryKids: '下有 {n} 个工作项',
      /* ── 归类详情（两栏骨架 + 添加工作项弹层，第二十一批）────────────── */
      /* 概览条左端：「5 个工作项」。与 `categoryKids`（下有 N 个工作项）分开：
         概览条里前面没有主语，「下有」在这里读着接不上。 */
      catdKidsCount: '{n} 个工作项',
      /* 左栏的读屏名（`role=region`/`aside` 没有名字时只会念「区域」）。 */
      catdKidsPane: '工作项',
      /* 左栏空态：必须带下一步（去点上面的按钮），只说「还没有」不解决任何问题。 */
      catdKidsEmpty: '还没有工作项，点上方「添加工作项」',
      /* 归档只读态：没有添加入口，就别指向一个不存在的按钮。 */
      catdKidsEmptyReadOnly: '这个归类下没有工作项',
      /* 添加工作项弹层。 */
      catdAddTitle: '添加工作项',
      catdSearch: '搜索已有卡…',
      catdExisting: '已有卡',
      /* 行尾标记：这张卡已属于别的归类。**不禁用**，挂过来就是改归属。 */
      catdInOther: '已在 #{seq}',
      catdAddN: '添加 {n} 张',
      catdAddOne: '添加',
      catdOr: '或',
      catdCreateNew: '新建工作项',
      /* 候选为空（本板没有可挂的卡）与「搜索没命中」是两种情况，文案分开写。 */
      catdNoCandidates: '没有可添加的卡，新建一张？',
      catdNoMatch: '没有匹配的卡',
      catdCancel: '取消',
      /* 挂上成功后的提示：一次可能挂多张，说清挂了几张。 */
      catdAddDone: '已添加 {n} 个工作项',
      /* 左栏归类项、归类网格卡片、标题条与详情页头部的进度：已交付与已取消分开写（#42）。
         旧口径「{done}/{total}」把放弃也算成完成，十项做完六项、放弃四项会显示 10/10；
         对「交付了多少」是误导，所以拆成三数，分母仍是工作项总数。 */
      categoryProgressParts: '{delivered}/{total} 已交付 · {dropped} 取消',
      /* 左栏归类行的状态副文（#150，来源 `categoryStatus`）：按阶段与未完成数量给一句。 */
      categoryStatusOpen: '未完成 {n} 张',
      categoryStatusBacklog: '未开始 {n} 张',
      categoryStatusShelved: '搁置 {n} 张',
      categoryStatusDone: '可结项',
      categoryStatusClosed: '已结项',
      categoryStatusJoin: '{a}，{b}',
      /* 跳到归类的 title（悬停说明这一下会去哪）。 */
      categoryJump: '打开 #{seq} 查看这张归类',
      /* 归类视图里，筛选后一张需求都不剩时的空态（与整板空态区分：
         这张归类下确实有需求，只是都被筛掉了）。 */
      categoryEmpty: '这张归类下没有匹配的需求',
      /* 归类里**当前类型下一张都没有**（但它在别的类型下有工作项）。与上面那条的差别：
         上面是「筛掉了」，这条是「这个板里本来就没有这个类型的内容」——
         用户切到 Bug 视图点开一个只有需求的归类，要能立刻知道不是东西丢了。 */
      categoryKindEmpty: '这个类型下没有内容，切回另一个类型看看',
      /* 归类一个工作项都没有（空归类）。**不能沿用上面两条**：那两条都在说「换个类型 / 清筛选」，
         而空归类里切页签、清搜索都还是空的，只会让人以为功能坏了。这里给唯一的下一步：去详情添加。 */
      categoryNoKidsHint: '这个归类还没有工作项。打开「归类详情」可以添加。',
      /* ── #152 写盘失败提示条（`BoardWriteBanner`）── */
      /* 冲突：盘上 board.json 被外部改过、同卡合并合不上，主进程拒写。 */
      writeConflictTitle: '看板没有写入磁盘：盘上的文件被外部改过',
      /* 其余两类（io / load-failed）：读写 board.json 本身失败、载入时读不出来。 */
      writeFailedTitle: '看板没有写入磁盘',
      reloadFromDisk: '重新载入看板',
      reloadFailed: '重新载入看板失败',
      /* 左栏归类组的第一项：不选任何归类 = 看全部列。
         以前「取消选中」只能再点一次已选中的那条，属隐藏交互，用户发现不了。 */
      categoryAll: '全部',
      /* 左栏筛选控制条上那个按钮：「筛选 ∨」。 */
      more: '更多',
      /* 卡面 ⋯ 菜单 / 详情页归属行：把这个工作项从归类里摘出来，变回独立需求。 */
      detachFromCategory: '移出归类',
      detachDone: '已移出归类，它现在是独立需求',
      detachFailed: '无法把这张卡移出归类',
      /* 左栏归类项的 ⋯ 菜单：解散 = 把所有工作项摘出来，归类本身留成普通需求。 */
      dissolveCategory: '解散归类',
      dissolveConfirm: '解散后，名下 {n} 张需求会变回独立需求，这张归类本身保留为普通需求。继续吗？',
      dissolveDone: '已解散，{n} 张需求已变回独立需求',
      dissolveFailed: '无法解散这个归类',
      /* 归类视图里把需求拖进来 = 改它的归属（`assignChild`），成功后告知落到了哪张归类。
         带卡号 + 标题：拖放这种手势最容易「看着像成功了，其实没动」，
         把结果说出来用户才知道改的是哪一张。 */
      assignDone: '已归到 #{seq} {title} 名下',
      assignFailed: '无法改这张卡的归属',
      /* 新建卡失败兜底。后端给了具体理由时用后端那句（归类已结项、项目不存在等），
         这条只在后端没给话时用。 */
      createFailed: '无法创建这张卡',
      /* 工作项状态 / 搁置的失败兜底。后端给了具体理由时用后端那句（「已搁置，先解冻再改状态」），
         这条只在后端没给话时用。 */
      kidStateFailed: '无法改这个工作项的状态',
      /* 工作项没有功能点时引导去描述里加清单 —— 功能点的唯一来源是描述正文的 `- [ ]`。 */
      featurePointsTab: '功能点',
      /* 空态只陈述事实 + 指路：**不再教「在描述里用 - [ ] 加清单」**——真值已改成
         独立字段（#29），描述正文里写清单已经不会被当功能点读，那句话会把人引到错的地方。 */
      featurePointsEmpty: '还没有功能点',
      featureProgress: '{done}/{total}',
      featureAdd: '加一条功能点',
      featureEmptyAction: '加一条',
      featureDrop: '不做',
      featureDropReason: '为什么不做（可不填）',
      featureRestore: '恢复为待办',
      featureDelete: '删除这条功能点',
      featureEditHint: '点击修改内容',
      /* 窄条专用的 `emptyColNarrow` 已删：空列不再收窄，所有空列都写「暂无卡片」。 */
      emptyBoard: '这张板上还没有卡',
      /* 筛出 0 张时的空态。现在有三个可叠加的条件，点名「哪个筛选下没有」做不到
         （「搜索含密钥 且 超 7 天 且 未写报告」没法写成一句话），所以只说「没有匹配的卡」
         并给一条出路：清掉筛选。 */
      emptyFilter: '没有匹配的卡',
      emptyFilterHint: '清掉筛选就能看到这张板上的全部卡',
      clearFilters: '清掉筛选',
      newCard: '新建卡',
      draftTag: '草稿',
      draggedTag: '手工改列，未确认',
      comments: '评论',
      /* 新建卡弹窗里「负责人」输入框的占位符（原来错用了筛选用的 unassigned 键）。 */
      ownerPlaceholder: '不填就是没人负责',
      /*
       * 草稿卡的「确认」。**必须说清会去哪**，不能只写「确认」。
       *
       * 原来这里是「确认」两个字，实测用户看了直接问「确认会让用户误导」——
       * 草稿转正与拖过列那张卡的「确认留在此列」是两个不同后果（转正≠换列，见下条），
       * 同一个词指向两个不同结果，只能靠上下文猜。所以草稿这边补上「成立」这个后果。
       *
       * 仍然不带列名（不像 `advance` 那样写「推进到{col}」）：草稿的下一列取决于它现在在哪，
       * 而卡面上列名就在左边，写进按钮会与列标题重复，也让按钮在不同列长度不一。
       * 「成立」这个词本身就是结果，够用了。
       */
      confirmDraft: '确认成立',
      discardDraft: '丢弃',
      /* 拖过列的卡（dragged: true）与草稿是两种不同的「未确认」：
         - 草稿 = 这张卡还成不成立（转成正式卡，**列不动**——转正≠过质量门）
         - 拖过 = 这次改列算不算数（卡已经成立，确认只清标记，**也不换列**）
         两者按钮文案必须分开，否则用户会以为点「确认」都会把卡往下推。 */
      confirmColumn: '确认留在此列',
      columnConfirmed: '已确认留在本列',
      /* 普通卡的往下流转。文案说清动作结果（推去下一列），不写成句子、不把状态写进按钮。 */
      advance: '推进到{col}',
      advanced: '已推进到{col}',
      back: '返回看板',
      backToParent: '返回上级',
      backToArchive: '返回归档',
      openArchiveDetail: '查看详情',

      /* ── 详情字段（用户八条决定新增） ── */
      fieldPriority: '优先级',
      fieldStale: '停滞',
      fieldActivity: '最近活动',
      fieldTags: '标签',
      fieldDescription: '描述',
      descriptionPlaceholder: '这张卡要做什么、为什么做',
      descDone: '完成',
      descCancel: '取消',
      draftCannotDrag: '草稿卡要先「确认成立」才能拖动换列',
      tagPlaceholder: '加标签，多个用逗号分隔',
      tagBatchNote: '支持逗号、分号、顿号批量添加',
      tagRemove: '删掉这个标签',
      tagAdd: '标签',
      tagMore: '展开全部标签',
      attachReadFailed: '读不出这个文件，换一张试试',
      detailSaveFailed: '没能保存这次修改，板上没有变化，重新填写后再保存',
      /* ── 标题下方的属性行 ──
         右栏已删，属性压成一行；这三个键（`propsTitle` / `propsHide` / `propsShow`）
         随右栏一起删掉，不要留着没人用的文案。 */
      fieldStatus: '状态',
      /* 属性行的第四项「来源会话」的标签。**它和另外三项一样有标签小字**：
         那一行是「标签 + 值」的平铺结构，只有这一项裸挂一个图标会破坏同构
         （图标在 12px 下还会缩成一个「口」）。值是可点的会话名，见 `BoardCardProps.tsx`。 */
      fieldSession: '来源',
      /* 三档之外的「没定」态。写成可点的占位而不是「无」：暗示这里能点开选。 */
      priUnset: '没定',
      /* ── 指标卡（只读计数）──
         详情页标题下的四个只读数：停滞 / 工作项完成 / 决策待确认 / 提交。
         卡里「名称在上、大数字在下」，「天」是停滞数字的单位后缀。
         术语：这个数是按**工作项**计的完成数（归类本身不占列、不完成）。 */
      unitDay: '天',
      metricKidsDone: '工作项完成',
      metricDecisionsPending: '决策待确认',
      /* ── 描述区的富文本工具栏 ── */
      rich: {
        toolbar: '文字格式',
        placeholder: '写点说明，支持 Markdown',
        h1: '一级标题',
        h2: '二级标题',
        h3: '三级标题',
        bold: '粗体',
        italic: '斜体',
        underline: '下划线',
        strike: '删除线',
        link: '链接',
        quote: '引用',
        inlineCode: '行内代码',
        codeBlock: '代码块',
        ul: '无序列表',
        ol: '有序列表',
        check: '任务列表',
        image: '贴图'
      },
      /* 来源会话。点一下跳到那个对话。 */
      sessionOpen: '打开这个对话',
      sessionJump: '预览态不跳转，真实环境会打开对话 {id}',
      /* 认领会话（方案第二步）：谁在管这张卡。与「来源」是两件事——来源是"谁建的"，认领是"谁在管"。 */
      /* 「负责会话」：谁**正在管**这张卡。原「在管」是生造词，读起来不知所谓（用户明确否掉）。
         与新建卡里的「负责人」是两件事：负责人是人手填的字段，这里是**哪个会话**在跑它。 */
      claimsLabel: '负责会话',
      /* ── 多项目 ──
         项目 = 「这是谁的板」，与「需求 / Bug」正交，所以两处文案都要独立、不互相嵌套。
         名字上限 40 字（界面 maxLength，后端另有校验）：再长侧栏里必然截断，认不出是哪个项目。 */
      projectPick: '切换项目',
      projectNew: '新建项目',
      projectManage: '管理项目',
      projectName: '项目名',
      projectNamePh: '比如：官网改版',
      projectRoot: '绑定目录（可留空）',
      projectRootNone: '未绑定',
      projectRootPick: '选择目录',
      projectRootClear: '清除',
      projectCurrent: '当前',
      projectRename: '改名',
      projectDelete: '删除',
      /* 删有卡的项目时必须让用户选卡的去向，**不提供「连卡一起删」**：卡是留痕。 */
      /* ── 「删除项目」这个流程里其实有两个不同动作，文案必须说清 ──
       *
       * 后台（`shared/board-protocol.ts:629` 与 `board.ts` 的 archive 分支）：
       * - 选 `archive`：**整个项目归档**，卡留在原项目；归档分支直接 return，
       *   走不到 `projects.delete(id)` —— 也就是说**项目不会被删**。
       * - 选 `move`：卡迁到目标项目，**然后这个项目被删除**。
       *
       * 原来这两条都没有主语：「这些卡怎么办」「把卡归档」，接着一个叫
       * 「删除项目」的按钮 —— 用户以为删了项目、留了卡，实际项目进了归档区。
       * 现在每条都把「项目会怎样」写进去，确认按钮文字再跟着模式变。 */
      projectDeleteAsk: '这个项目下还有 {n} 张卡。删除前要先安置它们：',
      projectCardsArchive: '归档整个项目（卡和项目都保留，之后可以恢复）',
      projectCardsMove: '把卡迁到另一个项目，然后删除这个项目',
      projectNoTarget: '没有别的项目可迁',
      /* 两个动作各自的按钮文字。**不能让同一个「删除项目」在两种模式下都出现**：
         选 archive 时项目根本没被删，按钮写着「删除项目」就是在说谎。 */
      projectArchiveConfirm: '归档项目',
      projectDeleteConfirm: '删除项目',
      /* 选 archive 之后的反馈：说「已归档」，不能说「已删除」。 */
      projectArchivedOk: '已归档「{name}」，它现在在「已归档」里，可以随时恢复',
      /* 行内那个「归档」按钮：和上面 archive 选项是**同一个动作**，
         补一句「整个项目」让两处对得上，否则用户会以为是两件事。 */
      projectArchive: '归档项目',
      /* 当前项目被别人删了 / 归档了。要明说是「那个项目没了」，不能静默切走。 */
      projectGone: '这个项目已经不在了',
      /* 空名 / 重名 / 目录不合法都归这一句：后端知道得更细，但界面上这三种的处置一样（改一下再试）。 */
      projectInvalid: '项目名或目录不合适，改一下再试',
      projectCreateOk: '建项目',
      projectSaveName: '保存名字',
      /* 迁卡会**重新编号**（seq 作用域是项目）。用户原来叫「#5 那张」，迁完可能变 #9，
         之后所有口头引用都对不上。所以这段不是一闪而过的 toast，而是删完之后留在弹层里
         的确认区，要点「知道了」才关。
         `{list}` 是「#1→#2、#3→#4」这样的串，由界面拼。 */
      projectMovedTitle: '卡号变了（迁到 {to}）',
      projectMovedHint: '卡号只在它自己的项目里唯一，迁过去会按目标项目重新排。新号可能比原来大，也可能比原来小，不代表卡变了。以后请按新号找：',
      projectMovedItem: '#{from}→#{to}',
      projectMovedOk: '知道了',
      /* 无卡项目的删除确认（有卡的走 projectDeleteAsk 那个询问框）。 */
      projectDeleteSimple: '删除项目「{name}」？',
      /* 管理弹层的关闭按钮。原来写的是 `cf.board.close`，**这个键不存在**——
         界面上直接漏出键名。不用 `cf.board.cancel`（它的值是「收起」，语义不是关闭）。 */
      projectManageClose: '关闭',
      /* ── 归档相关的三条缺陷 ──
       *
       * 1) 失败文案按 `reason` 分开。原来一律显示 `projectInvalid`（「项目名或目录不合适」），
       *    可「项目已不存在」时让用户去改名字，等于指错方向。
       *    主进程 `message` 里有更具体的中文原因，能拿到就附在下面当细节。
       * 2) 归档常驻说明。用户第一次看到这个按钮就问「归档是什么用处？」——
       *    不能靠 tooltip（不会去 hover）也不能靠 toast（一闪就过）。
       * 3) 恢复入口的标签。
       */
      projectErrInvalid: '项目名或目录不合适，改一下再试',
      projectErrNotFound: '这个项目已经不存在了（可能已在别处被删除），列表已刷新',
      projectErrWriteFailed: '写入失败，没能保存到磁盘',
      projectErrForbidden: '这个操作不被允许',
      projectErrUnknown: '操作没成功',
      projectArchiveHint: '归档只是把它从看板里收起来：卡、编号、评论、决策全都保留，随时可以恢复。删除才需要处理卡的去向。',
      projectArchivedGroup: '已归档',
      projectUnarchive: '恢复',
      projectUnarchived: '已恢复「{name}」，现在可以在项目列表里选它了',
      /* #9：归档/删除的正是**当前项目**时，切走后说一句换到哪了。
         用户点归档时注意力在弹层上，回到看板只发现项目变了，未必能联想到是自己刚操作的。 */
      projectArchivedSwitch: '已归档「{name}」，当前项目换成了「{name2}」',
      projectDeletedSwitch: '已删除「{name}」，当前项目换成了「{name2}」',
      projectDeletedNoTarget: '已删除「{name}」，当前没有其它项目了',
      /* 删的**不是当前项目**（删别的项目）时用：只说删掉了哪个，不提切换。 */
      projectDeletedOk: '已删除「{name}」',
      /* 「负责会话」状态的徽标文案。**不能与左边标签同字**（「负责会话 负责会话」读起来像重复）；
         标签说「这是什么属性」，徽标说「当前处于这个状态」。 */
      claimActive: '活跃',
      claimCount: '+{n}',
      /* `+N` 的悬停说明：`+N` 单独一个会被读成「展开更多」，这句补全「另有 N 个」。 */
      claimCountFull: '另有 {n} 个会话也在负责这张卡',
      /* 撤回认领：只撤**这一个会话**的认领，其它会话负责的仍负责（一张卡可多会话共管）。 */
      claimRelease: '结束负责',
      /* 多会话浮层里**每行**的撤回按钮：它撤的是「这一行那个会话」，不是「全部」。
         单人情形仍用 `claimRelease`（「结束在管」），两处措辞不同是因为范围不同。 */
      claimReleaseOne: '结束',
      claimReleased: '已结束负责',
      /* 重复撤回不是成功——主进程返回 `not-found`。静默无变化会让人以为按钮坏了，
         所以要明说「已经不存在了」。 */
      claimReleaseMissing: '这条认领已经不存在了',
      claimLatest: '最近：{name}',
      /* 无认领是**待补状态**（空看板里所有卡都是人建的），橙色提示 + 指派入口。 */
      claimNone: '暂未指派',
      claimNoneFull: '这张卡还没有会话负责，评论不会唤醒任何人。点「指派」挑一个会话。',
      claimAssign: '指派',
      claimChange: '更换',
      claimPickTitle: '指派给哪个会话',
      claimNoSessions: '还没有会话。先在上面开一个对话，再回来指派它。',
      claimLoading: '正在读取会话列表…',
      claimCurrent: '当前',
      /* ── 会话头部「看板认领胶囊」（`BoardClaimBar.tsx`） ──
         四个状态各自一句：说清「现在什么情况」，不是复述按钮名。 */
      claimIdle: '这个会话在管这张卡，目前没有待处理的评论',
      claimPendingTitle: '有 {n} 条评论等这个会话处理',
      claimBusy: '正在处理',
      claimStuckTitle: '已等 {n} 分钟仍未开始处理，可能没触发',
      claimMore: '还有 {n} 张',
      claimQueueUnknown: '这个会话在管这张卡；队列状态读不到，无法确认有没有待处理评论',
      claimUntitled: '（未命名对话）',
      claimCancel: '取消',
      claimFailed: '没能指派这张卡，刷新看板后再试一次',
      /* ── 会话内「草稿卡确认」弹窗（`BoardClaimBar` 点胶囊 → Modal） ──
         只在胶囊里点到「本会话建的草稿卡」时弹出；正常卡点胶囊仍直接跳看板，不弹此窗。 */
      draftConfirmTitle: '确认这张草稿卡',
      draftBadge: '草稿，尚未确认',
      draftConfirmBody: '确认后这张卡转为正式卡，并关联到本会话，之后评论会唤醒本会话。',
      draftConfirmAction: '确认成立',
      draftOpenBoard: '去看板详情',
      draftConfirmDone: '已确认为正式卡，并关联到本会话',
      draftChip: '草稿',
      draftChipTitle: '这张是这个会话里建的草稿卡，点开确认后转正式卡',
      /** 提交前的「带证据」建议：普通灰字、不拦截（`.deva/art/article.md` 3.4 要的是可回溯，
          不是段落模板）。「补充说明」型评论合法，所以只提示。 */
      commentEvidenceHint: '没带提交 sha 或验证结果；如果这条只是补充说明，可以直接发。',
      commentPlaceholder: '写下你的评论…',
      /* 提交评论是 CR 式评审意见（针对一次提交，不是针对整张卡），
         所以措辞要写明对象是「这次提交」，不能与卡评论的占位混用。
         **占位是给人看的自然提示，不写 AI 的三段模板**——那是 AI 交报告的约定，
         出现在人的输入框里会让人以为「必须按模板写」（实测用户当场指出）。 */
      commitCommentPlaceholder: '对这次提交的意见，Ctrl+Enter 提交',
      commentSubmit: '提交评论',
      commentResolve: '标已解决',
      commentReopen: '重新打开',
      /* 「待处理 / 记录」两态：待处理的一级评论未解决时挡「待澄清 → 澄清确认」的门。
         标记徽标只写状态名（贴在作者旁），动作按钮写动作本身。 */
      commentBlockingTag: '待处理',
      commentBlockingSet: '标为待处理',
      commentBlockingClear: '转为记录',
      /* 人写新评论时的复选（默认勾上）。说明它挡什么门，别让人以为只是普通待办标记。 */
      commentNeedsAction: '需要处理（挡澄清门）',
      commentShow: '展开',
      commentHide: '收起',
      commentReply: '回复',
      replyByAI: 'AI 回复',
      replyPlaceholder: '回复这条…（Ctrl+Enter 提交）',
      commentResolved: '已解决',
      commentAi: 'AI',
      commentDelete: '删除',
      /* 删一级评论会连它的回复一起删。**把条数报出来**：静默删掉 N 条回复，
         用户会以为是自己看漏了，也会让「谁删了我的回复」变成无人可查的事。
         N=1 与 N>1 分开写，中文量词「条」在复数上不通用，不靠 `{n}` 硬套。 */
      commentDeleted: '评论已删除',
      commentDeletedWith: '评论已删除，连同 {n} 条回复',
      commentDeleteConfirm: '删掉这条评论？',
      commentDeleteConfirmWith: '删掉这条评论，连同 {n} 条回复一起删。',
      commentBlocked: '还缺『{names}』，补上再提交',
      commentEmpty: '先写点内容再提交',
      cancel: '收起',
      editHint: '双击编辑',
      noComments: '还没有评论',
      commitBack: '返回卡详情',
      commitFiles: '文件 ({n})',
      commitNoFiles: '这个提交没有文件改动记录',
      commitComments: '评论 ({n})',
      commitsHead: '提交 ({n})',
      /** 页签标签（不带计数）：计数由 `.bd__tabn` 单独画，为 0 时不画。 */
      commits: '提交',
      commitsEmpty: '还没有关联提交。',
      /* ── 留痕面：验收 / 动态 两个页签 ── */
      verifyTab: '验收',
      verifyEmpty: '还没有验收记录。AI 跑过验收后，跑的命令与结果会记在这里。',
      verifyPass: '通过',
      verifyFail: '失败',
      verifyPending: '待验',
      verifyCatPositive: '正例',
      verifyCatNegative: '反例',
      verifyCatRegression: '回归',
      verifyHistoryShow: '历史 {n} 次',
      verifyHistoryHide: '收起历史',
      activityTab: '动态',
      activitySortLabel: '动态排序',
      commentSortLabel: '评论排序',
      segOldest: '最早',
      segNewest: '最新',
      activityEmpty: '还没有任何记录。决策、提交、评论、验收和阶段推进，都会按时间记在这里。',
      /* ── 动态时间线（五类留痕合并） ── */
      activityCount: '共 {n} 条',
      activityMore: '加载更多（还有 {n} 条）',
      tl_milestone: '阶段',
      tl_commit: '提交',
      tl_decision: '决策',
      tl_comment: '评论',
      tl_verification: '验收',
      stageClarify: '澄清',
      stagePlan: '方案',
      stageBuild: '实现',
      stageCr: 'CR',
      stageVerify: '验收',
      stageClose: '结项',
      milestoneCommit: '提交',
      milestoneCr: 'CR',
      decisions: '决策',
      decisionsEmpty: '还没有决策。定了什么、否掉了什么、为什么，记在这里。',
      /* ── 调研页签（#222）：上下文简报 + 调研文档 ── */
      research: '调研',
      researchEmpty: '还没有调研。这张卡生成过上下文简报或挂了调研文档后，会列在这里。',
      researchUntitled: '未命名简报',
      researchLoading: '正在读取简报…',
      researchBriefGone: '文件已不在了',
      researchNoFindings: '这份简报还没有结论要点',
      researchTier0: '不检索',
      researchTier1: '本地调研',
      researchTier2: '联网调研',
      researchRestatement: '需求重述',
      researchRejected: '否掉的方案',
      researchOutOfScope: '不做什么',
      researchGaps: '没查到 / 待补',
      researchDetailsShow: '展开详情',
      researchDetailsHide: '收起详情',
      researchTerms: '术语',
      researchAcceptance: '验收标准',
      researchExternalAcceptance: '外部验收',
      researchClarifications: '澄清过的歧义',
      researchSources: '来源',
      researchSourceCount: '共 {n} 条',
      researchDepthAbstract: '仅摘要',
      researchDocs: '文档链接',
      researchFileGone: '文件已不在了',
      researchReveal: '在文件夹中显示',
      researchRevealDone: '已打开所在文件夹',
      researchPreviewTitle: '文档预览',
      researchClose: '关闭',
      commitAttachOne: '关联提交',
      commitPlaceholder: '粘贴 commit sha 或前几位',
      commitLookup: '查找',
      commitAttach: '关联',
      commitRemove: '取消关联',
      /** 复制按钮的可读名：`title` 与 `aria-label` 共用（短 sha 只有 8 字符，静态分不出是复制）。 */
      commitCopySha: '复制 {sha}',
      commitNotFound: '找不到这次提交，确认 sha 与仓库是否正确',
      commitBadSha: 'sha 只能用十六进制字符（0-9、a-f），至少 4 位',
      commitSource: { manual: '手动', gitlog: '自动' },
      timeJustNow: '刚刚',
      timeMinutes: '{n} 分钟前',
      timeHours: '{n} 小时前',
      timeDays: '{n} 天前',
      /* ── 停滞 / 最近活动（W4：两个数分开） ──
         停滞只看「多久没换列」，最近活动看「最后一次任何写入」。卡面与详情页共用这几个键。 */
      activityDays: '{n} 天没动',
      activityTitle: '最近活动：{at}',
      activityLabel: '最近活动：{at}',
      activityTitleFull: '任何写入都算：评论、挂提交、改描述、换列',
      commentAdded: '评论已提交',
      /* 真机（preload 的 addCommitComment 只收 body）还没有二级回复通道。
         此时界面**不渲染「回复」按钮**，这条文案是万一走到该分支时的兜底说明。 */
      commitReplyUnavailable: '回复提交评论需要主进程通道；目前只在预览态可用',
      /* ── 决策（W2） ── */
      decisionSection: '决策',
      decisionAdd: '加决策',
      decisionConfirm: '确认',
      decisionReject: '否掉',
      /** 驳回时展开的理由框占位：**可选**，不填也能驳（事后可去详情页补）。 */
      decisionRejectReasonHint: '为什么不要它（可选）',
      /** 理由框下方的确认动作：与「否掉」分开，避免误点即驳。 */
      decisionRejectConfirm: '确认驳回',
      /** 已驳回条目上的「撤回这条裁决」，回 `proposed` 重新等人定。 */
      decisionReconsider: '重新考虑',
      decisionProposed: '待确认',
      /* 「已确认」只在筛选 chips 上出现（条目里 confirmed **不画徽标**，见 BoardDecisionBlock 文件头）。 */
      decisionConfirmed: '已确认',
      decisionSuperseded: '已失效',
      /* 决策区块顶部的状态筛选（决策 ≥3 条才渲染）。 */
      decisionFilterAll: '全部',
      decisionFilterLabel: '按状态筛选决策',
      /* 长正文（≥240 字符）折成 3 行后的开关。 */
      decisionExpandText: '展开全文',
      decisionCollapseText: '收起',
      /* 折叠区标题：条目里既没有未采用的替代方案、也没有两段理由时，里面只剩范围与层级。 */
      decisionScopeStage: '范围与层级',
      /* 裁决时刻：主行模块名右侧的一句话（「确认于 2026-12-07」）。
         缺失时**整块不渲染**——`proposed` 还没裁决过，老数据也没有这个字段；
         不显示空占位，也不回落成 `createdAt`（那是提议时刻，冒充裁决时刻会系统性错序）。 */
      decisionDecidedConfirmed: '确认于 {date}',
      decisionDecidedRejected: '驳回于 {date}',
      decisionDecidedSuperseded: '失效于 {date}',
      /* 已确认的失效出口：先选「被哪条取代」，选完才落 `superseded`。
         取代者只在本卡内选——`supersedes` 存同卡另一条决策的 id，跨卡的界面查不到。 */
      decisionSupersedeAction: '标记为已失效',
      decisionSupersedePick: '选择取代它的决策',
      decisionSupersedeConfirm: '确认失效',
      decisionSupersedeNone: '本卡没有其他决策可作取代者',
      /* 折叠头（孤立短语）：只交代「里面有几个替代方案」，不下判断——
         「未采用此方案」当折叠头会被读成「上面这条决策没被采用」。 */
      decisionAltCount: '还考虑过 {count} 个方案',
      /* 已失效的条目要说清「被谁取代」；`supersedes` 查不到时退化成不带名字的这句。 */
      decisionSupersededBy: '被『{conclusion}』取代',
      decisionSupersededUnknown: '已被另一条决策取代',
      /* 待确认的候选声明了要取代谁（协议 `replaces`，方向与 `supersedes` 相反）：这是**确认的后果预告**，
         必须让人在按「确认」之前看到「按下去会顶掉哪条旧结论」；查不到被取代者时退化成不带名字的这句。
         目标还在、但已驳回 / 已失效时**不能再承诺「将取代」**（主进程会跳过第二笔写），改用 `decisionReplacesStale`。 */
      decisionReplacesLine: '将取代『{conclusion}』',
      decisionReplacesUnknown: '原计划取代的旧决策已不存在，确认后只收下本条',
      decisionReplacesStale: '原计划取代的『{conclusion}』已不适用，确认后只收下本条',
      /* 带 `replaces` 的候选，确认按钮改成这三个字：不说「确认」而以「确认取代」直说后果，
         否则一颗「确认」压上去，用户以为只是把新结论收下、不知道旧结论会被标失效。 */
      decisionConfirmReplace: '确认取代',
      /* 第三个选项：只确认本条、**旧结论原样留着**（`replace: false`）。用于「AI 以为自己取代了旧的，
         但人认为两件事并行成立」——不给人这条路，就只能先驳回候选或让旧结论被白白顶掉。 */
      decisionConfirmKeepNew: '仅采纳新的',
      /* 批量卡里「取代块」的头行：说清这条候选确认后会顶掉一条**已经定过**的决策。
         块里的旧结论另起一行加删除线，头行只给动作名。
         **必须按 `replaces.status` 分支**：目标是「待确认」时说「已确认」是假话——那条还没人确认过，
         确认后只是把它标失效，没有「推翻已定的事」这个量级。缺 status 的老卡片整个 replaces 键不出现。 */
      decisionReplacesHead: '将取代一条已确认决策',
      decisionReplacesHeadProposed: '将取代一条待确认的决策',
      /* 取代块里的两个 radio：默认前者（确认即让旧结论失效），后者等价 `replace: false`。
         不用「勾选＝保留」的反向勾选框——一个没勾的小方框传达不了「另一个才是默认」。 */
      decisionReplacesTakeOver: '确认后旧的失效',
      decisionReplacesKeepNew: '只采纳新的、旧的保留',
      /* 块里那段「旧结论当初为什么那样定」的标签。必须带标签——块外紧跟着还有一段
         「新结论的理由」，两段同字号同色，不加标签读者分不清在讲旧的还是新的。 */
      decisionReplacesOldReason: '原理由',
      /* 第四态「已驳回」：**从来就没定过**，与「已失效」的「定过又被推翻」不是一回事，
         所以给不同徽标，不要合成一个词。 */
      decisionStatusRejected: '已驳回',
      /* 「理由」在已驳回条目上要分两行：这句是 AI 当初的提议理由。 */
      decisionProposeReasonLabel: '提议理由',
      /* 用户填的驳回理由；缺失时说「用户未说明理由」，不写进数据（主进程不落哨兵串）。 */
      decisionRejectReasonLabel: '驳回理由',
      decisionNoRejectReason: '用户未说明理由',
      decisionRejectReasonEdit: '补充/修改理由',
      decisionConclusionLabel: '结论',
      decisionConclusionHint: '一句话说清定了什么',
      /* 标签说的是「这条决策采纳的方案之外、还否掉了什么」，不是「这条决策为什么被否」——
         旧文案「否掉了」被读成后者（用户反馈），并且它排在理由上方，进一步加重了误读。 */
      decisionRejectedLabel: '未采用此方案',
      decisionRejectedHint: '这条决策没采用的替代方案（没有就留空）',
      decisionReasonLabel: '理由',
      decisionReasonHint: '为什么这样定，或者为什么否掉那条',
      decisionReasonRequired: '理由不能空，空了这条决策就没有价值',
      decisionRequired: '这一项不能空',
      decisionScopeLabel: '涉及',
      decisionScopeHint: '模块名或文件路径，用于按模块反查',
      /** 字段名与值拼成一句可读名（读屏用）：**冒号走词条**，不在代码里写死标点。 */
      decisionFieldValue: '{field}：{value}',
      decisionSave: '存下',
      decisionAdded: '决策已记录',
      decisionSaveFailed: '无法记录这条决策',
      decisionStatusFailed: '无法改这条决策的状态',
      /** 权限黑名单拒绝（AI 试图做人的动作，或渲染层以人的身份调了不该调的）。 */
      decisionForbidden: '这件事需要你本人来确认',
      /* ── 决策层级（W3 退回建议按它分流） ── */
      decisionStage: {
        semantic: '语义',
        scope: '范围',
        detail: '细节'
      },
      decisionStageLabel: '这条决策属于哪一层',
      decisionStageHint: {
        semantic: '「做什么」变了：建议退回澄清确认',
        scope: '「做多少」变了：建议退回方案确认',
        detail: '实现细节变了：原地改，不回退'
      },
      decisionRestore: '恢复',
      /* ── 退回建议（D10 / D11） ── */
      rollbackSuggestion: '依据已失效，建议退回{target}',
      rollbackAccept: '按建议退回',
      rollbackDone: '已退回，依据已写进评论',
      rollbackFailed: '没能退回这张卡',
      rollbackEvidenceTitle: '依据已失效，按建议退回',
      rollbackEvidenceRule: '规则：按变更性质分流：语义级退到澄清确认、范围级退到方案确认、实现细节不回退。这次从{from}退到{target}。',
      rollbackEvidenceDecisions: '失效的决策：',
      rollbackEvidenceItem: '- 「{conclusion}」（涉及 {scope}，{stage}级）',
      rollbackEvidenceSource:
        '规则原话：「如果评论涉及需求语义或范围变更，会回到 requirements 或 plan 阶段重新确认，而不是在当前层面硬改」。',
      /* 草稿转正 = **原地转成正式卡，列不动**（`board-card.ts` 的 `confirmDraft` 只清 draft/dragged）。
         文案必须如实说「转成正式卡」，不能说「进入下一列」——那会让人以为卡换了列。 */
      confirmed: '已确认，卡片已转为正式卡',
      confirmFailed: '无法确认这张卡，可能已被改动',
      setColumnFailed: '无法移动这张卡，可能已被改动',
      /* 推进后的「撤销」toast：撤销过期（8 秒内用户又动过这张卡）与撤销失败分开说。 */
      undoStale: '这张卡已经被改动，未撤销（避免覆盖你后来的操作）',
      undoFailed: '无法撤销，卡可能已被改动',
      imageNoAlt: '正文配图',
      imageErrType: '只能插入图片文件',
      imageErrSize: '图片超过 10MB，请先压缩再插入',
      imageErrUpload: '无法插入这张图片',
      imageBroken: '图片已失效',
      addCardTitle: '标题',
      addCardTitlePlaceholder: '一句话说清要做什么',
      addCardKind: '所属板',
      addCardOwner: '负责人',
      addCardDraft: '先建成草稿',
      addCardSubmit: '创建',
      addCardCancel: '取消',
      commentsOpen: '查看 {n} 条评论',
      /* 右栏标题的计数。总数和未解决数写在同一句里，不再让「评论」配两个不同的裸数字。
         零评论时不显示数字（标题只留「评论」），否则「评论 0」会和空态文案叠在一起。 */
      sideComments: '{total} 条评论，{open} 条待处理',
      sideCommentsDone: '{total} 条评论，没有待处理的',

      /* ── 结项屏 ── */
      closeoutEntry: '结项',
      closeoutCancel: '取消',
      closeoutDone: '已结项，这张卡已从看板移出',
      closeoutUnavailable: '没能打开结项对话，这张卡可能已不在进行中，刷新看板后再点一次',
      closeoutNoModel: '还没有可用的模型，请先到设置里选择模型后再结项',
      closeoutStable1: '这次定下来的事实',
      closeoutStable1Guide: '以后可以当前提用的结论，一条一句',
      closeoutStable2: '值得沉淀的做法',
      closeoutStable2Guide: '以后遇到同类，照这样做的步骤',
      closeoutImprove1: '下次该照做的（有效经验）',
      closeoutImprove1Guide: '这次管用、要保留的',
      closeoutImprove2: '下次该避免的（走过的弯路）',
      closeoutImprove2Guide: '踩过的坑，别再踩',
      closeoutAnalyzing: 'Deva 正在分析这张卡的留痕…',
      closeoutAnalyzeStep1: '读评论',
      closeoutAnalyzeStep2: '汇决策',
      closeoutAnalyzeStep3: '拟候选',
      closeoutManualPh: '输入一条…',
      closeoutDeleteItem: '删除这一条',
      closeoutConfirm: '确认入库',
      closeoutReanalyze: '重新分析',
      closeoutReanalyzeConfirmTitle: '重新分析会覆盖当前的候选',
      closeoutReanalyzeConfirmBody: '你已经改过的候选会被新分析结果替换，改过的内容不保留。要继续吗？',
      closeoutEmptyGroup: 'AI 没从留痕里找到这一类的材料，你可以自己加',
      /* ── G 结项提议卡（会话内嵌，原型）── 仅本卡专属三条，其余复用上方 closeoutStable/Improve/Confirm 等。 */
      closeoutCardKind: '结项提议',
      closeoutSummary: '建议结项，四组共 {n} 条候选',
      closeoutCardAdd: '添加一条',
      closeoutCardDegradedHint: 'AI 没分析成功，四组候选为空，请手动填写',
      closeoutCardCanceled: '已取消结项',
      closedStatus: '已结项',
      closedFromCol: '原列：{col}',
      closeoutClosedTab: '结项',
      closeoutClosedAt: '结项于 {at}',
      closeoutClosedEmpty: '这张卡没有结项内容',
      closeoutClosedGroupKnowledge: '稳定知识',
      closeoutClosedGroupProcess: '流程改进',

      /* ── 看板设置屏 ── */
      /* 设置页里的分区名：用户定名「看板」（原先叫「看板偏好」，改名时把「偏好」二字去掉了）。 */
      settingsNav: '看板',
      setShowDrafts: '显示草稿卡',
      setShowDraftsHint: '关闭后草稿卡不出现在列中，仅显示已成立的卡',
      setAutoConfirm: '拖到实现中时自动确认',
      setAutoConfirmHint: '关闭后拖入列仍标记为手工改列，需自行确认',
      setColumnWidth: '列宽',
      setDefaultKind: '默认看板',
      setColumnWidthHint: '看板列的宽度（像素）',
      setDefaultKindHint: '打开看板时默认显示的卡片类型',
      settingsWriteFailed: '设置没存住',
      /* ── 【prototype】会话内「需求卡」全部形态（`features/chat/RequirementCards.tsx` +
         `redesign/RequirementBar.tsx`）──
         这批只在 dev-mock 预览里出现，接后端时同进度整块搬进正式词条或删除。
         语气：名词用「需求卡」，动作说清后果（「创建并认领」而不是「确定」）。 */
      badge: '{n} 张关联需求',
      badgeOne: '1 张关联需求',
      /* 需求徽标下拉里曾有的按钮词条都已删：currentTag / currentAria / switchCurrent* 随
         用户取消「当前」名分删除，openCardAria 随 hover「打开」按钮删除（整行就是按钮，
         不再有第二个动作入口）。状态小指示沿用 BoardClaimBar 的 claim* 词条（待处理/卡住）；
         弹层里唯一的文字状态词是「在办」（inProgressTag）。 */
      /* 关联需求弹层（按归类分组）：无归类那组的组头、组头右侧的「已交付/总数 · 最紧急列」，
         以及组内有在办卡时的「已交付/总数 · 在办 k」。列名与看板同一套（`col_*`），不另造说法。 */
      reqbarUngrouped: '不属于任何归类',
      reqbarGroupMeta: '{done}/{total} · {col}',
      reqbarGroupMetaInProgress: '{done}/{total} · 在办 {k}',
      /* 会话多卡并行（在办集合 + 单焦点）：行上的「在办」标签、胶囊上的「在办 k / 共 n」与它的
         无障碍整句。k=0 时胶囊仍只显总数（走 `badge`/`badgeOne`）。 */
      inProgressTag: '在办',
      pillInProgress: '在办 {k} / 共 {n}',
      pillInProgressAria: '在办 {k} 张，共 {n} 张关联需求',
      /* 看板列名（唯一一份）：`board-shared.ts` 的 `COLUMN_LABEL_KEY` 与 `features/chat` 里
         `cf.board.col_${col}` 的动态取键共用这套键。五种列都要覆盖（`BoardColumn` 有
         clarify/clarified/planned/building/cancel），否则会退化成默认「待澄清」——正好是
         最容易看错的那种。 */
      col_clarify: '待澄清',
      col_clarified: '澄清确认',
      col_planned: '方案确认',
      col_building: '实现中',
      col_cancel: '已取消',
      /* B 建卡确认卡 —— kind 文案要能一眼与 C「草稿转正」区分：B=AI 提议新需求。 */
      createKind: '建卡确认（AI 提议新需求）',
      createAccept: '创建并认领',
      createDecline: '不建',
      createDone: '已创建并认领到本会话',
      createDismissed: '这张卡没有建，板上不留',
      /*
       * 判重命中提示（`board_propose_create` 撞上同主题卡时出）。
       *
       * 三句按 `dup.closed` / `dup.draft` 选，**判断顺序与 `main/services/board-dup.ts` 的
       * `dupHintOf()` 逐条对应**（先 closed 再 draft）——两边结构一致，改一处不会漂。
       * 主进程只给 `{ seq, title, draft, closed }` 四个数据，句子在这里组装（中英同键）。
       * 没命中 `dup` 时这行整块不渲染，不留空 `<p>`。
       */
      dupDraft: '已有 #{seq}「{title}」是同主题的草稿，合并还是新建？',
      dupClosed: '已有 #{seq}「{title}」已结项，内容看起来是同一件事。是重做还是新建一张？',
      dupPlain: '已有 #{seq}「{title}」看起来是同一件事，合并还是新建？',
      untitled: '（未命名）',
      fTitle: '标题',
      fTitlePlaceholder: '这张需求叫什么',
      fKind: '类型',
      fDesc: '描述',
      fDescPlaceholder: '说清哪里不对、期望怎样',
      kind_req: '需求',
      kind_bug: 'Bug',
      rowKind: '类型',
      rowClaim: '认领会话',
      /* C 草稿转正确认卡（内联版）—— kind 只写卡种，不带归属：这条卡必然出现在
         「AI 用 `board_create` 建了草稿」之后，谁建的对用户没有信息量，写进卡头是废话。 */
      draftKind: '草稿转正',
      /* `draftBadge` 复用上面看板域已有的同值同义词条（`cf.board.draftBadge`），
         不再重复定义——对象字面量重复键会让 tsc 报 TS1117。 */
      draftBody: '确认后这张卡转为正式卡，并关联到本会话，之后评论会唤醒本会话。',
      /* `claim === false`：全程不承诺认领——只转正，不挂会话，评论不会唤起对话。 */
      draftBodyNoClaim: '确认后这张卡只转为正式卡，不认领任何会话，之后评论不会唤起对话。',
      draftConfirm: '确认成立',
      draftCancel: '取消',
      draftDone: '已确认为正式卡，并关联到本会话',
      draftDoneNoClaim: '已转正为正式卡，未认领任何会话',
      draftCancelled: '这张草稿卡先不动，仍在看板待澄清列',
      /* ── 确认卡「有疑问」中间态（#240）与草稿未认领（#239） ── */
      doubtAction: '有疑问',
      doubtPlaceholder: '想问什么？可留空，直接发给我',
      doubtSend: '发给我',
      doubtCancel: '取消',
      doubtSent: '已把这张卡作为上下文发给我，等我反问',
      draftNoClaim: '仅转正，未认领',
      rowColumn: '所在列',
      rowState: '状态',
      /* D 决策候选确认卡 */
      decisionKind: '决策候选',
      decisionAccept: '确认入库',
      decisionRejectAction: '驳回',
      /* #28 决策候选批量确认：一次回合可能提多条候选，逐条点太费手。
         聚合卡一行摘要 + 一行按钮，这里只放聚合卡自己的词条。 */
      decisionBatchTitle: '决策候选 {n} 条待确认',
      decisionBatchSelectAll: '全选',
      decisionBatchUnselectAll: '取消全选',
      decisionBatchConfirm: '确认选中 ({n})',
      decisionBatchConfirmed: '已确认 {n} 条决策',
      decisionBatchFailed: '{n} 条未能确认',
      decisionBatchKeepTip: '未确认的仍留在这里',
      /* 收起 / 展开：18 条铺开会把对话压掉大半屏，默认收起、点开才看。
         展开按钮上带条数，不展开也知道这一卡要处置多少。 */
      decisionBatchExpand: '展开 {n} 条',
      decisionBatchCollapse: '收起',
      /* 输入框上方的待确认停靠区（决策聚合卡 + 待确认 F 卡）。标题是**区块名**，条数在徽标里，
         所以这里不带 `{n}`：同一个数字出现两次只会让人怀疑哪个是对的。 */
      pendingDockTitle: '待你确认',
      pendingDockExpand: '展开',
      pendingDockCollapse: '收起',
      /* 停靠区顶边拖拽手柄（与输入框那颗同一个组件）：悬停标题 + 键盘聚焦时的可读名。 */
      pendingDockResize: '拖动调整高度，双击恢复默认',
      /* #247 会话内容列两侧的宽度拖柄（与侧栏 / 输入框 / 停靠区同一颗 ResizeHandle）。 */
      resizeMain: '拖动调整内容宽度，双击恢复默认',
      /* 全部否决：**作用于所有条目、不看勾选**。勾选是为「挑几条确认」准备的，
         想整批否决时不该被迫先勾一遍。破坏性操作，二次确认框里写清条数。 */
      decisionBatchReject: '全部否决 ({n})',
      decisionBatchRejectTitle: '否决这 {n} 条决策候选？',
      decisionBatchRejectBody: '否决后这些候选会记入这张卡的决策区，标为「已驳回」，理由可在卡详情页补。这一步不能撤销。',
      decisionBatchRejected: '已否决 {n} 条决策候选',
      decisionBatchRejectFailed: '{n} 条未能否决',
      decisionDone: '已入库为这张卡的决策',
      decisionRejected: '这条决策候选已驳回，已记入 #{seq} 的决策区',
      rowConclusion: '结论',
      rowStage: '建议阶段',
      rowCard: '所属卡',
      stageSuggested: 'AI 建议',
      stage_semantic: '语义澄清',
      stage_scope: '范围议定',
      /* 第三档跟后端 `BoardDecision.stage` 用同一个 id（`detail`），不再叫 `acceptance`：那是后端 enum
         里没有的值，发过去会被拒。文案用「实现细节」而不是「验收口径」——验收那一档在卡上是「验收」区块，
         这一档问的是「这件事的具体做法定没定」，两回事。 */
      stage_detail: '实现细节',
      edit: '编辑',
      collapse: '收起',
      /* 待确认卡详情展开 / 收起（默认压扁成一句话结论 + 按钮，详情收进展开态） */
      showDetails: '展开详情',
      hideDetails: '收起详情',
      /* E 状态回刷通知卡 */
      moveBody: '已把 #{seq}「{title}」从『{from}』移到『{to}』',
      moveOpen: '查看卡片',
      /* F 列推进确认卡（推进跨越 clarified/planned/building 三处质量门时才出） */
      advanceKind: '列推进',
      advanceAccept: '确认推进',
      advanceHold: '先不动',
      /* 终态：确认 → 「已推进到 {to}」；先不动 → 「保留在原列」。 */
      advanceDoneTo: '已推进到「{to}」',
      advanceBackDone: '已回退到「{to}」',
      advanceBackAccept: '确认回退',
      advanceBackReason: '原因（可选）',
      advanceBackReasonPh: '比如：方案不对 / 需求要补',
      advanceDoneAria: '已确认推进',
      advanceHeld: '保留在原列，暂不推进',
      rowMove: '推进',
      rowBasis: '依据',
      /*
       * 需求卡按钮的失败提示（`chat:resolve-req` 的 error 逐档文案化）。
       *
       * 规矩（用户明确要求过）：**每种原因都要说清「发生了什么事」，不许一律「操作失败」**；
       * 尤其 **stale 绝不许显示成成功** —— 卡在用户点之前被别人换了列，此时后端一笔都没写，
       * 界面若写「已推进」就是在骗人。stale 的正文用后端给的 `message`（它带命中卡号 / 当前列），
       * 这里只补一句通用的兜底。
       */
      errStale: '这张卡已经被改动过，没有写入，请重新查看后再决定',
      errLocked: '这轮对话正在压缩或回滚，历史暂时锁定，等这轮结束后再点一次',
      errNoProposal: '这条提议已经失效了（可能那几轮被删过），可以关掉这张卡',
      errWriteFailed: '没能写进看板，板上没有任何变化，检查磁盘空间或权限后再点一次',
      errBadAction: '这条提议已经处置过了，没有重复执行',
      errInvalid: '这条提议的内容不完整，没法落板',
      errNotFound: '这张卡已经不在了（可能被删或被清理）',
      errForbidden: '没有权限做这个操作',
      errNoSession: '找不到这个对话，可能已被删除',
      errUnknown: '操作没有成功，板上没有变化，可以再点一次',
      /*
       * 「已过期」终态：stale 把卡收成 `held`，卡面必须一眼看出**没成功**。
       * 与 `advanceHeld`（用户自己点「先不动」）共用同一个 `held` 状态，但文案分开——
       * 「你选的先不动」与「没写成、请重新看」是两件事，混用会让用户以为自己的动作生效了。
       */
      advanceStaleTag: '已过期',
      advanceStale: '这张卡在你确认前已被改动，没有推进，请重新查看',
      /* ── #51 推进门 / 带缺口强推 / 完成门 ── */
      advanceGatesTitle: '推进门',
      advanceGateMet: '已满足',
      advanceGateMissing: '未满足',
      advanceEvidence: '证据',
      advanceTargetLabel: '目标列',
      advanceMaxReachable: '最远可达：{col}',
      advanceMaxReachableNone: '最远可达：无',
      advanceNoTargets: '没有更靠后的合法列',
      advanceBlockedTitle: '推进门未通过',
      advanceBlockedIntro: '推进到「{to}」被证据门拦下，板上没有任何变化。',
      advanceForceConfirm: '带缺口强推',
      advanceForceCancel: '取消',
      advanceForceDone: '已强推到「{col}」，缺口已记入系统记录',
      advanceForceFailed: '强推没有成功，卡可能已被改动',
      advanceForceNoteTitle: '带缺口强推',
      advanceCheckFailed: '没能读取推进门，稍后再试',
      /* ── #58 测试门：卡上测试命令与自动执行（界面只读展示，命令只由 AI 设置） ── */
      testZoneTitle: '测试命令',
      testZoneReadonly: '由 AI 设置，挂提交与结项前服务层会自动在当前 HEAD 跑一次；界面只读展示，不能在这里改命令或记结果。',
      testCmdEmpty: '还没有配置测试命令',
      testTimeoutLabel: '超时',
      testTimeoutValue: '{n} 秒',
      testLastLabel: '最近一次检查',
      testNeverRun: '还没有跑过。挂提交或结项时服务层会自动执行一次。',
      testResultPass: '通过',
      testResultFail: '失败',
      testResultTimeout: '超时',
      testResultError: '未能执行',
      testExitCode: '退出码 {code}',
      testExitCodeNone: '无退出码',
      testDuration: '耗时 {ms} 毫秒',
      testRanAt: '{time}',
      testHeadLabel: 'HEAD',
      testOutputLabel: '输出尾部',
      testStdoutLabel: '标准输出',
      testStderrLabel: '标准错误',
      testGateOk: '测试门通过',
      testGateBlocked: '测试门未通过：{reason}',
      testReasonMissing: '还没有跑过测试',
      testReasonStaleCommand: '测试命令改了，旧结果已过期',
      testReasonStaleHead: 'HEAD 变了，旧结果已过期',
      testReasonFailed: '最近一次检查未通过',
      testReasonTimeout: '最近一次检查超时',
      testReasonSpawnError: '测试命令无法执行',
      testReasonNoRoot: '找不到项目根，无法运行测试',
      /* B/C/D 的失败保留可重试：这三张卡没有「第二终态」，失败就回到待确认。 */
      retryable: '可以再点一次',
      /*
       * #57 误挂纠正卡：AI 提议把某张卡上的几条记录迁到另一张卡，用户在这里确认。
       * 失败文案不写「操作失败」——直接显示服务层给的 `message`（带原因），这里只留通用兜底。
       */
      correctionKind: '误挂纠正',
      correctionFrom: '来源',
      correctionTo: '目标',
      correctionRecords: '迁移记录',
      correctionDetail: '记录明细',
      correctionCount: '{n} 项',
      correctionReason: '纠正原因',
      correctionType_comment: '评论',
      correctionType_decision: '决策',
      correctionType_verification: '验收',
      correctionType_milestone: '里程碑',
      correctionType_commit: '提交',
      correctionUnknownCard: '卡已不存在',
      correctionRisk: '确认后这些记录会从来源卡搬到目标卡，并在目标卡留一条审计评论；这一步不能撤销。',
      correctionConfirm: '确认迁移',
      correctionDismiss: '驳回',
      correctionDone: '已把 {n} 项记录从 #{from} 迁到 #{to}',
      correctionConfirmFailed: '纠正没生效，看板上没有任何变化',
      correctionDismissed: '已驳回这条纠正提议',
      /* ── 工作台左栏 / 详情阅读轨道 / 归类集合与详情重做 ── */
      navWorkspace: '工作区',
      navCategoriesEmpty: '还没有归类',
      navCategoryCount: '{n} 张',
      detailReadingTrack: '描述与功能点',
      detailOverviewTab: '概览',
      detailTabsLabel: '详情页签',
      detailPropsZone: '属性',
      detailStatusZone: '当前状态',
      detailEvidence: '证据与记录',
      detailEvidenceHint: '决策、提交、验收、动态与评论',
      categoryCollectionEyebrow: '归类集合',
      categoryCollectionSubtitle: '归类只组织工作项与派生进度，不参与四阶段流转',
      categoryStatTotal: '归类总数',
      categoryStatCovered: '已拆解',
      categoryStatKids: '工作项总数',
      categoryStatDelivered: '工作项已交付',
      categoryStatDropped: '工作项已取消',
      categorySearchClear: '清空搜索',
      categoryNoMatchHint: '换个关键词，或清空搜索查看全部归类。',
      categoryEmptyHint: '点「新建」，在「建什么」里选「归类」创建第一张。',
      categoryOpen: '打开归类',
      catdIdentity: '归类',
      catdDerivedProgress: '完成进度',
      catdDerivedHint: '由工作项状态与阶段汇总，不单独维护',
      catdKidsReading: '工作项',
      catdKidsList: '列表',
      catdKidsRail: '阶段轨道',
      catdKidsNoneTitle: '还没有工作项',
      catdKidsNoneHint: '添加已有卡或新建工作项，进度会随工作项状态自动汇总。',
      catdEvidenceHint: '描述、决策、动态与评论',
      catdProgressDelivered: '已交付',
      catdProgressDropped: '已取消',
      catdStageEmpty: '该阶段暂无工作项',
      catdOpenKid: '打开工作项',
      catdProgressOf: '{pct}%',
      catdTestTitle: '测试命令',
      /* ── #106 知识模块：H 知识入库卡 / I 联网调研确认卡（`ReqKnowledgeCard` / `ReqResearchCard`） ── */
      knowledgeKind: '知识入库',
      knowledgeAccept: '确认入库',
      knowledgeCancel: '取消',
      knowledgeDone: '已写入知识库',
      knowledgeCanceled: '已取消，未写入知识库',
      knowledgeStale: '这条知识在你确认前已被改动，未写入',
      knowledgeRowBody: '正文',
      knowledgeRowTags: '标签',
      knowledgeRowSource: '来源',
      knowledgeUpdateBadge: '更新已有条目',
      knowledgeDupHint: '知识库里已有「{title}」（{id}），看起来是同一件事',
      knowledgeSupersedesHint: '入库后取代旧条目 {id}',
      knowledgeSourceWith: '{kind}（{detail}）',
      knowledgeSourceCloseoutStable: '结项结论',
      knowledgeSourceNotes: '已落地笔记',
      knowledgeSourceMemory: '记忆',
      knowledgeSourceNetwork: '网络调研',
      knowledgeSourceManual: '手动录入',
      researchKind: '联网调研',
      researchAccept: '同意联网',
      researchCancel: '取消',
      researchDone: '已同意联网',
      researchCanceled: '已取消，未做网络调研',
      researchRowFound: '本地已查到',
      researchFoundEmpty: '本地没有查到',
      researchRowGaps: '还缺什么',
      researchRowQueries: '拟查问题',
      researchRowRounds: '轮数上限',
      researchRoundsValue: '{n} 轮',
      /* ── #100 卡片详情：验收标准只读区（就绪定义用；验收证据在「验收」页签的 verifications） ── */
      acceptanceTitle: '验收标准'
    }
  },
  /* 看板工具的中文显示名（时间轴 / tool_search 卡片用）。
     这些工具是 DevaPlus 独有的，上游 `messages.ts` 没有，所以词条放这里、深合并进 `chat.tool`。
     键 = `blocks.tsx` 里 `TOOL_META` 的 key，与现有 `chat.tool.browser` 同一套。
     `chat.tool` 与 `chat.flow.base` 的键是同构的（同一套工具 key 各写一遍显示名），
     结构性重复是被翻译表本身决定的，标 jscpd:ignore。 */
  /* jscpd:ignore-start */
  chat: {
    tool: {
      boardProjects: '看板项目',
      boardList: '看板列表',
      boardGet: '看板详情',
      boardSearch: '搜索看板',
      boardDecisions: '看板决策',
      boardComment: '看板评论',
      boardResolve: '标记评论已解决',
      boardLinkCommit: '关联提交',
      boardMove: '移动看板卡',
      boardProposeDecision: '提议决策',
      boardCreate: '新建看板卡',
      boardVerify: '记验收',
      boardProposeCreate: '提议建卡',
      boardProposeConfirmDraft: '提议草稿转正',
      boardProposeCloseout: '提议结项',
      boardChildState: '推进工作项',
      boardMilestone: '记里程碑',
      boardProposeCorrection: '提议纠正归属',
      boardUpdate: '改卡片正文',
      boardSetCardType: '改卡类型（归类 / 工作项）',
      boardAssignChild: '改归属（挂入归类 / 移出归类 / 换归类）',
      boardSetTestCommand: '设置测试命令',
      boardCreateProject: '新建看板项目',
      boardMoveCard: '跨项目迁移卡',
      /* #116 写功能点（加 / 改 / 标 done / 标 dropped）：与看板「功能点」同一说法。 */
      boardFeature: '更新功能点',
      exitPlan: '提交计划',
      runSubagent: '派子任务',
      sendToSubagent: '追加子任务',
      offerDispatch: '提议派工',
      askMain: '向主对话求助',
      askMainReply: '答复成员',
      reportMergeVerdict: '合并判定',
      /* #106 知识模块四工具（主进程 `knowledge-*`）：名称与 `flow` 三态一起补齐。 */
      knowledgeSearch: '搜索知识库',
      knowledgeGet: '读取知识条目',
      knowledgeWrite: '提议写入知识库',
      knowledgeBrief: '生成知识简报',
      /* #113 变更汇总：只读聚合「上次发版以来」。 */
      releaseSummary: '查看变更汇总',
      /* #154 群分发判定（团队群会话，主进程 `group_dispatch`）。 */
      groupDispatch: '群分发判定',
      /* #154 群管理统一发起合并 / 回灌（团队群会话，主进程 `group_merge`）。 */
      groupMerge: '群合并 / 回灌',
    },
    /* 看板工具的**步骤动词**（时间轴「已处理 N 步」里的动词）。键 = 工具 key，
       与 `chat.tool` 同套；三态对应 ToolText 的 doing / base(失败) / done。
       只加 chat.tool 不加这里，会露出 `chat.flow.done.boardXxx` 裸键。 */
    flow: {
      base: {
        boardProjects: '查看看板项目',
        boardList: '查看看板列表',
        boardGet: '查看看板详情',
        boardSearch: '搜索看板',
        boardDecisions: '查看看板决策',
        boardComment: '写看板评论',
        boardResolve: '标记评论已解决',
        boardLinkCommit: '关联提交',
        boardMove: '移动看板卡',
        boardProposeDecision: '提议决策',
        boardCreate: '新建看板卡',
        boardVerify: '记验收结果',
        boardProposeCreate: '提议建卡',
        boardProposeConfirmDraft: '提议草稿转正',
        boardProposeCloseout: '提议结项',
        boardChildState: '推进工作项',
        boardMilestone: '记里程碑',
        boardProposeCorrection: '提议纠正归属',
        boardUpdate: '改卡片正文',
        boardSetCardType: '改卡类型（归类 / 工作项）',
        boardAssignChild: '改归属（挂入归类 / 移出归类 / 换归类）',
        boardSetTestCommand: '设置测试命令',
        boardCreateProject: '新建看板项目',
        boardMoveCard: '跨项目迁移卡',
        boardFeature: '更新功能点',
        exitPlan: '提交计划',
        runSubagent: '派子任务',
        sendToSubagent: '追加子任务',
        offerDispatch: '提议派工',
        askMain: '向主对话求助',
        askMainReply: '答复成员',
        createTask: '建定时任务',
        proposeAgent: '提议新角色',
        reportMergeVerdict: '合并判定',
        knowledgeSearch: '搜索知识库',
        knowledgeGet: '读取知识条目',
        knowledgeWrite: '提议写入知识库',
        knowledgeBrief: '生成知识简报',
        releaseSummary: '查看变更汇总',
        groupDispatch: '记录群分发判定',
        groupMerge: '发起群合并 / 回灌'
      },
      /* jscpd:ignore-end */
      done: {
        boardProjects: '已查看看板项目',
        boardList: '已查看看板列表',
        boardGet: '已查看看板详情',
        boardSearch: '已搜索看板',
        boardDecisions: '已查看看板决策',
        boardComment: '已写看板评论',
        boardResolve: '已标记评论已解决',
        boardLinkCommit: '已关联提交',
        boardMove: '已移动看板卡',
        boardProposeDecision: '已提议决策',
        boardCreate: '已新建看板卡',
        boardVerify: '已记验收',
        boardProposeCreate: '已提议建卡',
        boardProposeConfirmDraft: '已提议草稿转正',
        boardProposeCloseout: '已提议结项',
        boardChildState: '已推进工作项',
        boardMilestone: '已记里程碑',
        boardProposeCorrection: '已提议纠正归属',
        boardUpdate: '已改卡片正文',
        boardSetCardType: '已改卡类型（归类 / 工作项）',
        boardAssignChild: '已改归属（挂入归类 / 移出归类 / 换归类）',
        boardSetTestCommand: '已设置测试命令',
        boardCreateProject: '已新建看板项目',
        boardMoveCard: '已跨项目迁移卡',
        boardFeature: '已更新功能点',
        exitPlan: '已提交计划',
        runSubagent: '已派子任务',
        sendToSubagent: '已追加子任务',
        offerDispatch: '已提议派工',
        askMain: '已向主对话求助',
        askMainReply: '已答复成员',
        createTask: '已建定时任务',
        proposeAgent: '已提议新角色',
        reportMergeVerdict: '已提交合并判定',
        knowledgeSearch: '已搜索知识库',
        knowledgeGet: '已读取知识条目',
        knowledgeWrite: '已提议写入知识库',
        knowledgeBrief: '已生成知识简报',
        releaseSummary: '已查看变更汇总',
        groupDispatch: '已记录群分发判定',
        groupMerge: '已发起群合并 / 回灌'
      },
      doing: {
        boardProjects: '正在查看看板项目',
        boardList: '正在查看看板列表',
        boardGet: '正在查看看板详情',
        boardSearch: '正在搜索看板',
        boardDecisions: '正在查看看板决策',
        boardComment: '正在写看板评论',
        boardResolve: '正在标记评论已解决',
        boardLinkCommit: '正在关联提交',
        boardMove: '正在移动看板卡',
        boardProposeDecision: '正在提议决策',
        boardCreate: '正在新建看板卡',
        boardVerify: '正在记验收',
        boardProposeCreate: '正在提议建卡',
        boardProposeConfirmDraft: '正在提议草稿转正',
        boardProposeCloseout: '正在提议结项',
        boardChildState: '正在推进工作项',
        boardMilestone: '正在记里程碑',
        boardProposeCorrection: '正在提议纠正归属',
        boardUpdate: '正在改卡片正文',
        boardSetCardType: '正在改卡类型（归类 / 工作项）',
        boardAssignChild: '正在改归属（挂入归类 / 移出归类 / 换归类）',
        boardSetTestCommand: '正在设置测试命令',
        boardCreateProject: '正在新建看板项目',
        boardMoveCard: '正在跨项目迁移卡',
        boardFeature: '正在更新功能点',
        exitPlan: '正在提交计划',
        runSubagent: '正在派子任务',
        sendToSubagent: '正在追加子任务',
        offerDispatch: '正在提议派工',
        askMain: '正在向主对话求助',
        askMainReply: '正在答复成员',
        createTask: '正在建定时任务',
        proposeAgent: '正在提议新角色',
        reportMergeVerdict: '正在提交合并判定',
        knowledgeSearch: '正在搜索知识库',
        knowledgeGet: '正在读取知识条目',
        knowledgeWrite: '正在提议写入知识库',
        knowledgeBrief: '正在生成知识简报',
        releaseSummary: '正在查看变更汇总',
        groupDispatch: '正在记录群分发判定',
        groupMerge: '正在发起群合并 / 回灌'
      }
    },
    /* #138/#139 交付卡：原型条目（不是文件）——整行进 Deva 内置浏览器，旁边外链图标交给系统浏览器。 */
    deliver: {
      viewPreview: '查看原型',
      previewOpenFailed: '无法在内置浏览器中打开原型，请重试',
      protoBadge: '原型',
      protoKindMobile: '手机原型',
      protoKindPc: 'PC 原型',
      /* #170：原型入口自动登记失败时（inspect 没带 preview）该行上的「重新登记」按钮与失败提示。 */
      reregister: '重新登记',
      reregisterHint: '这个原型还没登记成功，点这里再登记一次',
      reregisterFailed: '重新登记失败，请稍后再试'
    }
  },
  phone: {
    /* 「Deva 手机版」里的自建中转服务器配置区（本轮是原型，只出界面不写配置）。 */
    relay: {
      title: '自建中转服务器',
      mode: '中转方式',
      modeHint: '手机扫码后走哪条路',
      official: '官方中转',
      self: '自建中转',
      url: '服务器地址',
      urlHint: '未装证书前可填 http://',
      urlPlaceholder: 'https://你的服务器IP 或域名',
      /* 地址协议状态：按当前填的值显示，不再写死「已配好 https」——
         那行曾让用户填着 http 却被告知已配好 https，扫码报 301 时完全不知道原因。 */
      httpsOk: 'HTTPS（443）',
      httpWarn: '请使用 https:// 链接',
      toHttps: '改成 https://',
      save: '保存并重新生成二维码',
      saved: '已保存，中转地址已更新为 {url}',
      savedOfficial: '已切回官方中转',
      switchedSelf: '已切到自建中转 {url}',
      rescan: '地址变了，已配对的手机需要重新扫码连接',
      urlEmpty: '请先填写服务器地址',
      urlInvalid: '地址应形如 https://1.2.3.4 或 https://relay.example.com',
      saveFail: '没能保存中转地址，确认地址形如 https://1.2.3.4 后再试一次',
      /* 首屏前置三条：只列「必须有」的三样。 */
      preTitle: '开始前需要',
      pre1: '一台能 ssh 的云服务器，有公网 IP 和 root 密码或密钥',
      pre2: '本机有 Node ≥ 20 与 pnpm',
      pre3: '服务器放行 22 端口',
      guide: '搭建步骤（11 步）',
      guideHint: '装好后只需重复第 3 步',
      /* 教程默认全收起：首屏只留「前置三条 + 地址框 + 折叠标题」，点开才展开。 */
      expand: '展开',
      collapsing: '收起',
      /* 切回官方中转：要作废旧票据、重建连接，给个过程而不是瞬间跳变。 */
      switching: '正在切回官方中转…',
      switchingSub: '旧链接将失效',
      /* 切换中转方式前的二次确认（两个方向都弹，切官方/切自建后果不同）。 */
      switchTitle: '切换中转方式？',
      switchToSelf: '切换后需要填写服务器地址并保存；已连接的远程手机会被移除。',
      switchToOfficial: '将断开并移除已连接的远程手机，旧二维码作废。',
      switchOk: '切换',
      switchRemoveFail: '没能移除已连接的远程手机，请重试',
      /* 二维码：自建态地址未填 / 未保存时的空态与提醒。 */
      qrNeedAddress: '先填写服务器地址并保存',
      copy: '复制',
      copied: '已复制',
      failTitle: '⚠️ 没成功？',
      s0title: '先看现在是什么状态',
      s0note: '不用从头跑，先查缺什么',
      s0ok: '✅ 判据：哪项显示「未安装」或 inactive 就只做对应步骤；全绿可跳到第 11 步。',
      s1title: '连上服务器',
      s1note: '在你自己的电脑上执行；<你的服务器公网IP> 换成你的 IP 或域名',
      s1ok: '✅ 判据：提示符变成 root@主机名:~#。',
      s1f1: '连接超时 → 安全组 / 防火墙没放行 22 端口。',
      s1f2: 'Permission denied → 密码或密钥不对；Windows 10/11 自带 ssh，在 PowerShell 里粘贴即可，macOS / Linux 用「终端」。',
      s2title: '装 Node.js 20',
      s2note: '部署脚本硬校验 Node ≥ 20；系统源自带的只有 18，务必先加 NodeSource 源',
      s2ok: '✅ 判据：node -v 显示 v20.x 或更高。',
      s2f1: '第一行 curl 失败 → 服务器无法访问外网，先确认能打通 deb.nodesource.com（CentOS 系是 rpm.nodesource.com）。',
      s2f2: '显示 v18 → 装的是系统源里的旧版：重跑上面两行加 NodeSource 源再装，再用 which -a node 看有没有残留旧版。',
      s3title: '部署中转程序',
      s3note: '在你自己电脑的项目根目录执行，不是服务器上',
      s3ok: '✅ 判据：systemctl is-active deva-relay 显示 active。',
      s3f1: '找不到 pnpm → 先 npm i -g pnpm，或把命令里的 pnpm 换成 npx pnpm。',
      s3f2: '已装过再跑一次 = 升级：只替换程序与手机网页，relay.env 配置和 data/ 数据都不动；会重启中转服务，手机正在连的会话短暂断开后自动重连。',
      s4title: '让 relay 只听本机',
      s4note: 'TLS 交给 nginx，8787 不对公网开',
      s4ok: '✅ 判据：ss -lntp | grep 8787 显示 127.0.0.1:8787。',
      s4f1: '还是 0.0.0.0 → relay.env 里 HOST 没生效，重跑本步再看 systemctl status deva-relay。',
      s5title: '安装 nginx',
      s5note: '反代与证书都靠它',
      s5ok: '✅ 判据：nginx -v 打印出版本号。',
      s5f1: 'apt 报找不到包 → 先 sudo apt update；CentOS 系确认用的是 dnf 那条。',
      s6title: '安装 acme.sh',
      s6note: '签发与续期证书用；邮箱只收到期提醒，可留空',
      emailPlaceholder: '你的邮箱（可留空）',
      s6ok: '✅ 判据：~/.acme.sh/acme.sh --version 打印版本。',
      s6f1: 'curl 失败 → 服务器无法访问外网，先确认能 curl https://get.acme.sh。',
      s7title: '配 80 站点',
      s7note: '给证书验证留入口；会顺手删掉 nginx 自带的 default 站点',
      s7ok: '✅ 判据：curl -sI http://127.0.0.1/ | head -1 有 HTTP 响应行。',
      s7f1: 'nginx -t 报错 → 看报的行号改配置，改好再 reload（语法错不会断服务）。',
      s7f2: '仍报 duplicate default server → 查 /etc/nginx/sites-enabled/ 下还有没有别的 default_server，删掉再 reload。',
      s8title: '放行 80 / 443',
      s8note: '按你的系统选一条（Ubuntu 用 ufw，RHEL 系用 firewalld）',
      s8ok: '✅ 判据：手机用 4G（不是 Wi-Fi）打开 http://<你的IP>/ 能出页面。别用服务器自己 curl，那只证明本机。',
      s8f1: '手机打不开 → 云厂商「安全组 / 网络 ACL」也要放行 80、443，光开系统防火墙不够。',
      s8f2: 'EulerOS / OpenCloudOS 用 firewalld 那条；ufw 与 firewalld 别同时开。',
      s9title: '申请证书',
      s9note: '填了域名就签域名，只有 IP 就签 IP',
      s9ok: '✅ 判据：acme.sh --list 有一条、到期约 6 天后；crontab -l | grep acme 有续期任务。',
      s9f1: '重复执行本步不会申请新证书，acme.sh 发现未到期会直接跳过（显示 "Skipping. Next renewal time is: …"）。确需强制重签：命令后加 --force。',
      s9f2: '限流：同一 IP / 域名 7 天内最多签 5 张（Let\'s Encrypt 官方，反复重装排障是主因）。撞了只能等一周。排错先在命令里加 --staging 试跑，不消耗正式配额。',
      s9f3: '报 invalidContact / forbidden domain → 换一个非保留域名（example.com 会被拒）的邮箱。',
      s10title: '安装证书 + 配 443 反代',
      s10note: '先装证书，再把站点换成 443 配置',
      s10ok: '✅ 判据：手机打开 https://<你的IP> 地址栏有锁、无警告，站点正常。',
      s10f1: '证书装不上 → 回第 9 步确认 acme.sh --list 里有这条再装。',
      s10f2: 'reload 失败 → nginx -t 看哪行错，多半是证书路径不对（应为 /etc/nginx/ssl/ip.crt）。',
      s11title: '添加到主屏幕',
      s11note: '手机浏览器菜单里选「添加到主屏幕」',
      s11ok: '✅ 判据：主屏出现图标，点开全屏、无地址栏。',
      s11f1: '没有「添加到主屏幕」→ 必须 https 打开（http 不支持 PWA）。',
      doneTitle: '已经装好了？',
      doneText: '服务器配好过 → 只需重复第 3 步「部署」，nginx、证书、自动续期都是一次性动作，不必重做；地址或域名换了才需要重签证书。'
    },
    /* #137 消息档位：与移动端「显示档位」同一套四档与措辞（默认「精简」），排在「中转方式」下面。 */
    level: {
      title: '消息档位',
      hint: '手机端显示哪些消息',
      brief: '精简',
      noTools: '不显示工具调用',
      noThink: '不展示思考',
      all: '全部消息',
      saveFail: '没能保存消息档位，请重试'
    }
  },
} satisfies MessageTree

export const forkEn = {
  /* #139 device-preset entry in the built-in browser (hover text; preset names come from shared/device-presets.ts, shared by both sides). */
  browser: {
    devicePreset: 'Device preset'
  },
  settings: {
    /* Hover text (`title`) for the stock General rows: the original rows carry no description, these are added by the fork. */
    languageHint: 'Display language; applies immediately',
    themeHint: 'Color scheme, may follow the system',
    chatFontSizeHint: 'Font size of conversation text',
    closeToTrayHint: 'Keep the app in the system tray after closing the window',
    promptExtras: {
      methodGranularity: 'Method granularity',
      methodGranularityHint: 'Adds method-granularity rules to every turn: how long is too long (per language), split by business action, prove behaviour is unchanged after splitting',
      observabilityTracing: 'Observability',
      observabilityTracingHint: 'Adds observability rules to every turn: check the existing trace / log setup first, then trace a call chain by traceId or add minimal instrumentation',
      saveFailed: 'Could not save this switch; the config file was not written'
    },
    update: {
      checkHint: 'Check for a new version manually',
      acceptPreviewHint: 'When on, update checks include preview releases (in-app incremental updates apply to the Windows installer)',
      mirrorUrlHint: 'Leave empty to use GitHub directly; when set, the mirror is tried first and GitHub is used as fallback'
    },
    /* #144 web research (knowledge.network) settings section. Defaults: on / 3 / 30 / 24h (same as main). */
    knowledgeNetwork: {
      desc: 'Allow the model to propose web research when local material is insufficient; proposals require confirmation',
      enabled: 'Allow web research',
      enabledHint: 'When off, no web research is proposed and answers stay within local material',
      perTurnTasks: 'Tasks per turn',
      perTurnTasksHint: 'Maximum research questions per turn (1 to 5)',
      hourlyCap: 'Hourly cap',
      hourlyCapHint: 'Hourly limit on web research runs; further proposals stop once reached',
      cacheTtl: 'Cache lifetime (hours)',
      cacheTtlHint: 'How long results are cached; the same question is not researched again meanwhile'
    },
    import: {
      desc: 'Import conversations, providers, personas, memories and skills from the original Deva; only missing items are added and it can be run repeatedly',
      unavailable: 'This build isn’t wired for importing yet. Restart the app and try again.',
      source: 'Source data folder',
      sourceHint: 'Read-only; the original files are not modified',
      probing: 'Checking…',
      overview: 'In the original app',
      overviewHint: 'Includes built-in providers and personas; only your own additions are imported',
      gateRunning: 'The original Deva is running — quit it before importing.',
      gateNoSource: 'No original Deva data folder found. Perhaps you never used it.',
      recheck: 'Check again',
      reprobe: 'Refresh',
      run: 'Start import',
      runAgain: 'Import again',
      running: 'Importing…',
      runFailed: 'The import couldn’t start:',
      stepHint: 'Don’t quit while copying; anything already copied is skipped next time.',
      done: 'Import finished',
      doneWithFailures: 'Import finished with {n} failures',
      noop: 'Nothing new — {n} skipped (already imported before)',
      countCopied: '{n} added',
      countSkipped: '{n} skipped',
      countFailed: '{n} failed',
      showDetail: 'Details',
      hideDetail: 'Hide',
      moreDetail: '…and {n} more',
      failures: 'Failed items',
      failureCount: '{n} items',
      failureCountCapped: '{total} items, showing the first {shown}',
      failureExpand: 'Show all {n}',
      failureCollapse: 'Collapse to the first few',
      failureHint:
        'These items were not written. Memory failures are usually quota limits; delete a few memories you no longer need and import again to pick them up.',
      reason: {
        budget: 'Memory budget is full — delete a few old memories, then import',
        full: 'Memory entry limit reached — delete a few old memories, then import',
        tooLong: 'This memory entry is over the length limit — shorten it, then import',
        missingRoot: 'This project has no recorded path, so its memories were skipped',
        importedProviderMissing: 'The imported provider is missing from the config — import again to restore it',
        configWriteFailed: 'Couldn’t write the config (permission denied or disk full)',
        targetConfigUnreadable:
          'This app’s config can’t be read — no providers were imported, so your existing config stays untouched',
        linkFailed: 'Couldn’t create the link (permission denied)',
        targetWriteFailed: 'Couldn’t write to the destination (permission denied, disk full, or a bad path)',
        noEncryption: 'This machine can’t store keys — add them again in Settings > Models',
        targetBlocked: 'The destination is taken by a folder or file of the same name — nothing written',
        targetUnreadable:
          'Something with that name can’t be read (another app may have it open) — it was not overwritten',
        copyTruncated: 'The copy came out incomplete; the partial file was discarded — import again',
        sourceSecretsCorrupt:
          'The secrets file couldn’t be read, so no keys were imported. Add the keys again in Settings > Models',
        sourceSecretsUnreadable:
          'The secrets file may be in use by another app, so no keys were imported. Close whatever is using it, then import again',
        sourceMcpUnreadable:
          'The MCP config may be in use by another app, so no servers were imported. Close whatever is using it, then import again',
        sourceMcpCorrupt:
          'The MCP config couldn’t be read, so no servers were imported. Fix the upstream config, then import again',
        sourceMcpEnabledUnknown:
          'Imported, but whether it was on can’t be read. Enable it under Settings › Extensions if you need it',
        mcpWriteFailed: 'Couldn’t write the local MCP config (permission denied or disk full); this entry is lost after a restart',
        mcpUnsafeId: 'Its id contains a colon or separator, so it can’t be a config key. Rename it in the upstream Deva, then import',
        sourceConfigUnreadable:
          'The config file may be in use, so no providers were imported. Close whatever may be using it, then import again',
        sourceConfigCorrupt:
          'The config file couldn’t be read, so no providers were imported. Add them again in Settings > Models',
        sourceMemoryUnreadable:
          'The memory file may be in use, so this scope was not imported. Close whatever may be using it, then import again',
        sourceMemoryCorrupt:
          'The memory file couldn’t be read, so this scope was not imported. Fix the upstream memories, then import again',
        sourceDirUnreadable:
          'The folder couldn’t be read, so none of its data was imported. Check permissions, or close the app using it, then import again',
        sourceFileUnreadable: 'The file may be in use, so this item was not imported. Close whatever is using it, then import again',
        sourceNotAFile: 'A folder of the same name is in the way, so this item cannot be imported. Deal with it in the upstream Deva first',
        secretsWriteFailed: 'The key couldn’t be written to the local secrets file (permission denied or disk full)',
        secretsStoreUnreadable:
          'The local secrets file can’t be read (corrupted or in use). Nothing was written, so the other keys inside stay intact',
        avatarCopyFailed: 'The avatar couldn’t be copied — the persona itself was imported and is usable',
        sessionHistoryLocked:
          'This conversation is still running, so its history is locked. Import again after the turn finishes and it will be picked up; no data was lost',
        sessionMediaMissing:
          'The attachments aren’t ready yet. This conversation was left out so it wouldn’t end up with attachments that can’t be opened; import again once they finish'
      },
      secretNote: {
        noEncryption: 'This machine cannot save keys — {n} to add by hand',
        invalid: '{n} keys were empty or corrupt in the source',
        skipped: '{n} already present, kept yours',
        ignored: '{n} not applicable, ignored',
        failed: '{n} couldn’t be written',
        rekeyed: '{n} of them could not be used before and work now'
      },
      pluginManagedN: '{n} managed by a plugin, not imported',
      pluginManagedNOne: '1 managed by a plugin, not imported',
      pluginManagedHint:
        'A plugin creates and maintains these itself — they appear automatically once that plugin is installed, and should not be imported by hand. To change them, edit them in the plugin.',
      listColon: ': ',
      listSep: ', ',
      secretGroup: {
        noEncryption: 'Add by hand',
        invalid: 'Empty in source',
        skipped: 'Already present',
        ignored: 'Not applicable',
        failed: 'Write failed',
        rekeyed: 'Fixed now',
        pluginManaged: 'Managed by a plugin, not imported'
      },
      unrecoverable: {
        title: '{n} keys need to be entered again',
        hint: 'These were encrypted by the original app and cannot be read here. Add the matching keys again under Settings › Models and they will work — everything else was imported, no need to start over.',
        more: '{n} more',
        goSettings: 'Go to Settings › Models'
      },
      steps: {
        gate: 'Checking the original app',
        providers: 'Providers',
        secrets: 'API keys',
        personas: 'Personas',
        personaEnabled: 'Enabling personas',
        memories: 'Memories',
        skills: 'Skills',
        sessions: 'Conversations',
        mcp: 'MCP servers',
        assoc: 'Attachments',
        'assoc:media': 'Attachments (media)',
        'assoc:checkpoints': 'Attachments (rollback panels)',
        'assoc:subagents': 'Attachments (subagent records)',
        'assoc:toolResults': 'Attachments (tool results)',
        cache: 'Refreshing the conversation list',
        done: 'Finishing up',
        unknown: 'Whole run',
        config: 'Config write-back'
      },
      idWholeRun: 'Whole run',
      idDir: 'Target folder',
      idConfig: 'Config file',
      idUnsafeId: 'ID that can’t be used as a config key:',
      assoc: {
        media: 'Images',
        checkpoints: 'Checkpoints',
        subagents: 'Subagent records',
        toolResults: 'Tool results'
      },
      stat: {
        sessions: 'Conversations',
        providers: 'Providers',
        personas: 'Personas',
        memories: 'Memories',
        skills: 'Skills',
        attachments: 'Attachments'
      }
    }
  },
  cf: {
    /* #154 P1-3 delivery receipts: received → queued → read. */
    insert: {
      received: 'Received',
      queued: 'Queued',
      read: 'Read'
    },
    dialogPane: {
      title: 'Dialog'
    },
    dataPane: {
      title: 'Data'
    },
    updatePane: {
      title: 'Updates'
    },
    member: {
      waitReq: '{name} has a request card waiting for your confirmation',
      doneReq: 'Handled {name}’s request card',
      progressDoing: 'Working on “{task}”',
      progressDone: 'Finished “{task}”',
      progressUsed: '{time} elapsed'
    },
    /* #154 group chat: team-group create / convert / join entries and the empty-group hint (preview uses mock interactions). */
    group: {
      teamGroup: 'Team group',
      marker: 'Group',
      convert: 'Convert to team group',
      addTeam: 'Join team',
      emptyHint: 'This group has no members yet. Use “Join team” at the bottom-left of the composer to bring your team in.',
      repoTitleNew: 'New team group',
      repoTitleConvert: 'Convert this conversation to a team group',
      repoDesc: 'Pick a repository: team branches start from its dev branch, and each team gets its own worktree.',
      convertDesc:
        'Pick a repository: a new group session is created to lead the group, and this conversation becomes its first team. Its history and members stay, and it gets its own team/ branch.',
      manager: 'Group manager',
      managerTitle: 'Group manager (role: {name})',
      managerRole: 'Group manager role',
      managerRoleHint:
        'The group manager is this group session’s main agent: it assigns tasks and wraps up. Pick the role it runs as; its instructions and avatar follow that role.',
      repoCurrent: 'Current project',
      repoOther: 'Other repositories',
      repoPlaceholder: 'Or type the full path of a repository folder',
      repoEmpty: 'No repository available yet: open a project first, or type a repository folder above.',
      repoRequired: 'Pick a repository (the starting point for team branches).',
      repoConfirm: 'Use this repository',
      cancel: 'Cancel',
      createFailed: 'Could not create the team group. Please try again.',
      convertFailed: 'Could not convert to a team group. Please try again.',
      converted: 'Converted to a team group',
      convertedTeam: 'Converted to a team group: the conversation is now its first team',
      addTitle: 'Join team',
      addDesc: 'Create a new team, or bring existing conversations into the group as teams.',
      addTabNew: 'New team',
      addTabPull: 'Existing conversation',
      addNameLabel: 'Team name',
      addNamePlaceholder: 'Up to 16 characters, e.g. “Frontend”',
      addDutyLabel: 'Responsibility',
      addDutyPlaceholder: 'One line on what it owns, e.g. “Sidebar and conversation stream”',
      nameEmpty: 'Enter a team name (up to 16 characters, e.g. “Frontend”).',
      nameTooLong: 'Team names are at most 16 characters, without spaces or @ (e.g. “Frontend”).',
      nameBadChars: 'Team names cannot contain spaces or @ (e.g. “Frontend”).',
      nameDup: 'This group already has a team called “{name}”. Pick another name.',
      nameDupIdem: 'This group already has a team called “{name}”. Pick another name, or click “Join” to reuse the existing one without creating a second.',
      pickHint: 'Multi-select: each checked conversation becomes a team; its team name defaults to the conversation title and can be edited one by one.',
      pickCount: '{n} conversations selected',
      pickSubmit: 'Join {n}',
      joinedMany: '{n} teams joined',
      joinedMixed: '{n} teams joined, {m} of them were already in this group',
      joinedPartial: '{n} joined; {k} not joined: {reason}',
      renameTitle: 'Rename team',
      renameLabel: 'Team name',
      renameAction: 'Rename team',
      renameSubmit: 'Save',
      renameBusy: 'Saving…',
      renameDone: 'Renamed team “{from}” to “{to}”',
      renameFailed: 'Could not rename the team. Please try again.',
      renameUnsupported: 'Could not rename the team. Please try again.',
      addPullEmpty: 'No conversation can be pulled in: plain conversations are already in the group or archived.',
      addPullHint: 'Pulling it in keeps its history and moves its working folder to the new worktree in this group.',
      addSubmit: 'Join',
      addBusy: 'Joining…',
      addDone: 'Team “{name}” joined',
      addAlready: '“{name}” is already in this group; no duplicate worktree was created',
      addFailed: 'Could not join the team. Please try again.',
      summary: 'Summary',
      teamCount: '{n} teams',
      noTeam: 'No teams yet',
      working: 'Working',
      idle: 'Idle',
      teamTag: 'Team',
      expandTeams: 'Expand teams',
      collapseTeams: 'Collapse teams',
      teamWorkingN: '{n} busy',
      removeTeam: 'Remove team',
      removeTeamOf: 'Remove team {name}',
      removeTeamTitle: 'Remove team “{name}” from this group?',
      removeTeamMessage:
        'It moves back to the conversation list with its history, members and worktree intact. The group stays.',
      removeTeamBusyMessage:
        '“{name}” is working; removing it stops the current task. It moves back to the conversation list with its history, members and worktree intact. The group stays.',
      dissolve: 'Dissolve group',
      dissolveTitle: 'Dissolve group “{name}”?',
      dissolveMessage:
        'The group is deleted and its {n} teams move back to the conversation list, keeping their history, members and worktrees.',
      dissolveNoTeam: 'The group is deleted. It has no teams yet, so no other conversation is affected.',
      teamTagTitle: 'Team “{name}” in group “{group}”',
      waitingYou: 'Waiting for you',
      failed: 'Failed',
      waitingHint: 'This team is waiting for you; open it to jump to its pending card',
      failedHint: 'Last task failed; click retry',
      stopTeam: 'Stop',
      stopTeamOf: 'Stop team {name}',
      stopTeamTitle: 'Stop team “{name}”?',
      stopTeamMessage:
        'Its current turn is aborted and its background tasks are stopped too. Stopping is not removing: the team stays in the group and can be given work again.',
      stopTeamBusyMessage:
        '“{name}” is working. Its current turn is aborted and its background tasks are stopped too. Stopping is not removing: the team stays in the group.',
      stopFailed: 'Could not stop team “{name}”. Please try again.',
      stoppedNoTask: 'Stopped “{name}”; it had no task running',
      stoppedAll: 'Stopped “{name}”; background tasks {stopped}/{total} stopped',
      stoppedSome: 'Stopped “{name}”; {remaining} of {total} background tasks still running',
      retryTeam: 'Retry',
      retryTeamOf: 'Retry team {name}',
      retryText: 'Please retry the last task: {task}',
      retrySent: 'Sent the retry task to “{name}”',
      retryFailed: 'Could not send the retry to “{name}”; check the model settings and try again.',
      respondLine: 'Will respond: {who}',
      respondDirect: '{names} (directly mentioned)',
      respondManager: '{name} dispatches (no team directly mentioned)',
      respondMissing: 'Unavailable: {names} (no worktree)',
      settings: 'Group settings',
      settingsTitle: 'Group settings',
      groupNameLabel: 'Group name',
      groupNamePlaceholder: 'Name of this team group',
      repoLabel: 'Repository (start of team branches)',
      managerNow: 'Current group manager role: {name}',
      teamsLabel: 'Teams',
      removeTeamHint:
        'Removing a team only takes it out of this group: the conversation, history and worktree are kept; you can clean up the worktree separately later.',
      settingsSave: 'Save',
      settingsSaving: 'Saving…',
      settingsSaved: 'Group settings saved',
      settingsFailed: 'Could not save group settings. Please try again.',
      personaUnsupported: 'Could not change the group manager role. Please try again.',
      dropJoinTitle: 'Bring “{name}” into this group',
      dropJoinMessage:
        'It becomes a team in this group: pick a name (up to 16 characters, no spaces or @, unique within the group).',
      dropJoinLabel: 'Team name',
      dropJoinConfirm: 'Add to group',
      dropJoinBusy: '“{name}” is working; wait until it stops before adding it to a team.',
      dropJoinFailed: 'Could not add the team. Please try again.',
      membersFull: 'This group already has the maximum {n} teams (raise the limit in group settings).',
      teamLimitLabel: 'Team limit',
      teamLimitHint: 'How many teams this group can hold (1 to {max}, default 3)',
      teamLimitInvalid: 'Team limit must be a whole number from 1 to {max}.',
      teamLimitUnsupported: 'Could not change the team limit. Please try again.',
      cleanupWorktree: 'Clean up worktree',
      cleanupTitle: 'Clean up this team’s worktree?',
      cleanupMessage:
        'The worktree directory is removed (uncommitted changes are lost); the branch is kept. History and the conversation are not affected.',
      cleanupDone: 'Worktree cleaned up',
      cleanupDoneKept: 'Worktree cleaned up; the branch is kept',
      cleanupFailed: 'Could not clean up the worktree. Please try again.'
    },
    /* #196 Settings › Data › export logs (runtime log zip for troubleshooting). */
    logExport: {
      title: 'Export logs',
      hint: 'Bundle the last 3 days of runtime logs (redacted) for troubleshooting',
      btn: 'Export logs',
      exporting: 'Exporting…',
      done: 'Exported: {path}',
      failed: 'Could not export logs, please try again'
    },
    modelRoster: {
      title: 'Models overview',
      mainRole: 'Main conversation',
      scopeNote: 'The global default model is not changed.',
      entry: 'Models overview',
      filterAll: 'All {n}',
      filterInvalid: 'Broken only {n}',
      runningCount: '{n} running',
      clearSelection: 'Clear selection',
      selectedCount: '{n} selected',
      selectedHidden: ', {n} outside the filter',
      batchLabel: 'Set all to',
      batchPlaceholder: 'Pick a target model',
      fill: 'Apply to selected',
      colSelect: 'Select',
      colObject: 'Object',
      colCurrent: 'Current model',
      colTarget: 'Change to',
      selectAllAria: 'Select every switchable object in the current filter',
      rowSelectAria: 'Select {name}',
      rowTargetAria: 'Target model for {name}',
      keepUnchanged: 'Keep unchanged',
      followDefault: 'Follow default',
      followDefaultActual: 'Using {model}',
      running: 'Running',
      runningNote: 'Switchable once it finishes',
      runningTitle: 'Running now, switchable once it finishes',
      kindShort: {
        missing: 'Model removed',
        disabled: 'Provider off',
        'model-disabled': 'Model off',
        malformed: 'Bad config',
        nokey: 'No API key',
        keyunreadable: 'Key unreadable'
      },
      pendingApply: 'Pending',
      resultChanged: 'Switched',
      resultFailed: 'Could not save; the old model is unchanged',
      resultUnchanged: 'Unchanged',
      apply: 'Apply changes',
      applyN: 'Apply {n} changes',
      applying: 'Switching models…',
      pendingN: '{n} pending',
      restKept: ', the other selected objects stay unchanged',
      selectPrompt: 'Pick a target model for the selected objects',
      nothingSelected: 'Unselected objects stay unchanged',
      summaryDone: 'Switched {n}.',
      summaryPartial: 'Switched {n}, {m} failed. Successful ones were kept.',
      summaryRetry: 'Switched {n}; previously succeeded objects were not resubmitted.',
      retry: 'Retry failed',
      emptyInvalid: 'No broken models. All models are usable.',
      viewAll: 'View all',
      close: 'Close',
      noCandidates: 'No usable models. Add and enable one in Settings › Models first.',
      autonomyTitle: 'Let AI switch member models on its own',
      autonomyDesc: 'Allow AI to pick and switch member models by task',
      autonomyOffNote: 'Turning it off stops new switches; models already switched are kept',
      autonomySaveFailed: 'Could not save the switch. Try again.',

    },
    /* #201 member handoff reporting: the Settings row only sets the default for new conversations;
       the three-state item in a conversation's menu is the one that applies. It only covers task handoff,
       not discussion-phase messages (members still speak directly as their own team). */
    wakeReport: {
      defaultLabel: 'New conversations report back to the main agent',
      defaultLabelHint: 'Default for new conversations: whether member handoffs report back to the main agent',
      defaultSaveFailed: 'Could not save the default. Try again.',
      section: 'Member handoff reporting',
      follow: 'Follow the default (currently {state})',
      stateOn: 'on',
      stateOff: 'off',
      saveFailed: 'Could not save the switch. Try again.'
    },
    backup: {
      intro: 'Restore your data after a clean reinstall',
      exportTitle: 'Export backup',
      exportDesc: 'Covers conversations, attachments, personas, memories, skills, settings and scheduled tasks',
      plainWarning: 'Keys in plain text',
      exportBtn: 'Export to file',
      exportPreparing: 'Preparing…',
      exportScanning: 'Scanning files ({done} so far)…',
      exportHashing: 'Verifying contents {done}/{total}…',
      exporting: 'Packing {done}/{total}…',
      exportDone: 'Exported: {path}',
      exportFailed: 'Export failed: not enough disk space',
      restoreTitle: 'Restore from backup',
      restoreDesc: 'A backup of the current data is saved before restoring',
      chooseBtn: 'Choose backup file…',
      restoreBtn: 'Restore',
      overwriteConfirmBtn: 'Overwrite and restore',
      restoring: 'Restoring ({step} {done}/{total})…',
      restoreDone: 'Restore complete: {files} files, {secrets}.',
      restoreRestart: 'Restart the app so every change takes effect.',
      restoreFailed: 'Restore failed',
      notABundle: 'This is not a backup file created by this app',
      overwriteWarn: 'This will overwrite your current data',
      containsSecrets: 'This bundle contains keys. They will be restored automatically — no need to re-enter them.',
      kvExportedAt: 'Exported at',
      kvFiles: 'Contents',
      kvAppVersion: 'Exported by',
      kvSecrets: 'Keys',
      yes: 'included (plain text)',
      no: 'not included',
      excludedNote: 'These derived items are not restored (they are rebuilt automatically): {list}',
      secretsAbsent: 'no keys in this bundle',
      secretsNoEncryption: 'no encryption available on this machine — keys were not restored, please re-enter them in Settings',
      secretsRestored: '{n} keys restored',
      restoreBackupAt: 'The data you replaced was backed up to: {path} (copy it back if the restore was wrong)',
      restoreRelinked: '{n} external links reconnected',
      restoreDowngraded: '{n} items pointed at external folders that no longer exist and were restored as independent copies (no longer linked to the outside repo): {list}',
      restoreUnrecovered: '{n} items were NOT restored: they pointed at external folders, and neither the folder nor the bundle had their content, so only empty folders remain. Re-mount them or copy the content back by hand: {list}',
      restoreIncomplete: '{n} items were only partially restored; they work but are missing content (each entry shows "missing/total"): {list}',
      restoreIncompleteTruncated: 'Note: some of those gaps were already there at export time rather than caused by a damaged bundle. {why}. Exporting again and picking the important folders can fill them in.',
      restoreDirsFailed: '{n} empty folders could not be recreated (usually because a file with the same name is in the way): {list}',
      truncatedTooBig: 'those folders exceeded the size limit during export',
      truncatedTooMany: 'those folders exceeded the file-count limit during export',
      truncatedUnreadable: 'those folders could not be read during export (most likely a permissions problem)',
      restoreCorruptSecrets: 'Your previous key store could not be read (the file was corrupt), so it was renamed instead of overwritten and kept at: {path}. You can salvage it there, or delete it to let the app create a fresh one.',
      restoreConfigStale: 'Config reload failed ({msg}); what you see may still be the old config. Restart the app to apply.'
    },
    antiHandroll: {
      label: 'Quality guardrails',
      hint: 'Built-in checks before writing files and committing, applied by level',
      levelOff: 'Off',
      levelStandard: 'Standard',
      levelStrict: 'Strict',
      descOff: 'Off by default; pick Standard or Strict above to turn it on, and you then get a validated context brief before files are written, baseline comparison before UI edits, four-section plans, acceptance criteria before Building, and your confirmation before committing',
      descStandard: 'Validated context brief before writing files; baseline comparison before UI edits; four-section plans; acceptance criteria required before Building; the commit gate follows Approval',
      descStrict: 'Stricter than Standard: each plan section at least 20 characters; at least one Review round in this session before linking a commit',
      saveFailed: 'Could not save this level; the config file was not written',
      approvalLabel: 'Approval',
      approvalManual: 'Manual',
      approvalAssisted: 'Trust-driven (default)',
      approvalAuto: 'Looser',
      approvalOff: 'No gating',
      approvalDescManual: 'Every gate waits for manual confirmation; most frequent',
      approvalDescAssisted: 'Routine small edits pass by trust score; large edits, weak models or recent rework ask for research or confirmation',
      approvalDescAuto: 'Higher threshold: almost everything passes, only hard safety red lines are blocked',
      approvalDescOff: 'No quality or research confirmation cards and the commit gate does not block; the guardrail level still applies'
    },
    wt: {
      paneTitle: 'Worktrees',
      paneHint: 'Each worktree is a separate folder with its own dependencies; changes do not affect each other',
      rootLabel: 'Root folder',
      rootHint: 'All worktrees are created under this folder',
      rootDefault: 'Default',
      rootModified: 'Modified',
      rootChange: 'Change',
      rootReset: 'Reset to default',
      rootOpen: 'Open',
      rootSave: 'Save',
      rootCancel: 'Cancel',
      rootLoadFailed: 'Could not read the root folder',
      rootSaveFailed: 'Could not save the root folder',
      rootOutsideBadge: 'Outside current root',
      rootOutsideNote: 'Cannot create here; to use this folder as the root, change it above',
      refresh: 'Refresh',
      empty: 'No worktrees yet. Pick "separate worktree" when starting a new chat to create one.',
      loadFailed: 'Could not load worktrees: {msg}',
      storeUnreadable: 'The worktree record file could not be read, so this is not the full list. Try again from Settings.',
      notWired: 'This action is not wired up yet',
      detached: 'detached HEAD',
      unmanagedTitle: 'Registered in git but not created by Deva',
      unmanagedHint: 'Shown for reference only; no actions apply.',
      baseLabel: 'from {label}',
      lockedBy: '{label} is running git in this folder',
      mergeInProgress: 'Merge in progress, {n} conflicts left',
      sizePending: 'Measuring…',
      sizeUnknown: 'Size unknown',
      noSession: 'No linked chats',
      sessionCount: '{n} chats',
      sharedWrite: 'Concurrent writers',
      dirtyMeta: '{n} uncommitted changes',
      dirtyUnknown: 'Changes unknown',
      dirtyClean: 'No uncommitted changes',
      memoryShared: 'Shares project memory with the main repo {repoRoot}',
      rebuild: 'Rebuild',
      rebuildDone: 'Worktree rebuilt',
      revealFailed: 'Could not open this folder (it may be outside the trusted roots); retry from the merge panel or the worktree list.',
      rebuildFail: {
        notFound: 'This worktree record no longer exists.',
        dirExists: 'The folder still exists ({path}), so there is nothing to rebuild. To reset it, remove it first and then rebuild.',
        branchMissing: 'Branch {branch} is gone. Rebuilding would create a new branch of the same name, so you need to decide how to handle the branch first.',
        installing: 'Dependencies are installing; wait for it to finish or fail before rebuilding.',
        addFailed: 'git worktree add failed; see the log.',
        verifyFailed: 'It was created, but the read-back check did not match (folder / branch / git entry); verify it manually before use.'
      },
      state: {
        ok: 'Healthy',
        dirMissing: 'Worktree folder is missing',
        prunable: 'Worktree folder is missing (git entry can be cleaned up)',
        branchMismatch: 'Switched to {actual}, no longer on {branch}'
      },
      deps: {
        pending: 'Dependencies pending',
        installing: 'Installing',
        ready: 'Dependencies ready',
        failed: 'Dependency install failed',
        skipped: 'No dependencies needed',
        retry: 'Retry install',
        stillUsable: 'The chat is still usable; only pnpm / npm style commands will fail.',
        retryReason: {
          'not-found': 'This worktree no longer exists.',
          'already-installing': 'Dependencies are installing; check again when this run finishes.',
          'no-lockfile': 'No lockfile, so there is nothing to install.',
          'unsupported-language': 'This is not a Node project, so Deva will not install dependencies for it.',
          'write-failed': 'Could not write the record. Refresh the list and try again.',
          error: 'Could not start the install; try it again.'
        }
      },
      remove: {
        title: 'Remove worktree',
        installing: 'Dependencies are installing; wait for it to finish or fail.',
        prune: 'Remove git entry',
        pruneHint: 'Deletes no files (the folder is already gone); only cleans the git entry.',
        branchKept: 'Branch {branch} is kept.',
        confirm:
          'Remove this worktree?\n\n· Its folder and everything inside will be deleted, uncommitted changes included. This cannot be undone.\n· Branch {branch} and the commits on it are kept, so you can carry on from it later.\n\n{path}',
        branchAsk: 'What about branch {branch}?',
        branchAskBody:
          'Branch {branch} is kept by default — its commits stay, and you can switch back to it or work on it later.\n\nOnly pick “Delete the branch too” if you are sure you no longer want those commits.',
        branchDelete: 'Delete the branch too',
        branchKeep: 'Keep the branch',
        dirtyTitle: 'Uncommitted changes',
        dirtyConfirm: 'This worktree has {n} uncommitted changes. Removing it will discard them for good. Continue?',
        force: 'Remove anyway',
        failed: 'Could not remove the worktree',
        done: 'Worktree removed',
        pruneDone: 'Git entry cleaned up'
      },
      merge: {
        merge: 'Merge',
        title: 'Merge back into {target}',
        blocker: {
          targetNotSet: 'Cannot merge yet: no target branch is set. Pick one in the merge panel.',
          sourceMissing: 'Cannot merge yet: the worktree folder no longer exists.',
          sourceBranchChanged: 'Cannot merge yet: this worktree is no longer on its original branch.',
          installing: 'Cannot merge yet: dependencies are still installing.'
        },
        resolve: 'Resolve conflicts',
        close: 'Collapse',
        noTarget: 'no target',
        check: {
          C1: 'Uncommitted changes in this worktree',
          C2: 'This worktree is still on its own branch',
          C4: 'The target branch is still where it was',
          C5: 'Your changes do not overlap this merge'
        },
        reason: {
          dirty: 'This worktree has {n} uncommitted changes. They will not be merged (merge only takes committed work).',
          branchChanged: 'This worktree is no longer on {branch} (now {actual}).',
          busy: 'The target folder still has an unfinished git operation ({op}). Finish or abort it first.',
          sourceMissing: 'The worktree folder no longer exists, so this check cannot run.',
          notCheckedOut: 'Branch {branch} is not checked out in any folder, so it cannot be merged into. Check it out somewhere first.',
          overlap: '{n} files have uncommitted changes in the target folder; merging would overwrite them.',
          unknown: 'This check cannot be decided ({path} is unreadable).'
        },
        targetNotSet: 'No merge target yet. Pick a local branch as the target.',
        pickTarget: 'Pick a target branch',
        useTarget: 'Set as target and merge',
        upToDate: 'The target branch already contains every commit from this worktree; nothing to merge.',
        success: 'Merged into {target}',
        successSha: 'Merge commit {sha}',
        showOutput: 'Show git output',
        hideOutput: 'Hide git output',
        behind: 'Merged; this worktree has since gained {n} new commits that are not merged yet — you can merge again.',
        again: 'Merge again',
        conflict: 'The merge has conflicts you need to resolve',
        failed: 'Merge failed',
        overlapTitle: 'These {n} files have uncommitted changes in the target folder; merging would overwrite them:',
        stashThenMerge: 'Stash them, then merge',
        iWillHandle: 'I will handle it in a terminal',
        iWillHandleHint: 'In the target folder run git status first, then commit or stash on your own and merge again.',
        cancel: 'Cancel',
        abortFailed: 'Could not abort the merge',
        aborted: 'Merge aborted, conflicts cleared',
        copyAbort: 'Copy abort command',
        copied: 'Copied to clipboard',
        copyFailed: 'Copy failed — select the command and copy it manually',
        retry: 'Try again',
        stashUnstaged: 'Your changes are back, but {n} files went from staged to unstaged; run git add again if you need them staged.',
        stashPopConflict: 'Your changes are back but have conflicts, and the stash entry is kept (you can git stash pop again).',
        abortMerge: 'Abort merge',
        openTerminal: 'Open target folder in a terminal',
        copyCommand: 'Copy git command',
        reveal: 'Show in file manager'
      },
      reveal: 'Show in file manager'
    },
    /*
     * Failure reasons for the "New workspace" start-point picker (redesign/NewWorktreePicker.tsx).
     * Moved here from messages.ts on 2026-11-27 — fork.ts is where fork-only strings belong,
     * and leaving them in messages.ts means resolving conflicts in the same big file on every
     * upstream merge. The renderer builds the key dynamically (`cf.wtpick.reason.${reason}`),
     * so moving them needs no code change.
     */
    wtpick: {
      reason: {
        'not-a-repo': 'This folder is not a git repository. Pick a folder that is.',
        'bad-base': 'That start point is invalid; pick another branch or commit.',
        'bad-branch': 'That start point cannot be used as a branch name. Pick another.',
        'branch-exists': 'That branch name already exists. Pick another.',
        'path-exists': 'That folder already exists; it will not be overwritten or deleted. Pick another path.',
        'path-too-long': 'Path too long, over the 180 character limit. Use a shorter one.',
        'path-inside-repo': 'A worktree cannot live inside the repository. Pick another location.',
        'path-outside-root': 'A worktree must live inside the current worktree root. Change it in Settings > Workspace.',
        'slug-collision': 'That name clashes with an existing worktree. Pick another.',
        'no-git': 'git was not found; install it first.',
        error: 'The check could not finish. Try again.',
        /* The five codes `create` raises itself (precheck codes are passed through above).
           Without these the UI falls back to the raw code, e.g. `mkdir-failed`. */
        'needs-confirm': 'This action needs confirmation first.',
        'record-write-failed': 'The worktree was created but the record was not written. Refresh the list, then retry.',
        'mkdir-failed': 'Could not create the folder; check disk space and write permission.',
        'add-failed': 'git could not create the worktree, possibly due to disk space or permission.',
        'verify-failed': 'It was created but failed verification and cleanup was attempted. Check its state in Settings > Workspace.'
      }
    },
    /* Member handoff report card (W4, features/chat/MemberReportCard.tsx). */
    hf: {
      kind: 'Member handoff',
      did: 'Did',
      hit: 'Hit',
      fix: 'Fixed',
      checks: 'Checks',
      links: 'Source links',
      pending: 'To handle',
      done: 'Done',
      merged: 'Merged',
      held: 'Held',
      mergeable: 'Safe to merge',
      notMergeable: 'Better not merge yet',
      noVerdict: 'Waiting for it to read the changes',
      diffToggle: 'See what it read',
      merge: 'Merge',
      hold: 'Not now',
      jump: 'Open its session',
      receiptMerge: 'Recorded: merge',
      receiptHold: 'Recorded: hold, left in the workspace',
      decidedAlready: 'This one has already been decided',
      decideFailed: 'Could not find this handoff; the conversation may have changed',
      decideCompacting: 'This conversation is being compacted; try again once it finishes'
    },
    /* Items overview (redesign/ItemsOverviewPane.tsx): reads chats and the board both,
       so it does not live under `cf.board.*`. */
    items: {
      /* Recent items (#76 fact activity stream): the three groups are cut by the main process; the UI only picks labels. */
      title: 'Recent items',
      window: 'Cards and chats active in the last {n} days',
      stateDoing: 'Doing',
      statePrep: 'Up next',
      stateDone: 'Done',
      empty: 'Nothing in progress recently. Once you hand something to a chat, it shows up here.',
      loadFailed: 'Could not load the overview.',
      retry: 'Retry',
      more: '{n} more',
      cardCount: '{n} cards',
      sessionCount: '{n} chats',
      refsCards: 'Linked cards',
      refsSessions: 'Linked chats',
      running: 'Running',
      chipTodos: 'List',
      today: 'today',
      daysAgo: '{n}d ago',
      createdToday: 'created today',
      createdDaysAgo: 'created {n}d ago',
      viaClosed: 'Closed',
      viaMember: 'Member checked out',
      otherReasons: 'Also'
    },
    /* Change log (#113, `redesign/ReleaseSummaryPane.tsx`): what shipped since the last release,
       what's half-done, which cards were created, and any uncommitted changes. Fork-only. */
    release: {
      entry: 'Change log',
      title: 'Since last release',
      tabItems: 'Items',
      tabCards: 'Cards',
      baseNone: 'No baseline to compare',
      baseTag: 'Since {name}',
      ahead: '{n} commits ahead, on {branch}',
      secLines: 'Feature lines',
      secIncomplete: 'Unfinished categories',
      secHalf: 'Half-done',
      secNew: 'New cards',
      secUncommitted: 'Uncommitted',
      emptyLines: 'No new commits since the last release.',
      emptyHalf: 'No half-done cards.',
      emptyNew: 'No new cards.',
      emptyUncommitted: 'No uncommitted changes.',
      emptyGroup: 'None',
      uncommittedStat: '{files} files, +{add} / -{del} lines',
      commitsCount: '{n} commits',
      draft: 'Draft',
      closedAt: 'Closed {date}',
      newAt: 'Created {date}',
      cardMissing: '#{seq} no longer exists',
      warnTitle: 'Unfinished categories before release',
      incompleteReq: 'Category #{seq} “{title}”',
      incompleteLead: '{req} has {n} unfinished work items:',
      incompleteShelved: '{n} more shelved',
      expandIncomplete: 'Show unfinished work items',
      collapseIncomplete: 'Hide unfinished work items',
      incompleteOpen: '{n} unfinished',
      incompleteStats: '{delivered} delivered, {dropped} cancelled',
      parentReq: 'Parent category #{seq}',
      kindReq: 'Requests',
      kindBug: 'Bugs',
      kindCategory: 'Categories',
      loadFailed: 'Could not load the release summary.',
      retry: 'Retry'
    },
    /* Board (redesign/BoardPane.tsx). Fork-only: upstream has no such surface. */
    board: {
      tab: 'Board',
      title: 'Board',
      collapseSide: 'Collapse filter panel',
      expandSide: 'Expand filter panel',
      subAll: 'All',
      subReq: 'Requests',
      subBug: 'Bugs',
      /* The old four mutually-exclusive filters were replaced by four stackable
         dimensions: search + stale + missing + drafts. "Assigned to me / Created by me"
         were removed per the user's decision, and owner is no longer shown on cards,
         so filterMine / filterCreated / owner / unassigned were dropped too. */
      filterDrafts: 'Drafts',
      draftsAll: 'All',
      draftsOnly: 'Drafts only {n}',
      projectLabel: 'Project',
      projectDefaultName: 'Default project',
      kindLabel: 'Type',
      searchPlaceholder: 'Search titles, comments, tags',
      filterStale: 'Stale',
      staleNone: 'Any',
      staleOver: 'Over {n} days',
      staleDays: '{n} days',
      staleTitle: 'Has been in this column for {n} days',
      filterMissing: 'Missing',
      missingNone: 'Any',
      missingNoComment: 'No comment',
      gapsPrefix: 'Missing on this card: {list}',
      gapsSep: '; ',
      gapsMore: ', and {n} more',
      gap_no_decision: 'no decision yet',
      gap_no_milestone: 'no milestone yet',
      gap_no_verification: 'no verification record',
      gap_no_commit: 'closed with no commit',
      gap_column_mismatch: 'column and records disagree',
      gap_stale: 'no new record for a long time',
      gapBadge: 'Missing records',
      gapBadgeTitle: 'This card is missing some records it should have; open it for details',
      blockRecent: 'This section was last updated {date}',
      blockBehindOne: 'This section was last updated {date}, 1 day behind the card',
      blockBehind: 'This section was last updated {date}, {n} days behind the card',
      blockStale: 'This section was last updated {date}, no updates for 7+ days',
      blockStaleTitle: 'No updates for {n} days',
      blockNoRecords: 'No records in this section yet',
      blockLastOp: 'Last action {date}',
      blockLastOpTitle: 'This is the card-wide last-updated time, not a timestamp of the description alone',
      reopen: 'Reopen',
      reopened: 'Reopened to To clarify',
      /* 已结项卡重新打开：回到结项时那一列，文案带列名。 */
      reopenedToColumn: 'Reopened, back to {col}',
      reopenFailed: 'Could not reopen; the card may have changed',
      moveToTrash: 'Move to trash',
      movedToTrash: 'Moved to trash',
      cardMenu: 'More actions',
      moveToCancel: 'Move to cancelled',
      movedToCancel: 'Moved to cancelled',
      trashConfirm: 'Trashed cards can be restored for 30 days, then they are removed automatically.',
      archiveEntry: 'Closed & trash',
      archiveTitle: 'Closed & trash',
      tabClosed: 'Closed',
      tabTrash: 'Trash',
      closedEmpty: 'No closed cards yet',
      closedEmptyHint: 'Cards you close in the Building column show up here',
      trashEmpty: 'Trash is empty',
      trashEmptyHint: 'Cards moved to trash from the card detail stay here for 30 days',
      remainingDays: '{n} days left',
      restoreDiscarded: 'Restore',
      trashedRestored: 'Restored to its original column',
      trashRestoreFailed: 'Could not restore this card',
      closedAtMeta: 'Closed {at}',
      trashedAtMeta: 'Trashed {at}',
      wasColumn: 'Was in: {col}',
      emptyCol: 'No cards yet',
      /* ── 工作项（work items）── 与中文侧同一批键，术语对应：归类 = category，工作项 = work item。 */
      kidsProgress: '{done}/{total} done',
      kidsDropped: '{n} dropped',
      kidsShelved: '{n} shelved',
      kidPending: 'Not started',
      kidDoing: 'In progress',
      kidDone: 'Done',
      kidDropped: 'Dropped',
      kidShelved: 'Shelved',
      kidShelvedFrom: 'Shelved (was: {state})',
      kidShelve: 'Shelve',
      kidUnshelve: 'Unshelve',
      kidStateMenu: 'Change state',
      kidsTab: 'Work items',
      kidsEmpty: 'No work items yet',
      categoryGroup: 'Groups',
      filtersLabel: 'Filters',
      filtersActive: '{n} filters active',
      addKid: 'Add work item',
      categoryTag: 'Category',
      addCardType: 'Create',
      addCardTypeItem: 'Item',
      addCardTypeCategory: 'Category',
      categoryBackToDetail: 'Back to #{seq}',
      categoryBoardView: 'Board view',
      categoryOpenDetail: 'Category details',
      categoryBackAll: 'All items',
      viewTabsLabel: 'Main view',
      viewItems: 'Items board',
      viewCategories: 'Category board',
      workspaceItems: 'Items board',
      backToItems: 'Back to items board',
      backToCancelled: 'Back to cancelled',
      searchCategories: 'Search groups',
      retryLoad: 'Retry loading',
      loadingItems: 'Loading board',
      loadFailed: 'Could not load the board',
      loadFailedHint: 'The connection may be interrupted or the main process unavailable. Your current project and filters are kept.',
      archiveLoadFailed: 'Could not load the archive',
      detailRegion: 'Card details',
      inspectionRegion: 'Card details inspection panel',
      emptyBoardHint: 'Click "New card" to create the first one',
      clearSearch: 'Clear search',
      cancelEmpty: 'No cancelled cards yet',
      cancelEmptyHint: 'Cards moved to Cancelled appear here',
      expandDetail: 'Open full details',
      categoryBoardEmpty: 'No categories yet. Click "New" and pick "Category".',
      categorySearchEmpty: 'No matching groups',
      categoryNoKids: 'Not broken down',
      categoryLastActivity: 'Last active {at}',
      kidBelongsTo: 'Under {card}',
      categoryKids: '{n} work items',
      catdKidsCount: '{n} work items',
      catdKidsPane: 'Work items',
      catdKidsEmpty: 'No work items yet — use "Add work item" above',
      catdKidsEmptyReadOnly: 'This category has no work items',
      catdAddTitle: 'Add work item',
      catdSearch: 'Search existing cards…',
      catdExisting: 'Existing cards',
      catdInOther: 'In #{seq}',
      catdAddN: 'Add {n}',
      catdAddOne: 'Add',
      catdOr: 'or',
      catdCreateNew: 'Create a new work item',
      catdNoCandidates: 'No cards to add here. Create one?',
      catdNoMatch: 'No matching cards',
      catdCancel: 'Cancel',
      catdAddDone: 'Added {n} work items',
      categoryProgressParts: '{delivered}/{total} delivered · {dropped} cancelled',
      categoryStatusOpen: '{n} open',
      categoryStatusBacklog: '{n} not started',
      categoryStatusShelved: '{n} shelved',
      categoryStatusDone: 'Ready to close',
      categoryStatusClosed: 'Closed',
      categoryStatusJoin: '{a}, {b}',
      categoryJump: 'Open #{seq} to see this group',
      categoryEmpty: 'No matching requests in this group',
      categoryKindEmpty: 'Nothing of this type here — switch back to check the other type',
      categoryNoKidsHint: 'No work items in this category yet. Open "Category details" to add some.',
      categoryAll: 'All',
      writeConflictTitle: 'Board not saved: the file on disk was changed outside the app',
      writeFailedTitle: 'Board not saved',
      reloadFromDisk: 'Reload board',
      reloadFailed: 'Could not reload the board',
      more: 'More',
      detachFromCategory: 'Move out of group',
      detachDone: 'Moved out of the group — it is a standalone request now',
      detachFailed: 'Could not move this card out of the group',
      dissolveCategory: 'Dissolve group',
      dissolveConfirm:
        '{n} requests will become standalone requests; the group card itself stays as a regular request. Continue?',
      dissolveDone: 'Group dissolved — {n} requests are standalone now',
      dissolveFailed: 'Could not dissolve this group',
      assignDone: 'Moved under #{seq} {title}',
      assignFailed: 'Could not change which group this card belongs to',
      createFailed: 'Could not create this card',
      kidStateFailed: 'Could not change this work item state',
      featurePointsTab: 'Features',
      featurePointsEmpty: 'No feature points yet',
      featureProgress: '{done}/{total}',
      featureAdd: 'Add a feature point',
      featureEmptyAction: 'Add',
      featureDrop: 'Not doing',
      featureDropReason: 'Why not (optional)',
      featureRestore: 'Restore to to-do',
      featureDelete: 'Delete this feature point',
      featureEditHint: 'Click to edit',
      emptyBoard: 'No cards on this board yet',
      /* Three stackable filter conditions cannot be named in one sentence
         ("search for key AND over 7 days AND no report"), so this just says
         nothing matched and offers one way out: clear the filters. */
      emptyFilter: 'No matching cards',
      emptyFilterHint: 'Clear the filters to see every card on this board',
      clearFilters: 'Clear filters',
      newCard: 'New card',
      draftTag: 'Draft',
      draggedTag: 'Moved by hand, unconfirmed',
      comments: 'Comments',
      ownerPlaceholder: 'Leave empty and nobody is assigned',
      confirmDraft: 'Confirm as established',
      discardDraft: 'Discard',
      confirmColumn: 'Keep in this column',
      columnConfirmed: 'Kept in this column',
      advance: 'Move to {col}',
      advanced: 'Moved to {col}',
      back: 'Back to board',
      backToParent: 'Back to parent',
      backToArchive: 'Back to archive',
      openArchiveDetail: 'View details',
      /* Detail fields (added per the user's eight decisions). */
      fieldPriority: 'Priority',
      fieldStale: 'Stalled',
      fieldActivity: 'Last activity',
      fieldTags: 'Tags',
      fieldDescription: 'Description',
      descriptionPlaceholder: 'What this card should do, and why',
      descDone: 'Done',
      descCancel: 'Cancel',
      draftCannotDrag: 'Confirm a draft card first before dragging it to another column',
      tagPlaceholder: 'Add tag, separate multiple with commas',
      tagBatchNote: 'Add several at once with commas, semicolons, or 、',
      tagRemove: 'Remove this tag',
      tagAdd: 'Tag',
      tagMore: 'Show all tags',
      attachReadFailed: 'Could not read that file, try another one',
      detailSaveFailed: 'Could not save this change; the board is unchanged. Fill it in again and save',
      fieldStatus: 'Status',
      fieldSession: 'From',
      priUnset: 'Not set',
      unitDay: 'd',
      metricKidsDone: 'Work items done',
      metricDecisionsPending: 'Decisions to confirm',
      rich: {
        toolbar: 'Text formatting',
        placeholder: 'Add notes, Markdown works',
        h1: 'Heading 1',
        h2: 'Heading 2',
        h3: 'Heading 3',
        bold: 'Bold',
        italic: 'Italic',
        underline: 'Underline',
        strike: 'Strikethrough',
        link: 'Link',
        quote: 'Quote',
        inlineCode: 'Inline code',
        codeBlock: 'Code block',
        ul: 'Bulleted list',
        ol: 'Numbered list',
        check: 'Task list',
        image: 'Add image'
      },
      sessionOpen: 'Open that conversation',
      sessionJump: 'Preview does not navigate; the real app would open conversation {id}',
      /* 认领会话（方案第二步）：谁在管这张卡。与「来源」是两件事——来源是"谁建的"，认领是"谁在管"。 */
      claimsLabel: 'Responsible conversation',
      projectPick: 'Switch project',
      projectNew: 'New project',
      projectManage: 'Manage projects',
      projectName: 'Project name',
      projectNamePh: 'e.g. Website redesign',
      projectRoot: 'Bound folder (optional)',
      projectRootNone: 'Not bound',
      projectRootPick: 'Choose folder',
      projectRootClear: 'Clear',
      projectCurrent: 'Current',
      projectRename: 'Rename',
      projectDelete: 'Delete',
      projectDeleteAsk: 'This project still has {n} cards. Place them before deleting:',
      projectCardsArchive: 'Archive the whole project (cards and project are kept, restorable later)',
      projectCardsMove: 'Move the cards to another project, then delete this project',
      projectNoTarget: 'No other project to move to',
      projectArchiveConfirm: 'Archive project',
      projectDeleteConfirm: 'Delete project',
      projectArchivedOk: 'Archived "{name}". It is now under Archived and can be restored any time',
      projectArchive: 'Archive project',
      projectGone: 'That project no longer exists',
      projectInvalid: 'That project name or folder is not usable — adjust it and try again',
      projectCreateOk: 'Create',
      projectSaveName: 'Save name',
      projectMovedTitle: 'Card numbers changed (moved to {to})',
      projectMovedHint: 'A number is only unique inside its own project, so it is renumbered in the target project. The new one can be higher or lower, which does not mean the card changed. Use the new numbers from now on:',
      projectMovedItem: '#{from}→#{to}',
      projectMovedOk: 'Got it',
      projectDeleteSimple: 'Delete project "{name}"?',
      projectManageClose: 'Close',
      projectErrInvalid: 'The project name or folder is not usable. Change it and try again',
      projectErrNotFound: 'This project no longer exists (it may have been deleted elsewhere). The list has been refreshed',
      projectErrWriteFailed: 'Could not write to disk',
      projectErrForbidden: 'This action is not allowed',
      projectErrUnknown: 'The action did not succeed',
      projectArchiveHint: 'Archiving only hides the project from the board: cards, numbers, comments and decisions are all kept, and you can restore it any time. Deleting is what requires deciding what happens to the cards.',
      projectArchivedGroup: 'Archived',
      projectUnarchive: 'Restore',
      projectUnarchived: 'Restored "{name}". You can select it in the project list again',
      projectArchivedSwitch: 'Archived "{name}". Switched to "{name2}"',
      projectDeletedSwitch: 'Deleted "{name}". Switched to "{name2}"',
      projectDeletedNoTarget: 'Deleted "{name}". There are no other projects',
      /* 删的**不是当前项目**（删别的项目）时用：只说删掉了哪个，不提切换。 */
      projectDeletedOk: 'Deleted "{name}"',
      claimActive: 'Active',
      claimCount: '+{n}',
      claimCountFull: '{n} more conversations are also responsible for this card',
      claimRelease: 'End responsibility',
      claimReleaseOne: 'Stop',
      claimReleased: 'No longer responsible',
      claimReleaseMissing: 'That claim no longer exists',
      claimLatest: 'Latest: {name}',
      claimNone: 'Unassigned',
      claimNoneFull: 'No conversation is responsible for this card yet, so its comments wake nobody up. Pick one with Assign.',
      claimAssign: 'Assign',
      claimChange: 'Change',
      claimPickTitle: 'Assign to which conversation',
      claimNoSessions: 'No conversations yet. Start one above, then come back to assign it.',
      claimLoading: 'Reading conversation list…',
      claimCurrent: 'current',
      claimIdle: 'This conversation manages this card; no comments are waiting',
      claimPendingTitle: '{n} comments are waiting for this conversation',
      claimBusy: 'Working on it',
      claimStuckTitle: 'Waiting {n} min and still not started; it may not have been triggered',
      claimMore: '{n} more',
      claimQueueUnknown:
        'This conversation manages this card, but the queue state could not be read, so pending comments cannot be confirmed',
      claimUntitled: '(untitled conversation)',
      claimCancel: 'Cancel',
      claimFailed: 'Could not assign this card; refresh the board and try again',
      draftConfirmTitle: 'Confirm this draft card',
      draftBadge: 'Draft, not confirmed',
      draftConfirmBody: 'Confirming turns this into a real card and links it to this conversation, so later comments will wake this conversation.',
      draftConfirmAction: 'Confirm',
      draftOpenBoard: 'Open in board',
      draftConfirmDone: 'Confirmed as a real card and linked to this conversation',
      draftChip: 'Draft',
      draftChipTitle: 'A draft card created in this conversation; open to confirm it into a real card',
      commentEvidenceHint: 'No commit sha or verification result included; if this is just a follow-up note, go ahead and post it.',
      commentPlaceholder: 'Write your comment…',
      /* A commit comment is a plain code-review note — no three-section template, so it must not
         reuse `commentPlaceholder`; that wording implies a template that is never enforced. */
      commitCommentPlaceholder: 'Your opinion on this commit. Ctrl+Enter to submit',
      commentSubmit: 'Add comment',
      commentResolve: 'Mark resolved',
      commentReopen: 'Reopen',
      commentBlockingTag: 'Needs action',
      commentBlockingSet: 'Mark as needs action',
      commentBlockingClear: 'Mark as record only',
      commentNeedsAction: 'Needs action (blocks the clarify gate)',
      commentShow: 'Show',
      commentHide: 'Hide',
      commentReply: 'Reply',
      replyByAI: 'AI reply',
      replyPlaceholder: 'Reply to this… (Ctrl+Enter to send)',
      commentResolved: 'Resolved',
      commentAi: 'AI',
      commentDelete: 'Delete',
      /* Deleting a top-level comment also deletes its replies. Report the count: silently
         dropping N replies looks like the user missed them, and "who deleted my reply"
         becomes unanswerable. */
      commentDeleted: 'Comment deleted',
      commentDeletedWith: 'Comment deleted, along with {n} replies',
      commentDeleteConfirm: 'Delete this comment?',
      commentDeleteConfirmWith: 'Delete this comment and its {n} replies.',
      commentBlocked: 'Still missing "{names}" (keep the heading in Chinese); fill them in before submitting',
      commentEmpty: 'Write something before submitting',
      cancel: 'Collapse',
      editHint: 'Double-click to edit',
      noComments: 'No comments yet',
      commitBack: 'Back to card',
      commitFiles: 'Files ({n})',
      commitNoFiles: 'This commit has no recorded file changes',
      commitComments: 'Comments ({n})',
      commitsHead: 'Commits ({n})',
      commits: 'Commits',
      commitsEmpty: 'No linked commits yet.',
      verifyTab: 'Verify',
      verifyEmpty: 'No verification records yet. Commands run and their results will show here after AI verifies.',
      verifyPass: 'Pass',
      verifyFail: 'Fail',
      verifyPending: 'Pending',
      verifyCatPositive: 'Positive',
      verifyCatNegative: 'Negative',
      verifyCatRegression: 'Regression',
      verifyHistoryShow: 'History ({n})',
      verifyHistoryHide: 'Hide history',
      activityTab: 'Activity',
      activitySortLabel: 'Activity sort',
      commentSortLabel: 'Comment sort',
      segOldest: 'Oldest',
      segNewest: 'Newest',
      activityEmpty: 'No records yet. Decisions, commits, comments, verifications and stage progress all land here by time.',
      activityCount: '{n} records',
      activityMore: 'Load more ({n} left)',
      tl_milestone: 'Stage',
      tl_commit: 'Commit',
      tl_decision: 'Decision',
      tl_comment: 'Comment',
      tl_verification: 'Verification',
      stageClarify: 'Clarify',
      stagePlan: 'Plan',
      stageBuild: 'Build',
      stageCr: 'CR',
      stageVerify: 'Verify',
      stageClose: 'Close',
      milestoneCommit: 'Commit',
      milestoneCr: 'CR',
      decisions: 'Decisions',
      decisionsEmpty: 'No decisions yet. Record what was decided, what was rejected, and why.',
      /* ── Research tab (#222): context briefs + research documents ── */
      research: 'Research',
      researchEmpty: 'No research yet. Context briefs and linked research documents for this card show up here.',
      researchUntitled: 'Untitled brief',
      researchLoading: 'Loading brief…',
      researchBriefGone: 'File is gone',
      researchNoFindings: 'This brief has no findings yet',
      researchTier0: 'No lookup',
      researchTier1: 'Local research',
      researchTier2: 'Web research',
      researchRestatement: 'Restated request',
      researchRejected: 'Rejected options',
      researchOutOfScope: 'Out of scope',
      researchGaps: 'Gaps',
      researchDetailsShow: 'More details',
      researchDetailsHide: 'Hide details',
      researchTerms: 'Terms',
      researchAcceptance: 'Acceptance',
      researchExternalAcceptance: 'External acceptance',
      researchClarifications: 'Clarifications',
      researchSources: 'Sources',
      researchSourceCount: '{n} sources',
      researchDepthAbstract: 'Abstract only',
      researchDocs: 'Documents',
      researchFileGone: 'File is gone',
      researchReveal: 'Show in folder',
      researchRevealDone: 'Opened containing folder',
      researchPreviewTitle: 'Document preview',
      researchClose: 'Close',
      commitAttachOne: 'Link a commit',
      commitPlaceholder: 'Paste a commit sha or its first characters',
      commitLookup: 'Look up',
      commitAttach: 'Link',
      commitRemove: 'Unlink',
      commitCopySha: 'Copy {sha}',
      commitNotFound: 'No such commit. Check the sha and the repository',
      commitBadSha: 'A sha uses hex characters only (0-9, a-f), at least 4 of them',
      commitSource: { manual: 'manual', gitlog: 'auto' },
      timeJustNow: 'just now',
      timeMinutes: '{n} min ago',
      timeHours: '{n} h ago',
      timeDays: '{n} d ago',
      activityDays: 'idle {n} d',
      activityTitle: 'Last activity: {at}',
      activityLabel: 'Last activity: {at}',
      activityTitleFull: 'Any write counts: comments, commits, description, column move',
      commentAdded: 'Comment added',
      commitReplyUnavailable: 'Replying to a commit comment needs a main-process channel; preview only for now',
      /* ── Decisions (W2) ── */
      decisionSection: 'Decisions',
      decisionAdd: 'Add decision',
      decisionConfirm: 'Confirm',
      decisionRejectAction: 'Reject',
      decisionRejectReasonHint: 'Why you do not want it (optional)',
      decisionRejectConfirm: 'Confirm rejection',
      decisionReconsider: 'Reconsider',
      decisionProposed: 'Proposed',
      /* "Confirmed" only shows up in the filter chips — confirmed items carry no badge. */
      decisionConfirmed: 'Confirmed',
      decisionSuperseded: 'Superseded',
      decisionFilterAll: 'All',
      decisionFilterLabel: 'Filter decisions by status',
      decisionExpandText: 'Show full text',
      decisionCollapseText: 'Collapse',
      decisionScopeStage: 'Scope and level',
      /* Verdict time: one phrase on the right of the module name. Missing → render nothing. */
      decisionDecidedConfirmed: 'Confirmed {date}',
      decisionDecidedRejected: 'Rejected {date}',
      decisionDecidedSuperseded: 'Superseded {date}',
      /* Exit for a confirmed decision: pick what replaces it, then write `superseded`. */
      decisionSupersedeAction: 'Mark as superseded',
      decisionSupersedePick: 'Pick the decision that replaces it',
      decisionSupersedeConfirm: 'Mark superseded',
      decisionSupersedeNone: 'No other decision on this card can replace it',
      /* Fold header (a standalone phrase): says how many alternatives are inside, passes no verdict. */
      decisionAltCount: 'Also considered {count} option',
      decisionSupersededBy: 'Replaced by “{conclusion}”',
      decisionSupersededUnknown: 'Replaced by another decision',
      /* A proposed candidate that declares what it replaces (`replaces`, opposite direction to `supersedes`):
         this is the consequence of confirming, so it must be visible before the user presses Confirm.
         If the target exists but is rejected/superseded, we must not promise a supersede the main process
         will skip — that case uses `decisionReplacesStale`. */
      decisionReplacesLine: 'Will supersede “{conclusion}”',
      decisionReplacesUnknown: 'The decision it meant to replace no longer exists; confirming keeps only this one',
      decisionReplacesStale: '“{conclusion}” can no longer be superseded; confirming keeps only this one',
      /* For a candidate carrying `replaces`, the confirm button says what happens instead of a bare "Confirm". */
      decisionConfirmReplace: 'Confirm and supersede',
      /* Third option: confirm only this one and leave the old decision untouched (`replace: false`). */
      decisionConfirmKeepNew: 'Keep only the new decision',
      /* Head line of the supersede block on the batch card: states that confirming this
         candidate will overturn a decision that was already settled. **Branch on
         `replaces.status`**: saying "confirmed" about a still-pending target is a lie —
         it has never been settled. An old card without `status` carries no `replaces` at all. */
      decisionReplacesHead: 'Will supersede a confirmed decision',
      decisionReplacesHeadProposed: 'Will supersede a pending decision',
      /* The two radios inside that block: the first is the default (confirm and invalidate
         the old one), the second is equivalent to `replace: false`. */
      decisionReplacesTakeOver: 'Confirm and invalidate the old one',
      decisionReplacesKeepNew: 'Keep only the new one, leave the old',
      /* Label for the old decision's own reason inside the block: the new decision's reason
         sits right below the block in the same size and colour. */
      decisionReplacesOldReason: 'Original reason',
      /* Fourth state: rejected from the start — different from "superseded" (was settled, then overturned). */
      decisionStatusRejected: 'Rejected',
      decisionProposeReasonLabel: 'Proposed because',
      decisionRejectReasonLabel: 'Rejected because',
      decisionNoRejectReason: 'No reason given',
      decisionRejectReasonEdit: 'Add/edit reason',
      decisionConclusionLabel: 'Conclusion',
      decisionConclusionHint: 'One sentence on what was settled',
      decisionRejectedLabel: 'Not taken',
      decisionRejectedHint: 'The alternative this decision did not take (leave empty if none)',
      decisionReasonLabel: 'Reason',
      decisionReasonHint: 'Why this, or why the other one was rejected',
      decisionReasonRequired: 'A reason is required; without it the decision is worthless',
      decisionRequired: 'This field is required',
      decisionScopeLabel: 'Scope',
      decisionScopeHint: 'Module name or file path, used to look decisions up by module',
      decisionFieldValue: '{field}: {value}',
      decisionSave: 'Save',
      decisionAdded: 'Decision recorded',
      decisionSaveFailed: 'Could not record the decision',
      decisionStatusFailed: 'Could not change the decision status',
      decisionForbidden: 'This needs to be confirmed by you',
      /* ── Decision stages (W3 routes rollback by them) ── */
      decisionStage: {
        semantic: 'Semantic',
        scope: 'Scope',
        detail: 'Detail'
      },
      decisionStageLabel: 'Which layer this decision belongs to',
      decisionStageHint: {
        semantic: 'What to build changed: suggests rolling back to Clarified',
        scope: 'How much to build changed: suggests rolling back to Planned',
        detail: 'Implementation detail only: fix in place, no rollback'
      },
      decisionRestore: 'Restore',
      /* ── Rollback suggestion (D10 / D11) ── */
      rollbackSuggestion: 'A decision went stale; roll back to {target}',
      rollbackAccept: 'Roll back as suggested',
      rollbackDone: 'Rolled back; the reason is in the comments',
      rollbackFailed: 'Could not roll back this card',
      rollbackEvidenceTitle: 'A decision went stale; the card was rolled back',
      rollbackEvidenceRule:
        'Rule: rollback follows the kind of change — semantic goes to Clarified, scope goes to Planned, implementation detail stays. This one went from {from} to {target}.',
      rollbackEvidenceDecisions: 'Stale decisions:',
      rollbackEvidenceItem: '- "{conclusion}" ({scope}, {stage} level)',
      rollbackEvidenceSource:
        'Rule wording: "if the comment involves a change of requirement semantics or scope, it goes back to the requirements or plan stage for re-confirmation, rather than being patched in place."',
      /* Confirming a draft turns it into a regular card **in place, the column does not change**. */
      confirmed: 'Confirmed; the card is now a regular card',
      confirmFailed: 'Could not confirm this card; it may have changed',
      setColumnFailed: 'Could not move this card; it may have changed',
      undoStale: 'This card has changed since; not undone (avoids overwriting your later changes)',
      undoFailed: 'Could not undo; the card may have changed',
      imageNoAlt: 'Image in the text',
      imageErrType: 'Only image files can be inserted',
      imageErrSize: 'The image is over 10MB; compress it before inserting',
      imageErrUpload: 'Could not insert this image',
      imageBroken: 'This image is no longer available',
      addCardTitle: 'Title',
      addCardTitlePlaceholder: 'One line on what needs doing',
      addCardKind: 'Board',
      addCardOwner: 'Owner',
      addCardDraft: 'Save as draft first',
      addCardSubmit: 'Create',
      addCardCancel: 'Cancel',
      commentsOpen: 'View {n} comment(s)',
      sideComments: '{total} comment(s), {open} need action',
      sideCommentsDone: '{total} comment(s), none need action',

      closeoutEntry: 'Close out',
      closeoutCancel: 'Cancel',
      closeoutDone: 'Closed out, this card is off the board',
      closeoutUnavailable: 'Could not open the close-out conversation; the card may no longer be in progress. Refresh the board and try again',
      closeoutNoModel: 'No model is available yet. Pick a model in Settings before closing out.',
      closeoutStable1: 'Facts settled this time',
      closeoutStable1Guide: 'Conclusions you can rely on from now on, one per sentence',
      closeoutStable2: 'Practices worth keeping',
      closeoutStable2Guide: 'The steps to repeat when you hit the same kind of thing',
      closeoutImprove1: 'Do again next time (what worked)',
      closeoutImprove1Guide: 'What worked this time and is worth keeping',
      closeoutImprove2: 'Avoid next time (detours taken)',
      closeoutImprove2Guide: 'Pitfalls you hit, do not step in again',
      closeoutAnalyzing: 'Deva is analyzing this card\'s history…',
      closeoutAnalyzeStep1: 'Read comments',
      closeoutAnalyzeStep2: 'Collect decisions',
      closeoutAnalyzeStep3: 'Draft candidates',
      closeoutManualPh: 'Type one…',
      closeoutDeleteItem: 'Delete this item',
      closeoutConfirm: 'Confirm & save',
      closeoutReanalyze: 'Analyze again',
      closeoutReanalyzeConfirmTitle: 'Re-analyzing will replace the current candidates',
      closeoutReanalyzeConfirmBody: 'The candidates you have edited will be replaced by the new result, and your edits will not be kept. Continue?',
      closeoutEmptyGroup: 'AI found no material of this kind in the history. You can add your own.',
      /* ── G 结项提议卡（会话内嵌，原型）── 仅本卡专属三条，其余复用上方 closeoutStable/Improve/Confirm 等。 */
      closeoutCardKind: 'Closeout proposal',
      closeoutSummary: 'Suggest closing out with {n} items in four groups',
      closeoutCardAdd: 'Add one',
      closeoutCardDegradedHint: 'AI analysis failed. The four groups are empty; please fill them in manually.',
      closeoutCardCanceled: 'Closeout canceled',
      closedStatus: 'Closed',
      closedFromCol: 'Was in: {col}',
      closeoutClosedTab: 'Closeout',
      closeoutClosedAt: 'Closed on {at}',
      closeoutClosedEmpty: 'This card has no closeout content',
      closeoutClosedGroupKnowledge: 'Durable knowledge',
      closeoutClosedGroupProcess: 'Process improvements',

      settingsNav: 'Board',
      setShowDrafts: 'Show draft cards',
      setShowDraftsHint: 'When off, draft cards do not appear in columns; only settled cards are shown',
      setAutoConfirm: 'Confirm on drop into In progress',
      setAutoConfirmHint: 'When off, a card dropped into a column is still marked as moved by hand and needs confirmation',
      setColumnWidth: 'Column width',
      setDefaultKind: 'Default board',
      setColumnWidthHint: 'Board column width in pixels',
      setDefaultKindHint: 'Card type shown when opening the board',
      settingsWriteFailed: 'Setting was not saved',
      /* ── 【prototype】in-conversation requirement cards (see the zh block above) ── */
      badge: '{n} linked requirements',
      badgeOne: '1 linked requirement',
      reqbarUngrouped: 'Not in any category',
      reqbarGroupMeta: '{done}/{total} · {col}',
      reqbarGroupMetaInProgress: '{done}/{total} · {k} in progress',
      inProgressTag: 'In progress',
      pillInProgress: '{k} in progress / {n} total',
      pillInProgressAria: '{k} in progress, {n} linked requirements in total',
      col_clarify: 'To clarify',
      col_clarified: 'Clarified',
      col_planned: 'Planned',
      col_building: 'Building',
      col_cancel: 'Cancelled',
      createKind: 'New card (AI proposal)',
      createAccept: 'Create and claim',
      createDecline: "Don't create",
      createDone: 'Created and claimed by this conversation',
      createDismissed: "Not created — nothing added to the board",
      /* Duplicate-hit hint for board_propose_create (see the zh block above). */
      dupDraft: 'There is already draft #{seq} "{title}" on the same topic — merge, or create a new one?',
      dupClosed: '#{seq} "{title}" is already closed and looks like the same thing — redo it, or create a new card?',
      dupPlain: '#{seq} "{title}" looks like the same thing — merge, or create a new one?',
      untitled: '(untitled)',
      fTitle: 'Title',
      fTitlePlaceholder: 'What is this requirement called',
      fKind: 'Type',
      fDesc: 'Description',
      fDescPlaceholder: 'What is wrong, and what should happen instead',
      kind_req: 'Requirement',
      kind_bug: 'Bug',
      rowKind: 'Type',
      rowClaim: 'Claimed by',
      draftKind: 'Draft to real card',
      draftBody: 'Once confirmed it becomes a real card and is linked to this conversation, so comments wake this conversation.',
      draftBodyNoClaim: 'Once confirmed it becomes a real card without claiming any conversation, so comments will not wake a conversation.',
      draftConfirm: 'Confirm',
      draftCancel: 'Cancel',
      draftDone: 'Confirmed as a real card and linked to this conversation',
      draftDoneNoClaim: 'Confirmed as a real card without claiming any conversation',
      draftCancelled: 'Left as is — still in the Clarify column',
      doubtAction: 'Ask back',
      doubtPlaceholder: 'What do you want to ask? Leave blank to send as is',
      doubtSend: 'Send to me',
      doubtCancel: 'Cancel',
      doubtSent: 'Sent this card as context; I will ask back',
      draftNoClaim: 'Confirmed without claiming',
      rowColumn: 'Column',
      rowState: 'State',
      decisionKind: 'Proposed decision',
      decisionAccept: 'Record it',
      decisionBatchTitle: 'Decision candidates pending: {n}',
      decisionBatchSelectAll: 'Select all',
      decisionBatchUnselectAll: 'Clear all',
      decisionBatchConfirm: 'Confirm selected ({n})',
      decisionBatchConfirmed: 'Confirmed {n} decisions',
      decisionBatchFailed: '{n} could not be confirmed',
      decisionBatchKeepTip: 'Unconfirmed ones stay here',
      decisionBatchExpand: 'Show {n}',
      decisionBatchCollapse: 'Collapse',
      pendingDockTitle: 'Waiting for you',
      pendingDockExpand: 'Expand',
      pendingDockCollapse: 'Collapse',
      pendingDockResize: 'Drag to resize, double-click to reset',
      resizeMain: 'Drag to resize the content column, double-click to reset',
      decisionBatchReject: 'Reject all ({n})',
      decisionBatchRejectTitle: 'Reject all {n} decision candidates?',
      decisionBatchRejectBody: 'Rejected candidates are written to this card’s decisions as rejected; you can add the reason later on the card page. This cannot be undone.',
      decisionBatchRejected: 'Rejected {n} decision candidates',
      decisionBatchRejectFailed: '{n} could not be rejected',
      decisionReject: 'Reject',
      decisionDone: 'Recorded as a decision on this card',
      decisionRejected: 'Candidate rejected — recorded in the decisions of #{seq}',
      rowConclusion: 'Conclusion',
      rowStage: 'Suggested stage',
      rowCard: 'Card',
      stageSuggested: 'AI suggestion',
      stage_semantic: 'Semantics',
      stage_scope: 'Scope',
      /* Third tier uses the backend's own id (`detail`), see the zh-CN block. */
      stage_detail: 'Implementation detail',
      edit: 'Edit',
      collapse: 'Collapse',
      showDetails: 'Show details',
      hideDetails: 'Hide details',
      moveBody: 'Moved #{seq} "{title}" from {from} to {to}',
      moveOpen: 'View card',
      /* F advance-confirm card (only when crossing the clarified/planned/building quality gates) */
      advanceKind: 'Column advance',
      advanceAccept: 'Confirm advance',
      advanceHold: 'Not yet',
      advanceDoneTo: 'Now in "{to}"',
      advanceBackDone: 'Moved back to "{to}"',
      advanceBackAccept: 'Confirm rollback',
      advanceBackReason: 'Reason (optional)',
      advanceBackReasonPh: 'e.g. the plan is off / requirements need more detail',
      advanceDoneAria: 'Advance confirmed',
      advanceHeld: 'Kept in its original column',
      rowMove: 'Move',
      rowBasis: 'Basis',
      errStale: 'This card changed since it was proposed. Nothing was written — please review it again',
      errLocked: 'This conversation is being compacted or rewound right now. Try again once it finishes',
      errNoProposal: 'This proposal is no longer valid (its turns may have been deleted). You can close this card',
      errWriteFailed: 'Could not write to the board, so nothing changed there. Check disk space or permissions, then try again',
      errBadAction: 'This proposal was already handled; nothing was repeated',
      errInvalid: 'This proposal is incomplete and cannot be written to the board',
      errNotFound: 'That card is gone (deleted or cleaned up)',
      errForbidden: 'You do not have permission to do this',
      errNoSession: 'That conversation could not be found; it may have been deleted',
      errUnknown: 'The action did not go through and nothing changed on the board; you can try again',
      advanceStaleTag: 'Expired',
      advanceStale: 'This card changed before you confirmed, so nothing moved. Please review it again',
      advanceGatesTitle: 'Advance gates',
      advanceGateMet: 'Met',
      advanceGateMissing: 'Not met',
      advanceEvidence: 'Evidence',
      advanceTargetLabel: 'Target column',
      advanceMaxReachable: 'Farthest reachable: {col}',
      advanceMaxReachableNone: 'Farthest reachable: none',
      advanceNoTargets: 'No later column is available',
      advanceBlockedTitle: 'Advance gates not met',
      advanceBlockedIntro: 'Moving to "{to}" was blocked by the evidence gates; nothing changed on the board.',
      advanceForceConfirm: 'Force move anyway',
      advanceForceCancel: 'Cancel',
      advanceForceDone: 'Forced to "{col}"; the gaps were recorded on the card',
      advanceForceFailed: 'Could not force the move; the card may have changed',
      advanceForceNoteTitle: 'Forced advance',
      advanceCheckFailed: 'Could not read the advance gates; try again',
      /* #58 test gate: card test command and automatic run (read-only in UI; command set by AI only) */
      testZoneTitle: 'Test command',
      testZoneReadonly: 'Set by AI. The service runs it automatically at the current HEAD before linking a commit or closing out. Read-only here: you cannot edit the command or record a result.',
      testCmdEmpty: 'No test command configured',
      testTimeoutLabel: 'Timeout',
      testTimeoutValue: '{n}s',
      testLastLabel: 'Last check',
      testNeverRun: 'Not run yet. The service runs it automatically when a commit is linked or the card is closed out.',
      testResultPass: 'Passed',
      testResultFail: 'Failed',
      testResultTimeout: 'Timed out',
      testResultError: 'Could not run',
      testExitCode: 'Exit code {code}',
      testExitCodeNone: 'No exit code',
      testDuration: 'Took {ms} ms',
      testRanAt: '{time}',
      testHeadLabel: 'HEAD',
      testOutputLabel: 'Output tail',
      testStdoutLabel: 'Standard output',
      testStderrLabel: 'Standard error',
      testGateOk: 'Test gate passed',
      testGateBlocked: 'Test gate blocked: {reason}',
      testReasonMissing: 'tests have not run yet',
      testReasonStaleCommand: 'the test command changed, so the old result is stale',
      testReasonStaleHead: 'HEAD moved, so the old result is stale',
      testReasonFailed: 'the last check failed',
      testReasonTimeout: 'the last check timed out',
      testReasonSpawnError: 'the test command could not be executed',
      testReasonNoRoot: 'no project root was found, so the test cannot run',
      retryable: 'You can try again',
      correctionKind: 'Record correction',
      correctionFrom: 'From',
      correctionTo: 'To',
      correctionRecords: 'Records',
      correctionDetail: 'Details',
      correctionCount: '{n}',
      correctionReason: 'Reason',
      correctionType_comment: 'Comment',
      correctionType_decision: 'Decision',
      correctionType_verification: 'Verification',
      correctionType_milestone: 'Milestone',
      correctionType_commit: 'Commit',
      correctionUnknownCard: 'Card no longer exists',
      correctionRisk: 'On confirm these records move from the source card to the target card, with an audit comment; this cannot be undone.',
      correctionConfirm: 'Confirm move',
      correctionDismiss: 'Dismiss',
      correctionDone: 'Moved {n} records from #{from} to #{to}',
      correctionConfirmFailed: 'The correction did not apply; nothing changed on the board',
      correctionDismissed: 'Dismissed this correction',
      navWorkspace: 'Workspace',
      navCategoriesEmpty: 'No categories yet',
      navCategoryCount: '{n} cards',
      detailReadingTrack: 'Description & features',
      detailOverviewTab: 'Overview',
      detailTabsLabel: 'Detail tabs',
      detailPropsZone: 'Fields',
      detailStatusZone: 'Current status',
      detailEvidence: 'Evidence & records',
      detailEvidenceHint: 'Decisions, commits, verification, activity and comments',
      categoryCollectionEyebrow: 'Category collection',
      categoryCollectionSubtitle: 'Categories only group work items and derived progress; they do not flow through the four stages',
      categoryStatTotal: 'Categories',
      categoryStatCovered: 'Broken down',
      categoryStatKids: 'Work items',
      categoryStatDelivered: 'Delivered',
      categoryStatDropped: 'Cancelled',
      categorySearchClear: 'Clear search',
      categoryNoMatchHint: 'Try another keyword, or clear the search to see all categories.',
      categoryEmptyHint: 'Click "New" and pick "Category" to create the first one.',
      categoryOpen: 'Open category',
      catdIdentity: 'Category',
      catdDerivedProgress: 'Progress',
      catdDerivedHint: 'Aggregated from work item states and stages; not edited directly',
      catdKidsReading: 'Work items',
      catdKidsList: 'List',
      catdKidsRail: 'Stage rail',
      catdKidsNoneTitle: 'No work items yet',
      catdKidsNoneHint: 'Attach an existing card or create a work item; progress updates from work item states.',
      catdEvidenceHint: 'Description, decisions, activity and comments',
      catdProgressDelivered: 'Delivered',
      catdProgressDropped: 'Cancelled',
      catdStageEmpty: 'No work items in this stage',
      catdOpenKid: 'Open work item',
      catdProgressOf: '{pct}%',
      catdTestTitle: 'Test command',
      knowledgeKind: 'Knowledge entry',
      knowledgeAccept: 'Save to knowledge',
      knowledgeCancel: 'Cancel',
      knowledgeDone: 'Saved to the knowledge base',
      knowledgeCanceled: 'Canceled; nothing was written to the knowledge base',
      knowledgeStale: 'This entry changed before you confirmed; nothing was written',
      knowledgeRowBody: 'Content',
      knowledgeRowTags: 'Tags',
      knowledgeRowSource: 'Source',
      knowledgeUpdateBadge: 'Updates an existing entry',
      knowledgeDupHint: 'The knowledge base already has "{title}" ({id}), which looks like the same thing',
      knowledgeSupersedesHint: 'Replaces entry {id} once saved',
      knowledgeSourceWith: '{kind} ({detail})',
      knowledgeSourceCloseoutStable: 'Close-out summary',
      knowledgeSourceNotes: 'Implemented notes',
      knowledgeSourceMemory: 'Memory',
      knowledgeSourceNetwork: 'Web research',
      knowledgeSourceManual: 'Manual entry',
      researchKind: 'Web research',
      researchAccept: 'Allow web search',
      researchCancel: 'Cancel',
      researchDone: 'Web research approved',
      researchCanceled: 'Canceled; no web research will be done',
      researchRowFound: 'Found locally',
      researchFoundEmpty: 'Nothing found locally',
      researchRowGaps: 'Still missing',
      researchRowQueries: 'Queries to run',
      researchRowRounds: 'Round limit',
      researchRoundsValue: '{n} rounds',
      acceptanceTitle: 'Acceptance criteria'
    }
  },
  /* 看板工具显示名（英文）。与 zh 同步，键同 `blocks.tsx` 的 TOOL_META key。
     `chat.tool` 与 `chat.flow.base` 的键是同构的（同一套工具 key 各写一遍显示名），
     结构性重复是被翻译表本身决定的，标 jscpd:ignore。 */
  /* jscpd:ignore-start */
  chat: {
    tool: {
      boardProjects: 'Board projects',
      boardList: 'Board list',
      boardGet: 'Board card',
      boardSearch: 'Search board',
      boardDecisions: 'Board decisions',
      boardComment: 'Board comment',
      boardResolve: 'Resolve comment',
      boardLinkCommit: 'Link commit',
      boardMove: 'Move card',
      boardProposeDecision: 'Propose decision',
      boardCreate: 'Create card',
      boardVerify: 'Log acceptance',
      boardProposeCreate: 'Propose card',
      boardProposeConfirmDraft: 'Propose draft confirmation',
      boardProposeCloseout: 'Propose close-out',
      boardChildState: 'Advance work item',
      boardMilestone: 'Log milestone',
      boardProposeCorrection: 'Propose record correction',
      boardUpdate: 'Edit card body',
      boardSetCardType: 'Change card type (category / work item)',
      boardAssignChild: 'Change parent category (assign / remove / move)',
      boardSetTestCommand: 'Set test command',
      boardCreateProject: 'Create board project',
      boardMoveCard: 'Move card across projects',
      boardFeature: 'Update feature points',
      exitPlan: 'Submit plan',
      runSubagent: 'Run subtask',
      sendToSubagent: 'Message subtask',
      offerDispatch: 'Offer to dispatch',
      askMain: 'Ask main chat',
      askMainReply: 'Answer member',
      reportMergeVerdict: 'Report merge verdict',
      knowledgeSearch: 'Search knowledge',
      knowledgeGet: 'Read knowledge entry',
      knowledgeWrite: 'Propose knowledge entry',
      knowledgeBrief: 'Generate knowledge brief',
      releaseSummary: 'View release summary',
      groupDispatch: 'Group dispatch verdict',
      groupMerge: 'Merge / backfill team',
    },
    /* 看板工具的步骤动词（英文）。与 zh 同步。 */
    flow: {
      base: {
        boardProjects: 'View board projects',
        boardList: 'View board list',
        boardGet: 'View board card',
        boardSearch: 'Search board',
        boardDecisions: 'View board decisions',
        boardComment: 'Write board comment',
        boardResolve: 'Resolve comment',
        boardLinkCommit: 'Link commit',
        boardMove: 'Move card',
        boardProposeDecision: 'Propose decision',
        boardCreate: 'Create card',
        boardVerify: 'Log acceptance',
        boardProposeCreate: 'Propose card',
        boardProposeConfirmDraft: 'Propose draft confirmation',
        boardProposeCloseout: 'Propose close-out',
        boardChildState: 'Advance work item',
        boardMilestone: 'Log milestone',
        boardProposeCorrection: 'Propose record correction',
        boardUpdate: 'Edit card body',
        boardSetCardType: 'Change card type (category / work item)',
        boardAssignChild: 'Change parent category (assign / remove / move)',
        boardSetTestCommand: 'Set test command',
        boardCreateProject: 'Create board project',
        boardMoveCard: 'Move card across projects',
        boardFeature: 'Update feature points',
        exitPlan: 'Submit plan',
        runSubagent: 'Run subtask',
        sendToSubagent: 'Message subtask',
        offerDispatch: 'Offer to dispatch',
        askMain: 'Ask main chat',
        askMainReply: 'Answer member',
        createTask: 'Create scheduled task',
        proposeAgent: 'Propose persona',
        reportMergeVerdict: 'Report merge verdict',
        knowledgeSearch: 'Search knowledge',
        knowledgeGet: 'Read knowledge entry',
        knowledgeWrite: 'Propose knowledge entry',
        knowledgeBrief: 'Generate knowledge brief',
        releaseSummary: 'View release summary',
        groupDispatch: 'Record group dispatch',
        groupMerge: 'Merge or backfill team'
      },
      /* jscpd:ignore-end */
      done: {
        boardProjects: 'Viewed board projects',
        boardList: 'Viewed board list',
        boardGet: 'Viewed board card',
        boardSearch: 'Searched board',
        boardDecisions: 'Viewed board decisions',
        boardComment: 'Wrote board comment',
        boardResolve: 'Resolved comment',
        boardLinkCommit: 'Linked commit',
        boardMove: 'Moved card',
        boardProposeDecision: 'Proposed decision',
        boardCreate: 'Created card',
        boardVerify: 'Logged acceptance',
        boardProposeCreate: 'Proposed card',
        boardProposeConfirmDraft: 'Proposed draft confirmation',
        boardProposeCloseout: 'Proposed close-out',
        boardChildState: 'Advanced work item',
        boardMilestone: 'Logged milestone',
        boardProposeCorrection: 'Proposed record correction',
        boardUpdate: 'Edited card body',
        boardSetCardType: 'Changed card type (category / work item)',
        boardAssignChild: 'Changed parent category (assign / remove / move)',
        boardSetTestCommand: 'Set test command',
        boardCreateProject: 'Created board project',
        boardMoveCard: 'Moved card across projects',
        boardFeature: 'Updated feature points',
        exitPlan: 'Submitted plan',
        runSubagent: 'Ran subtask',
        sendToSubagent: 'Messaged subtask',
        offerDispatch: 'Offered to dispatch',
        askMain: 'Asked main chat',
        askMainReply: 'Answered member',
        createTask: 'Created scheduled task',
        proposeAgent: 'Proposed persona',
        reportMergeVerdict: 'Reported merge verdict',
        knowledgeSearch: 'Searched knowledge',
        knowledgeGet: 'Read knowledge entry',
        knowledgeWrite: 'Proposed knowledge entry',
        knowledgeBrief: 'Generated knowledge brief',
        releaseSummary: 'Viewed release summary',
        groupDispatch: 'Recorded group dispatch',
        groupMerge: 'Merged or backfilled team'
      },
      doing: {
        boardProjects: 'Viewing board projects',
        boardList: 'Viewing board list',
        boardGet: 'Viewing board card',
        boardSearch: 'Searching board',
        boardDecisions: 'Viewing board decisions',
        boardComment: 'Writing board comment',
        boardResolve: 'Resolving comment',
        boardLinkCommit: 'Linking commit',
        boardMove: 'Moving card',
        boardProposeDecision: 'Proposing decision',
        boardCreate: 'Creating card',
        boardVerify: 'Logging acceptance',
        boardProposeCreate: 'Proposing card',
        boardProposeConfirmDraft: 'Proposing draft confirmation',
        boardProposeCloseout: 'Proposing close-out',
        boardChildState: 'Advancing work item',
        boardMilestone: 'Logging milestone',
        boardProposeCorrection: 'Proposing record correction',
        boardUpdate: 'Editing card body',
        boardSetCardType: 'Changing card type (category / work item)',
        boardAssignChild: 'Changing parent category (assign / remove / move)',
        boardSetTestCommand: 'Setting test command',
        boardCreateProject: 'Creating board project',
        boardMoveCard: 'Moving card across projects',
        boardFeature: 'Updating feature points',
        exitPlan: 'Submitting plan',
        runSubagent: 'Running subtask',
        sendToSubagent: 'Messaging subtask',
        offerDispatch: 'Offering to dispatch',
        askMain: 'Asking main chat',
        askMainReply: 'Answering member',
        createTask: 'Creating scheduled task',
        proposeAgent: 'Proposing persona',
        reportMergeVerdict: 'Reporting merge verdict',
        knowledgeSearch: 'Searching knowledge',
        knowledgeGet: 'Reading knowledge entry',
        knowledgeWrite: 'Proposing knowledge entry',
        knowledgeBrief: 'Generating knowledge brief',
        releaseSummary: 'Viewing release summary',
        groupDispatch: 'Recording group dispatch',
        groupMerge: 'Merging or backfilling team'
      }
    },
    /* #138/#139 deliverables card: a prototype row (not a file) — the row opens Deva's built-in browser, the link icon opens the system browser. */
    deliver: {
      viewPreview: 'View prototype',
      previewOpenFailed: 'Couldn’t open the prototype in Deva’s browser; try again',
      protoBadge: 'Prototype',
      protoKindMobile: 'Mobile prototype',
      protoKindPc: 'PC prototype',
      /* #170: when auto-registering a prototype entry failed (inspect has no preview), the row offers “Register again”. */
      reregister: 'Register again',
      reregisterHint: 'This prototype isn’t registered yet; click to register it again',
      reregisterFailed: 'Couldn’t register the prototype again; try again'
    }
  },
  phone: {
    relay: {
      title: 'Self-hosted relay',
      mode: 'Relay mode',
      modeHint: 'Where the phone connects after scanning',
      official: 'Official relay',
      self: 'Self-hosted',
      url: 'Server address',
      urlHint: 'http:// works before the certificate is installed',
      urlPlaceholder: 'https://your-server-ip or domain',
      httpsOk: 'HTTPS (443)',
      httpWarn: 'Please use an https:// link',
      toHttps: 'Switch to https://',
      save: 'Save and regenerate QR code',
      saved: 'Saved. The relay address is now {url}',
      savedOfficial: 'Switched back to the official relay',
      switchedSelf: 'Switched to the self-hosted relay {url}',
      rescan: 'The address changed, so paired phones must scan again',
      urlEmpty: 'Fill in the server address first',
      urlInvalid: 'It should look like https://1.2.3.4 or https://relay.example.com',

      saveFail: 'Could not save the relay address; check it looks like https://1.2.3.4 and try again',
      preTitle: 'You need',
      pre1: 'A cloud server you can ssh into, with a public IP and root password or key',
      pre2: 'Node ≥ 20 and pnpm on this machine',
      pre3: 'Port 22 open on the server',
      guide: 'Setup steps (11)',
      guideHint: 'Once installed, only step 3 needs repeating',
      expand: 'Expand',
      collapsing: 'Collapse',
      switching: 'Switching back to the official relay…',
      switchingSub: 'Old links will stop working',
      switchTitle: 'Switch relay mode?',
      switchToSelf: 'After switching you need to enter a server address and save; connected remote phones will be removed.',
      switchToOfficial: 'Connected remote phones will be disconnected and removed, and the old QR code will stop working.',
      switchOk: 'Switch',
      switchRemoveFail: 'Couldn’t remove the connected remote phones — try again',
      qrNeedAddress: 'Enter the server address and save first',
      copy: 'Copy',
      copied: 'Copied',
      failTitle: '⚠️ Didn’t work?',
      s0title: 'Check the current state first',
      s0note: 'Don’t redo everything; see what’s missing',
      s0ok: '✅ Pass when: anything shown as missing or inactive means do only that step; all green can skip to step 11.',
      s1title: 'Connect to the server',
      s1note: 'Run on your own computer; replace <your-server-ip> with your IP or domain',
      s1ok: '✅ Pass when: the prompt becomes root@host:~#.',
      s1f1: 'Connection timed out → security group / firewall is not allowing port 22.',
      s1f2: 'Permission denied → wrong password or key. Windows 10/11 ships ssh in PowerShell; macOS / Linux use Terminal.',
      s2title: 'Install Node.js 20',
      s2note: 'The deploy script hard-requires Node ≥ 20; distro repos ship 18, so add the NodeSource repo first',
      s2ok: '✅ Pass when: node -v prints v20.x or higher.',
      s2f1: 'The first curl fails → the server cannot reach the internet; confirm deb.nodesource.com is reachable (rpm.nodesource.com on RHEL family).',
      s2f2: 'Still v18 → that is the distro package; rerun the two lines above with the NodeSource repo, then check for stale binaries with which -a node.',
      s3title: 'Deploy the relay',
      s3note: 'Run in your own project root, not on the server',
      s3ok: '✅ Pass when: systemctl is-active deva-relay prints active.',
      s3f1: 'pnpm not found → run npm i -g pnpm first, or replace pnpm with npx pnpm.',
      s3f2: 'Running deploy again is an upgrade: only the program and phone web assets are replaced; relay.env and data/ are untouched. It restarts the relay, so connected phones drop briefly and reconnect.',
      s4title: 'Make the relay listen locally',
      s4note: 'TLS is handled by nginx; 8787 stays closed',
      s4ok: '✅ Pass when: ss -lntp | grep 8787 shows 127.0.0.1:8787.',
      s4f1: 'Still 0.0.0.0 → HOST didn’t take effect; rerun this step and check systemctl status deva-relay.',
      s5title: 'Install nginx',
      s5note: 'Reverse proxy and TLS rely on it',
      s5ok: '✅ Pass when: nginx -v prints a version.',
      s5f1: 'apt can’t find the package → run sudo apt update first; on RHEL family make sure you used the dnf line.',
      s6title: 'Install acme.sh',
      s6note: 'Issues and renews the certificate; email is for expiry notices only',
      emailPlaceholder: 'your@email (optional)',
      s6ok: '✅ Pass when: ~/.acme.sh/acme.sh --version prints a version.',
      s6f1: 'curl fails → the server cannot reach the internet; confirm curl https://get.acme.sh works.',
      s7title: 'Configure the port-80 site',
      s7note: 'Leaves an entry point for issuance; also removes nginx’s default site',
      s7ok: '✅ Pass when: curl -sI http://127.0.0.1/ | head -1 returns an HTTP status line.',
      s7f1: 'nginx -t fails → fix the reported line, then reload (a syntax error never drops the service).',
      s7f2: 'Still “duplicate default server” → check /etc/nginx/sites-enabled/ for another default_server, remove it, then reload.',
      s8title: 'Open ports 80 / 443',
      s8note: 'Pick one for your system (ufw on Ubuntu, firewalld on RHEL family)',
      s8ok: '✅ Pass when: your phone on 4G (not Wi-Fi) loads http://<your-ip>/. Don’t test with the server’s own curl — that only proves localhost.',
      s8f1: 'Phone can’t reach it → the cloud “security group / network ACL” must also allow 80 and 443; the host firewall alone is not enough.',
      s8f2: 'EulerOS / OpenCloudOS use the firewalld line; never run ufw and firewalld together.',
      s9title: 'Issue the certificate',
      s9note: 'A domain gets a domain cert, an IP gets an IP cert',
      s9ok: '✅ Pass when: acme.sh --list has one entry expiring in ~6 days, and crontab -l | grep acme shows the renewal job.',
      s9f1: 'Re-running this step does NOT issue a new certificate — acme.sh skips an unexpired one (“Skipping. Next renewal time is: …”). To force a reissue, append --force.',
      s9f2: 'Rate limit: at most 5 certificates per identifier set in 7 days (Let\'s Encrypt; repeated reinstalls to debug are the main trigger). Hit it and you wait a week. Debug with --staging first — it does not consume the real quota.',
      s9f3: 'invalidContact / forbidden domain → use an email on a non-reserved domain (example.com is rejected).',
      s10title: 'Install the cert and proxy 443',
      s10note: 'Install the cert, then swap the site to the 443 config',
      s10ok: '✅ Pass when: your phone opens https://<your-ip> with a padlock and no warning.',
      s10f1: 'Certificate install fails → confirm step 9 shows the entry in acme.sh --list first.',
      s10f2: 'reload fails → run nginx -t; usually a wrong cert path (should be /etc/nginx/ssl/ip.crt).',
      s11title: 'Add to home screen',
      s11note: 'Choose “Add to Home Screen” in the phone browser menu',
      s11ok: '✅ Pass when: an icon appears on the home screen and opens full-screen without an address bar.',
      s11f1: 'No “Add to Home Screen” → it must be opened over https (http doesn’t support PWA).',
      doneTitle: 'Already installed?',
      doneText: 'If the server is already set up, just repeat step 3 (deploy). nginx, the certificate and auto-renewal are one-off steps; reissue only when the address or domain changes.'
    },
    /* #137 message display level: same four levels and wording as the mobile “Display level” setting (default Brief). */
    level: {
      title: 'Message display level',
      hint: 'What messages show on your phone',
      brief: 'Brief',
      noTools: 'Hide tool calls',
      noThink: 'Hide thinking',
      all: 'All messages',
      saveFail: 'Could not save the message display level; try again'
    }
  },
} satisfies MessageTree
