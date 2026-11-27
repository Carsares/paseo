import { useCallback, useContext } from "react";
import type { View } from "react-native";
import type { TopicAttentionTarget } from "@/stores/topic-stream-view-store";
import { topicAttentionKey } from "@/topic-read/attention";
import { TopicAttentionLayoutContext } from "@/topic-read/attention-layout";

export function useTopicAttentionRow(
  topicKey: string,
  target?: TopicAttentionTarget,
  replyAliases?: readonly string[],
) {
  const register = useContext(TopicAttentionLayoutContext);
  const key = target ? topicAttentionKey(topicKey, target) : undefined;
  // A new projection can contain the same aliases. Ref identity follows the keys.
  const aliasesKey = JSON.stringify(replyAliases ?? []);
  const setRow = useCallback(
    (row: View | null) => {
      if (key) register?.(key, row);
      for (const itemId of JSON.parse(aliasesKey) as string[]) {
        const alias = topicAttentionKey(topicKey, { kind: "reply", itemId });
        if (alias !== key) register?.(alias, row);
      }
    },
    [key, register, aliasesKey, topicKey],
  );
  return register && key ? setRow : undefined;
}
