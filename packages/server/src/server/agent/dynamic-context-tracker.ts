import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  formatWorkspaceConstraintsEnvelope,
  mergeReqwsWorkspaceDocuments,
  readReqwsWorkspaceDocuments,
  resolveAncestorReqwsRoots,
} from "./reqws-workspace-constraints.js";

export const DYNAMIC_CONTEXT_HEADER = "[Current Context Updates]";
export const DYNAMIC_CONTEXT_END = "\n[/Current Context Updates]\n\n";

const SECTION_THRESHOLD = 8 * 1024;
const MAIN_CONTROL_SOURCE = "Paseo Main Control instructions";
const DELTA_BUDGET = 16 * 1024;
const ruleFingerprint = z.object({
  digest: z.string(),
  native: z.boolean().optional(),
  injected: z.boolean().optional(),
  sections: z.array(z.tuple([z.string(), z.string()])),
});
const rules = z.array(z.tuple([z.string(), ruleFingerprint]));
const skillFingerprint = z.object({
  path: z.string(),
  description: z.string(),
  digest: z.string(),
});
const baseline = z.object({
  global: rules,
  workspace: rules,
  repository: rules,
  role: rules,
  skills: z.array(z.tuple([z.string(), skillFingerprint])),
});
export type DynamicContextBaseline = z.infer<typeof baseline>;
type RuleFingerprint = z.infer<typeof ruleFingerprint>;
type SkillFingerprint = z.infer<typeof skillFingerprint>;

// A report may deliver the full role before any human turn has sampled files or skills.
// Never create an empty baseline for those sources or send the role through the delta budget.
export function withMainControlFingerprint(
  persisted: unknown,
  main: string,
): DynamicContextBaseline | undefined {
  const parsed = baseline.safeParse(persisted).data;
  if (!parsed) return undefined;
  const role = new Map(parsed.role);
  role.delete(MAIN_CONTROL_SOURCE);
  const refreshed = snapshotRules(new Map([[MAIN_CONTROL_SOURCE, main]]));
  return { ...parsed, role: [...refreshed, ...role] };
}

interface ContextSources {
  cwd: string;
  provider: string;
  env: NodeJS.ProcessEnv;
  role: string;
  daemon: string;
  main: string;
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))
  );
}

async function readText(path: string): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    if (isMissing(error)) return "";
    throw error;
  }
}

async function directoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function repositoryDirectories(cwd: string): Promise<string[]> {
  const directories = [resolve(cwd)];
  for (let dir = directories[0]!; ; dir = dirname(dir)) {
    try {
      await stat(join(dir, ".git"));
      return directories;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parent = dirname(dir);
    if (parent === dir) return directories.slice(0, 1);
    directories.push(parent);
  }
}

function sections(text: string): Map<string, string> {
  const chunks = text.split(/(?=^##[ \t]+)/m);
  const seen = new Map<string, number>();
  const indexed = new Map<string, string>();
  for (const chunk of chunks) {
    const content = chunk.trim();
    if (!content) continue;
    const heading =
      content.startsWith("## ") || content.startsWith("##\t")
        ? content.split("\n", 1)[0]!.trimEnd()
        : "(preamble)";
    const occurrence = (seen.get(heading) ?? 0) + 1;
    seen.set(heading, occurrence);
    indexed.set(occurrence === 1 ? heading : `${heading} (${occurrence})`, content);
  }
  return indexed;
}

async function readRules(paths: string[]): Promise<Map<string, string>> {
  const documents = await Promise.all(
    paths.map(async (path) => [path, await readText(path)] as const),
  );
  return new Map(documents.filter(([, content]) => content));
}

async function readSkills(roots: string[]): Promise<Map<string, SkillFingerprint>> {
  const candidates = await Promise.all(
    [...new Set(roots)].map(async (root) => {
      const entries = await directoryEntries(root);
      return Promise.all(
        entries
          .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(async (entry) => {
            const path = join(root, entry.name, "SKILL.md");
            const content = await readText(path);
            const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
            if (!frontMatter) return;
            let value: unknown;
            try {
              value = parseYaml(frontMatter);
            } catch (error) {
              if (error instanceof Error && error.name === "YAMLParseError") return;
              throw error;
            }
            const parsed = z.object({ name: z.string(), description: z.string() }).safeParse(value);
            if (parsed.success) {
              const { name, description } = parsed.data;
              return { name, path, description, digest: sha256(content) };
            }
          }),
      );
    }),
  );
  const skills = new Map<string, SkillFingerprint>();
  for (const skill of candidates.flat()) {
    if (!skill || skills.has(skill.name)) continue;
    const { name, ...fingerprint } = skill;
    skills.set(name, fingerprint);
  }
  return skills;
}

interface ContextUpdate {
  text: string;
  source: string;
  compact?: string;
  priority?: boolean;
  format?: "main";
  skill?: boolean;
  accept(): void;
}

type RuleDocuments = Map<string, string>;
type RuleBaseline = Map<string, RuleFingerprint>;

function queueRules(
  current: RuleDocuments,
  previous: RuleBaseline,
  accepted: RuleBaseline,
  native: ReadonlySet<string>,
): ContextUpdate[] {
  const updates: ContextUpdate[] = [];
  for (const [source, content] of current) {
    if (!content) continue;
    const old = previous.get(source);
    const digest = sha256(content);
    const nativeRule = native.has(source);
    if (digest === old?.digest && Boolean(old.native) === nativeRule) continue;

    const chunks = sections(content);
    const next: RuleFingerprint = { digest, sections: sectionFingerprints(chunks) };
    if (nativeRule) {
      next.native = true;
      if (old?.injected) next.injected = true;
    } else {
      next.injected = true;
    }
    const accept = () => accepted.set(source, next);
    if (nativeRule) {
      accept();
    } else if (Buffer.byteLength(content) <= SECTION_THRESHOLD) {
      updates.push({
        text: `Replace earlier instructions from ${source} with:\n${content}`,
        source,
        accept,
      });
    } else {
      const prior = new Map(old?.native ? [] : old?.sections);
      updates.push(...queueSections({ source, chunks, prior, accepted, next }));
    }
  }
  for (const [source, old] of previous) {
    if (current.get(source)) continue;
    const accept = () => accepted.delete(source);
    if ((old.native && !old.injected) || native.has(source)) {
      accept();
    } else {
      updates.push({
        text: `Withdraw all earlier instructions from ${source}.`,
        source,
        priority: true,
        accept,
      });
    }
  }
  return updates;
}

interface SectionChanges {
  source: string;
  chunks: Map<string, string>;
  prior: Map<string, string>;
  accepted: RuleBaseline;
  next: RuleFingerprint;
}

function queueSections({ source, chunks, prior, accepted, next }: SectionChanges): ContextUpdate[] {
  const updates: ContextUpdate[] = [];
  const delivered = new Map(prior);
  const pending = new Set<string>();
  function apply(heading: string, digest?: string) {
    if (digest === undefined) delivered.delete(heading);
    else delivered.set(heading, digest);
    pending.delete(heading);
    accepted.set(
      source,
      pending.size ? { digest: "", sections: [...delivered], injected: true } : next,
    );
  }
  for (const [heading, digest] of next.sections) {
    if (digest === prior.get(heading)) continue;
    pending.add(heading);
    updates.push({
      source,
      text: `Apply this section change from ${source}:\n${chunks.get(heading)!}`,
      accept: () => apply(heading, digest),
    });
  }
  for (const heading of prior.keys()) {
    if (chunks.has(heading)) continue;
    pending.add(heading);
    updates.push({
      source,
      text: `Withdraw earlier section: ${heading}\nSource: ${source}`,
      priority: true,
      accept: () => apply(heading),
    });
  }
  if (!pending.size) accepted.set(source, next);
  return updates;
}

function queueSkills(
  current: Map<string, SkillFingerprint>,
  accepted: Map<string, SkillFingerprint>,
): ContextUpdate[] {
  const updates: ContextUpdate[] = [];
  for (const [name, skill] of current) {
    const old = accepted.get(name);
    if (old?.digest === skill.digest && old.path === skill.path) continue;
    const operation = old ? "~updated" : "+added";
    updates.push({
      source: skill.path,
      text: `${operation} ${name} — ${skill.description} (${skill.path})`,
      compact: `${operation} ${name} (${skill.path})`,
      priority: true,
      skill: true,
      accept: () => accepted.set(name, skill),
    });
  }
  for (const [name, skill] of accepted) {
    if (!current.has(name))
      updates.push({
        source: skill.path,
        text: `-removed ${name} (${skill.path})`,
        priority: true,
        skill: true,
        accept: () => accepted.delete(name),
      });
  }
  return updates;
}

const SKILL_NOTICE =
  "Skill changes. Read the current SKILL.md from disk before using an added or updated skill. Stop using removed skills.\n\n";
const OVERFLOW_NOTICE = "Deferred context updates. Read these sources from disk where available:";
const OVERHEAD = Buffer.byteLength(DYNAMIC_CONTEXT_HEADER + "\n" + DYNAMIC_CONTEXT_END);

function updateBytes(text: string): number {
  return Buffer.byteLength(text) + 2;
}

function fitContextUpdates(updates: ContextUpdate[]) {
  const preambleBytes = updates.some(({ skill }) => skill) ? Buffer.byteLength(SKILL_NOTICE) : 0;
  const budget = DELTA_BUDGET - OVERHEAD - preambleBytes;
  const total = updates.reduce((bytes, { text }) => bytes + updateBytes(text), 0);
  const sources = [...new Set(updates.map(({ source }) => source))];
  const noticeBytes = sources.reduce(
    (bytes, source) => bytes + updateBytes(source),
    updateBytes(OVERFLOW_NOTICE),
  );
  const reserved = total > budget ? Math.min(noticeBytes, DELTA_BUDGET / 4) : 0;

  let remaining = budget - reserved;
  const delivered: ContextUpdate[] = [];
  const omitted = new Set<string>();
  const ordered = [
    ...updates.filter(({ priority }) => priority),
    ...updates.filter(({ priority }) => !priority),
  ];
  for (const update of ordered) {
    let text = update.text;
    if (updateBytes(text) > remaining && update.compact) text = update.compact;
    const size = updateBytes(text);
    if (size > remaining) {
      omitted.add(update.source);
      continue;
    }
    remaining -= size;
    delivered.push({ ...update, text });
    update.accept();
  }

  let hintBudget = remaining + reserved - updateBytes(OVERFLOW_NOTICE);
  const hints = [];
  for (const source of omitted) {
    const size = updateBytes(source);
    if (size > hintBudget) continue;
    hints.push(source);
    hintBudget -= size;
  }
  const overflow = omitted.size ? [OVERFLOW_NOTICE, ...hints].join("\n") : "";
  return { delivered, overflow };
}

interface ContextFormatting {
  agentId: string;
  initial: boolean;
  mainEnvelope: string;
  downgradeNotice: boolean;
}

function packContextUpdates(updates: ContextUpdate[]) {
  const { delivered, overflow } = fitContextUpdates(updates);
  const mainEnvelope = delivered.find(({ format }) => format === "main")?.text ?? "";
  const refreshSkills = delivered.some(({ skill }) => skill);
  const entries = delivered.filter(({ format }) => !format).map(({ text }) => text);
  if (overflow) entries.push(overflow);
  const text = entries.join("\n\n");
  const updatesText = text
    ? DYNAMIC_CONTEXT_HEADER +
      "\n" +
      (refreshSkills ? SKILL_NOTICE : "") +
      text +
      DYNAMIC_CONTEXT_END
    : "";
  return { mainEnvelope, refreshSkills, updates: updatesText };
}

async function existingRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function codexNativeGlobalRules(
  current: RuleDocuments,
  sharedPath: string,
  codexHome: string,
): Promise<Set<string>> {
  const nativePaths = [join(codexHome, "AGENTS.override.md"), join(codexHome, "AGENTS.md")];
  const active = nativePaths.find((path) => current.has(path));
  const native = new Set(nativePaths);
  if (active) {
    const [sharedIdentity, activeIdentity] = await Promise.all([
      existingRealpath(sharedPath),
      existingRealpath(active),
    ]);
    if (sharedIdentity && sharedIdentity === activeIdentity) native.add(sharedPath);
  }
  return native;
}

function sectionFingerprints(chunks: Map<string, string>): RuleFingerprint["sections"] {
  return [...chunks].map(([heading, text]) => [heading, sha256(text)]);
}

function snapshotRules(
  current: RuleDocuments,
  native: ReadonlySet<string> = new Set(),
): RuleBaseline {
  const accepted: RuleBaseline = new Map();
  for (const [source, content] of current) {
    if (!content) continue;
    const fingerprint: RuleFingerprint = {
      digest: sha256(content),
      sections: sectionFingerprints(sections(content)),
    };
    if (native.has(source)) fingerprint.native = true;
    accepted.set(source, fingerprint);
  }
  return accepted;
}

export async function resolveDynamicContext(
  sources: ContextSources,
  persisted: unknown,
  formatting: ContextFormatting,
) {
  const { cwd, provider, env } = sources;
  const home = env.HOME || env.USERPROFILE || homedir();
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  const claudeHome = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const sharedGlobalPath = join(home, ".agents", "rules", "AGENTS.md");
  const globalPaths = [sharedGlobalPath];
  const skillRoots = [join(home, ".agents", "skills")];
  const repositoryNames = ["AGENTS.md", "CLAUDE.md"];
  if (provider === "codex") {
    globalPaths.push(join(codexHome, "AGENTS.md"), join(codexHome, "AGENTS.override.md"));
    skillRoots.push(join(codexHome, "skills"));
    repositoryNames.unshift("AGENTS.override.md");
  }
  if (provider === "claude") {
    globalPaths.push(join(claudeHome, "CLAUDE.md"));
    skillRoots.push(join(claudeHome, "skills"));
    repositoryNames.push(".claude/CLAUDE.md", "CLAUDE.local.md");
  }
  const dotSkillDirs = [".agents"];
  if (provider === "claude" || provider === "codex" || provider === "grok")
    dotSkillDirs.unshift("." + provider);
  if (provider === "grok") skillRoots.push(join(home, ".grok", "skills"));
  if (provider === "antigravity") {
    const gemini = join(home, ".gemini");
    const rulesDir = join(gemini, "config", "plugins", "global-rules", "rules");
    const entries = await directoryEntries(rulesDir);
    globalPaths.push(
      join(gemini, "GEMINI.md"),
      ...entries
        .filter((entry) => entry.name.endsWith(".md"))
        .map((entry) => join(rulesDir, entry.name))
        .sort(),
    );
    skillRoots.push(
      join(env.ANTIGRAVITY_HOME || join(gemini, "antigravity-cli"), "skills"),
      join(gemini, "antigravity", "skills"),
      join(gemini, "skills"),
    );
    dotSkillDirs.unshift(".agent", ".gemini", ".antigravity");
    repositoryNames.push("GEMINI.md");
  }
  const directories = await repositoryDirectories(cwd);
  const [workspace, globalRules, repositoryRules, skills] = await Promise.all([
    resolveAncestorReqwsRoots(cwd).then(readReqwsWorkspaceDocuments),
    readRules(globalPaths),
    readRules(directories.flatMap((dir) => repositoryNames.map((name) => join(dir, name)))),
    readSkills([
      ...directories.flatMap((dir) => dotSkillDirs.map((dotDir) => join(dir, dotDir, "skills"))),
      ...skillRoots,
    ]),
  ]);
  const native =
    provider === "codex"
      ? await codexNativeGlobalRules(globalRules, sharedGlobalPath, codexHome)
      : new Set<string>();
  const role = new Map([
    [MAIN_CONTROL_SOURCE, sources.main],
    ["Paseo role prompt", sources.role],
    ["Paseo daemon appended prompt", sources.daemon],
  ]);
  return planContextUpdates(
    { globalRules, workspace, repositoryRules, role, skills, native },
    baseline.safeParse(persisted).data,
    formatting,
  );
}

interface ContextDocuments {
  globalRules: RuleDocuments;
  workspace: RuleDocuments;
  repositoryRules: RuleDocuments;
  role: RuleDocuments;
  skills: Map<string, SkillFingerprint>;
  native: ReadonlySet<string>;
}

function planContextUpdates(
  documents: ContextDocuments,
  previous: DynamicContextBaseline | undefined,
  formatting: ContextFormatting,
) {
  const { globalRules, workspace, repositoryRules, role, skills, native } = documents;
  const global = previous ? new Map(previous.global) : snapshotRules(globalRules, native);
  const ancestor = previous ? new Map(previous.workspace) : snapshotRules(workspace);
  const repository = previous ? new Map(previous.repository) : snapshotRules(repositoryRules);
  const roles = previous ? new Map(previous.role) : snapshotRules(role);
  const deliveredSkills = previous ? new Map(previous.skills) : new Map(skills);

  const packed = previous
    ? packContextUpdates(
        collectContextUpdates(
          documents,
          previous,
          { global, ancestor, repository, roles, deliveredSkills },
          formatting,
        ),
      )
    : {
        mainEnvelope: formatting.initial ? formatting.mainEnvelope : "",
        refreshSkills: false,
        updates: "",
      };
  const merged = !previous && formatting.initial ? mergeReqwsWorkspaceDocuments(workspace) : null;
  const workspaceEnvelope = merged
    ? formatWorkspaceConstraintsEnvelope(formatting.agentId, merged)
    : "";
  const fingerprints: DynamicContextBaseline = {
    global: [...global],
    workspace: [...ancestor],
    repository: [...repository],
    role: [...roles],
    skills: [...deliveredSkills],
  };
  return { ...packed, workspaceEnvelope, previous, fingerprints };
}

interface AcceptedContext {
  global: RuleBaseline;
  ancestor: RuleBaseline;
  repository: RuleBaseline;
  roles: RuleBaseline;
  deliveredSkills: Map<string, SkillFingerprint>;
}

function collectContextUpdates(
  documents: ContextDocuments,
  previous: DynamicContextBaseline,
  accepted: AcceptedContext,
  formatting: ContextFormatting,
): ContextUpdate[] {
  const { globalRules, workspace, repositoryRules, role, skills, native } = documents;
  const roleUpdates = queueRules(role, new Map(previous.role), accepted.roles, new Set());
  const main = roleUpdates.find((update) => update.source === MAIN_CONTROL_SOURCE);
  if (main && formatting.downgradeNotice) {
    main.accept();
    roleUpdates.splice(roleUpdates.indexOf(main), 1);
  } else if (main && main.text.startsWith("Replace earlier")) {
    main.text = formatting.mainEnvelope;
    main.format = "main";
  }
  return [
    ...queueRules(globalRules, new Map(previous.global), accepted.global, native),
    ...queueRules(workspace, new Map(previous.workspace), accepted.ancestor, new Set()),
    ...queueRules(repositoryRules, new Map(previous.repository), accepted.repository, new Set()),
    ...roleUpdates,
    ...queueSkills(skills, accepted.deliveredSkills),
  ];
}
