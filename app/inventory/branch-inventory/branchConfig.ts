import { fetchShops } from "@/lib/services/inventoryService";

export interface BranchShop {
  id: string;
  name: string;
  displayName: string;
  locationId: string;
}

type ShopRow = Pick<
  Awaited<ReturnType<typeof fetchShops>>[number],
  "id" | "name" | "displayName" | "locationId" | "locationName"
>;

// The main warehouse has its own page (Main Inventory). Both spellings occur.
const MAIN_LOCATION_NAMES = ["saniya", "sanaiya"];

/** Branches with their own stock: one entry per location, main location excluded. */
export function toBranchShops(shops: readonly ShopRow[]): BranchShop[] {
  const byLocation = new Map<string, BranchShop>();
  for (const shop of shops) {
    if (!shop.locationId || byLocation.has(shop.locationId)) continue;
    if (MAIN_LOCATION_NAMES.includes(shop.locationName.trim().toLowerCase())) {
      continue;
    }
    byLocation.set(shop.locationId, {
      id: shop.id,
      name: shop.name,
      displayName: shop.displayName || shop.name,
      locationId: shop.locationId,
    });
  }
  return [...byLocation.values()];
}

/** Branch shops from the database, so location ids can never go stale. */
export const fetchBranchShops = async (): Promise<BranchShop[]> =>
  toBranchShops(await fetchShops());
