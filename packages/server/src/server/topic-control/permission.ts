import type { TopicControlPermissionView } from "@getpaseo/protocol";
import { z } from "zod";
import type { AgentPermissionRequest, AgentPermissionResponse } from "../agent/agent-sdk-types.js";
import { isMainControlWritePermissionBlocked } from "../agent/hierarchy-policy.js";
import { PermissionResponseAdmissionError } from "../agent/permission-response.js";

type Action = Extract<TopicControlPermissionView, { visibility: "actionable" }>["actions"][number];

function providerActionIsRequestScoped(
  request: AgentPermissionRequest,
  action: {
    id: string;
    behavior: "allow" | "deny";
    intent?: string;
  },
): boolean {
  const possibleOptions = request.metadata?.options;
  if (Array.isArray(possibleOptions)) {
    return possibleOptions.some((option: unknown) => {
      if (!option || typeof option !== "object") return false;
      const { optionId, kind } = option as Record<string, unknown>;
      return (
        optionId === action.id &&
        kind === (action.behavior === "allow" ? "allow_once" : "reject_once")
      );
    });
  }
  if (action.behavior === "deny") {
    return ["deny", "reject", "dismiss", "cancel", "reject_once"].includes(action.id);
  }
  // Claude plan approval switches the provider into acceptEdits/auto for the session.
  if (request.provider === "claude" && request.kind === "plan") return false;
  if (action.intent === "implement_resume") return false;
  return ["allow", "once", "allow_once", "approve", "submit", "answer", "implement"].includes(
    action.id,
  );
}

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

const fileChangeTool = (name: string) => name.toLowerCase().replaceAll(/[_ -]/g, "");

export function isFileChange(request: AgentPermissionRequest): boolean {
  const tool = fileChangeTool(request.name.split(/__|[./:]/).at(-1) ?? "");
  return (
    request.kind === "tool" &&
    (request.detail?.type === "edit" ||
      request.detail?.type === "write" ||
      fileChangeTools.has(tool) ||
      (!/^todowrite(?:tool)?$/.test(tool) && isMainControlWritePermissionBlocked(request)))
  );
}

function fileChangeSummary(request: AgentPermissionRequest) {
  if (!isFileChange(request)) return;
  const detail = request.detail;
  if (
    (detail?.type !== "edit" && detail?.type !== "write") ||
    !detail.filePath.trim() ||
    /[\r\n]/.test(detail.filePath) ||
    detail.filePath.includes("\0")
  )
    return;
  const tool = fileChangeTool(request.name);
  if (detail.type === "write" && tool === "write" && detail.content !== undefined)
    return { path: detail.filePath, change: "New contents:\n" + detail.content };
  if (detail.type !== "edit") return;
  const change = editSummary(request, tool, detail);
  return change === undefined ? undefined : { path: detail.filePath, change };
}

function editSummary(
  request: AgentPermissionRequest,
  tool: string,
  detail: Extract<AgentPermissionRequest["detail"], { type: "edit" }>,
): string | undefined {
  // Projected details for bulk edits and notebook edits can describe only one operation.
  if (tool === "multiedit" || tool === "notebookedit") return;
  if (request.metadata?.rawRequest) return; // ACP details can show only the first location.
  const diff = detail.unifiedDiff;
  // The Codex timeline mapper can drop entries with no diff from combined previews.
  // The original approval remains available when the preview cannot prove full coverage.
  if (tool === "codexfilechange" && diff?.startsWith("diff --git ")) return;
  if (diff && /(?:^|\n)(?:@@ [^\n]+|rename from [^\n]+\nrename to [^\n]+)/.test(diff)) return diff;
  if (tool === "edit" && detail.oldString !== undefined && detail.newString !== undefined)
    return "Before:\n" + detail.oldString + "\nAfter:\n" + detail.newString;
}

export function cardFileChangeSummary(request: AgentPermissionRequest): string | undefined {
  const summary = fileChangeSummary(request);
  if (!summary) return;
  const text = "File changes:\n" + summary.path + "\n\n" + summary.change;
  if (
    text.length <= 4096 &&
    !text.includes("\0") &&
    !/\.\.\.\[(?:truncated(?: \d+ chars)?|\d+ more files omitted)\]/.test(text)
  )
    return text;
}

export function cardPermissionActions(request: AgentPermissionRequest): Action[] {
  if (isFileChange(request) && !cardFileChangeSummary(request)) return [];
  return requestActions(request);
}

export function requestActions(request: AgentPermissionRequest): Action[] {
  if (request.kind === "mode" || request.kind === "other") return [];
  const offered = request.actions?.length
    ? request.actions
    : [
        { id: "allow", label: "Allow once", behavior: "allow" as const },
        { id: "deny", label: "Deny", behavior: "deny" as const },
      ];
  return offered
    .filter(
      (action) =>
        action.id.length > 0 &&
        action.id.length <= 512 &&
        action.label.length > 0 &&
        action.label.length <= 256 &&
        providerActionIsRequestScoped(request, action),
    )
    .slice(0, 16)
    .map((action) => Object.assign({}, action, { scope: "request" as const }));
}

export function normalizeTopicPermissionResponse(
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): AgentPermissionResponse | undefined {
  if (
    response.behavior === "allow" &&
    (response.updatedPermissions?.length || blocksLegacyCodexFileApproval(request))
  )
    return;
  const { action, implicit, explicit } = permissionSelection(request, response);
  const selectedActionId = explicit ? action?.id : undefined;
  if (response.behavior === "deny") {
    if (!action && (explicit || !implicit)) return;
    return {
      behavior: "deny",
      selectedActionId,
      message: response.message,
    };
  }
  if (!action) return;
  if (request.kind !== "question") return { behavior: "allow", selectedActionId };
  if (request.input?.answerFormat === "structured") {
    const structured = admitStructuredQuestionResponse(request, response);
    return { ...structured, selectedActionId };
  }
  const answers = response.updatedInput?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return;
  return questionResponse(request, selectedActionId, new Map(Object.entries(answers)), "legacy");
}

const structuredQuestionSchema = z.object({
  options: z.array(z.unknown()),
  multiSelect: z.boolean(),
  allowOther: z.boolean(),
});
const structuredAnswerSchema = z.object({
  selected: z.array(z.int().nonnegative()),
  other: z
    .string()
    .max(4096)
    .refine((text) => !text.includes("\0")),
});

export function admitStructuredQuestionResponse(
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): AgentPermissionResponse {
  if (
    response.behavior !== "allow" ||
    request.kind !== "question" ||
    request.input?.answerFormat !== "structured"
  ) {
    return response;
  }
  const raw = response.updatedInput?.answerSelections;
  if (raw === undefined) {
    throw new PermissionResponseAdmissionError(
      "permission_response_rejected",
      "Update the Paseo app to answer this question.",
    );
  }
  const fields = z.array(structuredQuestionSchema).parse(request.input.questions);
  const result = z.array(structuredAnswerSchema).safeParse(raw);
  const valid =
    result.success &&
    result.data.length === fields.length &&
    result.data.every(({ selected, other }, index) => {
      const { options, multiSelect, allowOther } = fields[index];
      const answerCount = selected.length + Number(other.length > 0);
      return (
        answerCount > 0 &&
        (multiSelect || answerCount === 1) &&
        (allowOther || other.length === 0) &&
        new Set(selected).size === selected.length &&
        selected.every((option) => option < options.length)
      );
    });
  if (!valid) {
    throw new PermissionResponseAdmissionError(
      "permission_response_rejected",
      "The selected answers do not match this question.",
    );
  }
  return {
    behavior: "allow",
    selectedActionId: response.selectedActionId,
    updatedInput: { answerSelections: result.data },
  };
}

function blocksLegacyCodexFileApproval(request: AgentPermissionRequest): boolean {
  if (request.provider !== "codex" || request.name !== "CodexFileChange") return false;
  const detail = request.detail;
  return !(
    detail?.type === "edit" &&
    detail.filePath.trim() &&
    (detail.unifiedDiff?.trim() || detail.newString !== undefined)
  );
}

function permissionSelection(request: AgentPermissionRequest, response: AgentPermissionResponse) {
  const matching = requestActions(request).filter(
    (action) => action.behavior === response.behavior,
  );
  const selected = response.selectedActionId;
  const legacyDefault = response.behavior === "allow" ? "accept" : "reject";
  const explicit = Boolean(request.actions?.length);
  const implicit = selected === undefined || (!explicit && selected === legacyDefault);
  const action =
    implicit && matching.length === 1 ? matching[0] : matching.find(({ id }) => id === selected);
  return { action, implicit, explicit };
}

interface Question {
  id: string;
  valueKey: string;
  prompt: unknown;
  options: unknown;
  names: string[];
  allowOther: boolean;
  multiSelect: boolean;
}

function questions(request: AgentPermissionRequest): Question[] {
  const raw = request.input?.questions;
  if (!Array.isArray(raw) || raw.length > 16) return [];
  return raw.flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return [];
    const { id, question, header, options, allowOther, isOther, multiSelect } = value as Record<
      string,
      unknown
    >;
    const valueKey = request.provider === "claude" ? question : (header ?? id ?? question);
    const name = id ?? valueKey;
    if (
      typeof name !== "string" ||
      typeof valueKey !== "string" ||
      name.length > 512 ||
      !name.length ||
      !valueKey.length
    )
      return [];
    const names = [
      ...new Set(
        [valueKey, name, header, question].filter(
          (key): key is string => typeof key === "string" && !!key,
        ),
      ),
    ];
    return [
      {
        id: name,
        valueKey,
        prompt: question ?? header,
        options,
        names,
        allowOther: allowOther === true || (request.provider === "codex" && isOther === true),
        multiSelect: multiSelect === true,
      },
    ];
  });
}

export function permissionRequestForCard(request: AgentPermissionRequest) {
  const questionList = questions(request);
  const input =
    request.kind === "question"
      ? {
          questions: questionList.map(
            ({ id, valueKey, prompt, options, allowOther, multiSelect }) => ({
              id,
              header: valueKey,
              question: typeof prompt === "string" ? prompt.slice(0, 4096) : id,
              allowOther,
              multiSelect,
              options: Array.isArray(options)
                ? options.slice(0, 32).flatMap((option: unknown) => {
                    if (!option || typeof option !== "object") return [];
                    const { label, description } = option as Record<string, unknown>;
                    return typeof label === "string"
                      ? [
                          {
                            label: label.slice(0, 4096),
                            description:
                              typeof description === "string" ? description.slice(0, 4096) : "",
                          },
                        ]
                      : [];
                  })
                : [],
            }),
          ),
        }
      : undefined;
  return {
    id: request.id,
    provider: request.provider,
    name: request.name.slice(0, 512),
    kind: request.kind,
    title: request.title?.slice(0, 4096),
    description: isFileChange(request)
      ? cardFileChangeSummary(request)
      : request.description?.slice(0, 4096),
    input,
  };
}

export function makePermissionResponse(
  request: AgentPermissionRequest,
  actionId: string,
  answers: readonly { questionId: string; value: string }[] | undefined,
): AgentPermissionResponse | undefined {
  const action = cardPermissionActions(request).find((candidate) => candidate.id === actionId);
  if (!action) return;
  const selectedActionId = request.actions ? actionId : undefined;
  if (action.behavior === "deny")
    return answers?.length ? undefined : { behavior: "deny", selectedActionId };
  if (request.kind !== "question")
    return answers?.length ? undefined : { behavior: "allow", selectedActionId };
  const submitted = new Map(answers?.map(({ questionId, value }) => [questionId, value]));
  if (submitted.size !== answers?.length) return;
  return questionResponse(request, selectedActionId, submitted, "card");
}

function questionResponse(
  request: AgentPermissionRequest,
  selectedActionId: string | undefined,
  submitted: Map<string, unknown>,
  source: "card" | "legacy",
): AgentPermissionResponse | undefined {
  const expected = questions(request);
  if (
    !expected.length ||
    expected.length !== (request.input?.questions as unknown[] | undefined)?.length
  )
    return;
  if (submitted.size !== expected.length) return;
  const used = new Set<string>();
  const answers = new Map<string, string>();
  for (const question of expected) {
    const keys = (source === "card" ? [question.id] : question.names).filter((key) =>
      submitted.has(key),
    );
    const key = keys[0];
    if (keys.length !== 1 || !key || used.has(key) || answers.has(question.valueKey)) return;
    const raw = submitted.get(key);
    if (typeof raw !== "string" || !validAnswer(question, raw)) return;
    used.add(key);
    answers.set(question.valueKey, raw.trim());
  }
  return {
    behavior: "allow",
    selectedActionId,
    updatedInput: { answers: Object.fromEntries(answers) },
  };
}

function validAnswer(question: Question, raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > 4096 || value.includes("\0")) return false;
  if (question.allowOther || !Array.isArray(question.options) || !question.options.length)
    return true;
  const options = new Set(
    question.options.slice(0, 32).flatMap((option: unknown) => {
      if (
        !option ||
        typeof option !== "object" ||
        !("label" in option) ||
        typeof option.label !== "string"
      )
        return [];
      return [option.label];
    }),
  );
  const values = question.multiSelect ? value.split(",").map((part) => part.trim()) : [value];
  return values.every((part) => options.has(part));
}
