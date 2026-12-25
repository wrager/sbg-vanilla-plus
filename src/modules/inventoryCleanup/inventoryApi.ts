import type { IDeletionEntry } from './cleanupCalculator';
import { ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import {
  INVENTORY_CACHE_KEY,
  areReferenceStacksDeletable,
  buildProtectedPointGuids,
  isReferenceProtectionBlocked,
  readInventoryCache,
  readValidatedInventoryCache,
} from '../../core/inventoryCache';
import {
  DELETABLE_INVENTORY_TYPES,
  InventoryDeletionBlockedError,
  requestInventoryDelete,
} from '../../core/inventoryDeletion';
import { isSbgVersionVerified } from '../../core/gameVersion';
import type { IInventoryReference } from '../../core/inventoryTypes';
import { isInventoryReference } from '../../core/inventoryTypes';
import { isRecord } from '../../core/isRecord';
import { POINT_POPUP_SELECTOR } from '../../core/pointPopup';

export { InventoryDeletionBlockedError };

export interface IDeleteResult {
  total: number | null;
}

interface IDeleteInventoryOptions {
  onGroupDeleted?: (deletedGroup: readonly IDeletionEntry[], total: number) => void;
  referencePointLimit?: number;
}

function groupByType(deletions: readonly IDeletionEntry[]): Map<number, IDeletionEntry[]> {
  const grouped = new Map<number, IDeletionEntry[]>();
  for (const entry of deletions) {
    const group = grouped.get(entry.type);
    if (group) {
      group.push(entry);
    } else {
      grouped.set(entry.type, [entry]);
    }
  }
  return grouped;
}

function sumDeletionAmounts(entries: readonly IDeletionEntry[]): Map<string, number> {
  const amounts = new Map<string, number>();
  for (const entry of entries) {
    amounts.set(entry.guid, (amounts.get(entry.guid) ?? 0) + entry.amount);
  }
  return amounts;
}

let internalCacheWriteDepth = 0;

export function isInternalInventoryCacheWrite(): boolean {
  return internalCacheWriteDepth > 0;
}

function collectExpectedReferencePoints(entries: readonly IDeletionEntry[]): Map<string, string> {
  const pointGuids = new Map<string, string>();
  for (const entry of entries) {
    if (entry.pointGuid === undefined) {
      throw new InventoryDeletionBlockedError('protection');
    }
    const confirmedPoint = pointGuids.get(entry.guid);
    if (confirmedPoint !== undefined && confirmedPoint !== entry.pointGuid) {
      throw new InventoryDeletionBlockedError('protection');
    }
    pointGuids.set(entry.guid, entry.pointGuid);
  }
  return pointGuids;
}

function filterMidFlightReferences(
  entries: readonly IDeletionEntry[],
  referencePointLimit?: number,
): IDeletionEntry[] {
  const freshCache = readValidatedInventoryCache();
  if (freshCache === null || isReferenceProtectionBlocked(freshCache)) {
    throw new InventoryDeletionBlockedError('protection');
  }

  collectExpectedReferencePoints(entries);
  const freshProtected = buildProtectedPointGuids(freshCache);
  const freshRefsByGuid = new Map<string, IInventoryReference | 'duplicate'>();
  const freshTotalsByPoint = new Map<string, number>();
  for (const item of freshCache) {
    if (!isInventoryReference(item)) continue;
    freshRefsByGuid.set(item.g, freshRefsByGuid.has(item.g) ? 'duplicate' : item);
    if (item.a > 0) {
      freshTotalsByPoint.set(item.l, (freshTotalsByPoint.get(item.l) ?? 0) + item.a);
    }
  }

  const remainingQuotaByPoint = new Map<string, number>();
  if (referencePointLimit !== undefined && referencePointLimit >= 0) {
    const plannedByPoint = new Map<string, number>();
    for (const entry of entries) {
      if (entry.pointGuid === undefined) continue;
      plannedByPoint.set(
        entry.pointGuid,
        (plannedByPoint.get(entry.pointGuid) ?? 0) + entry.amount,
      );
    }
    for (const [pointGuid, plannedAmount] of plannedByPoint) {
      const freshTotal = freshTotalsByPoint.get(pointGuid) ?? 0;
      const freshExcess = Math.max(0, freshTotal - referencePointLimit);
      remainingQuotaByPoint.set(pointGuid, Math.min(plannedAmount, freshExcess));
    }
  }

  const activeEntries: IDeletionEntry[] = [];
  const remainingAvailableByGuid = new Map<string, number>();
  for (const entry of entries) {
    const ref = freshRefsByGuid.get(entry.guid);
    if (ref === 'duplicate' || (ref !== undefined && ref.l !== entry.pointGuid)) {
      throw new InventoryDeletionBlockedError('protection');
    }
    if (
      ref === undefined ||
      ref.a <= 0 ||
      (ref.f !== null && ref.f !== 0) ||
      (entry.pointGuid !== undefined && freshProtected.has(entry.pointGuid))
    ) {
      continue;
    }
    const available = remainingAvailableByGuid.get(entry.guid) ?? ref.a;
    const pointQuota =
      entry.pointGuid !== undefined ? remainingQuotaByPoint.get(entry.pointGuid) : undefined;
    const clampedAmount = Math.min(entry.amount, available, pointQuota ?? entry.amount);
    if (clampedAmount <= 0) continue;
    remainingAvailableByGuid.set(entry.guid, available - clampedAmount);
    if (entry.pointGuid !== undefined && pointQuota !== undefined) {
      remainingQuotaByPoint.set(entry.pointGuid, pointQuota - clampedAmount);
    }
    activeEntries.push(
      clampedAmount === entry.amount ? entry : { ...entry, amount: clampedAmount },
    );
  }
  return activeEntries;
}

export async function deleteInventoryItems(
  deletions: readonly IDeletionEntry[],
  options?: IDeleteInventoryOptions,
): Promise<IDeleteResult> {
  if (deletions.length === 0) return { total: null };
  if (!isSbgVersionVerified()) {
    throw new InventoryDeletionBlockedError('version');
  }

  const grouped = groupByType(deletions);
  for (const type of grouped.keys()) {
    if (!DELETABLE_INVENTORY_TYPES.has(type)) {
      throw new Error(`Удаление предметов типа ${type} запрещено`);
    }
  }

  const initialReferences = grouped.get(ITEM_TYPE_REFERENCE);
  if (initialReferences) {
    const expectedPoints = collectExpectedReferencePoints(initialReferences);
    if (
      !areReferenceStacksDeletable(readInventoryCache(), [...expectedPoints.keys()], expectedPoints)
    ) {
      throw new InventoryDeletionBlockedError('protection');
    }
  }

  let lastTotal: number | null = null;
  let groupIndex = 0;
  for (const [type, entries] of grouped) {
    let activeEntries: readonly IDeletionEntry[] = entries;
    let expectedReferencePoints: Map<string, string> | undefined;

    if (type === ITEM_TYPE_REFERENCE) {
      // Пока сервер удалял предыдущие группы, игрок мог поставить замочек или потратить ключ.
      if (groupIndex > 0) {
        activeEntries = filterMidFlightReferences(entries, options?.referencePointLimit);
        if (activeEntries.length === 0) {
          groupIndex++;
          continue;
        }
      }
      expectedReferencePoints = collectExpectedReferencePoints(activeEntries);
    }

    const result = await requestInventoryDelete({
      tab: type,
      selection: Object.fromEntries(sumDeletionAmounts(activeEntries)),
      expectedReferencePoints,
    });
    lastTotal = result.total;
    options?.onGroupDeleted?.(activeEntries, result.total);
    groupIndex++;
  }

  return { total: lastTotal };
}

export function updateDomInventoryCount(total: number): void {
  const element = document.getElementById('self-info__inv');
  if (element) {
    element.textContent = String(total);
  }
}

/**
 * Обновляет счётчик ключей #i-ref в открытом попапе точки.
 * Игра обновляет #i-ref при discover'е ДО нашей автоочистки.
 * После удаления ключей нужно пересчитать #i-ref по актуальному inventory-cache.
 */
export function updatePointRefCount(): void {
  const infoPopup = document.querySelector<HTMLElement>(POINT_POPUP_SELECTOR);
  if (!infoPopup || infoPopup.classList.contains('hidden')) return;

  const pointGuid = infoPopup.dataset.guid;
  if (!pointGuid) return;

  const refElement = document.getElementById('i-ref');
  if (!refElement) return;

  const raw = localStorage.getItem(INVENTORY_CACHE_KEY);
  if (!raw) return;

  let cache: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    cache = parsed;
  } catch {
    return;
  }

  const ref = cache.find((item) => isInventoryReference(item) && item.l === pointGuid);
  const count = isInventoryReference(ref) ? ref.a : 0;

  // Формат #i-ref: "КЛЮЧ N/100" (ru) или "REF N/100" (en) — число перед "/" всегда
  // совпадает с количеством. Заменяем через regex, чтобы не зависеть от i18next.
  const currentText = refElement.textContent;
  const updatedText = currentText.replace(/\d+(?=\/)/, String(count));
  if (updatedText !== currentText) {
    refElement.textContent = updatedText;
  }
  refElement.setAttribute('data-has', count > 0 ? '1' : '0');
}

export function updateInventoryCache(
  deletions: readonly IDeletionEntry[],
  appliedMaxRemainingByGuid?: Map<string, number>,
): void {
  const raw = localStorage.getItem(INVENTORY_CACHE_KEY);
  if (!raw) {
    console.warn('[SVP inventoryCleanup] inventory-cache отсутствует, пропуск обновления');
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[SVP inventoryCleanup] inventory-cache содержит невалидный JSON');
    return;
  }

  if (!Array.isArray(parsed)) {
    console.warn('[SVP inventoryCleanup] inventory-cache не является массивом');
    return;
  }

  const deletedByTypeKey = new Map<string, number>();
  for (const [type, entries] of groupByType(deletions)) {
    for (const [guid, amount] of sumDeletionAmounts(entries)) {
      deletedByTypeKey.set(`${type}:${guid}`, amount);
    }
  }
  const seenDeletedKeys = new Set<string>();

  /*
   * Не фильтруем кэш через isInventoryItem: игра добавляет новые типы предметов
   * (например, t=5/6/7), и отсев неизвестных записей стирает их из локального
   * кэша до следующего полного обновления инвентаря.
   */
  const remaining: unknown[] = [];
  let didChange = false;
  for (const item of parsed) {
    if (
      !isRecord(item) ||
      typeof item.t !== 'number' ||
      typeof item.g !== 'string' ||
      typeof item.a !== 'number'
    ) {
      remaining.push(item);
      continue;
    }
    const itemKey = `${item.t}:${item.g}`;
    const deletedAmount = deletedByTypeKey.get(itemKey);
    if (deletedAmount !== undefined) {
      seenDeletedKeys.add(itemKey);
      const nextAmount = item.a - deletedAmount;
      appliedMaxRemainingByGuid?.set(itemKey, Math.max(0, nextAmount));
      if (nextAmount !== item.a || nextAmount <= 0) {
        didChange = true;
      }
      if (nextAmount > 0) {
        remaining.push({ ...item, a: nextAmount });
      }
      continue;
    }
    /*
     * Параллельные запросы игры (POST /api/marks, POST /api/attack2) переписывают
     * кэш снимком, прочитанным до await: зажимаем уже удалённые в этом прогоне
     * guid сверху их остатком без повторного вычитания.
     */
    const maxRemaining = appliedMaxRemainingByGuid?.get(itemKey);
    if (maxRemaining !== undefined) {
      if (maxRemaining <= 0) {
        didChange = true;
        continue;
      }
      if (item.a > maxRemaining) {
        didChange = true;
        remaining.push({ ...item, a: maxRemaining });
        continue;
      }
    }
    remaining.push(item);
  }

  if (appliedMaxRemainingByGuid) {
    for (const itemKey of deletedByTypeKey.keys()) {
      if (!seenDeletedKeys.has(itemKey)) {
        appliedMaxRemainingByGuid.set(itemKey, 0);
      }
    }
  }

  if (!didChange) return;
  internalCacheWriteDepth++;
  try {
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(remaining));
  } finally {
    internalCacheWriteDepth--;
  }
}
