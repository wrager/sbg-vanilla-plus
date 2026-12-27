import { ITEM_TYPE_BROOM, ITEM_TYPE_CORE, ITEM_TYPE_REFERENCE } from './gameConstants';
import {
  resetDetectedVersionForTest,
  SBG_COMPATIBLE_VERSIONS,
  setDetectedVersionForTest,
} from './gameVersion';
import {
  getAutoCleanupVersionBlockedMessage,
  getFavoritesMigrationBlockedMessage,
  getKeyDeletionBlockedMessage,
  InventoryDeletionBlockedError,
  requestInventoryDelete,
} from './inventoryDeletion';

describe('requestInventoryDelete', () => {
  let originalFetch: typeof window.fetch;
  let mockFetch: jest.Mock;

  beforeEach(() => {
    setDetectedVersionForTest(SBG_COMPATIBLE_VERSIONS[0]);
    localStorage.clear();
    mockFetch = jest
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ count: { total: 42 } }), { status: 200 }));
    originalFetch = window.fetch;
    Object.defineProperty(window, 'fetch', { value: mockFetch, writable: true });
  });

  afterEach(() => {
    resetDetectedVersionForTest();
    window.fetch = originalFetch;
    localStorage.clear();
  });

  test('отклоняет запрещённые типы предметов до проверки сети', async () => {
    await expect(
      requestInventoryDelete({ tab: ITEM_TYPE_BROOM, selection: { b1: 1 } }),
    ).rejects.toThrow('Удаление предметов типа 4 запрещено');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('отправляет DELETE /api/inventory без auth-токена в localStorage и без заголовка authorization', async () => {
    expect(localStorage.getItem('auth')).toBeNull();

    const result = await requestInventoryDelete({
      tab: ITEM_TYPE_CORE,
      selection: { c1: 3 },
    });

    expect(result).toEqual({ total: 42 });
    expect(mockFetch).toHaveBeenCalledWith('/api/inventory', {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        selection: { c1: 3 },
        tab: ITEM_TYPE_CORE,
      }),
    });
  });

  test.each([null, '99.0.0'])(
    'при версии %p выбрасывает InventoryDeletionBlockedError с reason=version',
    async (version) => {
      setDetectedVersionForTest(version);
      await expect(
        requestInventoryDelete({ tab: ITEM_TYPE_CORE, selection: { c1: 1 } }),
      ).rejects.toMatchObject({
        name: 'Error',
        reason: 'version',
      });
      await expect(
        requestInventoryDelete({ tab: ITEM_TYPE_CORE, selection: { c1: 1 } }),
      ).rejects.toBeInstanceOf(InventoryDeletionBlockedError);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  test('для ключей требует expectedReferencePoints и валидную защиту в свежем кэше', async () => {
    localStorage.setItem(
      'inventory-cache',
      JSON.stringify([{ g: 'r1', t: 3, l: 'p1', a: 2, f: null }]),
    );

    await expect(
      requestInventoryDelete({ tab: ITEM_TYPE_REFERENCE, selection: { r1: 2 } }),
    ).rejects.toMatchObject({ reason: 'protection' });
    expect(mockFetch).not.toHaveBeenCalled();

    const result = await requestInventoryDelete({
      tab: ITEM_TYPE_REFERENCE,
      selection: { r1: 2 },
      expectedReferencePoints: new Map([['r1', 'p1']]),
    });
    expect(result).toEqual({ total: 42 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('формирует локализованные сообщения блокировки без технических терминов', () => {
    localStorage.setItem('settings', JSON.stringify({ lang: 'ru' }));
    setDetectedVersionForTest(null);
    expect(getAutoCleanupVersionBlockedMessage()).toBe(
      'Автоочистка инвентаря отключена: версия игры не определена.',
    );
    expect(getKeyDeletionBlockedMessage('version')).toBe(
      'Удаление ключей отключено: версия игры не определена.',
    );
    expect(getFavoritesMigrationBlockedMessage('version')).toBe(
      'Миграция избранного недоступна: версия игры не определена.',
    );

    setDetectedVersionForTest('99.0.0');
    expect(getAutoCleanupVersionBlockedMessage()).toBe(
      'Автоочистка инвентаря отключена: версия игры 99.0.0 не поддерживается.',
    );
    expect(getKeyDeletionBlockedMessage('protection')).toBe(
      'Удаление ключей отключено: не удалось проверить защиту замочком и звёздочкой.',
    );
    expect(getFavoritesMigrationBlockedMessage('protection')).toBe(
      'Миграция избранного недоступна: не удалось проверить защиту замочком и звёздочкой.',
    );
  });
});
