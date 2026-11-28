import { expect, it } from "vitest";

it("initializes the forge view registry when it is the first app import", async () => {
  // A static app import in this file could initialize the icon lookup first
  // and hide the registry-first dependency cycle.
  const { CLIENT_FORGE_VIEW_MODULES, getClientForgeViewModule } = await import("./view");
  const { getForgeIconComponent, getForgeBrandColorMapping } = await import("@/git/forge-icon");
  const gitlab = getClientForgeViewModule("gitlab");
  expect(gitlab).toBeDefined();
  expect(gitlab?.paneContributions).not.toHaveLength(0);
  expect(getForgeBrandColorMapping("gitlab")).toBeTypeOf("function");
  for (const forge of CLIENT_FORGE_VIEW_MODULES) {
    expect(getForgeIconComponent(forge.id)).toBe(forge.icon);
  }
});
