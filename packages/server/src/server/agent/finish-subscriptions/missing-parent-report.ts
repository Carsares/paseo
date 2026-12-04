import type { Logger } from "pino";
import type { AgentMessageDelivery, AgentPromptSource } from "../agent-messages/index.js";
import { AgentTurnBusyError, QueuedAgentMessageWithdrawnError } from "../agent-prompt.js";

interface ReportAddress {
  childAgentId: string;
  callerAgentId: string;
  callerServerId?: string;
}
export type ExplicitParentDispatch = Pick<ReportAddress, "childAgentId" | "callerAgentId"> & {
  messageId: string;
  turnId: string;
  runToken: string;
  /** Mark this dispatch as reported in its owning active slot. */
  markReported?(): void;
  /** Recheck the dispatch's ownership and any durable reports. */
  readUnreported(): Promise<{ taskId?: string; rootMessageId?: string } | undefined>;
};
export type ExplicitParentDispatchTerminal = "ended" | "canceled" | "closed";

export interface MissingParentReportObservation {
  active(childAgentId: string): readonly ExplicitParentDispatch[];
  parentAwaitingPermission(callerAgentId: string): boolean;
  isCoordinating?(childAgentId: string, callerAgentId: string): boolean;
  subscribeAgentState?(notify: () => void): () => void;
  subscribe(
    terminal: (dispatch: ExplicitParentDispatch, reason: ExplicitParentDispatchTerminal) => void,
  ): () => void;
}

interface PendingReminder {
  dispatch: ExplicitParentDispatch;
  reason: ExplicitParentDispatchTerminal;
  waitingForDescendants?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  stop?: ReturnType<NonNullable<AgentMessageDelivery["captureStopSince"]>>;
  source?: AgentPromptSource;
}

export function createMissingParentReports(input: {
  observation: MissingParentReportObservation;
  messages(): AgentMessageDelivery;
  serialize(action: () => Promise<void>): Promise<void>;
  serverId: string;
  logger: Logger;
  graceMs: number;
}) {
  const pending = new Map<string, PendingReminder>();
  const reported = new WeakSet<ExplicitParentDispatch>();
  const terminal = new WeakSet<ExplicitParentDispatch>();
  let unsubscribe: (() => void) | undefined;
  let unsubscribeState: (() => void) | undefined;
  let closed = false;

  function clear(key: string, entry: PendingReminder, withdraw = false) {
    if (pending.get(key) !== entry) return;
    pending.delete(key);
    clearTimeout(entry.timer);
    entry.stop?.release();
    if (withdraw && entry.source) {
      input.messages().withdrawPending(entry.dispatch.callerAgentId, (s) => s === entry.source, {
        withdrawIfReturned: true,
      });
    }
  }

  function assertUnreported(dispatch: ExplicitParentDispatch) {
    if (closed || reported.has(dispatch)) throw new QueuedAgentMessageWithdrawnError();
  }

  async function enqueueReminder(entry: PendingReminder, reason: ExplicitParentDispatchTerminal) {
    const { dispatch, stop } = entry;
    const { childAgentId, callerAgentId, messageId, turnId } = dispatch;
    if (closed || reported.has(dispatch)) return;
    const topic = await dispatch.readUnreported();
    if (!topic || closed || reported.has(dispatch)) return;
    const messages = input.messages();
    const wake = await messages.prepareMissingParentReportWake?.({
      recipientId: callerAgentId,
      ...topic,
    });
    if (closed || reported.has(dispatch) || wake?.archiveExpired()) return;
    const source: AgentPromptSource = {
      kind: "agent-notification",
      agentId: childAgentId,
      serverId: input.serverId,
      event: reason === "ended" ? "finished" : "closed",
      ...topic,
    };
    const outcome = {
      ended: "ended its turn",
      canceled: "had its turn canceled",
      closed: "was closed during its turn",
    }[reason];
    const mayWake = () =>
      !isCoordinating(entry) &&
      !stop?.isHeld() &&
      !input.observation.parentAwaitingPermission(callerAgentId) &&
      (wake?.mayWake() ?? true);
    const receipt = messages.enqueue({
      recipientId: callerAgentId,
      prompt: `Missing parent report: child ${childAgentId} ${outcome} without calling report_to_parent for dispatch ${messageId} (turn ${turnId}). No result was reported. Check the child's state before deciding whether to follow up.`,
      source,
      activeTurnBehavior: "queue",
      unarchive: false,
      heldAfterStop: stop?.isHeld(),
      allowAutopilotWake: mayWake,
      autopilotWorkspaceId: wake?.workspaceId,
      autopilotWakeExpired: wake?.archiveExpired,
      validateDispatch: async () => {
        assertUnreported(dispatch);
        await messages.validateParentOwnership?.({ callerAgentId, childAgentId });
        if (!(await dispatch.readUnreported())) throw new QueuedAgentMessageWithdrawnError();
        assertUnreported(dispatch);
        if (!mayWake()) throw new AgentTurnBusyError("The missing parent report wake is on hold");
      },
    });
    entry.source = source;
    entry.waitingForDescendants = isCoordinating(entry);
    return receipt;
  }

  function isCoordinating({ dispatch, reason }: PendingReminder) {
    return (
      reason === "ended" &&
      input.observation.isCoordinating?.(dispatch.childAgentId, dispatch.callerAgentId) === true
    );
  }

  function schedule(key: string, entry: PendingReminder) {
    const { dispatch, reason } = entry;
    const { childAgentId, callerAgentId, messageId, turnId } = dispatch;
    entry.waitingForDescendants = isCoordinating(entry);
    if (entry.waitingForDescendants) return;
    entry.timer = setTimeout(() => {
      void input
        .serialize(async () => {
          if (pending.get(key) !== entry) return;
          if (isCoordinating(entry)) {
            entry.waitingForDescendants = true;
            return;
          }
          const receipt = await enqueueReminder(entry, reason);
          if (!receipt) return clear(key, entry);
          const settled = () => clear(key, entry);
          void receipt.dispatched.then(settled, settled);
        })
        .catch((err: unknown) => {
          clear(key, entry);
          input.logger.warn(
            { err, callerAgentId, childAgentId, messageId, turnId },
            "Could not queue missing parent report reminder",
          );
        });
    }, input.graceMs);
    entry.timer.unref();
  }

  function observe(dispatch: ExplicitParentDispatch, reason: ExplicitParentDispatchTerminal) {
    if (closed || terminal.has(dispatch) || reported.has(dispatch)) return;
    const { childAgentId, callerAgentId, messageId, runToken } = dispatch;
    const key = JSON.stringify([childAgentId, callerAgentId, messageId, runToken]);
    if (pending.has(key)) return;
    terminal.add(dispatch);
    const entry: PendingReminder = {
      dispatch,
      reason,
      stop: input.messages().captureStopSince?.(callerAgentId),
    };
    pending.set(key, entry);
    schedule(key, entry);
  }

  return {
    start() {
      if (closed || unsubscribe) return;
      unsubscribe = input.observation.subscribe(observe);
      unsubscribeState = input.observation.subscribeAgentState?.(() => {
        for (const [key, entry] of pending) {
          const coordinating = isCoordinating(entry);
          if (entry.source) {
            const wasCoordinating = entry.waitingForDescendants;
            entry.waitingForDescendants = coordinating;
            if (wasCoordinating && !coordinating)
              input.messages().refreshRecipientWakeup?.(entry.dispatch.callerAgentId);
          } else if (entry.waitingForDescendants && !coordinating) {
            schedule(key, entry);
          }
        }
      });
    },
    close() {
      closed = true;
      unsubscribe?.();
      unsubscribeState?.();
      for (const [key, entry] of pending) clear(key, entry, true);
    },
    /** Bind when the report enters the service, before waiting for the durable write. */
    captureReport(
      address: ReportAddress,
      turnId: string | undefined,
      dispatchMessageId?: string,
      dispatchRunToken?: string,
    ): (() => void) | undefined {
      if (closed || address.callerServerId || !(dispatchRunToken ?? turnId)) return;
      const matches = (dispatch: ExplicitParentDispatch) =>
        dispatch.childAgentId === address.childAgentId &&
        dispatch.callerAgentId === address.callerAgentId &&
        (dispatchMessageId === undefined || dispatch.messageId === dispatchMessageId) &&
        (dispatchRunToken !== undefined
          ? dispatch.runToken === dispatchRunToken
          : dispatch.turnId === turnId || dispatch.runToken === turnId);
      const candidates = new Set<ExplicitParentDispatch>();
      for (const dispatch of input.observation.active(address.childAgentId)) {
        if (matches(dispatch)) candidates.add(dispatch);
      }
      for (const { dispatch } of pending.values()) if (matches(dispatch)) candidates.add(dispatch);
      if (candidates.size !== 1) return;
      const [dispatch] = candidates;
      if (!dispatch) return;
      return () => {
        if (reported.has(dispatch)) return;
        reported.add(dispatch);
        for (const [key, entry] of pending) {
          if (entry.dispatch === dispatch) clear(key, entry, true);
        }
        dispatch.markReported?.();
      };
    },
    hasPendingForCaller(callerAgentId: string) {
      return [...pending.values()].some(
        ({ dispatch, source }) => !source && dispatch.callerAgentId === callerAgentId,
      );
    },
  };
}
