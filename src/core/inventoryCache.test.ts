import {
  INVENTORY_CACHE_KEY,
  readInventoryCache,
  readValidatedInventoryCache,
  readInventoryReferences,
  readFullInventoryReferences,
  areReferenceStacksDeletable,
  buildLockedPointGuids,
  buildFavoritedPointGuids,
  buildProtectedPointGuids,
  isProtectionFlagSupportAvailable,
  isReferenceProtectionBlocked,
} from './inventoryCache';
import { ITEM_TYPE_REFERENCE, ITEM_TYPE_CORE } from './gameConstants';
import type { IInventoryItem } from './inventoryTypes';
import { isInventoryReference } from './inventoryTypes';

beforeEach(() => {
  localStorage.clear();
});

describe('INVENTORY_CACHE_KEY', () => {
  it('equals "inventory-cache"', () => {
    expect(INVENTORY_CACHE_KEY).toBe('inventory-cache');
  });
});

describe('readInventoryCache', () => {
  it('returns empty array when key is missing', () => {
    expect(readInventoryCache()).toEqual([]);
  });

  it('returns empty array for invalid JSON', () => {
    localStorage.setItem(INVENTORY_CACHE_KEY, '{broken');
    expect(readInventoryCache()).toEqual([]);
  });

  it('returns empty array when value is not an array', () => {
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify({ key: 'value' }));
    expect(readInventoryCache()).toEqual([]);
  });

  it('returns parsed array as-is', () => {
    const items = [{ t: 1 }, { t: 2 }, 'garbage'];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));
    expect(readInventoryCache()).toEqual(items);
  });

  it('returns empty array for empty string', () => {
    localStorage.setItem(INVENTORY_CACHE_KEY, '');
    expect(readInventoryCache()).toEqual([]);
  });
});

describe('readValidatedInventoryCache', () => {
  it('returns null when key is missing or empty', () => {
    expect(readValidatedInventoryCache()).toBeNull();
    localStorage.setItem(INVENTORY_CACHE_KEY, '');
    expect(readValidatedInventoryCache()).toBeNull();
  });

  it('returns null for invalid JSON or non-array values', () => {
    localStorage.setItem(INVENTORY_CACHE_KEY, '{broken');
    expect(readValidatedInventoryCache()).toBeNull();
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify({ items: [] }));
    expect(readValidatedInventoryCache()).toBeNull();
    localStorage.setItem(INVENTORY_CACHE_KEY, 'null');
    expect(readValidatedInventoryCache()).toBeNull();
  });

  it('returns array for valid empty and non-empty JSON arrays', () => {
    localStorage.setItem(INVENTORY_CACHE_KEY, '[]');
    expect(readValidatedInventoryCache()).toEqual([]);
    const items = [{ g: 'c1', t: 1, l: 1, a: 2 }];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));
    expect(readValidatedInventoryCache()).toEqual(items);
  });
});

describe('readInventoryReferences', () => {
  it('returns only references from cache', () => {
    const items = [
      { g: 'core1', t: ITEM_TYPE_CORE, l: 5, a: 10 },
      { g: 'ref1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2 },
      { g: 'ref2', t: ITEM_TYPE_REFERENCE, l: 'point-b', a: 3 },
    ];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));

    const result = readInventoryReferences();
    expect(result).toHaveLength(2);
    expect(result[0].g).toBe('ref1');
    expect(result[1].g).toBe('ref2');
  });

  it('returns empty array when no references', () => {
    const items = [{ g: 'core1', t: ITEM_TYPE_CORE, l: 5, a: 10 }];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));
    expect(readInventoryReferences()).toEqual([]);
  });

  it('returns empty array when cache is empty', () => {
    expect(readInventoryReferences()).toEqual([]);
  });

  it('includes references with f: null', () => {
    const items = [
      { g: 'ref-null', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: null },
      { g: 'ref-locked', t: ITEM_TYPE_REFERENCE, l: 'point-b', a: 3, f: 2 },
    ];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));

    const result = readInventoryReferences();
    expect(result).toHaveLength(2);
    expect(result.map((item) => item.g)).toEqual(['ref-null', 'ref-locked']);
  });
});

describe('readFullInventoryReferences', () => {
  it('returns only full references with coordinates and title', () => {
    const items = [
      { g: 'ref1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2 },
      { g: 'ref2', t: ITEM_TYPE_REFERENCE, l: 'point-b', a: 3, c: [55.7, 37.6], ti: 'Title' },
    ];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));

    const result = readFullInventoryReferences();
    expect(result).toHaveLength(1);
    expect(result[0].g).toBe('ref2');
    expect(result[0].ti).toBe('Title');
  });

  it('returns empty array when no full references', () => {
    const items = [{ g: 'ref1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2 }];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));
    expect(readFullInventoryReferences()).toEqual([]);
  });

  it('includes full references with f: null', () => {
    const items = [
      {
        g: 'ref-null',
        t: ITEM_TYPE_REFERENCE,
        l: 'point-a',
        a: 4,
        c: [55.7, 37.6],
        ti: 'Point Null',
        f: null,
      },
    ];
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(items));

    const result = readFullInventoryReferences();
    expect(result).toHaveLength(1);
    expect(result[0].g).toBe('ref-null');
    expect(result[0].f).toBeNull();
  });
});

function ref(g: string, point: string, amount: number, f?: number): IInventoryItem {
  const item: { g: string; t: number; l: string; a: number; f?: number } = {
    g,
    t: ITEM_TYPE_REFERENCE,
    l: point,
    a: amount,
  };
  if (f !== undefined) item.f = f;
  return item as IInventoryItem;
}

describe('buildLockedPointGuids', () => {
  it('returns empty set when no items', () => {
    expect(buildLockedPointGuids([])).toEqual(new Set());
  });

  it('skips items without f field', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2 }];
    expect(buildLockedPointGuids(items)).toEqual(new Set());
  });

  it('skips items with f bit 1 unset', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b00 }];
    expect(buildLockedPointGuids(items)).toEqual(new Set());
  });

  it('includes points with f bit 1 set (locked)', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b10 }];
    expect(buildLockedPointGuids(items)).toEqual(new Set(['point-a']));
  });

  it('includes points with both bits set', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b11 }];
    expect(buildLockedPointGuids(items)).toEqual(new Set(['point-a']));
  });

  it('does not include points with only favorite bit', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b01 }];
    expect(buildLockedPointGuids(items)).toEqual(new Set());
  });

  it('per-point aggregation: one locked stack => entire point locked', () => {
    const items = [ref('stack-a', 'p1', 3, 0b10), ref('stack-b', 'p1', 2, 0)];
    expect([...buildLockedPointGuids(items)]).toEqual(['p1']);
  });

  it('skips f: null and collects f: 2 and f: 3', () => {
    const items = [
      { g: 'r-null', t: ITEM_TYPE_REFERENCE, l: 'p-null', a: 2, f: null },
      { g: 'r-fav', t: ITEM_TYPE_REFERENCE, l: 'p-fav', a: 2, f: 1 },
      { g: 'r-lock', t: ITEM_TYPE_REFERENCE, l: 'p-lock', a: 2, f: 2 },
      { g: 'r-both', t: ITEM_TYPE_REFERENCE, l: 'p-both', a: 2, f: 3 },
    ];
    expect(buildLockedPointGuids(items)).toEqual(new Set(['p-lock', 'p-both']));
  });
});

describe('buildFavoritedPointGuids', () => {
  it('returns empty set when no items', () => {
    expect(buildFavoritedPointGuids([])).toEqual(new Set());
  });

  it('skips items without f field', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2 }];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set());
  });

  it('skips items with f bit 0 unset', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b00 }];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set());
  });

  it('includes points with f bit 0 set (favorited)', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b01 }];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set(['point-a']));
  });

  it('includes points with both bits set', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b11 }];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set(['point-a']));
  });

  it('does not include points with only locked bit', () => {
    const items = [{ g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b10 }];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set());
  });

  it('aggregates per-point when multiple stacks (any fav stack flags the point)', () => {
    const items = [
      { g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 2, f: 0b00 },
      { g: 'r2', t: ITEM_TYPE_REFERENCE, l: 'point-a', a: 3, f: 0b01 },
    ];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set(['point-a']));
  });

  it('skips f: null and collects f: 1 and f: 3', () => {
    const items = [
      { g: 'r-null', t: ITEM_TYPE_REFERENCE, l: 'p-null', a: 2, f: null },
      { g: 'r-fav', t: ITEM_TYPE_REFERENCE, l: 'p-fav', a: 2, f: 1 },
      { g: 'r-lock', t: ITEM_TYPE_REFERENCE, l: 'p-lock', a: 2, f: 2 },
      { g: 'r-both', t: ITEM_TYPE_REFERENCE, l: 'p-both', a: 2, f: 3 },
    ];
    expect(buildFavoritedPointGuids(items)).toEqual(new Set(['p-fav', 'p-both']));
  });
});

describe('buildProtectedPointGuids', () => {
  test('empty inventory: empty Set', () => {
    expect(buildProtectedPointGuids([]).size).toBe(0);
  });

  test('защищает точку fail-closed при отсутствии f или любом значении кроме 0 и null', () => {
    const items = [
      ref('s-undef', 'p-undef', 5),
      { g: 's-4', t: ITEM_TYPE_REFERENCE, l: 'p-4', a: 2, f: 4 },
      { g: 's-6', t: ITEM_TYPE_REFERENCE, l: 'p-6', a: 2, f: 6 },
      { g: 's-str', t: ITEM_TYPE_REFERENCE, l: 'p-str', a: 2, f: 'lock' },
      { g: 's-obj', t: ITEM_TYPE_REFERENCE, l: 'p-obj', a: 2, f: { locked: true } },
      { g: 's-open', t: ITEM_TYPE_REFERENCE, l: 'p-open', a: 2, f: null },
    ];
    expect(buildProtectedPointGuids(items)).toEqual(
      new Set(['p-undef', 'p-4', 'p-6', 'p-str', 'p-obj']),
    );
  });

  test('отклоняет NaN и Infinity в количестве ключей isInventoryReference', () => {
    expect(isInventoryReference({ g: 's1', t: 3, l: 'p1', a: Number.NaN, f: null })).toBe(false);
    expect(
      isInventoryReference({ g: 's2', t: 3, l: 'p1', a: Number.POSITIVE_INFINITY, f: null }),
    ).toBe(false);
  });

  test('lock-flag (bit 1) protects', () => {
    const items = [ref('s1', 'p1', 5, 0b10)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('favorite-flag (bit 0) protects', () => {
    const items = [ref('s1', 'p1', 5, 0b01)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('lock + favorite (bits 0 and 1) - point is protected', () => {
    const items = [ref('s1', 'p1', 5, 0b11)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('per-point aggregation: one locked stack => entire point protected', () => {
    const items = [ref('stack-a', 'p1', 3, 0b10), ref('stack-b', 'p1', 2, 0)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('per-point aggregation: one favorite stack => entire point protected', () => {
    const items = [ref('stack-a', 'p1', 3, 0b01), ref('stack-b', 'p1', 2, 0)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('per-point aggregation: mixed stacks (one favorite, one lock) - point protected once', () => {
    const items = [ref('stack-a', 'p1', 3, 0b01), ref('stack-b', 'p1', 2, 0b10)];
    expect([...buildProtectedPointGuids(items)]).toEqual(['p1']);
  });

  test('different points are protected independently', () => {
    const items = [
      ref('s1', 'p-lock', 3, 0b10),
      ref('s2', 'p-fav', 2, 0b01),
      ref('s3', 'p-open', 4, 0),
    ];
    expect(buildProtectedPointGuids(items)).toEqual(new Set(['p-lock', 'p-fav']));
  });

  test('f=0 does not protect', () => {
    const items = [ref('s1', 'p1', 5, 0)];
    expect(buildProtectedPointGuids(items).size).toBe(0);
  });

  test('ignores non-refs (cores/cats), even if they have a similar field', () => {
    const core = { g: 'c1', t: ITEM_TYPE_CORE, l: 5, a: 10, f: 0b11 };
    expect(buildProtectedPointGuids([core]).size).toBe(0);
  });

  test('skips f: null and collects f: 1, 2, 3', () => {
    const items = [
      { g: 'r-null', t: ITEM_TYPE_REFERENCE, l: 'p-null', a: 2, f: null },
      { g: 'r-fav', t: ITEM_TYPE_REFERENCE, l: 'p-fav', a: 2, f: 1 },
      { g: 'r-lock', t: ITEM_TYPE_REFERENCE, l: 'p-lock', a: 2, f: 2 },
      { g: 'r-both', t: ITEM_TYPE_REFERENCE, l: 'p-both', a: 2, f: 3 },
    ];
    expect(buildProtectedPointGuids(items)).toEqual(new Set(['p-fav', 'p-lock', 'p-both']));
  });
});

describe('isProtectionFlagSupportAvailable', () => {
  test.each([4, -1, 'lock', { locked: true }])(
    'отклоняет незнакомую отметку %p в сыром кэше',
    (flag) => {
      const items = [
        ref('open', 'point-a', 5, 0),
        { g: 'changed', t: 3, l: 'point-a', a: 2, f: flag },
      ];
      expect(isProtectionFlagSupportAvailable(items)).toBe(false);
    },
  );

  test('сырая запись ключа с изменившейся схемой блокирует защиту', () => {
    const items = [
      ref('open', 'point-a', 5, 0),
      { g: 'changed', t: 3, l: { guid: 'point-a' }, a: 2, f: 2 },
    ];
    expect(isProtectionFlagSupportAvailable(items)).toBe(false);
  });

  test.each([null, 'raw', [3, 'guid'], { g: 'x', a: 1 }])(
    'необъектная или бестиповая запись %p рядом с валидным ключом блокирует защиту',
    (malformed) => {
      const items = [ref('open', 'point-a', 5, 0), malformed];
      expect(isProtectionFlagSupportAvailable(items)).toBe(false);
    },
  );

  test('неизвестный старший бит сохраняет чтение известных битов lock и favorite, но блокирует удаление', () => {
    const item = { g: 'ref', t: 3, l: 'point-a', a: 2, c: [30, 50], ti: 'Тестовая точка', f: 7 };
    localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify([item]));

    expect(readFullInventoryReferences()).toEqual([item]);
    expect(buildLockedPointGuids([item])).toEqual(new Set(['point-a']));
    expect(buildFavoritedPointGuids([item])).toEqual(new Set(['point-a']));
    expect(buildProtectedPointGuids([item])).toEqual(new Set(['point-a']));
    expect(isProtectionFlagSupportAvailable([item])).toBe(false);
  });

  test('empty ref set: false (no evidence)', () => {
    expect(isProtectionFlagSupportAvailable([])).toBe(false);
  });

  test('all stacks without f field (0.6.0): false', () => {
    const items = [ref('s1', 'p1', 5), ref('s2', 'p2', 3)];
    expect(isProtectionFlagSupportAvailable(items)).toBe(false);
  });

  test('all stacks with f field (0.6.1+): true', () => {
    const items = [ref('s1', 'p1', 5, 0), ref('s2', 'p2', 3, 0b10)];
    expect(isProtectionFlagSupportAvailable(items)).toBe(true);
  });

  test('mix-cache (some with f, some without): false - blocks entirely', () => {
    const items = [ref('s1', 'p1', 5, 0), ref('s2', 'p2', 3)];
    expect(isProtectionFlagSupportAvailable(items)).toBe(false);
  });

  test('ignores non-refs when counting: set without ref stacks -> false', () => {
    const core = { g: 'c1', t: ITEM_TYPE_CORE, l: 1, a: 10, f: 0b11 };
    expect(isProtectionFlagSupportAvailable([core])).toBe(false);
  });

  test('all stacks with f: null (SBG 0.7.2): true', () => {
    const items = [
      { g: 's1', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 5, f: null },
      { g: 's2', t: ITEM_TYPE_REFERENCE, l: 'p2', a: 3, f: null },
    ];
    expect(isProtectionFlagSupportAvailable(items)).toBe(true);
  });

  test('mix f: null + f: 1/2/3 (SBG 0.7.2): true', () => {
    const items = [
      { g: 's1', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 5, f: null },
      { g: 's2', t: ITEM_TYPE_REFERENCE, l: 'p2', a: 3, f: 1 },
      { g: 's3', t: ITEM_TYPE_REFERENCE, l: 'p3', a: 2, f: 2 },
      { g: 's4', t: ITEM_TYPE_REFERENCE, l: 'p4', a: 1, f: 3 },
    ];
    expect(isProtectionFlagSupportAvailable(items)).toBe(true);
  });

  test('mix f: null + missing f (undefined): false', () => {
    const items = [
      { g: 's1', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 5, f: null },
      { g: 's2', t: ITEM_TYPE_REFERENCE, l: 'p2', a: 3 },
    ];
    expect(isProtectionFlagSupportAvailable(items)).toBe(false);
  });
});

describe('isReferenceProtectionBlocked', () => {
  test('возвращает false для пустого массива, валидных не-ключей и валидных ключей', () => {
    expect(isReferenceProtectionBlocked([])).toBe(false);
    expect(
      isReferenceProtectionBlocked([
        { g: 'c1', t: 1, l: 1, a: 1 },
        { g: 'k1', t: 2, l: 2, a: 1 },
        { g: 'b1', t: 4, l: 0, a: 1 },
        { g: 's5', t: 5, l: 1, a: 1 },
        { g: 's6', t: 6, l: 1, a: 1 },
        { g: 's7', t: 7, l: 1, a: 1 },
        { g: 's99', t: 99, l: 1, a: 1 },
      ]),
    ).toBe(false);
    expect(
      isReferenceProtectionBlocked([
        { g: 'r1', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1, f: null },
        { g: 'r2', t: ITEM_TYPE_REFERENCE, l: 'p2', a: 2, f: 3 },
      ]),
    ).toBe(false);
  });

  test.each([
    null,
    'raw',
    [3, 'guid'],
    { g: 'no-type', a: 1 },
    { g: 'str-type', t: '3', a: 1 },
    { g: 'nan-type', t: Number.NaN, a: 1 },
    { g: 'missing-f', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1 },
    { g: 'unknown-int', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1, f: 4 },
    { g: 'overflow-int', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1, f: 2 ** 32 },
    { g: 'string-f', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1, f: 'lock' },
    { g: 'obj-f', t: ITEM_TYPE_REFERENCE, l: 'p1', a: 1, f: { locked: true } },
    { g: 'nan-a', t: ITEM_TYPE_REFERENCE, l: 'p1', a: Number.NaN, f: null },
  ])('возвращает true при нераспознанной записи %p', (entry) => {
    expect(isReferenceProtectionBlocked([{ g: 'c1', t: 1, l: 1, a: 1 }, entry])).toBe(true);
  });
});

describe('areReferenceStacksDeletable', () => {
  test('отклоняет пустой список GUID, дубликаты GUID, подмену точки и защищённые точки', () => {
    const validCache = [
      { g: 'r-open', t: ITEM_TYPE_REFERENCE, l: 'p-open', a: 4, f: null },
      { g: 'r-open-2', t: ITEM_TYPE_REFERENCE, l: 'p-locked', a: 3, f: null },
      { g: 'r-lock', t: ITEM_TYPE_REFERENCE, l: 'p-locked', a: 1, f: 2 },
    ];
    expect(areReferenceStacksDeletable(validCache, [])).toBe(false);
    expect(
      areReferenceStacksDeletable(validCache, ['r-open'], new Map([['r-open', 'p-other']])),
    ).toBe(false);
    expect(
      areReferenceStacksDeletable(validCache, ['r-lock'], new Map([['r-lock', 'p-locked']])),
    ).toBe(false);
    expect(
      areReferenceStacksDeletable(validCache, ['r-open-2'], new Map([['r-open-2', 'p-locked']])),
    ).toBe(false);
    expect(
      areReferenceStacksDeletable(validCache, ['r-open'], new Map([['r-open', 'p-open']])),
    ).toBe(true);

    const duplicateGuidCache = [
      { g: 'dup', t: ITEM_TYPE_REFERENCE, l: 'p-1', a: 1, f: null },
      { g: 'dup', t: ITEM_TYPE_REFERENCE, l: 'p-1', a: 2, f: null },
    ];
    expect(areReferenceStacksDeletable(duplicateGuidCache, ['dup'])).toBe(false);
  });
});

describe('синтетические снимки форматов inventory-cache', () => {
  test('на формате 0.6.0 без поля f блокирует удаление ключей и удерживает точки', () => {
    const legacy060 = [
      { g: 'core-1', t: 1, l: 1, a: 5 },
      { g: 'key-1', t: 3, l: 'point-1', a: 2, c: [10, 20], ti: 'Legacy Point' },
    ];
    expect(isProtectionFlagSupportAvailable(legacy060)).toBe(false);
    expect(isReferenceProtectionBlocked(legacy060)).toBe(true);
    expect([...buildProtectedPointGuids(legacy060)]).toEqual(['point-1']);
    expect(areReferenceStacksDeletable(legacy060, ['key-1'])).toBe(false);
  });

  test.each([
    {
      version: '0.6.1',
      items: [
        { g: 'core-1', t: 1, l: 1, a: 3 },
        { g: 'key-1', t: 3, l: 'point-1', a: 2, c: [10, 20], ti: 'Тестовая точка 1', f: 0 },
        { g: 'key-2', t: 3, l: 'point-1', a: 1, c: [10, 20], ti: 'Тестовая точка 1', f: 1 },
      ],
      deletable: [],
      protectedPoints: ['point-1'],
    },
    {
      version: '0.7.1',
      items: [
        { g: 'cat-1', t: 2, l: 2, a: 4 },
        { g: 'key-1', t: 3, l: 'point-1', a: 6, c: [10, 20], ti: 'Тестовая точка 1', f: 0 },
        { g: 'key-2', t: 3, l: 'point-2', a: 1, c: [11, 21], ti: 'Тестовая точка 2', f: 2 },
      ],
      deletable: ['key-1'],
      protectedPoints: ['point-2'],
    },
    {
      version: '0.7.2',
      items: [
        { g: 'core-5', t: 1, l: 5, a: 12 },
        { g: 'cat-3', t: 2, l: 3, a: 4 },
        { g: 'broom-1', t: 4, l: 0, a: 1 },
        { g: 'eraser-1', t: 5, l: 1, a: 2 },
        { g: 'special-6', t: 6, l: 1, a: 2 },
        { g: 'special-7', t: 7, l: 2, a: 1 },
        { g: 'key-1', t: 3, l: 'point-1', a: 4, c: [10, 20], ti: 'Тестовая точка 1', f: null },
        { g: 'key-2', t: 3, l: 'point-2', a: 3, c: [11, 21], ti: 'Тестовая точка 2', f: 3 },
        { g: 'key-3', t: 3, l: 'point-2', a: 2, c: [11, 21], ti: 'Тестовая точка 2', f: null },
      ],
      deletable: ['key-1'],
      protectedPoints: ['point-2'],
    },
  ])(
    'распознаёт отметки версии $version и сохраняет все записи',
    ({ items, deletable, protectedPoints }) => {
      const cache = JSON.stringify(items);
      localStorage.setItem(INVENTORY_CACHE_KEY, cache);
      const rawItems = readInventoryCache();

      expect(rawItems).toEqual(items);
      expect(isProtectionFlagSupportAvailable(rawItems)).toBe(true);
      expect([...buildProtectedPointGuids(rawItems)]).toEqual(protectedPoints);
      expect(
        readFullInventoryReferences()
          .filter((item) => areReferenceStacksDeletable(rawItems, [item.g]))
          .map((item) => item.g),
      ).toEqual(deletable);
      expect(localStorage.getItem(INVENTORY_CACHE_KEY)).toBe(cache);
    },
  );
});

describe('обезличенный снимок реального inventory-cache', () => {
  test('распознаёт реальную структуру кэша SBG 0.7.3 без ложной блокировки и сохраняет все записи', () => {
    const live073Snapshot = [
      { g: 'id-1-len16', t: 4, l: 3, a: 49 },
      { g: 'id-2-len16', t: 1, l: 6, a: 4 },
      { g: 'id-3-len16', t: 6, l: 6, a: 1 },
      { g: 'id-4-len16', t: 2, l: 6, a: 1 },
      { g: 'id-5-len16', t: 1, l: 7, a: 24 },
      { g: 'id-6-len16', t: 2, l: 7, a: 7 },
      {
        g: 'id-7-len16',
        t: 3,
        l: 'pt-1-len16',
        ti: 'Point 1',
        c: [37.6183, 55.7568],
        a: 2,
        f: null,
      },
      {
        g: 'id-8-len16',
        t: 3,
        l: 'pt-2-len16',
        ti: 'Point 2',
        c: [37.6193, 55.7578],
        a: 1,
        f: null,
      },
      {
        g: 'id-9-len16',
        t: 3,
        l: 'pt-3-len16',
        ti: 'Point 3',
        c: [37.6203, 55.7588],
        a: 3,
        f: 1,
      },
      {
        g: 'id-10-len16',
        t: 3,
        l: 'pt-4-len16',
        ti: 'Point 4',
        c: [37.6213, 55.7598],
        a: 1,
        f: 1,
      },
      {
        g: 'id-11-len16',
        t: 3,
        l: 'pt-5-len16',
        ti: 'Point 5',
        c: [37.6223, 55.7608],
        a: 1,
        f: 3,
      },
      {
        g: 'id-12-len16',
        t: 3,
        l: 'pt-6-len16',
        ti: 'Point 6',
        c: [37.6233, 55.7618],
        a: 1,
        f: 3,
      },
    ];

    const cache = JSON.stringify(live073Snapshot);
    localStorage.setItem(INVENTORY_CACHE_KEY, cache);
    const rawItems = readValidatedInventoryCache();

    expect(rawItems).toEqual(live073Snapshot);
    expect(isReferenceProtectionBlocked(live073Snapshot)).toBe(false);
    expect(isProtectionFlagSupportAvailable(live073Snapshot)).toBe(true);
    expect([...buildProtectedPointGuids(live073Snapshot)]).toEqual([
      'pt-3-len16',
      'pt-4-len16',
      'pt-5-len16',
      'pt-6-len16',
    ]);
    expect([...buildFavoritedPointGuids(live073Snapshot)]).toEqual([
      'pt-3-len16',
      'pt-4-len16',
      'pt-5-len16',
      'pt-6-len16',
    ]);
    expect([...buildLockedPointGuids(live073Snapshot)]).toEqual(['pt-5-len16', 'pt-6-len16']);
    expect(
      readFullInventoryReferences()
        .filter((item) => areReferenceStacksDeletable(live073Snapshot, [item.g]))
        .map((item) => item.g),
    ).toEqual(['id-7-len16', 'id-8-len16']);
    expect(
      areReferenceStacksDeletable(
        live073Snapshot,
        ['id-7-len16', 'id-8-len16'],
        new Map([
          ['id-7-len16', 'pt-1-len16'],
          ['id-8-len16', 'pt-2-len16'],
        ]),
      ),
    ).toBe(true);
    expect(localStorage.getItem(INVENTORY_CACHE_KEY)).toBe(cache);
  });
});
