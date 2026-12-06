import { continuesTimelineTurn, isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import { normalizeTimelineReport } from "./agent-messages/envelope.js";
import type { ProjectedTimelineRow } from "./timeline-projection.js";

interface TimelineIdentity {
  reportId?: string;
  messageId?: string;
  reportCorrelationId?: string;
  rootMessageId?: string;
}

function readReportIdentity(row: ProjectedTimelineRow) {
  if (row.item.type !== "tool_call" || row.item.name !== "agent_message") return;
  const item = normalizeTimelineReport(row.item);
  if (item.type !== "tool_call" || !item.agentMessage?.reportKind) return;
  const messagePrefix = "paseo-agent-message:";
  let callId = item.callId;
  while (callId.startsWith("paseo-context:")) callId = callId.slice("paseo-context:".length);
  if (!callId.startsWith(messagePrefix)) return;
  const deliveryId = callId.slice(messagePrefix.length);
  const { rootMessageId, reportCorrelationId, sender } = item.agentMessage;
  let originalReportId: string | undefined;
  if (deliveryId.startsWith("[")) {
    try {
      const address: unknown = JSON.parse(deliveryId);
      if (
        Array.isArray(address) &&
        address.length === 3 &&
        typeof address[0] === "string" &&
        (!sender.serverId || address[0] === sender.serverId) &&
        address[1] === sender.id &&
        typeof address[2] === "string"
      ) {
        originalReportId = address[2];
      }
    } catch {
      // Some legacy deliveries have opaque IDs.
    }
  }
  return { deliveryId, callId, originalReportId, reportCorrelationId, rootMessageId };
}

function matchesReport(row: ProjectedTimelineRow, identity: TimelineIdentity): boolean {
  const report = readReportIdentity(row);
  if (!report) return false;
  const { messageId, reportId, reportCorrelationId, rootMessageId } = identity;
  const root = report.rootMessageId ?? row.rootMessageId;
  if (rootMessageId && root && root !== rootMessageId) return false;
  const matchesDelivery = (id: string) =>
    id === report.deliveryId || id === report.callId || id === report.originalReportId;
  if (messageId && !matchesDelivery(messageId)) return false;
  if (
    reportCorrelationId &&
    (report.reportCorrelationId ?? report.deliveryId) !== reportCorrelationId
  )
    return false;
  if (!reportId) return Boolean(messageId || reportCorrelationId);
  if (reportId.startsWith("report:")) {
    return (report.reportCorrelationId ?? report.deliveryId) === reportId.slice("report:".length);
  }
  if (reportId.startsWith("stream:") || reportId.startsWith("thread:")) {
    // These directory IDs refer to UI rows. Their accompanying stable source
    // identity must resolve to an actual delivered report in this timeline.
    return Boolean(messageId || reportCorrelationId);
  }
  return matchesDelivery(reportId);
}

function anchor(row: ProjectedTimelineRow, kind: "assistant_reply" | "user_question") {
  const { item, seqEnd: seq } = row;
  let messageId: string | undefined;
  if (item.type === "user_message") messageId = item.messageId ?? item.clientMessageId;
  if (item.type === "assistant_message") messageId = item.messageId;
  return { kind, seq, ...(messageId ? { messageId } : {}) };
}

function locateReportReply(
  rows: readonly ProjectedTimelineRow[],
  identity: TimelineIdentity,
): ReturnType<typeof anchor> | undefined {
  const reports = rows.filter((row) => matchesReport(row, identity));
  if (reports.length !== 1 || !reports[0].turnId) return;
  const report = reports[0];
  let reply: ProjectedTimelineRow | undefined;
  for (let index = rows.indexOf(report) + 1; index < rows.length; index++) {
    const row = rows[index];
    if (!continuesTimelineTurn(report.turnId, row.turnId, isTimelineTurnTrigger(row.item))) break;
    if (row.turnId !== report.turnId || row.item.type !== "assistant_message") continue;
    // If a later assistant row appeared, the earlier one is no longer final.
    reply = row.completedReply ? row : undefined;
  }
  if (reply) return anchor(reply, "assistant_reply");
}

export function locateTimelineAnchor(
  rows: readonly ProjectedTimelineRow[],
  identity: TimelineIdentity,
): ReturnType<typeof anchor> | undefined {
  const { messageId, rootMessageId, reportId, reportCorrelationId } = identity;
  const directId = reportId || reportCorrelationId ? undefined : (messageId ?? rootMessageId);
  const directMatches = directId
    ? rows.filter(({ item, turnId, providerMessageId, confirmedPrompt, rootMessageId: root }) => {
        if (messageId && rootMessageId && root && root !== rootMessageId) return false;
        if (item.type === "assistant_message")
          return messageId === directId && [item.messageId, providerMessageId].includes(directId);
        return (
          item.type === "user_message" &&
          (confirmedPrompt || turnId || providerMessageId || !item.clientMessageId) &&
          [item.messageId, item.clientMessageId, providerMessageId].includes(directId)
        );
      })
    : [];
  if (directMatches.length > 1) return;
  const [direct] = directMatches;
  if (direct?.item.type === "user_message") return anchor(direct, "user_question");
  if (direct?.completedReply) return anchor(direct, "assistant_reply");
  if (direct || (!reportId && !reportCorrelationId && !messageId)) return;
  return locateReportReply(rows, identity);
}
