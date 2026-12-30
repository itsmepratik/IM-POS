/** Works out what a voided sale line puts back into stock. */

export interface SoldLine {
  quantity: number;
  source?: string;
  /** Sealed units the sale took from batches. Absent on older sales. */
  batchUnits?: number;
  /** Litres poured, for oil sold by volume. */
  soldVolume?: number;
  bottleSize?: number;
}

const round = (litres: number) => Number(litres.toFixed(3));

export function planVoidRestock(line: SoldLine): {
  sealedUnits: number;
  openVolume: number;
  bottleSize: number;
} {
  // Sales made before batchUnits was recorded took one unit per quantity.
  if (line.batchUnits === undefined) {
    return {
      sealedUnits: Math.round(line.quantity),
      openVolume: 0,
      bottleSize: 0,
    };
  }

  const bottleSize = line.bottleSize ?? 0;
  const soldVolume = line.soldVolume ?? 0;
  if (soldVolume <= 0 || bottleSize <= 0) {
    return {
      sealedUnits: Math.round(line.batchUnits),
      openVolume: 0,
      bottleSize: 0,
    };
  }

  // Whole sealed bottles sold as such were never opened
  const wholeBottles =
    line.source !== "OPEN" &&
    round(line.batchUnits * bottleSize) === round(soldVolume);
  return wholeBottles
    ? { sealedUnits: line.batchUnits, openVolume: 0, bottleSize }
    : { sealedUnits: 0, openVolume: soldVolume, bottleSize };
}

/** Tops up bottles that are already open, then opens new ones for the rest. */
export function pourBack(
  volume: number,
  bottleSize: number,
  openBottles: { id: string; initial: number; current: number }[],
): { refills: { id: string; volume: number }[]; newBottles: number[] } {
  let left = round(volume);
  const refills: { id: string; volume: number }[] = [];
  for (const bottle of openBottles) {
    const added = Math.min(left, round(bottle.initial - bottle.current));
    if (added <= 0) continue;
    refills.push({ id: bottle.id, volume: round(bottle.current + added) });
    left = round(left - added);
  }
  const newBottles: number[] = [];
  while (left > 0 && bottleSize > 0) {
    const added = Math.min(left, bottleSize);
    newBottles.push(added);
    left = round(left - added);
  }
  return { refills, newBottles };
}
