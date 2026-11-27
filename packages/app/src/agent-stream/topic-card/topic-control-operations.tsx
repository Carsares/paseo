import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlInputReceipt,
  TopicControlTurn,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveTextInput } from "@/components/adaptive-text-input";
import { Button } from "@/components/ui/button";
import { generateMessageId } from "@/types/stream";
import { confirmDialog } from "@/utils/confirm-dialog";
import { isWeb } from "@/constants/platform";
import { TOUCH_TARGET } from "@/components/ui/control-sizing";
import {
  focusTopicControl,
  TopicControlSurface,
  useTopicControlCompactLayout,
} from "./topic-control-surface";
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
  opener: RefObject<View | null>;
}

interface RunConfirmation {
  title: string;
  message: string;
  finish: (accepted: boolean) => void;
  opener: RefObject<View | null>;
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
  const compact = useTopicControlCompactLayout();
  const [correction, setCorrection] = useState<Correction>();
  const [confirmation, setConfirmation] = useState<RunConfirmation>();
  const confirmationRef = useRef<RunConfirmation>(undefined);
  const cancelFocus = useRef<View>(null);
  const upgradeFocus = useRef<View>(null);
  const [canFallback, setCanFallback] = useState(false);
  const [draft, setDraft] = useState("");
  const [feedbackResult, setFeedback] = useState<{ result: Feedback; authority?: AbortSignal }>();
  const feedback = visibleOperationFeedback(feedbackResult, controlSignal);
  const [pending, setPending] = useState(false);
  const current = useRef(control);
  // Queue admission can announce a refresh before it returns the receipt. Carry the
  // observed turn through that refresh, and recheck the host route before upgrading.
  current.current = active ? observedControl : undefined;
  const scopeKey = observedControl
    ? JSON.stringify([
        observedControl.scope.workspaceId,
        observedControl.scope.mainAgentId,
        observedControl.scope.topicKey,
        observedControl.scope.taskId,
        observedControl.scope.rootMessageId,
      ])
    : undefined;
  const dismissConfirmation = useCallback((accepted: boolean, restoreFocus = true) => {
    const request = confirmationRef.current;
    if (!request) return;
    confirmationRef.current = undefined;
    setConfirmation(undefined);
    request.finish(accepted);
    if (restoreFocus) requestAnimationFrame(() => focusTopicControl(request.opener.current));
  }, []);
  useLayoutEffect(() => {
    setConfirmation(undefined);
    setCorrection(undefined);
    if (!active || controlSignal?.aborted) return;
    const revoke = () => {
      dismissConfirmation(false, false);
      setCorrection(undefined);
    };
    controlSignal?.addEventListener("abort", revoke, { once: true });
    return () => {
      controlSignal?.removeEventListener("abort", revoke);
      const request = confirmationRef.current;
      confirmationRef.current = undefined;
      request?.finish(false);
    };
  }, [active, client, controlSignal, dismissConfirmation, scopeKey]);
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
    (
      turn: TopicControlTurn,
      interrupts: boolean,
      opener: RefObject<View | null>,
      queueFirst = false,
    ) => {
      if (controlSignal?.aborted || !current.current) return Promise.resolve(false);
      const title = t(
        interrupts ? "topicWorkbench.control.interrupt" : "topicWorkbench.control.stop",
      );
      const message = t(operationConfirmationKey(interrupts, queueFirst), {
        topic: topicTitle,
        agent: turn.targetAgentId,
        host: turn.targetServerId,
        turn: turn.turnId,
      });
      if (!compact)
        return confirmDialog({
          title,
          message,
          confirmLabel: title,
          cancelLabel: t("common.actions.cancel"),
          destructive: true,
        });
      Keyboard.dismiss();
      return new Promise<boolean>((finish) => {
        const request = { title, message, finish, opener };
        confirmationRef.current = request;
        setConfirmation(request);
      });
    },
    [compact, controlSignal, t, topicTitle],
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
    (
      view: TopicControlView,
      receipt: TopicControlInputReceipt,
      turn: TopicControlTurn,
      opener: RefObject<View | null>,
    ) => {
      if (!client) return;
      void run(async () => {
        const route = await resolveTopicRoute(
          client,
          view.scope,
          "interrupt_confirmed",
          receipt.delegationId,
        );
        if (
          !route?.turn ||
          !sameTopicTurn(route.turn, turn) ||
          !isLiveTopicTurn(current.current, view, receipt.delegationId, turn)
        )
          return "stale";
        if (!(await confirm(turn, true, opener))) return null;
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
          upgrade ? () => confirm(correction.turn, true, upgradeFocus, true) : undefined,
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
    (
      view: TopicControlView,
      entry: Delegation,
      turn: TopicControlTurn,
      opener: RefObject<View | null>,
    ) => {
      if (!client) return;
      void run(() =>
        stopExactTopicTurn(
          client,
          view,
          entry,
          turn,
          () => confirm(turn, false, opener),
          () => (controlSignal?.aborted ? undefined : current.current),
        ),
      );
    },
    [client, confirm, controlSignal, run],
  );
  const showCorrection = useCallback(
    (delegation: Delegation, turn: TopicControlTurn, opener: RefObject<View | null>) => {
      setCanFallback(false);
      setCorrection({ delegation, turn, authority: controlSignal, opener });
    },
    [controlSignal],
  );
  const closeCorrection = useCallback(() => {
    setCorrection(undefined);
    if (!isWeb) requestAnimationFrame(() => focusTopicControl(correction?.opener.current ?? null));
  }, [correction]);
  const cancelConfirmation = useCallback(() => dismissConfirmation(false), [dismissConfirmation]);
  const acceptConfirmation = useCallback(
    () => dismissConfirmation(true, !correction),
    [correction, dismissConfirmation],
  );
  const disableCorrection = pending || !draft.trim() || !control;
  const showCorrectionSheet =
    correction && correction.authority === controlSignal && !controlSignal?.aborted && active;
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
      <TopicRunSheet
        correction={showCorrectionSheet ? correction : undefined}
        confirmation={confirmation}
        cancelFocus={cancelFocus}
        upgradeFocus={upgradeFocus}
        closeCorrection={closeCorrection}
        cancelConfirmation={cancelConfirmation}
        acceptConfirmation={acceptConfirmation}
        handleSteer={handleSteer}
        handleQueueCorrection={handleQueueCorrection}
        handleInterruptCorrection={handleInterruptCorrection}
        disableCorrection={disableCorrection}
        canFallback={canFallback}
        draft={draft}
        setDraft={setDraft}
        pending={pending}
        feedback={feedback}
      />
    </View>
  );
}

function TopicRunSheet({
  correction,
  confirmation,
  cancelFocus,
  upgradeFocus,
  closeCorrection,
  cancelConfirmation,
  acceptConfirmation,
  handleSteer,
  handleQueueCorrection,
  handleInterruptCorrection,
  disableCorrection,
  canFallback,
  draft,
  setDraft,
  pending,
  feedback,
}: {
  correction?: Correction;
  confirmation?: RunConfirmation;
  cancelFocus: RefObject<View | null>;
  upgradeFocus: RefObject<View | null>;
  closeCorrection: () => void;
  cancelConfirmation: () => void;
  acceptConfirmation: () => void;
  handleSteer: () => void;
  handleQueueCorrection: () => void;
  handleInterruptCorrection: () => void;
  disableCorrection: boolean;
  canFallback: boolean;
  draft: string;
  setDraft: (value: string) => void;
  pending: boolean;
  feedback: Feedback | null | undefined;
}) {
  const { t } = useTranslation();
  const footer = useMemo(
    () =>
      confirmation ? (
        <View style={styles.footer}>
          <Button
            ref={cancelFocus}
            size="md"
            style={styles.touchAction}
            onPress={cancelConfirmation}
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            size="md"
            style={styles.touchAction}
            variant="destructive"
            onPress={acceptConfirmation}
          >
            {confirmation.title}
          </Button>
        </View>
      ) : (
        <View style={styles.footer}>
          <Button
            size="md"
            style={styles.touchAction}
            variant="secondary"
            disabled={disableCorrection}
            onPress={handleSteer}
          >
            {t("topicWorkbench.control.steer")}
          </Button>
          {canFallback ? (
            <>
              <Button
                size="md"
                style={styles.touchAction}
                variant="outline"
                disabled={disableCorrection}
                onPress={handleQueueCorrection}
              >
                {t("topicWorkbench.control.queueCorrection")}
              </Button>
              <Button
                ref={upgradeFocus}
                size="md"
                style={styles.touchAction}
                variant="outline"
                disabled={disableCorrection}
                onPress={handleInterruptCorrection}
              >
                {t("topicWorkbench.control.queueThenInterrupt")}
              </Button>
            </>
          ) : null}
        </View>
      ),
    [
      acceptConfirmation,
      canFallback,
      cancelConfirmation,
      cancelFocus,
      confirmation,
      disableCorrection,
      handleInterruptCorrection,
      handleQueueCorrection,
      handleSteer,
      t,
      upgradeFocus,
    ],
  );
  if (!correction && !confirmation) return null;
  return (
    <TopicControlSurface
      title={confirmation?.title ?? t("topicWorkbench.control.steer")}
      close={confirmation ? cancelConfirmation : closeCorrection}
      initialFocusRef={confirmation ? cancelFocus : undefined}
      restoreFocusRef={correction?.opener ?? confirmation?.opener}
      testID="topic-control-run-sheet"
      footer={footer}
    >
      {confirmation ? <Text style={styles.meta}>{confirmation.message}</Text> : null}
      {correction ? (
        <View style={[styles.section, confirmation && styles.hidden]}>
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
        </View>
      ) : null}
    </TopicControlSurface>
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
  showCorrection: (
    delegation: Delegation,
    turn: TopicControlTurn,
    opener: RefObject<View | null>,
  ) => void;
  stop: (
    view: TopicControlView,
    delegation: Delegation,
    turn: TopicControlTurn,
    opener: RefObject<View | null>,
  ) => void;
}) {
  const { t } = useTranslation();
  const correctionOpener = useRef<View>(null);
  const stopOpener = useRef<View>(null);
  const handleCorrection = useCallback(
    () => showCorrection(entry, turn, correctionOpener),
    [entry, showCorrection, turn],
  );
  const handleStop = useCallback(
    () => stop(view, entry, turn, stopOpener),
    [entry, stop, turn, view],
  );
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
          <Button
            ref={correctionOpener}
            size="sm"
            style={styles.touchAction}
            variant="outline"
            disabled={pending}
            onPress={handleCorrection}
          >
            {t("topicWorkbench.control.steer")}
          </Button>
        ) : null}
        <Button
          ref={stopOpener}
          size="sm"
          style={styles.touchAction}
          variant="outline"
          disabled={pending}
          onPress={handleStop}
        >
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
    opener: RefObject<View | null>,
  ) => void;
}) {
  const { t } = useTranslation();
  const interruptOpener = useRef<View>(null);
  const handleWithdraw = useCallback(() => withdraw(view, receipt), [receipt, view, withdraw]);
  const handleInterrupt = useCallback(() => {
    if (turn) interrupt(view, receipt, turn, interruptOpener);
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
            <Button
              ref={interruptOpener}
              size="sm"
              style={styles.touchAction}
              variant="outline"
              disabled={pending}
              onPress={handleInterrupt}
            >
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
  footer: { gap: theme.spacing[2] },
  hidden: { display: "none" },
  touchAction: { minHeight: { xs: TOUCH_TARGET, md: undefined } },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
