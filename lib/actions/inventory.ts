"use server";

import {
  fetchInventoryItems,
  type InventoryQueryFilters,
  type Item,
} from "@/lib/services/inventoryService";
import { createClient } from "@/supabase/server";
import { createAdminClient } from "@/supabase/admin";

export async function getInventoryServerAction(
  page: number = 1,
  limit: number = 50,
  search: string = "",
  categoryId: string = "all",
  brandId: string = "all",
  locationId: string = "",
  filters: InventoryQueryFilters = {},
) {
  const supabaseServer = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabaseServer.auth.getUser();

  if (authError || !user) {
    console.error("[getInventoryServerAction] Unauthorized access attempt.");
    return { data: [], count: 0 };
  }

  // No unstable_cache here: inventory must reflect the DB immediately (including
  // changes made directly in Supabase). A 1-hour cache caused stale bottle counts.

  const adminClient = createAdminClient();
  return fetchInventoryItems(
    page,
    limit,
    search,
    categoryId,
    brandId,
    locationId,
    filters,
    adminClient,
  );
}

/** Every item matching the filters, unpaged. Throws rather than exporting nothing. */
export async function getInventoryForExportAction(
  locationId: string = "",
  query: {
    search?: string;
    categoryId?: string;
    brandId?: string;
    filters?: InventoryQueryFilters;
  } = {},
): Promise<Item[]> {
  const supabaseServer = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabaseServer.auth.getUser();
  if (authError || !user) throw new Error("Unauthorized");

  const { data } = await fetchInventoryItems(
    1,
    null,
    query.search,
    query.categoryId,
    query.brandId,
    locationId,
    query.filters,
    createAdminClient(),
  );
  return data;
}
