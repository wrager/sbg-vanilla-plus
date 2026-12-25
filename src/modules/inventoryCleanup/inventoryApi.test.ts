import type { IDeletionEntry } from './cleanupCalculator';
import {
  deleteInventoryItems,
  InventoryDeletionBlockedError,
  isInternalInventoryCacheWrite,
  updateInventoryCache,
  updatePointRefCount,
} from './inventoryApi';
import {
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from '../../core/gameVersion';

const AUTH_TOKEN = 'test-token-123';

let originalFetch: typeof window.fetch;
let mockFetch: jest.Mock;

beforeEach(() => {
  setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
  localStorage.clear();
  localStorage.setItem('auth', AUTH_TOKEN);
  mockFetch = jest.fn();
  originalFetch = window.fetch;
  Object.defineProperty(window, 'fetch', { value: mockFetch, writable: true });
});

afterEach(() => {
  resetDetectedVersionForTest();
  window.fetch = originalFetch;
});

function mockFetchSuccess(total: number): void {
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ count: { total } }),
  });
}

function mockFetchError(error: string): void {
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ error }),
  });
}

describe('deleteInventoryItems', () => {
  test.each([null, '99.0.0'])('не отправляет запросы для версии %p', async (version) => {
    setDetectedVersionForTest(version);
    const cache = JSON.stringify([{ g: 'key', t: 3, l: 'point-a', a: 5, f: null }]);
    localStorage.setItem('inventory-cache', cache);
    mockFetchSuccess(90);

    await expect(
      deleteInventoryItems([
        { guid: 'key', type: 3, level: null, amount: 5, pointGuid: 'point-a' },
      ]),
    ).rejects.toMatchObject({ reason: 'version' });
    await expect(
      deleteInventoryItems([{ guid: 'core', type: 1, level: 1, amount: 1 }]),
    ).rejects.toBeInstanceOf(InventoryDeletionBlockedError);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(localStorage.getItem('inventory-cache')).toBe(cache);
  });

  test.each([4, 'lock', { locked: true }])(
    'блокирует удаление открытого ключа при незнакомой отметке %p',
    async (flag) => {
      const cache = JSON.stringify([
        { g: 'key', t: 3, l: 'point-a', a: 5, f: null },
        { g: 'changed', t: 3, l: 'point-a', a: 2, f: flag },
      ]);
      localStorage.setItem('inventory-cache', cache);
      mockFetchSuccess(90);

      await expect(
        deleteInventoryItems([
          { guid: 'key', type: 3, level: null, amount: 5, pointGuid: 'point-a' },
        ]),
      ).rejects.toMatchObject({ reason: 'protection' });
      expect(mockFetch).not.toHaveBeenCalled();
      expect(localStorage.getItem('inventory-cache')).toBe(cache);
    },
  );

  test.each(['protected', 'missing', 'open'])(
    'блокирует неверную привязку GUID %s к точке',
    async (guid) => {
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([
          { g: 'protected', t: 3, l: 'point-a', a: 5, f: 1 },
          { g: 'open', t: 3, l: 'point-b', a: 5, f: 0 },
        ]),
      );
      mockFetchSuccess(90);

      await expect(
        deleteInventoryItems([{ guid, type: 3, level: null, amount: 5, pointGuid: 'point-c' }]),
      ).rejects.toMatchObject({ reason: 'protection' });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  test('проверяет отметки повторно перед запросом ключей после успешного запроса ядер', async () => {
    const reference = { g: 'key', t: 3, l: 'point-a', a: 5, f: null };
    localStorage.setItem('inventory-cache', JSON.stringify([reference]));
    mockFetchSuccess(90);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => {
        localStorage.setItem(
          'inventory-cache',
          JSON.stringify([reference, { ...reference, g: 'changed', f: 'lock' }]),
        );
        return Promise.resolve({ count: { total: 90 } });
      },
    });

    await expect(
      deleteInventoryItems([
        { guid: 'core', type: 1, level: 1, amount: 1 },
        { guid: 'key', type: 3, level: null, amount: 5, pointGuid: 'point-a' },
      ]),
    ).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('пропускает запрос ключей без ошибки, если во время удаления ядер точка получила замочек', async () => {
    const reference = { g: 'key', t: 3, l: 'point-a', a: 5, f: null };
    localStorage.setItem('inventory-cache', JSON.stringify([reference]));
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => {
        localStorage.setItem('inventory-cache', JSON.stringify([{ ...reference, f: 2 }]));
        return Promise.resolve({ count: { total: 90 } });
      },
    });
    const onGroupDeleted = jest.fn();

    const result = await deleteInventoryItems(
      [
        { guid: 'core', type: 1, level: 1, amount: 1 },
        { guid: 'key', type: 3, level: null, amount: 5, pointGuid: 'point-a' },
      ],
      { onGroupDeleted },
    );

    expect(result).toEqual({ total: 90 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(onGroupDeleted).toHaveBeenCalledTimes(1);
  });

  test.each([
    { remainingAmount: 4, expectedDeleted: 1 },
    { remainingAmount: 3, expectedDeleted: 0 },
    { remainingAmount: 1, expectedDeleted: 0 },
    { remainingAmount: 6, expectedDeleted: 2 },
  ])(
    'пересчитывает избыток ключей точки перед запросом ключей (осталось $remainingAmount при лимите 3 -> удалить $expectedDeleted)',
    async ({ remainingAmount, expectedDeleted }) => {
      localStorage.setItem(
        'inventory-cache',
        JSON.stringify([{ g: 'key', t: 3, l: 'point-a', a: 5, f: null }]),
      );
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () => {
            localStorage.setItem(
              'inventory-cache',
              JSON.stringify([{ g: 'key', t: 3, l: 'point-a', a: remainingAmount, f: null }]),
            );
            return Promise.resolve({ count: { total: 95 } });
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ count: { total: 95 - expectedDeleted } }),
        });
      const onGroupDeleted = jest.fn();

      const result = await deleteInventoryItems(
        [
          { guid: 'core', type: 1, level: 1, amount: 1 },
          { guid: 'key', type: 3, level: null, amount: 2, pointGuid: 'point-a' },
        ],
        { onGroupDeleted, referencePointLimit: 3 },
      );

      if (expectedDeleted === 0) {
        expect(result).toEqual({ total: 95 });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(onGroupDeleted).toHaveBeenCalledTimes(1);
      } else {
        expect(result).toEqual({ total: 95 - expectedDeleted });
        expect(mockFetch).toHaveBeenCalledTimes(2);
        const calls = mockFetch.mock.calls as [string, { body: string }][];
        expect(JSON.parse(calls[1][1].body)).toEqual({
          tab: 3,
          selection: { key: expectedDeleted },
        });
        expect(onGroupDeleted).toHaveBeenNthCalledWith(
          2,
          [{ guid: 'key', type: 3, level: null, amount: expectedDeleted, pointGuid: 'point-a' }],
          95 - expectedDeleted,
        );
      }
    },
  );

  test('учитывает расход второй стопки той же точки при повторном расчёте избытка ключей', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'key-1', t: 3, l: 'point-a', a: 2, f: null },
        { g: 'key-2', t: 3, l: 'point-a', a: 3, f: null },
      ]),
    );
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => {
          localStorage.setItem(
            'inventory-cache',
            JSON.stringify([{ g: 'key-1', t: 3, l: 'point-a', a: 2, f: null }]),
          );
          return Promise.resolve({ count: { total: 95 } });
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ count: { total: 93 } }),
      });
    const onGroupDeleted = jest.fn();

    const result = await deleteInventoryItems(
      [
        { guid: 'core', type: 1, level: 1, amount: 1 },
        { guid: 'key-1', type: 3, level: null, amount: 2, pointGuid: 'point-a' },
      ],
      { onGroupDeleted, referencePointLimit: 3 },
    );

    expect(result).toEqual({ total: 95 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(onGroupDeleted).toHaveBeenCalledTimes(1);
  });

  test('пропускает запрос ключей без ошибки защиты, если последний ключ исчез из валидного кэша во время удаления ядер, но блокирует при повреждённом кэше', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'key', t: 3, l: 'point-a', a: 2, f: null }]),
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => {
        localStorage.setItem('inventory-cache', JSON.stringify([{ g: 'core', t: 1, l: 1, a: 3 }]));
        return Promise.resolve({ count: { total: 95 } });
      },
    });
    const onGroupDeleted = jest.fn();

    const result = await deleteInventoryItems(
      [
        { guid: 'core', type: 1, level: 1, amount: 1 },
        { guid: 'key', type: 3, level: null, amount: 2, pointGuid: 'point-a' },
      ],
      { onGroupDeleted, referencePointLimit: 0 },
    );

    expect(result).toEqual({ total: 95 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(onGroupDeleted).toHaveBeenCalledTimes(1);

    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'key', t: 3, l: 'point-a', a: 2, f: null }]),
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => {
        localStorage.setItem('inventory-cache', '{broken');
        return Promise.resolve({ count: { total: 94 } });
      },
    });

    await expect(
      deleteInventoryItems([
        { guid: 'core', type: 1, level: 1, amount: 1 },
        { guid: 'key', type: 3, level: null, amount: 2, pointGuid: 'point-a' },
      ]),
    ).rejects.toMatchObject({ reason: 'protection' });
  });

  test('sends DELETE request with correct headers and body', async () => {
    mockFetchSuccess(95);

    const deletions: IDeletionEntry[] = [
      { guid: 'aaa', type: 1, level: 5, amount: 3 },
      { guid: 'bbb', type: 1, level: 5, amount: 2 },
    ];

    await deleteInventoryItems(deletions);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('/api/inventory', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${AUTH_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ selection: { aaa: 3, bbb: 2 }, tab: 1 }),
    });
  });

  test('groups deletions by type into separate requests', async () => {
    mockFetchSuccess(90);

    const deletions: IDeletionEntry[] = [
      { guid: 'core1', type: 1, level: 3, amount: 5 },
      { guid: 'cat1', type: 2, level: 7, amount: 10 },
      { guid: 'core2', type: 1, level: 5, amount: 2 },
    ];

    await deleteInventoryItems(deletions);

    expect(mockFetch).toHaveBeenCalledTimes(2);

    const calls = mockFetch.mock.calls as [string, { body: string }][];

    const firstCall = JSON.parse(calls[0][1].body) as {
      selection: Record<string, number>;
      tab: number;
    };
    expect(firstCall).toEqual({ selection: { core1: 5, core2: 2 }, tab: 1 });

    const secondCall = JSON.parse(calls[1][1].body) as {
      selection: Record<string, number>;
      tab: number;
    };
    expect(secondCall).toEqual({ selection: { cat1: 10 }, tab: 2 });
  });

  test('returns total from last successful response', async () => {
    let callCount = 0;
    mockFetch.mockImplementation(() => {
      callCount++;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total: callCount === 1 ? 95 : 85 } }),
      });
    });

    const deletions: IDeletionEntry[] = [
      { guid: 'a', type: 1, level: 1, amount: 1 },
      { guid: 'b', type: 2, level: 1, amount: 1 },
    ];

    const result = await deleteInventoryItems(deletions);
    expect(result.total).toBe(85);
  });

  test('throws on API error', async () => {
    mockFetchError('Inventory locked');

    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow('Inventory locked');
  });

  test('throws when auth token is missing', async () => {
    localStorage.removeItem('auth');

    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow('Auth token not found');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('throws on HTTP error status', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
    });

    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow('HTTP 500');
  });

  test('throws on non-JSON response', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.reject(new SyntaxError('Unexpected token')),
    });

    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow('Invalid response from server');
  });

  test('throws when response missing count field', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Response missing inventory count',
    );
  });

  // Помимо отсутствия count, runtime-валидация должна отбивать и нестандартные
  // формы ответа: null, массив, count с не-числовым total. Без проверки они
  // просочились бы в lastTotal и выдались бы updateDomInventoryCount как NaN/string.
  test('throws on null response', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve(null) });
    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];
    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Response missing inventory count',
    );
  });

  test('throws when count.total is not a number', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ count: { total: 'lots' } }),
    });
    const deletions: IDeletionEntry[] = [{ guid: 'a', type: 1, level: 1, amount: 1 }];
    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Response missing inventory count',
    );
  });

  test('ключи (type 3) реально удаляются через fetch', async () => {
    // Кэш с f=0 даёт isProtectionFlagSupportAvailable=true → guard разрешает удаление.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0 }]),
    );
    mockFetchSuccess(90);
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    const result = await deleteInventoryItems(deletions);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.total).toBe(90);
  });

  test('смешанный батч — cores и ключи отправляются отдельными запросами', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0 }]),
    );
    mockFetchSuccess(85);
    const deletions: IDeletionEntry[] = [
      { guid: 'c1', type: 1, level: 5, amount: 3 },
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    const result = await deleteInventoryItems(deletions);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.total).toBe(85);
  });

  test('guard: бросает если ключ без pointGuid', async () => {
    // Кэш с isProtectionFlagSupportAvailable=true, чтобы пройти первый guard.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r-other', t: 3, l: 'p-other', a: 1, f: 0 }]),
    );
    const deletions: IDeletionEntry[] = [{ guid: 'r1', type: 3, level: null, amount: 5 }];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: бросает если есть ключи и lock-поддержка недоступна', async () => {
    // Кэш без поля `f` ни у одной стопки → сервер не отдаёт lock-семантику →
    // удаление ключей вслепую запрещено (legacy SVP/CUI больше не учитывается).
    localStorage.setItem('inventory-cache', JSON.stringify([]));
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: кэш с f-полем разрешает удаление (isProtectionFlagSupportAvailable=true)', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p-other', a: 1, f: 0 }]),
    );
    mockFetchSuccess(80);
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 1, pointGuid: 'p-other' },
    ];
    await deleteInventoryItems(deletions);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('guard: mix-кэш (часть стопок без f) блокирует удаление', async () => {
    // Раньше isProtectionFlagSupportAvailable считался через some — хватало одной стопки
    // с f. Стопки без f не попадают в freshProtectedPointGuids, и удаление их
    // ключей могло пройти, даже если их точка заблокирована или в избранном. Теперь
    // every — mix блокируется целиком.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
        { g: 'r2', t: 3, l: 'p2', a: 1 }, // без f
      ]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 1, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: lock-точка из свежего кэша блокирует удаление', async () => {
    // Симуляция race: пользователь нажал замок ПОСЛЕ расчёта deletions.
    // В deletions точка ещё не помечена locked, но в свежем cache — уже.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0b10 }]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: favorite-точка из свежего кэша блокирует удаление', async () => {
    // Симметричный кейс с lock: пользователь поставил звёздочку (бит 0)
    // ПОСЛЕ расчёта deletions. Симуляция race ровно как у lock — guard
    // должен блокировать удаление обоими битами.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0b01 }]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: per-point агрегация - locked стопка той же точки удерживает все её стопки', async () => {
    // Кэш одной точки p1 с двумя стопками: одна locked (f=0b10), вторая - нет
    // (f=0). buildProtectedPointGuids агрегирует per-point: одной стопки с
    // замочком или звёздочкой достаточно, чтобы вся точка попала в protectedPointGuids. Если
    // refactor случайно превратит функцию в per-stack-проверку, удаление
    // стопки r2 (f=0) пройдёт мимо guard'а - тест зафиксирует регрессию.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0b10 },
        { g: 'r2', t: 3, l: 'p1', a: 5, f: 0 },
      ]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'r2', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('guard: per-point агрегация - favorite стопка той же точки удерживает все её стопки', async () => {
    // Симметричный кейс с lock per-point: одна favorite-стопка удерживает
    // все стопки той же точки от удаления.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0b01 },
        { g: 'r2', t: 3, l: 'p1', a: 5, f: 0 },
      ]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'r2', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];
    await expect(deleteInventoryItems(deletions)).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('cores удаляются без проверки lock-поддержки (lock-guard только для рефов)', async () => {
    mockFetchSuccess(90);
    const deletions: IDeletionEntry[] = [{ guid: 'c1', type: 1, level: 5, amount: 3 }];
    await deleteInventoryItems(deletions);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('rejects deletion of brooms (type 4)', async () => {
    const deletions: IDeletionEntry[] = [{ guid: 'b1', type: 4, level: 0, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Удаление предметов типа 4 запрещено',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('rejects deletion of erasers (type 5)', async () => {
    const deletions: IDeletionEntry[] = [{ guid: 'e1', type: 5, level: 1, amount: 1 }];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Удаление предметов типа 5 запрещено',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('rejects mixed batch with forbidden type', async () => {
    const deletions: IDeletionEntry[] = [
      { guid: 'c1', type: 1, level: 5, amount: 3 },
      { guid: 'e1', type: 5, level: 1, amount: 1 },
    ];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow(
      'Удаление предметов типа 5 запрещено',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('каскадный сбой: cores удалены, refs HTTP 500 — ошибка, но cores уже отправлены', async () => {
    let callCount = 0;
    mockFetch.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Первый запрос (cores) успешен.
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 95 } }),
        });
      }
      // Второй запрос (refs) падает.
      return Promise.resolve({ ok: false, status: 500 });
    });

    // f=0 в кэше даёт isProtectionFlagSupportAvailable=true → guard пропускает удаление.
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0 }]),
    );
    const deletions: IDeletionEntry[] = [
      { guid: 'c1', type: 1, level: 5, amount: 3 },
      { guid: 'r1', type: 3, level: null, amount: 5, pointGuid: 'p1' },
    ];

    await expect(deleteInventoryItems(deletions)).rejects.toThrow('HTTP 500');
    // Cores DELETE уже отправлен (первый вызов fetch), refs — нет (второй упал).
    // Документирует поведение: при каскадном сбое первый батч удалён безвозвратно.
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test('returns total: null without fetching when deletions list is empty', async () => {
    const result = await deleteInventoryItems([]);

    expect(result).toEqual({ total: null });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('returns total: 0 when server reports empty inventory', async () => {
    mockFetchSuccess(0);

    const deletions: IDeletionEntry[] = [{ guid: 'c1', type: 1, level: 5, amount: 3 }];
    const result = await deleteInventoryItems(deletions);

    expect(result).toEqual({ total: 0 });
  });

  test('calls onGroupDeleted after each successful group with its entries and server total', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0 }]),
    );
    const events: string[] = [];
    let callCount = 0;
    mockFetch.mockImplementation(() => {
      callCount++;
      events.push(`fetch:${callCount}`);
      const total = callCount === 1 ? 95 : 90;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ count: { total } }),
      });
    });

    const firstCore: IDeletionEntry = { guid: 'c1', type: 1, level: 3, amount: 5 };
    const referenceEntry: IDeletionEntry = {
      guid: 'r1',
      type: 3,
      level: null,
      amount: 5,
      pointGuid: 'p1',
    };
    const secondCore: IDeletionEntry = { guid: 'c2', type: 1, level: 5, amount: 2 };
    const onGroupDeleted = jest.fn((deletedGroup: readonly IDeletionEntry[], total: number) => {
      events.push(`callback:${deletedGroup[0].type}:${total}`);
    });

    const result = await deleteInventoryItems([firstCore, referenceEntry, secondCore], {
      onGroupDeleted,
    });

    expect(result).toEqual({ total: 90 });
    expect(onGroupDeleted).toHaveBeenCalledTimes(2);
    expect(onGroupDeleted).toHaveBeenNthCalledWith(1, [firstCore, secondCore], 95);
    expect(onGroupDeleted).toHaveBeenNthCalledWith(2, [referenceEntry], 90);
    expect(events).toEqual(['fetch:1', 'callback:1:95', 'fetch:2', 'callback:3:90']);
  });

  test('calls onGroupDeleted only for succeeded group and stops before remaining groups on HTTP 429', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 5, f: 0 }]),
    );
    let callCount = 0;
    mockFetch.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ count: { total: 2500 } }),
        });
      }
      return Promise.resolve({ ok: false, status: 429 });
    });

    const coreEntry: IDeletionEntry = { guid: 'c1', type: 1, level: 5, amount: 3 };
    const catalyserEntry: IDeletionEntry = { guid: 'k1', type: 2, level: 3, amount: 2 };
    const referenceEntry: IDeletionEntry = {
      guid: 'r1',
      type: 3,
      level: null,
      amount: 5,
      pointGuid: 'p1',
    };
    const onGroupDeleted = jest.fn();

    await expect(
      deleteInventoryItems([coreEntry, catalyserEntry, referenceEntry], { onGroupDeleted }),
    ).rejects.toThrow('HTTP 429');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(onGroupDeleted).toHaveBeenCalledTimes(1);
    expect(onGroupDeleted).toHaveBeenCalledWith([coreEntry], 2500);
  });

  test('does not call onGroupDeleted on empty deletions or first-group failure', async () => {
    const onGroupDeleted = jest.fn();

    const emptyResult = await deleteInventoryItems([], { onGroupDeleted });
    expect(emptyResult).toEqual({ total: null });
    expect(onGroupDeleted).not.toHaveBeenCalled();

    mockFetchError('Inventory locked');
    const deletions: IDeletionEntry[] = [{ guid: 'c1', type: 1, level: 5, amount: 1 }];
    await expect(deleteInventoryItems(deletions, { onGroupDeleted })).rejects.toThrow(
      'Inventory locked',
    );
    expect(onGroupDeleted).not.toHaveBeenCalled();
  });

  test('aggregates amounts for same guid', async () => {
    mockFetchSuccess(90);

    const deletions: IDeletionEntry[] = [
      { guid: 'aaa', type: 1, level: 5, amount: 3 },
      { guid: 'aaa', type: 1, level: 5, amount: 2 },
    ];

    await deleteInventoryItems(deletions);

    const calls = mockFetch.mock.calls as [string, { body: string }][];
    const body = JSON.parse(calls[0][1].body) as {
      selection: Record<string, number>;
    };
    expect(body.selection).toEqual({ aaa: 5 });
  });
});

describe('updateInventoryCache', () => {
  test('не меняет неизвестные типы, даже когда GUID совпадает с удалённым ядром', () => {
    const unknownItems = [5, 6, 7, 99].map((t) => ({
      g: 'same-guid',
      t,
      l: 1,
      a: 1,
      extra: { example: true },
    }));
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'same-guid', t: 1, l: 1, a: 1 }, ...unknownItems]),
    );

    updateInventoryCache([{ guid: 'same-guid', type: 1, level: 1, amount: 1 }]);

    expect(localStorage.getItem('inventory-cache')).toBe(JSON.stringify(unknownItems));
  });

  function setCache(items: { g: string; t: number; l: number | string; a: number }[]): void {
    localStorage.setItem('inventory-cache', JSON.stringify(items));
  }

  function getCache(): { g: string; t: number; l: number | string; a: number }[] {
    const raw = localStorage.getItem('inventory-cache');
    if (!raw) return [];
    return JSON.parse(raw) as {
      g: string;
      t: number;
      l: number | string;
      a: number;
    }[];
  }

  test('reduces amount for matching items', () => {
    setCache([
      { g: 'aaa', t: 1, l: 5, a: 10 },
      { g: 'bbb', t: 1, l: 5, a: 7 },
    ]);

    updateInventoryCache([{ guid: 'aaa', type: 1, level: 5, amount: 3 }]);

    const cache = getCache();
    expect(cache).toEqual([
      { g: 'aaa', t: 1, l: 5, a: 7 },
      { g: 'bbb', t: 1, l: 5, a: 7 },
    ]);
  });

  test('removes items with amount <= 0', () => {
    setCache([
      { g: 'aaa', t: 1, l: 5, a: 5 },
      { g: 'bbb', t: 2, l: 3, a: 10 },
    ]);

    updateInventoryCache([{ guid: 'aaa', type: 1, level: 5, amount: 5 }]);

    const cache = getCache();
    expect(cache).toEqual([{ g: 'bbb', t: 2, l: 3, a: 10 }]);
  });

  test('skips guid not found in cache', () => {
    setCache([{ g: 'aaa', t: 1, l: 5, a: 10 }]);

    updateInventoryCache([{ guid: 'missing', type: 1, level: 5, amount: 3 }]);

    const cache = getCache();
    expect(cache).toEqual([{ g: 'aaa', t: 1, l: 5, a: 10 }]);
  });

  test('warns and skips when cache is empty', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    updateInventoryCache([{ guid: 'aaa', type: 1, level: 5, amount: 3 }]);

    expect(localStorage.getItem('inventory-cache')).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('отсутствует'));
    warnSpy.mockRestore();
  });

  test('warns and skips when cache is invalid JSON', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    localStorage.setItem('inventory-cache', 'not json');

    updateInventoryCache([{ guid: 'aaa', type: 1, level: 5, amount: 3 }]);

    expect(localStorage.getItem('inventory-cache')).toBe('not json');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('невалидный JSON'));
    warnSpy.mockRestore();
  });

  test('handles multiple deletions across types', () => {
    setCache([
      { g: 'c1', t: 1, l: 5, a: 10 },
      { g: 'k1', t: 2, l: 3, a: 8 },
      { g: 'r1', t: 3, l: 'point-abc', a: 20 },
    ]);

    updateInventoryCache([
      { guid: 'c1', type: 1, level: 5, amount: 4 },
      { guid: 'k1', type: 2, level: 3, amount: 8 },
      { guid: 'r1', type: 3, level: null, amount: 5 },
    ]);

    const cache = getCache();
    expect(cache).toEqual([
      { g: 'c1', t: 1, l: 5, a: 6 },
      { g: 'r1', t: 3, l: 'point-abc', a: 15 },
    ]);
  });

  test('preserves t=5, t=6, t=7, t=99 and keys with f: null and extra fields when deleting cores/catalysers', () => {
    const initial = [
      { g: 'c1', t: 1, l: 5, a: 10 },
      { g: 'k1', t: 2, l: 3, a: 6 },
      { g: 'r-null', t: 3, l: 'point-1', a: 4, f: null, c: [55.7, 37.6], ti: 'Point 1' },
      { g: 'sp5', t: 5, l: 1, a: 2 },
      { g: 'sp6', t: 6, l: 1, a: 3, extra: 'keep-me' },
      { g: 'sp7', t: 7, l: 2, a: 1 },
      { g: 'sp99', t: 99, l: 'future', a: 5, meta: { nested: true } },
    ];
    localStorage.setItem('inventory-cache', JSON.stringify(initial));

    updateInventoryCache([
      { guid: 'c1', type: 1, level: 5, amount: 4 },
      { guid: 'k1', type: 2, level: 3, amount: 6 },
    ]);

    const cache = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]') as unknown[];
    expect(cache).toEqual([
      { g: 'c1', t: 1, l: 5, a: 6 },
      { g: 'r-null', t: 3, l: 'point-1', a: 4, f: null, c: [55.7, 37.6], ti: 'Point 1' },
      { g: 'sp5', t: 5, l: 1, a: 2 },
      { g: 'sp6', t: 6, l: 1, a: 3, extra: 'keep-me' },
      { g: 'sp7', t: 7, l: 2, a: 1 },
      { g: 'sp99', t: 99, l: 'future', a: 5, meta: { nested: true } },
    ]);
  });

  test('preserves f: null and extra fields (c, ti) on partial key deletion', () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'r-null', t: 3, l: 'point-1', a: 5, f: null, c: [55.7, 37.6], ti: 'Point 1' },
      ]),
    );

    updateInventoryCache([
      { guid: 'r-null', type: 3, level: null, amount: 2, pointGuid: 'point-1' },
    ]);

    const cache = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]') as unknown[];
    expect(cache).toEqual([
      { g: 'r-null', t: 3, l: 'point-1', a: 3, f: null, c: [55.7, 37.6], ti: 'Point 1' },
    ]);
  });

  test('sums multiple deletion entries for the same guid', () => {
    setCache([{ g: 'c1', t: 1, l: 5, a: 10 }]);

    updateInventoryCache([
      { guid: 'c1', type: 1, level: 5, amount: 3 },
      { guid: 'c1', type: 1, level: 5, amount: 4 },
    ]);

    const cache = getCache();
    expect(cache).toEqual([{ g: 'c1', t: 1, l: 5, a: 3 }]);
  });

  test('clamps rolled-back previous groups via appliedMaxRemainingByGuid without raising spent items', () => {
    const appliedMaxRemainingByGuid = new Map<string, number>();
    setCache([
      { g: 'c-partial', t: 1, l: 5, a: 15 },
      { g: 'c-spent', t: 1, l: 3, a: 12 },
      { g: 'c-zero', t: 1, l: 1, a: 4 },
      { g: 'k1', t: 2, l: 4, a: 10 },
    ]);

    updateInventoryCache(
      [
        { guid: 'c-partial', type: 1, level: 5, amount: 5 },
        { guid: 'c-spent', type: 1, level: 3, amount: 2 },
        { guid: 'c-zero', type: 1, level: 1, amount: 4 },
        { guid: 'c-missing', type: 1, level: 2, amount: 3 },
      ],
      appliedMaxRemainingByGuid,
    );

    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'c-partial', t: 1, l: 5, a: 15 },
        { g: 'c-spent', t: 1, l: 3, a: 7 },
        { g: 'c-zero', t: 1, l: 1, a: 4 },
        { g: 'c-missing', t: 1, l: 2, a: 3 },
        { g: 'k1', t: 2, l: 4, a: 10 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 1 },
      ]),
    );

    updateInventoryCache([{ guid: 'k1', type: 2, level: 4, amount: 6 }], appliedMaxRemainingByGuid);

    const parsed: unknown = JSON.parse(localStorage.getItem('inventory-cache') ?? '[]');
    expect(parsed).toEqual([
      { g: 'c-partial', t: 1, l: 5, a: 10 },
      { g: 'c-spent', t: 1, l: 3, a: 7 },
      { g: 'k1', t: 2, l: 4, a: 4 },
      { g: 'r1', t: 3, l: 'p1', a: 1, f: 1 },
    ]);
  });

  test('does not rewrite localStorage on empty deletions when no item exceeds appliedMaxRemainingByGuid', () => {
    const appliedMaxRemainingByGuid = new Map<string, number>();
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([
        { g: 'c5', t: 1, l: 5, a: 15 },
        { g: 'r1', t: 3, l: 'p1', a: 1, f: 0 },
      ]),
    );

    updateInventoryCache([{ guid: 'c5', type: 1, level: 5, amount: 5 }], appliedMaxRemainingByGuid);

    const updatedWithoutRollback = JSON.stringify([
      { g: 'c5', t: 1, l: 5, a: 10 },
      { g: 'r1', t: 3, l: 'p1', a: 1, f: 1 },
    ]);
    localStorage.setItem('inventory-cache', updatedWithoutRollback);

    const setItemSpy = jest.spyOn(Storage.prototype, 'setItem');
    updateInventoryCache([], appliedMaxRemainingByGuid);

    expect(setItemSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('inventory-cache')).toBe(updatedWithoutRollback);
    setItemSpy.mockRestore();
  });

  test('resets isInternalInventoryCacheWrite and rethrows when localStorage.setItem throws', () => {
    setCache([{ g: 'c5', t: 1, l: 5, a: 15 }]);
    const setItemSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    try {
      expect(() => {
        updateInventoryCache([{ guid: 'c5', type: 1, level: 5, amount: 5 }]);
      }).toThrow('QuotaExceededError');
      expect(isInternalInventoryCacheWrite()).toBe(false);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe('updatePointRefCount', () => {
  function createInfoPopup(pointGuid: string): void {
    const popup = document.createElement('div');
    popup.className = 'info popup';
    popup.dataset.guid = pointGuid;
    const refSpan = document.createElement('span');
    refSpan.id = 'i-ref';
    refSpan.textContent = 'КЛЮЧ 4/100';
    refSpan.setAttribute('data-has', '1');
    popup.appendChild(refSpan);
    document.body.appendChild(popup);
  }

  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('обновляет счётчик ключей в открытом попапе точки', () => {
    createInfoPopup('point-abc');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'point-abc', a: 2 }]),
    );

    updatePointRefCount();

    const refElement = document.getElementById('i-ref');
    expect(refElement?.textContent).toBe('КЛЮЧ 2/100');
    expect(refElement?.getAttribute('data-has')).toBe('1');
  });

  test('ставит 0 и data-has=0, если ключей не осталось', () => {
    createInfoPopup('point-abc');
    localStorage.setItem('inventory-cache', JSON.stringify([]));

    updatePointRefCount();

    const refElement = document.getElementById('i-ref');
    expect(refElement?.textContent).toBe('КЛЮЧ 0/100');
    expect(refElement?.getAttribute('data-has')).toBe('0');
  });

  test('не трогает #i-ref, если попап скрыт', () => {
    createInfoPopup('point-abc');
    const popup = document.querySelector<HTMLElement>('.info.popup');
    popup?.classList.add('hidden');
    localStorage.setItem('inventory-cache', JSON.stringify([]));

    updatePointRefCount();

    const refElement = document.getElementById('i-ref');
    expect(refElement?.textContent).toBe('КЛЮЧ 4/100');
  });

  test('не падает, если попапа нет в DOM', () => {
    localStorage.setItem('inventory-cache', JSON.stringify([]));
    expect(() => {
      updatePointRefCount();
    }).not.toThrow();
  });

  test('корректно показывает количество ключей для стопки с f: null', () => {
    createInfoPopup('point-null');
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'point-null', a: 3, f: null }]),
    );

    updatePointRefCount();

    const refElement = document.getElementById('i-ref');
    expect(refElement?.textContent).toBe('КЛЮЧ 3/100');
    expect(refElement?.getAttribute('data-has')).toBe('1');
  });
});
