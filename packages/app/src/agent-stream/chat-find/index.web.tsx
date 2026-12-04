import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { View, Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PaneFind, findShortcutPlatform, isFindShortcut, type PaneFindHandle } from "@/pane-find";
import { Button } from "@/components/ui/button";
import { usePaneFocus } from "@/panels/pane-context";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { hasActiveOverlay } from "@/keyboard";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import {
  FindUserMessageExpansionContext,
  type FindUserMessageExpansion,
} from "@/components/user-message/quote-expansion-context";
import { ChatFindModel, type ChatFindFailure } from "./model";
import { createFindViewport } from "./viewport.web";
import { FindSourceOriginalContext } from "../source-message-row";
import type { ChatFindProps, ChatFindExpansionProps } from "./types";

const SelectedMessage = createContext<string | null>(null);
const FAILURE_TEXT: Record<ChatFindFailure, string> = {
  connection: "paneFind.connectionFailure",
  historyChanged: "paneFind.historyChangedFailure",
  reveal: "paneFind.revealFailure",
};
const WIDGET_DATASET = { chatFindWidget: "true" };
const ROOT_STYLE = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  width: "100%",
  minWidth: 0,
  minHeight: 0,
  position: "relative",
  outline: "none",
} as const;
let nextHighlightId = 0;

/**
 * The message chat find has landed on, for surfaces that must keep it addressable:
 * the row that lifts its render cap, and the web virtualizer that has to mount every
 * block row of it so the whole message can be counted and highlighted.
 */
export function useChatFindSelectedMessageId(): string | null {
  return useContext(SelectedMessage);
}

export function ChatFindExpansion({ messageId, children }: ChatFindExpansionProps) {
  return children(useChatFindSelectedMessageId() === messageId);
}

export function ChatFind({
  agentId,
  serverId,
  epoch,
  items,
  viewportRef,
  revealLoadedMessage,
  visibleMessageIds,
  showAgentInteractions,
  hideSubagentReportsInStream = false,
  excludedSeqs,
  onRevealedMessageChange,
  children,
}: ChatFindProps & { onRevealedMessageChange?: (messageId: string | null) => void }) {
  const { t } = useTranslation();
  const widget = useRef<PaneFindHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const bindings = useRef({ viewportRef, revealLoadedMessage, visibleMessageIds });
  bindings.current = { viewportRef, revealLoadedMessage, visibleMessageIds };
  const onRevealChange = useRef(onRevealedMessageChange);
  const historyEpoch = useRef(epoch);
  const showInteractions = useRef(showAgentInteractions);
  const hideSubagentReports = useRef(hideSubagentReportsInStream);
  const [userMessageExpansion, setUserMessageExpansion] = useState<FindUserMessageExpansion | null>(
    null,
  );
  const [sourceOriginalRowId, setSourceOriginalRowId] = useState<string | null>(null);
  const [highlightName] = useState(() => `paseo-chat-find-${++nextHighlightId}`);
  const { isInteractive } = usePaneFocus();
  const active = useRetainedPanelActive();
  const model = useMemo(() => {
    let loadGeneration = 0;
    const viewport = createFindViewport({
      getBindings: () => bindings.current,
      getRoot: () => root.current,
      highlightName,
      setUserMessageExpansion,
      setSourceOriginalRowId,
    });
    return new ChatFindModel({
      search(query, cursor) {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) return Promise.reject(new Error("Host disconnected"));
        return client.searchAgentTimeline({
          agentId,
          query,
          cursor,
          hideAgentInteractions: !showInteractions.current,
          includeAgentSourceBodies:
            (!showInteractions.current && !hideSubagentReports.current) || undefined,
        });
      },
      load(targetEpoch, seq) {
        const generation = loadGeneration;
        return getHostRuntimeStore().fetchAgentTimeline(
          serverId,
          agentId,
          planTimelinePromptJump({ epoch: targetEpoch, seq }),
          { canApply: () => generation === loadGeneration },
        );
      },
      reveal(messageId, query, occurrence, signal) {
        if (!signal.aborted) onRevealChange.current?.(messageId);
        return viewport.reveal(messageId, query, occurrence, signal);
      },
      clear() {
        loadGeneration++;
        onRevealChange.current?.(null);
        viewport.clear();
      },
    });
  }, [agentId, serverId, highlightName]);
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  useLayoutEffect(() => {
    onRevealChange.current = onRevealedMessageChange;
  }, [onRevealedMessageChange]);
  useLayoutEffect(() => {
    // A cleared history invalidates a selection too. A replacement with a new
    // epoch is reported by the model as changed history.
    if (historyEpoch.current !== null && epoch === null) model.close();
    historyEpoch.current = epoch;
    model.updateHistory(epoch, items, !showAgentInteractions, excludedSeqs);
  }, [model, epoch, items, showAgentInteractions, excludedSeqs]);
  useLayoutEffect(() => {
    showInteractions.current = showAgentInteractions;
    hideSubagentReports.current = hideSubagentReportsInStream;
    return () => model.close();
  }, [model, showAgentInteractions, hideSubagentReportsInStream]);
  useLayoutEffect(() => {
    if (!active) model.close();
  }, [active, model]);
  useEffect(() => {
    if (!active || !isInteractive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || hasActiveOverlay() || isImeComposingKeyboardEvent(event))
        return;
      if (isFindShortcut(event, findShortcutPlatform())) {
        event.preventDefault();
        model.open();
        widget.current?.focus();
      }
    };
    // React Native TextInput stops bubbling key events, including from the composer.
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [active, isInteractive, model]);
  const close = useCallback(() => {
    model.close();
    viewportRef.current?.focus?.();
  }, [model, viewportRef]);
  let status = "";
  if (state.phase === "searching") status = t("paneFind.searching");
  else if (state.phase === "loading") status = t("paneFind.loading");
  else if (state.phase === "error") status = t("paneFind.failed");
  else if (state.query.trim())
    status = state.count
      ? t("paneFind.position", { current: state.occurrence + 1, total: state.count })
      : t("paneFind.noMatches");
  return (
    <div ref={root} tabIndex={-1} style={ROOT_STYLE}>
      <style>{`::highlight(${highlightName}) { background-color: ${styles.highlight.backgroundColor}; color: ${styles.highlight.color}; }`}</style>
      <SelectedMessage.Provider value={state.selectedItemId}>
        <FindUserMessageExpansionContext.Provider value={userMessageExpansion}>
          <FindSourceOriginalContext.Provider value={sourceOriginalRowId}>
            {children}
          </FindSourceOriginalContext.Provider>
        </FindUserMessageExpansionContext.Provider>
      </SelectedMessage.Provider>
      {state.open && (
        <View style={styles.overlay} dataSet={WIDGET_DATASET}>
          <PaneFind
            ref={widget}
            query={state.query}
            status={status}
            canNavigate={state.phase === "ready" && state.count > 0}
            onQueryChange={model.setQuery}
            onNext={model.next}
            onPrevious={model.previous}
            onClose={close}
          />
          {state.failure && (
            <View style={styles.error}>
              <Text style={styles.errorText}>{t(FAILURE_TEXT[state.failure])}</Text>
              <Button size="sm" variant="ghost" onPress={model.retry}>
                {t("paneFind.retry")}
              </Button>
            </View>
          )}
        </View>
      )}
    </div>
  );
}
const styles = StyleSheet.create((theme) => ({
  overlay: {
    position: "absolute",
    top: theme.spacing[2],
    right: theme.spacing[3],
    zIndex: 10,
    maxWidth: "100%",
  },
  error: {
    flexDirection: "row",
    alignItems: "center",
    padding: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
  },
  errorText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, flex: 1 },
  highlight: { backgroundColor: theme.colors.statusWarning, color: theme.colors.surface0 },
}));
