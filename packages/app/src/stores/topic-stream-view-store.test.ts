import { expect, it } from "vitest";
import { buildTopicAgentKey, createTopicStreamViewStore } from "./topic-stream-view-store";

it("restores local archive choices and ignores legacy persisted viewModeByAgentKey", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const scope = JSON.stringify(["host", "workspace-a", "main-a"]);
  const otherScope = JSON.stringify(["host", "workspace-b", "main-b"]);
  const agentKey = buildTopicAgentKey("host", "main-a");
  values.set(
    "topic-stream-view",
    JSON.stringify({
      state: {
        viewModeByAgentKey: { [agentKey]: "topics" },
        archivedOnlyByScope: { [scope]: true },
        archivedTopicsByScope: {
          [scope]: { "msg:a": true, "msg:b": true },
          [otherScope]: { "msg:a": true },
        },
      },
      version: 1,
    }),
  );

  const reopened = createTopicStreamViewStore(storage);
  await reopened.persist.rehydrate();
  expect("viewModeByAgentKey" in reopened.getState()).toBe(false);
  expect(reopened.getState().archivedOnlyByScope).toEqual({ [scope]: true });
  expect(reopened.getState().archivedTopicsByScope[scope]).toEqual({
    "msg:a": true,
    "msg:b": true,
  });

  reopened.getState().setTopicArchived(scope, ["msg:a"], false);
  const persisted = JSON.parse(values.get("topic-stream-view") ?? "{}");
  expect(persisted.state?.viewModeByAgentKey).toBeUndefined();

  const restored = createTopicStreamViewStore(storage);
  await restored.persist.rehydrate();
  expect(restored.getState().archivedTopicsByScope).toEqual({
    [scope]: { "msg:b": true },
    [otherScope]: { "msg:a": true },
  });
});
