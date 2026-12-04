import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatWorkspaceConstraintsEnvelope,
  MAX_WORKSPACE_CONSTRAINTS_BYTES,
  resolveAncestorReqwsConstraints,
  WORKSPACE_CONSTRAINTS_TRUNCATED_NOTICE,
} from "./reqws-workspace-constraints.js";
import { stripMainControlPromptHeader } from "./hierarchy-policy.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("resolveAncestorReqwsConstraints", () => {
  it("reads ancestor AGENTS.md for subrepo and nested directories with a content fingerprint", async () => {
    const ws = await makeTempDir("reqws-constraints-");
    const subrepo = join(ws, "repo-a");
    const nested = join(subrepo, "packages", "core");
    await mkdir(nested, { recursive: true });
    await writeFile(join(ws, ".req-workspace.json"), '{"name":"demo"}\n', "utf8");
    await writeFile(join(ws, "AGENTS.md"), "\n# Workspace Rules\nFollow layer 2.\n", "utf8");

    const resolvedWs = await realpath(ws);
    const fromSubrepo = await resolveAncestorReqwsConstraints(subrepo);
    const fromNested = await resolveAncestorReqwsConstraints(nested);

    expect(fromSubrepo).toEqual({
      rootDir: resolvedWs,
      agentsPath: join(resolvedWs, "AGENTS.md"),
      sourcePaths: [join(resolvedWs, "AGENTS.md")],
      content: "# Workspace Rules\nFollow layer 2.",
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      truncated: false,
    });
    expect(fromNested).toEqual(fromSubrepo);

    await writeFile(join(ws, "AGENTS.md"), "# Workspace Rules\nUpdated v2.\n", "utf8");
    const updated = await resolveAncestorReqwsConstraints(subrepo);
    expect(updated?.content).toBe("# Workspace Rules\nUpdated v2.");
    expect(updated?.fingerprint).not.toBe(fromSubrepo?.fingerprint);
  });

  it("skips when cwd is the reqws root itself or a symlink to the reqws root", async () => {
    const parent = await makeTempDir("reqws-root-skip-");
    const ws = join(parent, "ws");
    const wsLink = join(parent, "ws-link");
    await mkdir(ws, { recursive: true });
    await writeFile(join(ws, ".req-workspace.json"), "{}\n", "utf8");
    await writeFile(join(ws, "AGENTS.md"), "# Root Rules\n", "utf8");
    await symlink(ws, wsLink);

    expect(await resolveAncestorReqwsConstraints(ws)).toBeNull();
    expect(await resolveAncestorReqwsConstraints(wsLink)).toBeNull();
  });

  it("resolves ancestor constraints when a subrepo inside reqws is a symlink", async () => {
    const parent = await makeTempDir("reqws-symlink-subrepo-");
    const ws = join(parent, "ws");
    const externalRepo = join(parent, "external-repo");
    const linkedSubrepo = join(ws, "linked-repo");
    await mkdir(ws, { recursive: true });
    await mkdir(externalRepo, { recursive: true });
    await writeFile(join(ws, ".req-workspace.json"), "{}\n", "utf8");
    await writeFile(join(ws, "AGENTS.md"), "# Symlink Subrepo Rules\n", "utf8");
    await symlink(externalRepo, linkedSubrepo);

    const resolved = await resolveAncestorReqwsConstraints(linkedSubrepo);
    expect(resolved?.content).toBe("# Symlink Subrepo Rules");
    expect(resolved?.rootDir).toBe(await realpath(ws));
  });

  it("extracts only the managed block from .req-composite-workspace.json and excludes 38KB manual prose", async () => {
    const parent = await makeTempDir("reqws-composite-only-");
    const composite = join(parent, "composite--risk");
    const childDir = join(composite, "service-a");
    await mkdir(childDir, { recursive: true });
    await writeFile(join(composite, ".req-composite-workspace.json"), '{"kind":"composite"}\n');

    const manualProse = "MANUAL_PROSE_DO_NOT_INJECT ".repeat(1600);
    expect(Buffer.byteLength(manualProse, "utf8")).toBeGreaterThan(38 * 1024);
    const compositeAgents = [
      "# Huge Manual Spec",
      manualProse,
      "<!-- reqws:auto:start -->",
      "## Workspace Constraints",
      "",
      "### General Rule",
      "- Follow branch semantics.",
      "",
      "### WePlay Risk Package Conventions",
      "- Shared risk models belong in `intype/risk`.",
      "- Shared risk constants belong in `def/risk_def`.",
      "<!-- reqws:auto:end -->",
    ].join("\n");
    await writeFile(join(composite, "AGENTS.md"), compositeAgents, "utf8");

    expect(await resolveAncestorReqwsConstraints(composite)).toBeNull();

    const resolved = await resolveAncestorReqwsConstraints(childDir);
    expect(resolved).not.toBeNull();
    expect(resolved?.truncated).toBe(false);
    expect(resolved?.content).toContain("Shared risk models belong in `intype/risk`.");
    expect(resolved?.content).toContain("Follow branch semantics.");
    expect(resolved?.content).not.toContain("MANUAL_PROSE_DO_NOT_INJECT");
    expect(Buffer.byteLength(resolved!.content, "utf8")).toBeLessThan(
      MAX_WORKSPACE_CONSTRAINTS_BYTES,
    );
  });

  it("merges composite and symlinked child .req-workspace.json without duplicating shared general sections", async () => {
    const parent = await makeTempDir("reqws-composite-nested-");
    const composite = join(parent, "composite--risk");
    const actualChild = join(parent, "f_risk_child--1234");
    const childRepo = join(actualChild, "repos", "weplay-risk-agent");
    const linkedChild = join(composite, "f_risk_child");
    const logicalRepo = join(linkedChild, "repos", "weplay-risk-agent");

    await mkdir(composite, { recursive: true });
    await mkdir(childRepo, { recursive: true });
    await symlink(actualChild, linkedChild);

    await writeFile(join(composite, ".req-composite-workspace.json"), "{}\n", "utf8");
    await writeFile(join(actualChild, ".req-workspace.json"), "{}\n", "utf8");

    const sharedGeneral = [
      "## Workspace Constraints",
      "",
      "### Shared Branch Rules",
      "- Keep workspace branch synchronized.",
    ].join("\n");
    const compositeAgents = [
      "HUGE_MANUAL_PROSE ".repeat(2200),
      "<!-- reqws:auto:start -->",
      sharedGeneral,
      "",
      "### WePlay Risk Package Conventions",
      "- Shared risk models belong in `intype/risk`.",
      "- Use `mockey` only for legacy globals.",
      "<!-- reqws:auto:end -->",
    ].join("\n");
    const childAgents = [
      "# Agent Instructions",
      "<!-- reqws:auto:start -->",
      "## Current Workspace",
      "Default branch: f_risk_child",
      "",
      sharedGeneral,
      "<!-- reqws:auto:end -->",
    ].join("\n");

    await writeFile(join(composite, "AGENTS.md"), compositeAgents, "utf8");
    await writeFile(join(actualChild, "AGENTS.md"), childAgents, "utf8");

    const fromRepo = await resolveAncestorReqwsConstraints(logicalRepo);
    expect(fromRepo).not.toBeNull();
    expect(fromRepo?.sourcePaths).toEqual([
      join(await realpath(composite), "AGENTS.md"),
      join(await realpath(actualChild), "AGENTS.md"),
    ]);
    expect(fromRepo?.content).toContain("Shared risk models belong in `intype/risk`.");
    expect(fromRepo?.content).toContain("Default branch: f_risk_child");
    expect(fromRepo?.content).not.toContain("HUGE_MANUAL_PROSE");
    expect(fromRepo?.content.match(/### Shared Branch Rules/g)).toHaveLength(1);

    // Opening directly at the linked child workspace root skips the child itself
    // (loaded natively by the CLI) and still injects the outer composite managed block.
    const fromChildRoot = await resolveAncestorReqwsConstraints(linkedChild);
    expect(fromChildRoot?.sourcePaths).toEqual([join(await realpath(composite), "AGENTS.md")]);
    expect(fromChildRoot?.content).toContain("Shared risk models belong in `intype/risk`.");
    expect(fromChildRoot?.content).not.toContain("HUGE_MANUAL_PROSE");
  });

  it("enforces the 16KB UTF-8-safe hard cap on unmarked oversized AGENTS.md files", async () => {
    const ws = await makeTempDir("reqws-oversized-");
    const sub = join(ws, "repo");
    await mkdir(sub, { recursive: true });
    await writeFile(join(ws, ".req-workspace.json"), "{}\n", "utf8");
    const hugeCjk = "风控规则约束条目。".repeat(1500);
    expect(Buffer.byteLength(hugeCjk, "utf8")).toBeGreaterThan(MAX_WORKSPACE_CONSTRAINTS_BYTES);
    await writeFile(join(ws, "AGENTS.md"), hugeCjk, "utf8");

    const resolved = await resolveAncestorReqwsConstraints(sub);
    expect(resolved).not.toBeNull();
    expect(resolved?.truncated).toBe(true);
    expect(resolved?.content.endsWith(WORKSPACE_CONSTRAINTS_TRUNCATED_NOTICE)).toBe(true);
    expect(Buffer.byteLength(resolved!.content, "utf8")).toBeLessThanOrEqual(
      MAX_WORKSPACE_CONSTRAINTS_BYTES,
    );
    expect(resolved?.content).not.toContain("\uFFFD");
  });

  it("skips normal single-repo workspaces and degrades safely on missing or broken files", async () => {
    const normal = await makeTempDir("normal-repo-");
    expect(await resolveAncestorReqwsConstraints(normal)).toBeNull();
    expect(await resolveAncestorReqwsConstraints("")).toBeNull();
    expect(await resolveAncestorReqwsConstraints(join(normal, "does-not-exist"))).toBeNull();

    const brokenCwd = join(normal, "broken-cwd");
    await symlink(join(normal, "missing-target"), brokenCwd);
    expect(await resolveAncestorReqwsConstraints(brokenCwd)).toBeNull();

    const wsNoAgents = await makeTempDir("reqws-no-agents-");
    const subA = join(wsNoAgents, "sub");
    await mkdir(subA, { recursive: true });
    await writeFile(join(wsNoAgents, ".req-workspace.json"), "{}\n", "utf8");
    expect(await resolveAncestorReqwsConstraints(subA)).toBeNull();

    await writeFile(join(wsNoAgents, "AGENTS.md"), "   \n\t  ", "utf8");
    expect(await resolveAncestorReqwsConstraints(subA)).toBeNull();

    await rm(join(wsNoAgents, "AGENTS.md"));
    await symlink(join(wsNoAgents, "missing-agents.md"), join(wsNoAgents, "AGENTS.md"));
    expect(await resolveAncestorReqwsConstraints(subA)).toBeNull();
  });

  it("formats an envelope that stripMainControlPromptHeader removes cleanly", async () => {
    const ws = await makeTempDir("reqws-envelope-");
    const sub = join(ws, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(join(ws, ".req-workspace.json"), "{}\n", "utf8");
    await writeFile(join(ws, "AGENTS.md"), "Workspace policy line", "utf8");

    const resolved = await resolveAncestorReqwsConstraints(sub);
    expect(resolved).not.toBeNull();
    const agentId = "agent-123";
    const envelope = formatWorkspaceConstraintsEnvelope(agentId, resolved!);
    expect(stripMainControlPromptHeader(envelope + "User prompt", agentId)).toBe("User prompt");
    expect(stripMainControlPromptHeader(envelope + "User prompt", "other-agent")).toBe(
      envelope + "User prompt",
    );
  });
});
