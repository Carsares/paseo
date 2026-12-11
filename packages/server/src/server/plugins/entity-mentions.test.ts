import { expect, test, vi } from "vitest";
import { searchPluginMentions } from "./entity-mentions.js";

test("routes explicit sources and consumes channel and alias prefixes", async () => {
  const searchMentionSource = vi.fn(async () => [
    {
      contactId: "contact",
      displayName: "Alice",
      targetType: "person" as const,
      operator: "send",
      identities: ["user" as const],
    },
  ]);
  const runtime = {
    listMentionSources: () => [
      { pluginId: "directory", channel: "chat", prefixes: ["contacts"] },
      { pluginId: "groups", channel: "channels", prefixes: ["team"] },
    ],
    searchMentionSource,
  };
  await expect(
    searchPluginMentions(runtime, { query: "CHAT：  alice", live: true }),
  ).resolves.toEqual({
    matchedSourcePrefix: true,
    candidates: [expect.objectContaining({ pluginId: "directory", channel: "chat" })],
  });
  expect(searchMentionSource).toHaveBeenLastCalledWith("directory", { query: "alice", live: true });
  await expect(
    searchPluginMentions(runtime, { query: "team", source: "channels" }),
  ).resolves.toMatchObject({ matchedSourcePrefix: true });
  expect(searchMentionSource).toHaveBeenLastCalledWith("groups", { query: "", live: undefined });
  await expect(
    searchPluginMentions(runtime, { query: "Alice", source: "missing" }),
  ).resolves.toEqual({
    matchedSourcePrefix: false,
    candidates: [],
  });
});
