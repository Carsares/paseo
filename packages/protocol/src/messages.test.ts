import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  getMainPriorModeIdFromLabels,
  isMainControlAgent,
  isMainControlAgentLabels,
  MAIN_PRIOR_MODE_ID_LABEL,
  resolveAgentHierarchyDepth,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "./agent-labels.js";
import {
  AgentTimelineItemPayloadSchema,
  SendAgentMessageRequestSchema,
  FileExplorerRequestSchema,
  PaseoWorktreeArchiveRequestSchema,
  parseServerInfoStatusPayload,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WorkspaceProjectDescriptorPayloadSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

describe("workspace topic, read state and todo requests", () => {
  const context = { workspaceId: "ws-1", mainAgentId: "main-1" };
  const topic = { ...context, topicKey: "topic-1" };
  const todo = { workspaceId: context.workspaceId, todoId: "todo-1" };
  const requestId = "req-1";
  const reply = {
    type: "workspace.topic.reply.request",
    ...topic,
    requestId,
    clientMessageId: "reply-1",
    text: "Any update?",
  };
  const decisionRequest = {
    type: "workspace.topic.decide.request",
    ...topic,
    requestId,
    clientMessageId: "decide-1",
    taskId: "task-1",
  };

  test.each([
    reply,
    { ...reply, rootPromptPreview: "Inspect startup" },
    {
      ...decisionRequest,
      resolutionKind: "durable_item",
      durableItemRequestId: "item-1",
      expectedRevision: 0,
      decision: "approve",
      dispatchFollowup: false,
    },
    {
      ...decisionRequest,
      resolutionKind: "task_blocking_question",
      note: "Keep the existing default.",
    },
    { type: "workspace.topic.list_entries.request", requestId, ...context },
    { type: "workspace.topic_read.get_state.request", requestId, ...context },
    { type: "workspace.topic_read.mark.request", requestId, ...topic, mode: "unread", seq: -1 },
    { type: "workspace.topic_read.mark_all.request", requestId, epoch: null },
    {
      type: "workspace.topic_read.resolve_confirmation.request",
      requestId,
      ...context,
      entryId: "main-output:message:output-1",
    },
    { type: "workspace.todo.list.request", requestId, statusFilter: "pending" },
    { type: "workspace.todo.upsert.request", requestId, ...todo, title: "Review", dueAt: null },
    {
      type: "workspace.todo.set_status.request",
      requestId,
      ...todo,
      expectedRevision: 0,
      checklistItemId: "check-1",
      checklistCompleted: false,
    },
    { type: "workspace.todo.delete.request", requestId, ...todo },
  ])("accepts $type with top-level parameters", (request) => {
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  });

  test("rejects nested request parameters and invalid route modes", () => {
    const { type, ...payload } = reply;
    expect(SessionInboundMessageSchema.safeParse({ type, payload }).success).toBe(false);
    expect(SessionInboundMessageSchema.safeParse({ ...reply, routeMode: "remote" }).success).toBe(
      false,
    );
  });

  test.each([
    { clientMessageId: "" },
    { resolutionKind: "unknown" },
    { expectedRevision: -1 },
    { decision: "skip" },
  ])("rejects invalid topic decision parameters %j", (overrides) => {
    const request = {
      ...decisionRequest,
      resolutionKind: "durable_item",
      durableItemRequestId: "item-1",
      expectedRevision: 0,
      decision: "approve",
      ...overrides,
    };
    expect(SessionInboundMessageSchema.safeParse(request).success).toBe(false);
  });

  test("keeps the new wire schemas free of transforms, catch values and preprocessing", () => {
    function assertStructuralSchema(node: unknown) {
      if (node instanceof z.ZodType) {
        expect(["transform", "catch", "pipe"]).not.toContain(node.def.type);
        assertStructuralSchema(node.def);
      } else if (node !== null && typeof node === "object") {
        for (const child of Object.values(node)) {
          assertStructuralSchema(child);
        }
      }
    }

    const schemas = [
      ...SessionInboundMessageSchema.options,
      ...SessionOutboundMessageSchema.options,
    ];
    for (const schema of schemas) {
      const type = schema instanceof z.ZodObject ? schema.shape.type?.value : undefined;
      if (
        typeof type === "string" &&
        /^workspace\.(topic\.(reply|list_entries|thread|decide|anchor)\.|topic_read\.|todo\.|tasks\.updated$|durable_item\.updated$)/.test(
          type,
        )
      ) {
        assertStructuralSchema(schema);
      }
    }
  });
});

describe("main control autopilot protocol compatibility", () => {
  const workspace = { workspaceId: "ws-1" };
  const topic = { ...workspace, topicKey: "task:T-1" };
  const pausedState = {
    ...topic,
    status: "paused" as const,
    pauseReason: "manual_pause" as const,
    inherited: false,
    requestedTopicKey: topic.topicKey,
    pausePending: false,
    supported: true,
  };

  test.each(["pause", "resume", "prepare"] as const)("accepts the %s RPC request", (action) => {
    const request = {
      type: "main_control.update_autopilot.request",
      ...topic,
      requestId: "request-1",
      action,
    };

    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  });

  test("accepts the workspace read and subscription requests", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "main_control.get_autopilot.request",
        ...workspace,
        requestId: "request-1",
      }),
    ).toEqual({
      type: "main_control.get_autopilot.request",
      ...workspace,
      requestId: "request-1",
    });
    expect(
      SessionInboundMessageSchema.parse({
        type: "main_control.autopilot.subscribe.request",
        requestId: "request-2",
      }),
    ).toEqual({
      type: "main_control.autopilot.subscribe.request",
      requestId: "request-2",
    });
  });

  test("accepts pause and resume responses plus the confirmed status push", () => {
    const messages = [
      {
        type: "main_control.update_autopilot.response",
        payload: { requestId: "request-1", state: pausedState, error: null },
      },
      {
        type: "main_control.update_autopilot.response",
        payload: { requestId: "request-2", state: { ...topic, status: "active" }, error: null },
      },
      {
        type: "main_control.autopilot.changed",
        payload: { ...pausedState, subscriptionId: "subscription-1" },
      },
      {
        type: "main_control.autopilot.subscribe.response",
        payload: { requestId: "request-3", subscriptionId: "subscription-1" },
      },
    ];

    for (const message of messages) {
      expect(SessionOutboundMessageSchema.parse(message)).toEqual(message);
    }
  });

  test("accepts old-shaped responses with omitted optional state fields", () => {
    const oldState = { ...workspace, status: "active" as const };
    const response = {
      type: "main_control.get_autopilot.response",
      payload: { requestId: "request-1", state: oldState, error: null },
    };

    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
    const rejection = {
      type: "main_control.update_autopilot.response",
      payload: { requestId: "request-2", state: null, error: "Old server rejection" },
    };
    expect(SessionOutboundMessageSchema.parse(rejection)).toEqual(rejection);
  });

  test("accepts structured reasons on state, observation, and a rejected update", () => {
    const state = {
      ...workspace,
      status: "off",
      supported: false,
      unavailableReason: "workspace_not_topic",
    };
    const messages = [
      {
        type: "main_control.get_autopilot.response",
        payload: { requestId: "request-1", state, error: null },
      },
      {
        type: "main_control.autopilot.changed",
        payload: { ...state, subscriptionId: "subscription-1" },
      },
      {
        type: "main_control.update_autopilot.response",
        payload: {
          requestId: "request-2",
          state: null,
          error: "Main Control is unavailable.",
          unavailableReason: "main_control_unavailable",
        },
      },
      {
        type: "main_control.autopilot.changed",
        payload: {
          ...workspace,
          status: "off",
          supported: false,
          canPrepare: true,
          unavailableReason: "main_control_unavailable",
          topicStopKeys: ["task:T-1"],
          subscriptionId: "subscription-1",
        },
      },
    ];
    for (const message of messages) {
      expect(SessionOutboundMessageSchema.parse(message)).toEqual(message);
    }
  });
});

function workspaceDescriptor(overrides: Record<string, unknown> = {}) {
  return {
    id: "ws-1",
    projectId: "remote:github.com/acme/app",
    projectDisplayName: "acme/app",
    projectRootPath: "/repo/app",
    workspaceDirectory: "/repo/app",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "app",
    status: "done",
    activityAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

function fetchWorkspacesResponse(workspace: Record<string, unknown>) {
  return {
    type: "fetch_workspaces_response",
    payload: {
      requestId: "req-1",
      entries: [workspace],
      pageInfo: {
        nextCursor: null,
        prevCursor: null,
        hasMore: false,
      },
    },
  };
}

describe("project icon message security", () => {
  test("rejects URL sources at the daemon boundary", () => {
    const parsed = SessionInboundMessageSchema.safeParse({
      type: "project.icon.set.request",
      projectId: "project-1",
      source: { type: "url", url: "http://127.0.0.1/private" },
      requestId: "request-1",
    });

    expect(parsed.success).toBe(false);
  });
});

describe("project icon revision compatibility", () => {
  const project = {
    projectId: "project-1",
    projectDisplayName: "Project",
    projectRootPath: "/repo/project",
    projectKind: "git" as const,
  };

  test("accepts an old project snapshot without an effective icon revision", () => {
    expect(WorkspaceProjectDescriptorPayloadSchema.parse(project)).toEqual(project);
  });

  test("accepts an effective icon revision on a new project snapshot", () => {
    expect(
      WorkspaceProjectDescriptorPayloadSchema.parse({
        ...project,
        projectIconRevision: "automatic:none:v1",
      }),
    ).toEqual({ ...project, projectIconRevision: "automatic:none:v1" });
  });
});

describe("workspace descriptor message compatibility", () => {
  test("old-shaped fetch_workspaces_response without project still parses", () => {
    const parsed = SessionOutboundMessageSchema.parse(
      fetchWorkspacesResponse(workspaceDescriptor()),
    );

    expect(parsed.type).toBe("fetch_workspaces_response");
    if (parsed.type !== "fetch_workspaces_response") {
      throw new Error("Expected fetch_workspaces_response");
    }
    expect(parsed.payload.entries[0]?.project).toBeUndefined();
  });

  test("new-shaped fetch_workspaces_response with project placement parses", () => {
    const parsed = SessionOutboundMessageSchema.parse(
      fetchWorkspacesResponse(
        workspaceDescriptor({
          project: {
            projectKey: "remote:github.com/acme/app",
            projectName: "acme/app",
            checkout: {
              cwd: "/repo/app",
              isGit: true,
              currentBranch: "main",
              remoteUrl: "https://github.com/acme/app.git",
              worktreeRoot: "/repo/app",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          },
        }),
      ),
    );

    expect(parsed.type).toBe("fetch_workspaces_response");
    if (parsed.type !== "fetch_workspaces_response") {
      throw new Error("Expected fetch_workspaces_response");
    }
    expect(parsed.payload.entries[0]?.project).toEqual({
      projectKey: "remote:github.com/acme/app",
      projectName: "acme/app",
      checkout: {
        cwd: "/repo/app",
        isGit: true,
        currentBranch: "main",
        remoteUrl: "https://github.com/acme/app.git",
        worktreeRoot: "/repo/app",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    });
  });

  test("adding project does not narrow existing descriptor fields", () => {
    const parsed = SessionOutboundMessageSchema.parse(
      fetchWorkspacesResponse(
        workspaceDescriptor({
          workspaceDirectory: undefined,
          projectKind: "non_git",
          workspaceKind: "directory",
          gitRuntime: null,
          githubRuntime: null,
          project: {
            projectKey: "/repo/local",
            projectName: "local",
            checkout: {
              cwd: "/repo/local",
              isGit: false,
              currentBranch: null,
              remoteUrl: null,
              worktreeRoot: null,
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          },
        }),
      ),
    );

    expect(parsed.type).toBe("fetch_workspaces_response");
    if (parsed.type !== "fetch_workspaces_response") {
      throw new Error("Expected fetch_workspaces_response");
    }
    expect(parsed.payload.entries[0]).toMatchObject({
      projectKind: "non_git",
      workspaceKind: "directory",
      workspaceDirectory: "/repo/app",
      gitRuntime: null,
      githubRuntime: null,
    });
  });
});

describe("provider usage list message contract", () => {
  test("accepts the usage list request as a namespaced correlated RPC", () => {
    const parsed = SessionInboundMessageSchema.parse({
      type: "provider.usage.list.request",
      requestId: "usage-1",
    });

    expect(parsed).toEqual({
      type: "provider.usage.list.request",
      requestId: "usage-1",
    });
  });

  test("accepts new providers and new usage windows as normalized data", () => {
    const parsed = SessionOutboundMessageSchema.parse({
      type: "provider.usage.list.response",
      payload: {
        requestId: "usage-2",
        fetchedAt: "2026-06-19T00:00:00.000Z",
        providers: [
          {
            providerId: "glm",
            displayName: "GLM coding plan",
            status: "available",
            planLabel: "GLM coding plan",
            fetchedAt: "2026-06-19T00:00:00.000Z",
            windows: [
              {
                id: "biweekly",
                label: "Biweekly",
                usedPct: 23,
                remainingPct: 77,
                resetsAt: "2026-07-03T00:00:00.000Z",
                tone: "ok",
              },
            ],
            balances: [
              {
                id: "credits",
                label: "Credits",
                remaining: 120,
                unit: "credits",
              },
            ],
            details: [{ id: "region", label: "Region", value: "US" }],
            error: null,
          },
        ],
      },
    });

    expect(parsed.type).toBe("provider.usage.list.response");
    if (parsed.type !== "provider.usage.list.response") {
      throw new Error("Expected provider.usage.list.response");
    }
    expect(parsed.payload.providers[0]?.providerId).toBe("glm");
    expect(parsed.payload.providers[0]?.windows[0]?.label).toBe("Biweekly");
  });

  test("keeps protocol numbers strict after API boundary normalization", () => {
    const parsed = SessionOutboundMessageSchema.safeParse({
      type: "provider.usage.list.response",
      payload: {
        requestId: "usage-3",
        fetchedAt: "2026-06-19T00:00:00.000Z",
        providers: [
          {
            providerId: "claude",
            displayName: "Claude",
            status: "available",
            planLabel: "Max 20x",
            windows: [
              {
                id: "session",
                label: "Session",
                usedPct: "7",
              },
            ],
          },
        ],
      },
    });

    expect(parsed.success).toBe(false);
  });
});

describe("diagnostics message contract", () => {
  test("accepts the diagnostics request as a simple namespaced RPC", () => {
    const parsed = SessionInboundMessageSchema.parse({
      type: "diagnostics.request",
      requestId: "diag-1",
    });

    expect(parsed).toEqual({
      type: "diagnostics.request",
      requestId: "diag-1",
    });
  });

  test("accepts a copyable diagnostics response", () => {
    const parsed = SessionOutboundMessageSchema.parse({
      type: "diagnostics.response",
      payload: {
        requestId: "diag-2",
        diagnostic: "Paseo diagnostics\n  Status: ok",
      },
    });

    expect(parsed.type).toBe("diagnostics.response");
    if (parsed.type !== "diagnostics.response") {
      throw new Error("Expected diagnostics.response");
    }
    expect(parsed.payload.diagnostic).toContain("Status: ok");
  });
});

describe("agent detach RPC", () => {
  test("parses the namespaced detach request", () => {
    const parsed = SessionInboundMessageSchema.parse({
      type: "agent.detach.request",
      agentId: "child-agent",
      requestId: "req-detach",
    });

    expect(parsed).toEqual({
      type: "agent.detach.request",
      agentId: "child-agent",
      requestId: "req-detach",
    });
  });

  test("parses the namespaced detach response", () => {
    const parsed = SessionOutboundMessageSchema.parse({
      type: "agent.detach.response",
      payload: {
        requestId: "req-detach",
        agentId: "child-agent",
        accepted: true,
        error: null,
      },
    });

    expect(parsed.type).toBe("agent.detach.response");
  });

  test("parses the agentDetach server feature gate", () => {
    const parsed = parseServerInfoStatusPayload({
      status: "server_info",
      serverId: "srv-test",
      features: {
        agentDetach: true,
      },
    });

    if (!parsed) {
      throw new Error("Expected server info payload to parse");
    }
    expect(parsed.features?.agentDetach).toBe(true);
  });

  test("parses the workspace-targeted session import feature gate", () => {
    const parsed = parseServerInfoStatusPayload({
      status: "server_info",
      serverId: "srv-test",
      features: {
        importSessionWorkspaceTarget: true,
      },
    });

    if (!parsed) {
      throw new Error("Expected server info payload to parse");
    }
    expect(parsed.features?.importSessionWorkspaceTarget).toBe(true);
  });

  test("parses the session import search feature gate", () => {
    const parsed = parseServerInfoStatusPayload({
      status: "server_info",
      serverId: "srv-test",
      features: {
        importSessionSearch: true,
      },
    });

    if (!parsed) {
      throw new Error("Expected server info payload to parse");
    }
    expect(parsed.features?.importSessionSearch).toBe(true);
  });
});

describe("agent move to workspace RPC", () => {
  test.each([{}, { idempotencyKey: "move-1" }])(
    "parses a move request with optional fields %j",
    (optionalFields) => {
      const request = {
        type: "agent.move_to_workspace.request",
        agentId: "child-agent",
        requestId: "req-move",
        ...optionalFields,
      };

      expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
    },
  );

  test.each([
    { accepted: true, workspaceId: "ws-1", error: null },
    { accepted: false, workspaceId: null, error: "Agent cannot move" },
  ])("parses a move response with accepted=$accepted", (result) => {
    const response = {
      type: "agent.move_to_workspace.response",
      payload: { requestId: "req-move", agentId: "child-agent", ...result },
    };

    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  });

  test("parses server info with and without the move feature flag", () => {
    const serverInfo = { status: "server_info", serverId: "srv-test" };

    expect(
      parseServerInfoStatusPayload({ ...serverInfo, features: { agentMoveToWorkspace: true } })
        ?.features?.agentMoveToWorkspace,
    ).toBe(true);
    expect(parseServerInfoStatusPayload(serverInfo)).toMatchObject(serverInfo);
  });
});

describe("agent hierarchy control RPCs", () => {
  test.each([
    { type: "agent.set_main.request", enabled: false },
    { type: "agent.set_parent.request", parentAgentId: "parent-agent" },
  ])("parses $type through the session union", (fields) => {
    const request = { agentId: "agent-1", requestId: "req-1", ...fields };

    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
    expect(
      SessionInboundMessageSchema.safeParse({ ...request, requestId: undefined }).success,
    ).toBe(false);
  });

  test.each([
    {
      type: "agent.set_main.response",
      payload: { accepted: true, enabled: false, workspaceId: null, error: null },
    },
    {
      type: "agent.set_parent.response",
      payload: { accepted: false, parentAgentId: null, error: "Parent unavailable" },
    },
  ])("parses $type through both outbound validators", ({ type, payload }) => {
    const response = {
      type,
      payload: { agentId: "agent-1", requestId: "req-1", ...payload },
    };
    const envelope = { type: "session", message: response };

    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
    expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
  });

  test("parses server info with and without the hierarchy control feature flag", () => {
    const serverInfo = { status: "server_info", serverId: "srv-test" };
    const withFeature = { ...serverInfo, features: { agentHierarchyControl: true } };

    expect(parseServerInfoStatusPayload(withFeature)?.features?.agentHierarchyControl).toBe(true);
    expect(parseServerInfoStatusPayload(serverInfo)).toMatchObject(serverInfo);
    expect(
      parseServerInfoStatusPayload(serverInfo)?.features?.agentHierarchyControl,
    ).toBeUndefined();
    const envelope = { type: "session", message: { type: "status", payload: withFeature } };
    expect(validateWSOutboundMessage(envelope)).toMatchObject({ success: true, data: envelope });
  });
});

describe("agent hierarchy labels", () => {
  test("recognizes the main control role only when the workspace role matches", () => {
    expect(isMainControlAgentLabels({ [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE })).toBe(true);
    expect(isMainControlAgentLabels(undefined)).toBe(false);
    expect(isMainControlAgent({ labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE } })).toBe(
      true,
    );
    expect(isMainControlAgent({ labels: { [WORKSPACE_ROLE_LABEL]: "worker" } })).toBe(false);
    expect(isMainControlAgent({ labels: null })).toBe(false);
  });

  test("reads a trimmed prior mode ID and ignores blank or invalid labels", () => {
    expect(getMainPriorModeIdFromLabels({ [MAIN_PRIOR_MODE_ID_LABEL]: "  default  " })).toBe(
      "default",
    );
    expect(getMainPriorModeIdFromLabels({ [MAIN_PRIOR_MODE_ID_LABEL]: "   " })).toBeNull();
    expect(getMainPriorModeIdFromLabels({ [MAIN_PRIOR_MODE_ID_LABEL]: 42 })).toBeNull();
    expect(getMainPriorModeIdFromLabels(undefined)).toBeNull();
  });

  test("counts parent links and stops at the hop limit", () => {
    const parents = new Map([
      ["child", "root"],
      ["grandchild", "child"],
    ]);
    const getParentId = (id: string) => parents.get(id);

    expect(resolveAgentHierarchyDepth("root", getParentId)).toBe(0);
    expect(resolveAgentHierarchyDepth("child", getParentId)).toBe(1);
    expect(resolveAgentHierarchyDepth("grandchild", getParentId)).toBe(2);
    expect(resolveAgentHierarchyDepth("grandchild", getParentId, 1)).toBe(1);
    expect(resolveAgentHierarchyDepth("0", (id) => String(Number(id) + 1))).toBe(10);
  });

  test("stops before counting an agent twice in a cycle", () => {
    const getParentId = (id: string) => (id === "first" ? "second" : "first");

    expect(resolveAgentHierarchyDepth("first", getParentId)).toBe(1);
    expect(resolveAgentHierarchyDepth("self", () => "self")).toBe(0);
    expect(resolveAgentHierarchyDepth("self", () => " self ")).toBe(0);
    expect(resolveAgentHierarchyDepth("root", () => "")).toBe(0);
    expect(resolveAgentHierarchyDepth("root", () => "   ")).toBe(0);
  });
});

describe("agent setting action responses", () => {
  test("parses optional provider notices on mode and thinking responses", () => {
    const mode = SessionOutboundMessageSchema.parse({
      type: "set_agent_mode_response",
      payload: {
        requestId: "req-mode",
        agentId: "agent-1",
        accepted: true,
        error: null,
        notice: {
          type: "info",
          message: "This change applies next turn.",
        },
      },
    });
    const thinking = SessionOutboundMessageSchema.parse({
      type: "set_agent_thinking_response",
      payload: {
        requestId: "req-thinking",
        agentId: "agent-1",
        accepted: true,
        error: null,
      },
    });

    expect(mode.type).toBe("set_agent_mode_response");
    if (mode.type !== "set_agent_mode_response") {
      throw new Error("Expected set_agent_mode_response");
    }
    expect(mode.payload.notice).toEqual({
      type: "info",
      message: "This change applies next turn.",
    });
    expect(thinking.type).toBe("set_agent_thinking_response");
    if (thinking.type !== "set_agent_thinking_response") {
      throw new Error("Expected set_agent_thinking_response");
    }
    expect(thinking.payload.notice).toBeUndefined();
  });
});

describe("file explorer request compatibility", () => {
  test("acceptBinary is optional for old clients and accepted for new clients", () => {
    expect(
      FileExplorerRequestSchema.parse({
        type: "file_explorer_request",
        cwd: "/repo/app",
        path: "image.png",
        mode: "file",
        requestId: "req-old",
      }),
    ).toEqual({
      type: "file_explorer_request",
      cwd: "/repo/app",
      path: "image.png",
      mode: "file",
      requestId: "req-old",
    });

    expect(
      FileExplorerRequestSchema.parse({
        type: "file_explorer_request",
        cwd: "/repo/app",
        path: "image.png",
        mode: "file",
        requestId: "req-new",
        acceptBinary: true,
      }),
    ).toMatchObject({
      type: "file_explorer_request",
      requestId: "req-new",
      acceptBinary: true,
    });
  });
});

describe("paseo worktree archive request compatibility", () => {
  test("omitted scope defaults to workspace", () => {
    const parsed = PaseoWorktreeArchiveRequestSchema.parse({
      type: "paseo_worktree_archive_request",
      worktreePath: "/repo/app",
      requestId: "req-old-scope",
    });
    expect(parsed.scope).toBe("workspace");
  });

  test("scope worktree parses", () => {
    const parsed = PaseoWorktreeArchiveRequestSchema.parse({
      type: "paseo_worktree_archive_request",
      worktreePath: "/repo/app",
      scope: "worktree",
      requestId: "req-worktree-scope",
    });
    expect(parsed.scope).toBe("worktree");
  });

  test("unknown extra field is still accepted", () => {
    const parsed = PaseoWorktreeArchiveRequestSchema.parse({
      type: "paseo_worktree_archive_request",
      worktreePath: "/repo/app",
      requestId: "req-extra",
      extraField: "ignored",
    });
    expect(parsed).not.toHaveProperty("extraField");
    expect(parsed.scope).toBe("workspace");
  });
});

describe("daemon update messages", () => {
  test("daemon update progress is a scoped outbound message", () => {
    const parsed = SessionOutboundMessageSchema.parse({
      type: "daemon.update.progress",
      payload: {
        requestId: "update-1",
        phase: "installing",
      },
    });

    expect(parsed).toEqual({
      type: "daemon.update.progress",
      payload: {
        requestId: "update-1",
        phase: "installing",
      },
    });
  });
});

describe("viewed timeline subscription messages", () => {
  test("carries a cursor per chat and a freshness answer per chat", () => {
    const cursors = { "agent-a": { epoch: "epoch-1", seq: 42 } };
    const timelines = { "agent-a": "current", "agent-b": "behind" };

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-a"],
        requestId: "timeline-subscription-2",
        cursors,
      }),
    ).toMatchObject({ cursors });
    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.timeline.set_subscription.response",
        payload: { agentIds: ["agent-a"], requestId: "timeline-subscription-2", timelines },
      }),
    ).toMatchObject({ payload: { timelines } });
  });

  test("parses a complete viewed-agent set and its acknowledgement", () => {
    const request = SessionInboundMessageSchema.parse({
      type: "agent.timeline.set_subscription.request",
      agentIds: ["agent-a", "agent-b"],
      requestId: "timeline-subscription-1",
    });
    const response = SessionOutboundMessageSchema.parse({
      type: "agent.timeline.set_subscription.response",
      payload: {
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-subscription-1",
      },
    });

    expect({ request, response }).toEqual({
      request: {
        type: "agent.timeline.set_subscription.request",
        agentIds: ["agent-a", "agent-b"],
        requestId: "timeline-subscription-1",
      },
      response: {
        type: "agent.timeline.set_subscription.response",
        payload: {
          agentIds: ["agent-a", "agent-b"],
          requestId: "timeline-subscription-1",
        },
      },
    });
  });
});

test("agent messages are an optional semantic payload on existing tool rows", () => {
  const legacy = {
    type: "tool_call",
    callId: "delivery",
    name: "agent_message",
    status: "completed",
    error: null,
    detail: { type: "plain_text", text: "Done" },
  };
  const agentMessage = {
    event: "finished",
    sender: { id: "server::worker", title: "Reviewer" },
    text: "Done",
  };
  expect(AgentTimelineItemPayloadSchema.parse(legacy)).toEqual(legacy);
  expect(AgentTimelineItemPayloadSchema.parse({ ...legacy, agentMessage })).toEqual({
    ...legacy,
    agentMessage,
  });
  expect(
    AgentTimelineItemPayloadSchema.safeParse({
      ...legacy,
      agentMessage: { ...agentMessage, sender: { id: 42 } },
    }).success,
  ).toBe(false);
});

test("user_message timeline items accept an optional forkContext", () => {
  const base = { type: "user_message", text: "Hello", messageId: "msg-1" };
  const withEmpty = { ...base, forkContext: {} };
  const withContext = {
    ...base,
    forkContext: { sourceAgentId: "agent-1", boundaryMessageId: "msg-2" },
  };
  expect(AgentTimelineItemPayloadSchema.parse(base)).toEqual(base);
  expect(AgentTimelineItemPayloadSchema.parse(withEmpty)).toEqual(withEmpty);
  expect(AgentTimelineItemPayloadSchema.parse(withContext)).toEqual(withContext);
  expect(
    AgentTimelineItemPayloadSchema.safeParse({ ...base, forkContext: { sourceAgentId: 1 } })
      .success,
  ).toBe(false);
  expect(
    validateWSOutboundMessage({
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-2",
          timestamp: "2026-11-19T00:00:00.000Z",
          event: {
            type: "timeline",
            provider: "claude",
            item: withContext,
            timestamp: "2026-11-19T00:00:00.000Z",
            seq: 1,
            epoch: "epoch-1",
          },
        },
      },
    }).success,
  ).toBe(true);
});

test.each(["all", "base", "uncommitted"] as const)(
  "preserves %s review attachments while ignoring unknown attachments",
  (mode) => {
    const attachment = {
      type: "review",
      mimeType: "application/paseo-review",
      cwd: "/repo",
      mode,
      baseRef: "main",
      comments: [],
    };
    const parsed = SendAgentMessageRequestSchema.parse({
      type: "send_agent_message_request",
      requestId: "review",
      agentId: "agent",
      text: "Review",
      attachments: [{ type: "future_attachment" }, attachment],
    });
    expect(parsed.attachments).toEqual([attachment]);
  },
);

describe("terminal collection protocol compatibility", () => {
  test("accepts released directory observations and their snapshots", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "subscribe_terminals_request",
        cwd: "/repo",
        requestId: "old",
      }),
    ).toMatchObject({ cwd: "/repo" });
    expect(
      SessionOutboundMessageSchema.parse({
        type: "terminals_changed",
        payload: { cwd: "/repo", terminals: [{ id: "terminal", name: "Shell" }] },
      }),
    ).toMatchObject({ payload: { cwd: "/repo" } });
  });
  test("accepts capability-gated host observations and additive metadata", () => {
    expect(
      SessionInboundMessageSchema.parse({ type: "subscribe_terminals_request", requestId: "host" }),
    ).toMatchObject({ requestId: "host" });
    expect(
      SessionOutboundMessageSchema.parse({
        type: "terminals_changed",
        payload: {
          terminals: [
            {
              id: "terminal",
              name: "Shell",
              cwd: "/repo",
              workspaceId: "workspace",
              createdAt: null,
              isScript: true,
            },
          ],
        },
      }),
    ).toMatchObject({ payload: { terminals: [{ isScript: true, createdAt: null }] } });
  });
});

test("keeps parent report negotiation and report status optional on the wire", () => {
  const minimal = { status: "server_info", serverId: "host" };
  const features = {
    agentExplicitParentReports: true,
    agentDirectParentQueuedDelivery: true,
    agentTrackRemoteParentReports: true,
  };
  expect(parseServerInfoStatusPayload(minimal)).not.toBeNull();
  expect(parseServerInfoStatusPayload({ ...minimal, features })?.features).toMatchObject(features);
  const request = {
    type: "agent.finish_reports.pull.request",
    requestId: "pull",
    childAgentId: "child",
    parentAgentId: "parent",
    acknowledged: [],
  };
  expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
  expect(
    SessionInboundMessageSchema.parse({ ...request, includeParentReports: true }),
  ).toHaveProperty("includeParentReports", true);
  const report = { id: "report", title: "Task", prompt: "Ready", event: "finished" };
  const response = {
    type: "agent.finish_reports.pull.response",
    payload: { requestId: "pull", ownsChild: true, reports: [report], error: null },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  const explicit = { ...report, parentReportStatus: "blocked" };
  expect(
    SessionOutboundMessageSchema.parse({
      ...response,
      payload: { ...response.payload, reports: [explicit] },
    }),
  ).toHaveProperty("payload.reports", [explicit]);
});

test("keeps explicit parent report push and confirmation separate from ordinary messages", () => {
  const report = {
    id: "report",
    title: "Task",
    prompt: "Report to parent (completed):\n\nDone",
    event: "finished",
    parentReportStatus: "completed",
  } as const;
  const push = {
    type: "agent.finish_reports.push.request",
    requestId: "push",
    childAgentId: "child",
    parentAgentId: "parent",
    report,
  };
  expect(SessionInboundMessageSchema.parse(push)).toEqual(push);
  expect(
    SessionOutboundMessageSchema.parse({
      type: "agent.finish_reports.push.response",
      payload: { requestId: "push", accepted: true, error: null },
    }),
  ).toMatchObject({ type: "agent.finish_reports.push.response" });
  const confirm = {
    type: "agent.finish_reports.confirm.request",
    requestId: "confirm",
    childAgentId: "child",
    parentAgentId: "parent",
    parentServerId: "parent-host",
    reportId: report.id,
  };
  expect(SessionOutboundMessageSchema.parse(confirm)).toEqual(confirm);
  expect(
    SessionInboundMessageSchema.parse({
      type: "agent.finish_reports.confirm.response",
      payload: {
        requestId: "confirm",
        childAgentId: "child",
        parentAgentId: "parent",
        reportId: report.id,
        accepted: false,
        error: "Parent archived",
      },
    }),
  ).toHaveProperty("payload.accepted", false);
});
