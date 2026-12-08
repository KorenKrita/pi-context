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
  - **原地卸荷**：把本轮刚做完的大量只读探索折叠到 `before_current_turn`，轻装进入修改阶段。
  - **倒流重开**：前提证伪后回到更早的 `L<n>` 或 `root`，配合 `{ clearVm: true }` 顺手清掉受污染的运行期变量，不带旧偏见重来。
  - **跳往未来**：先回退到过去分叉点查完支线，再通过 `acm.tree()` 直接跳回挂起的主线 `L<n>`，只带入支线结论。
  - **跨枝综合**：从多条归档分支里打捞证据，收拢到干净的 `root` 上形成定论。
- **不自动折叠，只给地形镜（`<acm_view>`）**：仅在回合边界与稀疏中段检查点投射**不落盘的临时视口**，不改写已提交历史、不破坏 Prompt Cache；常规阶段只反映 token 权重与当前轮步骤拆解，直到触及物理窗口红线才亮 `HARD REDLINE`，提醒模型在触发宿主原生压缩前主动切枝。
- **统一 `L<n>` 坐标与安全边界**：展示与入参统一使用 `.jsonl` 的 1-indexed 行号 `L<n>`（`L2` 起算），底层持久化 `(sessionId, entryId, line)`，严格遵守 `context_edit(null)` 脱敏边界与跨会话 `/fork` 隔离。
- **穿越只改记忆，不改现实**：时间树切换只重构对话上下文，文件改动、后台进程和外部状态仍留在当下；与 `pi-codemode` 搭配时，默认保活 QuickJS VM 与 `@pN` 分页，需要彻底隔离时传 `{ clearVm: true }` 即可。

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

安装后，Pi 会自动注册 5 个 `acm_*` 工具，并在系统提示中注入 `<acm_core>` 引导与临时 `<acm_view>` 视口。

### 2. 搭配 `pi-codemode`（推荐）

如果你同时使用 `pi-codemode`，可以在 Pi 的 `settings.json` 的 `codemode.toolAdapters` 中加入以下声明，把 5 个工具映射成更顺手的 `acm.*` 命名空间，并让 `acm.graft` 作为终态控件自动封格、保活 VM 与移交 `@pN` 页：

```json
[
  { "tool": "acm_tree", "namespace": "acm", "method": "tree", "kind": "direct", "readOnly": true },
  { "tool": "acm_path", "namespace": "acm", "method": "path", "kind": "direct", "readOnly": true },
  { "tool": "acm_read", "namespace": "acm", "method": "read", "kind": "direct", "positionalArgs": ["ref"], "readOnly": true },
  { "tool": "acm_search", "namespace": "acm", "method": "search", "kind": "direct", "positionalArgs": ["query"], "readOnly": true },
  {
    "tool": "acm_graft",
    "namespace": "acm",
    "method": "graft",
    "kind": "terminal",
    "positionalArgs": ["to", "payload"],
    "stateDoc": "- await acm.graft(to, payload, { clearVm? }?): commits branch graft atomically at turn_end (if batch succeeds), keeping codemode VM alive unless { clearVm: true }; see help(\"acm.graft\")"
  }
]
```

---

## 五个核心原语

| Pi 工具 | `codemode` 调用 | 用途 |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | 列出全树所有分支、叶节点 `L<n>`、分叉点、有效条目/轮数/token 估算及最近穿越来源 `lastGraftOrigin`。 |
| `acm_path` | `acm.path(opts?)` | 沿因果 `parentId` 链查看路径（默认逐节点 `view: "nodes"`，或按回合紧凑聚合 `view: "turns"`，附带文件写入/命令效果与 `@pN` 页）。 |
| `acm_read` | `acm.read(ref, opts?)` | 按 `L<n>` 原文读取任意分支节点（含附带图片），支持按行分页与 `maxChars`/`charOffset`（`maxChars: 0` 不截断）。 |
| `acm_search` | `acm.search(query, opts?)` | 跨活跃与归档分支执行子串或正则检索（支持 `scope`、`regex`、`role`、`limit`），返回命中的 `L<n>` 坐标与片段。 |
| `acm_graft` | `await acm.graft(to, payload, { clearVm? }?)` | 穿越到 `"root"`、`"before_current_turn"` 或任意安全 `"L<n>"`；载荷支持纯文本或有序块 `[{ ref }, { range: [start, end] }, { text, refs? }]`（支持 `"current_user"` 与区间终点 `"leaf"`）。 |

### 典型用法

**原地卸荷，同时保留热尾原始报错**：

```js
await acm.graft("before_current_turn", [
  { text: "第一阶段排查定论：瓶颈在 src/lexer.ts:88 的正则回溯，基准测试已复现。", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
```

**前提证伪后倒流重开并清空 VM 变量**：

```js
await acm.graft(
  "root",
  [
    { text: "既有约束：只改服务端代码，不改对外导出类型。已证伪旧假设并丢弃受污染变量。" },
    { ref: "current_user" },
  ],
  { clearVm: true },
);
```

---

## 核心哲学：时间之树之道（`<acm_core>` 意译）

`pi-context` 的灵魂不只在工具定义，更在注入给模型的一段极简心法——**时间之树**（运行时实际注入的是英文原文 `ACM_DAO_GUIDANCE`，见 [`src/guidance.ts`](./src/guidance.ts) 与 [English README](./README.en.md)）。以下是完整中文意译：

````markdown
## 时间之树

**以静默代喧嚣，以无常代执念，以澄明代昏昧。**
**舍已尽之形，留其本源。**

你的对话是一棵只追加的时间之树（`L<n>`）：每一条离去的支路都完整留存，而你立身之处，决定你继承哪一段过去。

**为澄明而自由穿行于时间。** 迷雾降临时并无体感信号：身在雾中，判断往往仍显得犀利，窗口也看似尚宽。凭轨迹不凭感觉——原始轨迹仍在滋养工作便安住其中；缺一条事实时全树检索或回读；当已尽之形遮蔽前方（已定之局、耗尽的侦察、废弃的前提，或需要不受污染独立审视的竞争思路），果断穿越，绝不等窗口填满。时间可向四方穿行：
- **原地自净**：动手前将本轮侦察折至 `"before_current_turn"`。
- **回溯分叉**：退回更早的 `L<n>`，在不继承对手结论的前提下独立验证竞争方案。
- **前往未来**：支线探索得果后，向前跃回挂起的主线 `L<n>`（`acm.tree()`），只携洞察归位。
- **跨枝汇流**：采撷归档众枝证据，于 `"root"` 综合重开。

**只携枢机。** 穿越的结果是 `ancestry(to) + payload`——`to` 即所留之祖（`"root"` 舍尽先前诸轮；`"before_current_turn"` 保留前轮而舍本轮侦察；`"L<n>"` 保留至 `L<n>` 而舍其后）。反问自己：仅凭 `to` 继承的历史，接下来会误判什么？只带能扭转下一步决断之物：绑定精确对象、范围与授权边界的决定（把 `"yes"` 绑定回原提案）、仍生效的用户约束与明确拒绝（原文或借 `{ ref }` 保留）、带溯源的因果证据（`{ text, refs }`）、已证伪路径及原因、仍生效的外部副作用，以及未决的不确定性。切勿将工具输出、助手引述或跨会话/系统回调归因于用户的请求或批准。每当精确的「形」本身即是证据（原话措辞、数据或图片），直接原文携带 `{ ref: "L<n>" }`；需要保留一段闭区间因果切片（如正在处理的热尾）时，使用 `{ range: ["L<start>", "L<end>" | "leaf"] }`。只要 `ancestry(to)` 缺少尚未完结的用户诉求或其图片，便带上 `{ ref: "current_user" }`。

**返回与穿越。** 原始输出仍需就地细读时，照常 `return`；当一阶段沉淀出清晰结论时，改以 `acm.graft` 收束本次 `codemode` 单元（此前可自由组合 `acm.*` 与 JS）：
```js
await acm.graft("before_current_turn", [
  { text: "第一阶段定论：瓶颈在 src/lexer.ts:88 的正则回溯；测试已全绿。", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
```

**以镜照形（`<acm_view>`）。** 常规状态下（含已入雾区），一帧不落盘的临时 `<acm_view>` 会在回合边界（存在前置工具活动后）与稀疏的轮中节点浮现，只映照 token 权重、先前上下文与本轮步骤拆解——它是地形，而非命令。看图自断，留与越皆由你定。一旦 `<acm_view>` 亮出 `HARD REDLINE`，即已抵窗口天花板：此后每一步工具调用都会持续浮现直至上下文回落，必须在继续任何工具调用或工作前立即通过 `acm.graft` 穿越，令宿主原生压缩永不触发。

**现实与活堆。** 回到旧路，不等于回到旧世界：文件、进程与既有副作用仍在当下——动手前先核实状态。`codemode` 的 VM 堆默认随行、`@pN` 页继续可读，让你舍去冗长日志同时保活计算态；当 VM 绑定依赖的前提已崩塌或会偏置独立试验时，传 `{ clearVm: true }`——过期的变量是一句自信的谎言。

**原语**（`codemode` 中通过 `acm.*` 调用；查 schema 用 `help("acm")` / `describeTool("acm.<method>")`）：
- `acm.tree()` — 分支、`L<n>` 叶节点/分叉点、token 估算、`lastGraftOrigin`
- `acm.path(opts?)` — 祖先链（`{ from? }`、含 `effects` 与 `@pN` 的紧凑 `{ view: "turns" }`）
- `acm.search(query, opts?)` / `acm.read("L<n>", opts?)` — 全树检索活跃与归档分支；原文读取文本与图片
- `await acm.graft(to, payload, { clearVm? }?)` — 终态控件（封格并在本批工具全部成功时的 `turn_end` 原子提交）：字符串或有序块 `[{ ref }, { range: [start, end] }, { text, refs? }]`
````

---

## 开发与贡献

源码模块划分、核心不变量、扩展配置项、`pi-codemode` 薄适配契约以及本地测试命令，请参阅 [`AGENTS.md`](./AGENTS.md)。

## License

[MIT](./package.json)