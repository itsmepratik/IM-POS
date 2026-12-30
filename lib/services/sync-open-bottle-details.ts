import {
  determineBottleSize,
  type VolumeInfo,
} from "@/lib/utils/lubricant-stock-calc";

/**
 * Reads product_volumes and returns the largest bottle size in liters
 * (same rule as POS lubricant stock helpers).
 */
export async function fetchMaxBottleLitersForProduct(
  sb: { from: (t: string) => any },
  productId: string,
): Promise<number> {
  const { data: volRows, error } = await sb
    .from("product_volumes")
    .select("volume_description")
    .eq("product_id", productId);

  if (error) {
    console.error("fetchMaxBottleLitersForProduct:", error);
    return 4.0;
  }

  const volumeInfos: VolumeInfo[] = (volRows || []).map((v: any) => ({
    size: v.volume_description,
    price: 0,
  }));

  return determineBottleSize(volumeInfos, 4.0);
}

/**
 * Makes `open_bottle_details` match `openBottleCount` for one inventory row
 * while keeping the measured volume of bottles that are already open:
 * - Extra bottles are added full, sized by the largest volume SKU (e.g. 4L).
 * - When there are too many, the emptiest bottles are removed first.
 */
export async function syncOpenBottleDetailsToOpenCount(
  sb: { from: (t: string) => any },
  params: {
    inventoryId: string;
    productId: string;
    openBottleCount: number;
  },
): Promise<{ ok: boolean; error?: string }> {
  const count = Math.max(0, Math.floor(Number(params.openBottleCount) || 0));

  const { data, error: readErr } = await sb
    .from("open_bottle_details")
    .select("id, current_volume")
    .eq("inventory_id", params.inventoryId)
    .eq("is_empty", false);

  if (readErr) {
    console.error("syncOpenBottleDetailsToOpenCount: read failed", readErr);
    return { ok: false, error: readErr.message };
  }

  const existing: { id: string; current_volume: string | number }[] = [
    ...(data || []),
  ].sort((a, b) => Number(a.current_volume) - Number(b.current_volume));

  if (existing.length > count) {
    const { error: delErr } = await sb
      .from("open_bottle_details")
      .delete()
      .in(
        "id",
        existing.slice(0, existing.length - count).map((row) => row.id),
      );
    if (delErr) {
      console.error("syncOpenBottleDetailsToOpenCount: delete failed", delErr);
      return { ok: false, error: delErr.message };
    }
  } else if (existing.length < count) {
    const liters = String(
      await fetchMaxBottleLitersForProduct(sb, params.productId),
    );
    const now = new Date().toISOString();
    const { error: insErr } = await sb.from("open_bottle_details").insert(
      Array.from({ length: count - existing.length }, () => ({
        inventory_id: params.inventoryId,
        initial_volume: liters,
        current_volume: liters,
        is_empty: false,
        opened_at: now,
      })),
    );
    if (insErr) {
      console.error("syncOpenBottleDetailsToOpenCount: insert failed", insErr);
      return { ok: false, error: insErr.message };
    }
  }

  return { ok: true };
}
