import { SPACING } from "@/styles/theme";

export const CHAT_COLUMN_BASE_GUTTER = SPACING[4];

export interface ChatColumnGutters {
  paddingLeft: number | string;
  paddingRight: number | string;
}

/**
 * Horizontal padding for a chat column on web.
 *
 * - When a docked left rail (`leftInset > 0`) is present, the pane visually splits into the left
 *   rail and the right-hand reading lane `[gutter + leftInset, panelWidth - (gutter + rightInset)]`.
 *   Keeping both gutters at their exact clearance bounds centers capped columns inside that lane
 *   and prevents right-edge overflow or crowding against the rail divider.
 * - When only the right-edge chat outline (`rightInset > 0`, or legacy `outlineInset`) is active,
 *   a capped column matches that inset on the left using only the slack left over after fitting
 *   `contentMaxWidth`, staying dead-center while the pane has room and relaxing smoothly to `gutter`
 *   when uncapped (`Full`) or tight.
 */
export function resolveChatColumnGutters(input: {
  gutter: number;
  leftInset?: number;
  rightInset?: number;
  outlineInset?: number;
  contentMaxWidth: number | undefined;
}): ChatColumnGutters {
  const safeLeftInset = Math.max(0, input.leftInset ?? 0);
  const safeRightInset = Math.max(0, input.rightInset ?? input.outlineInset ?? 0);
  const minLeft = input.gutter + safeLeftInset;
  const minRight = input.gutter + safeRightInset;

  if (safeLeftInset > 0) {
    return { paddingLeft: minLeft, paddingRight: minRight };
  }

  if (safeRightInset > 0 && input.contentMaxWidth !== undefined) {
    return {
      paddingLeft: `clamp(${input.gutter}px, calc(100% - ${minRight + input.contentMaxWidth}px), ${minRight}px)`,
      paddingRight: minRight,
    };
  }

  return { paddingLeft: minLeft, paddingRight: minRight };
}
