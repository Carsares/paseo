import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlConclusion,
  TopicControlEvidenceRef,
  TopicControlScope,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Image, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import { StatusBadge } from "@/components/ui/status-badge";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { buildTopicAgentKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { sameTopicTurn } from "./topic-control-actions";
import { focusTopicControl, TopicControlSurface } from "./topic-control-surface";
import { isActiveTopicRun, milestonesForTopicRun } from "./topic-control-progress";
import { TopicReplyLayoutScope } from "./topic-reply-layout-scope";

interface Evidence {
  scope: TopicControlScope;
  delegationId: string;
  ref: TopicControlEvidenceRef;
}
type EvidenceResult = Extract<
  Awaited<ReturnType<DaemonClient["getWorkspaceTopicControlEvidence"]>>["result"],
  { status: "ok" }
>;
type EvidenceEntry = Extract<EvidenceResult["content"], { kind: "entries" }>["entries"][number];

export function selectMainTopicTurn(control?: TopicControlView, serverId?: string) {
  const main = control?.delegations.filter(
    (delegation) =>
      delegation.recipient.targetAgentId === control.scope.mainAgentId &&
      (!serverId || delegation.recipient.targetServerId === serverId),
  );
  return main?.length === 1 ? main[0] : undefined;
}

export function selectCurrentConclusion(delegation: TopicControlView["delegations"][number]) {
  const { conclusion, turn, delegationId, recipient } = delegation;
  if (
    !conclusion ||
    !turn ||
    conclusion.delegationId !== delegationId ||
    !sameTopicTurn(turn, conclusion.turn) ||
    recipient.targetServerId !== turn.targetServerId ||
    recipient.targetAgentId !== turn.targetAgentId
  )
    return undefined;
  if ("evidenceRef" in conclusion && !sameTopicTurn(turn, conclusion.evidenceRef)) return undefined;
  return conclusion;
}

export function selectTopicCardConclusion(control?: TopicControlView, serverId?: string) {
  const main = selectMainTopicTurn(control, serverId);
  const mainConclusion = main && selectCurrentConclusion(main);
  if (mainConclusion && "evidenceRef" in mainConclusion) {
    return { main, mainConclusion, conclusion: mainConclusion };
  }
  const delivery = control?.currentSpecialistDelivery;
  const specialistConclusion =
    delivery &&
    main?.turn &&
    sameTopicTurn(main.turn, delivery.mainTurn) &&
    delivery.conclusion.delegationId === delivery.delegationId &&
    sameTopicTurn(delivery.turn, delivery.conclusion.turn) &&
    "evidenceRef" in delivery.conclusion &&
    sameTopicTurn(delivery.turn, delivery.conclusion.evidenceRef)
      ? delivery.conclusion
      : undefined;
  return { main, mainConclusion, conclusion: specialistConclusion ?? mainConclusion };
}

export function matchesTopicEvidence(source: Evidence, result: EvidenceResult) {
  return (
    sameEvidenceTopic(source.scope, result.scope) &&
    source.delegationId === result.delegationId &&
    sameTopicTurn(source.ref, result.evidenceRef) &&
    source.ref.evidenceId === result.evidenceRef.evidenceId &&
    source.ref.evidenceRevision === result.evidenceRef.evidenceRevision
  );
}

function sameEvidenceTopic(left: TopicControlScope, right: TopicControlScope) {
  return (
    left.workspaceId === right.workspaceId &&
    left.mainAgentId === right.mainAgentId &&
    left.topicKey === right.topicKey &&
    left.taskId === right.taskId &&
    left.rootMessageId === right.rootMessageId
  );
}

function TopicEvidenceSheet({
  client,
  source,
  close,
  authority,
  opener,
}: {
  client: DaemonClient;
  source: Evidence;
  close: () => void;
  authority?: AbortSignal;
  opener: RefObject<View | null>;
}) {
  const { t } = useTranslation();
  const sourceFocus = useRef<View>(null);
  const [pages, setPages] = useState<{ cursor?: string; result: EvidenceResult }[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [status, setStatus] = useState<"loading" | "ok" | "unavailable">("loading");
  useEffect(() => {
    const request = new AbortController();
    if (authority?.aborted) return;
    const cancel = () => request.abort();
    authority?.addEventListener("abort", cancel, { once: true });
    void client
      .getWorkspaceTopicControlEvidence({
        ...source.scope,
        delegationId: source.delegationId,
        ...source.ref,
        cursor,
      })
      .then(({ result }) => {
        if (request.signal.aborted) return;
        if (result.status !== "ok" || !matchesTopicEvidence(source, result)) {
          setPages([]);
          setStatus("unavailable");
        } else {
          const page = { cursor, result };
          setPages((previous) => (cursor ? [...previous, page] : [page]));
          setStatus("ok");
        }
        return result;
      })
      .catch(() => {
        if (request.signal.aborted) return;
        setPages([]);
        setStatus("unavailable");
      });
    return () => {
      request.abort();
      authority?.removeEventListener("abort", cancel);
    };
  }, [authority, client, cursor, source]);

  const next = pages.at(-1)?.result.nextCursor;
  const title = t("topicWorkbench.control.evidence");
  const loadMore = useCallback(() => {
    if (!next || pages.some((page) => page.cursor === next)) return;
    setStatus("loading");
    setCursor(next);
  }, [next, pages]);
  return (
    <TopicControlSurface
      drawer
      title={title}
      close={close}
      testID="topic-control-evidence-sheet"
      initialFocusRef={sourceFocus}
      restoreFocusRef={opener}
    >
      <View style={styles.section}>
        <View ref={sourceFocus} accessible tabIndex={-1}>
          <Text selectable style={styles.meta}>
            {t("topicWorkbench.control.turnSource", {
              agent: source.ref.targetAgentId,
              host: source.ref.targetServerId,
              turn: source.ref.turnId,
            })}
          </Text>
          <Text selectable style={styles.meta}>
            {t("topicWorkbench.control.evidenceSource", {
              turn: source.ref.turnId,
              version: source.ref.evidenceRevision,
            })}
          </Text>
        </View>
        {pages.map(({ cursor: pageCursor, result: { content } }) => (
          <View key={JSON.stringify([pageCursor])} style={styles.section}>
            {content.kind === "entries" ? (
              withEvidenceKeys(content.entries, ({ kind, label }) =>
                JSON.stringify([kind, label]),
              ).map(({ value: entry, key }) => <FixedEvidenceEntry key={key} entry={entry} />)
            ) : (
              <Text selectable style={styles.text}>
                {content.text}
              </Text>
            )}
            {content.kind === "summary"
              ? [...new Set(content.verificationGaps)].map((gap) => (
                  <Text key={gap} selectable style={styles.text}>
                    {gap}
                  </Text>
                ))
              : null}
          </View>
        ))}
        {status !== "ok" ? (
          <Text style={styles.meta} accessibilityLiveRegion="polite">
            {t(
              status === "loading"
                ? "topicWorkbench.control.syncing"
                : "topicWorkbench.control.evidenceUnavailable",
            )}
          </Text>
        ) : null}
        {status === "ok" && next && !pages.some((page) => page.cursor === next) ? (
          <Button size="sm" variant="ghost" onPress={loadMore}>
            {t("topicWorkbench.control.loadMore")}
          </Button>
        ) : null}
      </View>
    </TopicControlSurface>
  );
}

function FixedEvidenceEntry({ entry }: { entry: EvidenceEntry }) {
  const { t } = useTranslation();
  const [failedImage, setFailedImage] = useState(false);
  const { kind, label, text, image } = entry;
  const inlineImage = useMemo(
    () =>
      image &&
      (image.mimeType === "image/png" || image.mimeType === "image/jpeg") &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(image.dataBase64)
        ? { uri: `data:${image.mimeType};base64,${image.dataBase64}` }
        : undefined,
    [image],
  );
  const imageFailed = useCallback(() => setFailedImage(true), []);
  let content: ReactNode;
  if (kind === "screenshot" && inlineImage && !failedImage) {
    content = (
      <Image
        accessibilityRole="image"
        accessibilityLabel={label}
        style={styles.screenshot}
        resizeMode="contain"
        source={inlineImage}
        onError={imageFailed}
      />
    );
  } else if (kind === "screenshot" || !text) {
    content = <Text style={styles.meta}>{t("topicWorkbench.control.evidenceUnavailable")}</Text>;
  } else {
    content = (
      <Text selectable style={[styles.text, kind && styles.fixedText]}>
        {text}
      </Text>
    );
  }
  return (
    <View style={styles.section}>
      <Text selectable style={styles.label}>
        {kind ? t(`topicWorkbench.control.evidenceKind.${kind}`, { label }) : label}
      </Text>
      {content}
    </View>
  );
}

function withEvidenceKeys<T>(entries: readonly T[], identify: (entry: T) => string) {
  const counts = new Map<string, number>();
  return entries.map((value) => {
    const identity = identify(value);
    const occurrence = counts.get(identity) ?? 0;
    counts.set(identity, occurrence + 1);
    return { value, key: JSON.stringify([identity, occurrence]) };
  });
}

type ShowEvidence = (
  delegationId: string,
  ref: TopicControlEvidenceRef,
  opener: RefObject<View | null>,
) => void;
type OpenSource = (turn: Pick<TopicControlEvidenceRef, "targetAgentId" | "targetServerId">) => void;

function TopicEvidenceButton({
  delegationId,
  evidenceRef,
  showEvidence,
  label,
}: {
  delegationId: string;
  evidenceRef: TopicControlEvidenceRef;
  showEvidence: ShowEvidence;
  label?: string;
}) {
  const { t } = useTranslation();
  const opener = useRef<View>(null);
  const open = useCallback(
    () => showEvidence(delegationId, evidenceRef, opener),
    [delegationId, evidenceRef, showEvidence],
  );
  return (
    <Button ref={opener} size="sm" variant="outline" onPress={open}>
      {label ??
        t("topicWorkbench.control.evidenceVersion", { version: evidenceRef.evidenceRevision })}
    </Button>
  );
}

function TopicRunProgress({
  delegation,
  milestones,
  showEvidence,
  showState,
}: {
  delegation: TopicControlView["delegations"][number];
  milestones: ReturnType<typeof milestonesForTopicRun>;
  showEvidence: ShowEvidence;
  showState: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const hold = useDisclosureHold();
  const toggleExpanded = useCallback(() => hold(() => setExpanded((value) => !value)), [hold]);
  const { delegationId, recipient, turn } = delegation;
  if (!showState && milestones.length === 0) return null;
  return (
    <View style={styles.section} testID={`topic-control-progress-${delegationId}`}>
      {showState ? (
        <View style={styles.actions}>
          <StatusBadge
            size="xs"
            variant={delegation.state === "waiting_permission" ? "warning" : "muted"}
            label={t(`topicWorkbench.control.executionState.${delegation.state}`)}
          />
          <Text selectable style={styles.meta}>
            {t(
              turn ? "topicWorkbench.control.turnSource" : "topicWorkbench.control.sourceRecipient",
              {
                agent: recipient.targetAgentId,
                host: recipient.targetServerId,
                turn: turn?.turnId,
              },
            )}
          </Text>
        </View>
      ) : null}
      {(expanded ? milestones : milestones.slice(0, 1)).map(({ key, event }, index) => {
        const observedAt = new Date(event.observedAt).toLocaleString(i18n.resolvedLanguage, {
          dateStyle: "medium",
          timeStyle: "medium",
        });
        const summary = event.phase
          ? t(`topicWorkbench.control.milestones.${event.phase}`, { defaultValue: event.summary })
          : event.summary;
        return (
          <View key={key} style={styles.actions}>
            <Text selectable style={styles.meta}>
              {t(
                index === 0
                  ? "topicWorkbench.control.lastMilestone"
                  : "topicWorkbench.control.earlierMilestone",
                { summary, time: observedAt },
              )}
              {!showState
                ? ` · ${t("topicWorkbench.control.turnSource", {
                    agent: recipient.targetAgentId,
                    host: recipient.targetServerId,
                    turn: event.turn.turnId,
                  })}`
                : null}
            </Text>
            <TopicEvidenceButton
              delegationId={delegationId}
              evidenceRef={event.evidenceRef}
              showEvidence={showEvidence}
            />
          </View>
        );
      })}
      {milestones.length > 1 ? (
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" aria-expanded={expanded} onPress={toggleExpanded}>
            {t("topicWorkbench.control.milestoneHistory", { count: milestones.length })}
          </Button>
        </View>
      ) : null}
    </View>
  );
}

const HIGHLIGHTED_SUMMARY_DATASET = { subagentReportHighlighted: "true" };

function TopicConclusion({
  conclusion,
  summary,
  summaryRowRef,
  summaryHighlighted,
  showEvidence,
  openSource,
  requestConclusion,
}: {
  conclusion: TopicControlConclusion;
  summary?: string;
  summaryRowRef?: Ref<View>;
  summaryHighlighted?: boolean;
  showEvidence: ShowEvidence;
  openSource: OpenSource;
  requestConclusion?: (delegationId: string) => void;
}) {
  const { t } = useTranslation();
  const handleOpenSource = useCallback(
    () => openSource(conclusion.turn),
    [conclusion.turn, openSource],
  );
  const handleRequestConclusion = useCallback(
    () => requestConclusion?.(conclusion.delegationId),
    [conclusion.delegationId, requestConclusion],
  );
  return (
    <View
      ref={summaryRowRef}
      collapsable={summaryRowRef ? false : undefined}
      style={[styles.conclusion, summaryHighlighted && styles.conclusionHighlighted]}
      dataSet={summaryHighlighted ? HIGHLIGHTED_SUMMARY_DATASET : undefined}
      testID={`topic-control-conclusion-${conclusion.delegationId}`}
    >
      <Text style={styles.label}>
        {t(`topicWorkbench.control.conclusion.${conclusion.resultKind}`)}
      </Text>
      <Text selectable style={styles.meta}>
        {t("topicWorkbench.control.turnSource", {
          agent: conclusion.turn.targetAgentId,
          host: conclusion.turn.targetServerId,
          turn: conclusion.turn.turnId,
        })}
      </Text>
      {summary ? (
        <Text selectable style={styles.text}>
          {summary}
        </Text>
      ) : null}
      {conclusion.verificationGaps.length ? (
        <View style={styles.section}>
          <Text style={styles.label}>{t("topicWorkbench.control.verificationGaps")}</Text>
          {[...new Set(conclusion.verificationGaps)].map((gap) => (
            <Text key={gap} selectable style={styles.text}>
              {gap}
            </Text>
          ))}
        </View>
      ) : null}
      <View style={styles.actions}>
        {"evidenceRef" in conclusion ? (
          <TopicEvidenceButton
            delegationId={conclusion.delegationId}
            evidenceRef={conclusion.evidenceRef}
            showEvidence={showEvidence}
          />
        ) : (
          <>
            <Button size="sm" variant="ghost" onPress={handleOpenSource}>
              {t("topicWorkbench.control.openSource")}
            </Button>
            {conclusion.resultKind === "missing" && requestConclusion ? (
              <Button size="sm" variant="secondary" onPress={handleRequestConclusion}>
                {t("topicWorkbench.control.requestConclusion")}
              </Button>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

export function TopicControlDetails({
  client,
  control,
  canOpenEvidence,
  currentSummary,
  summaryRowRef,
  summaryHighlighted,
  reportsExpanded,
  renderReportBody,
  children,
  serverId,
  openSource,
  requestConclusion,
  controlSignal,
}: {
  client: DaemonClient;
  control: TopicControlView;
  canOpenEvidence: boolean;
  controlSignal?: AbortSignal;
  currentSummary?: string;
  summaryRowRef?: Ref<View>;
  summaryHighlighted?: boolean;
  reportsExpanded: boolean;
  renderReportBody?: (delegationId: string) => ReactNode;
  children: ReactNode;
  serverId?: string;
  openSource: (turn: { targetAgentId: string; targetServerId: string }) => void;
  requestConclusion?: (delegationId: string) => void;
}) {
  const { t } = useTranslation();
  const [pinned, setPinned] = useState<{
    evidence: Evidence;
    authority?: AbortSignal;
    client: DaemonClient;
    opener: RefObject<View | null>;
  } | null>(null);
  const evidence =
    canOpenEvidence &&
    pinned?.authority === controlSignal &&
    pinned?.client === client &&
    !controlSignal?.aborted &&
    sameEvidenceTopic(pinned.evidence.scope, control.scope)
      ? pinned.evidence
      : null;
  const scope = control.scope;
  const showEvidence = useCallback(
    (delegationId: string, ref: TopicControlEvidenceRef, opener: RefObject<View | null>) => {
      if (!canOpenEvidence || controlSignal?.aborted) return;
      setPinned({
        evidence: { scope, delegationId, ref },
        authority: controlSignal,
        client,
        opener,
      });
    },
    [canOpenEvidence, client, controlSignal, scope],
  );
  const { main, mainConclusion, conclusion } = selectTopicCardConclusion(control, serverId);
  const closeEvidence = useCallback(() => {
    setPinned(null);
    if (!isWeb) requestAnimationFrame(() => focusTopicControl(pinned?.opener.current ?? null));
  }, [pinned]);
  useLayoutEffect(() => {
    if (pinned && !evidence) setPinned(null);
    if (!evidence) return;
    const clear = () => setPinned(null);
    controlSignal?.addEventListener("abort", clear, { once: true });
    const address = evidence.scope;
    const agentKey = serverId && buildTopicAgentKey(serverId, address.mainAgentId);
    const unsubscribe = agentKey
      ? useTopicStreamViewStore.subscribe((state, previous) => {
          const target = state.pendingScrollTopicByAgentKey[agentKey];
          if (!target || target === previous.pendingScrollTopicByAgentKey[agentKey]) return;
          if (target.workspaceId && target.workspaceId !== address.workspaceId) return;
          if (target.taskId && target.taskId !== address.taskId) return clear();
          if (target.rootMessageId && target.rootMessageId !== address.rootMessageId)
            return clear();
          const sameRootAlias =
            address.rootMessageId && target.topicKey === `msg:${address.rootMessageId}`;
          if (target.topicKey !== address.topicKey && !sameRootAlias) clear();
        })
      : undefined;
    return () => {
      controlSignal?.removeEventListener("abort", clear);
      unsubscribe?.();
    };
  }, [controlSignal, evidence, pinned, serverId]);
  const showProgress =
    control.delegations.some(isActiveTopicRun) ||
    control.reportCoverage.reports.some(({ state }) => state === "pending");

  return (
    <TopicReplyLayoutScope style={styles.section}>
      {main
        ? (() => {
            const delegation = main;
            return (
              <View key={delegation.delegationId} style={styles.section}>
                {conclusion ? (
                  <TopicConclusion
                    conclusion={conclusion}
                    summary={currentSummary}
                    summaryRowRef={summaryRowRef}
                    summaryHighlighted={summaryHighlighted}
                    showEvidence={showEvidence}
                    openSource={openSource}
                    requestConclusion={
                      conclusion === mainConclusion ? requestConclusion : undefined
                    }
                  />
                ) : null}
                <View style={styles.actions}>
                  <StatusBadge
                    size="xs"
                    variant={delegation.state === "waiting_permission" ? "warning" : "muted"}
                    label={t(`topicWorkbench.control.executionState.${delegation.state}`)}
                  />
                  {!conclusion ? (
                    <Text style={styles.meta}>
                      {delegation.turn
                        ? t("topicWorkbench.control.turnSource", {
                            agent: delegation.recipient.targetAgentId,
                            host: delegation.recipient.targetServerId,
                            turn: delegation.turn.turnId,
                          })
                        : t("topicWorkbench.control.sourceRecipient", {
                            agent: delegation.recipient.targetAgentId,
                            host: delegation.recipient.targetServerId,
                          })}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })()
        : null}
      {showProgress
        ? control.delegations.map((delegation) => (
            <TopicRunProgress
              key={JSON.stringify([delegation.delegationId, delegation.turn])}
              delegation={delegation}
              showState={delegation !== main}
              milestones={milestonesForTopicRun(control.milestones, delegation)}
              showEvidence={showEvidence}
            />
          ))
        : null}
      <Text style={styles.meta} testID="topic-control-report-coverage">
        {t("topicWorkbench.control.reports", {
          received: control.reportCoverage.received,
          required: control.reportCoverage.required,
        })}
      </Text>
      {control.reportCoverage.required > control.reportCoverage.reports.length ? (
        <Text style={styles.meta} testID="topic-control-report-detail-count">
          {t("topicWorkbench.control.reportDetailCount", {
            shown: control.reportCoverage.reports.length,
            total: control.reportCoverage.required,
          })}
        </Text>
      ) : null}
      {children}
      {reportsExpanded ? (
        <TopicReplyLayoutScope style={styles.section} testID="topic-required-report-details">
          {control.reportCoverage.reports.map((report) => {
            const recipient =
              report.recipient ??
              control.delegations.find((entry) => entry.delegationId === report.delegationId)
                ?.recipient;
            return (
              <TopicReplyLayoutScope
                key={report.delegationId}
                style={styles.section}
                testID={`topic-control-report-${report.delegationId}`}
              >
                <View style={styles.actions}>
                  <Text style={styles.meta}>
                    {recipient
                      ? t("topicWorkbench.control.sourceRecipient", {
                          agent: recipient.targetAgentId,
                          host: recipient.targetServerId,
                        })
                      : t("topicWorkbench.control.reportSourceUnknown", {
                          delegation: report.delegationId,
                        })}
                  </Text>
                  <Text style={styles.meta}>
                    {t(`topicWorkbench.control.reportState.${report.state}`)}
                  </Text>
                  {report.evidenceRef ? (
                    <TopicEvidenceButton
                      delegationId={report.delegationId}
                      evidenceRef={report.evidenceRef}
                      showEvidence={showEvidence}
                    />
                  ) : null}
                  {report.artifacts
                    ?.filter(
                      ({ evidenceRef }) =>
                        recipient &&
                        evidenceRef.targetServerId === recipient.targetServerId &&
                        evidenceRef.targetAgentId === recipient.targetAgentId &&
                        (!report.evidenceRef || sameTopicTurn(evidenceRef, report.evidenceRef)),
                    )
                    .map(({ kind, label, evidenceRef }) => (
                      <TopicEvidenceButton
                        key={evidenceRef.evidenceId}
                        delegationId={report.delegationId}
                        evidenceRef={evidenceRef}
                        showEvidence={showEvidence}
                        label={t(`topicWorkbench.control.evidenceKind.${kind}`, { label })}
                      />
                    ))}
                </View>
                {renderReportBody?.(report.delegationId)}
              </TopicReplyLayoutScope>
            );
          })}
        </TopicReplyLayoutScope>
      ) : null}
      <Text style={styles.meta} testID="topic-control-acceptance">
        {t(`topicWorkbench.control.acceptance.${control.acceptance.state}`)}
      </Text>
      {control.acceptance.state !== "not_requested" ? (
        <Text style={styles.meta} testID="topic-control-acceptance-evidence-version">
          {t("topicWorkbench.control.evidenceSource", {
            turn: control.acceptance.delivery.turnId,
            version: control.acceptance.delivery.evidenceRevision,
          })}
        </Text>
      ) : null}
      {evidence && pinned ? (
        <TopicEvidenceSheet
          key={JSON.stringify([evidence.scope, evidence.delegationId, evidence.ref])}
          client={client}
          source={evidence}
          close={closeEvidence}
          authority={controlSignal}
          opener={pinned.opener}
        />
      ) : null}
    </TopicReplyLayoutScope>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing[2] },
  conclusion: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
  },
  conclusionHighlighted: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.accent,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.content, flexShrink: 1 },
  fixedText: {
    fontFamily: theme.fontFamily.mono,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[2],
  },
  screenshot: { width: "100%", height: 250 },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
