import { AgentReportKindSchema, type AgentReportKind } from "@getpaseo/protocol/agent-message";

const FINISHED_LINE = /^Agent \S+(?: \([^\r\n]*\))? finished\.(?:\r?\n|$)/u;
const RESPONSE_BOUNDARY = "\n\n<agent-response>\n";
const CONFIRMATION =
  /^(?:请确认|待确认|受阻|阻塞|(?:确认|卡点)(?=[\s：:*]|$)|(?:confirmation|blocked|blocker|needs? (?:your )?(?:confirmation|decision)|decision (?:needed|required)|approval required)\b)/iu;
const PROPOSAL =
  /^(?:(?:方案|设计方案|设计建议|实施建议|建议方案)(?=[\s：:*]|$)|(?:proposal|design (?:proposal|suggestion)|proposed (?:approach|design|plan)|recommendation)\b)/iu;

export function isFinishedReportNotification(text: string): boolean {
  return FINISHED_LINE.test(text);
}

export function resolveReportKind(input: {
  reportStatus?: "completed" | "blocked";
  reportKind?: unknown;
  text: string;
}): AgentReportKind {
  if (input.reportStatus === "blocked") return "confirmation";
  const explicit = AgentReportKindSchema.safeParse(input.reportKind);
  if (explicit.success) return explicit.data;
  let text = input.text.replace(/^Report to parent \(completed\):\r?\n\r?\n/u, "");
  if (isFinishedReportNotification(text)) {
    const boundary = text.indexOf(RESPONSE_BOUNDARY);
    text = boundary < 0 ? "" : text.slice(boundary + RESPONSE_BOUNDARY.length);
  }
  const firstLine = text
    .trimStart()
    .split(/\r?\n/u, 1)[0]
    .replace(/^[#*_> \t]+/u, "");
  if (CONFIRMATION.test(firstLine)) return "confirmation";
  return PROPOSAL.test(firstLine) ? "proposal" : "finding";
}
