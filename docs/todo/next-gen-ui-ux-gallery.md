# 下一代 Paseo UI / UX 设计图总目录

22 张设计图以台账迁移与权限回执为例，覆盖 Rust 引擎、桌面研发工作台与移动轻控场。桌面使用 Tauri 2 和 Web React，移动端使用 SwiftUI 或 Jetpack Compose，跨端共享协议、事件与审批回执。

## 离线单页 HTML 图集

[打开唯一离线图集](./next-gen-ui-ux-gallery.html)

图集内嵌 22 张 WebP 图片、CSS 和 JavaScript，可完全离线打开。HTML 为 1,618,165 字节。Paseo 注入内容安全策略并经 `encodeURIComponent` 后，完整 `data:` URL 为 1,749,896 字符，距 1,750,000 字符上限还剩 104 字符。

章节快捷跳转分为核心 6 图（01–06）、引导与编排（07–10）、桌面工具链（11–14）、设置与异常态（15–18）、移动端全流程（19–22）。

## 配套文档

- [下一代 Paseo Rust 架构蓝图](./next-gen-rust-architecture-blueprint.md)
- [下一代 Paseo Rust 并行工程改造与排期](./next-gen-rust-parallel-execution-plan.md)
- [Paseo 视觉规范](../design.md)

## 分册 1 · 核心工作台与跨端协同（01–06）

### 01 · 桌面主控时间线

两行共 72 像素的顶栏固定常驻主控首标签，时间线折叠成功调用，展开命令后才订阅输出。草稿、暂存盒、可编辑的待发送队列与引擎已接纳的指令各有入口，右侧抽屉供验证者核对差异和行级评注。

[打开高清 PNG · 1440 × 900 · 236,409 字节](./next-gen-ui-ux-assets/01-desktop-workbench-timeline.png)

![桌面主控时间线](./next-gen-ui-ux-assets/01-desktop-workbench-timeline.png)

### 02 · 桌面话题总览与工程接力

常驻主控可原地切换到两行话题总览，只有需要人处理的事项高亮。右侧提供原地续写、分叉和只读观察，Git 异常先填入可审查草稿，等用户发送后再处理。

[打开高清 PNG · 1440 × 900 · 261,201 字节](./next-gen-ui-ux-assets/02-desktop-overview-handoff-git.png)

![桌面话题总览与工程接力](./next-gen-ui-ux-assets/02-desktop-overview-handoff-git.png)

### 03 · macOS 菜单栏微审批

原生审批浮窗贴着前台编辑器打开，保留编辑器焦点，可单次允许或拒绝并附言。完成通知在悬停时暂停倒计时，录屏或锁屏只显示工作区别名和待批数量。

[打开高清 PNG · 1440 × 900 · 152,916 字节](./next-gen-ui-ux-assets/03-desktop-menubar-micro-approval.png)

![macOS 菜单栏微审批](./next-gen-ui-ux-assets/03-desktop-menubar-micro-approval.png)

### 04 · 移动轻控场

三台示意设备串起单手控场首页、iOS 锁屏通知直达和离线快照，可查证据、向主控发话和在线签核。跨端共享同一份审批回执，离线期间只读工单并保存草稿。

[打开高清 PNG · 1440 × 900 · 209,122 字节](./next-gen-ui-ux-assets/04-mobile-light-companion.png)

![移动轻控场](./next-gen-ui-ux-assets/04-mobile-light-companion.png)

### 05 · 端到端跨端流转

Rust 引擎在同一事务内写入任务、输入快照和派发标识，两位审查者独立读取同一冻结补丁。引擎按工单版本只接纳一次有效签名，外部执行未经确认即冻结等待核查，重连按事件游标增量补齐。

[打开高清 PNG · 1440 × 900 · 207,412 字节](./next-gen-ui-ux-assets/05-ux-end-to-end-flow.png)

![端到端跨端流转](./next-gen-ui-ux-assets/05-ux-end-to-end-flow.png)

### 06 · 新旧架构与体验对照

旧版同构工作台与桌面、手机独立设计并排对照，桌面减去冗余顶栏和常规完成绿点，移动端裁掉七类重面板。包体、内存与能耗按图中所示区分为参考值、待测基线与设计目标。

[打开高清 PNG · 1440 × 900 · 185,820 字节](./next-gen-ui-ux-assets/06-before-after-architecture-ux.png)

![新旧架构与体验对照](./next-gen-ui-ux-assets/06-before-after-architecture-ux.png)

## 分册 2 · 引导配对、工作树与编排（07–10）

### 07 · 首次引导、主机连接与凭证撤销

本机通过受保护的套接字直连，远端在局域网直连与 Noise NK 加密中继之间择优，连接失败单独标明原因。新设备凭限时一次性邀请扫码或输入配对码，撤销仅影响对应设备凭证，用户的授权身份继续有效。

[打开高清 PNG · 1440 × 900 · 154,735 字节](./next-gen-ui-ux-assets/07-desktop-onboarding-pairing.png)

![首次引导、主机连接与凭证撤销](./next-gen-ui-ux-assets/07-desktop-onboarding-pairing.png)

### 08 · 新建工作区与多仓工作树

向导可为不同仓库新建或复用工作树，设置主控预设、模型与初始化进度，同题多模型并行时各用独立工作树。启用 `waitForSetup` 后，初始化成功才投递首条指令，外部深链接只预填草稿。

[打开高清 PNG · 1440 × 900 · 140,910 字节](./next-gen-ui-ux-assets/08-desktop-new-workspace-worktree.png)

![新建工作区与多仓工作树](./next-gen-ui-ux-assets/08-desktop-new-workspace-worktree.png)

### 09 · 实施轨、隔离盲审与独立仲裁

两条实施轨在独立工作树写入互斥范围，冻结后把交付汇入同一审查快照。两位盲审者分别只读审查，报告封存后才交给独立仲裁者，达到两轮上限仍有异议时保留原报告并转人工裁决。

[打开高清 PNG · 1440 × 900 · 133,394 字节](./next-gen-ui-ux-assets/09-desktop-blind-review-arbiter.png)

![实施轨、隔离盲审与独立仲裁](./next-gen-ui-ux-assets/09-desktop-blind-review-arbiter.png)

### 10 · 全局命令中心与四区键盘焦点

全局搜索覆盖工作区、任务、会话和命令，弹出期间冻结六个置顶项的顺序，结果更新时保留选中项。`F6` 与 `Shift+F6` 在四区循环并记住上次焦点，`Mod+Shift+T` 恢复误关的视图标签，已归档会话保持归档。

[打开高清 PNG · 1440 × 900 · 143,540 字节](./next-gen-ui-ux-assets/10-desktop-command-center-shortcuts.png)

![全局命令中心与四区键盘焦点](./next-gen-ui-ux-assets/10-desktop-command-center-shortcuts.png)

## 分册 3 · 桌面开发工具链与运维诊断（11–14）

### 11 · 文件与终端

左栏把按需加载的文件树、仓内搜索和会话附件放在一起，中栏提供只读代码预览。独立 Rust 终端进程分别限制观察和应用队列积压，支持退出后恢复，切回聊天时保留尚在运行的分屏。

[打开高清 PNG · 1440 × 900 · 274,063 字节](./next-gen-ui-ux-assets/11-desktop-terminal-and-files.png)

![文件与终端](./next-gen-ui-ux-assets/11-desktop-terminal-and-files.png)

### 12 · Git、合并请求与服务预览

Git 暂存台支持按差异块暂存，清理工作树前先核查未提交、未推送及未合并改动。随附的 Forge 扩展展示远端检查并把失败日志转为待确认的修复草稿，当前工作树的本地服务可在内置浏览器中预览、选取元素和切换人工接管。

[打开高清 PNG · 1440 × 900 · 249,625 字节](./next-gen-ui-ux-assets/12-desktop-git-pr-service-proxy.png)

![Git、合并请求与服务预览](./next-gen-ui-ux-assets/12-desktop-git-pr-service-proxy.png)

### 13 · 外部会话巡检与轮次检查点

外部进程默认只读，工作区所有者确认独占写入权后，引擎仍须复核进程指纹和工作目录才可收编。回滚预览逐项列出要恢复的文件，只处理当前任务独占的工作树，共享改动保留待人工合并。

[打开高清 PNG · 1440 × 900 · 236,959 字节](./next-gen-ui-ux-assets/13-desktop-orphan-inspection-checkpoints.png)

![外部会话巡检与轮次检查点](./next-gen-ui-ux-assets/13-desktop-orphan-inspection-checkpoints.png)

### 14 · 自动化、配额与主机诊断

日程、心跳、任务依赖和配额重置都显示触发条件与执行预算，等待任务必须绑定可核验的唤醒来源。配额预测按近期样本估算，样本不足显示未知，同页可查进程内存、预览并导出脱敏诊断包及检查更新。

[打开高清 PNG · 1440 × 900 · 257,725 字节](./next-gen-ui-ux-assets/14-desktop-schedules-quota-diagnostics.png)

![自动化、配额与主机诊断](./next-gen-ui-ux-assets/14-desktop-schedules-quota-diagnostics.png)

## 分册 4 · 设置、权限迁移与异常恢复（15–18）

### 15 · 常规、显示降噪与代理预设

集中设置完成通知停留时长、录屏隐私、消息可见性和单向听写，并给主控、实施与只读盲审配置角色预设。六类代理的续写、引导、终端互转与审批能力由已安装的适配器报告，适配器审批仍受引擎的单次签核约束。

[打开高清 PNG · 1440 × 900 · 172,969 字节](./next-gen-ui-ux-assets/15-settings-general-providers-presets.png)

![常规、显示降噪与代理预设](./next-gen-ui-ux-assets/15-settings-general-providers-presets.png)

### 16 · 主控自动推进与安全中心

紧急刹车独立于自动推进开关，立即停止新派发，已发出的外部动作仍须核查结果，盲审最多两轮，触及高危红线须对每次动作单独签核。九项权限可限定资源和期限，有效授权取调用者、连接与代理角色的交集，跨主机路由不会扩大授权。

[打开高清 PNG · 1440 × 900 · 203,169 字节](./next-gen-ui-ux-assets/16-settings-autopilot-security-permissions.png)

![主控自动推进与安全中心](./next-gen-ui-ux-assets/16-settings-autopilot-security-permissions.png)

### 17 · 扩展沙箱、Hub 桥接与单向迁移

扩展逐项列出允许访问的域名、工作区路径与调用接口，Hub 桥接须显式连接，第三方扩展在系统沙箱不可用时只能转换协议数据。旧版离线导出先只读预览项目、工作区及历史摘要，经确认才单向写入新账本，旧版实时会话留在旧版。

[打开高清 PNG · 1440 × 900 · 169,255 字节](./next-gen-ui-ux-assets/17-settings-extensions-hub-migration.png)

![扩展沙箱、Hub 桥接与单向迁移](./next-gen-ui-ux-assets/17-settings-extensions-hub-migration.png)

### 18 · 桌面空状态、异常与恢复

六张状态卡覆盖工作区为空、断线追平、外部执行结果未知、事件未关联、额度用尽和附件待上传。引擎按游标恢复当前话题，执行结果未知时等待人工核查，未关联事件保留待核对，附件未写入主机时保留草稿并暂缓发送。

[打开高清 PNG · 1440 × 900 · 171,419 字节](./next-gen-ui-ux-assets/18-desktop-states-errors-empty-recovery.png)

![桌面空状态、异常与恢复](./next-gen-ui-ux-assets/18-desktop-states-errors-empty-recovery.png)

## 分册 5 · 移动端二级页面与弱网审批（19–22）

### 19 · 工作区切换、话题列表与长按操作

切换抽屉列出各主机直连、中继或离线状态及各工作区待办数，话题列表只突出待处理项，进行中和已完成按需展开。原生长按操作单可查看子会话摘要、暂停自动推进、暂缓提醒或归档话题。

[打开高清 PNG · 1440 × 900 · 174,498 字节](./next-gen-ui-ux-assets/19-mobile-workspace-switcher-and-topics.png)

![工作区切换、话题列表与长按操作](./next-gen-ui-ux-assets/19-mobile-workspace-switcher-and-topics.png)

### 20 · 话题详情、冻结补丁与行级评注

话题详情先展示主控结论、测试证据和命令摘要，再进入冻结补丁的单栏只读差异。行级评注只在目标唯一匹配时自动更新行号，原行丢失则保留待重定位，验证者可核对后标为已解决或将未解决项批量发回主控。

[打开高清 PNG · 1440 × 900 · 211,559 字节](./next-gen-ui-ux-assets/20-mobile-topic-detail-diff-review.png)

![话题详情、冻结补丁与行级评注](./next-gen-ui-ux-assets/20-mobile-topic-detail-diff-review.png)

### 21 · 单次签核、单向听写与终端尾部

高危审批先核对动作范围，再用 Face ID 二次验证，签名绑定本次请求、参数和版本。听写生成可编辑草稿，可确认发送、加入队列或暂存，单任务终端只提供只读尾部，暂停或终止走独立的任务控制。

[打开高清 PNG · 1440 × 900 · 190,386 字节](./next-gen-ui-ux-assets/21-mobile-approval-voice-and-terminal-peek.png)

![单次签核、单向听写与终端尾部](./next-gen-ui-ux-assets/21-mobile-approval-voice-and-terminal-peek.png)

### 22 · 移动设置、Android 扫码与弱网恢复

设置页区分设备凭证、锁屏隐私、实时通知资格与听写引擎，Android 扫码后须核对主机指纹才可配对。切网重连期间只展示最近确认的快照并保留本地草稿，恢复连接并刷新状态后才开放审批。

[打开高清 PNG · 1440 × 900 · 182,610 字节](./next-gen-ui-ux-assets/22-mobile-settings-pairing-and-empty-states.png)

![移动设置、Android 扫码与弱网恢复](./next-gen-ui-ux-assets/22-mobile-settings-pairing-and-empty-states.png)

## 验收记录

- 全套 22 图已完成像素级风格对齐。源 PNG 均为 1440 × 900、8 位 RGB，合计 4,319,696 字节。
- 桌面图按场景抽查顶栏、侧栏和分隔线。图 03 保留 macOS 系统菜单栏，图 10 保留命令面板遮罩。
- 移动图 04、19–22 的外底均为 `#141716`，五图的三处设备框采样均为 `#666B69`。
- HTML 使用 `cwebp -q 66 -m 6 -sharp_yuv` 编码，内嵌图片维持原始分辨率。
- 无头 Chromium 在 1440、390、320 像素视口下分别测试本地直开和 Paseo 网页预览沙箱。6/6 组均解码 22/22 张图，页面报错、外部网络请求和横向溢出均为 0。
- 5 个章节跳转和 22 个目录跳转均通过。原尺寸灯箱、前后翻页、方向键、Esc 关闭和焦点恢复均通过，截图抽查中文清晰度通过。
