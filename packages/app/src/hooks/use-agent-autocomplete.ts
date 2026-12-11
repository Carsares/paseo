import { useCallback, useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { AutocompleteOption, AutocompleteStatus } from "@/components/ui/autocomplete";
import { findHighlightRanges } from "@/components/ui/highlighted-text-segments";
import {
  useAutocompleteCommands,
  type AgentSlashCommand,
  type DraftCommandConfig,
  type DraftCommandTarget,
} from "@/agent-commands";
import { orderAutocompleteOptions } from "@/components/ui/autocomplete-utils";
import { useAutocomplete } from "./use-autocomplete";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { pluginDisplayName, usePluginList } from "@/plugins/plugin-list";
import { resolveProviderLabel } from "@/utils/provider-definitions";
import {
  availableClientSlashCommands,
  resolveClientSlashCommand,
  type ClientSlashCommand,
} from "@/client-slash-commands";
import type { PluginClientSlashCommand } from "@/plugins/client-slash-commands";
import { mergeSlashCommandSources } from "@/plugins/client-slash-commands/model";
import {
  applySlashCommandReplacement,
  filterAndRankCommandAutocompleteEntries,
  filterInlineSkillCommandEntries,
  findActiveSlashCommand,
  type SlashCommandRange,
} from "@/utils/agent-command-autocomplete";
import type { MentionCandidate, MentionSearchResult } from "@getpaseo/protocol/entity-mentions";
import type { MentionTokenRange } from "@/attachments/types";
import {
  applyEntityMentionSelection,
  formatMentionDeliveryPolicy,
  routeMentionQuery,
} from "@/composer/entity-mentions";
import {
  applyFileMentionReplacement,
  findActiveFileMention,
  type FileMentionRange,
} from "@/utils/file-mention-autocomplete";

interface UseAgentAutocompleteInput {
  userInput: string;
  cursorIndex: number;
  setUserInput: (nextValue: string, selection?: { start: number; end: number }) => void;
  serverId: string;
  agentId: string;
  draft?: DraftCommandTarget;
  onAutocompleteApplied?: () => void;
  onSelectEntityMention?: (selection: {
    candidate: MentionCandidate;
    range: MentionTokenRange;
  }) => void;
  onClientSlashCommand?: (command: ClientSlashCommand) => void;
  canExecuteClientSlashCommand?: boolean;
  allowSideChat?: boolean;
  pluginClientSlashCommands?: readonly PluginClientSlashCommand[];
}

interface AgentAutocompleteKeyPressEvent {
  key: string;
  preventDefault: () => void;
  input: AgentAutocompleteInputSnapshot;
}

interface AgentAutocompleteInputSnapshot {
  text: string;
  selection: { start: number; end: number };
}

type AgentAutocompleteOption =
  | (AutocompleteOption & { type: "client_command"; command: ClientSlashCommand })
  | (AutocompleteOption & {
      type: "plugin_command";
      command: PluginClientSlashCommand;
    })
  | (AutocompleteOption & { type: "provider_command" })
  | (AutocompleteOption & {
      type: "workspace_entry";
      entryPath: string;
      mention: FileMentionRange;
    })
  | (AutocompleteOption & {
      type: "entity_mention";
      candidate: MentionCandidate;
      mention: FileMentionRange;
    });

interface AgentAutocompleteResult {
  isVisible: boolean;
  options: AutocompleteOption[];
  selectedIndex: number;
  /** Shown in place of options; set exactly when `options` is empty. */
  status: AutocompleteStatus | null;
  onSelectOption: (option: AutocompleteOption, input?: AgentAutocompleteInputSnapshot) => void;
  onKeyPress: (event: AgentAutocompleteKeyPressEvent) => boolean;
}

interface AgentAutocompleteSnapshot {
  text: string;
  slashCommand: SlashCommandRange | null;
  fileMention: FileMentionRange | null;
}

function resolveAgentAutocompleteSnapshot(input: {
  input?: AgentAutocompleteInputSnapshot;
  userInput: string;
  cursorIndex: number;
  activeSlashCommand: SlashCommandRange | null;
  activeFileMention: FileMentionRange | null;
}): AgentAutocompleteSnapshot {
  if (!input.input) {
    return {
      text: input.userInput,
      slashCommand: input.activeSlashCommand,
      fileMention: input.activeFileMention,
    };
  }

  const text = input.input.text;
  const cursorIndex = input.input.selection.start;
  return {
    text,
    slashCommand: findActiveSlashCommand({ text, cursorIndex }),
    fileMention: findActiveFileMention({ text, cursorIndex }),
  };
}

function isSameSlashCommand(a: SlashCommandRange | null, b: SlashCommandRange | null): boolean {
  return a?.start === b?.start && a?.query === b?.query;
}

function isSameFileMention(a: FileMentionRange | null, b: FileMentionRange | null): boolean {
  return a?.start === b?.start && a?.query === b?.query;
}

interface DirectorySuggestionEntry {
  path: string;
  kind: "file" | "directory";
}

type AvailableCommand =
  | { source: "client"; command: ClientSlashCommand }
  | { source: "plugin"; command: PluginClientSlashCommand }
  | { source: "provider"; command: AgentSlashCommand };

function resolveDraftQueryConfig(draft?: DraftCommandTarget): DraftCommandConfig | undefined {
  if (draft?.status !== "ready") {
    return undefined;
  }

  const draftConfig = draft.config;
  const cwd = draftConfig.cwd.trim();
  const modeId = draftConfig.modeId?.trim() ?? "";
  const model = draftConfig.model?.trim() ?? "";
  const thinkingOptionId = draftConfig.thinkingOptionId?.trim() ?? "";
  const providerOptions = draftConfig.providerOptions;
  return {
    provider: draftConfig.provider,
    cwd,
    ...(modeId ? { modeId } : {}),
    ...(model ? { model } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(providerOptions && Object.keys(providerOptions).length > 0 ? { providerOptions } : {}),
  };
}

function mapDirectorySuggestionsToEntries(payload: {
  entries?: Array<{ path: string; kind: string }>;
  directories?: string[];
}): DirectorySuggestionEntry[] {
  if (Array.isArray(payload.entries) && payload.entries.length > 0) {
    return payload.entries.flatMap((entry) => {
      if (
        !entry ||
        typeof entry.path !== "string" ||
        (entry.kind !== "file" && entry.kind !== "directory")
      ) {
        return [];
      }
      return [{ path: entry.path, kind: entry.kind }];
    });
  }

  return (payload.directories ?? []).map((path) => ({
    path,
    kind: "directory" as const,
  }));
}

const CLIENT_COMMAND_ICONS = {
  "archive-agent": "archive",
  "replace-agent-with-draft": "new-draft",
  "side-chat": "new-draft",
} as const satisfies Record<ClientSlashCommand["kind"], AutocompleteOption["icon"]>;

interface CommandOptionContext {
  query: string;
  pluginNames: ReadonlyMap<string, string>;
  t: TFunction;
}

function mapCommandToOption(
  entry: AvailableCommand,
  context: CommandOptionContext,
): AgentAutocompleteOption {
  const command = entry.command;
  const base = {
    id: command.name,
    label: `/${command.name}`,
    // The label carries a leading slash the query does not.
    labelMatches: findHighlightRanges(context.query, command.name).map((range) => ({
      start: range.start + 1,
      length: range.length,
    })),
    argumentHint: command.argumentHint || undefined,
  };
  if (entry.source === "client") {
    return {
      ...base,
      type: "client_command",
      command: entry.command,
      icon: CLIENT_COMMAND_ICONS[entry.command.kind],
      description: context.t(entry.command.descriptionKey),
      tag: "Paseo",
    };
  }
  if (entry.source === "plugin") {
    return {
      ...base,
      type: "plugin_command",
      command: entry.command,
      icon: "plugin",
      description: entry.command.description,
      tag: context.pluginNames.get(entry.command.pluginId) ?? entry.command.pluginId,
    };
  }
  const isSkill = entry.command.kind === "skill";
  return {
    ...base,
    type: "provider_command",
    icon: isSkill ? "skill" : "command",
    description: entry.command.description,
    tag: isSkill ? context.t("agentAutocomplete.skillTag") : undefined,
  };
}

type AutocompleteMode = "command" | "file" | null;

interface BuildAutocompleteOptionsInput {
  mode: AutocompleteMode;
  commands: AgentSlashCommand[];
  pluginCommands: readonly PluginClientSlashCommand[];
  pluginNames: ReadonlyMap<string, string>;
  isDraftContext: boolean;
  allowSideChat?: boolean;
  commandFilterQuery: string;
  activeSlashCommand: SlashCommandRange | null;
  activeFileMention: FileMentionRange | null;
  fileSuggestions: DirectorySuggestionEntry[];
  mentionCandidates: readonly MentionCandidate[];
  matchedSourcePrefix: boolean;
  mentionQuery: string;
  t: TFunction;
}

function resolveMentionHighlightQuery(query: string): string {
  const colonIndex = query.indexOf(":");
  return colonIndex >= 0 ? query.slice(colonIndex + 1).trim() : query.trim();
}

export function buildAutocompleteOptions(
  input: BuildAutocompleteOptionsInput,
): AgentAutocompleteOption[] {
  if (input.mode === "command") {
    const providerCommands = input.commands.map((command) => ({
      source: "provider" as const,
      command,
    }));
    const rootCommands: AvailableCommand[] = mergeSlashCommandSources({
      builtIn: availableClientSlashCommands({
        allowSideChat: input.allowSideChat && !input.isDraftContext,
        providerCommands: input.commands,
        pluginCommands: input.pluginCommands,
      }),
      plugins: input.pluginCommands,
      provider: input.commands,
      onPluginCollision(command, winner) {
        console.warn(
          `[Plugins] Client slash command /${command.name} from ${command.pluginId} ignored; ${winner} command wins`,
        );
      },
    })
      .filter((entry) => !input.isDraftContext || entry.source !== "built-in")
      .map((entry): AvailableCommand => {
        if (entry.source === "built-in") return { source: "client", command: entry.command };
        return entry;
      });
    const availableCommands: AvailableCommand[] =
      input.activeSlashCommand?.position === "inline"
        ? filterInlineSkillCommandEntries(providerCommands)
        : rootCommands;
    const matches = filterAndRankCommandAutocompleteEntries(
      availableCommands,
      input.commandFilterQuery,
    );
    const context = {
      query: input.commandFilterQuery,
      pluginNames: input.pluginNames,
      t: input.t,
    };
    return orderAutocompleteOptions(matches).map((entry) => mapCommandToOption(entry, context));
  }

  const activeFileMention = input.activeFileMention;
  if (input.mode === "file" && activeFileMention) {
    const highlightQuery = resolveMentionHighlightQuery(input.mentionQuery);
    const entityOptions: AgentAutocompleteOption[] = input.mentionCandidates.map((candidate) => {
      const label = `@${candidate.displayName}`;
      const labelMatches = highlightQuery
        ? findHighlightRanges(highlightQuery, candidate.displayName).map((range) => ({
            start: range.start + 1,
            length: range.length,
          }))
        : undefined;
      return {
        type: "entity_mention" as const,
        id: `mention:${candidate.pluginId}:${candidate.contactId}`,
        label,
        labelMatches,
        icon: candidate.targetType === "group" ? "group" : "person",
        description: candidate.subtitle,
        tag: candidate.channel,
        secondaryTag: formatMentionDeliveryPolicy(candidate.deliveryPolicy),
        candidate,
        mention: activeFileMention,
      };
    });
    const fileOptions: AgentAutocompleteOption[] = input.matchedSourcePrefix
      ? []
      : input.fileSuggestions.map((entry) => ({
          type: "workspace_entry" as const,
          id: `${entry.kind}:${entry.path}`,
          label: entry.path,
          icon: entry.kind,
          entryPath: entry.path,
          mention: activeFileMention,
        }));
    // Priority order is entity mentions first, then workspace files.
    // orderAutocompleteOptions reverses for above-input rendering so highest priority sits closest to the composer.
    return orderAutocompleteOptions([...entityOptions, ...fileOptions]);
  }

  return [];
}

function resolveAutocompleteMode(args: {
  showFileAutocomplete: boolean;
  showCommandAutocomplete: boolean;
}): AutocompleteMode {
  if (args.showFileAutocomplete) {
    return "file";
  }
  if (args.showCommandAutocomplete) {
    return "command";
  }
  return null;
}

export function resolveAutocompleteIsVisible(args: {
  mode: AutocompleteMode;
  canLoadCommands: boolean;
  serverId: string;
  autocompleteCwd: string;
  canSearchEntities: boolean;
}): boolean {
  if (args.mode === "command") {
    return args.canLoadCommands;
  }
  if (args.mode === "file") {
    return Boolean(args.serverId) && (args.autocompleteCwd.length > 0 || args.canSearchEntities);
  }
  return false;
}

function resolveCanLoadCommands(args: {
  serverId: string;
  agentId: string;
  isDraftContext: boolean;
}): boolean {
  if (!args.serverId) {
    return false;
  }
  return Boolean(args.agentId) || args.isDraftContext;
}

type CommandsState = "ready" | "loading" | "error";

function resolveCommandsState(input: {
  canListCommands: boolean;
  isLoading: boolean;
  isError: boolean;
}): CommandsState {
  if (!input.canListCommands) return "ready";
  if (input.isError) return "error";
  if (input.isLoading) return "loading";
  return "ready";
}

interface AutocompleteMenu {
  options: AgentAutocompleteOption[];
  status: AutocompleteStatus | null;
}

/**
 * One state for the open menu, so options and a loading or error row cannot both claim it:
 * while a status row shows there are no options for Enter or Tab to pick.
 */
function resolveCommandMenu(input: {
  commandsState: CommandsState;
  options: () => AgentAutocompleteOption[];
  providerLabel: string | null;
  error: Error | null;
  onRetry: () => void;
  emptyText: string;
  t: TFunction;
}): AutocompleteMenu {
  const { t } = input;
  if (input.commandsState === "loading") {
    const message = input.providerLabel
      ? t("agentAutocomplete.loadingProviderCommands", { provider: input.providerLabel })
      : t("agentAutocomplete.loadingCommands");
    return { options: [], status: { kind: "loading", message } };
  }
  if (input.commandsState === "error") {
    const title = input.providerLabel
      ? t("agentAutocomplete.providerCommandsFailed", { provider: input.providerLabel })
      : t("agentAutocomplete.commandsFailed");
    return {
      options: [],
      status: { kind: "error", title, reason: input.error?.message, onRetry: input.onRetry },
    };
  }
  return withEmptyStatus(input.options(), input.emptyText);
}

export function resolveFileMenu(input: {
  options: () => AgentAutocompleteOption[];
  fileEnabled: boolean;
  filePending: boolean;
  fileLoading: boolean;
  fileError: unknown;
  entityEnabled: boolean;
  entityPending: boolean;
  entityLoading: boolean;
  entityError: unknown;
  t: TFunction;
}): AutocompleteMenu {
  const options = input.options();
  if (options.length > 0) {
    return { options, status: null };
  }
  const isWaitingForFiles = input.fileEnabled && (input.filePending || input.fileLoading);
  const isWaitingForEntities = input.entityEnabled && (input.entityPending || input.entityLoading);
  if (isWaitingForFiles || isWaitingForEntities) {
    return {
      options: [],
      status: { kind: "loading", message: input.t("agentAutocomplete.searchingWorkspace") },
    };
  }
  const fileErrored = input.fileEnabled && input.fileError instanceof Error;
  const entityErrored = input.entityEnabled && input.entityError instanceof Error;
  const allEnabledErrored =
    (input.fileEnabled || input.entityEnabled) &&
    (!input.fileEnabled || fileErrored) &&
    (!input.entityEnabled || entityErrored);
  if (allEnabledErrored) {
    const primaryError =
      (input.fileError instanceof Error ? input.fileError : null) ??
      (input.entityError instanceof Error ? input.entityError : null);
    return {
      options: [],
      status: {
        kind: "error",
        title: input.t("agentAutocomplete.filesFailed"),
        reason: primaryError?.message,
      },
    };
  }
  return withEmptyStatus(options, input.t("agentAutocomplete.noFiles"));
}

function withEmptyStatus(options: AgentAutocompleteOption[], emptyText: string): AutocompleteMenu {
  return options.length > 0
    ? { options, status: null }
    : { options, status: { kind: "empty", message: emptyText } };
}

/** How long a command menu waits for commands before it opens on a loading row. */
const COMMANDS_LOADING_REVEAL_MS = 300;

/**
 * Whether the open command menu has waited long enough to show a loading row. Commands that
 * arrive sooner paint the list as the first frame; once the wait is over, loading (a retry)
 * shows at once so the open menu never closes on itself.
 */
function useLoadingRevealed(isMenuOpen: boolean): boolean {
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (!isMenuOpen) {
      setRevealed(false);
      return undefined;
    }
    const timer = setTimeout(() => setRevealed(true), COMMANDS_LOADING_REVEAL_MS);
    return () => clearTimeout(timer);
  }, [isMenuOpen]);
  return revealed;
}

/** The names command rows and status rows show: the provider's label and each plugin's name. */
function useCommandSourceNames(input: {
  serverId: string;
  agentId: string;
  draftConfig: DraftCommandConfig | undefined;
  cwd: string;
  isCommandMenuOpen: boolean;
  commandsState: CommandsState;
  pluginCommandCount: number;
}): { providerLabel: string | null; pluginNames: ReadonlyMap<string, string> } {
  const agentProvider = useSessionStore(
    (state) => state.sessions[input.serverId]?.agents?.get(input.agentId)?.provider,
  );
  const provider = input.draftConfig?.provider ?? agentProvider;
  // Only a loading or error row names the provider; only plugin rows need plugin names.
  const { entries: providerEntries } = useProvidersSnapshot(input.serverId, {
    cwd: input.cwd,
    enabled: input.isCommandMenuOpen && input.commandsState !== "ready",
  });
  const pluginList = usePluginList(input.serverId, {
    enabled: input.isCommandMenuOpen && input.pluginCommandCount > 0,
  });
  const pluginNames = useMemo(
    () => new Map((pluginList.data ?? []).map((plugin) => [plugin.id, pluginDisplayName(plugin)])),
    [pluginList.data],
  );
  return {
    providerLabel: provider ? resolveProviderLabel(provider, providerEntries) : null,
    pluginNames,
  };
}

// A draft's agentId is a draft key the daemon does not know, so a draft lists
// commands by its config only, and not at all until that config is complete.
function resolveDraftCommandContext(draft: DraftCommandTarget | undefined) {
  const queryDraftConfig = resolveDraftQueryConfig(draft);
  const isDraftContext = draft !== undefined;
  return {
    isDraftContext,
    queryDraftConfig,
    canListCommands: !isDraftContext || queryDraftConfig !== undefined,
  };
}

function resolveCommandsEmptyText(args: {
  draft: DraftCommandTarget | undefined;
  t: TFunction;
}): string {
  if (args.draft?.status === "needs-project") {
    return args.t("agentAutocomplete.chooseProjectForCommands");
  }
  if (args.draft?.status === "needs-provider") {
    return args.t("agentAutocomplete.chooseModelForCommands");
  }
  return args.t("agentAutocomplete.noCommands");
}

const EMPTY_MENTION_CANDIDATES: readonly MentionCandidate[] = [];
const EMPTY_FILE_SUGGESTIONS: DirectorySuggestionEntry[] = [];

export function applyMentionSelection(input: {
  selected: Extract<AgentAutocompleteOption, { type: "workspace_entry" | "entity_mention" }>;
  current: AgentAutocompleteSnapshot;
  activeFileMention: FileMentionRange | null;
  hasLiveSnapshot: boolean;
  isMentionQueryFresh: boolean;
  setUserInput: (nextValue: string, selection?: { start: number; end: number }) => void;
  onSelectEntityMention?: (selection: {
    candidate: MentionCandidate;
    range: MentionTokenRange;
  }) => void;
  onAutocompleteApplied?: () => void;
}): void {
  if (!input.current.fileMention) return;
  if (input.selected.type === "entity_mention") {
    if (!input.isMentionQueryFresh) return;
    if (
      input.hasLiveSnapshot &&
      !isSameFileMention(input.current.fileMention, input.activeFileMention)
    ) {
      return;
    }
    const selection = applyEntityMentionSelection({
      text: input.current.text,
      mention: input.current.fileMention,
      displayName: input.selected.candidate.displayName,
    });
    const caretAfterInsert = selection.insertedRange.end + 1;
    input.setUserInput(selection.text, { start: caretAfterInsert, end: caretAfterInsert });
    input.onSelectEntityMention?.({
      candidate: input.selected.candidate,
      range: selection.insertedRange,
    });
    input.onAutocompleteApplied?.();
    return;
  }
  const nextInput = applyFileMentionReplacement({
    text: input.current.text,
    mention: input.current.fileMention,
    relativePath: input.selected.entryPath,
  });
  input.setUserInput(nextInput);
  input.onAutocompleteApplied?.();
}

function resolveMentionQueryFlags(input: {
  mode: AutocompleteMode;
  serverId: string;
  autocompleteCwd: string;
  immediateMentionRouteKind: "file_only" | "combined";
  debouncedFileFilterQuery: string | null;
  debouncedRouteKind: "file_only" | "combined";
  supportsEntityMentions: boolean;
  hasClient: boolean;
  isConnected: boolean;
}) {
  const canQueryHost =
    input.mode === "file" && Boolean(input.serverId) && input.hasClient && input.isConnected;
  const isEntitySearchExpected =
    canQueryHost && input.supportsEntityMentions && input.immediateMentionRouteKind === "combined";
  return {
    isFileSearchEnabled: canQueryHost && input.autocompleteCwd.length > 0,
    isEntitySearchExpected,
    isEntitySearchEnabled:
      isEntitySearchExpected &&
      input.debouncedFileFilterQuery !== null &&
      input.debouncedRouteKind === "combined",
  };
}

function useMentionAutocompleteQueries(input: {
  mode: AutocompleteMode;
  serverId: string;
  autocompleteCwd: string;
  fileFilterQuery: string;
  immediateMentionRouteKind: "file_only" | "combined";
  debouncedFileFilterQuery: string | null;
  supportsEntityMentions: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  t: TFunction;
}) {
  const {
    mode,
    serverId,
    autocompleteCwd,
    fileFilterQuery,
    immediateMentionRouteKind,
    debouncedFileFilterQuery,
    supportsEntityMentions,
    client,
    isConnected,
    t,
  } = input;
  const resolvedDebouncedQuery = debouncedFileFilterQuery ?? "";
  const debouncedMentionRoute = useMemo(
    () => routeMentionQuery({ query: resolvedDebouncedQuery, supportsEntityMentions }),
    [resolvedDebouncedQuery, supportsEntityMentions],
  );
  const { isFileSearchEnabled, isEntitySearchExpected, isEntitySearchEnabled } =
    resolveMentionQueryFlags({
      mode,
      serverId,
      autocompleteCwd,
      immediateMentionRouteKind,
      debouncedFileFilterQuery,
      debouncedRouteKind: debouncedMentionRoute.kind,
      supportsEntityMentions,
      hasClient: Boolean(client),
      isConnected,
    });

  const fileSuggestionsQuery = useQuery({
    queryKey: [
      "directorySuggestions",
      serverId,
      autocompleteCwd,
      debouncedMentionRoute.fileQuery,
      true,
      true,
    ],
    queryFn: async (): Promise<DirectorySuggestionEntry[]> => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const response = await client.getDirectorySuggestions({
        cwd: autocompleteCwd,
        query: debouncedMentionRoute.fileQuery,
        limit: 50,
        includeFiles: true,
        includeDirectories: true,
      });
      if (response.error) {
        throw new Error(response.error);
      }
      return mapDirectorySuggestionsToEntries(response);
    },
    enabled: isFileSearchEnabled,
    retry: false,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
  });

  const entityQueryString =
    debouncedMentionRoute.kind === "combined" ? debouncedMentionRoute.entityQuery : "";
  const mentionSuggestionsQuery = useQuery({
    queryKey: ["pluginMentions", serverId, entityQueryString],
    queryFn: async (): Promise<MentionSearchResult> => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return client.searchPluginMentions({
        query: entityQueryString,
      });
    },
    enabled: isEntitySearchEnabled,
    retry: false,
    staleTime: 15_000,
  });

  const isEntityDebouncing = isEntitySearchExpected && debouncedFileFilterQuery !== fileFilterQuery;
  const isMentionQueryFresh =
    isEntitySearchEnabled &&
    debouncedFileFilterQuery === fileFilterQuery &&
    !mentionSuggestionsQuery.isFetching;

  return {
    isFileSearchEnabled,
    isEntitySearchEnabled: isEntitySearchExpected,
    isMentionQueryFresh,
    fileSuggestions: isFileSearchEnabled
      ? (fileSuggestionsQuery.data ?? EMPTY_FILE_SUGGESTIONS)
      : EMPTY_FILE_SUGGESTIONS,
    filePending: fileSuggestionsQuery.isPending,
    fileLoading: fileSuggestionsQuery.isLoading,
    fileError: fileSuggestionsQuery.error,
    mentionCandidates: isMentionQueryFresh
      ? (mentionSuggestionsQuery.data?.candidates ?? EMPTY_MENTION_CANDIDATES)
      : EMPTY_MENTION_CANDIDATES,
    matchedSourcePrefix:
      isMentionQueryFresh && mentionSuggestionsQuery.data?.matchedSourcePrefix === true,
    entityPending: mentionSuggestionsQuery.isPending || isEntityDebouncing,
    entityLoading:
      mentionSuggestionsQuery.isLoading ||
      isEntityDebouncing ||
      (isEntitySearchEnabled && !isMentionQueryFresh),
    entityError: mentionSuggestionsQuery.error,
  };
}

export function useAgentAutocomplete(input: UseAgentAutocompleteInput): AgentAutocompleteResult {
  const { t } = useTranslation();
  const {
    userInput,
    cursorIndex,
    setUserInput,
    serverId,
    agentId,
    draft,
    onAutocompleteApplied,
    onSelectEntityMention,
    onClientSlashCommand,
    canExecuteClientSlashCommand,
    allowSideChat,
    pluginClientSlashCommands = [],
  } = input;

  const activeSlashCommand = useMemo(
    () =>
      findActiveSlashCommand({
        text: userInput,
        cursorIndex,
      }),
    [cursorIndex, userInput],
  );
  const showCommandAutocomplete = activeSlashCommand !== null;
  const commandFilterQuery = activeSlashCommand?.query ?? "";

  const activeFileMention = useMemo(
    () =>
      findActiveFileMention({
        text: userInput,
        cursorIndex,
      }),
    [cursorIndex, userInput],
  );
  const showFileAutocomplete = activeFileMention !== null;
  const fileFilterQuery = activeFileMention?.query ?? "";
  const [debouncedFileFilterQuery, setDebouncedFileFilterQuery] = useState<string | null>(null);

  useEffect(() => {
    if (!showFileAutocomplete) {
      setDebouncedFileFilterQuery(null);
      return undefined;
    }
    const timer = setTimeout(() => setDebouncedFileFilterQuery(fileFilterQuery), 180);
    return () => clearTimeout(timer);
  }, [fileFilterQuery, showFileAutocomplete]);

  const { isDraftContext, queryDraftConfig, canListCommands } = useMemo(
    () => resolveDraftCommandContext(draft),
    [draft],
  );
  const canLoadCommands = resolveCanLoadCommands({ serverId, agentId, isDraftContext });

  const agentCwd = useSessionStore(
    (state) => state.sessions[serverId]?.agents?.get(agentId)?.cwd ?? "",
  );
  const autocompleteCwd = useMemo(() => {
    if (isDraftContext) {
      return queryDraftConfig?.cwd ?? "";
    }
    return agentCwd.trim();
  }, [agentCwd, isDraftContext, queryDraftConfig]);

  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const supportsEntityMentions = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.entityMentions === true,
  );
  const immediateMentionRoute = useMemo(
    () => routeMentionQuery({ query: fileFilterQuery, supportsEntityMentions }),
    [fileFilterQuery, supportsEntityMentions],
  );

  const mode = resolveAutocompleteMode({ showFileAutocomplete, showCommandAutocomplete });
  const canShowAutocomplete = resolveAutocompleteIsVisible({
    mode,
    canLoadCommands,
    serverId,
    autocompleteCwd,
    canSearchEntities: supportsEntityMentions && immediateMentionRoute.kind === "combined",
  });

  const commandsQuery = useAutocompleteCommands({
    serverId,
    agentId,
    enabled: mode === "command" && canLoadCommands && canListCommands,
    draftConfig: queryDraftConfig,
  });
  const commandsState = resolveCommandsState({
    canListCommands,
    isLoading: commandsQuery.isLoading,
    isError: commandsQuery.isError,
  });
  const isCommandMenuOpen = mode === "command" && canShowAutocomplete;
  const isLoadingRevealed = useLoadingRevealed(isCommandMenuOpen);
  const isVisible =
    canShowAutocomplete &&
    !(isCommandMenuOpen && commandsState === "loading" && !isLoadingRevealed);
  const { providerLabel, pluginNames } = useCommandSourceNames({
    serverId,
    agentId,
    draftConfig: queryDraftConfig,
    cwd: autocompleteCwd,
    isCommandMenuOpen,
    commandsState,
    pluginCommandCount: pluginClientSlashCommands.length,
  });

  const mentionQueries = useMentionAutocompleteQueries({
    mode,
    serverId,
    autocompleteCwd,
    fileFilterQuery,
    immediateMentionRouteKind: immediateMentionRoute.kind,
    debouncedFileFilterQuery,
    supportsEntityMentions,
    client,
    isConnected,
    t,
  });

  const commandsEmptyText = resolveCommandsEmptyText({ draft, t });
  const retryCommandsQuery = commandsQuery.retry;
  const retryCommands = useCallback(() => {
    retryCommandsQuery();
    // Pressing Retry takes focus on web; hand it back so the user keeps typing the command.
    onAutocompleteApplied?.();
  }, [onAutocompleteApplied, retryCommandsQuery]);
  const { options, status } = useMemo<AutocompleteMenu>(() => {
    if (!isVisible) return { options: [], status: null };
    const buildOptions = () =>
      buildAutocompleteOptions({
        activeFileMention,
        commandFilterQuery,
        commands: commandsQuery.commands,
        pluginCommands: pluginClientSlashCommands,
        pluginNames,
        activeSlashCommand,
        fileSuggestions: mentionQueries.fileSuggestions,
        mentionCandidates: mentionQueries.mentionCandidates,
        matchedSourcePrefix: mentionQueries.matchedSourcePrefix,
        mentionQuery: fileFilterQuery,
        isDraftContext,
        allowSideChat,
        mode,
        t,
      });
    if (mode === "file") {
      return resolveFileMenu({
        options: buildOptions,
        fileEnabled: mentionQueries.isFileSearchEnabled,
        filePending: mentionQueries.filePending,
        fileLoading: mentionQueries.fileLoading,
        fileError: mentionQueries.fileError,
        entityEnabled: mentionQueries.isEntitySearchEnabled,
        entityPending: mentionQueries.entityPending,
        entityLoading: mentionQueries.entityLoading,
        entityError: mentionQueries.entityError,
        t,
      });
    }
    return resolveCommandMenu({
      commandsState,
      options: buildOptions,
      providerLabel,
      error: commandsQuery.error,
      onRetry: retryCommands,
      emptyText: commandsEmptyText,
      t,
    });
  }, [
    activeFileMention,
    activeSlashCommand,
    allowSideChat,
    commandFilterQuery,
    commandsEmptyText,
    commandsQuery.commands,
    commandsQuery.error,
    commandsState,
    fileFilterQuery,
    isDraftContext,
    isVisible,
    mentionQueries.entityError,
    mentionQueries.entityLoading,
    mentionQueries.entityPending,
    mentionQueries.fileError,
    mentionQueries.fileLoading,
    mentionQueries.filePending,
    mentionQueries.fileSuggestions,
    mentionQueries.isEntitySearchEnabled,
    mentionQueries.isFileSearchEnabled,
    mentionQueries.matchedSourcePrefix,
    mentionQueries.mentionCandidates,
    mode,
    pluginClientSlashCommands,
    pluginNames,
    providerLabel,
    retryCommands,
    t,
  ]);

  const onSelectOption = useCallback(
    (option: AutocompleteOption, snapshot?: AgentAutocompleteInputSnapshot) => {
      const selected = option as AgentAutocompleteOption;
      const current = resolveAgentAutocompleteSnapshot({
        input: snapshot,
        userInput,
        cursorIndex,
        activeSlashCommand,
        activeFileMention,
      });
      const selectedIsCommand =
        selected.type === "client_command" ||
        selected.type === "plugin_command" ||
        selected.type === "provider_command";
      if (snapshot && selectedIsCommand && !current.slashCommand) return;
      if (
        selected.type === "client_command" &&
        selected.command.execution === "immediate" &&
        canExecuteClientSlashCommand &&
        onClientSlashCommand
      ) {
        const command = resolveSelectedClientCommand({
          selected,
          current,
          allowSideChat: allowSideChat && !isDraftContext,
          providerCommands: commandsQuery.commands,
          pluginCommands: pluginClientSlashCommands,
        });
        if (command) onClientSlashCommand(command);
        return;
      }

      if (selectedIsCommand) {
        if (!current.slashCommand) {
          setUserInput(`/${selected.id} `);
          onAutocompleteApplied?.();
          return;
        }

        const nextInput = applySlashCommandReplacement({
          text: current.text,
          command: current.slashCommand,
          commandName: selected.id,
        });
        setUserInput(nextInput);
        onAutocompleteApplied?.();
        return;
      }

      applyMentionSelection({
        selected,
        current,
        activeFileMention,
        hasLiveSnapshot: Boolean(snapshot),
        isMentionQueryFresh: mentionQueries.isMentionQueryFresh,
        setUserInput,
        onSelectEntityMention,
        onAutocompleteApplied,
      });
    },
    [
      canExecuteClientSlashCommand,
      allowSideChat,
      commandsQuery.commands,
      isDraftContext,
      mentionQueries.isMentionQueryFresh,
      pluginClientSlashCommands,
      onAutocompleteApplied,
      onSelectEntityMention,
      onClientSlashCommand,
      setUserInput,
      userInput,
      cursorIndex,
      activeFileMention,
      activeSlashCommand,
    ],
  );

  const selectOptionFromKeyPress = useCallback(
    (option: AutocompleteOption, event?: AgentAutocompleteKeyPressEvent) => {
      // The cursor reaches the menu after paint, so a key can land while the options still
      // belong to an older query. Never pick from that list. A click picks what the user sees.
      if (
        mode === "command" &&
        event &&
        !isSameSlashCommand(
          findActiveSlashCommand({
            text: event.input.text,
            cursorIndex: event.input.selection.start,
          }),
          activeSlashCommand,
        )
      ) {
        return;
      }
      if (mode === "file" && (option as AgentAutocompleteOption).type === "entity_mention") {
        if (!mentionQueries.isMentionQueryFresh) return;
        if (
          event &&
          !isSameFileMention(
            findActiveFileMention({
              text: event.input.text,
              cursorIndex: event.input.selection.start,
            }),
            activeFileMention,
          )
        ) {
          return;
        }
      }
      onSelectOption(option, event?.input);
    },
    [
      activeFileMention,
      activeSlashCommand,
      mentionQueries.isMentionQueryFresh,
      mode,
      onSelectOption,
    ],
  );

  const { selectedIndex, onKeyPress } = useAutocomplete({
    isVisible,
    options,
    query: mode === "command" ? commandFilterQuery : fileFilterQuery,
    onSelectOption: selectOptionFromKeyPress,
    onEscape:
      mode === "command" && activeSlashCommand?.position === "start"
        ? () => setUserInput("")
        : undefined,
  });

  return {
    isVisible,
    options,
    selectedIndex,
    status,
    onSelectOption,
    onKeyPress,
  };
}

function resolveSelectedClientCommand(input: {
  selected: Extract<AgentAutocompleteOption, { type: "client_command" }>;
  current: AgentAutocompleteSnapshot;
  allowSideChat?: boolean;
  providerCommands: AgentSlashCommand[];
  pluginCommands: readonly PluginClientSlashCommand[];
}): ClientSlashCommand | null {
  const { selected, current, allowSideChat, providerCommands, pluginCommands } = input;
  if (selected.command.kind !== "side-chat") return selected.command;
  if (!current.slashCommand) return null;
  const command = resolveClientSlashCommand({
    text: applySlashCommandReplacement({
      text: current.text,
      command: current.slashCommand,
      commandName: selected.id,
    }),
    allowSideChat,
    hasAttachments: false,
    providerCommands,
    pluginCommands,
  });
  return command?.kind === "side-chat" ? command : null;
}
