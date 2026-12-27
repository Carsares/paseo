# 自动推进与主输入框分流

四张 2560 × 1536 像素原图。点击图像可查看细节。

## 01 自动推进开关与暂停接管

工作区设默认值，单个话题可覆盖。暂停后显示停机进度。

![亮色界面。工作区默认开启自动推进，话题可覆盖，暂停接管后依次显示暂停中和已暂停。话题内列出主控决定的依据、已做和未做事项。](./autopilot-and-router-ui-ux-assets/01-autopilot-toggle-and-pause-brake.png)

## 02 内部续推与安全授权

技术阻塞在内部重派和纠偏，触及硬安全红线时停下来请求一次授权。

![暗色对照。左侧展示技术阻塞改派和一次内部纠偏后以系统失败结束，右侧展示因重启 6767 停机并等待一次有范围的授权。](./autopilot-and-router-ui-ux-assets/02-autopilot-anti-punt-and-redline-gate.png)

## 03 主输入框的快分流推荐

高置信给首选，中置信给两个候选，其余情况直接发主控。

![亮色界面。主输入框上方分别展示首选直达、两个候选和无浮条三种状态。迟到的推荐被丢弃，避免双派。](./autopilot-and-router-ui-ux-assets/03-composer-fast-route-recommendation.png)

## 04 异步汇报摘要与三层协同

摘要引用本轮原文，三层流程串起确定性代码、小模型和重主控。

![暗色界面。上方展示三条有原文依据的子会话摘要，其中测试未运行。下方展示第零层确定性代码、第一层推荐和异步摘要以及第二层重主控和停机裁决。](./autopilot-and-router-ui-ux-assets/04-async-report-summary-and-architecture-flow.png)
