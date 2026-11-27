import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  TopicControlConclusion,
  TopicControlEvidenceRef,
  TopicControlScope,
  TopicControlView,
} from "@getpaseo/protocol/topic-control";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, SheetHeaderView } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { DismissBackdrop } from "@/components/ui/dismiss-backdrop";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { StatusBadge } from "@/components/ui/status-badge";
import { sameTopicScope, sameTopicTurn } from "./topic-control-actions";

interface Evidence {
  scope: TopicControlScope;
  delegationId: string;
  ref: TopicControlEvidenceRef;
}
type EvidenceResult = Extract<
  Awaited<ReturnType<DaemonClient["getWorkspaceTopicControlEvidence"]>>["result"],
  { status: "ok" }
>;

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
    sameTopicScope(source.scope, result.scope) &&
    source.delegationId === result.delegationId &&
    sameTopicTurn(source.ref, result.evidenceRef) &&
    source.ref.evidenceId === result.evidenceRef.evidenceId &&
    source.ref.evidenceRevision === result.evidenceRef.evidenceRevision
  );
}

function DesktopEvidenceDrawer({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const layer = useGlobalOverlayLayer("modal", true);
  useDismissibleOverlay(true, close);
  const onKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    },
    [close],
  );
  const register = useOverlayRegistration({
    keys: ["Escape"],
    active: true,
    layer,
    onKeyDown,
  });
  const header = useMemo(() => ({ title }), [title]);
  if (!isWeb) return null;
  return createPortal(
    <OverlayLayerProvider layer={layer}>
      <View
        style={[styles.drawerBackdrop, { zIndex: layer }]}
        testID="topic-control-evidence-sheet"
      >
        <DismissBackdrop label={t("common.actions.dismiss")} onPress={close} />
        <View
          ref={register}
          tabIndex={-1}
          role="dialog"
          aria-modal
          aria-label={title}
          style={styles.drawer}
        >
          <SheetHeaderView header={header} onClose={close} />
          <ScrollView style={styles.drawerScroll}>
            <View style={styles.drawerBody}>{children}</View>
          </ScrollView>
        </View>
      </View>
    </OverlayLayerProvider>,
    getOverlayRoot(),
  );
}

function TopicEvidenceSheet({
  client,
  source,
  close,
  authority,
}: {
  client: DaemonClient;
  source: Evidence;
  close: () => void;
  authority?: AbortSignal;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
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
  const header = useMemo(() => ({ title }), [title]);
  const loadMore = useCallback(() => {
    if (!next) return;
    setStatus("loading");
    setCursor(next);
  }, [next]);
  const contents = (
    <View style={styles.section}>
      <Text selectable style={styles.meta}>
        {t("topicWorkbench.control.evidenceSource", {
          turn: source.ref.turnId,
          version: source.ref.evidenceRevision,
        })}
      </Text>
      {pages.map(({ cursor: pageCursor, result: { content } }) => (
        <View key={JSON.stringify([pageCursor])} style={styles.section}>
          {content.kind === "entries" ? (
            withEvidenceKeys(content.entries, ({ label, text }) =>
              JSON.stringify([label, text]),
            ).map(({ value: entry, key }) => (
              <Text key={key} selectable style={styles.text}>
                {entry.label}: {entry.text}
              </Text>
            ))
          ) : (
            <MarkdownRenderer text={content.text} compact />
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
        <Text style={styles.meta}>
          {t(
            status === "loading"
              ? "topicWorkbench.control.syncing"
              : "topicWorkbench.control.evidenceUnavailable",
          )}
        </Text>
      ) : null}
      {status === "ok" && next && next !== cursor ? (
        <Button size="sm" variant="ghost" onPress={loadMore}>
          {t("topicWorkbench.control.loadMore")}
        </Button>
      ) : null}
    </View>
  );
  return isWeb && !isCompact ? (
    <DesktopEvidenceDrawer title={title} close={close}>
      {contents}
    </DesktopEvidenceDrawer>
  ) : (
    <AdaptiveModalSheet
      visible
      onClose={close}
      header={header}
      testID="topic-control-evidence-sheet"
    >
      {contents}
    </AdaptiveModalSheet>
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

type ShowEvidence = (delegationId: string, ref: TopicControlEvidenceRef) => void;
type OpenSource = (turn: Pick<TopicControlEvidenceRef, "targetAgentId" | "targetServerId">) => void;

function TopicEvidenceButton({
  delegationId,
  evidenceRef,
  showEvidence,
}: {
  delegationId: string;
  evidenceRef: TopicControlEvidenceRef;
  showEvidence: ShowEvidence;
}) {
  const { t } = useTranslation();
  const open = useCallback(
    () => showEvidence(delegationId, evidenceRef),
    [delegationId, evidenceRef, showEvidence],
  );
  return (
    <Button size="sm" variant="outline" onPress={open}>
      {t("topicWorkbench.control.evidenceVersion", { version: evidenceRef.evidenceRevision })}
    </Button>
  );
}

function TopicConclusion({
  conclusion,
  summary,
  showEvidence,
  openSource,
  requestConclusion,
}: {
  conclusion: TopicControlConclusion;
  summary?: string;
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
    <View style={styles.conclusion} testID={`topic-control-conclusion-${conclusion.delegationId}`}>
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
  reportsExpanded,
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
  reportsExpanded: boolean;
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
  } | null>(null);
  const evidence =
    pinned?.authority === controlSignal &&
    pinned?.client === client &&
    !controlSignal?.aborted &&
    pinned.evidence.scope.topicKey === control.scope.topicKey &&
    sameTopicScope(pinned.evidence.scope, control.scope)
      ? pinned.evidence
      : null;
  const scope = control.scope;
  const showEvidence = useCallback(
    (delegationId: string, ref: TopicControlEvidenceRef) => {
      if (!canOpenEvidence || controlSignal?.aborted) return;
      setPinned({ evidence: { scope, delegationId, ref }, authority: controlSignal, client });
    },
    [canOpenEvidence, client, controlSignal, scope],
  );
  const { main, mainConclusion, conclusion } = selectTopicCardConclusion(control, serverId);
  const closeEvidence = useCallback(() => setPinned(null), []);

  return (
    <View style={styles.section}>
      {main
        ? (() => {
            const delegation = main;
            return (
              <View key={delegation.delegationId} style={styles.section}>
                {conclusion ? (
                  <TopicConclusion
                    conclusion={conclusion}
                    summary={currentSummary}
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
        <View style={styles.section} testID="topic-required-report-details">
          {control.reportCoverage.reports.map((report) => {
            const recipient =
              report.recipient ??
              control.delegations.find((entry) => entry.delegationId === report.delegationId)
                ?.recipient;
            return (
              <View
                key={report.delegationId}
                style={styles.actions}
                testID={`topic-control-report-${report.delegationId}`}
              >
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
              </View>
            );
          })}
        </View>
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
      {evidence && canOpenEvidence ? (
        <TopicEvidenceSheet
          client={client}
          source={evidence}
          close={closeEvidence}
          authority={controlSignal}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing[2] },
  drawerBackdrop: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "flex-end",
    backgroundColor: "rgba(0,0,0,0.35)",
    pointerEvents: "auto",
  },
  drawer: {
    flex: 1,
    width: "100%",
    maxWidth: 480,
    backgroundColor: theme.colors.surface0,
    borderLeftWidth: 1,
    borderLeftColor: theme.colors.border,
  },
  drawerScroll: { flex: 1 },
  drawerBody: { padding: theme.spacing[6] },
  conclusion: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.content },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
