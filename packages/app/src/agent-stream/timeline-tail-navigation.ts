export async function returnToTimelineTail(input: {
  fetchTail: () => Promise<unknown>;
  scrollToBottom: () => void;
  onError: () => void;
  logError?: (message: string, error: unknown) => void;
  signal?: AbortSignal;
}): Promise<void> {
  try {
    await input.fetchTail();
    if (!input.signal?.aborted) input.scrollToBottom();
  } catch (error) {
    if (input.signal?.aborted) return;
    (input.logError ?? console.warn)("Failed to return to the live timeline tail", error);
    input.onError();
  }
}
