import React, { useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CircleCheck, ExternalLink } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import type {
  CheckoutPipeline,
  CheckoutPipelineJob,
  CheckoutPipelineStage,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Button } from "@/components/ui/button";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useOptionalPaneContext } from "@/panels/pane-context";
import { GitRecoveryPreview } from "@/git/recovery/preview";
import { captureRecoveryScope, verifyRecoveryBranch } from "@/git/recovery/target";
import { makeRecoveryDraft, type RecoveryDraft } from "@/git/recovery/draft";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { GitLabIcon } from "@/components/icons/gitlab-icon";
import {
  definePaneContribution,
  type ClientForgeViewModule,
  type PaneChecksSlotContext,
} from "@/git/client-forge-module";
import { openExternalUrl } from "@/utils/open-external-url";
import { formatDuration } from "@/utils/time";
import { COUNTED_CHECK_PRESENTATIONS } from "@/git/check-presentation";
import { CheckPresentationIcon } from "@/git/check-presentation.view";
import {
  CheckPresentationSummaryPill,
  Section,
  foregroundMutedColorMapping,
  sectionKitStyles,
  successColorMapping,
} from "@/git/pull-request-panel/section-kit";
import { useGitLabPipeline } from "@/git/pull-request-panel/use-pipeline";
import {
  classifyGitlabPipelineJob,
  deriveGitlabApprovals,
  deriveGitlabPipelineSummary,
  countGitlabPipelineJobs,
  GitlabMergeFactsSchema,
  isPipelineActiveStatus,
  mapPipelineStatus,
  type GitlabApprovals,
  type GitlabMergeFacts,
  type GitlabPipelineSummary,
} from "./gitlab";

function renderGitlabHeaderMeta(facts: GitlabMergeFacts): ReactNode {
  const approvals = deriveGitlabApprovals(facts);
  if (!approvals) {
    return null;
  }
  return <GitlabApprovalsBadge approvals={approvals} />;
}

function renderGitlabChecksSection(facts: GitlabMergeFacts, ctx: PaneChecksSlotContext): ReactNode {
  if (!ctx.enabled) {
    return null;
  }
  const summary = deriveGitlabPipelineSummary(facts);
  if (!summary) {
    return null;
  }
  return (
    <GitLabPipelineSection
      serverId={ctx.serverId}
      cwd={ctx.cwd}
      changeRequestNumber={ctx.changeRequestNumber}
      summary={summary}
      open={ctx.open}
      onToggle={ctx.onToggle}
      canFetchCheckDetails={ctx.canFetchCheckDetails}
    />
  );
}

const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedExternalLink = withUnistyles(ExternalLink);

function GitlabApprovalsBadge({ approvals }: { approvals: GitlabApprovals }) {
  const { t } = useTranslation();
  return (
    <View style={styles.approvalsBadge} testID="pr-pane-approvals">
      <ThemedCircleCheck
        size={11}
        uniProps={
          approvals.given >= approvals.required ? successColorMapping : foregroundMutedColorMapping
        }
      />
      <Text style={styles.approvalsText}>
        {t("workspace.git.pr.approvals", { given: approvals.given, required: approvals.required })}
      </Text>
    </View>
  );
}

function pipelineLinkStyle({ hovered }: { hovered?: boolean }) {
  return [sectionKitStyles.checkRow, styles.link, Boolean(hovered) && styles.hoverable];
}

function jobRowPressableStyle({ hovered }: { hovered?: boolean }) {
  return [styles.pipelineJobRow, Boolean(hovered) && styles.hoverable];
}

function formatPipelineDuration(seconds: number | null): string {
  if (seconds === null || seconds <= 0) {
    return "";
  }
  return formatDuration(seconds * 1000);
}

function GitLabPipelineSection({
  serverId,
  cwd,
  changeRequestNumber,
  summary,
  open,
  onToggle,
  canFetchCheckDetails,
}: {
  serverId: string;
  cwd: string;
  changeRequestNumber: number;
  summary: GitlabPipelineSummary;
  open: boolean;
  onToggle: () => void;
  canFetchCheckDetails: boolean;
}) {
  const { t } = useTranslation();
  const { pipeline, isLoading, isPlaceholderData, error } = useGitLabPipeline({
    serverId,
    cwd,
    pipelineId: summary.id,
    changeRequestNumber,
    enabled: open && canFetchCheckDetails,
    live: isPipelineActiveStatus(summary.rawStatus),
  });

  const currentPipeline = !isPlaceholderData && pipeline?.id === summary.id ? pipeline : null;
  const counts = useMemo(
    () => countGitlabPipelineJobs((currentPipeline?.stages ?? []).flatMap((stage) => stage.jobs)),
    [currentPipeline],
  );
  const recovery = usePipelineRecovery({
    serverId,
    cwd,
    changeRequestNumber,
    summary,
    pipeline: currentPipeline,
    open,
  });

  const totalCounted = Object.values(counts).reduce((total, count) => total + count, 0);
  const showBreakdown = !isPlaceholderData && totalCounted > 0;
  const displayCounts = showBreakdown ? counts : countGitlabPipelineJobs([]);

  const sectionSummary = (
    <>
      {COUNTED_CHECK_PRESENTATIONS.map((presentation) => (
        <CheckPresentationSummaryPill
          key={presentation}
          count={displayCounts[presentation]}
          presentation={presentation}
          testID={`pr-pane-pipeline-${presentation}`}
        />
      ))}
      {showBreakdown ? null : <GitLabPipelineStatusIcon status={summary.rawStatus} />}
    </>
  );

  return (
    <Section
      title={t("workspace.git.pr.sections.pipeline")}
      open={open}
      onToggle={onToggle}
      summary={sectionSummary}
    >
      <PipelineSummaryRow
        summary={summary}
        onInvestigate={!isLoading ? recovery.openPipeline : undefined}
      />
      {isLoading ? (
        <Text style={sectionKitStyles.emptyText}>
          {t("workspace.git.pr.empty.loadingPipeline")}
        </Text>
      ) : null}
      {!isLoading && pipeline && pipeline.stages.length === 0 ? (
        <Text style={sectionKitStyles.emptyText}>{t("workspace.git.pr.empty.noJobs")}</Text>
      ) : null}
      {!isLoading && currentPipeline
        ? currentPipeline.stages.map((stage) => (
            <PipelineStageGroup key={stage.name} stage={stage} onInvestigate={recovery.openJob} />
          ))
        : null}
      {!isLoading && !pipeline && error ? (
        <Text style={sectionKitStyles.emptyText}>
          {t("workspace.git.pr.empty.pipelineJobsLoadFailed")}
        </Text>
      ) : null}
      {recovery.preview}
    </Section>
  );
}

function PipelineSummaryRow({
  summary,
  onInvestigate,
}: {
  summary: GitlabPipelineSummary;
  onInvestigate?: () => void;
}) {
  const open = useCallback(() => {
    if (summary.url) void openExternalUrl(summary.url);
  }, [summary.url]);
  return (
    <View style={styles.recoveryRow}>
      <Pressable
        onPress={open}
        style={pipelineLinkStyle}
        disabled={!summary.url}
        testID="pr-pane-pipeline-link"
      >
        <GitLabPipelineStatusIcon status={summary.rawStatus} />
        <Text style={sectionKitStyles.checkName} numberOfLines={1}>
          {`Pipeline #${summary.id}`}
        </Text>
        {summary.rawStatus ? (
          <Text style={sectionKitStyles.checkWorkflow} numberOfLines={1}>
            {summary.rawStatus}
          </Text>
        ) : null}
        {summary.url ? (
          <View style={sectionKitStyles.checkTrailing}>
            <ThemedExternalLink size={12} uniProps={foregroundMutedColorMapping} />
          </View>
        ) : null}
      </Pressable>
      {summary.status === "failure" && onInvestigate ? (
        <PipelineRecoveryButton onPress={onInvestigate} />
      ) : null}
    </View>
  );
}

function PipelineStageGroup({
  stage,
  onInvestigate,
}: {
  stage: CheckoutPipelineStage;
  onInvestigate: (job: CheckoutPipelineJob) => void;
}) {
  return (
    <View>
      <View style={styles.pipelineStageHeader}>
        <GitLabPipelineStatusIcon status={stage.status} />
        <Text style={styles.pipelineStageName} numberOfLines={1}>
          {stage.name}
        </Text>
      </View>
      {stage.jobs.map((job) => (
        <PipelineJobRow key={job.id} job={job} onInvestigate={onInvestigate} />
      ))}
    </View>
  );
}

function PipelineJobRow({
  job,
  onInvestigate,
}: {
  job: CheckoutPipelineJob;
  onInvestigate: (job: CheckoutPipelineJob) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    if (job.url) {
      void openExternalUrl(job.url);
    }
  }, [job.url]);
  const duration = formatPipelineDuration(job.durationSeconds);
  const investigate = useStableEvent(() => onInvestigate(job));
  return (
    <View style={styles.recoveryRow}>
      <Pressable onPress={handlePress} style={jobRowPressableStyle} disabled={!job.url}>
        <GitLabPipelineStatusIcon status={job.status} allowFailure={job.allowFailure} />
        <Text style={sectionKitStyles.checkName} numberOfLines={1}>
          {job.name}
        </Text>
        {job.allowFailure ? (
          <Text style={sectionKitStyles.checkWorkflow} numberOfLines={1}>
            {t("workspace.git.pr.empty.allowedToFail")}
          </Text>
        ) : null}
        <View style={sectionKitStyles.checkTrailing}>
          {duration ? <Text style={sectionKitStyles.checkDuration}>{duration}</Text> : null}
        </View>
      </Pressable>
      {classifyGitlabPipelineJob(job) === "failure" ? (
        <PipelineRecoveryButton onPress={investigate} />
      ) : null}
    </View>
  );
}

function PipelineRecoveryButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <Button variant="ghost" size="sm" onPress={onPress} testID="git-recovery-open-gitlab">
      {t("gitRecovery.title", { defaultValue: "Investigate with Agent" })}
    </Button>
  );
}

type PrStatus = Awaited<ReturnType<DaemonClient["checkoutPrStatus"]>>["status"];

function currentPipelineKey(status: PrStatus, number: number, pipelineId: number) {
  const facts = GitlabMergeFactsSchema.safeParse(status?.forgeSpecific);
  if (!status || status.number !== number || !facts.success) return null;
  const summary = deriveGitlabPipelineSummary(facts.data);
  if (!summary || summary.id !== pipelineId) return null;
  return JSON.stringify([status.number, status.url, status.headSha, status.state, summary]);
}

function failedJobKey(pipeline: CheckoutPipeline | null, jobId: number) {
  const job = pipeline?.stages.flatMap((stage) => stage.jobs).find(({ id }) => id === jobId);
  if (!pipeline || !job || classifyGitlabPipelineJob(job) !== "failure") return null;
  return JSON.stringify([pipeline.id, pipeline.sha, pipeline.ref, job.id, job.stage, job.name]);
}

function failedPipelineKey(pipeline: CheckoutPipeline | null) {
  if (!pipeline || mapPipelineStatus(pipeline.status) !== "failure") return null;
  return JSON.stringify([pipeline.id, pipeline.sha, pipeline.ref]);
}

interface PipelineRecovery {
  draft: RecoveryDraft;
  prKey: string | null;
  jobId: number | null;
  jobKey: string | null;
  pipelineKey: string | null;
  branchKnown: boolean;
}

function usePipelineRecovery({
  serverId,
  cwd,
  changeRequestNumber,
  summary,
  pipeline,
  open,
}: {
  serverId: string;
  cwd: string;
  changeRequestNumber: number;
  summary: GitlabPipelineSummary;
  pipeline: CheckoutPipeline | null;
  open: boolean;
}) {
  const { t } = useTranslation();
  const pane = useOptionalPaneContext();
  const { status } = useCheckoutStatusQuery({ serverId, cwd });
  const { status: request } = useCheckoutPrStatusQuery({ serverId, cwd });
  const branchKnown = status?.isGit === true && !status.error;
  const prKey = currentPipelineKey(request, changeRequestNumber, summary.id);
  const [recovery, setRecovery] = useState<PipelineRecovery | null>(null);
  const close = useCallback(() => setRecovery(null), []);
  const openRecovery = useStableEvent((job: CheckoutPipelineJob | null) => {
    const jobId = job?.id ?? null;
    const jobKey = jobId === null ? null : failedJobKey(pipeline, jobId);
    const pipelineKey = failedPipelineKey(pipeline);
    if (job ? !jobKey : summary.status !== "failure" || (pipeline && !pipelineKey)) return;
    const scope = captureRecoveryScope(
      {
        serverId,
        cwd,
        repoRoot: branchKnown ? status.repoRoot : cwd,
        branch: branchKnown ? status.currentBranch : null,
      },
      pane?.workspaceId,
    );
    const subject = t("gitRecovery.pipelineSubject", {
      defaultValue: "MR !{{request}} · Pipeline #{{pipeline}}",
      request: changeRequestNumber,
      pipeline: summary.id,
    });
    const evidence = JSON.stringify(
      {
        mergeRequest: { number: changeRequestNumber, url: request?.url },
        pipeline: {
          id: summary.id,
          url: summary.url,
          status: summary.rawStatus,
          sha: pipeline?.sha,
        },
        job: job && {
          id: job.id,
          name: job.name,
          stage: job.stage,
          status: job.status,
          url: job.url,
        },
      },
      null,
      2,
    );
    setRecovery({
      draft: makeRecoveryDraft({ scope, kind: "check", subject, evidence, missingLogs: true }),
      prKey,
      jobId,
      jobKey,
      pipelineKey,
      branchKnown,
    });
  });
  const openPipeline = useCallback(() => openRecovery(null), [openRecovery]);
  const isCurrent = useStableEvent(() => {
    if (!open || !recovery || prKey !== recovery.prKey) return false;
    if (recovery.draft.scope.serverId !== serverId || recovery.draft.scope.cwd !== cwd) {
      return false;
    }
    if (recovery.jobId === null) {
      return (
        summary.status === "failure" &&
        (recovery.pipelineKey === null || failedPipelineKey(pipeline) === recovery.pipelineKey)
      );
    }
    return failedJobKey(pipeline, recovery.jobId) === recovery.jobKey;
  });
  const verify = useStableEvent(async (client: DaemonClient) => {
    if (!recovery?.prKey || !(await verifyRecoveryBranch(client, recovery.draft.scope)))
      return false;
    const response = await client.checkoutPrStatus(cwd);
    if (
      response.error ||
      currentPipelineKey(response.status, changeRequestNumber, summary.id) !== recovery.prKey
    ) {
      return false;
    }
    if (recovery.jobId === null && recovery.pipelineKey === null) return true;
    const result = await client.checkoutForgeGetCheckDetails({
      cwd,
      checkRunId: summary.id,
      changeRequestNumber,
    });
    if (!result.success || result.details?.checkRunId !== summary.id) return false;
    const current = result.details.pipeline ?? null;
    return recovery.jobId === null
      ? failedPipelineKey(current) === recovery.pipelineKey
      : failedJobKey(current, recovery.jobId) === recovery.jobKey;
  });
  const preview = recovery ? (
    <GitRecoveryPreview
      standalone
      draft={recovery.draft}
      isCurrent={isCurrent}
      verify={verify}
      canSend={recovery.branchKnown && !!recovery.prKey}
      branchKnown={recovery.branchKnown}
      onClose={close}
    />
  ) : null;
  const hasFailedJobs = pipeline?.stages.some(({ jobs }) =>
    jobs.some((job) => classifyGitlabPipelineJob(job) === "failure"),
  );
  const canOpenPipeline = !hasFailedJobs && (!pipeline || failedPipelineKey(pipeline) !== null);
  return {
    preview,
    openJob: openRecovery,
    openPipeline: canOpenPipeline ? openPipeline : undefined,
  };
}

function GitLabPipelineStatusIcon({
  status,
  allowFailure = false,
}: {
  status: string;
  allowFailure?: boolean;
}) {
  const presentation = classifyGitlabPipelineJob({ status, allowFailure });
  return <CheckPresentationIcon presentation={presentation} size={14} />;
}

export const gitlabForgeView = {
  id: "gitlab",
  icon: GitLabIcon,
  brandColor: {
    light: "#FC6D26",
    dark: "#FC6D26",
  },
  paneContributions: [
    definePaneContribution(GitlabMergeFactsSchema, {
      renderHeaderMeta: renderGitlabHeaderMeta,
      renderChecksSection: renderGitlabChecksSection,
    }),
  ],
} satisfies ClientForgeViewModule;

const styles = StyleSheet.create((theme) => ({
  recoveryRow: { flexDirection: "row", alignItems: "center", paddingRight: theme.spacing[2] },
  link: { flex: 1, minWidth: 0 },
  approvalsBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  approvalsText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  hoverable: {
    backgroundColor: theme.colors.surface1,
  },
  pipelineStageHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  pipelineStageName: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    flexShrink: 1,
  },
  pipelineJobRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingRight: theme.spacing[3],
    paddingLeft: theme.spacing[6],
    minHeight: 32,
  },
}));
