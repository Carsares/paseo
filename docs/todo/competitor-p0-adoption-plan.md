# Paseo 竞品 P0 改造方案

## 裁决与排期

Wave 1 可以同时开四轨：粘贴与排队编辑、按结果折叠消息、工作树评注、Git 异常接力。它们只改客户端，各有独立文件范围。随后补键盘焦点环和上下文引用，并用真实宿主验证已有的工作树复制行为。命令输出、提问附件、初始化等待和会话交接按各自协议切片，在 `blockerCategory` 收口后分别交付。

这份方案以工作过程中少打断、失败仍能处理、跨设备保持操作语义为取舍标准。桌面工作区顶栏最多两行共 72 px，手机常态一行。操作放在现有输入区、聊天显示菜单、评注面板、Git 面板或标签菜单。视觉采用 Paseo 自有组件和布局。

## 基线与复核范围

| 仓库         | 本地目录                                       | 固定提交                                   |
| ------------ | ---------------------------------------------- | ------------------------------------------ |
| Paseo `main` | `/Users/acelance/GolandProjects/myTools/paseo` | `ea574b1b587d8eaf4925d10a335ac34cc947cf18` |
| T3 Code      | `/tmp/paseo-ref-t3code`                        | `aedf477afa6ca25aa353ed5465d87151cbf541fc` |
| Orca         | `/tmp/paseo-ref-orca`                          | `6fe9491178468b91e84b74025e0da3cc8cd58004` |

两个参考仓库均已浅克隆并保留。下表的 T3 和 Orca 路径相对于相应克隆目录。两棵源码均带 MIT 许可证，后续实现借鉴行为和边界，沿用 Paseo 的数据结构和设计规范。网页结论按任务书列出的功能主张逐项校正。本地未找到上一轮网页调研原稿，因此没有对原稿逐句复核。下表是静态源码裁决，具体版本与平台行为由后续轨道验证。

## 源码复核裁决

| 功能                        | 裁决                                       | 源码纠偏与借鉴点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Paseo 落点                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T3 大段粘贴                 | 完整纳入 · W1-A                            | `packages/client-runtime/src/textPaste.ts` 的 `pastedTextDisposition` 按 UTF-8 **达到** 32 KiB 转附件，也考虑输入上限，提供强制内联和冲突文件名处理。策略与剪贴板事件分离，别照搬 T3 编辑器或总字符数限制。                                                                                                                                                                                                                                                                                                                 | `composer/pasted-text.web.ts`、`composer/input/input.tsx` 处理文本粘贴，`composer/index.tsx` 已有选中文件上传。先覆盖 Web/Electron，原生保留显式附文件与系统粘贴。                                                                                                                                                                                                                                    |
| T3 草稿暂存箱               | 精简纳入 · W1-A                            | `apps/web/src/promptStashStore.ts` 有独立于队列的多条本地暂存，写盘失败保留草稿，读取最新存储后更新。`apps/web/src/components/chat/useComposerStash.ts` 负责迁移上下文与附件引用。                                                                                                                                                                                                                                                                                                                                          | `composer/burst/model.ts` 与 `tray.tsx` 已承载连发暂存。首期复用这一个托盘，提供明确的「暂存当前文本/恢复」，按现有草稿归属隔离，最多先做一个手动槽。带附件的草稿保留在原位，暂不承诺跨设备或多槽。                                                                                                                                                                                                   |
| T3 反转排队/插队            | 已有跳过核心重做 · W1-A 补回归             | `packages/shared/src/keybindings.ts` 分开普通发送、反转和向运行轮次追加队列消息。`docs/user/composer.md` 也区分默认发送键已是 Mod+Enter 的情形。T3 的 steer 依赖提供商，Paseo 的抢先发送沿用自己的中断/追加语义。                                                                                                                                                                                                                                                                                                           | `composer/input/state.ts` 的 `resolveAlternateSendAction` 与原生长按已存在。`resolveMessageInputEnterAction` 还有自定义发送键和 Burst 优先级。验收锁住这些语义，不把 Mod+Enter 全局改绑。                                                                                                                                                                                                             |
| T3 拉回最近排队消息         | 精简纳入 · W1-A                            | `apps/web/src/components/chat/useQueuedRunEdit.ts` 与 `packages/client-runtime/src/queuedRunEdit.ts` 协调队列编辑，`packages/shared/src/keybindings.ts` 将 Alt/Option+Up 限于输入焦点。晚到结果不能夺走已切换的焦点。                                                                                                                                                                                                                                                                                                       | `composer/actions.ts` 有 `editQueuedComposerMessage`，`composer/index.tsx` 有明确的队列所有者和编辑入口，`composer/recall.ts` 管已发送历史。短键只走已有队列编辑，保持附件，避免覆盖编辑中的草稿。                                                                                                                                                                                                    |
| T3 @模型 / @会话            | 精简纳入 · W2-B                            | `packages/client-runtime/src/composerModelMentions.ts` 将模型提及序列化成 `model:instance/slug`，不会因字符相似而抢文件候选。`packages/client-runtime/src/composerThreadItems.ts`、`packages/shared/src/composerContextReferences.ts` 处理会话身份。引用与切换当前模型是两个动作。                                                                                                                                                                                                                                          | `composer/index.tsx` 已有引用、选择器和跨提供商显式移交。先做当前主机内的可见会话与模型引用，显式前缀避免挤掉文件。只通过现有草稿/聊天历史附件能力加入上下文，不能在选中时换模型、发送或请求别的主机。                                                                                                                                                                                                |
| T3 Hide successful          | 完整纳入 · W1-B                            | `packages/client-runtime/src/work-log/presentation.ts` 的 `workEntryHiddenByToolCallVisibility` 只隐藏可隐藏且完成成功的条目，也识别伪装成成功状态的失败结果。`apps/web/src/components/chat/MessagesTimeline.logic.ts` 是投影过滤。                                                                                                                                                                                                                                                                                         | `tool-calls/detail-level/projection.ts` 已有分组，`agent-stream/presentation.ts` 与 `view.tsx` 已有历史折叠和搜索。保留运行、失败、停止、未知及待授权；把成功项收成可主动展开的汇总。                                                                                                                                                                                                                 |
| T3 Zen / 搜索               | 精简纳入 · W1-B                            | `apps/web/src/components/chat/MessagesTimeline.logic.ts` 的 `timelineRowEntries` 保留结束回复及必要交互。`apps/web/src/components/chat/MessagesTimeline.tsx` 搜索时将 Zen 暂切到 `hideAll`，再展开命中轮次，并非无条件找得到全部工具输出。                                                                                                                                                                                                                                                                                  | 复用现有聊天显示设置、结论预览与 `agent-stream/chat-find/index.web.tsx`。Zen 保留用户消息、可操作事项和结果，桌面搜索只临时揭示有现成索引的命中项。加载历史、爬取所有命令输出不纳入首期。                                                                                                                                                                                                             |
| T3 命令输出按需订阅         | 精简纳入 · W3-A                            | `apps/server/src/orchestration-v2/CommandOutputHub.ts` 有有界尾部、订阅后快照及增量、消费者落后时替换快照。`apps/web/src/components/chat/CommandOutputPanel.tsx` 按环境能力和打开状态读取。                                                                                                                                                                                                                                                                                                                                 | Codex 适配器已接收 `exec_command_output_delta`，这与 `observeTerminal` 的终端数据不同。先做 Codex 命令详情尾部，保留现有终态工具结果与历史。                                                                                                                                                                                                                                                          |
| T3 Snooze / 限流续跑        | 精简纳入 · W4 先做能力评估                 | `packages/client-runtime/src/state/threadSettled.ts` 与 `apps/server/src/orchestration-v2/ThreadSettlementService.ts` 的普通 Snooze 是通知和列表分流，工作可继续。`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts` 另按提供商的重置时间，用稳定命令 ID 投递限流恢复，不等价于普通闹钟重跑。                                                                                                                                                                                                                   | `docs/agent-lifecycle.md` 有驻留、取消和恢复。`blockerCategory` 也不能充当可安全重跑的执行凭据。首期若推进，仅做提醒/唤醒，不暂停或重发。自动恢复需先拿到可靠重置时间与无重复执行证据。                                                                                                                                                                                                               |
| T3 Settle / 保留分支清理    | 已有跳过基础能力 · 延后插件补独立清理      | `apps/server/src/orchestration-v2/ThreadSettlementService.ts` 的 `runSettleScript` 核对工作树仍存在、线程仍 settled，避开共享 checkout。`packages/contracts/src/t3ProjectFile.ts` 声明 `runOnSettle`。Settle 与 archive 是不同语义。                                                                                                                                                                                                                                                                                        | `packages/protocol/src/paseo-config-schema.ts` 已有 `worktree.setup/teardown` 与超时，`workspace-archive-service.ts` 统一处理归档和 teardown。归档可移除目录。Paseo 的原生工作树删除路径会保留提交引用，恢复逻辑见 `docs/agent-lifecycle.md` 和 `packages/server/src/utils/worktree.ts`。保留目录供继续使用需要单独入口。若需目录仍可工作、会话仍可接收任务且只清缓存，后续加显式、受信任的维护动作。 |
| T3 F6 / 恢复标签            | 精简纳入 · W2-A                            | `packages/shared/src/keybindings.ts` 有 F6、Shift+F6、备用组合与 Mod+Shift+T。`apps/web/src/lib/workspaceFocus.ts` 记录区域内最后元素并跳过隐藏区。`apps/web/src/components/ReopenClosedViewShortcut.tsx` 验证环境及目标，成功才消费记录。                                                                                                                                                                                                                                                                                  | `workspace/focus.tsx` 与 `keyboard/internal/focus-surfaces.ts` 是焦点入口。根代理关闭即归档，终端关闭可杀进程。首期只恢复本次客户端的可重开文件/只读视图与布局关闭的子代理。                                                                                                                                                                                                                          |
| T3 提问附件                 | 精简纳入 · W3-B                            | `apps/web/src/questionAttachments.ts` 将编辑和文件按问题请求隔离，过期清理时归还未发送内容。`apps/web/src/components/ChatView.tsx` 只在相应问题持有输入区时使用附件。                                                                                                                                                                                                                                                                                                                                                       | `components/question-form-card.tsx` 通过权限答复发字符串/选项，`question-card-answer.ts` 连接提供商。首期每个请求最多一个已有工作区文件引用，只在能结构化接收它的适配器上开放。                                                                                                                                                                                                                       |
| T3 私密密钥卡               | 延后插件 · W4                              | `apps/web/src/components/chat/SecretRequestCard.tsx` 显示掩码，`apps/server/src/secrets/SecretRequests.ts` 使用短期或单次读取凭据，持久化流程只记录请求状态。兼容文本投递、平台及外部密钥源是独立工程。                                                                                                                                                                                                                                                                                                                     | 拒绝通用 `agent_permission_response` 或聊天回显承载明文。日后需要凭据权限、投递生命期和审计边界一起设计，受信任插件只是入口，底层能力仍归守护进程。                                                                                                                                                                                                                                                   |
| Orca 聊天 → 终端            | 精简纳入 · W3-D                            | `src/renderer/src/components/native-chat/pane/actions/NativeChatResumeInCliButton.tsx` 从已有聊天获取来源。`src/shared/agent-launch/startup/agent-resume-launch-command.ts` 构造恢复命令，Claude 会替换旧的会话选择参数。`src/shared/agent-session/lifecycle/agent-session-resume.ts` 列的是可恢复终端类型，不能推导双向同能力。                                                                                                                                                                                            | `packages/server/src/server/agent/agent-sdk-types.ts` 的 `AgentPersistenceHandle` 含会话 ID，`agent-manager.ts` 的 `resumeSession` 是 SDK 恢复入口。首期仅 Codex 的已验证宿主/账户、空闲会话，交接成功才切界面。                                                                                                                                                                                      |
| Orca 终端 → 聊天            | 精简纳入 · W4 有条件                       | `src/renderer/src/components/terminal-pane/chat/TerminalPaneResumeInChatButton.tsx`、`src/renderer/src/components/tab-bar/session-actions/cli-chat-resume-run.ts` 发起恢复，`src/renderer/src/components/tab-bar/session-actions/cli-chat-resume-close-terminal.ts` 重验标签和各个终端分屏，避免误杀旁边的任务。                                                                                                                                                                                                            | `docs/terminal-activity.md` 的现有挂钩只上报粗粒度状态，`provider-session-import.ts` 能按提供商导入。首期仅让 Paseo 自己启动且已登记所有权的终端可评估回切。普通终端的最近进程、ANSI 文本和猜测的 session ID 都不足以证明身份。                                                                                                                                                                       |
| Orca 共享目录 / APFS        | 已有跳过复制 · W2-C 验证，显式共享延后插件 | `src/main/git/worktrees/content-paths/worktree-shared-directories.ts` 解析共享目录。`src/main/ipc/worktrees/linked-paths/worktree-symlinks.ts` 区分 share 总是链接、link 优先克隆再链接、copy 需要独立内容。`src/main/ipc/worktrees/linked-paths/worktree-apfs-clone.ts` 同卷探测、排他发布。网页主张将不同模式混为一谈。                                                                                                                                                                                                   | 随仓 `plugins/worktree-include/index.server.ts` 的 `worktree.create.after` 等待 `plugins/worktree-include/server/copy.ts` 完成，后者已经调用 `copyFile(..., COPYFILE_FICLONE)`，不支持时使用普通复制。W2-C 只补行为证据。专门的共享目录插件需要明确告知跨工作树写入。                                                                                                                                 |
| Orca waitForSetup           | 精简纳入 · W3-C                            | `src/main/runtime/rpc/methods/agent-launch/agent-launch-worktree-creation.ts` 等待指定初始化终端完成。`src/shared/agent-launch/startup/setup-agent-startup-policy.ts` 决定何时等待。后台等待区别完成、失败及取消。                                                                                                                                                                                                                                                                                                          | `worktree-session.ts` 建好工作树后异步调度初始化并立即返回，`workspace-setup-runtime.ts` / `workspace-setup-observation.ts` 已管理进度。缺的是首次启动的服务端等待条件，追加可选设置并复用进度。                                                                                                                                                                                                      |
| Orca 跨编辑评注与 Resolve   | 完整纳入本地工作树范围 · W1-C              | `src/shared/file-review/diff-comment-types.ts` 保存范围、路径、差异身份及已发送时间，`src/shared/file-review/diff-comments-format.ts` 为 Markdown 注释输出原文，普通差异注释只输出行号。Chromium 编辑器装饰在 `src/renderer/src/components/diff-comments/useDiffCommentDecorator.tsx`。`src/renderer/src/components/diff-comments/DiffCommentCard.tsx` 的本地操作含删除。虽有 `docs/site/content/docs/review/annotate-ai-diff.mdx` 宣称跨编辑重定位和逐条 Resolve，尚未在此检出找到通用实现，远端合并请求评论是另一个模块。 | `review/state.ts` 只存路径、侧和行号，`review/store.ts` 的 `findTarget` 按差异侧查找，`clearSentReviewDraftComments` 已按发送快照清理。加入同一差异侧的可校验定位和本地 Resolve/恢复，远端评论与本地评注保持独立。                                                                                                                                                                                    |
| Orca 提交报错 / 冲突 / 红灯 | 精简纳入 · W1-D                            | `src/renderer/src/components/right-sidebar/source-control/commit/recovery-notice.tsx` 用工作树和失败类型确定上下文，可预览输入。`src/renderer/src/components/right-sidebar/source-control/listing/conflict-status-cards.tsx` 与 `src/renderer/src/components/right-sidebar/source-control/panel/rebase-operation-row.tsx` 将冲突用作主要下一步。`src/shared/source-control/checks/pr-checks-fix-prompt.ts` 限制日志体积并要求判断是否由当前分支引发。                                                                       | `git/actions-store.ts` 提交错误至少保留消息，额外分类须以实际返回值为准。`git/rebase/conflict-sheet.tsx` 的 `delegate` 已可委派，`git/merge/conflict-editor.tsx` 已核对冲突指纹。新增统一的「交给 Agent 排查」草稿入口，保持手动处理与权限边界。                                                                                                                                                      |
| P1 命令中心                 | 精简纳入 · W4 候选                         | `src/renderer/src/components/worktree-jump/worktree-jump-palette-model.ts` 的 6 是空查询最近标签上限。`src/renderer/src/components/worktree-jump/tasks/use-worktree-jump-palette-task-search.ts` 在防抖后再等 200 ms 才显示加载。未核实前六项在所有查询冻结。                                                                                                                                                                                                                                                               | `command-center/workspace-file-search.ts` 与 `workspace-file-search-model.ts` 可做按结果 ID 保持当前选中项、迟到结果不夺焦点。先验证误触，再决定是否排入下一轮。                                                                                                                                                                                                                                      |
| P1 AI 行归属 / 差异统计     | 延后插件                                   | `docs/site/content/docs/review/attribution.mdx` 声称记录 Agent 工具写入行及人类重写。固定检出中核对了编辑器的 Git blame `src/renderer/src/components/editor/blame/use-monaco-git-blame.ts`，尚未定位到能核实通用 AI/人类写入归属的运行链路。展示、数据采集和差异计数不能互相推出。                                                                                                                                                                                                                                          | Paseo 已有差异统计。没有来源覆盖率与未分类口径之前不按作者拆分，尤其不能把未知改动归给人。                                                                                                                                                                                                                                                                                                            |
| P1 涂鸦 / 安全预填深链      | 延后插件                                   | T3 `apps/web/src/components/chat/ImageAnnotationOverlay.tsx` 把笔画压平为新图。`packages/shared/src/promptLinks.ts`、`apps/web/src/components/promptLinks/ThreadLinkPrompt.tsx` 校验参数，预填后从 URL 清掉内容。预填与用户确认发送分开。                                                                                                                                                                                                                                                                                   | 未来分别放在现有附件预览和对外分享入口。深链不得覆盖现有草稿，预览并确认主机，不能自动启动提供商、访问任意路径或发送。                                                                                                                                                                                                                                                                                |

## 在途改动与实施约束

启动时 `git status --short` 显示以下 15 个跟踪文件已有修改。其中 `docs/todo/` 和 `packages/app/.vitest-attachments/` 另有未跟踪内容，均保留。以下是所有者需要避让的文件清单。

```text
packages/protocol/src/agent-message.ts
packages/protocol/src/messages.ts
packages/protocol/tests/validation/ws-outbound.test.ts
packages/server/src/server/agent/agent-messages/delivery.test.ts
packages/server/src/server/agent/agent-messages/envelope.ts
packages/server/src/server/agent/finish-subscriptions/finish-subscriptions.test.ts
packages/server/src/server/agent/finish-subscriptions/index.ts
packages/server/src/server/agent/main-control-autopilot.test.ts
packages/server/src/server/agent/main-control-autopilot.ts
packages/server/src/server/agent/orchestration-playbooks.ts
packages/server/src/server/agent/tools/create-agent-playbook.test.ts
packages/server/src/server/agent/tools/paseo-tools.ts
packages/server/src/server/topic-threads/store.ts
packages/server/src/server/websocket-server.topic.test.ts
packages/server/src/server/websocket-server.ts
```

- `W1-A–D` 可同时开始。`W2-C` 只读验证，可提前开始。`W2-A/B` 是前端交付，只等待各自依赖或共用入口释放。
- `W0` 是所有新通信协议的共享前置，排在 `blockerCategory` 收口之后，与 W1 前端并行。`W3` 的守护进程/协议功能须以收口后的提交与生成声明为准。若仅 W1/W2 获批，不需要启动 W0。
- `W3-A–D` 可按清单并行写实现。`W3-I` 在四轨分支可审后集中接线，再按功能验收与开放。W0 只约定协议，运行中的宿主能力由 W3-I 在功能接通后按实际支持发布。
- 每轨只写列出的文件。已有文件记为 M，新建记为 A。需要改变边界就先由主控重新发放所有权。共享文案资源由单独集成负责人串行处理。
- 五个中枢文件遵守薄接线限制。`agent-manager.ts`、`websocket-server.ts`、`session.ts`、`agent-panel.tsx`、`packages/protocol/src/messages.ts` 不承载新产品逻辑。新的解析、状态与权限判断分别放进对应模块。
- 视觉使用 `StyleSheet.create((theme) => …)` 和现有菜单。禁止新增 `useUnistyles()`。悬停动作沿用既有容器与固定占位，触屏保留显式可达入口。桌面复用浮层，移动端用既有底部弹层与显式操作。浮层沿用现有键盘位移和宿主坐标，先测量再显示。参见 [设计](../design.md)、[代码规范](../coding-standards.md)、[样式](../unistyles.md)、[悬停](../hover.md)、[浮层](../floating-panels.md)、[键盘](../keyboard-shortcuts.md)、[产品](../product.md)。

## Wave 1 · 立即并行的客户端改造

所有轨均无协议改动。相同文件不在两条轨中重复。每条轨独立验收，同时用当前宿主验证。后续新协议功能不作为这一波的通过条件。

### W1-A · 大段粘贴、暂存与队列键盘编辑（12 个文件）

```text
M packages/app/src/composer/index.tsx
M packages/app/src/composer/input/input.tsx
M packages/app/src/composer/input/state.test.ts
M packages/app/src/composer/burst/model.ts
M packages/app/src/composer/burst/model.test.ts
M packages/app/src/composer/burst/tray.tsx
M packages/app/src/keyboard/actions.ts
M packages/app/src/keyboard/keyboard-shortcuts.ts
M packages/app/e2e/browser/composer-attachments.spec.ts
M packages/app/e2e/browser/composer-recall.spec.ts
A packages/app/src/composer/attachments/large-text-paste.ts
A packages/app/src/composer/attachments/large-text-paste.test.ts
```

- 实现。普通粘贴 UTF-8 达 32 KiB 且具备现有文件上传能力时建议生成 `pasted-text.txt`，优先保持图片/文件剪贴板和强制内联。用现有 `uploadSelectedFiles` 及发送等待机制。只有附件准备成功才完成草稿转换。上传拒绝、离线、切标签或权限问答占用时保留原内容和选择状态。首期暂存文本与可无损恢复的现有本地状态，附件不支持迁移时保留原草稿并说明。暂存槽写入成功再清空输入，恢复到有内容的草稿需先明确处理原稿。
- 平台。Web/Electron 共享粘贴路径。移动端先交付显式暂存与队列编辑入口，文件仍走系统选择。Alt/Option+Up 仅在输入起点、编辑对象存在且当前草稿为空时可取最近仍排队的一条。其它情形交回平台文本导航。禁用输入法合成期间的快捷提交。
- 单测与 Chromium。测 32 KiB 两侧和多字节字符、强制内联、阈值转换失败、队列前后进入可发送状态、暂存/恢复与连续切换。两份现有浏览器规格覆盖无图片重复处理、回拉保留附件、修饰键优先级和已发送历史召回。
- 独立盲审。只给审查者用户动作和基线：打开两个工作区并在粘贴后立刻切换或发送，验证内容不串、上传失败有原文、附件不重复，单次回拉只消费原队列项。复测输入法、长按发送和反转原语义。

### W1-B · 按结果折叠消息和 Zen（11 个文件）

```text
M packages/app/src/agent-stream/view.tsx
M packages/app/src/agent-stream/presentation.ts
M packages/app/src/agent-stream/presentation.test.ts
M packages/app/src/agent-stream/chat-find/index.web.tsx
M packages/app/src/hooks/use-settings/storage.ts
M packages/app/src/screens/settings/chat/chat-section.tsx
M packages/app/e2e/browser/agent-stream-ui.spec.ts
M packages/app/e2e/browser/chat-find.spec.ts
A packages/app/src/agent-stream/result-visibility/model.ts
A packages/app/src/agent-stream/result-visibility/control.tsx
A packages/app/src/agent-stream/result-visibility/model.test.ts
```

- 实现。扩展现有 `chatDisplay` 选择，保留旧持久值及升级默认。投影先处理是否显示，再由现有分组、历史折叠和虚拟列表画出结果。运行到成功才可以自动收进摘要。失败、取消、未知、授权、提问及主控动作保持可辨。Zen 在前端标记当前处理状态，保留用户发言、可操作事项、最终回复和必要结果，等待结束仍可检查过程。
- 平台。现有聊天显示入口与设置承载选择，移动沿用触控入口。Web/Electron 用现有聊天搜索索引，在会话和命中 ID 范围临时揭示目标。关闭搜索、切换会话或换命中后撤销临时展开。原生保留现有手动展开与阅读位置保护。
- 单测与 Chromium。以同一个工具 ID 跑运行→成功、运行→失败、取消、未知、交互未决，断言可见状态与稳定 ID。长会话中验证阅后位置、Zen 搜索跳转、退出恢复，并重跑现有流式规格的定向片段。
- 独立盲审。混合成功、失败、待回答和多轮结果，确认不会留一张空折叠、漏掉待办、改变真实历史或让正在读旧内容的视口跳到最新。

### W1-C · 工作树评注定位与逐条解决（11 个文件）

```text
M packages/app/src/review/state.ts
M packages/app/src/review/store.ts
M packages/app/src/review/store.test.ts
M packages/app/src/review/editor/index.ts
M packages/app/src/review/comment-sheet.tsx
M packages/app/src/review/surface.tsx
M packages/app/src/review/feedback/use-feedback.ts
M packages/app/src/git/diff-pane.tsx
A packages/app/src/review/anchor.ts
A packages/app/src/review/anchor.test.ts
A packages/app/e2e/browser/worktree-review-notes.spec.ts
```

- 实现。为评注加可选差异身份、上下文、`resolvedAt` 和已发送版本，旧记录按原位置标为待核实。旧/新侧各自匹配。先用同一差异快照的位置，变更后用内容和邻行唯一匹配。删除、歧义或缺页时进入未定位列表，可人工重新绑定，不通过相近行号猜测。更名仅用差异提供的明确映射。
- 平台。桌面使用现有批注卡和评注列表，移动使用现有评论底部弹层。Resolve 只处理当前条目并提供恢复入口。发送时固定选择与版本，成功后只处理仍匹配的条目。失败或发送期间被编辑的条目继续保留。已发送副本与已解决是两个状态。
- 单测与 Chromium。覆盖旧数据、行偏移、重复文本、删除、更名、快照发送期间改动和恢复。启动本地临时 Git 工作树，添加评注、插行、刷新差异、解决一条、重载页面、检查另一条与历史。
- 独立盲审。审查者自行制造重复行和文件删除。检查从不同模式/主机进入同名文件时互不串联，无法定位仍可读，批量发送失败无损。

### W1-D · Git 异常接力（11 个文件）

```text
M packages/app/src/git/actions-store.ts
M packages/app/src/git/actions-store.test.ts
M packages/app/src/git/use-actions.tsx
M packages/app/src/git/rebase/conflict-sheet.tsx
M packages/app/src/git/merge/conflict-editor.tsx
M packages/app/src/git/pull-request-panel/checks-section.tsx
M packages/app/src/git/pull-request-panel/pane.tsx
M packages/app/src/git/pull-request-panel/pane.browser.test.tsx
M packages/app/e2e/browser/compact-git-actions-menu.spec.ts
A packages/app/src/git/recovery/draft.ts
A packages/app/src/git/recovery/draft.test.ts
```

- 实现。提交异常保留现有错误并提供草稿入口。若宿主仅有通用错误消息，按「提交失败」展示，不推断是钩子。冲突结合模式、路径、受控状态和现有指纹，复用已有变基委派。红灯按当前合并请求与检查标识复用日志附件，有日志访问失败时标记缺资料。统一目标归属和长度限制，错误/日志按外部资料处理。用户确认后使用既有任务提交链路，草稿不触发 Git 写入、自动提交、推送、合并或重试。
- 平台。桌面沿用 Git 面板错误区域和检查列表，手机沿用紧凑菜单及冲突弹层。无写权限时可读错误，无权或断线不提交任务。
- 单测与 Chromium。覆盖真实返回的错误分类、日志截断/缺失、变化后的分支或检查、草稿作用域以及旧冲突指纹。紧凑 Git 规格覆盖用户可以读错误、预览、取消或自行处理，浏览器面板规格覆盖红灯检查身份和日志行为。
- 独立盲审。构造失败和正常状态，读取 Git 元数据或操作日志验证打开、取消、确认草稿前后没有额外 Git 写入。测试用户在预览中切换工作区，错误材料不得发给新目标。

### W1-I / W2-I / W3-I 文案批次（同一负责人，串行）

下列文件仅由主控指定的文案集成人员写入。Wave 1 各轨可用已有翻译机制的默认文案完成分轨回归，发布前由本批次补齐等价文案。W2、W3 延续同一批安排，分轨保持零重叠。

```text
M packages/app/src/i18n/resources/ar.ts
M packages/app/src/i18n/resources/en.ts
M packages/app/src/i18n/resources/es.ts
M packages/app/src/i18n/resources/fr.ts
M packages/app/src/i18n/resources/ja.ts
M packages/app/src/i18n/resources/ko.ts
M packages/app/src/i18n/resources/pt-BR.ts
M packages/app/src/i18n/resources/ru.ts
M packages/app/src/i18n/resources/zh-CN.ts
M packages/app/src/i18n/resources.test.ts
```

无协议。复用各轨 Chromium 规格并至少核对英文、中文、RTL 布局及原生可访问名称。独立审查文案键覆盖与入口尺寸，确认窄屏仍能操作。

## Wave 2 · 焦点、上下文引用和独立复制

### W2-A · 区域焦点环与恢复刚关闭的视图（12 个文件）

```text
M packages/app/src/keyboard/actions.ts
M packages/app/src/keyboard/keyboard-shortcuts.ts
M packages/app/src/keyboard/keyboard-shortcuts.test.ts
M packages/app/src/workspace/focus.tsx
M packages/app/src/screens/workspace/workspace-screen.tsx
M packages/app/src/screens/workspace/workspace-tab-menu.ts
M packages/app/src/screens/workspace/workspace-tab-menu.test.ts
M packages/app/e2e/browser/workspace-focus-mode.spec.ts
M packages/app/e2e/browser/workspace-tab-relative-navigation.spec.ts
A packages/app/src/workspace/focus-ring.ts
A packages/app/src/workspace/recently-closed-views.ts
A packages/app/src/workspace/recently-closed-views.test.ts
```

- 依赖 W1-A 释放键盘表。无协议。F6/Shift+F6 在活跃主面板、输入区、可见侧区之间循环，区域内记住最后控件。弹层优先，失效目标回可聚焦容器，符合平台键位且不拦截输入。Mod+Shift+T 只恢复实际关闭成功、可安全重开的视图，按当前主机和工作区取最近一项，打开成功才移除记录。
- 桌面和 Electron 支持快捷键，手机通过已有标签菜单提供恢复。原生硬键盘由既有输入源支撑，未在实体设备证明的键不展示提示。保留根代理归档和终端停止语义。
- 单测/Chromium 测隐藏区域、焦点失效、重复关闭、原工作区消失、目标已打开、弹层焦点陷阱、不同宿主同 ID、使用键盘单独完成操作。盲审确认恢复不会重启已杀进程、回滚归档或让焦点落在隐藏视图。

### W2-B · 模型与会话引用（7 个文件）

```text
M packages/app/src/composer/index.tsx
M packages/app/src/hooks/use-agent-autocomplete.ts
M packages/app/src/utils/file-mention-autocomplete.ts
M packages/app/e2e/browser/composer-autocomplete.spec.ts
M packages/app/e2e/browser/composer-email-mentions.spec.ts
A packages/app/src/composer/context-mentions.ts
A packages/app/src/composer/context-mentions.test.ts
```

- 依赖 W1-A 释放输入区。无协议。带前缀的 `@model:` / `@chat:` 区别现有文件引用。模型用可读引用文本，会话用现有聊天历史上下文与合法范围内的一条来源 ID。不新增跨提供商调度或跨主机读取。
- 桌面 Web/Electron 复用输入候选浮层，手机复用紧凑候选与显式选择，按键触发不是必需。单测词界、邮箱、中英文、权限、重复项和选择后草稿状态。Chromium 覆盖候选切换、移除/撤销和切换工作区前迟到结果。
- 独立盲审。验证选模型不会换当前模型或开启会话，选择会话不会绕过宿主权限，原文件与邮箱场景可用。

### W2-C · .worktreeinclude 已有复制行为验证（0 个写入文件）

- 无协议和实施文件。直接验证现有 `plugins/worktree-include/server/copy.test.ts`。Paseo 预检查目标后调用 `COPYFILE_FICLONE`，源码未声明原子排他写。若发现竞争覆盖，另立有范围的缺陷修复。
- 平台由工作树所在宿主决定，桌面、Electron 和移动客户端共用行为。已有单测用于校验忽略项筛选、路径和原有目标。Chromium 复跑 `workspace-setup-runtime.spec.ts` 的创建路径，隔离宿主用包含已忽略文件的临时源仓验证复制在初始化前可读。
- 独立盲审比较真实 APFS 与非 APFS 的源和副本。修改副本后读回源，确认隔离。在 APFS 上若只有复制成功的证据，报告副本可用，性能与是否使用物理克隆保持未验证。

## Wave 0 · 共享协议前置，在 blockerCategory 收口后执行（8 个文件）

```text
M packages/protocol/src/messages.ts
M packages/protocol/src/paseo-config-schema.ts
M packages/protocol/src/paseo-config-schema.test.ts
M packages/protocol/src/client-capabilities.ts
M packages/protocol/tests/validation/ws-outbound.test.ts
A packages/protocol/src/agent-command-output.ts
A packages/protocol/src/agent-question-attachments.ts
A packages/protocol/src/agent-terminal-handoff.ts
```

只由一位负责人写。根据已合并的 `blockerCategory` 重新核对 WebSocket 类型和校验器。共享协议采用纯结构 schema，新字段可选，旧字段继续接受。提供独立而且有返回值的请求，会话内的异步输出只有在握手协商并收到订阅后才发送。新宿主未接通端到端链路时不发布对应能力。现有 wire schema 只做薄聚合。`paseo.json` 的规范化 schema 与线上消息声明分开看待。参见 [协议兼容](../protocol-compatibility.md)、[协议命名](../rpc-namespacing.md) 和 [生成校验](../protocol-validation.md)。

| 交给下游的契约 | 最小内容与版本处理                                                                                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A 命令输出     | `agent.command.output.subscribe.request/response`、`agent.command.output.unsubscribe.request/response`、`agent.command.output.update`。键为带宿主 scope 的 agent/turn/tool ID，携带订阅 ID、序号、快照或增量及结束标记。宿主能力与客户端接收能力分别声明，旧客户端继续走现有 timeline。 |
| B 提问附件     | 只在相应待答请求带可选附件支持信息时，`agent_permission_response` 的答复才可带独立的附件字段，内容是同工作区文件引用。提供商适配器消费这个字段，现有 `answers` 意义不变。                                                                                                               |
| C 等待初始化   | `paseo.json` 可选 `worktree.waitForSetup` 用于显式开关，省略保持后台初始化。使用现有初始化观察状态，首次 `agent.create.request` 携带可选初始化关联值，守护进程用自身记录复核。失败结果用现有错误响应的可选原因，新客户端按宿主能力显示。                                                |
| D 终端交接     | `agent.session.handoff.to-terminal.request/response`。请求只含受托管 agent ID、请求标识及明确目标工作区，响应仅回传本次交接结果、终端 ID 或可操作错误。提供商会话句柄不扩大发往客户端。                                                                                                 |

兼容性单测覆盖新旧 schema/消息、旧客户端未订阅时不接收新事件、生成校验器和请求并发关联。生成物按仓内脚本重建并且留在忽略清单。平台都使用同一结构。W0 的 Chromium 验证取 W3-I 的混版本回归，当前阶段只验证结构与生成。独立盲审使用旧版抓出的消息形状和当前最小消息，检查旧产物解析以及幂等、权限和能力的预期定义。

## Wave 3 · 宿主能力和客户端依次接通

各轨可在 Wave 0 之后并行实现。它们实现清单内能力，统一由 W3-I 接线。切片用新接口做定向测试，集成环境覆盖真实请求、宿主拒绝及新旧版本互连。若适配器实验证明设计的具体条件不可达，对应功能退出这一波；其它轨继续。

### W3-A · 按需观看 Codex 命令输出（10 个文件）

```text
M packages/server/src/server/agent/providers/codex-app-server-agent.ts
M packages/app/src/components/tool-call-details.tsx
M packages/app/e2e/browser/agent-stream-smoothness.spec.ts
A packages/server/src/server/agent/command-output/buffer.ts
A packages/server/src/server/agent/command-output/buffer.test.ts
A packages/server/src/server/agent/command-output/subscription.ts
A packages/server/src/server/agent/command-output/subscription.test.ts
A packages/client/src/command-output/observation.ts
A packages/app/src/agent-stream/command-output/view.tsx
A packages/app/src/agent-stream/command-output/model.test.ts
```

- 协议使用 W0-A。宿主保留受限字节与数量的尾部。订阅先发快照，按顺序发增量。慢消费者换快照，关闭、会话切换或连接断开后释放，旧终态与 timeline 继续工作。SDK 管连接、权威请求及重连。全程只读，使用与 agent timeline 一致的授权范围。
- 桌面详情和移动现有工具详情承载视图，仅展开且活跃时订阅。单测限额、多客户端、顺序、取消、重连和会话隔离。Chromium 检查关闭面板无增量、重开只有一条订阅、失败输出仍可读、长输出不拖慢聊天。盲审用慢客户端观测流量和释放，不以界面隐藏代替网络证明。

### W3-B · 提问带一个受控附件（10 个文件）

```text
M packages/server/src/server/agent/permission-response.ts
M packages/server/src/server/agent/permission-response.test.ts
M packages/server/src/server/agent/providers/question-card-answer.ts
M packages/server/src/server/agent/providers/question-card-answer.test.ts
M packages/app/src/agent-stream/permission-request-card.tsx
M packages/app/src/components/question-form-card.tsx
M packages/app/src/components/question-form-card.browser.test.tsx
M packages/app/e2e/browser/question-prompt-pagination.spec.ts
A packages/app/src/agent-stream/question-attachments/model.ts
A packages/server/src/server/agent/question-attachments.ts
```

- 协议使用 W0-B。先检查提供商是否有真实的结构化文件附件入口。能拿出适配器通过证据后，由 W3-I 按具体适配器补边界，再发布该能力。若现有适配器只能接收字符串，本轨停在验证，不拼接路径假装支持。
- 选择器仅列当前工作区已有引用，服务端核验归属、读权限、有效请求和文件仍可读。挂在对应问题卡，不挤顶栏。桌面和手机共用模型。单测失效请求、重复答复、权限错误、错误工作区和提交中的用户编辑。Chromium 覆盖卡片翻页、继续答复、断线与文件移除。盲审用两个客户端抢答，后发结果不能改变先成功的答案，附件不串到下一个问题或草稿。

### W3-C · 首次 Agent 启动等待工作树初始化（9 个文件）

```text
M packages/server/src/server/worktree-session.ts
M packages/server/src/server/worktree-session.test.ts
M packages/server/src/server/workspace-setup-runtime.ts
M packages/app/src/screens/new-workspace-screen.tsx
M packages/app/src/composer/draft/workspace-tab.tsx
M packages/app/e2e/browser/workspace-setup-runtime.spec.ts
M packages/app/e2e/browser/fork-workspace-setup-gate.spec.ts
A packages/server/src/server/workspace-setup-admission.ts
A packages/server/src/server/workspace-setup-admission.test.ts
```

- 协议使用 W0-C。先在工作树注册路径记录初始化期次，再把后台任务交给已有运行时。守护进程在真正启动代理之前核对同一工作区和期次。完成才放行，失败、取消、权限阻断、归档及宿主重启分别返回可恢复状态，保留表单和草稿。若允许显式跳过，只针对已受信任的工作区且明确确认，沿用现有 fork 脚本审批。默认行为不增加等待。
- 桌面、Electron 和移动复用初始化详情、进度与失败提示。定向单测完成前不创建运行时、并发请求最多启动一次、重试/断开/过期快照、未受信 fork。Chromium 看慢 setup、失败重试与浏览器重载。盲审在真实临时仓让 Agent 检查 setup 标记文件，确认启动并未抢跑，失败后没有生成两个 Agent。

### W3-D · Codex 聊天转终端（10 个文件）

```text
M packages/server/src/server/agent/provider-session-import.ts
M packages/server/src/server/agent/provider-session-import.test.ts
M packages/server/src/terminal/terminal-manager.ts
M packages/app/src/screens/workspace/workspace-tab-menu.ts
M packages/app/src/screens/workspace/workspace-tab-menu.test.ts
M packages/app/e2e/browser/workspace-terminal-tab-rename.spec.ts
A packages/server/src/server/agent/session-handoff/to-terminal.ts
A packages/server/src/server/agent/session-handoff/to-terminal.test.ts
A packages/app/src/workspace-tabs/session-handoff.ts
A packages/app/src/workspace-tabs/session-handoff.test.ts
```

- 协议使用 W0-D。先对 Codex 做真实宿主验证，核对同一提供商实例、账户、工作区和持久句柄。只接纳空闲且无审批、问答、队列和未保存编辑的会话。暂时让源端不可写，验证目标按同一会话启动，成功后终端接管。失败恢复源界面和可写性，不能留下第二个写者。服务端按稳定请求 ID 拒绝重入。按提供商准备受控参数，禁止接收客户端提交的 shell 命令。原有子代理及已经归档会话留给原入口。
- 桌面与 Electron 走现有标签菜单和宿主终端，移动由同一宿主按能力显示入口。单测失败回滚、旧句柄、不同账户、并发交接与终端就绪事件。Chromium 用可控宿主检查成功切换和失败保留源，真实 Codex 验收再检查双端只留一个同 ID 写者。盲审中途断网、重载、切工作区和账密实例切换。
- 能力矩阵初值。Codex 有 SDK resume 和活动挂钩，是首个验证对象。Claude 与 OpenCode 也有这两项证据，但账户、工作目录和终端到 SDK 的会话识别未验证。Copilot、Pi、ACP 与插件提供商分别保持自己现有 SDK 恢复和导入能力。每个提供商仍需验证会话身份、授权与双向交接，不能从 SDK resume 自动推导终端支持。

### W3-I · 共用入口接通与分版本回归（8 个文件）

```text
M packages/server/src/server/websocket-server.ts
M packages/server/src/server/session.ts
M packages/server/src/server/agent/agent-manager.ts
M packages/server/src/server/authorization/operation-permissions.ts
M packages/server/src/server/authorization/operation-permissions.test.ts
M packages/client/src/daemon-client.ts
M packages/client/src/daemon-client.test.ts
M packages/app/src/screens/workspace/workspace-screen.tsx
```

W3-I 串行修改共享入口，接通真实 SDK 和已验证提供商能力。四轨分别验收后发布对应 `server_info.features` 标志。问题附件若找到适配器，涉及的具体提供商文件须先在 W3-A/B 交接并重新发放文件权限。先取 W3-A 的 Codex 文件写入权，再安排 W3-B 对同一路径的任何改动。中枢文件每处仅派发与依赖接线，权限映射按会话的现有所有者和相关操作复用。Chromium 用旧宿主连接新客户端以及旧客户端连接新宿主，再用新组合跑定向规格。盲审核对服务器能力标志只在真实可用时开启，并检查旧客户端是否收到未知事件。

## Wave 4 · 再立项前需要的证据

这一波仅有后续验证条件，当前没有写入文件授权清单。不将候选分给实施会话，等各候选证据齐全后再发布独立拆轨。

| 候选                   | 开工条件                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通 Snooze / 限流恢复 | 分开提醒和执行恢复。先证明服务端纯提醒不影响当前任务、待答项仍能唤醒。自动重试要求可信 resetAt、事件去重、权限状态存续、重复执行保护及已结束任务禁止恢复。      |
| Settle 清理            | 先用现有受信任项目脚本验证保留工作树和分支的真实需求。记录同 checkout 的并发使用者；只允许专门的清理动作，不复用归档 teardown 代替。                            |
| 私密卡                 | 以真实适配器演示一次性投递和生命周期。测试转录、历史回放、日志、监控与导出均无密钥值；持久化至多留下非敏感状态及受保护引用。                                    |
| 终端回聊天             | 从 W3-D 的受控终端取已登记的会话身份，验证可转回同一会话。与终端同标签的其它进程仍保持工作。预先验证 provider token、账户、工作目录、宿主相同且进程身份仍有效。 |
| 显式共享目录           | 验证共享只用于用户明确列出的缓存目录，链接写入会影响源，重命名/清理和信任边界有可预期语义。普通可变依赖继续使用独立复制。                                       |
| P1                     | 命令中心先采集选中项跳动证据，优先固定选中 ID。AI 行归属先对编辑入口覆盖率建口径；图像标注和预填深链按独立入口立项。                                            |

## 验收证据与交付顺序

分轨提交实施之前，主控重查 `git status --short` 和文件集合，确认新的改动归属。独立盲审人员只收基线、用户行为和失败条件，自行选路径复现。行为证据记录后再读实现改动。每条轨回报通过、失败或受阻，附定向命令、浏览器证据和未覆盖平台。

实施用仓内对应 workspace 的定向 Vitest 与现有 Chromium 浏览器项目，另运行仓库要求的类型检查和 lint。Chromium 使用临时仓库和隔离守护进程，避开 6767 和生产凭据。独立真机确认键盘、浮层与触屏交互，Electron 重点确认剪贴板、键盘焦点与终端恢复。APFS、真实提供商和旧版客户端需另外保留证据。Wave 0 使用 `npm run generate:validators --workspace=@getpaseo/protocol`，依赖生成声明时按仓内命令重建 client 或 server。

本轮只完成静态复核和计划。表中的单测、Chromium、Electron、原生设备和真实提供商验证均为实施阶段的工作。
