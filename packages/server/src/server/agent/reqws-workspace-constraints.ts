import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const WORKSPACE_CONSTRAINTS_PROMPT_HEADER = "[Workspace Ancestor Constraints]";
export const MAX_WORKSPACE_CONSTRAINTS_BYTES = 16 * 1024;
export const WORKSPACE_CONSTRAINTS_TRUNCATED_NOTICE =
  "\n\n[Truncated: ancestor workspace constraints exceeded 16 KB limit.]";

const REQWS_MARKER_FILE = ".req-workspace.json";
const REQWS_COMPOSITE_MARKER_FILE = ".req-composite-workspace.json";
const WORKSPACE_AGENTS_FILE = "AGENTS.md";
const REQWS_AUTO_START = "<!-- reqws:auto:start -->";
const REQWS_AUTO_END = "<!-- reqws:auto:end -->";

export interface AncestorReqwsRoot {
  rootDir: string;
  kind: "workspace" | "composite";
}

export interface AncestorReqwsConstraints {
  rootDir: string;
  agentsPath: string;
  sourcePaths: readonly string[];
  content: string;
  fingerprint: string;
  truncated: boolean;
}

export function workspaceConstraintsPromptEnd(agentId: string): string {
  return `\n[/Workspace Ancestor Constraints: ${agentId}]`;
}

export function formatWorkspaceConstraintsEnvelope(
  agentId: string,
  constraints: AncestorReqwsConstraints,
): string {
  return (
    `${WORKSPACE_CONSTRAINTS_PROMPT_HEADER}\n` +
    `Source: ${constraints.sourcePaths.join(", ")}\n` +
    `${truncateUtf8Safe(constraints.content, MAX_WORKSPACE_CONSTRAINTS_BYTES).content}` +
    `${workspaceConstraintsPromptEnd(agentId)}\n\n`
  );
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch {
    return null;
  }
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function detectReqwsKind(dir: string): Promise<"workspace" | "composite" | null> {
  if (await isReadableFile(join(dir, REQWS_MARKER_FILE))) return "workspace";
  if (await isReadableFile(join(dir, REQWS_COMPOSITE_MARKER_FILE))) return "composite";
  return null;
}

async function collectAncestorRootsFrom(
  startDir: string,
  resolvedCwd: string,
  seen: Set<string>,
  collected: AncestorReqwsRoot[],
): Promise<void> {
  let current = startDir;
  while (true) {
    const kind = await detectReqwsKind(current);
    if (kind) {
      const resolvedRoot = await safeRealpath(current);
      if (resolvedRoot && resolvedRoot !== resolvedCwd && !seen.has(resolvedRoot)) {
        seen.add(resolvedRoot);
        collected.push({ rootDir: resolvedRoot, kind });
      }
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * Resolve ancestor reqws workspace / composite roots ordered outermost-to-innermost.
 * Skips the cwd itself (compared by realpath) so native CLI loading is never duplicated.
 */
export async function resolveAncestorReqwsRoots(cwd: string): Promise<AncestorReqwsRoot[]> {
  if (!cwd.trim()) return [];
  const resolvedCwd = await safeRealpath(cwd);
  if (!resolvedCwd) return [];

  const seen = new Set<string>();
  const collected: AncestorReqwsRoot[] = [];
  const logicalCwd = resolve(cwd);
  await collectAncestorRootsFrom(logicalCwd, resolvedCwd, seen, collected);
  if (logicalCwd !== resolvedCwd) {
    await collectAncestorRootsFrom(resolvedCwd, resolvedCwd, seen, collected);
  }
  return collected.toReversed();
}

function extractManagedOrFullContent(raw: string): string {
  const startIdx = raw.indexOf(REQWS_AUTO_START);
  if (startIdx !== -1) {
    const bodyStart = startIdx + REQWS_AUTO_START.length;
    const endIdx = raw.indexOf(REQWS_AUTO_END, bodyStart);
    if (endIdx !== -1) {
      const managed = raw.slice(bodyStart, endIdx).trim();
      return managed;
    }
  }
  return raw.trim();
}

function splitMarkdownSections(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if ((line.startsWith("## ") || line.startsWith("### ")) && current.length > 0) {
      const chunk = current.join("\n").trim();
      if (chunk) sections.push(chunk);
      current = [line];
    } else {
      current.push(line);
    }
  }
  const tail = current.join("\n").trim();
  if (tail) sections.push(tail);
  return sections;
}

function mergeDeduplicatedSections(documents: readonly string[]): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const doc of documents) {
    for (const section of splitMarkdownSections(doc)) {
      if (seen.has(section)) continue;
      seen.add(section);
      kept.push(section);
    }
  }
  return kept.join("\n\n").trim();
}

function truncateUtf8Safe(text: string, maxBytes: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { content: text, truncated: false };
  }
  const noticeBytes = Buffer.byteLength(WORKSPACE_CONSTRAINTS_TRUNCATED_NOTICE, "utf8");
  const budget = Math.max(0, maxBytes - noticeBytes);
  let bytes = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  const trimmed = text.slice(0, endIndex).trimEnd();
  return {
    content: trimmed + WORKSPACE_CONSTRAINTS_TRUNCATED_NOTICE,
    truncated: true,
  };
}

export async function readReqwsWorkspaceDocuments(
  roots: readonly AncestorReqwsRoot[],
): Promise<Map<string, string>> {
  const documents = new Map<string, string>();
  for (const { rootDir } of roots) {
    const path = join(rootDir, WORKSPACE_AGENTS_FILE);
    try {
      const content = extractManagedOrFullContent(await readFile(path, "utf8"));
      if (content) documents.set(path, content);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return documents;
}

export function mergeReqwsWorkspaceDocuments(
  documents: ReadonlyMap<string, string>,
): AncestorReqwsConstraints | null {
  const sourcePaths = [...documents.keys()];
  const primaryAgentsPath = sourcePaths.at(-1);
  if (!primaryAgentsPath) return null;

  const merged = mergeDeduplicatedSections([...documents.values()]);
  if (!merged) return null;

  const { content, truncated } = truncateUtf8Safe(merged, MAX_WORKSPACE_CONSTRAINTS_BYTES);
  const hashInput = `${sourcePaths.join("\n")}\n---\n${content}`;

  return {
    rootDir: dirname(primaryAgentsPath),
    agentsPath: primaryAgentsPath,
    sourcePaths,
    content,
    fingerprint: createHash("sha256").update(hashInput).digest("hex"),
    truncated,
  };
}

export async function readReqwsWorkspaceConstraints(
  roots: readonly AncestorReqwsRoot[],
): Promise<AncestorReqwsConstraints | null> {
  return mergeReqwsWorkspaceDocuments(await readReqwsWorkspaceDocuments(roots));
}

export async function resolveAncestorReqwsConstraints(
  cwd: string,
): Promise<AncestorReqwsConstraints | null> {
  return readReqwsWorkspaceConstraints(await resolveAncestorReqwsRoots(cwd));
}
