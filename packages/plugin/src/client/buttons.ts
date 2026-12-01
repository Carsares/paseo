import type { PluginText } from "../text.js";
import type { ComponentType } from "react";
import type { PluginIconProps } from "../icons.js";
import type { PluginHostProps, PluginIcon } from "./contracts.js";

export type PluginButtonContext =
  | { context: "workspace"; workspaceId: string }
  | { context: "agent"; workspaceId: string; agentId: string };

export type PluginButtonIconProps = PluginHostProps & PluginButtonContext & PluginIconProps;

export type PluginButtonContentProps = PluginHostProps & PluginButtonContext & { close(): void };

export type PluginButtonIcon = PluginIcon<PluginButtonIconProps>;

export type PluginButtonBehavior<Text extends PluginText = string> =
  | { kind: "action"; onPress(): void | Promise<void> }
  | { kind: "menu"; items: readonly PluginButtonMenuEntry<Text>[] }
  | { kind: "popover"; Content: ComponentType<PluginButtonContentProps> };
export type PluginButtonMenuEntry<Text extends PluginText = string> =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      title: Text;
      icon?: PluginButtonIcon;
      visible?: boolean;
      disabled?: boolean;
      behavior: PluginButtonBehavior<Text>;
    };

export interface PluginButton<Text extends PluginText = string> {
  title: Text;
  icon: PluginButtonIcon;
  /** Omit for an icon-only header button. Composer pills use title when omitted. */
  label?: Text;
  visible?: boolean;
  disabled?: boolean;
  behavior: PluginButtonBehavior<Text>;
}
export interface PluginButtonRegistration<Text extends PluginText = string> {
  /** Updates presentation in place. Supply a complete behavior to replace it. */
  update(patch: Partial<PluginButton<Text>>): void;
  /** Idempotent. Updates after removal do nothing. */
  remove(): void;
}
export interface PluginHeaderButtonContribution<Text extends PluginText = string> {
  id: string;
  workspaceId: string;
  button: PluginButton<Text>;
}
export interface PluginComposerPillContribution<
  Text extends PluginText = string,
> extends PluginHeaderButtonContribution<Text> {
  agentId: string;
  /** Position relative to the workspace diff pill. Defaults to `before-diff`. */
  position?: "before-diff" | "after-diff";
  /** Defaults to `agent`. Use `editable-main-control` for the workspace root's main pane. */
  scope?: "agent" | "editable-main-control";
  /** Only show this pill in an editable chat and serialize its actions with composer sends. */
  requiresComposerSubmission?: boolean;
}

/** The passage captured when the user selected assistant text. */
export interface PluginTimelineSelection {
  readonly text: string;
  readonly markdown: string;
  readonly messageId: string | null;
  readonly workspaceId: string;
  readonly agentId: string;
}

export type PluginSelectionButtonContentProps = PluginButtonContentProps & {
  readonly selection: PluginTimelineSelection;
};

export type PluginSelectionButtonBehavior<Text extends PluginText = string> =
  | { kind: "action"; onPress(selection: PluginTimelineSelection): void | Promise<void> }
  | { kind: "menu"; items: readonly PluginSelectionButtonMenuEntry<Text>[] }
  | { kind: "popover"; Content: ComponentType<PluginSelectionButtonContentProps> };

export type PluginSelectionButtonMenuEntry<Text extends PluginText = string> =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      title: Text;
      icon?: PluginButtonIcon;
      visible?: boolean;
      disabled?: boolean;
      behavior: PluginSelectionButtonBehavior<Text>;
    };

export interface PluginSelectionButton<Text extends PluginText = string> extends Omit<
  PluginButton<Text>,
  "behavior"
> {
  behavior: PluginSelectionButtonBehavior<Text>;
}

export interface PluginSelectionButtonRegistration<Text extends PluginText = string> {
  update(patch: Partial<PluginSelectionButton<Text>>): void;
  remove(): void;
}

export interface PluginSelectionButtonContribution<Text extends PluginText = string> {
  id: string;
  workspaceId: string;
  /** Omit to contribute to every agent in the workspace. */
  agentId?: string;
  /** Only show this button in an editable chat and serialize its actions with composer sends. */
  requiresComposerSubmission?: boolean;
  button: PluginSelectionButton<Text>;
}
