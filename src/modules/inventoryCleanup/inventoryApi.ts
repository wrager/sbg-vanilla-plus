import type { IDeletionEntry } from './cleanupCalculator';
import { ITEM_TYPE_CORE, ITEM_TYPE_CATALYSER, ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import {
  INVENTORY_CACHE_KEY,
  buildProtectedPointGuids,
  isProtectionFlagSupportAvailable,
  readInventoryCache,
} from '../../core/inventoryCache';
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

interface IDeletionGroup {
  selection: Record<string, number>;
  entries: IDeletionEntry[];
}

function groupByType(deletions: readonly IDeletionEntry[]): Map<number, IDeletionGroup> {
  const grouped = new Map<number, IDeletionGroup>();
  for (const entry of deletions) {
    let group = grouped.get(entry.type);
    if (!group) {
      group = { selection: {}, entries: [] };
      grouped.set(entry.type, group);
    }
    group.selection[entry.guid] = (group.selection[entry.guid] ?? 0) + entry.amount;
    group.entries.push(entry);
  }
  return grouped;
}

/** Типы предметов, удаление которых разрешено. Спецпредметы (вёники) защищены. */
const DELETABLE_TYPES = new Set([ITEM_TYPE_CORE, ITEM_TYPE_CATALYSER, ITEM_TYPE_REFERENCE]);

let internalCacheWriteDepth = 0;

export function isInternalInventoryCacheWrite(): boolean {
  return internalCacheWriteDepth > 0;
}

export async function deleteInventoryItems(
  deletions: readonly IDeletionEntry[],
  options?: IDeleteInventoryOptions,
): Promise<IDeleteResult> {
  const hasReferences = deletions.some((entry) => entry.type === ITEM_TYPE_REFERENCE);

  // Финальный guard для lock/favorite-флагов: перечитываем СВЕЖИЙ
  // inventory-cache (он мог обновиться между расчётом deletions и этим
  // вызовом — пользователь нажал замок или звёздочку прямо во время
  // cleanup'а, или сервер вернул новые `f` в ответе на discover). Если точка
  // теперь заблокирована или в избранном (lock или favorite) - удаление её ключей блокируется.
  const freshCache = hasReferences ? readInventoryCache() : [];
  const freshProtectedPointGuids = hasReferences
    ? buildProtectedPointGuids(freshCache)
    : new Set<string>();
  // Удаление ключей разрешено только если ВСЕ реф-стопки в свежем кэше имеют
  // поле `f` (см. `isProtectionFlagSupportAvailable`). Симметрично с
  // cleanupCalculator, slowRefsDelete и refsOnMap.handleDeleteClick.
  if (hasReferences && !isProtectionFlagSupportAvailable(freshCache)) {
    throw new Error(
      'Удаление ключей запрещено: нативная семантика lock/favorite недоступна (guard)',
    );
  }

  for (const entry of deletions) {
    if (!DELETABLE_TYPES.has(entry.type)) {
      throw new Error(`Удаление предметов типа ${entry.type} запрещено`);
    }
    if (entry.type === ITEM_TYPE_REFERENCE) {
      if (entry.pointGuid === undefined) {
        throw new Error(
          `Ключ ${entry.guid} без pointGuid не может быть удалён (guard lock/favorite)`,
        );
      }
      if (freshProtectedPointGuids.has(entry.pointGuid)) {
        throw new Error(
          `Ключ от заблокированной или избранной точки ${entry.pointGuid} не может быть удалён (guard lock/favorite)`,
        );
      }
    }
  }

  const grouped = groupByType(deletions);
  let lastTotal: number | null = null;

  for (const [type, group] of grouped) {
    const response = await fetch('/api/inventory', {
      method: 'DELETE',
      headers: buildAuthHeaders(),
      body: JSON.stringify({ selection: group.selection, tab: type }),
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
    options?.onGroupDeleted?.(group.entries, total);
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

  const deletedByGuid = new Map<string, number>();
  for (const entry of deletions) {
    deletedByGuid.set(entry.guid, (deletedByGuid.get(entry.guid) ?? 0) + entry.amount);
  }
  const seenDeletedGuids = new Set<string>();

  /*
   * Не фильтруем кэш через isInventoryItem: игра добавляет новые типы предметов
   * (например, t=5/6/7), и отсев неизвестных записей стирает их из локального
   * кэша до следующего полного обновления инвентаря.
   */
  const remaining: unknown[] = [];
  let didChange = false;
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.g !== 'string' || typeof item.a !== 'number') {
      remaining.push(item);
      continue;
    }
    const deletedAmount = deletedByGuid.get(item.g);
    if (deletedAmount !== undefined) {
      seenDeletedGuids.add(item.g);
      const nextAmount = item.a - deletedAmount;
      appliedMaxRemainingByGuid?.set(item.g, Math.max(0, nextAmount));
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
    const maxRemaining = appliedMaxRemainingByGuid?.get(item.g);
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
    for (const guid of deletedByGuid.keys()) {
      if (!seenDeletedGuids.has(guid)) {
        appliedMaxRemainingByGuid.set(guid, 0);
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
