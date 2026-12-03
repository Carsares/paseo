import type { AgentReportKind } from "@getpaseo/protocol/agent-message";

const en = {
  title: "Session reports",
  drawerTitle: "Session reports",
  headerTriggerLabel: "Reports",
  headerTriggerCount: (count: number) => `Reports (${count})`,
  menuEntryLabel: (count: number) => `Session reports (${count})`,
  totalCount: (count: number) => `${count}`,
  sortLabel: "Sort",
  sortLastActive: "Recent",
  sortCreated: "Created",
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
  fallbackSenderTitle: "Subagent",
};

export type SubagentReportsCopy = typeof en;

const zhCN: SubagentReportsCopy = {
  title: "本会话汇报目录",
  drawerTitle: "本会话汇报目录",
  headerTriggerLabel: "汇报目录",
  headerTriggerCount: (count: number) => `汇报目录 (${count})`,
  menuEntryLabel: (count: number) => `汇报目录 (${count})`,
  totalCount: (count: number) => `${count} 条`,
  sortLabel: "排序",
  sortLastActive: "最近活跃",
  sortCreated: "创建时间",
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
  fallbackSenderTitle: "子会话",
};

export function getSubagentReportsCopy(language: string | undefined): SubagentReportsCopy {
  return language?.startsWith("zh") ? zhCN : en;
}
