import { describe, expect, it } from "vitest";
import { planVoidRestock, pourBack } from "./void-restock";

describe("planVoidRestock", () => {
  it("restores the sold quantity for sales made before batchUnits existed", () => {
    expect(planVoidRestock({ quantity: 2, source: "OPEN" }).sealedUnits).toBe(2);
  });

  it("puts poured oil back as volume, never as sealed bottles", () => {
    expect(
      planVoidRestock({
        quantity: 4,
        source: "CLOSED",
        batchUnits: 1,
        soldVolume: 2,
        bottleSize: 4,
      }),
    ).toEqual({ sealedUnits: 0, openVolume: 2, bottleSize: 4 });
  });

  it("puts whole sealed bottles back as sealed", () => {
    expect(
      planVoidRestock({
        quantity: 2,
        source: "CLOSED",
        batchUnits: 2,
        soldVolume: 8,
        bottleSize: 4,
      }),
    ).toEqual({ sealedUnits: 2, openVolume: 0, bottleSize: 4 });
  });

  it("restores batch units for ordinary products", () => {
    expect(planVoidRestock({ quantity: 3, batchUnits: 3 }).sealedUnits).toBe(3);
  });
});

describe("pourBack", () => {
  it("tops up open bottles before opening new ones", () => {
    expect(
      pourBack(6, 4, [
        { id: "a", initial: 4, current: 3.5 },
        { id: "b", initial: 4, current: 4 },
      ]),
    ).toEqual({ refills: [{ id: "a", volume: 4 }], newBottles: [4, 1.5] });
  });
});
