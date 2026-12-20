import type { IDeletionEntry } from './cleanupCalculator';
import { ITEM_TYPE_CORE, ITEM_TYPE_CATALYSER, ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import {
  INVENTORY_CACHE_KEY,
  areReferenceStacksDeletable,
  buildProtectedPointGuids,
  isProtectionFlagSupportAvailable,
  readInventoryCache,
} from '../../core/inventoryCache';
import { isSbgVersionSupportedForInventoryDeletion } from '../../core/gameVersion';
import { isInventoryReference } from '../../core/inventoryTypes';
import { isRecord } from '../../core/isRecord';
import { POINT_POPUP_SELECTOR } from '../../core/pointPopup';

export interface IDeleteResult {
  total: number | null;
}

interface IDeleteInventoryOptions {
  onGroupDeleted?: (deletedGroup: readonly IDeletionEntry[], total: number) => void;
}

/**
 * Сервер возвращает либо `{ error: string }`, либо `{ count: { total: number } }`.
 * Парсер игнорирует посторонние поля и валидирует структуру в runtime - тип
 * хранения в `unknown` плюс проверки `in`/`typeof` дешевле чем кастовать в
 * интерфейс без проверки и узнавать о расхождении в проде.
 */
function readApiError(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  if (!('error' in value) || typeof value.error !== 'string') return null;
  return value.error;
}

function readApiCountTotal(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  if (!('count' in value)) return null;
  const count = value.count;
  if (typeof count !== 'object' || count === null) return null;
  if (!('total' in count) || typeof count.total !== 'number') return null;
  return count.total;
}

function buildAuthHeaders(): Record<string, string> {
  const token = localStorage.getItem('auth');
  if (!token) {
    throw new Error('Auth token not found');
  }
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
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

/** Типы предметов, удаление которых разрешено. Спецпредметы (вёники) защищены. */
const DELETABLE_TYPES = new Set([ITEM_TYPE_CORE, ITEM_TYPE_CATALYSER, ITEM_TYPE_REFERENCE]);

let internalCacheWriteDepth = 0;

export function isInternalInventoryCacheWrite(): boolean {
  return internalCacheWriteDepth > 0;
}

export class InventoryDeletionBlockedError extends Error {
  constructor(public readonly reason: 'version' | 'marks') {
    super(
      reason === 'version'
        ? 'Удаление предметов запрещено на непроверенной версии SBG'
        : 'Удаление ключей запрещено: нативная семантика lock/favorite недоступна',
    );
  }
}

function assertInventoryDeletionVersionSupported(): void {
  if (!isSbgVersionSupportedForInventoryDeletion())
    throw new InventoryDeletionBlockedError('version');
}

function assertReferenceDeletionAllowed(deletions: readonly IDeletionEntry[]): void {
  const freshCache = readInventoryCache();
  if (!isProtectionFlagSupportAvailable(freshCache))
    throw new InventoryDeletionBlockedError('marks');

  const pointGuids = new Map<string, string>();
  for (const entry of deletions) {
    if (entry.pointGuid === undefined) {
      throw new Error(`Ключ ${entry.guid} без pointGuid не может быть удалён`);
    }
    const confirmedPoint = pointGuids.get(entry.guid);
    if (confirmedPoint !== undefined && confirmedPoint !== entry.pointGuid) {
      throw new Error(`Не удалось сопоставить ключ ${entry.guid} с одной точкой`);
    }
    pointGuids.set(entry.guid, entry.pointGuid);
  }

  if (areReferenceStacksDeletable(freshCache, [...pointGuids.keys()], pointGuids)) return;

  const protectedPoints = buildProtectedPointGuids(freshCache);
  for (const pointGuid of pointGuids.values()) {
    if (protectedPoints.has(pointGuid)) {
      throw new Error(
        `Ключ от заблокированной или избранной точки ${pointGuid} не может быть удалён`,
      );
    }
  }
  throw new Error('Не удалось подтвердить, что выбранные ключи можно удалить');
}

export async function deleteInventoryItems(
  deletions: readonly IDeletionEntry[],
  options?: IDeleteInventoryOptions,
): Promise<IDeleteResult> {
  if (deletions.length === 0) return { total: null };
  assertInventoryDeletionVersionSupported();

  const grouped = groupByType(deletions);
  for (const type of grouped.keys()) {
    if (!DELETABLE_TYPES.has(type)) {
      throw new Error(`Удаление предметов типа ${type} запрещено`);
    }
  }

  const references = grouped.get(ITEM_TYPE_REFERENCE);
  if (references) assertReferenceDeletionAllowed(references);

  let lastTotal: number | null = null;
  for (const [type, entries] of grouped) {
    assertInventoryDeletionVersionSupported();
    // Пока сервер удаляет другие предметы, кэш может получить новые отметки.
    if (type === ITEM_TYPE_REFERENCE) assertReferenceDeletionAllowed(entries);
    const response = await fetch('/api/inventory', {
      method: 'DELETE',
      headers: buildAuthHeaders(),
      body: JSON.stringify({
        selection: Object.fromEntries(sumDeletionAmounts(entries)),
        tab: type,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error('Invalid response from server');
    }

    const errorMessage = readApiError(parsed);
    if (errorMessage !== null) {
      throw new Error(errorMessage);
    }

    const total = readApiCountTotal(parsed);
    if (total === null) {
      throw new Error('Response missing inventory count');
    }

    lastTotal = total;
    options?.onGroupDeleted?.(entries, total);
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
        continue;
      }
      if (item.a > maxRemaining) {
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

  internalCacheWriteDepth++;
  try {
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(remaining));
  } finally {
    internalCacheWriteDepth--;
  }
}
