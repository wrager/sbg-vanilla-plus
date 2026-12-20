import {
  ITEM_TYPE_CORE,
  ITEM_TYPE_CATALYSER,
  ITEM_TYPE_REFERENCE,
  ITEM_TYPE_BROOM,
} from './gameConstants';
import { isRecord } from './isRecord';

export interface IInventoryCore {
  g: string;
  t: typeof ITEM_TYPE_CORE;
  l: number;
  a: number;
}

export interface IInventoryCatalyser {
  g: string;
  t: typeof ITEM_TYPE_CATALYSER;
  l: number;
  a: number;
}

export interface IInventoryReference {
  g: string;
  t: typeof ITEM_TYPE_REFERENCE;
  l: string;
  a: number;
  /**
   * Bitfield-флаги от сервера в /api/inventory: бит 0 - favorite, бит 1 - locked.
   * Поле отсутствует на 0.6.0 (undefined), равно null для неотмеченных стопок в 0.7.2
   * и целому числу при наличии флагов (или 0 на 0.6.1).
   */
  f?: number | null;
}

/** Нативные флаги SBG 0.6.1, применяемые через POST /api/marks. */
export type MarkFlag = 'favorite' | 'locked';

/**
 * Биты в `IInventoryReference.f` (поле стопки в `inventory-cache`):
 * бит 0 — favorite, бит 1 — locked.
 *
 * Размещены здесь, а не в core/marksApi, чтобы core/inventoryCache мог читать
 * их без циклической зависимости (marksApi импортирует inventoryCache).
 *
 * `as const` сохраняет literal-типы (1 | 2) вместо `number`, позволяя
 * TypeScript точнее проверять использование битовых масок.
 */
export const MARK_FLAG_BITS = {
  favorite: 0b01,
  locked: 0b10,
} as const satisfies Record<MarkFlag, number>;

export function isKnownReferenceProtectionFlag(value: unknown): value is 0 | 1 | 2 | 3 | null {
  return value === null || value === 0 || value === 1 || value === 2 || value === 3;
}

/** Полные данные ключа из inventory-cache (включая координаты и название точки). */
export interface IInventoryReferenceFull extends IInventoryReference {
  c: [number, number];
  ti: string;
}

export interface IInventoryBroom {
  g: string;
  t: typeof ITEM_TYPE_BROOM;
  l: number;
  a: number;
}

export type IInventoryItem =
  IInventoryCore | IInventoryCatalyser | IInventoryReference | IInventoryBroom;

export function isInventoryCore(value: unknown): value is IInventoryCore {
  return (
    isRecord(value) &&
    typeof value.g === 'string' &&
    value.t === ITEM_TYPE_CORE &&
    typeof value.l === 'number' &&
    typeof value.a === 'number'
  );
}

export function isInventoryCatalyser(value: unknown): value is IInventoryCatalyser {
  return (
    isRecord(value) &&
    typeof value.g === 'string' &&
    value.t === ITEM_TYPE_CATALYSER &&
    typeof value.l === 'number' &&
    typeof value.a === 'number'
  );
}

export function isInventoryReference(value: unknown): value is IInventoryReference {
  if (
    !isRecord(value) ||
    typeof value.g !== 'string' ||
    value.t !== ITEM_TYPE_REFERENCE ||
    typeof value.l !== 'string' ||
    typeof value.a !== 'number' ||
    !Number.isFinite(value.a)
  ) {
    return false;
  }
  /*
   * undefined (0.6.0) и null (0.7.2, без флагов) валидны; прочие значения обязаны быть
   * целым числом: NaN/Infinity имеют typeof === 'number', но дают 0 при битовых операциях.
   */
  if (value.f !== undefined && value.f !== null && !Number.isInteger(value.f)) return false;
  return true;
}

export function isInventoryReferenceFull(value: unknown): value is IInventoryReferenceFull {
  if (!isInventoryReference(value)) return false;
  // as unknown as: после isInventoryReference TS сужает тип, Record-каст требует промежуточный unknown
  const record = value as unknown as Record<string, unknown>;
  return (
    Array.isArray(record.c) &&
    record.c.length === 2 &&
    typeof record.c[0] === 'number' &&
    typeof record.c[1] === 'number' &&
    typeof record.ti === 'string'
  );
}

export function isInventoryBroom(value: unknown): value is IInventoryBroom {
  return (
    isRecord(value) &&
    typeof value.g === 'string' &&
    value.t === ITEM_TYPE_BROOM &&
    typeof value.l === 'number' &&
    typeof value.a === 'number'
  );
}

export function isInventoryItem(value: unknown): value is IInventoryItem {
  return (
    isInventoryCore(value) ||
    isInventoryCatalyser(value) ||
    isInventoryReference(value) ||
    isInventoryBroom(value)
  );
}
