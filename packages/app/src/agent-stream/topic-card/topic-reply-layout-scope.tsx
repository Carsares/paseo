import { createContext, useCallback, useContext, useState, type ComponentProps } from "react";
import { View, type LayoutChangeEvent } from "react-native";

const OffsetContext = createContext<number | null>(0);

export function useReplyLayoutOffset() {
  return useContext(OffsetContext);
}

/** Keep nested report body measurements relative to the same rail as regular replies. */
export function TopicReplyLayoutScope(props: ComponentProps<typeof View>) {
  const parentOffset = useReplyLayoutOffset();
  const [y, setY] = useState<number | null>(null);
  const offset = parentOffset === null || y === null ? null : parentOffset + y;
  const onLayout = useCallback((event: LayoutChangeEvent) => setY(event.nativeEvent.layout.y), []);
  return (
    <OffsetContext.Provider value={offset}>
      <View {...props} onLayout={onLayout} />
    </OffsetContext.Provider>
  );
}
