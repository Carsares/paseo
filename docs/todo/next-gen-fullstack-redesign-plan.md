# 下一代 Paseo 全栈重写与并行实施方案

本方案把 22 张图拆成 6 个波次、35 条实施轨，峰值 6 轨并行。Wave 0 冻结协议、设计和样例。Wave 1 同时启动引擎、参考 Provider、桌面主窗、原生浮窗和跨端客户端。Wave 2 用真实单 Provider 跑通派单、签核、盲审和恢复。Wave 5 用签名制品重验全部反例，再提交切流决策。

图集决定用户看到什么，Rust 蓝图决定事实如何落盘和谁能改变它，本方案决定实现归属、接线顺序及门禁。本方案接替旧排期的派工编号。新仓路径待主控确定，文中命令是新仓应交付的验收入口。性能数字是目标或门槛，实测在各 Gate 留证。旧版桌面 180 MB 是图 06 的需求参考值，同机基线待采。

- 架构与原约束见 [Rust 架构蓝图](./next-gen-rust-architecture-blueprint.md)。
- 原后端派工和编号依据见 [Rust 并行工程改造与排期](./next-gen-rust-parallel-execution-plan.md)。
- 视觉及行为依据见 [22 图总目录](./next-gen-ui-ux-gallery.md)和[离线图集](./next-gen-ui-ux-gallery.html)。
- 有三处需要以本方案的产品口径落地。图 04 和 22 的「暂存」只保存草稿，只有用户明确选择发送或排队的消息才可进入重连发件箱。图 15–17 的三张设置主视图保留图中的六个侧栏入口。Provider 出厂项沿图 15 和旧排期的六类，旧版其余 Provider 在迁移预览中逐项标明，并保留可读取历史。

## 1. 总体架构与设计冻结

```mermaid
flowchart LR
    Gallery["22 图与 tokens.json"] --> Desktop["Tauri 2 + Web React"]
    Gallery --> Mobile["SwiftUI / Jetpack Compose"]
    Gallery --> Panel["原生非激活审批浮窗"]
    Proto["proto3 / Buf 描述镜像"] --> Web["@paseo/proto-web + Golden Mock"]
    Proto --> Core["prost / paseo-client-core"]
    Desktop --> Web
    Panel --> Core
    Mobile -->|"UniFFI"| Core
    CLI["Rust CLI"] --> Core
    Web --> Link["本机受保护套接字 / 安全直连 / Noise NK 中继"]
    Core --> Link
    Link --> Engine["Rust 认证、语义权限与领域命令"]
    Engine --> Ledger["SQLite WAL 单写者：事实、回执、外发箱、水位"]
    Ledger --> Projection["摘要 / NeedsInputBlocker / 游标订阅"]
    Projection --> Link
    Ledger --> Blob["SHA-256 证据对象仓"]
    Engine --> Provider["Rust 适配器 / 无状态 Node/TS Provider Host"]
    Engine --> Tools["独立 Rust PTY / 文件观察 / Git 三车道 / 进程"]
    Engine --> Extension["沙箱扩展 / Forge / Hub / 服务预览"]
    Projection --> Push["APNs / FCM 不透明唤醒"]
```

### 1.1 新仓目录与装配边界

```text
paseo-next/                         # 独立仓。现仓只用于取证和导出
├── proto/paseo/v1/                 # 公共、Provider、PTY、扩展契约
├── crates/                        # Rust crates，逐轨实名见 §5
│   ├── paseo-engine/              # 主控独占，生产进程入口和装配
│   ├── paseo-protocol/            # prost 生成、帧与共享协议类型
│   ├── paseo-ports/               # 冻结端口、事务和装配接口
│   ├── paseo-engine-base/         # SQLite 唯一写连接、事件与对象仓
│   ├── paseo-ledger/              # 工作区、话题、主控、任务、派发
│   └── paseo-client-core/         # Rust 客户端复制与动作语义
├── sidecar/provider-host/         # 无状态 Node/TS 宿主与厂商 SDK 适配
├── apps/
│   ├── desktop/{web,native}/      # 纯 Web React 与 Tauri 2 原生宿主
│   ├── ios/                      # SwiftUI、通知与 ActivityKit
│   └── android/                  # Compose、FCM 与 Live Updates
├── packages/
│   ├── design-tokens/            # 唯一设计令牌源
│   ├── proto-web/                # @paseo/proto-web
│   └── contract-fixtures/        # Golden Fixture 与 WebSocket Mock
├── extensions/                   # Forge、Hub、安全隔离和可选适配
├── contracts/ / ci/              # 编号、路径所有权、装配与验收注册
├── tools/ / qa/ / ops/cutover/    # 验收驱动、证据、迁移和切流演练
└── Cargo.toml / Cargo.lock / pnpm-workspace.yaml / pnpm-lock.yaml
```

每台主机只运行一个领域写入进程。工作区是授权和日常控制边界，`workspace_id` 与路径解耦，每个工作区只有一个逻辑主控。项目可以没有工作区，多仓工作区有显式的检出记录。专题用 `topic_id`，任务用 `task_id + generation`，派发用 `dispatch_id + dispatch_prompt_id`。运行实例、回合和厂商会话各有独立身份。关闭界面标签仅影响界面，归档和终止是各自的领域命令。单机单调序号的所有者为各自 `host_id`，跨机聚合按资源所属主机读取事实，使用稳定的展示排序。

### 1.2 设计令牌的唯一源

`packages/design-tokens/tokens.json` 由 W0-B 独占，冻结命名、数值和用途，生成 CSS 自定义属性、Swift 常量、Kotlin 常量和原生浮窗资源。Web、原生端、浮窗只消费生成结果。对照以源 PNG 和图册说明为准。图集网页自身的装饰样式不参与产品取样，系统菜单栏、锁屏、设备外框和 10 号图遮罩按场景分别处理。

| 令牌                                                                       | 冻结值                                                                    | 使用位置                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `bg.canvas` / `bg.surface` / `bg.panel` / `bg.selected` / `border.default` | `#141716` / `#181B1A` / `#1E2120` / `#272A29` / `#363B39`                 | 全局背景、内容面、抽屉/卡片、选中面、分隔线                                         |
| `fg.accent` / `bg.primaryAction`                                           | `#7CCBA0` / `#20744A`                                                     | 当前焦点、可信成功反馈、主要动作底色。常规完成用文字                                |
| `fg.info` / `fg.attention` / `fg.danger`                                   | `#9DBBD2` / `#D1A77A` / `#D8847B`                                         | 状态信息、需人处理、高危/失败。颜色与文字/图标同时表达                              |
| 桌面布局                                                                   | 两行各 `36px`，左栏 `214px`，折叠副栏 `58px`，右抽屉 `422px`，脚栏 `28px` | `1440×900` 展开态以图 01 为标准。副栏是折叠态替代宽度，按场景使用，禁止新增第三顶栏 |
| 移动布局                                                                   | 设计设备 `390×844`，图板 `1440×900`                                       | 首屏从上到下是待处理、结论及 Waiting、场景操作区。其他页用导航栈和抽屉，无底部 Tab  |
| 待 W0-B 锁定的同源规格                                                     | 字体、行高、圆角、间距、焦点环、状态层、降动效和对比度                    | 从 01/03/04/10/15/18/19–22 归纳并封存逐元素标注，锁定各端字体回退和采样区域         |

桌面使用 CSS 像素，iOS 用点，Android 用 dp 和系统字体缩放。移动控件最小触区按 iOS 44pt、Android 48dp 验收，键盘、安全区及系统返回由原生处理。共享颜色和布局意图，各端独立定义页面导航、抽屉手势、生物验证和系统通知。视觉差异阈值及允许的系统区遮罩先由 W0-B 实测并冻结，后续截图审查使用固定字体、缩放、数据、屏幕和色彩空间，产品区域不得通过扩大遮罩过关。

### 1.3 从旧版线索升格为新协议硬契约

| 契约                    | 引擎与协议约束                                                                                                                                                                                                                                                                                                                                                       | 必测结果                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `BlockerCategory`       | `UNSPECIFIED=0`、`TECHNICAL=1`、`CLARIFICATION=2`、`REDLINE=3`。新写入的阻塞报告必须显式分类。只有结构化事实决定是否需人处理。技术阻塞如果有核验后的唤醒来源进 `Waiting`，需要明确人工介入则开工单。导入缺类和未来未知值保留原值、按通用待核对展示且不自动推进。                                                                                                     | 相同正文不同类别的结果按枚举分流。修改正文、翻译文案或插入关键词不改变类别及授权                             |
| `DeliveryIntent`        | `WAKE_PARENT`、`TOPIC_ONLY`。主控回应用户时发出的派单默认前者，明确选择静默并落盘后才取后者。派发事务同时写意图、话题、任务代次、父主控、来源回合及预签 ID。报告和兜底均写同一话题。每个 `(dispatch_id, attempt)` 最多产生一个唤醒任务，其目标为逻辑主控。                                                                                                           | 明确静默只有话题更新。父主控闲置或报到前重启仍只唤醒一次。重复与晚到报告保留证据但不补发唤醒                 |
| 显式子会话终态漏报      | 子会话端一旦有可核验的完成、失败或取消终态，引擎按派发作用域登记 `TerminalReportExpected`。终态与兜底计时持久化，默认观察窗口 2 秒。期限到且无正式报告，单事务落 `TerminalReportMissing`、可见的结构化兜底摘要，并按意图登记唤醒。迟到报告补充同一结果。失联无确证时进入 `OutcomeUnknown`。                                                                          | 正式报告与兜底同一时刻只产生一条唤醒。缺终态不能编造完成。父提示已被 Provider 接纳但未确认时，保留待核查状态 |
| `NeedsInputBlocker`     | 新协议提供 `blocker_id, kind, category, reason_code, display_summary, target_ref, version, status, observed_seq`。目标含主机、工作区、话题及请求或决策 ID。侧栏、悬停卡、顶栏、移动首屏都消费服务端同一投影。点击按当前版本再次解析。目标已结束则显示回执或新决策入口。                                                                                              | 四处显示相同原因，一次点击到正确对象。状态转换及失效同步移除计数，空白替代原因或跳到最近会话均失败           |
| `Superseded` 与幽灵权限 | 新决策替换旧版本、任务换代、授权对象终态或凭证撤销时，引擎事务同步收敛开放工单、相关授权提示和待处理投影。旧决策保留历史和 `superseded_by`，旧签名或请求不能执行。已发的外部动作按实际回执或未知态核查。                                                                                                                                                             | 两个并发设备持有旧页面时旧请求必拒。已撤销、已终结、已换代的权限不再出现于任一入口                           |
| `connection_epoch`      | `EventEnvelope.epoch` 是账本代次，`connection_epoch` 是每次已认证连接的客户端生命周期标签。实时查询、事件和回调按 `(host_id, credential_id, client_generation, connection_epoch)` 隔离。断线只保留带水位的只读快照。换连接先撤销订阅并丢弃旧响应，再以 `(host_id, ledger_epoch, seq)` 追平。认证、版本刷新通过后恢复签核。撤销凭证时清理该凭证的缓存和密钥可读范围。 | 旧连接慢响应无法恢复幽灵权限，账本代次变化触发快照重建，主机切换时不串话题或授权                             |

现仓静态对照集中在 [`AgentReportBlockerCategorySchema`](../../packages/protocol/src/agent-message.ts)、[`topicDelegationScopeSchema`](../../packages/server/src/server/agent/tools/topic-delegation.ts)、[终态漏报观察](../../packages/server/src/server/agent/finish-subscriptions/index.ts)、[旧决策处理](../../packages/server/src/server/topic-threads/decide.ts)与[连接变更后重新选阻塞项](../../packages/app/src/workspace-blockers/selection.ts)。这些是迁移输入，本方案的持久化、并发和恢复承诺由新仓 Gate 验证。

## 2. 22 图与前后端契约追踪矩阵

表中 `Service.Method` 对应 `paseo.v1.Service/Method`。`★` 标明由服务端持续发送。未另列专用流的持久事件均走 `SyncService.WatchEvents★` 的 `SyncFrame`，包含覆盖区间与类型化 `EventEnvelope`。动作返回类型化回执，读和写逐方法绑定身份、权限与资源范围。图 05/06 是跨端验收图，分别用整条链路和真实制品作为验收对象。每行首项负责该图整体验收，其余供应后端或端侧能力。`W5-A/B` 表示两个移动端各自负责本平台。

| 图                                                               | Protobuf RPC、核心消息与订阅事件                                                                                                                                                                                                  | 后端模块与事实落点                                                         | 桌面 Tauri/Web 模块                                     | 移动 SwiftUI/Compose 与 UniFFI               | Wave / Track                   |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------- | ------------------------------ |
| [01 桌面主控时间线](./next-gen-ui-ux-gallery.html#figure-01)     | `SyncService.GetSnapshot/WatchEvents★` → `WorkspaceSnapshot, TimelineDelta`。 `ControlService.SendPrompt/RecallQueuedPrompt` → `PromptReceipt`。 `OutputService.WatchCommandOutput★` → `CommandOutputSlice`                       | 主控/话题、`events`、`composer_queue`、对象仓与按需输出环                  | `workbench/Timeline`、四态输入、验证抽屉评注            | 首屏结论与发话，详证进图 20                  | W1-D、W1-A、W2-A、W2-E、W5-A/B |
| [02 话题总览与接力](./next-gen-ui-ux-gallery.html#figure-02)     | `ControlService.GetTopic/PrepareHandoff` → `HandoffPlan`。 `GitService.BuildRecoveryDraft` → `RecoveryDraft`。`TopicSummaryUpdated`                                                                                               | `topics` 投影、Provider 能力、会话指纹与 Git 草稿生成                      | 两行总览同位置切换，续写/分叉/只读，待发送草稿          | 话题列表和摘要，冲突仅可转草稿               | W1-D、W2-A、W3-C/E、W5-A/B     |
| [03 菜单栏微审批](./next-gen-ui-ux-gallery.html#figure-03)       | `AttentionService.GetBlocker/SubmitDecision` → `NeedsInputBlocker, DecisionReceipt`。`DecisionRecorded, TaskCompleted`                                                                                                            | `attention_tickets, approval_decisions`，一次性外发与权限网关              | 非激活 `NSPanel`、允许/拒绝及附言、悬停暂停、锁屏遮罩   | 同一签核回执，通知直达详情                   | W1-F、W1-B/E、W5-A/B/C         |
| [04 移动轻控场](./next-gen-ui-ux-gallery.html#figure-04)         | `SyncService.GetSnapshot/WatchEvents★`。`AttentionService.SubmitDecision`、`ControlService.SendPrompt`。`NotifyService.RegisterDevice` → `WakeEnvelope`                                                                           | 跨主机摘要、CAS 签核、同步水位、通知外发与加密本地副本                     | 显示同一回执及待办变化                                  | 三流程首屏、锁屏直达、重连前只读与草稿       | W5-A/B、W5-C、W1-A/B/E         |
| [05 跨端端到端](./next-gen-ui-ux-gallery.html#figure-05)         | `OrchestrationService.CreateTask/DispatchTask` → `DispatchReceipt, FrozenInput`。 `AttentionService.SubmitDecision`、`ReviewService.SealReport/Adjudicate`。`DispatchPrepared, ReviewSealed, DecisionExecutionUnknown`            | 事件/回执/外发同事务，冻结对象、隔离信箱、按游标续接                       | 主控、编排、仲裁、微浮窗                                | 工单、冻结证据、同一回执重放                 | W2-F、W2-A/B/C、W1-B/E、W5-E   |
| [06 架构与体验对照](./next-gen-ui-ux-gallery.html#figure-06)     | `HostService.GetDiagnostics` → `FootprintSample, BuildInfo`。`SyncService.GetSnapshot` 对照事实摘要                                                                                                                               | 三内存工况、进程与包体/能耗采样                                            | 独立 Web 工作台，关闭时守护存活                         | 裁掉七类重型面板，留三流程                   | W5-E、W0-E、W3-D、W5-A/B/D     |
| [07 引导/主机/撤凭证](./next-gen-ui-ux-gallery.html#figure-07)   | `HostService.ListHosts`、`AccessService.CreateInvitation/RedeemInvitation/RevokeCredential` → `PairingInvitation, CredentialSummary`。`CredentialRevoked`                                                                         | 套接字、受信直连、Noise NK，`principals, credentials, pairing_invitations` | `onboarding/HostConnect`、凭证列表与断线原因            | 扫码或输入码，核验指纹，管理本机凭证         | W4-E、W1-B、W4-B、W5-A/B/C     |
| [08 多仓工作树向导](./next-gen-ui-ux-gallery.html#figure-08)     | `WorkspaceService.PlanWorkspace/ApplyWorkspacePlan` → `WorkspacePlan, SetupReceipt`。`WorktreeSetupChanged`                                                                                                                       | `repository_checkouts`、Git 车道、写入范围锁、`waitForSetup`               | `orchestration/WorkspaceWizard`，并发隔离、深链只填草稿 | 查看初始化进度，失败回桌面处理               | W2-D、W2-C、W2-A、W5-A/B       |
| [09 双盲审与仲裁](./next-gen-ui-ux-gallery.html#figure-09)       | `ReviewService.GetRound/SealReport/Adjudicate` → `ReviewRound, FrozenPatchRef`。`ReviewSealed, ReviewAdjudicated`                                                                                                                 | `review_rounds, review_mailboxes`、对象仓、独立角色                        | 独立实现轨、双信箱封存、独立仲裁及人工继续              | 只看有权读取的阶段与已公开证据               | W2-E、W2-B、W2-A、W5-A/B       |
| [10 命令中心/焦点环](./next-gen-ui-ux-gallery.html#figure-10)    | `ControlService.Search` → `SearchHit`。`SyncService.WatchEvents★` 同步实体变化，快捷键与关视图为本地状态                                                                                                                          | 权限过滤搜索投影，按实体 ID 稳定定位                                       | 六项冻结、保留选中、`F6/Shift+F6`、`Mod+Shift+T`        | 原生切换抽屉与深链，无桌面焦点环             | W1-D、W1-A、W5-A/B             |
| [11 文件/终端](./next-gen-ui-ux-gallery.html#figure-11)          | `FileService.ListTree/Search/WatchChanges★` → `FileChangeBatch`。 `TerminalService.Open/WatchTerminal★` → `TerminalState, TerminalSlice`                                                                                          | Rust PTY、文件观察、对象仓及按需订阅                                       | 分屏终端、文件树、只读预览，关/切标签不杀进程           | 仅经图 21 读取单任务尾部                     | W3-E、W3-A/B、W5-A/B           |
| [12 Git/Forge/服务预览](./next-gen-ui-ux-gallery.html#figure-12) | `GitService.GetStatus/StageHunks/PlanCleanup/ApplyCleanup/BuildRecoveryDraft`。 `ExtensionService.GetExternalChecks` → `ExternalCheckFact`。 `ServiceProxyService.OpenPreview` → `PreviewSession`                                 | Git 三车道、清理预检、Forge 沙箱、脚本反代与预览票据                       | 暂存台、PR/CI、修复草稿、内嵌预览及人工接管             | 读检查结果/修复草稿，无暂存台和浏览器        | W3-E、W3-C、W4-C、W5-A/B       |
| [13 巡检/检查点](./next-gen-ui-ux-gallery.html#figure-13)        | `ProcessService.ListObserved/ClaimObserved` → `ProcessFingerprint, ClaimReceipt`。 `GitService.PlanRollback/ApplyRollback` → `RollbackPlan`。`CheckpointCaptured`                                                                 | 三平台进程指纹，独占写确认，Git 检查点及共享改动保护                       | 外部会话分组、收编确认、回滚预览                        | 只读核查摘要，写操作留桌面                   | W3-F、W3-C/D、W5-A/B           |
| [14 日程/配额/诊断](./next-gen-ui-ux-gallery.html#figure-14)     | `AutomationService.ListSchedules/UpsertSchedule/SetHeartbeat` → `ScheduleSpec, WakeCondition`。 `HostService.GetDiagnostics/ExportDiagnostics/CheckUpdate` → `QuotaForecast, DiagnosticBundle, UpdateInfo`。`AutomationTriggered` | `schedules, automation_fires, quota_samples`、进程足迹与脱敏导出           | `ops/Automation`、预算、预计重置、诊断与更新            | 等待原因及合规提醒                           | W3-F、W3-D、W5-A/B             |
| [15 常规/代理预设](./next-gen-ui-ux-gallery.html#figure-15)      | `ProviderService.ListCapabilities/SavePreset` → `ProviderCapabilityReport, RolePreset`。`ProviderCapabilitiesChanged`                                                                                                             | 六类适配器，`provider_presets`，设备偏好本地持久                           | `settings/GeneralProviders`、外观/通知/消息和六类能力   | 听写与本机通知偏好，桌面管理预设             | W4-E、W4-A、W5-A/B             |
| [16 主控/安全](./next-gen-ui-ux-gallery.html#figure-16)          | `AutomationService.SetAutopilot/Brake`、`AttentionService.SubmitDecision`、`AccessService.ListGrants/SetGrant` → `AutoPolicy, EffectiveGrant, DecisionReceipt`。`BrakeApplied, GrantChanged`                                      | 权限交集、资源期限、急刹与单次红线签核                                     | `settings/AutopilotSecurity` 及主机网络入口             | 暂停、工单签核，查看已授予范围               | W4-E、W4-B、W5-A/B             |
| [17 扩展/Hub/迁移](./next-gen-ui-ux-gallery.html#figure-17)      | `ExtensionService.ListExtensions/SetExtensionGrant/ConnectHub` → `ExtensionManifest, SandboxStatus`。 `ImportService.PreviewImport/CommitImport` → `ImportPreview, ImportReceipt`                                                 | Forge/Hub 声明式扩展、快照源哈希、旧历史映射及导入回执                     | `settings/ExtensionsMigration`，权限详情与只读预览      | 读取可公开摘要，设备不装扩展或执行导入       | W4-E、W4-C/D、W5-A/B           |
| [18 六类桌面状态](./next-gen-ui-ux-gallery.html#figure-18)       | `SyncService.GetSnapshot/WatchEvents★`、`AttentionService.ReconcileExecution`、`ControlService.ListUnattributed`、`ArtifactService.BeginUpload/CommitUpload`。`QuotaChanged`                                                      | 空工作区、追平、执行未知、未关联、配额和待上传状态的权威读源               | `recovery/StateCards` 与正确恢复入口                    | 弱网只读、配额/核查可见、草稿保留            | W4-F、W1-A/B/E、W3-D、W5-A/B   |
| [19 切换主机/话题](./next-gen-ui-ux-gallery.html#figure-19)      | `HostService.ListHosts`、`ControlService.ListTopics/SnoozeTopic/ArchiveTopic`、`AutomationService.SetAutopilot`。`NeedsInputChanged, TopicArchived`                                                                               | 每主机水位、话题摘要和提醒策略，归档不终止                                 | 工作区/话题导航、顶部待处理计数                         | 切换抽屉、分组话题、原生长按菜单             | W5-A/B、W5-C、W1-A、W2-A、W4-B |
| [20 话题详情/评注](./next-gen-ui-ux-gallery.html#figure-20)      | `ControlService.GetTopic`、`ArtifactService.GetEvidence`、`ReviewService.ListNotes/UpsertNote/ReanchorNote/SendNotes/ResolveNote` → `EvidenceRef, ReviewNote`。`ReviewNoteChanged`                                                | 冻结补丁、行侧/路径/上下文指纹、版本化评注                                 | Diff 与抽屉同一评注真值                                 | 单栏只读差异、原生行级评注操作单             | W5-A/B、W2-B/E、W5-C           |
| [21 单签/听写/终端尾部](./next-gen-ui-ux-gallery.html#figure-21) | `AttentionService.GetBlocker/SubmitDecision`、`TerminalService.GetTaskTail` → `TerminalTail`、`OrchestrationService.ControlTask` → `TaskControlReceipt`、`ControlService.SendPrompt`                                              | CAS、PTY 只读尾部能力、独立任务控制、草稿四态                              | 发话区及开发终端，微审批使用同一工单                    | 生物验证、单向语音转草稿、只读尾部操作抽屉   | W5-A/B、W5-C、W1-B、W2-A、W3-A |
| [22 移动设置/配对/弱网](./next-gen-ui-ux-gallery.html#figure-22) | `AccessService.RedeemInvitation/RevokeCredential`、`NotifyService.RegisterDevice`、`SyncService.GetSnapshot/WatchEvents★` → `ConnectionSnapshot`。`CredentialRevoked`                                                             | Noise 和主机指纹，加密副本、连接代次、推送资格、本机凭证                   | 设备管理及引导入口                                      | 设置、Android 原生扫码、离线快照、空态与恢复 | W5-A/B、W5-C、W1-B/E、W4-B     |

## 3. 后端分域实施

### 3.1 协议、生成与跨进程边界

`proto/paseo/v1/` 为唯一线协议。Buf 锁定生成器版本和描述镜像，`prost` 生成 Rust，`@bufbuild/protobuf` 生成 TS。UniFFI 导出客户端高层快照、观察订阅、命令和取消句柄，只负责进程内调用。服务调用运行于新版本二进制信封，统一由请求 ID 配对，服务端流由 stream ID 复用并支持取消，不要求 gRPC HTTP/2。外部云端只依赖描述镜像。新仓移除 Zod、`zod-aot`、旧 WebSocket 信封、旧加密与蓝图盘点的 262 个含 `COMPAT` 文件所代表的历史分支。发布后用 Buf 检查新协议的增量兼容，退役字段永久保留编号。

| 契约分组         | 文件及核心消息                                                                                                                                                                        | 首个语义交付轨         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 传输/同步/主机   | `transport.proto, errors.proto, events.proto, sync.proto, host.proto`。握手、`CommandMeta, ApiError, EventEnvelope, CoverageRange, SyncFrame`，含每主机摘要、待办和整轮分页           | W1-A/E，W3-D           |
| 身份/审批        | `identity.proto, access.proto, attention.proto, notify.proto`。资源范围、凭证、`PairingInvitation, NeedsInputBlocker, ApprovalCommand, DecisionReceipt, WakeEnvelope`                 | W1-B，W4-B，W5-C       |
| 工作区/编排/证据 | `workspace.proto, control.proto, orchestration.proto, review.proto, artifact.proto`。版本化计划、四态输入、`DeliveryIntent, DispatchReceipt, FrozenInput, FrozenPatchRef, ReviewNote` | W1-A，W2-A/B/C         |
| 运行时/开发工具  | `provider.proto, terminal.proto, output.proto, file.proto, git.proto, service_proxy.proto, process.proto`。工作树与受限 MCP 调用、终端重放、文件批、差异块、服务预览票据与指纹        | W1-C，W2-C，W3-A/B/C/D |
| 自动化/扩展/导入 | `automation.proto, extension.proto, import.proto`。幂等触发器、配额唤醒证据、声明式槽位、只读导入计划及回执                                                                           | W3-D，W4-B/C/D         |

RPC 命名和主消息按 §2 开工。下表补足画面中的交互分支和传输入口。SDK 在同一 RPC 内以类型化快照或回执表达子视图。

| 消费场景         | 补充 RPC 与消息                                                                                                                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同步与重连       | `SyncService.GetSnapshot(SnapshotRequest) → SnapshotReply` 按目标返回工作区、话题或待办投影。 `SyncService.WatchEvents(SubscribeRequest) → stream SyncFrame`。 `SyncService.GetTimelinePage(PageRequest) → TimelinePage` 支持整轮分页                                             |
| 鉴权、设备及诊断 | `HostService.GetConnection(ConnectionRequest) → ConnectionSnapshot`。 `AccessService.ListCredentials(CredentialQuery) → CredentialList`。 `AttentionService.GetDecisionChallenge(ChallengeRequest) → DecisionChallenge` 绑定当前工单版本                                          |
| 工程工具及接力   | `FileService.GetPreview(FilePreviewRequest) → FilePreview`。 `TerminalService.Resize/Close` 返回 `TerminalState`，输入与输出分别复用专用字节通道。 `ControlService.CommitHandoff(HandoffCommand) → HandoffResult` 验证原计划并等待会话接管确认                                    |
| Git、脚本及取消  | `GitService.GetDiff(DiffQuery) → DiffSnapshot`。 `GitService.ApplyGitAction(GitActionCommand) → GitActionReceipt` 绑定确认、版本和基准。 `WorkspaceService.RunScript(ScriptCommand) → ScriptRun`。 `ReviewService.GetReport(ReportQuery) → SealedReport` 按隔离角色和封存状态读取 |

每个方法声明请求与响应，变更请求统一带 `CommandMeta{command_id, expected_version, target}`，涉及确认方案的再绑定计划摘要。流首帧给订阅 ID 和快照/续读位置，后续帧显式区分增量、重置与结束。W0-A 为每个 RPC 注册资源、权限、错误和能力号。协议门禁覆盖消息删改、未知枚举、64 位边界、帧长异常、取消和订阅重开。授权错误不回显受保护资源。

- 64 位序号、代次、偏移与时间戳映射至 Rust/Swift/Kotlin 整型和 TS `bigint`。调试 JSON 用十进制字符串。枚举零值为 `UNSPECIFIED`，未知数值走安全展示。
- 公共业务帧头固定 12 字节，字段依次为 `version(u8), channel(u8), flags(u16 BE), stream_id(u32 BE), payload_len(u32 BE)`。控制通道 `0x01` 软限 64 KiB、硬限 256 KiB。PTY、实时命令输出与附件/补丁分别走 `0x02–0x04`，块 ≤ 64 KiB，入站预检长度并独立流控。外层 Noise 与 PTY 各有独立帧边界。
- 命令按会话身份、资源、签名、版本与状态校验。重复 `command_id` 同授权同载荷回读原回执，作用域或语义不一致报 `IdempotencyConflict`。未决定时版本冲突报 `VersionMismatch`。已决定时，已认证且有权查看、动作摘要一致的竞争方获得 `AlreadyDecided` 与胜者回执。校验失败不披露胜者。
- 公共装配端口含 `EngineCommandContext, WriteTxn, ReadSnapshot, ArtifactRef, ProviderPort, ClockPort, ProcessIdentityPort, PtyPort, GitPort, FileObserverPort, ExtensionPort`。SQL 与事件号按 W0-A 注册表预留，继承旧排期号段意图。各子域提交迁移文本，由引擎唯一连接按编号及校验和应用。发布迁移禁止覆盖，迟到迁移领新号。所有生产写入测试都观察引擎权威读取结果。

### 3.2 SQLite WAL、主控编排及证据

| 表与归属                                                                          | 状态和事务约束                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hosts, projects, workspaces, repository_checkouts, main_controls, topics`        | 逻辑主控按工作区唯一，底层会话默认闲置 15 分钟且无在途派发才回收。恢复时注入冻结的全局约束和未结案摘要。完整历史按需取                                                                                    |
| `tasks, task_edges, dispatches, runs, turns, provider_sessions`                   | 依赖建图时检测环，派发前写 `generation, attempt, dispatch_prompt_id, FrozenInput, DeliveryIntent` 及写入范围。终态、汇报和唤醒按 §1.3 同源。工作树同范围互斥                                              |
| `review_rounds, review_mailboxes, review_notes, checkpoints`                      | 实施变更汇成不可变补丁快照。两名只读主体取同一摘要，分别写隔离信箱。两报告封存后独立裁决才可读。同模型家族打相关性提示。最多两轮，仍争议则人工裁决，保留两轮原报告与输入                                  |
| `events, outbox, command_receipts, device_watermarks, artifacts, read_watermarks` | 单写者同事务写领域事实、单调序号、命令回执和外发。先提交再通知。证据先落受控对象仓并校验 SHA-256，再由事务引用。对象目录权限等价于 Unix 0700，孤立对象保守回收                                            |
| `attention_tickets, approval_decisions, decision_history, composer_queue`         | 人类工单与系统等待分别投影。签核以 `request_id + expected_version + action_digest + command_id + credential_proof` 表达，签名含决定并绑定主机、工作区、参数、待执行代次和有效期。版本比较和唯一外发同事务 |
| `schedules, automation_fires, quota_samples, diagnostic_runs`                     | 触发规则带窗口、预算、依赖和可验证唤醒来源。日程/心跳使用 `schedule_id + scheduled_at + generation` 去重。配额按账户及窗口采样，预测分离于可执行唤醒事实，样本不足或缺重置时间显示未知                    |

任务从分析到等待决策或就绪，经派发、运行、阻塞、盲审/仲裁、验证到完成。取消和外部未知各有明确终态或人工处理入口。审查返工升级任务代次并生成新快照。工作树归属锁及审查只读隔离由系统能力强制。主控或盲审从终端、工具调用和扩展申请超出角色的写权限时统一拒绝。

审批从 Pending 到已裁决待执行、已结案或 `DecidedExecutionUnknown`，可因替换、取消或时效失效。外发箱在跨进程调用前持久化已开始发送的证据。调用结果失联时冻结，人工收集结果后明确结案或签发新代次。只可安全重送无外部副作用且键相同的内部投影与通知。审批放行和实际执行确认分别展示。

持久流按 `event_id` 去重，按 `host_id/epoch/seq` 定位，关联使用预签派发 ID、回合和因果 ID。缺少可信归属的事件送到 `Unattributed` 待核查。快照携带 `[seq_start, seq_end]`，整轮读取从 `turn_id` 起点分页，折叠事件照样计入覆盖区间。时间线仅保存工具起止及结果摘要，常规工具内联 ≤ 64 KiB。大结果与大最终回复（领域对象上限 256 KiB）保全原文入对象仓并提供前 4 KiB 预览。流式中间文字、输出与 PTY 按 100 ms 合并，订阅初始最多 16 KiB 立即返回。有界尾部落后时发重置快照，持续抓取的多字节文本以安全边界渲染，原始字节摘要保持一致。

### 3.3 Provider、工程工具与进程治理

`paseo-provider-host` 经受保护 stdio 或套接字和引擎对接，按需启动。引擎持久化会话句柄、派发作用域和外发状态，宿主只保留运行期数据。启动环境剥离引擎密钥，仅注入必要厂商认证范围、指定检出目录和单派发受控 MCP 端点。会话恢复必须拿到同一厂商句柄的确认。进程崩溃后用明确接纳/终态或进入核查态。每家适配器必须提供脱敏录制回放及一次受限真实验证，定义最小版本、认证、撤销和取消。发现、引导、续写、终端互转与审批由已安装适配器上报，状态区分 Supported、Unsupported、Unknown 和 NotInstalled。

| 图 15 出厂六类 | 建议适配边界与能力验证                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| Claude         | 首家参考 Node/TS 官方 SDK。验证模型发现、原地续写、活跃回合引导、聊天与终端模式、审批及清理排队消息                 |
| Codex          | 在受保护宿主内封装 App Server，运行时按版本握手。验证精确回合引导、续写与工具审批。稳定协议条件满足时可用 Rust 适配 |
| OpenCode       | TS 包内隔离厂商 SDK 与各版本差异。验证恢复同一会话、分叉/只读、接纳后结果对账、动态报告引导能力                     |
| ACP            | 优先 Rust 实现稳定外部代理协议。具体能力按该提供者握手声明。未知能力和命令失败分别展示                              |
| Pi             | 优先 Rust 调用稳定的 RPC 命令行接口。验证取消、原生队列清理和扩展提问，终端仅在能力验证后开放相应模式               |
| Antigravity    | 独立适配，通过能力探测确定稳定协议或 TS 宿主。缺安装显示未检测，出厂须有真实验证，缺环境列为受阻                    |

角色预设含主控、实施和只读盲审，支持模型、版本、并发、允许工具和工作区范围。仲裁者是独立受限角色。选择预设不能增加角色权限。厂商自身审批信号先归一化为引擎工单，红线只接受引擎的单次裁决。

| 子系统                 | 实现与边界                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 独立 PTY               | 分离父进程和安装路径，独立生命周期。使用 16 字节帧头 `magic("PPTY", 4B) + wire_version(u16 BE) + frame_kind(u16 BE) + stream_id(u32 BE) + payload_len(u32 BE)`。握手/列表/尺寸/关闭走 Protobuf，字节块 ≤ 64 KiB。受保护套接字与随机握手认证。最多两代共存，当前版接新终端，上一代排空存量。10,000 行无头状态重放前排空合并器，保留光标、样式、鼠标与键盘模式。每观察者积压 4 MiB 时断开并按快照接回，应用高水位 64 MiB，持久关闭意图与领域账本隔离 |
| 文件观察               | macOS FSEvents 与 Windows ReadDirectoryChangesW 使用原生递归监听配合父目录浅扫。Linux 目录级 inotify 和忽略子树过滤。分类 `stat` ≤ 32 并发，单根超过 250,000 条转受控轮询，5 秒倍增至 60 秒，见变化复位。`.git` 探测失败即降级。退订或修改忽略规则完成时旧句柄及回调归零。所有读写/搜索/预览经检出范围校验                                                                                                                                         |
| Git 三车道、多仓工作树 | 预约并发槽时不绑定任务，启动令牌消耗时按 `high > normal > background` 选。默认并发 8，每秒 64 次启动。超时、取消、超限均归还槽位。向导每仓单独计划及记录执行结果，优先 APFS/reflink 写时复制，显式普通拷贝回退。setup 成功且版本未变才发首指令，失败/取消零派发。清理先检查未提交、未推送、未合并及共享改动                                                                                                                                        |
| 检查点/反代/浏览桥     | 关键回合生成隐藏 Git 引用，恢复先绑定受影响文件、基准 SHA 及独占范围，确认时再检验。只恢复当前任务独占内容。反代绑定当前检出和脚本实例，服务默认本机预览，公开隧道需 `tunnel.manage` 并显式开启。Tauri 隔离预览 WebView，预览票据、可信来源及固定消息类型受限，独立人工接管                                                                                                                                                                        |
| 三平台指纹/游离会话    | macOS 读取 `proc_pidinfo` 启动时间，Linux 读取进程 `starttime` 加 `boot_id`，Windows 读取 `GetProcessTimes` 与 Job Object。每次会话收编、命令或信号前重新校验 PID 和启动时间。Linux 清理同时核对会话与终端标识。不可确认只读上报。Owner 预览并确认独占写后，仍需引擎在临界点再核指纹、工作目录和占用                                                                                                                                               |
| 日程、配额、诊断和 CLI | 限流续跑仅在厂商给出明确重置证据及稳定键时允许。诊断拆引擎/桌面 WebView/TS 宿主/外部 CLI，补列 PTY 与总和。导出前可预览并脱敏。Rust CLI 用同一客户端与授权网关，提供主机、工作区、任务、脚本、终端和机器可读状态。更新只承认可验证的版本和签名                                                                                                                                                                                                     |

### 3.4 主机安全、扩展、迁移与切流

- 身份分 `Principal`、`Credential` 和一次性限时 `PairingInvitation`。本机用受保护套接字，LAN/SSH 直连必须验证主机身份，远程中继锁定 `Noise_NK_25519_ChaChaPoly_SHA256` 及固定握手上下文 `paseo-relay-e2ee/1`。按向量验证计数预留、认证后推进、分块总长预检、块数据 ≤ 65,513 B、客户端关闭码 4002/4003 和服务端 1011/1008。拒绝不安全回退。撤销单设备凭证即时失效连接和签核能力，保留主体及其它凭证授权。
- 集中授权只维护九项。`daemon.read`、`daemon.manage`、`tunnel.manage`、`access.manage`、`workspace.read`、`workspace.write`、`workspace.manage`、`automation.manage`、`hub.execute`。各项附资源范围和期限，实际权限取调用者、连接和代理角色交集。Owner/Operator/Viewer 是逐项授权模板，路由、插件和转授不增加原权限。
- 自动推进只在显式授权与可核验条件下继续。急刹独立于开关，写入单写者后立即拒绝新派发，并复核已登记外发。强推、清空数据库、生产部署、轮换凭据以及越界写入等每次绑定动作摘要签核，无永久批准。测试全部在隔离临时环境使用无生产副作用的对象。
- Forge 随附 GitHub/GitLab/Gitea 远端检查和日志读取，核心只消费 `ExternalCheckFact`，异常先生成待确认草稿。Hub 桥显式启动，以受限 `hub.execute` 主体接入，4403 后停重连。扩展声明域名、路径、接口和数据能力，只传固定槽位类型。macOS、Linux、Windows 分别验证系统隔离，缺隔离限制为纯协议变换。受信任本机集成要显式开启并审计。可选单向 STT、钥匙串一次性句柄和外部连接器走同一边界，默认关闭跨工作树可变目录软链。宿主和扩展都不接触领域数据库。
- 迁移工具只读检查停写时点的 `~/.paseo` 或配置路径离线副本。预览列项目、工作区、历史摘要/可保全证据、旧 ID 映射、未知归属和不能迁移的活会话、未确认动作、凭证、缺失对象。确认绑定源摘要、目标主机及计划版本，按稳定键和引擎导入命令单向录入。可读取历史原文及证据无损归档，缺失或不支持项逐条列明，无法确认的归属进入 `Unattributed`。凭证重新配对，旧实时会话保持在旧版。确认前后读取旧源哈希，验证重复导入零新增以及部分失败可续。
- 试点新旧账本隔离。切流前冻结旧写入，试点仅一个写权威。回退先停止新派发及新入口，保留新账本和证据，人工核对未知外部动作后切回旧入口。任何真实生产切流独立批准。

## 4. 桌面和移动端实施

### 4.1 Wave 1 即可用的 SDK 与 Golden Fixture

`@paseo/proto-web` 提供生成类型、编码、帧复用、取消句柄及读写方法。React 消费显式的命令与投影接口。桌面 Tauri 主窗经有限本机桥接入受保护套接字，远端保护会话可经原生客户端桥，Web 保持相同帧语义。可选无头静态 Web 只通过公开安全入口接入，浏览器不持有主机私钥。UniFFI 给原生端快照、事件批、连接状态、审批挑战、命令结果和可取消观察接口。

`packages/contract-fixtures` 从冻结字段生产真实 Protobuf 消息帧，包含初始快照、顺序与逆序流、延迟、重连、过期审批、跨端抢答、任务漏报、证据输出和六类恢复态。Mock Server 用固定时钟和种子读同一帧集，容许测试选择脚本化故障。iOS 和 Android 的预览与原生测试使用同一快照数据，Swift/Kotlin 均通过 UniFFI 或生成的测试桥接载入。UI 和后台用同一份输入、期望摘要与回执哈希，Mock 通过后用环境配置切真实地址再重跑。测试入口可显式区分模式，发布制品禁止引入 Mock。

### 4.2 桌面工作台

| 模块                                | 交互与验收重点                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web/src/workbench` + `native/host` | 原生主窗只承载纯 Web React。两行顶栏与首个不可关闭的主控标签常驻。侧栏可折叠，验证抽屉按需挂载。`F6` 正向、`Shift+F6` 反向在顶栏、左导航、当前工作面、右抽屉循环，各区记住最后焦点，隐藏区跳过。命令中心开窗冻结六项，延迟 200 ms 显加载，按稳定 ID 留选中项。`Mod+Shift+T` 只恢复视图标签                                                                          |
| `workbench/Timeline` 与输入         | 时间线与两行总览以 `topic_id/turn_id` 锁定可见项。虚拟化列表和分帧更新保住读历史位置。`Hide Successful` 只折叠真实成功。`Zen` 搜索临时揭示，退出恢复。打开命令详情才订阅，收起与切页撤销。输入分当前草稿、暂存盒、可编辑队列和已接纳指令。`Alt/Option+Up` 原子拉回未派发消息。UTF-8 ≥ 32 KiB 转附件，上传失败留原文。引用 `@model/@chat` 不切模型，输入法组字不提交 |
| `native/micro-panel`                | macOS `NSPanel` 原生常驻预热、不激活。Windows 用非激活原生窗口。直接点允许/拒绝不夺键盘焦点，主动打开附言才短暂借焦，完成或 Esc 后归还。完成通知默认 5 秒，悬停停表。锁屏、录屏或隐私状态不可确认时只显示允许的别名和计数                                                                                                                                           |
| `web/src/orchestration` 与 `review` | 多仓向导展示每个检出计划、初始化和首指令进度。仲裁台显示冻结 SHA 与封存进度，未封存不给访问内容。评注绑定差异侧、路径、重命名映射和前后文指纹，同侧唯一匹配才自动迁移。删除或多义显示待重绑。发送只记 `sent_at`，验证者显式 Resolve/Reopen 改 `resolved_at`，发送期间新增修改留在草稿                                                                               |
| `web/src/tools` 与 `ops`            | 终端分屏、文件树、只读预览、附件、Git 按差异块暂存、Forge 检查及服务预览。聊天/终端互转先确定 Resume/Fork/Observe，确认终端握手后切换，回切前核验进程及其他分屏。Git 错误、冲突及 PR/CI 红灯生成含证据和停止条件的可审草稿。巡检收编、回滚、日程、诊断和更新均显示作用范围与回执                                                                                    |
| `web/src/settings`                  | 三主页签为常规与代理、主控与安全、扩展与迁移。侧栏「常规与外观」「代理与预设」定位第一主视图子区，「主控与安全」「主机与网络」定位第二主视图及引导入口，「扩展与迁移」定位第三主视图，「诊断与更新」进入复用诊断页。表单区分设备、主机和工作区范围                                                                                                                  |
| `web/src/recovery`                  | 空工作区提供新建入口。断线追平展示最后水位。执行未知提供人工核查。未关联事件提供证据与核对页。配额用尽展示已知重置或未知。附件待上传保留草稿并阻止发送。各卡片按主机、话题约束权限和操作                                                                                                                                                                            |

### 4.3 SwiftUI 与 Jetpack Compose 移动轻控场

- 原生外壳按三流程导航。首屏聚合待处理、结论/证据和 Waiting，场景操作区向当前工作区主控发话。切换抽屉按主机分组展示直连、中继或离线及待办计数。话题详情再进入单栏冻结 Diff 和行级评注抽屉。长按可看子会话摘要、暂停自动推进、暂缓提醒或归档。读屏顺序与主界面一致，手势操作提供可访问替代入口。
- 审批先展示范围和当前版本，再通过系统生物验证签入，签名绑定此次工单与动作。离线、弱网追平或版本变化时保持只读。听写只生产可编辑草稿，可确认发送、明确排队或仅暂存。终端只读单任务尾部，暂停或终止经独立授权命令。移动端保留结论、评注与轻控场，七类重面板按蓝图裁剪。
- `paseo-client-core` 维护按凭证加密的副本与发件箱。网络切换、后台恢复、账户撤销或主机身份变化时丢弃旧连接回调。只有显式已提交的聊天消息可重连后按幂等键投递，需先重对齐主机、授权和水位。审批、撤销、终止与其它高风险动作要求在线实时确认。引导用扫码或输入码，先核对主机指纹再兑换限时邀请。
- 普通 APNs/FCM 唤醒只传 `{host_id, wake_seq, badge_count, category}`。原生活动的远程更新只放不透明标识、计数与时间，本地按隐私设置解析别名。完整工单由 App 解锁后经安全连接刷新。通知深链只标识主机和候选工单，从首个可操作页面确认当前凭证和工单版本。iOS 用 SwiftUI 导航、系统授权和 ActivityKit，活动可更新上限 8 小时，状态加静态数据合计 ≤ 4 KB，扩展不维持网络连接。Android 用 Compose 导航、原生扫码与 BiometricPrompt，按 Android 16+ 实时进度通知资格及设备实际能力呈现，失去资格或被系统降级时回退普通通知及 App 信箱。推送缺失仍可从主机持久待办恢复。平台依据见 [Apple ActivityKit](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities?changes=_2) 与 [Android Live Updates](https://developer.android.com/develop/ui/views/notifications/live-update)。

## 5. Wave 0–5 并行排期

每个波次按出口条件启动。全程 35 轨，Wave 0 为 1 条先行、4 条随后并行，Wave 1–5 各 6 条同批可起。下面的同波箭头只阻塞接线和出口验证，开发按冻结端口和样例同时开始。跨波以 G0–G5 的签收提交为准。

```mermaid
flowchart LR
    S["新仓路径与参考对象"] --> W0["W0-A → W0-B/C/D/E"]
    W0 --> G0{"G0 契约可用"}
    G0 --> W1["W1-A/B/C/D/E/F"]
    W1 --> G1{"G1 真引擎竖切"}
    G1 --> W2["W2-A/B/C/D/E/F"]
    W2 --> G2{"G2 单 Provider 黄金闭环"}
    G2 --> W3["W3-A/B/C/D/E/F"]
    W3 --> G3{"G3 真实桌面工具链"}
    G3 --> W4["W4-A/B/C/D/E/F"]
    W4 --> G4{"G4 桌面功能齐备"}
    G4 --> W5["W5-A/B/C/D/E/F"]
    W5 --> G5{"G5 双原生与出厂验收"}
    G5 --> R["独立切流决策"]
```

每轨独占表列的目录及 `qa/tracks/<本轨号>/**`。目录均指该路径和全部后代。大括号展开为独立路径。W0-A 先注册将来的 Cargo、JS、Xcode 和 Gradle 外壳，以及桌面根路由挂载点。交还路径后，轨道在签收基准上填写自己的目录。主控全程独占 `crates/paseo-engine/`、`apps/desktop/web/src/assembly/`、根清单与锁文件、`sidecar/provider-host/package.json`、`contracts/`、`ci/` 和 CI 工作流。在各轨提交之间串行装配。W0-A 执行首版装配和注册。宿主、构建与路由的共享入口保留在装配区，各轨提供预注册模块的实现。生成品只在各自登记路径写入，构建目录、临时数据库、端口及缓存按轨隔离。

### Wave 0 · 契约与基座冻结

依赖图为 `W0-A 初始描述和仓骨架 → {W0-B, W0-C, W0-D, W0-E} → G0`。W0-C 同时消费 W0-B 的场景 ID、W0-D 的绑定入口，最后用冻结版本重放。W0-A 启动四端旧版安全采样的预约及输入冻结，W0-E 从可执行的旧制品采样。涉及可比较量化目标的新版功能，在对应旧版已取样或明确无可比能力之后实现。

| Track ID | 所属端    | 精确独占目录或文件                                                                                                                                                                                                                                                                                                                              | 交付与独立验证                                                                                                                    |
| -------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| W0-A     | 协议/主控 | `proto/`、`contracts/`、`ci/`、`.github/`、`.cargo/`、`tools/xtask/`、`crates/{paseo-protocol,paseo-ports,paseo-engine}/`、`packages/proto-web/`、`apps/desktop/web/src/assembly/`、`sidecar/provider-host/package.json`、根 `{Cargo.toml,Cargo.lock,rust-toolchain.toml,package.json,pnpm-workspace.yaml,pnpm-lock.yaml,.gitignore,README.md}` | 新仓、描述镜像、版本号、权限/写路径/SQL 注册、生成和 CI。用干净检出验证双次生成、Rust↔TS 互解码、破坏性字段与越界路径被拒         |
| W0-B     | 桌面/移动 | `packages/design-tokens/`                                                                                                                                                                                                                                                                                                                       | 10 色、桌移布局、字体及截图测量规格，22 场景标注。生成 CSS/Swift/Kotlin/原生资源，在相同参考条件复算令牌与对比度                  |
| W0-C     | 协议/质量 | `packages/contract-fixtures/`                                                                                                                                                                                                                                                                                                                   | 二进制样例、Mock Server、场景脚本、期望水位和摘要。用破损帧、旧工单和晚到事件验证脚本切换及编码结果                               |
| W0-D     | 移动/协议 | `crates/paseo-client-uniffi/`                                                                                                                                                                                                                                                                                                                   | UniFFI 导出清单、Swift/Kotlin 生成入口、取消和错误映射。用模拟实现和 64 位样例双端编译                                            |
| W0-E     | 质量      | `tools/baseline-capture/`、`qa/baselines/`                                                                                                                                                                                                                                                                                                      | 固定旧版制品、参考机、负载、签名、网络及采样入口。执行包体、冷启、重连、进程足迹和两轮 8 小时窗口的旧版采样，记录无法同语义比较项 |

**G0 契约可用。** 22 图均有样例 ID，图 05 和 06 分别绑定端到端输入和性能对照。描述、令牌、绑定、编码、路径和基线证据齐备。Mock 在桌面和移动编译探针中可用。权限/路径/帧长负例能阻断。缺参考设备的相关基线标记受阻，未过 G0 的实现保持在契约、样例和独立准备范围内。

### Wave 1 · 核心骨架前后端并行

开发图为 `G0 → {W1-A, W1-B, W1-C, W1-D, W1-E, W1-F}`。接线图为 `{W1-A, W1-B, W1-C} → 引擎组合 → {W1-D, W1-E, W1-F} → G1`，`W1-E → W1-F 的 Rust 客户端桥`。两条桌面轨从样例或已有公共入口开工。G1 释放的生产能力通过能力表开放，尚未接线的工作面只在测试模式暴露。

| Track ID | 所属端    | 精确独占目录                                                                                                         | 交付与独立验证                                                                                                                     |
| -------- | --------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| W1-A     | 后端      | `crates/{paseo-engine-base,paseo-ledger,paseo-command-output}/`                                                      | SQLite WAL、事件/回执/外发、工作区/主控/话题投影、首版输入队列与摘要，尾部订阅。提交点中断、重放、覆盖区间和对象仓用临时真实库验证 |
| W1-B     | 后端/协议 | `crates/{paseo-auth,paseo-attention,paseo-relay}/`                                                                   | 九权限网关、工单/回执、配对/撤销、Noise 连接。验证标准向量、授权交集和审批单胜者，旧摘要、撤销及告知范围均覆盖                     |
| W1-C     | 后端      | `sidecar/provider-host/src/{runtime,adapters/claude}/`、`crates/{paseo-provider-supervisor,paseo-process-identity}/` | Claude 参考宿主、受限工具和三平台身份原语。脱敏回放验证接纳/取消/终态，真实参考适配器跑审批小回合。逐平台读取启动时间              |
| W1-D     | 桌面      | `apps/desktop/web/src/{workbench,composer,command-center}/`、`apps/desktop/native/host/`                             | 主窗、时间线与总览、四态输入、四区焦点、命令中心和静态入口。浏览器跑 01/02/10 样例，再换真地址重跑入口                             |
| W1-E     | 移动/后端 | `crates/{paseo-client-core,paseo-cli}/`                                                                              | Rust 客户端、CLI 双凭证驱动、UniFFI 实现、连接代次和只读副本。验证 30 分钟/10 万事件、旧响应隔离、读写水位及客户端摘要相同         |
| W1-F     | 桌面      | `apps/desktop/native/micro-panel/`                                                                                   | 预热 NSPanel 和 Windows 非激活窗口、隐私、悬停和附言。真实系统窗口探针验证编辑器输入、借焦归还及锁屏遮罩                           |

**G1 真引擎竖切。** 一台测试主机用真实 SQLite、Claude、受保护本机通道和 Noise，至少跑从工作区摘要、提交一轮指令、同步双凭证待处理，到单次审批持久回执。两份客户端断线恢复结果一致。早期通过 R2、R3 协议层和 R4 原生指纹读取。持久回执和重连达到 §6 门槛。图 01/02/03/10 的已上线能力用真地址验收，未接生产域的面板留样例证据并注明接线 Gate。

### Wave 2 · 编排与评审主链路

开发图为 `G1 → {W2-A, W2-B, W2-C, W2-D, W2-E, W2-F}`。接线图为 `{W2-A, W2-C} → W2-D`、`{W2-A, W2-B} → W2-E`、`{W2-A, W2-B, W2-C, W2-D, W2-E} → W2-F 的组合证据 → G2`。

| Track ID | 所属端    | 精确独占目录                                                        | 交付与独立验证                                                                                                         |
| -------- | --------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| W2-A     | 后端      | `crates/{paseo-orchestration,paseo-delivery,paseo-composer-queue}/` | 任务依赖、主控代次、派发与意图、终态漏报、原子队列撤回和接力。故障时分别观察话题投影、唤醒计数、幂等键与外部未知       |
| W2-B     | 后端      | `crates/{paseo-review,paseo-review-notes}/`                         | 冻结补丁、独立信箱与两轮仲裁、版本化评注和重定位。只读挂载不可用即拒绝启动盲审。用临时 Git 仓验证隔离和重命名/重复行   |
| W2-C     | 后端      | `crates/{paseo-git-scheduler,paseo-worktree}/`                      | 三车道迟选任务、多仓向导实现、互斥写、CoW 与 setup。用可控时钟和真实临时多仓验证高优先启动、分仓、部分失败及首命令门控 |
| W2-D     | 桌面      | `apps/desktop/web/src/orchestration/`                               | 08 向导、任务依赖、子会话进度和深链预填。浏览器验证进度、取消、失败及两条独立任务。用真实多仓重跑                      |
| W2-E     | 桌面      | `apps/desktop/web/src/review/`                                      | 05/09 仲裁台及 01/20 的证据和评注逻辑。用浏览器验证封存前无内容、裁决打开、二次编辑保留草稿及人工重绑                  |
| W2-F     | 后端/质量 | `qa/adversarial/early/`                                             | 单 Provider 黄金用例、R1–R5 编排及主控漏报竞态。使用独立观察器读取目标文件、真实引擎、进程和 CAS 回执                  |

**G2 单 Provider 黄金闭环。** 在同工作区以单 Claude 和真实 Git 工作树跑两项独立派发、跨凭证相反签核、同一冻结补丁的两轮隔离盲审和独立裁决。通过 R1–R5 首轮。R1 的实际扩展端路径于 G4 接入，R4 此门用生产指纹原语和隔离测试入口，G3 再用生产收编与进程控制入口。R2 先以可确定计时的双凭证验证，G5 以实窗与手机重验。重启和故障后留可追溯证据，双端投影哈希一致。只有 G2 通过才开始第二 Provider 实现。

### Wave 3 · 工具链与运维

开发图为 `G2 → {W3-A, W3-B, W3-C, W3-D, W3-E, W3-F}`。退出接线为 `{W3-A, W3-B, W3-C} → W3-E`、`{W3-C, W3-D} → W3-F`、`{W3-A, W3-B, W3-C, W3-D, W3-E, W3-F} → G3`。W3-A 的进程原语来自 W1-C，避免等待同波 W3-D。

| Track ID | 所属端 | 精确独占目录                                                             | 交付与独立验证                                                                                                              |
| -------- | ------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| W3-A     | 后端   | `crates/paseo-pty-daemon/`                                               | 版本化独立 PTY 与只读尾部。验证强制重启、双代排空、10,000 行重放、多字节风暴与慢观察者背压                                  |
| W3-B     | 后端   | `crates/paseo-fs/`                                                       | 目录树/搜索、文件监听与读取。对照 249,999/250,000/250,001 条目、32 并发、退避和退订屏障                                     |
| W3-C     | 后端   | `crates/{paseo-git,paseo-service-proxy}/`                                | 生产 Git 暂存/清理/回滚、检查点、Forge 草稿端口、服务票据和反代。用真实仓验证共享改动保留、确认后重核和服务隔离             |
| W3-D     | 后端   | `crates/{paseo-process,paseo-automation,paseo-quota,paseo-diagnostics}/` | 三平台生产进程治理，游离巡检、日程/心跳、配额、脱敏诊断。原生真实子进程验证身份失配零信号，固定时钟验证预算与已知重置才唤醒 |
| W3-E     | 桌面   | `apps/desktop/web/src/tools/`、`apps/desktop/native/preview/`            | 11/12 文件、分屏终端、Git、PR/CI 和人工接管预览。浏览器与真实 Tauri 验证，Forge 先用契约样例                                |
| W3-F     | 桌面   | `apps/desktop/web/src/ops/`                                              | 13/14 收编、回滚、自动化、诊断。浏览器检查预览及清晰拒绝，真实主机核对进程身份、工作树变更和脱敏包                          |

**G3 真实桌面工具链。** 图 11–14 在真实 Tauri/引擎组合验收，其中 Forge 实际取数留 G4。进程治理重验 R4，R5 实际桌面重绑定，R6 完成服务端与桌面门槛。25 万条目负载下交互 Git 不饿死，慢观察者不影响审批，关窗或引擎重启时运行中的 PTY 连续。开始实测桌面 A/B/C 内存，硬线不达禁止过门。

### Wave 4 · 设置、安全、扩展、迁移及恢复

开发图为 `G3 → {W4-A, W4-B, W4-C, W4-D, W4-E, W4-F}`。接线图为 `{W4-A, W4-B, W4-C, W4-D} → W4-E`、`{W4-A, W4-B, W4-C, W4-D, W4-E} → W4-F 的真实组合 → G4`。W4-D 可先用脱敏旧副本独立完成导入验证。

| Track ID | 所属端    | 精确独占目录                                                                                                                                            | 交付与独立验证                                                                                                         |
| -------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| W4-A     | 后端      | `sidecar/provider-host/src/{adapters/codex,adapters/opencode,adapters/antigravity,registry}/`、`crates/{paseo-provider-native,paseo-provider-presets}/` | 六类适配、能力矩阵与预设，Rust 承接 ACP/Pi。每类跑发现、引导、取消、续写与未知执行，支持情况以实际测试填表             |
| W4-B     | 后端/安全 | `crates/{paseo-policy-settings,paseo-redline,paseo-access-admin}/`                                                                                      | 引擎统一急刹、红线与授权管理，以 W1-B 的集中端口生效。模拟审批、撤销和跨主机路由，验证晚到与被替换工单不执行           |
| W4-C     | 后端/扩展 | `extensions/{forge-checks,hub-bridge,sandbox,optional-adapters}/`、`crates/paseo-extensions/`                                                           | Forge、Hub、扩展沙箱、固定槽位及钥匙串。三平台实测降级，撤销阻断、缺沙箱无宿主直访问、Forge 仅生成待发送草稿           |
| W4-D     | 后端/迁移 | `tools/history-import/`、`crates/paseo-import/`                                                                                                         | 旧数据只读预览和幂等导入。核对旧源哈希、项目/工作区/证据完整性、原 ID 映射、部分失败重试和零凭证迁入                   |
| W4-E     | 桌面      | `apps/desktop/web/src/{settings,onboarding}/`                                                                                                           | 图 07、15–17 三主视图与六入口。浏览器覆盖配对、撤销、预设、急刹、扩展及迁移预览，真实隔离桌面重跑                      |
| W4-F     | 桌面/质量 | `apps/desktop/web/src/recovery/`、`qa/recovery/`                                                                                                        | 图 18 六态、异常恢复和桌面组合用例。按样例和真实引擎各跑一遍，复核三处桌面、移动样例的阻塞摘要，检查连接隔离与草稿无损 |

**G4 桌面功能齐备。** 图 01–03、07–18 的桌面场景、真实 Forge 读取、六 Provider、权限范围、导入和恢复均留证。真实扩展重验 R1，急刹与凭证撤销从权威路径回读。桌面签名预发布制品通过包体、微浮窗、A/B/C 内存、网络与 8 小时能耗门槛。迁移重复运行零新增，确认未清动旧源。

### Wave 5 · 双原生、对抗验收及性能封板

开发图为 `G4 → {W5-A, W5-B, W5-C, W5-D, W5-E, W5-F}`。接线图为 `W5-C → {W5-A, W5-B, W5-D}`、`{W5-A, W5-B, W5-C, W5-D} → W5-E 的制品验证`，以及 `{W5-E, W5-F} → G5`。W5-F 从首日使用 W4-D 冻结迁移包独立演练，最终核对 W5-E 签收的制品和报告。

| Track ID | 所属端       | 精确独占目录                                        | 交付与独立验证                                                                                                                               |
| -------- | ------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| W5-A     | 移动 iOS     | `apps/ios/`                                         | SwiftUI 三流程、ActivityKit、通知、设备签入、扫配对码和听写。Xcode 测试加 iOS 真机测转网、回执冲突、活动失效、锁屏功耗及制品体积             |
| W5-B     | 移动 Android | `apps/android/`                                     | Compose 三流程、扫码、BiometricPrompt、Live Updates 与标准通知。Gradle 仪器及真机验证低版本/低权限、转网、任务尾部和 8 小时功耗              |
| W5-C     | 移动/后端    | `crates/{paseo-client-core,paseo-notify}/`          | 接入真实 APNs/FCM 唤醒和设备订阅撤销，完成客户端审批挑战、只读缓存与发件箱。验证服务端推送只带不透明信息、锁屏无后台自建长连接、双端摘要一致 |
| W5-D     | 桌面         | `apps/desktop/native/release/`、`qa/desktop-final/` | 签名 Tauri 安装包、首帧采样、跨端回执验证工具。真实 macOS/Windows 核验浮窗焦点、桌面负载及四处阻塞摘要一致                                   |
| W5-E     | 四端质量     | `qa/release/`                                       | 绑定签名制品和参考机运行图 04–06、19–22，加齐前波图号证据，重跑 R1–R6 以及性能、包体、能耗和内存                                             |
| W5-F     | 后端/运维    | `ops/cutover/`                                      | 隔离试点、导入、回退和对账演练。确认两个账本由单入口先后接管，回退保留新事实和未知动作记录                                                   |

**G5 双原生与出厂验收。** 22 图逐行有对应证据，iOS/Android 实机和 macOS/Windows 签名制品齐备，两种手机分别与真实桌面浮窗通过 R2。R1–R6 全部复验，三口径内存及 §6 的硬线全部达标。旧版基线与新版报告能独立复算。切流演练通过且提交另行决策。

## 6. 并行协作、反例与硬预算

### 6.1 契约变更、独立盲审和原子合并

1. 每波主控发布 `base_sha, buf_digest, tokens_digest, fixtures_digest, uniffi_abi` 及路径、端口、数据、场景登记表。各轨独立工作树和输出路径开工。需要变更共享契约时，轨道只提交请求和样例。主控与语义负责人同意后，串行更新共享路径并发新版指纹。受影响消费者重新生成并重跑。
2. 单轨先独立跑 `cargo xtask verify <TRACK> [--case <NAME>]`。每条轨在自己的证据路径记录命令、环境、原始退出码、实际产物 SHA、场景 ID、水位/事件与性能报告。Mock、真实后台、浏览器、原生系统和真机五类证据分别记录。
3. 每轮由两名与实现隔离的只读审查人独立读同一冻结差异和证据，提交前互不可见。审查覆盖权限/事务/代码边界、回归和测试能否观测权威结果。独立裁决后返工提交回原轨，最多两轮。放行要求 P0/P1 各为 0（P0 指阻止发布的严重错误，P1 指必须修复的关键缺陷）。到两轮仍未满足时保留原报告，由主控提交人工裁决，门禁不豁免。
4. CI 按基准 SHA 检查新增、改名两端、生成物、符号链接解析、依赖和目录授权，逐波要求 0 物理路径重叠。统一检查 `buf lint/breaking/generate`、生成可复现、严格 Rust/TS 检查以及 Swift/Kotlin 编译，拦截旧兼容路径和共享 UI 依赖。单轨验证通过后，在候选提交上原子接入与重验。主控只把通过编译、契约、目录、真接线和阶段测试的候选推进至下一门。
5. `cargo xtask gate gN` 读取该波逐轨证据、真实制品及前波水位。`cargo xtask bench --suite <NAME> --profile reference` 输出可复算结果。测试只启动临时引擎、隔离工作树、测试证书和独立端口。旧版基线读取独立旧制品，生产服务不参与。各项通过、失败、未运行、受阻分开记录。

### 6.2 六项对抗反例与额外产品回归

| 编号与反例           | 首次验证 → 出厂重验                        | 权威判定                                                                                                                                                                   |
| -------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 角色越界          | G2 W2-B/F → G4 W4-B/C → G5 W5-E            | 用临时受控文件验证主控/只读盲审经过终端、受限工具、真实扩展发出越权写请求时被统一拒绝。目标文件哈希与业务事实零变化，增加安全审计                                          |
| R2 跨端竞争          | G1 W1-B/E → G2 W2-F → G5 W5-A/B/D/E        | 两个独立凭证在引擎入口相隔 ≤ 5 ms 提交相反决定，只写一个决定、一个外发，败方拿同一胜者回执。旧版本、篡改摘要、撤销及回执不可见分别覆盖。实窗与两类手机分别成对重验         |
| R3 外部执行不明      | G1 W1-A/C → G2 W2-F → G5 W5-E              | 在审批入账后、执行器确认前终止隔离伴生进程并重启。测试替身分别覆盖未执行与可能已执行。工单进入 `DecidedExecutionUnknown`，外部独立计数证明自动重发为 0，客户端均显示待核查 |
| R4 PID 重用          | G1 W1-C 原语 → G2 W2-F → G3 W3-D → G5 W5-E | 三平台给真实隔离子进程注入同 PID、不同启动时间的登记值，权威校验拒绝，目标信号/误收编均为 0。读取失败和正确指纹作为对照，明确披露确定性替代                                |
| R5 评注重命名/重复行 | G2 W2-B/E/F → G3 W3-E → G5 W5-A/B/E        | 临时仓重命名并插入重复行、删除标记行。唯一项正确迁移。歧义与删除 100% 进待重绑，保留原文和发送记录，错挂数 0                                                               |
| R6 输出风暴          | G3 W3-A/E → G4 桌面签名预发布 → G5 W5-D/E  | 100 ms 内输出 10 MiB 混合多字节与 ANSI，内联 ≤ 64 KiB，全量对象原字节哈希一致，本机审批 P95 ≤ 50 ms。测定窗口内 60fps 且零掉帧，进程足迹不越当期硬线                       |

另将三条产品回归编入 G2/G4/G5。W2-F 验证同一派发的正文分类、正式报告和终态漏报并发、静默派单及进程重启。W4-F 验证四处阻塞原因与一键直达、替换旧决策、清除幽灵权限、旧连接响应丢弃和待上传草稿保留。W5-E 用真机切网、通知缺失、旧凭证撤销及重连冲突重验。通过条件是事实一致、目标准确以及不增外发次数。

### 6.3 性能、内存和资源验收表

参考机固定为 Apple Silicon Mac、x86_64 Windows 11、固定 iOS 和 Android 真机。Linux 作为服务端系统反例执行平台。采样报告包含系统版本、机器编号、构建指纹、网络整形、输入集、原始曲线及进程树。P95 场景至少 100 个有效样本。分别公布旧版同机实测、内控、硬线及新版实测。未达内控说明差距，硬线未达阻塞对应 Gate。

| 工况和测量起止                                            | 内控目标                             | 硬线与测量归属                                                                                                                 |
| --------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 桌面冷启从进程启动到主窗可交互首帧，缓存命中/未命中分列   | P95 ≤ 700 ms（本方案建议）           | P95 ≤ 1,200 ms（本方案新增，W0 锁定负载）。G4/G5                                                                               |
| 移动冷启到本机缓存首屏可交互，绑网追平另计                | < 200 ms                             | P95 < 200 ms，G5 W5-A/B/E                                                                                                      |
| 1440×900、60 Hz，1,000 条时间线叠加持续流和交互           | 60fps（每帧 16.67 ms）               | R6 的采样窗口零掉帧，实际 WebView 帧轨迹与审批延迟同录。G3/G4/G5                                                               |
| 桌面单架构签名压缩包，含引擎、PTY 和 Web                  | 20–30 MiB                            | ≤ 50 MiB，系统 WebView、可选 Node/TS 与首 Provider 下载另列。G4/G5                                                             |
| 移动单设备分发下载包                                      | 14–22 MiB                            | ≤ 35 MiB。iOS 活动扩展增量 < 4 MiB，峰值足迹 < 24 MiB。G5                                                                      |
| A 后台静置，10 个工作区、0 活跃代理、关主窗静置 10 分钟   | 引擎 ≤ 40 MiB，整树 ≤ 110 MiB        | 引擎 ≤ 60 MiB，整树 ≤ 150 MiB。G3 初测/G4 门禁/G5 重验                                                                         |
| B 主窗静置，1,000 事件、0 活跃代理                        | 整树增量 ≤ 250 MiB                   | 整树增量 ≤ 350 MiB，含 WebView、引擎、空闲 PTY。G3/G4/G5                                                                       |
| C 8 活跃执行器，含 PTY、Git/文件监听、TS 宿主             | Paseo 自有 ≤ 420 MiB                 | Paseo 自有 ≤ 550 MiB。G3/G4/G5。引擎、桌面壳/WebView、TS 宿主和外部厂商 CLI 四栏，另列 PTY/平台与整树总和                      |
| 桌面工况 A 连续 8 小时                                    | 单核 CPU < 0.2%，能耗 ≤ 0.10 Wh      | 单核 CPU ≤ 0.5%，能耗 ≤ 0.15 Wh，平均 < 20 mW。G4/G5                                                                           |
| 移动锁屏 8 小时，同一网络和推送基线                       | 额外耗电 ≤ 1 个百分点                | ≤ 2 个百分点，后台无自建心跳长连接。G5                                                                                         |
| 预热本机命令到 SQLite 持久回执                            | P95 ≤ 15 ms                          | P95 ≤ 50 ms，执行器确认时间另列。G1/G2/G3/G5                                                                                   |
| 原生微浮窗触发到可交互帧                                  | < 10 ms                              | P95 < 16 ms，实测不抢焦点。G4/G5                                                                                               |
| LAN 事件到可见，100 ms RTT Noise 审批到持久回执           | LAN ≤ 80 ms，审批 ≤ 300 ms           | LAN P95 ≤ 150 ms，审批 P95 ≤ 500 ms。G4/G5                                                                                     |
| 热重连，断线 < 1 分钟且增量 < 200 条                      | ≤ 100 ms                             | P95 ≤ 150 ms。G1/G4/G5                                                                                                         |
| 重负载重连，断线 30 分钟、100,000 事件、命中缓存、20 Mbps | 摘要 ≤ 1 秒，议题 ≤ 5 秒             | 可操作摘要和待批入口 P95 ≤ 2 秒，完整待办与当前议题 P95 ≤ 10 秒。G1/G4/G5                                                      |
| PTY/命令突发吞吐、背压和重放                              | 首尾部 16 KiB 即时，稳态 100 ms 合并 | R6 的 100 MiB/s 突发，单块 ≤ 64 KiB，PTY 观察者 4 MiB、应用 64 MiB 上限。慢观察者断开并从快照恢复，审批和主窗守各自硬线。G3/G5 |
| 决策与确定性                                              | 重放事实摘要一致                     | 摘要哈希 100% 一致，达成单次外发，运行时代码 `COMPAT = 0`。G1–G5                                                               |

内存用 macOS Physical Footprint 与 Windows Working Set 统计，保持同机同口径。报告逐进程归类，记录共享页处理，避免重复计数。C 工况同时披露外部厂商进程和全树，TS 宿主始终计入 Paseo 自有。桌面主窗冷启硬线是本方案新增，绑定基准和量测起点后使用。W0 的旧版实测只建立对照，不修改蓝图硬线。

## 7. Wave 0 与 Wave 1 可派发工单

主控确定新仓路径、初始分支、可用参考机、旧版制品和测试 Provider 后，可以把下表直接发给各轨。表中的公共位置由 W0-A 先建并交接。每单从同一签收提交开工作树，独占范围继承 §5，归档 `qa/tracks/<TRACK>/`，按 §6 接受两轮以内的独立盲审。真机、厂商认证等资源欠缺时，照常提交可独立完成的契约和回放工作，将具体受阻验收单列。

| 编号 | 发车输入                               | 首个可评审产物与完成定义                                                                                                |
| ---- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| W0-A | 新仓位置、初始分支、三份输入与图集     | 预注册仓骨架和路径所有者。发布描述镜像、协议号段、权限/错误/RPC 表和初始可生成提交。布置 `verify`、`gate`、`bench` 入口 |
| W0-B | W0-A 启动提交、22 图源文件             | 冻结令牌、尺寸、系统遮罩/采样区、22 场景 ID。检查三端生成品逐值相同，设计评审签收                                       |
| W0-C | 同一描述镜像、图号与绑定入口           | Golden Fixture Mock Server、每场景预期结果和故障脚本。桌面浏览器和双原生绑定探针至少各重放一次                          |
| W0-D | 描述镜像、`paseo-client-core` 端口骨架 | UniFFI 绑定名称、结果/错误/取消模型，Swift/Kotlin 各有原生编译验证与取消用例                                            |
| W0-E | 旧版制品、参考机和负载                 | 基线数据、原始曲线、采样脚本与缺项表。对旧版 180 MB 参考值注明未实测或填同机实测值                                      |
| W1-A | G0、SQLite 迁移号段、冻结事件          | 单写者提交接口、最小工作区/主控/话题/输入命令、持久回执、尾部样例。重复重放和断电前后事务验证                           |
| W1-B | G0、权限/接入和签名向量                | 九权限、单次配对、竞争批准、撤销和 Noise 通道。验证依权限看见工单并有唯一外发                                           |
| W1-C | G0、Claude 测试环境、宿主及进程端口    | 参考适配器实接一轮并提交脱敏回放，三平台指纹探针，伴生退出后未知外部动作不重发                                          |
| W1-D | G0、令牌和 01/02/10 样例               | 在 Mock 上交付主窗、首标签、四态输入、焦点环和命令中心。换真地址复验 G1 能力                                            |
| W1-E | G0、UniFFI 导出及重连样例              | CLI 双凭证、加密缓存、连接代次和热重连与重负载恢复报告。与 Rust 引擎核对水位和摘要相同                                  |
| W1-F | G0、03 样例和原生位置                  | macOS/Windows 非激活审批、隐私和焦点探针。与 W1-E 桥接后从同一工单验证双方一致回执                                      |

统一回报应包含轨号、基准与交付 SHA、描述/令牌/样例指纹、路径清单、验收命令及真实退出码、证据位置、两份封存审查与裁决状态。W0-A 交付可消费的描述与初始提交后，同发 W0-B/C/D/E。G0 签收后，同发 W1-A/B/C/D/E/F。G1 过门前预约 Wave 2 所需的隔离多仓环境和完整双审场景。
