/**
 * Pure helpers for reasoning about stock batches.
 *
 * Checkout consumes batches oldest purchase date first (ties broken by id), so
 * that ordering — not the stored `is_active_batch` flag, which can lag behind —
 * decides which batch is current.
 */

export interface BatchLike {
  id: string;
  purchase_date: string | null;
  cost_price: number | null;
  current_quantity: number | null;
}

/** Oldest first, in the same order checkout consumes batches. */
export function sortBatchesFifo<T extends BatchLike>(
  batches: readonly T[] | null | undefined,
): T[] {
  // Postgres sorts NULL dates last in ascending order.
  const time = (b: T) =>
    b.purchase_date ? new Date(b.purchase_date).getTime() : Infinity;
  return [...(batches ?? [])].sort((a, b) => {
    const ta = time(a);
    const tb = time(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * The batch the next sale will draw from. When everything is sold out this is
 * the most recent batch, so its cost can still be shown.
 */
export function getCurrentBatch<T extends BatchLike>(
  batches: readonly T[] | null | undefined,
): T | undefined {
  const sorted = sortBatchesFifo(batches);
  return (
    sorted.find((b) => (b.current_quantity ?? 0) > 0) ??
    sorted[sorted.length - 1]
  );
}

/** Units left across all batches. */
export function getBatchStock(
  batches: readonly BatchLike[] | null | undefined,
): number {
  return (batches ?? []).reduce((sum, b) => sum + (b.current_quantity ?? 0), 0);
}

/** Cost of the current batch, else the product's own cost, else 0 (unknown). */
export function getUnitCost(item: {
  batches?: readonly BatchLike[] | null;
  costPrice?: number | null;
}): number {
  const batchCost = Number(getCurrentBatch(item.batches)?.cost_price ?? 0);
  if (batchCost > 0) return batchCost;
  const productCost = Number(item.costPrice ?? 0);
  return productCost > 0 ? productCost : 0;
}

/** Cost averaged over the units still in stock; batches without a cost are ignored. */
export function getAverageBatchCost(
  batches: readonly BatchLike[] | null | undefined,
): number {
  let cost = 0;
  let units = 0;
  for (const b of batches ?? []) {
    const quantity = b.current_quantity ?? 0;
    if (quantity > 0 && (b.cost_price ?? 0) > 0) {
      cost += (b.cost_price as number) * quantity;
      units += quantity;
    }
  }
  return units > 0 ? cost / units : 0;
}
