# Paseo 免点进主控工程详设

基线提交 `889c4c76a3de80e5035b04c185b205c12d651fc9`。第一节是源码静态核对，第二节起均为拟议实现，文末的测试和实机检查是实施后的验收计划。

目标是在已有工作区主画布完成发问、查看分工和进展、回应权限、补充指令、查看结果及验收。桌面可在侧边查详情，手机可进入详情再回到原卡。主控汇报和专员过程可在完整时间线追溯。界面和验收以同目录的产品方案及其 12 张原型为参照。 [产品方案与图索引](zero-drilldown-main-control-plan.md)

## 1. 指定提交的现状

| 能力               | 已有实现与边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 统一工作台         | 主控面板已接入 `TopicStreamList`，话题流与时间线使用 `useTopicStreamMode`。主控团队树与专员详情沿用工作区页签，`openSubagentFromTopic` 默认从同主机工作区侧边打开，并记住返回话题。返回记录按目标会话索引，同一专员从不同卡进入时有覆盖边界。 [agent-panel.tsx](../../packages/app/src/panels/agent-panel.tsx#L1962)、[topic-stream-mode-control.tsx](../../packages/app/src/agent-stream/topic-card/topic-stream-mode-control.tsx#L73)、[open-from-topic.ts](../../packages/app/src/subagents/open-from-topic.ts#L25)                                                                                                                                                                                                                                |
| 话题地址和归属     | `TopicThreadStore` 维护话题首问、跟帖、拍板和明确归属。独立的 `TopicDelegationStore` 用工作区、接收主机及会话、派发 `messageId` 识别派发，记录启动、回合与回报，合并为 `TopicAnchorSummary.delegations`。`readDelegationScope` 与 `findDelegationForReport` 可使用回合证据。该基线没有名为 `delegationId` 的线协议字段。 [store.ts](../../packages/server/src/server/topic-threads/store.ts#L527)、[anchors.ts](../../packages/server/src/server/topic-threads/anchors.ts#L26)、[topic-delegation.ts](../../packages/server/src/server/agent/tools/topic-delegation.ts#L69)、[paseo-tools.ts](../../packages/server/src/server/agent/tools/paseo-tools.ts#L5022)、[paseo-tools.ts](../../packages/server/src/server/agent/tools/paseo-tools.ts#L7757) |
| 跟帖路由和证据     | `createTopicReplyRouter` 校验主控、话题和目标，`TopicThreadStore.begin` / `getDelivery` 保留尝试与重试记录。`createTopicPromptDispatcher` 使用 `idleOnly: true`，遇忙等待，以跟帖 `clientMessageId` 和本轮 `turnId` 捕获回复及完成。通用 `steerOrReplaceActiveTurn` 可以回退到中断替换，有受控 `admitSteer` 时则返回未接纳。跟帖现有 `status` 是 `queued/running/completed/error`。 [reply-router.ts](../../packages/server/src/server/topic-threads/reply-router.ts#L863)、[agent-prompt.ts](../../packages/server/src/server/agent/agent-prompt.ts#L156)、[agent-manager.ts](../../packages/server/src/server/agent/agent-manager.ts#L10353)                                                                                                        |
| 权限               | `AgentManager.respondToPermission` 查当前 pending 集合、阻止并发响应及主控越权写入，并处理部分会话代次标识。`Session.handleAgentPermissionResponse` 按现代/旧客户端分别提供请求回执或观察事件，`respondToPermissionAndWait` 按会话和请求标识等待。卡预投影 `attachExternalCollections` 的权限按参与者或最后一张卡归位，`AgentPanel` 输入只筛当前会话，独立权限节点仍可显示在流底部。基线未给话题卡提供完整的委派和权限请求精确关联。 [agent-manager.ts](../../packages/server/src/server/agent/agent-manager.ts#L10847)、[session.ts](../../packages/server/src/server/session.ts#L8355)、[daemon-client.ts](../../packages/client/src/daemon-client.ts#L8423)、[model.ts](../../packages/app/src/agent-stream/topic-card/model.ts#L2007)             |
| 回报、拍板与时间线 | `report_to_parent` 走直属父会话，`dispatchFinishReport` 使用回执和委派证据。符合条件的显式回报可经静默台账进入卡。`createTopicDecisionService` 已协调持久事项和任务阻塞，含版本、任务代次和续跑校验。卡已能折叠过程和长历史。完整时间线 `AgentSourceHeader` 和 `collapseTurns` 已被来源行和回合摘要复用。 [websocket-server.ts](../../packages/server/src/server/websocket-server.ts#L4102)、[decide.ts](../../packages/server/src/server/topic-threads/decide.ts#L252)、[topic-thread-card.tsx](../../packages/app/src/agent-stream/topic-card/topic-thread-card.tsx#L771)、[view.tsx](../../packages/app/src/agent-stream/view.tsx#L1157)、[turn-collapse/model.ts](../../packages/app/src/agent-stream/turn-collapse/model.ts#L146)                |
| 已读和能力         | `TopicReadStateStore`、`handleTopicReadRequest`、`coversFinishedAttention` 及客户端 `useTopicViewportRead` 使用已读水线。服务端和 SDK 已声明 `workspaceTopicThreads`、`workspaceTopicReadState`、`workspaceButlerV1`。 [topic-read-state/requests.ts](../../packages/server/src/server/topic-read-state/requests.ts#L34)、[attention.ts](../../packages/server/src/server/topic-read-state/attention.ts#L186)、[use-topic-viewport-read.ts](../../packages/app/src/agent-stream/topic-card/use-topic-viewport-read.ts#L43)、[client-capabilities.ts](../../packages/protocol/src/client-capabilities.ts#L63)                                                                                                                                          |

三代方案按当前代码取舍。统一工作台方案提供唯一主控、侧聊和团队树的容器边界，本次复用，独立 Git 工作台留在原范围。飞书式话题流的产品稿与工程稿提供话题卡、三页签、跨端已读和待办，本次延用既有交互入口，权限和报告的写入只接受精确归属。波次 4 提供静默台账、冲突、持久事项和自包含首问，基线已能复用这些底座。历史稿中“尚无静默回报或拍板”“根据最后一个参与者归卡”等判断按上表更新。 [统一工作台](unified-workbench-and-git-panel-plan.md)、[话题流产品稿](main-control-topic-and-stream-redesign-plan.md)、[话题流工程稿](main-control-topic-and-stream-redesign-engineering-spec.md)、[波次 4 详设](wave4-global-butler-engineering-spec.md)

## 2. 话题身份、隔离与协议

### 2.1 服务端身份和投影

| 对象     | 键、来源和约束                                                                                                                                                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 话题     | `(serverId, workspaceId, mainAgentId, canonicalTopicKey)`。由 `TopicThreadStore` 的首问与原任务记录校验当前主控。沿用 `msg:<rootMessageId>` 和 `task:<taskId>`，只有同一主控、同一首问和经校验的原绑定可归并。归并维护旧地址映射，稳定行标识及幂等记录保留。手工展示归属不改变执行权限或权限请求归属。              |
| 派发     | 话题内的 `delegationId` 是基于现有派发不可变身份生成的稳定不透明标识，例如对字节长度编码的版本、工作区、接收主机、会话和派发 `messageId` 做散列。沿用 `TopicDelegationStore.admit` 记录并校验归属，普通同卡的人类指令使用自己的操作 ID。重连、任务晋升、同一次派发的恢复保留该 ID。真正重试创建新派发并链接原记录。 |
| 回合     | `(targetServerId, targetAgentId, sessionGeneration, turnId)`。会话代次由服务端分配并在提供者重建时轮换，当前回合可包含多个输入。回执与投影以 `topic + delegationId + turn` 联合验证，接受后保存真实回合。旧记录只有确定的回合绑定时才发布可操作信息。                                                               |
| 权限     | `(topic, delegationId, turn, sourceRequestId)`。`sourceRequestId` 定义为宿主权限事件已经规范化的请求 ID，匹配现有直接入口的 `request.id`，无需向端上提供服务商内部 ID。代次和决策版本需要一并校验。模糊、未绑定和独立会话请求保留原权限入口。                                                                       |
| 人类输入 | `requestId` 关联一次传输，`clientMessageId` 关联用户重试，`operationId` 关联持久接纳和回执。相同用户身份、作用域和负载的重放返回原操作，负载或路径冲突提供明确错误。保存规范化输入摘要供比对，文本、附件和权限细节沿用现有存储与可见性规则。                                                                        |

在 `AgentManager.getTurnTopicAttribution`、委派派发和权限事件接入点记录来源。当前回合的已验证归属是唯一的可操作来源。完整时间线、卡片、待处理面板、通知都引用同一条服务端记录。代理标签、当前聚焦卡、原始文本、消息抵达顺序、专员最近参与的话题仅可用于显示诊断。无归属证据的回报保留在原时间线或待归属入口。

同一专员先处理 A 再处理 B，服务端保留各自的 `delegationId`、回合范围和投递队列。A 的迟到回报可以归 A，A 的权限响应只能命中尚有效的 A 请求，A 的追加指令在 B 运行时排队。卡片只取已核验的本话题消息及允许引用的证据。运行层复用 `agent-messages/delivery.ts` 的 `isDirectRiderBlocked` / `selectDirectRiders`，以及 `AgentManager.getTurnTopicAttribution`，维持批量输入和输出归属的隔离。服务商是否能隔离自身会话上下文需要逐个验证。跨话题切换不得把 A 的附加上下文、会话级放行或进度证据沿用给 B。确认无法安全重绑时走隔离的新会话或提示用户，保留原卡和原时间线。跨主机场景先显示已授权的摘要和详情入口，卡内写入仅在目标主机能共同校验委派、权限和回执时开放。

### 2.2 拟议线协议

在 `messages.ts` 新增可选 `server_info.features.workspaceTopicControlV1`，`client-capabilities.ts` 新增 `CLIENT_CAPS.workspaceTopicControlV1`（线值 `workspace_topic_control_v1`）。SDK 在 `connection/index.ts` 声明默认能力，`DaemonClient` 登记相关类型、按请求关联应答并接手订阅。主机端支持与客户端观察支持分别协商，`WebSocketServer` 的直连和路由来源都按能力、权限及订阅范围筛事件。

下表规定新增消息。请求用顶层字段，应答和事件使用 `payload`。各应答携带原 `requestId`，错误走有字面标签的结果分支。共用 `TopicScope` 为 `workspaceId/mainAgentId/topicKey`，可附 `taskId/rootMessageId` 一致性校验。 `serverId` 来自所连接的宿主，目标地址由宿主从派发反查。

| 名称                                                          | 请求、应答与作用                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.topic.control.list.request/response`               | 请求包含 `workspaceId/mainAgentId`，可选 `topicKey` 与 `cursor`。返回范围内的 `snapshotEpoch/revision`、已授权话题分页、下页游标。每话题包含有界的委派状态、结论、权限、里程碑及送达进度。首屏和重连可校验上一轮分页的版本，过期游标从新快照开始。                                                                                                                                                                |
| `workspace.topic.control.target.resolve.request/response`     | 请求含 `TopicScope/intent` 与可选的 `explicitDelegationId`。返回由宿主核实的 `recipient`、`routeRevision`、允许的意图及运行中目标的 `turnId/sessionGeneration`。仅解析与展示目标，此请求不提交动作。                                                                                                                                                                                                              |
| `workspace.topic.control.input.request/response`              | 共用 `TopicScope/delegationId/clientMessageId/routeRevision`。按 `intent` 选择 `queue`、`steer` 或 `interrupt_confirmed`。`queue` 提交文本和可选附件，只在空闲时开新轮。`steer` 提交文本和预期 `turnId/sessionGeneration`，能力及当前轮都核实后才可无打断送达。`interrupt_confirmed` 带预期轮次、代次及原排队 `operationId`，升级同一条已保存输入。应答携带输入回执或 `steer_unavailable/target_changed` 等状态。 |
| `workspace.topic.control.stop.request/response`               | 请求含 `TopicScope/delegationId/clientMessageId/expectedTurnId/expectedSessionGeneration`。只接受用户确认过的停止本轮动作。返回独立 `operationId`、目标轮次和 `accepted/stopped/stale/denied/unknown`，其中 `stopped` 需要目标轮的终止证据。                                                                                                                                                                      |
| `workspace.topic.control.withdraw.request/response`           | 请求含 `TopicScope/delegationId/clientMessageId/queuedOperationId/expectedRevision`，用原输入的修订与领取状态做事务校验。返回 `withdrawn/already_withdrawn/too_late/stale/denied/unknown` 和原输入回执。仅能撤回尚未交接的排队输入，交接或正在确认交接时保留原操作。                                                                                                                                              |
| `workspace.topic.control.evidence.get.request/response`       | 请求带 `TopicScope/delegationId/targetServerId/targetAgentId/turnId/sessionGeneration/evidenceId/evidenceRevision`。按可见权限返回该版本的正文、结构化摘要或证据条目，及同一版本的分页游标。查不到精确版本时返回 `unavailable`，权限不足时返回 `denied`。                                                                                                                                                         |
| `workspace.topic.control.permission.respond.request/response` | 包含 `TopicScope/delegationId/turnId/sessionGeneration/sourceRequestId/expectedRevision/clientMessageId`，选择已发布的动作 ID，允许填写当前问题所需的经校验答案。返回 `applied/already_resolved/stale/denied/unknown` 等有标识结果及对已授权请求的权威状态。                                                                                                                                                      |
| `workspace.topic.control.subscription.set.request/response`   | 请求包含 `workspaceId/mainAgentId/subscriptionId/active`。宿主在来源内登记或移除订阅，应答携带观察纪元和当前修订号。客户端先登记，再读取快照，使用纪元和修订号合并并发推送。断线和来源销毁释放订阅。                                                                                                                                                                                                              |
| `workspace.topic.control.updated`                             | 限定工作区和主控的已授权订阅，沿用现有逻辑来源的订阅所有权。事件包含 `subscriptionId`、`snapshotEpoch`、`revision`、`topicKey` 和需要刷新的对象标识。事件唤醒同一范围的读回，短批合并。断线、缺页或订阅替换走快照恢复。                                                                                                                                                                                           |

快照的最小结构如下。字段名供 A/B/C 对齐，所有标识与序号按宿主生成的值回传。

| 类型                         | 字段和含义                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TopicControlSnapshot`       | `workspaceId/mainAgentId/snapshotEpoch/revision/topics/nextCursor`。话题按稳定顺序分页。推送跳号时重读受影响范围。移除或失去权限后先清理旧缓存再重读。                                              |
| `TopicControlView`           | `scope/revision/delegations/inputs/permissions/milestones/reportCoverage/acceptance`。列表长度设上限。历史正文和报告明细通过已授权时间线读取。                                                      |
| `TopicControlInputReceipt`   | `operationId/clientMessageId/delegationId/recipient/deliveryState/reason?/turn?/evidence?/revision`。保存状态证据与时间。独立停止的应答只记录取消动作与指定轮终止，独立撤回应答反映原排队项的状态。 |
| `TopicControlPermissionView` | `delegationId/turn/sourceRequestId/revision/state`。有资格回应的来源额外取得提供者声明的动作与渲染所需的最小请求对象。响应结果按成功、已解决、过期、拒绝和未知区分。                                |
| `TopicControlConclusion`     | `delegationId/turn/resultKind/evidenceRef/preview?`。`resultKind` 区分最终正文、同轮摘要、回报摘要、缺失及尚未核实。`evidenceRef` 包含目标主机、会话、同一回合和固定版本，打开时再加载长正文。      |

主控首问、旧端普通回复继续沿用已有入口。缺少经验证的当前负责人绑定时，普通回复按原契约回主控。新端先解析并显示真实收件人、话题和意图，再提交已显示目标的修订。历史 `anchor.leadAgentId` 用于显示历史负责人。直发需要当前任务绑定或经核实仍可接收该话题的派发记录。`routeRevision` 绑定来源权限、话题、意图及已显示的接收者。宿主在接纳及交接时再次核对。目标变化时保留草稿和原回执，由用户选择等待、改交主控或重新选人。显式点名始终拒绝自动转投。 [现有普通路由](../../packages/server/src/server/topic-threads/reply-router.ts#L152)

在运行中的主控回合可经同一解析入口获得只用于输入与观察的稳定目标。宿主先核实该回合的首问归属，该目标不纳入必需专员报告集合。

命令结果区分已接纳、可恢复失败和未知结果。事件只发布必要引用，阅读正文或权限细节由带权限的快照或时间线提供。 `workspace.read` 控制进度与结论读取，权限动作数据及变更应答需要该来源可执行 `workspace.write`，服务端的工具角色约束继续适用。只读来源可见“等待处理”和原上下文入口，具体敏感字段按已有可见性规则裁剪。授权在 `operation-permissions.ts` 和 `Session` 入口落位，变更前在执行目标上复查。

### 2.3 兼容和验证器

新端连旧宿主保留话题跟帖、完整时间线、专员详情和现有权限处理入口。新控制区只在 `workspaceTopicControlV1` 可用时挂载，能力缺失时用同一处提示更新宿主。用户可继续使用原入口。旧端连接新宿主继续使用现有 RPC 和既有字段，新事件按客户端能力门控。存量枚举成员与含义保留，新增数据使用可选结构或新消息。兼容注释在对应判断旁按发布版本和移除日期填写。 [协议兼容](../protocol-compatibility.md)、[RPC 命名](../rpc-namespacing.md)

向 `SessionInboundMessageSchema` 和出站消息联合注册类型，校验纯结构。可区分分支使用 `z.discriminatedUnion`，避开线协议上的 `.transform()`、`.catch()`、`.preprocess()` 和大容器默认值。消息各自生成验证函数，沿用 `ws-outbound-envelope.ts` 的标签分发和 `ws-outbound.ts` 验证边界。由 protocol 生命周期运行 `scripts/generate-validation-aot.mjs`，生成文件按仓库规则忽略。定向测试覆盖新消息、旧形状、无能力时不收到新标签、有能力时收到、会话来源隔离、无效分支和单函数 1 MB 上限。 [协议验证](../protocol-validation.md)、[ws-outbound.test.ts](../../packages/protocol/tests/validation/ws-outbound.test.ts)

证据版本保存内容校验值和来源定位。仅当底层记录可按旧版本读取或有保留的最小快照时，宿主才发布可打开的证据引用。服务端新增独立的工作区控制记录文件，沿用 `writeJsonFileAtomic` 与按工作区串行的写法。原来的话题、委派和任务文件继续承载原有数据。控制记录存操作、权限接纳和最小索引，在运行事件稳定落盘后才广播。展示由三处原记录和控制记录投影，不把全量时间线复制进工作区快照。需要恢复的操作保留至完成、关闭或人工确认，清理时继续保留足以拒绝重放的回执。已接受但确认丢失的写入由同一操作回查，不能证明未执行时进入“结果待确认”。

## 3. 补充指令、权限与验收

### 3.1 排队 → 送达 → 生效

```mermaid
stateDiagram-v2
    [*] --> Queued: 宿主持久接纳
    Queued --> Delivered: 服务商接纳并匹配输入和回合
    Delivered --> Effective: 同一输入的执行证据
    Queued --> Queued: 等待已选接收者空闲
    Queued --> Unknown: 已交接但结果未知
    Delivered --> Unknown: 回合结束且缺执行证据
    Unknown --> Delivered: 对账找到接纳证据
    Unknown --> Effective: 对账找到执行证据
    Queued --> Failed: 明确拒绝
    Queued --> Withdrawn: 比对修订并撤回未交接输入
```

| 用户可见状态 | 服务端证据与呈现                                                                                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 排队         | `input` 返回持久接纳、目标和排队位置或原因。表单保存前显示“正在发送”，网络超时用原 ID 回查。开始与服务商交接时仍保留排队状态。                                               |
| 已送达       | 服务商确认插话已接纳，或新回合确认启动。投递输入标识必须与该操作匹配。既有跟帖的 `onHandoff(true)` 只作为交接起点，`onStarted` 和 `recordAcceptedSteer` 是待采用的证据入口。 |
| 已生效       | 普通追问须收到与该输入关联的回复。纠偏须收到提供者确认已消费该输入，或明确关联输入的行动或回复。只有接纳、回合仍在运行或时间经过时，维持“已送达”。交付完成仍单独显示。       |

`deliveryState` 独立于既有跟帖及委派的 `status`。明确失败、撤回、过期和无法确认用独立原因显示。单调修订防止推送乱序造成状态倒退。重启后先查真实投递证据与保留回执，未交接的队列可继续，已进入不确定交接的操作只恢复观察。用户确认新一轮尝试时，以新操作引用原记录。

- 普通回车提交 `queue`，复用 `idleOnly` 和空闲接纳。用户另点“现在纠偏”才提交 `steer`。服务商适配器须确认真能无打断插话，当前回合、代次、话题和委派也须匹配。投递走 `agent-prompt.ts` 的受控 `admitSteer` 分支。`canSteer` 只提供候选能力。启动中、待权限、换轮或服务商明确拒绝时，界面保留草稿并给出排队或确认中断选项。普通追问的生效证据是匹配该输入的回复，纠偏需要该输入已经被执行或采纳的证据。
- 用户选择“中断当前回合并发送”时，确认层显示当前话题、专员、轮次和对未提交输出的影响。服务端在同一会话执行队列内核对目标和原排队项，再中断并发送。换轮后要求重新确认。仅停止本轮走独立 `stop` 消息，在 `AgentManager.cancelAgentRun` 的执行队列内比对目标后停止。保留已经执行的变更与独立的排队项。
- 按目标串行消费并保留同一话题提交顺序。撤回与服务商交接使用同一串行领取。撤回先成功时，该输入结束。交接先领取时，返回已过撤回边界或结果待确认。归档、重置或授权变化时复查排队项。故障恢复先读原操作，有明确需要重发的情况再建立关联的新操作。
- 紧凑端沿用主输入框的回复上下文条，显示发送前核实的目标、保留草稿并可退出。普通追问可使用显示为“回复主控”的旧路由。显式目标失效后的选择由用户确认。

### 3.2 权限双端幂等与会话放行边界

卡内权限行与专员面板复用 `PermissionRequestCard` 的动作、问题答案和展示规则。卡操作依赖经过核验的独立控制投影，替换 `attachExternalCollections` 的猜测路径。新旧入口同时出现时，两处读取同一规范化请求状态。 `daemon-client.ts` 以源请求键统一提交、锁按钮和回读，页面卸载后保留进行中的操作身份。端上只有权威结果回来才替换为“已允许”“已拒绝”或“请求已过期”。前台等待超时先对账，保留重新查看原请求入口。

服务端在 `Session.handleAgentPermissionResponse`、新的话题入口及适用的 `respond_to_permission` 服务适配层汇入同一权限响应服务。以下逻辑在 `AgentManager.respondToPermission` 的当前会话校验旁落位。

1. 校验来源用户及会话 `workspace.write`、目标角色、有效请求、动作原值、代次与修订。已知话题权限核对目标与 `topic + delegationId + turn + sourceRequestId`。旧请求照常以目标与规范化源请求查找，主控写入限制和服务商约束继续生效。
2. 按规范化源请求做原子领取并记录选择。相同动作和答案的重放返回原结果。并发同意与拒绝只有一次能交给服务商，另一端得到已决定或仍在确认的权威状态。不同用户能否看到动作详情仍由当前授权决定。
3. 服务商调用成功并持久记录后发布结算。失败前可证明未交接时解除领取以供重试。崩溃、超时且已交接时读取服务商证据，不能对账则保留未知。切换会话或请求失效时使旧按钮过期，迟到事件只能修正原记录。
4. 有些服务商权限答复返回 `followUpPrompt`。现有 `respondToAgentPermission` 会用 `replaceRunning` 启动它。话题路径为该续跑继承原派发及操作证据，对当前回合做严格接纳。若目标已切换则按原地址排队或报告失效。批准成功和续跑生效分别显示，续跑只写一次。

“允许一次”只批准这一条请求。“拒绝”只走动作声明的范围，任何中断效果需明确展示。“本会话允许”只在服务商确实声明可控的会话级动作，且当前代次是持续绑定到同一话题的专用会话时出现。界面说明所放行的类别及持续期限。跨话题共用且无法撤销的会话只提供一次性动作，切换需使用干净的会话；专员仍可保留同一角色和历史入口。永久批准、切换会话模式、关闭权限检查没有卡内映射。旧会话入口若存在范围更广的合法动作，也须遵守既有权限规则和话题隔离，不能隐式为其它话题继承授权。

### 3.3 收齐报告和用户验收是两条轴

`TopicDelegationStore` 的登记、结束和显式报告，`dispatchFinishReport` 的直属回报收据，以及 `WorkspaceTaskLedgerStore` 的任务状态分别保留。预期报告集合来自话题内标为必需的派发，主持者重新分派时为集合生成新修订，明确替代旧派发并留下历史。普通辅助问答默认不加入。并行派发显示“已收 2/3”，以派发和验收所认定的报告类型计数。同一报告的静默台账与时间线镜像合并。阻塞回报、空结果、结束无回报和取消分别显示，不能冒充完成报告。所有必需报告收齐可以让主控整理交付，沿用现有静默回报与必要唤醒边界。

人工验收沿用 `request_human_decision(kind: "acceptance")`、`DurableItemStore` 和 `createTopicDecisionService`，提交明确的交付版本、话题证据和授权者动作。卡内以独立栏显示未请求、待验收、已接受、要求补充，持久事项及任务执行状态各自更新。一轮多方报告收齐不会自动生成用户同意，用户同意也不会伪造缺少的报告。旧验收处理前复核当前交付版本和事项修订，对已经替换的交付展示历史。通过现有全局待我处理入口和侧栏保留待验收发现能力。

## 4. 卡面、完整时间线和导航

### 4.1 两级折叠与输出不足

| 层级       | 话题流                                                                                                                                         | 完整时间线                                                                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 折叠       | 卡显示首问、运行阶段、待处理、最新结论预览与报告计数。未看正文的未读标识保持。                                                                 | 在来源位置沿用 `AgentSourceHeader`。来源行显示派发者、专员及话题回跳。头部待操作不会藏到过程内。                                                                             |
| 第一级展开 | 默认展开最终结论。主控最终答复与专员最终答复分别署名，同一派发只保留一份正文明细入口。运行中显示确证的阶段与正在输出，流式文本结束前仍标草稿。 | `AgentSourceHeader` 后默认显示本轮最终结论，再提供次级条。主控经合流生成的文本按主控本轮渲染。保持原始时间顺序和时间线分页。                                                 |
| 第二级展开 | “Report to parent”“思考”“工具”是独立次级条，显示类型与数量，分别展开。等待中的权限或拍板在卡尾保留。                                           | `turn-collapse/model.ts` 的回合范围定义次级明细。`summary-line.tsx` 和 `view.tsx` 使用同一来源及投影，展开后可定位原工具证据、思考及回报文本，仍遵守原生内容权限和已有脱敏。 |

桌面证据侧抽屉和手机底部抽屉使用同一个只读证据入口。打开时固定 `topic + delegationId + turn + evidenceId + evidenceRevision`，整个浏览及分页持续读取这一版本。每次读取由证据所属主机检查当前 `workspace.read`、记录可见性和同轮归属，跨主机还须满足路由权限。敏感权限载荷继续按既有规则裁剪。撤权立即清理已打开的缓存。缺失、过期或无法证明归属时显示“证据不可用”。读取新版本需要由同一张卡明确重新打开。抽屉关闭后回到原卡、原行、原滚动位置和焦点。

在卡内 `projectTopicUnits` 先建立精确派发关系，再生成可显示内容。完整时间线从已验证的时间线行及控制投影查同一组键。默认状态和焦点在 `topic-stream-view-store.ts` 分开保存，一级键使用规范话题及派发或稳定回合行 ID，二级再附明细类别。沿用 `useDisclosureHold` 和稳定行标识，按需加载次级详情。折叠变化维持滚动锚点与键盘焦点，紧凑端和桌面都提供明确的按钮状态。 [时间线折叠](../agent-stream-disclosure.md)、[话题状态存储](../../packages/app/src/stores/topic-stream-view-store.ts#L111)

投影仅用当前已验证回合。首选本轮完整最终答复，其次用同轮经核实的完成摘要。如本轮没有正文，允许以该轮显式回报摘要保底，标注“本轮回报摘要”，完整工具回执仍保留在次级条。摘要和正文同时存在时只把正文作为结论。无有效正文、摘要或回报时显示“执行已结束，尚未收到结论”。区分“仍在读取同轮数据”和“读取完整仍无结果”，后者可查看原回合或请补交结论。补交将新回复精确关联到原派发及空结果，原回合的实际结果保留，补交内容在卡内替换占位。上一轮、同专员其它话题及主控的机械复述都不会冒充本轮结果。回合失败或中断时可保留部分输出并标记状态。 `createTopicPromptDispatcher` 的同轮快照和 `projectTopicUnits` 的明确回报匹配是改造入口。 [时间线同步](../timeline-sync.md)

### 4.2 运行中语义里程碑

展示“已派发”“开始处理”“等待权限”“补充指令已送达”“已提交报告”“等待其它报告”等可定位阶段。命令或工具出现须有对应证据才可描述为“正在验证”等工作语义，不能由时间、工具总数或思考内容预测百分比。未知阶段写“处理中”，过久可显示最后一次有证据的进展时间。每条记录使用 `topic/delegationId/turn/phase/evidenceId` 去重，按修订号排序，时间用于展示。重复工具增量合并。最小结构包括类别、时间及授权范围内可打开的证据引用，避免重复传输长工具输出。已完成、失败和等待互不覆盖，里程碑列表不通过轮询全量专员时间线生成。

### 4.3 从卡片打开详情及已读

“更多”收纳团队树、任务账本、分屏深聊、完整时间线和诊断，具体菜单复用 `topic-stream-mode-control.tsx` 与工作区现有菜单入口。卡片已显示的专员计数和账本入口合并。文件变更和运行服务保留原入口。宽屏用侧抽屉查证，紧凑端单层展示证据或确认框。 [工作区菜单](../../packages/app/src/screens/workspace/workspace-header-menu.tsx)

- 话题表面由 `agent-panel.tsx` 的 `TopicStreamList` 提供。卡尾包含追加、权限、验收与查看详情，完整时间线保留原入口。待办与通知复用现有工作台，点击携带精确来源，定位后可处理。
- 宽屏用 `openSubagentFromTopic` 开原工作区分屏。紧凑端用既有详情页／主区域目标，返回恢复原卡和滚动位置。返回上下文绑定每次打开的来源键与目标标签实例。多个来源复用同一个目标页签时更新该页签的返回来源，互相独立的详情实例各自保留来源。
- 主机不可达、旧版本、页签已关闭或目标已归档时，根据可访问内容退到原话题和可读的时间线。只有加载了相应页才能判定定位失败。找不到原卡则返回该工作区的主控话题流，权限变更只显示可访问的入口。跨主机用 `navigateToAgent` 和原路由权限，无工作区自动搬迁或复活归档。 [路由规范](../expo-router.md)、[打开与返回](../../packages/app/src/subagents/open-from-topic.ts)
- `TopicReadStateStore`、`topic-read/queries.ts` 与 `useTopicViewportRead` 保持权威已读水线。可见且聚焦的正文按实际观察位置推进，卡展开、只看摘要、页签跳转及后台事件不清未见正文。整体标已读仍使用客户端捕获的当前水线，延迟推送和并发新报告不被误清。
- 追加指令自身回执和重复里程碑不增加未读。新结论、需人处理的权限或验收按稳定证据 ID 单次进入注意力计算。已读与待处理独立，清红点不能批准权限或验收，回应后仍保持其它未读。用服务端有序观察位置处理新增语义事件。现有消息映射保持同一证据只计一次，重置或纪元变化以原水线规约恢复。 [已读请求](../../packages/server/src/server/topic-read-state/requests.ts)、[已读查询](../../packages/app/src/topic-read/queries.ts)

## 5. 代码所有权与发布波次

### 5.1 A/B/C 并行轨文件所有权

| 轨                 | 独占修改路径和入口                                                                                                                                                                                                                                                                                                                    | 交付边界                                                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A 协议与 SDK       | `packages/protocol/**`、`packages/client/**`。主要入口是 `messages.ts`、`client-capabilities.ts`、`connection/index.ts`、`daemon-client.ts` 及所属协议测试。                                                                                                                                                                          | 先固定能力、消息形状、SDK 入口、状态和旧端测试样本。发布类型快照给 B/C。SDK 建议提供 `listWorkspaceTopicControl`、`subscribeWorkspaceTopicControl`、`sendWorkspaceTopicControlInput`、`respondToWorkspaceTopicPermission`。 |
| B 宿主与运行       | `packages/server/**`。新增 `src/server/topic-control/` 的记录、投影和请求服务。接入 `websocket-server.ts`、`session.ts`、`authorization/operation-permissions.ts`、`topic-threads/{store,reply-router,decide}.ts`、`agent/{agent-prompt,agent-manager,permission-response}.ts` 及 `agent/tools/{topic-delegation,paseo-tools}.ts`。   | 交付授权、同专员隔离、恰当接纳、投递证据和版本对账。复用任务与待处理数据。服务商能力调整也属于 B，主控角色白名单沿用原所有权。                                                                                              |
| C 工作台与端上验收 | `packages/app/**`。包括 `agent-stream/topic-card/**`、`agent-stream/{view,source-header}.tsx`、`agent-stream/turn-collapse/**`、`panels/agent-panel.tsx`、`topic-threads/queries.ts`、`topic-read/queries.ts`、`stores/topic-stream-view-store.ts`、`subagents/open-from-topic.ts`、`i18n/domains/topic-workbench.ts` 与 app 端测试。 | 共用能力判定、请求中的状态、卡内两级折叠、详情返回及未读。B 的能力可用前用协议允许的样本覆盖呈现，随后在真实宿主验证。                                                                                                      |

根配置、共享脚本和既有方案由合流负责人串行处理。联调问题归原文件所有者，接口修改由 A 先冻结，再由 B/C 在各自范围落地。

### 5.2 Wave A 契约、Wave B 首发、Wave C 验收

| 发布波次            | 参与轨与交付                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wave A 固定契约     | A 冻结话题与执行归属、收件人预解析、权限消费、固定证据版本和各动作应答。B/C 用契约样本核对安全边界及交互。                                       |
| Wave B 并行交付 P0  | B 实现宿主权威状态和授权，C 实现卡片和完整时间线。首发同时交付同轮可读结论及空结果保底、两级折叠、就地权限和在途控制。证据需可当场核验固定版本。 |
| Wave C 完成全量验收 | B/C 完善里程碑、证据预览、未读和导航减法。A 核对新旧端和订阅兼容。浏览器和跨端验收通过后扩大开放。                                               |

分轨定义文件归属，波次定义交付先后。 [产品发布边界](zero-drilldown-main-control-plan.md#9-实施顺序与发布边界)

### 5.3 必测反例：A 已交付，B 正等待审批

同一专员已交付 A「桌面未读定位」，随后开始 B「收紧 Git 变更摘要」并挂起权限。打开 A 卡或证据抽屉只能看到 A 已交付轮及其固定证据版本。B 的权限、执行中状态、输出和回执都在 B。A 的迟到回报仍归 A 且只记一次。给 A 的普通追问排队，给 A 的纠偏或停止遇到目标已过期时返回换轮信息。显式点名失效后保留草稿，由用户选下一步。

B 的审批在桌面卡和手机专员会话同时发起相反动作，只消费一次并同步回执。若点击前已换轮，旧请求回过期。等待、撤回 A 尚未交接的输入、批准 B，以及停止 B 都要分别验收。A 的报告收齐只更新收集状态，人工验收另按 A 的交付版本结算。 [产品隔离反例](zero-drilldown-main-control-plan.md#隔离验收必须复现-a-与-b)

## 6. 实施后验证与验收

| 层级                       | 定向验证和通过条件                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A 协议与 SDK 单测          | 复用 `packages/protocol/tests/validation/ws-outbound.test.ts`、`packages/protocol/src/messages.wire-compat.test.ts`、`packages/client/src/daemon-client.test.ts`、`packages/client/src/connection/owned.test.ts`。覆盖新旧端组合、按来源能力和权限发事件、未知可选字段、下线重订阅、回执关联、交叉来源不能获得权限详情，以及 zod-aot 生成与体积门限。                                                                                                                 |
| B 宿主单测与隔离宿主端到端 | 扩展 `topic-threads/{store,reply-router,decide}.test.ts`、`agent/tools/topic-delegation.test.ts`、`agent/agent-manager.topic.test.ts`、`agent/permission-response.test.ts`、`authorization/operation-permissions.test.ts`、`websocket-server.topic.test.ts`。覆盖同专员 A 已交付与 B 待审批、任务归并、远端授权、固定证据版本及撤权、并发相反权限、会话允许边界、普通排队不调用插话、纠偏拒绝后保留草稿、确认期间换轮、停止与撤回竞争、交接去重、迟到回报及验收版本。 |
| C 投影与组件               | 扩展 `topic-card/{model,submit-topic-reply,topic-stream-list}.test.*`、`topic-thread-card.browser.test.tsx`、`topic-decision-slot.browser.test.tsx`、`source-header.browser.test.tsx`、`turn-collapse/model.test.ts`。覆盖默认折叠、仅同轮摘要、无正文无摘要、历史分页、服务端修订乱序、展开滚动保持、不可见正文和未读徽标、支持及不支持会话放行两种表现。                                                                                                            |
| 浏览器与桌面               | 在已有 Playwright 工作区测试中覆盖该交付样例，使用可控延时与断线重连。补宽屏分屏 / 窄屏详情回跳、两窗口并行审批、抽屉只读同轮固定版本及关闭后返回原位置、旧宿主单处提示、锁定焦点、批量已读与新报告竞态。Electron/macOS 留实际画面和录像，比对折叠与长流滚动。声明其它桌面系统实测状态。                                                                                                                                                                              |
| iOS / Android 实机         | 每端至少记录一个设备及系统版本，并覆盖紧凑端权限、追加与确认中断、输入法不遮操作、二级展开和从详情返回原卡。手机切后台后用桌面回应，再回手机核对结算和未读。若只有模拟器，分别标记模拟器通过及实机未运行。                                                                                                                                                                                                                                                            |
| 真实服务商验证             | 至少选一种可无打断插话、一种不能，核对接纳与执行证据。服务商行为不确定时保持排队或仅显示送达。对于宣称会话放行的服务商，检查实际作用域、重置和跨话题撤销。真实场景记录请求证据、动作次数、受影响平台和测试退出码。                                                                                                                                                                                                                                                    |

产品验收覆盖看进展、读结论、追问、纠偏或停止、审批五类。首轮至少 20 个复合任务。同一次真实用户意图跨端、重试只计一次，再按类别和平台报告样本数和结果。离开主控去专员会话确认、失败与中途退出计入分母。在主控内完成或取得可核对证据计入分子，目标至少 95%。发布硬门槛为 0 串题、0 误批、0 静默中断，任一失败即阻断开放。现有材料没有用户行为频率数据，影响排序不用于估计频率。验收只记录意图、状态、平台、耗时和匿名去重标识。 [产品 95% 验收与三条发布硬门槛](zero-drilldown-main-control-plan.md#8-95-验收与三条发布硬门槛)

A 可用 `npm run test --workspace=@getpaseo/protocol -- tests/validation/ws-outbound.test.ts --bail=1` 走已有生成脚本。文件级用例用 `npx vitest run <file> --bail=1`，App 浏览器组件走 `npm run test:browser --workspace=@getpaseo/app -- <file> --bail=1`，浏览器流程走 `npm run test:e2e --workspace=@getpaseo/app -- <spec>`。跨包声明变化用 `npm run build:server` 重建后，执行 `npm run typecheck`、`npm run lint` 和格式检查。完整套件交由已有 CI。运行浏览器和服务商用隔离宿主及临时状态目录，事先检查启动脚本配置，避开日常宿主与数据。 [测试规范](../testing.md)、[隔离宿主](../ad-hoc-daemon-testing.md)、[移动端测试](../mobile-testing.md)、[验收证据](../qa.md)

## 7. 灰度、停用与恢复

1. 先发布可读旧数据的服务端，启用只读投影并核对索引、跨卡错配和已读增量。新端启用卡内控制时，同时协商完整能力。按宿主观察接纳、送达、生效和错误，人工记录未知操作。权限数据与补充正文不进入诊断日志。
2. 出现跨话题错配、重复权限动作、未确认中断、错误生效或旧端解析失败时，关闭新增控制的接纳与事件发布。已接纳操作转为可查询或手工核查。暂停新交接，排队项保留并可明确撤回。进行中的提供者执行按原生命周期结束。旧端和旧入口继续使用原协议。
3. 通过支持回执对账的版本处理已交接但结果不明的操作。不能自动证明未执行的操作不自动重发。若需要退回旧二进制，先确认未完成队列的归属，保留独立控制记录和原话题文件。重新开启后读取旧回执，按规范化键恢复，校验同一操作不会二次交接。
4. 验收回滚用显式的宿主版本与能力开关，核对关闭后旧版完整时间线可用、既有已读与已完成验收保留、再启用后队列和回执能读回。统计处理中、未知及因过期而无法执行的条目。

本次交付为工程文档。实现、协议构建、单测、浏览器、实机和提供者行为均待实施后验证。
