import type { AgentReportKind } from "@getpaseo/protocol/agent-message";

const en = {
  title: "Session reports",
  drawerTitle: "Session reports",
  headerTriggerLabel: "Reports",
  headerTriggerCount: (count: number) => `Reports (${count})`,
  menuEntryLabel: (count: number) => `Session reports (${count})`,
  expandDirectoryLabel: "Show session reports",
  collapseDirectoryLabel: "Hide session reports",
  expandDirectoryWithWarningsLabel: (count: number) =>
    `Show session reports (${count} awaiting confirmation)`,
  sortMenuLabel: "Sort options",
  sortLabel: "Sort",
  sortLastActive: "Recent",
  sortCreated: "Created",
  tabs: {
    confirmations: "Pending",
    conclusions: "Findings",
  },
  tabLabel: (label: string, count: number) => `${label} (${count})`,
  proposalTag: "Proposal",
  emptyConfirmations: "No pending confirmations",
  emptyConclusions: "No findings yet",
  groups: {
    confirmation: "Needs confirmation",
    proposal: "Proposals",
    finding: "Findings",
  } satisfies Record<AgentReportKind, string>,
  timeLastActive: (time: string) => `Active ${time}`,
  timeCreated: (time: string) => `Created ${time}`,
  multiTurnTag: "Multi-turn",
  openSubagentLabel: (title: string) => `Open subagent: ${title}`,
  jumpToReportLabel: (title: string) => `Jump to report: ${title}`,
  groupToggleLabel: (label: string, count: number) => `${label} (${count})`,
  pagerRange: (start: number, end: number, total: number) => `${start}–${end} / ${total}`,
  pagerPage: (page: number, totalPages: number) => `${page}/${totalPages}`,
  previousPageLabel: (label: string) => `${label} previous page`,
  nextPageLabel: (label: string) => `${label} next page`,
  warningCountA11y: (count: number) => `${count} awaiting confirmation`,
  jumpNoTargetError: "No matching message found in the timeline",
  jumpScrollFailedError: "Unable to scroll to the matching message",
  fallbackSenderTitle: "Subagent",
};

export type SubagentReportsCopy = typeof en;

const zhCN: SubagentReportsCopy = {
  title: "本会话汇报目录",
  drawerTitle: "本会话汇报目录",
  headerTriggerLabel: "汇报目录",
  headerTriggerCount: (count: number) => `汇报目录 (${count})`,
  menuEntryLabel: (count: number) => `汇报目录 (${count})`,
  expandDirectoryLabel: "展开汇报目录",
  collapseDirectoryLabel: "收起汇报目录",
  expandDirectoryWithWarningsLabel: (count: number) => `展开汇报目录（${count} 条待确认）`,
  sortMenuLabel: "排序选项",
  sortLabel: "排序",
  sortLastActive: "最近活跃",
  sortCreated: "创建时间",
  tabs: {
    confirmations: "待确认",
    conclusions: "结论",
  },
  tabLabel: (label: string, count: number) => `${label}（${count}）`,
  proposalTag: "方案",
  emptyConfirmations: "暂无待确认",
  emptyConclusions: "暂无结论",
  groups: {
    confirmation: "待确认",
    proposal: "方案",
    finding: "结论",
  },
  timeLastActive: (time: string) => `活跃 ${time}`,
  timeCreated: (time: string) => `创建 ${time}`,
  multiTurnTag: "多轮",
  openSubagentLabel: (title: string) => `打开对应子会话：${title}`,
  jumpToReportLabel: (title: string) => `定位对应汇报：${title}`,
  groupToggleLabel: (label: string, count: number) => `${label}（${count}）`,
  pagerRange: (start: number, end: number, total: number) => `${start}–${end} / ${total}`,
  pagerPage: (page: number, totalPages: number) => `${page}/${totalPages}`,
  previousPageLabel: (label: string) => `${label} 上一页`,
  nextPageLabel: (label: string) => `${label} 下一页`,
  warningCountA11y: (count: number) => `${count} 条待确认`,
  jumpNoTargetError: "未在时间线中找到对应消息",
  jumpScrollFailedError: "无法滚动到对应消息",
  fallbackSenderTitle: "子会话",
};

export function getSubagentReportsCopy(language: string | undefined): SubagentReportsCopy {
  return language?.startsWith("zh") ? zhCN : en;
}
