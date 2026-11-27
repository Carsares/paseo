import type {
  DaemonClient,
  TopicControlPermissionResponseState,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type {
  TopicControlPermissionView,
  TopicControlScope,
} from "@getpaseo/protocol/topic-control";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { TOUCH_TARGET } from "@/components/ui/control-sizing";
import { parseQuestionFormQuestions } from "@/components/question-form-card-core";
import { generateMessageId } from "@/types/stream";
import { isPermissionResponseLocked, PermissionRequestCard } from "../permission-request-card";
import { focusTopicControl, TopicControlSurface } from "./topic-control-surface";
import { isWeb } from "@/constants/platform";

function questionInput(permission: Actionable) {
  const input = permission.request.input;
  if (permission.request.kind !== "question" || !Array.isArray(input?.questions)) return input;
  return {
    ...input,
    questions: input.questions.map((question: unknown) => {
      if (
        !question ||
        typeof question !== "object" ||
        !("id" in question) ||
        typeof question.id !== "string"
      )
        return question;
      const header =
        "header" in question && typeof question.header === "string" ? question.header : question.id;
      return Object.assign({}, question, { header });
    }),
  };
}

type Actionable = Extract<TopicControlPermissionView, { visibility: "actionable" }>;

const fileChangeTools = new Set([
  "applydiff",
  "applypatch",
  "codexfilechange",
  "delete",
  "deletefile",
  "edit",
  "filechange",
  "move",
  "movefile",
  "multiedit",
  "notebookedit",
  "patch",
  "rename",
  "renamefile",
  "write",
]);

function hasReviewableFileChangeSummary(description: string) {
  // The host projects a complete path and change into the existing description field.
  if (description.length > 4096 || description.includes("\0")) return false;
  if (/\.\.\.\[(?:truncated(?: \d+ chars)?|\d+ more files omitted)\]/.test(description))
    return false;
  const summary = /^File changes:\n([^\r\n]+)\n\n([\s\S]+)$/.exec(description);
  if (!summary?.[1]?.trim()) return false;
  const change = summary[2] ?? "";
  return (
    change.startsWith("New contents:\n") ||
    (change.startsWith("Before:\n") && change.includes("\nAfter:\n")) ||
    /(?:^|\n)(?:@@ [^\n]+|rename from [^\n]+\nrename to [^\n]+)/.test(change)
  );
}

function needsOriginalFileChangeRequest(permission: Actionable) {
  const { kind, name, description = "" } = permission.request;
  const isFileChange =
    fileChangeTools.has(name.toLowerCase().replaceAll(/[_ -]/g, "")) ||
    description.startsWith("File changes:\n");
  return kind === "tool" && isFileChange && !hasReviewableFileChangeSummary(description);
}

export function topicPermissionAction(permission: Actionable, response: AgentPermissionResponse) {
  const actions = permission.actions.filter((action) => action.behavior === response.behavior);
  if (
    permission.request.id !== permission.sourceRequestId ||
    needsOriginalFileChangeRequest(permission)
  )
    return null;
  const action = response.selectedActionId
    ? actions.find((candidate) => candidate.id === response.selectedActionId)
    : actions.find((candidate) => candidate.scope === "request");
  if (!action) return null;
  const answers = response.behavior === "allow" ? response.updatedInput?.answers : undefined;
  const questions = questionInput(permission)?.questions;
  const ids = new Map<string, string>();
  if (Array.isArray(questions)) {
    for (const question of questions) {
      if (question && typeof question.id === "string" && typeof question.header === "string") {
        ids.set(question.header, question.id);
      }
    }
  }
  return {
    action,
    answers:
      answers && typeof answers === "object" && !Array.isArray(answers)
        ? Object.entries(answers).flatMap(([key, value]) =>
            typeof value === "string" ? [{ questionId: ids.get(key) ?? key, value }] : [],
          )
        : undefined,
  };
}

interface TopicControlPermissionProps {
  rowRef?: Ref<View>;
  client: DaemonClient;
  scope: TopicControlScope;
  permission: TopicControlPermissionView;
  refresh: () => void;
  controlSignal?: AbortSignal;
  active?: boolean;
  openSource: () => void;
}

type PermissionFeedback = "denied" | "stale" | "conflict" | "unknown" | null;

function topicPermissionStatus(
  permission: TopicControlPermissionView,
  shared: TopicControlPermissionResponseState | null,
  outcome: PermissionFeedback,
) {
  const actionable = permission.visibility === "actionable";
  if (
    permission.state === "expired" ||
    (actionable && (outcome === "stale" || shared?.status === "expired"))
  )
    return "expired";
  if (permission.visibility === "decision") return permission.decision;
  if (permission.state === "resolved" || (actionable && shared?.status === "resolved"))
    return "resolved";
  if (shared?.status === "submitting" || permission.state === "resolving") return "resolving";
  if (outcome && outcome !== "stale") return outcome;
  return shared?.status === "unknown" ? "unknown" : permission.state;
}

function useControlledTopicPermission({
  client,
  scope,
  permission,
  refresh,
  controlSignal,
  active = true,
}: TopicControlPermissionProps) {
  const { targetServerId, targetAgentId, turnId, sessionGeneration } = permission.turn;
  const { sourceRequestId, revision, delegationId } = permission;
  const subscribe = useCallback(
    (notify: () => void) =>
      client.observeWorkspaceTopicPermissionResponse(
        {
          targetServerId,
          targetAgentId,
          sourceRequestId,
        },
        notify,
      ),
    [client, sourceRequestId, targetAgentId, targetServerId],
  );
  const getSnapshot = useCallback(
    () =>
      client.getWorkspaceTopicPermissionResponseState({
        targetServerId,
        targetAgentId,
        sourceRequestId,
      }),
    [client, sourceRequestId, targetAgentId, targetServerId],
  );
  const shared = useSyncExternalStore(subscribe, getSnapshot);
  const [outcome, setOutcome] = useState<PermissionFeedback>(null);
  const [sessionAction, setSessionAction] = useState<AgentPermissionResponse | null>(null);
  useLayoutEffect(() => {
    setSessionAction(null);
    if (!active || controlSignal?.aborted) return;
    const clear = () => setSessionAction(null);
    controlSignal?.addEventListener("abort", clear, { once: true });
    return () => controlSignal?.removeEventListener("abort", clear);
  }, [
    active,
    client,
    controlSignal,
    delegationId,
    revision,
    scope.topicKey,
    sessionGeneration,
    sourceRequestId,
  ]);
  const sending = useRef(false);
  const status = topicPermissionStatus(permission, shared, outcome);
  const pending = shared?.status === "submitting";
  const sourcePermission = useMemo(() => {
    if (
      permission.visibility !== "actionable" ||
      permission.request.id !== sourceRequestId ||
      needsOriginalFileChangeRequest(permission)
    )
      return null;
    const input = questionInput(permission);
    if (permission.request.kind === "question" && !parseQuestionFormQuestions(input)) return null;
    return {
      key: sourceRequestId,
      agentId: targetAgentId,
      request: { ...permission.request, input, actions: permission.actions },
    };
  }, [permission, sourceRequestId, targetAgentId]);
  const resolved = status === "resolved" || status === "allow" || status === "deny";
  const locked =
    !active ||
    !sourcePermission ||
    resolved ||
    status === "expired" ||
    Boolean(outcome) ||
    shared?.status === "unknown";

  const submit = useCallback(
    async (response: AgentPermissionResponse, confirmed = false) => {
      if (
        controlSignal?.aborted ||
        permission.visibility !== "actionable" ||
        locked ||
        pending ||
        sending.current ||
        isPermissionResponseLocked(getSnapshot())
      )
        return;
      const selected = topicPermissionAction(permission, response);
      if (!selected) {
        setOutcome("conflict");
        return;
      }
      if (selected.action.scope === "session" && !confirmed) {
        setSessionAction(response);
        return;
      }
      sending.current = true;
      setSessionAction(null);
      try {
        const { result } = await client.respondToWorkspaceTopicPermission({
          ...scope,
          delegationId,
          targetServerId,
          targetAgentId,
          sourceRequestId,
          turnId,
          sessionGeneration,
          expectedRevision: revision,
          clientMessageId: generateMessageId(),
          actionId: selected.action.id,
          answers: selected.answers,
        });
        if (controlSignal?.aborted) return;
        if (result.status !== "applied" && result.status !== "already_resolved")
          setOutcome(result.status);
        else refresh();
      } catch {
        if (!controlSignal?.aborted && !getSnapshot()) setOutcome("unknown");
      } finally {
        sending.current = false;
      }
    },
    [
      client,
      controlSignal,
      delegationId,
      getSnapshot,
      locked,
      pending,
      permission,
      refresh,
      revision,
      scope,
      sessionGeneration,
      sourceRequestId,
      targetAgentId,
      targetServerId,
      turnId,
    ],
  );
  const controlled = useMemo(
    () => ({
      isResponding: pending,
      error: shared?.status === "rejected" ? shared.error : null,
      onRespond: (response: AgentPermissionResponse) => {
        void submit(response);
      },
    }),
    [pending, shared, submit],
  );
  const confirmSession = useCallback(() => {
    if (sessionAction) void submit(sessionAction, true);
  }, [sessionAction, submit]);
  const cancelSession = useCallback(() => setSessionAction(null), []);
  const selected =
    permission.visibility === "actionable" && sessionAction
      ? topicPermissionAction(permission, sessionAction)?.action
      : undefined;
  const sessionSelection =
    active && !controlSignal?.aborted && !pending && selected?.scope === "session"
      ? selected
      : null;
  return {
    status,
    resolved,
    locked,
    controlled,
    sourcePermission,
    sessionSelection,
    confirmSession,
    cancelSession,
  };
}

export function TopicControlPermission(props: TopicControlPermissionProps) {
  const { permission, refresh, openSource, rowRef } = props;
  const { t } = useTranslation();
  const nativePermissionFocus = useRef<View>(null);
  const cancelFocus = useRef<View>(null);
  const { targetAgentId, targetServerId, turnId } = permission.turn;
  const { sourceRequestId } = permission;
  const {
    status,
    resolved,
    locked,
    controlled,
    sourcePermission,
    sessionSelection,
    confirmSession,
    cancelSession,
  } = useControlledTopicPermission(props);
  const closeSession = useCallback(() => {
    cancelSession();
    if (!isWeb) requestAnimationFrame(() => focusTopicControl(nativePermissionFocus.current));
  }, [cancelSession]);
  const source = t("topicWorkbench.control.permissionSource", {
    agent: targetAgentId,
    host: targetServerId,
    turn: turnId,
    request: sourceRequestId,
  });
  const sessionFooter = useMemo(
    () =>
      sessionSelection ? (
        <View style={styles.section}>
          <Button ref={cancelFocus} size="md" style={styles.touchAction} onPress={closeSession}>
            {t("common.actions.cancel")}
          </Button>
          <Button size="md" style={styles.touchAction} variant="default" onPress={confirmSession}>
            {sessionSelection.label}
          </Button>
        </View>
      ) : null,
    [closeSession, confirmSession, sessionSelection, t],
  );
  return (
    <View
      ref={rowRef}
      collapsable={rowRef ? false : undefined}
      style={styles.section}
      testID={`topic-control-permission-${sourceRequestId}`}
    >
      <View ref={nativePermissionFocus} accessible>
        <Text selectable style={styles.meta}>
          {source}
        </Text>
      </View>
      <Text style={styles.text} accessibilityLiveRegion="polite">
        {t(`topicWorkbench.control.permissionState.${status}`)}
      </Text>
      {permission.visibility === "decision" ? (
        <Text style={styles.meta}>{permission.resolvedAt}</Text>
      ) : null}
      {resolved ? (
        <Text style={styles.meta}>{t("topicWorkbench.control.permissionExecutionSeparate")}</Text>
      ) : null}
      {!locked && sourcePermission ? (
        <PermissionRequestCard
          permission={sourcePermission}
          client={null}
          controlled={controlled}
        />
      ) : null}
      {!locked && sessionSelection ? (
        <TopicControlSurface
          title={sessionSelection.label}
          close={closeSession}
          initialFocusRef={cancelFocus}
          testID="topic-control-permission-confirmation"
          footer={sessionFooter}
        >
          <View style={styles.section}>
            <Text style={styles.meta}>{source}</Text>
            <Text selectable style={styles.text}>
              {sessionSelection.scopeSummary}
            </Text>
          </View>
        </TopicControlSurface>
      ) : null}
      {!resolved ? (
        <>
          {locked && sourcePermission ? (
            <Button size="sm" variant="ghost" onPress={refresh}>
              {t("topicWorkbench.control.refresh")}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" onPress={openSource}>
            {t("topicWorkbench.control.openSource")}
          </Button>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing[2] },
  touchAction: { minHeight: { xs: TOUCH_TARGET, md: undefined } },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
