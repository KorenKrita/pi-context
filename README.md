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

安装后，Pi 会自动注册 5 个 `acm_*` 工具，并在系统提示中注入 `<acm_core>` 引导与临时 `<acm_view>` 视口。

### 2. 搭配 `pi-codemode`（推荐）

如果你同时使用 `pi-codemode`，可以在 Pi 的 `settings.json` 的 `codemode.toolAdapters` 中加入以下声明，把 5 个工具映射成更顺手的 `acm.*` 命名空间，并让 `acm.graft` 作为格中屏障控件（`kind: "barrier"`）运行：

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
    "kind": "barrier",
    "positionalArgs": ["to", "payload"],
    "stateDoc": "- await acm.graft(to, payload, { preserveVm? }?): mid-cell barrier control — commits branch graft at turn_end (if batch succeeds), clears prior VM bindings unless { preserveVm: true }, and continues post-barrier code in clean scope; see help(\"acm.graft\")"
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
| `acm_graft` | `await acm.graft(to, payload, { preserveVm? }?)` | 格中屏障穿越到 `"root"`、`"before_current_turn"` 或任意安全 `"L<n>"`；载荷支持纯文本或有序块 `[{ ref }, { range: [start, end] }, { text, refs? }]`（支持 `"current_user"` 与区间终点 `"leaf"`）；默认清空既有 VM 绑定（`preserveVm: false`），屏障后代码可继续在同一格执行。 |

### 典型用法

**原地卸荷后同一格直接进入下一阶段**：

```js
await acm.graft("before_current_turn", [
  { text: "第一阶段排查定论：瓶颈在 src/lexer.ts:88 的正则回溯，基准测试已复现。", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
const target = await read("src/lexer.ts", { offset: 70, limit: 40 });
return target;
```

**需要把已计算好的 VM 变量带过穿越时显式保活**：

```js
await acm.graft(
  "root",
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

**以静默代喧嚣，以无常代执念，以澄明代昏昧。** 舍已尽之形，留其本源。

只追加的时间树（`L<n>`）；离去的支路完整留存。迷雾降临并无体感信号——凭轨迹自断，每当已尽之形遮蔽前方即刻穿越，绝不等窗口填满：原地自净（`"before_current_turn"`）、回溯分叉（更早的 `L<n>`）、跃往未来（`acm.tree()`），或于 `"root"` 跨枝汇流。

**只携枢机。** 穿越的结果是 `ancestry(to) + payload`。只留能扭转下一步决断之物：绑定对象/范围/授权边界的决定、仍生效的用户约束与明确拒绝、带溯源的因果证据（`{ text, refs }`）、已证伪路径、仍生效的外部副作用，以及未决的不确定性。切勿将工具输出、助手引述或跨会话/系统回调归因于用户的请求或批准。精确措辞或图片用 `{ ref: "L<n>" }` 原文携带，闭区间因果切片用 `{ range: [start, end | "leaf"] }`，只要 `ancestry(to)` 缺少未完结诉求或其图片就带上 `{ ref: "current_user" }`。

**地形镜与屏障。** `<acm_view>` 只是地形；一旦亮出 `HARD REDLINE`，须在继续任何工作前立刻以 `acm.graft` 穿越。穿越只改上下文，不改现实（文件与进程仍在当下）。`acm.graft` 是格中屏障：默认清空既有 VM 绑定（`preserveVm: false`；`@pN` 页仍可读；需保留绑定时传 `{ preserveVm: true }`），屏障后的代码在同一格内继续运行，其输出或报错追加在穿越之后（永不中止穿越本身）。

**原语**（`acm.*`；`help("acm")`）：`tree()`、`path({ from?, view?: "turns" })`、`search(q, opts?)`、`read("L<n>", opts?)`、`await graft(to, payload, { preserveVm? }?)`（字符串或 `[{ ref }, { range }, { text, refs? }]`）。
````

---

## 开发与贡献

源码模块划分、核心不变量、扩展配置项、`pi-codemode` 薄适配契约以及本地测试命令，请参阅 [`AGENTS.md`](./AGENTS.md)。

## License

[MIT](./package.json)