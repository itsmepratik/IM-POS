import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db/client";
import {
  transactions,
  locations,
  inventory,
  batches,
  products,
  categories,
  shops,
} from "@/lib/db/schema";
import { eq, and, asc, inArray } from "drizzle-orm";
import { generateReferenceNumber } from "@/lib/utils/reference-numbers";

// Input validation schema
const StockTransferSchema = z.object({
  transferId: z.string().min(1, "Transfer ID is required"),
  sourceLocationId: z.string().min(1, "Valid source location ID is required"),
  destinationLocationId: z
    .string()
    .min(1, "Valid destination location ID is required"),
  cashierId: z.string().min(1, "Cashier ID is required"),
  items: z.array(
    z.object({
      id: z.union([z.number(), z.string()]), // Accept both numeric and UUID string
      originalId: z.string().optional(), // UUID for database operations
      name: z.string(),
      price: z.number(),
      quantity: z.number(),
      details: z.string().optional(),
    }),
  ),
  totalAmount: z.number(),
  targetDate: z.string().optional(),
  notes: z.string().optional(), // Notes from frontend (preferred)
});

/**
 * API endpoint to create a stock transfer transaction
 * Creates a STOCK_TRANSFER type transaction record
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    // Validate input
    const validatedInput = StockTransferSchema.parse(body);
    const {
      transferId,
      sourceLocationId,
      destinationLocationId,
      cashierId,
      items,
      totalAmount,
      targetDate,
      notes: frontendNotes,
    } = validatedInput;

    // Validate cashier/staff ID and convert to UUID
    const { getStaffUuidById } = await import("@/lib/utils/staff-validation");
    const staffUuid = await getStaffUuidById(cashierId);

    if (!staffUuid) {
      return NextResponse.json(
        {
          ok: false,
          error: "Invalid cashier ID",
          message: `No active staff member found with ID: ${cashierId}`,
        },
        { status: 400 },
      );
    }

    // Helper function to get or map location ID
    const getValidLocationId = async (
      locationId: string,
      locationName: string,
    ): Promise<string> => {
      // If it looks like a UUID, use it directly
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (uuidRegex.test(locationId)) {
        return locationId;
      }

      // Otherwise, try to find the location by name in the database
      const [location] = await db
        .select({ id: locations.id })
        .from(locations)
        .where(eq(locations.name, locationName))
        .limit(1);

      if (location) {
        return location.id;
      }

      // Try alternative names for common locations
      const alternativeNames: Record<string, string[]> = {
        "Abu Dhurus": ["Abu Dhabi Branch", "Abu Dhabi"],
        Hafith: ["Hafeet Branch", "Hafeet", "Hafit"],
        Sanaiya: ["Sanaiya (Main)", "Main Branch"],
      };

      if (alternativeNames[locationName]) {
        for (const altName of alternativeNames[locationName]) {
          const [altLocation] = await db
            .select({ id: locations.id })
            .from(locations)
            .where(eq(locations.name, altName))
            .limit(1);

          if (altLocation) {
            return altLocation.id;
          }
        }
      }

      // If no location found, get the first available location as fallback
      console.warn(
        `⚠️ Location "${locationName}" not found, using first available location as fallback`,
      );
      const [firstLocation] = await db
        .select({ id: locations.id })
        .from(locations)
        .limit(1);

      if (!firstLocation) {
        throw new Error("No locations available in the database");
      }
      return firstLocation.id;
    };

    // Map the location IDs to actual database UUIDs
    // Handle both "sanaiya" and "loc0" for source location
    const sourceLocationName =
      sourceLocationId === "sanaiya" || sourceLocationId === "loc0"
        ? "Sanaiya"
        : sourceLocationId === "main"
          ? "Main Branch"
          : sourceLocationId;

    const actualSourceLocationId = await getValidLocationId(
      sourceLocationId,
      sourceLocationName,
    );

    // Handle destination location mapping
    // Try multiple possible location name variations
    let destinationLocationName = destinationLocationId;
    if (destinationLocationId === "loc1") {
      // Try "Abu Dhurus" first, fallback to "Abu Dhabi Branch"
      destinationLocationName = "Abu Dhurus";
    } else if (destinationLocationId === "loc2") {
      // Try "Hafith" first, fallback to "Hafeet Branch"
      destinationLocationName = "Hafith";
    } else if (
      !destinationLocationId.match(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      )
    ) {
      // If it's not a UUID, try to use it as a location name directly
      destinationLocationName = destinationLocationId;
    }

    const actualDestinationLocationId = await getValidLocationId(
      destinationLocationId,
      destinationLocationName,
    );

    // Format items for storage (use UUID for productId)
    const formattedItems = items.map((item) => {
      const productId =
        item.originalId ||
        (typeof item.id === "string" ? item.id : item.id.toString());
      return {
        productId, // Use UUID
        productName: item.name,
        quantity: item.quantity,
        price: item.price,
        details: item.details,
      };
    });

    // Find the shop ID for the destination location
    // shop_id must reference a shop, not a location
    const [destinationShop] = await db
      .select({ id: shops.id })
      .from(shops)
      .where(eq(shops.locationId, actualDestinationLocationId))
      .limit(1);

    if (!destinationShop) {
      console.error("❌ No shop found for destination location:", {
        destinationLocationId: actualDestinationLocationId,
        destinationLocationName,
      });
      return NextResponse.json(
        {
          ok: false,
          error: "Destination shop not found",
          message: `No shop found for destination location: ${destinationLocationName || destinationLocationId}`,
        },
        { status: 400 },
      );
    }

    // Generate sequential reference number using ST prefix
    const referenceNumber = await generateReferenceNumber(
      "STOCK_TRANSFER",
      false, // Not a battery sale
      "TRANSFER",
      destinationShop.id,
    );

    // Use notes from frontend if provided, otherwise generate them
    let transferNotes: string;
    let sourceLocationDisplayName: string;
    let destinationLocationDisplayName: string;

    if (frontendNotes) {
      // Use notes from frontend (preferred - more reliable)
      transferNotes = frontendNotes;

      // Still fetch location names for logging purposes
      const [sourceLocationData] = await db
        .select({ name: locations.name })
        .from(locations)
        .where(eq(locations.id, actualSourceLocationId))
        .limit(1);

      const [destinationLocationData] = await db
        .select({ name: locations.name })
        .from(locations)
        .where(eq(locations.id, actualDestinationLocationId))
        .limit(1);

      sourceLocationDisplayName =
        sourceLocationData?.name || sourceLocationName;
      destinationLocationDisplayName =
        destinationLocationData?.name || destinationLocationName;
    } else {
      // Fallback: Generate notes from database location names
      const [sourceLocationData] = await db
        .select({ name: locations.name })
        .from(locations)
        .where(eq(locations.id, actualSourceLocationId))
        .limit(1);

      const [destinationLocationData] = await db
        .select({ name: locations.name })
        .from(locations)
        .where(eq(locations.id, actualDestinationLocationId))
        .limit(1);

      sourceLocationDisplayName =
        sourceLocationData?.name || sourceLocationName;
      destinationLocationDisplayName =
        destinationLocationData?.name || destinationLocationName;
      transferNotes = `Stock transfer between ${sourceLocationDisplayName} to ${destinationLocationDisplayName}`;
    }

    // Perform all operations in a database transaction
    const result = await db.transaction(async (tx) => {
      // 1. Create the stock transfer transaction

      const [transaction] = await tx
        .insert(transactions)
        .values({
          referenceNumber,
          locationId: actualSourceLocationId, // Source location
          shopId: destinationShop.id, // Destination shop ID (not location ID!)
          cashierId: staffUuid, // Use UUID instead of staff_id text
          type: "STOCK_TRANSFER",
          totalAmount: totalAmount.toString(),
          itemsSold: formattedItems,
          paymentMethod: "TRANSFER", // Special payment method for transfers
          receiptHtml: null,
          batteryBillHtml: null,
          originalReferenceNumber: null,
          notes: transferNotes, // Store the transfer notes
        })
        .returning();

      // 2. Fetch product information to determine product types
      // Use originalId (UUID) if available, otherwise try to use id as UUID
      const productIds = items.map((item) => {
        // Prefer originalId if provided (UUID from frontend)
        if (item.originalId) {
          return item.originalId;
        }
        // Otherwise, try id as UUID string
        const id = typeof item.id === "string" ? item.id : item.id.toString();
        // Check if it looks like a UUID
        const uuidRegex =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (uuidRegex.test(id)) {
          return id;
        }
        // If not a UUID, we can't proceed - this shouldn't happen if originalId is provided
        throw new Error(
          `Invalid product ID format for item ${item.name}. Expected UUID but got: ${id}`,
        );
      });

      const productsData = await tx
        .select()
        .from(products)
        .where(inArray(products.id, productIds));

      const productMap = new Map();
      productsData.forEach((product) => {
        productMap.set(product.id, product); // Use UUID directly
      });

      // Fetch categories for lubricant detection
      const categoryIds = [...new Set(productsData.map((p) => p.categoryId))];
      const categoriesData = await tx
        .select()
        .from(categories)
        .where(inArray(categories.id, categoryIds));

      const categoryMap = new Map();
      categoriesData.forEach((category) => {
        categoryMap.set(category.id, category.name);
      });

      // 3. Process each item and deduct stock from source location
      for (const item of items) {
        // Use originalId (UUID) if available, otherwise use id as UUID
        const productId =
          item.originalId ||
          (typeof item.id === "string" ? item.id : item.id.toString());

        // Find inventory record at source location
        const [inventoryRecord] = await tx
          .select()
          .from(inventory)
          .where(
            and(
              eq(inventory.productId, productId),
              eq(inventory.locationId, actualSourceLocationId),
            ),
          )
          .limit(1);

        if (!inventoryRecord) {
          throw new Error(
            `Inventory not found for product ${item.name} (ID: ${productId}) at source location`,
          );
        }

        const product = productMap.get(productId);
        const categoryName = product
          ? categoryMap.get(product.categoryId)
          : null;
        const isLubricant = categoryName === "Lubricants";

        // Take from the oldest batches first, across as many as needed. The
        // database recomputes the inventory row from the batches.
        const sourceBatches = await tx
          .select({ id: batches.id, stockRemaining: batches.stockRemaining })
          .from(batches)
          .where(eq(batches.inventoryId, inventoryRecord.id))
          .orderBy(asc(batches.purchaseDate), asc(batches.id))
          .for("update");

        const available =
          sourceBatches.length > 0
            ? sourceBatches.reduce((sum, b) => sum + b.stockRemaining, 0)
            : ((isLubricant
                ? inventoryRecord.closedBottlesStock
                : inventoryRecord.standardStock) ?? 0);
        if (available < item.quantity) {
          throw new Error(
            `Insufficient ${isLubricant ? "closed bottles " : ""}stock for product ${item.name}. Available: ${available}, Required: ${item.quantity}`,
          );
        }

        if (sourceBatches.length === 0) {
          // Stock that was never put in a batch
          await tx
            .update(inventory)
            .set({
              standardStock: Math.max(
                0,
                (inventoryRecord.standardStock ?? 0) - item.quantity,
              ),
              ...(isLubricant && {
                closedBottlesStock: available - item.quantity,
              }),
            })
            .where(eq(inventory.id, inventoryRecord.id));
          continue;
        }

        let remaining = item.quantity;
        let activeAssigned = false;
        for (const batch of sourceBatches) {
          const taken = Math.min(remaining, batch.stockRemaining);
          remaining -= taken;
          const stockRemaining = batch.stockRemaining - taken;
          const isActiveBatch = !activeAssigned && stockRemaining > 0;
          if (isActiveBatch) activeAssigned = true;
          await tx
            .update(batches)
            .set({ stockRemaining, isActiveBatch })
            .where(eq(batches.id, batch.id));
        }
      }

      return transaction;
    });

    return NextResponse.json(
      {
        ok: true,
        message: "Stock transfer transaction created successfully",
        transaction: {
          id: result.id,
          referenceNumber: result.referenceNumber,
          type: result.type,
          totalAmount: result.totalAmount,
          createdAt: result.createdAt,
        },
      },
      { status: 201 },
    );
  } catch (error: any) {
    console.error("❌ Error creating stock transfer transaction:", {
      error,
      message: error?.message,
      stack: error?.stack,
      name: error?.name,
    });

    // Handle validation errors
    if (error instanceof z.ZodError) {
      console.error("Validation errors:", error.errors);
      return NextResponse.json(
        {
          ok: false,
          error: "Invalid input data",
          details: error.errors,
          message: error.errors
            .map((e) => `${e.path.join(".")}: ${e.message}`)
            .join(", "),
        },
        { status: 400 },
      );
    }

    // Handle database transaction errors
    if (error?.message?.includes("Inventory not found")) {
      return NextResponse.json(
        {
          ok: false,
          error: "Inventory error",
          message: error.message,
        },
        { status: 400 },
      );
    }

    // Handle other errors
    return NextResponse.json(
      {
        ok: false,
        error: error?.message || "Failed to create stock transfer transaction",
        details: error?.stack ? "Check server logs for details" : undefined,
      },
      { status: 500 },
    );
  }
}
