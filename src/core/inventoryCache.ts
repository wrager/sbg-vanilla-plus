import type { IInventoryReference, IInventoryReferenceFull } from './inventoryTypes';
import { isInventoryReference, isInventoryReferenceFull, MARK_FLAG_BITS } from './inventoryTypes';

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

/**
 * Базовая агрегация per-point по битовой маске флага `f`. Не экспортируется:
 * публичные обёртки фиксируют доменные маски, а единая точка проверки
 * `typeof item.f !== 'number'` и `isInventoryReference` исключает рассинхрон
 * между масками (включая `f: null` в SBG 0.7.2 и отсутствие `f` на 0.6.0).
 */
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
  // TypeScript не выводит literal-тип из побитового OR; приведение безопасно:
  // 0b01 | 0b10 = 0b11 = 3, входит в FlagMask.
  const protectionMask = (MARK_FLAG_BITS.favorite | MARK_FLAG_BITS.locked) as FlagMask;
  return buildPointGuidsByFlagMask(items, protectionMask);
}

/**
 * Можно ли полагаться на поле `f` стопок для защиты ключей. Поле появилось в
 * SBG 0.6.1 (в 0.7.2 неотмеченные стопки приходят с `f: null`, а не 0); на
 * 0.6.0 поля нет (`undefined`), и удаление прошло бы вслепую.
 *
 * Проверка через `every`: ВСЕ реф-стопки должны иметь поле `f` (число или null),
 * чтобы исключить удаление на mix-кэше. Для пустого набора рефов возвращает false.
 */
export function isProtectionFlagSupportAvailable(items: readonly unknown[]): boolean {
  const refStacks = items.filter(isInventoryReference);
  if (refStacks.length === 0) return false;
  return refStacks.every((item) => item.f !== undefined);
}

/**
 * Возвращает GUID точек, у которых хотя бы одна стопка ключей помечена
 * флагом favorite (бит 0 поля `f`).
 */
export function buildFavoritedPointGuids(items: readonly unknown[]): Set<string> {
  return buildPointGuidsByFlagMask(items, MARK_FLAG_BITS.favorite);
}
