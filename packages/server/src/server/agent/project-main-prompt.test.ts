import { describe, expect, test } from "vitest";
import {
  buildProjectMainSystemPrompt,
  PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT,
  PROJECT_MAIN_READONLY_CHILD_PROMPT_SUFFIX,
} from "./project-main-prompt.js";

describe("project-main-prompt", () => {
  test("includes proactive read-only delegation and mutating confirmation boundaries in default prompt", () => {
    expect(PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT).toContain(
      "Proactively delegate all task-relevant read-only inspection, code/config/log/status queries, and cross-workspace read-only alignment end-to-end without asking the user whether to continue.",
    );
    expect(PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT).toContain(
      "Stop and ask for explicit confirmation only for state-changing handoffs or actions (local file writes, Git writes, remote writes/deploys/messages), irreversible or high-cost actions, substantive scope or business ambiguities, or explicit safety boundaries (credentials, archived sessions, external browser links).",
    );
    expect(PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT).toContain("includeArchived: false");
    expect(PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT).toContain(
      "Pass includeArchived: true or read archived sessions through any other route only when the user explicitly requests archived sessions",
    );
  });

  test("builds project context envelope and appends trimmed user extra prompt", () => {
    const prompt = buildProjectMainSystemPrompt({
      projectId: "proj-1",
      projectName: "Demo",
      workspaceId: "ws-pm",
      userExtraPrompt: "  Extra project rule  ",
    });
    expect(prompt).toContain(
      '[Project Context]\n{"projectId":"proj-1","projectName":"Demo","workspaceId":"ws-pm"}\n[/Project Context]',
    );
    expect(prompt).toContain(PROJECT_MAIN_DEFAULT_SYSTEM_PROMPT);
    expect(prompt.endsWith("\n\nExtra project rule")).toBe(true);
  });

  test("keeps read-only child instructions strictly non-mutating", () => {
    expect(PROJECT_MAIN_READONLY_CHILD_PROMPT_SUFFIX).toContain(
      "File changes, Git writes, remote writes, destructive commands, execution handoffs, and creating any child sessions are forbidden.",
    );
    expect(PROJECT_MAIN_READONLY_CHILD_PROMPT_SUFFIX).toContain("includeArchived: false");
  });
});
