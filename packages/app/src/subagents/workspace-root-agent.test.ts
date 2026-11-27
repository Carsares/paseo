import {
  PARENT_AGENT_ID_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import {
  canAdoptTabUnderMainAgent,
  createWorkspaceHierarchyTabStateSelector,
  findWorkspaceMainAgentId,
  hasUnarchivedWorkspaceDescendants,
} from "./workspace-root-agent";

type WorkspaceAgentSession = NonNullable<Parameters<typeof findWorkspaceMainAgentId>[0]>;
type Agent = NonNullable<ReturnType<WorkspaceAgentSession["agents"]["get"]>> & {
  status?: string;
  title?: string;
};

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return { id, labels: {}, workspaceId: "workspace", ...overrides };
}

const main = agent("main", { labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE } });
const parent = (id: string) => ({ [PARENT_AGENT_ID_LABEL]: id });
const archivedAt = new Date(10);

function session(...agents: Agent[]): WorkspaceAgentSession {
  return { serverId: "host", agents: new Map(agents.map((value) => [value.id, value])) };
}

describe("workspace hierarchy", () => {
  it("finds only the workspace's unarchived main root", () => {
    const foreign = { ...main, id: "foreign", workspaceId: "other" };
    const archived = { ...main, id: "archived", archivedAt };
    const background = { ...main, id: "background", background: true };
    const child = { ...main, id: "child", labels: { ...main.labels, ...parent("other") } };
    expect(
      findWorkspaceMainAgentId(session(foreign, archived, background, child), "workspace"),
    ).toBeNull();
    expect(
      findWorkspaceMainAgentId(session(foreign, archived, background, child, main), "workspace"),
    ).toBe("main");
  });

  it("only attaches unarchived roots in the same workspace without exceeding three levels", () => {
    const root = agent("root");
    const child = agent("child", { labels: parent("root") });
    const grandchild = agent("grandchild", { labels: parent("child") });
    const check = (
      state: WorkspaceAgentSession,
      agentId = "root",
      mainAgentId: string | null = "main",
    ) => canAdoptTabUnderMainAgent({ session: state, agentId, mainAgentId });
    const state = session(
      main,
      root,
      child,
      { ...grandchild, archivedAt },
      agent("foreign", { workspaceId: "other" }),
    );
    expect(check(state)).toBe(true);
    expect(check(state, "child")).toBe(false);
    expect(check(state, "grandchild")).toBe(false);
    expect(check(state, "main")).toBe(false);
    expect(check(state, "foreign")).toBe(false);
    expect(check(state, "root", null)).toBe(false);
    expect(check(session({ ...main, archivedAt }, root))).toBe(false);
    expect(check(session({ ...main, background: true }, root))).toBe(false);
    expect(check(session(main, { ...root, background: true }))).toBe(false);
    expect(check(session(main, root, child, grandchild))).toBe(false);
  });

  it("warns about unarchived workspace descendants even below an archived parent", () => {
    const child = agent("child", { labels: parent("main"), archivedAt });
    const grandchild = agent("grandchild", { labels: parent("child"), background: true });
    expect(hasUnarchivedWorkspaceDescendants(session(main, child), "main", "workspace")).toBe(
      false,
    );
    expect(
      hasUnarchivedWorkspaceDescendants(session(main, child, grandchild), "main", "workspace"),
    ).toBe(true);
    expect(
      hasUnarchivedWorkspaceDescendants(
        session(main, child, { ...grandchild, workspaceId: "elsewhere" }),
        "main",
        "workspace",
      ),
    ).toBe(false);
  });

  it("memoizes workspace hierarchy tab state across unrelated agent updates", () => {
    const selector = createWorkspaceHierarchyTabStateSelector({
      serverId: "host",
      workspaceId: "workspace",
    });
    const root = agent("root");
    const foreign = agent("foreign", { workspaceId: "other" });
    const firstState = selector({
      sessions: { host: session(main, root, foreign) },
    });
    expect(firstState.mainAgentId).toBe("main");
    expect([...firstState.rootAgentIds]).toEqual(["main", "root"]);
    expect([...firstState.adoptableAgentIds]).toEqual(["root"]);

    // Updating an unrelated field or another workspace returns the exact same reference.
    const unchangedState = selector({
      sessions: {
        host: session(
          { ...main, status: "running", title: "Updated" },
          { ...root, status: "running" },
          { ...foreign, status: "running" },
        ),
      },
    });
    expect(unchangedState).toBe(firstState);

    // Adding a grandchild under root makes root no longer adoptable and yields a new state.
    const child = agent("child", { labels: parent("root") });
    const grandchild = agent("grandchild", { labels: parent("child") });
    const updatedState = selector({
      sessions: { host: session(main, root, child, grandchild) },
    });
    expect(updatedState).not.toBe(firstState);
    expect([...updatedState.adoptableAgentIds]).toEqual([]);
  });
});
