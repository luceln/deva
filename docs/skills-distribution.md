# 技能与能力的分发口径

> 结论先行：**产品能力 = 其他用户装 Deva 后能用到的。** 只安装在本机技能目录、或只依赖本仓库前提的技能，不算产品能力，不随安装包分发。

## 随包分发的内置技能

真正随安装包发布、所有用户都能触发的是代码里的 `BUILTIN_SKILLS`（见 `../apps/desktop/src/main/services/skills.ts` 的 `BUILTIN_SKILLS` 定义）：

| id | 作用 |
|---|---|
| `create-skill` / `create-agent` / `create-mcp` | 对话内创建技能、角色、MCP 服务 |
| `reframe` / `sharpen` | 用业界概念重述需求 / 把任务做深 |
| `prototype-preview` | 原型写到约定路径并用 `present_files` 交付（#162） |

新增能力要成为产品能力，必须走这四条通道之一：`chat-prompts.ts` 的系统提示词、用户项目的 `AGENTS.md`、`BUILTIN_SKILLS` 内置技能、`tool-catalog.ts` 工具。写到本机 `~/.deva-plus/skills/<id>/SKILL.md` 的只是这台机器的用户目录，别的用户拿不到。

## 不随包分发的技能

以下技能**不随安装包分发、维持现状**，只属于开发者本机的 `~/.deva-plus/skills`。

**通用方法论技能（14 个）**：`design-taste-frontend`、`frontend-design`、`frontend-process`、`ui-walkthrough`、`review-frontend-production`、`ux-writer`、`dev-team-method`、`product-process`、`impeccable`、`grow-loop`、`grow-me`、`frontend-to-ue`、`wechat-minigame-pipeline`、`xfg-coding-map-skills`。

**依赖本仓库前提的技能（2 个）**：`devaplus-renderer-preview`（起本仓的纯前端 + mock 预览）、`dev-real-ui-verify`（连本仓 Electron dev 实例做真机验证）。它们绑定了本仓库的目录结构、构建脚本与调试端口，对其他用户的项目不成立。

## 已产品化的两个方法论

`method-granularity`（拆方法）与 `observability-tracing`（可观测性）已不再只靠技能，而是压缩成设置里的两个提示词开关：**设置 → 扩展 → 提示词规范**，对应 `../apps/desktop/src/main/services/prompt-extras.ts` 的 `methodGranularity` / `observabilityTracing`（#213，提交 `fbf18f73`）。开关打开时对应规范段随系统提示词下发，所有用户可用。

其余方法论技能**不产品化**：它们要么依赖特定技术栈与团队流程，要么篇幅大、默认开启会挤占每个用户的上下文，交给用户自己按需安装更合适。
