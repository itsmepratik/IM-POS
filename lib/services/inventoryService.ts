import { SHOP_PUBLIC_COLUMNS } from "@/lib/services/shop-columns";
import { createClient } from "@/supabase/client";
import {
  applyLubricantBatchReadFallback,
  calculateLubricantStock,
  determineBottleSize,
  type VolumeInfo,
} from "@/lib/utils/lubricant-stock-calc";
import { syncOpenBottleDetailsToOpenCount } from "@/lib/services/sync-open-bottle-details";
import { getCurrentBatch, sortBatchesFifo } from "@/lib/utils/batch-utils";

// Create a singleton Supabase client to prevent dynamic import issues
const supabase = createClient();

// Generic timeout helper to prevent infinite hanging on Supabase network calls
export function withSupabaseTimeout<T>(promise: Promise<T>, ms = 8000, label = "supabase"): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId)) as Promise<T>;
}

// Canonical FK constraint names (see supabase/cloud_schema_dump.sql).
// PostgREST fails with PGRST201 ("more than one relationship was found")
// when duplicate FK constraints exist between two tables, so every embed
// below names its constraint explicitly instead of relying on inference.
export const FK = {
  shopLocation: "shops_location_id_locations_id_fk",
  productCategory: "products_category_id_categories_id_fk",
  productBrand: "products_brand_id_brands_id_fk",
  inventoryProduct: "inventory_product_id_products_id_fk",
} as const;

// True when PostgREST could not pick a relationship because several FKs
// exist between the same tables (error code PGRST201).
export function isAmbiguousEmbedError(err: any): boolean {
  if (!err) return false;
  return (
    err?.code === "PGRST201" ||
    (typeof err?.message === "string" &&
      err.message.includes("more than one relationship"))
  );
}

// True when PostgREST schema cache is stale (missing FK relationship).
export function isSchemaCacheError(err: any): boolean {
  if (!err) return false;
  return (
    typeof err?.message === "string" &&
    err.message.includes("relationship") &&
    err.message.includes("schema cache")
  );
}

// Either recoverable embed failure that should trigger the split-query
// fallback (separate selects + client-side join) instead of throwing.
export function isRecoverableEmbedError(err: any): boolean {
  return isAmbiguousEmbedError(err) || isSchemaCacheError(err);
}

// Type definitions
// Type definition for Branch
export type Branch = {
  id: string;
  name: string;
  address: string;
  created_at: string;
  updated_at: string;
  // Bill Header Details
  // Bill Header Details
  company_name?: string;
  company_name_arabic?: string;
  cr_number?: string;
  address_line_1?: string;
  address_line_2?: string;
  address_line_3?: string;
  address_line_arabic_1?: string;
  address_line_arabic_2?: string;
  contact_number?: string;
  contact_number_arabic?: string;

  // Extended Bill Details
  service_description_en?: string;
  service_description_ar?: string;
  thank_you_message?: string;
  thank_you_message_ar?: string;
  brand_name?: string;
  brand_address?: string;
  brand_phones?: string;
  brand_whatsapp?: string;
  pos_id?: string;
};

export type Item = {
  id: string;
  product_id?: string; // Explicit product ID
  name: string;
  price: number;
  stock: number;
  category: string;
  brand: string;
  brand_id: string;
  category_id: string;
  type: string | null; // Legacy: type name (text), kept for backward compatibility
  type_id: string | null; // New: type ID (UUID)
  type_name: string | null; // New: type name from types table
  description: string | null;

  isOil?: boolean;
  imageUrl?: string;
  image_url: string | null;
  volumes?: Volume[];
  batches?: Batch[];
  created_at: string | null;
  updated_at: string | null;
  lowStockAlert?: number;
  isBattery?: boolean;
  batteryState?: "new" | "scrap" | "resellable";
  costPrice?: number;
  manufacturingDate?: string | null;
  totalOpenVolume?: number; // Total volume in liters from open_bottle_details (for lubricants)
  totalClosedVolume?: number; // Total volume in liters from closed bottles (closed_count * bottle_size)
  bottleSize?: number; // Size of a single full bottle in litres
  specification?: string | null;
  types?: Type[]; // Array of associated types
  bottleStates?: BottleStates;
};

export type Volume = {
  id: string;
  item_id: string;
  size: string;
  price: number;
  created_at: string | null;
  updated_at: string | null;
};

export type Batch = {
  id: string;
  item_id: string;
  batch_number?: number; // Batch ordering (1, 2, 3, ...)
  purchase_date: string | null;
  expiration_date: string | null;
  supplier_id: string | null;
  cost_price: number | null;
  initial_quantity: number | null;
  current_quantity: number | null;
  is_active_batch?: boolean; // NEW
  created_at: string | null;
  updated_at: string | null;
};

export type BottleStates = {
  open: number;
  closed: number;
};

export type Category = {
  id: string;
  name: string;
};

export type Brand = {
  id: string;
  name: string;
  image_url?: string | null; // Direct image URL column in database
};

export type Supplier = {
  id: string;
  name: string;
  contact?: string;
  email?: string;
  phone?: string;
};

// Re-export canonical Type from typesService to avoid duplicate definitions
export type { Type } from "@/lib/services/typesService";

// Database service functions

// Helper to trigger revalidation
const revalidateProducts = async () => {
  try {
    if (typeof window !== "undefined") {
      await fetch("/api/revalidate?tag=products", { method: "POST" });
      await fetch("/api/revalidate?tag=brands-list", { method: "POST" });
      await fetch("/api/revalidate?tag=categories", { method: "POST" });
    }
  } catch (e) {
    console.error("Revalidation failed:", e);
  }
};

// Fetch items for a specific location
// Helper function to resolve location ID
const resolveLocationId = async (
  locId: string,
  customSupabase?: any,
): Promise<string> => {
  const sb = customSupabase || supabase;
  const uuidRegex =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

  if (uuidRegex.test(locId)) return locId;

  // Try to look up by name
  if (locId) {
    const { data: location, error } = await sb
      .from("locations")
      .select("id")
      .ilike("name", locId)
      .maybeSingle();
    // A failed lookup must not pass for "no such location" (an empty inventory)
    if (error) throw error;
    if (location) return location.id;
  }

  // Default to Saniya (main location)
  const { data: saniya, error: saniyaError } = await sb
    .from("locations")
    .select("id")
    .ilike("name", "saniya")
    .maybeSingle();
  if (saniyaError) throw saniyaError;
  if (saniya) return saniya.id;

  return locId;
};

// Helper type for stock status
type StockStatus = "all" | "in-stock" | "low-stock" | "out-of-stock";

export type InventoryQueryFilters = {
  minPrice?: number;
  maxPrice?: number;
  stockStatus?: StockStatus;
  showLowStockOnly?: boolean;
  showOutOfStockOnly?: boolean;
  showInStock?: boolean;
  showBatteries?: boolean;
  batteryState?: "new" | "scrap" | "resellable";
  sortBy?: "name" | "price";
  sortOrder?: "asc" | "desc";
};

const INVENTORY_COLUMNS =
  "id, product_id, standard_stock, selling_price, open_bottles_stock, closed_bottles_stock, total_stock";
const DEFAULT_LOW_STOCK_ALERT = 10;
// PostgREST returns at most 1000 rows per request; ids travel in the URL.
const ROWS_PER_REQUEST = 1000;
const IDS_PER_REQUEST = 100;

const isUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

// Read every row of a query, one request-sized page at a time.
async function readAllRows(
  readPage: (from: number, to: number) => PromiseLike<any>,
): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += ROWS_PER_REQUEST) {
    const { data, error } = await readPage(from, from + ROWS_PER_REQUEST - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < ROWS_PER_REQUEST) return rows;
  }
}

// Read the rows related to many parents at once, grouped by parent id.
async function readRowsByParent(
  sb: any,
  table: string,
  parentColumn: string,
  parentIds: string[],
  refine: (query: any) => any = (query) => query,
): Promise<Map<string, any[]>> {
  const ids = [...new Set(parentIds.filter(Boolean))];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_REQUEST) {
    chunks.push(ids.slice(i, i + IDS_PER_REQUEST));
  }
  const results = await Promise.all(
    chunks.map((chunk) =>
      readAllRows((from, to) =>
        refine(sb.from(table).select("*").in(parentColumn, chunk))
          .order("id", { ascending: true })
          .range(from, to),
      ),
    ),
  );
  const grouped = new Map<string, any[]>();
  for (const row of results.flat()) {
    const list = grouped.get(row[parentColumn]);
    if (list) list.push(row);
    else grouped.set(row[parentColumn], [row]);
  }
  return grouped;
}

const mapBatchRow = (row: any, itemId: string): Batch => ({
  id: row.id,
  item_id: itemId,
  batch_number: row.batch_number,
  purchase_date: row.purchase_date,
  expiration_date: null, // Column does not exist
  supplier_id: row.supplier,
  cost_price: row.cost_price ? parseFloat(row.cost_price) : null,
  initial_quantity: row.quantity_received,
  current_quantity: row.stock_remaining,
  is_active_batch: row.is_active_batch,
  created_at: row.created_at ?? null,
  updated_at: row.updated_at,
});

// Turn raw inventory rows (with their embedded product) into Items.
async function buildInventoryItems(sb: any, rows: any[]): Promise<Item[]> {
  const inventoryIds = rows.map((inv) => inv.id);
  const [batchRows, openBottleRows, volumeRows] = await Promise.all([
    readRowsByParent(sb, "batches", "inventory_id", inventoryIds),
    readRowsByParent(sb, "open_bottle_details", "inventory_id", inventoryIds, (q) =>
      q.eq("is_empty", false),
    ),
    readRowsByParent(
      sb,
      "product_volumes",
      "product_id",
      rows.map((inv) => inv.product_id),
    ),
  ]);

  return rows.map((inv): Item => {
    const product = inv.products;

    let imageUrl = product.image_url;
    if (imageUrl && !imageUrl.startsWith("http")) {
      imageUrl = sb.storage.from("product-images").getPublicUrl(imageUrl).data
        .publicUrl;
    }

    const batches = (batchRows.get(inv.id) || [])
      .map((row) => mapBatchRow(row, inv.product_id))
      .sort((a, b) => (a.batch_number ?? 0) - (b.batch_number ?? 0));

    const productTypes: any[] = Array.isArray(product.product_types)
      ? product.product_types
      : product.product_types
        ? [product.product_types]
        : [];
    const types = productTypes.map((pt) => pt.types).filter(Boolean);

    const categoryName = product.categories?.name;
    const isOil =
      categoryName === "Lubricants" ||
      categoryName === "Additives" ||
      types.some((type: any) =>
        ["lubricant", "synthetic", "semi-synthetic", "oil"].includes(
          type.name?.toLowerCase(),
        ),
      );

    const volumes: Volume[] = isOil
      ? (volumeRows.get(inv.product_id) || []).map((v) => ({
          ...v,
          item_id: inv.product_id,
          size: v.volume_description,
          price: parseFloat(v.selling_price),
        }))
      : [];

    const batchStock =
      batches.length > 0
        ? batches.reduce((sum, b) => sum + (b.current_quantity || 0), 0)
        : null;

    let open = inv.open_bottles_stock || 0;
    let closed = inv.closed_bottles_stock || 0;
    let totalOpenVolume = 0;
    let bottleSize = 0;

    if (isOil) {
      const openBottles = openBottleRows.get(inv.id) || [];
      const volumeInfos: VolumeInfo[] = volumes.map((v) => ({
        size: v.size,
        price: v.price,
      }));
      bottleSize =
        Number(product.bottle_size) || determineBottleSize(volumeInfos, 0);

      const merged = applyLubricantBatchReadFallback(
        calculateLubricantStock(batchStock ?? 0, openBottles, volumeInfos),
        batchStock,
        openBottles.length,
        inv.open_bottles_stock,
        inv.closed_bottles_stock,
      );
      open = merged.open;
      closed = merged.closed;
      totalOpenVolume = merged.totalOpenVolume;
    }

    return {
      id: inv.product_id,
      product_id: inv.product_id,
      name: product.name || "Unknown Product",
      price: Number(inv.selling_price) || 0,
      stock: isOil ? open + closed : (batchStock ?? inv.standard_stock ?? 0),
      category: categoryName || "Uncategorized",
      brand: product.brands?.name || "Unknown Brand",
      brand_id: product.brand_id,
      category_id: product.category_id,
      type: types[0]?.name || "Unknown Type",
      type_id: product.type_id ?? null,
      type_name: null,
      types,
      description: product.description,
      isOil,
      imageUrl,
      image_url: product.image_url,
      volumes,
      batches,
      created_at: null,
      updated_at: null,
      lowStockAlert: product.low_stock_threshold || DEFAULT_LOW_STOCK_ALERT,
      isBattery: product.is_battery || false,
      batteryState: product.battery_state ?? undefined,
      costPrice: Number(product.cost_price) || 0,
      manufacturingDate: product.manufacturing_date,
      specification: product.specification,
      bottleStates: { open, closed },
      ...(isOil && {
        totalOpenVolume,
        totalClosedVolume: closed * bottleSize,
        bottleSize: bottleSize || undefined,
      }),
    };
  });
}

/**
 * Fetch inventory for a location. `limit: null` returns every matching item
 * (used by the export); otherwise one page is returned with the total count.
 */
export const fetchInventoryItems = async (
  page: number = 1,
  limit: number | null = 50,
  search: string = "",
  categoryId: string = "all",
  brandId: string = "all",
  locationId: string = "",
  filters: InventoryQueryFilters = {},
  customSupabase?: any,
): Promise<{ data: Item[]; count: number }> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await resolveLocationId(locationId, sb);
    if (!isUuid(actualLocationId)) {
      console.warn(
        `[fetchInventoryItems] Invalid UUID provided for location_id: ${actualLocationId}. Bailing early.`,
      );
      return { data: [], count: 0 };
    }

    const searchTerm = search.trim();

    // The filter dropdowns send names, so resolve them to ids up front. This
    // applies to searches too: the search RPC only understands ids.
    const resolveFilterId = async (table: string, value: string) => {
      if (isUuid(value)) return value;
      const { data, error } = await sb
        .from(table)
        .select("id")
        .eq("name", value)
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return (data?.id as string | undefined) ?? null;
    };
    const isAll = (value: string) => !value || value.toLowerCase() === "all";

    let categoryFilterId: string | null = null;
    if (!isAll(categoryId)) {
      categoryFilterId = await resolveFilterId("categories", categoryId);
      if (!categoryFilterId) return { data: [], count: 0 };
    }
    const brandIsNone = brandId === "none";
    let brandFilterId: string | null = null;
    if (!isAll(brandId) && !brandIsNone) {
      brandFilterId = await resolveFilterId("brands", brandId);
      if (!brandFilterId) return { data: [], count: 0 };
    }

    const stockFilter: StockStatus = filters.showOutOfStockOnly
      ? "out-of-stock"
      : filters.showLowStockOnly
        ? "low-stock"
        : filters.stockStatus && filters.stockStatus !== "all"
          ? filters.stockStatus
          : filters.showInStock
            ? "in-stock"
            : "all";

    // Stock depends on batches, open bottles and a per-product threshold, and
    // the search RPC has no sort or "no brand" option. Those cases read every
    // match and are filtered, sorted and paged here, so that pages and totals
    // are right.
    let readEverything =
      limit === null ||
      stockFilter !== "all" ||
      (searchTerm !== "" && (Boolean(filters.sortBy) || brandIsNone));

    const from = limit === null ? 0 : (page - 1) * limit;
    let rows: any[] = [];
    let count = 0;

    if (searchTerm) {
      const searchPage = (offset: number, size: number) =>
        sb.rpc("search_inventory_items_v2", {
          p_search_query: searchTerm,
          p_location_id: actualLocationId,
          p_category_id: categoryFilterId,
          p_brand_id: brandFilterId,
          p_min_price: filters.minPrice ?? null,
          p_max_price: filters.maxPrice ?? null,
          p_stock_status: "all",
          p_is_battery: filters.showBatteries || null,
          p_battery_state: filters.showBatteries
            ? filters.batteryState || null
            : null,
          p_limit: size,
          p_offset: offset,
        });

      let matches: any[];
      if (readEverything) {
        matches = await readAllRows((start, end) =>
          searchPage(start, end - start + 1),
        );
      } else {
        const { data, error } = await searchPage(from, limit as number);
        if (error) throw error;
        matches = data || [];
        count = Number(matches[0]?.total_count) || 0;
      }

      // The RPC returns neither bottle_size nor the product types
      const details = new Map<string, any>();
      const productIds = matches.map((row) => row.product_id);
      for (let i = 0; i < productIds.length; i += IDS_PER_REQUEST) {
        const { data, error } = await sb
          .from("products")
          .select("id, bottle_size, product_types ( types ( id, name, category_id ) )")
          .in("id", productIds.slice(i, i + IDS_PER_REQUEST));
        if (error) throw error;
        for (const product of data || []) details.set(product.id, product);
      }

      // Equal search ranks can repeat a row across pages
      const uniqueMatches = [
        ...new Map(matches.map((row) => [row.inventory_id, row])).values(),
      ];
      rows = uniqueMatches.map((row: any) => ({
        id: row.inventory_id,
        product_id: row.product_id,
        standard_stock: row.standard_stock,
        selling_price: row.selling_price,
        open_bottles_stock: row.open_bottles_stock,
        closed_bottles_stock: row.closed_bottles_stock,
        total_stock: row.total_stock,
        products: {
          id: row.product_id,
          name: row.product_name,
          description: row.product_description,
          image_url: row.product_image_url,
          low_stock_threshold: row.product_low_stock_threshold,
          cost_price: row.product_cost_price,
          manufacturing_date: row.product_manufacturing_date,
          is_battery: row.product_is_battery,
          battery_state: row.product_battery_state,
          specification: row.product_specification,
          category_id: row.category_id,
          brand_id: row.brand_id,
          categories: { id: row.category_id, name: row.category_name },
          brands: row.brand_id
            ? { id: row.brand_id, name: row.brand_name }
            : null,
          bottle_size: details.get(row.product_id)?.bottle_size,
          product_types: details.get(row.product_id)?.product_types,
        },
      }));
      if (brandIsNone) rows = rows.filter((row) => !row.products.brand_id);
    } else {
      // FK hints are explicit so duplicate constraints can't cause PGRST201.
      const productColumns = `
        id, name, description, image_url, low_stock_threshold, cost_price,
        manufacturing_date, is_battery, battery_state, bottle_size,
        specification, category_id, brand_id,
        categories!${FK.productCategory} ( id, name ),
        brands!${FK.productBrand} ( id, name ),
        product_types ( types ( id, name, category_id ) )
      `;
      const ascending = filters.sortOrder !== "desc";

      const buildQuery = () => {
        let query = sb
          .from("inventory")
          .select(
            `${INVENTORY_COLUMNS}, products!${FK.inventoryProduct}!inner ( ${productColumns} )`,
            { count: "exact" },
          )
          .eq("location_id", actualLocationId);

        if (categoryFilterId) {
          query = query.eq("products.category_id", categoryFilterId);
        }
        if (brandFilterId) {
          query = query.eq("products.brand_id", brandFilterId);
        } else if (brandIsNone) {
          query = query.is("products.brand_id", null);
        }
        if (filters.minPrice != null) {
          query = query.gte("selling_price", filters.minPrice);
        }
        if (filters.maxPrice != null) {
          query = query.lte("selling_price", filters.maxPrice);
        }
        if (filters.showBatteries) {
          query = query.eq("products.is_battery", true);
          if (filters.batteryState) {
            query = query.eq("products.battery_state", filters.batteryState);
          }
        }

        // products(name) orders the inventory rows themselves; the
        // foreignTable option would only order inside each embedded product.
        if (filters.sortBy === "name") {
          query = query.order("products(name)", { ascending });
        } else if (filters.sortBy === "price") {
          query = query.order("selling_price", { ascending });
        }
        // Unique tiebreaker, otherwise pages can repeat or skip items
        return query.order("id", { ascending: true });
      };

      try {
        if (readEverything) {
          rows = await readAllRows((start, end) =>
            buildQuery().range(start, end),
          );
        } else {
          const result = await buildQuery().range(
            from,
            from + (limit as number) - 1,
          );
          if (result.error) throw result.error;
          rows = result.data || [];
          count = result.count || 0;
        }
      } catch (queryError: any) {
        if (queryError?.code === "PGRST103") {
          // Page past the end, e.g. after deleting the last page's only item.
          const first = await buildQuery().range(0, 0);
          if (first.error) throw first.error;
          return { data: [], count: first.count || 0 };
        }
        if (!isRecoverableEmbedError(queryError)) throw queryError;

        // Stale schema cache or ambiguous FKs: read the tables separately and
        // join, filter and sort here.
        console.warn(
          "[fetchInventoryItems] Embed query failed — falling back to separate queries.",
          queryError?.message,
        );
        readEverything = true;
        const inventoryRows = await readAllRows((start, end) =>
          sb
            .from("inventory")
            .select(INVENTORY_COLUMNS)
            .eq("location_id", actualLocationId)
            .order("id", { ascending: true })
            .range(start, end),
        );
        const products = await readAllRows((start, end) =>
          sb
            .from("products")
            .select(productColumns)
            .order("id", { ascending: true })
            .range(start, end),
        );
        const productsById = new Map(products.map((p) => [p.id, p]));
        rows = inventoryRows
          .map((inv) => ({ ...inv, products: productsById.get(inv.product_id) }))
          .filter(({ products: product, selling_price: price }) => {
            if (!product) return false;
            if (categoryFilterId && product.category_id !== categoryFilterId)
              return false;
            if (brandFilterId && product.brand_id !== brandFilterId) return false;
            if (brandIsNone && product.brand_id) return false;
            if (
              filters.minPrice != null &&
              (price == null || price < filters.minPrice)
            )
              return false;
            if (
              filters.maxPrice != null &&
              (price == null || price > filters.maxPrice)
            )
              return false;
            if (filters.showBatteries) {
              if (!product.is_battery) return false;
              if (
                filters.batteryState &&
                product.battery_state !== filters.batteryState
              )
                return false;
            }
            return true;
          });
      }
    }

    let items = await buildInventoryItems(sb, rows);
    if (!readEverything) return { data: items, count };

    if (stockFilter !== "all") {
      items = items.filter(({ stock, lowStockAlert }) => {
        if (stockFilter === "out-of-stock") return stock <= 0;
        if (stockFilter === "in-stock") return stock > 0;
        return stock > 0 && stock <= (lowStockAlert ?? DEFAULT_LOW_STOCK_ALERT);
      });
    }
    if (filters.sortBy) {
      const direction = filters.sortOrder === "desc" ? -1 : 1;
      items.sort(
        (a, b) =>
          direction *
          (filters.sortBy === "price"
            ? a.price - b.price
            : a.name.localeCompare(b.name)),
      );
    }
    return {
      data: limit === null ? items : items.slice(from, from + limit),
      count: items.length,
    };
  } catch (err) {
    console.error("fetchInventoryItems failed:", err);
    throw err;
  }
};

export const fetchItems = async (
  locationId: string = "",
  customSupabase?: any,
): Promise<Item[]> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await withSupabaseTimeout(resolveLocationId(locationId, sb), 5000, "resolveLocationId");

    // Guard to prevent PostgreSQL 22P02 error (invalid input syntax for type uuid)
    const isUUID = (str: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        str,
      );
    if (!isUUID(actualLocationId)) {
      console.warn(
        `[fetchItems] Invalid UUID provided for location_id: ${actualLocationId}. Bailing early.`,
      );
      return [];
    }

    const { data: inventoryData, error } = await withSupabaseTimeout(
      sb
      .from("inventory")
      .select(
        `
        id,
        product_id,
        standard_stock,
        selling_price,
        open_bottles_stock,
        closed_bottles_stock,
        total_stock,
        products!${FK.inventoryProduct}!inner (
          id,
          name,
          name,
          description,
          image_url,
          low_stock_threshold,
          cost_price,
          manufacturing_date,
          is_battery,
          battery_state,
          bottle_size,
          specification,
          category_id,
          brand_id,
          categories!${FK.productCategory} (
            id,
            name
          ),
          brands!${FK.productBrand} (
            id,
            name
          ),
          product_types (
            types (
              id,
              name,
              category_id
            )
          )
        )
      `,
      )
      .eq("location_id", actualLocationId) as Promise<any>,
      8000,
      "fetchItems inventory"
    );

    // If the embedded resource query failed due to a stale PostgREST schema
    // cache or ambiguous FK relationships (PGRST201), fall back to separate
    // queries
    const isSchemaCacheError = isRecoverableEmbedError(error);

    let resolvedInventoryData = inventoryData;
    let resolvedError = error;

    if (isSchemaCacheError) {
      console.warn(
        "[fetchItems] Embed query failed — falling back to separate queries.",
        (error as any)?.message,
      );
      // Fetch inventory rows without joins
      const { data: rawInventory, error: rawErr } = await withSupabaseTimeout(
        sb
          .from("inventory")
          .select("id, product_id, standard_stock, selling_price, open_bottles_stock, closed_bottles_stock, total_stock")
          .eq("location_id", actualLocationId) as Promise<any>,
        8000,
        "fetchItems inventory (fallback)"
      );

      if (rawErr || !rawInventory?.length) {
        resolvedError = rawErr;
        resolvedInventoryData = rawInventory;
      } else {
        // Fetch all products in one query
        const productIds = [...new Set(rawInventory.map((inv: any) => inv.product_id).filter(Boolean))];
        const { data: products } = await withSupabaseTimeout(
          sb.from("products").select(`
            id, name, description, image_url, low_stock_threshold, cost_price,
            manufacturing_date, is_battery, battery_state, specification, bottle_size,
            category_id, brand_id,
            categories!${FK.productCategory} ( id, name ),
            brands!${FK.productBrand} ( id, name ),
            product_types ( types ( id, name, category_id ) )
          `).in("id", productIds) as Promise<any>,
          8000,
          "fetchItems products (fallback)"
        );

        // Merge inventory rows with product data
        const productsMap = new Map<string, any>();
        (products || []).forEach((p: any) => productsMap.set(p.id, p));

        resolvedInventoryData = rawInventory.map((inv: any) => ({
          ...inv,
          products: productsMap.get(inv.product_id) || null,
        })).filter((inv: any) => inv.products); // Drop orphan inventory rows
        resolvedError = null;
      }
    }

    if (resolvedError) {
      console.error("Error fetching inventory:", {
        error: resolvedError,
        message: resolvedError.message,
        details: resolvedError.details,
        hint: resolvedError.hint,
        code: resolvedError.code,
        locationId,
        actualLocationId,
      });
      throw new Error(
        `Failed to fetch inventory for location "${locationId}" (resolved to "${actualLocationId}"): ${resolvedError.message || "Unknown error"}`,
      );
    }

    const rows: any[] = resolvedInventoryData || [];
    const built = await withSupabaseTimeout(
      buildInventoryItems(sb, rows),
      20000,
      "fetchItems details",
    );

    // Callers of this loader rely on "missing" values staying empty
    const items: Item[] = built.map((item, index) => {
      const product = rows[index].products;
      return {
        ...item,
        brand: product.brands?.name || "N/A",
        type: item.types?.[0]?.name ?? null,
        imageUrl: product.image_url,
        lowStockAlert: product.low_stock_threshold,
        costPrice: item.costPrice || undefined,
        batteryState: product.battery_state,
        bottleStates: item.isOil ? item.bottleStates : undefined,
        open_bottles_stock: item.bottleStates?.open,
        closed_bottles_stock: item.bottleStates?.closed,
      };
    });

    return items;
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error occurred";
    console.error("Error in fetchItems:", {
      error,
      message: errorMessage,
      locationId,
      stack: error instanceof Error ? error.stack : undefined,
    });
    // Re-throw the error so callers can handle it appropriately
    console.error("CRITICAL ERROR in fetchItems:", errorMessage, error);
    throw new Error(
      `Failed to fetch items for location "${locationId}": ${errorMessage}`,
    );
  }
};

// Fetch a single item
export const fetchItem = async (
  id: string,
  locationId: string = "",
  customSupabase?: any,
): Promise<Item | null> => {
  try {
    const items = await fetchItems(locationId, customSupabase);
    return items.find((item) => item.id === id) || null;
  } catch (error) {
    console.error("Error in fetchItem:", error);
    return null;
  }
};

// Create a new item
export const createItem = async (
  item: Omit<Item, "id" | "created_at" | "updated_at">,
  locationId: string = "",
  customSupabase?: any,
): Promise<Item | null> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await resolveLocationId(locationId, sb);

    // Guard to prevent PostgreSQL 22P02 error (invalid input syntax for type uuid)
    const isUUID = (str: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        str,
      );
    if (!isUUID(actualLocationId)) {
      console.warn(
        `[createItem] Invalid UUID provided for location_id: ${actualLocationId}. Bailing early.`,
      );
      return null;
    }

    // Validate required fields
    if (!item.category_id) {
      console.error("Error: category_id is required");
      return null;
    }

    // Check if this is a battery product by looking at type_id or type text
    let isBatteryProduct = item.isBattery ?? false;
    if (!isBatteryProduct && item.type_id) {
      // Check if type is "Battery" or "Batteries" by querying types table
      const { data: typeData } = await sb
        .from("types")
        .select("name")
        .eq("id", item.type_id)
        .single();

      if (typeData) {
        const typeName = typeData.name.toLowerCase().trim();
        isBatteryProduct = typeName === "battery" || typeName === "batteries";
      }
    } else if (!isBatteryProduct && item.type) {
      // Legacy check using type text
      const typeName = item.type.toLowerCase().trim();
      isBatteryProduct = typeName === "battery" || typeName === "batteries";
    }

    // Create product first
    const productInsert: any = {
      name: item.name,
      category_id: item.category_id,
      brand_id: item.brand_id,
      description: item.description,
      image_url: item.image_url,
      low_stock_threshold: item.lowStockAlert || 0,
      // cost_price is set below, once the batch that carries it exists
      manufacturing_date: item.manufacturingDate,
      is_battery: isBatteryProduct,
      battery_state: isBatteryProduct ? item.batteryState || "new" : null,
      specification: item.specification || null,
    };

    const { data: productData, error: productError } = await sb
      .from("products")
      .insert(productInsert)
      .select()
      .single();

    if (productError || !productData) {
      console.error("Error creating product:", {
        error: productError,
        message: productError?.message || "Unknown product error",
        details: productError?.details || "No details",
        hint: productError?.hint || "No hint",
        code: productError?.code || "No code",
        itemData: item,
      });
      return null;
    }

    // Create inventory entry
    const { data: inventoryData, error: inventoryError } = await sb
      .from("inventory")
      .insert({
        product_id: productData.id,
        location_id: actualLocationId,
        standard_stock: item.stock || 0,
        selling_price: item.price && item.price > 0 ? item.price : null,
        open_bottles_stock: item.bottleStates?.open || 0,
        closed_bottles_stock: item.bottleStates?.closed || 0,
      })
      .select()
      .single();

    if (inventoryError) {
      console.error("Error creating inventory:", {
        error: inventoryError,
        message: inventoryError?.message || "Unknown inventory error",
        details: inventoryError?.details || "No details",
        hint: inventoryError?.hint || "No hint",
        code: inventoryError?.code || "No code",
        inventoryData: {
          product_id: productData.id,
          location_id: actualLocationId,
          standard_stock: item.stock || 0,
          selling_price: item.price || null,
          open_bottles_stock: item.bottleStates?.open || 0,
          closed_bottles_stock: item.bottleStates?.closed || 0,
        },
      });

      // CRITICAL: Rollback product creation to prevent orphan products without inventory
      // This ensures atomicity: either both exist or neither
      const { error: deleteError } = await sb
        .from("products")
        .delete()
        .eq("id", productData.id);

      if (deleteError) {
        console.error(
          "CRITICAL: Failed to rollback product creation!",
          deleteError,
        );
      }

      return null;
    }

    // Stock and cost live in batches, so record them as an opening batch (with
    // no units if only a cost was entered). For oil the
    // batches hold sealed bottles only; open bottles are tracked separately.
    const openingUnits = item.isOil
      ? (item.bottleStates?.closed ?? 0)
      : item.stock || 0;
    const openingBatches: NewBatch[] =
      item.batches && item.batches.length > 0
        ? sortBatchesFifo(item.batches)
        : openingUnits > 0 || (item.costPrice ?? 0) > 0
          ? [
              {
                purchase_date: new Date().toISOString(),
                supplier_id: null,
                cost_price: item.costPrice ?? 0,
                initial_quantity: openingUnits,
                current_quantity: openingUnits,
              },
            ]
          : [];
    try {
      // One at a time: a trigger numbers each batch from the ones before it.
      for (const batch of openingBatches) {
        await insertBatch(sb, inventoryData.id, batch);
      }
      if (openingBatches.length > 0) await syncActiveBatch(sb, inventoryData.id);
      if ((item.costPrice ?? 0) > 0) {
        const { error: costError } = await sb
          .from("products")
          .update({ cost_price: item.costPrice })
          .eq("id", productData.id);
        if (costError) throw costError;
      }
    } catch (batchError) {
      console.error("Error creating batches, rolling back item:", batchError);
      await sb.from("inventory").delete().eq("id", inventoryData.id);
      await sb.from("products").delete().eq("id", productData.id);
      return null;
    }

    // Create volumes if it's an oil product
    if (item.isOil && item.volumes && item.volumes.length > 0) {
      const volumeInserts = item.volumes.map((vol) => ({
        product_id: productData.id,
        volume_description: vol.size,
        selling_price: vol.price,
      }));

      await sb.from("product_volumes").insert(volumeInserts);
    }

    if (item.isOil && inventoryData?.id) {
      const syncRes = await syncOpenBottleDetailsToOpenCount(sb, {
        inventoryId: inventoryData.id,
        productId: productData.id,
        openBottleCount: item.bottleStates?.open ?? 0,
      });
      if (!syncRes.ok) {
        console.error(
          "syncOpenBottleDetailsToOpenCount (createItem):",
          syncRes.error,
        );
      }
    }

    // Insert types into product_types junction table
    if (item.types && item.types.length > 0) {
      const typeInserts = item.types.map((type) => ({
        product_id: productData.id,
        type_id: type.id,
      }));

      const { error: typesError } = await sb
        .from("product_types")
        .insert(typeInserts);

      if (typesError) {
        console.error("Error inserting product types:", typesError);
        // Continue despite error, as product was created
      }
    } else if (item.type_id) {
      // Simple mode: single type_id
      const { error: typeError } = await sb.from("product_types").insert({
        product_id: productData.id,
        type_id: item.type_id,
      });

      if (typeError) console.error("Error inserting product type:", typeError);
    } else if (item.type) {
      // Back-compat: type name string -> resolve to types.id and insert
      const { data: resolvedType, error: resolvedTypeError } = await sb
        .from("types")
        .select("id, name")
        .ilike("name", item.type)
        .limit(1)
        .maybeSingle();

      if (resolvedTypeError) {
        console.error("Error resolving type by name:", resolvedTypeError);
      } else if (resolvedType?.id) {
        const { error: typeError } = await sb.from("product_types").insert({
          product_id: productData.id,
          type_id: resolvedType.id,
        });
        if (typeError)
          console.error("Error inserting resolved product type:", typeError);
      }
    }
    await revalidateProducts();
    return await fetchItem(productData.id, locationId, sb);
  } catch (error) {
    console.error("Error in createItem:", error);
    return null;
  }
};

// Update an existing item
export const updateItem = async (
  id: string,
  updates: Partial<Item>,
  locationId: string = "",
  customSupabase?: any,
): Promise<Item | null> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await resolveLocationId(locationId, sb);

    // Guard to prevent PostgreSQL 22P02 error (invalid input syntax for type uuid)
    const isUUID = (str: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        str,
      );
    if (!isUUID(actualLocationId)) {
      console.warn(
        `[updateItem] Invalid UUID provided for location_id: ${actualLocationId}. Bailing early.`,
      );
      return null;
    }

    // Update product
    const productUpdates: any = {};
    if (updates.name !== undefined) productUpdates.name = updates.name;
    if (updates.category_id !== undefined)
      productUpdates.category_id = updates.category_id;
    if (updates.brand_id !== undefined)
      productUpdates.brand_id = updates.brand_id;
    // Product types are stored in product_types; do not write products.product_type (column removed)
    if (updates.description !== undefined)
      productUpdates.description = updates.description;
    if (updates.image_url !== undefined)
      productUpdates.image_url = updates.image_url;
    if (updates.imageUrl !== undefined)
      productUpdates.image_url = updates.imageUrl;
    if (updates.lowStockAlert !== undefined)
      productUpdates.low_stock_threshold = updates.lowStockAlert;
    if (updates.manufacturingDate !== undefined)
      productUpdates.manufacturing_date = updates.manufacturingDate;
    if (updates.isBattery !== undefined)
      productUpdates.is_battery = updates.isBattery;
    if (updates.batteryState !== undefined)
      productUpdates.battery_state = updates.batteryState;
    if (updates.specification !== undefined)
      productUpdates.specification = updates.specification;
    // Note: is_oil column doesn't exist in database, so we skip this update

    if (Object.keys(productUpdates).length > 0) {
      const { error: productError } = await sb
        .from("products")
        .update(productUpdates)
        .eq("id", id);

      if (productError) {
        console.error("Error updating product:", {
          error: productError,
          message: productError.message || "Unknown database error",
          details: productError.details || "No additional details",
          hint: productError.hint || "No hint available",
          code: productError.code || "No error code",
        });
        return null;
      }
    }

    let invMetaForOpenBottleSync: {
      id: string;
      open_bottles_stock: number | null;
    } | null = null;
    if (updates.isOil && updates.bottleStates?.open !== undefined) {
      const { data: invRow } = await sb
        .from("inventory")
        .select("id, open_bottles_stock")
        .eq("product_id", id)
        .eq("location_id", actualLocationId)
        .maybeSingle();
      if (invRow?.id) {
        invMetaForOpenBottleSync = invRow;
      }
    }

    // Update inventory
    const inventoryUpdates: any = {};
    if (updates.stock !== undefined) {
      const stockNum =
        typeof updates.stock === "string"
          ? Number(updates.stock)
          : updates.stock;
      inventoryUpdates.standard_stock = isNaN(stockNum) ? 0 : stockNum;
    }
    if (updates.price !== undefined) {
      const priceNum =
        typeof updates.price === "string"
          ? Number(updates.price)
          : updates.price;
      inventoryUpdates.selling_price = !isNaN(priceNum) ? priceNum : null;
    }
    // Note: is_battery, battery_state columns don't exist in inventory table
    if (updates.bottleStates?.open !== undefined)
      inventoryUpdates.open_bottles_stock = updates.bottleStates.open;
    if (updates.bottleStates?.closed !== undefined)
      inventoryUpdates.closed_bottles_stock = updates.bottleStates.closed;

    // When an item has batches they are the stock record. The submitted numbers
    // may predate a sale made while the form was open, so recompute them.
    if (
      updates.stock !== undefined ||
      updates.bottleStates?.closed !== undefined
    ) {
      const { data: invRow, error: invReadError } = await sb
        .from("inventory")
        .select("id, open_bottles_stock")
        .eq("product_id", id)
        .eq("location_id", actualLocationId)
        .maybeSingle();
      const { data: batchRows, error: batchReadError } = invRow
        ? await sb
            .from("batches")
            .select("stock_remaining")
            .eq("inventory_id", invRow.id)
        : { data: [], error: null };
      if (invReadError || batchReadError) {
        console.error("Error reading batches:", invReadError || batchReadError);
        return null;
      }
      const itemBatches: { stock_remaining: number }[] = batchRows ?? [];
      if (itemBatches.length > 0) {
        const batchStock = itemBatches.reduce(
          (sum, b) => sum + (b.stock_remaining || 0),
          0,
        );
        if (updates.bottleStates) {
          const open =
            updates.bottleStates.open ?? invRow?.open_bottles_stock ?? 0;
          inventoryUpdates.closed_bottles_stock = batchStock;
          inventoryUpdates.standard_stock = batchStock + open;
        } else {
          inventoryUpdates.standard_stock = batchStock;
        }
      }
    }

    if (Object.keys(inventoryUpdates).length > 0) {
      const { error: inventoryError } = await sb
        .from("inventory")
        .update(inventoryUpdates)
        .eq("product_id", id)
        .eq("location_id", actualLocationId);

      if (inventoryError) {
        console.error("Error updating inventory:", {
          error: inventoryError,
          message: inventoryError.message || "Unknown database error",
          details: inventoryError.details || "No additional details",
          hint: inventoryError.hint || "No hint available",
          code: inventoryError.code || "No error code",
        });
        return null;
      }
    }

    // After the stock: saving a cost on an item without batches makes the
    // database create its opening batch from the stock on hand.
    if (updates.costPrice !== undefined) {
      const { error: costError } = await sb
        .from("products")
        .update({ cost_price: updates.costPrice > 0 ? updates.costPrice : null })
        .eq("id", id);
      if (costError) {
        console.error("Error updating cost price:", costError);
        return null;
      }
    }

    // Update volumes if provided (for oil/lubricant products)
    if (updates.volumes !== undefined && updates.isOil !== false) {
      // Get existing volumes
      const { data: existingVolumes } = await sb
        .from("product_volumes")
        .select("id, volume_description")
        .eq("product_id", id);

      // Map volume description to ARRAY of IDs to handle duplicates
      const existingVolumeMap = new Map<string, string[]>();
      (existingVolumes || []).forEach((v: any) => {
        const currentIds = existingVolumeMap.get(v.volume_description) || [];
        currentIds.push(v.id);
        existingVolumeMap.set(v.volume_description, currentIds);
      });

      const processedVolumeIds = new Set<string>();

      // Process each volume from updates
      for (const volume of updates.volumes || []) {
        if (!volume.size || volume.size.trim() === "") continue;

        const volumeDesc = volume.size;

        if (existingVolumeMap.has(volumeDesc)) {
          const ids = existingVolumeMap.get(volumeDesc) || [];

          if (ids.length > 0) {
            // Update the first ID
            const primaryId = ids[0];
            await sb
              .from("product_volumes")
              .update({
                selling_price: volume.price,
              })
              .eq("id", primaryId);

            processedVolumeIds.add(primaryId);

            // Delete duplicates (any IDs after the first one)
            if (ids.length > 1) {
              const duplicateIds = ids.slice(1);
              for (const dupId of duplicateIds) {
                await sb.from("product_volumes").delete().eq("id", dupId);
                processedVolumeIds.add(dupId); // Mark as processed so we don't try to delete again
              }
            }
          }
        } else {
          // Insert new volume
          await sb.from("product_volumes").insert({
            product_id: id,
            volume_description: volume.size,
            selling_price: volume.price,
          });
        }
      }

      // Delete volumes that are no longer in the list (and weren't caught as duplicates)
      for (const ids of existingVolumeMap.values()) {
        for (const volumeId of ids) {
          if (!processedVolumeIds.has(volumeId)) {
            await sb.from("product_volumes").delete().eq("id", volumeId);
          }
        }
      }
    }

    if (
      updates.isOil &&
      updates.bottleStates?.open !== undefined &&
      invMetaForOpenBottleSync?.id &&
      (invMetaForOpenBottleSync.open_bottles_stock ?? 0) !==
        (updates.bottleStates.open ?? 0)
    ) {
      const syncRes = await syncOpenBottleDetailsToOpenCount(sb, {
        inventoryId: invMetaForOpenBottleSync.id,
        productId: id,
        openBottleCount: updates.bottleStates.open ?? 0,
      });
      if (!syncRes.ok) {
        console.error(
          "syncOpenBottleDetailsToOpenCount failed:",
          syncRes.error,
        );
      }
    }

    // Update product types if provided
    if (updates.types !== undefined) {
      // 1. Delete existing relationships
      const { error: deleteError } = await sb
        .from("product_types")
        .delete()
        .eq("product_id", id);

      if (deleteError)
        console.error("Error deleting product_types:", deleteError);

      // 2. Insert new relationships
      if (updates.types.length > 0) {
        const typeInserts = updates.types.map((type) => ({
          product_id: id,
          type_id: type.id,
        }));

        const { error: insertError } = await sb
          .from("product_types")
          .insert(typeInserts);
        if (insertError)
          console.error("Error inserting product_types:", insertError);

        // No longer update type_id on products table because the column doesn't exist
      } else {
        // No longer update type_id on products table because the column doesn't exist
      }
    } else if (updates.type_id !== undefined) {
      // If updating via single type_id (legacy/simple mode)
      // Sync it to product_types table as well

      // 1. Delete existing relationships
      await sb.from("product_types").delete().eq("product_id", id);

      // 2. Insert new single relationship if not null
      if (updates.type_id) {
        await sb.from("product_types").insert({
          product_id: id,
          type_id: updates.type_id,
        });
      }
    }
    const updatedItem = await fetchItem(id, locationId, sb);
    await revalidateProducts();
    return updatedItem;
  } catch (error) {
    console.error("Error in updateItem:", {
      error,
      message: error instanceof Error ? error.message : "Unknown error",
      stack: error instanceof Error ? error.stack : "No stack trace",
      type: typeof error,
    });
    return null;
  }
};

// Delete an item
export const deleteItem = async (
  id: string,
  locationId: string = "",
  customSupabase?: any,
): Promise<boolean> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await resolveLocationId(locationId, sb);

    // Guard to prevent PostgreSQL 22P02 error (invalid input syntax for type uuid)
    const isUUID = (str: string) =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        str,
      );
    if (!isUUID(actualLocationId)) {
      console.warn(
        `[deleteItem] Invalid UUID provided for location_id: ${actualLocationId}. Bailing early.`,
      );
      return false;
    }

    // Delete inventory entry (this will cascade to related tables)
    const { error: inventoryError } = await sb
      .from("inventory")
      .delete()
      .eq("product_id", id)
      .eq("location_id", actualLocationId);

    if (inventoryError) {
      console.error("Error deleting inventory:", inventoryError);
      return false;
    }

    // Check if product exists in other locations
    const { data: otherInventory } = await sb
      .from("inventory")
      .select("id")
      .eq("product_id", id);

    // If no other inventory exists, delete the product
    if (!otherInventory || otherInventory.length === 0) {
      // First, delete any trade-in transactions that reference this product
      // This is necessary because the foreign key constraint is set to RESTRICT
      const { error: tradeInError } = await sb
        .from("trade_in_transactions")
        .delete()
        .eq("product_id", id);

      if (tradeInError) {
        console.error("Error deleting trade-in transactions:", tradeInError);
        // Continue anyway - product might not have trade-in records
      }

      const { error: productError } = await sb
        .from("products")
        .delete()
        .eq("id", id);

      if (productError) {
        console.error("Error deleting product:", productError);
        return false;
      }
    }

    await revalidateProducts();
    return true;
  } catch (error) {
    console.error("Error in deleteItem:", error);
    return false;
  }
};

// Fetch categories
export const fetchCategories = async (): Promise<Category[]> => {
  try {
    const { data, error } = await supabase
      .from("categories")
      .select("*")
      .order("name");

    if (error) {
      console.error("Error fetching categories:", error);
      return [];
    }

    return data || [];
  } catch (error) {
    console.error("Error in fetchCategories:", error);
    return [];
  }
};

// Fetch brands
export const fetchBrands = async (): Promise<Brand[]> => {
  try {
    const { data, error } = await withSupabaseTimeout(
      supabase
      .from("brands")
      .select("*")
      .order("name") as Promise<any>,
      6000,
      "fetchBrands"
    );

    if (error) {
      console.error("Error fetching brands:", error);
      return [];
    }

    // Map the data (image_url is now a direct column)
    const brands = (data || []).map((brand: any) => {
      return {
        id: brand.id,
        name: brand.name,
        image_url: brand.image_url || null,
      };
    });

    return brands;
  } catch (error) {
    console.error("Error in fetchBrands:", error);
    return [];
  }
};

// Fetch suppliers
export const fetchSuppliers = async (): Promise<Supplier[]> => {
  try {
    const { data, error } = await supabase
      .from("suppliers")
      .select("*")
      .order("name");

    if (error) {
      // Handle specific case where suppliers table doesn't exist
      if (error.code === "PGRST205" && error.message.includes("suppliers")) {
        console.warn(
          "Suppliers table not found. Please create the suppliers table in your Supabase dashboard.",
        );
        console.warn(
          "SQL to create table:",
          `
CREATE TABLE IF NOT EXISTS public.suppliers (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  name TEXT NOT NULL,
  contact TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);`,
        );
        return [];
      }

      console.error("Error fetching suppliers:", error);
      return [];
    }

    return (data || []).map((supplier) => ({
      id: supplier.id,
      name: supplier.name,
      contact: supplier.contact,
      email: supplier.email,
      phone: supplier.phone,
    }));
  } catch (error) {
    console.error("Error in fetchSuppliers:", error);
    return [];
  }
};

// Fetch shops (logical business units within locations)
export const fetchShops = async (): Promise<
  Array<{
    id: string;
    name: string;
    displayName: string | null;
    locationId: string;
    locationName: string;
    isActive: boolean;
    company_name: string | null;
    company_name_arabic: string | null;
    cr_number: string | null;
    address_line_1: string | null;
    address_line_2: string | null;
    address_line_3: string | null;
    contact_number: string | null;
    service_description_en: string | null;
    service_description_ar: string | null;
    thank_you_message: string | null;
    thank_you_message_ar: string | null;
    contact_number_arabic: string | null;
    address_line_arabic_1: string | null;
    address_line_arabic_2: string | null;
    brand_name: string | null;
    brand_address: string | null;
    brand_phones: string | null;
    brand_whatsapp: string | null;
    pos_id: string | null;
    shop_code: string | null;
    zip_code: string | null;
  }>
> => {
  try {
    const { data, error } = await withSupabaseTimeout(
      supabase
      .from("shops")
      .select(
        `
        id,
        name,
        display_name,
        location_id,
        is_active,
        company_name,
        company_name_arabic,
        cr_number,
        address_line_1,
        address_line_2,
        address_line_3,
        address_line_arabic_1,
        address_line_arabic_2,
        contact_number,
        contact_number_arabic,
        service_description_en,
        service_description_ar,
        service_description_ar,
        thank_you_message,
        thank_you_message_ar,
        brand_name,
        brand_address,
        brand_phones,
        brand_whatsapp,
        pos_id,
        shop_code,
        zip_code,
        locations!${FK.shopLocation}!inner (
          id,
          name
        )
      `,
      )
      .eq("is_active", true)
      .order("name") as unknown as Promise<any>,
      8000,
      "fetchShops"
    );

    // Ambiguous FKs (PGRST201) or stale schema cache: retry without the
    // embed and join locations client-side so branches always load.
    let shopRows: any[] = data || [];
    if (error && isRecoverableEmbedError(error)) {
      console.warn(
        "[fetchShops] Embed query failed — falling back to split queries.",
        (error as any)?.message,
      );
      const { data: rawShops, error: rawErr } = await withSupabaseTimeout(
        supabase
          .from("shops")
          .select(SHOP_PUBLIC_COLUMNS)
          .eq("is_active", true)
          .order("name") as unknown as Promise<any>,
        8000,
        "fetchShops (fallback)",
      );
      if (rawErr) {
        console.error("Error fetching shops:", JSON.stringify(rawErr, null, 2));
        return [];
      }
      const locationIds = [
        ...new Set(
          (rawShops || []).map((s: any) => s.location_id).filter(Boolean),
        ),
      ];
      let locationsById = new Map<string, string>();
      if (locationIds.length > 0) {
        const { data: locRows } = await withSupabaseTimeout(
          supabase
            .from("locations")
            .select("id, name")
            .in("id", locationIds) as unknown as Promise<any>,
          8000,
          "fetchShops locations (fallback)",
        );
        locationsById = new Map(
          (locRows || []).map((l: any) => [l.id, l.name]),
        );
      }
      shopRows = (rawShops || []).map((s: any) => ({
        ...s,
        locations: s.location_id
          ? { id: s.location_id, name: locationsById.get(s.location_id) || "" }
          : null,
      }));
    } else if (error) {
      console.error("Error fetching shops:", JSON.stringify(error, null, 2));
      return [];
    }

    const shops = (shopRows || []).map((shop: any) => ({
      id: shop.id,
      name: shop.name,
      displayName: shop.display_name || shop.name,
      locationId: shop.location_id,
      locationName: Array.isArray(shop.locations)
        ? shop.locations[0]?.name || ""
        : shop.locations?.name || "",
      isActive: shop.is_active,
      company_name: shop.company_name,
      company_name_arabic: shop.company_name_arabic,
      cr_number: shop.cr_number,
      address_line_1: shop.address_line_1,
      address_line_2: shop.address_line_2,
      address_line_3: shop.address_line_3,
      address_line_arabic_1: shop.address_line_arabic_1,
      address_line_arabic_2: shop.address_line_arabic_2,
      contact_number: shop.contact_number,
      contact_number_arabic: shop.contact_number_arabic,
      service_description_en: shop.service_description_en,
      service_description_ar: shop.service_description_ar,
      thank_you_message: shop.thank_you_message,
      thank_you_message_ar: shop.thank_you_message_ar,
      brand_name: shop.brand_name,
      brand_address: shop.brand_address,
      brand_phones: shop.brand_phones,
      brand_whatsapp: shop.brand_whatsapp,
      pos_id: shop.pos_id,
      // Required for per-shop receipt numbers ([PREFIX][SHOP_CODE][NNN][MMYY]).
      // Previously omitted, so every shop generated "01" numbers and Saniya2
      // collided with Saniya1's sequence (unique violation → sale rejected).
      shop_code: (shop.shop_code as string | null) ?? null,
      zip_code: (shop.zip_code as string | null) ?? null,
    }));

    return shops;
  } catch (error) {
    console.error("Error in fetchShops:", error);
    return [];
  }
};

// Fetch branches (kept for backward compatibility, but now uses shops)
export const fetchBranches = async (): Promise<Branch[]> => {
  try {
    // Use shops instead of locations for better semantics
    const shops = await fetchShops();

    // Transform shops to Branch format for backward compatibility
    const branches: Branch[] = shops.map((shop) => ({
      id: shop.id,
      name: shop.displayName || shop.name,
      address: shop.locationName || "",
      created_at: "", // Not available in shops table
      updated_at: "", // Not available in shops table
      company_name: shop.company_name || undefined,
      company_name_arabic: shop.company_name_arabic || undefined,
      cr_number: shop.cr_number || undefined,
      address_line_1: shop.address_line_1 || undefined,
      address_line_2: shop.address_line_2 || undefined,
      address_line_3: shop.address_line_3 || undefined,
      address_line_arabic_1: shop.address_line_arabic_1 || undefined,
      address_line_arabic_2: shop.address_line_arabic_2 || undefined,
      contact_number: shop.contact_number || undefined,
      contact_number_arabic: shop.contact_number_arabic || undefined,
      service_description_en: shop.service_description_en || undefined,
      service_description_ar: shop.service_description_ar || undefined,
      thank_you_message: shop.thank_you_message || undefined,
      thank_you_message_ar: shop.thank_you_message_ar || undefined,
      brand_name: shop.brand_name || undefined,
      brand_address: shop.brand_address || undefined,
      brand_phones: shop.brand_phones || undefined,
      brand_whatsapp: shop.brand_whatsapp || undefined,
      pos_id: shop.pos_id || undefined,
    }));

    // Prioritize Saniya1 as the main branch (first in the list)
    const saniya1Index = branches.findIndex((branch) =>
      branch.name.toLowerCase().includes("saniya1"),
    );

    if (saniya1Index > 0) {
      const saniya1Branch = branches.splice(saniya1Index, 1)[0];
      branches.unshift(saniya1Branch);
    }

    return branches;
  } catch (error) {
    console.error("Error in fetchBranches:", error);
    return [];
  }
};

// Category management functions
export const addCategoryService = async (
  category: Omit<Category, "id">,
): Promise<Category> => {
  try {
    const { data, error } = await supabase
      .from("categories")
      .insert({ name: category.name })
      .select()
      .single();

    if (error) {
      console.error("Error adding category:", error);
      throw new Error("Failed to add category");
    }

    return data;
  } catch (error) {
    console.error("Error in addCategoryService:", error);
    throw error;
  }
};

export const updateCategoryService = async (
  id: string,
  updates: Partial<Category>,
): Promise<Category> => {
  try {
    const { data, error } = await supabase
      .from("categories")
      .update(updates)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Error updating category:", error);
      throw new Error("Failed to update category");
    }

    return data;
  } catch (error) {
    console.error("Error in updateCategoryService:", error);
    throw error;
  }
};

export const deleteCategoryService = async (id: string): Promise<boolean> => {
  try {
    const { error } = await supabase.from("categories").delete().eq("id", id);

    if (error) {
      console.error("Error deleting category:", error);
      throw new Error("Failed to delete category");
    }

    return true;
  } catch (error) {
    console.error("Error in deleteCategoryService:", error);
    throw error;
  }
};

// Brand management functions
export const addBrandService = async (
  brand: Omit<Brand, "id">,
): Promise<Brand> => {
  try {
    const { data, error } = await supabase
      .from("brands")
      .insert({
        name: brand.name,
        image_url: brand.image_url || null,
      })
      .select()
      .single();

    if (error) {
      console.error("Error adding brand:", JSON.stringify(error, null, 2));
      throw new Error(
        `Failed to add brand: ${error.message || JSON.stringify(error)}`,
      );
    }

    await revalidateProducts();
    return data;
  } catch (error) {
    console.error("Error in addBrandService:", error);
    throw error;
  }
};

export const updateBrandService = async (
  id: string,
  updates: Partial<Brand>,
): Promise<Brand> => {
  try {
    // Prepare updates for direct image_url column
    const dbUpdates: any = {};

    if (updates.name !== undefined) {
      dbUpdates.name = updates.name;
    }

    if (updates.image_url !== undefined) {
      // Update the image_url column directly
      dbUpdates.image_url = updates.image_url || null;
    }

    const { data, error } = await supabase
      .from("brands")
      .update(dbUpdates)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Error updating brand:", JSON.stringify(error, null, 2));
      throw new Error(
        `Failed to update brand: ${error.message || JSON.stringify(error)}`,
      );
    }

    await revalidateProducts();
    return data;
  } catch (error) {
    console.error("Error in updateBrandService:", error);
    throw error;
  }
};

export const deleteBrandService = async (id: string): Promise<boolean> => {
  try {
    const { error } = await supabase.from("brands").delete().eq("id", id);

    if (error) {
      console.error("Error deleting brand:", error);
      throw new Error("Failed to delete brand");
    }

    await revalidateProducts();
    return true;
  } catch (error) {
    console.error("Error in deleteBrandService:", error);
    throw error;
  }
};

export const updateShop = async (
  id: string,
  updates: Partial<{
    name: string;
    display_name: string;
    is_active: boolean;
    company_name: string;
    company_name_arabic: string;
    cr_number: string;
    address_line_1: string;
    address_line_2: string;
    address_line_3: string;
    address_line_arabic_1: string;
    address_line_arabic_2: string;
    contact_number: string;
    contact_number_arabic: string;
    service_description_en: string;
    service_description_ar: string;
    thank_you_message: string;
    thank_you_message_ar: string;
    brand_name: string;
    brand_address: string;
    brand_whatsapp: string;
    pos_id: string;
  }>,
): Promise<any> => {
  try {
    const { data, error } = await supabase
      .from("shops")
      .update(updates)
      .eq("id", id)
      .select(SHOP_PUBLIC_COLUMNS)
      .single();

    if (error) {
      console.error("Error updating shop:", error);
      throw new Error("Failed to update shop");
    }

    return data;
  } catch (error) {
    console.error("Error in updateShop:", error);
    throw error;
  }
};

// Supplier management functions
export const addSupplierService = async (
  supplier: Omit<Supplier, "id">,
): Promise<Supplier> => {
  try {
    const { data, error } = await supabase
      .from("suppliers")
      .insert({
        name: supplier.name,
        contact: supplier.contact,
        email: supplier.email,
        phone: supplier.phone,
      })
      .select()
      .single();

    if (error) {
      console.error("Error adding supplier:", error);
      throw new Error("Failed to add supplier");
    }

    return {
      id: data.id,
      name: data.name,
      contact: data.contact,
      email: data.email,
      phone: data.phone,
    };
  } catch (error) {
    console.error("Error in addSupplierService:", error);
    throw error;
  }
};

export const updateSupplierService = async (
  id: string,
  updates: Partial<Supplier>,
): Promise<Supplier> => {
  try {
    const { data, error } = await supabase
      .from("suppliers")
      .update({
        name: updates.name,
        contact: updates.contact,
        email: updates.email,
        phone: updates.phone,
      })
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Error updating supplier:", error);
      throw new Error("Failed to update supplier");
    }

    return {
      id: data.id,
      name: data.name,
      contact: data.contact,
      email: data.email,
      phone: data.phone,
    };
  } catch (error) {
    console.error("Error in updateSupplierService:", error);
    throw error;
  }
};

export const deleteSupplierService = async (id: string): Promise<Supplier> => {
  try {
    const { data, error } = await supabase
      .from("suppliers")
      .delete()
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Error deleting supplier:", error);
      throw new Error("Failed to delete supplier");
    }

    return {
      id: data.id,
      name: data.name,
      contact: data.contact,
      email: data.email,
      phone: data.phone,
    };
  } catch (error) {
    console.error("Error in deleteSupplierService:", error);
    throw error;
  }
};

// Legacy function aliases for backward compatibility
export const deleteItemService = async (
  id: string,
  branchId: string,
): Promise<void> => {
  await deleteItem(id, branchId);
};

export const addCategory = async (name: string): Promise<Category | null> => {
  try {
    return await addCategoryService({ name });
  } catch {
    return null;
  }
};

export const updateCategory = async (
  id: string,
  updates: Partial<Category>,
): Promise<Category | null> => {
  try {
    return await updateCategoryService(id, updates);
  } catch {
    return null;
  }
};

export const deleteCategory = async (id: string): Promise<boolean> => {
  try {
    await deleteCategoryService(id);
    return true;
  } catch {
    return false;
  }
};

export const addBrand = async (name: string): Promise<Brand | null> => {
  try {
    return await addBrandService({ name });
  } catch {
    return null;
  }
};

export const updateBrand = async (
  id: string,
  updates: Partial<Brand>,
): Promise<Brand | null> => {
  try {
    return await updateBrandService(id, updates);
  } catch {
    return null;
  }
};

export const deleteBrand = async (id: string): Promise<boolean> => {
  try {
    await deleteBrandService(id);
    return true;
  } catch {
    return false;
  }
};

// Batch management functions
type NewBatch = Pick<
  Batch,
  | "purchase_date"
  | "supplier_id"
  | "cost_price"
  | "initial_quantity"
  | "current_quantity"
>;

const insertBatch = async (
  sb: any,
  inventoryId: string,
  batch: NewBatch,
): Promise<any> => {
  const { data, error } = await sb
    .from("batches")
    .insert({
      inventory_id: inventoryId,
      supplier: batch.supplier_id, // Map supplier_id to supplier column
      purchase_date: batch.purchase_date || new Date().toISOString(),
      cost_price: Number(batch.cost_price) || 0, // NOT NULL column
      quantity_received: Number(batch.initial_quantity) || 0,
      stock_remaining: Number(batch.current_quantity) || 0,
      // batch_number is assigned by the tr_set_batch_number trigger
    })
    .select()
    .single();
  if (error) throw error;
  return data;
};

// Flag exactly the batch the next sale draws from. Checkout and stock reports
// read is_active_batch to pick an item's cost.
const syncActiveBatch = async (sb: any, inventoryId: string): Promise<void> => {
  const { data, error } = await sb
    .from("batches")
    .select("*")
    .eq("inventory_id", inventoryId);
  if (error) {
    console.error("Error reading batches to set the active one:", error);
    return;
  }
  const rows: any[] = data || [];
  const current = getCurrentBatch(
    rows.map((row) => mapBatchRow(row, inventoryId)),
  );
  for (const row of rows) {
    const active = row.id === current?.id && row.stock_remaining > 0;
    if (Boolean(row.is_active_batch) === active) continue;
    const { error: updateError } = await sb
      .from("batches")
      .update({ is_active_batch: active })
      .eq("id", row.id);
    if (updateError) console.error("Error setting active batch:", updateError);
  }
};

export const addBatch = async (
  batch: Omit<Batch, "id" | "created_at" | "updated_at">,
  locationId: string = "",
  customSupabase?: any,
): Promise<Batch | null> => {
  const sb = customSupabase || supabase;
  try {
    const actualLocationId = await resolveLocationId(locationId, sb);
    if (!isUuid(actualLocationId) || !isUuid(batch.item_id)) {
      console.warn(
        `[addBatch] Invalid item or location id: ${batch.item_id}, ${actualLocationId}.`,
      );
      return null;
    }

    const { data: inventoryData, error: inventoryError } = await sb
      .from("inventory")
      .select("id")
      .eq("product_id", batch.item_id)
      .eq("location_id", actualLocationId)
      .single();

    if (inventoryError || !inventoryData) {
      console.error("Error resolving inventory ID:", inventoryError);
      throw new Error("Inventory item not found for this product and location");
    }

    const row = await insertBatch(sb, inventoryData.id, batch);
    await syncActiveBatch(sb, inventoryData.id);
    return mapBatchRow(row, batch.item_id);
  } catch (error) {
    console.error("Error in addBatch:", error);
    return null;
  }
};

export const updateBatch = async (
  id: string,
  updates: Partial<Batch>,
): Promise<Batch | null> => {
  try {
    const batchUpdates: any = {};
    if (updates.purchase_date !== undefined)
      batchUpdates.purchase_date = updates.purchase_date;
    if (updates.supplier_id !== undefined)
      batchUpdates.supplier = updates.supplier_id; // Map to supplier column
    if (updates.cost_price !== undefined)
      batchUpdates.cost_price = Number(updates.cost_price) || 0;
    if (updates.initial_quantity !== undefined)
      batchUpdates.quantity_received = Number(updates.initial_quantity) || 0;
    if (updates.current_quantity !== undefined)
      batchUpdates.stock_remaining = Number(updates.current_quantity) || 0;

    const { data, error } = await supabase
      .from("batches")
      .update(batchUpdates)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      console.error("Error updating batch:", error);
      return null;
    }

    await syncActiveBatch(supabase, data.inventory_id);
    return mapBatchRow(data, "");
  } catch (error) {
    console.error("Error in updateBatch:", error);
    return null;
  }
};

export const deleteBatch = async (id: string): Promise<boolean> => {
  try {
    const { data, error } = await supabase
      .from("batches")
      .delete()
      .eq("id", id)
      .select("inventory_id");

    if (error) {
      console.error("Error deleting batch:", error);
      return false;
    }
    // No row back means nothing was deleted (unknown id or no permission)
    if (!data || data.length === 0) return false;

    await syncActiveBatch(supabase, data[0].inventory_id);
    return true;
  } catch (error) {
    console.error("Error in deleteBatch:", error);
    return false;
  }
};

// Cleanup old exhausted batches (keep last N)
export const cleanupOldBatches = async (
  keepCount: number = 5,
): Promise<number> => {
  try {
    const { data, error } = await supabase.rpc("cleanup_old_batches", {
      p_keep_count: keepCount,
    });

    if (error) {
      console.error("Error cleaning up old batches:", error);
      return 0;
    }

    return data || 0;
  } catch (error) {
    console.error("Error in cleanupOldBatches:", error);
    return 0;
  }
};

// Fetch all batches for a specific inventory item
export const fetchBatchesForInventory = async (
  inventoryId: string,
): Promise<Batch[]> => {
  try {
    const { data, error } = await supabase
      .from("batches")
      .select("*")
      .eq("inventory_id", inventoryId)
      .order("batch_number", { ascending: true });

    if (error) {
      console.error("Error fetching batches:", error);
      return [];
    }

    return (data || []).map((batch: any) => ({
      id: batch.id,
      item_id: batch.inventory_id,
      batch_number: batch.batch_number,
      purchase_date: batch.purchase_date,
      expiration_date: null, // Column does not exist
      supplier_id: batch.supplier, // Map supplier column to supplier_id
      cost_price: batch.cost_price ? parseFloat(batch.cost_price) : null,
      initial_quantity: batch.quantity_received,
      current_quantity: batch.stock_remaining,
      is_active_batch: batch.is_active_batch, // Map
      created_at: batch.created_at,
      updated_at: batch.updated_at,
    }));
  } catch (error) {
    console.error("Error in fetchBatchesForInventory:", error);
    return [];
  }
};
