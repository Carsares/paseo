import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  DEFAULT_SUBAGENT_REPORT_SCOPE_STATE,
  buildPendingReportReplyKey,
  buildSubagentReportScopeKey,
  createSubagentReportsStore,
} from "./store";

class MemoryStateStorage implements StateStorage {
  readonly data = new Map<string, string>();
  writeCount = 0;
  removeCount = 0;

  getItem(name: string): string | null {
    return this.data.get(name) ?? null;
  }

  setItem(name: string, value: string): void {
    this.writeCount += 1;
    this.data.set(name, value);
  }

  removeItem(name: string): void {
    this.removeCount += 1;
    this.data.delete(name);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const STORAGE_KEY = "subagent-reports-resolution";

describe("subagent-reports persisted resolution store", () => {
  it("persists single canonical reportId per host/workspace/mainAgent scope, stays idempotent, and restores across reload", async () => {
    const storage = new MemoryStateStorage();
    const store1 = createSubagentReportsStore(storage);
    await store1.getState().waitForPersistence();

    const scopeA = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    const scopeOtherWorkspace = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-2",
      mainAgentId: "main-1",
    });
    const scopeOtherHost = buildSubagentReportScopeKey({
      serverId: "srv-2",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    const scopeOtherMain = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      mainAgentId: "main-2",
    });

    const report1 = "stream:msg-1";
    const report2 = "stream:item-2";

    // Rejects non-canonical / malformed IDs and empty scopes with zero writes.
    expect(store1.getState().markReportResolvedByReply(scopeA, "msg-1")).toBe(false);
    expect(store1.getState().markReportResolvedByReply(scopeA, "report:")).toBe(false);
    expect(store1.getState().markReportResolvedByReply(scopeA, "report:  ")).toBe(false);
    expect(store1.getState().markReportResolvedByReply(scopeA, "other:msg-1")).toBe(false);
    expect(store1.getState().markReportResolvedByReply("   ", report1)).toBe(false);
    expect(storage.writeCount).toBe(0);

    // Records canonical report1 idempotently.
    expect(store1.getState().markReportResolvedByReply(scopeA, report1)).toBe(true);
    await store1.getState().waitForPersistence();
    expect(storage.writeCount).toBe(1);

    expect(store1.getState().markReportResolvedByReply(scopeA, report1)).toBe(false);
    await store1.getState().waitForPersistence();
    expect(storage.writeCount).toBe(1);

    // Non-persisted UI actions must NOT trigger resolution persistence writes.
    store1.getState().setDrawerOpen(scopeA, true);
    store1.getState().setSortBy(scopeA, "created");
    await store1.getState().waitForPersistence();
    expect(storage.writeCount).toBe(1);

    // Second scope records report2 independently without leaking across scopes.
    expect(store1.getState().markReportResolvedByReply(scopeOtherWorkspace, report2)).toBe(true);
    await store1.getState().waitForPersistence();

    // Reloading into a brand-new store restores exact per-scope records without cross-scope leakage.
    const reloaded = createSubagentReportsStore(storage);
    await reloaded.getState().waitForPersistence();

    expect(reloaded.getState().resolvedReportIdsByScope[scopeA]).toEqual({ [report1]: true });
    expect(reloaded.getState().resolvedReportIdsByScope[scopeOtherWorkspace]).toEqual({
      [report2]: true,
    });
    expect(reloaded.getState().resolvedReportIdsByScope[scopeOtherHost]).toBeUndefined();
    expect(reloaded.getState().resolvedReportIdsByScope[scopeOtherMain]).toBeUndefined();
  });

  it("merges in-flight mutations arriving during async hydration and persists the merged set", async () => {
    const scopeA = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    const scopeB = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-2",
      mainAgentId: "main-1",
    });
    const oldReport = "stream:old-msg";
    const newReport = "stream:new-msg";
    const otherScopeReport = "stream:other-msg";

    const backing = new Map<string, string>();
    backing.set(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          resolvedReportIdsByScope: {
            [scopeA]: [oldReport, "legacy-ambiguous-id"],
            [scopeB]: [otherScopeReport],
          },
        },
        version: 1,
      }),
    );

    const getDeferred = createDeferred<string | null>();
    let setCalls = 0;
    const asyncStorage: StateStorage = {
      getItem: () => getDeferred.promise,
      setItem: (name, value) => {
        setCalls += 1;
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };

    const store = createSubagentReportsStore(asyncStorage);

    // User resolves newReport BEFORE hydration finishes.
    expect(store.getState().markReportResolvedByReply(scopeA, newReport)).toBe(true);
    // Must not clobber backing storage while hydration is still in flight.
    expect(setCalls).toBe(0);

    // Hydration settles with oldReport + legacy invalid ID + otherScopeReport.
    getDeferred.resolve(backing.get(STORAGE_KEY) ?? null);
    await store.getState().waitForPersistence();

    // Merged state retains both oldReport and newReport, drops legacy non-canonical ID, and flushes back.
    expect(store.getState().resolvedReportIdsByScope[scopeA]).toEqual({
      [oldReport]: true,
      [newReport]: true,
    });
    expect(store.getState().resolvedReportIdsByScope[scopeB]).toEqual({
      [otherScopeReport]: true,
    });
    expect(setCalls).toBe(1);

    // Subsequent fresh reload recovers both oldReport and newReport.
    const syncBacking: StateStorage = {
      getItem: (name) => backing.get(name) ?? null,
      setItem: (name, value) => {
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };
    const reloaded = createSubagentReportsStore(syncBacking);
    await reloaded.getState().waitForPersistence();
    expect(reloaded.getState().resolvedReportIdsByScope[scopeA]).toEqual({
      [oldReport]: true,
      [newReport]: true,
    });
  });

  it("discards superseded intermediate writes by monotonic generation and prevents stale hydration or slow writes from resurrecting after resetAll", async () => {
    const scope = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      mainAgentId: "main-1",
    });
    const r1 = "stream:m1";
    const r2 = "stream:m2";
    const r3 = "stream:m3";

    const backing = new Map<string, string>();
    const writtenPayloads: string[] = [];
    const firstWriteDeferred = createDeferred<void>();
    let writeAttempt = 0;

    const slowFirstWriteStorage: StateStorage = {
      getItem: (name) => backing.get(name) ?? null,
      setItem: async (name, value) => {
        writeAttempt += 1;
        if (writeAttempt === 1) {
          await firstWriteDeferred.promise;
        }
        writtenPayloads.push(value);
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };

    const store = createSubagentReportsStore(slowFirstWriteStorage);
    await store.getState().waitForPersistence();

    // First write starts and blocks; r2 and r3 arrive before write 1 finishes.
    store.getState().markReportResolvedByReply(scope, r1);
    store.getState().markReportResolvedByReply(scope, r2);
    store.getState().markReportResolvedByReply(scope, r3);

    firstWriteDeferred.resolve();
    await store.getState().waitForPersistence();

    // Intermediate (r1+r2) snapshot was superseded and never committed; final persisted payload has r1,r2,r3.
    expect(writtenPayloads).toHaveLength(2);
    const finalEnvelope = JSON.parse(backing.get(STORAGE_KEY)!) as {
      state: { resolvedReportIdsByScope: Record<string, string[]> };
    };
    expect(finalEnvelope.state.resolvedReportIdsByScope[scope]).toEqual([r1, r2, r3]);

    // resetAll while hydration is in flight discards stale hydrated data cleanly.
    const staleHydration = createDeferred<string | null>();
    const resetStorage: StateStorage = {
      getItem: () => staleHydration.promise,
      setItem: (name, value) => {
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };
    const store2 = createSubagentReportsStore(resetStorage);
    store2.getState().resetAll();
    staleHydration.resolve(
      JSON.stringify({
        state: { resolvedReportIdsByScope: { [scope]: [r1] } },
        version: 1,
      }),
    );
    await store2.getState().waitForPersistence();
    expect(store2.getState().resolvedReportIdsByScope).toEqual({});
    expect(backing.has(STORAGE_KEY)).toBe(false);
  });

  it("persists a post-reset receipt received during in-flight hydration and never resurrects old hydrated data across reload", async () => {
    const scope = buildSubagentReportScopeKey({
      serverId: "srv-p2",
      workspaceId: "ws-p2",
      mainAgentId: "main-p2",
    });
    const oldReport = "stream:old-before-reset";
    const newReport = "stream:new-after-reset";

    const backing = new Map<string, string>();
    const oldEnvelope = JSON.stringify({
      state: { resolvedReportIdsByScope: { [scope]: [oldReport] } },
      version: 1,
    });
    backing.set(STORAGE_KEY, oldEnvelope);

    const getDeferred = createDeferred<string | null>();
    const removeDeferred = createDeferred<void>();
    const opOrder: string[] = [];
    const raceStorage: StateStorage = {
      getItem: () => getDeferred.promise,
      setItem: (name, value) => {
        opOrder.push("set");
        backing.set(name, value);
      },
      removeItem: async (name) => {
        opOrder.push("remove:start");
        await removeDeferred.promise;
        opOrder.push("remove:end");
        backing.delete(name);
      },
    };

    const store = createSubagentReportsStore(raceStorage);

    // 1. resetAll arrives while hydration is still pending.
    store.getState().resetAll();
    // 2. A brand-new valid receipt arrives while BOTH hydration and removeItem are still pending.
    expect(store.getState().markReportResolvedByReply(scope, newReport)).toBe(true);

    // 3. Stale hydration finishes with oldReport, then slow removeItem finishes.
    getDeferred.resolve(oldEnvelope);
    removeDeferred.resolve();
    await store.getState().waitForPersistence();

    // In-memory state keeps ONLY newReport and never resurrects oldReport.
    expect(store.getState().resolvedReportIdsByScope).toEqual({
      [scope]: { [newReport]: true },
    });
    // Storage write ran after remove and persisted ONLY newReport.
    expect(opOrder).toEqual(["remove:start", "remove:end", "set"]);
    expect(backing.has(STORAGE_KEY)).toBe(true);

    // 4. Reloading into a brand-new store restores ONLY newReport (oldReport stays gone).
    const syncStorage: StateStorage = {
      getItem: (name) => backing.get(name) ?? null,
      setItem: (name, value) => {
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };
    const reloaded = createSubagentReportsStore(syncStorage);
    await reloaded.getState().waitForPersistence();
    expect(reloaded.getState().resolvedReportIdsByScope).toEqual({
      [scope]: { [newReport]: true },
    });
  });

  it("clears corrupted persisted envelopes safely without crashing", async () => {
    const storage = new MemoryStateStorage();
    storage.data.set(STORAGE_KEY, "{not-valid-json");

    const store = createSubagentReportsStore(storage);
    await store.getState().waitForPersistence();

    expect(store.getState().resolvedReportIdsByScope).toEqual({});
    expect(storage.data.has(STORAGE_KEY)).toBe(false);
  });

  it("persists pending report replies across reload, atomically resolves or clears them, and keeps in-flight flags non-persisted", async () => {
    const storage = new MemoryStateStorage();
    const store1 = createSubagentReportsStore(storage);
    await store1.getState().waitForPersistence();

    const scopeA = { serverId: "srv-1", workspaceId: "ws-1", mainAgentId: "main-1" };
    const scopeKeyA = buildSubagentReportScopeKey(scopeA);
    const intent1 = {
      ...scopeA,
      targetAgentId: "main-1",
      clientMessageId: "cmsg-1",
      reportId: "report:corr-1",
      attemptId: "attempt-1",
    };
    const intent2 = {
      ...scopeA,
      targetAgentId: "expert-1",
      clientMessageId: "cmsg-2",
      reportId: "stream:item-2",
      attemptId: "attempt-2",
    };

    // Non-persisted in-flight tracking triggers zero storage writes.
    store1.getState().beginInFlightReportReply(scopeKeyA, intent1);
    expect(
      store1.getState().inFlightReportReplies[buildPendingReportReplyKey(scopeKeyA, intent1)],
    ).toBe(1);
    await store1.getState().waitForPersistence();
    expect(storage.writeCount).toBe(0);

    // Recording pending intents persists them durably before send.
    expect(store1.getState().recordPendingReportReply(intent1)).toBe(true);
    expect(store1.getState().recordPendingReportReply(intent1)).toBe(false); // idempotent
    expect(store1.getState().recordPendingReportReply(intent2)).toBe(true);
    await store1.getState().waitForPersistence();
    expect(storage.writeCount).toBe(2);

    // Simulate reload while intent1 was still marked in-flight in the previous runtime.
    const reloaded = createSubagentReportsStore(storage);
    await reloaded.getState().waitForPersistence();
    expect(reloaded.getState().inFlightReportReplies).toEqual({});
    expect(reloaded.getState().pendingReportRepliesByScope[scopeKeyA]).toEqual([intent1, intent2]);
    expect(reloaded.getState().resolvedReportIdsByScope[scopeKeyA]).toBeUndefined();

    // Resolving intent1 atomically marks reportId resolved and drops intent1 in one write.
    const writesBeforeResolve = storage.writeCount;
    expect(reloaded.getState().resolvePendingReportReply(scopeKeyA, intent1)).toBe(true);
    await reloaded.getState().waitForPersistence();
    expect(storage.writeCount).toBe(writesBeforeResolve + 1);
    expect(reloaded.getState().resolvedReportIdsByScope[scopeKeyA]).toEqual({
      "report:corr-1": true,
    });
    expect(reloaded.getState().pendingReportRepliesByScope[scopeKeyA]).toEqual([intent2]);

    // Clearing intent2 (e.g. authoritative absent) removes it without resolving stream:item-2.
    expect(reloaded.getState().clearPendingReportReply(scopeKeyA, intent2)).toBe(true);
    await reloaded.getState().waitForPersistence();
    expect(reloaded.getState().pendingReportRepliesByScope[scopeKeyA]).toBeUndefined();
    expect(reloaded.getState().resolvedReportIdsByScope[scopeKeyA]).toEqual({
      "report:corr-1": true,
    });

    // Final reload confirms resolved intent1 and cleared/unresolved intent2.
    const reloaded2 = createSubagentReportsStore(storage);
    await reloaded2.getState().waitForPersistence();
    expect(reloaded2.getState().pendingReportRepliesByScope).toEqual({});
    expect(reloaded2.getState().resolvedReportIdsByScope[scopeKeyA]).toEqual({
      "report:corr-1": true,
    });
  });

  it.each(["mark", "resolve"])(
    "keeps another attempt for the same report after %s and reload",
    async (operation) => {
      const storage = new MemoryStateStorage();
      const store = createSubagentReportsStore(storage);
      const scope = { serverId: "srv-shared", workspaceId: "ws-shared", mainAgentId: "main" };
      const scopeKey = buildSubagentReportScopeKey(scope);
      const original = {
        ...scope,
        targetAgentId: "main",
        clientMessageId: "original",
        reportId: "report:shared",
        attemptId: "original-attempt",
      };
      const other = { ...original, clientMessageId: "other", attemptId: "other-attempt" };
      await expect(store.getState().persistPendingReportReply(original)).resolves.toBe(true);
      if (operation === "resolve") {
        await expect(store.getState().persistPendingReportReply(other)).resolves.toBe(true);
        expect(store.getState().resolvePendingReportReply(scopeKey, other)).toBe(true);
      } else {
        expect(store.getState().markReportResolvedByReply(scopeKey, original.reportId)).toBe(true);
      }
      expect(store.getState().markReportResolvedByReply(scopeKey, original.reportId)).toBe(false);
      expect(store.getState().pendingReportRepliesByScope[scopeKey]).toEqual([original]);
      await store.getState().waitForPersistence();
      expect(JSON.parse(storage.getItem(STORAGE_KEY)!).state).toEqual({
        resolvedReportIdsByScope: { [scopeKey]: [original.reportId] },
        pendingReportRepliesByScope: { [scopeKey]: [original] },
      });

      const reopened = createSubagentReportsStore(storage);
      await reopened.getState().waitForPersistence();
      expect(reopened.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
        [original.reportId]: true,
      });
      expect(reopened.getState().pendingReportRepliesByScope[scopeKey]).toEqual([original]);
      expect(reopened.getState().resolvePendingReportReply(scopeKey, original)).toBe(true);
      expect(reopened.getState().resolvePendingReportReply(scopeKey, original)).toBe(false);
      await reopened.getState().waitForPersistence();
      const final = createSubagentReportsStore(storage);
      await final.getState().waitForPersistence();
      expect(final.getState().pendingReportRepliesByScope).toEqual({});
      expect(final.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
        [original.reportId]: true,
      });
    },
  );

  it("merges pending report replies during hydration without reviving a cleared or confirmed attempt", async () => {
    const scope = { serverId: "srv-h", workspaceId: "ws-h", mainAgentId: "main-h" };
    const scopeKey = buildSubagentReportScopeKey(scope);
    const oldCleared = {
      ...scope,
      targetAgentId: "main-h",
      clientMessageId: "cmsg-old-cleared",
      reportId: "report:old-cleared",
      attemptId: "attempt-old-cleared",
    };
    const oldKept = {
      ...scope,
      targetAgentId: "main-h",
      clientMessageId: "cmsg-old-kept",
      reportId: oldCleared.reportId,
      attemptId: "attempt-old-kept",
    };
    const oldConfirmed = { ...oldKept, attemptId: "attempt-old-confirmed" };
    const newPending = {
      ...scope,
      targetAgentId: "main-h",
      clientMessageId: "cmsg-new",
      reportId: "report:new-pending",
      attemptId: "attempt-new",
    };

    const backing = new Map<string, string>();
    backing.set(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          resolvedReportIdsByScope: {},
          pendingReportRepliesByScope: {
            [scopeKey]: [oldCleared, oldKept, oldConfirmed],
          },
        },
        version: 1,
      }),
    );

    const getDeferred = createDeferred<string | null>();
    const asyncStorage: StateStorage = {
      getItem: () => getDeferred.promise,
      setItem: (name, value) => {
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };

    const store = createSubagentReportsStore(asyncStorage);
    expect(store.getState().recordPendingReportReply(newPending)).toBe(true);
    store.getState().clearPendingReportReply(scopeKey, oldCleared);
    expect(store.getState().resolvePendingReportReply(scopeKey, oldConfirmed)).toBe(true);

    getDeferred.resolve(backing.get(STORAGE_KEY) ?? null);
    await store.getState().waitForPersistence();

    expect(store.getState().pendingReportRepliesByScope[scopeKey]).toEqual([oldKept, newPending]);
    expect(store.getState().resolvedReportIdsByScope[scopeKey]).toEqual({
      [oldKept.reportId]: true,
    });
  });

  it.each(["reply", "scope"])(
    "retains every confirmed write when pending %s capacity is reached",
    async (limit) => {
      const firstWrite = Promise.withResolvers<void>();
      const backing = new MemoryStateStorage();
      const store = createSubagentReportsStore({
        getItem: (name) => backing.getItem(name),
        setItem: async (name, value) => {
          await firstWrite.promise;
          backing.setItem(name, value);
        },
        removeItem: (name) => backing.removeItem(name),
      });
      await store.getState().waitForPersistence();
      const intents = Array.from({ length: 201 }, (_, index) => ({
        serverId: "srv-capacity",
        workspaceId: limit === "scope" ? `ws-${index}` : "ws",
        mainAgentId: "main",
        targetAgentId: "main",
        clientMessageId: `msg-${index}`,
        reportId: `report:corr-capacity-${index}`,
        attemptId: `attempt-${index}`,
      }));
      const attempts = Promise.allSettled(
        intents.map((intent) => store.getState().persistPendingReportReply(intent)),
      );
      expect(backing.getItem(STORAGE_KEY)).toBeNull();
      firstWrite.resolve();
      const settled = await attempts;
      expect(settled.slice(0, 200)).toEqual(
        intents.slice(0, 200).map(() => ({
          status: "fulfilled",
          value: true,
        })),
      );
      expect(settled[200]).toEqual({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("capacity reached"),
        }),
      });
      await store.getState().waitForPersistence();

      const reloaded = createSubagentReportsStore(backing);
      await reloaded.getState().waitForPersistence();
      expect(Object.values(reloaded.getState().pendingReportRepliesByScope).flat()).toEqual(
        intents.slice(0, 200),
      );
      const [first] = intents;
      expect(
        reloaded.getState().clearPendingReportReply(buildSubagentReportScopeKey(first!), first!),
      ).toBe(true);
      await expect(reloaded.getState().persistPendingReportReply(intents[200]!)).resolves.toBe(
        true,
      );
      await reloaded.getState().waitForPersistence();
      const restoredAfterRetry = createSubagentReportsStore(backing);
      await restoredAfterRetry.getState().waitForPersistence();
      expect(
        Object.values(restoredAfterRetry.getState().pendingReportRepliesByScope).flat(),
      ).toEqual(intents.slice(1));
    },
  );

  it("P1 #4: persistPendingReportReply rejects and rolls back ONLY uncommitted intents on storage failure while preserving committed intents and distinct attemptIds", async () => {
    const scope = { serverId: "srv-durable", workspaceId: "ws-durable", mainAgentId: "main-d" };
    const scopeKey = buildSubagentReportScopeKey(scope);
    const committedIntent = {
      ...scope,
      targetAgentId: "main-d",
      clientMessageId: "cmsg-shared",
      reportId: "report:corr-durable",
      attemptId: "attempt-1",
    };
    const failedIntent = {
      ...scope,
      targetAgentId: "main-d",
      clientMessageId: "cmsg-shared",
      reportId: "report:corr-durable",
      attemptId: "attempt-2",
    };
    const recoveredIntent = {
      ...scope,
      targetAgentId: "main-d",
      clientMessageId: "cmsg-shared",
      reportId: "report:corr-durable",
      attemptId: "attempt-3",
    };

    let shouldFailWrites = false;
    const backing = new Map<string, string>();
    const flakyStorage: StateStorage = {
      getItem: (name) => backing.get(name) ?? null,
      setItem: async (name, value) => {
        if (shouldFailWrites) {
          throw new Error("QuotaExceededError: disk full");
        }
        backing.set(name, value);
      },
      removeItem: (name) => {
        backing.delete(name);
      },
    };

    const store = createSubagentReportsStore(flakyStorage);
    await store.getState().waitForPersistence();

    // 1. First attempt commits durably.
    await expect(store.getState().persistPendingReportReply(committedIntent)).resolves.toBe(true);
    expect(store.getState().pendingReportRepliesByScope[scopeKey]).toEqual([committedIntent]);

    // 2. Second attempt fails storage write -> MUST reject with exact error and roll back ONLY failedIntent.
    shouldFailWrites = true;
    await expect(store.getState().persistPendingReportReply(failedIntent)).rejects.toThrow(
      "QuotaExceededError: disk full",
    );
    expect(store.getState().pendingReportRepliesByScope[scopeKey]).toEqual([committedIntent]);

    // 3. After storage recovers, a fresh attemptId with the same messageId + reportId persists cleanly.
    shouldFailWrites = false;
    await expect(store.getState().persistPendingReportReply(recoveredIntent)).resolves.toBe(true);
    expect(store.getState().pendingReportRepliesByScope[scopeKey]).toEqual([
      committedIntent,
      recoveredIntent,
    ]);

    // 4. Reload verifies both committed attempts survived and failedIntent never leaked to disk.
    const reloaded = createSubagentReportsStore(flakyStorage);
    await reloaded.getState().waitForPersistence();
    expect(reloaded.getState().pendingReportRepliesByScope[scopeKey]).toEqual([
      committedIntent,
      recoveredIntent,
    ]);
  });

  it("remembers per-tab page and scroll position independently, resets pages/scroll on sort change, and never lets highlight updates hijack manual tab or page", async () => {
    const storage = new MemoryStateStorage();
    const store = createSubagentReportsStore(storage);
    await store.getState().waitForPersistence();

    const scopeKey = buildSubagentReportScopeKey({
      serverId: "srv-ui",
      workspaceId: "ws-ui",
      mainAgentId: "main-ui",
    });

    // Set independent page & scroll positions per tab.
    store.getState().setActiveTab(scopeKey, "confirmations");
    store.getState().setGroupPage(scopeKey, "confirmation", 2);
    store.getState().setTabScrollOffset(scopeKey, "confirmations", 140);

    store.getState().setActiveTab(scopeKey, "conclusions");
    store.getState().setGroupPage(scopeKey, "finding", 3);
    store.getState().setTabScrollOffset(scopeKey, "conclusions", 85);

    expect(store.getState().scopes[scopeKey]).toMatchObject({
      sortBy: "lastActive",
      activeTab: "conclusions",
      groupPages: { confirmation: 2, proposal: 1, finding: 3 },
      tabScrollOffsets: { confirmations: 140, conclusions: 85 },
    });

    // Flipping page on conclusions resets ONLY conclusions scroll offset while preserving confirmations.
    store.getState().setGroupPage(scopeKey, "finding", 2);
    expect(store.getState().scopes[scopeKey]?.tabScrollOffsets).toEqual({
      confirmations: 140,
      conclusions: 0,
    });
    store.getState().setTabScrollOffset(scopeKey, "conclusions", 60);

    // Dynamic pagination supports arbitrary positive pages without fixed-7 limits and sanitizes invalid inputs.
    store.getState().setGroupPage(scopeKey, "finding", 6);
    expect(store.getState().scopes[scopeKey]?.groupPages.finding).toBe(6);
    store.getState().setGroupPage(scopeKey, "finding", Number.NaN);
    expect(store.getState().scopes[scopeKey]?.groupPages.finding).toBe(1);
    store.getState().setGroupPage(scopeKey, "finding", 2);
    store.getState().setTabScrollOffset(scopeKey, "conclusions", 60);

    // syncClampedPages never zeroes tabScrollOffsets (only manual setGroupPage does).
    store.getState().syncClampedPages(scopeKey, { confirmation: 2, proposal: 1, finding: 2 });
    expect(store.getState().scopes[scopeKey]?.tabScrollOffsets).toEqual({
      confirmations: 140,
      conclusions: 60,
    });

    // Updating active report highlight never hijacks activeTab, groupPages, or tabScrollOffsets.
    store.getState().setActiveReportId(scopeKey, "stream:conf-1");
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      activeReportId: "stream:conf-1",
      activeTab: "conclusions",
      groupPages: { confirmation: 2, proposal: 1, finding: 2 },
      tabScrollOffsets: { confirmations: 140, conclusions: 60 },
    });

    // Changing sort mode resets BOTH tabs' pages and scroll offsets while preserving activeTab.
    store.getState().setSortBy(scopeKey, "created");
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      sortBy: "created",
      activeTab: "conclusions",
      groupPages: { confirmation: 1, proposal: 1, finding: 1 },
      tabScrollOffsets: { confirmations: 0, conclusions: 0 },
    });

    // None of these UI state actions trigger durable resolution persistence writes.
    await store.getState().waitForPersistence();
    expect(storage.writeCount).toBe(0);
  });

  it("toggles docked rail collapse in wide mode and drawer visibility in narrow mode without durable writes", async () => {
    const storage = new MemoryStateStorage();
    const store = createSubagentReportsStore(storage);
    await store.getState().waitForPersistence();
    const scopeKey = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-toggle",
      mainAgentId: "main-1",
    });

    // Empty summary -> no-op.
    store.getState().publishSummary(scopeKey, {
      totalCount: 0,
      warningCount: 0,
      isWideRailDocked: false,
      canDockWideRail: false,
    });
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toBeUndefined();

    // Default scope state keeps wide rail collapsed (no persistent middle sidebar by default).
    expect(DEFAULT_SUBAGENT_REPORT_SCOPE_STATE.railCollapsed).toBe(true);

    // Wide mode: starts collapsed (`isWideRailDocked: false`), toggle expands then collapses.
    store.getState().publishSummary(scopeKey, {
      totalCount: 2,
      warningCount: 1,
      isWideRailDocked: false,
      canDockWideRail: true,
    });
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: false,
      drawerOpen: false,
    });
    store.getState().publishSummary(scopeKey, {
      totalCount: 2,
      warningCount: 1,
      isWideRailDocked: true,
      canDockWideRail: true,
    });
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: true,
      drawerOpen: false,
    });
    store.getState().publishSummary(scopeKey, {
      totalCount: 2,
      warningCount: 1,
      isWideRailDocked: false,
      canDockWideRail: true,
    });
    // If the overflow drawer was opened while collapsed on wide mode, toggle closes the drawer first.
    store.getState().setDrawerOpen(scopeKey, true);
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: true,
      drawerOpen: false,
    });
    // Next toggle expands the wide rail on demand.
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: false,
      drawerOpen: false,
    });

    // Narrow mode (`canDockWideRail: false`): toggle opens and closes the overlay drawer.
    store.getState().publishSummary(scopeKey, {
      totalCount: 2,
      warningCount: 1,
      isWideRailDocked: false,
      canDockWideRail: false,
    });
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: false,
      drawerOpen: true,
    });
    store.getState().toggleDirectoryVisibility(scopeKey);
    expect(store.getState().scopes[scopeKey]).toMatchObject({
      railCollapsed: false,
      drawerOpen: false,
    });

    await store.getState().waitForPersistence();
    expect(storage.writeCount).toBe(0);
  });

  it("isolates per-surface (rail vs drawer) and per-tab page anchors by scope, resets them on sort change, and never writes them to durable storage", async () => {
    const storage = new MemoryStateStorage();
    const store = createSubagentReportsStore(storage);
    await store.getState().waitForPersistence();
    const scopeA = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-anchors",
      mainAgentId: "main-a",
    });
    const scopeB = buildSubagentReportScopeKey({
      serverId: "srv-1",
      workspaceId: "ws-anchors",
      mainAgentId: "main-b",
    });

    store.getState().setSurfaceTabPageAnchor(scopeA, "drawer", "confirmations", {
      page: 3,
      anchorReportId: "stream:report-16",
      anchorIndex: 16,
    });
    store.getState().setSurfaceTabPageAnchor(scopeA, "drawer", "conclusions", {
      page: 2,
      anchorReportId: "stream:report-9",
      anchorIndex: 8,
    });
    store.getState().setSurfaceTabPageAnchor(scopeA, "rail", "confirmations", {
      page: 2,
      anchorReportId: "stream:report-11",
      anchorIndex: 11,
    });
    store.getState().setSurfaceTabPageAnchor(scopeB, "drawer", "confirmations", {
      page: 4,
      anchorReportId: "stream:other-20",
      anchorIndex: 20,
    });

    // Rail and drawer anchors for scopeA stay completely isolated; scopeB stays isolated.
    expect(store.getState().scopes[scopeA]?.tabPageAnchorsBySurface.drawer).toEqual({
      confirmations: { page: 3, anchorReportId: "stream:report-16", anchorIndex: 16 },
      conclusions: { page: 2, anchorReportId: "stream:report-9", anchorIndex: 8 },
    });
    expect(store.getState().scopes[scopeA]?.tabPageAnchorsBySurface.rail).toEqual({
      confirmations: { page: 2, anchorReportId: "stream:report-11", anchorIndex: 11 },
    });
    expect(store.getState().scopes[scopeB]?.tabPageAnchorsBySurface.drawer).toEqual({
      confirmations: { page: 4, anchorReportId: "stream:other-20", anchorIndex: 20 },
    });

    // Changing sort mode clears surface anchors for that scope without touching scopeB.
    store.getState().setSortBy(scopeA, "created");
    expect(store.getState().scopes[scopeA]?.tabPageAnchorsBySurface).toEqual({
      rail: {},
      drawer: {},
    });
    expect(store.getState().scopes[scopeB]?.tabPageAnchorsBySurface.drawer.confirmations).toEqual({
      page: 4,
      anchorReportId: "stream:other-20",
      anchorIndex: 20,
    });

    // Pure in-memory UI navigation state never writes to AsyncStorage.
    await store.getState().waitForPersistence();
    expect(storage.writeCount).toBe(0);
  });

  it("publishes unreadCount in scope summaries and blocks local resolution/pending persistence for server-backed main-output:* IDs", async () => {
    const storage = new MemoryStateStorage();
    const store = createSubagentReportsStore(storage);
    await store.getState().waitForPersistence();
    const scope = {
      serverId: "srv-1",
      workspaceId: "ws-main-output",
      mainAgentId: "main-1",
    };
    const scopeKey = buildSubagentReportScopeKey(scope);

    store.getState().publishSummary(scopeKey, {
      totalCount: 3,
      warningCount: 1,
      unreadCount: 2,
      isWideRailDocked: true,
      canDockWideRail: true,
    });
    expect(store.getState().summaryByScope[scopeKey]).toEqual({
      totalCount: 3,
      warningCount: 1,
      unreadCount: 2,
      isWideRailDocked: true,
      canDockWideRail: true,
    });

    store.getState().publishSummary(scopeKey, {
      totalCount: 3,
      warningCount: 0,
      unreadCount: 0,
      isWideRailDocked: true,
      canDockWideRail: true,
    });
    expect(store.getState().summaryByScope[scopeKey]?.unreadCount).toBe(0);

    // P1 #5: main-output:* confirmations resolve exclusively via server snapshot; local store
    // must reject writing them to resolvedReportIdsByScope or pendingReportRepliesByScope.
    const mainOutputId = "main-output:epoch-1:seq:12";
    const mainOutputIntent = {
      ...scope,
      targetAgentId: scope.mainAgentId,
      clientMessageId: "cmsg-1",
      reportId: mainOutputId,
      attemptId: "att-1",
    };
    expect(store.getState().markReportResolvedByReply(scopeKey, mainOutputId)).toBe(false);
    expect(store.getState().recordPendingReportReply(mainOutputIntent)).toBe(false);
    await expect(store.getState().persistPendingReportReply(mainOutputIntent)).rejects.toThrow(
      "Invalid pending report reply intent",
    );
    await store.getState().waitForPersistence();
    expect(storage.writeCount).toBe(0);
    expect(store.getState().resolvedReportIdsByScope[scopeKey]).toBeUndefined();
    expect(store.getState().pendingReportRepliesByScope[scopeKey]).toBeUndefined();
  });
});
