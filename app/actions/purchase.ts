"use server";

import { db } from "@/lib/db/client";
import { inventory, batches, products, categories } from "@/lib/db/schema";
import { eq, and, desc, gt } from "drizzle-orm";
import { revalidatePath, revalidateTag } from "next/cache";
import { CACHE_TAGS } from "@/lib/db/cache-tags";

export async function submitPurchaseOrder(
  locationId: string,
  supplier: string,
  items: { productId: string; quantity: number; costPrice: number }[],
) {
  try {
    await db.transaction(async (tx) => {
      for (const item of items) {
        // 1. Get the product and category
        const productRecords = await tx
          .select({
            id: products.id,
            categoryId: products.categoryId,
            costPrice: products.costPrice,
            categoryName: categories.name,
          })
          .from(products)
          .leftJoin(categories, eq(products.categoryId, categories.id))
          .where(eq(products.id, item.productId))
          .limit(1);

        const productRow = productRecords[0];
        if (!productRow) {
          throw new Error(`Product not found: ${item.productId}`);
        }

        const isLubricant = productRow.categoryName
          ?.toLowerCase()
          .includes("lubricant");

        // 2. Find or create inventory record
        const invRecords = await tx
          .select()
          .from(inventory)
          .where(
            and(
              eq(inventory.productId, item.productId),
              eq(inventory.locationId, locationId),
            ),
          )
          .limit(1);

        let inv = invRecords[0];

        if (!inv) {
          const [newInv] = await tx
            .insert(inventory)
            .values({
              productId: item.productId,
              locationId: locationId,
              standardStock: isLubricant ? 0 : item.quantity,
              closedBottlesStock: isLubricant ? item.quantity : 0,
              openBottlesStock: 0,
            })
            .returning();
          inv = newInv;
        } else {
          // Update existing inventory
          await tx
            .update(inventory)
            .set({
              standardStock: isLubricant
                ? inv.standardStock
                : (inv.standardStock || 0) + item.quantity,
              closedBottlesStock: isLubricant
                ? (inv.closedBottlesStock || 0) + item.quantity
                : inv.closedBottlesStock,
            })
            .where(eq(inventory.id, inv.id));
        }

        const isNewInventory = !invRecords[0];

        // 3. Increment batch number
        const lastBatchRecords = await tx
          .select({ batchNumber: batches.batchNumber })
          .from(batches)
          .where(eq(batches.inventoryId, inv.id))
          .orderBy(desc(batches.batchNumber))
          .limit(1);

        let nextBatchNumber =
          lastBatchRecords.length > 0
            ? (lastBatchRecords[0].batchNumber || 0) + 1
            : 1;

        // Inserting a batch makes the database recompute stock from batches
        // alone. Stock held from before batches existed needs its own batch,
        // or it would vanish on the first delivery.
        const unbatchedStock = isNewInventory
          ? 0
          : (isLubricant ? inv.closedBottlesStock : inv.standardStock) || 0;
        if (lastBatchRecords.length === 0 && unbatchedStock > 0) {
          await tx.insert(batches).values({
            inventoryId: inv.id,
            costPrice: productRow.costPrice ?? item.costPrice.toString(),
            quantityReceived: unbatchedStock,
            stockRemaining: unbatchedStock,
            // Just before the delivery, so it sells first
            purchaseDate: new Date(Date.now() - 1000),
            isActiveBatch: true,
            batchNumber: nextBatchNumber++,
          });
        }

        const [olderStock] = await tx
          .select({ id: batches.id })
          .from(batches)
          .where(
            and(eq(batches.inventoryId, inv.id), gt(batches.stockRemaining, 0)),
          )
          .limit(1);

        // 4. Create batch record
        await tx.insert(batches).values({
          inventoryId: inv.id,
          costPrice: item.costPrice.toString(),
          quantityReceived: item.quantity,
          stockRemaining: item.quantity,
          supplier: supplier,
          // The oldest batch with stock is the active one
          isActiveBatch: !olderStock,
          batchNumber: nextBatchNumber,
        });
      }
    });

    revalidatePath("/inventory", "layout");
    revalidatePath("/inventory/main-inventory");
    revalidatePath("/inventory/branch-inventory");
    revalidatePath("/purchase-orders", "layout");
    revalidateTag(CACHE_TAGS.inventory(locationId));
    revalidateTag(CACHE_TAGS.ALL_PRODUCTS);

    return { success: true };
  } catch (error: any) {
    console.error("Error submitting purchase order:", error);
    return { success: false, error: error.message };
  }
}
