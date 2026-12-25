import { ITEM_TYPE_CATALYSER, ITEM_TYPE_CORE, ITEM_TYPE_REFERENCE } from './gameConstants';
import { getUnsupportedSbgVersion, isSbgVersionVerified } from './gameVersion';
import { areReferenceStacksDeletable, readInventoryCache } from './inventoryCache';
import { isRecord } from './isRecord';
import { t } from './l10n';

export const DELETABLE_INVENTORY_TYPES: ReadonlySet<number> = new Set([
  ITEM_TYPE_CORE,
  ITEM_TYPE_CATALYSER,
  ITEM_TYPE_REFERENCE,
]);

export type InventoryDeletionBlockReason = 'version' | 'protection';

export class InventoryDeletionBlockedError extends Error {
  constructor(public readonly reason: InventoryDeletionBlockReason) {
    super(
      reason === 'version'
        ? getKeyDeletionVersionBlockedMessage()
        : getKeyDeletionProtectionBlockedMessage(),
    );
  }
}

export function getAutoCleanupVersionBlockedMessage(): string {
  const version = getUnsupportedSbgVersion();
  if (version !== null) {
    return t({
      en: `Inventory auto-cleanup disabled: game version ${version} is not supported.`,
      ru: `Автоочистка инвентаря отключена: версия игры ${version} не поддерживается.`,
    });
  }
  return t({
    en: 'Inventory auto-cleanup disabled: game version could not be determined.',
    ru: 'Автоочистка инвентаря отключена: версия игры не определена.',
  });
}

export function getKeyDeletionVersionBlockedMessage(): string {
  const version = getUnsupportedSbgVersion();
  if (version !== null) {
    return t({
      en: `Key deletion disabled: game version ${version} is not supported.`,
      ru: `Удаление ключей отключено: версия игры ${version} не поддерживается.`,
    });
  }
  return t({
    en: 'Key deletion disabled: game version could not be determined.',
    ru: 'Удаление ключей отключено: версия игры не определена.',
  });
}

export function getKeyDeletionProtectionBlockedMessage(): string {
  return t({
    en: 'Key deletion disabled: could not verify lock and favorite protection.',
    ru: 'Удаление ключей отключено: не удалось проверить защиту замочком и звёздочкой.',
  });
}

export function getKeyDeletionBlockedMessage(reason: InventoryDeletionBlockReason): string {
  return reason === 'version'
    ? getKeyDeletionVersionBlockedMessage()
    : getKeyDeletionProtectionBlockedMessage();
}

export function getFavoritesMigrationBlockedMessage(reason: InventoryDeletionBlockReason): string {
  if (reason === 'protection') {
    return t({
      en: 'Favorites migration unavailable: could not verify lock and favorite protection.',
      ru: 'Миграция избранного недоступна: не удалось проверить защиту замочком и звёздочкой.',
    });
  }
  const version = getUnsupportedSbgVersion();
  if (version !== null) {
    return t({
      en: `Favorites migration unavailable: game version ${version} is not supported.`,
      ru: `Миграция избранного недоступна: версия игры ${version} не поддерживается.`,
    });
  }
  return t({
    en: 'Favorites migration unavailable: game version could not be determined.',
    ru: 'Миграция избранного недоступна: версия игры не определена.',
  });
}

function readApiError(value: unknown): string | null {
  if (!isRecord(value) || typeof value.error !== 'string') return null;
  return value.error;
}

function readApiCountTotal(value: unknown): number | null {
  if (!isRecord(value) || !isRecord(value.count) || typeof value.count.total !== 'number') {
    return null;
  }
  return value.count.total;
}

export interface IInventoryDeleteRequest {
  tab: number;
  selection: Readonly<Record<string, number>>;
  expectedReferencePoints?: ReadonlyMap<string, string>;
}

/** Единый защищённый шлюз отправки DELETE /api/inventory для всех модулей. */
export async function requestInventoryDelete(
  request: IInventoryDeleteRequest,
): Promise<{ total: number }> {
  if (!DELETABLE_INVENTORY_TYPES.has(request.tab)) {
    throw new Error(`Удаление предметов типа ${request.tab} запрещено`);
  }
  if (!isSbgVersionVerified()) {
    throw new InventoryDeletionBlockedError('version');
  }

  const guids = Object.keys(request.selection);
  if (request.tab === ITEM_TYPE_REFERENCE) {
    const freshCache = readInventoryCache();
    if (
      request.expectedReferencePoints === undefined ||
      request.expectedReferencePoints.size !== guids.length ||
      !areReferenceStacksDeletable(freshCache, guids, request.expectedReferencePoints)
    ) {
      throw new InventoryDeletionBlockedError('protection');
    }
  }

  const token = localStorage.getItem('auth');
  if (!token) {
    throw new Error('Auth token not found');
  }

  const response = await fetch('/api/inventory', {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      selection: request.selection,
      tab: request.tab,
    }),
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

  return { total };
}
