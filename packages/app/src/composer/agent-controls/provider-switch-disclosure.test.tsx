/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { buildCrossProviderSwitchDisclosurePlan } from "./model-sheet-flow";
import { ProviderSwitchDisclosureModal } from "./provider-switch-disclosure";

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return { ...actual, useIsCompactFormFactor: () => false };
});

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetHeaderSubtitle: ({ text }: { text: string }) => <span>{text}</span>,
}));

vi.mock("@/components/ui/alert", () => ({
  Alert: ({
    title,
    children,
    testID,
  }: {
    title: string;
    children?: React.ReactNode;
    testID?: string;
  }) => (
    <div role="alert" data-testid={testID}>
      <span>{title}</span>
      {children}
    </div>
  ),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    disabled,
    onPress,
    testID,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button type="button" disabled={disabled} data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: ({
    children,
    disabled,
    onPress,
    testID,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button type="button" disabled={disabled} data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));

const planWithFrozenRunning = {
  ...buildCrossProviderSwitchDisclosurePlan({
    sourceProvider: "codex",
    sourceProviderLabel: "Codex",
    targetProvider: "claude",
    targetProviderLabel: "Claude Code",
    targetModelId: "claude-sonnet",
    targetModelLabel: "Sonnet",
    targetModel: null,
    currentThinkingOptionId: null,
    agentStatus: "running",
    turnPhase: "open",
    hasConversationHistory: true,
    topicMetadataState: { status: "present", hideFromModel: false },
    hasWorkspaceTaskLedger: true,
    hasRolePrompt: true,
    pendingPermissionsCount: 0,
    supportsAtomicBlankContextSwitch: true,
  }),
  disclosureChangedReason: "session" as const,
};

beforeEach(() => {
  void i18n.language;
  vi.stubGlobal("React", React);
});
afterEach(cleanup);

describe("ProviderSwitchDisclosureModal", () => {
  it("re-enables confirm and clears running alert when live agent status settles without reopening", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    const view = render(
      <ProviderSwitchDisclosureModal
        plan={planWithFrozenRunning}
        isRunning
        pending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const confirmButton = view.getByTestId("provider-switch-confirm") as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    expect(view.queryByTestId("provider-switch-running-legacy-alert")).not.toBeNull();

    fireEvent.click(confirmButton);
    expect(onConfirm).not.toHaveBeenCalled();

    // Live subscribed agent settles to idle while keeping the same disclosure plan open.
    view.rerender(
      <ProviderSwitchDisclosureModal
        plan={planWithFrozenRunning}
        isRunning={false}
        pending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    expect(confirmButton.disabled).toBe(false);
    expect(view.queryByTestId("provider-switch-running-legacy-alert")).toBeNull();

    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith("carry-summary");
  });

  it("shows explicit after-turn timing, actual data, and paused queue count when deferred switching is supported", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const deferredPlan = buildCrossProviderSwitchDisclosurePlan({
      sourceProvider: "codex",
      sourceProviderLabel: "Codex",
      sourceModelLabel: "GPT-5.4",
      targetProvider: "claude",
      targetProviderLabel: "Claude Code",
      targetModelId: "claude-sonnet",
      targetModelLabel: "Sonnet",
      targetProfileName: "Deep Review",
      targetModel: null,
      currentThinkingOptionId: null,
      agentStatus: "running",
      turnPhase: "open",
      hasConversationHistory: true,
      topicMetadataState: { status: "present", hideFromModel: false },
      hasWorkspaceTaskLedger: true,
      hasRolePrompt: true,
      pendingPermissionsCount: 0,
      queuedMessagesCount: 2,
      hasUnsentDraft: true,
      draftAttachmentsCount: 1,
      supportsAtomicBlankContextSwitch: true,
      supportsDeferredSwitch: true,
    });

    const view = render(
      <ProviderSwitchDisclosureModal
        plan={deferredPlan}
        isRunning
        pending={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const confirmButton = view.getByTestId("provider-switch-confirm") as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(false);
    expect(view.getByTestId("provider-switch-running-defer-alert")).toBeDefined();
    expect(view.getByTestId("provider-switch-target-summary").textContent).toContain("Codex");
    expect(view.getByTestId("provider-switch-target-summary").textContent).toContain("Claude Code");
    expect(view.getByTestId("provider-switch-preset").textContent).toContain("Deep Review");
    expect(view.getByTestId("provider-switch-timing")).toBeDefined();
    expect(view.getByTestId("provider-switch-local-state")).toBeDefined();
    expect(view.getByTestId("provider-switch-queue-state")).toBeDefined();

    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith("carry-summary");
  });

  it("exposes an update-host action when running on an older host without deferred switch support", () => {
    const onOpenHostSettings = vi.fn();
    const view = render(
      <ProviderSwitchDisclosureModal
        plan={planWithFrozenRunning}
        isRunning
        pending={false}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onOpenHostSettings={onOpenHostSettings}
      />,
    );

    const confirmButton = view.getByTestId("provider-switch-confirm") as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    fireEvent.click(view.getByTestId("provider-switch-update-host"));
    expect(onOpenHostSettings).toHaveBeenCalledTimes(1);
  });
});
