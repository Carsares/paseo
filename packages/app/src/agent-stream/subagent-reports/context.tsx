import { createContext, useContext } from "react";

export interface HighlightedSubagentReportTarget {
  reportId: string;
  streamItemId?: string;
  threadEntryId?: string;
  sourceServerId?: string;
  sourceAgentId?: string;
  sourceMessageId?: string;
  /** Optional topic scroll request ID binding a pending highlight to one exact jump request. */
  requestId?: number;
}

/**
 * Carries the transiently highlighted subagent report target after a user clicks an item
 * in the Main Session report directory. Cross-platform (Web & Native) with no direct DOM
 * manipulation.
 */
export const HighlightedSubagentReportContext =
  createContext<HighlightedSubagentReportTarget | null>(null);

export function buildFullSubagentReportSourceKey(target: {
  sourceServerId?: string;
  sourceAgentId?: string;
  sourceMessageId?: string;
}): string | undefined {
  if (!target.sourceServerId || !target.sourceAgentId || !target.sourceMessageId) {
    return undefined;
  }
  return JSON.stringify([target.sourceServerId, target.sourceAgentId, target.sourceMessageId]);
}

export function useIsSubagentReportHighlighted(
  candidateIds: string | readonly (string | undefined)[],
): boolean {
  const target = useContext(HighlightedSubagentReportContext);
  if (!target) return false;

  const hasExactRowIdentity =
    target.streamItemId !== undefined || target.threadEntryId !== undefined;
  const fullSourceKey = buildFullSubagentReportSourceKey(target);
  const hasExactOrFullIdentity = hasExactRowIdentity || fullSourceKey !== undefined;

  const matches = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    if (candidate === target.reportId) return true;
    if (target.streamItemId !== undefined && candidate === target.streamItemId) return true;
    if (
      target.threadEntryId !== undefined &&
      (candidate === target.threadEntryId || candidate === `thread:${target.threadEntryId}`)
    ) {
      return true;
    }
    // Never fall back to a shared fullSourceKey when exact row identity exists, so two independent
    // reports sharing the exact same (serverId, agentId, sourceMessageId) cannot cross-highlight.
    if (!hasExactRowIdentity && fullSourceKey !== undefined && candidate === fullSourceKey) {
      return true;
    }
    // Never match a bare sourceMessageId when exact row IDs or complete source identity exist,
    // so two reports sharing the same sourceMessageId from different sources cannot cross-highlight.
    if (!hasExactOrFullIdentity && target.sourceMessageId !== undefined) {
      return (
        candidate === target.sourceMessageId ||
        candidate === `paseo-agent-message:${target.sourceMessageId}`
      );
    }
    return false;
  };

  if (typeof candidateIds === "string") {
    return matches(candidateIds);
  }
  return candidateIds.some(matches);
}
