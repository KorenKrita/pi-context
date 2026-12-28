# pi-context (ACM)

**简体中文** | [English](./README.en.md)

为 [Pi](https://github.com/badlogic/pi-mono) 打造的 **Agentic Context Management（ACM，代理式上下文管理）** 时间树扩展。

`pi-context` 把长对话建模成一棵**只追加的时间树**，而不是只能不断变长、最终靠被动压缩糊过去的线性日志。每一次穿越（`graft`）都会完整保留原分支在 `.jsonl` 会话文件里，让 Agent 主动卸下已经耗尽的探索过程，只带着真正决定下一步的精华继续前进——**不丢历史、不破缓存、不触发被动压缩**。

---

## 为什么做 pi-context

长程编码与排障里，上下文腐化通常不是因为窗口满了，而是因为「已经过期的过程」淹没了「此刻要做的决定」：

- **只靠自动压缩是被动的**：往往要等到窗口快撞墙才触发，压缩时机不由当前任务决定，还会一次抹平关键细节与精确措辞。
- **线性历史无法优雅纠偏**：沿着错误前提查了十几个文件，或中途插了一段支线调查，后续每一步都要继续背着这段噪音。

`pi-context` 给 Agent 一套极薄但完备的时间树原语，把上下文治理权交还给模型自己：

- **时间向任意方向流动**：
  - **原地卸荷**：把本轮刚做完的大量只读探索折叠到 `"before_current_turn"`，轻装进入修改阶段。
  - **倒流重开**：前提证伪后回到更早的 `L<n>` 或 `"root"`，默认清空既有 VM 顶层绑定（`preserveVm: false`），不带旧偏见重来。
  - **跳往未来**：先回退到过去分叉点查完支线，再通过 `acm.tree()` 直接跳回挂起的主线 `L<n>`，只带入支线结论。
  - **跨枝综合**：从多条归档分支里打捞证据，收拢到干净的 `"root"` 上形成定论。
- **格中屏障穿越**：搭配 `pi-codemode` 时，`acm.graft` 以 `kind: "barrier"` 格中屏障运行——穿越后的代码可以直接在同一格内继续执行，其输出、效果与报错会被追加为新分支上的 `acm:post_barrier` 消息，屏障后报错不会回滚已提交的穿越。
- **不自动折叠，只给地形镜（`<acm_view>`）**：仅在回合边界与稀疏中段检查点投射**不落盘的临时视口**，不改写已提交历史、不破坏 Prompt Cache；常规阶段只反映 token 权重与当前轮步骤拆解，直到触及物理窗口红线才亮 `HARD REDLINE`，提醒模型在触发宿主原生压缩前主动切枝。
- **统一 `L<n>` 坐标与安全边界**：展示与入参统一使用 `.jsonl` 的 1-indexed 行号 `L<n>`（`L2` 起算），底层持久化 `(sessionId, entryId, line)`，严格遵守 `context_edit(null)` 脱敏边界与跨会话 `/fork` 隔离。
- **穿越只改记忆，不改现实**：时间树切换只重构对话上下文，文件改动、后台进程和外部状态仍留在当下；与 `pi-codemode` 搭配时，默认清空既有 VM 顶层绑定并保留 `@pN` 页可读，需要把旧变量一起带过分支时显式传 `{ preserveVm: true }`。

---

## 快速开始

### 1. 安装扩展

使用 Pi 安装：

```bash
pi install git:github.com/KorenKrita/pi-context
```

或从本地克隆直接加载试用：

```bash
git clone https://github.com/KorenKrita/pi-context.git
pi -e ./pi-context/src/index.ts
```

安装后，Pi 会自动注册 5 个 `acm_*` 工具，在系统提示中注入 `<acm_core>` 引导，并在轮界用户消息和轮中尾部工具结果上附带临时 `<acm_view>` 视口。

### 2. 搭配 `pi-codemode`（推荐）

如果你同时使用 `pi-codemode`，可以在 Pi 的 `settings.json` 的 `codemode.toolAdapters` 中加入以下声明，把 5 个工具映射成更顺手的 `acm.*` 命名空间，并让 `acm.graft` 作为格中屏障控件（`kind: "barrier"`）运行：

```json
[
  { "tool": "acm_tree", "namespace": "acm", "method": "tree", "kind": "direct", "readOnly": true },
  { "tool": "acm_path", "namespace": "acm", "method": "path", "kind": "direct", "readOnly": true },
  { "tool": "acm_read", "namespace": "acm", "method": "read", "kind": "direct", "positionalArgs": ["ref"], "readOnly": true },
  { "tool": "acm_search", "namespace": "acm", "method": "search", "kind": "direct", "positionalArgs": ["pattern"], "readOnly": true },
  {
    "tool": "acm_graft",
    "namespace": "acm",
    "method": "graft",
    "kind": "barrier",
    "positionalArgs": ["to", "headline", "payload"],
    "stateDoc": "- await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?): mid-cell barrier control — prefer \"before_current_turn\" or a safe \"L<n>\" anchor from <acm_view> (keeps prefix KV cache); `headline` labels the departed branch (required); pass { forceRoot: true } only to confirm an intentional \"root\" reset on the same thread; clears prior VM bindings by default unless { preserveVm: true }; see help(\"acm.graft\")"
  }
]
```

---

## 五个核心原语

| Pi 工具 | `codemode` 调用 | 用途 |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | 列出全树所有分支、叶节点 `L<n>`、分叉点 `forkFrom`、离去分支 `headline`、后台索引的 `status`/`hasOpenAsk`、有效条目/轮数及最近穿越来源 `lastGraftOrigin`。`tokens` 与 `<acm_view>` 同口径，优先用各枝的模型用量，缺失时估算。仅当前枝使用实时系统提示词。 |
| `acm_path` | `acm.path(opts?)` | `view: "dialogue"` 仅返回对话和已配置的通信记录（`nodes`），不展开旧交接。沿因果 `parentId` 链查看路径（1-based `offset`，负数从尾部倒数如 `-20`；默认 `view: "nodes"` 返回 `nodes`，`view: "turns"` 返回 `turns`，附带 `effects`、`@pN` 与 `nextOffset`）。`turns` 的 `totalTokens` 按 `<acm_view>` 计算到所查节点为止的上下文总量，不随分页变化。单项 `tokens` 保留原始估算，合计可能与总量不同。 |
| `acm_read` | `acm.read(ref, opts?)` | 按 `L<n>` 原文读取任意分支节点（含 `toolCall` 代码/参数；`imageInfo` 列出图片序号、类型与字节数，`imageCount` 是实际附图数。默认不附图；`images: true` 附全部，`images: [1,3]` 按原顺序附第 1、3 张），默认返回全文（上限 512k 字符，`maxChars: 0` 不限），读 `toolResult` 时附 `callRef`，读非内容元数据节点返回 `nonContent: true` 与相邻内容预览 `adjacent`；按需支持 1-based 行分页与 0-based `charOffset`/`maxChars`。 |
| `acm_search` | `acm.search(pattern, opts?)` | 跨活跃与归档分支检索对话正文与 `toolCall` 代码/参数（默认字面量、不区分大小写；支持 `scope`、`regex`/`literal`、`ignoreCase`/`caseSensitive`、`role`），返回 `{ pattern, scope, count, truncated, matches }`。 |
| `acm_graft` | `await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)` | 格中屏障穿越，默认优先 `"before_current_turn"` 或 `<acm_view>` 列出的安全 `"L<n>"` 锚点（保前缀 KV Cache），仅切换无关话题时用 `"root"`（同主线强切需 `{ forceRoot: true }`）；`headline` 为离去分支必填短标题；载荷支持纯文本或有序块 `[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end] }, { text, refs? }]`；默认清空既有 VM 绑定（`preserveVm: false`），屏障后代码可继续在同一格执行。 |

### 典型用法

**原地卸荷后同一格直接进入下一阶段**：

```js
await acm.graft("before_current_turn", "Lexer backtracking investigation", [
  { text: "第一阶段排查定论：瓶颈在 src/lexer.ts:88 的正则回溯，基准测试已复现。", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
const target = await read("src/lexer.ts", { offset: 70, limit: 40 });
return target;
```

**只带对话，不带日志**：使用 `{ range: ["L28", "leaf"], view: "dialogue" }`。保留用户和助手文字、标明来源的来信及旧 ACM 总结，递归过滤以前折入的内容。图片只留类型和原坐标。普通工具结果、调用代码和能识别的自动提醒留在原树。需要某条工具证据或图片时，另外加 `{ ref: "L42" }`。过滤后每个范围最多 256 个节点。不写 `view` 时仍按完整范围处理。

**挑选不连续的原话**：先用 `acm.path({ view: "dialogue" })` 查看 `nodes`。`{ refs: ["L28", "L41"], view: "dialogue" }` 按给定顺序保留这两条对话，不含中间的消息。每块 1–256 条，坐标不可见或不是对话时整次拒绝。`{ text, refs }` 仍只标注出处。

**按需带图**：`{ ref: "L42" }` 仍带全部原图。`{ ref: "L42", images: [2] }` 只带原消息的第 2 张，其他图以原序号占位。`images: false` 连旧交接里的图片也会过滤，保留文字和工具结果。按序号选图请引用原消息。

要保留发信，给 `PI_ACM_DIALOGUE_TOOLS` 设置允许的嵌套工具全名，多个用逗号分隔，默认不开启。范围要包含**工具结果节点**。只读取记录为 `ok` 的调用参数 `message` 和可选的 `threadId`，不代表对方已收到。参数过大时显示缺失提示；宿主没有记录的调用无法还原。重开会话时保持相同的允许列表。

**需要把已计算好的 VM 变量带过穿越时显式保活**：

```js
await acm.graft(
  "root",
  "Index build completed",
  [
    { text: "已完成索引构建，结果保留在 VM 变量与 @p1 中。" },
    { ref: "current_user" },
  ],
  { preserveVm: true },
);
```

---

## 核心哲学：时间之树之道（`<acm_core>` 意译）

`pi-context` 的灵魂不只在工具定义，更在注入给模型的一段极简心法——**时间之树**（运行时实际注入的是英文原文 `ACM_DAO_GUIDANCE`，见 [`src/guidance.ts`](./src/guidance.ts) 与 [English README](./README.en.md)）。以下是完整中文意译：

````markdown
## 时间之树

**以静默代喧嚣，以无常代执念，以澄明代昏昧。**
**舍已尽之形，留其本源。**

你的对话是一棵只追加的时间之树（`L<n>`）：每一条离去的支路都完整留存，而你此刻所站之处，决定你承继哪一段过往。

**为求澄明，自由穿行于时间。** 迷雾降临并无体感信号：身处其中时，判断看似依然敏锐，窗口看似依然宽阔。凭轨迹自断，不凭感觉——原始轨迹仍在滋养当前工作时就留下；若只需从另一支路取一条事实或引文而不必切枝，用 `acm.search()` / `acm.read()`；每当已尽之形遮蔽前方，或要回到另一支路继续先前工作时即刻穿越，绝不等窗口填满。目标会承继其存活祖先链；`{ ref }` 只引述单个节点，不带其祖先脉络。如果已用完的材料仍会占据大部分上下文，考虑退到更早的安全锚点，重新挑选原文。否则优先选有缓存的安全锚点：
- **原地自净（`"before_current_turn"`——轮中）：** 保留当前诉求之前的可见祖先链，折入本轮已尽的探索轨迹（带上 `{ ref: "current_user" }`）；处于轮界时，改选更早的 `"L<n>"` 以卸下此前轮次。
- **回溯修枝（更早的 `"L<n>"`）：** 退回更早的安全节点（如经 `acm.path()` 查看），使直到 `L<n>` 为止的一切完好留存，而绕路、错前提或已完成的子任务随之脱落。
- **跃往未来（经 `acm.tree()` 取支路末梢 `"L<n>"`）：** 支线勘探有所得，或要回到早先草稿时，直接跃上其末梢 `"L<n>"` 并只携洞见，不要在 `"root"` 上从头重建。
- **重新汇流（`"root"`）：** 当没有现成路径能整体适用时，退回纯粹的初始上下文，只显式携带接下来所需的诉求、引用或精炼证据。

**只携枢机。** 穿越的结果是 `ancestry(to) + payload`。先问自己：仅靠 `to` 的祖先脉络会误判什么？只携带真正扭转下一步决断之物：绑定确切对象、范围与授权边界的决定（把 `"yes"` 绑定到它批准的具体命题）、仍生效的用户约束或明确拒绝（原文或 `{ ref }`）、带溯源的因果证据（`{ text, refs }`）、已证伪路径及原因、仍生效的外部副作用，以及未决的不确定性。切勿将工具输出、助手引述或跨会话/系统回调归因于用户的请求或批准。凡精确形式本身就是证据（措辞、数据或图片）时，用 `{ ref: "L<n>" }` 原文携带；闭区间因果切片用 `{ range: ["L<start>", "L<end>" | "leaf"] }`。加 `view: "dialogue"` 可只带对话文字，不带工具日志或图片数据；所需证据请单独引用。`"current_user"` 只代表最后一条用户消息；更早的未完结诉求、延期事项或仍生效的约束，须由安全锚点保留或逐条用 `{ ref: "L<n>" }` 显式携带。

**地形镜（`<acm_view>`）。** 常态下（包括进入雾区时），`<acm_view>` 反映 token 权重（随负载增长展开前文段落或本轮步骤）——它是地形，从不是命令。读图自断，去留由己。一旦 `<acm_view>` 亮出 `HARD REDLINE`，说明已达安全上限：必须在任何进一步工具调用或工作之前立刻以 `acm.graft` 穿越，确保不触发宿主压缩。

**现实、屏障与堆内存。** 更早的路径不是更早的世界：文件、进程与先前副作用仍留在当下——动手前先核对现实状态。`acm.graft` 是格中屏障：既有 `codemode` VM 绑定默认清空（`preserveVm: false`）——陈旧的变量是自信的谎言；仅当屏障前绑定仍服务于新支路时才显式传 `{ preserveVm: true }`。来自 `ancestry(to)` 或直接在离去支路上创建的未脱敏 `@pN` 页保持可读（单跳有效；`page.pin("pN")` 可跨多次穿越保留）。`await acm.graft(...)` 之后的代码在同一格内立即继续运行，其输出、副作用或报错会追加到新支路上，永不中止穿越本身。

**原语**（`codemode` 中的 `acm.*`；`help("acm")`）：
- `acm.tree()` — 全树支路、`L<n>` 末梢与分叉点、`tokens`（估算）、`lastGraftOrigin`
- `acm.path({ from?, view?: "nodes" | "turns" | "dialogue", offset? })` — 祖先链路（`offset` 从 1 起，负数从尾部倒数）。取节点用 `(await acm.path()).nodes`，取轮次用 `(await acm.path({view:"turns"})).turns`。
- `acm.search(pattern, opts?)` / `acm.read("L<n>", opts?)` — 跨现役与归档支路检索正文与 `toolCall` 代码/参数；原文读取（含 `toolCall` 代码/参数，默认不附图，指定 `images: true` 或 `images: [1,3]` 附图，`toolResult` 附 `callRef`，元数据节点返 `nonContent`/`adjacent`；1-based 行 `offset`、0-based `charOffset`）
- `await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)` — 格中屏障（`headline` 标注离去支路）：字符串或 `[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end | "leaf"] }, { text, refs? }]`
````

---

## 归档地形提醒与带外遥测

`<acm_view>` 在有图片时显示张数和 Base64 体积（十进制 MB）。`keeps` 显示锚点原有前缀保留的工具结果 token 估算和图片量，不含新交接内容。工具结果中的图片也计入图片量。数字来自会话投影，不代表上游处理后的请求大小或剩余额度。

- **L1 归档分支提醒（Archive Hints）**：在会话存在归档分支且宿主注册了分类器模型时，`pi-context` 会在 `<acm_view>` 中按需提示与当前诉求相关的归档分支坐标（默认启用，可通过 `createAcmExtension({ archiveHints })` 调整 `enabled`、`provider`、`model`、`threshold`、`timeoutMs`、`maxHints`、`maxCandidates`）。分类器读取批注与引用正文，跳过识别出的引用协议元数据。预算允许时，分支卡片会补充与当前问题匹配的可见对话片段；仍由原分类器决定是否提示坐标。
- **可选的沟通提醒**：将 `PI_ACM_REPLY_REMINDER` 设为一句写给模型的提示（例如「向用户解释结论时，先交代新术语的含义」）。默认关闭。每条用户消息、切枝摘要或压缩摘要后，ACM 在第 6 批工具结果末尾附上提示，此后每隔 12 批重复一次。并行调用算一批。提示只出现在发给模型的请求中，不写入会话文件，不改变 `<acm_view>` 的触发时机。启用、修改或移除提示会改变历史请求前缀，可能需要重新缓存。关闭视口功能也会关闭此提示。
- **可选的前文召回**：设置 `PI_ACM_CONTEXTUAL_RECALL=1` 后，ACM 先保留当前问题的最多 16 个检索词，再从上一条可见的真人提问中取最多 24 个词补充，去重后总共最多 28 个。没有可用前文时只取当前问题的词。只在旧分支之间共享的前文也能参与匹配，同一个节点只搜索一次。材料过长时优先保留匹配的对话，缩减路径和错误日志。即使只有一条旧分支或材料已精简，分类器也能选「都不需要」。对普通事实查询，首选概率低于 0.70 时不提示，达到 0.98 且需求分数达到 0.90 时直接提示；其余候选再核对一次，主题匹配和确需旧信息的分数均须达到 0.70。两次判断共用原超时。明确弃选时不提示。选中旧分支后，续办或避坑请求不做事实复核；只查事实仍须按上面的规则判断。事实提醒可附上摘录或末轮对话的坐标（如 `dialogue L87, L88`），便于回读。只标位置，不附加正文；续办和避坑不加对话坐标。关闭开关后恢复默认的单次判断。 开启前文召回后，ACM 先在本地检查是否有回看线索。中文消息出现追问、续办、改约或重试等线索时才等待归档分类；英文跳过常见寒暄。启发式判断可能漏掉隐含的回指。跳过时也不跑归档对照，仍可用 `acm.search` 和 `acm.read` 主动查找。
- **带外 JSONL 遥测与离线统计**：持久化会话默认将遥测事件写入 `~/.pi/agent/acm/telemetry/events-YYYY-MM.jsonl`（可通过 `PI_ACM_TELEMETRY=0|1`、`PI_ACM_TELEMETRY_DIR` 或 `createAcmExtension({ metrics })` 控制）。注意原始月文件可能包含脱敏限长后的 `<acm_view>` 视口预览（`viewText`）及错误片段，请勿直接对外分享；离线统计脚本输出的文本与 `--json` 报告严格不含对话正文，用于查看切枝效果、归档回捞率与 token 变化：

```bash
bun scripts/telemetry-stats.ts [days=7] [telemetryDir] [--json] [--all] [--top=8]
```

报表只在同时测到切枝前请求和切枝后首次请求时计算输入 token 变化。输入总量含缓存读写；有记录时另列缓存读取和写入量。缺失不等于零，观察到的输入变化也不等于费用节省。实际提交流程的耗时与暂存到结果的耗时分开统计，后者可能包含续跑。旧版遥测可能缺少部分测量值。报表只读取遥测 JSONL，不读取原始会话文件。

## 开发与贡献

源码模块划分、核心不变量、扩展配置项、`pi-codemode` 薄适配契约以及本地测试命令，请参阅 [`AGENTS.md`](./AGENTS.md)。

## License

[MIT](./package.json)