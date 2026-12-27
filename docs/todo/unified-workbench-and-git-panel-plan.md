# Paseo 统一主控专题工作台与原生 Git 工作台总改造方案及并行实施计划

本文档深度整合原「专题工作台与主控会话重构实施基准」与「Paseo 原生 Git 工作台（Rebased 能力移植）架构与界面设计方案」，结合仓库最新合入基线与在途改动，形成**单一无冲突、职责边界正交、可按波次多轨并行落地**的跨包总架构契约与工程排期。

- **双主线合一愿景**：以**「专题工作台（Topic Workbench）+ 唯一主控席位（Main Control）」**重构 Paseo 的顶层协作心智（先定方向、零模型唤醒就绪、五维生命周期解耦、全局人工决策闭环），并在同一套五区工作台外壳与手机三栏手势底座上，原生嵌入超越 Rebased 的**多仓聚合 Git 工作台**（精细块级暂存、受控非 TTY 交互式变基、`refs/paseo/backup/*` 自动快照、AI 生成提交草稿、Diff 批注与冲突一键委派团队协同）。
- **贯穿验收示例**：
  - **专题与证据主线**：统一采用专题**「缩短冷启动时间」**，关联诊断证据文件为 `startup-trace.md`（冷启动耗时采样记录）与 `boot.ts`（启动初始化入口源码）。
  - **多子仓 Git 主线**：兼容单仓零退化与父目录多子仓聚合（示例子仓：`weplay-risk-agent`、`weplay-admin`、`wespy-http-go`），严格遵循**只读跨仓聚合、写入单仓隔离**不变量。
- **上线节奏拍板**：
  - **第一次大里程碑（Wave 0 → Wave 1）**：同步交付**专题里程碑一**（只填方向即有可用专题、静默创建零 AI 调用、首版服务端防旧客误唤醒/误归档三大守卫）与 **Git P0**（`RepoWriteMutex` 并发安全基座、Explorer `提交 | 储藏` 双切页、`DiffDocument` 块级暂存、AI 提交草稿与桌面 `Rebased.app` 外跳）。
  - **第二次大里程碑（Wave 2 → Wave 3）**：同步交付**专题里程碑二**（桌面五区工作台、工作区外壳级唯一团队目录、个人标签 `layout-only`、常驻双态/重置/切模型、全局「待我处理 `n`」持久化验收与手机 Sheet 栈）与 **Git P1**（主视口 `git_graph` 多仓 DAG 三栏图谱、受控交互式变基、主控/专员协同解冲突与手机紧凑端 Git 流）。
  - **演进波次（Wave 4 / Git P2）**：独立增量交付行级框选暂存、桌面原生四窗格三方合并器、文件行级 Blame、Tag 管理与高危强确认。
- **证据口径声明**：文中对仓库既有代码、历史提交、在途工作区改动以及 `detachhead/rebased` 上游源码（已于提交 `3e3281b1f7530fd1f6f64d30e5588d6a2cb00189` 只读核实）的陈述均为**静态确认**；所有新增协议字段、RPC、界面改造与各波次量化验收判据均为**待实施**契约，当前均处于未运行状态，不得视为已通过验证。

---

## 1. 现状基线纠偏全景盘点（Done vs In-Flight vs Todo）

在两份原方案起草后，仓库 `main` 分支已连续合入多项关键前置能力，且当前工作区存在「三合一界面优化 Phase 1」与「工作区延后/限额恢复」在途改动。为杜绝重复造轮子或覆盖在途成果，全量范围按三态重新校准如下：

### 1.1 已合入主干基线（`Done` — 静态确认已合入 `main`）

| 批次 / 提交                                                                  | 核心已落地能力与权威源码定位                                                                                                                                                                                                                                                                                                | 总方案复用策略与边界修正                                                                                                                                    |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **早期角色提示冻结**（`2b0f15c47`）                                          | 创建主控时生成并冻结角色系统提示词（[agent-prompt.ts](../../packages/server/src/server/agent/agent-prompt.ts)、[hierarchy-policy.ts](../../packages/server/src/server/agent/hierarchy-policy.ts)）                                                                                                                          | 完整保留冻结机制；可变的专题名称与方向说明**严禁写入冻结系统提示词**，改在真实发问请求边界按只读低优先级元信息快照附带                                      |
| **显式汇报与主控收件箱**（`f9b84cabe`、`f15ab5af8`、`2ae9da45b`）            | `report_to_parent` 持久化回执、子会话默认显式汇报、`features.subagentInbox`、[agent-panel-inbox.tsx](../../packages/app/src/panels/agent-panel-inbox.tsx) 批量合并与 `flushAgentInbox`、对话来源分组（[source-header.tsx](../../packages/app/src/agent-stream/source-header.tsx)）                                          | 完整复用持久化投递与 `PendingSubagentInboxBar` 冲刷机制；在此之上将「AI 内部汇报流」与「人类全局待我处理（Durable Item）」彻底分流                          |
| **思考档位清理**（`0c8302bcb`）                                              | Antigravity 切换至无思考档位模型时自动清理残留 `thinking` 配置                                                                                                                                                                                                                                                              | 扩展上升为工作台内主控与常驻专员同服务商切模型时的通用思考档位预检底座                                                                                      |
| **三级编排与主控只读护栏**（`b999b0be1`）                                    | [hierarchy-policy.ts](../../packages/server/src/server/agent/hierarchy-policy.ts) `MAX_SUBAGENT_DEPTH = 2`、`MAIN_CONTROL_TOOLS` 白名单、`MAIN_CONTROL_WRITE_DENIAL` 只读拦截、活跃与打开页签归档保护                                                                                                                       | 完整保留三级两跳约束与主控只读红线；**直接决定 Git 冲突委派给主控时由主控调度下属可写子会话改代码**，而非主控亲自写盘                                       |
| **手动标题主权与草稿恢复**（`cdc9599b0`）                                    | 草稿命名、手动标题最高优先级（`titleSource: "user"`）与表单草稿恢复                                                                                                                                                                                                                                                         | 保留标题优先级与草稿持久化；严格隔离「专题标题（Workspace Title）」与「运行中会话标题（Agent Title）」                                                      |
| **同工作区子会话继承**（`0525a0458`）                                        | 服务端与 CLI 创建子会话强制继承同主机父 `workspaceId` / `cwd`（[session.ts](../../packages/server/src/server/session.ts)）                                                                                                                                                                                                  | 完整保留；跨主机或历史遗留跨工作区子会话仅在团队目录按 `(serverId, agentId)` 作只读引用跳转，绝不暗中搬迁归属                                               |
| **常驻专员与原位会话重置**（`3d7a0f02b`）                                    | `RESERVED_RESIDENT_LABELS`、`features.agentResidentSpecialists`、`features.agentSessionReset`、`resetAgentSession`、紧急汇报直达、独立保活（[resident-dialog.tsx](../../packages/app/src/subagents/resident-dialog.tsx)）                                                                                                   | 保留全部常驻标签与重置底座；补齐「角色预设可用（未实例化）」与「已静默登记（`closed` 未启动进程）」双态区分及历史分段标记                                   |
| **原第 6 批：草稿创建显式主控**（`e6d619a70`，**原方案标为在途，现已合入**） | `features.agentCreateAsMain`（含 `COMPAT` 标记）、`workspaceRole: "main"`、`hasActiveMainAgent` 三态、唯一主控冲突校验、[create-explicit-main.ts](../../packages/app/src/screens/new-workspace/create-explicit-main.ts)、[workspace-main-preference.ts](../../packages/app/src/composer/draft/workspace-main-preference.ts) | **原专题「阶段 0」主体已合入！** 后续无需重复建设；客户端严禁把布尔值 `hasActiveMainAgent` 当作主控 `agentId` 或已发首问判据                                |
| **多模型独立工作树批量创建**（`41ffaa9db`，**新合入基线**）                  | 新建工作区支持多选模型并为每个模型创建独立受管 `worktree`（[main-batch.ts](../../packages/app/src/screens/new-workspace/main-batch.ts)、[new-workspace-screen.tsx](../../packages/app/src/screens/new-workspace-screen.tsx)）                                                                                               | 新建专题双模表单改造时**必须无损兼容 `main-batch.ts`**：单模型走专题静默/首问双流，多模型对比模式显式按模型拆分为多个独立专题 `worktree`                    |
| **主控旁路对话 Side Chat**（`8284107ed`，**新合入基线 `HEAD`**）             | `features.agentSideChat`、`SIDE_CHAT_LABEL`、`SIDE_OF_AGENT_ID_LABEL`、[close-tab-policy.ts](../../packages/app/src/subagents/close-tab-policy.ts) 新增 `{ kind: "side-chat" }` 及未发问空旁路会话自动清理 `discardSideChatIfEmpty`                                                                                         | 修正原专题全量 `layout-only` 规则：**空 Side Chat 关页继续优先走 `side-chat` 自动清理**；已发问 Side Chat 走 `layout-only` 并在唯一团队目录归入主控旁路分组 |

### 1.2 当前工作区未提交在途基线（`In-Flight` — 静态确认在途，严禁回滚覆盖，直接衔接去重）

1. **「三合一界面优化 Phase 1」在途改动**：
   - **子会话回报卡片净化与零唤醒展开**：[reply-quote.ts](../../packages/app/src/agent-stream/reply-quote.ts)（剥离 `<agent-response>`、`<thinking>` 与代码围栏模板，提炼真实结论）、[source-header.tsx](../../packages/app/src/agent-stream/source-header.tsx)（`UnreadAgentSourceContext` 未读绿条、双行结论预览、原地展开详情、跳转子会话与一键引用回复）、[report-title.ts](../../packages/server/src/server/agent/report-title.ts) + [paseo-tools.ts](../../packages/server/src/server/agent/tools/paseo-tools.ts)（防止 UUID 充当标题）及 `finish-subscriptions/` 观察增强。**衔接决策**：已直接完成原专题阶段 3 中「主控时间线内子会话回报卡片展示与零模型调用展开阅读」能力，后续不再重复编写回报剥离逻辑，仅需把收件箱摘要计数同步至工作区外壳级「唯一团队目录」。
   - **全局引用回复链路（`ComposerQuote`）**：[quote.ts](../../packages/app/src/attachments/quote.ts)（`QuoteComposerAttachment`、斜杠命令防污染检测）、[composer-quote.tsx](../../packages/app/src/assistant-selection-copy/composer-quote.tsx)、[quote-card.tsx](../../packages/app/src/composer/quote-card.tsx)、[turn-quote-reply-button.tsx](../../packages/app/src/components/turn-quote-reply-button.tsx) 与 [turn-footer.tsx](../../packages/app/src/agent-stream/turn-footer.tsx)（固定 24px 防抖底栏）。**衔接决策**：Git 面板中的「提交详情 / 冲突片段追问」直接复用 `createQuoteAttachment` 注入目标会话输入框，与多文件行级评审批注 `FeedbackAttachment` 形成轻重互补双通道。
   - **左侧栏「待查看结论（Unread Conclusions）」分组**：[sidebar-unread-conclusions.ts](../../packages/app/src/components/sidebar/sidebar-unread-conclusions.ts) 与 [sidebar-unread-conclusions-section.tsx](../../packages/app/src/components/sidebar/sidebar-unread-conclusions-section.tsx)（跨主机筛选 `attentionReason === "finished"` 且 `!isDispatchInProgress` 的根会话）。**衔接决策**：与待开发的全局「待我处理 `n`（Durable Item）」在左外侧栏**严格分层去重**——「待我处理」承载必须人工拍板/验收且阅后不消的持久化事项，「待查看结论」承载 AI 已全部收工仅供阅读知晓的未读结论（聚焦即消），绝不混用同一计数器。
2. **工作区延后挂起与会话限额恢复在途改动**：
   - 服务端 [deferral.ts](../../packages/server/src/server/workspace-deferral/deferral.ts)（`snoozedUntil`、`parkedAt`、`deferralRevision`、`workspace.deferral.set.request`）、`agent.limit.recovery.request` 与客户端 [model.ts](../../packages/app/src/workspace-deferral/model.ts)、[sidebar-model.tsx](../../packages/app/src/components/sidebar/sidebar-model.tsx)（侧栏过滤 `isWorkspaceDeferred`）。
   - **衔接决策**：所有只读专题浏览、静默主控快照读取、以及 Git 只读查询（`working_tree.get`、`repos.discover`、`refs.list`、`log.query`、`commit.get_detail`、`conflict.inspect`）**严禁触发 `WorkspaceDeferral.wake()`**；但若被延后工作区内部产出了新的 `pending` 人工待办（Durable Item），须在全局「待我处理 `n`」中保持可见可达，防止关键验收被挂起状态掩盖。

### 1.3 真正剩余待实施范围总集（`Todo`）

- **专题工作台主线剩余项**：① 协议层专题方向/隐藏元信息、常驻双态与 `DurableItem` 契约；② 服务端静默主控零唤醒保障与防旧客户端误归档三大锁内守卫；③ 新建专题双模表单（静默 vs 带首问）与低优先级只读元信息防提权注入；④ 桌面五区工作台外壳、工作区级唯一团队目录升格与标签页 `layout-only` 解耦；⑤ 常驻双态、会话重置历史分段、跨服务商切换披露与旧权限失效；⑥ 全局「待我处理 `n`」跨端原子验收、手机团队/证据 Sheet 栈及历史工作区显式原位升级。
- **原生 Git 工作台全量项**：① **Git P0**：`RepoWriteMutex` 分级写锁、`refs/paseo/backup/*` 自动快照与 GC、整棵会话树活跃 Agent 护栏、文件/块级暂存与取消暂存、仅暂存区提交、Amend 备份、全量 Stash 管理、AI 基于暂存区生成提交信息、Explorer `提交 | 储藏` 双页签 + 单仓选择器、`DiffDocument` Hunk 级操作及桌面 `Rebased.app` 外跳；② **Git P1**：多子仓有界发现与 K 路归并分页（2 MiB 硬帽）、非 TTY 受控交互式变基与三方冲突提取、主视口 `git_graph` 三栏面板、变基拖拽弹窗、主控/专员协同解冲突及手机紧凑端 Git 工作流；③ **Git P2**：行级框选暂存、桌面原生三方合并器、行级 Blame、Tag 管理与 `--force-with-lease` 高危强确认。

---

## 2. 跨方案统一总架构设计（消除容器、协议与并发冲突）

### 2.1 全景融合架构图

```mermaid
flowchart TD
  subgraph Shell["桌面五区与手机三栏统一工作台外壳"]
    Z1["① 全局左导航栏：待我处理 n（Durable Item） + 待查看结论（Phase 1 已在途） + 主机/项目专题树"]
    Z2["② 专题顶栏：缩短冷启动时间 + 方向折叠 + 目录/多仓分支与变基冲突徽标 + 环境 setup + 团队运行态"]
    Z3["③ 工作区唯一团队目录（外壳级）：唯一主控 / 单节点常驻 / 一二级子会话 / Side Chat / 原生只读子执行"]
    Z4["④ 中央主画布（PaneHost=main）：聊天 | 文件 | 终端 | working_diff/commit_diff | 浏览器 | git_graph 三栏图谱"]
    Z5["⑤ 按需右侧区：Explorer 单例 Files 与 Changes（提交|储藏 + 单仓选择） + open-beside 普通副窗"]
    M0["手机紧凑端（<600pt）：panel-store -1/0/1 三栏横滑 + 全局唯一 Gorhom SheetPane 模态退栈"]
    Z1 --> Z2
    Z2 --> Z3
    Z2 -->|"点击分支/变基冲突徽标直达"| Z4
    Z3 -->|"切换对话且目录不随切到 git_graph/文件页而消失"| Z4
    Z4 <-->|"openPreferredTarget / Hunk 暂存与行内批注"| Z5
    Z3 -.->|"窄屏与手机端复用同一目录与证据/冲突视图"| M0
  end

  subgraph Synergy["AI 编排 × Git 并发安全协同中枢"]
    R0["统一接收者选择器 selectWorkspaceAgentRecipients（不依赖打开页签：主控 > 常驻/负责人 > 直连/SideChat）"]
    R1["发往只读主控席位：主控审阅 Diff/三方冲突包并派发可写子会话修复 + 定向测试"]
    R2["直发可写常驻专员或直连根会话：目标会话直接修改 targetRepoRoot 冲突文件"]
    D0["持久化人工决策与验收对象 Durable Item（绑定 startup-trace.md 指纹与 Git HEAD/Blob 快照）"]
    G0["RepoWriteMutex（mainRepoRoot -> worktreeRoot 固定锁序） + expectedHeadSha + refs/paseo/backup/*"]
    G1["整棵会话树活跃探针 listActiveAgentsForRepo（含一二级子会话与 backgroundWork，零唤醒 closed 席位）"]
    Z4 --> R0
    Z5 --> R0
    R0 --> R1
    R0 --> R2
    R1 --> D0
    R1 --> G1
    R2 --> G1
    G1 --> G0
    D0 --> Z1
  end
```

### 2.2 工作台容器、面板权属与响应式退让统一契约

为彻底消除「专题五区工作台」与「Git 三栏工作台」在侧栏、主视口页签、窄屏宽度和手机抽屉上的权属冲突，确立以下五条容器不变量（严格遵循 [explorer-sidebar.md](../explorer-sidebar.md) 与 [mobile-panels.md](../mobile-panels.md)）：

1. **团队目录从单聊页内提权至工作区外壳层（Zone ③ 独立于 Zone ④ 页签种类）**：
   - 现状 [main-control-tree.tsx](../../packages/app/src/subagents/main-control-tree/main-control-tree.tsx) 挂载在单个 `agent` 面板内部，导致用户切到 `boot.ts`、终端或 `git_graph` 页签时团队树随之消失。
   - **统一方案**：将 `MainControlTree`、底部浮动胶囊 [track.tsx](../../packages/app/src/subagents/track.tsx)、常驻角色入口（[resident-dialog.tsx](../../packages/app/src/subagents/resident-dialog.tsx)）、`8284107ed` 旁路对话（`Side Chat`）与供应商原生只读子执行合并升格至 [workspace-screen.tsx](../../packages/app/src/screens/workspace/workspace-screen.tsx) 外壳左内侧栏。用户在中央主区全屏查看 `git_graph` 或 `working_diff` 时，左侧团队目录依然常驻可见（或由顶栏「团队」按钮随时呼出），实时观测后台子会话运行状态。
2. **主视口与 Explorer 的 `PanelManifest` 职责正交（零自定义野生容器）**：
   - **Explorer 侧栏（`PaneHost = "explorer"`）**：保持单例 `files` 与 `changes_tree`（`showCloseButton: false`、`singleton: true`）。`changes_tree` 原位升级为 **`提交 (Commit) | 储藏 (Stash)`** 分段页签 + 多仓场景下的顶部**单仓选择器**（单仓模式自动隐藏选择器），承载高频暂存、Amend、AI 生成提交草稿与 Stash 管理。
   - **中央内容轨（`PaneHost = "main"`）**：在 [panel-manifest.ts](../../packages/app/src/panels/panel-manifest.ts) 新增注册 `git_graph`（`supportedHosts: ["main"]`、`singleton: true`、`showCloseButton: true`、`compactSheet: null`、`resourceKey: () => "git_graph"`），与聊天、文件、终端、`working_diff` / `commit_diff`、浏览器并列平权，绝不把三栏 Git 图谱硬塞进窄 Explorer 侧栏。
   - **普通右侧副分栏（`open-beside.ts`）**：从 `changes_tree`、`git_graph` 右栏文件树或聊天流证据卡片打开文件与 Diff 时，一律走 `openPreferredWorkspaceTarget` 遵循用户分栏偏好（`Main panel` 或 `On the side`），单栏窄屏自动回落至主窗，**严禁新建独立的右侧专用预览宿主**。
3. **专题顶栏（Zone ②）四类状态与 Git 快捷中枢融合**：
   - 专题顶栏中部并列呈现四类正交状态指示：**① 目录/多仓分支与变基状态**、**② 环境准备（Git 检出 / 可信 `setup`）**、**③ 团队运行态**、**④ 需人处理数**。
   - 点击「目录/分支」芯片可在中央主区一键打开或聚焦单例 `git_graph` 页签；当任一子仓处于 `REBASE_PAUSED` 冲突态时，顶栏直接高亮琥珀色 `变基冲突` 胶囊，一键直达冲突处置视图。
4. **双层视口收窄退让协议（防止五区叠加 `git_graph` 内三栏撑爆屏幕）**：
   - **外层工作区壳退让顺序**：视口收窄时，依次先折起 **Zone ⑤ 右侧 Explorer / 副窗**与 **Zone ③ 团队目录**为顶栏按钮弹出层，再将 **Zone ① 最左全局导航栏**按 `< 600 + 240pt` 契约退让为覆盖层 `MobilePanelOverlay`（不篡改用户已持久化的侧栏宽度）。
   - **内层 `git_graph` 面板容器自适应（基于容器实测正宽度，遵守 [coding-standards.md](../coding-standards.md) 隐藏态非正尺寸冻结规则）**：
     - 面板净宽 `≥ 1040pt`：完整展示「左栏分支备份树（默认 296px）+ 中栏多泳道 DAG + 右栏上下分栏变更树与详情（默认 372px）」；
     - 面板净宽 `720pt – 1039pt`：左栏分支与备份树自动收折为筛选栏首部的 `<Popover>` 下拉面板，保留「中栏 DAG + 右栏详情」双栏；
     - 面板净宽 `< 720pt`（如桌面左右双分栏并排或紧凑屏）：自动收敛为单列紧凑提交卡片流，点击提交走副窗或 `SheetPane` 展示详情。
5. **手机紧凑端（`< 600pt`）三栏互斥手势与单栈 `SheetPane` 严格统一**：
   - **严守三栏归一化位置（`-1` `agent-list`、`0` `agent`、`1` `file-explorer`）与 `revision` 仲裁**，绝不新增第四个横滑面板；`git_graph` 局部横向筛选条与宽代码块统一挂载 `useBlockMobilePanelOpenGestures` 保护内部横滑；隐藏面板全部订阅 `useRetainedPanelActive` 停止后台轮询与动画时钟。
   - **单一全局 Gorhom `SheetPane` 模态栈**：顶栏「团队」目录、待办卡证据详情（`startup-trace.md` / `boot.ts`）、单列 `git_graph` 点击弹出的「提交详情」以及变基暂停时的「冲突协同解决面板」全部复用同一 `SheetPane` 栈；Android 系统返回键由容器统一接管逐层退栈，原对话滚动位置与未发输入草稿零丢失。

### 2.3 协议兼容性、RPC 命名纠偏、Zod AOT 纯度与 `COMPAT` 统一规范

严格执行 [protocol-compatibility.md](../protocol-compatibility.md)、[protocol-validation.md](../protocol-validation.md) 与 [rpc-namespacing.md](../rpc-namespacing.md)：

1. **RPC 动词结尾命名统一纠偏**：
   - 原 Git 方案中的 `checkout.git.commit.detail` 与 `checkout.git.rebase.action` 违反了 `rpc-namespacing.md`「最后一段操作名必须是动词（`get_noun` 而非 `noun`）」的硬规范，现统一纠偏为 **`checkout.git.commit.get_detail`**、**`checkout.git.rebase.build_plan`** 与 **`checkout.git.rebase.act`**；
   - 原专题方案未显式命名的专题设置与人工待办操作，统一纳入 `workspace.topic.update` 与 `workspace.durable_item.list / decide` 命名空间。
2. **纯结构化 Wire Schema 与 AOT 单函数 `1 MB` 红线**：
   - 所有新增消息定义于 [messages.ts](../../packages/protocol/src/messages.ts)，**严禁使用 `.transform()`、`.catch()`、`.preprocess()`**；多分支统一走 `z.discriminatedUnion("type", ...)`；`.default()` 仅允许挂在基础标量叶子上，绝不挂在 `commits[]`、`steps[]`、`staged[]`、`items[]` 等数组或大容器上；
   - 确保 `generate-validation-aot.mjs` 为每个新消息生成独立校验函数且体积远低于 `ws-outbound.test.ts` 的 `1 MB` 硬上限，杜绝桌面/服务端 V8 Maglev JIT 内存尖峰与手机 Hermes 解析卡顿；
   - 既有扁平与旧版 RPC（`archive_agent_request`、`close_items_request`、`checkout_commit_request`、`stash_*`、`checkout.commits.list.request`）100% 保留字段与解析兼容。
3. **`server_info.features` 能力位全景矩阵（复用已合入 + 新增 6 个门控位）**：
   - **直接复用既有能力位**：`agentCreateAsMain`（`e6d619a70`）、`agentResidentSpecialists` 与 `agentSessionReset`（`3d7a0f02b`）、`subagentInbox`（`2ae9da45b`）、`agentSideChat`（`8284107ed`）、`agentSeamlessContextSwitch`、`diffSubscription`。
   - **统一新增 6 个可选布尔能力位**（客户端在功能边界单点检测一次，旧 daemon 直接提示升级主机，严禁客户端扇出旧 RPC 拼凑降级路径；每处必须附带标准 `COMPAT` 标签）：

```ts
// packages/protocol/src/messages.ts -> ServerInfoStatusPayloadSchema.shape.features
// COMPAT(topicWorkbenchV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
topicWorkbenchV1: z.boolean().optional(),
// COMPAT(workspaceDurableItemsV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
workspaceDurableItemsV1: z.boolean().optional(),
// COMPAT(checkoutGitStagingV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
checkoutGitStagingV1: z.boolean().optional(),
// COMPAT(checkoutGitGraphV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
checkoutGitGraphV1: z.boolean().optional(),
// COMPAT(checkoutGitRebaseV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
checkoutGitRebaseV1: z.boolean().optional(),
// COMPAT(checkoutGitMultiRepoV1): added in v0.18.0, remove gate after 2027-06-01 once daemon floor >= v0.18.0.
checkoutGitMultiRepoV1: z.boolean().optional(),
```

### 2.4 AI 协同与多会话 Git 并发安全深度打通（四大关键冲突消解）

1. **消解「关主控页签后 Diff 批注 / 冲突委派找不到接收者」冲突**：
   - 现状 [use-feedback.ts](../../packages/app/src/review/feedback/use-feedback.ts) 中的 `readRecipients` 仅读取当前打开的 `agent` 标签页；当专题工作区按 `layout-only` 关闭主控聊天页签后，用户在 `working_diff` 或 `git_graph` 中将出现零可用接收者。
   - **统一改造**：新增纯函数选择器 `selectWorkspaceAgentRecipients`，直接从工作区会话目录（`session.agents`）与布局页签联合派生接收者列表，优先级依次为：**① 唯一主控席位（默认置顶首选，即使未开页签或处于 `Quiet` 静默态，用户显式发送评审/冲突包即视为真实指令唤醒投递；若处于 `Unbound` 则弹窗选模型绑定并投递）→ ② 已登记常驻专员与活跃一级模块负责人 → ③ 已打开的直连会话与 Side Chat**。
2. **消解「主控只读铁律（`MAIN_CONTROL_WRITE_DENIAL`）vs 委派解冲突改写代码」冲突**：
   - 专题架构规定主控席位严格只读（仅持 `MAIN_CONTROL_TOOLS` 编排权限），不能直接写文件解冲突。
   - **统一改造**：
     - 当用户在变基冲突面板点击 **`✦ 委派给主控协同解冲突`**（默认路径）时，客户端通过 `dispatchComposerAgentMessage` 将结构化三方冲突包（`targetRepoRoot`、分支、变基步序、`backupRef`、冲突路径与 `base/ours/theirs` 块摘要）投递给主控；主控按总协调者职责分析冲突语义，调用 `create_agent` / `send_agent_prompt` 指派同工作区可写的一级/二级子会话或常驻专员修改文件并运行单文件定向验证，完成后生成子会话回报卡或一条关联最新工作树快照的 **Durable Item（待我处理验收卡）**，引导用户一键回到冲突面板点 `标记为已解决 → 继续变基`；
     - 当用户在接收者下拉器中显式指定某个**可写常驻专员或非专题直连根会话**时，由该可写会话直接落盘修改冲突文件。
3. **消解「主控 `idle` 等待汇报时下属子会话仍在改文件逃逸 Git 活跃护栏」冲突**：
   - 在三级编排下，主控派单后自身常处于 `idle`，而一/二级子会话或供应商原生后台任务（`backgroundWork.runningCount > 0`）正在读写同一 `worktreeRoot`。
   - **统一改造**：服务端 `listActiveAgentsForRepo(targetRepoRoot)` 扫描同 `worktreeRoot` 下的**全量未归档会话（主控 + 常驻 + 一二级子会话 + Side Chat）及其 `backgroundWork.runningCount`**；只要任一节点处于 `running` / `initializing` 或持有活跃后台任务，高危 Git 写操作即触发 `ACTIVE_AGENT_GUARD`。同时，**处于 `closed` 静默待命态的席位绝不触发拦截，探针亦绝不调用 `ensureAgentLoaded()`**，确保未开聊专题使用全套 Git 功能时 100% 保持零模型调用。
4. **打通 Durable Item 证据校验与 Git 版本基线**：
   - 持久化人工验收项（Durable Item）记录证据快照时，除普通文档（如 `startup-trace.md`）的内容摘要指纹外，对代码改动证据（如 `boot.ts`）直接绑定 `(repoRoot, headSha, blobOrIndexFingerprint)`，复用 `DiffSubscriptions` 一键在验收卡打开精确差异；若工作树后续被新提交或二次编辑改写导致基线偏离，界面与服务端同步阻断盲目「验收通过」并提示复核最新差异。

---

## 3. 专题工作台与唯一主控详设（完整保留并对齐新基线）

五张专题原型图均按 Paseo 默认深色主题渲染（点击图片可查看原始分辨率；图中 10 次采样与耗时为「缩短冷启动时间」统一贯穿示例数据）。

### 3.1 领域模型、寻址边界与五维独立生命周期

1. **无独立 `topicId`，直接复用 `(serverId, workspaceId)` 寻址**：
   - 不新建与 `workspace` 并行的实体、Expo Router 路由树或终端归属模型（遵守 [expo-router.md](../expo-router.md) 与 [data-model.md](../data-model.md)）。
   - **同目录不去重**：同一目录新建两个专题生成两个独立 `workspaceId`；`local` 共享底层目录，`worktree` 通过受管 Git 工作树隔离文件与分支（聚合口径见 [agent-lifecycle.md](../agent-lifecycle.md)）。
   - **同项目多形态长期并存**：同一 `Project` 下，新专题工作区、历史遗留工作区、独立直连会话（Direct Session）、纯工具工作区按工作区元数据并存。
2. **五维独立生命周期拆分**：

| 生命周期维度                   | 权威标识与归属                                                                            | 创建与演进方式                                                           | 终止或清理条件                                                                                                                                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **环境（Environment）**        | `(serverId, workspaceId)`，含目录/受管 `worktree`、可信 `setup` 与终端                    | `workspace.create.request` 创建；Git 与 `setup` 独立推进状态             | 仅由用户发起**显式环境归档**触发（接入 [workspace-archive-service.ts](../../packages/server/src/server/workspace-archive-service.ts)），列明运行中终端、受影响成员与受管 `worktree` 处置范围；严禁由关页签或重置会话触发 |
| **席位（Seat）**               | 主控或常驻专员稳定 `agentId` 及标签（`WORKSPACE_ROLE_LABEL`、`RESERVED_RESIDENT_LABELS`） | 建专题静默登记、首次真实提问绑定，或在团队目录增设常驻专员               | 随环境归档收尾，或经显式退役操作归档；跨 `resetAgentSession` 与 `agent.provider.switch.request` 保持同一 `agentId`                                                                                                       |
| **会话代次（Generation）**     | 外部供应商会话句柄与本地时间线分段记录                                                    | 首次真实提问唤醒建立；`resetAgentSession` 开启新代次                     | 重置默认保留本地可见历史并写入代次分段标记，旧历史文本不注入新模型充当默认记忆；清空可见历史（`clearVisibleTimeline: true`）须二次确认                                                                                   |
| **业务待办（Durable Item）**   | `(serverId, workspaceId, requestId)` 持久化人工决策或交付验收对象                         | 明确请求人类拍板或阶段验收时在所属主机落盘生成                           | 任一客户端提交决定并通过主机版本与权限校验后原子置为 `decided`，或因上下文失效置为 `expired`；已读或关面板绝不核销                                                                                                       |
| **个人标签布局（Tab Layout）** | 客户端本地布局存储与 `paseo.open-agent-tab.<client-id>` 标记                              | 用户在本端打开、排序或分栏放置聊天/文件/终端/Diff/`git_graph`/浏览器页签 | 专题模式下关闭主控、子会话或已发问旁路页签仅更新本端布局与打开标记（`layout-only`）；仅未发首问的空 `Side Chat` 保留 `8284107ed` 自动清理                                                                                |

### 3.2 新建专题双流、零 AI 调用承诺、幂等对账与只读元信息注入

[![新建专题与折叠首问界面（示例：缩短冷启动时间）](topic-workbench-assets/01-create.png)](topic-workbench-assets/01-create.png)

1. **新建专题表单与双模入口（改造 [new-workspace-screen.tsx](../../packages/app/src/screens/new-workspace-screen.tsx)）**：
   - **唯一必填项「专题」**：支持输入短标题或长段方向说明（多行输入时客户端取首个非空行截断为显示标题，同时完整落盘方向原文；分开填写标题与方向说明时两项独立保存）。
   - **环境单行与多模型兼容**：默认继承当前项目与目录，单行切换 `local` / `worktree`、开关可信 `setup` 脚本、预选主控预设（可选）；当用户在模型选择器启用多模型对比（复用 `41ffaa9db` [main-batch.ts](../../packages/app/src/screens/new-workspace/main-batch.ts)）时，自动切换为按所选模型批量创建独立受管 `worktree` 专题。
   - **折叠「附上首个问题」**：默认折叠，未填非空首问时主按钮为**「创建专题」**，填入有效首问后切换为**「创建并提问」**；仅展开面板或输入空白不构成提问，附件须在首问区内显式挂载，防止误触发模型调用。高级菜单并列保留「直连会话」与「仅使用工具」入口，插件钩子 `workspace.create.before` 与 CLI 保持原语义。
2. **静默创建契约与三条底层路径（标题主权归属 `titleSource: "user"`）**：
   - **零 AI 硬红线**：仅创建专题，以及未开聊专题的进入、切换、后台挂载、目录刷新、改名、预设调整、打开终端与操作 Git 面板，严格保证 `provider.createSession = 0`、`send = 0`、`workspaceAutoName = 0`（Git 检出、`worktree` 创建与 `setup` 脚本属于操作系统真实准备耗时，独立展示进度，不启动 AI 进程亦不伪造秒开完成态）。
   - **路径 A — 有预设静默创建（「创建专题」）**：发送 `workspace.create.request` 携带 `title`、`topic` 元数据、`source` 与 `mainAgent.config`（省略 `agent` 与 `firstAgentContext`），服务端调用 `createSilentWorkspaceMainAgent` 落盘 `closed` 状态主控席位（`hasActiveMainAgent: true`），不拉起供应商进程。
   - **路径 B — 无预设延迟绑定（「创建专题」且未选模型）**：仅发 `title`、`topic` 与 `source`，服务端建好环境（`hasActiveMainAgent: false`），前端渲染未绑定空态（严禁伪造占位 `agentId`）；首次真实发问时选模型并以 `workspaceRole: "main"` 原子创建绑定唯一主控。
   - **路径 C — 带真实首问复合创建（「创建并提问」）**：复用 `e6d619a70` 已合入能力，发送 `workspace.create.request` 携带 `agent: { config, workspaceRole: "main", initialPrompt, attachments, clientMessageId }`，**严禁同时携带 `mainAgent` 与 `agent`**。

[![专题轻量空态与零模型调用就绪态（示例：缩短冷启动时间，先查看 boot.ts 与终端）](topic-workbench-assets/02-quiet.png)](topic-workbench-assets/02-quiet.png)

3. **幂等重连、并发首问与未知回执对账（复用 [creation/index.ts](../../packages/server/src/server/creation/index.ts) 与 [message-receipts/index.ts](../../packages/server/src/server/message-receipts/index.ts)）**：
   - 将「环境落盘」「主控席位就绪」「首问受理 / `outcomeUnknown`」拆为三段独立状态；断线或收到 `outcomeUnknown: true` 时先经 `CreationService.subscribe`、目录快照与消息回执对账，未确认前绝不换键盲重发。
   - 双端同时在未绑定专题提交冲突预设时，锁内仅首个请求绑定主控，后到端完整保留输入草稿与附件并平滑切入已就绪主控；双端发不同 `clientMessageId` 首问时，首条激活运行，次条有序入队并返回排队回执；第三方 CLI 窄崩溃窗口如实标记对账态，不作虚假物理层恰好一次承诺。

```mermaid
sequenceDiagram
  participant A as "客户端 A"
  participant B as "客户端 B"
  participant S as "专题服务（CreationService）"
  participant M as "主控模型运行时"
  alt "只创建专题（静默路径）"
    A->>S: "workspace.create.request（标题、方向、环境，无首问）"
    S-->>A: "环境落盘完成，返回 closed 静默主控或未绑定空态"
    Note over A,S: "createSession=0, send=0, 模型自动起名=0"
  else "创建并提问（复合路径）"
    A->>S: "workspace.create.request + agent(workspaceRole=main, m1)"
    S->>S: "幂等指纹登记并原子绑定唯一主控"
    S->>M: "投递 m1 + 低优先级只读专题元信息快照"
    M-->>S: "确认已受理"
    S-->>A: "返回环境就绪与首问回执"
  end
  par "未开聊专题双端并发首问"
    A->>S: "发送首问 m2"
  and
    B->>S: "发送首问 m3"
  end
  S->>S: "互斥锁内绑定或复用唯一主控，按序入队"
  S->>M: "激活首轮处理 m2"
  S-->>B: "预设一致则 m3 排队回执；预设冲突则提示并保留草稿"
  A->>S: "闪断重连查询 m2 回执"
  S-->>A: "对账已受理状态，阻断重复重发"
```

4. **专题只读元信息低优先级注入、隐私开关与防提权边界**：
   - **时间线干净度**：持久时间线只存用户原文（如「先看哪里？」）；服务端仅在向主控组装真实提问请求时附带只读专题元信息块（名称「缩短冷启动时间」+ 补充方向），主控据此理解上下文并派单排查 `boot.ts` 与 `startup-trace.md`。
   - **隐私开关**：明示「发送问题时，主控可参考专题名称和方向」，提供**「向模型隐藏专题信息」**开关（`hideFromModel: true` 时完全不向外部模型传输专题标题与方向）。
   - **防提示词注入越权**：注入前做严格边界分隔符剥离与长度截断（对齐 [hierarchy-policy.ts](../../packages/server/src/server/agent/hierarchy-policy.ts) 分隔符机制），严禁混入冻结系统提示词，绝不绕过 `MAIN_CONTROL_TOOLS` 白名单与只读拦截；专题改名仅递增快照版本号，不唤醒模型、不重写历史或子会话提示词。

### 3.3 桌面五区交互、常驻/重置/切模型与防旧客户端三大锁内守卫

[![桌面主控工作台五区布局（示例：缩短冷启动时间，挂载 startup-trace.md 与 boot.ts）](topic-workbench-assets/03-control.png)](topic-workbench-assets/03-control.png)

1. **常驻双态、会话重置与服务商切换契约**：
   - **常驻双态**：团队目录区分「角色预设可用（未建 Agent 记录）」与「已静默登记席位（已有稳定 `agentId`、`lastStatus: "closed"`）」；每个常驻角色仅渲染单一真实节点，空态不伪造聊天气泡、不虚报运行中。
   - **原位重置与切模型**：`resetAgentSession` 默认保留可见历史并插入代次分段标记，切断旧供应商上下文；目标存在在途运行（`running` / `hasInFlightRun`）时默认等待，仅用户显式确认中断（`interrupt: true` / `cancelAgentRun`）并结算后才执行切换；同服务商切模型自动清理不兼容 `thinking` 档位；跨服务商切换（`agent.provider.switch.request`）明确区分「携带交接摘要」与「全新空白上下文」并披露外发资料清单，静默席位切模型仅改配置不拉起进程；旧代次遗留的未决 `AgentPermissionRequest` 立即标为**已过期**严禁重放。

[![主控操作对照：切换至二级复核、重置分段、换服务商、查看验收证据与跨端回执](topic-workbench-assets/04-interactions.png)](topic-workbench-assets/04-interactions.png)

2. **服务端防旧客户端误归档 / 误唤醒三大锁内守卫（Wave 1 必交红线）**：
   - **守卫 1 — 拦截无 `expectedWorkspaceId` 的旧式单点归档**：改造 [lifecycle-command.ts](../../packages/server/src/server/agent/lifecycle-command.ts) `archiveAgentCommand`，在调用 `cancelActiveRun: true` 或写盘**之前**先读取目标会话及所属工作区模式；凡命中专题工作区主控席位且非显式主控退役/专题环境归档授权，立即拒绝并返回结构化错误码，严禁先行中断在途轮次。
   - **守卫 2 — `runHierarchyArchive` 互斥锁内复核**：在 [agent-manager.ts](../../packages/server/src/server/agent/agent-manager.ts) `archiveAgentInWorkspace` 的 `runHierarchyArchive` 锁内，除 `assertNotResidentForArchive` 外同步复核最新 `workspaceId`、工作区专题模式与 `WORKSPACE_ROLE_LABEL`，堵死「并发升级专题 / 绑定主控」与在途关标签归档的竞态窗口。
   - **守卫 3 — `close_items_request` 批量关页统一守卫与静默读取零唤醒**：在 [session.ts](../../packages/server/src/server/session.ts) 处理 `close_items_request` 时对专题主控及受管成员拒绝触发 `archiveAgentForClose`（仅清理发起端 `paseo.open-agent-tab.<client-id>` 标记）；旧客户端列举目录或读空历史只返回磁盘快照，严禁调用 `ensureAgentLoaded()`。未升级的历史老工作区保持原有根会话关标签归档习惯零突变。

```mermaid
stateDiagram-v2
  state "尚未配置主控" as Unbound
  state "静默待命（closed 零进程）" as Quiet
  state "正在处理当前轮次" as Run
  state "已派发子会话，等待汇报" as Delegated
  state "空闲待命" as Idle
  state "空闲超时已释放进程" as Cold
  state "已原位重置（新代次分段）" as Fresh
  state "跨服务商切换中" as Switch
  state "未知回执对账恢复中" as Recover
  state "专题环境已显式归档" as Archived

  [*] --> Unbound : "只建专题且未选预设"
  [*] --> Quiet : "只建专题且已选预设"
  [*] --> Run : "创建并提问"
  Unbound --> Run : "首次提问或委派绑定席位"
  Quiet --> Run : "首个真实问题或冲突/评审委派"
  Run --> Delegated : "主控派发一二级子会话"
  Delegated --> Delegated : "completed 汇报进收件箱与在途结论卡"
  Delegated --> Run : "点击立即交给主控处理 / blocked 紧急直达"
  Run --> Idle : "本轮结束"
  Idle --> Run : "下一问"
  Idle --> Cold : "1小时空闲回收释放进程"
  Cold --> Run : "新提问唤醒"
  Idle --> Fresh : "resetAgentSession（保留可见历史）"
  Cold --> Fresh : "原位重置"
  Fresh --> Run : "新代次首问"
  Idle --> Switch : "agent.provider.switch.request"
  Switch --> Idle : "切换成功（旧未决权限置过期）"
  Switch --> Recover : "切换失败（保留历史与草稿）"
  Run --> Recover : "outcomeUnknown"
  Recover --> Idle : "对账恢复完成"
  Run --> Run : "layout-only 仅关闭本端页签"
  Quiet --> Quiet : "浏览目录 / 操作 Git / 关页签（零唤醒）"
  Unbound --> Archived : "显式归档专题环境"
  Quiet --> Archived : "显式归档专题环境"
  Idle --> Archived : "确认影响范围后显式归档"
  Archived --> [*]
```

### 3.4 汇报分流、全局「待我处理 `n`」与手机紧凑端证据栈

[![手机紧凑端三栏手势、团队目录 Sheet 与 startup-trace.md / boot.ts 证据栈返回流](topic-workbench-assets/05-mobile.png)](topic-workbench-assets/05-mobile.png)

- **三级信息严格分流**：
  1. **普通完成汇报（`completed`）**：进入团队目录状态摘要、主控 `PendingSubagentInboxBar` 与在途 Phase 1 已实现的 `AgentSourceHeader` 折叠结论卡；用户点开卡片读全文或点开 `startup-trace.md` 查证据时**模型调用严格为 0**，仅点击「立即交给主控处理」才冲刷唤醒主控一轮。
  2. **阻塞汇报（`blocked`）**：立即直达**直接父会话**（二级送一级负责人，一级送主控）先行裁决，不自动塞进人类全局待办。
  3. **人类全局「待我处理 `n`」（Durable Item）vs「待查看结论」**：仅明确请求人类拍板的结构化授权/决策项与阶段交付验收项计入「待我处理 `n`」；主键 `(serverId, workspaceId, requestId)`，绑定发起席位、来源轮次、不可变证据快照（`startup-trace.md` 摘要指纹 + `boot.ts` Git HEAD/工作树指纹）与状态（`pending | decided | expired`）。多端并发提交由所属主机校验版本与权限（见 [permissions.md](../permissions.md)）保证仅首个决定生效；**严禁从助手自然语言「已完成 / 测试通过」推导核销，证据缺失、基线过期或跨主机离线时严禁放行「验收通过」**。

---

## 4. 原生 Git 工作台（Rebased 能力移植）详设（完整保留源码实证与安全护栏）

四张 Git 工作台设计原型均按 [theme.ts](../../packages/app/src/styles/theme.ts) 默认深色语义令牌以 2x 分辨率渲染（点击可查看原图）。前端实现严格遵守 [unistyles.md](../unistyles.md)（**严禁新增任何 `useUnistyles()` 调用**，统一采用 `StyleSheet.create((theme) => ...)`、静态常量、`withUnistyles` 叶子包装，高频拖拽/泳道几何尺寸使用 `inlineUnistylesStyle`）。

### 4.1 Rebased（`detachhead/rebased`）源码实证与 Paseo 原生移植映射矩阵

经对 `detachhead/rebased`（核查提交 `3e3281b1f7530fd1f6f64d30e5588d6a2cb00189`）只读实证：Rebased 本质是将上游 IntelliJ `platform/vcs-log`、`plugins/git4idea` 与 `platform/vcs-impl` 裁剪非 Git IDE 模块（`RebasedProperties.kt` 定义 `Rebased.app`、`bundleIdentifier = "io.github.detachhead.rebased"`、`urlSchemes = ["rebased"]`），默认开启 `VcsLogApplicationSettings.kt` 的 `showInEditor = true` 将 Git Log 提升至中央主编辑区，并提供禁生成 `.idea` 开关。直接内嵌 JetBrains 进程无法支持手机/Web Relay 远程访问、缺少多 Agent 写锁拦截且无法打通 Paseo 原生评审流，因此采用**原生移植 + 多 Agent 安全强化 + 桌面一键外跳 `Rebased.app` 兜底**：

| 截图区域                                                            | Rebased 真实源码机制（`3e3281b1` 静态确认）                                                                                                                                                                           | Paseo 原生移植与强化设计                                                                                                                                                                                                          | 决策定位与改造理由                                                                                                                                                                           |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 左侧工具窗顶部 `Commit \| Shelf \| Stash`                           | `GitStashContentProvider.kt` 基于 `SavedPatchesUi` 挂载 `GitStashProvider` 与 `ShelfProvider`；`GitStagePanel.kt` 承载暂存提交树                                                                                      | Explorer 侧栏 `changes_tree` 升级为 **`提交 (Commit) \| 储藏 (Stash)`** 双页签 + 多仓单选器                                                                                                                                       | **理念改造**：弃用 `.idea/shelf` 私有格式，统一用标准 Git `Stash` + `refs/paseo/backup/*`，跨 CLI/桌面/手机互通且零工作区污染                                                                |
| 左侧 `Changes` 变更树与暂存语义                                     | `GitStageCommitPanel.kt` 追踪 `stagedChanges` / `trackedChanges`，暂存区为空时 `isCommitAll` 自动回退全量提交 tracked 文件                                                                                            | 拆为 **已暂存 (Staged)** 与 **未暂存 (Unstaged)** 两段卡片，支持文件与 Hunk 级暂存/取消/丢弃；**严禁暂存为空时隐式全量提交**                                                                                                      | **安全增强**：多 Agent 并发写文件时隐式 `commit all` 极易把下属子会话半成品误提交；直接复用 [git.ts](../../packages/server/src/server/diff/git.ts) `HEAD->index` 与 `index->worktree` 双端点 |
| 左下 `Amend last commit v` 与 `Commit and Push...`                  | `AmendCommitModeDropDownLink.kt` + `AmendCommitHandlerImpl.kt`（含单仓定向修补历史提交）+ `GitCommitAndPushExecutorAction.kt`                                                                                         | P0 移植 `Amend`（上次提交 + 强制备份）+ `提交已暂存` / `提交并推送...`，新增 **`✦ AI 基于暂存区生成`** 与 **活跃 Agent / 乐观锁状态条**；历史定向修补归入 P1 交互式变基 `fixup`                                                   | **Paseo 增强**：复用 [git-metadata-generator.ts](../../packages/server/src/server/session/checkout/git-metadata-generator.ts) 生成可编辑提交草稿，Amend 前自动写 `refs/paseo/backup/amend-*` |
| 中央主编辑区 `Log: weplay-risk-agent, ...` 页签                     | **Rebased 专属**：`VcsLogApplicationSettings.kt` 默认 `showInEditor = true`；`DefaultVcsLogFile.kt` 拼多仓标签名                                                                                                      | 主视口注册单例 `git_graph`（`supportedHosts: ["main"]`），以「N 子仓聚合」徽标 + 彩色子仓芯片图例替代超长重复仓名，桌面端配 `在 Rebased 中打开 ↗`                                                                                 | **原样主区定位 + 信息压缩 + 外跳兜底**：保留主区看图直觉，解决多 worktree 同名仓撑爆页签栏问题                                                                                               |
| Git Log 左栏（搜索 + `HEAD / Local / Remote` 树 + 星标 + 仓属括号） | `BranchesDashboardTreeComponent.kt` + `BranchesTree.kt` 实现搜索、`ToggleFavoriteAction` 星标及非全仓分支右侧 `(${DvcsUtil.getShortNames(...)})`；`GitBranchPresentation.truncateBranchName()` 保 Issue ID            | 原样移植分支搜索、本地星标收藏、非全仓仓属括号与保 Issue ID 截断；新增 **`安全备份 (refs/paseo/backup)`** 分组直出可一键回滚点                                                                                                    | **增强移植**：多仓同名分支（如 `master` / `pre`）合并显示「N 个子仓」，展开后严格按单一 `repoRoot` 操作                                                                                      |
| Git Log 中栏（四维筛选 + 左侧多仓色条 + 多泳道 DAG）                | `VcsLogClassicFilterUi.kt` 四维筛选；`NewUiRootCellRenderer.kt` 借 `RepositoryColorStripe.resolveSegment` 绘制 `SINGLE/FIRST/MIDDLE/LAST` 连续色带并支持展开仓名列                                                    | 原样移植 `文本(正则/大小写)/分支/作者/时间` 筛选、连续分段 4px 身份色条（复用 [identity-colors.ts](../../packages/app/src/styles/identity-colors.ts) 10 色对比度带宽，支持点击展开仓名列）、多泳道贝塞尔 DAG 与合并提交降权       | **源码对齐 + 流控护栏**：强制游标分页（默认 150 条/页、单帧硬帽 `2 MiB`），保障 Relay 加密链路与手机内存安全                                                                                 |
| Git Log 右栏（上下分栏变更树 + 提交详情）                           | `MainFrame.java` 垂直分栏承载 `VcsLogChangesBrowser` 与 `CommitDetailsListPanel`，由 `CommitDetailsLoader` 按选中行异步懒加载                                                                                         | 上半区变更文件树联动 `commit_diff` 并配 `发给团队/主控` 评审按钮 + `ComposerQuote` 引用；下半区展示完整提交说明、父 SHA 跳转、单仓交互变基与 Cherry-pick                                                                          | **增强移植**：延续按选中提交懒加载（`commit.get_detail`），列表响应绝不内联全量 body 与文件列表                                                                                              |
| 交互式 Rebase 与冲突恢复                                            | `GitInteractiveRebaseUsingLog.kt` + `GitInteractiveRebaseEditorHandler.java`（预映射 `GitRewordedCommitMessageProvider`）+ `GitRebaseSpec.java`（内存 `initialHeadPositions`、`SUSPENDED / CONTINUE / SKIP / ABORT`） | 沿用「确认计划前不碰工作树 + 预映射 reword 消息 + 非 TTY 脚本回调」，升级三点：① 严禁跨仓连环变基；② 用持久 `refs/paseo/backup/*` 取代纯内存记录，支持守护进程重启与跨端一键 `undo`；③ 冲突态内建 **`✦ 委派主控/专员协同解冲突`** | **架构升级移植**：适配远程断线重连与多会话并发环境                                                                                                                                           |

### 4.2 单仓零退化与多子仓聚合五条不变量

1. **单仓零退化**：工作区 `cwd` 位于单个 Git 仓库内且未开启多仓聚合时，界面 100% 保持单仓简洁态，隐藏多余子仓选择器与图例芯片。
2. **有界发现**：当 `cwd` 为非 Git 父容器目录或用户显式扫描时，`RepoDiscoveryService` 按 `maxDepth = 2`、排除 `node_modules` / `.git` / `dist` / `vendor` 与循环软链、上限 `maxRepos = 16` 发现独立子仓与受管工作树，生成稳定 `repoId = sha256(realRepoRoot).slice(0, 12)`。
3. **稳定身份色**：通过 `deriveIdentityColorName(repoRoot)` 映射跨亮暗主题对比度一致的固定身份色，统一贯穿 4px 连续色条、分支树圆点与顶部子仓芯片。
4. **只读聚合、写入严禁跨仓**：跨仓仅限分支树浏览、K 路归并 DAG 查询与批量 Fetch；**一切写操作（暂存、提交、Amend、Stash、切分支、变基、解冲突、回滚）协议与 UI 均强制绑定唯一 `targetRepoRoot`**。
5. **独立锁与独立备份**：每个 `targetRepoRoot` 独立维护 `RepoWriteMutex`、`expectedHeadSha` 与 `refs/paseo/backup/*`；单仓暂停在变基冲突态时绝不阻塞同工作区其他子仓正常读写。

### 4.3 四大核心视图交互规范

[![桌面端主视口三栏 Git 图谱与多子仓聚合原型](git-panel-assets/01-desktop-git-graph-multirepo.png)](git-panel-assets/01-desktop-git-graph-multirepo.png)

[![左侧精细暂存提交区与 DiffDocument 块级暂存及评审批注原型](git-panel-assets/02-commit-staging-hunk-diff.png)](git-panel-assets/02-commit-staging-hunk-diff.png)

[![受控交互式变基计划弹窗与冲突态 Agent 协同解冲突原型](git-panel-assets/03-rebase-and-agent-conflict.png)](git-panel-assets/03-rebase-and-agent-conflict.png)

[![手机紧凑端变更提交、单列提交历史与冲突处置原型](git-panel-assets/04-mobile-compact-git-flow.png)](git-panel-assets/04-mobile-compact-git-flow.png)

- **图 1（主视口 `git_graph` 三栏图谱）**：顶部子仓芯片支持一键单仓聚焦/全仓恢复与 `在 Rebased 中打开 ↗`；左栏 34px 迷你工具条 + 四层引用树（含 `refs/paseo/backup`）；中栏四维筛选 + 4px 连续分段色条 + 贝塞尔 DAG + 底部分页/帧体积状态栏；右栏上变更树（`打开 Diff` / `发给主控评审`）+ 下详情与单仓变基入口。
- **图 2（Explorer `提交 | 储藏` 与 `DiffDocument` 块级联动）**：Staged（`HEAD -> index`）与 Unstaged（`index -> worktree`）双列表支持半选标记（如 `1/2 块`）；Diff Hunk 头部内联 `+ 暂存此块` / `− 取消暂存此块` / `丢弃此块`，与现有行内评审批注卡片同屏无缝共存。
- **图 3（声明式交互变基与 AI 协同解冲突）**：`<AdaptiveModalSheet>` 编排 `pick / reword / squash / fixup / drop` 并支持 `git merge-tree --write-tree` 无副作用 `预检冲突 (Dry-run)`；冲突暂停态（`REBASE_PAUSED`）跨重启可恢复，提供 `Ours / Theirs / Both` 单块决议、**`✦ 委派给主控/专员解冲突`**、桌面 `在 Rebased 三方合并 ↗` 及右上角原子 `↺ 一键回滚`。
- **图 4（手机紧凑端 `< 600pt` 精简流）**：遵守 [design.md](../design.md) `44pt` 最小触控热区，拆为 Explorer `变更 | 历史 | 储藏` 大热区卡片流、单列 3px 色条窄泳道提交流（点选弹 `SheetPane` 详情）及以 **`✦ 委派主控协同解冲突`** + `↺ 一键回滚` 为核心操作的冲突 Bottom Sheet。

### 4.4 并发写锁、非 TTY 变基、帧预算与全量新 RPC 契约表

```mermaid
sequenceDiagram
  participant U as "客户端 UI（桌面/手机）"
  participant C as "CheckoutSession"
  participant L as "RepoWriteMutex（mainRepo -> worktree 固定锁序）"
  participant A as "listActiveAgentsForRepo（全树+backgroundWork，零唤醒）"
  participant G as "GitProcessScheduler（high/normal/background）"
  participant W as "WorkspaceGitService & DiffSubscriptions"

  U->>C: "checkout.git.* 写请求（targetRepoRoot, expectedHeadSha）"
  C->>C: "校验 workspace.write 权限与受管路径边界"
  C->>L: "在申请进程槽前先 acquire(targetRepoRoot, timeout=30s)"
  alt "锁等待超时"
    L-->>C: "REPO_WRITE_LOCK_TIMEOUT（含当前持锁操作名）"
    C-->>U: "返回结构化错误，零 Git 副作用"
  else "成功持锁"
    C->>A: "扫描同 worktreeRoot 下 running/initializing 及活跃后台子任务"
    alt "命中高危写操作且存在活跃会话（未传 forceWithRunningAgents）"
      A-->>C: "返回活跃主控/专员/子会话清单"
      C->>L: "release(targetRepoRoot)"
      C-->>U: "ACTIVE_AGENT_GUARD（引导等待/暂停或二次确认）"
    else "无活跃冲突或已显式确认"
      C->>G: "git rev-parse HEAD（priority=high）"
      alt "HEAD != expectedHeadSha"
        G-->>C: "返回实际 HEAD SHA"
        C->>L: "release(targetRepoRoot)"
        C-->>U: "STALE_HEAD_CONFLICT（引导刷新重试）"
      else "乐观锁通过"
        opt "历史改写或破坏性操作（Rebase / Amend / Discard / Drop）"
          C->>G: "git update-ref refs/paseo/backup/<op>-<ts>-<hex> HEAD"
        end
        C->>G: "执行原子 Git 命令（priority=high）"
        G-->>C: "返回新 HEAD SHA 与结果"
        C->>W: "notifyGitMutation + scheduleRefreshForCwd + 异步备份 GC(20条/14天)"
        C->>L: "release(targetRepoRoot)"
        C-->>U: "返回 newHeadSha, backupRef 与最新状态"
      end
    end
  end
```

```mermaid
stateDiagram-v2
  [*] --> Idle : "仓库正常态"
  Idle --> Precheck : "提交声明式变基计划 steps[]"
  Precheck --> BlockedByAgent : "ACTIVE_AGENT_GUARD（存在运行中子会话）"
  Precheck --> StaleHead : "STALE_HEAD_CONFLICT"
  BlockedByAgent --> Idle : "等待结算或暂停会话"
  StaleHead --> Idle : "刷新图谱重试"
  Precheck --> BackupCreated : "锁内写入 refs/paseo/backup/rebase-*"
  BackupCreated --> RebaseRunning : "0700 非 TTY GIT_SEQUENCE_EDITOR + GIT_EDITOR 执行"
  RebaseRunning --> Completed : "全部步骤无冲突完成"
  RebaseRunning --> RebasePausedConflict : "命中未合并路径（UU/AA/DD）"
  RebaseRunning --> FailedRolledBack : "非预期异常自动 reset --hard backupRef"
  RebasePausedConflict --> AgentAssisting : "委派主控（派可写子会话）或直发可写专员"
  AgentAssisting --> RebasePausedConflict : "子会话完成修改与单测，产出回报卡/Durable Item"
  RebasePausedConflict --> RebaseRunning : "人工审查标记已解决 -> rebase.act(continue/skip)"
  RebasePausedConflict --> Idle : "rebase.act(abort)"
  Completed --> RolledBack : "rebase.act(undo -> reset --hard backupRef)"
  RebasePausedConflict --> RolledBack : "一键回滚（abort + reset --hard backupRef）"
  RolledBack --> Idle
  FailedRolledBack --> Idle
  Completed --> [*]
```

- **帧预算硬红线**（对齐 [websocket-message-limit.ts](../../packages/protocol/src/websocket-message-limit.ts)：守护进程 `100 MiB`、Relay `32 MiB`、Android OkHttp 出站非分块 `16 MiB`、常规软限 `8 MiB`）：
  1. `checkout.git.log.query.response` 默认 `pageSize = 150`（上限 `300`），多仓 K 路归并经 `pLimit(4)` 节流，**序列化体积硬帽 `2 MiB`**，绝不内联 commit body 或文件列表；
  2. 提交全文与文件列表通过 `checkout.git.commit.get_detail.request` 按需懒加载（超 500 文件置 `filesTruncated: true`），单文件补丁继续走既有 `DiffSubscriptions` 二进制流；
  3. 客户端上行 `stage.apply` / `unstage.apply` / `discard.apply` 块级补丁硬帽 **`512 KiB`**，杜绝 Android 发送队列溢出。
- **跨主线统一新增 Dotted RPC 总表**（全部登记于 [operation-permissions.ts](../../packages/server/src/server/authorization/operation-permissions.ts)，统一附可选 `payload.errorCode`：`REPO_WRITE_LOCK_TIMEOUT`、`ACTIVE_AGENT_GUARD`、`STALE_HEAD_CONFLICT`、`REBASE_CONFLICT_PAUSED`、`PATCH_APPLY_REJECTED`、`TOPIC_MAIN_ARCHIVE_PROTECTED`、`DURABLE_ITEM_STALE_EVIDENCE`、`PERMISSION_DENIED`）：

| RPC 名称（`.request` / `.response`）                     | 归属波次        | 权限要求           | 核心请求参数                                                                                                                                      | 核心响应语义与安全不变量                                                                                                                |
| -------------------------------------------------------- | --------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.topic.update`                                 | Wave 0 / 1      | `workspace.manage` | `workspaceId`, `summary?`, `hideFromModel?`, `upgradeToTopic?`, `mainAgentId?`                                                                    | 更新专题方向说明、隐私隐藏开关（仅递增快照版本不唤醒模型），或将存量工作区显式原位升级为专题模式                                        |
| `workspace.durable_item.list`                            | Wave 0 / 2      | `workspace.read`   | `workspaceId?`, `statusFilter?`, `cursor?`, `limit?`                                                                                              | 拉取当前主机或指定专题下的持久化「待我处理」授权/验收单列表（只读不唤醒延后工作区）                                                     |
| `workspace.durable_item.decide`                          | Wave 0 / 2      | `workspace.write`  | `workspaceId`, `requestId`, `expectedRevision`, `decision: "approve" \| "reject" \| "request_changes"`, `note?`                                   | 服务端校验操作权限、证据基线指纹与并发版本号，原子落盘 `decided` 并多端广播                                                             |
| `checkout.git.working_tree.get`                          | Wave 0 / 1 (P0) | `workspace.read`   | `cwd`, `targetRepoRoot?`                                                                                                                          | 返回 `repoRoot`, `headSha`, `currentBranch`, `staged[]`, `unstaged[]`, `untracked[]`, `conflicts[]`, `operationState`, `activeAgents[]` |
| `checkout.git.stage.apply`                               | Wave 0 / 1 (P0) | `workspace.write`  | `cwd`, `targetRepoRoot`, `scope: "paths" \| "hunk" \| "lines" \| "all"`, `paths?`, `patch?`, `expectedHeadSha?`, `forceWithRunningAgents?`        | 进 `RepoWriteMutex`；路径走 `git add --literal-pathspecs --`，块/行走 `git apply --cached --unidiff-zero`                               |
| `checkout.git.unstage.apply`                             | Wave 0 / 1 (P0) | `workspace.write`  | `cwd`, `targetRepoRoot`, `scope: "paths" \| "hunk" \| "lines" \| "all"`, `paths?`, `patch?`, `expectedHeadSha?`, `forceWithRunningAgents?`        | 路径走 `git reset -q HEAD --`（unborn HEAD 回退 `git rm --cached`）；块/行走 `--cached --reverse`                                       |
| `checkout.git.discard.apply`                             | Wave 0 / 1 (P0) | `workspace.write`  | `cwd`, `targetRepoRoot`, `scope: "paths" \| "hunk"`, `paths?`, `patch?`, `expectedHeadSha`, `forceWithRunningAgents?`                             | 默认受 `ACTIVE_AGENT_GUARD` 强拦截；执行前写备份提示，块级使用 `git apply --reverse --unidiff-zero`                                     |
| `checkout.git.commit.create`                             | Wave 0 / 1 (P0) | `workspace.write`  | `cwd`, `targetRepoRoot`, `message`, `amend?`, `pushAfter?`, `noVerify?`, `expectedHeadSha`, `forceWithRunningAgents?`                             | **仅提交已暂存区（严禁隐式 `git add -A`）**；`amend` 前强制写 `refs/paseo/backup/amend-*`                                               |
| `checkout.git.commit.generate_message`                   | Wave 0 / 1 (P0) | `workspace.read`   | `cwd`, `targetRepoRoot`, `source: "staged" \| "uncommitted"`                                                                                      | 复用 `GitMetadataGenerator` 优先读取 `HEAD -> index` 差异生成可编辑草稿，零仓库写副作用                                                 |
| `checkout.git.stash.list / create / show / apply / drop` | Wave 0 / 1 (P0) | `read` / `write`   | `cwd`, `targetRepoRoot`, `stashRef?`, `message?`, `includeUntracked?`, `keepIndex?`, `paths?`, `pop?`, `expectedHeadSha?`                         | 兼容展示全部标准 Git Stash；`drop` 前将目标 stash SHA 写入 `refs/paseo/backup/stash-drop-*` 防误删                                      |
| `checkout.git.repos.discover`                            | Wave 0 / 2 (P1) | `workspace.read`   | `cwd`, `maxDepth?`（默认 2，上限 3）, `includeWorktrees?`                                                                                         | 返回 `mode: "single" \| "multi"`, `repos[]`（`repoId`, `repoRoot`, `displayName`, `currentBranch`, `headSha`, `operationState`）        |
| `checkout.git.refs.list`                                 | Wave 0 / 2 (P1) | `workspace.read`   | `cwd`, `repoRoots[]`, `includeBackups?`                                                                                                           | 返回本地分支、远程分支（按 remote 分组）、Tag 与 `refs/paseo/backup/*` 快照引用                                                         |
| `checkout.git.log.query`                                 | Wave 0 / 2 (P1) | `workspace.read`   | `cwd`, `repoRoots[]`, `branchFilter?`, `authorFilter?`, `textQuery?`, `regex?`, `matchCase?`, `since?`, `until?`, `cursor?`, `pageSize?`          | K 路归并分页 + `2 MiB` 硬帽，返回 `commits[]`, `nextCursor`, `hasMore`, `approxBytes`                                                   |
| `checkout.git.commit.get_detail`                         | Wave 0 / 2 (P1) | `workspace.read`   | `cwd`, `targetRepoRoot`, `sha`                                                                                                                    | 动词化命名纠偏；按需懒加载完整 `body`、`parents[]`、作者提交者及变更文件 `numstat`                                                      |
| `checkout.git.branch.mutate`                             | Wave 0 / 2 (P1) | `workspace.write`  | `cwd`, `targetRepoRoot`, `action: "create" \| "checkout" \| "rename" \| "delete"`, `name`, `newName?`, `startPoint?`, `force?`, `expectedHeadSha` | 全引用经 `assertSafeGitRef` 校验；强制删未合并分支前自动写 `refs/paseo/backup/branch-del-*`                                             |
| `checkout.git.rebase.build_plan`                         | Wave 0 / 2 (P1) | `workspace.read`   | `cwd`, `targetRepoRoot`, `ontoRef`, `dryRun?`                                                                                                     | 动词化命名纠偏；返回待编排 `entries[]`、`isPushedRange` 风险标记及 `git merge-tree` 冲突预检                                            |
| `checkout.git.rebase.execute`                            | Wave 0 / 2 (P1) | `workspace.write`  | `cwd`, `targetRepoRoot`, `ontoRef`, `steps[]`, `expectedHeadSha`, `forceWithRunningAgents?`                                                       | 校验 `sha` 正则并禁 `exec`，先写 `refs/paseo/backup/rebase-*`，用 `0700` 非 TTY 脚本驱动变基                                            |
| `checkout.git.rebase.act`                                | Wave 0 / 2 (P1) | `workspace.write`  | `cwd`, `targetRepoRoot`, `action: "continue" \| "skip" \| "abort" \| "undo"`, `backupRef?`, `forceWithRunningAgents?`                             | 动词化命名纠偏；`undo` 限定 `^refs/paseo/backup/` 执行原子 `abort + reset --hard`                                                       |
| `checkout.git.conflict.inspect / resolve`                | Wave 0 / 2 (P1) | `read` / `write`   | `cwd`, `targetRepoRoot`, `path?`, `strategy?: "ours" \| "theirs" \| "both" \| "mark_resolved"`, `hunkIndex?`                                      | 提取 stage 1/2/3 三方冲突块供 UI 展示与打包委派 Agent；决议落盘并执行 `git add --literal-pathspecs`                                     |
| `checkout.git.blame.get` / `tag.mutate`                  | Wave 4 (P2)     | `read` / `write`   | `cwd`, `targetRepoRoot`, `path` / `tagName`, `action?`                                                                                            | Wave 4 增量补齐文件行级归属查询与 Tag 创建/删除/推送                                                                                    |

---

## 5. 波次 × 平行轨可并行落地实施计划（Wave 0 – Wave 4）

### 5.1 编排总则、模型选型红线与无重叠隔离机制

1. **前置封板（Pre-Wave 0）**：当前工作区在途的「三合一界面优化 Phase 1」与「工作区延后/限额恢复」改动由用户/主控先行独立提交封板，严禁任何开发子轨回滚或混改在途文件。
2. **共享热点前置剥离（消除跨轨写冲突）**：
   - 跨包热点文件（`packages/protocol/src/messages.ts`、`operation-permissions.ts`、`packages/client/src/daemon-client.ts`、`panel-manifest.ts`）统一收敛至 **Wave 0** 一次性落盘并执行 `npm run build:client`；服务端 `server_info.features.*` 开关在对应服务端实现轨完工时才置为 `true`。
   - **i18n 多语言零冲突拆域**：在 Wave 0 将 `packages/app/src/i18n/resources/*.ts`（9 个语种主文件）挂载两个独立子域模块 `packages/app/src/i18n/domains/topic-workbench.ts` 与 `packages/app/src/i18n/domains/git-workbench.ts`，使 Wave 1–3 的专题前端轨与 Git 前端轨各自只写独立词条文件，**100% 消除 9 语言主文件并行合并冲突**。
3. **模型分配与独立复核铁律**：
   - **严禁擅自选用 `astra`**；
   - **`sol high`（后端/协议主力）**：承担协议契约、服务端状态机、并发写锁、非 TTY 变基与持久化待办引擎；
   - **`sonnet high`（前端交互主力）**：承担五区外壳、唯一团队目录、三栏 SVG/Canvas DAG、块级 Diff 与手机 Sheet 手势；
   - **`terra high`（轻改/外跳/迁移测试）**：承担共享薄接缝、Electron `Rebased.app` 外跳目标、分域字典挂载与定向回归测试增补；
   - **独立 `sol` CR 复核门禁**：每个波次收口前必须派生只读角色隔离的 `sol` 审查会话执行收敛式 CR 与契约核验；所有子会话严禁执行全量 `npm test`、严禁重启 6767 守护进程、严禁自行 `git commit`，统一由一级主控运行 `npm run format:files` 与整包 `typecheck` / `lint` 后分批提交。

### 5.2 波次串并行依赖拓扑图

```mermaid
flowchart LR
  Pre["Pre-Wave 0：在途 Phase 1 与 Workspace Deferral 独立封板"] --> W0A["Wave 0-A：Protocol + 权限表 + Client SDK（sol high）"]
  Pre --> W0B["Wave 0-B：PanelManifest + 统一接收者接缝 + i18n 拆域槽（terra high）"]

  W0A --> Gate0{"Wave 0 门禁：build:client + AOT 1MB 校验 + sol CR"}
  W0B --> Gate0

  Gate0 --> W1S1["Wave 1-S1：专题静默主控 + 元信息注入 + 防旧客三大守卫（sol high）"]
  Gate0 --> W1S2["Wave 1-S2：Git P0 RepoWriteMutex + 备份 GC + 暂存/Stash 服务（sol high）"]
  Gate0 --> W1A1["Wave 1-A1：新建专题双模表单 + 轻量空态 + 对账（sonnet high）"]
  Gate0 --> W1A2["Wave 1-A2：Explorer 提交|储藏 + Diff 块级暂存（sonnet high）"]
  Gate0 --> W1D1["Wave 1-D1：Desktop Rebased.app 外跳目标（terra high）"]

  W1S1 --> Gate1{"里程碑一门禁（专题首版 + Git P0 可上线）：build:server + 定向测试 + sol CR"}
  W1S2 --> Gate1
  W1A1 --> Gate1
  W1A2 --> Gate1
  W1D1 --> Gate1

  Gate1 --> W2S1["Wave 2-S1：常驻双态 + 重置分段/失效权限 + Durable Item 引擎（sol high）"]
  Gate1 --> W2S2["Wave 2-S2：Git P1 多仓发现 + 2MiB 归并日志 + 非 TTY 变基/冲突（sol high）"]
  Gate1 --> W2A1["Wave 2-A1：桌面五区外壳 + 唯一团队目录 + layout-only（sonnet high）"]
  Gate1 --> W2A2["Wave 2-A2：主视口 git_graph 三栏 + 变基弹窗 + AI 解冲突（sonnet high）"]

  W2S1 --> Gate2{"Wave 2 门禁：build:server + 跨端/变基测试 + sol CR"}
  W2S2 --> Gate2
  W2A1 --> Gate2
  W2A2 --> Gate2

  Gate2 --> W3A1["Wave 3-A1：全局待我处理 n + 待查看结论分层 + 验收卡片（sonnet high）"]
  Gate2 --> W3A2["Wave 3-A2：手机紧凑端三栏协同 + 团队/证据/Git/冲突单栈 Sheet（sonnet high）"]
  Gate2 --> W3T1["Wave 3-T1：存量工作区显式升级 + 跨版本兼容与无损回退 E2E（terra/sol high）"]

  W3A1 --> Gate3{"里程碑二门禁（全量五区 + Git P1 上线）：全链路验收 + sol CR"}
  W3A2 --> Gate3
  W3T1 --> Gate3

  Gate3 --> W4["Wave 4（Git P2 演进波）：选行暂存 + 原生三方合并 + Blame/Tag + 强推强确认"]
```

### 5.3 各波次平行轨文件所有权矩阵（No-Overlap Matrix）、接口约定与门禁明细

#### Wave 0：共享协议、SDK 与前端公共接缝波（2 轨并行，严格串行阻塞后续波次）

| 平行轨 ID | 核心职责与前置契约输出                                                                                                                                                                                                                                                                    | 独占文件所有权（Owned Files — 严禁越界）                                                                                                                                                                                                                                                                                                                                                                                                                                          | 推荐模型     | 定向验证门禁                                                                                                                                                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **W0-A**  | 一次性声明 `topicWorkbenchV1`、`workspaceDurableItemsV1`、`checkoutGitStagingV1/GraphV1/RebaseV1/MultiRepoV1`（带 `COMPAT` 注释）、专题与 Durable Item Schema、Git P0+P1 全部纯结构 Schema（采用纠偏后动词名）、权限表登记与 `DaemonClient` 方法封装（此时服务端尚未打开 feature 布尔值） | `packages/protocol/src/messages.ts`、`packages/protocol/src/agent-labels.ts`、`packages/protocol/src/messages.wire-compat.test.ts`、`packages/protocol/tests/validation/ws-outbound.test.ts`、`packages/server/src/server/authorization/operation-permissions.ts`、`packages/server/src/server/authorization/index.test.ts`、`packages/client/src/daemon-client.ts`、`packages/client/src/daemon-client.test.ts`、`packages/client/src/index.ts`                                  | `sol high`   | `npm run build:client && npx vitest run packages/protocol/src/messages.wire-compat.test.ts packages/protocol/tests/validation/ws-outbound.test.ts packages/server/src/server/authorization/index.test.ts packages/client/src/daemon-client.test.ts --bail=1` |
| **W0-B**  | 在 `WorkspaceTabTarget` 与 `panel-manifest.ts` 注册 `git_graph` 占位契约（`supportedHosts: ["main"]`, `singleton: true`）；抽出不依赖打开页签的 `selectWorkspaceAgentRecipients` 公共选择器；在 9 语言资源文件挂载 `topicWorkbench` 与 `gitWorkbench` 独立词条文件槽位                    | `packages/app/src/workspace-tabs/model.ts`、`packages/app/src/workspace-tabs/identity.ts`、`packages/app/src/workspace-tabs/identity.test.ts`、`packages/app/src/panels/panel-manifest.ts`、`packages/app/src/panels/panel-manifest.test.ts`、`packages/app/src/review/feedback/recipients.ts`（新建 + `.test.ts`）、`packages/app/src/i18n/domains/topic-workbench.ts`（新建）、`packages/app/src/i18n/domains/git-workbench.ts`（新建）、`packages/app/src/i18n/resources/*.ts` | `terra high` | `npx vitest run packages/app/src/workspace-tabs/identity.test.ts packages/app/src/panels/panel-manifest.test.ts packages/app/src/review/feedback/recipients.test.ts --bail=1`                                                                                |

- **Wave 0 收口门禁**：两轨合并后运行 `npm run build:client && npm run typecheck && npm run lint`，由独立 `sol` 子会话复核 Schema 纯度（零 `.transform/.catch/.preprocess`、全部 `COMPAT` 标记齐全、AOT 单函数 `< 1 MB`）。

---

#### Wave 1：专题里程碑一 × Git P0 并行攻坚波（5 轨高度并行，文件 100% 互不相交）

| 平行轨 ID | 核心交付内容                                                                                                                                                                                                                                                                                                                                             | 独占文件所有权（Owned Files — 同一波次零交集）                                                                                                                                                                                                                                                                                                                                                                                                                                         | 推荐模型                                                                                                                                                                                                                                                                       | 定向验证门禁                                                                                                                                                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| **W1-S1** | 专题静默创建（`closed` 零进程唤醒）与延迟绑定、只读专题元信息注入与分隔符防越权转义、`workspace.topic.update` 处理、防旧客户端误归档/误唤醒三大锁内守卫（`archiveAgentCommand` 前置预检 + `runHierarchyArchive` 锁内复核 + `close_items_request` 守卫），点亮服务端 `topicWorkbenchV1`                                                                   | `packages/server/src/server/agent/lifecycle-command.ts`（及 `.test.ts`）、`packages/server/src/server/agent/agent-manager.ts`、`packages/server/src/server/agent/agent-prompt.ts`、`packages/server/src/server/agent/hierarchy-policy.ts`（及 `.test.ts`）、`packages/server/src/server/creation/index.ts`（及 `.test.ts`）、`packages/server/src/server/workspace-registry.ts`、`packages/server/src/server/session.ts`（仅工作区/归档路由，不碰 `checkout-session.ts`）              | `sol high`                                                                                                                                                                                                                                                                     | `npx vitest run packages/server/src/server/agent/lifecycle-command.test.ts packages/server/src/server/agent/hierarchy-policy.test.ts packages/server/src/server/creation/index.test.ts packages/server/src/server/session.workspaces.test.ts --bail=1` |
| **W1-S2** | `RepoWriteMutex`（`mainRepoRoot -> worktreeRoot` 固定锁序，先拿锁再进 `GitProcessScheduler`）、`refs/paseo/backup/*` 快照与 20 条/14 天 GC、整棵会话树 `listActiveAgentsForRepo` 护栏（零唤醒 `closed` 席位）、文件/Hunk 级 `stage/unstage/discard`、仅暂存区提交 + Amend 备份、全量 Stash 服务、基于 `staged` 生成提交草稿，点亮 `checkoutGitStagingV1` | `packages/server/src/server/git-workbench/repo-write-mutex.ts`、`repo-backup-refs.ts`、`active-agent-guard.ts`、`staging-service.ts`、`stash-service.ts`（全部新建含 `.test.ts`）、`packages/server/src/utils/checkout-git.ts`、`packages/server/src/server/session/checkout/git-metadata-generator.ts`、`packages/server/src/server/session/checkout/checkout-session.ts`（及 `.test.ts`）、`packages/server/src/server/websocket-server.ts`（仅注入 Git P0 / Topic V1 feature 开关） | `sol high`                                                                                                                                                                                                                                                                     | `npx vitest run packages/server/src/server/git-workbench/repo-write-mutex.test.ts packages/server/src/server/git-workbench/staging-service.test.ts packages/server/src/server/git-workbench/stash-service.test.ts --bail=1`                            |
| **W1-A1** | 新建专题双模表单（「专题」唯一必填、折叠「附上首个问题」、动态按钮「创建专题 / 创建并提问」、兼容 `41ffaa9db` 多模型批量 `worktree`、「向模型隐藏专题信息」开关）、未开聊专题轻量空态、断线 `outcomeUnknown` 先对账不盲重发                                                                                                                              | `packages/app/src/screens/new-workspace-screen.tsx`、`packages/app/src/screens/new-workspace/*`、`packages/app/src/screens/new-workspace-empty.test.ts`、`packages/app/src/composer/draft/*`、`packages/app/src/panels/topic-empty-state.tsx`（新建）、`packages/app/src/i18n/domains/topic-workbench.ts`                                                                                                                                                                              | `sonnet high`                                                                                                                                                                                                                                                                  | `npx vitest run packages/app/src/screens/new-workspace-empty.test.ts packages/app/src/screens/new-workspace/main-batch.test.ts packages/app/src/composer/draft/create-flow.test.ts --bail=1`                                                           |
| **W1-A2** | Explorer `changes_tree` 升级为 `提交                                                                                                                                                                                                                                                                                                                     | 储藏`双页签 + 单仓选择器、Staged/Unstaged 两段勾选与半选态、底部`Amend`+`✦ AI 基于暂存区生成` + 锁/活跃 Agent 状态条；`DiffDocument`/`diff-pane.tsx` Hunk 头部块级暂存/取消暂存/丢弃；`use-feedback.ts`接入`recipients.ts` 支持无打开页签直投主控/专员                                                                                                                                                                                                                                 | `packages/app/src/git/staging/*`（新建含 `.test.ts`）、`packages/app/src/panels/changes/*`、`packages/app/src/git/diff-pane.tsx`、`packages/app/src/git/diff-document/*`、`packages/app/src/review/feedback/use-feedback.ts`、`packages/app/src/i18n/domains/git-workbench.ts` | `sonnet high`                                                                                                                                                                                                                                          | `npx vitest run packages/app/src/git/staging/model.test.ts packages/app/src/git/diff-tree.test.ts --bail=1` |
| **W1-D1** | Electron 桌面端新增 `Rebased.app` 外跳目标（基于 `RebasedProperties.kt` 实证 `bundleIdentifier = "io.github.detachhead.rebased"`，探测 `/Applications/Rebased.app` 与 `~/Applications/Rebased.app`，通过 `openMacApplication` 拉起目标 `repoRoot`，未安装时静默隐藏）                                                                                    | `packages/desktop/src/features/editor-targets/targets/rebased.ts`（新建）、`packages/desktop/src/features/editor-targets/registry.ts`、`packages/desktop/src/features/editor-targets/registry.test.ts`                                                                                                                                                                                                                                                                                 | `terra high`                                                                                                                                                                                                                                                                   | `npx vitest run packages/desktop/src/features/editor-targets/registry.test.ts --bail=1`                                                                                                                                                                |

- **Wave 1 里程碑门禁（第一次上线点）**：执行 `npm run build:server && npm run typecheck && npm run lint`，通过独立 `sol` CR 复核以下硬判据后即可上线交付：
  1. 静默建专题、切换、重启守护进程、开终端、用 Git P0 暂存提交全程 `createSession = 0`、`send = 0`、`workspaceAutoName = 0`；
  2. 旧客户端无 `expectedWorkspaceId` 归档与 `close_items_request` 100% 在副作用发生前被锁内拦截；
  3. 同一 `repoRoot` 5 并发写请求零 `.git/index.lock` 报错，单文件双 Hunk 独立暂存精准入提交。

---

#### Wave 2：桌面五区与常驻演进 × Git P1（多仓图谱 + 交互变基 + AI 解冲突）波（4 轨并行）

| 平行轨 ID | 核心交付内容                                                                                                                                                                                                                                                                                                                                                                 | 独占文件所有权（Owned Files — 同一波次零交集）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 推荐模型      | 定向验证门禁                                                                                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **W2-S1** | 常驻专员双态（预设可用 vs 静默已登记）目录投影、`resetAgentSession` 历史分段标记与显式清空、切模型时旧代次未决 `AgentPermissionRequest` 置过期、持久化 `DurableItem` 存储引擎（证据快照指纹比对、跨端单次原子决定、不误唤醒 `WorkspaceDeferral`），点亮 `workspaceDurableItemsV1`                                                                                            | `packages/server/src/server/durable-items/*`（新建含 `.test.ts`）、`packages/server/src/server/agent/agent-manager.ts`、`packages/server/src/server/agent/agent-projections.ts`、`packages/server/src/server/session.ts`（接入 `workspace.durable_item.*`）、`packages/server/src/server/websocket-server.ts`（开启 `workspaceDurableItemsV1`）                                                                                                                                                                                                                               | `sol high`    | `npx vitest run packages/server/src/server/durable-items/store.test.ts packages/server/src/server/agent/agent-projections.test.ts --bail=1`                                                                                  |
| **W2-S2** | `RepoDiscoveryService`（深 ≤ 2、限 16 仓）、`MultiRepoLogAggregator`（`pLimit(4)` + K 路归并 + `2 MiB` 硬帽）、`ControlledRebaseService`（`0700` 非 TTY `GIT_SEQUENCE_EDITOR`/`GIT_EDITOR`、`merge-tree` 预检、跨重启暂停态恢复、`refs/paseo/backup/*` 一键 `undo`）、`ConflictInspectService`（stage 1/2/3 提取与决议），点亮 `checkoutGitGraphV1 / RebaseV1 / MultiRepoV1` | `packages/server/src/server/git-workbench/repo-discovery.ts`、`multi-repo-log.ts`、`controlled-rebase.ts`、`conflict-inspect.ts`（全部新建含 `.test.ts`）、`packages/server/src/server/session/checkout/checkout-session.ts`                                                                                                                                                                                                                                                                                                                                                  | `sol high`    | `npx vitest run packages/server/src/server/git-workbench/repo-discovery.test.ts packages/server/src/server/git-workbench/multi-repo-log.test.ts packages/server/src/server/git-workbench/controlled-rebase.test.ts --bail=1` |
| **W2-A1** | 桌面五区工作台外壳装配：专题顶栏（四类独立状态 + Git 分支/冲突徽标直达）、工作区外壳级「唯一团队目录」（合并 `MainControlTree` + `SubagentsTrack` + 单节点常驻 + `Side Chat` + 原生只读子执行）、专题页签 `layout-only`（保留空 `side-chat` 清理）、同/跨服务商切模型披露与思考档位预检                                                                                      | `packages/app/src/screens/workspace/workspace-screen.tsx`、`packages/app/src/screens/workspace/topic-header/*`（新建）、`packages/app/src/subagents/team-directory/*`（新建）、`packages/app/src/subagents/main-control-tree/*`、`packages/app/src/subagents/track.tsx`、`packages/app/src/subagents/resident-dialog.tsx`、`packages/app/src/subagents/close-tab-policy.ts`（及 `.test.ts`）、`packages/app/src/screens/workspace/workspace-bulk-close.ts`（及 `.test.ts`）、`packages/app/src/composer/agent-controls/*`、`packages/app/src/i18n/domains/topic-workbench.ts` | `sonnet high` | `npx vitest run packages/app/src/subagents/close-tab-policy.test.ts packages/app/src/screens/workspace/workspace-bulk-close.test.ts packages/app/src/composer/agent-controls/model-sheet-flow.test.ts --bail=1`              |
| **W2-A2** | 主视口 `git_graph` 自适应三栏/双栏/单栏面板（左栏分支与备份树、中栏 4px 连续分段子仓色条 + 多泳道贝塞尔 DAG + 四维筛选栏、右栏变更树与详情 + `ComposerQuote` 引用）、`<AdaptiveModalSheet>` 变基计划拖拽弹窗、冲突解决面板与 **`✦ 委派主控/专员协同解冲突`** 载荷组装                                                                                                        | `packages/app/src/git/graph/*`（新建含 `.test.ts`）、`packages/app/src/git/rebase/*`（新建含 `.test.ts`）、`packages/app/src/panels/register-panels.ts`、`packages/app/src/panels/panel-registry.ts`、`packages/app/src/i18n/domains/git-workbench.ts`                                                                                                                                                                                                                                                                                                                        | `sonnet high` | `npx vitest run packages/app/src/git/graph/lanes.test.ts packages/app/src/git/graph/stripe-segments.test.ts packages/app/src/git/rebase/plan-model.test.ts --bail=1`                                                         |

- **Wave 2 收口门禁**：`npm run build:server && npm run typecheck && npm run lint`，重点审查零新增 `useUnistyles()`（`rg "useUnistyles\(" packages/app/src/git packages/app/src/subagents/team-directory` 结果必须为 0）、5,000+ 提交仓库分页单帧 `< 2 MiB`、非 TTY 5 步变基与冲突 `undo` 精确还原、主控只读派单解冲突全链路贯通。

---

#### Wave 3：全局「待我处理」闭环 + 手机紧凑端单栈收口 + 存量迁移波（3 轨并行）

| 平行轨 ID | 核心交付内容                                                                                                                                                                                                                                    | 独占文件所有权（Owned Files — 同一波次零交集）                                                                                                                                                                                                                                    | 推荐模型                                                                                                                                                                                                         | 定向验证门禁                                                                                                                                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------- |
| **W3-A1** | 全局左导航栏顶部「待我处理 `n`」分组（与在途 `sidebar-unread-conclusions-section.tsx` 待查看结论严格上下分层、零重复计数）、中央聊天流结构化决策/验收卡片（关联 `startup-trace.md` 与 `boot.ts` 快照 Diff 打开、过期/离线禁用态、跨端乐观收敛） | `packages/app/src/durable-items/*`（新建含 `.test.ts`）、`packages/app/src/components/sidebar/sidebar-durable-items-section.tsx`（新建 + `.browser.test.tsx`）、`packages/app/src/components/sidebar/sidebar-status-list.tsx`、`packages/app/src/i18n/domains/topic-workbench.ts` | `sonnet high`                                                                                                                                                                                                    | `npx vitest run packages/app/src/durable-items/model.test.ts packages/app/src/components/sidebar/sidebar-group-visibility.test.ts --bail=1`                                                                                                                                                                                        |
| **W3-A2** | 手机紧凑端（`< 600pt`）全链路收口：紧凑顶栏「团队」按钮、Explorer `变更                                                                                                                                                                         | 历史                                                                                                                                                                                                                                                                              | 储藏`大热区流、单列窄泳道提交历史、团队目录 / 验收证据 / 提交详情 / 变基冲突共用单一 Gorhom`SheetPane`退栈（Android Back 逐层返回保滚动与草稿）、挂载`useBlockMobilePanelOpenGestures`与`useRetainedPanelActive` | `packages/app/src/screens/workspace/compact-workspace-header.tsx`、`packages/app/src/screens/workspace/sheet-tabs.tsx`、`packages/app/src/screens/workspace/sheet-pane/*`、`packages/app/src/git/compact/*`（新建含 `.test.ts`）、`packages/app/src/mobile-panels/model.test.ts`、`packages/app/src/i18n/domains/git-workbench.ts` | `sonnet high` | `npx vitest run packages/app/src/mobile-panels/model.test.ts packages/app/src/git/compact/flow.test.ts --bail=1` |
| **W3-T1** | 存量历史工作区显式原位升级向导（多根会话时由用户显式选定唯一主控席位，严禁后台自动批量收编，保留原 `workspaceId` / `worktree` / 历史）、无损回退开关演练及新旧客户端 × 新旧守护进程交叉兼容端到端回归套件                                       | `packages/app/src/workspace/upgrade-to-topic/*`（新建含 `.test.ts`）、`packages/server/src/server/websocket-server.topic-git-compat.e2e.test.ts`（新建）                                                                                                                          | `terra high`（前端升级弹窗与单测）+ `sol high`（服务端 E2E）                                                                                                                                                     | `npx vitest run packages/app/src/workspace/upgrade-to-topic/model.test.ts packages/server/src/server/websocket-server.topic-git-compat.e2e.test.ts --bail=1`                                                                                                                                                                       |

- **Wave 3 里程碑门禁（第二次上线点）**：达成桌面五区 + 手机紧凑端 + 全局待办验收 + Git P1 全量闭环；关闭新工作台与 Git 能力位开关时，已建专题、配对关系、`refs/paseo/backup/*` 快照与未决待办无损回退可读可处理。

---

#### Wave 4（演进波 / Git P2）：高阶精细化操作独立迭代（3 轨按序/并行）

- **W4-S1（服务端 Git P2，`sol high`）**：扩展 `checkout.git.blame.get`、`checkout.git.tag.mutate`、`scope: "lines"` 选行补丁行号重算校验及 `--force-with-lease` 强推远端基线核验。
- **W4-A1（前端 Git P2，`sonnet high`）**：`DiffDocument` 多行框选暂存浮动栏、桌面原生四窗格（Base / Ours / Theirs / Result 同步滚动）三方合并器（保留 `在 Rebased 三方合并 ↗`）、编辑器行级 Blame 边栏、Tag 管理及强推/强删分支口令确认。
- **W4-T1（P2 定向验证与性能基线，`terra high` + 独立 `sol` CR）**：验证单 Hunk 6 行改 2 行选行暂存零偏移、远端含未拉取提交时 `--force-with-lease` 100% 阻断、大文件三方合并滚动帧率达标。

---

## 6. 全局风险矩阵与刚性工程护栏

| 风险类别                                     | 具体触发场景                                                                                                     | 刚性工程护栏与兜底机制                                                                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **多会话与人工并发改坏 Git 仓库**            | 一/二级子会话或后台任务正在写盘时，用户触发 `amend`、`rebase`、`checkout` 或 `discard`                           | `RepoWriteMutex`（`mainRepoRoot -> worktreeRoot` 固定锁序）+ 整棵会话树 `listActiveAgentsForRepo` 默认返回 `ACTIVE_AGENT_GUARD` + `expectedHeadSha` 乐观锁 + `refs/paseo/backup/*`（20 条/14 天 GC）随时一键原子 `undo` |
| **主控只读红线与冲突修复职责错配**           | 将变基冲突发给只读主控后，主控尝试直接写文件报错被拒                                                             | 冲突载荷显式标注编排协议：主控席位负责分析三方语义并调度同工作区可写子会话修复与跑单文件验证；接收者选择器同时支持直投可写常驻专员                                                                                      |
| **旧版客户端误杀新专题主控或误唤醒静默进程** | 六个月前的手机/桌面客户端发无 `expectedWorkspaceId` 的 `archive_agent_request`、`close_items_request` 或拉取目录 | Wave 1 必交服务端三大锁内守卫（副作用发生前拦截），目录与空历史读取仅读磁盘 JSON 快照，严禁触发 `ensureAgentLoaded()`                                                                                                   |
| **超大仓库或多仓扇出拖垮守护进程与移动端**   | 父目录十余个大仓同时查 DAG，或巨型响应帧撑爆 Relay / Android OkHttp 队列                                         | 发现限深 ≤ 2 且限 16 仓；聚合查询经 `GitProcessScheduler` + `pLimit(4)` 节流；`log.query` 单帧硬帽 `2 MiB` 且懒加载 `commit.get_detail`；块级上行补丁硬帽 `512 KiB`                                                     |
| **非 TTY 变基脚本注入或跨平台阻塞**          | 提交说明含引号/换行/特殊字符，或 `git rebase -i` 等待终端输入卡死                                                | 强制 `GIT_TERMINAL_PROMPT=0`、`LC_ALL=C`，Todo 与提交消息全走 `0700` 临时文件与 Node 跨平台脚本传递，校验 `sha` 正则并严禁 `exec` 指令                                                                                  |
| **假验收与待办轰炸**                         | 普通完成汇报刷屏，或模型在回复里写「测试已通过」误导核销，或延后工作区吞没关键审批                               | 严格三流分离（`completed` 零唤醒进折叠卡、`blocked` 直达直接父级、仅结构化决策/验收进「待我处理 `n`」并与「待查看结论」分层）；快照过期或主机离线硬性禁用「验收通过」                                                   |
| **Unistyles Web 样式表膨胀与原生重渲染卡顿** | 新增五区组件与多泳道 DAG 误调 `useUnistyles()` 或把高频像素几何塞进动态 `StyleSheet`                             | 审查门禁零容忍拒绝任何新增 `useUnistyles()`；高频测量宽高与泳道位移一律走 `inlineUnistylesStyle`；隐藏保留面板统一受 `useRetainedPanelActive` 管控                                                                      |

---

## 7. 权威规范文档与核心源码索引（零断链相对路径）

### 7.1 仓库系统规范文档（`docs/`）

- 生命周期、运行时驻留、收件箱投递与归档：[agent-lifecycle.md](../agent-lifecycle.md)
- 数据持久化与无迁移 JSON Schema 约束：[data-model.md](../data-model.md)
- WebSocket 协议前后向兼容、AOT 校验纯度与命名规范：[protocol-compatibility.md](../protocol-compatibility.md)、[protocol-validation.md](../protocol-validation.md)、[rpc-namespacing.md](../rpc-namespacing.md)
- 设计令牌、Unistyles 禁忌与表单规范：[design.md](../design.md)、[unistyles.md](../unistyles.md)、[forms.md](../forms.md)、[coding-standards.md](../coding-standards.md)
- Explorer 侧栏、普通副分栏与紧凑端 Sheet 宿主契约：[explorer-sidebar.md](../explorer-sidebar.md)、[menus.md](../menus.md)
- 手机三栏归一化手势、面板活性与边缘防误触契约：[mobile-panels.md](../mobile-panels.md)
- Expo Router 两段启动恢复与通知深链接路由所有权：[expo-router.md](../expo-router.md)、[notifications.md](../notifications.md)
- 守护进程语义权限、跨主机边界与 QA 证据门槛：[permissions.md](../permissions.md)、[connected-hosts.md](../connected-hosts.md)、[qa.md](../qa.md)

### 7.2 核心交汇源码基线（`packages/`）

- **协议与客户端 SDK**：
  - [messages.ts](../../packages/protocol/src/messages.ts)、[agent-labels.ts](../../packages/protocol/src/agent-labels.ts)、[websocket-message-limit.ts](../../packages/protocol/src/websocket-message-limit.ts)
  - [daemon-client.ts](../../packages/client/src/daemon-client.ts)、[creation/index.ts](../../packages/client/src/creation/index.ts)
- **服务端编排、创建、权限与在途延后服务**：
  - [hierarchy-policy.ts](../../packages/server/src/server/agent/hierarchy-policy.ts)、[agent-prompt.ts](../../packages/server/src/server/agent/agent-prompt.ts)、[agent-manager.ts](../../packages/server/src/server/agent/agent-manager.ts)、[lifecycle-command.ts](../../packages/server/src/server/agent/lifecycle-command.ts)
  - [paseo-tools.ts](../../packages/server/src/server/agent/tools/paseo-tools.ts)、[report-title.ts](../../packages/server/src/server/agent/report-title.ts)
  - [creation/index.ts](../../packages/server/src/server/creation/index.ts)、[message-receipts/index.ts](../../packages/server/src/server/message-receipts/index.ts)、[deferral.ts](../../packages/server/src/server/workspace-deferral/deferral.ts)
  - [session.ts](../../packages/server/src/server/session.ts)、[workspace-registry.ts](../../packages/server/src/server/workspace-registry.ts)、[workspace-archive-service.ts](../../packages/server/src/server/workspace-archive-service.ts)、[operation-permissions.ts](../../packages/server/src/server/authorization/operation-permissions.ts)
- **服务端 Git、Diff 与进程调度底座**：
  - [workspace-git-service.ts](../../packages/server/src/server/workspace-git-service.ts)、[checkout-session.ts](../../packages/server/src/server/session/checkout/checkout-session.ts)、[git-metadata-generator.ts](../../packages/server/src/server/session/checkout/git-metadata-generator.ts)、[git-mutation-service.ts](../../packages/server/src/server/session/git-mutation/git-mutation-service.ts)
  - [git.ts](../../packages/server/src/server/diff/git.ts)、[checkout-git.ts](../../packages/server/src/utils/checkout-git.ts)、[git-process-scheduler.ts](../../packages/server/src/utils/git-process-scheduler.ts)
- **前端工作台、流式回报、Git/Diff 与手机面板宿主**：
  - [new-workspace-screen.tsx](../../packages/app/src/screens/new-workspace-screen.tsx)、[create-explicit-main.ts](../../packages/app/src/screens/new-workspace/create-explicit-main.ts)、[main-batch.ts](../../packages/app/src/screens/new-workspace/main-batch.ts)、[create-flow.ts](../../packages/app/src/composer/draft/create-flow.ts)
  - [workspace-screen.tsx](../../packages/app/src/screens/workspace/workspace-screen.tsx)、[main-control-tree.tsx](../../packages/app/src/subagents/main-control-tree/main-control-tree.tsx)、[track.tsx](../../packages/app/src/subagents/track.tsx)、[resident-dialog.tsx](../../packages/app/src/subagents/resident-dialog.tsx)、[close-tab-policy.ts](../../packages/app/src/subagents/close-tab-policy.ts)、[open-tab-labels.ts](../../packages/app/src/subagents/open-tab-labels.ts)
  - [agent-panel-inbox.tsx](../../packages/app/src/panels/agent-panel-inbox.tsx)、[source-header.tsx](../../packages/app/src/agent-stream/source-header.tsx)、[reply-quote.ts](../../packages/app/src/agent-stream/reply-quote.ts)、[quote.ts](../../packages/app/src/attachments/quote.ts)、[sidebar-unread-conclusions.ts](../../packages/app/src/components/sidebar/sidebar-unread-conclusions.ts)
  - [panel-manifest.ts](../../packages/app/src/panels/panel-manifest.ts)、[provider-subagent-panel.tsx](../../packages/app/src/panels/provider-subagent-panel.tsx)、[explorer-sidebar.ts](../../packages/app/src/workspace-tabs/explorer-sidebar.ts)、[open-beside.ts](../../packages/app/src/workspace-tabs/open-beside.ts)
  - [diff-pane.tsx](../../packages/app/src/git/diff-pane.tsx)、[use-feedback.ts](../../packages/app/src/review/feedback/use-feedback.ts)、[theme.ts](../../packages/app/src/styles/theme.ts)、[identity-colors.ts](../../packages/app/src/styles/identity-colors.ts)
  - [sheet-tabs.tsx](../../packages/app/src/screens/workspace/sheet-tabs.tsx)、[sheet-pane.tsx](../../packages/app/src/screens/workspace/sheet-pane/sheet-pane.tsx)、[gestures.ts](../../packages/app/src/mobile-panels/gestures.ts)、[navigate-to-agent/index.ts](../../packages/app/src/utils/navigate-to-agent/index.ts)
- **桌面端外跳目标底座**：
  - [registry.ts](../../packages/desktop/src/features/editor-targets/registry.ts)、[runtime.ts](../../packages/desktop/src/features/editor-targets/runtime.ts)
