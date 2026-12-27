# Paseo 波次 4 全栈工程技术方案：全局管家视野增强、静默写台账、并发冲突预警与双通道拍板闭环

- **代码基线**：本地 `main` 分支提交 `04259015da334d6613b38b5a549b1e99c4e2af93`（波次 1–3 共 94 个文件已提交落盘）。
- **核心架构准则**：「**六项机械职责下沉系统协议、五项统筹价值保留强化管家**」——保留唯一 L0 主控席位作为“全局大管家（Chief of Staff）”，彻底剥离单轨复读传话与手工记账损耗，补齐主控跨台账全局视野、并发写文件碰撞预警、双通道阻塞拍板与话题自包含存储。
- **执行团队切分**：
  - **后端与协议总责（`sol 助手`）**：独占 `packages/protocol/**`、`packages/client/**`、`packages/server/**`。
  - **前端总责（`neon 助手`）**：独占 `packages/app/**`（**严禁触碰保护文件 `packages/app/src/stores/workspace-layout-storage.ts`**）。
- **前置参考规范**：[protocol-compatibility.md](../protocol-compatibility.md)、[protocol-validation.md](../protocol-validation.md)、[rpc-namespacing.md](../rpc-namespacing.md)、[unistyles.md](../unistyles.md)、[hover.md](../hover.md)、[agent-stream-disclosure.md](../agent-stream-disclosure.md)、[floating-panels.md](../floating-panels.md)、[coding-standards.md](../coding-standards.md)。

---

## 1. 现状基线审计（基于 `04259015d` 真实源码）

### 1.1 波次 1–3 已落地能力与真实代码映射（直接复用，严禁重复造轮子）

| 领域                           | `04259015d` 已落地权威文件与接口                                                                                                                                                                                                                                                                                                                                                      | 波次 4 复用与衔接边界                                                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **协议与能力位**               | `packages/protocol/src/messages.ts`（`WorkspaceTaskSummarySchema` L3134、`TopicThreadEntrySchema` L3182、`WorkspaceTopicReadSnapshotSchema` L3280、`WorkspaceTodoItemSchema` L3386、`WorkspaceDurableItemSchema` L3096；`features.workspaceTopicThreads / workspaceTopicReadState / workspaceTodos` L5670）<br>`packages/protocol/src/client-capabilities.ts`（`CLIENT_CAPS` L63–65） | 保持既有消息与枚举 100% 不收窄；新增可选字段与波次 4 专属能力位 `workspaceButlerV1` / `CLIENT_CAPS.workspaceButlerV1`                                                              |
| **话题追问路由与存储**         | `packages/server/src/server/topic-threads/store.ts`（`TopicThreadStore`，按 `~/.paseo/topic-threads/<workspaceId>.json` 串行队列持久化）<br>`packages/server/src/server/topic-threads/reply-router.ts`（`createTopicReplyRouter` + `createTopicPromptDispatcher`）                                                                                                                    | 扩展存储文件为兼容旧数组的 v2 自包含结构（新增 `anchors` 首问与绑定元信息 + 扩展 `TopicThreadEntry` 可选来源标记）；复用 `reply-router` 承载卡底拍板续跑与管家集中批复下发         |
| **任务账本与回报链路**         | `packages/server/src/server/agent/task-ledger/index.ts`（`WorkspaceTaskLedgerStore`）<br>`packages/server/src/server/agent/agent-manager.ts`（`captureTaskReport` L7950、`recordTaskParentReport` L8011）<br>`packages/server/src/server/websocket-server.ts`（`shouldHoldInbox` L938、`classifySubagentInbox` L3572、`dispatchFinishReport` L3713）                                  | 在 `dispatchFinishReport` 与 `reply-router` 收尾处接入结构化台账自动同步与单轨完结静默短路；复用 `workspace-agents-summary.ts` 的 `modifiedPaths` 提取规则升级为实时并发写冲突检测 |
| **已读水线、待办与持久化决策** | `packages/server/src/server/topic-read-state/{store,attention,requests}.ts`<br>`packages/server/src/server/todos/{store,deadline-scheduler,requests}.ts`<br>`packages/server/src/server/durable-items/{store,agent-request,requests}.ts`                                                                                                                                              | 完整复用存储底座；为 `DurableItem` 补齐可选 `taskId / topicKey / rootMessageId` 归属打标，并向 L0 `MAIN_CONTROL_TOOLS` 开放统一只读态势快照与受控批复下发工具                      |
| **前端一体话题卡与三页签**     | `packages/app/src/agent-stream/topic-card/{model.ts,topic-thread-card.tsx,topic-reply-row.tsx,topic-inline-composer.tsx,topic-stream-list.tsx,submit-topic-reply.ts}`<br>`packages/app/src/stores/topic-stream-view-store.ts`<br>`packages/app/src/todos/*`、`packages/app/src/durable-items/*`                                                                                       | 修复 `04259015d` 两处遗留缺口并增量挂载卡头并发冲突横条与卡底结构化阻塞拍板槽                                                                                                      |

### 1.2 基于 `04259015d` 源码定位的五大真实缺口（波次 4 精确靶点）

1. **单轨回报仍强制唤醒 L0 且台账字段未自动同步**：
   - 现状 `websocket-server.ts:3819` 在 `dispatchFinishReport` 中无论单轨常规完成还是多轨合流，一律调用 `this.agentMessages.enqueue` 唤醒主控跑一轮推理；且 `agent-manager.ts:8011` `recordTaskParentReport` 仅追加 `TaskEvent`（`reported_completed / reported_blocked`），**未更新 `WorkspaceTask` 的 `status`、`handoffSummary`、`blockingQuestion`、`latestReplyPreview` 与 `touchedFiles`**。
2. **主控 `MAIN_CONTROL_TOOLS` 存在视野盲区且缺乏镜像下发通道**：
   - 现状 `hierarchy-policy.ts:349–364` 的 14 个工具中**没有任何读取 `WorkspaceTodoStore` 或 `DurableItemStore` 的工具**，主控回答全局进度时看不到人工待办、截止超期与待验收项；同时主控若用普通 `send_agent_prompt` 转发用户集中批复，问答只进 L1 私有时间线，**不会镜像显示在主画布 `<TopicThreadCard>` 内**。
3. **同工作区多话题共享工作树缺乏写冲突检测**：
   - `workspace-agents-summary.ts:29–56` 虽已有 `modifiedPaths(item)` 提取逻辑，但仅在手动调用 `summarize_workspace_agents` 时临时扫描，未落入 `TaskLedger` 实时计算跨活跃任务的写文件交集，也未向前端卡片与主控暴露冲突预警。
4. **`<TopicThreadCard>` 尚未渲染阻塞决策槽，且 `DurableItem` 归卡匹配存在顺序缺陷**：
   - 现状 `topic-card/model.ts:772` 使用 `state.topics.find((unit) => unitHasParticipant(unit, durable.sourceAgentId))`，当常驻专员先后参与多个话题时会错误命中**最早**的历史话题卡；且 `topic-thread-card.tsx:687–730` 仅渲染了 `retryBar`、`pendingInboxItems`、`linkedTodos` 与 `TopicInlineComposer`，**完全未渲染 `topic.linkedDurableItems` 与 `topic.task?.blockingQuestion` 的卡内拍板交互**。
5. **`TopicThreadStore` 仅存第 2 轮跟帖，未自包含记录话题首问锚定信息**：
   - 现状 `topic-threads/store.ts:18` 仅保存 `user_followup / agent_reply` 数组；若主控会话执行 `reset_agent_session` 或首屏仅分页加载尾部时间线，脱离主控旧 `user_message` 的跟帖将落入 `unmatchedExplicitRefs` 无法独立成卡。

### 1.3 「六项下沉、五项保留」架构映射总图

```mermaid
flowchart TB
  subgraph Offloaded["六项机械职责下沉系统协议层（零 L0 推理损耗）"]
    O1["① 单轨常规完结原位落卡 + 点亮未读（免唤醒 L0 复读）"]
    O2["② 回报与卡底直连收尾自动回写 TaskLedger 状态/摘要/阻塞项/改动文件"]
    O3["③ 单话题日常追问与卡底拍板经 TopicReplyRouter 直连 L1"]
    O4["④ 四级跨端已读水线推进与一键已读隔离"]
    O5["⑤ 待办截止最小堆定时调度与跨端到期推送"]
    O6["⑥ 活跃话题写文件集合实时交集计算与碰撞广播"]
  end

  subgraph Retained["五项高维职责保留强化在 L0 全局管家大脑"]
    R1["① 承接全局模糊/复合新意图，防重选人或拉起多轨编排剧本"]
    R2["② 单次调用 get_workspace_situation 秒级盘点全工作区进度、冲突与待拍板清单"]
    R3["③ 接收用户集中回复，经 dispatch_topic_decision 精准下发各路 L1 并镜像回原卡"]
    R4["④ 多轨合流最终裁决、阻塞/报错升级介入与跨话题写冲突统筹排序"]
    R5["⑤ 跨工作区只读对齐（send_peer_message）与已归档负责人替补续接"]
  end

  Offloaded -->|"全部结构化沉淀至 TaskLedger + TodoStore + DurableItems + TopicThreadStore"| R2
  R3 -->|"复用同一套 decideTopicAction & TopicReplyRouter"| O3
```

---

## 2. 协议与共享契约扩展（波次 4A · `sol 助手` 独占 `packages/protocol/**` + `packages/client/**`）

### 2.1 协议兼容与 `zod-aot` 编译红线核对（MUST）

严格遵守 [docs/protocol-compatibility.md](../protocol-compatibility.md)、[docs/protocol-validation.md](../protocol-validation.md) 与 [docs/rpc-namespacing.md](../rpc-namespacing.md)：

1. **零收窄与全 `.optional()` 扩展**：
   - 既有 `TopicThreadEntrySchema.role`（`"user_followup" | "agent_reply" | "system_note"`）**严禁新增枚举分支**——避免 `04259015d` 旧客户端收到新 `role` 触发 `zod-aot` 校验失败。单轨静默落卡的子会话汇报与管家下发记录统一使用既有 `role`（汇报用 `"agent_reply"`，管家代发指令用 `"user_followup"`），并通过新增可选字段 `origin` 与 `reportStatus` 承载精细语义。
   - 所有既有请求、响应与实体 Schema 上的新增字段一律为 `.optional()`。
2. **`zod-aot` 纯净度与单函数 `< 1 MB` 硬约束**：
   - WebSocket 消息 Schema 严禁出现 `.transform()`、`.catch()`、`.preprocess()`。
   - 新增服务端主动推送事件必须注册进 `ws-outbound-envelope.ts` 独立消息分支，并仅向宣告 `CLIENT_CAPS.workspaceButlerV1` 的连接广播。
3. **点分动词 RPC 命名**：全部新增 WebSocket RPC 遵循 `workspace.<namespace>.<verb>.request` / `.response`，顶层放参数 + `requestId`，响应包在 `payload` 内含 `requestId` 与 `error: string | null`。

### 2.2 握手能力位与服务端特性声明

1. **`packages/protocol/src/client-capabilities.ts` & `packages/client/src/connection/index.ts`**：
   ```ts
   // packages/protocol/src/client-capabilities.ts 新增：
   workspaceButlerV1: "workspace_butler_v1",
   ```
   并在 `packages/client/src/connection/index.ts` 默认宣告列表加入 `[CLIENT_CAPS.workspaceButlerV1]: true`。
2. **`packages/protocol/src/messages.ts` 服务端特性位（必须同时加在 `ServerInfoStatusPayloadSchema.shape.features` [约 L5676] 与 `ServerInfoMessageSchema.shape.payload.shape.features` [约 L6070] 两处，并附 `COMPAT` 注释）**：
   ```ts
   // COMPAT(workspaceButlerV1): added in v0.18.0, remove gate after 2027-06-01.
   workspaceButlerV1: z.boolean().optional(),
   ```

### 2.3 既有 Schema 向后兼容扩展清单（`packages/protocol/src/messages.ts`）

#### A. `WorkspaceTaskSummarySchema`（扩展触碰文件与并发冲突摘要）

```ts
export const WorkspaceTaskFileConflictPeerSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1),
  leadAgentId: z.string().min(1).optional(),
  leadTitle: z.string().min(1).optional(),
  status: z.string().min(1),
});
export type WorkspaceTaskFileConflictPeer = z.infer<typeof WorkspaceTaskFileConflictPeerSchema>;

export const WorkspaceTaskFileConflictSchema = z.object({
  path: z.string().min(1),
  peers: z.array(WorkspaceTaskFileConflictPeerSchema),
});
export type WorkspaceTaskFileConflict = z.infer<typeof WorkspaceTaskFileConflictSchema>;

// 在 WorkspaceTaskSummarySchema 既有字段末尾追加（全部 optional）：
  touchedFiles: z.array(z.string().min(1)).optional(),
  fileConflicts: z.array(WorkspaceTaskFileConflictSchema).optional(),
```

#### B. `TopicThreadEntrySchema`、`TopicAnchorSummarySchema` 与 `WorkspaceTopicListEntriesResponseSchema`（自包含首问与来源精细化）

```ts
export const TopicThreadEntryOriginSchema = z.enum([
  "topic_reply",
  "subagent_report",
  "decision_reply",
  "butler_dispatch",
]);
export type TopicThreadEntryOrigin = z.infer<typeof TopicThreadEntryOriginSchema>;

// 在 TopicThreadEntrySchema 既有字段末尾追加（保持 role 枚举原样不变！）：
  origin: TopicThreadEntryOriginSchema.optional(),
  reportStatus: AgentReportStatusSchema.optional(),
  durableItemRequestId: z.string().min(1).optional(),
  decision: WorkspaceDurableItemDecisionSchema.optional(),

export const TopicAnchorSummarySchema = z.object({
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
  rootPromptText: z.string(),
  title: z.string().optional(),
  leadAgentId: z.string().min(1).optional(),
  leadServerId: z.string().min(1).optional(),
  leadTitle: z.string().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type TopicAnchorSummary = z.infer<typeof TopicAnchorSummarySchema>;

// 在 WorkspaceTopicReplyRequestSchema 末尾追加可选首问快照（供旧话题首次追问时补齐自包含锚定记录）：
  rootPromptPreview: z.string().optional(),

// 在 WorkspaceTopicListEntriesResponseSchema.payload 末尾追加：
  anchors: z.array(TopicAnchorSummarySchema).optional(),

// 在 WorkspaceTopicThreadUpdatedMessageSchema.payload 末尾追加（保持既有 entry: TopicThreadEntrySchema 必填不变）：
  anchor: TopicAnchorSummarySchema.optional(),
```

> **向后兼容关键校核**：`04259015d` 中 `WorkspaceTopicThreadUpdatedMessageSchema.payload.entry` 为必填 `TopicThreadEntrySchema`。因此**严禁将 `entry` 改为 optional**！保持 `WorkspaceTopicThreadUpdatedMessageSchema.payload` 中 `entry: TopicThreadEntrySchema` 必填，同时追加 `anchor: TopicAnchorSummarySchema.optional()`；纯首问立项锚定更新走新增的 `workspace.topic.anchor.updated` 事件（仅向宣告 `CLIENT_CAPS.workspaceButlerV1` 的新客户端推送）。

#### C. `WorkspaceDurableItemBaseSchema`（补齐精确话题归属字段）

```ts
// 在 WorkspaceDurableItemBaseSchema（约 L3083）末尾追加全部 optional 字段：
  taskId: z.string().min(1).optional(),
  topicKey: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
```

### 2.4 新增点分 RPC 与主动推送事件 Schema（`packages/protocol/src/messages.ts`）

#### A. 卡底结构化阻塞决策与验收闭环 RPC（`workspace.topic.decide.*`）

```ts
export const TopicBlockingResolutionKindSchema = z.enum(["durable_item", "task_blocking_question"]);
export type TopicBlockingResolutionKind = z.infer<typeof TopicBlockingResolutionKindSchema>;

export const WorkspaceTopicDecideRequestSchema = z.object({
  type: z.literal("workspace.topic.decide.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
  clientMessageId: z.string().min(1),
  resolutionKind: TopicBlockingResolutionKindSchema,
  // resolutionKind === "durable_item" 时必填（服务端强校验）：
  durableItemRequestId: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  decision: WorkspaceDurableItemDecisionSchema.optional(),
  // 附加批复说明或针对 blockingQuestion 的直接拍板答复：
  note: z.string().optional(),
  // 默认 true（纯 acceptance + approve 且无 note 时默认设为 false，仅销账完结不额外唤醒 L1 空跑一轮）：
  dispatchFollowup: z.boolean().optional(),
});
export type WorkspaceTopicDecideRequest = z.infer<typeof WorkspaceTopicDecideRequestSchema>;

export const WorkspaceTopicDecideResponseSchema = z.object({
  type: z.literal("workspace.topic.decide.response"),
  payload: z.object({
    requestId: z.string(),
    workspaceId: z.string().min(1),
    topicKey: z.string().min(1),
    durableItem: WorkspaceDurableItemSchema.nullable(),
    task: WorkspaceTaskSummarySchema.nullable(),
    routedTo: z.enum(["lead", "main", "none"]),
    targetAgentId: z.string().min(1).nullable(),
    entry: TopicThreadEntrySchema.nullable(),
    error: z.string().nullable(),
    errorCode: z.string().optional(),
  }),
});
export type WorkspaceTopicDecideResponse = z.infer<typeof WorkspaceTopicDecideResponseSchema>;
```

#### B. 新增服务端主动推送事件（全部受 `CLIENT_CAPS.workspaceButlerV1` 能力位保护）

```ts
// 1) 首问/绑卡自包含话题锚定记录增量推送
export const WorkspaceTopicAnchorUpdatedMessageSchema = z.object({
  type: z.literal("workspace.topic.anchor.updated"),
  payload: z.object({
    workspaceId: z.string().min(1),
    mainAgentId: z.string().min(1),
    anchor: TopicAnchorSummarySchema,
  }),
});
export type WorkspaceTopicAnchorUpdatedMessage = z.infer<
  typeof WorkspaceTopicAnchorUpdatedMessageSchema
>;

// 2) 任务账本与并发文件冲突增量推送（替代前端盲轮询，实时点亮/消除冲突横条与阻塞状态）
export const WorkspaceTasksUpdatedMessageSchema = z.object({
  type: z.literal("workspace.tasks.updated"),
  payload: z.object({
    workspaceId: z.string().min(1),
    tasks: z.array(WorkspaceTaskSummarySchema),
  }),
});
export type WorkspaceTasksUpdatedMessage = z.infer<typeof WorkspaceTasksUpdatedMessageSchema>;

// 3) 持久化待决策/待验收项增量推送（消除 15s 轮询延迟，跨端与管家批复实时销账）
export const WorkspaceDurableItemUpdatedMessageSchema = z.object({
  type: z.literal("workspace.durable_item.updated"),
  payload: z.object({
    workspaceId: z.string().min(1),
    item: WorkspaceDurableItemSchema,
  }),
});
export type WorkspaceDurableItemUpdatedMessage = z.infer<
  typeof WorkspaceDurableItemUpdatedMessageSchema
>;
```

### 2.5 `packages/client` SDK 扩展契约（`packages/client/src/daemon-client.ts` & `src/index.ts`）

1. `WorkbenchFeature` 联合类型（L1212）新增 `| "workspaceButlerV1"`。
2. `DaemonClient` 新增关联请求方法：
   - `decideWorkspaceTopic(input: Omit<WorkspaceTopicDecideRequest, "type" | "requestId">): Promise<WorkspaceTopicDecideResponse["payload"]>`（单点校验 `this.requireWorkbenchFeature("workspaceButlerV1")`）。
   - `listWorkspaceTopicEntries` 返回类型自然透传新增的 `anchors?: TopicAnchorSummary[]`。
3. `DaemonClient` 新增事件订阅回调：
   - `onWorkspaceTopicAnchorUpdated(listener: (payload: WorkspaceTopicAnchorUpdatedMessage["payload"]) => void): () => void`
   - `onWorkspaceTasksUpdated(listener: (payload: WorkspaceTasksUpdatedMessage["payload"]) => void): () => void`
   - `onWorkspaceDurableItemUpdated(listener: (payload: WorkspaceDurableItemUpdatedMessage["payload"]) => void): () => void`
4. 在 `packages/protocol/src/index.ts` 与 `packages/client/src/index.ts` 导出全部新增 Schema 与推导类型（`z.infer<typeof ...>`，严禁手写平行 `interface`）。

---

## 3. 后端详细改造方案（波次 4B-后端 · `sol 助手` 独占 `packages/server/**`）

### 3.1 模块 W4-S1：单轨完结静默写台账与选择性唤醒主控（消除 L0 机械复读与手工记账）

#### 涉及文件

- `packages/server/src/server/agent/task-ledger/touched-files.ts`（新增：写工具路径提取、工作区相对路径归一化与跨任务写冲突纯函数）
- `packages/server/src/server/agent/task-ledger/report-sync.ts`（新增：子会话回报与卡底追问收尾自动同步 `TaskLedger` 策略）
- `packages/server/src/server/agent/task-ledger/index.ts`（扩展 `touchedFiles?: string[]` 存储与 `syncFromTurnOutcome` 原子更新方法）
- `packages/server/src/server/topic-threads/store.ts`（新增 `appendReportEntry`、`appendDecisionEntries` 与 `upsertAnchor`、`listWithAnchors`）
- `packages/server/src/server/websocket-server.ts`（改造 `dispatchFinishReport` [L3713] 接入 `shouldBypassMainControlWakeup` 判定与静默落卡闭环）
- `packages/server/src/server/topic-threads/reply-router.ts`（L248 收尾处扩展同步 `touchedFiles`、自动清理已答复的 `blockingQuestion` 并广播 `workspace.tasks.updated`）

#### 核心判定不变量：`shouldBypassMainControlWakeup`（6 条全满足才静默免唤醒，严防漏唤醒）

当子会话向父级投递汇报进入 `dispatchFinishReport` 时，仅在以下 **6 项条件同时为 `true`** 时走**协议层静默落卡（不向 L0 `agentMessages.enqueue` 发起大模型推理回合）**：

1. **父级身份**：`parentAgent` 是当前工作区未归档的专题主控（`isMainControlAgentLabels`），且本次为显式 `report_to_parent`（`explicit === true`）。
2. **回报状态为常规完成**：`report.parentReportStatus === "completed"`。凡是 `"blocked"`、`"errored"`、`"permission-required"`、异常 `"closed"` **一律禁止静默**，必须唤醒主控（或触发紧急状态）。
3. **单轨唯一直属负责人且无在途兄弟**：存在明确的 `taskId`，在 `TaskLedger` 中 `task.leadAgentId === record.childAgentId`，当前工作区同一 `taskId` 下**不存在任何其他处于 `initializing` / `running` 的同级子会话**（`!shouldHoldInbox(parentId, source)`），且 `parentInboxes.get(parentId)` 中**不存在**同一 `taskId` 的其他暂存汇报（若为多轨并行合流的最后一个子会话完结，必须走正常 `releaseInbox` 批量唤醒 L0 做跨轨综合验收！）。
4. **无紧急常驻穿透与显式呼叫标记**：发送者不带 `RESIDENT_INBOX_BYPASS_LABEL` 紧急直达标，且汇报正文不包含 `@主控` / `@main` 显式升级指令。
5. **验证未失败且无跨话题写文件碰撞**：任务 `closure?.verification?.state !== "failed"`，且合并本次 `touchedFiles` 后该任务与同工作区其他活跃任务 `fileConflicts.length === 0`（若发生跨话题并发改同一文件，唤醒 L0 管家做冲突统筹提示）。
6. **非跨工作区外部消息**：`source.kind !== "peer-workspace-message"`。

#### 静默落卡与非静默唤醒的双路径原子动作表

| 步骤                          | 路径 A：命中 `shouldBypassMainControlWakeup === true`（单轨常规完成）                                                                                                                                                                                                 | 路径 B：未命中（`blocked` / 多轨合流收尾 / 报错 / 有写冲突 / `@主控`）                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 自动写 `TaskLedger`**    | 原子更新 `status = "completed"`、`handoffSummary`（截取汇报前 600 字）、`latestReplyPreview`（前 240 字）、`blockingQuestion = undefined`、合并归一化 `touchedFiles`，广播 `workspace.tasks.updated`                                                                  | 若 `reportStatus === "blocked"`：原子更新 `status = "awaiting_decision"`、`blockingQuestion`（截取前 600 字）、合并 `touchedFiles`；若为多轨 `completed`：合并该子轨 `touchedFiles` 并保留待主控合流收口，广播 `workspace.tasks.updated` |
| **2. 话题卡呈现**             | 向 `TopicThreadStore` 追加一条幂等 `TopicThreadEntry`（`role: "agent_reply"`、`origin: "subagent_report"`、`reportStatus: "completed"`、`sourceMessageId: messageId`、`authorAgentId`、`authorTitle`、`text: report.summary`），广播 `workspace.topic.thread.updated` | 保持既有主控时间线 `<paseo-system kind="agent-message">` 投递，前端 `<TopicThreadCard>` 从主控流归卡展示（并通过 `sourceMessageId` 防重，绝不双份渲染）                                                                                  |
| **3. 未读与通知**             | 调用 `agentManager.markTeamConclusionUnread(parentId)` 点亮专题未读关注态（不启动模型进程），触发必要的离线完成推送                                                                                                                                                   | 按既有 `agentMessages.enqueue` 排队/合批唤醒 L0 主控回合                                                                                                                                                                                 |
| **4. 回执确认（防重启重投）** | 在 `parentReportReceipts.send` 内依次执行 `beforeProviderDispatch()` 与 `onProviderOutcome("settled")`，将持久化汇报回执标为已完成，服务端重启绝不二次重放                                                                                                            | 由既有 `sendPreparedPromptToAgent` 握手完成后确认回执                                                                                                                                                                                    |

### 3.2 模块 W4-S2：同工作区多话题并发改文件碰撞检测（`touched-files.ts`）

1. **只计真实写操作，严禁将只读查看误判为写冲突**：
   - 抽取 `extractModifiedPathsFromTimelineItems(items: readonly AgentTimelineItem[], workspaceCwd: string): string[]`（与 `workspace-agents-summary.ts` 共享同一写工具白名单：仅匹配 `status === "completed"` 的 `edit / write` 结构化详情及 `apply_patch / replace_file_content / str_replace_editor / write_to_file / multi_edit / codex_file_change / *_file` 写工具；`read_file / rg / glob / bash` 等一律忽略）。
   - 路径归一化规则：将绝对路径或相对路径统一解析后转为相对于 `workspaceCwd` 的正斜杠路径（如 `packages/app/src/panels/agent-panel.tsx`）；越出 `workspaceCwd` 外部（如 `/tmp/...`）或位于 `.git/` 下的路径丢弃；单任务最多保留最近 64 条去重路径。
2. **实时采集时机（低开销、零全盘扫描）**：
   - **时机 1（流式工具完成增量）**：在 `AgentManager` 处理子会话 `tool_call` 完成事件时，若该子会话（L1 或其下属 L2）归属某个活跃 `taskId`，通过 `extractModifiedPathsFromToolCall` 提取路径并调用 `taskLedger.addTouchedFiles(workspaceId, taskId, paths)`（内存去重，仅当集合发生新增时才落盘并触发 `onTasksChanged(workspaceId)` 节流广播，250ms 合并窗口）。
   - **时机 2（回合收尾兜底）**：在 `report_to_parent` 与 `reply-router` 直连回合完成时，读取本轮时间线补齐遗漏路径。
3. **交集碰撞纯函数 `computeWorkspaceTaskFileConflicts(tasks: readonly WorkspaceTask[])`**：
   - 仅在**非终态任务**（`status` 不属于 `"completed" | "deferred" | "canceled"`）之间计算交集——已完结归档的历史任务不再与新任务产生虚假冲突告警。
   - 建立 `Map<normalizedPath, WorkspaceTask[]>`，凡 `owners.length >= 2` 的路径，为每个涉及任务的 `WorkspaceTaskSummary.fileConflicts` 生成 `{ path, peers: owners.filter(peer => peer.taskId !== self.taskId).map(...) }`。
   - `task-ledger-rpc.ts` 的 `taskSummary()` 与 `workspace.tasks.updated` 广播统一注入计算后的 `touchedFiles` 与 `fileConflicts`。

### 3.3 模块 W4-S3：向 L0 主控开放全局管家视野与受控批复工具（`paseo-tools.ts` + `hierarchy-policy.ts`）

#### 新增主控专属 MCP 工具 1：`get_workspace_situation`（单次调用读取全量结构化真相）

- **注册范围**：加入 `hierarchy-policy.ts` 的 `MAIN_CONTROL_TOOLS`（仅 `scope === "agent"` 且调用者为工作区主控时暴露；允许在只读上下文调用，严禁跨未授权工作区读取）。
- **输入 Schema（`getWorkspaceSituationInputSchema`）**：
  ```ts
  z.strictObject({
    workspaceId: z.string().trim().min(1).optional(),
    includeCompletedTasks: z.boolean().optional().default(false),
    completedLimit: z.number().int().positive().max(20).optional().default(5),
  });
  ```
- **聚合数据源与输出结构（单次并行内存/本地 JSON 读取，零子会话唤醒，`< 32 KB` 有界裁剪）**：
  - 并行读取 `WorkspaceTaskLedgerStore.list`、`DurableItemStore.list(statusFilter: "pending")`、`WorkspaceTodoStore.list`、`TopicThreadStore.listWithAnchors`、`TopicReadStateStore.getSnapshot` 及活跃子会话运行态：
    1. `counts`：`{ activeTasks, awaitingDecisionTasks, verifyingTasks, completedTasks, pendingDurableItems, pendingTodos, overdueTodos, unreadTopics, conflictingTaskCount }`。
    2. `pendingHumanActions`（按紧急度排序的统一待拍板/待办归口视图）：
       - `durableItems`：所有 `status === "pending"` 的 `decision / acceptance / authorization` 项（含 `requestId`、`kind`、`title`、`summary`、`taskId`、`topicKey`、`sourceAgentId`、`evidencePaths`、`revision`）；
       - `blockingQuestions`：所有 `status === "awaiting_decision"` 或带非空 `blockingQuestion` 的任务（含 `taskId`、`topicKey`、`title`、`leadAgentId`、`leadTitle`、`blockingQuestion`）；
       - `todos`：所有 `status === "pending"` 的人工/转待办清单（标注 `isOverdue`、`dueAt`、`completedChecklistCount / totalChecklistCount`、`source?.topicKey`、`todoId`、`revision`）。
    3. `fileConflicts`：工作区级汇总的并发写文件碰撞组 `Array<{ path: string; tasks: Array<{ taskId: string; title: string; leadAgentId?: string; status: string }> }>`。
    4. `topics`：合并了 `TaskLedger` + `TopicAnchorSummary` + 未读标记 `hasUnread` + `latestReplyPreview` + `touchedFiles` + `participantReuse` 的紧凑专题任务列表。

#### 新增主控专属 MCP 工具 2：`dispatch_topic_decision`（管家集中批复精准下发并镜像回原话题卡）

- **注册范围**：加入 `MAIN_CONTROL_TOOLS`。
- **三大硬安全边界（MUST）**：
  1. **严禁跨工作区对等消息越权触发**：若 `getActivePeerTurnContext(callerAgentId)` 非空，直接抛 `PaseoToolInputError("Cross-workspace peer messages are read-only...")`。
  2. **核验人类直接授权回合（防子会话间接诱导自批）**：当参数携带 `durableItemRequestId` 试图销账 `DurableItem` 时，校验主控当前活跃回合必须由真实人类输入触发（`agentManager.isActiveTurnHumanInitiated(callerAgentId) === true`），否则拒绝自动销账；且**绝对禁止**通过本工具审批 `kind === "authorization"` 类系统权限项（仅允许 `"decision" | "acceptance"`）。
  3. **复用统一 `decideTopicAction` 服务**：与前端卡底拍板（模块 W4-S4）调用**完全相同**的服务端领域函数，一步完成：`DurableItemStore.decide`（若指定）→ `TaskLedger` 清理 `blockingQuestion` 更新状态 → 向 `TopicThreadStore` 写入 `origin: "butler_dispatch"` 记录并广播 `workspace.topic.thread.updated` → 默认经 `topicReplyRouter` 直连唤醒该话题 `leadAgentId` 执行后续动作（L1 的新回复完成后同样自动镜像回原话题卡！）。

### 3.4 模块 W4-S4：双通道阻塞决策统一领域服务（`topic-threads/decide.ts`）

新建 `packages/server/src/server/topic-threads/decide.ts`，同时服务于 WebSocket `workspace.topic.decide.request`（通道 A：前端卡底单点拍板）与主控 MCP `dispatch_topic_decision`（通道 B：管家集中批复下发）：

1. **输入校验与幂等防重**：
   - 校验 `mainAgentId` 为该 `workspaceId` 的有效主控；以 `(mainAgentId, clientMessageId)` 在 `TopicThreadStore` 中做幂等去重。
2. **分支 1：`resolutionKind === "durable_item"`**：
   - 调用 `durableItems.decide({ workspaceId, durableItemRequestId, expectedRevision, decision, note, serverId, principalId })`（复用既有证据指纹校验——若代码已被篡改导致 `DurableItemEvidenceError`，原样返回 `errorCode: "durable_item_evidence_stale"`，前端锁定刷新，绝不带病放行！）。
   - 成功后立即向声明 `CLIENT_CAPS.workspaceButlerV1` 的连接广播 `workspace.durable_item.updated`（使全局左栏 `待我处理`、侧栏与话题卡瞬间同步销账）。
   - 推导默认 `shouldDispatchFollowup`：
     - 若调用方显式传入 `dispatchFollowup: boolean`，以传入值为准；
     - 若未传：当 `item.kind === "acceptance" && decision === "approve" && !note?.trim()` 时，默认 `shouldDispatchFollowup = false`（纯验收通过直接将关联 `TaskLedger` 置为 `"completed"` 并写入一条 `role: "system_note", origin: "decision_reply"` 验收完结记录，免除唤醒 L1 说一句“谢谢验收”的空跑浪费）；其余情况（`"decision"` 拍板、`"reject"`、`"request_changes"` 或附有修改意见 `note`）默认 `shouldDispatchFollowup = true`，直连唤醒原 L1 负责人继续推进！
3. **分支 2：`resolutionKind === "task_blocking_question"`**：
   - 要求 `note` 非空（即用户选择的选项文本或输入的批复内容）。
   - 原子更新 `TaskLedger`：清除 `blockingQuestion = undefined`，若原 `status === "awaiting_decision"` 则推进为 `"in_progress"`，广播 `workspace.tasks.updated`。
   - 调用 `topicReplyRouter.reply`（携带 `origin: "decision_reply"` 与 `<paseo-topic-decision task-id="...">用户已针对阻塞问题拍板：...</paseo-topic-decision>`），优先直连活跃/可唤醒的同工作区 `leadAgentId`；若原负责人已归档或跨主机不可达，按 `reply-router` 既有五路规则平滑回退投递给 `mainAgentId`，绝不报错中断。

### 3.5 模块 W4-S5：`TopicThreadStore` 自包含首问锚定与 `hierarchy-policy.ts` 提示词瘦身

1. **`TopicThreadStore` v2 向后兼容落盘结构（`packages/server/src/server/topic-threads/store.ts`）**：
   - 磁盘读取同时兼容旧版顶层数组 `StoredEntry[]` 与新版对象 `{ version: 2, anchors: TopicAnchorSummary[], entries: StoredEntry[] }`：
     ```ts
     const v2FileSchema = z.object({
       version: z.literal(2),
       anchors: z.array(TopicAnchorSummarySchema),
       entries: z.array(storedEntrySchema),
     });
     ```
   - 保留上限：`anchors` 按 `updatedAt` 保留最近 500 个话题（与 `TopicReadStateStore` 500 上限对齐）。
   - **三处自动锚定写入点**：
     1. **人类向专题主控提交首问时**（`session.ts` 处理 `send_agent_message_request` 且目标为 `isTopicWorkspaceMain`）：立即调用 `topicThreadStore.upsertAnchor({ workspaceId, mainAgentId, topicKey: "msg:" + messageId, rootMessageId: messageId, rootPromptText: text })` 并广播 `workspace.topic.anchor.updated`；
     2. **主控执行 `taskBinding` 绑定任务与负责人时**（`paseo-tools.ts` `prepareTaskBinding`）：将对应 `rootMessageId` 的锚定记录升级/合并为 `topicKey: "task:" + taskId`，补齐 `taskId`、`title`、`leadAgentId`、`leadTitle`，广播 `workspace.topic.anchor.updated`；
     3. **`topicReplyRouter.reply` / `decideTopicAction` 处理历史存量话题时**：若该 `topicKey` 尚无 `anchor`，用 `request.rootPromptPreview ?? task?.title` 自动补齐。
2. **`hierarchy-policy.ts` & `orchestration-playbooks.ts` 主控提示词升级**：
   - `MAIN_CONTROL_TOOLS` 更新为 16 个工具（新增 `"get_workspace_situation"`、`"dispatch_topic_decision"`）。
   - 重写 `buildMainControlInstructions` 与 `buildMainControlPlaybookGuidance` 中的态势盘点和回报规则：
     - 明确告知主控：**系统已自动处理单轨完结落卡、任务台账自动同步、话题内日常追问直连、已读水线与并发写文件检测**；无需为常规单点进展手工调用 `upsert_workspace_task` 或复述子会话报告。
     - 当用户询问整体进度、完成情况、冲突风险或有哪些事项待确认/待决策时：**优先单次调用 `get_workspace_situation`** 获取全工作区任务、阻塞提问、待验收项、待办截止清单与写文件冲突，按因果依赖归并排序输出精炼简报，严禁翻猜旧聊天记录或派生子会话去读原始日志。
     - 当用户在主控对话中集中给出多项阻塞批复或验收意见时：逐项调用 `dispatch_topic_decision` 将批复直接下发对应话题负责人并镜像回原话题卡。
3. **权限映射登记（`packages/server/src/server/authorization/operation-permissions.ts`）**：
   - `INBOUND_PERMISSION` 新增：`"workspace.topic.decide.request": "workspace.write"`。
   - `OUTBOUND_PERMISSION` 新增：
     - `"workspace.topic.decide.response": "workspace.write"`
     - `"workspace.topic.anchor.updated": "workspace.read"`
     - `"workspace.tasks.updated": "workspace.read"`
     - `"workspace.durable_item.updated": "workspace.read"`

### 3.6 `sol 助手` 后端内部可并行子轨切分

- **轨 W4-B2（台账自动同步、并发文件碰撞与自包含话题存储）**：
  - 独占 `packages/server/src/server/agent/task-ledger/*`、`packages/server/src/server/task-ledger-rpc.ts`、`packages/server/src/server/topic-threads/store.ts`、`packages/server/src/server/topic-threads/decide.ts`、`packages/server/src/server/topic-threads/reply-router.ts`。
- **轨 W4-B3（管家全局态势工具、批复下发工具与主控提示词瘦身）**：
  - 独占 `packages/server/src/server/agent/workspace-situation.ts`（新增纯聚合模块）、`packages/server/src/server/durable-items/{store,agent-request,requests}.ts`、`packages/server/src/server/agent/hierarchy-policy.ts`、`packages/server/src/server/agent/orchestration-playbooks.ts`、`packages/server/src/server/agent/tools/paseo-tools.ts`。
- **单点收口接线（由 `sol 助手` 自身顺序收口，零并发写冲突）**：
  - `packages/server/src/server/authorization/operation-permissions.ts`、`packages/server/src/server/session.ts`、`packages/server/src/server/websocket-server.ts`。

---

## 4. 前端详细改造方案（波次 4B-前端 · `neon 助手` 独占 `packages/app/**`）

### 4.1 强制前端工程红线（MUST — 复核逐条检查）

1. **严禁触碰保护文件**：**绝对禁止读取覆盖、格式化或修改 `packages/app/src/stores/workspace-layout-storage.ts`**（当前存在未提交用户改动）。所有新增话题拍板草稿或折叠态统一存入 `packages/app/src/stores/topic-stream-view-store.ts`。
2. **严禁新增 `useUnistyles()` 调用**：严格遵守 [docs/unistyles.md](../unistyles.md)，全部样式走 `StyleSheet.create((theme) => ...)`，图标着色走模块顶层 `withUnistyles(Icon, mapping)`，禁止在模块顶层读取固化 `styles.xxx` 数组，滚动容器背景放在外层普通 `<View>` 上。
3. **严守悬停规范**：严格遵守 [docs/hover.md](../hover.md)，任何内部含多个按钮/`Pressable` 的交互区（冲突跳转条、拍板选项胶囊组）若需悬停态，必须使用外层 `<HoverEnvelope>`（纯 `<View onPointerEnter/Leave>`）包裹、内层独立 `<PressHighlight>` / `<Button>` 响应点击，固定 `minHeight` 不因悬停改变几何尺寸，触控兜底统一写 `isHovered || isNative || isCompact`。
4. **严守列表防跳动与保留面板契约**：卡片内展开冲突文件清单或证据详情必须包裹 `const hold = useDisclosureHold()`（[docs/agent-stream-disclosure.md](../agent-stream-disclosure.md)）；任何订阅或定时刷新必须受 `useRetainedPanelActive()` 约束（[docs/coding-standards.md](../coding-standards.md#retained-panel-measurements)）。

### 4.2 核心模块与组件设计

#### 模块 W4-F1：自包含锚定投影、防重归卡修复与实时推送缓存层

- **涉及文件**：
  - `packages/app/src/topic-threads/queries.ts`（扩展消费 `listWorkspaceTopicEntries` 返回的 `anchors`，订阅 `onWorkspaceTopicAnchorUpdated` 与 `onWorkspaceTopicThreadUpdated` 实时更新缓存；新增 `decideWorkspaceTopic` 乐观/权威缓存更新封装）
  - `packages/app/src/durable-items/queries.ts`（订阅 `onWorkspaceDurableItemUpdated` 实时更新 `durableItemsQueryKey` 缓存；当宿主宣告 `features.workspaceButlerV1` 时关闭 15s 轮询或拉长兜底间隔，实现毫秒级跨端销账）
  - `packages/app/src/composer/workspace-task-ledger/` 或新建 `packages/app/src/workspace-tasks/queries.ts`（订阅 `onWorkspaceTasksUpdated` 实时合并 `WorkspaceTaskSummary[]` 缓存，使卡头冲突横条、阻塞问题与验证状态零延迟刷新）
  - `packages/app/src/agent-stream/topic-card/model.ts`：
    1. **`TopicAnchorSummary` 自包含建卡**：`ProjectTopicUnitsInput` 新增 `topicAnchors?: readonly TopicAnchorSummary[]`。在遍历时间线前后，对所有主控当前分页窗口未覆盖但存在于 `topicAnchors` 的话题，直接由 `anchor` 构造完整 `MutableTopicUnit`（`rootPrompt.text = anchor.rootPromptText`，保留 `taskId`、`leadAgentId`、`leadTitle`），彻底消除主控 `reset_agent_session` 或长历史分页导致的丢卡与 `unmatchedExplicitRefs` 孤儿跟帖！
    2. **静默落卡子会话汇报精准渲染与防重**：识别 `entry.origin === "subagent_report"` 的 `TopicThreadEntry`，投影为子会话汇报样式（携带 `entry.reportStatus` 徽标与右侧分屏跳转）；若主控时间线内同时存在相同 `sourceMessageId` 的 `<paseo-system kind="agent-message">` 项（如多轨合流路径），按 `sourceMessageId` 自动去重，绝不双份展示。
    3. **修复 `DurableItem` 归卡匹配顺序缺陷（修复 `model.ts:772`）**：优先按 `durable.taskId` / `durable.topicKey` / `durable.rootMessageId` 精确归入对应 `TopicUnit`；无显式标记的旧数据改为 `state.topics.findLast((unit) => unitHasParticipant(unit, durable.sourceAgentId))` 归入该专员最近活跃的话题卡。
    4. **导出卡片新增派生字段**：`TopicUnit` 新增 `fileConflicts: WorkspaceTaskFileConflict[]` 与 `activeBlockingPrompt: { kind: "durable_item"; item: WorkspaceDurableItem } | { kind: "task_blocking_question"; taskId: string; question: string; options: string[] } | null`（从阻塞提问文本中用纯函数 `extractQuickReplyOptions(question)` 提取最多 4 个编号/项目符号短选项供一键点选）。

#### 模块 W4-F2：卡头并发写冲突预警横条 + 卡底结构化阻塞拍板槽

- **涉及文件**：
  - `packages/app/src/agent-stream/topic-card/topic-conflict-banner.tsx`（新增：并发改文件预警条）
  - `packages/app/src/agent-stream/topic-card/topic-decision-slot.tsx`（新增：卡底结构化阻塞拍板与证据验收槽）
  - `packages/app/src/agent-stream/topic-card/topic-thread-card.tsx` & `topic-stream-list.tsx`（挂载冲突横条、拍板槽与跨卡滚动定位回调 `onJumpToPeerTopic(peerTaskId)`）
  - `packages/app/src/stores/topic-stream-view-store.ts`（新增按 `agentKey + topicKey` 索引的拍板草稿 `decisionDraftByTopicKey` 与冲突文件折叠态）
  - `packages/app/src/i18n/domains/topic-workbench.ts`（补齐中英双语文案）
- **`<TopicConflictBanner>` 交互细节**：
  - 当 `topic.fileConflicts.length > 0` 时，渲染在 `<TopicCardHeader>` 正下方、`railBody` 顶部（琥珀色细描边警示条 `borderColor: theme.colors.statusWarning`）。
  - 首行紧凑展示：`⚠️ 与「<关联话题标题>」并发修改 <N> 个相同文件` + 可点击跳转胶囊 `[定位冲突话题]`（调用 `topic-stream-list` 平滑滚至对应 `task:${peerTaskId}` 卡片并闪烁高亮）+ 展开/收起文件列表按钮（包裹 `useDisclosureHold()`）。
- **`<TopicDecisionSlot>` 交互细节（通道 A 原位闭环）**：
  - 渲染在 `railBody` 底部、`linkedTodos` 下方、`<TopicInlineComposer>` 正上方（当存在待处理 `pending` `DurableItem` 或非空 `task.blockingQuestion` 时出现）。
  - **形态 1（`WorkspaceDurableItem` 待决策 / 待验收）**：
    - 展示标题、摘要及可展开的证据路径胶囊（桌面端用 `useDisclosureHold` 内联展开证据代码差异，紧凑端复用 `card.tsx` 推入 `WorkspaceSheetPage` 查看证据详情）；
    - 提供一行单行可选批复备注框 + 明确三态操作按钮：`[✓ 验收通过 / 批准]`、`[↺ 要求修改]`、`[✕ 驳回]`；点击后调用 `decideWorkspaceTopic({ resolutionKind: "durable_item", ... })`，按钮显示 `loading` 态，若返回 `durable_item_evidence_stale` 则原位提示“关联代码已变更，请刷新核对后再拍板”。
  - **形态 2（`task.blockingQuestion` 阻塞提问）**：
    - 展示琥珀色标签 `待你拍板` 与 `blockingQuestion` 正文；
    - 若解析出快捷选项（如 `方案 A`、`方案 B`），渲染为可一键点击填入/提交的快捷胶囊，下方附带紧凑批复输入框与 `[拍板并继续执行]` 按钮（紧凑端 `< 600pt` 点击输入时复用底部主 `Composer` 挂载 `正在批复阻塞项：…` 上下文条，彻底规避滚动列表内软键盘遮挡！）。

### 4.3 `neon 助手` 前端内部可并行子轨切分

- **轨 W4-F1（数据投影、自包含锚定、实时事件订阅与 Store 层）**：
  - 独占 `packages/app/src/agent-stream/topic-card/model.ts`、`packages/app/src/agent-stream/topic-card/model.test.ts`、`packages/app/src/stores/topic-stream-view-store.ts`、`packages/app/src/topic-threads/queries.ts`、`packages/app/src/durable-items/queries.ts`、`packages/app/src/workspace-tasks/queries.ts`（或既有任务查询文件）。
- **轨 W4-F2（卡头冲突预警横条、卡底结构化拍板槽与双语文案）**：
  - 独占 `packages/app/src/agent-stream/topic-card/topic-conflict-banner.tsx`、`packages/app/src/agent-stream/topic-card/topic-decision-slot.tsx`、`packages/app/src/agent-stream/topic-card/topic-thread-card.tsx`、`packages/app/src/agent-stream/topic-card/topic-stream-list.tsx`、`packages/app/src/panels/agent-panel.tsx`、`packages/app/src/i18n/domains/topic-workbench.ts` 及对应组件单测/浏览器测试。

---

## 5. 文件所有权互斥矩阵与波次交接门禁

### 5.1 四阶段流水线编排图

```mermaid
flowchart LR
  W4A["波次 4A（前置串行 · 约 15 分钟）<br/>sol 助手<br/>落地 packages/protocol + packages/client<br/>门禁：npm run build:client && ws-outbound.test.ts 绿灯"]
  W4BB["波次 4B-后端（并行）<br/>sol 助手（轨 W4-B2 + 轨 W4-B3）<br/>落地 packages/server 全量改造与单测/e2e"]
  W4BF["波次 4B-前端（并行）<br/>neon 助手（轨 W4-F1 + 轨 W4-F2）<br/>消费最新 client/protocol 类型<br/>落地 packages/app 全量组件与单测"]
  W4C["波次 4C（全栈合流与独立验证）<br/>sol 助手<br/>build:server + typecheck + lint + format:check<br/>跨包联调与保护文件核验"]
  W4D["波次 4D（统一收敛式大 CR）<br/>合并检视 Wave 1–3（04259015d）+ Wave 4 全量变更"]

  W4A --> W4BB
  W4A --> W4BF
  W4BB --> W4C
  W4BF --> W4C
  W4C --> W4D
```

### 5.2 跨团队文件所有权严格互斥表

| 责任方                                   | 独占可写目录 / 文件范围                                                                 | 严禁触碰红线                                                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **`sol 助手`（波次 4A + 4B-后端 + 4C）** | `packages/protocol/**`<br>`packages/client/**`<br>`packages/server/**`                  | 波次 4A/4B 期间严禁修改 `packages/app/**`；全流程严禁触碰 `packages/app/src/stores/workspace-layout-storage.ts`                          |
| **`neon 助手`（波次 4B-前端）**          | `packages/app/**`（**严格排除** `packages/app/src/stores/workspace-layout-storage.ts`） | 严禁触碰 `packages/protocol/**`、`packages/client/**`、`packages/server/**` 及 **`packages/app/src/stores/workspace-layout-storage.ts`** |

### 5.3 波次交接硬门禁

1. **波次 4A → 波次 4B 放行门禁**：
   - `npm run build:client` 退出码为 `0`；
   - `npx vitest run packages/protocol/tests/validation/ws-outbound.test.ts packages/protocol/src/messages.wire-compat.test.ts packages/client/src/daemon-client.test.ts --bail=1` 全部通过（确保 `zod-aot` 编译生成成功、每个出站消息校验函数体积 `< 1 MB`、旧客户端消息解析 100% 兼容）。
2. **波次 4B → 波次 4C 交接门禁**：
   - `sol 助手` 与 `neon 助手` 各自新增/修改文件的定向 Vitest 用例全部绿灯；
   - `git diff -- packages/app/src/stores/workspace-layout-storage.ts` 与任务启动前基线逐字节一致。
3. **波次 4C → 波次 4D 准入门禁**：
   - `npm run build:server && npm run typecheck && npm run lint && npm run format:check` 全部零错误通过。

---

## 6. 核心边界场景与默认工程决策表（执行阶段直接按表落地）

| 编号    | 核心边界场景                                                                                       | 明确默认工程决策                                                                                                                                                                                                                                                                                                        |
| ------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **E1**  | **新 App 连接未升级波次 4 的旧宿主（无 `features.workspaceButlerV1`）**                            | 严格遵循 [protocol-compatibility.md](../protocol-compatibility.md) 单点特性门控：既有话题卡、待办、已读水线与 `DurableItemCard` 原样工作；卡底新增的阻塞提问一键直连拍板入口检测无 `workspaceButlerV1` 时显示清晰宿主升级提示（或对纯 `DurableItem` 直接调用既有 `decideWorkspaceDurableItem`），绝不拼凑多路轮询模拟。 |
| **E2**  | **波次 1–3 旧客户端（`04259015d`）连接波次 4 新宿主**                                              | 单轨静默落卡写入的 `TopicThreadEntry` 保持 `role: "agent_reply"`，旧客户端无需识别可选 `origin` 字段即可在对应话题卡内正常看到子会话完结汇报与未读提醒；新增的 3 个主动推送事件因受 `CLIENT_CAPS.workspaceButlerV1` 门控，绝不向旧客户端下发未知 `type`。                                                               |
| **E3**  | **多轨并行拆分子任务（同一 `taskId` 下有 2–3 个 L1，或 L1 刚回报完紧接着报错）**                   | `shouldBypassMainControlWakeup` 第 3 条强校验 `!shouldHoldInbox` 且 `parentInboxes` 无同任务暂存项且 `task.leadAgentId === childAgentId`：前序兄弟回报照常入 `parentInboxes` 合批暂存，**最后一个兄弟完成时必然释放全量合批唤醒 L0 主控合成全局结论**，绝不漏唤醒。                                                     |
| **E4**  | **只读代码审查（如 `readonly_cr`）与编码任务同时查看同一文件**                                     | `extractModifiedPathsFromToolCall` 严格限定为 `completed` 状态的**文件写入/编辑类工具**；`read_file`、`grep`、`rg`、`git diff` 等只读检查绝对不计入 `touchedFiles`，实现并发写冲突零误报。                                                                                                                              |
| **E5**  | **其中一个冲突话题已完结（`completed` / `canceled`）后是否继续报冲突**                             | `computeWorkspaceTaskFileConflicts` 仅在非终态活跃任务之间计算交集；一旦某一侧任务进入 `completed / canceled / deferred`，双方的实时并发写冲突横条自动解除，避免历史陈旧告警常驻干扰。                                                                                                                                  |
| **E6**  | **用户在卡底点击拍板时，原 L1 负责人已被归档或位于远端主机**                                       | `decideTopicAction` 先原子完成 `DurableItem` 销账与 `TaskLedger` 解阻塞落盘，随后交由 `topicReplyRouter` 选路：检测到 `lead_archived` 或 `remote_lead` 时自动携带 `<paseo-topic-context>` + 拍板结论平滑回退投递给 `mainAgentId`，由主控接手或续派新负责人，用户侧零报错。                                              |
| **E7**  | **纯验收项（`kind === "acceptance"`）点击「验收通过」且未填附加修改意见**                          | 默认 `dispatchFollowup = false`：直接完成证据指纹核验、`DurableItem` 置为 `decided(approve)`、`TaskLedger` 置为 `completed` 并在卡内追加一条验收完结系统记录，**不再无谓唤醒 L1 空跑一轮致谢**；若填了批复备注或点了 `request_changes / reject`，则自动唤醒 L1 按批复返工。                                             |
| **E8**  | **跨工作区对等消息（`peer-workspace-message`）或子会话汇报回合试图调用 `dispatch_topic_decision`** | 服务端工具入口强校验 `!getActivePeerTurnContext(callerAgentId)`；且当涉及 `DurableItem` 审批销账时强校验 `isActiveTurnHumanInitiated(callerAgentId) === true`，严防外部工作区或下属子会话越权代人拍板。                                                                                                                 |
| **E9**  | **用户对长寿主控执行 `reset_agent_session` 清空上下文后查看历史话题卡**                            | 因 `TopicThreadStore` v2 已按工作区持久化 `anchors: TopicAnchorSummary[]`（含 `rootPromptText`、`taskId`、`leadAgentId`），主控会话重置后前端 `projectTopicUnits` 仍从 `anchors + entries + tasks` 完整还原全部历史话题卡，零丢失、零白屏。                                                                             |
| **E10** | **服务端重启或网络断线重连期间的重复拍板 / 重复静默回报**                                          | 静默回报在 `parentReportReceipts` 持久化回执保护下只写一次 `TopicThreadEntry`（按 `sourceMessageId = messageId` 幂等）；卡底拍板按 `(mainAgentId, clientMessageId)` 幂等并带 `expectedRevision` 乐观锁，重连重发绝不产生双份跟帖或二次触发执行。                                                                        |

---

## 7. 分轨验证与端到端验收矩阵

严格遵守仓库测试红线：**严禁在本地运行全量 `npm test`**；所有 Vitest 命令均限定具体测试文件并附带 `--bail=1`。

### 7.1 波次 4A 协议与客户端定向验证（`sol 助手`）

```bash
npm run build:client && \
npx vitest run \
  packages/protocol/tests/validation/ws-outbound.test.ts \
  packages/protocol/src/messages.test.ts \
  packages/protocol/src/messages.wire-compat.test.ts \
  packages/client/src/daemon-client.test.ts \
  --bail=1
```

- **必测断言**：① 所有新增消息编译后单校验函数 `< 1 MB`；② `04259015d` 形态报文与波次 4 扩展报文双向解析通过；③ `decideWorkspaceTopic` 与 3 个新增事件订阅分发及 `workspaceButlerV1` 门控单测通过。

### 7.2 波次 4B-后端定向验证（`sol 助手`）

```bash
npx vitest run \
  packages/server/src/server/authorization/index.test.ts \
  packages/server/src/server/agent/task-ledger/index.test.ts \
  packages/server/src/server/agent/task-ledger/touched-files.test.ts \
  packages/server/src/server/topic-threads/store.test.ts \
  packages/server/src/server/topic-threads/decide.test.ts \
  packages/server/src/server/topic-threads/reply-router.test.ts \
  packages/server/src/server/agent/hierarchy-policy.test.ts \
  packages/server/src/server/agent/workspace-situation.test.ts \
  packages/server/src/server/websocket-server.subagent-inbox.e2e.test.ts \
  packages/server/src/server/websocket-server.topic.test.ts \
  --bail=1
```

- **核心必测场景**：
  1. `operation-permissions.ts` 全量入站/出站消息权限穷举校验通过。
  2. **单轨完结静默短路 vs 必唤醒边界**：单负责人 `completed` 零唤醒 L0 且自动回写 `TaskLedger` + `TopicThreadStore` + 点亮未读；`blocked`、报错、同 `taskId` 双子轨合流最后一轨完结、以及存在跨任务写冲突时**100% 唤醒 L0**。
  3. **并发写冲突检测**：两个 `in_progress` 任务修改同一相对路径触发 `fileConflicts`；只读工具调用（`read_file`）零误报；任一任务变为 `completed` 后冲突自动解除。
  4. **管家新工具与安全护栏**：`get_workspace_situation` 一次返回任务、阻塞提问、`DurableItem`、超期 `Todo` 与写冲突；`dispatch_topic_decision` 在人类回合下成功销账并经 `reply-router` 直连 L1 镜像回原卡，在 `peer-workspace-message` 回合或针对 `authorization` 类型时严格拒绝。
  5. **`TopicThreadStore` v2 兼容**：无损读取 `04259015d` 纯数组旧文件，写入后升级为 `{ version: 2, anchors, entries }`。

### 7.3 波次 4B-前端定向验证（`neon 助手`）

```bash
npx vitest run \
  packages/app/src/agent-stream/topic-card/model.test.ts \
  packages/app/src/agent-stream/topic-card/topic-thread-card.test.tsx \
  packages/app/src/agent-stream/topic-card/topic-thread-card.browser.test.tsx \
  packages/app/src/agent-stream/topic-card/topic-stream-list.test.tsx \
  packages/app/src/durable-items/model.test.ts \
  --bail=1
```

- **核心必测场景**：
  1. 主控时间线为空（模拟 `reset_agent_session`）时，仅凭 `topicAnchors + threadEntries + tasks` 完整渲染历史 `<TopicThreadCard>`。
  2. 常驻专员跨多话题产出 `DurableItem` 时，精确命中对应 `taskId` / 最新话题卡（修复 `find` 首卡误挂缺陷）。
  3. `<TopicConflictBanner>` 在存在 `fileConflicts` 时展示冲突文件数并支持点击跳转关联话题卡、展开文件列表触发 `useDisclosureHold`。
  4. `<TopicDecisionSlot>` 同时覆盖 `DurableItem`（批准/修改/驳回 + 证据过期锁定提示）与 `blockingQuestion`（快捷选项胶囊点选 + 批复续跑）。

### 7.4 波次 4C 全栈合流门禁（收口必跑）

```bash
npm run build:server && \
npm run typecheck && \
npm run lint && \
npm run format:check && \
git status --short packages/app/src/stores/workspace-layout-storage.ts
```

---

## 8. 待用户确认阻塞项评估（零前置阻塞，可直接分派并行实施）

经逐项核验产品语义、权限红线与 `04259015d` 代码契约，**波次 4 不存在任何阻碍立即分派 `sol 助手` 与 `neon 助手` 开工的前置阻塞项**。以下三项边界已按安全与效率最优原则固化为默认工程实现（随波次 4D 统一验收即可）：

1. **高危权限底线不妥协**：工具级系统权限审批（`agent_permission_response` 与 `DurableItem.kind === "authorization"`）始终只能由人类在界面显式点击放行，L0 管家 `dispatch_topic_decision` 仅允许在人类直接对话回合内代为下发业务分岔决策（`decision`）、交付物验收（`acceptance`）与任务阻塞答复（`blockingQuestion`）。
2. **纯验收通过免空跑**：当用户在卡底或通过管家对 `acceptance` 交付物给出无附加修改意见的 `approve` 时，系统默认直接销账完结话题，不再额外唤醒 L1 跑一轮无实质产出的寒暄回复。
3. **单任务触碰文件保留上限设为 `64` 条、话题自包含锚定保留上限设为每工作区 `500` 条**：兼顾大中型重构覆盖度与本地 JSON 原子读写性能。
