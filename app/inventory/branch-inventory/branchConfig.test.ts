import { expect, it, vi } from "vitest";
import { toBranchShops } from "./branchConfig";

vi.mock("@/lib/services/inventoryService", () => ({ fetchShops: vi.fn() }));

it("lists one branch per location and leaves out the main location", () => {
  const shop = (id: string, locationId: string, locationName: string) => ({
    id,
    name: id,
    displayName: null,
    locationId,
    locationName,
  });
  expect(
    toBranchShops([
      shop("Saniya1", "l1", "Saniya"),
      shop("Saniya2", "l1", "Saniya"),
      shop("Hafith", "l2", "Hafith"),
      shop("Hafith B", "l2", "Hafith"),
    ]).map((b) => [b.displayName, b.locationId]),
  ).toEqual([["Hafith", "l2"]]);
});
