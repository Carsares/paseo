# Paseo 主控飞书式一体话题卡、跨端已读水线与待办截止通知全栈改造工程技术方案

- **关联视觉与状态基准**：[main-control-topic-and-stream-redesign-plan.md](./main-control-topic-and-stream-redesign-plan.md) 及 `docs/todo/main-control-chat-redesign-assets/01..12.png`（12 张定稿图谱）。
- **代码基线**：`main` 分支提交 `1717ef607`。
- **执行团队切分**：
  - **后端总责（`sol 助手`）**：独占 `packages/protocol`、`packages/client`、`packages/server`。
  - **前端总责（`neon 助手`）**：独占 `packages/app`（桌面通知透传复用既有 `packages/app/src/utils/os-notifications.ts`，无需改动 `packages/desktop` 主进程源码；若需扩展通知点击路由，仅在 `packages/app/src/notification-open/` 内完成）。
- **红线保护文件（MUST）**：当前工作区 `packages/app/src/stores/workspace-layout-storage.ts` 存在未提交在途改动，**全流程严禁任何子轨读取覆盖、格式化或修改 `packages/app/src/stores/workspace-layout-storage.ts`**；前端新增视图偏好一律落入独立新文件 `packages/app/src/stores/topic-stream-view-store.ts`。

---

## 1. 目标架构与全链路数据流（对齐 12 张定稿图谱）

### 1.1 四大架构支柱与既有痛点消解映射

| 维度                   | 现状根因（`1717ef607` 静态确认）                                                                                                                                                                                                                                                                                                                                                                                         | 重构后目标契约（对应图谱 `01`–`12`）                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **单话题纵向呈现**     | 用户提问走右侧 `UserMessage` 气泡；子会话 `report_to_parent` 经 [presentation.ts](../../packages/app/src/agent-stream/presentation.ts#L219-L235) 投影为 `user_message` 且被 [turn-collapse/model.ts](../../packages/app/src/agent-stream/turn-collapse/model.ts#L158-L216) 排除折叠，在 [view.tsx](../../packages/app/src/agent-stream/view.tsx#L1146-L1179) 套用右侧用户气泡；随后唤醒主控再复述一遍，形成 4 段分裂消息 | **飞书式一体话题卡（`<TopicThreadCard>`，图 `01`、`02`）**：一问即一卡；**卡片第 1 行固定左对齐展示用户原话主帖**；主控前置派单工具调用、子会话 `report_to_parent` 结论建议（工具细节默认折叠）、主控收口汇总、关联待办勾选条与卡底跟帖输入栏，全部沿左侧 2px 导轨包裹在**同一张卡片内部**；右侧 `UserMessage` 气泡仅在非话题单聊视图（或 `完整时间线` 审计视图下的真实人类输入）使用                                                                      |
| **异步合批与汇总**     | 多子会话活跃时底部渲染全局 [agent-panel-inbox.tsx](../../packages/app/src/panels/agent-panel-inbox.tsx#L69-L118) `PendingSubagentInboxBar`「立即汇总」，点击即把跨任务汇报混入当前流底部                                                                                                                                                                                                                                 | **按 `taskId` 静默归集与 30 秒封顶自动合成（图 `01`、`02`、`10`）**：话题流模式下隐藏输入框上方的全局 `PendingSubagentInboxBar`；暂存汇报携带 `taskId` / `rootMessageId` 直接映射至对应话题卡内的动态进度行（支持卡内次级按钮 `[提前汇总本话题]` 局部冲刷 `agent.inbox.flush.request`）                                                                                                                                                                    |
| **双模式后续交互**     | 话题追问只能发给主控引发跨任务上下文污染；任务账本 [workspace-task-ledger/index.tsx](../../packages/app/src/composer/workspace-task-ledger/index.tsx#L90-L127) 不可点击；[source-header.tsx](../../packages/app/src/agent-stream/source-header.tsx#L135-L152) 仅微弱小图标且不支持右侧分屏                                                                                                                               | **模式一（卡底原地跟帖，图 `06`、`09`）**：卡底输入追问经 `workspace.topic.reply.request` 默认直连该话题绑定的一级负责人独立上下文，问答同步投影回原话题卡跟帖流；**模式二（三大入口一键右侧分屏，图 `01`、`06`）**：卡头/跟帖行、任务账本、团队成员统一调用 [open-beside.ts](../../packages/app/src/workspace-tabs/open-beside.ts#L101-L132) `openWorkspaceTargetAtLocation(..., location: "side")`，紧凑端推栈并由顶栏 `‹ 返回原话题` 恢复原话题滚动位置 |
| **已读水线与待办提醒** | [use-agent-attention-clear.ts](../../packages/app/src/hooks/use-agent-attention-clear.ts#L88-L104) 聚焦主控即清空全会话未读；[topic-inbox-read-store.ts](../../packages/app/src/stores/topic-inbox-read-store.ts) 仅存本地 `AsyncStorage`；`DurableItemStore` 仅限 AI 创建且无截止提醒                                                                                                                                   | **双轨状态与三层列表漏斗（图 `03`–`05`、`08`、`11`、`12`）**：① 服务端持久化话题级已读水线 `workspace.topic_read.*`（`1.5s` 聚焦视口停留自动标已读、支持手动标回未读、`一键已读` 严禁清除待授权/待验收/未完待办）；② 独立 `workspace.todo.*` 支持人工 Checklist、消息一键转待办与服务端 `TodoDeadlineScheduler` 到期跨端推送；③ 专题内侧栏升级为 `未读动态 \| 待办清单 \| 团队成员` 三页签                                                                 |

### 1.2 端到端全链路时序与状态扭转总图

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户 (Desktop / Mobile)
  participant App as packages/app (话题流 & 三页签侧栏)
  participant Server as packages/server (Session / TaskLedger / Delivery / Todo)
  participant MC as 专题主控会话 (只读全局调度)
  participant L1 as 一级负责人会话 (单任务可写上下文)

  rect rgb(22, 29, 26)
    Note over User,L1: 链路 1：新话题立项与按 taskId 绑定首问锚点 (S1 -> S2 -> S3)
    User->>App: 底部全局输入框提交新问题
    App->>Server: send_agent_message_request (agentId=MC, clientMessageId, text)
    Note over App: 立即在话题流渲染 TopicThreadCard (首行=用户原话, 状态=派单启动中)
    Server->>MC: 投递首问 (记录 activeRootPromptMessageId)
    MC->>Server: MCP create_agent / send_agent_prompt (附 taskBinding: { taskId, title })
    Server->>Server: TaskLedger.upsert 自动写入 rootMessageId + leadAgentId，并为子会话打标 paseo.task-id
    Server->>L1: 启动一级负责人执行任务
  end

  rect rgb(23, 27, 33)
    Note over App,L1: 链路 2：子会话汇报按 taskId 静默归集与一次合成 (S3 -> S6 未读就绪)
    L1->>Server: MCP report_to_parent(status="completed", summary)
    Server->>Server: 信封注入 taskId + rootMessageId；若同任务仍有活跃兄弟则入 parentInboxes (<=30s)
    Server-->>App: agent_updated (pendingSubagentInbox.items 携带 taskId，更新本卡进度条，不弹底部全局横条)
    Note over Server: 同任务子会话全部收尾 / 满 30s 自动释放 / 用户点卡内「提前汇总本话题」(agent.inbox.flush.request 带 taskId)
    Server->>MC: 释放该 taskId 汇报唤醒主控合成结论 (单负责人已明确时主控输出极简验收收口，不重复粘贴全文)
    Server-->>App: 时间线增量推送 (seq > topic.readUpToSeq，点亮卡内「以下为新回复」与左栏未读计数)
  end

  rect rgb(31, 27, 23)
    Note over User,L1: 链路 3：已读水线跨端同步 (S6 -> S7) 与模式一卡底原地追问 (S7 -> S3)
    App->>Server: 卡片在聚焦视口停留 >=1.5s 或点「全部已读」-> workspace.topic_read.mark(_all).request
    Server-->>App: 持久化水线并向带 workspace_topic_read_state 能力的客户端广播 workspace.topic_read.updated
    User->>App: 在话题卡底输入追问
    App->>Server: workspace.topic.reply.request (workspaceId, mainAgentId, taskId, rootMessageId, text)
    Server->>L1: 默认直连活跃/可唤醒的 leadAgentId 执行 (不进 MC 上下文)，并将问答镜像写入 TopicThreadStore
    L1-->>Server: 回复完成，自动同步镜像跟帖与 TaskLedger 最新进度
    Server-->>App: workspace.topic.thread.updated，新问答直接追加在原话题卡导轨末尾
  end

  rect rgb(33, 24, 26)
    Note over User,Server: 链路 4：消息一键转待办与服务端持久定时器到期跨端推送 (T1 -> T2 -> T4 -> T6)
    User->>App: 在话题卡或建议行点「转为待办」并设 dueAt -> workspace.todo.upsert.request
    Server->>Server: WorkspaceTodoStore 原子落盘 + TodoDeadlineScheduler 挂入最小堆定时器
    Note over Server: 到达 dueAt 且 status === "pending"
    Server-->>User: pushNotificationSender (APNs/FCM) + WebSocket workspace.todo.due_triggered (桌面原生通知 + 珊瑚红逾期置顶)
    User->>App: 点击通知直达原话题卡，勾选完成 -> workspace.todo.set_status.request
    Server-->>App: 广播 workspace.todo.updated，卡底待办条、侧栏待办页签、全局左栏计数三处原子减 1
  end
```

---

## 2. 协议与共享契约设计（`packages/protocol` + `packages/client`，由 `sol 助手` 轨 B1 先行落地）

### 2.1 协议兼容与 `zod-aot` 编译铁律核对（MUST）

严格遵循 [docs/protocol-compatibility.md](../protocol-compatibility.md)、[docs/protocol-validation.md](../protocol-validation.md) 与 [docs/rpc-namespacing.md](../rpc-namespacing.md)：

1. **双向解析零破坏**：
   - 所有既有消息上的扩展字段一律为 `.optional()`，不收窄任何既有枚举或可空性。
   - **严禁向 `WorkspaceDurableItemBaseSchema.kind`（`"authorization" | "decision" | "acceptance"`）塞入 `"todo"`**——否则旧版 App 调用 `workspace.durable_item.list.request` 收到 `"todo"` 会触发 `zod-aot` 枚举校验失败。人工/话题转待办独立走全新的 `workspace.todo.*` 命名空间，前端在左栏与侧栏视图模型层合并展示 `DurableItem` 与 `WorkspaceTodoItem`。
   - **新增服务端主动推送事件必须走客户端能力协商门控**：新增的 `workspace.topic.thread.updated`、`workspace.topic_read.updated`、`workspace.todo.updated`、`workspace.todo.due_triggered` 仅向 `hello.capabilities` 中显式声明了对应能力位的新客户端下发，杜绝向旧客户端推送其 `WSOutboundEnvelopeSchema` 未收录的新 `type` 标签。
2. **Schema 纯净度（供 `zod-aot` 编译且单消息函数 `< 1 MB`）**：
   - 所有 WebSocket 消息 schema 严禁出现 `.transform()`、`.catch()`、`.preprocess()`。
   - 共享字面量判别键的分支一律使用 `z.discriminatedUnion("type", ...)` 或 `z.discriminatedUnion("status", ...)`，禁用裸 `z.union()`。
   - 严禁在数组元素或大容器对象上挂 `.default()`。
3. **RPC 命名规范**：全部新增请求/响应采用点分动词命名 `<domain>.<namespace>.<verb>.request` / `.response`；请求参数置顶层（含 `requestId`），响应结果包在 `payload` 内（含 `requestId` 与 `error: string | null`）。

### 2.2 能力位与客户端握手扩展

1. **`packages/protocol/src/messages.ts` 服务端特性位（必须同时加在 `ServerInfoStatusPayloadSchema.shape.features` [约 L5161] 与 `ServerInfoMessageSchema.shape.payload.shape.features` [约 L5436] 两处！）**：
   ```ts
   // COMPAT(workspaceTopicThreads): added in v0.18.0, remove gate after 2027-06-01.
   workspaceTopicThreads: z.boolean().optional(),
   // COMPAT(workspaceTopicReadState): added in v0.18.0, remove gate after 2027-06-01.
   workspaceTopicReadState: z.boolean().optional(),
   // COMPAT(workspaceTodos): added in v0.18.0, remove gate after 2027-06-01.
   workspaceTodos: z.boolean().optional(),
   ```
2. **客户端能力常量（`packages/protocol/src/capabilities.ts` 或既有 `CLIENT_CAPS` 定义处 + `packages/client/src/daemon-client.ts` 默认能力列表）**：
   - 新增 `"workspace_topic_threads"`、`"workspace_topic_read_state"`、`"workspace_todos"`，由 `packages/client` 默认宣告，服务端 `session.supportsForSource(cap, ws)` 为 `true` 时才推送对应增量事件。

### 2.3 既有 Schema 向后兼容扩展清单

1. **`packages/protocol/src/agent-message.ts` — `AgentMessageSchema`**：
   ```ts
   export const AgentMessageSchema = z.object({
     event: z.enum(["message", "finished", "errored", "permission-required", "closed"]),
     sender: z.object({
       id: z.string().min(1),
       serverId: z.string().min(1).optional(),
       title: z.string().min(1).optional(),
     }),
     text: z.string(),
     reportStatus: AgentReportStatusSchema.optional(),
     taskId: z.string().min(1).optional(),
     rootMessageId: z.string().min(1).optional(),
   });
   ```
2. **`packages/protocol/src/messages.ts` — `PendingSubagentInboxSchema`（L941）与 `AgentInboxFlushRequestSchema`（L2747）**：

   ```ts
   export const PendingSubagentInboxItemSchema = z.object({
     agentId: z.string(),
     serverId: z.string().optional(),
     title: z.string().optional(),
     event: z.string(),
     reportStatus: AgentReportStatusSchema.optional(),
     taskId: z.string().min(1).optional(),
     rootMessageId: z.string().min(1).optional(),
   });

   export const AgentInboxFlushRequestSchema = z.object({
     type: z.literal("agent.inbox.flush.request"),
     agentId: z.string(),
     taskId: z.string().min(1).optional(),
     requestId: z.string(),
   });
   ```

3. **`packages/protocol/src/messages.ts` — `WorkspaceTaskSummarySchema`（L3130）**：
   ```ts
   // 在既有字段末尾追加以下全部 optional 字段：
   rootMessageId: z.string().min(1).optional(),
   leadAgentId: z.string().min(1).optional(),
   leadServerId: z.string().min(1).optional(),
   conclusionMessageId: z.string().min(1).optional(),
   latestReplyPreview: z.string().optional(),
   ```

### 2.4 新增点分 RPC 与事件完整 Schema 定义（`packages/protocol/src/messages.ts`）

#### A. 话题卡内原地追问与同卡镜像跟帖（`workspace.topic.*`）

```ts
export const TopicReplyRouteModeSchema = z.enum(["auto", "lead", "main"]);
export type TopicReplyRouteMode = z.infer<typeof TopicReplyRouteModeSchema>;

export const TopicThreadEntrySchema = z.object({
  entryId: z.string().min(1),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
  role: z.enum(["user_followup", "agent_reply", "system_note"]),
  authorAgentId: z.string().min(1).optional(),
  authorTitle: z.string().min(1).optional(),
  routedAgentId: z.string().min(1),
  sourceMessageId: z.string().min(1).optional(),
  text: z.string(),
  status: z.enum(["queued", "running", "completed", "error"]),
  seq: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type TopicThreadEntry = z.infer<typeof TopicThreadEntrySchema>;

// 1) workspace.topic.reply.request / .response
export const WorkspaceTopicReplyRequestSchema = z.object({
  type: z.literal("workspace.topic.reply.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
  clientMessageId: z.string().min(1),
  text: z.string().min(1),
  attachments: z.array(AgentAttachmentSchema).optional(),
  routeMode: TopicReplyRouteModeSchema.optional(),
});

export const WorkspaceTopicReplyResponseSchema = z.object({
  type: z.literal("workspace.topic.reply.response"),
  payload: z.object({
    requestId: z.string(),
    workspaceId: z.string().min(1),
    topicKey: z.string().min(1),
    routedTo: z.enum(["lead", "main"]),
    targetAgentId: z.string().min(1).nullable(),
    fallbackReason: z
      .enum(["none", "explicit_main", "no_lead_bound", "lead_archived", "remote_lead"])
      .optional(),
    entry: TopicThreadEntrySchema.nullable(),
    error: z.string().nullable(),
  }),
});

// 2) workspace.topic.list_entries.request / .response
export const WorkspaceTopicListEntriesRequestSchema = z.object({
  type: z.literal("workspace.topic.list_entries.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1).optional(),
});

export const WorkspaceTopicListEntriesResponseSchema = z.object({
  type: z.literal("workspace.topic.list_entries.response"),
  payload: z.object({
    requestId: z.string(),
    workspaceId: z.string().min(1),
    entries: z.array(TopicThreadEntrySchema),
    error: z.string().nullable(),
  }),
});

// 3) Outbound push (gated by CLIENT_CAPS.workspaceTopicThreads)
export const WorkspaceTopicThreadUpdatedMessageSchema = z.object({
  type: z.literal("workspace.topic.thread.updated"),
  payload: z.object({
    workspaceId: z.string().min(1),
    mainAgentId: z.string().min(1),
    entry: TopicThreadEntrySchema,
  }),
});
```

#### B. 跨端四级话题已读水线与一键已读（`workspace.topic_read.*`）

```ts
export const TopicReadEntrySchema = z.object({
  topicKey: z.string().min(1),
  readUpToSeq: z.number().int(),
  readUpToTimestampMs: z.number(),
  markedUnreadAtMs: z.number().nullable(),
  updatedAt: z.iso.datetime(),
});
export type TopicReadEntry = z.infer<typeof TopicReadEntrySchema>;

export const WorkspaceTopicReadSnapshotSchema = z.object({
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  watermarkEpoch: z.string().nullable(),
  watermarkSeq: z.number().int(),
  watermarkTimestampMs: z.number(),
  topics: z.array(TopicReadEntrySchema),
  revision: z.number().int().nonnegative(),
});
export type WorkspaceTopicReadSnapshot = z.infer<typeof WorkspaceTopicReadSnapshotSchema>;

// 1) workspace.topic_read.get_state.request / .response
export const WorkspaceTopicReadGetStateRequestSchema = z.object({
  type: z.literal("workspace.topic_read.get_state.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
});
export const WorkspaceTopicReadGetStateResponseSchema = z.object({
  type: z.literal("workspace.topic_read.get_state.response"),
  payload: z.object({
    requestId: z.string(),
    snapshot: WorkspaceTopicReadSnapshotSchema.nullable(),
    error: z.string().nullable(),
  }),
});

// 2) workspace.topic_read.mark.request / .response（支持单卡标已读 + 手动标回未读）
export const WorkspaceTopicReadMarkRequestSchema = z.object({
  type: z.literal("workspace.topic_read.mark.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  mode: z.enum(["read", "unread"]),
  seq: z.number().int().optional(),
  timestampMs: z.number().optional(),
});
export const WorkspaceTopicReadMarkResponseSchema = z.object({
  type: z.literal("workspace.topic_read.mark.response"),
  payload: z.object({
    requestId: z.string(),
    snapshot: WorkspaceTopicReadSnapshotSchema.nullable(),
    error: z.string().nullable(),
  }),
});

// 3) workspace.topic_read.mark_all.request / .response（一键已读，严禁触碰权限/DurableItem/Todo）
export const WorkspaceTopicReadMarkAllRequestSchema = z.object({
  type: z.literal("workspace.topic_read.mark_all.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1).optional(), // 省略时清空本机所有活跃工作区的纯知晓未读
  mainAgentId: z.string().min(1).optional(),
  epoch: z.string().nullable().optional(),
  maxSeq: z.number().int().optional(),
  maxTimestampMs: z.number().optional(),
});
export const WorkspaceTopicReadMarkAllResponseSchema = z.object({
  type: z.literal("workspace.topic_read.mark_all.response"),
  payload: z.object({
    requestId: z.string(),
    snapshots: z.array(WorkspaceTopicReadSnapshotSchema),
    error: z.string().nullable(),
  }),
});

// 4) Outbound push (gated by CLIENT_CAPS.workspaceTopicReadState)
export const WorkspaceTopicReadUpdatedMessageSchema = z.object({
  type: z.literal("workspace.topic_read.updated"),
  payload: z.object({
    snapshot: WorkspaceTopicReadSnapshotSchema,
  }),
});
```

#### C. 待办任务清单（Checklist）与截止时间提醒（`workspace.todo.*`）

```ts
export const WorkspaceTodoChecklistItemSchema = z.object({
  itemId: z.string().min(1),
  text: z.string().min(1),
  completed: z.boolean(),
});
export type WorkspaceTodoChecklistItem = z.infer<typeof WorkspaceTodoChecklistItemSchema>;

export const WorkspaceTodoSourceRefSchema = z.object({
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
  sourceMessageId: z.string().min(1).optional(),
  authorAgentId: z.string().min(1).optional(),
  topicTitlePreview: z.string().min(1),
});
export type WorkspaceTodoSourceRef = z.infer<typeof WorkspaceTodoSourceRefSchema>;

export const WorkspaceTodoItemSchema = z.object({
  todoId: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  note: z.string().optional(),
  status: z.enum(["pending", "completed"]),
  checklist: z.array(WorkspaceTodoChecklistItemSchema),
  dueAt: z.iso.datetime().nullable(),
  remindBeforeMinutes: z.number().int().nonnegative().nullable(),
  snoozedUntil: z.iso.datetime().nullable(),
  lastDueNotifiedAt: z.iso.datetime().nullable(),
  source: WorkspaceTodoSourceRefSchema.nullable(),
  assignedAgentId: z.string().min(1).nullable(),
  revision: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});
export type WorkspaceTodoItem = z.infer<typeof WorkspaceTodoItemSchema>;

// 1) workspace.todo.list.request / .response（workspaceId 可选；省略时供全局左栏一次拉取本机所有活跃工作区待办）
export const WorkspaceTodoListRequestSchema = z.object({
  type: z.literal("workspace.todo.list.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1).optional(),
  statusFilter: z.enum(["pending", "completed"]).optional(),
});
export const WorkspaceTodoListResponseSchema = z.object({
  type: z.literal("workspace.todo.list.response"),
  payload: z.object({
    requestId: z.string(),
    items: z.array(WorkspaceTodoItemSchema),
    error: z.string().nullable(),
  }),
});

// 2) workspace.todo.upsert.request / .response（新建、编辑标题/检查项、改期、顺延 snooze）
export const WorkspaceTodoUpsertRequestSchema = z.object({
  type: z.literal("workspace.todo.upsert.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  todoId: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  title: z.string().min(1),
  note: z.string().optional(),
  checklist: z.array(WorkspaceTodoChecklistItemSchema).optional(),
  dueAt: z.iso.datetime().nullable().optional(),
  remindBeforeMinutes: z.number().int().nonnegative().nullable().optional(),
  snoozedUntil: z.iso.datetime().nullable().optional(),
  source: WorkspaceTodoSourceRefSchema.nullable().optional(),
  assignedAgentId: z.string().min(1).nullable().optional(),
});
export const WorkspaceTodoUpsertResponseSchema = z.object({
  type: z.literal("workspace.todo.upsert.response"),
  payload: z.object({
    requestId: z.string(),
    item: WorkspaceTodoItemSchema.nullable(),
    error: z.string().nullable(),
  }),
});

// 3) workspace.todo.set_status.request / .response（整条完成/重开，或切换单个子检查项）
export const WorkspaceTodoSetStatusRequestSchema = z.object({
  type: z.literal("workspace.todo.set_status.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  todoId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  status: z.enum(["pending", "completed"]).optional(),
  checklistItemId: z.string().min(1).optional(),
  checklistCompleted: z.boolean().optional(),
});
export const WorkspaceTodoSetStatusResponseSchema = z.object({
  type: z.literal("workspace.todo.set_status.response"),
  payload: z.object({
    requestId: z.string(),
    item: WorkspaceTodoItemSchema.nullable(),
    error: z.string().nullable(),
  }),
});

// 4) workspace.todo.delete.request / .response
export const WorkspaceTodoDeleteRequestSchema = z.object({
  type: z.literal("workspace.todo.delete.request"),
  requestId: z.string(),
  workspaceId: z.string().min(1),
  todoId: z.string().min(1),
});
export const WorkspaceTodoDeleteResponseSchema = z.object({
  type: z.literal("workspace.todo.delete.response"),
  payload: z.object({
    requestId: z.string(),
    todoId: z.string().min(1),
    deleted: z.boolean(),
    error: z.string().nullable(),
  }),
});

// 5) Outbound pushes (gated by CLIENT_CAPS.workspaceTodos)
export const WorkspaceTodoUpdatedMessageSchema = z.object({
  type: z.literal("workspace.todo.updated"),
  payload: z.object({
    workspaceId: z.string().min(1),
    item: WorkspaceTodoItemSchema.nullable(),
    deletedTodoId: z.string().min(1).optional(),
  }),
});

export const WorkspaceTodoDueTriggeredMessageSchema = z.object({
  type: z.literal("workspace.todo.due_triggered"),
  payload: z.object({
    workspaceId: z.string().min(1),
    workspaceTitle: z.string().optional(),
    kind: z.enum(["remind_before", "due"]),
    item: WorkspaceTodoItemSchema,
    shouldNotify: z.boolean(),
  }),
});
```

### 2.5 `packages/client` SDK 方法扩展契约（`packages/client/src/daemon-client.ts`）

- 扩展 `flushAgentInbox(agentId: string, options?: { taskId?: string }): Promise<void>`（向后兼容旧签名）。
- 新增点分关联请求方法（统一复用 `this.sendNamespacedCorrelatedSessionRequest`）：
  - `replyWorkspaceTopic(input: Omit<WorkspaceTopicReplyRequest, "type" | "requestId">)`
  - `listWorkspaceTopicEntries(input: Omit<WorkspaceTopicListEntriesRequest, "type" | "requestId">)`
  - `getWorkspaceTopicReadState(input: { workspaceId: string; mainAgentId: string })`
  - `markWorkspaceTopicRead(input: Omit<WorkspaceTopicReadMarkRequest, "type" | "requestId">)`
  - `markAllWorkspaceTopicsRead(input?: Omit<WorkspaceTopicReadMarkAllRequest, "type" | "requestId">)`
  - `listWorkspaceTodos(input?: { workspaceId?: string; statusFilter?: "pending" | "completed" })`
  - `upsertWorkspaceTodo(input: Omit<WorkspaceTodoUpsertRequest, "type" | "requestId">)`
  - `setWorkspaceTodoStatus(input: Omit<WorkspaceTodoSetStatusRequest, "type" | "requestId">)`
  - `deleteWorkspaceTodo(input: { workspaceId: string; todoId: string })`
- 注册客户端事件分发器回调：`onWorkspaceTopicThreadUpdated`、`onWorkspaceTopicReadUpdated`、`onWorkspaceTodoUpdated`、`onWorkspaceTodoDueTriggered`。
- **历史旧数据兼容降级规则**：当旧宿主未暴露 `features.workspaceTopicThreads` / `workspaceTopicReadState` / `workspaceTodos` 时，前端话题卡仍按本地回合边界完成「首行提问 + 同卡导轨展开」渲染；需要服务端持久化的卡底直连路由、跨端已读与服务端截止通知入口按 [protocol-compatibility.md](../protocol-compatibility.md) §The feature contract 在单点 `useHostFeature` 判断并提示更新宿主，**严禁拼凑降级多路轮询模拟**。

---

## 3. 后端详细改造方案（`packages/server`，统一归属 `sol 助手`）

### 3.1 关键模块、文件与核心方法设计

#### 模块 1：子会话回报信封标记与按 `taskId` 局部冲刷收件箱

- **涉及文件**：
  - `packages/server/src/server/agent/agent-messages/envelope.ts`
  - `packages/server/src/server/agent/agent-messages/delivery.ts`
  - `packages/server/src/server/agent/tools/paseo-tools.ts`
  - `packages/server/src/server/session.ts`（`agent.inbox.flush.request` 处理分支，L4904）
- **具体改造**：
  1. 在 `create_agent` 与 `send_agent_prompt` 执行 `taskBinding` 时（`paseo-tools.ts`），同步向被绑定的一级负责人 `labels` 写入受保护内部标签 `"paseo.task-id": taskBinding.taskId` 与 `"paseo.topic-root-message-id": rootMessageId`（若可解析）。
  2. 当一级负责人（或其直属二级子会话）向父级发送 `report_to_parent` 时，服务端解析发送者自身或父链绑定的 `taskId` 与 `rootMessageId`，写入 `envelope.ts` 的 `sourceSchema`（`kind: "agent-message"` 新增可选 `taskId`、`rootMessageId` 属性并序列化进 `<paseo-system version="1" kind="agent-message" ... task-id="..." root-message-id="...">`）。
  3. `delivery.ts`：
     - `getInbox(recipientId)` 返回每个条目时透传 `taskId` 与 `rootMessageId`。
     - 扩展 `flushInbox(recipientId: string, taskId?: string): void`：未传 `taskId` 时保持全量释放 `releaseInbox(recipientId)`；传入 `taskId` 时，仅从 `parentInboxes.get(recipientId)` 中摘出 `source.taskId === taskId` 的消息移入 `inboxes` 投递队列并重算剩余暂存项的 30 秒最大等待计时器，互不干扰其他正在运行的并发话题。

#### 模块 2：任务账本锚点升级与话题内追问直连路由（含全部退化路径）

- **涉及文件**：
  - `packages/server/src/server/agent/task-ledger/index.ts` & `packages/server/src/server/task-ledger-rpc.ts`
  - `packages/server/src/server/topic-threads/store.ts`（新增：`~/.paseo/topic-threads/<workspaceId>.json`，`writeJsonFileAtomic` 串行队列持久化）
  - `packages/server/src/server/topic-threads/reply-router.ts`（新增：话题追问路由器）
  - `packages/server/src/server/agent/hierarchy-policy.ts`（`buildMainControlInstructions` 同步精简派单与单负责人重复复述规则）
- **任务账本扩展**：
  - `WorkspaceTaskUpsertSchema` 与 `WorkspaceTaskSchema` 新增可选字段 `rootMessageId`、`leadAgentId`、`leadServerId`、`conclusionMessageId`、`latestReplyPreview`。
  - 主控在某轮用户提问 `M_root` 触发的回合内首次绑定 `taskId` 时，自动记录 `rootMessageId = M_root.messageId`、`leadAgentId = childAgentId`；`taskSummary()`（`task-ledger-rpc.ts:27`）原样映射输出。
- **话题卡底追问默认路由策略（`reply-router.ts` — 明确默认工程方案）**：
  - **默认策略（`routeMode = "auto"`）**：优先直连该话题绑定的一级负责人独立上下文，避免唤醒主控造成跨话题上下文污染与双倍 Token 消耗；同时将问答对写入 `TopicThreadStore` 并广播 `workspace.topic.thread.updated`，使主控话题卡内实时追加该轮追问与回答。
  - **五条完备路由分支与退化路径**：
    1. **显式点名主控**（`routeMode === "main"` 或文本以 `@主控` / `@main` 开头）：投递至 `mainAgentId`，前置注入 `<paseo-topic-context task-id="..." root-message-id="...">`，问答直接归属原话题卡。
    2. **存在同主机可用一级负责人**（`leadAgentId` 非空、归属同一 `workspaceId`、`!leadAgent.archivedAt`）：直接调用 `agentManager.sendPrompt(leadAgentId, ...)`（若该一级负责人处于 `idle` 或常驻静默 `closed` 态则原位唤醒）；写入 `TopicThreadEntry(role: "user_followup")`，并在监听到该负责人本轮结束时自动提取最终回复写入 `TopicThreadEntry(role: "agent_reply")` 及更新 `TaskLedger.latestReplyPreview`。
    3. **无绑定一级负责人（主控首轮未拆子会话、直接回答的话题）**：回退投递至 `mainAgentId`（`fallbackReason: "no_lead_bound"`），附带 `<paseo-topic-context root-message-id="...">` 保持同卡聚合。
    4. **原一级负责人已被归档或删除（`leadAgent.archivedAt !== null` 或不存在）**：严禁暗中复活已归档会话；自动回退投递至 `mainAgentId`（`fallbackReason: "lead_archived"`），并在系统上下文告知主控原负责人已归档，由主控直接作答或创建新负责人续接同一 `taskId`。
    5. **跨主机远程负责人（`leadServerId && leadServerId !== localServerId`）**：服务端返回 `fallbackReason: "remote_lead"` 或交由主控经既有远端 `send_agent_prompt` 转发，保证本地权限边界闭合。
- **主控提示词瘦身（`hierarchy-policy.ts`）**：
  - 更新 `buildMainControlInstructions`：① 纯派单回合仅调用 `create_agent` / `send_agent_prompt` 并最多附一句不超过 30 字的派单方向说明，禁止输出多段客套过渡话术；② 收到单个一级负责人完整 `report_to_parent(completed)` 且无跨轨冲突时，输出精炼验收结论与风险点，禁止把子会话汇报正文逐字复述第二遍。

#### 模块 3：跨端话题已读水线存储与防误清一键已读

- **涉及文件**：
  - `packages/server/src/server/topic-read-state/store.ts`（新增：`~/.paseo/topic-read/<workspaceId>.json`）
  - `packages/server/src/server/topic-read-state/requests.ts`（新增）
- **核心逻辑**：
  - 按 `(workspaceId, mainAgentId)` 维护 `watermarkEpoch`、`watermarkSeq`、`watermarkTimestampMs` 与 `topics: Map<topicKey, TopicReadEntry>`（上限保留最近 500 个 `topicKey` LRU 淘汰）。
  - `mark(mode: "read")`：更新指定 `topicKey.readUpToSeq = Math.max(prev, seq)` 并清除 `markedUnreadAtMs = null`；若检测该工作区所有话题均已无未读且主控 `attentionReason === "finished"`，联动调用 `agentManager.clearTeamConclusionAttention` 消除左栏旧版完成提醒。
  - `mark(mode: "unread")`：设置 `markedUnreadAtMs = nowMs` 并将该话题 `readUpToSeq` 回退至 `seq - 1`，实现「稍后重看」。
  - `markAll`：推进目标工作区（或本机全部工作区）的 `watermarkSeq` / `watermarkTimestampMs` 并清空所有 `markedUnreadAtMs`，同时对纯 `finished` 态会话调用 `clearAgentAttention`；**绝对不修改 `pendingPermissions`、`DurableItemStore`、`WorkspaceTodoStore`**。

#### 模块 4：待办任务清单存储与最小堆到期推送调度器

- **涉及文件**：
  - `packages/server/src/server/todos/store.ts`（新增：`~/.paseo/todos/<workspaceId>.json`）
  - `packages/server/src/server/todos/deadline-scheduler.ts`（新增：`TodoDeadlineScheduler`）
  - `packages/server/src/server/todos/requests.ts`（新增）
  - `packages/server/src/server/authorization/operation-permissions.ts`（补齐全部新入站/出站消息权限映射！）
  - `packages/server/src/server/websocket-server.ts` & `packages/server/src/server/session.ts`（接入初始化、RPC 分发、通知推送与优雅关闭清理）
- **`TodoDeadlineScheduler` 核心不变量**：
  1. 维护内存中所有 `status === "pending" && dueAt !== null` 待办项的最小堆（按下一次应触发时间戳排序：先看 `snoozedUntil`，否则取未触发过的 `dueAt - remindBeforeMinutes * 60_000` 与未触发过的 `dueAt`）。
  2. 只注册**单个** `setTimeout`，延迟值使用 `Math.min(Math.max(0, nextFireMs - nowMs), 2_147_483_647)` 防止超过 Node.js 32 位有符号整数上限导致立即误触发；`stop()` 时 `clearTimeout` 保证测试零泄漏。
  3. 触发到期时：
     - 原子更新 `lastDueNotifiedAt = dueAt`（重启不重发同一截止时刻推送；若用户改期或 `snoozedUntil` 更新则重置可再次提醒）。
     - 复用 `websocket-server.ts` 的 `computeNotificationPlan` 与 `pushNotificationSender.send({ title, body, data: { serverId, workspaceId, agentId: source?.mainAgentId, topicKey: source?.topicKey, todoId, reason: "todo_due" } })` 发送 iOS/Android 推送，并向声明 `CLIENT_CAPS.workspaceTodos` 的在线连接推送 `workspace.todo.due_triggered`（由在线焦点客户端触发桌面原生通知）。

### 3.2 `sol 助手` 内部可并行子轨拆分

- **轨 B1（前置串行基座，优先完成并执行 `npm run build:client`）**：
  - 独占 `packages/protocol/src/agent-message.ts`、`packages/protocol/src/messages.ts`、客户端能力声明文件、`packages/client/src/daemon-client.ts` 及对应协议/客户端单测。
- **轨 B2（B1 完成后并行 · 服务端消息信封、按任务局部冲刷与话题追问路由）**：
  - 独占 `packages/server/src/server/agent/agent-messages/*`、`packages/server/src/server/agent/tools/paseo-tools.ts`、`packages/server/src/server/agent/task-ledger/*`、`packages/server/src/server/task-ledger-rpc.ts`、`packages/server/src/server/agent/hierarchy-policy.ts`、`packages/server/src/server/topic-threads/*`。
- **轨 B3（B1 完成后并行 · 跨端话题已读水线与待办截止通知调度）**：
  - 独占 `packages/server/src/server/topic-read-state/*`、`packages/server/src/server/todos/*`；最后由 `sol 助手` 主控统一合入 `session.ts`、`websocket-server.ts` 与 `authorization/operation-permissions.ts` 的胶水接线（3 个公共入口文件由 `sol` 主控单点收口，杜绝内部写冲突）。

---

## 4. 前端详细改造方案（`packages/app`，统一归属 `neon 助手`）

### 4.1 强制前端工程禁令（MUST — 违反任一条复核直接拦截）

1. **严禁触碰保护文件**：**绝对禁止修改 `packages/app/src/stores/workspace-layout-storage.ts`**！新增话题流模式（`"topics" | "timeline"`）、`unreadOnly` 过滤开关、移动端进入子会话前的原话题滚动锚点记忆，一律写入新建的 `packages/app/src/stores/topic-stream-view-store.ts`。
2. **严禁调用 `useUnistyles()`**：遵循 [docs/unistyles.md](../unistyles.md)，一律使用 `StyleSheet.create((theme) => ...)`；图标着色使用模块级 `withUnistyles(Icon, mapping)`；高频动态几何位移使用 `inlineUnistylesStyle(...)`；禁止在模块顶层缓存读取 `styles.xxx` 数组；`ScrollView` 背景色放在外层普通 `<View>` 上。
3. **严守悬停规范**：遵循 [docs/hover.md](../hover.md)，任何内部包含按钮/`Pressable` 的卡片或列表行（话题卡头、子 Agent 跟帖行、未读动态行、待办行），悬停监听必须挂在外层纯 `<View onPointerEnter={...} onPointerLeave={...}>` 上，点击挂在独立内层 `<PressHighlight>` / `<Button>` 上；悬停显隐使用固定占位 + `opacity` / `pointerEvents`（禁止改变外框宽高引发闪烁），触控与窄屏兜底统一写 `isHovered || isNative || isCompact`（从 `@/constants/platform` 与 `@/constants/layout` 导入），菜单打开期间通过 `useOpenKebabMenuVisibility` 锁定触发器可见。
4. **严守时间线展开/折叠防跳动契约**：遵循 [docs/agent-stream-disclosure.md](../agent-stream-disclosure.md)，话题卡内「展开/收起排查步骤」与「展开历史跟帖」必须通过 `const hold = useDisclosureHold()` 包裹状态翻转，并将展开态保存在按 `agentId + itemId/topicKey` 索引的持久化上下文/Store 中，防止 LegendList / Web 虚拟列表重挂载丢失状态或引发视口跳动。
5. **严守浮层与面板宿主契约**：遵循 [docs/floating-panels.md](../floating-panels.md)、[docs/explorer-sidebar.md](../explorer-sidebar.md) 与 [docs/mobile-panels.md](../mobile-panels.md)——「转为待办」表单统一使用 `<AdaptiveModalSheet>`（桌面居中模态卡片、紧凑端底部抽屉，零裸 `Modal`）；紧凑端严禁新增第四个横滑面板；保留面板内的倒计时刷新与曝光计时器必须订阅 `useRetainedPanelActive()`，面板隐藏时立即停表。

### 4.2 核心目录、组件与状态层设计

#### 模块 F1：话题卡聚合投影、跨端已读与待办数据层

- **涉及文件**：
  - `packages/app/src/agent-stream/topic-card/model.ts`（新增：将 `StreamPresentation` + `WorkspaceTaskSummary[]` + `TopicThreadEntry[]` 聚合为 `TopicUnit[]`）
  - `packages/app/src/stores/topic-stream-view-store.ts`（新增：视图切换 `"topics" | "timeline"`、`unreadOnly`、返回锚点 `returnTopicAnchorByAgentKey`）
  - `packages/app/src/topic-read/queries.ts`（新增：React Query + WebSocket `workspace.topic_read.updated` 实时缓存合并，旧宿主无该能力时平滑回退 `useTopicInboxReadStore`）
  - `packages/app/src/todos/queries.ts` & `packages/app/src/todos/model.ts`（新增：`useWorkspaceTodos`、`useGlobalTodos`、排序规则 `overdue -> due_today -> pending_no_due -> completed`、乐观勾选更新）
  - `packages/app/src/hooks/use-agent-attention-clear.ts`（改造：当工作区支持 `workspaceTopicReadState` 且当前为主控会话时，禁用“一聚焦面板即全清 `clearAgentAttention`”，改由单卡视口曝光 `1.5s` 逐卡推进已读水线）
- **`projectTopicUnits` 聚合算法核心规则**：
  1. 遍历主控时间线项：每条真实人类提问（`kind: "user_message"` 且无 `sender` / `sourcePresentation`）创建一个 `TopicUnit`，优先通过 `taskSummary.rootMessageId === item.messageId` 绑定 `taskId` 与 `leadAgentId`（未匹配时 `topicKey = "msg:" + (item.messageId ?? item.id)`）。
  2. 后续携带 `agentMessage.taskId` 或 `rootMessageId` 的入站汇报精准归入对应 `TopicUnit`（支持跨并发乱序精准归卡！）；无标记的历史旧消息归入最近开启的 `TopicUnit`。
  3. 合并服务端 `TopicThreadEntry[]`（卡底原地跟帖产生的一级负责人直连问答）与关联该 `topicKey` 的 `WorkspaceTodoItem[]`、`WorkspaceDurableItem[]`。
  4. 对照 `WorkspaceTopicReadSnapshot` 计算每张卡的 `unreadReplyCount` 与首条未读跟帖索引 `firstUnreadReplyIndex`（用于插入「以下为 N 条新回复」分割线）。

#### 模块 F2：飞书式一体话题卡 UI 与主控顶栏控制簇

- **涉及文件**：
  - `packages/app/src/agent-stream/topic-card/topic-thread-card.tsx`（新增：一体话题卡主容器，对齐图 `01`、`02`、`06`）
  - `packages/app/src/agent-stream/topic-card/topic-reply-row.tsx`（新增：子 Agent 建议行、折叠排查步骤、主控汇总行、`—— 以下为 N 条新回复 ——` 分割线）
  - `packages/app/src/agent-stream/topic-card/topic-inline-composer.tsx`（新增：卡底 `💬 回复此话题...` 内联输入槽；紧凑端点击后在底部主 `Composer` 挂载「正在回复话题：…」上下文条，复用 `ComposerDock` 键盘平移体系，避免虚拟键盘遮挡卡片内部输入框！）
  - `packages/app/src/agent-stream/topic-card/use-topic-viewport-read.ts`（新增：在 `isPaneFocused && isRetainedPanelActive` 条件下，卡片未读区进入视口停留满 `1500ms` 触发 `markWorkspaceTopicRead`）
  - `packages/app/src/agent-stream/view.tsx`、`packages/app/src/panels/agent-panel.tsx`、`packages/app/src/panels/agent-panel-inbox.tsx`
- **关键交互细节**：
  - `agent-panel.tsx` 主控顶栏新增紧凑控制簇：`<SegmentedControl size="sm">`（`任务话题流` | `完整时间线`）、`[仅看未读]` 切换胶囊、`[✓✓ 全部已读]` `<ToolbarButton>`、`[+ 添加待办]` 触发器。
  - 当处于 `任务话题流` 模式时，`agent-panel-inbox.tsx` 中的全局 `PendingSubagentInboxBar` 强制 `hidden={true}`；各任务暂存汇报显示在对应 `<TopicThreadCard>` 跟帖流末尾的动态归集条内，并提供 `[提前汇总本话题]`（调用 `client.flushAgentInbox(mainAgentId, { taskId })`）。
  - 切换至 `完整时间线` 审计模式时，仍禁止子会话汇报套用右侧 `UserMessage` 气泡，统一以左对齐结构化汇报卡展示。

#### 模块 F3：三大分屏跳转入口、重构三页签侧栏、全局左栏双轨与待办通知闭环

- **涉及文件**：
  - `packages/app/src/subagents/open-from-topic.ts`（新增：统一封装桌面 `openWorkspaceTargetAtLocation(..., location: "side")` 与紧凑端推栈 + 记录 `returnTopicAnchor`）
  - `packages/app/src/subagents/parent.tsx`（增强子会话顶栏 `ParentAgentCallout`：存在源话题上下文时显示 `‹ 返回原话题 · <问题摘要>`，点击后聚焦主控并滚动回原 `topicKey`）
  - `packages/app/src/composer/workspace-task-ledger/index.tsx`（为 `WorkspaceTaskRow` 接入点击与一键分屏打开主负责人）
  - `packages/app/src/subagents/team-directory/team-directory.tsx`、`messages-model.ts`、`messages-view.tsx`、`todos-view.tsx`（新增） & `packages/app/src/stores/team-directory-view-store.ts`（扩展 `TeamDirectoryTab = "messages" | "todos" | "agents"`，即 `未读动态 | 待办清单 | 团队成员` 三页签，对齐图 `03`、`08`）
  - `packages/app/src/todos/todo-editor-sheet.tsx`（新增：基于 `<AdaptiveModalSheet>` 的「转为待办 / 新建待办」表单，含 Checklist 子项编辑、快捷截止时间胶囊 `1h 后 / 今天 18:00 / 明天 10:00 / 自定义`、提前提醒档位，对齐图 `05`、`08`）
  - `packages/app/src/components/sidebar/sidebar-durable-items-section.tsx`、`sidebar-unread-conclusions-section.tsx`、`sidebar-topic-view-model.ts`（全局左栏置顶区 1 合并展示 `DurableItem` + `WorkspaceTodoItem` 并带 `[+]` 新建；置顶区 2 展示跨专题未读动态并带 `[✓✓ 一键已读]`；下方专题行分离「实心待办数字标」与「柔和未读圆点」，对齐图 `01`、`04`）
  - `packages/app/src/contexts/session-context.tsx` & `packages/app/src/notification-open/`（监听 `workspace.todo.due_triggered` 触发 `sendOsNotification` 与应用内非阻塞到期横条；扩展 `parseNotificationOpenTarget` 识别 `reason === "todo_due"` + `topicKey`，点击推送直达源工作区并滚动高亮源话题卡）
  - `packages/app/src/i18n/domains/topic-workbench.ts`（集中补齐中英文双语词条，严禁硬编码界面裸文案）。

### 4.3 `neon 助手` 内部可并行子轨拆分

- **轨 F1（数据投影与跨端查询底座）**：独占 `agent-stream/topic-card/model.ts`、`stores/topic-stream-view-store.ts`、`topic-read/*`、`todos/model.ts`、`todos/queries.ts`、`hooks/use-agent-attention-clear.ts`。
- **轨 F2（一体话题卡流与主控画布 UI）**：独占 `agent-stream/topic-card/*.tsx`、`agent-stream/view.tsx`、`panels/agent-panel.tsx`、`panels/agent-panel-inbox.tsx`、`subagents/open-from-topic.ts`、`subagents/parent.tsx`、`composer/workspace-task-ledger/index.tsx`。
- **轨 F3（三页签侧栏、全局左栏双轨、待办表单与跨端通知跳转）**：独占 `todos/todo-editor-sheet.tsx`、`subagents/team-directory/*`、`stores/team-directory-view-store.ts`、`components/sidebar/*`、`contexts/session-context.tsx`、`notification-open/*`、`i18n/domains/topic-workbench.ts`。

---

## 5. 前后端接口握手与并行执行波次（零文件冲突矩阵）

```mermaid
flowchart LR
  W1["波次 1 (前置串行 · 约 20 分钟)<br/>sol 助手 · 轨 B1<br/>落地 packages/protocol + packages/client<br/>执行 npm run build:client 生成最新 .d.ts"]
  W2B["波次 2-后端 (并行)<br/>sol 助手 · 轨 B2 + 轨 B3<br/>落地 packages/server 全量存储/路由/调度<br/>跑通服务端定向单测与 e2e"]
  W2F["波次 2-前端 (并行)<br/>neon 助手 · 轨 F1 + F2 + F3<br/>直接消费已构建的 @getpaseo/protocol & client<br/>落地 packages/app 全量组件与单测"]
  W3["波次 3 (合流联调与独立复核)<br/>1. npm run build:server<br/>2. npm run typecheck && npm run lint && npm run format:check<br/>3. 跨端联调验证 + sf助手 独立增量 CR"]

  W1 --> W2B
  W1 --> W2F
  W2B --> W3
  W2F --> W3
```

### 全栈文件所有权严格互斥表

| 责任方                      | 允许修改目录 / 文件集合                                                             | 严禁触碰范围                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`sol 助手`（后端总责）**  | `packages/protocol/**`<br>`packages/client/**`<br>`packages/server/**`              | 严禁触碰 `packages/app/**`、`packages/desktop/**`、`packages/app/src/stores/workspace-layout-storage.ts`                                              |
| **`neon 助手`（前端总责）** | `packages/app/**`（**排除** `packages/app/src/stores/workspace-layout-storage.ts`） | 严禁触碰 `packages/protocol/**`、`packages/client/**`、`packages/server/**`、以及受保护文件 **`packages/app/src/stores/workspace-layout-storage.ts`** |

**波次 1 → 波次 2 交接硬门槛**：`sol 助手` 完成轨 B1 后，必须运行 `npm run build:client` 且退出码为 `0`（同时验证 `npx vitest run packages/protocol/tests/validation/ws-outbound.test.ts --bail=1` 通过，确保 `zod-aot` 单函数体积 `< 1 MB`），随后主控方可同时放行波次 2 的 `sol 助手`（`packages/server`）与 `neon 助手`（`packages/app`）零冲突并行编码。

---

## 6. 核心边缘场景与默认工程决策表（执行阶段直接按表落地，不阻塞等待）

| 编号   | 边缘场景                                                                              | 明确默认工程决策                                                                                                                                                                                                                             |
| ------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **E1** | **历史旧会话回放**（旧时间线消息无 `taskId` / `rootMessageId`）                       | `projectTopicUnits` 自动回退按「真实人类 `user_message` 回合边界」切分话题卡，同回合内的旧版子会话汇报同样剥离右气泡、收拢进该卡导轨下展示，零报错兼容全部存量会话。                                                                         |
| **E2** | **快速连发多问导致子会话乱序回报**（连发话题 1、2，话题 1 的子会话在话题 2 之后回报） | 子会话在 `taskBinding` 时固化 `paseo.task-id` 与 `rootMessageId`；回报信封携带这两项标识，前端精确插入**话题 1 卡片内部**并点亮话题 1 的未读分割线，绝不挂到话题 2 下方。                                                                    |
| **E3** | **二级执行/复核子会话嵌套上报**（二级 → 一级 → 主控）                                 | 二级子会话的 `report_to_parent` 只投递给其直属一级负责人，不进入主控时间线；主控话题卡跟帖流仅展示一级负责人的提炼结论（可通过右侧分屏进入一级负责人查看其下属二级详情）。                                                                   |
| **E4** | **用户中途取消 / 打断（Abort / Interrupt）**                                          | 若用户在话题执行中途点击停止，话题卡状态切为静态「已中断」并保留已收到的子会话跟帖与 `[↻ 原地重试]`；`parentInboxes` 中属于被取消主控回合的待释放通知按既有规则保持安全队列状态不丢失。                                                      |
| **E5** | **无绑定一级负责人或原负责人已归档时的卡底追问**                                      | `reply-router.ts` 自动回退投递给 `mainAgentId` 并携带 `<paseo-topic-context>`，在原话题卡内直接展示主控回复（或由主控按需新建负责人续接原 `taskId`），绝不向用户抛路由报错，也绝不私自复活已归档子会话。                                     |
| **E6** | **并发触发「一键已读」的瞬间刚到达新汇报**                                            | `markAll` 请求显式携带客户端当前观测到的 `{ epoch, maxSeq, maxTimestampMs }` 水线快照；服务端仅将水线推进至该快照位置，快照之后新写入的更大 `seq` 汇报依然保持未读，绝不吞掉尚未渲染上屏的新消息。                                           |
| **E7** | **服务端重启或离线重连期间错过了待办 `dueAt` 时刻**                                   | `TodoDeadlineScheduler` 在服务端启动加载磁盘文件时，扫描所有 `status === "pending" && dueAt <= now && lastDueNotifiedAt !== dueAt` 的逾期未通知待办，立即补发一次逾期通知并标记 `lastDueNotifiedAt = dueAt`，既不漏报也不重复轰炸。          |
| **E8** | **手机紧凑端在话题卡内点击「回复此话题」的键盘遮挡问题**                              | 紧凑端（`< 600pt`）不在滚动列表内部直接弹原生输入框（避免与 `ComposerDock` / `KeyboardTranslateView` 偏移打架），点击卡底「回复此话题」后自动聚焦底部主 `Composer` 并挂载绿色 `正在回复话题：… [✕]` 上下文条，发送体验与飞书移动端完全一致。 |
| **E9** | **连接旧版服务端（无新增 `server_info.features.*`）**                                 | 话题卡 UI 与本地已读照常工作；卡底追问自动回退普通主控带引用提问（复用既有 `createQuoteAttachment`）；新建服务端持久待办入口显示清晰提示「请更新 Paseo 宿主以启用跨端待办与到期提醒」。                                                      |

---

## 7. 分轨验证与验收矩阵

严禁在本地运行全仓 `npm test`；各轨仅运行所改文件对应的定向 Vitest 用例（`--bail=1`），并在收口时执行 `typecheck`、`lint`、`format:check`：

### 7.1 协议与后端定向验证（`sol 助手`）

1. **协议与客户端构建校验**：
   - `npm run build:client`
   - `npx vitest run packages/protocol/tests/validation/ws-outbound.test.ts packages/client/src/daemon-client.test.ts --bail=1`（验证 `zod-aot` 编译通过、单函数 `< 1 MB`、旧消息兼容与新 RPC 序列化正确）。
2. **服务端新增与扩展定向测试**：
   - `npx vitest run packages/server/src/server/authorization/index.test.ts --bail=1`（验证所有新增 RPC 已完整登记于 `operation-permissions.ts`）。
   - `npx vitest run packages/server/src/server/agent/agent-messages/delivery.test.ts packages/server/src/server/task-ledger-rpc.test.ts --bail=1`（验证 `taskId` 信封透传、按 `taskId` 局部 `flushInbox` 不影响其他话题 30s 计时器、`rootMessageId/leadAgentId` 映射）。
   - 新增并运行 `packages/server/src/server/topic-threads/reply-router.test.ts`（覆盖直连活跃一级负责人、`@主控` 显式覆盖、无负责人回退主控、已归档负责人回退主控四条路径）。
   - 新增并运行 `packages/server/src/server/topic-read-state/store.test.ts`（覆盖单卡标已读、标回未读、`markAll` 水线快照防吞新消息、以及 `markAll` 不修改待办与 `DurableItem`）。
   - 新增并运行 `packages/server/src/server/todos/deadline-scheduler.test.ts`（使用假时钟验证提前提醒、到期推送、重启补发防重、`snoozedUntil` 顺延改期与远期超大时间戳防溢出）。

### 7.2 前端定向验证（`neon 助手`）

1. **话题投影、已读与待办模型单测**：
   - 新增并运行 `npx vitest run packages/app/src/agent-stream/topic-card/model.test.ts packages/app/src/todos/model.test.ts --bail=1`（验证多并发乱序按 `taskId` 归卡、历史旧消息无 `taskId` 回退归卡、未读分割线定位、待办逾期置顶排序）。
2. **界面组件与浏览器交互测试**：
   - 新增并运行 `npx vitest run packages/app/src/agent-stream/topic-card/topic-thread-card.browser.test.tsx --bail=1`（验证：首行固定渲染用户原话、子会话汇报不再渲染 `UserMessage` 右气泡、展开排查步骤接入 `useDisclosureHold`、三大分屏入口触发 `openWorkspaceTargetAtLocation(..., location: "side")`）。
   - 更新并运行 `npx vitest run packages/app/src/panels/agent-panel-inbox.browser.test.tsx packages/app/src/subagents/team-directory/team-directory.test.tsx packages/app/src/components/sidebar/sidebar-durable-items-section.browser.test.tsx --bail=1`（验证话题流下隐藏底部全局「立即汇总」横条、三页签切换、`一键已读` 保留待办与审批项）。
3. **全仓静态门禁（合流阶段必过）**：
   - `npm run build:server && npm run typecheck && npm run lint && npm run format:check`
   - 核验 `git status --short packages/app/src/stores/workspace-layout-storage.ts` 改动内容与任务开始前完全一致（零触碰保护文件）。

---

## 8. 潜在阻塞项甄别结论（零前置阻塞，可直接启动并行开发）

经逐项对照产品语义、协议兼容性与安全权限边界，**当前不存在阻碍 `sol 助手` 与 `neon 助手` 立即进场开发的阻塞性问题**：

- **已自主拍板并内置可配置常量的工程细项（无需打扰用户，开发完成后随实机体验自然验收即可）**：
  1. 话题卡进入聚焦视口自动推进已读水线的停留阈值默认设为 `1500ms`（集中定义于 `TOPIC_VIEWPORT_AUTO_READ_MS` 常量）。
  2. 新建带截止时间的待办时，默认提醒策略设为「到期准点推送」（表单内提供一键勾选「提前 15 分钟提醒」）。
  3. 待办到期时服务端默认仅发送跨端系统通知并置顶高亮，**不默认在无人值守后台自动唤醒大模型执行**（用户在卡片或通知中点击 `[🤖 交由主控跟进]` 时才显式触发模型调用，严守成本与写操作授权边界）。
