# 下一代 Paseo 并行工程改造方案

实施分 5 个波次、22 条轨道，峰值并行 5 条。新仓路径由主控选定。本文中的目录、命令与验收产物均指新仓，命令是各轨要实现的验收入口，尚未运行。架构与范围依据 [终裁架构蓝图](next-gen-rust-architecture-blueprint.md)。

波次编号采用本次派工口径。蓝图 §6.5 的无界面闭环由 G1 验收，基础设施由 G0/G2 验收，桌面由 G3 验收，移动和切流由 G4 验收。P0-0 负责旧版动工前采样。各功能轨在对应的旧版可执行指标留证前，只做接口对照和测试样例准备。单 Provider 黄金闭环、四项早期反例和旧版基线过 G1 后才准实现第二家 Provider。本计划把产品扩面安排在 P4。技术选型、产品范围和出厂硬线沿用蓝图。全文的“CAS 审批”指按版本原子裁决，“内容对象仓”指按 SHA-256 存证据，代码和测试命名保持区分。

## 一、目标新仓 Monorepo 目录与物理隔离边界

```text
paseo-next/
├── .github/                    P0-0  注册 CI 工作流、权限与合并保护
├── Cargo.toml / Cargo.lock      P0-0  Rust 工作区和锁文件的唯一写入人
├── package.json / pnpm-*        P0-0  JS 工作区和锁文件的唯一写入人
├── rust-toolchain.toml / .cargo/ P0-0  工具版本与 cargo xtask 别名
├── proto/                      P0-0  唯一跨进程契约与 Buf 配置
├── contracts/                  P0-0  目录授权表、编号表、证据格式、冻结指纹
├── ci/                         P0-0  跨轨门禁、平台矩阵与发布作业骨架
├── tools/
│   ├── xtask/                  P0-0  验收入口与门禁驱动
│   ├── baseline-capture/       P0-0  旧版参考机采样入口
│   └── history-import/         P4-C  单向迁移工具
├── crates/
│   ├── protocol/               P0-0  prost 生成、统一信封、编码公用层
│   ├── workspace-ports/        P0-0  Rust 端口类型及依赖方向
│   ├── client-uniffi/          P0-0  绑定声明、生成入口和 ABI 骨架
│   ├── core-ledger/            P0-A  主控、任务、派发与隔离信箱规则
│   ├── event-log/              P0-A  SQLite 单写者设施、事件、外发、证据对象
│   ├── auth/                   P0-B  认证、配对、授权交集
│   ├── attention/              P0-B  审批状态机与单胜者裁决
│   ├── relay/                  P0-C  Noise NK 端点及传输
│   ├── provider-supervisor/    P0-D  参考伴生宿主治理
│   ├── engine/                 P1-A  生产引擎入口、命令事务与能力组装
│   ├── client-core/            P1-B  Rust 同步、快照及原生绑定实现
│   ├── cli-golden/             P1-B  无界面验收驱动
│   ├── process-identity/       P1-C  三平台最小身份探测原语
│   ├── pty-daemon/             P2-A  独立终端、终端端口适配
│   ├── file-observer/          P2-B  监听、搜索、受控文件操作
│   ├── git-worktree/           P2-C  Git、工作树与脚本调度
│   ├── service-proxy/          P2-C  服务反代、隧道权限适配
│   ├── process-supervisor/     P2-D  生产进程治理、游离观察原语
│   ├── cli/ / quota/           P2-D  生产 CLI、多账户配额预测
│   ├── composer-queue/         P3-C  输入队列命令与收编服务
│   ├── review-notes/           P3-D  评注、恢复草稿及互转策略
│   └── provider-native/        P4-C  稳定协议 Rust 适配
├── packages/
│   ├── proto-client/           P0-0  Protobuf-ES 生成与线格式模型
│   ├── provider-host/          P0-D  无状态伴生主体及 Claude 参考适配器
│   ├── provider-adapters/      P4-C  JS SDK 适配扩展包
│   ├── desktop-tauri/          P3-A  原生壳、微审批、安装包
│   ├── desktop-web/            P3-B  Web 主工作台和独立静态入口
│   ├── desktop-composer/       P3-C  输入区组件及只读游离会话面板
│   └── desktop-review/         P3-D  右侧验证抽屉
├── mobile/
│   ├── ios-swift/              P4-A  SwiftUI、活动扩展、签名、真机测试
│   └── android-compose/        P4-B  Compose、活动通知、签名、真机测试
├── extensions/
│   ├── forge-checks/           P4-D  默认随附 Forge 扩展
│   ├── hub-bridge/             P4-D  可选官方 Hub 桥
│   ├── sandbox/                P4-D  插件权限、声明式槽位与隔离
│   └── optional-adapters/      P4-D  受限可选扩展入口
├── qa/                         各轨只写 qa/tracks/<轨号>/，其他路径见 §三
└── ops/cutover/                P4-E  试点、回退与发布证据汇总
```

目录路径以树图为准。对外产物维持 `paseo-engine`、`paseo-relay`、`paseo-pty-daemon`、`paseo-fs`、`paseo-git`、`paseo-process`（身份原语 crate）、`paseo-cli`、`paseo-client-core` 等蓝图名称。P0-0 预建注册外壳、包清单与轨道占位，使各轨开工时已有编译入口。发车后该轨写自有路径。工作区根清单和根锁文件由主控单写，新增依赖由轨道提交机器可读变更申请。临时构建输出进各轨独立目标目录。

### 平台依赖方向与持续集成门禁

- 引擎是唯一领域写入进程。`event-log` 持有库连接与写事务能力。`core-ledger`、`auth`、`attention` 等领域 crate 通过冻结的事务接口提交变更。平台 crate 实现 `workspace-ports`，由 `engine` 装配。任何常规能力均经引擎授权入口。终端守护可持久化自身生命周期记录和强杀意图，不能写领域库。
- 桌面 Web 仅消费 `proto-client` 与自己的 Web 包，Tauri 原生壳与手机消费 Rust `client-core`。Android 和 iOS 分别装载本机生成绑定。CLI 走同一 Rust 客户端。只在核心与生成层共享非 UI 契约。静态入口直接消费 Web 包及公开客户端协议。
- P0-0 建立 `buf lint proto`、`buf breaking proto --against "$PASEO_PROTO_BASELINE"`、`buf generate proto` 及重复生成比对。`PASEO_PROTO_BASELINE` 由 CI 取最近冻结的 Buf 描述镜像，G0 首次封存。新旧 Paseo 协议握手是独立版本，后续 `breaking` 比较只针对新协议。
- 必过 `cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --locked`。Linux、macOS、Windows 分别执行涉及各自系统接口的用例。Swift/Kotlin 骨架按平台编译。TS 依赖使用 `pnpm install --frozen-lockfile`，各包按约定跑类型检查与测试。
- `cargo xtask check-platform-boundary` 查 Cargo 依赖图、条件编译、跨包引用和数据库连接权限。`cargo xtask check-ui-isolation` 查 TS 模块实际解析、Swift/Gradle 依赖及打包清单，包括符号链接和传递引入，拦截跨端组件、样式、路由和 RN/Expo 运行时。
- `cargo xtask check-zero-compat` 扫新路径手写源码、发布配置与迁移接线中的历史条件分支，结果必须为 `0`。词句说明和测试对照样本不计入运行代码。`cargo xtask check-track-boundary --track <ID> --base <SHA>` 对比冻结基线，校验改名的两端、生成文件和根清单写入归属。`cargo xtask check-registry` 校验 SQL 编号、枚举、公开命令与验收用例清单。

## 二、波次依赖拓扑与关键路径

```mermaid
flowchart LR
    S["选定新仓与参考机"] --> P00["P0-0 契约、CI、采样入口"]
    P00 --> B0["旧版初始基线证据"]
    P00 --> A0["P0-A / B / C / D：四轨并行"]
    B0 --> G0{"G0 底座可组合"}
    A0 --> G0
    G0 --> A1["P1-A 引擎 / B 客户端 / C 反例 / D 基线"]
    A1 --> G1{"G1 单 Provider 黄金闭环"}
    G1 --> A2["P2-A PTY / B 文件 / C Git反代 / D 进程CLI配额"]
    A2 --> G2{"G2 基础设施高保真"}
    G2 --> A3["P3-A 壳 / B 工作台 / C 输入 / D 验证"]
    A3 --> G3{"G3 桌面可交付"}
    G3 --> A4["P4-A iOS / B Android / C Provider迁移 / D 扩展 / E 发布验证"]
    A4 --> G4{"G4 原生双端、6反例、A/B 出厂证据"}
    G4 --> R["独立切流决策"]
```

每波实际并发为 **1 → 4 / 4 / 4 / 4 / 5**，共 22 条轨道。每个括号内工单在上一门通过后同时启动。下表的接线依赖可以用冻结端口和对照样例先实现，退出时必须用真实产物重验。P4-E 从首日准备试点数据与回退演练，其最终判定等同波四轨的签名产物。波次由门禁通过触发。

| 门禁              | 退出条件及权威证据                                                                                                                                                                                                                                                                                                                           | 后续解锁                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| G0 底座可组合     | 首份旧版可执行项基线已在固定四端参考机归档。协议描述、生成指纹和端口锁定。P0-A 至 D 独立通过落盘重开、CAS 单胜、Noise 向量、Claude 参考适配回放的组件门禁。`cargo xtask gate p0` 汇总四轨证据。                                                                                                                                              | 黄金竖切                                   |
| G1 黄金闭环       | 单工作区、单 Claude 参考 Provider、两项任务与独立快照。真实 SDK 成功跑一组临时仓演练，竞争和故障可用脱敏回放重复。两端同一回执、两名盲审员同一冻结补丁且报告封存前隔离、裁决证据可沿序号回溯。杀进程重启零丢单，反例 R1–R4 通过。命令持久回执 P95 ≤ 50 ms，重连摘要/待办 ≤ 2 s、当前议题 ≤ 10 s。旧版基线对照表签收。`cargo xtask gate p1`。 | 生产基础设施与未来新增 Provider 的实现准入 |
| G2 基础设施高保真 | 对真实组件重跑 G1。引擎强制重启，终端程序持续运行且重放无重影。25 万条目仓中交互 Git 无饿死，文件监听退避和三平台 PID 防误收编通过。伴生崩溃进入可核查态，与百万字节输出风暴的服务端预算一起过线。`cargo xtask gate p2`。                                                                                                                    | 桌面并行                                   |
| G3 桌面可交付     | 实际 Tauri 签名包完成桌面主链路、焦点回归、权限确认、R5 和 R6 UI 条件。包体、三工况内存、8 小时能耗、微浮窗、局域网/跨网和重连预算按 §五过线。`cargo xtask gate p3`。                                                                                                                                                                        | 原生移动、Provider、扩展与发布验证         |
| G4 出厂证据可核查 | iOS/Android 签名包、全 Provider、迁移、扩展与回退演练产物齐全。实际桌面和手机跑过 R1–R6 与四端预算，零兼容分支，A/B 证据和试点回退交接已签收。`cargo xtask gate p4`。                                                                                                                                                                        | 提交发布与切流决策                         |

最早的硬路径是 `P0-0 → G0 → P1-A/B 接线并通过 R1–R4 → G1 → P2-A/B/C/D 真实基础设施组合 → G2 → P3-A/B/C/D 桌面实机门禁 → G3 → P4-A/B/C/D 交付 → P4-E 汇总 → G4`。各波的最后一项硬验收均可阻塞下一波。优先预约四端参考机和桌面、手机两轮 8 小时采样窗口，P0 和 P4 均需留档。

## 三、逐波次派工手册

所有轨道独占列出的实现路径和 `qa/tracks/<本轨号>/**`。`cargo xtask verify <ID>` 由 P0-0 实现调度，按 `qa/tracks/<ID>/checks.toml` 执行命令，输出环境、输入摘要、真实退出码和证据索引。`--case <名称>` 精确选用例。`gate pN` 从固定提交读取所有前波硬门、当前波验收和指定真机证据。测试在临时工作区、独立数据库和临时端口执行。依赖实际外部 Provider、设备或签名的用例，缺资源即报受阻。

每轨两轮验收由两名独立只读审查人完成。第一轮看权威、接口和写边界，第二轮从固定样例独立重跑反例和资源门槛。报告写入两份独立信箱，提交之前彼此不可见。主控等齐再裁决，并复查返工提交是否改变证据。以下每轨单列两轮检查重点。

参考路径按仓根解析。只读取证基线为 Paseo `ea574b1b5`、Orca `aa7691f7`、T3 Code `ddeb226831`、Agent HUD `86c43212`。旧仓当前工作树中的未提交文件仅作行为线索，测试样本须从可固定的提交或脱敏快照取得。

### Phase 0 · 契约底座与四条核心轨

#### P0-0 · 协议、绑定、CI 与基线采样入口

- **前置**　主控给出新仓绝对路径、初始分支和四端参考机。固定工具链及共享编号后即可发车。
- **独占**　`.github/**`、`.cargo/**`、根 `Cargo.toml`、`Cargo.lock`、`rust-toolchain.toml`、`package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`.gitignore`、`README.md`、`proto/**`、`contracts/**`、`ci/**`、`tools/{xtask,baseline-capture}/**`、`crates/{protocol,workspace-ports,client-uniffi}/**`、`packages/proto-client/**`。
- **源码映射**　Paseo `packages/protocol/src/messages.ts`、`docs/protocol-validation.md`。T3 Code `packages/contracts/src/checkpointDiff.ts`。以声明和测试覆盖范围为参考。
- **交付**　冻结 §四完整契约、Buf 描述镜像、prost/Protobuf-ES 生成、Swift/Kotlin UniFFI 编译探针、轨道注册和工具版本。兼容性样本覆盖 `2^53 + 1`、`u64` 上界、未知枚举、大帧截断及错误映射。基线采样明确参考机、参考旧版制品、环境和复用原始数据位置。
- **验收命令**　`cargo xtask verify P0-0` 通过双次生成哈希相等、Rust/TS 相互解码、Swift/Kotlin 绑定编译、编号/路径门禁的正反例，以及 `cargo xtask baseline capture --edition old --suite startup --profile reference` 的原始采样入口。冻结前旧版可执行基准已采样并归档。
- **两轮盲审**　① 线格式、字段归属、注册和锁文件写权限。② 从干净检出复建，验证任一端 64 位截断、破坏性字段变更、跨轨写入时门禁会失败。

#### P0-A · SQLite WAL 账本、主控与盲审信箱

- **前置**　P0-0 冻结 `EventEnvelope`、事务端口、编号与对象仓接口。P0-B 并行提供规则端口。
- **独占**　`crates/core-ledger/**`、`crates/event-log/**`，含各自 SQL 迁移分片。
- **源码映射**　Paseo `packages/server/src/server/{topic-threads/store.ts,agent/main-control-autopilot.ts,agent/orchestration-playbooks.ts}`。T3 Code `apps/server/src/{persistence/OrchestrationEventStore.ts,orchestration-v2/EventSink.ts,orchestration-v2/EffectOutbox.ts}`。
- **交付**　SQLite WAL 单写者原子提交事实、幂等回执、外发动作与水位。主控唯一身份及代次、15 分钟空闲可回收、DAG 任务、运行实例与派发前预签 `dispatch_prompt_id`、写域锁与冻结快照、隔离信箱及封存判定。事件覆盖区间与整轮分页、`Unattributed` 分区、保留摘要的内容对象仓。在 `crates/event-log/src/output_hub/` 实现 `CommandOutputHub` 有界环形缓冲、订阅尾部快照和落后时重置。P1-A 或主控装配命令输出入口，P2 在真实守护负载下重验。只有同一代次同一冻结补丁可进入裁决，同模型家族给出相关性提示。
- **验收命令**　`cargo xtask verify P0-A` 在提交点前后杀测试进程，检查事务无半写、事件序号单调、对象摘要一致、重复及乱序回放得到 100% 相同摘要。两任务分别有独立基准及派发 ID，互读信箱与缺封存裁决拒绝。
- **两轮盲审**　① 单写者与授权后的事务边界、角色隔离、快照归属。② 中断后重放和回执关联，检查分批持久化和垃圾对象回收是否破坏证据。

#### P0-B · 权限交集与统一注意力/CAS 审批

- **前置**　P0-0 冻结权限位、命令和凭证签名载荷。P0-A 的写事务由端口接入。
- **独占**　`crates/auth/**`、`crates/attention/**`，含各自 SQL 迁移分片。
- **源码映射**　Paseo `packages/server/src/server/{authorization/operation-permissions.ts,agent-attention-policy.ts,agent/tools/paseo-tools.ts}`、`docs/{permissions,connected-hosts}.md`。T3 Code `apps/server/src/orchestration-v2/CommandPolicy.ts`、`apps/mobile/src/features/threads/PendingApprovalCard.tsx`。
- **交付**　九项资源权限、一次性配对、凭证吊销与轮换、`Caller ∩ Link ∩ ActorRole` 集中判定。`NeedsYou` / `Waiting` 二分。审批签名绑定工单、代次、动作摘要与单次决定。并发败方回读胜者，重复命令复用持久回执。放行和外发记录同事务，未知执行显式停住待核查。
- **验收命令**　`cargo xtask verify P0-B` 重跑两设备同工单相反请求，唯一决定、回执与外发动作。旧版本、错误摘要、吊销、两级委派、租约过期和重放签名均按 §四返回确定性结果。
- **两轮盲审**　① 权限闭包、签名原文与审计脱敏。② 乱序、撤销、同 ID 重放和可能已执行但无回执的恢复分支。

#### P0-C · Noise NK 与中继高保真翻译

- **前置**　P0-0 冻结新业务握手和传输端口。外层保护记录沿用蓝图 §3.2。
- **独占**　`crates/relay/**`，含脱敏/公开测试向量来源说明。
- **源码映射**　Paseo `packages/relay/src/{protected-records.ts,secure-channel.ts,noise/cipher-state.ts,noise/fixtures/nk-25519-chachapoly-sha256.json}`、`docs/relay-endpoint-security.md`。Orca `cloud/apps/relay-edge/src/host-relay-handshake.ts` 用于对照角色与错误边界。
- **交付**　NK 握手、固定 prologue、发送计数先预留、接收认证后推进、分片总长预检。客户端 `4002` 停止重连，`4003` 拒绝坏记录。服务端对应 `1011` / `1008`。统一业务帧走加密保护记录，连接与业务权限分层。
- **验收命令**　`cargo xtask verify P0-C` 通过标准向量和 Rust/旧版 Noise 对照样本，验证并发发送计数唯一、重放和畸形分块不产出明文、错误关闭码准确且接收内存受上限约束。
- **两轮盲审**　① 计数器、跨分片认证边界及密钥来源。② 多连接、掉线和错误状态路径，验证停止重连和内存约束。

#### P0-D · 单 Provider 无状态伴生宿主

- **前置**　P0-0 冻结 Provider ABI、受限 MCP 端口、命令确认与未知执行态。与 P0-A/B 用固定样例联调。
- **独占**　`packages/provider-host/**`、`crates/provider-supervisor/**`。
- **源码映射**　Paseo `packages/server/src/server/agent/providers/provider-runner.ts`、`packages/server/src/server/agent/mcp-server.ts`。T3 Code `apps/server/src/provider/{ProviderHostLive.ts,ProviderInstallationGate.ts}`。
- **交付**　首家默认 Claude 参考适配器，受保护 `stdio` 或本地套接字二进制通信。进程按需启动、环境白名单、单派发工作树与 MCP 会话作用域、引擎保管会话句柄、宿主崩溃熔断。记录脱敏官方 SDK 回放样例。冻结供 P4-C 注册外部适配包的入口。
- **验收命令**　`cargo xtask verify P0-D` 启动冻结的单适配器，生成一轮指令、工具审批、接纳、结束的回放证据。在测试宿主退出后恢复或报告未知，验证引擎凭证不出进程、无宿主直写 SQLite、自动重发未确认动作次数为 0。
- **两轮盲审**　① 官方适配与权限限界、路径和环境白名单。② 回放身份跨进程一致，崩溃后重连没有已接受动作的重复授权。

### Phase 1 · 单 Provider 黄金竖切与旧版基线

#### P1-A · 引擎组装与黄金场景命令入口

- **前置**　G0。以 P1-B 的双客户端驱动和 P1-C 的三平台身份探针作为门禁接线输入。
- **独占**　`crates/engine/**`。
- **源码映射**　Paseo `packages/server/src/server/{websocket-server.ts,agent/tools/paseo-tools.ts,schedule/service.ts,schedule/agent-limit-recovery.ts}`。T3 Code `apps/server/src/orchestration-v2/{ProviderTurnStartService.ts,ProviderRuntimeRecoveryService.ts}`。
- **交付**　真实 SQLite、统一命令权限入口、Noise、本地受保护套接字、单 Claude 宿主统一接线。单工作区两个真实临时 Git 快照和两条执行支路。出于本波范围，先用受控临时 Git 端口，不预支 P2-C 的生产调度。至少一项进入阻塞审批和两轮盲审，证据按派发 ID 取回。固定角色只经调度器注册，盲审拿只读快照及各自信箱能力。受管执行进程用只读挂载或等效的系统隔离实际保护审查输入，从受限 MCP 端口发报告。隔离不可用时拒绝启动只读盲审。P1 准备受限槽位的入口替身，G4 换实际沙箱。多主机采用资源所归主机和独立水位。留出本地日程/心跳、文件、终端、Provider、队列与插件端口的接线点。日程幂等，`Waiting` 只在已知重置时间与厂商稳定指纹齐备时自动恢复。
- **验收命令**　`cargo xtask verify P1-A --case golden` 以临时身份和单 Provider 跑双任务并行、签名审批、冻结摘要、两封隔离报告和独立裁决，最终摘要能逐事件回溯。`cargo xtask verify P1-A --case durable-receipt` 检查 P95 ≤ 50 ms 和重启零丢单。
- **两轮盲审**　① 命令网关、真实状态机、工作树与审查快照限定。② 崩溃后从持久证据复建，验证派发身份无串味、外部动作状态不伪报。

#### P1-B · 双客户端、重连与无界面驱动

- **前置**　G0。联调依赖 P1-A 实际命令网关、P0-C Noise 端点；开发可消费 G0 消息样例。
- **独占**　`crates/client-core/**`、`crates/cli-golden/**`。
- **源码映射**　Paseo `packages/app/src/runtime/{host-runtime.ts,replica-cache/row-store-sqlite.ts}`、`packages/app/src/timeline/viewed-timeline-sync.ts`。T3 Code `apps/mobile/src/features/connection/useConnectionController.ts`。
- **交付**　`paseo-cli-golden` 用两份凭证和独立序号水位模拟桌面与手机，从同一生产协议跑审批和追平。`paseo-client-core` 实现加密本地副本、按主机保存 `(epoch, seq)`、增量覆盖区间/整轮分页、热重连、摘要先行和幂等指令发件箱。离线草稿可保存；审批须联网取回当前版本并证明凭证。以 G0 UniFFI 骨架导出视图与动作，待办列表和摘要首屏一起恢复，当前议题及活动详情随后补齐。
- **验收命令**　`cargo xtask verify P1-B --case reconnect` 通过热恢复与 30 分钟、10 万持久事件、20 Mbps 重负载。P95 热恢复 ≤ 150 ms、可操作摘要/待批入口 ≤ 2 s、当前议题 ≤ 10 s。重复与乱序后两客户端与引擎事实摘要哈希 100% 一致。
- **两轮盲审**　① 单主机水位规则、缓存过期、审批签入与发件箱分流。② 断线、重置纪元和长尾分页重验，验证恢复期间命令入口可操作且未确认审批无自动续发。

#### P1-C · 反例 R1–R4、三平台身份探针

- **前置**　G0。用预冻结端口制备反例；最终用 P1-A/B 实际产物验收。
- **独占**　`crates/process-identity/**`、`qa/fixtures/golden/**`。
- **源码映射**　Paseo `packages/server/src/terminal/terminal-worker-processes.ts`、`packages/server/src/server/authorization/operation-permissions.ts`。Agent HUD `src/crates/platform/src/os/unix/pids.rs`、`src/crates/agents/src/claude/processes.rs`。Orca `src/main/providers/pty/process-inspection.ts`。
- **交付**　R1–R4 验收编排、实际引擎与单适配器重启轨迹、三平台真实 `pid + start_time` 读取原语。PID 重用采用可重复身份替换和真实子进程互证，覆盖启动时间拒读、变化与目标未收到信号，详情见 §五。将相同生产原语提供 P2-D。
- **验收命令**　`cargo xtask verify P1-C --case r1-r4` 在 macOS、Windows、Linux 对真正命令入口跑越界、5 ms 并发相反裁决、外部执行回执丢失、PID 复用防误收编，四例全部通过。
- **两轮盲审**　① 测试能观察目标文件、进程与账本的独立权威后置状态。② 换杀进程时点、乱序及重启，三平台证据复检。

#### P1-D · 旧版基线复测与 A/B 对照

- **前置**　G0、P0-0 的旧版初始样本。P1-A/B 提供新协议适配和黄金证据，实测入口可以先行准备。
- **独占**　`qa/baselines/**`，含各固定参考机运行说明及 `baseline.json`。
- **源码映射**　Paseo `docs/{qa,ad-hoc-daemon-testing,terminal-performance,browser-capture-harness}.md`、`packages/app/src/runtime/host-runtime.ts`。T3 Code `apps/desktop/src/telemetry/DesktopTelemetryPublisher.ts`。
- **交付**　旧版同机、同负载 A/B 基线表，补齐首轮原始数据的重连、足迹、能耗、包体和可操作性定义。缺少旧版同语义能力时逐项记录缺项和可比较范围。隔离旧版本历史快照和测试主机，不使用生产守护进程。保留采样签名和环境信息给 G3/G4 重放。
- **验收命令**　`cargo xtask verify P1-D --case baseline` 校验四端环境、8 小时曲线、签名包体、进程树四栏和同负载重连。将初采与复测偏差按环境逐项解释。P1 功能当期只要求 G1 对照项出结果，桌面/手机真实新版数据分别在 G3/G4。
- **两轮盲审**　① 同机同数据、采样起止点、子进程归集。② 独立复核制品、调节网络后的证据、统计与缺项标注。

### Phase 2 · 生产守护与系统接口高保真翻译

#### P2-A · 独立 Rust 伪终端守护

- **前置**　G1，G0 固定 `PPTY` 帧头、身份原语和平台端口。P2-D 进程治理在组合门禁接入。
- **独占**　`crates/pty-daemon/**`。
- **源码映射**　Paseo `packages/server/src/terminal/{terminal-worker-frames.ts,terminal-worker-runtime.ts,terminal-worker-pool.ts,terminal-worker-ownership.ts,terminal-worker-reaper.ts}`。Orca `src/main/providers/pty/{provider-contract.ts,process-info.ts}`。
- **交付**　独立存活、双代排空，显式版本帧替换 `v8.serialize`。控制走 Protobuf，输入输出重放为 ≤ 64 KiB 原始块。独立进程与安全套接字、一次性握手密钥、关闭意图记录。输出采用 4 MiB 单观察者断连重放与 64 MiB 应用高水位。10,000 行无头屏幕状态重放先排空缓冲，并保留光标样式、鼠标协议、Kitty 键盘和 Windows 输入模式。
- **验收命令**　`cargo xtask verify P2-A` 杀引擎与重启时子程序不中断。协议版本切换时老终端排空，新终端进入新守护。断开慢观察者后重放无丢行无重影，高水位可测且控制通道达标。
- **两轮盲审**　① 线格式、进程归属、强杀意图持久化。② 实际 PTY 屏幕差异、慢观察者隔离和切换失败时端口清理。

#### P2-B · 原生文件监听、受控文件读取与搜索

- **前置**　G1。冻结 `FileObserverPort`、路径判定和事件游标，与 P2-C 冻结等待及刷新接口。
- **独占**　`crates/file-observer/**`。
- **源码映射**　Paseo `packages/server/src/server/file-observer/internal/{native-recursive.ts,linux.ts,observation.ts,service.ts}`、`docs/file-observation.md`。Orca `src/main/runtime/files/watch/{file-watcher-host.ts,file-watcher-leases.ts}`。
- **交付**　macOS/Windows 原生递归句柄加父目录补扫，Linux 目录级 `inotify` 并剪掉忽略子树。分类 `stat` ≤ 32 并发。条目超过 250,000 时切换轮询，5 s 倍增至 60 s，上报变化即回到 5 s。`.git` 一次性探测失败进入受控轮询。退订和更新忽略规则完成时旧句柄与迟到回调归零。文件读写、编辑传输和全文搜索均由引擎授权后进入指定检出目录。
- **验收命令**　`cargo xtask verify P2-B` 用 249,999 / 250,000 / 250,001 条目对照，记录实测并发、句柄数、探测失败、回调归零和 5/10/20/40/60 s 退避。并行执行高优 Git 时验证读写与监听互不阻塞。
- **两轮盲审**　① 平台语义、资源释放、目录及链接边界。② 容量临界、网络盘代用环境、系统断连后重订与错误抑制。

#### P2-C · Git 三车道、Worktree 与服务反代

- **前置**　G1、`GitPort`、`ServiceProxyPort` 和工作树权限。P2-B 提供文件变更序列作为组合输入。
- **独占**　`crates/git-worktree/**`、`crates/service-proxy/**`。
- **源码映射**　Paseo `packages/server/src/{utils/git-process-scheduler.ts,server/workspace-git-service.ts,server/service-proxy.ts}`。Orca `src/main/runtime/rpc/methods/agent-launch/agent-launch-worktree-creation.ts`、`src/shared/agent-launch/startup/setup-agent-startup-policy.ts`。T3 Code `apps/server/src/vcs/{worktreeRemoval.ts,checkpointCaptureIndex.ts}`。
- **交付**　`high > normal > background`，令牌消费时才取任务，默认并发 8、每秒 64 次启动。超时、取消、超限都归还名额。独立 Worktree 写锁、APFS/reflink CoW 与显式普通拷贝回退、`waitForSetup` 就绪后才发首指令、隐藏回合检查点及未推送保护。脚本端口与 `.localhost` 服务反代，公开子域名隧道由授权入口明确启用。
- **验收命令**　`cargo xtask verify P2-C` 固定令牌时钟，在背景满队列时后入高优任务拿到下一个可用令牌。25 万条目组合负载不饿死。初始化失败零派发、取消可回收、云端未备份数据保留、反代注册和回收正确，越权/错域拒绝。
- **两轮盲审**　① 迟选任务、写锁、启用反代的授权与工作区归属。② 同时切换工作树和重启代理，复查挂起队列、服务撤销及未推送提交。

#### P2-D · 三平台进程治理、Rust CLI 与配额预测

- **前置**　G1。共享 P1-C `ProcessFingerprint` 原语，接入 P2-A 终端、P2-C Git 的生命周期端口后验收。
- **独占**　`crates/process-supervisor/**`、`crates/cli/**`、`crates/quota/**`。
- **源码映射**　Paseo `packages/cli/src/commands/daemon/local-daemon.ts`、`packages/server/src/terminal/terminal-worker-processes.ts`。Agent HUD `src/crates/platform/src/os/unix/pids.rs`、`src/crates/core/src/database/metering.rs`。Orca `src/main/claude-accounts/profiles/routing/claude-account-usage-preparation.ts`。
- **交付**　生产命令前重新核验 PID 与启动时间，macOS 走 `proc_pidinfo`，Linux 第 22 字段加 `boot_id`，Windows `GetProcessTimes` 与 Job Object。Linux 清理同时核验会话和 `PASEO_TERMINAL_ID`，缺失显示 `Unconfirmed`。游离观察默认只读。`clap` CLI 支持引擎和项目/工作区/任务常用命令、日志/wait、终端及脚本，稳定机器输出。多账户分开采样窗口，数据不足显示 `Unknown`，预测与生效配额事实分离。
- **验收命令**　`cargo xtask verify P2-D` 三平台验证 pid 复用零信号/误绑定、Windows 保活选择与 Linux 缺身份变量保护；CLI 重跑 G1 核心命令与重连。以已知配额曲线和缺样样本验证重置及预测。
- **两轮盲审**　① 检查信号发送前的身份复核、权限与 CLI 返回语义。② 用进程数据不可读与有限账户样本重跑，确认预测不直接放行或调度。

### Phase 3 · 桌面 Tauri 2 与纯 Web React 工作台

#### P3-A · Tauri 壳与原生非激活微审批

- **前置**　G2。主窗使用 P3-B 的固定静态资源产物入口，微浮窗可独立开发与测试。
- **独占**　`packages/desktop-tauri/**`，包含各平台窗口插件、配置、签名/打包和输入探针。
- **源码映射**　Paseo `packages/desktop/src/main/{trusted-app-frame.ts,proxy/main-window.ts}`。Agent HUD `src/apps/desktop/src-tauri/src/main.rs`、`docs/tao-panel-patch.md`、`src/crates/hud/src/presentation/live_status.rs`。
- **交付**　Tauri 2 原生宿主、应用关闭保留引擎、主窗 WebView 与系统权限隔离。macOS `NSPanel` 非激活和 Windows `WS_EX_NOACTIVATE` 微审批，预热，阻塞置顶，完成气泡 5 s 衰减且悬停暂停。锁屏、录屏/共享遮罩，隐私状态不明时默认遮罩。仅用户主动填写补充反馈时借用焦点，发送或 `Esc` 归还。
- **验收命令**　`cargo xtask verify P3-A` 在参考 Mac/Windows 运行真实打字探针。审批弹出及直接决定零输入焦点丢失，借用后归还，捕屏无明文。可交互首帧 P95 < 16 ms，签名安装包 ≤ 50 MiB，通过 A/B/C 桌面预算采集。
- **两轮盲审**　① 原生桥权限、锁屏与录屏隐私、证据截图脱敏。② 原前台窗口输入不丢，测借焦归还和空闲开销。

#### P3-B · 主工作台、固定首标签与按需时间线

- **前置**　G2、G0 生成模型。模块接线按 P3-C/D 的冻结公共入口，安装包验收使用 P3-A。
- **独占**　`packages/desktop-web/**`。
- **源码映射**　Paseo `packages/app/src/{agent-stream/view.tsx,timeline/viewed-timeline-sync.ts}`。T3 Code `apps/web/src/{components/chat/MessagesTimeline.logic.ts,components/chat/CommandOutputPanel.tsx,state/presentation.ts}`、`apps/server/src/orchestration-v2/CommandOutputHub.ts`。
- **交付**　纯 DOM 三栏工作台，两行各 36 px。项目、工作区、主机与水位、命令中心与 `NeedsYou` 信箱。`Cmd/Ctrl+K` 空查询最近 6 项、200 ms 后加载和稳定高亮，`F6` 焦点环及误关标签恢复。不可关闭的主控首标签，时间线和两行总览按 `topic_id/turn_id` 切换保持滚动。`Hide Successful` 保留语义失败，`Zen` 搜索临时展开后恢复。长命令只在展开时订阅，切走即退订。支持只读证据入口、无障碍和可选自托管静态入口。
- **验收命令**　`cargo xtask verify P3-B` 运行桌面浏览器交互与实包测试。顶栏 ≤ 72 px，切换后可见条目相同，语义失败保持可见，命令折叠后订阅数归零，首块 16 KiB 即时同步，稳态 100 ms 合并。测 1,000 条事件开窗与 R6 性能。
- **两轮盲审**　① 投影、可关闭范围、键盘导航与静态入口真实路径。② 迟到搜索、折叠恢复、尾流风暴的帧级与订阅证据。

#### P3-C · 四态输入、队列原子编辑及游离会话收编

- **前置**　G2，P2-D 的身份和只读发现端口。输入包按 G0 的桌面挂载接口输出。
- **独占**　`packages/desktop-composer/**`、`crates/composer-queue/**`。
- **源码映射**　Paseo `packages/app/src/composer/{input/input.tsx,burst/model.ts,attachments/large-text-paste.ts}`。T3 Code `packages/client-runtime/src/textPaste.ts`、`apps/web/src/{promptStashStore.ts,components/chat/useQueuedRunEdit.ts,components/chat/composerModelMentions.ts}`。Agent HUD `src/crates/agents/src/claude/processes.rs`。
- **交付**　按主机/工作区/目标流分开保存 Draft、Stash、Editable Queue、Accepted Command。输入法组合不提交。UTF-8 ≥ 32 KiB 粘贴先存附件，失败保留原文。可显式请求内联，大于控制内联上限时转旁路承载，再按内联语义交给引擎。暂存成功后清输入，恢复冲突给合并/交换/取消。`Alt/Option+Up` 原子取回未派发条目和附件，已接纳条目仅显式中止。`@model` / `@chat` 是结构化引用。游离会话只读并分组，只有 Owner 收编并重新核验 PID、启动时间和工作树归属后才进入受管状态。
- **验收命令**　`cargo xtask verify P3-C` 验证 32 KiB 临界、多字节、上传失败、输入法及晚到响应。并发拉回与派发最多一个成功，草稿和附件摘要无损。收编前写入和进程信号数均为 0。
- **两轮盲审**　① 保存、派发、队列所有权与跨会话守卫。② 断线、焦点变化、重复提交和游离 PID 复用。

#### P3-D · 验证抽屉、评注和受控会话互转

- **前置**　G2、Git/终端/进程端口。P4 实际 Forge 扩展前先消费契约对照样例。
- **独占**　`packages/desktop-review/**`、`crates/review-notes/**`。
- **源码映射**　Paseo `packages/app/src/{review/anchor.ts,review/store.ts,git/recovery/draft.ts}`。Orca `src/shared/file-review/diff-comment-types.ts`、`src/renderer/src/components/{diff-comments/useDiffCommentDecorator.tsx,native-chat/pane/actions/NativeChatResumeInCliButton.tsx,tab-bar/session-actions/cli-chat-resume-close-terminal.ts,right-sidebar/source-control/commit/recovery-notice.tsx}`。
- **交付**　Diff、文件预览、Git、终端和外部检查抽屉。评注绑定检出、差异侧和内容指纹。唯一匹配才能跨重命名定位，歧义或删除进入 `Unanchored`。独立记录 `sent_at` 和 `resolved_at`，支持 `Reopen`，并发二次编辑保留草稿。聊天/终端显式 `Resume/Fork/Observe`，握手就绪后切换，回切前重验身份与同标签分屏。Git 异常产出有 SHA、命令退出码、冲突指纹和停止条件的草稿，用户发送后才开始处理。
- **验收命令**　`cargo xtask verify P3-D` 过 R5，唯一上下文正确定位，重复与被删项保留原文且零错挂。互转失败保留原视图。未确认草稿的 Git 写入和重试次数为 0。
- **两轮盲审**　① 上下文指纹与人工验证权限、终端关闭条件。② 重命名、重复或删行、重入编辑和跨分屏回切。

### Phase 4 · 纯原生移动、Provider、扩展与出厂集成

#### P4-A · iOS SwiftUI、UniFFI 与 ActivityKit

- **前置**　G3、P1-B 客户端核心、G0 推送信封和绑定。测试准备可消费固定 iOS 制品样例。
- **独占**　`mobile/ios-swift/**`。
- **源码映射**　Paseo `packages/app/src/push-notifications/index.native.ts`、`docs/notifications.md`。Orca `mobile/src/notifications/dismissal/native-push-dismissal.ios.ts`。参考通知交付与确认语义，视图用 SwiftUI 重建。
- **交付**　原生三件事首屏，`NeedsYou` 生物验证签名、结论和只读 Diff、`Waiting` 折叠、向主控发话和系统语音听写入草稿。UniFFI 共享离线副本与幂等发件箱。APNs 不透明唤醒，ActivityKit / 灵动岛只放脱敏汇总。8h 和 4 KB 边界、平台失效或限流降级到标准通知及 App 信箱。锁屏深链先重取工单版本。
- **验收命令**　`cargo xtask verify P4-A` 运行 Xcode 测试和参考真机脚本。单设备包 ≤ 35 MiB，活动扩展增量 < 4 MiB、峰值足迹 < 24 MiB，冷启动 < 200 ms。真机 8 小时额外耗电 ≤ 2 个百分点，四端重连门槛与真实跨端 5 ms 抢答过线。
- **两轮盲审**　① 锁屏展示、系统唤醒和凭证绑定，高风险动作需要在线快照。② 真机跑限流、活动到期、转网、推送缺失及超出载荷。

#### P4-B · Android Compose、UniFFI 与 Live Updates

- **前置**　G3、P1-B 客户端核心、G0 推送信封和绑定。促成真实设备上的系统版本分支证据。
- **独占**　`mobile/android-compose/**`。
- **源码映射**　Paseo `packages/app/src/push-notifications/index.native.ts`、`docs/android.md`。T3 Code `apps/mobile/modules/t3-agent-notifications/android/src/main/java/expo/modules/t3agentnotifications/AgentNotifications.kt`。Orca `mobile/src/notifications/foreground-delivery/android-foreground-push.ts`。
- **交付**　原生 Compose 首屏三件事、生物验证签入和只读证据。UniFFI 保持水位及离线草稿，FCM 只带唤醒信封。Android 16+ 的 Live Updates 走系统资格检查。资格缺失、限流、省电或低版本走普通通知和 App 内置顶信箱。系统语音听写仅落草稿。
- **验收命令**　`cargo xtask verify P4-B` 运行 Gradle 仪器测试和固定参考真机。AAB 单设备交付 ≤ 35 MiB，冷启动 < 200 ms，真机 8 小时额外耗电 ≤ 2 个百分点。验证旧版本、拒绝权限、后台冻结、无长连接保活、重连与真实跨端竞争。
- **两轮盲审**　① 系统通知资格、最小权限及 UniFFI 资源退出。② 真机锁屏与转网，独立复查数据、回执和能耗。

#### P4-C · 六家 Provider 与旧历史只读迁移

- **前置**　G3（已含 G1 单 Provider 闭环）、P0-D 宿主注册口、P2-D 稳定进程端口。P4-E 消费迁移产物。
- **独占**　`crates/provider-native/**`、`packages/provider-adapters/**`、`tools/history-import/**`。
- **源码映射**　Paseo `packages/server/src/server/agent/providers/{codex-app-server-agent.ts,opencode-agent.ts,acp-agent.ts,generic-acp-agent.ts}`、`docs/{providers,custom-providers,data-model}.md`。T3 Code `apps/server/src/provider/{ProviderRegistry.ts,ProviderInstanceRegistry.ts}`。Agent HUD `src/crates/agents/src/transcript/metering.rs`。
- **交付**　Claude 参考宿主保留原注册，补齐 Codex/OpenCode/ACP/Pi/Antigravity。协议稳定者 Rust 直连，必须用厂商 SDK 者走隔离 TS 包，各适配记录版本/认证/权限/续会话/限流/确认矩阵及脱敏回放。迁移工具只读原始 `$PASEO_HOME`，先预览计数，单向导入项目和工作区，支持可验证历史证据；缺可靠派发关联的历史放 `Unattributed`，保留原 ID 映射。通过引擎迁移命令写新库，禁止导入凭证及未确认执行，重复导入幂等。
- **验收命令**　`cargo xtask verify P4-C` 每家过模型发现、单轮与工具流、取消、重连、崩溃、未知执行测试，官方 SDK 版本录制回放和最小授权实测各一。迁移前后旧库哈希一致、重复导入不增记录、部分失败可精确归因。无认证环境记录为受阻。
- **两轮盲审**　① 每家协议选择、凭证与权限范围、迁移语义。② 按同一旧样本重跑，检查身份归属、回放和不会激活旧动作。

#### P4-D · Forge、Hub 与受限声明式扩展

- **前置**　G3。使用 G0 扩展槽位/授权契约。P3-D 消费通用外部检查事实，P4-A/B 只显示获准的原生槽位。
- **独占**　`extensions/{forge-checks,hub-bridge,sandbox,optional-adapters}/**`。
- **源码映射**　Paseo `packages/server/src/services/{github-change-requests.ts,github-facts.ts}`、`packages/protocol/src/plugin-registry.ts`、`packages/cli/src/commands/hub/{connect.ts,authority.ts}`、`docs/plugins.md`。Orca `src/renderer/src/store/github/checks/github-checks.ts`。T3 Code `apps/server/src/git/linkCreatedPullRequest.ts`。
- **交付**　默认随附 GitHub/GitLab/Gitea PR 和 CI 只读检查，可选 `paseo-hub-bridge` 仅经显式连接启动，受限 `hub.execute` 且 `4403` 永久吊销。声明式徽章、属性、固定表单动作走清单授权，平台隔离缺失只开放纯协议变换，受信任本机集成须显式开启并审计。提供系统钥匙串单次句柄与可选 STT 槽位。跨工作树共享软链和其他外围适配默认关闭，明确开启才进入相应权限范围。
- **验收命令**　`cargo xtask verify P4-D` 三平台隔离探针，缺隔离时宿主文件和网络直通均拒绝。密钥明文输出数为 0。未授权插件动作和可执行槽位负样本被拒，Forge 红灯仅生成修复草稿，Hub 撤销后重连次数归零。
- **两轮盲审**　① 受限主体、槽位解释器、密钥与隔离降级。② 禁用/吊销、不同应用生命周期、脱敏样例和平台能力拒绝。

#### P4-E · 四端出厂验证、迁移演练与切流材料

- **前置**　G3 与 P1-D 的基线。准备和故障演练从本波启动时即可开工，签发 G4 依赖 P4-A 至 D 实际产物。
- **独占**　`qa/release/**`、`ops/cutover/**`。
- **源码映射**　Paseo `docs/{qa,release,ad-hoc-daemon-testing}.md`。T3 Code `apps/desktop/src/backend/DesktopBackendRecovery.ts`。Agent HUD `src/tooling/parity-oracle/Sources/parity-oracle/main.swift`。
- **交付**　对照四端签名制品、G4 六反例证据、独立试点测试主机和切换手册，记录冻结旧库快照、路由切换和停止条件。模拟回退保留两边库和新仓事件，明确人工对账待执行动作，禁止把新旧账本双写为两个权威。实际生产切流独立授权。
- **验收命令**　`cargo xtask verify P4-E --case release-matrix` 重跑表 §五并以与参照提交绑定的证据签收。`cargo xtask verify P4-E --case rollback-rehearsal` 验证失败门禁能中止试点，恢复旧工作区和既有历史，新库保持可审计。
- **两轮盲审**　① 制品来源、控制权切换和旧数据保护。② 在独立参考机复算证据，演练由预算踩线、崩溃或积压触发的回退。

## 四、共享接口冻结与并行防冲突协议

### 4.1 协议文件和本地端口

`proto/paseo/v1/` 下所有 `.proto` 由 P0-0 物理写入。下表的语义负责人定义含义、样例与用例，按条目提交变更请求。P0-0 负责合并版次和生成品。P0-0 开门时冻结面向五波的公共类型和端口。后续领域实现可在私有模块增加细节。跨轨需要的扩展先冻结增量再接线。

| `.proto` 文件                                    | 语义负责人                | 冻结内容及最早消费者                                                                                                                                |
| ------------------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport.proto`、`errors.proto`                | P0-0，P0-C 校对中继       | 新业务握手、版本/能力、命令与响应、统一错误、关联 ID 和关闭码映射。控制客户端和进程通道消费各自信封。Protobuf 类型由外部云端仓库独立生成。          |
| `identity.proto`、`auth.proto`                   | P0-B                      | 主机/主体/凭证、工作区资源、九项语义权限、配对/吊销、跨主机转授及设备签名。P0-D、P1-A/B 消费。                                                      |
| `ledger.proto`、`artifact.proto`                 | P0-A                      | 仓/检出/主控/议题/任务/派发、只读角色、冻结快照、两轮信箱、裁决、证据摘要与对象引用。P1-A 消费。                                                    |
| `events.proto`、`sync.proto`                     | P0-A，P1-B 联签           | `EventEnvelope` 依蓝图 §4.2 保持 1–16 字段，事件类型和内容独立封装。覆盖区间、整轮分页、摘要与待办先行、读水位及主机纪元。P1-B、P3-B、P4-A/B 消费。 |
| `attention.proto`                                | P0-B                      | `NeedsYou`、`Waiting`、工单状态、决定五元组和单次动作、胜者回执、执行确认及核查。P1-B、P3-A、P4-A/B 消费。                                          |
| `provider.proto`                                 | P0-D                      | 本地受保护通道上的进程会话、派发上下文、外发接纳/结果确认、受限 MCP 调用、证据与取消、宿主错误、适配注册。P1-A、P4-C 消费。                         |
| `terminal.proto`、`command_output.proto`         | P2-A，P0-A 校对流式投影   | PTY 版本/窗口/重放/回压，`SubscribeCommandOutput(run_id, call_id)` 及终止。P3-B/D 消费。                                                            |
| `file.proto`、`git.proto`、`service_proxy.proto` | P2-B 文件、P2-C Git/反代  | 检出根和规范化路径、变更批与取消屏障、队列优先级、Worktree 锁、setup 结果、服务地址与转发授权。P1-A、P3-D 消费。                                    |
| `process.proto`、`quota.proto`                   | P1-C 指纹、P2-D 治理/配额 | PID、启动时间和可选机器启动 ID、确认/未知、只读发现、收编及账户级重置证据。P2-A、P3-C/D、P4-C 消费。                                                |
| `desktop_commands.proto`、`review.proto`         | P3-C 队列、P3-D 评注      | 可编辑队列版本、原子拉回、会话互转模式、评注版本和证据重定位、Git 修复草稿。P3-B 与 P1-A 引擎装配消费。                                             |
| `notify.proto`、`extension.proto`                | P4-A/B 推送、P4-D 扩展    | 唤醒仅 `{host_id,wake_seq,badge_count,category}`。外部检查事实、有类型及长度上限的槽位、受限主体、密钥句柄。P3-D 与移动双端消费。                   |
| `import.proto`、`automation.proto`               | P4-C 导入、P1-A 日程      | 来源摘要、预览/提交回执、幂等账本导入。日程/心跳与窗口重置通过幂等命令。P4-E、P2-D CLI 消费。                                                       |

- **帧和整数**　统一 12 字节业务头，控制通道 `0x01` 软 64 KiB / 硬 256 KiB，`0x02…0x04` 分块 ≤ 64 KiB。`PPTY` 的独立进程信封为 16 字节并明确 `wire_version`。Noise 外层记录保留蓝图 §3.2 边界，单块数据 ≤ 65,513 B。64 位序号类型 Rust/TS/Swift/Kotlin 无损，调试 JSON 用十进制字符串。公开枚举 `0 = *_UNSPECIFIED`。未知整数保留原值并安全显示。分配缓冲前检查总长。普通命令或终端大于 64 KiB 的原文走旁路或对象仓。
- **事实与权限**　只有命令网关做语义校验，业务权限不能靠客户端或厂商名称补发。待审批命令签名绑定主机/工作区、目标动作、版本和决定。正常并发相反决定只有一份写事务及外发动作，已授权败方返回 `AlreadyDecided` 和同一胜者回执。未决定工单的版本冲突返回 `VersionMismatch`，动作摘要不一致或签名/凭证失效不能返回胜者详情。重复 `command_id` 只对同授权及同载荷回读原回执，身份或语义不同需拒绝。`DecidedExecutionUnknown` 是工单事实，`OutcomeUnknown` 是任务态，UI 统一显示待核查，不等同于已执行。
- **事务与数据接口**　冻结 `EngineCommandContext`、`WriteTxn`、`ReadSnapshot`、`OutboxReceipt`、`ArtifactRef`、`CoverageRange`。子域迁移和领域写入经 `event-log` 开库与事务设施。控制事件和旁路输出独立流控。对象先写临时文件并核对完整字节 SHA-256，再由引擎在事务中引用；取消或异常留下的未引用对象按保守回收规则清理。客户端事实摘要使用同一规范字段顺序和规范化哈希样例。
- **生产端口**　`workspace-ports` 锁定 `ProviderPort`、`RelayPort`、`ProcessIdentityPort`、`PtyPort`、`FileObserverPort`、`GitPort`、`ServiceProxyPort`、`SchedulerPort`、`ComposerQueuePort`、`ReviewPort`、`ExtensionPort`。引擎显式装配适配器。轨道维护自己实现与局部测试，接口由 P0-0 统一维护。进程信号及收编都需生产端口临界点再核身份。
- **客户端装配**　`client-uniffi` 固定 ABI、错误、视图快照、动作和取消句柄。`client-core` 实现消费端，Swift/Kotlin 绑定只暴露高层视图和动作。桌面组件包用 `ComposerMount`、`ReviewDrawerMount` 及命令/数据属性接入 `desktop-web`，禁止回向导入 `desktop-web`。Tauri 用固定 `desktop-web` 静态包路径以及精简本机能力白名单。移动双端编译产物由统一生成入口供给，各端写各自构建与投递脚本。

### 4.2 SQLite、事件与错误编号

下表的号段为注册表预留。未分配的可用号写在 `contracts/number-registry.toml`，不提前 `reserved` 成未来不可用号。已退役编号永久 `reserved`，已经发布的号和迁移文件校验和不可复用或覆盖。各波只追加到此后下一可用编号，已记录的迁移按升序逐个执行。`event-log` 收集每个 crate 的只读 SQL 资源并在引擎启动时应用，各写入方只拥有迁移文本。迁移注册由主控归档，晚合并迁移若排在已运行编号之前，须分配新的后续号并重做升级验证。

| 所有者                 | SQLite SQL 号段及起手文件                                                             | `EventType` 号段及起手号                                                                            | `ErrorCode` 号段及起手号                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| P0-0                   | `0000` 为注册表保留                                                                   | `0` 为 `UNSPECIFIED`，`1–99` 预留通用事件                                                           | `0` 未声明，`1–49` 通用，`1 BadFrame`、`2 FrameTooLarge`、`3 UnsupportedVersion`                            |
| P0-A 事件              | `0001–0099` `event-log/migrations/0001_event_outbox_watermark.sql`                    | `100–199`，`100 EventRecorded`、`101 ArtifactPublished`、`102 DeviceWatermarkAdvanced`              | `100–149`，`100 EpochMismatch`、`101 IdempotencyConflict`                                                   |
| P0-A 台账              | `0100–0199` `core-ledger/migrations/0100_workspaces_tasks_dispatches.sql`             | `200–299`，`200 WorkspaceRegistered`、`201 TaskCreated`、`202 DispatchPrepared`、`203 ReviewSealed` | `150–199`，`150 DependencyCycle`、`151 ReviewNotSealed`                                                     |
| P0-B 权限              | `0200–0299` `auth/migrations/0200_principals_credentials_grants.sql`                  | `300–349`，`300 GrantUpdated`、`301 CredentialRevoked`、`302 AccessDeniedAudited`                   | `200–249`，`200 PermissionDenied`、`201 CredentialInvalid`、`202 ProofInvalid`                              |
| P0-B 审批              | `0300–0399` `attention/migrations/0300_tickets_decisions.sql`                         | `350–399`，`350 AttentionOpened`、`351 ApprovalDecided`、`352 DecisionExecutionUnknown`             | `250–299`，`250 AlreadyDecided`、`251 VersionMismatch`、`252 ActionDigestMismatch`                          |
| P0-C 中继              | 无领域迁移                                                                            | `400–449` 预留中继审计                                                                              | `300–349`，`300 ProtectedModeRequired`、`301 ProtectedRecordInvalid`，由端点映射关闭码                      |
| P0-D Provider          | 无独立领域迁移                                                                        | `450–499`，`450 ProviderAccepted`、`451 ProviderOutcomeUnknown`                                     | `350–399`，`350 ProviderUnavailable`、`351 ProviderExecutionUnknown`                                        |
| P1-A 引擎及日程        | `0400–0499` `engine/migrations/0400_scheduler.sql`                                    | `500–549`，`500 ScheduleTriggered`                                                                  | `400–449`，`400 CapabilityUnavailable`                                                                      |
| P1-B 同步              | 领域库无，客户端另用 `C0001` 起                                                       | `550–579` 预留同步事实                                                                              | `450–479`，`450 SnapshotRequired`                                                                           |
| P1-C / P2-D 进程和配额 | 领域库无，采样需入账时申请引擎迁移                                                    | `580–629`，`580 ProcessObserved`、`581 QuotaSampleRecorded`                                         | `480–529`，`480 IdentityMismatch`、`481 IdentityUnconfirmed`                                                |
| P2-A/B/C 平台          | 领域库无，终端有自身版本记录                                                          | `630–699`，`630 TerminalStarted`、`650 FileChangesObserved`、`670 WorktreeReady`                    | `530–599`，`530 TerminalProtocolMismatch`、`550 PathOutOfScope`、`570 SetupFailed`、`571 TunnelUnavailable` |
| P3-C 队列              | `0500–0549` `composer-queue/migrations/0500_editable_queue.sql`                       | `700–729`，`700 QueueItemRecalled`                                                                  | `600–629`，`600 QueueAlreadyDispatched`                                                                     |
| P3-D 评注              | `0550–0599` `review-notes/migrations/0550_review_notes.sql`                           | `730–779`，`730 ReviewNoteResolved`、`731 ReviewNoteUnanchored`                                     | `630–679`，`630 ReviewVersionMismatch`、`631 UnsafeSessionTransition`                                       |
| P4-C 迁移              | `0600–0649` 初始沿用引擎通用导入回执，新增需单独申请                                  | `780–819`，`780 HistoryImported`                                                                    | `680–719`，`680 ImportSourceChanged`                                                                        |
| P4-D 扩展              | `0650–0699` `extensions/sandbox/migrations/0650_extension_grants.sql`，由唯一写者应用 | `820–879`，`820 ExternalCheckObserved`、`821 ExtensionRevoked`                                      | `720–779`，`720 ExtensionDenied`、`721 SandboxUnavailable`                                                  |
| 后续保留               | `0700+`                                                                               | `880+`                                                                                              | `780+`                                                                                                      |

### 4.3 同波接线与归并步骤

1. 主控发布波次基准 SHA、Buf 描述指纹、证据格式和 `contracts/track-owners.toml`，每轨使用独立工作树和构建输出。内容只由自己的轨道写入。所有成员先用签名对照样例验证端口。
2. 涉及共享根清单、路径、协议号、锁文件或生成代码的请求，提交给主控及语义负责人。附补丁意图、受影响消费者和类型/样例。主控把改动作为独立契约提交，全体重读并重跑门禁。语义不稳定的端口保留阻塞项，其他互不依赖的工作继续。
3. 按签收证据合并各轨。主控单独负责已授权的引擎/根装配接线，统一接入当前波的生产实现。若组合失败，主控按验证日志归属退回原轨，重跑受影响的验证及门禁。轨道不得为接线自行编辑其他轨路径。阶段出门跑真实组合；单轨发布产物可复用到 Gate，构建时绑定源码 SHA、工具链、编号表和生成指纹。
4. P4-E 以各平台基线签名、旧数据哈希与真实出厂制品作 G4 输入。试点验证同时保留独立数据。实际生产切流由主控另行决定。

## 五、六类对抗反例与性能验收矩阵

反例名称可直接作为 `cargo xtask verify <ID> --case <名称>` 选择器。每个反例至少记录第一次动作的观察点、故障注入点、重启后权威读取结果、负载和证据哈希。G4 汇总全部六类。早期命令行证据只能证明服务端、协议和客户端核心，真实桌面和移动 UI 条件由相应波次重验。

| 反例                                   | 首次验收 / 出厂重验          | 自动化驱动和断言                                                                                                                                                                                                         |
| -------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1 `role-boundary` 角色越界            | P1-C，P4-D/E                 | 隔离临时仓中，主控与只读盲审身份请求对其无权的测试文件写入，从受控终端/MCP/插件槽位各发同类请求。每条请求同步拒绝，捕获安全审计，目标文件哈希和业务台账事实未改变，只有审计增加。G4 换真实扩展端。                       |
| R2 `approval-race` 跨端竞争            | P1-C，P3-A、P4-A/B/E         | 两客户端用独立凭证及同工单版本，在引擎入口相隔 ≤ 5 ms 提交相反决定。用单调计时证实窗口。唯一决定和唯一外发，败方回读同一持久回执。单独验证过期版本、错误摘要和回执不可见身份。G4 由真实微浮窗与两种手机分别成对重验 UI。 |
| R3 `unknown-execution` 外部执行不明    | P1-C，P2-D、P4-C/E           | 单参考宿主在放行事务提交后、执行确认前退出。测试库分别模拟动作尚未执行、可能已执行两种情况及重启。外部独立计数器证明自动重发 0，审批停在 `DecidedExecutionUnknown`。G4 检查双端核查提示。                                |
| R4 `pid-reuse` PID 重用                | P1-C，P2-D、P4-E             | 在三平台的临时实例启动真实靶标，账本置入相同 PID 但启动时间不同的旧指纹。生产读取与校验入口必须拒绝，信号数和收编数均为 0。以未失配靶标的正向验证证明观测有效，另用确定性替换覆盖读取失败。                              |
| R5 `rename-duplicate-lines` 评注重定位 | P3-D，P4-E                   | 合成仓 `git mv` 并插入重复行及删除标记行。唯一匹配准确迁移，相同上下文歧义与删除项 100% 到 `Unanchored`，保留原文及发送记录，错挂数 0。                                                                                  |
| R6 `output-burst` 百万字节风暴         | P2-A 服务端，P3-B 桌面，P4-E | 合成命令 100 ms 内产生 10 MiB 混合多字节和 ANSI。内联 ≤ 64 KiB，完整对象按原始 SHA-256 验证，审批 P95 ≤ 50 ms。桌面高刷/参考刷新率采集关键区间丢帧和内存，验收窗口内零掉帧，内存不越对应的工况硬线。                     |

R4 原生读取失败须返回身份不匹配或不可确认并拒绝信号。真实靶标与确定性替换分别披露。测试以注入的旧指纹重现同 PID 失配条件，无需等待操作系统实际回收编号。R3 的外部动作使用无副作用的替身，避免干扰现场工作区。

性能统一入口为 `cargo xtask bench --suite <名称> --profile reference`，新版制品及旧版适配按同一合成输入运行，旧版可执行项由 P0-0 初采、P1-D 复测。各行的首次新版门禁由下列轨道负责。P4-E 在固定参考机重验。采样报告附系统版本、机型、网络条件、包架构、进程归类、原始样本、重复次数、统计口径和实际退出码。P95 类指标计划每场景至少采 100 个有效样本，8 小时场景留全过程测量和至少一组同机对照。硬线失败阻塞对应 Gate，内控目标未达单列偏差和原因。

| 预算及基准选择器                           | 首次新版门禁                  | 内控值 / 出厂硬红线与证据                                                                                                                               |
| ------------------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面签名压缩包 `desktop-package`           | G3 / P3-A                     | 20–30 MiB / ≤ 50 MiB。包内含引擎、PTY 与静态 Web。单列系统 WebView、可选 TS/Node 与首家 Provider 下载大小。                                             |
| 移动商店单设备制品 `mobile-package`        | G4 / P4-A/B                   | 14–22 MiB / ≤ 35 MiB。按实际设备切片统计，iOS 活动扩展增量 < 4 MiB、峰值足迹 < 24 MiB。                                                                 |
| 后台静置内存 `footprint-a`                 | G3 / P3-A                     | 注册 10 工作区，0 代理，关主窗静置 10 min。引擎 ≤ 40 / ≤ 60 MiB，整树 ≤ 110 / ≤ 150 MiB。                                                               |
| 主窗静置内存 `footprint-b`                 | G3 / P3-A/B                   | 1,000 条事件，0 代理。整树增量 ≤ 250 / ≤ 350 MiB，含 WebView、引擎与空闲 PTY。                                                                          |
| 8 并发满载 `footprint-c`                   | G3 / P3-A，G4 复测多提供商    | Paseo 自有 ≤ 420 / ≤ 550 MiB，记录引擎、桌面壳、TS 宿主、外部厂商 CLI 四栏，另披露 PTY/平台与总和。按物理足迹/工作集统一统计。                          |
| 桌面闲置 CPU/能耗 `desktop-idle-8h`        | G3 / P3-A                     | 工况 A 连测 8 h，单核 CPU < 0.2% / ≤ 0.5%，能耗 ≤ 0.10 / ≤ 0.15 Wh，平均 < 20 mW，健康文件监听没有高频轮询。                                            |
| 手机锁屏能耗 `mobile-lock-8h`              | G4 / P4-A/B                   | 参考 iOS/Android 固定网络和推送基线，额外耗电 ≤ 1 / ≤ 2 个百分点。后台无自建心跳长连接。                                                                |
| 本机持久回执 `durable-receipt`             | G1 / P1-A，G2 / P2-A 风暴复验 | 预热命令到 SQLite 持久回执，P95 ≤ 15 / ≤ 50 ms。Provider 实际执行确认单列。                                                                             |
| 原生窗口与冷启动 `first-interactive-frame` | G3 / P3-A，G4 / P4-A/B        | 微浮窗 < 10 / P95 < 16 ms，探针测触发到可交互帧和焦点。移动 App 冷启动 < 200 ms，活动边界 8 h / 4 KB 带回退证据。                                       |
| 局域网与跨网审批 `lan-relay-latency`       | G3 / P3-A/B，G4 / P4-A/B      | 局域网事件可见 ≤ 80 / P95 ≤ 150 ms。100 ms 往返网络条件下 Noise 审批到持久回执 ≤ 300 / P95 ≤ 500 ms。命令与终端 100 ms 合并，初始 16 KiB 尾部即时回传。 |
| 热重连 `reconnect-hot`                     | G1 / P1-B，G3/G4 真机         | 断线 < 1 min、增量 < 200 条，≤ 100 / P95 ≤ 150 ms。对照断开点、恢复进度与交互可用性。                                                                   |
| 重负载重连 `reconnect-heavy`               | G1 / P1-B，G3/G4 真机         | 断线 30 min、100,000 持久事件、缓存命中、20 Mbps。内控 ≤ 1 / 5 s，硬线摘要和可操作待批入口 P95 ≤ 2 s、完整待办和当前议题 P95 ≤ 10 s。长尾历史后台分页。 |
| 跨端确定性 `replay-determinism`            | G0 / P0-A/B，G1 & G4 组合     | 重复/乱序/重启重放哈希 100% 一致，CAS 只有一胜，外部执行不明停待人核查，`COMPAT = 0`。                                                                  |

## 六、可立即派发的 Phase 0 工单包

首周的派单节奏只依赖交付。主控选新仓和初始分支后即发 P0-0，同时指定四端参考设备与旧版制品，安排初采。P0-0 返回基准 SHA、冻结描述镜像及各轨验证入口后，一次发 P0-A/B/C/D。旧版采样由 P0-0 跟踪，四轨可准备接口对照和测试样例，旧版可执行项留证后进入相应功能实现。G0 审阅前收齐四轨单独产物。主控发单字段固定为目标、独占范围、完成定义、两轮盲审和产物提交。

| 工单          | 目标及独占范围                                                                                                                                                                    | 完成定义                                                                                                                                           | 盲审摘录                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| P0-0 先发     | 启动 Protobuf v3 + UniFFI + CI，预建工作区壳。独占 `proto/`、`contracts/`、`ci/`、`.github/`、`tools/{xtask,baseline-capture}/`、公共协议/端口/生成路径和根清单，完整清单见 §三。 | `cargo xtask verify P0-0` 通过，交付描述镜像、版本指纹、正反向绑定样例、目录授权表及旧版采样证据。返回 `base_sha`、`buf_digest` 和首次可发车配置。 | 第一轮看编号、线格式和授权，第二轮从干净检出复建并验证视图隔离及负样本会被拒。 |
| P0-A 解锁后发 | 建单写者台账与盲审信箱。独占 `crates/{core-ledger,event-log}/` 和本轨测试。                                                                                                       | `cargo xtask verify P0-A`，重启零半写/丢单，两个独立派发，冻结摘要与封存可追溯，提交 SQL 与对象仓证据。                                            | 第一轮看事务和角色归属，第二轮采集中断、重放和互读拒绝。                       |
| P0-B 解锁后发 | 权限交集及统一 CAS 审批。独占 `crates/{auth,attention}/` 和本轨测试。                                                                                                             | `cargo xtask verify P0-B`，九权限、配对/吊销、相反审批唯一决定与外发，败方回执及未知执行固化。                                                     | 第一轮看签名、委派和审计，第二轮复查过期、撤销、重放与掉电。                   |
| P0-C 解锁后发 | 高保真 Noise NK 翻译。独占 `crates/relay/` 和本轨测试。                                                                                                                           | `cargo xtask verify P0-C`，上游向量全通过，关闭码及接收水位语义完整。                                                                              | 第一轮看握手与分片预检，第二轮看重放、乱序、断线及内存界限。                   |
| P0-D 解锁后发 | Claude 为首家参考 Provider，无状态 TS 伴生与 Rust 宿主管理。独占 `packages/provider-host/`、`crates/provider-supervisor/` 和本轨测试。                                            | `cargo xtask verify P0-D`，首家 SDK 回放和启动链路有证据，宿主无 SQLite 写入能力，崩溃后未知动作不重发。                                           | 第一轮看 MCP 与环境隔离，第二轮看宿主终止、脱敏回放和在途派发。                |

四轨统一交付 `base_sha`、`head_sha`、`proto_digest`、自有路径清单、验收命令与退出码、证据摘要及两份封存报告。卡在环境时向主控报缺项、影响的验收和可继续的独立工作。样例测试与真机/真实适配分别留证。
