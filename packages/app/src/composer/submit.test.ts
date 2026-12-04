import { describe, expect, it, vi } from "vitest";
import {
  agentBurstScope,
  beginBurstSubmission,
  burstTailGroupId,
  finishBurstSubmission,
  forgetBurstTail,
  rememberBurstSubmission,
  submitAgentInput,
} from "./submit";

describe("burst submission intent", () => {
  it("retries the same payload independently of other targets and attachment changes", () => {
    const scope = agentBurstScope("test-host", "controller");
    const payload = {
      text: "Two sentences",
      attachments: [{ kind: "workspace_file", path: "src/app.ts", selection: { startLine: 1 } }],
    };
    const id = rememberBurstSubmission(scope, "topic-a", payload);
    expect(rememberBurstSubmission(scope, "topic-a", payload)).toBe(id);
    expect(rememberBurstSubmission("new-group", "topic-a", payload)).not.toBe(id);
    finishBurstSubmission("new-group");
    expect(rememberBurstSubmission(scope, "topic-b", payload)).not.toBe(id);
    expect(
      rememberBurstSubmission(scope, "topic-a", {
        ...payload,
        attachments: [{ ...payload.attachments[0], selection: { startLine: 3 } }],
      }),
    ).not.toBe(id);
    expect(rememberBurstSubmission(scope, "topic-a", payload)).toBe(id);
    finishBurstSubmission(scope);
    expect(rememberBurstSubmission(scope, "topic-a", payload)).not.toBe(id);
    finishBurstSubmission(scope);
  });

  it("retries the same tail revision and isolates a rebuilt tail from an old receipt", () => {
    const key = "tail-draft";
    const payload = { text: "Send again", attachments: [] };
    const revision = {};
    const first = burstTailGroupId(key, revision);
    const firstId = rememberBurstSubmission(first, "main", payload);
    expect(burstTailGroupId(key, revision)).toBe(first);
    expect(rememberBurstSubmission(first, "main", payload)).toBe(firstId);
    const nextRevision = {};
    const next = burstTailGroupId(key, nextRevision);
    const nextId = rememberBurstSubmission(next, "main", payload);
    expect(nextId).not.toBe(firstId);
    forgetBurstTail(key, first);
    expect(burstTailGroupId(key, nextRevision)).toBe(next);
    expect(rememberBurstSubmission(next, "main", payload)).toBe(nextId);
    forgetBurstTail(key, next);
    expect(burstTailGroupId(key, nextRevision)).not.toBe(next);
    forgetBurstTail(key);
  });

  it("locks one draft without locking drafts for other targets", () => {
    const one = agentBurstScope("test-host", "one");
    const other = agentBurstScope("test-host", "other");
    const unlockOne = beginBurstSubmission(one);
    const unlockOther = beginBurstSubmission(other);
    expect(unlockOne).toBeTypeOf("function");
    expect(unlockOther).toBeTypeOf("function");
    expect(beginBurstSubmission(one)).toBeNull();
    unlockOne?.();
    unlockOther?.();
    const retry = beginBurstSubmission(one);
    expect(retry).toBeTypeOf("function");
    retry?.();
  });
});

function createDeferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

describe("submitAgentInput", () => {
  it("clears the composer before an in-flight submit resolves", async () => {
    const deferred = createDeferredPromise<void>();
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      await deferred.promise;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    const submitPromise = submitAgentInput({
      message: "  hello world  ",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage,
      submitMessage,
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      setIsProcessing,
    });

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "hello world",
      attachments: [],
    });
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenCalledWith(true);
    expect(clearDraft).not.toHaveBeenCalled();

    deferred.resolve();

    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it("preserves the composer before an in-flight submit resolves when requested", async () => {
    const deferred = createDeferredPromise<void>();
    const attachments = [{ id: "img-1" }];
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      await deferred.promise;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    const submitPromise = submitAgentInput({
      message: "  keep me  ",
      attachments,
      submitBehavior: "preserve-and-lock",
      isAgentRunning: false,
      canSubmit: true,
      queueMessage,
      submitMessage,
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      setIsProcessing,
    });

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "keep me",
      attachments,
    });
    expect(setUserInput).not.toHaveBeenCalled();
    expect(setAttachments).not.toHaveBeenCalled();
    expect(setSendError).toHaveBeenCalledWith(null);
    expect(setIsProcessing).toHaveBeenCalledWith(true);
    expect(clearDraft).not.toHaveBeenCalled();

    deferred.resolve();

    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it("queues while the agent is running and clears the composer immediately", async () => {
    const queueMessage = vi.fn();
    const submitMessage = vi.fn();
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "  queued message  ",
        attachments: [{ id: "img-1" }],
        isAgentRunning: true,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
      }),
    ).resolves.toBe("queued");

    expect(queueMessage).toHaveBeenCalledWith({
      message: "queued message",
      attachments: [{ id: "img-1" }],
    });
    expect(submitMessage).not.toHaveBeenCalled();
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    expect(setSendError).not.toHaveBeenCalled();
    expect(setIsProcessing).not.toHaveBeenCalled();
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("restores the composer when submit fails", async () => {
    const submitError = new Error("No host selected");
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {
      throw submitError;
    });
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();
    const onSubmitError = vi.fn();
    const attachments = [{ id: "img-1" }];

    await expect(
      submitAgentInput({
        message: "  hello world  ",
        attachments,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
        onSubmitError,
      }),
    ).resolves.toBe("failed");

    expect(onSubmitError).toHaveBeenCalledWith(submitError);
    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "hello world");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, attachments);
    expect(setSendError).toHaveBeenNthCalledWith(1, null);
    expect(setSendError).toHaveBeenNthCalledWith(2, "No host selected");
    expect(setIsProcessing).toHaveBeenNthCalledWith(1, true);
    expect(setIsProcessing).toHaveBeenNthCalledWith(2, false);
    expect(clearDraft).not.toHaveBeenCalled();
  });

  it("restores a steered active-turn draft after an ambiguous immediate-send error", async () => {
    const error = new Error("connection lost after delivery");
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "  steer this turn  ",
        attachments: [{ id: "img-1" }],
        forceSend: true,
        isAgentRunning: true,
        canSubmit: true,
        queueMessage: vi.fn(),
        submitMessage: async () => {
          throw error;
        },
        clearDraft: vi.fn(),
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
      }),
    ).resolves.toBe("failed");

    expect(setUserInput).toHaveBeenNthCalledWith(1, "");
    expect(setUserInput).toHaveBeenNthCalledWith(2, "steer this turn");
    expect(setAttachments).toHaveBeenNthCalledWith(1, []);
    expect(setAttachments).toHaveBeenNthCalledWith(2, [{ id: "img-1" }]);
    expect(setSendError).toHaveBeenLastCalledWith("connection lost after delivery");
  });

  it("submits when empty submit is explicitly allowed", async () => {
    const queueMessage = vi.fn();
    const submitMessage = vi.fn(async () => {});
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();

    await expect(
      submitAgentInput({
        message: "   ",
        attachments: [],
        allowEmptySubmit: true,
        isAgentRunning: false,
        canSubmit: true,
        queueMessage,
        submitMessage,
        clearDraft,
        setUserInput,
        setAttachments,
        setSendError,
        setIsProcessing,
      }),
    ).resolves.toBe("submitted");

    expect(queueMessage).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith({
      message: "",
      attachments: [],
    });
    expect(clearDraft).toHaveBeenCalledWith("sent");
  });

  it("skips clearDraft('sent') on delayed success when the draft receipt reports concurrent changes", async () => {
    const deferred = createDeferredPromise<void>();
    const clearDraft = vi.fn();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const setSendError = vi.fn();
    const setIsProcessing = vi.fn();
    let draftChanged = false;

    const submitPromise = submitAgentInput({
      message: "Message A",
      attachments: [{ id: "att-a" }],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: vi.fn(),
      submitMessage: async () => {
        await deferred.promise;
      },
      clearDraft,
      setUserInput,
      setAttachments,
      setSendError,
      setIsProcessing,
      captureDraftReceipt: () => ({
        isUnchanged: () => !draftChanged,
      }),
    });

    // Clear happened before captureDraftReceipt, then background migration B changed the draft.
    expect(setUserInput).toHaveBeenCalledWith("");
    expect(setAttachments).toHaveBeenCalledWith([]);
    draftChanged = true;

    deferred.resolve();
    await expect(submitPromise).resolves.toBe("submitted");
    expect(clearDraft).not.toHaveBeenCalled();
    expect(setIsProcessing).toHaveBeenLastCalledWith(false);
  });

  it("delegates failed restoration with unchanged=false when concurrent content arrived in flight", async () => {
    const deferred = createDeferredPromise<void>();
    const setUserInput = vi.fn();
    const setAttachments = vi.fn();
    const restoreFailedDraft = vi.fn();
    let draftChanged = false;

    const submitPromise = submitAgentInput({
      message: "  Message A  ",
      attachments: [{ id: "att-a" }],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: vi.fn(),
      submitMessage: async () => {
        await deferred.promise;
      },
      clearDraft: vi.fn(),
      setUserInput,
      setAttachments,
      setSendError: vi.fn(),
      setIsProcessing: vi.fn(),
      captureDraftReceipt: () => ({
        isUnchanged: () => !draftChanged,
        restoreFailedDraft,
      }),
    });

    draftChanged = true;
    deferred.reject(new Error("Temporary failure"));
    await expect(submitPromise).resolves.toBe("failed");

    expect(restoreFailedDraft).toHaveBeenCalledExactlyOnceWith({
      message: "Message A",
      attachments: [{ id: "att-a" }],
      unchanged: false,
    });
    // Must not blindly overwrite via setUserInput/setAttachments after the pre-submit clear.
    expect(setUserInput).toHaveBeenCalledTimes(1);
    expect(setAttachments).toHaveBeenCalledTimes(1);
  });

  it("preserves preserve-and-lock semantics with a draft receipt on both success and failure", async () => {
    const deferredSuccess = createDeferredPromise<void>();
    const clearDraft = vi.fn();
    const restoreFailedDraft = vi.fn();

    const successPromise = submitAgentInput({
      message: "Locked message",
      attachments: [{ id: "att-1" }],
      submitBehavior: "preserve-and-lock",
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: vi.fn(),
      submitMessage: async () => {
        await deferredSuccess.promise;
      },
      clearDraft,
      setUserInput: vi.fn(),
      setAttachments: vi.fn(),
      setSendError: vi.fn(),
      setIsProcessing: vi.fn(),
      captureDraftReceipt: () => ({
        isUnchanged: () => true,
        restoreFailedDraft,
      }),
    });
    deferredSuccess.resolve();
    await expect(successPromise).resolves.toBe("submitted");
    expect(clearDraft).toHaveBeenCalledWith("sent");

    const failPromise = submitAgentInput({
      message: "Locked fail",
      attachments: [{ id: "att-2" }],
      submitBehavior: "preserve-and-lock",
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: vi.fn(),
      submitMessage: async () => {
        throw new Error("Host offline");
      },
      clearDraft: vi.fn(),
      setUserInput: vi.fn(),
      setAttachments: vi.fn(),
      setSendError: vi.fn(),
      setIsProcessing: vi.fn(),
      captureDraftReceipt: () => ({
        isUnchanged: () => false,
        restoreFailedDraft,
      }),
    });
    await expect(failPromise).resolves.toBe("failed");
    expect(restoreFailedDraft).not.toHaveBeenCalled();
  });
});
