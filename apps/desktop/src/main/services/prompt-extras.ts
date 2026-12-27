/**
 * 系统提示词的「可选规范段」开关（#213）：拆方法、可观测性。
 *
 * ## 为什么是开关，不是技能、也不是常驻规范
 *
 * 这两套方法（函数粒度怎么拆、trace / 日志怎么用）只在部分任务上有用：写业务代码、排查线上问题时想要，
 * 改配置、写文档时纯属占篇幅。做成**技能**要模型自己判断该不该加载（不是「用户开启就自动做」）；
 * 无条件写进 systemPrompt 又让每个用户每一轮都背两段长规范。所以做成产品内开关：出厂都关，
 * 用户开了就每轮自动带上，关了就没有（用户 2026-12-27 拍板，决策见看板 #213）。
 *
 * ## 热更新靠的是「每轮现读」
 *
 * 段落在 `chat-prompts.ts` 每次拼提示词时由 `promptExtraSections()` 现取；它内部读 `getConfig()`
 * （内存态，随 `setConfig` / `config:set` 立刻更新）。**不要**在模块顶层缓存这两段开关的值——
 * 那样切开关要重启才生效，正是用户明确否掉的做法。同理不要缓存拼好的整段文本。
 *
 * ## 读取必须宽容
 *
 * `config.json` 是用户可手改的明文文件，写坏了不能让对话起不来：缺失、字符串 `"true"`、`1`、`null`
 * 一律按**关**（严格 `=== true` 才算开）。理由跟 `updater.ts` 的 `readAcceptPreview` 一致——
 * 这两段规范是「额外要求」，读不懂就当用户没要，宁可少给也不能误开。
 *
 * ## 三处身份同口径
 *
 * 主轮 `systemPrompt`、定时任务 `sealedSystemPrompt`、成员 `memberSystemPrompt` 都调
 * `promptExtraSections()` 拿同一份文本。只改一处会出现「主对话按规范做、派出去的成员不知道」。
 */
import { getConfig, type PromptExtrasConfig } from './config'

/** 两个开关的 key（`config.json` 的 `promptExtras.<key>`，也是界面侧提交补丁时用的字段名）。 */
export const PROMPT_EXTRA_KEYS = ['methodGranularity', 'observabilityTracing'] as const
export type PromptExtraKey = (typeof PROMPT_EXTRA_KEYS)[number]

/** 两个开关当前的有效值。 */
export type PromptExtrasState = Record<PromptExtraKey, boolean>

/**
 * 「拆方法」规范段：函数多长算长（按语言给信号）、怎么按业务动作拆、拆完怎么证明行为没变、拆过头的代价。
 *
 * 文案来源是原先手写在技能里的两份正文（`method-granularity` / `observability-tracing`），这里压缩成
 * 给模型看的一段规范。**不写本仓专名**：这段对所有用户的所有对话都生效，用户项目里没有本仓的目录与工具。
 */
const METHOD_GRANULARITY_RULES: readonly string[] = [
  '【拆方法】本会话开着「拆方法」开关：写代码、重构或评审一个方法时，按下面的规范判断该不该拆、怎么拆、拆完怎么证明行为没变。',
  '方法多长算长——下面是**信号**，不是标准：超过先看一眼再判断，不是超过就必须拆。',
  '- JS / TS：约 40~50 行、4~5 个参数、嵌套 3 层、圈复杂度 10（各 linter 的常见默认值都能量到）；await 链与回调闭包会让行数虚高。',
  '- Python：装饰器、类型注解、with 块撑行数，50 行左右、4~5 个参数；复杂度可用 radon 量。',
  '- Go：`if err != nil` 撑行数，行数信号天然偏高；看「函数做了几件事」与圈复杂度，不数字面行数。',
  '- Java / C# / PHP：getter/setter 与链式调用让行数意义变弱；看有没有两个以上的业务动词。',
  '真正该问的是「这个方法里有几件不同的事」：出现两个以上的业务动词就是多件事；同一个业务动作里的 if/else 分支不算多件事。',
  '拆法：',
  '① 按业务动作命名切段：名字写它干的业务（validateOrder、reserveStock、applyDiscount），不写数据形态（handleData、processData2、step3）；参数名同理（pendingOrders、expiredCoupons）。',
  '② 保持原有调用顺序与副作用位置（先校验、再扣款、后落库），异常抛在哪一层、在哪一层被接住都不变——拆方法不是重构行为，顺序或异常边界变了就是缺陷。',
  '③ 每段都要能单独判对错：写得出输入、输出、错了长什么样；说不出「它错了长什么样」，就还没拆到可判定的粒度。',
  '④ 拆完主入口应成一条 5~15 行的编排序列，读的人不必逐行模拟执行。',
  '拆完怎么证明行为没变：有测试就先跑一次记下基线，拆完原样再跑、输出必须一致；没有测试就先补一条钉住当前行为的测试（characterization test）再动结构，不擅自安装测试框架、用项目现有的；跑不了测试就在结论里如实写明改了哪些行为、怎么验的、哪几条没测到。判据是行为不变，不是「看起来更干净了」。',
  '拆过头的代价：方法数膨胀带来命名负担、跳转成本、多一层间接；把一个 20 行的 getter 拆成三个 5 行方法是负收益。判据只有一条：这段能不能单独判对错、有没有独立的业务含义。',
  '不同技术栈的习惯不同（Go 偏粒度适中，Python 偏短小单目的，Java 传统 30~40 行）——照项目现有写法来；牵动签名或导出的较大改造，先列计划给用户确认影响面。',
  '方法边界同时是观测边界：断点、日志、链路里的 span、单元测试用例都只能挂在方法边界上，一个 200 行的大方法在链路里就是一个看不见内部的黑盒。'
]

/**
 * 「可观测性」规范段：先看项目现有 trace / 日志基建；有就按 traceId 反查调用链、把 span 边界对准方法边界；
 * 没有就教最小埋点（结构化日志 + 一个 id 贯穿），不擅自装 SDK、不替用户选后端。
 */
const OBSERVABILITY_TRACING_RULES: readonly string[] = [
  '【可观测性】本会话开着「可观测性」开关：要回答「这段代码有没有跑到 / 这次请求走了哪条分支 / 哪一步慢」时，按下面的规范做。',
  '先分清两件事：读源码、搜索、死代码工具只能说明「接上了没有」；trace 与结构化日志才能说明「这次请求走了没有、走的哪一支、耗时多少」。要回答后者，不要停在读代码上。',
  '第一步先看项目现状，不要假设：查依赖清单里有没有可观测性库（opentelemetry、sentry、jaeger、prometheus、pino、winston、zap、logrus、structlog 等）；查有没有 traceId / requestId / X-Request-Id 之类的贯穿字段与中间件；查有没有日志采集配置（otel*、collector*、docker-compose*）。',
  '拿不准就问用户一句：这个项目现在有 trace 后端吗（Jaeger / Tempo / Sentry / 还是只有 console）？',
  '项目已有 trace 时：',
  '① 拿到 traceId：从报错响应头、日志，或用户给的请求时间点在界面上筛。',
  '② 打开后端看调用树：Jaeger / Tempo / Grafana / Datadog 的界面都能直接用浏览器打开，或调它们的 HTTP API 拉 JSON。',
  '③ 判断某个分支有没有走到：看子 span 是否存在、span 属性里有没有分叉标记（如 branch="retry"）、或日志里有没有对应事件。判断哪一步慢：看各 span 的耗时，找占父 span 大头的那个。',
  '④ span 边界对准方法边界：一个 span 对应一个按业务动作命名的方法，span 名就是方法名（reserveStock、applyDiscount），不叫 step3；别在循环里逐个起 span（一轮上千个 span 是噪声不是信息）；span 带最小上下文（入参摘要且不含敏感值、关键业务 id、分支标记、出错时的 error 事件）。',
  '⑤ 别只看代码：起一次真实请求，去界面或 API 找到那个 traceId，确认调用树里出现了预期的 span 名字，再据此回答「走了哪条路」。',
  '项目没有 trace（只有 console 或什么都没有）时：不擅自装 SDK（不擅自装 OpenTelemetry / Sentry / Datadog 等），先做最小埋点——它本身就是将来接 OpenTelemetry 的骨架：',
  '① 一个 id 贯穿一次请求：入口生成或透传上游的 requestId，放进请求上下文（JS：AsyncLocalStorage；Python：contextvars；Go：context.Context；Java：MDC），所有日志都带上它。',
  '② 结构化日志：一行一个 JSON，字段固定（ts、level、requestId、业务方法名、走了哪支、durationMs、业务 id）。不要逐行打日志。',
  '③ 只记有用的地方：入口与出口、分支选择点、重试与失败、外部调用（数据库 / HTTP）的耗时；也不把敏感值（密码、token、完整手机号）写进日志或 span，要记就记摘要。',
  '埋点写成一个薄的内部函数（如 logStep({ requestId, method, branch }）），将来换成 OpenTelemetry span 只改这一处、不动所有调用点。埋点只是旁路，不为「能观测」改业务逻辑，也不替用户选 trace 后端。'
]

/** `config.json` 顶层 `promptExtras` 段现在的原始内容（写回时先摊开它，别把同段的另一个开关冲掉）。 */
function section(): Record<string, unknown> {
  const v = getConfig().promptExtras
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {}
}

/**
 * 一个开关的有效值：严格 `=== true` 才算开。
 *
 * 别写成「不是 false 就是开」：那样 `"true"`（字符串）、`1`、`{}`、手改坏的值都会把两段长规范塞进
 * 每个用户每一轮的提示词里，而用户从来没开过。
 */
function readFlag(raw: Record<string, unknown>, key: PromptExtraKey): boolean {
  return raw[key] === true
}

/** 两个开关当前的有效值（主进程唯一判定）。 */
export function readPromptExtras(): PromptExtrasState {
  const raw = section()
  return {
    methodGranularity: readFlag(raw, 'methodGranularity'),
    observabilityTracing: readFlag(raw, 'observabilityTracing')
  }
}

/**
 * 本轮要拼进系统提示词的规范段（`chat-prompts.ts` 的三处入口都调它）。
 *
 * 关着时返回**空数组**：调用方 `lines.push(...promptExtraSections())` 什么都不加，
 * 不会留下空行或空段——提示词里每一个字节都要对模型有用。
 */
export function promptExtraSections(): string[] {
  const st = readPromptExtras()
  const out: string[] = []
  if (st.methodGranularity) out.push(...METHOD_GRANULARITY_RULES)
  if (st.observabilityTracing) out.push(...OBSERVABILITY_TRACING_RULES)
  return out
}

/*
 * 写开关**不在这里**：唯一写路径是设置页发 `config:set` IPC 补丁（`{ promptExtras: { <key>: true } }`），
 * 由 `config.ts` 的 `mergePromptExtrasPatch` 做整段深合并（`config.json` 顶层是替换语义，只写一个键会
 * 把同段另一个开关抹掉），再由 `setConfig` 落盘并更新内存态——所以下一次拼提示词就是新值（热更新）。
 * 这里刻意不留一个「写函数」：留了就会和 `config:set` 那条路各写各的合并，两处兜同一件事。
 */

/** `config.json` 边界的形状（给调用方做类型提示，实际读取走 `readPromptExtras`）。 */
export type { PromptExtrasConfig }
