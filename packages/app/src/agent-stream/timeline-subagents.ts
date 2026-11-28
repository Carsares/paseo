import type { TopicAnchorSummary, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { getPaseoToolLeafName } from "@getpaseo/protocol/tool-name-normalization";
import { useMemo, useRef } from "react";
import type { TimelineCursor } from "@/timeline/session-stream-reducers";
import type { AgentToolCallData, StreamItem, ToolCallItem, UserMessageItem } from "@/types/stream";

export interface TimelineSubagent {
  serverId: string;
  agentId: string;
  title?: string;
}

type Candidate = TimelineSubagent & { lead?: true };
type Candidates = Map<string, Candidate>;

export type TimelineSubagentActionTarget =
  | { kind: "open"; target: TimelineSubagent }
  | { kind: "choose"; targets: readonly TimelineSubagent[] };

export function timelineSubagentKey({ serverId, agentId }: TimelineSubagent): string {
  return JSON.stringify([serverId, agentId]);
}

function addCandidate(candidates: Candidates, candidate: Candidate) {
  const key = timelineSubagentKey(candidate);
  const previous = candidates.get(key);
  if (!previous) {
    candidates.set(key, candidate);
  } else if ((!previous.title && candidate.title) || (!previous.lead && candidate.lead)) {
    candidates.set(key, {
      ...previous,
      title: previous.title ?? candidate.title,
      lead: previous.lead ?? candidate.lead,
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function readToolResultRecord(output: unknown) {
  if (typeof output !== "string") return asRecord(output);
  let json = output.trimStart();
  if (!json.startsWith("{")) {
    // The tool serializer adds array counts and optional IDs before the JSON object.
    const separator = json.search(/\r?\n\r?\n/);
    if (separator < 0) return;
    const headers = json.slice(0, separator).split(/\r?\n/);
    if (!headers.every((line) => /^\w+_(?:count=\d+|ids=.+)$/.test(line))) return;
    json = json.slice(separator);
  }
  try {
    return asRecord(JSON.parse(json));
  } catch {
    return;
  }
}

function readReceiptLayer(parent: Record<string, unknown>, field: string, read = asRecord) {
  return Object.hasOwn(parent, field) ? read(parent[field]) : parent;
}

function readStructuredToolResult(output: unknown, provider?: AgentToolCallData["provider"]) {
  const envelope = readToolResultRecord(output);
  if (!envelope) return;
  // Only provider envelopes give these outer fields a transport meaning.
  let providerResult = envelope;
  if (provider === "claude") {
    const inner = readReceiptLayer(envelope, "output", readToolResultRecord);
    if (!inner) return;
    providerResult = inner;
  } else if (provider === "omp" && Object.hasOwn(envelope, "details")) {
    const inner = asRecord(envelope.details);
    if (!Array.isArray(envelope.content) || !inner) return;
    providerResult = inner;
  }
  const structured = readReceiptLayer(providerResult, "structuredContent");
  if (!structured) return;
  const result = readReceiptLayer(structured, "result");
  if (!result) return;
  if (
    [envelope, providerResult, structured, result].some(
      (layer) => layer.isError === true || layer.success === false || layer.ok === false,
    )
  ) {
    return;
  }
  return result;
}

function readDispatch({ payload }: ToolCallItem) {
  if (payload.data.status !== "completed" || payload.data.error) return;
  const name = payload.source === "agent" ? payload.data.name : payload.data.toolName;
  const leaf = getPaseoToolLeafName(name) ?? name.replace(/^paseo_/, "");
  if (leaf !== "create_agent" && leaf !== "send_agent_prompt") return;

  let output: unknown;
  if (payload.source === "orchestrator") output = payload.data.result;
  else if (payload.data.detail.type === "unknown") output = payload.data.detail.output;
  const provider = payload.source === "agent" ? payload.data.provider : undefined;
  const result = readStructuredToolResult(output, provider);
  const dispatch = asRecord(result?.topicDelegation);
  if (!dispatch) return;
  const rootMessageId = optionalId(dispatch.rootMessageId);
  const agentId = optionalId(dispatch.agentId);
  const serverId = optionalId(dispatch.serverId);
  const messageId = optionalId(dispatch.messageId);
  if (rootMessageId && agentId && serverId && messageId) {
    const taskId = result?.taskId ?? dispatch.taskId;
    return { rootMessageId, agentId, serverId, messageId, taskId: optionalId(taskId) };
  }
}

function optionalId(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

type AddCandidate = (root: string | undefined, candidate: Candidate) => void;
function promptIds(item: UserMessageItem) {
  return [item.messageId, item.clientMessageId, item.id].filter((id) => id !== undefined);
}

interface DispatchLink {
  root: string;
  taskId?: string;
  reportIds?: readonly string[];
}

type Dispatch = TimelineSubagent & {
  links: DispatchLink[];
  promptRoots: Set<string>;
};

function eventKey(target: TimelineSubagent, messageId: string) {
  return JSON.stringify([target.serverId, target.agentId, messageId]);
}

function recordDispatch(
  dispatches: Map<string, Dispatch>,
  target: TimelineSubagent,
  messageId: string,
  link: DispatchLink,
  promptRoot?: string,
) {
  const key = eventKey(target, messageId);
  let dispatch = dispatches.get(key);
  if (!dispatch) {
    dispatch = { ...target, links: [], promptRoots: new Set() };
    dispatches.set(key, dispatch);
  }
  dispatch.title ??= target.title;
  dispatch.links.push(link);
  if (promptRoot) dispatch.promptRoots.add(promptRoot);
}

function indexTimelineRows(timeline: readonly (readonly StreamItem[])[]) {
  const promptsByTurn = new Map<string, UserMessageItem[]>();
  const positionedPrompts: { turnId: string; epoch: string; seq: number }[] = [];
  const tools: ToolCallItem[] = [];
  for (const rows of timeline) {
    for (const item of rows) {
      if (item.kind === "user_message" && !item.sender && item.turnId) {
        let prompts = promptsByTurn.get(item.turnId);
        if (!prompts) promptsByTurn.set(item.turnId, (prompts = []));
        prompts.push(item);
        if (item.timelineCursor) {
          positionedPrompts.push({ turnId: item.turnId, ...item.timelineCursor });
        }
      } else if (item.kind === "tool_call") {
        tools.push(item);
      }
    }
  }
  return { promptsByTurn, positionedPrompts, tools };
}

function resolveDispatchPrompt(
  item: ToolCallItem,
  prompts: readonly UserMessageItem[],
  coverage: TimelineCursor | undefined,
  positionedPrompts: ReturnType<typeof indexTimelineRows>["positionedPrompts"],
) {
  const end = item.timelineCursor;
  if (!end || coverage?.epoch !== end.epoch) return;
  const toolStart = item.toolStartCursor;
  const knownStart = toolStart?.epoch === end.epoch && toolStart.seq <= end.seq;
  const dispatchSeq = knownStart ? toolStart.seq : end.seq;
  const matches = new Map<string, number>();
  for (const prompt of prompts) {
    const cursor = prompt.timelineCursor;
    if (!cursor || cursor.epoch !== end.epoch || cursor.seq >= dispatchSeq) continue;
    matches.set(prompt.messageId ?? prompt.clientMessageId ?? prompt.id, cursor.seq);
  }
  if (matches.size !== 1) return;
  const match = matches.entries().next().value;
  if (!match) return;
  const [promptRoot, promptSeq] = match;
  // The tool start rules out later prompts. Coverage must also rule out missing earlier prompts.
  const covered = [coverage, ...(coverage.retainedRanges ?? [])].some(
    ({ startSeq, endSeq, turnBoundarySeq }) =>
      startSeq <= promptSeq &&
      end.seq <= endSeq &&
      (startSeq <= 1 ||
        (turnBoundarySeq !== undefined &&
          startSeq <= turnBoundarySeq &&
          turnBoundarySeq <= promptSeq) ||
        positionedPrompts.some(
          ({ turnId, epoch, seq }) =>
            turnId !== item.turnId && epoch === end.epoch && startSeq <= seq && seq < promptSeq,
        )),
  );
  return covered ? promptRoot : undefined;
}

function collectTimelineEvidence(
  timeline: readonly (readonly StreamItem[])[],
  dispatches: Map<string, Dispatch>,
  coverage: TimelineCursor | undefined,
) {
  const { promptsByTurn, positionedPrompts, tools } = indexTimelineRows(timeline);
  const reports: ToolCallItem[] = [];
  for (const item of tools) {
    if (item.payload.source === "agent" && item.payload.data.agentMessage) reports.push(item);
    const receipt = readDispatch(item);
    if (!receipt || !item.turnId) continue;
    const promptRoot = resolveDispatchPrompt(
      item,
      promptsByTurn.get(item.turnId) ?? [],
      coverage,
      positionedPrompts,
    );
    if (!promptRoot) continue;
    const { rootMessageId, messageId, taskId, agentId, serverId } = receipt;
    recordDispatch(
      dispatches,
      { agentId, serverId },
      messageId,
      { root: rootMessageId, taskId },
      promptRoot,
    );
  }
  return reports;
}

function anchorRootId(anchor: TopicAnchorSummary) {
  return (
    anchor.rootMessageId ??
    (anchor.topicKey.startsWith("msg:") ? anchor.topicKey.slice(4) : undefined)
  );
}

function collectAnchorEvidence(
  anchors: readonly TopicAnchorSummary[],
  tasks: ReadonlyMap<string, WorkspaceTaskSummary>,
  dispatches: Map<string, Dispatch>,
) {
  const rootsByTask = new Map<string, string | null>();
  for (const anchor of anchors) {
    const anchorRoot = anchorRootId(anchor);
    if (anchor.taskId && anchorRoot) {
      const previous = rootsByTask.get(anchor.taskId);
      rootsByTask.set(
        anchor.taskId,
        previous === undefined || previous === anchorRoot ? anchorRoot : null,
      );
    }
    const task = anchor.taskId ? tasks.get(anchor.taskId) : undefined;
    const root = anchorRoot ?? task?.rootMessageId;
    if (!root) continue;
    for (const { agentId, serverId, title, messageId, reportIds, taskId } of anchor.delegations ??
      []) {
      recordDispatch(dispatches, { agentId, serverId, title }, messageId, {
        root,
        taskId: taskId ?? anchor.taskId,
        reportIds,
      });
    }
  }
  return rootsByTask;
}

type RootsByKey = Map<string, Set<string>>;

function addRoot(index: RootsByKey, key: string, root: string) {
  let roots = index.get(key);
  if (!roots) index.set(key, (roots = new Set()));
  roots.add(root);
}

function onlyRoot(roots: Set<string> | undefined): string | undefined {
  if (roots?.size === 1) return roots.values().next().value;
}

function memberKey(root: string, taskId: string | undefined, target: TimelineSubagent) {
  return JSON.stringify([root, taskId, target.serverId, target.agentId]);
}

function indexDispatches(dispatches: ReadonlyMap<string, Dispatch>, add: AddCandidate) {
  const memberRoots: RootsByKey = new Map();
  const reportRoots: RootsByKey = new Map();
  const dispatchRoots = new Map<string, string>();
  for (const [key, { agentId, serverId, title, promptRoots, links }] of dispatches) {
    const target = { agentId, serverId, ...(title ? { title } : {}) };
    // Anchors and reports identify the dispatch, but their root can be inherited.
    const root = onlyRoot(promptRoots);
    if (!root) continue;
    dispatchRoots.set(key, root);
    add(root, target);
    const taskIds = new Set(links.map((link) => link.taskId).filter((id) => id !== undefined));
    for (const link of links) {
      const taskId =
        link.taskId ?? (taskIds.size === 1 ? taskIds.values().next().value : undefined);
      addRoot(memberRoots, memberKey(link.root, taskId, target), root);
      if (root === link.root) addRoot(memberRoots, memberKey(root, undefined, target), root);
      for (const id of link.reportIds ?? []) addRoot(reportRoots, eventKey(target, id), root);
    }
  }
  return { dispatchRoots, memberRoots, reportRoots };
}

function indexAnchorLeads(
  anchors: readonly TopicAnchorSummary[],
  tasks: ReadonlyMap<string, WorkspaceTaskSummary>,
  serverId: string,
  indexes: ReturnType<typeof indexDispatches>,
  add: AddCandidate,
  addMember: (root: string, taskId: string | undefined, candidate: Candidate) => void,
) {
  for (const anchor of anchors) {
    if (!anchor.leadAgentId || (anchor.taskId && tasks.has(anchor.taskId))) continue;
    const target = { agentId: anchor.leadAgentId, serverId: anchor.leadServerId ?? serverId };
    const roots = new Set<string>();
    for (const dispatch of anchor.delegations ?? []) {
      if (dispatch.agentId !== target.agentId || dispatch.serverId !== target.serverId) continue;
      const root = indexes.dispatchRoots.get(eventKey(target, dispatch.messageId));
      if (root) roots.add(root);
    }
    if (roots.size > 0) {
      for (const root of roots) add(root, { ...target, lead: true });
    } else {
      const root = anchorRootId(anchor);
      if (root) addMember(root, anchor.taskId, { ...target, lead: true });
    }
  }
}

function indexTaskMembers(
  tasks: readonly WorkspaceTaskSummary[],
  rootsByTask: ReadonlyMap<string, string | null>,
  serverId: string,
  addMember: (root: string, taskId: string | undefined, candidate: Candidate) => void,
) {
  for (const task of tasks) {
    const root = task.rootMessageId ?? rootsByTask.get(task.taskId);
    if (!root) continue;
    if (task.leadAgentId) {
      addMember(root, task.taskId, {
        agentId: task.leadAgentId,
        serverId: task.leadServerId ?? serverId,
        lead: true,
      });
    }
    for (const participant of task.participants) {
      addMember(root, task.taskId, {
        agentId: participant.agentId,
        serverId: participant.serverId ?? serverId,
      });
    }
  }
}

function indexReports(
  reports: readonly ToolCallItem[],
  serverId: string,
  indexes: ReturnType<typeof indexDispatches>,
  add: AddCandidate,
) {
  for (const { payload } of reports) {
    if (payload.source !== "agent" || !payload.data.agentMessage) continue;
    const { sender } = payload.data.agentMessage;
    const target = {
      agentId: sender.id,
      serverId: sender.serverId ?? serverId,
      title: sender.title,
    };
    const prefix = "paseo-agent-message:";
    const { callId } = payload.data;
    const reportId = callId.startsWith(prefix) ? callId.slice(prefix.length) : undefined;
    const explicitRoots = reportId
      ? indexes.reportRoots.get(eventKey(target, reportId))
      : undefined;
    add(onlyRoot(explicitRoots), target);
  }
}

function createCandidateIndex(
  serverId: string,
  mainAgentId: string,
  anchors: readonly TopicAnchorSummary[],
) {
  const byRoot = new Map<string, Candidates>();
  const titles = new Map<string, string>();
  for (const anchor of anchors) {
    if (anchor.leadAgentId && anchor.leadTitle) {
      titles.set(
        timelineSubagentKey({
          agentId: anchor.leadAgentId,
          serverId: anchor.leadServerId ?? serverId,
        }),
        anchor.leadTitle,
      );
    }
  }
  const add: AddCandidate = (root, candidate) => {
    if (!root || (candidate.serverId === serverId && candidate.agentId === mainAgentId)) return;
    let candidates = byRoot.get(root);
    if (!candidates) byRoot.set(root, (candidates = new Map()));
    const title = candidate.title ?? titles.get(timelineSubagentKey(candidate));
    addCandidate(candidates, title ? { ...candidate, title } : candidate);
  };
  return { byRoot, add };
}

export function indexTimelineSubagents({
  serverId,
  workspaceId,
  mainAgentId,
  anchors = [],
  tasks = [],
  timeline,
  coverage,
}: {
  serverId: string;
  workspaceId?: string | null;
  mainAgentId: string;
  anchors?: readonly TopicAnchorSummary[];
  tasks?: readonly WorkspaceTaskSummary[];
  timeline: readonly (readonly StreamItem[])[];
  coverage?: TimelineCursor;
}): ReadonlyMap<string, Candidates> {
  const scopedAnchors = anchors.filter(
    (anchor) => anchor.workspaceId === workspaceId && anchor.mainAgentId === mainAgentId,
  );
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const dispatches = new Map<string, Dispatch>();
  const rootsByTask = collectAnchorEvidence(scopedAnchors, taskById, dispatches);
  const reports = collectTimelineEvidence(timeline, dispatches, coverage);
  const { byRoot, add } = createCandidateIndex(serverId, mainAgentId, scopedAnchors);
  const indexes = indexDispatches(dispatches, add);

  function addMember(root: string, taskId: string | undefined, candidate: Candidate) {
    const roots = indexes.memberRoots.get(memberKey(root, taskId, candidate));
    for (const placement of roots ?? []) add(placement, candidate);
  }

  indexAnchorLeads(scopedAnchors, taskById, serverId, indexes, add, addMember);
  indexTaskMembers(tasks, rootsByTask, serverId, addMember);
  indexReports(reports, serverId, indexes, add);
  return byRoot;
}

type SubagentIndexInput = Parameters<typeof indexTimelineSubagents>[0];
const EMPTY_SUBAGENT_INDEX_HEAD: readonly StreamItem[] = [];

export function useTimelineSubagentIndex({
  active,
  enabled,
  serverId,
  workspaceId,
  mainAgentId,
  anchors,
  tasks,
  coverage,
  tail,
  head = EMPTY_SUBAGENT_INDEX_HEAD,
}: Omit<SubagentIndexInput, "timeline"> & {
  active: boolean;
  enabled: boolean | undefined;
  tail: readonly StreamItem[];
  head?: readonly StreamItem[];
}) {
  const retained = useRef({ anchors, tasks, coverage });
  if (active) retained.current = { anchors, tasks, coverage };
  const {
    anchors: retainedAnchors,
    tasks: retainedTasks,
    coverage: retainedCoverage,
  } = retained.current;
  return useMemo(
    () =>
      enabled && serverId
        ? indexTimelineSubagents({
            serverId,
            workspaceId,
            mainAgentId,
            anchors: retainedAnchors,
            tasks: retainedTasks,
            coverage: retainedCoverage,
            timeline: [tail, head],
          })
        : undefined,
    [
      enabled,
      serverId,
      workspaceId,
      mainAgentId,
      retainedAnchors,
      retainedTasks,
      retainedCoverage,
      tail,
      head,
    ],
  );
}

export function resolveTimelineSubagentAction(
  byRootMessageId: ReturnType<typeof indexTimelineSubagents>,
  item: UserMessageItem,
): TimelineSubagentActionTarget | undefined {
  if (item.sender) return;
  const candidates: Candidates = new Map();
  // The message's own IDs can name this turn. Its inherited topic root can name an older one.
  for (const id of new Set(promptIds(item))) {
    for (const candidate of byRootMessageId.get(id)?.values() ?? []) {
      addCandidate(candidates, candidate);
    }
  }
  const targets = [...candidates.values()];
  const leads = targets.filter((target) => target.lead);
  if (targets.length === 1) return { kind: "open", target: targets[0]! };
  if (leads.length === 1) return { kind: "open", target: leads[0]! };
  if (targets.length > 1) return { kind: "choose", targets };
}

export function describeTimelineSubagentOptions(
  targets: readonly TimelineSubagent[],
  titles: readonly string[],
  hostLabels: ReadonlyMap<string, string>,
): (string | undefined)[] {
  const byTitle = new Map<string, TimelineSubagent[]>();
  for (const [index, target] of targets.entries()) {
    const title = titles[index];
    let matching = byTitle.get(title);
    if (!matching) byTitle.set(title, (matching = []));
    matching.push(target);
  }
  const hostName = ({ serverId }: TimelineSubagent) => hostLabels.get(serverId)?.trim() || serverId;
  return targets.map((target, index) => {
    const peers = byTitle.get(titles[index]);
    if (!peers || peers.length === 1) return;
    const host = hostName(target);
    const sameLabel = peers.filter((peer) => hostName(peer) === host);
    if (sameLabel.length === 1) return host;
    const sharedHostLabel = sameLabel.some((peer) => peer.serverId !== target.serverId);
    const hostDescription = sharedHostLabel ? `${host} (${target.serverId})` : host;
    const sameHost = sameLabel.filter((peer) => peer.serverId === target.serverId);
    if (sameHost.length === 1) return hostDescription;
    return `${hostDescription} · ${distinctAgentSuffix(target, sameHost)}`;
  });
}

function distinctAgentSuffix(target: TimelineSubagent, peers: readonly TimelineSubagent[]) {
  for (let length = 8; length < target.agentId.length; length++) {
    const suffix = target.agentId.slice(-length);
    if (peers.every((peer) => peer === target || !peer.agentId.endsWith(suffix))) {
      return `…${suffix}`;
    }
  }
  return target.agentId;
}
