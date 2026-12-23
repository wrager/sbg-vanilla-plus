import {
  isInventoryCore,
  isInventoryCatalyser,
  isInventoryReference,
  isInventoryBroom,
  isInventoryItem,
} from '../../core/inventoryTypes';
import { parseInventoryCache } from './inventoryParser';
import * as cleanupCalculatorModule from './cleanupCalculator';
import type { ICleanupLimits } from './cleanupSettings';
import { saveCleanupSettings, defaultCleanupSettings } from './cleanupSettings';
import { inventoryCleanup, uninstallDiscoverFetchHookForTest } from './inventoryCleanup';
import { initCleanupSettingsUi, destroyCleanupSettingsUi } from './cleanupSettingsUi';
import { registerModules } from '../../core/moduleRegistry';
import * as refsHighlightSyncModule from '../../core/refsHighlightSync';
import {
  installGameVersionCapture,
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from '../../core/gameVersion';
import * as toast from '../../core/toast';
import {
  loadFavorites,
  resetForTests as resetFavoritesStoreForTests,
  setLockMigrationDone,
} from '../../core/favoritesStore';

const { shouldRunCleanup, calculateDeletions, formatDeletionSummary } = cleanupCalculatorModule;

async function seedFavoritesIdb(
  records: { guid: string; cooldown: number | null }[],
): Promise<void> {
  // Заполняет IDB CUI/favorites через прямой вызов API. Тестам нужно подставить
  // легаси-снимок без запуска CUI/нашего модуля - семя ставится напрямую.
  await loadFavorites();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('CUI');
    request.onsuccess = (): void => {
      const db = request.result;
      const tx = db.transaction('favorites', 'readwrite');
      const store = tx.objectStore('favorites');
      for (const record of records) store.put(record);
      tx.oncomplete = (): void => {
        db.close();
        resolve();
      };
      tx.onabort = (): void => {
        db.close();
        reject(tx.error ?? new Error('seed transaction aborted'));
      };
    };
    request.onerror = (): void => {
      reject(request.error ?? new Error('seed IDB open failed'));
    };
  });
}

// --- inventoryTypes ---

describe('isInventoryCore', () => {
  test('accepts valid core', () => {
    expect(isInventoryCore({ g: 'abc', t: 1, l: 5, a: 3 })).toBe(true);
  });

  test('rejects wrong type', () => {
    expect(isInventoryCore({ g: 'abc', t: 2, l: 5, a: 3 })).toBe(false);
  });

  test('rejects missing fields', () => {
    expect(isInventoryCore({ t: 1, l: 5 })).toBe(false);
  });

  test('rejects non-object', () => {
    expect(isInventoryCore('string')).toBe(false);
    expect(isInventoryCore(null)).toBe(false);
  });
});

describe('isInventoryCatalyser', () => {
  test('accepts valid catalyser', () => {
    expect(isInventoryCatalyser({ g: 'abc', t: 2, l: 7, a: 10 })).toBe(true);
  });

  test('rejects wrong type', () => {
    expect(isInventoryCatalyser({ g: 'abc', t: 1, l: 7, a: 10 })).toBe(false);
  });
});

describe('isInventoryReference', () => {
  test('accepts valid reference', () => {
    expect(isInventoryReference({ g: 'abc', t: 3, l: 'point-guid', a: 1 })).toBe(true);
  });

  test('rejects numeric l (wrong type for reference)', () => {
    expect(isInventoryReference({ g: 'abc', t: 3, l: 5, a: 1 })).toBe(false);
  });
});

describe('isInventoryBroom', () => {
  test('accepts valid broom', () => {
    expect(isInventoryBroom({ g: 'abc', t: 4, l: 0, a: 2 })).toBe(true);
  });

  test('rejects wrong type', () => {
    expect(isInventoryBroom({ g: 'abc', t: 3, l: 0, a: 2 })).toBe(false);
  });
});

describe('isInventoryItem', () => {
  test('accepts all valid types', () => {
    expect(isInventoryItem({ g: 'a', t: 1, l: 1, a: 1 })).toBe(true);
    expect(isInventoryItem({ g: 'b', t: 2, l: 2, a: 1 })).toBe(true);
    expect(isInventoryItem({ g: 'c', t: 3, l: 'p', a: 1 })).toBe(true);
    expect(isInventoryItem({ g: 'd', t: 4, l: 0, a: 1 })).toBe(true);
  });

  test('rejects unknown type', () => {
    expect(isInventoryItem({ g: 'a', t: 5, l: 1, a: 1 })).toBe(false);
  });

  test('rejects non-object', () => {
    expect(isInventoryItem(42)).toBe(false);
  });
});

// --- inventoryParser ---

describe('parseInventoryCache', () => {
  afterEach(() => {
    localStorage.removeItem('inventory-cache');
  });

  test('returns empty array when no cache', () => {
    expect(parseInventoryCache()).toEqual([]);
  });

  test('returns empty array for invalid JSON', () => {
    localStorage.setItem('inventory-cache', 'not-json');
    expect(parseInventoryCache()).toEqual([]);
  });

  test('returns empty array for non-array JSON', () => {
    localStorage.setItem('inventory-cache', '{"a":1}');
    expect(parseInventoryCache()).toEqual([]);
  });

  test('filters out invalid items', () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'valid', t: 1, l: 5, a: 3 },
        { invalid: true },
        { g: 'also-valid', t: 3, l: 'point', a: 1 },
      ]),
    );
    const result = parseInventoryCache();
    expect(result).toHaveLength(2);
    expect(result[0].g).toBe('valid');
    expect(result[1].g).toBe('also-valid');
  });

  test('parses all item types', () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'c1', t: 1, l: 3, a: 10 },
        { g: 'k1', t: 2, l: 7, a: 5 },
        { g: 'r1', t: 3, l: 'pg', a: 2 },
        { g: 'b1', t: 4, l: 0, a: 1 },
      ]),
    );
    const result = parseInventoryCache();
    expect(result).toHaveLength(4);
  });
});

// --- shouldRunCleanup ---

describe('shouldRunCleanup', () => {
  test('returns true when free slots below threshold', () => {
    expect(shouldRunCleanup(2950, 3000, 100)).toBe(true);
  });

  test('returns false when enough free slots', () => {
    expect(shouldRunCleanup(2800, 3000, 100)).toBe(false);
  });

  test('returns true when exactly at threshold', () => {
    expect(shouldRunCleanup(2901, 3000, 100)).toBe(true);
  });

  test('returns false when exactly enough free slots', () => {
    expect(shouldRunCleanup(2900, 3000, 100)).toBe(false);
  });

  test('returns true when inventory is full', () => {
    expect(shouldRunCleanup(3000, 3000, 100)).toBe(true);
  });

  test('returns true when inventory exceeds limit', () => {
    expect(shouldRunCleanup(3050, 3000, 100)).toBe(true);
  });

  test('returns false when inventory is empty', () => {
    expect(shouldRunCleanup(0, 3000, 100)).toBe(false);
  });

  test('returns false with minFreeSlots = 0 when inventory is full', () => {
    // 0 < 0 = false — очистка не нужна, инвентарь ровно на пределе
    expect(shouldRunCleanup(3000, 3000, 0)).toBe(false);
  });

  test('returns true with minFreeSlots = 0 when inventory overflows', () => {
    // -1 < 0 = true — инвентарь превышает лимит
    expect(shouldRunCleanup(3001, 3000, 0)).toBe(true);
  });

  test('returns false with minFreeSlots = 0 when any free space', () => {
    expect(shouldRunCleanup(2999, 3000, 0)).toBe(false);
  });

  test('handles event-boosted limit', () => {
    expect(shouldRunCleanup(3500, 4000, 100)).toBe(false);
    expect(shouldRunCleanup(3950, 4000, 100)).toBe(true);
  });
});

// --- calculateDeletions ---

function unlimitedLimits(): ICleanupLimits {
  const levelLimits: Record<number, number> = {};
  for (let i = 1; i <= 10; i++) levelLimits[i] = -1;
  return {
    cores: { ...levelLimits },
    catalysers: { ...levelLimits },
    referencesMode: 'off',
    referencesFastLimit: -1,
    referencesAlliedLimit: -1,
    referencesNotAlliedLimit: -1,
  };
}

describe('calculateDeletions', () => {
  test('returns empty for empty items array', () => {
    expect(calculateDeletions([], unlimitedLimits())).toEqual([]);
  });

  test('returns empty when all limits unlimited', () => {
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: 100 },
      { g: 'k1', t: 2 as const, l: 3, a: 50 },
      { g: 'r1', t: 3 as const, l: 'point', a: 200 },
      { g: 'b1', t: 4 as const, l: 0, a: 10 },
    ];
    expect(calculateDeletions(items, unlimitedLimits())).toEqual([]);
  });

  test('returns empty when within limits', () => {
    const limits = unlimitedLimits();
    limits.cores[5] = 100;
    const items = [{ g: 'c1', t: 1 as const, l: 5, a: 50 }];
    expect(calculateDeletions(items, limits)).toEqual([]);
  });

  test('returns empty when count exactly equals limit', () => {
    const limits = unlimitedLimits();
    limits.cores[5] = 10;
    const items = [{ g: 'c1', t: 1 as const, l: 5, a: 10 }];
    expect(calculateDeletions(items, limits)).toEqual([]);
  });

  // --- cores ---

  test('deletes excess cores at specific level', () => {
    const limits = unlimitedLimits();
    limits.cores[5] = 10;
    const items = [{ g: 'c1', t: 1 as const, l: 5, a: 25 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 5, amount: 15 }]);
  });

  test('deletes cores from multiple stacks FIFO', () => {
    const limits = unlimitedLimits();
    limits.cores[3] = 5;
    const items = [
      { g: 'c1', t: 1 as const, l: 3, a: 4 },
      { g: 'c2', t: 1 as const, l: 3, a: 6 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c1', type: 1, level: 3, amount: 4 },
      { guid: 'c2', type: 1, level: 3, amount: 1 },
    ]);
  });

  test('core limit does not affect other levels', () => {
    const limits = unlimitedLimits();
    limits.cores[3] = 0;
    const items = [
      { g: 'c1', t: 1 as const, l: 3, a: 10 },
      { g: 'c2', t: 1 as const, l: 5, a: 10 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 3, amount: 10 }]);
  });

  test('core limit 0 deletes all at that level', () => {
    const limits = unlimitedLimits();
    limits.cores[1] = 0;
    const items = [{ g: 'c1', t: 1 as const, l: 1, a: 20 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 1, amount: 20 }]);
  });

  test('multiple core levels with different limits', () => {
    const limits = unlimitedLimits();
    limits.cores[1] = 5;
    limits.cores[5] = 3;
    limits.cores[10] = 0;
    const items = [
      { g: 'c1', t: 1 as const, l: 1, a: 10 },
      { g: 'c5', t: 1 as const, l: 5, a: 7 },
      { g: 'c10', t: 1 as const, l: 10, a: 2 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c1', type: 1, level: 1, amount: 5 },
      { guid: 'c5', type: 1, level: 5, amount: 4 },
      { guid: 'c10', type: 1, level: 10, amount: 2 },
    ]);
  });

  test('FIFO: deletes entire first stack then partial second', () => {
    const limits = unlimitedLimits();
    limits.cores[2] = 3;
    const items = [
      { g: 'c1', t: 1 as const, l: 2, a: 5 },
      { g: 'c2', t: 1 as const, l: 2, a: 5 },
      { g: 'c3', t: 1 as const, l: 2, a: 5 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c1', type: 1, level: 2, amount: 5 },
      { guid: 'c2', type: 1, level: 2, amount: 5 },
      { guid: 'c3', type: 1, level: 2, amount: 2 },
    ]);
  });

  // --- catalysers ---

  test('deletes excess catalysers', () => {
    const limits = unlimitedLimits();
    limits.catalysers[7] = 3;
    const items = [{ g: 'k1', t: 2 as const, l: 7, a: 8 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'k1', type: 2, level: 7, amount: 5 }]);
  });

  test('catalyser limit does not affect cores at same level', () => {
    const limits = unlimitedLimits();
    limits.catalysers[5] = 0;
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: 10 },
      { g: 'k1', t: 2 as const, l: 5, a: 10 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'k1', type: 2, level: 5, amount: 10 }]);
  });

  test('catalysers FIFO across multiple stacks', () => {
    const limits = unlimitedLimits();
    limits.catalysers[3] = 2;
    const items = [
      { g: 'k1', t: 2 as const, l: 3, a: 3 },
      { g: 'k2', t: 2 as const, l: 3, a: 4 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'k1', type: 2, level: 3, amount: 3 },
      { guid: 'k2', type: 2, level: 3, amount: 2 },
    ]);
  });

  // --- references (удаление отключено до модуля «Избранные точки») ---

  test('never deletes references regardless of limit', () => {
    const limits = unlimitedLimits();
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 30 },
      { g: 'r2', t: 3 as const, l: 'p2', a: 40 },
    ];
    const result = calculateDeletions(items, limits);
    const refDeletions = result.filter((entry) => entry.type === 3);
    expect(refDeletions).toEqual([]);
  });

  test('never deletes references even with limit 0 and many stacks', () => {
    const limits = unlimitedLimits();
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 10 },
      { g: 'r2', t: 3 as const, l: 'p2', a: 10 },
      { g: 'r3', t: 3 as const, l: 'p3', a: 10 },
    ];
    const result = calculateDeletions(items, limits);
    const refDeletions = result.filter((entry) => entry.type === 3);
    expect(refDeletions).toEqual([]);
  });

  // --- mixed types ---

  test('handles mixed types with some exceeding (refs untouched)', () => {
    const limits = unlimitedLimits();
    limits.cores[1] = 5;
    limits.referencesFastLimit = 2;
    const items = [
      { g: 'c1', t: 1 as const, l: 1, a: 10 },
      { g: 'c2', t: 1 as const, l: 2, a: 10 },
      { g: 'k1', t: 2 as const, l: 5, a: 10 },
      { g: 'r1', t: 3 as const, l: 'p1', a: 3 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 1, amount: 5 }]);
  });

  test('all types exceeding simultaneously (refs untouched)', () => {
    const limits = unlimitedLimits();
    limits.cores[1] = 2;
    limits.catalysers[1] = 3;
    limits.referencesFastLimit = 1;
    const items = [
      { g: 'c1', t: 1 as const, l: 1, a: 5 },
      { g: 'k1', t: 2 as const, l: 1, a: 6 },
      { g: 'r1', t: 3 as const, l: 'p1', a: 4 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c1', type: 1, level: 1, amount: 3 },
      { guid: 'k1', type: 2, level: 1, amount: 3 },
    ]);
  });

  test('level field is correct for per-level items', () => {
    const limits = unlimitedLimits();
    limits.cores[3] = 1;
    limits.cores[7] = 2;
    const items = [
      { g: 'c3', t: 1 as const, l: 3, a: 5 },
      { g: 'c7', t: 1 as const, l: 7, a: 5 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c3', type: 1, level: 3, amount: 4 },
      { guid: 'c7', type: 1, level: 7, amount: 3 },
    ]);
  });

  test('references are never included in deletions', () => {
    const limits = unlimitedLimits();
    limits.referencesFastLimit = 0;
    const items = [{ g: 'r1', t: 3 as const, l: 'p1', a: 1 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('ignores items with zero amount', () => {
    const limits: ICleanupLimits = {
      cores: { 5: 0 },
      catalysers: {},
      referencesMode: 'off',
      referencesFastLimit: -1,
      referencesAlliedLimit: -1,
      referencesNotAlliedLimit: -1,
    };
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: 0 },
      { g: 'c2', t: 1 as const, l: 5, a: 3 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c2', type: 1, level: 5, amount: 3 }]);
  });

  test('ignores items with negative amount', () => {
    const limits: ICleanupLimits = {
      cores: { 5: 0 },
      catalysers: {},
      referencesMode: 'off',
      referencesFastLimit: -1,
      referencesAlliedLimit: -1,
      referencesNotAlliedLimit: -1,
    };
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: -5 },
      { g: 'c2', t: 1 as const, l: 5, a: 3 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c2', type: 1, level: 5, amount: 3 }]);
  });

  test('never deletes references even with various amounts', () => {
    const limits: ICleanupLimits = {
      cores: {},
      catalysers: {},
      referencesMode: 'fast',
      referencesFastLimit: 0,
      referencesAlliedLimit: -1,
      referencesNotAlliedLimit: -1,
    };
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 0 },
      { g: 'r2', t: 3 as const, l: 'p2', a: -1 },
      { g: 'r3', t: 3 as const, l: 'p3', a: 5 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  // --- references fast mode ---

  test('fast mode: ключи не удаляются, если в кэше нет ни одной стопки с полем f (нет lock-поддержки)', () => {
    // На 0.6.0 сервер не отдаёт `f` в инвентаре — нативная защита недоступна,
    // удаление ключей вслепую запрещено. В кэше у всех стопок item.f === undefined.
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 2;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5 },
      { g: 'r2', t: 3 as const, l: 'p2', a: 3 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('fast mode: mix-кэш (часть стопок без f) блокирует удаление', () => {
    // Регрессия: раньше isProtectionFlagSupportAvailable считался через `some` — хватало
    // одной стопки с `f`, и стопки без `f` могли быть удалены, даже если их
    // точка заблокирована или в избранном. Теперь `every` — при mix-кэше удаление
    // блокируется целиком, исключая риск удалить часть без замочка и звёздочки.
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0 }, // имеет f
      { g: 'r2', t: 3 as const, l: 'p2', a: 3 }, // без f - mix
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('fast mode: удаляет лишние ключи от каждой точки отдельно (lock/favorite: стопки с f=0)', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 2;
    // f=0 — стопка известна серверу как not-locked. Lock-поддержка доступна.
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0 }, // 5 ключей от p1, лимит 2 → удалить 3
      { g: 'r2', t: 3 as const, l: 'p2', a: 1, f: 0 }, // 1 ключ от p2, лимит 2 → не трогаем
      { g: 'r3', t: 3 as const, l: 'p3', a: 3, f: 0 }, // 3 ключа от p3, лимит 2 → удалить 1
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'r1', type: 3, level: null, amount: 3, pointGuid: 'p1' },
      { guid: 'r3', type: 3, level: null, amount: 1, pointGuid: 'p3' },
    ]);
  });

  test('fast mode: лимит 0 удаляет все ключи от точек без замочка и звёздочки', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 3, f: 0 },
      { g: 'r2', t: 3 as const, l: 'p2', a: 2, f: 0 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'r1', type: 3, level: null, amount: 3, pointGuid: 'p1' },
      { guid: 'r2', type: 3, level: null, amount: 2, pointGuid: 'p2' },
    ]);
  });

  test('fast mode: несколько стопок от одной точки — FIFO внутри группы', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 2;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 3, f: 0 }, // стек 1 от p1
      { g: 'r2', t: 3 as const, l: 'p1', a: 4, f: 0 }, // стек 2 от p1, всего 7, удалить 5
    ];
    const result = calculateDeletions(items, limits);
    // FIFO: 3 из r1, потом 2 из r2.
    expect(result).toEqual([
      { guid: 'r1', type: 3, level: null, amount: 3, pointGuid: 'p1' },
      { guid: 'r2', type: 3, level: null, amount: 2, pointGuid: 'p1' },
    ]);
  });

  test('fast mode: не удаляет ключи заблокированных точек с lock (бит 0b10 поля f)', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0b10 }, // locked
      { g: 'r2', t: 3 as const, l: 'p2', a: 3, f: 0 },
    ];
    const result = calculateDeletions(items, limits);
    // p1 locked — не трогаем. p2 превышает лимит 0, удаляем всё.
    expect(result).toEqual([{ guid: 'r2', type: 3, level: null, amount: 3, pointGuid: 'p2' }]);
  });

  test('fast mode: агрегация per-point — одна lock-стопка удерживает все стопки точки', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0b10 }, // locked-стопка точки p1
      { g: 'r2', t: 3 as const, l: 'p1', a: 3, f: 0 }, // вторая стопка той же точки — тоже удерживается
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('fast mode: favorite-флаг (бит 0b01) удерживает от удаления (как и lock)', () => {
    // Постановка обновлена: и lock, и favorite удерживают. Семантика для
    // пользователя единая - и замочек, и звёздочка означают «не трогать».
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0b01 }, // favorite, без lock
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('fast mode: favorite-агрегация per-point — одна favorite-стопка удерживает все стопки точки', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0b01 }, // favorite-стопка точки p1
      { g: 'r2', t: 3 as const, l: 'p1', a: 3, f: 0 }, // вторая стопка той же точки — тоже удерживается
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('off mode: не трогает ключи даже при доступной lock-поддержке', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'off';
    limits.referencesFastLimit = 0;
    const items = [{ g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('slow mode: не трогает ключи автоочисткой (только через кнопку)', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'slow';
    limits.referencesAlliedLimit = 0;
    limits.referencesNotAlliedLimit = 0;
    const items = [{ g: 'r1', t: 3 as const, l: 'p1', a: 5, f: 0 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('fast mode limit=-1 не удаляет ничего', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = -1;
    const items = [{ g: 'r1', t: 3 as const, l: 'p1', a: 100, f: 0 }];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
  });

  test('slow mode: автоочистка удаляет cores/catalysers, но не ключи', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'slow';
    limits.referencesAlliedLimit = 0;
    limits.referencesNotAlliedLimit = 0;
    limits.cores[5] = 2;
    limits.catalysers[3] = 1;
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: 10 },
      { g: 'k1', t: 2 as const, l: 3, a: 5 },
      { g: 'r1', t: 3 as const, l: 'p1', a: 50, f: 0 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'c1', type: 1, level: 5, amount: 8 },
      { guid: 'k1', type: 2, level: 3, amount: 4 },
    ]);
  });

  test('fast mode без lock-поддержки: cores/catalysers удаляются, ключи нет', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    limits.cores[1] = 3;
    const items = [
      { g: 'c1', t: 1 as const, l: 1, a: 10 },
      { g: 'r1', t: 3 as const, l: 'p1', a: 20 }, // f отсутствует
    ];
    const result = calculateDeletions(items, limits);
    // Ключи не удаляются (нет ни одной стопки с f), cores удаляются.
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 1, amount: 7 }]);
  });

  test('off mode: cores/catalysers удаляются, ключи нет', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'off';
    limits.cores[5] = 0;
    const items = [
      { g: 'c1', t: 1 as const, l: 5, a: 3 },
      { g: 'r1', t: 3 as const, l: 'p1', a: 10 },
    ];
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([{ guid: 'c1', type: 1, level: 5, amount: 3 }]);
  });

  test('fast mode (SBG 0.7.2): удаляет излишек ключей с f: null и защищает f: 1, 2 и 3', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 2;
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r-null', t: 3, l: 'p-null', a: 5, f: null },
        { g: 'r-fav', t: 3, l: 'p-fav', a: 5, f: 1 },
        { g: 'r-lock', t: 3, l: 'p-lock', a: 5, f: 2 },
        { g: 'r-both', t: 3, l: 'p-both', a: 5, f: 3 },
      ]),
    );
    const items = parseInventoryCache();
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([
      { guid: 'r-null', type: 3, level: null, amount: 3, pointGuid: 'p-null' },
    ]);
    localStorage.removeItem('inventory-cache');
  });

  test('fast mode (SBG 0.7.2): блокирует удаление ключей на миксе f: null и f: undefined', () => {
    const limits = unlimitedLimits();
    limits.referencesMode = 'fast';
    limits.referencesFastLimit = 0;
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r-null', t: 3, l: 'p-null', a: 5, f: null },
        { g: 'r-legacy', t: 3, l: 'p-legacy', a: 3 },
      ]),
    );
    const items = parseInventoryCache();
    const result = calculateDeletions(items, limits);
    expect(result).toEqual([]);
    localStorage.removeItem('inventory-cache');
  });
});

// --- formatDeletionSummary ---

describe('formatDeletionSummary', () => {
  // Язык игры снимается здесь, а не в конце кейса: упавший ассерт пропустил бы
  // восстановление, и русская локаль утекла бы в соседние тесты файла.
  afterEach(() => {
    localStorage.removeItem('settings');
  });

  test('returns empty string for no deletions', () => {
    expect(formatDeletionSummary([])).toBe('');
  });

  test('formats cores with level', () => {
    const deletions = [{ guid: 'c1', type: 1, level: 5, amount: 15 }];
    expect(formatDeletionSummary(deletions)).toBe('Co5 ×15');
  });

  test('formats catalysers with level', () => {
    const deletions = [{ guid: 'k1', type: 2, level: 3, amount: 7 }];
    expect(formatDeletionSummary(deletions)).toBe('Ca3 ×7');
  });

  test('formats references without level', () => {
    const deletions = [{ guid: 'r1', type: 3, level: null, amount: 20 }];
    expect(formatDeletionSummary(deletions)).toBe('Ref ×20');
  });

  test('groups same type+level and sums amounts', () => {
    const deletions = [
      { guid: 'c1', type: 1, level: 3, amount: 4 },
      { guid: 'c2', type: 1, level: 3, amount: 6 },
    ];
    expect(formatDeletionSummary(deletions)).toBe('Co3 ×10');
  });

  test('formats mixed types', () => {
    const deletions = [
      { guid: 'c1', type: 1, level: 1, amount: 5 },
      { guid: 'k1', type: 2, level: 7, amount: 3 },
      { guid: 'r1', type: 3, level: null, amount: 20 },
    ];
    expect(formatDeletionSummary(deletions)).toBe('Co1 ×5, Ca7 ×3, Ref ×20');
  });

  test('keeps different levels separate', () => {
    const deletions = [
      { guid: 'c1', type: 1, level: 1, amount: 3 },
      { guid: 'c5', type: 1, level: 5, amount: 7 },
    ];
    expect(formatDeletionSummary(deletions)).toBe('Co1 ×3, Co5 ×7');
  });

  test('uses Russian labels when locale is ru', () => {
    localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
    const deletions = [
      { guid: 'c1', type: 1, level: 5, amount: 10 },
      { guid: 'k1', type: 2, level: 3, amount: 3 },
      { guid: 'r1', type: 3, level: null, amount: 2 },
    ];
    expect(formatDeletionSummary(deletions)).toBe('Я5 ×10, К3 ×3, Кл ×2');
  });
});

// --- inventoryCleanup module ---

describe('inventoryCleanup module', () => {
  let originalFetch: typeof window.fetch;
  let fetchMock: jest.Mock;
  let deleteTotalResponse = 100;

  function makeJsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
  }

  function setupInventoryDom(
    current: number,
    limit = 3000,
  ): {
    invElement: HTMLSpanElement;
    limElement: HTMLSpanElement;
  } {
    const invElement = document.createElement('span');
    invElement.id = 'self-info__inv';
    invElement.textContent = String(current);
    document.body.appendChild(invElement);

    const limElement = document.createElement('span');
    limElement.id = 'self-info__inv-lim';
    limElement.textContent = String(limit);
    document.body.appendChild(limElement);

    return { invElement, limElement };
  }

  beforeEach(() => {
    deleteTotalResponse = 100;
    setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
    originalFetch = window.fetch;
    fetchMock = jest.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: deleteTotalResponse } }));
      }
      if (url.includes('/api/discover')) {
        return Promise.resolve(makeJsonResponse({ loot: [] }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });
    Object.defineProperty(window, 'fetch', { value: fetchMock, writable: true });
    localStorage.setItem('auth', 'test-token');
  });

  afterEach(() => {
    void inventoryCleanup.disable();
    uninstallDiscoverFetchHookForTest();
    window.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
    registerModules([]);
    resetDetectedVersionForTest();
    resetFavoritesStoreForTests();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  async function flushPromises(): Promise<void> {
    // Несколько тиков, чтобы промис-цепочка discover -> setItem -> runCleanup -> deleteInventoryItems
    // полностью завершилась и finally-блок сбросил cleanupInProgress.
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => {
        process.nextTick(resolve);
      });
    }
  }

  /**
   * Возвращает только вызовы fetch к `/api/inventory` (DELETE), отбрасывая
   * `/api/settings` (POST от nativeGarbageGuard) и `/api/discover`.
   */
  function inventoryDeleteCalls(): unknown[][] {
    const calls = fetchMock.mock.calls as unknown[][];
    return calls.filter((call) => {
      const input = call[0];
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : typeof input === 'object' && input !== null && 'url' in input
              ? String(input.url)
              : '';
      return url.includes('/api/inventory');
    });
  }

  /** Симулирует запись игрой в inventory-cache. */
  function simulateInventoryCacheWrite(items?: unknown[]): void {
    const value = items ? JSON.stringify(items) : (localStorage.getItem('inventory-cache') ?? '[]');
    localStorage.setItem('inventory-cache', value);
  }

  /** Симулирует игровой POST /api/discover и последующую запись inventory-cache. */
  async function simulateDiscoverAndCacheWrite(
    url: RequestInfo | URL = '/api/discover',
    init: RequestInit = { method: 'post', body: JSON.stringify({ guid: 'p1', wish: 0 }) },
  ): Promise<void> {
    await window.fetch(url, init);
    simulateInventoryCacheWrite();
  }

  test('has correct metadata', () => {
    expect(inventoryCleanup.id).toBe('inventoryCleanup');
    expect(inventoryCleanup.category).toBe('feature');
    expect(inventoryCleanup.defaultEnabled).toBe(true);
    expect(inventoryCleanup.name.ru).toBe('Автоочистка инвентаря');
    expect(inventoryCleanup.name.en).toBe('Inventory auto-cleanup');
  });

  test('init не ставит fetch-хук, первый enable ставит его один раз, повторный enable не оборачивает заново', () => {
    const fetchBefore = window.fetch;
    void inventoryCleanup.init();
    expect(window.fetch).toBe(fetchBefore);

    void inventoryCleanup.enable();
    const patchedFetch = window.fetch;
    expect(patchedFetch).not.toBe(fetchBefore);

    void inventoryCleanup.disable();
    void inventoryCleanup.enable();
    expect(window.fetch).toBe(patchedFetch);
  });

  test('POST /api/discover triggers cleanup when inventory is near limit', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    const { invElement } = setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Удалить'),
      expect.arrayContaining([expect.objectContaining({ guid: 'c1', amount: 8 })]),
    );

    const toast = document.querySelector('.svp-toast');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain('Co5 ×8');
    expect(invElement.textContent).toBe('100');
  });

  test('updates DOM inventory count after successful cleanup', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    deleteTotalResponse = 2942;
    const { invElement } = setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(invElement.textContent).toBe('2942');
  });

  test('POST /api/discover in uppercase and with query params triggers cleanup', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite(new URL('https://sbg-game.ru/api/discover?v=1'), {
      method: 'POST',
      body: JSON.stringify({ guid: 'p1', wish: 2 }),
    });
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(1);
  });

  test('POST /api/discover does not trigger cleanup when inventory has space', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(100, 3000);

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('GET /api/discover and POST /api/draw do not trigger cleanup', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'get' });
    simulateInventoryCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(0);

    await window.fetch('/api/draw', { method: 'post', body: JSON.stringify({}) });
    simulateInventoryCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(0);

    await window.fetch('/api/deploy', { method: 'post', body: JSON.stringify({}) });
    simulateInventoryCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(0);

    expect(consoleSpy).not.toHaveBeenCalled();
  });

  test('POST /api/discover without inventory-cache write does not trigger cleanup', async () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();
    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    await flushPromises();

    expect(consoleSpy).not.toHaveBeenCalled();
    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('concurrent discovers do not trigger duplicate cleanup', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();

    await simulateDiscoverAndCacheWrite();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(1);
  });

  test('сетевой сбой POST /api/discover не оставляет discoverPending залипшим', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) return Promise.reject(new Error('network down'));
      return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
    });

    void inventoryCleanup.enable();

    await expect(
      window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) }),
    ).rejects.toThrow('network down');
    await flushPromises();

    // Последующая запись inventory-cache от рисования или сумки не должна запускать очистку.
    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test.each([400, 429, 500])(
    'HTTP %i на POST /api/discover не запускает очистку при последующем setItem',
    async (status) => {
      jest.spyOn(console, 'log').mockImplementation();
      setupInventoryDom(2950, 3000);

      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 0;
      saveCleanupSettings(settings);
      localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/discover'))
          return Promise.resolve(makeJsonResponse({ error: 'fail' }, status));
        return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
      });

      void inventoryCleanup.enable();

      await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
      await flushPromises();

      simulateInventoryCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(0);
    },
  );

  test('HTTP 200 с { error } на POST /api/discover сбрасывает discoverPending', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) {
        return Promise.resolve(makeJsonResponse({ error: 'Cooldown active' }, 200));
      }
      return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    // Игровая apiSend тоже ждёт response.json() перед проверкой error.
    await flushPromises();

    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('HTTP 200 с не-JSON телом на POST /api/discover сбрасывает discoverPending', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) {
        return Promise.resolve(new Response('<html>bad gateway</html>', { status: 200 }));
      }
      return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    await flushPromises();

    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('HTTP 200 с не-объектным JSON (null) на POST /api/discover сбрасывает discoverPending', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) {
        return Promise.resolve(new Response('null', { status: 200 }));
      }
      return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    await flushPromises();

    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('успешный POST /api/discover без записи inventory-cache сбрасывает discoverPending по таймеру', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();

    const response = await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'p1' }),
    });
    await response.json();
    for (let step = 0; step < 6; step++) {
      await Promise.resolve();
    }

    // Истёк страховочный таймер ожидания записи inventory-cache.
    jest.advanceTimersByTime(1000);

    simulateInventoryCacheWrite();
    await Promise.resolve();
    await Promise.resolve();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('медленная доставка тела POST /api/discover (>1000 мс) не сбрасывает discoverPending раньше времени', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    const deferredBody: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const bodyPromise = new Promise<unknown>((resolve) => {
      deferredBody.resolve = resolve;
    });
    const slowResponse = makeJsonResponse({});
    const slowClone = makeJsonResponse({});
    jest.spyOn(slowResponse, 'json').mockReturnValue(bodyPromise);
    jest.spyOn(slowClone, 'json').mockReturnValue(bodyPromise);
    jest.spyOn(slowResponse, 'clone').mockReturnValue(slowClone);

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) return Promise.resolve(slowResponse);
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });

    void inventoryCleanup.enable();

    const response = await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'p1' }),
    });
    void response.json().then(() => {
      simulateInventoryCacheWrite();
    });

    jest.advanceTimersByTime(1500);
    await Promise.resolve();
    await Promise.resolve();
    expect(inventoryDeleteCalls()).toHaveLength(0);

    if (!deferredBody.resolve) throw new Error('deferredBody.resolve was not assigned');
    deferredBody.resolve({ loot: [] });
    for (let step = 0; step < 10; step++) {
      await Promise.resolve();
    }

    expect(inventoryDeleteCalls()).toHaveLength(1);
  });

  test('после завершения медленного тела без записи inventory-cache таймер сбрасывает discoverPending через 1000 мс', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    const deferredBody: { resolve: ((value: unknown) => void) | null } = { resolve: null };
    const bodyPromise = new Promise<unknown>((resolve) => {
      deferredBody.resolve = resolve;
    });
    const slowResponse = makeJsonResponse({});
    const slowClone = makeJsonResponse({});
    jest.spyOn(slowClone, 'json').mockReturnValue(bodyPromise);
    jest.spyOn(slowResponse, 'clone').mockReturnValue(slowClone);

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) return Promise.resolve(slowResponse);
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    jest.advanceTimersByTime(1500);
    if (!deferredBody.resolve) throw new Error('deferredBody.resolve was not assigned');
    deferredBody.resolve({ loot: [] });
    for (let step = 0; step < 6; step++) {
      await Promise.resolve();
    }

    jest.advanceTimersByTime(1000);
    simulateInventoryCacheWrite();
    for (let step = 0; step < 6; step++) {
      await Promise.resolve();
    }

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('ответ без response.clone сбрасывает discoverPending по таймеру 1000 мс', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    const minimalResponse = new Response(null, { status: 200 });
    Object.defineProperty(minimalResponse, 'clone', { value: undefined });
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) return Promise.resolve(minimalResponse);
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: 100 } }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    for (let step = 0; step < 4; step++) {
      await Promise.resolve();
    }

    jest.advanceTimersByTime(1000);
    simulateInventoryCacheWrite();
    for (let step = 0; step < 6; step++) {
      await Promise.resolve();
    }

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('disable() отменяет ожидание в полёте, а повторный enable() снова работает', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    const deferredDiscover: { resolve: ((response: Response) => void) | null } = { resolve: null };
    let hangNextDiscover = true;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover') && hangNextDiscover) {
        hangNextDiscover = false;
        return new Promise<Response>((resolve) => {
          deferredDiscover.resolve = resolve;
        });
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: deleteTotalResponse } }));
      }
      if (url.includes('/api/discover')) {
        return Promise.resolve(makeJsonResponse({ loot: [] }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });

    void inventoryCleanup.enable();

    const pendingDiscover = window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'p1' }),
    });
    void inventoryCleanup.disable();
    if (!deferredDiscover.resolve) throw new Error('deferredDiscover.resolve was not assigned');
    deferredDiscover.resolve(makeJsonResponse({ loot: [] }));
    await pendingDiscover;
    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);

    // Повторное включение восстанавливает работу хука и очистку.
    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(1);
  });

  test('disable() после ответа discover сбрасывает discoverPending и при повторном enable() setItem не запускает очистку', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post', body: JSON.stringify({ guid: 'p1' }) });
    await flushPromises();
    void inventoryCleanup.disable();

    // Повторно включаем модуль: ожидание старого discover должно быть сброшено.
    void inventoryCleanup.enable();
    simulateInventoryCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
  });

  test('ошибка при разборе ответа discover логируется один раз за enable и не ломает следующие вызовы', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(console, 'log').mockImplementation();
    setupInventoryDom(2950, 3000);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

    const brokenResponse = Object.assign(new Response('{}', { status: 200 }), {
      clone: () => {
        throw new Error('clone failed');
      },
    });

    let discoverAttempt = 0;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/discover')) {
        discoverAttempt++;
        if (discoverAttempt <= 2) return Promise.resolve(brokenResponse);
        return Promise.resolve(makeJsonResponse({ loot: [] }));
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve(makeJsonResponse({ count: { total: 2942 } }));
      }
      return Promise.resolve(makeJsonResponse({}));
    });

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', { method: 'post' });
    await flushPromises();
    // При ошибке clone() discoverPending не остаётся взведённым.
    simulateInventoryCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(0);

    await window.fetch('/api/discover', { method: 'post' });
    await flushPromises();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[SVP inventoryCleanup]'),
      expect.any(Error),
    );

    // Третий вызов с нормальным ответом по-прежнему запускает очистку.
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(1);
  });

  test('e2e SBG 0.7.2: очистка после POST /api/discover удаляет ядра и f: null ключи, сохраняет f: 1/3 и t=4/6 и обновляет #i-ref', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    deleteTotalResponse = 2940;
    const { invElement } = setupInventoryDom(2955, 3000);

    // Открытый попап точки p-open, у которой часть ключей будет удалена.
    const popup = document.createElement('div');
    popup.className = 'info popup';
    popup.dataset.guid = 'p-open';
    const refSpan = document.createElement('span');
    refSpan.id = 'i-ref';
    refSpan.textContent = 'КЛЮЧ 5/100';
    refSpan.setAttribute('data-has', '1');
    popup.appendChild(refSpan);
    document.body.appendChild(popup);

    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 2;
    settings.limits.referencesMode = 'fast';
    settings.limits.referencesFastLimit = 2;
    saveCleanupSettings(settings);

    const initialCache = [
      { g: 'c5', t: 1, l: 5, a: 7 },
      { g: 'k3', t: 2, l: 3, a: 4 },
      { g: 'r-open', t: 3, l: 'p-open', a: 5, f: null, c: [55.7, 37.6], ti: 'Open Point' },
      { g: 'r-fav', t: 3, l: 'p-fav', a: 6, f: 1, c: [55.8, 37.7], ti: 'Fav Point' },
      { g: 'r-both', t: 3, l: 'p-both', a: 6, f: 3, c: [55.9, 37.8], ti: 'Both Point' },
      { g: 'b1', t: 4, l: 0, a: 2 },
      { g: 'sp6', t: 6, l: 1, a: 3, extra: 'sbg-072' },
    ];

    void inventoryCleanup.enable();

    await window.fetch('/api/discover', {
      method: 'post',
      body: JSON.stringify({ guid: 'p-open', wish: 0 }),
    });
    simulateInventoryCacheWrite(initialCache);
    await flushPromises();

    const deleteCalls = inventoryDeleteCalls();
    expect(deleteCalls).toHaveLength(2);
    const payloads = deleteCalls.map(
      (call) =>
        JSON.parse((call[1] as { body: string }).body) as {
          selection: Record<string, number>;
          tab: number;
        },
    );
    expect(payloads).toEqual([
      { selection: { c5: 5 }, tab: 1 },
      { selection: { 'r-open': 3 }, tab: 3 },
    ]);

    const updatedCache = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]') as unknown[];
    expect(updatedCache).toEqual([
      { g: 'c5', t: 1, l: 5, a: 2 },
      { g: 'k3', t: 2, l: 3, a: 4 },
      { g: 'r-open', t: 3, l: 'p-open', a: 2, f: null, c: [55.7, 37.6], ti: 'Open Point' },
      { g: 'r-fav', t: 3, l: 'p-fav', a: 6, f: 1, c: [55.8, 37.7], ti: 'Fav Point' },
      { g: 'r-both', t: 3, l: 'p-both', a: 6, f: 3, c: [55.9, 37.8], ti: 'Both Point' },
      { g: 'b1', t: 4, l: 0, a: 2 },
      { g: 'sp6', t: 6, l: 1, a: 3, extra: 'sbg-072' },
    ]);

    expect(invElement.textContent).toBe('2940');
    expect(refSpan.textContent).toBe('КЛЮЧ 2/100');
    expect(refSpan.getAttribute('data-has')).toBe('1');
  });

  const blockedKeysToast =
    'Удаление ключей отключено: не удалось проверить защиту замочком и звёздочкой.';

  test.each([4, 'lock', { locked: true }])(
    'неизвестный f=%p блокирует удаление ключей, а ядра очищаются и остальные записи сохраняются',
    async (unknownFlag) => {
      setupInventoryDom(2955);
      jest.spyOn(console, 'log').mockImplementation();
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 2;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 0;
      saveCleanupSettings(settings);
      const preservedItems = [
        { g: 'marked', t: 3, l: 'point', a: 2, f: unknownFlag },
        { g: 'unmarked', t: 3, l: 'point', a: 3, f: null },
        { g: 'unrelated', t: 3, l: 'other-point', a: 4, f: 0 },
        ...[5, 6, 7, 99].map((type) => ({ g: `special-${type}`, t: type, l: 1, a: 3 })),
      ];
      const core = { g: 'c5', t: 1, l: 5, a: 7 };
      simulateInventoryCacheWrite([core, ...preservedItems]);

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toEqual([
        [
          '/api/inventory',
          expect.objectContaining({ method: 'DELETE', body: '{"selection":{"c5":5},"tab":1}' }),
        ],
      ]);
      expect(localStorage.getItem('inventory-cache')).toBe(
        JSON.stringify([{ ...core, a: 2 }, ...preservedItems]),
      );
      expect(showToast).toHaveBeenCalledWith(blockedKeysToast, { type: 'error' });
    },
  );

  test('показывает тост о пропуске ключей один раз за сессию, включая перезапуск модуля', async () => {
    setupInventoryDom(2955);
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
    const settings = defaultCleanupSettings();
    settings.limits.referencesMode = 'fast';
    settings.limits.referencesFastLimit = 0;
    saveCleanupSettings(settings);
    const items = [
      { g: 'marked', t: 3, l: 'point', a: 2, f: { locked: true } },
      { g: 'unmarked', t: 3, l: 'point', a: 3, f: null },
    ];
    simulateInventoryCacheWrite(items);

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    void inventoryCleanup.disable();
    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
    expect(localStorage.getItem('inventory-cache')).toBe(JSON.stringify(items));
    expect(showToast.mock.calls).toEqual([[blockedKeysToast, { type: 'error' }]]);
  });

  test('изменение формата ключей во время удаления ядер сохраняет результат удаления ядер', async () => {
    const { invElement } = setupInventoryDom(2955);
    jest.spyOn(console, 'log').mockImplementation();
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 2;
    settings.limits.referencesMode = 'fast';
    settings.limits.referencesFastLimit = 0;
    saveCleanupSettings(settings);
    const core = { g: 'c5', t: 1, l: 5, a: 7 };
    const keys = [
      { g: 'marked', t: 3, l: 'point', a: 2, f: 2 },
      { g: 'unmarked', t: 3, l: 'other-point', a: 3, f: null },
    ];
    const changedKeys = [{ ...keys[0], f: 'lock' }, keys[1]];
    simulateInventoryCacheWrite([core, ...keys]);
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (input === '/api/inventory' && init?.body === '{"selection":{"c5":5},"tab":1}') {
        simulateInventoryCacheWrite([core, ...changedKeys]);
        return Promise.resolve(makeJsonResponse({ count: { total: 2950 } }));
      }
      return Promise.resolve(makeJsonResponse({ count: { total: 2947 } }));
    });

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(1);
    expect(localStorage.getItem('inventory-cache')).toBe(
      JSON.stringify([{ ...core, a: 2 }, ...changedKeys]),
    );
    expect(invElement.textContent).toBe('2950');
    expect(showToast.mock.calls).toEqual([
      ['Очистка (5): Я5 ×5'],
      [blockedKeysToast, { type: 'error' }],
    ]);
  });

  test('новая версия в ответе удаления ядер отменяет оставшиеся запросы и показывает тост с новой версией', async () => {
    const { invElement } = setupInventoryDom(2955);
    jest.spyOn(console, 'log').mockImplementation();
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 2;
    settings.limits.catalysers[5] = 0;
    settings.limits.referencesMode = 'fast';
    settings.limits.referencesFastLimit = 0;
    saveCleanupSettings(settings);
    const core = { g: 'c5', t: 1, l: 5, a: 7 };
    const preservedItems = [
      { g: 'cat5', t: 2, l: 5, a: 7 },
      { g: 'unmarked', t: 3, l: 'point', a: 3, f: null },
    ];
    simulateInventoryCacheWrite([core, ...preservedItems]);
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (input === '/api/inventory' && init?.body === '{"selection":{"c5":5},"tab":1}') {
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 2950 } }), {
            headers: { 'x-sbg-version': '99.0.0' },
          }),
        );
      }
      return Promise.resolve(makeJsonResponse({ loot: [] }));
    });
    installGameVersionCapture();

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(1);
    expect(localStorage.getItem('inventory-cache')).toBe(
      JSON.stringify([{ ...core, a: 2 }, ...preservedItems]),
    );
    expect(invElement.textContent).toBe('2950');
    expect(showToast.mock.calls).toEqual([
      ['Очистка (5): Co5 ×5'],
      ['Inventory auto-cleanup disabled: game version 99.0.0 is not supported.', { type: 'error' }],
    ]);
  });

  test.each([
    {
      version: null,
      expectedMessage: 'Inventory auto-cleanup disabled: game version could not be determined.',
    },
    {
      version: '99.0.0',
      expectedMessage: 'Inventory auto-cleanup disabled: game version 99.0.0 is not supported.',
    },
  ])(
    'версия $version блокирует всю автоочистку и показывает тост один раз за сессию',
    async ({ version, expectedMessage }) => {
      setDetectedVersionForTest(version);
      const { invElement } = setupInventoryDom(2955);
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 0;
      settings.limits.catalysers[5] = 0;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 0;
      saveCleanupSettings(settings);
      const items = [
        { g: 'c5', t: 1, l: 5, a: 7 },
        { g: 'cat5', t: 2, l: 5, a: 7 },
        { g: 'unmarked', t: 3, l: 'point', a: 3, f: null },
      ];
      simulateInventoryCacheWrite(items);

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();
      void inventoryCleanup.disable();
      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(0);
      expect(localStorage.getItem('inventory-cache')).toBe(JSON.stringify(items));
      expect(invElement.textContent).toBe('2955');
      expect(showToast.mock.calls).toEqual([[expectedMessage, { type: 'error' }]]);
    },
  );

  test('на неподдерживаемой версии без настроенных лимитов автоочистки тост не показывается', async () => {
    setDetectedVersionForTest('99.0.0');
    setupInventoryDom(2955);
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    saveCleanupSettings(defaultCleanupSettings());
    const items = [{ g: 'c5', t: 1, l: 5, a: 7 }];
    simulateInventoryCacheWrite(items);

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();

    expect(inventoryDeleteCalls()).toHaveLength(0);
    expect(showToast).not.toHaveBeenCalled();
  });

  test('на неподдерживаемой версии тост не показывается при достаточных свободных слотах и срабатывает при достижении порога', async () => {
    setDetectedVersionForTest('99.0.0');
    const { invElement } = setupInventoryDom(2800);
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 0;
    saveCleanupSettings(settings);
    simulateInventoryCacheWrite([{ g: 'c5', t: 1, l: 5, a: 7 }]);

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(showToast).not.toHaveBeenCalled();

    invElement.textContent = '2955';
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(0);
    expect(showToast.mock.calls).toEqual([
      ['Inventory auto-cleanup disabled: game version 99.0.0 is not supported.', { type: 'error' }],
    ]);
  });

  test('после стартового таймаута null и восстановления до поддерживаемой версии смена на 99.0.0 показывает новый тост', async () => {
    setDetectedVersionForTest(null);
    const { invElement } = setupInventoryDom(2955);
    jest.spyOn(console, 'log').mockImplementation();
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    const settings = defaultCleanupSettings();
    settings.limits.cores[5] = 2;
    saveCleanupSettings(settings);
    simulateInventoryCacheWrite([{ g: 'c5', t: 1, l: 5, a: 7 }]);

    void inventoryCleanup.enable();
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(showToast.mock.calls).toEqual([
      ['Inventory auto-cleanup disabled: game version could not be determined.', { type: 'error' }],
    ]);

    setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(inventoryDeleteCalls()).toHaveLength(1);

    invElement.textContent = '2955';
    simulateInventoryCacheWrite([{ g: 'c5', t: 1, l: 5, a: 7 }]);
    setDetectedVersionForTest('99.0.0');
    await simulateDiscoverAndCacheWrite();
    await flushPromises();
    expect(showToast).toHaveBeenLastCalledWith(
      'Inventory auto-cleanup disabled: game version 99.0.0 is not supported.',
      { type: 'error' },
    );
  });

  test('nativeGarbageGuard включается только при подтверждённой версии и снимается при переходе на неподдерживаемую', () => {
    const fieldset = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = 'Garbage';
    fieldset.appendChild(legend);
    const usegrb = document.createElement('input');
    usegrb.type = 'checkbox';
    usegrb.setAttribute('data-setting', 'usegrb');
    fieldset.appendChild(usegrb);
    document.body.appendChild(fieldset);

    const settingsPostCalls = (): unknown[][] =>
      (fetchMock.mock.calls as unknown[][]).filter((call) =>
        String(call[0]).includes('/api/settings'),
      );

    setDetectedVersionForTest('99.0.0');
    void inventoryCleanup.enable();
    expect(settingsPostCalls()).toHaveLength(0);
    expect(usegrb.hasAttribute('disabled')).toBe(false);
    expect(fieldset.querySelector('.svp-garbage-disabled-note')).toBeNull();
    void inventoryCleanup.disable();

    setDetectedVersionForTest(null);
    void inventoryCleanup.enable();
    expect(settingsPostCalls()).toHaveLength(0);
    expect(usegrb.hasAttribute('disabled')).toBe(false);

    setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
    expect(settingsPostCalls()).toHaveLength(1);
    expect(usegrb.hasAttribute('disabled')).toBe(true);
    expect(fieldset.querySelector('.svp-garbage-disabled-note')).not.toBeNull();

    setDetectedVersionForTest('99.0.0');
    expect(usegrb.hasAttribute('disabled')).toBe(false);
    expect(fieldset.querySelector('.svp-garbage-disabled-note')).toBeNull();
  });

  test.each([
    { mode: 'off', limit: 0, withKeys: true },
    { mode: 'slow', limit: 0, withKeys: true },
    { mode: 'fast', limit: -1, withKeys: true },
    { mode: 'fast', limit: 0, withKeys: false },
  ] satisfies { mode: ICleanupLimits['referencesMode']; limit: number; withKeys: boolean }[])(
    'проверка отметок не мешает очистке в $mode с лимитом $limit, с ключами: $withKeys',
    async ({ mode, limit, withKeys }) => {
      setupInventoryDom(2955);
      jest.spyOn(console, 'log').mockImplementation();
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 0;
      settings.limits.referencesMode = mode;
      settings.limits.referencesFastLimit = limit;
      saveCleanupSettings(settings);
      const keyItems = withKeys ? [{ g: 'marked', t: 3, l: 'point', a: 2, f: 'lock' }] : [];
      simulateInventoryCacheWrite([{ g: 'c5', t: 1, l: 5, a: 7 }, ...keyItems]);

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(1);
      expect(localStorage.getItem('inventory-cache')).toBe(JSON.stringify(keyItems));
      expect(showToast).not.toHaveBeenCalledWith(blockedKeysToast, { type: 'error' });
    },
  );

  // Регрессия на гонку snapshot: bootstrap.initModules запускает init модулей
  // параллельно. inventoryCleanup.enable() уже работает, а favoritesMigration.init()
  // (await loadFavorites) ещё не закончил. Без guard'а первый discover в этом
  // окне удалил бы legacy-favorited ключи. Эмулируем через registerModules с
  // favoritesMigration в status='ready' и реальный favoritesStore с
  // snapshotLoaded=false (resetForTests сбрасывает в false).
  describe('snapshot race: legacy SVP/CUI-favorites не теряются до загрузки IDB', () => {
    test('snapshot не готов и модуль миграции активен - рефы не удаляются', async () => {
      jest.spyOn(console, 'log').mockImplementation();

      // favoritesMigration зарегистрирован, status='ready', settings разрешают.
      registerModules([
        {
          id: 'favoritesMigration',
          name: { en: '', ru: '' },
          description: { en: '', ru: '' },
          defaultEnabled: true,
          category: 'utility',
          status: 'ready',
          init() {},
          enable() {},
          disable() {},
        },
      ]);
      // Snapshot нарочно не загружен: resetForTests ставит snapshotLoaded=false.
      resetFavoritesStoreForTests();
      setupInventoryDom(2950, 3000);

      const settings = defaultCleanupSettings();
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);

      // Кэш с lock-поддержкой (есть f), две стопки от одной точки сверх лимита.
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
          { g: 'r2', t: 3, l: 'p1', a: 3, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      // DELETE к /api/inventory вообще не отправлялся (cores/cats нет, ключи
      // заблокированы snapshot-guard'ом).
      expect(inventoryDeleteCalls()).toHaveLength(0);
    });

    test('snapshot готов, легаси-список пуст - рефы удаляются по обычным лимитам', async () => {
      jest.spyOn(console, 'log').mockImplementation();

      registerModules([
        {
          id: 'favoritesMigration',
          name: { en: '', ru: '' },
          description: { en: '', ru: '' },
          defaultEnabled: true,
          category: 'utility',
          status: 'ready',
          init() {},
          enable() {},
          disable() {},
        },
      ]);
      // Имитируем успешный loadFavorites с пустой IDB (новый юзер).
      resetFavoritesStoreForTests();
      await loadFavorites();
      setupInventoryDom(2950, 3000);

      const settings = defaultCleanupSettings();
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);

      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
          { g: 'r2', t: 3, l: 'p1', a: 3, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      // Snapshot готов и пуст - guard не срабатывает, удаление ключей идёт.
      expect(inventoryDeleteCalls().length).toBeGreaterThan(0);
    });

    test('lock-migration-done выставлен - cleanup ключей не блокируется даже при непустом legacy', async () => {
      jest.spyOn(console, 'log').mockImplementation();

      registerModules([
        {
          id: 'favoritesMigration',
          name: { en: '', ru: '' },
          description: { en: '', ru: '' },
          defaultEnabled: true,
          category: 'utility',
          status: 'ready',
          init() {},
          enable() {},
          disable() {},
        },
      ]);
      resetFavoritesStoreForTests();
      // legacy-список НЕпустой (IDB после миграции не очищается).
      await seedFavoritesIdb([{ guid: 'p1', cooldown: null }]);
      await loadFavorites();
      // Пользователь подтвердил миграцию через успешный Mark as locked.
      setLockMigrationDone();
      setupInventoryDom(2950, 3000);

      const settings = defaultCleanupSettings();
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);

      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([{ g: 'r2', t: 3, l: 'p2', a: 5, f: 0 }]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      // Удаление ключей идёт - lock-migration-done снимает блок legacy.
      expect(inventoryDeleteCalls().length).toBeGreaterThan(0);
    });

    test('lock-migration-done выставлен: native lock-флаг ВСЁ РАВНО удерживает стопку от удаления', async () => {
      jest.spyOn(console, 'log').mockImplementation();

      registerModules([
        {
          id: 'favoritesMigration',
          name: { en: '', ru: '' },
          description: { en: '', ru: '' },
          defaultEnabled: true,
          category: 'utility',
          status: 'ready',
          init() {},
          enable() {},
          disable() {},
        },
      ]);
      resetFavoritesStoreForTests();
      await loadFavorites();
      setLockMigrationDone();
      setupInventoryDom(2950, 3000);

      const settings = defaultCleanupSettings();
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);

      // Точка p-locked: locked в нативе (f=0b10), 5 ключей. Должна остаться.
      // Точка p-free: НЕ locked (f=0), 5 ключей. Лимит=1 -> 4 уйдут в deletions.
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'r-locked', t: 3, l: 'p-locked', a: 5, f: 0b10 },
          { g: 'r-free', t: 3, l: 'p-free', a: 5, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      // Удаление должно пройти, но ТОЛЬКО для p-free.
      const calls = inventoryDeleteCalls();
      expect(calls.length).toBeGreaterThan(0);
      // Тело каждого fetch DELETE содержит selection с guid стопок.
      // r-locked в selection быть не должно ни в одном вызове.
      for (const call of calls) {
        const init = call[1];
        if (typeof init !== 'object' || init === null) continue;
        const body = (init as { body?: unknown }).body;
        if (typeof body !== 'string') continue;
        expect(body).not.toContain('r-locked');
      }
    });
  });

  describe('обнуление инвентаря и устойчивость к частичному сбою DELETE', () => {
    let consoleLogSpy: jest.SpyInstance;
    let consoleErrorSpy: jest.SpyInstance;
    let showToastSpy: jest.SpyInstance;
    let syncRefsSpy: jest.SpyInstance;

    function extractRequestUrl(input: RequestInfo | URL): string {
      if (typeof input === 'string') return input;
      if (input instanceof URL) return input.toString();
      return input.url;
    }

    function createOpenPointPopup(pointGuid: string, initialCount: number): HTMLSpanElement {
      const popup = document.createElement('div');
      popup.className = 'info popup';
      popup.dataset.guid = pointGuid;
      const referenceElement = document.createElement('span');
      referenceElement.id = 'i-ref';
      referenceElement.textContent = `КЛЮЧ ${initialCount}/100`;
      referenceElement.setAttribute('data-has', initialCount > 0 ? '1' : '0');
      popup.appendChild(referenceElement);
      document.body.appendChild(popup);
      return referenceElement;
    }

    function isUnknownArray(value: unknown): value is unknown[] {
      return Array.isArray(value);
    }

    function readRawInventoryCache(): unknown {
      const raw = localStorage.getItem('inventory-cache');
      if (raw === null) return null;
      const parsed: unknown = JSON.parse(raw);
      return parsed;
    }

    function parseDeleteCallBody(call: unknown[]): unknown {
      const init = call[1];
      if (typeof init !== 'object' || init === null || !('body' in init)) return null;
      if (typeof init.body !== 'string') return null;
      const parsed: unknown = JSON.parse(init.body);
      return parsed;
    }

    function appendLootToCacheSnapshot(
      loot: readonly { g: string; t: number; l: number; a: number }[],
    ): unknown[] {
      const current = readRawInventoryCache();
      if (!isUnknownArray(current)) throw new Error('expected array cache');
      const next = current.map((entry) =>
        typeof entry === 'object' && entry !== null ? { ...entry } : entry,
      );
      for (const dropped of loot) {
        const existing = next.find(
          (entry): entry is { g: string; a: number } =>
            typeof entry === 'object' &&
            entry !== null &&
            'g' in entry &&
            entry.g === dropped.g &&
            'a' in entry &&
            typeof entry.a === 'number',
        );
        if (existing) {
          existing.a += dropped.a;
        } else {
          next.push({ ...dropped });
        }
      }
      return next;
    }

    beforeEach(() => {
      consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
      consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      showToastSpy = jest.spyOn(toast, 'showToast').mockImplementation();
      syncRefsSpy = jest
        .spyOn(refsHighlightSyncModule, 'syncRefsCountForPoints')
        .mockResolvedValue();
    });

    afterEach(() => {
      consoleLogSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      showToastSpy.mockRestore();
      syncRefsSpy.mockRestore();
    });

    test('обновляет #self-info__inv в "0" при полном опустошении инвентаря', async () => {
      deleteTotalResponse = 0;

      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 0;
      saveCleanupSettings(settings);
      localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'c1', t: 1, l: 5, a: 8 }]));

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(invElement.textContent).toBe('0');
      expect(readRawInventoryCache()).toEqual([]);
      expect(showToastSpy).toHaveBeenCalledWith('Очистка (8): Co5 ×8');
    });

    test('при частичном сбое сохраняет прогресс успешной группы, останавливается перед третьей и показывает частичную сводку', async () => {
      let inventoryCallIndex = 0;
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2500 } }));
          }
          return Promise.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const referenceElement = createOpenPointPopup('p1', 5);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 3;
      settings.limits.cores[1] = 0;
      settings.limits.catalysers[3] = 1;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);
      setLockMigrationDone();
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c1', t: 1, l: 5, a: 8 },
          { g: 'c2', t: 1, l: 1, a: 4 },
          { g: 'k1', t: 2, l: 3, a: 4 },
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c1', t: 1, l: 5, a: 3 },
        { g: 'k1', t: 2, l: 3, a: 4 },
        { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
      ]);
      expect(invElement.textContent).toBe('2500');
      expect(referenceElement.textContent).toBe('КЛЮЧ 5/100');
      expect(syncRefsSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[SVP inventoryCleanup] Ошибка удаления:',
        'HTTP 429',
      );
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith(
        'Частичная очистка (9): Co5 ×5, Co1 ×4. Ошибка: HTTP 429',
        { type: 'error' },
      );
    });

    test('при частичном сбое после успешной группы ключей обновляет #i-ref и syncRefsCountForPoints', async () => {
      const calculateSpy = jest
        .spyOn(cleanupCalculatorModule, 'calculateDeletions')
        .mockReturnValue([
          { guid: 'r1', type: 3, level: null, amount: 4, pointGuid: 'p1' },
          { guid: 'c1', type: 1, level: 5, amount: 5 },
        ]);

      let inventoryCallIndex = 0;
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2500 } }));
          }
          return Promise.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      try {
        const { invElement } = setupInventoryDom(2950, 3000);
        const referenceElement = createOpenPointPopup('p1', 5);
        const settings = defaultCleanupSettings();
        saveCleanupSettings(settings);
        setLockMigrationDone();
        localStorage.setItem(
          'inventory-cache',
          JSON.stringify([
            { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
            { g: 'c1', t: 1, l: 5, a: 8 },
          ]),
        );

        void inventoryCleanup.enable();
        await simulateDiscoverAndCacheWrite();
        await flushPromises();

        expect(inventoryDeleteCalls()).toHaveLength(2);
        expect(readRawInventoryCache()).toEqual([
          { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
          { g: 'c1', t: 1, l: 5, a: 8 },
        ]);
        expect(invElement.textContent).toBe('2500');
        expect(referenceElement.textContent).toBe('КЛЮЧ 1/100');
        expect(syncRefsSpy).toHaveBeenCalledTimes(1);
        expect(syncRefsSpy).toHaveBeenCalledWith(['p1']);
        expect(showToastSpy).toHaveBeenCalledTimes(1);
        expect(showToastSpy).toHaveBeenCalledWith(
          'Частичная очистка (4): Ref ×4. Ошибка: HTTP 429',
          { type: 'error' },
        );
      } finally {
        calculateSpy.mockRestore();
      }
    });

    test('при сбое первой группы показывает обычную ошибку очистки без изменения кэша и останавливается', async () => {
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          return Promise.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 3;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);
      setLockMigrationDone();
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c1', t: 1, l: 5, a: 8 },
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(1);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c1', t: 1, l: 5, a: 8 },
        { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
      ]);
      expect(invElement.textContent).toBe('2950');
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith('Ошибка очистки: HTTP 429', { type: 'error' });
    });

    test('при полном успехе нескольких групп вычитает каждую группу один раз и синхронизирует UI', async () => {
      let inventoryCallIndex = 0;
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          const total = inventoryCallIndex === 1 ? 2945 : 2941;
          return Promise.resolve(makeJsonResponse({ count: { total } }));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const referenceElement = createOpenPointPopup('p1', 5);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 3;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);
      setLockMigrationDone();
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c1', t: 1, l: 5, a: 8 },
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c1', t: 1, l: 5, a: 3 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
      ]);
      expect(invElement.textContent).toBe('2941');
      expect(referenceElement.textContent).toBe('КЛЮЧ 1/100');
      expect(syncRefsSpy).toHaveBeenCalledTimes(1);
      expect(syncRefsSpy).toHaveBeenCalledWith(['p1']);
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith('Очистка (9): Co5 ×5, Ref ×4');
    });

    test('запись кэша в onGroupDeleted не сбрасывает discoverPending параллельного второго discover', async () => {
      const firstDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      const secondDiscoverBodyDeferred: { resolve: ((value: unknown) => void) | null } = {
        resolve: null,
      };
      let discoverCallIndex = 0;
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/discover')) {
          discoverCallIndex++;
          if (discoverCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ loot: [] }));
          }
          const bodyPromise = new Promise<unknown>((resolve) => {
            secondDiscoverBodyDeferred.resolve = resolve;
          });
          const slowResponse = makeJsonResponse({});
          const slowClone = makeJsonResponse({});
          jest.spyOn(slowResponse, 'json').mockReturnValue(bodyPromise);
          jest.spyOn(slowClone, 'json').mockReturnValue(bodyPromise);
          jest.spyOn(slowResponse, 'clone').mockReturnValue(slowClone);
          return Promise.resolve(slowResponse);
        }
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return new Promise<Response>((resolve) => {
              firstDeleteDeferred.resolve = resolve;
            });
          }
          if (inventoryCallIndex === 2) {
            return Promise.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
          }
          const total = inventoryCallIndex === 3 ? 2905 : 2901;
          return Promise.resolve(makeJsonResponse({ count: { total } }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 3;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 1;
      saveCleanupSettings(settings);
      setLockMigrationDone();
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c1', t: 1, l: 5, a: 8 },
          { g: 'r1', t: 3, l: 'p1', a: 5, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();

      await simulateDiscoverAndCacheWrite();
      await flushPromises();
      expect(inventoryDeleteCalls()).toHaveLength(1);

      const secondDiscoverResponse = await window.fetch('/api/discover', {
        method: 'post',
        body: JSON.stringify({ guid: 'p2', wish: 0 }),
      });

      if (!firstDeleteDeferred.resolve) throw new Error('firstDeleteDeferred was not assigned');
      firstDeleteDeferred.resolve(makeJsonResponse({ count: { total: 2945 } }));
      await flushPromises();
      expect(inventoryDeleteCalls()).toHaveLength(2);

      if (!secondDiscoverBodyDeferred.resolve) {
        throw new Error('secondDiscoverBodyDeferred was not assigned');
      }
      secondDiscoverBodyDeferred.resolve({ loot: [{ g: 'c2', t: 1, l: 5, a: 4 }] });
      await secondDiscoverResponse.json();
      const cacheAfterFirstRun = readRawInventoryCache();
      if (!isUnknownArray(cacheAfterFirstRun)) throw new Error('expected array cache');
      simulateInventoryCacheWrite([...cacheAfterFirstRun, { g: 'c2', t: 1, l: 5, a: 4 }]);
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(4);
      expect(readRawInventoryCache()).toEqual([
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
        { g: 'c2', t: 1, l: 5, a: 3 },
      ]);
      expect(invElement.textContent).toBe('2901');
    });

    test('перезапись inventory-cache старым снимком игры между DELETE-группами не откатывает прогресс прошлых групп', async () => {
      const secondDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2941 } }));
          }
          if (inventoryCallIndex === 2) {
            return new Promise<Response>((resolve) => {
              secondDeleteDeferred.resolve = resolve;
            });
          }
          return Promise.resolve(makeJsonResponse({ count: { total: 2936 } }));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.cores[1] = 0;
      settings.limits.catalysers[3] = 10;
      saveCleanupSettings(settings);
      setLockMigrationDone();

      const preCleanupSnapshot = [
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'c1', t: 1, l: 1, a: 4 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
      ];
      localStorage.setItem('inventory-cache', JSON.stringify(preCleanupSnapshot));

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 10 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
      ]);

      simulateInventoryCacheWrite([
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'c1', t: 1, l: 1, a: 4 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 1 },
      ]);

      if (!secondDeleteDeferred.resolve) throw new Error('secondDeleteDeferred was not assigned');
      secondDeleteDeferred.resolve(makeJsonResponse({ count: { total: 2936 } }));
      await flushPromises();

      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 10 },
        { g: 'k3', t: 2, l: 3, a: 10 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 1 },
      ]);

      await simulateDiscoverAndCacheWrite();
      await flushPromises();
      expect(inventoryDeleteCalls()).toHaveLength(2);
    });

    test('не удаляет ключи ниже лимита и учитывает в тосте только подтверждённые группы, если запас ключей уменьшился во время удаления ядер', async () => {
      const firstDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return new Promise<Response>((resolve) => {
              firstDeleteDeferred.resolve = resolve;
            });
          }
          return Promise.resolve(makeJsonResponse({ count: { total: 2943 } }));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 3;
      saveCleanupSettings(settings);
      setLockMigrationDone();

      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c5', t: 1, l: 5, a: 15 },
          { g: 'r1', t: 3, l: 'p1', a: 5, f: null },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(1);

      // Пока сервер удаляет ядра, игрок потратил один ключ на линию (осталось 4 при лимите 3).
      simulateInventoryCacheWrite([
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 4, f: null },
      ]);

      if (!firstDeleteDeferred.resolve) throw new Error('firstDeleteDeferred was not assigned');
      firstDeleteDeferred.resolve(makeJsonResponse({ count: { total: 2944 } }));
      await flushPromises();

      const calls = inventoryDeleteCalls();
      expect(calls).toHaveLength(2);
      expect(parseDeleteCallBody(calls[1])).toEqual({
        tab: 3,
        selection: { r1: 1 },
      });
      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 10 },
        { g: 'r1', t: 3, l: 'p1', a: 3, f: null },
      ]);
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith('Очистка (6): Co5 ×5, Ref ×1');
    });

    test('при частичном сбое HTTP 429 после записи старого снимка игры сохраняет списание первой группы и новую отметку без повторного удаления', async () => {
      const secondDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2945 } }));
          }
          if (inventoryCallIndex === 2) {
            return new Promise<Response>((resolve) => {
              secondDeleteDeferred.resolve = resolve;
            });
          }
          const total = inventoryCallIndex === 3 ? 2940 : 2939;
          return Promise.resolve(makeJsonResponse({ count: { total } }));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.catalysers[3] = 10;
      settings.limits.referencesMode = 'fast';
      settings.limits.referencesFastLimit = 2;
      saveCleanupSettings(settings);
      setLockMigrationDone();

      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c5', t: 1, l: 5, a: 15 },
          { g: 'k3', t: 2, l: 3, a: 15 },
          { g: 'r1', t: 3, l: 'p1', a: 3, f: 0 },
          { g: 'r2', t: 3, l: 'p2', a: 1, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);

      simulateInventoryCacheWrite([
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 3, f: 0 },
        { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
      ]);

      if (!secondDeleteDeferred.resolve) throw new Error('secondDeleteDeferred was not assigned');
      secondDeleteDeferred.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 10 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 3, f: 0 },
        { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
      ]);
      expect(invElement.textContent).toBe('2945');
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith('Частичная очистка (5): Co5 ×5. Ошибка: HTTP 429', {
        type: 'error',
      });

      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      const allDeleteCalls = inventoryDeleteCalls();
      expect(allDeleteCalls).toHaveLength(4);
      const secondRunBodies = allDeleteCalls.slice(2).map(parseDeleteCallBody);
      expect(secondRunBodies).toEqual([
        { tab: 2, selection: { k3: 5 } },
        { tab: 3, selection: { r1: 1 } },
      ]);
      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 10 },
        { g: 'k3', t: 2, l: 3, a: 10 },
        { g: 'r1', t: 3, l: 'p1', a: 2, f: 0 },
        { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
      ]);
    });

    test('запись старого снимка игры перед параллельным новым изучением зажимается сразу и сохраняет реальный новый лут', async () => {
      const secondDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      const secondDiscoverLoot = [
        { g: 'c1', t: 1, l: 1, a: 1 },
        { g: 'c5', t: 1, l: 5, a: 1 },
      ];
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2945 } }));
          }
          if (inventoryCallIndex === 2) {
            return new Promise<Response>((resolve) => {
              secondDeleteDeferred.resolve = resolve;
            });
          }
          return Promise.resolve(makeJsonResponse({ count: { total: 2941 } }));
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: secondDiscoverLoot }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.catalysers[3] = 10;
      saveCleanupSettings(settings);
      setLockMigrationDone();

      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c5', t: 1, l: 5, a: 15 },
          { g: 'k3', t: 2, l: 3, a: 15 },
          { g: 'r2', t: 3, l: 'p2', a: 1, f: 0 },
        ]),
      );

      void inventoryCleanup.enable();
      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      expect(inventoryDeleteCalls()).toHaveLength(2);

      simulateInventoryCacheWrite([
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'k3', t: 2, l: 3, a: 15 },
        { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
      ]);

      const secondDiscoverResponse = await window.fetch('/api/discover', {
        method: 'post',
        body: JSON.stringify({ guid: 'p2', wish: 0 }),
      });
      await secondDiscoverResponse.json();
      simulateInventoryCacheWrite(appendLootToCacheSnapshot(secondDiscoverLoot));
      await flushPromises();

      if (!secondDeleteDeferred.resolve) throw new Error('secondDeleteDeferred was not assigned');
      secondDeleteDeferred.resolve(makeJsonResponse({ count: { total: 2942 } }));
      await flushPromises();

      expect(readRawInventoryCache()).toEqual([
        { g: 'c5', t: 1, l: 5, a: 11 },
        { g: 'k3', t: 2, l: 3, a: 10 },
        { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
        { g: 'c1', t: 1, l: 1, a: 1 },
      ]);

      await simulateDiscoverAndCacheWrite();
      await flushPromises();

      const allDeleteCalls = inventoryDeleteCalls();
      expect(allDeleteCalls).toHaveLength(3);
      expect(parseDeleteCallBody(allDeleteCalls[2])).toEqual({
        tab: 1,
        selection: { c5: 1 },
      });
    });

    test('при ошибке localStorage.setItem в onGroupDeleted обновляет #self-info__inv серверным остатком, останавливает очередь и показывает тост ошибки', async () => {
      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.catalysers[3] = 10;
      saveCleanupSettings(settings);
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'c5', t: 1, l: 5, a: 15 },
          { g: 'k3', t: 2, l: 3, a: 15 },
        ]),
      );
      deleteTotalResponse = 2945;

      const realPrototypeSetItem = Storage.prototype.setItem;
      let cacheWritesAfterEnable = 0;
      let failOnSecondCacheWrite = true;
      const setItemSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ): void {
        if (key === 'inventory-cache') {
          cacheWritesAfterEnable++;
          if (failOnSecondCacheWrite && cacheWritesAfterEnable === 2) {
            throw new Error('QuotaExceededError');
          }
        }
        realPrototypeSetItem.call(this, key, value);
      });

      try {
        void inventoryCleanup.enable();
        await simulateDiscoverAndCacheWrite();
        await flushPromises();

        expect(inventoryDeleteCalls()).toHaveLength(1);
        expect(invElement.textContent).toBe('2945');
        expect(showToastSpy).toHaveBeenCalledTimes(1);
        expect(showToastSpy).toHaveBeenCalledWith(
          'Частичная очистка (5): Co5 ×5. Ошибка: QuotaExceededError',
          { type: 'error' },
        );

        failOnSecondCacheWrite = false;
        deleteTotalResponse = 2935;
        await simulateDiscoverAndCacheWrite();
        await flushPromises();
        expect(inventoryDeleteCalls()).toHaveLength(3);
      } finally {
        void inventoryCleanup.disable();
        setItemSpy.mockRestore();
      }
    });

    test('ветка own-property localStorage.setItem (Chrome/WebView) перехватывает игровой setJson, зажимает старый снимок и чисто снимается при disable', async () => {
      const store = new Map<string, string>([
        ['auth', 'test-token'],
        [
          'inventory-cache',
          JSON.stringify([
            { g: 'c5', t: 1, l: 5, a: 15 },
            { g: 'k3', t: 2, l: 3, a: 15 },
            { g: 'r2', t: 3, l: 'p2', a: 1, f: 0 },
          ]),
        ],
      ]);
      const ownSetItem = jest.fn(function (this: Storage, key: string, value: string): void {
        store.set(key, value);
      });
      const fakeStorage: Storage = {
        get length(): number {
          return store.size;
        },
        key(index: number): string | null {
          return Array.from(store.keys())[index] ?? null;
        },
        getItem(key: string): string | null {
          return store.get(key) ?? null;
        },
        setItem: ownSetItem,
        removeItem(key: string): void {
          store.delete(key);
        },
        clear(): void {
          store.clear();
        },
      };

      const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(
        window,
        'localStorage',
      );
      const secondDeleteDeferred: { resolve: ((response: Response) => void) | null } = {
        resolve: null,
      };
      let inventoryCallIndex = 0;

      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = extractRequestUrl(input);
        if (url.includes('/api/inventory')) {
          inventoryCallIndex++;
          if (inventoryCallIndex === 1) {
            return Promise.resolve(makeJsonResponse({ count: { total: 2945 } }));
          }
          return new Promise<Response>((resolve) => {
            secondDeleteDeferred.resolve = resolve;
          });
        }
        if (url.includes('/api/discover')) {
          return Promise.resolve(makeJsonResponse({ loot: [] }));
        }
        return Promise.resolve(makeJsonResponse({}));
      });

      const { invElement } = setupInventoryDom(2950, 3000);
      const settings = defaultCleanupSettings();
      settings.limits.cores[5] = 10;
      settings.limits.catalysers[3] = 10;
      saveCleanupSettings(settings);
      const savedSettingsRaw = localStorage.getItem('svp_inventoryCleanup');
      if (savedSettingsRaw !== null) {
        store.set('svp_inventoryCleanup', savedSettingsRaw);
      }

      const gameSetJson = function (this: Storage, key: string, payload: unknown): void {
        this.setItem(key, JSON.stringify(payload));
      };

      Object.defineProperty(window, 'localStorage', {
        value: fakeStorage,
        configurable: true,
      });

      try {
        void inventoryCleanup.enable();
        expect(fakeStorage.setItem).not.toBe(ownSetItem);

        await window.fetch('/api/discover', {
          method: 'post',
          body: JSON.stringify({ guid: 'p1', wish: 0 }),
        });
        gameSetJson.call(
          fakeStorage,
          'inventory-cache',
          JSON.parse(store.get('inventory-cache') ?? '[]'),
        );
        await flushPromises();

        expect(inventoryDeleteCalls()).toHaveLength(2);

        gameSetJson.call(fakeStorage, 'inventory-cache', [
          { g: 'c5', t: 1, l: 5, a: 15 },
          { g: 'k3', t: 2, l: 3, a: 15 },
          { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
        ]);

        if (!secondDeleteDeferred.resolve) throw new Error('secondDeleteDeferred was not assigned');
        secondDeleteDeferred.resolve(makeJsonResponse({ error: 'rate limited' }, 429));
        await flushPromises();

        expect(invElement.textContent).toBe('2945');
        expect(JSON.parse(store.get('inventory-cache') ?? '[]')).toEqual([
          { g: 'c5', t: 1, l: 5, a: 10 },
          { g: 'k3', t: 2, l: 3, a: 15 },
          { g: 'r2', t: 3, l: 'p2', a: 1, f: 1 },
        ]);

        void inventoryCleanup.disable();
        expect(fakeStorage.setItem).toBe(ownSetItem);
      } finally {
        void inventoryCleanup.disable();
        if (originalLocalStorageDescriptor) {
          Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
        }
      }
    });
  });
});

// --- cleanupSettingsUi ---

describe('cleanupSettingsUi', () => {
  afterEach(() => {
    destroyCleanupSettingsUi();
    document.body.innerHTML = '';
    localStorage.removeItem('svp_inventoryCleanup');
  });

  test('injectStyles adds style element on init', () => {
    initCleanupSettingsUi();
    const styleElement = document.getElementById('svp-inventoryCleanup');
    expect(styleElement).not.toBeNull();
  });

  test('destroyCleanupSettingsUi removes style element', () => {
    initCleanupSettingsUi();
    destroyCleanupSettingsUi();
    const styleElement = document.getElementById('svp-inventoryCleanup');
    expect(styleElement).toBeNull();
  });

  test('injects configure button into module row', () => {
    const settingsPanel = document.createElement('div');
    settingsPanel.id = 'svp-settings-panel';
    const row = document.createElement('div');
    row.className = 'svp-module-row';
    const nameLine = document.createElement('div');
    nameLine.className = 'svp-module-name-line';
    const moduleId = document.createElement('div');
    moduleId.className = 'svp-module-id';
    moduleId.textContent = 'inventoryCleanup';
    nameLine.appendChild(moduleId);
    row.appendChild(nameLine);
    settingsPanel.appendChild(row);
    document.body.appendChild(settingsPanel);

    initCleanupSettingsUi();

    const configButton = document.querySelector('.svp-cleanup-configure-button');
    expect(configButton).not.toBeNull();
  });

  test('панель настроек объясняет принцип работы очистки', () => {
    const settingsPanel = document.createElement('div');
    settingsPanel.id = 'svp-settings-panel';
    const row = document.createElement('div');
    row.className = 'svp-module-row';
    const nameLine = document.createElement('div');
    nameLine.className = 'svp-module-name-line';
    const moduleId = document.createElement('div');
    moduleId.className = 'svp-module-id';
    moduleId.textContent = 'inventoryCleanup';
    nameLine.appendChild(moduleId);
    row.appendChild(nameLine);
    settingsPanel.appendChild(row);
    document.body.appendChild(settingsPanel);

    initCleanupSettingsUi();
    document.querySelector<HTMLElement>('.svp-cleanup-configure-button')?.click();

    const description = document.querySelector<HTMLElement>('.svp-cleanup-description');
    if (!description) throw new Error('description not rendered');
    const points = [...description.querySelectorAll('li')].map((item) => item.textContent);
    expect(points).toEqual([
      'Runs right after a point discovery',
      'Only when free inventory slots drop below the threshold below',
      'Only what exceeds the limit you set is deleted',
      'Keys of points marked with a lock or a star are never deleted',
    ]);
  });

  test('в футере панели настроек основное действие (сохранение) стоит первым', () => {
    const settingsPanel = document.createElement('div');
    settingsPanel.id = 'svp-settings-panel';
    const row = document.createElement('div');
    row.className = 'svp-module-row';
    const nameLine = document.createElement('div');
    nameLine.className = 'svp-module-name-line';
    const moduleId = document.createElement('div');
    moduleId.className = 'svp-module-id';
    moduleId.textContent = 'inventoryCleanup';
    nameLine.appendChild(moduleId);
    row.appendChild(nameLine);
    settingsPanel.appendChild(row);
    document.body.appendChild(settingsPanel);

    initCleanupSettingsUi();
    document.querySelector<HTMLElement>('.svp-cleanup-configure-button')?.click();

    const footerButtons = document.querySelectorAll<HTMLElement>(
      '.svp-cleanup-footer .svp-cleanup-button',
    );
    expect(footerButtons.length).toBe(2);
    expect(footerButtons[0].classList.contains('svp-cleanup-button-primary')).toBe(true);
    expect(footerButtons[0].textContent).toBe('Save');
    expect(footerButtons[1].textContent).toBe('Cancel');
  });
});
