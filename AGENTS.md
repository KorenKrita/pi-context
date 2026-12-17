# AGENTS.md — pi-context (ACM)

## 概述

**pi-context** 是 Pi 的 Agentic Context Management（ACM）时间树扩展。会话被建模为只追加的因果树，每次穿越（`graft`）仅重构对话上下文，不回滚文件、进程或外部状态。

- TypeScript ESM，source-first：`package.json` 的 `pi.extensions` 指向 `./src/index.ts`，Pi 直接加载 `src/*.ts`。
- 暴露 5 个底层原语工具，经宿主 `codemode.toolAdapters` 薄声明映射为 `acm.*` 命名空间。

## 模块划分

| 路径 | 职责 |
| :--- | :--- |
| `src/index.ts` | 扩展入口（`createAcmExtension` 及默认导出）；注册 5 个 `acm_*` 工具及 `before_agent_start`、`context`、`turn_end`（含 `appendPostBarrierEntries`）、清理钩子 |
| `src/queries.ts` | 只读查询工具（`acm_tree`、`acm_path` 节点与 `view: "turns"` 回合视图、`acm_read`、`acm_search`）的参数/输出 Schema、构建器及 `validateSearchRegex` 回溯保护 |
| `src/coords.ts` | 会话索引（`buildSessionIndex`、`createBranchIndexView`）与 `L<n>`（1-indexed `.jsonl` 行号，`n >= 2`）坐标解析；`resolveSetupRootId`、`sliceEffectiveBranch`、`isSafeGraftTarget`、`findNearestSafeEntry`、效果/页/图文提取与 token 估算 |
| `src/graft.ts` | `prepareGraft`（校验目标、语义别名、payload 块与 92% 预算保护）、`collectDepartedPageIds`、`formatPlainGraftSummary`、`projectAcmContext`（相邻 `TextContent` 以 `"\n\n"` 合并、保留图文交错顺序、校验 `context_edit(null)` 与跨会话 `/fork` 缺失引用） |
| `src/telemetry.ts` | 共享分支拓扑计算、用户回合边界临时 `<acm_view>` 视口（含 `branch_summary` 标题/摘要预览与归档地形提示渲染）与单轮中段步骤拆解临时 `<acm_view>`（纯内存基准、4 步冷却下限、`min(60k, max(20k, 12% window))` 步长 / 10 步兜底 / 48% 起雾线 / 84% 红线豁免） |
| `src/archive-hints.ts` | L1 全树归档坐标提示（默认单次；`PI_ACM_CONTEXTUAL_RECALL=1` 参考上轮可见提问，可弃选或在同一超时内复核一次事实候选）（在 `before_agent_start` 仅针对 `messageType === "user"` 调用 Pi 分类器注册表，独占工作卡并融合离枝后台 `status`/`hasOpenAsk`、3 道原子是非门控 + 纯多选分支路由、统一 0.65 门槛、`context_edit(null)` 脱敏隔离、4000ms 超时 fail-open） |
| `src/ambient-jev.ts` | 后台常态化 Jev 协调器（`agent_settled` 轮级语义打标与未决账本派生、`acm_graft` 严厉版 A 预检安检门与 HARD REDLINE 豁免、离枝后台状态索引、零 `.jsonl` 写入的去抖原子 sidecar JSON 缓存及 `context_edit` 指纹失效保护） |
| `src/metrics.ts` | 外置按月追加 JSONL 遥测写入器（`~/.pi/agent/acm/telemetry/events-YYYY-MM.jsonl`）、公共现场还原信封（`sessionFile`/`entriesCount`/`leafId`/`leafLine`/`runId`）与 12 类判断/输出事件 Schema |
| `src/guidance.ts` | 注入给模型的英文 `<acm_core>` 引导文案（`ACM_DAO_GUIDANCE`）与导出参考声明 `ACM_CODEMODE_TOOL_ADAPTERS` |
| `test/acm.test.ts` | 核心单测与端到端集成测试（含对相邻 `../pi-codemode` 的 QuickJS 集成用例） |

## 扩展选项与遥测默认值

`createAcmExtension(options?: AcmExtensionOptions)` 支持三项配置：

- `disableTelemetry?: boolean`：关闭临时 `<acm_view>` 与 L1 归档地形提示注入（适用于短生命周期子 agent）。
- `telemetry?: Partial<TelemetryConfig>`：覆盖 `DEFAULT_TELEMETRY_CONFIG`（默认 `fogRatio: 0.48`、`redlineRatio: 0.84`、`minMidTurnSteps: 4`、`maxMidTurnSteps: 10` 等）。
- `archiveHints?: ArchiveHintsConfig`：覆盖 `DEFAULT_ARCHIVE_HINTS_CONFIG`（默认 `enabled: true`、`provider: "typesafe"`、`model: "jev-latest"`、`threshold: 0.65`、`timeoutMs: 4000`、`maxHints: 2`、`maxCandidates: 60`）。
- `ambientJev?: AmbientJevConfig`：覆盖 `DEFAULT_AMBIENT_JEV_CONFIG`（默认 `enabled`/`provider`/`model` 跟随 `archiveHints`、`timeoutMs: 3000`、持久化会话 sidecar 缓存目录默认 `~/.pi/agent/acm/ambient`，传 `null` 关闭落盘）。
- `metrics?: AcmMetricsConfig`：配置外置 JSONL 统计采集（与 `disableTelemetry` 独立；默认对落盘会话开启并写入 `~/.pi/agent/acm/telemetry/events-YYYY-MM.jsonl`，测试/内存会话默认关闭；支持 `dir`、`enabled`、`maxViewChars`、`maxErrorChars`、`sink` 及环境变量 `PI_ACM_TELEMETRY` / `PI_ACM_TELEMETRY_DIR`）。

## 5 个原语

| 底层工具 | `codemode` 调用 | 作用 |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | 列出全树分支、叶节点 `tip`、分叉点 `forkFrom`、轮数、估算 `tokens` 与最近穿越来源 `lastGraftOrigin` |
| `acm_path` | `acm.path(opts?)` | `view: "dialogue"` 仅返回对话和已配置的通信记录（`nodes`），不展开旧交接。沿 `root -> activeLeaf`（或 `from: "L<n>"`）遍历因果路径（1-based `offset`）；`view: "nodes"` 返回 `nodes`（含 `effects`/`@pN`/graft 块），`view: "turns"` 返回 `turns` |
| `acm_read` | `acm.read(ref, opts?)` | 按 `L<n>` 分页读取任意分支节点原文，默认仅列图片信息，`images: true` 附全部图片，`images: [2]` 附第 2 张（1-based 行 `offset/limit/lineNumbers`，0-based `charOffset/maxChars`，截断时返回 `next`） |
| `acm_search` | `acm.search(pattern, opts?)` | 跨活跃与归档分支执行子串/正则搜索（默认字面量、不区分大小写；支持 `regex/literal`、`ignoreCase/caseSensitive`），返回 `{ pattern, count, truncated, matches }` |
| `acm_graft` | `await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)` | 单元格中段屏障控件（`kind: "barrier"`，在当前 tool batch 成功落盘的 `turn_end` 原子提交）；`to` 支持 `"root"`、`"before_current_turn"` 或安全 `"L<n>"`；`headline` 为离去分支必填短标题（供 `acm.tree()` 与 `<acm_view>` 展示）；`payload` 支持字符串或有序 `[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end] }, { text, refs? }]`（支持 `"current_user"` 与区间终点 `"leaf"`）；默认清空既有 VM 顶层绑定（`preserveVm: false`，`@pN` 页保持可读），传 `{ preserveVm: true }` 可保活；屏障后代码继续在同一格运行，其输出/错误会作为 `acm:post_barrier` 自定义消息追加到新分支（屏障后报错不回滚 graft） |

## 核心不变量

- **坐标与持久引用**：`.jsonl` 第 1 行为 session header，第 `i` 个 entry 位于 `L(i + 2)`。跨分支持久引用同时记录 `{ sessionId, entryId, line }`，经 `/fork` 到不同会话且源节点不存在时显式投影为 `[missing ref · L<n>]`，绝不按行号误指。对 `L0`/`L1` 保持原错误码不变，并在错误消息中提示 `L1` 为会话头、合法坐标从 `L2` 起算。
- **单轮多次切枝穿透**：`findLatestVisibleUserEntry` 沿当前有效分支倒序扫描时，既识别字面 `role: "user"` 节点，也递归穿透 `acm_graft` `branch_summary.details.blocks` 中的 `verbatim` / `verbatim_range` 块，按原用户节点的数字行号取最新一条可见用户消息（严格排除 `context_edit(null)` 隐藏项及跨会话引用）；`before_current_turn` 与 `{ range: ["current_user", ...] }` 锚定在当前分支的承载摘要上，保证 `parentId` 链不断裂。
- **安全锚点与原子提交**：目标节点祖先链上不得存在未配对 `toolCall`；`acm_graft` 仅在 `turn_end` 且 `outcome === "completed"`、无 error、未 abort、匹配当前 batch 时调用 `branchWithSummary` 提交，同一 batch 内拒绝二次暂存。
- **脱敏边界**：被 `context_edit(null)` 隐藏的节点不可作为 graft 目标或引用，不进入 `acm_path`/`acm_search`/`acm_read`，也不会把正文静态烘焙进 `branch_summary.summary` 或移交 `@pN` 页。
- **前缀缓存与投影**：不改写已提交历史消息；用户回合边界与单轮工具循环中段的 `<acm_view>` 仅在 `context_with_system` 阶段临时投影，不落盘、下一拍自动消失；`projectAcmContext` 合并相邻文本块（`"\n\n"`）防 provider 粘连，同时保留单节点内多图文字交错顺序。

## 与 `pi-codemode` 的薄适配契约

- `pi-context` 不直接依赖 `pi-codemode` 运行时，仅在 `src/guidance.ts` 导出参考声明 `ACM_CODEMODE_TOOL_ADAPTERS`（含 `namespace: "acm"`、`positionalArgs` 与 `acm_graft` 的 `kind: "barrier"`、`stateDoc`、`helpDescription`）。**运行时注意**：`pi-codemode` 实际从宿主 Pi 的 `settings.json`（及其同步源模板）的 `codemode.toolAdapters` 读取配置；仅修改 `src/guidance.ts` 不会自动生效，改动适配器声明、`stateDoc` 或 `helpDescription` 时必须同步宿主配置。
- `branch_summary.details` 写入 `preserveVm`（默认 `false`，显式传 `{ preserveVm: true }` 时为 `true`）、`structuredPageHandoff: true` 与显式 `handedOffPageIds` 数组（无页时为 `[]`）：`pi-codemode` 据此在分支切换时按需清空或保活 QuickJS VM，并续接离开分支与屏障后创建的 `@pN` 页。

## 本地验证与文档约定

```bash
bun run verify     # 运行 bun test && bun run typecheck
bun test           # 仅跑单元测试与 QuickJS 集成用例
bun run typecheck  # 运行 tsc --noEmit && tsc -p tsconfig.test.json --noEmit（覆盖 src/ 与 test/）
```

- 公开文档（`README.md` 默认中文、`README.en.md` 英文镜像）面向终端用户，不放本机绝对路径或私有脚本；改动 `ACM_DAO_GUIDANCE` 时同步更新两份 README 中的原文块。
- 若在启用了 AOT 编译的 Pi-Bolt 环境中修改了 `src/`，测试通过后需重新编译扩展。