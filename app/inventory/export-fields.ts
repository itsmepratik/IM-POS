import type { Item } from "@/lib/services/inventoryService";
import {
  getAverageBatchCost,
  getUnitCost,
  sortBatchesFifo,
} from "@/lib/utils/batch-utils";
import { formatDateForInput } from "@/lib/utils/dateUtils";

type CellValue = string | number | null | undefined;

export interface ExportField {
  id: string;
  label: string;
  /** Numbers are written as numbers; unknown values are left blank. */
  value: (item: Item) => CellValue;
}

export interface ExportFieldGroup {
  label: string;
  fields: ExportField[];
}

// OMR has three decimal places
const money = (amount: number) => Number(amount.toFixed(3));
const known = (amount: number) => (amount > 0 ? money(amount) : null);
const litres = (amount: number | undefined) =>
  amount === undefined ? null : Number(amount.toFixed(3));

/** Stock in whole-bottle terms: a half-used open bottle counts as 0.5. */
function getStockUnits(item: Item): number {
  if (!item.isOil || !item.bottleStates) return item.stock;
  const { open, closed } = item.bottleStates;
  const openUnits = item.bottleSize
    ? (item.totalOpenVolume ?? 0) / item.bottleSize
    : open;
  return closed + openUnits;
}

/** What the stock on hand cost, pricing each batch at its own cost. */
function getCostValue(item: Item): number | null {
  const unitCost = getUnitCost(item);
  const units = getStockUnits(item);
  if (units <= 0) return 0;
  let value = 0;
  let unitsInBatches = 0;
  for (const batch of item.batches ?? []) {
    const quantity = batch.current_quantity ?? 0;
    const cost = (batch.cost_price ?? 0) || unitCost;
    if (quantity > 0 && cost <= 0) return null;
    value += quantity * cost;
    unitsInBatches += quantity;
  }
  // Open bottles, and stock that was never put in a batch
  const otherUnits = Math.max(0, units - unitsInBatches);
  if (otherUnits > 0 && unitCost <= 0) return null;
  return money(value + otherUnits * unitCost);
}

function getStockStatus(item: Item): string {
  if (item.stock <= 0) return "Out of stock";
  return item.stock <= (item.lowStockAlert ?? 0) ? "Low stock" : "In stock";
}

const sumReceived = (item: Item) =>
  (item.batches ?? []).reduce((sum, b) => sum + (b.initial_quantity ?? 0), 0);

export const EXPORT_FIELD_GROUPS: ExportFieldGroup[] = [
  {
    label: "Product",
    fields: [
      { id: "name", label: "Name", value: (i) => i.name },
      { id: "brand", label: "Brand", value: (i) => (i.brand_id ? i.brand : "") },
      { id: "category", label: "Category", value: (i) => i.category },
      {
        id: "types",
        label: "Type",
        value: (i) => (i.types ?? []).map((t) => t.name).join("; "),
      },
      {
        id: "specification",
        label: "Specification",
        value: (i) => i.specification,
      },
      { id: "description", label: "Description", value: (i) => i.description },
      {
        id: "manufacturingDate",
        label: "Manufacturing date",
        value: (i) => formatDateForInput(i.manufacturingDate),
      },
      {
        id: "isBattery",
        label: "Battery",
        value: (i) => (i.isBattery ? "Yes" : "No"),
      },
      {
        id: "batteryState",
        label: "Battery state",
        value: (i) => (i.isBattery ? i.batteryState : ""),
      },
      { id: "imageUrl", label: "Image URL", value: (i) => i.imageUrl },
      { id: "productId", label: "Product ID", value: (i) => i.product_id ?? i.id },
    ],
  },
  {
    label: "Cost and pricing (OMR)",
    fields: [
      {
        id: "costPrice",
        label: "Cost price",
        value: (i) => known(getUnitCost(i)),
      },
      {
        id: "averageCost",
        label: "Average cost",
        value: (i) => known(getAverageBatchCost(i.batches) || getUnitCost(i)),
      },
      {
        id: "sellingPrice",
        label: "Selling price",
        value: (i) => known(i.price),
      },
      {
        id: "margin",
        label: "Margin %",
        value: (i) => {
          const cost = getUnitCost(i);
          return cost > 0 && i.price > 0
            ? Number((((i.price - cost) / i.price) * 100).toFixed(2))
            : null;
        },
      },
      {
        id: "volumePrices",
        label: "Volume prices",
        value: (i) =>
          (i.volumes ?? [])
            .map((v) => `${v.size}: ${v.price.toFixed(3)}`)
            .join("; "),
      },
      {
        id: "costValue",
        label: "Stock value at cost",
        value: (i) => getCostValue(i),
      },
      {
        id: "sellingValue",
        label: "Stock value at selling price",
        value: (i) => (i.price > 0 ? money(getStockUnits(i) * i.price) : null),
      },
    ],
  },
  {
    label: "Stock",
    fields: [
      { id: "stock", label: "Stock", value: (i) => i.stock },
      { id: "stockStatus", label: "Stock status", value: getStockStatus },
      {
        id: "lowStockAlert",
        label: "Low stock alert",
        value: (i) => i.lowStockAlert,
      },
      {
        id: "openBottles",
        label: "Open bottles",
        value: (i) => (i.isOil ? i.bottleStates?.open : null),
      },
      {
        id: "sealedBottles",
        label: "Sealed bottles",
        value: (i) => (i.isOil ? i.bottleStates?.closed : null),
      },
      {
        id: "openVolume",
        label: "Open volume (L)",
        value: (i) => (i.isOil ? litres(i.totalOpenVolume) : null),
      },
      {
        id: "bottleSize",
        label: "Bottle size (L)",
        value: (i) => (i.isOil ? litres(i.bottleSize) : null),
      },
    ],
  },
  {
    label: "Batches",
    fields: [
      {
        id: "batchCount",
        label: "Batch count",
        value: (i) => i.batches?.length ?? 0,
      },
      { id: "unitsReceived", label: "Units received", value: sumReceived },
      {
        id: "suppliers",
        label: "Suppliers",
        value: (i) =>
          [
            ...new Set(
              (i.batches ?? []).map((b) => b.supplier_id).filter(Boolean),
            ),
          ].join("; "),
      },
      {
        id: "lastPurchaseDate",
        label: "Last purchase date",
        value: (i) => {
          const dated = sortBatchesFifo(i.batches).filter((b) => b.purchase_date);
          return formatDateForInput(dated[dated.length - 1]?.purchase_date);
        },
      },
      {
        id: "batchDetails",
        label: "Batch details",
        value: (i) =>
          sortBatchesFifo(i.batches)
            .map((b) => {
              const date = formatDateForInput(b.purchase_date) ?? "no date";
              const cost = (b.cost_price ?? 0).toFixed(3);
              const supplier = b.supplier_id ? `, ${b.supplier_id}` : "";
              return `#${b.batch_number ?? "?"} ${date}: ${b.current_quantity ?? 0} of ${b.initial_quantity ?? 0} left at ${cost}${supplier}`;
            })
            .join("; "),
      },
    ],
  },
];

export const ALL_EXPORT_FIELD_IDS: string[] = EXPORT_FIELD_GROUPS.flatMap(
  (group) => group.fields.map((field) => field.id),
);

function toCsvCell(value: CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  // Spreadsheets run text starting with these as a formula
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One header row plus one row per item, with the chosen fields in display order. */
export function buildInventoryCsv(
  items: readonly Item[],
  selectedFieldIds: ReadonlySet<string>,
): string {
  const fields = EXPORT_FIELD_GROUPS.flatMap((group) => group.fields).filter(
    (field) => selectedFieldIds.has(field.id),
  );
  return [
    fields.map((field) => toCsvCell(field.label)),
    ...items.map((item) => fields.map((field) => toCsvCell(field.value(item)))),
  ]
    .map((row) => row.join(","))
    .join("\r\n");
}
