/** Типы предметов инвентаря (поле `t` в inventory-cache). */
export const ITEM_TYPE_CORE = 1;
export const ITEM_TYPE_CATALYSER = 2;
export const ITEM_TYPE_REFERENCE = 3;
export const ITEM_TYPE_BROOM = 4;

/** Штатный радиус взаимодействия игрока с точками в метрах вне временных игровых акций. */
export const DEFAULT_INTERACTION_RANGE_METERS = 45;

let interactionRangeMeters = DEFAULT_INTERACTION_RANGE_METERS;

export function getInteractionRangeMeters(): number {
  return interactionRangeMeters;
}

export function setInteractionRangeMeters(meters: number): void {
  if (Number.isFinite(meters) && meters > 0) {
    interactionRangeMeters = meters;
  }
}

export function resetInteractionRangeMetersForTest(): void {
  interactionRangeMeters = DEFAULT_INTERACTION_RANGE_METERS;
}
