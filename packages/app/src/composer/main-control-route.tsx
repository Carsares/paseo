import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { classifyMainControlRouteDraft } from "@getpaseo/client";
import { ArrowRight, X } from "lucide-react-native";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ComposerAttachment } from "@/attachments/types";
import { Button } from "@/components/ui/button";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import type { BurstInput } from "./burst/model";
import type { ComposerTextSource } from "./text-source";
import type { MessagePayload } from "./types";
import type { Theme } from "@/styles/theme";

type Recommend = DaemonClient["recommendMainControlRoute"];
type Recommendation = Awaited<ReturnType<Recommend>>["recommendations"][number];
type RouteDraftPart = Parameters<typeof classifyMainControlRouteDraft>[0][number];
export type MainControlRouteTarget = Recommendation["target"];

export interface MainControlRouteDelivery {
  target: MainControlRouteTarget;
  key: string;
  attachmentProfile?: "topic-thread";
  canWrite(): boolean;
  submit?(
    payload: MessagePayload,
    quotesInlined: boolean,
    stillCurrent: () => boolean,
  ): Promise<void>;
}

export interface MainControlRouteScope {
  modelKey?: string;
  contextKey: string;
  canRequest(): boolean;
  resolveTarget(target: MainControlRouteTarget): MainControlRouteDelivery | null;
  classify(
    parts: readonly RouteDraftPart[],
    hasAttachments: boolean,
  ): ReturnType<typeof classifyMainControlRouteDraft>;
}

export function toRouteDraftPart({
  text,
  attachments,
}: BurstInput<ComposerAttachment>): RouteDraftPart {
  const filePaths = attachments.flatMap((attachment) => {
    if (attachment.kind === "workspace_file") return [attachment.path];
    if (attachment.kind === "file") return [attachment.attachment.fileName];
    return [];
  });
  return { text, filePaths };
}

interface Preview {
  requestId: string;
  draftVersion: string;
  recommendations: Recommendation[];
}

interface Draft {
  stage: readonly BurstInput<ComposerAttachment>[];
  attachments: readonly ComposerAttachment[];
  canRequest(): boolean;
  workspaceId: string;
  mainAgentId: string;
  modelKey: string;
  contextKey: string;
  client: DaemonClient;
}

let nextDraftVersion = 0;
const PREVIEW_DELAY_MS = 400;

export function useMainControlRoutePreview(draft: Draft | null, source: ComposerTextSource) {
  const [preview, setPreview] = useState<(Preview & { draft: Draft }) | null>(null);
  const active = useRef<{
    cancel: () => void;
    consume: (result: Preview, target: MainControlRouteTarget) => boolean;
  } | null>(null);

  useLayoutEffect(() => {
    if (!draft) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let accepted: Preview | null = null;
    let previousText: string | undefined;

    function cancel() {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
      accepted = null;
      setPreview(null);
    }

    function update() {
      if (!draft) return;
      const tail = source.getSnapshot();
      // Selection-only publications and attachment work that does not change the draft
      // should not rearm a dismissed preview.
      if (tail === previousText) return;
      previousText = tail;
      cancel();
      const parts = [...draft.stage.map(({ text }) => text), tail];
      const text = parts.filter((part) => part.trim()).join("\n\n");
      const hasAttachments =
        draft.attachments.length > 0 || draft.stage.some((part) => part.attachments.length > 0);
      if (!text || classifyMainControlRouteDraft(parts, [], hasAttachments).kind !== "unresolved") {
        return;
      }
      const draftVersion = String(++nextDraftVersion);
      timer = setTimeout(() => {
        if (source.getSnapshot() !== tail || !draft.canRequest()) return;
        const controller = new AbortController();
        request = controller;
        void draft.client
          .recommendMainControlRoute(
            {
              workspaceId: draft.workspaceId,
              mainAgentId: draft.mainAgentId,
              draftVersion,
              text,
              parts,
              hasAttachments,
            },
            { signal: controller.signal },
          )
          .then((result) => {
            if (
              request !== controller ||
              controller.signal.aborted ||
              result.draftVersion !== draftVersion ||
              !result.requestId ||
              !draft.canRequest() ||
              source.getSnapshot() !== tail
            )
              return;
            accepted = result;
            return setPreview({ ...result, draft });
          })
          .catch(() => {});
      }, PREVIEW_DELAY_MS);
    }

    active.current = {
      cancel,
      consume(result, target) {
        if (
          !accepted ||
          accepted.requestId !== result.requestId ||
          accepted.draftVersion !== result.draftVersion ||
          !draft?.canRequest() ||
          source.getSnapshot() !== previousText ||
          !accepted.recommendations.some(
            (item) => item.target.kind === target.kind && item.target.id === target.id,
          )
        )
          return false;
        cancel();
        return true;
      },
    };
    const unsubscribe = source.subscribe(update);
    update();
    return () => {
      unsubscribe();
      clearTimeout(timer);
      request?.abort();
      active.current = null;
    };
  }, [draft, source]);

  const current = draft && preview?.draft === draft ? preview : null;
  return {
    preview: current,
    dismiss: () => active.current?.cancel(),
    consume: (target: MainControlRouteTarget) =>
      Boolean(current && active.current?.consume(current, target)),
  };
}

const DismissIcon = withUnistyles(X);
const dismissIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export function MainControlRouteRecommendations({
  recommendations,
  onSelect,
  onDismiss,
}: {
  recommendations: readonly Recommendation[];
  onSelect: (target: MainControlRouteTarget) => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  if (!recommendations.length) return null;
  return (
    <View style={styles.bar} testID="main-control-route-recommendations">
      <View style={styles.candidates}>
        {recommendations.map((recommendation) => (
          <RouteChoice
            key={JSON.stringify([recommendation.target.kind, recommendation.target.id])}
            recommendation={recommendation}
            single={recommendations.length === 1}
            onSelect={onSelect}
          />
        ))}
      </View>
      <ToolbarButton
        compact
        label={t("mainControlAuxiliary.dismissRecommendation")}
        onPress={onDismiss}
      >
        <DismissIcon size={16} uniProps={dismissIconColor} />
      </ToolbarButton>
    </View>
  );
}

function RouteChoice({
  recommendation,
  single,
  onSelect,
}: {
  recommendation: Recommendation;
  single: boolean;
  onSelect: (target: MainControlRouteTarget) => void;
}) {
  const { target, title, reason } = recommendation;
  const select = useCallback(() => onSelect(target), [onSelect, target]);
  return (
    <View style={styles.candidate}>
      <Button
        variant={single ? "outline" : "secondary"}
        size="sm"
        leftIcon={ArrowRight}
        onPress={select}
        testID={`main-control-route-${target.kind}-${target.id}`}
      >
        {title}
      </Button>
      <Text style={styles.reason} numberOfLines={2}>
        {reason}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  bar: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  candidates: { flex: 1, flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  candidate: { flexShrink: 1, alignItems: "flex-start", gap: theme.spacing[1] },
  reason: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
