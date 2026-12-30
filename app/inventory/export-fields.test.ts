import { describe, expect, it } from "vitest";
import type { Item } from "@/lib/services/inventoryService";
import {
  ALL_EXPORT_FIELD_IDS,
  EXPORT_FIELD_GROUPS,
  buildInventoryCsv,
} from "./export-fields";

const batch = (
  id: string,
  date: string,
  cost: number,
  left: number,
  received = left,
) => ({
  id,
  item_id: "p1",
  batch_number: Number(id),
  purchase_date: date,
  expiration_date: null,
  supplier_id: "Shell",
  cost_price: cost,
  initial_quantity: received,
  current_quantity: left,
  created_at: null,
  updated_at: null,
});

const item = (overrides: Partial<Item> = {}): Item => ({
  id: "p1",
  name: "Oil filter",
  price: 5,
  stock: 0,
  category: "Filters",
  brand: "Toyota",
  brand_id: "b1",
  category_id: "c1",
  type: null,
  type_id: null,
  type_name: null,
  description: null,
  image_url: null,
  created_at: null,
  updated_at: null,
  ...overrides,
});

const valueOf = (id: string, it: Item) =>
  EXPORT_FIELD_GROUPS.flatMap((g) => g.fields)
    .find((f) => f.id === id)!
    .value(it);

describe("inventory export fields", () => {
  it("has unique ids and labels, and includes cost", () => {
    const labels = EXPORT_FIELD_GROUPS.flatMap((g) => g.fields.map((f) => f.label));
    expect(new Set(ALL_EXPORT_FIELD_IDS).size).toBe(ALL_EXPORT_FIELD_IDS.length);
    expect(new Set(labels).size).toBe(labels.length);
    expect(ALL_EXPORT_FIELD_IDS).toContain("costPrice");
  });

  it("costs an item from the batch being sold, not a sold-out one", () => {
    const it = item({
      stock: 5,
      costPrice: 9,
      batches: [
        batch("1", "2026-01-01", 1, 0, 10),
        batch("2", "2026-02-01", 2, 2),
        batch("3", "2026-03-01", 4, 3),
      ],
    });
    expect(valueOf("costPrice", it)).toBe(2);
    expect(valueOf("averageCost", it)).toBe(3.2);
    expect(valueOf("costValue", it)).toBe(16);
    expect(valueOf("margin", it)).toBe(60);
  });

  it("falls back to the product cost, and leaves unknown costs blank", () => {
    expect(valueOf("costPrice", item({ costPrice: 1.2345 }))).toBe(1.234);
    const unknown = item({ stock: 3 });
    for (const id of ["costPrice", "averageCost", "margin", "costValue"]) {
      expect(valueOf(id, unknown)).toBeNull();
    }
  });

  it("values a part-used open oil bottle by what is left in it", () => {
    const it = item({
      isOil: true,
      stock: 3,
      bottleStates: { open: 1, closed: 2 },
      bottleSize: 4,
      totalOpenVolume: 1,
      batches: [batch("1", "2026-01-01", 8, 2)],
    });
    expect(valueOf("costValue", it)).toBe(18);
    expect(valueOf("sellingValue", it)).toBe(11.25);
  });
});

describe("buildInventoryCsv", () => {
  it("writes only the chosen columns, in display order", () => {
    const csv = buildInventoryCsv([item()], new Set(["stock", "name"]));
    expect(csv).toBe("Name,Stock\r\nOil filter,0");
  });

  it("quotes commas, quotes and line breaks", () => {
    const csv = buildInventoryCsv(
      [item({ name: 'A "B"', description: "x\ny", brand: "a,b" })],
      new Set(["name", "brand", "description"]),
    );
    expect(csv.split("\r\n")[1]).toBe('"A ""B""","a,b","x\ny"');
  });

  it("does not let text run as a spreadsheet formula", () => {
    const csv = buildInventoryCsv([item({ name: "=1+1" })], new Set(["name"]));
    expect(csv.split("\r\n")[1]).toBe("'=1+1");
  });
});
