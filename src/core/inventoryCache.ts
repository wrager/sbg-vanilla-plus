import type { IInventoryReference, IInventoryReferenceFull } from './inventoryTypes';
import {
  isInventoryReference,
  isInventoryReferenceFull,
  isKnownReferenceProtectionFlag,
  MARK_FLAG_BITS,
} from './inventoryTypes';
import { ITEM_TYPE_REFERENCE } from './gameConstants';
import { isRecord } from './isRecord';

/**
 * Допустимые значения битовой маски для фильтрации по полю `f`:
 * 1 (favorite), 2 (locked), 3 (favorite | locked).
 */
type FlagMask = 1 | 2 | 3;

export const INVENTORY_CACHE_KEY = 'inventory-cache';

/** Читает и парсит inventory-cache из localStorage. Возвращает пустой массив при ошибке. */
export function readInventoryCache(): unknown[] {
  const raw = localStorage.getItem(INVENTORY_CACHE_KEY);
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed;
}

/** Возвращает ключи (refs) из inventory-cache с базовыми полями. */
export function readInventoryReferences(): IInventoryReference[] {
  return readInventoryCache().filter(isInventoryReference);
}

/** Возвращает ключи (refs) из inventory-cache с полными данными (координаты, название). */
export function readFullInventoryReferences(): IInventoryReferenceFull[] {
  return readInventoryCache().filter(isInventoryReferenceFull);
}

function buildPointGuidsByFlagMask(items: readonly unknown[], mask: FlagMask): Set<string> {
  const result = new Set<string>();
  for (const item of items) {
    if (!isInventoryReference(item)) continue;
    if (!isKnownReferenceProtectionFlag(item.f) || item.f === null) continue;
    if ((item.f & mask) === 0) continue;
    result.add(item.l);
  }
  return result;
}

/**
 * Возвращает GUID'ы точек, у которых хотя бы одна стопка ключей помечена
 * флагом lock (бит 1 поля `f`, refs/game/script.js:3405). Стопки - деталь
 * хранения; в UI игрок видит точку, и lock-семантика пользователю «заблокировать
 * ключи этой точки от удаления». Поэтому агрегируем per-point: одна locked
 * стопка - вся точка удерживается от удаления.
 *
 * Используется для логики миграции legacy SVP/CUI-избранных в нативный lock
 * (`favoritesMigration/migrationApi.ts`), где нужен именно lock-бит, а не
 * «удерживается от удаления». Для логики удержания от удаления есть
 * `buildProtectedPointGuids` (ниже): она ловит и lock, и favorite.
 */
export function buildLockedPointGuids(items: readonly unknown[]): Set<string> {
  return buildPointGuidsByFlagMask(items, MARK_FLAG_BITS.locked);
}

/**
 * Возвращает GUID'ы точек, удерживаемых от удаления: хотя бы одна стопка ключей
 * помечена флагом lock (бит 1) ИЛИ favorite (бит 0) поля `f`. Семантика
 * пользователю едина: «эту точку я отметил - её ключи не удалять автоочисткой
 * и не удалять через viewer refsOnMap». Lock в SBG 0.6.1 - явный замочек,
 * favorite - звёздочка; оба знака пользователь ставит сам, и оба означают
 * «не трогать».
 *
 * Per-point агрегация та же, что и у `buildLockedPointGuids`: одна
 * стопка с замочком или звёздочкой - вся точка удерживается. Игрок видит точку, не стопку.
 */
export function buildProtectedPointGuids(items: readonly unknown[]): Set<string> {
  return buildPointGuidsByFlagMask(items, 0b11);
}

/**
 * Принимает сырой кэш. После фильтрации сломанная запись с отметкой может
 * исчезнуть, оставив для той же точки только ключи без отметок.
 */
export function isProtectionFlagSupportAvailable(items: readonly unknown[]): boolean {
  let hasReferences = false;
  for (const item of items) {
    if (!isRecord(item) || typeof item.t !== 'number') return false;
    if (item.t !== ITEM_TYPE_REFERENCE) continue;
    if (!isInventoryReference(item) || !isKnownReferenceProtectionFlag(item.f)) return false;
    hasReferences = true;
  }
  return hasReferences;
}

export function hasRawReferenceOrMalformedEntry(items: readonly unknown[]): boolean {
  return items.some(
    (item) => !isRecord(item) || typeof item.t !== 'number' || item.t === ITEM_TYPE_REFERENCE,
  );
}

export function areReferenceStacksDeletable(
  items: readonly unknown[],
  guids: readonly string[],
  pointGuids?: ReadonlyMap<string, string>,
): boolean {
  if (guids.length === 0 || !isProtectionFlagSupportAvailable(items)) return false;

  const protectedPoints = buildProtectedPointGuids(items);
  const referencesByGuid = new Map<string, IInventoryReference | null>();
  for (const item of items) {
    if (!isInventoryReference(item)) continue;
    referencesByGuid.set(item.g, referencesByGuid.has(item.g) ? null : item);
  }

  return guids.every((guid) => {
    const reference = referencesByGuid.get(guid);
    return (
      reference != null &&
      (pointGuids === undefined || pointGuids.get(guid) === reference.l) &&
      (reference.f === null || reference.f === 0) &&
      !protectedPoints.has(reference.l)
    );
  });
}

/**
 * Возвращает GUID точек, у которых хотя бы одна стопка ключей помечена
 * флагом favorite (бит 0 поля `f`).
 */
export function buildFavoritedPointGuids(items: readonly unknown[]): Set<string> {
  return buildPointGuidsByFlagMask(items, MARK_FLAG_BITS.favorite);
}
