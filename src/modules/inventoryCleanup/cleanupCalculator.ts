import type { IInventoryItem, IInventoryReference } from '../../core/inventoryTypes';
import { isInventoryReference } from '../../core/inventoryTypes';
import {
  buildProtectedPointGuids,
  isProtectionFlagSupportAvailable,
} from '../../core/inventoryCache';
import type { ICleanupLimits } from './cleanupSettings';
import type { ILocalizedString } from '../../core/l10n';
import { t } from '../../core/l10n';
import { ITEM_TYPE_CORE, ITEM_TYPE_CATALYSER, ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import { parseInventoryCache } from './inventoryParser';

const TYPE_LABELS: Partial<Record<number, ILocalizedString>> = {
  [ITEM_TYPE_CORE]: { en: 'Co', ru: 'Я' },
  [ITEM_TYPE_CATALYSER]: { en: 'Ca', ru: 'К' },
  [ITEM_TYPE_REFERENCE]: { en: 'Ref', ru: 'Кл' },
};

export interface IDeletionEntry {
  guid: string;
  type: number;
  level: number | null;
  amount: number;
  /** GUID точки — только для ключей (references). Используется для финального guard. */
  pointGuid?: string;
}

export function shouldRunCleanup(
  currentCount: number,
  inventoryLimit: number,
  minFreeSlots: number,
): boolean {
  return inventoryLimit - currentCount < minFreeSlots;
}

export function calculateDeletions(
  items: readonly unknown[],
  limits: ICleanupLimits,
): IDeletionEntry[] {
  const deletions: IDeletionEntry[] = [];
  const parsedItems = parseInventoryCache(items);

  const coresByLevel = groupByLevel(parsedItems, ITEM_TYPE_CORE);
  addLevelDeletions(coresByLevel, limits.cores, ITEM_TYPE_CORE, deletions);

  const catalysersByLevel = groupByLevel(parsedItems, ITEM_TYPE_CATALYSER);
  addLevelDeletions(catalysersByLevel, limits.catalysers, ITEM_TYPE_CATALYSER, deletions);

  // Проверка должна видеть и ключи, которые отбрасывает парсер.
  if (
    limits.referencesMode === 'fast' &&
    limits.referencesFastLimit !== -1 &&
    isProtectionFlagSupportAvailable(items)
  ) {
    addReferenceDeletions(parsedItems, limits.referencesFastLimit, deletions);
  }

  return deletions;
}

interface IItemEntry {
  guid: string;
  amount: number;
}

function groupByLevel(items: readonly IInventoryItem[], type: number): Map<number, IItemEntry[]> {
  const grouped = new Map<number, IItemEntry[]>();
  for (const item of items) {
    if (item.t !== type) continue;
    if (item.a <= 0) continue;
    // Для cores/catalysers item.l — number (уровень). TS не сужает union по item.t,
    // поэтому проверяем runtime: string l означает reference, пропускаем.
    if (typeof item.l !== 'number') continue;
    const entries = grouped.get(item.l) ?? [];
    entries.push({ guid: item.g, amount: item.a });
    grouped.set(item.l, entries);
  }
  return grouped;
}

function addLevelDeletions(
  grouped: Map<number, IItemEntry[]>,
  levelLimits: Record<number, number>,
  type: number,
  deletions: IDeletionEntry[],
): void {
  for (const [level, entries] of grouped) {
    const limit = levelLimits[level] ?? -1;
    if (limit === -1) continue;

    const total = entries.reduce((sum, entry) => sum + entry.amount, 0);
    let excess = total - limit;
    if (excess <= 0) continue;

    for (const entry of entries) {
      if (excess <= 0) break;
      const toDelete = Math.min(entry.amount, excess);
      deletions.push({ guid: entry.guid, type, level, amount: toDelete });
      excess -= toDelete;
    }
  }
}

/**
 * Лимит ключей — НА ТОЧКУ: для каждой уникальной точки оставляет не более limit
 * ключей. Аналогично cores/catalysers, где лимит задаётся на уровень.
 * Из расчёта исключаются точки, у которых в инвентаре есть хотя бы одна стопка
 * с нативным lock-флагом (бит 1 в `item.f`) ИЛИ favorite-флагом (бит 0) — оба
 * означают «пользователь явно отметил эту точку, не трогать». Lock в SBG 0.6.1
 * — явный замочек, favorite — звёздочка; семантика для пользователя едина.
 */
function addReferenceDeletions(
  items: readonly IInventoryItem[],
  limit: number,
  deletions: IDeletionEntry[],
): void {
  if (limit === -1) return;

  const protectedPointGuids = buildProtectedPointGuids(items);

  // Отфильтровать ключи заблокированных и избранных точек (lock или favorite) ПЕРЕД расчётом лимита.
  const matching: IInventoryReference[] = items.filter(
    (item): item is IInventoryReference =>
      isInventoryReference(item) && item.a > 0 && !protectedPointGuids.has(item.l),
  );

  // Группировка по pointGuid (item.l для ключей = GUID точки).
  const byPoint = new Map<string, IItemEntry[]>();
  for (const item of matching) {
    const pointGuid = item.l;
    const entries = byPoint.get(pointGuid) ?? [];
    entries.push({ guid: item.g, amount: item.a });
    byPoint.set(pointGuid, entries);
  }

  // Для каждой точки — применяем лимит (FIFO внутри группы).
  for (const [pointGuid, entries] of byPoint) {
    const total = entries.reduce((sum, entry) => sum + entry.amount, 0);
    let excess = total - limit;
    if (excess <= 0) continue;

    for (const entry of entries) {
      if (excess <= 0) break;
      const toDelete = Math.min(entry.amount, excess);
      deletions.push({
        guid: entry.guid,
        type: ITEM_TYPE_REFERENCE,
        level: null,
        amount: toDelete,
        pointGuid,
      });
      excess -= toDelete;
    }
  }
}

export function formatDeletionSummary(deletions: readonly IDeletionEntry[]): string {
  const grouped = new Map<string, number>();
  for (const entry of deletions) {
    const localizedLabel = TYPE_LABELS[entry.type];
    const label = localizedLabel ? t(localizedLabel) : `?${entry.type}`;
    const key = entry.level !== null ? `${label}${entry.level}` : label;
    grouped.set(key, (grouped.get(key) ?? 0) + entry.amount);
  }

  const parts: string[] = [];
  for (const [label, amount] of grouped) {
    parts.push(`${label} ×${amount}`);
  }
  return parts.join(', ');
}
