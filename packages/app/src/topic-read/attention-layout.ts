import { createContext } from "react";
import type { View } from "react-native";

/** Card rows register their native View by topicAttentionKey and remove it on unmount. */
export const TopicAttentionLayoutContext = createContext<
  ((key: string, row: View | null) => void) | null
>(null);
