import { ITEM_TYPE_REFERENCE } from '../../core/gameConstants';
import {
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from '../../core/gameVersion';
import type { IRefByGuid } from './slowRefsDelete';
import {
  calculateSlowDeletions,
  collectOverLimit,
  fetchPointTeam,
  fetchTeamsForGuids,
  FETCH_CONCURRENCY,
} from './slowRefsDelete';
import type { IDeletionEntry } from './cleanupCalculator';
import { calculateDeletions } from './cleanupCalculator';
import { registerModules as registerModulesForTest } from '../../core/moduleRegistry';
import * as toast from '../../core/toast';
import {
  loadFavorites as loadFavoritesForTest,
  resetForTests as resetFavoritesStoreForTests,
  setLockMigrationDone,
} from '../../core/favoritesStore';

// --- collectOverLimit ---

describe('collectOverLimit', () => {
  test('limit=-1 не удаляет ничего', () => {
    const refs: IRefByGuid[] = [{ itemGuid: 'r1', pointGuid: 'p1', amount: 100 }];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, -1, deletions);
    expect(deletions).toEqual([]);
  });

  test('limit=0 удаляет все ключи от каждой точки', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'r1', pointGuid: 'p1', amount: 5 },
      { itemGuid: 'r2', pointGuid: 'p2', amount: 3 },
    ];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, 0, deletions);
    expect(deletions).toEqual([
      { guid: 'r1', type: ITEM_TYPE_REFERENCE, level: null, amount: 5, pointGuid: 'p1' },
      { guid: 'r2', type: ITEM_TYPE_REFERENCE, level: null, amount: 3, pointGuid: 'p2' },
    ]);
  });

  test('per-point лимит: каждая точка рассчитывается отдельно', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'r1', pointGuid: 'p1', amount: 10 },
      { itemGuid: 'r2', pointGuid: 'p2', amount: 3 },
    ];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, 5, deletions);
    // p1: 10-5=5 к удалению. p2: 3<=5, ок.
    expect(deletions).toEqual([
      { guid: 'r1', type: ITEM_TYPE_REFERENCE, level: null, amount: 5, pointGuid: 'p1' },
    ]);
  });

  test('multi-stack одной точки: FIFO внутри группы', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'r1', pointGuid: 'p1', amount: 4 },
      { itemGuid: 'r2', pointGuid: 'p1', amount: 6 },
    ];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, 3, deletions);
    // p1: всего 10, лимит 3, excess 7. FIFO: 4 из r1, 3 из r2.
    expect(deletions).toEqual([
      { guid: 'r1', type: ITEM_TYPE_REFERENCE, level: null, amount: 4, pointGuid: 'p1' },
      { guid: 'r2', type: ITEM_TYPE_REFERENCE, level: null, amount: 3, pointGuid: 'p1' },
    ]);
  });

  test('количество в пределах лимита — ничего не удаляется', () => {
    const refs: IRefByGuid[] = [{ itemGuid: 'r1', pointGuid: 'p1', amount: 2 }];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, 5, deletions);
    expect(deletions).toEqual([]);
  });

  test('количество ровно равно лимиту — ничего не удаляется', () => {
    const refs: IRefByGuid[] = [{ itemGuid: 'r1', pointGuid: 'p1', amount: 5 }];
    const deletions: IDeletionEntry[] = [];
    collectOverLimit(refs, 5, deletions);
    expect(deletions).toEqual([]);
  });

  test('пустой массив refs — ничего не удаляется', () => {
    const deletions: IDeletionEntry[] = [];
    collectOverLimit([], 0, deletions);
    expect(deletions).toEqual([]);
  });
});

// --- calculateSlowDeletions ---

describe('calculateSlowDeletions', () => {
  const PLAYER_TEAM = 1;
  const ENEMY_TEAM = 2;

  test('allied и notAllied лимиты применяются к разным фракциям', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'a1', pointGuid: 'pa', amount: 10 }, // allied
      { itemGuid: 'h1', pointGuid: 'ph', amount: 8 }, // not allied
    ];
    const teams = new Map<string, number | null>([
      ['pa', PLAYER_TEAM],
      ['ph', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, 3, 2);
    // allied pa: 10-3=7. notAllied ph: 8-2=6.
    expect(result).toEqual([
      { guid: 'a1', type: ITEM_TYPE_REFERENCE, level: null, amount: 7, pointGuid: 'pa' },
      { guid: 'h1', type: ITEM_TYPE_REFERENCE, level: null, amount: 6, pointGuid: 'ph' },
    ]);
  });

  test('unknown team (null) — считается несоюзным, применяется notAlliedLimit', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'r1', pointGuid: 'p1', amount: 100 }, // team=null (нейтральная)
      { itemGuid: 'r2', pointGuid: 'p2', amount: 50 }, // team=ENEMY
    ];
    const teams = new Map<string, number | null>([
      ['p1', null],
      ['p2', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, 0, 0);
    // p1: null → notAllied, limit=0 → delete all. p2: enemy → notAllied, limit=0 → delete all.
    expect(result).toEqual([
      { guid: 'r1', type: ITEM_TYPE_REFERENCE, level: null, amount: 100, pointGuid: 'p1' },
      { guid: 'r2', type: ITEM_TYPE_REFERENCE, level: null, amount: 50, pointGuid: 'p2' },
    ]);
  });

  test('unknown team (undefined/missing) — считается несоюзным', () => {
    const refs: IRefByGuid[] = [{ itemGuid: 'r1', pointGuid: 'p1', amount: 10 }];
    const teams = new Map<string, number | null>(); // p1 отсутствует в teams
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, -1, 0);
    // p1: undefined → notAllied, limit=0 → delete all.
    expect(result).toEqual([
      { guid: 'r1', type: ITEM_TYPE_REFERENCE, level: null, amount: 10, pointGuid: 'p1' },
    ]);
  });

  test('unknown team (null) + notAlliedLimit=-1 — не удаляется', () => {
    const refs: IRefByGuid[] = [{ itemGuid: 'r1', pointGuid: 'p1', amount: 10 }];
    const teams = new Map<string, number | null>([['p1', null]]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, 0, -1);
    // p1: null → notAllied, limit=-1 → skip.
    expect(result).toEqual([]);
  });

  test('allied=-1 не удаляет allied, notAllied удаляется', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'a1', pointGuid: 'pa', amount: 50 },
      { itemGuid: 'h1', pointGuid: 'ph', amount: 10 },
    ];
    const teams = new Map<string, number | null>([
      ['pa', PLAYER_TEAM],
      ['ph', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, -1, 3);
    // allied: -1 → skip. notAllied: 10-3=7.
    expect(result).toEqual([
      { guid: 'h1', type: ITEM_TYPE_REFERENCE, level: null, amount: 7, pointGuid: 'ph' },
    ]);
  });

  test('оба лимита -1 — ничего не удаляется', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'a1', pointGuid: 'pa', amount: 100 },
      { itemGuid: 'h1', pointGuid: 'ph', amount: 100 },
    ];
    const teams = new Map<string, number | null>([
      ['pa', PLAYER_TEAM],
      ['ph', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, -1, -1);
    expect(result).toEqual([]);
  });

  test('оба лимита 0 — удаляются все, включая нейтральные', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'a1', pointGuid: 'pa', amount: 5 },
      { itemGuid: 'h1', pointGuid: 'ph', amount: 3 },
      { itemGuid: 'u1', pointGuid: 'pu', amount: 7 }, // нейтральная (null)
    ];
    const teams = new Map<string, number | null>([
      ['pa', PLAYER_TEAM],
      ['ph', ENEMY_TEAM],
      ['pu', null],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, 0, 0);
    // Все удаляются: allied limit=0, notAllied limit=0. Нейтральная pu → notAllied.
    expect(result).toEqual([
      { guid: 'a1', type: ITEM_TYPE_REFERENCE, level: null, amount: 5, pointGuid: 'pa' },
      { guid: 'h1', type: ITEM_TYPE_REFERENCE, level: null, amount: 3, pointGuid: 'ph' },
      { guid: 'u1', type: ITEM_TYPE_REFERENCE, level: null, amount: 7, pointGuid: 'pu' },
    ]);
  });

  test('несколько точек одной фракции — per-point лимит', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'h1', pointGuid: 'ph1', amount: 10 },
      { itemGuid: 'h2', pointGuid: 'ph2', amount: 2 },
    ];
    const teams = new Map<string, number | null>([
      ['ph1', ENEMY_TEAM],
      ['ph2', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, -1, 5);
    // ph1: 10-5=5. ph2: 2<=5, ок.
    expect(result).toEqual([
      { guid: 'h1', type: ITEM_TYPE_REFERENCE, level: null, amount: 5, pointGuid: 'ph1' },
    ]);
  });

  test('пустой список refs — пустой результат', () => {
    const teams = new Map<string, number | null>();
    const result = calculateSlowDeletions([], teams, PLAYER_TEAM, 0, 0);
    expect(result).toEqual([]);
  });

  // Дизайн-контракт: calculateSlowDeletions — чистая функция, не фильтрует
  // избранные. Фильтрация происходит в caller'е (runSlowDelete, строка 247),
  // который передаёт уже отфильтрованный массив nonFavRefs.
  test('НЕ фильтрует избранные — это ответственность caller (runSlowDelete)', () => {
    const refs: IRefByGuid[] = [
      { itemGuid: 'fav1', pointGuid: 'fav-point', amount: 10 },
      { itemGuid: 'enemy1', pointGuid: 'enemy-point', amount: 5 },
    ];
    const teams = new Map<string, number | null>([
      ['fav-point', PLAYER_TEAM],
      ['enemy-point', ENEMY_TEAM],
    ]);
    const result = calculateSlowDeletions(refs, teams, PLAYER_TEAM, 2, 2);
    // fav-point ВКЛЮЧЁН в результат — функция не знает про избранные.
    expect(result).toEqual([
      { guid: 'fav1', type: ITEM_TYPE_REFERENCE, level: null, amount: 8, pointGuid: 'fav-point' },
      {
        guid: 'enemy1',
        type: ITEM_TYPE_REFERENCE,
        level: null,
        amount: 3,
        pointGuid: 'enemy-point',
      },
    ]);
  });
});

// --- Регрессия: empty favorites + fast mode (P0-4) ---

describe('регрессия: calculateDeletions с empty favorites и snapshotReady', () => {
  // Этот тест живёт здесь рядом с slowRefsDelete, но тестирует calculateDeletions —
  // регрессия на баг, когда favoritedGuids.size > 0 блокировал fast-mode при 0 избранных.

  function unlimitedLimits() {
    const levelLimits: Record<number, number> = {};
    for (let level = 1; level <= 10; level++) {
      levelLimits[level] = -1;
    }
    return {
      cores: { ...levelLimits },
      catalysers: { ...levelLimits },
      referencesMode: 'fast' as const,
      referencesFastLimit: 2,
      referencesAlliedLimit: -1,
      referencesNotAlliedLimit: -1,
    };
  }

  test('кэш без поля f во всех стопках: ключи НЕ удаляются (lock недоступен)', () => {
    const items = [
      { g: 'r1', t: 3 as const, l: 'p1', a: 5 },
      { g: 'r2', t: 3 as const, l: 'p2', a: 1 },
    ];
    const result = calculateDeletions(items, unlimitedLimits());
    expect(result).toEqual([]);
  });
});

// --- fetchPointTeam ---

// jsdom не имеет нативного fetch — создаём мок вручную.
let mockFetchFunction: jest.Mock;

beforeEach(() => {
  mockFetchFunction = jest.fn();
  globalThis.fetch = mockFetchFunction;
  setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
});

afterEach(() => {
  resetDetectedVersionForTest();
  // Убираем мок: в jsdom fetch изначально не определён.
  globalThis.fetch = undefined as unknown as typeof fetch;
});

describe('fetchPointTeam', () => {
  test('успешный ответ — возвращает team number', async () => {
    mockFetchFunction.mockResolvedValue(
      new Response(JSON.stringify({ data: { g: 'p1', te: 2 } }), { status: 200 }),
    );
    const result = await fetchPointTeam('p1');
    expect(result).toBe(2);
  });

  test('ответ без data — возвращает null', async () => {
    mockFetchFunction.mockResolvedValue(
      new Response(JSON.stringify({ error: 'nope' }), { status: 200 }),
    );
    const result = await fetchPointTeam('p1');
    expect(result).toBeNull();
  });

  test('HTTP ошибка — возвращает null', async () => {
    mockFetchFunction.mockResolvedValue(new Response('', { status: 500 }));
    const result = await fetchPointTeam('p1');
    expect(result).toBeNull();
  });

  test('сетевая ошибка (fetch reject) — возвращает null', async () => {
    mockFetchFunction.mockRejectedValue(new Error('network'));
    const result = await fetchPointTeam('p1');
    expect(result).toBeNull();
  });

  test('data.te не number — возвращает null', async () => {
    mockFetchFunction.mockResolvedValue(
      new Response(JSON.stringify({ data: { g: 'p1', te: 'string' } }), { status: 200 }),
    );
    const result = await fetchPointTeam('p1');
    expect(result).toBeNull();
  });
});

// --- fetchTeamsForGuids ---

describe('fetchTeamsForGuids', () => {
  test('успешно получает team для всех GUID', async () => {
    mockFetchFunction.mockImplementation((url: string) => {
      const guid = new URL(url, 'http://localhost').searchParams.get('guid');
      const team = guid === 'p1' ? 1 : 2;
      return Promise.resolve(new Response(JSON.stringify({ data: { g: guid, te: team } })));
    });
    const progress = jest.fn();
    const result = await fetchTeamsForGuids(['p1', 'p2'], progress);
    expect(result.get('p1')).toBe(1);
    expect(result.get('p2')).toBe(2);
    expect(result.size).toBe(2);
  });

  test('progress callback вызывается для каждого GUID', async () => {
    mockFetchFunction.mockResolvedValue(new Response(JSON.stringify({ data: { te: 1 } })));
    const progress = jest.fn();
    await fetchTeamsForGuids(['a', 'b', 'c'], progress);
    expect(progress).toHaveBeenCalledTimes(3);
    expect(progress).toHaveBeenCalledWith(1, 3);
    expect(progress).toHaveBeenCalledWith(2, 3);
    expect(progress).toHaveBeenCalledWith(3, 3);
  });

  test('ошибка fetch для одного GUID — null для этого, остальные ок', async () => {
    mockFetchFunction.mockImplementation((url: string) => {
      const guid = new URL(url, 'http://localhost').searchParams.get('guid');
      if (guid === 'p2') return Promise.reject(new Error('network'));
      return Promise.resolve(new Response(JSON.stringify({ data: { g: guid, te: 1 } })));
    });
    const result = await fetchTeamsForGuids(['p1', 'p2', 'p3'], jest.fn());
    expect(result.get('p1')).toBe(1);
    expect(result.get('p2')).toBeNull();
    expect(result.get('p3')).toBe(1);
  });

  test('concurrency: не более FETCH_CONCURRENCY параллельных запросов', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    mockFetchFunction.mockImplementation(() => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          concurrent--;
          resolve(new Response(JSON.stringify({ data: { te: 1 } })));
        }, 10);
      });
    });
    const guids = Array.from({ length: 10 }, (_, index) => `p${index}`);
    await fetchTeamsForGuids(guids, jest.fn());
    expect(maxConcurrent).toBeLessThanOrEqual(FETCH_CONCURRENCY);
    expect(maxConcurrent).toBe(FETCH_CONCURRENCY);
  });

  test('пустой массив — пустой результат', async () => {
    const result = await fetchTeamsForGuids([], jest.fn());
    expect(result.size).toBe(0);
    expect(mockFetchFunction).not.toHaveBeenCalled();
  });
});

// --- кнопка «Очистить ключи»: disabled при лимитах -1/-1 ---

import { installSlowRefsDelete, uninstallSlowRefsDelete } from './slowRefsDelete';
import * as refsDeletionMigrationGate from '../../core/refsDeletionMigrationGate';

describe('кнопка «Очистить ключи»: disabled при -1/-1', () => {
  function fullLevelLimits(): Record<number, number> {
    // type guard isLevelLimits требует поля 1..10 типа number — иначе loadCleanupSettings
    // возвращает дефолт (mode='off') и кнопка не показывается, ломая тест.
    const limits: Record<number, number> = {};
    for (let level = 1; level <= 10; level++) limits[level] = -1;
    return limits;
  }

  function setSettings(options: { allied: number; notAllied: number }): void {
    localStorage.setItem(
      'svp_inventoryCleanup',
      JSON.stringify({
        version: 2,
        limits: {
          cores: fullLevelLimits(),
          catalysers: fullLevelLimits(),
          referencesMode: 'slow',
          referencesFastLimit: -1,
          referencesAlliedLimit: options.allied,
          referencesNotAlliedLimit: options.notAllied,
        },
        minFreeSlots: 100,
      }),
    );
  }

  function makeBar(): HTMLElement {
    // Кнопка инжектируется в .inventory__controls перед нативной
    // #inventory-delete. Минимальная DOM-обвязка: создаём controls с
    // delete-кнопкой внутри, как в реальном инвентаре.
    const controls = document.createElement('div');
    controls.className = 'inventory__controls';
    const deleteSlot = document.createElement('div');
    const deleteButton = document.createElement('button');
    deleteButton.id = 'inventory-delete';
    deleteSlot.appendChild(deleteButton);
    controls.appendChild(deleteSlot);
    document.body.appendChild(controls);
    return controls;
  }

  function getButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>('.svp-cleanup-slow-refs-button');
  }

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    uninstallSlowRefsDelete();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  test('лимиты -1/-1: кнопка disabled', () => {
    setSettings({ allied: -1, notAllied: -1 });
    makeBar();

    installSlowRefsDelete();
    const button = getButton();
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(button?.title).toMatch(/-1.*allied|allied.*-1|союзные/i);
  });

  test('хотя бы один лимит задан (allied=5, notAllied=-1): кнопка активна', () => {
    setSettings({ allied: 5, notAllied: -1 });
    makeBar();

    installSlowRefsDelete();
    const button = getButton();
    expect(button?.disabled).toBe(false);
    expect(button?.title).toBe('');
  });

  test('хотя бы один лимит задан (allied=-1, notAllied=10): кнопка активна', () => {
    setSettings({ allied: -1, notAllied: 10 });
    makeBar();

    installSlowRefsDelete();
    const button = getButton();
    expect(button?.disabled).toBe(false);
  });

  test('клик по disabled кнопке не запускает runSlowDelete', () => {
    setSettings({ allied: -1, notAllied: -1 });
    makeBar();

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');

    // confirm() вызывается внутри runSlowDelete (если бы он запустился).
    // Подменяем глобальный confirm на счётчик — он не должен дёрнуться.
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    button.click();

    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});

// --- Регрессия: кнопка скрыта пока snapshot favorites не загружен ---

describe('кнопка «Очистить ключи»: snapshot guard', () => {
  function fullLevelLimits(): Record<number, number> {
    const limits: Record<number, number> = {};
    for (let level = 1; level <= 10; level++) limits[level] = -1;
    return limits;
  }

  function setSlowSettings(): void {
    localStorage.setItem(
      'svp_inventoryCleanup',
      JSON.stringify({
        version: 2,
        limits: {
          cores: fullLevelLimits(),
          catalysers: fullLevelLimits(),
          referencesMode: 'slow',
          referencesFastLimit: -1,
          referencesAlliedLimit: 5,
          referencesNotAlliedLimit: 5,
        },
        minFreeSlots: 100,
      }),
    );
  }

  function makeBar(): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'inventory__controls';
    const deleteSlot = document.createElement('div');
    const deleteButton = document.createElement('button');
    deleteButton.id = 'inventory-delete';
    deleteSlot.appendChild(deleteButton);
    controls.appendChild(deleteSlot);
    document.body.appendChild(controls);
    return controls;
  }

  function getButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>('.svp-cleanup-slow-refs-button');
  }

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    resetFavoritesStoreForTests();
  });

  afterEach(() => {
    uninstallSlowRefsDelete();
    document.body.innerHTML = '';
    localStorage.clear();
    registerModulesForTest([]);
    resetFavoritesStoreForTests();
  });

  test('snapshot не загружен и модуль миграции активен → кнопка не показывается', () => {
    setSlowSettings();
    makeBar();
    registerModulesForTest([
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

    installSlowRefsDelete();
    expect(getButton()).toBeNull();
  });

  test('snapshot загружен и легаси-список пуст → кнопка показывается', async () => {
    setSlowSettings();
    makeBar();
    registerModulesForTest([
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
    await loadFavoritesForTest();

    installSlowRefsDelete();
    expect(getButton()).not.toBeNull();
    expect(getButton()?.disabled).toBe(false);
  });

  test('модуль миграции отключён → snapshot нерелевантен, кнопка показывается', () => {
    setSlowSettings();
    makeBar();
    registerModulesForTest([]);

    installSlowRefsDelete();
    expect(getButton()).not.toBeNull();
  });

  test('lock-migration-done выставлен → кнопка показывается даже при race-snapshot', () => {
    // После миграции пользователь нажал Mark as locked, флаг выставлен. Даже
    // если snapshot ещё не готов (init модуля favoritesMigration параллельный),
    // кнопка должна показываться - блокировка снята признанием миграции.
    setSlowSettings();
    makeBar();
    registerModulesForTest([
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
    setLockMigrationDone();

    installSlowRefsDelete();
    expect(getButton()).not.toBeNull();
  });
});

// --- Регрессия: runSlowDelete блокирует удаление при isProtectionFlagSupportAvailable=false ---
//
// Логика every(item.f !== undefined) в runSlowDelete дублирует ту же проверку
// в cleanupCalculator. Если в каком-то рефакторинге slowRefsDelete её ослабят
// (например, заменят every на some), unit-тесты cleanupCalculator останутся
// зелёными - там покрытие fast-режима. e2e-тест на сам runSlowDelete нужен,
// чтобы рассинхронизация лок-чек-логики между fast и slow была поймана сразу.

describe('runSlowDelete: isProtectionFlagSupportAvailable=false блокирует удаление', () => {
  function fullLevelLimits(): Record<number, number> {
    const limits: Record<number, number> = {};
    for (let level = 1; level <= 10; level++) limits[level] = -1;
    return limits;
  }

  function setSlowSettings(): void {
    localStorage.setItem(
      'svp_inventoryCleanup',
      JSON.stringify({
        version: 2,
        limits: {
          cores: fullLevelLimits(),
          catalysers: fullLevelLimits(),
          referencesMode: 'slow',
          referencesFastLimit: -1,
          referencesAlliedLimit: 5,
          referencesNotAlliedLimit: 5,
        },
        minFreeSlots: 100,
      }),
    );
  }

  function makeBar(): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'inventory__controls';
    const deleteSlot = document.createElement('div');
    const deleteButton = document.createElement('button');
    deleteButton.id = 'inventory-delete';
    deleteSlot.appendChild(deleteButton);
    controls.appendChild(deleteSlot);
    document.body.appendChild(controls);
    return controls;
  }

  function setPlayerTeam(team: number): void {
    // getPlayerTeam парсит var(--team-N) из inline-стиля #self-info__name.
    // jsdom не сохраняет CSS variables через style.color = ..., нужен setAttribute.
    const nameElement = document.createElement('div');
    nameElement.id = 'self-info__name';
    nameElement.setAttribute('style', `color: var(--team-${team})`);
    document.body.appendChild(nameElement);
  }

  function getButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>('.svp-cleanup-slow-refs-button');
  }

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    resetFavoritesStoreForTests();
  });

  afterEach(() => {
    uninstallSlowRefsDelete();
    document.body.innerHTML = '';
    localStorage.clear();
    registerModulesForTest([]);
    resetFavoritesStoreForTests();
    jest.restoreAllMocks();
  });

  async function prepareSlowDeletion(cache: string): Promise<HTMLButtonElement> {
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    localStorage.setItem('inventory-cache', cache);
    makeBar();
    await loadFavoritesForTest();
    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    return button;
  }

  const openKeys = { g: 'r1', t: 3, l: 'point-1', a: 6, f: null };

  function mockSlowDeletionRequests(): void {
    mockFetchFunction.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            init?.method === 'DELETE' ? { count: { total: 100 } } : { data: { te: 1 } },
          ),
        ),
      ),
    );
  }

  test.each([
    {
      version: null,
      expectedMessage: 'Key deletion disabled: game version could not be determined.',
    },
    {
      version: '99.0.0',
      expectedMessage: 'Key deletion disabled: game version 99.0.0 is not supported.',
    },
  ])(
    'неподтверждённая версия $version блокирует ручное удаление с тостом ошибки',
    async ({ version, expectedMessage }) => {
      setDetectedVersionForTest(version);
      const cache = JSON.stringify([openKeys]);
      const button = await prepareSlowDeletion(cache);
      const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      mockSlowDeletionRequests();

      button.click();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(mockFetchFunction).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(expectedMessage, { duration: 5000, type: 'error' });
      expect(localStorage.getItem('inventory-cache')).toBe(cache);

      if (version === null) {
        setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
        button.click();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(mockFetchFunction).toHaveBeenCalledWith(
          '/api/inventory',
          expect.objectContaining({ method: 'DELETE' }),
        );
      }
    },
  );

  test.each([4, 'lock', { locked: true }])(
    'режим "Медленно" блокирует удаление при неизвестном флаге %p',
    async (flag) => {
      const cache = JSON.stringify([openKeys, { ...openKeys, g: 'r2', f: flag }]);
      const button = await prepareSlowDeletion(cache);
      const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      mockSlowDeletionRequests();

      try {
        button.click();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(confirmSpy).not.toHaveBeenCalled();
        expect(mockFetchFunction).not.toHaveBeenCalled();
        expect(localStorage.getItem('inventory-cache')).toBe(cache);
        expect(showToast).toHaveBeenCalledWith(
          'Key deletion disabled: could not verify lock and favorite protection.',
          { duration: 5000, type: 'error' },
        );
      } finally {
        showToast.mockRestore();
        confirmSpy.mockRestore();
      }
    },
  );

  test.each(['schema', 'version'])(
    'режим «Медленно» повторяет проверку %s после запроса команд',
    async (change) => {
      const initialCache = JSON.stringify([openKeys]);
      const freshCache =
        change === 'schema'
          ? JSON.stringify([openKeys, { ...openKeys, g: 'r2', f: { locked: true } }])
          : initialCache;
      const button = await prepareSlowDeletion(initialCache);
      jest.spyOn(window, 'confirm').mockReturnValue(true);
      const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
      mockSlowDeletionRequests();
      mockFetchFunction.mockImplementationOnce(() => {
        localStorage.setItem('inventory-cache', freshCache);
        if (change === 'version') setDetectedVersionForTest('99.0.0');
        return Promise.resolve(new Response(JSON.stringify({ data: { te: 1 } })));
      });

      button.click();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(mockFetchFunction).toHaveBeenCalledTimes(1);
      expect(mockFetchFunction).toHaveBeenCalledWith('/api/point?guid=point-1&status=1');
      expect(localStorage.getItem('inventory-cache')).toBe(freshCache);
      expect(document.querySelector('.svp-cleanup-slow-modal')).toBeNull();
      const expectedMessage =
        change === 'schema'
          ? 'Key deletion disabled: could not verify lock and favorite protection.'
          : 'Key deletion disabled: game version 99.0.0 is not supported.';
      expect(showToast).toHaveBeenCalledWith(expectedMessage, { duration: 5000, type: 'error' });
    },
  );

  test('ошибка DELETE в режиме "Медленно" показывается тостом ошибки', async () => {
    const button = await prepareSlowDeletion(JSON.stringify([openKeys]));
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();
    mockFetchFunction.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'DELETE'
          ? new Response(null, { status: 500 })
          : new Response(JSON.stringify({ data: { te: 1 } })),
      ),
    );

    button.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.svp-cleanup-slow-modal')).toBeNull();
    expect(showToast).toHaveBeenCalledWith('Deletion error: HTTP 500', {
      duration: 5000,
      type: 'error',
    });
  });

  test('исчезновение одной стопки и уменьшение другой во время запроса команд не срывают очистку оставшихся ключей', async () => {
    const firstOpen = { g: 'r1', t: 3, l: 'point-1', a: 8, f: null };
    const secondOpen = { g: 'r2', t: 3, l: 'point-2', a: 8, f: null };
    const button = await prepareSlowDeletion(JSON.stringify([firstOpen, secondOpen]));
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    const showToast = jest.spyOn(toast, 'showToast').mockImplementation();

    const deletedBodies: string[] = [];
    let pointCalls = 0;
    mockFetchFunction.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        if (typeof init.body === 'string') deletedBodies.push(init.body);
        return Promise.resolve(new Response(JSON.stringify({ count: { total: 99 } })));
      }
      pointCalls++;
      if (pointCalls === 2) {
        localStorage.setItem('inventory-cache', JSON.stringify([{ ...secondOpen, a: 6 }]));
      }
      return Promise.resolve(new Response(JSON.stringify({ data: { te: 1 } })));
    });

    button.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    expect(deletedBodies).toEqual([JSON.stringify({ selection: { r2: 1 }, tab: 3 })]);
    expect(showToast).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'error' }),
    );
  });

  test('mix-кэш (часть стопок без f): кнопка кликается, но runSlowDelete отбивается до confirm', async () => {
    // Все предусловия для запуска runSlowDelete присутствуют: режим slow,
    // лимиты ненулевые, команда игрока известна, snapshot загружен. Только
    // mix-кэш должен блокировать - покрываем именно эту ветку, а не любую
    // другую раннюю остановку.
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
        { g: 'r2', t: 3, l: 'p2', a: 1 }, // без f
      ]),
    );
    makeBar();
    await loadFavoritesForTest();

    const fetchSpy = jest.spyOn(window, 'fetch');
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    expect(button.disabled).toBe(false);
    button.click();

    // Микротаски для async runSlowDelete.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('race-protection: точка, получившая замочек или звёздочку между confirm и DELETE, выпадает из payload', async () => {
    // Slow-flow async: между confirm (пользователь подтвердил запрос /api/point)
    // и финальным DELETE крутится fetchTeamsForGuids - иногда минуты при больших
    // списках. За это время пользователь мог пометить точку нативным замочком
    // или звёздочкой через игровой UI. Раньше final guard в deleteInventoryItems
    // re-fetch'ил и бросал throw на ВСЁМ батче. Теперь slowRefsDelete делает
    // partial filter перед deleteInventoryItems - симметрично с refsOnMap.
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    // 6 ключей у point-1 + 6 у point-2; allied-лимит 5 - оба должны попасть в
    // deletions (по 1 ключу на точку при условии team=1 для обеих).
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r1', t: 3, l: 'point-1', a: 6, f: 0 },
        { g: 'r2', t: 3, l: 'point-2', a: 6, f: 0 },
      ]),
    );
    makeBar();
    await loadFavoritesForTest();

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    // /api/point возвращает team игрока для обеих точек; после первого вызова
    // обновляем кэш, ставя на point-2 замочек.
    let pointCallCount = 0;
    const fetchSpy = jest.spyOn(window, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        pointCallCount++;
        if (pointCallCount === 1) {
          // Эмулируем нажатие нативного замочка на point-2 в момент team-fetch.
          localStorage.setItem(
            'inventory-cache',
            JSON.stringify([
              { g: 'r1', t: 3, l: 'point-1', a: 6, f: 0 },
              { g: 'r2', t: 3, l: 'point-2', a: 6, f: 0b10 },
            ]),
          );
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { te: 1 } }),
        } as unknown as Response);
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 100 } }),
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    button.click();

    // Дать всем await-микротаскам отработать (fetchTeamsForGuids + DELETE).
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });

    // Один DELETE-запрос с payload только на point-1 (point-2 отфильтрована).
    const deleteCalls = fetchSpy.mock.calls.filter((args) => {
      const init = args[1];
      return init?.method === 'DELETE';
    });
    expect(deleteCalls).toHaveLength(1);
    const init = deleteCalls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toHaveProperty('r1');
    expect(body.selection).not.toHaveProperty('r2');

    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('in-flight: второй клик не стартует второй пайплайн пока первый ждёт /api/point', async () => {
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 3, f: 0 }]),
    );
    makeBar();
    await loadFavoritesForTest();

    let releasePoint!: (value: Response) => void;
    const hang = new Promise<Response>((resolve) => {
      releasePoint = resolve;
    });

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = jest.spyOn(window, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        return hang;
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 100 } }),
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    button.click();
    await Promise.resolve();

    const countPointFetches = (): number =>
      fetchSpy.mock.calls.filter((args) => {
        const url =
          typeof args[0] === 'string'
            ? args[0]
            : args[0] instanceof URL
              ? args[0].href
              : args[0].url;
        return url.includes('/api/point');
      }).length;

    expect(countPointFetches()).toBe(1);

    button.click();
    await Promise.resolve();
    expect(countPointFetches()).toBe(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    releasePoint({
      ok: true,
      json: () => Promise.resolve({ data: { te: 1 } }),
    } as unknown as Response);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });

    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('fail-safe: legacy block toasts до confirm (симметрия snapshot gate)', async () => {
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 3, f: 0 }]),
    );
    makeBar();
    await loadFavoritesForTest();

    const reasonSpy = jest
      .spyOn(refsDeletionMigrationGate, 'getLegacyMigrationRefsDeletionBlockReason')
      .mockReturnValue('legacy');

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = jest.spyOn(window, 'fetch');

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    button.click();

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.svp-toast')?.textContent).toMatch(
      /миграц|migration|favorites/i,
    );

    reasonSpy.mockRestore();
    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('пустой кэш ключей: isProtectionFlagSupportAvailable=false (refStacks.length=0), runSlowDelete отбивается до confirm', async () => {
    // length=0 ветка проверки `refStacks.length > 0 && every(...)` - тоже
    // считается isProtectionFlagSupportAvailable=false. Без теста замена condition'а на
    // голый every прошла бы мимо, потому что every на пустом массиве вернёт true.
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'c1', t: 1, l: 5, a: 3 }, // только cores, без рефов
      ]),
    );
    makeBar();
    await loadFavoritesForTest();

    const fetchSpy = jest.spyOn(window, 'fetch');
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    button.click();

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('SBG 0.7.2: ключи с f: null находятся и удаляются, f: 1/2/3 защищены', async () => {
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r-null', t: 3, l: 'point-open', a: 8, f: null },
        { g: 'r-fav', t: 3, l: 'point-fav', a: 8, f: 1 },
        { g: 'r-lock', t: 3, l: 'point-lock', a: 8, f: 2 },
        { g: 'r-both', t: 3, l: 'point-both', a: 8, f: 3 },
      ]),
    );
    makeBar();
    await loadFavoritesForTest();

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = jest.spyOn(window, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { te: 1 } }),
        } as unknown as Response);
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 100 } }),
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({}),
      } as unknown as Response);
    });

    installSlowRefsDelete();
    const button = getButton();
    if (!button) throw new Error('button missing');
    button.click();

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const deleteCalls = fetchSpy.mock.calls.filter((args) => args[1]?.method === 'DELETE');
    expect(deleteCalls).toHaveLength(1);
    const init = deleteCalls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string) as { selection: Record<string, number> };
    expect(body.selection).toEqual({ 'r-null': 3 });

    confirmSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  test('обновляет #self-info__inv в "0" при полном опустошении инвентаря', async () => {
    localStorage.setItem(
      'svp_inventoryCleanup',
      JSON.stringify({
        version: 2,
        limits: {
          cores: fullLevelLimits(),
          catalysers: fullLevelLimits(),
          referencesMode: 'slow',
          referencesFastLimit: -1,
          referencesAlliedLimit: 0,
          referencesNotAlliedLimit: 0,
        },
        minFreeSlots: 100,
      }),
    );
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'point-1', a: 5, f: 0 }]),
    );
    const inventoryElement = document.createElement('span');
    inventoryElement.id = 'self-info__inv';
    inventoryElement.textContent = '5';
    document.body.appendChild(inventoryElement);
    makeBar();
    await loadFavoritesForTest();

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = jest.spyOn(window, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        return Promise.resolve(new Response(JSON.stringify({ data: { te: 1 } }), { status: 200 }));
      }
      if (url.includes('/api/inventory')) {
        return Promise.resolve(
          new Response(JSON.stringify({ count: { total: 0 } }), { status: 200 }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      installSlowRefsDelete();
      const button = getButton();
      if (!button) throw new Error('button missing');
      button.click();

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      expect(inventoryElement.textContent).toBe('0');
      expect(localStorage.getItem('inventory-cache')).toBe('[]');
    } finally {
      confirmSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  test('исчезновение последнего ключа во время загрузки команд при валидном пустом кэше не показывает ложную ошибку защиты', async () => {
    setSlowSettings();
    setPlayerTeam(1);
    setLockMigrationDone();
    localStorage.setItem('auth', 'test-token');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'point-1', a: 8, f: null }]),
    );
    makeBar();
    await loadFavoritesForTest();

    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchSpy = jest.spyOn(window, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/point')) {
        localStorage.setItem('inventory-cache', '[]');
        return Promise.resolve(new Response(JSON.stringify({ data: { te: 1 } }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const showToastSpy = jest.spyOn(toast, 'showToast').mockImplementation();
    try {
      installSlowRefsDelete();
      const button = getButton();
      if (!button) throw new Error('button missing');
      button.click();

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });

      const deleteCalls = fetchSpy.mock.calls.filter((args) => args[1]?.method === 'DELETE');
      expect(deleteCalls).toHaveLength(0);
      expect(showToastSpy).toHaveBeenCalledTimes(1);
      expect(showToastSpy).toHaveBeenCalledWith(
        expect.stringMatching(/No keys to delete|Нет ключей для удаления/),
        { duration: 5000 },
      );
    } finally {
      showToastSpy.mockRestore();
      confirmSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
