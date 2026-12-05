import { z } from "zod";
import pino from "pino";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, test, vi } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, createHostChannelTransport } from "@getpaseo/client/node";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { AgentFinishReportSchema } from "@getpaseo/protocol/messages";
import {
  getResidentRoleFromLabels,
  isResidentAgentLabels,
  parentAddressLabels,
  RESIDENT_AGENT_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { AGENT_WORKSPACE_CREATION_ERROR } from "../agent/create-agent/intent.js";
import { REMOTE_HIERARCHY_DEPTH_LABEL } from "../agent/hierarchy-policy.js";
import { AgentTurnStartRejectedError } from "../agent/agent-sdk-types.js";
import { StaleProviderSessionError } from "../agent/stale-provider-session-error.js";
import { createJsonFinishSubscriptionStore } from "../agent/finish-subscriptions/internal/json-store.js";

const cleanup: (() => Promise<unknown>)[] = [];

// These asynchronous failures otherwise disappear into the fixture's silent logger.
// Only completion errors and filesystem metadata belong in CI, never prompts or credentials.
function completionLogger() {
  return pino(
    {
      level: "warn",
      serializers: {
        err: (error) => ({
          type: error.name,
          code: error.code,
          syscall: error.syscall,
          path: typeof error.path === "string" ? basename(error.path) : undefined,
          dest: typeof error.dest === "string" ? basename(error.dest) : undefined,
        }),
      },
    },
    {
      write(line) {
        const record = JSON.parse(line);
        if (
          record.context !== "Failed to dispatch queued agent message" &&
          ![
            "Agent message batch dispatch failed",
            "Retrying finish subscription",
            "Finish subscription failed",
          ].includes(record.msg)
        )
          return;
        console.error("Completion diagnostic", {
          time: record.time,
          message: record.msg,
          agentId: record.agentId,
          messageIds: record.messageIds,
          subscription: record.subscription,
          error: record.err,
        });
      },
    },
  );
}
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function daemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanup.push(() => instance.close());
  return instance;
}
async function api(instance: TestPaseoDaemon) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  await client.connect();
  expect(client.getLastServerInfoMessage()).toMatchObject({ sourceId: "owner" });
  expect(client.getLastServerInfoMessage()).not.toHaveProperty("principalId");
  const paseo = createPaseoApi(client);
  cleanup.push(async () => {
    await paseo.dispose();
    await client.close();
  });
  return { paseo, client };
}
async function seedRemoteChild(
  host: TestPaseoDaemon,
  placement: { id: string; cwd: string },
  parent: AgentAddress,
  title: string,
  options: {
    modeId?: string;
    depth?: number | null;
    reporting?: "explicit" | "auto" | null;
    createdAt?: string;
  } = {},
) {
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const { modeId = "full-access", depth = 1, reporting = "auto" } = options;
  // Model an existing child from before cross-host creation was disabled.
  await host.daemon.agentStorage.upsert({
    id,
    provider: "claude",
    cwd: placement.cwd,
    workspaceId: placement.id,
    title,
    createdAt: options.createdAt ?? timestamp,
    updatedAt: timestamp,
    lastStatus: "closed",
    lastModeId: modeId,
    config: { model: "claude-test", modeId },
    metadata: {},
    persistence: { provider: "claude", sessionId: crypto.randomUUID() },
    labels: {
      ...parentAddressLabels(parent),
      ...(depth === null ? {} : { [REMOTE_HIERARCHY_DEPTH_LABEL]: String(depth) }),
      ...(reporting === null ? {} : { "paseo.parent-reporting": reporting }),
    },
  });
  return { id };
}

async function promptRemoteChild(
  mcp: Client,
  serverId: string,
  agentId: string,
  prompt: string,
  notifyOnFinish = true,
) {
  const response = await mcp.callTool({
    name: "send_agent_prompt",
    arguments: { serverId, agentId, prompt, notifyOnFinish },
  });
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  return response;
}

async function online(paseo: ReturnType<typeof createPaseoApi>): Promise<HostDirectory> {
  let directory!: HostDirectory;
  await expect
    .poll(
      async () => {
        directory = await paseo.hosts.list();
        return directory.hosts[0]?.status;
      },
      { timeout: 15000 },
    )
    .toBe("online");
  return directory;
}

test("routes resident lifecycle requests to the owning workspace and intersects their grants", async () => {
  const b = await daemon({
    agentProfiles: [
      {
        id: "build",
        name: "Build specialist",
        roleSlug: "build",
        provider: "claude",
        model: "claude-test",
        modeId: "full-access",
      },
    ],
  });
  const a = await daemon();
  const origin = await api(a);
  const destination = await api(b);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const workspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const parent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
  });

  async function connectRoute(sessionPermissions?: ["workspace.write"]) {
    const clientId = crypto.randomUUID();
    const originClient = sessionPermissions
      ? createHostClient(`127.0.0.1:${a.port}`, {
          clientId,
          sessionPermissions,
          reconnect: { enabled: false },
        })
      : origin.client;
    if (sessionPermissions) {
      cleanup.push(() => originClient.close());
      await originClient.connect();
    }
    const route = new DaemonClient({
      url: "ws://logical/ws",
      clientId,
      transportFactory: createHostChannelTransport(originClient, serverId, clientId, null),
      reconnect: { enabled: false },
    });
    cleanup.push(() => route.close());
    await route.connect();
    return route;
  }
  const route = await connectRoute();
  expect(route.getLastServerInfoMessage()?.features).toMatchObject({
    agentResidentSpecialists: true,
    agentSessionReset: true,
  });
  const ordinary = await route.createAgent({
    workspaceId: workspace.id,
    config: { provider: "claude", cwd: b.staticDir, modeId: "full-access" },
    labels: { [RESIDENT_AGENT_LABEL]: "true" },
  });
  expect(isResidentAgentLabels(ordinary.labels)).toBe(false);
  await expect(
    route.updateAgent(ordinary.id, { labels: { [RESIDENT_AGENT_LABEL]: "true" } }),
  ).rejects.toThrow("Change agent hierarchy");
  const writer = await connectRoute(["workspace.write"]);
  expect(writer.getLastServerInfoMessage()?.permissions).toEqual(["workspace.write"]);
  await expect(writer.createResidentAgent(parent.id, "build")).rejects.toMatchObject({
    code: "access_denied",
  });
  await expect(writer.resetAgentSession(parent.id)).rejects.toMatchObject({
    code: "access_denied",
  });
  await expect(route.createResidentAgent("missing-parent", "build")).rejects.toThrow(
    "active workspace",
  );
  const { agentId, created } = await route.createResidentAgent(parent.id, "build", {
    role: "Build lead",
  });
  expect(created).toBe(true);
  await expect(route.createResidentAgent(parent.id, "build")).resolves.toEqual({
    agentId,
    created: false,
  });
  const record = await b.daemon.agentStorage.get(agentId);
  expect(record).toMatchObject({ workspaceId: workspace.id, lastStatus: "closed" });
  expect(getResidentRoleFromLabels(record?.labels)).toBe("Build lead");
  await expect(route.refreshAgent(agentId)).resolves.toMatchObject({ status: "agent_refreshed" });
  await route.resetAgentSession(agentId);
  await writer.setAgentResident(agentId, false);
  expect(isResidentAgentLabels((await b.daemon.agentStorage.get(agentId))?.labels)).toBe(false);
  expect(await a.daemon.agentStorage.get(agentId)).toBeNull();

  const storage = b.daemon.agentStorage;
  const manager = b.daemon.agentManager;
  await route.setAgentParent(ordinary.id, parent.id);
  await manager.closeAgent(ordinary.id);
  expect((await storage.get(ordinary.id))?.persistence).toBeTruthy();
  await route.resetAgentSession(ordinary.id);
  expect(await storage.get(ordinary.id)).toMatchObject({ lastStatus: "closed", persistence: null });
  expect(manager.getAgent(ordinary.id)).toBeNull();
  await expect.soft(route.refreshAgent(ordinary.id)).resolves.toMatchObject({
    status: "agent_refreshed",
    agentId: ordinary.id,
  });

  const { agentId: standbyId } = await route.createResidentAgent(parent.id, "build", {
    roleSlug: "standby",
  });
  await writer.setAgentResident(standbyId, false);
  expect(manager.getAgent(standbyId)).toBeNull();
  expect(isResidentAgentLabels((await storage.get(standbyId))?.labels)).toBe(false);
  await expect.soft(route.refreshAgent(standbyId)).resolves.toMatchObject({
    status: "agent_refreshed",
    agentId: standbyId,
  });

  const unsupportedId = crypto.randomUUID();
  await storage.upsert({
    ...record!,
    id: unsupportedId,
    provider: "unregistered-test-provider",
    persistence: null,
  });
  await expect(route.refreshAgent(unsupportedId)).rejects.toMatchObject({
    code: "agent_refresh_failed",
    message: expect.stringContaining(
      "references unavailable provider 'unregistered-test-provider'",
    ),
  });
  const missingId = crypto.randomUUID();
  await expect(route.refreshAgent(missingId)).rejects.toMatchObject({
    code: "agent_refresh_failed",
    message: expect.stringContaining(`Agent not found: ${missingId}`),
  });
});

test("SDK saves unreachable hosts, rejects syntax and preserves source identity without exposing secrets", async () => {
  const a = await daemon();
  const { paseo } = await api(a);
  await expect(paseo.hosts.add({ connection: "ssh://-bad" })).rejects.toMatchObject({
    code: "invalid_connection",
  });
  for (const connection of [
    "alice:example-secret@localhost:6767",
    "not-a-scheme://localhost:6767",
    "localhost/path:6767",
  ]) {
    const failure = await paseo.hosts.add({ connection }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "invalid_connection" });
    expect(String(failure)).not.toContain("example-secret");
    expect((await paseo.hosts.list()).hosts).toEqual([]);
  }
  const saved = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=private-secret",
    label: "Unavailable",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  expect(saved).toMatchObject({
    registrationId: expect.stringMatching(/^hst_/),
    serverId: null,
    label: "Unavailable",
    source: { id: "owner", key: "stable" },
    metadata: { team: "infra" },
    enabled: true,
  });
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("private-secret");
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  expect(
    await paseo.hosts.add({
      connection: "tcp://127.0.0.1:1?password=private-secret",
      label: "Unavailable",
      metadata: { team: "infra" },
      sourceKey: "stable",
    }),
  ).toMatchObject({ registrationId: saved.registrationId, enabled: false, status: "disabled" });
  await expect(
    paseo.hosts.add({ connection: "127.0.0.1:2", sourceKey: "stable" }),
  ).rejects.toMatchObject({ code: "source_conflict" });
  await paseo.hosts.remove(saved.registrationId);
  expect((await paseo.hosts.list()).hosts).toEqual([]);
});

test("ordinary routed APIs isolate scopes and enforce one-hop, disable and origin disposal", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const { paseo } = await api(a);
  const observation = paseo.hosts.observe();
  expect((await observation.ready).hosts).toEqual([]);
  const saved = await paseo.hosts.add({ connection: wire.connection, label: "B" });
  const directory = await online(paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const first = await paseo.hosts.client(serverId);
  const second = await paseo.hosts.client(serverId);
  expect(wire.connections()).toBe(1);
  expect(wire.active()).toBe(1);
  const workspaces = await second.workspaces.list({ subscribe: {} });
  expect(workspaces.entries).toEqual([]);
  await first.dispose();
  expect(wire.active()).toBe(1);
  expect((await second.workspaces.list()).entries).toEqual([]);
  await expect(second.hosts.client(directory.self.serverId)).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  await expect(paseo.hosts.client(serverId)).rejects.toMatchObject({ code: "host_disabled" });
  await paseo.hosts.update(saved.registrationId, { enabled: true });
  await online(paseo);
  await expect
    .poll(
      async () => {
        try {
          return (await second.workspaces.list()).entries.length;
        } catch {
          return -1;
        }
      },
      { timeout: 20000 },
    )
    .toBe(0);
  expect(wire.connections()).toBe(2);
  expect(wire.active()).toBe(1);
  await second.dispose();
  expect(wire.active()).toBe(1);
  await observation.release();
  await paseo.dispose();
});

test("routed report replies use delegated workspace grants and a durable attempt ID", async () => {
  const b = await daemon();
  const a = await daemon();
  const owner = await api(a);
  const destination = await api(b);
  await owner.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(owner.paseo)).hosts[0]!.serverId!;
  const workspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const agent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
  });

  async function connectRoute(origin: DaemonClient) {
    const clientId = crypto.randomUUID();
    const route = new DaemonClient({
      url: "ws://logical/ws",
      clientId,
      transportFactory: createHostChannelTransport(origin, serverId, clientId, null),
      reconnect: { enabled: false },
    });
    cleanup.push(() => route.close());
    await route.connect();
    return route;
  }

  const route = await connectRoute(owner.client);
  expect(route.supportsAgentReportReplyReceipt()).toBe(true);
  const binding = {
    messageId: crypto.randomUUID(),
    reportReplyId: "report:routed",
    reportReplyAttemptId: crypto.randomUUID(),
  };
  expect(await route.sendAgentMessage(agent.id, "Read the report.", binding)).toEqual({
    reportReplyId: binding.reportReplyId,
    reportReplyAttemptId: binding.reportReplyAttemptId,
  });
  const outcome = (client: DaemonClient, attemptId: string) =>
    client.getAgentReportReplyOutcome(
      agent.id,
      binding.messageId,
      binding.reportReplyId,
      attemptId,
    );
  expect(await outcome(route, binding.reportReplyAttemptId)).toBe("accepted");
  expect(await outcome(route, crypto.randomUUID())).toBe("absent");

  const writer = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["workspace.write"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => writer.close());
  await writer.connect();
  const restricted = await connectRoute(writer);
  expect(restricted.supportsAgentReportReplyReceipt()).toBe(false);
  expect(await outcome(restricted, binding.reportReplyAttemptId)).toBe("unknown");
  const ordinary = { ...binding, messageId: crypto.randomUUID() };
  expect(await restricted.sendAgentMessage(agent.id, "Follow up.", ordinary)).toEqual({});
  expect(
    await route.getAgentReportReplyOutcome(
      agent.id,
      ordinary.messageId,
      ordinary.reportReplyId,
      ordinary.reportReplyAttemptId,
    ),
  ).toBe("absent");
});

test("routed authority isolates simultaneous sessions and preserves ordinary permission RPC errors", async () => {
  const b = await daemon();
  const a = await daemon();
  const owner = await api(a);
  await owner.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const directory = await online(owner.paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const viewerClient = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "overlapping",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await viewerClient.connect();
  const viewer = createPaseoApi(viewerClient);
  cleanup.push(async () => {
    await viewer.dispose();
    await viewerClient.close();
  });
  const remote = await viewer.hosts.client(serverId);
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await expect(
    remote.workspaces.create({ source: { kind: "directory", path: b.paseoHome } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  await expect(viewer.hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect((await owner.paseo.hosts.list()).hosts).toHaveLength(1);
  const directClient = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await directClient.connect();
  const direct = createPaseoApi(directClient);
  cleanup.push(async () => {
    await direct.dispose();
    await directClient.close();
  });
  const input = { source: { kind: "directory" as const, path: b.staticDir } };
  const directError = (await direct.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  const remoteError = (await remote.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  expect(directError.code).toBe("access_denied");
  expect(remoteError.code).toBe(directError.code);
  await remote.dispose();
});

test("distinct origin sessions cannot collide through a caller-selected route scope, including terminal binary output", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const remote = await admin.paseo.hosts.client(serverId);
  const workspace = await remote.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const one = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "First",
  });
  const two = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "Second",
  });
  const firstOrigin = await api(a);
  const secondOrigin = await api(a);
  const first = await RoutePeer.open(firstOrigin.client, serverId);
  const second = await RoutePeer.open(secondOrigin.client, serverId);
  await first.subscribeTerminal(one.id);
  await second.subscribeTerminal(two.id);
  expect(wire.connections()).toBe(1);
  first.input("FIRST_ONLY\n");
  second.input("SECOND_ONLY\n");
  await expect.poll(() => first.output()).toContain("FIRST_ONLY");
  await expect.poll(() => second.output()).toContain("SECOND_ONLY");
  expect(first.output()).not.toContain("SECOND_ONLY");
  expect(second.output()).not.toContain("FIRST_ONLY");
  const firstBytes = new Uint8Array([0, 255, 128, 173]);
  const secondBytes = new Uint8Array([173, 128, 255, 0]);
  const paths = await Promise.all([
    first.upload("first.bin", firstBytes),
    second.upload("second.bin", secondBytes),
  ]);
  expect((await readFile(paths[0]!)).equals(firstBytes)).toBe(true);
  expect((await readFile(paths[1]!)).equals(secondBytes)).toBe(true);

  const binary = wire.frames.filter((frame) => frame.binary);
  expect(binary.length).toBeGreaterThan(0);
  expect(binary.every((frame) => decodeHostRouteFrame(frame.bytes) !== null)).toBe(true);
  expect(
    binary.some((frame) => {
      const payload = decodeHostRouteFrame(frame.bytes)!.payload;
      return Buffer.from(payload).equals(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 0,
          payload: "FIRST_ONLY\n",
        }),
      );
    }),
  ).toBe(true);
  const json = wire.frames
    .filter((frame) => !frame.binary)
    .map((frame) => JSON.parse(frame.bytes.toString()));
  expect(json.filter((frame) => frame.type === "hello")).toHaveLength(1);
  expect(json.some((frame) => frame.message?.type === "hosts.link.open.request")).toBe(true);
  expect(
    json.some((frame) => frame.message?.binary === true || frame.message?.payload?.binary === true),
  ).toBe(false);
  await first.close();
  second.input("STILL_SECOND\n");
  await expect.poll(() => second.output()).toContain("STILL_SECOND");
  await second.close();
  await one.kill();
  await two.kill();
  await remote.dispose();
});

import {
  encodeFileTransferFrame,
  FileTransferOpcode,
  decodeHostRouteFrame,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  WSOutboundMessageSchema,
  type SessionOutboundMessage,
  type SessionInboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
class RoutePeer {
  readonly messages: SessionOutboundMessage[] = [];
  readonly bytes: Uint8Array[] = [];
  private slot = -1;
  private detach = () => {};
  private constructor(
    private readonly origin: DaemonClient,
    private readonly routeId: string,
  ) {
    const binary = origin.subscribeHostFrames((frame) => {
      if (frame.routeId === routeId) this.bytes.push(frame.payload);
    });
    const text = origin.subscribeRawMessages((message) => {
      if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId)
        return;
      {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message.payload.data));
        if (frame.type === "session") this.messages.push(frame.message);
      }
    });
    this.detach = () => {
      binary();
      text();
    };
  }
  static async open(origin: DaemonClient, serverId: string) {
    const peer = new RoutePeer(
      origin,
      await origin.openHostRoute(serverId, "same-untrusted-scope"),
    );
    origin.sendHostFrame(
      peer.routeId,
      JSON.stringify({
        type: "hello",
        clientId: "same-untrusted-client",
        clientType: "cli",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      }),
    );
    await expect
      .poll(
        () =>
          peer.messages.filter(
            (message) => message.type === "status" && message.payload.status === "server_info",
          ).length,
      )
      .toBe(1);
    const info = peer.messages.find(
      (message) => message.type === "status" && message.payload.status === "server_info",
    );
    if (info?.type !== "status") throw new Error("Missing routed server info");
    expect(info.payload).toMatchObject({
      sourceId: `route:owner:${origin.getLastServerInfoMessage()!.serverId}:owner`,
    });
    expect(info.payload).not.toHaveProperty("principalId");
    return peer;
  }
  send(message: SessionInboundMessage) {
    this.origin.sendHostFrame(this.routeId, JSON.stringify({ type: "session", message }));
  }
  async subscribeTerminal(terminalId: string) {
    this.send({ type: "subscribe_terminal_request", terminalId, requestId: "same-request" });
    await expect
      .poll(
        () =>
          this.messages.filter((message) => message.type === "subscribe_terminal_response").length,
      )
      .toBe(1);
    const response = this.messages.find(
      (message) => message.type === "subscribe_terminal_response",
    );
    if (response?.type !== "subscribe_terminal_response" || response.payload.slot === null)
      throw new Error("Missing terminal response");
    this.slot = response.payload.slot!;
  }
  input(text: string) {
    this.origin.sendHostFrame(
      this.routeId,
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot: this.slot,
        payload: text,
      }),
    );
  }
  async upload(fileName: string, bytes: Uint8Array) {
    const requestId = "same-upload-request";
    const modifiedAt = new Date().toISOString();
    this.send({
      type: "file.upload.request",
      requestId,
      fileName,
      mimeType: "application/octet-stream",
      size: bytes.length,
      modifiedAt,
    });
    for (const frame of [
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileBegin,
        requestId,
        metadata: {
          mime: "application/octet-stream",
          size: bytes.length,
          encoding: "binary",
          modifiedAt,
          fileName,
        },
      }),
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileChunk, requestId, payload: bytes }),
      encodeFileTransferFrame({ opcode: FileTransferOpcode.FileEnd, requestId }),
    ])
      this.origin.sendHostFrame(this.routeId, frame);
    await expect
      .poll(() => this.messages.some((message) => message.type === "file.upload.response"))
      .toBe(true);
    const response = this.messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response" || !response.payload.file)
      throw new Error("Upload failed");
    return response.payload.file.path;
  }
  output() {
    return this.bytes
      .flatMap((bytes) => {
        const frame = decodeTerminalStreamFrame(bytes);
        return frame?.opcode === TerminalStreamOpcode.Output
          ? [new TextDecoder().decode(frame.payload)]
          : [];
      })
      .join("");
  }
  async close() {
    this.detach();
    this.origin.closeHostRoute(this.routeId);
  }
}

import { mkdir, writeFile, readFile, chmod, stat, mkdtemp, rm, readdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { resolveDaemonVersion } from "../daemon-version.js";

test("identity discovery failures remain inspectable and changing a pinned destination requires explicit replacement", async () => {
  const a = await daemon();
  const b = await daemon();
  const c = await daemon();
  const { paseo } = await api(a);
  const self = await paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
  await expect.poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code).toBe("self_host");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(a.daemon.getServerId());
  await paseo.hosts.remove(self.registrationId);
  const original = await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const bId = (await online(paseo)).hosts[0]!.serverId;
  const duplicate = await paseo.hosts.add({ connection: `ws://127.0.0.1:${b.port}/ws` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1]!.error?.code)
    .toBe("duplicate_host");
  expect((await paseo.hosts.list()).hosts[1]!.serverId).toBe(bId);
  await paseo.hosts.remove(duplicate.registrationId);
  await paseo.hosts.update(original.registrationId, { connection: `127.0.0.1:${c.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code)
    .toBe("server_id_mismatch");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(bId);
  await paseo.hosts.update(original.registrationId, {
    connection: `127.0.0.1:${c.port}`,
    replaceIdentity: true,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(c.daemon.getServerId());
});

test("disabled host configuration and source survive a fresh daemon instance", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-host-restart-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const a = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
  cleanup.push(() => a.close());
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=secret",
    label: "Persistent",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  await paseo.hosts.update(host.registrationId, { enabled: false });
  // Windows exposes inherited ACLs, not POSIX owner/group/other mode bits.
  if (process.platform !== "win32")
    expect((await stat(join(a.paseoHome, "hosts.json"))).mode & 0o777).toBe(0o600);
  await a.close();
  const restarted = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
  cleanup.push(() => restarted.close());
  const next = await api(restarted);
  expect((await next.paseo.hosts.list()).hosts).toEqual([
    expect.objectContaining({
      registrationId: host.registrationId,
      label: "Persistent",
      metadata: { team: "infra" },
      source: { id: "owner", key: "stable" },
      enabled: false,
      status: "disabled",
    }),
  ]);
});

test("server plugins use ordinary remote SDK operations and retain qualified source ownership on B", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const directory = join(a.staticDir, "host-plugin");
  await mkdir(directory);
  await writeFile(
    join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: "connected-host-test",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    join(directory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const operate = defineRpc({ name: "operate", input: z.object({ serverId: z.string(), path: z.string() }), output: z.object({ workspaceId: z.string(), registrationId: z.string(), sourceId: z.string() }) });
export default function contribute(server) {
  server.handle(operate, async (input, context) => {
    const remote = await context.paseo.hosts.client(input.serverId);
    try {
      const workspace = await remote.workspaces.create({ source: { kind: "directory", path: input.path }, title: "Plugin remote workspace" });
      const host = await remote.hosts.add({ connection: "127.0.0.1:1", sourceKey: "plugin-stable", metadata: { team: "plugin" } });
      return { workspaceId: workspace.id, registrationId: host.registrationId, sourceId: host.source.id };
    } finally { await remote.dispose(); }
  });
  return () => {};
}`,
  );
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await client.installDirectoryPlugin(directory);
  const result = await client.invokePluginRpc("connected-host-test", "operate", {
    serverId,
    path: b.staticDir,
  });
  expect(result).toEqual({
    workspaceId: expect.stringMatching(/^wks_/),
    registrationId: expect.stringMatching(/^hst_/),
    sourceId: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
  });
  const direct = await api(b);
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
  expect((await direct.paseo.hosts.list()).hosts[0]).toMatchObject({
    source: {
      id: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
      key: "plugin-stable",
    },
    metadata: { team: "plugin" },
  });
  await client.removePlugin("connected-host-test");
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
});

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("CLI host commands manage the selected daemon and emit secret-free structured output", async () => {
  const a = await daemon();
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          [
            "--conditions=source",
            "--import",
            "tsx",
            fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
            "--host",
            `127.0.0.1:${a.port}`,
            "host",
            ...args,
            "--json",
          ],
          { timeout: 20000 },
        )
      ).stdout,
    );
  const malformed = await cli("add", "alice:example-secret@localhost:6767").catch(
    (error: unknown) => error,
  );
  expect(malformed).toHaveProperty("stderr");
  expect((malformed as { stderr: string }).stderr).toContain("invalid_connection");
  expect((malformed as { stderr: string }).stderr).not.toContain("example-secret");
  expect(await cli("ls")).toEqual([]);
  const saved = await cli(
    "add",
    "tcp://127.0.0.1:1?password=cli-secret",
    "--label",
    "CLI host",
    "--meta",
    "team=infra",
  );
  expect(saved).toMatchObject({
    label: "CLI host",
    metadata: { team: "infra" },
    registrationId: expect.stringMatching(/^hst_/),
  });
  expect(JSON.stringify(await cli("ls"))).not.toContain("cli-secret");
  expect(
    await cli(
      "update",
      saved.registrationId,
      "--meta",
      "team=tools",
      "--meta",
      "other=value",
      "--remove-meta",
      "team",
    ),
  ).toMatchObject({ metadata: { other: "value" } });
  expect(await cli("disable", saved.registrationId)).toMatchObject({
    status: "disabled",
    enabled: false,
  });
  expect(await cli("inspect", saved.registrationId)).toMatchObject({
    enabled: false,
    targetDescription: "tcp://127.0.0.1:1",
  });
  expect(await cli("enable", saved.registrationId)).toMatchObject({ enabled: true });
  await cli("rm", saved.registrationId);
  expect(await cli("ls")).toEqual([]);
}, 60000);

test("resuming an A session with narrower grants terminates existing routes and restores observations with current authority", async () => {
  const b = await daemon();
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const origin = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    reconnect: { enabled: false },
  });
  await origin.connect();
  const paseo = createPaseoApi(origin);
  cleanup.push(async () => {
    await paseo.dispose();
    await origin.close();
  });
  const remote = await paseo.hosts.client(serverId);
  const observed = await remote.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({
    snapshot: (snapshot) => snapshots.push(snapshot),
    update() {},
  });
  const restricted = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await restricted.connect();
  cleanup.push(() => restricted.close());
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  await expect(
    remote.workspaces.create({ source: { kind: "directory", path: b.staticDir } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await remote.dispose();
});

import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { once } from "node:events";
import { hashSync } from "bcryptjs";

test("old capabilities fail before execution and authentication errors recover through credential replacement", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const operations: string[] = [];
  ws.on("connection", (socket) =>
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_old",
                hostname: "old",
                version: "0.1.0",
              },
            },
          }),
        );
      else if (frame.type === "session") operations.push(frame.message.type);
    }),
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing old daemon port");
  const old = createHostClient(`127.0.0.1:${address.port}`, {
    clientId: "old-capability",
    reconnect: { enabled: false },
  });
  await old.connect();
  cleanup.push(() => old.close());
  await expect(createPaseoApi(old).hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  const a = await daemon();
  const { paseo } = await api(a);
  const registration = await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code)
    .toBe("unsupported_capability");
  await expect(paseo.hosts.client("srv_old")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  await paseo.hosts.remove(registration.registrationId);
  const b = await createTestPaseoDaemon({ auth: { password: hashSync("right-password", 4) } });
  cleanup.push(() => b.close());
  const saved = await paseo.hosts.add({
    connection: `tcp://127.0.0.1:${b.port}?password=wrong-password`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code)
    .toBe("authentication_failed");
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("wrong-password");
  await paseo.hosts.update(saved.registrationId, {
    connection: `tcp://127.0.0.1:${b.port}?password=right-password`,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(b.daemon.getServerId());
});

async function updatableDestination() {
  let features: { connectedHosts: boolean; hostMultiplexing: boolean } | undefined;
  let holding = false;
  const held: (() => void)[] = [];
  let connections = 0;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type !== "hello") return;
      const reply = () =>
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_updated",
                hostname: "updated",
                version: "0.12.0",
                ...(features ? { features } : {}),
              },
            },
          }),
        );
      if (holding) held.push(reply);
      else reply();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing destination port");
  return {
    port: address.port,
    connections: () => connections,
    hold: () => {
      holding = true;
    },
    update: () => {
      features = { connectedHosts: true, hostMultiplexing: true };
      holding = false;
      for (const reply of held.splice(0)) reply();
    },
  };
}
async function capabilityRetry(paseo: ReturnType<typeof createPaseoApi>): Promise<number> {
  let retryAt = "";
  await expect
    .poll(
      async () => {
        const row = (await paseo.hosts.list()).hosts[0];
        retryAt = row?.nextRetryAt ?? "";
        return row;
      },
      { timeout: 5000 },
    )
    .toMatchObject({
      status: "offline",
      nextRetryAt: expect.any(String),
      error: { code: "unsupported_capability" },
    });
  return Date.parse(retryAt);
}

test("a destination updated past unsupported_capability keeps its guidance while retrying and comes online, while duplicate_host stays terminal", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${destination.port}` });
  await capabilityRetry(paseo);
  destination.hold();
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0], { timeout: 5000 })
    .toMatchObject({ status: "connecting", error: { code: "unsupported_capability" } });
  await expect(paseo.hosts.client("srv_updated")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  destination.update();
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: "srv_updated",
    nextRetryAt: null,
    error: null,
  });
  await paseo.hosts.add({ connection: `ws://127.0.0.1:${destination.port}/ws` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1], { timeout: 5000 })
    .toMatchObject({ status: "error", nextRetryAt: null, error: { code: "duplicate_host" } });
});

test("disabling or removing a host cancels its pending capability retry", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${destination.port}` });
  let retryAt = await capabilityRetry(paseo);
  let connections = destination.connections();
  await paseo.hosts.update(host.registrationId, { enabled: false });
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
  await paseo.hosts.update(host.registrationId, { enabled: true });
  retryAt = await capabilityRetry(paseo);
  connections = destination.connections();
  await paseo.hosts.remove(host.registrationId);
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
});

import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
test("a capability retry over a relay keeps the protected endpoint security it negotiated", async () => {
  const keys = generateKeyPair();
  const legacyReceived: unknown[] = [];
  let connections = 0;
  let retryClosed = false;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.on("message", (data, isBinary) => {
      const bytes = Buffer.from(data as Buffer);
      wire.onmessage?.({
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString(),
        isBinary,
      });
    });
    socket.on("close", (code, reason) => wire.onclose?.(code, reason.toString()));
    if (connections > 1) {
      socket.on("close", () => {
        retryClosed = true;
      });
      void createDaemonChannel(wire, keys, {
        onmessage: (data) => legacyReceived.push(data),
      }).catch(() => {});
      return;
    }
    const channel = openDaemonSecureChannel(wire, {
      daemonKeyPair: keys,
      events: {
        onmessage: (data) => {
          if (typeof data !== "string" || JSON.parse(data).type !== "hello") return;
          void channel.then((secure) =>
            secure.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_relayed",
                    hostname: "relayed",
                    version: "0.12.0",
                  },
                },
              }),
            ),
          );
        },
      },
    });
    void channel.catch(() => {});
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing relay port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({
    connection: `relay://127.0.0.1:${address.port}/srv_relayed?key=${encodeURIComponent(exportPublicKey(keys.publicKey))}`,
  });
  await capabilityRetry(paseo);
  await expect.poll(() => retryClosed, { timeout: 15000 }).toBe(true);
  expect(legacyReceived).toEqual([]);
});

test("an unreachable saved target becomes online after its daemon starts without being added again", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing reserved port");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await expect.poll(async () => (await paseo.hosts.list()).hosts[0]!.status).toBe("offline");
  const b = await createTestPaseoDaemon({ listenPort: address.port });
  cleanup.push(() => b.close());
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: b.daemon.getServerId(),
    status: "online",
    nextRetryAt: null,
    error: null,
  });
});

test("losing a sent mutation result retains ordinary errors, identifies the destination and never replays it", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const remote = await paseo.hosts.client(serverId);
  const pending = remote.config.patch({ pluginsEnabled: false });
  const result = pending.catch((error: unknown) => error);
  await client.close();
  expect(await result).toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    outcome: "unknown",
    serverId,
  });
  await expect(remote.workspaces.list()).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    serverId,
  });
  const direct = await api(b);
  await direct.client.close();
  const terminalFailure = (await direct.paseo.terminals
    .list()
    .catch((error: unknown) => error)) as Error;
  await expect(remote.terminals.list()).rejects.toThrow(terminalFailure.message);
  const creation = {
    source: { kind: "directory" as const, path: "/tmp" },
    workspaceId: "offline-never-created",
  };
  const creationFailure = (await direct.paseo.workspaces
    .create(creation)
    .catch((error: unknown) => error)) as Error;
  await expect(remote.workspaces.create(creation)).rejects.toThrow(creationFailure.message);
  await remote.dispose();
});

test("disposing an origin during routed handshake settles acquisition and closes only its pending session", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  let connections = 0;
  let routeHello = false;
  let routeClosed = false;
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_pending",
                hostname: "pending",
                version: "0.12.0",
                features: {
                  connectedHosts: true,
                  hostMultiplexing: true,
                  ownedSubscriptions: true,
                },
              },
            },
          }),
        );
      if (frame.message?.type === "hosts.link.open.request")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "hosts.link.open.response",
              payload: { requestId: frame.message.requestId, routeId: "pending-channel" },
            },
          }),
        );
      if (frame.message?.type === "hosts.route.frame.request") routeHello = true;
      if (frame.message?.type === "hosts.route.close.request") routeClosed = true;
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing pending endpoint port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await online(paseo);
  const pending = paseo.hosts.client("srv_pending");
  const result = pending.catch((error: unknown) => error);
  await expect.poll(() => routeHello).toBe(true);
  await paseo.dispose();
  expect(await result).toBeInstanceOf(Error);
  await expect.poll(() => routeClosed).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  routeClosed = false;
  const next = await api(a);
  await expect(next.paseo.hosts.client("srv_pending")).rejects.toMatchObject({
    code: "host_offline",
    serverId: "srv_pending",
  });
  await expect.poll(() => routeClosed).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  expect((await next.paseo.workspaces.list()).entries).toEqual([]);
  expect((await next.paseo.hosts.list()).hosts[0]?.status).toBe("online");
});

test("source-key registration remains idempotent at directory capacity", async () => {
  const { ConnectedHosts } = await import("./index.js");
  const home = await mkdtemp(join(tmpdir(), "hosts-capacity-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const rows = Array.from({ length: 128 }, (_, index) => ({
    registrationId: `saved-${index}`,
    serverId: null,
    label: null,
    source: { id: "plugin:capacity", key: `key-${index}` },
    metadata: {},
    enabled: false,
    status: "disabled",
    targetDescription: "127.0.0.1:1",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    connection: "127.0.0.1:1",
  }));
  await writeFile(join(home, "hosts.json"), JSON.stringify(rows));
  const registry = new ConnectedHosts(home, { serverId: "self", label: "self" });
  cleanup.push(() => registry.close());
  const actor = { sourceId: "plugin:capacity", manageSources: false };
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "key-0" }, actor),
  ).resolves.toMatchObject({ registrationId: "saved-0", enabled: false });
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "new" }, actor),
  ).rejects.toMatchObject({ code: "resource_limit" });
});

/** Real WebSocket proxy records the A–B physical wire without replacing either daemon. */
async function hostWire(
  b: TestPaseoDaemon,
  options: {
    legacyFlowControl?: boolean;
    withoutHierarchyControl?: boolean;
    withoutSubagentInbox?: boolean;
    withoutSubagentReportKinds?: boolean;
    holdFinishNotification?: (text: string) => Promise<void> | undefined;
    disconnectOnSendConfirmation?: (requestId: string) => boolean;
    delegationCapabilities?: "legacy route" | "no dispatch confirmation";
    omitReportAcknowledgments?: () => boolean;
    omitSendConfirmation?: boolean;
  } = {},
) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  const frames: { binary: boolean; bytes: Buffer; direction: "toB" | "fromB" }[] = [];
  let connections = 0;
  function olderServerInfo(bytes: Buffer): Buffer {
    const envelope = JSON.parse(bytes.toString());
    if (envelope.message?.type !== "hosts.route.frame") return bytes;
    const inner = JSON.parse(envelope.message.payload.data);
    const payload = inner.message?.payload;
    if (payload?.status !== "server_info") return bytes;
    if (options.withoutHierarchyControl || options.delegationCapabilities === "legacy route")
      delete payload.features.agentHierarchyControl;
    if (options.withoutSubagentInbox) delete payload.features.subagentInbox;
    if (options.withoutSubagentReportKinds) delete payload.features.subagentReportKinds;
    if (options.delegationCapabilities) {
      delete payload.features.agentMessageDispatchConfirmation;
      delete payload.features.agentDirectParentQueuedDelivery;
      delete payload.features.agentFinishReportPull;
      delete payload.features.agentExplicitParentReports;
      delete payload.features.agentTrackRemoteParentReports;
      if (options.delegationCapabilities === "legacy route")
        payload.sourceId = payload.sourceId?.replace(/:direct-parent$/, "");
    }
    envelope.message.payload.data = JSON.stringify(inner);
    return Buffer.from(JSON.stringify(envelope));
  }
  function finishNotificationDelay(bytes: Buffer, binary: boolean) {
    if (binary || !options.holdFinishNotification) return undefined;
    const outer = JSON.parse(bytes.toString()).message;
    if (outer?.type !== "hosts.route.frame.request") return undefined;
    const message = JSON.parse(outer.data).message;
    if (message?.type === "send_agent_message_request" && message.sourceAgentEvent === "finished") {
      return options.holdFinishNotification(message.text);
    }
    return undefined;
  }
  wss.on("connection", (downstream) => {
    connections++;
    const upstream = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
    const pending: (() => void)[] = [];
    upstream.on("open", () => {
      for (const send of pending.splice(0)) send();
    });
    downstream.on("message", (data, binary) => {
      let bytes = Buffer.from(data as Buffer);
      if (options.legacyFlowControl && !binary) {
        const envelope = JSON.parse(bytes.toString());
        if (envelope.message?.type === "hosts.link.open.request") {
          delete envelope.message.flowControl;
          bytes = Buffer.from(JSON.stringify(envelope));
        }
      }
      if (!binary && options.omitReportAcknowledgments?.()) {
        const envelope = JSON.parse(bytes.toString());
        if (envelope.message?.type === "hosts.route.frame.request") {
          const inner = JSON.parse(envelope.message.data);
          if (
            inner.message?.type === "agent.finish_reports.pull.request" &&
            inner.message.acknowledged.length > 0
          ) {
            inner.message.acknowledged = [];
            envelope.message.data = JSON.stringify(inner);
            bytes = Buffer.from(JSON.stringify(envelope));
          }
        }
      }
      frames.push({ binary, bytes, direction: "toB" });
      const send = () => {
        if (upstream.readyState === 1) upstream.send(bytes, { binary });
      };
      const delay = finishNotificationDelay(bytes, binary);
      if (delay) void delay.then(send);
      else if (upstream.readyState === 0) pending.push(send);
      else send();
    });
    upstream.on("message", (data, binary) => {
      let bytes = Buffer.from(data as Buffer);
      if (!binary && (options.omitSendConfirmation || options.disconnectOnSendConfirmation)) {
        const envelope = JSON.parse(bytes.toString());
        if (envelope.message?.type === "hosts.route.frame") {
          const inner = JSON.parse(envelope.message.payload.data);
          if (inner.message?.type === "send_agent_message_response") {
            if (options.disconnectOnSendConfirmation?.(inner.message.payload.requestId)) {
              upstream.terminate();
              return;
            }
            if (options.omitSendConfirmation) return;
          }
        }
      }
      if (
        (options.withoutHierarchyControl ||
          options.withoutSubagentInbox ||
          options.withoutSubagentReportKinds ||
          options.delegationCapabilities) &&
        !binary
      ) {
        bytes = olderServerInfo(bytes);
      }
      frames.push({ binary, bytes, direction: "fromB" });
      if (downstream.readyState === 1) downstream.send(bytes, { binary });
    });
    upstream.on("error", () => downstream.close());
    upstream.on("close", () => downstream.close());
    downstream.on("close", () => upstream.close());
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing wire port");
  return {
    connection: `127.0.0.1:${address.port}`,
    frames,
    connections: () => connections,
    active: () => wss.clients.size,
    disconnect: () => {
      for (const socket of wss.clients) socket.terminate();
    },
  };
}

test("a resumed physical link re-admits every logical session under its current grant ceiling", async () => {
  const b = await daemon();
  const parent = createHostClient(`127.0.0.1:${b.port}`, { clientId: "physical-grants" });
  cleanup.push(() => parent.close());
  await parent.connect();
  const serverId = parent.getLastServerInfoMessage()!.serverId;
  const logical = new DaemonClient({
    url: "ws://logical/ws",
    clientId: "logical",
    transportFactory: createHostChannelTransport(parent, serverId, "logical", null, true),
  });
  cleanup.push(() => logical.close());
  const connecting = logical.connect();
  expect(() => logical.ensureConnected()).not.toThrow();
  const scoped = createPaseoApi(logical);
  cleanup.push(() => scoped.dispose());
  const initialCall = scoped.workspaces.list();
  await connecting;
  expect((await initialCall).entries).toEqual([]);
  const recoveryCalls: Promise<unknown>[] = [];
  const stopRecovery = logical.subscribeConnectionStatus((state) => {
    if (state.status === "connecting")
      recoveryCalls.push(scoped.workspaces.list().catch((error: unknown) => error));
  });
  cleanup.push(async () => stopRecovery());
  const bytes = Uint8Array.from({ length: 256 * 1024 + 123 }, (_, index) => index % 251);
  const upload = await logical.uploadFile({
    fileName: "routed.bin",
    mimeType: "application/octet-stream",
    bytes,
  });
  expect(upload.error).toBeNull();
  const downloaded = await logical.readFile(
    dirname(upload.file!.path),
    basename(upload.file!.path),
  );
  expect(Buffer.from(downloaded.bytes).equals(bytes)).toBe(true);

  const observed = await scoped.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({ snapshot: (value) => snapshots.push(value), update() {} });
  const narrowed = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => narrowed.close());
  await narrowed.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  expect(logical.getLastServerInfoMessage()?.permissions).toEqual([
    "daemon.read",
    "workspace.read",
  ]);
  await expect(
    scoped.workspaces.create({ source: { kind: "directory", path: b.staticDir } }),
  ).rejects.toMatchObject({ code: "access_denied" });
  const restored = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    reconnect: { enabled: false },
  });
  cleanup.push(() => restored.close());
  await restored.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(3);
  expect(logical.getLastServerInfoMessage()?.permissions).toContain("workspace.write");
  expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);
  for (const call of recoveryCalls) expect(await call).toMatchObject({ entries: [] });
  await scoped.workspaces.create({ source: { kind: "directory", path: b.staticDir } });
});

import { DaemonLinkEndpoint, VirtualHostSocket } from "./index.js";
import { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { sendBoundedPhysicalFrameAndWait } from "../websocket/physical-socket.js";

test("channel output accounts for escaped text, awaits physical drain, and preserves its sibling", async () => {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const accepted = once(wss, "connection");
  const tcpAccepted = once(http, "connection");
  const receiver = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const received: { binary: boolean; bytes: Buffer }[] = [];
  receiver.on("message", (bytes, binary) =>
    received.push({ bytes: Buffer.from(bytes as Buffer), binary }),
  );
  const [physical] = (await accepted) as [WebSocket];
  const [tcp] = (await tcpAccepted) as [Socket];
  await once(receiver, "open");
  cleanup.push(async () => {
    receiver.terminate();
    physical.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const delivery = new SessionDelivery(
    async (source, message) => {
      expect(delivery.permits(source, message)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame: JSON.stringify({ type: "session", message }),
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
    async (source, frame) => {
      expect(delivery.permitsBinary(source, frame)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame,
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
  );
  delivery.attach(physical, true);
  const channels: VirtualHostSocket[] = [];
  const endpoint = new DaemonLinkEndpoint({
    identity: "authenticated",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => physical.bufferedAmount,
    delivery,
    admit: async (socket) => {
      channels.push(socket);
    },
  });
  cleanup.push(async () => {
    endpoint.close();
    await delivery.close();
  });
  for (const channelId of ["slow", "sibling"]) {
    const request = { type: "hosts.link.open.request" as const, requestId: channelId, channelId };
    await delivery.request(physical, request, () => endpoint.dispatch(request));
  }
  await expect(channels[0]!.send('"'.repeat(34 * 1024 * 1024))).rejects.toThrow(
    "Host channel output limit reached",
  );
  expect(channels[0]!.readyState).toBe(3);
  expect(physical.readyState).toBe(1);
  await channels[1]!.send("sibling-before");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-before")))
    .toBe(true);
  receiver.pause();
  // Hold real physical writes independently of the OS receive-buffer size.
  // A paused receiver alone can still accept the entire frame on Windows.
  tcp.cork();
  let completed = false;
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(173);
  const pending = channels[1]!.send(bytes).then(() => {
    completed = true;
    return undefined;
  });
  await expect.poll(() => physical.bufferedAmount).toBeGreaterThan(0);
  expect(completed).toBe(false);
  expect(physical.bufferedAmount).toBeLessThan(64 * 1024 * 1024);
  receiver.resume();
  tcp.uncork();
  await pending;
  await channels[1]!.send("sibling-after");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-after")))
    .toBe(true);
  const binary = received.find((frame) => frame.binary)!;
  expect(Buffer.from(decodeHostRouteFrame(binary.bytes)!.payload).equals(bytes)).toBe(true);
  expect(wss.clients.size).toBe(1);
});

import { existsSync } from "node:fs";
test.skipIf(process.platform !== "linux" || !existsSync("/usr/sbin/sshd"))(
  "real SSH shares one tunnel across scopes and owns fresh attempts after recovery",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "hosts-ssh-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const run = promisify(execFile);
    for (const name of ["host", "client"])
      await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", join(root, name)]);
    const authorized = await readFile(join(root, "client.pub"));
    await writeFile(join(root, "authorized_keys"), authorized);
    const portServer = createServer();
    portServer.listen(0, "127.0.0.1");
    await once(portServer, "listening");
    const address = portServer.address();
    if (!address || typeof address === "string") throw new Error("Missing SSH port");
    await new Promise<void>((resolve) => portServer.close(() => resolve()));
    await writeFile(
      join(root, "sshd_config"),
      `Port ${address.port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized_keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowTcpForwarding yes\n`,
    );
    await writeFile(
      join(root, "ssh"),
      `#!/bin/sh\nprintf 'attempt\\n' >> '${root}/attempts'\nexec /usr/bin/ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile='${root}/known_hosts' -i '${root}/client' "$@"\n`,
    );
    await chmod(join(root, "ssh"), 0o700);
    const originalPath = process.env.PATH;
    process.env.PATH = `${root}:${originalPath}`;
    cleanup.push(async () => {
      process.env.PATH = originalPath;
    });
    const b = await createTestPaseoDaemon({ auth: { password: hashSync("ssh-password", 4) } });
    cleanup.push(() => b.close());
    const a = await daemon();
    const { paseo, client } = await api(a);
    const host = await paseo.hosts.add({
      connection: `ssh://${userInfo().username}@127.0.0.1:${address.port}?daemonPort=${b.port}&password=ssh-password`,
    });
    await expect.poll(async () => (await paseo.hosts.list()).hosts[0]?.status).toBe("offline");
    const sshd = spawn("/usr/sbin/sshd", [
      "-D",
      "-f",
      join(root, "sshd_config"),
      "-E",
      join(root, "sshd.log"),
    ]);
    cleanup.push(async () => {
      sshd.kill();
    });
    await online(paseo);
    const attempts = async () =>
      (await readFile(join(root, "attempts"), "utf8")).trim().split("\n").length;
    const before = await attempts();
    const first = await paseo.hosts.client(b.daemon.getServerId());
    const sibling = await paseo.hosts.client(b.daemon.getServerId());
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    await first.dispose();
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    const workspace = await sibling.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const terminal = await workspace.terminals.create({
      command: process.execPath,
      args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    });
    const stream = await RoutePeer.open(client, b.daemon.getServerId());
    await stream.subscribeTerminal(terminal.id);
    stream.input("SSH_BINARY_BEFORE\n");
    await expect.poll(() => stream.output()).toContain("SSH_BINARY_BEFORE");
    await stream.close();
    expect(await attempts()).toBe(before);

    await paseo.hosts.update(host.registrationId, { enabled: false });
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await online(paseo);
    await expect
      .poll(
        async () => {
          try {
            return (await sibling.workspaces.list()).entries.length;
          } catch {
            return -1;
          }
        },
        { timeout: 15000 },
      )
      .toBe(1);
    expect(await attempts()).toBe(before + 1);
    const resumed = await RoutePeer.open(client, b.daemon.getServerId());
    await resumed.subscribeTerminal(terminal.id);
    resumed.input("SSH_BINARY_AFTER\n");
    await expect.poll(() => resumed.output()).toContain("SSH_BINARY_AFTER");
    await resumed.close();
    await terminal.kill();
    expect(await attempts()).toBe(before + 1);
    await sibling.dispose();
    await paseo.hosts.update(host.registrationId, { enabled: false });
    await writeFile(join(root, "authorized_keys"), "");
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await expect
      .poll(async () => (await paseo.hosts.list()).hosts[0]?.error?.code, { timeout: 15000 })
      .toBe("authentication_failed");
    expect((await paseo.hosts.list()).hosts[0]?.nextRetryAt).toBeNull();
    await writeFile(join(root, "authorized_keys"), authorized);
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await online(paseo);
  },
  60000,
);

test("malformed routing headers terminate their physical source and leave the daemon usable", async () => {
  const b = await daemon();
  const socket = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
  cleanup.push(async () => socket.terminate());
  await once(socket, "open");
  const info = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "hello",
      clientId: "malformed-route",
      clientType: "cli",
      protocolVersion: 1,
      capabilities: { owned_subscriptions: true },
    }),
  );
  await info;
  const opened = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "session",
      message: { type: "hosts.link.open.request", requestId: "channel", channelId: "channel" },
    }),
  );
  const [response] = await opened;
  expect(JSON.parse(String(response)).message.type).toBe("hosts.link.open.response");
  const closed = once(socket, "close");
  socket.send(new Uint8Array([0x30, 0, 3, 97]));
  expect((await closed)[0]).toBe(1008);
  expect((await (await api(b)).paseo.workspaces.list()).entries).toEqual([]);
});

test("cancelling a logical scope during admission settles it and releases its owned channel", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  let pendingSocket: VirtualHostSocket | undefined;
  const endpoint = new DaemonLinkEndpoint({
    identity: "physical",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => 0,
    delivery,
    admit: (socket) =>
      new Promise<void>((resolve) => {
        pendingSocket = socket;
        socket.once("close", resolve);
      }),
  });
  const open = {
    type: "hosts.link.open.request" as const,
    requestId: "pending",
    channelId: "logical-scope",
  };
  const acquiring = delivery.request(source, open, () => endpoint.dispatch(open));
  expect(pendingSocket).toBeDefined();
  const cancel = { type: "hosts.route.close.request" as const, scopeId: "logical-scope" };
  expect(endpoint.handles(cancel)).toBe(true);
  await delivery.request(source, cancel, () => endpoint.dispatch(cancel));
  await acquiring;
  expect(pendingSocket!.readyState).toBe(3);
  expect(messages.some((message) => message.type === "hosts.link.open.response")).toBe(false);
  expect(messages.filter((message) => message.type === "hosts.route.closed")).toHaveLength(1);
  endpoint.close();
  await delivery.close();
});

test(
  "agent MCP creates children locally and can prompt and observe existing remote children",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Fleet parent") parentPrompts.push(JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon();
    const { paseo, client: aClient } = await api(a);
    await paseo.hosts.add({ connection: `127.0.0.1:${b.port}`, label: "Fleet B" });
    const directory = await online(paseo);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "Fleet parent",
    });
    const mcp = new Client({ name: "fleet-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const result = await mcp.callTool({ name: "list_hosts", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      self: { serverId: directory.self.serverId },
      hosts: [
        expect.objectContaining({ serverId: directory.hosts[0]!.serverId, label: "Fleet B" }),
      ],
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return z.record(z.string(), z.unknown()).parse(response.structuredContent);
    };
    const serverId = directory.hosts[0]!.serverId!;
    const bApi = await api(b);
    const destination = await bApi.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
      title: "Destination workspace",
    });
    expect(await call("list_workspaces", { serverId })).toMatchObject({
      serverId,
      workspaces: [expect.objectContaining({ workspaceId: destination.id })],
    });
    const self = await call("create_agent", {
      title: "Self child",
      provider: "claude/claude-test",
      initialPrompt: "Finish local delegation",
    });
    const remoteChild = await seedRemoteChild(
      b,
      { id: destination.id, cwd: b.staticDir },
      parent.address,
      "B child",
    );
    const remote = { agentId: remoteChild.id };
    await promptRemoteChild(mcp, serverId, remote.agentId, "Finish destination delegation");
    expect(self.serverId).toBe(directory.self.serverId);
    expect(
      (await bApi.paseo.agents.ref(String(remote.agentId)).refresh())?.agent.labels,
    ).toMatchObject({
      "paseo.parent-agent-id": parent.id,
      "paseo.parent-server-id": directory.self.serverId,
    });
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${self.agentId}`);
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${remote.agentId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${serverId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${directory.self.serverId}`);

    await aClient.createAgent({
      agentId: String(remote.agentId),
      provider: "claude",
      model: "claude-test",
      cwd: a.staticDir,
      workspaceId: workspace.id,
      title: "Unrelated equal ID on A",
    });
    expect(await call("get_agent_status", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      snapshot: { id: remote.agentId, title: "B child", cwd: b.staticDir },
    });
    expect(await call("get_agent_status", { agentId: remote.agentId })).toMatchObject({
      serverId: directory.self.serverId,
      snapshot: { title: "Unrelated equal ID on A" },
    });
    const beforeFollowup = parentPrompts.filter((prompt) =>
      prompt.includes(`Agent ${remote.agentId}`),
    ).length;
    expect(beforeFollowup).toBe(1);
    expect(
      await call("send_agent_prompt", {
        serverId,
        agentId: remote.agentId,
        prompt: "REMOTE_FOLLOWUP_MARKER",
        sessionMode: "full-access",
      }),
    ).toMatchObject({ success: true, serverId, guidance: expect.stringContaining("notified") });
    await bApi.client.waitForFinish(String(remote.agentId), 10000);
    expect(await call("get_agent_activity", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      agentId: remote.agentId,
      currentModeId: "full-access",
      content: expect.stringContaining("REMOTE_FOLLOWUP_MARKER"),
    });
    expect(await call("list_agents", { serverId })).toMatchObject({
      serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({ id: remote.agentId, title: "B child", cwd: b.staticDir }),
      ]),
    });
    expect(await call("list_agents", {})).toMatchObject({
      serverId: directory.self.serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({
          id: remote.agentId,
          title: "Unrelated equal ID on A",
          cwd: a.staticDir,
        }),
      ]),
    });
    await expect
      .poll(
        () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${remote.agentId}`)).length,
        { timeout: 10000 },
      )
      .toBe(2);
    expect(
      parentPrompts.findLast((prompt) => prompt.includes(`Agent ${remote.agentId}`)),
    ).toContain(`Server: ${serverId}`);
    expect((await aClient.fetchAgent(String(remote.agentId)))?.agent.lastUserMessageAt).toBeNull();
    expect(JSON.stringify(await aClient.fetchAgentTimeline(String(remote.agentId)))).not.toContain(
      "REMOTE_FOLLOWUP_MARKER",
    );

    for (const selector of [{}, { serverId: directory.self.serverId }]) {
      expect(await call("get_agent_status", { ...selector, agentId: self.agentId })).toMatchObject({
        serverId: directory.self.serverId,
        snapshot: { title: "Self child" },
      });
      const previous = parentPrompts.filter((prompt) =>
        prompt.includes(`Agent ${self.agentId}`),
      ).length;
      expect(
        await call("send_agent_prompt", {
          ...selector,
          agentId: self.agentId,
          prompt: "SELF_FOLLOWUP_MARKER",
        }),
      ).toMatchObject({
        success: true,
        serverId: directory.self.serverId,
        deliveryStatus: "queued",
      });
      await aClient.waitForFinish(String(self.agentId), 10000);
      expect(
        await call("get_agent_activity", { ...selector, agentId: self.agentId }),
      ).toMatchObject({
        serverId: directory.self.serverId,
        content: expect.stringContaining("SELF_FOLLOWUP_MARKER"),
      });
      expect(await call("list_agents", selector)).toMatchObject({
        serverId: directory.self.serverId,
        agents: expect.arrayContaining([
          expect.objectContaining({ id: self.agentId, title: "Self child" }),
        ]),
      });
      await expect
        .poll(
          () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${self.agentId}`)).length,
          { timeout: 10000 },
        )
        .toBe(previous + 1);
    }
  },
);

test(
  "local MCP and SDK children do not inherit a parent's background flag",
  { timeout: 30000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const { paseo } = await api(a);
    const bApi = await api(b);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "Background parent",
      background: true,
    });
    const mcp = new Client({ name: "background-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    for (const background of [undefined, false]) {
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          title: "Local helper",
          provider: "claude/claude-test",
          initialPrompt: "Summarize",
          background,
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const { agentId } = z.object({ agentId: z.string() }).parse(response.structuredContent);
      expect((await paseo.agents.ref(agentId).refresh())?.agent.background).toBeUndefined();
    }

    const hidden = await bApi.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
      background: true,
    });
    const workspaces = await bApi.client.fetchWorkspaces({ includeBackground: true });
    expect(workspaces.entries.find((entry) => entry.id === hidden.id)).toMatchObject({
      background: true,
    });
    const config = { provider: "claude/claude-test" };
    const sdkParent = await hidden.agents.create({ config, background: true });
    const sdkChildOptions = {
      config,
      title: "SDK helper",
      parent: sdkParent,
    };
    await expect(hidden.agents.create({ ...sdkChildOptions, background: true })).rejects.toThrow(
      "Subagents cannot be created in the background",
    );
    const sdkChild = await hidden.agents.create(sdkChildOptions);
    expect(sdkChild.current()?.background).toBeUndefined();
    expect((await bApi.client.fetchAgents()).entries.map((entry) => entry.agent.id)).not.toContain(
      sdkChild.id,
    );
    expect(
      (await bApi.client.fetchAgents({ filter: { includeBackground: true } })).entries.map(
        (entry) => entry.agent.id,
      ),
    ).toContain(sdkChild.id);
  },
);

test(
  "remote agent reports, local CLI sends and automatic completion reach the same recipient",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const childStarted = Promise.withResolvers<void>();
    const finishChild = Promise.withResolvers<void>();
    const finishPriorTurn = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finishChild.resolve();
      finishPriorTurn.resolve();
    });
    const a = await daemon({
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Batch parent")
            parentPrompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes("Do the delegated task")) childStarted.resolve();
        },
        beforeTurnComplete: (prompt) =>
          String(prompt).includes("Hold the current child turn")
            ? finishPriorTurn.promise
            : finishChild.promise,
      }),
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    await destination.paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
    const aDirectory = await online(origin.paseo);
    const bDirectory = await online(destination.paseo);
    const aId = aDirectory.self.serverId;
    const bId = bDirectory.self.serverId;
    const aWorkspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const bWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Batch parent",
    });
    const child = await seedRemoteChild(
      b,
      { id: bWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Batch child",
      { depth: null, reporting: null },
    );
    // A Level-1 child cannot send ordinary prompts upward. Exercise ordinary
    // cross-host provenance with an independent root, and automatic completion
    // with the actual child.
    const reporter = await bWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Remote reporter",
    });
    const caller = async (host: TestPaseoDaemon, agentId: string) => {
      const mcp = new Client({ name: "batching-agent", version: "1" });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${agentId}`),
        ),
      );
      cleanup.push(() => mcp.close());
      return mcp;
    };
    const parentMcp = await caller(a, parent.id);
    await destination.client.sendMessage(child.id, "Hold the current child turn");
    await expect
      .poll(async () => (await destination.client.fetchAgent(child.id))?.agent.status)
      .toBe("running");
    const childMcp = await caller(b, reporter.id);
    const task = await parentMcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId: bId, agentId: child.id, prompt: "Do the delegated task" },
    });
    expect(task.isError).not.toBe(true);
    expect(task.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining('"deliveryStatus": "queued"'),
      }),
    ]);
    expect(task.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      serverId: bId,
    });
    // Wait covers the held turn and the pending delegation.
    expect((await destination.client.waitForFinish(child.id, 50)).status).toBe("timeout");
    finishPriorTurn.resolve();
    await childStarted.promise;
    const report = await childMcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: aId,
        agentId: parent.id,
        prompt: "REMOTE_REPORT <ready>",
        notifyOnFinish: false,
      },
    });
    expect(report.isError, JSON.stringify(report)).not.toBe(true);
    expect(report.structuredContent).toMatchObject({ deliveryStatus: "queued", serverId: aId });
    // A CLI process can take longer than the two-second quiet window to start.
    // Exercise each delivery across windows; delivery.test.ts owns batching with a clock.
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain("REMOTE_REPORT &lt;ready&gt;");

    const cli = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        `127.0.0.1:${a.port}`,
        "send",
        parent.id,
        "LOCAL_CLI_REPORT",
        "--no-wait",
        "--json",
      ],
      {
        env: { ...process.env, PASEO_AGENT_ID: parent.id },
        timeout: 15000,
      },
    );
    expect(JSON.parse(cli.stdout)).toMatchObject({ status: "queued" });
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain("LOCAL_CLI_REPORT");
    const receiptStates = async () => {
      const directory = join(a.paseoHome, "agent-requests");
      const receipts = await Promise.all(
        (await readdir(directory))
          .filter((file) => file.endsWith(".json"))
          .map(async (file) => JSON.parse(await readFile(join(directory, file), "utf8"))),
      );
      return receipts
        .filter(
          (receipt) => receipt.agentId === parent.id && typeof receipt.fingerprint === "string",
        )
        .map((receipt) => receipt.state)
        .sort();
    };
    await expect
      .poll(receiptStates, {
        timeout: 10000,
        message: "The remote message and the CLI send both committed receipts",
      })
      .toEqual(["completed", "completed"]);
    finishChild.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(3);
    expect(parentPrompts[2]).toContain('event="finished"');
    expect(parentPrompts[2]).toContain(`source-agent-id="${child.id}"`);
    await expect
      .poll(receiptStates, {
        timeout: 10000,
        message: "The completion notification also committed a durable receipt",
      })
      .toEqual(["completed", "completed", "completed"]);
    const timeline = await origin.client.fetchAgentTimeline(parent.id);
    const messages = timeline.entries.flatMap((row) =>
      row.item.type === "tool_call" && row.item.agentMessage ? [row.item.agentMessage] : [],
    );
    expect(
      messages.map((message) => [message.event, message.sender.id, message.sender.serverId]),
    ).toEqual([
      ["message", reporter.id, bId],
      ["message", parent.id, undefined],
      ["finished", child.id, bId],
    ]);
    expect(messages[0]!.text).toBe("REMOTE_REPORT <ready>");
    expect(timeline.entries.filter((row) => row.item.type === "user_message")).toEqual([]);

    const human = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Human recipient",
    });
    expect(await origin.client.sendAgentMessage(human.id, "HUMAN_PROMPT")).toEqual({});
    expect(
      (await origin.client.fetchAgentTimeline(human.id)).entries.some(
        (row) => row.item.type === "user_message" && row.item.text === "HUMAN_PROMPT",
      ),
    ).toBe(true);
  },
);

test(
  "remote top-level sends set the mode through the existing RPC before sending",
  { timeout: 15000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const wire = await hostWire(b);
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: wire.connection });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "default" },
      title: "Human mode recipient",
    });
    const mcp = new Client({ name: "human-mode-send", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${a.port}/mcp/agents`)),
    );
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: agent.id, prompt: "Human task", sessionMode: "full-access" },
    });
    expect(response.isError).not.toBe(true);
    expect((await destination.client.fetchAgent(agent.id))?.agent.currentModeId).toBe(
      "full-access",
    );
    const requests = wire.frames
      .filter((frame) => frame.direction === "toB" && !frame.binary)
      .flatMap((frame) => {
        const outer = JSON.parse(frame.bytes.toString());
        if (outer.type !== "session" || outer.message.type !== "hosts.route.frame.request")
          return [];
        const inner = JSON.parse(outer.message.data);
        return inner.type === "session" ? [inner.message] : [];
      })
      .filter(
        (message) =>
          message.type === "set_agent_mode_request" ||
          message.type === "send_agent_message_request",
      );
    expect(requests.map((message) => message.type)).toEqual([
      "set_agent_mode_request",
      "send_agent_message_request",
    ]);
    expect(requests[1]).not.toHaveProperty("sessionMode");
  },
);

test.each(["completed", "blocked"] as const)(
  "a stored remote child delivers a %s report across reconnect",
  { timeout: 30000 },
  async (status) => {
    const prompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => prompts.push(String(prompt)),
      }),
    });
    const b = await daemon();
    const origin = await api(a);
    const destination = await api(b);
    const wire = await hostWire(b);
    const saved = await origin.paseo.hosts.add({ connection: wire.connection });
    const bId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const local = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const parent = await local.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const { id: childId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Stored remote child",
      { reporting: "explicit" },
    );
    await origin.client.trackAgentFinishReports(bId, childId, parent.id);
    await destination.client.sendMessage(childId, "Work on the task", { waitForDispatch: true });
    expect((await destination.client.waitForFinish(childId, 5000)).status).toBe("idle");
    expect((await destination.paseo.hosts.list()).hosts).toEqual([]);
    const watches = join(a.paseoHome, "finish-followup-watches.json");
    const registeredWatches = await readFile(watches, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "[]";
      },
    );

    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    const childTools = new Client({ name: "public-routed-child", version: "1" });
    cleanup.push(() => childTools.close());
    await childTools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${b.port}/mcp/agents?callerAgentId=${childId}`),
      ),
    );
    const result = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status, summary: "Report from the stored child" },
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    const { messageId } = result.structuredContent as { messageId: string };
    const reportFile = join(b.paseoHome, "finish-followup-reports.json");
    const reports = async () => JSON.parse(await readFile(reportFile, "utf8"));
    expect(await reports()).toMatchObject([
      { id: messageId, report: { parentReportStatus: status } },
    ]);
    expect(prompts).toEqual([]);

    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    await expect.poll(reports, { timeout: 15_000 }).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`Report to parent (${status})`);
    expect(prompts[0]).toContain(`source-agent-id="${childId}"`);
    expect(prompts[0]).toContain("Report from the stored child");
    expect(JSON.parse(registeredWatches)).toMatchObject([
      { callerAgentId: parent.id, childAgentId: childId, serverId: bId },
    ]);
  },
);

test.each(["forward pull", "reverse push"] as const)(
  "only a newly stored blocked report wakes a parked workspace over %s",
  { timeout: 30_000 },
  async (route) => {
    const prompts: string[] = [];
    const parentHost = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => prompts.push(String(prompt)),
      }),
    });
    const childHost = await daemon();
    const parentApi = await api(parentHost);
    const childApi = await api(childHost);
    const parentWorkspace = await parentApi.paseo.workspaces.create({
      source: { kind: "directory", path: parentHost.staticDir },
    });
    const parent = await parentWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
    });
    const childWorkspace = await childApi.paseo.workspaces.create({
      source: { kind: "directory", path: childHost.staticDir },
    });
    const { id: childId } = await seedRemoteChild(
      childHost,
      { id: childWorkspace.id, cwd: childHost.staticDir },
      parent.address,
      "Remote blocked reporter",
      { reporting: "explicit" },
    );
    const forward = route === "forward pull";
    const connector = forward ? parentApi.paseo : childApi.paseo;
    const otherHost = forward ? childHost : parentHost;
    const registration = await connector.hosts.add({ connection: `127.0.0.1:${otherHost.port}` });
    const remoteId = (await online(connector)).hosts[0]!.serverId!;
    const setLink = (enabled: boolean) =>
      connector.hosts.update(registration.registrationId, { enabled });
    await setLink(false);
    const tools = new Client({ name: "blocked-report-deferral", version: "1" });
    cleanup.push(() => tools.close());
    await tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${childHost.port}/mcp/agents?callerAgentId=${childId}`),
      ),
    );
    const readReports = () =>
      readFile(join(childHost.paseoHome, "finish-followup-reports.json"), "utf8").then(JSON.parse);
    const blocked = async (summary: string) => {
      const result = await tools.callTool({
        name: "report_to_parent",
        arguments: { status: "blocked", summary },
      });
      expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued" });
      const [entry] = await readReports();
      expect(entry.report).toMatchObject({
        parentReportStatus: "blocked",
        reportedAt: expect.any(String),
      });
    };
    const workspaceId = parentWorkspace.id;
    const workspace = async () =>
      (await parentApi.client.fetchWorkspaces()).entries.find((entry) => entry.id === workspaceId);
    await blocked("Blocked before parking");
    await parentApi.client.setWorkspaceDeferral({ workspaceId, action: "park" });
    const parkedAt = (await workspace())?.parkedAt;
    expect(parkedAt).toEqual(expect.any(String));
    await setLink(true);
    await online(connector);
    if (forward) await parentApi.client.trackAgentFinishReports(remoteId, childId, parent.id);
    await expect.poll(readReports, { timeout: 10_000 }).toEqual([]);
    expect(prompts.filter((prompt) => prompt.includes("Blocked before parking"))).toHaveLength(1);
    expect((await workspace())?.parkedAt).toBe(parkedAt);

    await setLink(false);
    await blocked("New blocked report while parked");
    await setLink(true);
    await online(connector);
    await expect.poll(readReports, { timeout: 10_000 }).toEqual([]);
    const newReport = prompts.filter((prompt) =>
      prompt.includes("New blocked report while parked"),
    );
    expect(newReport).toHaveLength(1);
    expect(newReport[0]).toContain(`source-agent-id="${childId}"`);
    expect(await workspace()).not.toHaveProperty("parkedAt");
  },
);

test.each(["cold reopen", "definite rejection", "stale retry", "unknown"] as const)(
  "an authorized local report handles provider %s",
  { timeout: 25000 },
  async (failure) => {
    const summary = "Keep the report until its delivery is confirmed.";
    const accepted: string[] = [];
    const failed = Promise.withResolvers<void>();
    let attempts = 0;
    let parentId: string | undefined;
    let parentOpens = 0;
    const clients = createTestAgentClients({
      onStartTurn: (prompt) => {
        if (String(prompt).includes(summary)) accepted.push(String(prompt));
      },
    });
    const provider = clients.claude!;
    const resume = provider.resumeSession.bind(provider);
    vi.spyOn(provider, "resumeSession").mockImplementation(async (handle, ...args) => {
      if (args[1]?.agentId !== parentId) return resume(handle, ...args);
      parentOpens++;
      if (
        (failure === "cold reopen" && parentOpens === 1) ||
        (failure === "stale retry" && parentOpens === 2)
      ) {
        failed.resolve();
        throw new Error("Provider did not reopen");
      }
      const session = await resume(handle, ...args);
      const start = session.startTurn.bind(session);
      session.startTurn = async (prompt, options) => {
        if (String(prompt).includes(summary) && ++attempts === 1) {
          if (failure === "stale retry") throw new StaleProviderSessionError(handle.sessionId);
          if (failure === "definite rejection") {
            failed.resolve();
            throw new AgentTurnStartRejectedError("Provider refused the request");
          }
          if (failure === "unknown") {
            failed.resolve();
            throw new Error("Provider transport interrupted after submission");
          }
        }
        return start(prompt, options);
      };
      return session;
    });
    const host = await daemon({ agentClients: clients });
    const { paseo, client } = await api(host);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: host.staticDir },
    });
    const config = { provider: "claude/claude-test", modeId: "full-access" };
    const parent = await workspace.agents.create({
      config,
      prompt: "Prepare to receive a report.",
    });
    parentId = parent.id;
    expect((await client.waitForFinish(parent.id, 5000)).status).toBe("idle");
    const child = await workspace.agents.create({ config, parent, parentReporting: "explicit" });
    await host.daemon.agentManager.closeAgent(parent.id);
    const tools = new Client({ name: "provider-outcome-report", version: "1" });
    cleanup.push(() => tools.close());
    await tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${child.id}`),
      ),
    );
    const result = await tools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary },
    });
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    const reportLog = join(host.paseoHome, "finish-followup-reports.json");
    const reports = async () => JSON.parse(await readFile(reportLog, "utf8"));
    expect(await reports()).toMatchObject([{ id: expect.any(String) }]);
    await expect.poll(() => parentOpens, { timeout: 6000 }).toBeGreaterThan(0);
    await failed.promise;
    if (failure === "unknown") {
      const receiptDir = join(host.paseoHome, "parent-report-receipts");
      const [file] = await readdir(receiptDir);
      expect(JSON.parse(await readFile(join(receiptDir, file!), "utf8"))).toMatchObject({
        state: "pending",
      });
      await host.daemon.stop();
      const recoveryErrors: string[] = [];
      const restarted = await daemon({
        paseoHomeRoot: dirname(host.paseoHome),
        cleanup: false,
        agentClients: clients,
        logger: pino(
          { level: "warn" },
          {
            write(line) {
              const { msg, err } = JSON.parse(line);
              if (msg === "Retrying parent report" && err?.message)
                recoveryErrors.push(err.message);
            },
          },
        ),
      });
      cleanup.splice(cleanup.length - 1, 0, () =>
        rm(restarted.staticDir, { recursive: true, force: true }),
      );
      await expect.poll(() => recoveryErrors).toContain("agent_request_outcome_unknown");
      expect(await reports()).toHaveLength(1);
      expect(accepted).toEqual([]);
      expect(attempts).toBe(1);
      return;
    }
    await expect.poll(reports, { timeout: 16000 }).toEqual([]);
    expect(accepted).toHaveLength(1);
    expect(attempts).toBe(failure === "cold reopen" ? 1 : 2);
  },
);

test.each(["automatic", "explicit"] as const)(
  "a local %s intermediate only reports upward according to its own mode",
  { timeout: 20000 },
  async (parentReporting) => {
    const turns: string[] = [];
    const host = await daemon({
      agentClients: createTestAgentClients({ onStartTurn: (prompt) => turns.push(String(prompt)) }),
    });
    const { paseo, client } = await api(host);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: host.staticDir },
    });
    const config = { provider: "claude/claude-test", modeId: "full-access" };
    const root = await workspace.agents.create({ config });
    async function toolsFor(agentId: string) {
      const tools = new Client({ name: "local-reporting", version: "1" });
      cleanup.push(() => tools.close());
      await tools.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${agentId}`),
        ),
      );
      return tools;
    }
    async function delegate(caller: Client, prompt: string, reporting: "automatic" | "explicit") {
      const result = await caller.callTool({
        name: "create_agent",
        arguments: {
          provider: config.provider,
          title: prompt,
          initialPrompt: prompt,
          settings: { modeId: config.modeId },
          ...(reporting === "explicit" ? { parentReporting: reporting } : {}),
        },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const { agentId } = result.structuredContent as { agentId: string };
      expect((await client.waitForFinish(agentId, 5000)).status).toBe("idle");
      return agentId;
    }
    const middleId = await delegate(
      await toolsFor(root.id),
      "Initial middle turn",
      parentReporting,
    );
    const notifications = () =>
      turns.filter(
        (turn) =>
          turn.includes('event="finished"') && turn.includes(`source-agent-id="${middleId}"`),
      );
    const automatic = parentReporting === "automatic";
    if (automatic) await expect.poll(notifications, { timeout: 7000 }).toHaveLength(1);
    const childId = await delegate(await toolsFor(middleId), "Initial child turn", "explicit");
    const childTools = await toolsFor(childId);
    const report = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status: "completed", summary: "Child work finished" },
    });
    expect(report.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    await expect
      .poll(() => turns.filter((turn) => turn.includes("Child work finished")), {
        timeout: 7000,
      })
      .toHaveLength(1);
    const reportLog = join(host.paseoHome, "finish-followup-reports.json");
    await expect.poll(async () => JSON.parse(await readFile(reportLog, "utf8"))).toEqual([]);
    expect((await client.waitForFinish(middleId, 5000)).status).toBe("idle");
    if (automatic) {
      await expect.poll(notifications, { timeout: 7000 }).toHaveLength(2);
    } else {
      const initial = await (
        await toolsFor(middleId)
      ).callTool({
        name: "report_to_parent",
        arguments: { status: "completed", summary: "Middle work finished manually" },
      });
      expect(initial.structuredContent).toMatchObject({ deliveryStatus: "queued" });
      await expect
        .poll(() => turns.some((turn) => turn.includes("Middle work finished manually")), {
          timeout: 7000,
        })
        .toBe(true);
      expect(notifications()).toEqual([]);
    }
  },
);

test.each(["same host", "reverse link", "forward link"] as const)(
  "delivers a queued parent report after child archive over %s",
  { timeout: 30000 },
  async (route) => {
    const parentPrompts: string[] = [];
    const held = Promise.withResolvers<void>();
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
        beforeTurnComplete: async (prompt) => {
          if (String(prompt) === "Hold parent turn") await held.promise;
        },
      }),
    });
    cleanup.push(async () => held.resolve());
    const origin = await api(a);
    const b = route === "same host" ? a : await daemon();
    const destination = b === a ? origin : await api(b);
    const parentWorkspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const config = { provider: "claude/claude-test", modeId: "full-access" };
    const parent = await parentWorkspace.agents.create({ config });
    if (route === "same host") {
      await origin.client.sendMessage(parent.id, "Hold parent turn");
      await expect.poll(() => parentPrompts).toEqual(["Hold parent turn"]);
    }
    const options = {
      config,
      cwd: b.staticDir,
      title: "Child with a queued report",
      parent: parent.address,
      parentReporting: "explicit" as const,
    };
    let childId: string;
    if (route === "same host") {
      childId = (await destination.paseo.agents.create(options)).id;
    } else {
      const workspace = await destination.paseo.workspaces.create({
        source: { kind: "directory", path: b.staticDir },
      });
      ({ id: childId } = await seedRemoteChild(
        b,
        { id: workspace.id, cwd: b.staticDir },
        parent.address,
        options.title,
        { reporting: "explicit" },
      ));
    }
    let resumeDelivery: () => Promise<void>;
    if (route === "forward link") {
      const saved = await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
      const bId = (await online(origin.paseo)).hosts[0]!.serverId!;
      await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
      resumeDelivery = async () => {
        await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
        await online(origin.paseo);
        await origin.client.trackAgentFinishReports(bId, childId, parent.id);
      };
    } else {
      if (route === "reverse link") {
        const saved = await destination.paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
        await online(destination.paseo);
        await destination.paseo.hosts.update(saved.registrationId, { enabled: false });
        resumeDelivery = async () => {
          await destination.paseo.hosts.update(saved.registrationId, { enabled: true });
          await online(destination.paseo);
        };
      } else {
        resumeDelivery = async () => held.resolve();
      }
    }
    if (route === "forward link") expect((await destination.paseo.hosts.list()).hosts).toEqual([]);
    else expect((await origin.paseo.hosts.list()).hosts).toEqual([]);

    const childTools = new Client({ name: "archived-child-report", version: "1" });
    cleanup.push(() => childTools.close());
    await childTools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${b.port}/mcp/agents?callerAgentId=${childId}`),
      ),
    );
    const summary = "Deliver the accepted report after child archive";
    const submitted = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status: "blocked", summary },
    });
    expect(submitted.structuredContent).toMatchObject({ deliveryStatus: "queued" });
    const { messageId } = submitted.structuredContent as { messageId: string };
    const readReports = () =>
      readFile(join(b.paseoHome, "finish-followup-reports.json"), "utf8").then(JSON.parse);
    expect(await readReports()).toMatchObject([{ id: messageId, childAgentId: childId }]);

    await destination.client.archiveAgent(childId);
    expect((await destination.client.fetchAgent(childId))?.agent.archivedAt).toEqual(
      expect.any(String),
    );
    const received = () => parentPrompts.filter((prompt) => prompt.includes(summary));
    expect(received()).toEqual([]);
    expect(await readReports()).toMatchObject([{ id: messageId }]);
    await resumeDelivery();
    await expect.poll(readReports, { timeout: 15000 }).toEqual([]);
    expect(received()).toHaveLength(1);
    expect(received()[0]).toContain(`source-agent-id="${childId}"`);
    expect(received()[0]).toContain("Report to parent (blocked):");
  },
);

test.each([
  { change: "archive child", expectsDelivery: true, automatic: false },
  { change: "close child", expectsDelivery: true, automatic: false },
  { change: "detach child", expectsDelivery: false, automatic: false },
  { change: "reparent child", expectsDelivery: false, automatic: false },
  { change: "change parent host", expectsDelivery: false, automatic: false },
  { change: "archive parent", expectsDelivery: false, automatic: false },
  { change: "archive child", expectsDelivery: true, automatic: true },
  { change: "detach child", expectsDelivery: false, automatic: true },
  { change: "archive parent", expectsDelivery: false, automatic: true },
])(
  "rechecks $change during the idle parent's merge window (automatic=$automatic)",
  async ({ change, expectsDelivery, automatic }) => {
    const prompts: string[] = [];
    const holdChild = Promise.withResolvers<void>();
    const host = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => prompts.push(String(prompt)),
        beforeTurnComplete: async (prompt) => {
          if (String(prompt) === "Finish the delegated turn") await holdChild.promise;
        },
      }),
    });
    cleanup.push(async () => holdChild.resolve());
    const { client, paseo } = await api(host);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: host.staticDir },
    });
    const config = { provider: "claude/claude-test", modeId: "full-access" };
    const parent = await workspace.agents.create({ config });
    const otherParent = await workspace.agents.create({ config });
    const tools = new Client({ name: "merge-window-report", version: "1" });
    cleanup.push(() => tools.close());
    const connectTools = (agentId: string) =>
      tools.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${agentId}`),
        ),
      );
    let childId: string;
    if (automatic) {
      await connectTools(parent.id);
      const creation = await tools.callTool({
        name: "create_agent",
        arguments: {
          provider: config.provider,
          title: "Child with automatic completion reports",
          initialPrompt: "Finish the delegated turn",
          settings: { modeId: config.modeId },
        },
      });
      expect(creation.isError, JSON.stringify(creation)).not.toBe(true);
      childId = (creation.structuredContent as { agentId: string }).agentId;
    } else {
      childId = (await workspace.agents.create({ config, parent, parentReporting: "explicit" })).id;
      await connectTools(childId);
    }
    expect(host.daemon.agentManager.hasInFlightRun(parent.id)).toBe(false);
    const summary = "The child submitted this report before the merge window closed";
    const reportFile = join(
      host.paseoHome,
      automatic ? "finish-subscriptions.json" : "finish-followup-reports.json",
    );
    const readReports = (): Promise<{ id: string; childAgentId: string }[]> =>
      readFile(reportFile, "utf8").then(JSON.parse);
    const received = () =>
      prompts.filter(
        (prompt) =>
          prompt.includes(`source-agent-id="${childId}"`) &&
          prompt.includes(automatic ? 'event="finished"' : summary),
      );

    // Hold the daemon's timer, leaving HTTP, WebSocket, and filesystem I/O real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scheduled = Promise.withResolvers<void>();
    const setTimer = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback,
      delay,
      ...args
    ) => {
      const timer = setTimer(callback, delay, ...args);
      if (
        delay === 2000 &&
        new Error().stack?.replaceAll("\\", "/").includes("/agent/agent-messages/delivery.ts")
      ) {
        scheduled.resolve();
      }
      return timer;
    }) as typeof globalThis.setTimeout);
    try {
      let messageId: string | undefined;
      if (automatic) {
        holdChild.resolve();
      } else {
        const result = await tools.callTool({
          name: "report_to_parent",
          arguments: { status: "completed", summary },
        });
        expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued" });
        messageId = (result.structuredContent as { messageId: string }).messageId;
      }
      expect(await readReports()).toMatchObject([
        { childAgentId: childId, ...(messageId ? { id: messageId } : {}) },
      ]);
      await scheduled.promise;
      await vi.advanceTimersByTimeAsync(1999);
      expect(received()).toEqual([]);

      switch (change) {
        case "archive child":
          await client.archiveAgent(childId);
          break;
        case "close child":
          await host.daemon.agentManager.closeAgent(childId);
          break;
        case "detach child":
          await client.detachAgent(childId);
          break;
        case "reparent child":
          await client.setAgentParent(childId, otherParent.id);
          break;
        case "change parent host": {
          // Simulate a stored relationship pointing at the same agent ID on
          // another host. The local hierarchy API only moves local agents.
          await host.daemon.agentManager.closeAgent(childId);
          const child = await host.daemon.agentStorage.get(childId);
          if (!child) throw new Error("Expected the child to survive close in storage");
          await host.daemon.agentStorage.upsert({
            ...child,
            labels: { ...child.labels, "paseo.parent-server-id": "different-parent-host" },
          });
          break;
        }
        case "archive parent":
          await client.archiveAgent(parent.id);
          break;
      }
      expect(received()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect.poll(readReports).toEqual([]);
      expect(received()).toHaveLength(expectsDelivery ? 1 : 0);
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  },
);

test.each(["completed", "blocked", "archive", "detach"] as const)(
  "handles %s parent report delivery on a one-way link across reconnect",
  { timeout: 30000 },
  async (scenario) => {
    const status = scenario === "blocked" ? "blocked" : "completed";
    const parentPrompts: string[] = [];
    const held = Promise.withResolvers<void>();
    cleanup.push(async () => held.resolve());
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
        beforeTurnComplete: async (prompt) => {
          if (String(prompt).includes("Hold this parent turn")) await held.promise;
        },
      }),
    });
    const b = await daemon();
    const origin = await api(a);
    const destination = await api(b);
    let omitAcknowledgments = false;
    const wire = await hostWire(b, { omitReportAcknowledgments: () => omitAcknowledgments });
    const saved = await origin.paseo.hosts.add({ connection: wire.connection });
    const bId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Report recipient",
    });
    const toolsFor = async (host: TestPaseoDaemon, agentId: string) => {
      const client = new Client({ name: "explicit-reporting", version: "1" });
      cleanup.push(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${agentId}`),
        ),
      );
      return client;
    };
    const parentTools = await toolsFor(a, parent.id);
    const { id: childId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Remote explicit child",
      { reporting: "explicit" },
    );
    const reportFile = join(b.paseoHome, "finish-followup-reports.json");
    const readReports = async () => JSON.parse(await readFile(reportFile, "utf8"));
    const { structuredContent } = await promptRemoteChild(
      parentTools,
      bId,
      childId,
      "Work on the task",
      status === "blocked",
    );
    const { guidance } = structuredContent as { guidance?: string };
    expect((await destination.client.fetchAgent(childId))?.agent.labels).toHaveProperty(
      ["paseo.parent-reporting"],
      "explicit",
    );
    expect((await destination.client.waitForFinish(childId, 5000)).status).toBe("idle");
    if (status === "blocked") {
      expect(guidance).toContain("You will get notified");
      await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
      expect(parentPrompts[0]).toContain('event="finished"');
      // Confirm the opt-in automatic report before withholding the explicit report's receipt.
      await expect.poll(readReports, { timeout: 15000 }).toEqual([]);
    } else {
      expect(guidance).toContain("Queued for delivery");
      expect(guidance).not.toContain("You will get notified");
      expect(parentPrompts).toEqual([]);
    }
    if (scenario === "archive" || scenario === "detach") {
      await origin.client.sendMessage(parent.id, "Hold this parent turn");
      await expect.poll(() => parentPrompts).toHaveLength(1);
    }
    const beforeReport = parentPrompts.length;
    omitAcknowledgments = scenario === "completed" || scenario === "blocked";

    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    expect((await destination.paseo.hosts.list()).hosts).toEqual([]);
    const childTools = await toolsFor(b, childId);
    const submitted = await childTools.callTool({
      name: "report_to_parent",
      arguments: { status, summary: "Review the changes" },
    });
    expect(submitted.isError, JSON.stringify(submitted)).not.toBe(true);
    expect(submitted.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      messageId: expect.any(String),
    });
    const { messageId } = submitted.structuredContent as { messageId: string };
    expect(await readReports()).toMatchObject([
      { id: messageId, report: { parentReportStatus: status } },
    ]);
    expect(parentPrompts).toHaveLength(beforeReport);

    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    const pulls = () =>
      wire.frames.filter(
        (frame) => frame.direction === "fromB" && !frame.binary && frame.bytes.includes(messageId),
      ).length;
    if (scenario === "archive" || scenario === "detach") {
      await expect.poll(pulls, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
      if (scenario === "archive") {
        try {
          await origin.client.archiveAgent(parent.id);
        } finally {
          held.resolve();
        }
        await expect
          .poll(async () => (await origin.client.fetchAgent(parent.id))?.agent.archivedAt)
          .toBeTruthy();
        await expect
          .poll(
            async () => {
              const filename = join(a.paseoHome, "finish-followup-watches.json");
              return JSON.parse(await readFile(filename, "utf8"));
            },
            { timeout: 15000 },
          )
          .toEqual([]);
        expect((await origin.client.fetchAgent(parent.id))?.agent.archivedAt).toBeTruthy();
      } else {
        await destination.client.detachAgent(childId);
        held.resolve();
        await expect.poll(readReports, { timeout: 15000 }).toEqual([]);
      }
      expect(parentPrompts).toHaveLength(beforeReport);
      return;
    }
    await expect.poll(pulls, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    expect(await readReports()).toHaveLength(1);
    omitAcknowledgments = false;
    await expect.poll(readReports, { timeout: 15000 }).toEqual([]);
    expect(parentPrompts).toHaveLength(beforeReport + 1);
    expect(parentPrompts.at(-1)).toContain(`Report to parent (${status}):`);
    expect(parentPrompts.at(-1)).toContain(`source-agent-id="${childId}"`);
    expect(parentPrompts.at(-1)).toContain("Review the changes");
  },
);

test.each([
  "first prompt",
  "later prompt",
  "reverse route",
  "reverse dispatch then pull",
  "reverse rejection then pull",
  "reverse reopen failure then pull",
  "reverse outcome unknown",
  "legacy text then pull",
] as const)("%s delivers a cross-host grandchild follow-up", { timeout: 40000 }, async (when) => {
  const parentPrompts: string[] = [];
  const reverse = when.startsWith("reverse ");
  const legacyText = when === "legacy text then pull";
  const reopenFails = when === "reverse reopen failure then pull";
  const outcomeUnknown = when === "reverse outcome unknown";
  const failure = new Map([
    ["reverse rejection then pull", "Provider refused the request"],
    ["reverse reopen failure then pull", "is stale after its plugin reloaded"],
    ["reverse outcome unknown", "Provider transport interrupted after submission"],
  ]).get(when);
  let rejectedStart = false;
  let rejectedReopen = false;
  const prepareParent = "Prepare to receive completion notifications.";
  const agentClients = createTestAgentClients({
    onStartTurn: (prompt) => {
      if (prompt !== prepareParent) parentPrompts.push(String(prompt));
    },
    beforeResumeSession: async () => {
      if (reopenFails && rejectedStart && !rejectedReopen) {
        rejectedReopen = true;
        throw new Error("Provider did not reopen");
      }
    },
  });
  if (failure) {
    const provider = agentClients.claude!;
    const create = provider.createSession.bind(provider);
    vi.spyOn(provider, "createSession").mockImplementation(async (...args) => {
      const session = await create(...args);
      const start = session.startTurn.bind(session);
      session.startTurn = async (prompt, options) => {
        if (!rejectedStart && String(prompt).includes('event="finished"')) {
          rejectedStart = true;
          if (reopenFails) {
            const handle = session.describePersistence();
            if (!handle) throw new Error("The parent has no saved provider session");
            throw new StaleProviderSessionError(handle.sessionId);
          }
          if (outcomeUnknown) throw new Error(failure);
          throw new AgentTurnStartRejectedError(failure);
        }
        return start(prompt, options);
      };
      return session;
    });
  }
  const a = await daemon({ mcpEnabled: true, agentClients });
  const b = await daemon({ mcpEnabled: true });
  const origin = await api(a);
  const destination = await api(b);
  const saved = await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.staticDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const parent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Parent",
    ...(failure ? { prompt: prepareParent } : {}),
  });
  if (failure) expect((await origin.client.waitForFinish(parent.id, 5000)).status).toBe("idle");
  const toolsFor = async (host: TestPaseoDaemon, agentId: string) => {
    const client = new Client({ name: "delegation", version: "1" });
    cleanup.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${host.port}/mcp/agents?callerAgentId=${agentId}`),
      ),
    );
    return client;
  };
  const parentTools = await toolsFor(a, parent.id);
  const { id: leadId } = await seedRemoteChild(
    b,
    { id: remoteWorkspace.id, cwd: b.staticDir },
    parent.address,
    "Lead",
  );
  await promptRemoteChild(
    parentTools,
    serverId,
    leadId,
    "First lead turn",
    when === "first prompt",
  );
  // Current parents pull observed reports. Use the older capability set to exercise reverse delivery.
  const reverseWire = reverse
    ? await hostWire(a, {
        withoutSubagentInbox: true,
        omitSendConfirmation: when === "reverse dispatch then pull",
      })
    : undefined;
  if (when !== "first prompt") {
    // A queued prompt can leave the stored child closed until the turn is dispatched.
    await expect
      .poll(async () => (await destination.client.fetchAgent(leadId))?.agent.status, {
        timeout: 10000,
      })
      .toBe("idle");
  }
  if (reverseWire) {
    await destination.paseo.hosts.add({
      connection: reverseWire.connection,
    });
    await online(destination.paseo);
  } else if (when === "later prompt") {
    const prompted = await parentTools.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: leadId, prompt: "Resume delegation" },
    });
    expect(prompted.isError, JSON.stringify(prompted)).not.toBe(true);
  }
  const storedWatches = async () => {
    const file = join(b.paseoHome, "finish-followup-watches.json");
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const initialNotifications = reverse || legacyText ? 0 : 1;
  if (initialNotifications > 0) {
    await expect.poll(() => parentPrompts.length, { timeout: 10000 }).toBe(1);
    expect(parentPrompts[0]).toContain(`source-agent-id="${leadId}"`);
  }
  await expect.poll(storedWatches).toHaveLength(1);
  await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
  const leadTools = await toolsFor(b, leadId);
  const leaf = await leadTools.callTool({
    name: "create_agent",
    arguments: {
      workspaceId: remoteWorkspace.id,
      provider: "claude/claude-test",
      title: "Leaf",
      initialPrompt: "Finish local work",
      settings: { modeId: "full-access" },
    },
  });
  expect(leaf.isError, JSON.stringify(leaf)).not.toBe(true);
  const storedReports = () =>
    readFile(join(b.paseoHome, "finish-followup-reports.json"), "utf8")
      .then(JSON.parse)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
  const sendLegacy = (report: z.infer<typeof AgentFinishReportSchema>) =>
    origin.client.sendMessage(parent.id, report.prompt, {
      messageId: report.id,
      sourceAgentId: leadId,
      sourceAgentServerId: serverId,
      activeTurnBehavior: "steer",
      waitForDispatch: true,
    });
  if (failure) {
    if (!reverseWire) throw new Error("The reverse route was not captured");
    const response = () =>
      reverseWire.frames
        .filter((frame) => frame.direction === "fromB" && !frame.binary)
        .flatMap(({ bytes }) => {
          const envelope = JSON.parse(bytes.toString());
          if (envelope.message?.type !== "hosts.route.frame") return [];
          const message = JSON.parse(envelope.message.payload.data).message;
          return message?.type === "send_agent_message_response" ? [message.payload] : [];
        });
    await expect.poll(response, { timeout: 10000 }).toEqual([
      expect.objectContaining({
        accepted: false,
        error: expect.stringContaining(failure),
      }),
    ]);
    expect(rejectedReopen).toBe(reopenFails);
    expect(parentPrompts).toEqual([]);
    const reports = await storedReports();
    expect(reports).toMatchObject([{ report: { id: expect.any(String), event: "finished" } }]);
    if (outcomeUnknown) {
      const report = AgentFinishReportSchema.parse(reports[0].report);
      const receiptDir = join(a.paseoHome, "agent-requests");
      const files = await readdir(receiptDir);
      expect(files).toHaveLength(1);
      expect(JSON.parse(await readFile(join(receiptDir, files[0]!), "utf8"))).toMatchObject({
        state: "pending",
      });
      await expect(sendLegacy(report)).rejects.toThrow("agent_request_outcome_unknown");
      expect(await storedReports()).toEqual(reports);
      expect(parentPrompts).toEqual([]);
      return;
    }
    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
  }
  if (reverse) {
    await expect.poll(() => parentPrompts.length, { timeout: 10000 }).toBe(1);
    expect(parentPrompts[0]).toContain(`source-agent-id="${leadId}"`);
    expect(parentPrompts[0]).toContain(`source-server-id="${serverId}"`);
    expect(parentPrompts[0]).toContain('event="finished"');
    if (when === "reverse dispatch then pull") {
      expect(await storedReports()).toHaveLength(1);
      await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
      await online(origin.paseo);
    }
    await expect.poll(storedReports, { timeout: 15000 }).toEqual([]);
    expect(parentPrompts).toHaveLength(1);
    return;
  }
  await expect.poll(storedReports, { timeout: 10000 }).toHaveLength(1);
  expect(parentPrompts).toHaveLength(initialNotifications);
  expect((await destination.paseo.hosts.list()).hosts).toEqual([]);
  const direct = await destination.client.pullAgentFinishReports(leadId, parent.id, []);
  expect(direct).toMatchObject({ ownsChild: false, reports: [], error: expect.any(String) });

  const [stored] = await storedReports();
  const report = AgentFinishReportSchema.parse(stored?.report);
  if (legacyText) {
    await sendLegacy(report);
    expect(parentPrompts).toHaveLength(1);
    expect(parentPrompts[0]).not.toContain('event="finished"');
    expect(parentPrompts[0]).toContain(`message-id="${report.id}"`);
  }

  await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
  await online(origin.paseo);
  await expect.poll(storedReports, { timeout: 15000 }).toEqual([]);
  expect(parentPrompts).toHaveLength(initialNotifications + 1);
  const delivered = parentPrompts[initialNotifications];
  expect(delivered).toContain(`source-agent-id="${leadId}"`);
  if (!legacyText) {
    expect(delivered).toContain('event="finished"');
    await sendLegacy(report);
  }
  await destination.client.detachAgent(leadId);
  await expect.poll(storedWatches, { timeout: 10000 }).toEqual([]);
  expect(parentPrompts).toHaveLength(initialNotifications + 1);
});

test.each(["current parent", "older parent"] as const)(
  "unbound reverse completion preserves the negotiated report fields with a %s",
  { timeout: 30_000 },
  async (version) => {
    const legacy = version === "older parent";
    const releaseFirst = Promise.withResolvers<void>();
    let dropConfirmationFor: string | undefined;
    const parentHost = await daemon();
    const childHost = await daemon({
      agentClients: createTestAgentClients({
        assistantText: (prompt) =>
          prompt.includes("First scope")
            ? "## Proposal: first scope."
            : "## Confirmation: second scope.",
      }),
    });
    const parentApi = await api(parentHost);
    const childApi = await api(childHost);
    const wire = await hostWire(parentHost, {
      withoutSubagentReportKinds: legacy,
      holdFinishNotification: (text) =>
        !legacy && text.includes("first scope") ? releaseFirst.promise : undefined,
      disconnectOnSendConfirmation: (requestId) => requestId === dropConfirmationFor,
    });
    cleanup.push(async () => releaseFirst.resolve());
    await childApi.paseo.hosts.add({ connection: wire.connection });
    const childServerId = (await online(childApi.paseo)).self.serverId;
    const parentWorkspace = await parentApi.paseo.workspaces.create({
      source: { kind: "directory", path: parentHost.staticDir },
    });
    const childWorkspace = await childApi.paseo.workspaces.create({
      source: { kind: "directory", path: childHost.staticDir },
    });
    const parent = await parentWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
    });
    const createdAt = "2024-06-01T09:00:00.000Z";
    const placement = { id: childWorkspace.id, cwd: childHost.staticDir };
    const first = await seedRemoteChild(childHost, placement, parent.address, "First child", {
      createdAt,
    });
    const second = await seedRemoteChild(childHost, placement, parent.address, "Second child");
    const stored = () =>
      createJsonFinishSubscriptionStore(childHost.paseoHome, "finish-followup-reports.json").list();
    const wires = () =>
      wire.frames
        .filter(({ direction, binary }) => direction === "toB" && !binary)
        .flatMap(({ bytes }) => {
          const outer = JSON.parse(bytes.toString()).message;
          if (outer?.type !== "hosts.route.frame.request") return [];
          const message = JSON.parse(outer.data).message;
          return message?.type === "send_agent_message_request" ? [message] : [];
        });
    const reports = async () =>
      (await parentApi.client.fetchAgentTimeline(parent.id)).entries.flatMap((row) =>
        row.item.type === "tool_call" && row.item.agentMessage?.event === "finished"
          ? [{ message: row.item.agentMessage, timestamp: row.timestamp }]
          : [],
      );

    await childApi.client.sendMessage(first.id, "First scope");
    await expect.poll(wires, { timeout: 8000 }).toHaveLength(1);
    const firstWire = wires()[0];
    expect(firstWire).toMatchObject({ sourceAgentId: first.id, sourceAgentEvent: "finished" });
    if (legacy) {
      expect(firstWire).not.toHaveProperty("sourceAgentReport");
      await expect.poll(reports, { timeout: 8000 }).toMatchObject([
        {
          message: { reportKind: "proposal", sender: { id: first.id, serverId: childServerId } },
        },
      ]);
      await expect.poll(stored).toEqual([]);
      return;
    }
    const [{ report: savedFirst }] = await stored();
    expect(savedFirst).toMatchObject({
      reportKind: "proposal",
      reportCreatedAt: createdAt,
      reportedAt: expect.any(String),
    });
    expect(firstWire.sourceAgentReport).toEqual({
      reportKind: "proposal",
      reportCreatedAt: createdAt,
      reportLastActiveAt: savedFirst!.reportedAt,
    });
    await childApi.client.sendMessage(second.id, "Second scope");
    await expect
      .poll(reports, { timeout: 8000 })
      .toMatchObject([{ message: { reportKind: "confirmation", sender: { id: second.id } } }]);
    await expect
      .poll(async () => (await stored()).map(({ report }) => report?.id))
      .toEqual([savedFirst!.id]);
    dropConfirmationFor = firstWire.requestId;
    releaseFirst.resolve();
    await expect.poll(reports, { timeout: 8000 }).toHaveLength(2);
    const [newer, delayed] = await reports();
    expect(delayed!.message).toMatchObject({
      sender: { id: first.id, serverId: childServerId },
      reportKind: "proposal",
      reportCreatedAt: createdAt,
      reportLastActiveAt: savedFirst!.reportedAt,
    });
    expect(Date.parse(delayed!.message.reportLastActiveAt!)).toBeLessThan(
      Date.parse(newer!.message.reportLastActiveAt!),
    );
    expect(Date.parse(delayed!.message.reportLastActiveAt!)).toBeLessThan(
      Date.parse(delayed!.timestamp),
    );
    await expect.poll(stored, { timeout: 15_000 }).toEqual([]);
    const attempts = wires().filter(({ messageId }) => messageId === firstWire.messageId);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].requestId).not.toBe(firstWire.requestId);
    expect(attempts[1].sourceAgentReport).toEqual(firstWire.sourceAgentReport);

    // Even the parent host's local owner connection cannot claim remote finish provenance.
    await expect(
      parentApi.client.sendMessage(parent.id, "Forged completion", {
        sourceAgentId: first.id,
        sourceAgentServerId: childServerId,
        sourceAgentEvent: "finished",
        sourceAgentReport: firstWire.sourceAgentReport,
        activeTurnBehavior: "queue",
        waitForDispatch: true,
      }),
    ).rejects.toThrow("Report metadata requires an authenticated queued completion notification");
    expect(await reports()).toHaveLength(2);
  },
);

test.each(["legacy route", "no dispatch confirmation"] as const)(
  "ordinary remote delegation keeps qualified prompts and finish notifications with %s",
  { timeout: 30000 },
  async (delegationCapabilities) => {
    const parentPrompts: string[] = [];
    const childPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => childPrompts.push(String(prompt)),
      }),
    });
    const wire = await hostWire(b, { delegationCapabilities });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: wire.connection });
    const directory = await online(origin.paseo);
    const serverId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const config = { provider: "claude/claude-test", modeId: "full-access" };
    const parent = await workspace.agents.create({ config });
    const tools = new Client({ name: "legacy-delegation", version: "1" });
    cleanup.push(() => tools.close());
    await tools.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const { id: agentId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Ordinary remote child",
    );
    await destination.client.sendMessage(agentId, "Initialize child", { waitForDispatch: true });
    expect((await destination.client.waitForFinish(agentId, 5000)).status).toBe("idle");
    const sends = () =>
      wire.frames
        .filter(({ direction, binary }) => direction === "toB" && !binary)
        .flatMap(({ bytes }) => {
          const outer = JSON.parse(bytes.toString());
          if (outer.message?.type !== "hosts.route.frame.request") return [];
          const inner = JSON.parse(outer.message.data);
          return inner.message?.type === "send_agent_message_request" ? [inner.message] : [];
        });

    const prompt = "Run the ordinary delegated task";
    const send = await tools.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId, prompt },
    });
    expect(send.isError, JSON.stringify(send)).not.toBe(true);
    expect(send.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
    expect(sends()).toEqual([
      expect.objectContaining({
        agentId,
        text: prompt,
        sourceAgentId: parent.id,
        sourceAgentServerId: directory.self.serverId,
      }),
    ]);
    expect(sends()[0]).not.toHaveProperty("waitForDispatch");
    expect(sends()[0]).not.toHaveProperty("notifyDirectParentOnFinish");
    await expect
      .poll(() => childPrompts, { timeout: 10000 })
      .toEqual([expect.stringContaining("Initialize child"), expect.stringContaining(prompt)]);
    await expect
      .poll(() => parentPrompts, { timeout: 10000 })
      .toEqual([expect.stringContaining('event="finished"')]);
    expect(parentPrompts[0]).toContain(`source-agent-id="${agentId}"`);
    expect(parentPrompts[0]).toContain(`source-server-id="${serverId}"`);

    // Main Control uses stricter delivery for this same child on the same saved connection.
    await origin.client.setAgentMainControl(parent.id, true);
    const restricted = await tools.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId, prompt: "Delegate with Main Control" },
    });
    expect(restricted).toMatchObject({
      isError: true,
      structuredContent: { error: expect.stringContaining("Update the") },
    });
    expect(sends()).toHaveLength(1);
  },
);

test("cross-host creation rejects agent callers and foreign parents, while human root creation succeeds", async () => {
  const a = await daemon({ mcpEnabled: true });
  const b = await daemon();
  const wire = await hostWire(b, { withoutHierarchyControl: true });
  const origin = await api(a);
  const destination = await api(b);
  await origin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.staticDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const config = { provider: "claude/claude-test", modeId: "full-access" };
  const parent = await workspace.agents.create({ config, title: "Root" });
  const lead = await workspace.agents.create({ config, title: "Lead" });
  await origin.client.setAgentParent(lead.id, parent.id);
  async function tryCreate(callerAgentId: string, title: string) {
    const client = new Client({ name: "legacy-hierarchy", version: "1" });
    cleanup.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL("http://127.0.0.1:" + a.port + "/mcp/agents?callerAgentId=" + callerAgentId),
      ),
    );
    return client.callTool({
      name: "create_agent",
      arguments: {
        serverId,
        workspaceId: remoteWorkspace.id,
        provider: config.provider,
        title,
        initialPrompt: "Remote work",
        notifyOnFinish: false,
        settings: { modeId: config.modeId },
      },
    });
  }
  for (const [caller, title] of [
    [lead, "Level-2"],
    [parent, "Level-1"],
  ] as const) {
    const rejected = await tryCreate(caller.id, title);
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toContain(AGENT_WORKSPACE_CREATION_ERROR);
  }
  const forwardedTypes = () =>
    wire.frames.flatMap(({ direction, binary, bytes }) => {
      if (direction !== "toB" || binary) return [];
      const { message } = JSON.parse(bytes.toString());
      if (message?.type !== "hosts.route.frame.request") return [];
      return [JSON.parse(message.data).message?.type];
    });
  expect(forwardedTypes()).not.toContain("agent.create.request");
  expect(forwardedTypes()).not.toContain("create_agent_request");

  const remote = await origin.paseo.hosts.client(serverId);
  const foreignChild = { config, cwd: b.staticDir, parent: parent.address };
  await expect(
    remote.workspaces.ref(remoteWorkspace.id).agents.create(foreignChild),
  ).rejects.toThrow(AGENT_WORKSPACE_CREATION_ERROR);
  await expect(
    remote.workspaces.create({
      source: { kind: "directory", path: b.paseoHome },
      agent: foreignChild,
    }),
  ).rejects.toThrow(AGENT_WORKSPACE_CREATION_ERROR);
  expect(await b.daemon.agentStorage.listAll()).toEqual([]);
  expect((await destination.paseo.workspaces.list()).entries).toHaveLength(1);

  await remote.workspaces.ref(remoteWorkspace.id).agents.create({ config, title: "Human child" });
  expect(b.daemon.agentManager.listAgents()).toHaveLength(1);
});

test("adoption checks remote descendants even when their completion notifications are disabled", async () => {
  const a = await daemon({ mcpEnabled: true });
  const b = await daemon();
  const c = await daemon();
  const origin = await api(a);
  const destination = await api(c);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const registration = await origin.paseo.hosts.add({ connection: `127.0.0.1:${c.port}` });
  await expect
    .poll(async () => (await origin.paseo.hosts.list()).hosts.map((host) => host.status))
    .toEqual(["online", "online"]);
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.staticDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: c.staticDir },
  });
  const config = { provider: "claude/claude-test", modeId: "full-access" };
  const create = (title: string) => workspace.agents.create({ config, title });
  const newParent = await create("New parent");
  const branch = await create("Branch");
  const child = await create("Local child");
  const unrelated = await create("Unrelated");
  await origin.client.setAgentParent(child.id, branch.id);

  const { id: remoteAgentId } = await seedRemoteChild(
    c,
    { id: remoteWorkspace.id, cwd: c.staticDir },
    child.address,
    "Remote grandchild",
    { depth: 2 },
  );
  await expect(origin.client.setAgentParent(branch.id, newParent.id)).rejects.toThrow(
    "while it has subagents on another host",
  );
  await destination.client.archiveAgent(remoteAgentId);
  await expect(origin.client.setAgentParent(branch.id, newParent.id)).rejects.toThrow(
    "while it has subagents on another host",
  );
  const history = vi
    .spyOn(c.daemon.agentStorage, "listActive")
    .mockRejectedValueOnce(new Error("History temporarily unavailable"));
  try {
    await expect(origin.client.setAgentParent(unrelated.id, newParent.id)).rejects.toThrow(
      "a connected host could not be checked",
    );
  } finally {
    history.mockRestore();
  }
  await origin.client.setAgentParent(unrelated.id, newParent.id);

  await origin.paseo.hosts.update(registration.registrationId, { enabled: false });
  await expect(origin.client.setAgentParent(branch.id, newParent.id)).rejects.toThrow(
    "a connected host could not be checked",
  );
  await origin.client.setAgentParent(unrelated.id, branch.id);
});

test("attach keeps the previous relationship when finish intent cannot be saved", async () => {
  const finish = Promise.withResolvers<void>();
  const a = await daemon({
    agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
  });
  cleanup.push(async () => finish.resolve());
  const origin = await api(a);
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.staticDir },
  });
  const config = { provider: "claude/claude-test", modeId: "full-access" };
  const first = await workspace.agents.create({ config, title: "Previous parent" });
  const next = await workspace.agents.create({ config, title: "New parent" });
  const child = await workspace.agents.create({ config, title: "Busy child" });
  await origin.client.setAgentParent(child.id, first.id);
  await origin.client.sendAgentMessage(child.id, "Hold");
  expect((await origin.client.fetchAgent(child.id))?.agent.status).toBe("running");
  const storePath = join(a.paseoHome, "finish-subscriptions.json");
  // Replace the fixture store path temporarily so the next atomic rename fails.
  await rm(storePath, { force: true });
  await mkdir(storePath);
  try {
    await expect(origin.client.setAgentParent(child.id, next.id)).rejects.toThrow();
    expect((await origin.client.fetchAgent(child.id))?.agent.labels).toMatchObject({
      "paseo.parent-agent-id": first.id,
    });
  } finally {
    await rm(storePath, { recursive: true });
  }
});

test(
  "durable remote finish intent survives origin restart and unavailable-host recovery",
  { timeout: 60000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "durable-remote-origin-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const clients = () =>
      createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      });
    const a = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const origin = await api(a);
    const destination = await api(b);
    const wire = await hostWire(b, { delegationCapabilities: "no dispatch confirmation" });
    const saved = await origin.paseo.hosts.add({ connection: wire.connection });
    const directory = await online(origin.paseo);
    const remoteId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Remote parent",
    });
    const mcp = new Client({ name: "durable-remote-parent", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    cleanup.push(() => mcp.close());
    const { id: childId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Remote child",
    );
    await promptRemoteChild(mcp, remoteId, childId, "Keep working while origin restarts");
    await expect
      .poll(async () => (await destination.client.fetchAgent(childId))?.agent.status, {
        timeout: 5000,
      })
      .toBe("running");
    const records = async (home: string) =>
      JSON.parse(await readFile(join(home, "finish-subscriptions.json"), "utf8"));
    expect(await records(a.paseoHome)).toHaveLength(1);
    // An unavailable saved route must retain intent, including through a restart.
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await origin.paseo.dispose();
    await origin.client.close();
    await mcp.close();
    await a.close();
    const restarted = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const recovered = await api(restarted);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    expect(parentPrompts).toEqual([]);
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    await recovered.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(recovered.paseo);
    expect(parentPrompts).toEqual([]);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain(`Agent ${childId}`);
    expect(parentPrompts[0]).toContain(`Server: ${remoteId}`);
    expect(parentPrompts[0]).toContain('event="finished"');
    await expect.poll(() => records(restarted.paseoHome), { timeout: 5000 }).toEqual([]);
  },
);

test(
  "a local child inherits the Main Control caller's original same-provider settings",
  { timeout: 30000 },
  async () => {
    const launchedOptions = new Map<string, unknown>();
    const a = await daemon({
      agentClients: createTestAgentClients({
        beforeCreateSession: async (config) => {
          launchedOptions.set(config.provider, config.providerOptions);
        },
      }),
    });
    const origin = await api(a);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const parent = await workspace.agents.create({
      config: {
        provider: "claude/claude-test",
        modeId: "bypassPermissions",
        options: { disallowedTools: ["Bash"], fast_mode: false },
      },
      title: "Mode parent",
    });
    await origin.client.setAgentMainControl(parent.id, true);
    const mcp = new Client({ name: "mode-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const childMode = async (
      provider: string,
      settings?: { modeId: string; features?: Record<string, unknown> },
    ) => {
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          provider,
          title: "Mode child",
          initialPrompt: "Report your mode",
          settings,
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const childId = (response.structuredContent as { agentId: string }).agentId;
      return (await origin.client.fetchAgent(childId))?.agent.currentModeId;
    };

    expect(await childMode("claude/claude-test")).toBe("bypassPermissions");
    expect(launchedOptions.get("claude")).toMatchObject({
      disallowedTools: ["Bash"],
      fast_mode: false,
    });
    expect(
      await childMode("claude/claude-test", { modeId: "default", features: { fast_mode: true } }),
    ).toBe("default");
    expect(launchedOptions.get("claude")).toMatchObject({
      disallowedTools: ["Bash"],
      fast_mode: true,
    });
    // A different provider needs its own mode and does not inherit Claude's options.
    expect(await childMode("codex/gpt-5.4", { modeId: "full-access" })).toBe("full-access");
    expect(launchedOptions.get("codex")).not.toEqual(
      expect.objectContaining({ disallowedTools: expect.anything() }),
    );
    expect(launchedOptions.get("codex")).not.toEqual(
      expect.objectContaining({ fast_mode: expect.anything() }),
    );
  },
);

test(
  "remote finish observation survives a permission checkpoint until resumed completion",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const a = await daemon({
      mcpEnabled: true,
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const origin = await api(a);
    const destination = await api(b);
    const wire = await hostWire(b, { delegationCapabilities: "no dispatch confirmation" });
    await origin.paseo.hosts.add({ connection: wire.connection });
    const directory = await online(origin.paseo);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Permission parent",
    });
    const mcp = new Client({ name: "permission-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const { id: childId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Permission child",
      { modeId: "default" },
    );
    await promptRemoteChild(
      mcp,
      directory.hosts[0]!.serverId!,
      childId,
      "Run rm -f permission.txt",
    );
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="permission-required"');
    expect(parentPrompts[0]).toContain("respond_to_permission");
    const child = (await destination.client.fetchAgent(childId))!.agent;
    expect(child.pendingPermissions).toHaveLength(1);
    expect(
      JSON.parse(await readFile(join(a.paseoHome, "finish-subscriptions.json"), "utf8")),
    ).toHaveLength(1);
    await destination.client.respondToPermission(childId, child.pendingPermissions[0]!.id, {
      behavior: "allow",
    });
    expect(parentPrompts).toHaveLength(1);
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain('event="finished"');
    await expect
      // Provider start precedes dispatch acknowledgment and the durable removal commit.
      .poll(
        async () =>
          JSON.parse(await readFile(join(a.paseoHome, "finish-subscriptions.json"), "utf8")),
        {
          timeout: 10000,
          message: "Parent accepted completion; waiting for durable intent removal",
        },
      )
      .toEqual([]);
  },
);

test("a direct-parent permission lookup stops when its host channel closes", async () => {
  const errors: string[] = [];
  const host = await daemon({
    logger: pino({ level: "error" }, { write: (line) => errors.push(JSON.parse(line).msg) }),
  });
  const { client } = await api(host);
  const routeId = await client.openHostLink("permission-lookup-close");
  const responses: WSOutboundMessage[] = [];
  const closed = Promise.withResolvers<void>();
  const unsubscribe = client.subscribeRawMessages((message) => {
    if (message.type === "hosts.route.frame" && message.payload.subscriptionId === routeId)
      responses.push(WSOutboundMessageSchema.parse(JSON.parse(message.payload.data)));
    if (message.type === "hosts.route.closed" && message.payload.subscriptionId === routeId)
      closed.resolve();
  });
  cleanup.push(async () => unsubscribe());
  await client.sendHostFrame(
    routeId,
    JSON.stringify({
      type: "hello",
      clientId: "permission-lookup-close",
      clientType: "mcp",
      protocolVersion: 1,
      producer: { serverId: "parent-host", sourceId: "mcp-direct-parent:parent" },
    }),
  );
  await expect
    .poll(() => responses)
    .toContainEqual(
      expect.objectContaining({
        type: "session",
        message: expect.objectContaining({
          payload: expect.objectContaining({
            status: "server_info",
            sourceId: "route:owner:parent-host:mcp-direct-parent%3Aparent:direct-parent",
          }),
        }),
      }),
    );
  const respond = (requestId: string) =>
    client.sendHostFrame(
      routeId,
      JSON.stringify({
        type: "session",
        message: {
          type: "agent_permission_response",
          agentId: "missing-child",
          requestId,
          response: { behavior: "allow" },
        },
      }),
    );
  await respond("connected-denial");
  await expect
    .poll(() => responses)
    .toContainEqual({
      type: "session",
      message: {
        type: "rpc_error",
        payload: {
          requestId: "connected-denial",
          requestType: "agent_permission_response",
          code: "access_denied",
          error: "You can only manage your direct subagents.",
        },
      },
    });

  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof host.daemon.agentStorage.get>>>();
  const lookup = vi.spyOn(host.daemon.agentStorage, "get").mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  try {
    await respond("denial-after-close");
    await started.promise;
    client.closeHostRoute(routeId);
    await closed.promise;
    pending.resolve(null);
    // Drain the lookup and dispatch continuations after the server confirms close.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(errors).not.toContain("Failed to parse/handle message");
    await client.ping();
  } finally {
    lookup.mockRestore();
    pending.resolve(null);
  }
});

test(
  "disabled remote send rejects unsent finish intent before reconnecting to an idle child",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({ agentClients: createTestAgentClients() });
    const origin = await api(a);
    const destination = await api(b);
    const saved = await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const serverId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Parent",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Idle child",
    });
    const mcp = new Client({ name: "offline-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: child.id, prompt: "Never sent" },
    });
    expect(response.isError).toBe(true);
    // A rejected send need not write the store. Read a fresh view for each assertion.
    const records = () => createJsonFinishSubscriptionStore(a.paseoHome).list();
    expect(await records()).toEqual([]);
    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("idle");
    expect(await records()).toEqual([]);
    expect(parentPrompts).toEqual([]);
  },
);

test.each(["removed", "disabled"] as const)(
  "%s remote destination reports unknown child status and consumes its finish subscription",
  { timeout: 30000 },
  async (availability) => {
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => finish.resolve());
    const a = await daemon({
      mcpEnabled: true,
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
    });
    const origin = await api(a);
    const destination = await api(b);
    const wire = await hostWire(b, { delegationCapabilities: "no dispatch confirmation" });
    const saved = await origin.paseo.hosts.add({ connection: wire.connection });
    const directory = await online(origin.paseo);
    const serverId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Parent",
    });
    const mcp = new Client({ name: "removed-host-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const { id: childId } = await seedRemoteChild(
      b,
      { id: remoteWorkspace.id, cwd: b.staticDir },
      parent.address,
      "Child",
    );
    await promptRemoteChild(mcp, serverId, childId, "Held work");
    await expect
      .poll(async () => (await destination.client.fetchAgent(childId))?.agent.status, {
        timeout: 5000,
      })
      .toBe("running");
    if (availability === "removed") await origin.paseo.hosts.remove(saved.registrationId);
    else await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain(`Status of child agent ${childId}`);
    expect(parentPrompts[0]).toContain(`Server: ${serverId}`);
    expect(parentPrompts[0]).toContain(
      availability === "removed"
        ? `Host ${serverId} was removed or is unavailable.`
        : `Could not observe child agent ${childId} on host ${serverId} after three failed attempts.`,
    );
    expect(parentPrompts[0]).toContain("is unknown.");
    expect(parentPrompts[0]).not.toContain("finished.");
    await expect
      .poll(
        async () =>
          JSON.parse(await readFile(join(a.paseoHome, "finish-subscriptions.json"), "utf8")),
        { timeout: 10000 },
      )
      .toEqual([]);
    if (availability === "removed")
      await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    else await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    finish.resolve();
    const completed = await destination.client.waitForFinish(childId, 5000);
    expect(completed.final?.status).toBe("idle");
    expect(parentPrompts).toHaveLength(1);
    expect(
      JSON.parse(await readFile(join(a.paseoHome, "finish-subscriptions.json"), "utf8")),
    ).toEqual([]);
  },
);

test(
  "a 50 MiB timeline crosses a routed host without dropping content or the route",
  { timeout: 30000 },
  async () => {
    const b = await daemon();
    const a = await daemon();
    const destination = await api(b);
    const origin = await api(a);
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Large history",
    });
    // Keep each row below the established item budget; exercise transport size across rows.
    const text = "x".repeat(240 * 1024);
    const rowCount = 220;
    for (let index = 0; index < rowCount; index++) {
      await b.daemon.agentManager.appendTimelineItem(agent.id, { type: "user_message", text });
    }
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const remote = await origin.paseo.hosts.client(serverId);
    const response = await remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
    const messages = response.entries.flatMap((row) =>
      row.item.type === "user_message" ? [row.item.text] : [],
    );
    expect(messages).toHaveLength(rowCount);
    expect(messages.every((message) => message === text)).toBe(true);
    expect(
      messages.reduce((bytes, message) => bytes + Buffer.byteLength(message), 0),
    ).toBeGreaterThan(50 * 1024 * 1024);
    expect((await remote.workspaces.list()).entries).toHaveLength(1);
    await remote.dispose();
  },
);

test("a host channel waits for its downstream consumer without blocking sibling requests", async () => {
  const b = await daemon();
  const destination = await api(b);
  const workspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.staticDir },
  });
  const agent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Flow-controlled history",
  });
  const text = "x".repeat(240 * 1024);
  for (let index = 0; index < 50; index++)
    await b.daemon.agentManager.appendTimelineItem(agent.id, { type: "user_message", text });

  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "held-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const received = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let binaryFrames = 0;
  channel.onMessage((_data, binary) => {
    if (!binary) return;
    binaryFrames++;
    received.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "held-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  const remote = createPaseoApi(consumer);
  cleanup.push(async () => {
    forward.resolve();
    await remote.dispose();
    await consumer.close();
  });
  await consumer.connect();
  const history = remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
  void history.catch(() => {}); // Cleanup can close the request after an earlier assertion fails.
  await received.promise;
  // A round trip on the same physical link must progress while this channel is held.
  await destination.client.ping();
  expect(binaryFrames).toBe(1);
  forward.resolve();
  const response = await history;
  const messages = response.entries.flatMap((row) =>
    row.item.type === "user_message" ? [row.item.text] : [],
  );
  expect(messages).toHaveLength(50);
  expect(messages.every((message) => message === text)).toBe(true);
  await consumer.ping();
});

test("small host-channel responses fill the window before earlier forwarding completes", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "concurrent-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const first = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let responses = 0;
  channel.onMessage((data, binary) => {
    if (binary || JSON.parse(String(data)).message?.type !== "pong") return;
    responses++;
    first.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "concurrent-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(async () => {
    forward.resolve();
    await consumer.close();
  });
  await consumer.connect();
  const requests = Promise.all(Array.from({ length: 10 }, () => consumer.ping()));
  void requests.catch(() => {});
  await first.promise;
  await destination.client.ping();
  await destination.client.ping();
  expect(responses).toBe(10);
  forward.resolve();
  await requests;
});

test("legacy host links receive no acknowledgment messages", async () => {
  const b = await daemon();
  const wire = await hostWire(b, { legacyFlowControl: true });
  const origin = createHostClient(wire.connection, {
    clientId: "legacy-flow-origin",
    reconnect: { enabled: false },
  });
  cleanup.push(() => origin.close());
  await origin.connect();
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "legacy-flow-consumer",
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(
      origin,
      b.daemon.getServerId()!,
      "legacy",
      null,
      true,
    ),
  });
  cleanup.push(() => consumer.close());
  await consumer.connect();
  await consumer.ping();
  await origin.ping();
  const operations = wire.frames
    .filter((frame) => !frame.binary && frame.direction === "toB")
    .map((frame) => JSON.parse(frame.bytes.toString()).message?.type);
  expect(operations).toContain("hosts.link.open.request");
  expect(operations).not.toContain("hosts.link.ack.request");
});

test("mixed asynchronous and synchronous receiver failures close only their host channel", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "failing-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const failed = Promise.withResolvers<unknown>();
  channel.onError(failed.resolve);
  channel.onMessage(async () => {
    throw new Error("asynchronous receiver failure");
  });
  channel.onMessage(() => {
    throw new Error("synchronous receiver failure");
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "failing-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(() => consumer.close());
  const connecting = consumer.connect().catch((error: unknown) => error);
  expect(await failed.promise).toBeInstanceOf(Error);
  await connecting;
  expect(consumer.isConnected).toBe(false);
  await destination.client.ping();
});

test("a pre-write host budget rejection leaves sibling routes connected", async () => {
  const { HostTransportBudget } = await import("@getpaseo/client/node");
  const b = await daemon();
  const origin = createHostClient(
    `127.0.0.1:${b.port}`,
    { clientId: "budget-origin", reconnect: { enabled: false } },
    new HostTransportBudget(1024 * 1024),
  );
  cleanup.push(() => origin.close());
  await origin.connect();
  const serverId = origin.getLastServerInfoMessage()!.serverId;
  const routeIds = [
    await origin.openHostLink("budget-first"),
    await origin.openHostLink("budget-sibling"),
  ];
  const peers = routeIds.map(
    (id, index) =>
      new DaemonClient({
        url: "ws://host-link/ws",
        clientId: `budget-child-${index}`,
        reconnect: { enabled: false },
        transportFactory: createHostChannelTransport(origin, serverId, `budget-${index}`, id),
      }),
  );
  for (const peer of peers) {
    cleanup.push(() => peer.close());
    await peer.connect();
  }
  await expect(async () =>
    origin.sendHostFrame(routeIds[0]!, new Uint8Array(2 * 1024 * 1024)),
  ).rejects.toMatchObject({ code: "resource_limit" });
  await peers[1]!.ping({ timeoutMs: 2000 });
  expect([origin.isConnected, ...peers.map((peer) => peer.isConnected)]).toEqual([
    true,
    true,
    true,
  ]);
}, 30000);

test.each([false, true])(
  "remote prompt to a closed agent (archived=%s) reports its new turn instead of stale closure",
  { timeout: 30000 },
  async (archived) => {
    const parentPrompts: string[] = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: () => started.resolve(),
        beforeTurnComplete: () => finish.promise,
      }),
    });
    cleanup.push(async () => finish.resolve());
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const remoteId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.staticDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target caller",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target",
    });
    if (archived) await child.archive();
    else await b.daemon.agentManager.closeAgent(child.id);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("closed");
    const mcp = new Client({ name: "closed-target-caller", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${a.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    cleanup.push(() => mcp.close());
    const result = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId: remoteId, agentId: child.id, prompt: "Finish the new task" },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued", status: "closed" });
    await started.promise;
    expect(parentPrompts).toEqual([]);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    expect(parentPrompts[0]).not.toContain('event="closed"');
    expect((await destination.client.fetchAgent(child.id))?.agent).toMatchObject({
      status: "idle",
      archivedAt: null,
    });
    await expect
      .poll(async () =>
        JSON.parse(await readFile(join(a.paseoHome, "finish-subscriptions.json"), "utf8")),
      )
      .toEqual([]);
  },
);
