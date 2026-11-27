import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";

export interface TopicMessageJumpIntent {
  requestId: number;
  serverId: string;
  agentId: string;
  destination?: "topics" | "timeline";
  itemId: string | null;
  messageId: string | null;
  epoch: string | null;
  seq: number | null;
}

export interface TopicMessageJumpStore {
  getIntent: () => TopicMessageJumpIntent | null;
  subscribe: (listener: () => void) => () => void;
  requestJump: (input: Omit<TopicMessageJumpIntent, "requestId">) => number;
  acknowledgeJump: (requestId: number) => void;
  discardJump: (requestId: number) => void;
  consumeNavigationFocus: (agentId: string) => boolean;
  clear: () => void;
}

export function createTopicMessageJumpStore(): TopicMessageJumpStore {
  let currentIntent: TopicMessageJumpIntent | null = null;
  let nextRequestId = 0;
  let navigationAgentId: string | null = null;
  const listeners = new Set<() => void>();

  function emit() {
    for (const listener of listeners) {
      listener();
    }
  }

  function finishJump(requestId: number) {
    if (currentIntent?.requestId !== requestId) return;
    currentIntent = null;
    emit();
  }

  return {
    getIntent: () => currentIntent,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    requestJump: (input) => {
      nextRequestId += 1;
      navigationAgentId = input.agentId;
      currentIntent = {
        ...input,
        requestId: nextRequestId,
      };
      emit();
      return nextRequestId;
    },
    acknowledgeJump: finishJump,
    discardJump: finishJump,
    consumeNavigationFocus: (agentId) => {
      if (navigationAgentId !== agentId) return false;
      navigationAgentId = null;
      return true;
    },
    clear: () => {
      navigationAgentId = null;
      if (currentIntent === null) return;
      currentIntent = null;
      emit();
    },
  };
}

const TopicMessageJumpContext = createContext<TopicMessageJumpStore | null>(null);

export function TopicMessageJumpProvider({
  store,
  children,
}: {
  store: TopicMessageJumpStore;
  children: ReactNode;
}) {
  return createElement(TopicMessageJumpContext.Provider, { value: store }, children);
}

export function useOptionalTopicMessageJumpStore(): TopicMessageJumpStore | null {
  return useContext(TopicMessageJumpContext);
}

const noopSubscribe = () => () => {};
const getNullSnapshot = () => null;

export function usePendingTopicMessageJump(
  serverId: string,
  agentId: string,
  destination: "topics" | "timeline",
): TopicMessageJumpIntent | null {
  const store = useContext(TopicMessageJumpContext);
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : noopSubscribe()),
    [store],
  );
  const getSnapshot = useCallback(() => {
    if (!store) return null;
    const intent = store.getIntent();
    if (!intent) return null;
    return intent.serverId === serverId &&
      intent.agentId === agentId &&
      (!intent.destination || intent.destination === destination)
      ? intent
      : null;
  }, [agentId, destination, serverId, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getNullSnapshot);
}
