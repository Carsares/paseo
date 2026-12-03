import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import { describe, expect, it, vi } from "vitest";
import { AbortController as BasicAbortController } from "abort-controller";
import {
  applyDurableItemRevision,
  getDurableItemDecisionBlock,
  itemAddress,
  listDurableItems,
  mergeDurableItemList,
  selectPendingDurableItems,
  submitDurableItemDecision,
} from "./model";

const pending = {
  workspaceId: "workspace",
  requestId: "request",
  sourceAgentId: "agent",
  sourceTurnId: "turn",
  title: "Authorize trace",
  kind: "authorization",
  evidence: [{ type: "file", path: "startup-trace.md", fingerprint: "hash" }],
  createdAt: "2026-01-01T00:00:00Z",
  revision: 0,
  status: "pending",
} satisfies WorkspaceDurableItem;
const decided = {
  ...pending,
  status: "decided",
  revision: 1,
  decision: "request_changes",
  decidedAt: "2026-01-02T00:00:00Z",
} satisfies WorkspaceDurableItem;

function page(items: WorkspaceDurableItem[], nextCursor: string | null = null) {
  return { requestId: "call", items, nextCursor, error: null };
}

describe("durable item inbox", () => {
  it("stops requesting pages after a basic native-style signal is cancelled", async () => {
    const controller = new BasicAbortController();
    const { signal } = controller;
    expect("throwIfAborted" in signal).toBe(false);
    const list = vi.fn<DaemonClient["listWorkspaceDurableItems"]>(async () => {
      controller.abort();
      return page([pending], "next");
    });
    await expect(
      listDurableItems({ listWorkspaceDurableItems: list }, { pendingOnly: true }, signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(list).toHaveBeenCalledTimes(1);
    await expect(
      listDurableItems({ listWorkspaceDurableItems: list }, { pendingOnly: true }, signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("follows host pages, counts one revision per workspace, and keeps separate host identities", async () => {
    const otherWorkspace = { ...pending, workspaceId: "parked" };
    const list = vi
      .fn<DaemonClient["listWorkspaceDurableItems"]>()
      .mockResolvedValueOnce(page([pending], "page-2"))
      .mockResolvedValueOnce(page([pending, otherWorkspace]));
    const result = await listDurableItems(
      { listWorkspaceDurableItems: list },
      { pendingOnly: true },
      new AbortController().signal,
    );

    expect(list.mock.calls).toEqual([
      [{ statusFilter: "pending", limit: 100, cursor: undefined }],
      [{ statusFilter: "pending", limit: 100, cursor: "page-2" }],
    ]);
    expect(
      selectPendingDurableItems([
        { serverId: "host-a", items: result },
        { serverId: "host-b", items: [pending] },
      ]),
    ).toEqual([
      { serverId: "host-a", item: pending },
      { serverId: "host-a", item: otherWorkspace },
      { serverId: "host-b", item: pending },
    ]);
  });

  it("keeps the winning terminal revision when listing the selected workspace", async () => {
    const list = vi
      .fn<DaemonClient["listWorkspaceDurableItems"]>()
      .mockResolvedValueOnce(page([decided], "next"))
      .mockResolvedValueOnce(page([pending, { ...pending, workspaceId: "other" }]));
    const result = await listDurableItems(
      { listWorkspaceDurableItems: list },
      { workspaceId: pending.workspaceId },
      new AbortController().signal,
    );
    expect(list.mock.calls).toEqual([
      [{ workspaceId: pending.workspaceId, limit: 100, cursor: undefined }],
      [{ workspaceId: pending.workspaceId, limit: 100, cursor: "next" }],
    ]);
    expect(result).toEqual([decided]);
    expect(applyDurableItemRevision(result, pending, false)).toEqual([decided]);
    expect(applyDurableItemRevision([pending], decided, true)).toEqual([]);
  });

  it("fails an incomplete scan instead of reporting a partial count as complete", async () => {
    const list = vi
      .fn<DaemonClient["listWorkspaceDurableItems"]>()
      .mockResolvedValue(page([pending], "loop"));
    await expect(
      listDurableItems(
        { listWorkspaceDurableItems: list },
        { pendingOnly: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Repeated durable item cursor");
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe("durable item decisions", () => {
  it("submits the revision displayed to the user and keeps the other device's decision", async () => {
    const decide = vi.fn<DaemonClient["decideWorkspaceDurableItem"]>().mockResolvedValue({
      requestId: "rpc",
      workspaceId: pending.workspaceId,
      durableItemRequestId: pending.requestId,
      item: decided,
      error: "This item changed",
    });
    await expect(
      submitDurableItemDecision({ decideWorkspaceDurableItem: decide }, pending, "approve"),
    ).resolves.toEqual({ outcome: "conflict", item: decided });
    expect(decide).toHaveBeenCalledWith({
      workspaceId: pending.workspaceId,
      durableItemRequestId: pending.requestId,
      expectedRevision: 0,
      decision: "approve",
    });
  });

  it("excludes retired decision and acceptance items from pending inbox selection", () => {
    const retiredDecision: WorkspaceDurableItem = {
      ...pending,
      requestId: "dec",
      kind: "decision",
    };
    const retiredAcceptance: WorkspaceDurableItem = {
      ...pending,
      requestId: "acc",
      kind: "acceptance",
    };
    expect(
      selectPendingDurableItems([
        { serverId: "host-a", items: [pending, retiredDecision, retiredAcceptance] },
      ]),
    ).toEqual([{ serverId: "host-a", item: pending }]);
  });

  it("keeps non-approval actions available when evidence fingerprints are missing or stale", () => {
    const input = { item: pending, online: true, confirmed: true, decision: "approve" } as const;
    expect(getDurableItemDecisionBlock({ ...input, online: false })).toBe("offline");
    expect(
      getDurableItemDecisionBlock({
        ...input,
        item: {
          ...pending,
          evidence: [{ type: "file", path: "startup-trace.md", fingerprint: "" }],
        },
      }),
    ).toBe("evidenceMissing");
    expect(getDurableItemDecisionBlock({ ...input, staleEvidenceRevision: 0 })).toBe(
      "evidenceStale",
    );
    expect(
      getDurableItemDecisionBlock({
        ...input,
        staleEvidenceRevision: 0,
        decision: "request_changes",
      }),
    ).toBeUndefined();
    expect(
      getDurableItemDecisionBlock({
        ...input,
        item: { ...pending, kind: "authorization", evidence: [] },
      }),
    ).toBeUndefined();
  });

  it("defers pre-read same-revision pushes to the authoritative list while keeping higher revisions and during-read pushes", () => {
    const decisionBase: WorkspaceDurableItem = {
      ...pending,
      kind: "decision",
      revision: 2,
    };
    const preReadEligible: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "pre-read",
      bulkDismissEligible: true,
    };
    const authoritativeRevoked: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "pre-read",
    };
    const duringReadRevoked: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "during-read",
    };
    const staleListEligible: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "during-read",
      bulkDismissEligible: true,
    };
    const higherRevisionClosed: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "closed-higher",
      status: "expired",
      revision: 3,
      expiredAt: "2026-01-02T00:00:00Z",
      resolutionReason: "dismissed",
    };
    const staleListClosedPending: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "closed-higher",
      bulkDismissEligible: true,
    };
    const addedDuringRead: WorkspaceDurableItem = {
      ...decisionBase,
      requestId: "added-during-read",
      bulkDismissEligible: true,
    };

    const updates = new Map([
      [itemAddress(preReadEligible), { item: preReadEligible, sequence: 1, membershipSequence: 1 }],
      [
        itemAddress(higherRevisionClosed),
        { item: higherRevisionClosed, sequence: 2, membershipSequence: 2 },
      ],
      [
        itemAddress(duringReadRevoked),
        { item: duringReadRevoked, sequence: 4, membershipSequence: 4 },
      ],
      [itemAddress(addedDuringRead), { item: addedDuringRead, sequence: 5, membershipSequence: 5 }],
    ]);

    const merged = mergeDurableItemList(
      [authoritativeRevoked, staleListEligible, staleListClosedPending],
      updates,
      3,
      undefined,
    );
    expect(merged).toEqual([authoritativeRevoked, duringReadRevoked, addedDuringRead]);
    expect(merged[0]).not.toHaveProperty("bulkDismissEligible");
    expect(merged[1]).not.toHaveProperty("bulkDismissEligible");
  });

  it("distinguishes snapshot field updates from authoritative host membership events", () => {
    const base: WorkspaceDurableItem = {
      ...pending,
      kind: "decision",
      revision: 2,
    };
    const hostMemberBefore: WorkspaceDurableItem = {
      ...base,
      requestId: "existing-member",
      bulkDismissEligible: true,
    };
    const wsSnapshotRevoked: WorkspaceDurableItem = {
      ...base,
      requestId: "existing-member",
    };
    const wsSnapshotAbsent: WorkspaceDurableItem = {
      ...base,
      requestId: "ws-absent",
      bulkDismissEligible: true,
    };
    const liveThenWsRevoked: WorkspaceDurableItem = {
      ...base,
      requestId: "live-then-ws",
    };
    const preReadLiveThenWs: WorkspaceDurableItem = {
      ...base,
      requestId: "pre-read-live-then-ws",
    };

    const updates = new Map([
      // Snapshot-only update (membershipSequence: null) updates existing host member fields.
      [
        itemAddress(wsSnapshotRevoked),
        { item: wsSnapshotRevoked, sequence: 5, membershipSequence: null },
      ],
      // Snapshot-only update for an absent item MUST NOT insert into host list.
      [
        itemAddress(wsSnapshotAbsent),
        { item: wsSnapshotAbsent, sequence: 6, membershipSequence: null },
      ],
      // Live push arrived during read (seq 4 > 3), then workspace snapshot updated fields at seq 7.
      [
        itemAddress(liveThenWsRevoked),
        { item: liveThenWsRevoked, sequence: 7, membershipSequence: 4 },
      ],
      // Live push predated read (seq 2 < 3), then workspace snapshot updated fields at seq 8.
      [
        itemAddress(preReadLiveThenWs),
        { item: preReadLiveThenWs, sequence: 8, membershipSequence: 2 },
      ],
    ]);

    const hostMerged = mergeDurableItemList([hostMemberBefore], updates, 3, undefined);
    expect(hostMerged).toEqual([wsSnapshotRevoked, liveThenWsRevoked]);
    expect(hostMerged[0]).not.toHaveProperty("bulkDismissEligible");
    expect(hostMerged[1]).not.toHaveProperty("bulkDismissEligible");

    // Workspace-scoped reads still incorporate newer workspace-scope items by sequence.
    const workspaceMerged = mergeDurableItemList([hostMemberBefore], updates, 3, base.workspaceId);
    expect(workspaceMerged).toEqual([
      wsSnapshotRevoked,
      wsSnapshotAbsent,
      liveThenWsRevoked,
      preReadLiveThenWs,
    ]);
  });

  it("records per-page request-start order across pagination and applies it during merge", async () => {
    const page1Item: WorkspaceDurableItem = {
      ...pending,
      requestId: "p1",
      kind: "decision",
      revision: 2,
      bulkDismissEligible: true,
    };
    const page1ItemRevoked: WorkspaceDurableItem = {
      ...pending,
      requestId: "p1",
      kind: "decision",
      revision: 2,
    };
    const page2ItemRevoked: WorkspaceDurableItem = {
      ...pending,
      requestId: "p2",
      kind: "decision",
      revision: 2,
    };
    const page2ItemOlderEligible: WorkspaceDurableItem = {
      ...pending,
      requestId: "p2",
      kind: "decision",
      revision: 2,
      bulkDismissEligible: true,
    };
    const crossPageHigher: WorkspaceDurableItem = {
      ...pending,
      requestId: "cross-higher",
      kind: "decision",
      revision: 3,
      bulkDismissEligible: true,
    };
    const crossPageLower: WorkspaceDurableItem = {
      ...pending,
      requestId: "cross-higher",
      kind: "decision",
      revision: 2,
      bulkDismissEligible: true,
    };

    let order = 0;
    const itemOrders = new Map<string, number>();
    const list = vi
      .fn<DaemonClient["listWorkspaceDurableItems"]>()
      .mockResolvedValueOnce(page([page1Item, crossPageHigher], "page-2"))
      .mockResolvedValueOnce(page([page2ItemRevoked, crossPageLower]));

    const items = await listDurableItems(
      { listWorkspaceDurableItems: list },
      { pendingOnly: true },
      new AbortController().signal,
      {
        nextPageOrder: () => {
          order += 2;
          return order;
        },
        itemOrders,
      },
    );

    expect(itemOrders.get(itemAddress(page1Item))).toBe(2);
    expect(itemOrders.get(itemAddress(crossPageHigher))).toBe(2);
    expect(itemOrders.get(itemAddress(page2ItemRevoked))).toBe(4);

    // An intervening update at order 3 is newer than page 1 (order 2) but older than page 2 (order 4).
    const updates = new Map([
      [
        itemAddress(page1ItemRevoked),
        { item: page1ItemRevoked, sequence: 3, membershipSequence: null },
      ],
      [
        itemAddress(page2ItemOlderEligible),
        { item: page2ItemOlderEligible, sequence: 3, membershipSequence: null },
      ],
    ]);

    const merged = mergeDurableItemList(items, updates, 2, undefined, itemOrders);
    expect(merged).toEqual([page1ItemRevoked, crossPageHigher, page2ItemRevoked]);
    expect(merged.find((item) => item.requestId === "p1")).not.toHaveProperty(
      "bulkDismissEligible",
    );
    expect(merged.find((item) => item.requestId === "p2")).not.toHaveProperty(
      "bulkDismissEligible",
    );
  });
});
