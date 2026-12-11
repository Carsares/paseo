import { redactProviderTraceFields } from "../agent-timeline-content.js";
import { ProviderLineReader } from "./jsonl-frame-decoder.js";
import {
  isScopedProviderProcess,
  spawnScopedProviderProcess,
  stopScopedProviderProcess,
} from "../scoped-provider-process.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { ACPProviderOptionsSchema } from "./acp-options.js";
import { applyProviderOptionsPatch } from "../option-controls.js";
import { assertChangesAreLive } from "../provider-options.js";
import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { terminateWithTreeKill } from "../../../utils/tree-kill.js";
import type { ProcessTerminator } from "../../../utils/tree-kill.js";
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";
import {
  assertScopedLaunch,
  currentCustomProviderLaunch,
} from "../scoped-custom-provider-launch.js";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  type AgentCapabilities as ACPAgentCapabilities,
  type Error as ACPError,
  type AnyMessage,
  type Client as ACPClient,
  type ClientCapabilities as ACPClientCapabilities,
  type ConfigOptionUpdate,
  type ContentBlock,
  type CreateTerminalRequest,
  type CurrentModeUpdate,
  type EnvVariable,
  type InitializeResponse,
  type KillTerminalRequest,
  type ListSessionsResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PermissionOption,
  type Plan,
  type PromptRequest,
  type PromptResponse,
  type ReadTextFileRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionInfoUpdate,
  type SessionMode,
  type SessionModelState,
  type SessionNotification,
  type SessionUpdate,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type ToolCall,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallStatus,
  type ToolCallUpdate,
  type ToolKind,
  type Usage,
  type UsageUpdate,
  type WaitForTerminalExitRequest,
  type WriteTextFileRequest,
  type Stream as ACPStream,
} from "@agentclientprotocol/sdk";
import type { Logger } from "pino";
import { z } from "zod";

import {
  AgentTurnStartCanceledError,
  AgentTurnStartRejectedError,
  TaskPromptRuntimeRetiredError,
  getAgentStreamEventTurnId,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentCreateConfigUnattendedInput,
  type AgentDraftControls,
  type AgentOptionControl,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentModelDefinition,
  type AgentPermissionRequest,
  type AgentPermissionRequestKind,
  type AgentPermissionResponse,
  type AgentPersistenceHandle,
  type AgentPromptContentBlock,
  type AgentPromptInput,
  type AgentResumePurpose,
  type AgentCreateSessionOptions,
  type AgentResumeSessionOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSession,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type AgentUsage,
  type AgentUsageSession,
  type FetchCatalogOptions,
  type ProviderRefreshContext,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type ListImportableSessionsOptions,
  type McpServerConfig,
  type ProviderCatalog,
  type ResolveAgentCreateConfigInput,
  type ResolveAgentCreateConfigResult,
  type ToolCallDetail,
  type ToolCallTimelineItem,
} from "../agent-sdk-types.js";
import { IdleAgentMessageAdmissionError } from "../agent-sdk-types.js";
import {
  raceProviderRefreshAbort,
  runProviderRefreshActivity,
} from "../provider-refresh-deadline.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "../create-agent-mode.js";
import { importSessionFromPersistence } from "../provider-session-import.js";
import {
  createProviderEnv,
  createProviderEnvSpec,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../provider-launch-config.js";
import { acquireInstallationProcess } from "../provider-installation/installation-activity.js";
import {
  findInstallationLaunchPath,
  readInstallationActivityKeys,
} from "../provider-installation/installation-target.js";
import { renderPromptAttachmentAsText } from "../prompt-attachments.js";
import { appendOrReplaceGrowingAssistantMessage, runProviderTurn } from "./provider-runner.js";
import { resolveResumeProcessCwd } from "./resume-process-cwd.js";
import {
  buildStringCommandShellInvocation,
  createStringCommandShellEnvOverlay,
} from "../../../utils/string-command-shell.js";
import { spawnProcess } from "../../../utils/spawn.js";
import {
  type DiagnosticEntry,
  toDiagnosticErrorMessage,
  truncateForDiagnostic,
} from "./diagnostic-utils.js";
import { withTimeout } from "../../../utils/promise-timeout.js";
import { AgentRequestOutcomeUnknownError } from "../../message-receipts/index.js";

const ACP_AUTO_ACCEPT_FEATURE_ID = "auto_accept";
const ACP_PASEO_META = "sh.paseo/session-v1";
const ACP_TASK_PROMPT_RECEIPT = "_sh.paseo/task_prompt_receipt";
const ACP_ROLE_PREFIX = "[Paseo session instructions v1:";
const ACP_ROLE_TOKEN_LENGTH = 36;
const ACP_TASK_RECEIPT_TIMEOUT_MS = 10_000;
const ACP_SHA256 = z.string().regex(/^[a-f0-9]{64}$/);

const ACPRolePrefixRecordSchema = z.object({
  token: z.uuid(),
  messageId: z.string().min(1),
  length: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  fingerprint: ACP_SHA256,
  requiresReceipt: z.literal(true).optional(),
  bodyDigest: ACP_SHA256.optional(),
  promptText: z
    .object({
      length: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      digest: ACP_SHA256,
      ambiguous: z.literal(true).optional(),
    })
    .optional(),
});
type ACPRolePrefixRecord = z.infer<typeof ACPRolePrefixRecordSchema>;

function paseoExtension(meta: Record<string, unknown> | null | undefined) {
  const extension = meta?.[ACP_PASEO_META];
  return isRecord(extension) ? extension : undefined;
}

function acpRolePrefixHeader(token: string): string {
  return `${ACP_ROLE_PREFIX}${token}]\n`;
}

function acpRolePrefixFromContent(content: ContentBlock): ACPRolePrefixRecord | undefined {
  if (content.type !== "text") return undefined;
  return ACPRolePrefixRecordSchema.safeParse(paseoExtension(content._meta)?.rolePrefix).data;
}

function acpTextDigest(body: string): string {
  return createHash("sha256").update(body, "utf16le").digest("hex");
}

interface ACPRolePrefixMatch {
  end: number;
  record: ACPRolePrefixRecord;
  hasMetadata: boolean;
}

function matchACPRolePrefix(
  text: string,
  offset: number,
  textEnd: number,
  knownByToken: ReadonlyMap<string, ACPRolePrefixRecord>,
  echoedByToken: ReadonlyMap<string, readonly PendingUserMessageChunk[]>,
): ACPRolePrefixMatch | undefined {
  if (!text.startsWith(ACP_ROLE_PREFIX, offset)) return undefined;
  const tokenStart = offset + ACP_ROLE_PREFIX.length;
  const token = text.slice(tokenStart, tokenStart + ACP_ROLE_TOKEN_LENGTH);
  const known = knownByToken.get(token);
  const start = offset + acpRolePrefixHeader(token).length;
  const echoed = echoedByToken
    .get(token)
    ?.find(
      ({ offset: itemOffset, rolePrefix }) =>
        rolePrefix &&
        itemOffset >= offset &&
        itemOffset < start + rolePrefix.length &&
        (!known ||
          (known.messageId === rolePrefix.messageId &&
            known.length === rolePrefix.length &&
            known.fingerprint === rolePrefix.fingerprint &&
            known.bodyDigest === rolePrefix.bodyDigest)),
    );
  const record = known ?? echoed?.rolePrefix;
  // Older records cannot distinguish a full prefix from a partial echo followed by user text.
  if (!record?.bodyDigest) return undefined;
  const end = start + record.length;
  if (end > textEnd || !text.startsWith(acpRolePrefixHeader(token), offset)) return undefined;
  if (acpTextDigest(text.slice(start, end)) !== record.bodyDigest) return undefined;
  return { end, record, hasMetadata: echoed !== undefined };
}

function matchesACPRecordedPromptText(
  prefix: ACPRolePrefixMatch,
  text: string,
  messageEnd: number,
): boolean {
  const body = prefix.record.promptText;
  return (
    !!body &&
    messageEnd - prefix.end === body.length &&
    acpTextDigest(text.slice(prefix.end, messageEnd)) === body.digest
  );
}

function ownsACPRolePrefix(
  prefix: ACPRolePrefixMatch,
  text: string,
  messageEnd: number,
  messageId: string | undefined,
): boolean {
  return (
    prefix.hasMetadata ||
    messageId === prefix.record.messageId ||
    (!prefix.record.promptText?.ambiguous && matchesACPRecordedPromptText(prefix, text, messageEnd))
  );
}

interface ACPReplayedUserMessage {
  text: string;
  messageId?: string;
  rolePrefix?: ACPRolePrefixRecord;
}

function shouldFlushACPUserMessage(
  message: PendingUserMessage | null,
  messageId: string | undefined,
): boolean {
  if (!message?.lastMessageId || !messageId || messageId === message.lastMessageId) return false;
  // An ID-less tail may start a verified prefix that continues under the new ID.
  for (let index = message.chunks.length - 1; index >= 0; index--) {
    const chunk = message.chunks[index];
    if (chunk.messageId || !chunk.isText) break;
    const header = message.text.slice(chunk.offset, chunk.offset + ACP_ROLE_PREFIX.length);
    if (ACP_ROLE_PREFIX.startsWith(header)) return false;
  }
  return true;
}

// eslint-disable-next-line complexity
function readACPUserMessages(
  message: PendingUserMessage,
  knownPrefixes: readonly ACPRolePrefixRecord[],
): ACPReplayedUserMessage[] {
  const { text, chunks } = message;
  const knownByToken = new Map(knownPrefixes.map((record) => [record.token, record]));
  const echoedByToken = new Map<string, PendingUserMessageChunk[]>();
  const groups: {
    start: number;
    firstExplicit: number;
    lastExplicit: number;
    messageId?: string;
  }[] = [{ start: 0, firstExplicit: -1, lastExplicit: -1 }];
  let current = groups[0];
  for (const [index, chunk] of chunks.entries()) {
    if (chunk.messageId) {
      if (current.messageId && current.messageId !== chunk.messageId) {
        current = { start: index, firstExplicit: -1, lastExplicit: -1 };
        groups.push(current);
      }
      if (current.firstExplicit === -1) current.firstExplicit = index;
      current.lastExplicit = index;
      current.messageId = chunk.messageId;
    }
    if (chunk.rolePrefix) {
      const token = chunk.rolePrefix.token;
      const echoed = echoedByToken.get(token);
      if (echoed) echoed.push(chunk);
      else echoedByToken.set(token, [chunk]);
    }
  }

  const textEnds: number[] = [];
  let textEnd = text.length;
  for (let index = chunks.length - 1; index >= 0; index--) {
    if (!chunks[index].isText) textEnd = chunks[index].offset;
    textEnds[index] = textEnd;
  }

  // Move a boundary back when a verified prefix belongs to the new explicit message.
  for (let index = groups.length - 1; index > 0; index--) {
    const group = groups[index];
    const explicitStart = chunks[group.start].offset;
    const groupEnd = chunks[groups[index + 1]?.start]?.offset ?? text.length;
    for (let candidate = groups[index - 1].lastExplicit + 1; candidate < group.start; candidate++) {
      const chunk = chunks[candidate];
      if (!chunk.isText || textEnds[candidate] < explicitStart) continue;
      const prefix = matchACPRolePrefix(
        text,
        chunk.offset,
        Math.min(textEnds[candidate], groupEnd),
        knownByToken,
        echoedByToken,
      );
      if (prefix && ownsACPRolePrefix(prefix, text, groupEnd, group.messageId)) {
        if (
          prefix.end < explicitStart &&
          !prefix.hasMetadata &&
          prefix.record.messageId !== group.messageId
        ) {
          continue;
        }
        group.start = candidate;
        break;
      }
    }
  }

  const messages: ACPReplayedUserMessage[] = [];
  for (const [index, group] of groups.entries()) {
    const { start, firstExplicit, lastExplicit } = group;
    const end = groups[index + 1]?.start ?? chunks.length;
    const groupEnd = chunks[end]?.offset ?? text.length;
    const prefixes = new Map<number, ACPRolePrefixMatch>();
    let promptEnd = groupEnd;
    for (let cursor = end - 1; cursor >= start; cursor--) {
      const chunk = chunks[cursor];
      if (!chunk.isText || (cursor > firstExplicit && cursor <= lastExplicit)) continue;
      const prefix = matchACPRolePrefix(
        text,
        chunk.offset,
        Math.min(textEnds[cursor], promptEnd),
        knownByToken,
        echoedByToken,
      );
      if (!prefix) continue;
      // An untagged tail belongs to the existing explicit message unless the provider
      // marks a new synthetic block. Historical text alone cannot separate that tail.
      if (lastExplicit !== -1 && cursor > lastExplicit) {
        if (!prefix.hasMetadata || prefix.record.messageId === group.messageId) continue;
      }
      const explicit = chunks[firstExplicit];
      const messageId = explicit && explicit.offset < promptEnd ? explicit.messageId : undefined;
      if (ownsACPRolePrefix(prefix, text, promptEnd, messageId)) {
        prefixes.set(cursor, prefix);
        promptEnd = chunk.offset;
      }
    }

    let bodyStart = chunks[start].offset;
    let messageId: string | undefined;
    let rolePrefix: ACPRolePrefixRecord | undefined;
    for (let cursor = start; cursor < end; cursor++) {
      const chunk = chunks[cursor];
      const { offset } = chunk;
      const prefix = prefixes.get(cursor);
      if (prefix && offset >= bodyStart) {
        if (bodyStart < offset || rolePrefix) {
          messages.push({ text: text.slice(bodyStart, offset), messageId, rolePrefix });
        }
        bodyStart = prefix.end;
        rolePrefix = prefix.record;
        messageId = undefined;
      }
      messageId ??= chunk.messageId;
    }
    messages.push({ text: text.slice(bodyStart, groupEnd), messageId, rolePrefix });
  }
  return messages;
}

function appendACPUserMessageChunk(
  message: PendingUserMessage,
  content: ContentBlock,
  text: string,
  messageId?: string,
) {
  message.chunks.push({
    offset: message.text.length,
    isText: content.type === "text",
    rolePrefix: acpRolePrefixFromContent(content),
    messageId,
  });
  message.lastMessageId = messageId ?? message.lastMessageId;
  message.text += text;
}

function assertChildWithPipes(
  child: ChildProcess,
): asserts child is ChildProcessWithoutNullStreams {
  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error("Child process did not expose stdio pipes");
  }
}

// Watch process failures as well as spawn errors: the SDK leaves initialize
// pending when the child exits without replying. `close` waits for stderr to
// drain, so the failure includes the launcher's diagnostic.
function rejectOnProcessFailure(child: ChildProcess, stderrChunks: string[]): Promise<never> {
  return new Promise<never>((_, reject) => {
    child.once("error", (error) => {
      const stderr = stderrChunks.join("").trim();
      reject(new Error(stderr ? `${String(error)}\n${stderr}` : String(error)));
    });
    child.once("close", (code, signal) => {
      const stderr = stderrChunks.join("").trim();
      const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      reject(
        new Error(
          `ACP agent process exited before initialization completed (${status})${
            stderr ? `\n${stderr}` : ""
          }`,
        ),
      );
    });
  });
}

const ACP_DISCOVERY_STDOUT_BYTES = 8 * 1024 * 1024;

class ACPDiscoveryTransportError extends Error {}

/** Scoped catalog traffic only needs responses to the daemon's outstanding requests. */
function createScopedCatalogStream(child: ChildProcessWithoutNullStreams): {
  stream: ACPStream;
  failed: Promise<never>;
} {
  let fail!: (error: ACPDiscoveryTransportError) => void;
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const pending = new Set<number>();
  let received = 0;
  const failProcess = () => fail(new ACPDiscoveryTransportError("ACP discovery process failed"));
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      const reader = new ProviderLineReader(
        ACP_DISCOVERY_STDOUT_BYTES,
        (line) => {
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (!isRecord(message) || message.jsonrpc !== "2.0") return;
          if ("method" in message) {
            // The directory probe delegates no operations to the CLI. Acknowledge
            // unsupported requests without forwarding their parameters to the SDK.
            if (typeof message.id === "number" || typeof message.id === "string") {
              writeMessage({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Method not found" },
              });
            }
            return;
          }
          if (typeof message.id !== "number" || !pending.has(message.id)) return;
          pending.delete(message.id);
          const { id } = message;
          if ("error" in message || !("result" in message)) {
            controller.enqueue({
              jsonrpc: "2.0",
              id,
              error: { code: -32603, message: "ACP discovery request failed" },
            });
          } else {
            controller.enqueue(
              normalizeACPIncomingMessage({ jsonrpc: "2.0", id, result: message.result }),
            );
          }
        },
        limit,
      );

      function limit() {
        reader.close();
        fail(new ACPDiscoveryTransportError("ACP discovery stdout exceeded the output limit"));
      }

      child.stdout.on("data", (chunk: Buffer) => {
        received += chunk.byteLength;
        if (received > ACP_DISCOVERY_STDOUT_BYTES) limit();
        else reader.write(chunk);
      });
      child.stdout.once("close", () => {
        reader.close();
        controller.close();
      });
    },
  });
  child.once("error", failProcess);
  child.once("exit", failProcess);
  child.once("close", failProcess);
  child.stdout.on("error", failProcess);
  child.stdin.on("error", failProcess);
  child.stderr.on("error", failProcess);

  function writeMessage(message: AnyMessage) {
    if (!child.stdin.writable) {
      failProcess();
      return;
    }
    child.stdin.write(JSON.stringify(message) + "\n", (error) => {
      if (error) failProcess();
    });
  }
  const writable = new WritableStream<AnyMessage>({
    write(message) {
      if ("method" in message && "id" in message && typeof message.id === "number") {
        pending.add(message.id);
      }
      writeMessage(message);
    },
  });

  return { stream: { readable, writable }, failed };
}

function describeACPDisconnect(child: ChildProcess | null): string {
  if (child?.signalCode) {
    return `ACP agent disconnected (signal ${child.signalCode})`;
  }
  if (child?.exitCode != null) {
    return `ACP agent disconnected (exit code ${child.exitCode})`;
  }
  return "ACP agent disconnected";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isACPError(value: unknown): value is ACPError {
  return isRecord(value) && typeof value.message === "string" && typeof value.code === "number";
}

function isACPInvalidParams(error: unknown): boolean {
  return isACPError(error) && error.code === -32602;
}

function extractACPErrorDataMessage(data: unknown): string | null {
  if (!isRecord(data)) {
    return null;
  }

  for (const key of ["details", "errorMessage", "message", "detail", "title"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return extractACPErrorDataMessage(data.error);
}

export function summarizeACPRequestError(error: unknown): {
  message: string;
  code?: string;
  diagnostic?: string;
} {
  // Promise rejections are untyped, but the ACP SDK rejects JSON-RPC failures as response.error.
  if (isACPError(error)) {
    const code = String(error.code);
    const detail = extractACPErrorDataMessage(error.data);
    const message =
      detail && detail !== error.message ? `${error.message}: ${detail}` : error.message;
    const data = error.data === undefined ? "" : ` | data=${JSON.stringify(error.data)}`;
    return {
      message,
      code,
      diagnostic: `${message} | code=${code}${data}`,
    };
  }

  if (error instanceof Error) {
    return { message: error.message };
  }

  return { message: String(error) };
}

// Keeps the JSON-RPC code so callers can still tell invalid params from other failures.
class ACPRequestError extends Error {
  readonly code: number;

  constructor(error: ACPError) {
    super(summarizeACPRequestError(error).message, { cause: error });
    this.name = "ACPRequestError";
    this.code = error.code;
  }
}

function toACPRequestError(error: unknown): Error {
  if (!isACPError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new ACPRequestError(error);
}

function resolveTerminalCommand(
  command: string,
  args?: string[],
): { command: string; args: string[]; shell?: boolean } {
  if (args && args.length > 0) {
    return { command, args };
  }

  if (!/\s/.test(command.trim())) {
    return { command, args: [] };
  }

  const shell = buildStringCommandShellInvocation({ command, windowsShell: "cmd" });
  return { command: shell.shell, args: shell.args, shell: false };
}

function formatDurationMs(startedAt: number): string {
  return `${Math.max(0, Date.now() - startedAt)}ms`;
}

function pushACPStderrRow(rows: DiagnosticEntry[], stderrChunks: string[]): void {
  const stderr = stderrChunks.join("").trim();
  if (!stderr) {
    return;
  }
  rows.push({
    label: "ACP stderr",
    value: truncateForDiagnostic(stderr),
  });
}

export const DEFAULT_ACP_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

function acpSessionListRequest(cursor: string | null | undefined, cwd: string | undefined) {
  return {
    ...(cursor ? { cursor } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

const BASE_ACP_CLIENT_CAPABILITIES: ACPClientCapabilities = {
  fs: {
    readTextFile: false,
    writeTextFile: false,
  },
  terminal: true,
};

export type ACPClientCapabilityMeta = Record<string, unknown>;

export function buildACPClientCapabilities(
  meta?: ACPClientCapabilityMeta,
  override?: ACPClientCapabilities,
): ACPClientCapabilities {
  const capabilities: ACPClientCapabilities = {
    ...BASE_ACP_CLIENT_CAPABILITIES,
    ...override,
    fs: {
      ...BASE_ACP_CLIENT_CAPABILITIES.fs,
      ...override?.fs,
    },
  };
  return meta && Object.keys(meta).length > 0 ? { ...capabilities, _meta: meta } : capabilities;
}

// Suppress interactive auth side-effects (e.g. Gemini CLI opening a Google
// sign-in URL in the browser) when probing an ACP agent for models/modes.
// NO_BROWSER is honored by Gemini CLI; other ACP agents ignore it.
const PROBE_ENV: Record<string, string> = { NO_BROWSER: "true" };
const ACP_DIAGNOSTIC_PHASE_TIMEOUT_MS = 20_000;
const ACP_PROBE_CLOSE_TIMEOUT_MS = 2_000;
// Archive and delete await close(). The ACP SDK does not reject a pending
// request when the provider never answers, so these calls must be bounded
// or the provider process is never terminated.
const ACP_CLOSE_REQUEST_TIMEOUT_MS = 2_000;
const ACP_DISCONNECT_EXIT_GRACE_MS = 1_000;
const ACP_IMPORT_HISTORY_LOAD_TIMEOUT_MS = 30_000;
const ACP_IMPORT_HISTORY_BUDGET_MS = 60_000;

/**
 * An ACP agent publishes its slash-command inventory incrementally. Wait this
 * long without another batch before treating the inventory as complete. MiniMax
 * publishes its skills about 350ms after its built-in commands.
 */
const COMMAND_INVENTORY_QUIET_MS = 600;
const COMMAND_INVENTORY_POLL_MS = 25;

function summarizeMalformedACPStdoutError(error: unknown): { type: string; message: string } {
  return {
    type: error instanceof Error ? error.name : typeof error,
    message: "ACP stdout line was not valid JSON",
  };
}

function normalizeACPIncomingMessage(message: AnyMessage): AnyMessage {
  if (
    "id" in message &&
    !("method" in message) &&
    typeof message.id === "string" &&
    /^\d+$/.test(message.id)
  ) {
    const numericId = Number(message.id);
    if (Number.isSafeInteger(numericId)) {
      return {
        ...message,
        // COMPAT(deepseek-tui-acp-id): added v0.1.78, remove after 2026-11-19
        // once the ACP SDK accepts stringified numeric response IDs.
        id: numericId,
      } as AnyMessage;
    }
  }
  return message;
}

export function createLoggedNdJsonStream(
  output: NodeWritableStream,
  input: NodeReadableStream,
  options: {
    logger: Logger;
    provider: string;
    allowWrite?: (message: AnyMessage) => boolean;
    onRead?: (message: AnyMessage) => boolean;
  },
): ACPStream {
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();
  let inbound: ReadableStreamDefaultController<AnyMessage> | undefined;

  const readable = new ReadableStream<AnyMessage>({
    async start(controller) {
      inbound = controller;
      let content = "";
      const reader = input.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          if (!value) {
            continue;
          }

          content += textDecoder.decode(value, { stream: true });
          const lines = content.split("\n");
          content = lines.pop() || "";

          for (const line of lines) {
            const trimmedLine = line.trim();
            if (!trimmedLine) {
              continue;
            }

            let message: AnyMessage;
            try {
              message = normalizeACPIncomingMessage(JSON.parse(trimmedLine));
            } catch (error) {
              options.logger.warn(
                {
                  err: summarizeMalformedACPStdoutError(error),
                  provider: options.provider,
                },
                "ACP agent emitted non-JSON stdout; ignoring line",
              );
              continue;
            }
            if (options.onRead?.(message) !== true) controller.enqueue(message);
          }
        }
      } finally {
        inbound = undefined;
        reader.releaseLock();
        controller.close();
      }
    },
  });

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      const writer = output.getWriter();
      try {
        const frame = textEncoder.encode(`${JSON.stringify(message)}\n`);
        if (options.allowWrite?.(message) === false) {
          // Release the SDK's pending request for a frame we withheld locally.
          if ("id" in message) {
            inbound?.enqueue({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32800, message: "ACP write canceled locally" },
            });
          }
          return;
        }
        await writer.write(frame);
      } finally {
        writer.releaseLock();
      }
    },
  });

  return { readable, writable };
}

// Lets a provider that publishes its slash commands through a vendor-specific
// ACP extension notification (rather than the standard
// `available_commands_update` session update) translate that payload into Paseo
// slash commands, without the generic ACP session/client carrying any vendor
// knowledge. Return the parsed commands (possibly empty) for a notification this
// provider owns, or null to ignore notifications it does not handle.
export type ACPExtensionCommandsParser = (
  method: string,
  params: Record<string, unknown>,
) => AgentSlashCommand[] | null;

/**
 * Context handed to an {@link ACPCatalogModelResolver} during `fetchCatalog`. It exposes
 * the already-derived models plus the live probe session so a resolver can refine them
 * (e.g. switch through each model to read back per-model options) without re-implementing
 * the catalog plumbing.
 */
export interface ACPCatalogModelResolverContext {
  connection: Pick<ClientSideConnection, "setSessionConfigOption" | "extMethod">;
  sessionId: string;
  models: AgentModelDefinition[];
  configOptions: SessionConfigOption[] | null | undefined;
  runRequest: <T>(request: () => Promise<T>) => Promise<T>;
  transformConfigOptions: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  logger: Logger;
  provider: string;
}

/**
 * Providers own model discovery through this hook, including extension RPCs. Without a
 * resolver, the base client derives models from the initial session response. The client
 * owns the probe lifetime and refresh deadline; resolvers return the complete model list.
 */
export type ACPCatalogModelResolver = (
  context: ACPCatalogModelResolverContext,
) => Promise<AgentModelDefinition[]>;

/** A built-in CLI whose command is known and whose updater can be disabled. */
interface ACPFileLaunchPolicy {
  readOnlyEnv: Record<string, string>;
}

interface ACPLaunchOptions {
  defaultCommand: [string, ...string[]];
  cwd: string;
  configuredProviderId?: string;
  runtimeSettings?: ProviderRuntimeSettings;
  launchEnv?: Record<string, string>;
  fileLaunchPolicy?: ACPFileLaunchPolicy;
}

async function resolveAcpLaunch(options: ACPLaunchOptions) {
  const env = createProviderEnv({
    runtimeSettings: options.runtimeSettings,
    // Listing commands can open a session later reused for interactive work.
    overlays: [options.launchEnv, options.fileLaunchPolicy?.readOnlyEnv],
  });
  const launch = await resolveProviderLaunch({
    commandConfig: options.runtimeSettings?.command,
    defaultBinary: options.defaultCommand[0],
  });
  const executable = await findInstallationLaunchPath(launch.command, {
    cwd: options.cwd,
    env,
    searchWindowsLaunchDirectory: true,
  });
  return { launch, executable, env };
}

async function prepareAcpSpawn(
  family: string,
  options: ACPLaunchOptions,
): Promise<() => ChildProcessWithoutNullStreams> {
  const { launch, executable, env } = await resolveAcpLaunch(options);
  if (!executable) {
    throw new Error(`${family} command '${launch.command}' not found`);
  }
  const keys = await readInstallationActivityKeys(executable);
  const opaque = !options.fileLaunchPolicy || launch.source === "override" || !keys.length;
  const args = [...launch.args, ...options.defaultCommand.slice(1)];
  return () => {
    const binding = assertScopedLaunch({
      adapter: family,
      providerId: options.configuredProviderId,
      cwd: options.cwd,
      argv: [launch.command, ...args],
      env,
      file: executable,
      envOverlays: [
        options.launchEnv === PROBE_ENV ? PROBE_ENV : {},
        options.fileLaunchPolicy?.readOnlyEnv ?? {},
      ],
    });
    const activity = { family, keys, opaque };
    if (binding) {
      return spawnScopedProviderProcess({
        command: binding.entrypoint,
        args: [...binding.entrypointArgs, ...args],
        cwd: options.cwd,
        env,
        activity,
      });
    }
    const child = acquireInstallationProcess(activity, () =>
      spawnProcess(executable, args, {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    assertChildWithPipes(child);
    return child;
  };
}

interface ACPAgentClientOptions {
  provider: string;
  configuredProviderId?: string;
  // Provider id usage sources match a session against; ACP sessions without one report no usage.
  usageProvider?: string;
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  fileLaunchPolicy?: ACPFileLaunchPolicy;
  defaultCommand: [string, ...string[]];
  defaultModes?: AgentMode[];
  catalogModelResolver?: ACPCatalogModelResolver;
  modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  sessionResponseTransformer?: (response: SessionStateResponse) => SessionStateResponse;
  configOptionsTransformer?: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  configFeatureOptions?: ACPConfigFeatureOption[];
  clientCapabilities?: ACPClientCapabilities;
  clientCapabilityMeta?: ACPClientCapabilityMeta;
  modeIdTransformer?: (modeId: string) => string | null;
  toolSnapshotTransformer?: (snapshot: ACPToolSnapshot) => ACPToolSnapshot;
  providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  beforeModeWriter?: (context: ACPProviderModeWriterContext) => Promise<ACPBeforeModeWriteResult>;
  thinkingOptionWriter?: (
    connection: ClientSideConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  capabilities?: AgentCapabilityFlags;
  extensionCommandsParser?: ACPExtensionCommandsParser;
  waitForInitialCommands?: boolean;
  initialCommandsWaitTimeoutMs?: number;
  terminateProcess?: ProcessTerminator;
  now?: () => number;
}

interface ACPAgentSessionOptions {
  provider: string;
  usageProvider?: string;
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  fileLaunchPolicy?: ACPFileLaunchPolicy;
  defaultCommand: [string, ...string[]];
  defaultModes: AgentMode[];
  modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  sessionResponseTransformer?: (response: SessionStateResponse) => SessionStateResponse;
  configOptionsTransformer?: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  configFeatureOptions?: ACPConfigFeatureOption[];
  clientCapabilities?: ACPClientCapabilities;
  clientCapabilityMeta?: ACPClientCapabilityMeta;
  modeIdTransformer?: (modeId: string) => string | null;
  toolSnapshotTransformer?: (snapshot: ACPToolSnapshot) => ACPToolSnapshot;
  providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  beforeModeWriter?: (context: ACPProviderModeWriterContext) => Promise<ACPBeforeModeWriteResult>;
  thinkingOptionWriter?: (
    connection: ClientSideConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  capabilities: AgentCapabilityFlags;
  extensionCommandsParser?: ACPExtensionCommandsParser;
  handle?: AgentPersistenceHandle;
  resumePurpose?: AgentResumePurpose;
  configuredModelIds?: readonly string[];
  agentId?: string;
  launchEnv?: Record<string, string>;
  waitForInitialCommands?: boolean;
  initialCommandsWaitTimeoutMs?: number;
  terminateProcess?: ProcessTerminator;
  rolePrefixes?: (sessionId: string) => readonly ACPRolePrefixRecord[];
  rememberRolePrefixes?: (sessionId: string, records: ACPRolePrefixRecord[]) => void;
}

export interface SpawnedACPProcess {
  child: ChildProcessWithoutNullStreams;
  connection: ClientSideConnection;
  initialize: InitializeResponse;
  stderrChunks?: string[];
  processError?: Promise<never>;
}

type UninitializedACPProcess = Omit<SpawnedACPProcess, "initialize"> & {
  initialize?: InitializeResponse;
};

interface ACPProcessTransport {
  child: ChildProcessWithoutNullStreams;
  connection: ClientSideConnection;
  stderrChunks: string[];
  spawnReady: Promise<void>;
  processError: Promise<never>;
}

interface ACPImportPromptPreviews {
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  hasConversation: boolean;
}

interface ACPImportPromptCacheEntry extends ACPImportPromptPreviews {
  updatedAt: string | null;
}

class ACPImportHistoryCollector {
  private readonly prompts = new Map<
    string,
    {
      completed: string[];
      current: PendingUserMessage | null;
      knownPrefixes: readonly ACPRolePrefixRecord[];
      hasConversation: boolean;
    }
  >();

  begin(sessionId: string, knownPrefixes: readonly ACPRolePrefixRecord[]): void {
    this.prompts.set(sessionId, {
      completed: [],
      current: null,
      knownPrefixes,
      hasConversation: false,
    });
  }

  accept(params: SessionNotification): void {
    const state = this.prompts.get(params.sessionId);
    if (!state) return;
    const update = params.update;
    if (isACPConversationUpdate(update)) state.hasConversation = true;
    if (update.sessionUpdate !== "user_message_chunk") {
      if (isACPConversationUpdate(update)) this.flushCurrent(state);
      return;
    }

    const text = contentBlockToText(update.content);
    if (!text) return;
    const messageId = update.messageId ?? undefined;
    if (shouldFlushACPUserMessage(state.current, messageId)) {
      this.flushCurrent(state);
    }
    state.current ??= { text: "", chunks: [] };
    appendACPUserMessageChunk(state.current, update.content, text, messageId);
  }

  finish(sessionId: string): ACPImportPromptPreviews {
    const state = this.prompts.get(sessionId);
    if (!state) {
      return { firstPromptPreview: null, lastPromptPreview: null, hasConversation: false };
    }
    this.flushCurrent(state);
    this.prompts.delete(sessionId);
    return {
      firstPromptPreview: normalizeACPImportPromptPreview(state.completed[0] ?? null),
      lastPromptPreview: normalizeACPImportPromptPreview(state.completed.at(-1) ?? null),
      hasConversation: state.hasConversation,
    };
  }

  discard(sessionId: string): void {
    this.prompts.delete(sessionId);
  }

  private flushCurrent(state: {
    completed: string[];
    current: PendingUserMessage | null;
    knownPrefixes: readonly ACPRolePrefixRecord[];
    hasConversation: boolean;
  }): void {
    if (state.current) {
      for (const { text } of readACPUserMessages(state.current, state.knownPrefixes)) {
        if (text.trim()) state.completed.push(text);
      }
    }
    state.current = null;
  }
}

export interface ACPToolSnapshot {
  toolCallId: string;
  title: string;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

interface PendingPermission {
  request: AgentPermissionRequest;
  options: PermissionOption[];
  resolve: (response: RequestPermissionResponse) => void;
  reject: (error: Error) => void;
  turnId: string | null;
  toolCallId: string;
}

interface PendingUserMessage {
  text: string;
  lastMessageId?: string;
  chunks: PendingUserMessageChunk[];
}

interface PendingUserMessageChunk {
  offset: number;
  isText: boolean;
  messageId?: string;
  rolePrefix?: ACPRolePrefixRecord;
}

interface ACPTaskPromptConfirmation {
  turnId: string;
  sessionId: string;
  requestId?: string | number | null;
  sawResponse?: true;
  timeout?: ReturnType<typeof setTimeout>;
  assertAllowed?: () => void;
  accept: () => void;
  reject: (error: unknown) => void;
}

export type SessionStateResponse = NewSessionResponse | LoadSessionResponse | ResumeSessionResponse;

interface TerminalExit {
  exitCode?: number | null;
  signal?: string | null;
}

interface TerminalEntry {
  running: boolean;
  id: string;
  child: ChildProcess;
  output: string;
  truncated: boolean;
  outputByteLimit: number | null;
  exit: TerminalExit | null;
  waitForExit: Promise<TerminalExit>;
  resolveExit: (exit: TerminalExit) => void;
  rejectExit: (error: Error) => void;
}

export interface ConfigOptionSelector {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
}

export interface ACPConfigFeatureOption {
  id: string;
  configId: string;
  category?: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  emptyOptionLabel?: string;
}

export type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;
interface SelectConfigChoice {
  value: string;
  name: string;
  description?: string | null;
  group?: string;
}
type AvailableACPModel = NonNullable<SessionModelState["availableModels"]>[number];

interface ACPModeSelection {
  availableMode: AgentMode | null;
  configOption: SelectConfigOption | null;
  configChoice: SelectConfigChoice | null;
  hasAvailableModes: boolean;
}

interface ACPModelSelection {
  availableModel: AvailableACPModel | null;
  configOption: SelectConfigOption | null;
  configChoice: SelectConfigChoice | null;
  hasAvailableModels: boolean;
}

export interface ACPProviderModeWriterContext {
  connection: ClientSideConnection;
  sessionId: string;
  requestedModeId: string;
  currentModeId: string | null;
  selection: ACPModeSelection;
  configOptions: SessionConfigOption[];
  logger: Logger;
}

export interface ACPProviderModeWriteResult {
  handled: boolean;
  currentModeId?: string;
  configOptions?: SessionConfigOption[];
}

export interface ACPBeforeModeWriteResult {
  configOptions?: SessionConfigOption[];
}

export function mapACPUsage(usage: Usage | null | undefined): AgentUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    inputTokens: usage.inputTokens ?? undefined,
    outputTokens: usage.outputTokens ?? undefined,
    cachedInputTokens: usage.cachedReadTokens ?? undefined,
  };
}

export function resolveACPModeSelection({
  modeId,
  availableModes,
  configOptions,
}: {
  modeId: string;
  availableModes: AgentMode[];
  configOptions: SessionConfigOption[] | null | undefined;
}): ACPModeSelection {
  const configOption = findSelectConfigOption({ configOptions, category: "mode" });
  return {
    availableMode: availableModes.find((mode) => mode.id === modeId) ?? null,
    configOption,
    configChoice: findSelectConfigChoice({ option: configOption, value: modeId }),
    hasAvailableModes: availableModes.length > 0,
  };
}

export function resolveACPModelSelection({
  modelId,
  availableModels,
  configOptions,
}: {
  modelId: string;
  availableModels: AvailableACPModel[] | null | undefined;
  configOptions: SessionConfigOption[] | null | undefined;
}): ACPModelSelection {
  const configOption = findSelectConfigOption({ configOptions, category: "model" });
  return {
    availableModel: availableModels?.find((model) => model.modelId === modelId) ?? null,
    configOption,
    configChoice: findSelectConfigChoice({ option: configOption, value: modelId }),
    hasAvailableModels: Boolean(availableModels?.length),
  };
}

export function deriveModesFromACP(
  fallbackModes: AgentMode[],
  modeState?: { availableModes?: SessionMode[] | null; currentModeId?: string | null } | null,
  configOptions?: SessionConfigOption[] | null,
): { modes: AgentMode[]; currentModeId: string | null } {
  if (modeState?.availableModes?.length) {
    return {
      modes: modeState.availableModes.map((mode) => ({
        id: mode.id,
        label: mode.name,
        description: mode.description ?? undefined,
      })),
      currentModeId: modeState.currentModeId ?? null,
    };
  }

  const modeOption = findSelectConfigOption({ configOptions, category: "mode" });
  if (modeOption) {
    const flatOptions = flattenSelectOptions(modeOption.options);
    return {
      modes: flatOptions.map((option) => ({
        id: option.value,
        label: option.name,
        description: option.description ?? undefined,
      })),
      currentModeId: modeOption.currentValue,
    };
  }

  return {
    modes: fallbackModes,
    currentModeId: null,
  };
}

export function deriveModelDefinitionsFromACP(
  provider: string,
  models: SessionModelState | null | undefined,
  configOptions?: SessionConfigOption[] | null,
): AgentModelDefinition[] {
  const sessionThinking = deriveSessionThinking(configOptions);

  if (models?.availableModels?.length) {
    return models.availableModels.map((model) => {
      const isDefault = model.modelId === models.currentModelId;
      const thinking = deriveACPModelThinking({
        metadata: model._meta,
        isDefault,
        sessionThinking,
      });
      return {
        provider,
        id: model.modelId,
        label: model.name,
        description: model.description ?? undefined,
        isDefault,
        thinkingOptions: thinking.thinkingOptions,
        defaultThinkingOptionId: thinking.defaultThinkingOptionId,
      };
    });
  }

  const modelOptions = deriveSelectorOptions(configOptions, "model");
  return modelOptions.map((option) => {
    const thinking = deriveACPModelThinking({
      metadata: option.metadata,
      isDefault: option.isDefault === true,
      sessionThinking,
    });
    return {
      provider,
      id: option.id,
      label: option.label,
      description: option.description,
      isDefault: option.isDefault,
      thinkingOptions: thinking.thinkingOptions,
      defaultThinkingOptionId: thinking.defaultThinkingOptionId,
      metadata: option.metadata,
    };
  });
}

type ACPModelThinking = Pick<AgentModelDefinition, "thinkingOptions" | "defaultThinkingOptionId">;

const NO_THINKING: ACPModelThinking = {
  thinkingOptions: undefined,
  defaultThinkingOptionId: undefined,
};

// Some ACP agents describe each model's reasoning levels in the model's `_meta`.
const ACPModelReasoningSchema = z.object({
  supportsReasoningEffort: z.boolean().optional(),
  reasoningEffort: z.string().min(1).nullish(),
  reasoningEfforts: z
    .array(
      z.object({
        id: z.string().min(1),
        value: z.string().min(1).optional(),
        label: z.string(),
        description: z.string().nullish(),
        default: z.boolean().optional(),
      }),
    )
    .optional(),
});

function deriveSessionThinking(
  configOptions: SessionConfigOption[] | null | undefined,
): ACPModelThinking {
  const thinkingOptions = deriveSelectorOptions(configOptions, "thought_level");
  if (thinkingOptions.length === 0) {
    return NO_THINKING;
  }
  return {
    thinkingOptions,
    defaultThinkingOptionId: thinkingOptions.find((option) => option.isDefault)?.id,
  };
}

// A model's own reasoning metadata describes that model. A model that reports none
// keeps the session's thought_level options, which describe the startup model.
function deriveACPModelThinking(input: {
  metadata: Record<string, unknown> | null | undefined;
  isDefault: boolean;
  sessionThinking: ACPModelThinking;
}): ACPModelThinking {
  const { metadata, isDefault, sessionThinking } = input;
  const parsed = ACPModelReasoningSchema.safeParse(metadata ?? {});
  if (!parsed.success) {
    return sessionThinking;
  }
  const { supportsReasoningEffort, reasoningEffort, reasoningEfforts } = parsed.data;
  if (supportsReasoningEffort === false || reasoningEfforts?.length === 0) {
    return NO_THINKING;
  }
  if (!reasoningEfforts) {
    return sessionThinking;
  }

  const ids = reasoningEfforts.map((effort) => effort.value ?? effort.id);
  if (new Set(ids).size !== ids.length) {
    return sessionThinking;
  }
  const markedDefault = reasoningEfforts.find((effort) => effort.default);
  const defaultCandidates = [
    isDefault ? sessionThinking.defaultThinkingOptionId : undefined,
    reasoningEffort,
    markedDefault ? (markedDefault.value ?? markedDefault.id) : undefined,
  ];
  const defaultThinkingOptionId =
    defaultCandidates.find((id) => id && ids.includes(id)) ?? undefined;
  return {
    thinkingOptions: reasoningEfforts.map((effort, index) => ({
      id: ids[index],
      label: effort.label,
      description: effort.description ?? undefined,
      isDefault: ids[index] === defaultThinkingOptionId,
    })),
    defaultThinkingOptionId,
  };
}

export function deriveControlsFromACP(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOptions: ACPConfigFeatureOption[],
): AgentOptionControl[] {
  return featureOptions.flatMap((featureOption) => {
    const option = findSelectConfigFeatureOption(configOptions, featureOption);
    if (!option) {
      return [];
    }

    return [
      {
        type: "select",
        key: featureOption.id,
        label: featureOption.label,
        description: featureOption.description,
        tooltip: featureOption.tooltip,
        icon: featureOption.icon,
        choices: deriveConfigFeatureSelectOptions(option, featureOption).map((choice) => ({
          value: choice.id,
          label: choice.label,
          description: choice.description,
        })),
      },
    ];
  });
}

/** The feature selects as the agent reports them, keyed by feature id. */
function featureValuesFromACP(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOptions: ACPConfigFeatureOption[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const featureOption of featureOptions) {
    const current = findSelectConfigFeatureOption(configOptions, featureOption)?.currentValue;
    if (current != null) values[featureOption.id] = current;
  }
  return values;
}

function isACPAutoAcceptEnabled(config: AgentSessionConfig): boolean {
  return config.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === true;
}

const ACP_AUTO_ACCEPT_CONTROL: AgentOptionControl = {
  type: "toggle",
  key: ACP_AUTO_ACCEPT_FEATURE_ID,
  label: "Auto Accept",
  description: "Automatically approves ACP permission prompts.",
  tooltip: "Auto accept permission prompts",
  icon: "shield-check",
};

function resolveACPCreateConfig(
  input: ResolveAgentCreateConfigInput,
): ResolveAgentCreateConfigResult {
  const isUnattendedCreate = input.unattended || input.parent?.isUnattended === true;
  const providerOptions =
    isUnattendedCreate && input.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === undefined
      ? { ...input.providerOptions, [ACP_AUTO_ACCEPT_FEATURE_ID]: true }
      : input.providerOptions;

  if (
    input.requestedMode === undefined &&
    isUnattendedCreate &&
    input.parent !== null &&
    input.parent.provider !== input.provider
  ) {
    return { modeId: undefined, providerOptions };
  }

  return resolveDefaultAgentCreateConfig({ ...input, providerOptions });
}

function isACPCreateConfigUnattended(input: AgentCreateConfigUnattendedInput): boolean {
  return (
    isDefaultAgentCreateConfigUnattended(input) ||
    input.config.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === true
  );
}

export class ACPAgentClient implements AgentClient {
  readonly provider: string;
  private readonly usageProvider?: string;
  readonly capabilities: AgentCapabilityFlags;
  readonly tracksInstallationProcesses = true;
  readonly resolveCreateConfig = resolveACPCreateConfig;
  readonly isCreateConfigUnattended = isACPCreateConfigUnattended;

  protected readonly logger: Logger;
  protected readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly fileLaunchPolicy?: ACPFileLaunchPolicy;
  protected readonly defaultCommand: [string, ...string[]];
  protected readonly defaultModes: AgentMode[];
  private readonly catalogModelResolver?: ACPCatalogModelResolver;
  private readonly modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  private readonly sessionResponseTransformer?: (
    response: SessionStateResponse,
  ) => SessionStateResponse;
  private readonly configOptionsTransformer?: (
    configOptions: SessionConfigOption[],
  ) => SessionConfigOption[];
  private readonly configFeatureOptions: ACPConfigFeatureOption[];
  private readonly clientCapabilities?: ACPClientCapabilities;
  private readonly clientCapabilityMeta?: ACPClientCapabilityMeta;
  private readonly modeIdTransformer?: (modeId: string) => string | null;
  private readonly toolSnapshotTransformer?: (snapshot: ACPToolSnapshot) => ACPToolSnapshot;
  private readonly providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  private readonly beforeModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPBeforeModeWriteResult>;
  private readonly thinkingOptionWriter?: (
    connection: ClientSideConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  private readonly waitForInitialCommands: boolean;
  private readonly initialCommandsWaitTimeoutMs: number;
  private readonly extensionCommandsParser?: ACPExtensionCommandsParser;
  private readonly importPromptCache = new Map<string, ACPImportPromptCacheEntry>();
  private readonly recentRolePrefixes = new Map<string, ACPRolePrefixRecord[]>();
  private readonly now: () => number;
  protected readonly terminateProcess: ProcessTerminator;

  private readonly configuredProviderId?: string;

  constructor(options: ACPAgentClientOptions) {
    this.provider = options.provider;
    this.configuredProviderId = options.configuredProviderId;
    this.usageProvider = options.usageProvider;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.capabilities = options.capabilities ?? DEFAULT_ACP_CAPABILITIES;
    this.logger = options.logger.child({
      module: "agent",
      provider: options.provider,
    });
    this.runtimeSettings = options.runtimeSettings;
    this.fileLaunchPolicy = options.fileLaunchPolicy;
    this.defaultCommand = options.defaultCommand;
    this.defaultModes = options.defaultModes ?? [];
    this.catalogModelResolver = options.catalogModelResolver;
    this.modelTransformer = options.modelTransformer;
    this.sessionResponseTransformer = options.sessionResponseTransformer;
    this.configOptionsTransformer = options.configOptionsTransformer;
    this.configFeatureOptions = options.configFeatureOptions ?? [];
    this.clientCapabilities = options.clientCapabilities;
    this.clientCapabilityMeta = options.clientCapabilityMeta;
    this.modeIdTransformer = options.modeIdTransformer;
    this.toolSnapshotTransformer = options.toolSnapshotTransformer;
    this.providerModeWriter = options.providerModeWriter;
    this.beforeModeWriter = options.beforeModeWriter;
    this.thinkingOptionWriter = options.thinkingOptionWriter;
    this.waitForInitialCommands = options.waitForInitialCommands ?? false;
    this.initialCommandsWaitTimeoutMs = options.initialCommandsWaitTimeoutMs ?? 1500;
    this.extensionCommandsParser = options.extensionCommandsParser;
    this.now = options.now ?? Date.now;
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    this.assertProvider(config);
    const providerOptions = ACPProviderOptionsSchema.parse(config.providerOptions ?? {});
    const session = new ACPAgentSession(
      { ...config, provider: this.provider },
      {
        provider: this.provider,
        usageProvider: this.usageProvider,
        logger: this.logger,
        runtimeSettings: this.runtimeSettings,
        fileLaunchPolicy: this.fileLaunchPolicy,
        defaultCommand: this.defaultCommand,
        defaultModes: this.defaultModes,
        modelTransformer: this.modelTransformer,
        sessionResponseTransformer: this.sessionResponseTransformer,
        configOptionsTransformer: this.configOptionsTransformer,
        configFeatureOptions: this.configFeatureOptions,
        clientCapabilities: providerOptions.clientCapabilities ?? this.clientCapabilities,
        clientCapabilityMeta: this.clientCapabilityMeta,
        modeIdTransformer: this.modeIdTransformer,
        toolSnapshotTransformer: this.toolSnapshotTransformer,
        providerModeWriter: this.providerModeWriter,
        beforeModeWriter: this.beforeModeWriter,
        thinkingOptionWriter: this.thinkingOptionWriter,
        capabilities: {
          ...this.capabilities,
          supportsMcpServers:
            providerOptions.supportsMcpServers ?? this.capabilities.supportsMcpServers,
        },
        configuredModelIds: options?.configuredModelIds,
        agentId: launchContext?.agentId,
        launchEnv: launchContext?.env,
        extensionCommandsParser: this.extensionCommandsParser,
        waitForInitialCommands: this.waitForInitialCommands,
        initialCommandsWaitTimeoutMs: this.initialCommandsWaitTimeoutMs,
        rememberRolePrefixes: (id, records) => this.rememberRolePrefixes(id, records),
      },
    );
    await session.initializeNewSession();
    return session;
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession> {
    if (handle.provider !== this.provider) {
      throw new Error(`Cannot resume ${handle.provider} handle with ${this.provider} provider`);
    }

    const storedConfig = coerceSessionConfigMetadata(handle.metadata);
    const cwd = overrides?.cwd ?? storedConfig.cwd;
    if (!cwd) {
      throw new Error(`${this.provider} resume requires the original working directory`);
    }

    const mergedConfig: AgentSessionConfig = {
      ...storedConfig,
      ...overrides,
      provider: this.provider,
      cwd,
    };
    const providerOptions = ACPProviderOptionsSchema.parse(mergedConfig.providerOptions ?? {});
    const session = new ACPAgentSession(mergedConfig, {
      provider: this.provider,
      usageProvider: this.usageProvider,
      logger: this.logger,
      runtimeSettings: this.runtimeSettings,
      fileLaunchPolicy: this.fileLaunchPolicy,
      defaultCommand: this.defaultCommand,
      defaultModes: this.defaultModes,
      modelTransformer: this.modelTransformer,
      sessionResponseTransformer: this.sessionResponseTransformer,
      configOptionsTransformer: this.configOptionsTransformer,
      configFeatureOptions: this.configFeatureOptions,
      clientCapabilities: providerOptions.clientCapabilities ?? this.clientCapabilities,
      clientCapabilityMeta: this.clientCapabilityMeta,
      modeIdTransformer: this.modeIdTransformer,
      toolSnapshotTransformer: this.toolSnapshotTransformer,
      providerModeWriter: this.providerModeWriter,
      beforeModeWriter: this.beforeModeWriter,
      thinkingOptionWriter: this.thinkingOptionWriter,
      capabilities: {
        ...this.capabilities,
        supportsMcpServers:
          providerOptions.supportsMcpServers ?? this.capabilities.supportsMcpServers,
      },
      handle,
      resumePurpose: options?.purpose,
      configuredModelIds: options?.configuredModelIds,
      agentId: launchContext?.agentId,
      launchEnv: launchContext?.env,
      extensionCommandsParser: this.extensionCommandsParser,
      waitForInitialCommands: this.waitForInitialCommands,
      initialCommandsWaitTimeoutMs: this.initialCommandsWaitTimeoutMs,
      rolePrefixes: (id) => this.recentRolePrefixes.get(id) ?? [],
      rememberRolePrefixes: (id, records) => this.rememberRolePrefixes(id, records),
    });
    await session.initializeResumedSession();
    return session;
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const requestedCwd = options.scope === "global" ? homedir() : options.cwd;
    const scope = currentCustomProviderLaunch();
    if (
      scope &&
      path.resolve(requestedCwd) !== scope.cwd &&
      path.resolve(requestedCwd) !== scope.processCwd
    ) {
      throw new Error("Custom CLI catalog directory did not match discovery authorization");
    }
    const cwd = scope?.processCwd ?? requestedCwd;
    let probe: UninitializedACPProcess | null = null;
    let probeSessionId: string | null = null;
    let probeSessionPromise: Promise<NewSessionResponse> | null = null;
    let closePromise: Promise<void> | null = null;
    const closeProbe = (): Promise<void> => {
      if (!probe) return Promise.resolve();
      closePromise ??= (async () => {
        if (!probeSessionId && probeSessionPromise) {
          try {
            probeSessionId = (
              await withTimeout(
                probeSessionPromise,
                ACP_PROBE_CLOSE_TIMEOUT_MS,
                `ACP probe session/new cleanup timed out after ${ACP_PROBE_CLOSE_TIMEOUT_MS}ms`,
              )
            ).sessionId;
          } catch (error) {
            if (!scope)
              this.logger.debug(
                { err: error },
                "ACP probe session/new did not finish during cleanup",
              );
          }
        }
        await this.closeProbe(probe, probeSessionId);
      })();
      return closePromise;
    };
    const handleAbort = () => void closeProbe().catch(() => undefined);
    context?.signal.addEventListener("abort", handleAbort, { once: true });

    try {
      const initializedProbe = await runProviderRefreshActivity(context, "initialize", () =>
        raceProviderRefreshAbort(
          context?.signal,
          this.spawnProcess(PROBE_ENV, {
            providerOptions: options.providerOptions,
            onSpawned: (spawned) => {
              probe = spawned;
              if (context?.signal.aborted) void closeProbe().catch(() => undefined);
            },
          }),
        ),
      );
      probe = initializedProbe;
      // Initialize can finish after the approved directory has been moved or redirected.
      scope?.assertCurrent();
      const runRequest = <T>(request: () => Promise<T>): Promise<T> => {
        const response = this.runACPRequest(request);
        return initializedProbe.processError
          ? Promise.race([response, initializedProbe.processError])
          : response;
      };
      probeSessionPromise = runRequest(() =>
        initializedProbe.connection.newSession({
          cwd,
          mcpServers: [],
        }),
      );
      const response = await runProviderRefreshActivity(context, "session/new", () =>
        raceProviderRefreshAbort(context?.signal, probeSessionPromise!),
      );
      probeSessionId = response.sessionId;
      const transformed = this.transformSessionResponse(response);
      const derivedModels = deriveModelDefinitionsFromACP(
        this.provider,
        transformed.models,
        transformed.configOptions,
      );
      const models = this.catalogModelResolver
        ? await runProviderRefreshActivity(context, "catalog.resolve", () =>
            raceProviderRefreshAbort(
              context?.signal,
              this.catalogModelResolver?.({
                connection: initializedProbe.connection,
                sessionId: response.sessionId,
                models: derivedModels,
                configOptions: transformed.configOptions,
                runRequest,
                transformConfigOptions: (configOptions) =>
                  this.configOptionsTransformer
                    ? this.configOptionsTransformer(configOptions)
                    : configOptions,
                logger: this.logger,
                provider: this.provider,
              }) ?? Promise.resolve(derivedModels),
            ),
          )
        : derivedModels;
      const modeInfo = deriveModesFromACP(
        this.defaultModes,
        transformed.modes,
        transformed.configOptions,
      );
      return {
        models: this.modelTransformer ? this.modelTransformer(models) : models,
        modes: modeInfo.modes,
      };
    } catch (error) {
      if (!scope || error instanceof ACPDiscoveryTransportError) throw error;
      scope.assertCurrent();
      // The provider may include its configuration in the cause.
      // oxlint-disable-next-line eslint/preserve-caught-error
      throw new Error("ACP discovery request failed");
    } finally {
      context?.signal.removeEventListener("abort", handleAbort);
      await closeProbe();
    }
  }

  async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    const options = config.providerOptions ?? {};
    if (this.configFeatureOptions.length === 0) {
      return { controls: [ACP_AUTO_ACCEPT_CONTROL], options };
    }

    this.assertProvider(config);
    const probe = await this.spawnProcess(PROBE_ENV);
    let probeSessionId: string | null = null;
    try {
      const response = await this.runACPRequest(() =>
        probe.connection.newSession({
          cwd: config.cwd,
          mcpServers: [],
        }),
      );
      probeSessionId = response.sessionId;
      const transformed = this.transformSessionResponse(response);
      return {
        controls: [
          ACP_AUTO_ACCEPT_CONTROL,
          ...deriveControlsFromACP(transformed.configOptions, this.configFeatureOptions),
        ],
        // The probe opened with the agent's own defaults, which a session would overwrite with
        // the set values, so those stand over the probe's reading.
        options: {
          ...featureValuesFromACP(transformed.configOptions, this.configFeatureOptions),
          ...options,
        },
      };
    } finally {
      await this.closeProbe(probe, probeSessionId);
    }
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    const history = new ACPImportHistoryCollector();
    const probe = await this.spawnProcess(PROBE_ENV, {
      client: this.buildProbeClient((params) => history.accept(params)),
    });
    try {
      if (!probe.initialize.agentCapabilities?.sessionCapabilities?.list) {
        return [];
      }

      const sessions: ImportableProviderSession[] = [];
      const resultLimit = options?.limit ?? Number.POSITIVE_INFINITY;
      const scanLimit = Math.min(options?.scanLimit ?? 500, 500);
      const canLoadHistory = probe.initialize.agentCapabilities.loadSession === true;
      const historyDeadline = this.now() + ACP_IMPORT_HISTORY_BUDGET_MS;
      let scanned = 0;
      let cursor: string | null | undefined;
      for (;;) {
        const page: ListSessionsResponse = await this.runACPRequest(() =>
          probe.connection.listSessions(acpSessionListRequest(cursor, options?.cwd)),
        );
        for (const session of page.sessions) {
          if (scanned >= scanLimit || sessions.length >= resultLimit) break;
          scanned += 1;
          const descriptor = await this.describeImportableSession(
            probe,
            history,
            session,
            canLoadHistory,
            historyDeadline,
          );
          if (descriptor) sessions.push(descriptor);
        }
        cursor = page.nextCursor ?? null;
        if (!cursor) break;
        if (scanned >= scanLimit || sessions.length >= resultLimit) break;
      }

      return sessions;
    } finally {
      await this.closeProbe(probe);
    }
  }

  private async describeImportableSession(
    probe: SpawnedACPProcess,
    history: ACPImportHistoryCollector,
    session: ListSessionsResponse["sessions"][number],
    canLoadHistory: boolean,
    historyDeadline: number,
  ): Promise<ImportableProviderSession | null> {
    const loadedPreviews = canLoadHistory
      ? await this.loadImportPromptPreviews(probe, history, session, historyDeadline)
      : null;
    if (loadedPreviews?.hasConversation === false) return null;
    return {
      providerHandleId: session.sessionId,
      cwd: session.cwd,
      title: session.title ?? null,
      firstPromptPreview: loadedPreviews?.firstPromptPreview ?? null,
      lastPromptPreview: loadedPreviews?.lastPromptPreview ?? null,
      lastActivityAt: session.updatedAt ? new Date(session.updatedAt) : new Date(0),
    };
  }

  private async loadImportPromptPreviews(
    probe: SpawnedACPProcess,
    history: ACPImportHistoryCollector,
    session: ListSessionsResponse["sessions"][number],
    historyDeadline: number,
  ): Promise<ACPImportPromptPreviews | null> {
    const updatedAt = session.updatedAt ?? null;
    const cached = this.importPromptCache.get(session.sessionId);
    if (updatedAt !== null && cached?.updatedAt === updatedAt) {
      return {
        firstPromptPreview: cached.firstPromptPreview,
        lastPromptPreview: cached.lastPromptPreview,
        hasConversation: cached.hasConversation,
      };
    }

    const remainingMs = historyDeadline - this.now();
    if (remainingMs <= 0) return null;
    const loadTimeoutMs = Math.min(ACP_IMPORT_HISTORY_LOAD_TIMEOUT_MS, remainingMs);

    history.begin(session.sessionId, this.recentRolePrefixes.get(session.sessionId) ?? []);
    try {
      await withTimeout(
        this.runACPRequest(() =>
          probe.connection.loadSession({
            sessionId: session.sessionId,
            cwd: session.cwd,
            mcpServers: [],
          }),
        ),
        loadTimeoutMs,
        `ACP import history load timed out after ${loadTimeoutMs}ms`,
      );
      const previews = history.finish(session.sessionId);
      if (updatedAt !== null) {
        this.importPromptCache.set(session.sessionId, { updatedAt, ...previews });
      }
      return previews;
    } catch (error) {
      history.discard(session.sessionId);
      this.logger.debug(
        { err: error, sessionId: session.sessionId },
        "ACP import history load failed; keeping the session visible",
      );
      return null;
    } finally {
      await this.closeLoadedSession(probe, session.sessionId, historyDeadline);
    }
  }

  private rememberRolePrefixes(sessionId: string, records: ACPRolePrefixRecord[]): void {
    this.importPromptCache.delete(sessionId);
    this.recentRolePrefixes.delete(sessionId);
    this.recentRolePrefixes.set(sessionId, records);
    if (this.recentRolePrefixes.size > 256) {
      const oldest = this.recentRolePrefixes.keys().next().value;
      if (oldest !== undefined) this.recentRolePrefixes.delete(oldest);
    }
  }

  private async closeLoadedSession(
    probe: SpawnedACPProcess,
    sessionId: string,
    historyDeadline: number,
  ): Promise<void> {
    if (!probe.initialize.agentCapabilities?.sessionCapabilities?.close) return;
    const remainingMs = historyDeadline - this.now();
    if (remainingMs <= 0) return;
    const closeTimeoutMs = Math.min(ACP_PROBE_CLOSE_TIMEOUT_MS, remainingMs);
    try {
      await withTimeout(
        probe.connection.unstable_closeSession({ sessionId }),
        closeTimeoutMs,
        `ACP loaded session/close timed out after ${closeTimeoutMs}ms`,
      );
    } catch (error) {
      this.logger.debug({ err: error, sessionId }, "ACP loaded session close failed");
    }
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    return importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: this.resumeSession.bind(this),
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      return (await this.resolveLauncher()).executable !== null;
    } catch {
      return false;
    }
  }

  protected async resolveLauncher(): Promise<{
    launch: ResolvedProviderLaunch;
    executable: string | null;
    env: NodeJS.ProcessEnv;
  }> {
    const scope = currentCustomProviderLaunch();
    return resolveAcpLaunch({
      defaultCommand: this.defaultCommand,
      cwd: scope?.processCwd ?? process.cwd(),
      runtimeSettings: this.runtimeSettings,
      fileLaunchPolicy: this.fileLaunchPolicy,
    });
  }

  protected async spawnProcess(
    launchEnv?: Record<string, string>,
    options?: {
      initializeTimeoutMs?: number;
      providerOptions?: Record<string, unknown>;
      onSpawned?: (probe: UninitializedACPProcess) => void;
      client?: ACPClient;
    },
  ): Promise<SpawnedACPProcess> {
    const configuredOptions = ACPProviderOptionsSchema.parse(options?.providerOptions ?? {});
    const transport = await this.spawnTransport(launchEnv, options?.client);
    const probe: UninitializedACPProcess = {
      child: transport.child,
      connection: transport.connection,
      stderrChunks: transport.stderrChunks,
      ...(isScopedProviderProcess(transport.child) ? { processError: transport.processError } : {}),
    };
    options?.onSpawned?.(probe);
    try {
      const initialize = await this.initializeTransport(
        transport,
        options?.initializeTimeoutMs,
        configuredOptions.clientCapabilities,
      );
      const initializedProbe: SpawnedACPProcess = {
        ...probe,
        initialize,
      };
      probe.initialize = initialize;
      return initializedProbe;
    } catch (error) {
      await terminateChildProcess(transport.child, 2_000, this.terminateProcess);
      throw error;
    }
  }

  protected async spawnTransport(
    launchEnv?: Record<string, string>,
    client: ACPClient = this.buildProbeClient(),
  ): Promise<ACPProcessTransport> {
    const scope = currentCustomProviderLaunch();
    const spawn = await prepareAcpSpawn(this.provider, {
      defaultCommand: this.defaultCommand,
      cwd: scope?.processCwd ?? process.cwd(),
      configuredProviderId: this.configuredProviderId,
      runtimeSettings: this.runtimeSettings,
      launchEnv,
      fileLaunchPolicy: this.fileLaunchPolicy,
    });
    const child = spawn();

    const stderrChunks: string[] = [];
    if (scope) child.stderr.resume();
    else child.stderr.on("data", (chunk: Buffer | string) => stderrChunks.push(chunk.toString()));

    const scopedStream = scope ? createScopedCatalogStream(child) : undefined;
    const processErrorPromise = scopedStream?.failed ?? rejectOnProcessFailure(child, stderrChunks);
    const spawnReadyPromise = new Promise<void>((resolve) => {
      child.once("spawn", () => {
        resolve();
      });
    });

    const stream =
      scopedStream?.stream ??
      createLoggedNdJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout), {
        logger: this.logger,
        provider: this.provider,
      });
    const connection = new ClientSideConnection(() => client, stream);

    return {
      child,
      connection,
      stderrChunks,
      spawnReady: spawnReadyPromise,
      processError: processErrorPromise,
    };
  }

  protected async initializeTransport(
    transport: ACPProcessTransport,
    initializeTimeoutMs?: number,
    clientCapabilities?: ACPClientCapabilities,
  ): Promise<InitializeResponse> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const initializeTimeoutPromise = initializeTimeoutMs
      ? new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error(`ACP initialize timed out after ${initializeTimeoutMs}ms`));
          }, initializeTimeoutMs);
        })
      : null;

    try {
      return await this.runACPRequest(() =>
        Promise.race([
          transport.connection.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: buildACPClientCapabilities(
              this.clientCapabilityMeta,
              clientCapabilities ?? this.clientCapabilities,
            ),
            clientInfo: { name: "Paseo", version: "dev" },
          }),
          transport.processError,
          ...(initializeTimeoutPromise ? [initializeTimeoutPromise] : []),
        ]),
      );
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  protected buildProbeClient(
    onSessionUpdate?: (params: SessionNotification) => void | Promise<void>,
  ): ACPClient {
    return {
      async requestPermission(): Promise<RequestPermissionResponse> {
        return { outcome: { outcome: "cancelled" } };
      },
      async sessionUpdate(params): Promise<void> {
        await onSessionUpdate?.(params);
      },
      async readTextFile(params: ReadTextFileRequest) {
        const content = await fs.readFile(params.path, "utf8");
        return { content };
      },
      async writeTextFile(params: WriteTextFileRequest) {
        await fs.mkdir(path.dirname(params.path), { recursive: true });
        await fs.writeFile(params.path, params.content, "utf8");
        return {};
      },
      async createTerminal() {
        throw new Error("ACP model probe does not support terminal execution");
      },
    };
  }

  protected async closeProbe(
    probe: UninitializedACPProcess,
    sessionId: string | null = null,
  ): Promise<void> {
    try {
      if (sessionId && probe.initialize?.agentCapabilities?.sessionCapabilities?.close) {
        const request = probe.connection.unstable_closeSession({ sessionId });
        await withTimeout(
          probe.processError ? Promise.race([request, probe.processError]) : request,
          ACP_PROBE_CLOSE_TIMEOUT_MS,
          `ACP probe session/close timed out after ${ACP_PROBE_CLOSE_TIMEOUT_MS}ms`,
        );
      }
    } catch (error) {
      if (!isScopedProviderProcess(probe.child)) {
        this.logger.debug(
          { err: error, sessionId },
          "ACP probe closeSession failed during cleanup",
        );
      }
    } finally {
      await terminateChildProcess(probe.child, 2_000, this.terminateProcess);
    }
  }

  protected async runACPRequest<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toACPRequestError(error);
    }
  }

  protected async buildACPProbeDiagnosticRows(
    options: {
      cwd?: string;
      phaseTimeoutMs?: number;
    } = {},
  ): Promise<DiagnosticEntry[]> {
    const rows: DiagnosticEntry[] = [];
    const phaseTimeoutMs = options.phaseTimeoutMs ?? ACP_DIAGNOSTIC_PHASE_TIMEOUT_MS;
    const cwd = options.cwd ?? homedir();
    let transport: ACPProcessTransport | null = null;
    let initialize: InitializeResponse | null = null;
    let probeSessionId: string | null = null;

    try {
      const spawnStartedAt = Date.now();
      try {
        transport = await this.spawnTransport(PROBE_ENV);
        await withTimeout(
          Promise.race([transport.spawnReady, transport.processError]),
          phaseTimeoutMs,
          `ACP spawn timed out after ${phaseTimeoutMs}ms`,
        );
        rows.push({
          label: "ACP spawn",
          value: `ok (${formatDurationMs(spawnStartedAt)})`,
        });
      } catch (error) {
        rows.push({
          label: "ACP spawn",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        return rows;
      }
      const activeTransport = transport;

      const initializeStartedAt = Date.now();
      try {
        initialize = await this.initializeTransport(activeTransport, phaseTimeoutMs);
        rows.push({
          label: "ACP initialize",
          value: `ok (${formatDurationMs(initializeStartedAt)})`,
        });
      } catch (error) {
        rows.push({
          label: "ACP initialize",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        pushACPStderrRow(rows, activeTransport.stderrChunks);
        return rows;
      }

      const sessionStartedAt = Date.now();
      try {
        const response = await withTimeout(
          this.runACPRequest(() =>
            activeTransport.connection.newSession({
              cwd,
              mcpServers: [],
            }),
          ),
          phaseTimeoutMs,
          `ACP session/new timed out after ${phaseTimeoutMs}ms`,
        );
        probeSessionId = response.sessionId;
        const transformed = this.transformSessionResponse(response);
        const models = deriveModelDefinitionsFromACP(
          this.provider,
          transformed.models,
          transformed.configOptions,
        );
        const modeInfo = deriveModesFromACP(
          this.defaultModes,
          transformed.modes,
          transformed.configOptions,
        );
        rows.push({
          label: "ACP session/new",
          value: `ok (${formatDurationMs(sessionStartedAt)}; models=${models.length}; modes=${
            modeInfo.modes.length
          })`,
        });
      } catch (error) {
        rows.push({
          label: "ACP session/new",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        pushACPStderrRow(rows, activeTransport.stderrChunks);
        return rows;
      }

      pushACPStderrRow(rows, activeTransport.stderrChunks);
      return rows;
    } finally {
      if (transport) {
        const cleanupStartedAt = Date.now();
        try {
          await this.closeProbe(
            {
              child: transport.child,
              connection: transport.connection,
              stderrChunks: transport.stderrChunks,
              ...(initialize ? { initialize } : {}),
            },
            probeSessionId,
          );
          rows.push({
            label: "ACP cleanup",
            value: `ok (${formatDurationMs(cleanupStartedAt)})`,
          });
        } catch (error) {
          rows.push({
            label: "ACP cleanup",
            value: `error: ${toDiagnosticErrorMessage(error)}`,
          });
        }
      }
    }
  }

  private assertProvider(config: AgentSessionConfig): void {
    if (config.provider !== this.provider) {
      throw new Error(`Expected ${this.provider} config, received ${config.provider}`);
    }
  }

  protected transformSessionResponse(response: SessionStateResponse): SessionStateResponse {
    const transformed = this.sessionResponseTransformer
      ? this.sessionResponseTransformer(response)
      : response;
    if (!this.configOptionsTransformer || !transformed.configOptions) {
      return transformed;
    }
    return {
      ...transformed,
      configOptions: this.configOptionsTransformer(transformed.configOptions),
    };
  }
}

export class ACPAgentSession implements AgentSession, ACPClient {
  readonly persistenceUpdatedOnResume = true;
  supportsMainControlAutopilot(): boolean {
    return false;
  }
  readonly provider: string;
  readonly capabilities: AgentCapabilityFlags;

  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly fileLaunchPolicy?: ACPFileLaunchPolicy;
  private readonly defaultCommand: [string, ...string[]];
  private readonly defaultModes: AgentMode[];
  protected readonly modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  private readonly sessionResponseTransformer?: (
    response: SessionStateResponse,
  ) => SessionStateResponse;
  private readonly configOptionsTransformer?: (
    configOptions: SessionConfigOption[],
  ) => SessionConfigOption[];
  private readonly configFeatureOptions: ACPConfigFeatureOption[];
  private readonly configuredModelIds: ReadonlySet<string>;
  private readonly clientCapabilities?: ACPClientCapabilities;
  private readonly clientCapabilityMeta?: ACPClientCapabilityMeta;
  private readonly modeIdTransformer?: (modeId: string) => string | null;
  private readonly toolSnapshotTransformer?: (snapshot: ACPToolSnapshot) => ACPToolSnapshot;
  private readonly providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  private readonly beforeModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPBeforeModeWriteResult>;
  private readonly thinkingOptionWriter?: (
    connection: ClientSideConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  private readonly agentId?: string;
  private readonly launchEnv?: Record<string, string>;
  private readonly usageProvider?: string;
  private readonly usageSessionKey = randomUUID();
  private readonly harnessEnvironment: Record<string, string>;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private pendingUserMessage: PendingUserMessage | null = null;
  private submittedUserMessageTurnId: string | null = null;
  private roleEchoTurnId: string | null = null;
  private readonly toolCalls = new Map<string, ACPToolSnapshot>();
  private readonly terminalEntries = new Map<string, TerminalEntry>();
  private readonly persistedHistory: AgentTimelineItem[] = [];
  private readonly initialHandle?: AgentPersistenceHandle;
  private readonly resumePurpose: AgentResumePurpose;
  private roleFingerprint?: string;
  private replayedRoleFingerprint?: string;
  private rolePrefixes: ACPRolePrefixRecord[];
  private readonly rememberRolePrefixes?: ACPAgentSessionOptions["rememberRolePrefixes"];
  private nativeRoleInstructions = false;
  private pendingRolePrompt: ACPRolePrefixRecord | null = null;
  private taskPromptConfirmation: ACPTaskPromptConfirmation | null = null;
  private closing?: Promise<void>;

  private readonly config: AgentSessionConfig;
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientSideConnection | null = null;
  private agentCapabilities: ACPAgentCapabilities | null = null;
  private sessionId: string | null = null;
  private readonly earlySessionUpdates: SessionNotification[] = [];
  private currentMode: string | null = null;
  private availableModes: AgentMode[];
  private sessionModeState: SessionStateResponse["modes"] = null;
  private currentModel: string | null = null;
  private availableModels: AvailableACPModel[] | null = null;
  private thinkingOptionId: string | null = null;
  private currentTitle: string | null = null;
  private lastActivityAt: string | null = null;
  private configOptions: SessionConfigOption[] = [];
  /** How the opened session differs from the options it was given. */
  openOptionsPatch: Record<string, unknown> = {};
  /** Selects the provider moves while Paseo is opening or applying options belong to that result, not to events. */
  private optionsTransactionDepth = 0;
  private cachedCommands: AgentSlashCommand[] = [];
  /** When the last command batch arrived; null while nothing has been published. */
  private commandsUpdatedAt: number | null = null;
  private commandsReadySettled = false;
  private waitForInitialCommands: boolean;
  private initialCommandsWaitTimeoutMs: number;
  private readonly extensionCommandsParser?: ACPExtensionCommandsParser;
  private currentTurnUsage: AgentUsage | undefined;
  private activeForegroundTurnId: string | null = null;
  private fallbackAssistantMessageId: string | null = null;
  private closed = false;
  private historyPending = false;
  private historyRuntimeReleased = false;
  private replayingHistory = false;
  private bootstrapThreadEventPending = false;
  private readonly terminateProcess: ProcessTerminator;

  // eslint-disable-next-line complexity
  constructor(config: AgentSessionConfig, options: ACPAgentSessionOptions) {
    this.provider = options.provider;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.capabilities = { ...options.capabilities, handlesSessionRoleInstructions: true };
    delete this.capabilities.supportsTaskPromptConfirmation;
    delete this.capabilities.defersConfirmedPromptHandoff;
    this.logger = options.logger.child({ module: "agent", provider: options.provider });
    this.runtimeSettings = options.runtimeSettings;
    this.fileLaunchPolicy = options.fileLaunchPolicy;
    this.defaultCommand = options.defaultCommand;
    this.defaultModes = options.defaultModes;
    this.modelTransformer = options.modelTransformer;
    this.sessionResponseTransformer = options.sessionResponseTransformer;
    this.configOptionsTransformer = options.configOptionsTransformer;
    this.configFeatureOptions = options.configFeatureOptions ?? [];
    this.configuredModelIds = new Set(options.configuredModelIds);
    this.clientCapabilities = options.clientCapabilities;
    this.clientCapabilityMeta = options.clientCapabilityMeta;
    this.modeIdTransformer = options.modeIdTransformer;
    this.toolSnapshotTransformer = options.toolSnapshotTransformer;
    this.providerModeWriter = options.providerModeWriter;
    this.beforeModeWriter = options.beforeModeWriter;
    this.thinkingOptionWriter = options.thinkingOptionWriter;
    this.availableModes = options.defaultModes;
    this.agentId = options.agentId;
    this.launchEnv = options.launchEnv;
    this.usageProvider = options.usageProvider;
    this.harnessEnvironment = createProviderEnv({
      runtimeSettings: options.runtimeSettings,
      overlays: [options.launchEnv],
    });
    this.initialHandle = options.handle;
    const storedFingerprint = options.handle?.metadata?.acpRoleFingerprint;
    this.roleFingerprint = typeof storedFingerprint === "string" ? storedFingerprint : undefined;
    const storedPrefixes = z
      .array(ACPRolePrefixRecordSchema)
      .safeParse(options.handle?.metadata?.acpRolePrefixes);
    const cachedPrefixes = options.handle ? options.rolePrefixes?.(options.handle.sessionId) : [];
    const prefixes = new Map((cachedPrefixes ?? []).map((record) => [record.token, record]));
    for (const record of storedPrefixes.data ?? []) {
      const cached = prefixes.get(record.token);
      prefixes.set(record.token, cached?.promptText?.ambiguous ? cached : record);
    }
    this.rolePrefixes = [...prefixes.values()];
    this.rememberRolePrefixes = options.rememberRolePrefixes;
    this.resumePurpose = options.resumePurpose ?? "interactive";
    this.config = { ...config, provider: options.provider };
    this.currentMode = config.modeId ?? null;
    this.currentModel = config.model ?? null;
    this.thinkingOptionId = config.thinkingOptionId ?? null;
    this.currentTitle = config.title ?? null;
    this.waitForInitialCommands = options.waitForInitialCommands ?? false;
    this.initialCommandsWaitTimeoutMs = options.initialCommandsWaitTimeoutMs ?? 1500;
    this.extensionCommandsParser = options.extensionCommandsParser;
  }

  get id(): string | null {
    return this.sessionId;
  }

  usageSession(): AgentUsageSession | null {
    if (this.closed || !this.usageProvider) return null;
    return {
      provider: this.usageProvider,
      model: this.currentModel ?? undefined,
      env: this.harnessEnvironment,
      sessionKey: this.usageSessionKey,
    };
  }

  async initializeNewSession(): Promise<void> {
    try {
      const spawned = await this.spawnProcess();
      this.child = spawned.child;
      this.connection = spawned.connection;
      this.agentCapabilities = spawned.initialize.agentCapabilities ?? null;

      const response = await this.runACPRequest(() =>
        this.connection!.newSession({
          cwd: this.config.cwd,
          mcpServers: this.acpMcpServers(),
          ...this.sessionExtensionRequest(),
        }),
      );
      this.sessionId = response.sessionId;
      this.bootstrapThreadEventPending = true;
      this.applySessionExtensions(response);
      this.applySessionState(response);
      for (const update of this.earlySessionUpdates.splice(0)) {
        await this.sessionUpdate(update);
      }
      await this.applyConfiguredOverrides();
    } catch (error) {
      await this.closeAfterInitializationFailure(error);
    }
  }

  /**
   * IMPORTANT: Some ACP providers (e.g., Devin CLI) require all three params
   * (sessionId, cwd, mcpServers) to be present in session/load or
   * unstable_resumeSession — even when mcpServers is an empty array — and
   * return "Invalid params" if any are omitted. Never drop cwd or mcpServers
   * from these calls regardless of capabilities.
   */
  async initializeResumedSession(): Promise<void> {
    try {
      const handle = this.initialHandle;
      if (!handle) {
        throw new Error("Resume requested without persistence handle");
      }

      const spawned = await this.spawnProcess();
      this.child = spawned.child;
      this.connection = spawned.connection;
      this.agentCapabilities = spawned.initialize.agentCapabilities ?? null;
      this.sessionId = handle.sessionId;
      this.bootstrapThreadEventPending = true;

      const sessionCapabilities = this.agentCapabilities?.sessionCapabilities;
      if (this.agentCapabilities?.loadSession) {
        this.replayingHistory = true;
        const response = await this.runACPRequest(() =>
          this.connection!.loadSession({
            sessionId: handle.sessionId,
            cwd: this.config.cwd,
            mcpServers: this.acpMcpServers(),
            ...this.sessionExtensionRequest(),
          }),
        );
        this.deliverTranslatedEvents(this.flushPendingUserMessage());
        this.replayingHistory = false;
        this.roleFingerprint ??= this.replayedRoleFingerprint;
        this.historyPending = this.persistedHistory.length > 0;
        this.applySessionExtensions(response);
        this.applySessionState(response);
      } else if (sessionCapabilities?.resume) {
        const response = await this.runACPRequest(() =>
          this.connection!.unstable_resumeSession({
            sessionId: handle.sessionId,
            cwd: this.config.cwd,
            mcpServers: this.acpMcpServers(),
            ...this.sessionExtensionRequest(),
          }),
        );
        this.applySessionExtensions(response);
        this.applySessionState(response);
      } else {
        throw new Error(`${this.provider} does not support ACP session resume`);
      }

      await this.applyConfiguredOverrides();

      if (this.resumePurpose === "history") {
        await this.releaseHistoryRuntime();
      }
    } catch (error) {
      await this.closeAfterInitializationFailure(error);
    }
  }

  // History resumes exist to replay persisted events into the canonical
  // timeline; the provider process is released once replay finishes so
  // archived agents hold no resident runtime. Interactive work goes through
  // reloadAgentSession, which spawns a fresh process.
  private async releaseHistoryRuntime(): Promise<void> {
    const child = this.child;
    if (child) {
      const result = await this.terminateProcess(child, {
        gracefulTimeoutMs: 2_000,
        forceTimeoutMs: 2_000,
      });
      if (result === "kill-timeout") {
        // Keep the child registered so close() can retry the shutdown.
        this.logger.warn("ACP history resume could not release the provider process");
        return;
      }
    }
    this.historyRuntimeReleased = true;
    this.connection = null;
    this.child = null;
    this.settleCommandsReady();
  }

  private async closeAfterInitializationFailure(error: unknown): Promise<never> {
    try {
      await this.close();
    } catch (closeError) {
      this.logger.warn(
        { err: closeError, initializationError: error },
        "Failed to close ACP process after session initialization failure",
      );
    }
    throw error;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    const result = await runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.sessionId ?? "",
      reduceFinalText: appendOrReplaceGrowingAssistantMessage,
    });

    if (!this.sessionId) {
      throw new Error("ACP session did not expose a session id");
    }

    return result;
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    const target = this.promptConnection();
    const { connection, sessionId } = target;
    const onTaskPromptAccepted = options?.onTaskPromptAccepted;
    if (onTaskPromptAccepted && !this.capabilities.supportsTaskPromptConfirmation) {
      throw new AgentTurnStartRejectedError("ACP session did not negotiate task prompt receipts");
    }
    this.assertTurnAdmission(options);
    if (options?.beforeProviderDispatch) {
      await options.beforeProviderDispatch();
      this.promptConnection(target);
      this.assertTurnAdmission(options);
    }

    this.deliverTranslatedEvents(this.flushPendingUserMessage());
    const turnId = randomUUID();
    const messageId = options?.clientMessageId ?? randomUUID();
    const providerPrompt = toACPContentBlocks(prompt);
    const rolePrefix = this.firstPromptRolePrefix(
      messageId,
      providerPrompt,
      !!onTaskPromptAccepted,
    );
    if (rolePrefix) providerPrompt.unshift(rolePrefix.block);
    if (!onTaskPromptAccepted) options?.assertProviderDispatchAllowed?.();
    this.activeForegroundTurnId = turnId;
    this.fallbackAssistantMessageId = null;
    // The provider may echo the synthetic block in pieces, including for image-only turns.
    this.submittedUserMessageTurnId = onTaskPromptAccepted ? turnId : null;
    this.roleEchoTurnId = rolePrefix ? turnId : null;
    this.pendingRolePrompt = rolePrefix?.record ?? null;
    const publishTurn = () => {
      if (!this.pendingRolePrompt) this.emitBootstrapThreadEvent();
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.emitSubmittedUserMessage(prompt, messageId, turnId, options?.clientMessageId);
    };
    const child = this.child;
    const failOnDisconnect = () => void this.failDisconnectedTurn(turnId, child);
    let confirmed: Promise<{ turnId: string }> | undefined;
    if (onTaskPromptAccepted) {
      confirmed = new Promise((resolve, reject) => {
        this.taskPromptConfirmation = {
          turnId,
          sessionId,
          assertAllowed: options?.assertProviderDispatchAllowed,
          timeout: setTimeout(() => this.expireTaskPrompt(turnId), ACP_TASK_RECEIPT_TIMEOUT_MS),
          accept: () => {
            if (rolePrefix) this.roleFingerprint = rolePrefix.record.fingerprint;
            try {
              onTaskPromptAccepted(turnId);
            } catch (err) {
              this.logger.error({ err, turnId }, "ACP task prompt receipt callback failed");
            }
            publishTurn();
            resolve({ turnId });
          },
          reject: (error) => {
            connection.signal.removeEventListener("abort", failOnDisconnect);
            reject(error);
          },
        };
      });
    } else {
      publishTurn();
    }
    connection.signal.addEventListener("abort", failOnDisconnect, { once: true });
    void this.dispatchPrompt(
      connection,
      {
        sessionId,
        messageId,
        prompt: providerPrompt,
        ...(confirmed ? { _meta: { [ACP_PASEO_META]: { correlationId: turnId } } } : {}),
      },
      turnId,
      failOnDisconnect,
    );

    return confirmed ?? { turnId };
  }

  private promptConnection(expected?: { connection: ClientSideConnection; sessionId: string }): {
    connection: ClientSideConnection;
    sessionId: string;
  } {
    if (
      expected &&
      (this.closed ||
        this.connection !== expected.connection ||
        this.sessionId !== expected.sessionId)
    ) {
      throw new AgentTurnStartCanceledError();
    }
    if (this.closed) throw new Error(`${this.provider} session is closed`);
    const { connection, sessionId } = this;
    if (!connection || !sessionId) throw new Error(`${this.provider} session is not initialized`);
    if (connection.signal.aborted) throw new Error(describeACPDisconnect(this.child));
    return { connection, sessionId };
  }

  private assertTurnAdmission(options?: AgentRunOptions): void {
    if (options?.idleOnly && (this.activeForegroundTurnId || this.pendingPermissions.size)) {
      throw new IdleAgentMessageAdmissionError();
    }
    if (this.activeForegroundTurnId) throw new Error("A foreground turn is already active");
  }

  private async dispatchPrompt(
    connection: ClientSideConnection,
    prompt: PromptRequest,
    turnId: string,
    failOnDisconnect: () => void,
  ): Promise<void> {
    try {
      const response = await connection.prompt(prompt);
      if (this.activeForegroundTurnId !== turnId) return;
      if (
        this.rejectUnknownTaskPrompt(turnId, new Error("ACP prompt ended without a task receipt"))
      )
        return;
      this.handlePromptResponse(response, turnId);
    } catch (error) {
      if (this.activeForegroundTurnId !== turnId) return;
      if (this.rejectUnknownTaskPrompt(turnId, toACPRequestError(error))) return;
      const summary = summarizeACPRequestError(error);
      this.finishTurn({
        type: "turn_failed",
        provider: this.provider,
        error: summary.message,
        code: summary.code,
        diagnostic: this.collectDiagnostic(summary.diagnostic ?? summary.message),
        turnId,
      });
    } finally {
      connection.signal.removeEventListener("abort", failOnDisconnect);
    }
  }

  // The SDK aborts the connection without rejecting the pending prompt, and before the child's
  // exit event, so wait for the exit status before failing the turn.
  private async failDisconnectedTurn(turnId: string, child: ChildProcess | null): Promise<void> {
    await setImmediate();
    if (child && child.exitCode === null && child.signalCode === null) {
      await once(child, "exit", {
        signal: AbortSignal.timeout(ACP_DISCONNECT_EXIT_GRACE_MS),
      }).catch(() => undefined);
    }
    if (this.closed || this.activeForegroundTurnId !== turnId) {
      return;
    }
    const error = describeACPDisconnect(child);
    if (this.rejectUnknownTaskPrompt(turnId, new Error(error), true)) return;
    this.synthesizeCanceledToolCalls();
    this.finishTurn({
      type: "turn_failed",
      provider: this.provider,
      error,
      diagnostic: this.collectDiagnostic(error),
      turnId,
    });
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    if (this.sessionId) {
      callback({
        type: "thread_started",
        provider: this.provider,
        sessionId: this.sessionId,
      });
    }
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    if (!this.historyPending || this.persistedHistory.length === 0) {
      return;
    }
    const history = [...this.persistedHistory];
    this.persistedHistory.length = 0;
    this.historyPending = false;
    for (const item of history) {
      yield { type: "timeline", provider: this.provider, item };
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    return this.runtimeInfo();
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [...this.availableModes];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentMode;
  }

  get controls(): AgentOptionControl[] {
    return [
      ACP_AUTO_ACCEPT_CONTROL,
      ...deriveControlsFromACP(this.configOptions, this.configFeatureOptions),
    ];
  }

  private settleCommandsReady(): void {
    this.commandsReadySettled = true;
  }

  /**
   * Providers publish their command inventory incrementally. MiniMax sends its
   * built-in commands twice, then a third batch about 350ms later that merges in
   * every discovered skill. Returning after the first batch loses the skills.
   *
   * Wait for the inventory to go quiet rather than for the first batch. The
   * quiet window must exceed the gap between a provider's own batches; 600ms
   * covers MiniMax with margin. `initialCommandsWaitTimeoutMs` still bounds the
   * whole wait for providers that publish once or never publish at all.
   */
  private async waitForCommandsToSettle(): Promise<void> {
    const deadline = Date.now() + this.initialCommandsWaitTimeoutMs;
    while (!this.commandsReadySettled && !this.closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const quietFor = this.commandsUpdatedAt === null ? 0 : Date.now() - this.commandsUpdatedAt;
      if (quietFor >= COMMAND_INVENTORY_QUIET_MS) return;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(remaining, COMMAND_INVENTORY_POLL_MS)),
      );
    }
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.commandsReadySettled || this.closed || !this.waitForInitialCommands) {
      return this.cachedCommands;
    }

    await this.waitForCommandsToSettle();
    this.settleCommandsReady();
    return this.cachedCommands;
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    const selection = this.resolveModeSelection(modeId);
    await this.setModeWithSelection({ modeId, selection });
  }

  // Mode/model selection updates stay after ACP RPC success; this intentionally diverges from Zed's optimistic rollback path (acp.rs:3080-3104).
  private async setModeWithSelection({
    modeId,
    selection,
  }: {
    modeId: string;
    selection: ACPModeSelection;
  }): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    const context = this.createProviderModeWriterContext(modeId, selection);
    const providerModeWriter = this.providerModeWriter;
    const providerResult = providerModeWriter
      ? await this.runACPRequest(() => providerModeWriter(context))
      : { handled: false };
    if (providerResult.handled) {
      this.currentMode = providerResult.currentModeId ?? modeId;
      if (providerResult.configOptions) {
        this.configOptions = this.transformConfigOptions(providerResult.configOptions);
      }
      this.availableModes = this.modesFromConfig().modes;
      this.pushEvent({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
      return;
    }

    if (selection.hasAvailableModes) {
      if (!selection.availableMode) {
        this.warnInvalidSelection(
          modeId,
          `is not valid ${this.provider} mode. Available options: ${this.availableModes
            .map((mode) => mode.id)
            .join(", ")}`,
        );
        return;
      }
    } else {
      const modeOption = selection.configOption;
      if (!modeOption) {
        throw new Error(`${this.provider} does not expose ACP mode switching`);
      }
      if (!selection.configChoice) {
        this.warnInvalidSelection(
          modeId,
          `is not valid ${this.provider} mode config option. Available options: ${flattenSelectOptions(
            modeOption.options,
          )
            .map((option) => option.value)
            .join(", ")}`,
        );
        return;
      }
    }

    const beforeModeWriter = this.beforeModeWriter;
    if (beforeModeWriter) {
      const beforeResult = await this.runACPRequest(() => beforeModeWriter(context));
      if (beforeResult?.configOptions) {
        this.configOptions = this.transformConfigOptions(beforeResult.configOptions);
      }
    }

    if (selection.hasAvailableModes) {
      const { connection, sessionId } = this;
      await this.runACPRequest(() => connection.setSessionMode({ sessionId, modeId }));
      this.currentMode = modeId;
      this.pushEvent({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
      return;
    }

    const modeOption = selection.configOption;
    if (!modeOption) {
      throw new Error(`${this.provider} does not expose ACP mode switching`);
    }

    const { connection, sessionId } = this;
    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.setSessionConfigOption({
        sessionId,
        configId: modeOption.id,
        value: modeId,
      }),
    );
    this.currentMode = this.applyConfigOptionResponse({
      response,
      configId: modeOption.id,
      category: "mode",
      requestedValue: modeId,
      label: "mode",
    });
    this.reportFeatureChanges(before);
    this.availableModes = this.modesFromConfig().modes;
    this.pushEvent({
      type: "mode_changed",
      provider: this.provider,
      currentModeId: this.currentMode,
      availableModes: [...this.availableModes],
    });
  }

  private createProviderModeWriterContext(
    requestedModeId: string,
    selection: ACPModeSelection,
  ): ACPProviderModeWriterContext {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    return {
      connection: this.connection,
      sessionId: this.sessionId,
      requestedModeId,
      currentModeId: this.currentMode,
      selection,
      configOptions: this.configOptions,
      logger: this.logger,
    };
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    if (!modelId) {
      this.currentModel = null;
      return { model: this.currentModel };
    }

    await this.setModelWithSelection({ modelId, selection: this.resolveModelSelection(modelId) });
    return { model: this.currentModel };
  }

  private resolveModelSelection(modelId: string): ACPModelSelection {
    const selection = resolveACPModelSelection({
      modelId,
      availableModels: this.availableModels,
      configOptions: this.configOptions,
    });
    if (selection.availableModel || !this.configuredModelIds.has(modelId)) {
      return selection;
    }
    // A model the user added in provider config is applied even when the agent does not advertise it.
    return { ...selection, availableModel: { modelId, name: modelId } };
  }

  private async setModelWithSelection({
    modelId,
    selection,
  }: {
    modelId: string;
    selection: ACPModelSelection;
  }): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    if (selection.hasAvailableModels && !selection.availableModel) {
      this.warnInvalidSelection(
        modelId,
        `is not a valid ${this.provider} model. Available options: ${this.availableModels
          ?.map((model) => model.modelId)
          .join(", ")}`,
      );
      return;
    }

    if (
      selection.availableModel &&
      typeof this.connection.unstable_setSessionModel === "function"
    ) {
      try {
        await this.connection.unstable_setSessionModel({
          sessionId: this.sessionId,
          modelId,
        });
        this.currentModel = modelId;
        this.pushEvent({
          type: "model_changed",
          provider: this.provider,
          runtimeInfo: this.runtimeInfo(),
        });
        return;
      } catch {
        // Fall through to config option path.
      }
    }

    const modelOption = selection.configOption;
    if (!modelOption) {
      throw new Error(this.modelSelectionUnavailableMessage());
    }
    if (!selection.configChoice) {
      this.warnInvalidSelection(
        modelId,
        `is not a valid ${this.provider} model config option. Available options: ${flattenSelectOptions(
          modelOption.options,
        )
          .map((option) => option.value)
          .join(", ")}`,
      );
      return;
    }

    const { connection, sessionId } = this;
    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.setSessionConfigOption({
        sessionId,
        configId: modelOption.id,
        value: modelId,
      }),
    );
    this.currentModel = this.applyConfigOptionResponse({
      response,
      configId: modelOption.id,
      category: "model",
      requestedValue: modelId,
      label: "model",
    });
    this.reportFeatureChanges(before);
    this.pushEvent({
      type: "model_changed",
      provider: this.provider,
      runtimeInfo: this.runtimeInfo(),
    });
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    if (!thinkingOptionId) {
      this.thinkingOptionId = null;
      return;
    }

    const thinkingOptionWriter = this.thinkingOptionWriter;
    if (thinkingOptionWriter) {
      const { connection, sessionId } = this;
      await this.runACPRequest(() => thinkingOptionWriter(connection, sessionId, thinkingOptionId));
      this.thinkingOptionId = thinkingOptionId;
      this.pushEvent({
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: this.thinkingOptionId,
      });
      return;
    }

    const option = findSelectConfigOption({
      configOptions: this.configOptions,
      category: "thought_level",
    });
    if (!option) {
      throw new Error(`${this.provider} does not expose ACP thought-level selection`);
    }
    const { connection, sessionId } = this;
    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.setSessionConfigOption({
        sessionId,
        configId: option.id,
        value: thinkingOptionId,
      }),
    );
    this.thinkingOptionId = this.applyConfigOptionResponse({
      response,
      configId: option.id,
      category: "thought_level",
      requestedValue: thinkingOptionId,
      label: "thought-level",
    });
    this.reportFeatureChanges(before);
    this.pushEvent({
      type: "thinking_option_changed",
      provider: this.provider,
      thinkingOptionId: this.thinkingOptionId,
    });
  }

  /**
   * Applies only the options the patch sets; returns the selects that ended up different.
   * Provider notifications that arrive meanwhile are part of that result. When a write is
   * rejected, what the provider moved is reported as an event, since nothing is stored.
   * The agent manager sends one apply at a time per session.
   */
  async applyOptions(options: ProviderOptions): Promise<Record<string, unknown>> {
    assertChangesAreLive({
      provider: this.config.provider,
      patch: options,
      current: this.config.providerOptions,
      live: [ACP_AUTO_ACCEPT_FEATURE_ID, ...this.configFeatureOptions.map(({ id }) => id)],
    });
    ACPProviderOptionsSchema.parse(
      applyProviderOptionsPatch({ options: this.config.providerOptions, patch: options }),
    );
    const before = this.featureValues();
    const requested: Record<string, unknown> = {};
    try {
      await this.inOptionsTransaction(async () => {
        for (const [id, value] of Object.entries(options)) {
          const featureOption = this.configFeatureOptions.find((candidate) => candidate.id === id);
          if (!featureOption) continue;
          // A removal asks for the select's empty choice; a provider without one rejects it. The
          // choice it lands on is reported against the `null` that was asked, so the options
          // hold the value the session runs with.
          requested[id] = value;
          const option = findSelectConfigFeatureOption(this.configOptions, featureOption);
          if (!option || (value ?? "") !== option.currentValue) {
            await this.setConfigFeature(id, value);
          }
        }
      });
    } catch (error) {
      this.reportFeatureChanges(before);
      throw error;
    }
    // Auto Accept is Paseo's own setting, so it changes only once every write has been accepted.
    if (ACP_AUTO_ACCEPT_FEATURE_ID in options) {
      this.config.providerOptions = {
        ...this.config.providerOptions,
        [ACP_AUTO_ACCEPT_FEATURE_ID]: options[ACP_AUTO_ACCEPT_FEATURE_ID] === true,
      };
    }
    return this.featureDifferences({ ...before, ...requested });
  }

  private async inOptionsTransaction<T>(run: () => Promise<T>): Promise<T> {
    this.optionsTransactionDepth += 1;
    try {
      return await run();
    } finally {
      this.optionsTransactionDepth -= 1;
    }
  }

  /** The selects as the provider reports them now. */
  private featureValues(): Record<string, string> {
    return featureValuesFromACP(this.configOptions, this.configFeatureOptions);
  }

  /** The selects whose value is not what `expected` says, including ones it does not name. */
  private featureDifferences(expected: Record<string, unknown>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.featureValues()).filter(([id, value]) => expected[id] !== value),
    );
  }

  /** Reports the selects the provider moved on its own, compared with their values `before`. */
  private reportFeatureChanges(before: Record<string, string>): void {
    if (this.optionsTransactionDepth > 0) return;
    const patch = this.featureDifferences(before);
    if (Object.keys(patch).length > 0) {
      this.pushEvent({ type: "options_changed", provider: this.provider, patch });
    }
  }

  private async setConfigFeature(featureId: string, value: unknown): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    if (featureId === ACP_AUTO_ACCEPT_FEATURE_ID) {
      this.config.providerOptions = {
        ...this.config.providerOptions,
        [ACP_AUTO_ACCEPT_FEATURE_ID]: value === true,
      };
      return;
    }

    const featureOption = this.configFeatureOptions.find((option) => option.id === featureId);
    if (!featureOption) {
      throw new Error(`Unknown ${this.provider} feature: ${featureId}`);
    }

    const option = findSelectConfigFeatureOption(this.configOptions, featureOption);
    if (!option) {
      throw new Error(this.featureUnavailableMessage(featureId));
    }

    const requestedValue = normalizeConfigFeatureValue(value);
    const choice = findSelectConfigChoice({ option, value: requestedValue });
    if (!choice) {
      throw new Error(
        `${this.provider} feature '${featureId}' does not include option '${requestedValue}'`,
      );
    }

    const { connection, sessionId } = this;
    const response = await this.runACPRequest(() =>
      connection.setSessionConfigOption({
        sessionId,
        configId: option.id,
        value: requestedValue,
      }),
    );
    this.applyConfigOptionResponse({
      response,
      configId: option.id,
      category: featureOption.category,
      requestedValue,
      label: featureOption.label,
    });
  }

  private applyConfigOptionResponse({
    response,
    configId,
    category,
    requestedValue,
    label,
  }: {
    response: { configOptions: SessionConfigOption[] };
    configId: string;
    category?: string;
    requestedValue: string;
    label: string;
  }): string {
    this.configOptions = this.transformConfigOptions(response.configOptions);
    const responseOption =
      category === undefined
        ? findSelectConfigOptionById({ configOptions: this.configOptions, id: configId })
        : findSelectConfigOption({
            configOptions: this.configOptions,
            category,
            id: configId,
          });
    if (responseOption?.currentValue != null) {
      return responseOption.currentValue;
    }
    this.logger.warn(
      { configId, value: requestedValue },
      `ACP setSessionConfigOption response did not include the requested ${label} option currentValue; using requested value`,
    );
    return requestedValue;
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return Array.from(this.pendingPermissions.values(), (entry) => entry.request);
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    const selectedOption = selectPermissionOption(pending.options, response);
    if (response.selectedActionId !== undefined && !selectedOption) {
      throw new Error(
        `ACP permission action '${response.selectedActionId}' does not exist or does not match '${response.behavior}' behavior`,
      );
    }

    this.pendingPermissions.delete(requestId);
    pending.resolve(
      selectedOption
        ? {
            outcome: {
              outcome: "selected",
              optionId: selectedOption.optionId,
            },
          }
        : { outcome: { outcome: "cancelled" } },
    );

    this.pushEvent({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
      turnId: pending.turnId ?? undefined,
    });

    if (response.behavior === "deny" && response.interrupt && this.connection && this.sessionId) {
      await this.connection.cancel({ sessionId: this.sessionId });
    }
  }

  describePersistence(): AgentPersistenceHandle | null {
    if (!this.sessionId) {
      return null;
    }
    const {
      providerOptions: _providerOptions,
      daemonAppendSystemPrompt: _daemonAppendSystemPrompt,
      ...persistedConfig
    } = this.config;
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      nativeHandle: this.sessionId,
      metadata: {
        ...persistedConfig,
        title: this.currentTitle,
        ...(this.roleFingerprint ? { acpRoleFingerprint: this.roleFingerprint } : {}),
        ...(this.rolePrefixes.length ? { acpRolePrefixes: this.rolePrefixes } : {}),
      },
    };
  }

  async interrupt(): Promise<void> {
    if (!this.connection || !this.sessionId) {
      return;
    }

    this.cancelPendingPermissions();

    const confirmation = this.taskPromptConfirmation;
    if (confirmation) {
      if (confirmation.requestId === undefined) {
        this.rejectTaskPrompt(confirmation.turnId, new AgentTurnStartCanceledError());
      } else {
        this.rejectUnknownTaskPrompt(
          confirmation.turnId,
          new Error("ACP task stopped before receiving a task prompt receipt"),
          true,
        );
        await this.closing;
      }
      return;
    }
    if (this.activeForegroundTurnId) {
      await this.connection.cancel({ sessionId: this.sessionId });
    }
  }

  async canStopRuntime(): Promise<boolean> {
    return (
      this.activeForegroundTurnId === null &&
      this.pendingPermissions.size === 0 &&
      this.pendingUserMessage === null &&
      !Array.from(this.terminalEntries.values()).some((terminal) => terminal.running)
    );
  }

  async close(): Promise<void> {
    await (this.closing ??= this.closeRuntime());
  }

  private async closeRuntime(cancelPrompt = this.activeForegroundTurnId !== null): Promise<void> {
    this.closed = true;
    const confirmation = this.taskPromptConfirmation;
    if (confirmation) {
      if (confirmation.requestId === undefined) {
        this.rejectTaskPrompt(confirmation.turnId, new AgentTurnStartCanceledError());
      } else {
        this.rejectUnknownTaskPrompt(
          confirmation.turnId,
          new Error("ACP session closed before receiving a task prompt receipt"),
        );
      }
    }

    this.deliverTranslatedEvents(this.flushPendingUserMessage());
    this.settleCommandsReady();

    this.cancelPendingPermissions();

    if (this.connection && this.sessionId) {
      try {
        if (cancelPrompt) {
          await withTimeout(
            this.connection.cancel({ sessionId: this.sessionId }),
            ACP_CLOSE_REQUEST_TIMEOUT_MS,
            `ACP cancel timed out after ${ACP_CLOSE_REQUEST_TIMEOUT_MS}ms`,
          );
        }
      } catch {}

      try {
        if (this.agentCapabilities?.sessionCapabilities?.close) {
          await withTimeout(
            this.connection.unstable_closeSession({ sessionId: this.sessionId }),
            ACP_CLOSE_REQUEST_TIMEOUT_MS,
            `ACP closeSession timed out after ${ACP_CLOSE_REQUEST_TIMEOUT_MS}ms`,
          );
        }
      } catch (error) {
        this.logger.debug({ err: error }, "ACP closeSession failed during shutdown");
      }
    }

    const terminalTerminations = Array.from(this.terminalEntries.values())
      .filter((terminal) => terminal.running)
      .map((terminal) =>
        this.terminateProcess(terminal.child, {
          gracefulTimeoutMs: 2_000,
          forceTimeoutMs: 2_000,
        }),
      );
    await Promise.all(terminalTerminations);
    this.terminalEntries.clear();

    if (this.child) {
      await this.terminateProcess(this.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }

    this.subscribers.clear();
    this.connection = null;
    this.child = null;
    this.activeForegroundTurnId = null;
  }

  async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (this.closed) return { outcome: { outcome: "cancelled" } };
    const canAutoAccept =
      isACPAutoAcceptEnabled(this.config) && !isACPChooserRequest(params.options);
    if (canAutoAccept) {
      const allowOption = selectPermissionOption(params.options, { behavior: "allow" });
      if (allowOption) {
        this.logger.info(
          { toolCallId: params.toolCall.toolCallId, optionId: allowOption.optionId },
          "Auto-accepting ACP permission request",
        );
        return {
          outcome: { outcome: "selected", optionId: allowOption.optionId },
        };
      }
    }

    // Match Zed acp.rs:3189-3220 when Paseo is not handling the request locally.
    const requestId = randomUUID();
    let toolSnapshot =
      this.toolCalls.get(params.toolCall.toolCallId) ??
      mergeToolSnapshot(params.toolCall.toolCallId, params.toolCall);
    if (this.toolSnapshotTransformer) {
      toolSnapshot = this.toolSnapshotTransformer(toolSnapshot);
    }
    const request = mapPermissionRequest(this.provider, requestId, params, toolSnapshot);

    const promise = new Promise<RequestPermissionResponse>((resolve, reject) => {
      this.pendingPermissions.set(requestId, {
        request,
        options: params.options,
        resolve,
        reject,
        turnId: this.activeForegroundTurnId,
        toolCallId: params.toolCall.toolCallId,
      });
    });

    this.pushEvent({
      type: "permission_requested",
      provider: this.provider,
      request,
      turnId: this.activeForegroundTurnId ?? undefined,
    });
    return promise;
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    if (this.closed) return;
    this.logger.trace(
      redactProviderTraceFields({
        agentId: this.agentId,
        provider: this.provider,
        sessionId: params.sessionId,
        rawEvent: params,
      }),
      "provider.acp.raw_event",
    );
    if (!this.sessionId) {
      this.earlySessionUpdates.push(params);
      return;
    }
    if (params.sessionId !== this.sessionId) {
      return;
    }

    const events = this.translateSessionUpdate(params.update);
    this.logger.trace(
      redactProviderTraceFields({
        agentId: this.agentId,
        provider: this.provider,
        sessionId: this.sessionId,
        turnId: this.activeForegroundTurnId ?? undefined,
        rawEvent: params,
        events,
      }),
      "provider.acp.parsed_event",
    );
    this.deliverTranslatedEvents(events);
  }

  private deliverTranslatedEvents(events: AgentStreamEvent[]): void {
    if (this.replayingHistory) {
      for (const event of events) {
        if (event.type === "timeline") {
          this.persistedHistory.push(event.item);
        }
      }
      return;
    }

    for (const event of events) {
      this.pushEvent(event);
    }
  }

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
        method,
        rawEvent: params,
      },
      "provider.acp.extension_notification",
    );

    const parsedCommands = this.extensionCommandsParser?.(method, params);
    if (parsedCommands) {
      this.applyResolvedCommands(parsedCommands, {
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
      });
    }
  }

  // Cache an asynchronously-delivered slash-command batch from a provider that
  // supplies an extensionCommandsParser (e.g. a vendor extension notification).
  // An empty batch is the provider saying it has no commands, so it settles the
  // waiter immediately instead of letting it wait out the quiet window. An
  // optional sessionId scopes the batch to this session; notifications
  // addressed to a different session are ignored.
  private applyResolvedCommands(
    commands: AgentSlashCommand[],
    options?: { sessionId?: string },
  ): void {
    if (
      options?.sessionId !== undefined &&
      this.sessionId !== null &&
      options.sessionId !== this.sessionId
    ) {
      return;
    }

    if (commands.length > 0) {
      this.commandsUpdatedAt = Date.now();
      this.cachedCommands = commands;
      // A non-empty batch may be followed by more. Let the quiet window decide
      // when the inventory is complete rather than settling here; an empty
      // batch is the provider saying it has nothing, which must still unblock
      // the waiter immediately.
      return;
    }
    this.settleCommandsReady();
  }

  async readTextFile(params: ReadTextFileRequest): Promise<{ content: string }> {
    const raw = await fs.readFile(params.path, "utf8");
    if (!params.line && !params.limit) {
      return { content: raw };
    }
    const lines = raw.split(/\r?\n/);
    const start = Math.max((params.line ?? 1) - 1, 0);
    const end = params.limit ? start + params.limit : undefined;
    return { content: lines.slice(start, end).join("\n") };
  }

  async writeTextFile(params: WriteTextFileRequest): Promise<Record<string, never>> {
    await fs.mkdir(path.dirname(params.path), { recursive: true });
    await fs.writeFile(params.path, params.content, "utf8");
    return {};
  }

  async createTerminal(params: CreateTerminalRequest): Promise<{ terminalId: string }> {
    const terminalId = randomUUID();
    const env = Object.fromEntries(
      (params.env ?? []).map((entry: EnvVariable) => [entry.name, entry.value]),
    );
    const terminalCommand = resolveTerminalCommand(params.command, params.args);
    // The terminal is a sibling of the agent process, not a child, so it inherits
    // nothing from it. Carry the agent's launch environment the way spawnProcess
    // does, keeping the requested terminal environment on top.
    const commandEnvOverlays =
      terminalCommand.shell === false
        ? [this.launchEnv, env, createStringCommandShellEnvOverlay()]
        : [this.launchEnv, env];
    const child = spawnProcess(terminalCommand.command, terminalCommand.args, {
      cwd: params.cwd ?? this.config.cwd,
      ...createProviderEnvSpec({
        runtimeSettings: this.runtimeSettings,
        overlays: commandEnvOverlays,
      }),
      shell: terminalCommand.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let resolveExit!: (exit: TerminalExit) => void;
    let rejectExit!: (error: Error) => void;
    const waitForExit = new Promise<TerminalExit>((resolve, reject) => {
      resolveExit = resolve;
      rejectExit = reject;
    });
    waitForExit.catch(() => undefined);

    const entry: TerminalEntry = {
      running: true,
      id: terminalId,
      child,
      output: "",
      truncated: false,
      outputByteLimit: params.outputByteLimit ?? null,
      exit: null,
      waitForExit,
      resolveExit,
      rejectExit,
    };

    child.stdout!.on("data", (chunk: Buffer | string) =>
      appendTerminalOutput(entry, chunk.toString()),
    );
    child.stderr!.on("data", (chunk: Buffer | string) =>
      appendTerminalOutput(entry, chunk.toString()),
    );
    child.once("error", (error) => {
      const spawnError = error instanceof Error ? error : new Error(String(error));
      appendTerminalOutput(entry, `${spawnError.message}\n`);
      // A failed spawn has no exit event. Other process errors do not prove exit.
      if (child.pid === undefined) entry.running = false;
      rejectExit(spawnError);
    });
    child.once("exit", (code, signal) => {
      const exit = { exitCode: code, signal };
      entry.running = false;
      entry.exit = exit;
      resolveExit(exit);
    });

    this.terminalEntries.set(terminalId, entry);
    return { terminalId };
  }

  async terminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const entry = this.getTerminalEntry(params.terminalId);
    return {
      output: entry.output,
      truncated: entry.truncated,
      exitStatus: entry.exit ?? undefined,
    };
  }

  async waitForTerminalExit(params: WaitForTerminalExitRequest): Promise<TerminalExit> {
    const entry = this.getTerminalEntry(params.terminalId);
    return entry.waitForExit;
  }

  async releaseTerminal(params: { sessionId: string; terminalId: string }): Promise<void> {
    const entry = this.getTerminalEntry(params.terminalId);
    if (entry.running) {
      await this.terminateProcess(entry.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }
    this.terminalEntries.delete(params.terminalId);
  }

  async killTerminal(params: KillTerminalRequest): Promise<Record<string, never>> {
    const entry = this.getTerminalEntry(params.terminalId);
    if (entry.running) {
      await this.terminateProcess(entry.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }
    return {};
  }

  // Loading an archived agent's history runs nothing in its working directory, which
  // may have been removed with its worktree. session/load still names the original
  // directory; only the process starts from the home directory.
  private resolveProcessCwd(): Promise<string> {
    return resolveResumeProcessCwd(this.config.cwd, this.resumePurpose);
  }

  private async spawnProcess(): Promise<SpawnedACPProcess> {
    const spawn = await prepareAcpSpawn(this.provider, {
      defaultCommand: this.defaultCommand,
      cwd: await this.resolveProcessCwd(),
      runtimeSettings: this.runtimeSettings,
      launchEnv: this.launchEnv,
      fileLaunchPolicy: this.fileLaunchPolicy,
    });
    const child = spawn();

    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(chunk.toString());
    });
    const processError = rejectOnProcessFailure(child, stderrChunks);
    child.once("exit", (code, signal) => {
      if (this.closed || this.historyRuntimeReleased) {
        return;
      }
      // Drain stdout before deciding if a departing provider confirmed the task.
      if (this.activeForegroundTurnId && !this.taskPromptConfirmation) {
        this.synthesizeCanceledToolCalls();
        this.finishTurn({
          type: "turn_failed",
          provider: this.provider,
          error: `ACP agent exited unexpectedly (${code ?? "null"}${signal ? `, ${signal}` : ""})`,
          diagnostic: stderrChunks.join("").trim() || undefined,
          turnId: this.activeForegroundTurnId,
        });
      }
    });

    const stream = createLoggedNdJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
      {
        logger: this.logger,
        provider: this.provider,
        allowWrite: (message) => this.allowPromptWrite(message),
        onRead: (message) => this.observeTaskPromptFrame(message),
      },
    );
    const connection = new ClientSideConnection(() => this, stream);
    // Take ownership before initialize so the outer initialization guard can
    // close the process even when the ACP handshake itself rejects.
    this.child = child;
    this.connection = connection;
    const initialize = await this.runACPRequest(() =>
      Promise.race([
        connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: buildACPClientCapabilities(
            {
              ...this.clientCapabilities?._meta,
              ...this.clientCapabilityMeta,
              [ACP_PASEO_META]: { roleInstructions: true, taskPromptReceipt: true },
            },
            this.clientCapabilities,
          ),
          clientInfo: { name: "Paseo", version: "dev" },
        }),
        processError,
      ]),
    );

    return { child, connection, initialize };
  }

  private sessionExtensionRequest(): { _meta?: Record<string, unknown> } {
    if (this.resumePurpose === "history") return {};
    const supported = paseoExtension(this.agentCapabilities?._meta);
    const instructions = this.roleInstructions();
    const canSetRole = supported?.roleInstructions === true && !!instructions;
    const canConfirmTask = supported?.taskPromptReceipt === true;
    if (!canSetRole && !canConfirmTask) return {};
    return {
      _meta: {
        [ACP_PASEO_META]: {
          ...(canSetRole ? { roleInstructions: instructions } : {}),
          ...(canConfirmTask ? { taskPromptReceipt: true } : {}),
        },
      },
    };
  }

  private applySessionExtensions(response: SessionStateResponse): void {
    const requested = paseoExtension(this.sessionExtensionRequest()._meta);
    const accepted = paseoExtension(response._meta);
    this.nativeRoleInstructions =
      !!requested?.roleInstructions && accepted?.roleInstructions === true;
    if (this.nativeRoleInstructions) this.roleFingerprint = this.configuredRoleFingerprint();
    if (requested?.taskPromptReceipt === true && accepted?.taskPromptReceipt === true) {
      this.capabilities.supportsTaskPromptConfirmation = true;
      this.capabilities.defersConfirmedPromptHandoff = true;
    }
  }

  private roleInstructions() {
    const { systemPrompt, daemonAppendSystemPrompt } = this.config;
    if (!systemPrompt?.trim() && !daemonAppendSystemPrompt?.trim()) return undefined;
    return {
      ...(systemPrompt?.trim() ? { systemPrompt } : {}),
      ...(daemonAppendSystemPrompt?.trim() ? { daemonAppendSystemPrompt } : {}),
    };
  }

  private configuredRoleFingerprint(): string | undefined {
    const instructions = this.roleInstructions();
    return instructions
      ? createHash("sha256").update(JSON.stringify(instructions)).digest("hex")
      : undefined;
  }

  private firstPromptRolePrefix(
    messageId: string,
    prompt: readonly ContentBlock[],
    requiresReceipt: boolean,
  ): { block: ContentBlock; record: ACPRolePrefixRecord } | undefined {
    if (this.nativeRoleInstructions || this.resumePurpose === "history") return undefined;
    const instructions = this.roleInstructions();
    const fingerprint = this.configuredRoleFingerprint();
    if (!instructions || !fingerprint || this.roleFingerprint === fingerprint) return undefined;
    const body =
      [instructions.systemPrompt, instructions.daemonAppendSystemPrompt]
        .filter(Boolean)
        .join("\n\n") + "\n\n";
    const record = {
      token: randomUUID(),
      messageId,
      length: body.length,
      fingerprint,
      ...(requiresReceipt ? { requiresReceipt: true as const } : {}),
      bodyDigest: acpTextDigest(body),
    };
    const promptText = prompt.map(contentBlockToText).join("");
    return {
      record: {
        ...record,
        promptText: { length: promptText.length, digest: acpTextDigest(promptText) },
      },
      block: {
        type: "text",
        text: acpRolePrefixHeader(record.token) + body,
        _meta: { [ACP_PASEO_META]: { rolePrefix: record } },
      },
    };
  }

  private rememberRolePrefix(record: ACPRolePrefixRecord): void {
    if (this.rolePrefixes.some(({ token }) => token === record.token)) return;
    this.rolePrefixes = [...this.rolePrefixes, record];
    if (this.sessionId) this.rememberRolePrefixes?.(this.sessionId, this.rolePrefixes);
  }

  private rememberAmbiguousRoleEcho(prompt: unknown): void {
    if (!Array.isArray(prompt) || !this.rolePrefixes.length) return;
    const text = prompt
      .map((block: unknown) => {
        if (!isRecord(block)) return "";
        if (block.type === "text" && typeof block.text === "string") return block.text;
        return block.type === "image" ? "[image]" : "";
      })
      .join("");
    let offset = text.indexOf(ACP_ROLE_PREFIX);
    if (offset === -1) return;
    const knownByToken = new Map(this.rolePrefixes.map((record) => [record.token, record]));
    let changed = false;
    while (offset !== -1) {
      const prefix = matchACPRolePrefix(text, offset, text.length, knownByToken, new Map());
      if (
        prefix?.record.promptText &&
        !prefix.record.promptText.ambiguous &&
        matchesACPRecordedPromptText(prefix, text, text.length)
      ) {
        knownByToken.set(prefix.record.token, {
          ...prefix.record,
          promptText: { ...prefix.record.promptText, ambiguous: true },
        });
        changed = true;
      }
      offset = text.indexOf(ACP_ROLE_PREFIX, offset + ACP_ROLE_PREFIX.length);
    }
    if (changed) {
      this.rolePrefixes = [...knownByToken.values()];
      if (this.sessionId) this.rememberRolePrefixes?.(this.sessionId, this.rolePrefixes);
    }
  }

  private allowPromptWrite(message: AnyMessage): boolean {
    if (!("method" in message) || message.method !== "session/prompt" || !("id" in message)) {
      return true;
    }
    const params = message.params;
    if (!isRecord(params)) return true;
    const correlationId = isRecord(params._meta)
      ? paseoExtension(params._meta)?.correlationId
      : undefined;
    if (typeof correlationId === "string") {
      const confirmation = this.taskPromptConfirmation;
      if (confirmation?.turnId !== correlationId || confirmation.sessionId !== params.sessionId) {
        return false;
      }
      try {
        if (this.closed || this.connection?.signal.aborted) throw new AgentTurnStartCanceledError();
        confirmation.assertAllowed?.();
      } catch (error) {
        this.rejectTaskPrompt(correlationId, error);
        return false;
      }
      confirmation.requestId = message.id;
    }
    const pendingRole = this.pendingRolePrompt;
    if (pendingRole && params.messageId === pendingRole.messageId) {
      this.pendingRolePrompt = null;
      if (!pendingRole.requiresReceipt) this.roleFingerprint = pendingRole.fingerprint;
      this.rememberRolePrefix(pendingRole);
      if (Array.isArray(params.prompt)) this.rememberAmbiguousRoleEcho(params.prompt.slice(1));
      queueMicrotask(() => this.emitBootstrapThreadEvent());
    } else {
      this.rememberAmbiguousRoleEcho(params.prompt);
    }
    return true;
  }

  // Inspect the frames in arrival order. The SDK settles a response promise
  // asynchronously, which would let a later notification appear to be early.
  private observeTaskPromptFrame(message: AnyMessage): boolean {
    const confirmation = this.taskPromptConfirmation;
    if (!("method" in message)) {
      if (
        confirmation?.requestId !== undefined &&
        message.id === confirmation.requestId &&
        ("result" in message || "error" in message)
      ) {
        confirmation.sawResponse = true;
      }
      return false;
    }
    if (message.method !== ACP_TASK_PROMPT_RECEIPT || "id" in message) return false;
    const params = message.params;
    if (
      !confirmation ||
      confirmation.requestId === undefined ||
      confirmation.sawResponse ||
      message.jsonrpc !== "2.0" ||
      !isRecord(params) ||
      params.sessionId !== confirmation.sessionId ||
      params.correlationId !== confirmation.turnId ||
      typeof params.accepted !== "boolean"
    ) {
      return true;
    }
    if (params.accepted) {
      this.takeTaskPromptConfirmation(confirmation.turnId)?.accept();
    } else {
      this.rejectTaskPrompt(
        confirmation.turnId,
        new AgentTurnStartRejectedError("ACP provider rejected the task prompt"),
      );
    }
    return true;
  }

  private rejectTaskPrompt(turnId: string, error: unknown): boolean {
    const confirmation = this.takeTaskPromptConfirmation(turnId);
    if (!confirmation) return false;
    this.activeForegroundTurnId = null;
    this.pendingRolePrompt = null;
    this.submittedUserMessageTurnId = null;
    this.roleEchoTurnId = null;
    this.cancelPendingPermissions((pending) => pending.turnId === turnId);
    confirmation.reject(error);
    return true;
  }

  private takeTaskPromptConfirmation(turnId: string): ACPTaskPromptConfirmation | undefined {
    const confirmation = this.taskPromptConfirmation;
    if (confirmation?.turnId !== turnId) return undefined;
    this.taskPromptConfirmation = null;
    clearTimeout(confirmation.timeout);
    return confirmation;
  }

  private expireTaskPrompt(turnId: string): void {
    const confirmation = this.taskPromptConfirmation;
    if (confirmation?.turnId !== turnId) return;
    if (confirmation.requestId === undefined) {
      this.rejectTaskPrompt(turnId, new AgentTurnStartCanceledError());
      return;
    }
    this.rejectUnknownTaskPrompt(turnId, new Error("ACP task prompt receipt timed out"), true);
  }

  private rejectUnknownTaskPrompt(turnId: string, cause: Error, closeRuntime = false): boolean {
    const capabilities = this.agentCapabilities;
    const canResume = capabilities?.loadSession || capabilities?.sessionCapabilities?.resume;
    const outcomeCause = closeRuntime
      ? new TaskPromptRuntimeRetiredError(canResume ? "resume" : "recreate", cause)
      : cause;
    if (
      !this.rejectTaskPrompt(turnId, new AgentRequestOutcomeUnknownError({ cause: outcomeCause }))
    )
      return false;
    if (closeRuntime) {
      this.closing ??= this.closeRuntime(true);
      void this.closing.catch((err) =>
        this.logger.warn({ err }, "ACP task runtime cleanup failed"),
      );
    }
    return true;
  }

  private async runACPRequest<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toACPRequestError(error);
    }
  }

  private acpMcpServers(): McpServer[] {
    return this.capabilities.supportsMcpServers ? normalizeMcpServers(this.config.mcpServers) : [];
  }

  private applySessionState(response: SessionStateResponse): void {
    const transformed = this.sessionResponseTransformer
      ? this.sessionResponseTransformer(response)
      : response;

    this.configOptions = this.transformConfigOptions(transformed.configOptions ?? []);
    this.sessionModeState = transformed.modes ?? null;

    const modeInfo = deriveModesFromACP(this.defaultModes, transformed.modes, this.configOptions);
    this.availableModes = modeInfo.modes;
    this.currentMode = modeInfo.currentModeId ?? this.currentMode;

    this.availableModels = transformed.models?.availableModels ?? null;
    this.currentModel =
      transformed.models?.currentModelId ?? deriveCurrentConfigValue(this.configOptions, "model");
    this.thinkingOptionId =
      deriveCurrentConfigValue(this.configOptions, "thought_level") ?? this.thinkingOptionId;
  }

  private transformConfigOptions(configOptions: SessionConfigOption[]): SessionConfigOption[] {
    return this.configOptionsTransformer
      ? this.configOptionsTransformer(configOptions)
      : configOptions;
  }

  private transformModeId(modeId: string): string | null {
    return this.modeIdTransformer ? this.modeIdTransformer(modeId) : modeId;
  }

  private applyConfiguredOverrides(): Promise<void> {
    return this.inOptionsTransaction(() => this.writeConfiguredOverrides());
  }

  private async writeConfiguredOverrides(): Promise<void> {
    const configuredModeId = this.config.modeId;
    if (configuredModeId && configuredModeId !== this.currentMode) {
      const selection = this.resolveModeSelection(configuredModeId);
      await this.setModeWithSelection({ modeId: configuredModeId, selection });
    }
    const configuredModelId = this.config.model;
    let switchedModel = false;
    if (configuredModelId && configuredModelId !== this.currentModel) {
      try {
        await this.setModelWithSelection({
          modelId: configuredModelId,
          selection: this.resolveModelSelection(configuredModelId),
        });
        switchedModel = true;
      } catch (error) {
        if (!this.isModelSelectionUnavailableError(error)) {
          throw error;
        }
        this.logger.warn(
          { value: configuredModelId },
          `${this.provider} does not expose ACP model selection; using provider default model`,
        );
      }
    }
    if (this.config.thinkingOptionId && this.config.thinkingOptionId !== this.thinkingOptionId) {
      await this.setThinkingOption(this.config.thinkingOptionId);
    }
    const configuredFeatureValues = this.config.providerOptions ?? {};
    for (const featureOption of this.configFeatureOptions) {
      if (!Object.prototype.hasOwnProperty.call(configuredFeatureValues, featureOption.id)) {
        continue;
      }
      try {
        await this.setConfigFeature(featureOption.id, configuredFeatureValues[featureOption.id]);
      } catch (error) {
        if (!this.isStaleFeatureValueError(error, featureOption.id, switchedModel)) {
          throw error;
        }
        this.logger.warn(
          { err: error, featureId: featureOption.id, model: this.currentModel },
          `${this.provider} cannot apply ACP feature '${featureOption.id}' to the current model; using the provider default`,
        );
      }
    }
    // The options are the state, so every select the session opened with is reported, including
    // ones nobody set (a native default is stored like any other value).
    this.openOptionsPatch = this.featureDifferences(configuredFeatureValues);
  }

  /**
   * A stored feature value is a preference carried over from whichever model the user
   * last configured, so the session it lands on may have no such option. Paseo's own
   * guard says so when the session's options are accurate. A model switch answers with
   * an empty response, leaving Paseo holding the previous model's options, and then the
   * provider is the one that rejects the write as invalid params. Outside those two
   * cases the write failed for a reason the user needs to see.
   */
  private isStaleFeatureValueError(
    error: unknown,
    featureId: string,
    switchedModel: boolean,
  ): boolean {
    if (this.isFeatureUnavailableError(error, featureId)) {
      return true;
    }
    return switchedModel && isACPInvalidParams(error);
  }

  private warnInvalidSelection(value: string, message: string): void {
    this.logger.warn({ value }, message);
  }

  private modelSelectionUnavailableMessage(): string {
    return `${this.provider} does not expose ACP model selection`;
  }

  private isModelSelectionUnavailableError(error: unknown): boolean {
    return error instanceof Error && error.message === this.modelSelectionUnavailableMessage();
  }

  private featureUnavailableMessage(featureId: string): string {
    return `${this.provider} does not expose ACP feature '${featureId}'`;
  }

  private isFeatureUnavailableError(error: unknown, featureId: string): boolean {
    return error instanceof Error && error.message === this.featureUnavailableMessage(featureId);
  }

  private translateSessionUpdate(update: SessionUpdate): AgentStreamEvent[] {
    if (update.sessionUpdate === "user_message_chunk") {
      return this.handleUserMessageChunk(update);
    }

    const pendingUserEvents = isACPConversationUpdate(update) ? this.flushPendingUserMessage() : [];
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const item = this.createMessageTimelineItem("assistant_message", update);
        return item ? [...pendingUserEvents, this.wrapTimeline(item)] : pendingUserEvents;
      }
      case "agent_thought_chunk": {
        this.fallbackAssistantMessageId = null;
        const item = this.createMessageTimelineItem("reasoning", update);
        return item ? [...pendingUserEvents, this.wrapTimeline(item)] : pendingUserEvents;
      }
      case "tool_call":
        this.fallbackAssistantMessageId = null;
        return [
          ...pendingUserEvents,
          ...this.handleToolCallUpdate(update.toolCallId, update, undefined),
        ];
      case "tool_call_update":
        return [
          ...pendingUserEvents,
          ...this.handleToolCallUpdate(
            update.toolCallId,
            update,
            this.toolCalls.get(update.toolCallId),
          ),
        ];
      case "plan":
        this.fallbackAssistantMessageId = null;
        return [...pendingUserEvents, this.wrapTimeline(mapPlanToTimeline(update))];
      case "current_mode_update":
        this.handleCurrentModeUpdate(update);
        return [
          ...pendingUserEvents,
          {
            type: "mode_changed",
            provider: this.provider,
            currentModeId: this.currentMode,
            availableModes: [...this.availableModes],
          },
        ];
      case "config_option_update":
        return [...pendingUserEvents, ...this.handleConfigOptionUpdate(update)];
      case "session_info_update":
        this.handleSessionInfoUpdate(update);
        return pendingUserEvents;
      case "usage_update":
        this.handleUsageUpdate(update);
        return pendingUserEvents;
      case "available_commands_update":
        this.commandsUpdatedAt = Date.now();
        this.cachedCommands = update.availableCommands.map((command) => ({
          name: command.name,
          description: command.description,
          argumentHint: command.input?.hint ?? "",
          kind: "command",
        }));
        // An empty batch means the agent has no commands and would otherwise
        // wait out the whole quiet window. A non-empty batch may be one of
        // several, so completion belongs to the quiet window.
        if (update.availableCommands.length === 0) {
          this.settleCommandsReady();
        }
        return pendingUserEvents;
      default:
        return pendingUserEvents;
    }
  }

  private handleUserMessageChunk(
    update: Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>,
  ): AgentStreamEvent[] {
    this.fallbackAssistantMessageId = null;
    if (
      this.activeForegroundTurnId &&
      (this.submittedUserMessageTurnId === this.activeForegroundTurnId ||
        (this.roleEchoTurnId === this.activeForegroundTurnId && update.content.type === "text"))
    ) {
      return [];
    }

    const chunkText = contentBlockToText(update.content);
    if (!chunkText) {
      return [];
    }

    const messageId = update.messageId ?? undefined;
    const events = shouldFlushACPUserMessage(this.pendingUserMessage, messageId)
      ? this.flushPendingUserMessage()
      : [];
    this.pendingUserMessage ??= { text: "", chunks: [] };
    appendACPUserMessageChunk(this.pendingUserMessage, update.content, chunkText, messageId);
    return events;
  }

  private flushPendingUserMessage(): AgentStreamEvent[] {
    const pending = this.pendingUserMessage;
    if (!pending) {
      return [];
    }
    this.pendingUserMessage = null;
    const events: AgentStreamEvent[] = [];
    for (const { text, messageId, rolePrefix } of readACPUserMessages(pending, this.rolePrefixes)) {
      if (rolePrefix && this.replayingHistory) {
        // An echoed task prompt can have been rejected. Its prefix still belongs
        // to the original message, but only a receipt can confirm delivery.
        if (!rolePrefix.requiresReceipt) this.replayedRoleFingerprint = rolePrefix.fingerprint;
        this.rememberRolePrefix(rolePrefix);
      }
      if (rolePrefix && !text.trim()) continue;
      events.push(
        this.wrapTimeline({ type: "user_message", text, ...(messageId ? { messageId } : {}) }),
      );
    }
    return events;
  }

  private handleToolCallUpdate(
    toolCallId: string,
    update: ToolCall | ToolCallUpdate,
    previous: ACPToolSnapshot | undefined,
  ): AgentStreamEvent[] {
    let snapshot = mergeToolSnapshot(toolCallId, update, previous);
    if (this.toolSnapshotTransformer) {
      snapshot = this.toolSnapshotTransformer(snapshot);
    }
    this.toolCalls.set(toolCallId, snapshot);
    if (update.status === "completed" || update.status === "failed") {
      this.cancelPendingPermissions((pending) => pending.toolCallId === toolCallId);
    }
    return [this.wrapTimeline(mapToolSnapshotToTimeline(snapshot, this.terminalEntries))];
  }

  private createMessageTimelineItem(
    type: "assistant_message" | "reasoning",
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" }
    >,
  ):
    | { type: "assistant_message"; text: string; messageId: string }
    | { type: "reasoning"; text: string }
    | null {
    const chunkText = contentBlockToText(update.content);
    if (!chunkText) {
      return null;
    }
    if (type === "assistant_message") {
      return {
        type: "assistant_message",
        text: chunkText,
        messageId: this.resolveAssistantMessageId(update.messageId),
      };
    }
    return { type: "reasoning", text: chunkText };
  }

  private resolveAssistantMessageId(messageId: string | null | undefined): string {
    if (messageId) {
      this.fallbackAssistantMessageId = null;
      return messageId;
    }
    this.fallbackAssistantMessageId ??= randomUUID();
    return this.fallbackAssistantMessageId;
  }

  private handleCurrentModeUpdate(update: CurrentModeUpdate): void {
    this.currentMode = this.transformModeId(update.currentModeId);
  }

  private modesFromConfig() {
    let modes = this.sessionModeState;
    if (modes) {
      let currentModeId = this.currentMode ?? modes.currentModeId;
      const configMode = findSelectConfigOption({
        configOptions: this.configOptions,
        category: "mode",
      });
      // Copilot config updates name real modes; Hermes config values are a separate policy namespace.
      if (configMode && modes.availableModes.some((mode) => mode.id === configMode.currentValue)) {
        currentModeId = configMode.currentValue;
      }
      modes = { ...modes, currentModeId };
    }
    return deriveModesFromACP(this.defaultModes, modes, this.configOptions);
  }

  private resolveModeSelection(modeId: string): ACPModeSelection {
    const hasSessionModes = Boolean(this.sessionModeState?.availableModes.length);
    const modeConfig = findSelectConfigOption({
      configOptions: this.configOptions,
      category: "mode",
    });
    const configOnly = !hasSessionModes && modeConfig !== null;
    const availableModes = configOnly ? [] : this.availableModes;
    return resolveACPModeSelection({ modeId, availableModes, configOptions: this.configOptions });
  }

  private handleConfigOptionUpdate(update: ConfigOptionUpdate): AgentStreamEvent[] {
    const before = this.featureValues();
    this.configOptions = this.transformConfigOptions(update.configOptions);
    const modeInfo = this.modesFromConfig();
    const nextMode = modeInfo.currentModeId;
    const nextModel = deriveCurrentConfigValue(this.configOptions, "model");
    const nextThinkingOptionId = deriveCurrentConfigValue(this.configOptions, "thought_level");

    this.availableModes = modeInfo.modes;
    this.currentMode = nextMode ?? this.currentMode;
    this.currentModel = nextModel ?? this.currentModel;
    this.thinkingOptionId = nextThinkingOptionId ?? this.thinkingOptionId;
    this.reportFeatureChanges(before);

    const events: AgentStreamEvent[] = [];
    if (nextMode !== null) {
      events.push({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
    }
    if (nextModel !== null) {
      events.push({
        type: "model_changed",
        provider: this.provider,
        runtimeInfo: this.runtimeInfo(),
      });
    }
    if (nextThinkingOptionId !== null) {
      events.push({
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: this.thinkingOptionId,
      });
    }
    return events;
  }

  private handleSessionInfoUpdate(update: SessionInfoUpdate): void {
    if ("title" in update) {
      this.currentTitle = update.title ?? null;
    }
    if ("updatedAt" in update) {
      this.lastActivityAt = update.updatedAt ?? null;
    }
  }

  // ACP reports context occupancy out of band from the prompt response, so the
  // composer's context meter cannot read it from `turn_completed`. Forward it as
  // the same `usage_updated` snapshot the native adapters emit, preserving the
  // turn usage this session already recorded. The guards match the meter's own
  // validity rules, so a provider cannot push a window the meter would reject.
  private handleUsageUpdate(update: UsageUpdate): void {
    const contextWindowMaxTokens =
      Number.isFinite(update.size) && update.size > 0 ? update.size : undefined;
    const contextWindowUsedTokens =
      Number.isFinite(update.used) && update.used >= 0 ? update.used : undefined;
    if (contextWindowMaxTokens === undefined || contextWindowUsedTokens === undefined) {
      return;
    }
    this.pushEvent({
      type: "usage_updated",
      provider: this.provider,
      usage: {
        ...this.currentTurnUsage,
        contextWindowMaxTokens,
        contextWindowUsedTokens,
      },
      turnId: this.activeForegroundTurnId ?? undefined,
    });
  }

  private handlePromptResponse(response: PromptResponse, turnId: string): void {
    this.currentTurnUsage = mapACPUsage(response.usage) ?? this.currentTurnUsage;

    switch (response.stopReason) {
      case "cancelled":
        this.synthesizeCanceledToolCalls();
        this.finishTurn({
          type: "turn_canceled",
          provider: this.provider,
          reason: "Interrupted",
          turnId,
        });
        break;
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests":
      case "refusal":
      default:
        this.finishTurn({
          type: "turn_completed",
          provider: this.provider,
          usage: this.currentTurnUsage,
          turnId,
        });
        break;
    }
  }

  private wrapTimeline(item: AgentTimelineItem): AgentStreamEvent {
    return {
      type: "timeline",
      provider: this.provider,
      item,
      turnId: this.activeForegroundTurnId ?? undefined,
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    this.logger.trace(
      redactProviderTraceFields({
        agentId: this.agentId,
        provider: this.provider,
        sessionId: this.sessionId,
        turnId: getAgentStreamEventTurnId(event) ?? this.activeForegroundTurnId ?? undefined,
        event,
      }),
      "provider.acp.event_emit",
    );
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  private emitSubmittedUserMessage(
    prompt: AgentPromptInput,
    messageId: string,
    turnId: string,
    clientMessageId?: string,
  ): void {
    const text = extractPromptText(prompt);
    if (text.trim().length === 0) {
      return;
    }
    this.submittedUserMessageTurnId = turnId;
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text,
        messageId,
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    });
  }

  private runtimeInfo(): AgentRuntimeInfo {
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      model: this.currentModel,
      thinkingOptionId: this.thinkingOptionId,
      modeId: this.currentMode,
      extra: {
        title: this.currentTitle,
        updatedAt: this.lastActivityAt,
      },
    };
  }

  private finishTurn(
    event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_failed" | "turn_canceled" }>,
  ): void {
    this.deliverTranslatedEvents(this.flushPendingUserMessage());
    // Failed and canceled turns clear every request in the manager. Answer the
    // same set here so an outside-turn request cannot keep the provider blocked.
    this.cancelPendingPermissions(
      (pending) => event.type !== "turn_completed" || pending.turnId === event.turnId,
    );
    this.activeForegroundTurnId = null;
    this.pendingRolePrompt = null;
    this.roleEchoTurnId = null;
    this.fallbackAssistantMessageId = null;
    if (this.submittedUserMessageTurnId === event.turnId) {
      this.submittedUserMessageTurnId = null;
    }
    this.pushEvent(event);
  }

  private cancelPendingPermissions(
    matches: (pending: PendingPermission) => boolean = () => true,
  ): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (!matches(pending)) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.pushEvent({
        type: "permission_resolved",
        provider: this.provider,
        requestId,
        resolution: { behavior: "deny", message: "Permission request canceled" },
        turnId: pending.turnId ?? undefined,
      });
    }
  }

  private emitBootstrapThreadEvent(): void {
    if (!this.bootstrapThreadEventPending || !this.sessionId) {
      return;
    }
    this.bootstrapThreadEventPending = false;
    this.pushEvent({
      type: "thread_started",
      provider: this.provider,
      sessionId: this.sessionId,
    });
  }

  private synthesizeCanceledToolCalls(): void {
    for (const snapshot of this.toolCalls.values()) {
      const mapped = mapToolSnapshotToTimeline(snapshot, this.terminalEntries);
      if (mapped.status === "running") {
        this.pushEvent(
          this.wrapTimeline({
            ...mapped,
            status: "canceled",
            error: null,
          }),
        );
      }
    }
  }

  private collectDiagnostic(message: string): string | undefined {
    const parts: string[] = [message];
    if (this.child?.exitCode != null) {
      parts.push(`exitCode=${this.child.exitCode}`);
    }
    if (this.child?.signalCode) {
      parts.push(`signal=${this.child.signalCode}`);
    }
    return parts.length > 0 ? parts.join(" | ") : undefined;
  }

  private getTerminalEntry(terminalId: string): TerminalEntry {
    const entry = this.terminalEntries.get(terminalId);
    if (!entry) {
      throw new Error(`Unknown terminal '${terminalId}'`);
    }
    return entry;
  }
}

export function findSelectConfigOption({
  configOptions,
  category,
  id,
}: {
  configOptions: SessionConfigOption[] | null | undefined;
  category: string;
  id?: string;
}): SelectConfigOption | null {
  const option = configOptions?.find(
    (entry): entry is SelectConfigOption =>
      entry.type === "select" && entry.category === category && (!id || entry.id === id),
  );
  return option ?? null;
}

function findSelectConfigOptionById({
  configOptions,
  id,
}: {
  configOptions: SessionConfigOption[] | null | undefined;
  id: string;
}): SelectConfigOption | null {
  const option = configOptions?.find(
    (entry): entry is SelectConfigOption => entry.type === "select" && entry.id === id,
  );
  return option ?? null;
}

function findSelectConfigFeatureOption(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOption: ACPConfigFeatureOption,
): SelectConfigOption | null {
  const option = configOptions?.find(
    (entry): entry is SelectConfigOption =>
      entry.type === "select" &&
      entry.id === featureOption.configId &&
      (featureOption.category === undefined || entry.category === featureOption.category),
  );
  return option ?? null;
}

function findSelectConfigChoice({
  option,
  value,
}: {
  option: SelectConfigOption | null;
  value: string;
}): SelectConfigChoice | null {
  if (!option) {
    return null;
  }
  return flattenSelectOptions(option.options).find((choice) => choice.value === value) ?? null;
}

function flattenSelectOptions(options: SelectConfigOption["options"]): SelectConfigChoice[] {
  const flattened: SelectConfigChoice[] = [];
  for (const option of options) {
    if ("value" in option) {
      flattened.push(option);
      continue;
    }
    for (const groupOption of option.options) {
      flattened.push({ ...groupOption, group: option.group });
    }
  }
  return flattened;
}

function deriveConfigFeatureSelectOptions(
  option: SelectConfigOption,
  featureOption: ACPConfigFeatureOption,
): ConfigOptionSelector[] {
  return flattenSelectOptions(option.options).map((choice) => ({
    id: choice.value,
    label: normalizeConfigFeatureOptionLabel(choice, featureOption),
    description: choice.description ?? undefined,
    isDefault: choice.value === option.currentValue,
    metadata: choice.group ? { group: choice.group } : undefined,
  }));
}

function normalizeConfigFeatureOptionLabel(
  choice: SelectConfigChoice,
  featureOption: ACPConfigFeatureOption,
): string {
  const name = choice.name.trim();
  if (name) {
    return name;
  }
  if (choice.value === "" && featureOption.emptyOptionLabel) {
    return featureOption.emptyOptionLabel;
  }
  return choice.value;
}

function normalizeConfigFeatureValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null) {
    return "";
  }
  throw new Error(`ACP feature value must be a string`);
}

export function deriveSelectorOptions(
  configOptions: SessionConfigOption[] | null | undefined,
  category: string,
): ConfigOptionSelector[] {
  const option = findSelectConfigOption({ configOptions, category });
  if (!option) {
    return [];
  }

  return flattenSelectOptions(option.options).map((value) => ({
    id: value.value,
    label: value.name,
    description: value.description ?? undefined,
    isDefault: value.value === option.currentValue,
    metadata: value.group ? { group: value.group } : undefined,
  }));
}

function deriveCurrentConfigValue(
  configOptions: SessionConfigOption[] | null | undefined,
  category: string,
): string | null {
  const option = configOptions?.find(
    (entry): entry is Extract<SessionConfigOption, { type: "select" }> =>
      entry.type === "select" && entry.category === category,
  );
  return option?.currentValue ?? null;
}

function normalizeMcpServers(servers?: Record<string, McpServerConfig>): McpServer[] {
  if (!servers) {
    return [];
  }

  return Object.entries(servers).map(([name, config]) => {
    if (config.type === "stdio") {
      return {
        name,
        command: config.command,
        args: config.args ?? [],
        env: Object.entries(config.env ?? {}).map(([envName, value]) => ({
          name: envName,
          value,
        })),
      } satisfies McpServer;
    }

    if (config.type === "http") {
      return {
        type: "http",
        name,
        url: config.url,
        headers: Object.entries(config.headers ?? {}).map(([headerName, value]) => ({
          name: headerName,
          value,
        })),
      } satisfies McpServer;
    }

    return {
      type: "sse",
      name,
      url: config.url,
      headers: Object.entries(config.headers ?? {}).map(([headerName, value]) => ({
        name: headerName,
        value,
      })),
    } satisfies McpServer;
  });
}

function toACPContentBlocks(prompt: AgentPromptInput): ContentBlock[] {
  if (typeof prompt === "string") {
    return [{ type: "text", text: prompt }];
  }

  const contentBlocks: ContentBlock[] = [];
  for (const block of prompt) {
    switch (block.type) {
      case "text":
        contentBlocks.push({ type: "text", text: block.text });
        break;
      case "image":
        contentBlocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      default:
        contentBlocks.push({ type: "text", text: renderPromptAttachmentAsText(block) });
        break;
    }
  }
  return contentBlocks;
}

function extractPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt
    .filter(
      (block): block is Extract<AgentPromptContentBlock, { type: "text" }> => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

function contentBlockToText(content: ContentBlock): string {
  switch (content.type) {
    case "text":
      return content.text;
    case "resource_link":
      return content.title ?? content.uri;
    case "resource":
      return "text" in content.resource
        ? content.resource.text
        : `[resource:${content.resource.mimeType ?? "binary"}]`;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}

function normalizeACPImportPromptPreview(text: string | null): string | null {
  const normalized = text?.trim().replace(/\s+/g, " ") ?? "";
  if (!normalized) return null;
  return normalized.length > 160 ? normalized.slice(0, 160) : normalized;
}

function isACPConversationUpdate(update: SessionUpdate): boolean {
  return (
    update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk" ||
    update.sessionUpdate === "agent_thought_chunk" ||
    update.sessionUpdate === "tool_call" ||
    update.sessionUpdate === "tool_call_update" ||
    update.sessionUpdate === "plan"
  );
}

function coalesceDefined<T>(next: T | undefined, previous: T | undefined, fallback: T): T {
  if (next !== undefined) {
    return next;
  }
  if (previous !== undefined) {
    return previous;
  }
  return fallback;
}

function mergeToolSnapshot(
  toolCallId: string,
  update: ToolCall | ToolCallUpdate,
  previous?: ACPToolSnapshot,
): ACPToolSnapshot {
  return {
    toolCallId,
    title: update.title ?? previous?.title ?? toolCallId,
    kind: update.kind ?? previous?.kind ?? null,
    status: update.status ?? previous?.status ?? null,
    content: coalesceDefined(update.content, previous?.content, null),
    locations: coalesceDefined(update.locations, previous?.locations, null),
    rawInput: update.rawInput !== undefined ? update.rawInput : previous?.rawInput,
    rawOutput: update.rawOutput !== undefined ? update.rawOutput : previous?.rawOutput,
  };
}

function mapPlanToTimeline(plan: Plan): AgentTimelineItem {
  return {
    type: "todo",
    items: plan.entries.map((entry) => ({
      text: entry.content,
      completed: entry.status === "completed",
    })),
  };
}

function mapToolSnapshotToTimeline(
  snapshot: ACPToolSnapshot,
  terminals: Map<string, TerminalEntry>,
): ToolCallTimelineItem {
  const status = mapToolStatus(snapshot.status);
  const detail = mapToolDetail(snapshot, terminals);
  const base = {
    type: "tool_call" as const,
    callId: snapshot.toolCallId,
    name: snapshot.kind ?? snapshot.title,
    detail,
    metadata: {
      kind: snapshot.kind ?? undefined,
      title: snapshot.title,
    },
  };
  if (status === "failed") {
    return {
      ...base,
      status: "failed",
      error: { message: readErrorMessage(snapshot.rawOutput) },
    };
  }
  if (status === "completed") {
    return {
      ...base,
      status: "completed",
      error: null,
    };
  }
  return {
    ...base,
    status: "running",
    error: null,
  };
}

function mapToolStatus(status: ToolCallStatus | null | undefined): ToolCallTimelineItem["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
    case "in_progress":
    default:
      return "running";
  }
}

interface MapToolDetailContext {
  snapshot: ACPToolSnapshot;
  firstLocation: string | undefined;
  textContent: string | undefined;
  diffContent: ReturnType<typeof extractDiffContent>;
  terminalContent: ReturnType<typeof extractTerminalContent>;
  rawInput: ReturnType<typeof readRecord>;
  rawOutput: ReturnType<typeof readRecord>;
}

function mapToolDetail(
  snapshot: ACPToolSnapshot,
  terminals: Map<string, TerminalEntry>,
): ToolCallDetail {
  const context: MapToolDetailContext = {
    snapshot,
    firstLocation: snapshot.locations?.[0]?.path,
    textContent: extractToolText(snapshot.content),
    diffContent: extractDiffContent(snapshot.content),
    terminalContent: extractTerminalContent(snapshot.content, terminals),
    rawInput: readRecord(snapshot.rawInput),
    rawOutput: readRecord(snapshot.rawOutput),
  };

  switch (snapshot.kind) {
    case "read":
      return buildReadToolDetail(context);
    case "edit":
    case "delete":
      return buildEditToolDetail(context);
    case "search":
      return buildSearchAcpToolDetail(context);
    case "execute":
      return buildShellToolDetail(context);
    case "fetch":
      return buildFetchToolDetail(context);
    case "think":
      return {
        type: "plain_text",
        label: snapshot.title,
        icon: "brain",
        text: context.textContent ?? stringifyUnknown(snapshot.rawOutput),
      };
    case "switch_mode":
      return {
        type: "plain_text",
        label: snapshot.title,
        icon: "sparkles",
        text: context.textContent ?? stringifyUnknown(snapshot.rawInput),
      };
    default:
      return buildDefaultToolDetail(context);
  }
}

function buildReadToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, firstLocation, textContent, rawInput, rawOutput } = context;
  return {
    type: "read",
    filePath: firstLocation ?? readString(rawInput, ["path", "filePath", "file"]) ?? snapshot.title,
    content: textContent ?? readString(rawOutput, ["content", "text"]),
    offset: readNumber(rawInput, ["offset", "line"]),
    limit: readNumber(rawInput, ["limit"]),
  };
}

function buildEditToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, firstLocation, textContent, diffContent, rawInput } = context;
  return {
    type: "edit",
    filePath: firstLocation ?? readString(rawInput, ["path", "filePath", "file"]) ?? snapshot.title,
    oldString: diffContent?.oldText ?? readString(rawInput, ["oldText", "oldString"]),
    newString:
      snapshot.kind === "delete"
        ? ""
        : (diffContent?.newText ?? readString(rawInput, ["newText", "newString"])),
    unifiedDiff: textContent ?? undefined,
  };
}

function buildSearchAcpToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, rawInput, rawOutput } = context;
  return {
    type: "search",
    query: readString(rawInput, ["query", "pattern"]) ?? snapshot.title,
    toolName: "search",
    content: textContent ?? readString(rawOutput, ["content", "text"]),
    filePaths: snapshot.locations?.map((location) => location.path),
  };
}

function buildShellToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, terminalContent, rawInput, rawOutput } = context;
  return {
    type: "shell",
    command:
      terminalContent?.command ??
      buildShellCommand(rawInput) ??
      readString(rawInput, ["command"]) ??
      snapshot.title,
    cwd: terminalContent?.cwd ?? readString(rawInput, ["cwd"]),
    output: terminalContent?.output ?? textContent ?? readString(rawOutput, ["output", "text"]),
    exitCode: terminalContent?.exitCode ?? readNumber(rawOutput, ["exitCode"]),
  };
}

function buildFetchToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, rawInput, rawOutput } = context;
  return {
    type: "fetch",
    url: readString(rawInput, ["url"]) ?? snapshot.title,
    prompt: readString(rawInput, ["prompt"]),
    result: textContent ?? readString(rawOutput, ["result", "text", "content"]),
    code: readNumber(rawOutput, ["status", "code"]),
  };
}

function buildDefaultToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, terminalContent } = context;
  if (terminalContent) {
    return {
      type: "shell",
      command: terminalContent.command ?? snapshot.title,
      cwd: terminalContent.cwd,
      output: terminalContent.output,
      exitCode: terminalContent.exitCode,
    };
  }
  if (textContent) {
    return {
      type: "plain_text",
      label: snapshot.title,
      text: textContent,
      icon: "wrench",
    };
  }
  return {
    type: "unknown",
    input: snapshot.rawInput ?? null,
    output: snapshot.rawOutput ?? null,
  };
}

function extractToolText(content: ToolCallContent[] | null | undefined): string | undefined {
  if (!content) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "content") {
      const text = contentBlockToText(item.content);
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractDiffContent(
  content: ToolCallContent[] | null | undefined,
): { oldText?: string | null; newText: string } | null {
  const diff = content?.find(
    (item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff",
  );
  return diff ? { oldText: diff.oldText ?? undefined, newText: diff.newText } : null;
}

function extractTerminalContent(
  content: ToolCallContent[] | null | undefined,
  terminals: Map<string, TerminalEntry>,
):
  | {
      command?: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | undefined {
  const terminal = content?.find(
    (item): item is Extract<ToolCallContent, { type: "terminal" }> => item.type === "terminal",
  );
  if (!terminal) {
    return undefined;
  }
  const entry = terminals.get(terminal.terminalId);
  if (!entry) {
    return undefined;
  }
  return {
    output: entry.output,
    exitCode: entry.exit?.exitCode ?? null,
  };
}

function mapPermissionRequest(
  provider: string,
  requestId: string,
  params: RequestPermissionRequest,
  snapshot: ACPToolSnapshot,
): AgentPermissionRequest {
  const kind: AgentPermissionRequestKind = snapshot.kind === "switch_mode" ? "mode" : "tool";
  const chooserText = isACPChooserRequest(params.options)
    ? extractToolText(params.toolCall.content)
    : undefined;
  return {
    id: requestId,
    provider,
    name: snapshot.kind ?? snapshot.title,
    kind,
    title: params.toolCall.title ?? snapshot.title,
    detail: chooserText
      ? {
          type: "plain_text",
          label: params.toolCall.title ?? snapshot.title,
          text: chooserText,
          icon: "wrench",
        }
      : mapToolDetail(snapshot, new Map()),
    actions: params.options.map((option) => ({
      id: option.optionId,
      label: option.name,
      behavior: option.kind.startsWith("allow") ? "allow" : "deny",
    })),
    metadata: {
      toolCallId: params.toolCall.toolCallId,
      rawRequest: params,
      options: params.options,
    },
  };
}

function selectPermissionOption(
  options: PermissionOption[],
  response: AgentPermissionResponse,
): PermissionOption | null {
  if (response.selectedActionId !== undefined) {
    const selectedOption = options.find((option) => option.optionId === response.selectedActionId);
    if (!selectedOption) return null;
    const selectedBehavior = selectedOption.kind.startsWith("allow") ? "allow" : "deny";
    return selectedBehavior === response.behavior ? selectedOption : null;
  }

  const order =
    response.behavior === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  for (const kind of order) {
    const match = options.find((option) => option.kind === kind);
    if (match) {
      return match;
    }
  }
  return null;
}

function isACPChooserRequest(options: PermissionOption[]): boolean {
  const allowKinds = new Set<PermissionOption["kind"]>();
  for (const option of options) {
    if (!option.kind.startsWith("allow")) {
      continue;
    }
    if (allowKinds.has(option.kind)) {
      return true;
    }
    allowKinds.add(option.kind);
  }
  return false;
}

function appendTerminalOutput(entry: TerminalEntry, chunk: string): void {
  entry.output += chunk;
  const limit = entry.outputByteLimit;
  if (!limit) {
    return;
  }
  const output = Buffer.from(entry.output, "utf8");
  if (output.length <= limit) {
    return;
  }
  let start = output.length - limit;
  while (start < output.length && (output[start] & 0xc0) === 0x80) {
    start += 1;
  }
  entry.output = output.subarray(start).toString("utf8");
  entry.truncated = true;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readString(record: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function readNumber(record: Record<string, unknown> | null, keys: string[]): number | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function buildShellCommand(record: Record<string, unknown> | null): string | undefined {
  if (!record) {
    return undefined;
  }
  const command = readString(record, ["command"]);
  const args = Array.isArray(record["args"])
    ? record["args"].filter((value): value is string => typeof value === "string")
    : [];
  if (!command) {
    return undefined;
  }
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function readErrorMessage(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const record = readRecord(value);
  return readString(record, ["message", "error"]) ?? "Tool call failed";
}

function stringifyUnknown(value: unknown): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return typeof value === "bigint" ? String(value) : "[unserializable]";
  }
}

function coerceSessionConfigMetadata(
  metadata: AgentMetadata | undefined,
): Partial<AgentSessionConfig> {
  if (!metadata || typeof metadata !== "object") {
    return {};
  }
  return metadata as Partial<AgentSessionConfig>;
}

async function terminateChildProcess(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  terminate: ProcessTerminator,
): Promise<void> {
  try {
    const scopedStop = stopScopedProviderProcess(child);
    if (scopedStop) await scopedStop;
    else await terminate(child, { gracefulTimeoutMs: timeoutMs, forceTimeoutMs: timeoutMs });
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
