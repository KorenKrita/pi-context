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

## 核心哲学：时间树之道（`<acm_core>` 原文）

`pi-context` 的行为不只靠工具定义，更靠注入给模型的一段极简引导——**时间树之道**（源码见 [`src/guidance.ts`](./src/guidance.ts) 中的 `ACM_DAO_GUIDANCE`）。下面是完整原文：

````markdown
## The Tree of Time

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (`L<n>`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Fog arrives without a felt signal: from inside it, judgment still feels sharp and the window still looks wide. Judge by the trail, not the feeling — stay while the raw trail feeds the work; search or read across the tree for a missing fact; cross when spent form eclipses what lies ahead (settled ground, exhausted scouting, a discarded premise, or a rival path needing an uncontaminated hearing), never waiting for the window to fill. Time moves in every direction:
- **Shed in place:** fold mid-turn scouting onto `"before_current_turn"` before acting.
- **Rewind & branch:** step back to an earlier `L<n>` to test a rival path without inheriting its competitor's verdict.
- **Leap forward:** after a side excursion pays off, jump forward onto a suspended main line's `L<n>` (`acm.tree()`) carrying only the insight.
- **Synthesize:** harvest evidence across archived branches into `"root"`.

**Carry the hinge.** Crossing yields `ancestry(to) + payload` — `to` is the ancestor kept (`"root"` sheds all prior turns; `"before_current_turn"` keeps earlier turns and sheds this turn's scouting; `"L<n>"` keeps through `L<n>` and sheds what follows). Ask what you could misjudge from `to`'s ancestry alone, and carry only what turns the next decision: decisions bound to exact subject, scope, and authorization (bind `"yes"` to its proposition), causal evidence (`{ text, refs }`), falsified paths and why, active external effects, and open uncertainties. Carry `{ ref: "L<n>" }` verbatim whenever exact form is itself evidence (wording, data, or images), or `{ range: ["L<start>", "L<end>" | "leaf"] }` for an inclusive causal slice (such as a live working tail). Include `{ ref: "current_user" }` whenever `ancestry(to)` would otherwise lack an open ask or its images.

**Return vs. cross.** Use ordinary `return` while raw output still needs reading in place; when a phase has settled into clear conclusions, close the `codemode` cell with `acm.graft` instead (freely composing `acm.*` and JS beforehand):
```js
await acm.graft("before_current_turn", [
  { text: "Phase 1 settled: bottleneck is regex backtracking in src/lexer.ts:88; tests green.", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
```

**The mirror (`<acm_view>`).** Normally (including in the fog zone), an ephemeral `<acm_view>` surfaces at turn boundaries (after prior tool activity) and sparse mid-turn intervals, reflecting only token weight, prior context, and current-turn steps — terrain, never a command. Read the map; stay or cross on your own judgment. Once `<acm_view>` flags `HARD REDLINE`, the window ceiling is reached: it surfaces on every subsequent tool step until context drops, and you must cross immediately via `acm.graft` before any further tool calls or work so host compaction never triggers.

**Reality & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. The `codemode` VM heap follows by default and `@pN` pages stay readable, letting you shed verbose traces while keeping computed state alive; pass `{ clearVm: true }` when VM bindings rest on broken premises or would bias an independent trial — a stale variable is a confident lie.

**Primitives** (`acm.*` in `codemode`; `help("acm")` / `describeTool("acm.<method>")` for schemas):
- `acm.tree()` — branches, `L<n>` tips/forks, tokens, `lastGraftOrigin`
- `acm.path(opts?)` — ancestry (`{ from? }`, compact `{ view: "turns" }` with `effects`, `@pN`)
- `acm.search(query, opts?)` / `acm.read("L<n>", opts?)` — search active & archived branches; verbatim text/images
- `await acm.graft(to, payload, { clearVm? }?)` — terminal (seals cell; commits atomically at `turn_end` if batch succeeds): string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]`
````

---

## 开发与贡献

源码模块划分、核心不变量、扩展配置项、`pi-codemode` 薄适配契约以及本地测试命令，请参阅 [`AGENTS.md`](./AGENTS.md)。

## License

[MIT](./package.json)