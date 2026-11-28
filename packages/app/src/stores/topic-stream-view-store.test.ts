import { expect, it } from "vitest";
import { buildTopicAgentKey, createTopicStreamViewStore } from "./topic-stream-view-store";

it("restores local archive choices and the saved view when the store is recreated", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const scope = JSON.stringify(["host", "workspace-a", "main-a"]);
  const otherScope = JSON.stringify(["host", "workspace-b", "main-b"]);
  const agentKey = buildTopicAgentKey("host", "main-a");
  const original = createTopicStreamViewStore(storage);
  await original.persist.rehydrate();
  original.getState().setViewMode(agentKey, "topics");
  original.getState().setArchivedOnly(scope, true);
  original.getState().setTopicArchived(scope, ["msg:a", "msg:b"], true);
  original.getState().setTopicArchived(otherScope, ["msg:a"], true);

  const reopened = createTopicStreamViewStore(storage);
  await reopened.persist.rehydrate();
  expect(reopened.getState().viewModeByAgentKey[agentKey]).toBe("topics");
  expect(reopened.getState().archivedOnlyByScope).toEqual({ [scope]: true });
  expect(reopened.getState().archivedTopicsByScope[scope]).toEqual({
    "msg:a": true,
    "msg:b": true,
  });

  reopened.getState().setTopicArchived(scope, ["msg:a"], false);
  const restored = createTopicStreamViewStore(storage);
  await restored.persist.rehydrate();
  expect(restored.getState().archivedTopicsByScope).toEqual({
    [scope]: { "msg:b": true },
    [otherScope]: { "msg:a": true },
  });
});
