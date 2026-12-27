# 下一代 Paseo 全栈与双端定型终极架构蓝图（Astra × Carbon 交叉裁决整合版）

> **文档定位**：下一代 Paseo 全栈重写与双端独立交互的唯一权威工程蓝图（架构冻结与实施准入基准）。  
> **取证基线**：本机只读静态核对四仓工作树——Paseo `ea574b1b5`、Orca `aa7691f7`、T3 Code `ddeb226831`、Agent HUD `86c43212`（SHA 标识当前检出提交，不改动任何业务源码与在途工作树，未触碰 `127.0.0.1:6767` 在运服务）。  
> **总裁决结论**：支持全新架构重写。遵循「先冻结谁能对哪次派发做什么、用户怎样知道它真的发生，再锁定运行时与跨端框架」的顺序，最终定型为 **「Rust 单一 SQLite 事件账本引擎（`paseo-engine`）+ 独立版本化终端守护进程（`paseo-pty-daemon`）+ 按需无状态 TS 厂商适配伴生进程（`paseo-provider-host`）+ 桌面端 Tauri 2 纯 Web React 与移动端 SwiftUI / Jetpack Compose（共享 Rust `paseo-client-core`）双端彻底分治」**。

---

## 一、整体架构目标、第一性原理实体模型、分层拓扑与可验收量化预算

### 1.1 北极星验收场景与旧版根因诊断

下一代架构在接入第二个模型提供商之前，必须先用单提供商跑通以下端到端北极星闭环：

1. 用户在桌面端同一工作区向固定主控发起两项并行任务，引擎为每次派发预先分配稳定标识并绑定独立工作树快照；
2. 其中一项任务停在高危命令审批，开发者在桌面非激活菜单栏浮窗或外出途中用手机完成单次签名裁决，桌面与手机立即看到同一份不可变回执，败方并发点击收到确定性冲突结果且不二次触发外部动作；
3. 任务进入两轮角色隔离盲审，两名只读审查代理读取同一份冻结提交/补丁摘要并向各自隔离信箱提交报告，封存齐全后由裁决角色汇总；
4. 设备断网 30 分钟后重连，2 秒内恢复可操作全局摘要与待处理队列，10 秒内恢复当前议题完整视图，每条结论均可沿事件序号逐项回溯到原始证据。

对当前 Paseo 仓库（生产代码约 84.5 万行、262 个文件含 `COMPAT` 历史兼容分支、`agent-manager.ts` 17,310 行、`session.ts` 14,699 行、`ws-outbound.aot.ts` 35,117 行）的静态诊断表明，现有瓶颈源于两处结构性错位：

- **后端状态模型错位**：把工作区固定主控、用户议题、任务依赖台账与父子委派硬塞进扁平单会话模型，依靠魔法标签（`isMainControlAgentLabels`、`paseo.parent-agent-id`、`paseo.open-agent-tab.*`）、双前缀拼接键（`msg:` / `task:`）以及分散在 4 套 JSON 文件中的可写存储维持状态，导致重连对齐与跨端一致性成本随功能指数级膨胀。
- **前端双端同构错位**：桌面重度研发工作台与手机移动控场端强行共用同一棵 Expo / React Native Web / Unistyles / Reanimated 组件树，桌面端背负移动端手势与虚拟化兼容包袱，手机端又被迫塞入多栏分屏、文件树与长终端等反移动交互面板。

### 1.2 第一性原理领域实体与权限模型

新架构彻底废除魔法标签、路径充当身份、会话名充当身份及多套 JSON 可写台账，确立 14 个一等公民领域实体：

```mermaid
flowchart TD
    Host["Host (物理主机身份与硬件密钥)"] --> Project["Project (词法规范化项目记录)"]
    Host --> Workspace["Workspace (控制与授权边界)"]
    Project --> Workspace
    Workspace --> Checkout["RepositoryCheckout (多仓检出与独立 worktree_root)"]
    Workspace --> MainControl["MainControl (每工作区唯一常驻逻辑主控)"]
    Workspace --> Topic["Topic (用户议题线程)"]
    Topic --> Task["Task (带依赖、验收条件与代次的交付事项)"]
    Task --> Dispatch["Dispatch (单次角色派发 + 引擎预签 dispatch_prompt_id)"]
    Dispatch --> Run["Run / Turn (执行周期与对话轮次)"]
    Run --> ProviderSession["ProviderSession (厂商底层会话句柄)"]
    Workspace --> TerminalSession["TerminalSession (独立存活 PTY 会话)"]
    Dispatch --> Evidence["Artifact & Evidence (SHA-256 内容寻址证据)"]
    Dispatch --> AttentionTicket["AttentionTicket (待人决策工单)"]
    AttentionTicket --> ApprovalDecision["ApprovalDecision (CAS 单胜者签名回执)"]
    Principal["Principal (持久化授权主体)"] --> Grant["Grant (9 项显式语义权限 x 资源范围)"]
    Credential["Credential (设备/服务凭证)"] --> Principal
```

核心实体与身份不变量定义如下：

| 实体                                             | 唯一身份与归属                                     | 核心架构不变量                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Host`                                           | `host_id`（绑定主机静态 X25519/Ed25519 密钥对）    | 持有物理执行权与本地单调事件序号；一个 `Task` 归属唯一执行 `host_id`；多主机工作区通过带 `host_id` 的显式引用与关联事件协作，主机离线时展示最后确认水位，绝不伪造跨主机全局全序。                                                                                                                                                       |
| `Principal` / `Credential` / `PairingInvitation` | `principal_id` / `credential_id` / `invitation_id` | 主体代表被授权方，凭证证明某台设备或外部服务代表该主体行动，配对邀请是一次性带过期时间的凭证签发交换；支持单设备吊销与密钥轮换而不引入账号体系。                                                                                                                                                                                        |
| `Grant`                                          | `(principal_id, permission, resource_scope)`       | 完整继承 9 项显式语义权限（`daemon.read`、`daemon.manage`、`tunnel.manage`、`access.manage`、`workspace.read`、`workspace.write`、`workspace.manage`、`automation.manage`、`hub.execute`）；`Owner/Operator/Viewer` 仅作界面预设展开，新增权限绝不静默扩大既有主体授权；跨链路与子代理委派一律取 `Caller ∩ Link ∩ ActorRole` 权限交集。 |
| `Project`                                        | `project_id`                                       | 对应主机内词法规范化路径，生命周期独立于工作区（零工作区项目无需占位工作区）。                                                                                                                                                                                                                                                          |
| `Workspace`                                      | `workspace_id`（不透明随机标识）                   | 最小日常控制与资源隔离边界，显式分离逻辑配置目录与一个或多个 `RepositoryCheckout`（`cwd` 与 `worktree_root` 解耦），文件系统路径或窗口标题重命名不影响身份。                                                                                                                                                                            |
| `MainControl`                                    | `workspace_id` 1:1 绑定固定逻辑主控                | 每个工作区有且仅有一个逻辑主控；底层 `ProviderSession` 可跨代次轮换，闲置超时自动释放底层模型进程，新指令到达时挂载冻结记忆摘要无感唤醒，绝不因切换模型丢失主控身份。                                                                                                                                                                   |
| `Topic`                                          | `topic_id`                                         | 承载用户在主控下发起的独立业务议题线程，彻底废除旧版 `msg:` 与 `task:` 混合键。                                                                                                                                                                                                                                                         |
| `Task`                                           | `task_id`                                          | 具有明确标题、有向无环依赖（DAG）、验收门禁条件、代次（`generation`）及唯一执行 `host_id` 的独立事项。                                                                                                                                                                                                                                  |
| `Dispatch`                                       | `dispatch_id` + 引擎预分配 `dispatch_prompt_id`    | 单次将某个 `Task` 委派给指定角色契约（主控自办 / 批次实现 / 只读盲审 / 独立裁决）、目标主机与冻结输入快照（含基准 Git SHA）；一个 `Task` 可经历多次 `Dispatch`，一个模型会话可串行承载多次任务，关闭前端标签页绝不终止或归档后台任务。                                                                                                  |
| `ProviderSession` / `Run` / `Turn`               | `provider_session_id` / `run_id` / `turn_id`       | 分别标识厂商可恢复句柄、单次进程运行实例与单轮问答回合，支持会话接管与跨提供商显式移交。                                                                                                                                                                                                                                                |
| `TerminalSession`                                | `terminal_id`                                      | 由独立 `paseo-pty-daemon` 托管的伪终端实例，引擎崩溃、升级重启或桌面关窗均不断开正在运行的交互程序。                                                                                                                                                                                                                                    |
| `Artifact` / `Evidence`                          | `sha256_digest`                                    | 大体积标准输出、统一补丁（Unified Diff）、终端录制切片与验证截图按内容哈希写入 `0700` 受控对象仓，SQLite 账本只存元数据、访问范围与哈希指针。                                                                                                                                                                                           |
| `AttentionTicket` / `ApprovalDecision`           | `request_id` / `decision_id`                       | 统一建模所有阻塞等待人类介入的事项及其原子裁决回执，附带版本号、动作摘要哈希与设备凭证签名。                                                                                                                                                                                                                                            |

### 1.3 全栈四层物理拓扑（L0–L3）

每台开发主机独立运行常驻 Rust 服务 `paseo-engine`，关闭桌面客户端窗口不会终止引擎或受管代理；手机端只运行纯原生薄界面与本地 Rust 客户端库（负责加密、状态机校验、增量水位同步与离线缓存），绝不在手机端运行代理运行时。

```mermaid
flowchart TB
    subgraph L3["L3 多端独立交互层 (零共享 UI 组件树)"]
        DesktopUI["桌面主窗: Tauri 2 + 纯 Web React SPA"]
        MicroPanel["桌面微浮窗: 原生非激活审批卡 (NSPanel / WS_EX_NOACTIVATE)"]
        MobileIOS["iOS 客户端: SwiftUI + ActivityKit 扩展"]
        MobileAndroid["Android 客户端: Jetpack Compose + Live Updates 服务"]
        CLI["命令行: paseo-cli (Rust)"]
        OptWeb["可选自托管桌面 Web 入口"]
    end

    subgraph ClientCore["共享客户端内核"]
        TSClient["@paseo/proto-client (Protobuf-ES)"]
        RustClientCore["paseo-client-core (Rust, UniFFI 导出 Swift/Kotlin)"]
    end

    DesktopUI --> TSClient
    OptWeb --> TSClient
    MicroPanel --> RustClientCore
    MobileIOS --> RustClientCore
    MobileAndroid --> RustClientCore
    CLI --> RustClientCore

    subgraph L2["L2 传输、加密中继与隔离宿主边界"]
        LocalIPC["本机受保护套接字 (0600 Unix Socket / Named Pipe)"]
        DirectWS["局域网/SSH 直连 WebSocket"]
        NoiseRelay["零知识中继 (Noise_NK_25519_ChaChaPoly_SHA256)"]
        PushWake["平台唤醒通道 (APNs / FCM 零明文不透明提醒)"]
    end

    TSClient --> LocalIPC
    TSClient --> DirectWS
    RustClientCore --> LocalIPC
    RustClientCore --> DirectWS
    RustClientCore --> NoiseRelay

    subgraph L1["L1 Rust 领域引擎层 (paseo-engine 单进程常驻)"]
        AuthGate["身份认证与权限交集网关"]
        CmdValidator["命令语义校验与幂等检查"]
        SingleWriter["SQLite 单写者串行命令事务 (Event + Outbox + 水位)"]
        Projector["内存增量投影、CommandOutputHub 与按需订阅扇出"]
        McpRouter["内置受控 MCP 工具目录与派发路由"]
    end

    LocalIPC --> AuthGate
    DirectWS --> AuthGate
    NoiseRelay --> AuthGate
    AuthGate --> CmdValidator --> SingleWriter --> Projector
    Projector --> PushWake

    subgraph L0["L0 基础设施、存储与隔离伴生进程层"]
        SQLite["SQLite WAL (领域事件、台账快照、设备水位)"]
        BlobStore["内容寻址仓库 (CAS Blob Store, 0700 访问控制)"]
        PtyDaemon["paseo-pty-daemon (脱离父进程树独立存活 Rust 二进制)"]
        ProviderHost["paseo-provider-host (按需无状态 Node/TS 厂商 SDK 宿主)"]
        ExtSandbox["受限扩展子进程组 (Forge / Hub / STT / 外部连接器)"]
        HostOS["三车道 Git 调度 / 文件监听 / 三平台进程身份 / 系统钥匙串"]
    end

    SingleWriter --> SQLite
    SingleWriter --> BlobStore
    McpRouter <--> ProviderHost
    Projector <--> PtyDaemon
    Projector <--> ExtSandbox
    SingleWriter --> HostOS
```

### 1.4 可验收量化预算与评测口径

所有量化指标均为硬性工程验收条件。**强制评测规程**：动工前必须在固定参考机（Apple Silicon M 系列 Mac、x86_64 Windows 11、固定 iOS 与 Android 参考真机）上对旧版 Paseo 执行完全一致的基准测试，阶段验收时并列披露「旧版实测基线 / 新版内控目标 / 出厂硬红线」，严禁扣减伴生子进程或外部运行时内存来虚报达标。

| 验收维度                     | 工况与统计口径                                                                                                                 | 内控目标值                                    | 出厂硬红线                                                           | 防作弊披露要求                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **桌面安装包体积**           | 单架构签名压缩包（含 `paseo-desktop`、`paseo-engine`、`paseo-pty-daemon`、内置 Web 静态资源）                                  | `20–30 MiB`                                   | `≤ 50 MiB`                                                           | 必须单独列出系统 WebView 依赖、可选 Node/TS 伴生包及首次拉起某提供商时的总下载量。                         |
| **移动安装包体积**           | iOS / Android 单设备应用商店分发下载体积（含 `paseo-client-core` 静态库）                                                      | `14–22 MiB`                                   | `≤ 35 MiB`                                                           | iOS ActivityKit 扩展二进制增量 `< 4 MiB`，扩展进程运行峰值内存 `< 24 MiB`。                                |
| **内存工况 A：后台静置**     | 静置 10 分钟、注册 10 个工作区、0 活跃代理、关闭主窗仅留引擎 + 菜单栏微浮窗                                                    | 引擎 `≤ 40 MiB`<br>整树 `≤ 110 MiB`           | 引擎 `≤ 60 MiB`<br>整树 `≤ 150 MiB`                                  | 按操作系统活动监视器物理足迹（Physical Footprint / Working Set）统计。                                     |
| **内存工况 B：桌面开窗静置** | 打开主窗渲染 1 个含 1,000 条事件的工作区时间线、0 活跃代理                                                                     | `≤ 250 MiB`                                   | `≤ 350 MiB`                                                          | 含 Tauri 主进程 + 系统 WebView + `paseo-engine` + 空闲 `paseo-pty-daemon` 整棵进程树增量。                 |
| **内存工况 C：8 并发满载**   | 8 个活跃代理执行器并发运行 + `paseo-provider-host` + PTY 守护 + Git/文件监听                                                   | Paseo 自有 `≤ 420 MiB`                        | Paseo 自有 `≤ 550 MiB`                                               | 必须分四栏披露：引擎、桌面壳、TS 伴生宿主、外部厂商 CLI 子进程总内存，禁止漏算伴生 Node。                  |
| **桌面空闲 CPU 与能耗**      | 工况 A 下连续静置 8 小时采样                                                                                                   | CPU `< 0.2%`<br>8h 能耗 `≤ 0.10 Wh`           | 单核 CPU `≤ 0.5%`<br>8h 能耗 `≤ 0.15 Wh`                             | 无健康文件监听器下的高频轮询定时器；平均闲置功耗 `< 20 mW`。                                               |
| **移动锁屏 8 小时耗电**      | 两台固定移动参考机，相同网络与推送基线下锁屏静置 8 小时对照                                                                    | 额外耗电 `≤ 1%`                               | 额外耗电 `≤ 2 个百分点`                                              | 后台严禁常驻自建心跳长连接，休眠期完全依赖平台推送唤醒。                                                   |
| **本机命令与微浮窗响应**     | 预热本机命令到 SQLite 持久回执；菜单栏微浮窗快捷键/事件唤醒到首帧可交互                                                        | 命令 `P95 ≤ 15 ms`<br>浮窗 `< 10 ms`          | 命令 `P95 ≤ 50 ms`<br>浮窗 `P95 < 16 ms`                             | 微浮窗常驻预热或原生绘制，不得在触发瞬间冷启动完整浏览器实例。                                             |
| **局域网流式与跨网审批**     | 局域网事件产生到客户端渲染可见；`100 ms` 往返延迟下经 Noise 中继提交审批到持久回执                                             | 局域网 `≤ 80 ms`<br>跨网审批 `≤ 300 ms`       | 局域网 `P95 ≤ 150 ms`<br>跨网审批 `P95 ≤ 500 ms`                     | 命令与终端输出按 `100 ms` 窗口节流合并（首包 `16 KiB` 即时追平）；外部提供商实际执行确认耗时单独计量展示。 |
| **断线重连分层恢复**         | ① 热恢复（断线 `< 1 min`、增量 `< 200` 条）；② 重负载恢复（断线 `30 min`、`100,000` 条持久事件、本地缓存命中、`20 Mbps` 链路） | ① `≤ 100 ms`<br>② 摘要 `≤ 1 s` / 议题 `≤ 5 s` | ① `P95 ≤ 150 ms`<br>② 摘要 `P95 ≤ 2 s` / 待办与当前议题 `P95 ≤ 10 s` | 完整长尾历史在后台分页拉取，恢复期间绝不冻结输入框或审批按钮。                                             |
| **一致性与兼容清零**         | 重复投递、乱序到达、掉电重启重放；新协议主路径旧版兼容条件分支数                                                               | 哈希 100% 一致<br>`COMPAT = 0`                | 哈希 100% 一致<br>`COMPAT = 0`                                       | 决定只落唯一一份，未知外部副作用显式标 `ExecutionUnknown`，CI 静态扫描拦截任何新 `COMPAT`。                |

---

## 二、四仓全量能力盘点矩阵

本节对 Paseo `ea574b1b5`、T3 Code `ddeb226831`、Orca `aa7691f7` 与 Agent HUD `86c43212` 四仓全量能力按「核心保留升格 / 融通三仓精华 / 移交默认扩展或插件 / 果断砍掉」四类逐一拍板。

### 2.1 第一类：核心保留升格（Paseo 原生护城河）

| 能力模块                                          | 现有源码参考                                                                    | 新架构落点与升格边界                                                                                                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **设备配对、吊销与多主机路由**                    | `docs/permissions.md`、`docs/connected-hosts.md`、`packages/relay/`             | 原生升格至 `paseo-engine`：完整保留一次性配对邀请、主体与凭证分离、跨主机 `Caller ∩ Link` 路由授权及 `Noise_NK_25519_ChaChaPoly_SHA256` 零知识中继；彻底剔除旧版无重放保护加密与明文密码登录。                    |
| **主控生命周期、代次轮换与两轮盲审剧本**          | `main-control-autopilot.ts`、`orchestration-playbooks.ts`、`paseo-tools.ts`     | 原生重写进 SQLite 编排台账：将 `batch_implement`、`readonly_cr`、`cr_fix_loop` 从提示词约定升级为引擎硬强制的角色权限状态机与隔离报告信箱。                                                                       |
| **多提供商适配契约、配置、技能与 MCP 路由**       | `packages/server/src/server/agent/providers/`、`mcp-server.ts`                  | 引擎内置统一适配器契约、模型可用性目录与受控 MCP 工具网关；具备稳定外部协议（CLI JSON 流、HTTP 流或代理通信协议 `ACP`）的提供商直接由 Rust 驱动，强绑定官方 JS SDK 的提供商封入按需无状态 `paseo-provider-host`。 |
| **独立存活终端、文件观察、编辑传输与全文检索**    | `packages/server/src/terminal/`、`file-observer/`                               | 全量 Rust 化：独立 `paseo-pty-daemon` 承接终端存活与屏幕状态重放；`paseo-fs` 承接跨平台忽略目录裁剪监听、受控文件读写与基于 `ignore`/`grep-searcher` 的工作区极速搜索。                                           |
| **多仓 Git Worktree、三车道调度、脚本与服务反代** | `git-process-scheduler.ts`、`workspace-git-service.ts`、`docs/service-proxy.md` | 全量 Rust 化：保留多检出快照缓存、三车道 Git 限流、零拷贝工作树克隆、脚本端口动态分配与公网子域名反向代理，补齐工作树写入归属锁。                                                                                 |
| **本地日程心跳、CLI、无头部署、无障碍与日志脱敏** | `packages/server/src/server/schedule/`、`packages/cli/`                         | 本地 Cron 日程与心跳留在引擎自动化子模块（复用命令幂等键）；`paseo-cli` 用 Rust 共享 `paseo-client-core` 重写；保留可选自托管桌面 Web 静态挂载、通知深链、读屏标签、全键盘导航与全链路凭据脱敏。                  |

### 2.2 第二类：融通 T3 Code + Orca + Agent HUD 前后端与 UI 精华（取内核、立反戒律）

| 来源仓        | 吸收能力                                                    | 借鉴源码位置                                                                                                      | 新架构融合设计                                                                                                                                                                                                                                   | 严守反戒律（绝不照搬之处）                                                                                                                          |
| ------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T3 Code**   | **单事务事件账本与外发箱**                                  | `EventStore.ts:49`、`EventSink.ts:348`                                                                            | 命令校验通过后，在同一个 SQLite 写事务内原子写入领域事件、幂等回执与待投递外发动作，提交后再推流与触发外部副作用。                                                                                                                               | 不照搬 T3 的重型函数式运行时包装与巨型单函数调度器，Rust 侧用清晰的显式状态机模块组织。                                                             |
| **T3 Code**   | **独立命令输出尾部订阅**                                    | `CommandOutputHub.ts`、`CommandOutputPanel.tsx`                                                                   | 引擎维护有界内存环形缓冲，仅当客户端展开某条执行中命令详情时推送尾部快照与增量；消费者落后时直接用新尾部快照覆盖。                                                                                                                               | 不把命令实时标准输出灌进主时间线持久事件表，避免撑爆 SQLite 与重连回放。                                                                            |
| **T3 Code**   | **32 KiB 粘贴转附件、草稿暂存盒与队列拉回编辑**             | `textPaste.ts`、`promptStashStore.ts`、`useQueuedRunEdit.ts`                                                      | 粘贴文本 UTF-8 字节达到 `32 KiB` 自动转 `pasted-text.txt` 附件（保留强制内联选项，上传失败无损保留原文）；独立本地暂存盒写盘成功才清输入；输入焦点下 `Alt/Option+Up` 拉回最近未派发排队消息并保留附件。                                          | 晚到异步响应不得夺走用户已切走的焦点；暂存恢复遇到非空草稿必须先提示处理原稿，绝不静默覆盖。                                                        |
| **T3 Code**   | **`@model` / `@chat` 引用、按结果折叠、`Zen` 与回合检查点** | `composerModelMentions.ts`、`presentation.ts`、`MessagesTimeline.logic.ts`                                        | 显式前缀引用模型或同主机可见会话上下文；`Hide Successful` 仅折叠真实成功的工具调用（识别伪装成功的错误结果）；`Zen` 聚焦指令、待办与结论，搜索命中时临时展开并在退出后复原；关键回合在 `.git/refs/paseo/checkpoints/` 记隐藏引用供一键比对回退。 | 选中 `@model` 仅附加引用，绝不偷换当前会话模型；限流自动续跑必须拿到厂商明确重置时间与稳定幂等键，绝不把普通定时闹钟当自动重发凭据。                |
| **Orca**      | **工作树初始化等待（`waitForSetup`）与防误删**              | `agent-launch-worktree-creation.ts`、`setup-agent-startup-policy.ts`                                              | 新建工作树派发任务时支持服务端等待 `setup` 脚本成功后再投递首条代理提示词，明确区分初始化运行中、失败与取消。                                                                                                                                    | 归档工作区前核验未推送提交与未决冲突，默认保留恢复引用，不静默硬删用户未备份代码。                                                                  |
| **Orca**      | **行级工作树评注重定位与显式 `Resolve`**                    | `diff-comment-types.ts`、`useDiffCommentDecorator.tsx`                                                            | 本地工作树评注绑定差异侧、重命名映射与邻行指纹；唯一匹配时跨编辑自动迁移行号；严格拆分 `sent_at`（已发给代理）与 `resolved_at`（验证者核实后手动标为已解决）。                                                                                   | 严禁按“最近活跃会话”盲兜底归属评论；遇到重复行歧义或目标行被删时一律归入“需重新定位”列表，绝不按相近行号瞎猜；本地评注不与远端 GitHub PR 评论混同。 |
| **Orca**      | **聊天↔终端受控互转、会话接管与 Git 异常转草稿**            | `NativeChatResumeInCliButton.tsx`、`cli-chat-resume-close-terminal.ts`、`bot-take-over.ts`、`recovery-notice.tsx` | 互转前明示「续写 / 分叉 / 只读」，回切聊天关闭终端前重验同标签其他分屏防误杀；提交失败、冲突与检查红灯一键生成带上下文与停止条件的可审草稿。                                                                                                     | 会话接管（`takeOver`）仅限工作区 `Owner` 触发；没有明确钩子返回码时只标“提交失败”，不臆测是 Git Hook 报错。                                         |
| **Agent HUD** | **非激活微审批浮窗、气泡衰减、游离巡检与配额预测**          | `agent-hud-open` `crates/hud/`、`claude/processes.rs`、`metering.rs`                                              | 菜单栏原生非激活浮窗不抢前台应用键盘焦点；阻塞项置顶、完成气泡 5 秒衰减且鼠标悬停暂停；只读巡检本机游离 CLI 会话并支持显式收编；多账户用量燃烧率预警。                                                                                           | 进程身份严禁照搬仅查 PID 存活的做法，必须三平台重建 `pid + start_time` 核验；配额采样点不足或窗口重置未知时显式标 `Unknown`，绝不线性瞎外推。       |

### 2.3 第三类：移交默认扩展或可选受限插件

以下能力全部移出 `paseo-engine` 核心账本，以进程隔离、权限声明化的受控扩展承载：

1. **Forge 远端合并请求与 CI 检查（官方默认随附扩展）**：核心引擎仅保留通用 `ExternalCheckFact` 槽位与修复草稿生成原语；GitHub / GitLab / Gitea 的 API 轮询、CLI 鉴权与日志拉取由默认扩展完成。
2. **托管 Paseo Hub 桥接器（可选官方守护扩展 `paseo-hub-bridge`）**：仅在用户显式执行 `paseo hub connect` 时启动，持受限 `hub.execute` 服务主体凭证与 `4403` 永久吊销语义通过标准客户端协议接入引擎，引擎内核零云端业务耦合。
3. **语音听写后端（STT 可插拔扩展）**：桌面与移动端输入区提供轻量单向语音转文字入口（优先调用系统原生听写，可选本地 Whisper 或云端 STT 扩展），转换文本只进草稿框待人确认，不直发。
4. **私密密钥投递卡（受信任安全扩展 + 引擎钥匙串句柄原语）**：界面掩码输入后直写引擎管理的系统钥匙串单次句柄，SQLite 账本只记脱敏 `secret_ref` 与状态，严禁明文经过聊天流或普通权限响应。
5. **跨工作树可变目录软链（可选风险确认扩展）**：核心默认使用 APFS / Linux reflink 零拷贝独立克隆；跨工作树软链共享 `node_modules` 或 `.venv` 会引发并行安装互踩，须由用户在扩展中显式确认风险后启用。
6. **其他外围生态插件**：Slack / Linear / Discord / 飞书消息桥、浏览器自动化（Playwright / 独立 WebView 调试）、图片涂鸦压平批注、安全预填深链（强制预览确认主机、不覆盖现有草稿、不自动发送）、AI 代码行归属统计（未建立确定性来源覆盖率前不进核心）。

### 2.4 第四类：果断砍掉（清零历史包袱）

1. **桌面与移动端共享的 Expo / React Native Web / Unistyles / Reanimated 同构组件层**；
2. **手机端全部重型 IDE 面板**（多栏自由分屏、代码编辑器、全量目录树管理、可写长连接终端网格、完整多仓 Git 提交图与批量变基器、内置网页浏览器、插件配置台）；
3. **全仓 262 个文件的 `COMPAT` 历史兼容分支与 35,117 行 `zod-aot` 校验生成代码**；
4. **旧版 Relay `legacy`（X25519 + NaCl `box` 随机随机数、无防重放）加密模式与明文静态密码认证**；
5. **全双工实时语音对话（Voice Agent / 双向音频流 / TTS 语音播报）**；
6. **`FileTaskStore` 等多套分散 JSON 可写任务文件、`isMainControlAgentLabels` 等魔法标签、`msg:/task:` 混合双键、实验性 `agentLoops` 与 `chatRooms`**；
7. **无隔离插件在宿主进程直跑及向全端下发任意可执行 UI 脚本**；
8. **靠正则表达式猜测代理正文归属以及 `findLast` 盲目挂载最近会话的兜底逻辑**。

---

## 三、实现策略全景矩阵与跨语言单一 Schema 最终裁决

### 3.1 三维实现策略全景矩阵

按每个模块的技术本质划分为「完全推倒重设计」「高保真 TS→Rust 翻译」「保留 TS 伴生隔离 / 双端原生薄壳」三类，严禁把旧版耦合坏味道原样翻译进 Rust，也严禁去硬啃每周都在破坏性改动的厂商私有 JS SDK：

| 实现策略                   | 覆盖模块                                                                                                                                  | 目标 Crate / 包归属                                                                                                                       | 决策依据与核心动作                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. 完全推倒重设计**      | 主控编排与任务台账、统一事件账本与时间线投影、统一注意力与 CAS 审批队列、桌面端与移动端 UI                                                | `crates/paseo-engine`<br>`crates/paseo-client-core`<br>`apps/desktop-web`<br>`apps/ios` & `apps/android`                                  | 旧版扁平会话模型与双端同构 UI 是复杂度总根源；基于 SQLite WAL 单写者状态机与双端独立视图彻底重建。                                                                                                                |
| **B. 高保真 TS→Rust 翻译** | Noise NK 加密中继、9 项语义权限引擎、独立存活终端守护进程、递归文件观察器、三车道 Git 调度与 Worktree 服务、服务域名反代、本地日程器、CLI | `crates/paseo-relay`<br>`crates/paseo-auth`<br>`crates/paseo-pty-daemon`<br>`crates/paseo-fs`<br>`crates/paseo-git`<br>`crates/paseo-cli` | 这些模块在 Paseo 现有文档与测试中已沉淀出极高价值的边界条件与平台防坑规则，逐项保留行为语义并用 Rust 零开销实现（必须逐条落实 3.2 节五大反坑规范）。                                                              |
| **C. 伴生进程协议隔离**    | 强依赖官方 JS SDK 的模型适配器（Claude Agent SDK 7,987 行、Codex App Server 9,831 行、OpenCode 5,796 行等）及 Node 生态可选扩展           | `packages/provider-host`（Node/TS 无状态按需子进程）                                                                                      | 厂商 JS SDK 内部含大量非公开握手、工具流拼装与限流细节；封入受限 `stdio/Unix Socket + Protobuf` 伴生进程，引擎内置 MCP 路由与会话持久化，具备标准外部协议（如代理通信协议 `ACP`）的适配器则优先直接用 Rust 编写。 |

### 3.2 高保真 TS→Rust 翻译五大反坑硬规范（Astra × Carbon 联合核定）

在执行 B 类模块翻译时，严禁按表层代码字面直译，必须逐条落实以下五项源码级防坑契约：

1. **反坑一：终端守护进程严禁模仿 `v8.serialize`，必须换用显式版本化二进制帧**
   - **源码教训**：旧版 `packages/server/src/terminal/terminal-worker-frames.ts` 采用 4 字节长度头加 Node 私有 `v8.serialize` 作为跨版本冻结信封。
   - **新架构规范**：独立二进制 `paseo-pty-daemon` 脱离引擎进程组运行（Unix 双重派生脱离控制终端，Windows 独立进程并在非安装包锁路径运行），通过 `0700` 目录下 `0600` 套接字与随机握手密钥通信。信封头固定为 `magic("PPTY", 4B) || wire_version(u16 BE) || frame_kind(u16 BE) || stream_id(u32 BE) || payload_len(u32 BE)`：握手、终端列表、尺寸调整与 `shutdown` 走 Protobuf 控制帧，终端输入输出与重放切片走裸字节二进制帧（单块上限 `64 KiB`）。完整保留「最多两代共存（当前版接管新终端、上一版只排空存量终端、更老版安全关闭）、10,000 行无头终端状态机（基于 `alacritty_terminal` 精确序列化光标位置/样式/可见性、SGR 鼠标编码、Kitty 键盘模式与 Win32 输入模式，重放前先排空输出合并器）、单观察者 `4 MiB` 滞留断连重放、应用层 `64 MiB` 高水位保护及 `closing-<record_id>.json` 强杀意图独立落盘」。
2. **反坑二：进程身份与存活核验必须三平台原生重建，彻底堵死 PID 循环重用**
   - **源码教训**：参考仓 `agent-hud-open` 的 `Pids::runs(pid, started)` 在 macOS 核验启动时间，但在部分 Linux 路径仅靠信号 `0` 探测 PID 存在性，Windows 亦存在启动时间缺失信任兜底，一旦操作系统回收重用 PID 就会误绑无关进程甚至误发终止信号。
   - **新架构规范**：`crates/paseo-process` 定义统一 `ProcessFingerprint { pid: u32, start_ticks_or_filetime: u64, boot_id: Option<[u8; 16]> }`，逐平台原生实现：
     - **macOS**：调 `proc_pidinfo(pid, PROC_PIDTBSDINFO, ...)` 提取微秒级启动时间 `(pbi_start_tvsec, pbi_start_tvusec)`；
     - **Linux**：读取 `/proc/<pid>/stat` 闭合括号后的第 22 字段 `starttime`（内核时钟滴答数）并绑定 `/proc/sys/kernel/random/boot_id`，清理后台残留作业时同时核验会话 ID 与注入的 `PASEO_TERMINAL_ID` 环境变量（清洗掉环境变量的未知进程只上报 `Unconfirmed` 绝不盲杀）；
     - **Windows**：调 `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `GetProcessTimes` 提取 `lpCreationTime`（100 纳秒 `FILETIME`），受管执行器一律放入带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（可配置独立保活）的 Job Object；
     - 凡启动时间读取失败或与登记快照失配，一律判定为原进程已退出（`IdentityMismatch`），绝不降级为“仅凭 PID 信任”。
3. **反坑三：三车道 Git 调度器必须保留「令牌触发瞬间延迟选任务」语义**
   - **源码教训**：旧版 `git-process-scheduler.ts` 同时受全局并发上限（默认 8）与启动速率令牌桶（默认每秒 64 次）约束，其防卡死核心在于**预约槽位时不绑定具体任务，而在速率令牌真正触发的那一刻才按 `high -> normal -> background` 顺序从队列头部弹出任务**。
   - **新架构规范**：`crates/paseo-git` 严禁退化为按入队先后排队的普通信号量。用户主动点击的暂存、提交与差异查看走 `high` 车道，常规任务状态查询走 `normal` 车道，文件监听与重连触发的多工作树后台刷新走 `background` 车道；无论子进程正常退出、超时被杀还是输出超限截断，均通过 Rust `Drop` 守卫无条件归还并发槽位。
4. **反坑四：递归文件观察严禁 Linux 全树逐文件监听，严格保留 32 并发 `stat` 与 25 万条目熔断退避**
   - **源码教训**：`docs/file-observation.md` 证明 Linux 全树逐文件建监听会瞬间耗尽句柄，无节制 `stat` 会打满共享阻塞线程池，超大仓库持续扫描会拖垮整机。
   - **新架构规范**：`crates/paseo-fs` 在 macOS（FSEvents）与 Windows（ReadDirectoryChangesW）采用单原生递归句柄配合父目录浅扫描补齐合并事件，在 Linux 采用目录级 `inotify` 加忽略子树裁剪；分类 `stat` 经独立限流器限制在 **32 并发**；单根跟踪条目超过 **250,000** 立即熔断并切换至降级轮询（快照未变时轮询间隔从 `5 s` 倍增至 `60 s` 封顶，首次检测到变化立即重置回 `5 s`）；`unsubscribe()` 与 `update_ignore()` 实现为严格异步屏障（Future 完成时尚未释放的句柄与排队回调必须归零）；挂载 `.git` 观察时投递一次性金丝雀探测事件，网络盘不回传则立即转入受控轮询。
5. **反坑五：Noise NK 加密中继严格对齐协议向量、分块预检与 `4002` / `4003` 断连码**
   - **源码教训**：`docs/relay-endpoint-security.md` 明确了防重放计数器、分块边界与浏览器 WebSocket 关闭码限制。
   - **新架构规范**：`crates/paseo-relay` 仅保留 `Noise_NK_25519_ChaChaPoly_SHA256`（Prologue 固定 ASCII `paseo-relay-e2ee/1`，复用主机静态 X25519 密钥对，64 位小端随机数在异步挂起前同步预留、验签通过后才推进接收水位，绝不回绕）；分块明文严格遵循 `kind(1B) || flags(1B) || total_length(u32 BE) || data(<= 65513B)`，在分配重组缓冲区前先核对已收字节，杜绝伪造超大 `total_length` 触发内存耗尽；全量跑通第三方标准测试向量；客户端检测到对端安全能力不满足时主动以 **`4002`** 关闭并停止重连，检测到认证标签失败、重放、乱序或分块畸形时立即以 **`4003`** 关闭（服务端以 `1011` / `1008` 关闭）且绝不向业务层吐出半截明文。

### 3.3 跨语言单一 Schema 最终裁决：Protobuf v3（跨进程契约）+ UniFFI（移动端进程内桥接）

针对 Astra（Protobuf IDL 全端生成）与 Carbon（Rust `serde` 生成 TS + UniFFI）的分歧，结合移动端已定型为「SwiftUI / Jetpack Compose + Rust `paseo-client-core`」的事实，做出**唯一锁定裁决**：

- **跨进程、跨语言、跨仓库通信唯一契约锁定为 `Protobuf v3`（`proto/*.proto`，`buf` 编译管线）**，彻底废除手写双份类型、Zod 运行时解析与 35,117 行 `zod-aot` 生成代码：
  - Rust 端（`paseo-engine`、`paseo-pty-daemon`、`paseo-client-core`、`paseo-cli`）由 `prost` 生成零拷贝/低开销结构体；
  - TypeScript 端（桌面纯 Web React、`paseo-provider-host` 伴生进程、可选自托管 Web）由 `@bufbuild/protobuf`（Protobuf-ES v2）生成强类型编解码器；
  - 外部云端仓库（如 `paseo-cloud` Elixir/TS 服务）直接消费同一份 `.proto` 文件，零 Rust 工具链耦合。
- **移动端进程内 UI 绑定锁定为 `UniFFI`（仅用于 `paseo-client-core` 向 SwiftUI / Jetpack Compose 导出高层视图模型与动作方法）**：
  - 手机原生界面不直接收发底层 WebSocket / Noise 二进制帧，不在 Swift 与 Kotlin 里各写一遍重连水位状态机，统一由进程内 Rust `paseo-client-core` 消化 Protobuf 协议流并经 `UniFFI` 暴露类型安全的只读快照与命令入口。

四项关键协议细节硬性锁定如下：

1. **64 位整数序号（`seq`、`epoch`、`timestamp_ms`、`byte_offset`）**：`.proto` 统一声明为 `uint64` / `int64`；Rust 映射为 `u64` / `i64`，UniFFI 映射为 Swift `UInt64`/`Int64` 与 Kotlin `ULong`/`Long`，TypeScript（`@bufbuild/protobuf`）默认并强制锁定映射为原生 `bigint`，彻底根除 JS `Number.MAX_SAFE_INTEGER`（$2^{53}-1$）精度截断隐患；调试用 JSON 导出统一按 RFC 规范序列化为十进制字符串。
2. **枚举未知值前向兼容**：遵循 `proto3` 开放枚举（Open Enum）语义，每个枚举 `0` 号值固定为 `*_UNSPECIFIED`；旧客户端收到新引擎发出的未知枚举编号时，完整保留原始整型值并按未知分支安全降级展示（如显示通用状态徽章或提示升级），绝不在反序列化阶段抛错掐断整条连接。
3. **大帧分块与双通道二进制信封**：所有传输链路共享统一 12 字节帧头 `version(u8) || channel(u8) || flags(u16 BE) || stream_id(u32 BE) || payload_len(u32 BE)`：
   - `channel = 0x01`（控制与持久事件通道）：承载 Protobuf 消息，单帧软上限 `64 KiB`、硬上限 `256 KiB`（超出硬上限在入口直接拒收）；
   - `channel = 0x02..0x04`（PTY 裸字节流、命令实时输出切片、CAS 附件/补丁分块传输）：按 `stream_id` 独立分片流控（单块 `≤ 64 KiB`），严禁大体积字节块阻塞主控制与审批事件通道。
4. **校验归属唯一边界**：协议解码层（`prost` / `@bufbuild/protobuf` + 12 字节帧头读取器）仅负责线格式语法、字段类型与最大字节长度硬边界校验；所有业务语义校验（非空业务 ID、状态机合法跃迁、CAS `expected_version`、动作摘要一致性、权限交集、工作区路径防逃逸）**100% 归属 `paseo-engine` 命令入口层集中执行**，客户端只做交互防呆提示，绝不充当权威校验器。

---

## 四、四大核心重写域的详细架构方案与硬性能力边界

### 4.1 域一：主控与任务台账域（`Orchestration & TaskLedger`）

#### 核心实体与存储表

SQLite 单一权威库包含 `workspaces`、`main_controls`、`topics`、`tasks`、`task_edges`、`dispatches`、`review_mailboxes` 七张核心表。`main_controls` 以 `workspace_id` 为主键，记录当前 `active_generation`、绑定模型预设、冻结记忆摘要指针与底层可选活跃 `provider_session_id`。

#### 确定性状态机

```mermaid
stateDiagram-v2
    [*] --> Analyzing: 用户向主控提交议题/创建任务
    Analyzing --> AwaitingDecision: 需用户澄清需求或拍板方案
    AwaitingDecision --> Analyzing: 用户提交答复回执
    Analyzing --> Ready: 依赖项满足且验收条件冻结
    Ready --> Dispatched: 引擎生成 dispatch_prompt_id 并绑定快照派发
    Dispatched --> Running: 执行器确认接纳运行
    Running --> BlockedApproval: 触发高危动作或提问工单
    BlockedApproval --> Running: 审批通过继续执行
    Running --> BlindReviewing: 进入两轮隔离盲审 (冻结提交/补丁摘要)
    BlindReviewing --> Adjudicating: 两份隔离信箱均封存齐全
    Adjudicating --> Ready: 裁决要求返工 (generation + 1)
    Adjudicating --> Verifying: 裁决通过进入门禁验证
    Running --> Verifying: 单轨任务执行完毕进入验证
    Verifying --> Completed: 验证证据齐全且通过
    Running --> OutcomeUnknown: 伴生进程失联/主机异常重启
    OutcomeUnknown --> Ready: 人工核查后显式签发新派发
    Analyzing --> Canceled: 用户显式取消
    Running --> Canceled: 用户显式中止并确认子进程回收
```

- **常驻逻辑主控与按需进程释放**：`MainControl` 逻辑身份永驻，但底层模型子进程在空闲超过配置阈值（默认 15 分钟且无在途派发）时优雅回收；新消息或子代理汇报到达时，引擎在同一事务内递增或恢复会话句柄并注入结构化台账摘要。
- **两轮角色隔离盲审硬契约**：当任务启用盲审剧本时，引擎先将待审工作树差异固化为不可变 `Artifact(patch_sha256)`，随后向两名独立只读审查派发下发同一 `patch_sha256`，各自写入按 `dispatch_id` 物理隔离的 `review_mailboxes`（审查期间互不可见、不可写工作树）；仅当两封报告均落盘封存后，引擎才向独立裁决角色开放读取；若两名审查者属于同一模型家族，引擎自动在验证记录上打标 `CorrelatedModelFamilyWarning` 供人工知悉。

#### 硬性能力边界

- **负责什么**：工作区主控代次管理、议题与任务 DAG 状态跃迁、每次派发的输入快照与写入路径范围锁定、子代理显式汇报归档、隔离盲审信箱封存与裁决流转。
- **坚决不负责什么**：绝不允许主控或子代理直接读写台账文件（唯一写入口为引擎命令事务）；绝不允许主控通过执行终端 shell 脚本、调用插件或转授下级代理绕过自身 `Caller ∩ ActorRole` 权限上限；绝不渲染 UI 标签状态。

---

### 4.2 域二：统一事件与时间线投影域（`EventLog & TimelineProjection`）

#### 事件信封与存储模型

每条进入持久账本的领域事实均由所属主机单写者事务分配不可变信封：

```protobuf
message EventEnvelope {
  string event_id = 1;           // 全局唯一 UUIDv7
  string host_id = 2;            // 产生事实的主机身份
  string stream_id = 3;          // 流分区键 (workspace_id 或 daemon)
  uint64 epoch = 4;              // 引擎账本纪元 (仅新建库变化)
  uint64 seq = 5;                // 主机内严格单调递增持久序号
  string workspace_id = 6;
  optional string topic_id = 7;
  optional string task_id = 8;
  optional string dispatch_id = 9;
  optional string dispatch_prompt_id = 10; // 派发前由引擎预先签发
  uint32 attempt = 11;
  optional string turn_id = 12;
  optional string command_id = 13;         // 幂等命令关联键
  optional string causation_id = 14;
  int64 occurred_at_ms = 15;
  bytes payload_digest = 16;     // SHA-256 完整性校验摘要
}
```

#### 核心投影与流控机制

1. **派发前预签 `dispatch_prompt_id` 与零猜测归属**：引擎在向任何模型适配器发出提示词之前，先在事务内生成 `dispatch_prompt_id` 并随调用上下文透传；所有子代理汇报、工具调用与回合事件凭精确上下文标识归位。凡缺少可验证标识的外部导入或异常残留事件，一律归入工作区显式的 `Unattributed`（未关联事项）分区，**严禁使用正文正则匹配或 `findLast` 猜挂到最近活跃议题**。
2. **覆盖区间与整轮分页契约**：所有时间线投影快照显式携带 `[seq_start, seq_end]` 闭区间水位，准确表达该片段已覆盖的持久事件范围（中间已折叠的成功工具调用不制造虚假序号缺口）；客户端分页拉取支持 `whole_turns = true` 读取策略，由服务端自动向前回溯至所属 `turn_id` 起点，保证前端永不拿到半截残缺回合。
3. **持久事实流与高频临时流物理分离**：
   - **持久事实流（SQLite `events` 表）**：记录用户指令、派发启停、工具调用起止摘要（内联结果上限 `64 KiB`）、回合最终回复（内联上限 `256 KiB`，超限自动转存 `CAS Blob Store` 并保留前 `4 KiB` 预览 + `artifact_digest`）、审批决定与验证结论。
   - **高频临时流（内存环形缓冲）**：模型流式 Token 增量、正在执行命令的实时输出（`CommandOutputHub`）与 PTY 终端字节流**绝不逐包写 SQLite**，按 `100 ms` 窗口合并推送（新订阅者即时推送最新 `16 KiB` 尾部追平切片）。

#### 硬性能力边界

- **负责什么**：主机内单调序号分配、命令幂等回执查询、持久事件落盘与超限大对象转存、按 `[seq_start, seq_end]` 与 `whole_turns` 的精确分页追平、多设备已读与同步水位维护。
- **坚决不负责什么**：绝不伪造跨多台物理主机的全局单一递增序号；绝不把未持久化的流式中间 Token 当作权威历史；绝不在客户端拼接修补缺失的序号空洞。

---

### 4.3 域三：统一注意力与审批队列域（`Attention & ApprovalQueue`）

#### `NeedsYou` 与 `Waiting` 严格二分法

引擎在领域层将所有非空闲状态硬性切分为两个互不交叉的集合：

- **`NeedsYou`（阻塞待人裁决）**：高危命令/越界写审批、结构化单选/多选澄清提问、架构方案验收拍板、以及 `DecidedExecutionUnknown` 异常核查——不经人工操作绝不会自行推进。
- **`Waiting`（系统运转或外部依赖等待）**：模型思考与工具正常执行中、工作树 `waitForSetup` 初始化脚本运行中、排入任务依赖队列等待前置完成、或命中厂商配额上限等待明确重置时刻自动恢复——无需人工打断。

#### 审批工单状态机与原子 CAS 协议

```mermaid
stateDiagram-v2
    [*] --> Pending: 引擎拦截受限动作并持久化 action_digest (version = 1)
    Pending --> Claimed: 某台设备焦点打开工单 (可选短租约提示，version + 1，不锁死其他端强裁)
    Claimed --> Pending: 租约到期未提交
    Pending --> DecidedPendingExecution: 校验 expected_version + action_digest + 设备签名通过
    Claimed --> DecidedPendingExecution: 校验 expected_version + action_digest + 设备签名通过
    DecidedPendingExecution --> Settled: 执行器确认已按裁决执行或安全拒绝
    DecidedPendingExecution --> DecidedExecutionUnknown: 执行器/伴生进程失联或掉电重启未拿到回执
    DecidedExecutionUnknown --> Settled: 人工核查确认实际结果后显式结案
    Pending --> Expired: 超过工单有效期自动失效
    Pending --> Canceled: 所属派发被取消或宿主进程已确认退出
```

审批提交命令 `SubmitApprovalDecision` 强制携带五元组：

- `request_id`：目标工单唯一 ID；
- `expected_version`：客户端当前看到的工单版本号；
- `action_digest`：对「目标主机 + 工作区 + 具体命令参数/写入路径/提问选项原文」计算的 SHA-256 摘要（防止工单内容在渲染后被调包）；
- `command_id`：客户端生成的幂等命令 ID；
- `credential_proof`：当前设备会话凭证对 `(request_id, expected_version, action_digest, decision)` 的挑战签名。

#### 硬性能力边界

- **负责什么**：跨工作区/跨主机注意力聚合排序、CAS 单胜者原子裁决（并发败者立即收到含胜者设备与决定详情的 `AlreadyDecided` 回执）、危险红线动作强制限定为「绑定 `action_digest` 单次放行（严禁勾选“本会话永久允许”）」、外部未确认结果的 `DecidedExecutionUnknown` 诚实冻结保护。
- **坚决不负责什么**：绝不在外部执行结果不明时静默重跑受控动作；绝不允许使用明文审批参数回传 API 密钥等私密凭据；绝不把后台正常的 `Waiting` 状态混入强提醒推送。

---

### 4.4 域四：外部代理与插件安全沙箱域（`ProviderHost & PluginSandbox`）

#### 四级信任分类与系统隔离矩阵

| 外部代码分级                                          | 典型实例                                                         | 进程与系统隔离机制                                                                                                       | 允许访问的宿主边界                                                                                                                |
| ----------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| **1. 受控厂商适配宿主（`Trusted Provider Adapter`）** | `paseo-provider-host`（Claude / Codex / OpenCode 官方 SDK 包装） | 按需拉起独立无状态子进程，环境变量白名单过滤（剥离引擎私钥与无关系统凭据），崩溃自动熔断                                 | 仅限当前派发授权的 `worktree_root`、对应提供商自身认证目录及引擎注入的单会话受控 MCP 端点。                                       |
| **2. 工作区执行器（`Workspace Executor`）**           | 代理发起的构建/测试命令、`paseo.json` 工作区脚本、Git 子进程     | 绑定独立进程组 / Windows Job Object，纳入三车道限流与资源配额，高危路径写操作受审批门控拦截                              | 仅限所属 `Workspace` 授权检出目录；跨出工作区写宿主敏感目录触发红线单次审批。                                                     |
| **3. 第三方与可选扩展（`Optional Extension`）**       | Slack/飞书连接器、Forge 检查器、自定义工作流插件                 | 静态权限清单（Manifest）声明 + 独立受限子进程；macOS 启用 Seatbelt、Linux 启用 Landlock/Bubblewrap、Windows 启用受限令牌 | 仅能通过引擎代理 RPC 访问已获批的工作区只读/受限接口；UI 仅限填充引擎预定义的结构化声明式槽位（徽章、键值属性卡、固定表单动作）。 |
| **4. 游离会话观察器（`Stray Session Observer`）**     | 开发者在系统自带终端独立启动的 Claude Code / Codex 会话          | 默认纯只读文件尾部扫描与三平台 `pid + start_time` 存活核验，零控制注入                                                   | 未收编前零写入、零信号发送；仅当工作区 `Owner` 显式点击「收编接管」并通过进程身份复核后，才升级为受管会话。                       |

#### 跨平台沙箱诚实降级铁律

若目标操作系统环境不具备内核级沙箱条件（如受限容器或缺失非特权命名空间），引擎**严禁假装已隔离而放行任意本地插件**：第三方扩展在该环境下强制锁定为「无宿主本地文件/网络直通的纯协议变换模式」，唯有用户显式开启主机级「受信任本机集成（Trusted Local Integration）」开关并写入安全审计事件后方可运行本地二进制扩展。

#### 硬性能力边界

- **负责什么**：伴生适配进程池按需启停与崩溃恢复、环境变量净化、四级信任权限拦截、游离会话只读发现与显式收编校验、声明式扩展槽位数据校验。
- **坚决不负责什么**：绝不向桌面 Web 或移动端原生客户端下发来自第三方插件的任意可执行 JS / HTML / 动态脚本（彻底根除跨端远程代码执行面）；绝不允许伴生进程直接打开引擎 SQLite 数据库文件。

---

## 五、前后端协同与桌面/移动双端独立 UI 与交互定型规格

桌面端与移动端仅共享 `.proto` 协议契约（及移动端与 CLI 共享 `paseo-client-core`），**前端视图层与交互状态机 100% 物理拆端、独立演进**。

### 5.1 桌面端定型规格：`Tauri 2 + 纯 Web React SPA + 原生菜单栏非激活微审批浮窗`

桌面端定位为**高密度低打断的多代理研发主控台**，彻底移除 Unistyles 与 React Native Web 垫片，直接使用原生语义化 DOM、CSS 变量主题令牌、虚拟化列表与 CodeMirror/Monaco 按需分包加载。

#### 1. 主窗三栏弹性布局与 2 行 72px 顶栏铁律

- **废除冗余中间团队栏**，主窗口固定为「左：可折叠工作区与主机导航抽屉（默认窄轨或快捷键 `Cmd/Ctrl+B` 唤出） | 中：主控与活跃任务工作面 | 右：按需展开的验证与工程抽屉（变更 Diff / 文件预览 / Git 提交与恢复 / 终端分屏 / 外部检查）」。
- **工作区顶栏严格封顶 2 行、总高度 `≤ 72 px`**：
  - **第 1 行（全局上下文栏，`36 px`）**：左侧为当前项目/工作区切换器与所属主机连接/同步水位胶囊（直连、Noise 中继、离线缓存水位一目了然）；中部为全局命令中心触发条（`Cmd/Ctrl+K`，空查询固定最近 6 项，防抖后延迟 `200 ms` 再显加载态，迟到搜索结果按结果 ID 锁定当前高亮项绝不乱跳焦点）；右侧为跨工作区 `Needs you` 待处理信箱计数胶囊与右抽屉开关。
  - **第 2 行（工作面标签栏，`36 px`）**：**第 1 个标签永远固定为不可关闭的 `主控 Main Control`**；其后仅排列用户主动点开核查的活跃任务标签、只读文件预览或终端标签；支持 `F6 / Shift+F6` 区域焦点环流转与 `Mod+Shift+T` 恢复本次会话误关的只读/子任务视图标签（不误复活已显式归档销毁的进程）。

```text
+--------------------------------------------------------------------------------------------------+
| [Workspace: paseo-next v] [Host: Mac-Studio · 已同步 #10492]   [Cmd+K 搜索/命令...]   [! Needs you: 2] |  <- Row 1 (36px)
| [★ 主控 Main Control (时间线 | 2行总览)] [Task #12: 账本迁移 ●] [Task #13: 盲审中]          [+] [右栏] |  <- Row 2 (36px)
+--------------------+----------------------------------------------------+------------------------+
| 左按需导航 (可收起) | 中栏：主控时间线 / 2 行总览 (同滚动基准原地切换)    | 右按需验证抽屉         |
| - paseo-next       | - 议题 A：已完成 · 2 份盲审通过 [查看冻结证据]      | [Diff | Git | 终端]    |
| - orca-lab         | - 议题 B：Needs you · 待批高危脚本 [批准] [拒绝]    | - 行级评注 (2 待解决)  |
| + 游离会话 (1 只读)| +------------------------------------------------+ | - Git 异常草稿接力     |
|                    | | [暂存盒(1)] [排队中(1): Alt+Up 编辑]            | |                        |
|                    | | 输入指令 / @model / @chat / 32KiB粘贴自动转附件 | |                        |
+--------------------+----------------------------------------------------+------------------------+
```

#### 2. 固定主控首标签与「时间线 ↔ 2 行总览」原地切换

- 主控视图右上角提供一键切换开关，在**线性对话时间线**与**议题/任务 2 行紧凑总览**（第 1 行：议题标题、所属任务代次、状态胶囊与耗时；第 2 行：最新结论摘要或阻塞点操作按钮）之间原地切换。
- 两种视图共享同一套虚拟列表锚定键（`topic_id` / `turn_id`），切换瞬间锁定视口首条可见议题位置，绝不跳回顶部或底部。

#### 3. 输入区（Composer）防打断四态分离与上下文引用

- 严格拆分四个互不覆盖的数据槽位：
  1. **`Draft`（当前输入框草稿）**：按 `(host_id, workspace_id, target_stream_id)` 独立持久化；输入法组合输入（IME Composing）期间严禁响应回车或快捷键误提交。
  2. **`Stash`（本地草稿暂存盒）**：正在写长提示词时遇到紧急插队需求，一键压入暂存盒（确认本地落盘成功后再清空输入框）；从暂存盒恢复时若当前输入框非空，强制弹出「合并 / 交换 / 取消」保护，绝不静默冲掉在写内容。
  3. **`Editable Queue`（可编辑排队消息）**：目标会话忙时追加的后续指令进入可见排队条（区分普通排队与抢先插队 `steer`）；光标位于空输入框起点时按 `Alt/Option+Up` 一键将最近一条尚未被引擎派发的排队消息连同已绑附件拉回输入框编辑，单次回拉原子消费该队列项。
  4. **`Accepted Command`（引擎已接纳派发）**：引擎已持久化分配 `dispatch_prompt_id` 的运行中指令，仅支持显式「中止当前轮次」，不再混同于未派发队列。
- **大段粘贴自动转附件**：粘贴纯文本 UTF-8 字节数 `≥ 32 KiB` 时自动转为 `pasted-text.txt` 受控附件并展示字节大小与「改为强制内联」按钮；仅在附件写入对象仓成功后才完成草稿替换，断线或上传受拒时 100% 保留剪贴板原文在输入框内。
- **显式前缀上下文引用**：输入 `@model:` 或 `@chat:` 选择同主机可见模型标识或历史会话摘要作为结构化参考附件注入当前提示词，**选中 `@model:` 绝不静默切换当前会话正在使用的执行模型**。

#### 4. 消息按结果降噪（`Hide Successful`）、`Zen` 模式与命令按需订阅

- **`Hide Successful`**：前端投影层默认将「已结束且真实语义成功」的常规只读/编辑工具调用折叠为单行计数摘要（若工具退出码为 0 但引擎结构化解析标记为业务失败，仍按失败醒目展开）；运行中、失败、人工取消、`ExecutionUnknown`、待审批提问及子代理里程碑汇报始终展开。
- **`Zen` 专注模式**：仅展示用户发言、`Needs you` 交互卡片与每轮最终结论；桌面端按下 `Cmd/Ctrl+F` 搜索命中已隐藏条目时，仅在当前搜索生命周期内临时揭示命中轮次，关闭搜索条或切换命中项后自动复原折叠态；用户向上滚动阅读旧消息期间，底部新到达的流式输出仅更新悬浮「回到底部（含新消息提示）」胶囊，绝不抢拉视口滚动条。
- **命令输出按需订阅（`CommandOutputHub` 协同）**：时间线中的长耗时命令默认只显示命令名、运行计时与退出态；仅当用户点击展开该命令面板时，前端发起 `SubscribeCommandOutput(run_id, call_id)` 获取尾部快照与 `100 ms` 节流增量流，收起面板或切走标签立即退订。

#### 5. 工作树行级评注重定位与验证者显式 `Resolve`

- 开发者在右侧 Diff 抽屉选中单行或多行添加本地审查评注时，存储 `(checkout_id, side, file_path, rename_from, line_span, target_text_hash, context_before_hash, context_after_hash)`。
- 代理修改代码刷新工作树后：优先在同一差异快照定位；文件发生变更或 Git 明确识别重命名时，仅当目标文本加邻行上下文指纹在同侧**唯一精确匹配**时自动更新行号；凡遇重复代码行导致多处命中或目标代码块被删，一律移入顶部显式的「待重新定位（Unanchored）」抽屉保留完整评注原文供人工重绑，**严禁按邻近行号猜测挂载**。
- 批量发送评注给代理修复时仅写入 `sent_at` 与发送快照版本号（发送期间被用户二次编辑过的评注保留在草稿箱不误清）；唯有人工核对新 Diff 确认问题真正修妥后点击 **`Resolve`**（支持一键 `Reopen`），才写入 `resolved_at` 归档。

#### 6. 聊天 ↔ 终端受控双向互转、Git 自愈草稿与游离会话收编

- **聊天 ↔ 终端互转**：切换按钮旁明示操作模式徽章——「原地续写（Resume）」「分叉新会话（Fork）」或「只读观察（Observe）」。从聊天切往终端前先核验提供商持久化会话句柄可恢复且当前无未决写操作，新终端握手就绪才切界面；从终端回切聊天仅对引擎启动且 `pid + start_time` 核验通过的受管终端开放，自动关闭原终端前逐一检查同一标签页内是否存在其他分屏任务，防止误杀旁路进程。
- **Git 异常一键转可审查修复草稿**：当右侧 Git 面板捕获提交报错、合并/变基冲突或 Forge 扩展上报检查红灯时，提供统一的「生成排查修复草稿」按钮，自动拼装结构化草稿（含当前工作树路径、`HEAD` SHA、原始失败命令与退出码、冲突文件列表与冲突块指纹、截断至安全上限的检查失败日志附件、以及「禁止自动推送或覆盖历史，定位根因后先汇报方案」的停止条件与回退指引）填入主控或当前任务输入框，**未经用户点击发送绝不执行任何 Git 写操作或自动重试**。
- **本机游离会话只读巡检与显式收编**：左栏底部单独设立「本机外部会话（只读）」分组，展示引擎通过三平台 `ProcessFingerprint` 与本地会话目录发现的非 Paseo 启动代理状态；工作区 `Owner` 点击「收编到工作区」时，引擎复核进程归属与工作目录匹配后建立受管关联，未收编前绝不发送控制指令。

#### 7. 菜单栏非激活微审批浮窗（贴近当前应用的零打断控场）

- 由 Tauri 原生宿主插件创建系统级非激活面板（macOS 使用 `NSPanel` 配合 `.nonactivatingPanel` 与 `.HUDWindow` 样式，Windows 使用 `WS_EX_NOACTIVATE | WS_EX_TOPMOST`），常驻内存预热，唤醒至首帧渲染 `< 16 ms`。
- **焦点铁律**：当开发者正在 GoLand / VS Code / 浏览器中打字时，微浮窗弹出阻塞审批卡或用全局快捷键触发一键批准/拒绝，**全程不激活 Paseo 应用、不夺走原前台窗口的键盘输入焦点**；仅当用户主动点击浮窗内的「展开输入补充反馈」文本框时才临时借用焦点，发送或按 `Esc` 后立即将焦点归还原前台应用。
- **防干扰与隐私保护**：`Needs you` 阻塞卡固定置顶；任务完成通知气泡展示 5 秒后平滑衰减收起，鼠标指针移入浮窗区域时立即暂停衰减计时；检测到操作系统处于锁屏态、系统级屏幕共享或录屏会话中时，微浮窗自动遮罩具体命令参数、文件路径与代码摘要，仅显示「有 1 项待处理审批（点击查看）」。

---

### 5.2 移动端定型规格：`SwiftUI (iOS) + Jetpack Compose (Android) + Rust paseo-client-core`

#### 移动端技术栈最终裁决

全面锁定 **「SwiftUI + Jetpack Compose 纯原生薄视图层 + Rust `paseo-client-core`（经 `UniFFI` 绑定）共享核心」**，彻底剥离移动端 React Native / Expo。裁决依据：移动端定位于极简口袋控场端，无需复杂富文本 IDE 组件，而 iOS 锁屏实时活动（WidgetKit Extension 严苛内存上限 `< 30–50 MB` 且无法加载 JS 虚拟机）与 Android Live Updates 原生通知服务均要求纯原生二进制直连共享加密/状态小核；采用原生薄壳 + Rust 核心可同时达成 `< 22 MiB` 下载包体、`< 200 ms` 冷启动秒开与 8 小时锁屏额外耗电 `≤ 2%` 的硬指标。

#### 1. 首屏聚焦三件事（单手拇指区 3 秒闭环）

打开手机 App 不展示复杂侧边栏目录树，单屏自上而下仅聚焦三件高价值控场动作：

1. **顶部置顶：`Needs you` 单次决策卡堆**：跨所有已配对主机聚合阻塞工单，展示清晰风险等级、目标主机/工作区、动作摘要（如待执行命令或单选澄清项），底部大触控热区支持通过 Face ID / Touch ID / 生物识别凭证一键签名「单次批准」「拒绝」或「点选预设答复」。
2. **中段主体：完成结论与冻结证据流 + `Waiting` 折叠胶囊**：
   - 所有正常运转中的任务收拢为一行安静的 **`Waiting (N 项运行中)` 可展开计数胶囊**（点开仅看阶段里程碑如“盲审第 1/2 轮已完成”与预计限流恢复时间），绝不用满屏滚动的工具日志轰炸手机屏幕；
   - 已收敛事项以精炼「结论与证据卡」呈现（最终行为总结、变更文件数 `+X/-Y`、测试门禁通过状态），点击可进入纯只读轻量 Diff 切片与截图证据查看器。
3. **底部常驻：向工作区主控发话栏（含轻量语音听写）**：快速切换目标工作区，支持文字输入、排队追加以及一键唤起系统原生/可插拔单向语音听写（口述转成草稿文字后经肉眼核对点击发送）。

#### 2. 离线缓存、零明文唤醒推送与锁屏实时活动硬边界

- **离线优先与防盲批保护**：无网或弱网打开 App 时，`paseo-client-core` 立即从本地加密 SQLite 副本渲染上次确认的工作区摘要，并在顶栏显著标出「离线快照 · 最后同步于 XX:XX」；离线期间允许向主控撰写指令存入本地幂等发件箱（重连先对齐水位再自动投递），但对状态未知的审批工单禁用盲目放行按钮，防止重连后环境已变。
- **平台推送零明文原则**：APNs 与 FCM 载荷仅携带 `{ host_id, wake_seq, badge_count, category }` 不透明唤醒信封，绝不把代码路径、命令原文或对话内容发往第三方推送网关；App 后台唤醒扩展（Notification Service Extension）或前台恢复后，经 Noise NK 加密通道向主机拉取真实摘要更新本地通知文本。
- **锁屏实时活动（iOS ActivityKit / 灵动岛 & Android Live Updates）诚实约束**：
  - **iOS ActivityKit 硬限制**：系统硬性规定单个 Live Activity 最长存活 **8 小时**、单次状态载荷 **`≤ 4 KB`**，且锁屏扩展自身不能维持后台 WebSocket 长连接（仅靠 APNs Push-to-Update 限频刷新或主 App 活跃更新）；
  - **Android Live Updates 硬限制**：受 Android 16+ 持续性进度通知（Ongoing Progress-Centric Notification）资格、后台省电策略与通知频率配额约束；
  - **统一降级契约**：锁屏实时活动仅展示脱敏汇总（如「paseo-next：2 项运行中 · 1 项待你审批」）并在点击时深链直达对应工单，**严禁将锁屏实时活动作为唯一提醒手段**——当超过 8 小时上限、载荷裁剪或被系统限流降级时，自动回退为标准高优系统通知与 App 内置顶 `Needs you` 信箱，确保零漏单。

#### 3. 坚决不塞进手机的 7 类重面板负面清单

以下面板与功能在移动端永久裁剪，不在手机上做缩水版妥协：

1. 多栏分屏与自由浮动面板布局；
2. 可编辑全量代码编辑器；
3. 全量工作区目录树浏览、批量新建/重命名/移动文件管理；
4. 可写长连接终端网格与多标签交互式 Shell（仅保留单任务崩溃时的只读尾部日志快照查看）；
5. 完整多仓 Git 分支拓扑图与交互式变基/冲突文本合并器（冲突在手机端仅支持一键生成排查草稿交由代理在主机隔离分支处理，或留待回桌面处理）；
6. 内置浏览器预览与前端控制台网络抓包面板；
7. 插件市场、扩展权限编排与本地 MCP 服务配置台。

---

## 六、真实收益归因拆解、5 个硬骨头、分歧裁决记录、4 条架构红线与五阶段落地路线

### 6.1 真实收益归因拆解（拒绝概念混淆）

为防止工程团队把「清理历史模型包袱」的红利误判为「换用 Rust 语言」的自动产出，特对预期收益做严格正交归因，并在实施全周期用 A/B 基线对照验证：

- **约 70% 的可靠性、操控确定性与交互清爽度质变，源于「领域模型清零重建 + 双端物理拆端」**：
  - 用单一 SQLite 单写者账本取代 4 套分散 JSON 文件与会话内存拼装，消灭跨端状态漂移；
  - 用一等公民 `MainControl -> Topic -> Task -> Dispatch(dispatch_prompt_id)` 与 `AttentionTicket(CAS)` 取代魔法标签与正则猜归属，消灭消息串味与并发双发；
  - 彻底剥离桌面与手机的同构组件树，让桌面回归高密度键鼠工作台、手机回归 3 秒单手控场端。
- **约 30% 的包体压缩、常驻内存下降、毫秒级唤醒与高负载不掉帧质变，源于「Rust 原生引擎 + Tauri 系统 WebView + 移动原生薄壳」**：
  - 告别 Electron 自带 Chromium + Node 双运行时叠加，使常驻后台引擎压入 `≤ 60 MiB`、桌面安装包压入 `20–30 MiB`；
  - Rust 处理高频 PTY 字节流、25 万文件目录过滤、Noise NK 加解密与 SQLite WAL 并发读快照时无垃圾回收停顿，保障菜单栏微浮窗 `< 16 ms` 唤醒与百万字节输出风暴下主事件流零阻塞。

### 6.2 重写成 Rust 也绝不会自动解决的 5 个硬骨头及工程对策

| 序号  | 重写不会自动解决的硬骨头                                      | 根因本质                                                                                                                              | 新架构硬性工程对策                                                                                                                                                              |
| ----- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | **上游模型厂商私有协议与官方 JS SDK 频繁破坏性变更**          | Claude / Codex / OpenCode 官方 SDK 内部频繁调整流式事件字段、工具调用格式与鉴权刷新逻辑，若强行逆向成纯 Rust 适配器将陷入无休止追赶。 | 保持 `paseo-provider-host` 无状态伴生隔离边界，建立录制回放契约测试集（Recorded Wire Transcripts）；单一适配器升级仅替换伴生包，不触碰 `paseo-engine` 账本。                    |
| **2** | **长周期主控会话跨议题上下文污染（串味）与调度提示词退化**    | 无论底层用什么语言，把十几个历史议题全塞进同一个大模型上下文窗口都会导致注意力稀释与指令串台。                                        | 引擎按 `Topic` 维护结构化结论卡片，每次 `Dispatch` 只向子代理注入显式声明的输入快照与文件边界；主控换代唤醒时只挂载未结案议题摘要与全局约束，历史原文按需检索。                 |
| **3** | **手机操作系统激进杀后台、推送延迟与跨网半开连接假死**        | iOS / Android 系统省电调度随时冻结后台套接字，移动蜂窝切 Wi-Fi 常出现半开连接。                                                       | 客户端绝不依赖后台长连接保活，统一走「APNs/FCM 不透明唤醒 + 应用层快速心跳探测 + 基于持久 `seq` 水位的 2 秒摘要优先追平 + 外部未确认动作 `ExecutionUnknown` 显式锁定」。        |
| **4** | **超大单仓（25 万+ 文件 / 巨型构建目录）下的 Git 与磁盘风暴** | 外部 `git status/diff` 子进程本身的磁盘扫描耗时与操作系统目录缓存压力与守护进程语言无关。                                             | 严格继承三车道延迟选任务 Git 调度器、32 并发 `stat` 准入、25 万条目自动退避轮询（5s→60s）、APFS/reflink 零拷贝工作树克隆及 `.git` 金丝雀降级保护。                              |
| **5** | **多代理并发修改同一检出目录引发的隐式代码踩踏与假阳性验证**  | 两个执行器同时写同一份工作树会导致测试结果无法归因、构建缓存互锁。                                                                    | 引擎在 `Dispatch` 层强制登记写入作用域：跨模块写派发默认分配独立 Git Worktree（配 CoW 克隆与 `waitForSetup`），同工作树串行锁由引擎事务统一发放，合入前强制过隔离盲审快照校验。 |

### 6.3 Astra × Carbon 五项关键分歧最终裁决记录

| 分歧议题                  | Astra 独立报告主张                                                                                                                                                  | Carbon 独立报告主张                                                                                                            | 最终唯一锁定裁决                                                                                                                                                                                                                                          | 拍板核心依据                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 跨语言单一 Schema**  | Protobuf IDL 全端生成 Rust/TS/Swift/Kotlin 类型、错误与客户端，引擎做语义校验。                                                                                     | Rust `serde` 结构体经 `ts-rs` / `UniFFI` 生成 TS 与原生类型，消灭 `zod-aot`。                                                  | **跨进程/跨仓通信唯一锁定 `Protobuf v3`（`prost` + `@bufbuild/protobuf`）；移动端进程内 UI 绑定锁定 `UniFFI`（包装 `paseo-client-core`）。**                                                                                                              | `proto3` 原生解决 64 位整数（TS `bigint`）、开放枚举前向兼容、二进制零 Base64 膨胀及外部 `paseo-cloud` 无 Rust 依赖共享；`UniFFI` 让 Swift/Kotlin 直接复用 Rust 客户端内核，免除手写双份同步逻辑。 |
| **2. 移动端技术栈**       | 首选 SwiftUI + Jetpack Compose 共享 Rust 内核（可选独立 RN 承接常规页）。                                                                                           | 独立轻量 RN / 原生壳，剥离 Unistyles 与共享组件树。                                                                            | **全面锁定「SwiftUI + Jetpack Compose 纯原生薄壳 + Rust `paseo-client-core`（UniFFI）」，彻底不留移动端 RN 分支。**                                                                                                                                       | 手机端仅聚焦首屏三件事，无富编辑器需求；iOS ActivityKit 扩展（8h / 4 KB / 严苛内存上限）无法运行 JS 引擎，纯原生 + Rust 静态库避免双技术栈割裂并轻松守住 `≤ 35 MiB` 与 8h `≤ 2%` 耗电红线。        |
| **3. 边缘能力归属**       | 本地日程留核心；语音识别、配额可插拔；Forge PR 作默认扩展；Hub、BOT、浏览器作可选扩展；保留可选桌面 Web。                                                           | 砍掉双向语音 TTS 仅留轻量听写；外围连接器、私密密钥卡、共享软链、涂鸦、深链、AI 行归属全部移交插件。                           | **砍掉双向实时语音通话/TTS；轻量单向语音听写（STT）、私密密钥卡（配引擎钥匙串句柄）、共享可变目录软链、涂鸦、深链、AI 行归属、IM 连接器移交受限扩展；Forge 检查作默认随附扩展；托管 Hub 作可选官方桥接扩展；本地日程心跳与可选桌面 Web 静态入口留核心。** | 按「是否强依赖引擎本地单事务账本且零外部平台漂移」一刀切清边界：既保住无头服务器桌面 Web 访问与本地定时唤醒，又将高频变动的第三方 API 与高风险跨工作树软链彻底隔离在核心之外。                     |
| **4. 翻译反坑清单**       | 重点指出旧 PTY 用 `v8.serialize` 绝不可直译须换版本化帧，以及 Linux 仅核 PID 存活而 macOS 核启动时间须逐平台重建。                                                  | 重点指出三车道 Git 调度、文件监听 32 并发 `stat` 与 25 万条目退避、Noise NK 测试向量与 `4002`/`4003` 断连码。                  | **五项反坑硬规范全量合入 3.2 节，缺一不可，全部纳入阶段退出自动化测试门禁。**                                                                                                                                                                             | 两份报告分别抓住了进程通信/身份安全（Astra）与高并发 I/O/加密边界（Carbon）的致命细节，合并后形成无死角迁移护栏。                                                                                  |
| **5. 验收预算与退出条件** | 桌面包 `≤ 50 MiB`、移动 `≤ 35 MiB`；引擎静置 `≤ 60 MiB`、桌面整树增量 `≤ 250 MiB`；另列 8 执行器总内存；移动 8h `≤ 2%`；10 万事件重连 `2 s / 10 s`；必测 6 类反例。 | 桌面包 `18–28 MB`；后台引擎+浮窗 `≤ 180 MB`、主窗 `≤ 380 MB`；8h 能耗 `≤ 0.15 Wh`；浮窗 `< 16 ms`；热断线单页恢复 `≤ 150 ms`。 | **统一为「内控目标值 + 出厂硬红线 + 三工况全口径内存披露 + 热恢复（150ms）/重负载恢复（2s/10s）双档延迟 + 6 类必测对抗反例」（见 1.4 与 6.5 节）。**                                                                                                      | 区分内控高标准与 CI 阻断硬门限，并强制披露伴生 Node 与子进程总内存，既保留极致体验追求（`< 16 ms` 浮窗、`150 ms` 热恢复），又杜绝选择性跑分。                                                      |

### 6.4 四条不可逾越的架构红线（CI 自动化门禁守护）

1. **红线一：唯一单写者事务写路径（Single Transactional Write Path）**
   - 任何关于工作区、主控、议题、任务、派发、事件序号、注意力工单与权限主体的状态变更，**唯一合法落盘路径是 `paseo-engine` 的 SQLite 单写者命令事务（原子同写 Event + Outbox + 水位）**。严禁在任何模块新增侧边 JSON 状态文件或进程内未入账可变事实表。
2. **红线二：严格权限交集与零散落特权硬编码（Permission Intersection & Zero Scattered Checks）**
   - 所有来自客户端、跨主机路由、主控自动派发、终端与外部扩展的操作，一律在入口网关计算 `Caller ∩ Link ∩ ActorRole` 最小权限交集；业务领域模块内严禁出现按操作系统平台或模型厂商名称硬编码的权限旁路分支。
3. **红线三：新主路径零 `COMPAT` 分支与大流量旁路帧预算（Zero Legacy Branches & Bulk Stream Isolation）**
   - 新架构使用全新协议握手版本标识，主干代码 `COMPAT` 兼容分支数强制锁死为 **`0`**（CI 静态扫描出现即阻断合并）；任何超过 `64 KiB` 的终端流、命令输出流、大段粘贴与补丁证据必须走分片旁路通道与内容寻址仓库（CAS Blob Store），严禁阻塞主控制流或突破桌面微浮窗 `16 ms` 唤醒帧预算。
4. **红线四：跨端事实强一致与双端 UI 零组件耦合（Cross-Device Fact Determinism & Zero Shared UI Tree）**
   - 桌面 Web React 与移动 SwiftUI / Jetpack Compose 之间严禁共享任何 UI 组件、样式运行时或路由层代码；任意客户端在经历重复投递、乱序到达与断电重启重放后，基于持久事件流收敛出的议题、待办与审批事实摘要哈希必须与服务端 100% 一致。

### 6.5 按退出条件驱动的五阶段落地路线与上线前 6 类必测反例

不以拍脑袋的自然周排期，每一阶段必须通过可自动化的**硬性退出条件（Exit Gate）**方可进入下一阶段：

```mermaid
flowchart LR
    P0["Phase 0: 基线实测 + Protobuf 冻结 + SQLite 最小闭环"] --> P1["Phase 1: 独立 PTY + Noise 中继 + Git/FS + TS 伴生宿主"]
    P1 --> P2["Phase 2: 桌面 Tauri 2 + 纯 Web React + 非激活微浮窗"]
    P2 --> P3["Phase 3: 移动 SwiftUI/Compose + UniFFI 轻控场 + 实时活动"]
    P3 --> P4["Phase 4: 6 类对抗反例全通关 + 默认扩展 + A/B 验收切流"]
```

- **Phase 0：旧版同机基线实测、`.proto` 契约冻结与无界面北极星闭环**
  - **交付物**：四端参考机旧版实测基线报告；`proto/` 全套契约与 `prost` / `@bufbuild/protobuf` 编译管线；`paseo-engine` 核心 SQLite 单写者账本、权限交集网关、CAS 审批队列、两轮隔离盲审信箱与单个参考适配器。
  - **退出条件**：通过 `paseo-cli` 无 UI 跑通 1.1 节北极星全链路（并行双派发 -> CAS 并发抢答单胜者 -> 冻结补丁双盲审封存 -> 杀进程掉电重启重放零丢单且未知执行态显式标 `ExecutionUnknown`）；本机命令持久回执 `P95 ≤ 50 ms`。
- **Phase 1：Rust 基础设施守护层与无状态 TS 伴生宿主成型**
  - **交付物**：独立版本化二进制 `paseo-pty-daemon`（含 10,000 行无头状态重放与双代排空）；`paseo-relay`（全量通过 Noise NK 测试向量与 `4002`/`4003` 断连码测试）；`paseo-git`（三车道延迟选任务 + CoW 克隆 + `waitForSetup`）；`paseo-fs`（32 并发 `stat` + 25 万条目退避 + `.git` 金丝雀）；三平台 `ProcessFingerprint`；`paseo-provider-host` 承载 Claude / Codex / OpenCode 官方 SDK。
  - **退出条件**：引擎强制终止重启期间运行中 PTY 零中断、重连无重影；25 万文件合成仓下交互式 Git 命令不被后台刷新饿死；伴生进程被 `SIGKILL` 后引擎账本无损坏且在途派发准确转入可核查态。
- **Phase 2：桌面端 `Tauri 2 + 纯 Web React` 工作台与菜单栏微审批浮窗交付**
  - **交付物**：2 行 `72 px` 顶栏、固定主控首标签（时间线/2 行总览同滚动位切换）、四态分离输入区（`32 KiB` 粘贴转附件、暂存盒、`Alt+Up` 队列编辑、`@model/@chat`）、`Hide Successful` / `Zen`、`CommandOutputHub` 按需订阅、行级评注重定位与 `Resolve`、聊天↔终端受控互转、Git 异常转草稿、游离会话只读巡检收编、以及 macOS / Windows 非激活菜单栏微浮窗（含录屏/锁屏隐私遮罩）。
  - **退出条件**：桌面安装包 `≤ 50 MiB`（力争 `≤ 30 MiB`），工况 A/B/C 内存与 8h 能耗全面达标，微浮窗唤醒 `< 16 ms` 且自动化焦点探针证明全屏打字审批零焦点抢夺。
- **Phase 3：移动端 `SwiftUI + Jetpack Compose + UniFFI` 口袋轻控场端交付**
  - **交付物**：`paseo-client-core` UniFFI 绑定；iOS SwiftUI 与 Android Compose 原生首屏三件事、`Waiting` 折叠胶囊、本地离线加密副本与幂等发件箱、APNs/FCM 零明文唤醒链路、以及 iOS ActivityKit（8h / 4 KB 受限适配）与 Android Live Updates 锁屏卡片及降级通知回退。
  - **退出条件**：单设备下载包 `≤ 35 MiB`，真机锁屏静置 8 小时额外耗电 `≤ 2 个百分点`，断线 30 分钟 / 10 万条事件场景重连 `P95 ≤ 2 s` 恢复可操作摘要、`≤ 10 s` 恢复所选议题。
- **Phase 4：默认扩展迁入、6 类对抗性反例全量通关与正式切流**
  - **交付物**：Forge 检查默认扩展、`paseo-hub-bridge` 可选扩展、STT 听写与系统钥匙串私密凭据句柄扩展；全套迁移导入只读工具（支持将旧版 `$PASEO_HOME` 项目与工作区注册表一次性单向导入新 SQLite 账本，新运行主路径保持 `COMPAT = 0`）。
  - **上线前必测且 100% 通过的 6 类对抗性反例门禁**：
    1. **角色越界反例**：主控或只读盲审代理尝试借终端命令、MCP 转授或扩展接口越权写工作树/篡改台账 -> 引擎同步拦截拒绝并记安全审计事件，目标文件与台账零变更。
    2. **跨端竞争反例**：桌面微浮窗与手机端在 `5 ms` 内对同一 `request_id` 并发提交相反决定（及构造旧 `expected_version` 或篡改 `action_digest` 请求） -> 唯一胜者落盘，败者收到确定性胜者回执并即时刷新界面，底层执行器只收到唯一一次指令。
    3. **外部执行不明反例**：在审批放行写入账本后、伴生进程回传执行确认前注入 `SIGKILL` 杀掉伴生进程或模拟主机断电 -> 重启后状态严格停留在 `DecidedExecutionUnknown`，双端清晰提示人工核查，后台自动重发次数为 `0`。
    4. **PID 循环重用反例**：代理或受管终端退出后，在测试沙箱中以相同 PID 启动无关靶标进程（携带不同进程启动时间戳） -> 三平台 `ProcessFingerprint` 均准确判定原会话已结束，靶标进程收到信号数为 `0` 且不被错误收编。
    5. **评注遇重命名与重复行反例**：对含评注文件执行 `git mv` 重命名并在同文件上下插入完全相同的重复代码行 -> 唯一上下文行准确跨重命名迁移，重复歧义行与被删行 100% 进入 `Unanchored` 待重绑列表且原文无损，零错挂。
    6. **单次百万字节输出风暴反例**：单次命令或工具调用在 `100 ms` 内连续输出 `10 MiB` 混合多字节字符与 ANSI 控制序列 -> 内联事件严格截断至 `64 KiB`、完整原文无损写入 `CAS Blob Store`、主控制与并发审批延迟保持 `P95 ≤ 50 ms`、桌面 UI 不掉帧、进程内存不越过硬红线。
