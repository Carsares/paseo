// Outline rail geometry shared between the right-edge rail overlay and the chat pane's column rail.
// `right: 10` clears the right-edge overlay scrollbar grab zone (0..10px) while keeping the
// outline rail flush with the right edge (`10..38px`). Together with `CHAT_COLUMN_BASE_GUTTER`
// (16px), `CHAT_OUTLINE_GUTTER_INSET` (24px) reserves a compact 40px right safe margin.
export const CHAT_OUTLINE_RAIL_WIDTH = 28;
export const CHAT_OUTLINE_RAIL_RIGHT = 10;
export const CHAT_OUTLINE_MIN_PANEL_WIDTH = 918;
export const CHAT_OUTLINE_GUTTER_INSET = 24;
