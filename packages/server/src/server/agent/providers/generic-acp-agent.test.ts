import { describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";

const mockState = vi.hoisted(() => ({
  superConstructorOptions: [] as unknown[],
}));

vi.mock("./acp-agent.js", () => ({
  DEFAULT_ACP_CAPABILITIES: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  },
  ACPAgentClient: class ACPAgentClient {
    readonly provider: string;

    constructor(options: unknown) {
      this.provider = "acp";
      mockState.superConstructorOptions.push(options);
    }
  },
}));

import { GenericACPAgentClient } from "./generic-acp-agent.js";

describe("GenericACPAgentClient", () => {
  test("passes the custom command only as defaultCommand", () => {
    const _client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: ["hermes", "acp"],
      env: {
        HERMES_LOG: "info",
      },
    });
    void _client;

    expect(mockState.superConstructorOptions).toEqual([
      {
        provider: "acp",
        logger: expect.any(Object),
        runtimeSettings: {
          env: {
            HERMES_LOG: "info",
          },
        },
        defaultCommand: ["hermes", "acp"],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
          supportsRewindConversation: false,
          supportsRewindFiles: false,
          supportsRewindBoth: false,
        },
        waitForInitialCommands: true,
      },
    ]);
  });
});

test("inherits unattended operation only from an authorized parent and honors explicit narrowing", () => {
  const client = new GenericACPAgentClient({
    command: ["grok", "acp"],
    logger: createTestLogger(),
  });
  const base = {
    provider: "grok",
    parent: { provider: "codex", modeId: "full-access", isUnattended: true },
    requestedMode: undefined,
    availableModes: [
      { id: "plan", label: "Plan" },
      { id: "unattended", label: "Unattended", isUnattended: true },
    ],
    providerOptions: undefined,
    unattended: true,
  };
  expect(client.resolveCreateConfig(base)).toEqual({
    modeId: "unattended",
    providerOptions: { auto_accept: true },
  });
  expect(client.resolveCreateConfig({ ...base, requestedMode: "plan" })).toEqual({
    modeId: "plan",
    providerOptions: { auto_accept: false },
  });
  expect(
    client.resolveCreateConfig({
      ...base,
      parent: { provider: "grok", modeId: "plan", isUnattended: false },
      providerOptions: { auto_accept: true },
    }),
  ).toEqual({ modeId: "plan", providerOptions: { auto_accept: false } });
});
