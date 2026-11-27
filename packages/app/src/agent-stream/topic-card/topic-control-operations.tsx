import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlInputReceipt,
  TopicControlTurn,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { AdaptiveTextInput } from "@/components/adaptive-text-input";
import { Button } from "@/components/ui/button";
import { generateMessageId } from "@/types/stream";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  queueVerifiedTopicInput,
  resolveTopicRoute,
  sameTopicScope,
  sameTopicTurn,
} from "./topic-control-actions";

type Delegation = TopicControlView["delegations"][number];
type Feedback =
  | "accepted"
  | "stopped"
  | "stale"
  | "denied"
  | "unknown"
  | "conflict"
  | "unavailable"
  | "target_changed"
  | "steer_unavailable"
  | "withdrawn"
  | "already_withdrawn"
  | "too_late";

export async function stopExactTopicTurn(
  client: Pick<DaemonClient, "stopWorkspaceTopicControl">,
  view: TopicControlView,
  delegation: Delegation,
  turn: TopicControlTurn,
  confirm: () => Promise<boolean>,
  getCurrent: () => TopicControlView | undefined,
) {
  if (!(await confirm())) return null;
  const current = getCurrent();
  const target = current?.delegations.find(
    ({ delegationId }) => delegationId === delegation.delegationId,
  );
  if (
    !current ||
    !sameTopicScope(view.scope, current.scope) ||
    !target?.turn ||
    (target.state !== "running" && target.state !== "waiting_permission") ||
    !sameTopicTurn(turn, target.turn)
  )
    return "stale";
  return (
    await client.stopWorkspaceTopicControl({
      ...view.scope,
      delegationId: delegation.delegationId,
      expectedTurnId: turn.turnId,
      expectedSessionGeneration: turn.sessionGeneration,
      clientMessageId: generateMessageId(),
      confirmed: true,
    })
  ).result.status;
}

interface Correction {
  delegation: Delegation;
  turn: TopicControlTurn;
  authority?: AbortSignal;
}

function isLiveTopicTurn(
  control: TopicControlView | undefined,
  expected: TopicControlView,
  delegationId: string,
  turn: TopicControlTurn,
) {
  if (!control || !sameTopicScope(expected.scope, control.scope)) return false;
  const actual = control.delegations.find((entry) => entry.delegationId === delegationId);
  return Boolean(
    actual?.turn &&
    (actual.state === "running" || actual.state === "waiting_permission") &&
    sameTopicTurn(turn, actual.turn),
  );
}

async function queueCorrectionForTurn(
  client: Pick<
    DaemonClient,
    "resolveWorkspaceTopicControlTarget" | "sendWorkspaceTopicControlInput"
  >,
  view: TopicControlView,
  correction: Correction,
  text: string,
  operationId: (key: readonly unknown[]) => string,
  authority: AbortSignal | undefined,
  confirmUpgrade: (() => Promise<boolean>) | undefined,
  onQueued: () => void,
  stillCurrent: () => boolean,
): Promise<Feedback | null> {
  if (confirmUpgrade && !(await confirmUpgrade())) return null;
  if (authority?.aborted || !stillCurrent()) return "stale";

  const { delegation, turn } = correction;
  const route = await resolveTopicRoute(client, view.scope, "queue", delegation.delegationId);
  if (!route?.turn || !sameTopicTurn(route.turn, turn) || !stillCurrent()) return "stale";
  const receipt = await queueVerifiedTopicInput(
    client,
    route,
    {
      clientMessageId: operationId([
        "queue-correction",
        view.scope,
        delegation.delegationId,
        turn,
        text,
      ]),
      text,
    },
    delegation.delegationId,
    authority,
    turn,
  );
  if (authority?.aborted) return "stale";
  onQueued();
  if (!confirmUpgrade) return "accepted";
  if (receipt.deliveryState !== "queued") return "too_late";

  const upgrade = await resolveTopicRoute(
    client,
    view.scope,
    "interrupt_confirmed",
    delegation.delegationId,
  );
  if (authority?.aborted || !stillCurrent() || !upgrade?.turn || !sameTopicTurn(upgrade.turn, turn))
    return "stale";
  const { result } = await client.sendWorkspaceTopicControlInput({
    ...upgrade.scope,
    delegationId: upgrade.delegationId,
    routeRevision: upgrade.routeRevision,
    intent: "interrupt_confirmed",
    clientMessageId: operationId(["interrupt", receipt.operationId, turn]),
    queuedOperationId: receipt.operationId,
    expectedTurnId: turn.turnId,
    expectedSessionGeneration: turn.sessionGeneration,
  });
  return result.status;
}

function operationConfirmationKey(interrupts: boolean, queueFirst: boolean) {
  if (queueFirst) return "topicWorkbench.control.queueThenInterruptConfirm";
  return interrupts
    ? "topicWorkbench.control.interruptConfirm"
    : "topicWorkbench.control.stopConfirm";
}

function visibleOperationFeedback(
  feedback: { result: Feedback; authority?: AbortSignal } | undefined,
  authority?: AbortSignal,
) {
  if (!feedback || feedback.authority !== authority || authority?.aborted) return undefined;
  return feedback.result;
}

export function TopicControlOperations({
  client,
  control,
  observedControl,
  topicTitle,
  active,
  refresh,
  controlSignal,
}: {
  client: DaemonClient | null;
  control: TopicControlView | undefined;
  observedControl: TopicControlView | undefined;
  topicTitle: string;
  active: boolean;
  controlSignal?: AbortSignal;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const [correction, setCorrection] = useState<Correction>();
  const [canFallback, setCanFallback] = useState(false);
  const [draft, setDraft] = useState("");
  const [feedbackResult, setFeedback] = useState<{ result: Feedback; authority?: AbortSignal }>();
  const feedback = visibleOperationFeedback(feedbackResult, controlSignal);
  const [pending, setPending] = useState(false);
  const current = useRef(control);
  // Queue admission can announce a refresh before it returns the receipt. Carry the
  // observed turn through that refresh, and recheck the host route before upgrading.
  current.current = active ? observedControl : undefined;
  const lock = useRef(false);
  const operationIds = useRef(new Map<string, string>());
  const operationId = useCallback((key: readonly unknown[]) => {
    const signature = JSON.stringify(key);
    const previous = operationIds.current.get(signature);
    if (previous) return previous;
    const next = generateMessageId();
    operationIds.current.set(signature, next);
    return next;
  }, []);

  const run = useCallback(
    async (operation: () => Promise<Feedback | null>) => {
      if (lock.current || controlSignal?.aborted) return;
      lock.current = true;
      setPending(true);
      try {
        const result = await operation();
        if (result && !controlSignal?.aborted) {
          setFeedback({ result, authority: controlSignal });
          refresh();
        }
      } catch {
        if (!controlSignal?.aborted) {
          setFeedback({ result: "unknown", authority: controlSignal });
          refresh();
        }
      } finally {
        lock.current = false;
        setPending(false);
      }
    },
    [controlSignal, refresh],
  );

  const live = control?.delegations.filter(
    (entry) => entry.turn && (entry.state === "running" || entry.state === "waiting_permission"),
  );
  const confirm = useCallback(
    (turn: TopicControlTurn, interrupts: boolean, queueFirst = false) =>
      confirmDialog({
        title: t(interrupts ? "topicWorkbench.control.interrupt" : "topicWorkbench.control.stop"),
        message: t(operationConfirmationKey(interrupts, queueFirst), {
          topic: topicTitle,
          agent: turn.targetAgentId,
          host: turn.targetServerId,
          turn: turn.turnId,
        }),
        confirmLabel: t(
          interrupts ? "topicWorkbench.control.interrupt" : "topicWorkbench.control.stop",
        ),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      }),
    [t, topicTitle],
  );

  const withdraw = useCallback(
    (view: TopicControlView, receipt: TopicControlInputReceipt) => {
      if (!client) return;
      void run(
        async () =>
          (
            await client.withdrawWorkspaceTopicControlInput({
              ...view.scope,
              delegationId: receipt.delegationId,
              clientMessageId: operationId(["withdraw", receipt.operationId, receipt.revision]),
              queuedOperationId: receipt.operationId,
              expectedRevision: receipt.revision,
            })
          ).result.status,
      );
    },
    [client, operationId, run],
  );

  const interrupt = useCallback(
    (view: TopicControlView, receipt: TopicControlInputReceipt, turn: TopicControlTurn) => {
      if (!client) return;
      void run(async () => {
        const route = await resolveTopicRoute(
          client,
          view.scope,
          "interrupt_confirmed",
          receipt.delegationId,
        );
        if (!route?.turn || !sameTopicTurn(route.turn, turn)) return "stale";
        if (!(await confirm(turn, true))) return null;
        const actual = current.current?.inputs.find(
          (input) => input.operationId === receipt.operationId,
        );
        if (
          controlSignal?.aborted ||
          actual?.deliveryState !== "queued" ||
          actual.revision !== receipt.revision ||
          !isLiveTopicTurn(current.current, view, receipt.delegationId, turn)
        )
          return "stale";
        return (
          await client.sendWorkspaceTopicControlInput({
            ...route.scope,
            delegationId: route.delegationId,
            routeRevision: route.routeRevision,
            intent: "interrupt_confirmed",
            clientMessageId: operationId(["interrupt", receipt.operationId, turn]),
            queuedOperationId: receipt.operationId,
            expectedTurnId: turn.turnId,
            expectedSessionGeneration: turn.sessionGeneration,
          })
        ).result.status;
      });
    },
    [client, confirm, controlSignal, operationId, run],
  );

  const submitCorrectionFallback = useCallback(
    (upgrade: boolean) => {
      if (!client || !correction) return;
      const view = current.current;
      if (!view) return;
      const stillCurrent = () =>
        isLiveTopicTurn(current.current, view, correction.delegation.delegationId, correction.turn);
      void run(() =>
        queueCorrectionForTurn(
          client,
          view,
          correction,
          draft.trim(),
          operationId,
          controlSignal,
          upgrade ? () => confirm(correction.turn, true, true) : undefined,
          () => {
            operationIds.current.clear();
            setDraft("");
            setCorrection(undefined);
          },
          stillCurrent,
        ),
      );
    },
    [client, confirm, controlSignal, correction, draft, operationId, run],
  );
  const handleQueueCorrection = useCallback(
    () => submitCorrectionFallback(false),
    [submitCorrectionFallback],
  );
  const handleInterruptCorrection = useCallback(
    () => submitCorrectionFallback(true),
    [submitCorrectionFallback],
  );

  const handleSteer = useCallback(() => {
    if (!client) return;
    void run(async () => {
      const view = current.current;
      if (!view || !correction) return "stale";
      const route = await resolveTopicRoute(
        client,
        view.scope,
        "steer",
        correction.delegation.delegationId,
      );
      if (!route) {
        setCanFallback(true);
        return "steer_unavailable";
      }
      if (
        !route.turn ||
        !sameTopicTurn(route.turn, correction.turn) ||
        !isLiveTopicTurn(
          current.current,
          view,
          correction.delegation.delegationId,
          correction.turn,
        ) ||
        controlSignal?.aborted
      ) {
        setCanFallback(true);
        return "stale";
      }
      setCanFallback(true);
      const { result } = await client.sendWorkspaceTopicControlInput({
        ...route.scope,
        delegationId: route.delegationId,
        routeRevision: route.routeRevision,
        intent: "steer",
        clientMessageId: operationId([
          "steer",
          correction.delegation.delegationId,
          correction.turn,
          draft.trim(),
        ]),
        expectedTurnId: correction.turn.turnId,
        expectedSessionGeneration: correction.turn.sessionGeneration,
        text: draft.trim(),
      });
      if (result.status === "accepted" && !controlSignal?.aborted) {
        operationIds.current.clear();
        setDraft("");
        setCorrection(undefined);
      }
      return result.status;
    });
  }, [client, controlSignal, correction, draft, operationId, run]);

  const handleStop = useCallback(
    (view: TopicControlView, entry: Delegation, turn: TopicControlTurn) => {
      if (!client) return;
      void run(() =>
        stopExactTopicTurn(
          client,
          view,
          entry,
          turn,
          () => confirm(turn, false),
          () => (controlSignal?.aborted ? undefined : current.current),
        ),
      );
    },
    [client, confirm, controlSignal, run],
  );
  const showCorrection = useCallback(
    (delegation: Delegation, turn: TopicControlTurn) => {
      setCanFallback(false);
      setCorrection({ delegation, turn, authority: controlSignal });
    },
    [controlSignal],
  );
  const closeCorrection = useCallback(() => setCorrection(undefined), []);
  const header = useMemo(() => ({ title: t("topicWorkbench.control.steer") }), [t]);
  const disableCorrection = pending || !draft.trim() || !control;
  if (!client) return null;

  return (
    <View style={styles.section}>
      {control &&
        live?.map((entry) =>
          entry.turn ? (
            <TopicLiveTurn
              key={entry.delegationId}
              view={control}
              entry={entry}
              turn={entry.turn}
              pending={pending}
              showCorrection={showCorrection}
              stop={handleStop}
            />
          ) : null,
        )}
      {control?.inputs.map((receipt) => (
        <TopicInputReceipt
          key={receipt.operationId}
          view={control}
          receipt={receipt}
          turn={live?.find(({ delegationId }) => delegationId === receipt.delegationId)?.turn}
          pending={pending}
          withdraw={withdraw}
          interrupt={interrupt}
        />
      ))}
      {feedback && active ? (
        <Text style={styles.meta} accessibilityLiveRegion="polite">
          {t(`topicWorkbench.control.feedback.${feedback}`)}
        </Text>
      ) : null}
      {correction && correction.authority === controlSignal && !controlSignal?.aborted && active ? (
        <AdaptiveModalSheet visible onClose={closeCorrection} header={header}>
          <View style={styles.section}>
            <Text style={styles.meta}>
              {t("topicWorkbench.control.turnSource", {
                agent: correction.turn.targetAgentId,
                host: correction.turn.targetServerId,
                turn: correction.turn.turnId,
              })}
            </Text>
            <AdaptiveTextInput
              initialValue={draft}
              onChangeText={setDraft}
              multiline
              editable={!pending}
              placeholder={t("topicWorkbench.control.correctionPlaceholder")}
            />
            {feedback ? (
              <Text style={styles.meta}>{t(`topicWorkbench.control.feedback.${feedback}`)}</Text>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={disableCorrection}
              onPress={handleSteer}
            >
              {t("topicWorkbench.control.steer")}
            </Button>
            {canFallback ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disableCorrection}
                  onPress={handleQueueCorrection}
                >
                  {t("topicWorkbench.control.queueCorrection")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disableCorrection}
                  onPress={handleInterruptCorrection}
                >
                  {t("topicWorkbench.control.queueThenInterrupt")}
                </Button>
              </>
            ) : null}
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </View>
  );
}

function TopicLiveTurn({
  view,
  entry,
  turn,
  pending,
  showCorrection,
  stop,
}: {
  view: TopicControlView;
  entry: Delegation;
  turn: TopicControlTurn;
  pending: boolean;
  showCorrection: (delegation: Delegation, turn: TopicControlTurn) => void;
  stop: (view: TopicControlView, delegation: Delegation, turn: TopicControlTurn) => void;
}) {
  const { t } = useTranslation();
  const handleCorrection = useCallback(
    () => showCorrection(entry, turn),
    [entry, showCorrection, turn],
  );
  const handleStop = useCallback(() => stop(view, entry, turn), [entry, stop, turn, view]);
  return (
    <View style={styles.section}>
      <Text style={styles.meta}>
        {t("topicWorkbench.control.turnSource", {
          agent: turn.targetAgentId,
          host: turn.targetServerId,
          turn: turn.turnId,
        })}
      </Text>
      <View style={styles.actions}>
        {entry.state === "running" ? (
          <Button size="sm" variant="outline" disabled={pending} onPress={handleCorrection}>
            {t("topicWorkbench.control.steer")}
          </Button>
        ) : null}
        <Button size="sm" variant="outline" disabled={pending} onPress={handleStop}>
          {t("topicWorkbench.control.stop")}
        </Button>
      </View>
    </View>
  );
}

function TopicInputReceipt({
  view,
  receipt,
  turn,
  pending,
  withdraw,
  interrupt,
}: {
  view: TopicControlView;
  receipt: TopicControlInputReceipt;
  turn?: TopicControlTurn;
  pending: boolean;
  withdraw: (view: TopicControlView, receipt: TopicControlInputReceipt) => void;
  interrupt: (
    view: TopicControlView,
    receipt: TopicControlInputReceipt,
    turn: TopicControlTurn,
  ) => void;
}) {
  const { t } = useTranslation();
  const handleWithdraw = useCallback(() => withdraw(view, receipt), [receipt, view, withdraw]);
  const handleInterrupt = useCallback(() => {
    if (turn) interrupt(view, receipt, turn);
  }, [interrupt, receipt, turn, view]);
  return (
    <View style={styles.section} testID={`topic-control-receipt-${receipt.operationId}`}>
      <Text style={styles.meta} accessibilityLiveRegion="polite">
        {t("topicWorkbench.control.receipt", {
          state: t(`topicWorkbench.control.deliveryState.${receipt.deliveryState}`),
          agent: receipt.recipient.targetAgentId,
          host: receipt.recipient.targetServerId,
        })}
      </Text>
      {receipt.reason ? <Text style={styles.meta}>{receipt.reason}</Text> : null}
      {receipt.deliveryState === "queued" ? (
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" disabled={pending} onPress={handleWithdraw}>
            {t("topicWorkbench.control.withdraw")}
          </Button>
          {turn ? (
            <Button size="sm" variant="outline" disabled={pending} onPress={handleInterrupt}>
              {t("topicWorkbench.control.interrupt")}
            </Button>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
