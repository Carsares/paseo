# Paseo 全界面重构总方案：飞书式一体话题卡、三层列表漏斗、跨端已读水线与待办截止通知闭环

本文档整合全套重构诉求，彻底重塑 Paseo 在高并发多智能体协作下的**主控对话界面、侧边消息与会话导航列表、多级已读与一键已读机制、以及支持截止时间跨端通知的待办任务清单（Checklist）**，并配套 **12 张 2× 高清全场景 UI 原型图与状态扭转图谱**，供开发前逐面板、逐状态核实拍板。

---

## 1. 顶层重构设计总纲（四大核心架构定标）

1. **主控对话重绘为「飞书式一体话题卡（`TopicCard`）」——消灭问答分裂与伪装气泡**：
   - 废除传统单聊「右上角飘一个提问气泡、下方掉出多条回复与复读气泡、中间夹杂子 Agent 冒充右侧用户气泡」的分裂式时间轴。
   - **一问即一卡**：你每提出一个问题，立即生成一张闭合的话题卡；**卡片第 1 行永远固定展示你的问题原话（主帖 Root Post）**，后续所有子 Agent 的结论建议、主控汇总、关联待办回执条以及你在该话题下的继续追问，**全部通过左侧纵向导轨串联在同一张卡片内部展开**。
   - 撤除输入框上方打断式的全局 `PendingSubagentInboxBar`「立即汇总」横条，改为话题卡内静默归集与 30 秒空闲上限自动合成。
2. **「知晓态未读」与「契约态待办」双轨硬解耦——敢点一键已读、绝不漏关键事项**：
   - **知晓轨（Read / Unread）**：回答「这条新回复我看过没有」。水线下沉到单张话题卡与跟帖行（`readUpToSeq`），由服务端持久化并跨桌面/手机同步；视口聚焦停留满 `1.5 秒` 自动标已读，支持手动「标为未读」。
   - **契约轨（Action / Todo）**：回答「这件事办完/拍板没有」。涵盖待授权工具权限（`Permission`）、AI 提交的待验收/待决策项（`DurableItem`）、以及人工创建的待办任务清单（`Todo`）。
   - **一键已读铁律**：点击任何位置的 **`[✓✓ 一键标记为已读]`**，**仅清空知晓轨的普通新回复红点、绿条与未读分割线**，**严禁清除契约轨中的待授权、待验收与未完成待办项**。
3. **待办任务清单（Checklist）与服务端截止时间通知闭环**：
   - 在现有服务端持久化 `DurableItemStore` 基础上统一扩展人工待办（支持子检查项 `checklist`、截止时间 `dueAt`、提前提醒 `remindBeforeMinutes` 与源话题双向链接 `sourceRef`）。
   - 支持**「从任意话题卡或子 Agent 建议行一键转为待办」**与**「在待办面板连敲回车快速建清单」**两种录入方式，并在原话题卡底部挂载实时双向同步的待办勾选条。
   - 由**服务端最小堆定时器（`TodoDeadlineScheduler`）**统一驱动到期检测（彻底避免网页休眠或手机切后台漏报），到期同步推送手机锁屏通知（APNs / FCM）、桌面原生通知与应用内珊瑚红逾期置顶，支持通知内一键「标记完成」或「顺延 1 小时」，点击直达源话题卡。
4. **会话与消息列表重整为「三层正交漏斗」——消除多处重复刷屏**：
   - **第一层 · 全局最左导航栏（跨工作区总控）**：置顶区固定拆为办完才消的 **`待我处理 / 待办 (N)`** 与看过即消的 **`未读动态 (M) [✓✓]`**；下方专题会话列表用「实心强调数字标（有未决待办）」与「柔和圆点（有新回复未读）」双信号区分轻重。
   - **第二层 · 专题内侧栏（重构原团队面板为三页签）**：废除原 `DirectoryMessagesView` 重复堆砌散装原始汇报的做法，重构为 **`未读动态 | 待办清单 | 团队成员`** 三页签——点未读项直接把中央画布平滑滚到对应话题卡的新回复分割线，点待办直接勾选或改期，点成员一键右侧分屏深聊。
   - **第三层 · 中央主控画布（讨论与执行现场）**：顶栏提供 `[任务话题流 | 完整时间线]`、`[仅看未读]` 过滤开关、`[✓✓ 全部已读]` 与 `[+ 添加待办]`；每张飞书话题卡内聚完成「阅读新回复 → 一键转待办 → 原地跟帖或右侧分屏深聊 → 验收闭环」。

- **证据口径声明**：文中对仓库既有模块（[view.tsx](../../packages/app/src/agent-stream/view.tsx)、[use-agent-attention-clear.ts](../../packages/app/src/hooks/use-agent-attention-clear.ts)、[topic-inbox-read-store.ts](../../packages/app/src/stores/topic-inbox-read-store.ts)、[messages-view.tsx](../../packages/app/src/subagents/team-directory/messages-view.tsx)、[durable-items/store.ts](../../packages/server/src/server/durable-items/store.ts)、[websocket-server.ts](../../packages/server/src/server/websocket-server.ts)）的分析为**静态确认**；全套重构界面与协议状态机为**待你确认的工程设计基准**，尚未修改业务代码。

---

## 2. 桌面端全界面与各面板 UI 原型图谱（图 01–07）

### 2.1 图 01：重构后桌面五区面板总览（标准并发工作态）

[![图 01：重构后桌面五区面板总览——全局左栏双轨状态、专题顶栏、三页签侧栏、飞书式一体话题卡与右侧副窗](main-control-chat-redesign-assets/01-app-shell-five-zones-overview.png)](main-control-chat-redesign-assets/01-app-shell-five-zones-overview.png)

- **核实要点**：一眼看清重构后 App 五个面板分区的空间比例与协作关系——最左栏「待办 vs 未读」分轨、左内栏「未读动态 / 待办清单 / 团队成员」三页签导航、中央「首行提问 + 同卡跟帖 + 卡底待办条与回复栏」一体话题卡、右侧代码差异副窗。

### 2.2 图 02：飞书式一体话题卡全状态图谱（6 种核心生命周期样式）

[![图 02：单张飞书式一体话题卡的 6 种生命周期状态样式全集](main-control-chat-redesign-assets/02-topic-card-all-lifecycle-states.png)](main-control-chat-redesign-assets/02-topic-card-all-lifecycle-states.png)

- **核实要点**：完整覆盖单张话题卡从 **① 刚提问派单启动** → **② 多负责人并发与 30 秒静默归集** → **③ 新回复未读与分界线** → **④ 阻塞待人工授权/澄清** → **⑤ 执行异常原地重试** → **⑥ 已验收与关联待办闭环** 的全部 6 种视觉形态。

### 2.3 图 03：专题内侧栏重构三页签详图（`未读动态` | `待办清单` | `团队成员`）

[![图 03：专题内侧栏切换「未读动态、待办清单、团队成员」三个页签时的完整界面细节](main-control-chat-redesign-assets/03-side-panel-three-tabs-detail.png)](main-control-chat-redesign-assets/03-side-panel-three-tabs-detail.png)

- **核实要点**：
  - **`未读动态` 页签**：只做话题级未读定位目录（点击滚至中央对应卡片新回复处），附单条标已读、一键全标已读与读完空态。
  - **`待办清单` 页签**：顶部连敲回车快速建待办，按「已逾期（珊瑚红置顶）→ 今日截止与待验收 → 已完成折叠」分组，支持子检查项进度与一键回源话题。
  - **`团队成员` 页签**：管理主控、常驻专员（可用 / 静默未唤醒）与活跃任务子会话树，提供一键右侧分屏与已收尾临时成员清理。

### 2.4 图 04：已读水线与「一键标记已读」前后联动图（防误清保护契约）

[![图 04：点击「一键标记为已读」前后的全局左栏与主画布联动对比及单卡「标为未读」菜单](main-control-chat-redesign-assets/04-global-sidebar-unread-and-mark-all-read.png)](main-control-chat-redesign-assets/04-global-sidebar-unread-and-mark-all-read.png)

- **核实要点**：左屏对比右屏直观验证——点击 `[✓✓ 全部已读]` 后，左栏「未读动态」组、专题行柔和未读绿点、卡内未读亮条与新回复分割线全部清空；而**左栏「待我处理 / 待办 (3)」、专题行实心待办数字标、卡内待验收与未完待办条 100% 受保护保留**；右上角 `···` 菜单支持随时手动 `[标为未读]`。

### 2.5 图 05：消息转待办清单、截止时间设置与跨端到期通知全场景图

[![图 05：从话题建议一键转为待办浮层、卡底待办条三态演进、桌面到期系统通知与一键委派主控跟进](main-control-chat-redesign-assets/05-todo-creation-and-deadline-notification.png)](main-control-chat-redesign-assets/05-todo-creation-and-deadline-notification.png)

- **核实要点**：完整呈现 ① 子 Agent 建议行弹出「转为待办 + 子检查项 + 快捷截止时间与提前提醒」表单、② 原话题卡底部待办条在「倒计时 → 已逾期告警 → 已完成」三态变化、③ 桌面右上角原生到期通知快捷操作（标记完成 / 顺延 1 小时 / 打开源话题）、④ 待办一键 `[🤖 交由主控跟进]`。

### 2.6 图 06：双模式后续交互全视图（卡底原地多轮追问 vs 右侧一键分屏深聊 + 完整时间线切换）

[![图 06：模式一话题卡底多轮跟帖展开、模式二三大入口右侧分屏深聊及切换完整时间线审计模式](main-control-chat-redesign-assets/06-dual-mode-followup-and-split-deep-chat.png)](main-control-chat-redesign-assets/06-dual-mode-followup-and-split-deep-chat.png)

- **核实要点**：左半屏展示卡底第 2 轮追问与负责人新回答如何继续长在同一张话题卡内（底层直连负责人会话）；右半屏展示三大入口并排打开负责人独立深聊窗及顶栏 `[完整时间线]` 审计模式兜底视图。

### 2.7 图 07：三大关键边界界面态（新建专题静默空态、`仅看未读` 过滤态、全部清零平静态）

[![图 07：新建专题零模型唤醒静默就绪空态、开启顶栏「仅看未读」筛选态与全部清零 Inbox Zero 平静态](main-control-chat-redesign-assets/07-empty-quiet-and-filter-states.png)](main-control-chat-redesign-assets/07-empty-quiet-and-filter-states.png)

- **核实要点**：补齐日常高频边界态——新专题未提问时零 Token 静默就绪（可先列待办清单）、几十个历史话题下开启 `[仅看未读]` 一秒聚焦待看卡片、以及收工后全清零的克制留白态。

---

## 3. 移动端与紧凑屏全界面 UI 图谱（图 08–09 · 共 8 个手机界面态）

### 3.1 图 08：手机端全局抽屉、话题流已读、三页签底部抽屉与锁屏到期推送

[![图 08：手机紧凑端左滑全局抽屉、话题流新回复线、三页签底部抽屉与半屏转待办及 iOS 锁屏到期推送](main-control-chat-redesign-assets/08-mobile-navigation-unread-and-todo-sheets.png)](main-control-chat-redesign-assets/08-mobile-navigation-unread-and-todo-sheets.png)

### 3.2 图 09：手机端卡底原地跟帖、展开排查步骤与进出负责人深聊全闭环

[![图 09：手机端原地挂载话题胶囊追问、卡内零唤醒展开步骤与重试、全屏进入负责人会话及返回恢复原滚动位置](main-control-chat-redesign-assets/09-mobile-topic-reply-expand-and-specialist-flow.png)](main-control-chat-redesign-assets/09-mobile-topic-reply-expand-and-specialist-flow.png)

---

## 4. 核心工程状态机与跨端扭转图谱（图 10–12）

### 4.1 图 10：状态扭转图 ① —— 单张「飞书式一体话题卡」全生命周期状态机

[![图 10：飞书式一体话题卡从立项、派单、30秒静默归集、阻塞/异常支路、未读/已读验收至同卡追问重激活的完整状态扭转图](main-control-chat-redesign-assets/10-state-machine-topic-card-lifecycle.png)](main-control-chat-redesign-assets/10-state-machine-topic-card-lifecycle.png)

### 4.2 图 11：状态扭转图 ② —— 四级「未读 / 已读 / 一键已读」跨端水线同步与防误清隔离

[![图 11：跟帖行、话题卡、专题会话、全局未读组四级水线同步机制与一键已读对契约层待办/审批的硬隔离状态图](main-control-chat-redesign-assets/11-state-machine-unread-watermark-sync.png)](main-control-chat-redesign-assets/11-state-machine-unread-watermark-sync.png)

### 4.3 图 12：状态扭转图 ③ —— 待办任务清单生命周期、服务端到期定时器与跨端通知闭环

[![图 12：待办清单三源创建、服务端最小堆到期调度、提前提醒、逾期置顶推送及顺延/委派AI/勾选完成三栏原子扣减状态图](main-control-chat-redesign-assets/12-state-machine-todo-and-deadline-notification.png)](main-control-chat-redesign-assets/12-state-machine-todo-and-deadline-notification.png)

---

## 5. 跨包协议、存储与前端改造实施拆分表

整套重构按职责正交拆分为 **3 个顺序衔接的实施批次（Wave 1 → Wave 2 → Wave 3）**，每批均可独立通过类型检查、定向测试与真机验收：

| 实施批次                                                                       | 核心交付内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 涉及核心代码路径                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wave 1：飞书式一体话题卡重绘 + 三大入口右侧分屏跳转 + 移除全局立即汇总横条** | 1. 新增话题聚合投影与 `<TopicThreadCard>`（首行固定原问题，子 Agent 建议与主控汇总同卡导轨展开，彻底剥离右侧伪装用户气泡与二次复读）；<br>2. 顶栏支持 `[任务话题流 \| 完整时间线]` 切换，隐藏底部全局 `PendingSubagentInboxBar` 横条，改为卡内静默归集与 30 秒自动合成；<br>3. 打通卡头/跟帖行、任务账本、团队成员三大入口一键右侧分屏 `openBeside`（手机端推栈 + 顶栏返回原话题）；<br>4. 卡底内联追问按 `taskBinding` 直连绑定的一级负责人独立上下文，回答继续追加在原卡内。 | `packages/app/src/agent-stream/topic-card/`（新增）<br>`packages/app/src/agent-stream/presentation.ts`<br>`packages/app/src/agent-stream/view.tsx`<br>`packages/app/src/panels/agent-panel.tsx`<br>`packages/app/src/panels/agent-panel-inbox.tsx`<br>`packages/app/src/workspace-tabs/open-beside.ts`<br>`packages/server/src/server/agent/hierarchy-policy.ts` |
| **Wave 2：服务端跨端已读水线同步 + 一键已读防误清 + 三页签侧栏重构**           | 1. 服务端新增按工作区/话题持久化的已读水线 `readUpToSeq` 与 `topic.read.mark.request` / `topic.read.mark_all.request` RPC，取代纯单端 `AsyncStorage` 并修复进页即全清整会话未读的缺陷；<br>2. 卡内渲染「以下为新回复」分割线、未读亮条、`1.5 秒` 聚焦视口自动标已读、菜单手动「标为未读」及顶栏 `[仅看未读]` 筛选；<br>3. 重构专题内侧栏为 `未读动态 \| 待办清单 \| 团队成员` 三页签，全局左栏严格分轨展示「待我处理/待办」与「未读动态（带一键已读）」。                      | `packages/protocol/src/messages.ts`<br>`packages/server/src/server/topic-read-state/`（新增）<br>`packages/app/src/hooks/use-agent-attention-clear.ts`<br>`packages/app/src/stores/topic-inbox-read-store.ts`<br>`packages/app/src/subagents/team-directory/`<br>`packages/app/src/components/sidebar/`                                                          |
| **Wave 3：待办任务清单（Checklist）+ 消息一键转待办 + 服务端截止时间跨端推送** | 1. 扩展 `DurableItemStore` 与协议支持 `kind: "todo"`（含 `checklist` 子项、`dueAt`、`remindBeforeMinutes`、`snoozedUntil`、`sourceRef` 话题回跳定位）；<br>2. 实现话题卡/子 Agent 建议行 `[⏰ 转为待办]` 浮层、待办页签连敲新建清单、以及原话题卡底部双向同步勾选条；<br>3. 服务端新增 `TodoDeadlineScheduler` 最小堆持久到期调度器，联动 `pushNotificationSender`（手机推送）与桌面系统通知，支持到期逾期置顶、顺延改期、一键标记完成及 `[🤖 交由主控跟进]`。                 | `packages/protocol/src/messages.ts`<br>`packages/server/src/server/durable-items/`<br>`packages/server/src/server/schedule/todo-deadline-scheduler.ts`（新增）<br>`packages/server/src/server/websocket-server.ts`<br>`packages/app/src/durable-items/`<br>`packages/app/src/notification-open/`                                                                 |

---

## 6. 核实确认清单（确认后即可进入代码开发）

请结合上方 **12 张全场景界面与状态扭转图**核对以下四项是否全部符合预期：

1. **五区面板与三页签布局（图 01、03、08）**：全局左栏分设「待我处理/待办」与「未读动态」，专题内侧栏重构为「未读动态 | 待办清单 | 团队成员」，中央为飞书式一体话题卡流——各面板职责与样式是否满意？
2. **话题卡全状态与双模式跟进（图 02、06、09、10）**：单张卡 6 种状态（派单、静默归集、新回复线、阻塞确认、异常重试、闭环归档）以及「卡底原地跟帖 + 右侧一键分屏深聊」的跳转与返回体验是否到位？
3. **已读水线与一键已读防误清（图 04、11）**：`1.5 秒` 视口自动已读、支持手动标回未读、点击「一键已读」清空普通消息红点但强制保留待授权/待验收/未完待办——状态扭转规则是否准确？
4. **待办清单与截止时间通知（图 05、12）**：支持从话题/建议行一键转待办（带子检查项与源话题双向回跳）、面板连敲建清单、服务端持久定时触发手机+桌面到期通知（支持顺延、完成、委派主控）——是否覆盖了你的待办诉求？
