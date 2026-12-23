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

/** Читает массив inventory-cache из localStorage или возвращает null при отсутствии и ошибке парсинга. */
export function readValidatedInventoryCache(): unknown[] | null {
  const raw = localStorage.getItem(INVENTORY_CACHE_KEY);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? parsed : null;
}

/** Читает и парсит inventory-cache из localStorage. Возвращает пустой массив при ошибке. */
export function readInventoryCache(): unknown[] {
  return readValidatedInventoryCache() ?? [];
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
    if (typeof item.f !== 'number') continue;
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
 * Возвращает GUID точек, удерживаемых от удаления ключей.
 * Работает fail-closed по сырому кэшу: любая запись t=3 со строковым l и полем f,
 * отличным от 0 и null (включая незнакомые флаги и отсутствие f), защищает точку.
 */
export function buildProtectedPointGuids(items: readonly unknown[]): Set<string> {
  const result = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || item.t !== ITEM_TYPE_REFERENCE || typeof item.l !== 'string') {
      continue;
    }
    if (item.f !== 0 && item.f !== null) {
      result.add(item.l);
    }
  }
  return result;
}

type ReferenceProtectionState = 'supported' | 'empty' | 'blocked';

function inspectReferenceProtection(items: readonly unknown[]): ReferenceProtectionState {
  let hasReferences = false;
  for (const item of items) {
    if (!isRecord(item) || typeof item.t !== 'number' || !Number.isFinite(item.t)) {
      return 'blocked';
    }
    if (item.t !== ITEM_TYPE_REFERENCE) continue;
    if (!isInventoryReference(item) || !isKnownReferenceProtectionFlag(item.f)) {
      return 'blocked';
    }
    hasReferences = true;
  }
  return hasReferences ? 'supported' : 'empty';
}

/**
 * Проверяет по сырому кэшу, что в инвентаре есть ключи и у всех записей
 * распознана схема защиты замочком и звёздочкой. Возвращает false при отсутствии ключей.
 */
export function isProtectionFlagSupportAvailable(items: readonly unknown[]): boolean {
  return inspectReferenceProtection(items) === 'supported';
}

/**
 * Возвращает true, если в сыром кэше есть нераспознанная запись или ключ
 * с неизвестным форматом защиты (в отличие от простого отсутствия ключей).
 */
export function isReferenceProtectionBlocked(items: readonly unknown[]): boolean {
  return inspectReferenceProtection(items) === 'blocked';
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
