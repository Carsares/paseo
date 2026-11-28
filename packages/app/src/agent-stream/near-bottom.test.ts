import { expect, it } from "vitest";
import { createNearBottom } from "./near-bottom";

it("keeps unread replies when a history fold clamps the offset to the end", () => {
  const nearBottom = createNearBottom();
  const readingReports: boolean[] = [];
  nearBottom.subscribe(() => readingReports.push(nearBottom.get()));

  nearBottom.set(false);
  nearBottom.preserveReadingOnLayout();
  nearBottom.set(true);
  expect(readingReports).toEqual([false]);
  expect(nearBottom.get()).toBe(false);

  nearBottom.confirmReadingIntent();
  expect(readingReports).toEqual([false, true]);
});
